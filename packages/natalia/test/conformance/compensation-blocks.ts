import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import {
  PASSIVATION_WAIT_MS,
  done,
  engineOptions,
  idArgs,
  identityById,
  pause,
  sagaLog,
  undoableStep,
} from "./compensation-fixtures";
import { eventually, scenarios, type ConformanceTarget } from "./harness";

/** Scenarios about what a compensation block can do as an execution unit. */
export function compensationBlockScenarios(target: ConformanceTarget): void {
  scenarios(target, "Step compensation: the compensation block", (scenario) => {
    scenario("a compensation runs its own steps and returns their result", async (driver) => {
      const released: string[] = [];
      const release = defineStep({
        name: "conf-compensation-own-step-release",
        args: z.object({ chargeId: z.string() }),
        result: z.object({ releaseId: z.string() }),
        async execute(ctx) {
          released.push(ctx.args.chargeId);
          return { releaseId: `rel-${ctx.args.chargeId}` };
        },
      });
      const charge = defineStep({
        name: "conf-compensation-own-step-charge",
        args: z.object({ customer: z.string() }),
        result: z.object({ chargeId: z.string() }),
        async execute(ctx) {
          return { chargeId: `ch-${ctx.args.customer}` };
        },
        compensation: {
          steps: { release },
          result: z.object({ releaseId: z.string() }),
          async undo(ctx) {
            const chargeId =
              ctx.info.status === "completed" ? ctx.info.result.chargeId : "unknown";
            return ctx.steps.release({ chargeId });
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-own-step",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-own-step"),
        errors: { Rollback: true },
        steps: { charge },
        async execute(ctx) {
          await ctx.steps.charge({ customer: "ada" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.deepEqual(released, ["ch-ada"]);
        const handle = engine.workflows.wf.get({ id: "1" });
        const blocks = await handle.compensations.steps.charge.find({
          fields: { status: true, result: true },
        });
        assert.deepEqual(
          blocks.map((block) => block.row),
          [{ status: "completed", result: { releaseId: "rel-ch-ada" } }],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a step inside a compensation is retried until it succeeds", async (driver) => {
      let releaseCalls = 0;
      const release = defineStep({
        name: "conf-compensation-retry-release",
        args: z.object({ label: z.string() }),
        result: z.object({ attempt: z.number() }),
        retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
        async execute() {
          releaseCalls += 1;
          if (releaseCalls < 3) throw new Error("release refused");
          return { attempt: releaseCalls };
        },
      });
      const charge = defineStep({
        name: "conf-compensation-retry-charge",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          steps: { release },
          result: z.object({ attempt: z.number() }),
          async undo(ctx) {
            return ctx.steps.release({ label: ctx.args.label });
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-retry",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-retry"),
        errors: { Rollback: true },
        steps: { charge },
        async execute(ctx) {
          await ctx.steps.charge({ label: "a" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.equal(releaseCalls, 3);
        const handle = engine.workflows.wf.get({ id: "1" });
        const blocks = await handle.compensations.steps.charge.find({
          fields: { status: true, result: true },
        });
        assert.deepEqual(
          blocks.map((block) => block.row),
          [{ status: "completed", result: { attempt: 3 } }],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation sees its own step time out as a value and can still finish", async (driver) => {
      let releaseCalls = 0;
      const release = defineStep({
        name: "conf-compensation-inner-timeout-release",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
        async execute() {
          releaseCalls += 1;
          throw new Error("release refused");
        },
      });
      const charge = defineStep({
        name: "conf-compensation-inner-timeout-charge",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          steps: { release },
          result: z.object({ outcome: z.enum(["released", "manual_review"]) }),
          async undo(ctx) {
            const release = await ctx.steps.release(
              { label: ctx.args.label },
              { timeout: { maxAttempts: 2 } },
            );
            return release.ok
              ? { outcome: "released" as const }
              : { outcome: "manual_review" as const };
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-inner-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-inner-timeout"),
        errors: { Rollback: true },
        steps: { charge },
        async execute(ctx) {
          await ctx.steps.charge({ label: "a" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        assert.equal(releaseCalls, 2);
        const handle = engine.workflows.wf.get({ id: "1" });
        const blocks = await handle.compensations.steps.charge.find({
          fields: { status: true, result: true },
        });
        assert.deepEqual(
          blocks.map((block) => block.row),
          [{ status: "completed", result: { outcome: "manual_review" } }],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation can sleep before it finishes", async (driver) => {
      const charge = defineStep({
        name: "conf-compensation-sleep-charge",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          result: z.object({ sleptMs: z.number() }),
          async undo(ctx) {
            const before = ctx.timestamp;
            await ctx.sleep(0.1);
            return { sleptMs: ctx.timestamp - before };
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-sleep",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-sleep"),
        errors: { Rollback: true },
        steps: { charge },
        async execute(ctx) {
          await ctx.steps.charge({ label: "a" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        const handle = engine.workflows.wf.get({ id: "1" });
        const [block] = await handle.compensations.steps.charge.find({
          fields: { status: true, result: true },
        });
        assert.equal(block?.row.status, "completed");
        const sleptMs = block?.row.result?.sleptMs ?? 0;
        assert.ok(sleptMs >= 100, `compensation slept ${sleptMs}ms, expected at least 100ms`);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation exposes its attributes, streams and events and receives channel messages", async (driver) => {
      const refund = defineStep({
        name: "conf-compensation-primitives-refund",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          attributes: { phase: z.string() },
          streams: { audit: z.object({ note: z.string() }) },
          events: { waitingForApproval: true },
          channels: { approval: z.object({ approver: z.string() }) },
          result: z.object({ approvedBy: z.string() }),
          async undo(ctx) {
            ctx.attributes.phase.set("awaiting-approval");
            ctx.streams.audit.write({ note: `refund of ${ctx.args.label}` });
            ctx.events.waitingForApproval.set();
            const approval = await ctx.channels.approval.receive();
            return { approvedBy: approval.approver };
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-primitives",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-primitives"),
        errors: { Rollback: true },
        steps: { refund },
        async execute(ctx) {
          await ctx.steps.refund({ label: "a" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.refund.find();
          return found[0];
        });
        assert.deepEqual(await block.events.waitingForApproval.wait(), {
          ok: true,
          status: "set",
        });
        const phase = await block.attributes.phase.getNowait();
        assert.equal(phase.ok && phase.value, "awaiting-approval");
        const audit = await block.streams.audit.readNowait(0);
        assert.deepEqual(audit.ok && audit.data, { note: "refund of a" });

        assert.deepEqual(await block.channels.approval.send({ approver: "ada" }), {
          ok: true,
          status: "sent",
        });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "completed", result: { approvedBy: "ada" } });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation runs a child workflow that operators can find through the block", async (driver) => {
      const cleanup = defineWorkflow({
        name: "conf-compensation-comp-child-cleanup",
        args: z.object({ ticket: z.string() }),
        metadata: z.undefined(),
        result: z.object({ cleaned: z.string() }),
        async execute(ctx) {
          return { cleaned: ctx.args.ticket };
        },
      });
      const book = defineStep({
        name: "conf-compensation-comp-child-book",
        args: z.object({ ticket: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          childWorkflows: { cleanup },
          result: z.object({ cleaned: z.string() }),
          async undo(ctx) {
            const child = await ctx.childWorkflows.cleanup(
              { ticket: ctx.args.ticket },
              { metadata: undefined },
            );
            return { cleaned: child.ok ? child.result.cleaned : "nothing" };
          },
        },
      });
      const wf = defineWorkflow({
        name: "conf-compensation-comp-child",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-comp-child"),
        errors: { Rollback: true },
        steps: { book },
        async execute(ctx) {
          await ctx.steps.book({ ticket: "t-1" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const result = await engine.workflows.wf.execute({ id: "1" }, { metadata: undefined });
        assert.equal(result.status, "failed");
        const handle = engine.workflows.wf.get({ id: "1" });
        const [block] = await handle.compensations.steps.book.find({
          fields: { status: true, result: true },
        });
        assert.deepEqual(block?.row, { status: "completed", result: { cleaned: "t-1" } });
        const children = await block?.childWorkflows.cleanup.find({
          fields: { status: true, result: true },
        });
        assert.deepEqual(
          children?.map((child) => child.row),
          [{ status: "completed", result: { cleaned: "t-1" } }],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation resumed after passivation does not repeat finished work", async (driver) => {
      const log = sagaLog();
      let auditCalls = 0;
      const audit = defineStep({
        name: "conf-compensation-passivation-audit",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          auditCalls += 1;
          return { ok: true };
        },
      });
      const first = defineStep({
        name: "conf-compensation-passivation-first",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          steps: { audit },
          events: { waiting: true },
          channels: { proceed: z.object({ go: z.boolean() }) },
          result: z.void(),
          async undo(ctx) {
            await ctx.steps.audit({ label: ctx.args.label });
            ctx.events.waiting.set();
            await ctx.channels.proceed.receive();
          },
        },
      });
      const second = undoableStep("conf-compensation-passivation-second", log);
      const wf = defineWorkflow({
        name: "conf-compensation-passivation",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-passivation"),
        evictAfterSeconds: 0.03,
        errors: { Rollback: true },
        steps: { first, second },
        async execute(ctx) {
          await ctx.steps.first({ label: "a" });
          await ctx.steps.second({ label: "b" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      const engine = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.first.find();
          return found[0];
        });
        await block.events.waiting.wait();
        // Passivation is not observable from outside, so give it time to happen.
        await pause(PASSIVATION_WAIT_MS);
        await block.channels.proceed.send({ go: true });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        // The finished compensation of `second` and the finished step of this
        // one are replayed from history, not run again.
        assert.deepEqual(log.undone, ["b"]);
        assert.equal(auditCalls, 1);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a compensation interrupted by an engine restart resumes without repeating finished work", async (driver) => {
      const log = sagaLog();
      let auditCalls = 0;
      const audit = defineStep({
        name: "conf-compensation-restart-audit",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          auditCalls += 1;
          return { ok: true };
        },
      });
      const first = defineStep({
        name: "conf-compensation-restart-first",
        args: z.object({ label: z.string() }),
        result: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        },
        compensation: {
          steps: { audit },
          events: { waiting: true },
          channels: { proceed: z.object({ go: z.boolean() }) },
          result: z.object({ resumed: z.boolean() }),
          async undo(ctx) {
            await ctx.steps.audit({ label: ctx.args.label });
            ctx.events.waiting.set();
            await ctx.channels.proceed.receive();
            return { resumed: true };
          },
        },
      });
      const second = undoableStep("conf-compensation-restart-second", log);
      const wf = defineWorkflow({
        name: "conf-compensation-restart",
        args: idArgs,
        metadata: z.undefined(),
        result: done,
        identity: identityById("conf-compensation-restart"),
        errors: { Rollback: true },
        steps: { first, second },
        async execute(ctx) {
          await ctx.steps.first({ label: "a" });
          await ctx.steps.second({ label: "b" });
          throw ctx.errors.Rollback("giving up");
        },
      });
      // A stopped engine keeps its workflow leases until they expire, so the
      // first engine takes short ones for the second to pick the workflow up.
      const engine = new WorkflowEngine({
        ...engineOptions(driver),
        workflows: { wf },
        leaseSeconds: 0.4,
      });
      await engine.start();
      try {
        const { handle } = await engine.workflows.wf.start({ id: "1" }, { metadata: undefined });
        const block = await eventually(async () => {
          const found = await handle.compensations.steps.first.find();
          return found[0];
        });
        await block.events.waiting.wait();
      } finally {
        await engine.shutdown();
      }

      const restarted = new WorkflowEngine({ ...engineOptions(driver), workflows: { wf } });
      await restarted.start();
      try {
        const handle = restarted.workflows.wf.get({ id: "1" });
        const [block] = await handle.compensations.steps.first.find();
        assert.ok(block);
        await block.channels.proceed.send({ go: true });
        const result = await handle.wait({ signal: AbortSignal.timeout(2000) });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.ran, ["b"]);
        assert.deepEqual(log.undone, ["b"]);
        assert.equal(auditCalls, 1);
        const row = await block.fetchRow({ fields: { status: true, result: true } });
        assert.deepEqual(row, { status: "completed", result: { resumed: true } });
      } finally {
        await restarted.shutdown();
      }
    });
  });
}
