// =============================================================================
// INTERNAL RUNTIME ERROR CLASSES
// =============================================================================

/**
 * Thrown when trying to operate on a shutdown engine.
 */
export class EngineShutdownError extends Error {
  constructor() {
    super("WorkflowEngine is shutdown");
    this.name = "EngineShutdownError";
  }
}

/**
 * Thrown when a handle bound to an explicit `client.session(...)` or
 * `client.adoptSession(...)` scope is invoked after that session has closed.
 */
export class SessionClosedError extends Error {
  constructor() {
    super("Operator session is already closed");
    this.name = "SessionClosedError";
  }
}

/**
 * A storage operation needed a table that does not exist: the schema for
 * these definitions was never provisioned. Storage is provisioned explicitly,
 * by `engine.start()` or by `ensureClientSchema(...)` for a process that only
 * uses a client.
 */
export class SchemaNotProvisionedError extends Error {
  constructor(detail: string) {
    super(
      `Storage is not provisioned (${detail}). Call engine.start(), or ensureClientSchema(...) for a client-only process, before using it.`,
    );
    this.name = "SchemaNotProvisionedError";
  }
}

export type UnmockedDependencyKind =
  | "step"
  | "step_compensation"
  | "request"
  | "request_compensation"
  | "child_workflow";

/**
 * Thrown by `natalia/testing` harnesses when the code under test invokes a
 * step, step compensation, request, request compensation, or child workflow
 * that was not mocked.
 */
export class UnmockedDependencyError extends Error {
  readonly kind: UnmockedDependencyKind;
  readonly slot: string;
  readonly definitionName: string;

  constructor(
    kind: UnmockedDependencyKind,
    slot: string,
    definitionName: string,
  ) {
    super(
      `Unmocked ${kind} "${slot}" (definition "${definitionName}") was invoked during a test`,
    );
    this.name = "UnmockedDependencyError";
    this.kind = kind;
    this.slot = slot;
    this.definitionName = definitionName;
  }
}

/** Thrown when an auto-advancing test clock exceeds `maxAutoAdvances`. */
export class AutoClockLimitError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(
      `Auto-advancing virtual clock exceeded maxAutoAdvances (${limit}). Check for an unbounded sleep/ticks loop or switch to manual clock mode.`,
    );
    this.name = "AutoClockLimitError";
    this.limit = limit;
  }
}

/**
 * Thrown when a run on an auto-advancing clock is waiting on a channel or a
 * manually resolved request and no timer is left to advance to.
 */
export class WorkflowIdleTimeoutError extends Error {
  constructor(workflowName: string) {
    super(
      `Workflow "${workflowName}" is waiting on a channel or manual request with no pending timers. Use harness.start() to drive it interactively, or provide a mock.`,
    );
    this.name = "WorkflowIdleTimeoutError";
  }
}

/** Thrown by a test run when the workflow (or one of its blocks) halts on an unhandled error. */
export class WorkflowHaltedInTestError extends Error {
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;

  constructor(
    what: string,
    errorType: string | null,
    errorMessage: string | null,
    errorStacktrace: string | null,
  ) {
    super(
      `${what} halted: ${errorType ?? "Error"}: ${errorMessage ?? "(no message)"}`,
    );
    this.name = "WorkflowHaltedInTestError";
    this.errorType = errorType;
    this.errorMessage = errorMessage;
    this.errorStacktrace = errorStacktrace;
  }
}
