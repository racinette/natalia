/**
 * Natalia — Durable Workflow Engine
 *
 * A type-safe, PostgreSQL-backed durable execution engine.
 *
 * See `docs/README.md` for primitive guides and `docs/implementation-details/`
 * for PostgreSQL storage and architectural decisions.
 */

// Public API - Types
export * from "./types";

// Public API - Definition helpers
export {
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineStepInterface,
  defineTopic,
  defineWorkflow,
  defineWorkflowHeader,
  defineWorkflowInterface,
} from "./workflow";

// Public API - Engine
export { WorkflowEngine, type WorkflowEngineConfig } from "./engine";

// Public API - Client
export { createWorkflowClient } from "./client";

// Public API - Engine errors
export { EngineShutdownError, SessionClosedError } from "./internal/errors";
