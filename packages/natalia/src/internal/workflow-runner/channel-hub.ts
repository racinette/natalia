import type { StorageBackend } from "../storage-backend";

// =============================================================================
// SHARED CHANNEL NOTIFICATION HUB
// =============================================================================

export class ChannelNotificationHub<TRaw> {
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Notifications received per watched instance, so none is missed. */
  private readonly counts = new Map<string, number>();
  private readonly subscriptions = new Map<
    string,
    Promise<() => Promise<void>>
  >();

  constructor(
    private readonly backend: StorageBackend<TRaw>,
    private readonly rootDefinitionName: string,
  ) {}

  /**
   * Start counting the notifications for `instanceId`. A waiter reads
   * `seq` before it looks for a message, and waits only if no notification
   * arrived since: one landing in between is not lost.
   */
  async watch(instanceId: string): Promise<void> {
    if (!this.counts.has(instanceId)) this.counts.set(instanceId, 0);
    let sub = this.subscriptions.get(instanceId);
    if (!sub) {
      sub = this.backend.subscribeWorkflowChannel(
        this.rootDefinitionName,
        instanceId,
        () => {
          const count = this.counts.get(instanceId);
          if (count !== undefined) this.counts.set(instanceId, count + 1);
          const set = this.listeners.get(instanceId);
          if (set) for (const fn of [...set]) fn();
        },
      );
      this.subscriptions.set(instanceId, sub);
    }
    await sub;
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
    const pending = [...this.subscriptions.values()];
    this.subscriptions.clear();
    await Promise.allSettled(
      pending.map(async (p) => {
        const unlisten = await p;
        await unlisten();
      }),
    );
  }
}
