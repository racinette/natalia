import type {
  AttachedChildWorkflowExternalHandle,
  AttachedChildWorkflowId,
  AttachedChildWorkflowNamespaceExternal,
  AnyWorkflowHeader,
  AttributeReaderAccessorExternal,
  ChannelAccessorExternal,
  CompensationBlockNamespaceExternal,
  CompensationBlockRow,
  CompensationBlockUniqueHandleExternal,
  CompensationId,
  ErrorValue,
  ExternalWorkflowLineageNamespaceExternal,
  FetchableHandle,
  FieldsMask,
  FindResult,
  GroundedWorkflowHandleExternal,
  HandleWithRow,
  HaltHandle,
  InferWorkflowErrors,
  ProjectedKeys,
  QueryableNamespace,
  RequestCompensationNamespaceExternal,
  RequestCompensationRow,
  RequestCompensationUniqueHandleExternal,
  StreamReaderAccessorExternal,
  EventAccessorExternal,
  TopLevelWorkflowHeader,
  WorkflowHandleExternal,
  WorkflowId,
  WorkflowRow,
  WorkflowWaitResult,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";
import {
  auditHeader,
  chargeStep,
  followUpHeader,
  introspectionOrderWorkflow as _orderWorkflow,
  noResultCompensableStep,
  opsChildWorkflow,
} from "./introspection-fixtures";

// =============================================================================
// FIND RESULT
// =============================================================================

declare const findResult: FindResult<{ id: string }>;

async function _materialiseFind(): Promise<void> {
  const _arr = await findResult;
  type _MaterialisedArr = Assert<
    IsEqual<typeof _arr, readonly { id: string }[]>
  >;
}

// =============================================================================
// FETCHABLE HANDLE — fetchRow + field-mask projection.
// =============================================================================

interface ExampleRow {
  readonly id: string;
  readonly status: "running" | "completed";
  readonly name: string;
  readonly createdAt: Date;
}

declare const fetchable: FetchableHandle<ExampleRow>;

async function _fetchRow(): Promise<void> {
  // No fields → entire row.
  const _full = await fetchable.fetchRow();
  type _FullShape = Assert<IsEqual<typeof _full, ExampleRow | undefined>>;

  // With fields mask → typed projection.
  const _projected = await fetchable.fetchRow({
    fields: { id: true, status: true },
  });
  type _ProjectedShape = Assert<
    IsEqual<
      typeof _projected,
      Pick<ExampleRow, "id" | "status"> | undefined
    >
  >;
}

type _FieldsMaskShape = Assert<
  IsEqual<FieldsMask<ExampleRow>["status"], true | undefined>
>;

type _ProjectedKeys = Assert<
  IsEqual<
    ProjectedKeys<ExampleRow, { id: true; createdAt: true }>,
    "id" | "createdAt"
  >
>;

type _HandleWithRow = Assert<
  IsEqual<
    HandleWithRow<{ x: number }, { y: string }>,
    { x: number } & { readonly row: { y: string } }
  >
>;

// =============================================================================
// QUERYABLE NAMESPACE — `.get`, `find`, `count`.
// =============================================================================

declare const ns: QueryableNamespace<
  AttachedChildWorkflowExternalHandle<typeof followUpHeader>,
  object,
  WorkflowRow<{ orderId: string }, { ok: boolean }, { tenantId: string }>,
  AttachedChildWorkflowId<typeof followUpHeader>
>;

// `.get(id)` — synchronous identity grounding; no I/O, no `.row`.
declare const someAttachedId: AttachedChildWorkflowId<typeof followUpHeader>;
const _handleFromGet = ns.get(someAttachedId);
type _GetReturn = Assert<
  IsEqual<
    typeof _handleFromGet,
    AttachedChildWorkflowExternalHandle<typeof followUpHeader>
  >
>;
// @ts-expect-error get is identity-only; prefetch via find fields
void ns.get(someAttachedId, { id: true, status: true });

// Prefetch attaches `.row` on query results only.
async function _findWithPrefetch(): Promise<void> {
  const handles = await ns.find({ fields: { id: true, status: true } });
  const first = handles[0];
  if (first) {
    type _Row = Assert<
      IsEqual<
        typeof first.row,
        Pick<
          WorkflowRow<{ orderId: string }, { ok: boolean }, { tenantId: string }>,
          "id" | "status"
        >
      >
    >;
    void (0 as unknown as _Row);
  }
}
void _findWithPrefetch;

// `find` returns `Promise<readonly Handle[]>`.
async function _findShape(): Promise<void> {
  const _handles = await ns.find();
  type _FindType = Assert<
    IsEqual<
      typeof _handles,
      readonly AttachedChildWorkflowExternalHandle<typeof followUpHeader>[]
    >
  >;
  void (0 as unknown as _FindType);
}
void _findShape;

// `count` resolves to a number.
async function _countShape(): Promise<void> {
  const _c = await ns.count();
  type _CountType = Assert<IsEqual<typeof _c, number>>;
}

// =============================================================================
// WORKFLOW HANDLE — operator-action verbs from step 09 are wired.
// =============================================================================

declare const workflowHandle: WorkflowHandleExternal<typeof _orderWorkflow>;

// Branded id.
type _WorkflowHandleId = Assert<IsEqual<typeof workflowHandle.id, WorkflowId>>;

type _WorkflowChannelsTyped = Assert<
  IsEqual<
    typeof workflowHandle.channels.orderUpdates,
    ChannelAccessorExternal<{ orderId: string }>
  >
>;
type _WorkflowStreamsTyped = Assert<
  IsEqual<
    typeof workflowHandle.streams.orderTimeline,
    StreamReaderAccessorExternal<{ stage: string }>
  >
>;
type _WorkflowEventsTyped = Assert<
  IsEqual<typeof workflowHandle.events.orderReady, EventAccessorExternal>
>;
type _WorkflowAttributesTyped = Assert<
  IsEqual<
    typeof workflowHandle.attributes.orderProgress,
    AttributeReaderAccessorExternal<{ percent: number }>
  >
>;
// @ts-expect-error undeclared workflow attribute should be absent
void workflowHandle.attributes.typo;
// @ts-expect-error undeclared workflow channel should be absent
void workflowHandle.channels.typo;
// @ts-expect-error undeclared workflow stream should be absent
void workflowHandle.streams.typo;
// @ts-expect-error undeclared workflow event should be absent
void workflowHandle.events.typo;

// Operator-action verbs (from step 09).
type _HandleHasSigkill = Assert<
  typeof workflowHandle extends { sigkill(...args: never[]): unknown }
    ? true
    : false
>;
type _HandleHasSigterm = Assert<
  typeof workflowHandle extends { sigterm(...args: never[]): unknown }
    ? true
    : false
>;
type _HandleHasNoSkip = Assert<
  "skip" extends keyof typeof workflowHandle ? false : true
>;

// @ts-expect-error workflows do not support skip
void workflowHandle.skip;

// @ts-expect-error setRetention was replaced by declarative definition-level retention
void workflowHandle.setRetention;

// FetchableHandle methods.
async function _exerciseFetchRow(): Promise<void> {
  const full = await workflowHandle.fetchRow();
  if (full) {
    type _Full = Assert<
      IsEqual<
        typeof full,
        WorkflowRow<{ orderId: string }, { ok: boolean }, { tenantId: string }>
      >
    >;
    void (0 as unknown as _Full);
  }

  const masked = await workflowHandle.fetchRow({
    fields: { status: true, idempotencyKey: true },
  });
  if (masked) {
    type _Masked = Assert<
      IsEqual<
        typeof masked,
        Pick<
          WorkflowRow<
            { orderId: string },
            { ok: boolean },
            { tenantId: string }
          >,
          "status" | "idempotencyKey"
        >
      >
    >;
    void (0 as unknown as _Masked);
  }
}
void _exerciseFetchRow;

// Wait for terminal outcome (includes "not_found" on grounded handles).
async function _exerciseWait(): Promise<void> {
  const _r = await workflowHandle.wait();
  type _WaitReturn = Assert<
    IsEqual<
      typeof _r,
      WorkflowWaitResult<
        { ok: boolean },
        ErrorValue<InferWorkflowErrors<typeof _orderWorkflow>>
      >
    >
  >;
}
void _exerciseWait;

// Halts namespace — queryable like other introspection surfaces.
async function _exerciseHalts(): Promise<void> {
  const _many = await workflowHandle.halts.find();
  type _HaltsMany = Assert<
    IsEqual<typeof _many, readonly HaltHandle[]>
  >;

  // @ts-expect-error halts namespace has no skip()
  void workflowHandle.halts.skip;
}
void _exerciseHalts;

// =============================================================================
// PARENT-SCOPED INTROSPECTION NAMESPACES
// =============================================================================

type _CompensationKeys = Assert<
  IsEqual<
    keyof typeof workflowHandle.compensations.steps,
    "chargeStep" | "noResultCompensableStep"
  >
>;

const _chargeCompensationNs = workflowHandle.compensations.steps.chargeStep;
type _ChargeCompensationNamespace = Assert<
  IsEqual<
    typeof _chargeCompensationNs,
    CompensationBlockNamespaceExternal<
      typeof chargeStep,
      { customerId: string; amount: number },
      { status: "refunded" | "manual_review" }
    >
  >
>;

const _noResultCompensationNs =
  workflowHandle.compensations.steps.noResultCompensableStep;
type _NoResultCompensationNamespace = Assert<
  IsEqual<
    typeof _noResultCompensationNs,
    CompensationBlockNamespaceExternal<
      typeof noResultCompensableStep,
      { id: string },
      void
    >
  >
>;

void workflowHandle.compensations.steps["chargeStep"];
// @ts-expect-error typo key should be rejected
void workflowHandle.compensations.steps["chrage"];
// @ts-expect-error non-compensable step should be absent
void workflowHandle.compensations.steps.notifyStep;

declare const chargeCompensationId: CompensationId<typeof chargeStep>;
const _chargeCompHandleFromGet =
  workflowHandle.compensations.steps.chargeStep.get(chargeCompensationId);
type _ChargeCompGetReturn = Assert<
  IsEqual<
    typeof _chargeCompHandleFromGet,
    CompensationBlockUniqueHandleExternal<
      typeof chargeStep,
      { customerId: string; amount: number },
      { status: "refunded" | "manual_review" }
    >
  >
>;

async function _exerciseChargeCompensationNamespace(): Promise<void> {
  const handles = await workflowHandle.compensations.steps.chargeStep.find();
  const found = handles[0];
  if (found) {
    type _FoundHandle = Assert<
      IsEqual<
        typeof found,
        CompensationBlockUniqueHandleExternal<
          typeof chargeStep,
          { customerId: string; amount: number },
          { status: "refunded" | "manual_review" }
        >
      >
    >;

    const _row = await found.fetchRow({
      fields: { id: true, result: true },
    });
    type _FetchedRow = Assert<
      IsEqual<
        typeof _row,
        | Pick<
            CompensationBlockRow<
              typeof chargeStep,
              { customerId: string; amount: number },
              { status: "refunded" | "manual_review" }
            >,
            "id" | "result"
          >
        | undefined
      >
    >;
    void (0 as unknown as _FetchedRow);
  }

  const _many = await workflowHandle.compensations.steps.chargeStep.find({
    fields: { id: true, status: true },
  });
  type _ManyWithFields = Assert<
    IsEqual<
      (typeof _many)[number],
      HandleWithRow<
        CompensationBlockUniqueHandleExternal<
          typeof chargeStep,
          { customerId: string; amount: number },
          { status: "refunded" | "manual_review" }
        >,
        Pick<
          CompensationBlockRow<
            typeof chargeStep,
            { customerId: string; amount: number },
            { status: "refunded" | "manual_review" }
          >,
          "id" | "status"
        >
      >
    >
  >;
  void (0 as unknown as _ManyWithFields);
}
void _exerciseChargeCompensationNamespace;

type _RequestCompensationKeys = Assert<
  IsEqual<keyof typeof workflowHandle.compensations.requests, "approvalRequest">
>;

const _approvalRequestCompensationNs =
  workflowHandle.compensations.requests.approvalRequest;
type _ApprovalRequestCompensationNamespace = Assert<
  IsEqual<
    typeof _approvalRequestCompensationNs,
    RequestCompensationNamespaceExternal<
      { chargeId: string },
      { cancelled: boolean }
    >
  >
>;
// @ts-expect-error non-compensable request should be absent
void workflowHandle.compensations.requests.pingRequest;
// @ts-expect-error unknown request key should be rejected
void workflowHandle.compensations.requests.typo;
// @ts-expect-error legacy flat namespace removed
void workflowHandle.requestCompensations;

async function _exerciseRequestCompensationNamespace(): Promise<void> {
  const handles =
    await workflowHandle.compensations.requests.approvalRequest.find();
  const found = handles[0];
  if (found) {
    type _FoundHandle = Assert<
      IsEqual<
        typeof found,
        RequestCompensationUniqueHandleExternal<
          { chargeId: string },
          { cancelled: boolean }
        >
      >
    >;

    const _reqRow = await found.fetchRow({
      fields: { id: true, payload: true },
    });
    type _FetchedRow = Assert<
      IsEqual<
        typeof _reqRow,
        | Pick<
            RequestCompensationRow<
              { chargeId: string },
              { cancelled: boolean }
            >,
            "id" | "payload"
          >
        | undefined
      >
    >;
    void (0 as unknown as _FetchedRow);
  }

  const _reqMany =
    await workflowHandle.compensations.requests.approvalRequest.find({
      fields: { id: true, status: true },
    });
  type _ManyWithFields = Assert<
    IsEqual<
      (typeof _reqMany)[number],
      HandleWithRow<
        RequestCompensationUniqueHandleExternal<
          { chargeId: string },
          { cancelled: boolean }
        >,
        Pick<
          RequestCompensationRow<
            { chargeId: string },
            { cancelled: boolean }
          >,
          "id" | "status"
        >
      >
    >
  >;
  void (0 as unknown as _ManyWithFields);
}
void _exerciseRequestCompensationNamespace;

type _ChildWorkflowKeys = Assert<
  IsEqual<
    keyof typeof workflowHandle.childWorkflows,
    "followUp" | "audit" | "opsChild"
  >
>;
type _ExternalWorkflowKeys = Assert<
  IsEqual<
    keyof typeof workflowHandle.externalWorkflows,
    "followUp" | "audit" | "opsChild"
  >
>;

const _followUpAttached = workflowHandle.childWorkflows.followUp;
type _FollowUpAttachedType = Assert<
  IsEqual<
    typeof _followUpAttached,
    AttachedChildWorkflowNamespaceExternal<typeof followUpHeader>
  >
>;
async function _attachedFindShape(): Promise<void> {
  const handles = await workflowHandle.childWorkflows.followUp.find();
  const found = handles[0];
  if (found) {
    type _AttachedHandle = Assert<
      IsEqual<
        typeof found,
        AttachedChildWorkflowExternalHandle<typeof followUpHeader>
      >
    >;
    // @ts-expect-error attached child handle has no lifecycle verbs
    void found.sigkill;
    // @ts-expect-error attached child workflows are not globally addressable
    void found.idempotencyKey;
  }
}
void _attachedFindShape;

declare const followUpAttachedId: AttachedChildWorkflowId<typeof followUpHeader>;
const followUpAttachedHandle = workflowHandle.childWorkflows.followUp.get(
  followUpAttachedId,
);
type _FollowUpAttachedGet = Assert<
  IsEqual<
    typeof followUpAttachedHandle,
    AttachedChildWorkflowExternalHandle<typeof followUpHeader>
  >
>;
// @ts-expect-error attached child handle has no lifecycle verbs
void followUpAttachedHandle.sigkill;
// @ts-expect-error attached child workflows are not globally addressable
void followUpAttachedHandle.idempotencyKey;
type _FollowUpAttachedChannelTyped = Assert<
  IsEqual<
    typeof followUpAttachedHandle.channels.nudge,
    ChannelAccessorExternal<{ at: string }>
  >
>;
type _FollowUpStreamsFallback = Assert<
  typeof followUpAttachedHandle.streams extends Record<string, unknown>
    ? true
    : false
>;
type _FollowUpEventsFallback = Assert<
  typeof followUpAttachedHandle.events extends Record<string, EventAccessorExternal>
    ? true
    : false
>;
// @ts-expect-error undeclared followUp channel should be absent
void followUpAttachedHandle.channels.typo;

// @ts-expect-error get is identity-only; prefetch via find fields
void workflowHandle.childWorkflows.followUp.get(followUpAttachedId, {
  id: true,
  args: true,
});

declare const opsChildAttachedId: AttachedChildWorkflowId<typeof opsChildWorkflow>;
const opsChildAttachedHandle =
  workflowHandle.childWorkflows.opsChild.get(opsChildAttachedId);
type _OpsChildAttachedChannelTyped = Assert<
  IsEqual<
    typeof opsChildAttachedHandle.channels.childCommand,
    ChannelAccessorExternal<{ source: string }>
  >
>;
type _OpsChildAttachedStreamTyped = Assert<
  IsEqual<
    typeof opsChildAttachedHandle.streams.childLog,
    StreamReaderAccessorExternal<{ line: string }>
  >
>;
type _OpsChildAttachedEventTyped = Assert<
  IsEqual<typeof opsChildAttachedHandle.events.childReady, EventAccessorExternal>
>;
// @ts-expect-error undeclared ops child channel should be absent
void opsChildAttachedHandle.channels.typo;
// @ts-expect-error undeclared ops child stream should be absent
void opsChildAttachedHandle.streams.typo;
// @ts-expect-error undeclared ops child event should be absent
void opsChildAttachedHandle.events.typo;

// externalWorkflows lineage namespace (#18): QueryableNamespace over independent
// roots started by this instance via `ctx.externalWorkflows.<slot>.start(...)`.
const _auditExternalNs = workflowHandle.externalWorkflows.audit;
type _AuditExternalNsType = Assert<
  IsEqual<
    typeof _auditExternalNs,
    ExternalWorkflowLineageNamespaceExternal<typeof auditHeader>
  >
>;
const _auditExternal = _auditExternalNs.get({ orderId: "o-audit" });
type _AuditExternalType = Assert<
  IsEqual<typeof _auditExternal, GroundedWorkflowHandleExternal<typeof auditHeader>>
>;
type _AuditExternalHasLifecycle = Assert<
  typeof _auditExternal extends { sigkill(...args: never[]): unknown }
    ? true
    : false
>;
type _AuditExternalHasIdempotencyKey = Assert<
  IsEqual<typeof _auditExternal.idempotencyKey, string>
>;

const opsChildExternalNs = workflowHandle.externalWorkflows.opsChild;
type _OpsChildExternalNs = Assert<
  IsEqual<
    typeof opsChildExternalNs,
    ExternalWorkflowLineageNamespaceExternal<typeof opsChildWorkflow>
  >
>;
const opsChildExternalHandle = opsChildExternalNs.get({ orderId: "o-ops" });
type _OpsChildExternalHandle = Assert<
  IsEqual<
    typeof opsChildExternalHandle,
    GroundedWorkflowHandleExternal<typeof opsChildWorkflow>
  >
>;
type _OpsChildExternalChannelTyped = Assert<
  IsEqual<
    typeof opsChildExternalHandle.channels.childCommand,
    ChannelAccessorExternal<{ source: string }>
  >
>;
type _OpsChildExternalStreamTyped = Assert<
  IsEqual<
    typeof opsChildExternalHandle.streams.childLog,
    StreamReaderAccessorExternal<{ line: string }>
  >
>;
type _OpsChildExternalEventTyped = Assert<
  IsEqual<typeof opsChildExternalHandle.events.childReady, EventAccessorExternal>
>;
type _OpsChildExternalHasSigkill = Assert<
  typeof opsChildExternalHandle extends { sigkill(...args: never[]): unknown }
    ? true
    : false
>;
type _OpsChildExternalIdempotencyKey = Assert<
  IsEqual<typeof opsChildExternalHandle.idempotencyKey, string>
>;
// @ts-expect-error undeclared external ops child channel should be absent
void opsChildExternalHandle.channels.typo;
// @ts-expect-error undeclared external ops child stream should be absent
void opsChildExternalHandle.streams.typo;
// @ts-expect-error undeclared external ops child event should be absent
void opsChildExternalHandle.events.typo;
// @ts-expect-error unknown child workflow key should be rejected
void workflowHandle.childWorkflows.typo;
// @ts-expect-error legacy namespace removed
void workflowHandle.attachedChildWorkflows;
// @ts-expect-error legacy namespace removed
void workflowHandle.detachedChildWorkflows;

declare const _headerOnlyHandle: WorkflowHandleExternal<typeof followUpHeader>;
type _HeaderOnlyCompensationsFallback = Assert<
  IsEqual<
    typeof _headerOnlyHandle.compensations.steps,
    Record<string, CompensationBlockNamespaceExternal<unknown>>
  >
>;
type _HeaderOnlyRequestCompensationsFallback = Assert<
  IsEqual<
    typeof _headerOnlyHandle.compensations.requests,
    Record<string, RequestCompensationNamespaceExternal>
  >
>;
type _HeaderOnlyChildWorkflowsFallback = Assert<
  IsEqual<
    typeof _headerOnlyHandle.childWorkflows,
    Record<
      string,
      AttachedChildWorkflowNamespaceExternal<AnyWorkflowHeader>
    >
  >
>;
type _HeaderOnlyExternalWorkflowsFallback = Assert<
  IsEqual<
    typeof _headerOnlyHandle.externalWorkflows,
    Record<
      string,
      ExternalWorkflowLineageNamespaceExternal<TopLevelWorkflowHeader>
    >
  >
>;
