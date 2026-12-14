import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import { and, eq } from "../../src/search";
import { engineOptions, identityById, operatorSaga, pause } from "./compensation-fixtures";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type StorageBackend,
} from "../../src/internal/storage-backend";
import {
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

const TERMINAL_WORKFLOW_STATUSES: readonly string[] = ["completed", "failed", "terminated"];

/**
 * A view of `driver` whose `method` calls (a workflow's or a child's halt)
 * wait at the storage boundary until `release()` is called, before they reach
 * storage. It opens the window between a compensation halting and the
 * instance that ran it halting on it.
 */
function heldHalts(
  driver: ConformanceDriver,
  method: "haltWorkflow" | "haltChildWorkflow" = "haltWorkflow",
) {
  const backend = getStorageBackend(driver);
  let reachedHalt: () => void = () => undefined;
  const haltHeld = new Promise<void>((resolve) => {
    reachedHalt = resolve;
  });
  let releaseHeld: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const gated = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (property !== method || typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        reachedHalt();
        await released;
        return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  }) as StorageBackend<unknown>;
  const view = new Proxy(driver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return gated;
      if (property === "close") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  return { driver: view, haltHeld, release: () => releaseHeld() };
}

export function compensationHaltScenarios(target: ConformanceTarget): void {
  scenarios(target, "Step compensation: halts and skip", (scenario) => {
    scenario("a compensation that throws is halted with a pending halt, and the workflow does not settle", async (driver) => {
      const { wf } = operatorSaga("halt");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw" }] },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find({
            fields: { status: true, haltedAt: true, completedAt: true },
          });
          return found[0]?.row.status === "halted" ? found[0] : undefined;
        });
        assert.ok(block.row.haltedAt instanceof Date);
        assert.equal(block.row.completedAt, null);

        const halts = await block.halts.find({
          fields: { status: true, errorMessage: true },
        });
        assert.deepEqual(
          halts.map((halt) => halt.row),
          [{ status: "pending", errorMessage: "cannot undo a" }],
        );
        assert.equal(await block.halts.count(), 1);

        const row = await handle.fetchRow({ fields: { status: true } });
        assert.ok(row);
        assert.ok(
          !TERMINAL_WORKFLOW_STATUSES.includes(row.status),
          `workflow settled as ${row.status} while its compensation is halted`,
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a halted compensation halts its workflow, whose own halt resolves once the block is skipped", async (driver) => {
      const { wf } = operatorSaga("halt-owner");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw" }] },
          { metadata: undefined },
        );
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "halted" ? true : undefined;
        });
        const [block] = await handle.compensations.steps.book.find(
          ({ status }) => eq(status, "halted"),
        );
        assert.ok(block);

        // The block's halt carries the thrown error; the workflow's halt is a
        // separate record that points at the block's failure.
        const [blockHalt] = await block.halts.find();
        assert.ok(blockHalt);
        assert.equal(
          (await block.halts.get(blockHalt.id).fetchRow())?.errorMessage,
          "cannot undo a",
        );
        const workflowHalts = await handle.halts.find({
          fields: { status: true, errorMessage: true },
        });
        assert.equal(workflowHalts.length, 1);
        assert.equal(workflowHalts[0]?.row.status, "pending");
        assert.match(workflowHalts[0]?.row.errorMessage ?? "", /cannot undo a/);

        await block.skip({ note: "refunded by hand" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        const settledHalts = await handle.halts.find({ fields: { status: true } });
        assert.deepEqual(
          settledHalts.map((halt) => halt.row.status),
          ["resolved"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("the halts of two compensation blocks and of their workflow are each found by id under their owner", async (driver) => {
      const { wf } = operatorSaga("halt-ids");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "throw" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        const haltedBlock = (label: string) =>
          eventually(async () => {
            const found = await handle.compensations.steps.book.find(
              ({ status, args }) => and(eq(status, "halted"), eq(args.label, label)),
            );
            return found[0];
          });
        const second = await haltedBlock("b");
        await second.skip({ note: "skipped" });
        const first = await haltedBlock("a");
        await eventually(async () => {
          const pending = await handle.halts.count(({ status }) => eq(status, "pending"));
          return pending === 1 ? true : undefined;
        });

        const [secondHalt] = await second.halts.find();
        const [firstHalt] = await first.halts.find();
        assert.ok(secondHalt && firstHalt);
        const secondRow = await second.halts.get(secondHalt.id).fetchRow();
        assert.deepEqual(
          [secondRow?.id, secondRow?.status, secondRow?.errorMessage],
          [secondHalt.id, "skipped", "cannot undo b"],
        );
        const firstRow = await first.halts.get(firstHalt.id).fetchRow();
        assert.deepEqual(
          [firstRow?.id, firstRow?.status, firstRow?.errorMessage],
          [firstHalt.id, "pending", "cannot undo a"],
        );

        // The workflow halted once per halted block; its halts are its own.
        const workflowHalts = await handle.halts.find({ fields: { status: true } });
        assert.deepEqual(workflowHalts.map((halt) => halt.row.status).sort(), [
          "pending",
          "resolved",
        ]);
        assert.equal(new Set(workflowHalts.map((halt) => halt.id)).size, 2);
        for (const halt of workflowHalts) {
          const row = await handle.halts.get(halt.id).fetchRow();
          assert.deepEqual([row?.id, row?.status], [halt.id, halt.row.status]);
        }
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation skipped while its workflow is halting on it still lets the workflow unwind", async (driver) => {
      const { wf, undone } = operatorSaga("halt-race");
      const gate = heldHalts(driver);
      const engine = new WorkflowEngine({ ...engineOptions(gate.driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        // Block "b" has halted; its workflow is about to halt on it.
        await gate.haltHeld;
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(await block.skip({ note: "skipped" }), { status: "skipped" });
        gate.release();

        const result = await handle.wait({ signal: AbortSignal.timeout(5000) });
        assert.equal(result.status, "failed");
        assert.deepEqual(undone, ["a"]);
      } finally {
        gate.release();
        await engine.shutdown();
      }
    });

    for (const race of [false, true]) {
      scenario(
        race
          ? "a compensation skipped while the child that ran it is halting on it still lets the child and its parent settle"
          : "a child halted on its own halted compensation settles, with its parent, once the block is skipped",
        async (driver) => {
          const slug = race ? "child-halt-race" : "child-halt-skip";
          const undone: string[] = [];
          const book = defineStep({
            name: `conf-compensation-${slug}-book`,
            args: z.object({ label: z.string(), refuse: z.boolean() }),
            result: z.object({ ok: z.boolean() }),
            async execute() {
              return { ok: true };
            },
            compensation: {
              result: z.object({ note: z.string() }),
              async undo(ctx) {
                if (ctx.args.refuse) throw new Error(`cannot undo ${ctx.args.label}`);
                undone.push(ctx.args.label);
                return { note: `undone:${ctx.args.label}` };
              },
            },
          });
          const child = defineWorkflow({
            name: `conf-compensation-${slug}-child`,
            args: z.object({ tag: z.string() }),
            metadata: z.undefined(),
            result: z.object({ done: z.boolean() }),
            errors: { ChildGaveUp: true },
            steps: { book },
            async execute(ctx) {
              await ctx.steps.book({ label: "child-ok", refuse: false });
              await ctx.steps.book({ label: "child-stuck", refuse: true });
              throw ctx.errors.ChildGaveUp("child gave up");
            },
          });
          const wf = defineWorkflow({
            name: `conf-compensation-${slug}`,
            args: z.object({ id: z.string() }),
            metadata: z.undefined(),
            result: z.object({ childStatus: z.string() }),
            identity: identityById(`conf-compensation-${slug}`),
            // The engine-wide namespace is typed from the steps of the
            // registered workflows only, so the parent declares the child's
            // step without calling it.
            steps: { book },
            childWorkflows: { child },
            async execute(ctx) {
              const outcome = await ctx.childWorkflows.child(
                { tag: "x" },
                { metadata: undefined },
              );
              return { childStatus: outcome.ok ? "completed" : outcome.status };
            },
          });
          const gate = heldHalts(driver, "haltChildWorkflow");
          const engine = new WorkflowEngine({
            ...engineOptions(race ? gate.driver : driver),
            workflows: { wf },
          });
          await engine.start();
          try {
            const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
            // In the race, the child is about to halt on its halted block.
            if (race) await gate.haltHeld;
            const block = await eventually(async () => {
              const found = await engine.compensations.steps[book.name].find(
                ({ status }) => eq(status, "halted"),
                { fields: { args: true } },
              );
              return found[0];
            });
            assert.deepEqual(block.row.args, { label: "child-stuck", refuse: true });
            assert.deepEqual(await block.skip({ note: "skipped" }), { status: "skipped" });
            gate.release();

            const result = await handle.wait({ signal: AbortSignal.timeout(5000) });
            assert.deepEqual(result, {
              ok: true,
              status: "completed",
              data: { childStatus: "failed" },
            });
            assert.deepEqual(undone, ["child-ok"]);
          } finally {
            gate.release();
            await engine.shutdown();
          }
        },
      );
    }

    scenario("sigkill of a workflow whose compensation is halted terminates it and leaves the block halted", async (driver) => {
      const { wf, undone } = operatorSaga("halt-sigkill");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(await handle.sigkill(), { status: "terminated" });
        assert.deepEqual(await handle.wait({ signal: AbortSignal.timeout(2000) }), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(undone, []);
        assert.equal((await block.fetchRow({ fields: { status: true } }))?.status, "halted");
        assert.equal(await handle.compensations.steps.book.count(), 1);
        const workflowHalts = await handle.halts.find({ fields: { status: true } });
        assert.deepEqual(
          workflowHalts.map((halt) => halt.row.status),
          ["abandoned"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a halted compensation holds back the compensations still to run until it is skipped", async (driver) => {
      const { wf, undone } = operatorSaga("halt-blocks");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(undone, []);

        assert.deepEqual(await block.skip({ note: "refunded by hand" }), { status: "skipped" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        if (result.status === "failed") assert.equal(result.error.code, "Rollback");
        assert.deepEqual(undone, ["a"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("skipping a halted compensation records the operator's result and marks the halt skipped", async (driver) => {
      const { wf } = operatorSaga("skip-halted");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw" }] },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(await block.skip({ note: "refunded by hand" }), { status: "skipped" });

        const row = await block.fetchRow({
          fields: { status: true, result: true, skippedAt: true, completedAt: true },
        });
        assert.equal(row?.status, "skipped");
        assert.deepEqual(row?.result, { note: "refunded by hand" });
        assert.ok(row?.skippedAt instanceof Date);
        assert.equal(row?.completedAt, null);
        const halts = await block.halts.find({ fields: { status: true } });
        assert.deepEqual(
          halts.map((halt) => halt.row.status),
          ["skipped"],
        );

        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        // Settling the workflow leaves the skipped block as the operator left it.
        const settled = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(settled, { status: "skipped", result: { note: "refunded by hand" } });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("skipping a running compensation abandons it and lets the workflow settle", async (driver) => {
      const { wf, undone } = operatorSaga("skip-running");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "wait" },
            ],
          },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find();
          return found[0];
        });
        await block.events.waiting.wait();
        assert.equal((await block.fetchRow({ fields: { status: true } }))?.status, "running");

        assert.deepEqual(await block.skip({ note: "not needed" }), { status: "skipped" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        // The abandoned `undo` of "b" never finished; "a" was still unwound.
        assert.deepEqual(undone, ["a"]);
        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "skipped", result: { note: "not needed" } });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("skipping a compensation twice reports it as already skipped", async (driver) => {
      const { wf } = operatorSaga("skip-twice");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw" }] },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(await block.skip({ note: "first" }), { status: "skipped" });
        assert.deepEqual(await block.skip({ note: "second" }), {
          status: "already_terminal",
          current: "skipped",
        });
        await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.deepEqual(await block.skip({ note: "third" }), {
          status: "already_terminal",
          current: "skipped",
        });
        assert.deepEqual((await block.fetchRow({ fields: { result: true } }))?.result, {
          note: "first",
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("skipping a completed compensation reports it as already completed", async (driver) => {
      const { wf } = operatorSaga("skip-completed");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute(
          { id: "1", plan: [{ label: "a", mode: "finish" }] },
          { metadata: undefined },
        );
        assert.equal(result.status, "failed");
        const handle = engine.workflows.wf.get({ id: "1" });
        const [block] = await handle.compensations.steps.book.find();
        assert.ok(block);
        assert.deepEqual(await block.skip({ note: "too late" }), {
          status: "already_terminal",
          current: "completed",
        });
        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "completed", result: { note: "undone:a" } });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("skipping a compensation that does not exist reports not_found", async (driver) => {
      const { wf, book } = operatorSaga("skip-missing");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const blocks = engine.compensations.steps[book.name];
        type BlockId = Parameters<typeof blocks.get>[0];
        const missing = blocks.get("no-such-block" as BlockId);
        assert.deepEqual(await missing.skip({ note: "nothing" }), { status: "not_found" });
        assert.equal(await missing.fetchRow(), undefined);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("skipping a halted eager compensation lets its workflow carry on and complete", async (driver) => {
      const { wf } = operatorSaga("skip-eager");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw", refuse: true }], park: true },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(await handle.events.parked.isSet(), { ok: false, status: "not_set" });

        assert.deepEqual(await block.skip({ note: "nothing to undo" }), { status: "skipped" });
        assert.deepEqual(
          await handle.events.parked.wait({ signal: AbortSignal.timeout(2000) }),
          { ok: true, status: "set" },
        );
        await handle.channels.resume.send({ go: true });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.deepEqual(result, { ok: true, status: "completed", data: { done: true } });
        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "skipped", result: { note: "nothing to undo" } });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a halted compensation of a child workflow is found engine-wide, and skipping it lets the parent unwind", async (driver) => {
      const undone: string[] = [];
      const childBook = defineStep({
        name: "conf-compensation-child-halt-book",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          result: z.object({ note: z.string() }),
          async undo(ctx): Promise<{ note: string }> {
            throw new Error(`cannot undo ${ctx.args.label}`);
          },
        },
      });
      const parentBook = defineStep({
        name: "conf-compensation-child-halt-parent-book",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          result: z.void(),
          async undo(ctx) {
            undone.push(ctx.args.label);
          },
        },
      });
      const child = defineWorkflow({
        name: "conf-compensation-child-halt-child",
        args: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        steps: { childBook },
        async execute(ctx) {
          await ctx.steps.childBook({ label: "child" });
          return { done: true };
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-child-halt",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-compensation-child-halt"),
        errors: { Rollback: true },
        // The engine-wide namespace is typed from the steps of the registered
        // workflows only, so the parent declares the child's step without
        // calling it.
        steps: { parentBook, childBook },
        childWorkflows: { child },
        async execute(ctx) {
          await ctx.steps.parentBook({ label: "parent" });
          await ctx.childWorkflows.child({ tag: "x" }, { metadata: undefined });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        const global = engine.compensations.steps[childBook.name];
        const block = await eventually(async () => {
          const found = await global.find(({ status }) => eq(status, "halted"), {
            fields: { args: true },
          });
          return found[0];
        });
        assert.deepEqual(block.row.args, { label: "child" });
        assert.deepEqual(undone, []);

        assert.deepEqual(await block.skip({ note: "skipped" }), { status: "skipped" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        assert.deepEqual(undone, ["parent"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a session skips the halted compensations it finds, and the workflow settles on commit", async (driver) => {
      const { wf, book, undone } = operatorSaga("skip-session");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        await eventually(async () => {
          const halted = await handle.compensations.steps.book.count(
            ({ status }) => eq(status, "halted"),
          );
          return halted === 1 ? true : undefined;
        });

        const skippedArgs = await engine.session(async (s) => {
          const halted = await s.compensations.steps[book.name].find(
            ({ status }) => eq(status, "halted"),
            { fields: { args: true } },
          );
          for (const block of halted) {
            await block.skip({ note: "skipped in session" });
          }
          return halted.map((block) => block.row.args.label);
        });
        assert.deepEqual(skippedArgs, ["b"]);

        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        assert.deepEqual(undone, ["a"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a skip made in a session that throws is rolled back", async (driver) => {
      const { wf, book } = operatorSaga("skip-rollback");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw" }] },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });

        await assert.rejects(
          engine.session(async (s) => {
            const bound = s.compensations.steps[book.name].get(block.id);
            assert.deepEqual(await bound.skip({ note: "never committed" }), {
              status: "skipped",
            });
            throw new Error("operator script failed");
          }),
          /operator script failed/,
        );

        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "halted", result: null });
        const halts = await block.halts.find({ fields: { status: true } });
        assert.deepEqual(
          halts.map((halt) => halt.row.status),
          ["pending"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a workflow sent sigterm while its compensation is halted terminates once the block is skipped", async (driver) => {
      const { wf, undone } = operatorSaga("halt-sigterm");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        assert.deepEqual(await handle.sigterm(), { status: "terminated" });
        await block.skip({ note: "refunded by hand" });

        assert.deepEqual(await handle.wait({ signal: AbortSignal.timeout(2000) }), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(undone, ["a"]);
        assert.equal(await handle.halts.count(({ status }) => eq(status, "pending")), 0);
        assert.equal(await block.halts.count(({ status }) => eq(status, "pending")), 0);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation that halts again when replayed has a single pending halt", async (driver) => {
      const { wf, fault } = operatorSaga("halt-again");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "throw" }] },
          { metadata: undefined },
        );
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "halted" ? true : undefined;
        });
      } finally {
        await engine.shutdown();
      }

      // The same faulty code is deployed again: the block is replayed and
      // throws a second time.
      const redeployed = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await redeployed.start();
      try {
        const handle = redeployed.workflows.wf.get({ id: "1" });
        await eventually(() => (fault.thrown >= 2 ? true : undefined));
        // Recording the second halt follows the throw; nothing signals it.
        await pause(100);
        const [block] = await handle.compensations.steps.book.find({
          fields: { status: true },
        });
        assert.equal(block?.row.status, "halted");
        assert.equal(await block?.halts.count(({ status }) => eq(status, "pending")), 1);
        assert.equal(await handle.halts.count(({ status }) => eq(status, "pending")), 1);
      } finally {
        await redeployed.shutdown();
      }
    });

    scenario("a halted compensation completes when an engine with the fix replays it", async (driver) => {
      const { wf, undone, fault } = operatorSaga("halt-replay");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        await eventually(async () => {
          const halted = await handle.compensations.steps.book.count(
            ({ status }) => eq(status, "halted"),
          );
          return halted === 1 ? true : undefined;
        });
      } finally {
        await engine.shutdown();
      }

      fault.active = false;
      const fixed = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await fixed.start();
      try {
        const handle = fixed.workflows.wf.get({ id: "1" });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        assert.deepEqual(undone, ["b", "a"]);

        const blocks = await handle.compensations.steps.book.find({
          fields: { status: true, args: true, result: true },
        });
        assert.deepEqual(
          blocks
            .map((block) => [block.row.args.label, block.row.status, block.row.result])
            .sort(),
          [
            ["a", "completed", { note: "undone:a" }],
            ["b", "completed", { note: "undone:b" }],
          ],
        );
        const replayed = blocks.find((block) => block.row.args.label === "b");
        const halts = await replayed?.halts.find({ fields: { status: true } });
        assert.deepEqual(
          halts?.map((halt) => halt.row.status),
          ["resolved"],
        );
      } finally {
        await fixed.shutdown();
      }
    });
  });
}
