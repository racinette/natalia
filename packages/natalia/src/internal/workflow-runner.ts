import type { TopLevelWorkflowDefinition, WorkflowLogger } from "../types";
import { SYSTEM_CLOCK, type RuntimeClock } from "./clock";
import { DEFAULT_FALLBACK_INTERVAL_MS } from "./event-loop";
import {
  buildWorkflowDefinitionLookup,
  type RawRuntimeWorkflowDef,
} from "./saga-helpers";
import type { ClaimedWorkflowSnapshot, StorageBackend } from "./storage-backend";
import { ChannelNotificationHub } from "./workflow-runner/channel-hub";
import { executeWorkflowInstance } from "./workflow-runner/execute-instance";
import type { ExecutionInstanceAdapter } from "./workflow-runner/signals";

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

  let hasCommittedLiveEvents = snapshot.lastSeq > 0;
  const mayHaveNestedInstances =
    Boolean(
      wfDef.childWorkflows && Object.keys(wfDef.childWorkflows).length > 0,
    ) ||
    Object.values(wfDef.steps ?? {}).some(
      (step) => step.compensation !== undefined,
    ) ||
    snapshot.history.some(
      (ev) =>
        ev.kind === "child_dispatched" ||
        ev.kind === "compensation_settled" ||
        (ev.kind === "step_attempt_started" &&
          Boolean(
            (ev.payload as { readonly compensable?: boolean } | null)
              ?.compensable,
          )),
    );
  let mayHaveExternalLinks =
    Boolean(
      wfDef.externalWorkflows &&
        Object.keys(wfDef.externalWorkflows).length > 0,
    ) || snapshot.history.some((ev) => ev.kind === "outbound_command");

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
    commitBatch: (p) => {
      if (p.newEvents.length > 0) hasCommittedLiveEvents = true;
      if (p.outboundCommands?.some((c) => c.kind === "start_external")) {
        mayHaveExternalLinks = true;
      }
      return backend.commitWorkflowBatch({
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
      });
    },
    tryPopChannel: (p) => {
      hasCommittedLiveEvents = true;
      if (p.outboundCommands?.some((c) => c.kind === "start_external")) {
        mayHaveExternalLinks = true;
      }
      return backend.tryPopChannelAndCommitBatch({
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
      });
    },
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
        mayHaveNestedInstances,
        mayHaveExternalLinks:
          mayHaveExternalLinks ||
          (p.outboundCommands?.some((c) => c.kind === "start_external") ??
            false),
        mayHaveLiveEvents: hasCommittedLiveEvents,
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
      fallbackIntervalMs:
        opts.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS,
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
