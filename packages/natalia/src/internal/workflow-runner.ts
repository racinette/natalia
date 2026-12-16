import type {
  AttemptError,
  JoinOptions,
  RequestCallOptions,
  RequestCancellationReason,
  RetryPolicyOptions,
  ScheduleTick,
  StepBoundary,
  StepCallOptions,
  StepCancellationReason,
  StepTimeoutCallOptions,
  TicksHandle,
  TicksOptions,
  TimeBoundary,
  TopLevelWorkflowDefinition,
  WorkflowId,
  WorkflowLogger,
  WorkflowTerminationReason,
} from "../types";
import { ExplicitError } from "../types/results";
import type { StandardSchemaV1 } from "../types/standard-schema";
import {
  getNextCronTick,
  parseCronExpression,
  validateTimezone,
} from "./cron";
import {
  SYSTEM_CLOCK,
  type ClockTimerHandle,
  type RuntimeClock,
} from "./clock";
import { EngineShutdownError } from "./errors";
import { DEFAULT_FALLBACK_INTERVAL_MS } from "./due-timer";
import { buildRngAccessors } from "./deterministic-rng";
import { createStepAttemptsReadNamespace } from "./predicate-eval";
import {
  buildWorkflowDefinitionLookup,
  deriveDeterministicChildId,
  deriveDeterministicCompId,
  deriveDeterministicRequestCompId,
  deriveDeterministicRequestId,
  deserializeSagaRefs,
  endStepAttemptRecord,
  flattenSagaEntries,
  runningStepAttempt,
  serializeSagaEntries,
  toPublicAttempts,
  type MutableStepAttempt,
  type RawRuntimeWorkflowDef,
  type SagaEntry,
  type SerializedSagaRef,
  type SerializedStepAttempt,
  type StepAttemptEnding,
  type WorkflowDefinitionLookup,
} from "./saga-helpers";
import {
  ScopeNameCollisionError,
  ScopeRuntimeRegistry,
} from "./scope-runtime-registry";
import { storableDetails, storableFault, storableText } from "./storable";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./standard-schema";
import type {
  ClaimedWorkflowSnapshot,
  RequestCancelResult,
  StorageBackend,
  TryPopChannelAndCommitInput,
  TryPopChannelAndCommitResult,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
} from "./storage-backend";

// =============================================================================
// INTERNAL SYMBOLS & CONTROL-FLOW SIGNALS
// =============================================================================

const INTERNAL_ENTRY_SYMBOL: unique symbol = Symbol.for(
  "natalia.internalEntry",
);
const CHANNEL_HANDLE_SYMBOL: unique symbol = Symbol.for(
  "natalia.channelHandle",
);
const CHANNEL_RECEIVE_CALL_SYMBOL: unique symbol = Symbol.for(
  "natalia.channelReceiveCall",
);

const FAR_FUTURE_WAKE_AT = new Date("9999-12-31T23:59:59.000Z");

class WorkflowYieldSignal extends Error {
  readonly reason: "passivated" | "fenced_or_aborted";
  readonly alreadyReleasedLease: boolean;
  readonly wakeAt: Date | null;

  constructor(
    reason: "passivated" | "fenced_or_aborted",
    options?: {
      readonly alreadyReleasedLease?: boolean;
      readonly wakeAt?: Date | null;
    },
  ) {
    super(`Workflow yielded (${reason})`);
    this.name = "WorkflowYieldSignal";
    this.reason = reason;
    this.alreadyReleasedLease = Boolean(options?.alreadyReleasedLease);
    this.wakeAt = options?.wakeAt ?? null;
  }
}

class WorkflowSigtermSignal extends Error {
  constructor() {
    super("Workflow received sigterm");
    this.name = "WorkflowSigtermSignal";
  }
}

class ChildWorkflowHaltedError extends Error {
  readonly childId: string;
  readonly childDefinitionName: string;
  /** The compensation block whose halt halted the child, if one did. */
  readonly blockedOnCompId: string | null;

  constructor(
    childId: string,
    childDefinitionName: string,
    errorType: string,
    errorMessage: string,
    blockedOnCompId: string | null,
  ) {
    super(
      `Attached child workflow "${childDefinitionName}" (${childId}) halted with ${errorType}: ${errorMessage}`,
    );
    this.name = "ChildWorkflowHaltedError";
    this.childId = childId;
    this.childDefinitionName = childDefinitionName;
    this.blockedOnCompId = blockedOnCompId;
  }
}

/**
 * The compensation block whose halt `fault` reports, directly or through a
 * child workflow it halted: the block an instance halting on `fault` waits
 * on.
 */
function blockingCompId(fault: unknown): string | null {
  if (fault instanceof StepCompensationHaltedError) return fault.compId;
  if (fault instanceof ChildWorkflowHaltedError) return fault.blockedOnCompId;
  return null;
}

class StepCompensationHaltedError extends Error {
  readonly compId: string;
  readonly stepName: string;

  constructor(
    compId: string,
    stepName: string,
    errorType: string,
    errorMessage: string,
  ) {
    super(
      `Step compensation "${stepName}" (${compId}) halted with ${errorType}: ${errorMessage}`,
    );
    this.name = "StepCompensationHaltedError";
    this.compId = compId;
    this.stepName = stepName;
  }
}

class TicksCancelledError extends Error {
  constructor() {
    super("TicksHandle was cancelled");
    this.name = "TicksCancelledError";
  }
}

// =============================================================================
// SHARED HELPERS & ENTRY CONTRACTS
// =============================================================================

interface ParsedStepBoundary {
  readonly maxAttempts?: number;
  readonly wallDeadlineMs?: number;
}

function parseStepBoundary(
  boundary: StepBoundary | undefined,
  anchorMs: number,
): ParsedStepBoundary {
  if (boundary === undefined) return {};
  if (typeof boundary === "number") {
    return { wallDeadlineMs: anchorMs + Math.max(0, boundary) * 1000 };
  }
  if (boundary instanceof Date) {
    return { wallDeadlineMs: boundary.getTime() };
  }
  if ("deadline" in boundary) {
    return {
      wallDeadlineMs: boundary.deadline.getTime(),
      maxAttempts: boundary.maxAttempts,
    };
  }
  return {
    maxAttempts: boundary.maxAttempts,
    wallDeadlineMs:
      boundary.seconds !== undefined
        ? anchorMs + Math.max(0, boundary.seconds) * 1000
        : undefined,
  };
}

function resolveTimeBoundaryMs(
  boundary: TimeBoundary | undefined,
  anchorMs: number,
): number | null {
  if (boundary === undefined) return null;
  if (boundary instanceof Date) return boundary.getTime();
  return anchorMs + Math.max(0, boundary) * 1000;
}

function sleepAbortable(
  ms: number,
  clock: RuntimeClock,
  abortSignal: AbortSignal,
  sigtermSignal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (abortSignal.aborted) {
    return Promise.reject(new WorkflowYieldSignal("fenced_or_aborted"));
  }
  if (sigtermSignal?.aborted) {
    return Promise.reject(new WorkflowSigtermSignal());
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      timer.cancel();
      abortSignal.removeEventListener("abort", onAbort);
      sigtermSignal?.removeEventListener("abort", onSigterm);
    };
    const onAbort = () => {
      cleanup();
      reject(new WorkflowYieldSignal("fenced_or_aborted"));
    };
    const onSigterm = () => {
      cleanup();
      reject(new WorkflowSigtermSignal());
    };
    const timer = clock.setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    abortSignal.addEventListener("abort", onAbort, { once: true });
    sigtermSignal?.addEventListener("abort", onSigterm, { once: true });
  });
}

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

interface InternalEntryControl {
  readonly opKey: string;
  readonly entryKind: "step" | "child" | "scope" | "request";
  readonly start: () => Promise<unknown>;
  readonly isConsumed: () => boolean;
  readonly markConsumed: () => void;
  readonly isSettled: () => boolean;
  readonly getSettledValue: () => unknown;
  readonly getSettledError: () => {
    readonly hasError: boolean;
    readonly error: unknown;
  };
  readonly onSettled: (cb: () => void) => () => void;
  readonly cancelByScopeExit: () => Promise<void>;
  readonly makeScopeHandle: () => unknown;
}

interface ChannelHandleDescriptor {
  readonly channelName: string;
  readonly schema: StandardSchemaV1;
}

interface ChannelReceiveCallDescriptor {
  readonly channelName: string;
  readonly schema: StandardSchemaV1;
  readonly hasDeadline: boolean;
  readonly deadline?: TimeBoundary;
  readonly defaultValue: unknown;
}

function getEntryControl(candidate: unknown): InternalEntryControl | null {
  if (
    candidate &&
    typeof candidate === "object" &&
    INTERNAL_ENTRY_SYMBOL in candidate
  ) {
    return (
      candidate as { readonly [INTERNAL_ENTRY_SYMBOL]: InternalEntryControl }
    )[INTERNAL_ENTRY_SYMBOL];
  }
  return null;
}

function getChannelHandleDesc(
  candidate: unknown,
): ChannelHandleDescriptor | null {
  if (
    candidate &&
    typeof candidate === "object" &&
    CHANNEL_HANDLE_SYMBOL in candidate
  ) {
    return (
      candidate as {
        readonly [CHANNEL_HANDLE_SYMBOL]: ChannelHandleDescriptor;
      }
    )[CHANNEL_HANDLE_SYMBOL];
  }
  return null;
}

function getChannelReceiveCallDesc(
  candidate: unknown,
): ChannelReceiveCallDescriptor | null {
  if (
    candidate &&
    typeof candidate === "object" &&
    CHANNEL_RECEIVE_CALL_SYMBOL in candidate
  ) {
    return (
      candidate as {
        readonly [CHANNEL_RECEIVE_CALL_SYMBOL]: ChannelReceiveCallDescriptor;
      }
    )[CHANNEL_RECEIVE_CALL_SYMBOL];
  }
  return null;
}

// =============================================================================
// REPLAY HISTORY INDEXING
// =============================================================================

interface IndexedOpHistory {
  readonly maxLocalOpByPrefix: ReadonlyMap<string, number>;
  readonly timerScheduledByOp: ReadonlyMap<string, { readonly targetMs: number }>;
  readonly timerFiredByOp: ReadonlyMap<string, { readonly atMs: number }>;
  readonly stepDispatchedByOp: ReadonlyMap<
    string,
    {
      readonly stepName: string;
      readonly stepSlot: string;
      readonly args: unknown;
      readonly hasTimeout: boolean;
      readonly dispatchedAtMs: number;
    }
  >;
  readonly stepAttemptCountByOp: ReadonlyMap<string, number>;
  readonly stepAttemptsByOp: ReadonlyMap<string, readonly MutableStepAttempt[]>;
  readonly stepAttemptOriginByOp: ReadonlyMap<
    string,
    { readonly slot: string | null; readonly stepName: string }
  >;
  readonly stepSettledByOp: ReadonlyMap<
    string,
    {
      readonly outcome: "completed" | "timeout" | "cancelled";
      readonly result?: unknown;
      readonly reason?: string;
      readonly atMs: number;
    }
  >;
  readonly requestDispatchedByOp: ReadonlyMap<
    string,
    {
      readonly requestId: string;
      readonly reqName: string;
      readonly reqSlot: string;
      readonly payload: unknown;
      readonly compensable: boolean;
      readonly hasTimeout: boolean;
      readonly dispatchedAtMs: number;
      readonly deadlineMs: number | null;
    }
  >;
  readonly requestSettledByOp: ReadonlyMap<
    string,
    {
      readonly outcome: "resolved" | "timeout" | "cancelled";
      readonly response?: unknown;
      readonly responseDefined?: boolean;
      readonly reason?: string;
      readonly atMs: number;
    }
  >;
  readonly channelWaitStartedByOp: ReadonlyMap<
    string,
    { readonly deadlineMs: number | null }
  >;
  readonly channelRecvByOp: ReadonlyMap<
    string,
    {
      readonly found: boolean;
      readonly payload?: unknown;
      readonly payloadIsUndefined?: boolean;
      readonly atMs: number;
    }
  >;
  readonly joinWaitStartedByOp: ReadonlyMap<
    string,
    { readonly deadlineMs: number }
  >;
  readonly joinResolvedByOp: ReadonlyMap<
    string,
    { readonly timedOut: boolean; readonly atMs: number }
  >;
  readonly selectStartedByOp: ReadonlyMap<
    string,
    { readonly oneShotDeadlines: Readonly<Record<string, number | null>> }
  >;
  readonly selectYieldByOp: ReadonlyMap<
    string,
    {
      readonly kind: "entry" | "channel";
      readonly key: string;
      readonly itemIndex?: number;
      readonly mapKey?: string | number;
      readonly channelName?: string;
      readonly found?: boolean;
      readonly timedOut?: boolean;
      readonly payload?: unknown;
      readonly payloadIsUndefined?: boolean;
      readonly atMs: number;
    }
  >;
  readonly childDispatchedByOp: ReadonlyMap<
    string,
    { readonly childId: string; readonly dispatchedAtMs: number }
  >;
  readonly childSettledByOp: ReadonlyMap<
    string,
    {
      readonly outcome: "completed" | "failed" | "timeout" | "terminated";
      readonly result?: unknown;
      readonly error?: {
        readonly type: "ExplicitError";
        readonly code: string;
        readonly message: string;
        readonly details: unknown;
      };
      readonly childSagaRefs?: readonly SerializedSagaRef[];
      readonly atMs: number;
    }
  >;
  readonly compensatedKeys: ReadonlySet<string>;
  readonly historySagaRefs: readonly SerializedSagaRef[];
  readonly streamCountByName: ReadonlyMap<string, number>;
  readonly attrCountByName: ReadonlyMap<string, number>;
  readonly outboundCmdCountByScope: ReadonlyMap<string, number>;
  readonly patchesFromEvents: ReadonlyMap<string, boolean>;
  readonly eventsFromEvents: ReadonlySet<string>;
}

function recordOpKeyInPrefixMap(
  map: Map<string, number>,
  rawOpId: unknown,
): string | null {
  if (typeof rawOpId !== "string" && typeof rawOpId !== "number") {
    return null;
  }
  const opKey = String(rawOpId);
  const lastSlash = opKey.lastIndexOf("/");
  const prefix = lastSlash === -1 ? "" : opKey.slice(0, lastSlash + 1);
  const numPart = Number(lastSlash === -1 ? opKey : opKey.slice(lastSlash + 1));
  if (Number.isFinite(numPart)) {
    const prev = map.get(prefix) ?? 0;
    if (numPart > prev) {
      map.set(prefix, numPart);
    }
  }
  return opKey;
}

function indexHistory(
  ownerInstanceId: string,
  history: readonly WorkflowReplayEvent[],
): IndexedOpHistory {
  const maxLocalOpByPrefix = new Map<string, number>();
  const timerScheduledByOp = new Map<string, { readonly targetMs: number }>();
  const timerFiredByOp = new Map<string, { readonly atMs: number }>();
  const stepDispatchedByOp = new Map<
    string,
    {
      readonly stepName: string;
      readonly stepSlot: string;
      readonly args: unknown;
      readonly hasTimeout: boolean;
      readonly dispatchedAtMs: number;
    }
  >();
  const stepAttemptCountByOp = new Map<string, number>();
  const stepAttemptsByOp = new Map<string, MutableStepAttempt[]>();
  const stepAttemptOriginByOp = new Map<
    string,
    { readonly slot: string | null; readonly stepName: string }
  >();
  const stepSettledByOp = new Map<
    string,
    {
      readonly outcome: "completed" | "timeout" | "cancelled";
      readonly result?: unknown;
      readonly reason?: string;
      readonly atMs: number;
    }
  >();
  const requestDispatchedByOp = new Map<
    string,
    {
      readonly requestId: string;
      readonly reqName: string;
      readonly reqSlot: string;
      readonly payload: unknown;
      readonly compensable: boolean;
      readonly hasTimeout: boolean;
      readonly dispatchedAtMs: number;
      readonly deadlineMs: number | null;
    }
  >();
  const requestSettledByOp = new Map<
    string,
    {
      readonly outcome: "resolved" | "timeout" | "cancelled";
      readonly response?: unknown;
      readonly responseDefined?: boolean;
      readonly reason?: string;
      readonly atMs: number;
    }
  >();
  const channelWaitStartedByOp = new Map<
    string,
    { readonly deadlineMs: number | null }
  >();
  const channelRecvByOp = new Map<
    string,
    {
      readonly found: boolean;
      readonly payload?: unknown;
      readonly payloadIsUndefined?: boolean;
      readonly atMs: number;
    }
  >();
  const joinWaitStartedByOp = new Map<string, { readonly deadlineMs: number }>();
  const joinResolvedByOp = new Map<
    string,
    { readonly timedOut: boolean; readonly atMs: number }
  >();
  const selectStartedByOp = new Map<
    string,
    { readonly oneShotDeadlines: Readonly<Record<string, number | null>> }
  >();
  const selectYieldByOp = new Map<
    string,
    {
      readonly kind: "entry" | "channel";
      readonly key: string;
      readonly itemIndex?: number;
      readonly mapKey?: string | number;
      readonly channelName?: string;
      readonly found?: boolean;
      readonly timedOut?: boolean;
      readonly payload?: unknown;
      readonly payloadIsUndefined?: boolean;
      readonly atMs: number;
    }
  >();
  const childDispatchedByOp = new Map<
    string,
    { readonly childId: string; readonly dispatchedAtMs: number }
  >();
  const childSettledByOp = new Map<
    string,
    {
      readonly outcome: "completed" | "failed" | "timeout" | "terminated";
      readonly result?: unknown;
      readonly error?: {
        readonly type: "ExplicitError";
        readonly code: string;
        readonly message: string;
        readonly details: unknown;
      };
      readonly childSagaRefs?: readonly SerializedSagaRef[];
      readonly atMs: number;
    }
  >();
  const compensatedKeys = new Set<string>();
  const historySagaRefs: SerializedSagaRef[] = [];
  const sagaRefByKey = new Map<string, SerializedSagaRef>();
  const streamCountByName = new Map<string, number>();
  const attrCountByName = new Map<string, number>();
  const outboundCmdCountByScope = new Map<string, number>();
  const patchesFromEvents = new Map<string, boolean>();
  const eventsFromEvents = new Set<string>();

  for (const ev of history) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    const opKey = recordOpKeyInPrefixMap(maxLocalOpByPrefix, p.opId);

    switch (ev.kind) {
      case "patch_recorded": {
        if (ev.slot) patchesFromEvents.set(ev.slot, Boolean(p.enabled));
        break;
      }
      case "stream_written": {
        if (ev.slot) {
          streamCountByName.set(
            ev.slot,
            (streamCountByName.get(ev.slot) ?? 0) + 1,
          );
        }
        break;
      }
      case "event_set": {
        if (ev.slot) eventsFromEvents.add(ev.slot);
        break;
      }
      case "attribute_set": {
        if (ev.slot) {
          attrCountByName.set(ev.slot, (attrCountByName.get(ev.slot) ?? 0) + 1);
        }
        break;
      }
      case "outbound_command": {
        const scopePrefix =
          typeof p.scopePrefix === "string" ? p.scopePrefix : "";
        outboundCmdCountByScope.set(
          scopePrefix,
          (outboundCmdCountByScope.get(scopePrefix) ?? 0) + 1,
        );
        break;
      }
      case "compensation_settled": {
        if (typeof p.targetKey === "string") {
          compensatedKeys.add(p.targetKey);
        }
        break;
      }
      case "timer_scheduled": {
        if (opKey && typeof p.targetMs === "number") {
          timerScheduledByOp.set(opKey, { targetMs: p.targetMs });
        }
        break;
      }
      case "timer_fired": {
        if (opKey && typeof p.atMs === "number") {
          timerFiredByOp.set(opKey, { atMs: p.atMs });
        }
        break;
      }
      case "step_dispatched": {
        if (opKey) {
          stepDispatchedByOp.set(opKey, {
            stepName: String(p.stepName ?? ""),
            stepSlot: ev.slot ?? "",
            args: p.args,
            hasTimeout: Boolean(p.hasTimeout),
            dispatchedAtMs:
              typeof p.dispatchedAtMs === "number"
                ? p.dispatchedAtMs
                : ev.createdAt.getTime(),
          });
        }
        break;
      }
      case "step_attempt_started": {
        if (opKey && typeof p.attemptNumber === "number") {
          const prev = stepAttemptCountByOp.get(opKey) ?? 0;
          if (p.attemptNumber > prev) {
            stepAttemptCountByOp.set(opKey, p.attemptNumber);
          }
          const list = stepAttemptsByOp.get(opKey) ?? [];
          const attemptObj = runningStepAttempt(
            p.attemptNumber,
            typeof p.startedAtMs === "number"
              ? p.startedAtMs
              : ev.createdAt.getTime(),
          );
          list.push(attemptObj);
          stepAttemptsByOp.set(opKey, list);
          stepAttemptOriginByOp.set(opKey, {
            slot: ev.slot,
            stepName: String(p.stepName ?? ""),
          });

          if (p.compensable === true) {
            const key = `${ownerInstanceId}:${opKey}`;
            if (!sagaRefByKey.has(key)) {
              const dispatched = stepDispatchedByOp.get(opKey);
              const ref: SerializedSagaRef = {
                kind: "step",
                key,
                ownerInstanceId,
                opKey,
                stepSlot: ev.slot ?? dispatched?.stepSlot ?? "",
                stepName: String(p.stepName ?? dispatched?.stepName ?? ""),
                rawArgs: "args" in p ? p.args : dispatched?.args,
                status: "cancelled",
                cancelReason: "workflow_ended",
                attempts: list,
              };
              sagaRefByKey.set(key, ref);
              historySagaRefs.push(ref);
            }
          }
        }
        break;
      }
      case "step_attempt_ended": {
        if (opKey && typeof p.attemptNumber === "number") {
          const list = stepAttemptsByOp.get(opKey);
          const found = list?.find((a) => a.attemptNumber === p.attemptNumber);
          if (found) {
            endStepAttemptRecord(
              found,
              p.ending as StepAttemptEnding,
              typeof p.endedAtMs === "number"
                ? p.endedAtMs
                : ev.createdAt.getTime(),
            );
          }
        }
        break;
      }
      case "step_settled": {
        if (opKey) {
          const outcome =
            p.outcome === "timeout"
              ? "timeout"
              : p.outcome === "cancelled"
                ? "cancelled"
                : "completed";
          stepSettledByOp.set(opKey, {
            outcome,
            result: p.result,
            reason: typeof p.reason === "string" ? p.reason : undefined,
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
          const key = `${ownerInstanceId}:${opKey}`;
          const existing = sagaRefByKey.get(key);
          if (existing && existing.kind === "step") {
            const updated: SerializedSagaRef =
              outcome === "completed"
                ? {
                    ...existing,
                    status: "completed",
                    result: p.result,
                    cancelReason: undefined,
                  }
                : {
                    ...existing,
                    status: "cancelled",
                    cancelReason:
                      (p.reason as StepCancellationReason | undefined) ??
                      "timeout",
                  };
            sagaRefByKey.set(key, updated);
            const idx = historySagaRefs.indexOf(existing);
            if (idx >= 0) historySagaRefs[idx] = updated;
          }
        }
        break;
      }
      case "request_dispatched": {
        if (opKey && typeof p.requestId === "string") {
          const info = {
            requestId: p.requestId,
            reqName: String(p.reqName ?? ""),
            reqSlot: ev.slot ?? "",
            payload: p.payload,
            compensable: Boolean(p.compensable),
            hasTimeout: Boolean(p.hasTimeout),
            dispatchedAtMs:
              typeof p.dispatchedAtMs === "number"
                ? p.dispatchedAtMs
                : ev.createdAt.getTime(),
            deadlineMs: typeof p.deadlineMs === "number" ? p.deadlineMs : null,
          };
          requestDispatchedByOp.set(opKey, info);
          if (info.compensable && !sagaRefByKey.has(info.requestId)) {
            const ref: SerializedSagaRef = {
              kind: "request",
              key: info.requestId,
              requestId: info.requestId,
              opKey,
              reqSlot: info.reqSlot,
              reqName: info.reqName,
              payload: info.payload,
              status: "in_flight",
            };
            sagaRefByKey.set(info.requestId, ref);
            historySagaRefs.push(ref);
          }
        }
        break;
      }
      case "request_settled": {
        if (opKey) {
          const outcome =
            p.outcome === "timeout"
              ? "timeout"
              : p.outcome === "cancelled"
                ? "cancelled"
                : "resolved";
          requestSettledByOp.set(opKey, {
            outcome,
            response: p.response,
            responseDefined: Boolean(p.responseDefined),
            reason: typeof p.reason === "string" ? p.reason : undefined,
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
          if (typeof p.requestId === "string") {
            const existing = sagaRefByKey.get(p.requestId);
            if (existing && existing.kind === "request") {
              const updated: SerializedSagaRef =
                outcome === "resolved"
                  ? {
                      ...existing,
                      status: "completed",
                      response: p.response,
                      responseDefined: Boolean(p.responseDefined),
                    }
                  : {
                      ...existing,
                      status: "cancelled",
                      cancelReason:
                        (p.reason as RequestCancellationReason | undefined) ??
                        "timeout",
                    };
              sagaRefByKey.set(p.requestId, updated);
              const idx = historySagaRefs.indexOf(existing);
              if (idx >= 0) historySagaRefs[idx] = updated;
            }
          }
        }
        break;
      }
      case "channel_wait_started": {
        if (opKey) {
          channelWaitStartedByOp.set(opKey, {
            deadlineMs: typeof p.deadlineMs === "number" ? p.deadlineMs : null,
          });
        }
        break;
      }
      case "channel_received": {
        if (opKey) {
          channelRecvByOp.set(opKey, {
            found: Boolean(p.found),
            payload: p.payload,
            payloadIsUndefined: Boolean(p.payloadIsUndefined),
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
        }
        break;
      }
      case "join_wait_started": {
        if (opKey && typeof p.deadlineMs === "number") {
          joinWaitStartedByOp.set(opKey, { deadlineMs: p.deadlineMs });
        }
        break;
      }
      case "join_resolved": {
        if (opKey) {
          joinResolvedByOp.set(opKey, {
            timedOut: Boolean(p.timedOut),
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
        }
        break;
      }
      case "select_started": {
        if (
          opKey &&
          p.oneShotDeadlines &&
          typeof p.oneShotDeadlines === "object"
        ) {
          selectStartedByOp.set(opKey, {
            oneShotDeadlines: p.oneShotDeadlines as Record<
              string,
              number | null
            >,
          });
        }
        break;
      }
      case "select_yielded": {
        if (opKey && typeof p.key === "string") {
          selectYieldByOp.set(opKey, {
            kind: p.kind === "channel" ? "channel" : "entry",
            key: p.key,
            itemIndex:
              typeof p.itemIndex === "number" ? p.itemIndex : undefined,
            mapKey:
              typeof p.mapKey === "string" || typeof p.mapKey === "number"
                ? p.mapKey
                : undefined,
            channelName:
              typeof p.channelName === "string" ? p.channelName : undefined,
            found: typeof p.found === "boolean" ? p.found : undefined,
            timedOut: typeof p.timedOut === "boolean" ? p.timedOut : undefined,
            payload: p.payload,
            payloadIsUndefined: Boolean(p.payloadIsUndefined),
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
        }
        break;
      }
      case "child_dispatched": {
        if (opKey && typeof p.childId === "string") {
          childDispatchedByOp.set(opKey, {
            childId: p.childId,
            dispatchedAtMs:
              typeof p.dispatchedAtMs === "number"
                ? p.dispatchedAtMs
                : ev.createdAt.getTime(),
          });
        }
        break;
      }
      case "child_settled": {
        if (opKey) {
          const outcome =
            p.outcome === "failed"
              ? "failed"
              : p.outcome === "timeout"
                ? "timeout"
                : p.outcome === "terminated"
                  ? "terminated"
                  : "completed";
          const childSagaRefs = Array.isArray(p.childSagaRefs)
            ? (p.childSagaRefs as SerializedSagaRef[])
            : undefined;
          childSettledByOp.set(opKey, {
            outcome,
            result: p.result,
            error: p.error as
              | {
                  readonly type: "ExplicitError";
                  readonly code: string;
                  readonly message: string;
                  readonly details: unknown;
                }
              | undefined,
            childSagaRefs,
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
          if (outcome === "completed" && childSagaRefs) {
            for (const cRef of childSagaRefs) {
              if (!sagaRefByKey.has(cRef.key)) {
                sagaRefByKey.set(cRef.key, cRef);
                historySagaRefs.push(cRef);
              }
            }
          }
        }
        break;
      }
    }
  }

  return {
    maxLocalOpByPrefix,
    timerScheduledByOp,
    timerFiredByOp,
    stepDispatchedByOp,
    stepAttemptCountByOp,
    stepAttemptsByOp,
    stepAttemptOriginByOp,
    stepSettledByOp,
    requestDispatchedByOp,
    requestSettledByOp,
    channelWaitStartedByOp,
    channelRecvByOp,
    joinWaitStartedByOp,
    joinResolvedByOp,
    selectStartedByOp,
    selectYieldByOp,
    childDispatchedByOp,
    childSettledByOp,
    compensatedKeys,
    historySagaRefs,
    streamCountByName,
    attrCountByName,
    outboundCmdCountByScope,
    patchesFromEvents,
    eventsFromEvents,
  };
}

// =============================================================================
// SHARED CHANNEL NOTIFICATION HUB
// =============================================================================

class ChannelNotificationHub<TRaw> {
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Notifications received per watched instance, so none is missed. */
  private readonly counts = new Map<string, number>();
  private unlisten: (() => Promise<void>) | null = null;
  private subscribePromise: Promise<void> | null = null;

  constructor(
    private readonly backend: StorageBackend<TRaw>,
    private readonly rootDefinitionName: string,
  ) {}

  private ensureSubscribed(): Promise<void> {
    this.subscribePromise ??= this.backend
      .subscribeWorkflowChannel(this.rootDefinitionName, (targetId) => {
        // An empty payload means notifications may have been lost: wake all.
        const targets = targetId === "" ? [...this.counts.keys()] : [targetId];
        for (const id of targets) {
          const count = this.counts.get(id);
          if (count !== undefined) this.counts.set(id, count + 1);
        }
        const sets =
          targetId === "" ? [...this.listeners.values()] : [this.listeners.get(targetId)];
        for (const set of sets) {
          if (set) for (const fn of [...set]) fn();
        }
      })
      .then((unsub) => {
        this.unlisten = unsub;
      });
    return this.subscribePromise;
  }

  /**
   * Start counting the notifications for `instanceId`. A waiter reads
   * `seq` before it looks for a message, and waits only if no notification
   * arrived since: one landing in between is not lost.
   */
  async watch(instanceId: string): Promise<void> {
    await this.ensureSubscribed();
    if (!this.counts.has(instanceId)) this.counts.set(instanceId, 0);
  }

  seq(instanceId: string): number {
    return this.counts.get(instanceId) ?? 0;
  }

  /** Call `onNotify` on each notification for `instanceId`; once watched. */
  listen(instanceId: string, onNotify: () => void): () => void {
    let set = this.listeners.get(instanceId);
    if (!set) {
      set = new Set();
      this.listeners.set(instanceId, set);
    }
    set.add(onNotify);

    return () => {
      const current = this.listeners.get(instanceId);
      if (current) {
        current.delete(onNotify);
        if (current.size === 0) this.listeners.delete(instanceId);
      }
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.subscribePromise) {
      try {
        await this.subscribePromise;
      } catch {
        // Ignore subscribe errors on close.
      }
    }
    if (this.unlisten) {
      const fn = this.unlisten;
      this.unlisten = null;
      await fn();
    }
  }
}

// =============================================================================
// COMBINATOR OUTCOME CLASSIFICATION & ENTRY TREE UTILITIES
// =============================================================================

function classifyEntryOutcome(
  rawResult: unknown,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown } {
  if (rawResult !== null && typeof rawResult === "object" && "ok" in rawResult) {
    const obj = rawResult as Record<string, unknown>;
    if (obj.ok === false) return { ok: false, error: rawResult };
    if (obj.ok === true && "result" in obj) return { ok: true, value: obj.result };
  }
  return { ok: true, value: rawResult };
}

function collectScopeEntriesAndHandles(entries: Record<string, unknown>): {
  readonly allControls: readonly InternalEntryControl[];
  readonly handles: Record<string, unknown>;
} {
  const allControls: InternalEntryControl[] = [];
  const handles: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(entries)) {
    const direct = getEntryControl(value);
    if (direct) {
      allControls.push(direct);
      handles[key] = direct.makeScopeHandle();
      continue;
    }
    if (Array.isArray(value)) {
      const arrHandles: unknown[] = [];
      for (const item of value) {
        const ctrl = getEntryControl(item);
        if (!ctrl) {
          throw new Error(
            `Scope entry "${key}" array contains a non-entry element`,
          );
        }
        allControls.push(ctrl);
        arrHandles.push(ctrl.makeScopeHandle());
      }
      handles[key] = arrHandles;
      continue;
    }
    if (value instanceof Map) {
      const mapHandles = new Map<unknown, unknown>();
      for (const [mk, mv] of value.entries()) {
        const ctrl = getEntryControl(mv);
        if (!ctrl) {
          throw new Error(
            `Scope entry "${key}" map contains a non-entry element at key ${String(mk)}`,
          );
        }
        allControls.push(ctrl);
        mapHandles.set(mk, ctrl.makeScopeHandle());
      }
      handles[key] = mapHandles;
      continue;
    }
    throw new Error(
      `Scope entry "${key}" must be an entry, array of entries, or Map of entries`,
    );
  }

  return { allControls, handles };
}

// =============================================================================
// UNIFIED WORKFLOW / ATTACHED CHILD / STEP COMPENSATION INSTANCE EXECUTOR
// =============================================================================

interface ExecutionInstanceAdapter {
  readonly instanceKind: "root" | "child" | "comp";
  readonly instanceId: string;
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly definitionName: string;
  readonly idempotencyKey: string | null;
  readonly sigtermRequested: boolean;
  readonly seed: string | null;
  readonly args: unknown;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly startedAt: Date;
  readonly scheduledAt: Date | null;
  readonly deadlineAt: Date | null;
  readonly history: readonly WorkflowReplayEvent[];
  readonly lastSeq: number;
  readonly commitBatch: (p: {
    readonly newLastSeq: number;
    readonly releaseLease: boolean;
    readonly wakeAt: Date | null;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly events: Readonly<Record<string, boolean>>;
    readonly patches: Readonly<Record<string, boolean>>;
    readonly newEvents: readonly WorkflowNewEventInput[];
    readonly outboundCommands: readonly WorkflowOutboundCommand[];
  }) => Promise<boolean>;
  readonly tryPopChannel: (p: {
    readonly channels: readonly string[];
    readonly currentSeq: number;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly events: Readonly<Record<string, boolean>>;
    readonly patches: Readonly<Record<string, boolean>>;
    readonly precedingEvents: readonly WorkflowNewEventInput[];
    readonly outboundCommands: readonly WorkflowOutboundCommand[];
    readonly buildConsumedEvent: TryPopChannelAndCommitInput["buildConsumedEvent"];
    readonly buildEmptyEvent?: TryPopChannelAndCommitInput["buildEmptyEvent"];
    readonly parkIfEmpty?: { readonly wakeAt: Date };
  }) => Promise<TryPopChannelAndCommitResult>;
  readonly halt: (p: {
    readonly lastSeq: number;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly events: Readonly<Record<string, boolean>>;
    readonly patches: Readonly<Record<string, boolean>>;
    readonly newEvents: readonly WorkflowNewEventInput[];
    readonly outboundCommands: readonly WorkflowOutboundCommand[];
    readonly errorType: string | null;
    readonly errorMessage: string | null;
    readonly errorStacktrace: string | null;
    readonly errorDetails: unknown;
    /** See {@link WorkflowHaltInput.blockedOnCompId}. */
    readonly blockedOnCompId?: string | null;
  }) => Promise<boolean>;
  readonly finalize: (p: {
    readonly status: "completed" | "failed" | "terminated";
    readonly result?: unknown;
    readonly resultDefined?: boolean;
    readonly error?: {
      readonly type: string | null;
      readonly code?: string | null;
      readonly message: string | null;
      readonly details: unknown;
    } | null;
    readonly terminationReason?: WorkflowTerminationReason | null;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly events: Readonly<Record<string, boolean>>;
    readonly patches: Readonly<Record<string, boolean>>;
    readonly newEvents: readonly WorkflowNewEventInput[];
    readonly outboundCommands: readonly WorkflowOutboundCommand[];
  }) => Promise<boolean>;
}

type ExecutionInstanceOutcome =
  | {
      readonly kind: "completed";
      readonly rawResult: unknown;
      readonly decodedResult: unknown;
      readonly eligibleCompensations: readonly SagaEntry[];
    }
  | {
      readonly kind: "failed";
      readonly code: string;
      readonly message: string;
      readonly details: unknown;
    }
  | { readonly kind: "terminated"; readonly reason: WorkflowTerminationReason }
  | {
      readonly kind: "halted";
      readonly errorType: string;
      readonly errorMessage: string;
      /** The compensation block it halted on, if a block's halt halted it. */
      readonly blockedOnCompId: string | null;
    }
  | {
      readonly kind: "yielded";
      readonly reason: "passivated" | "fenced_or_aborted";
      readonly alreadyReleasedLease: boolean;
      readonly wakeAt: Date | null;
    };

interface ExecuteInstanceParams<TRaw> {
  readonly backend: StorageBackend<TRaw>;
  readonly clock: RuntimeClock;
  readonly wfDef: RawRuntimeWorkflowDef;
  readonly definitionLookup: WorkflowDefinitionLookup;
  readonly adapter: ExecutionInstanceAdapter;
  readonly channelHub: ChannelNotificationHub<TRaw>;
  readonly executorId: string;
  readonly fallbackIntervalMs: number;
  readonly defaultEvictAfterSeconds?: number | null;
  readonly logger?: WorkflowLogger;
  readonly abortSignal: AbortSignal;
  readonly sigtermSignal?: AbortSignal;
  readonly compInfo?: unknown;
  readonly inScopeContext?: boolean;
  readonly registerCompSkipAbort?: (
    compId: string,
    ctrl: AbortController,
  ) => () => void;
}

async function executeWorkflowInstance<TRaw>(
  params: ExecuteInstanceParams<TRaw>,
): Promise<ExecutionInstanceOutcome> {
  const {
    backend,
    clock,
    wfDef,
    definitionLookup,
    adapter,
    channelHub,
    executorId,
    fallbackIntervalMs,
    defaultEvictAfterSeconds,
    abortSignal: externalAbortSignal,
    sigtermSignal,
    compInfo,
    registerCompSkipAbort,
  } = params;

  const instanceStopAbort = new AbortController();
  const abortSignal = AbortSignal.any([
    externalAbortSignal,
    instanceStopAbort.signal,
  ]);
  let activeScopeDepth = params.inScopeContext ? 1 : 0;

  /**
   * Cancel a request and report how it settled. A worker holding it applies
   * the cancel itself: wait until it has, asking again on each settlement of
   * the request and at the fallback interval, which also catches a holder
   * that is gone.
   */
  const cancelRequestSettled = async (
    requestName: string,
    requestId: string,
    reason: RequestCancellationReason,
  ): Promise<RequestCancelResult> => {
    const first = await backend.cancelRequest(requestName, requestId, reason);
    if (first.status !== "signalled") return first;

    let wakeSeq = 0;
    let wakeResolve: (() => void) | null = null;
    const unsub = await backend.subscribeRequestSettlement(requestName, (settledId) => {
      if (settledId && settledId !== requestId) return;
      wakeSeq += 1;
      const resolve = wakeResolve;
      wakeResolve = null;
      resolve?.();
    });
    try {
      for (;;) {
        const seenWakeSeq = wakeSeq;
        const outcome = await backend.cancelRequest(requestName, requestId, reason);
        if (outcome.status !== "signalled") return outcome;
        if (wakeSeq !== seenWakeSeq) continue;
        await new Promise<void>((resolve, reject) => {
          const timer: ClockTimerHandle | null = clock.isVirtual
            ? null
            : clock.setTimeout(() => {
                cleanup();
                resolve();
              }, Math.max(20, fallbackIntervalMs));
          const onAbort = () => {
            cleanup();
            reject(new WorkflowYieldSignal("fenced_or_aborted"));
          };
          const cleanup = () => {
            timer?.cancel();
            abortSignal.removeEventListener("abort", onAbort);
            if (wakeResolve === onNotify) wakeResolve = null;
          };
          const onNotify = () => {
            cleanup();
            resolve();
          };
          wakeResolve = onNotify;
          abortSignal.addEventListener("abort", onAbort, { once: true });
          // An abort that came before the listeners were added fires no event.
          if (abortSignal.aborted) onAbort();
        });
      }
    } finally {
      await unsub();
    }
  };

  const isRoot = adapter.instanceKind === "root";
  const isChild = adapter.instanceKind === "child";
  const isComp = adapter.instanceKind === "comp";

  const effectiveEvictAfter =
    wfDef.evictAfterSeconds !== undefined
      ? wfDef.evictAfterSeconds
      : defaultEvictAfterSeconds;

  const indexed = indexHistory(adapter.instanceId, adapter.history);
  let currentSeq = adapter.lastSeq;
  let currentTimestampMs = adapter.startedAt.getTime();
  let isLive = adapter.history.length === 0;

  const scopeRegistry = new ScopeRuntimeRegistry();

  const attributesState: Record<string, unknown> = { ...adapter.attributes };
  const eventsState: Record<string, boolean> = { ...adapter.events };
  for (const evName of indexed.eventsFromEvents) eventsState[evName] = true;
  const patchesState: Record<string, boolean> = { ...adapter.patches };
  for (const [k, v] of indexed.patchesFromEvents.entries()) patchesState[k] = v;

  const patchDecisions = new Map<string, boolean>();
  for (const [k, v] of Object.entries(patchesState)) {
    patchDecisions.set(k, Boolean(v));
  }

  // Saga tracking for LIFO compensation unwind & eager deduplication
  const compensatedKeys = new Set<string>(indexed.compensatedKeys);
  const sagaEntries: SagaEntry[] = [];
  const sagaEntryByKey = new Map<string, SagaEntry>();
  const liveRequestsToCancel = new Map<
    string,
    { readonly reqName: string; readonly requestId: string }
  >();

  const registerSagaEntry = (entry: SagaEntry): void => {
    if (!sagaEntryByKey.has(entry.key)) {
      sagaEntryByKey.set(entry.key, entry);
      sagaEntries.push(entry);
    }
  };

  // Instance-wide replay counters
  const streamWriteCounters = new Map<string, number>();
  const attrWriteCounters = new Map<string, number>();
  const outboundCmdCountersByScope = new Map<string, number>();

  interface PendingEventDraft {
    readonly kind: string;
    readonly slot: string | null;
    readonly payload: unknown;
  }

  const pendingEvents: PendingEventDraft[] = [];
  const pendingOutboundCommands: WorkflowOutboundCommand[] = [];

  const bufferEvent = (
    kind: string,
    slot: string | null,
    payload: unknown,
  ): void => {
    pendingEvents.push({ kind, slot, payload });
  };

  const bufferOutboundCommand = (
    scopePrefix: string,
    cmd: WorkflowOutboundCommand,
  ): void => {
    const nextIndex = (outboundCmdCountersByScope.get(scopePrefix) ?? 0) + 1;
    outboundCmdCountersByScope.set(scopePrefix, nextIndex);
    const persisted = indexed.outboundCmdCountByScope.get(scopePrefix) ?? 0;
    if (nextIndex <= persisted) return;
    isLive = true;
    bufferEvent("outbound_command", scopePrefix, {
      scopePrefix,
      cmdIndex: nextIndex,
      cmdKind: cmd.kind,
    });
    pendingOutboundCommands.push(cmd);
  };

  const drainBufferedToSequenced = (): {
    readonly events: WorkflowNewEventInput[];
    readonly commands: WorkflowOutboundCommand[];
  } => {
    const drafts = pendingEvents.splice(0, pendingEvents.length);
    const commands = pendingOutboundCommands.splice(
      0,
      pendingOutboundCommands.length,
    );
    const events: WorkflowNewEventInput[] = drafts.map((d) => ({
      seq: ++currentSeq,
      kind: d.kind,
      slot: d.slot,
      payload: d.payload,
    }));
    return { events, commands };
  };

  /** Buffer the event recording how a step attempt ended. */
  const bufferStepAttemptEnded = (
    opKey: string,
    origin: { readonly slot: string | null; readonly stepName: string },
    attempt: MutableStepAttempt,
    ending: StepAttemptEnding,
    endedAtMs: number,
  ): void => {
    endStepAttemptRecord(attempt, ending, endedAtMs);
    bufferEvent("step_attempt_ended", origin.slot, {
      opId: opKey,
      stepName: origin.stepName,
      attemptNumber: attempt.attemptNumber,
      endedAtMs,
      ending,
    });
  };

  // A step attempt this instance's history leaves running was interrupted:
  // the engine running it went away without recording an outcome. It counts like any other attempt.
  {
    const endedAtMs = clock.now();
    for (const [opKey, attempts] of indexed.stepAttemptsByOp) {
      const last = attempts[attempts.length - 1];
      if (!last || last.status !== "running") continue;
      bufferStepAttemptEnded(
        opKey,
        indexed.stepAttemptOriginByOp.get(opKey) ?? { slot: null, stepName: "" },
        last,
        { status: "interrupted", interruption: "worker_lost" },
        endedAtMs,
      );
    }
  }

  // Step attempts this run started and has not yet ended.
  const openStepAttempts = new Map<
    string,
    {
      readonly slot: string;
      readonly stepName: string;
      readonly attempt: MutableStepAttempt;
    }
  >();

  // Count of waiting operations (steps, requests, child workflows, timers,
  // channel receives) currently in flight in this execution. When a step
  // finishes with nothing else waiting (`activeWaits === 1`), its settlement
  // stays buffered to commit with the next durable boundary.
  let activeWaits = 0;
  const trackWait = async <T>(fn: () => Promise<T>): Promise<T> => {
    activeWaits += 1;
    try {
      return await fn();
    } finally {
      activeWaits -= 1;
    }
  };

  /** End the open attempt of the step at `opKey`, if it has one. */
  const endOpenStepAttempt = (
    opKey: string,
    ending: StepAttemptEnding,
    endedAtMs = clock.now(),
  ): void => {
    const open = openStepAttempts.get(opKey);
    if (!open) return;
    openStepAttempts.delete(opKey);
    bufferStepAttemptEnded(opKey, open, open.attempt, ending, endedAtMs);
  };

  /** End every open step attempt the same way, as the run stops. */
  const endAllOpenStepAttempts = (ending: StepAttemptEnding): void => {
    const endedAtMs = clock.now();
    for (const opKey of [...openStepAttempts.keys()]) {
      endOpenStepAttempt(opKey, ending, endedAtMs);
    }
  };

  let commitTail: Promise<unknown> = Promise.resolve();
  const withCommitLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = commitTail.then(fn, fn);
    commitTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  // An engine stopping cleanly aborts its runs. Record each step attempt in
  // flight as interrupted by the shutdown, as a queue or request worker does,
  // together with whatever the run had buffered, so the next engine retries
  // it at once instead of ending it as abandoned by a lost worker.
  const recordShutdownOfOpenAttempts = async (): Promise<void> => {
    await withCommitLock(async () => {
      if (
        openStepAttempts.size === 0 &&
        pendingEvents.length === 0 &&
        pendingOutboundCommands.length === 0
      ) {
        return;
      }
      endAllOpenStepAttempts({
        status: "interrupted",
        interruption: "worker_shutdown",
      });
      const { events, commands } = drainBufferedToSequenced();
      await adapter.commitBatch({
        newLastSeq: currentSeq,
        releaseLease: false,
        wakeAt: null,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: events,
        outboundCommands: commands,
      });
    });
  };

  const flushBatch = async (options?: {
    releaseLease?: boolean;
    wakeAt?: Date | null;
    onlyIfDirty?: boolean;
  }): Promise<void> => {
    if (
      options?.onlyIfDirty &&
      pendingEvents.length === 0 &&
      pendingOutboundCommands.length === 0
    ) {
      return;
    }
    await withCommitLock(async () => {
      if (abortSignal.aborted) {
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
      const { events, commands } = drainBufferedToSequenced();
      if (options?.onlyIfDirty && events.length === 0 && commands.length === 0) {
        return;
      }
      const ok = await adapter.commitBatch({
        newLastSeq: currentSeq,
        releaseLease: Boolean(options?.releaseLease),
        wakeAt: options?.wakeAt ?? null,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: events,
        outboundCommands: commands,
      });
      if (!ok) {
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
    });
  };

  const checkDeadlineOrAbort = async (
    localAbort?: AbortSignal,
    allowSigterm = true,
  ): Promise<void> => {
    if (abortSignal.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    if (localAbort?.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    if (allowSigterm && sigtermSignal?.aborted) {
      throw new WorkflowSigtermSignal();
    }
    if (adapter.deadlineAt && clock.now() >= adapter.deadlineAt.getTime()) {
      // Requests are owned by the root workflow, so a child past its deadline
      // cancels its own; a deadline runs no compensation.
      await cancelAllLiveRequestsForWorkflowEnd();
      await withCommitLock(async () => {
        endAllOpenStepAttempts({
          status: "cancelled",
          cancelReason: "workflow_ended",
        });
        const { events, commands } = drainBufferedToSequenced();
        await adapter.finalize({
          status: "terminated",
          terminationReason: "deadline_exceeded",
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: events,
          outboundCommands: commands,
        });
      });
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
  };

  const maybePassivateForWait = async (
    targetWakeMs: number,
    localAbort?: AbortSignal,
  ): Promise<void> => {
    const remainingMs = targetWakeMs - clock.now();
    if (remainingMs <= 0) return;

    if (
      activeScopeDepth === 0 &&
      effectiveEvictAfter !== undefined &&
      effectiveEvictAfter !== null &&
      remainingMs > effectiveEvictAfter * 1000
    ) {
      const wakeAt = new Date(targetWakeMs);
      if (isRoot) {
        await flushBatch({ releaseLease: true, wakeAt });
        throw new WorkflowYieldSignal("passivated", {
          alreadyReleasedLease: true,
          wakeAt,
        });
      }
      await flushBatch({ onlyIfDirty: true });
      throw new WorkflowYieldSignal("passivated", {
        alreadyReleasedLease: false,
        wakeAt,
      });
    }

    while (clock.now() < targetWakeMs) {
      await checkDeadlineOrAbort(localAbort);
      const now = clock.now();
      const deadlineRemaining = adapter.deadlineAt
        ? Math.max(0, adapter.deadlineAt.getTime() - now)
        : Number.POSITIVE_INFINITY;
      const heartbeatMs = clock.isVirtual
        ? Number.POSITIVE_INFINITY
        : Math.max(250, fallbackIntervalMs);
      const chunkMs = Math.min(
        targetWakeMs - now,
        deadlineRemaining,
        heartbeatMs,
      );
      if (chunkMs <= 0) {
        await checkDeadlineOrAbort(localAbort);
        break;
      }
      const combined = localAbort
        ? AbortSignal.any([abortSignal, localAbort])
        : abortSignal;
      await sleepAbortable(chunkMs, clock, combined, sigtermSignal);
      if (clock.now() < targetWakeMs) {
        await flushBatch({ wakeAt: null });
      }
    }
    await checkDeadlineOrAbort(localAbort);
  };

  // ===========================================================================
  // STEP & REQUEST COMPENSATION RUNNERS (EAGER + LIFO UNWIND)
  // ===========================================================================

  const runStepCompensation = async (
    entry: Extract<SagaEntry, { kind: "step" }>,
  ): Promise<void> => {
    if (compensatedKeys.has(entry.key)) return;
    const compDef = entry.stepDef.compensation;
    if (!compDef) return;

    const compId = deriveDeterministicCompId(
      adapter.rootWorkflowId,
      entry.ownerInstanceId,
      entry.opKey,
    );

    const serializedAttempts: SerializedStepAttempt[] = entry.attempts.map(
      (a) => ({ ...a }),
    );

    const infoForStorage =
      entry.status === "completed"
        ? {
            status: "completed" as const,
            result: entry.result,
            attempts: serializedAttempts,
          }
        : {
            status: "cancelled" as const,
            reason: entry.cancelReason ?? ("workflow_ended" as const),
            attempts: serializedAttempts,
          };

    await flushBatch({ onlyIfDirty: true });

    const compSnap = await backend.upsertStepCompensation({
      rootDefinitionName: adapter.rootDefinitionName,
      rootWorkflowId: adapter.rootWorkflowId,
      rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
      compId,
      stepName: entry.stepDef.name,
      args: entry.rawArgs,
      info: infoForStorage,
    });

    if (!compSnap) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }

    if (compSnap.status === "completed" || compSnap.status === "skipped") {
      compensatedKeys.add(entry.key);
      bufferEvent("compensation_settled", entry.stepSlot, {
        targetKey: entry.key,
        compId,
        status: compSnap.status,
      });
      await flushBatch({ wakeAt: null });
      return;
    }

    // Reconstruct immutable attempts & decoded forward result from persisted `compSnap.info`
    const storedInfo = (compSnap.info ?? infoForStorage) as {
      readonly status: "completed" | "cancelled";
      readonly result?: unknown;
      readonly reason?: StepCancellationReason;
      readonly attempts?: readonly SerializedStepAttempt[];
    };
    const publicAttempts = toPublicAttempts(
      storedInfo.attempts ?? serializedAttempts,
    );
    const attemptsNs = createStepAttemptsReadNamespace(publicAttempts);

    let liveCompInfo: unknown;
    if (storedInfo.status === "completed") {
      const decodedFwdResult = await validateStandardSchema(
        entry.stepDef.result,
        storedInfo.result,
        `${entry.stepDef.name}.result`,
      );
      liveCompInfo = {
        status: "completed" as const,
        result: decodedFwdResult,
        attempts: attemptsNs,
      };
    } else {
      liveCompInfo = {
        status: "cancelled" as const,
        reason: storedInfo.reason ?? "workflow_ended",
        attempts: attemptsNs,
      };
    }

    const compSkipAbort = new AbortController();
    const unregSkip = registerCompSkipAbort
      ? registerCompSkipAbort(compId, compSkipAbort)
      : () => undefined;

    const compAdapter: ExecutionInstanceAdapter = {
      instanceKind: "comp",
      instanceId: compSnap.id,
      rootDefinitionName: adapter.rootDefinitionName,
      rootWorkflowId: adapter.rootWorkflowId,
      rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
      definitionName: entry.stepDef.name,
      idempotencyKey: null,
      sigtermRequested: false,
      seed: null,
      args: compSnap.args,
      attributes: compSnap.attributes,
      events: compSnap.events,
      patches: compSnap.patches,
      startedAt: compSnap.startedAt,
      scheduledAt: null,
      deadlineAt: null,
      history: compSnap.history,
      lastSeq: compSnap.lastSeq,
      commitBatch: (p) =>
        backend.commitStepCompensationBatch({
          rootDefinitionName: adapter.rootDefinitionName,
          rootWorkflowId: adapter.rootWorkflowId,
          rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
          compId: compSnap.id,
          newLastSeq: p.newLastSeq,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          newEvents: p.newEvents,
          outboundCommands: p.outboundCommands,
        }),
      tryPopChannel: (p) =>
        backend.tryPopChannelAndCommitBatch({
          target: {
            kind: "comp",
            rootDefinitionName: adapter.rootDefinitionName,
            rootWorkflowId: adapter.rootWorkflowId,
            rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
            compId: compSnap.id,
          },
          channels: p.channels,
          currentSeq: p.currentSeq,
          leaseOwner: executorId,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          precedingEvents: p.precedingEvents,
          outboundCommands: p.outboundCommands,
          buildConsumedEvent: p.buildConsumedEvent,
          buildEmptyEvent: p.buildEmptyEvent,
          parkIfEmpty: p.parkIfEmpty,
        }),
      halt: (p) =>
        backend.haltStepCompensation({
          rootDefinitionName: adapter.rootDefinitionName,
          rootWorkflowId: adapter.rootWorkflowId,
          rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
          compId: compSnap.id,
          lastSeq: p.lastSeq,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          newEvents: p.newEvents,
          outboundCommands: p.outboundCommands,
          errorType: p.errorType,
          errorMessage: p.errorMessage,
          errorStacktrace: p.errorStacktrace,
          errorDetails: p.errorDetails,
        }),
      finalize: (p) =>
        backend.finalizeStepCompensation({
          rootDefinitionName: adapter.rootDefinitionName,
          rootWorkflowId: adapter.rootWorkflowId,
          rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
          compId: compSnap.id,
          result: p.result,
          resultDefined: p.resultDefined,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          newEvents: p.newEvents,
          outboundCommands: p.outboundCommands,
        }),
    };

    const syntheticCompWfDef: RawRuntimeWorkflowDef = {
      name: entry.stepDef.name,
      args: entry.stepDef.args,
      metadata: entry.stepDef.args, // unused for comp
      result: compDef.result,
      channels: compDef.channels,
      streams: compDef.streams,
      events: compDef.events,
      attributes: compDef.attributes,
      steps: compDef.steps,
      requests: compDef.requests,
      queues: compDef.queues,
      topics: compDef.topics,
      schedules: compDef.schedules,
      childWorkflows: compDef.childWorkflows,
      externalWorkflows: compDef.externalWorkflows,
      evictAfterSeconds: wfDef.evictAfterSeconds,
      execute: compDef.undo,
    };

    try {
      const compOutcome = await executeWorkflowInstance({
        backend,
        clock,
        wfDef: syntheticCompWfDef,
        definitionLookup,
        adapter: compAdapter,
        channelHub,
        executorId,
        fallbackIntervalMs,
        defaultEvictAfterSeconds,
        logger: params.logger,
        abortSignal: AbortSignal.any([abortSignal, compSkipAbort.signal]),
        sigtermSignal: undefined, // Compensations are NOT interrupted by sigterm!
        compInfo: liveCompInfo,
        registerCompSkipAbort,
      });

      if (compSkipAbort.signal.aborted && !abortSignal.aborted) {
        // Operator skipped this compensation block while it was running!
        compensatedKeys.add(entry.key);
        bufferEvent("compensation_settled", entry.stepSlot, {
          targetKey: entry.key,
          compId,
          status: "skipped",
        });
        await flushBatch({ wakeAt: null });
        return;
      }

      if (compOutcome.kind === "yielded") {
        throw new WorkflowYieldSignal(compOutcome.reason, {
          alreadyReleasedLease: compOutcome.alreadyReleasedLease,
          wakeAt: compOutcome.wakeAt,
        });
      }

      if (compOutcome.kind === "halted") {
        throw new StepCompensationHaltedError(
          compId,
          entry.stepDef.name,
          compOutcome.errorType,
          compOutcome.errorMessage,
        );
      }

      compensatedKeys.add(entry.key);
      bufferEvent("compensation_settled", entry.stepSlot, {
        targetKey: entry.key,
        compId,
        status: "completed",
      });
      await flushBatch({ wakeAt: null });
    } finally {
      unregSkip();
    }
  };

  const runRequestCompensation = async (
    entry: Extract<SagaEntry, { kind: "request" }>,
  ): Promise<void> => {
    if (compensatedKeys.has(entry.key)) return;
    if (!entry.reqDef.compensation) return;

    const compId = deriveDeterministicRequestCompId(entry.requestId);
    const forwardInfo =
      entry.status === "completed"
        ? {
            status: "completed" as const,
            response: entry.response,
            responseDefined: Boolean(entry.responseDefined),
          }
        : {
            status: "cancelled" as const,
            reason: entry.cancelReason ?? ("workflow_ended" as const),
          };

    await flushBatch({ onlyIfDirty: true });

    const initial = await backend.upsertRequestCompensation({
      requestName: entry.reqDef.name,
      compId,
      requestId: entry.requestId,
      workflowId: adapter.rootWorkflowId,
      workflowDefinitionName: adapter.rootDefinitionName,
      payload: entry.payload,
      forwardInfo,
    });

    if (initial.status === "completed" || initial.status === "skipped") {
      compensatedKeys.add(entry.key);
      bufferEvent("compensation_settled", entry.reqSlot, {
        targetKey: entry.key,
        compId: initial.id,
        status: initial.status,
      });
      await flushBatch({ wakeAt: null });
      return;
    }

    const waitStartedAtMs = clock.now();
    let wakeResolve: (() => void) | null = null;
    // Counts settlement notifications, so one arriving between a read and
    // the wait that follows it is not lost.
    let wakeSeq = 0;
    const triggerWake = () => {
      wakeSeq += 1;
      if (wakeResolve) {
        const r = wakeResolve;
        wakeResolve = null;
        r();
      }
    };

    const unsub = await backend.subscribeRequestCompSettlement(
      entry.reqDef.name,
      (settledCompId) => {
        if (!settledCompId || settledCompId === initial.id) {
          triggerWake();
        }
      },
    );

    try {
      for (;;) {
        if (abortSignal.aborted) {
          throw new WorkflowYieldSignal("fenced_or_aborted");
        }
        const seenWakeSeq = wakeSeq;
        const state = await backend.fetchRequestCompState(
          entry.reqDef.name,
          initial.id,
        );
        if (state && (state.status === "completed" || state.status === "skipped")) {
          compensatedKeys.add(entry.key);
          bufferEvent("compensation_settled", entry.reqSlot, {
            targetKey: entry.key,
            compId: initial.id,
            status: state.status,
          });
          await flushBatch({ wakeAt: null });
          return;
        }

        if (
          effectiveEvictAfter !== undefined &&
          effectiveEvictAfter !== null &&
          clock.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
        ) {
          if (isRoot) {
            await flushBatch({
              releaseLease: true,
              wakeAt: FAR_FUTURE_WAKE_AT,
            });
            throw new WorkflowYieldSignal("passivated", {
              alreadyReleasedLease: true,
              wakeAt: FAR_FUTURE_WAKE_AT,
            });
          }
          await flushBatch({ onlyIfDirty: true });
          throw new WorkflowYieldSignal("passivated", {
            alreadyReleasedLease: false,
            wakeAt: FAR_FUTURE_WAKE_AT,
          });
        }

        if (wakeSeq !== seenWakeSeq) continue;
        await new Promise<void>((resolve, reject) => {
          const timer: ClockTimerHandle | null = clock.isVirtual
            ? null
            : clock.setTimeout(() => {
                cleanup();
                resolve();
              }, Math.max(20, fallbackIntervalMs));
          const onAbort = () => {
            cleanup();
            reject(new WorkflowYieldSignal("fenced_or_aborted"));
          };
          const cleanup = () => {
            timer?.cancel();
            abortSignal.removeEventListener("abort", onAbort);
            if (wakeResolve === onNotify) wakeResolve = null;
          };
          const onNotify = () => {
            cleanup();
            resolve();
          };
          wakeResolve = onNotify;
          abortSignal.addEventListener("abort", onAbort, { once: true });
          // An abort that came before the listeners were added fires no event.
          if (abortSignal.aborted) onAbort();
        });
      }
    } finally {
      await unsub();
    }
  };

  const cancelAllLiveRequestsForWorkflowEnd = async (): Promise<void> => {
    for (const [reqId, info] of [...liveRequestsToCancel.entries()]) {
      liveRequestsToCancel.delete(reqId);
      const cancelRes = await cancelRequestSettled(
        info.reqName,
        info.requestId,
        "workflow_ended",
      );
      const saga = sagaEntryByKey.get(reqId);
      if (saga && saga.kind === "request") {
        if (cancelRes.status === "already_resolved") {
          saga.status = "completed";
          saga.response = cancelRes.response;
          saga.responseDefined = cancelRes.responseDefined;
        } else if (
          (cancelRes.status === "cancelled" ||
            cancelRes.status === "already_cancelled") &&
          cancelRes.attemptCount >= 1
        ) {
          saga.status = "cancelled";
          saga.cancelReason = "workflow_ended";
        } else {
          // 0 attempts started -> not eligible!
          compensatedKeys.add(reqId);
        }
      }
    }
  };

  const unwindSagaLifo = async (): Promise<void> => {
    await cancelAllLiveRequestsForWorkflowEnd();
    const flat = flattenSagaEntries(sagaEntries);
    for (let i = flat.length - 1; i >= 0; i--) {
      const entry = flat[i]!;
      if (compensatedKeys.has(entry.key)) continue;

      if (entry.kind === "step") {
        await runStepCompensation(entry);
      } else if (entry.kind === "request") {
        if (entry.status === "in_flight") {
          const cancelRes = await cancelRequestSettled(
            entry.reqDef.name,
            entry.requestId,
            "workflow_ended",
          );
          if (cancelRes.status === "already_resolved") {
            entry.status = "completed";
            entry.response = cancelRes.response;
            entry.responseDefined = cancelRes.responseDefined;
          } else if (
            (cancelRes.status === "cancelled" ||
              cancelRes.status === "already_cancelled") &&
            cancelRes.attemptCount >= 1
          ) {
            entry.status = "cancelled";
            entry.cancelReason = "workflow_ended";
          } else {
            compensatedKeys.add(entry.key);
            continue;
          }
        }
        await runRequestCompensation(entry);
      }
    }
  };

  // ===========================================================================
  // IMMEDIATE SIGTERM UNWIND (e.g. `sigterm()` received while passivated/halted)
  // ===========================================================================
  if (adapter.sigtermRequested || sigtermSignal?.aborted) {
    // Reconstruct every eligible compensation from persisted history!
    const reconstructed = deserializeSagaRefs(
      indexed.historySagaRefs,
      definitionLookup,
    );
    for (const e of reconstructed) {
      registerSagaEntry(e);
    }
    // Also cancel any non-compensable live requests recorded in history!
    for (const [opKey, disp] of indexed.requestDispatchedByOp.entries()) {
      if (!indexed.requestSettledByOp.has(opKey)) {
        liveRequestsToCancel.set(disp.requestId, {
          reqName: disp.reqName,
          requestId: disp.requestId,
        });
      }
    }
    try {
      await unwindSagaLifo();
      const termReason: WorkflowTerminationReason = isChild
        ? "terminated_by_parent"
        : "terminated_by_signal";
      await withCommitLock(async () => {
        const { events, commands } = drainBufferedToSequenced();
        await adapter.finalize({
          status: "terminated",
          terminationReason: termReason,
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: events,
          outboundCommands: commands,
        });
      });
      return { kind: "terminated", reason: termReason };
    } catch (unwindErr) {
      if (unwindErr instanceof WorkflowYieldSignal) {
        if (
          unwindErr.reason === "passivated" &&
          !unwindErr.alreadyReleasedLease &&
          isRoot
        ) {
          await flushBatch({
            releaseLease: true,
            wakeAt: unwindErr.wakeAt ?? FAR_FUTURE_WAKE_AT,
          }).catch(() => undefined);
        }
        return {
          kind: "yielded",
          reason: unwindErr.reason,
          alreadyReleasedLease: unwindErr.alreadyReleasedLease,
          wakeAt: unwindErr.wakeAt,
        };
      }
      const fault = storableFault(unwindErr);
      const blockedOnCompId = blockingCompId(unwindErr);
      await withCommitLock(async () => {
        const { events, commands } = drainBufferedToSequenced();
        await adapter.halt({
          lastSeq: currentSeq,
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: events,
          outboundCommands: commands,
          errorType: fault.name,
          errorMessage: fault.message,
          errorStacktrace: fault.stack ?? null,
          errorDetails: undefined,
          blockedOnCompId,
        });
      });
      return {
        kind: "halted",
        errorType: fault.name,
        errorMessage: fault.message,
        blockedOnCompId,
      };
    }
  }

  // Wait until `scheduledAt` if delayed (e.g. attached child with `delay`)
  if (adapter.scheduledAt && clock.now() < adapter.scheduledAt.getTime()) {
    try {
      await maybePassivateForWait(adapter.scheduledAt.getTime());
    } catch (err) {
      if (err instanceof WorkflowSigtermSignal) {
        const termReason: WorkflowTerminationReason = isChild
          ? "terminated_by_parent"
          : "terminated_by_signal";
        await withCommitLock(async () => {
          const { events, commands } = drainBufferedToSequenced();
          await adapter.finalize({
            status: "terminated",
            terminationReason: termReason,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });
        return { kind: "terminated", reason: termReason };
      }
      if (err instanceof WorkflowYieldSignal) {
        if (adapter.deadlineAt && clock.now() >= adapter.deadlineAt.getTime()) {
          return { kind: "terminated", reason: "deadline_exceeded" };
        }
        return {
          kind: "yielded",
          reason: err.reason,
          alreadyReleasedLease: err.alreadyReleasedLease,
          wakeAt: err.wakeAt,
        };
      }
      throw err;
    }
  }

  // Decode args upfront
  let decodedArgs: unknown;
  try {
    decodedArgs = await validateStandardSchema(
      wfDef.args,
      adapter.args,
      `${wfDef.name}.args`,
    );
  } catch (err) {
    const e = storableFault(err);
    await withCommitLock(async () => {
      await adapter.halt({
        lastSeq: currentSeq,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: [],
        outboundCommands: [],
        errorType: e.name,
        errorMessage: e.message,
        errorStacktrace: e.stack ?? null,
        errorDetails: undefined,
      });
    });
    return {
      kind: "halted",
      errorType: e.name,
      errorMessage: e.message,
      blockedOnCompId: null,
    };
  }

  // Replay-aware logger
  const baseLogger = params.logger ?? console;
  const replayLogger: WorkflowLogger = {
    debug(message, data) {
      if (isLive) baseLogger.debug(message, data);
    },
    info(message, data) {
      if (isLive) baseLogger.info(message, data);
    },
    warn(message, data) {
      if (isLive) baseLogger.warn(message, data);
    },
    error(message, data) {
      if (isLive) baseLogger.error(message, data);
    },
  };

  // Error factories
  const errorFactories: Record<string, (...args: unknown[]) => ExplicitError> =
    {};
  const declaredErrorDefs = wfDef.errors ?? {};
  for (const [code, errDef] of Object.entries(declaredErrorDefs)) {
    if (errDef === true) {
      errorFactories[code] = (message: unknown) =>
        new ExplicitError(code, String(message ?? ""), undefined);
    } else if (isStandardSchema(errDef)) {
      errorFactories[code] = (message: unknown, details: unknown) => {
        const validated = validateStandardSchemaSync(
          errDef,
          details,
          `${wfDef.name}.errors.${code}`,
        );
        return new ExplicitError(code, String(message ?? ""), validated);
      };
    }
  }

  const rngAccessors = buildRngAccessors(
    wfDef.rng,
    adapter.seed ?? adapter.instanceId,
  );

  // Streams
  const streamsAccessors: Record<string, { write(data: unknown): number }> = {};
  if (wfDef.streams) {
    for (const [stName, stSchema] of Object.entries(wfDef.streams)) {
      streamsAccessors[stName] = {
        write(data: unknown): number {
          const offset = streamWriteCounters.get(stName) ?? 0;
          streamWriteCounters.set(stName, offset + 1);
          const persistedCount = indexed.streamCountByName.get(stName) ?? 0;
          if (offset < persistedCount) return offset;
          if (isStandardSchema(stSchema)) {
            validateStandardSchemaSync(
              stSchema,
              data,
              `${wfDef.name}.streams.${stName}`,
            );
          }
          isLive = true;
          bufferEvent("stream_written", stName, {
            offset,
            data: data === undefined ? null : data,
            isUndefined: data === undefined,
          });
          return offset;
        },
      };
    }
  }

  // Events
  const eventsAccessors: Record<string, { set(): void }> = {};
  if (wfDef.events) {
    for (const evName of Object.keys(wfDef.events)) {
      eventsAccessors[evName] = {
        set(): void {
          if (eventsState[evName] === true) return;
          isLive = true;
          eventsState[evName] = true;
          bufferEvent("event_set", evName, { set: true });
        },
      };
    }
  }

  // Attributes
  const attributesAccessors: Record<string, { set(value: unknown): void }> = {};
  if (wfDef.attributes) {
    for (const [attrName, attrSchema] of Object.entries(wfDef.attributes)) {
      attributesAccessors[attrName] = {
        set(value: unknown): void {
          const nextVersion = (attrWriteCounters.get(attrName) ?? 0) + 1;
          attrWriteCounters.set(attrName, nextVersion);
          const persistedCount = indexed.attrCountByName.get(attrName) ?? 0;
          if (nextVersion <= persistedCount) return;
          if (isStandardSchema(attrSchema)) {
            validateStandardSchemaSync(
              attrSchema,
              value,
              `${wfDef.name}.attributes.${attrName}`,
            );
          }
          isLive = true;
          const entry = {
            version: nextVersion,
            value: value === undefined ? null : value,
            isUndefined: value === undefined,
          };
          attributesState[attrName] = entry;
          bufferEvent("attribute_set", attrName, entry);
        },
      };
    }
  }

  // Wait helper for channel arrival, timer expiry, or abort/sigterm
  /**
   * Wait for a notification for this instance, or until `waitUntilMs`.
   * `seenNotifications` is the hub's count read before the caller last
   * looked for a message: a notification since then returns at once.
   */
  const waitForChannelOrTimeout = async (
    waitUntilMs: number | null,
    seenNotifications: number,
    localAbort?: AbortSignal,
  ): Promise<void> => {
    const combinedSignal = localAbort
      ? AbortSignal.any([abortSignal, localAbort])
      : abortSignal;
    if (combinedSignal.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    if (sigtermSignal?.aborted) {
      throw new WorkflowSigtermSignal();
    }

    const now = clock.now();
    const deadlineMs = adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const pollStopMs = clock.isVirtual
      ? Number.POSITIVE_INFINITY
      : now + Math.max(20, fallbackIntervalMs);
    const stopMs = Math.min(
      waitUntilMs ?? Number.POSITIVE_INFINITY,
      deadlineMs,
      pollStopMs,
    );
    const delayMs =
      stopMs === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(0, stopMs - now);
    if (delayMs === 0) return;
    if (channelHub.seq(adapter.instanceId) !== seenNotifications) return;

    await new Promise<void>((resolve, reject) => {
      let unsubHub: (() => void) | null = null;
      let done = false;

      const finish = (err?: unknown) => {
        if (done) return;
        done = true;
        timer?.cancel();
        combinedSignal.removeEventListener("abort", onAbort);
        sigtermSignal?.removeEventListener("abort", onSigterm);
        if (unsubHub) {
          unsubHub();
          unsubHub = null;
        }
        if (err !== undefined) reject(err);
        else resolve();
      };

      const onAbort = () =>
        finish(new WorkflowYieldSignal("fenced_or_aborted"));
      const onSigterm = () => finish(new WorkflowSigtermSignal());
      const timer: ClockTimerHandle | null =
        delayMs === Number.POSITIVE_INFINITY
          ? null
          : clock.setTimeout(() => finish(), delayMs);
      combinedSignal.addEventListener("abort", onAbort, { once: true });
      sigtermSignal?.addEventListener("abort", onSigterm, { once: true });
      unsubHub = channelHub.listen(adapter.instanceId, () => finish());
      // An abort that came before the listeners were added fires no event.
      if (combinedSignal.aborted) onAbort();
      else if (sigtermSignal?.aborted) onSigterm();
    });
  };

  // ===========================================================================
  // SCOPED CONTEXT FACTORY
  // ===========================================================================

  const buildScopedContext = (
    scopePrefix: string,
    scopePath: readonly string[],
    scopeAbortSignal?: AbortSignal,
  ): Record<string, unknown> => {
    let localOpCounter = 0;
    const nextOpKey = (): string => `${scopePrefix}${++localOpCounter}`;
    const maxLocalOp = indexed.maxLocalOpByPrefix.get(scopePrefix) ?? 0;

    // Non-enumerable `ctx.patches`
    const patchesAccessor: Record<string, boolean> = {};
    if (wfDef.patches) {
      for (const patchName of Object.keys(wfDef.patches)) {
        Object.defineProperty(patchesAccessor, patchName, {
          enumerable: false,
          configurable: false,
          get(): boolean {
            if (patchDecisions.has(patchName)) {
              return patchDecisions.get(patchName)!;
            }
            if (localOpCounter < maxLocalOp) {
              patchDecisions.set(patchName, false);
              return false;
            }
            isLive = true;
            const enabled = Boolean(wfDef.patches?.[patchName]);
            patchDecisions.set(patchName, enabled);
            patchesState[patchName] = enabled;
            bufferEvent("patch_recorded", patchName, { enabled });
            return enabled;
          },
        });
      }
    }

    // Durable timers
    const executeDurableTimer = (
      targetMsComputed: () => number,
      cancelSignal?: AbortSignal,
    ): Promise<void> =>
      trackWait(async () => {
        if (cancelSignal?.aborted) {
          throw new TicksCancelledError();
        }
        const opKey = nextOpKey();
        const alreadyFired = indexed.timerFiredByOp.get(opKey);
        if (alreadyFired) {
          if (alreadyFired.atMs > currentTimestampMs) {
            currentTimestampMs = alreadyFired.atMs;
          }
          if (localOpCounter >= maxLocalOp) isLive = true;
          return;
        }

        isLive = true;
        await checkDeadlineOrAbort(scopeAbortSignal);

        let targetMs: number;
        const scheduled = indexed.timerScheduledByOp.get(opKey);
        if (scheduled) {
          targetMs = scheduled.targetMs;
          await flushBatch({ onlyIfDirty: true });
        } else {
          targetMs = targetMsComputed();
          bufferEvent("timer_scheduled", null, { opId: opKey, targetMs });
          await flushBatch({ wakeAt: null });
        }

        const waitAbort =
          cancelSignal && scopeAbortSignal
            ? AbortSignal.any([scopeAbortSignal, cancelSignal])
            : (cancelSignal ?? scopeAbortSignal);
        try {
          await maybePassivateForWait(targetMs, waitAbort);
        } catch (waitErr) {
          if (cancelSignal?.aborted) {
            throw new TicksCancelledError();
          }
          throw waitErr;
        }
        if (cancelSignal?.aborted) {
          throw new TicksCancelledError();
        }

        const firedAtMs = Math.max(clock.now(), targetMs);
        if (firedAtMs > currentTimestampMs) currentTimestampMs = firedAtMs;
        bufferEvent("timer_fired", null, { opId: opKey, atMs: firedAtMs });
        await flushBatch({ wakeAt: null });
      });

    // Standalone channel receive & receiveNowait
    const executeStandaloneChannelReceive = (
      desc: ChannelReceiveCallDescriptor,
    ): Promise<unknown> =>
      trackWait(async () => {
      const opKey = nextOpKey();
      const alreadyRecv = indexed.channelRecvByOp.get(opKey);
      if (alreadyRecv) {
        if (alreadyRecv.atMs > currentTimestampMs) {
          currentTimestampMs = alreadyRecv.atMs;
        }
        if (localOpCounter >= maxLocalOp) isLive = true;
        if (!alreadyRecv.found) return desc.defaultValue;
        const rawMsg = alreadyRecv.payloadIsUndefined
          ? undefined
          : alreadyRecv.payload;
        return isStandardSchema(desc.schema)
          ? validateStandardSchema(
              desc.schema,
              rawMsg,
              `${wfDef.name}.channels.${desc.channelName}`,
            )
          : rawMsg;
      }

      isLive = true;
      await checkDeadlineOrAbort(scopeAbortSignal);

      let deadlineMs: number | null = null;
      const existingWait = indexed.channelWaitStartedByOp.get(opKey);
      if (existingWait) {
        deadlineMs = existingWait.deadlineMs;
      } else if (desc.hasDeadline && desc.deadline !== undefined) {
        deadlineMs = resolveTimeBoundaryMs(
          desc.deadline,
          Math.max(currentTimestampMs, clock.now()),
        );
      }

      const waitStartedAtMs = clock.now();
      let persistedWaitMarker = Boolean(existingWait);
      await channelHub.watch(adapter.instanceId);

      for (;;) {
        await checkDeadlineOrAbort(scopeAbortSignal);

        const seenNotifications = channelHub.seq(adapter.instanceId);
        const popResult = await withCommitLock(async () => {
          if (abortSignal.aborted || scopeAbortSignal?.aborted) {
            throw new WorkflowYieldSignal("fenced_or_aborted");
          }
          const { events, commands } = drainBufferedToSequenced();
          const res = await adapter.tryPopChannel({
            channels: [desc.channelName],
            currentSeq,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            precedingEvents: events,
            outboundCommands: commands,
            buildConsumedEvent: (msg) => ({
              seq: msg.seq,
              kind: "channel_received",
              slot: msg.channel,
              payload: {
                opId: opKey,
                channel: msg.channel,
                found: true,
                payload: msg.payloadIsUndefined ? null : msg.payload,
                payloadIsUndefined: msg.payloadIsUndefined,
                atMs: msg.atMs,
              },
            }),
          });
          if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
          currentSeq = res.newLastSeq;
          return res;
        });

        if (popResult.found) {
          if (popResult.atMs > currentTimestampMs) {
            currentTimestampMs = popResult.atMs;
          }
          const rawMsg = popResult.payloadIsUndefined
            ? undefined
            : popResult.payload;
          return isStandardSchema(desc.schema)
            ? validateStandardSchema(
                desc.schema,
                rawMsg,
                `${wfDef.name}.channels.${desc.channelName}`,
              )
            : rawMsg;
        }

        if (deadlineMs !== null && clock.now() >= deadlineMs) {
          const atMs = Math.max(clock.now(), deadlineMs);
          if (atMs > currentTimestampMs) currentTimestampMs = atMs;
          bufferEvent("channel_received", desc.channelName, {
            opId: opKey,
            channel: desc.channelName,
            found: false,
            timedOut: true,
            atMs,
          });
          await flushBatch({ wakeAt: null });
          return desc.defaultValue;
        }

        if (!persistedWaitMarker) {
          persistedWaitMarker = true;
          bufferEvent("channel_wait_started", desc.channelName, {
            opId: opKey,
            channel: desc.channelName,
            deadlineMs,
          });
          await flushBatch({ wakeAt: null });
        }

        if (
          effectiveEvictAfter !== undefined &&
          effectiveEvictAfter !== null &&
          clock.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
        ) {
          const parkWakeAt =
            deadlineMs !== null ? new Date(deadlineMs) : FAR_FUTURE_WAKE_AT;
          const parkRes = await withCommitLock(async () => {
            if (abortSignal.aborted || scopeAbortSignal?.aborted) {
              throw new WorkflowYieldSignal("fenced_or_aborted");
            }
            const { events, commands } = drainBufferedToSequenced();
            const res = await adapter.tryPopChannel({
              channels: [desc.channelName],
              currentSeq,
              attributes: attributesState,
              events: eventsState,
              patches: patchesState,
              precedingEvents: events,
              outboundCommands: commands,
              parkIfEmpty: { wakeAt: parkWakeAt },
              buildConsumedEvent: (msg) => ({
                seq: msg.seq,
                kind: "channel_received",
                slot: msg.channel,
                payload: {
                  opId: opKey,
                  channel: msg.channel,
                  found: true,
                  payload: msg.payloadIsUndefined ? null : msg.payload,
                  payloadIsUndefined: msg.payloadIsUndefined,
                  atMs: msg.atMs,
                },
              }),
            });
            if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
            currentSeq = res.newLastSeq;
            return res;
          });

          if (parkRes.found) {
            if (parkRes.atMs > currentTimestampMs) {
              currentTimestampMs = parkRes.atMs;
            }
            const rawMsg = parkRes.payloadIsUndefined
              ? undefined
              : parkRes.payload;
            return isStandardSchema(desc.schema)
              ? validateStandardSchema(
                  desc.schema,
                  rawMsg,
                  `${wfDef.name}.channels.${desc.channelName}`,
                )
              : rawMsg;
          }

          if (parkRes.parked) {
            throw new WorkflowYieldSignal("passivated", {
              alreadyReleasedLease: true,
              wakeAt: parkWakeAt,
            });
          }
        }

        const nextWaitCap =
          effectiveEvictAfter !== undefined && effectiveEvictAfter !== null
            ? Math.min(
                deadlineMs ?? Number.POSITIVE_INFINITY,
                waitStartedAtMs + effectiveEvictAfter * 1000,
              )
            : deadlineMs;
        await waitForChannelOrTimeout(
          nextWaitCap === Number.POSITIVE_INFINITY ? null : nextWaitCap,
          seenNotifications,
          scopeAbortSignal,
        );
      }
    });

    const executeChannelReceiveNowait = async (
      channelName: string,
      schema: StandardSchemaV1,
      defaultValue: unknown,
    ): Promise<unknown> => {
      const opKey = nextOpKey();
      const alreadyRecv = indexed.channelRecvByOp.get(opKey);
      if (alreadyRecv) {
        if (alreadyRecv.atMs > currentTimestampMs) {
          currentTimestampMs = alreadyRecv.atMs;
        }
        if (localOpCounter >= maxLocalOp) isLive = true;
        if (!alreadyRecv.found) return defaultValue;
        const rawMsg = alreadyRecv.payloadIsUndefined
          ? undefined
          : alreadyRecv.payload;
        return isStandardSchema(schema)
          ? validateStandardSchema(
              schema,
              rawMsg,
              `${wfDef.name}.channels.${channelName}`,
            )
          : rawMsg;
      }

      isLive = true;
      await checkDeadlineOrAbort(scopeAbortSignal);

      const popRes = await withCommitLock(async () => {
        if (abortSignal.aborted || scopeAbortSignal?.aborted) {
          throw new WorkflowYieldSignal("fenced_or_aborted");
        }
        const { events, commands } = drainBufferedToSequenced();
        const res = await adapter.tryPopChannel({
          channels: [channelName],
          currentSeq,
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          precedingEvents: events,
          outboundCommands: commands,
          buildConsumedEvent: (msg) => ({
            seq: msg.seq,
            kind: "channel_received",
            slot: msg.channel,
            payload: {
              opId: opKey,
              channel: msg.channel,
              found: true,
              payload: msg.payloadIsUndefined ? null : msg.payload,
              payloadIsUndefined: msg.payloadIsUndefined,
              atMs: msg.atMs,
            },
          }),
          buildEmptyEvent: (atMs, nextSeq) => ({
            seq: nextSeq,
            kind: "channel_received",
            slot: channelName,
            payload: {
              opId: opKey,
              channel: channelName,
              found: false,
              atMs,
            },
          }),
        });
        if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
        currentSeq = res.newLastSeq;
        return res;
      });

      if (popRes.atMs > currentTimestampMs) currentTimestampMs = popRes.atMs;
      if (!popRes.found) return defaultValue;
      const rawMsg = popRes.payloadIsUndefined ? undefined : popRes.payload;
      return isStandardSchema(schema)
        ? validateStandardSchema(
            schema,
            rawMsg,
            `${wfDef.name}.channels.${channelName}`,
          )
        : rawMsg;
    };

    // Build `ctx.channels`
    const channelsAccessors: Record<string, unknown> = {};
    if (wfDef.channels) {
      for (const [chName, chSchema] of Object.entries(wfDef.channels)) {
        const handleDesc: ChannelHandleDescriptor = {
          channelName: chName,
          schema: chSchema,
        };
        const receiveFn = (...args: unknown[]) => {
          const hasDeadline = args.length >= 1 && args[0] !== undefined;
          const desc: ChannelReceiveCallDescriptor = {
            channelName: chName,
            schema: chSchema,
            hasDeadline,
            deadline: hasDeadline ? (args[0] as TimeBoundary) : undefined,
            defaultValue: args.length >= 2 ? args[1] : undefined,
          };
          let standalonePromise: Promise<unknown> | null = null;
          return {
            [CHANNEL_RECEIVE_CALL_SYMBOL]: desc,
            then(
              onfulfilled?: ((v: unknown) => unknown) | null,
              onrejected?: ((r: unknown) => unknown) | null,
            ) {
              if (!standalonePromise) {
                standalonePromise = executeStandaloneChannelReceive(desc);
              }
              return standalonePromise.then(onfulfilled, onrejected);
            },
          };
        };

        channelsAccessors[chName] = {
          [CHANNEL_HANDLE_SYMBOL]: handleDesc,
          receive: receiveFn,
          receiveNowait(defaultValue?: unknown) {
            return executeChannelReceiveNowait(chName, chSchema, defaultValue);
          },
          async *[Symbol.asyncIterator]() {
            for (;;) {
              yield await (receiveFn() as PromiseLike<unknown>);
            }
          },
        };
      }
    }

    const wrapEntry = (
      control: InternalEntryControl,
      extraProps?: Record<string, unknown>,
    ): unknown => ({
      ...extraProps,
      [INTERNAL_ENTRY_SYMBOL]: control,
      then(
        onfulfilled?: ((val: unknown) => unknown) | null,
        onrejected?: ((reason: unknown) => unknown) | null,
      ) {
        control.markConsumed();
        return control.start().then(onfulfilled, onrejected);
      },
    });

    // =========================================================================
    // `ctx.steps` ACCESSORS (with write-ahead attempts + eager/LIFO compensation)
    // =========================================================================
    const stepsAccessors: Record<
      string,
      (
        args: unknown,
        callOpts?: StepCallOptions | StepTimeoutCallOptions,
      ) => unknown
    > = {};

    if (wfDef.steps) {
      for (const [slot, stepDef] of Object.entries(wfDef.steps)) {
        stepsAccessors[slot] = (
          rawStepArgs: unknown,
          callOpts?: StepCallOptions | StepTimeoutCallOptions,
        ) => {
          const opKey = nextOpKey();
          const hasTimeout = Boolean(
            callOpts && "timeout" in callOpts && callOpts.timeout !== undefined,
          );
          const sagaKey = `${adapter.instanceId}:${opKey}`;
          const isCompensable = stepDef.compensation !== undefined;

          const entryAbort = new AbortController();
          let consumed = false;
          let cancelledByScope = false;
          let settled = false;
          let settledValue: unknown = undefined;
          let hasSettledError = false;
          let settledError: unknown = undefined;
          const settledListeners = new Set<() => void>();
          let execPromise: Promise<unknown> | null = null;

          // Track persisted attempts for this step invocation
          const attemptsList: MutableStepAttempt[] = [
            ...(indexed.stepAttemptsByOp.get(opKey) ?? []).map((a) => ({
              ...a,
            })),
          ];

          let stepSagaEntry: Extract<SagaEntry, { kind: "step" }> | null = null;
          const ensureStepSagaRegistered = (): Extract<
            SagaEntry,
            { kind: "step" }
          > | null => {
            if (!isCompensable) return null;
            if (!stepSagaEntry) {
              stepSagaEntry = {
                kind: "step",
                key: sagaKey,
                ownerInstanceId: adapter.instanceId,
                opKey,
                stepSlot: slot,
                stepDef,
                rawArgs: rawStepArgs,
                status: "cancelled",
                cancelReason: "workflow_ended",
                attempts: attemptsList,
              };
              registerSagaEntry(stepSagaEntry);
            }
            return stepSagaEntry;
          };

          const notifySettled = () => {
            for (const fn of settledListeners) fn();
            settledListeners.clear();
          };

          const triggerEagerStepComp = async (
            reason: StepCancellationReason,
          ): Promise<void> => {
            if (!isCompensable || attemptsList.length === 0) return;
            const saga = ensureStepSagaRegistered();
            if (!saga) return;
            saga.status = "cancelled";
            saga.cancelReason = reason;
            await runStepCompensation(saga);
          };

          const runStepBody = (): Promise<unknown> =>
            trackWait(async () => {
            const histSettled = indexed.stepSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > currentTimestampMs) {
                currentTimestampMs = histSettled.atMs;
              }
              if (localOpCounter >= maxLocalOp) isLive = true;

              if (histSettled.outcome === "timeout") {
                // If previous run crashed mid-eager-compensation, finish it now!
                if (
                  isCompensable &&
                  attemptsList.length > 0 &&
                  !compensatedKeys.has(sagaKey)
                ) {
                  await triggerEagerStepComp(
                    (histSettled.reason as StepCancellationReason | undefined) ??
                      "timeout",
                  );
                }
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "cancelled") {
                if (
                  isCompensable &&
                  attemptsList.length > 0 &&
                  !compensatedKeys.has(sagaKey)
                ) {
                  await triggerEagerStepComp(
                    (histSettled.reason as StepCancellationReason | undefined) ??
                      "scope_exit",
                  );
                }
                return { ok: false as const, status: "cancelled" as const };
              }

              // Re-register completed compensable step on replay so LIFO unwind includes it!
              if (isCompensable && attemptsList.length > 0) {
                const saga = ensureStepSagaRegistered();
                if (saga) {
                  saga.status = "completed";
                  saga.result = histSettled.result;
                }
              }

              const decodedRes = await validateStandardSchema(
                stepDef.result,
                histSettled.result,
                `${stepDef.name}.result`,
              );
              return hasTimeout
                ? { ok: true as const, result: decodedRes }
                : decodedRes;
            }

            isLive = true;
            await checkDeadlineOrAbort(scopeAbortSignal);

            const decodedStepArgs = await validateStandardSchema(
              stepDef.args,
              rawStepArgs,
              `${stepDef.name}.args`,
            );

            const existingDispatch = indexed.stepDispatchedByOp.get(opKey);
            const dispatchAnchorMs =
              existingDispatch?.dispatchedAtMs ?? clock.now();
            if (!existingDispatch) {
              // Buffered without flushing: commits together with attempt 1's
              // write-ahead `step_attempt_started` (or immediate `step_settled`).
              bufferEvent("step_dispatched", slot, {
                opId: opKey,
                stepName: stepDef.name,
                args: rawStepArgs,
                hasTimeout,
                dispatchedAtMs: dispatchAnchorMs,
              });
            }

            // If previous run already recorded >=1 attempts before crashing, ensure saga registered!
            if (attemptsList.length > 0) {
              ensureStepSagaRegistered();
            }

            const retryPolicy: Required<
              Pick<
                RetryPolicyOptions,
                "intervalSeconds" | "backoffRate" | "maxIntervalSeconds"
              >
            > & { timeoutSeconds?: number } = {
              intervalSeconds:
                callOpts?.retry?.intervalSeconds ??
                stepDef.retryPolicy?.intervalSeconds ??
                1,
              backoffRate:
                callOpts?.retry?.backoffRate ??
                stepDef.retryPolicy?.backoffRate ??
                2,
              maxIntervalSeconds:
                callOpts?.retry?.maxIntervalSeconds ??
                stepDef.retryPolicy?.maxIntervalSeconds ??
                300,
              timeoutSeconds:
                callOpts?.retry?.timeoutSeconds ??
                stepDef.retryPolicy?.timeoutSeconds,
            };

            const boundary = parseStepBoundary(
              hasTimeout
                ? (callOpts as StepTimeoutCallOptions).timeout
                : undefined,
              dispatchAnchorMs,
            );

            let attemptNumber = indexed.stepAttemptCountByOp.get(opKey) ?? 0;

            for (;;) {
              if (cancelledByScope || entryAbort.signal.aborted) {
                return { ok: false as const, status: "cancelled" as const };
              }
              await checkDeadlineOrAbort(scopeAbortSignal);

              if (
                boundary.wallDeadlineMs !== undefined &&
                clock.now() >= boundary.wallDeadlineMs
              ) {
                const atMs = clock.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "timeout",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
                await triggerEagerStepComp("timeout");
                return { ok: false as const, status: "timeout" as const };
              }

              if (
                boundary.maxAttempts !== undefined &&
                attemptNumber >= boundary.maxAttempts
              ) {
                const atMs = clock.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "attempts_exhausted",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
                await triggerEagerStepComp("attempts_exhausted");
                return { ok: false as const, status: "timeout" as const };
              }

              attemptNumber += 1;
              const attemptStartedAtMs = clock.now();
              const currentAttemptObj = runningStepAttempt(
                attemptNumber,
                attemptStartedAtMs,
              );
              attemptsList.push(currentAttemptObj);

              // Write-ahead attempt start BEFORE invoking `stepDef.execute`!
              bufferEvent("step_attempt_started", slot, {
                opId: opKey,
                stepName: stepDef.name,
                attemptNumber,
                startedAtMs: attemptStartedAtMs,
                compensable: isCompensable,
                args: attemptNumber === 1 ? rawStepArgs : undefined,
              });
              openStepAttempts.set(opKey, {
                slot,
                stepName: stepDef.name,
                attempt: currentAttemptObj,
              });
              await flushBatch({ wakeAt: null });

              // Now durably eligible for compensation!
              ensureStepSagaRegistered();

              if (cancelledByScope || entryAbort.signal.aborted) {
                endOpenStepAttempt(opKey, {
                  status: "cancelled",
                  cancelReason: "scope_exit",
                });
                return { ok: false as const, status: "cancelled" as const };
              }

              const attemptAbort = new AbortController();
              const timers: ClockTimerHandle[] = [];
              let abortedByWallDeadline = false;
              let abortedByAttemptTimeout = false;
              let abortedBySigterm = false;
              // Set when the run stops mid-attempt (engine stopping, worker
              // lost): the attempt stays open for the run to end as it stops.
              let attemptInterrupted = false;

              const onAbortForward = () => attemptAbort.abort();
              const onSigtermForward = () => {
                abortedBySigterm = true;
                attemptAbort.abort();
              };
              abortSignal.addEventListener("abort", onAbortForward, {
                once: true,
              });
              entryAbort.signal.addEventListener("abort", onAbortForward, {
                once: true,
              });
              scopeAbortSignal?.addEventListener("abort", onAbortForward, {
                once: true,
              });
              sigtermSignal?.addEventListener("abort", onSigtermForward, {
                once: true,
              });
              // An abort that came before the listeners were added fires no event.
              if (
                abortSignal.aborted ||
                entryAbort.signal.aborted ||
                scopeAbortSignal?.aborted
              ) {
                onAbortForward();
              } else if (sigtermSignal?.aborted) {
                onSigtermForward();
              }

              if (boundary.wallDeadlineMs !== undefined) {
                const rem = Math.max(0, boundary.wallDeadlineMs - clock.now());
                timers.push(
                  clock.setTimeout(() => {
                    abortedByWallDeadline = true;
                    attemptAbort.abort();
                  }, rem),
                );
              }

              if (
                retryPolicy.timeoutSeconds !== undefined &&
                retryPolicy.timeoutSeconds > 0
              ) {
                timers.push(
                  clock.setTimeout(() => {
                    abortedByAttemptTimeout = true;
                    attemptAbort.abort();
                  }, retryPolicy.timeoutSeconds * 1000),
                );
              }

              if (adapter.deadlineAt) {
                const wfRem = Math.max(
                  0,
                  adapter.deadlineAt.getTime() - clock.now(),
                );
                timers.push(
                  clock.setTimeout(() => {
                    attemptAbort.abort();
                  }, wfRem),
                );
              }

              try {
                const stepExecPromise = stepDef.execute({
                  args: decodedStepArgs,
                  signal: attemptAbort.signal,
                });

                const rawResult = await new Promise<unknown>(
                  (resolve, reject) => {
                    const onStepAbort = () => {
                      if (cancelledByScope || entryAbort.signal.aborted) {
                        reject(new Error("__scope_cancelled__"));
                      } else if (abortedBySigterm || sigtermSignal?.aborted) {
                        reject(new WorkflowSigtermSignal());
                      } else if (
                        abortSignal.aborted ||
                        scopeAbortSignal?.aborted
                      ) {
                        reject(new WorkflowYieldSignal("fenced_or_aborted"));
                      } else if (abortedByWallDeadline) {
                        reject(new Error("Step wall-clock timeout exceeded"));
                      } else if (abortedByAttemptTimeout) {
                        reject(new Error("Step per-attempt timeout exceeded"));
                      } else {
                        reject(new Error("Workflow deadline exceeded"));
                      }
                    };
                    // Settling an already settled promise does nothing, so the
                    // step is observed even when the abort wins: a step that
                    // rejects afterwards is no unhandled rejection.
                    if (attemptAbort.signal.aborted) {
                      onStepAbort();
                    } else {
                      attemptAbort.signal.addEventListener("abort", onStepAbort, {
                        once: true,
                      });
                    }
                    stepExecPromise.then(
                      (val) => {
                        attemptAbort.signal.removeEventListener(
                          "abort",
                          onStepAbort,
                        );
                        resolve(val);
                      },
                      (err) => {
                        attemptAbort.signal.removeEventListener(
                          "abort",
                          onStepAbort,
                        );
                        reject(err);
                      },
                    );
                  },
                );

                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }

                await checkDeadlineOrAbort(scopeAbortSignal);

                if (
                  abortedByWallDeadline ||
                  (boundary.wallDeadlineMs !== undefined &&
                    clock.now() >= boundary.wallDeadlineMs)
                ) {
                  const atMs = clock.now();
                  if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                  // The attempt returned, after the step's deadline.
                  endOpenStepAttempt(opKey, { status: "succeeded" }, atMs);
                  bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs,
                  });
                  await flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("timeout");
                  return { ok: false as const, status: "timeout" as const };
                }

                const decodedResult = await validateStandardSchema(
                  stepDef.result,
                  rawResult,
                  `${stepDef.name}.result`,
                );
                const atMs = clock.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;

                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }

                endOpenStepAttempt(opKey, { status: "succeeded" }, atMs);
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "completed",
                  result: rawResult,
                  atMs,
                });
                // If another wait is still running concurrently in this
                // execution, persist this result now so it is not lost while
                // the sibling runs; otherwise piggyback onto the next commit
                // boundary (next step's write-ahead, suspension, or finalize).
                if (activeWaits > 1) {
                  await flushBatch({ wakeAt: null });
                }

                if (stepSagaEntry) {
                  stepSagaEntry.status = "completed";
                  stepSagaEntry.result = rawResult;
                }

                return hasTimeout
                  ? { ok: true as const, result: decodedResult }
                  : decodedResult;
              } catch (stepErr) {
                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }
                if (stepErr instanceof WorkflowSigtermSignal) {
                  // The workflow is ending; its compensations see this.
                  endOpenStepAttempt(opKey, {
                    status: "cancelled",
                    cancelReason: "workflow_ended",
                  });
                  attemptInterrupted = true;
                  throw stepErr;
                }
                if (stepErr instanceof WorkflowYieldSignal) {
                  attemptInterrupted = true;
                  throw stepErr;
                }
                await checkDeadlineOrAbort(scopeAbortSignal);

                const failedAtMs = clock.now();
                const asAttemptErr = stepErr as Partial<AttemptError> & {
                  readonly name?: string;
                  readonly message?: string;
                };
                const errType = storableText(
                  asAttemptErr.name === "AttemptError"
                    ? (asAttemptErr.type ?? "AttemptError")
                    : (asAttemptErr.name ?? "Error"),
                );
                const errMsg = storableText(
                  typeof asAttemptErr.message === "string"
                    ? asAttemptErr.message
                    : String(stepErr),
                );
                const errDetails = storableDetails(
                  asAttemptErr.name === "AttemptError"
                    ? asAttemptErr.details
                    : undefined,
                );

                endOpenStepAttempt(
                  opKey,
                  {
                    status: "failed",
                    error: { type: errType, message: errMsg, details: errDetails },
                  },
                  failedAtMs,
                );

                if (abortedByWallDeadline) {
                  if (failedAtMs > currentTimestampMs) {
                    currentTimestampMs = failedAtMs;
                  }
                  bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs: failedAtMs,
                  });
                  await flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("timeout");
                  return { ok: false as const, status: "timeout" as const };
                }

                if (
                  boundary.maxAttempts !== undefined &&
                  attemptNumber >= boundary.maxAttempts
                ) {
                  if (failedAtMs > currentTimestampMs) {
                    currentTimestampMs = failedAtMs;
                  }
                  bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "attempts_exhausted",
                    atMs: failedAtMs,
                  });
                  await flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("attempts_exhausted");
                  return { ok: false as const, status: "timeout" as const };
                }

                await flushBatch({ wakeAt: null });

                const rawBackoffSecs = Math.min(
                  retryPolicy.maxIntervalSeconds,
                  retryPolicy.intervalSeconds *
                    Math.pow(retryPolicy.backoffRate, attemptNumber - 1),
                );
                const nextRetryMs =
                  clock.now() + Math.max(0, rawBackoffSecs) * 1000;

                if (
                  boundary.wallDeadlineMs !== undefined &&
                  nextRetryMs >= boundary.wallDeadlineMs
                ) {
                  try {
                    await maybePassivateForWait(
                      boundary.wallDeadlineMs,
                      entryAbort.signal,
                    );
                  } catch (waitErr) {
                    if (cancelledByScope || entryAbort.signal.aborted) {
                      return { ok: false as const, status: "cancelled" as const };
                    }
                    throw waitErr;
                  }
                  const timeoutAtMs = clock.now();
                  if (timeoutAtMs > currentTimestampMs) {
                    currentTimestampMs = timeoutAtMs;
                  }
                  bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs: timeoutAtMs,
                  });
                  await flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("timeout");
                  return { ok: false as const, status: "timeout" as const };
                }

                try {
                  await maybePassivateForWait(nextRetryMs, entryAbort.signal);
                } catch (waitErr) {
                  if (cancelledByScope || entryAbort.signal.aborted) {
                    return { ok: false as const, status: "cancelled" as const };
                  }
                  throw waitErr;
                }
              } finally {
                // Left open only when its scope cancelled the step mid-attempt.
                if (!attemptInterrupted) {
                  endOpenStepAttempt(opKey, {
                    status: "cancelled",
                    cancelReason: "scope_exit",
                  });
                }
                for (const t of timers) t.cancel();
                abortSignal.removeEventListener("abort", onAbortForward);
                entryAbort.signal.removeEventListener("abort", onAbortForward);
                scopeAbortSignal?.removeEventListener("abort", onAbortForward);
                sigtermSignal?.removeEventListener("abort", onSigtermForward);
              }
            }
          });

          const control: InternalEntryControl = {
            opKey,
            entryKind: "step",
            start() {
              if (!execPromise) {
                execPromise = runStepBody().then(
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
              if (cancelledByScope) return;
              cancelledByScope = true;
              entryAbort.abort();
              if (execPromise) {
                await execPromise.catch(() => undefined);
              }
              if (!indexed.stepSettledByOp.has(opKey)) {
                const atMs = clock.now();
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "cancelled",
                  reason: "scope_exit",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
              }
              // Eager step compensation on scope_exit if >= 1 attempt started!
              await triggerEagerStepComp("scope_exit");
            },
            makeScopeHandle() {
              return wrapEntry(control);
            },
          };

          return wrapEntry(control);
        };
      }
    }

    // =========================================================================
    // `ctx.requests` ACCESSORS (forward dispatch, timeout, scope-exit & comp)
    // =========================================================================
    const requestsAccessors: Record<
      string,
      (payload: unknown, callOpts?: RequestCallOptions) => unknown
    > = {};

    if (wfDef.requests) {
      for (const [reqSlot, reqDef] of Object.entries(wfDef.requests)) {
        requestsAccessors[reqSlot] = (
          rawPayload: unknown,
          callOpts?: RequestCallOptions,
        ) => {
          const opKey = nextOpKey();
          const requestId = deriveDeterministicRequestId(
            adapter.rootWorkflowId,
            adapter.instanceId,
            opKey,
          );
          const priority = callOpts?.priority ?? 0;
          const hasTimeout = Boolean(
            callOpts && "timeout" in callOpts && callOpts.timeout !== undefined,
          );
          const isCompensable = reqDef.compensation !== undefined;

          const entryAbort = new AbortController();
          let consumed = false;
          let cancelledByScope = false;
          let settled = false;
          let settledValue: unknown = undefined;
          let hasSettledError = false;
          let settledError: unknown = undefined;
          const settledListeners = new Set<() => void>();
          let execPromise: Promise<unknown> | null = null;

          let reqSagaEntry: Extract<SagaEntry, { kind: "request" }> | null =
            null;
          const ensureReqSagaRegistered = (
            payloadVal: unknown,
          ): Extract<SagaEntry, { kind: "request" }> | null => {
            if (!isCompensable) return null;
            if (!reqSagaEntry) {
              reqSagaEntry = {
                kind: "request",
                key: requestId,
                requestId,
                opKey,
                reqSlot,
                reqDef,
                payload: payloadVal,
                status: "in_flight",
              };
              registerSagaEntry(reqSagaEntry);
            }
            return reqSagaEntry;
          };

          const notifySettled = () => {
            for (const fn of settledListeners) fn();
            settledListeners.clear();
          };

          const runRequestBody = (): Promise<unknown> =>
            trackWait(async () => {
            const histSettled = indexed.requestSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > currentTimestampMs) {
                currentTimestampMs = histSettled.atMs;
              }
              if (localOpCounter >= maxLocalOp) isLive = true;

              if (histSettled.outcome === "resolved") {
                if (isCompensable) {
                  const saga = ensureReqSagaRegistered(rawPayload);
                  if (saga) {
                    saga.status = "completed";
                    saga.response = histSettled.response;
                    saga.responseDefined = histSettled.responseDefined;
                  }
                }
                const decodedResp =
                  histSettled.responseDefined || histSettled.response !== undefined
                    ? await validateStandardSchema(
                        reqDef.response,
                        histSettled.response,
                        `${reqDef.name}.response`,
                      )
                    : histSettled.response;
                return hasTimeout
                  ? { ok: true as const, result: decodedResp }
                  : decodedResp;
              }

              // Timeout or cancelled on replay: finish any pending eager compensation
              if (isCompensable && !compensatedKeys.has(requestId)) {
                const state = await backend.fetchRequestState(
                  reqDef.name,
                  requestId,
                );
                if (state && state.attemptCount >= 1) {
                  const saga = ensureReqSagaRegistered(rawPayload);
                  if (saga) {
                    saga.status = "cancelled";
                    saga.cancelReason =
                      (histSettled.reason as
                        | RequestCancellationReason
                        | undefined) ?? "timeout";
                    await runRequestCompensation(saga);
                  }
                }
              }
              return { ok: false as const, status: "timeout" as const };
            }

            isLive = true;
            await checkDeadlineOrAbort(scopeAbortSignal);

            await validateStandardSchema(
              reqDef.payload,
              rawPayload,
              `${reqDef.name}.payload`,
            );

            const existingDispatch = indexed.requestDispatchedByOp.get(opKey);
            const dispatchAnchorMs =
              existingDispatch?.dispatchedAtMs ?? clock.now();
            const deadlineMs = existingDispatch
              ? existingDispatch.deadlineMs
              : hasTimeout
                ? resolveTimeBoundaryMs(
                    (callOpts as { readonly timeout: TimeBoundary }).timeout,
                    dispatchAnchorMs,
                  )
                : null;

            if (!existingDispatch) {
              bufferEvent("request_dispatched", reqSlot, {
                opId: opKey,
                requestId,
                reqName: reqDef.name,
                payload: rawPayload,
                compensable: isCompensable,
                hasTimeout,
                dispatchedAtMs: dispatchAnchorMs,
                deadlineMs,
              });
              await flushBatch({ wakeAt: null });
            } else {
              await flushBatch({ onlyIfDirty: true });
            }

            ensureReqSagaRegistered(rawPayload);
            liveRequestsToCancel.set(requestId, {
              reqName: reqDef.name,
              requestId,
            });

            let state = await backend.upsertRequest({
              requestName: reqDef.name,
              requestId,
              workflowId: adapter.rootWorkflowId,
              workflowDefinitionName: adapter.rootDefinitionName,
              priority,
              payload: rawPayload,
              deadlineAt: deadlineMs !== null ? new Date(deadlineMs) : null,
            });

            const settleResolved = async (
              rawResp: unknown,
              respDefined: boolean,
            ) => {
              liveRequestsToCancel.delete(requestId);
              const decodedResp = await validateStandardSchema(
                reqDef.response,
                rawResp,
                `${reqDef.name}.response`,
              );
              const atMs = clock.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              if (reqSagaEntry) {
                reqSagaEntry.status = "completed";
                reqSagaEntry.response = rawResp;
                reqSagaEntry.responseDefined = respDefined;
              }
              bufferEvent("request_settled", reqSlot, {
                opId: opKey,
                requestId,
                outcome: "resolved",
                response: rawResp,
                responseDefined: respDefined,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return hasTimeout
                ? { ok: true as const, result: decodedResp }
                : decodedResp;
            };

            if (state.status === "resolved") {
              return settleResolved(state.response, state.responseDefined);
            }

            const waitStartedAtMs = clock.now();
            let wakeResolve: (() => void) | null = null;
            // Counts settlement notifications, so one arriving between a
            // read and the wait that follows it is not lost.
            let wakeSeq = 0;
            const triggerWake = () => {
              wakeSeq += 1;
              if (wakeResolve) {
                const r = wakeResolve;
                wakeResolve = null;
                r();
              }
            };

            const unsub = await backend.subscribeRequestSettlement(
              reqDef.name,
              (settledId) => {
                if (!settledId || settledId === requestId) triggerWake();
              },
            );

            try {
              for (;;) {
                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }
                await checkDeadlineOrAbort(scopeAbortSignal);

                const seenWakeSeq = wakeSeq;
                const latest = await backend.fetchRequestState(
                  reqDef.name,
                  requestId,
                );
                if (latest) state = latest;

                if (state.status === "resolved") {
                  return settleResolved(state.response, state.responseDefined);
                }

                if (
                  state.status === "cancelled" ||
                  (deadlineMs !== null && clock.now() >= deadlineMs)
                ) {
                  const cancelRes = await cancelRequestSettled(
                    reqDef.name,
                    requestId,
                    "timeout",
                  );
                  liveRequestsToCancel.delete(requestId);

                  if (cancelRes.status === "already_resolved") {
                    return settleResolved(
                      cancelRes.response,
                      cancelRes.responseDefined,
                    );
                  }

                  const atMs = Math.max(clock.now(), deadlineMs ?? clock.now());
                  if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                  bufferEvent("request_settled", reqSlot, {
                    opId: opKey,
                    requestId,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs,
                  });
                  await flushBatch({ wakeAt: null });

                  if (
                    isCompensable &&
                    (cancelRes.status === "cancelled" ||
                      cancelRes.status === "already_cancelled") &&
                    cancelRes.attemptCount >= 1
                  ) {
                    const saga = ensureReqSagaRegistered(rawPayload);
                    if (saga) {
                      saga.status = "cancelled";
                      saga.cancelReason = "timeout";
                      await runRequestCompensation(saga);
                    }
                  } else if (isCompensable) {
                    compensatedKeys.add(requestId);
                  }

                  return { ok: false as const, status: "timeout" as const };
                }

                if (
                  activeScopeDepth === 0 &&
                  effectiveEvictAfter !== undefined &&
                  effectiveEvictAfter !== null &&
                  clock.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
                ) {
                  const parkWakeAt =
                    deadlineMs !== null
                      ? new Date(deadlineMs)
                      : FAR_FUTURE_WAKE_AT;
                  if (isRoot) {
                    await flushBatch({
                      releaseLease: true,
                      wakeAt: parkWakeAt,
                    });
                    throw new WorkflowYieldSignal("passivated", {
                      alreadyReleasedLease: true,
                      wakeAt: parkWakeAt,
                    });
                  }
                  await flushBatch({ onlyIfDirty: true });
                  throw new WorkflowYieldSignal("passivated", {
                    alreadyReleasedLease: false,
                    wakeAt: parkWakeAt,
                  });
                }

                const now = clock.now();
                const pollStopMs = clock.isVirtual
                  ? Number.POSITIVE_INFINITY
                  : now + Math.max(20, fallbackIntervalMs);
                const stopMs = Math.min(
                  deadlineMs ?? Number.POSITIVE_INFINITY,
                  adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY,
                  pollStopMs,
                );
                const waitMs =
                  stopMs === Number.POSITIVE_INFINITY
                    ? Number.POSITIVE_INFINITY
                    : Math.max(0, stopMs - now);

                if (wakeSeq !== seenWakeSeq) continue;
                await new Promise<void>((resolve, reject) => {
                  const combined = scopeAbortSignal
                    ? AbortSignal.any([
                        abortSignal,
                        scopeAbortSignal,
                        entryAbort.signal,
                      ])
                    : AbortSignal.any([abortSignal, entryAbort.signal]);

                  const cleanup = () => {
                    timer?.cancel();
                    combined.removeEventListener("abort", onAbort);
                    sigtermSignal?.removeEventListener("abort", onSigterm);
                    if (wakeResolve === onNotify) wakeResolve = null;
                  };
                  const onNotify = () => {
                    cleanup();
                    resolve();
                  };
                  const onAbort = () => {
                    cleanup();
                    if (cancelledByScope || entryAbort.signal.aborted) {
                      resolve();
                    } else {
                      reject(new WorkflowYieldSignal("fenced_or_aborted"));
                    }
                  };
                  const onSigterm = () => {
                    cleanup();
                    reject(new WorkflowSigtermSignal());
                  };
                  const timer: ClockTimerHandle | null =
                    waitMs === Number.POSITIVE_INFINITY
                      ? null
                      : clock.setTimeout(() => {
                          cleanup();
                          resolve();
                        }, waitMs);

                  wakeResolve = onNotify;
                  combined.addEventListener("abort", onAbort, { once: true });
                  sigtermSignal?.addEventListener("abort", onSigterm, {
                    once: true,
                  });
                  // An abort that came before the listeners were added fires no event.
                  if (combined.aborted) onAbort();
                  else if (sigtermSignal?.aborted) onSigterm();
                });
              }
            } finally {
              await unsub();
            }
          });

          const control: InternalEntryControl = {
            opKey,
            entryKind: "request",
            start() {
              if (!execPromise) {
                execPromise = runRequestBody().then(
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
              if (cancelledByScope) return;
              cancelledByScope = true;
              entryAbort.abort();
              if (execPromise) {
                await execPromise.catch(() => undefined);
              }
              liveRequestsToCancel.delete(requestId);
              const cancelRes = await cancelRequestSettled(
                reqDef.name,
                requestId,
                "scope_exit",
              );

              if (!indexed.requestSettledByOp.has(opKey)) {
                const atMs = clock.now();
                bufferEvent("request_settled", reqSlot, {
                  opId: opKey,
                  requestId,
                  outcome: "cancelled",
                  reason: "scope_exit",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
              }

              if (isCompensable && !compensatedKeys.has(requestId)) {
                const saga = ensureReqSagaRegistered(rawPayload);
                if (saga) {
                  if (cancelRes.status === "already_resolved") {
                    saga.status = "completed";
                    saga.response = cancelRes.response;
                    saga.responseDefined = cancelRes.responseDefined;
                    await runRequestCompensation(saga);
                  } else if (
                    (cancelRes.status === "cancelled" ||
                      cancelRes.status === "already_cancelled") &&
                    cancelRes.attemptCount >= 1
                  ) {
                    saga.status = "cancelled";
                    saga.cancelReason = "scope_exit";
                    await runRequestCompensation(saga);
                  } else {
                    compensatedKeys.add(requestId);
                  }
                }
              }
            },
            makeScopeHandle() {
              return wrapEntry(control);
            },
          };

          return wrapEntry(control);
        };
      }
    }

    // =========================================================================
    // `ctx.childWorkflows` ACCESSORS (attached children + saga propagation)
    // =========================================================================
    const childWorkflowsAccessors: Record<
      string,
      (args: unknown, callOpts?: Record<string, unknown>) => unknown
    > = {};

    if (wfDef.childWorkflows) {
      for (const [childSlot, childDef] of Object.entries(
        wfDef.childWorkflows,
      )) {
        childWorkflowsAccessors[childSlot] = (
          rawChildArgs: unknown,
          callOpts?: Record<string, unknown>,
        ) => {
          const opKey = nextOpKey();
          const childId = deriveDeterministicChildId(adapter.instanceId, opKey);
          const hasDeadline = Boolean(
            callOpts && callOpts.deadline !== undefined,
          );

          // Child termination on scope exit uses `childSigtermAbort` so child
          // unwinds its own eligible compensations cleanly before terminating!
          const childSigtermAbort = new AbortController();
          let consumed = false;
          let cancelledByScope = false;
          let settled = false;
          let settledValue: unknown = undefined;
          let hasSettledError = false;
          let settledError: unknown = undefined;
          const settledListeners = new Set<() => void>();
          let execPromise: Promise<unknown> | null = null;

          const notifySettled = () => {
            for (const fn of settledListeners) fn();
            settledListeners.clear();
          };

          const decodeChildFailedError = async (
            rawErr:
              | {
                  readonly type?: string | null;
                  readonly code?: string | null;
                  readonly message?: string | null;
                  readonly details?: unknown;
                }
              | null
              | undefined,
          ) => {
            const code = rawErr?.code ?? rawErr?.type ?? "UnknownError";
            const errDef = childDef.errors?.[code];
            const decodedDetails =
              errDef && isStandardSchema(errDef)
                ? await validateStandardSchema(
                    errDef,
                    rawErr?.details,
                    `${childDef.name}.errors.${code}`,
                  )
                : rawErr?.details;
            return {
              type: "ExplicitError" as const,
              code,
              message: rawErr?.message ?? "",
              details: decodedDetails,
            };
          };

          const runChildBody = (): Promise<unknown> =>
            trackWait(async () => {
            const histSettled = indexed.childSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > currentTimestampMs) {
                currentTimestampMs = histSettled.atMs;
              }
              if (localOpCounter >= maxLocalOp) isLive = true;
              if (histSettled.outcome === "timeout") {
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "terminated") {
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "failed") {
                const decodedErr = await decodeChildFailedError(
                  histSettled.error,
                );
                return {
                  ok: false as const,
                  status: "failed" as const,
                  error: decodedErr,
                };
              }
              // Re-attach completed child's compensable saga entries onto parent!
              if (
                histSettled.childSagaRefs &&
                histSettled.childSagaRefs.length > 0
              ) {
                const childEntries = deserializeSagaRefs(
                  histSettled.childSagaRefs,
                  definitionLookup,
                );
                if (childEntries.length > 0) {
                  registerSagaEntry({
                    kind: "child_saga",
                    key: `child:${childId}`,
                    entries: childEntries,
                  });
                }
              }
              const decodedRes = await validateStandardSchema(
                childDef.result,
                histSettled.result,
                `${childDef.name}.result`,
              );
              return { ok: true as const, result: decodedRes };
            }

            isLive = true;
            await checkDeadlineOrAbort(scopeAbortSignal);

            const decodedChildArgs = await validateStandardSchema(
              childDef.args,
              rawChildArgs,
              `${childDef.name}.args`,
            );
            const rawChildMeta = callOpts ? callOpts.metadata : undefined;
            const decodedChildMeta = await validateStandardSchema(
              childDef.metadata,
              rawChildMeta,
              `${childDef.name}.metadata`,
            );

            const existingDispatch = indexed.childDispatchedByOp.get(opKey);
            const dispatchAnchorMs =
              existingDispatch?.dispatchedAtMs ?? clock.now();
            const scheduledMs = resolveTimeBoundaryMs(
              callOpts?.delay as TimeBoundary | undefined,
              dispatchAnchorMs,
            );
            const eligibilityAnchor = scheduledMs ?? dispatchAnchorMs;
            const deadlineMs = resolveTimeBoundaryMs(
              callOpts?.deadline as TimeBoundary | undefined,
              eligibilityAnchor,
            );
            const seed =
              typeof callOpts?.seed === "string" ? callOpts.seed : null;

            if (!existingDispatch) {
              bufferEvent("child_dispatched", childSlot, {
                opId: opKey,
                childId,
                childSlot,
                childDefName: childDef.name,
                hasDeadline,
                dispatchedAtMs: dispatchAnchorMs,
              });
              await flushBatch({ wakeAt: null });
            } else {
              await flushBatch({ onlyIfDirty: true });
            }

            const childSnap = await backend.upsertChildWorkflow({
              rootDefinitionName: adapter.rootDefinitionName,
              rootWorkflowId: adapter.rootWorkflowId,
              rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
              childId,
              parentId: adapter.instanceId,
              parentIsComp: isComp,
              childSlot,
              childDefinitionName: childDef.name,
              args: decodedChildArgs,
              metadata: decodedChildMeta,
              seed,
              scheduledAt: scheduledMs !== null ? new Date(scheduledMs) : null,
              deadlineAt: deadlineMs !== null ? new Date(deadlineMs) : null,
            });
            if (!childSnap) {
              throw new WorkflowYieldSignal("fenced_or_aborted");
            }

            if (childSnap.status === "completed") {
              const childHist = indexHistory(childSnap.id, childSnap.history);
              const childSagaRefs = childHist.historySagaRefs.filter(
                (r) => !childHist.compensatedKeys.has(r.key),
              );
              const childEntries = deserializeSagaRefs(
                childSagaRefs,
                definitionLookup,
              );
              if (childEntries.length > 0) {
                registerSagaEntry({
                  kind: "child_saga",
                  key: `child:${childId}`,
                  entries: childEntries,
                });
              }
              const decodedRes = await validateStandardSchema(
                childDef.result,
                childSnap.result,
                `${childDef.name}.result`,
              );
              const atMs = clock.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "completed",
                result: childSnap.result,
                childSagaRefs,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return { ok: true as const, result: decodedRes };
            }
            if (childSnap.status === "failed") {
              const decodedErr = await decodeChildFailedError(childSnap.error);
              const atMs = clock.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "failed",
                error: decodedErr,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return {
                ok: false as const,
                status: "failed" as const,
                error: decodedErr,
              };
            }
            if (childSnap.status === "terminated") {
              const atMs = clock.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              const isTimeout =
                childSnap.terminationReason === "deadline_exceeded";
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: isTimeout ? "timeout" : "terminated",
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return { ok: false as const, status: "timeout" as const };
            }

            const combinedChildAbort = scopeAbortSignal
              ? AbortSignal.any([abortSignal, scopeAbortSignal])
              : abortSignal;
            const combinedChildSigterm = sigtermSignal
              ? AbortSignal.any([sigtermSignal, childSigtermAbort.signal])
              : childSigtermAbort.signal;

            const childAdapter: ExecutionInstanceAdapter = {
              instanceKind: "child",
              instanceId: childSnap.id,
              rootDefinitionName: adapter.rootDefinitionName,
              rootWorkflowId: adapter.rootWorkflowId,
              rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
              definitionName: childDef.name,
              idempotencyKey: null,
              sigtermRequested:
                cancelledByScope ||
                childSigtermAbort.signal.aborted ||
                Boolean(sigtermSignal?.aborted),
              seed: childSnap.seed,
              args: childSnap.args,
              attributes: childSnap.attributes,
              events: childSnap.events,
              patches: childSnap.patches,
              startedAt: childSnap.startedAt,
              scheduledAt: childSnap.scheduledAt,
              deadlineAt: childSnap.deadlineAt,
              history: childSnap.history,
              lastSeq: childSnap.lastSeq,
              commitBatch: (p) =>
                backend.commitChildWorkflowBatch({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId: childSnap.id,
                  newLastSeq: p.newLastSeq,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  newEvents: p.newEvents,
                  outboundCommands: p.outboundCommands,
                }),
              tryPopChannel: (p) =>
                backend.tryPopChannelAndCommitBatch({
                  target: {
                    kind: "child",
                    rootDefinitionName: adapter.rootDefinitionName,
                    rootWorkflowId: adapter.rootWorkflowId,
                    rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                    childId: childSnap.id,
                  },
                  channels: p.channels,
                  currentSeq: p.currentSeq,
                  leaseOwner: executorId,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  precedingEvents: p.precedingEvents,
                  outboundCommands: p.outboundCommands,
                  buildConsumedEvent: p.buildConsumedEvent,
                  buildEmptyEvent: p.buildEmptyEvent,
                  parkIfEmpty: p.parkIfEmpty,
                }),
              halt: (p) =>
                backend.haltChildWorkflow({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId: childSnap.id,
                  lastSeq: p.lastSeq,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  newEvents: p.newEvents,
                  outboundCommands: p.outboundCommands,
                  errorType: p.errorType,
                  errorMessage: p.errorMessage,
                  errorStacktrace: p.errorStacktrace,
                  errorDetails: p.errorDetails,
                }),
              finalize: (p) =>
                backend.finalizeChildWorkflow({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId: childSnap.id,
                  status: p.status,
                  result: p.result,
                  resultDefined: p.resultDefined,
                  error: p.error,
                  terminationReason: p.terminationReason,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  newEvents: p.newEvents,
                  outboundCommands: p.outboundCommands,
                }),
            };

            const childOutcome = await executeWorkflowInstance({
              backend,
              clock,
              wfDef: childDef,
              definitionLookup,
              adapter: childAdapter,
              channelHub,
              executorId,
              fallbackIntervalMs,
              defaultEvictAfterSeconds,
              logger: params.logger,
              abortSignal: combinedChildAbort,
              sigtermSignal: combinedChildSigterm,
              inScopeContext: activeScopeDepth > 0,
              registerCompSkipAbort,
            });

            if (cancelledByScope || childSigtermAbort.signal.aborted) {
              return { ok: false as const, status: "timeout" as const };
            }

            if (sigtermSignal?.aborted) {
              throw new WorkflowSigtermSignal();
            }

            if (childOutcome.kind === "yielded") {
              throw new WorkflowYieldSignal(childOutcome.reason, {
                alreadyReleasedLease: childOutcome.alreadyReleasedLease,
                wakeAt: childOutcome.wakeAt,
              });
            }

            if (childOutcome.kind === "halted") {
              throw new ChildWorkflowHaltedError(
                childSnap.id,
                childDef.name,
                childOutcome.errorType,
                childOutcome.errorMessage,
                childOutcome.blockedOnCompId,
              );
            }

            const atMs = clock.now();
            if (atMs > currentTimestampMs) currentTimestampMs = atMs;

            if (childOutcome.kind === "completed") {
              const childSagaRefs = serializeSagaEntries(
                childOutcome.eligibleCompensations,
              );
              if (childOutcome.eligibleCompensations.length > 0) {
                registerSagaEntry({
                  kind: "child_saga",
                  key: `child:${childId}`,
                  entries: childOutcome.eligibleCompensations,
                });
              }
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "completed",
                result: childOutcome.rawResult,
                childSagaRefs,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return { ok: true as const, result: childOutcome.decodedResult };
            }

            if (childOutcome.kind === "failed") {
              const errVal = {
                type: "ExplicitError" as const,
                code: childOutcome.code,
                message: childOutcome.message,
                details: childOutcome.details,
              };
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "failed",
                error: errVal,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return {
                ok: false as const,
                status: "failed" as const,
                error: errVal,
              };
            }

            bufferEvent("child_settled", childSlot, {
              opId: opKey,
              childId,
              outcome:
                childOutcome.reason === "deadline_exceeded"
                  ? "timeout"
                  : "terminated",
              atMs,
            });
            await flushBatch({ wakeAt: null });
            return { ok: false as const, status: "timeout" as const };
          });

          const buildChildChannelsSurface = () => {
            const channelsMap: Record<string, { send(data: unknown): void }> =
              {};
            if (childDef.channels) {
              for (const [chName, chSchema] of Object.entries(
                childDef.channels,
              )) {
                channelsMap[chName] = {
                  send(data: unknown): void {
                    if (isStandardSchema(chSchema)) {
                      validateStandardSchemaSync(
                        chSchema,
                        data,
                        `${childDef.name}.channels.${chName}`,
                      );
                    }
                    bufferOutboundCommand(scopePrefix, {
                      kind: "channel_send_child",
                      rootDefinitionName: adapter.rootDefinitionName,
                      childId,
                      channel: chName,
                      payload: data,
                    });
                  },
                };
              }
            }
            return channelsMap;
          };

          const control: InternalEntryControl = {
            opKey,
            entryKind: "child",
            start() {
              if (!execPromise) {
                execPromise = runChildBody().then(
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
              if (cancelledByScope) return;
              cancelledByScope = true;
              childSigtermAbort.abort();
              // Await child's clean unwind & finalization before returning!
              if (execPromise) {
                await execPromise.catch(() => undefined);
              }
              if (!indexed.childSettledByOp.has(opKey)) {
                await backend.terminateChildWorkflow({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId,
                  reason: "terminated_by_parent",
                });
                const atMs = clock.now();
                bufferEvent("child_settled", childSlot, {
                  opId: opKey,
                  childId,
                  outcome: "terminated",
                  reason: "terminated_by_parent",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
              }
            },
            makeScopeHandle() {
              return wrapEntry(control, {
                channels: buildChildChannelsSurface(),
              });
            },
          };

          return wrapEntry(control);
        };
      }
    }

    // =========================================================================
    // `ctx.externalWorkflows` ACCESSORS
    // =========================================================================
    const externalWorkflowsAccessors: Record<string, unknown> = {};
    if (wfDef.externalWorkflows) {
      for (const [extSlot, extDef] of Object.entries(wfDef.externalWorkflows)) {
        const makeExternalHandle = (idempotencyKey: string) => {
          const extChannels: Record<string, { send(data: unknown): void }> = {};
          if (extDef.channels) {
            for (const [chName, chSchema] of Object.entries(extDef.channels)) {
              extChannels[chName] = {
                send(data: unknown): void {
                  if (isStandardSchema(chSchema)) {
                    validateStandardSchemaSync(
                      chSchema,
                      data,
                      `${extDef.name}.channels.${chName}`,
                    );
                  }
                  bufferOutboundCommand(scopePrefix, {
                    kind: "channel_send_external",
                    targetDefinitionName: extDef.name,
                    targetIdempotencyKey: idempotencyKey,
                    channel: chName,
                    payload: data,
                  });
                },
              };
            }
          }
          return { idempotencyKey, channels: extChannels };
        };

        externalWorkflowsAccessors[extSlot] = {
          get(identity: unknown) {
            const decodedId = extDef.identity?.schema
              ? validateStandardSchemaSync(
                  extDef.identity.schema,
                  identity,
                  `${extDef.name}.identity`,
                )
              : identity;
            if (!extDef.identity?.deriveIdempotencyKey) {
              throw new Error(
                `External workflow "${extDef.name}" is missing identity.deriveIdempotencyKey`,
              );
            }
            return makeExternalHandle(
              extDef.identity.deriveIdempotencyKey(decodedId),
            );
          },
          start(args: unknown, startOpts: Record<string, unknown>) {
            const decodedExtArgs = validateStandardSchemaSync(
              extDef.args,
              args,
              `${extDef.name}.args`,
            );
            const rawExtMeta = startOpts ? startOpts.metadata : undefined;
            const decodedExtMeta = validateStandardSchemaSync(
              extDef.metadata,
              rawExtMeta,
              `${extDef.name}.metadata`,
            );
            const candidateIdentity = extDef.identity?.deriveIdentity
              ? extDef.identity.deriveIdentity({
                  args: decodedExtArgs,
                  metadata: decodedExtMeta,
                })
              : startOpts?.identity;
            const decodedId = extDef.identity?.schema
              ? validateStandardSchemaSync(
                  extDef.identity.schema,
                  candidateIdentity,
                  `${extDef.name}.identity`,
                )
              : candidateIdentity;
            if (!extDef.identity?.deriveIdempotencyKey) {
              throw new Error(
                `External workflow "${extDef.name}" is missing identity.deriveIdempotencyKey`,
              );
            }
            const idempotencyKey =
              extDef.identity.deriveIdempotencyKey(decodedId);

            const anchorMs = currentTimestampMs;
            const scheduledMs = resolveTimeBoundaryMs(
              startOpts?.delay as TimeBoundary | undefined,
              anchorMs,
            );
            const deadlineAnchor = scheduledMs ?? anchorMs;
            const deadlineMs = resolveTimeBoundaryMs(
              startOpts?.deadline as TimeBoundary | undefined,
              deadlineAnchor,
            );
            const seed =
              typeof startOpts?.seed === "string" ? startOpts.seed : null;

            bufferOutboundCommand(scopePrefix, {
              kind: "start_external",
              callerRootDefinitionName: adapter.rootDefinitionName,
              callerWorkflowId: adapter.instanceId,
              slot: extSlot,
              targetDefinitionName: extDef.name,
              idempotencyKey,
              args: decodedExtArgs,
              metadata: decodedExtMeta,
              scheduledAt: scheduledMs !== null ? new Date(scheduledMs) : null,
              deadlineAt: deadlineMs !== null ? new Date(deadlineMs) : null,
              seed,
            });

            return makeExternalHandle(idempotencyKey);
          },
        };
      }
    }

    // =========================================================================
    // `ctx.queues`, `ctx.topics`, `ctx.schedules` ACCESSORS
    // =========================================================================
    const queuesAccessors: Record<string, unknown> = {};
    if (wfDef.queues) {
      for (const [qSlot, qDef] of Object.entries(wfDef.queues)) {
        queuesAccessors[qSlot] = {
          enqueue(
            message: unknown,
            enqueueOpts?: {
              readonly priority?: number;
              readonly delay?: TimeBoundary;
              readonly ttl?: TimeBoundary | null;
            },
          ): void {
            if (isStandardSchema(qDef.message)) {
              validateStandardSchemaSync(
                qDef.message,
                message,
                `${qDef.name}.message`,
              );
            }
            const priority = enqueueOpts?.priority ?? 0;
            const rawDelay =
              enqueueOpts?.delay !== undefined
                ? enqueueOpts.delay
                : qDef.defaultDelay;
            const delaySeconds =
              typeof rawDelay === "number" ? Math.max(0, rawDelay) : null;
            const eligibleAt = rawDelay instanceof Date ? rawDelay : null;

            const rawTtl =
              enqueueOpts &&
              "ttl" in enqueueOpts &&
              enqueueOpts.ttl !== undefined
                ? enqueueOpts.ttl
                : qDef.defaultTtl;

            let ttlSeconds: number | null = null;
            let expiresAt: Date | null = null;
            if (typeof rawTtl === "number") {
              ttlSeconds = Math.max(0, rawTtl);
            } else if (rawTtl instanceof Date) {
              expiresAt = rawTtl;
            }

            bufferOutboundCommand(scopePrefix, {
              kind: "queue_enqueue",
              queueName: qDef.name,
              payload: message,
              priority,
              delaySeconds,
              eligibleAt,
              ttlSeconds,
              expiresAt,
            });
          },
        };
      }
    }

    const topicsAccessors: Record<string, unknown> = {};
    if (wfDef.topics) {
      for (const [tSlot, tDef] of Object.entries(wfDef.topics)) {
        topicsAccessors[tSlot] = {
          publish(
            record: unknown,
            publishOpts?: { readonly metadata?: unknown },
          ): void {
            if (isStandardSchema(tDef.record)) {
              validateStandardSchemaSync(
                tDef.record,
                record,
                `${tDef.name}.record`,
              );
            }
            const rawMeta = publishOpts ? publishOpts.metadata : undefined;
            if (tDef.metadata && isStandardSchema(tDef.metadata)) {
              validateStandardSchemaSync(
                tDef.metadata,
                rawMeta,
                `${tDef.name}.metadata`,
              );
            }
            bufferOutboundCommand(scopePrefix, {
              kind: "topic_publish",
              topicName: tDef.name,
              record,
              metadata: rawMeta,
            });
          },
        };
      }
    }

    const schedulesAccessors: Record<string, unknown> = {};
    if (wfDef.schedules) {
      for (const [sSlot, sDef] of Object.entries(wfDef.schedules)) {
        const makeInBodyScheduleHandle = (idempotencyKey: string) => ({
          idempotencyKey,
          pause(): void {
            bufferOutboundCommand(scopePrefix, {
              kind: "schedule_pause",
              scheduleName: sDef.name,
              idempotencyKey,
            });
          },
          resume(): void {
            bufferOutboundCommand(scopePrefix, {
              kind: "schedule_resume",
              scheduleName: sDef.name,
              idempotencyKey,
            });
          },
          delete(): void {
            bufferOutboundCommand(scopePrefix, {
              kind: "schedule_delete",
              scheduleName: sDef.name,
              idempotencyKey,
            });
          },
        });

        schedulesAccessors[sSlot] = {
          get(identity: unknown) {
            const decodedId = sDef.identity?.schema
              ? validateStandardSchemaSync(
                  sDef.identity.schema,
                  identity,
                  `${sDef.name}.identity`,
                )
              : identity;
            if (!sDef.identity?.deriveIdempotencyKey) {
              throw new Error(
                `Schedule "${sDef.name}" is missing identity.deriveIdempotencyKey`,
              );
            }
            return makeInBodyScheduleHandle(
              sDef.identity.deriveIdempotencyKey(decodedId),
            );
          },
          create(paramsArg: unknown, createOpts: Record<string, unknown>) {
            const decodedParams = sDef.params
              ? validateStandardSchemaSync(
                  sDef.params,
                  paramsArg,
                  `${sDef.name}.params`,
                )
              : paramsArg;
            const rawMeta = createOpts ? createOpts.metadata : undefined;
            const decodedMeta = sDef.metadata
              ? validateStandardSchemaSync(
                  sDef.metadata,
                  rawMeta,
                  `${sDef.name}.metadata`,
                )
              : rawMeta;
            const candidateIdentity = sDef.identity?.deriveIdentity
              ? sDef.identity.deriveIdentity({
                  params: decodedParams,
                  metadata: decodedMeta,
                })
              : createOpts?.identity;
            const decodedId = sDef.identity?.schema
              ? validateStandardSchemaSync(
                  sDef.identity.schema,
                  candidateIdentity,
                  `${sDef.name}.identity`,
                )
              : candidateIdentity;
            if (!sDef.identity?.deriveIdempotencyKey) {
              throw new Error(
                `Schedule "${sDef.name}" is missing identity.deriveIdempotencyKey`,
              );
            }
            const idempotencyKey =
              sDef.identity.deriveIdempotencyKey(decodedId);
            const exprSource = sDef.expression;
            const expression =
              typeof exprSource === "function"
                ? exprSource({ params: decodedParams, metadata: decodedMeta })
                : (exprSource ?? "* * * * *");
            const tzSource = sDef.timezone;
            const timezone =
              typeof tzSource === "function"
                ? tzSource({ params: decodedParams, metadata: decodedMeta })
                : (tzSource ?? "UTC");

            const parsed = parseCronExpression(expression);
            validateTimezone(timezone);
            const nextTickAt = getNextCronTick(
              parsed,
              timezone,
              new Date(currentTimestampMs),
            );

            bufferOutboundCommand(scopePrefix, {
              kind: "schedule_create",
              scheduleName: sDef.name,
              idempotencyKey,
              params: decodedParams,
              metadata: decodedMeta,
              expression,
              timezone,
              nextTickAt,
            });

            return makeInBodyScheduleHandle(idempotencyKey);
          },
        };
      }
    }

    // =========================================================================
    // `ctx.ticks` IN-BODY CRON ITERATOR (ROOT WORKFLOW CONTEXT ONLY)
    // =========================================================================
    const ticksFn = (
      expression: string,
      options?: TicksOptions,
    ): TicksHandle => {
      const parsed = parseCronExpression(expression);
      const timezone = options?.timezone ?? "UTC";
      validateTimezone(timezone);

      let cursorMs =
        options?.resumeAt !== undefined
          ? options.resumeAt instanceof Date
            ? options.resumeAt.getTime()
            : options.resumeAt
          : currentTimestampMs;
      let tickIndex = 0;
      let cancelled = false;
      const ticksAbort = new AbortController();

      const sleepNext = async (): Promise<ScheduleTick> => {
        if (cancelled) {
          throw new TicksCancelledError();
        }
        const scheduledAt = getNextCronTick(
          parsed,
          timezone,
          new Date(cursorMs),
        );
        const nextScheduledAt = getNextCronTick(parsed, timezone, scheduledAt);
        const secondsUntilNext =
          (nextScheduledAt.getTime() - scheduledAt.getTime()) / 1000;
        const currentIndex = tickIndex++;
        cursorMs = scheduledAt.getTime();

        await executeDurableTimer(
          () => scheduledAt.getTime(),
          ticksAbort.signal,
        );

        return {
          scheduledAt,
          nextScheduledAt,
          secondsUntilNext,
          index: currentIndex,
        };
      };

      const cancelFn = (): void => {
        if (cancelled) return;
        cancelled = true;
        ticksAbort.abort();
      };

      const handle: TicksHandle = {
        sleep: () => sleepNext() as unknown as ReturnType<TicksHandle["sleep"]>,
        cancel: cancelFn,
        [Symbol.asyncIterator](): AsyncIterableIterator<ScheduleTick> {
          return {
            [Symbol.asyncIterator]() {
              return this;
            },
            async next(): Promise<IteratorResult<ScheduleTick>> {
              if (cancelled) {
                return { done: true, value: undefined };
              }
              try {
                const tick = await sleepNext();
                if (cancelled) {
                  return { done: true, value: undefined };
                }
                return { done: false, value: tick };
              } catch (err) {
                if (err instanceof TicksCancelledError) {
                  return { done: true, value: undefined };
                }
                throw err;
              }
            },
            async return(): Promise<IteratorResult<ScheduleTick>> {
              cancelFn();
              return { done: true, value: undefined };
            },
          };
        },
      };

      return handle;
    };

    // =========================================================================
    // `ctx.join`, `ctx.select`, `ctx.scope`, AND COMBINATORS
    // =========================================================================
    const joinFn = async (
      handle: unknown,
      joinOpts?: JoinOptions,
    ): Promise<unknown> => {
      await flushBatch({ onlyIfDirty: true });

      const ctrl = getEntryControl(handle);
      if (!ctrl) {
        return Promise.resolve(handle as PromiseLike<unknown>);
      }

      if (!joinOpts || joinOpts.timeout === undefined) {
        ctrl.markConsumed();
        return ctrl.start();
      }

      const joinOpKey = nextOpKey();
      const histResolved = indexed.joinResolvedByOp.get(joinOpKey);
      if (histResolved) {
        if (histResolved.atMs > currentTimestampMs) {
          currentTimestampMs = histResolved.atMs;
        }
        if (localOpCounter >= maxLocalOp) isLive = true;
        if (histResolved.timedOut) {
          return { ok: false as const, status: "join_timeout" as const };
        }
        ctrl.markConsumed();
        return ctrl.start();
      }

      isLive = true;
      await checkDeadlineOrAbort(scopeAbortSignal);

      const entryPromise = ctrl.start();

      if (ctrl.isSettled()) {
        const atMs = clock.now();
        if (atMs > currentTimestampMs) currentTimestampMs = atMs;
        bufferEvent("join_resolved", null, {
          opId: joinOpKey,
          timedOut: false,
          atMs,
        });
        await flushBatch({ wakeAt: null });
        ctrl.markConsumed();
        return entryPromise;
      }

      const existingStart = indexed.joinWaitStartedByOp.get(joinOpKey);
      const deadlineMs =
        existingStart?.deadlineMs ??
        resolveTimeBoundaryMs(
          joinOpts.timeout,
          Math.max(currentTimestampMs, clock.now()),
        )!;
      if (!existingStart) {
        bufferEvent("join_wait_started", null, {
          opId: joinOpKey,
          deadlineMs,
        });
        await flushBatch({ wakeAt: null });
      }

      const wonByEntry = await new Promise<boolean>((resolve, reject) => {
        let done = false;
        const combined = scopeAbortSignal
          ? AbortSignal.any([abortSignal, scopeAbortSignal])
          : abortSignal;

        const finish = (entryWon: boolean, err?: unknown) => {
          if (done) return;
          done = true;
          timer.cancel();
          combined.removeEventListener("abort", onAbort);
          sigtermSignal?.removeEventListener("abort", onSigterm);
          unsubSettled();
          if (err !== undefined) reject(err);
          else resolve(entryWon);
        };

        const onAbort = () =>
          finish(false, new WorkflowYieldSignal("fenced_or_aborted"));
        const onSigterm = () => finish(false, new WorkflowSigtermSignal());
        const remMs = Math.max(0, deadlineMs - clock.now());
        const timer = clock.setTimeout(() => finish(false), remMs);
        combined.addEventListener("abort", onAbort, { once: true });
        sigtermSignal?.addEventListener("abort", onSigterm, { once: true });
        const unsubSettled = ctrl.onSettled(() => finish(true));
        // An abort that came before the listeners were added fires no event.
        if (combined.aborted) onAbort();
        else if (sigtermSignal?.aborted) onSigterm();
      });

      if (wonByEntry) {
        const errInfo = ctrl.getSettledError();
        if (errInfo.hasError) throw errInfo.error;
        const atMs = clock.now();
        if (atMs > currentTimestampMs) currentTimestampMs = atMs;
        bufferEvent("join_resolved", null, {
          opId: joinOpKey,
          timedOut: false,
          atMs,
        });
        await flushBatch({ wakeAt: null });
        ctrl.markConsumed();
        return ctrl.getSettledValue();
      }

      const atMs = Math.max(clock.now(), deadlineMs);
      if (atMs > currentTimestampMs) currentTimestampMs = atMs;
      bufferEvent("join_resolved", null, {
        opId: joinOpKey,
        timedOut: true,
        atMs,
      });
      await flushBatch({ wakeAt: null });
      return { ok: false as const, status: "join_timeout" as const };
    };

    const selectFn = (sources: Record<string, unknown>) => {
      interface SelectEntryItem {
        readonly key: string;
        readonly control: InternalEntryControl;
        readonly itemIndex?: number;
        readonly mapKey?: string | number;
        yielded: boolean;
      }

      interface SelectChannelBranch {
        readonly key: string;
        readonly channelName: string;
        readonly schema: StandardSchemaV1;
        readonly oneShot: boolean;
        readonly hasDeadline: boolean;
        readonly deadline?: TimeBoundary;
        readonly defaultValue: unknown;
        deadlineMs: number | null;
        exhausted: boolean;
      }

      const remaining = new Set<string>();
      const entryItemsByKey = new Map<string, SelectEntryItem[]>();
      const allEntryItems: SelectEntryItem[] = [];
      const channelBranches: SelectChannelBranch[] = [];
      const channelBranchByKey = new Map<string, SelectChannelBranch>();

      for (const [key, val] of Object.entries(sources)) {
        const chHandle = getChannelHandleDesc(val);
        if (chHandle) {
          const br: SelectChannelBranch = {
            key,
            channelName: chHandle.channelName,
            schema: chHandle.schema,
            oneShot: false,
            hasDeadline: false,
            defaultValue: undefined,
            deadlineMs: null,
            exhausted: false,
          };
          channelBranches.push(br);
          channelBranchByKey.set(key, br);
          remaining.add(key);
          continue;
        }

        const chRecv = getChannelReceiveCallDesc(val);
        if (chRecv) {
          const br: SelectChannelBranch = {
            key,
            channelName: chRecv.channelName,
            schema: chRecv.schema,
            oneShot: true,
            hasDeadline: chRecv.hasDeadline,
            deadline: chRecv.deadline,
            defaultValue: chRecv.defaultValue,
            deadlineMs: null,
            exhausted: false,
          };
          channelBranches.push(br);
          channelBranchByKey.set(key, br);
          remaining.add(key);
          continue;
        }

        const directCtrl = getEntryControl(val);
        if (directCtrl) {
          const item: SelectEntryItem = {
            key,
            control: directCtrl,
            yielded: false,
          };
          entryItemsByKey.set(key, [item]);
          allEntryItems.push(item);
          remaining.add(key);
          continue;
        }

        if (Array.isArray(val)) {
          const items: SelectEntryItem[] = [];
          for (let i = 0; i < val.length; i++) {
            const ctrl = getEntryControl(val[i]);
            if (!ctrl) {
              throw new Error(
                `ctx.select() property "${key}" contains a non-entry array item`,
              );
            }
            const item: SelectEntryItem = {
              key,
              control: ctrl,
              itemIndex: i,
              yielded: false,
            };
            items.push(item);
            allEntryItems.push(item);
          }
          entryItemsByKey.set(key, items);
          if (items.length > 0) remaining.add(key);
          continue;
        }

        if (val instanceof Map) {
          const items: SelectEntryItem[] = [];
          for (const [mk, mv] of val.entries()) {
            const ctrl = getEntryControl(mv);
            if (!ctrl) {
              throw new Error(
                `ctx.select() property "${key}" contains a non-entry map item`,
              );
            }
            const item: SelectEntryItem = {
              key,
              control: ctrl,
              mapKey: mk as string | number,
              yielded: false,
            };
            items.push(item);
            allEntryItems.push(item);
          }
          entryItemsByKey.set(key, items);
          if (items.length > 0) remaining.add(key);
          continue;
        }

        throw new Error(
          `ctx.select() property "${key}" is not a valid channel or entry`,
        );
      }

      const selectStartOpKey = nextOpKey();
      let initialized = false;

      const ensureInitialized = async (): Promise<void> => {
        if (initialized) return;
        initialized = true;
        for (const item of allEntryItems) item.control.start();

        const hasAnyOneShotDeadline = channelBranches.some(
          (b) => b.oneShot && b.hasDeadline && b.deadline !== undefined,
        );
        if (hasAnyOneShotDeadline) {
          const existing = indexed.selectStartedByOp.get(selectStartOpKey);
          if (existing) {
            for (const br of channelBranches) {
              if (br.oneShot && br.hasDeadline) {
                br.deadlineMs = existing.oneShotDeadlines[br.key] ?? null;
              }
            }
          } else {
            const anchor = Math.max(currentTimestampMs, clock.now());
            const deadlinesMap: Record<string, number | null> = {};
            for (const br of channelBranches) {
              if (br.oneShot && br.hasDeadline && br.deadline !== undefined) {
                br.deadlineMs = resolveTimeBoundaryMs(br.deadline, anchor);
                deadlinesMap[br.key] = br.deadlineMs;
              }
            }
            bufferEvent("select_started", null, {
              opId: selectStartOpKey,
              oneShotDeadlines: deadlinesMap,
            });
            await flushBatch({ wakeAt: null });
          }
        }
      };

      const markEntryItemYielded = (item: SelectEntryItem): void => {
        item.yielded = true;
        item.control.markConsumed();
        const siblings = entryItemsByKey.get(item.key) ?? [];
        if (siblings.every((s) => s.yielded)) remaining.delete(item.key);
      };

      const buildEntryEvent = (item: SelectEntryItem, result: unknown) => {
        const ev: Record<string, unknown> = { key: item.key, result };
        if (item.itemIndex !== undefined) ev.index = item.itemIndex;
        if (item.mapKey !== undefined) ev.mapKey = item.mapKey;
        return ev;
      };

      const iteratorImpl: AsyncIterableIterator<unknown> = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next(): Promise<IteratorResult<unknown>> {
          await ensureInitialized();
          await flushBatch({ onlyIfDirty: true });

          if (remaining.size === 0) {
            return { done: true, value: undefined };
          }

          const yieldOpKey = nextOpKey();
          const histYield = indexed.selectYieldByOp.get(yieldOpKey);
          if (histYield) {
            if (histYield.atMs > currentTimestampMs) {
              currentTimestampMs = histYield.atMs;
            }
            if (localOpCounter >= maxLocalOp) isLive = true;

            if (histYield.kind === "entry") {
              const candidates = entryItemsByKey.get(histYield.key) ?? [];
              const matched = candidates.find(
                (item) =>
                  !item.yielded &&
                  item.itemIndex === histYield.itemIndex &&
                  item.mapKey === histYield.mapKey,
              );
              if (!matched) {
                throw new Error(
                  `Replay mismatch in ctx.select(): entry "${histYield.key}" not found`,
                );
              }
              const res = await matched.control.start();
              markEntryItemYielded(matched);
              return { done: false, value: buildEntryEvent(matched, res) };
            }

            const br = channelBranchByKey.get(histYield.key);
            if (!br) {
              throw new Error(
                `Replay mismatch in ctx.select(): channel key "${histYield.key}" not found`,
              );
            }
            if (br.oneShot) {
              br.exhausted = true;
              remaining.delete(br.key);
            }
            if (!histYield.found) {
              return {
                done: false,
                value: { key: br.key, message: br.defaultValue },
              };
            }
            const rawMsg = histYield.payloadIsUndefined
              ? undefined
              : histYield.payload;
            const decoded = isStandardSchema(br.schema)
              ? await validateStandardSchema(
                  br.schema,
                  rawMsg,
                  `${wfDef.name}.channels.${br.channelName}`,
                )
              : rawMsg;
            return { done: false, value: { key: br.key, message: decoded } };
          }

          isLive = true;
          const waitStartedAtMs = clock.now();
          if (channelBranches.length > 0) await channelHub.watch(adapter.instanceId);

          for (;;) {
            await checkDeadlineOrAbort(scopeAbortSignal);
            const seenNotifications = channelHub.seq(adapter.instanceId);

            const readyEntry = allEntryItems.find(
              (item) => !item.yielded && item.control.isSettled(),
            );
            if (readyEntry) {
              const errInfo = readyEntry.control.getSettledError();
              if (errInfo.hasError) throw errInfo.error;
              const result = readyEntry.control.getSettledValue();
              const atMs = clock.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              bufferEvent("select_yielded", readyEntry.key, {
                opId: yieldOpKey,
                kind: "entry",
                key: readyEntry.key,
                itemIndex: readyEntry.itemIndex,
                mapKey: readyEntry.mapKey,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              markEntryItemYielded(readyEntry);
              return {
                done: false,
                value: buildEntryEvent(readyEntry, result),
              };
            }

            const activeChannels = channelBranches.filter((b) => !b.exhausted);
            if (activeChannels.length > 0) {
              const watchedChannelNames = [
                ...new Set(activeChannels.map((b) => b.channelName)),
              ];

              const popRes = await withCommitLock(async () => {
                if (abortSignal.aborted || scopeAbortSignal?.aborted) {
                  throw new WorkflowYieldSignal("fenced_or_aborted");
                }
                const { events, commands } = drainBufferedToSequenced();
                const res = await adapter.tryPopChannel({
                  channels: watchedChannelNames,
                  currentSeq,
                  attributes: attributesState,
                  events: eventsState,
                  patches: patchesState,
                  precedingEvents: events,
                  outboundCommands: commands,
                  buildConsumedEvent: (msg) => {
                    const matchedBr = activeChannels.find(
                      (b) => b.channelName === msg.channel,
                    )!;
                    return {
                      seq: msg.seq,
                      kind: "select_yielded",
                      slot: matchedBr.key,
                      payload: {
                        opId: yieldOpKey,
                        kind: "channel",
                        key: matchedBr.key,
                        channelName: msg.channel,
                        found: true,
                        payload: msg.payloadIsUndefined ? null : msg.payload,
                        payloadIsUndefined: msg.payloadIsUndefined,
                        atMs: msg.atMs,
                      },
                    };
                  },
                });
                if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
                currentSeq = res.newLastSeq;
                return res;
              });

              if (popRes.found) {
                const matchedBr = activeChannels.find(
                  (b) => b.channelName === popRes.channel,
                )!;
                if (popRes.atMs > currentTimestampMs) {
                  currentTimestampMs = popRes.atMs;
                }
                if (matchedBr.oneShot) {
                  matchedBr.exhausted = true;
                  remaining.delete(matchedBr.key);
                }
                const rawMsg = popRes.payloadIsUndefined
                  ? undefined
                  : popRes.payload;
                const decoded = isStandardSchema(matchedBr.schema)
                  ? await validateStandardSchema(
                      matchedBr.schema,
                      rawMsg,
                      `${wfDef.name}.channels.${matchedBr.channelName}`,
                    )
                  : rawMsg;
                return {
                  done: false,
                  value: { key: matchedBr.key, message: decoded },
                };
              }

              const nowMs = clock.now();
              const expiredOneShot = activeChannels.find(
                (b) =>
                  b.oneShot && b.deadlineMs !== null && nowMs >= b.deadlineMs,
              );
              if (expiredOneShot) {
                const atMs = Math.max(nowMs, expiredOneShot.deadlineMs!);
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                bufferEvent("select_yielded", expiredOneShot.key, {
                  opId: yieldOpKey,
                  kind: "channel",
                  key: expiredOneShot.key,
                  channelName: expiredOneShot.channelName,
                  found: false,
                  timedOut: true,
                  atMs,
                });
                await flushBatch({ wakeAt: null });
                expiredOneShot.exhausted = true;
                remaining.delete(expiredOneShot.key);
                return {
                  done: false,
                  value: {
                    key: expiredOneShot.key,
                    message: expiredOneShot.defaultValue,
                  },
                };
              }
            }

            const activeEntries = allEntryItems.filter((item) => !item.yielded);
            if (
              activeEntries.length === 0 &&
              activeChannels.length > 0 &&
              effectiveEvictAfter !== undefined &&
              effectiveEvictAfter !== null &&
              clock.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
            ) {
              const earliestDeadline = activeChannels.reduce<number>(
                (min, b) =>
                  b.oneShot && b.deadlineMs !== null
                    ? Math.min(min, b.deadlineMs)
                    : min,
                Number.POSITIVE_INFINITY,
              );
              const parkWakeAt =
                earliestDeadline === Number.POSITIVE_INFINITY
                  ? FAR_FUTURE_WAKE_AT
                  : new Date(earliestDeadline);
              const watchedChannelNames = [
                ...new Set(activeChannels.map((b) => b.channelName)),
              ];

              const parkRes = await withCommitLock(async () => {
                if (abortSignal.aborted || scopeAbortSignal?.aborted) {
                  throw new WorkflowYieldSignal("fenced_or_aborted");
                }
                const { events, commands } = drainBufferedToSequenced();
                const res = await adapter.tryPopChannel({
                  channels: watchedChannelNames,
                  currentSeq,
                  attributes: attributesState,
                  events: eventsState,
                  patches: patchesState,
                  precedingEvents: events,
                  outboundCommands: commands,
                  parkIfEmpty: { wakeAt: parkWakeAt },
                  buildConsumedEvent: (msg) => {
                    const matchedBr = activeChannels.find(
                      (b) => b.channelName === msg.channel,
                    )!;
                    return {
                      seq: msg.seq,
                      kind: "select_yielded",
                      slot: matchedBr.key,
                      payload: {
                        opId: yieldOpKey,
                        kind: "channel",
                        key: matchedBr.key,
                        channelName: msg.channel,
                        found: true,
                        payload: msg.payloadIsUndefined ? null : msg.payload,
                        payloadIsUndefined: msg.payloadIsUndefined,
                        atMs: msg.atMs,
                      },
                    };
                  },
                });
                if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
                currentSeq = res.newLastSeq;
                return res;
              });

              if (parkRes.found) {
                const matchedBr = activeChannels.find(
                  (b) => b.channelName === parkRes.channel,
                )!;
                if (parkRes.atMs > currentTimestampMs) {
                  currentTimestampMs = parkRes.atMs;
                }
                if (matchedBr.oneShot) {
                  matchedBr.exhausted = true;
                  remaining.delete(matchedBr.key);
                }
                const rawMsg = parkRes.payloadIsUndefined
                  ? undefined
                  : parkRes.payload;
                const decoded = isStandardSchema(matchedBr.schema)
                  ? await validateStandardSchema(
                      matchedBr.schema,
                      rawMsg,
                      `${wfDef.name}.channels.${matchedBr.channelName}`,
                    )
                  : rawMsg;
                return {
                  done: false,
                  value: { key: matchedBr.key, message: decoded },
                };
              }

              if (parkRes.parked) {
                throw new WorkflowYieldSignal("passivated", {
                  alreadyReleasedLease: true,
                  wakeAt: parkWakeAt,
                });
              }
            }

            const earliestDeadline = activeChannels.reduce<number>(
              (min, b) =>
                b.oneShot && b.deadlineMs !== null
                  ? Math.min(min, b.deadlineMs)
                  : min,
              Number.POSITIVE_INFINITY,
            );
            const wfDeadlineMs =
              adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
            const pollStopMs = clock.isVirtual
              ? Number.POSITIVE_INFINITY
              : activeChannels.length > 0
                ? clock.now() + Math.max(20, fallbackIntervalMs)
                : clock.now() + Math.max(250, fallbackIntervalMs);
            const targetStopMs = Math.min(
              earliestDeadline,
              wfDeadlineMs,
              pollStopMs,
            );
            const waitMs =
              targetStopMs === Number.POSITIVE_INFINITY
                ? Number.POSITIVE_INFINITY
                : Math.max(0, targetStopMs - clock.now());

            await new Promise<void>((resolve, reject) => {
              let done = false;
              const unsubs: (() => void)[] = [];
              const combined = scopeAbortSignal
                ? AbortSignal.any([abortSignal, scopeAbortSignal])
                : abortSignal;

              const finish = (err?: unknown) => {
                if (done) return;
                done = true;
                timer?.cancel();
                combined.removeEventListener("abort", onAbort);
                sigtermSignal?.removeEventListener("abort", onSigterm);
                for (const u of unsubs) u();
                unsubs.length = 0;
                if (err !== undefined) reject(err);
                else resolve();
              };

              const onAbort = () =>
                finish(new WorkflowYieldSignal("fenced_or_aborted"));
              const onSigterm = () => finish(new WorkflowSigtermSignal());
              const timer: ClockTimerHandle | null =
                waitMs === Number.POSITIVE_INFINITY
                  ? null
                  : clock.setTimeout(() => finish(), waitMs);
              combined.addEventListener("abort", onAbort, { once: true });
              sigtermSignal?.addEventListener("abort", onSigterm, {
                once: true,
              });

              for (const item of activeEntries) {
                unsubs.push(item.control.onSettled(() => finish()));
              }

              if (activeChannels.length > 0) {
                unsubs.push(channelHub.listen(adapter.instanceId, () => finish()));
                // A message announced while this iteration looked for one.
                if (channelHub.seq(adapter.instanceId) !== seenNotifications) finish();
              }
              // An abort that came before the listeners were added fires no event.
              if (combined.aborted) onAbort();
              else if (sigtermSignal?.aborted) onSigterm();
            });
          }
        },
        async return(): Promise<IteratorResult<unknown>> {
          return { done: true, value: undefined };
        },
      };

      return {
        get remaining(): ReadonlySet<string> {
          return remaining;
        },
        [Symbol.asyncIterator]() {
          return iteratorImpl;
        },
      };
    };

    const scopeFn = (
      name: string,
      entries: Record<string, unknown>,
      callback: (sctx: unknown, handles: unknown) => Promise<unknown>,
    ): unknown => {
      const scopeOpKey = nextOpKey();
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

        activeScopeDepth += 1;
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
          activeScopeDepth -= 1;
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

    const ctxObj: Record<string, unknown> = {
      workflowId: adapter.instanceId,
      args: decodedArgs,
      logger: replayLogger,
      rng: rngAccessors,
      patches: patchesAccessor,
      errors: errorFactories,
      steps: stepsAccessors,
      channels: channelsAccessors,
      streams: streamsAccessors,
      events: eventsAccessors,
      attributes: attributesAccessors,
      requests: requestsAccessors,
      queues: queuesAccessors,
      topics: topicsAccessors,
      schedules: schedulesAccessors,
      childWorkflows: childWorkflowsAccessors,
      externalWorkflows: externalWorkflowsAccessors,
      get timestamp(): number {
        return currentTimestampMs;
      },
      get date(): Date {
        return new Date(currentTimestampMs);
      },
      sleep(seconds: number) {
        return executeDurableTimer(
          () => currentTimestampMs + Math.max(0, seconds) * 1000,
        );
      },
      sleepUntil(target: Date | number) {
        return executeDurableTimer(() =>
          target instanceof Date ? target.getTime() : target,
        );
      },
      join: joinFn,
      select: selectFn,
      scope: scopeFn,
      all: allFn,
      first: firstFn,
      atLeast: atLeastFn,
      atMost: atMostFn,
      some: someFn,
    };

    if (scopePath.length === 0 && !isComp) {
      ctxObj.ticks = ticksFn;
    }

    if (compInfo !== undefined) {
      ctxObj.info = compInfo;
    }

    return ctxObj;
  };

  const rootCtx = buildScopedContext("", []);

  try {
    await checkDeadlineOrAbort();
    const rawWorkflowReturn = await wfDef.execute(rootCtx);
    await checkDeadlineOrAbort();

    const decodedWorkflowResult = await validateStandardSchema(
      wfDef.result,
      rawWorkflowReturn,
      `${wfDef.name}.result`,
    );

    const storedResult =
      rawWorkflowReturn === undefined ? decodedWorkflowResult : rawWorkflowReturn;

    await withCommitLock(async () => {
      const { events, commands } = drainBufferedToSequenced();
      await adapter.finalize({
        status: "completed",
        result: storedResult,
        resultDefined: true,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: events,
        outboundCommands: commands,
      });
    });

    const remainingEligible = flattenSagaEntries(sagaEntries).filter(
      (e) => !compensatedKeys.has(e.key),
    );

    return {
      kind: "completed",
      rawResult: storedResult,
      decodedResult: decodedWorkflowResult,
      eligibleCompensations: remainingEligible,
    };
  } catch (err) {
    let caughtErr: unknown = err;
    // The workflow ends here unless it only yielded: a step attempt still
    // running is cut off by its end.
    if (!(caughtErr instanceof WorkflowYieldSignal)) {
      endAllOpenStepAttempts({ status: "cancelled", cancelReason: "workflow_ended" });
    }

    // 1. Graceful `sigterm` (or attached child scope-exit cancellation) -> LIFO unwind!
    if (caughtErr instanceof WorkflowSigtermSignal) {
      try {
        await unwindSagaLifo();
        const termReason: WorkflowTerminationReason = isChild
          ? "terminated_by_parent"
          : "terminated_by_signal";
        await withCommitLock(async () => {
          const { events, commands } = drainBufferedToSequenced();
          await adapter.finalize({
            status: "terminated",
            terminationReason: termReason,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });
        return { kind: "terminated", reason: termReason };
      } catch (unwindErr) {
        caughtErr = unwindErr;
      }
    }

    // 2. Yield / Passivation / Lease fenced / sigkill abort
    if (caughtErr instanceof WorkflowYieldSignal) {
      if (externalAbortSignal.reason instanceof EngineShutdownError) {
        await recordShutdownOfOpenAttempts().catch(() => undefined);
      }
      if (
        caughtErr.reason === "passivated" &&
        !caughtErr.alreadyReleasedLease &&
        isRoot
      ) {
        await flushBatch({
          releaseLease: true,
          wakeAt: caughtErr.wakeAt ?? FAR_FUTURE_WAKE_AT,
        }).catch(() => undefined);
      }
      if (adapter.deadlineAt && clock.now() >= adapter.deadlineAt.getTime()) {
        return { kind: "terminated", reason: "deadline_exceeded" };
      }
      return {
        kind: "yielded",
        reason: caughtErr.reason,
        alreadyReleasedLease: caughtErr.alreadyReleasedLease,
        wakeAt: caughtErr.wakeAt,
      };
    }

    if (abortSignal.aborted) {
      return {
        kind: "yielded",
        reason: "fenced_or_aborted",
        alreadyReleasedLease: false,
        wakeAt: null,
      };
    }

    // 3. Declared ExplicitError -> LIFO compensation unwind, then terminal `failed`!
    if (
      !isComp &&
      caughtErr instanceof ExplicitError &&
      Object.prototype.hasOwnProperty.call(declaredErrorDefs, caughtErr.code)
    ) {
      const explicitErr = caughtErr;
      const errDef = declaredErrorDefs[explicitErr.code];
      try {
        const validatedDetails =
          errDef === true
            ? undefined
            : isStandardSchema(errDef)
              ? await validateStandardSchema(
                  errDef,
                  explicitErr.details,
                  `${wfDef.name}.errors.${explicitErr.code}`,
                )
              : explicitErr.details;

        await unwindSagaLifo();

        await withCommitLock(async () => {
          const { events, commands } = drainBufferedToSequenced();
          await adapter.finalize({
            status: "failed",
            error: {
              type: explicitErr.code,
              code: explicitErr.code,
              message: storableText(explicitErr.message),
              details: validatedDetails,
            },
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });

        return {
          kind: "failed",
          code: explicitErr.code,
          message: storableText(explicitErr.message),
          details: validatedDetails,
        };
      } catch (unwindOrValidationFault) {
        if (unwindOrValidationFault instanceof WorkflowYieldSignal) {
          if (
            unwindOrValidationFault.reason === "passivated" &&
            !unwindOrValidationFault.alreadyReleasedLease &&
            isRoot
          ) {
            await flushBatch({
              releaseLease: true,
              wakeAt: unwindOrValidationFault.wakeAt ?? FAR_FUTURE_WAKE_AT,
            }).catch(() => undefined);
          }
          return {
            kind: "yielded",
            reason: unwindOrValidationFault.reason,
            alreadyReleasedLease: unwindOrValidationFault.alreadyReleasedLease,
            wakeAt: unwindOrValidationFault.wakeAt,
          };
        }
        caughtErr = unwindOrValidationFault;
      }
    }

    // 4. Any other throw -> Execution Halt (`status = 'halted'`)
    const fault = storableFault(caughtErr);
    const blockedOnCompId = blockingCompId(caughtErr);

    await withCommitLock(async () => {
      const { events, commands } = drainBufferedToSequenced();
      await adapter.halt({
        blockedOnCompId,
        lastSeq: currentSeq,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: events,
        outboundCommands: commands,
        errorType: fault.name,
        errorMessage: fault.message,
        errorStacktrace: fault.stack ?? null,
        errorDetails:
          caughtErr instanceof ExplicitError
            ? storableDetails({
                undeclaredCode: caughtErr.code,
                details: caughtErr.details,
              })
            : undefined,
      });
    });

    return {
      kind: "halted",
      errorType: fault.name,
      errorMessage: fault.message,
      blockedOnCompId,
    };
  } finally {
    instanceStopAbort.abort();
  }
}

// =============================================================================
// PUBLIC ENTRY POINT FOR `WorkflowEngine`
// =============================================================================

export interface RunClaimedWorkflowOptions<TRaw> {
  readonly backend: StorageBackend<TRaw>;
  readonly clock?: RuntimeClock;
  readonly definition: TopLevelWorkflowDefinition;
  readonly snapshot: ClaimedWorkflowSnapshot;
  readonly executorId: string;
  readonly fallbackIntervalMs?: number;
  readonly defaultEvictAfterSeconds?: number | null;
  readonly logger?: WorkflowLogger;
  readonly abortSignal: AbortSignal;
  readonly sigtermSignal?: AbortSignal;
  readonly registerCompSkipAbort?: (
    compId: string,
    ctrl: AbortController,
  ) => () => void;
}

export async function runClaimedWorkflow<TRaw>(
  opts: RunClaimedWorkflowOptions<TRaw>,
): Promise<void> {
  const wfDef = opts.definition as unknown as RawRuntimeWorkflowDef;
  const { backend, snapshot } = opts;
  const clock = opts.clock ?? backend.clock ?? SYSTEM_CLOCK;
  const channelHub = new ChannelNotificationHub(backend, wfDef.name);
  const definitionLookup = buildWorkflowDefinitionLookup(wfDef);

  const rootAdapter: ExecutionInstanceAdapter = {
    instanceKind: "root",
    instanceId: snapshot.id,
    rootDefinitionName: wfDef.name,
    rootWorkflowId: snapshot.id,
    rootExpectedLeaseEpoch: snapshot.leaseEpoch,
    definitionName: wfDef.name,
    idempotencyKey: snapshot.idempotencyKey,
    sigtermRequested: snapshot.sigtermRequested,
    seed: snapshot.seed,
    args: snapshot.args,
    attributes: snapshot.attributes,
    events: snapshot.events,
    patches: snapshot.patches,
    startedAt: snapshot.startedAt,
    scheduledAt: snapshot.scheduledAt,
    deadlineAt: snapshot.deadlineAt,
    history: snapshot.history,
    lastSeq: snapshot.lastSeq,
    commitBatch: (p) =>
      backend.commitWorkflowBatch({
        definitionName: wfDef.name,
        workflowId: snapshot.id,
        expectedLeaseEpoch: snapshot.leaseEpoch,
        newLastSeq: p.newLastSeq,
        leaseOwner: p.releaseLease ? null : opts.executorId,
        wakeAt: p.wakeAt,
        attributes: p.attributes,
        events: p.events,
        patches: p.patches,
        newEvents: p.newEvents,
        outboundCommands: p.outboundCommands,
      }),
    tryPopChannel: (p) =>
      backend.tryPopChannelAndCommitBatch({
        target: {
          kind: "workflow",
          definitionName: wfDef.name,
          workflowId: snapshot.id,
          expectedLeaseEpoch: snapshot.leaseEpoch,
        },
        channels: p.channels,
        currentSeq: p.currentSeq,
        leaseOwner: opts.executorId,
        attributes: p.attributes,
        events: p.events,
        patches: p.patches,
        precedingEvents: p.precedingEvents,
        outboundCommands: p.outboundCommands,
        buildConsumedEvent: p.buildConsumedEvent,
        buildEmptyEvent: p.buildEmptyEvent,
        parkIfEmpty: p.parkIfEmpty,
      }),
    halt: (p) =>
      backend.haltWorkflow({
        definitionName: wfDef.name,
        workflowId: snapshot.id,
        expectedLeaseEpoch: snapshot.leaseEpoch,
        lastSeq: p.lastSeq,
        attributes: p.attributes,
        events: p.events,
        patches: p.patches,
        newEvents: p.newEvents,
        outboundCommands: p.outboundCommands,
        errorType: p.errorType,
        errorMessage: p.errorMessage,
        errorStacktrace: p.errorStacktrace,
        errorDetails: p.errorDetails,
        blockedOnCompId: p.blockedOnCompId ?? null,
      }),
    finalize: (p) =>
      backend.finalizeWorkflow({
        definitionName: wfDef.name,
        workflowId: snapshot.id,
        idempotencyKey: snapshot.idempotencyKey,
        expectedLeaseEpoch: snapshot.leaseEpoch,
        status: p.status,
        result: p.result,
        resultDefined: p.resultDefined,
        error: p.error,
        terminationReason: p.terminationReason,
        attributes: p.attributes,
        events: p.events,
        patches: p.patches,
        newEvents: p.newEvents,
        outboundCommands: p.outboundCommands,
      }),
  };

  try {
    await executeWorkflowInstance({
      backend,
      clock,
      wfDef,
      definitionLookup,
      adapter: rootAdapter,
      channelHub,
      executorId: opts.executorId,
      fallbackIntervalMs: opts.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS,
      defaultEvictAfterSeconds: opts.defaultEvictAfterSeconds,
      logger: opts.logger,
      abortSignal: opts.abortSignal,
      sigtermSignal: opts.sigtermSignal,
      registerCompSkipAbort: opts.registerCompSkipAbort,
    });
  } finally {
    await channelHub.close();
    // An engine shutting down aborts its runs; handing the workflow back
    // lets another engine resume it at once.
    if (opts.abortSignal.aborted) {
      await backend
        .releaseWorkflowLease(wfDef.name, snapshot.id, snapshot.leaseEpoch)
        .catch(() => undefined);
    }
  }
}
