import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import { eq } from "../../src/search";
import {
  NO_POLLING,
  eventually,
  scenarios,
  type ConformanceTarget,
} from "./harness";
import { workflowReplayScenarios } from "./workflows-replay";
import { workflowStepScenarios } from "./workflows-steps";
import {
  SETTLE_TIMEOUT_MS,
  engineOn,
  gate,
  identityById,
  running,
  within,
} from "./workflows-support";
import { workflowTerminationScenarios } from "./workflows-termination";

const add = defineStep({
  name: "add",
  args: z.object({ a: z.number(), b: z.number() }),
  result: z.object({ sum: z.number() }),
  async execute(ctx) {
    return { sum: ctx.args.a + ctx.args.b };
  },
});

const sumWorkflow = defineWorkflow({
  name: "conformance-sum",
  args: z.object({ id: z.string(), a: z.number(), b: z.number() }),
  metadata: z.undefined(),
  result: z.object({ sum: z.number() }),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `sum:${id}`,
  },
  steps: { add },
  async execute(ctx) {
    return ctx.steps.add({ a: ctx.args.a, b: ctx.args.b });
  },
});

export function workflowScenarios(target: ConformanceTarget): void {
  workflowStepScenarios(target);
  workflowReplayScenarios(target);
  workflowTerminationScenarios(target);
  scenarios(target, "Workflows", (scenario) => {
    scenario("runs a workflow to completion and returns its result", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { sumWorkflow },
        gcIntervalSeconds: null,
        polling: NO_POLLING,
      });
      await engine.start();
      try {
        const result = await engine.workflows.sumWorkflow.execute(
          { id: "one", a: 2, b: 3 },
          { metadata: undefined },
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { sum: 5 },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("starting twice with the same identity attaches to the first run", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { sumWorkflow },
        gcIntervalSeconds: null,
        polling: NO_POLLING,
      });
      await engine.start();
      try {
        const first = await engine.workflows.sumWorkflow.start(
          { id: "dup", a: 1, b: 1 },
          { metadata: undefined },
        );
        const second = await engine.workflows.sumWorkflow.start(
          { id: "dup", a: 40, b: 2 },
          { metadata: undefined },
        );
        assert.equal(second.handle.id, first.handle.id);
        assert.deepEqual(await second.handle.wait(), {
          ok: true,
          status: "completed",
          data: { sum: 2 },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("concurrent starts with one identity agree on a single run", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { sumWorkflow },
        gcIntervalSeconds: null,
        polling: NO_POLLING,
      });
      await engine.start();
      try {
        const starts = await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            engine.workflows.sumWorkflow.start(
              { id: "racing", a: i, b: 1 },
              { metadata: undefined },
            ),
          ),
        );
        assert.equal(new Set(starts.map((s) => s.handle.id)).size, 1);
        assert.equal(starts.filter((s) => s.created).length, 1);
        assert.equal(
          await engine.workflows.sumWorkflow.count(({ idempotencyKey }) => eq(idempotencyKey, "sum:racing")),
          1,
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("start followed by wait returns the same result as execute", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const { handle, created } = await engine.workflows.sumWorkflow.start(
          { id: "started", a: 4, b: 5 },
          { metadata: undefined },
        );
        assert.equal(created, true);
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { sum: 9 } },
        );
      });
    });

    scenario("the workflow body sees the id of its own handle", async (driver) => {
      const selfId = defineWorkflow({
        name: "conf-workflows-self-id",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ workflowId: z.string() }),
        identity: identityById("conf-workflows-self-id"),
        async execute(ctx) {
          return { workflowId: ctx.workflowId };
        },
      });
      await running(engineOn(driver, { selfId }), async (engine) => {
        const { handle } = await engine.workflows.selfId.start(
          { id: "a" },
          { metadata: undefined },
        );
        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { workflowId: handle.id } },
        );
      });
    });

    scenario("waiting on an identity that was never started reports not_found", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const missing = engine.workflows.sumWorkflow.get({ id: "nobody" });
        assert.deepEqual(await within(missing.wait()), {
          ok: false,
          status: "not_found",
        });
        assert.equal(await missing.fetchRow(), undefined);
      });
    });

    scenario("a row is running while the body is blocked and completed afterwards", async (driver) => {
      const stepEntered = gate();
      const release = gate();
      const hold = defineStep({
        name: "conf-workflows-status-hold",
        args: z.undefined(),
        result: z.void(),
        async execute() {
          stepEntered.open();
          await release.opened;
        },
      });
      const held = defineWorkflow({
        name: "conf-workflows-status",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-workflows-status"),
        steps: { hold },
        async execute(ctx) {
          await ctx.steps.hold(undefined);
          return { done: true };
        },
      });
      await running(engineOn(driver, { held }), async (engine) => {
        try {
          const { handle } = await engine.workflows.held.start(
            { id: "life" },
            { metadata: undefined },
          );
          await within(stepEntered.opened);
          const live = await handle.fetchRow();
          assert.equal(live?.status, "running");
          assert.ok(live.startedAt instanceof Date);
          assert.equal(live.completedAt, null);
          assert.equal(live.result, null);

          release.open();
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) });
          const settled = await handle.fetchRow();
          assert.equal(settled?.status, "completed");
          assert.deepEqual(settled.result, { done: true });
          assert.ok(settled.completedAt instanceof Date);
          assert.equal(settled.failedAt, null);
          assert.equal(settled.terminatedAt, null);
        } finally {
          release.open();
        }
      });
    });

    scenario("a row exposes the definition name, idempotency key and decoded args", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const { handle } = await engine.workflows.sumWorkflow.start(
          { id: "row", a: 1, b: 2 },
          { metadata: undefined },
        );
        await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) });
        const row = await handle.fetchRow();
        assert.equal(row?.id, handle.id);
        assert.equal(row.definitionName, "conformance-sum");
        assert.equal(row.idempotencyKey, "sum:row");
        assert.equal(handle.idempotencyKey, "sum:row");
        assert.deepEqual(row.args, { id: "row", a: 1, b: 2 });
        assert.equal(row.error, null);
        assert.ok(row.createdAt instanceof Date);
      });
    });

    scenario("fetchRow with a fields mask returns only the requested fields", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const { handle } = await engine.workflows.sumWorkflow.start(
          { id: "masked", a: 1, b: 2 },
          { metadata: undefined },
        );
        await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) });
        assert.deepEqual(
          await handle.fetchRow({ fields: { status: true, result: true } }),
          { status: "completed", result: { sum: 3 } },
        );
      });
    });

    scenario("a delayed start stays pending and does not begin before the delay elapses", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const { handle } = await engine.workflows.sumWorkflow.start(
          { id: "later", a: 1, b: 1 },
          { metadata: undefined, delay: 0.3 },
        );
        const waiting = await handle.fetchRow();
        assert.equal(waiting?.status, "pending");
        assert.equal(waiting.startedAt, null);
        assert.ok(waiting.scheduledAt instanceof Date);

        assert.deepEqual(
          await handle.wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { sum: 2 } },
        );
        const settled = await handle.fetchRow();
        assert.ok(settled?.startedAt instanceof Date);
        assert.ok(
          settled.startedAt.getTime() >= waiting.scheduledAt.getTime(),
          `started ${settled.startedAt.toISOString()}, scheduled ${waiting.scheduledAt.toISOString()}`,
        );
      });
    });

    scenario(
      "a start delay is counted from the moment the run is created",
      async (driver) => {
        await running(engineOn(driver, { sumWorkflow }), async (engine) => {
          const { handle } = await engine.workflows.sumWorkflow.start(
            { id: "later", a: 1, b: 1 },
            { metadata: undefined, delay: 0.3 },
          );
          const row = await handle.fetchRow();
          assert.ok(row?.scheduledAt);
          const delayMs = row.scheduledAt.getTime() - row.createdAt.getTime();
          assert.ok(delayMs >= 300, `scheduled ${delayMs}ms after creation`);
        });
      },
    );

    scenario("start reports created: false when it attaches to a live run", async (driver) => {
      const release = gate();
      const hold = defineStep({
        name: "conf-workflows-attach-live-hold",
        args: z.object({ value: z.number() }),
        result: z.object({ value: z.number() }),
        async execute(ctx) {
          await release.opened;
          return { value: ctx.args.value };
        },
      });
      const held = defineWorkflow({
        name: "conf-workflows-attach-live",
        args: z.object({ id: z.string(), value: z.number() }),
        metadata: z.undefined(),
        result: z.object({ value: z.number() }),
        identity: identityById("conf-workflows-attach-live"),
        steps: { hold },
        async execute(ctx) {
          return ctx.steps.hold({ value: ctx.args.value });
        },
      });
      await running(engineOn(driver, { held }), async (engine) => {
        try {
          const first = await engine.workflows.held.start(
            { id: "x", value: 1 },
            { metadata: undefined },
          );
          const second = await engine.workflows.held.start(
            { id: "x", value: 2 },
            { metadata: undefined },
          );
          assert.equal(first.created, true);
          assert.equal(second.created, false);
          assert.equal(second.handle.id, first.handle.id);
        } finally {
          release.open();
        }
      });
    });

    scenario("execute on a live run's identity returns that run's result", async (driver) => {
      const stepEntered = gate();
      const release = gate();
      const hold = defineStep({
        name: "conf-workflows-execute-attach-hold",
        args: z.object({ value: z.number() }),
        result: z.object({ value: z.number() }),
        async execute(ctx) {
          stepEntered.open();
          await release.opened;
          return { value: ctx.args.value };
        },
      });
      const held = defineWorkflow({
        name: "conf-workflows-execute-attach",
        args: z.object({ id: z.string(), value: z.number() }),
        metadata: z.undefined(),
        result: z.object({ value: z.number() }),
        identity: identityById("conf-workflows-execute-attach"),
        steps: { hold },
        async execute(ctx) {
          return ctx.steps.hold({ value: ctx.args.value });
        },
      });
      await running(engineOn(driver, { held }), async (engine) => {
        try {
          await engine.workflows.held.start(
            { id: "x", value: 1 },
            { metadata: undefined },
          );
          await within(stepEntered.opened);
          const attached = engine.workflows.held.execute(
            { id: "x", value: 2 },
            { metadata: undefined },
          );
          release.open();
          assert.deepEqual(await within(attached), {
            ok: true,
            status: "completed",
            data: { value: 1 },
          });
        } finally {
          release.open();
        }
      });
    });

    scenario("starting an identity whose run has settled attaches without running it again", async (driver) => {
      let runs = 0;
      const count = defineStep({
        name: "conf-workflows-attach-settled-count",
        args: z.undefined(),
        result: z.object({ run: z.number() }),
        async execute() {
          runs += 1;
          return { run: runs };
        },
      });
      const counted = defineWorkflow({
        name: "conf-workflows-attach-settled",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ run: z.number() }),
        identity: identityById("conf-workflows-attach-settled"),
        steps: { count },
        async execute(ctx) {
          return ctx.steps.count(undefined);
        },
      });
      await running(engineOn(driver, { counted }), async (engine) => {
        const first = await engine.workflows.counted.start(
          { id: "once" },
          { metadata: undefined },
        );
        await first.handle.wait({
          signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
        });

        const again = await engine.workflows.counted.start(
          { id: "once" },
          { metadata: undefined },
        );
        assert.equal(again.created, false);
        assert.equal(again.handle.id, first.handle.id);
        assert.deepEqual(
          await within(
            engine.workflows.counted.execute(
              { id: "once" },
              { metadata: undefined },
            ),
          ),
          { ok: true, status: "completed", data: { run: 1 } },
        );
        assert.equal(runs, 1);
      });
    });

    scenario("execute on a failed run's identity returns the recorded failure", async (driver) => {
      let runs = 0;
      const rejecting = defineWorkflow({
        name: "conf-workflows-attach-failed",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-attach-failed"),
        errors: { Rejected: true },
        async execute(ctx) {
          runs += 1;
          throw ctx.errors.Rejected(`rejected on run ${runs}`);
        },
      });
      await running(engineOn(driver, { rejecting }), async (engine) => {
        const first = await within(
          engine.workflows.rejecting.execute(
            { id: "x" },
            { metadata: undefined },
          ),
        );
        const second = await within(
          engine.workflows.rejecting.execute(
            { id: "x" },
            { metadata: undefined },
          ),
        );
        assert.equal(first.ok, false);
        assert.deepEqual(second, first);
        assert.equal(runs, 1);
      });
    });

    scenario("different identities run as independent workflows", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const [left, right] = await Promise.all([
          engine.workflows.sumWorkflow.start(
            { id: "left", a: 1, b: 1 },
            { metadata: undefined },
          ),
          engine.workflows.sumWorkflow.start(
            { id: "right", a: 10, b: 10 },
            { metadata: undefined },
          ),
        ]);
        assert.equal(left.created, true);
        assert.equal(right.created, true);
        assert.notEqual(left.handle.id, right.handle.id);
        const signal = AbortSignal.timeout(SETTLE_TIMEOUT_MS);
        assert.deepEqual(await left.handle.wait({ signal }), {
          ok: true,
          status: "completed",
          data: { sum: 2 },
        });
        assert.deepEqual(await right.handle.wait({ signal }), {
          ok: true,
          status: "completed",
          data: { sum: 20 },
        });
      });
    });

    scenario("get(identity) addresses the run started for that identity", async (driver) => {
      await running(engineOn(driver, { sumWorkflow }), async (engine) => {
        const { handle } = await engine.workflows.sumWorkflow.start(
          { id: "lookup", a: 3, b: 4 },
          { metadata: undefined },
        );
        const found = engine.workflows.sumWorkflow.get({ id: "lookup" });
        assert.equal(found.idempotencyKey, "sum:lookup");
        assert.deepEqual(await within(found.wait()), {
          ok: true,
          status: "completed",
          data: { sum: 7 },
        });
        const row = await found.fetchRow({ fields: { id: true } });
        assert.deepEqual(row, { id: handle.id });
      });
    });

    scenario("a workflow with explicit identity is keyed by the identity passed at start", async (driver) => {
      let runs = 0;
      const audit = defineWorkflow({
        name: "conf-workflows-explicit-identity",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.void(),
        identity: {
          schema: z.object({ date: z.string() }),
          deriveIdempotencyKey: (id) => `conf-workflows-audit:${id.date}`,
        },
        async execute() {
          runs += 1;
        },
      });
      await running(engineOn(driver, { audit }), async (engine) => {
        const first = await engine.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { date: "2026-06-29" },
        });
        const same = await engine.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { date: "2026-06-29" },
        });
        const other = await engine.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { date: "2026-06-30" },
        });
        assert.equal(
          first.handle.idempotencyKey,
          "conf-workflows-audit:2026-06-29",
        );
        assert.deepEqual(
          [first.created, same.created, other.created],
          [true, false, true],
        );
        const signal = AbortSignal.timeout(SETTLE_TIMEOUT_MS);
        await first.handle.wait({ signal });
        await other.handle.wait({ signal });
        assert.equal(runs, 2);
      });
    });

    scenario("undefined args and a void result round-trip as undefined", async (driver) => {
      let seenArgs: unknown = "unset";
      const empty = defineWorkflow({
        name: "conf-workflows-undefined-io",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.void(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdempotencyKey: ({ id }) => `conf-workflows-undefined-io:${id}`,
        },
        async execute(ctx) {
          seenArgs = ctx.args;
        },
      });
      await running(engineOn(driver, { empty }), async (engine) => {
        const result = await within(
          engine.workflows.empty.execute(undefined, {
            metadata: undefined,
            identity: { id: "x" },
          }),
        );
        assert.equal(result.status, "completed");
        assert.equal(result.ok && result.data, undefined);
        assert.equal(seenArgs, undefined);
      });
    });

    scenario("nested args and results round-trip unchanged", async (driver) => {
      const payload = z.object({
        id: z.string(),
        tags: z.array(z.string()),
        matrix: z.array(z.array(z.number())),
        nested: z.object({
          flag: z.boolean(),
          nothing: z.null(),
          maybe: z.string().optional(),
          text: z.string(),
          ratio: z.number(),
        }),
      });
      const echoStep = defineStep({
        name: "conf-workflows-nested-echo",
        args: payload,
        result: payload,
        async execute(ctx) {
          return ctx.args;
        },
      });
      const echo = defineWorkflow({
        name: "conf-workflows-nested",
        args: payload,
        metadata: z.undefined(),
        result: payload,
        identity: identityById("conf-workflows-nested"),
        steps: { echoStep },
        async execute(ctx) {
          return ctx.steps.echoStep(ctx.args);
        },
      });
      const value = {
        id: "n",
        tags: ["a", "", "ünïcødé ✓", 'quote"\\\n'],
        matrix: [[1, 2], [], [-0.5, 1e21]],
        nested: { flag: false, nothing: null, text: "{}", ratio: 0.1 },
      };
      await running(engineOn(driver, { echo }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.echo.execute(value, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: value },
        );
        const row = await engine.workflows.echo
          .get({ id: "n" })
          .fetchRow({ fields: { args: true, result: true } });
        assert.deepEqual(row, { args: value, result: value });
      });
    });

    scenario("a codec Date in args and result is a Date in the body, the result and the row", async (driver) => {
      const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
        decode: (iso) => new Date(iso),
        encode: (date) => date.toISOString(),
      });
      let bodySawDate = false;
      const dated = defineWorkflow({
        name: "conf-workflows-date-io",
        args: z.object({ id: z.string(), at: isoDateCodec }),
        metadata: z.undefined(),
        result: z.object({ at: isoDateCodec }),
        identity: identityById("conf-workflows-date-io"),
        async execute(ctx) {
          bodySawDate = ctx.args.at instanceof Date;
          return { at: new Date(ctx.args.at.getTime() + 1000) };
        },
      });
      await running(engineOn(driver, { dated }), async (engine) => {
        const result = await within(
          engine.workflows.dated.execute(
            { id: "d", at: new Date("2026-01-02T03:04:05.678Z") },
            { metadata: undefined },
          ),
        );
        assert.equal(bodySawDate, true);
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { at: new Date("2026-01-02T03:04:06.678Z") },
        });
        const row = await engine.workflows.dated
          .get({ id: "d" })
          .fetchRow({ fields: { args: true, result: true } });
        assert.deepEqual(row, {
          args: { id: "d", at: new Date("2026-01-02T03:04:05.678Z") },
          result: { at: new Date("2026-01-02T03:04:06.678Z") },
        });
      });
    });

    scenario("bigint codecs round-trip across args, errors, fetchRow and raw-JSON find", async (driver) => {
      const bigintCodec = z.codec(z.string().regex(/^-?\d+$/), z.bigint(), {
        decode: (s) => BigInt(s),
        encode: (n) => n.toString(),
      });
      const big = 9_007_199_254_740_993n;
      const wf = defineWorkflow({
        name: "conf-workflows-bigint-codec",
        args: z.object({ id: z.string(), amount: bigintCodec, fail: z.boolean().optional() }),
        metadata: z.undefined(),
        result: z.object({ total: bigintCodec }),
        identity: identityById("conf-workflows-bigint-codec"),
        errors: {
          TooBig: z.object({ limit: bigintCodec }),
        },
        async execute(ctx) {
          if (ctx.args.fail) {
            throw ctx.errors.TooBig("limit exceeded", { limit: ctx.args.amount });
          }
          return { total: ctx.args.amount + 1n };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const okRes = await within(
          engine.workflows.wf.execute({ id: "ok", amount: big }, { metadata: undefined }),
        );
        assert.deepEqual(okRes, { ok: true, status: "completed", data: { total: big + 1n } });

        const matched = await engine.workflows.wf.find(
          (w) => eq(w.args.amount, big.toString()),
          { fields: { args: true, result: true } },
        );
        assert.equal(matched.length, 1);
        assert.equal(matched[0]!.row.args.amount, big);
        assert.equal(matched[0]!.row.result?.total, big + 1n);

        const failRes = await within(
          engine.workflows.wf.execute({ id: "fail", amount: big, fail: true }, { metadata: undefined }),
        );
        assert.equal(failRes.ok, false);
        if (!failRes.ok && failRes.status === "failed") {
          assert.equal(failRes.error.code, "TooBig");
          assert.equal(failRes.error.details.limit, big);
        }
        const failRow = await engine.workflows.wf.get({ id: "fail" }).fetchRow();
        assert.deepEqual(failRow?.error?.details, { limit: big });
      });
    });

    scenario("start rejects args that fail the args schema and creates no run", async (driver) => {
      const strict = defineWorkflow({
        name: "conf-workflows-invalid-args",
        args: z.object({ id: z.string(), amount: z.number().positive() }),
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-invalid-args"),
        async execute() {},
      });
      await running(engineOn(driver, { strict }), async (engine) => {
        await assert.rejects(
          engine.workflows.strict.start(
            { id: "bad", amount: -1 },
            { metadata: undefined },
          ),
        );
        assert.equal(
          await engine.workflows.strict.get({ id: "bad" }).fetchRow(),
          undefined,
        );
      });
    });

    scenario("metadata is stored on the row and can take part in the identity", async (driver) => {
      const tenantScoped = defineWorkflow({
        name: "conf-workflows-metadata",
        args: z.object({ orderId: z.string() }),
        metadata: z.object({ tenantId: z.string(), priority: z.number() }),
        result: z.object({ orderId: z.string() }),
        identity: {
          schema: z.object({ tenantId: z.string(), orderId: z.string() }),
          deriveIdentity: ({ args, metadata }) => ({
            tenantId: metadata.tenantId,
            orderId: args.orderId,
          }),
          deriveIdempotencyKey: (id) =>
            `conf-workflows-metadata:${id.tenantId}:${id.orderId}`,
        },
        async execute(ctx) {
          return { orderId: ctx.args.orderId };
        },
      });
      await running(engineOn(driver, { tenantScoped }), async (engine) => {
        const acme = await engine.workflows.tenantScoped.start(
          { orderId: "o-1" },
          { metadata: { tenantId: "acme", priority: 3 } },
        );
        const globex = await engine.workflows.tenantScoped.start(
          { orderId: "o-1" },
          { metadata: { tenantId: "globex", priority: 7 } },
        );
        assert.equal(globex.created, true);
        assert.notEqual(globex.handle.id, acme.handle.id);
        assert.equal(
          acme.handle.idempotencyKey,
          "conf-workflows-metadata:acme:o-1",
        );
        const row = await engine.workflows.tenantScoped
          .get({ tenantId: "globex", orderId: "o-1" })
          .fetchRow({ fields: { id: true, metadata: true } });
        assert.deepEqual(row, {
          id: globex.handle.id,
          metadata: { tenantId: "globex", priority: 7 },
        });
      });
    });

    scenario("ctx.sleep suspends the workflow for at least the requested time", async (driver) => {
      const sleeper = defineWorkflow({
        name: "conf-workflows-sleep",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ elapsedMs: z.number() }),
        identity: identityById("conf-workflows-sleep"),
        async execute(ctx) {
          const before = ctx.timestamp;
          await ctx.sleep(0.15);
          return { elapsedMs: ctx.timestamp - before };
        },
      });
      await running(engineOn(driver, { sleeper }), async (engine) => {
        const { handle } = await engine.workflows.sleeper.start(
          { id: "s" },
          { metadata: undefined },
        );
        const result = await handle.wait({
          signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
        });
        assert.ok(
          result.ok && result.data.elapsedMs >= 150,
          JSON.stringify(result),
        );
        const row = await handle.fetchRow();
        assert.ok(row?.startedAt && row.completedAt);
        assert.ok(row.completedAt.getTime() - row.startedAt.getTime() >= 150);
      });
    });

    scenario("a sleeping workflow is reported as running", async (driver) => {
      const sleeper = defineWorkflow({
        name: "conf-workflows-sleep-status",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-sleep-status"),
        async execute(ctx) {
          await ctx.sleep(0.4);
        },
      });
      await running(engineOn(driver, { sleeper }), async (engine) => {
        const { handle } = await engine.workflows.sleeper.start(
          { id: "s" },
          { metadata: undefined },
        );
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "running" ? true : undefined;
        });
        const result = await handle.wait({
          signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
        });
        assert.equal(result.status, "completed");
      });
    });

    for (const form of ["epoch", "date"] as const) {
      scenario(`ctx.sleepUntil with a ${form} target resumes no earlier than the target`, async (driver) => {
        const sleeper = defineWorkflow({
          name: `conf-workflows-sleep-until-${form}`,
          args: z.object({ id: z.string() }),
          metadata: z.undefined(),
          result: z.object({ targetMs: z.number(), resumedMs: z.number() }),
          identity: identityById(`conf-workflows-sleep-until-${form}`),
          async execute(ctx) {
            const targetMs = ctx.timestamp + 150;
            await ctx.sleepUntil(
              form === "date" ? new Date(targetMs) : targetMs,
            );
            return { targetMs, resumedMs: ctx.timestamp };
          },
        });
        await running(engineOn(driver, { sleeper }), async (engine) => {
          const result = await within(
            engine.workflows.sleeper.execute(
              { id: "s" },
              { metadata: undefined },
            ),
          );
          assert.ok(
            result.ok && result.data.resumedMs >= result.data.targetMs,
            JSON.stringify(result),
          );
        });
      });
    }

    scenario("ctx.date is the Date form of ctx.timestamp", async (driver) => {
      const clock = defineWorkflow({
        name: "conf-workflows-clock",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ timestamp: z.number(), dateMs: z.number() }),
        identity: identityById("conf-workflows-clock"),
        async execute(ctx) {
          return { timestamp: ctx.timestamp, dateMs: ctx.date.getTime() };
        },
      });
      await running(engineOn(driver, { clock }), async (engine) => {
        const result = await within(
          engine.workflows.clock.execute({ id: "c" }, { metadata: undefined }),
        );
        assert.ok(
          result.ok && result.data.timestamp === result.data.dateMs,
          JSON.stringify(result),
        );
      });
    });
  });
}
