import type {
  AnyScheduleDefinition,
  AnyWorkflowHeader,
  AttachedChildWorkflowExternalHandle,
  AttachedChildWorkflowId,
  AttachedChildWorkflowNamespaceExternal,
  AttemptHandle,
  BoundOperatorSession,
  ClientMode,
  CompensationBlockNamespaceExternal,
  CompensationBlockRow,
  CompensationBlockUniqueHandleExternal,
  CompensationId,
  DeadLetterHandleExternal,
  DeadLetterId,
  DeadLetterNamespaceExternal,
  DeadLetterRetryOptions,
  DeadLetterRow,
  FetchRowOptions,
  FindOptions,
  HaltHandle,
  HaltRecord,
  HaltsNamespaceExternal,
  InferSessionRaw,
  OperatorAttemptsNamespaceExternal,
  Predicate,
  QueryPredicate,
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate,
  QueueHandlerRegistrationOptions,
  QueueNamespaceExternal,
  RequestCompensationInstanceId,
  RequestCompensationNamespaceExternal,
  RequestCompensationRow,
  RequestCompensationUniqueHandleExternal,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  RequestHandleExternal,
  RequestId,
  RequestNamespaceExternal,
  RequestRow,
  ScheduleClientAccessor,
  ScheduleDefinitions,
  GroundedScheduleHandleExternal,
  ScheduleHandleExternal,
  ScheduleId,
  ScheduleRow,
  SigkillOutcome,
  StorageDriver,
  TimeBoundary,
  TopicConsumerHandleExternal,
  TopicConsumerRow,
  TopicConsumersNamespaceExternal,
  TopicDefinitions,
  TopicNamespaceExternal,
  TopLevelWorkflowHeader,
  WhereTemplateRecord,
  WorkflowClient,
  WorkflowClientAccessor,
  WorkflowClientOptions,
  WorkflowClientSurface,
  WorkflowHandleExternal,
  WorkflowId,
  WorkflowRow,
  TopicConsumerAttempt,
} from "./types";
import type { StandardSchemaV1 } from "./types/standard-schema";
import { DEFAULT_FALLBACK_INTERVAL_MS } from "./internal/due-timer";
import { createWhereScopeProxy, resolveSortOption } from "./types/search-query";
import {
  getNextCronTick,
  parseCronExpression,
  validateTimezone,
} from "./internal/cron";
import { SYSTEM_CLOCK } from "./internal/clock";
import { SessionClosedError } from "./internal/errors";
import { startQueueHandlerWorker } from "./internal/queue-worker";
import {
  startRequestHandlerWorker,
  type RequestWorkerOptions,
} from "./internal/request-worker";
import {
  startTopicConsumerWorker,
  type TopicWorkerRegistrationOptions,
} from "./internal/topic-worker";
import { buildStorageSchemaCatalog } from "./internal/schema-catalog";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./internal/standard-schema";
import { storableText } from "./internal/storable";
import {
  getStorageBackend,
  tryGetStorageBackend,
  type BackendQuerySpec,
  type PrimitivePlaneTarget,
  type RegisteredChildWorkflowMeta,
  type RegisteredWorkflowMeta,
  type RequestManualEscalationRecord,
  type SignalledOutcome,
  type StorageBackend,
  type StorageSchemaCatalog,
  type WorkflowStartTime,
} from "./internal/storage-backend";
import { WorkerSession } from "./internal/worker-session";

// =============================================================================
// INTERNAL HELPERS
// =============================================================================

type TxRunner<TRaw> = <R>(
  fn: (backend: StorageBackend<TRaw>, raw: TRaw) => Promise<R>,
) => Promise<R>;

/**
 * The start delay and deadline of a new workflow. Relative values are left
 * for the backend to anchor when it records the start; a numeric deadline
 * counts from the end of the delay.
 */
function resolveStartTiming(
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

function parseFindArguments<TWhere extends WhereTemplateRecord>(
  arg0?: QueryPredicate<TWhere> | (FindOptions<TWhere> & { readonly fields?: Readonly<Record<string, true | undefined>> }),
  arg1?: FindOptions<TWhere> & { readonly fields?: Readonly<Record<string, true | undefined>> },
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

function parseCountArgument<TWhere extends WhereTemplateRecord>(
  arg0?: QueryPredicate<TWhere> | Record<string, never>,
): Predicate | true | undefined {
  if (typeof arg0 === "function") {
    const scope = createWhereScopeProxy("");
    return (arg0 as (s: unknown) => Predicate | true)(scope);
  }
  return undefined;
}

function attachPrefetchedRow<THandle extends object>(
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

async function decodeFieldIfPresent(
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

interface RawStepDefLike {
  readonly name?: string;
  readonly compensation?: RawPrimitiveMapsLike;
}

interface RawPrimitiveMapsLike {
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

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

async function buildManualEscalationRecord(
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

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw (
      signal.reason ??
      new DOMException("The operation was aborted.", "AbortError")
    );
  }
}

function isSignalled(
  outcome: { readonly status: string },
): outcome is SignalledOutcome {
  return outcome.status === "signalled";
}

async function runWatchLoop<TResult>(params: {
  readonly subscribe: (triggerWake: () => void) => Promise<() => Promise<void>>;
  readonly checkOnce: () => Promise<TResult | null>;
  readonly pollMs: number;
  readonly signal?: AbortSignal;
  readonly assertAvailable: () => void;
}): Promise<TResult> {
  const { subscribe, checkOnce, pollMs, signal, assertAvailable } = params;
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
    for (;;) {
      assertAvailable();
      throwIfAborted(signal);
      const seenWakeSeq = wakeSeq;

      const settled = await checkOnce();
      if (settled !== null) {
        return settled;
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

function targetRootDefinitionName(target: PrimitivePlaneTarget): string {
  switch (target.kind) {
    case "workflow":
      return target.definitionName;
    case "child":
      return target.parentDefinitionName;
    case "comp":
      return target.workflowDefinitionName;
  }
}

function buildPrimitivePlane<TRaw>(params: {
  readonly decl: RawPrimitiveMapsLike | undefined;
  readonly target: PrimitivePlaneTarget;
  readonly mode: ClientMode;
  readonly runTx: TxRunner<TRaw>;
  readonly getBackend: () => StorageBackend<TRaw>;
  readonly getPollMs: () => number;
  readonly assertAvailable: () => void;
}): {
  readonly channels: Record<string, unknown>;
  readonly streams: Record<string, unknown>;
  readonly events: Record<string, unknown>;
  readonly attributes: Record<string, unknown>;
} {
  const { decl, target, mode, runTx, getBackend, getPollMs, assertAvailable } =
    params;
  const channels: Record<string, unknown> = {};
  const streams: Record<string, unknown> = {};
  const events: Record<string, unknown> = {};
  const attributes: Record<string, unknown> = {};
  const rootDefName = targetRootDefinitionName(target);

  if (decl?.channels) {
    for (const [chName, rawSchema] of Object.entries(decl.channels)) {
      channels[chName] = {
        send: async (data: unknown) => {
          assertAvailable();
          if (isStandardSchema(rawSchema)) {
            await validateStandardSchema(
              rawSchema,
              data,
              `${rootDefName}.channels.${chName}`,
            );
          }
          return runTx((backend, raw) =>
            backend.sendChannelMessage(raw, target, chName, data),
          );
        },
      };
    }
  }

  if (decl?.streams) {
    for (const [stName, rawSchema] of Object.entries(decl.streams)) {
      const readNowait = async (offset: number) => {
        const res = await runTx((backend, raw) =>
          backend.readStreamOffset(raw, target, stName, offset),
        );
        if (!res.ok) return res;
        const decoded = isStandardSchema(rawSchema)
          ? await validateStandardSchema(
              rawSchema,
              res.data,
              `${rootDefName}.streams.${stName}`,
            )
          : res.data;
        return {
          ok: true as const,
          status: "read" as const,
          data: decoded,
          offset: res.offset,
        };
      };

      const reader: Record<string, unknown> = { readNowait };
      if (mode === "unbound") {
        reader.read = async (
          offset: number,
          opts?: { readonly signal?: AbortSignal },
        ) =>
          runWatchLoop({
            subscribe: (wake) =>
              getBackend().subscribePrimitiveWatch(rootDefName, () => wake()),
            checkOnce: async () => {
              const snap = await readNowait(offset);
              return snap.status === "not_set" ? null : snap;
            },
            pollMs: getPollMs(),
            signal: opts?.signal,
            assertAvailable,
          });
      }
      streams[stName] = reader;
    }
  }

  if (decl?.events) {
    for (const evName of Object.keys(decl.events)) {
      const isSet = async () =>
        runTx((backend, raw) => backend.checkEventSet(raw, target, evName));

      const accessor: Record<string, unknown> = { isSet };
      if (mode === "unbound") {
        accessor.wait = async (opts?: { readonly signal?: AbortSignal }) =>
          runWatchLoop({
            subscribe: (wake) =>
              getBackend().subscribePrimitiveWatch(rootDefName, () => wake()),
            checkOnce: async () => {
              const snap = await isSet();
              return snap.status === "not_set" ? null : snap;
            },
            pollMs: getPollMs(),
            signal: opts?.signal,
            assertAvailable,
          });
      }
      events[evName] = accessor;
    }
  }

  if (decl?.attributes) {
    for (const [attrName, rawSchema] of Object.entries(decl.attributes)) {
      const fetchAttr = async (afterVersion?: number) => {
        const res = await runTx((backend, raw) =>
          backend.getAttributeSnapshot(raw, target, attrName, afterVersion),
        );
        if (!res.ok) return res;
        const decoded = isStandardSchema(rawSchema)
          ? await validateStandardSchema(
              rawSchema,
              res.value,
              `${rootDefName}.attributes.${attrName}`,
            )
          : res.value;
        return {
          ok: true as const,
          status: "ok" as const,
          value: decoded,
          version: res.version,
        };
      };

      const accessor: Record<string, unknown> = {
        getNowait: () => fetchAttr(undefined),
      };
      if (mode === "unbound") {
        accessor.get = async (opts?: {
          readonly signal?: AbortSignal;
          readonly afterVersion?: number;
        }) =>
          runWatchLoop({
            subscribe: (wake) =>
              getBackend().subscribePrimitiveWatch(rootDefName, () => wake()),
            checkOnce: async () => {
              const snap = await fetchAttr(opts?.afterVersion);
              return snap.status === "not_set" ? null : snap;
            },
            pollMs: getPollMs(),
            signal: opts?.signal,
            assertAvailable,
          });
      }
      attributes[attrName] = accessor;
    }
  }

  return { channels, streams, events, attributes };
}

// =============================================================================
// ABSTRACT WORKFLOW CLIENT
// =============================================================================

/**
 * Generic client surface shared by concrete clients and the executable engine.
 */
export abstract class AbstractWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> implements WorkflowClient<TWfs, TDriver, TSchedules, TTopics>
{
  public readonly driver: TDriver;
  protected readonly schemaCatalog: StorageSchemaCatalog;
  private readonly rawWorkflowDefs: Readonly<Record<string, unknown>>;
  private readonly rawWorkflowsByName = new Map<string, RawPrimitiveMapsLike>();
  private readonly rawStepsByName = new Map<string, RawStepDefLike>();
  protected readonly registeredWorkers = new Set<{
    readonly stop: () => Promise<void>;
  }>();

  public readonly workflows: {
    [K in keyof TWfs]: WorkflowClientAccessor<TWfs[K]>;
  };
  public readonly requests: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["requests"];
  public readonly queues: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["queues"];
  public readonly topics: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["topics"];
  public readonly schedules: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["schedules"];
  public readonly compensations: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["compensations"];

  constructor(
    workflows: TWfs,
    driver: TDriver,
    options?: WorkflowClientOptions<TSchedules, TTopics>,
  ) {
    this.driver = driver;
    this.rawWorkflowDefs = workflows;
    this.schemaCatalog = buildStorageSchemaCatalog(workflows, options);
    tryGetStorageBackend(driver)?.registerDefinitions(this.schemaCatalog);

    const visitedRawWfs = new Set<object>();
    const registerRawWfTree = (raw: RawPrimitiveMapsLike | undefined): void => {
      if (!raw || typeof raw !== "object" || visitedRawWfs.has(raw)) return;
      visitedRawWfs.add(raw);
      if (raw.name && !this.rawWorkflowsByName.has(raw.name)) {
        this.rawWorkflowsByName.set(raw.name, raw);
      }
      if (raw.steps) {
        for (const step of Object.values(raw.steps)) {
          if (step && typeof step === "object") {
            if (step.name && !this.rawStepsByName.has(step.name)) {
              this.rawStepsByName.set(step.name, step);
            }
            if (step.compensation?.childWorkflows) {
              for (const compChild of Object.values(
                step.compensation.childWorkflows,
              )) {
                registerRawWfTree(compChild);
              }
            }
          }
        }
      }
      if (raw.childWorkflows) {
        for (const child of Object.values(raw.childWorkflows)) {
          registerRawWfTree(child);
        }
      }
      if (raw.externalWorkflows) {
        for (const ext of Object.values(raw.externalWorkflows)) {
          registerRawWfTree(ext);
        }
      }
    };
    for (const raw of Object.values(workflows)) {
      registerRawWfTree(raw as RawPrimitiveMapsLike);
    }

    const unboundRunner: TxRunner<InferSessionRaw<TDriver>> = async (fn) => {
      this.assertClientAvailable();
      const backend = getStorageBackend(this.driver) as StorageBackend<
        InferSessionRaw<TDriver>
      >;
      return this.driver.session(async (opSession) =>
        fn(backend, opSession.raw as InferSessionRaw<TDriver>),
      );
    };

    const surface = this.buildSurface("unbound", unboundRunner, () =>
      this.assertClientAvailable(),
    );

    this.workflows = surface.workflows;
    this.requests = surface.requests;
    this.queues = surface.queues;
    this.topics = surface.topics;
    this.schedules = surface.schedules;
    this.compensations = surface.compensations;
  }

  async session<R>(
    fn: (
      session: BoundOperatorSession<
        InferSessionRaw<TDriver>,
        "engine",
        TWfs,
        TSchedules,
        TTopics
      >,
    ) => Promise<R>,
  ): Promise<R> {
    this.assertClientAvailable();
    return this.driver.session(async (opSession) => {
      let closed = false;
      const assertSessionOpen = () => {
        this.assertClientAvailable();
        if (closed) {
          throw new SessionClosedError();
        }
      };

      const txRunner: TxRunner<InferSessionRaw<TDriver>> = async (work) => {
        assertSessionOpen();
        const backend = getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >;
        return work(backend, opSession.raw as InferSessionRaw<TDriver>);
      };

      const boundSurface = this.buildSurface(
        "session",
        txRunner,
        assertSessionOpen,
      );

      const boundSession = Object.create(null) as Record<string, unknown>;
      Object.defineProperties(boundSession, {
        capabilities: {
          get: () => {
            assertSessionOpen();
            return opSession.capabilities;
          },
          enumerable: true,
        },
        origin: {
          get: () => {
            assertSessionOpen();
            return opSession.origin;
          },
          enumerable: true,
        },
        raw: {
          get: () => {
            assertSessionOpen();
            return opSession.raw;
          },
          enumerable: true,
        },
        workflows: { value: boundSurface.workflows, enumerable: true },
        requests: { value: boundSurface.requests, enumerable: true },
        queues: { value: boundSurface.queues, enumerable: true },
        topics: { value: boundSurface.topics, enumerable: true },
        schedules: { value: boundSurface.schedules, enumerable: true },
        compensations: { value: boundSurface.compensations, enumerable: true },
      });

      try {
        return await fn(
          boundSession as unknown as BoundOperatorSession<
            InferSessionRaw<TDriver>,
            "engine",
            TWfs,
            TSchedules,
            TTopics
          >,
        );
      } finally {
        closed = true;
      }
    });
  }

  adoptSession(
    raw: InferSessionRaw<TDriver>,
  ): BoundOperatorSession<
    InferSessionRaw<TDriver>,
    "adopted",
    TWfs,
    TSchedules,
    TTopics
  > {
    this.assertClientAvailable();
    const opSession = this.driver.adoptSession(raw);
    const assertOpen = () => this.assertClientAvailable();

    const txRunner: TxRunner<InferSessionRaw<TDriver>> = async (work) => {
      assertOpen();
      const backend = getStorageBackend(this.driver) as StorageBackend<
        InferSessionRaw<TDriver>
      >;
      return work(backend, opSession.raw as InferSessionRaw<TDriver>);
    };

    const boundSurface = this.buildSurface("session", txRunner, assertOpen);

    return {
      capabilities: opSession.capabilities,
      origin: "adopted",
      raw: opSession.raw as InferSessionRaw<TDriver>,
      workflows: boundSurface.workflows,
      requests: boundSurface.requests,
      queues: boundSurface.queues,
      topics: boundSurface.topics,
      schedules: boundSurface.schedules,
      compensations: boundSurface.compensations,
    } as BoundOperatorSession<
      InferSessionRaw<TDriver>,
      "adopted",
      TWfs,
      TSchedules,
      TTopics
    >;
  }

  protected abstract assertClientAvailable(): void;

  /**
   * How long a waiting call relies on notifications before it re-reads
   * storage in case one was lost; also the fallback wake of the handlers it
   * registers.
   */
  /**
   * Wait until a root workflow its owner was signalled to kill has settled,
   * and report how: `terminated`, or `already_terminal` if it ended otherwise
   * first.
   */
  private async awaitWorkflowSettled(
    definitionName: string,
    target: { readonly id?: WorkflowId; readonly idempotencyKey: string },
    assertAvailable: () => void,
  ): Promise<SigkillOutcome> {
    const backend = getStorageBackend(this.driver) as StorageBackend<
      InferSessionRaw<TDriver>
    >;
    return runWatchLoop({
      subscribe: (triggerWake) =>
        backend.subscribeWorkflowSettlement(definitionName, (key) => {
          if (!key || key === target.idempotencyKey) triggerWake();
        }),
      checkOnce: async () => {
        const snap = await this.driver.session((opSession) =>
          backend.fetchWorkflowWaitSnapshot(
            opSession.raw as InferSessionRaw<TDriver>,
            definitionName,
            target,
          ),
        );
        if (snap.state === "live") return null;
        if (snap.state === "not_found") return { status: "not_found" } as const;
        return snap.status === "terminated" &&
          snap.terminationReason === "terminated_by_signal"
          ? ({ status: "terminated" } as const)
          : ({ status: "already_terminal", current: snap.status } as const);
      },
      pollMs: this.getFallbackIntervalMs(),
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
  private async untilApplied<TOutcome extends { readonly status: string }>(params: {
    readonly mode: ClientMode;
    readonly runTx: TxRunner<InferSessionRaw<TDriver>>;
    readonly act: (
      backend: StorageBackend<InferSessionRaw<TDriver>>,
      raw: InferSessionRaw<TDriver>,
    ) => Promise<TOutcome | SignalledOutcome>;
    readonly subscribe: (
      backend: StorageBackend<InferSessionRaw<TDriver>>,
      triggerWake: () => void,
    ) => Promise<() => Promise<void>>;
    readonly whenSignalled: TOutcome;
    readonly reported: (outcome: TOutcome) => TOutcome;
    readonly assertAvailable: () => void;
  }): Promise<TOutcome> {
    const first = await params.runTx(params.act);
    if (!isSignalled(first)) return first;
    if (params.mode !== "unbound") return params.whenSignalled;
    const backend = getStorageBackend(this.driver) as StorageBackend<
      InferSessionRaw<TDriver>
    >;
    return runWatchLoop({
      subscribe: (triggerWake) => params.subscribe(backend, triggerWake),
      checkOnce: async () => {
        const outcome = await params.runTx(params.act);
        return isSignalled(outcome) ? null : params.reported(outcome);
      },
      pollMs: this.getFallbackIntervalMs(),
      assertAvailable: params.assertAvailable,
    });
  }

  /**
   * Wait until the worker holding a topic consumer has applied what was left
   * in its inbox, or, if it lets go first, until that is applied here.
   */
  private async awaitTopicConsumerInbox(
    topicName: string,
    consumerName: string,
    assertAvailable: () => void,
  ): Promise<void> {
    const backend = getStorageBackend(this.driver) as StorageBackend<
      InferSessionRaw<TDriver>
    >;
    await runWatchLoop({
      subscribe: (triggerWake) => backend.subscribeTopicNotify(topicName, triggerWake),
      checkOnce: async () =>
        (await backend.settleTopicConsumerInbox(topicName, consumerName)) ? true : null,
      pollMs: this.getFallbackIntervalMs(),
      assertAvailable,
    });
  }

  protected getFallbackIntervalMs(): number {
    return DEFAULT_FALLBACK_INTERVAL_MS;
  }

  private ownWorkerSession: WorkerSession | null = null;

  /** The registration this client's workers claim work under. */
  protected workerSession(): WorkerSession {
    this.ownWorkerSession ??= new WorkerSession(
      getStorageBackend(this.driver) as StorageBackend<unknown>,
      this.getFallbackIntervalMs(),
    );
    return this.ownWorkerSession;
  }

  /** End the worker registration, freeing whatever is still held under it. */
  protected async releaseWorkerSession(): Promise<void> {
    const session = this.ownWorkerSession;
    this.ownWorkerSession = null;
    await session?.release();
  }

  protected async stopAllRegisteredWorkers(): Promise<void> {
    const workers = [...this.registeredWorkers];
    this.registeredWorkers.clear();
    await Promise.allSettled(workers.map((w) => w.stop()));
  }

  // ===========================================================================
  // UNIFIED SURFACE BUILDER (`"unbound"` & `"session"`)
  // ===========================================================================

  private buildSurface<TMode extends ClientMode>(
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): WorkflowClientSurface<TWfs, TSchedules, TTopics, TMode> {
    const workflowAccessors: Record<string, unknown> = {};
    const requestAccessors: Record<string, unknown> = {};
    const queueAccessors: Record<string, unknown> = {};
    const topicAccessors: Record<string, unknown> = {};
    const scheduleAccessors: Record<string, unknown> = {};
    const compStepAccessors: Record<string, unknown> = {};
    const compReqAccessors: Record<string, unknown> = {};

    for (const [slot, wfMeta] of this.schemaCatalog.workflowsBySlot.entries()) {
      const rawWf = this.rawWorkflowDefs[slot] as
        | RawPrimitiveMapsLike
        | undefined;
      workflowAccessors[slot] = this.buildWorkflowAccessor(
        wfMeta,
        rawWf,
        mode,
        runTx,
        assertAvailable,
      );
    }

    for (const reqMeta of this.schemaCatalog.requestsByName.values()) {
      requestAccessors[reqMeta.name] = this.buildRequestNamespace(
        reqMeta.name,
        mode,
        runTx,
        assertAvailable,
      );
      if (reqMeta.isCompensable) {
        compReqAccessors[reqMeta.name] = this.buildRequestCompNamespace(
          reqMeta.name,
          undefined,
          mode,
          runTx,
          assertAvailable,
        );
      }
    }

    for (const stepMeta of this.schemaCatalog.stepsByName.values()) {
      if (stepMeta.isCompensable) {
        compStepAccessors[stepMeta.name] = this.buildStepCompNamespace(
          stepMeta.name,
          [...stepMeta.workflowNames],
          undefined,
          mode,
          runTx,
          assertAvailable,
        );
      }
    }

    for (const queueMeta of this.schemaCatalog.queuesByName.values()) {
      queueAccessors[queueMeta.name] = this.buildQueueNamespace(
        queueMeta.name,
        mode,
        runTx,
        assertAvailable,
      );
    }

    for (const topicMeta of this.schemaCatalog.topicsByName.values()) {
      topicAccessors[topicMeta.name] = this.buildTopicNamespace(
        topicMeta.name,
        mode,
        runTx,
        assertAvailable,
      );
    }

    for (const schedMeta of this.schemaCatalog.schedulesByName.values()) {
      scheduleAccessors[schedMeta.name] = this.buildScheduleAccessor(
        schedMeta.name,
        runTx,
        assertAvailable,
      );
    }

    return {
      workflows: workflowAccessors,
      requests: requestAccessors,
      queues: queueAccessors,
      topics: topicAccessors,
      schedules: scheduleAccessors,
      compensations: {
        steps: compStepAccessors,
        requests: compReqAccessors,
      },
    } as WorkflowClientSurface<TWfs, TSchedules, TTopics, TMode>;
  }

  // ---------------------------------------------------------------------------
  // WORKFLOW ACCESSOR & WORKFLOW HANDLE
  // ---------------------------------------------------------------------------

  private async decodeWorkflowRow(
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

  private buildWorkflowHandle<TMode extends ClientMode>(
    wfMeta: RegisteredWorkflowMeta,
    rawWf: RawPrimitiveMapsLike | undefined,
    grounding: {
      readonly id?: WorkflowId;
      readonly idempotencyKey: string;
    },
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): WorkflowHandleExternal<AnyWorkflowHeader, TMode> {
    const resolvedRawWf = rawWf ?? this.rawWorkflowsByName.get(wfMeta.name);
    const primitives = buildPrimitivePlane({
      decl: resolvedRawWf,
      target: {
        kind: "workflow",
        definitionName: wfMeta.name,
        id: grounding.id,
        idempotencyKey: grounding.idempotencyKey,
      },
      mode,
      runTx,
      getBackend: () =>
        getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >,
      getPollMs: () => this.getFallbackIntervalMs(),
      assertAvailable,
    });

    const childWorkflows: Record<string, unknown> = {};
    for (const [childSlot, childMeta] of Object.entries(wfMeta.childSlots)) {
      const rawChild =
        resolvedRawWf?.childWorkflows?.[childSlot] ??
        this.rawWorkflowsByName.get(childMeta.name);
      childWorkflows[childSlot] = this.buildAttachedChildNamespace(
        wfMeta.name,
        {
          workflowId: grounding.id,
          idempotencyKey: grounding.idempotencyKey,
          parentIsComp: false,
        },
        childMeta,
        rawChild,
        mode,
        runTx,
        assertAvailable,
      );
    }

    const externalWorkflows: Record<string, unknown> = {};
    for (const [extSlot, targetWfName] of Object.entries(
      wfMeta.externalSlots,
    )) {
      const targetMeta = this.schemaCatalog.workflowsByName.get(targetWfName);
      if (targetMeta) {
        const rawTarget =
          resolvedRawWf?.externalWorkflows?.[extSlot] ??
          this.rawWorkflowsByName.get(targetMeta.name);
        externalWorkflows[extSlot] = this.buildExternalLineageNamespace(
          wfMeta.name,
          grounding,
          extSlot,
          targetMeta,
          rawTarget,
          mode,
          runTx,
          assertAvailable,
        );
      }
    }

    const compSteps: Record<string, unknown> = {};
    for (const [stepSlot, stepName] of Object.entries(
      wfMeta.compensableStepSlots,
    )) {
      compSteps[stepSlot] = this.buildStepCompNamespace(
        stepName,
        [wfMeta.name],
        {
          workflowId: grounding.id,
          idempotencyKey: grounding.idempotencyKey,
        },
        mode,
        runTx,
        assertAvailable,
      );
    }

    const compRequests: Record<string, unknown> = {};
    for (const [reqSlot, reqName] of Object.entries(
      wfMeta.compensableRequestSlots,
    )) {
      compRequests[reqSlot] = this.buildRequestCompNamespace(
        reqName,
        {
          workflowDefinitionName: wfMeta.name,
          workflowId: grounding.id,
          idempotencyKey: grounding.idempotencyKey,
        },
        mode,
        runTx,
        assertAvailable,
      );
    }

    const halts = this.buildHaltsNamespace(
      wfMeta.name,
      {
        workflowId: grounding.id,
        idempotencyKey: grounding.idempotencyKey,
      },
      runTx,
      assertAvailable,
    );

    // A handle grounded by identity has not read the workflow: no id.
    const handle: Record<string, unknown> = {
      ...(grounding.id !== undefined ? { id: grounding.id } : {}),
      idempotencyKey: grounding.idempotencyKey,
      attributes: primitives.attributes,
      streams: primitives.streams,
      events: primitives.events,
      channels: primitives.channels,
      halts,
      childWorkflows,
      externalWorkflows,
      compensations: {
        steps: compSteps,
        requests: compRequests,
      },
      fetchRow: async (opts?: FetchRowOptions<WorkflowRow>) => {
        return runTx(async (backend, raw) => {
          const row = grounding.id
            ? await backend.fetchWorkflowRowById(
                raw,
                wfMeta.name,
                grounding.id,
                opts?.fields,
              )
            : await backend.fetchWorkflowRowByKey(
                raw,
                wfMeta.name,
                grounding.idempotencyKey,
                opts?.fields,
              );
          if (!row) return undefined;
          return this.decodeWorkflowRow(wfMeta, row);
        });
      },
      sigkill: async () => {
        const outcome = await runTx((backend, raw) =>
          backend.signalWorkflowTerminate(
            raw,
            wfMeta.name,
            grounding,
            "sigkill",
          ),
        );
        if (outcome.status !== "signalled") return outcome;
        // Its owner archives it; outside a session, wait until it has.
        if (mode !== "unbound") return { status: "terminated" };
        return this.awaitWorkflowSettled(wfMeta.name, grounding, assertAvailable);
      },
      sigterm: async () => {
        const outcome = await runTx((backend, raw) =>
          backend.signalWorkflowTerminate(
            raw,
            wfMeta.name,
            grounding,
            "sigterm",
          ),
        );
        // A workflow asked to unwind is terminating, whoever applies it.
        return outcome.status === "signalled" ? { status: "terminated" } : outcome;
      },
      extend: (contract: unknown) => {
        assertAvailable();
        const extCatalog = buildStorageSchemaCatalog({
          [wfMeta.slot]: contract,
        });
        const extMeta =
          extCatalog.workflowsByName.get(wfMeta.name) ?? wfMeta;
        return this.buildWorkflowHandle(
          extMeta,
          contract as RawPrimitiveMapsLike,
          grounding,
          mode,
          runTx,
          assertAvailable,
        );
      },
    };

    if (mode === "unbound") {
      handle.wait = async (options?: { readonly signal?: AbortSignal }) => {
        assertAvailable();
        const signal = options?.signal;
        if (signal?.aborted) {
          throw (
            signal.reason ??
            new DOMException("The operation was aborted.", "AbortError")
          );
        }

        const backend = getStorageBackend(this.driver);

        const checkOnce = async () => {
          const snap = await runTx((b, raw) =>
            b.fetchWorkflowWaitSnapshot(raw, wfMeta.name, grounding),
          );
          if (snap.state === "not_found") {
            return { ok: false as const, status: "not_found" as const };
          }
          if (snap.state === "live") {
            return null;
          }
          if (snap.status === "completed") {
            const data =
              wfMeta.resultSchema && snap.resultDefined
                ? await validateStandardSchema(
                    wfMeta.resultSchema,
                    snap.result,
                    `${wfMeta.name}.result`,
                  )
                : snap.result;
            return {
              ok: true as const,
              status: "completed" as const,
              data,
            };
          }
          if (snap.status === "failed") {
            const code = snap.error?.code ?? snap.error?.type ?? "UnknownError";
            const errDef = rawWf?.errors?.[code];
            const decodedDetails =
              errDef &&
              typeof errDef === "object" &&
              "~standard" in errDef
                ? await validateStandardSchema(
                    errDef as StandardSchemaV1,
                    snap.error?.details,
                    `${wfMeta.name}.errors.${code}`,
                  )
                : snap.error?.details;
            return {
              ok: false as const,
              status: "failed" as const,
              error: {
                type: "ExplicitError" as const,
                code,
                message: snap.error?.message ?? "",
                details: decodedDetails,
              },
            };
          }
          return {
            ok: false as const,
            status: "terminated" as const,
            reason: snap.terminationReason ?? "terminated_by_signal",
          };
        };

        let wakeResolve: (() => void) | null = null;
        // Counts settlement notifications, so one arriving between a check
        // and the wait that follows it is not lost.
        let wakeSeq = 0;
        const triggerWake = () => {
          wakeSeq += 1;
          if (wakeResolve) {
            const r = wakeResolve;
            wakeResolve = null;
            r();
          }
        };

        const unlisten = await backend.subscribeWorkflowSettlement(
          wfMeta.name,
          (notifiedKey) => {
            if (
              !notifiedKey ||
              notifiedKey === grounding.idempotencyKey
            ) {
              triggerWake();
            }
          },
        );

        try {
          for (;;) {
            assertAvailable();
            if (signal?.aborted) {
              throw (
                signal.reason ??
                new DOMException("The operation was aborted.", "AbortError")
              );
            }

            const seenWakeSeq = wakeSeq;
            const settled = await checkOnce();
            if (settled !== null) {
              return settled;
            }
            if (wakeSeq !== seenWakeSeq) continue;

            await new Promise<void>((resolve, reject) => {
              const pollTimer = setTimeout(() => {
                cleanup();
                resolve();
              }, this.getFallbackIntervalMs());

              const onAbort = () => {
                cleanup();
                reject(
                  signal?.reason ??
                    new DOMException(
                      "The operation was aborted.",
                      "AbortError",
                    ),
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
      };
    }

    return handle as unknown as WorkflowHandleExternal<AnyWorkflowHeader, TMode>;
  }

  private buildWorkflowAccessor<TMode extends ClientMode>(
    wfMeta: RegisteredWorkflowMeta,
    rawWf: RawPrimitiveMapsLike | undefined,
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): WorkflowClientAccessor<TopLevelWorkflowHeader, TMode> {
    const deriveStartInput = async (
      args: unknown,
      options: Record<string, unknown> | undefined,
    ) => {
      const decodedArgs = wfMeta.argsSchema
        ? await validateStandardSchema(
            wfMeta.argsSchema,
            args,
            `${wfMeta.name}.args`,
          )
        : args;

      const rawMeta = options ? options.metadata : undefined;
      const decodedMetadata = wfMeta.metadataSchema
        ? await validateStandardSchema(
            wfMeta.metadataSchema,
            rawMeta,
            `${wfMeta.name}.metadata`,
          )
        : rawMeta;

      const candidateIdentity = wfMeta.deriveIdentity
        ? wfMeta.deriveIdentity({
            args: decodedArgs,
            metadata: decodedMetadata,
          })
        : options?.identity;

      const decodedIdentity = wfMeta.identitySchema
        ? await validateStandardSchema(
            wfMeta.identitySchema,
            candidateIdentity,
            `${wfMeta.name}.identity`,
          )
        : candidateIdentity;

      if (!wfMeta.deriveIdempotencyKey) {
        throw new Error(
          `Top-level workflow "${wfMeta.name}" is missing identity.deriveIdempotencyKey`,
        );
      }
      const idempotencyKey = wfMeta.deriveIdempotencyKey(decodedIdentity);
      const { scheduledAt, deadlineAt } = resolveStartTiming(
        options?.delay as TimeBoundary | undefined,
        options?.deadline as TimeBoundary | undefined,
      );
      const seed =
        typeof options?.seed === "string" ? options.seed : null;

      return {
        definitionName: wfMeta.name,
        idempotencyKey,
        args: decodedArgs,
        metadata: decodedMetadata,
        scheduledAt,
        deadlineAt,
        seed,
      };
    };

    const accessor: Record<string, unknown> = {
      start: async (
        args: unknown,
        options: Record<string, unknown>,
      ) => {
        assertAvailable();
        const startInput = await deriveStartInput(args, options);
        return runTx(async (backend, raw) => {
          const started = await backend.startWorkflow(raw, startInput);
          const handle = this.buildWorkflowHandle(
            wfMeta,
            rawWf,
            {
              id: started.id,
              idempotencyKey: started.idempotencyKey,
            },
            mode,
            runTx,
            assertAvailable,
          );
          return {
            handle,
            created: started.created,
          };
        });
      },

      get: (identity: unknown) => {
        assertAvailable();
        const decodedIdentity = wfMeta.identitySchema
          ? validateStandardSchemaSync(
              wfMeta.identitySchema,
              identity,
              `${wfMeta.name}.identity`,
            )
          : identity;
        if (!wfMeta.deriveIdempotencyKey) {
          throw new Error(
            `Top-level workflow "${wfMeta.name}" is missing identity.deriveIdempotencyKey`,
          );
        }
        const idempotencyKey = wfMeta.deriveIdempotencyKey(decodedIdentity);
        return this.buildWorkflowHandle(
          wfMeta,
          rawWf,
          { idempotencyKey },
          mode,
          runTx,
          assertAvailable,
        );
      },

      find: async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findWorkflows(
            raw,
            wfMeta.name,
            querySpec,
          );
          const out = [];
          for (const item of items) {
            const handle = this.buildWorkflowHandle(
              wfMeta,
              rawWf,
              { id: item.id, idempotencyKey: item.idempotencyKey },
              mode,
              runTx,
              assertAvailable,
            );
            const decodedRow = hasFieldsPrefetch
              ? await this.decodeWorkflowRow(wfMeta, item.row)
              : undefined;
            out.push(
              attachPrefetchedRow(handle, hasFieldsPrefetch, decodedRow),
            );
          }
          return out;
        });
      },

      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countWorkflows(raw, wfMeta.name, where),
        );
      },
    };

    if (mode === "unbound") {
      accessor.execute = async (
        args: unknown,
        options: Record<string, unknown>,
      ) => {
        assertAvailable();
        const signal = options?.signal as AbortSignal | undefined;
        if (signal?.aborted) {
          throw (
            signal.reason ??
            new DOMException("The operation was aborted.", "AbortError")
          );
        }
        const started = await (
          accessor.start as (
            a: unknown,
            o: Record<string, unknown>,
          ) => Promise<{
            readonly handle: {
              wait(opts?: { readonly signal?: AbortSignal }): Promise<unknown>;
            };
          }>
        )(args, options);
        return started.handle.wait({ signal });
      };
    }

    return accessor as unknown as WorkflowClientAccessor<
      TopLevelWorkflowHeader,
      TMode
    >;
  }

  // ---------------------------------------------------------------------------
  // ATTACHED CHILD WORKFLOW NAMESPACE & EXTERNAL LINEAGE NAMESPACE
  // ---------------------------------------------------------------------------

  private buildAttachedChildHandle<TMode extends ClientMode>(
    parentDefinitionName: string,
    parentRef: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
      readonly parentIsComp: boolean;
    },
    resolveParentId: (
      backend: StorageBackend<InferSessionRaw<TDriver>>,
      raw: InferSessionRaw<TDriver>,
    ) => Promise<string | null>,
    childMeta: RegisteredChildWorkflowMeta,
    rawChild: RawPrimitiveMapsLike | undefined,
    childId: string,
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): AttachedChildWorkflowExternalHandle<AnyWorkflowHeader, TMode> {
    const primitives = buildPrimitivePlane({
      decl: rawChild ?? this.rawWorkflowsByName.get(childMeta.name),
      target: {
        kind: "child",
        parentDefinitionName,
        parentId: parentRef.parentIsComp
          ? parentRef.compId
          : parentRef.workflowId,
        parentIdempotencyKey: parentRef.parentIsComp
          ? undefined
          : parentRef.idempotencyKey,
        parentIsComp: parentRef.parentIsComp,
        childSlot: childMeta.slot,
        childId,
      },
      mode,
      runTx,
      getBackend: () =>
        getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >,
      getPollMs: () => this.getFallbackIntervalMs(),
      assertAvailable,
    });
    const handle: Record<string, unknown> = {
      id: childId as AttachedChildWorkflowId<AnyWorkflowHeader>,
      attributes: primitives.attributes,
      streams: primitives.streams,
      events: primitives.events,
      channels: primitives.channels,
      fetchRow: async (opts?: FetchRowOptions<WorkflowRow>) => {
        return runTx(async (backend, raw) => {
          const parentId = await resolveParentId(backend, raw);
          if (!parentId) return undefined;
          const row = await backend.fetchChildWorkflowRow(
            raw,
            parentDefinitionName,
            parentId,
            parentRef.parentIsComp,
            childMeta.slot,
            childId,
            opts?.fields,
          );
          if (!row) return undefined;
          return this.decodeWorkflowRow(childMeta, row);
        });
      },
      extend: (contract: unknown) => {
        assertAvailable();
        const c = contract as {
          readonly name?: string;
          readonly args?: StandardSchemaV1;
          readonly metadata?: StandardSchemaV1;
          readonly result?: StandardSchemaV1;
        } & RawPrimitiveMapsLike;
        const extMeta: RegisteredChildWorkflowMeta = {
          slot: childMeta.slot,
          name: c.name ?? childMeta.name,
          argsSchema: c.args ?? childMeta.argsSchema,
          metadataSchema: c.metadata ?? childMeta.metadataSchema,
          resultSchema: c.result ?? childMeta.resultSchema,
        };
        return this.buildAttachedChildHandle(
          parentDefinitionName,
          parentRef,
          resolveParentId,
          extMeta,
          c,
          childId,
          mode,
          runTx,
          assertAvailable,
        );
      },
    };
    return handle as unknown as AttachedChildWorkflowExternalHandle<
      AnyWorkflowHeader,
      TMode
    >;
  }

  private buildAttachedChildNamespace<TMode extends ClientMode>(
    parentDefinitionName: string,
    parentRef: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
      readonly parentIsComp: boolean;
    },
    childMeta: RegisteredChildWorkflowMeta,
    rawChild: RawPrimitiveMapsLike | undefined,
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): AttachedChildWorkflowNamespaceExternal<AnyWorkflowHeader, TMode> {
    const resolveParentId = async (
      backend: StorageBackend<InferSessionRaw<TDriver>>,
      raw: InferSessionRaw<TDriver>,
    ): Promise<string | null> => {
      if (parentRef.parentIsComp) {
        return parentRef.compId ?? null;
      }
      if (parentRef.workflowId) return parentRef.workflowId;
      if (!parentRef.idempotencyKey) return null;
      const wfRow = await backend.fetchWorkflowRowByKey(
        raw,
        parentDefinitionName,
        parentRef.idempotencyKey,
        { id: true },
      );
      return wfRow?.id ?? null;
    };

    return {
      get: (childId: AttachedChildWorkflowId<AnyWorkflowHeader>) => {
        assertAvailable();
        return this.buildAttachedChildHandle(
          parentDefinitionName,
          parentRef,
          resolveParentId,
          childMeta,
          rawChild,
          childId,
          mode,
          runTx,
          assertAvailable,
        );
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const parentId = await resolveParentId(backend, raw);
          if (!parentId) return [];
          const items = await backend.findChildWorkflows(
            raw,
            parentDefinitionName,
            parentId,
            parentRef.parentIsComp,
            childMeta.slot,
            querySpec,
          );
          const out = [];
          for (const item of items) {
            const handle = this.buildAttachedChildHandle(
              parentDefinitionName,
              parentRef,
              resolveParentId,
              childMeta,
              rawChild,
              item.id,
              mode,
              runTx,
              assertAvailable,
            );
            const decodedRow = hasFieldsPrefetch
              ? await this.decodeWorkflowRow(childMeta, item.row)
              : undefined;
            out.push(
              attachPrefetchedRow(handle, hasFieldsPrefetch, decodedRow),
            );
          }
          return out;
        });
      }) as unknown as AttachedChildWorkflowNamespaceExternal<
        AnyWorkflowHeader,
        TMode
      >["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx(async (backend, raw) => {
          const parentId = await resolveParentId(backend, raw);
          if (!parentId) return 0;
          return backend.countChildWorkflows(
            raw,
            parentDefinitionName,
            parentId,
            parentRef.parentIsComp,
            childMeta.slot,
            where,
          );
        });
      },
    };
  }

  private buildExternalLineageNamespace<TMode extends ClientMode>(
    callerDefinitionName: string,
    callerGrounding: {
      readonly id?: WorkflowId;
      readonly idempotencyKey: string;
    },
    slot: string,
    targetMeta: RegisteredWorkflowMeta,
    rawTarget: RawPrimitiveMapsLike | undefined,
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ) {
    return {
      get: (identity: unknown) => {
        assertAvailable();
        const decodedIdentity = targetMeta.identitySchema
          ? validateStandardSchemaSync(
              targetMeta.identitySchema,
              identity,
              `${targetMeta.name}.identity`,
            )
          : identity;
        if (!targetMeta.deriveIdempotencyKey) {
          throw new Error(
            `External workflow "${targetMeta.name}" is missing identity.deriveIdempotencyKey`,
          );
        }
        const idempotencyKey = targetMeta.deriveIdempotencyKey(decodedIdentity);
        return this.buildWorkflowHandle(
          targetMeta,
          rawTarget,
          { idempotencyKey },
          mode,
          runTx,
          assertAvailable,
        );
      },
      find: async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findExternalLineageWorkflows(
            raw,
            callerDefinitionName,
            callerGrounding,
            slot,
            targetMeta.name,
            querySpec,
          );
          const out = [];
          for (const item of items) {
            const handle = this.buildWorkflowHandle(
              targetMeta,
              rawTarget,
              { id: item.id, idempotencyKey: item.idempotencyKey },
              mode,
              runTx,
              assertAvailable,
            );
            const decodedRow = hasFieldsPrefetch
              ? await this.decodeWorkflowRow(targetMeta, item.row)
              : undefined;
            out.push(
              attachPrefetchedRow(handle, hasFieldsPrefetch, decodedRow),
            );
          }
          return out;
        });
      },
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countExternalLineageWorkflows(
            raw,
            callerDefinitionName,
            callerGrounding,
            slot,
            targetMeta.name,
            where,
          ),
        );
      },
    };
  }

  // ---------------------------------------------------------------------------
  // HALTS NAMESPACE
  // ---------------------------------------------------------------------------

  private buildHaltsNamespace(
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): HaltsNamespaceExternal {
    const makeHandle = (haltId: number): HaltHandle => ({
      id: haltId,
      fetchRow: (async (opts?: FetchRowOptions<HaltRecord>) => {
        return runTx((backend, raw) =>
          backend.fetchHaltRow(
            raw,
            workflowDefinitionName,
            owner,
            haltId,
            opts?.fields,
          ),
        );
      }) as HaltHandle["fetchRow"],
    });

    return {
      get: (id: number) => {
        assertAvailable();
        return makeHandle(id);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findHalts(
            raw,
            workflowDefinitionName,
            owner,
            querySpec,
          );
          return items.map((item) =>
            attachPrefetchedRow(
              makeHandle(item.id),
              hasFieldsPrefetch,
              item.row,
            ),
          );
        });
      }) as unknown as HaltsNamespaceExternal["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countHalts(raw, workflowDefinitionName, owner, where),
        );
      },
    };
  }

  // ---------------------------------------------------------------------------
  // STEP COMPENSATION NAMESPACE & HANDLE
  // ---------------------------------------------------------------------------

  private buildStepCompNamespace<TMode extends ClientMode>(
    stepName: string,
    workflowDefinitionNames: readonly string[],
    parentFilter:
      | { readonly workflowId?: string; readonly idempotencyKey?: string }
      | undefined,
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): CompensationBlockNamespaceExternal<unknown, unknown, unknown, TMode> {
    const stepMeta = this.schemaCatalog.stepsByName.get(stepName);
    const rawStep = this.rawStepsByName.get(stepName);

    const decodeCompRow = async (
      row: Partial<CompensationBlockRow<unknown>>,
    ): Promise<Partial<CompensationBlockRow<unknown>>> => {
      const copy: Record<string, unknown> = { ...row };
      await decodeFieldIfPresent(
        copy,
        "args",
        stepMeta?.argsSchema,
        `${stepName}.args`,
      );
      await decodeFieldIfPresent(
        copy,
        "result",
        stepMeta?.compensationResultSchema,
        `${stepName}.compensation.result`,
        true,
      );
      return copy as Partial<CompensationBlockRow<unknown>>;
    };

    const makeHandle = (
      compId: string,
      knownWfDefName?: string,
    ): CompensationBlockUniqueHandleExternal<
      unknown,
      unknown,
      unknown,
      TMode
    > => {
      const wfDefForSub = knownWfDefName ?? workflowDefinitionNames[0] ?? "";
      const primitives = buildPrimitivePlane({
        decl: rawStep?.compensation,
        target: {
          kind: "comp",
          workflowDefinitionName: wfDefForSub,
          compId,
        },
        mode,
        runTx,
        getBackend: () =>
          getStorageBackend(this.driver) as StorageBackend<
            InferSessionRaw<TDriver>
          >,
        getPollMs: () => this.getFallbackIntervalMs(),
        assertAvailable,
      });

      const compChildWorkflows: Record<string, unknown> = {};
      if (stepMeta?.compensationChildSlots) {
        for (const [childSlot, childMeta] of Object.entries(
          stepMeta.compensationChildSlots,
        )) {
          const rawChild =
            rawStep?.compensation?.childWorkflows?.[childSlot] ??
            this.rawWorkflowsByName.get(childMeta.name);
          compChildWorkflows[childSlot] = this.buildAttachedChildNamespace(
            wfDefForSub,
            {
              compId,
              parentIsComp: true,
            },
            childMeta,
            rawChild,
            mode,
            runTx,
            assertAvailable,
          );
        }
      }

      return {
        id: compId as CompensationId<unknown>,
        attributes: primitives.attributes as never,
        events: primitives.events as never,
        channels: primitives.channels as never,
        streams: primitives.streams as never,
        childWorkflows: compChildWorkflows as never,
        halts: this.buildHaltsNamespace(
          wfDefForSub,
          { compId },
          runTx,
          assertAvailable,
        ),
        fetchRow: (async (
          opts?: FetchRowOptions<CompensationBlockRow<unknown>>,
        ) => {
          return runTx(async (backend, raw) => {
            const found = await backend.fetchStepCompensationRow(
              raw,
              knownWfDefName ? [knownWfDefName] : workflowDefinitionNames,
              stepName,
              compId,
              parentFilter,
              opts?.fields,
            );
            if (!found) return undefined;
            return decodeCompRow(found.row);
          });
        }) as CompensationBlockUniqueHandleExternal<
          unknown,
          unknown,
          unknown,
          TMode
        >["fetchRow"],
        skip: async (...args: unknown[]) => {
          assertAvailable();
          let decodedResult: unknown = args.length > 0 ? args[0] : undefined;
          if (stepMeta?.compensationResultSchema) {
            decodedResult = await validateStandardSchema(
              stepMeta.compensationResultSchema,
              decodedResult,
              `${stepName}.compensation.result`,
            );
          }
          return runTx((backend, raw) =>
            backend.skipStepCompensation(
              raw,
              knownWfDefName ? [knownWfDefName] : workflowDefinitionNames,
              stepName,
              compId,
              decodedResult,
              true,
            ),
          );
        },
      };
    };

    return {
      get: (id: CompensationId<unknown>) => {
        assertAvailable();
        return makeHandle(id);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findStepCompensations(
            raw,
            workflowDefinitionNames,
            stepName,
            querySpec,
            parentFilter,
          );
          const out = [];
          for (const item of items) {
            const handle = makeHandle(item.id, item.workflowDefinitionName);
            const decoded = hasFieldsPrefetch
              ? await decodeCompRow(item.row)
              : undefined;
            out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
          }
          return out;
        });
      }) as unknown as CompensationBlockNamespaceExternal<
        unknown,
        unknown,
        unknown,
        TMode
      >["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countStepCompensations(
            raw,
            workflowDefinitionNames,
            stepName,
            where,
            parentFilter,
          ),
        );
      },
    };
  }

  // ---------------------------------------------------------------------------
  // REQUESTS, REQUEST COMPENSATIONS & ATTEMPTS
  // ---------------------------------------------------------------------------

  private buildRequestAttemptsNamespace(
    requestName: string,
    owner: {
      readonly requestId?: string;
      readonly compId?: string;
      readonly compByRequestId?: string;
    },
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): OperatorAttemptsNamespaceExternal<RequestHandlerAttempt, RequestHandlerAttemptWhereTemplate> {
    const makeAttemptHandle = (
      attemptNumber: number,
    ): AttemptHandle<RequestHandlerAttempt> => ({
      id: attemptNumber,
      fetchRow: (async (opts?: FetchRowOptions<RequestHandlerAttempt>) => {
        return runTx((backend, raw) =>
          backend.fetchRequestAttemptRow(
            raw,
            requestName,
            owner,
            attemptNumber,
            opts?.fields,
          ),
        );
      }) as AttemptHandle<RequestHandlerAttempt>["fetchRow"],
    });

    return {
      get: (id: number) => {
        assertAvailable();
        return makeAttemptHandle(id);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findRequestAttempts(
            raw,
            requestName,
            owner,
            querySpec,
          );
          return items.map((item) =>
            attachPrefetchedRow(
              makeAttemptHandle(item.id),
              hasFieldsPrefetch,
              item.row,
            ),
          );
        });
      }) as unknown as OperatorAttemptsNamespaceExternal<RequestHandlerAttempt, RequestHandlerAttemptWhereTemplate>["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countRequestAttempts(raw, requestName, owner, where),
        );
      },
    };
  }

  private buildRequestCompHandle(
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    mode: ClientMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): RequestCompensationUniqueHandleExternal {
    const reqMeta = this.schemaCatalog.requestsByName.get(requestName);
    const decodeRow = async (
      row: Partial<RequestCompensationRow>,
    ): Promise<Partial<RequestCompensationRow>> => {
      const copy: Record<string, unknown> = { ...row };
      await decodeFieldIfPresent(
        copy,
        "payload",
        reqMeta?.payloadSchema,
        `${requestName}.payload`,
      );
      await decodeFieldIfPresent(
        copy,
        "result",
        reqMeta?.compensationResultSchema,
        `${requestName}.compensation.result`,
        true,
      );
      return copy as Partial<RequestCompensationRow>;
    };

    const attemptsOwner = lookup.compId
      ? { compId: lookup.compId }
      : { compByRequestId: lookup.requestId };

    return {
      id: (lookup.compId ?? "") as RequestCompensationInstanceId,
      attempts: this.buildRequestAttemptsNamespace(
        requestName,
        attemptsOwner,
        runTx,
        assertAvailable,
      ),
      fetchRow: (async (opts?: FetchRowOptions<RequestCompensationRow>) => {
        return runTx(async (backend, raw) => {
          const found = await backend.fetchRequestCompensationRow(
            raw,
            requestName,
            lookup,
            opts?.fields,
          );
          if (!found) return undefined;
          return decodeRow(found.row);
        });
      }) as RequestCompensationUniqueHandleExternal["fetchRow"],
      skip: async (...args: unknown[]) => {
        assertAvailable();
        let decodedResult: unknown = args.length > 0 ? args[0] : undefined;
        if (reqMeta?.compensationResultSchema) {
          decodedResult = await validateStandardSchema(
            reqMeta.compensationResultSchema,
            decodedResult,
            `${requestName}.compensation.result`,
          );
        }
        return this.untilApplied({
          mode,
          runTx,
          act: (backend, raw) =>
            backend.skipRequestComp(raw, requestName, lookup, decodedResult, true),
          subscribe: (backend, triggerWake) =>
            backend.subscribeRequestCompSettlement(requestName, triggerWake),
          whenSignalled: { status: "skipped" },
          // Skips are applied in turn, so a skip seen settled once this
          // one was left is this one or one before it.
          reported: (outcome) =>
            outcome.status === "already_terminal" && outcome.current === "skipped"
              ? { status: "skipped" } as const
              : outcome,
          assertAvailable,
        });
      },
      escalateToManual: async (escalation: unknown) => {
        assertAvailable();
        const record = await buildManualEscalationRecord(
          escalation,
          reqMeta?.compensationErrors,
          `${requestName}.compensation`,
        );
        return this.untilApplied({
          mode,
          runTx,
          act: (backend, raw) =>
            backend.escalateRequestCompToManual(raw, requestName, lookup, record),
          subscribe: (backend, triggerWake) =>
            backend.subscribeRequestCompSettlement(requestName, triggerWake),
          whenSignalled: { status: "manual" },
          reported: (outcome) => outcome,
          assertAvailable,
        });
      },
    };
  }

  private buildRequestCompNamespace(
    requestName: string,
    parentFilter:
      | {
          readonly workflowDefinitionName: string;
          readonly workflowId?: string;
          readonly idempotencyKey?: string;
        }
      | undefined,
    mode: ClientMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): RequestCompensationNamespaceExternal {
    const reqMeta = this.schemaCatalog.requestsByName.get(requestName);

    const decodeRow = async (
      row: Partial<RequestCompensationRow>,
    ): Promise<Partial<RequestCompensationRow>> => {
      const copy: Record<string, unknown> = { ...row };
      await decodeFieldIfPresent(
        copy,
        "payload",
        reqMeta?.payloadSchema,
        `${requestName}.payload`,
      );
      await decodeFieldIfPresent(
        copy,
        "result",
        reqMeta?.compensationResultSchema,
        `${requestName}.compensation.result`,
        true,
      );
      return copy as Partial<RequestCompensationRow>;
    };

    return {
      get: (id: RequestCompensationInstanceId) => {
        assertAvailable();
        return this.buildRequestCompHandle(
          requestName,
          { compId: id },
          mode,
          runTx,
          assertAvailable,
        );
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findRequestCompensations(
            raw,
            requestName,
            querySpec,
            parentFilter,
          );
          const out = [];
          for (const item of items) {
            const handle = this.buildRequestCompHandle(
              requestName,
              { compId: item.id },
              mode,
              runTx,
              assertAvailable,
            );
            const decoded = hasFieldsPrefetch
              ? await decodeRow(item.row)
              : undefined;
            out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
          }
          return out;
        });
      }) as unknown as RequestCompensationNamespaceExternal["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countRequestCompensations(
            raw,
            requestName,
            where,
            parentFilter,
          ),
        );
      },
    };
  }

  private buildRequestNamespace(
    requestName: string,
    mode: ClientMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): RequestNamespaceExternal {
    const reqMeta = this.schemaCatalog.requestsByName.get(requestName);

    const decodeRow = async (
      row: Partial<RequestRow>,
    ): Promise<Partial<RequestRow>> => {
      const copy: Record<string, unknown> = { ...row };
      await decodeFieldIfPresent(
        copy,
        "payload",
        reqMeta?.payloadSchema,
        `${requestName}.payload`,
      );
      await decodeFieldIfPresent(
        copy,
        "response",
        reqMeta?.responseSchema,
        `${requestName}.response`,
        true,
      );
      return copy as Partial<RequestRow>;
    };

    const makeHandle = (requestId: string): RequestHandleExternal => {
      const handle: Record<string, unknown> = {
        id: requestId as RequestId,
        attempts: this.buildRequestAttemptsNamespace(
          requestName,
          { requestId },
          runTx,
          assertAvailable,
        ),
        fetchRow: async (opts?: FetchRowOptions<RequestRow>) => {
          return runTx(async (backend, raw) => {
            const found = await backend.fetchRequestRow(
              raw,
              requestName,
              requestId,
              opts?.fields,
            );
            if (!found) return undefined;
            return decodeRow(found);
          });
        },
        resolve: async (response: unknown) => {
          assertAvailable();
          const decodedResponse = reqMeta?.responseSchema
            ? await validateStandardSchema(
                reqMeta.responseSchema,
                response,
                `${requestName}.response`,
              )
            : response;
          return this.untilApplied({
            mode,
            runTx,
            act: (backend, raw) =>
              backend.resolveRequest(raw, requestName, requestId, decodedResponse, true),
            subscribe: (backend, triggerWake) =>
              backend.subscribeRequestSettlement(requestName, (settledId) => {
                if (!settledId || settledId === requestId) triggerWake();
              }),
            whenSignalled: { status: "resolved" },
            // Resolves are applied in turn, so a request seen resolved once
            // this one was left was resolved by it or one before it.
            reported: (outcome) =>
              outcome.status === "already_terminal" && outcome.current === "resolved"
                ? { status: "resolved" } as const
                : outcome,
            assertAvailable,
          });
        },
        escalateToManual: async (escalation: unknown) => {
          assertAvailable();
          const record = await buildManualEscalationRecord(
            escalation,
            reqMeta?.errors,
            requestName,
          );
          return this.untilApplied({
            mode,
            runTx,
            act: (backend, raw) =>
              backend.escalateRequestToManual(raw, requestName, requestId, record),
            subscribe: (backend, triggerWake) =>
              backend.subscribeRequestSettlement(requestName, (settledId) => {
                if (!settledId || settledId === requestId) triggerWake();
              }),
            whenSignalled: { status: "manual" },
            reported: (outcome) => outcome,
            assertAvailable,
          });
        },
      };

      if (reqMeta?.isCompensable) {
        handle.compensation = this.buildRequestCompHandle(
          requestName,
          { requestId },
          mode,
          runTx,
          assertAvailable,
        );
      }

      return handle as unknown as RequestHandleExternal;
    };

    const ns: Record<string, unknown> = {
      get: (id: RequestId) => {
        assertAvailable();
        return makeHandle(id);
      },
      find: async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findRequests(
            raw,
            requestName,
            querySpec,
          );
          const out = [];
          for (const item of items) {
            const handle = makeHandle(item.id);
            const decoded = hasFieldsPrefetch
              ? await decodeRow(item.row)
              : undefined;
            out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
          }
          return out;
        });
      },
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countRequests(raw, requestName, where),
        );
      },
    };

    if (mode === "unbound") {
      ns.registerHandler = (
        handler: (ctx: unknown) => Promise<unknown>,
        options?: RequestWorkerOptions,
      ) => {
        assertAvailable();
        if (!reqMeta) {
          throw new Error(`Request "${requestName}" is not registered`);
        }
        const backend = getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >;
        const worker = startRequestHandlerWorker({
          driver: this.driver as StorageDriver<InferSessionRaw<TDriver>>,
          backend,
          requestMeta: reqMeta,
          forwardHandler: handler,
          options,
          fallbackIntervalMs: this.getFallbackIntervalMs(),
          session: this.workerSession(),
        });
        this.registeredWorkers.add(worker);
        return () => {
          this.registeredWorkers.delete(worker);
          worker.unsubscribe();
        };
      };
    }

    return ns as unknown as RequestNamespaceExternal;
  }

  // ---------------------------------------------------------------------------
  // QUEUES & DEAD LETTERS
  // ---------------------------------------------------------------------------

  private buildQueueAttemptsNamespace(
    queueName: string,
    messageId: string,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): OperatorAttemptsNamespaceExternal<QueueHandlerAttempt, QueueHandlerAttemptWhereTemplate> {
    const makeAttemptHandle = (
      attemptNumber: number,
    ): AttemptHandle<QueueHandlerAttempt> => ({
      id: attemptNumber,
      fetchRow: (async (opts?: FetchRowOptions<QueueHandlerAttempt>) => {
        return runTx((backend, raw) =>
          backend.fetchQueueAttemptRow(
            raw,
            queueName,
            messageId,
            attemptNumber,
            opts?.fields,
          ),
        );
      }) as AttemptHandle<QueueHandlerAttempt>["fetchRow"],
    });

    return {
      get: (id: number) => {
        assertAvailable();
        return makeAttemptHandle(id);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findQueueAttempts(
            raw,
            queueName,
            messageId,
            querySpec,
          );
          return items.map((item) =>
            attachPrefetchedRow(
              makeAttemptHandle(item.id),
              hasFieldsPrefetch,
              item.row,
            ),
          );
        });
      }) as unknown as OperatorAttemptsNamespaceExternal<QueueHandlerAttempt, QueueHandlerAttemptWhereTemplate>["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countQueueAttempts(raw, queueName, messageId, where),
        );
      },
    };
  }

  private buildQueueNamespace(
    queueName: string,
    mode: ClientMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): QueueNamespaceExternal {
    const queueMeta = this.schemaCatalog.queuesByName.get(queueName);

    const decodeDeadLetter = async (
      row: Partial<DeadLetterRow>,
    ): Promise<Partial<DeadLetterRow>> => {
      const copy: Record<string, unknown> = { ...row };
      await decodeFieldIfPresent(
        copy,
        "payload",
        queueMeta?.messageSchema,
        `${queueName}.message`,
      );
      return copy as Partial<DeadLetterRow>;
    };

    const makeDeadLetterHandle = (id: string): DeadLetterHandleExternal => ({
      id: id as DeadLetterId,
      attempts: this.buildQueueAttemptsNamespace(
        queueName,
        id,
        runTx,
        assertAvailable,
      ),
      fetchRow: (async (opts?: FetchRowOptions<DeadLetterRow>) => {
        return runTx(async (backend, raw) => {
          const row = await backend.fetchDeadLetterRow(
            raw,
            queueName,
            id,
            opts?.fields,
          );
          if (!row) return undefined;
          return decodeDeadLetter(row);
        });
      }) as DeadLetterHandleExternal["fetchRow"],
      retry: async (opts?: DeadLetterRetryOptions) => {
        const ttlSpecified = Boolean(
          opts && "ttl" in opts && opts.ttl !== undefined,
        );
        const ttlVal = ttlSpecified ? opts!.ttl : undefined;
        const ttlSeconds =
          typeof ttlVal === "number" ? Math.max(0, ttlVal) : null;
        const expiresAt = ttlVal instanceof Date ? ttlVal : null;
        return runTx((backend, raw) =>
          backend.retryDeadLetter(raw, queueName, id, {
            ttlSpecified,
            ttlSeconds,
            expiresAt,
          }),
        );
      },
      purge: async () => {
        return runTx((backend, raw) =>
          backend.purgeDeadLetter(raw, queueName, id),
        );
      },
    });

    const deadLetters: DeadLetterNamespaceExternal = {
      get: (id: DeadLetterId) => {
        assertAvailable();
        return makeDeadLetterHandle(id);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findDeadLetters(
            raw,
            queueName,
            querySpec,
          );
          const out = [];
          for (const item of items) {
            const handle = makeDeadLetterHandle(item.id);
            const decoded = hasFieldsPrefetch
              ? await decodeDeadLetter(item.row)
              : undefined;
            out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
          }
          return out;
        });
      }) as unknown as DeadLetterNamespaceExternal["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countDeadLetters(raw, queueName, where),
        );
      },
    };

    const ns: Record<string, unknown> = { deadLetters };
    if (mode === "unbound") {
      ns.registerHandler = (
        handler: (ctx: unknown) => Promise<void>,
        options: QueueHandlerRegistrationOptions = {},
      ) => {
        assertAvailable();
        if (!queueMeta) {
          throw new Error(`Queue "${queueName}" is not registered`);
        }
        const backend = getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >;
        const worker = startQueueHandlerWorker({
          backend,
          queueMeta,
          handler,
          options,
          fallbackIntervalMs: this.getFallbackIntervalMs(),
          session: this.workerSession(),
        });
        this.registeredWorkers.add(worker);
        return () => {
          this.registeredWorkers.delete(worker);
          worker.unsubscribe();
        };
      };
    }
    return ns as unknown as QueueNamespaceExternal;
  }

  // ---------------------------------------------------------------------------
  // TOPICS & TOPIC CONSUMERS
  // ---------------------------------------------------------------------------

  private buildTopicAttemptsNamespace(
    topicName: string,
    consumerName: string,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): OperatorAttemptsNamespaceExternal<TopicConsumerAttempt> {
    const makeHandle = (attemptId: number): AttemptHandle<TopicConsumerAttempt> => ({
      id: attemptId,
      fetchRow: (async (opts?: FetchRowOptions<TopicConsumerAttempt>) => {
        return runTx((backend, raw) =>
          backend.fetchTopicAttemptRow(
            raw,
            topicName,
            consumerName,
            attemptId,
            opts?.fields,
          ),
        );
      }) as AttemptHandle<TopicConsumerAttempt>["fetchRow"],
    });

    return {
      get: (id: number) => {
        assertAvailable();
        return makeHandle(id);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findTopicAttempts(
            raw,
            topicName,
            consumerName,
            querySpec,
          );
          return items.map((item) =>
            attachPrefetchedRow(
              makeHandle(item.id),
              hasFieldsPrefetch,
              item.row,
            ),
          );
        });
      }) as unknown as OperatorAttemptsNamespaceExternal<TopicConsumerAttempt>["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countTopicAttempts(raw, topicName, consumerName, where),
        );
      },
    };
  }

  private buildTopicNamespace(
    topicName: string,
    mode: ClientMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): TopicNamespaceExternal {
    const makeConsumerHandle = (name: string): TopicConsumerHandleExternal => ({
      name,
      attempts: this.buildTopicAttemptsNamespace(
        topicName,
        name,
        runTx,
        assertAvailable,
      ),
      fetchRow: (async (opts?: FetchRowOptions<TopicConsumerRow>) => {
        return runTx((backend, raw) =>
          backend.fetchTopicConsumerRow(raw, topicName, name, opts?.fields),
        );
      }) as TopicConsumerHandleExternal["fetchRow"],
      skip: async () => {
        const outcome = await runTx((backend, raw) =>
          backend.skipTopicConsumer(raw, topicName, name),
        );
        if (!isSignalled(outcome)) return outcome;
        if (mode === "unbound") await this.awaitTopicConsumerInbox(topicName, name, assertAvailable);
        return { status: "skipped" };
      },
      delete: async () => {
        const outcome = await runTx((backend, raw) =>
          backend.deleteTopicConsumer(raw, topicName, name),
        );
        if (!isSignalled(outcome)) return outcome;
        if (mode === "unbound") await this.awaitTopicConsumerInbox(topicName, name, assertAvailable);
        return { status: "deleted" };
      },
    });

    const consumers: TopicConsumersNamespaceExternal = {
      get: (name: string) => {
        assertAvailable();
        return makeConsumerHandle(name);
      },
      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findTopicConsumers(
            raw,
            topicName,
            querySpec,
          );
          return items.map((item) =>
            attachPrefetchedRow(
              makeConsumerHandle(item.name),
              hasFieldsPrefetch,
              item.row,
            ),
          );
        });
      }) as unknown as TopicConsumersNamespaceExternal["find"],
      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countTopicConsumers(raw, topicName, where),
        );
      },
    };

    const topicMeta = this.schemaCatalog.topicsByName.get(topicName);
    const ns: Record<string, unknown> = { consumers };
    if (mode === "unbound") {
      ns.registerConsumer = (
        consumerName: string,
        handler: (ctx: unknown) => Promise<void>,
        options: TopicWorkerRegistrationOptions = {},
      ) => {
        assertAvailable();
        if (!topicMeta) {
          throw new Error(`Topic "${topicName}" is not registered`);
        }
        const backend = getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >;
        const worker = startTopicConsumerWorker({
          backend,
          topicMeta,
          consumerName,
          mode: "single",
          handler,
          options,
          fallbackIntervalMs: this.getFallbackIntervalMs(),
        });
        this.registeredWorkers.add(worker);
        return () => {
          this.registeredWorkers.delete(worker);
          worker.unsubscribe();
        };
      };
      ns.registerBatchConsumer = (
        consumerName: string,
        handler: (ctx: unknown) => Promise<void>,
        options: TopicWorkerRegistrationOptions,
      ) => {
        assertAvailable();
        if (!topicMeta) {
          throw new Error(`Topic "${topicName}" is not registered`);
        }
        const backend = getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >;
        const worker = startTopicConsumerWorker({
          backend,
          topicMeta,
          consumerName,
          mode: "batch",
          handler,
          options,
          fallbackIntervalMs: this.getFallbackIntervalMs(),
        });
        this.registeredWorkers.add(worker);
        return () => {
          this.registeredWorkers.delete(worker);
          worker.unsubscribe();
        };
      };
    }

    return ns as unknown as TopicNamespaceExternal;
  }

  // ---------------------------------------------------------------------------
  // SCHEDULES
  // ---------------------------------------------------------------------------

  private buildScheduleAccessor(
    scheduleName: string,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): ScheduleClientAccessor<AnyScheduleDefinition> {
    const schedMeta = this.schemaCatalog.schedulesByName.get(scheduleName);

    const decodeRow = async (
      row: Partial<ScheduleRow>,
    ): Promise<Partial<ScheduleRow>> => {
      const copy: Record<string, unknown> = { ...row };
      await decodeFieldIfPresent(
        copy,
        "params",
        schedMeta?.paramsSchema,
        `${scheduleName}.params`,
      );
      await decodeFieldIfPresent(
        copy,
        "metadata",
        schedMeta?.metadataSchema,
        `${scheduleName}.metadata`,
      );
      return copy as Partial<ScheduleRow>;
    };

    // A handle grounded by identity has not read the schedule: no id.
    const makeGroundedHandle = (
      idempotencyKey: string,
    ): GroundedScheduleHandleExternal<AnyScheduleDefinition> => ({
      idempotencyKey,
      fetchRow: (async (opts?: FetchRowOptions<ScheduleRow>) => {
        return runTx(async (backend, raw) => {
          const row = await backend.fetchScheduleRowByKey(
            raw,
            scheduleName,
            idempotencyKey,
            opts?.fields,
          );
          if (!row) return undefined;
          return decodeRow(row);
        });
      }) as ScheduleHandleExternal<AnyScheduleDefinition>["fetchRow"],
      pause: () =>
        runTx((backend, raw) =>
          backend.pauseSchedule(raw, scheduleName, idempotencyKey),
        ),
      resume: () =>
        runTx((backend, raw) =>
          backend.resumeSchedule(raw, scheduleName, idempotencyKey),
        ),
      delete: () =>
        runTx((backend, raw) =>
          backend.deleteSchedule(raw, scheduleName, idempotencyKey),
        ),
    });
    const makeHandle = (
      idempotencyKey: string,
      id: string,
    ): ScheduleHandleExternal<AnyScheduleDefinition> => ({
      ...makeGroundedHandle(idempotencyKey),
      id: id as ScheduleId,
    });

    return {
      create: async (
        params: unknown,
        options: Record<string, unknown>,
      ) => {
        assertAvailable();
        const decodedParams = schedMeta?.paramsSchema
          ? await validateStandardSchema(
              schedMeta.paramsSchema,
              params,
              `${scheduleName}.params`,
            )
          : params;
        const decodedMetadata = schedMeta?.metadataSchema
          ? await validateStandardSchema(
              schedMeta.metadataSchema,
              options?.metadata,
              `${scheduleName}.metadata`,
            )
          : options?.metadata;

        const candidateIdentity = schedMeta?.deriveIdentity
          ? schedMeta.deriveIdentity({
              params: decodedParams,
              metadata: decodedMetadata,
            })
          : options?.identity;

        const decodedIdentity = schedMeta?.identitySchema
          ? await validateStandardSchema(
              schedMeta.identitySchema,
              candidateIdentity,
              `${scheduleName}.identity`,
            )
          : candidateIdentity;

        if (!schedMeta?.deriveIdempotencyKey) {
          throw new Error(
            `Schedule "${scheduleName}" is missing identity.deriveIdempotencyKey`,
          );
        }
        const idempotencyKey = schedMeta.deriveIdempotencyKey(decodedIdentity);
        const exprSource = schedMeta.expression;
        const expression =
          typeof exprSource === "function"
            ? exprSource({ params: decodedParams, metadata: decodedMetadata })
            : (exprSource ?? "* * * * *");
        const tzSource = schedMeta.timezone;
        const timezone =
          typeof tzSource === "function"
            ? tzSource({ params: decodedParams, metadata: decodedMetadata })
            : (tzSource ?? "UTC");

        const parsedExpr = parseCronExpression(expression);
        validateTimezone(timezone);
        const nextTickAt = getNextCronTick(
          parsedExpr,
          timezone,
          (tryGetStorageBackend(this.driver)?.clock ?? SYSTEM_CLOCK).date(),
        );

        return runTx(async (backend, raw) => {
          const created = await backend.createSchedule(raw, {
            scheduleName,
            idempotencyKey,
            params: decodedParams,
            metadata: decodedMetadata,
            expression,
            timezone,
            nextTickAt,
          });
          return {
            handle: makeHandle(created.idempotencyKey, created.id),
            created: created.created,
          };
        });
      },

      get: (identity: unknown) => {
        assertAvailable();
        const decodedIdentity = schedMeta?.identitySchema
          ? validateStandardSchemaSync(
              schedMeta.identitySchema,
              identity,
              `${scheduleName}.identity`,
            )
          : identity;
        if (!schedMeta?.deriveIdempotencyKey) {
          throw new Error(
            `Schedule "${scheduleName}" is missing identity.deriveIdempotencyKey`,
          );
        }
        const idempotencyKey = schedMeta.deriveIdempotencyKey(decodedIdentity);
        return makeGroundedHandle(idempotencyKey);
      },

      find: (async (arg0?: unknown, arg1?: unknown) => {
        const { querySpec, hasFieldsPrefetch } = parseFindArguments(
          arg0 as never,
          arg1 as never,
        );
        return runTx(async (backend, raw) => {
          const items = await backend.findSchedules(
            raw,
            scheduleName,
            querySpec,
          );
          const out = [];
          for (const item of items) {
            const handle = makeHandle(item.idempotencyKey, item.id);
            const decoded = hasFieldsPrefetch
              ? await decodeRow(item.row)
              : undefined;
            out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
          }
          return out;
        });
      }) as unknown as ScheduleClientAccessor<AnyScheduleDefinition>["find"],

      count: async (arg0?: unknown) => {
        const where = parseCountArgument(arg0 as never);
        return runTx((backend, raw) =>
          backend.countSchedules(raw, scheduleName, where),
        );
      },
    } as ScheduleClientAccessor<AnyScheduleDefinition>;
  }
}

class StaticWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> extends AbstractWorkflowClient<TWfs, TDriver, TSchedules, TTopics>
{
  protected assertClientAvailable(): void {
    // The static client has no lifecycle guard of its own.
  }
}

/**
 * Create a typed client surface from top-level workflow public contracts.
 *
 * Accepts `WorkflowHeader`, `WorkflowInterface`, or full `WorkflowDefinition`
 * maps whose entries declare an `identity` block. Child-only workflows (no
 * `identity`) are rejected at compile time.
 */
export function createWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
>(
  workflows: TWfs,
  driver: TDriver,
  options?: WorkflowClientOptions<TSchedules, TTopics>,
): WorkflowClient<TWfs, TDriver, TSchedules, TTopics> {
  return new StaticWorkflowClient(workflows, driver, options);
}

/**
 * Provision storage tables for a `createWorkflowClient` setup without starting
 * an executable `WorkflowEngine`.
 */
export async function ensureClientSchema<
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
>(
  workflows: Record<string, TopLevelWorkflowHeader>,
  driver: StorageDriver<unknown>,
  options?: WorkflowClientOptions<TSchedules, TTopics>,
): Promise<void> {
  const catalog = buildStorageSchemaCatalog(workflows, options);
  const backend = getStorageBackend(driver);
  await backend.ensureSchema(catalog);
}
