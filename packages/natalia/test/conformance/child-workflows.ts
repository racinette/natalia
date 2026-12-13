import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import { eq, in_ } from "../../src/search";
import { childWorkflowLifecycleScenarios } from "./child-workflows-lifecycle";
import {
  ENGINE_OPTIONS,
  rootArgs,
  rootIdentity,
  settled,
  supervisor,
  until,
  withEngine,
  worker,
  workerMode,
} from "./child-workflows-support";
import { externalWorkflowScenarios } from "./external-workflows";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

/**
 * Root workflow that awaits one `worker` child and reports the outcome it
 * observed as a flat record.
 */
const observer = defineWorkflow({
  name: "conf-child-observer",
  args: z.object({
    id: z.string(),
    mode: workerMode,
    value: z.string(),
    deadline: z.number().nullable(),
  }),
  metadata: z.undefined(),
  result: z.object({
    status: z.string(),
    value: z.string().nullable(),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    errorReason: z.string().nullable(),
  }),
  identity: rootIdentity("conf-child-observer"),
  childWorkflows: { task: worker },
  async execute(ctx) {
    const args = { mode: ctx.args.mode, value: ctx.args.value };
    const child =
      ctx.args.deadline === null
        ? await ctx.childWorkflows.task(args, { metadata: undefined })
        : await ctx.childWorkflows.task(args, {
            metadata: undefined,
            deadline: ctx.args.deadline,
          });
    const blank = {
      value: null,
      errorCode: null,
      errorMessage: null,
      errorReason: null,
    };
    if (child.ok) {
      return { ...blank, status: "completed", value: child.result.value };
    }
    if (child.status === "timeout") {
      return { ...blank, status: "timeout" };
    }
    return {
      ...blank,
      status: child.status,
      errorCode: child.error.code,
      errorMessage: child.error.message,
      errorReason: child.error.details.reason,
    };
  },
});

/**
 * Child that runs a `worker` grandchild and wraps its outcome: the result is
 * decorated, a declared grandchild error is re-raised as `Escalated`.
 */
const middle = defineWorkflow({
  name: "conf-child-middle",
  args: z.object({ mode: workerMode, value: z.string() }),
  metadata: z.undefined(),
  result: z.object({ value: z.string() }),
  errors: { Escalated: z.object({ reason: z.string() }) },
  childWorkflows: { task: worker },
  async execute(ctx) {
    const grandchild = await ctx.childWorkflows.task(ctx.args, {
      metadata: undefined,
    });
    if (!grandchild.ok) {
      throw ctx.errors.Escalated("grandchild failed", {
        reason: grandchild.error.details.reason,
      });
    }
    return { value: `middle(${grandchild.result.value})` };
  },
});

/** Root workflow that runs `middle` (and so a grandchild) and reports back. */
const grandparent = defineWorkflow({
  name: "conf-child-grandparent",
  args: z.object({ id: z.string(), mode: workerMode, value: z.string() }),
  metadata: z.undefined(),
  result: z.object({ value: z.string().nullable(), error: z.string().nullable() }),
  identity: rootIdentity("conf-child-grandparent"),
  childWorkflows: { middle },
  async execute(ctx) {
    const child = await ctx.childWorkflows.middle(
      { mode: ctx.args.mode, value: ctx.args.value },
      { metadata: undefined },
    );
    return child.ok
      ? { value: child.result.value, error: null }
      : {
          value: null,
          error: `${child.error.code}:${child.error.details.reason}`,
        };
  },
});

/** A workflow with an identity, usable both as a root and as a child. */
const keyed = defineWorkflow({
  name: "conf-child-keyed",
  args: rootArgs,
  metadata: z.undefined(),
  result: z.object({ id: z.string() }),
  identity: rootIdentity("conf-child-keyed"),
  async execute(ctx) {
    return { id: ctx.args.id };
  },
});

const TERMINAL_STATUS_READS_ARCHIVE_ONLY =
  "a terminal-status predicate reads only the archive, missing settled children of a live parent";

export function childWorkflowScenarios(target: ConformanceTarget): void {
  scenarios(target, "Child workflows: outcomes", (scenario) => {
    scenario("returns an attached child's result to its parent", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "echo", value: "hello", deadline: null },
            { metadata: undefined },
          );
          const outcome = await settled(handle);
          assert.equal(outcome.ok, true);
          assert.equal(outcome.ok && outcome.data.status, "completed");
          assert.equal(outcome.ok && outcome.data.value, "hello");
        },
      );
    });

    scenario("surfaces a child's declared error to its parent as a value", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "reject", value: "no-funds", deadline: null },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: {
              status: "failed",
              value: null,
              errorCode: "Rejected",
              errorMessage: "rejected by worker",
              errorReason: "no-funds",
            },
          });
        },
      );
    });

    scenario("records a child that threw a declared error as failed", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "reject", value: "no-funds", deadline: null },
            { metadata: undefined },
          );
          await settled(handle);
          const failed = await handle.childWorkflows.task.find(
            ({ status }) => eq(status, "failed"),
            { fields: { status: true, error: true, result: true } },
          );
          assert.equal(failed.length, 1);
          assert.deepEqual(failed[0]?.row, {
            status: "failed",
            error: {
              type: "Rejected",
              message: "rejected by worker",
              details: { reason: "no-funds" },
            },
            result: null,
          });
        },
      );
    });

    scenario("reports a child that outlives its deadline to the parent as a timeout", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "await-command", value: "", deadline: 0.05 },
            { metadata: undefined },
          );
          const outcome = await settled(handle);
          assert.equal(outcome.ok && outcome.data.status, "timeout");
        },
      );
    });

    scenario("terminates a child that outlives its deadline", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "await-command", value: "", deadline: 0.05 },
            { metadata: undefined },
          );
          await settled(handle);
          const children = await handle.childWorkflows.task.find({
            fields: { status: true },
          });
          assert.deepEqual(
            children.map((child) => child.row.status),
            ["terminated"],
          );
        },
      );
    });

    scenario("returns the result of a child that finishes within its deadline", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "sleep", value: "in-time", deadline: 5 },
            { metadata: undefined },
          );
          const outcome = await settled(handle);
          assert.equal(outcome.ok && outcome.data.status, "completed");
          assert.equal(outcome.ok && outcome.data.value, "in-time");
        },
      );
    });

    scenario("runs children awaited one after another in order", async (driver) => {
      const order: string[] = [];
      const record = defineStep({
        name: "conf-child-seq-record",
        args: z.object({ label: z.string() }),
        result: z.object({ position: z.number() }),
        async execute(ctx) {
          order.push(ctx.args.label);
          return { position: order.length };
        },
      });
      const labelled = defineWorkflow({
        name: "conf-child-seq-child",
        args: z.object({ label: z.string() }),
        metadata: z.undefined(),
        result: z.object({ position: z.number() }),
        steps: { record },
        async execute(ctx) {
          return ctx.steps.record({ label: ctx.args.label });
        },
      });
      const parent = defineWorkflow({
        name: "conf-child-seq-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ positions: z.array(z.number()) }),
        identity: rootIdentity("conf-child-seq-parent"),
        childWorkflows: { labelled },
        async execute(ctx) {
          const positions: number[] = [];
          for (const label of ["first", "second", "third"]) {
            const child = await ctx.childWorkflows.labelled(
              { label },
              { metadata: undefined },
            );
            if (child.ok) positions.push(child.result.position);
          }
          return { positions };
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
            data: { positions: [1, 2, 3] },
          });
          assert.deepEqual(order, ["first", "second", "third"]);
        },
      );
    });

    scenario("collects the results of children run in parallel", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-all-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ left: z.string(), right: z.string() }),
        identity: rootIdentity("conf-child-all-parent"),
        errors: { Incomplete: true },
        childWorkflows: { task: worker },
        async execute(ctx) {
          const both = await ctx.all("both", {
            left: ctx.childWorkflows.task(
              { mode: "sleep", value: "L" },
              { metadata: undefined },
            ),
            right: ctx.childWorkflows.task(
              { mode: "echo", value: "R" },
              { metadata: undefined },
            ),
          });
          if (!both.ok) throw ctx.errors.Incomplete("a child failed");
          return {
            left: both.result.left.value,
            right: both.result.right.value,
          };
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
            data: { left: "L", right: "R" },
          });
        },
      );
    });

    scenario("runs the children of one scope concurrently", async (driver) => {
      // Each child's step blocks until both children have reached it, so the
      // parent can only complete if the two children overlap.
      let arrived = 0;
      let release: () => void = () => undefined;
      const bothArrived = new Promise<void>((resolve) => {
        release = resolve;
      });
      const meet = defineStep({
        name: "conf-child-meet-step",
        args: z.undefined(),
        result: z.object({ met: z.boolean() }),
        async execute() {
          arrived += 1;
          if (arrived >= 2) release();
          await bothArrived;
          return { met: true };
        },
      });
      const meeter = defineWorkflow({
        name: "conf-child-meet-child",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ met: z.boolean() }),
        steps: { meet },
        async execute(ctx) {
          return ctx.steps.meet(undefined);
        },
      });
      const parent = defineWorkflow({
        name: "conf-child-meet-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ met: z.boolean() }),
        identity: rootIdentity("conf-child-meet-parent"),
        childWorkflows: { meeter },
        async execute(ctx) {
          const both = await ctx.all("meeting", {
            a: ctx.childWorkflows.meeter(undefined, { metadata: undefined }),
            b: ctx.childWorkflows.meeter(undefined, { metadata: undefined }),
          });
          return { met: both.ok };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          try {
            assert.deepEqual(await settled(handle, 2000), {
              ok: true,
              status: "completed",
              data: { met: true },
            });
          } finally {
            // Unblock a step still parked on the barrier so shutdown can finish.
            release();
          }
        },
      );
    });

    scenario("returns a grandchild's result through its parent to the root", async (driver) => {
      await withEngine(
        new WorkflowEngine({
          driver,
          workflows: { grandparent },
          ...ENGINE_OPTIONS,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.grandparent.start(
            { id: "g", mode: "echo", value: "deep" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { value: "middle(deep)", error: null },
          });
        },
      );
    });

    scenario("lets a child turn a grandchild's failure into its own declared error", async (driver) => {
      await withEngine(
        new WorkflowEngine({
          driver,
          workflows: { grandparent },
          ...ENGINE_OPTIONS,
        }),
        async (engine) => {
          const { handle } = await engine.workflows.grandparent.start(
            { id: "g", mode: "reject", value: "deep-failure" },
            { metadata: undefined },
          );
          assert.deepEqual(await settled(handle), {
            ok: true,
            status: "completed",
            data: { value: null, error: "Escalated:deep-failure" },
          });
        },
      );
    });

    scenario("retries a failing step inside a child until it succeeds", async (driver) => {
      let attempts = 0;
      const flaky = defineStep({
        name: "conf-child-flaky-step",
        args: z.undefined(),
        result: z.object({ attempts: z.number() }),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute() {
          attempts += 1;
          if (attempts < 3) throw new Error(`attempt ${attempts} failed`);
          return { attempts };
        },
      });
      const retrying = defineWorkflow({
        name: "conf-child-flaky-child",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.object({ attempts: z.number() }),
        steps: { flaky },
        async execute(ctx) {
          return ctx.steps.flaky(undefined);
        },
      });
      const parent = defineWorkflow({
        name: "conf-child-flaky-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ attempts: z.number() }),
        identity: rootIdentity("conf-child-flaky-parent"),
        childWorkflows: { retrying },
        async execute(ctx) {
          const child = await ctx.childWorkflows.retrying(undefined, {
            metadata: undefined,
          });
          return { attempts: child.ok ? child.result.attempts : -1 };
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
            data: { attempts: 3 },
          });
        },
      );
    });

    scenario("resumes a child after a durable sleep", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "sleep", value: "rested", deadline: null },
            { metadata: undefined },
          );
          const outcome = await settled(handle);
          assert.equal(outcome.ok && outcome.data.value, "rested");
        },
      );
    });

    scenario("ignores a child's identity block, so equal args start separate children", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-keyed-twice-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ completed: z.number() }),
        identity: rootIdentity("conf-child-keyed-twice-parent"),
        childWorkflows: { keyed },
        async execute(ctx) {
          const first = await ctx.childWorkflows.keyed(
            { id: "same" },
            { metadata: undefined },
          );
          const second = await ctx.childWorkflows.keyed(
            { id: "same" },
            { metadata: undefined },
          );
          return { completed: Number(first.ok) + Number(second.ok) };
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
            data: { completed: 2 },
          });
          assert.equal(await handle.childWorkflows.keyed.count(), 2);
        },
      );
    });
  });

  scenarios(target, "Child workflows: operator lookup", (scenario) => {
    scenario("counts all children of a parent that is still running", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo", "await-command", "await-command"] },
            { metadata: undefined },
          );
          await until(async () => (await handle.childWorkflows.task.count()) === 3);
        },
      );
    });

    scenario("finds the running children of a running parent", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          // The scan over all children shows when both have reached their
          // resting state; the status predicate is then expected to agree.
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            const statuses = all.map((child) => child.row.status).sort();
            return statuses.join() === "completed,running";
          });
          const running = await tasks.find(({ status }) => eq(status, "running"), {
            fields: { status: true, args: true },
          });
          assert.deepEqual(
            running.map((child) => child.row),
            [{ status: "running", args: { mode: "await-command", value: "await-command-1" } }],
          );
        },
      );
    });

    scenario("finds the completed children of a running parent", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          // The scan over all children shows when the echo child has settled;
          // the status predicate is then expected to agree with it.
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all.some((child) => child.row.status === "completed");
          });
          const completed = await tasks.find(({ status }) => eq(status, "completed"), {
            fields: { status: true, result: true },
          });
          assert.deepEqual(
            completed.map((child) => child.row),
            [{ status: "completed", result: { value: "echo-0" } }],
          );
        },
      );
    }, {
      knownFailures: {
        pglite: TERMINAL_STATUS_READS_ARCHIVE_ONLY,
        postgres: TERMINAL_STATUS_READS_ARCHIVE_ONLY,
      },
    });

    scenario("counts the completed children of a running parent", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo", "echo", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all.filter((child) => child.row.status === "completed").length === 2;
          });
          assert.equal(await tasks.count(({ status }) => eq(status, "completed")), 2);
        },
      );
    }, {
      knownFailures: {
        pglite: TERMINAL_STATUS_READS_ARCHIVE_ONLY,
        postgres: TERMINAL_STATUS_READS_ARCHIVE_ONLY,
      },
    });

    scenario("finds the failed children of a running parent", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["reject", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            return all.some((child) => child.row.status === "failed");
          });
          const failed = await tasks.find(({ status }) => eq(status, "failed"), {
            fields: { args: true },
          });
          assert.deepEqual(
            failed.map((child) => child.row.args.value),
            ["reject-0"],
          );
        },
      );
    }, {
      knownFailures: {
        pglite: TERMINAL_STATUS_READS_ARCHIVE_ONLY,
        postgres: TERMINAL_STATUS_READS_ARCHIVE_ONLY,
      },
    });

    scenario("finds running and settled children together with one predicate", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo", "reject", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            const statuses = all.map((child) => child.row.status).sort();
            return statuses.join() === "completed,failed,running";
          });
          const found = await tasks.find(
            ({ status }) => in_(status, ["completed", "running"]),
            { fields: { status: true } },
          );
          assert.deepEqual(
            found.map((child) => child.row.status).sort(),
            ["completed", "running"],
          );
        },
      );
    });

    scenario("finds a settled parent's children by their final status", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { supervisor }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.supervisor.start(
            { id: "s", modes: ["echo", "reject", "await-command"] },
            { metadata: undefined },
          );
          const tasks = handle.childWorkflows.task;
          await until(async () => {
            const all = await tasks.find({ fields: { status: true } });
            const statuses = all.map((child) => child.row.status).sort();
            return statuses.join() === "completed,failed,running";
          });
          await handle.channels.finish.send({ by: "operator" });
          await settled(handle);

          const valuesWith = async (wanted: "completed" | "failed" | "terminated" | "running") => {
            const found = await tasks.find(({ status }) => eq(status, wanted), {
              fields: { args: true },
            });
            return found.map((child) => child.row.args.value);
          };
          assert.deepEqual(await valuesWith("completed"), ["echo-0"]);
          assert.deepEqual(await valuesWith("failed"), ["reject-1"]);
          assert.deepEqual(await valuesWith("terminated"), ["await-command-2"]);
          assert.deepEqual(await valuesWith("running"), []);
          assert.equal(await tasks.count(), 3);
        },
      );
    });

    scenario("reads a child's row through its handle", async (driver) => {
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
          const row = await child.fetchRow();
          assert.equal(row?.id, child.id);
          assert.equal(row?.definitionName, "conf-child-worker");
          assert.equal(row?.status, "running");
          assert.equal(row?.attached, true);
          assert.equal(row?.idempotencyKey, null);
          assert.deepEqual(row?.args, { mode: "await-command", value: "await-command-0" });
          assert.equal(row?.result, null);
        },
      );
    });

    scenario("grounds a child handle by id after its parent settled", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "echo", value: "kept", deadline: null },
            { metadata: undefined },
          );
          await settled(handle);
          const [found] = await handle.childWorkflows.task.find();
          assert.ok(found);
          const row = await handle.childWorkflows.task
            .get(found.id)
            .fetchRow({ fields: { status: true, result: true } });
          assert.deepEqual(row, { status: "completed", result: { value: "kept" } });
        },
      );
    });

    scenario("returns no row for a child id that does not exist", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.observer.start(
            { id: "p", mode: "echo", value: "kept", deadline: null },
            { metadata: undefined },
          );
          await settled(handle);
          const [found] = await handle.childWorkflows.task.find();
          assert.ok(found);
          const other = engine.workflows.observer.get({ id: "someone-else" });
          assert.equal(await other.childWorkflows.task.get(found.id).fetchRow(), undefined);
        },
      );
    });

    scenario("scopes child lookups to the parent they are asked of", async (driver) => {
      await withEngine(
        new WorkflowEngine({ driver, workflows: { observer }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const first = await engine.workflows.observer.start(
            { id: "one", mode: "echo", value: "of-one", deadline: null },
            { metadata: undefined },
          );
          const second = await engine.workflows.observer.start(
            { id: "two", mode: "echo", value: "of-two", deadline: null },
            { metadata: undefined },
          );
          await settled(first.handle);
          await settled(second.handle);
          const ofTwo = await second.handle.childWorkflows.task.find({
            fields: { args: true },
          });
          assert.deepEqual(
            ofTwo.map((child) => child.row.args.value),
            ["of-two"],
          );
          assert.equal(await first.handle.childWorkflows.task.count(), 1);
        },
      );
    });

    scenario("leaves attached children out of the definition's global lookups", async (driver) => {
      const parent = defineWorkflow({
        name: "conf-child-keyed-parent",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ childOk: z.boolean() }),
        identity: rootIdentity("conf-child-keyed-parent"),
        childWorkflows: { keyed },
        async execute(ctx) {
          const child = await ctx.childWorkflows.keyed(
            { id: "as-child" },
            { metadata: undefined },
          );
          return { childOk: child.ok };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { parent, keyed }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const root = await engine.workflows.keyed.start(
            { id: "as-root" },
            { metadata: undefined },
          );
          const { handle } = await engine.workflows.parent.start(
            { id: "p" },
            { metadata: undefined },
          );
          await settled(root.handle);
          await settled(handle);

          const global = await engine.workflows.keyed.find({ fields: { args: true } });
          assert.deepEqual(
            global.map((workflow) => workflow.row.args.id),
            ["as-root"],
          );
          assert.equal(await engine.workflows.keyed.count(), 1);
          assert.equal(await handle.childWorkflows.keyed.count(), 1);
        },
      );
    });
  });

  childWorkflowLifecycleScenarios(target);
  externalWorkflowScenarios(target);
}
