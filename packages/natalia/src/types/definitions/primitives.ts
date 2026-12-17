import type { JsonSchemaConstraint } from "../json-input";

// =============================================================================
// SCHEMA DEFINITIONS
// =============================================================================

/**
 * Channel definitions map - keys are channel names, values are Zod v4 schemas
 * whose wire input is JSON-serializable.
 * Channels are for async message passing between workflows.
 */
export type ChannelDefinitions = Record<string, JsonSchemaConstraint>;

/**
 * Stream definitions map - keys are stream names, values are Zod v4 schemas
 * whose wire input is JSON-serializable.
 * Streams are append-only per-instance logs; external readers consume by offset.
 */
export type StreamDefinitions = Record<string, JsonSchemaConstraint>;

/**
 * Attribute definitions map - keys are attribute names, values are Zod v4
 * schemas whose wire input is JSON-serializable. Attributes model an observable
 * single current value on a workflow instance — externally readable,
 * workflow-writable.
 */
export type AttributeDefinitions = Record<string, JsonSchemaConstraint>;

/**
 * Event definitions - keys are event names, values are `true`.
 * Events are value-less write-once flags for coordination.
 */
export type EventDefinitions = Record<string, true>;

/**
 * Patch definitions — keys are patch names, values control unrecorded checks.
 *
 * - `true`: Unrecorded checks take the new code path.
 * - `false`: Rollback / kill-switch — unrecorded checks take the legacy code path,
 *   while replaying workflows with a recorded marker continue reading their recorded value.
 */
export type PatchDefinitions = Record<string, boolean>;

/**
 * Synchronous boolean getter on `ctx.patches.<name>`.
 *
 * Buffered operation (first-read-wins per patch name per instance; non-enumerable
 * getters):
 * - Replay with recorded marker → returns recorded boolean.
 * - Replay without recorded marker → returns `false` (legacy path).
 * - Live first read → returns current definition boolean and buffers marker write.
 *
 * ```typescript
 * if (ctx.patches.antifraud) {
 *   const result = await ctx.steps.fraudCheck(flightId);
 * } else {
 *   // legacy path
 * }
 * ```
 */
export type PatchAccessor = boolean;
