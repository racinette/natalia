import type { ScheduleTick, TimeBoundary } from "../types";
import { SYSTEM_CLOCK, type RuntimeClock } from "./clock";
import { getNextCronTick } from "./cron";
import {
  DEFAULT_FALLBACK_INTERVAL_MS,
  earliestDate,
  startDueTimer,
} from "./due-timer";
import { validateStandardSchema } from "./standard-schema";
import type { WorkerSession } from "./worker-session";
import type {
  RegisteredScheduleMeta,
  RegisteredWorkflowMeta,
  StorageBackend,
  StorageSchemaCatalog,
  WorkflowStartRecordInput,
} from "./storage-backend";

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

  const runnableSchedules: RegisteredScheduleMeta[] = [];
  for (const s of schemaCatalog.schedulesByName.values()) {
    if (typeof s.start === "function") {
      runnableSchedules.push(s);
    }
  }

  let stopped = false;
  let pumpBusy = false;
  let pumpQueued = false;
  let activePumpPromise: Promise<void> = Promise.resolve();

  const pumpLoop = async (): Promise<void> => {
    if (stopped || runnableSchedules.length === 0) return;

    const executorId = (await session.acquire()).workerId;
    let anyCatchupRemaining = false;
    let anyTickCompleted = false;
    const claimLimit = 10;
    // Ticks become due by time alone: wake when the next one does. Read
    // before claiming, so a tick coming due during the claim is not missed.
    const dues = await Promise.all(
      runnableSchedules.map((schedMeta) =>
        backend.nextDueAt({ kind: "schedule", name: schedMeta.name }),
      ),
    );

    for (const schedMeta of runnableSchedules) {
      if (stopped) return;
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
        anyCatchupRemaining = true;
      }

      if (stopped) {
        await Promise.all(
          claimed.map((task) =>
            backend
              .releaseScheduleLease(schedMeta.name, task.id, executorId)
              .catch(() => undefined),
          ),
        );
        return;
      }

      await Promise.all(
        claimed.map(async (task) => {
          if (stopped) {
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
              (nextScheduledAt.getTime() - task.scheduledAt.getTime()) / 1000;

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
              anyCatchupRemaining = true;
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

    if (anyCatchupRemaining && !stopped) {
      pumpQueued = true;
    }

    if (stopped) return;
    // Completing a tick wrote the schedule's next one: read again for it.
    if (anyTickCompleted) {
      const nextTicks = await Promise.all(
        runnableSchedules.map((schedMeta) =>
          backend.nextDueAt({ kind: "schedule", name: schedMeta.name }),
        ),
      );
      dueTimer?.arm(earliestDate([...dues, ...nextTicks]));
    } else {
      dueTimer?.arm(earliestDate(dues));
    }
  };

  const triggerPump = () => {
    if (stopped || runnableSchedules.length === 0) return;
    if (pumpBusy) {
      pumpQueued = true;
      return;
    }
    pumpBusy = true;
    activePumpPromise = pumpLoop()
      .catch((err) => {
        if (!stopped) {
          logger?.error("Schedule dispatcher pump failed", { error: err });
        }
      })
      .finally(() => {
        pumpBusy = false;
        if (pumpQueued && !stopped) {
          pumpQueued = false;
          triggerPump();
        }
      });
  };

  const unlisteners: (() => Promise<void>)[] = [];
  const initPromise = (async () => {
    if (stopped || runnableSchedules.length === 0) return;
    for (const schedMeta of runnableSchedules) {
      if (stopped) return;
      try {
        unlisteners.push(
          await backend.subscribeScheduleNotify(schedMeta.name, () => {
            triggerPump();
          }),
        );
      } catch {
        // Fallback polling remains active.
      }
    }
  })();

  const dueTimer =
    runnableSchedules.length > 0
      ? startDueTimer({
          clock,
          fallbackIntervalMs: params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS,
          onWake: () => triggerPump(),
        })
      : null;

  triggerPump();

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    dueTimer?.stop();

    stopPromise = (async () => {
      await initPromise;
      for (const u of unlisteners.splice(0, unlisteners.length)) {
        await u().catch(() => undefined);
      }
      await activePumpPromise.catch(() => undefined);
    })();
    return stopPromise;
  };

  return {
    triggerPump,
    stop,
  };
}
