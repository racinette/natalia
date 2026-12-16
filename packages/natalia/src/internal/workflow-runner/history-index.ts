import type {
  RequestCancellationReason,
  StepCancellationReason,
} from "../../types";
import {
  endStepAttemptRecord,
  runningStepAttempt,
  type MutableStepAttempt,
  type SerializedSagaRef,
  type StepAttemptEnding,
} from "../saga-helpers";
import type { WorkflowReplayEvent } from "../storage-backend";

// =============================================================================
// REPLAY HISTORY INDEXING
// =============================================================================

export interface IndexedOpHistory {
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

export function indexHistory(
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
