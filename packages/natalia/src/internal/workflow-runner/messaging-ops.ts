import type {
  ScheduleTick,
  TicksHandle,
  TicksOptions,
  TimeBoundary,
} from "../../types";
import { MS_PER_SECOND } from "../clock";
import {
  getNextCronTick,
  parseCronExpression,
  validateTimezone,
} from "../cron";
import {
  encodeAndDecodeSchema,
  encodeSchema,
  isZodSchema,
} from "../zod-schema";
import type { DurableTimerExecutor } from "./io-ops";
import type { ScopeContextEnv } from "./runtime-state";
import { TicksCancelledError } from "./signals";

// =============================================================================
// `ctx.queues`, `ctx.topics`, `ctx.schedules` & `ctx.ticks` ACCESSORS
// =============================================================================

export function buildQueuesAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): Record<string, unknown> {
  const { runtime, scopePrefix } = scopeEnv;
  const { wfDef } = runtime.params;

  const queuesAccessors: Record<string, unknown> = {};
  if (wfDef.queues) {
    for (const [qSlot, qDef] of Object.entries(wfDef.queues)) {
      queuesAccessors[qSlot] = {
        enqueue(
          message: unknown,
          enqueueOpts?: {
            readonly priority?: number;
            readonly delay?: TimeBoundary;
            readonly ttl?: TimeBoundary | null;
          },
        ): void {
          const encodedMessage = isZodSchema(qDef.message)
            ? encodeSchema(qDef.message, message, `${qDef.name}.message`)
            : message;
          const priority = enqueueOpts?.priority ?? 0;
          const rawDelay =
            enqueueOpts?.delay !== undefined
              ? enqueueOpts.delay
              : qDef.defaultDelay;
          const delaySeconds =
            typeof rawDelay === "number" ? Math.max(0, rawDelay) : null;
          const eligibleAt = rawDelay instanceof Date ? rawDelay : null;

          const rawTtl =
            enqueueOpts &&
            "ttl" in enqueueOpts &&
            enqueueOpts.ttl !== undefined
              ? enqueueOpts.ttl
              : qDef.defaultTtl;

          let ttlSeconds: number | null = null;
          let expiresAt: Date | null = null;
          if (typeof rawTtl === "number") {
            ttlSeconds = Math.max(0, rawTtl);
          } else if (rawTtl instanceof Date) {
            expiresAt = rawTtl;
          }

          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "queue_enqueue",
            queueName: qDef.name,
            payload: encodedMessage,
            priority,
            delaySeconds,
            eligibleAt,
            ttlSeconds,
            expiresAt,
          });
        },
      };
    }
  }
  return queuesAccessors;
}

export function buildTopicsAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): Record<string, unknown> {
  const { runtime, scopePrefix } = scopeEnv;
  const { wfDef } = runtime.params;

  const topicsAccessors: Record<string, unknown> = {};
  if (wfDef.topics) {
    for (const [tSlot, tDef] of Object.entries(wfDef.topics)) {
      topicsAccessors[tSlot] = {
        publish(
          record: unknown,
          publishOpts?: { readonly metadata?: unknown },
        ): void {
          const encodedRecord = isZodSchema(tDef.record)
            ? encodeSchema(tDef.record, record, `${tDef.name}.record`)
            : record;
          const rawMeta = publishOpts ? publishOpts.metadata : undefined;
          const encodedMeta =
            tDef.metadata && isZodSchema(tDef.metadata)
              ? encodeSchema(tDef.metadata, rawMeta, `${tDef.name}.metadata`)
              : rawMeta;
          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "topic_publish",
            topicName: tDef.name,
            record: encodedRecord,
            metadata: encodedMeta,
          });
        },
      };
    }
  }
  return topicsAccessors;
}

export function buildSchedulesAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): Record<string, unknown> {
  const { runtime, scopePrefix } = scopeEnv;
  const { wfDef } = runtime.params;

  const schedulesAccessors: Record<string, unknown> = {};
  if (wfDef.schedules) {
    for (const [sSlot, sDef] of Object.entries(wfDef.schedules)) {
      const makeInBodyScheduleHandle = (idempotencyKey: string) => ({
        idempotencyKey,
        pause(): void {
          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "schedule_pause",
            scheduleName: sDef.name,
            idempotencyKey,
          });
        },
        resume(): void {
          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "schedule_resume",
            scheduleName: sDef.name,
            idempotencyKey,
          });
        },
        delete(): void {
          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "schedule_delete",
            scheduleName: sDef.name,
            idempotencyKey,
          });
        },
      });

      schedulesAccessors[sSlot] = {
        get(identity: unknown) {
          const decodedId = sDef.identity?.schema
            ? encodeAndDecodeSchema(
                sDef.identity.schema,
                identity,
                `${sDef.name}.identity`,
              ).decoded
            : identity;
          if (!sDef.identity?.deriveIdempotencyKey) {
            throw new Error(
              `Schedule "${sDef.name}" is missing identity.deriveIdempotencyKey`,
            );
          }
          return makeInBodyScheduleHandle(
            sDef.identity.deriveIdempotencyKey(decodedId),
          );
        },
        create(paramsArg: unknown, createOpts: Record<string, unknown>) {
          const paramsPair = sDef.params
            ? encodeAndDecodeSchema(
                sDef.params,
                paramsArg,
                `${sDef.name}.params`,
              )
            : { encoded: paramsArg, decoded: paramsArg };
          const rawMeta = createOpts ? createOpts.metadata : undefined;
          const metaPair = sDef.metadata
            ? encodeAndDecodeSchema(
                sDef.metadata,
                rawMeta,
                `${sDef.name}.metadata`,
              )
            : { encoded: rawMeta, decoded: rawMeta };
          const candidateIdentity = sDef.identity?.deriveIdentity
            ? sDef.identity.deriveIdentity({
                params: paramsPair.decoded,
                metadata: metaPair.decoded,
              })
            : createOpts?.identity;
          const decodedId = sDef.identity?.schema
            ? encodeAndDecodeSchema(
                sDef.identity.schema,
                candidateIdentity,
                `${sDef.name}.identity`,
              ).decoded
            : candidateIdentity;
          if (!sDef.identity?.deriveIdempotencyKey) {
            throw new Error(
              `Schedule "${sDef.name}" is missing identity.deriveIdempotencyKey`,
            );
          }
          const idempotencyKey = sDef.identity.deriveIdempotencyKey(decodedId);
          const exprSource = sDef.expression;
          const expression =
            typeof exprSource === "function"
              ? exprSource({
                  params: paramsPair.decoded,
                  metadata: metaPair.decoded,
                })
              : (exprSource ?? "* * * * *");
          const tzSource = sDef.timezone;
          const timezone =
            typeof tzSource === "function"
              ? tzSource({
                  params: paramsPair.decoded,
                  metadata: metaPair.decoded,
                })
              : (tzSource ?? "UTC");

          const parsed = parseCronExpression(expression);
          validateTimezone(timezone);
          const nextTickAt = getNextCronTick(
            parsed,
            timezone,
            new Date(runtime.currentTimestampMs),
          );

          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "schedule_create",
            scheduleName: sDef.name,
            idempotencyKey,
            params: paramsPair.encoded,
            metadata: metaPair.encoded,
            expression,
            timezone,
            nextTickAt,
          });

          return makeInBodyScheduleHandle(idempotencyKey);
        },
      };
    }
  }
  return schedulesAccessors;
}

export function createTicksFactory<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
  executeDurableTimer: DurableTimerExecutor,
): (expression: string, options?: TicksOptions) => TicksHandle {
  const { runtime } = scopeEnv;

  return (expression: string, options?: TicksOptions): TicksHandle => {
    const parsed = parseCronExpression(expression);
    const timezone = options?.timezone ?? "UTC";
    validateTimezone(timezone);

    let cursorMs =
      options?.resumeAt !== undefined
        ? options.resumeAt instanceof Date
          ? options.resumeAt.getTime()
          : options.resumeAt
        : runtime.currentTimestampMs;
    let tickIndex = 0;
    let cancelled = false;
    const ticksAbort = new AbortController();

    const sleepNext = async (): Promise<ScheduleTick> => {
      if (cancelled) {
        throw new TicksCancelledError();
      }
      const scheduledAt = getNextCronTick(
        parsed,
        timezone,
        new Date(cursorMs),
      );
      const nextScheduledAt = getNextCronTick(parsed, timezone, scheduledAt);
      const secondsUntilNext =
        (nextScheduledAt.getTime() - scheduledAt.getTime()) / MS_PER_SECOND;
      const currentIndex = tickIndex++;
      cursorMs = scheduledAt.getTime();

      await executeDurableTimer(
        () => scheduledAt.getTime(),
        ticksAbort.signal,
      );

      return {
        scheduledAt,
        nextScheduledAt,
        secondsUntilNext,
        index: currentIndex,
      };
    };

    const cancelFn = (): void => {
      if (cancelled) return;
      cancelled = true;
      ticksAbort.abort();
    };

    const handle: TicksHandle = {
      sleep: () => sleepNext() as unknown as ReturnType<TicksHandle["sleep"]>,
      cancel: cancelFn,
      [Symbol.asyncIterator](): AsyncIterableIterator<ScheduleTick> {
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          async next(): Promise<IteratorResult<ScheduleTick>> {
            if (cancelled) {
              return { done: true, value: undefined };
            }
            try {
              const tick = await sleepNext();
              if (cancelled) {
                return { done: true, value: undefined };
              }
              return { done: false, value: tick };
            } catch (err) {
              if (err instanceof TicksCancelledError) {
                return { done: true, value: undefined };
              }
              throw err;
            }
          },
          async return(): Promise<IteratorResult<ScheduleTick>> {
            cancelFn();
            return { done: true, value: undefined };
          },
        };
      },
    };

    return handle;
  };
}
