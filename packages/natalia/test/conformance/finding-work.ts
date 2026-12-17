import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineQueue, defineWorkflow } from "../../src";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type StorageBackend,
} from "../../src/internal/storage-backend";
import {
  NO_POLLING,
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

/** A view of `driver` that counts the storage calls made through it. */
function countedCalls(driver: ConformanceDriver) {
  const backend = getStorageBackend(driver);
  const calls: string[] = [];
  const counted = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (
        typeof value !== "function" ||
        property === "registerDefinitions" ||
        property === "compareTopicCursors"
      ) {
        return value;
      }
      return (...args: unknown[]) => {
        calls.push(String(property));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as StorageBackend<unknown>;
  const view = new Proxy(driver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return counted;
      if (property === "close") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  return { driver: view, calls };
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const idArgs = z.object({ id: z.string() });

const chores = defineQueue({
  name: "conf-finding-work-chores",
  message: z.object({ id: z.string() }),
});

const napper = defineWorkflow({
  name: "conf-finding-work-napper",
  args: idArgs,
  metadata: z.undefined(),
  result: z.object({ woke: z.boolean() }),
  identity: {
    schema: idArgs,
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `conf-finding-work-napper:${id}`,
  },
  // Leave memory at once: the wake time then lives only in storage.
  evictAfterSeconds: 0.01,
  queues: { chores },
  async execute(ctx) {
    await ctx.sleep(1.2);
    return { woke: true };
  },
});

export function findingWorkScenarios(target: ConformanceTarget): void {
  scenarios(target, "Finding work", (scenario) => {
    scenario("an idle engine makes no storage calls until work comes due, then wakes for it", async (driver) => {
      const counted = countedCalls(driver);
      const engine = new WorkflowEngine({
        driver: counted.driver,
        workflows: { napper },
        gcIntervalSeconds: null,
        polling: NO_POLLING,
      });
      await engine.start();
      try {
        const handled: string[] = [];
        engine.queues[chores.name].registerHandler(async (ctx) => {
          handled.push(ctx.message.id);
        });
        const { handle } = await engine.workflows.napper.start(
          { id: "1" },
          { metadata: undefined },
        );
        // The workflow starts, sleeps, and leaves memory.
        await eventually(() =>
          counted.calls.includes("commitWorkflowBatch") ? true : undefined,
        );
        await pause(200);

        // Nothing is due for a while: nothing reads storage.
        counted.calls.length = 0;
        await pause(500);
        assert.deepEqual(counted.calls, []);

        // The sleep ends with no write to announce it: the due timer wakes the
        // engine for it.
        assert.deepEqual(await handle.wait({ signal: AbortSignal.timeout(5000) }), {
          ok: true,
          status: "completed",
          data: { woke: true },
        });
        assert.deepEqual(handled, []);
      } finally {
        await engine.shutdown();
      }
    });
  });
}
