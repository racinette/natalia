import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import { eq } from "../../src/search";
import {
  ENGINE_OPTIONS,
  pause,
  rootArgs,
  rootIdentity,
  settled,
  supervisor,
  until,
  withEngine,
  worker,
} from "./child-workflows-support";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

/**
 * Polling too slow to help within a scenario, so a watcher only resolves in
 * time if the driver notifies it of the change.
 */
const CHILD_HALT_WITHOUT_NOTIFICATION =
  "halting a child commits its buffered event without a watch notification";

const NOTIFICATION_ONLY_POLLING = {
  workflowPollIntervalMs: 10_000,
  channelPollIntervalMs: 20,
} as const;

/**
 * Child that waits for `go`, sets its `ready` event and then either halts on
 * an undeclared error (`thenCrash`) or waits for a second `go` to complete.
 */
const signaller = defineWorkflow({
  name: "conf-child-signaller",
  args: z.object({ thenCrash: z.boolean() }),
  metadata: z.undefined(),
  result: z.object({ done: z.boolean() }),
  channels: { go: z.object({}) },
  events: { ready: true },
  async execute(ctx) {
    await ctx.channels.go.receive();
    ctx.events.ready.set();
    if (ctx.args.thenCrash) throw new Error("signaller bug");
    await ctx.channels.go.receive();
    return { done: true };
  },
});

/** Root workflow that awaits one `signaller` child. */
const signallerParent = defineWorkflow({
  name: "conf-child-signaller-parent",
  args: z.object({ id: z.string(), thenCrash: z.boolean() }),
  metadata: z.undefined(),
  result: z.object({ childOk: z.boolean() }),
  identity: rootIdentity("conf-child-signaller-parent"),
  childWorkflows: { signaller },
  async execute(ctx) {
    const child = await ctx.childWorkflows.signaller(
      { thenCrash: ctx.args.thenCrash },
      { metadata: undefined },
    );
    return { childOk: child.ok };
  },
});

export function childWorkflowLifecycleScenarios(target: ConformanceTarget): void {
  scenarios(target, "Child workflows: scopes and channels", (scenario) => {
    scenario("delivers a message the parent sends to a child's channel from a scope", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-relay-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ echoed: z.string() }),
        identity: rootIdentity("conf-child-relay-parent"),
        childWorkflows: { task: worker },
        async execute(ctx) {
          return ctx.scope(
            "relay",
            {
              task: ctx.childWorkflows.task(
                { mode: "await-command", value: "" },
                { metadata: undefined },
              ),
            },
            async (sctx, handles) => {
              handles.task.channels.command.send({ text: "from-parent" });
              const child = await sctx.join(handles.task);
              return { echoed: child.ok ? child.result.value : "child failed" };
            },
          );
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { echoed: "from-parent" },
          });
        },
      );
    });

    scenario("delivers a message an operator sends to a running child's channel", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["await-command"] },
            { metadata: undefined },
          );
          const child = await eventually(async () => {
            const found = await handle.childWorkflows.task.find(({ status }) =>
              eq(status, "running"),
            );
            return found[0];
          });
          await child.channels.command.send({ text: "from-operator" });
          const row = await eventually(async () => {
            const current = await child.fetchRow({
              fields: { status: true, result: true },
            });
            return current?.status === "running" ? undefined : current;
          });
          assert.deepEqual(row, {
            status: "completed",
            result: { value: "from-operator" },
          });
        },
      );
    });

    scenario("terminates a child its scope exits without consuming", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(
            async () => (await tasks.count(({ status }) => eq(status, "running"))) === 1,
          );
          await handle.channels.finish.send({ by: "operator" });
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { finishedBy: "operator" },
          });
          const children = await tasks.find({
            fields: { status: true, result: true, terminatedAt: true },
          });
          assert.equal(children.length, 1);
          assert.equal(children[0]?.row.status, "terminated");
          assert.equal(children[0]?.row.result, null);
          assert.ok(children[0]?.row.terminatedAt instanceof Date);
        },
      );
    });

    scenario("keeps a child that completed before its scope exited as completed", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all[0]?.row.status === "completed";
          });
          await handle.channels.finish.send({ by: "operator" });
          await settled(handle);
          const children = await tasks.find({ fields: { status: true } });
          assert.deepEqual(
            children.map((child) => child.row.status),
            ["completed"],
          );
        },
      );
    });

    scenario("runs no further steps of a child terminated at scope exit", async (driver) => {
      let marks = 0;
      const mark = defineStep({
        name: "conf-child-late-mark",
        args: z.undefined(),
        result: z.object({ marks: z.number() }),
        async execute() {
          marks += 1;
          return { marks };
        },
      });
      const late = defineWorkflow({
        name: "conf-child-late-child",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ marks: z.number() }),
        steps: { mark },
        async execute(ctx) {
          await ctx.sleep(0.15);
          return ctx.steps.mark(undefined);
        },
      });
      const parent = defineWorkflow({
        name: "conf-child-late-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ left: z.boolean() }),
        identity: rootIdentity("conf-child-late-parent"),
        childWorkflows: { late },
        async execute(ctx) {
          return ctx.scope(
            "impatient",
            { late: ctx.childWorkflows.late(undefined, { metadata: undefined }) },
            async (sctx) => {
              await sctx.sleep(0.03);
              return { left: true };
            },
          );
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          await settled(handle);
          // Long enough for the child's sleep to have elapsed had it lived on.
          await pause(300);
          assert.equal(marks, 0);
        },
      );
    });

    scenario("lets a join time out while the child keeps running and can be joined again", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-join-timeout-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ first: z.string(), second: z.string() }),
        identity: rootIdentity("conf-child-join-timeout-parent"),
        childWorkflows: { task: worker },
        async execute(ctx) {
          return ctx.scope(
            "patient",
            {
              task: ctx.childWorkflows.task(
                { mode: "await-command", value: "" },
                { metadata: undefined },
              ),
            },
            async (sctx, handles) => {
              const first = await sctx.join(handles.task, { timeout: 0.05 });
              handles.task.channels.command.send({ text: "after-timeout" });
              const second = await sctx.join(handles.task);
              return {
                first: first.ok ? "completed" : first.status,
                second: second.ok ? second.result.value : second.status,
              };
            },
          );
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { first: "join_timeout", second: "after-timeout" },
          });
        },
      );
    });

    scenario("yields a child's settlement from select", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-select-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ key: z.string(), outcome: z.string() }),
        identity: rootIdentity("conf-child-select-parent"),
        channels: { cancel: z.object({}) },
        childWorkflows: { task: worker },
        async execute(ctx) {
          return ctx.scope(
            "racing",
            {
              task: ctx.childWorkflows.task(
                { mode: "reject", value: "lost" },
                { metadata: undefined },
              ),
            },
            async (sctx, handles) => {
              for await (const event of sctx.select({
                cancel: sctx.channels.cancel.receive(5),
                task: handles.task,
              })) {
                if (event.key === "task") {
                  return {
                    key: event.key,
                    outcome: event.result.ok
                      ? "completed"
                      : `${event.result.status}:${event.result.error.details.reason}`,
                  };
                }
                return { key: event.key, outcome: "cancelled" };
              }
              return { key: "none", outcome: "select ended" };
            },
          );
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { key: "task", outcome: "failed:lost" },
          });
        },
      );
    });

    scenario("does not run a delayed child before its delay has passed", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-delay-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ early: z.string(), late: z.string() }),
        identity: rootIdentity("conf-child-delay-parent"),
        childWorkflows: { task: worker },
        async execute(ctx) {
          return ctx.scope(
            "delayed",
            {
              task: ctx.childWorkflows.task(
                { mode: "echo", value: "eventually" },
                { metadata: undefined, delay: 0.3 },
              ),
            },
            async (sctx, handles) => {
              const early = await sctx.join(handles.task, { timeout: 0.05 });
              const late = await sctx.join(handles.task);
              return {
                early: early.ok ? "completed" : early.status,
                late: late.ok ? late.result.value : late.status,
              };
            },
          );
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { early: "join_timeout", late: "eventually" },
          });
        },
      );
    });
  });

  scenarios(target, "Child workflows: termination and halts", (scenario) => {
    scenario("terminates live children when their parent receives sigterm", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["await-command", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(
            async () => (await tasks.count(({ status }) => eq(status, "running"))) === 2,
          );
          assert.deepEqual(await handle.sigterm(), { status: "terminated" });
          assert.deepEqual(await settled(handle), {
            ok: false,
            status: "terminated",
            reason: "terminated_by_signal",
          });
          const children = await tasks.find({ fields: { status: true } });
          assert.deepEqual(
            children.map((child) => child.row.status),
            ["terminated", "terminated"],
          );
        },
      );
    });

    scenario("terminates live children when their parent receives sigkill", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["await-command", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(
            async () => (await tasks.count(({ status }) => eq(status, "running"))) === 2,
          );
          assert.deepEqual(await handle.sigkill(), { status: "terminated" });
          assert.deepEqual(await settled(handle), {
            ok: false,
            status: "terminated",
            reason: "terminated_by_signal",
          });
          const children = await tasks.find({ fields: { status: true } });
          assert.deepEqual(
            children.map((child) => child.row.status),
            ["terminated", "terminated"],
          );
        },
      );
    });

    scenario("terminates a grandchild when the root receives sigterm", async (driver) => {
      let reached = 0;
      const arrive = defineStep({
        name: "conf-child-deep-arrive",
        args: z.undefined(),
        result: z.object({ reached: z.number() }),
        async execute() {
          reached += 1;
          return { reached };
        },
      });
      let finished = 0;
      const finish = defineStep({
        name: "conf-child-deep-finish",
        args: z.undefined(),
        result: z.object({ finished: z.number() }),
        async execute() {
          finished += 1;
          return { finished };
        },
      });
      const leaf = defineWorkflow({
        name: "conf-child-deep-leaf",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ finished: z.number() }),
        steps: { arrive, finish },
        async execute(ctx) {
          await ctx.steps.arrive(undefined);
          await ctx.sleep(0.15);
          return ctx.steps.finish(undefined);
        },
      });
      const branch = defineWorkflow({
        name: "conf-child-deep-branch",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ leafOk: z.boolean() }),
        childWorkflows: { leaf },
        async execute(ctx) {
          const child = await ctx.childWorkflows.leaf(undefined, {
            metadata: undefined,
          });
          return { leafOk: child.ok };
        },
      });
      const root = defineWorkflow({
        name: "conf-child-deep-root",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ branchOk: z.boolean() }),
        identity: rootIdentity("conf-child-deep-root"),
        childWorkflows: { branch },
        async execute(ctx) {
          const child = await ctx.childWorkflows.branch(undefined, {
            metadata: undefined,
          });
          return { branchOk: child.ok };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { root }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.root.start(
            { id: "r" },
            { metadata: undefined },
          );
          await until(async () => reached === 1);
          await handle.sigterm();
          assert.deepEqual(await settled(handle), {
            ok: false,
            status: "terminated",
            reason: "terminated_by_signal",
          });
          const branches = await handle.childWorkflows.branch.find({
            fields: { status: true },
          });
          assert.deepEqual(
            branches.map((child) => child.row.status),
            ["terminated"],
          );
          // Long enough for the grandchild's sleep to have elapsed had it lived on.
          await pause(300);
          assert.equal(finished, 0);
        },
      );
    });

    scenario("terminates an unfinished child when its parent fails with a declared error", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-abort-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ unreachable: z.boolean() }),
        identity: rootIdentity("conf-child-abort-parent"),
        errors: { Aborted: z.object({ by: z.string() }) },
        channels: { abort: z.object({ by: z.string() }) },
        childWorkflows: { task: worker },
        async execute(ctx) {
          return ctx.scope(
            "abortable",
            {
              task: ctx.childWorkflows.task(
                { mode: "await-command", value: "" },
                { metadata: undefined },
              ),
            },
            async (sctx) => {
              const abort = await sctx.channels.abort.receive();
              throw ctx.errors.Aborted("aborted", { by: abort.by });
            },
          );
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(
            async () => (await tasks.count(({ status }) => eq(status, "running"))) === 1,
          );
          await handle.channels.abort.send({ by: "operator" });
          const outcome = await settled(handle);
          assert.equal(outcome.status, "failed");
          assert.equal(outcome.status === "failed" && outcome.error.code, "Aborted");
          const children = await tasks.find({ fields: { status: true } });
          assert.deepEqual(
            children.map((child) => child.row.status),
            ["terminated"],
          );
        },
      );
    });

    scenario("halts a child that throws an undeclared error while a parent not awaiting it keeps running", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["crash"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all[0]?.row.status === "halted";
          });
          assert.deepEqual(await handle.fetchRow({ fields: { status: true } }), {
            status: "running",
          });
        },
      );
    });

    scenario("finds and counts a halted child by its status", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["crash", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all.some((child) => child.row.status === "halted");
          });
          const halted = await tasks.find(({ status }) => eq(status, "halted"), {
            fields: { status: true, args: true },
          });
          assert.deepEqual(
            halted.map((child) => child.row),
            [{ status: "halted", args: { mode: "crash", value: "crash-0" } }],
          );
          assert.equal(await tasks.count(({ status }) => eq(status, "halted")), 1);
        },
      );
    });

    scenario("halts a parent that awaits a halted child", async (driver) => {
      await withEngine(
        new WorkflowEngine({
          driver,
          workflows: { signallerParent },
          ...ENGINE_OPTIONS,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.signallerParent.start(
            { id: "p", thenCrash: true },
            { metadata: undefined },
          );
          const children = handle.childWorkflows.signaller;
          const child = await eventually(async () => (await children.find())[0]);
          await child.channels.go.send({});
          await until(
            async () => (await child.fetchRow({ fields: { status: true } }))?.status === "halted",
          );
          await until(
            async () => (await handle.fetchRow({ fields: { status: true } }))?.status === "halted",
          );
          const halts = await handle.halts.find(({ status }) => eq(status, "pending"), {
            fields: { status: true, errorMessage: true },
          });
          assert.equal(halts.length, 1);
          assert.match(halts[0]?.row.errorMessage ?? "", /signaller bug/);
        },
      );
    });

    scenario("terminates a halted child when its parent receives sigterm", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["crash"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all[0]?.row.status === "halted";
          });
          await handle.sigterm();
          assert.deepEqual(await settled(handle), {
            ok: false,
            status: "terminated",
            reason: "terminated_by_signal",
          });
          const children = await tasks.find({ fields: { status: true } });
          assert.deepEqual(
            children.map((child) => child.row.status),
            ["terminated"],
          );
        },
      );
    });

    scenario("resumes a halted child once a fixed definition is deployed", async (driver) => {
      const deployment = { fixed: false };
      const fragile = defineWorkflow({
        name: "conf-child-fragile-child",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ repaired: z.boolean() }),
        async execute() {
          if (!deployment.fixed) throw new Error("not fixed yet");
          return { repaired: true };
        },
      });
      const parent = defineWorkflow({
        name: "conf-child-fragile-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ repaired: z.boolean() }),
        identity: rootIdentity("conf-child-fragile-parent"),
        childWorkflows: { fragile },
        async execute(ctx) {
          const child = await ctx.childWorkflows.fragile(undefined, {
            metadata: undefined,
          });
          return { repaired: child.ok && child.result.repaired };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          await until(async () => {
            const all = await handle.childWorkflows.fragile.find({
              fields: { status: true },
            });
            return all[0]?.row.status === "halted";
          });
        },
      );
      deployment.fixed = true;
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const handle = engine.workflows.parent.get({ id: "p" });
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { repaired: true },
          });
          assert.equal(await handle.childWorkflows.fragile.count(), 1);
        },
      );
    });

    scenario("wakes a watcher of a child's event when the child sets it, ahead of the poll", async (driver) => {
      await withEngine(
        new WorkflowEngine({
          driver,
          workflows: { signallerParent },
          gcIntervalSeconds: null,
          polling: NOTIFICATION_ONLY_POLLING,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.signallerParent.start(
            { id: "p", thenCrash: false },
            { metadata: undefined },
          );
          const children = handle.childWorkflows.signaller;
          const child = await eventually(async () => (await children.find())[0]);
          const watching = child.events.ready.wait({
            signal: AbortSignal.timeout(2000),
          });
          await child.channels.go.send({});
          assert.deepEqual(await watching, { ok: true, status: "set" });
        },
      );
    });

    scenario("wakes a watcher of a child's event when the child sets it and then halts, ahead of the poll", async (driver) => {
      await withEngine(
        new WorkflowEngine({
          driver,
          workflows: { signallerParent },
          gcIntervalSeconds: null,
          polling: NOTIFICATION_ONLY_POLLING,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.signallerParent.start(
            { id: "p", thenCrash: true },
            { metadata: undefined },
          );
          const children = handle.childWorkflows.signaller;
          const child = await eventually(async () => (await children.find())[0]);
          const watching = child.events.ready.wait({
            signal: AbortSignal.timeout(1000),
          });
          await child.channels.go.send({});
          assert.deepEqual(await watching, { ok: true, status: "set" });
        },
      );
    }, {
      knownFailures: {
        memory: CHILD_HALT_WITHOUT_NOTIFICATION,
        pglite: CHILD_HALT_WITHOUT_NOTIFICATION,
        postgres: CHILD_HALT_WITHOUT_NOTIFICATION,
      },
    });

    scenario("reports a child's unset event as never once the child is terminated", async (driver) => {
      await withEngine(
        new WorkflowEngine({
          driver,
          workflows: { signallerParent },
          ...ENGINE_OPTIONS,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.signallerParent.start(
            { id: "p", thenCrash: false },
            { metadata: undefined },
          );
          const children = handle.childWorkflows.signaller;
          const child = await eventually(async () => (await children.find())[0]);
          const watching = child.events.ready.wait({
            signal: AbortSignal.timeout(2000),
          });
          await handle.sigterm();
          assert.deepEqual(await watching, { ok: false, status: "never" });
        },
      );
    });
  });

  scenarios(target, "Child workflows: replay", (scenario) => {
    scenario("does not start a completed child again when its parent is replayed", async (driver) => {
      let childRuns = 0;
      let parentReplays = 0;
      const work = defineStep({
        name: "conf-child-replay-work",
        args: z.undefined(),
        result: z.object({ run: z.number() }),
        async execute() {
          childRuns += 1;
          return { run: childRuns };
        },
      });
      const once = defineWorkflow({
        name: "conf-child-replay-child",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ run: z.number() }),
        steps: { work },
        async execute(ctx) {
          return ctx.steps.work(undefined);
        },
      });
      const parent = defineWorkflow({
        name: "conf-child-replay-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ run: z.number() }),
        identity: rootIdentity("conf-child-replay-parent"),
        evictAfterSeconds: 0.02,
        childWorkflows: { once },
        async execute(ctx) {
          // Counts body executions, so more than one proves a replay happened.
          parentReplays += 1;
          const child = await ctx.childWorkflows.once(undefined, {
            metadata: undefined,
          });
          // Blocks for longer than `evictAfterSeconds`, forcing a replay.
          await ctx.sleep(0.15);
          return { run: child.ok ? child.result.run : -1 };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { run: 1 },
          });
          assert.ok(parentReplays > 1, "the parent body was never replayed");
          assert.equal(childRuns, 1);
          assert.equal(await handle.childWorkflows.once.count(), 1);
        },
      );
    });

    scenario("resumes a parent passivated together with its waiting child with the child's result", async (driver) => {
      let parentReplays = 0;
      const parent = defineWorkflow({
        name: "conf-child-evicted-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ value: z.string() }),
        identity: rootIdentity("conf-child-evicted-parent"),
        childWorkflows: { task: worker },
        async execute(ctx) {
          parentReplays += 1;
          const child = await ctx.childWorkflows.task(
            { mode: "await-command", value: "" },
            { metadata: undefined },
          );
          return { value: child.ok ? child.result.value : "child failed" };
        },
      });
      await withEngine(
        // The threshold applies to the parent and to the child it waits on.
        new WorkflowEngine({
          driver,
          workflows: { parent },
          ...ENGINE_OPTIONS,
          defaultEvictAfterSeconds: 0.02,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          const child = await eventually(async () => {
            const found = await handle.childWorkflows.task.find(({ status }) =>
              eq(status, "running"),
            );
            return found[0];
          });
          // Eviction is not observable from outside; wait well past the threshold.
          await pause(150);
          await child.channels.command.send({ text: "late-command" });
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { value: "late-command" },
          });
          assert.equal(await handle.childWorkflows.task.count(), 1);
          assert.ok(parentReplays > 1, "the parent body was never replayed");
        },
      );
    });
  });
}
