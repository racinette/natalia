import type {
  ChannelSendResult,
  CompensationBlockRow,
  HaltRecord,
  HaltStatus,
  StepCompensationTerminalStatus,
  WorkflowId,
  WorkflowRow,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "../../types";
import type {
  BackendQuerySpec,
  ClaimedChildWorkflowSnapshot,
  ClaimedStepCompensationSnapshot,
  ClaimedWorkflowSnapshot,
  PrimitivePlaneTarget,
  StorageBackend,
  StorageSchemaCatalog,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
  WorkflowStartRecordInput,
  WorkflowStartTime,
  WorkflowStartRecordResult,
  WorkflowInboxSignal,
} from "../../internal/storage-backend";
import {
  MEMORY_CHANNELS,
  countRows,
  jsonClone,
  projectRow,
  queryRows,
  type MemoryStore,
  type MemoryTransaction,
} from "./store";
import { dueOnceAll, earliestAfter } from "./messaging-shared";
import {
  childToPublic,
  compToPublic,
  copyDate,
  detachRow,
  haltToPublic,
  isTerminalCompStatus,
  isTerminalWorkflowStatus,
  rootArchiveToPublic,
  rootLiveToPublic,
  settledResult,
  workflowTables,
  type Archived,
  type ChildRow,
  type CompRow,
  type CompSkip,
  type HaltRow,
  type InboxEntry,
  type InstanceState,
  type RootArchiveRow,
  type RootLiveRow,
  type StoredError,
  type WorkflowTables,
} from "./workflows-tables";

type WorkflowOpName =
  | "startWorkflow"
  | "fetchWorkflowRowByKey"
  | "fetchWorkflowRowById"
  | "findWorkflows"
  | "countWorkflows"
  | "fetchChildWorkflowRow"
  | "findChildWorkflows"
  | "countChildWorkflows"
  | "findExternalLineageWorkflows"
  | "countExternalLineageWorkflows"
  | "fetchHaltRow"
  | "findHalts"
  | "countHalts"
  | "fetchStepCompensationRow"
  | "findStepCompensations"
  | "countStepCompensations"
  | "subscribeEngineWakeup"
  | "subscribeWorkflowSettlement"
  | "requeueHaltedWorkflows"
  | "expireOverdueWorkflows"
  | "claimEligibleWorkflows"
  | "commitWorkflowBatch"
  | "releaseWorkflowLease"
  | "renewWorkflowLease"
  | "haltWorkflow"
  | "finalizeWorkflow"
  | "applyWorkflowInbox"
  | "signalWorkflowTerminate"
  | "fetchWorkflowWaitSnapshot"
  | "sendChannelMessage"
  | "readStreamOffset"
  | "checkEventSet"
  | "getAttributeSnapshot"
  | "subscribePrimitiveWatch"
  | "subscribeWorkflowChannel"
  | "tryPopChannelAndCommitBatch"
  | "upsertChildWorkflow"
  | "commitChildWorkflowBatch"
  | "haltChildWorkflow"
  | "finalizeChildWorkflow"
  | "terminateChildWorkflow"
  | "upsertStepCompensation"
  | "commitStepCompensationBatch"
  | "haltStepCompensation"
  | "finalizeStepCompensation"
  | "skipStepCompensation";

export type WorkflowOps = Pick<StorageBackend<MemoryTransaction>, WorkflowOpName>;

type FieldsMask = Readonly<Record<string, true | undefined>>;

interface WorkflowRef {
  readonly id?: string;
  readonly idempotencyKey?: string;
}

interface HaltOwner {
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
  readonly compId?: string;
}

interface StateInput {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
}

interface HaltErrorInput {
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: unknown;
}

interface ResolvedPrimitiveTarget {
  readonly isTerminal: boolean;
  readonly instanceId: string;
  readonly rootWorkflowId: string | null;
  readonly rootDefinitionName: string;
  readonly attributes: Record<string, unknown>;
  readonly events: Record<string, boolean>;
}

// =============================================================================
// PURE HELPERS
// =============================================================================

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface CreatedRow {
  readonly id: string;
  readonly createdAt: Date;
}

/** `ORDER BY created_at DESC, id ASC` */
function newestFirst(a: CreatedRow, b: CreatedRow): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || compareIds(a.id, b.id);
}

/** `ORDER BY created_at ASC, id ASC` */
function oldestFirst(a: CreatedRow, b: CreatedRow): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || compareIds(a.id, b.id);
}

function finishRow<T extends object>(row: T, fields?: FieldsMask): Partial<T> {
  return detachRow(projectRow(row, fields));
}

function hasWatchRelevantEvents(events: readonly WorkflowNewEventInput[]): boolean {
  return events.some(
    (ev) =>
      ev.kind === "stream_written" ||
      ev.kind === "event_set" ||
      ev.kind === "attribute_set",
  );
}

function applyState(row: InstanceState, input: StateInput): void {
  row.attributes = jsonClone(input.attributes) as Record<string, unknown>;
  row.events = jsonClone(input.events) as Record<string, boolean>;
  row.patches = jsonClone(input.patches) as Record<string, boolean>;
}

function storedError(
  error: StoredError | null | undefined,
): StoredError | null {
  return error ? jsonClone(error) : null;
}

/** Row matching `id = $1 AND lease_epoch = $2 AND lease_owner IS NOT NULL`. */
function leasedRoot(
  t: WorkflowTables,
  workflowId: string,
  leaseEpoch: number,
): RootLiveRow | undefined {
  const row = t.live.get(workflowId);
  return row && row.leaseEpoch === leaseEpoch && row.leaseOwner !== null
    ? row
    : undefined;
}

/** Sub-instance fencing only checks the root's `lease_epoch`. */
function rootEpochMatches(
  t: WorkflowTables,
  workflowId: string,
  leaseEpoch: number,
): boolean {
  return t.live.get(workflowId)?.leaseEpoch === leaseEpoch;
}

function findLiveRoot(t: WorkflowTables, ref: WorkflowRef): RootLiveRow | undefined {
  const id = ref.id ? ref.id : t.idByKey.get(ref.idempotencyKey ?? "");
  return id === undefined ? undefined : t.live.get(id);
}

function findArchivedRoot(
  t: WorkflowTables,
  ref: WorkflowRef,
): RootArchiveRow | undefined {
  const id = ref.id ? ref.id : t.idByKey.get(ref.idempotencyKey ?? "");
  return id === undefined ? undefined : t.archive.get(id);
}

/** Live children below `parentIds`, at any depth (the recursive CTEs). */
function liveDescendantIds(
  t: WorkflowTables,
  parentIds: readonly string[],
): string[] {
  const found: string[] = [];
  let frontier = new Set(parentIds);
  while (frontier.size > 0) {
    const next = new Set<string>();
    for (const child of t.childrenLive.values()) {
      if (frontier.has(child.parentId)) {
        found.push(child.id);
        next.add(child.id);
      }
    }
    frontier = next;
  }
  return found;
}

/**
 * Walk up the live child chain and return the first `parent_id` that is not
 * itself a live child (the root workflow id, or a compensation block id for
 * children spawned by a compensation block).
 */
function owningRootIdForChild(t: WorkflowTables, childId: string): string | null {
  let current = t.childrenLive.get(childId);
  while (current) {
    const parent = t.childrenLive.get(current.parentId);
    if (!parent) return current.parentId;
    current = parent;
  }
  return null;
}

function replayHistory(t: WorkflowTables, instanceId: string): WorkflowReplayEvent[] {
  const events = t.eventsLive.get(instanceId) ?? [];
  return [...events]
    .sort((a, b) => a.seq - b.seq)
    .map((ev) => ({
      seq: ev.seq,
      kind: ev.kind,
      slot: ev.slot,
      payload: jsonClone(ev.payload),
      createdAt: new Date(ev.createdAt),
    }));
}

function setPendingHalts(
  t: WorkflowTables,
  matches: (halt: HaltRow) => boolean,
  status: HaltStatus,
  at: Date,
): void {
  for (const halt of t.haltsLive) {
    if (halt.status === "pending" && matches(halt)) {
      halt.status = status;
      halt.updatedAt = new Date(at);
    }
  }
}

/** Resolve pending halts the instance has replayed past (`after_step_id < newLastSeq`). */
function resolveHaltsBefore(
  t: WorkflowTables,
  owner: (halt: HaltRow) => boolean,
  newLastSeq: number,
  at: Date,
): void {
  setPendingHalts(
    t,
    (h) => owner(h) && (h.afterStepId === null || h.afterStepId < newLastSeq),
    "resolved",
    at,
  );
}

function archiveRoot(
  t: WorkflowTables,
  row: RootLiveRow,
  outcome: {
    readonly finishedAt: Date;
    readonly status: WorkflowTerminalStatus;
    readonly result: unknown;
    readonly resultDefined: boolean;
    readonly error: StoredError | null;
    readonly terminationReason: WorkflowTerminationReason | null;
  },
): RootArchiveRow {
  const at = (status: WorkflowTerminalStatus): Date | null =>
    outcome.status === status ? new Date(outcome.finishedAt) : null;
  const archived: RootArchiveRow = {
    finishedAt: new Date(outcome.finishedAt),
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    status: outcome.status,
    result: outcome.result,
    resultDefined: outcome.resultDefined,
    error: outcome.error,
    terminationReason: outcome.terminationReason,
    seed: row.seed,
    args: row.args,
    metadata: row.metadata,
    attributes: row.attributes,
    events: row.events,
    patches: row.patches,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: at("completed"),
    failedAt: at("failed"),
    terminatedAt: at("terminated"),
    scheduledAt: row.scheduledAt,
    deadlineAt: row.deadlineAt,
  };
  t.live.delete(row.id);
  t.inbox.delete(row.id);
  t.archive.set(row.id, archived);
  return archived;
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

/**
 * Delete archived workflow rows older than the workflow's numeric `retention`
 * (seconds), at most `batchSize` per table. Returns the total rows deleted.
 */
export function sweepExpiredWorkflowRows(
  store: MemoryStore,
  catalog: StorageSchemaCatalog,
  batchSize: number,
): number {
  const nowMs = store.nowMs();
  let total = 0;

  for (const wf of catalog.workflowsByName.values()) {
    const retention = wf.retention;
    if (typeof retention !== "number" || retention <= 0) continue;
    const cutoffMs = nowMs - retention * 1000;
    const t = workflowTables(store, wf.name);

    const takeExpired = <T extends { finishedAt: Date }>(
      rows: Iterable<T>,
      budget: number,
    ): Set<T> => {
      const expired = new Set<T>();
      for (const row of rows) {
        if (expired.size >= budget) break;
        if (row.finishedAt.getTime() < cutoffMs) expired.add(row);
      }
      return expired;
    };
    const sweepMap = <T extends { finishedAt: Date; id: string }>(
      rows: Map<string, T>,
    ): Set<T> => {
      const expired = takeExpired(rows.values(), batchSize);
      for (const row of expired) rows.delete(row.id);
      total += expired.size;
      return expired;
    };

    for (const row of sweepMap(t.archive)) {
      if (t.idByKey.get(row.idempotencyKey) === row.id) {
        t.idByKey.delete(row.idempotencyKey);
      }
    }

    let eventBudget = batchSize;
    for (const [instanceId, events] of t.eventsArchive) {
      if (eventBudget <= 0) break;
      const expired = takeExpired(events, eventBudget);
      if (expired.size === 0) continue;
      eventBudget -= expired.size;
      total += expired.size;
      if (expired.size === events.length) {
        t.eventsArchive.delete(instanceId);
      } else {
        t.eventsArchive.set(
          instanceId,
          events.filter((ev) => !expired.has(ev)),
        );
      }
    }

    sweepMap(t.childrenArchive);

    const expiredLinks = takeExpired(t.linksArchive, batchSize);
    t.linksArchive = t.linksArchive.filter((l) => !expiredLinks.has(l));
    total += expiredLinks.size;

    sweepMap(t.compArchive);

    const expiredHalts = takeExpired(t.haltsArchive, batchSize);
    t.haltsArchive = t.haltsArchive.filter((h) => !expiredHalts.has(h));
    total += expiredHalts.size;
  }

  return total;
}

// =============================================================================
// WORKFLOW OPERATIONS
// =============================================================================

export function createWorkflowOps(store: MemoryStore): WorkflowOps {
  const tables = (definitionName: string): WorkflowTables =>
    workflowTables(store, definitionName);

  const notifyEngine = (payload: string): void => {
    store.notify(MEMORY_CHANNELS.engine, payload);
  };
  const notifyWatch = (rootDefinitionName: string, instanceId: string): void => {
    store.notify(MEMORY_CHANNELS.workflowWatch(rootDefinitionName), instanceId);
  };
  /** Wake the engine once a parked root's `wake_at` is reached (virtual clocks only). */
  const scheduleWake = (
    definitionName: string,
    workflowId: string,
    wakeAt: Date | null,
  ): void => {
    store.notifyAt(
      wakeAt,
      MEMORY_CHANNELS.engine,
      `wake:${definitionName}:${workflowId}`,
    );
  };

  // ---------------------------------------------------------------------------
  // SHARED WRITE HELPERS
  // ---------------------------------------------------------------------------

  function resolveWorkflowId(
    definitionName: string,
    ref: WorkflowRef,
  ): string | undefined {
    // An explicit id is trusted as-is, exactly like the PostgreSQL backend.
    if (ref.id) return ref.id;
    if (!ref.idempotencyKey) return undefined;
    return tables(definitionName).idByKey.get(ref.idempotencyKey);
  }

  function startWorkflowRecord(
    input: WorkflowStartRecordInput,
  ): WorkflowStartRecordResult {
    const t = tables(input.definitionName);
    const existingId = t.idByKey.get(input.idempotencyKey);
    if (existingId !== undefined) {
      // Live or archived: the key is taken either way.
      return {
        id: existingId as WorkflowId,
        idempotencyKey: input.idempotencyKey,
        created: false,
      };
    }

    const id = store.newId();
    const now = store.now();
    const at = (time: WorkflowStartTime | null): Date | null =>
      time === null
        ? null
        : time instanceof Date
          ? new Date(time)
          : new Date(now.getTime() + time.secondsFromNow * 1000);
    const scheduledAt = at(input.scheduledAt);
    const deadlineAt = at(input.deadlineAt);
    t.live.set(id, {
      id,
      idempotencyKey: input.idempotencyKey,
      status: "pending",
      sigtermRequested: false,
      leaseOwner: null,
      leaseEpoch: 0,
      leaseExpiresAt: null,
      wakeAt: scheduledAt ? new Date(scheduledAt) : new Date(now),
      wakeRequested: false,
      lastSeq: 0,
      seed: input.seed,
      args: jsonClone(input.args),
      metadata: jsonClone(input.metadata),
      attributes: {},
      events: {},
      patches: {},
      createdAt: now,
      startedAt: null,
      scheduledAt,
      deadlineAt,
    });
    t.idByKey.set(input.idempotencyKey, id);

    const startPayload = `start:${input.definitionName}:${id}`;
    notifyEngine(startPayload);
    if (scheduledAt && scheduledAt.getTime() > now.getTime()) {
      store.notifyAt(scheduledAt, MEMORY_CHANNELS.engine, startPayload);
    }
    store.notifyAt(
      deadlineAt,
      MEMORY_CHANNELS.engine,
      `deadline:${input.definitionName}:${id}`,
    );

    return { id: id as WorkflowId, idempotencyKey: input.idempotencyKey, created: true };
  }

  function wakeWorkflow(
    definitionName: string,
    workflowId: string,
    payload: string,
  ): void {
    const row = tables(definitionName).live.get(workflowId);
    if (row && row.status === "running") {
      if (row.leaseOwner === null) row.wakeAt = store.now();
      row.wakeRequested = row.leaseOwner !== null;
    }
    notifyEngine(payload);
  }

  function insertEvents(
    t: WorkflowTables,
    instanceId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): void {
    if (newEvents.length === 0) return;
    let list = t.eventsLive.get(instanceId);
    if (!list) {
      list = [];
      t.eventsLive.set(instanceId, list);
    }
    const nowMs = store.nowMs();
    for (const ev of newEvents) {
      list.push({
        seq: ev.seq,
        kind: ev.kind,
        slot: ev.slot ?? null,
        payload: jsonClone(ev.payload),
        createdAt: new Date(nowMs),
      });
    }
  }

  function insertHalt(
    t: WorkflowTables,
    owner: { readonly workflowId: string; readonly compId: string | null },
    afterStepId: number,
    error: HaltErrorInput,
  ): void {
    const now = store.now();
    // An owner has at most one pending halt: halting again, as a replay of
    // the same fault does, records the latest error on it.
    const pending = t.haltsLive.find(
      (h) =>
        h.status === "pending" &&
        (owner.compId !== null
          ? h.compId === owner.compId
          : h.workflowId === owner.workflowId && h.compId === null),
    );
    if (pending) {
      pending.afterStepId = afterStepId;
      pending.errorType = error.errorType;
      pending.errorMessage = error.errorMessage;
      pending.errorStacktrace = error.errorStacktrace;
      pending.errorDetails = jsonClone(error.errorDetails);
      pending.updatedAt = new Date(now);
      return;
    }

    // Halt ids are numbered per owner: `MAX(id) + 1` over the owner's live halts.
    const siblings = t.haltsLive.filter((h) =>
      owner.compId !== null
        ? h.compId === owner.compId
        : h.workflowId === owner.workflowId,
    );
    t.haltsLive.push({
      id: siblings.reduce((max, h) => Math.max(max, h.id), 0) + 1,
      workflowId: owner.workflowId,
      compId: owner.compId,
      afterStepId,
      status: "pending",
      errorType: error.errorType,
      errorMessage: error.errorMessage,
      errorStacktrace: error.errorStacktrace,
      errorDetails: jsonClone(error.errorDetails),
      createdAt: now,
      updatedAt: new Date(now),
    });
  }

  function pushChannelMessage(
    rootDefinitionName: string,
    targetId: string,
    channel: string,
    payload: unknown,
  ): void {
    const t = tables(rootDefinitionName);
    let queue = t.channels.get(targetId);
    if (!queue) {
      queue = [];
      t.channels.set(targetId, queue);
    }
    queue.push({
      seq: store.nextSeq(`wf_channel_seq:${rootDefinitionName}`),
      channel,
      payload: jsonClone(payload),
    });
  }

  /**
   * Archive everything hanging off a root workflow that has just been moved to
   * the archive (`moveLiveWorkflowChildrenToArchive`).
   */
  function archiveWorkflowSubtree(
    definitionName: string,
    workflowId: string,
    finishedAt: Date,
    terminated: boolean,
  ): void {
    const t = tables(definitionName);
    const withFinishedAt = <T extends object>(row: T): Archived<T> => ({
      ...row,
      finishedAt: new Date(finishedAt),
    });

    const compIds = [...t.compLive.values()]
      .filter((c) => c.workflowId === workflowId)
      .map((c) => c.id);
    const childIds = liveDescendantIds(t, [workflowId, ...compIds]);
    const allIds = new Set([workflowId, ...compIds, ...childIds]);

    for (const childId of childIds) {
      const child = t.childrenLive.get(childId);
      if (!child) continue;
      t.childrenLive.delete(childId);
      if (!isTerminalWorkflowStatus(child.status)) {
        child.status = "terminated";
        child.terminationReason = "terminated_by_parent";
        child.terminatedAt = new Date(finishedAt);
      }
      t.childrenArchive.set(childId, withFinishedAt(child));
    }

    // Only workflow/child halts are settled here; pending halts of
    // compensation blocks are archived as they are.
    setPendingHalts(
      t,
      (h) => allIds.has(h.workflowId) && h.compId === null,
      terminated ? "abandoned" : "resolved",
      finishedAt,
    );
    if (terminated) {
      store.link("cancelRequestsOwnedBy")(workflowId, finishedAt);
    }

    for (const id of allIds) {
      const events = t.eventsLive.get(id);
      if (events) {
        t.eventsLive.delete(id);
        const archived = t.eventsArchive.get(id) ?? [];
        archived.push(...events.map(withFinishedAt));
        t.eventsArchive.set(id, archived);
      }
      t.channels.delete(id);
    }

    const keptHalts: HaltRow[] = [];
    for (const halt of t.haltsLive) {
      if (allIds.has(halt.workflowId)) {
        t.haltsArchive.push(withFinishedAt(halt));
      } else {
        keptHalts.push(halt);
      }
    }
    t.haltsLive = keptHalts;

    const keptLinks = [];
    for (const link of t.linksLive) {
      if (allIds.has(link.workflowId)) {
        t.linksArchive.push(withFinishedAt(link));
      } else {
        keptLinks.push(link);
      }
    }
    t.linksLive = keptLinks;

    for (const comp of [...t.compLive.values()]) {
      if (allIds.has(comp.workflowId)) {
        t.compLive.delete(comp.id);
        t.compArchive.set(comp.id, withFinishedAt(comp));
      }
    }

    notifyWatch(definitionName, workflowId);
    for (const childId of childIds) {
      notifyWatch(definitionName, childId);
    }
  }

  function resolvePrimitiveTarget(
    target: PrimitivePlaneTarget,
  ): ResolvedPrimitiveTarget | undefined {
    if (target.kind === "workflow") {
      const t = tables(target.definitionName);
      const row = findLiveRoot(t, target) ?? findArchivedRoot(t, target);
      if (!row) return undefined;
      return {
        isTerminal: !t.live.has(row.id),
        instanceId: row.id,
        rootWorkflowId: row.id,
        rootDefinitionName: target.definitionName,
        attributes: row.attributes,
        events: row.events,
      };
    }

    if (target.kind === "child") {
      const t = tables(target.parentDefinitionName);
      const filterByParent =
        target.childSlot !== "" &&
        (target.parentId !== undefined ||
          target.parentIdempotencyKey !== undefined);
      let matches = (child: ChildRow): boolean => child.id === target.childId;
      if (filterByParent) {
        const parentId = resolveWorkflowId(target.parentDefinitionName, {
          id: target.parentId,
          idempotencyKey: target.parentIdempotencyKey,
        });
        if (!parentId) return undefined;
        matches = (child) =>
          child.id === target.childId &&
          child.parentId === parentId &&
          child.parentIsComp === target.parentIsComp &&
          child.childSlot === target.childSlot;
      }

      const live = t.childrenLive.get(target.childId);
      if (live && matches(live)) {
        // Terminated/settled children stay in the live table until the root finalizes.
        const isTerminal = isTerminalWorkflowStatus(live.status);
        return {
          isTerminal,
          instanceId: live.id,
          rootWorkflowId: isTerminal ? null : owningRootIdForChild(t, live.id),
          rootDefinitionName: target.parentDefinitionName,
          attributes: live.attributes,
          events: live.events,
        };
      }
      const archived = t.childrenArchive.get(target.childId);
      if (archived && matches(archived)) {
        return {
          isTerminal: true,
          instanceId: archived.id,
          rootWorkflowId: null,
          rootDefinitionName: target.parentDefinitionName,
          attributes: archived.attributes,
          events: archived.events,
        };
      }
      return undefined;
    }

    const t = tables(target.workflowDefinitionName);
    const live = t.compLive.get(target.compId);
    const comp = live ?? t.compArchive.get(target.compId);
    if (!comp) return undefined;
    return {
      isTerminal: live ? isTerminalCompStatus(live.status) : true,
      instanceId: comp.id,
      rootWorkflowId: comp.workflowId,
      rootDefinitionName: target.workflowDefinitionName,
      attributes: comp.attributes,
      events: comp.events,
    };
  }

  function sendChannel(
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): ChannelSendResult {
    const resolved = resolvePrimitiveTarget(target);
    if (!resolved) return { ok: false, status: "not_found" };
    // Terminal instances accept the send as a no-op.
    if (resolved.isTerminal) return { ok: true, status: "sent" };

    pushChannelMessage(
      resolved.rootDefinitionName,
      resolved.instanceId,
      channel,
      payload,
    );
    if (resolved.rootWorkflowId) {
      wakeWorkflow(
        resolved.rootDefinitionName,
        resolved.rootWorkflowId,
        `ch:${resolved.rootDefinitionName}:${resolved.rootWorkflowId}`,
      );
    }
    store.notify(
      MEMORY_CHANNELS.workflowChannel(resolved.rootDefinitionName),
      resolved.instanceId,
    );
    return { ok: true, status: "sent" };
  }

  function executeOutboundCommands(
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): void {
    if (!commands) return;
    for (const cmd of commands) {
      switch (cmd.kind) {
        case "start_external": {
          const started = startWorkflowRecord({
            definitionName: cmd.targetDefinitionName,
            idempotencyKey: cmd.idempotencyKey,
            args: cmd.args,
            metadata: cmd.metadata,
            scheduledAt: cmd.scheduledAt,
            deadlineAt: cmd.deadlineAt,
            seed: cmd.seed,
          });
          tables(cmd.callerRootDefinitionName).linksLive.push({
            workflowId: cmd.callerWorkflowId,
            slot: cmd.slot,
            targetDefinitionName: cmd.targetDefinitionName,
            targetIdempotencyKey: cmd.idempotencyKey,
            targetWorkflowId: started.id,
            createdAt: store.now(),
          });
          break;
        }
        case "channel_send_external":
          sendChannel(
            {
              kind: "workflow",
              definitionName: cmd.targetDefinitionName,
              idempotencyKey: cmd.targetIdempotencyKey,
            },
            cmd.channel,
            cmd.payload,
          );
          break;
        case "channel_send_child": {
          // Enqueue unless the child is known to be terminal. A child that does
          // not exist yet still gets the message: parent-to-child sends may run
          // ahead of the child's first upsert.
          const t = tables(cmd.rootDefinitionName);
          const live = t.childrenLive.get(cmd.childId);
          const settled = live
            ? isTerminalWorkflowStatus(live.status)
            : t.childrenArchive.has(cmd.childId);
          if (!settled) {
            pushChannelMessage(
              cmd.rootDefinitionName,
              cmd.childId,
              cmd.channel,
              cmd.payload,
            );
            store.notify(
              MEMORY_CHANNELS.workflowChannel(cmd.rootDefinitionName),
              cmd.childId,
            );
          }
          break;
        }
        case "queue_enqueue":
          store.link("enqueueQueueMessage")(cmd);
          break;
        case "topic_publish":
          store.link("publishTopicRecord")(cmd);
          break;
        case "schedule_create":
          store.link("createScheduleRecord")({
            scheduleName: cmd.scheduleName,
            idempotencyKey: cmd.idempotencyKey,
            params: cmd.params,
            metadata: cmd.metadata,
            expression: cmd.expression,
            timezone: cmd.timezone,
            nextTickAt: cmd.nextTickAt,
          });
          break;
        case "schedule_pause":
          store.link("pauseScheduleRecord")(cmd.scheduleName, cmd.idempotencyKey);
          break;
        case "schedule_resume":
          store.link("resumeScheduleRecord")(
            cmd.scheduleName,
            cmd.idempotencyKey,
            cmd.nextTickAt,
          );
          break;
        case "schedule_delete":
          store.link("deleteScheduleRecord")(cmd.scheduleName, cmd.idempotencyKey);
          break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // OPERATOR QUERY HELPERS (mapped rows still share state — `finishRow` detaches)
  // ---------------------------------------------------------------------------

  function rootRows(definitionName: string): WorkflowRow[] {
    const t = tables(definitionName);
    return [
      ...[...t.live.values()].map((r) => rootLiveToPublic(definitionName, r)),
      ...[...t.archive.values()].map((r) => rootArchiveToPublic(definitionName, r)),
    ];
  }

  function rootRowById(definitionName: string, id: string): WorkflowRow | undefined {
    const t = tables(definitionName);
    const live = t.live.get(id);
    if (live) return rootLiveToPublic(definitionName, live);
    const archived = t.archive.get(id);
    return archived ? rootArchiveToPublic(definitionName, archived) : undefined;
  }

  function childRows(
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
  ): WorkflowRow[] {
    const t = tables(parentDefinitionName);
    return [...t.childrenLive.values(), ...t.childrenArchive.values()]
      .filter(
        (c) =>
          c.parentId === parentId &&
          c.parentIsComp === parentIsComp &&
          c.childSlot === childSlot,
      )
      .map(childToPublic);
  }

  function lineageRows(
    callerDefinitionName: string,
    callerKey: WorkflowRef,
    slot: string,
    targetDefinitionName: string,
  ): WorkflowRow[] {
    const callerId = resolveWorkflowId(callerDefinitionName, callerKey);
    if (!callerId) return [];
    const caller = tables(callerDefinitionName);
    const targetIds = new Set<string>();
    for (const link of [...caller.linksLive, ...caller.linksArchive]) {
      if (link.workflowId === callerId && link.slot === slot) {
        targetIds.add(link.targetWorkflowId);
      }
    }
    if (targetIds.size === 0) return [];
    return rootRows(targetDefinitionName).filter((r) => targetIds.has(r.id));
  }

  function haltRows(workflowDefinitionName: string, owner: HaltOwner): HaltRecord[] {
    const t = tables(workflowDefinitionName);
    let matches: (halt: HaltRow) => boolean;
    if (owner.compId) {
      matches = (h) => h.compId === owner.compId;
    } else {
      const workflowId = resolveWorkflowId(workflowDefinitionName, {
        id: owner.workflowId,
        idempotencyKey: owner.idempotencyKey,
      });
      if (!workflowId) return [];
      matches = (h) => h.workflowId === workflowId && h.compId === null;
    }
    return [...t.haltsLive, ...t.haltsArchive].filter(matches).map(haltToPublic);
  }

  /** Matching compensation blocks (insertion-ordered) → owning workflow definition. */
  function stepCompRows(
    workflowDefinitionNames: readonly string[],
    stepName: string,
    parentFilter: WorkflowRef | undefined,
  ): Map<CompensationBlockRow<unknown>, string> {
    const out = new Map<CompensationBlockRow<unknown>, string>();
    let workflowId: string | undefined;
    const soleName =
      workflowDefinitionNames.length === 1 ? workflowDefinitionNames[0] : undefined;
    // As in PostgreSQL, the parent filter only applies to a single definition.
    if (parentFilter && soleName !== undefined) {
      workflowId = resolveWorkflowId(soleName, parentFilter);
      if (!workflowId) return out;
    }
    for (const wfName of workflowDefinitionNames) {
      const t = tables(wfName);
      for (const comp of [...t.compLive.values(), ...t.compArchive.values()]) {
        if (comp.stepName !== stepName) continue;
        if (workflowId !== undefined && comp.workflowId !== workflowId) continue;
        out.set(compToPublic(comp), wfName);
      }
    }
    return out;
  }

  function findRoots(
    rows: readonly WorkflowRow[],
    query: BackendQuerySpec,
  ): { id: WorkflowId; idempotencyKey: string; row: Partial<WorkflowRow> }[] {
    return queryRows(rows, query, newestFirst).map((row) => ({
      id: row.id,
      idempotencyKey: row.idempotencyKey ?? "",
      row: query.fields ? finishRow(row, query.fields) : {},
    }));
  }

  // ---------------------------------------------------------------------------
  // SUB-INSTANCE SNAPSHOTS
  // ---------------------------------------------------------------------------

  function childSnapshot(t: WorkflowTables, row: ChildRow): ClaimedChildWorkflowSnapshot {
    return {
      id: row.id,
      parentId: row.parentId,
      childSlot: row.childSlot,
      definitionName: row.definitionName,
      status: row.status,
      lastSeq: row.lastSeq,
      seed: row.seed,
      args: jsonClone(row.args),
      metadata: jsonClone(row.metadata),
      result: jsonClone(settledResult(row.result, row.resultDefined)),
      resultDefined: row.resultDefined,
      error: storedError(row.error),
      terminationReason: row.terminationReason,
      attributes: jsonClone(row.attributes),
      events: jsonClone(row.events),
      patches: jsonClone(row.patches),
      createdAt: new Date(row.createdAt),
      startedAt: new Date(row.startedAt ?? row.createdAt),
      scheduledAt: copyDate(row.scheduledAt),
      deadlineAt: copyDate(row.deadlineAt),
      history: replayHistory(t, row.id),
    };
  }

  function compSnapshot(t: WorkflowTables, row: CompRow): ClaimedStepCompensationSnapshot {
    return {
      id: row.id,
      workflowId: row.workflowId as WorkflowId,
      stepName: row.stepName,
      status: row.status,
      lastSeq: row.lastSeq,
      args: jsonClone(row.args),
      result: jsonClone(settledResult(row.result, row.resultDefined)),
      resultDefined: row.resultDefined,
      info: jsonClone(row.info) ?? null,
      attributes: jsonClone(row.attributes),
      events: jsonClone(row.events),
      patches: jsonClone(row.patches),
      createdAt: new Date(row.createdAt),
      startedAt: new Date(row.startedAt ?? row.createdAt),
      history: replayHistory(t, row.id),
    };
  }

  /** Live child that can still be written to (`status NOT IN` terminal). */
  function activeChild(t: WorkflowTables, childId: string): ChildRow | undefined {
    const child = t.childrenLive.get(childId);
    return child && !isTerminalWorkflowStatus(child.status) ? child : undefined;
  }

  /** Live compensation block that can still be written to. */
  function activeComp(t: WorkflowTables, compId: string): CompRow | undefined {
    const comp = t.compLive.get(compId);
    return comp && !isTerminalCompStatus(comp.status) ? comp : undefined;
  }

  // ---------------------------------------------------------------------------
  // INBOX: signals for root workflows someone holds
  // ---------------------------------------------------------------------------

  /** Whether nobody holds a live root workflow: its lease is free. */
  function isUnowned(row: RootLiveRow): boolean {
    return (
      row.leaseOwner === null ||
      (row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() <= store.nowMs())
    );
  }

  /** Leave a signal for the owner of a held root workflow, and tell engines. */
  function queueSignal(definitionName: string, row: RootLiveRow, entry: InboxEntry): void {
    const t = tables(definitionName);
    let list = t.inbox.get(row.id);
    if (!list) {
      list = [];
      t.inbox.set(row.id, list);
    }
    list.push(entry);
    notifyEngine(`inbox:${definitionName}:${row.id}`);
  }

  /** Ask the engine to unwind a root workflow; its pending halt will not be resolved by a patch. */
  function applySigterm(t: WorkflowTables, row: RootLiveRow): void {
    setPendingHalts(
      t,
      (h) => h.workflowId === row.id && h.compId === null,
      "abandoned",
      store.now(),
    );
    row.sigtermRequested = true;
    row.status = "running";
    row.wakeAt = store.now();
  }

  /** Archive a root workflow and everything it owns as terminated by a signal. */
  function applySigkill(definitionName: string, row: RootLiveRow): void {
    const finishedAt = store.now();
    archiveRoot(tables(definitionName), row, {
      finishedAt,
      status: "terminated",
      result: undefined,
      resultDefined: false,
      error: null,
      terminationReason: "terminated_by_signal",
    });
    archiveWorkflowSubtree(definitionName, row.id, finishedAt, true);
    store.notify(
      MEMORY_CHANNELS.workflowSettlement(definitionName),
      row.idempotencyKey,
    );
    notifyEngine(`abort:${definitionName}:${row.id}`);
  }

  /**
   * Settle an unfinished compensation block as skipped with the given result,
   * terminate the children it spawned and wake its root workflow if parked.
   * Returns whether the block was still unfinished.
   */
  function applyCompSkip(definitionName: string, skip: CompSkip): boolean {
    const t = tables(definitionName);
    const comp = activeComp(t, skip.compId);
    if (!comp || comp.stepName !== skip.stepName) return false;

    const now = store.now();
    comp.status = "skipped";
    comp.result = jsonClone(skip.result);
    comp.resultDefined = skip.resultDefined;
    comp.skippedAt = now;
    setPendingHalts(t, (h) => h.compId === skip.compId, "skipped", now);
    t.channels.delete(skip.compId);

    // Terminate any active children spawned by this compensation block.
    for (const childId of liveDescendantIds(t, [skip.compId])) {
      const child = activeChild(t, childId);
      if (child) {
        child.status = "terminated";
        child.terminationReason = "terminated_by_parent";
        child.terminatedAt = new Date(now);
      }
    }

    // Wake the owning root, even if it halted waiting on this block.
    const root = t.live.get(comp.workflowId);
    if (root && (root.status === "halted" || root.leaseOwner === null)) {
      root.status = "running";
      root.wakeAt = new Date(now);
      notifyEngine(`wake:${definitionName}:${root.id}`);
    }

    notifyWatch(definitionName, skip.compId);
    return true;
  }

  /**
   * Apply, as the owner of a root workflow, the signals waiting in its inbox,
   * in arrival order, and empty it. Returns the signals that took effect; a
   * `sigkill` that took effect is the last.
   */
  function applyInbox(definitionName: string, row: RootLiveRow): WorkflowInboxSignal[] {
    const t = tables(definitionName);
    const entries = t.inbox.get(row.id) ?? [];
    t.inbox.delete(row.id);
    const applied: WorkflowInboxSignal[] = [];
    for (const entry of entries) {
      if (entry.kind === "sigterm") {
        applySigterm(t, row);
        applied.push({ kind: "sigterm" });
      } else if (entry.kind === "sigkill") {
        applySigkill(definitionName, row);
        applied.push({ kind: "sigkill" });
        return applied;
      } else if (applyCompSkip(definitionName, entry.skip)) {
        applied.push({ kind: "comp_skip", compId: entry.skip.compId });
      }
    }
    return applied;
  }

  // ---------------------------------------------------------------------------
  // LINKS
  // ---------------------------------------------------------------------------

  store.links.startWorkflowRecord = startWorkflowRecord;
  store.links.wakeWorkflow = wakeWorkflow;
  store.links.resolveWorkflowId = resolveWorkflowId;

  // ---------------------------------------------------------------------------
  // BACKEND METHODS
  // ---------------------------------------------------------------------------

  return {
    // --- Root workflows ------------------------------------------------------

    async startWorkflow(raw, input) {
      await store.enter(raw);
      return startWorkflowRecord(input);
    },

    async fetchWorkflowRowByKey(raw, definitionName, idempotencyKey, fields) {
      await store.enter(raw);
      const id = tables(definitionName).idByKey.get(idempotencyKey);
      const row = id === undefined ? undefined : rootRowById(definitionName, id);
      return row ? finishRow(row, fields) : undefined;
    },

    async fetchWorkflowRowById(raw, definitionName, workflowId, fields) {
      await store.enter(raw);
      const row = rootRowById(definitionName, workflowId);
      return row ? finishRow(row, fields) : undefined;
    },

    async findWorkflows(raw, definitionName, query) {
      await store.enter(raw);
      return findRoots(rootRows(definitionName), query);
    },

    async countWorkflows(raw, definitionName, where) {
      await store.enter(raw);
      return countRows(rootRows(definitionName), where);
    },

    // --- Attached child workflows --------------------------------------------

    async fetchChildWorkflowRow(
      raw,
      parentDefinitionName,
      parentId,
      parentIsComp,
      childSlot,
      childId,
      fields,
    ) {
      await store.enter(raw);
      const row = childRows(
        parentDefinitionName,
        parentId,
        parentIsComp,
        childSlot,
      ).find((r) => r.id === childId);
      return row ? finishRow(row, fields) : undefined;
    },

    async findChildWorkflows(
      raw,
      parentDefinitionName,
      parentId,
      parentIsComp,
      childSlot,
      query,
    ) {
      await store.enter(raw);
      const rows = childRows(parentDefinitionName, parentId, parentIsComp, childSlot);
      return queryRows(rows, query, oldestFirst).map((row) => ({
        id: row.id,
        row: query.fields ? finishRow(row, query.fields) : {},
      }));
    },

    async countChildWorkflows(
      raw,
      parentDefinitionName,
      parentId,
      parentIsComp,
      childSlot,
      where,
    ) {
      await store.enter(raw);
      return countRows(
        childRows(parentDefinitionName, parentId, parentIsComp, childSlot),
        where,
      );
    },

    // --- External workflow lineage -------------------------------------------

    async findExternalLineageWorkflows(
      raw,
      callerDefinitionName,
      callerWorkflowKey,
      slot,
      targetDefinitionName,
      query,
    ) {
      await store.enter(raw);
      return findRoots(
        lineageRows(callerDefinitionName, callerWorkflowKey, slot, targetDefinitionName),
        query,
      );
    },

    async countExternalLineageWorkflows(
      raw,
      callerDefinitionName,
      callerWorkflowKey,
      slot,
      targetDefinitionName,
      where,
    ) {
      await store.enter(raw);
      return countRows(
        lineageRows(callerDefinitionName, callerWorkflowKey, slot, targetDefinitionName),
        where,
      );
    },

    // --- Halts ---------------------------------------------------------------

    async fetchHaltRow(raw, workflowDefinitionName, owner, haltId, fields) {
      await store.enter(raw);
      const row = haltRows(workflowDefinitionName, owner).find((h) => h.id === haltId);
      return row ? finishRow(row, fields) : undefined;
    },

    async findHalts(raw, workflowDefinitionName, owner, query) {
      await store.enter(raw);
      const rows = haltRows(workflowDefinitionName, owner);
      return queryRows(rows, query, (a, b) => a.id - b.id).map((row) => ({
        id: row.id,
        row: query.fields ? finishRow(row, query.fields) : {},
      }));
    },

    async countHalts(raw, workflowDefinitionName, owner, where) {
      await store.enter(raw);
      return countRows(haltRows(workflowDefinitionName, owner), where);
    },

    // --- Step compensation blocks --------------------------------------------

    async fetchStepCompensationRow(
      raw,
      workflowDefinitionNames,
      stepName,
      compId,
      parentFilter,
      fields,
    ) {
      await store.enter(raw);
      const rows = stepCompRows(workflowDefinitionNames, stepName, parentFilter);
      for (const [row, workflowDefinitionName] of rows) {
        if (row.id === compId) {
          return { workflowDefinitionName, row: finishRow(row, fields) };
        }
      }
      return undefined;
    },

    async findStepCompensations(
      raw,
      workflowDefinitionNames,
      stepName,
      query,
      parentFilter,
    ) {
      await store.enter(raw);
      const rows = stepCompRows(workflowDefinitionNames, stepName, parentFilter);
      return queryRows([...rows.keys()], query, newestFirst).map((row) => ({
        id: row.id,
        workflowDefinitionName: rows.get(row) ?? "",
        row: query.fields ? finishRow(row, query.fields) : {},
      }));
    },

    async countStepCompensations(
      raw,
      workflowDefinitionNames,
      stepName,
      where,
      parentFilter,
    ) {
      await store.enter(raw);
      const rows = stepCompRows(workflowDefinitionNames, stepName, parentFilter);
      return countRows([...rows.keys()], where);
    },

    // --- Runtime: subscriptions ----------------------------------------------
    // Subscriptions do not go through `store.enter`: they touch no table state,
    // and waiting for an open operator transaction could deadlock a caller
    // that subscribes from inside it.

    subscribeEngineWakeup(callback) {
      return store.subscribe(MEMORY_CHANNELS.engine, callback);
    },

    subscribeWorkflowSettlement(definitionName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.workflowSettlement(definitionName),
        callback,
      );
    },

    subscribePrimitiveWatch(rootDefinitionName, callback) {
      return store.subscribe(MEMORY_CHANNELS.workflowWatch(rootDefinitionName), callback);
    },

    subscribeWorkflowChannel(rootDefinitionName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.workflowChannel(rootDefinitionName),
        callback,
      );
    },

    // --- Runtime: root workflow lifecycle ------------------------------------

    async requeueHaltedWorkflows(definitionName) {
      await store.enter();
      const t = tables(definitionName);
      // A halted root is held by nobody; children and compensation blocks of
      // a root an engine holds are left to that engine.
      const nowMs = store.nowMs();
      const owned = new Set<string>();
      for (const row of t.live.values()) {
        if (row.leaseOwner !== null && (row.leaseExpiresAt?.getTime() ?? 0) > nowMs) {
          owned.add(row.id);
        }
      }
      for (const comp of t.compLive.values()) {
        if (owned.has(comp.workflowId)) owned.add(comp.id);
      }
      for (let grew = true; grew; ) {
        grew = false;
        for (const child of t.childrenLive.values()) {
          if (!owned.has(child.id) && owned.has(child.parentId)) {
            owned.add(child.id);
            grew = true;
          }
        }
      }
      for (const child of t.childrenLive.values()) {
        if (child.status === "halted" && !owned.has(child.id)) child.status = "running";
      }
      for (const comp of t.compLive.values()) {
        if (comp.status === "halted" && !owned.has(comp.workflowId)) comp.status = "running";
      }
      let requeued = 0;
      for (const row of t.live.values()) {
        if (row.status !== "halted") continue;
        row.status = "running";
        row.wakeAt = store.now();
        row.leaseOwner = null;
        row.leaseExpiresAt = null;
        requeued++;
      }
      return requeued;
    },

    async expireOverdueWorkflows(definitionName) {
      await store.enter();
      const t = tables(definitionName);
      const finishedAt = store.now();
      // A workflow an engine holds is ended by that engine when its
      // deadline passes.
      const overdue = [...t.live.values()].filter(
        (row) =>
          row.deadlineAt !== null &&
          row.deadlineAt.getTime() <= finishedAt.getTime() &&
          (row.status === "pending" || row.status === "running") &&
          (row.leaseOwner === null ||
            row.leaseExpiresAt === null ||
            row.leaseExpiresAt.getTime() <= finishedAt.getTime()),
      );
      for (const row of overdue) {
        archiveRoot(t, row, {
          finishedAt,
          status: "terminated",
          result: undefined,
          resultDefined: false,
          error: null,
          terminationReason: "deadline_exceeded",
        });
        archiveWorkflowSubtree(definitionName, row.id, finishedAt, true);
        store.notify(
          MEMORY_CHANNELS.workflowSettlement(definitionName),
          row.idempotencyKey,
        );
      }
      return overdue.map((row) => row.id);
    },

    async claimEligibleWorkflows(definitionName, executorId, leaseSeconds, limit) {
      await store.enter();
      if (limit <= 0) return [];
      const t = tables(definitionName);
      const nowMs = store.nowMs();
      const due = (at: Date | null): boolean => at === null || at.getTime() <= nowMs;
      const candidates = [...t.live.values()]
        .filter(
          (row) =>
            (row.status === "pending" || row.status === "running") &&
            (due(row.wakeAt) || t.inbox.has(row.id)) &&
            due(row.leaseExpiresAt) &&
            (row.deadlineAt === null || row.deadlineAt.getTime() > nowMs),
        )
        .sort(
          (a, b) =>
            (a.wakeAt ?? a.createdAt).getTime() - (b.wakeAt ?? b.createdAt).getTime() ||
            a.createdAt.getTime() - b.createdAt.getTime(),
        )
        .slice(0, limit);

      return candidates.flatMap((row): ClaimedWorkflowSnapshot[] => {
        row.status = "running";
        row.leaseOwner = executorId;
        row.wakeRequested = false;
        row.leaseEpoch += 1;
        row.leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000);
        const applied = applyInbox(definitionName, row);
        if (applied.some((signal) => signal.kind === "sigkill")) return [];
        const startedAt = row.startedAt ?? new Date(nowMs);
        row.startedAt = startedAt;
        return [{
          id: row.id as WorkflowId,
          definitionName,
          idempotencyKey: row.idempotencyKey,
          sigtermRequested: row.sigtermRequested,
          leaseEpoch: row.leaseEpoch,
          lastSeq: row.lastSeq,
          seed: row.seed,
          args: jsonClone(row.args),
          metadata: jsonClone(row.metadata),
          attributes: jsonClone(row.attributes),
          events: jsonClone(row.events),
          patches: jsonClone(row.patches),
          createdAt: new Date(row.createdAt),
          startedAt: new Date(startedAt),
          scheduledAt: copyDate(row.scheduledAt),
          deadlineAt: copyDate(row.deadlineAt),
          history: replayHistory(t, row.id),
        }];
      });
    },

    async releaseWorkflowLease(definitionName, workflowId, expectedLeaseEpoch) {
      await store.enter();
      const row = leasedRoot(tables(definitionName), workflowId, expectedLeaseEpoch);
      if (!row) return;
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
      row.wakeAt = store.now();
      row.wakeRequested = false;
      notifyEngine(`release:${definitionName}:${workflowId}`);
    },

    async renewWorkflowLease(definitionName, workflowId, expectedLeaseEpoch, leaseSeconds) {
      await store.enter();
      const row = leasedRoot(tables(definitionName), workflowId, expectedLeaseEpoch);
      if (!row) return false;
      row.leaseExpiresAt = new Date(store.nowMs() + leaseSeconds * 1000);
      return true;
    },

    async commitWorkflowBatch(input) {
      await store.enter();
      const t = tables(input.definitionName);
      const row = leasedRoot(t, input.workflowId, input.expectedLeaseEpoch);
      if (!row) return false;

      const now = store.now();
      row.lastSeq = input.newLastSeq;
      row.leaseOwner = input.leaseOwner;
      row.leaseExpiresAt =
        input.leaseOwner !== null && input.leaseSeconds !== null
          ? new Date(now.getTime() + input.leaseSeconds * 1000)
          : null;
      row.wakeAt = copyDate(input.wakeAt);
      if (input.leaseOwner === null) {
        if (row.wakeRequested) row.wakeAt = now;
        row.wakeRequested = false;
      }
      applyState(row, input);

      insertEvents(t, input.workflowId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      resolveHaltsBefore(
        t,
        (h) => h.workflowId === input.workflowId && h.compId === null,
        input.newLastSeq,
        now,
      );
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.definitionName, input.workflowId);
      }
      scheduleWake(input.definitionName, input.workflowId, input.wakeAt);
      return true;
    },

    async haltWorkflow(input) {
      await store.enter();
      const t = tables(input.definitionName);
      const row = leasedRoot(t, input.workflowId, input.expectedLeaseEpoch);
      if (!row) return false;

      // Signals that arrived while it ran are applied before it lets go:
      // a halted workflow is claimed by nobody, so none would see them.
      const applied = applyInbox(input.definitionName, row);
      if (applied.some((signal) => signal.kind === "sigkill")) return false;

      // The block it would halt on was skipped first, or the workflow is to
      // unwind: carry on instead.
      const blockedOn =
        input.blockedOnCompId == null ? undefined : t.compLive.get(input.blockedOnCompId);
      const unblocked =
        applied.some((signal) => signal.kind === "sigterm") ||
        (blockedOn !== undefined && blockedOn.status !== "halted");

      row.status = unblocked ? "running" : "halted";
      row.lastSeq = input.lastSeq;
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
      row.wakeAt = unblocked ? store.now() : null;
      applyState(row, input);

      insertEvents(t, input.workflowId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      if (unblocked) {
        notifyEngine(`wake:${input.definitionName}:${input.workflowId}`);
        return true;
      }
      insertHalt(t, { workflowId: input.workflowId, compId: null }, input.lastSeq, input);
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.definitionName, input.workflowId);
      }
      return true;
    },

    async finalizeWorkflow(input) {
      await store.enter();
      const t = tables(input.definitionName);
      const row = leasedRoot(t, input.workflowId, input.expectedLeaseEpoch);
      if (!row) return false;

      const finishedAt = store.now();
      applyState(row, input);
      archiveRoot(t, row, {
        finishedAt,
        status: input.status,
        result: jsonClone(input.result),
        resultDefined: Boolean(input.resultDefined),
        error: storedError(input.error),
        terminationReason: input.terminationReason ?? null,
      });

      insertEvents(t, input.workflowId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      archiveWorkflowSubtree(
        input.definitionName,
        input.workflowId,
        finishedAt,
        input.status === "terminated",
      );
      store.notify(
        MEMORY_CHANNELS.workflowSettlement(input.definitionName),
        input.idempotencyKey,
      );
      return true;
    },

    async applyWorkflowInbox(definitionName, workflowId, expectedLeaseEpoch) {
      await store.enter();
      const row = leasedRoot(tables(definitionName), workflowId, expectedLeaseEpoch);
      return row ? applyInbox(definitionName, row) : [];
    },

    async signalWorkflowTerminate(raw, definitionName, target, signalKind) {
      await store.enter(raw);
      const t = tables(definitionName);
      const live = findLiveRoot(t, target);

      if (live) {
        if (!isUnowned(live)) {
          queueSignal(
            definitionName,
            live,
            signalKind === "sigkill" ? { kind: "sigkill" } : { kind: "sigterm" },
          );
          return { status: "signalled" };
        }
        // SIGTERM on a workflow that has started (or halted) asks the engine to
        // unwind it; an untouched pending workflow is terminated on the spot.
        const untouched = live.status === "pending" && live.lastSeq === 0;
        if (signalKind === "sigterm" && !untouched) {
          applySigterm(t, live);
          notifyEngine(`sigterm:${definitionName}:${live.id}`);
        } else {
          applySigkill(definitionName, live);
        }
        return { status: "terminated" };
      }

      const archived = findArchivedRoot(t, target);
      if (archived) {
        return { status: "already_terminal", current: archived.status };
      }
      return { status: "not_found" };
    },

    async fetchWorkflowWaitSnapshot(raw, definitionName, target) {
      await store.enter(raw);
      const t = tables(definitionName);
      const live = findLiveRoot(t, target);
      if (live) {
        return {
          state: "live",
          id: live.id as WorkflowId,
          idempotencyKey: live.idempotencyKey,
        };
      }
      const archived = findArchivedRoot(t, target);
      if (archived) {
        return {
          state: "terminal",
          id: archived.id as WorkflowId,
          idempotencyKey: archived.idempotencyKey,
          status: archived.status,
          result: jsonClone(settledResult(archived.result, archived.resultDefined)),
          resultDefined: archived.resultDefined,
          error: storedError(archived.error),
          terminationReason: archived.terminationReason,
        };
      }
      return { state: "not_found" };
    },

    // --- Instance I/O primitive plane ----------------------------------------

    async sendChannelMessage(raw, target, channel, payload) {
      await store.enter(raw);
      return sendChannel(target, channel, payload);
    },

    async readStreamOffset(raw, target, streamName, offset) {
      await store.enter(raw);
      const resolved = resolvePrimitiveTarget(target);
      if (!resolved) return { ok: false, status: "not_found" };

      const t = tables(resolved.rootDefinitionName);
      const written = [
        ...(t.eventsLive.get(resolved.instanceId) ?? []),
        ...(t.eventsArchive.get(resolved.instanceId) ?? []),
      ].find((ev) => {
        if (ev.kind !== "stream_written" || ev.slot !== streamName) return false;
        const payload = ev.payload as { readonly offset?: unknown } | null | undefined;
        return Number(payload?.offset) === offset;
      });
      if (written) {
        const payload = (written.payload ?? {}) as {
          readonly isUndefined?: unknown;
          readonly data?: unknown;
        };
        const data = payload.isUndefined === true ? undefined : jsonClone(payload.data);
        return { ok: true, status: "read", data, offset };
      }
      return { ok: false, status: resolved.isTerminal ? "never" : "not_set" };
    },

    async checkEventSet(raw, target, eventName) {
      await store.enter(raw);
      const resolved = resolvePrimitiveTarget(target);
      if (!resolved) return { ok: false, status: "not_found" };
      if (resolved.events[eventName] === true) return { ok: true, status: "set" };
      return { ok: false, status: resolved.isTerminal ? "never" : "not_set" };
    },

    async getAttributeSnapshot(raw, target, attrName, afterVersion) {
      await store.enter(raw);
      const resolved = resolvePrimitiveTarget(target);
      if (!resolved) return { ok: false, status: "not_found" };

      const entry = resolved.attributes[attrName] as
        | {
            readonly version?: unknown;
            readonly value?: unknown;
            readonly isUndefined?: unknown;
          }
        | null
        | undefined;
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.version === "number" &&
        (afterVersion === undefined || entry.version > afterVersion)
      ) {
        return {
          ok: true,
          status: "ok",
          value: entry.isUndefined === true ? undefined : jsonClone(entry.value),
          version: entry.version,
        };
      }
      return { ok: false, status: resolved.isTerminal ? "never" : "not_set" };
    },

    async tryPopChannelAndCommitBatch(input) {
      await store.enter();
      const target = input.target;
      const rootDefinitionName =
        target.kind === "workflow" ? target.definitionName : target.rootDefinitionName;
      const rootWorkflowId =
        target.kind === "workflow" ? target.workflowId : target.rootWorkflowId;
      const rootExpectedLeaseEpoch =
        target.kind === "workflow"
          ? target.expectedLeaseEpoch
          : target.rootExpectedLeaseEpoch;
      const instanceId =
        target.kind === "workflow"
          ? target.workflowId
          : target.kind === "child"
            ? target.childId
            : target.compId;

      const t = tables(rootDefinitionName);
      const root = leasedRoot(t, rootWorkflowId, rootExpectedLeaseEpoch);
      if (!root) return { fenced: true };

      const now = store.now();
      const atMs = now.getTime();
      const queue = t.channels.get(instanceId) ?? [];
      const msgIndex = queue.findIndex((m) => input.channels.includes(m.channel));
      const msg = msgIndex >= 0 ? queue[msgIndex] : undefined;

      // Build the caller's events before mutating anything, so a throwing
      // builder leaves the store untouched.
      const finalEvents = [...input.precedingEvents];
      let newLastSeq = input.currentSeq;
      if (msg) {
        newLastSeq += 1;
        finalEvents.push(
          input.buildConsumedEvent({
            seq: newLastSeq,
            channel: msg.channel,
            payload: msg.payload,
            payloadIsUndefined: msg.payload === undefined,
            atMs,
          }),
        );
      } else if (input.buildEmptyEvent) {
        newLastSeq += 1;
        finalEvents.push(input.buildEmptyEvent(atMs, newLastSeq));
      }

      if (msg) {
        queue.splice(msgIndex, 1);
        if (queue.length === 0) t.channels.delete(instanceId);
      }

      // Parking (only when nothing was received) releases the root's lease.
      const park = msg ? undefined : input.parkIfEmpty;
      root.leaseOwner = park ? null : input.leaseOwner;
      root.leaseExpiresAt =
        !park && input.leaseOwner !== null && input.leaseSeconds !== null
          ? new Date(atMs + input.leaseSeconds * 1000)
          : null;
      if (!msg) {
        root.wakeAt = park ? new Date(park.wakeAt) : null;
        if (park) {
          if (root.wakeRequested) root.wakeAt = new Date(atMs);
          root.wakeRequested = false;
        }
      } else if (target.kind === "workflow") {
        root.wakeAt = null;
      }

      const instance: InstanceState | undefined =
        target.kind === "workflow"
          ? root
          : target.kind === "child"
            ? t.childrenLive.get(instanceId)
            : t.compLive.get(instanceId);
      if (instance) {
        instance.lastSeq = newLastSeq;
        applyState(instance, input);
      }

      insertEvents(t, instanceId, finalEvents);
      executeOutboundCommands(input.outboundCommands);
      if (msg) {
        resolveHaltsBefore(
          t,
          (h) => h.workflowId === instanceId && h.compId === null,
          newLastSeq,
          now,
        );
      }
      if (hasWatchRelevantEvents(finalEvents)) {
        notifyWatch(rootDefinitionName, instanceId);
      }

      if (msg) {
        return {
          fenced: false,
          found: true,
          channel: msg.channel,
          payload: msg.payload,
          payloadIsUndefined: msg.payload === undefined,
          atMs,
          newLastSeq,
        };
      }
      if (park) {
        scheduleWake(rootDefinitionName, rootWorkflowId, park.wakeAt);
      }
      return {
        fenced: false,
        found: false,
        parked: park !== undefined,
        atMs,
        newLastSeq,
      };
    },

    // --- Attached child workflow lifecycle -----------------------------------

    async upsertChildWorkflow(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return null;
      }

      let row = t.childrenLive.get(input.childId);
      if (!row) {
        const now = store.now();
        row = {
          id: input.childId,
          parentId: input.parentId,
          parentIsComp: input.parentIsComp,
          childSlot: input.childSlot,
          definitionName: input.childDefinitionName,
          status: "running",
          lastSeq: 0,
          seed: input.seed,
          args: jsonClone(input.args),
          metadata: jsonClone(input.metadata),
          result: undefined,
          resultDefined: false,
          error: null,
          terminationReason: null,
          attributes: {},
          events: {},
          patches: {},
          createdAt: now,
          startedAt: new Date(now),
          completedAt: null,
          failedAt: null,
          terminatedAt: null,
          scheduledAt: copyDate(input.scheduledAt),
          deadlineAt: copyDate(input.deadlineAt),
        };
        t.childrenLive.set(row.id, row);
      }
      return childSnapshot(t, row);
    },

    async commitChildWorkflowBatch(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      const child = activeChild(t, input.childId);
      if (!child) return false;

      child.lastSeq = input.newLastSeq;
      applyState(child, input);

      insertEvents(t, input.childId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      resolveHaltsBefore(
        t,
        (h) => h.workflowId === input.childId && h.compId === null,
        input.newLastSeq,
        store.now(),
      );
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.rootDefinitionName, input.childId);
      }
      return true;
    },

    async haltChildWorkflow(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      const child = activeChild(t, input.childId);
      if (!child) return false;

      child.status = "halted";
      child.lastSeq = input.lastSeq;
      applyState(child, input);

      insertEvents(t, input.childId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      insertHalt(t, { workflowId: input.childId, compId: null }, input.lastSeq, input);
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.rootDefinitionName, input.childId);
      }
      return true;
    },

    async finalizeChildWorkflow(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      const child = activeChild(t, input.childId);
      if (!child) return false;

      // The settled child stays in the live table until its root finalizes.
      const now = store.now();
      const at = (status: WorkflowTerminalStatus): Date | null =>
        input.status === status ? new Date(now) : null;
      child.status = input.status;
      child.result = jsonClone(input.result);
      child.resultDefined = Boolean(input.resultDefined);
      child.error = storedError(input.error);
      child.terminationReason = input.terminationReason ?? null;
      child.completedAt = at("completed");
      child.failedAt = at("failed");
      child.terminatedAt = at("terminated");
      applyState(child, input);

      insertEvents(t, input.childId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      setPendingHalts(
        t,
        (h) => h.workflowId === input.childId && h.compId === null,
        input.status === "terminated" ? "abandoned" : "resolved",
        now,
      );
      t.channels.delete(input.childId);
      notifyWatch(input.rootDefinitionName, input.childId);
      return true;
    },

    async terminateChildWorkflow(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      if (!t.childrenLive.has(input.childId)) return true;

      const ids = [input.childId, ...liveDescendantIds(t, [input.childId])];
      const idSet = new Set(ids);
      const now = store.now();
      for (const id of ids) {
        const child = activeChild(t, id);
        if (child) {
          child.status = "terminated";
          child.terminationReason = input.reason;
          child.terminatedAt = new Date(now);
        }
        t.channels.delete(id);
      }
      setPendingHalts(
        t,
        (h) => idSet.has(h.workflowId) && h.compId === null,
        "abandoned",
        now,
      );
      for (const id of ids) {
        notifyWatch(input.rootDefinitionName, id);
      }
      return true;
    },

    // --- Step compensation block lifecycle -----------------------------------

    async upsertStepCompensation(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return null;
      }

      let row = t.compLive.get(input.compId);
      if (!row) {
        const now = store.now();
        row = {
          id: input.compId,
          workflowId: input.rootWorkflowId,
          stepName: input.stepName,
          status: "running",
          lastSeq: 0,
          args: jsonClone(input.args),
          result: undefined,
          resultDefined: false,
          info: jsonClone(input.info),
          attributes: {},
          events: {},
          patches: {},
          createdAt: now,
          startedAt: new Date(now),
          completedAt: null,
          haltedAt: null,
          skippedAt: null,
        };
        t.compLive.set(row.id, row);
      }
      return compSnapshot(t, row);
    },

    async commitStepCompensationBatch(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      const comp = activeComp(t, input.compId);
      if (!comp) return false;

      comp.lastSeq = input.newLastSeq;
      applyState(comp, input);

      insertEvents(t, input.compId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      resolveHaltsBefore(
        t,
        (h) => h.compId === input.compId,
        input.newLastSeq,
        store.now(),
      );
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.rootDefinitionName, input.compId);
      }
      return true;
    },

    async haltStepCompensation(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      const comp = activeComp(t, input.compId);
      if (!comp) return false;

      comp.status = "halted";
      comp.lastSeq = input.lastSeq;
      comp.haltedAt = store.now();
      applyState(comp, input);

      insertEvents(t, input.compId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      insertHalt(
        t,
        { workflowId: input.rootWorkflowId, compId: input.compId },
        input.lastSeq,
        input,
      );
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.rootDefinitionName, input.compId);
      }
      return true;
    },

    async finalizeStepCompensation(input) {
      await store.enter();
      const t = tables(input.rootDefinitionName);
      if (!rootEpochMatches(t, input.rootWorkflowId, input.rootExpectedLeaseEpoch)) {
        return false;
      }
      const comp = activeComp(t, input.compId);
      if (!comp) return false;

      const now = store.now();
      comp.status = "completed";
      comp.result = jsonClone(input.result);
      comp.resultDefined = Boolean(input.resultDefined);
      comp.completedAt = now;
      applyState(comp, input);

      insertEvents(t, input.compId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      setPendingHalts(t, (h) => h.compId === input.compId, "resolved", now);
      t.channels.delete(input.compId);
      notifyWatch(input.rootDefinitionName, input.compId);
      return true;
    },

    async skipStepCompensation(
      raw,
      workflowDefinitionNames,
      stepName,
      compId,
      result,
      resultDefined,
    ) {
      await store.enter(raw);
      for (const wfName of workflowDefinitionNames) {
        const t = tables(wfName);
        const live = t.compLive.get(compId);

        if (live && live.stepName === stepName) {
          if (isTerminalCompStatus(live.status)) {
            return {
              status: "already_terminal",
              current: live.status as StepCompensationTerminalStatus,
            };
          }

          // The owner of a held root workflow applies the skip itself.
          const skip = { compId, stepName, result, resultDefined };
          const root = t.live.get(live.workflowId);
          if (root && !isUnowned(root)) {
            queueSignal(wfName, root, { kind: "comp_skip", skip });
          } else {
            applyCompSkip(wfName, skip);
          }
          return { status: "skipped" };
        }

        const archived = t.compArchive.get(compId);
        if (archived && archived.stepName === stepName) {
          // Blocks archived with their root keep whatever status they had.
          return {
            status: "already_terminal",
            current: archived.status as StepCompensationTerminalStatus,
          };
        }
      }
      return { status: "not_found" };
    },
  };
}

/**
 * Drop every lease on live root workflows of `definitionName` and make them
 * claimable now, as if the executor that held them had crashed. Used when a
 * test harness loads an exported history into a fresh engine.
 */
export function releaseWorkflowLeases(
  store: MemoryStore,
  definitionName: string,
): void {
  const now = store.now();
  for (const row of workflowTables(store, definitionName).live.values()) {
    if (row.status === "halted") continue;
    row.leaseOwner = null;
    row.leaseExpiresAt = null;
    row.wakeAt = now;
  }
}

/**
 * When a workflow of `definitionName` next becomes claimable (its wake time
 * passed and no lease held) or reaches its deadline, after now.
 */
export function nextWorkflowDueAt(
  store: MemoryStore,
  definitionName: string,
  holder: string,
): Date | null {
  const now = store.nowMs();
  const times: (number | null)[] = [];
  for (const row of workflowTables(store, definitionName).live.values()) {
    if (row.status !== "pending" && row.status !== "running") continue;
    if (row.leaseOwner === holder && (row.leaseExpiresAt?.getTime() ?? 0) > now) continue;
    times.push(
      dueOnceAll(row.wakeAt?.getTime() ?? null, row.leaseExpiresAt?.getTime() ?? null),
      row.deadlineAt?.getTime() ?? null,
    );
  }
  return earliestAfter(now, times);
}
