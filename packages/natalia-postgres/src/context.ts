import { createHash } from "node:crypto";
import type {
  EngineWakeupEvent,
  RuntimeClock,
  TargetEvent,
  TopicEvent,
} from "natalia/driver";
import type { SqlExecutor, SqlTransport } from "./sql-transport";
import { TableNaming, type TableNameOverrides } from "./table-names";

const ENGINE_CHANNEL_HASH_LENGTH = 8;
const SCHEMA_TAG_HASH_LENGTH = 6;
const ABORT_PREFIX = "abort:";
const SIGTERM_PREFIX = "sigterm:";
const INBOX_PREFIX = "inbox:";
const DELETED_PREFIX = "deleted:";
const SKIPPED_PREFIX = "skipped:";

export type RequestChannelPrefix =
  | "ntr"
  | "ntrs"
  | "ntra"
  | "ntrc"
  | "ntrcs"
  | "ntrca";

/** Decode a PostgreSQL engine-channel `NOTIFY` payload into a typed backend event. */
export function decodeEngineWakeup(payload: string): EngineWakeupEvent {
  if (payload === "") return { kind: "resync" };
  if (payload.startsWith(ABORT_PREFIX)) {
    const workflowId = payload.slice(payload.lastIndexOf(":") + 1);
    if (workflowId) return { kind: "abort", workflowId };
  } else if (payload.startsWith(SIGTERM_PREFIX)) {
    const workflowId = payload.slice(payload.lastIndexOf(":") + 1);
    if (workflowId) return { kind: "sigterm", workflowId };
  } else if (payload.startsWith(INBOX_PREFIX)) {
    const workflowId = payload.slice(payload.lastIndexOf(":") + 1);
    if (workflowId) return { kind: "inbox", workflowId };
  }
  return { kind: "wake" };
}

/** Decode a PostgreSQL entity-targeted `NOTIFY` payload into a typed `TargetEvent`. */
export function decodeTargetEvent(payload: string): TargetEvent {
  return payload === ""
    ? { kind: "resync" }
    : { kind: "target", id: payload };
}

/** Decode a PostgreSQL topic-channel `NOTIFY` payload into a typed `TopicEvent`. */
export function decodeTopicEvent(payload: string): TopicEvent {
  if (payload === "") return { kind: "resync" };
  if (payload.startsWith(DELETED_PREFIX)) {
    const consumerName = payload.slice(DELETED_PREFIX.length);
    if (consumerName) return { kind: "deleted", consumerName };
  } else if (payload.startsWith(INBOX_PREFIX)) {
    const consumerName = payload.slice(INBOX_PREFIX.length);
    if (consumerName) return { kind: "inbox", consumerName };
  } else if (payload.startsWith(SKIPPED_PREFIX)) {
    const consumerName = payload.slice(SKIPPED_PREFIX.length);
    if (consumerName) return { kind: "skipped", consumerName };
  }
  return { kind: "wake" };
}

/** LISTEN/NOTIFY channel names, unique to one schema. */
export class ChannelNames {
  /** Announces newly started workflows to engines. */
  readonly engine: string;
  private readonly schemaTag: string;

  constructor(
    schemaName: string,
    private readonly naming: TableNaming,
  ) {
    const hash = createHash("sha256").update(schemaName).digest("hex");
    this.engine = `nt_eng_${hash.slice(0, ENGINE_CHANNEL_HASH_LENGTH)}`;
    this.schemaTag = hash.slice(0, SCHEMA_TAG_HASH_LENGTH);
  }

  workflowSettlement(definitionName: string): string {
    return `nt_${this.schemaTag}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  workflowWatch(definitionName: string): string {
    return `ntw_${this.schemaTag}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  workflowChannelMessage(definitionName: string): string {
    return `ntc_${this.schemaTag}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  request(prefix: RequestChannelPrefix, requestName: string): string {
    return `${prefix}_${this.schemaTag}_${this.naming.requestTableNames(requestName).base}`;
  }

  queue(queueName: string): string {
    return `ntq_${this.schemaTag}_${this.naming.queueTableNames(queueName).base}`;
  }

  topic(topicName: string): string {
    return `ntt_${this.schemaTag}_${this.naming.topicTableNames(topicName).base}`;
  }

  schedule(scheduleName: string): string {
    return `nts_${this.schemaTag}_${this.naming.scheduleTableNames(scheduleName).base}`;
  }

  /** Announces that lost workers were reaped: every subscriber looks again. */
  get workers(): string {
    return `ntk_${this.schemaTag}`;
  }

  /**
   * Whether `channel` wakes a pump that claims eligible work (engine, queue,
   * request, request compensation, schedule or topic), whatever its payload.
   */
  isWorkChannel(channel: string): boolean {
    if (channel === this.engine) return true;
    const prefix = channel.split("_", 1)[0];
    return (
      ["ntq", "ntr", "ntrc", "nts", "ntt"].includes(prefix ?? "") &&
      channel.startsWith(`${prefix}_${this.schemaTag}_`)
    );
  }
}

/** What every part of the backend needs to reach the database. */
export interface BackendContext<TRaw> {
  readonly transport: SqlTransport<TRaw>;
  readonly clock: RuntimeClock;
  readonly schemaName: string;
  readonly naming: TableNaming;
  readonly channels: ChannelNames;
  /** Request definitions registered by the clients and engines of this backend. */
  readonly requestNames: Set<string>;
  /** Cleanup callbacks invoked when the driver closes. */
  readonly onCloseCallbacks: Set<() => void>;
  /** The executor of an operator session, or the transport when `raw` is absent. */
  execFor(raw?: TRaw): SqlExecutor;
  /**
   * The executor of an operator session, or the transport's reader when `raw`
   * is absent: for operator reads, which may be slow.
   */
  readFor(raw?: TRaw): SqlExecutor;
  /**
   * Run `fn` atomically: inside the operator session's own transaction when
   * `raw` is given, else in a transaction of its own.
   */
  atomic<R>(raw: TRaw | undefined, fn: (exec: SqlExecutor) => Promise<R>): Promise<R>;
}

export interface ReconcileController {
  setOnReap(fn: () => Promise<number>): void;
}

export function createBackendContext<TRaw>(
  baseTransport: SqlTransport<TRaw>,
  clock: RuntimeClock,
  schemaName: string,
  tableNames: TableNameOverrides = {},
  reconcileIntervalMs: number | null = null,
): { readonly ctx: BackendContext<TRaw>; readonly reconcile: ReconcileController } {
  const naming = new TableNaming(tableNames);
  const channels = new ChannelNames(schemaName, naming);
  const effectiveReconcileMs =
    clock.isVirtual || reconcileIntervalMs === null || reconcileIntervalMs <= 0
      ? null
      : reconcileIntervalMs;
  const { transport, reconcile } = withReapAndReconciliation(
    baseTransport,
    channels,
    effectiveReconcileMs,
  );
  const onCloseCallbacks = new Set<() => void>();
  const ctx: BackendContext<TRaw> = {
    transport,
    clock,
    schemaName,
    naming,
    channels,
    requestNames: new Set(),
    onCloseCallbacks,
    execFor: (raw) =>
      raw !== undefined ? transport.executorFromRaw(raw) : transport,
    readFor: (raw) =>
      raw !== undefined ? transport.executorFromRaw(raw) : transport.reader,
    atomic: (raw, fn) =>
      raw !== undefined
        ? fn(transport.executorFromRaw(raw))
        : transport.transaction((_raw, tx) => fn(tx)),
  };
  return { ctx, reconcile };
}

/**
 * Wrap `transport` so every subscriber receives an empty-payload resync when:
 * 1. Lost workers are reaped by any driver on the store (`channels.workers`).
 * 2. The driver's own background reconciliation cadence fires (when enabled
 *    and at least one subscriber is active), reaping crashed peer workers
 *    before waking subscribers.
 */
function withReapAndReconciliation<TRaw>(
  transport: SqlTransport<TRaw>,
  channels: ChannelNames,
  reconcileIntervalMs: number | null,
): { readonly transport: SqlTransport<TRaw>; readonly reconcile: ReconcileController } {
  const subscribers = new Map<(payload: string) => void, boolean>();
  let listening: Promise<unknown> | null = null;
  let closed = false;
  let reconcileAbort: AbortController | null = null;
  let onReap: (() => Promise<number>) | null = null;

  const hasWorkSubscriber = (): boolean => {
    for (const isWork of subscribers.values()) {
      if (isWork) return true;
    }
    return false;
  };

  const stopReconcileLoop = (): void => {
    if (!reconcileAbort) return;
    reconcileAbort.abort();
    reconcileAbort = null;
  };

  const startReconcileLoop = (): void => {
    if (
      closed ||
      reconcileAbort !== null ||
      reconcileIntervalMs === null ||
      subscribers.size === 0
    ) {
      return;
    }
    const loopAbort = new AbortController();
    reconcileAbort = loopAbort;
    void (async () => {
      while (!loopAbort.signal.aborted && !closed && subscribers.size > 0) {
        if (!(await sleepUnref(reconcileIntervalMs, loopAbort.signal))) return;
        if (loopAbort.signal.aborted || closed || subscribers.size === 0) return;
        if (onReap && hasWorkSubscriber()) {
          await onReap().catch(() => undefined);
        }
        if (loopAbort.signal.aborted || closed || subscribers.size === 0) return;
        for (const callback of [...subscribers.keys()]) callback("");
      }
    })().finally(() => {
      if (reconcileAbort === loopAbort) reconcileAbort = null;
    });
  };

  const listenForReaps = () => {
    listening ??= transport
      .listen(channels.workers, (payload) => {
        // An empty payload is the transport's own resync, which reaches
        // every subscriber already.
        if (payload === "") return;
        for (const callback of [...subscribers.keys()]) callback("");
      })
      .catch((err: unknown) => {
        listening = null;
        throw err;
      });
    return listening;
  };

  const wrapped: SqlTransport<TRaw> = {
    query: (sql, params) => transport.query(sql, params),
    execMulti: (sql) => transport.execMulti(sql),
    transaction: (fn) => transport.transaction(fn),
    session: (fn) => transport.session(fn),
    reader: transport.reader,
    executorFromRaw: (raw) => transport.executorFromRaw(raw),
    acquireAdvisoryLock: (namespace, key, onLost) =>
      transport.acquireAdvisoryLock(namespace, key, onLost),
    async close() {
      closed = true;
      stopReconcileLoop();
      subscribers.clear();
      await transport.close();
    },
    async listen(channel, callback) {
      await listenForReaps();
      const unlisten = await transport.listen(channel, callback);
      subscribers.set(callback, channels.isWorkChannel(channel));
      startReconcileLoop();
      return async () => {
        subscribers.delete(callback);
        if (subscribers.size === 0) stopReconcileLoop();
        await unlisten();
      };
    },
  };

  return {
    transport: wrapped,
    reconcile: {
      setOnReap: (fn) => {
        onReap = fn;
      },
    },
  };
}

/** Sleep `ms` unless `signal` aborts first; returns whether the timer elapsed. */
function sleepUnref(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
