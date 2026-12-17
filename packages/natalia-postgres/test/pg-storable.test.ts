import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "natalia";
import { createPgliteDriver } from "../src/pglite";
import {
  UnstorableValueError,
  assertPgStorableJson,
  assertPgStorableText,
  sanitizePgJsonb,
  sanitizePgText,
} from "../src/pg-storable";

describe("PostgreSQL U+0000 (NUL) handling", () => {
  it("assertPgStorableJson rejects encoded U+0000 but permits escaped backslash before u0000", () => {
    assert.throws(
      () => assertPgStorableJson(JSON.stringify({ s: "a\u0000b" }), "value"),
      UnstorableValueError,
    );
    assert.throws(
      () => assertPgStorableJson(JSON.stringify("\\\u0000"), "value"),
      UnstorableValueError,
    );
    assertPgStorableJson(JSON.stringify({ s: "\\u0000" }), "value");
    assertPgStorableJson(JSON.stringify("\\\\u0000"), "value");
  });

  it("assertPgStorableText rejects strings containing U+0000", () => {
    assert.throws(() => assertPgStorableText("x\u0000y", "key"), UnstorableValueError);
    assertPgStorableText("clean-text", "key");
  });

  it("sanitizePgText and sanitizePgJsonb replace U+0000 with U+FFFD and preserve clean values", () => {
    assert.equal(sanitizePgText("ok"), "ok");
    assert.equal(sanitizePgText("a\u0000b"), "a\uFFFDb");

    const clean = { msg: "fine", list: [1, "ok"] };
    assert.equal(sanitizePgJsonb(clean), clean);

    const dirty = { msg: "a\u0000b", list: [1, "c\u0000"], ["k\u0000"]: "v", when: new Date(0) };
    assert.deepEqual(sanitizePgJsonb(dirty), {
      msg: "a\uFFFDb",
      list: [1, "c\uFFFD"],
      ["k\uFFFD"]: "v",
      when: new Date(0),
    });
  });

  it("rejects workflow args containing U+0000 with UnstorableValueError on PGlite", async () => {
    const wf = defineWorkflow({
      name: "pg-nul-args",
      args: z.object({ id: z.string(), note: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `pg-nul-args:${id}`,
      },
      async execute() {},
    });

    const db = new PGlite();
    const driver = createPgliteDriver({ db });
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      await assert.rejects(
        engine.workflows.wf.start(
          { id: "ok", note: "has\u0000nul" },
          { metadata: undefined },
        ),
        (err: unknown) =>
          err instanceof UnstorableValueError && err.message.includes("U+0000"),
      );
      await assert.rejects(
        engine.workflows.wf.start(
          { id: "key\u0000nul", note: "ok" },
          { metadata: undefined },
        ),
        (err: unknown) =>
          err instanceof UnstorableValueError && err.message.includes("U+0000"),
      );
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });

  it("sanitizes U+0000 in thrown step and workflow errors so halts are always persisted", async () => {
    const nul = defineStep({
      name: "pg-nul-error-step",
      args: z.undefined(),
      result: z.string(),
      async execute() {
        throw new Error("bad\u0000byte");
      },
    });
    const wf = defineWorkflow({
      name: "pg-nul-error-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `pg-nul-error:${id}`,
      },
      steps: { nul },
      async execute(ctx) {
        const outcome = await ctx.steps.nul(undefined, {
          timeout: { maxAttempts: 1 },
        });
        if (outcome.ok) return outcome.result;
        throw new Error("halt \u0000 here");
      },
    });

    const db = new PGlite();
    const driver = createPgliteDriver({ db });
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const { handle } = await engine.workflows.wf.start(
        { id: "x" },
        { metadata: undefined },
      );
      const deadline = Date.now() + 5000;
      for (;;) {
        const row = await handle.fetchRow({ fields: { status: true } });
        if (row?.status === "halted") break;
        if (Date.now() > deadline) {
          assert.fail(`expected halted, got ${row?.status}`);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      const halts = await handle.halts.find({
        fields: { errorType: true, errorMessage: true },
      });
      assert.deepEqual(
        halts.map((halt) => halt.row),
        [{ errorType: "Error", errorMessage: "halt \uFFFD here" }],
      );
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });

  it("halts cleanly with UnstorableValueError when a step returns a string containing U+0000", async () => {
    const nul = defineStep({
      name: "pg-nul-result-step",
      args: z.undefined(),
      result: z.string(),
      async execute() {
        return "a\u0000b";
      },
    });
    const wf = defineWorkflow({
      name: "pg-nul-result-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `pg-nul-result:${id}`,
      },
      steps: { nul },
      async execute(ctx) {
        return ctx.steps.nul(undefined);
      },
    });

    const db = new PGlite();
    const driver = createPgliteDriver({ db });
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const { handle } = await engine.workflows.wf.start(
        { id: "x" },
        { metadata: undefined },
      );
      const deadline = Date.now() + 5000;
      for (;;) {
        const row = await handle.fetchRow({ fields: { status: true } });
        if (row?.status === "halted") break;
        if (Date.now() > deadline) {
          assert.fail(`expected halted, got ${row?.status}`);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      const halts = await handle.halts.find({
        fields: { errorType: true, errorMessage: true },
      });
      assert.equal(halts.length, 1);
      assert.equal(halts[0]!.row.errorType, "UnstorableValueError");
      assert.ok(halts[0]!.row.errorMessage?.includes("U+0000"));
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });
});
