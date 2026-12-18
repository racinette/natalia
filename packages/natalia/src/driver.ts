/**
 * `natalia/driver` — the storage protocol for driver packages.
 *
 * A storage driver implements `StorageBackend` and exposes it through
 * `BackendStorageDriver`. This entry point also carries the helpers a backend
 * shares with the engine: cron math, predicate evaluation, and
 * the runtime clock.
 */
export * from "./internal/storage-backend";
export { deriveStableInt32 } from "./internal/stable-hash";
export { splitFieldPath } from "./internal/field-path";
export { buildStorageSchemaCatalog } from "./internal/schema-catalog";
export { resolveRetentionPolicy } from "./internal/define-primitives";
export type {
  ResolvedRetentionPolicy,
  RetentionConfig,
  RetentionPolicy,
  RetentionValue,
} from "./types/definitions/policies";
export {
  getNextCronTick,
  parseCronExpression,
  validateTimezone,
} from "./internal/cron";
export {
  MS_PER_SECOND,
  SYSTEM_CLOCK,
  VirtualClock,
  type ClockTimerHandle,
  type RuntimeClock,
} from "./internal/clock";
export * from "./internal/predicate-eval";
export { SchemaNotProvisionedError, SessionClosedError } from "./internal/errors";
