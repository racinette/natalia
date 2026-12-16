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

describe("Slice 4 — Compensations (steps and child sagas)", () => {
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
      polling: { fallbackIntervalMs: 60_000 },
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
      polling: { fallbackIntervalMs: 60_000 },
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
      polling: { fallbackIntervalMs: 60_000 },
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
        polling: { fallbackIntervalMs: 60_000 },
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
});
