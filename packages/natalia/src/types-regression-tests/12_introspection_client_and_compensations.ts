import { createTestWorkflowClient } from "./test-client";
import type {
  AttachedChildWorkflowNamespaceExternal,
  AttemptHandle,
  CompensationBlockNamespaceExternal,
  CompensationBlockUniqueHandleExternal,
  CompensationId,
  ErrorValue,
  GroundedWorkflowHandleExternal,
  HaltsNamespaceExternal,
  InferWorkflowErrors,
  OperatorAttemptsNamespaceExternal,
  RequestCompensationEscalateToManualOutcome,
  RequestCompensationInstanceId,
  RequestCompensationNamespaceExternal,
  RequestCompensationTerminalStatus,
  RequestCompensationUniqueHandleExternal,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  SkipOutcome,
  StepCompensationTerminalStatus,
  StreamReaderAccessorExternal,
  WorkflowClientAccessor,
  WorkflowClientCompensationsTree,
  WorkflowHandleExternal,
  WorkflowResult,
  WorkflowStartResult,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";
import {
  chargeStep,
  followUpHeader,
  introspectionOrderWorkflow as _orderWorkflow,
} from "./introspection-fixtures";

// =============================================================================
// COMPENSATION BLOCK UNIQUE HANDLE — operator-action verbs from step 09.
// =============================================================================

declare const _workflowHandle: WorkflowHandleExternal<typeof _orderWorkflow>;

declare const compHandle: CompensationBlockUniqueHandleExternal<
  typeof chargeStep,
  { customerId: string; amount: number },
  { status: "refunded" | "manual_review" }
>;

type _CompHandleId = Assert<
  IsEqual<typeof compHandle.id, CompensationId<typeof chargeStep>>
>;
type _CompensationPrimitiveStreams = Assert<
  IsEqual<
    typeof compHandle.streams.undoAudit,
    StreamReaderAccessorExternal<{ entry: string }>
  >
>;
// @ts-expect-error undeclared compensation stream should be absent
void compHandle.streams.typo;
// @ts-expect-error chargeStep compensation does not declare attributes
void compHandle.attributes.typo;
// @ts-expect-error chargeStep compensation does not declare events
void compHandle.events.typo;
// @ts-expect-error chargeStep compensation does not declare channels
void compHandle.channels.typo;

type _CompHandleHalts = Assert<
  IsEqual<typeof compHandle.halts, HaltsNamespaceExternal>
>;
type _CompHandleChildWorkflows = Assert<
  IsEqual<
    typeof compHandle.childWorkflows.followUp,
    AttachedChildWorkflowNamespaceExternal<typeof followUpHeader>
  >
>;
// @ts-expect-error undeclared compensation child workflow should be absent
void compHandle.childWorkflows.typo;

async function _exerciseCompSkip(): Promise<void> {
  const _r = await compHandle.skip({ status: "refunded" });
  type _SkipReturn = Assert<
    IsEqual<typeof _r, SkipOutcome<StepCompensationTerminalStatus>>
  >;

  // @ts-expect-error compensation blocks have no sigkill
  void compHandle.sigkill;
  // @ts-expect-error compensation blocks have no sigterm
  void compHandle.sigterm;
  // @ts-expect-error compensation skip has no strategy option
  await compHandle.skip({ status: "refunded" }, { strategy: "sigkill" });
  void (0 as unknown as _SkipReturn);
}
void _exerciseCompSkip;

// =============================================================================
// REQUEST COMPENSATION UNIQUE HANDLE — fetchRow + attempts namespace + skip().
// =============================================================================

declare const reqCompHandle: RequestCompensationUniqueHandleExternal<
  { chargeId: string },
  { cancelled: boolean },
  Record<string, never>
>;

type _ReqCompId = Assert<
  IsEqual<typeof reqCompHandle.id, RequestCompensationInstanceId>
>;

type _ReqCompAttemptsNs = Assert<
  IsEqual<
    typeof reqCompHandle.attempts,
    OperatorAttemptsNamespaceExternal<
      RequestHandlerAttempt<Record<string, never>>,
      RequestHandlerAttemptWhereTemplate
    >
  >
>;
void (0 as unknown as _ReqCompAttemptsNs);

async function _exerciseReqCompAttempts(): Promise<void> {
  const _many = await reqCompHandle.attempts.find();
  type _Attempts = Assert<
    IsEqual<
      (typeof _many)[number],
      AttemptHandle<RequestHandlerAttempt<Record<string, never>>>
    >
  >;
  void (0 as unknown as _Attempts);
}
void _exerciseReqCompAttempts;

async function _exerciseReqCompSkip(): Promise<void> {
  const _r = await reqCompHandle.skip({ cancelled: true });
  type _Return = Assert<
    IsEqual<typeof _r, SkipOutcome<RequestCompensationTerminalStatus>>
  >;
  void (0 as unknown as _Return);
}
void _exerciseReqCompSkip;

async function _exerciseReqCompEscalateToManual(): Promise<void> {
  const _e = await reqCompHandle.escalateToManual({
    message: "Operator must release manually",
    type: "OpsConsole",
  });
  type _Outcome = Assert<
    IsEqual<typeof _e, RequestCompensationEscalateToManualOutcome>
  >;
  void (0 as unknown as _Outcome);
}
void _exerciseReqCompEscalateToManual;

// =============================================================================
// CLIENT-LEVEL WORKFLOW ACCESSOR — start, execute, get, find, count.
// =============================================================================

declare const clientAcc: WorkflowClientAccessor<typeof _orderWorkflow>;

async function _exerciseClient(): Promise<void> {
  const _started = await clientAcc.start(
    { orderId: "o-1" },
    { metadata: { tenantId: "acme" } },
  );
  type _StartReturn = Assert<
    IsEqual<typeof _started, WorkflowStartResult<typeof _orderWorkflow>>
  >;
  type _StartedHandle = Assert<
    IsEqual<
      typeof _started.handle,
      WorkflowHandleExternal<typeof _orderWorkflow>
    >
  >;
  type _StartedCreated = Assert<IsEqual<typeof _started.created, boolean>>;

  const _result = await clientAcc.execute(
    { orderId: "o-2" },
    { metadata: { tenantId: "acme" } },
  );
  type _ExecuteReturn = Assert<
    IsEqual<
      typeof _result,
      WorkflowResult<
        { ok: boolean },
        ErrorValue<InferWorkflowErrors<typeof _orderWorkflow>>
      >
    >
  >;

  const _synchronousHandle = clientAcc.get({ tenantId: "acme", orderId: "o-3" });
  type _GetReturn = Assert<
    IsEqual<
      typeof _synchronousHandle,
      GroundedWorkflowHandleExternal<typeof _orderWorkflow>
    >
  >;
  // @ts-expect-error — a handle grounded by identity has not read the workflow, so it has no id
  void _synchronousHandle.id;

  // find / count from the unified queryable surface.
  const _handles = await clientAcc.find();
  type _FindValue = Assert<
    IsEqual<
      typeof _handles,
      readonly WorkflowHandleExternal<typeof _orderWorkflow>[]
    >
  >;
  void (0 as unknown as _FindValue);

  const _total = await clientAcc.count();
  type _CountReturn = Assert<IsEqual<typeof _total, number>>;

  void (0 as unknown as _StartReturn);
  void (0 as unknown as _StartedHandle);
  void (0 as unknown as _StartedCreated);
  void (0 as unknown as _ExecuteReturn);
  void (0 as unknown as _GetReturn);
  void (0 as unknown as _CountReturn);
}
void _exerciseClient;

// =============================================================================
// HALT OBSERVATION ON WORKFLOW HANDLE
// =============================================================================

type _HaltsNamespaceShape = Assert<
  typeof _workflowHandle.halts extends HaltsNamespaceExternal ? true : false
>;

// =============================================================================
// CLIENT-LEVEL COMPENSATION NAMESPACES — global L1 search keyed by definition name.
// =============================================================================

const _introspectionClient = createTestWorkflowClient({
  order: _orderWorkflow,
});

type _ClientCompensationsTree = Assert<
  IsEqual<
    typeof _introspectionClient.compensations,
    WorkflowClientCompensationsTree<{ order: typeof _orderWorkflow }>
  >
>;

type _ClientCompensationRequestKeys = Assert<
  IsEqual<
    keyof typeof _introspectionClient.compensations.requests,
    "introspectionApprovalRequest"
  >
>;

type _ClientCompensationStepKeys = Assert<
  IsEqual<
    keyof typeof _introspectionClient.compensations.steps,
    "introspectionChargeStep" | "introspectionNoResultStep"
  >
>;

type _ClientApprovalCompNs = Assert<
  IsEqual<
    typeof _introspectionClient.compensations.requests.introspectionApprovalRequest,
    RequestCompensationNamespaceExternal<
      { chargeId: string },
      { cancelled: boolean }
    >
  >
>;

type _ClientChargeCompNs = Assert<
  IsEqual<
    typeof _introspectionClient.compensations.steps.introspectionChargeStep,
    CompensationBlockNamespaceExternal<
      typeof chargeStep,
      { customerId: string; amount: number },
      { status: "refunded" | "manual_review" }
    >
  >
>;

async function _exerciseClientCompensations(): Promise<void> {
  const _handles =
    await _introspectionClient.compensations.requests.introspectionApprovalRequest.find();
  type _Found = Assert<
    IsEqual<
      typeof _handles,
      readonly RequestCompensationUniqueHandleExternal<
        { chargeId: string },
        { cancelled: boolean }
      >[]
    >
  >;
  void (0 as unknown as _Found);

  const _blocks =
    await _introspectionClient.compensations.steps.introspectionChargeStep.find({
      limit: 5,
    });
  type _BlockId = Assert<
    IsEqual<
      (typeof _blocks)[number]["id"],
      CompensationId<typeof chargeStep>
    >
  >;
  void (0 as unknown as _BlockId);

  // @ts-expect-error non-compensable request definitions are absent
  void _introspectionClient.compensations.requests.introspectionPingRequest;
  // @ts-expect-error workflow slot keys are not valid on client-level namespaces
  void _introspectionClient.compensations.steps.chargeStep;
}
void _exerciseClientCompensations;

void (0 as unknown as _CompHandleId);
void (0 as unknown as _CompensationPrimitiveStreams);
void (0 as unknown as _CompHandleHalts);
void (0 as unknown as _CompHandleChildWorkflows);
void (0 as unknown as _ReqCompId);
void (0 as unknown as _HaltsNamespaceShape);
void (0 as unknown as _ClientCompensationsTree);
void (0 as unknown as _ClientCompensationRequestKeys);
void (0 as unknown as _ClientCompensationStepKeys);
void (0 as unknown as _ClientApprovalCompNs);
void (0 as unknown as _ClientChargeCompNs);
