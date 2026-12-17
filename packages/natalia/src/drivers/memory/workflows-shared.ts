import { MS_PER_SECOND } from "../../internal/clock";
import type {
  ChannelSendResult,
  HaltStatus,
  WorkflowId,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "../../types";
import type {
  PrimitivePlaneTarget,
  WorkflowInboxSignal,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
  WorkflowStartRecordInput,
  WorkflowStartRecordResult,
  WorkflowStartTime,
} from "../../internal/storage-backend";
import {
  MEMORY_CHANNELS,
  jsonClone,
  projectRow,
  type MemoryStore,
} from "./store";
import {
  detachRow,
  isTerminalCompStatus,
  isTerminalWorkflowStatus,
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

export type FieldsMask = Readonly<Record<string, true | undefined>>;

export interface WorkflowRef {
  readonly id?: string;
  readonly idempotencyKey?: string;
}

export interface HaltOwner {
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
  readonly compId?: string;
}

export interface StateInput {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
}

export interface HaltErrorInput {
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: unknown;
}

export interface ResolvedPrimitiveTarget {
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
export function newestFirst(a: CreatedRow, b: CreatedRow): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || compareIds(a.id, b.id);
}

/** `ORDER BY created_at ASC, id ASC` */
export function oldestFirst(a: CreatedRow, b: CreatedRow): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || compareIds(a.id, b.id);
}

export function finishRow<T extends object>(row: T, fields?: FieldsMask): Partial<T> {
  return detachRow(projectRow(row, fields));
}

export function hasWatchRelevantEvents(
  events: readonly WorkflowNewEventInput[],
): boolean {
  return events.some(
    (ev) =>
      ev.kind === "stream_written" ||
      ev.kind === "event_set" ||
      ev.kind === "attribute_set",
  );
}

export function applyState(row: InstanceState, input: StateInput): void {
  row.attributes = jsonClone(input.attributes) as Record<string, unknown>;
  row.events = jsonClone(input.events) as Record<string, boolean>;
  row.patches = jsonClone(input.patches) as Record<string, boolean>;
}

export function storedError(
  error: StoredError | null | undefined,
): StoredError | null {
  return error ? jsonClone(error) : null;
}

/** Row matching `id = $1 AND lease_epoch = $2 AND lease_owner IS NOT NULL`. */
export function leasedRoot(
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
export function rootEpochMatches(
  t: WorkflowTables,
  workflowId: string,
  leaseEpoch: number,
): boolean {
  return t.live.get(workflowId)?.leaseEpoch === leaseEpoch;
}

export function findLiveRoot(
  t: WorkflowTables,
  ref: WorkflowRef,
): RootLiveRow | undefined {
  const id = ref.id ? ref.id : t.idByKey.get(ref.idempotencyKey ?? "");
  return id === undefined ? undefined : t.live.get(id);
}

export function findArchivedRoot(
  t: WorkflowTables,
  ref: WorkflowRef,
): RootArchiveRow | undefined {
  const id = ref.id ? ref.id : t.idByKey.get(ref.idempotencyKey ?? "");
  return id === undefined ? undefined : t.archive.get(id);
}

/** Live children below `parentIds`, at any depth (the recursive CTEs). */
export function liveDescendantIds(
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

export function replayHistory(
  t: WorkflowTables,
  instanceId: string,
): WorkflowReplayEvent[] {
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

export function setPendingHalts(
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
export function resolveHaltsBefore(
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

export function archiveRoot(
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

/** Live child that can still be written to (`status NOT IN` terminal). */
export function activeChild(t: WorkflowTables, childId: string): ChildRow | undefined {
  const child = t.childrenLive.get(childId);
  return child && !isTerminalWorkflowStatus(child.status) ? child : undefined;
}

/** Live compensation block that can still be written to. */
export function activeComp(t: WorkflowTables, compId: string): CompRow | undefined {
  const comp = t.compLive.get(compId);
  return comp && !isTerminalCompStatus(comp.status) ? comp : undefined;
}

// =============================================================================
// SHARED WORKFLOW CONTEXT
// =============================================================================

export function createWorkflowContext(store: MemoryStore) {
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
          : new Date(now.getTime() + time.secondsFromNow * MS_PER_SECOND);
    const scheduledAt = at(input.scheduledAt);
    const deadlineAt = at(input.deadlineAt);
    t.live.set(id, {
      id,
      idempotencyKey: input.idempotencyKey,
      status: "pending",
      sigtermRequested: false,
      leaseOwner: null,
      leaseEpoch: 0,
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

  /** Whether no registered worker holds a live root workflow. */
  function isUnowned(row: RootLiveRow): boolean {
    return !store.holds(row.leaseOwner);
  }

  /** Leave a signal for the owner of a held root workflow, and tell engines. */
  function queueSignal(
    definitionName: string,
    row: RootLiveRow,
    entry: InboxEntry,
  ): void {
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
  function applyInbox(
    definitionName: string,
    row: RootLiveRow,
  ): WorkflowInboxSignal[] {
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

  store.links.startWorkflowRecord = startWorkflowRecord;
  store.links.wakeWorkflow = wakeWorkflow;
  store.links.resolveWorkflowId = resolveWorkflowId;

  return {
    store,
    tables,
    notifyEngine,
    notifyWatch,
    scheduleWake,
    resolveWorkflowId,
    startWorkflowRecord,
    wakeWorkflow,
    insertEvents,
    insertHalt,
    pushChannelMessage,
    archiveWorkflowSubtree,
    resolvePrimitiveTarget,
    sendChannel,
    executeOutboundCommands,
    isUnowned,
    queueSignal,
    applySigterm,
    applySigkill,
    applyCompSkip,
    applyInbox,
  };
}

export type WorkflowOpsContext = ReturnType<typeof createWorkflowContext>;
