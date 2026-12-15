/**
 * Natalia — Durable Workflow Engine
 *
 * A type-safe durable execution engine. Storage drivers ship separately
 * (`natalia-postgres`); `natalia/testing` includes an in-memory driver.
 *
 * See `docs/README.md` for primitive guides.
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
export { createWorkflowClient, ensureClientSchema } from "./client";

// Public API - Storage drivers & backend protocol
export {
  STORAGE_BACKEND_SYMBOL,
  type BackendQuerySpec,
  type BackendSortSpec,
  type BackendStorageDriver,
  type StorageBackend,
  type StorageSchemaCatalog,
} from "./internal/storage-backend";
export { buildStorageSchemaCatalog } from "./internal/schema-catalog";

// Public API - Errors
export {
  EngineShutdownError,
  SchemaNotProvisionedError,
  SessionClosedError,
} from "./internal/errors";
export { ScopeNameCollisionError } from "./internal/scope-runtime-registry";
export { SchemaValidationError } from "./internal/standard-schema";
export { UnstorableValueError } from "./internal/storable";
