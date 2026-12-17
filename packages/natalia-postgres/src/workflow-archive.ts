import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type QueryCreator,
  type RawBuilder,
  type Selectable,
  type SqlBool,
} from "kysely";
import type {
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "natalia";
import type { WorkflowFinalizeInput, WorkflowNewEventInput } from "natalia/driver";
import type { BackendContext } from "./context";
import { faultJsonb, jsonb, now, run, timestampOrNull } from "./kysely";
import { eventRows } from "./outbound-commands";
import { cancelRequestsOwnedBy } from "./requests";
import { workflowDb, type WorkflowTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";

const SETTLED_CHILD_STATUSES = ["completed", "failed", "terminated"];

type ArchiveRootDb = WorkflowTables & { root: { id: string } };

/**
 * Build the single-statement archive CTE chain over a `db` that already defines
 * a `root(id)` CTE (the workflow id to archive, empty when a fenced delete did
 * not match). Moves children, halts, events (plus any `newEvents` straight into
 * `events_archive`), links, compensations, drops live channels and inbox, and
 * emits watch (and optional settlement) notifications.
 */
function archiveOwnedFromRoot<TRaw>(
  ctx: BackendContext<TRaw>,
  db: QueryCreator<ArchiveRootDb>,
  definitionName: string,
  finished: RawBuilder<Date>,
  terminated: boolean,
  newEvents?: readonly WorkflowNewEventInput[],
  settlement?: { readonly channel: string; readonly idempotencyKey: string },
) {
  return db
    .withRecursive("descendants(id)", (qb) =>
      qb
        .selectFrom("children_live")
        .select("id")
        .where((eb) =>
          eb.or([
            eb("parent_id", "in", eb.selectFrom("root").select("root.id")),
            eb(
              "parent_id",
              "in",
              eb
                .selectFrom("comp_live")
                .select("comp_live.id")
                .where(
                  "comp_live.workflow_id",
                  "in",
                  eb.selectFrom("root").select("root.id"),
                ),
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
        .selectFrom("root")
        .select("id")
        .unionAll(
          qb
            .selectFrom("comp_live")
            .select("id")
            .where("workflow_id", "in", (eb) => eb.selectFrom("root").select("root.id")),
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
      qb
        .deleteFrom("halts_live")
        .where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id"))
        .returningAll(),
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
      qb
        .deleteFrom("events_live")
        .where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id"))
        .returningAll(),
    )
    .with("archived_events", (qb) =>
      qb
        .insertInto("events_archive")
        .columns(["finished_at", "workflow_id", "seq", "kind", "slot", "payload", "created_at"])
        .expression((eb) => {
          const existing = eb
            .selectFrom("moved_events")
            .select([
              finished.as("finished_at"),
              "workflow_id",
              "seq",
              "kind",
              "slot",
              "payload",
              "created_at",
            ]);
          if (!newEvents || newEvents.length === 0) return existing;
          return existing.unionAll(
            eb
              .selectFrom(["root", eventRows(newEvents)])
              .select([
                finished.as("finished_at"),
                "root.id as workflow_id",
                sql<number>`(e.value->>'seq')::int`.as("seq"),
                sql<string>`e.value->>'kind'`.as("kind"),
                sql<string | null>`e.value->>'slot'`.as("slot"),
                sql<unknown>`e.value->'payload'`.as("payload"),
                now.as("created_at"),
              ]),
          );
        }),
    )
    .with("moved_links", (qb) =>
      qb
        .deleteFrom("links_live")
        .where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id"))
        .returningAll(),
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
      qb
        .deleteFrom("comp_live")
        .where("workflow_id", "in", (eb) => eb.selectFrom("scope").select("scope.id"))
        .returningAll(),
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
      qb
        .deleteFrom("channels_live")
        .where("target_id", "in", (eb) => eb.selectFrom("scope").select("scope.id")),
    )
    .with("dropped_inbox", (qb) =>
      qb
        .deleteFrom("inbox")
        .where("workflow_id", "in", (eb) => eb.selectFrom("root").select("root.id")),
    )
    // Watchers of the workflow and of each child.
    .with("watched", (qb) =>
      qb
        .selectFrom("root")
        .select(["id", sql<boolean>`true`.as("is_root")])
        .unionAll(
          qb
            .selectFrom("descendants")
            .select(["id", sql<boolean>`false`.as("is_root")]),
        ),
    )
    .selectFrom("watched")
    .select([
      "id",
      sql<void>`pg_notify(${ctx.channels.workflowWatch(definitionName)}::text, watched.id)`.as(
        "watch_notified",
      ),
    ])
    .$if(settlement !== undefined, (qb) =>
      qb.select(
        sql<void>`case when is_root then pg_notify(${settlement!.channel}::text, ${settlement!.idempotencyKey}::text) end`.as(
          "settlement_notified",
        ),
      ),
    );
}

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
  hints?: {
    readonly mayHaveNestedInstances?: boolean;
    readonly mayHaveLiveEvents?: boolean;
    readonly mayHaveExternalLinks?: boolean;
  },
): Promise<void> {
  const db = workflowDb(ctx, definitionName);

  if (terminated) {
    await cancelRequestsOwnedBy(ctx, tx, workflowId, finishedAt);
  }

  if (hints?.mayHaveNestedInstances === false) {
    const withRoot = db.with("root", (qb) =>
      qb.selectNoFrom(sql<string>`${workflowId}::text`.as("id")),
    );
    await run(
      tx,
      archiveFlatFromRoot(
        ctx,
        withRoot as unknown as QueryCreator<ArchiveRootDb>,
        definitionName,
        finishedAt,
        terminated,
        {
          newEvents: [],
          mayHaveLiveEvents: hints.mayHaveLiveEvents !== false,
          mayHaveExternalLinks: hints.mayHaveExternalLinks !== false,
        },
      ),
    );
    return;
  }

  // One statement: every part of it sees the live tables as they were before
  // it, and no two parts touch the same row.
  const withRoot = db.withRecursive("root", (qb) =>
    qb.selectNoFrom(sql<string>`${workflowId}::text`.as("id")),
  );
  await run(
    tx,
    archiveOwnedFromRoot(ctx, withRoot, definitionName, finishedAt, terminated),
  );
}

/**
 * Build the flat (non-recursive) single-statement archive CTE chain for a root
 * workflow that owns no attached children or step compensation blocks. Omitting
 * the recursive `descendants` CTE and nested tables cuts Postgres planning and
 * execution overhead roughly 10x.
 */
function archiveFlatFromRoot<TRaw>(
  ctx: BackendContext<TRaw>,
  db: QueryCreator<ArchiveRootDb>,
  definitionName: string,
  finished: RawBuilder<Date>,
  terminated: boolean,
  options: {
    readonly newEvents: readonly WorkflowNewEventInput[];
    readonly mayHaveLiveEvents: boolean;
    readonly mayHaveExternalLinks: boolean;
    readonly settlement?: { readonly channel: string; readonly idempotencyKey: string };
  },
) {
  let q = db
    .with("moved_halts", (qb) =>
      qb
        .deleteFrom("halts_live")
        .where("workflow_id", "in", (eb) => eb.selectFrom("root").select("root.id"))
        .returningAll(),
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
    );

  if (options.mayHaveLiveEvents) {
    q = q
      .with("moved_events", (qb) =>
        qb
          .deleteFrom("events_live")
          .where("workflow_id", "in", (eb) => eb.selectFrom("root").select("root.id"))
          .returningAll(),
      )
      .with("archived_events", (qb) =>
        qb
          .insertInto("events_archive")
          .columns(["finished_at", "workflow_id", "seq", "kind", "slot", "payload", "created_at"])
          .expression((eb) => {
            const existing = eb
              .selectFrom("moved_events")
              .select([
                finished.as("finished_at"),
                "workflow_id",
                "seq",
                "kind",
                "slot",
                "payload",
                "created_at",
              ]);
            if (options.newEvents.length === 0) return existing;
            return existing.unionAll(
              eb
                .selectFrom(["root", eventRows(options.newEvents)])
                .select([
                  finished.as("finished_at"),
                  "root.id as workflow_id",
                  sql<number>`(e.value->>'seq')::int`.as("seq"),
                  sql<string>`e.value->>'kind'`.as("kind"),
                  sql<string | null>`e.value->>'slot'`.as("slot"),
                  sql<unknown>`e.value->'payload'`.as("payload"),
                  now.as("created_at"),
                ]),
            );
          }),
      ) as unknown as typeof q;
  } else if (options.newEvents.length > 0) {
    q = q.with("archived_events", (qb) =>
      qb
        .insertInto("events_archive")
        .columns(["finished_at", "workflow_id", "seq", "kind", "slot", "payload", "created_at"])
        .expression((eb) =>
          eb
            .selectFrom(["root", eventRows(options.newEvents)])
            .select([
              finished.as("finished_at"),
              "root.id as workflow_id",
              sql<number>`(e.value->>'seq')::int`.as("seq"),
              sql<string>`e.value->>'kind'`.as("kind"),
              sql<string | null>`e.value->>'slot'`.as("slot"),
              sql<unknown>`e.value->'payload'`.as("payload"),
              now.as("created_at"),
            ]),
        ),
    ) as unknown as typeof q;
  }

  if (options.mayHaveExternalLinks) {
    q = q
      .with("moved_links", (qb) =>
        qb
          .deleteFrom("links_live")
          .where("workflow_id", "in", (eb) => eb.selectFrom("root").select("root.id"))
          .returningAll(),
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
      ) as unknown as typeof q;
  }

  return q
    .with("dropped_messages", (qb) =>
      qb
        .deleteFrom("channels_live")
        .where("target_id", "in", (eb) => eb.selectFrom("root").select("root.id")),
    )
    .with("dropped_inbox", (qb) =>
      qb
        .deleteFrom("inbox")
        .where("workflow_id", "in", (eb) => eb.selectFrom("root").select("root.id")),
    )
    .selectFrom("root")
    .select([
      "id",
      sql<void>`pg_notify(${ctx.channels.workflowWatch(definitionName)}::text, root.id)`.as(
        "watch_notified",
      ),
    ])
    .$if(options.settlement !== undefined, (qb) =>
      qb.select(
        sql<void>`pg_notify(${options.settlement!.channel}::text, ${options.settlement!.idempotencyKey}::text)`.as(
          "settlement_notified",
        ),
      ),
    );
}

/**
 * Settle a root workflow and archive everything it owns in one fenced
 * statement, writing its final `newEvents` straight into `events_archive`
 * without touching `events_live`. Returns `false` (writing nothing) if the
 * caller no longer holds the lease epoch.
 */
export async function finalizeAndArchiveWorkflow<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  input: WorkflowFinalizeInput,
  finishedAt: RawBuilder<Date>,
): Promise<boolean> {
  const db = workflowDb(ctx, input.definitionName);
  const settledAt = (status: WorkflowTerminalStatus) =>
    timestampOrNull(input.status === status ? finishedAt : null);
  const flat = input.mayHaveNestedInstances === false;
  const archiveColumns = [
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
    "completed_at",
    "failed_at",
    "terminated_at",
    "scheduled_at",
    "deadline_at",
  ] as const;

  const insertRoot = (
    qb: QueryCreator<WorkflowTables & { deleted_wf: Selectable<WorkflowTables["live"]> }>,
  ) =>
    qb
      .insertInto("archive")
      .columns([...archiveColumns])
      .expression((eb) =>
        eb
          .selectFrom("deleted_wf")
          .select([
            finishedAt.as("finished_at"),
            "id",
            "idempotency_key",
            eb.cast<string>(eb.val(input.status), "text").as("status"),
            jsonb(input.result).as("result"),
            eb.cast<boolean>(eb.val(Boolean(input.resultDefined)), "boolean").as(
              "result_defined",
            ),
            faultJsonb(input.error ? input.error : undefined).as("error"),
            eb
              .cast<string | null>(eb.val(input.terminationReason ?? null), "text")
              .as("termination_reason"),
            "seed",
            "args",
            "metadata",
            jsonb(input.attributes).as("attributes"),
            jsonb(input.events).as("events"),
            jsonb(input.patches).as("patches"),
            "created_at",
            "started_at",
            settledAt("completed").as("completed_at"),
            settledAt("failed").as("failed_at"),
            settledAt("terminated").as("terminated_at"),
            "scheduled_at",
            "deadline_at",
          ]),
      )
      .returning("id");

  const settlement = {
    channel: ctx.channels.workflowSettlement(input.definitionName),
    idempotencyKey: input.idempotencyKey,
  };
  const query = flat
    ? archiveFlatFromRoot(
        ctx,
        db
          .with("deleted_wf", (qb) =>
            qb
              .deleteFrom("live")
              .where("id", "=", input.workflowId)
              .where("lease_epoch", "=", input.expectedLeaseEpoch)
              .where("lease_owner", "is not", null)
              .returningAll(),
          )
          .with("root", (qb) => insertRoot(qb)) as unknown as QueryCreator<ArchiveRootDb>,
        input.definitionName,
        finishedAt,
        input.status === "terminated",
        {
          newEvents: input.newEvents,
          mayHaveLiveEvents: input.mayHaveLiveEvents !== false,
          mayHaveExternalLinks: input.mayHaveExternalLinks !== false,
          settlement,
        },
      )
    : archiveOwnedFromRoot(
        ctx,
        db
          .withRecursive("deleted_wf", (qb) =>
            qb
              .deleteFrom("live")
              .where("id", "=", input.workflowId)
              .where("lease_epoch", "=", input.expectedLeaseEpoch)
              .where("lease_owner", "is not", null)
              .returningAll(),
          )
          .with("root", (qb) => insertRoot(qb)) as unknown as QueryCreator<ArchiveRootDb>,
        input.definitionName,
        finishedAt,
        input.status === "terminated",
        input.newEvents,
        settlement,
      );

  const moved = await run(tx, query);
  return moved.rowCount > 0;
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
