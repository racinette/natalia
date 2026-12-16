import { randomUUID } from "node:crypto";
import { sql, type Kysely, type SelectQueryBuilder, type SqlBool } from "kysely";
import type {
  WorkflowErrorEnvelope,
  WorkflowId,
  WorkflowRow,
  WorkflowStatus,
} from "natalia";
import type {
  BackendQuerySpec,
  StorageBackend,
  WorkflowStartRecordInput,
  WorkflowStartRecordResult,
  WorkflowStartTime,
} from "natalia/driver";
import {
  decodeJsonbValue,
  decodeSettledResult,
  needsField,
  pickProjected,
  toDate,
  toDateOrNull,
  type FieldSelection,
} from "./codec";
import type { BackendContext } from "./context";
import {
  jsonb,
  now,
  queryBuilder,
  run,
  secondsFromNow,
  timestampOrNull,
  timestamptz,
} from "./kysely";
import {
  compilePredicate,
  compileSort,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import {
  workflowDb,
  type WorkflowArchiveTable,
  type WorkflowLinkArchiveTable,
  type WorkflowLinkLiveTable,
  type WorkflowLiveTable,
  type WorkflowTables,
} from "./schema";
import { findIdByKey, takeIdempotencyKey } from "./idempotency-keys";
import type { SqlExecutor } from "./sql-transport";

/** Searchable fields of a workflow row, over the row source aliased `r`. */
const WORKFLOW_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  definitionName: {
    kind: "scalar",
    column: "r.definition_name",
    scalarType: "text",
  },
  idempotencyKey: {
    kind: "scalar",
    column: "r.idempotency_key",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  args: { kind: "jsonb", column: "r.args" },
  result: {
    kind: "jsonb",
    column: "r.result",
    unset: { definedColumn: "r.result_defined" },
  },
  metadata: { kind: "jsonb", column: "r.metadata" },
  error: { kind: "jsonb", column: "r.error", unset: "null" },
  attached: { kind: "scalar", column: "r.attached", scalarType: "boolean" },
  isCompensation: {
    kind: "scalar",
    column: "r.is_compensation",
    scalarType: "boolean",
  },
  compensationStepName: {
    kind: "scalar",
    column: "r.compensation_step_name",
    scalarType: "text",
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
  failedAt: {
    kind: "scalar",
    column: "r.failed_at",
    scalarType: "timestamptz",
  },
  terminatedAt: {
    kind: "scalar",
    column: "r.terminated_at",
    scalarType: "timestamptz",
  },
  scheduledAt: {
    kind: "scalar",
    column: "r.scheduled_at",
    scalarType: "timestamptz",
  },
  deadlineAt: {
    kind: "scalar",
    column: "r.deadline_at",
    scalarType: "timestamptz",
  },
};

const WORKFLOW_LIVE_STATUSES = new Set(["pending", "running", "halted"]);
const WORKFLOW_ARCHIVE_STATUSES = new Set([
  "completed",
  "failed",
  "terminated",
]);

/** Columns of the `r` row source that each workflow row field is read from. */
const WORKFLOW_FIELD_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  definitionName: ["definition_name"],
  status: ["status"],
  args: ["args", "args_is_null"],
  result: ["result", "result_is_null", "result_defined"],
  metadata: ["metadata", "metadata_is_null"],
  error: ["error"],
  attached: ["attached"],
  isCompensation: ["is_compensation"],
  compensationStepName: ["compensation_step_name"],
  createdAt: ["created_at"],
  startedAt: ["started_at"],
  completedAt: ["completed_at"],
  failedAt: ["failed_at"],
  terminatedAt: ["terminated_at"],
  scheduledAt: ["scheduled_at"],
  deadlineAt: ["deadline_at"],
};

/**
 * The columns of `r` to read for `fields`: always the id and idempotency
 * key, plus what each requested field needs.
 */
function workflowSelection(fields?: FieldSelection) {
  const columns = ["id", "idempotency_key"];
  for (const [field, fieldColumns] of Object.entries(WORKFLOW_FIELD_COLUMNS)) {
    if (needsField(fields, field)) columns.push(...fieldColumns);
  }
  return columns.map((column) => sql.ref(`r.${column}`).as(column));
}

function mapWorkflowRow(
  rawRow: Record<string, unknown>,
  fields?: FieldSelection,
): Partial<WorkflowRow> {
  const full: Record<string, unknown> = {};
  if (needsField(fields, "id")) full.id = rawRow.id as WorkflowId;
  if (needsField(fields, "definitionName")) {
    full.definitionName = rawRow.definition_name as string;
  }
  if (needsField(fields, "idempotencyKey")) {
    full.idempotencyKey = (rawRow.idempotency_key as string | null) ?? null;
  }
  if (needsField(fields, "status")) {
    full.status = rawRow.status as WorkflowStatus;
  }
  if (needsField(fields, "args")) {
    full.args = decodeJsonbValue(rawRow.args, Boolean(rawRow.args_is_null));
  }
  if (needsField(fields, "result")) {
    full.result = decodeSettledResult(
      rawRow.result,
      Boolean(rawRow.result_is_null),
      Boolean(rawRow.result_defined),
    );
  }
  if (needsField(fields, "metadata")) {
    full.metadata = decodeJsonbValue(
      rawRow.metadata,
      Boolean(rawRow.metadata_is_null),
    );
  }
  if (needsField(fields, "error")) {
    const rawErr = rawRow.error as Record<string, unknown> | null;
    full.error = rawErr
      ? {
          type: (rawErr.type as string | null) ?? null,
          message: (rawErr.message as string | null) ?? null,
          details: rawErr.details as WorkflowErrorEnvelope["details"],
        }
      : null;
  }
  if (needsField(fields, "attached")) {
    full.attached = Boolean(rawRow.attached);
  }
  if (needsField(fields, "isCompensation")) {
    full.isCompensation = Boolean(rawRow.is_compensation);
  }
  if (needsField(fields, "compensationStepName")) {
    full.compensationStepName =
      (rawRow.compensation_step_name as string | null) ?? null;
  }
  if (needsField(fields, "createdAt")) {
    full.createdAt = toDate(rawRow.created_at);
  }
  if (needsField(fields, "startedAt")) {
    full.startedAt = toDateOrNull(rawRow.started_at);
  }
  if (needsField(fields, "completedAt")) {
    full.completedAt = toDateOrNull(rawRow.completed_at);
  }
  if (needsField(fields, "failedAt")) {
    full.failedAt = toDateOrNull(rawRow.failed_at);
  }
  if (needsField(fields, "terminatedAt")) {
    full.terminatedAt = toDateOrNull(rawRow.terminated_at);
  }
  if (needsField(fields, "scheduledAt")) {
    full.scheduledAt = toDateOrNull(rawRow.scheduled_at);
  }
  if (needsField(fields, "deadlineAt")) {
    full.deadlineAt = toDateOrNull(rawRow.deadline_at);
  }
  return pickProjected(full as unknown as WorkflowRow, fields);
}

/**
 * Apply the filter, sort and limit of an operator query to a row source whose
 * searchable fields are `columns`. `defaultOrder` applies when the query does
 * not sort.
 */
export function applyQuerySpec<DB, TB extends keyof DB, O>(
  source: SelectQueryBuilder<DB, TB, O>,
  spec: BackendQuerySpec,
  columns: TableColumnMap,
  defaultOrder: (
    query: SelectQueryBuilder<DB, TB, O>,
  ) => SelectQueryBuilder<DB, TB, O>,
): SelectQueryBuilder<DB, TB, O> {
  const filtered = source.where(compilePredicate(spec.where, columns));
  const sort = compileSort(spec.sort, columns);
  const ordered =
    sort.length > 0
      ? sort.reduce((query, item) => query.orderBy(item), filtered)
      : defaultOrder(filtered);
  return typeof spec.limit === "number"
    ? ordered.limit(sql<number>`${spec.limit}::int`)
    : ordered;
}

// -----------------------------------------------------------------------------
// Root workflows
// -----------------------------------------------------------------------------

/**
 * The root workflows of one definition, and the links through which workflows
 * of a caller definition started workflows elsewhere.
 */
interface RootWorkflowTables {
  live: WorkflowLiveTable;
  archive: WorkflowArchiveTable;
  caller_links_live: WorkflowLinkLiveTable;
  caller_links_archive: WorkflowLinkArchiveTable;
}

function rootWorkflowDb<TRaw>(
  ctx: BackendContext<TRaw>,
  definitionName: string,
  callerDefinitionName = definitionName,
): Kysely<RootWorkflowTables> {
  const tables = ctx.naming.workflowTableNames(definitionName);
  const callerTables = ctx.naming.workflowTableNames(callerDefinitionName);
  return queryBuilder<RootWorkflowTables>(ctx.schemaName, {
    live: tables.live,
    archive: tables.archive,
    caller_links_live: callerTables.linksLive,
    caller_links_archive: callerTables.linksArchive,
  });
}

/**
 * Root workflows of one definition as uniform rows: running ones from the
 * live table, settled ones from the archive, or both.
 */
function rootWorkflows(
  db: Kysely<RootWorkflowTables>,
  definitionName: string,
  branch: TableBranchSelection,
) {
  const live = db.selectFrom("live").select((eb) => [
    "id",
    eb.cast<string>(eb.val(definitionName), "text").as("definition_name"),
    "idempotency_key",
    "status",
    "args",
    eb("args", "is", null).as("args_is_null"),
    sql<unknown>`null::jsonb`.as("result"),
    sql<SqlBool>`true`.as("result_is_null"),
    sql<boolean>`false`.as("result_defined"),
    "metadata",
    eb("metadata", "is", null).as("metadata_is_null"),
    sql<unknown>`null::jsonb`.as("error"),
    sql<boolean>`false`.as("attached"),
    sql<boolean>`false`.as("is_compensation"),
    sql<string | null>`null::text`.as("compensation_step_name"),
    "created_at",
    "started_at",
    sql<Date | null>`null::timestamptz`.as("completed_at"),
    sql<Date | null>`null::timestamptz`.as("failed_at"),
    sql<Date | null>`null::timestamptz`.as("terminated_at"),
    "scheduled_at",
    "deadline_at",
  ]);
  if (branch === "live_only") return live;

  const archive = db.selectFrom("archive").select((eb) => [
    "id",
    eb.cast<string>(eb.val(definitionName), "text").as("definition_name"),
    "idempotency_key",
    "status",
    "args",
    eb("args", "is", null).as("args_is_null"),
    "result",
    eb("result", "is", null).as("result_is_null"),
    "result_defined",
    "metadata",
    eb("metadata", "is", null).as("metadata_is_null"),
    "error",
    sql<boolean>`false`.as("attached"),
    sql<boolean>`false`.as("is_compensation"),
    sql<string | null>`null::text`.as("compensation_step_name"),
    "created_at",
    "started_at",
    "completed_at",
    "failed_at",
    "terminated_at",
    "scheduled_at",
    "deadline_at",
  ]);
  if (branch === "archive_only") return archive;

  return live.unionAll(archive);
}

/** The tables workflows of `definitionName` are keyed in. */
function workflowKeyTables<TRaw>(ctx: BackendContext<TRaw>, definitionName: string) {
  return { schemaName: ctx.schemaName, ...ctx.naming.workflowTableNames(definitionName) };
}

/** Resolve a workflow reference to its id; `null` when the key matches nothing. */
export async function resolveWorkflowId<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  ref: { readonly workflowId?: string; readonly idempotencyKey?: string },
): Promise<string | null> {
  if (ref.workflowId) return ref.workflowId;
  if (!ref.idempotencyKey) return null;
  const id = await findIdByKey(
    exec,
    workflowKeyTables(ctx, definitionName),
    ref.idempotencyKey,
  );
  return id ?? null;
}

/** A start time on the database clock. */
function startTime(time: WorkflowStartTime) {
  return time instanceof Date
    ? timestamptz(time)
    : secondsFromNow(time.secondsFromNow);
}

/**
 * Start a workflow on `exec`, or return the existing one with the same
 * idempotency key. Run it in a transaction: the key and the workflow it
 * started are written together.
 */
export async function startWorkflowRecord<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  input: WorkflowStartRecordInput,
): Promise<WorkflowStartRecordResult> {
  const db = workflowDb(ctx, input.definitionName);
  const id = randomUUID() as WorkflowId;
  const wakeAt = input.scheduledAt ? startTime(input.scheduledAt) : now;
  const scheduledAt = timestampOrNull(
    input.scheduledAt ? startTime(input.scheduledAt) : null,
  );
  const deadlineAt = timestampOrNull(
    input.deadlineAt ? startTime(input.deadlineAt) : null,
  );
  const notifyPayload = `start:${input.definitionName}:${id}`;

  // Common path in one statement: claim the key, insert the live row and
  // notify the engine when created; otherwise read the already-committed key
  // and whether its workflow is still kept.
  const attempt = await run(
    exec,
    db
      .with("inserted_key", (qb) =>
        qb
          .insertInto("keys")
          .values({ idempotency_key: input.idempotencyKey, id })
          .onConflict((oc) => oc.column("idempotency_key").doNothing())
          .returning("id"),
      )
      .with("inserted_live", (qb) =>
        qb
          .insertInto("live")
          .columns([
            "created_at",
            "id",
            "idempotency_key",
            "status",
            "wake_at",
            "seed",
            "args",
            "metadata",
            "scheduled_at",
            "deadline_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("inserted_key")
              .select([
                now.as("created_at"),
                "inserted_key.id",
                eb.cast<string>(eb.val(input.idempotencyKey), "text").as("idempotency_key"),
                eb.cast<string>(eb.val("pending"), "text").as("status"),
                wakeAt.as("wake_at"),
                eb.cast<string | null>(eb.val(input.seed), "text").as("seed"),
                jsonb(input.args).as("args"),
                jsonb(input.metadata).as("metadata"),
                scheduledAt.as("scheduled_at"),
                deadlineAt.as("deadline_at"),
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
              .selectFrom("keys as k")
              .select((eb) => [
                "k.id",
                sql<boolean>`false`.as("created"),
                eb
                  .or([
                    eb.exists(
                      eb
                        .selectFrom("live as l")
                        .select(eb.lit(1).as("one"))
                        .whereRef("l.id", "=", "k.id"),
                    ),
                    eb.exists(
                      eb
                        .selectFrom("archive as a")
                        .select(eb.lit(1).as("one"))
                        .whereRef("a.id", "=", "k.id"),
                    ),
                  ])
                  .as("kept"),
              ])
              .where("k.idempotency_key", "=", input.idempotencyKey)
              .where((eb) =>
                eb.not(
                  eb.exists(eb.selectFrom("inserted_live").select(eb.lit(1).as("one"))),
                ),
              ),
          ),
      )
      .selectFrom("outcome")
      .select([
        "id",
        "created",
        "kept",
        sql<void>`case when created then pg_notify(${ctx.channels.engine}::text, ${notifyPayload}::text) end`.as(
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
      id: row.id as WorkflowId,
      idempotencyKey: input.idempotencyKey,
      created: false,
    };
  }

  // Fallback when a concurrent start committed while ON CONFLICT waited
  // (invisible in the statement's snapshot) or when a stale key's workflow
  // was removed outside the sweep.
  const key = await takeIdempotencyKey(
    exec,
    workflowKeyTables(ctx, input.definitionName),
    input.idempotencyKey,
    id,
  );
  if (!key.taken) {
    return { id: key.id as WorkflowId, idempotencyKey: input.idempotencyKey, created: false };
  }

  await run(
    exec,
    db
      .with("inserted_live", (qb) =>
        qb
          .insertInto("live")
          .values({
            created_at: now,
            id,
            idempotency_key: input.idempotencyKey,
            status: "pending",
            wake_at: wakeAt,
            seed: input.seed,
            args: jsonb(input.args),
            metadata: jsonb(input.metadata),
            scheduled_at: input.scheduledAt ? startTime(input.scheduledAt) : null,
            deadline_at: input.deadlineAt ? startTime(input.deadlineAt) : null,
          })
          .returning("id"),
      )
      .selectFrom("inserted_live")
      .select([
        "id",
        sql<void>`pg_notify(${ctx.channels.engine}::text, ${notifyPayload}::text)`.as(
          "notified",
        ),
      ]),
  );

  return { id, idempotencyKey: input.idempotencyKey, created: true };
}

// -----------------------------------------------------------------------------
// Attached child workflows
// -----------------------------------------------------------------------------

/**
 * Child workflows attached to instances of one parent definition, as rows of
 * the same shape as root workflows plus the columns locating the parent.
 */
function childWorkflows(
  db: Kysely<WorkflowTables>,
  branch: TableBranchSelection,
) {
  const from = (table: "children_live" | "children_archive") =>
    db.selectFrom(table).select((eb) => [
      "id",
      "parent_id",
      "parent_is_comp",
      "child_slot",
      "definition_name",
      sql<string | null>`null::text`.as("idempotency_key"),
      "status",
      "args",
      eb("args", "is", null).as("args_is_null"),
      "result",
      eb("result", "is", null).as("result_is_null"),
      "result_defined",
      "metadata",
      eb("metadata", "is", null).as("metadata_is_null"),
      "error",
      sql<boolean>`true`.as("attached"),
      sql<boolean>`false`.as("is_compensation"),
      sql<string | null>`null::text`.as("compensation_step_name"),
      "created_at",
      "started_at",
      "completed_at",
      "failed_at",
      "terminated_at",
      "scheduled_at",
      "deadline_at",
    ]);

  if (branch === "live_only") return from("children_live");
  if (branch === "archive_only") return from("children_archive");
  return from("children_live").unionAll(from("children_archive"));
}

/** The children in one slot of one parent instance, as the row source `r`. */
function childWorkflowsOf<TRaw>(
  ctx: BackendContext<TRaw>,
  parentDefinitionName: string,
  parent: {
    readonly parentId: string;
    readonly parentIsComp: boolean;
    readonly childSlot: string;
  },
  branch: TableBranchSelection,
) {
  const db = workflowDb(ctx, parentDefinitionName);
  return db
    .selectFrom(childWorkflows(db, branch).as("r"))
    .where("r.parent_id", "=", parent.parentId)
    .where("r.parent_is_comp", "=", parent.parentIsComp)
    .where("r.child_slot", "=", parent.childSlot);
}

// -----------------------------------------------------------------------------
// External workflow lineage
// -----------------------------------------------------------------------------

/**
 * Workflows of `targetDefinitionName` that the caller workflow started through
 * `slot`, as the row source `r`.
 */
function lineageWorkflows<TRaw>(
  ctx: BackendContext<TRaw>,
  caller: {
    readonly definitionName: string;
    readonly workflowId: string;
    readonly slot: string;
  },
  targetDefinitionName: string,
  branch: TableBranchSelection,
) {
  const db = rootWorkflowDb(ctx, targetDefinitionName, caller.definitionName);

  const linksIn = (table: "caller_links_live" | "caller_links_archive") =>
    db
      .selectFrom(table)
      .select("target_workflow_id")
      .where("workflow_id", "=", caller.workflowId)
      .where("slot", "=", caller.slot);
  const targetIds = db
    .selectFrom(
      linksIn("caller_links_live")
        .unionAll(linksIn("caller_links_archive"))
        .as("lnk"),
    )
    .select("lnk.target_workflow_id")
    .distinct();

  return db
    .selectFrom(rootWorkflows(db, targetDefinitionName, branch).as("r"))
    .innerJoin(targetIds.as("l"), "l.target_workflow_id", "r.id");
}

function workflowBranch(where: BackendQuerySpec["where"]): TableBranchSelection {
  return selectLiveArchiveBranch(
    where,
    WORKFLOW_LIVE_STATUSES,
    WORKFLOW_ARCHIVE_STATUSES,
  );
}

/**
 * A settled child stays in the live table until its root settles, so only
 * unsettled statuses rule out a table.
 */
function childBranch(where: BackendQuerySpec["where"]): TableBranchSelection {
  return selectLiveArchiveBranch(
    where,
    new Set([...WORKFLOW_LIVE_STATUSES, ...WORKFLOW_ARCHIVE_STATUSES]),
    WORKFLOW_ARCHIVE_STATUSES,
  );
}

type WorkflowQueryMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "startWorkflow"
  | "fetchWorkflowRowByKey"
  | "fetchWorkflowRowById"
  | "findWorkflows"
  | "countWorkflows"
  | "fetchChildWorkflowRow"
  | "findChildWorkflows"
  | "countChildWorkflows"
  | "findExternalLineageWorkflows"
  | "countExternalLineageWorkflows"
>;

/**
 * Starting root workflows, and operator reads of root workflows, attached
 * children and the workflows a caller started in other definitions.
 */
export function workflowQueryMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): WorkflowQueryMethods<TRaw> {
  return {
    async startWorkflow(raw, input) {
      return ctx.atomic(raw, (exec) => startWorkflowRecord(ctx, exec, input));
    },

    /** The most recently created workflow with `idempotencyKey`. */
    async fetchWorkflowRowByKey(raw, definitionName, idempotencyKey, fields) {
      const db = rootWorkflowDb(ctx, definitionName);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(rootWorkflows(db, definitionName, "both").as("r"))
          .select(workflowSelection(fields))
          .where("r.idempotency_key", "=", idempotencyKey)
          .orderBy("r.created_at", "desc")
          .limit(1),
      );
      return res.rows[0] ? mapWorkflowRow(res.rows[0], fields) : undefined;
    },

    async fetchWorkflowRowById(raw, definitionName, workflowId, fields) {
      const db = rootWorkflowDb(ctx, definitionName);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(rootWorkflows(db, definitionName, "both").as("r"))
          .select(workflowSelection(fields))
          .where("r.id", "=", workflowId)
          .limit(1),
      );
      return res.rows[0] ? mapWorkflowRow(res.rows[0], fields) : undefined;
    },

    /** Newest first unless the query sorts. */
    async findWorkflows(raw, definitionName, query) {
      const db = rootWorkflowDb(ctx, definitionName);
      const source = db
        .selectFrom(
          rootWorkflows(db, definitionName, workflowBranch(query.where)).as("r"),
        )
        .select(workflowSelection(query.fields ?? {}));
      const res = await run(
        ctx.readFor(raw),
        applyQuerySpec(source, query, WORKFLOW_COLUMNS, (q) =>
          q.orderBy("r.created_at", "desc").orderBy("r.id", "asc"),
        ),
      );
      return res.rows.map((r) => ({
        id: r.id as WorkflowId,
        idempotencyKey: r.idempotency_key as string,
        row: query.fields ? mapWorkflowRow(r, query.fields) : {},
      }));
    },

    async countWorkflows(raw, definitionName, where) {
      const db = rootWorkflowDb(ctx, definitionName);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(
            rootWorkflows(db, definitionName, workflowBranch(where)).as("r"),
          )
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, WORKFLOW_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    async fetchChildWorkflowRow(
      raw,
      parentDefinitionName,
      parentId,
      parentIsComp,
      childSlot,
      childId,
      fields,
    ) {
      const res = await run(
        ctx.readFor(raw),
        childWorkflowsOf(
          ctx,
          parentDefinitionName,
          { parentId, parentIsComp, childSlot },
          "both",
        )
          .select(workflowSelection(fields))
          .where("r.id", "=", childId)
          .limit(1),
      );
      return res.rows[0] ? mapWorkflowRow(res.rows[0], fields) : undefined;
    },

    /** Oldest first unless the query sorts. */
    async findChildWorkflows(
      raw,
      parentDefinitionName,
      parentId,
      parentIsComp,
      childSlot,
      query,
    ) {
      const source = childWorkflowsOf(
        ctx,
        parentDefinitionName,
        { parentId, parentIsComp, childSlot },
        childBranch(query.where),
      ).select(workflowSelection(query.fields ?? {}));
      const res = await run(
        ctx.readFor(raw),
        applyQuerySpec(source, query, WORKFLOW_COLUMNS, (q) =>
          q.orderBy("r.created_at", "asc").orderBy("r.id", "asc"),
        ),
      );
      return res.rows.map((r) => ({
        id: r.id as string,
        row: query.fields ? mapWorkflowRow(r, query.fields) : {},
      }));
    },

    async countChildWorkflows(
      raw,
      parentDefinitionName,
      parentId,
      parentIsComp,
      childSlot,
      where,
    ) {
      const res = await run(
        ctx.readFor(raw),
        childWorkflowsOf(
          ctx,
          parentDefinitionName,
          { parentId, parentIsComp, childSlot },
          childBranch(where),
        )
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, WORKFLOW_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    /** Newest first unless the query sorts. */
    async findExternalLineageWorkflows(
      raw,
      callerDefinitionName,
      callerWorkflowKey,
      slot,
      targetDefinitionName,
      query,
    ) {
      const exec = ctx.readFor(raw);
      const callerId = await resolveWorkflowId(ctx, exec, callerDefinitionName, {
        workflowId: callerWorkflowKey.id,
        idempotencyKey: callerWorkflowKey.idempotencyKey,
      });
      if (!callerId) return [];

      const source = lineageWorkflows(
        ctx,
        { definitionName: callerDefinitionName, workflowId: callerId, slot },
        targetDefinitionName,
        workflowBranch(query.where),
      ).select(workflowSelection(query.fields ?? {}));
      const res = await run(
        exec,
        applyQuerySpec(source, query, WORKFLOW_COLUMNS, (q) =>
          q.orderBy("r.created_at", "desc").orderBy("r.id", "asc"),
        ),
      );
      return res.rows.map((r) => ({
        id: r.id as WorkflowId,
        idempotencyKey: r.idempotency_key as string,
        row: query.fields ? mapWorkflowRow(r, query.fields) : {},
      }));
    },

    async countExternalLineageWorkflows(
      raw,
      callerDefinitionName,
      callerWorkflowKey,
      slot,
      targetDefinitionName,
      where,
    ) {
      const exec = ctx.readFor(raw);
      const callerId = await resolveWorkflowId(ctx, exec, callerDefinitionName, {
        workflowId: callerWorkflowKey.id,
        idempotencyKey: callerWorkflowKey.idempotencyKey,
      });
      if (!callerId) return 0;

      const res = await run(
        exec,
        lineageWorkflows(
          ctx,
          { definitionName: callerDefinitionName, workflowId: callerId, slot },
          targetDefinitionName,
          workflowBranch(where),
        )
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, WORKFLOW_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
