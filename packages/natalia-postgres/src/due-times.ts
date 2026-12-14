import { sql, type RawBuilder } from "kysely";
import type { DueTarget, StorageBackend } from "natalia/driver";
import { toDateOrNull } from "./codec";
import type { BackendContext } from "./context";
import { run } from "./kysely";
import { queueDb, requestDb, scheduleDb, workflowDb } from "./schema";

/** The earliest of `times` later than now, as one aggregate column. */
function earliestAfterNow(...times: RawBuilder<unknown>[]): RawBuilder<Date | null> {
  const parts = times.map(
    (at) => sql`min(case when ${at} > now() then ${at} end)`,
  );
  return parts.length === 1
    ? sql<Date | null>`${parts[0]}`
    : sql<Date | null>`least(${sql.join(parts)})`;
}

/** Rows not leased, right now, by `holder`: it renews its own leases. */
function notHeldBy(holder: string): RawBuilder<boolean> {
  return sql<boolean>`(lease_owner is distinct from ${holder} or lease_expires_at <= now())`;
}

/** When work waiting on all of `columns` becomes due: the latest of them. */
function dueOnceAll(...columns: string[]): RawBuilder<unknown> {
  return sql`greatest(${sql.join(columns.map((column) => sql.ref(column)))})`;
}

function earliest(...dates: (Date | null)[]): Date | null {
  let found: Date | null = null;
  for (const at of dates) {
    if (at !== null && (found === null || at < found)) found = at;
  }
  return found;
}

/**
 * When work of a definition next becomes due with no write announcing it,
 * read with the conditions its claim uses: a workflow's wake time or
 * deadline, a message's eligibility or TTL, a request's retry, a schedule's
 * tick, each no sooner than the lease holding it runs out.
 */
export function dueTimeMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): Pick<StorageBackend<TRaw>, "nextDueAt"> {
  const workflowDue = async (name: string, holder: string): Promise<Date | null> => {
    const res = await run(
      ctx.transport,
      workflowDb(ctx, name)
        .selectFrom("live")
        .select(
          earliestAfterNow(
            dueOnceAll("wake_at", "lease_expires_at"),
            sql.ref("deadline_at"),
          ).as("due"),
        )
        .where("status", "in", ["pending", "running"])
        .where(notHeldBy(holder)),
    );
    return toDateOrNull(res.rows[0]?.due);
  };

  const queueDue = async (name: string, holder: string): Promise<Date | null> => {
    const res = await run(
      ctx.transport,
      queueDb(ctx, name)
        .selectFrom("live")
        .select(
          earliestAfterNow(
            dueOnceAll("eligible_at", "lease_expires_at"),
            dueOnceAll("expires_at", "lease_expires_at"),
          ).as("due"),
        )
        .where(notHeldBy(holder)),
    );
    return toDateOrNull(res.rows[0]?.due);
  };

  const requestDue = async (name: string, holder: string): Promise<Date | null> => {
    const db = requestDb(ctx, name);
    const due = earliestAfterNow(
      sql`case when status = 'pending' then eligible_at else lease_expires_at end`,
    ).as("due");
    const [forward, comps] = await Promise.all([
      run(ctx.transport, db.selectFrom("live").select(due).where(notHeldBy(holder))),
      run(ctx.transport, db.selectFrom("comp_live").select(due).where(notHeldBy(holder))),
    ]);
    return earliest(
      toDateOrNull(forward.rows[0]?.due),
      toDateOrNull(comps.rows[0]?.due),
    );
  };

  const scheduleDue = async (name: string, holder: string): Promise<Date | null> => {
    const res = await run(
      ctx.transport,
      scheduleDb(ctx, name)
        .selectFrom("live")
        .select(earliestAfterNow(dueOnceAll("next_tick_at", "lease_expires_at")).as("due"))
        .where("status", "=", "active")
        .where(notHeldBy(holder)),
    );
    return toDateOrNull(res.rows[0]?.due);
  };

  return {
    nextDueAt(target: DueTarget) {
      switch (target.kind) {
        case "workflow":
          return workflowDue(target.name, target.holder);
        case "queue":
          return queueDue(target.name, target.holder);
        case "request":
          return requestDue(target.name, target.holder);
        case "schedule":
          return scheduleDue(target.name, target.holder);
      }
    },
  };
}
