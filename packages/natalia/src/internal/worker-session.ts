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
 * is lost. Lost peer registrations are reaped on startup and immediately after
 * this session's own registration is lost; ongoing peer-crash detection is
 * owned by the storage driver.
 */
export class WorkerSession {
  private current: Promise<{
    readonly registration: WorkerRegistration;
    readonly worker: ActiveWorker;
  }> | null = null;
  private needsReap = true;
  private reaping: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly backend: StorageBackend<unknown>) {}

  /** The current registration, registering if there is none. */
  async acquire(): Promise<ActiveWorker> {
    if (this.closed) throw new Error("The worker session is closed");
    if (!this.current) {
      const pending = this.backend.registerWorker().then((registration) => {
        const lost = new AbortController();
        registration.onLost(() => {
          if (this.current === pending) this.current = null;
          // The lost registration holds work until it is reaped: reap on
          // the next pass.
          this.needsReap = true;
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
   * Remove the registrations of peers that are gone when startup or recovery
   * requires it. Failures leave reaping pending for the next pass.
   */
  async reapLostPeers(): Promise<void> {
    if (this.reaping) return this.reaping;
    if (!this.needsReap) return;
    this.needsReap = false;
    this.reaping = this.backend
      .reapLostWorkers()
      .then(
        () => undefined,
        () => {
          this.needsReap = true;
        },
      )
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
