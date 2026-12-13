import { z } from "zod";
import { defineWorkflow } from "../../src";
import { FAST_POLLING, eventually } from "./harness";

/** Engine options every child/external workflow scenario shares. */
export const ENGINE_OPTIONS = {
  gcIntervalSeconds: null,
  polling: FAST_POLLING,
} as const;

/** Args of every root workflow in these scenarios: just its identity. */
export const rootArgs = z.object({ id: z.string() });

/** Identity block for a root workflow addressed by `{ id }`. */
export function rootIdentity(prefix: string) {
  return {
    schema: rootArgs,
    deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
  };
}

interface Lifecycle {
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Start `engine`, run `body`, and always shut the engine down. */
export async function withEngine<E extends Lifecycle>(
  engine: E,
  body: (engine: E) => Promise<void>,
): Promise<void> {
  await engine.start();
  try {
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

interface Waitable<R> {
  wait(options?: { signal?: AbortSignal }): Promise<R>;
}

/**
 * Wait for a workflow to settle, giving up after a few seconds so a workflow
 * that never settles fails its scenario instead of hanging the run.
 */
export function settled<R>(handle: Waitable<R>, timeoutMs = 5000): Promise<R> {
  return handle.wait({ signal: AbortSignal.timeout(timeoutMs) });
}

/** Poll until `condition` holds. */
export async function until(condition: () => Promise<boolean>): Promise<void> {
  await eventually(async () => ((await condition()) ? true : undefined));
}

/** Real-time pause, for asserting that something does NOT happen. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const workerMode = z.enum([
  "echo",
  "reject",
  "sleep",
  "await-command",
  "crash",
]);

/**
 * Child-only workflow whose behaviour is picked by `mode`:
 * - `echo` completes with `value`;
 * - `reject` fails with its declared `Rejected` error;
 * - `sleep` completes with `value` after a short durable sleep;
 * - `await-command` completes with the text of the first `command` message;
 * - `crash` throws an undeclared error, which halts it.
 */
export const worker = defineWorkflow({
  name: "conf-child-worker",
  args: z.object({ mode: workerMode, value: z.string() }),
  metadata: z.undefined(),
  result: z.object({ value: z.string() }),
  errors: { Rejected: z.object({ reason: z.string() }) },
  channels: { command: z.object({ text: z.string() }) },
  async execute(ctx) {
    switch (ctx.args.mode) {
      case "echo":
        return { value: ctx.args.value };
      case "reject":
        throw ctx.errors.Rejected("rejected by worker", {
          reason: ctx.args.value,
        });
      case "sleep":
        await ctx.sleep(0.05);
        return { value: ctx.args.value };
      case "await-command": {
        const command = await ctx.channels.command.receive();
        return { value: command.text };
      }
      case "crash":
        throw new Error("worker bug");
    }
  },
});

/**
 * Root workflow that runs one `worker` child per entry of `modes` inside a
 * scope and keeps them alive until it receives `finish`; the scope then exits
 * without having consumed any child.
 */
export const supervisor = defineWorkflow({
  name: "conf-child-supervisor",
  args: z.object({ id: z.string(), modes: z.array(workerMode) }),
  metadata: z.undefined(),
  result: z.object({ finishedBy: z.string() }),
  identity: rootIdentity("conf-child-supervisor"),
  channels: { finish: z.object({ by: z.string() }) },
  childWorkflows: { task: worker },
  async execute(ctx) {
    return ctx.scope(
      "supervised",
      {
        tasks: ctx.args.modes.map((mode, index) =>
          ctx.childWorkflows.task(
            { mode, value: `${mode}-${index}` },
            { metadata: undefined },
          ),
        ),
      },
      async (sctx) => {
        const finish = await sctx.channels.finish.receive();
        return { finishedBy: finish.by };
      },
    );
  },
});
