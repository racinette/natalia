import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type RawBuilder,
  type SqlBool,
} from "kysely";
import type { WorkflowTerminationReason } from "natalia";
import type { BackendContext } from "./context";
import { run } from "./kysely";
import { cancelRequestsOwnedBy } from "./requests";
import { workflowDb, type WorkflowTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";

const SETTLED_CHILD_STATUSES = ["completed", "failed", "terminated"];

/**
 * Archive everything a settled root workflow leaves behind in the live tables:
 * its attached children (those still running become terminated by parent),
 * events, halts, external links, step compensations and undelivered channel
 * messages. Pending halts are closed as `abandoned` when the workflow was
 * terminated and as `resolved` otherwise; the live requests of a terminated
 * workflow, which include those its children issued, are cancelled as
 * `workflow_ended`. Watchers of the workflow and of each child are notified.
 */
export async function moveLiveWorkflowChildrenToArchive<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  definitionName: string,
  workflowId: string,
  finishedAt: RawBuilder<Date>,
  terminated: boolean,
): Promise<void> {
  const db = workflowDb(ctx, definitionName);
  const finished = finishedAt;

  if (terminated) {
    await cancelRequestsOwnedBy(ctx, tx, workflowId, finishedAt);
  }

  // One statement: every part of it sees the live tables as they were before
  // it, and no two parts touch the same row.
  await run(
    tx,
    db
      .withRecursive("descendants(id)", (qb) =>
        qb
          .selectFrom("children_live")
          .select("id")
          .where((eb) =>
            eb.or([
              eb("parent_id", "=", workflowId),
              eb(
                "parent_id",
                "in",
                eb
                  .selectFrom("comp_live")
                  .select("comp_live.id")
                  .where("comp_live.workflow_id", "=", workflowId),
              ),
            ]),
          )
          .unionAll(
            qb
              .selectFrom("children_live as c")
              .innerJoin("descendants as d", "c.parent_id", "d.id")
              .select("c.id"),
          ),
      )
      // The workflow, its step compensations and its descendants.
      .with("scope", (qb) =>
        qb
          .selectNoFrom(sql<string>`${workflowId}::text`.as("id"))
          .unionAll(
            qb.selectFrom("comp_live").select("id").where("workflow_id", "=", workflowId),
          )
          .unionAll(qb.selectFrom("descendants").select("id")),
      )
      .with("moved_children", (qb) =>
        qb
          .deleteFrom("children_live")
          .where("id", "in", (eb) => eb.selectFrom("descendants").select("descendants.id"))
          .returningAll(),
      )
      .with("archived_children", (qb) =>
        qb
          .insertInto("children_archive")
          .columns([
            "finished_at",
            "id",
            "parent_id",
            "parent_is_comp",
            "child_slot",
            "definition_name",
            "status",
            "seed",
            "args",
            "metadata",
            "result",
            "result_defined",
            "error",
            "termination_reason",
            "attributes",
            "events",
            "patches",
            "created_at",
            "started_at",
            "completed_at",
            "failed_at",
            "terminated_at",
            "scheduled_at",
            "deadline_at",
          ])
          .expression((eb) => {
            const settled = eb("status", "in", SETTLED_CHILD_STATUSES);
            return eb
              .selectFrom("moved_children")
              .select([
                finished.as("finished_at"),
                "id",
                "parent_id",
                "parent_is_comp",
                "child_slot",
                "definition_name",
                eb.case().when(settled).then(eb.ref("status")).else("terminated").end().as("status"),
                "seed",
                "args",
                "metadata",
                "result",
                "result_defined",
                "error",
                eb
                  .case()
                  .when(settled)
                  .then(eb.ref("termination_reason"))
                  .else("terminated_by_parent")
                  .end()
                  .as("termination_reason"),
                "attributes",
                "events",
                "patches",
                "created_at",
                "started_at",
                "completed_at",
                "failed_at",
                eb
                  .case()
                  .when(settled)
                  .then(eb.ref("terminated_at"))
                  .else(finished)
                  .end()
                  .as("terminated_at"),
                "scheduled_at",
                "deadline_at",
              ]);
          }),
      )
      .with("moved_halts", (qb) =>
        qb.deleteFrom("halts_live").where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id")).returningAll(),
      )
      .with("archived_halts", (qb) =>
        qb
          .insertInto("halts_archive")
          .columns([
            "finished_at",
            "id",
            "workflow_id",
            "comp_id",
            "after_step_id",
            "status",
            "error_type",
            "error_message",
            "error_stacktrace",
            "error_details",
            "created_at",
            "updated_at",
          ])
          .expression((eb) => {
            // A pending halt of a workflow closes as the workflow did; those
            // of step compensations stay as they are.
            const closes = eb.and([eb("comp_id", "is", null), eb("status", "=", "pending")]);
            return eb
              .selectFrom("moved_halts")
              .select([
                finished.as("finished_at"),
                "id",
                "workflow_id",
                "comp_id",
                "after_step_id",
                eb
                  .case()
                  .when(closes)
                  .then(terminated ? "abandoned" : "resolved")
                  .else(eb.ref("status"))
                  .end()
                  .as("status"),
                "error_type",
                "error_message",
                "error_stacktrace",
                "error_details",
                "created_at",
                eb.case().when(closes).then(finished).else(eb.ref("updated_at")).end().as("updated_at"),
              ]);
          }),
      )
      .with("moved_events", (qb) =>
        qb.deleteFrom("events_live").where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id")).returningAll(),
      )
      .with("archived_events", (qb) =>
        qb
          .insertInto("events_archive")
          .columns(["finished_at", "workflow_id", "seq", "kind", "slot", "payload", "created_at"])
          .expression((eb) =>
            eb
              .selectFrom("moved_events")
              .select([
                finished.as("finished_at"),
                "workflow_id",
                "seq",
                "kind",
                "slot",
                "payload",
                "created_at",
              ]),
          ),
      )
      .with("moved_links", (qb) =>
        qb.deleteFrom("links_live").where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id")).returningAll(),
      )
      .with("archived_links", (qb) =>
        qb
          .insertInto("links_archive")
          .columns([
            "finished_at",
            "workflow_id",
            "slot",
            "target_definition_name",
            "target_idempotency_key",
            "target_workflow_id",
            "created_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("moved_links")
              .select([
                finished.as("finished_at"),
                "workflow_id",
                "slot",
                "target_definition_name",
                "target_idempotency_key",
                "target_workflow_id",
                "created_at",
              ]),
          ),
      )
      .with("moved_comps", (qb) =>
        qb.deleteFrom("comp_live").where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id")).returningAll(),
      )
      .with("archived_comps", (qb) =>
        qb
          .insertInto("comp_archive")
          .columns([
            "finished_at",
            "id",
            "workflow_id",
            "step_name",
            "status",
            "args",
            "result",
            "result_defined",
            "info",
            "attributes",
            "events",
            "patches",
            "created_at",
            "started_at",
            "completed_at",
            "halted_at",
            "skipped_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("moved_comps")
              .select([
                finished.as("finished_at"),
                "id",
                "workflow_id",
                "step_name",
                "status",
                "args",
                "result",
                "result_defined",
                "info",
                "attributes",
                "events",
                "patches",
                "created_at",
                "started_at",
                "completed_at",
                "halted_at",
                "skipped_at",
              ]),
          ),
      )
      .with("dropped_messages", (qb) =>
        qb.deleteFrom("channels_live").where("target_id", "in", (eb) => eb.selectFrom("scope").select("scope.id")),
      )
      .with("dropped_inbox", (qb) => qb.deleteFrom("inbox").where("workflow_id", "=", workflowId))
      // Watchers of the workflow and of each child.
      .with("watched", (qb) =>
        qb
          .selectNoFrom(sql<string>`${workflowId}::text`.as("id"))
          .unionAll(qb.selectFrom("descendants").select("id")),
      )
      .selectFrom("watched")
      .select(
        sql<void>`pg_notify(${ctx.channels.workflowWatch(definitionName)}::text, watched.id)`.as(
          "notified",
        ),
      ),
  );
}

/**
 * Move the live root workflows matching `filter` to the archive as terminated
 * for `reason`, keeping the state they had. Returns the moved workflows.
 */
export function archiveAsTerminated(
  db: Kysely<WorkflowTables>,
  filter: (eb: ExpressionBuilder<WorkflowTables, "live">) => Expression<SqlBool>,
  reason: WorkflowTerminationReason,
  finishedAt: RawBuilder<Date>,
) {
  const finished = finishedAt;
  return db
    .with("deleted_wf", (qb) =>
      qb.deleteFrom("live").where(filter).returningAll(),
    )
    .insertInto("archive")
    .columns([
      "finished_at",
      "id",
      "idempotency_key",
      "status",
      "result",
      "result_defined",
      "error",
      "termination_reason",
      "seed",
      "args",
      "metadata",
      "attributes",
      "events",
      "patches",
      "created_at",
      "started_at",
      "terminated_at",
      "scheduled_at",
      "deadline_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("deleted_wf")
        .select([
          finished.as("finished_at"),
          "id",
          "idempotency_key",
          eb.val("terminated").as("status"),
          sql<null>`null::jsonb`.as("result"),
          eb.val(false).as("result_defined"),
          sql<null>`null::jsonb`.as("error"),
          eb.val(reason).as("termination_reason"),
          "seed",
          "args",
          "metadata",
          "attributes",
          "events",
          "patches",
          "created_at",
          "started_at",
          finished.as("terminated_at"),
          "scheduled_at",
          "deadline_at",
        ]),
    )
    .returning(["id", "idempotency_key"]);
}
