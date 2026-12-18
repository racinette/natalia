import { randomUUID } from "node:crypto";
import { sql, type SqlBool } from "kysely";
import type { ScheduleId, ScheduleRow, ScheduleStatus } from "natalia";
import {
  getNextCronTick,
  type ScheduleCreateRecordInput,
  type ScheduleCreateRecordResult,
  type StorageBackend,
  type WorkflowStartRecordInput,
  type WorkflowStartRecordResult,
} from "natalia/driver";
import {
  decodeJsonbValue,
  pickProjected,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { scheduleKeyTables, takeIdempotencyKey } from "./idempotency-keys";
import {
  databaseNow,
  jsonb,
  notify,
  now,
  run,
  timestamptz,
} from "./kysely";
import {
  compilePredicate,
  compileSort,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import { nataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { freeOfWorkers } from "./workers";

const SCHEDULE_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  scheduleName: {
    kind: "scalar",
    column: "r.schedule_name",
    scalarType: "text",
  },
  idempotencyKey: {
    kind: "scalar",
    column: "r.idempotency_key",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  params: { kind: "jsonb", column: "r.params" },
  metadata: { kind: "jsonb", column: "r.metadata" },
  expression: { kind: "scalar", column: "r.expression", scalarType: "text" },
  timezone: { kind: "scalar", column: "r.timezone", scalarType: "text" },
  lastTickAt: {
    kind: "scalar",
    column: "r.last_tick_at",
    scalarType: "timestamptz",
  },
  nextTickAt: {
    kind: "scalar",
    column: "r.next_tick_at",
    scalarType: "timestamptz",
  },
  createdAt: {
    kind: "scalar",
    column: "r.created_at",
    scalarType: "timestamptz",
  },
  deletedAt: {
    kind: "scalar",
    column: "r.deleted_at",
    scalarType: "timestamptz",
  },
};

const SCHED_LIVE_STATUSES = new Set(["active", "paused"]);
const SCHED_ARCHIVE_STATUSES = new Set(["deleted"]);

type ScheduleMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "createSchedule"
  | "fetchScheduleRowByKey"
  | "findSchedules"
  | "countSchedules"
  | "pauseSchedule"
  | "resumeSchedule"
  | "deleteSchedule"
  | "claimDueSchedules"
  | "completeScheduleTick"
  | "releaseScheduleLease"
  | "subscribeScheduleNotify"
>;

type PauseScheduleResult = Awaited<
  ReturnType<StorageBackend<unknown>["pauseSchedule"]>
>;
type ResumeScheduleResult = Awaited<
  ReturnType<StorageBackend<unknown>["resumeSchedule"]>
>;
type DeleteScheduleResult = Awaited<
  ReturnType<StorageBackend<unknown>["deleteSchedule"]>
>;

export interface ScheduleDeps {
  /** Start the workflow a tick targets, inside the tick's transaction. */
  startWorkflow(
    exec: SqlExecutor,
    input: WorkflowStartRecordInput,
  ): Promise<WorkflowStartRecordResult>;
}

/**
 * Live and deleted schedules of one definition as a single row set, aliased
 * `r`; `branch` leaves out the side a status filter cannot match.
 */
function scheduleRows<TRaw>(
  ctx: BackendContext<TRaw>,
  scheduleName: string,
  branch: TableBranchSelection,
) {
  const db = nataliaDb(ctx);

  const live = db
    .selectFrom("schedules_live")
    .select((eb) => [
      "id",
      "definition_name as schedule_name",
      "idempotency_key",
      "status",
      "params",
      eb("params", "is", null).as("params_is_null"),
      "metadata",
      eb("metadata", "is", null).as("metadata_is_null"),
      "expression",
      "timezone",
      "last_tick_at",
      "next_tick_at",
      "created_at",
      sql<Date | null>`null::timestamptz`.as("deleted_at"),
    ])
    .where("definition_name", "=", scheduleName);
  const archive = db
    .selectFrom("schedules_archive")
    .select((eb) => [
      "id",
      "definition_name as schedule_name",
      "idempotency_key",
      "status",
      "params",
      eb("params", "is", null).as("params_is_null"),
      "metadata",
      eb("metadata", "is", null).as("metadata_is_null"),
      "expression",
      "timezone",
      "last_tick_at",
      "next_tick_at",
      "created_at",
      eb.ref("deleted_at").$castTo<Date | null>().as("deleted_at"),
    ])
    .where("definition_name", "=", scheduleName);

  const rows =
    branch === "live_only"
      ? live
      : branch === "archive_only"
        ? archive
        : live.unionAll(archive);
  return db.selectFrom(rows.as("r"));
}

function mapScheduleRow(
  rawRow: Record<string, unknown>,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<ScheduleRow> {
  const full: ScheduleRow = {
    id: rawRow.id as ScheduleId,
    scheduleName: rawRow.schedule_name as string,
    idempotencyKey: rawRow.idempotency_key as string,
    status: rawRow.status as ScheduleStatus,
    params: decodeJsonbValue(rawRow.params, Boolean(rawRow.params_is_null)),
    metadata: decodeJsonbValue(
      rawRow.metadata,
      Boolean(rawRow.metadata_is_null),
    ),
    expression: rawRow.expression as string,
    timezone: rawRow.timezone as string,
    lastTickAt: toDateOrNull(rawRow.last_tick_at),
    nextTickAt: toDateOrNull(rawRow.next_tick_at),
    createdAt: toDate(rawRow.created_at),
    deletedAt: toDateOrNull(rawRow.deleted_at),
  };
  return pickProjected(full, fields);
}

/** Whether a schedule with this key has been deleted. */
async function isScheduleArchived<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  scheduleName: string,
  idempotencyKey: string,
): Promise<boolean> {
  const archived = await run(
    exec,
    nataliaDb(ctx)
      .selectFrom("schedules_archive")
      .select((eb) => eb.lit(1).as("found"))
      .where("definition_name", "=", scheduleName)
      .where("idempotency_key", "=", idempotencyKey)
      .limit(1),
  );
  return archived.rowCount > 0;
}

/**
 * Create an active schedule unless one with the same idempotency key exists,
 * live or deleted. Run it in a transaction: the key and the schedule it
 * created are written together.
 */
export async function createSchedule<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  input: ScheduleCreateRecordInput,
): Promise<ScheduleCreateRecordResult> {
  const db = nataliaDb(ctx);
  const id = randomUUID();
  const channel = ctx.channels.schedule(input.scheduleName);

  // Anchor null nextTickAt on the database clock so schedule creation matches
  // the transaction's `now()`, then claim the key, insert, and notify in one
  // statement on the common path.
  const resolvedNextTickAt =
    input.nextTickAt ??
    getNextCronTick(input.expression, input.timezone, await databaseNow(exec));

  const attempt = await run(
    exec,
    db
      .with("inserted_key", (qb) =>
        qb
          .insertInto("schedule_keys")
          .values({
            definition_name: input.scheduleName,
            idempotency_key: input.idempotencyKey,
            id,
          })
          .onConflict((oc) =>
            oc.columns(["definition_name", "idempotency_key"]).doNothing(),
          )
          .returning("id"),
      )
      .with("inserted_live", (qb) =>
        qb
          .insertInto("schedules_live")
          .columns([
            "created_at",
            "id",
            "definition_name",
            "idempotency_key",
            "status",
            "params",
            "metadata",
            "expression",
            "timezone",
            "next_tick_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("inserted_key")
              .select([
                now.as("created_at"),
                "inserted_key.id",
                eb
                  .cast<string>(eb.val(input.scheduleName), "text")
                  .as("definition_name"),
                eb
                  .cast<string>(eb.val(input.idempotencyKey), "text")
                  .as("idempotency_key"),
                eb.cast<string>(eb.val("active"), "text").as("status"),
                jsonb(input.params).as("params"),
                jsonb(input.metadata).as("metadata"),
                eb
                  .cast<string>(eb.val(input.expression), "text")
                  .as("expression"),
                eb.cast<string>(eb.val(input.timezone), "text").as("timezone"),
                timestamptz(resolvedNextTickAt).as("next_tick_at"),
              ]),
          )
          .returning("id"),
      )
      .with("outcome", (qb) =>
        qb
          .selectFrom("inserted_live")
          .select([
            "id",
            sql<boolean>`true`.as("created"),
            sql<SqlBool>`true`.as("kept"),
          ])
          .unionAll(
            qb
              .selectFrom("schedule_keys as k")
              .select((eb) => [
                "k.id",
                sql<boolean>`false`.as("created"),
                eb
                  .or([
                    eb.exists(
                      eb
                        .selectFrom("schedules_live as l")
                        .select(eb.lit(1).as("one"))
                        .whereRef("l.id", "=", "k.id"),
                    ),
                    eb.exists(
                      eb
                        .selectFrom("schedules_archive as a")
                        .select(eb.lit(1).as("one"))
                        .whereRef("a.id", "=", "k.id"),
                    ),
                  ])
                  .as("kept"),
              ])
              .where("k.definition_name", "=", input.scheduleName)
              .where("k.idempotency_key", "=", input.idempotencyKey)
              .where((eb) =>
                eb.not(
                  eb.exists(
                    eb.selectFrom("inserted_live").select(eb.lit(1).as("one")),
                  ),
                ),
              ),
          ),
      )
      .selectFrom("outcome")
      .select([
        "id",
        "created",
        "kept",
        sql<void>`case when created then pg_notify(${channel}::text, ${id}::text) end`.as(
          "notified",
        ),
      ]),
  );

  const row = attempt.rows[0];
  if (row?.created) {
    return { id, idempotencyKey: input.idempotencyKey, created: true };
  }
  if (row && Boolean(row.kept)) {
    return {
      id: row.id,
      idempotencyKey: input.idempotencyKey,
      created: false,
    };
  }

  const key = await takeIdempotencyKey(
    exec,
    scheduleKeyTables(ctx.schemaName),
    input.scheduleName,
    input.idempotencyKey,
    id,
  );
  if (!key.taken) {
    return { id: key.id, idempotencyKey: input.idempotencyKey, created: false };
  }

  await run(
    exec,
    db
      .with("inserted", (qb) =>
        qb
          .insertInto("schedules_live")
          .values({
            created_at: now,
            id,
            definition_name: input.scheduleName,
            idempotency_key: input.idempotencyKey,
            status: "active",
            params: jsonb(input.params),
            metadata: jsonb(input.metadata),
            expression: input.expression,
            timezone: input.timezone,
            next_tick_at: timestamptz(resolvedNextTickAt),
          })
          .returning("id"),
      )
      .selectFrom("inserted")
      .select(
        sql<void>`pg_notify(${channel}::text, ${id}::text)`.as("notified"),
      ),
  );

  return { id, idempotencyKey: input.idempotencyKey, created: true };
}

export async function pauseSchedule<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  scheduleName: string,
  idempotencyKey: string,
): Promise<PauseScheduleResult> {
  const updated = await run(
    exec,
    nataliaDb(ctx)
      .updateTable("schedules_live")
      .set({ status: "paused" })
      .where("definition_name", "=", scheduleName)
      .where("idempotency_key", "=", idempotencyKey)
      .returning("id"),
  );
  if (updated.rowCount > 0) {
    return { status: "paused" };
  }
  if (await isScheduleArchived(ctx, exec, scheduleName, idempotencyKey)) {
    return { status: "already_terminal", current: "deleted" };
  }
  return { status: "not_found" };
}

/**
 * Reactivate a schedule. Its next tick is `nextTickAt` when given (`null`
 * leaves it without one), otherwise the tick it already had if that is still
 * ahead, otherwise the next one of its cron expression.
 */
export async function resumeSchedule<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  scheduleName: string,
  idempotencyKey: string,
  nextTickAt?: Date | null,
): Promise<ResumeScheduleResult> {
  const db = nataliaDb(ctx);
  const live = await run(
    exec,
    db
      .selectFrom("schedules_live")
      .select(["id", "expression", "timezone", "next_tick_at"])
      .where("definition_name", "=", scheduleName)
      .where("idempotency_key", "=", idempotencyKey)
      .forUpdate(),
  );
  const row = live.rows[0];
  if (row) {
    const existingNext = toDateOrNull(row.next_tick_at);
    let resolvedNext: Date | null;
    if (nextTickAt !== undefined) {
      resolvedNext = nextTickAt;
    } else {
      const current = await databaseNow(exec);
      resolvedNext =
        existingNext && existingNext.getTime() > current.getTime()
          ? existingNext
          : getNextCronTick(row.expression, row.timezone, current);
    }
    await run(
      exec,
      db
        .updateTable("schedules_live")
        .set({ status: "active", next_tick_at: timestamptz(resolvedNext) })
        .where("id", "=", row.id),
    );
    await notify(exec, ctx.channels.schedule(scheduleName), row.id);
    return { status: "active" };
  }
  if (await isScheduleArchived(ctx, exec, scheduleName, idempotencyKey)) {
    return { status: "already_terminal", current: "deleted" };
  }
  return { status: "not_found" };
}

/** Move a schedule to the archive as deleted, with no next tick. */
export async function deleteSchedule<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  scheduleName: string,
  idempotencyKey: string,
): Promise<DeleteScheduleResult> {
  const moved = await run(
    exec,
    nataliaDb(ctx)
      .with("deleted", (qb) =>
        qb
          .deleteFrom("schedules_live")
          .where("definition_name", "=", scheduleName)
          .where("idempotency_key", "=", idempotencyKey)
          .returningAll(),
      )
      .insertInto("schedules_archive")
      .columns([
        "finished_at",
        "id",
        "definition_name",
        "idempotency_key",
        "status",
        "params",
        "metadata",
        "expression",
        "timezone",
        "tick_index",
        "last_tick_at",
        "next_tick_at",
        "created_at",
        "deleted_at",
      ])
      .expression((eb) =>
        eb
          .selectFrom("deleted")
          .select([
            now.as("finished_at"),
            "id",
            "definition_name",
            "idempotency_key",
            sql<string>`'deleted'`.as("status"),
            "params",
            "metadata",
            "expression",
            "timezone",
            "tick_index",
            "last_tick_at",
            eb.lit(null).as("next_tick_at"),
            "created_at",
            now.as("deleted_at"),
          ]),
      )
      .returning("id"),
  );
  if (moved.rowCount > 0) {
    return { status: "deleted" };
  }
  if (await isScheduleArchived(ctx, exec, scheduleName, idempotencyKey)) {
    return { status: "already_terminal", current: "deleted" };
  }
  return { status: "not_found" };
}

/** Schedule records for operators, and tick claiming for schedule workers. */
export function scheduleMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: ScheduleDeps,
): ScheduleMethods<TRaw> {
  return {
    createSchedule(raw, input) {
      return ctx.atomic(raw, (exec) => createSchedule(ctx, exec, input));
    },

    /** The schedule with this key, preferring the most recently created. */
    async fetchScheduleRowByKey(raw, scheduleName, idempotencyKey, fields) {
      const res = await run(
        ctx.readFor(raw),
        scheduleRows(ctx, scheduleName, "both")
          .selectAll()
          .where("r.idempotency_key", "=", idempotencyKey)
          .orderBy("r.created_at", "desc")
          .limit(1),
      );
      return res.rows[0] ? mapScheduleRow(res.rows[0], fields) : undefined;
    },

    /** Schedules matching `query`, newest first unless it sorts otherwise. */
    async findSchedules(raw, scheduleName, query) {
      const branch = selectLiveArchiveBranch(
        query.where,
        SCHED_LIVE_STATUSES,
        SCHED_ARCHIVE_STATUSES,
      );
      let select = scheduleRows(ctx, scheduleName, branch)
        .selectAll()
        .where(compilePredicate(query.where, SCHEDULE_COLUMNS));

      const order = compileSort(query.sort, SCHEDULE_COLUMNS);
      if (order.length === 0) {
        select = select.orderBy("r.created_at", "desc").orderBy("r.id", "asc");
      }
      for (const item of order) {
        select = select.orderBy(item);
      }
      if (typeof query.limit === "number") {
        select = select.limit(query.limit);
      }

      const res = await run(ctx.readFor(raw), select);
      return res.rows.map((r) => ({
        id: r.id,
        idempotencyKey: r.idempotency_key,
        row: query.fields ? mapScheduleRow(r, query.fields) : {},
      }));
    },

    async countSchedules(raw, scheduleName, where) {
      const branch = selectLiveArchiveBranch(
        where,
        SCHED_LIVE_STATUSES,
        SCHED_ARCHIVE_STATUSES,
      );
      const res = await run(
        ctx.readFor(raw),
        scheduleRows(ctx, scheduleName, branch)
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"),
          )
          .where(compilePredicate(where, SCHEDULE_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    pauseSchedule(raw, scheduleName, idempotencyKey) {
      return pauseSchedule(ctx, ctx.execFor(raw), scheduleName, idempotencyKey);
    },

    resumeSchedule(raw, scheduleName, idempotencyKey, nextTickAt) {
      return ctx.atomic(raw, (exec) =>
        resumeSchedule(ctx, exec, scheduleName, idempotencyKey, nextTickAt),
      );
    },

    deleteSchedule(raw, scheduleName, idempotencyKey) {
      return deleteSchedule(
        ctx,
        ctx.execFor(raw),
        scheduleName,
        idempotencyKey,
      );
    },

    /**
     * Lease up to `limit` active schedules whose tick is due to `workerId`,
     * earliest tick first.
     */
    async claimDueSchedules(scheduleName, workerId, limit) {
      if (limit <= 0) return [];

      const claim = nataliaDb(ctx)
        .with("candidates", (qb) =>
          qb
            .selectFrom("schedules_live")
            .select("id")
            .where("definition_name", "=", scheduleName)
            .where("status", "=", "active")
            .where("next_tick_at", "is not", null)
            .where("next_tick_at", "<=", now)
            .where(freeOfWorkers(ctx, "lease_owner"))
            .orderBy("next_tick_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("schedules_live as s")
        .from("candidates")
        .set({
          lease_owner: workerId,
        })
        .whereRef("s.id", "=", "candidates.id")
        .returning((eb) => [
          "s.id",
          "s.idempotency_key",
          "s.params",
          eb("s.params", "is", null).as("params_is_null"),
          "s.metadata",
          eb("s.metadata", "is", null).as("metadata_is_null"),
          "s.expression",
          "s.timezone",
          "s.tick_index",
          "s.next_tick_at",
        ]);

      const claimed = await ctx.transport.transaction((_raw, tx) =>
        run(tx, claim),
      );
      return claimed.rows.map((r) => ({
        id: r.id,
        scheduleName,
        idempotencyKey: r.idempotency_key,
        params: decodeJsonbValue(r.params, Boolean(r.params_is_null)),
        metadata: decodeJsonbValue(r.metadata, Boolean(r.metadata_is_null)),
        expression: r.expression,
        timezone: r.timezone,
        tickIndex: Number(r.tick_index ?? 0),
        scheduledAt: toDate(r.next_tick_at),
      }));
    },

    /**
     * Advance a schedule past the tick `workerId` holds and start the tick's
     * workflow in the same transaction. Returns `false` if the worker no
     * longer holds the schedule or it is not active.
     */
    async completeScheduleTick(input) {
      const advance = nataliaDb(ctx)
        .updateTable("schedules_live")
        .set((eb) => ({
          last_tick_at: timestamptz(input.scheduledAt),
          next_tick_at: timestamptz(input.nextScheduledAt),
          tick_index: eb("tick_index", "+", 1),
          lease_owner: null,
        }))
        .where("id", "=", input.scheduleId)
        .where("definition_name", "=", input.scheduleName)
        .where("lease_owner", "=", input.workerId)
        .where("status", "=", "active")
        .returning("id");

      return ctx.transport.transaction(async (_raw, tx) => {
        const updated = await run(tx, advance);
        if (updated.rowCount === 0) {
          return false;
        }
        await deps.startWorkflow(tx, input.targetWorkflowStart);
        return true;
      });
    },

    async releaseScheduleLease(scheduleName, scheduleId, workerId) {
      await run(
        ctx.transport,
        nataliaDb(ctx)
          .updateTable("schedules_live")
          .set({ lease_owner: null })
          .where("id", "=", scheduleId)
          .where("definition_name", "=", scheduleName)
          .where("lease_owner", "=", workerId),
      );
    },

    subscribeScheduleNotify(scheduleName, callback) {
      return ctx.transport.listen(ctx.channels.schedule(scheduleName), () =>
        callback(),
      );
    },
  };
}
