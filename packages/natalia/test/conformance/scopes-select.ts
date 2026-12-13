import assert from "node:assert/strict";
import { z } from "zod";
import { defineWorkflow } from "../../src";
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
  soon,
  startEngine,
  type Json,
} from "./primitives-support";

export function selectScenarios(target: ConformanceTarget): void {
  scenarios(target, "Select", (scenario) => {
    scenario("select yields entries in the order they settle and empties remaining", async (driver) => {
      const { work } = makeWorkStep("select-order");
      const wf = defineWorkflow({
        name: "conf-scopes-select-order",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({
          before: z.array(z.string()),
          events: z.array(z.string()),
          remainingAfterEach: z.array(z.number()),
        }),
        identity: idIdentity("conf-scopes-select-order"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "race",
            {
              slow: ctx.steps.work({ label: "slow", ms: SLOW_MS }),
              fast: ctx.steps.work({ label: "fast", ms: FAST_MS }),
            },
            async (sctx, handles) => {
              const selector = sctx.select(handles);
              const before = [...selector.remaining].sort();
              const events: string[] = [];
              const remainingAfterEach: number[] = [];
              for await (const ev of selector) {
                events.push(`${ev.key}:${ev.result.label}`);
                remainingAfterEach.push(selector.remaining.size);
              }
              return { before, events, remainingAfterEach };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          before: ["fast", "slow"],
          events: ["fast:fast", "slow:slow"],
          remainingAfterEach: [1, 0],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("select yields each array entry with its index and each map entry with its key", async (driver) => {
      const { work } = makeWorkStep("select-shapes");
      const wf = defineWorkflow({
        name: "conf-scopes-select-shapes",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ events: z.array(z.string()), remaining: z.number() }),
        identity: idIdentity("conf-scopes-select-shapes"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "shapes",
            {
              list: [
                ctx.steps.work({ label: "l0", ms: FAST_MS }),
                ctx.steps.work({ label: "l1", ms: FAST_MS }),
              ],
              byName: new Map([
                ["x", ctx.steps.work({ label: "mx", ms: FAST_MS })],
                ["y", ctx.steps.work({ label: "my", ms: FAST_MS })],
              ]),
            },
            async (sctx, handles) => {
              const selector = sctx.select(handles);
              const events: string[] = [];
              for await (const ev of selector) {
                events.push(
                  ev.key === "list"
                    ? `list[${ev.index}]=${ev.result.label}`
                    : `byName[${ev.mapKey}]=${ev.result.label}`,
                );
              }
              return { events: events.sort(), remaining: selector.remaining.size };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          events: ["byName[x]=mx", "byName[y]=my", "list[0]=l0", "list[1]=l1"],
          remaining: 0,
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("select yields the failed settlement of an entry instead of throwing", async (driver) => {
      const { work } = makeWorkStep("select-failed");
      const wf = defineWorkflow({
        name: "conf-scopes-select-failed",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ results: z.array(json) }),
        identity: idIdentity("conf-scopes-select-failed"),
        steps: { work },
        async execute(ctx) {
          return ctx.scope(
            "failing",
            { bad: ctx.steps.work({ label: "bad", ms: FAST_MS, fail: true }, ONE_ATTEMPT) },
            async (sctx, handles) => {
              const results: Json[] = [];
              for await (const ev of sctx.select(handles)) {
                results.push(plain({ key: ev.key, result: ev.result }));
              }
              return { results };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, START);
        assert.deepEqual(result.ok && result.data, {
          results: [{ key: "bad", result: { ok: false, status: "timeout" } }],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a one-shot receive in select yields one message and drops out of remaining", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-scopes-select-one-shot",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({
          yielded: z.array(z.string()),
          remaining: z.number(),
          leftInMailbox: z.string(),
        }),
        identity: idIdentity("conf-scopes-select-one-shot"),
        channels: { notes: z.object({ text: z.string() }), go: z.object({}) },
        async execute(ctx) {
          await ctx.channels.go.receive();
          const selector = ctx.select({ once: ctx.channels.notes.receive() });
          const yielded: string[] = [];
          for await (const ev of selector) {
            yielded.push(`${ev.key}:${ev.message.text}`);
          }
          const next = await ctx.channels.notes.receiveNowait();
          return {
            yielded,
            remaining: selector.remaining.size,
            leftInMailbox: next?.text ?? "NONE",
          };
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        await handle.channels.notes.send({ text: "first" });
        await handle.channels.notes.send({ text: "second" });
        await handle.channels.go.send({});
        const result = await handle.wait({ signal: soon() });
        assert.deepEqual(result.ok && result.data, {
          yielded: ["once:first"],
          remaining: 0,
          leftInMailbox: "second",
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a one-shot receive with a deadline in select yields an undefined message when it expires", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-scopes-select-deadline",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ yielded: z.array(z.string()), remaining: z.number() }),
        identity: idIdentity("conf-scopes-select-deadline"),
        channels: { notes: z.object({ text: z.string() }) },
        async execute(ctx) {
          const selector = ctx.select({ once: ctx.channels.notes.receive(0.03) });
          const yielded: string[] = [];
          for await (const ev of selector) {
            yielded.push(`${ev.key}:${ev.message === undefined ? "UNDEFINED" : ev.message.text}`);
          }
          return { yielded, remaining: selector.remaining.size };
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const result = await engine.workflows.wf.execute({ id: "a" }, BOUNDED_START());
        assert.deepEqual(result.ok && result.data, {
          yielded: ["once:UNDEFINED"],
          remaining: 0,
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a streaming channel in select yields every message and stays in remaining", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-scopes-select-streaming",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ yielded: z.array(z.string()), stillRemaining: z.array(z.boolean()) }),
        identity: idIdentity("conf-scopes-select-streaming"),
        channels: { notes: z.object({ text: z.string() }) },
        async execute(ctx) {
          const selector = ctx.select({ notes: ctx.channels.notes });
          const yielded: string[] = [];
          const stillRemaining: boolean[] = [];
          for await (const ev of selector) {
            yielded.push(ev.message.text);
            stillRemaining.push(selector.remaining.has("notes"));
            if (ev.message.text === "stop") break;
          }
          return { yielded, stillRemaining };
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        for (const text of ["one", "two", "stop"]) {
          await handle.channels.notes.send({ text });
        }
        const result = await handle.wait({ signal: soon() });
        assert.deepEqual(result.ok && result.data, {
          yielded: ["one", "two", "stop"],
          stillRemaining: [true, true, true],
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("select multiplexes a channel and an entry in one loop", async (driver) => {
      const { work } = makeWorkStep("select-mixed");
      const wf = defineWorkflow({
        name: "conf-scopes-select-mixed",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ events: z.array(z.string()) }),
        identity: idIdentity("conf-scopes-select-mixed"),
        steps: { work },
        channels: { notes: z.object({ text: z.string() }) },
        async execute(ctx) {
          return ctx.scope(
            "mixed",
            { job: ctx.steps.work({ label: "job", ms: FAST_MS }) },
            async (sctx, { job }) => {
              const events: string[] = [];
              for await (const ev of sctx.select({ job, note: sctx.channels.notes.receive() })) {
                events.push(
                  ev.key === "job" ? `job:${ev.result.label}` : `note:${ev.message.text}`,
                );
              }
              return { events: events.sort() };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        await handle.channels.notes.send({ text: "hello" });
        const result = await handle.wait({ signal: soon() });
        assert.deepEqual(result.ok && result.data, { events: ["job:job", "note:hello"] });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("leaving select early does not let an unfired one-shot receive consume a later message", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-scopes-select-early-exit",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ exitedOn: z.string(), afterwards: z.string() }),
        identity: idIdentity("conf-scopes-select-early-exit"),
        channels: {
          notes: z.object({ text: z.string() }),
          cancel: z.object({ reason: z.string() }),
        },
        events: { leftSelect: true },
        async execute(ctx) {
          let exitedOn = "none";
          for await (const ev of ctx.select({
            notes: ctx.channels.notes,
            cancelOnce: ctx.channels.cancel.receive(),
          })) {
            if (ev.key === "notes") {
              exitedOn = ev.message.text;
              break;
            }
          }
          ctx.events.leftSelect.set();
          const cancel = await ctx.channels.cancel.receive();
          return { exitedOn, afterwards: cancel.reason };
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        await handle.channels.notes.send({ text: "leave" });
        await handle.events.leftSelect.wait({ signal: soon() });
        await handle.channels.cancel.send({ reason: "still-delivered" });
        const result = await handle.wait({ signal: soon() });
        assert.deepEqual(result.ok && result.data, {
          exitedOn: "leave",
          afterwards: "still-delivered",
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("returning from a scope on a channel message cancels the entry it was racing", async (driver) => {
      const { work, started, aborted } = makeWorkStep("select-cancel");
      const wf = defineWorkflow({
        name: "conf-scopes-select-cancel",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ outcome: z.string() }),
        identity: idIdentity("conf-scopes-select-cancel"),
        steps: { work },
        channels: { cancel: z.object({ reason: z.string() }) },
        async execute(ctx) {
          return ctx.scope(
            "cancelable",
            { job: ctx.steps.work({ label: "job", ms: NEVER_MS }) },
            async (sctx, { job }) => {
              for await (const ev of sctx.select({ cancel: sctx.channels.cancel.receive(), job })) {
                if (ev.key === "cancel") return { outcome: `cancelled:${ev.message.reason}` };
                return { outcome: `finished:${ev.result.label}` };
              }
              return { outcome: "exhausted" };
            },
          );
        },
      });
      const engine = await startEngine(driver, { wf });
      try {
        const { handle } = await engine.workflows.wf.start({ id: "a" }, START);
        await eventually(() => (started.includes("job") ? true : undefined));
        await handle.channels.cancel.send({ reason: "operator" });
        const result = await handle.wait({ signal: soon() });
        assert.deepEqual(result.ok && result.data, { outcome: "cancelled:operator" });
        await eventually(() => (aborted.includes("job") ? true : undefined), {
          timeoutMs: 2000,
        });
      } finally {
        await engine.shutdown();
      }
    });
  });
}
