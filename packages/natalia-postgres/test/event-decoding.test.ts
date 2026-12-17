import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SYSTEM_CLOCK } from "natalia/driver";
import type { EngineWakeupEvent, TopicEvent } from "natalia/driver";
import { createBackendContext } from "../src/context";
import {
  createPostgresEventHub,
  decodeEngineWakeup,
  decodeTopicNotify,
} from "../src/event-hub";
import type { SqlTransport } from "../src/sql-transport";

describe("PostgreSQL NOTIFY boundary event decoding & hub synthesis", () => {
  it("decodes engine wakeup payloads into typed EngineWakeupEvent values", () => {
    assert.deepEqual(decodeEngineWakeup("abort:orders:wf-123"), {
      kind: "abort",
      workflowId: "wf-123",
    });
    assert.deepEqual(decodeEngineWakeup("sigterm:orders:wf-456"), {
      kind: "sigterm",
      workflowId: "wf-456",
    });
    assert.deepEqual(decodeEngineWakeup("inbox:orders:wf-789"), {
      kind: "inbox",
      workflowId: "wf-789",
    });
    assert.deepEqual(decodeEngineWakeup("wake:orders:wf-1"), { kind: "wake" });
    assert.deepEqual(decodeEngineWakeup("start:orders:wf-1"), { kind: "wake" });
    assert.deepEqual(decodeEngineWakeup("abort:"), { kind: "wake" });
    assert.deepEqual(decodeEngineWakeup("sigterm:"), { kind: "wake" });
    assert.deepEqual(decodeEngineWakeup("inbox:"), { kind: "wake" });
  });

  it("decodes topic payloads while preserving colons in consumer names", () => {
    assert.deepEqual(decodeTopicNotify("published"), { kind: "wake" });
    assert.deepEqual(decodeTopicNotify("released"), { kind: "wake" });
    assert.deepEqual(decodeTopicNotify("inbox:billing:consumer-a"), {
      kind: "inbox",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicNotify("skipped:billing:consumer-a"), {
      kind: "skipped",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicNotify("deleted:billing:consumer-a"), {
      kind: "deleted",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicNotify("deleted:"), { kind: "wake" });
    assert.deepEqual(decodeTopicNotify("inbox:"), { kind: "wake" });
    assert.deepEqual(decodeTopicNotify("skipped:"), { kind: "wake" });
  });

  it("multiplexes target subscriptions onto one LISTEN channel and routes strictly by target id", async () => {
    const channelCallbacks = new Map<string, Set<(payload: string) => void>>();
    let listenCalls = 0;
    let unlistenCalls = 0;

    const fakeTransport: SqlTransport<unknown> = {
      query: async () => ({ rows: [], rowCount: 0 }),
      execMulti: async () => undefined,
      transaction: async (fn) => fn(undefined, fakeTransport),
      session: async (fn) => fn(undefined, fakeTransport),
      reader: {
        query: async () => ({ rows: [], rowCount: 0 }),
        execMulti: async () => undefined,
      },
      executorFromRaw: () => fakeTransport,
      acquireAdvisoryLock: async () => async () => undefined,
      close: async () => undefined,
      async listen(channel, cb) {
        listenCalls += 1;
        let set = channelCallbacks.get(channel);
        if (!set) {
          set = new Set();
          channelCallbacks.set(channel, set);
        }
        set.add(cb);
        return async () => {
          unlistenCalls += 1;
          set.delete(cb);
        };
      },
    };

    const { ctx } = createBackendContext(fakeTransport, SYSTEM_CLOCK, "evt_mux");
    const hub = createPostgresEventHub(ctx);

    let hitsA = 0;
    let hitsB = 0;
    let hitsAny = 0;
    const ch = ctx.channels.workflowSettlement("orders");

    const unsubA1 = await hub.subscribeTarget(ch, "key-a", () => {
      hitsA += 1;
    });
    const unsubA2 = await hub.subscribeTarget(ch, "key-a", () => {
      hitsA += 1;
    });
    const unsubB = await hub.subscribeTarget(ch, "key-b", () => {
      hitsB += 1;
    });
    const unsubAny = await hub.subscribeTarget(ch, undefined, () => {
      hitsAny += 1;
    });

    // One LISTEN for `workers` + one shared LISTEN for `ch` despite 4 subscribers.
    assert.equal(listenCalls, 2);

    const emit = (payload: string) => {
      for (const cb of [...(channelCallbacks.get(ch) ?? [])]) cb(payload);
    };

    emit("key-a");
    assert.deepEqual([hitsA, hitsB, hitsAny], [2, 0, 1]);

    // Unsubscribing one of two subscribers on "key-a" keeps the other receiving.
    await unsubA1();
    emit("key-a");
    assert.deepEqual([hitsA, hitsB, hitsAny], [3, 0, 2]);

    emit("key-b");
    assert.deepEqual([hitsA, hitsB, hitsAny], [3, 1, 3]);

    // Transport reconnect ("") wakes all target subscribers without exposing resync.
    emit("");
    assert.deepEqual([hitsA, hitsB, hitsAny], [4, 2, 4]);

    await unsubA2();
    await unsubB();
    assert.equal(unlistenCalls, 0);
    await unsubAny();
    assert.equal(unlistenCalls, 1);
  });

  it("synthesizes real inbox, abort, and topic domain events on transport reconnect", async () => {
    const channelCallbacks = new Map<string, Set<(payload: string) => void>>();
    let topicConsumerExists = true;

    const fakeQuery = async (sqlText: string) => {
      if (sqlText.includes("_inbox") && sqlText.includes("workflow_id")) {
        return { rows: [{ workflow_id: "wf-missed-1" }], rowCount: 1 };
      }
      if (sqlText.includes("_inbox") && sqlText.includes("target_id")) {
        return { rows: [{ target_id: "req-missed-1" }], rowCount: 1 };
      }
      if (sqlText.includes("_inbox") && sqlText.includes("consumer_name")) {
        return { rows: [{ consumer_name: "c1" }], rowCount: 1 };
      }
      if (sqlText.includes("_consumers")) {
        return {
          rows: topicConsumerExists
            ? [{ name: "c1", status: "active" }]
            : [],
          rowCount: topicConsumerExists ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 0 };
    };

    const fakeTransport: SqlTransport<unknown> = {
      query: fakeQuery as unknown as SqlTransport<unknown>["query"],
      execMulti: async () => undefined,
      transaction: async (fn) => fn(undefined, fakeTransport),
      session: async (fn) => fn(undefined, fakeTransport),
      reader: {
        query: async () => ({ rows: [], rowCount: 0 }),
        execMulti: async () => undefined,
      },
      executorFromRaw: () => fakeTransport,
      acquireAdvisoryLock: async () => async () => undefined,
      close: async () => undefined,
      async listen(channel, cb) {
        let set = channelCallbacks.get(channel);
        if (!set) {
          set = new Set();
          channelCallbacks.set(channel, set);
        }
        set.add(cb);
        return async () => {
          set.delete(cb);
        };
      },
    };

    const { ctx } = createBackendContext(fakeTransport, SYSTEM_CLOCK, "evt_syn");
    ctx.workflowNames.add("orders");
    const hub = createPostgresEventHub(ctx);

    const engineEvents: EngineWakeupEvent[] = [];
    const abortIds: string[] = [];
    const topicEvents: TopicEvent[] = [];

    const unsubEngine = await hub.subscribeEngineWakeup((ev) =>
      engineEvents.push(ev),
    );
    const unsubAbort = await hub.subscribeRequestAbort("charge", "request", (id) =>
      abortIds.push(id),
    );
    const unsubTopic = await hub.subscribeTopicNotify("events", "c1", (ev) =>
      topicEvents.push(ev),
    );

    const emitAll = (payload: string) => {
      for (const ch of [
        ctx.channels.engine,
        ctx.channels.request("ntra", "charge"),
        ctx.channels.topic("events"),
      ]) {
        for (const cb of [...(channelCallbacks.get(ch) ?? [])]) cb(payload);
      }
    };

    emitAll("");
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(engineEvents, [
      { kind: "wake" },
      { kind: "inbox", workflowId: "wf-missed-1" },
    ]);
    assert.deepEqual(abortIds, ["req-missed-1"]);
    assert.deepEqual(topicEvents, [{ kind: "wake" }, { kind: "inbox" }]);

    // Once the consumer has been observed existing, its disappearance synthesizes `deleted`.
    topicEvents.length = 0;
    topicConsumerExists = false;
    for (const cb of [...(channelCallbacks.get(ctx.channels.topic("events")) ?? [])]) {
      cb("");
    }
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(topicEvents, [{ kind: "wake" }, { kind: "deleted" }]);

    await unsubEngine();
    await unsubAbort();
    await unsubTopic();
  });

  it("handles topic status transitions (halted/offset_expired -> active), seenExisting guard, local wakes, coalescing, listen failure, and close", async () => {
    const channelCallbacks = new Map<string, Set<(payload: string) => void>>();
    let listenCalls = 0;
    let unlistenCalls = 0;
    let failNextListen = false;
    let consumerStatus: string | null = null;
    let hasInbox = false;
    let queryDelayMs = 0;
    let engineQueryCount = 0;

    const fakeQuery = async (sqlText: string) => {
      if (queryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, queryDelayMs));
      }
      if (sqlText.includes("_inbox") && sqlText.includes("workflow_id")) {
        engineQueryCount += 1;
        return { rows: [{ workflow_id: "wf-coalesced" }], rowCount: 1 };
      }
      if (sqlText.includes("_inbox") && sqlText.includes("consumer_name")) {
        return {
          rows: hasInbox ? [{ consumer_name: "c1" }] : [],
          rowCount: hasInbox ? 1 : 0,
        };
      }
      if (sqlText.includes("_consumers")) {
        return {
          rows: consumerStatus ? [{ name: "c1", status: consumerStatus }] : [],
          rowCount: consumerStatus ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 0 };
    };

    const fakeTransport: SqlTransport<unknown> = {
      query: fakeQuery as unknown as SqlTransport<unknown>["query"],
      execMulti: async () => undefined,
      transaction: async (fn) => fn(undefined, fakeTransport),
      session: async (fn) => fn(undefined, fakeTransport),
      reader: {
        query: async () => ({ rows: [], rowCount: 0 }),
        execMulti: async () => undefined,
      },
      executorFromRaw: () => fakeTransport,
      acquireAdvisoryLock: async () => async () => undefined,
      close: async () => undefined,
      async listen(channel, cb) {
        listenCalls += 1;
        if (failNextListen) {
          failNextListen = false;
          throw new Error("listen failed");
        }
        let set = channelCallbacks.get(channel);
        if (!set) {
          set = new Set();
          channelCallbacks.set(channel, set);
        }
        set.add(cb);
        return async () => {
          unlistenCalls += 1;
          set.delete(cb);
        };
      },
    };

    const { ctx } = createBackendContext(fakeTransport, SYSTEM_CLOCK, "evt_edge");
    ctx.workflowNames.add("orders");
    const hub = createPostgresEventHub(ctx);

    // 1. Listen failure cleans up state so subsequent subscribe succeeds.
    failNextListen = true;
    await assert.rejects(
      () => hub.subscribeTopicNotify("events", "c1", () => undefined),
      /listen failed/,
    );
    assert.equal(hub.hasTopicSubscribers("events"), false);

    // 2. Shared topic LISTEN across two subscribers for the same consumer & local wake.
    const c1EventsA: TopicEvent[] = [];
    const c1EventsB: TopicEvent[] = [];
    const c2Events: TopicEvent[] = [];
    const unsub1A = await hub.subscribeTopicNotify("events", "c1", (e) => c1EventsA.push(e));
    const unsub1B = await hub.subscribeTopicNotify("events", "c1", (e) => c1EventsB.push(e));
    const unsub2 = await hub.subscribeTopicNotify("events", "c2", (e) => c2Events.push(e));
    assert.equal(hub.hasTopicSubscribers("events"), true);
    assert.equal(hub.hasTopicSubscribers("missing"), false);

    // Local wake hits every subscriber on the topic without hitting non-existent topics.
    hub.notifyTopicLocalWake("missing");
    hub.notifyTopicLocalWake("events");
    assert.deepEqual(c1EventsA, [{ kind: "wake" }]);
    assert.deepEqual(c1EventsB, [{ kind: "wake" }]);
    assert.deepEqual(c2Events, [{ kind: "wake" }]);

    // Direct NOTIFY routing: wake reaches all; consumer-specific only matches that consumer.
    const emitTopic = (payload: string) => {
      for (const cb of [...(channelCallbacks.get(ctx.channels.topic("events")) ?? [])]) {
        cb(payload);
      }
    };
    c1EventsA.length = 0;
    c1EventsB.length = 0;
    c2Events.length = 0;
    emitTopic("published");
    assert.deepEqual(c1EventsA, [{ kind: "wake" }]);
    assert.deepEqual(c2Events, [{ kind: "wake" }]);
    emitTopic("inbox:c1");
    assert.deepEqual(c1EventsA, [{ kind: "wake" }, { kind: "inbox" }]);
    assert.deepEqual(c1EventsB, [{ kind: "wake" }, { kind: "inbox" }]);
    assert.deepEqual(c2Events, [{ kind: "wake" }]);
    emitTopic("inbox:unknown-consumer");
    assert.equal(c1EventsA.length, 2);

    // 3. Before consumer exists in DB, reconnect MUST NOT emit false `deleted` (`seenExisting` guard).
    c1EventsA.length = 0;
    emitTopic("");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c1EventsA, [{ kind: "wake" }]);

    // 4. Observe halted -> active transition: synthesizes `skipped`.
    consumerStatus = "halted";
    emitTopic("");
    await new Promise((r) => setTimeout(r, 10));
    c1EventsA.length = 0;
    consumerStatus = "active";
    emitTopic("");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c1EventsA, [{ kind: "wake" }, { kind: "skipped" }]);

    // 5. Observe offset_expired -> active transition: synthesizes `skipped`.
    consumerStatus = "offset_expired";
    emitTopic("");
    await new Promise((r) => setTimeout(r, 10));
    c1EventsA.length = 0;
    consumerStatus = "active";
    hasInbox = true;
    emitTopic("");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(c1EventsA, [{ kind: "wake" }, { kind: "skipped" }, { kind: "inbox" }]);

    // 6. Unsubscribe only tears down topic LISTEN when the LAST subscriber leaves.
    const unlistenBefore = unlistenCalls;
    await unsub1A();
    assert.equal(unlistenCalls, unlistenBefore);
    await unsub1B();
    assert.equal(unlistenCalls, unlistenBefore);
    await unsub2();
    assert.equal(unlistenCalls, unlistenBefore + 1);
    assert.equal(hub.hasTopicSubscribers("events"), false);

    // 7. Coalescing runner collapses rapid reconnect bursts into at most 2 sequential passes.
    const engEventsA: EngineWakeupEvent[] = [];
    const engEventsB: EngineWakeupEvent[] = [];
    const listenBeforeEng = listenCalls;
    const unsubEngA = await hub.subscribeEngineWakeup((e) => engEventsA.push(e));
    const unsubEngB = await hub.subscribeEngineWakeup((e) => engEventsB.push(e));
    assert.equal(listenCalls, listenBeforeEng + 1);
    queryDelayMs = 15;
    engineQueryCount = 0;
    const emitEngine = (payload: string) => {
      for (const cb of [...(channelCallbacks.get(ctx.channels.engine) ?? [])]) {
        cb(payload);
      }
    };
    // Live decoded engine payload reaches both engine subscribers without running synthesis query.
    emitEngine("abort:orders:wf-live-1");
    assert.deepEqual(engEventsA, [{ kind: "abort", workflowId: "wf-live-1" }]);
    assert.deepEqual(engEventsB, [{ kind: "abort", workflowId: "wf-live-1" }]);
    assert.equal(engineQueryCount, 0);
    // Trigger 5 bursts while first query is in flight -> coalesces into 2 passes (initial + 1 rerun).
    emitEngine("");
    emitEngine("");
    emitEngine("");
    emitEngine("");
    emitEngine("");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(engineQueryCount, 2);

    // Shared engine LISTEN only unlistens when last engine subscriber unsubscribes.
    const engUnlistenBefore = unlistenCalls;
    await unsubEngA();
    assert.equal(unlistenCalls, engUnlistenBefore);
    await unsubEngB();
    assert.equal(unlistenCalls, engUnlistenBefore + 1);

    // 8. Request abort ignores live/reconcile events after unsubscribe & after ctx close.
    const aborts: string[] = [];
    const unsubAb = await hub.subscribeRequestAbort("charge", "request", (id) =>
      aborts.push(id),
    );
    const abortCbs = [...(channelCallbacks.get(ctx.channels.request("ntra", "charge")) ?? [])];
    for (const cb of abortCbs) cb("req-live-1");
    assert.deepEqual(aborts, ["req-live-1"]);
    await unsubAb();
    for (const cb of abortCbs) cb("req-after-unsub");
    assert.deepEqual(aborts, ["req-live-1"]);

    // Verify ctx.onCloseCallbacks stops synthesis cleanly.
    const postCloseEvents: EngineWakeupEvent[] = [];
    await hub.subscribeEngineWakeup((e) => postCloseEvents.push(e));
    for (const fn of ctx.onCloseCallbacks) fn();
    engineQueryCount = 0;
    emitEngine("");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engineQueryCount, 0);
    assert.ok(listenCalls >= 4);
  });
});
