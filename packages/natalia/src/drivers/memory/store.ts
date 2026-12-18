import { randomUUID } from "node:crypto";
import { SYSTEM_CLOCK, type RuntimeClock } from "../../internal/clock";
import { SessionClosedError } from "../../internal/errors";
import {
  evaluatePredicateInMemory,
  projectRowFields,
  sortRowsInMemory,
} from "../../internal/predicate-eval";
import type {
  BackendQuerySpec,
  EngineWakeupEvent,
  ScheduleCreateRecordInput,
  ScheduleCreateRecordResult,
  WorkflowOutboundCommand,
  WorkflowStartRecordInput,
  WorkflowStartRecordResult,
} from "../../internal/storage-backend";
import type {
  Predicate,
  SearchSort,
  WhereTemplateRecord,
} from "../../types";

const WORKER_ID_SUFFIX_LENGTH = 8;
/** Timestamps at or beyond this are "parked forever" and never get a wake timer. */
const FAR_FUTURE_THRESHOLD_MS = Date.UTC(9000, 0, 1);

// =============================================================================
// MEMORY RETENTION POLICY
// =============================================================================

/** Retention duration in seconds for the in-memory driver, or `null` to keep forever. */
export type MemoryRetentionValue = number | null;

/** Retention durations by entity category for the in-memory driver (seconds, or `null` = forever). */
export interface MemoryRetentionPolicy {
  readonly workflows?: MemoryRetentionValue;
  readonly requests?: MemoryRetentionValue;
  readonly queues?: MemoryRetentionValue;
  readonly deadLetters?: MemoryRetentionValue;
  readonly topics?: MemoryRetentionValue;
  readonly schedules?: MemoryRetentionValue;
}

/**
 * In-memory driver retention configuration:
 * - A scalar duration sets `workflows`, `requests`, `queues`, `topics`, and
 *   `schedules` while keeping `deadLetters` indefinitely.
 * - An object configures each category independently.
 */
export type MemoryRetentionConfig = MemoryRetentionValue | MemoryRetentionPolicy;

export interface ResolvedMemoryRetentionPolicy {
  readonly workflows: MemoryRetentionValue;
  readonly requests: MemoryRetentionValue;
  readonly queues: MemoryRetentionValue;
  readonly deadLetters: MemoryRetentionValue;
  readonly topics: MemoryRetentionValue;
  readonly schedules: MemoryRetentionValue;
}

function validateMemoryRetentionValue(value: unknown, label: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number (seconds) or null`);
  }
}

export function resolveMemoryRetentionPolicy(
  config: MemoryRetentionConfig | undefined,
): ResolvedMemoryRetentionPolicy {
  if (config === undefined || config === null) {
    return {
      workflows: null,
      requests: null,
      queues: null,
      deadLetters: null,
      topics: null,
      schedules: null,
    };
  }
  if (typeof config === "number") {
    validateMemoryRetentionValue(config, "Retention");
    return {
      workflows: config,
      requests: config,
      queues: config,
      deadLetters: null,
      topics: config,
      schedules: config,
    };
  }
  validateMemoryRetentionValue(config.workflows, "Workflow retention");
  validateMemoryRetentionValue(config.requests, "Request retention");
  validateMemoryRetentionValue(config.queues, "Queue retention");
  validateMemoryRetentionValue(config.deadLetters, "Dead-letter retention");
  validateMemoryRetentionValue(config.topics, "Topic retention");
  validateMemoryRetentionValue(config.schedules, "Schedule retention");
  return {
    workflows: config.workflows ?? null,
    requests: config.requests ?? null,
    queues: config.queues ?? null,
    deadLetters: config.deadLetters ?? null,
    topics: config.topics ?? null,
    schedules: config.schedules ?? null,
  };
}

// =============================================================================
// MEMORY TRANSACTION — the adoptable raw session handle (`TRaw`)
// =============================================================================

/**
 * Raw transaction handle of the in-memory driver. Obtained from
 * `driver.transaction(async (tx) => ...)` and accepted by `client.adoptSession(tx)`.
 */
export interface MemoryTransaction {
  readonly kind: "natalia.memoryTransaction";
  readonly id: number;
}

type PendingNotification =
  | { readonly channel: string; readonly workerFreed: false; readonly event: unknown }
  | { readonly channel: string; readonly workerFreed: true };

interface SubscriptionEntry {
  readonly deliver: (event: unknown) => void;
  readonly onWorkerFreed?: () => void;
}

interface OpenTransaction {
  readonly handle: MemoryTransaction;
  readonly snapshot: Map<string, unknown>;
  readonly pendingNotifications: PendingNotification[];
  readonly done: Promise<void>;
  readonly release: () => void;
}

// =============================================================================
// CROSS-DOMAIN LINKS
//
// The backend is split into domain modules (workflows, requests, messaging).
// Each module owns its tables privately and registers the few synchronous
// operations other domains need here. A link must never await.
// =============================================================================

type OutboundOf<K extends WorkflowOutboundCommand["kind"]> = Extract<
  WorkflowOutboundCommand,
  { readonly kind: K }
>;

export interface MemoryLinks {
  // --- owned by the workflows module ---
  /** Idempotent root workflow start (same semantics as `startWorkflow`). */
  startWorkflowRecord(input: WorkflowStartRecordInput): WorkflowStartRecordResult;
  /**
   * Make a parked root workflow claimable now (`wake_at = now` when it is
   * `running` with no lease owner) and announce a wake event to engines.
   */
  wakeWorkflow(definitionName: string, workflowId: string): void;
  /** Resolve a root workflow id (live or archived) from an id or idempotency key. */
  resolveWorkflowId(
    definitionName: string,
    key: { readonly id?: string; readonly idempotencyKey?: string },
  ): string | undefined;

  // --- owned by the requests module ---
  /**
   * Cancel every live request owned by the root workflow `workflowId` as
   * `workflow_ended` and notify its handler to abort.
   */
  cancelRequestsOwnedBy(workflowId: string, finishedAt: Date): void;

  // --- owned by the messaging module ---
  enqueueQueueMessage(cmd: OutboundOf<"queue_enqueue">): void;
  publishTopicRecord(cmd: OutboundOf<"topic_publish">): void;
  createScheduleRecord(input: ScheduleCreateRecordInput): ScheduleCreateRecordResult;
  pauseScheduleRecord(scheduleName: string, idempotencyKey: string): void;
  resumeScheduleRecord(
    scheduleName: string,
    idempotencyKey: string,
    nextTickAt?: Date | null,
  ): void;
  deleteScheduleRecord(scheduleName: string, idempotencyKey: string): void;
}

// =============================================================================
// MEMORY STORE
// =============================================================================

/**
 * Shared state container of the in-memory storage backend.
 *
 * - All table state lives in `state(key, init)` slots and must be plain,
 *   structured-cloneable data (objects, arrays, `Map`, `Set`, `Date`,
 *   primitives): transactions roll back by restoring a `structuredClone`.
 * - Every backend method starts with `await store.enter(raw)` and then runs
 *   synchronously to completion, which makes each method atomic.
 * - Notifications mirror PostgreSQL `LISTEN`/`NOTIFY`: delivered asynchronously,
 *   and only after the surrounding transaction commits.
 */
export class MemoryStore {
  readonly clock: RuntimeClock;
  readonly retention: ResolvedMemoryRetentionPolicy;
  readonly links: Partial<MemoryLinks> = {};

  private data = new Map<string, unknown>();
  private readonly subscribers = new Map<string, Set<SubscriptionEntry>>();
  private openTx: OpenTransaction | null = null;
  private nextTxId = 1;
  private closed = false;
  private activity = 0;

  constructor(
    clock: RuntimeClock = SYSTEM_CLOCK,
    retention: ResolvedMemoryRetentionPolicy = resolveMemoryRetentionPolicy(undefined),
  ) {
    this.clock = clock;
    this.retention = retention;
  }

  // --- time & ids ------------------------------------------------------------

  nowMs(): number {
    return this.clock.now();
  }

  now(): Date {
    return new Date(this.clock.now());
  }

  newId(): string {
    return randomUUID();
  }

  /**
   * Monotonic integer sequence scoped to `name` (rolls back with the
   * surrounding transaction). First value is 1.
   */
  nextSeq(name: string): number {
    const seqs = this.state("__sequences", () => new Map<string, number>())();
    const next = (seqs.get(name) ?? 0) + 1;
    seqs.set(name, next);
    return next;
  }

  // --- table state -----------------------------------------------------------

  /**
   * Declare a state slot. Returns an accessor that must be called on every use
   * (never cache its result across calls: a rollback replaces the object).
   */
  state<T>(key: string, init: () => T): () => T {
    return () => {
      let value = this.data.get(key) as T | undefined;
      if (value === undefined) {
        value = init();
        this.data.set(key, value);
      }
      return value;
    };
  }

  /** Return every initialized state slot whose key starts with `prefix`. */
  statesByPrefix<T>(prefix: string): T[] {
    const out: T[] = [];
    for (const [key, value] of this.data) {
      if (key.startsWith(prefix)) {
        out.push(value as T);
      }
    }
    return out;
  }

  /** Link accessor that fails loudly when the owning module is not wired. */
  link<K extends keyof MemoryLinks>(name: K): MemoryLinks[K] {
    const fn = this.links[name];
    if (!fn) {
      throw new Error(`Memory backend link "${name}" is not registered`);
    }
    return fn as MemoryLinks[K];
  }

  // --- transactions ----------------------------------------------------------

  /**
   * Gate every backend method: resolves immediately unless another operator
   * transaction is open, in which case it waits for that transaction to end.
   * Pass the method's `raw` handle so calls made inside the transaction proceed.
   */
  async enter(raw?: MemoryTransaction): Promise<void> {
    this.activity += 1;
    if (raw !== undefined) {
      if (this.openTx?.handle !== raw) {
        throw new SessionClosedError();
      }
      return;
    }
    while (this.openTx) {
      await this.openTx.done;
    }
  }

  async transaction<R>(fn: (tx: MemoryTransaction) => Promise<R>): Promise<R> {
    while (this.openTx) {
      await this.openTx.done;
    }
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tx: OpenTransaction = {
      handle: { kind: "natalia.memoryTransaction", id: this.nextTxId++ },
      snapshot: structuredClone(this.data),
      pendingNotifications: [],
      done,
      release,
    };
    this.openTx = tx;
    try {
      const result = await fn(tx.handle);
      this.openTx = null;
      for (const n of tx.pendingNotifications) {
        if (n.workerFreed) this.deliverWorkerFreed(n.channel);
        else this.deliver(n.channel, n.event);
      }
      return result;
    } catch (err) {
      this.data = tx.snapshot;
      this.openTx = null;
      throw err;
    } finally {
      tx.release();
    }
  }

  // --- introspection for test harnesses ---------------------------------------

  /** Counter that moves whenever a backend method runs or a notification fires. */
  activityCount(): number {
    return this.activity;
  }

  /** Deep copy of all table state. */
  exportData(): Map<string, unknown> {
    return structuredClone(this.data);
  }

  /** Replace all table state with a copy of `data` (from `exportData`). */
  importData(data: Map<string, unknown>): void {
    this.data = structuredClone(data);
  }

  // --- workers ---------------------------------------------------------------

  /**
   * Registered workers, and whether each is still alive. Registrations are
   * not table state: a transaction rolling back leaves them as they are.
   */
  private readonly workers = new Map<string, { alive: boolean }>();

  registerWorker(): string {
    const id = `worker-${randomUUID().slice(0, WORKER_ID_SUFFIX_LENGTH)}`;
    this.workers.set(id, { alive: true });
    return id;
  }

  /** Whether `owner` is a registered worker: what it claimed is still its own. */
  holds(owner: string | null): boolean {
    return owner !== null && this.workers.has(owner);
  }

  /** Mark a worker gone, as a dying process does; it stays until reaped. */
  abandonWorker(id: string): void {
    const worker = this.workers.get(id);
    if (worker) worker.alive = false;
  }

  releaseWorker(id: string): void {
    if (this.workers.delete(id)) this.wakeOnWorkerFreed();
  }

  /** Remove the workers that are gone; returns how many. */
  reapLostWorkers(): number {
    let reaped = 0;
    for (const [id, worker] of this.workers) {
      if (worker.alive) continue;
      this.workers.delete(id);
      reaped++;
    }
    if (reaped > 0) this.wakeOnWorkerFreed();
    return reaped;
  }

  /** Wake subscribers whose work or watches may be affected when a worker releases or is reaped. */
  private wakeOnWorkerFreed(): void {
    for (const channel of [...this.subscribers.keys()]) {
      if (this.openTx) {
        this.openTx.pendingNotifications.push({ channel, workerFreed: true });
      } else {
        this.deliverWorkerFreed(channel);
      }
    }
  }

  // --- notifications ---------------------------------------------------------

  async subscribe<TEvent>(
    channel: MemoryChannel<TEvent>,
    callback: (event: TEvent) => void,
    onWorkerFreed?: () => void,
  ): Promise<() => Promise<void>> {
    let subs = this.subscribers.get(channel);
    if (!subs) {
      subs = new Set();
      this.subscribers.set(channel, subs);
    }
    const entry: SubscriptionEntry = {
      deliver: (event) => callback(event as TEvent),
      onWorkerFreed,
    };
    subs.add(entry);
    return async () => {
      subs.delete(entry);
    };
  }

  subscribeWake(
    channel: MemoryChannel<undefined>,
    callback: () => void,
  ): Promise<() => Promise<void>> {
    return this.subscribe(channel, () => callback(), callback);
  }

  subscribeTarget(
    channel: MemoryChannel<string>,
    targetId: string | undefined,
    callback: () => void,
  ): Promise<() => Promise<void>> {
    return this.subscribe(
      channel,
      (id) => {
        if (targetId === undefined || id === targetId) callback();
      },
      callback,
    );
  }

  notify<TEvent>(channel: MemoryChannel<TEvent>, event: TEvent): void {
    if (this.openTx) {
      this.openTx.pendingNotifications.push({
        channel,
        workerFreed: false,
        event,
      });
      return;
    }
    this.deliver(channel, event);
  }

  /**
   * Notify `channel` once the clock reaches `when` (a row becoming eligible in
   * the future: workflow `wake_at`, retry backoff, queue delay, schedule tick).
   *
   * Only virtual clocks get a timer here; under the system clock workers
   * schedule their own due timers from `nextDueAt`.
   */
  notifyAt<TEvent>(
    when: Date | null | undefined,
    channel: MemoryChannel<TEvent>,
    event: TEvent,
  ): void {
    if (!when || !this.clock.isVirtual) return;
    const atMs = when.getTime();
    if (atMs >= FAR_FUTURE_THRESHOLD_MS) return;
    this.clock.setTimeout(
      () => {
        if (!this.closed) this.deliver(channel, event);
      },
      Math.max(0, atMs - this.clock.now()),
    );
  }

  private deliver(channel: string, event: unknown): void {
    this.activity += 1;
    queueMicrotask(() => {
      if (this.closed) return;
      this.activity += 1;
      const subs = this.subscribers.get(channel);
      if (!subs) return;
      for (const entry of [...subs]) {
        entry.deliver(event);
      }
    });
  }

  private deliverWorkerFreed(channel: string): void {
    this.activity += 1;
    queueMicrotask(() => {
      if (this.closed) return;
      this.activity += 1;
      const subs = this.subscribers.get(channel);
      if (!subs) return;
      for (const entry of [...subs]) {
        entry.onWorkerFreed?.();
      }
    });
  }

  close(): void {
    this.closed = true;
    this.subscribers.clear();
  }
}

// =============================================================================
// SHARED HELPERS FOR DOMAIN MODULES
// =============================================================================

export type MemoryTopicChannelEvent =
  | { readonly kind: "wake" }
  | {
      readonly kind: "inbox" | "skipped" | "deleted";
      readonly consumerName: string;
    };

/** Channel name branded with the event type carried by `store.notify` / `store.subscribe`. */
export type MemoryChannel<TEvent> = string & {
  readonly __memoryChannelEvent?: TEvent;
};

export const MEMORY_EVENTS = {
  engineWake: { kind: "wake" } as EngineWakeupEvent,
} as const;

/** Notification channel names shared across domain modules. */
export const MEMORY_CHANNELS = {
  engine: "engine" as MemoryChannel<EngineWakeupEvent>,
  workflowSettlement: (definitionName: string) =>
    `wf_settled:${definitionName}` as MemoryChannel<string>,
  workflowWatch: (rootDefinitionName: string) =>
    `wf_watch:${rootDefinitionName}` as MemoryChannel<string>,
  workflowChannel: (rootDefinitionName: string) =>
    `wf_channel:${rootDefinitionName}` as MemoryChannel<string>,
  request: (requestName: string) =>
    `req:${requestName}` as MemoryChannel<undefined>,
  requestSettlement: (requestName: string) =>
    `req_settled:${requestName}` as MemoryChannel<string>,
  requestAbort: (requestName: string) =>
    `req_abort:${requestName}` as MemoryChannel<string>,
  requestComp: (requestName: string) =>
    `req_comp:${requestName}` as MemoryChannel<undefined>,
  requestCompSettlement: (requestName: string) =>
    `req_comp_settled:${requestName}` as MemoryChannel<string>,
  requestCompAbort: (requestName: string) =>
    `req_comp_abort:${requestName}` as MemoryChannel<string>,
  queue: (queueName: string) => `queue:${queueName}` as MemoryChannel<undefined>,
  topic: (topicName: string) =>
    `topic:${topicName}` as MemoryChannel<MemoryTopicChannelEvent>,
  schedule: (scheduleName: string) =>
    `schedule:${scheduleName}` as MemoryChannel<undefined>,
} as const;

/**
 * JSONB round-trip: what a value looks like after being stored in and read
 * back from a `jsonb` column (`undefined` stays `undefined`, i.e. SQL NULL).
 * Use for every user-supplied payload on write so stored rows never alias
 * caller-owned objects.
 */
export function jsonClone<T>(value: T): T {
  if (value === undefined) return value;
  const encoded = JSON.stringify(value);
  return encoded === undefined ? (undefined as T) : (JSON.parse(encoded) as T);
}

/** Apply `where` → `sort` → `limit` of a backend query to mapped public rows. */
export function queryRows<TRow>(
  rows: readonly TRow[],
  spec: BackendQuerySpec,
  defaultSort?: (a: TRow, b: TRow) => number,
): TRow[] {
  let out = rows.filter((row) => evaluatePredicateInMemory(row, spec.where));
  if (spec.sort && spec.sort.length > 0) {
    out = sortRowsInMemory(
      out,
      spec.sort as readonly SearchSort<WhereTemplateRecord>[],
    );
  } else if (defaultSort) {
    out = [...out].sort(defaultSort);
  }
  if (spec.limit !== undefined) {
    out = out.slice(0, Math.max(0, spec.limit));
  }
  return out;
}

export function countRows(
  rows: readonly unknown[],
  where?: Predicate | true,
): number {
  let n = 0;
  for (const row of rows) {
    if (evaluatePredicateInMemory(row, where)) n++;
  }
  return n;
}

export function projectRow<TRow extends object>(
  row: TRow,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<TRow> {
  return projectRowFields(row as TRow & Record<string, unknown>, fields);
}
