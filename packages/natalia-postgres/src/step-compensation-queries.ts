import type {
  CompensationBlockRow,
  CompensationBlockStatus,
  CompensationId,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import {
  decodeJsonbValue,
  decodeSettledResult,
  pickProjected,
  toDate,
  toDateOrNull,
  type FieldSelection,
} from "./codec";
import type { BackendContext } from "./context";
import { anyOf, run } from "./kysely";
import {
  compilePredicate,
  type TableColumnMap,
} from "./predicate-compiler";
import { nataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { applyQuerySpec, resolveWorkflowId } from "./workflow-queries";

/** Searchable fields of a compensation block, over the row source aliased `r`. */
const COMP_BLOCK_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  definitionName: {
    kind: "scalar",
    column: "r.definition_name",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  args: { kind: "jsonb", column: "r.args" },
  result: {
    kind: "jsonb",
    column: "r.result",
    unset: { definedColumn: "r.result_defined" },
  },
  info: { kind: "jsonb", column: "r.info", unset: "null" },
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

function mapCompBlockRow(
  rawRow: Record<string, unknown>,
  fields?: FieldSelection,
): Partial<CompensationBlockRow<unknown>> {
  const full: CompensationBlockRow<unknown> = {
    id: rawRow.id as CompensationId<unknown>,
    definitionName: rawRow.definition_name as string,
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

interface ParentFilter {
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
}

/**
 * The compensation blocks of step `stepName` across `workflowDefinitionNames`
 * as the row source `r`, from both `workflows_live` and `workflows_archive`.
 * `parentFilter` narrows to one workflow and applies only when a single
 * definition is searched; `null` when that workflow reference matches nothing.
 */
async function stepCompensationsOf<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  workflowDefinitionNames: readonly string[],
  stepName: string,
  parentFilter: ParentFilter | undefined,
) {
  const db = nataliaDb(ctx);
  const from = (table: "workflows_live" | "workflows_archive") =>
    db
      .selectFrom(table)
      .select((eb) => [
        "id",
        "root_definition_name",
        "root_id",
        "definition_name",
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
      ])
      .where("kind", "=", "step_compensation")
      .where("definition_name", "=", stepName)
      .where("root_definition_name", "=", anyOf(workflowDefinitionNames));

  const source = db.selectFrom(
    from("workflows_live").unionAll(from("workflows_archive")).as("r"),
  );

  if (!parentFilter || workflowDefinitionNames.length !== 1) return source;
  const workflowId = await resolveWorkflowId(
    ctx,
    exec,
    workflowDefinitionNames[0]!,
    parentFilter,
  );
  if (!workflowId) return null;
  return source.where("r.root_id", "=", workflowId);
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
      const exec = ctx.readFor(raw);
      const blocks = await stepCompensationsOf(
        ctx,
        exec,
        workflowDefinitionNames,
        stepName,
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
        workflowDefinitionName: row.root_definition_name,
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
      const exec = ctx.readFor(raw);
      const blocks = await stepCompensationsOf(
        ctx,
        exec,
        workflowDefinitionNames,
        stepName,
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
        workflowDefinitionName: r.root_definition_name,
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
      const exec = ctx.readFor(raw);
      const blocks = await stepCompensationsOf(
        ctx,
        exec,
        workflowDefinitionNames,
        stepName,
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
