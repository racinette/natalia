import type { RuntimeClock } from "../internal/clock";
import { resolveRetentionPolicy } from "../internal/define-primitives";
import {
  STORAGE_BACKEND_SYMBOL,
  type BackendStorageDriver,
  type StorageBackend,
} from "../internal/storage-backend";
import type {
  OperatorSession,
  RetentionConfig,
  SessionCapabilities,
} from "../types";
import { createMessagingOps, sweepExpiredMessagingRows } from "./memory/messaging";
import { nextQueueDueAt } from "./memory/messaging-queues";
import { nextScheduleDueAt } from "./memory/messaging-schedules";
import type { MemoryTopicCursor } from "./memory/messaging-topics";
import {
  createRequestOps,
  nextRequestDueAt,
  sweepExpiredRequestRows,
} from "./memory/requests";
import { MemoryStore, type MemoryTransaction } from "./memory/store";
import {
  createWorkflowOps,
  nextWorkflowDueAt,
  sweepExpiredWorkflowRows,
} from "./memory/workflows";

export type { MemoryTopicCursor } from "./memory/messaging-topics";
export type { MemoryTransaction } from "./memory/store";

export interface MemoryDriverConfig {
  /**
   * Time source for every timestamp, deadline, and eligibility check.
   * Defaults to the system clock; pass a `VirtualClock` to control time.
   */
  readonly clock?: RuntimeClock;
  /**
   * Storage-wide retention policy for archived rows, topic records, and
   * dead-lettered queue messages. Defaults to keeping everything indefinitely.
   */
  readonly retention?: RetentionConfig;
}

export interface MemoryStorageDriver
  extends BackendStorageDriver<MemoryTransaction, MemoryTopicCursor> {
  /**
   * Run `fn` atomically. The `tx` handle is accepted by
   * `client.adoptSession(tx)`; a throw rolls every change back.
   */
  transaction<R>(fn: (tx: MemoryTransaction) => Promise<R>): Promise<R>;
}

const DEFAULT_GC_BATCH_SIZE = 1_000;

const MEMORY_CAPABILITIES: SessionCapabilities = {
  atomic: true,
  isolated: true,
};

export function createMemoryBackend(
  store: MemoryStore,
): StorageBackend<MemoryTransaction, MemoryTopicCursor> {
  return {
    clock: store.clock,

    async ensureSchema(): Promise<void> {},

    async runGarbageCollection(
      batchSize = DEFAULT_GC_BATCH_SIZE,
    ): Promise<number> {
      await store.enter();
      return (
        sweepExpiredWorkflowRows(store, batchSize) +
        sweepExpiredRequestRows(store, batchSize) +
        sweepExpiredMessagingRows(store, batchSize)
      );
    },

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
    new MemoryStore(config.clock, resolveRetentionPolicy(config.retention)),
  );
}

/** Build a driver over an existing store (test harnesses keep the store). */
export function createMemoryDriverFromStore(
  store: MemoryStore,
): MemoryStorageDriver {
  const backend = createMemoryBackend(store);

  return {
    [STORAGE_BACKEND_SYMBOL]: backend,

    transaction: (fn) => store.transaction(fn),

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
      store.close();
    },
  };
}
