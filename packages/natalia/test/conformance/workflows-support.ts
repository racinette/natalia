import { z } from "zod";
import {
  WorkflowEngine,
  type TopLevelWorkflowDefinition,
  type WorkflowEngineConfig,
} from "../../src";
import { NO_POLLING, eventually, type ConformanceDriver } from "./harness";

/** Upper bound for any single wait, so a stuck scenario fails instead of hanging. */
export const SETTLE_TIMEOUT_MS = 5000;

const quietLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

/**
 * An engine on `driver` with the suite defaults (no GC, fast polling, silent
 * logger). `overrides` replaces any of them.
 */
export function engineOn<W extends Record<string, TopLevelWorkflowDefinition>>(
  driver: ConformanceDriver,
  workflows: W,
  overrides: Partial<WorkflowEngineConfig<W, ConformanceDriver>> = {},
): WorkflowEngine<W, ConformanceDriver> {
  return new WorkflowEngine({
    driver,
    workflows,
    gcIntervalSeconds: null,
    polling: NO_POLLING,
    logger: quietLogger,
    ...overrides,
  });
}

/** Start `engine`, run `body`, and always shut the engine down. */
export async function running<E extends { start(): Promise<void>; shutdown(): Promise<void> }>(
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

/** Identity block for workflows keyed by an `id` argument. */
export function identityById(prefix: string) {
  return {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
  };
}

/** A promise opened from outside, to hold a step until the scenario is ready. */
export interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

export function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Reject if `promise` has not settled within `timeoutMs`. */
export async function within<T>(
  promise: Promise<T>,
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Not settled within ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve when `signal` aborts; step bodies use it to hang until cancelled. */
export function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Poll a handle until its row reports `status`. */
export async function reaches(
  handle: {
    fetchRow(opts: {
      fields: { status: true };
    }): Promise<{ status: string } | undefined>;
  },
  status: string,
): Promise<void> {
  await eventually(async () => {
    const row = await handle.fetchRow({ fields: { status: true } });
    return row?.status === status ? true : undefined;
  });
}
