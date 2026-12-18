import {
  MS_PER_SECOND,
  type ClockTimerHandle,
  type RuntimeClock,
} from "../internal/clock";
import {
  STORAGE_BACKEND_SYMBOL,
  type BackendStorageDriver,
  type StorageBackend,
} from "../internal/storage-backend";
import type { OperatorSession, SessionCapabilities } from "../types";
import { createMessagingOps, sweepExpiredMessagingRows } from "./memory/messaging";
import { nextQueueDueAt } from "./memory/messaging-queues";
import { nextScheduleDueAt } from "./memory/messaging-schedules";
import type { MemoryTopicCursor } from "./memory/messaging-topics";
import {
  createRequestOps,
  nextRequestDueAt,
  sweepExpiredRequestRows,
} from "./memory/requests";
import {
  MemoryStore,
  resolveMemoryRetentionPolicy,
  type MemoryRetentionConfig,
  type MemoryTransaction,
} from "./memory/store";
import {
  createWorkflowOps,
  nextWorkflowDueAt,
  sweepExpiredWorkflowRows,
} from "./memory/workflows";

export type { MemoryTopicCursor } from "./memory/messaging-topics";
export type {
  MemoryRetentionConfig,
  MemoryRetentionPolicy,
  MemoryRetentionValue,
  MemoryTransaction,
} from "./memory/store";

/** Background garbage-collection settings for the in-memory driver. */
export interface MemoryGcConfig {
  /**
   * Run retention sweeps every N seconds on the driver's clock, or `null` to
   * sweep only when `driver.runGarbageCollection()` is called explicitly.
   *
   * @default null
   */
  readonly intervalSeconds?: number | null;
  /** Maximum expired rows removed per category per sweep pass (default: `1000`). */
  readonly batchSize?: number;
}

export interface MemoryDriverConfig {
  /**
   * Time source for every timestamp, deadline, and eligibility check.
   * Defaults to the system clock; pass a `VirtualClock` to control time.
   */
  readonly clock?: RuntimeClock;
  /**
   * In-memory retention policy for archived rows, topic records, and
   * dead-lettered queue messages. Defaults to keeping everything indefinitely.
   */
  readonly retention?: MemoryRetentionConfig;
  /** Optional periodic background retention sweep configuration. */
  readonly gc?: MemoryGcConfig;
}

export interface MemoryStorageDriver
  extends BackendStorageDriver<MemoryTransaction, MemoryTopicCursor> {
  /**
   * Run `fn` atomically. The `tx` handle is accepted by
   * `client.adoptSession(tx)`; a throw rolls every change back.
   */
  transaction<R>(fn: (tx: MemoryTransaction) => Promise<R>): Promise<R>;
  /**
   * Sweep expired archived rows, topic records/attempts, and dead letters
   * according to this driver's `retention` policy.
   */
  runGarbageCollection(batchSize?: number): Promise<number>;
}

const DEFAULT_GC_BATCH_SIZE = 1_000;

const MEMORY_CAPABILITIES: SessionCapabilities = {
  atomic: true,
  isolated: true,
};

async function sweepMemoryStore(
  store: MemoryStore,
  batchSize = DEFAULT_GC_BATCH_SIZE,
): Promise<number> {
  await store.enter();
  return (
    sweepExpiredWorkflowRows(store, batchSize) +
    sweepExpiredRequestRows(store, batchSize) +
    sweepExpiredMessagingRows(store, batchSize)
  );
}

function startPeriodicMemoryGc(
  store: MemoryStore,
  gc: MemoryGcConfig | undefined,
): () => void {
  const intervalSeconds = gc?.intervalSeconds ?? null;
  if (intervalSeconds === null || intervalSeconds <= 0) {
    return () => undefined;
  }
  const intervalMs = intervalSeconds * MS_PER_SECOND;
  const batchSize = gc?.batchSize ?? DEFAULT_GC_BATCH_SIZE;
  let stopped = false;
  let timer: ClockTimerHandle | null = null;

  const scheduleNext = () => {
    if (stopped) return;
    timer = store.clock.setTimeout(() => {
      timer = null;
      if (stopped) return;
      void sweepMemoryStore(store, batchSize)
        .catch(() => undefined)
        .finally(() => {
          scheduleNext();
        });
    }, intervalMs);
    timer.unref();
  };

  scheduleNext();

  return () => {
    stopped = true;
    timer?.cancel();
    timer = null;
  };
}

export function createMemoryBackend(
  store: MemoryStore,
): StorageBackend<MemoryTransaction, MemoryTopicCursor> {
  return {
    clock: store.clock,

    async ensureSchema(): Promise<void> {},

    async close(): Promise<void> {
      store.close();
    },

    async nextDueAt(target) {
      await store.enter();
      const now = store.now();
      let dueAt: Date | null;
      switch (target.kind) {
        case "workflow":
          dueAt = nextWorkflowDueAt(store, target.name);
          break;
        case "queue":
          dueAt = nextQueueDueAt(store, target.name);
          break;
        case "request":
          dueAt = nextRequestDueAt(store, target.name);
          break;
        case "schedule":
          dueAt = nextScheduleDueAt(store, target.name);
          break;
      }
      return { dueAt, now };
    },

    async registerWorker() {
      await store.enter();
      const workerId = store.registerWorker();
      return {
        workerId,
        // Nothing but the worker itself can end an in-process registration.
        onLost: () => () => undefined,
        release: async () => {
          store.releaseWorker(workerId);
        },
        abandon: async () => {
          store.abandonWorker(workerId);
        },
      };
    },

    async reapLostWorkers() {
      await store.enter();
      return store.reapLostWorkers();
    },

    ...createWorkflowOps(store),
    ...createRequestOps(store),
    ...createMessagingOps(store),
  };
}

/**
 * Create a storage driver that keeps all state in process memory.
 *
 * Intended for tests: it needs no database, starts instantly, and with a
 * `VirtualClock` makes sleeps, deadlines, retries, and schedules deterministic.
 * State is lost when the process exits.
 */
export function createMemoryDriver(
  config: MemoryDriverConfig = {},
): MemoryStorageDriver {
  return createMemoryDriverFromStore(
    new MemoryStore(config.clock, resolveMemoryRetentionPolicy(config.retention)),
    config.gc,
  );
}

/** Build a driver over an existing store (test harnesses keep the store). */
export function createMemoryDriverFromStore(
  store: MemoryStore,
  gc?: MemoryGcConfig,
): MemoryStorageDriver {
  const backend = createMemoryBackend(store);
  const stopGc = startPeriodicMemoryGc(store, gc);
  const defaultBatchSize = gc?.batchSize ?? DEFAULT_GC_BATCH_SIZE;

  return {
    [STORAGE_BACKEND_SYMBOL]: backend,

    transaction: (fn) => store.transaction(fn),

    runGarbageCollection: (batchSize = defaultBatchSize) =>
      sweepMemoryStore(store, batchSize),

    session<R>(
      fn: (session: OperatorSession<MemoryTransaction, "engine">) => Promise<R>,
    ): Promise<R> {
      return store.transaction((raw) =>
        fn({ capabilities: MEMORY_CAPABILITIES, origin: "engine", raw }),
      );
    },

    adoptSession(
      raw: MemoryTransaction,
    ): OperatorSession<MemoryTransaction, "adopted"> {
      return { capabilities: MEMORY_CAPABILITIES, origin: "adopted", raw };
    },

    async ensureSchema(): Promise<void> {
      await backend.ensureSchema();
    },

    async close(): Promise<void> {
      stopGc();
      store.close();
    },
  };
}
