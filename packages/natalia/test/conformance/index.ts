import { childWorkflowScenarios } from "./child-workflows";
import type { ConformanceTarget } from "./harness";
import { workflowScenarios } from "./workflows";

export type { ConformanceDriver, ConformanceTarget } from "./harness";

/** Declare every conformance scenario for `target` with `node:test`. */
export function runDriverConformance(target: ConformanceTarget): void {
  workflowScenarios(target);
  childWorkflowScenarios(target);
}
