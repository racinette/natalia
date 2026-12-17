import type {
  BoundOperatorSession,
  ClientMode,
  InferSessionRaw,
  ScheduleDefinitions,
  StorageDriver,
  TopicDefinitions,
  TopLevelWorkflowHeader,
  WorkflowClient,
  WorkflowClientAccessor,
  WorkflowClientOptions,
  WorkflowClientSurface,
} from "./types";
import { DEFAULT_FALLBACK_INTERVAL_MS } from "./internal/event-loop";
import { SessionClosedError } from "./internal/errors";
import { buildStorageSchemaCatalog } from "./internal/schema-catalog";
import {
  getStorageBackend,
  tryGetStorageBackend,
  type StorageBackend,
  type StorageSchemaCatalog,
} from "./internal/storage-backend";
import { WorkerSession } from "./internal/worker-session";
import {
  buildQueueNamespace,
  buildScheduleAccessor,
  buildTopicNamespace,
} from "./client/messaging";
import {
  buildRequestCompNamespace,
  buildRequestNamespace,
} from "./client/requests";
import type {
  ClientRuntimeContext,
  RawPrimitiveMapsLike,
  RawStepDefLike,
  TxRunner,
} from "./client/shared";
import { buildStepCompNamespace } from "./client/step-compensations";
import { buildWorkflowAccessor } from "./client/workflows";

// =============================================================================
// ABSTRACT WORKFLOW CLIENT
// =============================================================================

/**
 * Generic client surface shared by concrete clients and the executable engine.
 */
export abstract class AbstractWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> implements WorkflowClient<TWfs, TDriver, TSchedules, TTopics>
{
  public readonly driver: TDriver;
  protected readonly schemaCatalog: StorageSchemaCatalog;
  private readonly rawWorkflowDefs: Readonly<Record<string, unknown>>;
  private readonly rawWorkflowsByName = new Map<string, RawPrimitiveMapsLike>();
  private readonly rawStepsByName = new Map<string, RawStepDefLike>();
  private readonly runtimeCtx: ClientRuntimeContext<InferSessionRaw<TDriver>>;
  protected readonly registeredWorkers = new Set<{
    readonly stop: () => Promise<void>;
  }>();

  public readonly workflows: {
    [K in keyof TWfs]: WorkflowClientAccessor<TWfs[K]>;
  };
  public readonly requests: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["requests"];
  public readonly queues: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["queues"];
  public readonly topics: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["topics"];
  public readonly schedules: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["schedules"];
  public readonly compensations: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["compensations"];

  constructor(
    workflows: TWfs,
    driver: TDriver,
    options?: WorkflowClientOptions<TSchedules, TTopics>,
  ) {
    this.driver = driver;
    this.rawWorkflowDefs = workflows;
    this.schemaCatalog = buildStorageSchemaCatalog(workflows, options);
    tryGetStorageBackend(driver)?.registerDefinitions(this.schemaCatalog);

    const visitedRawWfs = new Set<object>();
    const registerRawWfTree = (raw: RawPrimitiveMapsLike | undefined): void => {
      if (!raw || typeof raw !== "object" || visitedRawWfs.has(raw)) return;
      visitedRawWfs.add(raw);
      if (raw.name && !this.rawWorkflowsByName.has(raw.name)) {
        this.rawWorkflowsByName.set(raw.name, raw);
      }
      if (raw.steps) {
        for (const step of Object.values(raw.steps)) {
          if (step && typeof step === "object") {
            if (step.name && !this.rawStepsByName.has(step.name)) {
              this.rawStepsByName.set(step.name, step);
            }
            if (step.compensation?.childWorkflows) {
              for (const compChild of Object.values(
                step.compensation.childWorkflows,
              )) {
                registerRawWfTree(compChild);
              }
            }
          }
        }
      }
      if (raw.childWorkflows) {
        for (const child of Object.values(raw.childWorkflows)) {
          registerRawWfTree(child);
        }
      }
      if (raw.externalWorkflows) {
        for (const ext of Object.values(raw.externalWorkflows)) {
          registerRawWfTree(ext);
        }
      }
    };
    for (const raw of Object.values(workflows)) {
      registerRawWfTree(raw as RawPrimitiveMapsLike);
    }

    this.runtimeCtx = {
      driver: this.driver,
      schemaCatalog: this.schemaCatalog,
      rawWorkflowsByName: this.rawWorkflowsByName,
      rawStepsByName: this.rawStepsByName,
      registeredWorkers: this.registeredWorkers,
      getBackend: () =>
        getStorageBackend(this.driver) as StorageBackend<
          InferSessionRaw<TDriver>
        >,
      getFallbackIntervalMs: () => this.getFallbackIntervalMs(),
      workerSession: () => this.workerSession(),
    };

    const unboundRunner: TxRunner<InferSessionRaw<TDriver>> = async (fn) => {
      this.assertClientAvailable();
      return fn(this.runtimeCtx.getBackend(), undefined);
    };

    const surface = this.buildSurface("unbound", unboundRunner, () =>
      this.assertClientAvailable(),
    );

    this.workflows = surface.workflows;
    this.requests = surface.requests;
    this.queues = surface.queues;
    this.topics = surface.topics;
    this.schedules = surface.schedules;
    this.compensations = surface.compensations;
  }

  async session<R>(
    fn: (
      session: BoundOperatorSession<
        InferSessionRaw<TDriver>,
        "engine",
        TWfs,
        TSchedules,
        TTopics
      >,
    ) => Promise<R>,
  ): Promise<R> {
    this.assertClientAvailable();
    return this.driver.session(async (opSession) => {
      let closed = false;
      const assertSessionOpen = () => {
        this.assertClientAvailable();
        if (closed) {
          throw new SessionClosedError();
        }
      };

      const txRunner: TxRunner<InferSessionRaw<TDriver>> = async (work) => {
        assertSessionOpen();
        return work(
          this.runtimeCtx.getBackend(),
          opSession.raw as InferSessionRaw<TDriver>,
        );
      };

      const boundSurface = this.buildSurface(
        "session",
        txRunner,
        assertSessionOpen,
      );

      const boundSession = Object.create(null) as Record<string, unknown>;
      Object.defineProperties(boundSession, {
        capabilities: {
          get: () => {
            assertSessionOpen();
            return opSession.capabilities;
          },
          enumerable: true,
        },
        origin: {
          get: () => {
            assertSessionOpen();
            return opSession.origin;
          },
          enumerable: true,
        },
        raw: {
          get: () => {
            assertSessionOpen();
            return opSession.raw;
          },
          enumerable: true,
        },
        workflows: { value: boundSurface.workflows, enumerable: true },
        requests: { value: boundSurface.requests, enumerable: true },
        queues: { value: boundSurface.queues, enumerable: true },
        topics: { value: boundSurface.topics, enumerable: true },
        schedules: { value: boundSurface.schedules, enumerable: true },
        compensations: { value: boundSurface.compensations, enumerable: true },
      });

      try {
        return await fn(
          boundSession as unknown as BoundOperatorSession<
            InferSessionRaw<TDriver>,
            "engine",
            TWfs,
            TSchedules,
            TTopics
          >,
        );
      } finally {
        closed = true;
      }
    });
  }

  adoptSession(
    raw: InferSessionRaw<TDriver>,
  ): BoundOperatorSession<
    InferSessionRaw<TDriver>,
    "adopted",
    TWfs,
    TSchedules,
    TTopics
  > {
    this.assertClientAvailable();
    const opSession = this.driver.adoptSession(raw);
    const assertOpen = () => this.assertClientAvailable();

    const txRunner: TxRunner<InferSessionRaw<TDriver>> = async (work) => {
      assertOpen();
      return work(
        this.runtimeCtx.getBackend(),
        opSession.raw as InferSessionRaw<TDriver>,
      );
    };

    const boundSurface = this.buildSurface("session", txRunner, assertOpen);

    return {
      capabilities: opSession.capabilities,
      origin: "adopted",
      raw: opSession.raw as InferSessionRaw<TDriver>,
      workflows: boundSurface.workflows,
      requests: boundSurface.requests,
      queues: boundSurface.queues,
      topics: boundSurface.topics,
      schedules: boundSurface.schedules,
      compensations: boundSurface.compensations,
    } as BoundOperatorSession<
      InferSessionRaw<TDriver>,
      "adopted",
      TWfs,
      TSchedules,
      TTopics
    >;
  }

  protected abstract assertClientAvailable(): void;

  /**
   * How long a waiting call relies on notifications before it re-reads
   * storage in case one was lost; also the fallback wake of the handlers it
   * registers.
   */
  protected getFallbackIntervalMs(): number {
    return DEFAULT_FALLBACK_INTERVAL_MS;
  }

  private ownWorkerSession: WorkerSession | null = null;

  /** The registration this client's workers claim work under. */
  protected workerSession(): WorkerSession {
    this.ownWorkerSession ??= new WorkerSession(
      getStorageBackend(this.driver) as StorageBackend<unknown>,
      this.getFallbackIntervalMs(),
    );
    return this.ownWorkerSession;
  }

  /** End the worker registration, freeing whatever is still held under it. */
  protected async releaseWorkerSession(): Promise<void> {
    const session = this.ownWorkerSession;
    this.ownWorkerSession = null;
    await session?.release();
  }

  protected async stopAllRegisteredWorkers(): Promise<void> {
    const workers = [...this.registeredWorkers];
    this.registeredWorkers.clear();
    await Promise.allSettled(workers.map((w) => w.stop()));
  }

  // ===========================================================================
  // UNIFIED SURFACE BUILDER (`"unbound"` & `"session"`)
  // ===========================================================================

  private buildSurface<TMode extends ClientMode>(
    mode: TMode,
    runTx: TxRunner<InferSessionRaw<TDriver>>,
    assertAvailable: () => void,
  ): WorkflowClientSurface<TWfs, TSchedules, TTopics, TMode> {
    const workflowAccessors: Record<string, unknown> = {};
    const requestAccessors: Record<string, unknown> = {};
    const queueAccessors: Record<string, unknown> = {};
    const topicAccessors: Record<string, unknown> = {};
    const scheduleAccessors: Record<string, unknown> = {};
    const compStepAccessors: Record<string, unknown> = {};
    const compReqAccessors: Record<string, unknown> = {};

    for (const [slot, wfMeta] of this.schemaCatalog.workflowsBySlot.entries()) {
      const rawWf = this.rawWorkflowDefs[slot] as
        | RawPrimitiveMapsLike
        | undefined;
      workflowAccessors[slot] = buildWorkflowAccessor(
        this.runtimeCtx,
        wfMeta,
        rawWf,
        mode,
        runTx,
        assertAvailable,
      );
    }

    for (const reqMeta of this.schemaCatalog.requestsByName.values()) {
      requestAccessors[reqMeta.name] = buildRequestNamespace(
        this.runtimeCtx,
        reqMeta.name,
        mode,
        runTx,
        assertAvailable,
      );
      if (reqMeta.isCompensable) {
        compReqAccessors[reqMeta.name] = buildRequestCompNamespace(
          this.runtimeCtx,
          reqMeta.name,
          undefined,
          mode,
          runTx,
          assertAvailable,
        );
      }
    }

    for (const stepMeta of this.schemaCatalog.stepsByName.values()) {
      if (stepMeta.isCompensable) {
        compStepAccessors[stepMeta.name] = buildStepCompNamespace(
          this.runtimeCtx,
          stepMeta.name,
          [...stepMeta.workflowNames],
          undefined,
          mode,
          runTx,
          assertAvailable,
        );
      }
    }

    for (const queueMeta of this.schemaCatalog.queuesByName.values()) {
      queueAccessors[queueMeta.name] = buildQueueNamespace(
        this.runtimeCtx,
        queueMeta.name,
        mode,
        runTx,
        assertAvailable,
      );
    }

    for (const topicMeta of this.schemaCatalog.topicsByName.values()) {
      topicAccessors[topicMeta.name] = buildTopicNamespace(
        this.runtimeCtx,
        topicMeta.name,
        mode,
        runTx,
        assertAvailable,
      );
    }

    for (const schedMeta of this.schemaCatalog.schedulesByName.values()) {
      scheduleAccessors[schedMeta.name] = buildScheduleAccessor(
        this.runtimeCtx,
        schedMeta.name,
        runTx,
        assertAvailable,
      );
    }

    return {
      workflows: workflowAccessors,
      requests: requestAccessors,
      queues: queueAccessors,
      topics: topicAccessors,
      schedules: scheduleAccessors,
      compensations: {
        steps: compStepAccessors,
        requests: compReqAccessors,
      },
    } as WorkflowClientSurface<TWfs, TSchedules, TTopics, TMode>;
  }
}

class StaticWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> extends AbstractWorkflowClient<TWfs, TDriver, TSchedules, TTopics>
{
  protected assertClientAvailable(): void {
    // The static client has no lifecycle guard of its own.
  }
}

/**
 * Create a typed client surface from top-level workflow public contracts.
 *
 * Accepts `WorkflowHeader`, `WorkflowInterface`, or full `WorkflowDefinition`
 * maps whose entries declare an `identity` block. Child-only workflows (no
 * `identity`) are rejected at compile time.
 */
export function createWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
>(
  workflows: TWfs,
  driver: TDriver,
  options?: WorkflowClientOptions<TSchedules, TTopics>,
): WorkflowClient<TWfs, TDriver, TSchedules, TTopics> {
  return new StaticWorkflowClient(workflows, driver, options);
}

/**
 * Provision storage tables for a `createWorkflowClient` setup without starting
 * an executable `WorkflowEngine`.
 */
export async function ensureClientSchema<
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
>(
  workflows: Record<string, TopLevelWorkflowHeader>,
  driver: StorageDriver<unknown>,
  options?: WorkflowClientOptions<TSchedules, TTopics>,
): Promise<void> {
  const catalog = buildStorageSchemaCatalog(workflows, options);
  const backend = getStorageBackend(driver);
  await backend.ensureSchema(catalog);
}
