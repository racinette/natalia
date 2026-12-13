import assert from "node:assert/strict";
import { z } from "zod";
import { defineWorkflow } from "../../src";
import { eventually, scenarios, type ConformanceTarget } from "./harness";
import {
  BOUNDED_START,
  FAST_MS,
  NEVER_MS,
  ONE_ATTEMPT,
  START,
  idArgs,
  idIdentity,
  json,
  makeWorkStep,
  plain,
  startEngine,
} from "./primitives-support";

export function combinatorScenarios(target: ConformanceTarget): void {
  scenarios(target, "Combinators", (scenario) => {
    scenario("all returns every result in the shape of its entries", async (driver) => {
      const { work } = makeWorkStep("all-ok");
      const wf = defineWorkflow({
        name: "conf-scopes-all-ok",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ single: z.string(), list: z.array(z.string()), mapped: json }),
        identity: idIdentity("conf-scopes-all-ok"),
        steps: { work },
        errors: { Unexpected: true },
        async execute(ctx) {
          const all = await ctx.all("collect", {
            single: ctx.steps.work({ label: "s", ms: FAST_MS }),
            list: [
              ctx.steps.work({ label: "l0", ms: 20 }),
              ctx.steps.work({ label: "l1", ms: FAST_MS }),
            ],
            mapped: new Map([["k", ctx.steps.work({ label: "m", ms: FAST_MS })]]),
          });
          if (!all.ok) throw new Error(all.error.code);
          return {
            single: all.result.single.label,
            list: all.result.list.map((item) => item.label),
            mapped: [...all.result.mapped.entries()].map(([key, value]) => [key, value.label]),
          };
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, {
          single: "s",
          list: ["l0", "l1"],
          mapped: [["k", "m"]],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("all reports SomeEntriesFailed with the failures and the completed entries", async (driver) => {
      const { work } = makeWorkStep("all-fail");
      const wf = defineWorkflow({
        name: "conf-scopes-all-fail",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-all-fail"),
        steps: { work },
        async execute(ctx) {
          const all = await ctx.all("collect", {
            good: ctx.steps.work({ label: "good", ms: FAST_MS }, ONE_ATTEMPT),
            bad: ctx.steps.work({ label: "bad", ms: 20, fail: true }, ONE_ATTEMPT),
          });
          if (all.ok) return { ok: true };
          return plain({
            ok: false,
            code: all.error.code,
            failures: all.error.details.failures,
            completed: all.error.details.completed,
          });
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          ok: false,
          code: "SomeEntriesFailed",
          failures: [{ key: "bad", error: { ok: false, status: "timeout" } }],
          completed: [{ key: "good", value: { label: "good" } }],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("first returns the first entry to succeed and cancels the others", async (driver) => {
      const { work, aborted } = makeWorkStep("first-win");
      const wf = defineWorkflow({
        name: "conf-scopes-first-win",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-first-win"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.first("race", {
              loser: ctx.steps.work({ label: "loser", ms: NEVER_MS }),
              winner: ctx.steps.work({ label: "winner", ms: FAST_MS }),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, {
          ok: true,
          result: { key: "winner", value: { label: "winner" } },
        });
        await eventually(() => (aborted.includes("loser") ? true : undefined), {
          timeoutMs: 2000,
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("first skips a failed entry and returns a later success", async (driver) => {
      const { work } = makeWorkStep("first-skip");
      const wf = defineWorkflow({
        name: "conf-scopes-first-skip",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-first-skip"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.first("race", {
              quickFailure: ctx.steps.work({ label: "bad", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
              laterSuccess: ctx.steps.work({ label: "good", ms: 60 }, ONE_ATTEMPT),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          ok: true,
          result: { key: "laterSuccess", value: { label: "good" } },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("first reports NoEntryCompleted when every entry fails", async (driver) => {
      const { work } = makeWorkStep("first-none");
      const wf = defineWorkflow({
        name: "conf-scopes-first-none",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-first-none"),
        steps: { work },
        async execute(ctx) {
          const first = await ctx.first("race", {
            a: ctx.steps.work({ label: "a", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
            b: ctx.steps.work({ label: "b", ms: 20, fail: true }, ONE_ATTEMPT),
          });
          if (first.ok) return { ok: true };
          return plain({
            ok: false,
            code: first.error.code,
            failedKeys: first.error.details.failures.map((failure) => failure.key).sort(),
          });
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          ok: false,
          code: "NoEntryCompleted",
          failedKeys: ["a", "b"],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("atLeast returns the first count successes and cancels the remainder", async (driver) => {
      const { work, aborted } = makeWorkStep("quorum-met");
      const wf = defineWorkflow({
        name: "conf-scopes-quorum-met",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-quorum-met"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.atLeast("quorum", 2, {
              a: ctx.steps.work({ label: "a", ms: FAST_MS }),
              b: ctx.steps.work({ label: "b", ms: 60 }),
              c: ctx.steps.work({ label: "c", ms: NEVER_MS }),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, {
          ok: true,
          result: [
            { key: "a", value: { label: "a" } },
            { key: "b", value: { label: "b" } },
          ],
        });
        await eventually(() => (aborted.includes("c") ? true : undefined), {
          timeoutMs: 2000,
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("atLeast reports QuorumNotMet with the required and reached counts", async (driver) => {
      const { work } = makeWorkStep("quorum-missed");
      const wf = defineWorkflow({
        name: "conf-scopes-quorum-missed",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-quorum-missed"),
        steps: { work },
        async execute(ctx) {
          const quorum = await ctx.atLeast("quorum", 2, {
            good: ctx.steps.work({ label: "good", ms: FAST_MS }, ONE_ATTEMPT),
            bad1: ctx.steps.work({ label: "bad1", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
            bad2: ctx.steps.work({ label: "bad2", ms: 20, fail: true }, ONE_ATTEMPT),
          });
          if (quorum.ok) return { ok: true };
          const { required, got, failures, completed } = quorum.error.details;
          return plain({
            ok: false,
            code: quorum.error.code,
            required,
            got,
            failedKeys: failures.map((failure) => failure.key).sort(),
            completed,
          });
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          ok: false,
          code: "QuorumNotMet",
          required: 2,
          got: 1,
          failedKeys: ["bad1", "bad2"],
          completed: [{ key: "good", value: { label: "good" } }],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("atMost returns count successes and cancels the remainder", async (driver) => {
      const { work, aborted } = makeWorkStep("at-most");
      const wf = defineWorkflow({
        name: "conf-scopes-at-most",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-at-most"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.atMost("sample", 1, {
              quick: ctx.steps.work({ label: "quick", ms: FAST_MS }),
              stuck: ctx.steps.work({ label: "stuck", ms: NEVER_MS }),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, [
          { key: "quick", value: { label: "quick" } },
        ]);
        await eventually(() => (aborted.includes("stuck") ? true : undefined), {
          timeoutMs: 2000,
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("atMost returns fewer than count when fewer entries succeed", async (driver) => {
      const { work } = makeWorkStep("at-most-fewer");
      const wf = defineWorkflow({
        name: "conf-scopes-at-most-fewer",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-at-most-fewer"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.atMost("sample", 2, {
              good: ctx.steps.work({ label: "good", ms: FAST_MS }, ONE_ATTEMPT),
              bad: ctx.steps.work({ label: "bad", ms: 20, fail: true }, ONE_ATTEMPT),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, [
          { key: "good", value: { label: "good" } },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("some returns every entry that succeeds and omits the failures", async (driver) => {
      const { work } = makeWorkStep("some");
      const wf = defineWorkflow({
        name: "conf-scopes-some",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-some"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.some("gather", {
              first: ctx.steps.work({ label: "first", ms: FAST_MS }, ONE_ATTEMPT),
              bad: ctx.steps.work({ label: "bad", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
              second: ctx.steps.work({ label: "second", ms: 60 }, ONE_ATTEMPT),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, [
          { key: "first", value: { label: "first" } },
          { key: "second", value: { label: "second" } },
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("some returns an empty list when every entry fails", async (driver) => {
      const { work } = makeWorkStep("some-none");
      const wf = defineWorkflow({
        name: "conf-scopes-some-none",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-some-none"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.some("gather", {
              a: ctx.steps.work({ label: "a", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
              b: ctx.steps.work({ label: "b", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, []);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("combinators report array entries with their index", async (driver) => {
      const { work } = makeWorkStep("indexed");
      const wf = defineWorkflow({
        name: "conf-scopes-indexed",
        args: idArgs,
        metadata: z.undefined(),
        result: json,
        identity: idIdentity("conf-scopes-indexed"),
        steps: { work },
        async execute(ctx) {
          return plain(
            await ctx.some("gather", {
              vendors: [
                ctx.steps.work({ label: "v0", ms: 60 }, ONE_ATTEMPT),
                ctx.steps.work({ label: "v1", ms: FAST_MS }, ONE_ATTEMPT),
              ],
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, [
          { key: "vendors", index: 1, value: { label: "v1" } },
          { key: "vendors", index: 0, value: { label: "v0" } },
        ]);
      } finally {
        await engine.shutdown();
      }
    });
  });
}
