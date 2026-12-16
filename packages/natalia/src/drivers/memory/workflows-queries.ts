import type {
  CompensationBlockRow,
  HaltRecord,
  WorkflowId,
  WorkflowRow,
} from "../../types";
import type { BackendQuerySpec, StorageBackend } from "../../internal/storage-backend";
import { countRows, queryRows, type MemoryTransaction } from "./store";
import {
  finishRow,
  newestFirst,
  oldestFirst,
  type HaltOwner,
  type WorkflowOpsContext,
  type WorkflowRef,
} from "./workflows-shared";
import {
  childToPublic,
  compToPublic,
  haltToPublic,
  rootArchiveToPublic,
  rootLiveToPublic,
  type HaltRow,
} from "./workflows-tables";

export type WorkflowQueryOpName =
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
  | "countStepCompensations";

export function createWorkflowQueryOps(
  ctx: WorkflowOpsContext,
): Pick<StorageBackend<MemoryTransaction>, WorkflowQueryOpName> {
  const { store, tables, resolveWorkflowId } = ctx;

  function rootRows(definitionName: string): WorkflowRow[] {
    const t = tables(definitionName);
    return [
      ...[...t.live.values()].map((r) => rootLiveToPublic(definitionName, r)),
      ...[...t.archive.values()].map((r) => rootArchiveToPublic(definitionName, r)),
    ];
  }

  function rootRowById(
    definitionName: string,
    id: string,
  ): WorkflowRow | undefined {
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

  function haltRows(
    workflowDefinitionName: string,
    owner: HaltOwner,
  ): HaltRecord[] {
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

  return {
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
  };
}
