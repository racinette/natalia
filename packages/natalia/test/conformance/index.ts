import type { ConformanceTarget } from "./harness";
import { queueScenarios } from "./queues";
import { scheduleScenarios } from "./schedules";
import { topicScenarios } from "./topics";
import { workflowScenarios } from "./workflows";

export type { ConformanceDriver, ConformanceTarget } from "./harness";

/** Declare every conformance scenario for `target` with `node:test`. */
export function runDriverConformance(target: ConformanceTarget): void {
  workflowScenarios(target);
  queueScenarios(target);
  topicScenarios(target);
  scheduleScenarios(target);
}
