export const MS_PER_SECOND = 1_000;
const DEFAULT_FLUSH_MICROTASK_ROUNDS = 16;

export interface ClockTimerHandle {
  cancel(): void;
  /** Let the process exit while this timer is pending (no-op for virtual timers). */
  unref(): void;
}

/**
 * Injectable time and timer interface owned by each `StorageBackend`.
 *
 * Local and in-process drivers (such as `MemoryDriver` and `PgliteDriver`) use
 * `SYSTEM_CLOCK` unless a `VirtualClock` is supplied for tests; remote drivers
 * (such as `PostgresDriver`) provide a clock synchronized with storage.
 */
export interface RuntimeClock {
  readonly isVirtual: boolean;
  /**
   * Ensure the clock is initialized and synchronized with storage before
   * reading `now()` or `date()`. Resolves immediately for local and virtual
   * clocks; remote backends fetch their initial clock offset on first call.
   */
  ready(): Promise<void>;
  /** Current storage-aligned wall-clock timestamp in epoch milliseconds. */
  now(): number;
  /** Current storage-aligned wall-clock timestamp as a `Date`. */
  date(): Date;
  /**
   * Monotonic millisecond counter for measuring local elapsed durations
   * (attempt timeouts, eviction timers, batch intervals, peer-reap throttling).
   * Never moves backwards on NTP steps or clock re-sync.
   */
  monotonicNow(): number;
  setTimeout(callback: () => void, delayMs: number): ClockTimerHandle;
}

export const SYSTEM_CLOCK: RuntimeClock = {
  isVirtual: false,
  ready(): Promise<void> {
    return Promise.resolve();
  },
  now(): number {
    return Date.now();
  },
  date(): Date {
    return new Date();
  },
  monotonicNow(): number {
    return performance.now();
  },
  setTimeout(callback: () => void, delayMs: number): ClockTimerHandle {
    const timer = globalThis.setTimeout(callback, Math.max(0, delayMs));
    return {
      cancel() {
        globalThis.clearTimeout(timer);
      },
      unref() {
        timer.unref();
      },
    };
  },
};

interface ScheduledVirtualTimer {
  readonly id: number;
  readonly fireAtMs: number;
  readonly callback: () => void;
  cancelled: boolean;
}

/**
 * Deterministic virtual clock for unit and in-memory integration testing.
 *
 * Time never advances on its own unless `advance()`, `advanceTo()`, or
 * `advanceToNextTimer()` is called (or driven automatically by a test harness
 * running in `"auto"` clock mode).
 */
export class VirtualClock implements RuntimeClock {
  readonly isVirtual = true;

  private currentMs: number;
  private nextTimerSeq = 1;
  private readonly timers: ScheduledVirtualTimer[] = [];

  constructor(initialTime: Date | number = new Date("2026-01-01T00:00:00.000Z")) {
    this.currentMs =
      initialTime instanceof Date ? initialTime.getTime() : initialTime;
  }

  ready(): Promise<void> {
    return Promise.resolve();
  }

  now(): number {
    return this.currentMs;
  }

  date(): Date {
    return new Date(this.currentMs);
  }

  monotonicNow(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, delayMs: number): ClockTimerHandle {
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
    const entry: ScheduledVirtualTimer = {
      id: this.nextTimerSeq++,
      fireAtMs: this.currentMs + safeDelay,
      callback,
      cancelled: false,
    };

    if (safeDelay === 0) {
      queueMicrotask(() => {
        if (!entry.cancelled) {
          entry.cancelled = true;
          entry.callback();
        }
      });
      return {
        cancel() {
          entry.cancelled = true;
        },
        unref() {},
      };
    }

    this.timers.push(entry);
    return {
      cancel() {
        entry.cancelled = true;
      },
      unref() {},
    };
  }

  private pruneCancelled(): void {
    for (let i = this.timers.length - 1; i >= 0; i--) {
      if (this.timers[i]!.cancelled) {
        this.timers.splice(i, 1);
      }
    }
  }

  /** Number of active (non-cancelled) timers currently scheduled. */
  pendingTimerCount(): number {
    this.pruneCancelled();
    return this.timers.length;
  }

  /** Whether a timer is scheduled to fire at exactly `at`. */
  hasTimerAt(at: Date | number): boolean {
    const atMs = at instanceof Date ? at.getTime() : at;
    return this.timers.some((t) => !t.cancelled && t.fireAtMs === atMs);
  }

  /** Timestamp of the earliest scheduled timer, or `null` if none are pending. */
  nextTimerAt(): Date | null {
    const ms = this.nextTimerAtMs();
    return ms === null ? null : new Date(ms);
  }

  /** Millisecond timestamp of the earliest scheduled timer, or `null`. */
  nextTimerAtMs(): number | null {
    this.pruneCancelled();
    if (this.timers.length === 0) return null;
    let min = Number.POSITIVE_INFINITY;
    for (const t of this.timers) {
      if (!t.cancelled && t.fireAtMs < min) {
        min = t.fireAtMs;
      }
    }
    return min === Number.POSITIVE_INFINITY ? null : min;
  }

  /** Drain pending microtasks so async continuations reach their next park/settle point. */
  async flushMicrotasks(rounds = DEFAULT_FLUSH_MICROTASK_ROUNDS): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  /**
   * Advance virtual time by `seconds`, firing all scheduled timers due on or
   * before the new timestamp in exact chronological order.
   */
  async advance(seconds: number): Promise<void> {
    if (seconds < 0) {
      throw new RangeError(`VirtualClock.advance(seconds) requires non-negative seconds, got ${seconds}`);
    }
    await this.advanceTo(this.currentMs + seconds * MS_PER_SECOND);
  }

  /**
   * Advance virtual time to an exact future timestamp (`Date` or epoch ms),
   * firing every timer along the way in chronological order.
   */
  async advanceTo(target: Date | number): Promise<void> {
    const targetMs = target instanceof Date ? target.getTime() : target;
    if (targetMs < this.currentMs) {
      throw new RangeError(
        `VirtualClock.advanceTo(${new Date(targetMs).toISOString()}) cannot move backwards from ${new Date(this.currentMs).toISOString()}`,
      );
    }

    await this.flushMicrotasks();

    for (;;) {
      this.pruneCancelled();
      let earliest: ScheduledVirtualTimer | null = null;
      for (const t of this.timers) {
        if (t.cancelled || t.fireAtMs > targetMs) continue;
        if (
          !earliest ||
          t.fireAtMs < earliest.fireAtMs ||
          (t.fireAtMs === earliest.fireAtMs && t.id < earliest.id)
        ) {
          earliest = t;
        }
      }

      if (!earliest) {
        this.currentMs = targetMs;
        await this.flushMicrotasks();
        // Re-check if flushing microtasks scheduled a timer <= targetMs
        const nextMs = this.nextTimerAtMs();
        if (nextMs !== null && nextMs <= targetMs) {
          continue;
        }
        return;
      }

      if (earliest.fireAtMs > this.currentMs) {
        this.currentMs = earliest.fireAtMs;
      }

      // Fire all timers scheduled at `earliest.fireAtMs` in FIFO registration order
      const due = this.timers
        .filter((t) => !t.cancelled && t.fireAtMs <= this.currentMs)
        .sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id);

      for (const t of due) {
        if (t.cancelled) continue;
        t.cancelled = true;
        t.callback();
      }
      this.pruneCancelled();
      await this.flushMicrotasks();
    }
  }

  /**
   * Jump directly to the nearest scheduled timer and fire it (plus any others
   * at the same timestamp). Returns `true` if a timer fired, `false` if none
   * were scheduled.
   */
  async advanceToNextTimer(): Promise<boolean> {
    await this.flushMicrotasks();
    const nextMs = this.nextTimerAtMs();
    if (nextMs === null) {
      return false;
    }
    await this.advanceTo(nextMs);
    return true;
  }
}
