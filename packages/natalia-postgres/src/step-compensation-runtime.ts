import { sql } from "kysely";
import type {
  CompensationBlockStatus,
  StepCompensationTerminalStatus,
  WorkflowId,
} from "natalia";
import type {
  StorageBackend,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowReplayEvent,
} from "natalia/driver";
import { decodeJsonbValue, decodeSettledResult, toDate } from "./codec";
import { rootLeaseIsCurrent } from "./child-workflow-runtime";
import type { BackendContext } from "./context";
import { recordPendingHalt } from "./halts";
import { anyOf, jsonb, notify, now, run } from "./kysely";
import {
  enrichStartExternalEvents,
  eventColumns,
  eventRows,
  hasStartExternalCommands,
} from "./outbound-commands";
import { nataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import {
  applyCompSkip,
  lockLiveRoot,
  queueWorkflowSignal,
} from "./workflow-inbox";

/** Operations of other backend parts that compensation commits rely on. */
export interface StepCompensationRuntimeDeps {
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

type StepCompensationRuntimeMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "upsertStepCompensation"
  | "commitStepCompensationBatch"
  | "haltStepCompensation"
  | "finalizeStepCompensation"
  | "skipStepCompensation"
>;

const TERMINAL_STATUSES = ["completed", "skipped"] as const;

const COMP_SNAPSHOT_COLUMNS = [
  "id",
  "root_id",
  "definition_name",
  "status",
  "last_seq",
  "args",
  sql<boolean>`args is null`.as("args_is_null"),
  "result",
  sql<boolean>`result is null`.as("result_is_null"),
  "result_defined",
  "info",
  "attributes",
  "events",
  "patches",
  "created_at",
  "started_at",
] as const;

const COMP_SNAPSHOT_SELECT = [
  "id",
  "root_id",
  "definition_name",
  "status",
  "last_seq",
  "args",
  "args_is_null",
  "result",
  "result_is_null",
  "result_defined",
  "info",
  "attributes",
  "events",
  "patches",
  "created_at",
  "started_at",
] as const;

/**
 * Step compensation blocks as driven by the executor of their root workflow,
 * plus the operator's skip. Executor writes are fenced on the root's lease
 * epoch and report a lost lease (or an already settled block) by returning
 * `false` / `null`.
 */
export function stepCompensationRuntimeMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: StepCompensationRuntimeDeps,
): StepCompensationRuntimeMethods<TRaw> {
  return {
    /** Create the block if it does not exist yet and load it with its history. */
    async upsertStepCompensation(input) {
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
                  "status",
                  "args",
                  "info",
                  "started_at",
                ])
                .expression((eb) =>
                  eb
                    .selectFrom("lease_ok")
                    .select([
                      now.as("created_at"),
                      eb.cast<string>(eb.val(input.compId), "text").as("id"),
                      eb
                        .cast<string>(eb.val("step_compensation"), "text")
                        .as("kind"),
                      eb
                        .cast<string>(eb.val(input.stepName), "text")
                        .as("definition_name"),
                      eb
                        .cast<string>(eb.val(input.rootWorkflowId), "text")
                        .as("root_id"),
                      eb
                        .cast<string>(eb.val(input.rootDefinitionName), "text")
                        .as("root_definition_name"),
                      eb
                        .cast<string>(eb.val(input.rootWorkflowId), "text")
                        .as("parent_id"),
                      eb.cast<string>(eb.val("running"), "text").as("status"),
                      jsonb(input.args).as("args"),
                      jsonb(input.info).as("info"),
                      now.as("started_at"),
                    ]),
                )
                .onConflict((oc) => oc.column("id").doNothing())
                .returning(COMP_SNAPSHOT_COLUMNS),
            )
            .with("existing", (qb) =>
              qb
                .selectFrom("workflows_live")
                .select(COMP_SNAPSHOT_COLUMNS)
                .where("id", "=", input.compId)
                .where("kind", "=", "step_compensation")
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
            .select([...COMP_SNAPSHOT_SELECT, sql<boolean>`true`.as("created")])
            .unionAll((eb) =>
              eb
                .selectFrom("existing")
                .select([
                  ...COMP_SNAPSHOT_SELECT,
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
              .where("workflow_id", "=", input.compId)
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
          workflowId: row.root_id as WorkflowId,
          stepName: row.definition_name,
          status: row.status as CompensationBlockStatus,
          lastSeq: Number(row.last_seq),
          args: decodeJsonbValue(row.args, Boolean(row.args_is_null)),
          result: decodeSettledResult(
            row.result,
            Boolean(row.result_is_null),
            Boolean(row.result_defined),
          ),
          resultDefined: Boolean(row.result_defined),
          info: row.info ?? null,
          attributes: (row.attributes as Record<string, unknown> | null) ?? {},
          events: (row.events as Record<string, boolean> | null) ?? {},
          patches: (row.patches as Record<string, boolean> | null) ?? {},
          createdAt: toDate(row.created_at),
          startedAt: toDate(row.started_at ?? row.created_at),
          history,
        };
      });
    },

    /**
     * Append a batch of the block's events with its replay state, and resolve
     * the pending halts the block has now progressed past.
     */
    async commitStepCompensationBatch(input) {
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
                  .where("id", "=", input.compId)
                  .where("kind", "=", "step_compensation")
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
                  .where("comp_id", "in", (eb) =>
                    eb.selectFrom("updated").select("updated.id"),
                  )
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
            .where("id", "=", input.compId)
            .where("kind", "=", "step_compensation")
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
        await deps.insertWorkflowEvents(tx, input.compId, enrichedEvents);
        await run(
          tx,
          db
            .updateTable("workflow_halts_live")
            .set({ status: "resolved", updated_at: now })
            .where("comp_id", "=", input.compId)
            .where("status", "=", "pending")
            .where((eb) =>
              eb.or([
                eb("after_step_id", "is", null),
                eb("after_step_id", "<", input.newLastSeq),
              ]),
            ),
        );
        if (deps.hasWatchRelevantEvents(enrichedEvents)) {
          await notify(tx, ctx.channels.workflowWatch, input.compId);
        }
        return true;
      });
    },

    /** Mark the block halted and open a pending halt record for its error. */
    async haltStepCompensation(input) {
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
              halted_at: now,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.compId)
            .where("kind", "=", "step_compensation")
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
        await deps.insertWorkflowEvents(tx, input.compId, enrichedEvents);

        await recordPendingHalt(
          ctx,
          tx,
          { workflowId: input.rootWorkflowId, compId: input.compId },
          input.lastSeq,
          input,
        );

        if (deps.hasWatchRelevantEvents(enrichedEvents)) {
          await notify(tx, ctx.channels.workflowWatch, input.compId);
        }

        return true;
      });
    },

    /**
     * Complete the block with its result, resolve its pending halts and drop
     * its unread channel messages.
     */
    async finalizeStepCompensation(input) {
      const db = nataliaDb(ctx);
      const watchChannel = ctx.channels.workflowWatch;
      const hasExternalStart = hasStartExternalCommands(input.outboundCommands);

      return ctx.transport.transaction(async (_raw, tx) => {
        let finalEvents = input.newEvents;
        if (hasExternalStart) {
          if (!(await rootLeaseIsCurrent(tx, db, input))) {
            return false;
          }
          const aliveComp = await run(
            tx,
            db
              .selectFrom("workflows_live")
              .select("id")
              .where("id", "=", input.compId)
              .where("kind", "=", "step_compensation")
              .where("status", "not in", TERMINAL_STATUSES)
              .forUpdate(),
          );
          if (!aliveComp.rows[0]) return false;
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
                  status: "completed",
                  result: jsonb(input.result),
                  result_defined: Boolean(input.resultDefined),
                  attributes: jsonb(input.attributes),
                  events: jsonb(input.events),
                  patches: jsonb(input.patches),
                  completed_at: now,
                })
                .where("id", "=", input.compId)
                .where("kind", "=", "step_compensation")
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
            .with("resolved", (qb) =>
              qb
                .updateTable("workflow_halts_live")
                .set({ status: "resolved", updated_at: now })
                .where("comp_id", "in", (eb) =>
                  eb.selectFrom("updated").select("updated.id"),
                )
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

    /**
     * Operator action: settle an unfinished block as skipped with the given
     * result, terminate the children it spawned and wake its root workflow.
     * When the root workflow is held, the skip goes to its inbox for its
     * owner to apply.
     */
    async skipStepCompensation(
      raw,
      workflowDefinitionNames,
      stepName,
      compId,
      result,
      resultDefined,
    ) {
      if (workflowDefinitionNames.length === 0) {
        return { status: "not_found" };
      }
      const exec = ctx.execFor(raw);
      const db = nataliaDb(ctx);
      const skip = { compId, stepName, result, resultDefined };

      const liveRow = (
        await run(
          exec,
          db
            .selectFrom("workflows_live")
            .select(["root_id", "root_definition_name", "status"])
            .where("id", "=", compId)
            .where("kind", "=", "step_compensation")
            .where("definition_name", "=", stepName)
            .where("root_definition_name", "=", anyOf(workflowDefinitionNames))
            .limit(1),
        )
      ).rows[0];

      if (liveRow) {
        if (
          !TERMINAL_STATUSES.includes(
            liveRow.status as StepCompensationTerminalStatus,
          )
        ) {
          const accepted = await ctx.atomic(raw, async (tx) => {
            const root = await lockLiveRoot(ctx, tx, liveRow.root_id);
            if (!root) return false;
            if (root.held) {
              return queueWorkflowSignal(
                ctx,
                tx,
                liveRow.root_definition_name,
                liveRow.root_id,
                "comp_skip",
                skip,
              );
            }
            return applyCompSkip(ctx, tx, liveRow.root_definition_name, skip);
          });
          if (accepted) return { status: "skipped" };

          const refreshed = (
            await run(
              exec,
              db
                .selectFrom("workflows_live")
                .select("status")
                .where("id", "=", compId)
                .where("kind", "=", "step_compensation")
                .limit(1),
            )
          ).rows[0];
          if (refreshed) {
            return {
              status: "already_terminal",
              current: refreshed.status as StepCompensationTerminalStatus,
            };
          }
        } else {
          return {
            status: "already_terminal",
            current: liveRow.status as StepCompensationTerminalStatus,
          };
        }
      }

      const archTerm = await run(
        exec,
        db
          .selectFrom("workflows_archive")
          .select("status")
          .where("id", "=", compId)
          .where("kind", "=", "step_compensation")
          .where("definition_name", "=", stepName)
          .where("root_definition_name", "=", anyOf(workflowDefinitionNames))
          .orderBy("finished_at", "desc")
          .limit(1),
      );
      if (archTerm.rows[0]) {
        return {
          status: "already_terminal",
          current: archTerm.rows[0].status as StepCompensationTerminalStatus,
        };
      }

      return { status: "not_found" };
    },
  };
}
