import type { EngineWakeupEvent, TopicEvent } from "natalia/driver";
import type { BackendContext } from "./context";
import { run } from "./kysely";
import { nataliaDb } from "./schema";

const ABORT_PREFIX = "abort:";
const SIGTERM_PREFIX = "sigterm:";
const INBOX_PREFIX = "inbox:";
const DELETED_PREFIX = "deleted:";
const SKIPPED_PREFIX = "skipped:";

export type DecodedTopicNotify =
  | { readonly kind: "wake" }
  | {
      readonly kind: "inbox" | "skipped" | "deleted";
      readonly consumerName: string;
    };

/** Decode a non-empty PostgreSQL engine-channel `NOTIFY` payload. */
export function decodeEngineWakeup(payload: string): EngineWakeupEvent {
  if (payload.startsWith(ABORT_PREFIX)) {
    const workflowId = payload.slice(payload.lastIndexOf(":") + 1);
    if (workflowId) return { kind: "abort", workflowId };
  } else if (payload.startsWith(SIGTERM_PREFIX)) {
    const workflowId = payload.slice(payload.lastIndexOf(":") + 1);
    if (workflowId) return { kind: "sigterm", workflowId };
  } else if (payload.startsWith(INBOX_PREFIX)) {
    const workflowId = payload.slice(payload.lastIndexOf(":") + 1);
    if (workflowId) return { kind: "inbox", workflowId };
  }
  return { kind: "wake" };
}

/** Decode a non-empty PostgreSQL topic-channel `NOTIFY` payload. */
export function decodeTopicNotify(payload: string): DecodedTopicNotify {
  if (payload.startsWith(DELETED_PREFIX)) {
    const consumerName = payload.slice(DELETED_PREFIX.length);
    if (consumerName) return { kind: "deleted", consumerName };
  } else if (payload.startsWith(INBOX_PREFIX)) {
    const consumerName = payload.slice(INBOX_PREFIX.length);
    if (consumerName) return { kind: "inbox", consumerName };
  } else if (payload.startsWith(SKIPPED_PREFIX)) {
    const consumerName = payload.slice(SKIPPED_PREFIX.length);
    if (consumerName) return { kind: "skipped", consumerName };
  }
  return { kind: "wake" };
}

/** Coalesce async synthesis passes so rapid reconnect/reconcile signals never pile up. */
function createCoalescedRunner(fn: () => Promise<void>): () => void {
  let running = false;
  let rerun = false;
  const trigger = () => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    void (async () => {
      try {
        do {
          rerun = false;
          await fn();
        } while (rerun);
      } finally {
        running = false;
      }
    })();
  };
  return trigger;
}

interface TargetChannelEntry {
  readonly targets: Map<string, Set<() => void>>;
  readonly wildcards: Set<() => void>;
  readonly listenPromise: Promise<() => Promise<void>>;
}

interface TopicConsumerSub {
  readonly callback: (event: TopicEvent) => void;
  seenExisting: boolean;
  lastStatus: string | null;
}

interface TopicChannelEntry {
  readonly consumers: Map<string, Set<TopicConsumerSub>>;
  readonly listenPromise: Promise<() => Promise<void>>;
  readonly reconcile: () => void;
}

export interface PostgresEventHub {
  subscribeEngineWakeup(
    callback: (event: EngineWakeupEvent) => void,
  ): Promise<() => Promise<void>>;
  subscribeTarget(
    channel: string,
    targetId: string | undefined,
    callback: () => void,
  ): Promise<() => Promise<void>>;
  subscribeRequestAbort(
    requestName: string,
    target: "request" | "comp",
    callback: (targetId: string) => void,
  ): Promise<() => Promise<void>>;
  subscribeTopicNotify(
    topicName: string,
    consumerName: string,
    callback: (event: TopicEvent) => void,
  ): Promise<() => Promise<void>>;
  notifyTopicLocalWake(topicName: string): void;
  hasTopicSubscribers(topicName: string): boolean;
}

/**
 * Per-driver event router and state synthesizer over `SqlTransport.listen`.
 *
 * Keeps one PostgreSQL `LISTEN` per channel, routes entity/consumer payloads
 * directly to matching subscribers, and handles transport reconnect/reconcile
 * signals internally by synthesizing real domain events from live inbox and
 * consumer tables.
 */
export function createPostgresEventHub<TRaw>(
  ctx: BackendContext<TRaw>,
): PostgresEventHub {
  const targetChannels = new Map<string, TargetChannelEntry>();
  const topicChannels = new Map<string, TopicChannelEntry>();
  const engineCallbacks = new Set<(event: EngineWakeupEvent) => void>();
  let engineListenPromise: Promise<() => Promise<void>> | null = null;
  let closed = false;

  ctx.onCloseCallbacks.add(() => {
    closed = true;
    targetChannels.clear();
    topicChannels.clear();
    engineCallbacks.clear();
    engineListenPromise = null;
  });

  const synthesizeEngineInbox = createCoalescedRunner(async () => {
    if (closed || engineCallbacks.size === 0) return;
    try {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.transport,
        db.selectFrom("workflow_inbox").select("workflow_id").distinct(),
      );
      if (closed || engineCallbacks.size === 0) return;
      for (const row of res.rows) {
        for (const cb of [...engineCallbacks]) {
          cb({ kind: "inbox", workflowId: row.workflow_id });
        }
      }
    } catch {
      // Schema may not be provisioned yet or transport may still be recovering.
    }
  });

  const getOrCreateTargetChannel = (channel: string): TargetChannelEntry => {
    const existing = targetChannels.get(channel);
    if (existing) return existing;

    const targets = new Map<string, Set<() => void>>();
    const wildcards = new Set<() => void>();
    const listenPromise = ctx.transport.listen(channel, (payload) => {
      if (payload === "") {
        for (const set of [...targets.values()]) {
          for (const cb of [...set]) cb();
        }
        for (const cb of [...wildcards]) cb();
        return;
      }
      const matched = targets.get(payload);
      if (matched) {
        for (const cb of [...matched]) cb();
      }
      for (const cb of [...wildcards]) cb();
    });
    const entry: TargetChannelEntry = { targets, wildcards, listenPromise };
    targetChannels.set(channel, entry);
    listenPromise.catch(() => {
      if (targetChannels.get(channel) === entry) {
        targetChannels.delete(channel);
      }
    });
    return entry;
  };

  const getOrCreateTopicChannel = (topicName: string): TopicChannelEntry => {
    const existing = topicChannels.get(topicName);
    if (existing) return existing;

    const consumers = new Map<string, Set<TopicConsumerSub>>();
    const reconcile = createCoalescedRunner(async () => {
      if (closed || consumers.size === 0) return;
      const names = [...consumers.keys()];
      try {
        const db = nataliaDb(ctx);
        const [inboxRes, existingRes] = await Promise.all([
          run(
            ctx.transport,
            db
              .selectFrom("topic_inbox")
              .select("consumer_name")
              .distinct()
              .where("topic_name", "=", topicName)
              .where("consumer_name", "in", names),
          ),
          run(
            ctx.transport,
            db
              .selectFrom("topic_consumers")
              .select(["name", "status"])
              .where("topic_name", "=", topicName)
              .where("name", "in", names),
          ),
        ]);
        if (closed || consumers.size === 0) return;

        const statusByName = new Map<string, string>();
        for (const row of existingRes.rows) {
          statusByName.set(row.name, row.status);
        }
        const inboxNames = new Set(inboxRes.rows.map((r) => r.consumer_name));

        for (const name of names) {
          const subs = consumers.get(name);
          if (!subs || subs.size === 0) continue;
          const currentStatus = statusByName.get(name);
          if (currentStatus === undefined) {
            for (const sub of [...subs]) {
              if (sub.seenExisting) {
                sub.callback({ kind: "deleted" });
              }
            }
            continue;
          }
          for (const sub of [...subs]) {
            const prevStatus = sub.lastStatus;
            sub.seenExisting = true;
            sub.lastStatus = currentStatus;
            if (
              (prevStatus === "halted" || prevStatus === "offset_expired") &&
              currentStatus === "active"
            ) {
              sub.callback({ kind: "skipped" });
            }
          }
          if (inboxNames.has(name)) {
            for (const sub of [...subs]) {
              sub.callback({ kind: "inbox" });
            }
          }
        }
      } catch {
        // Schema may not be provisioned yet or transport may still be recovering.
      }
    });

    const listenPromise = ctx.transport.listen(
      ctx.channels.topic(topicName),
      (payload) => {
        if (payload === "") {
          for (const subs of [...consumers.values()]) {
            for (const sub of [...subs]) sub.callback({ kind: "wake" });
          }
          reconcile();
          return;
        }
        const decoded = decodeTopicNotify(payload);
        if (decoded.kind === "wake") {
          for (const subs of [...consumers.values()]) {
            for (const sub of [...subs]) sub.callback({ kind: "wake" });
          }
          return;
        }
        const matched = consumers.get(decoded.consumerName);
        if (!matched) return;
        for (const sub of [...matched]) {
          sub.callback({ kind: decoded.kind });
        }
      },
    );

    const entry: TopicChannelEntry = { consumers, listenPromise, reconcile };
    topicChannels.set(topicName, entry);
    listenPromise.catch(() => {
      if (topicChannels.get(topicName) === entry) {
        topicChannels.delete(topicName);
      }
    });
    return entry;
  };

  return {
    async subscribeEngineWakeup(callback) {
      engineCallbacks.add(callback);
      if (!engineListenPromise) {
        const listenP = ctx.transport.listen(ctx.channels.engine, (payload) => {
          if (payload === "") {
            for (const cb of [...engineCallbacks]) cb({ kind: "wake" });
            synthesizeEngineInbox();
            return;
          }
          const event = decodeEngineWakeup(payload);
          for (const cb of [...engineCallbacks]) cb(event);
        });
        engineListenPromise = listenP;
        listenP.catch(() => {
          if (engineListenPromise === listenP) engineListenPromise = null;
        });
      }
      const currentListen = engineListenPromise;
      try {
        await currentListen;
      } catch (err) {
        engineCallbacks.delete(callback);
        throw err;
      }
      return async () => {
        engineCallbacks.delete(callback);
        if (engineCallbacks.size === 0 && engineListenPromise === currentListen) {
          engineListenPromise = null;
          const unlisten = await currentListen.catch(() => null);
          if (unlisten) await unlisten();
        }
      };
    },

    async subscribeTarget(channel, targetId, callback) {
      const entry = getOrCreateTargetChannel(channel);
      if (targetId === undefined) {
        entry.wildcards.add(callback);
      } else {
        let set = entry.targets.get(targetId);
        if (!set) {
          set = new Set();
          entry.targets.set(targetId, set);
        }
        set.add(callback);
      }

      const removeLocal = () => {
        if (targetId === undefined) {
          entry.wildcards.delete(callback);
        } else {
          const set = entry.targets.get(targetId);
          if (set) {
            set.delete(callback);
            if (set.size === 0) entry.targets.delete(targetId);
          }
        }
      };

      try {
        await entry.listenPromise;
      } catch (err) {
        removeLocal();
        throw err;
      }

      return async () => {
        removeLocal();
        if (
          entry.targets.size === 0 &&
          entry.wildcards.size === 0 &&
          targetChannels.get(channel) === entry
        ) {
          targetChannels.delete(channel);
          const unlisten = await entry.listenPromise.catch(() => null);
          if (unlisten) await unlisten();
        }
      };
    },

    async subscribeRequestAbort(requestName, target, callback) {
      let active = true;
      const channel = ctx.channels.request(
        target === "request" ? "ntra" : "ntrca",
        requestName,
      );
      const reconcile = createCoalescedRunner(async () => {
        if (closed || !active) return;
        try {
          const db = nataliaDb(ctx);
          const reqKind = target === "request" ? "request" : "compensation";
          const res = await run(
            ctx.transport,
            db
              .selectFrom("request_inbox as i")
              .innerJoin("requests_live as r", "r.id", "i.request_id")
              .select("i.request_id")
              .distinct()
              .where("r.definition_name", "=", requestName)
              .where("r.kind", "=", reqKind),
          );
          if (closed || !active) return;
          for (const row of res.rows) {
            callback(row.request_id);
          }
        } catch {
          // Schema may not be provisioned yet or transport may still be recovering.
        }
      });

      const unlisten = await ctx.transport.listen(channel, (payload) => {
        if (!active) return;
        if (payload === "") {
          reconcile();
          return;
        }
        callback(payload);
      });

      return async () => {
        active = false;
        await unlisten();
      };
    },

    async subscribeTopicNotify(topicName, consumerName, callback) {
      const entry = getOrCreateTopicChannel(topicName);
      const sub: TopicConsumerSub = {
        callback,
        seenExisting: false,
        lastStatus: null,
      };
      let set = entry.consumers.get(consumerName);
      if (!set) {
        set = new Set();
        entry.consumers.set(consumerName, set);
      }
      set.add(sub);

      const removeLocal = () => {
        const current = entry.consumers.get(consumerName);
        if (current) {
          current.delete(sub);
          if (current.size === 0) entry.consumers.delete(consumerName);
        }
      };

      try {
        await entry.listenPromise;
      } catch (err) {
        removeLocal();
        throw err;
      }

      return async () => {
        removeLocal();
        if (
          entry.consumers.size === 0 &&
          topicChannels.get(topicName) === entry
        ) {
          topicChannels.delete(topicName);
          const unlisten = await entry.listenPromise.catch(() => null);
          if (unlisten) await unlisten();
        }
      };
    },

    notifyTopicLocalWake(topicName) {
      const entry = topicChannels.get(topicName);
      if (!entry) return;
      for (const subs of [...entry.consumers.values()]) {
        for (const sub of [...subs]) sub.callback({ kind: "wake" });
      }
    },

    hasTopicSubscribers(topicName) {
      const entry = topicChannels.get(topicName);
      return entry !== undefined && entry.consumers.size > 0;
    },
  };
}
