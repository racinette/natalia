import type { ClockTimerHandle, RuntimeClock } from "./clock";
import type { NextDueResult } from "./storage-workflow-types";

/**
 * How often an idle worker re-reads storage in case a notification was lost
 * (for example across a dropped connection). Nothing else polls.
 */
export const DEFAULT_FALLBACK_INTERVAL_MS = 10_000;

/**
 * Longest delay a timer accepts. A due time further off arms nothing: the
 * fallback re-reads storage long before then (and work parked until an
 * external event arrives has no real due time at all).
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Outcome returned by `EventMailbox.wait()`. */
export type MailboxWaitResult<TEvent> =
  | { readonly kind: "closed" }
  | { readonly kind: "events"; readonly events: readonly TEvent[] }
  | { readonly kind: "due" }
  | { readonly kind: "fallback" };

export interface MailboxWaitOptions {
  /** Wake when `clock` reaches this storage timestamp. */
  readonly until?: Date | null;
  /**
   * Wake after this many milliseconds on `clock` (relative delay).
   * If both `until` and `delayMs` are provided, the earlier one wins.
   */
  readonly delayMs?: number | null;
  /**
   * Wake after this many real-time milliseconds if idle and no event arrives.
   * Ignored under a virtual clock or when `<= 0`.
   */
  readonly fallbackMs?: number;
  /** Clock driving timers and virtual-time detection. */
  readonly clock: RuntimeClock;
  /** Let the Node process exit while waiting (defaults to `true`). */
  readonly unref?: boolean;
}

/**
 * Unbounded, non-blocking event mailbox consumed procedurally by a single
 * async loop.
 *
 * External callbacks (storage notifications, spawned-task completions,
 * advisory-lock loss, shutdown) only call `push()` or `close()` — they never
 * mutate the loop's state or invoke work directly.
 */
export interface EventMailbox<TEvent> {
  readonly closed: boolean;
  /** Enqueue an event and wake any pending `wait()` (no-op once closed). */
  push(event: TEvent): void;
  /** Synchronously take all currently buffered events without waiting. */
  drainNow(): TEvent[];
  /**
   * Wait until at least one event is buffered, the mailbox closes, `until`
   * or `delayMs` elapses on `clock`, or `fallbackMs` elapses.
   */
  wait(options: MailboxWaitOptions): Promise<MailboxWaitResult<TEvent>>;
  /** Close the mailbox, waking any pending `wait()` with `{ kind: "closed" }`. */
  close(): void;
}

/** Outcome returned by `WakeSignal.waitSince()`. */
export type WakeWaitResult =
  | "notified"
  | "due"
  | "fallback"
  | "aborted"
  | "closed";

export interface WakeWaitOptions extends MailboxWaitOptions {
  /** Abort the wait early and resolve `"aborted"`. */
  readonly signal?: AbortSignal;
}

/**
 * Versioned coalescing wakeup signal for "check storage, then wait for a
 * notification or timer" loops.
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
   * `until`/`delayMs` elapses on `clock`, or `fallbackMs` elapses.
   */
  waitSince(
    sinceVersion: number,
    options: WakeWaitOptions,
  ): Promise<WakeWaitResult>;
  /** Close the signal permanently, waking any waiters with `"closed"`. */
  close(): void;
}

function computeEffectiveDelayMs(options: MailboxWaitOptions): number | null {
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
      const fallbackMs = options.fallbackMs ?? 0;
      const unref = options.unref ?? true;
      const effectiveDelayMs = computeEffectiveDelayMs(options);

      return new Promise<WakeWaitResult>((resolve) => {
        let settled = false;
        let dueTimer: ClockTimerHandle | null = null;
        let fallbackTimer: ReturnType<typeof globalThis.setTimeout> | null =
          null;

        const finish = (result: WakeWaitResult) => {
          if (settled) return;
          settled = true;
          waiters.delete(onWake);
          signal?.removeEventListener("abort", onAbort);
          dueTimer?.cancel();
          dueTimer = null;
          if (fallbackTimer !== null) {
            globalThis.clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          resolve(result);
        };

        const onWake = (reason: "notified" | "closed") => finish(reason);
        const onAbort = () => finish("aborted");

        waiters.add(onWake);
        signal?.addEventListener("abort", onAbort, { once: true });

        if (
          effectiveDelayMs !== null &&
          effectiveDelayMs <= MAX_TIMER_DELAY_MS
        ) {
          dueTimer = clock.setTimeout(
            () => finish("due"),
            effectiveDelayMs,
          );
          if (unref) dueTimer.unref();
        }

        if (!clock.isVirtual && fallbackMs > 0) {
          fallbackTimer = globalThis.setTimeout(
            () => finish("fallback"),
            fallbackMs,
          );
          if (unref) fallbackTimer.unref();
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

/** Create a new single-consumer procedural `EventMailbox`. */
export function createEventMailbox<TEvent>(): EventMailbox<TEvent> {
  const buffer: TEvent[] = [];
  let isClosed = false;
  let wakeWaiter: ((reason: "event" | "closed") => void) | null = null;

  const takeAll = (): TEvent[] => buffer.splice(0, buffer.length);

  return {
    get closed(): boolean {
      return isClosed;
    },

    push(event: TEvent): void {
      if (isClosed) return;
      buffer.push(event);
      const wake = wakeWaiter;
      if (wake) {
        wakeWaiter = null;
        wake("event");
      }
    },

    drainNow(): TEvent[] {
      return takeAll();
    },

    wait(options: MailboxWaitOptions): Promise<MailboxWaitResult<TEvent>> {
      if (isClosed) {
        return Promise.resolve({ kind: "closed" });
      }
      if (buffer.length > 0) {
        return Promise.resolve({ kind: "events", events: takeAll() });
      }

      const { clock } = options;
      const fallbackMs = options.fallbackMs ?? 0;
      const unref = options.unref ?? true;
      const effectiveDelayMs = computeEffectiveDelayMs(options);

      return new Promise<MailboxWaitResult<TEvent>>((resolve) => {
        let settled = false;
        let dueTimer: ClockTimerHandle | null = null;
        let fallbackTimer: ReturnType<typeof globalThis.setTimeout> | null =
          null;

        const finish = (result: MailboxWaitResult<TEvent>) => {
          if (settled) return;
          settled = true;
          if (wakeWaiter === onWake) wakeWaiter = null;
          dueTimer?.cancel();
          dueTimer = null;
          if (fallbackTimer !== null) {
            globalThis.clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          resolve(result);
        };

        const onWake = (reason: "event" | "closed") => {
          if (reason === "closed" || isClosed) {
            finish({ kind: "closed" });
          } else {
            finish({ kind: "events", events: takeAll() });
          }
        };

        wakeWaiter = onWake;

        if (effectiveDelayMs !== null && effectiveDelayMs <= MAX_TIMER_DELAY_MS) {
          dueTimer = clock.setTimeout(
            () => finish({ kind: "due" }),
            effectiveDelayMs,
          );
          if (unref) dueTimer.unref();
        }

        if (!clock.isVirtual && fallbackMs > 0) {
          fallbackTimer = globalThis.setTimeout(
            () => finish({ kind: "fallback" }),
            fallbackMs,
          );
          if (unref) fallbackTimer.unref();
        }
      });
    },

    close(): void {
      if (isClosed) return;
      isClosed = true;
      buffer.length = 0;
      const wake = wakeWaiter;
      if (wake) {
        wakeWaiter = null;
        wake("closed");
      }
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
 * `nextDueAt` and entering `mailbox.wait()`.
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
