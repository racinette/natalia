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
import {
  decodeEngineWakeup,
  decodeTargetEvent,
  type BackendContext,
} from "./context";
import { recordPendingHalt } from "./halts";
import {
  anyOf,
  faultJsonb,
  jsonb,
  notify,
  now,
  run,
  timestampOrNull,
  timestamptz,
} from "./kysely";
import { freeOfWorkers, heldByWorker } from "./workers";
import {
  eventColumns,
  eventRows,
  executeOutboundCommands,
  hasWatchRelevantEvents,
  insertWorkflowEvents,
  type OutboundCommandDeps,
} from "./outbound-commands";
import { workflowDb } from "./schema";
import {
  archiveAsTerminated,
  finalizeAndArchiveWorkflow,
  moveLiveWorkflowChildrenToArchive,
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
): WorkflowRuntimeMethods<TRaw> {
  return {
    subscribeEngineWakeup(callback) {
      return ctx.transport.listen(ctx.channels.engine, (payload) =>
        callback(decodeEngineWakeup(payload)),
      );
    },

    subscribeWorkflowSettlement(definitionName, callback) {
      return ctx.transport.listen(
        ctx.channels.workflowSettlement(definitionName),
        (payload) => callback(decodeTargetEvent(payload)),
      );
    },

    /**
     * Put every halted instance of the definition back to running and make
     * the halted root workflows claimable at once; returns how many roots.
     * A halted root is held by nobody; children and compensation blocks of a
     * root an engine holds are left to that engine.
     */
    async requeueHaltedWorkflows(definitionName) {
      const db = workflowDb(ctx, definitionName);
      const heldRoots = db
        .selectFrom("live")
        .select("id")
        .where(heldByWorker(ctx, "lease_owner"));
      return ctx.transport.transaction(async (_raw, tx) => {
        await run(
          tx,
          db
            .withRecursive("owned(id)", (qb) =>
              qb
                .selectFrom("live")
                .select("id")
                .where("id", "in", heldRoots)
                .union(
                  qb.selectFrom("comp_live").select("id").where("workflow_id", "in", heldRoots),
                )
                .union(
                  qb
                    .selectFrom("children_live as c")
                    .innerJoin("owned as o", "c.parent_id", "o.id")
                    .select("c.id"),
                ),
            )
            .updateTable("children_live")
            .set({ status: "running" })
            .where("status", "=", "halted")
            .where("id", "not in", (eb) => eb.selectFrom("owned").select("id")),
        );
        await run(
          tx,
          db
            .updateTable("comp_live")
            .set({ status: "running" })
            .where("status", "=", "halted")
            .where("workflow_id", "not in", heldRoots),
        );
        const requeued = await run(
          tx,
          db
            .updateTable("live")
            .set({
              status: "running",
              wake_at: now,
              lease_owner: null,
            })
            .where("status", "=", "halted")
            .returning("id"),
        );
        return requeued.rowCount;
      });
    },

    /**
     * Terminate the unsettled workflows past their deadline and archive them
     * with everything they own; returns their ids.
     */
    async expireOverdueWorkflows(definitionName) {
      const db = workflowDb(ctx, definitionName);
      const settlementChannel = ctx.channels.workflowSettlement(definitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const finishedAt = now;
        const overdue = await run(
          tx,
          archiveAsTerminated(
            db,
            // A workflow an engine holds is ended by that engine when its
            // deadline passes.
            (eb) =>
              eb.and([
                eb("deadline_at", "is not", null),
                eb("deadline_at", "<=", now),
                eb("status", "in", ["pending", "running"]),
                freeOfWorkers(ctx, "lease_owner"),
              ]),
            "deadline_exceeded",
            finishedAt,
          ),
        );

        const expiredIds: string[] = [];
        for (const row of overdue.rows) {
          expiredIds.push(row.id);
          await moveLiveWorkflowChildrenToArchive(
            ctx,
            tx,
            definitionName,
            row.id,
            finishedAt,
            true,
          );
          await notify(tx, settlementChannel, row.idempotency_key);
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
      const db = workflowDb(ctx, definitionName);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("live")
            .select("id")
            .where("status", "in", ["pending", "running"])
            .where((eb) =>
              eb.or([
                eb("wake_at", "is", null),
                eb("wake_at", "<=", now),
                eb.exists(
                  eb
                    .selectFrom("inbox")
                    .select("inbox.workflow_id")
                    .whereRef("inbox.workflow_id", "=", "live.id"),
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
            .updateTable("live as w")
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
            .deleteFrom("inbox")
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
              .selectFrom("events_live")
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
          idempotencyKey: row.idempotency_key,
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
      const db = workflowDb(ctx, definitionName);
      const released = await run(
        ctx.transport,
        db
          .updateTable("live")
          .set({ lease_owner: null, wake_at: now })
          .where("id", "=", workflowId)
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
      const db = workflowDb(ctx, input.definitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        // The update is fenced on the lease epoch; the events and the
        // resolved halts are written only if it went through.
        const updated = await run(
          tx,
          db
            .with("updated", (qb) =>
              qb
                .updateTable("live")
                .set({
                  last_seq: input.newLastSeq,
                  lease_owner: input.leaseOwner,
                  wake_at: timestamptz(input.wakeAt ? input.wakeAt : null),
                  attributes: jsonb(input.attributes),
                  events: jsonb(input.events),
                  patches: jsonb(input.patches),
                })
                .where("id", "=", input.workflowId)
                .where("lease_epoch", "=", input.expectedLeaseEpoch)
                .where("lease_owner", "is not", null)
                .returning("id"),
            )
            .with("appended", (qb) =>
              qb
                .insertInto("events_live")
                .columns(["workflow_id", "created_at", "seq", "kind", "slot", "payload"])
                .expression((eb) =>
                  eb
                    .selectFrom(["updated", eventRows(input.newEvents)])
                    .select(["updated.id", ...eventColumns]),
                ),
            )
            // Progress past the step a halt was recorded after resolves that
            // halt.
            .with("resolved", (qb) =>
              qb
                .updateTable("halts_live")
                .set({ status: "resolved", updated_at: now })
                .where("workflow_id", "in", (eb) => eb.selectFrom("updated").select("updated.id"))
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
                sql<void>`pg_notify(${ctx.channels.workflowWatch(input.definitionName)}::text, updated.id)`.as(
                  "notified",
                ),
              ),
            ),
        );
        if (updated.rowCount === 0) return false;
        await executeOutboundCommands(ctx, deps, tx, input.outboundCommands);
        return true;
      });
    },

    /**
     * Park the workflow as halted, releasing its lease, and record a pending
     * halt with the error. Returns `false`, writing nothing, if the caller no
     * longer holds the lease epoch.
     */
    async haltWorkflow(input) {
      const db = workflowDb(ctx, input.definitionName);
      const t = ctx.naming.workflowTableNames(input.definitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const held = await run(
          tx,
          db
            .selectFrom("live")
            .select("id")
            .where("id", "=", input.workflowId)
            .where("lease_epoch", "=", input.expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .forUpdate(),
        );
        if (!held.rows[0]) return false;

        // Signals that arrived while it ran are applied before it lets go:
        // a halted workflow is claimed by nobody, so none would see them.
        const inboxes = await takeWorkflowInboxes(ctx, tx, input.definitionName, [
          input.workflowId,
        ]);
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
              .selectFrom("comp_live")
              .select("status")
              .where("id", "=", input.blockedOnCompId)
              .forUpdate(),
          );
          unblocked = block.rows[0] !== undefined && block.rows[0].status !== "halted";
        }

        const updated = await run(
          tx,
          db
            .updateTable("live")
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
            .where("lease_epoch", "=", input.expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .returning("id"),
        );
        if (updated.rowCount === 0) return false;

        await insertWorkflowEvents(
          ctx,
          tx,
          t.eventsLive,
          input.workflowId,
          input.newEvents,
        );
        await executeOutboundCommands(ctx, deps, tx, input.outboundCommands);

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
          input.definitionName,
          { workflowId: input.workflowId, compId: null },
          input.lastSeq,
          input,
        );

        if (hasWatchRelevantEvents(input.newEvents)) {
          await notify(
            tx,
            ctx.channels.workflowWatch(input.definitionName),
            input.workflowId,
          );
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
      const db = workflowDb(ctx, input.definitionName);
      // Terminations must cancel live requests before archiving, and outbound
      // commands that write to this workflow's own tables (`start_external`
      // inserts into `links_live`, `channel_send_child` into `channels_live`)
      // must run before those tables are moved to archive.
      const writesOwnTables =
        input.outboundCommands?.some(
          (cmd) =>
            cmd.kind === "start_external" || cmd.kind === "channel_send_child",
        ) ?? false;

      return ctx.transport.transaction(async (_raw, tx) => {
        const finishedAt = now;

        if (input.status !== "terminated" && !writesOwnTables) {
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

        const finished = now;
        const settledAt = (status: WorkflowTerminalStatus) =>
          timestampOrNull(input.status === status ? finishedAt : null);

        // The lease epoch is checked by the move itself, and the events are
        // written only if it went through, so a worker that lost its lease
        // adds no events or outbound commands.
        const moved = await run(
          tx,
          db
            .with("deleted_wf", (qb) =>
              qb
                .deleteFrom("live")
                .where("id", "=", input.workflowId)
                .where("lease_epoch", "=", input.expectedLeaseEpoch)
                .where("lease_owner", "is not", null)
                .returningAll(),
            )
            .with("archived", (qb) =>
              qb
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
                  "completed_at",
                  "failed_at",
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
                      eb.cast<string>(eb.val(input.status), "text").as("status"),
                      jsonb(input.result).as("result"),
                      eb
                        .cast<boolean>(
                          eb.val(Boolean(input.resultDefined)),
                          "boolean",
                        )
                        .as("result_defined"),
                      faultJsonb(input.error ? input.error : undefined).as("error"),
                      eb
                        .cast<string | null>(
                          eb.val(input.terminationReason ?? null),
                          "text",
                        )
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
                .returning("id"),
            )
            .with("appended", (qb) =>
              qb
                .insertInto("events_live")
                .columns(["workflow_id", "created_at", "seq", "kind", "slot", "payload"])
                .expression((eb) =>
                  eb
                    .selectFrom(["archived", eventRows(input.newEvents)])
                    .select(["archived.id", ...eventColumns]),
                ),
            )
            .selectFrom("archived")
            .select([
              "id",
              sql<void>`pg_notify(${ctx.channels.workflowSettlement(input.definitionName)}::text, ${input.idempotencyKey}::text)`.as(
                "notified",
              ),
            ]),
        );
        if (moved.rowCount === 0) return false;

        await executeOutboundCommands(ctx, deps, tx, input.outboundCommands);
        await moveLiveWorkflowChildrenToArchive(
          ctx,
          tx,
          input.definitionName,
          input.workflowId,
          finishedAt,
          input.status === "terminated",
          {
            mayHaveNestedInstances: input.mayHaveNestedInstances,
            mayHaveLiveEvents:
              input.mayHaveLiveEvents !== false || input.newEvents.length > 0,
            mayHaveExternalLinks:
              input.mayHaveExternalLinks !== false || writesOwnTables,
          },
        );
        return true;
      });
    },

    /**
     * Apply the signals waiting in the inbox of a root workflow this executor
     * holds under `expectedLeaseEpoch`.
     */
    async applyWorkflowInbox(definitionName, workflowId, expectedLeaseEpoch) {
      const db = workflowDb(ctx, definitionName);
      return ctx.transport.transaction(async (_raw, tx) => {
        const held = await run(
          tx,
          db
            .selectFrom("live")
            .select("id")
            .where("id", "=", workflowId)
            .where("lease_epoch", "=", expectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .forUpdate(),
        );
        if (!held.rows[0]) return [];
        const inboxes = await takeWorkflowInboxes(ctx, tx, definitionName, [workflowId]);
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
      const db = workflowDb(ctx, definitionName);
      const { column, value } = targetFilter(target);

      const live = (
        await run(
          exec,
          db.selectFrom("live").select("id").where(column, "=", value).limit(1),
        )
      ).rows[0];
      const taken =
        live &&
        (await ctx.atomic(raw, async (tx) => {
          const root = await lockLiveRoot(ctx, tx, definitionName, live.id);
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
            await applySigterm(ctx, tx, definitionName, live.id);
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
          .selectFrom("archive")
          .select("status")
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
      const db = workflowDb(ctx, definitionName);
      const { column, value } = targetFilter(target);

      // Single-statement lookup: short-circuits the archive scan when live,
      // and reads live and archive from one consistent snapshot.
      const res = await run(
        exec,
        db
          .with("live_row", (qb) =>
            qb
              .selectFrom("live")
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
              .where(column, "=", value)
              .limit(1),
          )
          .with("archive_row", (qb) =>
            qb
              .selectFrom("archive")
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
          idempotencyKey: row.idempotency_key,
        };
      }

      return {
        state: "terminal",
        id: row.id as WorkflowId,
        idempotencyKey: row.idempotency_key,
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
