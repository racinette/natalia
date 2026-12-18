import { describe, it } from "node:test";
import type { StorageDriver } from "../../src";
import type { RuntimeClock } from "../../src/internal/clock";

/**
 * Per-category retention durations (in seconds, or `null` = keep forever)
 * understood by drivers that participate in retention conformance scenarios.
 */
export interface ConformanceRetention {
  readonly workflows?: number | null;
  readonly requests?: number | null;
  readonly queues?: number | null;
  readonly deadLetters?: number | null;
  readonly topics?: number | null;
  readonly schedules?: number | null;
}

/** A driver under test; `close` releases whatever storage it opened. */
export type ConformanceDriver = StorageDriver<unknown> & {
  runGarbageCollection?(batchSize?: number): Promise<number>;
  close(): Promise<void>;
};

/** One storage driver the conformance scenarios run against. */
export interface ConformanceTarget {
  /** Short name shown in test output, e.g. `memory` or `pglite`. */
  readonly name: string;
  /**
   * A driver over fresh, empty storage. Each scenario gets its own. With
   * `clock`, the driver keeps time by it rather than by the system clock.
   */
  createDriver(options?: {
    readonly clock?: RuntimeClock;
    readonly retention?: ConformanceRetention;
  }): Promise<ConformanceDriver>;
}

export interface ScenarioOptions {
  /**
   * Targets on which the scenario is known to fail, by target name, with the
   * reason. The scenario still runs there and is reported as a TODO, so a
   * fix shows up as an unexpected pass.
   */
  readonly knownFailures?: Readonly<Record<string, string>>;
  /** Storage retention policy for this scenario's driver. */
  readonly retention?: ConformanceRetention;
}

export type Scenario = (
  title: string,
  body: (driver: ConformanceDriver) => Promise<void>,
  options?: ScenarioOptions,
) => void;

/**
 * Declare a group of scenarios for `target`. Each scenario receives a fresh
 * driver, which is closed when the scenario ends.
 */
export function scenarios(
  target: ConformanceTarget,
  area: string,
  declare: (scenario: Scenario) => void,
): void {
  describe(`${area} [${target.name}]`, () => {
    declare((title, body, options) => {
      const todo = options?.knownFailures?.[target.name];
      it(title, { todo }, async (t) => {
        const driver = await target.createDriver({
          retention: options?.retention,
        });
        t.after(() => driver.close());
        await body(driver);
      });
    });
  });
}

/** Poll `probe` until it returns a value other than `undefined`. */
export async function eventually<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  { timeoutMs = 5000, intervalMs = 10 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
