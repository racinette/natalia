import type { BackendContext } from "./context";
import { run } from "./kysely";
import { nataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

/**
 * Make a root workflow runnable now, as part of the transaction that gives
 * it something to act on, by leaving a `wake` in its inbox: the claim query
 * treats a workflow with an inbox entry as due and empties it. Locking the
 * live row `FOR KEY SHARE` never blocks normal `FOR NO KEY UPDATE` progress
 * commits, and safely yields 0 rows if the workflow archived concurrently
 * (satisfying the foreign key on `workflow_inbox`).
 */
export async function wakeWorkflow<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  workflowId: string,
): Promise<void> {
  const db = nataliaDb(ctx);
  await run(
    exec,
    db
      .insertInto("workflow_inbox")
      .columns(["workflow_id", "kind"])
      .expression(
        db
          .selectFrom("workflows_live")
          .select((eb) => ["id", eb.val("wake").as("kind")])
          .where("id", "=", workflowId)
          .where("kind", "=", "workflow")
          .forKeyShare(),
      ),
  );
}
