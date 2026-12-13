import { z } from "zod";
import { defineStep, defineWorkflow } from "../../src";
import { FAST_POLLING, type ConformanceDriver } from "./harness";

/** Args of every top-level workflow in the compensation scenarios. */
export const idArgs = z.object({ id: z.string() });

/** Identity block keyed by the workflow's `id` argument. */
export function identityById(prefix: string) {
  return {
    schema: idArgs,
    deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
  };
}

/** Engine options shared by the scenarios; add `workflows`. */
export function engineOptions(driver: ConformanceDriver) {
  return { driver, gcIntervalSeconds: null, polling: FAST_POLLING } as const;
}

/** What a recording step saw, shared between a scenario and its steps. */
export interface SagaLog {
  /** Labels of forward executions, in order. */
  readonly ran: string[];
  /** Labels of compensations, in the order their `undo` ran. */
  readonly undone: string[];
}

export function sagaLog(): SagaLog {
  return { ran: [], undone: [] };
}

/**
 * A compensable step that succeeds at once. Its forward run and its `undo`
 * each append the call's `label` to `log`.
 */
export function undoableStep<TName extends string>(name: TName, log: SagaLog) {
  return defineStep({
    name,
    args: z.object({ label: z.string() }),
    result: z.object({ receipt: z.string() }),
    async execute(ctx) {
      log.ran.push(ctx.args.label);
      return { receipt: `receipt:${ctx.args.label}` };
    },
    compensation: {
      result: z.object({ undone: z.string() }),
      async undo(ctx) {
        log.undone.push(ctx.args.label);
        return { undone: ctx.args.label };
      },
    },
  });
}

/** Resolve after `ms`, or reject as soon as `signal` aborts. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const done = z.object({ done: z.boolean() });
export const gate = z.object({ go: z.boolean() });

/** How long a scenario waits past `evictAfterSeconds` for a workflow to passivate. */
export const PASSIVATION_WAIT_MS = 120;

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A saga for operator scenarios: the workflow runs one compensable step per
 * `plan` entry, then fails, so the entries are unwound last to first. Each
 * entry's `mode` decides what its compensation does:
 * - `finish` returns at once,
 * - `wait` sets its `waiting` event and blocks until its `proceed` channel
 *   gets a message,
 * - `throw` throws for as long as `fault.active` is true, counting each throw
 *   in `fault.thrown`.
 * An entry with `refuse: true` fails its only forward attempt, so it is
 * compensated at once instead of during the unwind.
 * After the plan the workflow fails, unless `park: true` keeps it running:
 * it then sets its `parked` event, blocks on its `resume` channel and
 * completes when a message arrives.
 */
export function operatorSaga<TSlug extends string>(slug: TSlug) {
  const undone: string[] = [];
  const fault = { active: true, thrown: 0 };
  const book = defineStep({
    name: `conf-compensation-${slug}-book`,
    args: z.object({
      label: z.string(),
      mode: z.enum(["finish", "wait", "throw"]),
      refuse: z.boolean().optional(),
    }),
    result: z.object({ booking: z.string() }),
    async execute(ctx) {
      if (ctx.args.refuse) throw new Error("booking refused");
      return { booking: `booking:${ctx.args.label}` };
    },
    compensation: {
      events: { waiting: true },
      channels: { proceed: z.object({ go: z.boolean() }) },
      result: z.object({ note: z.string() }),
      async undo(ctx) {
        if (ctx.args.mode === "throw" && fault.active) {
          fault.thrown += 1;
          throw new Error(`cannot undo ${ctx.args.label}`);
        }
        if (ctx.args.mode === "wait") {
          ctx.events.waiting.set();
          await ctx.channels.proceed.receive();
        }
        undone.push(ctx.args.label);
        return { note: `undone:${ctx.args.label}` };
      },
    },
  });
  const wf = defineWorkflow({
    name: `conf-compensation-${slug}`,
    args: z.object({
      id: z.string(),
      plan: z.array(
        z.object({
          label: z.string(),
          mode: z.enum(["finish", "wait", "throw"]),
          refuse: z.boolean().optional(),
        }),
      ),
      park: z.boolean().optional(),
    }),
    metadata: z.undefined(),
    result: z.object({ done: z.boolean() }),
    identity: identityById(`conf-compensation-${slug}`),
    errors: { Rollback: true },
    events: { parked: true },
    channels: { resume: z.object({ go: z.boolean() }) },
    steps: { book },
    async execute(ctx) {
      for (const entry of ctx.args.plan) {
        await ctx.steps.book(entry, { timeout: { maxAttempts: 1 } });
      }
      if (ctx.args.park) {
        ctx.events.parked.set();
        await ctx.channels.resume.receive();
        return { done: true };
      }
      throw ctx.errors.Rollback("giving up");
    },
  });
  return { wf, book, undone, fault };
}
