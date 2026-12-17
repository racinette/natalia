import type { StorageBackend, WorkerRegistration } from "./storage-backend";

/** The registration work is claimed under, while it lasts. */
export interface ActiveWorker {
  readonly workerId: string;
  /** Aborted once the registration is lost: its claims are no longer held. */
  readonly lost: AbortSignal;
}

/**
 * The worker registration of one client or engine, shared by all of its
 * workers. It is taken on first use and taken again, under a new id, after it
 * is lost. Peers that are gone are reaped at most once per fallback interval,
 * and on the first pass after this session's own registration is lost.
 */
export class WorkerSession {
  private current: Promise<{
    readonly registration: WorkerRegistration;
    readonly worker: ActiveWorker;
  }> | null = null;
  private lastReapMs = Number.NEGATIVE_INFINITY;
  private reaping: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly backend: StorageBackend<unknown>,
    private readonly reapIntervalMs: number,
  ) {}

  /** The current registration, registering if there is none. */
  async acquire(): Promise<ActiveWorker> {
    if (this.closed) throw new Error("The worker session is closed");
    if (!this.current) {
      const pending = this.backend.registerWorker().then((registration) => {
        const lost = new AbortController();
        registration.onLost(() => {
          if (this.current === pending) this.current = null;
          // The lost registration holds work until it is reaped: reap on
          // the next pass instead of waiting out the interval.
          this.lastReapMs = Number.NEGATIVE_INFINITY;
          lost.abort();
        });
        return {
          registration,
          worker: { workerId: registration.workerId, lost: lost.signal },
        };
      });
      this.current = pending;
      pending.catch(() => {
        if (this.current === pending) this.current = null;
      });
    }
    return (await this.current).worker;
  }

  /**
   * Remove the registrations of peers that are gone, unless that was done
   * less than a reap interval ago. Failures are left for the next call.
   */
  async reapLostPeers(nowMonotonicMs: number): Promise<void> {
    if (this.reaping) return this.reaping;
    if (nowMonotonicMs - this.lastReapMs < this.reapIntervalMs) return;
    this.lastReapMs = nowMonotonicMs;
    this.reaping = this.backend
      .reapLostWorkers()
      .then(() => undefined, () => undefined)
      .finally(() => {
        this.reaping = null;
      });
    return this.reaping;
  }

  /** End the registration, freeing what is still held under it. */
  async release(): Promise<void> {
    this.closed = true;
    const current = this.current;
    this.current = null;
    if (!current) return;
    const { registration } = await current.catch(() => ({ registration: null }));
    await registration?.release();
  }
}

/**
 * Call `onLost` once if `worker`'s registration is lost, at once if it
 * already is. Returns a function that stops watching.
 */
export function whenLost(worker: ActiveWorker, onLost: () => void): () => void {
  if (worker.lost.aborted) {
    onLost();
    return () => undefined;
  }
  worker.lost.addEventListener("abort", onLost, { once: true });
  return () => worker.lost.removeEventListener("abort", onLost);
}
