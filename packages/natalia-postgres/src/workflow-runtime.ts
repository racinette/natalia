import type {
  WorkflowId,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import {
  decodeJsonbValue,
  decodeSettledResult,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { recordPendingHalt } from "./halts";
import { jsonb, notify, now, run, secondsFromNow, timestampOrNull, timestamptz } from "./kysely";
import {
  executeOutboundCommands,
  hasWatchRelevantEvents,
  insertWorkflowEvents,
  type OutboundCommandDeps,
} from "./outbound-commands";
import { workflowDb } from "./schema";
import {
  archiveAsTerminated,
  moveLiveWorkflowChildrenToArchive,
} from "./workflow-archive";

type WorkflowRuntimeMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "subscribeEngineWakeup"
  | "subscribeWorkflowSettlement"
  | "requeueHaltedWorkflows"
  | "expireOverdueWorkflows"
  | "claimEligibleWorkflows"
  | "commitWorkflowBatch"
  | "releaseWorkflowLease"
  | "renewWorkflowLease"
  | "haltWorkflow"
  | "finalizeWorkflow"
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
      return ctx.transport.listen(ctx.channels.engine, callback);
    },

    subscribeWorkflowSettlement(definitionName, callback) {
      return ctx.transport.listen(
        ctx.channels.workflowSettlement(definitionName),
        callback,
      );
    },

    /**
     * Put every halted instance of the definition back to running and make
     * the halted root workflows claimable at once; returns how many roots.
     */
    async requeueHaltedWorkflows(definitionName) {
      const db = workflowDb(ctx, definitionName);
      await run(
        ctx.transport,
        db
          .updateTable("children_live")
          .set({ status: "running" })
          .where("status", "=", "halted"),
      );
      await run(
        ctx.transport,
        db
          .updateTable("comp_live")
          .set({ status: "running" })
          .where("status", "=", "halted"),
      );
      const requeued = await run(
        ctx.transport,
        db
          .updateTable("live")
          .set({
            status: "running",
            wake_at: now,
            lease_owner: null,
            lease_expires_at: null,
          })
          .where("status", "=", "halted")
          .returning("id"),
      );
      return requeued.rowCount;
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
            (eb) =>
              eb.and([
                eb("deadline_at", "is not", null),
                eb("deadline_at", "<=", now),
                eb("status", "in", ["pending", "running"]),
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
     * first, under a new lease epoch, and load each one's replay history.
     */
    async claimEligibleWorkflows(definitionName, executorId, leaseSeconds, limit) {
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
                    .selectFrom("wakes")
                    .select("wakes.workflow_id")
                    .whereRef("wakes.workflow_id", "=", "live.id"),
                ),
              ]),
            )
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", now),
              ]),
            )
            .where((eb) =>
              eb.or([eb("deadline_at", "is", null), eb("deadline_at", ">", now)]),
            )
            .orderBy((eb) => eb.fn.coalesce("wake_at", "created_at"), "asc")
            .orderBy("created_at", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .with("delivered_wakes", (qb) =>
          qb
            .deleteFrom("wakes")
            .where("workflow_id", "in", (eb) =>
              eb.selectFrom("candidates").select("candidates.id"),
            ),
        )
        .updateTable("live as w")
        .from("candidates")
        .set((eb) => ({
          status: "running",
          lease_owner: executorId,
          lease_epoch: eb("w.lease_epoch", "+", eb.lit(1)),
          lease_expires_at: secondsFromNow(leaseSeconds),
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
        ]);

      return ctx.transport.transaction(async (_raw, tx) => {
        const claimed = await run(tx, claim);

        const snapshots = [];
        for (const row of claimed.rows) {
          const history = await run(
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
              .where("workflow_id", "=", row.id)
              .orderBy("seq", "asc"),
          );

          snapshots.push({
            id: row.id as WorkflowId,
            definitionName,
            idempotencyKey: row.idempotency_key,
            sigtermRequested: Boolean(row.sigterm_requested),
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
            history: history.rows.map((ev) => ({
              seq: Number(ev.seq),
              kind: ev.kind,
              slot: ev.slot ?? null,
              payload: decodeJsonbValue(
                ev.payload,
                Boolean(ev.payload_is_null),
              ),
              createdAt: toDate(ev.created_at),
            })),
          });
        }

        return snapshots;
      });
    },

    async releaseWorkflowLease(definitionName, workflowId, expectedLeaseEpoch) {
      const db = workflowDb(ctx, definitionName);
      const released = await run(
        ctx.transport,
        db
          .updateTable("live")
          .set({ lease_owner: null, lease_expires_at: null, wake_at: now })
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

    async renewWorkflowLease(definitionName, workflowId, expectedLeaseEpoch, leaseSeconds) {
      const db = workflowDb(ctx, definitionName);
      const renewed = await run(
        ctx.transport,
        db
          .updateTable("live")
          .set({ lease_expires_at: secondsFromNow(leaseSeconds) })
          .where("id", "=", workflowId)
          .where("lease_epoch", "=", expectedLeaseEpoch)
          .where("lease_owner", "is not", null),
      );
      return renewed.rowCount > 0;
    },

    /**
     * Persist a batch of progress — state, new events, outbound commands —
     * and keep, hand over or release the lease. Returns `false`, writing
     * nothing, if the caller no longer holds the lease epoch.
     */
    async commitWorkflowBatch(input) {
      const db = workflowDb(ctx, input.definitionName);
      const t = ctx.naming.workflowTableNames(input.definitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const leaseExpiresAt =
          input.leaseOwner !== null && input.leaseSeconds !== null
            ? secondsFromNow(input.leaseSeconds)
            : timestamptz(null);

        const updated = await run(
          tx,
          db
            .updateTable("live")
            .set({
              last_seq: input.newLastSeq,
              lease_owner: input.leaseOwner,
              lease_expires_at: leaseExpiresAt,
              wake_at: timestamptz(input.wakeAt ? input.wakeAt : null),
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

        // Progress past the step a halt was recorded after resolves that halt.
        await run(
          tx,
          db
            .updateTable("halts_live")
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
     * Park the workflow as halted, releasing its lease, and record a pending
     * halt with the error. Returns `false`, writing nothing, if the caller no
     * longer holds the lease epoch.
     */
    async haltWorkflow(input) {
      const db = workflowDb(ctx, input.definitionName);
      const t = ctx.naming.workflowTableNames(input.definitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        // The block it would halt on was skipped first: carry on instead.
        // Locking the block's row orders this against a concurrent skip.
        let unblocked = false;
        if (input.blockedOnCompId) {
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
              lease_expires_at: null,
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
      const t = ctx.naming.workflowTableNames(input.definitionName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const finished = now;
        const finishedAt = now;
        const settledAt = (status: WorkflowTerminalStatus) =>
          timestampOrNull(input.status === status ? finishedAt : null);

        // The lease epoch is checked by the move itself, before anything else
        // is written, so a worker that lost its lease adds no events or
        // outbound commands.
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
                  jsonb(input.error ? input.error : undefined).as("error"),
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
            .returning(["id", "idempotency_key"]),
        );
        if (moved.rowCount === 0) return false;

        await insertWorkflowEvents(
          ctx,
          tx,
          t.eventsLive,
          input.workflowId,
          input.newEvents,
        );
        await executeOutboundCommands(ctx, deps, tx, input.outboundCommands);
        await moveLiveWorkflowChildrenToArchive(
          ctx,
          tx,
          input.definitionName,
          input.workflowId,
          finishedAt,
          input.status === "terminated",
        );
        await notify(
          tx,
          ctx.channels.workflowSettlement(input.definitionName),
          input.idempotencyKey,
        );
        return true;
      });
    },

    /**
     * Terminate a root workflow on an operator's signal. `sigkill` archives it
     * at once; `sigterm` does so only for a workflow that has not started,
     * and otherwise asks the engine to unwind it.
     */
    async signalWorkflowTerminate(raw, definitionName, target, signalKind) {
      const exec = ctx.execFor(raw);
      const db = workflowDb(ctx, definitionName);
      const finishedAt = now;
      const { column, value } = targetFilter(target);

      if (signalKind === "sigterm") {
        const liveCheck = await run(
          exec,
          db
            .selectFrom("live")
            .select(["id", "status", "last_seq"])
            .where(column, "=", value)
            .limit(1),
        );
        const live = liveCheck.rows[0];
        // A pending workflow with no history has nothing to compensate and is
        // archived below; any other is flagged for the engine to unwind.
        if (live && !(live.status === "pending" && Number(live.last_seq) === 0)) {
          // The workflow is unwinding to terminate: a pending halt will not
          // be resolved by a patch, and its unwind must not resolve it.
          await run(
            exec,
            db
              .updateTable("halts_live")
              .set({ status: "abandoned", updated_at: now })
              .where("workflow_id", "=", live.id)
              .where("comp_id", "is", null)
              .where("status", "=", "pending"),
          );
          await run(
            exec,
            db
              .updateTable("live")
              .set({ sigterm_requested: true, status: "running", wake_at: now })
              .where("id", "=", live.id),
          );
          await notify(
            exec,
            ctx.channels.engine,
            `sigterm:${definitionName}:${live.id}`,
          );
          return { status: "terminated" };
        }
      }

      const moved = await run(
        exec,
        archiveAsTerminated(
          db,
          (eb) => eb(column, "=", value),
          "terminated_by_signal",
          finishedAt,
        ),
      );
      const terminated = moved.rows[0];
      if (terminated) {
        await moveLiveWorkflowChildrenToArchive(
          ctx,
          exec,
          definitionName,
          terminated.id,
          finishedAt,
          true,
        );
        await notify(
          exec,
          ctx.channels.workflowSettlement(definitionName),
          terminated.idempotency_key,
        );
        await notify(
          exec,
          ctx.channels.engine,
          `abort:${definitionName}:${terminated.id}`,
        );
        return { status: "terminated" };
      }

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
      const exec = ctx.execFor(raw);
      const db = workflowDb(ctx, definitionName);
      const { column, value } = targetFilter(target);

      const live = await run(
        exec,
        db
          .selectFrom("live")
          .select(["id", "idempotency_key"])
          .where(column, "=", value)
          .limit(1),
      );
      if (live.rows[0]) {
        return {
          state: "live",
          id: live.rows[0].id as WorkflowId,
          idempotencyKey: live.rows[0].idempotency_key,
        };
      }

      const archived = await run(
        exec,
        db
          .selectFrom("archive")
          .select((eb) => [
            "id",
            "idempotency_key",
            "status",
            "result",
            eb("result", "is", null).as("result_is_null"),
            "result_defined",
            "error",
            "termination_reason",
          ])
          .where(column, "=", value)
          .orderBy("finished_at", "desc")
          .limit(1),
      );
      const row = archived.rows[0];
      if (!row) return { state: "not_found" };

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
