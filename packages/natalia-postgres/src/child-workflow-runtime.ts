import { sql, type Kysely } from "kysely";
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
import { jsonb, notify, now, run } from "./kysely";
import { workflowDb, type WorkflowTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";

/** Operations of other backend parts that child workflow commits rely on. */
export interface ChildWorkflowRuntimeDeps {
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

type ChildWorkflowRuntimeMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "upsertChildWorkflow"
  | "commitChildWorkflowBatch"
  | "haltChildWorkflow"
  | "finalizeChildWorkflow"
  | "terminateChildWorkflow"
>;

const TERMINAL_STATUSES = ["completed", "failed", "terminated"] as const;

/** Whether the root workflow is still on the lease epoch the caller holds. */
export async function rootLeaseIsCurrent(
  tx: SqlExecutor,
  db: Kysely<WorkflowTables>,
  root: {
    readonly rootWorkflowId: string;
    readonly rootExpectedLeaseEpoch: number;
  },
): Promise<boolean> {
  const fenced = await run(
    tx,
    db
      .selectFrom("live")
      .select("id")
      .where("id", "=", root.rootWorkflowId)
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
  const eventsLiveTable = (rootDefinitionName: string) =>
    ctx.naming.workflowTableNames(rootDefinitionName).eventsLive;

  return {
    /** Create the child if it does not exist yet and load it with its history. */
    async upsertChildWorkflow(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return null;
        }

        await run(
          tx,
          db
            .insertInto("children_live")
            .values({
              id: input.childId,
              parent_id: input.parentId,
              parent_is_comp: input.parentIsComp,
              child_slot: input.childSlot,
              definition_name: input.childDefinitionName,
              status: "running",
              seed: input.seed,
              args: jsonb(input.args),
              metadata: jsonb(input.metadata),
              started_at: now,
              scheduled_at: input.scheduledAt
                ? input.scheduledAt.toISOString()
                : null,
              deadline_at: input.deadlineAt
                ? input.deadlineAt.toISOString()
                : null,
            })
            .onConflict((oc) => oc.column("id").doNothing()),
        );

        const childRes = await run(
          tx,
          db
            .selectFrom("children_live")
            .select((eb) => [
              "id",
              "parent_id",
              "child_slot",
              "definition_name",
              "status",
              "last_seq",
              "seed",
              "args",
              eb("args", "is", null).as("args_is_null"),
              "metadata",
              eb("metadata", "is", null).as("metadata_is_null"),
              "result",
              eb("result", "is", null).as("result_is_null"),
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
            ])
            .where("id", "=", input.childId)
            .limit(1),
        );
        const row = childRes.rows[0];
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
            .where("workflow_id", "=", input.childId)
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
          parentId: row.parent_id,
          childSlot: row.child_slot,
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
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const updated = await run(
          tx,
          db
            .updateTable("children_live")
            .set({
              last_seq: input.newLastSeq,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.childId)
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable(input.rootDefinitionName),
          input.childId,
          input.newEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        await run(
          tx,
          db
            .updateTable("halts_live")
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

        if (deps.hasWatchRelevantEvents(input.newEvents)) {
          await notify(
            tx,
            ctx.channels.workflowWatch(input.rootDefinitionName),
            input.childId,
          );
        }

        return true;
      });
    },

    /** Mark the child halted and open a pending halt record for its error. */
    async haltChildWorkflow(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const updated = await run(
          tx,
          db
            .updateTable("children_live")
            .set({
              status: "halted",
              last_seq: input.lastSeq,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.childId)
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable(input.rootDefinitionName),
          input.childId,
          input.newEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        const nextHalt = await run(
          tx,
          db
            .selectFrom("halts_live")
            .select(
              sql<number>`coalesce(max(${sql.ref("id")}), 0)::int + 1`.as(
                "next_id",
              ),
            )
            .where("workflow_id", "=", input.childId),
        );
        const haltId = Number(nextHalt.rows[0]?.next_id ?? 1);

        await run(
          tx,
          db.insertInto("halts_live").values({
            id: haltId,
            workflow_id: input.childId,
            comp_id: null,
            after_step_id: input.lastSeq,
            status: "pending",
            error_type: input.errorType,
            error_message: input.errorMessage,
            error_stacktrace: input.errorStacktrace,
            error_details: jsonb(input.errorDetails),
          }),
        );

        return true;
      });
    },

    /**
     * Settle the child with its outcome, close its pending halts and drop its
     * unread channel messages.
     */
    async finalizeChildWorkflow(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const nowIso = new Date().toISOString();

        const updated = await run(
          tx,
          db
            .updateTable("children_live")
            .set({
              status: input.status,
              result: jsonb(input.result),
              result_defined: Boolean(input.resultDefined),
              error: jsonb(input.error ? input.error : undefined),
              termination_reason: input.terminationReason ?? null,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
              completed_at: input.status === "completed" ? nowIso : null,
              failed_at: input.status === "failed" ? nowIso : null,
              terminated_at: input.status === "terminated" ? nowIso : null,
            })
            .where("id", "=", input.childId)
            .where("status", "not in", TERMINAL_STATUSES)
            .returning("id"),
        );
        if (updated.rowCount === 0) {
          return false;
        }

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable(input.rootDefinitionName),
          input.childId,
          input.newEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        await run(
          tx,
          db
            .updateTable("halts_live")
            .set({
              status: input.status === "terminated" ? "abandoned" : "resolved",
              updated_at: now,
            })
            .where("workflow_id", "=", input.childId)
            .where("comp_id", "is", null)
            .where("status", "=", "pending"),
        );

        await run(
          tx,
          db.deleteFrom("channels_live").where("target_id", "=", input.childId),
        );

        await notify(
          tx,
          ctx.channels.workflowWatch(input.rootDefinitionName),
          input.childId,
        );

        return true;
      });
    },

    /** Terminate the child and every live descendant of it. */
    async terminateChildWorkflow(input) {
      const db = workflowDb(ctx, input.rootDefinitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await rootLeaseIsCurrent(tx, db, input))) {
          return false;
        }

        const subtree = await run(
          tx,
          db
            .withRecursive("subtree", (qb) =>
              qb
                .selectFrom("children_live")
                .select("id")
                .where("id", "=", input.childId)
                .unionAll(
                  qb
                    .selectFrom("children_live as c")
                    .innerJoin("subtree as s", "c.parent_id", "s.id")
                    .select("c.id"),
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

        const nowIso = new Date().toISOString();
        await run(
          tx,
          db
            .updateTable("children_live")
            .set({
              status: "terminated",
              termination_reason: input.reason,
              terminated_at: nowIso,
            })
            .where((eb) => eb("id", "=", eb.fn.any(idList)))
            .where("status", "not in", TERMINAL_STATUSES),
        );

        await run(
          tx,
          db
            .updateTable("halts_live")
            .set({ status: "abandoned", updated_at: nowIso })
            .where((eb) => eb("workflow_id", "=", eb.fn.any(idList)))
            .where("comp_id", "is", null)
            .where("status", "=", "pending"),
        );

        await run(
          tx,
          db
            .deleteFrom("channels_live")
            .where((eb) => eb("target_id", "=", eb.fn.any(idList))),
        );

        const watchChannel = ctx.channels.workflowWatch(input.rootDefinitionName);
        for (const id of ids) {
          await notify(tx, watchChannel, id);
        }

        return true;
      });
    },
  };
}
