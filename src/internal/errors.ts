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
