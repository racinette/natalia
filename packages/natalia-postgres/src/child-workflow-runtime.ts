import { sql } from "kysely";
import type { WorkflowStatus, WorkflowTerminationReason } from "natalia";
import type {
  ClaimedChildWorkflowSnapshot,
  StorageBackend,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
} from "natalia/driver";
import {
  decodeJsonbValue,
  decodeSettledResult,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { recordPendingHalt } from "./halts";
import { faultJsonb, jsonb, notify, now, run, timestamptz } from "./kysely";
import {
  enrichStartExternalEvents,
  eventColumns,
  eventRows,
  hasStartExternalCommands,
} from "./outbound-commands";
import { nataliaDb, type NataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

/** Operations of other backend parts that child workflow commits rely on. */
export interface ChildWorkflowRuntimeDeps {
  insertWorkflowEvents(
    tx: SqlExecutor,
    workflowId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): Promise<void>;
  executeOutboundCommands(
    tx: SqlExecutor,
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): Promise<string[]>;
  hasWatchRelevantEvents(newEvents: readonly WorkflowNewEventInput[]): boolean;
}

type ChildWorkflowRuntimeMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "upsertChildWorkflow"
  | "commitChildWorkflowBatch"
  | "haltChildWorkflow"
  | "finalizeChildWorkflow"
  | "terminateChildWorkflow"
>;

const TERMINAL_STATUSES = ["completed", "failed", "terminated"] as const;

const CHILD_SNAPSHOT_COLUMNS = [
  "id",
  "parent_id",
  "child_slot",
  "definition_name",
  "status",
  "last_seq",
  "seed",
  "args",
  sql<boolean>`args is null`.as("args_is_null"),
  "metadata",
  sql<boolean>`metadata is null`.as("metadata_is_null"),
  "result",
  sql<boolean>`result is null`.as("result_is_null"),
  "result_defined",
  "error",
  "termination_reason",
  "attributes",
  "events",
  "patches",
  "created_at",
  "started_at",
  "scheduled_at",
  "deadline_at",
] as const;

const CHILD_SNAPSHOT_SELECT = [
  "id",
  "parent_id",
  "child_slot",
  "definition_name",
  "status",
  "last_seq",
  "seed",
  "args",
  "args_is_null",
  "metadata",
  "metadata_is_null",
  "result",
  "result_is_null",
  "result_defined",
  "error",
  "termination_reason",
  "attributes",
  "events",
  "patches",
  "created_at",
  "started_at",
  "scheduled_at",
  "deadline_at",
] as const;

/** Whether the root workflow is still on the lease epoch the caller holds. */
export async function rootLeaseIsCurrent(
  tx: SqlExecutor,
  db: NataliaDb,
  root: {
    readonly rootWorkflowId: string;
    readonly rootExpectedLeaseEpoch: number;
  },
): Promise<boolean> {
  const fenced = await run(
    tx,
    db
      .selectFrom("workflows_live")
      .select("id")
      .where("id", "=", root.rootWorkflowId)
      .where("kind", "=", "workflow")
      .where("lease_epoch", "=", root.rootExpectedLeaseEpoch),
  );
  return fenced.rowCount > 0;
}

/**
 * Attached child workflows as driven by the executor of their root workflow.
 * Every write is fenced on the root's lease epoch and reports a lost lease
 * (or an already settled child) by returning `false` / `null`.
 */
export function childWorkflowRuntimeMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: ChildWorkflowRuntimeDeps,
): ChildWorkflowRuntimeMethods<TRaw> {
  return {
    /** Create the child if it does not exist yet and load it with its history. */
    async upsertChildWorkflow(input) {
      const db = nataliaDb(ctx);

      return ctx.transport.transaction(async (_raw, tx) => {
        const upserted = await run(
          tx,
          db
            .with("lease_ok", (qb) =>
              qb
                .selectFrom("workflows_live")
                .select("id")
                .where("id", "=", input.rootWorkflowId)
                .where("kind", "=", "workflow")
                .where("lease_epoch", "=", input.rootExpectedLeaseEpoch),
            )
            .with("inserted", (qb) =>
              qb
                .insertInto("workflows_live")
                .columns([
                  "created_at",
                  "id",
                  "kind",
                  "definition_name",
                  "root_id",
                  "root_definition_name",
                  "parent_id",
                  "parent_is_comp",
                  "child_slot",
                  "status",
                  "seed",
                  "args",
                  "metadata",
                  "started_at",
                  "scheduled_at",
                  "deadline_at",
                ])
                .expression((eb) =>
                  eb
                    .selectFrom("lease_ok")
                    .select([
                      now.as("created_at"),
                      eb.cast<string>(eb.val(input.childId), "text").as("id"),
                      eb.cast<string>(eb.val("child"), "text").as("kind"),
                      eb
                        .cast<string>(eb.val(input.childDefinitionName), "text")
                        .as("definition_name"),
                      eb
                        .cast<string>(eb.val(input.rootWorkflowId), "text")
                        .as("root_id"),
                      eb
                        .cast<string>(eb.val(input.rootDefinitionName), "text")
                        .as("root_definition_name"),
                      eb
                        .cast<string>(eb.val(input.parentId), "text")
                        .as("parent_id"),
                      eb
                        .cast<boolean>(eb.val(input.parentIsComp), "boolean")
                        .as("parent_is_comp"),
                      eb
                        .cast<string>(eb.val(input.childSlot), "text")
                        .as("child_slot"),
                      eb.cast<string>(eb.val("running"), "text").as("status"),
                      eb.cast<string | null>(eb.val(input.seed), "text").as("seed"),
                      jsonb(input.args).as("args"),
                      jsonb(input.metadata).as("metadata"),
                      now.as("started_at"),
                      timestamptz(input.scheduledAt).as("scheduled_at"),
                      timestamptz(input.deadlineAt).as("deadline_at"),
                    ]),
                )
                .onConflict((oc) => oc.column("id").doNothing())
                .returning(CHILD_SNAPSHOT_COLUMNS),
            )
            .with("existing", (qb) =>
              qb
                .selectFrom("workflows_live")
                .select(CHILD_SNAPSHOT_COLUMNS)
                .where("id", "=", input.childId)
                .where("kind", "=", "child")
                .where((eb) =>
                  eb.exists(
                    eb.selectFrom("lease_ok").select(eb.lit(1).as("one")),
                  ),
                )
                .where((eb) =>
                  eb.not(
                    eb.exists(
                      eb.selectFrom("inserted").select(eb.lit(1).as("one")),
                    ),
                  ),
                )
                .limit(1),
            )
            .selectFrom("inserted")
            .select([...CHILD_SNAPSHOT_SELECT, sql<boolean>`true`.as("created")])
            .unionAll((eb) =>
              eb
                .selectFrom("existing")
                .select([
                  ...CHILD_SNAPSHOT_SELECT,
                  sql<boolean>`false`.as("created"),
                ]),
            ),
        );
        const row = upserted.rows[0];
        if (!row) {
          return null;
        }

        const needHistory =
          !row.created && (Number(row.last_seq) > 0 || row.status !== "running");
        let history: WorkflowReplayEvent[] = [];
        if (needHistory) {
          const evRes = await run(
            tx,
            db
              .selectFrom("workflow_events_live")
              .select((eb) => [
                "seq",
                "kind",
                "slot",
                "payload",
                eb("payload", "is", null).as("payload_is_null"),
                "created_at",
              ])
              .where("workflow_id", "=", input.childId)
              .orderBy("seq", "asc"),
          );
          history = evRes.rows.map((ev) => ({
            seq: Number(ev.seq),
            kind: ev.kind,
            slot: ev.slot ?? null,
            payload: decodeJsonbValue(ev.payload, Boolean(ev.payload_is_null)),
            createdAt: toDate(ev.created_at),
          }));
        }

        return {
          id: row.id,
          parentId: row.parent_id ?? "",
          childSlot: row.child_slot ?? "",
          definitionName: row.definition_name,
          status: row.status as WorkflowStatus,
          lastSeq: Number(row.last_seq),
          seed: row.seed ?? null,
          args: decodeJsonbValue(row.args, Boolean(row.args_is_null)),
          metadata: decodeJsonbValue(row.metadata, Boolean(row.metadata_is_null)),
          result: decodeSettledResult(
            row.result,
            Boolean(row.result_is_null),
            Boolean(row.result_defined),
          ),
          resultDefined: Boolean(row.result_defined),
          error: (row.error as ClaimedChildWorkflowSnapshot["error"]) ?? null,
          terminationReason:
            (row.termination_reason as WorkflowTerminationReason | null) ?? null,
          attributes: (row.attributes as Record<string, unknown> | null) ?? {},
          events: (row.events as Record<string, boolean> | null) ?? {},
          patches: (row.patches as Record<string, boolean> | null) ?? {},
          createdAt: toDate(row.created_at),
          startedAt: toDate(row.started_at ?? row.created_at),
          scheduledAt: toDateOrNull(row.scheduled_at),
          deadlineAt: toDateOrNull(row.deadline_at),
          history,
        };
      });
    },

    /**
     * Append a batch of the child's events with its replay state, and resolve
     * the pending halts the child has now progressed past.
     */
    async commitChildWorkflowBatch(input) {
      const db = nataliaDb(ctx);
      const hasExternalStart = hasStartExternalCommands(input.outboundCommands);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!hasExternalStart) {
          const updated = await run(
            tx,
            db
              .with("updated", (qb) =>
                qb
                  .updateTable("workflows_live")
                  .set({
                    last_seq: input.newLastSeq,
                    attributes: jsonb(input.attributes),
                    events: jsonb(input.events),
                    patches: jsonb(input.patches),
                  })
                  .where("id", "=", input.childId)
                  .where("kind", "=", "child")
                  .where("status", "not in", TERMINAL_STATUSES)
                  .where((eb) =>
                    eb.exists(
                      eb
                        .selectFrom("workflows_live")
                        .select(eb.lit(1).as("one"))
                        .where("id", "=", input.rootWorkflowId)
                        .where("kind", "=", "workflow")
                        .where("lease_epoch", "=", input.rootExpectedLeaseEpoch),
                    ),
                  )
                  .returning("id"),
              )
              .with("appended", (qb) =>
                qb
                  .insertInto("workflow_events_live")
                  .columns([
                    "workflow_id",
                    "created_at",
                    "seq",
                    "kind",
                    "slot",
                    "payload",
                  ])
                  .expression((eb) =>
                    eb
                      .selectFrom(["updated", eventRows(input.newEvents)])
                      .select(["updated.id", ...eventColumns]),
                  ),
              )
              .with("resolved", (qb) =>
                qb
                  .updateTable("workflow_halts_live")
                  .set({ status: "resolved", updated_at: now })
                  .where("workflow_id", "in", (eb) =>
                    eb.selectFrom("updated").select("updated.id"),
                  )
                  .where("comp_id", "is", null)
                  .where("status", "=", "pending")
                  .where((eb) =>
                    eb.or([
                      eb("after_step_id", "is", null),
                      eb("after_step_id", "<", input.newLastSeq),
                    ]),
                  ),
              )
              .selectFrom("updated")
              .select("id")
              .$if(deps.hasWatchRelevantEvents(input.newEvents), (qb) =>
                qb.select(
                  sql<void>`pg_notify(${ctx.channels.workflowWatch}::text, updated.id)`.as(
                    "notified",
                  ),
                ),
              ),
          );
          if (updated.rowCount === 0) return false;
          await deps.executeOutboundCommands(tx, input.outboundCommands);
          return true;
        }

        const updated = await run(
          tx,
          db
            .updateTable("workflows_live")
            .set({
              last_seq: input.newLastSeq,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.childId)
            .where("kind", "=", "child")
            .where("status", "not in", TERMINAL_STATUSES)
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("workflows_live")
                  .select(eb.lit(1).as("one"))
                  .where("id", "=", input.rootWorkflowId)
                  .where("kind", "=", "workflow")
                  .where("lease_epoch", "=", input.rootExpectedLeaseEpoch),
              ),
            )
            .returning("id"),
        );
        if (updated.rowCount === 0) return false;

        const startedIds = await deps.executeOutboundCommands(
          tx,
          input.outboundCommands,
        );
        const enrichedEvents = enrichStartExternalEvents(
          input.newEvents,
          startedIds,
        );
        await deps.insertWorkflowEvents(tx, input.childId, enrichedEvents);
        await run(
          tx,
          db
            .updateTable("workflow_halts_live")
            .set({ status: "resolved", updated_at: now })
            .where("workflow_id", "=", input.childId)
            .where("comp_id", "is", null)
            .where("status", "=", "pending")
            .where((eb) =>
              eb.or([
                eb("after_step_id", "is", null),
                eb("after_step_id", "<", input.newLastSeq),
              ]),
            ),
        );
        if (deps.hasWatchRelevantEvents(enrichedEvents)) {
          await notify(tx, ctx.channels.workflowWatch, input.childId);
        }
        return true;
      });
    },

    /** Mark the child halted and open a pending halt record for its error. */
    async haltChildWorkflow(input) {
      const db = nataliaDb(ctx);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const updated = await run(
          tx,
          db
            .updateTable("workflows_live")
            .set({
              status: "halted",
              last_seq: input.lastSeq,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.childId)
            .where("kind", "=", "child")
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        const startedIds = await deps.executeOutboundCommands(
          tx,
          input.outboundCommands,
        );
        const enrichedEvents = enrichStartExternalEvents(
          input.newEvents,
          startedIds,
        );
        await deps.insertWorkflowEvents(tx, input.childId, enrichedEvents);

        await recordPendingHalt(
          ctx,
          tx,
          { workflowId: input.childId, compId: null },
          input.lastSeq,
          input,
        );

        if (deps.hasWatchRelevantEvents(enrichedEvents)) {
          await notify(tx, ctx.channels.workflowWatch, input.childId);
        }

        return true;
      });
    },

    /**
     * Settle the child with its outcome, close its pending halts and drop its
     * unread channel messages.
     */
    async finalizeChildWorkflow(input) {
      const db = nataliaDb(ctx);
      const watchChannel = ctx.channels.workflowWatch;
      const hasExternalStart = hasStartExternalCommands(input.outboundCommands);

      return ctx.transport.transaction(async (_raw, tx) => {
        let finalEvents = input.newEvents;
        if (hasExternalStart) {
          if (!(await rootLeaseIsCurrent(tx, db, input))) {
            return false;
          }
          const aliveChild = await run(
            tx,
            db
              .selectFrom("workflows_live")
              .select("id")
              .where("id", "=", input.childId)
              .where("kind", "=", "child")
              .where("status", "not in", TERMINAL_STATUSES)
              .forUpdate(),
          );
          if (!aliveChild.rows[0]) return false;
          const startedIds = await deps.executeOutboundCommands(
            tx,
            input.outboundCommands,
          );
          finalEvents = enrichStartExternalEvents(input.newEvents, startedIds);
        }

        const updated = await run(
          tx,
          db
            .with("updated", (qb) =>
              qb
                .updateTable("workflows_live")
                .set({
                  status: input.status,
                  result: jsonb(input.result),
                  result_defined: Boolean(input.resultDefined),
                  error: faultJsonb(input.error ? input.error : undefined),
                  termination_reason: input.terminationReason ?? null,
                  attributes: jsonb(input.attributes),
                  events: jsonb(input.events),
                  patches: jsonb(input.patches),
                  completed_at: input.status === "completed" ? now : null,
                  failed_at: input.status === "failed" ? now : null,
                  terminated_at: input.status === "terminated" ? now : null,
                })
                .where("id", "=", input.childId)
                .where("kind", "=", "child")
                .where("status", "not in", TERMINAL_STATUSES)
                .where((eb) =>
                  eb.exists(
                    eb
                      .selectFrom("workflows_live")
                      .select(eb.lit(1).as("one"))
                      .where("id", "=", input.rootWorkflowId)
                      .where("kind", "=", "workflow")
                      .where("lease_epoch", "=", input.rootExpectedLeaseEpoch),
                  ),
                )
                .returning("id"),
            )
            .with("appended", (qb) =>
              qb
                .insertInto("workflow_events_live")
                .columns([
                  "workflow_id",
                  "created_at",
                  "seq",
                  "kind",
                  "slot",
                  "payload",
                ])
                .expression((eb) =>
                  eb
                    .selectFrom(["updated", eventRows(finalEvents)])
                    .select(["updated.id", ...eventColumns]),
                ),
            )
            .with("closed_halts", (qb) =>
              qb
                .updateTable("workflow_halts_live")
                .set({
                  status:
                    input.status === "terminated" ? "abandoned" : "resolved",
                  updated_at: now,
                })
                .where("workflow_id", "in", (eb) =>
                  eb.selectFrom("updated").select("updated.id"),
                )
                .where("comp_id", "is", null)
                .where("status", "=", "pending"),
            )
            .with("dropped_channels", (qb) =>
              qb
                .deleteFrom("workflow_channels_live")
                .where("target_id", "in", (eb) =>
                  eb.selectFrom("updated").select("updated.id"),
                ),
            )
            .selectFrom("updated")
            .select([
              "id",
              sql<void>`pg_notify(${watchChannel}::text, updated.id)`.as(
                "notified",
              ),
            ]),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        if (!hasExternalStart) {
          await deps.executeOutboundCommands(tx, input.outboundCommands);
        }
        return true;
      });
    },

    /** Terminate the child and every live descendant of it. */
    async terminateChildWorkflow(input) {
      const db = nataliaDb(ctx);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const subtree = await run(
          tx,
          db
            .withRecursive("subtree", (qb) =>
              qb
                .selectFrom("workflows_live")
                .select("id")
                .where("id", "=", input.childId)
                .where("kind", "=", "child")
                .unionAll(
                  qb
                    .selectFrom("workflows_live as c")
                    .innerJoin("subtree as s", "c.parent_id", "s.id")
                    .select("c.id")
                    .where("c.kind", "=", "child"),
                ),
            )
            .selectFrom("subtree")
            .select("id"),
        );
        const ids = subtree.rows.map((r) => r.id);
        if (ids.length === 0) {
          return true;
        }
        const idList = sql<string[]>`${ids}::text[]`;

        await run(
          tx,
          db
            .updateTable("workflows_live")
            .set({
              status: "terminated",
              termination_reason: input.reason,
              terminated_at: now,
            })
            .where((eb) => eb("id", "=", eb.fn.any(idList)))
            .where("kind", "=", "child")
            .where("status", "not in", TERMINAL_STATUSES),
        );

        await run(
          tx,
          db
            .updateTable("workflow_halts_live")
            .set({ status: "abandoned", updated_at: now })
            .where((eb) => eb("workflow_id", "=", eb.fn.any(idList)))
            .where("comp_id", "is", null)
            .where("status", "=", "pending"),
        );

        await run(
          tx,
          db
            .deleteFrom("workflow_channels_live")
            .where((eb) => eb("target_id", "=", eb.fn.any(idList))),
        );

        for (const id of ids) {
          await notify(tx, ctx.channels.workflowWatch, id);
        }

        return true;
      });
    },
  };
}
