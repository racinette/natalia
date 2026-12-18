import type { OperatorSession, SessionCapabilities } from "natalia";
import {
  MS_PER_SECOND,
  STORAGE_BACKEND_SYMBOL,
  SYSTEM_CLOCK,
  SessionClosedError,
  type BackendStorageDriver,
  type ClockTimerHandle,
  type RuntimeClock,
  type StorageBackend,
} from "natalia/driver";
import { childWorkflowRuntimeMethods } from "./child-workflow-runtime";
import {
  ChannelNames,
  createBackendContext,
  type BackendContext,
} from "./context";
import { ensurePostgresSchema } from "./ddl";
import { dueTimeMethods } from "./due-times";
import { createPostgresEventHub } from "./event-hub";
import { haltMethods } from "./halts";
import { advisoryXactLock } from "./kysely";
import {
  executeOutboundCommands,
  hasWatchRelevantEvents,
  insertWorkflowEvents,
  type OutboundCommandDeps,
} from "./outbound-commands";
import {
  primitiveMethods,
  sendChannelMessage,
  type PrimitiveDeps,
} from "./primitives";
import { queueMethods } from "./queues";
import { requestCompensationMethods } from "./request-compensations";
import { requestMethods } from "./requests";
import {
  resolvePostgresRetentionPolicy,
  sweepPostgresExpiredRows,
  type PostgresGcConfig,
  type ResolvedPostgresRetentionPolicy,
} from "./retention-sweep";
import {
  createSchedule,
  deleteSchedule,
  pauseSchedule,
  resumeSchedule,
  scheduleMethods,
} from "./schedules";
import type { SqlExecutor, SqlTransport } from "./sql-transport";
import { stepCompensationQueryMethods } from "./step-compensation-queries";
import { stepCompensationRuntimeMethods } from "./step-compensation-runtime";
import { topicMethods, type PgTopicCursor } from "./topics";
import { onVirtualTime } from "./virtual-time";
import { workerMethods } from "./workers";
import {
  resolveWorkflowId,
  startWorkflowRecord,
  workflowQueryMethods,
} from "./workflow-queries";
import { workflowRuntimeMethods } from "./workflow-runtime";

const DEFAULT_GC_BATCH_SIZE = 1_000;

/** The storage backend, assembled from the parts that each own a set of tables. */
function createBackend<TRaw>(
  ctx: BackendContext<TRaw>,
  clock: RuntimeClock,
): StorageBackend<TRaw, PgTopicCursor> {
  // Outbound commands send channel messages, and delivering a channel message
  // can commit further outbound commands, so the two refer to each other.
  const outbound: OutboundCommandDeps = {
    startWorkflow: (exec, input) => startWorkflowRecord(ctx, exec, input),
    sendChannelMessage: (exec, target, channel, payload) =>
      sendChannelMessage(ctx, instance, exec, target, channel, payload),
    createSchedule: (exec, input) => createSchedule(ctx, exec, input),
    pauseSchedule: (exec, name, key) => pauseSchedule(ctx, exec, name, key),
    resumeSchedule: (exec, name, key, nextTickAt) =>
      resumeSchedule(ctx, exec, name, key, nextTickAt),
    deleteSchedule: (exec, name, key) => deleteSchedule(ctx, exec, name, key),
  };
  const instance: PrimitiveDeps = {
    resolveWorkflowId: (exec, definitionName, ref) =>
      resolveWorkflowId(ctx, exec, definitionName, ref),
    insertWorkflowEvents: (tx, workflowId, newEvents) =>
      insertWorkflowEvents(ctx, tx, workflowId, newEvents),
    executeOutboundCommands: (tx, commands) =>
      executeOutboundCommands(ctx, outbound, tx, commands),
    hasWatchRelevantEvents,
  };

  const events = createPostgresEventHub(ctx);

  return {
    clock,

    async ensureSchema(raw) {
      // Engines starting together on a fresh database would race on
      // `CREATE ... IF NOT EXISTS`, which is not safe under concurrency:
      // provision under a lock, one engine at a time.
      const provision = async (exec: SqlExecutor) => {
        await advisoryXactLock(exec, `natalia:ddl:${ctx.schemaName}`);
        await ensurePostgresSchema(exec, ctx.schemaName, ctx.retention);
      };
      if (raw === undefined) {
        await ctx.transport.transaction((_raw, tx) => provision(tx));
      } else {
        await provision(ctx.execFor(raw));
      }
    },

    async close() {
      for (const cleanup of [...ctx.onCloseCallbacks]) cleanup();
      ctx.onCloseCallbacks.clear();
      await ctx.transport.close();
    },

    ...dueTimeMethods(ctx),

    ...workerMethods(ctx),

    ...workflowQueryMethods(ctx),
    ...haltMethods(ctx),
    ...stepCompensationQueryMethods(ctx),
    ...workflowRuntimeMethods(ctx, outbound, events),
    ...primitiveMethods(ctx, instance, events),
    ...childWorkflowRuntimeMethods(ctx, instance),
    ...stepCompensationRuntimeMethods(ctx, instance),
    ...requestMethods(ctx, events),
    ...requestCompensationMethods(ctx, instance, events),
    ...queueMethods(ctx),
    ...topicMethods(ctx, events),
    ...scheduleMethods(ctx, outbound),
  };
}

const POSTGRES_CAPABILITIES: SessionCapabilities = {
  atomic: true,
  isolated: true,
};

function createGuardedOperatorSession<TRaw, TOrigin extends "engine" | "adopted">(
  raw: TRaw,
  origin: TOrigin,
  isClosed: () => boolean,
): OperatorSession<TRaw, TOrigin> {
  return {
    capabilities: POSTGRES_CAPABILITIES,
    origin,
    get raw(): TRaw {
      if (isClosed()) {
        throw new SessionClosedError();
      }
      return raw;
    },
  };
}

export interface SqlStorageDriver<TRaw>
  extends BackendStorageDriver<TRaw, PgTopicCursor> {
  /**
   * Sweep expired archive rows, freed idempotency keys, topic records/attempts,
   * and dead letters according to this driver's `retention` policy.
   */
  runGarbageCollection(batchSize?: number): Promise<number>;
}

function startPeriodicSqlGc(
  clock: RuntimeClock,
  intervalSeconds: number | null,
  sweep: () => Promise<number>,
  onError?: (error: unknown) => void,
): () => void {
  if (intervalSeconds === null || intervalSeconds <= 0) {
    return () => undefined;
  }
  const intervalMs = intervalSeconds * MS_PER_SECOND;
  let stopped = false;
  let timer: ClockTimerHandle | null = null;

  const scheduleNext = () => {
    if (stopped) return;
    timer = clock.setTimeout(() => {
      timer = null;
      if (stopped) return;
      void sweep()
        .catch((err) => {
          onError?.(err);
        })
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

export function createSqlStorageDriver<TRaw>(
  baseTransport: SqlTransport<TRaw>,
  schemaName = "workflows",
  retention: ResolvedPostgresRetentionPolicy = resolvePostgresRetentionPolicy(undefined),
  clock: RuntimeClock = SYSTEM_CLOCK,
  reconcileIntervalMs: number | null = null,
  gc?: PostgresGcConfig,
): SqlStorageDriver<TRaw> {
  const channels = new ChannelNames(schemaName);
  const transport = clock.isVirtual
    ? onVirtualTime(baseTransport, clock, schemaName, (channel) =>
        channels.isWorkChannel(channel),
      )
    : baseTransport;
  const { ctx, reconcile } = createBackendContext(
    transport,
    clock,
    schemaName,
    retention,
    reconcileIntervalMs,
  );
  const backend = createBackend(ctx, clock);
  reconcile.setOnReap(() => backend.reapLostWorkers());

  const defaultBatchSize = gc?.batchSize ?? DEFAULT_GC_BATCH_SIZE;
  const runGarbageCollection = (batchSize = defaultBatchSize): Promise<number> =>
    sweepPostgresExpiredRows(
      ctx.transport,
      ctx.schemaName,
      ctx.retention,
      batchSize,
    );
  const stopGc = startPeriodicSqlGc(
    clock,
    gc?.intervalSeconds ?? null,
    () => runGarbageCollection(defaultBatchSize),
    gc?.onError,
  );
  ctx.onCloseCallbacks.add(stopGc);

  return {
    [STORAGE_BACKEND_SYMBOL]: backend,

    runGarbageCollection,

    async session<R>(
      fn: (session: OperatorSession<TRaw, "engine">) => Promise<R>,
    ): Promise<R> {
      return transport.session(async (raw) => {
        let closed = false;
        const opSession = createGuardedOperatorSession(
          raw,
          "engine",
          () => closed,
        );
        try {
          return await fn(opSession);
        } finally {
          closed = true;
        }
      });
    },

    adoptSession(raw: TRaw): OperatorSession<TRaw, "adopted"> {
      return {
        capabilities: POSTGRES_CAPABILITIES,
        origin: "adopted",
        raw,
      };
    },

    async ensureSchema(session?: OperatorSession<TRaw>): Promise<void> {
      await backend.ensureSchema(session?.raw);
    },

    async close(): Promise<void> {
      await backend.close?.();
    },
  };
}
