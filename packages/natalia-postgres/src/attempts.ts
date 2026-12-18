import { sql, type RawBuilder } from "kysely";
import type {
  AttemptErrorWhereTemplate,
  AttemptInterruption,
  AttemptStatus,
  RequestAttemptCancelReason,
} from "natalia";
import type { AttemptEnding } from "natalia/driver";
import { decodeJsonbValue, toDate, toDateOrNull } from "./codec";
import { faultJsonb, now } from "./kysely";
import { sanitizePgTextOrNull } from "./pg-storable";
import type { TableColumnMap } from "./predicate-compiler";

/**
 * Handler attempt rows (queue messages, requests, request compensations)
 * share `status`, `started_at`, `ended_at`, the `error_*` columns set when
 * the attempt failed, and `interruption`; request attempts also record
 * `cancel_reason`.
 */

/** Any way a stored queue attempt ends. */
export type QueueStoredAttemptEnding =
  | AttemptEnding
  | { readonly status: "succeeded" }
  | { readonly status: "interrupted"; readonly interruption: AttemptInterruption };

/** Any way a stored request or request-compensation attempt ends. */
export type StoredAttemptEnding =
  | QueueStoredAttemptEnding
  | {
      readonly status: "cancelled";
      readonly cancelReason: RequestAttemptCancelReason;
    };

/** The columns a queue attempt's ending sets, for an `UPDATE ... SET`. */
export function queueAttemptEndingColumns(ending: QueueStoredAttemptEnding) {
  return {
    status: ending.status,
    ended_at: now,
    ...(ending.status === "failed"
      ? {
          error_code: ending.code,
          error_message: sanitizePgTextOrNull(ending.message),
          error_type: sanitizePgTextOrNull(ending.errorType),
          error_details: faultJsonb(ending.details),
        }
      : {}),
    interruption: ending.status === "interrupted" ? ending.interruption : null,
  };
}

/** The columns a request attempt's ending sets, for an `UPDATE ... SET`. */
export function requestAttemptEndingColumns(ending: StoredAttemptEnding) {
  return {
    ...queueAttemptEndingColumns(
      ending.status === "cancelled"
        ? { status: "succeeded" }
        : ending,
    ),
    status: ending.status,
    cancel_reason: ending.status === "cancelled" ? ending.cancelReason : null,
  };
}

/** The attempt columns shared by queue and request attempt queries. */
export const QUEUE_ATTEMPT_ROW_COLUMNS = [
  "attempt_number",
  "status",
  "started_at",
  "ended_at",
  "error_code",
  "error_message",
  "error_type",
  "error_details",
  "interruption",
] as const;

/** The attempt columns a request/compensation attempt row query selects. */
export const REQUEST_ATTEMPT_ROW_COLUMNS = [
  ...QUEUE_ATTEMPT_ROW_COLUMNS,
  "cancel_reason",
] as const;

/**
 * The error of a failed attempt as one JSONB value, so predicates and sorts
 * on `error.code`, `error.type`, ... address it as attempt rows report it.
 */
export const ATTEMPT_ERROR_JSONB: RawBuilder<unknown> = sql`CASE WHEN status = 'failed' THEN jsonb_build_object('code', error_code, 'type', error_type, 'message', error_message, 'details', error_details) END`;

/** Query columns shared by every handler attempt table, over subquery `r`. */
export const ATTEMPT_QUERY_COLUMNS: TableColumnMap = {
  attemptNumber: { kind: "scalar", column: "r.attempt_number", scalarType: "int" },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  startedAt: { kind: "scalar", column: "r.started_at", scalarType: "timestamptz" },
  endedAt: { kind: "scalar", column: "r.ended_at", scalarType: "timestamptz" },
  error: { kind: "jsonb", column: "r.error", unset: "null" },
  interruption: { kind: "scalar", column: "r.interruption", scalarType: "text" },
};

interface StoredAttemptRow {
  readonly attempt_number: number;
  readonly status: string;
  readonly started_at: Date;
  readonly ended_at: Date | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly error_type: string | null;
  readonly error_details: unknown;
  readonly error_details_is_null: unknown;
  readonly interruption: string | null;
}

/** The fields every attempt row reports, from its stored columns. */
export function attemptRowBase(row: StoredAttemptRow) {
  const status = row.status as AttemptStatus;
  const error: AttemptErrorWhereTemplate | null =
    status !== "failed"
      ? null
      : row.error_code === null
        ? {
            code: null,
            type: row.error_type,
            message: row.error_message,
            details: { status: "unspecified" },
          }
        : {
            code: row.error_code,
            type: null,
            message: row.error_message ?? "",
            details: decodeJsonbValue(
              row.error_details,
              Boolean(row.error_details_is_null),
            ),
          };
  return {
    attemptNumber: Number(row.attempt_number),
    status,
    startedAt: toDate(row.started_at),
    endedAt: toDateOrNull(row.ended_at),
    error,
    interruption: row.interruption as AttemptInterruption | null,
  };
}
