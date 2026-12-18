import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type RawBuilder,
  type SqlBool,
} from "kysely";
import type {
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "natalia";
import type { WorkflowFinalizeInput } from "natalia/driver";
import type { BackendContext } from "./context";
import { faultJsonb, jsonb, now, run, timestampOrNull } from "./kysely";
import { eventRows } from "./outbound-commands";
import { nataliaDb, type NataliaDatabase } from "./schema";
import type { SqlExecutor } from "./sql-transport";

const SETTLED_CHILD_STATUSES = ["completed", "failed", "terminated"];

const WORKFLOW_ARCHIVE_COLUMNS = [
  "finished_at",
  "id",
  "kind",
  "definition_name",
  "root_id",
  "root_definition_name",
  "parent_id",
  "parent_is_comp",
  "child_slot",
  "idempotency_key",
  "status",
  "seed",
  "args",
  "metadata",
  "info",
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
  "halted_at",
  "skipped_at",
  "scheduled_at",
  "deadline_at",
] as const;

/**
 * Settle a root workflow and archive its entire tree (`workflows_live` rows
 * with `root_id = workflowId`, `workflow_events_live`, `workflow_halts_live`,
 * plus dropping `workflow_channels_live` and `workflow_inbox`) in one fenced
 * CTE statement.
 *
 * Returns `false` (writing nothing) if the caller no longer holds the lease
 * epoch.
 */
export async function finalizeAndArchiveWorkflow<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  input: WorkflowFinalizeInput,
  finishedAt: RawBuilder<Date>,
): Promise<boolean> {
  const db = nataliaDb(ctx);
  const terminated = input.status === "terminated";
  const settledAt = (status: WorkflowTerminalStatus) =>
    timestampOrNull(input.status === status ? finishedAt : null);
  const settlementKey = ctx.channels.workflowSettlementKey(
    input.definitionName,
    input.idempotencyKey,
  );
  const mayHaveNested = input.mayHaveNestedInstances !== false;
  const mayHaveLiveEvents = input.mayHaveLiveEvents !== false;

  const base = db
    .with("root", (qb) =>
      qb
        .selectFrom("workflows_live")
        .select("id")
        .where("id", "=", input.workflowId)
        .where("kind", "=", "workflow")
        .where("lease_epoch", "=", input.expectedLeaseEpoch)
        .where("lease_owner", "is not", null)
        .forUpdate(),
    )
    .with("moved_wf", (qb) =>
      qb
        .deleteFrom("workflows_live")
        .where(
          mayHaveNested ? "root_id" : "id",
          "in",
          (eb) => eb.selectFrom("root").select("root.id"),
        )
        .returningAll(),
    )
    .with("archived_wf", (qb) =>
      qb
        .insertInto("workflows_archive")
        .columns([...WORKFLOW_ARCHIVE_COLUMNS])
        .expression((eb) => {
          const isRoot = eb("kind", "=", "workflow");
          const unsettledChild = eb.and([
            eb("kind", "=", "child"),
            eb("status", "not in", SETTLED_CHILD_STATUSES),
          ]);
          return eb
            .selectFrom("moved_wf")
            .select([
              finishedAt.as("finished_at"),
              "id",
              "kind",
              "definition_name",
              "root_id",
              "root_definition_name",
              "parent_id",
              "parent_is_comp",
              "child_slot",
              "idempotency_key",
              eb
                .case()
                .when(isRoot)
                .then(eb.cast<string>(eb.val(input.status), "text"))
                .when(unsettledChild)
                .then(eb.cast<string>(eb.val("terminated"), "text"))
                .else(eb.ref("status"))
                .end()
                .as("status"),
              "seed",
              "args",
              "metadata",
              "info",
              eb
                .case()
                .when(isRoot)
                .then(jsonb(input.result))
                .else(eb.ref("result"))
                .end()
                .as("result"),
              eb
                .case()
                .when(isRoot)
                .then(
                  eb.cast<boolean>(eb.val(Boolean(input.resultDefined)), "boolean"),
                )
                .else(eb.ref("result_defined"))
                .end()
                .as("result_defined"),
              eb
                .case()
                .when(isRoot)
                .then(faultJsonb(input.error ? input.error : undefined))
                .else(eb.ref("error"))
                .end()
                .as("error"),
              eb
                .case()
                .when(isRoot)
                .then(
                  eb.cast<string | null>(
                    eb.val(input.terminationReason ?? null),
                    "text",
                  ),
                )
                .when(unsettledChild)
                .then(eb.cast<string>(eb.val("terminated_by_parent"), "text"))
                .else(eb.ref("termination_reason"))
                .end()
                .as("termination_reason"),
              eb
                .case()
                .when(isRoot)
                .then(jsonb(input.attributes))
                .else(eb.ref("attributes"))
                .end()
                .as("attributes"),
              eb
                .case()
                .when(isRoot)
                .then(jsonb(input.events))
                .else(eb.ref("events"))
                .end()
                .as("events"),
              eb
                .case()
                .when(isRoot)
                .then(jsonb(input.patches))
                .else(eb.ref("patches"))
                .end()
                .as("patches"),
              "created_at",
              "started_at",
              eb
                .case()
                .when(isRoot)
                .then(settledAt("completed"))
                .else(eb.ref("completed_at"))
                .end()
                .as("completed_at"),
              eb
                .case()
                .when(isRoot)
                .then(settledAt("failed"))
                .else(eb.ref("failed_at"))
                .end()
                .as("failed_at"),
              eb
                .case()
                .when(isRoot)
                .then(settledAt("terminated"))
                .when(unsettledChild)
                .then(finishedAt)
                .else(eb.ref("terminated_at"))
                .end()
                .as("terminated_at"),
              "halted_at",
              "skipped_at",
              "scheduled_at",
              "deadline_at",
            ]);
        }),
    )
    .with("moved_halts", (qb) =>
      qb
        .deleteFrom("workflow_halts_live")
        .where("workflow_id", "in", (eb) =>
          eb.selectFrom("moved_wf").select("moved_wf.id"),
        )
        .returningAll(),
    )
    .with("archived_halts", (qb) =>
      qb
        .insertInto("workflow_halts_archive")
        .columns([
          "finished_at",
          "id",
          "workflow_id",
          "after_seq",
          "status",
          "error_type",
          "error_message",
          "error_stacktrace",
          "error_details",
          "created_at",
          "updated_at",
        ])
        .expression((eb) =>
          eb
            .selectFrom("moved_halts as h")
            .innerJoin("moved_wf as w", "w.id", "h.workflow_id")
            .select((sb) => {
              const closes = sb.and([
                sb("w.kind", "!=", "step_compensation"),
                sb("h.status", "=", "pending"),
              ]);
              return [
                finishedAt.as("finished_at"),
                "h.id",
                "h.workflow_id",
                "h.after_seq",
                sb
                  .case()
                  .when(closes)
                  .then(terminated ? "abandoned" : "resolved")
                  .else(sb.ref("h.status"))
                  .end()
                  .as("status"),
                "h.error_type",
                "h.error_message",
                "h.error_stacktrace",
                "h.error_details",
                "h.created_at",
                sb
                  .case()
                  .when(closes)
                  .then(finishedAt)
                  .else(sb.ref("h.updated_at"))
                  .end()
                  .as("updated_at"),
              ];
            }),
        ),
    );

  let q = base;
  if (mayHaveLiveEvents) {
    q = q
      .with("moved_events", (qb) =>
        qb
          .deleteFrom("workflow_events_live")
          .where("workflow_id", "in", (eb) =>
            eb.selectFrom("moved_wf").select("moved_wf.id"),
          )
          .returningAll(),
      )
      .with("archived_events", (qb) =>
        qb
          .insertInto("workflow_events_archive")
          .columns([
            "finished_at",
            "workflow_id",
            "seq",
            "kind",
            "slot",
            "payload",
            "created_at",
          ])
          .expression((eb) => {
            const existing = eb
              .selectFrom("moved_events")
              .select([
                finishedAt.as("finished_at"),
                "workflow_id",
                "seq",
                "kind",
                "slot",
                "payload",
                "created_at",
              ]);
            if (input.newEvents.length === 0) return existing;
            return existing.unionAll(
              eb
                .selectFrom(["root", eventRows(input.newEvents)])
                .select([
                  finishedAt.as("finished_at"),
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
  } else if (input.newEvents.length > 0) {
    q = q.with("archived_events", (qb) =>
      qb
        .insertInto("workflow_events_archive")
        .columns([
          "finished_at",
          "workflow_id",
          "seq",
          "kind",
          "slot",
          "payload",
          "created_at",
        ])
        .expression((eb) =>
          eb
            .selectFrom(["root", eventRows(input.newEvents)])
            .select([
              finishedAt.as("finished_at"),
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

  const moved = await run(
    tx,
    q
      .with("dropped_messages", (qb) =>
        qb
          .deleteFrom("workflow_channels_live")
          .where("root_id", "in", (eb) =>
            eb.selectFrom("root").select("root.id"),
          ),
      )
      .with("dropped_inbox", (qb) =>
        qb
          .deleteFrom("workflow_inbox")
          .where("workflow_id", "in", (eb) =>
            eb.selectFrom("root").select("root.id"),
          ),
      )
      .selectFrom("moved_wf")
      .select([
        "id",
        "kind",
        sql<void>`case when kind in ('workflow', 'child') then pg_notify(${ctx.channels.workflowWatch}::text, moved_wf.id) end`.as(
          "watch_notified",
        ),
        sql<void>`case when kind = 'workflow' then pg_notify(${ctx.channels.workflowSettlement}::text, ${settlementKey}::text) end`.as(
          "settlement_notified",
        ),
      ]),
  );

  return moved.rowCount > 0;
}

/**
 * Archive every root workflow matching `filter` together with its entire
 * descendant tree, events, halts, channels, and inbox in one atomic statement
 * as terminated for `reason`. Returns the terminated root rows.
 */
export async function archiveTreesAsTerminated<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  filter: (
    eb: ExpressionBuilder<NataliaDatabase, "workflows_live">,
  ) => Expression<SqlBool>,
  reason: WorkflowTerminationReason,
  finishedAt: RawBuilder<Date>,
): Promise<
  Array<{
    readonly id: string;
    readonly definition_name: string;
    readonly idempotency_key: string;
  }>
> {
  const db = nataliaDb(ctx);
  const res = await run(
    exec,
    db
      .with("roots", (qb) =>
        qb
          .selectFrom("workflows_live")
          .select(["id", "definition_name", "idempotency_key"])
          .where("kind", "=", "workflow")
          .where(filter)
          .forUpdate(),
      )
      .with("moved_wf", (qb) =>
        qb
          .deleteFrom("workflows_live")
          .where("root_id", "in", (eb) =>
            eb.selectFrom("roots").select("roots.id"),
          )
          .returningAll(),
      )
      .with("archived_wf", (qb) =>
        qb
          .insertInto("workflows_archive")
          .columns([...WORKFLOW_ARCHIVE_COLUMNS])
          .expression((eb) => {
            const isRoot = eb("kind", "=", "workflow");
            const unsettledChild = eb.and([
              eb("kind", "=", "child"),
              eb("status", "not in", SETTLED_CHILD_STATUSES),
            ]);
            return eb
              .selectFrom("moved_wf")
              .select([
                finishedAt.as("finished_at"),
                "id",
                "kind",
                "definition_name",
                "root_id",
                "root_definition_name",
                "parent_id",
                "parent_is_comp",
                "child_slot",
                "idempotency_key",
                eb
                  .case()
                  .when(isRoot)
                  .then(eb.cast<string>(eb.val("terminated"), "text"))
                  .when(unsettledChild)
                  .then(eb.cast<string>(eb.val("terminated"), "text"))
                  .else(eb.ref("status"))
                  .end()
                  .as("status"),
                "seed",
                "args",
                "metadata",
                "info",
                eb
                  .case()
                  .when(isRoot)
                  .then(sql<unknown>`null::jsonb`)
                  .else(eb.ref("result"))
                  .end()
                  .as("result"),
                eb
                  .case()
                  .when(isRoot)
                  .then(eb.cast<boolean>(eb.val(false), "boolean"))
                  .else(eb.ref("result_defined"))
                  .end()
                  .as("result_defined"),
                eb
                  .case()
                  .when(isRoot)
                  .then(sql<unknown>`null::jsonb`)
                  .else(eb.ref("error"))
                  .end()
                  .as("error"),
                eb
                  .case()
                  .when(isRoot)
                  .then(eb.cast<string>(eb.val(reason), "text"))
                  .when(unsettledChild)
                  .then(eb.cast<string>(eb.val("terminated_by_parent"), "text"))
                  .else(eb.ref("termination_reason"))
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
                  .when(isRoot)
                  .then(finishedAt)
                  .when(unsettledChild)
                  .then(finishedAt)
                  .else(eb.ref("terminated_at"))
                  .end()
                  .as("terminated_at"),
                "halted_at",
                "skipped_at",
                "scheduled_at",
                "deadline_at",
              ]);
          }),
      )
      .with("moved_halts", (qb) =>
        qb
          .deleteFrom("workflow_halts_live")
          .where("workflow_id", "in", (eb) =>
            eb.selectFrom("moved_wf").select("moved_wf.id"),
          )
          .returningAll(),
      )
      .with("archived_halts", (qb) =>
        qb
          .insertInto("workflow_halts_archive")
          .columns([
            "finished_at",
            "id",
            "workflow_id",
            "after_seq",
            "status",
            "error_type",
            "error_message",
            "error_stacktrace",
            "error_details",
            "created_at",
            "updated_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("moved_halts as h")
              .innerJoin("moved_wf as w", "w.id", "h.workflow_id")
              .select((sb) => {
                const closes = sb.and([
                  sb("w.kind", "!=", "step_compensation"),
                  sb("h.status", "=", "pending"),
                ]);
                return [
                  finishedAt.as("finished_at"),
                  "h.id",
                  "h.workflow_id",
                  "h.after_seq",
                  sb
                    .case()
                    .when(closes)
                    .then(sb.cast<string>(sb.val("abandoned"), "text"))
                    .else(sb.ref("h.status"))
                    .end()
                    .as("status"),
                  "h.error_type",
                  "h.error_message",
                  "h.error_stacktrace",
                  "h.error_details",
                  "h.created_at",
                  sb
                    .case()
                    .when(closes)
                    .then(finishedAt)
                    .else(sb.ref("h.updated_at"))
                    .end()
                    .as("updated_at"),
                ];
              }),
          ),
      )
      .with("moved_events", (qb) =>
        qb
          .deleteFrom("workflow_events_live")
          .where("workflow_id", "in", (eb) =>
            eb.selectFrom("moved_wf").select("moved_wf.id"),
          )
          .returningAll(),
      )
      .with("archived_events", (qb) =>
        qb
          .insertInto("workflow_events_archive")
          .columns([
            "finished_at",
            "workflow_id",
            "seq",
            "kind",
            "slot",
            "payload",
            "created_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("moved_events")
              .select([
                finishedAt.as("finished_at"),
                "workflow_id",
                "seq",
                "kind",
                "slot",
                "payload",
                "created_at",
              ]),
          ),
      )
      .with("dropped_messages", (qb) =>
        qb
          .deleteFrom("workflow_channels_live")
          .where("root_id", "in", (eb) =>
            eb.selectFrom("roots").select("roots.id"),
          ),
      )
      .with("dropped_inbox", (qb) =>
        qb
          .deleteFrom("workflow_inbox")
          .where("workflow_id", "in", (eb) =>
            eb.selectFrom("roots").select("roots.id"),
          ),
      )
      .selectFrom("moved_wf")
      .select([
        "id",
        "kind",
        "definition_name",
        "idempotency_key",
        sql<void>`case when kind in ('workflow', 'child') then pg_notify(${ctx.channels.workflowWatch}::text, moved_wf.id) end`.as(
          "watch_notified",
        ),
      ]),
  );

  return res.rows
    .filter((row) => row.kind === "workflow")
    .map((row) => ({
      id: row.id,
      definition_name: row.definition_name,
      idempotency_key: row.idempotency_key ?? "",
    }));
}
