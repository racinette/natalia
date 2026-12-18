import type { HaltRecord, HaltStatus } from "natalia";
import type { StorageBackend } from "natalia/driver";
import {
  decodeJsonbValue,
  pickProjected,
  toDate,
  type FieldSelection,
} from "./codec";
import type { BackendContext } from "./context";
import { faultJsonb, now, run } from "./kysely";
import { sanitizePgTextOrNull } from "./pg-storable";
import { compilePredicate, type TableColumnMap } from "./predicate-compiler";
import { nataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { applyQuerySpec, resolveWorkflowId } from "./workflow-queries";

/** The error a halt records. */
export interface HaltError {
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: unknown;
}

/**
 * Open a pending halt for a workflow, child workflow, or step compensation
 * instance (`workflowId`). When the instance still has a pending halt, as when
 * a replay halts again, that halt records the latest error instead: an
 * instance has at most one pending halt. Halt ids are numbered per instance.
 */
export async function recordPendingHalt<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  workflowId: string,
  afterSeq: number,
  error: HaltError,
): Promise<void> {
  const db = nataliaDb(ctx);
  const latest = {
    after_seq: afterSeq,
    error_type: sanitizePgTextOrNull(error.errorType),
    error_message: sanitizePgTextOrNull(error.errorMessage),
    error_stacktrace: sanitizePgTextOrNull(error.errorStacktrace),
    error_details: faultJsonb(error.errorDetails),
  };

  const updated = await run(
    tx,
    db
      .updateTable("workflow_halts_live")
      .set({ ...latest, updated_at: now })
      .where("workflow_id", "=", workflowId)
      .where("status", "=", "pending"),
  );
  if (updated.rowCount > 0) return;

  const next = await run(
    tx,
    db
      .selectFrom("workflow_halts_live")
      .select((eb) =>
        eb(eb.fn.coalesce(eb.fn.max("id"), eb.lit(0)), "+", eb.lit(1)).as("next_id"),
      )
      .where("workflow_id", "=", workflowId),
  );
  await run(
    tx,
    db.insertInto("workflow_halts_live").values({
      created_at: now,
      updated_at: now,
      id: Number(next.rows[0]?.next_id ?? 1),
      workflow_id: workflowId,
      status: "pending",
      ...latest,
    }),
  );
}

/** Searchable fields of a halt, over the row source aliased `r`. */
const HALT_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "int" },
  workflowId: { kind: "scalar", column: "r.workflow_id", scalarType: "text" },
  afterSeq: {
    kind: "scalar",
    column: "r.after_seq",
    scalarType: "int",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  errorType: { kind: "scalar", column: "r.error_type", scalarType: "text" },
  errorMessage: {
    kind: "scalar",
    column: "r.error_message",
    scalarType: "text",
  },
  errorStacktrace: {
    kind: "scalar",
    column: "r.error_stacktrace",
    scalarType: "text",
  },
  errorDetails: { kind: "jsonb", column: "r.error_details" },
  createdAt: {
    kind: "scalar",
    column: "r.created_at",
    scalarType: "timestamptz",
  },
  updatedAt: {
    kind: "scalar",
    column: "r.updated_at",
    scalarType: "timestamptz",
  },
};

function mapHaltRow(
  rawRow: Record<string, unknown>,
  fields?: FieldSelection,
): Partial<HaltRecord> {
  const full: HaltRecord = {
    id: Number(rawRow.id),
    workflowId: rawRow.workflow_id as string,
    afterSeq: Number(rawRow.after_seq),
    status: rawRow.status as HaltStatus,
    errorType: (rawRow.error_type as string | null) ?? null,
    errorMessage: (rawRow.error_message as string | null) ?? null,
    errorStacktrace: (rawRow.error_stacktrace as string | null) ?? null,
    errorDetails: decodeJsonbValue(
      rawRow.error_details,
      Boolean(rawRow.details_is_null),
    ) as HaltRecord["errorDetails"],
    createdAt: toDate(rawRow.created_at),
    updatedAt: toDate(rawRow.updated_at),
  };
  return pickProjected(full, fields);
}

interface HaltOwner {
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
}

/**
 * The halts of one execution instance (workflow, child, or step compensation),
 * open and archived, as the row source `r`. `null` when the reference matches
 * nothing.
 */
async function haltsOf<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  workflowDefinitionName: string,
  owner: HaltOwner,
) {
  const workflowId = await resolveWorkflowId(
    ctx,
    exec,
    workflowDefinitionName,
    owner,
  );
  if (!workflowId) return null;

  const db = nataliaDb(ctx);
  const from = (table: "workflow_halts_live" | "workflow_halts_archive") =>
    db
      .selectFrom(table)
      .select((eb) => [
        "id",
        "workflow_id",
        "after_seq",
        "status",
        "error_type",
        "error_message",
        "error_stacktrace",
        "error_details",
        eb("error_details", "is", null).as("details_is_null"),
        "created_at",
        "updated_at",
      ])
      .where("workflow_id", "=", workflowId);
  return db.selectFrom(
    from("workflow_halts_live")
      .unionAll(from("workflow_halts_archive"))
      .as("r"),
  );
}

type HaltMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  "fetchHaltRow" | "findHalts" | "countHalts"
>;

/** Operator reads of the halts of a workflow, child, or compensation block. */
export function haltMethods<TRaw>(ctx: BackendContext<TRaw>): HaltMethods<TRaw> {
  return {
    async fetchHaltRow(raw, workflowDefinitionName, owner, haltId, fields) {
      const exec = ctx.readFor(raw);
      const halts = await haltsOf(ctx, exec, workflowDefinitionName, owner);
      if (!halts) return undefined;
      const res = await run(
        exec,
        halts
          .selectAll("r")
          .where((eb) =>
            eb("r.id", "=", eb.cast<number>(eb.val(haltId), "integer")),
          )
          .limit(1),
      );
      return res.rows[0] ? mapHaltRow(res.rows[0], fields) : undefined;
    },

    /** In halt id order unless the query sorts. */
    async findHalts(raw, workflowDefinitionName, owner, query) {
      const exec = ctx.readFor(raw);
      const halts = await haltsOf(ctx, exec, workflowDefinitionName, owner);
      if (!halts) return [];
      const res = await run(
        exec,
        applyQuerySpec(halts.selectAll("r"), query, HALT_COLUMNS, (q) =>
          q.orderBy("r.id", "asc"),
        ),
      );
      return res.rows.map((r) => ({
        id: Number(r.id),
        row: query.fields ? mapHaltRow(r, query.fields) : {},
      }));
    },

    async countHalts(raw, workflowDefinitionName, owner, where) {
      const exec = ctx.readFor(raw);
      const halts = await haltsOf(ctx, exec, workflowDefinitionName, owner);
      if (!halts) return 0;
      const res = await run(
        exec,
        halts
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"),
          )
          .where(compilePredicate(where, HALT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
