import type {
  WorkflowId,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import { sql, type SqlBool } from "kysely";
import {
  decodeJsonbValue,
  decodeSettledResult,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import type { PostgresEventHub } from "./event-hub";
import { recordPendingHalt } from "./halts";
import {
  anyOf,
  jsonb,
  notify,
  now,
  run,
  timestamptz,
} from "./kysely";
import { freeOfWorkers, heldByWorker } from "./workers";
import {
  enrichStartExternalEvents,
  eventColumns,
  eventRows,
  executeOutboundCommands,
  hasStartExternalCommands,
  hasWatchRelevantEvents,
  insertWorkflowEvents,
  type OutboundCommandDeps,
} from "./outbound-commands";
import { cancelRequestsOwnedBy } from "./requests";
import { nataliaDb } from "./schema";
import {
  archiveTreesAsTerminated,
  finalizeAndArchiveWorkflow,
} from "./workflow-archive";
import {
  applySigkill,
  applySigterm,
  applyWorkflowInboxEntries,
  lockLiveRoot,
  queueWorkflowSignal,
  takeWorkflowInboxes,
  type InboxEntry,
} from "./workflow-inbox";

type WorkflowRuntimeMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "subscribeEngineWakeup"
  | "subscribeWorkflowSettlement"
  | "requeueHaltedWorkflows"
  | "expireOverdueWorkflows"
  | "claimEligibleWorkflows"
  | "commitWorkflowBatch"
  | "releaseWorkflowLease"
  | "haltWorkflow"
  | "finalizeWorkflow"
  | "applyWorkflowInbox"
  | "signalWorkflowTerminate"
  | "fetchWorkflowWaitSnapshot"
>;

/** A root workflow is addressed by its id when given, else by its idempotency key. */
function targetFilter(target: {
  readonly id?: string;
  readonly idempotencyKey?: string;
}): { column: "id" | "idempotency_key"; value: string } {
  return target.id
    ? { column: "id", value: target.id }
    : { column: "idempotency_key", value: target.idempotencyKey ?? "" };
}

/**
 * Execution of root workflows by engines — claiming, committing progress,
 * halting and settling — and the operator signals that terminate them.
 */
export function workflowRuntimeMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: OutboundCommandDeps,
  events: PostgresEventHub,
): WorkflowRuntimeMethods<TRaw> {
  return {
    subscribeEngineWakeup(callback) {
      return events.subscribeEngineWakeup(callback);
    },

    subscribeWorkflowSettlement(definitionName, idempotencyKey, callback) {
      return events.subscribeTarget(
        ctx.channels.workflowSettlement,
        ctx.channels.workflowSettlementKey(definitionName, idempotencyKey),
        callback,
      );
    },

    /**
     * Put every halted instance owned by `definitionName` back to running and
     * make the halted root workflows claimable at once; returns how many roots.
     * A halted root is held by nobody; children and compensation blocks of a
     * root an engine holds are left to that engine.
     */
    async requeueHaltedWorkflows(definitionName) {
      const db = nataliaDb(ctx);
      const heldRoots = db
        .selectFrom("workflows_live")
        .select("id")
        .where("kind", "=", "workflow")
        .where("definition_name", "=", definitionName)
        .where(heldByWorker(ctx, "lease_owner"));
      return ctx.transport.transaction(async (_raw, tx) => {
        const requeued = await run(
          tx,
          db
            .updateTable("workflows_live")
            .set((eb) => ({
              status: "running",
              wake_at: eb
                .case()
                .when("kind", "=", "workflow")
                .then(now)
                .else(eb.ref("wake_at"))
                .end(),
              lease_owner: eb
                .case()
                .when("kind", "=", "workflow")
                .then(sql<string | null>`null::text`)
                .else(eb.ref("lease_owner"))
                .end(),
            }))
            .where("root_definition_name", "=", definitionName)
            .where("status", "=", "halted")
            .where("root_id", "not in", heldRoots)
            .returning("kind"),
        );
        return requeued.rows.filter((r) => r.kind === "workflow").length;
      });
    },

    /**
     * Terminate the unsettled workflows past their deadline and archive them
     * with everything they own; returns their ids.
     */
    async expireOverdueWorkflows(definitionName) {
      return ctx.transport.transaction(async (_raw, tx) => {
        const finishedAt = now;
        const overdue = await archiveTreesAsTerminated(
          ctx,
          tx,
          // A workflow an engine holds is ended by that engine when its
          // deadline passes.
          (eb) =>
            eb.and([
              eb("definition_name", "=", definitionName),
              eb("deadline_at", "is not", null),
              eb("deadline_at", "<=", now),
              eb("status", "in", ["pending", "running"]),
              freeOfWorkers(ctx, "lease_owner"),
            ]),
          "deadline_exceeded",
          finishedAt,
        );

        const expiredIds: string[] = [];
        for (const row of overdue) {
          expiredIds.push(row.id);
          await cancelRequestsOwnedBy(ctx, tx, row.id, finishedAt);
          await notify(
            tx,
            ctx.channels.workflowSettlement,
            ctx.channels.workflowSettlementKey(definitionName, row.idempotency_key),
          );
        }
        return expiredIds;
      });
    },

    /**
     * Lease up to `limit` runnable workflows to `executorId`, longest-waiting
     * first, under a new lease epoch, apply the signals waiting in their
     * inboxes, and load each one's replay history.
     */
    async claimEligibleWorkflows(definitionName, executorId, limit) {
      if (limit <= 0) return [];
      const db = nataliaDb(ctx);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("workflows_live")
            .select("id")
            .where("kind", "=", "workflow")
            .where("definition_name", "=", definitionName)
            .where("status", "in", ["pending", "running"])
            .where((eb) =>
              eb.or([
                eb("wake_at", "is", null),
                eb("wake_at", "<=", now),
                eb.exists(
                  eb
                    .selectFrom("workflow_inbox")
                    .select("workflow_inbox.workflow_id")
                    .whereRef("workflow_inbox.workflow_id", "=", "workflows_live.id"),
                ),
              ]),
            )
            .where(freeOfWorkers(ctx, "lease_owner"))
            .where((eb) =>
              eb.or([eb("deadline_at", "is", null), eb("deadline_at", ">", now)]),
            )
            .orderBy((eb) => eb.fn.coalesce("wake_at", "created_at"), "asc")
            .orderBy("created_at", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .with("claimed", (qb) =>
          qb
            .updateTable("workflows_live as w")
            .from("candidates")
            .set((eb) => ({
              status: "running",
              lease_owner: executorId,
              lease_epoch: eb("w.lease_epoch", "+", eb.lit(1)),
              started_at: eb.fn.coalesce("w.started_at", now),
            }))
            .whereRef("w.id", "=", "candidates.id")
            .returning((eb) => [
              "w.id",
              "w.idempotency_key",
              "w.sigterm_requested",
              "w.lease_epoch",
              "w.last_seq",
              "w.seed",
              "w.args",
              eb("w.args", "is", null).as("args_is_null"),
              "w.metadata",
              eb("w.metadata", "is", null).as("metadata_is_null"),
              "w.attributes",
              "w.events",
              "w.patches",
              "w.created_at",
              "w.started_at",
              "w.scheduled_at",
              "w.deadline_at",
            ]),
        )
        .with("taken_inbox", (qb) =>
          qb
            .deleteFrom("workflow_inbox")
            .where("workflow_id", "in", (eb) =>
              eb.selectFrom("claimed").select("id"),
            )
            .returning(["seq", "workflow_id", "kind", "payload"]),
        )
        .with("inbox_by_wf", (qb) =>
          qb
            .selectFrom("taken_inbox")
            .select([
              "workflow_id",
              sql<
                readonly InboxEntry[]
              >`jsonb_agg(jsonb_build_object('kind', kind, 'payload', payload) ORDER BY seq ASC)`.as(
                "inbox_entries",
              ),
            ])
            .groupBy("workflow_id"),
        )
        .selectFrom("claimed as c")
        .leftJoin("inbox_by_wf as i", "i.workflow_id", "c.id")
        .selectAll("c")
        .select("i.inbox_entries");

      return ctx.transport.transaction(async (_raw, tx) => {
        const claimed = await run(tx, claim);
        if (claimed.rows.length === 0) return [];

        const alive: Array<{
          readonly row: (typeof claimed.rows)[number];
          readonly sigtermRequested: boolean;
        }> = [];
        for (const row of claimed.rows) {
          const entries = row.inbox_entries ?? [];
          const applied =
            entries.length > 0
              ? await applyWorkflowInboxEntries(
                  ctx,
                  tx,
                  definitionName,
                  row.id,
                  entries,
                )
              : [];
          if (applied.some((signal) => signal.kind === "sigkill")) continue;
          const sigtermRequested =
            Boolean(row.sigterm_requested) ||
            applied.some((signal) => signal.kind === "sigterm");
          alive.push({ row, sigtermRequested });
        }

        const withHistoryIds = alive
          .filter(({ row }) => Number(row.last_seq) > 0)
          .map(({ row }) => row.id);
        const historyByWorkflow = new Map<
          string,
          Array<{
            readonly seq: number;
            readonly kind: string;
            readonly slot: string | null;
            readonly payload: unknown;
            readonly createdAt: Date;
          }>
        >();
        if (withHistoryIds.length > 0) {
          const history = await run(
            tx,
            db
              .selectFrom("workflow_events_live")
              .select((eb) => [
                "workflow_id",
                "seq",
                "kind",
                "slot",
                "payload",
                eb("payload", "is", null).as("payload_is_null"),
                "created_at",
              ])
              .where("workflow_id", "=", anyOf(withHistoryIds))
              .orderBy("workflow_id", "asc")
              .orderBy("seq", "asc"),
          );
          for (const ev of history.rows) {
            let list = historyByWorkflow.get(ev.workflow_id);
            if (!list) {
              list = [];
              historyByWorkflow.set(ev.workflow_id, list);
            }
            list.push({
              seq: Number(ev.seq),
              kind: ev.kind,
              slot: ev.slot ?? null,
              payload: decodeJsonbValue(
                ev.payload,
                Boolean(ev.payload_is_null),
              ),
              createdAt: toDate(ev.created_at),
            });
          }
        }

        return alive.map(({ row, sigtermRequested }) => ({
          id: row.id as WorkflowId,
          definitionName,
          idempotencyKey: row.idempotency_key ?? "",
          sigtermRequested,
          leaseEpoch: Number(row.lease_epoch),
          lastSeq: Number(row.last_seq),
          seed: row.seed ?? null,
          args: decodeJsonbValue(row.args, Boolean(row.args_is_null)),
          metadata: decodeJsonbValue(
            row.metadata,
            Boolean(row.metadata_is_null),
          ),
          attributes:
            (row.attributes as Record<string, unknown> | null) ?? {},
          events: (row.events as Record<string, boolean> | null) ?? {},
          patches: (row.patches as Record<string, boolean> | null) ?? {},
          createdAt: toDate(row.created_at),
          startedAt: toDate(row.started_at),
          scheduledAt: toDateOrNull(row.scheduled_at),
          deadlineAt: toDateOrNull(row.deadline_at),
          history: historyByWorkflow.get(row.id) ?? [],
        }));
      });
    },

    async releaseWorkflowLease(definitionName, workflowId, expectedLeaseEpoch) {
      const db = nataliaDb(ctx);
      const released = await run(
        ctx.transport,
        db
          .updateTable("workflows_live")
          .set({ lease_owner: null, wake_at: now })
          .where("id", "=", workflowId)
          .where("kind", "=", "workflow")
          .where("lease_epoch", "=", expectedLeaseEpoch)
          .where("lease_owner", "is not", null),
      );
      if (released.rowCount > 0) {
        await notify(
          ctx.transport,
          ctx.channels.engine,
          `release:${definitionName}:${workflowId}`,
        );
      }
    },

    /**
     * Persist a batch of progress — state, new events, outbound commands —
     * and keep or release the workflow. Returns `false`, writing nothing, if
     * the caller no longer holds the lease epoch.
     */
    async commitWorkflowBatch(input) {
      const db = nataliaDb(ctx);
      const hasExternalStart = hasStartExternalCommands(input.outboundCommands);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!hasExternalStart) {
          // Fast path: fence, update state, append events, and resolve halts in one CTE.
          const updated = await run(
            tx,
            db
              .with("updated", (qb) =>
                qb
                  .updateTable("workflows_live")
                  .set({
                    last_seq: input.newLastSeq,
                    lease_owner: input.leaseOwner,
                    wake_at: timestamptz(input.wakeAt ? input.wakeAt : null),
                    attributes: jsonb(input.attributes),
                    events: jsonb(input.events),
                    patches: jsonb(input.patches),
                  })
                  .where("id", "=", input.workflowId)
                  .where("kind", "=", "workflow")
                  .where("lease_epoch", "=", input.expectedLeaseEpoch)
                  .where("lease_owner", "is not", null)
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
              .$if(hasWatchRelevantEvents(input.newEvents), (qb) =>
                qb.select(
                  sql<void>`pg_notify(${ctx.channels.workflowWatch}::text, updated.id)`.as(
                    "notified",
                  ),
                ),
              ),
          );
          if (updated.rowCount === 0) return false;
          await executeOutboundCommands(ctx, deps, tx, input.outboundCommands);
          return true;
        }

        // External workflow starts must run after fencing so their started IDs
        // can be stamped onto the matching `"outbound_command"` events.
        const updated = await run(
          tx,
          db
            .updateTable("workflows_live")
            .set({
              last_seq: input.newLastSeq,
              lease_owner: input.leaseOwner,
              wake_at: timestamptz(input.wakeAt ? input.wakeAt : null),
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.workflowId)
            .where("kind", "=", "workflow")
            .where("lease_epoch", "=", input.expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .returning("id"),
        );
        if (updated.rowCount === 0) return false;

        const startedIds = await executeOutboundCommands(
          ctx,
          deps,
          tx,
          input.outboundCommands,
        );
        const enrichedEvents = enrichStartExternalEvents(
          input.newEvents,
          startedIds,
        );
        await insertWorkflowEvents(ctx, tx, input.workflowId, enrichedEvents);
        await run(
          tx,
          db
            .updateTable("workflow_halts_live")
            .set({ status: "resolved", updated_at: now })
            .where("workflow_id", "=", input.workflowId)
            .where("comp_id", "is", null)
            .where("status", "=", "pending")
            .where((eb) =>
              eb.or([
                eb("after_step_id", "is", null),
                eb("after_step_id", "<", input.newLastSeq),
              ]),
            ),
        );
        if (hasWatchRelevantEvents(enrichedEvents)) {
          await notify(tx, ctx.channels.workflowWatch, input.workflowId);
        }
        return true;
      });
    },

    /**
     * Park the workflow as halted, releasing its lease, and record a pending
     * halt with the error. Returns `false`, writing nothing, if the caller no
     * longer holds the lease epoch.
     */
    async haltWorkflow(input) {
      const db = nataliaDb(ctx);

      return ctx.transport.transaction(async (_raw, tx) => {
        const held = await run(
          tx,
          db
            .selectFrom("workflows_live")
            .select("id")
            .where("id", "=", input.workflowId)
            .where("kind", "=", "workflow")
            .where("lease_epoch", "=", input.expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .forUpdate(),
        );
        if (!held.rows[0]) return false;

        // Signals that arrived while it ran are applied before it lets go:
        // a halted workflow is claimed by nobody, so none would see them.
        const inboxes = await takeWorkflowInboxes(ctx, tx, [input.workflowId]);
        const applied = await applyWorkflowInboxEntries(
          ctx,
          tx,
          input.definitionName,
          input.workflowId,
          inboxes.get(input.workflowId) ?? [],
        );
        if (applied.some((signal) => signal.kind === "sigkill")) return false;

        // The block it would halt on was skipped first, or the workflow is
        // to unwind: carry on instead. Locking the block's row orders this
        // against a concurrent skip.
        let unblocked = applied.some((signal) => signal.kind === "sigterm");
        if (!unblocked && input.blockedOnCompId) {
          const block = await run(
            tx,
            db
              .selectFrom("workflows_live")
              .select("status")
              .where("id", "=", input.blockedOnCompId)
              .where("kind", "=", "step_compensation")
              .forUpdate(),
          );
          unblocked = block.rows[0] !== undefined && block.rows[0].status !== "halted";
        }

        const updated = await run(
          tx,
          db
            .updateTable("workflows_live")
            .set({
              status: unblocked ? "running" : "halted",
              last_seq: input.lastSeq,
              lease_owner: null,
              wake_at: unblocked ? now : null,
              attributes: jsonb(input.attributes),
              events: jsonb(input.events),
              patches: jsonb(input.patches),
            })
            .where("id", "=", input.workflowId)
            .where("kind", "=", "workflow")
            .where("lease_epoch", "=", input.expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .returning("id"),
        );
        if (updated.rowCount === 0) return false;

        const startedIds = await executeOutboundCommands(
          ctx,
          deps,
          tx,
          input.outboundCommands,
        );
        const enrichedEvents = enrichStartExternalEvents(
          input.newEvents,
          startedIds,
        );
        await insertWorkflowEvents(ctx, tx, input.workflowId, enrichedEvents);

        if (unblocked) {
          await notify(
            tx,
            ctx.channels.engine,
            `wake:${input.definitionName}:${input.workflowId}`,
          );
          return true;
        }

        await recordPendingHalt(
          ctx,
          tx,
          { workflowId: input.workflowId, compId: null },
          input.lastSeq,
          input,
        );

        if (hasWatchRelevantEvents(enrichedEvents)) {
          await notify(tx, ctx.channels.workflowWatch, input.workflowId);
        }
        return true;
      });
    },

    /**
     * Settle the workflow: move it to the archive with its outcome, apply its
     * last events and outbound commands, archive everything it owns and
     * announce the settlement. Returns `false`, writing nothing, if the caller
     * no longer holds the lease epoch.
     */
    async finalizeWorkflow(input) {
      const db = nataliaDb(ctx);
      const needsPreArchive =
        input.status === "terminated" ||
        (input.outboundCommands?.some(
          (cmd) =>
            cmd.kind === "start_external" || cmd.kind === "channel_send_child",
        ) ??
          false);

      return ctx.transport.transaction(async (_raw, tx) => {
        const finishedAt = now;

        if (!needsPreArchive) {
          const moved = await finalizeAndArchiveWorkflow(
            ctx,
            tx,
            input,
            finishedAt,
          );
          if (!moved) return false;
          await executeOutboundCommands(ctx, deps, tx, input.outboundCommands);
          return true;
        }

        // Fence and lock the root row before executing outbound commands or
        // request cancellations so a lost lease produces no side effects.
        const held = await run(
          tx,
          db
            .selectFrom("workflows_live")
            .select("id")
            .where("id", "=", input.workflowId)
            .where("kind", "=", "workflow")
            .where("lease_epoch", "=", input.expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .forUpdate(),
        );
        if (!held.rows[0]) return false;

        if (input.status === "terminated") {
          await cancelRequestsOwnedBy(ctx, tx, input.workflowId, finishedAt);
        }
        const startedIds = await executeOutboundCommands(
          ctx,
          deps,
          tx,
          input.outboundCommands,
        );
        const enrichedInput =
          startedIds.length > 0
            ? {
                ...input,
                newEvents: enrichStartExternalEvents(input.newEvents, startedIds),
              }
            : input;
        return finalizeAndArchiveWorkflow(ctx, tx, enrichedInput, finishedAt);
      });
    },

    /**
     * Apply the signals waiting in the inbox of a root workflow this executor
     * holds under `expectedLeaseEpoch`.
     */
    async applyWorkflowInbox(definitionName, workflowId, expectedLeaseEpoch) {
      const db = nataliaDb(ctx);
      return ctx.transport.transaction(async (_raw, tx) => {
        const held = await run(
          tx,
          db
            .selectFrom("workflows_live")
            .select("id")
            .where("id", "=", workflowId)
            .where("kind", "=", "workflow")
            .where("lease_epoch", "=", expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .forUpdate(),
        );
        if (!held.rows[0]) return [];
        const inboxes = await takeWorkflowInboxes(ctx, tx, [workflowId]);
        return applyWorkflowInboxEntries(
          ctx,
          tx,
          definitionName,
          workflowId,
          inboxes.get(workflowId) ?? [],
        );
      });
    },

    /**
     * Terminate a root workflow on an operator's signal. One nobody holds is
     * handled at once: `sigkill` archives it, and `sigterm` archives it only
     * if it has not started and otherwise asks the engine to unwind it. One
     * that is held gets the signal in its inbox for its owner to apply.
     */
    async signalWorkflowTerminate(raw, definitionName, target, signalKind) {
      const exec = ctx.execFor(raw);
      const db = nataliaDb(ctx);
      const { column, value } = targetFilter(target);

      const live = (
        await run(
          exec,
          db
            .selectFrom("workflows_live")
            .select("id")
            .where("kind", "=", "workflow")
            .where("definition_name", "=", definitionName)
            .where(column, "=", value)
            .limit(1),
        )
      ).rows[0];
      const taken =
        live &&
        (await ctx.atomic(raw, async (tx) => {
          const root = await lockLiveRoot(ctx, tx, live.id);
          if (!root) return null;
          if (root.held) {
            const queued = await queueWorkflowSignal(
              ctx,
              tx,
              definitionName,
              live.id,
              signalKind,
            );
            return queued ? "signalled" : null;
          }
          // A pending workflow with no history has nothing to compensate.
          const untouched = root.status === "pending" && Number(root.last_seq) === 0;
          if (signalKind === "sigterm" && !untouched) {
            await applySigterm(ctx, tx, live.id);
            await notify(tx, ctx.channels.engine, `sigterm:${definitionName}:${live.id}`);
            return "terminated";
          }
          return (await applySigkill(ctx, tx, definitionName, live.id))
            ? "terminated"
            : null;
        }));
      if (taken) return { status: taken };

      const archived = await run(
        exec,
        db
          .selectFrom("workflows_archive")
          .select("status")
          .where("kind", "=", "workflow")
          .where("definition_name", "=", definitionName)
          .where(column, "=", value)
          .orderBy("finished_at", "desc")
          .limit(1),
      );
      if (archived.rows[0]) {
        return {
          status: "already_terminal",
          current: archived.rows[0].status as WorkflowTerminalStatus,
        };
      }
      return { status: "not_found" };
    },

    /** Whether a root workflow is still live, settled (with its outcome), or unknown. */
    async fetchWorkflowWaitSnapshot(raw, definitionName, target) {
      const exec = ctx.readFor(raw);
      const db = nataliaDb(ctx);
      const { column, value } = targetFilter(target);

      // Single-statement lookup: short-circuits the archive scan when live,
      // and reads live and archive from one consistent snapshot.
      const res = await run(
        exec,
        db
          .with("live_row", (qb) =>
            qb
              .selectFrom("workflows_live")
              .select([
                sql<boolean>`true`.as("is_live"),
                "id",
                "idempotency_key",
                sql<string | null>`null::text`.as("status"),
                sql<unknown>`null::jsonb`.as("result"),
                sql<SqlBool>`true`.as("result_is_null"),
                sql<boolean>`false`.as("result_defined"),
                sql<unknown>`null::jsonb`.as("error"),
                sql<string | null>`null::text`.as("termination_reason"),
              ])
              .where("kind", "=", "workflow")
              .where("definition_name", "=", definitionName)
              .where(column, "=", value)
              .limit(1),
          )
          .with("archive_row", (qb) =>
            qb
              .selectFrom("workflows_archive")
              .select((eb) => [
                sql<boolean>`false`.as("is_live"),
                "id",
                "idempotency_key",
                eb.ref("status").$castTo<string | null>().as("status"),
                "result",
                eb("result", "is", null).as("result_is_null"),
                "result_defined",
                "error",
                "termination_reason",
              ])
              .where("kind", "=", "workflow")
              .where("definition_name", "=", definitionName)
              .where(column, "=", value)
              .where((eb) =>
                eb.not(
                  eb.exists(eb.selectFrom("live_row").select(eb.lit(1).as("one"))),
                ),
              )
              .orderBy("finished_at", "desc")
              .limit(1),
          )
          .selectFrom("live_row")
          .selectAll()
          .unionAll((eb) => eb.selectFrom("archive_row").selectAll()),
      );

      const row = res.rows[0];
      if (!row) return { state: "not_found" };
      if (row.is_live) {
        return {
          state: "live",
          id: row.id as WorkflowId,
          idempotencyKey: row.idempotency_key ?? "",
        };
      }

      return {
        state: "terminal",
        id: row.id as WorkflowId,
        idempotencyKey: row.idempotency_key ?? "",
        status: row.status as WorkflowTerminalStatus,
        result: decodeSettledResult(
          row.result,
          Boolean(row.result_is_null),
          Boolean(row.result_defined),
        ),
        resultDefined: Boolean(row.result_defined),
        error:
          (row.error as {
            readonly type: string | null;
            readonly code?: string | null;
            readonly message: string | null;
            readonly details: unknown;
          } | null) ?? null,
        terminationReason:
          (row.termination_reason as WorkflowTerminationReason | null) ?? null,
      };
    },
  };
}
