import type {
  StepCompensationTerminalStatus,
  WorkflowId,
  WorkflowTerminalStatus,
} from "../../types";
import type {
  ClaimedChildWorkflowSnapshot,
  ClaimedStepCompensationSnapshot,
  StorageBackend,
} from "../../internal/storage-backend";
import { jsonClone, type MemoryTransaction } from "./store";
import {
  activeChild,
  activeComp,
  applyState,
  hasWatchRelevantEvents,
  leasedRoot,
  liveDescendantIds,
  replayHistory,
  resolveHaltsBefore,
  rootEpochMatches,
  setPendingHalts,
  storedError,
  type WorkflowOpsContext,
} from "./workflows-shared";
import {
  copyDate,
  isTerminalCompStatus,
  settledResult,
  type ChildRow,
  type CompRow,
  type InstanceState,
  type WorkflowTables,
} from "./workflows-tables";

export type WorkflowPrimitiveOpName =
  | "sendChannelMessage"
  | "readStreamOffset"
  | "checkEventSet"
  | "getAttributeSnapshot"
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

function childSnapshot(
  t: WorkflowTables,
  row: ChildRow,
): ClaimedChildWorkflowSnapshot {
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

function compSnapshot(
  t: WorkflowTables,
  row: CompRow,
): ClaimedStepCompensationSnapshot {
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

export function createWorkflowPrimitiveOps(
  ctx: WorkflowOpsContext,
): Pick<StorageBackend<MemoryTransaction>, WorkflowPrimitiveOpName> {
  const {
    store,
    tables,
    notifyWatch,
    scheduleWake,
    insertEvents,
    insertHalt,
    resolvePrimitiveTarget,
    sendChannel,
    executeOutboundCommands,
    isUnowned,
    queueSignal,
    applyCompSkip,
  } = ctx;

  return {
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
      return resolved.isTerminal
        ? { ok: false, status: "never" }
        : { ok: false, status: "not_set", instanceId: resolved.instanceId };
    },

    async checkEventSet(raw, target, eventName) {
      await store.enter(raw);
      const resolved = resolvePrimitiveTarget(target);
      if (!resolved) return { ok: false, status: "not_found" };
      if (resolved.events[eventName] === true) return { ok: true, status: "set" };
      return resolved.isTerminal
        ? { ok: false, status: "never" }
        : { ok: false, status: "not_set", instanceId: resolved.instanceId };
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
      return resolved.isTerminal
        ? { ok: false, status: "never" }
        : { ok: false, status: "not_set", instanceId: resolved.instanceId };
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
