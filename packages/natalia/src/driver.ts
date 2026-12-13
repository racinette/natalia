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
export {
  LEASE_EXPIRED_FAILURE,
  WORKER_LOST_FAILURE,
} from "./internal/abandoned-attempts";
export { buildStorageSchemaCatalog } from "./internal/schema-catalog";
export {
  getNextCronTick,
  parseCronExpression,
  validateTimezone,
} from "./internal/cron";
export {
  SYSTEM_CLOCK,
  VirtualClock,
  resolveLeaseSeconds,
  type ClockTimerHandle,
  type RuntimeClock,
} from "./internal/clock";
export * from "./internal/predicate-eval";
export { SchemaNotProvisionedError, SessionClosedError } from "./internal/errors";
