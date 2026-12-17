import { sql, type RawBuilder } from "kysely";
import type { DueTarget, NextDueResult, StorageBackend } from "natalia/driver";
import { toDate, toDateOrNull } from "./codec";
import type { BackendContext } from "./context";
import { now, run } from "./kysely";
import { queueDb, requestDb, scheduleDb, workflowDb } from "./schema";
import { freeOfWorkers } from "./workers";

/** The earliest of `times` later than now, as one aggregate column. */
function earliestAfterNow(...times: RawBuilder<unknown>[]): RawBuilder<Date | null> {
  const parts = times.map(
    (at) => sql`min(case when ${at} > now() then ${at} end)`,
  );
  return parts.length === 1
    ? sql<Date | null>`${parts[0]}`
    : sql<Date | null>`least(${sql.join(parts)})`;
}

/**
 * When work of a definition that no registered worker holds next becomes due
 * with no write announcing it, read with the conditions its claim uses: a
 * workflow's wake time or deadline, a message's eligibility or TTL, a
 * request's retry, a schedule's tick. Paired with `now()` from the same
 * statement so workers compute skew-free sleep delays.
 */
export function dueTimeMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): Pick<StorageBackend<TRaw>, "nextDueAt"> {
  const free = freeOfWorkers(ctx, "lease_owner");

  const workflowDue = async (name: string): Promise<NextDueResult> => {
    const res = await run(
      ctx.transport,
      workflowDb(ctx, name)
        .selectFrom("live")
        .select([
          earliestAfterNow(sql.ref("wake_at"), sql.ref("deadline_at")).as("due"),
          now.as("db_now"),
        ])
        .where("status", "in", ["pending", "running"])
        .where(free),
    );
    const row = res.rows[0]!;
    return { dueAt: toDateOrNull(row.due), now: toDate(row.db_now) };
  };

  const queueDue = async (name: string): Promise<NextDueResult> => {
    const res = await run(
      ctx.transport,
      queueDb(ctx, name)
        .selectFrom("live")
        .select([
          earliestAfterNow(sql.ref("eligible_at"), sql.ref("expires_at")).as("due"),
          now.as("db_now"),
        ])
        .where(free),
    );
    const row = res.rows[0]!;
    return { dueAt: toDateOrNull(row.due), now: toDate(row.db_now) };
  };

  const requestDue = async (name: string): Promise<NextDueResult> => {
    const db = requestDb(ctx, name);
    const due = earliestAfterNow(sql.ref("eligible_at")).as("due");
    const res = await run(
      ctx.transport,
      db.selectNoFrom((eb) => [
        sql<Date | null>`least(${eb
          .selectFrom("live")
          .select(due)
          .where("status", "=", "pending")}, ${eb
          .selectFrom("comp_live")
          .select(due)
          .where("status", "=", "pending")})`.as("due"),
        now.as("db_now"),
      ]),
    );
    const row = res.rows[0]!;
    return { dueAt: toDateOrNull(row.due), now: toDate(row.db_now) };
  };

  const scheduleDue = async (name: string): Promise<NextDueResult> => {
    const res = await run(
      ctx.transport,
      scheduleDb(ctx, name)
        .selectFrom("live")
        .select([
          earliestAfterNow(sql.ref("next_tick_at")).as("due"),
          now.as("db_now"),
        ])
        .where("status", "=", "active")
        .where(free),
    );
    const row = res.rows[0]!;
    return { dueAt: toDateOrNull(row.due), now: toDate(row.db_now) };
  };

  return {
    nextDueAt(target: DueTarget) {
      switch (target.kind) {
        case "workflow":
          return workflowDue(target.name);
        case "queue":
          return queueDue(target.name);
        case "request":
          return requestDue(target.name);
        case "schedule":
          return scheduleDue(target.name);
      }
    },
  };
}
