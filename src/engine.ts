import type { Pool } from "pg";
import type {
  ExternalWaitOptions,
  ScheduleDefinitions,
  StorageDriver,
  TopicDefinitions,
  TopLevelWorkflowDefinition,
} from "./types";
import { EngineShutdownError } from "./internal/errors";
import { ScopeRuntimeRegistry } from "./internal/scope-runtime-registry";
import { AbstractWorkflowClient } from "./client";

// =============================================================================
// ENGINE CONFIGURATION
// =============================================================================

/**
 * Configuration for the WorkflowEngine.
 */
export interface WorkflowEngineConfig<
  TWfs extends Record<string, TopLevelWorkflowDefinition> = Record<
    string,
    never
  >,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> {
  /** Postgres connection pool */
  pool: Pool;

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
   * Schema name for workflow tables.
   * @default 'workflows'
   */
  schemaName?: string;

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
   * Polling intervals for notifications fallback.
   */
  polling?: {
    /** Channel message polling interval in ms @default 1000 */
    channelPollIntervalMs?: number;
    /** Event polling interval in ms @default 5000 */
    eventPollIntervalMs?: number;
    /** Workflow status polling interval in ms @default 1000 */
    workflowPollIntervalMs?: number;
  };
}

// =============================================================================
// WORKFLOW ENGINE
// =============================================================================

/**
 * WorkflowEngine — the main entry point for workflow execution and operations.
 *
 * @example
 * ```typescript
 * import { WorkflowEngine } from "./engine";
 * import { Pool } from "pg";
 * import { orderWorkflow } from "./workflows";
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const engine = new WorkflowEngine({
 *   pool,
 *   driver,
 *   workflows: { order: orderWorkflow },
 * });
 *
 * await engine.start();
 *
 * const result = await engine.workflows.order.execute(
 *   { orderId: "order-123", customerId: "cust-456" },
 *   { metadata: undefined },
 * );
 *
 * const { handle, created } = await engine.workflows.order.start(
 *   { orderId: "order-456", customerId: "cust-789" },
 *   { metadata: undefined },
 * );
 * await handle.channels.payment.send({ amount: 100, txnId: "abc" });
 * const terminal = await handle.wait({ signal: AbortSignal.timeout(300_000) });
 *
 * await handle.sigterm();
 * await handle.sigkill();
 *
 * await engine.shutdown();
 * ```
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
  private readonly config: WorkflowEngineConfig<TWfs, TSchedules, TTopics>;
  private gcInterval: NodeJS.Timeout | null = null;
  private isStarted = false;
  private isShutdown = false;
  /**
   * Named-scope runtime guard.
   * Consumed by the scope executor implementation to reject duplicate active
   * child scope names under the same parent path.
   */
  private readonly scopeRuntimeRegistry = new ScopeRuntimeRegistry();

  constructor(
    config: WorkflowEngineConfig<TWfs, TSchedules, TTopics> & {
      driver: TDriver;
    },
  ) {
    super(config.workflows, config.driver, {
      schedules: config.schedules,
      topics: config.topics,
    });
    this.config = config;
  }

  /**
   * Start the engine.
   */
  async start(): Promise<void> {
    if (this.isShutdown) {
      throw new EngineShutdownError();
    }
    if (this.isStarted) {
      return;
    }

    if (this.config.gcIntervalSeconds && this.config.gcIntervalSeconds > 0) {
      this.startGarbageCollection();
    }

    this.isStarted = true;
  }

  /**
   * Manually trigger archive retention sweep.
   */
  async runGarbageCollection(_batchSize = 100): Promise<number> {
    this.assertNotShutdown();
    throw new Error("Not implemented");
  }

  /**
   * Shutdown the engine gracefully.
   */
  async shutdown(_options?: ExternalWaitOptions): Promise<void> {
    if (this.isShutdown) {
      return;
    }
    this.isShutdown = true;

    if (this.gcInterval) {
      clearInterval(this.gcInterval);
      this.gcInterval = null;
    }
  }

  /**
   * Get the executor ID for this engine instance.
   */
  get executorId(): string {
    return this.config.executorId ?? "not-started";
  }

  private assertNotShutdown(): void {
    if (this.isShutdown) {
      throw new EngineShutdownError();
    }
  }

  protected assertClientAvailable(): void {
    this.assertNotShutdown();
  }

  private startGarbageCollection(): void {
    const intervalMs = this.config.gcIntervalSeconds! * 1000;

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
