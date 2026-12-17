import { SYSTEM_CLOCK, type ClockTimerHandle, type RuntimeClock } from "./clock";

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
  /** Wake when `clock` reaches this timestamp. */
  readonly until?: Date | null;
  /**
   * Wake after this many real-time milliseconds if idle and no event arrives.
   * Ignored under a virtual clock or when `<= 0`.
   */
  readonly fallbackMs?: number;
  /** Clock used to schedule `until` (defaults to `SYSTEM_CLOCK`). */
  readonly clock?: RuntimeClock;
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
   * arrives on `clock`, or `fallbackMs` elapses.
   */
  wait(options?: MailboxWaitOptions): Promise<MailboxWaitResult<TEvent>>;
  /** Close the mailbox, waking any pending `wait()` with `{ kind: "closed" }`. */
  close(): void;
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

    wait(options?: MailboxWaitOptions): Promise<MailboxWaitResult<TEvent>> {
      if (isClosed) {
        return Promise.resolve({ kind: "closed" });
      }
      if (buffer.length > 0) {
        return Promise.resolve({ kind: "events", events: takeAll() });
      }

      const clock = options?.clock ?? SYSTEM_CLOCK;
      const until = options?.until ?? null;
      const fallbackMs = options?.fallbackMs ?? 0;
      const unref = options?.unref ?? true;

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

        if (until !== null) {
          const delayMs = Math.max(0, until.getTime() - clock.now());
          if (delayMs <= MAX_TIMER_DELAY_MS) {
            dueTimer = clock.setTimeout(() => finish({ kind: "due" }), delayMs);
            if (unref) dueTimer.unref();
          }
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
