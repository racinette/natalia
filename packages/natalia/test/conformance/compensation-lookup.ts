import assert from "node:assert/strict";
import { WorkflowEngine } from "../../src";
import { eq } from "../../src/search";
import { engineOptions, operatorSaga } from "./compensation-fixtures";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

const STATUS_PICKS_ONE_TABLE =
  "a status predicate reads only the live or only the archive table, by where that status usually is";

export function compensationLookupScenarios(target: ConformanceTarget): void {
  scenarios(target, "Step compensation: operator lookup", (scenario) => {
    scenario("fetches a settled compensation with its args, forward outcome, result and timestamps", async (driver) => {
      const { wf, book } = operatorSaga("lookup-row");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute(
          { id: "1", plan: [{ label: "a", mode: "finish" }] },
          { metadata: undefined },
        );
        assert.equal(result.status, "failed");
        const handle = engine.workflows.wf.get({ id: "1" });
        const [found] = await handle.compensations.steps.book.find();
        assert.ok(found);

        // The same block is reachable by id through the engine-wide namespace.
        const row = await engine.compensations.steps[book.name].get(found.id).fetchRow();
        assert.ok(row);
        assert.equal(row.id, found.id);
        assert.equal(row.definitionName, book.name);
        assert.equal(row.status, "completed");
        assert.deepEqual(row.args, { label: "a", mode: "finish" });
        assert.deepEqual(row.result, { note: "undone:a" });
        assert.equal(row.info?.status, "completed");
        if (row.info?.status === "completed") {
          assert.deepEqual(row.info.result, { booking: "booking:a" });
        }
        assert.ok(row.createdAt instanceof Date);
        assert.ok(row.startedAt instanceof Date);
        assert.ok(row.completedAt instanceof Date);
        assert.equal(row.haltedAt, null);
        assert.equal(row.skippedAt, null);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("records the cancelled forward outcome on an eagerly compensated block", async (driver) => {
      const { wf } = operatorSaga("lookup-cancelled");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute(
          { id: "1", plan: [{ label: "a", mode: "finish", refuse: true }] },
          { metadata: undefined },
        );
        assert.equal(result.status, "failed");
        const handle = engine.workflows.wf.get({ id: "1" });
        const blocks = await handle.compensations.steps.book.find({
          fields: { status: true, info: true },
        });
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0]?.row.status, "completed");
        const info = blocks[0]?.row.info;
        assert.equal(info?.status, "cancelled");
        if (info?.status === "cancelled") assert.equal(info.reason, "attempts_exhausted");
      } finally {
        await engine.shutdown();
      }
    });

    scenario("finds a running compensation by status, on its workflow and engine-wide", async (driver) => {
      const { wf, book } = operatorSaga("lookup-running");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "wait" }] },
          { metadata: undefined },
        );
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "running"),
            { fields: { status: true, args: true, result: true, completedAt: true } },
          );
          return found[0];
        });
        assert.deepEqual(block.row, {
          status: "running",
          args: { label: "a", mode: "wait" },
          result: null,
          completedAt: null,
        });

        const global = engine.compensations.steps[book.name];
        const running = await global.find(({ status }) => eq(status, "running"));
        assert.deepEqual(
          running.map((found) => found.id),
          [block.id],
        );
        assert.equal(await global.count(({ status }) => eq(status, "running")), 1);
        assert.equal(await global.count(({ status }) => eq(status, "completed")), 0);

        await block.events.waiting.wait();
        await block.channels.proceed.send({ go: true });
        await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(await global.count(({ status }) => eq(status, "running")), 0);
        assert.equal(await global.count(({ status }) => eq(status, "completed")), 1);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("counts compensations by status across settled and unsettled workflows", async (driver) => {
      const { wf, book } = operatorSaga("lookup-count");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const settled = await engine.workflows.wf.execute(
          {
            id: "settled",
            plan: [
              { label: "a", mode: "finish" },
              { label: "b", mode: "finish" },
            ],
          },
          { metadata: undefined },
        );
        assert.equal(settled.status, "failed");
        const { handle: stuck } = await engine.workflows.wf.start(
          {
            id: "stuck",
            plan: [
              { label: "c", mode: "finish" },
              { label: "d", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        await eventually(async () => {
          const halted = await stuck.compensations.steps.book.count(
            ({ status }) => eq(status, "halted"),
          );
          return halted === 1 ? true : undefined;
        });

        const global = engine.compensations.steps[book.name];
        assert.equal(await global.count(), 3);
        assert.equal(await global.count(({ status }) => eq(status, "completed")), 2);
        assert.equal(await global.count(({ status }) => eq(status, "halted")), 1);
        assert.equal(await global.count(({ status }) => eq(status, "skipped")), 0);
        // A workflow handle only sees its own blocks.
        assert.equal(await stuck.compensations.steps.book.count(), 1);
        const settledHandle = engine.workflows.wf.get({ id: "settled" });
        assert.equal(await settledHandle.compensations.steps.book.count(), 2);
        const byLabel = await global.find(({ args }) => eq(args.label, "d"), {
          fields: { status: true },
        });
        assert.deepEqual(
          byLabel.map((found) => found.row.status),
          ["halted"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("finds a completed compensation by status while its workflow is still running", async (driver) => {
      const { wf, book } = operatorSaga("lookup-eager");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "finish", refuse: true }], park: true },
          { metadata: undefined },
        );
        await handle.events.parked.wait();

        const all = await handle.compensations.steps.book.find({ fields: { status: true } });
        assert.deepEqual(
          all.map((found) => found.row.status),
          ["completed"],
        );
        assert.equal(
          await handle.compensations.steps.book.count(({ status }) => eq(status, "completed")),
          1,
        );
        const global = engine.compensations.steps[book.name];
        assert.equal(await global.count(({ status }) => eq(status, "completed")), 1);
        const found = await global.find(({ status }) => eq(status, "completed"), {
          fields: { result: true },
        });
        assert.deepEqual(
          found.map((block) => block.row.result),
          [{ note: "undone:a" }],
        );
      } finally {
        await engine.shutdown();
      }
    }, {
      knownFailures: {
        pglite: STATUS_PICKS_ONE_TABLE,
        postgres: STATUS_PICKS_ONE_TABLE,
      },
    });

    scenario("finds a skipped compensation by status while its workflow is still unwinding", async (driver) => {
      const { wf, book } = operatorSaga("lookup-skipped");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          {
            id: "1",
            plan: [
              { label: "a", mode: "wait" },
              { label: "b", mode: "throw" },
            ],
          },
          { metadata: undefined },
        );
        const halted = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "halted"),
          );
          return found[0];
        });
        await halted.skip({ note: "skipped" });
        // The unwind moves on to "a", whose compensation now blocks.
        const waiting = await eventually(async () => {
          const found = await handle.compensations.steps.book.find(
            ({ status }) => eq(status, "running"),
          );
          return found[0];
        });
        await waiting.events.waiting.wait();

        const skipped = await handle.compensations.steps.book.find(
          ({ status }) => eq(status, "skipped"),
          { fields: { args: true } },
        );
        assert.deepEqual(
          skipped.map((found) => found.row.args.label),
          ["b"],
        );
        assert.equal(
          await engine.compensations.steps[book.name].count(
            ({ status }) => eq(status, "skipped"),
          ),
          1,
        );
      } finally {
        await engine.shutdown();
      }
    }, {
      knownFailures: {
        pglite: STATUS_PICKS_ONE_TABLE,
        postgres: STATUS_PICKS_ONE_TABLE,
      },
    });

    scenario("finds a halted compensation by status after its workflow was killed", async (driver) => {
      const { wf, book } = operatorSaga("lookup-killed");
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
        await handle.sigkill();
        await handle.wait({ signal: AbortSignal.timeout(2000) });

        const halted = await engine.compensations.steps[book.name].find(
          ({ status }) => eq(status, "halted"),
        );
        assert.deepEqual(
          halted.map((found) => found.id),
          [block.id],
        );
        assert.equal(
          await handle.compensations.steps.book.count(({ status }) => eq(status, "halted")),
          1,
        );
      } finally {
        await engine.shutdown();
      }
    }, {
      knownFailures: {
        pglite: STATUS_PICKS_ONE_TABLE,
        postgres: STATUS_PICKS_ONE_TABLE,
      },
    });

    scenario("skipping a completed compensation of a running workflow reports it as already completed", async (driver) => {
      const { wf } = operatorSaga("lookup-eager-skip");
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start(
          { id: "1", plan: [{ label: "a", mode: "finish", refuse: true }], park: true },
          { metadata: undefined },
        );
        await handle.events.parked.wait();
        const [block] = await handle.compensations.steps.book.find();
        assert.ok(block);
        assert.deepEqual(await block.skip({ note: "too late" }), {
          status: "already_terminal",
          current: "completed",
        });

        // The skip attempt changed nothing: the workflow can still finish.
        await handle.channels.resume.send({ go: true });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.deepEqual(result, { ok: true, status: "completed", data: { done: true } });
        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "completed", result: { note: "undone:a" } });
      } finally {
        await engine.shutdown();
      }
    });
  });
}
