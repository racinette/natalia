import type { StorageBackend } from "../../internal/storage-backend";
import { createQueueOps, sweepExpiredQueueRows } from "./messaging-queues";
import { createScheduleOps, sweepExpiredScheduleRows } from "./messaging-schedules";
import {
  createTopicOps,
  sweepExpiredTopicRows,
  type MemoryTopicCursor,
} from "./messaging-topics";
import type { MemoryStore, MemoryTransaction } from "./store";

type MessagingOps = Pick<
  StorageBackend<MemoryTransaction, MemoryTopicCursor>,
  | keyof ReturnType<typeof createQueueOps>
  | keyof ReturnType<typeof createTopicOps>
  | keyof ReturnType<typeof createScheduleOps>
>;

/**
 * Queue, topic, and schedule operations of the in-memory backend. Also
 * registers the messaging links on `store.links` (outbound commands of
 * workflow commits: enqueue, publish, schedule create/pause/resume/delete).
 */
export function createMessagingOps(store: MemoryStore): MessagingOps {
  return {
    ...createQueueOps(store),
    ...createTopicOps(store),
    ...createScheduleOps(store),
  };
}

/**
 * Retention sweep of queue archives, topic records, schedule archives, and
 * dead letters: at most `batchSize` rows per table; returns the total removed.
 */
export function sweepExpiredMessagingRows(
  store: MemoryStore,
  batchSize: number,
): number {
  return (
    sweepExpiredQueueRows(store, batchSize) +
    sweepExpiredTopicRows(store, batchSize) +
    sweepExpiredScheduleRows(store, batchSize)
  );
}
