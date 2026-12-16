import type { StorageBackend } from "../storage-backend";

// =============================================================================
// SHARED CHANNEL NOTIFICATION HUB
// =============================================================================

export class ChannelNotificationHub<TRaw> {
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Notifications received per watched instance, so none is missed. */
  private readonly counts = new Map<string, number>();
  private unlisten: (() => Promise<void>) | null = null;
  private subscribePromise: Promise<void> | null = null;

  constructor(
    private readonly backend: StorageBackend<TRaw>,
    private readonly rootDefinitionName: string,
  ) {}

  private ensureSubscribed(): Promise<void> {
    this.subscribePromise ??= this.backend
      .subscribeWorkflowChannel(this.rootDefinitionName, (targetId) => {
        // An empty payload means notifications may have been lost: wake all.
        const targets = targetId === "" ? [...this.counts.keys()] : [targetId];
        for (const id of targets) {
          const count = this.counts.get(id);
          if (count !== undefined) this.counts.set(id, count + 1);
        }
        const sets =
          targetId === ""
            ? [...this.listeners.values()]
            : [this.listeners.get(targetId)];
        for (const set of sets) {
          if (set) for (const fn of [...set]) fn();
        }
      })
      .then((unsub) => {
        this.unlisten = unsub;
      });
    return this.subscribePromise;
  }

  /**
   * Start counting the notifications for `instanceId`. A waiter reads
   * `seq` before it looks for a message, and waits only if no notification
   * arrived since: one landing in between is not lost.
   */
  async watch(instanceId: string): Promise<void> {
    await this.ensureSubscribed();
    if (!this.counts.has(instanceId)) this.counts.set(instanceId, 0);
  }

  seq(instanceId: string): number {
    return this.counts.get(instanceId) ?? 0;
  }

  /** Call `onNotify` on each notification for `instanceId`; once watched. */
  listen(instanceId: string, onNotify: () => void): () => void {
    let set = this.listeners.get(instanceId);
    if (!set) {
      set = new Set();
      this.listeners.set(instanceId, set);
    }
    set.add(onNotify);

    return () => {
      const current = this.listeners.get(instanceId);
      if (current) {
        current.delete(onNotify);
        if (current.size === 0) this.listeners.delete(instanceId);
      }
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.subscribePromise) {
      try {
        await this.subscribePromise;
      } catch {
        // Ignore subscribe errors on close.
      }
    }
    if (this.unlisten) {
      const fn = this.unlisten;
      this.unlisten = null;
      await fn();
    }
  }
}
