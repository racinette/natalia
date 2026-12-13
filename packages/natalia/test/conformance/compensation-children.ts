import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineWorkflow } from "../../src";
import {
  done,
  engineOptions,
  gate,
  idArgs,
  identityById,
  sagaLog,
  undoableStep,
} from "./compensation-fixtures";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

export function childSagaScenarios(target: ConformanceTarget): void {
  scenarios(target, "Step compensation: child sagas", (scenario) => {
    scenario("unwinds a completed child's steps in order with the parent's when the parent fails", async (driver) => {
      const log = sagaLog();
      const before = undoableStep("conf-compensation-child-lifo-before", log);
      const after = undoableStep("conf-compensation-child-lifo-after", log);
      const childFirst = undoableStep("conf-compensation-child-lifo-child-first", log);
      const childSecond = undoableStep("conf-compensation-child-lifo-child-second", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-lifo-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        steps: { childFirst, childSecond },
        async execute(ctx) {
          await ctx.steps.childFirst({ label: "child-1" });
          await ctx.steps.childSecond({ label: "child-2" });
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-lifo",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-lifo"),
        errors: { Rollback: true },
        steps: { before, after },
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.steps.before({ label: "before" });
          await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
          await ctx.steps.after({ label: "after" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.undone, ["after", "child-2", "child-1", "before"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not unwind a completed child when the parent completes", async (driver) => {
      const log = sagaLog();
      const childStep = undoableStep("conf-compensation-child-success-step", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-success-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        steps: { childStep },
        async execute(ctx) {
          await ctx.steps.childStep({ label: "child-1" });
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-success",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-success"),
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "completed");
        assert.deepEqual(log.ran, ["child-1"]);
        assert.deepEqual(log.undone, []);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a child that fails unwinds its own steps once, before the parent's", async (driver) => {
      const log = sagaLog();
      const before = undoableStep("conf-compensation-child-fails-before", log);
      const childStep = undoableStep("conf-compensation-child-fails-step", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-fails-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        errors: { ChildGaveUp: true },
        steps: { childStep },
        async execute(ctx) {
          await ctx.steps.childStep({ label: "child-1" });
          throw ctx.errors.ChildGaveUp("child gave up");
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-fails",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-fails"),
        errors: { Rollback: z.object({ undoneWhenChildSettled: z.array(z.string()) }) },
        steps: { before },
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.steps.before({ label: "before" });
          const outcome = await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
          if (outcome.ok) return { done: true };
          throw ctx.errors.Rollback(outcome.status, {
            undoneWhenChildSettled: [...log.undone],
          });
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        if (result.status === "failed") {
          assert.equal(result.error.message, "failed");
          // The child had finished unwinding by the time the parent saw it fail.
          assert.deepEqual(result.error.details, { undoneWhenChildSettled: ["child-1"] });
        }
        assert.deepEqual(log.undone, ["child-1", "before"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a child left unconsumed at scope exit is terminated and unwinds its own steps", async (driver) => {
      const log = sagaLog();
      const childStep = undoableStep("conf-compensation-child-scope-step", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-scope-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        steps: { childStep },
        async execute(ctx) {
          await ctx.steps.childStep({ label: "child-1" });
          await ctx.sleep(60);
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-scope",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-scope"),
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.scope(
            "race",
            { child: ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined }) },
            async (sctx) => {
              await sctx.sleep(0.1);
            },
          );
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "completed");
        assert.deepEqual(log.undone, ["child-1"]);
        const handle = engine.workflows.wf.get({ id: "1" });
        const children = await handle.childWorkflows.child.find({ fields: { status: true } });
        assert.deepEqual(
          children.map((found) => found.row.status),
          ["terminated"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigterm of the parent unwinds a completed child's steps with the parent's", async (driver) => {
      const log = sagaLog();
      const before = undoableStep("conf-compensation-child-sigterm-before", log);
      const childStep = undoableStep("conf-compensation-child-sigterm-step", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-sigterm-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        steps: { childStep },
        async execute(ctx) {
          await ctx.steps.childStep({ label: "child-1" });
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-sigterm",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-sigterm"),
        channels: { gate },
        events: { ready: true },
        steps: { before },
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.steps.before({ label: "before" });
          await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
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
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "terminated");
        assert.deepEqual(log.undone, ["child-1", "before"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigterm of the parent unwinds a child that was still running, then the parent", async (driver) => {
      const log = sagaLog();
      const before = undoableStep("conf-compensation-child-running-before", log);
      const childStep = undoableStep("conf-compensation-child-running-step", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-running-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        steps: { childStep },
        async execute(ctx) {
          await ctx.steps.childStep({ label: "child-1" });
          await ctx.sleep(60);
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-running",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-running"),
        steps: { before },
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.steps.before({ label: "before" });
          await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        await eventually(() => (log.ran.includes("child-1") ? true : undefined));
        assert.deepEqual(await handle.sigterm(), { status: "terminated" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "terminated");
        assert.deepEqual(log.undone, ["child-1", "before"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sigkill of the parent does not unwind a completed child", async (driver) => {
      const log = sagaLog();
      const childStep = undoableStep("conf-compensation-child-sigkill-step", log);
      const child = defineWorkflow({
        name: "conf-compensation-child-sigkill-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: done,
        steps: { childStep },
        async execute(ctx) {
          await ctx.steps.childStep({ label: "child-1" });
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-sigkill",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-child-sigkill"),
        channels: { gate },
        events: { ready: true },
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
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
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "terminated");
        assert.deepEqual(log.undone, []);
      } finally {
        await engine.shutdown();
      }
    });
  });
}
