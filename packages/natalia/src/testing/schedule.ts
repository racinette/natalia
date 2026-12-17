import { MS_PER_SECOND } from "../internal/clock";
import { getNextCronTick } from "../internal/cron";
import { encodeAndDecodeSchema } from "../internal/zod-schema";
import type { ZodSchema } from "../types";
import type { InferOut } from "./shared";

interface LooseSchedule {
  readonly name: string;
  readonly params?: ZodSchema;
  readonly metadata?: ZodSchema;
  readonly expression: string | ((input: { params: unknown; metadata: unknown }) => string);
  readonly timezone?: string | ((input: { params: unknown; metadata: unknown }) => string);
  readonly start: (input: {
    tick: EvaluatedScheduleTick["tick"];
    params: unknown;
    metadata: unknown;
  }) => unknown;
  readonly workflow: {
    readonly name: string;
    readonly args?: ZodSchema;
    readonly metadata?: ZodSchema;
    readonly identity?: {
      readonly schema?: ZodSchema;
      readonly deriveIdentity?: (input: { args: unknown; metadata: unknown }) => unknown;
      readonly deriveIdempotencyKey?: (identity: unknown) => string;
    };
  };
}

export interface EvaluateScheduleOptions<S> {
  readonly params: S extends { readonly params: infer P } ? InferOut<P> : unknown;
  readonly metadata?: S extends { readonly metadata: infer M } ? InferOut<M> : unknown;
  /** Ticks are computed strictly after this instant. */
  readonly from: Date;
  /** How many consecutive ticks to evaluate. Default: 1. */
  readonly count?: number;
}

export interface EvaluatedScheduleTick<S = unknown> {
  readonly tick: {
    readonly scheduledAt: Date;
    readonly nextScheduledAt: Date;
    readonly secondsUntilNext: number;
    readonly index: number;
  };
  /** What the schedule's `start` returned for this tick. */
  readonly start: S extends { readonly start: (...args: never[]) => infer R } ? R : unknown;
  /** Idempotency key of the workflow instance this tick starts. */
  readonly targetIdempotencyKey: string;
}

/**
 * Evaluate a schedule definition without an engine: compute its next ticks
 * after `from` and the workflow start each tick produces.
 */
export async function evaluateSchedule<S extends { readonly name: string }>(
  schedule: S,
  options: EvaluateScheduleOptions<S>,
): Promise<EvaluatedScheduleTick<S>[]> {
  const def = schedule as unknown as LooseSchedule;
  const params = def.params
    ? encodeAndDecodeSchema(def.params, options.params, `${def.name}.params`).decoded
    : options.params;
  const metadata = def.metadata
    ? encodeAndDecodeSchema(def.metadata, options.metadata, `${def.name}.metadata`).decoded
    : options.metadata;

  const expression =
    typeof def.expression === "function"
      ? def.expression({ params, metadata })
      : def.expression;
  const timezone =
    (typeof def.timezone === "function"
      ? def.timezone({ params, metadata })
      : def.timezone) ?? "UTC";

  const target = def.workflow;
  const out: EvaluatedScheduleTick<S>[] = [];
  let scheduledAt = getNextCronTick(expression, timezone, options.from);
  for (let index = 0; index < (options.count ?? 1); index++) {
    const nextScheduledAt = getNextCronTick(expression, timezone, scheduledAt);
    const tick = {
      scheduledAt,
      nextScheduledAt,
      secondsUntilNext: (nextScheduledAt.getTime() - scheduledAt.getTime()) / MS_PER_SECOND,
      index,
    };
    const start = def.start({ tick, params, metadata }) as {
      readonly args?: unknown;
      readonly metadata?: unknown;
      readonly identity?: unknown;
    };

    const args = target.args
      ? encodeAndDecodeSchema(target.args, start.args, `${target.name}.args`).decoded
      : start.args;
    const targetMetadata = target.metadata
      ? encodeAndDecodeSchema(target.metadata, start.metadata, `${target.name}.metadata`).decoded
      : start.metadata;
    const candidate = target.identity?.deriveIdentity
      ? target.identity.deriveIdentity({ args, metadata: targetMetadata })
      : start.identity;
    const identity = target.identity?.schema
      ? encodeAndDecodeSchema(target.identity.schema, candidate, `${target.name}.identity`).decoded
      : candidate;
    if (!target.identity?.deriveIdempotencyKey) {
      throw new Error(
        `Scheduled target workflow "${target.name}" is missing identity.deriveIdempotencyKey`,
      );
    }

    out.push({
      tick,
      start: start as EvaluatedScheduleTick<S>["start"],
      targetIdempotencyKey: target.identity.deriveIdempotencyKey(identity),
    });
    scheduledAt = nextScheduledAt;
  }
  return out;
}
