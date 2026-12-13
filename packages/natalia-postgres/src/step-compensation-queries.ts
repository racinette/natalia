import type {
  CompensationBlockRow,
  CompensationBlockStatus,
  CompensationId,
} from "natalia";
import type { BackendQuerySpec, StorageBackend } from "natalia/driver";
import {
  decodeJsonbValue,
  decodeSettledResult,
  pickProjected,
  toDate,
  toDateOrNull,
  type FieldSelection,
} from "./codec";
import type { BackendContext } from "./context";
import { queryBuilder, run } from "./kysely";
import {
  compilePredicate,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import type { StepCompensationArchiveTable } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { applyQuerySpec, resolveWorkflowId } from "./workflow-queries";

/** Searchable fields of a compensation block, over the row source aliased `r`. */
const COMP_BLOCK_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  definitionName: {
    kind: "scalar",
    column: "r.step_name",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  args: { kind: "jsonb", column: "r.args" },
  result: { kind: "jsonb", column: "r.result" },
  info: { kind: "jsonb", column: "r.info" },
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
  haltedAt: {
    kind: "scalar",
    column: "r.halted_at",
    scalarType: "timestamptz",
  },
  skippedAt: {
    kind: "scalar",
    column: "r.skipped_at",
    scalarType: "timestamptz",
  },
};

const COMP_LIVE_STATUSES = new Set(["pending", "running", "halted"]);
const COMP_ARCHIVE_STATUSES = new Set(["completed", "skipped"]);

function mapCompBlockRow(
  rawRow: Record<string, unknown>,
  fields?: FieldSelection,
): Partial<CompensationBlockRow<unknown>> {
  const full: CompensationBlockRow<unknown> = {
    id: rawRow.id as CompensationId<unknown>,
    definitionName: rawRow.step_name as string,
    status: rawRow.status as CompensationBlockStatus,
    args: decodeJsonbValue(rawRow.args, Boolean(rawRow.args_is_null)),
    result: decodeSettledResult(
      rawRow.result,
      Boolean(rawRow.result_is_null),
      Boolean(rawRow.result_defined),
    ),
    info: (rawRow.info as CompensationBlockRow<unknown>["info"] | null) ?? null,
    createdAt: toDate(rawRow.created_at),
    startedAt: toDateOrNull(rawRow.started_at),
    completedAt: toDateOrNull(rawRow.completed_at),
    haltedAt: toDateOrNull(rawRow.halted_at),
    skippedAt: toDateOrNull(rawRow.skipped_at),
  };
  return pickProjected(full, fields);
}

/**
 * The live and archive block tables of any number of workflow definitions,
 * each under its own logical name, with the columns both kinds share.
 */
type BlockTables = Record<
  `blocks_${number}`,
  Omit<StepCompensationArchiveTable, "finished_at">
>;

interface ParentFilter {
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
}

function compBranch(where: BackendQuerySpec["where"]): TableBranchSelection {
  return selectLiveArchiveBranch(
    where,
    COMP_LIVE_STATUSES,
    COMP_ARCHIVE_STATUSES,
  );
}

/**
 * The compensation blocks of step `stepName` across `workflowDefinitionNames`
 * as the row source `r`, each row tagged with the definition it belongs to.
 * `parentFilter` narrows to one workflow and applies only when a single
 * definition is searched; `null` when that workflow reference matches nothing.
 */
async function stepCompensationsOf<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  workflowDefinitionNames: readonly string[],
  stepName: string,
  branch: TableBranchSelection,
  parentFilter: ParentFilter | undefined,
) {
  const tables = workflowDefinitionNames.flatMap((definitionName) => {
    const t = ctx.naming.workflowTableNames(definitionName);
    return [
      ...(branch !== "archive_only"
        ? [{ definitionName, physical: t.compLive }]
        : []),
      ...(branch !== "live_only"
        ? [{ definitionName, physical: t.compArchive }]
        : []),
    ];
  });
  const logicalName = (index: number) => `blocks_${index}` as const;
  const db = queryBuilder<BlockTables>(
    ctx.schemaName,
    Object.fromEntries(
      tables.map((table, index) => [logicalName(index), table.physical]),
    ),
  );

  const blocks = tables
    .map((table, index) =>
      db.selectFrom(logicalName(index)).select((eb) => [
        "id",
        eb.cast<string>(eb.val(table.definitionName), "text").as("wf_def_name"),
        "workflow_id",
        "step_name",
        "status",
        "args",
        eb("args", "is", null).as("args_is_null"),
        "result",
        eb("result", "is", null).as("result_is_null"),
        "result_defined",
        "info",
        "created_at",
        "started_at",
        "completed_at",
        "halted_at",
        "skipped_at",
      ]),
    )
    .reduce((all, next) => all.unionAll(next));
  const source = db
    .selectFrom(blocks.as("r"))
    .where("r.step_name", "=", stepName);

  if (!parentFilter || workflowDefinitionNames.length !== 1) return source;
  const workflowId = await resolveWorkflowId(
    ctx,
    exec,
    workflowDefinitionNames[0]!,
    parentFilter,
  );
  if (!workflowId) return null;
  return source.where("r.workflow_id", "=", workflowId);
}

type StepCompensationQueryMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchStepCompensationRow"
  | "findStepCompensations"
  | "countStepCompensations"
>;

/** Operator reads of step compensation blocks. */
export function stepCompensationQueryMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): StepCompensationQueryMethods<TRaw> {
  return {
    async fetchStepCompensationRow(
      raw,
      workflowDefinitionNames,
      stepName,
      compId,
      parentFilter,
      fields,
    ) {
      if (workflowDefinitionNames.length === 0) return undefined;
      const exec = ctx.execFor(raw);
      const blocks = await stepCompensationsOf(
        ctx,
        exec,
        workflowDefinitionNames,
        stepName,
        "both",
        parentFilter,
      );
      if (!blocks) return undefined;
      const res = await run(
        exec,
        blocks.selectAll("r").where("r.id", "=", compId).limit(1),
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        workflowDefinitionName: row.wf_def_name,
        row: mapCompBlockRow(row, fields),
      };
    },

    /** Newest first unless the query sorts. */
    async findStepCompensations(
      raw,
      workflowDefinitionNames,
      stepName,
      query,
      parentFilter,
    ) {
      if (workflowDefinitionNames.length === 0) return [];
      const exec = ctx.execFor(raw);
      const blocks = await stepCompensationsOf(
        ctx,
        exec,
        workflowDefinitionNames,
        stepName,
        compBranch(query.where),
        parentFilter,
      );
      if (!blocks) return [];
      const res = await run(
        exec,
        applyQuerySpec(blocks.selectAll("r"), query, COMP_BLOCK_COLUMNS, (q) =>
          q.orderBy("r.created_at", "desc").orderBy("r.id", "asc"),
        ),
      );
      return res.rows.map((r) => ({
        id: r.id,
        workflowDefinitionName: r.wf_def_name,
        row: query.fields ? mapCompBlockRow(r, query.fields) : {},
      }));
    },

    async countStepCompensations(
      raw,
      workflowDefinitionNames,
      stepName,
      where,
      parentFilter,
    ) {
      if (workflowDefinitionNames.length === 0) return 0;
      const exec = ctx.execFor(raw);
      const blocks = await stepCompensationsOf(
        ctx,
        exec,
        workflowDefinitionNames,
        stepName,
        compBranch(where),
        parentFilter,
      );
      if (!blocks) return 0;
      const res = await run(
        exec,
        blocks
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, COMP_BLOCK_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
