import type { ClockTimerHandle, RuntimeClock } from "./clock";
import type { NextDueResult } from "./storage-workflow-types";

/**
 * Longest delay a Node timer accepts (~24.8 days). A due time further off
 * wakes at this ceiling and re-arms on the next pass.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Exponential retry backoff when a worker pass hits a transient storage error. */
export const TRANSIENT_ERROR_MIN_DELAY_MS = 200;
export const TRANSIENT_ERROR_MAX_DELAY_MS = 5_000;
export const TRANSIENT_ERROR_BACKOFF_MULTIPLIER = 2;

/** Compute the next transient-error backoff delay in milliseconds. */
export function nextTransientErrorDelayMs(currentMs: number): number {
  return currentMs <= 0
    ? TRANSIENT_ERROR_MIN_DELAY_MS
    : Math.min(
        currentMs * TRANSIENT_ERROR_BACKOFF_MULTIPLIER,
        TRANSIENT_ERROR_MAX_DELAY_MS,
      );
}

/** Outcome returned by `WakeSignal.waitSince()`. */
export type WakeWaitResult = "notified" | "due" | "aborted" | "closed";

export interface WakeWaitOptions {
  /** Wake when `clock` reaches this storage timestamp. */
  readonly until?: Date | null;
  /**
   * Wake after this many milliseconds on `clock` (relative delay).
   * If both `until` and `delayMs` are provided, the earlier one wins.
   */
  readonly delayMs?: number | null;
  /** Clock driving timers. */
  readonly clock: RuntimeClock;
  /** Let the Node process exit while waiting (defaults to `true`). */
  readonly unref?: boolean;
  /** Abort the wait early and resolve `"aborted"`. */
  readonly signal?: AbortSignal;
}

/**
 * Versioned coalescing wakeup signal for "check storage, then wait for an
 * event or domain timer" loops.
 *
 * Capture `const beforeCheck = wake.version` before querying storage and pass
 * it to `await wake.waitSince(beforeCheck, ...)`. Any `notify()` arriving
 * while the query is in flight advances `version`, causing `waitSince()` to
 * return `"notified"` immediately with no lost-wakeup race.
 */
export interface WakeSignal {
  /** Monotonically increasing count of `notify()` calls. */
  readonly version: number;
  readonly closed: boolean;
  /** Advance `version` and wake all pending `waitSince()` callers. */
  notify(): void;
  /**
   * Wait until `version > sinceVersion`, `signal` aborts, the signal closes,
   * or `until`/`delayMs` elapses on `clock`.
   */
  waitSince(
    sinceVersion: number,
    options: WakeWaitOptions,
  ): Promise<WakeWaitResult>;
  /** Close the signal permanently, waking any waiters with `"closed"`. */
  close(): void;
}

function computeEffectiveDelayMs(options: WakeWaitOptions): number | null {
  const { clock } = options;
  const until = options.until ?? null;
  const explicitDelayMs = options.delayMs ?? null;

  let effectiveDelayMs: number | null = null;
  if (until !== null) {
    effectiveDelayMs = Math.max(0, until.getTime() - clock.now());
  }
  if (explicitDelayMs !== null) {
    const clamped = Math.max(0, explicitDelayMs);
    effectiveDelayMs =
      effectiveDelayMs === null
        ? clamped
        : Math.min(effectiveDelayMs, clamped);
  }
  return effectiveDelayMs;
}

/** Create a new versioned coalescing `WakeSignal`. */
export function createWakeSignal(): WakeSignal {
  let currentVersion = 0;
  let isClosed = false;
  const waiters = new Set<(reason: "notified" | "closed") => void>();

  const flushWaiters = (reason: "notified" | "closed"): void => {
    if (waiters.size === 0) return;
    const pending = [...waiters];
    waiters.clear();
    for (const wake of pending) wake(reason);
  };

  return {
    get version(): number {
      return currentVersion;
    },

    get closed(): boolean {
      return isClosed;
    },

    notify(): void {
      if (isClosed) return;
      currentVersion += 1;
      flushWaiters("notified");
    },

    waitSince(
      sinceVersion: number,
      options: WakeWaitOptions,
    ): Promise<WakeWaitResult> {
      if (isClosed) return Promise.resolve("closed");
      if (options.signal?.aborted) return Promise.resolve("aborted");
      if (currentVersion > sinceVersion) return Promise.resolve("notified");

      const { clock, signal } = options;
      const unref = options.unref ?? true;
      const effectiveDelayMs = computeEffectiveDelayMs(options);

      return new Promise<WakeWaitResult>((resolve) => {
        let settled = false;
        let dueTimer: ClockTimerHandle | null = null;

        const finish = (result: WakeWaitResult) => {
          if (settled) return;
          settled = true;
          waiters.delete(onWake);
          signal?.removeEventListener("abort", onAbort);
          dueTimer?.cancel();
          dueTimer = null;
          resolve(result);
        };

        const onWake = (reason: "notified" | "closed") => finish(reason);
        const onAbort = () => finish("aborted");

        waiters.add(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });

        if (effectiveDelayMs !== null) {
          dueTimer = clock.setTimeout(
            () => finish("due"),
            Math.min(effectiveDelayMs, MAX_TIMER_DELAY_MS),
          );
          if (unref) dueTimer.unref();
        }
      });
    },

    close(): void {
      if (isClosed) return;
      isClosed = true;
      flushWaiters("closed");
    },
  };
}

/** The earliest of `dates`, ignoring `null`. */
export function earliestDate(dates: Iterable<Date | null>): Date | null {
  let found: Date | null = null;
  for (const at of dates) {
    if (at !== null && (found === null || at < found)) found = at;
  }
  return found;
}

/** The smallest of `values`, ignoring `null`. */
export function earliestNumber(
  values: Iterable<number | null>,
): number | null {
  let found: number | null = null;
  for (const v of values) {
    if (v !== null && (found === null || v < found)) found = v;
  }
  return found;
}

/**
 * Convert `nextDueAt` results into a target on `clock.monotonicNow()`.
 * Measuring `dueAt - now` on storage's own clock avoids host/DB clock skew,
 * and anchoring to `readAtMonotonic` accounts for work done between reading
 * `nextDueAt` and entering `waitSince()`.
 */
export function dueTargetMonotonicMs(
  results: Iterable<NextDueResult>,
  readAtMonotonic: number,
): number | null {
  let minDelay: number | null = null;
  for (const res of results) {
    if (res.dueAt === null) continue;
    const rem = Math.max(0, res.dueAt.getTime() - res.now.getTime());
    if (minDelay === null || rem < minDelay) minDelay = rem;
  }
  return minDelay === null ? null : readAtMonotonic + minDelay;
}

/**
 * Remaining delay in milliseconds until `targetMonotonicMs`, or `null` if none.
 * Under real time, rounds up sub-millisecond remainders to 1 ms so a due time
 * fractionally ahead of storage `now()` does not busy-spin.
 */
export function remainingDelayMs(
  targetMonotonicMs: number | null,
  clock: RuntimeClock,
): number | null {
  if (targetMonotonicMs === null) return null;
  const rem = targetMonotonicMs - clock.monotonicNow();
  if (clock.isVirtual) return Math.max(0, rem);
  return rem <= 0 ? 1 : Math.ceil(rem);
}
