import type { ClockTimerHandle, RuntimeClock } from "./clock";

/**
 * How often a worker re-reads storage in case a notification never arrived
 * (a dropped connection lost it). Nothing else polls.
 */
export const DEFAULT_FALLBACK_INTERVAL_MS = 10_000;

/**
 * Longest delay a timer accepts. A due time further off arms nothing: the
 * fallback re-reads it long before then (and a workflow parked until an
 * event arrives has no real due time at all).
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Wake a worker when work it is waiting on becomes due, and now and then in
 * case storage failed to notify it.
 *
 * Work that becomes due by time alone (a sleep ending, a retry or a delayed
 * message coming due, a lease running out) is announced by no write, so the
 * worker arms one timer for the earliest such time storage reports. Every
 * change is announced by a notification; `fallbackIntervalMs` only bounds
 * how late work is when one is lost. Under a virtual clock storage notifies
 * at due times itself and nothing is lost, so only the timer runs.
 */
export function startDueTimer(params: {
  readonly clock: RuntimeClock;
  readonly fallbackIntervalMs: number;
  /** Look for work. */
  readonly onWake: () => void;
}): {
  /** Wake at `at`, replacing any earlier arming; `null` disarms. */
  arm(at: Date | null): void;
  stop(): void;
} {
  const { clock, fallbackIntervalMs, onWake } = params;
  let timer: ClockTimerHandle | null = null;
  let stopped = false;

  const fallback =
    clock.isVirtual || fallbackIntervalMs <= 0
      ? null
      : setInterval(() => {
          if (!stopped) onWake();
        }, fallbackIntervalMs);
  fallback?.unref();

  return {
    arm(at) {
      timer?.cancel();
      timer = null;
      if (stopped || at === null) return;
      const delayMs = Math.max(0, at.getTime() - clock.now());
      if (delayMs > MAX_TIMER_DELAY_MS) return;
      timer = clock.setTimeout(() => {
        timer = null;
        if (!stopped) onWake();
      }, delayMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      timer?.cancel();
      timer = null;
      if (fallback) clearInterval(fallback);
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
