import { sql, type Kysely, type RawBuilder } from "kysely";
import type {
  RequestCompensationInstanceId,
  RequestCompensationRow,
  RequestCompensationStatus,
  RequestCompensationTerminalStatus,
  RequestEscalation,
} from "natalia";
import {
  RETRY_LIMIT_ESCALATION,
  type ClaimedRequestCompTask,
  type RequestCompStateSnapshot,
  type StorageBackend,
} from "natalia/driver";
import {
  ATTEMPT_ROW_COLUMNS,
  attemptEndingColumns,
  type StoredAttemptEnding,
} from "./attempts";
import {
  decodeJsonbValue,
  decodeSettledResult,
  pickProjected,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { jsonb, notify, now, run, secondsFromNow, timestampOrNull, timestamptz } from "./kysely";
import {
  compilePredicate,
  compileSort,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import {
  isNull,
  limitsReached,
  operatorEscalation,
  wakeOwningWorkflowForRequest,
  type SubqueryRow,
} from "./requests";
import {
  compLookupKey,
  lockHeldComp,
  lockLiveComp,
  queueSignal,
  takeSignals,
  type CompSignal,
  type CompensationLookup,
} from "./request-inbox";
import { requestDb, type RequestTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";

type RequestCompensationMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchRequestCompensationRow"
  | "findRequestCompensations"
  | "countRequestCompensations"
  | "upsertRequestCompensation"
  | "fetchRequestCompState"
  | "claimEligibleRequestComps"
  | "completeRequestCompAttempt"
  | "endRequestCompAttempt"
  | "applyRequestCompInbox"
  | "renewRequestCompClaim"
  | "skipRequestComp"
  | "escalateRequestCompToManual"
  | "subscribeRequestCompNotify"
  | "subscribeRequestCompSettlement"
  | "subscribeRequestCompAbort"
>;

export interface RequestCompensationDeps {
  /** The id of the workflow `ref` names, or `null` when there is none. */
  resolveWorkflowId(
    exec: SqlExecutor,
    definitionName: string,
    ref: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<string | null>;
}

const REQUEST_COMP_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  requestName: {
    kind: "scalar",
    column: "r.request_name",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  payload: { kind: "jsonb", column: "r.payload" },
  result: {
    kind: "jsonb",
    column: "r.result",
    unset: { definedColumn: "r.result_defined" },
  },
  createdAt: {
    kind: "scalar",
    column: "r.created_at",
    scalarType: "timestamptz",
  },
  startedAt: {
    kind: "scalar",
    column: "r.started_at",
    scalarType: "timestamptz",
  },
  completedAt: {
    kind: "scalar",
    column: "r.completed_at",
    scalarType: "timestamptz",
  },
  manualAt: {
    kind: "scalar",
    column: "r.manual_at",
    scalarType: "timestamptz",
  },
  skippedAt: {
    kind: "scalar",
    column: "r.skipped_at",
    scalarType: "timestamptz",
  },
  escalation: { kind: "jsonb", column: "r.escalation", unset: "null" },
};

const REQ_COMP_LIVE_STATUSES = new Set(["pending", "running", "manual"]);
const REQ_COMP_ARCHIVE_STATUSES = new Set(["completed", "skipped"]);

const lookupKey = compLookupKey;

// -----------------------------------------------------------------------------
// Operator queries
// -----------------------------------------------------------------------------

/** Live and archived request compensations of one definition as subquery `r`. */
function requestCompRows(
  db: Kysely<RequestTables>,
  requestName: string,
  branch: TableBranchSelection,
) {
  const columns = [
    "id",
    "request_id",
    sql<string>`${requestName}::text`.as("request_name"),
    "workflow_id",
    "workflow_definition",
    "status",
    "payload",
    isNull("payload").as("payload_is_null"),
    "result",
    isNull("result").as("result_is_null"),
    "result_defined",
    "created_at",
    "started_at",
    "completed_at",
    "manual_at",
    "skipped_at",
    "escalation",
  ] as const;
  const live = db.selectFrom("comp_live").select(columns);
  const archive = db.selectFrom("comp_archive").select(columns);
  if (branch === "live_only") return live.as("r");
  if (branch === "archive_only") return archive.as("r");
  return live.unionAll(archive).as("r");
}

function mapRequestCompRow(
  row: SubqueryRow<ReturnType<typeof requestCompRows>>,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<RequestCompensationRow> {
  const full: RequestCompensationRow = {
    id: row.id as RequestCompensationInstanceId,
    requestName: row.request_name,
    status: row.status as RequestCompensationStatus,
    payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
    result: decodeSettledResult(
      row.result,
      Boolean(row.result_is_null),
      Boolean(row.result_defined),
    ),
    createdAt: toDate(row.created_at),
    startedAt: toDateOrNull(row.started_at),
    completedAt: toDateOrNull(row.completed_at),
    manualAt: toDateOrNull(row.manual_at),
    skippedAt: toDateOrNull(row.skipped_at),
    escalation: (row.escalation as RequestEscalation | null) ?? null,
  };
  return pickProjected(full, fields);
}

// -----------------------------------------------------------------------------
// Runtime
// -----------------------------------------------------------------------------

const COMP_STATE_COLUMNS = [
  "id",
  "request_id",
  "status",
  "result",
  isNull("result").as("result_is_null"),
  "result_defined",
] as const;

function mapRequestCompStateSnapshot(row: {
  id: string;
  request_id: string;
  status: string;
  result: unknown;
  result_is_null: boolean;
  result_defined: boolean;
}): RequestCompStateSnapshot {
  return {
    id: row.id,
    requestId: row.request_id,
    status: row.status as RequestCompensationStatus,
    result: decodeSettledResult(
      row.result,
      Boolean(row.result_is_null),
      Boolean(row.result_defined),
    ),
    resultDefined: Boolean(row.result_defined),
  };
}

function archivedCompStatus(
  db: Kysely<RequestTables>,
  lookup: CompensationLookup,
) {
  const [column, value] = lookupKey(lookup);
  return db
    .selectFrom("comp_archive")
    .select("status")
    .where(column, "=", value)
    .orderBy("finished_at", "desc")
    .limit(1);
}

/**
 * Move a live compensation to the archive as completed or skipped. With
 * `runningAttempt` it moves only while it is running on that attempt.
 */
function archiveRequestComp(
  db: Kysely<RequestTables>,
  lookup: CompensationLookup,
  runningAttempt: number | null,
  finishedAt: RawBuilder<Date>,
  status: RequestCompensationTerminalStatus,
  result: unknown,
  resultDefined: boolean,
) {
  const [column, value] = lookupKey(lookup);
  return db
    .with("deleted_comp", (qb) => {
      const deleted = qb.deleteFrom("comp_live").where(column, "=", value);
      return (
        runningAttempt === null
          ? deleted
          : deleted
              .where("status", "=", "running")
              .where("attempt_count", "=", runningAttempt)
      ).returningAll();
    })
    .insertInto("comp_archive")
    .columns([
      "finished_at",
      "id",
      "request_id",
      "workflow_id",
      "workflow_definition",
      "status",
      "attempt_count",
      "payload",
      "forward_info",
      "result",
      "result_defined",
      "created_at",
      "started_at",
      "completed_at",
      "manual_at",
      "skipped_at",
      "escalation",
    ])
    .expression((eb) =>
      eb
        .selectFrom("deleted_comp")
        .select([
          finishedAt.as("finished_at"),
          "id",
          "request_id",
          "workflow_id",
          "workflow_definition",
          sql<string>`${status}::text`.as("status"),
          "attempt_count",
          "payload",
          "forward_info",
          jsonb(result).as("result"),
          sql<boolean>`${resultDefined}::boolean`.as("result_defined"),
          "created_at",
          "started_at",
          timestampOrNull(status === "completed" ? finishedAt : null).as(
            "completed_at",
          ),
          "manual_at",
          timestampOrNull(status === "skipped" ? finishedAt : null).as("skipped_at"),
          "escalation",
        ]),
    )
    .returning(["id", "workflow_id", "workflow_definition"]);
}

/** The stored columns of a compensation attempt, as moved to the archive. */
const COMP_ATTEMPT_ROW = [
  "comp_id",
  "request_id",
  "manual",
  ...ATTEMPT_ROW_COLUMNS,
] as const;

/**
 * Move a settling compensation's attempts to the archive, first ending the
 * one still running, if any, as `runningAttempt` says.
 */
async function archiveCompAttempts(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  compId: string,
  finishedAt: RawBuilder<Date>,
  runningAttempt: StoredAttemptEnding,
): Promise<void> {
  await run(
    exec,
    db
      .updateTable("comp_attempts_live")
      .set(attemptEndingColumns(runningAttempt))
      .where("comp_id", "=", compId)
      .where("status", "=", "running"),
  );
  await run(
    exec,
    db
      .with("moved", (qb) =>
        qb
          .deleteFrom("comp_attempts_live")
          .where("comp_id", "=", compId)
          .returningAll(),
      )
      .insertInto("comp_attempts_archive")
      .columns(["finished_at", ...COMP_ATTEMPT_ROW])
      .expression((eb) =>
        eb
          .selectFrom("moved")
          .select([finishedAt.as("finished_at"), ...COMP_ATTEMPT_ROW]),
      ),
  );
}

/**
 * Archive the live compensation `compId` as skipped with `result`, ending its
 * running attempt as cancelled, tell its handler and those waiting on it, and
 * wake its workflow. Returns whether it was live.
 */
async function skipComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  compId: string,
  result: unknown,
  resultDefined: boolean,
): Promise<boolean> {
  const db = requestDb(ctx, requestName);
  const finishedAt = now;
  const moved = await run(
    exec,
    archiveRequestComp(db, { compId }, null, finishedAt, "skipped", result, resultDefined),
  );
  const comp = moved.rows[0];
  if (!comp) return false;
  await archiveCompAttempts(exec, db, compId, finishedAt, {
    status: "cancelled",
    cancelReason: "skipped",
  });
  await wakeOwningWorkflowForRequest(ctx, exec, comp.workflow_definition, comp.workflow_id);
  await notify(exec, ctx.channels.request("ntrca", requestName), compId);
  await notify(exec, ctx.channels.request("ntrcs", requestName), compId);
  return true;
}

/**
 * Hand the live compensation `compId` to manual handling, ending its running
 * attempt as cancelled, and tell its handler and those waiting on it. An
 * already-manual compensation keeps its first escalation.
 */
async function escalateComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  compId: string,
  escalation: RequestEscalation,
): Promise<void> {
  const db = requestDb(ctx, requestName);
  const updated = await run(
    exec,
    db
      .updateTable("comp_live")
      .set((eb) => ({
        status: "manual",
        lease_owner: null,
        lease_expires_at: null,
        manual_at: eb.fn.coalesce("manual_at", now),
        escalation: jsonb(escalation),
      }))
      .where("id", "=", compId)
      .where("status", "!=", "manual")
      .returning("id"),
  );
  if (updated.rowCount === 0) return;
  await run(
    exec,
    db
      .updateTable("comp_attempts_live")
      .set(attemptEndingColumns({ status: "cancelled", cancelReason: "escalated" }))
      .where("comp_id", "=", compId)
      .where("status", "=", "running"),
  );
  await notify(exec, ctx.channels.request("ntrca", requestName), compId);
  await notify(exec, ctx.channels.request("ntrcs", requestName), compId);
}

/**
 * Apply `signals` to the live compensation `compId`, locked by the caller,
 * in order. Returns whether one of them settled it.
 */
async function applyCompSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  compId: string,
  signals: readonly CompSignal[],
): Promise<boolean> {
  for (const signal of signals) {
    if (signal.kind === "escalate") {
      await escalateComp(ctx, exec, requestName, compId, signal.escalation);
      continue;
    }
    await skipComp(ctx, exec, requestName, compId, signal.result, signal.resultDefined);
    return true;
  }
  return false;
}

/**
 * Take an outsider's action on a compensation: lock it, and leave the action
 * for the worker holding it, if one does (`signalled`); otherwise apply what
 * a lost holder left behind and then the action itself (`applied`).
 * Resolves `settled` when the compensation was settled already or by what was
 * left behind.
 */
async function actOnComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  lookup: CompensationLookup,
  signal: CompSignal,
): Promise<"signalled" | "settled" | "applied"> {
  const db = requestDb(ctx, requestName);
  const comp = await lockLiveComp(exec, db, lookup);
  if (!comp) return "settled";
  if (comp.held) {
    await queueSignal(ctx, exec, requestName, "comp", comp.id, signal);
    return "signalled";
  }
  const leftBehind = await takeSignals<CompSignal>(exec, db, "comp", comp.id);
  if (await applyCompSignals(ctx, exec, requestName, comp.id, leftBehind)) {
    return "settled";
  }
  await applyCompSignals(ctx, exec, requestName, comp.id, [signal]);
  return "applied";
}

/**
 * Apply what lost holders left for up to `limit` compensations whose lease
 * ran out, ending the attempts they abandoned first.
 */
async function applyStrandedCompSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  limit: number,
): Promise<void> {
  const db = requestDb(ctx, requestName);
  const stranded = await run(
    exec,
    db
      .selectFrom("comp_live")
      .select("id")
      .where("status", "=", "running")
      .where("lease_expires_at", "<=", now)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("inbox")
            .select("seq")
            .where("inbox.target", "=", "comp")
            .whereRef("inbox.target_id", "=", "comp_live.id"),
        ),
      )
      .limit(limit)
      .forUpdate()
      .skipLocked(),
  );
  for (const { id } of stranded.rows) {
    await run(
      exec,
      db
        .updateTable("comp_attempts_live")
        .set(attemptEndingColumns({ status: "interrupted", interruption: "lease_expired" }))
        .where("comp_id", "=", id)
        .where("status", "=", "running"),
    );
    await applyCompSignals(
      ctx,
      exec,
      requestName,
      id,
      await takeSignals<CompSignal>(exec, db, "comp", id),
    );
  }
}

/** How a compensation that is no longer live settled, for an operator. */
async function settledCompStatus(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  lookup: CompensationLookup,
) {
  const arch = await run(exec, archivedCompStatus(db, lookup));
  if (arch.rows[0]) {
    return {
      status: "already_terminal",
      current: arch.rows[0].status as RequestCompensationTerminalStatus,
    } as const;
  }
  return { status: "not_found" } as const;
}

/** Compensations of requests, and their handling by workers and operators. */
export function requestCompensationMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: RequestCompensationDeps,
): RequestCompensationMethods<TRaw> {
  return {
    async fetchRequestCompensationRow(raw, requestName, lookup, fields) {
      const db = requestDb(ctx, requestName);
      const [column, value] = lookup.compId
        ? (["r.id", lookup.compId] as const)
        : (["r.request_id", lookup.requestId ?? ""] as const);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(requestCompRows(db, requestName, "both"))
          .selectAll()
          .where(column, "=", value)
          .limit(1),
      );
      const row = res.rows[0];
      return row ? { id: row.id, row: mapRequestCompRow(row, fields) } : undefined;
    },

    async findRequestCompensations(raw, requestName, query, parentFilter) {
      const exec = ctx.execFor(raw);
      const db = requestDb(ctx, requestName);
      const branch = selectLiveArchiveBranch(
        query.where,
        REQ_COMP_LIVE_STATUSES,
        REQ_COMP_ARCHIVE_STATUSES,
      );
      let rows = db
        .selectFrom(requestCompRows(db, requestName, branch))
        .selectAll();

      if (parentFilter) {
        const wfId = await deps.resolveWorkflowId(
          exec,
          parentFilter.workflowDefinitionName,
          parentFilter,
        );
        if (!wfId) return [];
        rows = rows.where("r.workflow_id", "=", wfId);
      }

      const sort = compileSort(query.sort, REQUEST_COMP_COLUMNS);
      rows = rows.where(compilePredicate(query.where, REQUEST_COMP_COLUMNS));
      rows =
        sort.length > 0
          ? sort.reduce((qb, item) => qb.orderBy(item), rows)
          : rows.orderBy("r.created_at", "desc").orderBy("r.id", "asc");
      if (typeof query.limit === "number") rows = rows.limit(query.limit);

      const res = await run(exec, rows);
      return res.rows.map((r) => ({
        id: r.id,
        row: query.fields ? mapRequestCompRow(r, query.fields) : {},
      }));
    },

    async countRequestCompensations(raw, requestName, where, parentFilter) {
      const exec = ctx.execFor(raw);
      const db = requestDb(ctx, requestName);
      const branch = selectLiveArchiveBranch(
        where,
        REQ_COMP_LIVE_STATUSES,
        REQ_COMP_ARCHIVE_STATUSES,
      );
      let count = db
        .selectFrom(requestCompRows(db, requestName, branch))
        .select((eb) => eb.fn.countAll().as("cnt"));

      if (parentFilter) {
        const wfId = await deps.resolveWorkflowId(
          exec,
          parentFilter.workflowDefinitionName,
          parentFilter,
        );
        if (!wfId) return 0;
        count = count.where("r.workflow_id", "=", wfId);
      }

      const res = await run(
        exec,
        count.where(compilePredicate(where, REQUEST_COMP_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    /**
     * Create the compensation of a request unless one already exists, live or
     * archived, and return its current state. A new compensation is announced
     * to workers.
     */
    async upsertRequestCompensation(input) {
      const db = requestDb(ctx, input.requestName);

      const archivedByEitherId = db
        .selectFrom("comp_archive")
        .select(COMP_STATE_COLUMNS)
        .where((eb) =>
          eb.or([
            eb("id", "=", input.compId),
            eb("request_id", "=", input.requestId),
          ]),
        )
        .orderBy("finished_at", "desc")
        .limit(1);

      const insert = db
        .insertInto("comp_live")
        .values({
          created_at: now,
          eligible_at: now,
          id: input.compId,
          request_id: input.requestId,
          workflow_id: input.workflowId,
          workflow_definition: input.workflowDefinitionName,
          status: "pending",
          payload: jsonb(input.payload),
          forward_info: jsonb(input.forwardInfo),
        })
        .onConflict((oc) => oc.column("request_id").doNothing())
        .returning("id");

      const liveByRequest = db
        .selectFrom("comp_live")
        .select(COMP_STATE_COLUMNS)
        .where("request_id", "=", input.requestId)
        .limit(1);

      const archivedByRequest = db
        .selectFrom("comp_archive")
        .select(COMP_STATE_COLUMNS)
        .where("request_id", "=", input.requestId)
        .orderBy("finished_at", "desc")
        .limit(1);

      return ctx.transport.transaction(async (_raw, tx) => {
        const arch = await run(tx, archivedByEitherId);
        if (arch.rows[0]) return mapRequestCompStateSnapshot(arch.rows[0]);

        const inserted = await run(tx, insert);
        if (inserted.rowCount > 0) {
          // The insert waits for a transaction that is settling the same
          // compensation and then succeeds, because the live row is gone.
          const settled = await run(tx, archivedByRequest);
          if (settled.rows[0]) {
            await run(
              tx,
              db.deleteFrom("comp_live").where("request_id", "=", input.requestId),
            );
            return mapRequestCompStateSnapshot(settled.rows[0]);
          }
          await notify(
            tx,
            ctx.channels.request("ntrc", input.requestName),
            input.compId,
          );
        }

        const live = await run(tx, liveByRequest);
        if (live.rows[0]) return mapRequestCompStateSnapshot(live.rows[0]);

        // Settled by another session between the two reads above.
        const archAfter = await run(tx, archivedByRequest);
        if (archAfter.rows[0]) {
          return mapRequestCompStateSnapshot(archAfter.rows[0]);
        }

        throw new Error(
          `Failed to upsert request compensation "${input.requestName}" (${input.requestId})`,
        );
      });
    },

    async fetchRequestCompState(requestName, compId) {
      const db = requestDb(ctx, requestName);
      const live = await run(
        ctx.transport,
        db
          .selectFrom("comp_live")
          .select(COMP_STATE_COLUMNS)
          .where("id", "=", compId)
          .limit(1),
      );
      if (live.rows[0]) return mapRequestCompStateSnapshot(live.rows[0]);
      const arch = await run(
        ctx.transport,
        db
          .selectFrom("comp_archive")
          .select(COMP_STATE_COLUMNS)
          .where("id", "=", compId)
          .orderBy("finished_at", "desc")
          .limit(1),
      );
      return arch.rows[0] ? mapRequestCompStateSnapshot(arch.rows[0]) : null;
    },

    /**
     * Lease up to `limit` compensations to `workerId` — pending ones that are
     * due and running ones whose lease ran out, oldest first — and record the
     * start of an attempt for each before it is handled.
     */
    async claimEligibleRequestComps(requestName, workerId, leaseSeconds, limit, limits) {
      if (limit <= 0) return [];
      const db = requestDb(ctx, requestName);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("comp_live")
            .select("id")
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("status", "=", "pending"),
                  eb("eligible_at", "<=", now),
                ]),
                eb.and([
                  eb("status", "=", "running"),
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", "<=", now),
                ]),
              ]),
            )
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("comp_live as c")
        .from("candidates")
        .set((eb) => ({
          status: "running",
          attempt_count: eb("c.attempt_count", "+", 1),
          lease_owner: workerId,
          lease_expires_at: secondsFromNow(leaseSeconds),
          started_at: eb.fn.coalesce("c.started_at", now),
        }))
        .whereRef("c.id", "=", "candidates.id")
        .returning((eb) => [
          "c.id",
          "c.request_id",
          "c.workflow_id",
          "c.workflow_definition",
          "c.attempt_count",
          "c.payload",
          eb("c.payload", "is", null).as("payload_is_null"),
          "c.forward_info",
          "c.created_at",
          now.as("now"),
        ]);

      return ctx.transport.transaction(async (_raw, tx) => {
        await applyStrandedCompSignals(ctx, tx, requestName, limit);
        const claimed = await run(tx, claim);
        if (claimed.rows.length === 0) return [];

        // An attempt still running on a claimed row was abandoned: its lease
        // ran out.
        await run(
          tx,
          db
            .updateTable("comp_attempts_live")
            .set(
              attemptEndingColumns({
                status: "interrupted",
                interruption: "lease_expired",
              }),
            )
            .where("comp_id", "in", claimed.rows.map((row) => row.id))
            .where("status", "=", "running"),
        );

        // A compensation whose earlier attempts used up the limits goes to
        // manual without another attempt.
        const exhausted = claimed.rows.filter((row) =>
          limitsReached(limits, Number(row.attempt_count) - 1, row.created_at, row.now),
        );
        if (exhausted.length > 0) {
          await run(
            tx,
            db
              .updateTable("comp_live")
              .set((eb) => ({
                status: "manual",
                attempt_count: eb("attempt_count", "-", 1),
                lease_owner: null,
                lease_expires_at: null,
                manual_at: eb.fn.coalesce("manual_at", now),
                escalation: jsonb(RETRY_LIMIT_ESCALATION),
              }))
              .where("id", "in", exhausted.map((row) => row.id)),
          );
        }
        const started = claimed.rows.filter((row) => !exhausted.includes(row));
        if (started.length === 0) return [];

        await run(
          tx,
          db.insertInto("comp_attempts_live").values(
            started.map((row) => ({
              comp_id: row.id,
              request_id: row.request_id,
              attempt_number: Number(row.attempt_count),
              manual: false,
              started_at: now,
            })),
          ),
        );

        return started.map((row) => ({
          id: row.id,
          requestId: row.request_id,
          requestName,
          workflowId: row.workflow_id ?? null,
          workflowDefinitionName: row.workflow_definition ?? null,
          attemptNumber: Number(row.attempt_count),
          payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
          forwardInfo: row.forward_info as ClaimedRequestCompTask["forwardInfo"],
          createdAt: toDate(row.created_at),
        }));
      });
    },

    /**
     * Archive a compensation whose handler succeeded on `attemptNumber` and
     * wake the workflow waiting on it. Returns `false` if the compensation is
     * no longer running on that attempt.
     */
    async renewRequestCompClaim(requestName, compId, attemptNumber, leaseSeconds) {
      const renewed = await run(
        ctx.transport,
        requestDb(ctx, requestName)
          .updateTable("comp_live")
          .set({ lease_expires_at: secondsFromNow(leaseSeconds) })
          .where("id", "=", compId)
          .where("status", "=", "running")
          .where("attempt_count", "=", attemptNumber),
      );
      return renewed.rowCount > 0;
    },

    async completeRequestCompAttempt(
      requestName,
      compId,
      attemptNumber,
      result,
      resultDefined,
    ) {
      const db = requestDb(ctx, requestName);

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldComp(tx, db, compId, attemptNumber))) return false;
        const left = await takeSignals<CompSignal>(tx, db, "comp", compId);
        if (left.length > 0) {
          await applyCompSignals(ctx, tx, requestName, compId, left);
          return false;
        }
        const finishedAt = now;
        const moved = await run(
          tx,
          archiveRequestComp(
            db,
            { compId },
            attemptNumber,
            finishedAt,
            "completed",
            result,
            resultDefined,
          ),
        );
        const comp = moved.rows[0];
        if (!comp) return false;

        await archiveCompAttempts(tx, db, compId, finishedAt, { status: "succeeded" });
        await wakeOwningWorkflowForRequest(
          ctx,
          tx,
          comp.workflow_definition,
          comp.workflow_id,
        );
        await notify(tx, ctx.channels.request("ntrcs", requestName), compId);
        return true;
      });
    },

    /**
     * End an attempt that did not succeed and release the compensation,
     * either for redelivery at `nextEligibleAt` or to manual handling.
     * Returns `false` if the compensation is no longer running on that
     * attempt.
     */
    async endRequestCompAttempt(input) {
      const db = requestDb(ctx, input.requestName);
      const manual = input.escalation !== null;

      const release = db
        .updateTable("comp_live")
        .set((eb) => ({
          status: manual ? "manual" : "pending",
          lease_owner: null,
          lease_expires_at: null,
          eligible_at: input.nextEligibleAt
            ? timestamptz(input.nextEligibleAt)
            : now,
          ...(manual && {
            manual_at: eb.fn.coalesce("manual_at", now),
            escalation: jsonb(input.escalation),
          }),
        }))
        .where("id", "=", input.compId)
        .where("status", "=", "running")
        .where("attempt_count", "=", input.attemptNumber)
        .returning("id");

      const endAttempt = db
        .updateTable("comp_attempts_live")
        .set({ ...attemptEndingColumns(input.ending), manual })
        .where("comp_id", "=", input.compId)
        .where("attempt_number", "=", input.attemptNumber)
        .where("status", "=", "running");

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldComp(tx, db, input.compId, input.attemptNumber))) return false;
        const left = await takeSignals<CompSignal>(tx, db, "comp", input.compId);
        if (left.length > 0) {
          await applyCompSignals(ctx, tx, input.requestName, input.compId, left);
          return false;
        }
        const released = await run(tx, release);
        if (released.rowCount === 0) return false;
        await run(tx, endAttempt);
        // Eligible at once: tell the workers rather than leave it to a poll.
        if (!manual && input.nextEligibleAt === null) {
          await notify(tx, ctx.channels.request("ntrc", input.requestName), input.compId);
        }
        return true;
      });
    },

    async applyRequestCompInbox(requestName, compId, attemptNumber) {
      const db = requestDb(ctx, requestName);
      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldComp(tx, db, compId, attemptNumber))) return false;
        const left = await takeSignals<CompSignal>(tx, db, "comp", compId);
        if (left.length === 0) return true;
        await applyCompSignals(ctx, tx, requestName, compId, left);
        return false;
      });
    },

    /**
     * Archive a live compensation as skipped with an operator-supplied
     * result, whatever state it is in, tell its handler to abort and wake the
     * workflow waiting on it; a held one is left the skip.
     */
    async skipRequestComp(raw, requestName, lookup, result, resultDefined) {
      const db = requestDb(ctx, requestName);
      return ctx.atomic(raw, async (exec) => {
        const taken = await actOnComp(ctx, exec, requestName, lookup, {
          kind: "skip",
          result,
          resultDefined,
        });
        if (taken === "signalled") return { status: "signalled" };
        if (taken === "applied") return { status: "skipped" };
        return settledCompStatus(exec, db, lookup);
      });
    },

    /**
     * Hand a live compensation over to manual handling, recording the
     * operator's escalation on it, and tell its handler to abort; a held one
     * is left the escalation. An already-manual compensation keeps its first
     * escalation.
     */
    async escalateRequestCompToManual(raw, requestName, lookup, escalation) {
      const db = requestDb(ctx, requestName);
      return ctx.atomic(raw, async (exec) => {
        const taken = await actOnComp(ctx, exec, requestName, lookup, {
          kind: "escalate",
          escalation: operatorEscalation(escalation),
        });
        if (taken === "signalled") return { status: "signalled" };
        if (taken === "applied") return { status: "manual" };
        return settledCompStatus(exec, db, lookup);
      });
    },

    subscribeRequestCompNotify(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntrc", requestName),
        callback,
      );
    },

    subscribeRequestCompSettlement(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntrcs", requestName),
        callback,
      );
    },

    subscribeRequestCompAbort(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntrca", requestName),
        callback,
      );
    },
  };
}
