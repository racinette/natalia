import type {
  AttributeGetNowaitResult,
  ChannelSendResult,
  CompensationBlockRow,
  EventCheckResult,
  HaltRecord,
  OperatorSession,
  Predicate,
  SkipOutcome,
  StepCompensationTerminalStatus,
  StorageDriver,
  StreamReadNowaitResult,
  WorkflowId,
  WorkflowRow,
} from "../types";
import type { RuntimeClock } from "./clock";
import type { StorageWorkerBackend } from "./storage-worker-backend";
import type {
  BackendQuerySpec,
  ChildWorkflowBatchCommitInput,
  ChildWorkflowFinalizeInput,
  ChildWorkflowHaltInput,
  ChildWorkflowTerminateInput,
  ChildWorkflowUpsertInput,
  ClaimedChildWorkflowSnapshot,
  ClaimedStepCompensationSnapshot,
  ClaimedWorkflowSnapshot,
  DueTarget,
  EngineWakeupEvent,
  NextDueResult,
  PrimitivePlaneTarget,
  StepCompensationBatchCommitInput,
  StepCompensationFinalizeInput,
  StepCompensationHaltInput,
  StepCompensationUpsertInput,
  StorageSchemaCatalog,
  TryPopChannelAndCommitInput,
  TryPopChannelAndCommitResult,
  WorkerRegistration,
  WorkflowBatchCommitInput,
  WorkflowFinalizeInput,
  WorkflowHaltInput,
  WorkflowInboxSignal,
  WorkflowSignalOutcome,
  WorkflowStartRecordInput,
  WorkflowStartRecordResult,
  WorkflowWaitSnapshot,
} from "./storage-workflow-types";
import type { OpaqueTopicCursor } from "./storage-worker-types";

export * from "./storage-workflow-types";
export * from "./storage-worker-types";
export * from "./storage-worker-backend";

// =============================================================================
// STORAGE BACKEND INTERFACE — implemented by Postgres, PGlite, or custom drivers
// =============================================================================

export const STORAGE_BACKEND_SYMBOL: unique symbol = Symbol.for(
  "natalia.storageBackend",
);

/**
 * Backend operations required by `WorkflowClient` and `WorkflowEngine`.
 *
 * Custom storage drivers implement `BackendStorageDriver<TRaw>`, keeping the
 * engine and client completely independent of any specific database client.
 *
 * A method that takes `raw` runs inside that open transaction; given
 * `undefined`, it is a transaction of its own.
 */
export interface StorageBackend<
  TRaw,
  TCursor = OpaqueTopicCursor,
> extends StorageWorkerBackend<TRaw, TCursor> {
  /** Storage-aligned clock owned by this backend. */
  readonly clock: RuntimeClock;

  /**
   * Record the definitions of a client or engine using this backend, so that
   * terminating a workflow can reach the requests it owns. Synchronous; does
   * no I/O.
   */
  registerDefinitions(catalog: StorageSchemaCatalog): void;

  /** Idempotently provision tables, indexes, and optional retention policies for `catalog`. */
  ensureSchema(catalog: StorageSchemaCatalog, raw?: TRaw): Promise<void>;

  /** Sweep expired archive / topic / dead-letter rows according to `catalog` retentions. */
  runGarbageCollection(
    catalog: StorageSchemaCatalog,
    batchSize?: number,
  ): Promise<number>;

  // --- Workflows (root) ---
  startWorkflow(
    raw: TRaw | undefined,
    input: WorkflowStartRecordInput,
  ): Promise<WorkflowStartRecordResult>;

  fetchWorkflowRowByKey(
    raw: TRaw | undefined,
    definitionName: string,
    idempotencyKey: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined>;

  fetchWorkflowRowById(
    raw: TRaw | undefined,
    definitionName: string,
    workflowId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined>;

  findWorkflows(
    raw: TRaw | undefined,
    definitionName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: WorkflowId; readonly idempotencyKey: string; readonly row: Partial<WorkflowRow> }[]>;

  countWorkflows(
    raw: TRaw | undefined,
    definitionName: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Attached child workflows ---
  fetchChildWorkflowRow(
    raw: TRaw | undefined,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    childId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined>;

  findChildWorkflows(
    raw: TRaw | undefined,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<WorkflowRow> }[]>;

  countChildWorkflows(
    raw: TRaw | undefined,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- External workflow lineage (`callerHandle.externalWorkflows.<slot>`) ---
  findExternalLineageWorkflows(
    raw: TRaw | undefined,
    callerDefinitionName: string,
    callerWorkflowKey: { readonly id?: string; readonly idempotencyKey?: string },
    slot: string,
    targetDefinitionName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: WorkflowId; readonly idempotencyKey: string; readonly row: Partial<WorkflowRow> }[]>;

  countExternalLineageWorkflows(
    raw: TRaw | undefined,
    callerDefinitionName: string,
    callerWorkflowKey: { readonly id?: string; readonly idempotencyKey?: string },
    slot: string,
    targetDefinitionName: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Halts (`wfHandle.halts` / `compHandle.halts`) ---
  fetchHaltRow(
    raw: TRaw | undefined,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    haltId: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<HaltRecord> | undefined>;

  findHalts(
    raw: TRaw | undefined,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<HaltRecord> }[]>;

  countHalts(
    raw: TRaw | undefined,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    where?: Predicate | true,
  ): Promise<number>;

  // --- Step compensation blocks (`client.compensations.steps.<step>` & `wfHandle.compensations.steps.<slot>`) ---
  fetchStepCompensationRow(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    compId: string,
    parentFilter?: { readonly workflowId?: string; readonly idempotencyKey?: string },
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<{ readonly workflowDefinitionName: string; readonly row: Partial<CompensationBlockRow<unknown>> } | undefined>;

  findStepCompensations(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    query: BackendQuerySpec,
    parentFilter?: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<readonly { readonly id: string; readonly workflowDefinitionName: string; readonly row: Partial<CompensationBlockRow<unknown>> }[]>;

  countStepCompensations(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    where?: Predicate | true,
    parentFilter?: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<number>;

  // --- Workflow runtime execution, signals & watch notifications ---
  /**
   * Subscribe to workflow work and signal events. The driver owns event
   * delivery and state reconciliation across disconnects or polling intervals.
   */
  subscribeEngineWakeup(
    callback: (event: EngineWakeupEvent) => void,
  ): Promise<() => Promise<void>>;

  subscribeWorkflowSettlement(
    definitionName: string,
    idempotencyKey: string,
    callback: () => void,
  ): Promise<() => Promise<void>>;

  requeueHaltedWorkflows(definitionName: string): Promise<number>;

  expireOverdueWorkflows(definitionName: string): Promise<readonly string[]>;

  /**
   * The earliest time after now at which work of `target` becomes due with no
   * write to announce it: a workflow's wake time or deadline, a message's
   * eligibility or TTL, a request's retry or a schedule's next tick. Returned
   * alongside the storage clock reading from the same evaluation so workers
   * compute exact relative sleep delays independent of host clock skew.
   */
  nextDueAt(target: DueTarget): Promise<NextDueResult>;

  /** Register a worker; see `WorkerRegistration`. */
  registerWorker(): Promise<WorkerRegistration>;

  /**
   * Remove the registrations of workers that are gone, freeing what they
   * held, and tell every subscriber of every driver on the store to look
   * again. Resolves how many were removed.
   */
  reapLostWorkers(): Promise<number>;

    claimEligibleWorkflows(
    definitionName: string,
    executorId: string,
    limit: number,
  ): Promise<readonly ClaimedWorkflowSnapshot[]>;

  commitWorkflowBatch(input: WorkflowBatchCommitInput): Promise<boolean>;

  /**
   * Give up the lease of a root workflow its executor stopped running, so any
   * engine can claim it at once. Does nothing unless the lease is still the
   * one taken at `expectedLeaseEpoch`.
   */
  releaseWorkflowLease(
    definitionName: string,
    workflowId: string,
    expectedLeaseEpoch: number,
  ): Promise<void>;

  haltWorkflow(input: WorkflowHaltInput): Promise<boolean>;

  finalizeWorkflow(input: WorkflowFinalizeInput): Promise<boolean>;

  /**
   * Apply, as the owner of a root workflow, the signals left in its inbox
   * while it was held, in arrival order, and empty the inbox. Resolves the
   * signals that took effect, so the engine can interrupt what each one
   * affects; nothing when the lease taken at `expectedLeaseEpoch` is no
   * longer held.
   *
   * A signal for a workflow nobody holds is applied by its sender, and a
   * claim applies what is waiting before it returns the workflow, so only a
   * workflow's owner sees its inbox. Each signal is announced to
   * `subscribeEngineWakeup` as `{ kind: "inbox", workflowId }`.
   */
  applyWorkflowInbox(
    definitionName: string,
    workflowId: string,
    expectedLeaseEpoch: number,
  ): Promise<readonly WorkflowInboxSignal[]>;

  /**
   * Terminate a root workflow. One nobody holds is handled at once
   * (`terminated`); otherwise the signal goes to its inbox for its owner to
   * apply (see `applyWorkflowInbox`) and the outcome is `signalled`.
   */
  signalWorkflowTerminate(
    raw: TRaw | undefined,
    definitionName: string,
    target: { readonly id?: string; readonly idempotencyKey?: string },
    signalKind: "sigkill" | "sigterm",
  ): Promise<WorkflowSignalOutcome>;

  fetchWorkflowWaitSnapshot(
    raw: TRaw | undefined,
    definitionName: string,
    target: { readonly id?: string; readonly idempotencyKey?: string },
  ): Promise<WorkflowWaitSnapshot>;

  // --- Instance I/O primitive plane (channels, streams, events, attributes) ---
  sendChannelMessage(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): Promise<ChannelSendResult>;

  readStreamOffset(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    streamName: string,
    offset: number,
  ): Promise<
    | Exclude<StreamReadNowaitResult<unknown>, { readonly status: "not_set" }>
    | { readonly ok: false; readonly status: "not_set"; readonly instanceId?: string }
  >;

  checkEventSet(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    eventName: string,
  ): Promise<
    | Exclude<EventCheckResult, { readonly status: "not_set" }>
    | { readonly ok: false; readonly status: "not_set"; readonly instanceId?: string }
  >;

  getAttributeSnapshot(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    attrName: string,
    afterVersion?: number,
  ): Promise<
    | Exclude<AttributeGetNowaitResult<unknown>, { readonly status: "not_set" }>
    | { readonly ok: false; readonly status: "not_set"; readonly instanceId?: string }
  >;

  subscribePrimitiveWatch(
    rootDefinitionName: string,
    targetId: string | undefined,
    callback: () => void,
  ): Promise<() => Promise<void>>;

  subscribeWorkflowChannel(
    rootDefinitionName: string,
    instanceId: string,
    callback: () => void,
  ): Promise<() => Promise<void>>;

  tryPopChannelAndCommitBatch(
    input: TryPopChannelAndCommitInput,
  ): Promise<TryPopChannelAndCommitResult>;

  // --- Attached child workflow runtime lifecycle ---
  upsertChildWorkflow(
    input: ChildWorkflowUpsertInput,
  ): Promise<ClaimedChildWorkflowSnapshot | null>;

  commitChildWorkflowBatch(
    input: ChildWorkflowBatchCommitInput,
  ): Promise<boolean>;

  haltChildWorkflow(input: ChildWorkflowHaltInput): Promise<boolean>;

  finalizeChildWorkflow(input: ChildWorkflowFinalizeInput): Promise<boolean>;

  terminateChildWorkflow(input: ChildWorkflowTerminateInput): Promise<boolean>;

  // --- Step compensation block runtime & operator actions ---
  upsertStepCompensation(
    input: StepCompensationUpsertInput,
  ): Promise<ClaimedStepCompensationSnapshot | null>;

  commitStepCompensationBatch(
    input: StepCompensationBatchCommitInput,
  ): Promise<boolean>;

  haltStepCompensation(input: StepCompensationHaltInput): Promise<boolean>;

  finalizeStepCompensation(
    input: StepCompensationFinalizeInput,
  ): Promise<boolean>;

  skipStepCompensation(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    compId: string,
    result: unknown,
    resultDefined: boolean,
  ): Promise<SkipOutcome<StepCompensationTerminalStatus>>;

  close?(): Promise<void>;
}

/**
 * Full runtime driver interface combining public operator sessions with a
 * concrete storage backend implementation.
 */
export interface BackendStorageDriver<
  TRaw,
  TCursor = OpaqueTopicCursor,
> extends StorageDriver<TRaw> {
  readonly [STORAGE_BACKEND_SYMBOL]: StorageBackend<TRaw, TCursor>;
  ensureSchema(catalog: StorageSchemaCatalog, session?: OperatorSession<TRaw>): Promise<void>;
  close(): Promise<void>;
}

export function getStorageBackend<TRaw, TCursor>(
  driver: BackendStorageDriver<TRaw, TCursor>,
): StorageBackend<TRaw, TCursor>;
export function getStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor>;
export function getStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor> {
  const candidate = (
    driver as StorageDriver<TRaw> & {
      readonly [STORAGE_BACKEND_SYMBOL]?: StorageBackend<TRaw, OpaqueTopicCursor>;
    }
  )[STORAGE_BACKEND_SYMBOL];
  if (!candidate) {
    throw new Error(
      "StorageDriver does not attach a runtime StorageBackend (use createPostgresDriver, createPgliteDriver, or implement BackendStorageDriver)",
    );
  }
  return candidate;
}

export function tryGetStorageBackend<TRaw, TCursor>(
  driver: BackendStorageDriver<TRaw, TCursor>,
): StorageBackend<TRaw, TCursor> | undefined;
export function tryGetStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor> | undefined;
export function tryGetStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor> | undefined {
  return (
    driver as StorageDriver<TRaw> & {
      readonly [STORAGE_BACKEND_SYMBOL]?: StorageBackend<TRaw, OpaqueTopicCursor>;
    }
  )[STORAGE_BACKEND_SYMBOL];
}
