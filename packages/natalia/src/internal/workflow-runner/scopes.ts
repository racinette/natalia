import { ScopeNameCollisionError } from "../scope-runtime-registry";
import type { ScopeContextEnv } from "./runtime-state";
import {
  classifyEntryOutcome,
  collectScopeEntriesAndHandles,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  wrapEntry,
  type InternalEntryControl,
} from "./signals";

// =============================================================================
// `ctx.scope` & CONCURRENCY COMBINATORS (`all`, `first`, `atLeast`, `atMost`, `some`)
// =============================================================================

export type BuildScopedContextFn = (
  scopePrefix: string,
  scopePath: readonly string[],
  scopeAbortSignal?: AbortSignal,
) => Record<string, unknown>;

export function createScopeCombinators<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
  buildScopedContext: BuildScopedContextFn,
) {
  const { runtime, scopePath, scopeAbortSignal } = scopeEnv;
  const { scopeRegistry, abortSignal } = runtime;

  const scopeFn = (
    name: string,
    entries: Record<string, unknown>,
    callback: (sctx: unknown, handles: unknown) => Promise<unknown>,
  ): unknown => {
    const scopeOpKey = scopeEnv.nextOpKey();
    const childScopePrefix = `${scopeOpKey}/`;
    const localScopeAbort = new AbortController();

    let consumed = false;
    let cancelledByOuter = false;
    let settled = false;
    let settledValue: unknown = undefined;
    let hasSettledError = false;
    let settledError: unknown = undefined;
    const settledListeners = new Set<() => void>();
    let execPromise: Promise<unknown> | null = null;
    let activeControls: readonly InternalEntryControl[] = [];

    const notifySettled = () => {
      for (const fn of settledListeners) fn();
      settledListeners.clear();
    };

    const runScopeBody = async (): Promise<unknown> => {
      if (scopePath.includes(name)) {
        throw new ScopeNameCollisionError(name, scopePath);
      }
      const childScopePath = scopeRegistry.enterChildScope(scopePath, name);
      const { allControls, handles } = collectScopeEntriesAndHandles(entries);
      activeControls = allControls;

      const combinedInnerAbort = scopeAbortSignal
        ? AbortSignal.any([scopeAbortSignal, localScopeAbort.signal])
        : localScopeAbort.signal;

      const sctx = buildScopedContext(
        childScopePrefix,
        childScopePath,
        combinedInnerAbort,
      );

      runtime.activeScopeDepth += 1;
      for (const ctrl of allControls) ctrl.start();

      let skipScopeExitCancel = false;
      try {
        return await callback(sctx, handles);
      } catch (err) {
        if (
          err instanceof WorkflowYieldSignal ||
          err instanceof WorkflowSigtermSignal
        ) {
          skipScopeExitCancel = true;
        }
        throw err;
      } finally {
        runtime.activeScopeDepth -= 1;
        scopeRegistry.leaveChildScope(scopePath, name);
        if (skipScopeExitCancel) {
          localScopeAbort.abort();
        } else if (!abortSignal.aborted) {
          for (const ctrl of allControls) {
            if (!ctrl.isConsumed()) {
              await ctrl.cancelByScopeExit();
            }
          }
        }
      }
    };

    const control: InternalEntryControl = {
      opKey: scopeOpKey,
      entryKind: "scope",
      start() {
        if (!execPromise) {
          execPromise = runScopeBody().then(
            (val) => {
              settled = true;
              settledValue = val;
              notifySettled();
              return val;
            },
            (err) => {
              settled = true;
              hasSettledError = true;
              settledError = err;
              notifySettled();
              throw err;
            },
          );
          execPromise.catch(() => undefined);
        }
        return execPromise;
      },
      isConsumed: () => consumed,
      markConsumed: () => {
        consumed = true;
      },
      isSettled: () => settled,
      getSettledValue: () => settledValue,
      getSettledError: () => ({
        hasError: hasSettledError,
        error: settledError,
      }),
      onSettled(cb) {
        if (settled) {
          cb();
          return () => undefined;
        }
        settledListeners.add(cb);
        return () => {
          settledListeners.delete(cb);
        };
      },
      async cancelByScopeExit() {
        if (cancelledByOuter) return;
        cancelledByOuter = true;
        localScopeAbort.abort();
        // Cancel the entries first, joined ones included: the callback may
        // be waiting on one, and only then can it return.
        for (const ctrl of activeControls) {
          if (!ctrl.isSettled()) {
            await ctrl.cancelByScopeExit();
          }
        }
        if (execPromise) {
          await execPromise.catch(() => undefined);
        }
      },
      makeScopeHandle() {
        return wrapEntry(control);
      },
    };

    return wrapEntry(control);
  };

  const buildKeyedSuccess = (
    ev: Record<string, unknown>,
    value: unknown,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = { key: ev.key, value };
    if ("index" in ev && ev.index !== undefined) out.index = ev.index;
    if ("mapKey" in ev && ev.mapKey !== undefined) out.mapKey = ev.mapKey;
    return out;
  };

  const buildKeyedFailure = (
    ev: Record<string, unknown>,
    error: unknown,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = { key: ev.key, error };
    if ("index" in ev && ev.index !== undefined) out.index = ev.index;
    if ("mapKey" in ev && ev.mapKey !== undefined) out.mapKey = ev.mapKey;
    return out;
  };

  const allFn = (name: string, entries: Record<string, unknown>) =>
    scopeFn(name, entries, async (sctxRaw, handlesRaw) => {
      const sctx = sctxRaw as {
        select(h: unknown): AsyncIterable<Record<string, unknown>>;
      };
      const handles = handlesRaw as Record<string, unknown>;
      const completed: Record<string, unknown>[] = [];
      const failures: Record<string, unknown>[] = [];
      const assembled: Record<string, unknown> = {};

      for (const [k, v] of Object.entries(handles)) {
        if (Array.isArray(v)) assembled[k] = new Array(v.length);
        else if (v instanceof Map) assembled[k] = new Map<unknown, unknown>();
      }

      for await (const ev of sctx.select(handles)) {
        const outcome = classifyEntryOutcome(ev.result);
        const k = ev.key as string;
        if (outcome.ok) {
          completed.push(buildKeyedSuccess(ev, outcome.value));
          if (typeof ev.index === "number") {
            (assembled[k] as unknown[])[ev.index] = outcome.value;
          } else if ("mapKey" in ev && ev.mapKey !== undefined) {
            (assembled[k] as Map<unknown, unknown>).set(
              ev.mapKey,
              outcome.value,
            );
          } else {
            assembled[k] = outcome.value;
          }
        } else {
          failures.push(buildKeyedFailure(ev, outcome.error));
        }
      }

      if (failures.length > 0) {
        return {
          ok: false as const,
          error: {
            code: "SomeEntriesFailed" as const,
            message: `${failures.length} entry(ies) failed in scope "${name}"`,
            details: { failures, completed },
          },
        };
      }
      return { ok: true as const, result: assembled };
    });

  const firstFn = (name: string, entries: Record<string, unknown>) =>
    scopeFn(name, entries, async (sctxRaw, handlesRaw) => {
      const sctx = sctxRaw as {
        select(h: unknown): AsyncIterable<Record<string, unknown>>;
      };
      const failures: Record<string, unknown>[] = [];
      for await (const ev of sctx.select(handlesRaw)) {
        const outcome = classifyEntryOutcome(ev.result);
        if (outcome.ok) {
          return {
            ok: true as const,
            result: buildKeyedSuccess(ev, outcome.value),
          };
        }
        failures.push(buildKeyedFailure(ev, outcome.error));
      }
      return {
        ok: false as const,
        error: {
          code: "NoEntryCompleted" as const,
          message: `No entry completed successfully in scope "${name}"`,
          details: { failures },
        },
      };
    });

  const atLeastFn = (
    name: string,
    count: number,
    entries: Record<string, unknown>,
  ) =>
    scopeFn(name, entries, async (sctxRaw, handlesRaw) => {
      if (count <= 0) return { ok: true as const, result: [] };
      const sctx = sctxRaw as {
        select(h: unknown): AsyncIterable<Record<string, unknown>>;
      };
      const handles = handlesRaw as Record<string, unknown>;
      let total = 0;
      for (const v of Object.values(handles)) {
        if (Array.isArray(v)) total += v.length;
        else if (v instanceof Map) total += v.size;
        else total += 1;
      }
      const completed: Record<string, unknown>[] = [];
      const failures: Record<string, unknown>[] = [];
      let seen = 0;

      if (total < count) {
        return {
          ok: false as const,
          error: {
            code: "QuorumNotMet" as const,
            message: `Quorum of ${count} cannot be met with ${total} entries in scope "${name}"`,
            details: { required: count, got: 0, failures, completed },
          },
        };
      }

      for await (const ev of sctx.select(handles)) {
        seen += 1;
        const outcome = classifyEntryOutcome(ev.result);
        if (outcome.ok) {
          completed.push(buildKeyedSuccess(ev, outcome.value));
          if (completed.length >= count) {
            return { ok: true as const, result: completed };
          }
        } else {
          failures.push(buildKeyedFailure(ev, outcome.error));
        }
        if (completed.length + (total - seen) < count) {
          return {
            ok: false as const,
            error: {
              code: "QuorumNotMet" as const,
              message: `Quorum of ${count} not met in scope "${name}" (got ${completed.length})`,
              details: {
                required: count,
                got: completed.length,
                failures,
                completed,
              },
            },
          };
        }
      }
      return {
        ok: false as const,
        error: {
          code: "QuorumNotMet" as const,
          message: `Quorum of ${count} not met in scope "${name}" (got ${completed.length})`,
          details: {
            required: count,
            got: completed.length,
            failures,
            completed,
          },
        },
      };
    });

  const atMostFn = (
    name: string,
    count: number,
    entries: Record<string, unknown>,
  ) =>
    scopeFn(name, entries, async (sctxRaw, handlesRaw) => {
      if (count <= 0) return [];
      const sctx = sctxRaw as {
        select(h: unknown): AsyncIterable<Record<string, unknown>>;
      };
      const completed: Record<string, unknown>[] = [];
      for await (const ev of sctx.select(handlesRaw)) {
        const outcome = classifyEntryOutcome(ev.result);
        if (outcome.ok) {
          completed.push(buildKeyedSuccess(ev, outcome.value));
          if (completed.length >= count) return completed;
        }
      }
      return completed;
    });

  const someFn = (name: string, entries: Record<string, unknown>) =>
    scopeFn(name, entries, async (sctxRaw, handlesRaw) => {
      const sctx = sctxRaw as {
        select(h: unknown): AsyncIterable<Record<string, unknown>>;
      };
      const completed: Record<string, unknown>[] = [];
      for await (const ev of sctx.select(handlesRaw)) {
        const outcome = classifyEntryOutcome(ev.result);
        if (outcome.ok) completed.push(buildKeyedSuccess(ev, outcome.value));
      }
      return completed;
    });

  return { scopeFn, allFn, firstFn, atLeastFn, atMostFn, someFn };
}
