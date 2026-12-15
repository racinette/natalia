import type { BackendContext } from "./context";
import { run } from "./kysely";
import { workflowDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

/**
 * Make a root workflow runnable now, as part of the transaction that gives
 * it something to act on, by leaving a `wake` in its inbox: the claim query
 * treats a workflow with an inbox entry as due and empties it. The
 * workflow's own row is never written, so nothing here waits on its lock.
 */
export async function wakeWorkflow<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  workflowId: string,
): Promise<void> {
  const db = workflowDb(ctx, definitionName);
  await run(
    exec,
    db
      .insertInto("inbox")
      .columns(["workflow_id", "kind"])
      .expression(
        db
          .selectFrom("live")
          .select((eb) => ["id", eb.val("wake").as("kind")])
          .where("id", "=", workflowId),
      ),
  );
}
