import type { BackendContext } from "./context";
import { now, run } from "./kysely";
import { workflowDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

/**
 * Make a root workflow runnable now, as part of the transaction that gives
 * it something to act on.
 *
 * A parked workflow gets an immediate `wake_at`. One that is not parked may
 * be about to park without having seen the caller's uncommitted change, so
 * the wake is left as a row in `wakes` instead: the claim query treats a
 * workflow with such a row as due and deletes the row. Nothing here waits
 * on the lock of a leased workflow's row.
 */
export async function wakeWorkflow<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
): Promise<void> {
  const db = workflowDb(ctx, definitionName);
  const woken = await run(
    exec,
    db
      .updateTable("live")
      .set({ wake_at: now })
      .where("id", "=", workflowId)
      .where("status", "=", "running")
      .where("lease_owner", "is", null),
  );
  if (woken.rowCount > 0) return;

  await run(
    exec,
    db
      .insertInto("wakes")
      .columns(["workflow_id"])
      .expression(
        db.selectFrom("live").select("id").where("id", "=", workflowId),
      ),
  );
}
