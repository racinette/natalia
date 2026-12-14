import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import {
  PASSIVATION_WAIT_MS,
  done,
  engineOptions,
  gate,
  idArgs,
  identityById,
  pause,
  sagaLog,
  sleepAbortable,
  undoableStep,
} from "./compensation-fixtures";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

export function terminationScenarios(target: ConformanceTarget): void {
  scenarios(target, "Step compensation: sigterm and sigkill", (scenario) => {
    scenario("sigterm unwinds the completed steps of a running workflow in reverse order", async (driver) => {
      const log = sagaLog();
      const first = undoableStep("conf-compensation-sigterm-first", log);
      const second = undoableStep("conf-compensation-sigterm-second", log);
      const wf = defineWorkflow({
        name: "conf-compensation-sigterm",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sigterm"),
        channels: { gate },
        events: { ready: true },
        steps: { first, second },
        async execute(ctx) {
          await ctx.steps.first({ label: "a" });
          await ctx.steps.second({ label: "b" });
          ctx.events.ready.set();
          await ctx.channels.gate.receive();
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await handle.events.ready.wait();
        assert.deepEqual(await handle.sigterm(), { status: "terminated" });
        assert.deepEqual(await handle.wait(), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(log.undone, ["b", "a"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigterm unwinds a passivated workflow without running its steps again", async (driver) => {
      const log = sagaLog();
      const first = undoableStep("conf-compensation-sigterm-evicted-first", log);
      const second = undoableStep("conf-compensation-sigterm-evicted-second", log);
      const wf = defineWorkflow({
        name: "conf-compensation-sigterm-evicted",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sigterm-evicted"),
        evictAfterSeconds: 0.03,
        channels: { gate },
        events: { ready: true },
        steps: { first, second },
        async execute(ctx) {
          await ctx.steps.first({ label: "a" });
          await ctx.steps.second({ label: "b" });
          ctx.events.ready.set();
          await ctx.channels.gate.receive();
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await handle.events.ready.wait();
        // Passivation is not observable from outside, so give it time to happen.
        await pause(PASSIVATION_WAIT_MS);
        assert.deepEqual(await handle.sigterm(), { status: "terminated" });
        assert.deepEqual(await handle.wait(), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(log.undone, ["b", "a"]);
        assert.deepEqual(log.ran, ["a", "b"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigterm compensates a step whose attempt was still in flight, as cancelled by the workflow ending", async (driver) => {
      const seen: unknown[] = [];
      let started = false;
      const slow = defineStep({
        name: "conf-compensation-sigterm-inflight-slow",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute(ctx) {
          started = true;
          await sleepAbortable(3000, ctx.signal);
          return { ok: true };
        },
        compensation: {
          result: z.void(),
          async undo(ctx) {
            seen.push({
              label: ctx.args.label,
              status: ctx.info.status,
              reason: ctx.info.status === "cancelled" ? ctx.info.reason : null,
              attempts: (await ctx.info.attempts.find()).map((attempt) => ({
                status: attempt.status,
                cancelReason: attempt.cancelReason,
              })),
            });
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-sigterm-inflight",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sigterm-inflight"),
        steps: { slow },
        async execute(ctx) {
          await ctx.steps.slow({ label: "a" });
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await eventually(() => (started ? true : undefined));
        assert.deepEqual(await handle.sigterm(), { status: "terminated" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "terminated");
        assert.deepEqual(seen, [
          {
            label: "a",
            status: "cancelled",
            reason: "workflow_ended",
            // The attempt in flight ends with the workflow.
            attempts: [{ status: "cancelled", cancelReason: "workflow_ended" }],
          },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigkill terminates a workflow without compensating", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-sigkill-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-sigkill",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sigkill"),
        channels: { gate },
        events: { ready: true },
        steps: { reserve },
        async execute(ctx) {
          await ctx.steps.reserve({ label: "a" });
          ctx.events.ready.set();
          await ctx.channels.gate.receive();
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await handle.events.ready.wait();
        assert.deepEqual(await handle.sigkill(), { status: "terminated" });
        assert.deepEqual(await handle.wait(), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(log.undone, []);
        assert.equal(await handle.compensations.steps.reserve.count(), 0);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigterm of a halted workflow compensates its steps and abandons the halt", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-sigterm-halted-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-sigterm-halted",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sigterm-halted"),
        steps: { reserve },
        async execute(ctx) {
          await ctx.steps.reserve({ label: "a" });
          throw new TypeError("bug in the workflow body");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "halted" ? true : undefined;
        });
        assert.deepEqual(await handle.sigterm(), { status: "terminated" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.deepEqual(result, {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(log.undone, ["a"]);
        const halts = await handle.halts.find({ fields: { status: true } });
        assert.deepEqual(
          halts.map((halt) => halt.row.status),
          ["abandoned"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigkill of a halted workflow does not compensate", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-sigkill-halted-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-sigkill-halted",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sigkill-halted"),
        steps: { reserve },
        async execute(ctx) {
          await ctx.steps.reserve({ label: "a" });
          throw new TypeError("bug in the workflow body");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "halted" ? true : undefined;
        });
        assert.deepEqual(await handle.sigkill(), { status: "terminated" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "terminated");
        assert.deepEqual(log.undone, []);
        const halts = await handle.halts.find({ fields: { status: true } });
        assert.deepEqual(
          halts.map((halt) => halt.row.status),
          ["abandoned"],
        );
      } finally {
        await engine.shutdown();
      }
    });
  });
}
