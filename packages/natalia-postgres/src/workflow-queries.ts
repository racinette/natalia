import { randomUUID } from "node:crypto";
import { sql, type SelectQueryBuilder } from "kysely";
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
  run,
  secondsFromNow,
  timestamptz,
} from "./kysely";
import {
  compilePredicate,
  compileSort,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import { nataliaDb, type NataliaDb } from "./schema";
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
 * Root workflows of one definition as uniform rows: running ones from
 * `workflows_live`, settled ones from `workflows_archive`, or both.
 */
function rootWorkflows(
  db: NataliaDb,
  definitionName: string,
  branch: TableBranchSelection,
) {
  const from = (table: "workflows_live" | "workflows_archive") =>
    db
      .selectFrom(table)
      .select((eb) => [
        "id",
        "definition_name",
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
      ])
      .where("kind", "=", "workflow")
      .where("definition_name", "=", definitionName);

  if (branch === "live_only") return from("workflows_live");
  if (branch === "archive_only") return from("workflows_archive");
  return from("workflows_live").unionAll(from("workflows_archive"));
}

/**
 * Find the workflow id of `(definitionName, idempotencyKey)` across live and
 * archived tables in a single statement, or `null` when none exists.
 */
async function findWorkflowIdByKey<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  definitionName: string,
  idempotencyKey: string,
): Promise<string | null> {
  const db = nataliaDb(ctx);
  const res = await run(
    exec,
    db
      .with("live_row", (qb) =>
        qb
          .selectFrom("workflows_live")
          .select("id")
          .where("kind", "=", "workflow")
          .where("definition_name", "=", definitionName)
          .where("idempotency_key", "=", idempotencyKey)
          .limit(1),
      )
      .with("arch_row", (qb) =>
        qb
          .selectFrom("workflows_archive")
          .select("id")
          .where("kind", "=", "workflow")
          .where("definition_name", "=", definitionName)
          .where("idempotency_key", "=", idempotencyKey)
          .where((eb) =>
            eb.not(
              eb.exists(eb.selectFrom("live_row").select(eb.lit(1).as("one"))),
            ),
          )
          .orderBy("finished_at", "desc")
          .limit(1),
      )
      .selectFrom("live_row")
      .select("id")
      .unionAll((eb) => eb.selectFrom("arch_row").select("id")),
  );
  return res.rows[0]?.id ?? null;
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
  return findWorkflowIdByKey(ctx, exec, definitionName, ref.idempotencyKey);
}

/** A start time on the database clock. */
function startTime(time: WorkflowStartTime) {
  return time instanceof Date
    ? timestamptz(time)
    : secondsFromNow(time.secondsFromNow);
}

/**
 * Start a workflow on `exec`, or return the existing one with the same
 * `(definition_name, idempotency_key)`. The `BEFORE INSERT` trigger on
 * `workflows_live` enforces `READ COMMITTED` isolation, serializes concurrent
 * starts under a transaction advisory lock, and suppresses duplicate inserts
 * across both `workflows_live` and `workflows_archive`.
 */
export async function startWorkflowRecord<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  input: WorkflowStartRecordInput,
): Promise<WorkflowStartRecordResult> {
  const db = nataliaDb(ctx);
  const id = randomUUID() as WorkflowId;
  const wakeAt = input.scheduledAt ? startTime(input.scheduledAt) : now;
  const scheduledAt = input.scheduledAt ? startTime(input.scheduledAt) : null;
  const deadlineAt = input.deadlineAt ? startTime(input.deadlineAt) : null;
  const notifyPayload = `start:${input.definitionName}:${id}`;

  for (;;) {
    // Common path in one statement: attempt the live insert (guarded by the
    // idempotency trigger) and notify the engine if created; otherwise return
    // the already-committed live or archived id visible in this snapshot.
    const attempt = await run(
      exec,
      db
        .with("inserted_live", (qb) =>
          qb
            .insertInto("workflows_live")
            .values({
              created_at: now,
              id,
              kind: "workflow",
              definition_name: input.definitionName,
              root_id: id,
              root_definition_name: input.definitionName,
              idempotency_key: input.idempotencyKey,
              status: "pending",
              wake_at: wakeAt,
              seed: input.seed,
              args: jsonb(input.args),
              metadata: jsonb(input.metadata),
              scheduled_at: scheduledAt,
              deadline_at: deadlineAt,
            })
            .returning("id"),
        )
        .with("existing_live", (qb) =>
          qb
            .selectFrom("workflows_live")
            .select("id")
            .where("kind", "=", "workflow")
            .where("definition_name", "=", input.definitionName)
            .where("idempotency_key", "=", input.idempotencyKey)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb.selectFrom("inserted_live").select(eb.lit(1).as("one")),
                ),
              ),
            )
            .limit(1),
        )
        .with("existing_archive", (qb) =>
          qb
            .selectFrom("workflows_archive")
            .select("id")
            .where("kind", "=", "workflow")
            .where("definition_name", "=", input.definitionName)
            .where("idempotency_key", "=", input.idempotencyKey)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb.selectFrom("inserted_live").select(eb.lit(1).as("one")),
                ),
              ),
            )
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb.selectFrom("existing_live").select(eb.lit(1).as("one")),
                ),
              ),
            )
            .orderBy("finished_at", "desc")
            .limit(1),
        )
        .with("outcome", (qb) =>
          qb
            .selectFrom("inserted_live")
            .select(["id", sql<boolean>`true`.as("created")])
            .unionAll(
              qb
                .selectFrom("existing_live")
                .select(["id", sql<boolean>`false`.as("created")]),
            )
            .unionAll(
              qb
                .selectFrom("existing_archive")
                .select(["id", sql<boolean>`false`.as("created")]),
            ),
        )
        .selectFrom("outcome")
        .select([
          "id",
          "created",
          sql<void>`case when created then pg_notify(${ctx.channels.engine}::text, ${notifyPayload}::text) end`.as(
            "notified",
          ),
        ]),
    );

    const row = attempt.rows[0];
    if (row) {
      return {
        id: row.id as WorkflowId,
        idempotencyKey: input.idempotencyKey,
        created: Boolean(row.created),
      };
    }

    // Trigger suppressed the insert because a concurrent start committed while
    // waiting on the advisory lock (invisible in the CTE's pre-wait snapshot).
    // Re-read in a fresh READ COMMITTED snapshot while holding the lock.
    const racedId = await findWorkflowIdByKey(
      ctx,
      exec,
      input.definitionName,
      input.idempotencyKey,
    );
    if (racedId) {
      return {
        id: racedId as WorkflowId,
        idempotencyKey: input.idempotencyKey,
        created: false,
      };
    }
  }
}

// -----------------------------------------------------------------------------
// Attached child workflows
// -----------------------------------------------------------------------------

function childWorkflows(db: NataliaDb, branch: TableBranchSelection) {
  const from = (table: "workflows_live" | "workflows_archive") =>
    db
      .selectFrom(table)
      .select((eb) => [
        "id",
        "parent_id",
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
      ])
      .where("kind", "=", "child");

  if (branch === "live_only") return from("workflows_live");
  if (branch === "archive_only") return from("workflows_archive");
  return from("workflows_live").unionAll(from("workflows_archive"));
}

/** The children in one slot of one parent instance, as the row source `r`. */
function childWorkflowsOf<TRaw>(
  ctx: BackendContext<TRaw>,
  parent: {
    readonly parentId: string;
    readonly childSlot: string;
  },
  branch: TableBranchSelection,
) {
  const db = nataliaDb(ctx);
  return db
    .selectFrom(childWorkflows(db, branch).as("r"))
    .where("r.parent_id", "=", parent.parentId)
    .where("r.child_slot", "=", parent.childSlot);
}

// -----------------------------------------------------------------------------
// External workflow lineage (read directly from workflow events)
// -----------------------------------------------------------------------------

/**
 * Workflows of `targetDefinitionName` that the caller workflow started through
 * `slot`, as the row source `r`. Reads target IDs from the caller's
 * `"outbound_command"` (`cmdKind = 'start_external'`) events in both
 * `workflow_events_live` and `workflow_events_archive`.
 */
function lineageWorkflows<TRaw>(
  ctx: BackendContext<TRaw>,
  caller: {
    readonly workflowId: string;
    readonly slot: string;
  },
  targetDefinitionName: string,
  branch: TableBranchSelection,
) {
  const db = nataliaDb(ctx);

  const linksIn = (table: "workflow_events_live" | "workflow_events_archive") =>
    db
      .selectFrom(table)
      .select(sql<string>`payload->>'targetWorkflowId'`.as("target_workflow_id"))
      .where("workflow_id", "=", caller.workflowId)
      .where("kind", "=", "outbound_command")
      .where("slot", "=", caller.slot)
      .where(sql<boolean>`payload->>'cmdKind' = 'start_external'`)
      .where(sql<boolean>`payload->>'targetWorkflowId' is not null`);
  const targetIds = db
    .selectFrom(
      linksIn("workflow_events_live")
        .unionAll(linksIn("workflow_events_archive"))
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
      const db = nataliaDb(ctx);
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
      const db = nataliaDb(ctx);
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
      const db = nataliaDb(ctx);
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
      const db = nataliaDb(ctx);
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
      _parentDefinitionName,
      parentId,
      childSlot,
      childId,
      fields,
    ) {
      const res = await run(
        ctx.readFor(raw),
        childWorkflowsOf(ctx, { parentId, childSlot }, "both")
          .select(workflowSelection(fields))
          .where("r.id", "=", childId)
          .limit(1),
      );
      return res.rows[0] ? mapWorkflowRow(res.rows[0], fields) : undefined;
    },

    /** Oldest first unless the query sorts. */
    async findChildWorkflows(
      raw,
      _parentDefinitionName,
      parentId,
      childSlot,
      query,
    ) {
      const source = childWorkflowsOf(
        ctx,
        { parentId, childSlot },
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
      _parentDefinitionName,
      parentId,
      childSlot,
      where,
    ) {
      const res = await run(
        ctx.readFor(raw),
        childWorkflowsOf(
          ctx,
          { parentId, childSlot },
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
        { workflowId: callerId, slot },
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
          { workflowId: callerId, slot },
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
