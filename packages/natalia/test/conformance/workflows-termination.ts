import assert from "node:assert/strict";
import { z } from "zod";
import { defineStep, defineWorkflow } from "../../src";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type StorageBackend,
  type WorkflowNewEventInput,
} from "../../src/internal/storage-backend";
import {
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";
import {
  SETTLE_TIMEOUT_MS,
  aborted,
  engineOn,
  gate,
  identityById,
  reaches,
  running,
  within,
} from "./workflows-support";

const idArgs = z.object({ id: z.string() });

/**
 * A view of `driver` that holds the commit announcing a step attempt's start
 * until released, and tells when the engine stops listening for wakeups.
 */
function heldAttemptStart(driver: ConformanceDriver) {
  const backend = getStorageBackend(driver);
  const reached = gate();
  const released = gate();
  const unlistened = gate();
  const gated = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => Promise<unknown>;
      if (property === "commitWorkflowBatch") {
        return async (input: { newEvents: readonly WorkflowNewEventInput[] }) => {
          if (input.newEvents.some((event) => event.kind === "step_attempt_started")) {
            reached.open();
            await released.opened;
          }
          return method.call(target, input);
        };
      }
      if (property === "subscribeEngineWakeup") {
        return async (...args: unknown[]) => {
          const unlisten = (await method.apply(target, args)) as () => Promise<void>;
          return async () => {
            await unlisten();
            unlistened.open();
          };
        };
      }
      return value;
    },
  }) as StorageBackend<unknown>;
  const view = new Proxy(driver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return gated;
      if (property === "close") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    driver: view,
    reached: reached.opened,
    unlistened: unlistened.opened,
    release: released.open,
  };
}

export function workflowTerminationScenarios(target: ConformanceTarget): void {
  scenarios(target, "Workflow failures and termination", (scenario) => {
    scenario("throwing a declared error with details fails the workflow with that error", async (driver) => {
      const order = defineWorkflow({
        name: "conf-workflows-declared-error",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-declared-error"),
        errors: { CardDeclined: z.object({ reason: z.string() }) },
        async execute(ctx) {
          throw ctx.errors.CardDeclined("Issuer rejected card", {
            reason: "insufficient_funds",
          });
        },
      });
      await running(engineOn(driver, { order }), async (engine) => {
        const result = await within(
          engine.workflows.order.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.equal(result.ok, false);
        assert.equal(result.status, "failed");
        assert.ok(result.status === "failed");
        assert.equal(result.error.code, "CardDeclined");
        assert.equal(result.error.message, "Issuer rejected card");
        assert.deepEqual(result.error.details, {
          reason: "insufficient_funds",
        });
      });
    });

    scenario("throwing a marker error fails the workflow with its code and message", async (driver) => {
      const order = defineWorkflow({
        name: "conf-workflows-marker-error",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-marker-error"),
        errors: { Cancelled: true },
        async execute(ctx) {
          throw ctx.errors.Cancelled("Customer cancelled");
        },
      });
      await running(engineOn(driver, { order }), async (engine) => {
        const result = await within(
          engine.workflows.order.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.ok(result.status === "failed", JSON.stringify(result));
        assert.equal(result.error.code, "Cancelled");
        assert.equal(result.error.message, "Customer cancelled");
      });
    });

    scenario("a failed workflow's row records the error and the failure time", async (driver) => {
      const order = defineWorkflow({
        name: "conf-workflows-failed-row",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-failed-row"),
        errors: { CardDeclined: z.object({ reason: z.string() }) },
        async execute(ctx) {
          throw ctx.errors.CardDeclined("Issuer rejected card", {
            reason: "expired",
          });
        },
      });
      await running(engineOn(driver, { order }), async (engine) => {
        await within(
          engine.workflows.order.execute({ id: "x" }, { metadata: undefined }),
        );
        const row = await engine.workflows.order.get({ id: "x" }).fetchRow();
        assert.equal(row?.status, "failed");
        assert.deepEqual(row.error, {
          type: "CardDeclined",
          message: "Issuer rejected card",
          details: { reason: "expired" },
        });
        assert.ok(row.failedAt instanceof Date);
        assert.equal(row.completedAt, null);
        assert.equal(row.result, null);
      });
    });

    scenario("an unmodelled throw halts the workflow and records a pending halt", async (driver) => {
      const buggy = defineWorkflow({
        name: "conf-workflows-halt",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-halt"),
        errors: { Cancelled: true },
        async execute() {
          throw new TypeError("Unexpected null shipping address");
        },
      });
      await running(engineOn(driver, { buggy }), async (engine) => {
        const { handle } = await engine.workflows.buggy.start(
          { id: "x" },
          { metadata: undefined },
        );
        await reaches(handle, "halted");
        const halts = await handle.halts.find({
          fields: { status: true, errorType: true, errorMessage: true },
        });
        assert.deepEqual(
          halts.map((halt) => halt.row),
          [
            {
              status: "pending",
              errorType: "TypeError",
              errorMessage: "Unexpected null shipping address",
            },
          ],
        );
        const row = await handle.fetchRow();
        assert.equal(row?.failedAt, null);
        assert.equal(row.terminatedAt, null);
      });
    });

    scenario("a halted workflow resumes and completes once an engine with fixed code starts", async (driver) => {
      let chargeRuns = 0;
      const charge = defineStep({
        name: "conf-workflows-halt-recover-charge",
        args: z.undefined(),
        result: z.object({ chargeNumber: z.number() }),
        async execute() {
          chargeRuns += 1;
          return { chargeNumber: chargeRuns };
        },
      });
      const checkout = (fixed: boolean) =>
        defineWorkflow({
          name: "conf-workflows-halt-recover",
          args: idArgs,
          metadata: z.undefined(),
          result: z.object({ chargeNumber: z.number() }),
          identity: identityById("conf-workflows-halt-recover"),
          steps: { charge },
          async execute(ctx) {
            const charged = await ctx.steps.charge(undefined);
            if (!fixed) throw new TypeError("bug after the charge");
            return charged;
          },
        });

      await running(engineOn(driver, { checkout: checkout(false) }), async (engine) => {
        const { handle } = await engine.workflows.checkout.start(
          { id: "x" },
          { metadata: undefined },
        );
        await reaches(handle, "halted");
      });

      await running(engineOn(driver, { checkout: checkout(true) }), async (engine) => {
        const handle = engine.workflows.checkout.get({ id: "x" });
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { chargeNumber: 1 } },
        );
        assert.equal(chargeRuns, 1);
        const halts = await handle.halts.find({ fields: { status: true } });
        assert.deepEqual(
          halts.map((halt) => halt.row.status),
          ["resolved"],
        );
      });
    });

    scenario("a workflow restarted with the same faulty code halts again", async (driver) => {
      let bodyRuns = 0;
      const buggy = defineWorkflow({
        name: "conf-workflows-halt-again",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-halt-again"),
        async execute() {
          bodyRuns += 1;
          throw new Error("still broken");
        },
      });
      await running(engineOn(driver, { buggy }), async (engine) => {
        const { handle } = await engine.workflows.buggy.start(
          { id: "x" },
          { metadata: undefined },
        );
        await reaches(handle, "halted");
      });
      await running(engineOn(driver, { buggy }), async (engine) => {
        const handle = engine.workflows.buggy.get({ id: "x" });
        await eventually(() => (bodyRuns >= 2 ? true : undefined));
        await reaches(handle, "halted");
      });
    });

    scenario(
      "a workflow that halts again after a restart has exactly one pending halt",
      async (driver) => {
        let bodyRuns = 0;
        const buggy = defineWorkflow({
          name: "conf-workflows-halt-again-records",
          args: idArgs,
          metadata: z.undefined(),
          result: z.void(),
          identity: identityById("conf-workflows-halt-again-records"),
          async execute() {
            bodyRuns += 1;
            throw new Error("still broken");
          },
        });
        await running(engineOn(driver, { buggy }), async (engine) => {
          const { handle } = await engine.workflows.buggy.start(
            { id: "x" },
            { metadata: undefined },
          );
          await reaches(handle, "halted");
        });
        await running(engineOn(driver, { buggy }), async (engine) => {
          const handle = engine.workflows.buggy.get({ id: "x" });
          await eventually(() => (bodyRuns >= 2 ? true : undefined));
          await reaches(handle, "halted");
          const halts = await handle.halts.find({ fields: { status: true } });
          assert.equal(
            halts.filter((halt) => halt.row.status === "pending").length,
            1,
          );
        });
      },
    );

    for (const verb of ["sigkill", "sigterm"] as const) {
      scenario(`${verb} of a halted workflow terminates it and abandons the halt`, async (driver) => {
        const buggy = defineWorkflow({
          name: `conf-workflows-halt-${verb}`,
          args: idArgs,
          metadata: z.undefined(),
          result: z.void(),
          identity: identityById(`conf-workflows-halt-${verb}`),
          async execute() {
            throw new Error("broken");
          },
        });
        await running(engineOn(driver, { buggy }), async (engine) => {
          const { handle } = await engine.workflows.buggy.start(
            { id: "x" },
            { metadata: undefined },
          );
          await reaches(handle, "halted");
          assert.deepEqual(await within(handle[verb]()), {
            status: "terminated",
          });
          assert.deepEqual(
            await handle.wait({
              signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
            }),
            { ok: false, status: "terminated", reason: "terminated_by_signal" },
          );
          const halts = await handle.halts.find({ fields: { status: true } });
          assert.deepEqual(
            halts.map((halt) => halt.row.status),
            ["abandoned"],
          );
        });
      });
    }

    for (const verb of ["sigkill", "sigterm"] as const) {
      scenario(`${verb} terminates a running workflow and aborts its in-flight step`, async (driver) => {
        const stepEntered = gate();
        let stepAborted = false;
        const hang = defineStep({
          name: `conf-workflows-${verb}-running-hang`,
          args: z.undefined(),
          result: z.void(),
          async execute(ctx) {
            stepEntered.open();
            await aborted(ctx.signal);
            stepAborted = true;
            throw new Error("aborted");
          },
        });
        const long = defineWorkflow({
          name: `conf-workflows-${verb}-running`,
          args: idArgs,
          metadata: z.undefined(),
          result: z.void(),
          identity: identityById(`conf-workflows-${verb}-running`),
          steps: { hang },
          async execute(ctx) {
            await ctx.steps.hang(undefined);
          },
        });
        await running(engineOn(driver, { long }), async (engine) => {
          const { handle } = await engine.workflows.long.start(
            { id: "x" },
            { metadata: undefined },
          );
          await within(stepEntered.opened);
          assert.deepEqual(await within(handle[verb]()), {
            status: "terminated",
          });
          assert.deepEqual(
            await handle.wait({
              signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
            }),
            { ok: false, status: "terminated", reason: "terminated_by_signal" },
          );
          await eventually(() => (stepAborted ? true : undefined));
          const row = await handle.fetchRow();
          assert.equal(row?.status, "terminated");
          assert.ok(row.terminatedAt instanceof Date);
          assert.equal(row.completedAt, null);
        });
      });
    }

    scenario("sigkill terminates a sleeping workflow, which never resumes", async (driver) => {
      let resumed = false;
      const sleeper = defineWorkflow({
        name: "conf-workflows-sigkill-sleeping",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-sigkill-sleeping"),
        async execute(ctx) {
          await ctx.sleep(0.2);
          resumed = true;
        },
      });
      await running(engineOn(driver, { sleeper }), async (engine) => {
        const { handle } = await engine.workflows.sleeper.start(
          { id: "x" },
          { metadata: undefined },
        );
        await reaches(handle, "running");
        assert.deepEqual(await within(handle.sigkill()), {
          status: "terminated",
        });
        // Outlast the sleep: the timer must not wake a terminated workflow.
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(resumed, false);
        assert.deepEqual(
          await handle.fetchRow({ fields: { status: true } }),
          { status: "terminated" },
        );
      });
    });

    scenario("a step whose attempt starts just as its engine stops sees its signal aborted", async (driver) => {
      const attemptCommit = heldAttemptStart(driver);
      let stepSawAbort = false;
      const hang = defineStep({
        name: "conf-workflows-abort-at-start-hang",
        args: z.undefined(),
        result: z.void(),
        async execute(ctx) {
          await aborted(ctx.signal);
          stepSawAbort = true;
          throw new Error("aborted");
        },
      });
      const late = defineWorkflow({
        name: "conf-workflows-abort-at-start",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-abort-at-start"),
        steps: { hang },
        async execute(ctx) {
          await ctx.steps.hang(undefined);
        },
      });
      const engine = engineOn(attemptCommit.driver, { late });
      await engine.start();
      try {
        await engine.workflows.late.start({ id: "x" }, { metadata: undefined });
        await within(attemptCommit.reached);
        const stopping = engine.shutdown();
        // The engine aborts its runs once it has stopped listening: let the
        // attempt start only after that.
        await within(attemptCommit.unlistened);
        await new Promise((resolve) => setTimeout(resolve, 0));
        attemptCommit.release();
        await within(stopping);
        assert.equal(stepSawAbort, true);
      } finally {
        attemptCommit.release();
        await engine.shutdown();
      }
    });

    scenario("signalling a settled workflow reports already_terminal with its status", async (driver) => {
      const quick = defineWorkflow({
        name: "conf-workflows-signal-settled",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-signal-settled"),
        async execute() {},
      });
      await running(engineOn(driver, { quick }), async (engine) => {
        const { handle } = await engine.workflows.quick.start(
          { id: "x" },
          { metadata: undefined },
        );
        await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) });
        const expected = { status: "already_terminal", current: "completed" };
        assert.deepEqual(await within(handle.sigterm()), expected);
        assert.deepEqual(await within(handle.sigkill()), expected);
        assert.deepEqual(
          await handle.fetchRow({ fields: { status: true } }),
          { status: "completed" },
        );
      });
    });

    scenario("signalling an identity that was never started reports not_found", async (driver) => {
      const quick = defineWorkflow({
        name: "conf-workflows-signal-missing",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-signal-missing"),
        async execute() {},
      });
      await running(engineOn(driver, { quick }), async (engine) => {
        const missing = engine.workflows.quick.get({ id: "nobody" });
        assert.deepEqual(await within(missing.sigkill()), {
          status: "not_found",
        });
        assert.deepEqual(await within(missing.sigterm()), {
          status: "not_found",
        });
      });
    });

    for (const verb of ["sigterm", "sigkill"] as const) {
      const compensates = verb === "sigterm";
      scenario(`${verb} ${compensates ? "runs" : "does not run"} the compensation of a completed step`, async (driver) => {
        const reserved = gate();
        let undone = 0;
        const reserve = defineStep({
          name: `conf-workflows-${verb}-comp-reserve`,
          args: z.undefined(),
          result: z.object({ reservationId: z.string() }),
          compensation: {
            result: z.void(),
            async undo() {
              undone += 1;
            },
          },
          async execute() {
            return { reservationId: "r-1" };
          },
        });
        const hang = defineStep({
          name: `conf-workflows-${verb}-comp-hang`,
          args: z.undefined(),
          result: z.void(),
          async execute(ctx) {
            reserved.open();
            await aborted(ctx.signal);
            throw new Error("aborted");
          },
        });
        const booking = defineWorkflow({
          name: `conf-workflows-${verb}-comp`,
          args: idArgs,
          metadata: z.undefined(),
          result: z.void(),
          identity: identityById(`conf-workflows-${verb}-comp`),
          steps: { reserve, hang },
          async execute(ctx) {
            await ctx.steps.reserve(undefined);
            await ctx.steps.hang(undefined);
          },
        });
        await running(engineOn(driver, { booking }), async (engine) => {
          const { handle } = await engine.workflows.booking.start(
            { id: "x" },
            { metadata: undefined },
          );
          await within(reserved.opened);
          await within(handle[verb]());
          assert.deepEqual(
            await handle.wait({
              signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
            }),
            { ok: false, status: "terminated", reason: "terminated_by_signal" },
          );
          if (compensates) {
            await eventually(() => (undone === 1 ? true : undefined));
          } else {
            // Long enough for an unwanted compensation to have been claimed.
            await new Promise((resolve) => setTimeout(resolve, 150));
            assert.equal(undone, 0);
          }
        });
      });
    }

    scenario("a workflow that outlives its deadline is terminated with deadline_exceeded", async (driver) => {
      let resumed = false;
      const sleeper = defineWorkflow({
        name: "conf-workflows-deadline-sleep",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-deadline-sleep"),
        async execute(ctx) {
          await ctx.sleep(0.4);
          resumed = true;
        },
      });
      await running(engineOn(driver, { sleeper }), async (engine) => {
        const { handle } = await engine.workflows.sleeper.start(
          { id: "x" },
          { metadata: undefined, deadline: 0.1 },
        );
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: false, status: "terminated", reason: "deadline_exceeded" },
        );
        const row = await handle.fetchRow();
        assert.equal(row?.status, "terminated");
        assert.ok(row.deadlineAt instanceof Date && row.terminatedAt);
        assert.ok(row.terminatedAt.getTime() >= row.deadlineAt.getTime());
        assert.equal(resumed, false);
      });
    });

    scenario("a deadline aborts the step that is in flight when it passes", async (driver) => {
      let stepAborted = false;
      const hang = defineStep({
        name: "conf-workflows-deadline-step-hang",
        args: z.undefined(),
        result: z.void(),
        async execute(ctx) {
          await aborted(ctx.signal);
          stepAborted = true;
          throw new Error("aborted");
        },
      });
      const long = defineWorkflow({
        name: "conf-workflows-deadline-step",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-deadline-step"),
        steps: { hang },
        async execute(ctx) {
          await ctx.steps.hang(undefined);
        },
      });
      await running(engineOn(driver, { long }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.long.execute(
              { id: "x" },
              { metadata: undefined, deadline: 0.1 },
            ),
          ),
          { ok: false, status: "terminated", reason: "deadline_exceeded" },
        );
        await eventually(() => (stepAborted ? true : undefined));
      });
    });

    scenario("an absolute Date deadline terminates the workflow once it has passed", async (driver) => {
      const sleeper = defineWorkflow({
        name: "conf-workflows-deadline-date",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-deadline-date"),
        async execute(ctx) {
          await ctx.sleep(0.4);
        },
      });
      await running(engineOn(driver, { sleeper }), async (engine) => {
        const deadline = new Date(Date.now() + 100);
        const { handle } = await engine.workflows.sleeper.start(
          { id: "x" },
          { metadata: undefined, deadline },
        );
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: false, status: "terminated", reason: "deadline_exceeded" },
        );
        const row = await handle.fetchRow({ fields: { deadlineAt: true } });
        assert.deepEqual(row, { deadlineAt: deadline });
      });
    });

    scenario("a workflow that finishes before its deadline completes normally", async (driver) => {
      const quick = defineWorkflow({
        name: "conf-workflows-deadline-met",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-workflows-deadline-met"),
        async execute(ctx) {
          await ctx.sleep(0.05);
          return { done: true };
        },
      });
      await running(engineOn(driver, { quick }), async (engine) => {
        const { handle } = await engine.workflows.quick.start(
          { id: "x" },
          { metadata: undefined, deadline: 0.3 },
        );
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { done: true } },
        );
        // Outlast the deadline: it must not touch a workflow that has settled.
        await new Promise((resolve) => setTimeout(resolve, 350));
        assert.deepEqual(
          await handle.fetchRow({ fields: { status: true } }),
          { status: "completed" },
        );
      });
    });

    scenario("a numeric deadline is measured from the end of the start delay", async (driver) => {
      const quick = defineWorkflow({
        name: "conf-workflows-deadline-after-delay",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-workflows-deadline-after-delay"),
        async execute() {
          return { done: true };
        },
      });
      await running(engineOn(driver, { quick }), async (engine) => {
        // The delay is longer than the deadline, so a deadline counted from
        // the start call would expire before the workflow became eligible.
        const { handle } = await engine.workflows.quick.start(
          { id: "x" },
          { metadata: undefined, delay: 0.2, deadline: 0.15 },
        );
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { done: true } },
        );
      });
    });
  });
}
