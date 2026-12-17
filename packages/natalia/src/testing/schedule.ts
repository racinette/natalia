import { MS_PER_SECOND } from "../internal/clock";
import { getNextCronTick } from "../internal/cron";
import { validateStandardSchema } from "../internal/standard-schema";
import type { StandardSchemaV1 } from "../types/standard-schema";
import type { InferIn } from "./shared";

interface LooseSchedule {
  readonly name: string;
  readonly params?: StandardSchemaV1;
  readonly metadata?: StandardSchemaV1;
  readonly expression: string | ((input: { params: unknown; metadata: unknown }) => string);
  readonly timezone?: string | ((input: { params: unknown; metadata: unknown }) => string);
  readonly start: (input: {
    tick: EvaluatedScheduleTick["tick"];
    params: unknown;
    metadata: unknown;
  }) => unknown;
  readonly workflow: {
    readonly name: string;
    readonly args?: StandardSchemaV1;
    readonly metadata?: StandardSchemaV1;
    readonly identity?: {
      readonly schema?: StandardSchemaV1;
      readonly deriveIdentity?: (input: { args: unknown; metadata: unknown }) => unknown;
      readonly deriveIdempotencyKey?: (identity: unknown) => string;
    };
  };
}

export interface EvaluateScheduleOptions<S> {
  readonly params: S extends { readonly params: infer P } ? InferIn<P> : unknown;
  readonly metadata?: S extends { readonly metadata: infer M } ? InferIn<M> : unknown;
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
    ? await validateStandardSchema(def.params, options.params, `${def.name}.params`)
    : options.params;
  const metadata = def.metadata
    ? await validateStandardSchema(def.metadata, options.metadata, `${def.name}.metadata`)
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
      ? await validateStandardSchema(target.args, start.args, `${target.name}.args`)
      : start.args;
    const targetMetadata = target.metadata
      ? await validateStandardSchema(target.metadata, start.metadata, `${target.name}.metadata`)
      : start.metadata;
    const candidate = target.identity?.deriveIdentity
      ? target.identity.deriveIdentity({ args, metadata: targetMetadata })
      : start.identity;
    const identity = target.identity?.schema
      ? await validateStandardSchema(target.identity.schema, candidate, `${target.name}.identity`)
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
