import { createHash } from "node:crypto";
import type {
  AttemptError,
  ErrorDefinitions,
  JoinOptions,
  PatchDefinitions,
  RetryPolicyOptions,
  RngDefinitions,
  StepBoundary,
  StepCallOptions,
  StepTimeoutCallOptions,
  TimeBoundary,
  TopLevelWorkflowDefinition,
  WorkflowId,
  WorkflowLogger,
  WorkflowTerminationReason,
} from "../types";
import { ExplicitError } from "../types/results";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { buildRngAccessors } from "./deterministic-rng";
import {
  ScopeNameCollisionError,
  ScopeRuntimeRegistry,
} from "./scope-runtime-registry";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./standard-schema";
import type {
  ClaimedWorkflowSnapshot,
  StorageBackend,
  TryPopChannelAndCommitInput,
  TryPopChannelAndCommitResult,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
} from "./storage-backend";

// =============================================================================
// INTERNAL SYMBOLS & SIGNALS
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

/**
 * Internal control-flow signal thrown to unwind the in-memory JS frame when a
 * workflow passivates (`evictAfterSeconds`) or loses its lease / is aborted.
 */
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

class ChildWorkflowHaltedError extends Error {
  readonly childId: string;
  readonly childDefinitionName: string;

  constructor(
    childId: string,
    childDefinitionName: string,
    errorType: string,
    errorMessage: string,
  ) {
    super(
      `Attached child workflow "${childDefinitionName}" (${childId}) halted with ${errorType}: ${errorMessage}`,
    );
    this.name = "ChildWorkflowHaltedError";
    this.childId = childId;
    this.childDefinitionName = childDefinitionName;
  }
}

// =============================================================================
// SHARED HELPERS & RUNTIME DEFINITION SHAPES
// =============================================================================

interface ParsedStepBoundary {
  readonly maxAttempts?: number;
  readonly wallDeadlineMs?: number;
}

function parseStepBoundary(
  boundary: StepBoundary | undefined,
  anchorMs: number,
): ParsedStepBoundary {
  if (boundary === undefined) {
    return {};
  }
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

function deriveDeterministicChildId(
  parentInstanceId: string,
  opKey: string,
): string {
  const hex = createHash("sha256")
    .update(`child:${parentInstanceId}:${opKey}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) {
    return Promise.reject(new WorkflowYieldSignal("fenced_or_aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new WorkflowYieldSignal("fenced_or_aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

interface RawRuntimeStepDef {
  readonly name: string;
  readonly args: StandardSchemaV1;
  readonly result: StandardSchemaV1;
  readonly retryPolicy?: RetryPolicyOptions;
  readonly execute: (ctx: {
    readonly args: unknown;
    readonly signal: AbortSignal;
  }) => Promise<unknown>;
}

interface RawRuntimeIdentityDef {
  readonly schema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly args: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
}

interface RawRuntimeWorkflowDef {
  readonly name: string;
  readonly args: StandardSchemaV1;
  readonly metadata: StandardSchemaV1;
  readonly result: StandardSchemaV1;
  readonly identity?: RawRuntimeIdentityDef;
  readonly errors?: ErrorDefinitions;
  readonly channels?: Readonly<Record<string, StandardSchemaV1>>;
  readonly streams?: Readonly<Record<string, StandardSchemaV1>>;
  readonly events?: Readonly<Record<string, true>>;
  readonly attributes?: Readonly<Record<string, StandardSchemaV1>>;
  readonly steps?: Readonly<Record<string, RawRuntimeStepDef>>;
  readonly childWorkflows?: Readonly<Record<string, RawRuntimeWorkflowDef>>;
  readonly externalWorkflows?: Readonly<Record<string, RawRuntimeWorkflowDef>>;
  readonly patches?: PatchDefinitions;
  readonly rng?: RngDefinitions;
  readonly evictAfterSeconds?: number | null;
  readonly execute: (ctx: unknown) => Promise<unknown>;
}

interface InternalEntryControl {
  readonly opKey: string;
  readonly entryKind: "step" | "child" | "scope";
  readonly start: () => Promise<unknown>;
  readonly isConsumed: () => boolean;
  readonly markConsumed: () => void;
  readonly isSettled: () => boolean;
  readonly getSettledValue: () => unknown;
  readonly getSettledError: () => { readonly hasError: boolean; readonly error: unknown };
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
    return (candidate as { readonly [INTERNAL_ENTRY_SYMBOL]: InternalEntryControl })[
      INTERNAL_ENTRY_SYMBOL
    ];
  }
  return null;
}

function getChannelHandleDesc(candidate: unknown): ChannelHandleDescriptor | null {
  if (
    candidate &&
    typeof candidate === "object" &&
    CHANNEL_HANDLE_SYMBOL in candidate
  ) {
    return (candidate as { readonly [CHANNEL_HANDLE_SYMBOL]: ChannelHandleDescriptor })[
      CHANNEL_HANDLE_SYMBOL
    ];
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
      readonly hasTimeout: boolean;
      readonly dispatchedAtMs: number;
    }
  >;
  readonly stepAttemptCountByOp: ReadonlyMap<string, number>;
  readonly stepSettledByOp: ReadonlyMap<
    string,
    {
      readonly outcome: "completed" | "timeout" | "cancelled";
      readonly result?: unknown;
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
    {
      readonly childId: string;
      readonly dispatchedAtMs: number;
    }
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
      readonly atMs: number;
    }
  >;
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
  history: readonly WorkflowReplayEvent[],
): IndexedOpHistory {
  const maxLocalOpByPrefix = new Map<string, number>();
  const timerScheduledByOp = new Map<string, { readonly targetMs: number }>();
  const timerFiredByOp = new Map<string, { readonly atMs: number }>();
  const stepDispatchedByOp = new Map<
    string,
    {
      readonly stepName: string;
      readonly hasTimeout: boolean;
      readonly dispatchedAtMs: number;
    }
  >();
  const stepAttemptCountByOp = new Map<string, number>();
  const stepSettledByOp = new Map<
    string,
    {
      readonly outcome: "completed" | "timeout" | "cancelled";
      readonly result?: unknown;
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
      readonly atMs: number;
    }
  >();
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
        if (ev.slot) {
          patchesFromEvents.set(ev.slot, Boolean(p.enabled));
        }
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
        if (ev.slot) {
          eventsFromEvents.add(ev.slot);
        }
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
        if (opKey && p.oneShotDeadlines && typeof p.oneShotDeadlines === "object") {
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
            atMs: typeof p.atMs === "number" ? p.atMs : ev.createdAt.getTime(),
          });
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
    stepSettledByOp,
    channelWaitStartedByOp,
    channelRecvByOp,
    joinWaitStartedByOp,
    joinResolvedByOp,
    selectStartedByOp,
    selectYieldByOp,
    childDispatchedByOp,
    childSettledByOp,
    streamCountByName,
    attrCountByName,
    outboundCmdCountByScope,
    patchesFromEvents,
    eventsFromEvents,
  };
}

// =============================================================================
// SHARED CHANNEL NOTIFICATION HUB (ONE `LISTEN` PER ROOT WORKFLOW RUN)
// =============================================================================

class ChannelNotificationHub<TRaw> {
  private readonly listeners = new Map<string, Set<() => void>>();
  private unlisten: (() => Promise<void>) | null = null;
  private subscribePromise: Promise<void> | null = null;

  constructor(
    private readonly backend: StorageBackend<TRaw>,
    private readonly rootDefinitionName: string,
  ) {}

  async subscribe(instanceId: string, onNotify: () => void): Promise<() => void> {
    if (!this.subscribePromise) {
      this.subscribePromise = this.backend
        .subscribeWorkflowChannel(this.rootDefinitionName, (targetId) => {
          const set = this.listeners.get(targetId);
          if (set) {
            for (const fn of set) {
              fn();
            }
          }
        })
        .then((unsub) => {
          this.unlisten = unsub;
        });
    }
    await this.subscribePromise;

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
        if (current.size === 0) {
          this.listeners.delete(instanceId);
        }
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
    if (obj.ok === false) {
      return { ok: false, error: rawResult };
    }
    if (obj.ok === true && "result" in obj) {
      return { ok: true, value: obj.result };
    }
  }
  return { ok: true, value: rawResult };
}

function collectScopeEntriesAndHandles(entries: Record<string, unknown>): {
  readonly allControls: readonly InternalEntryControl[];
  readonly handles: Record<string, unknown>;
  readonly totalEntryCount: number;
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

  return {
    allControls,
    handles,
    totalEntryCount: allControls.length,
  };
}

// =============================================================================
// UNIFIED WORKFLOW / ATTACHED CHILD INSTANCE EXECUTOR
// =============================================================================

interface ExecutionInstanceAdapter {
  readonly isChild: boolean;
  readonly instanceId: string;
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly definitionName: string;
  readonly idempotencyKey: string | null;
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
    }
  | {
      readonly kind: "yielded";
      readonly reason: "passivated" | "fenced_or_aborted";
      readonly alreadyReleasedLease: boolean;
      readonly wakeAt: Date | null;
    };

interface ExecuteInstanceParams<TRaw> {
  readonly backend: StorageBackend<TRaw>;
  readonly wfDef: RawRuntimeWorkflowDef;
  readonly adapter: ExecutionInstanceAdapter;
  readonly channelHub: ChannelNotificationHub<TRaw>;
  readonly executorId: string;
  readonly leaseSeconds: number;
  readonly channelPollIntervalMs: number;
  readonly defaultEvictAfterSeconds?: number | null;
  readonly logger?: WorkflowLogger;
  readonly abortSignal: AbortSignal;
}

async function executeWorkflowInstance<TRaw>(
  params: ExecuteInstanceParams<TRaw>,
): Promise<ExecutionInstanceOutcome> {
  const {
    backend,
    wfDef,
    adapter,
    channelHub,
    executorId,
    leaseSeconds,
    channelPollIntervalMs,
    defaultEvictAfterSeconds,
    abortSignal,
  } = params;

  const effectiveEvictAfter =
    wfDef.evictAfterSeconds !== undefined
      ? wfDef.evictAfterSeconds
      : defaultEvictAfterSeconds;

  const indexed = indexHistory(adapter.history);
  let currentSeq = adapter.lastSeq;
  let currentTimestampMs = adapter.startedAt.getTime();
  let isLive = adapter.history.length === 0;

  const scopeRegistry = new ScopeRuntimeRegistry();

  const attributesState: Record<string, unknown> = { ...adapter.attributes };
  const eventsState: Record<string, boolean> = { ...adapter.events };
  for (const evName of indexed.eventsFromEvents) {
    eventsState[evName] = true;
  }
  const patchesState: Record<string, boolean> = { ...adapter.patches };
  for (const [k, v] of indexed.patchesFromEvents.entries()) {
    patchesState[k] = v;
  }

  const patchDecisions = new Map<string, boolean>();
  for (const [k, v] of Object.entries(patchesState)) {
    patchDecisions.set(k, Boolean(v));
  }

  // Instance-wide replay counters for streams & attributes.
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
    if (nextIndex <= persisted) {
      return;
    }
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

  // Serialize all DB transactions on this instance so concurrent entries inside
  // `ctx.scope` commit strictly monotonic `seq` values with zero races.
  let commitTail: Promise<unknown> = Promise.resolve();
  const withCommitLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = commitTail.then(fn, fn);
    commitTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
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
      if (
        options?.onlyIfDirty &&
        events.length === 0 &&
        commands.length === 0
      ) {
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
  ): Promise<void> => {
    if (abortSignal.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    if (localAbort?.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    if (adapter.deadlineAt && Date.now() >= adapter.deadlineAt.getTime()) {
      await withCommitLock(async () => {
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
    const remainingMs = targetWakeMs - Date.now();
    if (remainingMs <= 0) return;

    if (
      effectiveEvictAfter !== undefined &&
      effectiveEvictAfter !== null &&
      remainingMs > effectiveEvictAfter * 1000
    ) {
      const wakeAt = new Date(targetWakeMs);
      if (!adapter.isChild) {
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

    while (Date.now() < targetWakeMs) {
      await checkDeadlineOrAbort(localAbort);
      const now = Date.now();
      const deadlineRemaining = adapter.deadlineAt
        ? Math.max(0, adapter.deadlineAt.getTime() - now)
        : Number.POSITIVE_INFINITY;
      const heartbeatMs = Math.max(250, (leaseSeconds * 1000) / 2);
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
      await sleepAbortable(chunkMs, combined);
      if (Date.now() < targetWakeMs) {
        await flushBatch({ wakeAt: null });
      }
    }
    await checkDeadlineOrAbort(localAbort);
  };

  // If this instance has a `scheduledAt` (e.g. attached child with `delay`), wait until eligible.
  if (adapter.scheduledAt && Date.now() < adapter.scheduledAt.getTime()) {
    try {
      await maybePassivateForWait(adapter.scheduledAt.getTime());
    } catch (err) {
      if (err instanceof WorkflowYieldSignal) {
        if (
          adapter.deadlineAt &&
          Date.now() >= adapter.deadlineAt.getTime()
        ) {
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
    const e = err instanceof Error ? err : new Error(String(err));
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

  // RNG accessors
  const rngAccessors = buildRngAccessors(
    wfDef.rng,
    adapter.seed ?? adapter.instanceId,
  );

  // Streams accessors (synchronous buffered write returning 0-based offset)
  const streamsAccessors: Record<string, { write(data: unknown): number }> = {};
  if (wfDef.streams) {
    for (const [stName, stSchema] of Object.entries(wfDef.streams)) {
      streamsAccessors[stName] = {
        write(data: unknown): number {
          const offset = streamWriteCounters.get(stName) ?? 0;
          streamWriteCounters.set(stName, offset + 1);
          const persistedCount = indexed.streamCountByName.get(stName) ?? 0;
          if (offset < persistedCount) {
            return offset;
          }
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

  // Events accessors (synchronous buffered idempotent latch)
  const eventsAccessors: Record<string, { set(): void }> = {};
  if (wfDef.events) {
    for (const evName of Object.keys(wfDef.events)) {
      eventsAccessors[evName] = {
        set(): void {
          if (eventsState[evName] === true) {
            return;
          }
          isLive = true;
          eventsState[evName] = true;
          bufferEvent("event_set", evName, { set: true });
        },
      };
    }
  }

  // Attributes accessors (synchronous buffered monotonic versioned write)
  const attributesAccessors: Record<string, { set(value: unknown): void }> = {};
  if (wfDef.attributes) {
    for (const [attrName, attrSchema] of Object.entries(wfDef.attributes)) {
      attributesAccessors[attrName] = {
        set(value: unknown): void {
          const nextVersion = (attrWriteCounters.get(attrName) ?? 0) + 1;
          attrWriteCounters.set(attrName, nextVersion);
          const persistedCount = indexed.attrCountByName.get(attrName) ?? 0;
          if (nextVersion <= persistedCount) {
            return;
          }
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

  // Wait helper for channel arrival, timer expiry, or abort
  const waitForChannelOrTimeout = async (
    waitUntilMs: number | null,
    localAbort?: AbortSignal,
  ): Promise<void> => {
    const combinedSignal = localAbort
      ? AbortSignal.any([abortSignal, localAbort])
      : abortSignal;
    if (combinedSignal.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }

    const now = Date.now();
    const deadlineMs = adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const stopMs = Math.min(
      waitUntilMs ?? Number.POSITIVE_INFINITY,
      deadlineMs,
      now + Math.max(20, channelPollIntervalMs),
    );
    const delayMs = Math.max(0, stopMs - now);
    if (delayMs === 0) return;

    await new Promise<void>((resolve, reject) => {
      let unsubHub: (() => void) | null = null;
      let done = false;

      const finish = (err?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        combinedSignal.removeEventListener("abort", onAbort);
        if (unsubHub) {
          unsubHub();
          unsubHub = null;
        }
        if (err !== undefined) {
          reject(err);
        } else {
          resolve();
        }
      };

      const onAbort = () => finish(new WorkflowYieldSignal("fenced_or_aborted"));
      const timer = setTimeout(() => finish(), delayMs);
      combinedSignal.addEventListener("abort", onAbort, { once: true });

      void channelHub
        .subscribe(adapter.instanceId, () => finish())
        .then((u) => {
          if (done) {
            u();
          } else {
            unsubHub = u;
          }
        })
        .catch(() => {
          // Polling timer will still wake cleanly.
        });
    });
  };

  // ===========================================================================
  // SCOPED CONTEXT FACTORY (ROOT AND NESTED SCOPES)
  // ===========================================================================

  const buildScopedContext = (
    scopePrefix: string,
    scopePath: readonly string[],
    scopeAbortSignal?: AbortSignal,
  ): Record<string, unknown> => {
    let localOpCounter = 0;
    const nextOpKey = (): string => `${scopePrefix}${++localOpCounter}`;
    const maxLocalOp = indexed.maxLocalOpByPrefix.get(scopePrefix) ?? 0;

    // Non-enumerable `ctx.patches` getters aware of this scope's op progress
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

    // Durable timer (`ctx.sleep` / `ctx.sleepUntil`)
    const executeDurableTimer = async (
      targetMsComputed: () => number,
    ): Promise<void> => {
      const opKey = nextOpKey();
      const alreadyFired = indexed.timerFiredByOp.get(opKey);
      if (alreadyFired) {
        if (alreadyFired.atMs > currentTimestampMs) {
          currentTimestampMs = alreadyFired.atMs;
        }
        if (localOpCounter >= maxLocalOp) {
          isLive = true;
        }
        return;
      }

      isLive = true;
      await checkDeadlineOrAbort(scopeAbortSignal);

      let targetMs: number;
      const scheduled = indexed.timerScheduledByOp.get(opKey);
      if (scheduled) {
        targetMs = scheduled.targetMs;
      } else {
        targetMs = targetMsComputed();
        bufferEvent("timer_scheduled", null, { opId: opKey, targetMs });
        await flushBatch({ wakeAt: null });
      }

      await maybePassivateForWait(targetMs, scopeAbortSignal);

      const firedAtMs = Math.max(Date.now(), targetMs);
      if (firedAtMs > currentTimestampMs) {
        currentTimestampMs = firedAtMs;
      }
      bufferEvent("timer_fired", null, { opId: opKey, atMs: firedAtMs });
      await flushBatch({ wakeAt: null });
    };

    // Standalone channel receive & receiveNowait
    const executeStandaloneChannelReceive = async (
      desc: ChannelReceiveCallDescriptor,
    ): Promise<unknown> => {
      const opKey = nextOpKey();
      const alreadyRecv = indexed.channelRecvByOp.get(opKey);
      if (alreadyRecv) {
        if (alreadyRecv.atMs > currentTimestampMs) {
          currentTimestampMs = alreadyRecv.atMs;
        }
        if (localOpCounter >= maxLocalOp) {
          isLive = true;
        }
        if (!alreadyRecv.found) {
          return desc.defaultValue;
        }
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
        const anchor = Math.max(currentTimestampMs, Date.now());
        deadlineMs = resolveTimeBoundaryMs(desc.deadline, anchor);
      }

      const waitStartedAtMs = Date.now();
      let persistedWaitMarker = Boolean(existingWait);

      for (;;) {
        await checkDeadlineOrAbort(scopeAbortSignal);

        // Try atomic pop + commit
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
          if (res.fenced) {
            throw new WorkflowYieldSignal("fenced_or_aborted");
          }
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

        if (deadlineMs !== null && Date.now() >= deadlineMs) {
          const atMs = Math.max(Date.now(), deadlineMs);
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

        // Check passivation threshold for channel wait
        if (
          effectiveEvictAfter !== undefined &&
          effectiveEvictAfter !== null &&
          Date.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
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
            if (res.fenced) {
              throw new WorkflowYieldSignal("fenced_or_aborted");
            }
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
          scopeAbortSignal,
        );
      }
    };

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
        if (localOpCounter >= maxLocalOp) {
          isLive = true;
        }
        if (!alreadyRecv.found) {
          return defaultValue;
        }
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
        if (res.fenced) {
          throw new WorkflowYieldSignal("fenced_or_aborted");
        }
        currentSeq = res.newLastSeq;
        return res;
      });

      if (popRes.atMs > currentTimestampMs) {
        currentTimestampMs = popRes.atMs;
      }
      if (!popRes.found) {
        return defaultValue;
      }
      const rawMsg = popRes.payloadIsUndefined ? undefined : popRes.payload;
      return isStandardSchema(schema)
        ? validateStandardSchema(
            schema,
            rawMsg,
            `${wfDef.name}.channels.${channelName}`,
          )
        : rawMsg;
    };

    // Build `ctx.channels` handles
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

    // Helper to create an entry wrapper object around an `InternalEntryControl`
    const wrapEntry = (
      control: InternalEntryControl,
      extraProps?: Record<string, unknown>,
    ): unknown => {
      const obj: Record<string, unknown> = {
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
      return obj;
    };

    // Build `ctx.steps` accessors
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

          const entryAbort = new AbortController();
          let consumed = false;
          let cancelledByScope = false;
          let settled = false;
          let settledValue: unknown = undefined;
          let hasSettledError = false;
          let settledError: unknown = undefined;
          const settledListeners = new Set<() => void>();
          let execPromise: Promise<unknown> | null = null;

          const notifySettled = () => {
            for (const fn of settledListeners) {
              fn();
            }
            settledListeners.clear();
          };

          const runStepBody = async (): Promise<unknown> => {
            const histSettled = indexed.stepSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > currentTimestampMs) {
                currentTimestampMs = histSettled.atMs;
              }
              if (localOpCounter >= maxLocalOp) {
                isLive = true;
              }
              if (histSettled.outcome === "timeout") {
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "cancelled") {
                return { ok: false as const, status: "cancelled" as const };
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
              existingDispatch?.dispatchedAtMs ?? Date.now();
            if (!existingDispatch) {
              bufferEvent("step_dispatched", slot, {
                opId: opKey,
                stepName: stepDef.name,
                args: rawStepArgs,
                hasTimeout,
                dispatchedAtMs: dispatchAnchorMs,
              });
              await flushBatch({ wakeAt: null });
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
                Date.now() >= boundary.wallDeadlineMs
              ) {
                const atMs = Date.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "timeout",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
                return { ok: false as const, status: "timeout" as const };
              }

              if (
                boundary.maxAttempts !== undefined &&
                attemptNumber >= boundary.maxAttempts
              ) {
                const atMs = Date.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "attempts_exhausted",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
                return { ok: false as const, status: "timeout" as const };
              }

              attemptNumber += 1;
              const attemptStartedAtMs = Date.now();

              bufferEvent("step_attempt_started", slot, {
                opId: opKey,
                stepName: stepDef.name,
                attemptNumber,
                startedAtMs: attemptStartedAtMs,
              });
              await flushBatch({ wakeAt: null });

              if (cancelledByScope || entryAbort.signal.aborted) {
                return { ok: false as const, status: "cancelled" as const };
              }

              const attemptAbort = new AbortController();
              const timers: NodeJS.Timeout[] = [];
              let abortedByWallDeadline = false;
              let abortedByAttemptTimeout = false;

              const onAbortForward = () => attemptAbort.abort();
              abortSignal.addEventListener("abort", onAbortForward, {
                once: true,
              });
              entryAbort.signal.addEventListener("abort", onAbortForward, {
                once: true,
              });
              scopeAbortSignal?.addEventListener("abort", onAbortForward, {
                once: true,
              });

              if (boundary.wallDeadlineMs !== undefined) {
                const rem = Math.max(0, boundary.wallDeadlineMs - Date.now());
                timers.push(
                  setTimeout(() => {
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
                  setTimeout(() => {
                    abortedByAttemptTimeout = true;
                    attemptAbort.abort();
                  }, retryPolicy.timeoutSeconds * 1000),
                );
              }

              if (adapter.deadlineAt) {
                const wfRem = Math.max(
                  0,
                  adapter.deadlineAt.getTime() - Date.now(),
                );
                timers.push(
                  setTimeout(() => {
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
                      } else if (abortSignal.aborted || scopeAbortSignal?.aborted) {
                        reject(new WorkflowYieldSignal("fenced_or_aborted"));
                      } else if (abortedByWallDeadline) {
                        reject(new Error("Step wall-clock timeout exceeded"));
                      } else if (abortedByAttemptTimeout) {
                        reject(new Error("Step per-attempt timeout exceeded"));
                      } else {
                        reject(new Error("Workflow deadline exceeded"));
                      }
                    };
                    if (attemptAbort.signal.aborted) {
                      onStepAbort();
                      return;
                    }
                    attemptAbort.signal.addEventListener("abort", onStepAbort, {
                      once: true,
                    });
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
                    Date.now() >= boundary.wallDeadlineMs)
                ) {
                  const atMs = Date.now();
                  if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                  bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs,
                  });
                  await flushBatch({ wakeAt: null });
                  return { ok: false as const, status: "timeout" as const };
                }

                const decodedResult = await validateStandardSchema(
                  stepDef.result,
                  rawResult,
                  `${stepDef.name}.result`,
                );
                const atMs = Date.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;

                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }

                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "completed",
                  result: rawResult,
                  atMs,
                });
                await flushBatch({ wakeAt: null });

                return hasTimeout
                  ? { ok: true as const, result: decodedResult }
                  : decodedResult;
              } catch (stepErr) {
                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }
                if (stepErr instanceof WorkflowYieldSignal) {
                  throw stepErr;
                }
                await checkDeadlineOrAbort(scopeAbortSignal);

                const failedAtMs = Date.now();
                const asAttemptErr = stepErr as Partial<AttemptError> & {
                  readonly name?: string;
                  readonly message?: string;
                };
                const errType =
                  asAttemptErr.name === "AttemptError"
                    ? (asAttemptErr.type ?? "AttemptError")
                    : (asAttemptErr.name ?? "Error");
                const errMsg =
                  typeof asAttemptErr.message === "string"
                    ? asAttemptErr.message
                    : String(stepErr);
                const errDetails =
                  asAttemptErr.name === "AttemptError"
                    ? asAttemptErr.details
                    : undefined;

                bufferEvent("step_attempt_failed", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  attemptNumber,
                  startedAtMs: attemptStartedAtMs,
                  failedAtMs,
                  type: errType,
                  message: errMsg,
                  details: errDetails,
                });
                await flushBatch({ wakeAt: null });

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
                  return { ok: false as const, status: "timeout" as const };
                }

                const rawBackoffSecs = Math.min(
                  retryPolicy.maxIntervalSeconds,
                  retryPolicy.intervalSeconds *
                    Math.pow(retryPolicy.backoffRate, attemptNumber - 1),
                );
                const nextRetryMs =
                  Date.now() + Math.max(0, rawBackoffSecs) * 1000;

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
                  const timeoutAtMs = Date.now();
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
                for (const t of timers) {
                  clearTimeout(t);
                }
                abortSignal.removeEventListener("abort", onAbortForward);
                entryAbort.signal.removeEventListener("abort", onAbortForward);
                scopeAbortSignal?.removeEventListener("abort", onAbortForward);
              }
            }
          };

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
              if (!indexed.stepSettledByOp.has(opKey) && !settled) {
                const atMs = Date.now();
                bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "cancelled",
                  reason: "scope_exit",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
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
      }
    }

    // Build `ctx.childWorkflows` accessors (attached children)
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

          const childAbort = new AbortController();
          let consumed = false;
          let cancelledByScope = false;
          let settled = false;
          let settledValue: unknown = undefined;
          let hasSettledError = false;
          let settledError: unknown = undefined;
          const settledListeners = new Set<() => void>();
          let execPromise: Promise<unknown> | null = null;

          const notifySettled = () => {
            for (const fn of settledListeners) {
              fn();
            }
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

          const runChildBody = async (): Promise<unknown> => {
            const histSettled = indexed.childSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > currentTimestampMs) {
                currentTimestampMs = histSettled.atMs;
              }
              if (localOpCounter >= maxLocalOp) {
                isLive = true;
              }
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
              existingDispatch?.dispatchedAtMs ?? Date.now();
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
            }

            const childSnap = await backend.upsertChildWorkflow({
              rootDefinitionName: adapter.rootDefinitionName,
              rootWorkflowId: adapter.rootWorkflowId,
              rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
              childId,
              parentId: adapter.instanceId,
              parentIsComp: false,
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

            // If child already reached a terminal state before parent crashed, return its result.
            if (childSnap.status === "completed") {
              const decodedRes = await validateStandardSchema(
                childDef.result,
                childSnap.result,
                `${childDef.name}.result`,
              );
              const atMs = Date.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "completed",
                result: childSnap.result,
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return { ok: true as const, result: decodedRes };
            }
            if (childSnap.status === "failed") {
              const decodedErr = await decodeChildFailedError(childSnap.error);
              const atMs = Date.now();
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
              const atMs = Date.now();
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

            const combinedChildAbort = AbortSignal.any(
              scopeAbortSignal
                ? [abortSignal, scopeAbortSignal, childAbort.signal]
                : [abortSignal, childAbort.signal],
            );

            const childAdapter: ExecutionInstanceAdapter = {
              isChild: true,
              instanceId: childSnap.id,
              rootDefinitionName: adapter.rootDefinitionName,
              rootWorkflowId: adapter.rootWorkflowId,
              rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
              definitionName: childDef.name,
              idempotencyKey: null,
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
                  leaseSeconds,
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
              wfDef: childDef,
              adapter: childAdapter,
              channelHub,
              executorId,
              leaseSeconds,
              channelPollIntervalMs,
              defaultEvictAfterSeconds,
              logger: params.logger,
              abortSignal: combinedChildAbort,
            });

            if (cancelledByScope || childAbort.signal.aborted) {
              return { ok: false as const, status: "timeout" as const };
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
              );
            }

            const atMs = Date.now();
            if (atMs > currentTimestampMs) currentTimestampMs = atMs;

            if (childOutcome.kind === "completed") {
              bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "completed",
                result: childOutcome.rawResult,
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

            // `terminated` (e.g., `deadline_exceeded`)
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
          };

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
              childAbort.abort();
              if (!indexed.childSettledByOp.has(opKey) && !settled) {
                await backend.terminateChildWorkflow({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId,
                  reason: "terminated_by_parent",
                });
                const atMs = Date.now();
                bufferEvent("child_settled", childSlot, {
                  opId: opKey,
                  childId,
                  outcome: "terminated",
                  reason: "terminated_by_parent",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
              }
              if (execPromise) {
                await execPromise.catch(() => undefined);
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

    // Build `ctx.externalWorkflows` accessors (synchronous buffered start & channel send)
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
          return {
            idempotencyKey,
            channels: extChannels,
          };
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
            const idempotencyKey =
              extDef.identity.deriveIdempotencyKey(decodedId);
            return makeExternalHandle(idempotencyKey);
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

    // `ctx.join(handle, opts?)`
    const joinFn = async (
      handle: unknown,
      joinOpts?: JoinOptions,
    ): Promise<unknown> => {
      // Flush any buffered outbound channel sends / external starts BEFORE waiting!
      await flushBatch({ onlyIfDirty: true });

      const ctrl = getEntryControl(handle);
      if (!ctrl) {
        return Promise.resolve(handle as PromiseLike<unknown>);
      }

      if (!joinOpts || joinOpts.timeout === undefined) {
        ctrl.markConsumed();
        return ctrl.start();
      }

      // Bounded join with `{ timeout }`: does NOT cancel entry on timeout!
      const joinOpKey = nextOpKey();
      const histResolved = indexed.joinResolvedByOp.get(joinOpKey);
      if (histResolved) {
        if (histResolved.atMs > currentTimestampMs) {
          currentTimestampMs = histResolved.atMs;
        }
        if (localOpCounter >= maxLocalOp) {
          isLive = true;
        }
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
        const atMs = Date.now();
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
          Math.max(currentTimestampMs, Date.now()),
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
          clearTimeout(timer);
          combined.removeEventListener("abort", onAbort);
          unsubSettled();
          if (err !== undefined) {
            reject(err);
          } else {
            resolve(entryWon);
          }
        };

        const onAbort = () =>
          finish(false, new WorkflowYieldSignal("fenced_or_aborted"));
        const remMs = Math.max(0, deadlineMs - Date.now());
        const timer = setTimeout(() => finish(false), remMs);
        combined.addEventListener("abort", onAbort, { once: true });
        const unsubSettled = ctrl.onSettled(() => finish(true));
      });

      if (wonByEntry) {
        // Re-throw if entry failed with yield/halt error before marking resolved
        const errInfo = ctrl.getSettledError();
        if (errInfo.hasError) {
          throw errInfo.error;
        }
        const atMs = Date.now();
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

      const atMs = Math.max(Date.now(), deadlineMs);
      if (atMs > currentTimestampMs) currentTimestampMs = atMs;
      bufferEvent("join_resolved", null, {
        opId: joinOpKey,
        timedOut: true,
        atMs,
      });
      await flushBatch({ wakeAt: null });
      return { ok: false as const, status: "join_timeout" as const };
    };

    // `ctx.select(sources)`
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
          if (items.length > 0) {
            remaining.add(key);
          }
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
          if (items.length > 0) {
            remaining.add(key);
          }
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

        // Start any entries that weren't already started by an enclosing scope
        for (const item of allEntryItems) {
          item.control.start();
        }

        // Compute or restore deterministic deadline anchors for one-shot receives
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
            const anchor = Math.max(currentTimestampMs, Date.now());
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
        if (siblings.every((s) => s.yielded)) {
          remaining.delete(item.key);
        }
      };

      const buildEntryEvent = (item: SelectEntryItem, result: unknown) => {
        const ev: Record<string, unknown> = {
          key: item.key,
          result,
        };
        if (item.itemIndex !== undefined) {
          ev.index = item.itemIndex;
        }
        if (item.mapKey !== undefined) {
          ev.mapKey = item.mapKey;
        }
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

          // 1. Replay path: reproduce exact historical winning branch
          const histYield = indexed.selectYieldByOp.get(yieldOpKey);
          if (histYield) {
            if (histYield.atMs > currentTimestampMs) {
              currentTimestampMs = histYield.atMs;
            }
            if (localOpCounter >= maxLocalOp) {
              isLive = true;
            }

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

            // Channel event replay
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
            return {
              done: false,
              value: { key: br.key, message: decoded },
            };
          }

          // 2. Live path
          isLive = true;
          const waitStartedAtMs = Date.now();

          for (;;) {
            await checkDeadlineOrAbort(scopeAbortSignal);

            // 2a. Check if any unyielded entry is ALREADY settled
            const readyEntry = allEntryItems.find(
              (item) => !item.yielded && item.control.isSettled(),
            );
            if (readyEntry) {
              const errInfo = readyEntry.control.getSettledError();
              if (errInfo.hasError) {
                throw errInfo.error;
              }
              const result = readyEntry.control.getSettledValue();
              const atMs = Date.now();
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

            // 2b. Check active channel branches in DB atomically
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
                if (res.fenced) {
                  throw new WorkflowYieldSignal("fenced_or_aborted");
                }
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

              // 2c. Check expired one-shot channel deadlines
              const nowMs = Date.now();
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

            // 2d. Passivation check when ONLY waiting on channels (no live entries running)
            const activeEntries = allEntryItems.filter((item) => !item.yielded);
            if (
              activeEntries.length === 0 &&
              activeChannels.length > 0 &&
              effectiveEvictAfter !== undefined &&
              effectiveEvictAfter !== null &&
              Date.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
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
                if (res.fenced) {
                  throw new WorkflowYieldSignal("fenced_or_aborted");
                }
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

            // 2e. Wait until ANY active entry settles, a channel notification arrives,
            //     or the earliest deadline / poll interval fires!
            const earliestDeadline = activeChannels.reduce<number>(
              (min, b) =>
                b.oneShot && b.deadlineMs !== null
                  ? Math.min(min, b.deadlineMs)
                  : min,
              Number.POSITIVE_INFINITY,
            );
            const wfDeadlineMs =
              adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
            const pollStopMs =
              activeChannels.length > 0
                ? Date.now() + Math.max(20, channelPollIntervalMs)
                : Date.now() + Math.max(250, (leaseSeconds * 1000) / 2);
            const targetStopMs = Math.min(
              earliestDeadline,
              wfDeadlineMs,
              pollStopMs,
            );
            const waitMs = Math.max(0, targetStopMs - Date.now());

            await new Promise<void>((resolve, reject) => {
              let done = false;
              const unsubs: (() => void)[] = [];
              const combined = scopeAbortSignal
                ? AbortSignal.any([abortSignal, scopeAbortSignal])
                : abortSignal;

              const finish = (err?: unknown) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                combined.removeEventListener("abort", onAbort);
                for (const u of unsubs) {
                  u();
                }
                unsubs.length = 0;
                if (err !== undefined) {
                  reject(err);
                } else {
                  resolve();
                }
              };

              const onAbort = () =>
                finish(new WorkflowYieldSignal("fenced_or_aborted"));
              const timer = setTimeout(() => finish(), waitMs);
              combined.addEventListener("abort", onAbort, { once: true });

              for (const item of activeEntries) {
                unsubs.push(item.control.onSettled(() => finish()));
              }

              if (activeChannels.length > 0) {
                void channelHub
                  .subscribe(adapter.instanceId, () => finish())
                  .then((u) => {
                    if (done) {
                      u();
                    } else {
                      unsubs.push(u);
                    }
                  })
                  .catch(() => undefined);
              }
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

    // `ctx.scope(name, entries, callback)` -> returns `AwaitableEntry<R>`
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
        for (const fn of settledListeners) {
          fn();
        }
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

        // Start all entries concurrently!
        for (const ctrl of allControls) {
          ctrl.start();
        }

        let callbackYielded = false;
        try {
          return await callback(sctx, handles);
        } catch (err) {
          if (err instanceof WorkflowYieldSignal) {
            callbackYielded = true;
          }
          throw err;
        } finally {
          scopeRegistry.leaveChildScope(scopePath, name);
          // Do NOT cancel durable entries when unwinding for passivation or lease abort!
          if (!callbackYielded && !abortSignal.aborted) {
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
          if (execPromise) {
            await execPromise.catch(() => undefined);
          }
          for (const ctrl of activeControls) {
            if (!ctrl.isConsumed()) {
              await ctrl.cancelByScopeExit();
            }
          }
        },
        makeScopeHandle() {
          return wrapEntry(control);
        },
      };

      return wrapEntry(control);
    };

    // Combinator helpers built directly over `scopeFn` & `select`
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
          if (Array.isArray(v)) {
            assembled[k] = new Array(v.length);
          } else if (v instanceof Map) {
            assembled[k] = new Map<unknown, unknown>();
          }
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
        if (count <= 0) {
          return { ok: true as const, result: [] };
        }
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
        if (count <= 0) {
          return [];
        }
        const sctx = sctxRaw as {
          select(h: unknown): AsyncIterable<Record<string, unknown>>;
        };
        const completed: Record<string, unknown>[] = [];
        for await (const ev of sctx.select(handlesRaw)) {
          const outcome = classifyEntryOutcome(ev.result);
          if (outcome.ok) {
            completed.push(buildKeyedSuccess(ev, outcome.value));
            if (completed.length >= count) {
              return completed;
            }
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
          if (outcome.ok) {
            completed.push(buildKeyedSuccess(ev, outcome.value));
          }
        }
        return completed;
      });

    return {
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
      requests: {},
      queues: {},
      topics: {},
      schedules: {},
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

    return {
      kind: "completed",
      rawResult: storedResult,
      decodedResult: decodedWorkflowResult,
    };
  } catch (err) {
    let caughtErr: unknown = err;
    if (caughtErr instanceof WorkflowYieldSignal) {
      if (
        caughtErr.reason === "passivated" &&
        !caughtErr.alreadyReleasedLease &&
        !adapter.isChild
      ) {
        await flushBatch({
          releaseLease: true,
          wakeAt: caughtErr.wakeAt ?? FAR_FUTURE_WAKE_AT,
        }).catch(() => undefined);
      }
      if (adapter.deadlineAt && Date.now() >= adapter.deadlineAt.getTime()) {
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

    // Declared ExplicitError -> terminal `failed`
    if (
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

        await withCommitLock(async () => {
          const { events, commands } = drainBufferedToSequenced();
          await adapter.finalize({
            status: "failed",
            error: {
              type: explicitErr.code,
              code: explicitErr.code,
              message: explicitErr.message,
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
          message: explicitErr.message,
          details: validatedDetails,
        };
      } catch (validationFault) {
        caughtErr = validationFault;
      }
    }

    // Any other throw -> Execution Halt (`status = 'halted'`)
    const fault =
      caughtErr instanceof Error ? caughtErr : new Error(String(caughtErr));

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
        errorDetails:
          caughtErr instanceof ExplicitError
            ? { undeclaredCode: caughtErr.code, details: caughtErr.details }
            : undefined,
      });
    });

    return {
      kind: "halted",
      errorType: fault.name,
      errorMessage: fault.message,
    };
  }
}

// =============================================================================
// PUBLIC ENTRY POINT FOR `WorkflowEngine`
// =============================================================================

export interface RunClaimedWorkflowOptions<TRaw> {
  readonly backend: StorageBackend<TRaw>;
  readonly definition: TopLevelWorkflowDefinition;
  readonly snapshot: ClaimedWorkflowSnapshot;
  readonly executorId: string;
  readonly leaseSeconds: number;
  readonly channelPollIntervalMs?: number;
  readonly defaultEvictAfterSeconds?: number | null;
  readonly logger?: WorkflowLogger;
  readonly abortSignal: AbortSignal;
}

/**
 * Execute or resume one claimed root workflow instance through replay, I/O,
 * structured concurrency scopes, attached child workflows, external workflows,
 * passivation, halts, or terminal finalization.
 */
export async function runClaimedWorkflow<TRaw>(
  opts: RunClaimedWorkflowOptions<TRaw>,
): Promise<void> {
  const wfDef = opts.definition as unknown as RawRuntimeWorkflowDef;
  const { backend, snapshot } = opts;
  const channelHub = new ChannelNotificationHub(backend, wfDef.name);

  const rootAdapter: ExecutionInstanceAdapter = {
    isChild: false,
    instanceId: snapshot.id,
    rootDefinitionName: wfDef.name,
    rootWorkflowId: snapshot.id,
    rootExpectedLeaseEpoch: snapshot.leaseEpoch,
    definitionName: wfDef.name,
    idempotencyKey: snapshot.idempotencyKey,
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
        leaseSeconds: p.releaseLease ? null : opts.leaseSeconds,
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
        leaseSeconds: opts.leaseSeconds,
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
      wfDef,
      adapter: rootAdapter,
      channelHub,
      executorId: opts.executorId,
      leaseSeconds: opts.leaseSeconds,
      channelPollIntervalMs: opts.channelPollIntervalMs ?? 200,
      defaultEvictAfterSeconds: opts.defaultEvictAfterSeconds,
      logger: opts.logger,
      abortSignal: opts.abortSignal,
    });
  } finally {
    await channelHub.close();
  }
}
