import type {
  ClientMode,
  FindOptions,
  Predicate,
  QueryPredicate,
  SigkillOutcome,
  StorageDriver,
  TimeBoundary,
  WhereTemplateRecord,
  WorkflowId,
  WorkflowRow,
} from "../types";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { createWhereScopeProxy, resolveSortOption } from "../types/search-query";
import { validateStandardSchema } from "../internal/standard-schema";
import { storableText } from "../internal/storable";
import type {
  BackendQuerySpec,
  RequestManualEscalationRecord,
  SignalledOutcome,
  StorageBackend,
  StorageSchemaCatalog,
  WorkflowStartTime,
} from "../internal/storage-backend";
import type { WorkerSession } from "../internal/worker-session";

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

/**
 * The start delay and deadline of a new workflow. Relative values are left
 * for the backend to anchor when it records the start; a numeric deadline
 * counts from the end of the delay.
 */
export function resolveStartTiming(
  delay: TimeBoundary | undefined,
  deadline: TimeBoundary | undefined,
): {
  readonly scheduledAt: WorkflowStartTime | null;
  readonly deadlineAt: WorkflowStartTime | null;
} {
  const scheduledAt =
    delay === undefined
      ? null
      : delay instanceof Date
        ? delay
        : { secondsFromNow: delay };
  if (deadline === undefined) return { scheduledAt, deadlineAt: null };
  if (deadline instanceof Date) return { scheduledAt, deadlineAt: deadline };
  if (delay instanceof Date) {
    return {
      scheduledAt,
      deadlineAt: new Date(delay.getTime() + deadline * 1000),
    };
  }
  return {
    scheduledAt,
    deadlineAt: { secondsFromNow: (delay ?? 0) + deadline },
  };
}

export function parseFindArguments<TWhere extends WhereTemplateRecord>(
  arg0?:
    | QueryPredicate<TWhere>
    | (FindOptions<TWhere> & {
        readonly fields?: Readonly<Record<string, true | undefined>>;
      }),
  arg1?: FindOptions<TWhere> & {
    readonly fields?: Readonly<Record<string, true | undefined>>;
  },
): {
  readonly querySpec: BackendQuerySpec;
  readonly hasFieldsPrefetch: boolean;
} {
  let where: Predicate | true | undefined;
  let opts:
    | (FindOptions<TWhere> & {
        readonly fields?: Readonly<Record<string, true | undefined>>;
      })
    | undefined;

  if (typeof arg0 === "function") {
    const scope = createWhereScopeProxy("");
    where = (arg0 as (s: unknown) => Predicate | true)(scope);
    opts = arg1;
  } else {
    where = undefined;
    opts = arg0;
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

export function parseCountArgument<TWhere extends WhereTemplateRecord>(
  arg0?: QueryPredicate<TWhere> | Record<string, never>,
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

export async function decodeFieldIfPresent(
  target: Record<string, unknown>,
  key: string,
  schema: StandardSchemaV1 | undefined,
  context: string,
  skipWhenNull = false,
): Promise<void> {
  if (!(key in target) || !schema) return;
  const val = target[key];
  if (skipWhenNull && val === null) return;
  target[key] = await validateStandardSchema(schema, val, context);
}

export async function decodeWorkflowRow(
  wfMeta: {
    readonly name: string;
    readonly argsSchema?: StandardSchemaV1;
    readonly metadataSchema?: StandardSchemaV1;
    readonly resultSchema?: StandardSchemaV1;
  },
  row: Partial<WorkflowRow>,
): Promise<Partial<WorkflowRow>> {
  const copy: Record<string, unknown> = { ...row };
  await decodeFieldIfPresent(
    copy,
    "args",
    wfMeta.argsSchema,
    `${wfMeta.name}.args`,
  );
  await decodeFieldIfPresent(
    copy,
    "metadata",
    wfMeta.metadataSchema,
    `${wfMeta.name}.metadata`,
  );
  await decodeFieldIfPresent(
    copy,
    "result",
    wfMeta.resultSchema,
    `${wfMeta.name}.result`,
    true,
  );
  return copy as Partial<WorkflowRow>;
}

export function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

export async function buildManualEscalationRecord(
  escalation: unknown,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  contextLabel: string,
): Promise<RequestManualEscalationRecord> {
  const esc = escalation as {
    readonly code?: string;
    readonly message?: string;
    readonly type?: string | null;
    readonly details?: unknown;
  };
  const message = storableText(String(esc?.message ?? ""));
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
    const validatedDetails = isStandardSchema(errDef)
      ? await validateStandardSchema(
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
        result: validatedDetails,
      },
    };
  }
  return {
    code: null,
    message,
    errorType: esc?.type == null ? null : storableText(esc.type),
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
  readonly pollMs: number;
  readonly signal?: AbortSignal;
  readonly assertAvailable: () => void;
}): Promise<TResult> {
  const {
    subscribe,
    onSubscribed,
    checkOnce,
    pollMs,
    signal,
    assertAvailable,
  } = params;
  assertAvailable();
  throwIfAborted(signal);

  let wakeResolve: (() => void) | null = null;
  let wakeSeq = 0;
  const triggerWake = () => {
    wakeSeq += 1;
    if (wakeResolve) {
      const r = wakeResolve;
      wakeResolve = null;
      r();
    }
  };

  const unlisten = await subscribe(triggerWake);
  try {
    let skipInitialCheck = false;
    if (onSubscribed) {
      const res = await onSubscribed();
      skipInitialCheck = Boolean(res?.skipInitialCheck);
    }
    for (;;) {
      assertAvailable();
      throwIfAborted(signal);
      const seenWakeSeq = wakeSeq;

      if (skipInitialCheck && seenWakeSeq === 0) {
        skipInitialCheck = false;
      } else {
        skipInitialCheck = false;
        const settled = await checkOnce();
        if (settled !== null) {
          return settled;
        }
      }

      if (wakeSeq !== seenWakeSeq) {
        continue;
      }

      await new Promise<void>((resolve, reject) => {
        const pollTimer = setTimeout(() => {
          cleanup();
          resolve();
        }, pollMs);

        const onAbort = () => {
          cleanup();
          reject(
            signal?.reason ??
              new DOMException("The operation was aborted.", "AbortError"),
          );
        };

        const cleanup = () => {
          clearTimeout(pollTimer);
          signal?.removeEventListener("abort", onAbort);
          if (wakeResolve === onNotify) {
            wakeResolve = null;
          }
        };

        const onNotify = () => {
          cleanup();
          resolve();
        };

        wakeResolve = onNotify;
        signal?.addEventListener("abort", onAbort, { once: true });
      });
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
    pollMs: ctx.getFallbackIntervalMs(),
    assertAvailable,
  });
}
