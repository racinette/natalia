import type {
  StepBoundary,
  TimeBoundary,
  WorkflowId,
  WorkflowLogger,
  WorkflowTerminationReason,
} from "../../types";
import type { StandardSchemaV1 } from "../../types/standard-schema";
import { MS_PER_SECOND, type RuntimeClock } from "../clock";
import type {
  RawRuntimeWorkflowDef,
  SagaEntry,
  WorkflowDefinitionLookup,
} from "../saga-helpers";
import type {
  StorageBackend,
  TryPopChannelAndCommitInput,
  TryPopChannelAndCommitResult,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
} from "../storage-backend";
import type { ChannelNotificationHub } from "./channel-hub";

// =============================================================================
// INTERNAL SYMBOLS & CONTROL-FLOW SIGNALS
// =============================================================================

export const INTERNAL_ENTRY_SYMBOL: unique symbol = Symbol.for(
  "natalia.internalEntry",
);
export const CHANNEL_HANDLE_SYMBOL: unique symbol = Symbol.for(
  "natalia.channelHandle",
);
export const CHANNEL_RECEIVE_CALL_SYMBOL: unique symbol = Symbol.for(
  "natalia.channelReceiveCall",
);

export const FAR_FUTURE_WAKE_AT = new Date("9999-12-31T23:59:59.000Z");
export const MIN_WAIT_FALLBACK_MS = 20;
export const MIN_HEARTBEAT_POLL_MS = 250;

export class WorkflowYieldSignal extends Error {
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

export class WorkflowSigtermSignal extends Error {
  constructor() {
    super("Workflow received sigterm");
    this.name = "WorkflowSigtermSignal";
  }
}

export class ChildWorkflowHaltedError extends Error {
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

export class StepCompensationHaltedError extends Error {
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

/**
 * The compensation block whose halt `fault` reports, directly or through a
 * child workflow it halted: the block an instance halting on `fault` waits
 * on.
 */
export function blockingCompId(fault: unknown): string | null {
  if (fault instanceof StepCompensationHaltedError) return fault.compId;
  if (fault instanceof ChildWorkflowHaltedError) return fault.blockedOnCompId;
  return null;
}

export class TicksCancelledError extends Error {
  constructor() {
    super("TicksHandle was cancelled");
    this.name = "TicksCancelledError";
  }
}

// =============================================================================
// SHARED HELPERS & ENTRY CONTRACTS
// =============================================================================

export interface ParsedStepBoundary {
  readonly maxAttempts?: number;
  readonly wallDeadlineMs?: number;
}

export function parseStepBoundary(
  boundary: StepBoundary | undefined,
  anchorMs: number,
): ParsedStepBoundary {
  if (boundary === undefined) return {};
  if (typeof boundary === "number") {
    return { wallDeadlineMs: anchorMs + Math.max(0, boundary) * MS_PER_SECOND };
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
        ? anchorMs + Math.max(0, boundary.seconds) * MS_PER_SECOND
        : undefined,
  };
}

export function resolveTimeBoundaryMs(
  boundary: TimeBoundary | undefined,
  anchorMs: number,
): number | null {
  if (boundary === undefined) return null;
  if (boundary instanceof Date) return boundary.getTime();
  return anchorMs + Math.max(0, boundary) * MS_PER_SECOND;
}

export function sleepAbortable(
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

export function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

export interface InternalEntryControl {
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

export interface ChannelHandleDescriptor {
  readonly channelName: string;
  readonly schema: StandardSchemaV1;
}

export interface ChannelReceiveCallDescriptor {
  readonly channelName: string;
  readonly schema: StandardSchemaV1;
  readonly hasDeadline: boolean;
  readonly deadline?: TimeBoundary;
  readonly defaultValue: unknown;
}

export function getEntryControl(candidate: unknown): InternalEntryControl | null {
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

export function getChannelHandleDesc(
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

export function getChannelReceiveCallDesc(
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

export function wrapEntry(
  control: InternalEntryControl,
  extraProps?: Record<string, unknown>,
): unknown {
  return {
    ...extraProps,
    [INTERNAL_ENTRY_SYMBOL]: control,
    then(
      onfulfilled?: ((val: unknown) => unknown) | null,
      onrejected?: ((reason: unknown) => unknown) | null,
    ) {
      control.markConsumed();
      return control.start().then(onfulfilled, onrejected);
    },
  };
}

// =============================================================================
// COMBINATOR OUTCOME CLASSIFICATION & ENTRY TREE UTILITIES
// =============================================================================

export function classifyEntryOutcome(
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

export function collectScopeEntriesAndHandles(entries: Record<string, unknown>): {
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
// INSTANCE EXECUTION ADAPTER & OUTCOME CONTRACTS
// =============================================================================

export interface ExecutionInstanceAdapter {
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

export type ExecutionInstanceOutcome =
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

export interface ExecuteInstanceParams<TRaw> {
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

export type ExecuteNestedInstanceFn<TRaw> = (
  params: ExecuteInstanceParams<TRaw>,
) => Promise<ExecutionInstanceOutcome>;
