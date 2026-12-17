import type { ScheduleTick, TimeBoundary } from "../types";
import { SYSTEM_CLOCK, type RuntimeClock } from "./clock";
import { getNextCronTick } from "./cron";
import {
  createEventMailbox,
  DEFAULT_FALLBACK_INTERVAL_MS,
  earliestDate,
} from "./event-loop";
import { validateStandardSchema } from "./standard-schema";
import type {
  RegisteredScheduleMeta,
  RegisteredWorkflowMeta,
  StorageBackend,
  StorageSchemaCatalog,
  WorkflowStartRecordInput,
} from "./storage-backend";
import type { WorkerSession } from "./worker-session";

function resolveTimeBoundaryFromAnchor(
  boundary: TimeBoundary | undefined,
  anchorMs: number,
): Date | null {
  if (boundary === undefined) return null;
  if (boundary instanceof Date) return boundary;
  return new Date(anchorMs + Math.max(0, boundary) * 1000);
}

async function buildTargetWorkflowStartInput(
  clock: RuntimeClock,
  wfMeta: RegisteredWorkflowMeta,
  startPayload: Record<string, unknown>,
): Promise<WorkflowStartRecordInput> {
  const decodedArgs = wfMeta.argsSchema
    ? await validateStandardSchema(
        wfMeta.argsSchema,
        startPayload.args,
        `${wfMeta.name}.args`,
      )
    : startPayload.args;

  const decodedMetadata = wfMeta.metadataSchema
    ? await validateStandardSchema(
        wfMeta.metadataSchema,
        startPayload.metadata,
        `${wfMeta.name}.metadata`,
      )
    : startPayload.metadata;

  const candidateIdentity = wfMeta.deriveIdentity
    ? wfMeta.deriveIdentity({
        args: decodedArgs,
        metadata: decodedMetadata,
      })
    : startPayload.identity;

  const decodedIdentity = wfMeta.identitySchema
    ? await validateStandardSchema(
        wfMeta.identitySchema,
        candidateIdentity,
        `${wfMeta.name}.identity`,
      )
    : candidateIdentity;

  if (!wfMeta.deriveIdempotencyKey) {
    throw new Error(
      `Scheduled target workflow "${wfMeta.name}" is missing identity.deriveIdempotencyKey`,
    );
  }
  const idempotencyKey = wfMeta.deriveIdempotencyKey(decodedIdentity);

  const nowMs = clock.now();
  const scheduledAt = resolveTimeBoundaryFromAnchor(
    startPayload.delay as TimeBoundary | undefined,
    nowMs,
  );
  const eligibilityAnchor = scheduledAt ? scheduledAt.getTime() : nowMs;
  const deadlineAt = resolveTimeBoundaryFromAnchor(
    startPayload.deadline as TimeBoundary | undefined,
    eligibilityAnchor,
  );
  const seed =
    typeof startPayload.seed === "string" ? startPayload.seed : null;

  return {
    definitionName: wfMeta.name,
    idempotencyKey,
    args: decodedArgs,
    metadata: decodedMetadata,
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
  readonly fallbackIntervalMs?: number;
  readonly logger?: {
    readonly error: (message: string, meta?: Record<string, unknown>) => void;
  };
}): RunningScheduleDispatcher {
  const { backend, schemaCatalog, session, logger } = params;
  const clock = backend.clock ?? SYSTEM_CLOCK;
  const fallbackMs = params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS;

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

  const mailbox = createEventMailbox<"wake">();

  const runLoop = async (): Promise<void> => {
    const unlisteners: (() => Promise<void>)[] = [];

    try {
      for (const schedMeta of runnableSchedules) {
        if (mailbox.closed) return;
        const unlisten = await backend
          .subscribeScheduleNotify(schedMeta.name, () => mailbox.push("wake"))
          .catch(() => null);
        if (unlisten) unlisteners.push(unlisten);
      }

      while (!mailbox.closed) {
        mailbox.drainNow();

        let nextDue: Date | null = null;
        let catchupRemaining = false;

        try {
          const executorId = (await session.acquire()).workerId;
          let anyTickCompleted = false;
          const claimLimit = 10;

          // Read before claiming so ticks coming due during the claim are not missed.
          const dues = await Promise.all(
            runnableSchedules.map((schedMeta) =>
              backend.nextDueAt({ kind: "schedule", name: schedMeta.name }),
            ),
          );

          for (const schedMeta of runnableSchedules) {
            if (mailbox.closed) break;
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

            if (mailbox.closed) {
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
                if (mailbox.closed) {
                  await backend
                    .releaseScheduleLease(schedMeta.name, task.id, executorId)
                    .catch(() => undefined);
                  return;
                }

                try {
                  const decodedParams = schedMeta.paramsSchema
                    ? await validateStandardSchema(
                        schedMeta.paramsSchema,
                        task.params,
                        `${schedMeta.name}.params`,
                      )
                    : task.params;

                  const decodedMetadata = schedMeta.metadataSchema
                    ? await validateStandardSchema(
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
                    1000;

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

                  const targetWorkflowStart = await buildTargetWorkflowStartInput(
                    clock,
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

          if (mailbox.closed) break;
          if (catchupRemaining) continue;

          // Completing a tick wrote the schedule's next one: read again for it.
          if (anyTickCompleted) {
            const nextTicks = await Promise.all(
              runnableSchedules.map((schedMeta) =>
                backend.nextDueAt({ kind: "schedule", name: schedMeta.name }),
              ),
            );
            nextDue = earliestDate([...dues, ...nextTicks]);
          } else {
            nextDue = earliestDate(dues);
          }
        } catch (err) {
          if (!mailbox.closed) {
            logger?.error("Schedule dispatcher pump failed", { error: err });
          }
        }

        if (mailbox.closed) break;

        const wait = await mailbox.wait({
          until: nextDue,
          fallbackMs,
          clock,
        });
        if (wait.kind === "closed") break;
      }
    } finally {
      for (const unlisten of unlisteners) {
        await unlisten().catch(() => undefined);
      }
    }
  };

  const loopPromise = runLoop();

  return {
    triggerPump: () => mailbox.push("wake"),
    stop: () => {
      mailbox.close();
      return loopPromise;
    },
  };
}
