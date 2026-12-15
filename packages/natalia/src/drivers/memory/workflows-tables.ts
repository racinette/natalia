import type {
  CompensationBlockRow,
  CompensationBlockStatus,
  CompensationId,
  HaltRecord,
  HaltStatus,
  WorkflowId,
  WorkflowRow,
  WorkflowStatus,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "../../types";
import { jsonClone, type MemoryStore } from "./store";

// =============================================================================
// ROW SHAPES — one interface per PostgreSQL table of a root workflow definition
// (see `buildWorkflowDdl`). JSONB columns hold `undefined` for SQL NULL.
// =============================================================================

export interface StoredError {
  type: string | null;
  code?: string | null;
  message: string | null;
  details: unknown;
}

/** The replay state every instance (root, child, compensation block) carries. */
export interface InstanceState {
  lastSeq: number;
  attributes: Record<string, unknown>;
  events: Record<string, boolean>;
  patches: Record<string, boolean>;
}

export type Archived<T> = T & { finishedAt: Date };

export interface RootLiveRow extends InstanceState {
  id: string;
  idempotencyKey: string;
  status: "pending" | "running" | "halted";
  sigtermRequested: boolean;
  leaseOwner: string | null;
  leaseEpoch: number;
  leaseExpiresAt: Date | null;
  wakeAt: Date | null;
  /** A wake arrived while the workflow was leased; honoured when the lease is released. */
  wakeRequested: boolean;
  seed: string | null;
  args: unknown;
  metadata: unknown;
  createdAt: Date;
  startedAt: Date | null;
  scheduledAt: Date | null;
  deadlineAt: Date | null;
}

export interface RootArchiveRow {
  finishedAt: Date;
  id: string;
  idempotencyKey: string;
  status: WorkflowTerminalStatus;
  result: unknown;
  resultDefined: boolean;
  error: StoredError | null;
  terminationReason: WorkflowTerminationReason | null;
  seed: string | null;
  args: unknown;
  metadata: unknown;
  attributes: Record<string, unknown>;
  events: Record<string, boolean>;
  patches: Record<string, boolean>;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  failedAt: Date | null;
  terminatedAt: Date | null;
  scheduledAt: Date | null;
  deadlineAt: Date | null;
}

export interface ChildRow extends InstanceState {
  id: string;
  parentId: string;
  parentIsComp: boolean;
  childSlot: string;
  definitionName: string;
  status: WorkflowStatus;
  seed: string | null;
  args: unknown;
  metadata: unknown;
  result: unknown;
  resultDefined: boolean;
  error: StoredError | null;
  terminationReason: WorkflowTerminationReason | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  failedAt: Date | null;
  terminatedAt: Date | null;
  scheduledAt: Date | null;
  deadlineAt: Date | null;
}

export interface CompRow extends InstanceState {
  id: string;
  workflowId: string;
  stepName: string;
  status: CompensationBlockStatus;
  args: unknown;
  result: unknown;
  resultDefined: boolean;
  info: unknown;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  haltedAt: Date | null;
  skippedAt: Date | null;
}

export interface HaltRow {
  id: number;
  workflowId: string;
  compId: string | null;
  afterStepId: number | null;
  status: HaltStatus;
  errorType: string | null;
  errorMessage: string | null;
  errorStacktrace: string | null;
  errorDetails: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface EventRow {
  seq: number;
  kind: string;
  slot: string | null;
  payload: unknown;
  createdAt: Date;
}

export interface LinkRow {
  workflowId: string;
  slot: string;
  targetDefinitionName: string;
  targetIdempotencyKey: string;
  targetWorkflowId: string;
  createdAt: Date;
}

export interface ChannelMessageRow {
  seq: number;
  channel: string;
  payload: unknown;
}

/** All tables of one root workflow definition. */
export interface WorkflowTables {
  live: Map<string, RootLiveRow>;
  archive: Map<string, RootArchiveRow>;
  /**
   * `idempotency_key` → root id across live and archive. A key is never
   * reused while a live or archived row holds it, so one entry is exact.
   */
  idByKey: Map<string, string>;
  /** Events of roots, children, and compensation blocks, keyed by instance id. */
  eventsLive: Map<string, EventRow[]>;
  eventsArchive: Map<string, Archived<EventRow>[]>;
  childrenLive: Map<string, ChildRow>;
  childrenArchive: Map<string, Archived<ChildRow>>;
  linksLive: LinkRow[];
  linksArchive: Archived<LinkRow>[];
  compLive: Map<string, CompRow>;
  compArchive: Map<string, Archived<CompRow>>;
  haltsLive: HaltRow[];
  haltsArchive: Archived<HaltRow>[];
  /** Unconsumed channel messages keyed by target instance id, in `seq` order. */
  channels: Map<string, ChannelMessageRow[]>;
  /** Signals left for held root workflows, keyed by root id, in arrival order. */
  inbox: Map<string, InboxEntry[]>;
}

/** A compensation block to settle as skipped, as an operator asked. */
export interface CompSkip {
  readonly compId: string;
  readonly stepName: string;
  readonly result: unknown;
  readonly resultDefined: boolean;
}

/** A signal left for the owner of a root workflow to apply. */
export type InboxEntry =
  | { readonly kind: "sigterm" }
  | { readonly kind: "sigkill" }
  | { readonly kind: "comp_skip"; readonly skip: CompSkip };

export function workflowTables(
  store: MemoryStore,
  definitionName: string,
): WorkflowTables {
  return store.state<WorkflowTables>(`wf:${definitionName}`, () => ({
    live: new Map(),
    archive: new Map(),
    idByKey: new Map(),
    eventsLive: new Map(),
    eventsArchive: new Map(),
    childrenLive: new Map(),
    childrenArchive: new Map(),
    linksLive: [],
    linksArchive: [],
    compLive: new Map(),
    compArchive: new Map(),
    haltsLive: [],
    haltsArchive: [],
    channels: new Map(),
    inbox: new Map(),
  }))();
}

// =============================================================================
// VALUE HELPERS
// =============================================================================

export function copyDate(value: Date | null): Date | null {
  return value ? new Date(value) : null;
}

/** `decodeSettledResult`: `null` until settled, then the stored value. */
export function settledResult(result: unknown, resultDefined: boolean): unknown {
  return resultDefined ? result : null;
}

export function isTerminalWorkflowStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "terminated";
}

export function isTerminalCompStatus(status: string): boolean {
  return status === "completed" || status === "skipped";
}

/**
 * Detach a mapped row from store state before handing it to a caller: the
 * mappers below share JSON values and dates with the stored rows so that
 * filtering stays cheap; only rows actually returned are copied.
 */
export function detachRow<T extends object>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) {
      out[key] = new Date(value);
    } else if (value !== null && typeof value === "object") {
      out[key] = jsonClone(value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

// =============================================================================
// PUBLIC ROW MAPPERS (results share references with store state — `detachRow`)
// =============================================================================

function publicError(error: StoredError | null): WorkflowRow["error"] {
  if (!error) return null;
  return {
    type: error.type ?? null,
    message: error.message ?? null,
    details: error.details as NonNullable<WorkflowRow["error"]>["details"],
  };
}

export function rootLiveToPublic(
  definitionName: string,
  row: RootLiveRow,
): WorkflowRow {
  return {
    id: row.id as WorkflowId,
    definitionName,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    args: row.args,
    result: null,
    metadata: row.metadata,
    error: null,
    attached: false,
    isCompensation: false,
    compensationStepName: null,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: null,
    failedAt: null,
    terminatedAt: null,
    scheduledAt: row.scheduledAt,
    deadlineAt: row.deadlineAt,
  };
}

export function rootArchiveToPublic(
  definitionName: string,
  row: RootArchiveRow,
): WorkflowRow {
  return {
    id: row.id as WorkflowId,
    definitionName,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    args: row.args,
    result: settledResult(row.result, row.resultDefined),
    metadata: row.metadata,
    error: publicError(row.error),
    attached: false,
    isCompensation: false,
    compensationStepName: null,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    failedAt: row.failedAt,
    terminatedAt: row.terminatedAt,
    scheduledAt: row.scheduledAt,
    deadlineAt: row.deadlineAt,
  };
}

export function childToPublic(row: ChildRow): WorkflowRow {
  return {
    id: row.id as WorkflowId,
    definitionName: row.definitionName,
    idempotencyKey: null,
    status: row.status,
    args: row.args,
    result: settledResult(row.result, row.resultDefined),
    metadata: row.metadata,
    error: publicError(row.error),
    attached: true,
    isCompensation: false,
    compensationStepName: null,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    failedAt: row.failedAt,
    terminatedAt: row.terminatedAt,
    scheduledAt: row.scheduledAt,
    deadlineAt: row.deadlineAt,
  };
}

export function haltToPublic(row: HaltRow): HaltRecord {
  return {
    id: row.id,
    workflowId: row.workflowId,
    afterStepId: row.afterStepId,
    status: row.status,
    errorType: row.errorType,
    errorMessage: row.errorMessage,
    errorStacktrace: row.errorStacktrace,
    errorDetails: row.errorDetails as HaltRecord["errorDetails"],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function compToPublic(row: CompRow): CompensationBlockRow<unknown> {
  return {
    id: row.id as CompensationId<unknown>,
    definitionName: row.stepName,
    status: row.status,
    args: row.args,
    result: settledResult(row.result, row.resultDefined),
    info: (row.info as CompensationBlockRow<unknown>["info"] | undefined) ?? null,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    haltedAt: row.haltedAt,
    skippedAt: row.skippedAt,
  };
}
