import { createWorkflowClient } from "../client";
import type {
  ScheduleDefinitions,
  TopicDefinitions,
  TopLevelWorkflowHeader,
  WorkflowClient,
  WorkflowClientOptions,
} from "../types";
import { MockStorageDriver, testDriver } from "./mock-storage-driver";

/** Construct a typed client for regression tests (requires explicit test driver). */
export function createTestWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
>(
  workflows: TWfs,
  driver: MockStorageDriver = testDriver,
  options?: WorkflowClientOptions<TSchedules, TTopics>,
): WorkflowClient<TWfs, MockStorageDriver, TSchedules, TTopics> {
  return createWorkflowClient(workflows, driver, options);
}
