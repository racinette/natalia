import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decodeEngineWakeup,
  decodeTargetEvent,
  decodeTopicEvent,
} from "../src/context";

describe("PostgreSQL NOTIFY boundary event decoding", () => {
  it("decodes engine wakeup payloads into typed EngineWakeupEvent values", () => {
    assert.deepEqual(decodeEngineWakeup(""), { kind: "resync" });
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
  });

  it("decodes targeted entity payloads into TargetEvent values", () => {
    assert.deepEqual(decodeTargetEvent(""), { kind: "resync" });
    assert.deepEqual(decodeTargetEvent("key:with:colons"), {
      kind: "target",
      id: "key:with:colons",
    });
  });

  it("decodes topic payloads into typed TopicEvent values, preserving colons in consumer names", () => {
    assert.deepEqual(decodeTopicEvent(""), { kind: "resync" });
    assert.deepEqual(decodeTopicEvent("published"), { kind: "wake" });
    assert.deepEqual(decodeTopicEvent("released"), { kind: "wake" });
    assert.deepEqual(decodeTopicEvent("inbox:billing:consumer-a"), {
      kind: "inbox",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicEvent("skipped:billing:consumer-a"), {
      kind: "skipped",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicEvent("deleted:billing:consumer-a"), {
      kind: "deleted",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicEvent("deleted:"), { kind: "wake" });
  });
});
