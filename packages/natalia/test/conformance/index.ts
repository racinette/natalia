import { childWorkflowScenarios } from "./child-workflows";
import { compensationScenarios } from "./compensation";
import { crashRecoveryScenarios } from "./crash-recovery";
import { findingWorkScenarios } from "./finding-work";
import { virtualTimeScenarios } from "./virtual-time";
import type { ConformanceTarget } from "./harness";
import { workerLivenessScenarios } from "./worker-liveness";
import { searchScenarios } from "./search";
import { sessionScenarios } from "./sessions";
import { requestScenarios } from "./requests";
import { queueScenarios } from "./queues";
import { scheduleScenarios } from "./schedules";
import { topicScenarios } from "./topics";
import { primitiveScenarios } from "./primitives";
import { scopeScenarios } from "./scopes";
import { workflowScenarios } from "./workflows";

export type { ConformanceDriver, ConformanceTarget } from "./harness";

/** Declare every conformance scenario for `target` with `node:test`. */
export function runDriverConformance(target: ConformanceTarget): void {
  workflowScenarios(target);
  searchScenarios(target);
  sessionScenarios(target);
  childWorkflowScenarios(target);
  compensationScenarios(target);
  requestScenarios(target);
  queueScenarios(target);
  topicScenarios(target);
  scheduleScenarios(target);
  primitiveScenarios(target);
  scopeScenarios(target);
  workerLivenessScenarios(target);
  crashRecoveryScenarios(target);
  virtualTimeScenarios(target);
  findingWorkScenarios(target);
}
