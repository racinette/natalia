import type { ScheduleTick, TimeBoundary } from "../types";
import { MS_PER_SECOND } from "./clock";
import { getNextCronTick } from "./cron";
import {
  createWakeSignal,
  dueTargetMonotonicMs,
  earliestNumber,
  nextTransientErrorDelayMs,
  remainingDelayMs,
} from "./event-loop";
import { decodeSchema, encodeAndDecodeSchema } from "./zod-schema";
import {
  resolveStartTiming,
  type RegisteredScheduleMeta,
  type RegisteredWorkflowMeta,
  type StorageBackend,
  type StorageSchemaCatalog,
  type WorkflowStartRecordInput,
} from "./storage-backend";
import type { WorkerSession } from "./worker-session";

const SCHEDULE_CLAIM_LIMIT = 10;

function buildTargetWorkflowStartInput(
  wfMeta: RegisteredWorkflowMeta,
  startPayload: Record<string, unknown>,
): WorkflowStartRecordInput {
  const argsPair = wfMeta.argsSchema
    ? encodeAndDecodeSchema(
        wfMeta.argsSchema,
        startPayload.args,
        `${wfMeta.name}.args`,
      )
    : { encoded: startPayload.args, decoded: startPayload.args };

  const metaPair = wfMeta.metadataSchema
    ? encodeAndDecodeSchema(
        wfMeta.metadataSchema,
        startPayload.metadata,
        `${wfMeta.name}.metadata`,
      )
    : { encoded: startPayload.metadata, decoded: startPayload.metadata };

  const candidateIdentity = wfMeta.deriveIdentity
    ? wfMeta.deriveIdentity({
        args: argsPair.decoded,
        metadata: metaPair.decoded,
      })
    : startPayload.identity;

  const decodedIdentity = wfMeta.identitySchema
    ? encodeAndDecodeSchema(
        wfMeta.identitySchema,
        candidateIdentity,
        `${wfMeta.name}.identity`,
      ).decoded
    : candidateIdentity;

  if (!wfMeta.deriveIdempotencyKey) {
    throw new Error(
      `Scheduled target workflow "${wfMeta.name}" is missing identity.deriveIdempotencyKey`,
    );
  }
  const idempotencyKey = wfMeta.deriveIdempotencyKey(decodedIdentity);

  const { scheduledAt, deadlineAt } = resolveStartTiming(
    startPayload.delay as TimeBoundary | undefined,
    startPayload.deadline as TimeBoundary | undefined,
  );
  const seed =
    typeof startPayload.seed === "string" ? startPayload.seed : null;

  return {
    definitionName: wfMeta.name,
    idempotencyKey,
    args: argsPair.encoded,
    metadata: metaPair.encoded,
    scheduledAt,
    deadlineAt,
    seed,
  };
}

export interface RunningScheduleDispatcher {
  readonly triggerPump: () => void;
  readonly stop: () => Promise<void>;
}

/**
 * Start the background cron schedule dispatcher owned by `WorkflowEngine`.
 *
 * Claims due live schedules via `FOR UPDATE SKIP LOCKED`, derives deterministic
 * nominal-timestamp `ScheduleTick` payloads, and atomically advances each
 * schedule cursor while idempotently starting its target workflow.
 */
export function startScheduleDispatcher<TRaw>(params: {
  readonly backend: StorageBackend<TRaw>;
  readonly schemaCatalog: StorageSchemaCatalog;
  readonly session: WorkerSession;
  readonly logger?: {
    readonly error: (message: string, meta?: Record<string, unknown>) => void;
  };
}): RunningScheduleDispatcher {
  const { backend, schemaCatalog, session, logger } = params;
  const { clock } = backend;

  const runnableSchedules: RegisteredScheduleMeta[] = [];
  for (const s of schemaCatalog.schedulesByName.values()) {
    if (typeof s.start === "function") {
      runnableSchedules.push(s);
    }
  }

  if (runnableSchedules.length === 0) {
    return {
      triggerPump: () => undefined,
      stop: () => Promise.resolve(),
    };
  }

  const wake = createWakeSignal();

  const runLoop = async (): Promise<void> => {
    const unlisteners = new Map<string, () => Promise<void>>();
    let errorDelayMs = 0;

    try {
      while (!wake.closed) {
        const beforePass = wake.version;

        let nextDueTargetMs: number | null = null;
        let catchupRemaining = false;

        try {
          for (const schedMeta of runnableSchedules) {
            if (wake.closed) return;
            if (!unlisteners.has(schedMeta.name)) {
              const unlisten = await backend.subscribeScheduleNotify(
                schedMeta.name,
                () => wake.notify(),
              );
              unlisteners.set(schedMeta.name, unlisten);
            }
          }
          await clock.ready();
          const executorId = (await session.acquire()).workerId;
          let anyTickCompleted = false;
          const claimLimit = SCHEDULE_CLAIM_LIMIT;

          // Read before claiming so ticks coming due during the claim are not missed.
          const dueReadAt = clock.monotonicNow();
          const dues = await Promise.all(
            runnableSchedules.map((schedMeta) =>
              backend.nextDueAt({ kind: "schedule", name: schedMeta.name }),
            ),
          );
          const beforeClaimDueMs = dueTargetMonotonicMs(dues, dueReadAt);

          for (const schedMeta of runnableSchedules) {
            if (wake.closed) break;
            const targetWfMeta = schemaCatalog.workflowsByName.get(
              schedMeta.workflowName,
            );
            if (!targetWfMeta || !schedMeta.start) continue;

            const claimed = await backend.claimDueSchedules(
              schedMeta.name,
              executorId,
              claimLimit,
            );
            if (claimed.length === 0) continue;
            if (claimed.length >= claimLimit) {
              catchupRemaining = true;
            }

            if (wake.closed) {
              await Promise.all(
                claimed.map((task) =>
                  backend
                    .releaseScheduleLease(schedMeta.name, task.id, executorId)
                    .catch(() => undefined),
                ),
              );
              break;
            }

            await Promise.all(
              claimed.map(async (task) => {
                if (wake.closed) {
                  await backend
                    .releaseScheduleLease(schedMeta.name, task.id, executorId)
                    .catch(() => undefined);
                  return;
                }

                try {
                  const decodedParams = schedMeta.paramsSchema
                    ? decodeSchema(
                        schedMeta.paramsSchema,
                        task.params,
                        `${schedMeta.name}.params`,
                      )
                    : task.params;

                  const decodedMetadata = schedMeta.metadataSchema
                    ? decodeSchema(
                        schedMeta.metadataSchema,
                        task.metadata,
                        `${schedMeta.name}.metadata`,
                      )
                    : task.metadata;

                  const nextScheduledAt = getNextCronTick(
                    task.expression,
                    task.timezone,
                    task.scheduledAt,
                  );
                  const secondsUntilNext =
                    (nextScheduledAt.getTime() - task.scheduledAt.getTime()) /
                    MS_PER_SECOND;

                  const tick: ScheduleTick = {
                    scheduledAt: task.scheduledAt,
                    nextScheduledAt,
                    secondsUntilNext,
                    index: task.tickIndex,
                  };

                  const startPayload = schedMeta.start!({
                    tick,
                    params: decodedParams,
                    metadata: decodedMetadata,
                  });

                  const targetWorkflowStart = buildTargetWorkflowStartInput(
                    targetWfMeta,
                    startPayload,
                  );

                  await backend.completeScheduleTick({
                    scheduleName: schedMeta.name,
                    scheduleId: task.id,
                    workerId: executorId,
                    scheduledAt: task.scheduledAt,
                    nextScheduledAt,
                    targetWorkflowStart,
                  });
                  anyTickCompleted = true;

                  if (nextScheduledAt.getTime() <= clock.now()) {
                    catchupRemaining = true;
                  }
                } catch (err) {
                  logger?.error(`Schedule "${schedMeta.name}" tick failed`, {
                    scheduleId: task.id,
                    idempotencyKey: task.idempotencyKey,
                    error: err,
                  });
                  await backend
                    .releaseScheduleLease(schedMeta.name, task.id, executorId)
                    .catch(() => undefined);
                }
              }),
            );
          }

          if (wake.closed) break;
          if (catchupRemaining) continue;

          // Completing a tick wrote the schedule's next one: read again for it.
          if (anyTickCompleted) {
            const afterReadAt = clock.monotonicNow();
            const nextTicks = await Promise.all(
              runnableSchedules.map((schedMeta) =>
                backend.nextDueAt({ kind: "schedule", name: schedMeta.name }),
              ),
            );
            nextDueTargetMs = earliestNumber([
              beforeClaimDueMs,
              dueTargetMonotonicMs(nextTicks, afterReadAt),
            ]);
          } else {
            nextDueTargetMs = beforeClaimDueMs;
          }
          errorDelayMs = 0;
        } catch (err) {
          errorDelayMs = nextTransientErrorDelayMs(errorDelayMs);
          if (!wake.closed) {
            logger?.error("Schedule dispatcher pump failed", { error: err });
          }
        }

        if (wake.closed) break;

        const retryTargetMs =
          errorDelayMs > 0 ? clock.monotonicNow() + errorDelayMs : null;
        const nextTargetMs = earliestNumber([nextDueTargetMs, retryTargetMs]);
        const wait = await wake.waitSince(beforePass, {
          delayMs: remainingDelayMs(nextTargetMs, clock),
          clock,
        });
        if (wait === "closed") break;
      }
    } finally {
      for (const unlisten of unlisteners.values()) {
        await unlisten().catch(() => undefined);
      }
    }
  };

  const loopPromise = runLoop();

  return {
    triggerPump: () => wake.notify(),
    stop: () => {
      wake.close();
      return loopPromise;
    },
  };
}
