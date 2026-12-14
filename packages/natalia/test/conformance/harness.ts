import { describe, it } from "node:test";
import type { StorageDriver } from "../../src";
import type { RuntimeClock } from "../../src/internal/clock";

/** A driver under test; `close` releases whatever storage it opened. */
export type ConformanceDriver = StorageDriver<unknown> & {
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
  createDriver(options?: { readonly clock?: RuntimeClock }): Promise<ConformanceDriver>;
}

/**
 * The fallback wake pushed past the end of any scenario: every scenario must
 * finish on notifications and due timers alone, so one that waits on polling
 * times out instead of passing slowly.
 */
export const NO_POLLING = { fallbackIntervalMs: 60_000 } as const;

export interface ScenarioOptions {
  /**
   * Targets on which the scenario is known to fail, by target name, with the
   * reason. The scenario still runs there and is reported as a TODO, so a
   * fix shows up as an unexpected pass.
   */
  readonly knownFailures?: Readonly<Record<string, string>>;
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
      it(title, { todo }, async () => {
        const driver = await target.createDriver();
        try {
          await body(driver);
        } finally {
          await driver.close();
        }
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
