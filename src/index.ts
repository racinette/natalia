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
export { createWorkflowClient, ensureClientSchema } from "./client";

// Public API - Storage drivers & backend protocol
export {
  createPostgresDriver,
  type PostgresDriverConfig,
  type PostgresStorageDriver,
} from "./drivers/postgres";
export {
  createPgliteDriver,
  type PgliteDatabaseLike,
  type PgliteDriverConfig,
  type PgliteQueryResultLike,
  type PgliteStorageDriver,
  type PgliteTransactionLike,
} from "./drivers/pglite";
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
export { EngineShutdownError, SessionClosedError } from "./internal/errors";
export { ScopeNameCollisionError } from "./internal/scope-runtime-registry";
export { SchemaValidationError } from "./internal/standard-schema";
