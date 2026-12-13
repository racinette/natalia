import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../../src";
import { FAST_POLLING, scenarios, type ConformanceTarget } from "./harness";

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
  scenarios(target, "Workflows", (scenario) => {
    scenario("runs a workflow to completion and returns its result", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { sumWorkflow },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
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
        polling: FAST_POLLING,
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
  });
}
