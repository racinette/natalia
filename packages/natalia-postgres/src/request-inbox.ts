import type { Kysely } from "kysely";
import type { RequestCancellationReason, RequestEscalation } from "natalia";
import type { BackendContext } from "./context";
import { jsonb, notify, run } from "./kysely";
import { requestDb, type RequestTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { heldByWorker } from "./workers";

// A worker holding a request or request compensation is the only one that
// changes it. An outsider's cancel, resolve, skip or escalation of a held row
// waits in the inbox until its holder applies it; one nobody holds is applied
// by the outsider, after anything a lost holder left behind.

/** What an outsider left for the worker holding a request. */
export type RequestSignal =
  | { readonly kind: "cancel"; readonly reason: RequestCancellationReason }
  | { readonly kind: "resolve"; readonly response: unknown; readonly responseDefined: boolean }
  | { readonly kind: "escalate"; readonly escalation: RequestEscalation };

/** What an outsider left for the worker holding a request compensation. */
export type CompSignal =
  | { readonly kind: "skip"; readonly result: unknown; readonly resultDefined: boolean }
  | { readonly kind: "escalate"; readonly escalation: RequestEscalation };

/** Whose inbox an entry is in: a request's or a request compensation's. */
export type InboxTarget = "request" | "comp";

/** A compensation given by its own id, or by the request it compensates. */
export interface CompensationLookup {
  readonly compId?: string;
  readonly requestId?: string;
}

export function compLookupKey(lookup: CompensationLookup) {
  return lookup.compId
    ? (["id", lookup.compId] as const)
    : (["request_id", lookup.requestId ?? ""] as const);
}

/**
 * Lock the live request `requestId`, waiting for any transaction that has
 * it, and say whether a worker holds it. Deciding under the lock whether to
 * apply an action or leave it in the inbox means a holder that is letting go
 * of the request cannot miss the entry: either it finishes first and the
 * caller sees the request unheld or settled, or it waits and then finds the
 * entry.
 */
export async function lockLiveRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  requestId: string,
) {
  const res = await run(
    exec,
    db
      .selectFrom("live")
      .select((eb) => [
        "id",
        "attempt_count",
        eb.and([eb("status", "=", "claimed"), heldByWorker(ctx, "lease_owner")]).as("held"),
      ])
      .where("id", "=", requestId)
      .forUpdate(),
  );
  return res.rows[0];
}

/** Like {@link lockLiveRequest}, for a request compensation. */
export async function lockLiveComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  lookup: CompensationLookup,
) {
  const [column, value] = compLookupKey(lookup);
  const res = await run(
    exec,
    db
      .selectFrom("comp_live")
      .select((eb) => [
        "id",
        eb.and([eb("status", "=", "running"), heldByWorker(ctx, "lease_owner")]).as("held"),
      ])
      .where(column, "=", value)
      .forUpdate(),
  );
  return res.rows[0];
}

/**
 * Lock the request `requestId` if it is still claimed on `attemptNumber`;
 * the holder does so before it reads its inbox.
 */
export async function lockHeldRequest(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  requestId: string,
  attemptNumber: number,
): Promise<boolean> {
  const res = await run(
    exec,
    db
      .selectFrom("live")
      .select("id")
      .where("id", "=", requestId)
      .where("status", "=", "claimed")
      .where("attempt_count", "=", attemptNumber)
      .forUpdate(),
  );
  return res.rows.length > 0;
}

/** Like {@link lockHeldRequest}, for a request compensation. */
export async function lockHeldComp(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  compId: string,
  attemptNumber: number,
): Promise<boolean> {
  const res = await run(
    exec,
    db
      .selectFrom("comp_live")
      .select("id")
      .where("id", "=", compId)
      .where("status", "=", "running")
      .where("attempt_count", "=", attemptNumber)
      .forUpdate(),
  );
  return res.rows.length > 0;
}

/**
 * Leave `signal` for the worker holding `targetId`, unless one of its kind
 * already waits, and tell that worker to abort its attempt. Call it with the
 * row locked.
 */
export async function queueSignal<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  target: InboxTarget,
  targetId: string,
  signal: RequestSignal | CompSignal,
): Promise<void> {
  const db = requestDb(ctx, requestName);
  await run(
    exec,
    db
      .insertInto("inbox")
      .columns(["target", "target_id", "kind", "payload"])
      .expression(
        db
          .selectNoFrom((eb) => [
            eb.val(target).as("target"),
            eb.val(targetId).as("target_id"),
            eb.val(signal.kind).as("kind"),
            jsonb(signal).as("payload"),
          ])
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom("inbox")
                  .select("seq")
                  .where("target", "=", target)
                  .where("target_id", "=", targetId)
                  .where("kind", "=", signal.kind),
              ),
            ),
          ),
      ),
  );
  await notify(
    exec,
    ctx.channels.request(target === "request" ? "ntra" : "ntrca", requestName),
    targetId,
  );
}

/** Empty the inbox of `targetId`, returning its signals in arrival order. */
export async function takeSignals<TSignal extends RequestSignal | CompSignal>(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  target: InboxTarget,
  targetId: string,
): Promise<TSignal[]> {
  const taken = await run(
    exec,
    db
      .deleteFrom("inbox")
      .where("target", "=", target)
      .where("target_id", "=", targetId)
      .returning(["seq", "payload"]),
  );
  return [...taken.rows]
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map((row) => row.payload as TSignal);
}
