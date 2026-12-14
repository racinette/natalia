import type { AttemptEnding } from "../../internal/storage-backend";
import type {
  AttemptErrorWhereTemplate,
  AttemptInterruption,
  AttemptStatus,
  RequestAttemptCancelReason,
} from "../../types";
import { jsonClone } from "./store";

/**
 * The columns every stored handler attempt has (queue messages, requests,
 * request compensations), as the attempt tables of the SQL drivers hold them.
 * Timestamps are epoch milliseconds.
 */
export interface StoredAttemptColumns {
  attemptNumber: number;
  status: AttemptStatus;
  startedAt: number;
  endedAt: number | null;
  /** The error fields are set when `status` is `failed`. */
  code: string | null;
  message: string | null;
  errorType: string | null;
  details: unknown;
  interruption: AttemptInterruption | null;
  cancelReason: RequestAttemptCancelReason | null;
}

/** Any way a stored attempt ends. */
export type StoredAttemptEnding =
  | AttemptEnding
  | { readonly status: "succeeded" }
  | { readonly status: "interrupted"; readonly interruption: AttemptInterruption }
  | {
      readonly status: "cancelled";
      readonly cancelReason: RequestAttemptCancelReason;
    };

export function runningAttemptColumns(
  attemptNumber: number,
  now: number,
): StoredAttemptColumns {
  return {
    attemptNumber,
    status: "running",
    startedAt: now,
    endedAt: null,
    code: null,
    message: null,
    errorType: null,
    details: undefined,
    interruption: null,
    cancelReason: null,
  };
}

/** End `attempt` as `ending` says, at `now`. */
export function endStoredAttempt(
  attempt: StoredAttemptColumns,
  ending: StoredAttemptEnding,
  now: number,
): void {
  attempt.status = ending.status;
  attempt.endedAt = now;
  if (ending.status === "failed") {
    attempt.code = ending.code;
    attempt.message = ending.message;
    attempt.errorType = ending.errorType;
    attempt.details = jsonClone(ending.details);
  }
  attempt.interruption =
    ending.status === "interrupted" ? ending.interruption : null;
  attempt.cancelReason =
    ending.status === "cancelled" ? ending.cancelReason : null;
}

/** The error a failed attempt recorded, as attempt rows report it. */
export function storedAttemptError(
  attempt: StoredAttemptColumns,
): AttemptErrorWhereTemplate | null {
  if (attempt.status !== "failed") return null;
  return attempt.code === null
    ? {
        code: null,
        type: attempt.errorType,
        message: attempt.message,
        details: { status: "unspecified" },
      }
    : {
        code: attempt.code,
        type: null,
        message: attempt.message ?? "",
        details: jsonClone(attempt.details),
      };
}

/** The fields every attempt row reports, from its stored columns. */
export function attemptRowBase(attempt: StoredAttemptColumns) {
  return {
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: new Date(attempt.startedAt),
    endedAt: attempt.endedAt === null ? null : new Date(attempt.endedAt),
    error: storedAttemptError(attempt),
    interruption: attempt.interruption,
  };
}
