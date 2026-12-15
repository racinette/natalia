import type { WorkflowInboxSignal } from "natalia/driver";
import type { BackendContext } from "./context";
import { anyOf, jsonb, notify, now, run } from "./kysely";
import { workflowDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import {
  archiveAsTerminated,
  moveLiveWorkflowChildrenToArchive,
} from "./workflow-archive";

const TERMINAL_COMP_STATUSES = ["completed", "skipped"] as const;

/** A compensation block to settle as skipped, as an operator asked. */
export interface CompSkip {
  readonly compId: string;
  readonly stepName: string;
  readonly result: unknown;
  readonly resultDefined: boolean;
}

/**
 * Lock the live root workflow `workflowId`, waiting for any transaction that
 * has it, and say whether an engine holds it. Deciding under the lock whether
 * to apply a signal or leave it in the inbox means an owner that is letting go
 * of the row cannot miss the entry: either it finishes first and the caller
 * sees the row unowned, or it waits and then finds the entry. Returns nothing
 * when the workflow is no longer live.
 */
export async function lockLiveRoot<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
) {
  const res = await run(
    exec,
    workflowDb(ctx, definitionName)
      .selectFrom("live")
      .select((eb) => [
        "id",
        "status",
        "last_seq",
        eb
          .and([
            eb("lease_owner", "is not", null),
            eb("lease_expires_at", ">", now),
          ])
          .as("held"),
      ])
      .where("id", "=", workflowId)
      .forUpdate(),
  );
  return res.rows[0];
}

/**
 * Leave a signal in the inbox of a root workflow someone holds, and tell
 * engines so its owner applies it. Call it with the row locked by
 * {@link lockLiveRoot}. Returns `false`, leaving nothing, when the workflow is
 * no longer live.
 */
export async function queueWorkflowSignal<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
  kind: WorkflowInboxSignal["kind"],
  payload?: CompSkip,
): Promise<boolean> {
  const db = workflowDb(ctx, definitionName);
  const queued = await run(
    exec,
    db
      .insertInto("inbox")
      .columns(["workflow_id", "kind", "payload"])
      .expression(
        db
          .selectFrom("live")
          .select((eb) => [
            "id",
            eb.val(kind).as("kind"),
            jsonb(payload).as("payload"),
          ])
          .where("id", "=", workflowId),
      ),
  );
  if (queued.rowCount === 0) return false;
  await notify(exec, ctx.channels.engine, `inbox:${definitionName}:${workflowId}`);
  return true;
}

/** Ask the engine to unwind a root workflow; its pending halt will not be resolved by a patch. */
export async function applySigterm<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
): Promise<void> {
  const db = workflowDb(ctx, definitionName);
  await run(
    exec,
    db
      .updateTable("halts_live")
      .set({ status: "abandoned", updated_at: now })
      .where("workflow_id", "=", workflowId)
      .where("comp_id", "is", null)
      .where("status", "=", "pending"),
  );
  await run(
    exec,
    db
      .updateTable("live")
      .set({ sigterm_requested: true, status: "running", wake_at: now })
      .where("id", "=", workflowId),
  );
}

/** Archive a root workflow and everything it owns as terminated by a signal. */
export async function applySigkill<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
): Promise<boolean> {
  const db = workflowDb(ctx, definitionName);
  const moved = await run(
    exec,
    archiveAsTerminated(
      db,
      (eb) => eb("id", "=", workflowId),
      "terminated_by_signal",
      now,
    ),
  );
  const terminated = moved.rows[0];
  if (!terminated) return false;
  await moveLiveWorkflowChildrenToArchive(
    ctx,
    exec,
    definitionName,
    terminated.id,
    now,
    true,
  );
  await notify(
    exec,
    ctx.channels.workflowSettlement(definitionName),
    terminated.idempotency_key,
  );
  await notify(exec, ctx.channels.engine, `abort:${definitionName}:${terminated.id}`);
  return true;
}

/**
 * Settle an unfinished compensation block as skipped with the given result,
 * terminate the children it spawned and wake its root workflow if parked.
 * Returns whether the block was still unfinished.
 */
export async function applyCompSkip<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  skip: CompSkip,
): Promise<boolean> {
  const db = workflowDb(ctx, definitionName);
  const skipped = await run(
    exec,
    db
      .updateTable("comp_live")
      .set({
        status: "skipped",
        result: jsonb(skip.result),
        result_defined: skip.resultDefined,
        skipped_at: now,
      })
      .where("id", "=", skip.compId)
      .where("step_name", "=", skip.stepName)
      .where("status", "not in", TERMINAL_COMP_STATUSES)
      .returning("workflow_id"),
  );
  const rootWfId = skipped.rows[0]?.workflow_id;
  if (rootWfId === undefined) return false;

  await run(
    exec,
    db
      .updateTable("halts_live")
      .set({ status: "skipped", updated_at: now })
      .where("comp_id", "=", skip.compId)
      .where("status", "=", "pending"),
  );
  await run(exec, db.deleteFrom("channels_live").where("target_id", "=", skip.compId));

  // Terminate any active children spawned by this compensation block.
  await run(
    exec,
    db
      .withRecursive("descendants", (qb) =>
        qb
          .selectFrom("children_live")
          .select("id")
          .where("parent_id", "=", skip.compId)
          .unionAll(
            qb
              .selectFrom("children_live as c")
              .innerJoin("descendants as d", "c.parent_id", "d.id")
              .select("c.id"),
          ),
      )
      .updateTable("children_live")
      .set({
        status: "terminated",
        termination_reason: "terminated_by_parent",
        terminated_at: now,
      })
      .where("id", "in", (eb) => eb.selectFrom("descendants").select("id"))
      .where("status", "not in", ["completed", "failed", "terminated"]),
  );

  // Wake the root workflow, even one halted waiting on this block.
  await run(
    exec,
    db
      .updateTable("live")
      .set({ status: "running", wake_at: now })
      .where("id", "=", rootWfId)
      .where((eb) =>
        eb.or([eb("status", "=", "halted"), eb("lease_owner", "is", null)]),
      ),
  );

  await notify(exec, ctx.channels.workflowWatch(definitionName), skip.compId);
  await notify(exec, ctx.channels.engine, `wake:${definitionName}:${rootWfId}`);
  return true;
}

/** An entry taken out of a root workflow's inbox. */
export interface InboxEntry {
  readonly kind: string;
  readonly payload: unknown;
}

/**
 * Empty the inboxes of the root workflows `workflowIds`, returning each one's
 * entries in arrival order.
 */
export async function takeWorkflowInboxes<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowIds: readonly string[],
): Promise<Map<string, InboxEntry[]>> {
  const byWorkflow = new Map<string, InboxEntry[]>();
  if (workflowIds.length === 0) return byWorkflow;
  const taken = await run(
    exec,
    workflowDb(ctx, definitionName)
      .deleteFrom("inbox")
      .where("workflow_id", "=", anyOf(workflowIds))
      .returning(["seq", "workflow_id", "kind", "payload"]),
  );
  const rows = [...taken.rows].sort((a, b) => Number(a.seq) - Number(b.seq));
  for (const row of rows) {
    let list = byWorkflow.get(row.workflow_id);
    if (!list) {
      list = [];
      byWorkflow.set(row.workflow_id, list);
    }
    list.push({ kind: row.kind, payload: row.payload });
  }
  return byWorkflow;
}

/**
 * Apply, as the owner of a root workflow, the signals among `entries` taken
 * from its inbox, in order. Returns the signals that took effect; a `sigkill`
 * that took effect is the last.
 */
export async function applyWorkflowInboxEntries<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
  entries: readonly InboxEntry[],
): Promise<WorkflowInboxSignal[]> {
  const applied: WorkflowInboxSignal[] = [];
  for (const entry of entries) {
    if (entry.kind === "sigterm") {
      await applySigterm(ctx, exec, definitionName, workflowId);
      applied.push({ kind: "sigterm" });
    } else if (entry.kind === "sigkill") {
      if (await applySigkill(ctx, exec, definitionName, workflowId)) {
        applied.push({ kind: "sigkill" });
        return applied;
      }
    } else if (entry.kind === "comp_skip") {
      const skip = entry.payload as CompSkip;
      if (await applyCompSkip(ctx, exec, definitionName, skip)) {
        applied.push({ kind: "comp_skip", compId: skip.compId });
      }
    }
  }
  return applied;
}
