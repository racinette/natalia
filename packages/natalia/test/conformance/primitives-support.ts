import { z } from "zod";
import { WorkflowEngine, defineStep, type TopLevelWorkflowDefinition } from "../../src";
import { FAST_POLLING, type ConformanceDriver } from "./harness";

export const idArgs = z.object({ id: z.string() });

/** Identity block for workflows whose only argument is `{ id }`. */
export function idIdentity(prefix: string) {
  return {
    schema: idArgs,
    deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
    deriveIdempotencyKey: (identity: { id: string }) => `${prefix}:${identity.id}`,
  };
}

/** A started engine over `driver` with the standard conformance settings. */
export async function startEngine<W extends Record<string, TopLevelWorkflowDefinition>>(
  driver: ConformanceDriver,
  workflows: W,
) {
  const engine = new WorkflowEngine({
    driver,
    workflows,
    gcIntervalSeconds: null,
    polling: FAST_POLLING,
  });
  await engine.start();
  return engine;
}

export const START = { metadata: undefined } as const;

/** Start options for `execute` that fail the scenario fast instead of hanging. */
export const BOUNDED_START = () => ({
  metadata: undefined,
  signal: AbortSignal.timeout(3000),
});

/** A signal for client-side waits, so a wait that never resolves fails fast. */
export const soon = () => AbortSignal.timeout(3000);

/** Resolves after `ms`; only for waits that no public API can observe. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const isAbortError = (err: unknown) =>
  err instanceof Error && err.name === "AbortError";

export const json = z.json();
export type Json = z.output<typeof json>;

/** `value` as plain JSON, so a workflow can return settlements verbatim. */
export function plain(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

/** Entry durations, far enough apart that completion order is unambiguous. */
export const FAST_MS = 5;
export const SLOW_MS = 150;
/** Long enough that the entry only ever ends by being cancelled. */
export const NEVER_MS = 30_000;

/** Call-site options that make a throwing step settle as failed at once. */
export const ONE_ATTEMPT = { timeout: { maxAttempts: 1 } } as const;

/**
 * A step that resolves to `{ label }` after `ms`, or throws when `fail` is
 * set. `started` and `aborted` record the labels whose attempt began and
 * whose attempt saw its abort signal fire.
 */
export function makeWorkStep(name: string) {
  const started: string[] = [];
  const aborted: string[] = [];
  const work = defineStep({
    name: `conf-scopes-${name}-work`,
    args: z.object({
      label: z.string(),
      ms: z.number(),
      fail: z.boolean().optional(),
    }),
    result: z.object({ label: z.string() }),
    retryPolicy: { intervalSeconds: 0.01, backoffRate: 1, maxIntervalSeconds: 0.01 },
    async execute(ctx) {
      started.push(ctx.args.label);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ctx.args.ms);
        ctx.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            aborted.push(ctx.args.label);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      if (ctx.args.fail) throw new Error(`${ctx.args.label} failed`);
      return { label: ctx.args.label };
    },
  });
  return { work, started, aborted };
}
