import { randomUUID } from "node:crypto";
import type {
  ExternalWaitOptions,
  ScheduleDefinitions,
  StorageDriver,
  TopicDefinitions,
  TopLevelWorkflowDefinition,
} from "./types";
import { SYSTEM_CLOCK, resolveLeaseSeconds } from "./internal/clock";
import {
  DEFAULT_FALLBACK_INTERVAL_MS,
  earliestDate,
  startDueTimer,
} from "./internal/due-timer";
import { EngineShutdownError } from "./internal/errors";
import {
  startScheduleDispatcher,
  type RunningScheduleDispatcher,
} from "./internal/schedule-worker";
import { ScopeRuntimeRegistry } from "./internal/scope-runtime-registry";
import { tryGetStorageBackend } from "./internal/storage-backend";
import { runClaimedWorkflow } from "./internal/workflow-runner";
import { AbstractWorkflowClient } from "./client";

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
   * Unique identifier for this executor instance.
   * Auto-generated if not provided.
   */
  executorId?: string;

  /**
   * Maximum concurrent workflow executions.
   * @default 10
   */
  maxConcurrentExecutions?: number;

  /**
   * How long, in seconds, a claim by this engine lasts without renewal: on a
   * workflow run, a queue message, a request or a request compensation. Work
   * held by an engine that stops renewing (a crashed process) becomes
   * claimable again once its lease runs out.
   * @default 30
   */
  leaseSeconds?: number;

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
  private readonly resolvedExecutorId: string;
  private readonly definitionsByName = new Map<
    string,
    TopLevelWorkflowDefinition
  >();
  private readonly activeRuns = new Map<
    string,
    {
      readonly definitionName: string;
      readonly leaseEpoch: number;
      readonly promise: Promise<void>;
      readonly abort: AbortController;
      readonly sigtermAbort: AbortController;
      readonly compSkipAborts: Map<string, AbortController>;
    }
  >();
  /**
   * Workflows whose inbox was announced while this engine was not running
   * them, by when: one claimed just as a signal arrived applies it once its
   * run is registered. Entries older than the fallback interval are dropped.
   */
  private readonly inboxBeforeRun = new Map<string, number>();
  private gcInterval: NodeJS.Timeout | null = null;
  private dueTimer: ReturnType<typeof startDueTimer> | null = null;
  private unlistenWakeup: (() => Promise<void>) | null = null;
  private scheduleDispatcher: RunningScheduleDispatcher | null = null;
  private pumpInProgress = false;
  /** The pump pass in progress, which shutdown waits for. */
  private pumpPass: Promise<void> = Promise.resolve();
  private pumpRequested = false;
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
    this.resolvedExecutorId =
      config.executorId ?? `executor-${randomUUID().slice(0, 8)}`;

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

    const backend = tryGetStorageBackend(this.driver);
    if (backend) {
      await backend.ensureSchema(this.schemaCatalog);

      for (const wfName of this.definitionsByName.keys()) {
        await backend.requeueHaltedWorkflows(wfName);
      }

      this.unlistenWakeup = await backend.subscribeEngineWakeup((payload) => {
        if (payload.startsWith("abort:")) {
          const parts = payload.split(":");
          const wfId = parts[parts.length - 1];
          if (wfId) {
            this.activeRuns.get(wfId)?.abort.abort();
          }
        } else if (payload.startsWith("sigterm:")) {
          const parts = payload.split(":");
          const wfId = parts[parts.length - 1];
          if (wfId) {
            this.activeRuns.get(wfId)?.sigtermAbort.abort();
          }
        } else if (payload.startsWith("inbox:")) {
          const parts = payload.split(":");
          const wfId = parts[parts.length - 1];
          if (wfId && this.activeRuns.has(wfId)) {
            this.applyInbox(wfId);
          } else if (wfId) {
            this.inboxBeforeRun.set(wfId, Date.now());
          }
        }
        this.schedulePump();
      });

      this.dueTimer = startDueTimer({
        clock: backend.clock ?? SYSTEM_CLOCK,
        fallbackIntervalMs: this.fallbackIntervalMs(),
        onWake: () => this.schedulePump(),
      });

      this.scheduleDispatcher = startScheduleDispatcher({
        backend,
        schemaCatalog: this.schemaCatalog,
        executorId: this.resolvedExecutorId,
        leaseSeconds: this.config.leaseSeconds ?? 30,
        fallbackIntervalMs: this.fallbackIntervalMs(),
        logger: this.config.logger,
      });
    }

    const gcSecs =
      this.config.gcIntervalSeconds === undefined
        ? 3600
        : this.config.gcIntervalSeconds;
    if (gcSecs && gcSecs > 0) {
      this.startGarbageCollection(gcSecs);
    }

    this.isStarted = true;
    this.schedulePump();
  }

  /**
   * Manually trigger archive retention sweep.
   */
  async runGarbageCollection(batchSize = 1000): Promise<number> {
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

    if (this.gcInterval) {
      clearInterval(this.gcInterval);
      this.gcInterval = null;
    }

    this.dueTimer?.stop();
    this.dueTimer = null;

    if (this.unlistenWakeup) {
      const unlisten = this.unlistenWakeup;
      this.unlistenWakeup = null;
      await unlisten();
    }

    // A pump pass still claiming registers its runs or hands back what it
    // claimed; either way its claims are accounted for below.
    await this.pumpPass;

    // The reason tells a run it is stopping with its engine, so it records
    // the step attempts it interrupts before handing its lease back.
    for (const active of this.activeRuns.values()) {
      active.abort.abort(new EngineShutdownError());
    }

    const activePromises = [
      this.scheduleDispatcher
        ? this.scheduleDispatcher.stop()
        : Promise.resolve(),
      this.stopAllRegisteredWorkers(),
      ...[...this.activeRuns.values()].map((r) => r.promise),
    ];
    this.scheduleDispatcher = null;
    if (activePromises.length > 0) {
      const drain = Promise.allSettled(activePromises);
      if (options?.signal) {
        const sig = options.signal;
        await new Promise<void>((resolve) => {
          if (sig.aborted) {
            resolve();
            return;
          }
          const onAbort = () => resolve();
          sig.addEventListener("abort", onAbort, { once: true });
          void drain.finally(() => {
            sig.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await drain;
      }
    }
  }

  /**
   * Get the executor ID for this engine instance.
   */
  get executorId(): string {
    return this.isStarted
      ? this.resolvedExecutorId
      : (this.config.executorId ?? "not-started");
  }

  protected override getFallbackIntervalMs(): number {
    return this.fallbackIntervalMs();
  }

  private fallbackIntervalMs(): number {
    return this.config.polling?.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS;
  }

  protected override getWorkerLeaseSeconds(): number | undefined {
    return this.config.leaseSeconds;
  }

  private schedulePump(): void {
    if (this.isShutdown || !this.isStarted) {
      return;
    }
    if (this.pumpInProgress) {
      this.pumpRequested = true;
      return;
    }
    this.pumpInProgress = true;
    this.pumpPass = this.pumpLoop().finally(() => {
      this.pumpInProgress = false;
      if (this.pumpRequested && !this.isShutdown) {
        this.pumpRequested = false;
        this.schedulePump();
      }
    });
  }

  private async pumpLoop(): Promise<void> {
    const backend = tryGetStorageBackend(this.driver);
    if (!backend || this.isShutdown) {
      return;
    }

    const maxConcurrent = this.config.maxConcurrentExecutions ?? 10;
    const leaseSeconds = resolveLeaseSeconds(
      backend.clock ?? SYSTEM_CLOCK,
      this.config.leaseSeconds ?? 30,
    );

    const staleBefore = Date.now() - this.fallbackIntervalMs();
    for (const [wfId, at] of this.inboxBeforeRun) {
      if (at < staleBefore) this.inboxBeforeRun.delete(wfId);
    }

    try {
      // Work that becomes due by time alone is announced by no notification:
      // wake when the earliest of it does. Read before claiming, so work
      // coming due during the claim is in the reading, not missed by both.
      const dues = await Promise.all(
        [...this.definitionsByName.keys()].map((name) =>
          backend.nextDueAt({ kind: "workflow", name, holder: this.resolvedExecutorId }),
        ),
      );

      for (const [wfName, wfDef] of this.definitionsByName.entries()) {
        if (this.isShutdown) return;

        const expiredIds = await backend.expireOverdueWorkflows(wfName);
        for (const expId of expiredIds) {
          this.activeRuns.get(expId)?.abort.abort();
        }

        const availableSlots = maxConcurrent - this.activeRuns.size;
        if (availableSlots <= 0) {
          break;
        }

        const claimed = await backend.claimEligibleWorkflows(
          wfName,
          this.resolvedExecutorId,
          leaseSeconds,
          availableSlots,
        );

        if (this.isShutdown) {
          // Claimed as the engine began shutting down: hand the leases back
          // so another engine need not wait for them to expire.
          await Promise.all(
            claimed.map((snapshot) =>
              backend
                .releaseWorkflowLease(wfName, snapshot.id, snapshot.leaseEpoch)
                .catch(() => undefined),
            ),
          );
          return;
        }
        for (const snapshot of claimed) {
          const runAbort = new AbortController();
          const runSigtermAbort = new AbortController();
          const compSkipAborts = new Map<string, AbortController>();
          const runPromise = runClaimedWorkflow({
            backend,
            clock: backend.clock,
            definition: wfDef,
            snapshot,
            executorId: this.resolvedExecutorId,
            leaseSeconds,
            fallbackIntervalMs: this.fallbackIntervalMs(),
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
              this.activeRuns.delete(snapshot.id);
              this.schedulePump();
            });

          this.activeRuns.set(snapshot.id, {
            definitionName: wfName,
            leaseEpoch: snapshot.leaseEpoch,
            promise: runPromise,
            abort: runAbort,
            sigtermAbort: runSigtermAbort,
            compSkipAborts,
          });
          if (this.inboxBeforeRun.delete(snapshot.id)) {
            this.applyInbox(snapshot.id);
          }
        }
      }

      if (this.isShutdown) return;
      this.dueTimer?.arm(earliestDate(dues));
    } catch (err) {
      if (!this.isShutdown) {
        this.config.logger?.error("WorkflowEngine pump failed", { error: err });
      }
    }
  }

  /**
   * Apply the signals waiting in the inbox of a workflow this engine runs,
   * and interrupt what each one affects.
   */
  private applyInbox(workflowId: string): void {
    const run = this.activeRuns.get(workflowId);
    const backend = tryGetStorageBackend(this.driver);
    if (!run || !backend) return;
    backend
      .applyWorkflowInbox(run.definitionName, workflowId, run.leaseEpoch)
      .then((signals) => {
        for (const signal of signals) {
          if (signal.kind === "sigterm") run.sigtermAbort.abort();
          else if (signal.kind === "sigkill") run.abort.abort();
          else run.compSkipAborts.get(signal.compId)?.abort();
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
      // Its lock on the row can make a claim running meanwhile pass over the
      // row, which the run may have just let go of: look for work again.
      .finally(() => this.schedulePump());
  }

  private assertNotShutdown(): void {
    if (this.isShutdown) {
      throw new EngineShutdownError();
    }
  }

  protected assertClientAvailable(): void {
    this.assertNotShutdown();
  }

  private startGarbageCollection(intervalSeconds: number): void {
    const intervalMs = intervalSeconds * 1000;

    this.gcInterval = setInterval(async () => {
      try {
        await this.runGarbageCollection();
      } catch (err) {
        this.config.logger?.error("Garbage collection failed", { error: err });
      }
    }, intervalMs);

    this.gcInterval.unref();
  }
}
