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
import { jsonb, notify, now, run } from "./kysely";
import { workflowDb } from "./schema";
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
    eventsLiveTable: string,
    workflowId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): Promise<void>;
  executeOutboundCommands(
    tx: SqlExecutor,
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): Promise<void>;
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
  const eventsLiveTable = (rootDefinitionName: string) =>
    ctx.naming.workflowTableNames(rootDefinitionName).eventsLive;

  return {
    /** Create the block if it does not exist yet and load it with its history. */
    async upsertStepCompensation(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return null;
        }

        await run(
          tx,
          db
            .insertInto("comp_live")
            .values({
              created_at: now,
              id: input.compId,
              workflow_id: input.rootWorkflowId,
              step_name: input.stepName,
              status: "running",
              args: jsonb(input.args),
              info: jsonb(input.info),
              started_at: now,
            })
            .onConflict((oc) => oc.column("id").doNothing()),
        );

        const compRes = await run(
          tx,
          db
            .selectFrom("comp_live")
            .select((eb) => [
              "id",
              "workflow_id",
              "step_name",
              "status",
              "last_seq",
              "args",
              eb("args", "is", null).as("args_is_null"),
              "result",
              eb("result", "is", null).as("result_is_null"),
              "result_defined",
              "info",
              "attributes",
              "events",
              "patches",
              "created_at",
              "started_at",
            ])
            .where("id", "=", input.compId)
            .limit(1),
        );
        const row = compRes.rows[0];
        if (!row) {
          return null;
        }

        const evRes = await run(
          tx,
          db
            .selectFrom("events_live")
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
        const history: WorkflowReplayEvent[] = evRes.rows.map((ev) => ({
          seq: Number(ev.seq),
          kind: ev.kind,
          slot: ev.slot ?? null,
          payload: decodeJsonbValue(ev.payload, Boolean(ev.payload_is_null)),
          createdAt: toDate(ev.created_at),
        }));

        return {
          id: row.id,
          workflowId: row.workflow_id as WorkflowId,
          stepName: row.step_name,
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
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const updated = await run(
          tx,
          db
            .updateTable("comp_live")
            .set({
              last_seq: input.newLastSeq,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.compId)
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable(input.rootDefinitionName),
          input.compId,
          input.newEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        await run(
          tx,
          db
            .updateTable("halts_live")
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

        if (deps.hasWatchRelevantEvents(input.newEvents)) {
          await notify(
            tx,
            ctx.channels.workflowWatch(input.rootDefinitionName),
            input.compId,
          );
        }

        return true;
      });
    },

    /** Mark the block halted and open a pending halt record for its error. */
    async haltStepCompensation(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const updated = await run(
          tx,
          db
            .updateTable("comp_live")
            .set({
              status: "halted",
              last_seq: input.lastSeq,
              halted_at: now,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.compId)
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable(input.rootDefinitionName),
          input.compId,
          input.newEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        await recordPendingHalt(
          ctx,
          tx,
          input.rootDefinitionName,
          { workflowId: input.rootWorkflowId, compId: input.compId },
          input.lastSeq,
          input,
        );

        if (deps.hasWatchRelevantEvents(input.newEvents)) {
          await notify(
            tx,
            ctx.channels.workflowWatch(input.rootDefinitionName),
            input.compId,
          );
        }

        return true;
      });
    },

    /**
     * Complete the block with its result, resolve its pending halts and drop
     * its unread channel messages.
     */
    async finalizeStepCompensation(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const updated = await run(
          tx,
          db
            .updateTable("comp_live")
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
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable(input.rootDefinitionName),
          input.compId,
          input.newEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        await run(
          tx,
          db
            .updateTable("halts_live")
            .set({ status: "resolved", updated_at: now })
            .where("comp_id", "=", input.compId)
            .where("status", "=", "pending"),
        );

        await run(
          tx,
          db.deleteFrom("channels_live").where("target_id", "=", input.compId),
        );

        await notify(
          tx,
          ctx.channels.workflowWatch(input.rootDefinitionName),
          input.compId,
        );

        return true;
      });
    },

    /**
     * Operator action: settle an unfinished block as skipped with the given
     * result, terminate the children it spawned and wake its root workflow.
     * When the root workflow is held, the skip goes to its inbox for its
     * owner to apply. The block is looked up in each of
     * `workflowDefinitionNames` in turn.
     */
    async skipStepCompensation(
      raw,
      workflowDefinitionNames,
      stepName,
      compId,
      result,
      resultDefined,
    ) {
      const exec = ctx.execFor(raw);
      const skip = { compId, stepName, result, resultDefined };

      for (const wfName of workflowDefinitionNames) {
        const db = workflowDb(ctx, wfName);

        const unfinished = (
          await run(
            exec,
            db
              .selectFrom("comp_live")
              .select("workflow_id")
              .where("id", "=", compId)
              .where("step_name", "=", stepName)
              .where("status", "not in", TERMINAL_STATUSES),
          )
        ).rows[0];

        if (unfinished) {
          const rootWfId = unfinished.workflow_id;
          const accepted = await ctx.atomic(raw, async (tx) => {
            const root = await lockLiveRoot(ctx, tx, wfName, rootWfId);
            if (!root) return false;
            if (root.held) {
              return queueWorkflowSignal(ctx, tx, wfName, rootWfId, "comp_skip", skip);
            }
            return applyCompSkip(ctx, tx, wfName, skip);
          });
          if (accepted) return { status: "skipped" };
        }

        const liveTerm = await run(
          exec,
          db
            .selectFrom("comp_live")
            .select("status")
            .where("id", "=", compId)
            .where("step_name", "=", stepName)
            .limit(1),
        );
        if (liveTerm.rows[0]) {
          return {
            status: "already_terminal",
            current: liveTerm.rows[0].status as StepCompensationTerminalStatus,
          };
        }

        const archTerm = await run(
          exec,
          db
            .selectFrom("comp_archive")
            .select("status")
            .where("id", "=", compId)
            .where("step_name", "=", stepName)
            .orderBy("finished_at", "desc")
            .limit(1),
        );
        if (archTerm.rows[0]) {
          return {
            status: "already_terminal",
            current: archTerm.rows[0].status as StepCompensationTerminalStatus,
          };
        }
      }

      return { status: "not_found" };
    },
  };
}
