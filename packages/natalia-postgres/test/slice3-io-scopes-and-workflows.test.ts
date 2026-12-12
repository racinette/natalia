import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  defineStep,
  defineWorkflow,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import { eq } from "natalia/search";
import { TableNaming } from "../src";

const naming = new TableNaming();
const workflowTableNames = (name: string) => naming.workflowTableNames(name);

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe("Slice 3 — Instance I/O, structured concurrency, child workflows, and external workflows", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("supports channels (receive, bounded deadline/default, receiveNowait, async iteration, session send, and passivation wakeup)", async () => {
    const schemaName = "slice3_channels";
    const driver = createPgliteDriver({ db, schemaName });
    let stepCalls = 0;

    const recordOnce = defineStep({
      name: "recordOnce",
      args: z.object({ tag: z.string() }),
      result: z.object({ tag: z.string() }),
      async execute(ctx) {
        stepCalls += 1;
        return { tag: ctx.args.tag };
      },
    });

    const channelWorkflow = defineWorkflow({
      name: "channel-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        stepTag: z.string(),
        emptyPoll: z.string(),
        timeoutVal: z.string(),
        timeoutUndef: z.boolean(),
        wokenMsg: z.string(),
        streamed: z.array(z.string()),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `ch:${id.id}`,
      },
      evictAfterSeconds: 0.03,
      steps: { recordOnce },
      channels: {
        inbox: z.object({ text: z.string() }),
        batch: z.object({ item: z.string() }),
      },
      async execute(ctx) {
        const step = await ctx.steps.recordOnce({ tag: "before-channel" });

        // Non-blocking poll when empty
        const emptyPoll = await ctx.channels.inbox.receiveNowait("NONE");

        // Bounded receives that expire
        const timeoutVal = await ctx.channels.inbox.receive(0.02, "TIMED_OUT");
        const timeoutUndef = await ctx.channels.inbox.receive(0.02);

        // Blocking receive (long enough to passivate with evictAfterSeconds: 0.03)
        const woken = await ctx.channels.inbox.receive();

        // Async iteration over 2 messages
        const streamed: string[] = [];
        for await (const msg of ctx.channels.batch) {
          streamed.push(msg.item);
          if (streamed.length >= 2) break;
        }

        return {
          stepTag: step.tag,
          emptyPoll: typeof emptyPoll === "string" ? emptyPoll : emptyPoll.text,
          timeoutVal:
            typeof timeoutVal === "string" ? timeoutVal : timeoutVal.text,
          timeoutUndef: timeoutUndef === undefined,
          wokenMsg: woken.text,
          streamed,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { channelWorkflow },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 25 },
    });

    await engine.start();
    try {
      // Sending to missing workflow returns not_found
      const missingRes = await engine.workflows.channelWorkflow
        .get({ id: "does-not-exist" })
        .channels.inbox.send({ text: "hello" });
      assert.deepEqual(missingRes, { ok: false, status: "not_found" });

      const { handle } = await engine.workflows.channelWorkflow.start(
        { id: "c-1" },
        { metadata: undefined },
      );

      // Wait until workflow passivates (lease_owner becomes NULL while waiting on inbox.receive())
      const t = workflowTableNames("channel-wf");
      await waitUntil(async () => {
        const res = await db.query<{
          status: string;
          lease_owner: string | null;
          last_seq: number;
        }>(
          `SELECT status, lease_owner, last_seq FROM "${schemaName}"."${t.live}" WHERE id = $1`,
          [handle.id],
        );
        const row = res.rows[0];
        return Boolean(
          row &&
            row.status === "running" &&
            row.lease_owner === null &&
            row.last_seq >= 4,
        );
      });

      // Verify rolled-back session send does NOT deliver
      await assert.rejects(
        engine.session(async (s) => {
          const bound = s.workflows.channelWorkflow.get({ id: "c-1" });
          const sent = await bound.channels.inbox.send({ text: "rolled-back" });
          assert.deepEqual(sent, { ok: true, status: "sent" });
          throw new Error("rollback!");
        }),
        /rollback!/,
      );

      // Commit real messages inside an operator session (FIFO order)
      await engine.session(async (s) => {
        const bound = s.workflows.channelWorkflow.get({ id: "c-1" });
        const r1 = await bound.channels.inbox.send({ text: "wake-up!" });
        const r2 = await bound.channels.batch.send({ item: "one" });
        const r3 = await bound.channels.batch.send({ item: "two" });
        assert.deepEqual(r1, { ok: true, status: "sent" });
        assert.deepEqual(r2, { ok: true, status: "sent" });
        assert.deepEqual(r3, { ok: true, status: "sent" });
      });

      const outcome = await handle.wait();
      assert.deepEqual(outcome, {
        ok: true,
        status: "completed",
        data: {
          stepTag: "before-channel",
          emptyPoll: "NONE",
          timeoutVal: "TIMED_OUT",
          timeoutUndef: true,
          wokenMsg: "wake-up!",
          streamed: ["one", "two"],
        },
      });
      // Step did NOT re-execute on replay after channel passivation!
      assert.equal(stepCalls, 1);
    } finally {
      await engine.shutdown();
    }
  });

  it("supports streams, events, and versioned attributes (live watches, session snapshots, replay dedup, and never/not_found)", async () => {
    const schemaName = "slice3_primitives";
    const driver = createPgliteDriver({ db, schemaName });

    const ioWorkflow = defineWorkflow({
      name: "io-wf",
      args: z.object({ runId: z.string() }),
      metadata: z.undefined(),
      result: z.object({ offsets: z.array(z.number()) }),
      identity: {
        schema: z.object({ runId: z.string() }),
        deriveIdentity: ({ args }) => ({ runId: args.runId }),
        deriveIdempotencyKey: (id) => `io:${id.runId}`,
      },
      evictAfterSeconds: 0.02,
      channels: {
        advance: z.object({ step: z.number() }),
      },
      streams: {
        metrics: z.object({ step: z.number(), loss: z.number() }),
      },
      events: {
        ready: true,
        neverFired: true,
      },
      attributes: {
        progress: z.object({ percent: z.number(), phase: z.string() }),
      },
      async execute(ctx) {
        const o0 = ctx.streams.metrics.write({ step: 0, loss: 1.5 });
        ctx.events.ready.set();
        ctx.events.ready.set(); // idempotent second call
        ctx.attributes.progress.set({ percent: 25, phase: "init" });

        // Force passivation + replay before writing offset 1 & version 2
        await ctx.sleep(0.06);

        const msg = await ctx.channels.advance.receive();
        const o1 = ctx.streams.metrics.write({ step: msg.step, loss: 0.25 });
        ctx.attributes.progress.set({ percent: 100, phase: "done" });

        return { offsets: [o0, o1] };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { ioWorkflow },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 25 },
    });

    await engine.start();
    try {
      // Missing instance returns not_found everywhere
      const missing = engine.workflows.ioWorkflow.get({ runId: "missing" });
      assert.deepEqual(await missing.streams.metrics.readNowait(0), {
        ok: false,
        status: "not_found",
      });
      assert.deepEqual(await missing.events.ready.isSet(), {
        ok: false,
        status: "not_found",
      });
      assert.deepEqual(await missing.attributes.progress.getNowait(), {
        ok: false,
        status: "not_found",
      });

      const { handle } = await engine.workflows.ioWorkflow.start(
        { runId: "r-1" },
        { metadata: undefined },
      );

      // Start concurrent watches BEFORE writes commit
      const watchOffset0 = handle.streams.metrics.read(0);
      const watchOffset1 = handle.streams.metrics.read(1);
      const watchOffset99 = handle.streams.metrics.read(99);
      const watchReady = handle.events.ready.wait();
      const watchNever = handle.events.neverFired.wait();
      const watchAttrV1 = handle.attributes.progress.get();

      assert.deepEqual(await watchReady, { ok: true, status: "set" });
      assert.deepEqual(await watchOffset0, {
        ok: true,
        status: "read",
        offset: 0,
        data: { step: 0, loss: 1.5 },
      });
      const v1 = await watchAttrV1;
      assert.deepEqual(v1, {
        ok: true,
        status: "ok",
        version: 1,
        value: { percent: 25, phase: "init" },
      });

      // Verify aborting a watch throws AbortError
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(), 30);
      await assert.rejects(
        handle.events.neverFired.wait({ signal: abortCtrl.signal }),
        (err: unknown) =>
          err instanceof Error && err.name === "AbortError",
      );

      // Verify snapshot reads inside an operator session (`s.*`) while still active
      await engine.session(async (s) => {
        const bound = s.workflows.ioWorkflow.get({ runId: "r-1" });
        assert.deepEqual(await bound.events.ready.isSet(), {
          ok: true,
          status: "set",
        });
        assert.deepEqual(await bound.events.neverFired.isSet(), {
          ok: false,
          status: "not_set",
        });
        assert.deepEqual(await bound.streams.metrics.readNowait(1), {
          ok: false,
          status: "not_set",
        });
        assert.deepEqual(await bound.attributes.progress.getNowait(), {
          ok: true,
          status: "ok",
          version: 1,
          value: { percent: 25, phase: "init" },
        });
      });

      // Start afterVersion watch for v2, then send channel message to advance & finish
      const watchAttrV2 = handle.attributes.progress.get({ afterVersion: 1 });
      await handle.channels.advance.send({ step: 1 });

      assert.deepEqual(await watchOffset1, {
        ok: true,
        status: "read",
        offset: 1,
        data: { step: 1, loss: 0.25 },
      });
      assert.deepEqual(await watchAttrV2, {
        ok: true,
        status: "ok",
        version: 2,
        value: { percent: 100, phase: "done" },
      });

      const wfOutcome = await handle.wait();
      assert.deepEqual(wfOutcome, {
        ok: true,
        status: "completed",
        data: { offsets: [0, 1] },
      });

      // Unwritten stream offsets, unset events, and future attribute versions resolve `"never"` after completion
      assert.deepEqual(await watchOffset99, { ok: false, status: "never" });
      assert.deepEqual(await watchNever, { ok: false, status: "never" });
      assert.deepEqual(
        await handle.attributes.progress.get({ afterVersion: 2 }),
        { ok: false, status: "never" },
      );
      // Already-committed archived stream & attribute remain readable after archive!
      assert.deepEqual(await handle.streams.metrics.readNowait(0), {
        ok: true,
        status: "read",
        offset: 0,
        data: { step: 0, loss: 1.5 },
      });
      assert.deepEqual(await handle.attributes.progress.getNowait(), {
        ok: true,
        status: "ok",
        version: 2,
        value: { percent: 100, phase: "done" },
      });
    } finally {
      await engine.shutdown();
    }
  });

  it("supports ctx.scope, ctx.join (with join_timeout), ctx.select (entries + one-shot & streaming channels + replay), scope-exit cancellation, and ScopeNameCollisionError", async () => {
    const schemaName = "slice3_scopes_select";
    const driver = createPgliteDriver({ db, schemaName });
    let slowAborted = false;

    const timedWork = defineStep({
      name: "timedWork",
      args: z.object({ label: z.string(), delayMs: z.number() }),
      result: z.object({ label: z.string() }),
      async execute(ctx) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ctx.args.delayMs);
          ctx.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              if (ctx.args.label === "slow-cancelled") {
                slowAborted = true;
              }
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return { label: ctx.args.label };
      },
    });

    const scopeWorkflow = defineWorkflow({
      name: "scope-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        joinTimedOut: z.boolean(),
        finalJoinLabel: z.string(),
        cancelledByChannel: z.string(),
        preservedCancelMsg: z.string(),
        selectEventsOrder: z.array(z.string()),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `sc:${id.id}`,
      },
      evictAfterSeconds: 0.02,
      steps: { timedWork },
      channels: {
        cancel: z.object({ reason: z.string() }),
        notes: z.object({ note: z.string() }),
      },
      async execute(ctx) {
        // 1. Bounded `ctx.join(..., { timeout })` leaves step running until second `join`
        const joinRes = await ctx.scope(
          "bounded-join",
          {
            work: ctx.steps.timedWork({ label: "bg-work", delayMs: 80 }),
          },
          async (sctx, { work }) => {
            const first = await sctx.join(work, { timeout: 0.02 });
            const timedOut =
              typeof first === "object" &&
              first !== null &&
              "ok" in first &&
              first.ok === false &&
              first.status === "join_timeout";
            const second = await sctx.join(work);
            return { timedOut, label: second.label };
          },
        );

        // 2. Scope-exit cancels unconsumed slow step + early break preserves unfired one-shot receive!
        const cancelResult = await ctx.scope(
          "cancelable-race",
          {
            slow: ctx.steps.timedWork({ label: "slow-cancelled", delayMs: 5000 }),
          },
          async (sctx, { slow }) => {
            const selector = sctx.select({
              notes: sctx.channels.notes,
              cancelOnce: sctx.channels.cancel.receive(5),
              slow,
            });
            assert.equal(selector.remaining.has("notes"), true);
            assert.equal(selector.remaining.has("cancelOnce"), true);
            assert.equal(selector.remaining.has("slow"), true);

            for await (const ev of selector) {
              if (ev.key === "notes") {
                // Streaming channel stays in remaining; break early before `cancelOnce` fires!
                assert.equal(selector.remaining.has("notes"), true);
                return ev.message.note;
              }
            }
            return "none";
          },
        );

        // Now receive from `cancel` — must still receive the message sent after/around break!
        const preserved = await ctx.channels.cancel.receive();

        // 3. `ctx.select` over array + Map entries with deterministic order preserved across replay!
        const order = await ctx.scope(
          "array-and-map",
          {
            arr: [
              ctx.steps.timedWork({ label: "a0", delayMs: 60 }),
              ctx.steps.timedWork({ label: "a1", delayMs: 10 }),
            ],
            map: new Map([
              ["k1", ctx.steps.timedWork({ label: "m1", delayMs: 35 })],
            ]),
          },
          async (sctx, handles) => {
            const seen: string[] = [];
            const sel = sctx.select(handles);
            for await (const ev of sel) {
              if (ev.key === "arr") {
                seen.push(`arr:${ev.index}:${ev.result.label}`);
              } else {
                seen.push(`map:${ev.mapKey}:${ev.result.label}`);
              }
            }
            assert.equal(sel.remaining.size, 0);
            return seen;
          },
        );

        // Force passivation + replay AFTER `select` to verify replay matches exact yielded order
        await ctx.sleep(0.05);

        return {
          joinTimedOut: joinRes.timedOut,
          finalJoinLabel: joinRes.label,
          cancelledByChannel: cancelResult,
          preservedCancelMsg: preserved.reason,
          selectEventsOrder: order,
        };
      },
    });

    // Duplicate concurrent child scope names halt with ScopeNameCollisionError
    const collidingScopeWorkflow = defineWorkflow({
      name: "colliding-scope-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `col:${id.id}`,
      },
      steps: { timedWork },
      async execute(ctx) {
        await ctx.scope(
          "outer",
          {
            left: ctx.scope(
              "same-name",
              { s: ctx.steps.timedWork({ label: "l", delayMs: 50 }) },
              async (sctx, h) => sctx.join(h.s),
            ),
            right: ctx.scope(
              "same-name",
              { s: ctx.steps.timedWork({ label: "r", delayMs: 50 }) },
              async (sctx, h) => sctx.join(h.s),
            ),
          },
          async (sctx, h) => {
            await sctx.join(h.left);
            await sctx.join(h.right);
          },
        );
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { scopeWorkflow, collidingScopeWorkflow },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 20 },
    });

    await engine.start();
    try {
      const { handle } = await engine.workflows.scopeWorkflow.start(
        { id: "s-1" },
        { metadata: undefined },
      );

      // Send `notes` first to trigger early break in `cancelable-race`, then send `cancel`
      await new Promise((r) => setTimeout(r, 140));
      await handle.channels.notes.send({ note: "stop-now" });
      await new Promise((r) => setTimeout(r, 50));
      await handle.channels.cancel.send({ reason: "still-in-mailbox" });

      const result = await handle.wait();
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.data.joinTimedOut, true);
        assert.equal(result.data.finalJoinLabel, "bg-work");
        assert.equal(result.data.cancelledByChannel, "stop-now");
        assert.equal(result.data.preservedCancelMsg, "still-in-mailbox");
        assert.equal(result.data.selectEventsOrder.length, 3);
        assert.deepEqual(
          [...result.data.selectEventsOrder].sort(),
          ["arr:0:a0", "arr:1:a1", "map:k1:m1"],
        );
      }
      assert.equal(slowAborted, true);

      // Verify ScopeNameCollisionError halts workflow
      const { handle: colHandle } =
        await engine.workflows.collidingScopeWorkflow.start(
          { id: "col-1" },
          { metadata: undefined },
        );
      await waitUntil(async () => {
        const row = await colHandle.fetchRow({ fields: { status: true } });
        return row?.status === "halted";
      });
      const halts = await colHandle.halts.find({
        fields: { errorType: true, status: true },
      });
      assert.equal(halts.length, 1);
      assert.equal(halts[0]!.row.errorType, "ScopeNameCollisionError");
      assert.equal(halts[0]!.row.status, "pending");
    } finally {
      await engine.shutdown();
    }
  });

  it("supports combinators ctx.all, ctx.first, ctx.atLeast, ctx.atMost, and ctx.some", async () => {
    const schemaName = "slice3_combinators";
    const driver = createPgliteDriver({ db, schemaName });
    let loserAborted = false;

    const quoteStep = defineStep({
      name: "quoteStep",
      args: z.object({
        vendor: z.string(),
        delayMs: z.number(),
        shouldFail: z.boolean().optional(),
      }),
      result: z.object({ vendor: z.string(), price: z.number() }),
      retryPolicy: { intervalSeconds: 0.01, backoffRate: 1, maxIntervalSeconds: 0.01 },
      async execute(ctx) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ctx.args.delayMs);
          ctx.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              if (ctx.args.vendor === "slow-loser") loserAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        if (ctx.args.shouldFail) {
          throw new Error(`vendor ${ctx.args.vendor} unavailable`);
        }
        return { vendor: ctx.args.vendor, price: ctx.args.delayMs };
      },
    });

    const combinatorWorkflow = defineWorkflow({
      name: "combinator-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        allOkPrices: z.array(z.number()),
        allFailedCode: z.string(),
        firstWinnerKey: z.string(),
        firstNoneCode: z.string(),
        atLeastCount: z.number(),
        atLeastFailCode: z.string(),
        atMostCount: z.number(),
        someCount: z.number(),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `comb:${id.id}`,
      },
      steps: { quoteStep },
      async execute(ctx) {
        // ctx.all (success)
        const allOk = await ctx.all("all-ok", {
          a: ctx.steps.quoteStep({ vendor: "a", delayMs: 10 }),
          arr: [
            ctx.steps.quoteStep({ vendor: "b", delayMs: 20 }),
            ctx.steps.quoteStep({ vendor: "c", delayMs: 15 }),
          ],
        });
        assert.equal(allOk.ok, true);

        // ctx.all (failure when one entry times out)
        const allFail = await ctx.all("all-fail", {
          good: ctx.steps.quoteStep({ vendor: "g", delayMs: 5 }),
          bad: ctx.steps.quoteStep(
            { vendor: "bad", delayMs: 5, shouldFail: true },
            { timeout: { maxAttempts: 1 } },
          ),
        });
        assert.equal(allFail.ok, false);

        // ctx.first (success cancels slow-loser)
        const firstWin = await ctx.first("first-win", {
          fast: ctx.steps.quoteStep({ vendor: "fast", delayMs: 10 }),
          loser: ctx.steps.quoteStep({ vendor: "slow-loser", delayMs: 5000 }),
        });
        assert.equal(firstWin.ok, true);

        // ctx.first (all fail)
        const firstNone = await ctx.first("first-none", {
          f1: ctx.steps.quoteStep(
            { vendor: "f1", delayMs: 5, shouldFail: true },
            { timeout: { maxAttempts: 1 } },
          ),
          f2: ctx.steps.quoteStep(
            { vendor: "f2", delayMs: 5, shouldFail: true },
            { timeout: { maxAttempts: 1 } },
          ),
        });
        assert.equal(firstNone.ok, false);

        // ctx.atLeast (quorum met + quorum failed)
        const quorumOk = await ctx.atLeast("quorum-ok", 2, {
          v1: ctx.steps.quoteStep({ vendor: "v1", delayMs: 5 }),
          v2: ctx.steps.quoteStep({ vendor: "v2", delayMs: 10 }),
          v3: ctx.steps.quoteStep({ vendor: "v3", delayMs: 2000 }),
        });
        assert.equal(quorumOk.ok, true);

        const quorumFail = await ctx.atLeast("quorum-fail", 2, {
          ok1: ctx.steps.quoteStep({ vendor: "ok1", delayMs: 5 }),
          bad1: ctx.steps.quoteStep(
            { vendor: "bad1", delayMs: 5, shouldFail: true },
            { timeout: { maxAttempts: 1 } },
          ),
        });
        assert.equal(quorumFail.ok, false);

        // ctx.atMost & ctx.some
        const atMost = await ctx.atMost("at-most", 1, {
          x: ctx.steps.quoteStep({ vendor: "x", delayMs: 5 }),
          y: ctx.steps.quoteStep({ vendor: "y", delayMs: 1000 }),
        });
        const some = await ctx.some("some-ok", {
          s1: ctx.steps.quoteStep({ vendor: "s1", delayMs: 5 }),
          s2: ctx.steps.quoteStep(
            { vendor: "s2", delayMs: 5, shouldFail: true },
            { timeout: { maxAttempts: 1 } },
          ),
        });

        return {
          allOkPrices: [
            allOk.result.a.price,
            allOk.result.arr[0]!.price,
            allOk.result.arr[1]!.price,
          ],
          allFailedCode: allFail.error.code,
          firstWinnerKey: String(firstWin.result.key),
          firstNoneCode: firstNone.error.code,
          atLeastCount: quorumOk.result.length,
          atLeastFailCode: quorumFail.error.code,
          atMostCount: atMost.length,
          someCount: some.length,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { combinatorWorkflow },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 25 },
    });

    await engine.start();
    try {
      const outcome = await engine.workflows.combinatorWorkflow.execute(
        { id: "comb-1" },
        { metadata: undefined },
      );
      assert.deepEqual(outcome, {
        ok: true,
        status: "completed",
        data: {
          allOkPrices: [10, 20, 15],
          allFailedCode: "SomeEntriesFailed",
          firstWinnerKey: "fast",
          firstNoneCode: "NoEntryCompleted",
          atLeastCount: 2,
          atLeastFailCode: "QuorumNotMet",
          atMostCount: 1,
          someCount: 1,
        },
      });
      assert.equal(loserAborted, true);
    } finally {
      await engine.shutdown();
    }
  });

  it("supports attached childWorkflows (success, declared errors, deadline timeout, scope channel relay, scope-exit termination, operator introspection, and archive migration)", async () => {
    const schemaName = "slice3_child_workflows";
    const driver = createPgliteDriver({ db, schemaName });

    // Child-only workflow (omits `identity`!)
    const paymentChild = defineWorkflow({
      name: "payment-child",
      args: z.object({
        mode: z.enum(["ok", "decline", "wait-cmd", "hang"]),
      }),
      metadata: z.object({ tag: z.string() }),
      result: z.object({ receipt: z.string() }),
      errors: {
        CardDeclined: z.object({ reason: z.string() }),
      },
      channels: {
        command: z.object({ code: z.string() }),
      },
      streams: {
        audit: z.object({ msg: z.string() }),
      },
      events: {
        started: true,
      },
      attributes: {
        stage: z.string(),
      },
      async execute(ctx) {
        ctx.events.started.set();
        ctx.attributes.stage.set(ctx.args.mode);
        ctx.streams.audit.write({ msg: `mode:${ctx.args.mode}` });

        if (ctx.args.mode === "decline") {
          throw ctx.errors.CardDeclined("declined", { reason: "insufficient" });
        }
        if (ctx.args.mode === "hang") {
          await ctx.sleep(10);
          return { receipt: "never" };
        }
        if (ctx.args.mode === "wait-cmd") {
          const cmd = await ctx.channels.command.receive();
          ctx.attributes.stage.set(`got:${cmd.code}`);
          return { receipt: `cmd:${cmd.code}` };
        }
        return { receipt: "ok-receipt" };
      },
    });

    const parentWorkflow = defineWorkflow({
      name: "checkout-parent",
      args: z.object({ orderId: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        okReceipt: z.string(),
        declineReason: z.string(),
        timeoutStatus: z.string(),
        relayedReceipt: z.string(),
      }),
      identity: {
        schema: z.object({ orderId: z.string() }),
        deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
        deriveIdempotencyKey: (id) => `parent:${id.orderId}`,
      },
      childWorkflows: { payment: paymentChild },
      async execute(ctx) {
        // 1. Direct success
        const c1 = await ctx.childWorkflows.payment(
          { mode: "ok" },
          { metadata: { tag: "c1" } },
        );
        assert.equal(c1.ok, true);

        // 2. Declared child error
        const c2 = await ctx.childWorkflows.payment(
          { mode: "decline" },
          { metadata: { tag: "c2" } },
        );
        assert.equal(c2.ok, false);
        assert.equal(c2.status, "failed");

        // 3. Deadline timeout
        const c3 = await ctx.childWorkflows.payment(
          { mode: "hang" },
          { metadata: { tag: "c3" }, deadline: 0.05 },
        );
        assert.equal(c3.ok, false);
        assert.equal(c3.status, "timeout");

        // 4. Parent-to-child channel relay inside `ctx.scope` + unconsumed child termination!
        const relayed = await ctx.scope(
          "relay-scope",
          {
            active: ctx.childWorkflows.payment(
              { mode: "wait-cmd" },
              { metadata: { tag: "c4" } },
            ),
            cancelled: ctx.childWorkflows.payment(
              { mode: "hang" },
              { metadata: { tag: "c5" } },
            ),
          },
          async (sctx, handles) => {
            handles.active.channels.command.send({ code: "APPROVE-42" });
            const res = await sctx.join(handles.active);
            // Return without consuming `handles.cancelled` -> terminated_by_parent!
            assert.equal(res.ok, true);
            return res.result.receipt;
          },
        );

        return {
          okReceipt: c1.result.receipt,
          declineReason: c2.error.details.reason,
          timeoutStatus: c3.status,
          relayedReceipt: relayed,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { parentWorkflow },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 20 },
    });

    await engine.start();
    try {
      const { handle } = await engine.workflows.parentWorkflow.start(
        { orderId: "ord-1" },
        { metadata: undefined },
      );

      const outcome = await handle.wait();
      assert.deepEqual(outcome, {
        ok: true,
        status: "completed",
        data: {
          okReceipt: "ok-receipt",
          declineReason: "insufficient",
          timeoutStatus: "timeout",
          relayedReceipt: "cmd:APPROVE-42",
        },
      });

      // Operator introspection on parent.childWorkflows.payment after archival!
      const totalChildren = await handle.childWorkflows.payment.count();
      assert.equal(totalChildren, 5);

      const completedChildren = await handle.childWorkflows.payment.find(
        ({ status }) => eq(status, "completed"),
        { fields: { status: true, metadata: true, result: true } },
      );
      assert.equal(completedChildren.length, 2);

      const terminatedChildren = await handle.childWorkflows.payment.find(
        ({ status }) => eq(status, "terminated"),
        { fields: { status: true, metadata: true } },
      );
      assert.equal(terminatedChildren.length, 2);

      // Inspect archived child primitive plane (streams, events, attributes)!
      const relayedChild = completedChildren.find(
        (c) => c.row.metadata.tag === "c4",
      )!;
      assert.deepEqual(await relayedChild.events.started.isSet(), {
        ok: true,
        status: "set",
      });
      assert.deepEqual(await relayedChild.streams.audit.readNowait(0), {
        ok: true,
        status: "read",
        offset: 0,
        data: { msg: "mode:wait-cmd" },
      });
      assert.deepEqual(await relayedChild.attributes.stage.getNowait(), {
        ok: true,
        status: "ok",
        version: 2,
        value: "got:APPROVE-42",
      });

      // Verify _children_live and _events_live are completely drained into _archive!
      const t = workflowTableNames("checkout-parent");
      const liveChildren = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${t.childrenLive}"`,
      );
      const archChildren = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${t.childrenArchive}"`,
      );
      const liveEvents = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${t.eventsLive}"`,
      );
      assert.equal(liveChildren.rows[0]?.cnt, 0);
      assert.equal(archChildren.rows[0]?.cnt, 5);
      assert.equal(liveEvents.rows[0]?.cnt, 0);
    } finally {
      await engine.shutdown();
    }
  });

  it("supports detached externalWorkflows (start, get, channel send, replay dedup, and caller lineage introspection)", async () => {
    const schemaName = "slice3_external_workflows";
    const driver = createPgliteDriver({ db, schemaName });

    const workerWorkflow = defineWorkflow({
      name: "ext-worker",
      args: z.object({ jobId: z.string() }),
      metadata: z.undefined(),
      result: z.object({ jobId: z.string(), kickoffFrom: z.string() }),
      identity: {
        schema: z.object({ jobId: z.string() }),
        deriveIdentity: ({ args }) => ({ jobId: args.jobId }),
        deriveIdempotencyKey: (id) => `ext:${id.jobId}`,
      },
      channels: {
        kickoff: z.object({ from: z.string() }),
      },
      async execute(ctx) {
        const msg = await ctx.channels.kickoff.receive();
        return { jobId: ctx.args.jobId, kickoffFrom: msg.from };
      },
    });

    const coordinatorWorkflow = defineWorkflow({
      name: "ext-coordinator",
      args: z.object({ coordId: z.string(), existingJobId: z.string() }),
      metadata: z.undefined(),
      result: z.object({ startedKey: z.string(), gotKey: z.string() }),
      identity: {
        schema: z.object({ coordId: z.string() }),
        deriveIdentity: ({ args }) => ({ coordId: args.coordId }),
        deriveIdempotencyKey: (id) => `coord:${id.coordId}`,
      },
      evictAfterSeconds: 0.02,
      externalWorkflows: { worker: workerWorkflow },
      async execute(ctx) {
        // Start a brand-new external workflow and immediately send it a channel message
        const started = ctx.externalWorkflows.worker.start(
          { jobId: `spawned-${ctx.args.coordId}` },
          { metadata: undefined },
        );
        started.channels.kickoff.send({ from: "started-by-coord" });

        // Reference an existing external workflow via `.get(...)` (NO lineage link!)
        const existing = ctx.externalWorkflows.worker.get({
          jobId: ctx.args.existingJobId,
        });
        existing.channels.kickoff.send({ from: "messaged-via-get" });

        // Force passivation + replay to prove outbound start & sends are NOT duplicated!
        await ctx.sleep(0.05);

        return {
          startedKey: started.idempotencyKey,
          gotKey: existing.idempotencyKey,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { workerWorkflow, coordinatorWorkflow },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 20 },
    });

    await engine.start();
    try {
      // Pre-start the existing external workflow
      const { handle: existingHandle } =
        await engine.workflows.workerWorkflow.start(
          { jobId: "pre-existing" },
          { metadata: undefined },
        );

      const { handle: coordHandle } =
        await engine.workflows.coordinatorWorkflow.start(
          { coordId: "c-99", existingJobId: "pre-existing" },
          { metadata: undefined },
        );

      const coordOutcome = await coordHandle.wait();
      assert.deepEqual(coordOutcome, {
        ok: true,
        status: "completed",
        data: {
          startedKey: "ext:spawned-c-99",
          gotKey: "ext:pre-existing",
        },
      });

      // Both external workflows received their kickoff messages and completed independently
      const existingOutcome = await existingHandle.wait();
      assert.deepEqual(existingOutcome, {
        ok: true,
        status: "completed",
        data: { jobId: "pre-existing", kickoffFrom: "messaged-via-get" },
      });

      // Lineage namespace on coordinator returns ONLY the `.start(...)`ed workflow!
      const lineageCount = await coordHandle.externalWorkflows.worker.count();
      assert.equal(lineageCount, 1);

      const linkedHandles = await coordHandle.externalWorkflows.worker.find({
        fields: { idempotencyKey: true, args: true },
      });
      assert.equal(linkedHandles.length, 1);
      assert.equal(linkedHandles[0]!.row.idempotencyKey, "ext:spawned-c-99");
      assert.deepEqual(linkedHandles[0]!.row.args, { jobId: "spawned-c-99" });

      const spawnedOutcome = await linkedHandles[0]!.wait();
      assert.deepEqual(spawnedOutcome, {
        ok: true,
        status: "completed",
        data: { jobId: "spawned-c-99", kickoffFrom: "started-by-coord" },
      });

      // Verify `links_live` moved cleanly to `links_archive` when coordinator finalized
      const t = workflowTableNames("ext-coordinator");
      const liveLinks = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${t.linksLive}"`,
      );
      const archLinks = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${t.linksArchive}"`,
      );
      assert.equal(liveLinks.rows[0]?.cnt, 0);
      assert.equal(archLinks.rows[0]?.cnt, 1);
    } finally {
      await engine.shutdown();
    }
  });
});
