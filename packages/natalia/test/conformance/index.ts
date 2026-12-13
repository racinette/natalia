import type { ConformanceTarget } from "./harness";
import { primitiveScenarios } from "./primitives";
import { scopeScenarios } from "./scopes";
import { workflowScenarios } from "./workflows";

export type { ConformanceDriver, ConformanceTarget } from "./harness";

/** Declare every conformance scenario for `target` with `node:test`. */
export function runDriverConformance(target: ConformanceTarget): void {
  workflowScenarios(target);
  primitiveScenarios(target);
  scopeScenarios(target);
}
