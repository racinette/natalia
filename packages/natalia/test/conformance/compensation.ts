import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import { gte } from "../../src/search";
import { compensationBlockScenarios } from "./compensation-blocks";
import { childSagaScenarios } from "./compensation-children";
import {
  done,
  engineOptions,
  idArgs,
  identityById,
  sagaLog,
  sleepAbortable,
  undoableStep,
} from "./compensation-fixtures";
import { compensationHaltScenarios } from "./compensation-halts";
import { compensationLookupScenarios } from "./compensation-lookup";
import { terminationScenarios } from "./compensation-termination";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

export function compensationScenarios(target: ConformanceTarget): void {
  triggerScenarios(target);
  terminationScenarios(target);
  childSagaScenarios(target);
  compensationBlockScenarios(target);
  compensationHaltScenarios(target);
  compensationLookupScenarios(target);
}

function triggerScenarios(target: ConformanceTarget): void {
  scenarios(target, "Step compensation: triggers", (scenario) => {
    scenario("compensates a completed step when the workflow fails with a declared error", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-declared-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-declared",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-declared"),
        errors: { Rollback: z.object({ why: z.string() }) },
        steps: { reserve },
        async execute(ctx) {
          await ctx.steps.reserve({ label: "a" });
          throw ctx.errors.Rollback("giving up", { why: "test" });
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        if (result.status === "failed") {
          assert.equal(result.error.code, "Rollback");
          assert.deepEqual(result.error.details, { why: "test" });
        }
        assert.deepEqual(log.undone, ["a"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("unwinds several compensations in reverse order of completion", async (driver) => {
      const log = sagaLog();
      const first = undoableStep("conf-compensation-lifo-first", log);
      const second = undoableStep("conf-compensation-lifo-second", log);
      const third = undoableStep("conf-compensation-lifo-third", log);
      const wf = defineWorkflow({
        name: "conf-compensation-lifo",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-lifo"),
        errors: { Rollback: true },
        steps: { first, second, third },
        async execute(ctx) {
          await ctx.steps.first({ label: "a" });
          await ctx.steps.second({ label: "b" });
          await ctx.steps.third({ label: "c" });
          // The same step used twice is unwound once per call.
          await ctx.steps.first({ label: "d" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.undone, ["d", "c", "b", "a"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not compensate when the workflow completes", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-success-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-success",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-success"),
        errors: { Rollback: true },
        steps: { reserve },
        async execute(ctx) {
          await ctx.steps.reserve({ label: "a" });
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.deepEqual(result, { ok: true, status: "completed", data: { done: true } });
        assert.deepEqual(log.undone, []);
        const handle = engine.workflows.wf.get({ id: "1" });
        assert.equal(await handle.compensations.steps.reserve.count(), 0);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not compensate a step the workflow never reached", async (driver) => {
      const log = sagaLog();
      const reached = undoableStep("conf-compensation-unreached-reached", log);
      const unreached = undoableStep("conf-compensation-unreached-unreached", log);
      const wf = defineWorkflow({
        name: "conf-compensation-unreached",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-unreached"),
        errors: { Rollback: true },
        steps: { reached, unreached },
        async execute(ctx) {
          await ctx.steps.reached({ label: "a" });
          if (ctx.args.id !== "never") {
            throw ctx.errors.Rollback("giving up");
          }
          await ctx.steps.unreached({ label: "b" });
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.ran, ["a"]);
        assert.deepEqual(log.undone, ["a"]);
        const handle = engine.workflows.wf.get({ id: "1" });
        assert.equal(await handle.compensations.steps.unreached.count(), 0);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("passes the step's args and completed result to its compensation", async (driver) => {
      const seen: unknown[] = [];
      const charge = defineStep({
        name: "conf-compensation-info-charge",
        args: z.object({ cents: z.number(), customer: z.string() }),
        result: z.object({ chargeId: z.string() }),
        async execute(ctx) {
          return { chargeId: `ch-${ctx.args.customer}` };
        },
        compensation: {
          result: z.object({ refunded: z.string() }),
          async undo(ctx) {
            const result = ctx.info.status === "completed" ? ctx.info.result : null;
            seen.push({ args: ctx.args, status: ctx.info.status, result });
            return { refunded: result?.chargeId ?? "none" };
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-info",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-info"),
        errors: { Rollback: true },
        steps: { charge },
        async execute(ctx) {
          await ctx.steps.charge({ cents: 250, customer: "ada" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.deepEqual(seen, [
          {
            args: { cents: 250, customer: "ada" },
            status: "completed",
            result: { chargeId: "ch-ada" },
          },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("compensates at once a step that exhausts its attempts, as cancelled", async (driver) => {
      const seen: unknown[] = [];
      let forwardCalls = 0;
      const flaky = defineStep({
        name: "conf-compensation-exhausted-flaky",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
        async execute() {
          forwardCalls += 1;
          throw new Error("gateway down");
        },
        compensation: {
          result: z.void(),
          async undo(ctx) {
            seen.push({
              label: ctx.args.label,
              status: ctx.info.status,
              reason: ctx.info.status === "cancelled" ? ctx.info.reason : null,
            });
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-exhausted",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ stepStatus: z.string(), undoneBeforeReturn: z.number() }),
        identity: identityById("conf-compensation-exhausted"),
        steps: { flaky },
        async execute(ctx) {
          const outcome = await ctx.steps.flaky(
            { label: "a" },
            { timeout: { maxAttempts: 2 } },
          );
          return {
            stepStatus: outcome.ok ? "ok" : outcome.status,
            undoneBeforeReturn: seen.length,
          };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        // The workflow itself goes on and completes; only the step is undone.
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { stepStatus: "timeout", undoneBeforeReturn: 1 },
        });
        assert.equal(forwardCalls, 2);
        assert.deepEqual(seen, [
          { label: "a", status: "cancelled", reason: "attempts_exhausted" },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("compensates at once a step that hits its call-site timeout, as cancelled", async (driver) => {
      const seen: unknown[] = [];
      const slow = defineStep({
        name: "conf-compensation-timeout-slow",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute(ctx) {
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
            });
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ stepStatus: z.string() }),
        identity: identityById("conf-compensation-timeout"),
        steps: { slow },
        async execute(ctx) {
          const outcome = await ctx.steps.slow({ label: "a" }, { timeout: 0.05 });
          return { stepStatus: outcome.ok ? "ok" : outcome.status };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { stepStatus: "timeout" },
        });
        assert.deepEqual(seen, [{ label: "a", status: "cancelled", reason: "timeout" }]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("compensates at once a step left unconsumed when its scope exits, as cancelled", async (driver) => {
      const seen: unknown[] = [];
      const slow = defineStep({
        name: "conf-compensation-scope-exit-slow",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute(ctx) {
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
        name: "conf-compensation-scope-exit",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ undoneBeforeReturn: z.number() }),
        identity: identityById("conf-compensation-scope-exit"),
        steps: { slow },
        async execute(ctx) {
          await ctx.scope(
            "race",
            { work: ctx.steps.slow({ label: "a" }) },
            async (sctx) => {
              await sctx.sleep(0.05);
            },
          );
          return { undoneBeforeReturn: seen.length };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { undoneBeforeReturn: 1 },
        });
        assert.deepEqual(seen, [
          {
            label: "a",
            status: "cancelled",
            reason: "scope_exit",
            // The attempt in flight ends with its scope.
            attempts: [{ status: "cancelled", cancelReason: "scope_exit" }],
          },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not compensate a step joined inside a scope when the scope exits", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-scope-joined-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-scope-joined",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-scope-joined"),
        steps: { reserve },
        async execute(ctx) {
          await ctx.scope(
            "work",
            { reserve: ctx.steps.reserve({ label: "a" }) },
            async (sctx, handles) => {
              await sctx.join(handles.reserve);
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
        assert.deepEqual(log.ran, ["a"]);
        assert.deepEqual(log.undone, []);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not repeat an eager compensation when the workflow later fails", async (driver) => {
      const log = sagaLog();
      let flakyUndos = 0;
      const reserve = undoableStep("conf-compensation-eager-once-reserve", log);
      const flaky = defineStep({
        name: "conf-compensation-eager-once-flaky",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
        async execute() {
          throw new Error("gateway down");
        },
        compensation: {
          result: z.void(),
          async undo(ctx) {
            flakyUndos += 1;
            log.undone.push(ctx.args.label);
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-eager-once",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-eager-once"),
        errors: { Rollback: true },
        steps: { reserve, flaky },
        async execute(ctx) {
          await ctx.steps.reserve({ label: "a" });
          await ctx.steps.flaky({ label: "b" }, { timeout: { maxAttempts: 1 } });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.equal(flakyUndos, 1);
        assert.deepEqual(log.undone, ["b", "a"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not compensate a step whose deadline passed before any attempt started", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-no-attempt-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-no-attempt",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ stepStatus: z.string() }),
        identity: identityById("conf-compensation-no-attempt"),
        errors: { Rollback: true },
        steps: { reserve },
        async execute(ctx) {
          const outcome = await ctx.steps.reserve(
            { label: "a" },
            { timeout: new Date(ctx.timestamp - 60_000) },
          );
          if (outcome.ok) return { stepStatus: "ok" };
          throw ctx.errors.Rollback(outcome.status);
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        if (result.status === "failed") assert.equal(result.error.message, "timeout");
        assert.deepEqual(log.ran, []);
        assert.deepEqual(log.undone, []);
        const handle = engine.workflows.wf.get({ id: "1" });
        assert.equal(await handle.compensations.steps.reserve.count(), 0);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("lets a compensation read the forward attempts that were recorded", async (driver) => {
      const seen: unknown[] = [];
      const flaky = defineStep({
        name: "conf-compensation-attempts-flaky",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
        async execute(ctx) {
          throw new Error(`refused ${ctx.args.label}`);
        },
        compensation: {
          result: z.void(),
          async undo(ctx) {
            const first = await ctx.info.attempts.get(1);
            const fromSecond = await ctx.info.attempts.find(
              (attempt) => gte(attempt.attemptNumber, 2),
              { sort: [{ path: "attemptNumber", direction: "desc" }] },
            );
            seen.push({
              count: await ctx.info.attempts.count(),
              firstMessage: first?.error?.message,
              fromSecond: fromSecond.map((attempt) => attempt.attemptNumber),
            });
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-attempts",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-attempts"),
        steps: { flaky },
        async execute(ctx) {
          await ctx.steps.flaky({ label: "a" }, { timeout: { maxAttempts: 3 } });
          return { done: true };
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "completed");
        assert.deepEqual(seen, [
          { count: 3, firstMessage: "refused a", fromSecond: [3, 2] },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("does not compensate when the workflow halts on an unmodeled error", async (driver) => {
      const log = sagaLog();
      const reserve = undoableStep("conf-compensation-halt-reserve", log);
      const wf = defineWorkflow({
        name: "conf-compensation-halt",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-halt"),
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
        assert.deepEqual(log.undone, []);
        assert.equal(await handle.compensations.steps.reserve.count(), 0);
      } finally {
        await engine.shutdown();
      }
    });
  });
}
