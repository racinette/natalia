import type { ConformanceTarget } from "./harness";
import { requestScenarios } from "./requests";
import { workflowScenarios } from "./workflows";

export type { ConformanceDriver, ConformanceTarget } from "./harness";

/** Declare every conformance scenario for `target` with `node:test`. */
export function runDriverConformance(target: ConformanceTarget): void {
  workflowScenarios(target);
  requestScenarios(target);
}
