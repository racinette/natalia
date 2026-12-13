import assert from "node:assert/strict";
import { z } from "zod";
import { defineStep, defineWorkflow } from "../../src";
import { eventually, scenarios, type ConformanceTarget } from "./harness";
import {
  BOUNDED_START,
  FAST_MS,
  NEVER_MS,
  ONE_ATTEMPT,
  SLOW_MS,
  START,
  idArgs,
  idIdentity,
  json,
  makeWorkStep,
  plain,
  startEngine,
} from "./primitives-support";
import { combinatorScenarios } from "./scopes-combinators";
import { selectScenarios } from "./scopes-select";

const NESTED_CANCEL_HANG =
  "hangs: the nested scope awaits its callback before cancelling the entry that callback is joining";

export function scopeScenarios(target: ConformanceTarget): void {
  scenarios(target, "Scopes and join", (scenario) => {
    scenario("a scope returns the value its callback returns", async (driver) => {
      const { work } = makeWorkStep("returns");
      const wf = defineWorkflow({
        name: "conf-scopes-returns",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ labels: z.array(z.string()) }),
        identity: idIdentity("conf-scopes-returns"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "pair",
            {
              left: ctx.steps.work({ label: "left", ms: FAST_MS }),
              right: ctx.steps.work({ label: "right", ms: FAST_MS }),
            },
            async (sctx, handles) => {
              const left = await sctx.join(handles.left);
              const right = await sctx.join(handles.right);
              return { labels: [left.label, right.label] };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        assert.deepEqual(await engine.workflows.wf.execute({ id: "a" }, START), {
          ok: true,
          status: "completed",
          data: { labels: ["left", "right"] },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("scope entries run concurrently", async (driver) => {
      // Each step waits (bounded) for the other to have started; run one
      // after the other, neither would see its peer.
      let running = 0;
      let bothRunning: () => void = () => {};
      const overlap = new Promise<void>((resolve) => {
        bothRunning = resolve;
      });
      const meet = defineStep({
        name: "conf-scopes-concurrent-meet",
        args: z.object({}),
        result: z.object({ sawPeer: z.boolean() }),
        async execute() {
          running += 1;
          if (running === 2) bothRunning();
          const sawPeer = await Promise.race([
            overlap.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 400)),
          ]);
          return { sawPeer };
        },
      });
      const wf = defineWorkflow({
        name: "conf-scopes-concurrent",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ sawPeer: z.array(z.boolean()) }),
        identity: idIdentity("conf-scopes-concurrent"),
        steps: { meet },
        async execute(ctx) {
          return ctx.scope(
            "meeting",
            { a: ctx.steps.meet({}), b: ctx.steps.meet({}) },
            async (sctx, { a, b }) => {
              const first = await sctx.join(a);
              const second = await sctx.join(b);
              return { sawPeer: [first.sawPeer, second.sawPeer] };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, { sawPeer: [true, true] });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("join with a timeout reports join_timeout and leaves the entry running", async (driver) => {
      const { work, started, aborted } = makeWorkStep("join-timeout");
      const wf = defineWorkflow({
        name: "conf-scopes-join-timeout",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ first: json, second: json }),
        identity: idIdentity("conf-scopes-join-timeout"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "bounded",
            { slow: ctx.steps.work({ label: "slow", ms: SLOW_MS }) },
            async (sctx, { slow }) => {
              const first = await sctx.join(slow, { timeout: 0.02 });
              const second = await sctx.join(slow);
              return { first: plain(first), second: plain(second) };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          first: { ok: false, status: "join_timeout" },
          second: { label: "slow" },
        });
        assert.deepEqual(started, ["slow"]);
        assert.deepEqual(aborted, []);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("join with a timeout returns the settlement when the entry finishes in time", async (driver) => {
      const { work } = makeWorkStep("join-in-time");
      const wf = defineWorkflow({
        name: "conf-scopes-join-in-time",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ joined: json }),
        identity: idIdentity("conf-scopes-join-in-time"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "bounded",
            { fast: ctx.steps.work({ label: "fast", ms: FAST_MS }) },
            async (sctx, { fast }) => ({
              joined: plain(await sctx.join(fast, { timeout: 30 })),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, { joined: { label: "fast" } });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("join returns the timeout settlement of an entry that used up its attempts", async (driver) => {
      const { work, started } = makeWorkStep("join-failed");
      const wf = defineWorkflow({
        name: "conf-scopes-join-failed",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ good: json, bad: json }),
        identity: idIdentity("conf-scopes-join-failed"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "mixed",
            {
              good: ctx.steps.work({ label: "good", ms: FAST_MS }, ONE_ATTEMPT),
              bad: ctx.steps.work({ label: "bad", ms: FAST_MS, fail: true }, ONE_ATTEMPT),
            },
            async (sctx, { good, bad }) => ({
              good: plain(await sctx.join(good)),
              bad: plain(await sctx.join(bad)),
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          good: { ok: true, result: { label: "good" } },
          bad: { ok: false, status: "timeout" },
        });
        assert.deepEqual([...started].sort(), ["bad", "good"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("leaving a scope cancels entries that were not joined", async (driver) => {
      const { work, aborted } = makeWorkStep("exit-cancel");
      const wf = defineWorkflow({
        name: "conf-scopes-exit-cancel",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ joined: z.string() }),
        identity: idIdentity("conf-scopes-exit-cancel"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "partial",
            {
              fast: ctx.steps.work({ label: "fast", ms: FAST_MS }),
              stuck: ctx.steps.work({ label: "stuck", ms: NEVER_MS }),
            },
            async (sctx, { fast }) => ({ joined: (await sctx.join(fast)).label }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, { joined: "fast" });
        await eventually(() => (aborted.includes("stuck") ? true : undefined), {
          timeoutMs: 2000,
        });
        assert.deepEqual(aborted, ["stuck"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a cancelled step is not retried after its scope exits", async (driver) => {
      const { work, started, aborted } = makeWorkStep("no-retry");
      const wf = defineWorkflow({
        name: "conf-scopes-no-retry",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: idIdentity("conf-scopes-no-retry"),
        steps: { work },
        channels: { finish: z.object({}) },
        async execute(ctx) {
          await ctx.scope(
            "abandon",
            {
              fast: ctx.steps.work({ label: "fast", ms: FAST_MS }),
              stuck: ctx.steps.work({ label: "stuck", ms: NEVER_MS }),
            },
            async (sctx, { fast }) => {
              await sctx.join(fast);
            },
          );
          await ctx.channels.finish.receive();
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        await eventually(() => (aborted.includes("stuck") ? true : undefined), {
          timeoutMs: 2000,
        });
        // The step retries every 10ms; a retry of the cancelled entry would
        // have started well within this window.
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(started.filter((label) => label === "stuck"), ["stuck"]);
        await handle.channels.finish.send({});
        assert.equal((await handle.wait()).ok, true);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a nested scope is an entry whose settlement is the inner callback's value", async (driver) => {
      const { work } = makeWorkStep("nested");
      const wf = defineWorkflow({
        name: "conf-scopes-nested",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ inner: z.string(), sibling: z.string() }),
        identity: idIdentity("conf-scopes-nested"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "outer",
            {
              inner: ctx.scope(
                "inner",
                { leaf: ctx.steps.work({ label: "leaf", ms: FAST_MS }) },
                async (ictx, { leaf }) => `inner:${(await ictx.join(leaf)).label}`,
              ),
              sibling: ctx.steps.work({ label: "sibling", ms: FAST_MS }),
            },
            async (sctx, { inner, sibling }) => ({
              inner: await sctx.join(inner),
              sibling: (await sctx.join(sibling)).label,
            }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, { inner: "inner:leaf", sibling: "sibling" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("leaving an outer scope cancels the entries of an unjoined nested scope", async (driver) => {
      const { work, aborted } = makeWorkStep("nested-cancel");
      const wf = defineWorkflow({
        name: "conf-scopes-nested-cancel",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ joined: z.string() }),
        identity: idIdentity("conf-scopes-nested-cancel"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "outer",
            {
              inner: ctx.scope(
                "inner",
                { leaf: ctx.steps.work({ label: "leaf", ms: NEVER_MS }) },
                async (ictx, { leaf }) => (await ictx.join(leaf)).label,
              ),
              fast: ctx.steps.work({ label: "fast", ms: FAST_MS }),
            },
            async (sctx, { fast }) => ({ joined: (await sctx.join(fast)).label }),
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, { joined: "fast" });
        await eventually(() => (aborted.includes("leaf") ? true : undefined), {
          timeoutMs: 2000,
        });
      } finally {
        await engine.shutdown();
      }
    }, {
      knownFailures: {
        memory: NESTED_CANCEL_HANG,
        pglite: NESTED_CANCEL_HANG,
        postgres: NESTED_CANCEL_HANG,
      },
    });

    scenario("two concurrent scopes with the same name halt the workflow with ScopeNameCollisionError", async (driver) => {
      const { work } = makeWorkStep("collision");
      const wf = defineWorkflow({
        name: "conf-scopes-collision",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: idIdentity("conf-scopes-collision"),
        steps: { work },
        async execute(ctx) {
          await ctx.scope(
            "outer",
            {
              left: ctx.scope(
                "twin",
                { leaf: ctx.steps.work({ label: "left", ms: SLOW_MS }) },
                async (ictx, { leaf }) => ictx.join(leaf),
              ),
              right: ctx.scope(
                "twin",
                { leaf: ctx.steps.work({ label: "right", ms: SLOW_MS }) },
                async (ictx, { leaf }) => ictx.join(leaf),
              ),
            },
            async (sctx, { left, right }) => {
              await sctx.join(left);
              await sctx.join(right);
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "halted" ? true : undefined;
        });
        const halts = await handle.halts.find({ fields: { errorType: true, status: true } });
        assert.deepEqual(
          halts.map((halt) => halt.row),
          [{ errorType: "ScopeNameCollisionError", status: "pending" }],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a scope's result is the same after the workflow is passivated and replayed", async (driver) => {
      const { work, started } = makeWorkStep("replay");
      const observed: string[][] = [];
      const wf = defineWorkflow({
        name: "conf-scopes-replay",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ order: z.array(z.string()) }),
        identity: idIdentity("conf-scopes-replay"),
        evictAfterSeconds: 0.02,
        steps: { work },
        async execute(ctx) {
          const order = await ctx.scope(
            "race",
            {
              slow: ctx.steps.work({ label: "slow", ms: 60 }),
              fast: ctx.steps.work({ label: "fast", ms: FAST_MS }),
            },
            async (sctx, handles) => {
              const seen: string[] = [];
              for await (const ev of sctx.select(handles)) {
                seen.push(`${ev.key}:${ev.result.label}`);
              }
              return seen;
            },
          );
          observed.push(order);
          // Far longer than the eviction threshold: the instance is passivated
          // and the scope above is replayed when the timer fires.
          await ctx.sleep(0.3);
          return { order };
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, { order: ["fast:fast", "slow:slow"] });
        assert.ok(observed.length >= 2, `expected a replay, body ran ${observed.length}x`);
        for (const order of observed) {
          assert.deepEqual(order, ["fast:fast", "slow:slow"]);
        }
        assert.deepEqual([...started].sort(), ["fast", "slow"]);
      } finally {
        await engine.shutdown();
      }
    });
  });

  selectScenarios(target);
  combinatorScenarios(target);
}
