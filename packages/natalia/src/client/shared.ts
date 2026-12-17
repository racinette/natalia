import type {
  ClientMode,
  FetchableHandle,
  FetchRowOptions,
  Predicate,
  QueryableNamespace,
  SearchSortOption,
  SigkillOutcome,
  StorageDriver,
  WhereTemplateRecord,
  WorkflowId,
  WorkflowRow,
  ZodSchema,
} from "../types";
import { createWhereScopeProxy, resolveSortOption } from "../types/search-query";
import type { RuntimeClock } from "../internal/clock";
import { decodeDeclaredErrorDetails } from "../internal/declared-errors";
import { decodeSchema, encodeSchema, isZodSchema } from "../internal/zod-schema";
import { createWakeSignal } from "../internal/event-loop";
import {
  resolveStartTiming,
  type BackendQuerySpec,
  type RequestManualEscalationRecord,
  type SignalledOutcome,
  type StorageBackend,
  type StorageSchemaCatalog,
} from "../internal/storage-backend";
import type { WorkerSession } from "../internal/worker-session";

export { resolveStartTiming };

// =============================================================================
// SHARED CLIENT RUNTIME CONTEXT & HELPER TYPES
// =============================================================================

/**
 * Runs `fn` with the backend, in the caller's session (`raw`) or, with `raw`
 * undefined, with each backend call a transaction of its own.
 */
export type TxRunner<TRaw> = <R>(
  fn: (backend: StorageBackend<TRaw>, raw: TRaw | undefined) => Promise<R>,
) => Promise<R>;

export interface RawStepDefLike {
  readonly name?: string;
  readonly compensation?: RawPrimitiveMapsLike;
}

export interface RawPrimitiveMapsLike {
  readonly name?: string;
  readonly channels?: Record<string, unknown>;
  readonly streams?: Record<string, unknown>;
  readonly events?: Record<string, unknown>;
  readonly attributes?: Record<string, unknown>;
  readonly errors?: Record<string, unknown>;
  readonly steps?: Record<string, RawStepDefLike>;
  readonly childWorkflows?: Record<string, RawPrimitiveMapsLike>;
  readonly externalWorkflows?: Record<string, RawPrimitiveMapsLike>;
}

export interface ClientRuntimeContext<TRaw> {
  readonly driver: StorageDriver<unknown>;
  readonly schemaCatalog: StorageSchemaCatalog;
  readonly rawWorkflowsByName: ReadonlyMap<string, RawPrimitiveMapsLike>;
  readonly rawStepsByName: ReadonlyMap<string, RawStepDefLike>;
  readonly registeredWorkers: Set<{ readonly stop: () => Promise<void> }>;
  getBackend(): StorageBackend<TRaw>;
  getFallbackIntervalMs(): number;
  workerSession(): WorkerSession;
}

// =============================================================================
// PURE QUERY, TIMING, AND DECODING HELPERS
// =============================================================================

export function parseFindArguments(
  arg0?: unknown,
  arg1?: unknown,
): {
  readonly querySpec: BackendQuerySpec;
  readonly hasFieldsPrefetch: boolean;
} {
  let where: Predicate | true | undefined;
  let opts:
    | {
        readonly sort?: SearchSortOption<WhereTemplateRecord>;
        readonly limit?: number;
        readonly fields?: Readonly<Record<string, true | undefined>>;
      }
    | undefined;

  if (typeof arg0 === "function") {
    const scope = createWhereScopeProxy("");
    where = (arg0 as (s: unknown) => Predicate | true)(scope);
    opts = arg1 as typeof opts;
  } else {
    where = undefined;
    opts = arg0 as typeof opts;
  }

  const hasFieldsPrefetch = Boolean(opts && opts.fields !== undefined);
  return {
    querySpec: {
      where,
      sort: resolveSortOption(opts?.sort),
      limit: opts?.limit,
      fields: opts?.fields,
    },
    hasFieldsPrefetch,
  };
}

export function parseCountArgument(
  arg0?: unknown,
): Predicate | true | undefined {
  if (typeof arg0 === "function") {
    const scope = createWhereScopeProxy("");
    return (arg0 as (s: unknown) => Predicate | true)(scope);
  }
  return undefined;
}

export function attachPrefetchedRow<THandle extends object>(
  handle: THandle,
  hasFieldsPrefetch: boolean,
  row: unknown,
): THandle {
  if (hasFieldsPrefetch) {
    Object.defineProperty(handle, "row", {
      value: Object.freeze({ ...(row as Record<string, unknown>) }),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return handle;
}

export function buildFetchRow<TRow>(
  load: (
    fields: Readonly<Record<string, true | undefined>> | undefined,
  ) => Promise<Partial<TRow> | undefined>,
): FetchableHandle<TRow>["fetchRow"] {
  return (async (opts?: FetchRowOptions<TRow>) => {
    return load(
      opts?.fields as Readonly<Record<string, true | undefined>> | undefined,
    );
  }) as FetchableHandle<TRow>["fetchRow"];
}

export function buildQueryableNamespace<
  THandle extends object,
  TWhere extends WhereTemplateRecord,
  TRow,
  TId,
  TItem extends { readonly row: Partial<TRow> },
  TGetHandle extends object = THandle,
>(spec: {
  readonly get: (id: TId) => TGetHandle;
  readonly find: (querySpec: BackendQuerySpec) => Promise<readonly TItem[]>;
  readonly count: (where: Predicate | true | undefined) => Promise<number>;
  readonly toHandle: (item: TItem) => THandle;
  readonly decodeRow?: (row: Partial<TRow>) => Partial<TRow>;
}): Omit<QueryableNamespace<THandle, TWhere, TRow, TId>, "get"> & {
  get(id: TId): TGetHandle;
} {
  const find = (async (arg0?: unknown, arg1?: unknown) => {
    const { querySpec, hasFieldsPrefetch } = parseFindArguments(arg0, arg1);
    const items = await spec.find(querySpec);
    return items.map((item) => {
      const handle = spec.toHandle(item);
      const row = hasFieldsPrefetch
        ? spec.decodeRow
          ? spec.decodeRow(item.row)
          : item.row
        : undefined;
      return attachPrefetchedRow(handle, hasFieldsPrefetch, row);
    });
  }) as QueryableNamespace<THandle, TWhere, TRow, TId>["find"];

  const count = (async (arg0?: unknown) => {
    const where = parseCountArgument(arg0);
    return spec.count(where);
  }) as QueryableNamespace<THandle, TWhere, TRow, TId>["count"];

  return {
    get: spec.get,
    find,
    count,
  };
}

export function decodeFieldIfPresent(
  target: Record<string, unknown>,
  key: string,
  schema: ZodSchema | undefined,
  context: string,
  skipWhenNull = false,
): void {
  if (!(key in target) || !schema) return;
  const val = target[key];
  if (skipWhenNull && val === null) return;
  target[key] = decodeSchema(schema, val, context);
}

export function decodeWorkflowRow(
  wfMeta: {
    readonly name: string;
    readonly argsSchema?: ZodSchema;
    readonly metadataSchema?: ZodSchema;
    readonly resultSchema?: ZodSchema;
    readonly errors?: Readonly<Record<string, unknown>>;
  },
  row: Partial<WorkflowRow>,
): Partial<WorkflowRow> {
  const copy: Record<string, unknown> = { ...row };
  decodeFieldIfPresent(
    copy,
    "args",
    wfMeta.argsSchema,
    `${wfMeta.name}.args`,
  );
  decodeFieldIfPresent(
    copy,
    "metadata",
    wfMeta.metadataSchema,
    `${wfMeta.name}.metadata`,
  );
  decodeFieldIfPresent(
    copy,
    "result",
    wfMeta.resultSchema,
    `${wfMeta.name}.result`,
    true,
  );
  if (
    "error" in copy &&
    copy.error !== null &&
    typeof copy.error === "object" &&
    wfMeta.errors
  ) {
    const err = copy.error as {
      readonly code?: string | null;
      readonly type?: string | null;
      readonly message?: string | null;
      readonly details?: unknown;
    };
    const errCode =
      typeof err.code === "string"
        ? err.code
        : typeof err.type === "string"
          ? err.type
          : null;
    if (errCode !== null) {
      copy.error = {
        ...err,
        details: decodeDeclaredErrorDetails(
          wfMeta.errors,
          errCode,
          err.details,
          wfMeta.name,
        ),
      };
    }
  }
  return copy as Partial<WorkflowRow>;
}

export function buildManualEscalationRecord(
  escalation: unknown,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  contextLabel: string,
): RequestManualEscalationRecord {
  const esc = escalation as {
    readonly code?: string;
    readonly message?: string;
    readonly type?: string | null;
    readonly details?: unknown;
  };
  const message = String(esc?.message ?? "");
  if (typeof esc?.code === "string") {
    const errDef = errorDefs?.[esc.code];
    if (errDef === undefined) {
      throw new Error(
        `Undeclared error code "${esc.code}" for ${contextLabel}.escalateToManual`,
      );
    }
    if (errDef === true) {
      return {
        code: esc.code,
        message,
        errorType: null,
        details: undefined,
      };
    }
    const encodedDetails = isZodSchema(errDef)
      ? encodeSchema(
          errDef,
          esc.details,
          `${contextLabel}.errors.${esc.code}`,
        )
      : esc.details;
    return {
      code: esc.code,
      message,
      errorType: null,
      details: {
        ok: true,
        status: "serialized",
        result: encodedDetails,
      },
    };
  }
  return {
    code: null,
    message,
    errorType: esc?.type == null ? null : esc.type,
    details: { status: "unspecified" },
  };
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw (
      signal.reason ??
      new DOMException("The operation was aborted.", "AbortError")
    );
  }
}

export function isSignalled(
  outcome: { readonly status: string },
): outcome is SignalledOutcome {
  return outcome.status === "signalled";
}

// =============================================================================
// WATCH LOOPS & SIGNALLED-INBOX SETTLEMENT
// =============================================================================

export async function runWatchLoop<TResult>(params: {
  readonly subscribe: (triggerWake: () => void) => Promise<() => Promise<void>>;
  readonly onSubscribed?: () => Promise<
    { readonly skipInitialCheck?: boolean } | void
  >;
  readonly checkOnce: () => Promise<TResult | null>;
  readonly clock: RuntimeClock;
  readonly pollMs: number;
  readonly signal?: AbortSignal;
  readonly assertAvailable: () => void;
}): Promise<TResult> {
  const {
    subscribe,
    onSubscribed,
    checkOnce,
    clock,
    pollMs,
    signal,
    assertAvailable,
  } = params;
  assertAvailable();
  throwIfAborted(signal);

  const wake = createWakeSignal();
  const unlisten = await subscribe(() => wake.notify());
  try {
    let beforeCheck = wake.version;
    let skipInitialCheck = false;
    if (onSubscribed) {
      const res = await onSubscribed();
      skipInitialCheck = Boolean(res?.skipInitialCheck);
    }
    for (;;) {
      assertAvailable();
      throwIfAborted(signal);

      if (skipInitialCheck && wake.version === beforeCheck) {
        skipInitialCheck = false;
      } else {
        skipInitialCheck = false;
        beforeCheck = wake.version;
        const settled = await checkOnce();
        if (settled !== null) {
          return settled;
        }
      }

      const wait = await wake.waitSince(beforeCheck, {
        fallbackMs: pollMs,
        clock,
        signal,
        unref: false,
      });
      if (wait === "aborted") {
        throwIfAborted(signal);
      }
    }
  } finally {
    await unlisten();
  }
}

/**
 * Wait until a root workflow its owner was signalled to kill has settled,
 * and report how: `terminated`, or `already_terminal` if it ended otherwise
 * first.
 */
export async function awaitWorkflowSettled<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  definitionName: string,
  target: { readonly id?: WorkflowId; readonly idempotencyKey: string },
  assertAvailable: () => void,
): Promise<SigkillOutcome> {
  const backend = ctx.getBackend();
  return runWatchLoop({
    subscribe: (triggerWake) =>
      backend.subscribeWorkflowSettlement(definitionName, (key) => {
        if (!key || key === target.idempotencyKey) triggerWake();
      }),
    checkOnce: async () => {
      const snap = await backend.fetchWorkflowWaitSnapshot(
        undefined,
        definitionName,
        target,
      );
      if (snap.state === "live") return null;
      if (snap.state === "not_found") return { status: "not_found" } as const;
      return snap.status === "terminated" &&
        snap.terminationReason === "terminated_by_signal"
        ? ({ status: "terminated" } as const)
        : ({ status: "already_terminal", current: snap.status } as const);
    },
    clock: backend.clock,
    pollMs: ctx.getFallbackIntervalMs(),
    assertAvailable,
  });
}

/**
 * Take an operator action on a request or request compensation. One a
 * worker holds is only `signalled` to that worker, which applies it. Outside
 * a session, act again until the action is no longer just signalled,
 * waking on each settlement notification and at the fallback interval,
 * and report what `reported` makes of that outcome. Inside one nothing can
 * be waited for, so report `whenSignalled`.
 */
export async function untilApplied<
  TRaw,
  TOutcome extends { readonly status: string },
>(
  ctx: ClientRuntimeContext<TRaw>,
  params: {
    readonly mode: ClientMode;
    readonly runTx: TxRunner<TRaw>;
    readonly act: (
      backend: StorageBackend<TRaw>,
      raw: TRaw | undefined,
    ) => Promise<TOutcome | SignalledOutcome>;
    readonly subscribe: (
      backend: StorageBackend<TRaw>,
      triggerWake: () => void,
    ) => Promise<() => Promise<void>>;
    readonly whenSignalled: TOutcome;
    readonly reported: (outcome: TOutcome) => TOutcome;
    readonly assertAvailable: () => void;
  },
): Promise<TOutcome> {
  const first = await params.runTx(params.act);
  if (!isSignalled(first)) return first;
  if (params.mode !== "unbound") return params.whenSignalled;
  const backend = ctx.getBackend();
  return runWatchLoop({
    subscribe: (triggerWake) => params.subscribe(backend, triggerWake),
    checkOnce: async () => {
      const outcome = await params.runTx(params.act);
      return isSignalled(outcome) ? null : params.reported(outcome);
    },
    clock: backend.clock,
    pollMs: ctx.getFallbackIntervalMs(),
    assertAvailable: params.assertAvailable,
  });
}

/**
 * Wait until the worker holding a topic consumer has applied what was left
 * in its inbox, or, if it lets go first, until that is applied here.
 */
export async function awaitTopicConsumerInbox<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  topicName: string,
  consumerName: string,
  assertAvailable: () => void,
): Promise<void> {
  const backend = ctx.getBackend();
  await runWatchLoop({
    subscribe: (triggerWake) =>
      backend.subscribeTopicNotify(topicName, triggerWake),
    checkOnce: async () =>
      (await backend.settleTopicConsumerInbox(topicName, consumerName))
        ? true
        : null,
    clock: backend.clock,
    pollMs: ctx.getFallbackIntervalMs(),
    assertAvailable,
  });
}
