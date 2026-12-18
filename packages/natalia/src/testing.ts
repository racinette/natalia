/**
 * `natalia/testing` — unit-test workflows without a database.
 *
 * See `docs/testing.md`.
 */
export {
  createTestHarness,
  type CallSpy,
  type ChildWorkflowMock,
  type ChildWorkflowMockContext,
  type RequestMock,
  type RequestMockContext,
  type RequestMockFn,
  type StartOptions,
  type StepCompensationMockContext,
  type StepMock,
  type StepMockContext,
  type StepMockFn,
  type TestClockOptions,
  type TestHarness,
  type TestHarnessOptions,
  type TestHistorySnapshot,
  type TestRun,
  type TestRunClock,
  type TestRunSpies,
} from "./testing/harness";
export {
  createCompensationTestHarness,
  type CompensationTestHarness,
  type CompensationTestHarnessOptions,
  type CompensationTestInfo,
  type CompensationTestInput,
  type CompensationTestOutcome,
} from "./testing/compensation-harness";
export {
  evaluateSchedule,
  type EvaluateScheduleOptions,
  type EvaluatedScheduleTick,
} from "./testing/schedule";
export {
  createMemoryDriver,
  type MemoryDriverConfig,
  type MemoryGcConfig,
  type MemoryRetentionConfig,
  type MemoryRetentionPolicy,
  type MemoryRetentionValue,
  type MemoryStorageDriver,
  type MemoryTopicCursor,
  type MemoryTransaction,
} from "./drivers/memory";
export { VirtualClock, type RuntimeClock } from "./internal/clock";
export {
  AutoClockLimitError,
  UnmockedDependencyError,
  WorkflowHaltedInTestError,
  WorkflowIdleTimeoutError,
  type UnmockedDependencyKind,
} from "./internal/errors";
