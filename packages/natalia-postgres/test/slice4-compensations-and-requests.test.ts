import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import { eq, gte } from "natalia/search";

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

describe("Slice 4 — Compensations (steps & child sagas) and requests", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("records write-ahead step attempts and triggers eager step compensation on attempts_exhausted, timeout, and scope_exit without double-unwinding", async () => {
    const schemaName = "slice4_eager_steps";
    const driver = createPgliteDriver({ db, schemaName });

    const undoRecords: {
      step: string;
      status: string;
      reason?: string;
      attemptCount: number;
      firstMsg?: string | null;
      latestAttemptNum?: number;
    }[] = [];
    let slowAborted = false;
    let zeroAttemptUndos = 0;

    const flakyStep = defineStep({
      name: "flakyCharge",
      args: z.object({ id: z.string() }),
      result: z.object({ chargeId: z.string() }),
      retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
      async execute(ctx) {
        throw new Error(`charge-fail-${ctx.args.id}`);
      },
      compensation: {
        result: z.object({ reconciled: z.boolean() }),
        async undo(ctx) {
          const count = await ctx.info.attempts.count();
          const first = await ctx.info.attempts.get(1);
          const filtered = await ctx.info.attempts.find(
            (a) => gte(a.attemptNumber, 2),
            { sort: [{ path: "attemptNumber", direction: "desc" }], limit: 1 },
          );
          undoRecords.push({
            step: "flakyCharge",
            status: ctx.info.status,
            reason:
              ctx.info.status === "cancelled" ? ctx.info.reason : undefined,
            attemptCount: count,
            firstMsg: first?.error?.message,
            latestAttemptNum: filtered[0]?.attemptNumber,
          });
          return { reconciled: true };
        },
      },
    });

    const slowStep = defineStep({
      name: "slowReserve",
      args: z.object({ sku: z.string() }),
      result: z.object({ reservationId: z.string() }),
      async execute(ctx) {
        try {
          await sleepAbortable(5000, ctx.signal);
        } catch (err) {
          slowAborted = ctx.signal.aborted;
          throw err;
        }
        return { reservationId: `res-${ctx.args.sku}` };
      },
      compensation: {
        result: z.object({ released: z.boolean() }),
        async undo(ctx) {
          const count = await ctx.info.attempts.count();
          undoRecords.push({
            step: "slowReserve",
            status: ctx.info.status,
            reason:
              ctx.info.status === "cancelled" ? ctx.info.reason : undefined,
            attemptCount: count,
          });
          return { released: true };
        },
      },
    });

    const scopeStep = defineStep({
      name: "scopeStep",
      args: z.object({ tag: z.string() }),
      result: z.object({ ok: z.boolean() }),
      async execute(ctx) {
        await sleepAbortable(5000, ctx.signal);
        return { ok: true };
      },
      compensation: {
        result: z.object({ cleaned: z.boolean() }),
        async undo(ctx) {
          const count = await ctx.info.attempts.count();
          undoRecords.push({
            step: "scopeStep",
            status: ctx.info.status,
            reason:
              ctx.info.status === "cancelled" ? ctx.info.reason : undefined,
            attemptCount: count,
          });
          return { cleaned: true };
        },
      },
    });

    const pastDeadlineStep = defineStep({
      name: "pastDeadlineStep",
      args: z.object({ tag: z.string() }),
      result: z.object({ ok: z.boolean() }),
      async execute() {
        return { ok: true };
      },
      compensation: {
        result: z.object({ ok: z.boolean() }),
        async undo() {
          zeroAttemptUndos += 1;
          return { ok: true };
        },
      },
    });

    const wf = defineWorkflow({
      name: "eager-step-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({ done: z.boolean() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `eager:${id.id}`,
      },
      errors: {
        ABORT: true,
      },
      steps: { flakyStep, slowStep, scopeStep, pastDeadlineStep },
      async execute(ctx) {
        const r1 = await ctx.steps.flakyStep(
          { id: ctx.args.id },
          { timeout: { maxAttempts: 2 } },
        );
        assert.equal(r1.ok, false);
        assert.equal(r1.status, "timeout");

        const r2 = await ctx.steps.slowStep(
          { sku: "SKU-1" },
          { timeout: { seconds: 0.05 } },
        );
        assert.equal(r2.ok, false);
        assert.equal(r2.status, "timeout");

        // Past absolute deadline -> 0 attempts started -> must NOT compensate!
        const rZero = await ctx.steps.pastDeadlineStep(
          { tag: "expired" },
          { timeout: new Date(Date.now() - 1000) },
        );
        assert.equal(rZero.ok, false);
        assert.equal(rZero.status, "timeout");

        await ctx.scope(
          "cancel-scope",
          {
            work: ctx.steps.scopeStep({ tag: "unconsumed" }),
          },
          async (s) => {
            await s.sleep(0.03);
          },
        );

        // Failing the workflow must NOT re-run any eagerly compensated step.
        throw ctx.errors.ABORT("fail after eager comps");
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 25 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      const outcome = await engine.workflows.wf.execute(
        { id: "run-1" },
        { metadata: undefined },
      );
      assert.equal(outcome.ok, false);
      assert.equal(outcome.status, "failed");
      if (outcome.status === "failed") {
        assert.equal(outcome.error.code, "ABORT");
      }

      assert.equal(slowAborted, true);
      assert.equal(zeroAttemptUndos, 0);
      assert.equal(undoRecords.length, 3);

      assert.deepEqual(undoRecords[0], {
        step: "flakyCharge",
        status: "cancelled",
        reason: "attempts_exhausted",
        attemptCount: 2,
        firstMsg: "charge-fail-run-1",
        latestAttemptNum: 2,
      });
      assert.deepEqual(undoRecords[1], {
        step: "slowReserve",
        status: "cancelled",
        reason: "timeout",
        attemptCount: 1,
      });
      assert.deepEqual(undoRecords[2], {
        step: "scopeStep",
        status: "cancelled",
        reason: "scope_exit",
        attemptCount: 1,
      });

      const handle = engine.workflows.wf.get({ id: "run-1" });
      const flakyComps = await handle.compensations.steps.flakyStep.find({
        fields: { status: true, result: true },
      });
      assert.equal(flakyComps.length, 1);
      assert.equal(flakyComps[0]?.row.status, "completed");
      assert.deepEqual(flakyComps[0]?.row.result, { reconciled: true });

      const globalCount = await engine.compensations.steps.slowReserve.count(
        (c) => eq(c.status, "completed"),
      );
      assert.equal(globalCount, 1);
    } finally {
      await engine.shutdown();
    }
  });

  it("unwinds compensable steps and attached child sagas in strict LIFO order on ExplicitError and sigterm (in-flight and passivated), while sigkill skips compensations", async () => {
    const schemaName = "slice4_lifo_and_signals";
    const driver = createPgliteDriver({ db, schemaName });

    const undoLog: string[] = [];
    const forwardCounts: Record<string, number> = {};

    const makeCompStep = (name: string) =>
      defineStep({
        name,
        args: z.object({ label: z.string() }),
        result: z.object({ receipt: z.string() }),
        async execute(ctx) {
          forwardCounts[name] = (forwardCounts[name] ?? 0) + 1;
          return { receipt: `${name}:${ctx.args.label}` };
        },
        compensation: {
          result: z.object({ undone: z.string() }),
          async undo(ctx) {
            assert.equal(ctx.info.status, "completed");
            const receipt =
              ctx.info.status === "completed" ? ctx.info.result.receipt : "";
            undoLog.push(receipt);
            return { undone: receipt };
          },
        },
      });

    const stepA = makeCompStep("stepA");
    const stepB = makeCompStep("stepB");
    const childStep1 = makeCompStep("childStep1");
    const childStep2 = makeCompStep("childStep2");

    const childWf = defineWorkflow({
      name: "lifo-child",
      args: z.object({ tag: z.string(), waitForever: z.boolean() }),
      metadata: z.undefined(),
      result: z.object({ done: z.boolean() }),
      steps: { childStep1, childStep2 },
      async execute(ctx) {
        await ctx.steps.childStep1({ label: ctx.args.tag });
        if (ctx.args.waitForever) {
          await ctx.sleep(60);
        }
        await ctx.steps.childStep2({ label: ctx.args.tag });
        return { done: true };
      },
    });

    const parentWf = defineWorkflow({
      name: "lifo-parent",
      args: z.object({
        id: z.string(),
        mode: z.enum(["fail", "wait_channel", "scope_child"]),
      }),
      metadata: z.undefined(),
      result: z.object({ ok: z.boolean() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `lifo:${id.id}`,
      },
      evictAfterSeconds: 0.03,
      errors: {
        ROLLBACK: true,
      },
      channels: {
        gate: z.object({ go: z.boolean() }),
      },
      events: {
        ready: true,
      },
      steps: { stepA, stepB },
      childWorkflows: { childWf },
      async execute(ctx) {
        await ctx.steps.stepA({ label: ctx.args.id });

        if (ctx.args.mode === "fail") {
          const childRes = await ctx.childWorkflows.childWf(
            { tag: ctx.args.id, waitForever: false },
            { metadata: undefined },
          );
          assert.equal(childRes.ok, true);
          await ctx.steps.stepB({ label: ctx.args.id });
          throw ctx.errors.ROLLBACK("trigger full LIFO unwind");
        }

        if (ctx.args.mode === "scope_child") {
          await ctx.scope(
            "child-cancel-scope",
            {
              child: ctx.childWorkflows.childWf(
                { tag: ctx.args.id, waitForever: true },
                { metadata: undefined },
              ),
            },
            async (s) => {
              await s.sleep(0.08);
            },
          );
          return { ok: true };
        }

        await ctx.steps.stepB({ label: ctx.args.id });
        ctx.events.ready.set();
        await ctx.channels.gate.receive();
        return { ok: true };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { parentWf },
      polling: { workflowPollIntervalMs: 20, channelPollIntervalMs: 20 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      // 1. ExplicitError unwinds parent + completed child in strict LIFO order
      const rFail = await engine.workflows.parentWf.execute(
        { id: "e1", mode: "fail" },
        { metadata: undefined },
      );
      assert.equal(rFail.ok, false);
      assert.equal(rFail.status, "failed");
      assert.deepEqual(undoLog, [
        "stepB:e1",
        "childStep2:e1",
        "childStep1:e1",
        "stepA:e1",
      ]);

      // 2. Scope exit unwinds an unconsumed child's completed step before terminating it
      undoLog.length = 0;
      const rScope = await engine.workflows.parentWf.execute(
        { id: "sc1", mode: "scope_child" },
        { metadata: undefined },
      );
      assert.equal(rScope.ok, true);
      assert.deepEqual(undoLog, ["childStep1:sc1"]);

      // 3a. sigterm while IN-FLIGHT interrupts wait and unwinds LIFO
      undoLog.length = 0;
      const { handle: liveTermHandle } = await engine.workflows.parentWf.start(
        { id: "term-live", mode: "wait_channel" },
        { metadata: undefined },
      );
      const evLiveTerm = await liveTermHandle.events.ready.wait();
      assert.equal(evLiveTerm.status, "set");
      const liveTermRes = await liveTermHandle.sigterm();
      assert.equal(liveTermRes.status, "terminated");
      const liveTermOut = await liveTermHandle.wait();
      assert.equal(liveTermOut.ok, false);
      assert.equal(liveTermOut.status, "terminated");
      if (liveTermOut.status === "terminated") {
        assert.equal(liveTermOut.reason, "terminated_by_signal");
      }
      assert.deepEqual(undoLog, ["stepB:term-live", "stepA:term-live"]);

      // 3b. sigterm while PASSIVATED replays without re-running forward steps & unwinds LIFO
      undoLog.length = 0;
      const beforeStepA = forwardCounts.stepA ?? 0;
      const beforeStepB = forwardCounts.stepB ?? 0;

      const { handle: passHandle } = await engine.workflows.parentWf.start(
        { id: "term-pass", mode: "wait_channel" },
        { metadata: undefined },
      );
      const evWait = await passHandle.events.ready.wait();
      assert.equal(evWait.status, "set");
      // Wait for passivation (evictAfterSeconds: 0.03)
      await new Promise((r) => setTimeout(r, 80));

      const termRes = await passHandle.sigterm();
      assert.equal(termRes.status, "terminated");
      const passOutcome = await passHandle.wait();
      assert.equal(passOutcome.ok, false);
      assert.equal(passOutcome.status, "terminated");
      if (passOutcome.status === "terminated") {
        assert.equal(passOutcome.reason, "terminated_by_signal");
      }
      assert.deepEqual(undoLog, ["stepB:term-pass", "stepA:term-pass"]);
      assert.equal(forwardCounts.stepA, beforeStepA + 1);
      assert.equal(forwardCounts.stepB, beforeStepB + 1);

      // 4. sigkill skips compensations completely
      undoLog.length = 0;
      const { handle: killHandle } = await engine.workflows.parentWf.start(
        { id: "kill-1", mode: "wait_channel" },
        { metadata: undefined },
      );
      const evKill = await killHandle.events.ready.wait();
      assert.equal(evKill.status, "set");
      const killRes = await killHandle.sigkill();
      assert.equal(killRes.status, "terminated");
      const killOutcome = await killHandle.wait();
      assert.equal(killOutcome.ok, false);
      assert.equal(killOutcome.status, "terminated");
      assert.deepEqual(undoLog, []);
    } finally {
      await engine.shutdown();
    }
  });

  it("supports isolated step compensation primitive plane, nested childWorkflows, halts, and operator compHandle.skip (both halted and running)", async () => {
    const schemaName = "slice4_comp_plane_and_skip";
    const driver = createPgliteDriver({ db, schemaName });

    const earlierUndos: string[] = [];
    let failOnRestartRun = true;

    const earlierStep = defineStep({
      name: "earlierStep",
      args: z.object({ id: z.string() }),
      result: z.object({ ok: z.boolean() }),
      async execute() {
        return { ok: true };
      },
      compensation: {
        result: z.object({ ok: z.boolean() }),
        async undo(ctx) {
          earlierUndos.push(ctx.args.id);
          return { ok: true };
        },
      },
    });

    const cleanupChild = defineWorkflow({
      name: "comp-cleanup-child",
      args: z.object({ ticket: z.string() }),
      metadata: z.undefined(),
      result: z.object({ cleanedTicket: z.string() }),
      async execute(ctx) {
        return { cleanedTicket: `cleaned:${ctx.args.ticket}` };
      },
    });

    const interactiveStep = defineStep({
      name: "interactiveRefund",
      args: z.object({
        id: z.string(),
        mode: z.enum([
          "interactive",
          "halt_then_skip",
          "running_skip",
          "halt_then_restart",
        ]),
      }),
      result: z.object({ paymentId: z.string() }),
      async execute(ctx) {
        return { paymentId: `pay-${ctx.args.id}` };
      },
      compensation: {
        result: z.object({ note: z.string() }),
        attributes: {
          phase: z.string(),
        },
        streams: {
          log: z.object({ msg: z.string() }),
        },
        events: {
          waitingAck: true,
        },
        channels: {
          ack: z.object({ approver: z.string() }),
        },
        childWorkflows: {
          cleanupChild,
        },
        async undo(ctx) {
          if (ctx.args.mode === "halt_then_skip") {
            throw new Error("refund gateway 503");
          }
          if (ctx.args.mode === "halt_then_restart") {
            if (failOnRestartRun) {
              throw new Error("transient outage before restart");
            }
            return { note: `recovered:${ctx.args.id}` };
          }
          ctx.attributes.phase.set("cleaning");
          ctx.streams.log.write({ msg: `start:${ctx.args.id}` });
          const childRes = await ctx.childWorkflows.cleanupChild(
            { ticket: ctx.args.id },
            { metadata: undefined },
          );
          assert.equal(childRes.ok, true);
          ctx.events.waitingAck.set();
          const ack = await ctx.channels.ack.receive();
          const cleaned = childRes.ok ? childRes.result.cleanedTicket : "";
          return { note: `${cleaned}:by:${ack.approver}` };
        },
      },
    });

    const wf = defineWorkflow({
      name: "comp-plane-wf",
      args: z.object({
        id: z.string(),
        mode: z.enum([
          "interactive",
          "halt_then_skip",
          "running_skip",
          "halt_then_restart",
        ]),
      }),
      metadata: z.undefined(),
      result: z.object({ ok: z.boolean() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `cp:${id.id}`,
      },
      errors: {
        BOOM: true,
      },
      steps: { earlierStep, interactiveStep },
      async execute(ctx) {
        await ctx.steps.earlierStep({ id: ctx.args.id });
        await ctx.steps.interactiveStep({
          id: ctx.args.id,
          mode: ctx.args.mode,
        });
        throw ctx.errors.BOOM("trigger comp block");
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 25 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      // 1. Interactive compensation block with primitive plane + nested childWorkflow
      const { handle: h1 } = await engine.workflows.wf.start(
        { id: "int-1", mode: "interactive" },
        { metadata: undefined },
      );

      let compHandle1:
        | ReturnType<typeof h1.compensations.steps.interactiveStep.get>
        | undefined;
      await waitUntil(async () => {
        const list = await h1.compensations.steps.interactiveStep.find();
        if (list.length > 0) {
          compHandle1 = list[0];
          return true;
        }
        return false;
      });
      assert.ok(compHandle1);

      const ev = await compHandle1.events.waitingAck.wait();
      assert.equal(ev.status, "set");
      const attr = await compHandle1.attributes.phase.get();
      assert.equal(attr.ok, true);
      if (attr.ok) assert.equal(attr.value, "cleaning");
      const streamItem = await compHandle1.streams.log.read(0);
      assert.equal(streamItem.ok, true);
      if (streamItem.ok) assert.deepEqual(streamItem.data, { msg: "start:int-1" });

      const compChildren = await compHandle1.childWorkflows.cleanupChild.find({
        fields: { status: true, result: true },
      });
      assert.equal(compChildren.length, 1);
      assert.equal(compChildren[0]?.row.status, "completed");
      assert.deepEqual(compChildren[0]?.row.result, {
        cleanedTicket: "cleaned:int-1",
      });

      const sendRes = await compHandle1.channels.ack.send({
        approver: "alice",
      });
      assert.equal(sendRes.ok, true);

      const out1 = await h1.wait();
      assert.equal(out1.ok, false);
      assert.equal(out1.status, "failed");

      const row1 = await compHandle1.fetchRow();
      assert.equal(row1?.status, "completed");
      assert.deepEqual(row1?.result, { note: "cleaned:int-1:by:alice" });
      assert.deepEqual(earlierUndos, ["int-1"]);

      // 2. Halted compensation block -> operator skip() unblocks LIFO unwind
      const { handle: h2 } = await engine.workflows.wf.start(
        { id: "halt-1", mode: "halt_then_skip" },
        { metadata: undefined },
      );

      let compHandle2:
        | ReturnType<typeof h2.compensations.steps.interactiveStep.get>
        | undefined;
      await waitUntil(async () => {
        const list = await h2.compensations.steps.interactiveStep.find({
          fields: { status: true },
        });
        if (list[0]?.row.status === "halted") {
          compHandle2 = list[0];
          return true;
        }
        return false;
      });
      assert.ok(compHandle2);

      const haltCount = await compHandle2.halts.count();
      assert.equal(haltCount, 1);

      const skipRes2 = await compHandle2.skip({ note: "skipped-by-ops" });
      assert.deepEqual(skipRes2, { status: "skipped" });

      const out2 = await h2.wait();
      assert.equal(out2.ok, false);
      assert.equal(out2.status, "failed");

      const row2 = await compHandle2.fetchRow();
      assert.equal(row2?.status, "skipped");
      assert.deepEqual(row2?.result, { note: "skipped-by-ops" });

      const haltsAfterSkip = await compHandle2.halts.find({
        fields: { status: true },
      });
      assert.equal(haltsAfterSkip[0]?.row.status, "skipped");
      assert.deepEqual(earlierUndos, ["int-1", "halt-1"]);

      // Second skip returns already_terminal
      const dupSkip = await compHandle2.skip({ note: "too-late" });
      assert.deepEqual(dupSkip, {
        status: "already_terminal",
        current: "skipped",
      });

      // 3. Skip while compensation block is actively running (blocked on channel)
      const { handle: h3 } = await engine.workflows.wf.start(
        { id: "run-skip-1", mode: "running_skip" },
        { metadata: undefined },
      );
      let compHandle3:
        | ReturnType<typeof h3.compensations.steps.interactiveStep.get>
        | undefined;
      await waitUntil(async () => {
        const list = await h3.compensations.steps.interactiveStep.find();
        if (list.length > 0) {
          compHandle3 = list[0];
          return true;
        }
        return false;
      });
      assert.ok(compHandle3);
      await compHandle3.events.waitingAck.wait();

      const skipRunning = await compHandle3.skip({ note: "skipped-in-flight" });
      assert.deepEqual(skipRunning, { status: "skipped" });

      const out3 = await h3.wait();
      assert.equal(out3.ok, false);
      assert.equal(out3.status, "failed");
      const row3 = await compHandle3.fetchRow();
      assert.equal(row3?.status, "skipped");
      assert.deepEqual(row3?.result, { note: "skipped-in-flight" });
      assert.deepEqual(earlierUndos, ["int-1", "halt-1", "run-skip-1"]);

      // 4. Halted compensation block recovers automatically on engine restart
      const { handle: h4 } = await engine.workflows.wf.start(
        { id: "restart-1", mode: "halt_then_restart" },
        { metadata: undefined },
      );
      let compHandle4:
        | ReturnType<typeof h4.compensations.steps.interactiveStep.get>
        | undefined;
      await waitUntil(async () => {
        const list = await h4.compensations.steps.interactiveStep.find({
          fields: { status: true },
        });
        if (list[0]?.row.status === "halted") {
          compHandle4 = list[0];
          return true;
        }
        return false;
      });
      assert.ok(compHandle4);

      await engine.shutdown();
      failOnRestartRun = false;

      const engine2 = new WorkflowEngine({
        driver,
        workflows: { wf },
        polling: { workflowPollIntervalMs: 25, channelPollIntervalMs: 25 },
        gcIntervalSeconds: null,
      });
      await engine2.start();
      try {
        const h4Re = engine2.workflows.wf.get({ id: "restart-1" });
        const out4 = await h4Re.wait();
        assert.equal(out4.ok, false);
        assert.equal(out4.status, "failed");

        const compRows4 = await h4Re.compensations.steps.interactiveStep.find({
          fields: { status: true, result: true },
        });
        assert.equal(compRows4.length, 1);
        assert.equal(compRows4[0]?.row.status, "completed");
        assert.deepEqual(compRows4[0]?.row.result, {
          note: "recovered:restart-1",
        });
        assert.deepEqual(earlierUndos, [
          "int-1",
          "halt-1",
          "run-skip-1",
          "restart-1",
        ]);
      } finally {
        await engine2.shutdown();
      }
    } finally {
      await engine.shutdown();
    }
  });

  it("supports forward requests: priority ordering, handler retries & manual escalation, adoptSession resolve, operator escalateToManual, timeout, and scope_exit cancel", async () => {
    const schemaName = "slice4_forward_requests";
    const driver = createPgliteDriver({ db, schemaName });

    const approveReq = defineRequest({
      name: "approvePayment",
      payload: z.object({
        key: z.string(),
        behavior: z.enum([
          "succeed",
          "retry_once",
          "manual_err",
          "hang_for_ops",
          "hang_timeout",
        ]),
      }),
      response: z.object({ approvalCode: z.string() }),
      errors: {
        rateLimited: true,
        fraudFlag: z.object({ score: z.number() }),
      },
    });

    const wf = defineWorkflow({
      name: "req-forward-wf",
      args: z.object({
        id: z.string(),
        priority: z.number().optional(),
        behavior: z.enum([
          "succeed",
          "retry_once",
          "manual_err",
          "hang_for_ops",
          "hang_timeout",
          "scope_exit",
        ]),
      }),
      metadata: z.undefined(),
      result: z.object({
        status: z.string(),
        code: z.string().optional(),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `rf:${id.id}`,
      },
      evictAfterSeconds: 0.03,
      requests: { approveReq },
      async execute(ctx) {
        if (ctx.args.behavior === "hang_timeout") {
          const res = await ctx.requests.approveReq(
            { key: ctx.args.id, behavior: "hang_timeout" },
            { timeout: 0.06 },
          );
          return {
            status: res.ok ? "resolved" : res.status,
            code: res.ok ? res.result.approvalCode : undefined,
          };
        }

        if (ctx.args.behavior === "scope_exit") {
          await ctx.scope(
            "req-scope",
            {
              req: ctx.requests.approveReq({
                key: ctx.args.id,
                behavior: "hang_timeout",
              }),
            },
            async (s) => {
              await s.sleep(0.05);
            },
          );
          return { status: "scope_done" };
        }

        const res =
          ctx.args.priority !== undefined
            ? await ctx.requests.approveReq(
                { key: ctx.args.id, behavior: ctx.args.behavior },
                { priority: ctx.args.priority },
              )
            : await ctx.requests.approveReq({
                key: ctx.args.id,
                behavior: ctx.args.behavior,
              });
        return {
          status: "resolved",
          code: res.approvalCode,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      polling: { workflowPollIntervalMs: 20, channelPollIntervalMs: 20 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      // 1. Priority ordering (priority 10 before priority 0, then FIFO created_at)
      const claimOrder: string[] = [];
      const hLow1 = (
        await engine.workflows.wf.start(
          { id: "p-low-1", priority: 0, behavior: "succeed" },
          { metadata: undefined },
        )
      ).handle;
      await new Promise((r) => setTimeout(r, 15));
      const hHigh = (
        await engine.workflows.wf.start(
          { id: "p-high", priority: 10, behavior: "succeed" },
          { metadata: undefined },
        )
      ).handle;
      await new Promise((r) => setTimeout(r, 15));
      const hLow2 = (
        await engine.workflows.wf.start(
          { id: "p-low-2", priority: 0, behavior: "succeed" },
          { metadata: undefined },
        )
      ).handle;

      await waitUntil(async () => {
        const cnt = await engine.requests.approvePayment.count((r) =>
          eq(r.status, "pending"),
        );
        return cnt === 3;
      });

      const retryCounters = new Map<string, number>();
      let opsHangStarted = false;
      let opsHangAborted = false;

      const unsub = engine.requests.approvePayment.registerHandler(
        async (ctx) => {
          const { key, behavior } = ctx.payload;
          if (behavior === "succeed") {
            claimOrder.push(key);
            return { approvalCode: `OK:${key}` };
          }
          if (behavior === "retry_once") {
            const n = (retryCounters.get(key) ?? 0) + 1;
            retryCounters.set(key, n);
            if (n === 1) {
              throw ctx.errors.rateLimited("slow down", { manual: false });
            }
            return { approvalCode: `RETRIED:${key}` };
          }
          if (behavior === "manual_err") {
            throw ctx.errors.fraudFlag(
              "suspected fraud",
              { score: 97 },
              { manual: true },
            );
          }
          if (behavior === "hang_for_ops") {
            opsHangStarted = true;
            try {
              await sleepAbortable(5000, ctx.signal);
            } catch (err) {
              opsHangAborted = ctx.signal.aborted;
              throw err;
            }
            return { approvalCode: "UNREACHABLE" };
          }
          await sleepAbortable(5000, ctx.signal);
          return { approvalCode: "UNREACHABLE" };
        },
        {
          maxConcurrent: 1,
          retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        },
      );

      try {
        const [oLow1, oHigh, oLow2] = await Promise.all([
          hLow1.wait(),
          hHigh.wait(),
          hLow2.wait(),
        ]);
        assert.equal(oLow1.ok, true);
        assert.equal(oHigh.ok, true);
        assert.equal(oLow2.ok, true);
        assert.deepEqual(claimOrder, ["p-high", "p-low-1", "p-low-2"]);

        // 2. Retry with { manual: false } succeeds on attempt 2
        const retryOut = await engine.workflows.wf.execute(
          { id: "r-retry", behavior: "retry_once" },
          { metadata: undefined },
        );
        assert.equal(retryOut.ok, true);
        if (retryOut.ok) assert.equal(retryOut.data.code, "RETRIED:r-retry");

        const retriedReqs = await engine.requests.approvePayment.find((r) =>
          eq(r.payload.key, "r-retry"),
        );
        assert.equal(retriedReqs.length, 1);
        const retryAttCount = await retriedReqs[0]!.attempts.count();
        assert.equal(retryAttCount, 2);
        const att1 = await retriedReqs[0]!.attempts.get(1).fetchRow();
        assert.equal(att1?.status, "failed");
        assert.equal(att1?.error?.code, "rateLimited");
        assert.equal(att1?.manual, false);

        // 3. Handler throws { manual: true } -> parks at manual -> adoptSession atomic resolve!
        const { handle: hManual } = await engine.workflows.wf.start(
          { id: "r-manual", behavior: "manual_err" },
          { metadata: undefined },
        );

        let manualReq:
          | ReturnType<typeof engine.requests.approvePayment.get>
          | undefined;
        await waitUntil(async () => {
          const list = await engine.requests.approvePayment.find(
            (r) => eq(r.payload.key, "r-manual"),
            { fields: { status: true, manualAt: true } },
          );
          if (list[0]?.row.status === "manual") {
            manualReq = list[0];
            return true;
          }
          return false;
        });
        assert.ok(manualReq);
        const manualAtt = await manualReq.attempts.get(1).fetchRow();
        assert.equal(manualAtt?.error?.code, "fraudFlag");
        assert.equal(manualAtt?.manual, true);
        if (manualAtt?.error?.code === "fraudFlag") {
          assert.deepEqual(manualAtt.error.details, {
            ok: true,
            status: "serialized",
            result: { score: 97 },
          });
        }

        // Atomic resolve via adoptSession alongside a domain table write
        await db.exec(
          `CREATE TABLE IF NOT EXISTS "${schemaName}".domain_audit (req_id TEXT PRIMARY KEY, note TEXT NOT NULL)`,
        );
        await db.transaction(async (foreignTx) => {
          const adopted = engine.adoptSession(foreignTx);
          await foreignTx.query(
            `INSERT INTO "${schemaName}".domain_audit (req_id, note) VALUES ($1, $2)`,
            [manualReq!.id, "ops-approved"],
          );
          const resOutcome = await adopted.requests.approvePayment
            .get(manualReq!.id)
            .resolve({ approvalCode: "OPS:97" });
          assert.deepEqual(resOutcome, { status: "resolved" });
        });

        const manualWfOut = await hManual.wait();
        assert.equal(manualWfOut.ok, true);
        if (manualWfOut.ok) {
          assert.equal(manualWfOut.data.code, "OPS:97");
        }
        const dupResolve = await manualReq.resolve({ approvalCode: "DUP" });
        assert.deepEqual(dupResolve, {
          status: "already_terminal",
          current: "resolved",
        });

        // 4. Operator escalateToManual aborts in-flight handler and parks at manual
        const { handle: hOps } = await engine.workflows.wf.start(
          { id: "r-ops", behavior: "hang_for_ops" },
          { metadata: undefined },
        );
        await waitUntil(() => opsHangStarted);

        const opsReqs = await engine.requests.approvePayment.find((r) =>
          eq(r.payload.key, "r-ops"),
        );
        assert.equal(opsReqs.length, 1);
        const escOutcome = await opsReqs[0]!.escalateToManual({
          code: "fraudFlag",
          message: "operator intervened",
          details: { score: 80 },
        });
        assert.deepEqual(escOutcome, { status: "manual" });
        await waitUntil(() => opsHangAborted);

        const opsRow = await opsReqs[0]!.fetchRow();
        assert.equal(opsRow?.status, "manual");
        const opsResolved = await opsReqs[0]!.resolve({
          approvalCode: "OPS:ESC",
        });
        assert.deepEqual(opsResolved, { status: "resolved" });
        const opsWfOut = await hOps.wait();
        assert.equal(opsWfOut.ok, true);
        if (opsWfOut.ok) assert.equal(opsWfOut.data.code, "OPS:ESC");

        // 5. Call-site timeout cancels request with cancelledReason: "timeout"
        const toOut = await engine.workflows.wf.execute(
          { id: "r-timeout", behavior: "hang_timeout" },
          { metadata: undefined },
        );
        assert.equal(toOut.ok, true);
        if (toOut.ok) assert.equal(toOut.data.status, "timeout");
        const toReqs = await engine.requests.approvePayment.find(
          (r) => eq(r.payload.key, "r-timeout"),
          { fields: { status: true, cancelledReason: true } },
        );
        assert.equal(toReqs[0]?.row.status, "cancelled");
        assert.equal(toReqs[0]?.row.cancelledReason, "timeout");
        const lateResolve = await toReqs[0]!.resolve({ approvalCode: "LATE" });
        assert.deepEqual(lateResolve, {
          status: "already_terminal",
          current: "cancelled",
        });

        // 6. Unconsumed request on scope exit cancels with cancelledReason: "scope_exit"
        const scOut = await engine.workflows.wf.execute(
          { id: "r-scope", behavior: "scope_exit" },
          { metadata: undefined },
        );
        assert.equal(scOut.ok, true);
        const scReqs = await engine.requests.approvePayment.find(
          (r) => eq(r.payload.key, "r-scope"),
          { fields: { status: true, cancelledReason: true } },
        );
        assert.equal(scReqs[0]?.row.status, "cancelled");
        assert.equal(scReqs[0]?.row.cancelledReason, "scope_exit");
      } finally {
        unsub();
      }
    } finally {
      await engine.shutdown();
    }
  });

  it("supports request compensations: 0-attempt skip, eager compensation on cancelled attempt, LIFO unwind with steps, retries/manual escalation, and operator skip/escalateToManual", async () => {
    const schemaName = "slice4_request_compensations";
    const driver = createPgliteDriver({ db, schemaName });

    const lifoLog: string[] = [];

    const seatReq = defineRequest({
      name: "reserveSeat",
      payload: z.object({
        tag: z.string(),
        mode: z.enum(["hang", "ok", "comp_manual", "comp_ops_escalate"]),
      }),
      response: z.object({ seatId: z.string() }),
      errors: {
        soldOut: true,
      },
      compensation: {
        result: z.object({ released: z.boolean() }),
        errors: {
          seatLockBusy: z.object({ lockId: z.string() }),
        },
      },
    });

    const stepBefore = defineStep({
      name: "stepBeforeSeat",
      args: z.object({ tag: z.string() }),
      result: z.object({ ok: z.boolean() }),
      async execute() {
        return { ok: true };
      },
      compensation: {
        result: z.object({ ok: z.boolean() }),
        async undo(ctx) {
          lifoLog.push(`stepBefore:${ctx.args.tag}`);
          return { ok: true };
        },
      },
    });

    const wf = defineWorkflow({
      name: "seat-booking-wf",
      args: z.object({
        id: z.string(),
        mode: z.enum([
          "zero_attempt_timeout",
          "eager_cancelled",
          "lifo_manual_skip",
          "ops_escalate_comp",
        ]),
      }),
      metadata: z.undefined(),
      result: z.object({ status: z.string() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `seat:${id.id}`,
      },
      evictAfterSeconds: 0.03,
      errors: {
        BOOKING_FAILED: true,
      },
      steps: { stepBefore },
      requests: { seatReq },
      async execute(ctx) {
        if (ctx.args.mode === "zero_attempt_timeout") {
          const r = await ctx.requests.seatReq(
            { tag: ctx.args.id, mode: "hang" },
            { timeout: 0.05 },
          );
          return { status: r.ok ? "ok" : r.status };
        }

        if (ctx.args.mode === "eager_cancelled") {
          const r = await ctx.requests.seatReq(
            { tag: ctx.args.id, mode: "hang" },
            { timeout: 0.08 },
          );
          return { status: r.ok ? "ok" : r.status };
        }

        await ctx.steps.stepBefore({ tag: ctx.args.id });
        const seatMode =
          ctx.args.mode === "lifo_manual_skip"
            ? "comp_manual"
            : "comp_ops_escalate";
        await ctx.requests.seatReq({ tag: ctx.args.id, mode: seatMode });
        throw ctx.errors.BOOKING_FAILED("payment declined");
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      polling: { workflowPollIntervalMs: 20, channelPollIntervalMs: 20 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      // 1. 0-attempt timeout -> NO compensation created
      const zeroOut = await engine.workflows.wf.execute(
        { id: "zero-1", mode: "zero_attempt_timeout" },
        { metadata: undefined },
      );
      assert.equal(zeroOut.ok, true);
      if (zeroOut.ok) assert.equal(zeroOut.data.status, "timeout");
      const zeroCompCount =
        await engine.compensations.requests.reserveSeat.count();
      assert.equal(zeroCompCount, 0);

      // Register forward + compensation handlers
      const compObservations: {
        tag: string;
        forwardStatus: string;
        forwardReason?: string;
        forwardSeat?: string;
        forwardAttemptCount: number;
      }[] = [];
      const compTryCounts = new Map<string, number>();
      let opsCompStarted = false;
      let opsCompAborted = false;

      const unsub = engine.requests.reserveSeat.registerHandler(
        async (ctx) => {
          if (ctx.payload.mode === "hang") {
            await sleepAbortable(5000, ctx.signal);
            return { seatId: "UNREACHABLE" };
          }
          return { seatId: `SEAT-${ctx.payload.tag}` };
        },
        {
          compensation: {
            retryPolicy: {
              intervalSeconds: 0.02,
              backoffRate: 1,
              maxAttempts: 3,
            },
            async handler(ctx) {
              const fwdAttempts = await ctx.forward.attempts.count();
              compObservations.push({
                tag: ctx.payload.tag,
                forwardStatus: ctx.forward.status,
                forwardReason:
                  ctx.forward.status === "cancelled"
                    ? ctx.forward.reason
                    : undefined,
                forwardSeat:
                  ctx.forward.status === "completed"
                    ? ctx.forward.response.seatId
                    : undefined,
                forwardAttemptCount: fwdAttempts,
              });

              if (ctx.payload.mode === "comp_manual") {
                const tries = (compTryCounts.get(ctx.payload.tag) ?? 0) + 1;
                compTryCounts.set(ctx.payload.tag, tries);
                if (tries === 1) {
                  throw ctx.errors.seatLockBusy(
                    "transient lock",
                    { lockId: "L-1" },
                    { manual: false },
                  );
                }
                lifoLog.push(`reqCompManual:${ctx.payload.tag}`);
                throw ctx.errors.seatLockBusy(
                  "stuck lock",
                  { lockId: "L-7" },
                  { manual: true },
                );
              }

              if (ctx.payload.mode === "comp_ops_escalate") {
                opsCompStarted = true;
                try {
                  await sleepAbortable(5000, ctx.signal);
                } catch (err) {
                  opsCompAborted = ctx.signal.aborted;
                  throw err;
                }
                return { released: true };
              }

              return { released: true };
            },
          },
        },
      );

      try {
        // 2. Cancelled after 1 attempt -> eager request compensation runs with ctx.forward.status === "cancelled"
        const eagerOut = await engine.workflows.wf.execute(
          { id: "eager-req-1", mode: "eager_cancelled" },
          { metadata: undefined },
        );
        assert.equal(eagerOut.ok, true);
        if (eagerOut.ok) assert.equal(eagerOut.data.status, "timeout");

        const eagerObs = compObservations.find((o) => o.tag === "eager-req-1");
        assert.deepEqual(eagerObs, {
          tag: "eager-req-1",
          forwardStatus: "cancelled",
          forwardReason: "timeout",
          forwardSeat: undefined,
          forwardAttemptCount: 1,
        });

        // 3. Completed request + workflow failure -> LIFO unwind (req comp -> stepBefore),
        //    comp retries once, escalates to manual, operator skips via wfHandle.compensations.requests
        const { handle: hLifo } = await engine.workflows.wf.start(
          { id: "lifo-1", mode: "lifo_manual_skip" },
          { metadata: undefined },
        );

        let compHandle:
          | ReturnType<typeof hLifo.compensations.requests.seatReq.get>
          | undefined;
        await waitUntil(async () => {
          const list = await hLifo.compensations.requests.seatReq.find({
            fields: { status: true },
          });
          if (list[0]?.row.status === "manual") {
            compHandle = list[0];
            return true;
          }
          return false;
        });
        assert.ok(compHandle);

        // Verify via reqHandle.compensation as well
        const lifoReqs = await engine.requests.reserveSeat.find((r) =>
          eq(r.payload.tag, "lifo-1"),
        );
        assert.equal(lifoReqs.length, 1);
        const viaReqRow = await lifoReqs[0]!.compensation.fetchRow();
        assert.equal(viaReqRow?.status, "manual");

        const compAttCount = await compHandle.attempts.count();
        assert.equal(compAttCount, 2);
        const compAtt2 = await compHandle.attempts.get(2).fetchRow();
        assert.equal(compAtt2?.error?.code, "seatLockBusy");
        assert.equal(compAtt2?.manual, true);
        if (compAtt2?.error?.code === "seatLockBusy") {
          assert.deepEqual(compAtt2.error.details, {
            ok: true,
            status: "serialized",
            result: { lockId: "L-7" },
          });
        }

        // stepBefore must NOT have run yet (strict LIFO waits for reqComp to settle!)
        assert.deepEqual(lifoLog, ["reqCompManual:lifo-1"]);

        const skipRes = await compHandle.skip({ released: true });
        assert.deepEqual(skipRes, { status: "skipped" });

        const lifoOut = await hLifo.wait();
        assert.equal(lifoOut.ok, false);
        assert.equal(lifoOut.status, "failed");

        assert.deepEqual(lifoLog, [
          "reqCompManual:lifo-1",
          "stepBefore:lifo-1",
        ]);
        const finalCompRow = await compHandle.fetchRow();
        assert.equal(finalCompRow?.status, "skipped");
        assert.deepEqual(finalCompRow?.result, { released: true });

        // Forward info seen by compensation handler had status === "completed" + response
        const lifoObs = compObservations.find((o) => o.tag === "lifo-1");
        assert.deepEqual(lifoObs, {
          tag: "lifo-1",
          forwardStatus: "completed",
          forwardReason: undefined,
          forwardSeat: "SEAT-lifo-1",
          forwardAttemptCount: 1,
        });

        // 4. Operator reqHandle.compensation.escalateToManual aborts running comp handler, then skip finishes
        const { handle: hEsc } = await engine.workflows.wf.start(
          { id: "esc-comp-1", mode: "ops_escalate_comp" },
          { metadata: undefined },
        );
        await waitUntil(() => opsCompStarted);

        const escReqs = await engine.requests.reserveSeat.find((r) =>
          eq(r.payload.tag, "esc-comp-1"),
        );
        assert.equal(escReqs.length, 1);
        const compEscOutcome =
          await escReqs[0]!.compensation.escalateToManual({
            message: "halt comp for ops",
            type: "OperatorHold",
          });
        assert.deepEqual(compEscOutcome, { status: "manual" });
        await waitUntil(() => opsCompAborted);

        const skipEsc = await escReqs[0]!.compensation.skip({
          released: false,
        });
        assert.deepEqual(skipEsc, { status: "skipped" });

        const escWfOut = await hEsc.wait();
        assert.equal(escWfOut.ok, false);
        assert.equal(escWfOut.status, "failed");
      } finally {
        unsub();
      }
    } finally {
      await engine.shutdown();
    }
  });
});
