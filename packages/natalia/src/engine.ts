import type {
  ExternalWaitOptions,
  ScheduleDefinitions,
  StorageDriver,
  TopicDefinitions,
  TopLevelWorkflowDefinition,
} from "./types";
import { AbstractWorkflowClient } from "./client";
import { MS_PER_SECOND } from "./internal/clock";
import { EngineShutdownError } from "./internal/errors";
import {
  createEventMailbox,
  DEFAULT_FALLBACK_INTERVAL_MS,
  dueTargetMonotonicMs,
  remainingDelayMs,
  type EventMailbox,
} from "./internal/event-loop";
import {
  startScheduleDispatcher,
  type RunningScheduleDispatcher,
} from "./internal/schedule-worker";
import { ScopeRuntimeRegistry } from "./internal/scope-runtime-registry";
import {
  tryGetStorageBackend,
  type StorageBackend,
  type WorkflowInboxSignal,
} from "./internal/storage-backend";
import { whenLost } from "./internal/worker-session";
import { runClaimedWorkflow } from "./internal/workflow-runner";

const DEFAULT_GC_INTERVAL_SECONDS = 3_600;
const DEFAULT_GC_BATCH_SIZE = 1_000;
const DEFAULT_MAX_CONCURRENT_EXECUTIONS = 10;

// =============================================================================
// ENGINE CONFIGURATION
// =============================================================================

/**
 * Configuration for the WorkflowEngine.
 *
 * Completely backend-agnostic: database connection pooling, schema naming, and
 * dialect details live inside `driver` (for example `createPostgresDriver` or
 * `createPgliteDriver`).
 */
export interface WorkflowEngineConfig<
  TWfs extends Record<string, TopLevelWorkflowDefinition> = Record<
    string,
    never
  >,
  TDriver extends StorageDriver<unknown> = StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> {
  /** Concrete storage driver (`createPostgresDriver`, `createPgliteDriver`, or custom). */
  driver: TDriver;

  /**
   * Registered top-level workflows (each must declare an `identity` block).
   *
   * Workflows must be registered at construction time for type safety.
   * Each `engine.workflows.<name>` exposes `start`, `execute`, `get`, `find`,
   * and `count` (see `WorkflowClientAccessor` in `./types`).
   */
  workflows: TWfs;

  /**
   * Optional standalone schedule definitions not already referenced by
   * `workflows[*].schedules`.
   */
  schedules?: TSchedules;

  /**
   * Optional standalone topic definitions not already referenced by
   * `workflows[*].topics`.
   */
  topics?: TTopics;

  /**
   * Maximum concurrent workflow executions.
   * @default 10
   */
  maxConcurrentExecutions?: number;

  /**
   * Custom logger.
   * @default console
   */
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
    debug: (message: string, meta?: Record<string, unknown>) => void;
  };

  /**
   * Garbage collection interval in seconds.
   *
   * - If a positive number: Run GC every N seconds.
   * - If null or undefined: Disable automatic garbage collection.
   *
   * @default 3600 (1 hour)
   */
  gcIntervalSeconds?: number | null;

  /**
   * Default passivation threshold for workflow instances that do not specify
   * their own `evictAfterSeconds`.
   *
   * @default undefined (no eviction)
   */
  defaultEvictAfterSeconds?: number | null;

  /**
   * Storage announces every change with a notification, and the engine sets
   * a timer for work that becomes due by time alone; it does not poll. A
   * notification can still be lost (a dropped connection), so the engine and
   * its workers re-read storage every `fallbackIntervalMs`, which bounds how
   * late work is when that happens.
   */
  polling?: {
    /** @default 10000 */
    fallbackIntervalMs?: number;
  };
}

type EngineEvent =
  | { readonly kind: "notify"; readonly payload: string }
  | { readonly kind: "run_done"; readonly workflowId: string }
  | {
      readonly kind: "inbox_signals";
      readonly workflowId: string;
      readonly signals: readonly WorkflowInboxSignal[];
    }
  | { readonly kind: "wake" }
  | { readonly kind: "gc" };

interface ActiveRun {
  readonly definitionName: string;
  readonly leaseEpoch: number;
  readonly promise: Promise<void>;
  readonly abort: AbortController;
  readonly sigtermAbort: AbortController;
  readonly compSkipAborts: Map<string, AbortController>;
}

function raceWithAbortSignal(
  promise: Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

// =============================================================================
// WORKFLOW ENGINE
// =============================================================================

/**
 * WorkflowEngine — the main entry point for workflow execution and operations.
 */
export class WorkflowEngine<
  TWfs extends Record<string, TopLevelWorkflowDefinition> = Record<
    string,
    never
  >,
  TDriver extends StorageDriver<unknown> = StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> extends AbstractWorkflowClient<TWfs, TDriver, TSchedules, TTopics> {
  private readonly config: WorkflowEngineConfig<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >;
  private readonly definitionsByName = new Map<
    string,
    TopLevelWorkflowDefinition
  >();
  private readonly stopAbort = new AbortController();
  private mailbox: EventMailbox<EngineEvent> | null = null;
  private loopPromise: Promise<void> = Promise.resolve();
  private scheduleDispatcher: RunningScheduleDispatcher | null = null;
  private currentWorkerId: string | null = null;
  private isStarted = false;
  private isShutdown = false;

  /**
   * Named-scope runtime guard.
   * Consumed by the scope executor implementation to reject duplicate active
   * child scope names under the same parent path.
   */
  protected readonly scopeRuntimeRegistry = new ScopeRuntimeRegistry();

  constructor(
    config: WorkflowEngineConfig<TWfs, TDriver, TSchedules, TTopics>,
  ) {
    super(config.workflows, config.driver, {
      schedules: config.schedules,
      topics: config.topics,
    });
    this.config = config;

    for (const wfDef of Object.values(config.workflows)) {
      this.definitionsByName.set(wfDef.name, wfDef);
    }
  }

  /**
   * Start the engine, provision storage schema, requeue halted workflows for
   * replay, and begin claiming and executing eligible workflow runs.
   */
  async start(): Promise<void> {
    if (this.isShutdown) {
      throw new EngineShutdownError();
    }
    if (this.isStarted) {
      return;
    }

    const gcSecs =
      this.config.gcIntervalSeconds === undefined
        ? DEFAULT_GC_INTERVAL_SECONDS
        : this.config.gcIntervalSeconds;

    const backend = tryGetStorageBackend(this.driver);
    if (backend) {
      await backend.clock.ready();
      await backend.ensureSchema(this.schemaCatalog);

      for (const wfName of this.definitionsByName.keys()) {
        await backend.requeueHaltedWorkflows(wfName);
      }

      const mailbox = createEventMailbox<EngineEvent>();
      const unlistenWakeup = await backend.subscribeEngineWakeup((payload) => {
        mailbox.push({ kind: "notify", payload });
      });

      this.mailbox = mailbox;
      this.scheduleDispatcher = startScheduleDispatcher({
        backend,
        schemaCatalog: this.schemaCatalog,
        session: this.workerSession(),
        fallbackIntervalMs: this.fallbackIntervalMs(),
        logger: this.config.logger,
      });

      this.loopPromise = this.runEngineLoop(
        backend,
        mailbox,
        unlistenWakeup,
        gcSecs && gcSecs > 0 ? gcSecs : null,
      );
    }

    this.isStarted = true;
  }

  /**
   * Manually trigger archive retention sweep.
   */
  async runGarbageCollection(batchSize = DEFAULT_GC_BATCH_SIZE): Promise<number> {
    this.assertNotShutdown();
    const backend = tryGetStorageBackend(this.driver);
    if (!backend) {
      return 0;
    }
    return backend.runGarbageCollection(this.schemaCatalog, batchSize);
  }

  /**
   * Shutdown the engine gracefully.
   */
  async shutdown(options?: ExternalWaitOptions): Promise<void> {
    if (this.isShutdown) {
      return;
    }
    this.isShutdown = true;

    this.stopAbort.abort(new EngineShutdownError());
    this.mailbox?.close();

    const drain = Promise.allSettled([
      this.loopPromise,
      this.scheduleDispatcher
        ? this.scheduleDispatcher.stop()
        : Promise.resolve(),
      this.stopAllRegisteredWorkers(),
    ]);
    this.scheduleDispatcher = null;

    if (options?.signal) {
      await raceWithAbortSignal(drain, options.signal);
    } else {
      await drain;
    }
    await this.releaseWorkerSession();
  }

  /**
   * The id this engine's current worker registration claims work under, or
   * `"not-started"` before it first registers.
   */
  get executorId(): string {
    return this.currentWorkerId ?? "not-started";
  }

  protected override getFallbackIntervalMs(): number {
    return this.fallbackIntervalMs();
  }

  private fallbackIntervalMs(): number {
    return (
      this.config.polling?.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS
    );
  }

  private async runEngineLoop(
    backend: StorageBackend<unknown>,
    mailbox: EventMailbox<EngineEvent>,
    unlistenWakeup: () => Promise<void>,
    gcIntervalSeconds: number | null,
  ): Promise<void> {
    const maxConcurrent =
      this.config.maxConcurrentExecutions ?? DEFAULT_MAX_CONCURRENT_EXECUTIONS;
    const fallbackMs = this.fallbackIntervalMs();
    const { clock } = backend;

    const activeRuns = new Map<string, ActiveRun>();
    // Workflows whose inbox was announced while this engine was not yet
    // tracking them: applied once the run registers.
    const inboxBeforeRun = new Map<string, number>();
    const inFlightInboxes = new Set<Promise<void>>();
    let gcInFlight: Promise<void> | null = null;

    const gcTimer =
      gcIntervalSeconds !== null
        ? setInterval(
            () => mailbox.push({ kind: "gc" }),
            gcIntervalSeconds * MS_PER_SECOND,
          )
        : null;
    gcTimer?.unref();

    const spawnApplyInbox = (workflowId: string): void => {
      const run = activeRuns.get(workflowId);
      if (!run) return;
      const p = backend
        .applyWorkflowInbox(run.definitionName, workflowId, run.leaseEpoch)
        .then((signals) => {
          if (signals.length > 0) {
            mailbox.push({ kind: "inbox_signals", workflowId, signals });
          }
        })
        .catch((err) => {
          if (!this.isShutdown) {
            this.config.logger?.error("Applying a workflow inbox failed", {
              workflowId,
              error: err,
            });
          }
        })
        .finally(() => {
          inFlightInboxes.delete(p);
          // Its row lock can cause a concurrent claim to skip a newly freed
          // workflow; wake the loop to look again.
          mailbox.push({ kind: "wake" });
        });
      inFlightInboxes.add(p);
    };

    const applyEvents = (events: readonly EngineEvent[]): void => {
      for (const ev of events) {
        switch (ev.kind) {
          case "run_done":
            activeRuns.delete(ev.workflowId);
            break;
          case "notify": {
            const payload = ev.payload;
            if (payload.startsWith("abort:")) {
              const wfId = payload.slice(payload.lastIndexOf(":") + 1);
              if (wfId) activeRuns.get(wfId)?.abort.abort();
            } else if (payload.startsWith("sigterm:")) {
              const wfId = payload.slice(payload.lastIndexOf(":") + 1);
              if (wfId) activeRuns.get(wfId)?.sigtermAbort.abort();
            } else if (payload.startsWith("inbox:")) {
              const wfId = payload.slice(payload.lastIndexOf(":") + 1);
              if (wfId && activeRuns.has(wfId)) {
                spawnApplyInbox(wfId);
              } else if (wfId) {
                inboxBeforeRun.set(wfId, clock.monotonicNow());
              }
            }
            break;
          }
          case "inbox_signals": {
            const run = activeRuns.get(ev.workflowId);
            if (!run) break;
            for (const signal of ev.signals) {
              if (signal.kind === "sigterm") run.sigtermAbort.abort();
              else if (signal.kind === "sigkill") run.abort.abort();
              else run.compSkipAborts.get(signal.compId)?.abort();
            }
            break;
          }
          case "gc":
            if (!gcInFlight && !this.isShutdown) {
              gcInFlight = backend
                .runGarbageCollection(this.schemaCatalog, DEFAULT_GC_BATCH_SIZE)
                .then(() => undefined)
                .catch((err) => {
                  this.config.logger?.error("Garbage collection failed", {
                    error: err,
                  });
                })
                .finally(() => {
                  gcInFlight = null;
                });
            }
            break;
          case "wake":
            break;
        }
      }
    };

    try {
      while (!mailbox.closed) {
        applyEvents(mailbox.drainNow());
        let recheck = false;

        const staleBefore = clock.monotonicNow() - fallbackMs;
        for (const [wfId, at] of inboxBeforeRun) {
          if (at < staleBefore) inboxBeforeRun.delete(wfId);
        }

        let nextDueTargetMs: number | null = null;
        try {
          await clock.ready();
          const session = this.workerSession();
          const worker = await session.acquire();
          this.currentWorkerId = worker.workerId;
          await session.reapLostPeers(clock.monotonicNow());

          // Read before claiming so work coming due during claiming is not missed.
          const dueReadAt = clock.monotonicNow();
          const dues = await Promise.all(
            [...this.definitionsByName.keys()].map((name) =>
              backend.nextDueAt({ kind: "workflow", name }),
            ),
          );
          nextDueTargetMs = dueTargetMonotonicMs(dues, dueReadAt);

          for (const [wfName, wfDef] of this.definitionsByName.entries()) {
            if (mailbox.closed) break;
            const midEvents = mailbox.drainNow();
            if (midEvents.length > 0) {
              applyEvents(midEvents);
              recheck = true;
            }

            const expiredIds = await backend.expireOverdueWorkflows(wfName);
            for (const expId of expiredIds) {
              activeRuns.get(expId)?.abort.abort();
            }

            const availableSlots = maxConcurrent - activeRuns.size;
            if (availableSlots <= 0) continue;

            const claimed = await backend.claimEligibleWorkflows(
              wfName,
              worker.workerId,
              availableSlots,
            );

            if (mailbox.closed) {
              // Claimed as the engine began shutting down: hand them back so
              // another engine can take them at once.
              await Promise.all(
                claimed.map((snapshot) =>
                  backend
                    .releaseWorkflowLease(
                      wfName,
                      snapshot.id,
                      snapshot.leaseEpoch,
                    )
                    .catch(() => undefined),
                ),
              );
              break;
            }

            for (const snapshot of claimed) {
              const runAbort = new AbortController();
              const runSigtermAbort = new AbortController();
              const compSkipAborts = new Map<string, AbortController>();
              const onEngineStop = () =>
                runAbort.abort(new EngineShutdownError());
              this.stopAbort.signal.addEventListener("abort", onEngineStop, {
                once: true,
              });
              // An engine that lost its registration no longer holds the run.
              const stopWatching = whenLost(worker, () => runAbort.abort());
              const runPromise = runClaimedWorkflow({
                backend,
                clock: backend.clock,
                definition: wfDef,
                snapshot,
                executorId: worker.workerId,
                fallbackIntervalMs: fallbackMs,
                defaultEvictAfterSeconds: this.config.defaultEvictAfterSeconds,
                logger: this.config.logger,
                abortSignal: runAbort.signal,
                sigtermSignal: runSigtermAbort.signal,
                registerCompSkipAbort: (compId, ctrl) => {
                  compSkipAborts.set(compId, ctrl);
                  return () => {
                    if (compSkipAborts.get(compId) === ctrl) {
                      compSkipAborts.delete(compId);
                    }
                  };
                },
              })
                .catch((err) => {
                  this.config.logger?.error("Unhandled worker runner error", {
                    workflowId: snapshot.id,
                    error: err,
                  });
                })
                .finally(() => {
                  stopWatching();
                  this.stopAbort.signal.removeEventListener(
                    "abort",
                    onEngineStop,
                  );
                  mailbox.push({ kind: "run_done", workflowId: snapshot.id });
                });

              activeRuns.set(snapshot.id, {
                definitionName: wfName,
                leaseEpoch: snapshot.leaseEpoch,
                promise: runPromise,
                abort: runAbort,
                sigtermAbort: runSigtermAbort,
                compSkipAborts,
              });
              if (inboxBeforeRun.delete(snapshot.id)) {
                spawnApplyInbox(snapshot.id);
              }
            }
          }
        } catch (err) {
          if (!mailbox.closed) {
            this.config.logger?.error("WorkflowEngine pump failed", {
              error: err,
            });
          }
        }

        if (mailbox.closed) break;
        if (recheck) continue;

        const wait = await mailbox.wait({
          delayMs: remainingDelayMs(nextDueTargetMs, clock),
          fallbackMs,
          clock,
        });
        if (wait.kind === "closed") break;
        if (wait.kind === "events") applyEvents(wait.events);
      }
    } finally {
      if (gcTimer) clearInterval(gcTimer);
      await unlistenWakeup().catch(() => undefined);
      for (const active of activeRuns.values()) {
        active.abort.abort(new EngineShutdownError());
      }
      await Promise.allSettled([
        ...[...activeRuns.values()].map((r) => r.promise),
        ...inFlightInboxes,
        ...(gcInFlight ? [gcInFlight] : []),
      ]);
    }
  }

  private assertNotShutdown(): void {
    if (this.isShutdown) {
      throw new EngineShutdownError();
    }
  }

  protected assertClientAvailable(): void {
    this.assertNotShutdown();
  }
}
