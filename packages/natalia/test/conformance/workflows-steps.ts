import assert from "node:assert/strict";
import { z } from "zod";
import {
  AttemptError,
  SchemaValidationError,
  defineStep,
  defineWorkflow,
} from "../../src";
import { scenarios, type ConformanceTarget } from "./harness";
import {
  aborted,
  engineOn,
  identityById,
  reaches,
  running,
  within,
} from "./workflows-support";

const idArgs = z.object({ id: z.string() });

export function workflowStepScenarios(target: ConformanceTarget): void {
  scenarios(target, "Workflow steps", (scenario) => {
    scenario("a step result containing U+0000 fails the attempt as invalid, the same on every driver", async (driver) => {
      let calls = 0;
      const nul = defineStep({
        name: "conf-workflows-steps-nul-result",
        args: z.undefined(),
        result: z.string(),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute() {
          calls += 1;
          return "a\u0000b";
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-nul-result",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ ok: z.boolean(), status: z.string() }),
        identity: identityById("conf-workflows-steps-nul-result"),
        steps: { nul },
        async execute(ctx) {
          const outcome = await ctx.steps.nul(undefined, {
            timeout: { maxAttempts: 2 },
          });
          return {
            ok: outcome.ok,
            status: outcome.ok ? "completed" : outcome.status,
          };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          {
            ok: true,
            status: "completed",
            data: { ok: false, status: "timeout" },
          },
        );
        assert.equal(calls, 2);
      });
    });

    scenario("an error message containing U+0000 is still recorded", async (driver) => {
      const nul = defineStep({
        name: "conf-workflows-steps-nul-error",
        args: z.undefined(),
        result: z.string(),
        async execute() {
          throw new Error("bad\u0000byte");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-nul-error",
        args: idArgs,
        metadata: z.undefined(),
        result: z.string(),
        identity: identityById("conf-workflows-steps-nul-error"),
        steps: { nul },
        async execute(ctx) {
          const outcome = await ctx.steps.nul(undefined, {
            timeout: { maxAttempts: 1 },
          });
          if (outcome.ok) return outcome.result;
          throw new Error("halt \u0000 here");
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const { handle } = await engine.workflows.wf.start(
          { id: "x" },
          { metadata: undefined },
        );
        await reaches(handle, "halted");
        const halts = await handle.halts.find({
          fields: { errorType: true, errorMessage: true },
        });
        assert.deepEqual(
          halts.map((halt) => halt.row),
          [{ errorType: "Error", errorMessage: "halt \uFFFD here" }],
        );
      });
    });

    scenario("workflow args containing U+0000 are rejected when the workflow is started", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-steps-nul-args",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-steps-nul-args"),
        async execute() {},
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        await assert.rejects(
          engine.workflows.wf.start({ id: "x\u0000y" }, { metadata: undefined }),
          (err: unknown) =>
            err instanceof SchemaValidationError &&
            err.message.includes("U+0000"),
        );
      });
    });

    scenario("steps run in call order and each result reaches the body", async (driver) => {
      const calls: string[] = [];
      const append = defineStep({
        name: "conf-workflows-steps-order-append",
        args: z.object({ text: z.string(), suffix: z.string() }),
        result: z.object({ text: z.string() }),
        async execute(ctx) {
          calls.push(ctx.args.suffix);
          return { text: ctx.args.text + ctx.args.suffix };
        },
      });
      const chain = defineWorkflow({
        name: "conf-workflows-steps-order",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ text: z.string() }),
        identity: identityById("conf-workflows-steps-order"),
        steps: { append },
        async execute(ctx) {
          const a = await ctx.steps.append({ text: "", suffix: "a" });
          const b = await ctx.steps.append({ text: a.text, suffix: "b" });
          return ctx.steps.append({ text: b.text, suffix: "c" });
        },
      });
      await running(engineOn(driver, { chain }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.chain.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { text: "abc" } },
        );
        assert.deepEqual(calls, ["a", "b", "c"]);
      });
    });

    scenario("a step with undefined args and a void result resolves to undefined", async (driver) => {
      let seenArgs: unknown = "unset";
      const noop = defineStep({
        name: "conf-workflows-steps-void-noop",
        args: z.undefined(),
        result: z.void(),
        async execute(ctx) {
          seenArgs = ctx.args;
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-void",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ wasUndefined: z.boolean() }),
        identity: identityById("conf-workflows-steps-void"),
        steps: { noop },
        async execute(ctx) {
          const value: unknown = await ctx.steps.noop(undefined);
          return { wasUndefined: value === undefined };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { wasUndefined: true } },
        );
        assert.equal(seenArgs, undefined);
      });
    });

    scenario("a coerced Date in step args and result is a Date on both sides", async (driver) => {
      let stepSawDate = false;
      const nextDay = defineStep({
        name: "conf-workflows-steps-date-next-day",
        args: z.object({ at: z.coerce.date() }),
        result: z.object({ at: z.coerce.date() }),
        async execute(ctx) {
          stepSawDate = ctx.args.at instanceof Date;
          return { at: new Date(ctx.args.at.getTime() + 86_400_000) };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-date",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ bodySawDate: z.boolean(), iso: z.string() }),
        identity: identityById("conf-workflows-steps-date"),
        steps: { nextDay },
        async execute(ctx) {
          const next = await ctx.steps.nextDay({
            at: "2026-03-01T00:00:00.000Z",
          });
          const at: unknown = next.at;
          return {
            bodySawDate: at instanceof Date,
            iso: new Date(next.at).toISOString(),
          };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          {
            ok: true,
            status: "completed",
            data: { bodySawDate: true, iso: "2026-03-02T00:00:00.000Z" },
          },
        );
        assert.equal(stepSawDate, true);
      });
    });

    scenario("retries a step that throws until it succeeds", async (driver) => {
      let calls = 0;
      const flaky = defineStep({
        name: "conf-workflows-steps-retry-flaky",
        args: z.undefined(),
        result: z.object({ call: z.number() }),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute() {
          calls += 1;
          if (calls < 3) throw new Error(`failure ${calls}`);
          return { call: calls };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-retry",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ call: z.number() }),
        identity: identityById("conf-workflows-steps-retry"),
        steps: { flaky },
        async execute(ctx) {
          return ctx.steps.flaky(undefined);
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { call: 3 } },
        );
        assert.equal(calls, 3);
      });
    });

    scenario("retries a step that throws AttemptError", async (driver) => {
      let calls = 0;
      const flaky = defineStep({
        name: "conf-workflows-steps-attempt-error-flaky",
        args: z.undefined(),
        result: z.object({ call: z.number() }),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute() {
          calls += 1;
          if (calls < 2) {
            throw new AttemptError({
              type: "Gateway503",
              message: "upstream unavailable",
              details: { retryable: true },
            });
          }
          return { call: calls };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-attempt-error",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ call: z.number() }),
        identity: identityById("conf-workflows-steps-attempt-error"),
        steps: { flaky },
        async execute(ctx) {
          return ctx.steps.flaky(undefined);
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { call: 2 } },
        );
      });
    });

    scenario("waits the retry interval between attempts", async (driver) => {
      const attemptTimes: number[] = [];
      const flaky = defineStep({
        name: "conf-workflows-steps-interval-flaky",
        args: z.undefined(),
        result: z.void(),
        retryPolicy: { intervalSeconds: 0.15, backoffRate: 1 },
        async execute() {
          attemptTimes.push(Date.now());
          if (attemptTimes.length < 3) throw new Error("not yet");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-interval",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-steps-interval"),
        steps: { flaky },
        async execute(ctx) {
          await ctx.steps.flaky(undefined);
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        const gaps = attemptTimes.slice(1).map((t, i) => t - attemptTimes[i]!);
        // 10ms of slack: the retry is timed on the driver's clock, the gap is
        // measured on this process's clock.
        assert.ok(
          gaps.length === 2 && gaps.every((gap) => gap >= 140),
          `gaps between attempts: ${gaps.join(", ")}ms`,
        );
      });
    });

    scenario("the backoff rate multiplies the interval after each failed attempt", async (driver) => {
      const attemptTimes: number[] = [];
      const flaky = defineStep({
        name: "conf-workflows-steps-backoff-flaky",
        args: z.undefined(),
        result: z.void(),
        retryPolicy: { intervalSeconds: 0.05, backoffRate: 4 },
        async execute() {
          attemptTimes.push(Date.now());
          if (attemptTimes.length < 3) throw new Error("not yet");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-backoff",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-steps-backoff"),
        steps: { flaky },
        async execute(ctx) {
          await ctx.steps.flaky(undefined);
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.equal(attemptTimes.length, 3);
        const secondGap = attemptTimes[2]! - attemptTimes[1]!;
        assert.ok(secondGap >= 190, `second retry came after ${secondGap}ms`);
      });
    });

    scenario("a call-site retry option overrides the definition's retry policy", async (driver) => {
      let calls = 0;
      const flaky = defineStep({
        name: "conf-workflows-steps-retry-override-flaky",
        args: z.undefined(),
        result: z.object({ call: z.number() }),
        // Long enough that the scenario times out if the override is ignored.
        retryPolicy: { intervalSeconds: 60 },
        async execute() {
          calls += 1;
          if (calls < 3) throw new Error(`failure ${calls}`);
          return { call: calls };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-retry-override",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ call: z.number() }),
        identity: identityById("conf-workflows-steps-retry-override"),
        steps: { flaky },
        async execute(ctx) {
          return ctx.steps.flaky(undefined, {
            retry: { intervalSeconds: 0.02, backoffRate: 1 },
          });
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { call: 3 } },
        );
      });
    });

    scenario("a step that succeeds within its timeout resolves to { ok: true, result }", async (driver) => {
      const quick = defineStep({
        name: "conf-workflows-steps-timeout-ok-quick",
        args: z.undefined(),
        result: z.object({ value: z.number() }),
        async execute() {
          return { value: 7 };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-timeout-ok",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ value: z.number() }),
        identity: identityById("conf-workflows-steps-timeout-ok"),
        errors: { TimedOut: true },
        steps: { quick },
        async execute(ctx) {
          const outcome = await ctx.steps.quick(undefined, { timeout: 5 });
          if (!outcome.ok) throw ctx.errors.TimedOut("unexpected timeout");
          return outcome.result;
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { value: 7 } },
        );
      });
    });

    scenario("a step that exhausts maxAttempts resolves to a timeout after exactly that many attempts", async (driver) => {
      let calls = 0;
      const broken = defineStep({
        name: "conf-workflows-steps-max-attempts-broken",
        args: z.undefined(),
        result: z.string(),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute() {
          calls += 1;
          throw new Error("always broken");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-max-attempts",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ ok: z.boolean(), status: z.string() }),
        identity: identityById("conf-workflows-steps-max-attempts"),
        steps: { broken },
        async execute(ctx) {
          const outcome = await ctx.steps.broken(undefined, {
            timeout: { maxAttempts: 3 },
          });
          return {
            ok: outcome.ok,
            status: outcome.ok ? "completed" : outcome.status,
          };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          {
            ok: true,
            status: "completed",
            data: { ok: false, status: "timeout" },
          },
        );
        assert.equal(calls, 3);
      });
    });

    scenario("a step that outlives a relative timeout resolves to a timeout and has its signal aborted", async (driver) => {
      let signalAborted = false;
      const hang = defineStep({
        name: "conf-workflows-steps-wall-timeout-hang",
        args: z.undefined(),
        result: z.string(),
        async execute(ctx) {
          await aborted(ctx.signal);
          signalAborted = true;
          throw new Error("aborted");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-wall-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ status: z.string(), waitedMs: z.number() }),
        identity: identityById("conf-workflows-steps-wall-timeout"),
        steps: { hang },
        async execute(ctx) {
          const before = ctx.timestamp;
          const outcome = await ctx.steps.hang(undefined, { timeout: 0.1 });
          return {
            status: outcome.ok ? "completed" : outcome.status,
            waitedMs: ctx.timestamp - before,
          };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const result = await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.ok(result.ok, JSON.stringify(result));
        assert.equal(result.data.status, "timeout");
        assert.ok(result.data.waitedMs >= 100, `waited ${result.data.waitedMs}ms`);
        assert.equal(signalAborted, true);
      });
    });

    scenario("a step that outlives an absolute Date timeout resolves to a timeout", async (driver) => {
      const hang = defineStep({
        name: "conf-workflows-steps-date-timeout-hang",
        args: z.undefined(),
        result: z.string(),
        async execute(ctx) {
          await aborted(ctx.signal);
          throw new Error("aborted");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-date-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ status: z.string() }),
        identity: identityById("conf-workflows-steps-date-timeout"),
        steps: { hang },
        async execute(ctx) {
          const outcome = await ctx.steps.hang(undefined, {
            timeout: { deadline: new Date(ctx.timestamp + 100) },
          });
          return { status: outcome.ok ? "completed" : outcome.status };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { status: "timeout" } },
        );
      });
    });

    scenario("a timeout with both seconds and maxAttempts stops at whichever comes first", async (driver) => {
      let calls = 0;
      const broken = defineStep({
        name: "conf-workflows-steps-combined-timeout-broken",
        args: z.undefined(),
        result: z.string(),
        retryPolicy: { intervalSeconds: 0.05, backoffRate: 1 },
        async execute() {
          calls += 1;
          throw new Error("always broken");
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-combined-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ status: z.string() }),
        identity: identityById("conf-workflows-steps-combined-timeout"),
        steps: { broken },
        async execute(ctx) {
          const outcome = await ctx.steps.broken(undefined, {
            timeout: { maxAttempts: 1000, seconds: 0.2 },
          });
          return { status: outcome.ok ? "completed" : outcome.status };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { status: "timeout" } },
        );
        assert.ok(calls >= 2 && calls <= 6, `${calls} attempts in 200ms`);
      });
    });

    scenario("the per-attempt timeout aborts a hung attempt and the step is retried", async (driver) => {
      let calls = 0;
      let firstAttemptAborted = false;
      const slowFirst = defineStep({
        name: "conf-workflows-steps-attempt-timeout-slow-first",
        args: z.undefined(),
        result: z.object({ call: z.number() }),
        retryPolicy: {
          intervalSeconds: 0.02,
          backoffRate: 1,
          timeoutSeconds: 0.1,
        },
        async execute(ctx) {
          calls += 1;
          if (calls === 1) {
            await aborted(ctx.signal);
            firstAttemptAborted = true;
            throw new Error("aborted");
          }
          return { call: calls };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-attempt-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ call: z.number() }),
        identity: identityById("conf-workflows-steps-attempt-timeout"),
        steps: { slowFirst },
        async execute(ctx) {
          return ctx.steps.slowFirst(undefined);
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { call: 2 } },
        );
        assert.equal(firstAttemptAborted, true);
      });
    });

    scenario("a step whose result fails its result schema is retried like a failed attempt", async (driver) => {
      let calls = 0;
      const sometimesInvalid = defineStep({
        name: "conf-workflows-steps-invalid-result-step",
        args: z.undefined(),
        result: z.object({ value: z.number().positive() }),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute() {
          calls += 1;
          return { value: calls < 2 ? -1 : calls };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-steps-invalid-result",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ value: z.number() }),
        identity: identityById("conf-workflows-steps-invalid-result"),
        steps: { sometimesInvalid },
        async execute(ctx) {
          return ctx.steps.sometimesInvalid(undefined);
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { value: 2 } },
        );
      });
    });
  });
}
