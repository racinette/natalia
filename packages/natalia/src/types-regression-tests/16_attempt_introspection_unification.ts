import { z } from "zod";
import { createTestWorkflowClient } from "./test-client";
import { and, eq, gt, whereTrue } from "../search";
import {
  defineQueue,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "../workflow";
import type {
  AttemptErrorWhereTemplate,
  AttemptFailure,
  StepAttempt,
  AttemptHandle,
  RequestAttemptCancelReason,
  StepAttemptWhereTemplate,
  CompensationBlockRow,
  CompensationId,
  CompensationInfo,
  DeadLetterHandleExternal,
  EntityHandle,
  HaltHandle,
  HaltRecord,
  HaltWhereTemplate,
  HandleWithRow,
  HandlerAttemptsReadNamespace,
  OperatorAttemptsNamespaceExternal,
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate,
  RequestCompensationEscalateToManualOutcome,
  RequestCompensationHandlerContext,
  RequestCompensationInfo,
  RequestCompensationNamespaceExternal,
  RequestCompensationResultFromBlock,
  RequestCompensationRow,
  RequestCompensationTerminalStatus,
  RequestCompensationUniqueHandleExternal,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  RequestHandleExternal,
  SkipOutcome,
  CompensationBlockNamespaceExternal,
  WorkflowClient,
  WorkflowHandleExternal,
} from "../types";
import type { DeadLetterId, RequestId } from "../types/schema";
import type {
  InferRequestCompensationDef,
  InferRequestCompensationErrors,
  InferRequestErrors,
} from "../types/helpers";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity } from "./test-identity";
import { session } from "./test-session";

// =============================================================================
// FIXTURES — compensable / void-comp / plain requests, queue, step undo.
// =============================================================================

type _ForwardErrors = {
  ForwardFail: true;
  ForwardDetail: z.ZodObject<{ code: z.ZodString }>;
};
type _CompErrors = {
  CompFail: true;
  CompDetail: z.ZodObject<{ ticket: z.ZodString }>;
};

const compensableRequest = defineRequest({
  name: "aiuCompensableRequest",
  payload: z.object({ id: z.string() }),
  response: z.object({ ok: z.boolean() }),
  errors: {
    ForwardFail: true,
    ForwardDetail: z.object({ code: z.string() }),
  },
  compensation: {
    result: z.object({ undone: z.boolean() }),
    errors: {
      CompFail: true,
      CompDetail: z.object({ ticket: z.string() }),
    },
  },
});

const voidCompRequest = defineRequest({
  name: "aiuVoidCompRequest",
  payload: z.object({ id: z.string() }),
  response: z.object({ ok: z.boolean() }),
  compensation: { result: z.void() },
});

const plainRequest = defineRequest({
  name: "aiuPlainRequest",
  payload: z.object({ id: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

const emailQueue = defineQueue({
  name: "aiuEmailQueue",
  message: z.object({ userId: z.string() }),
  errors: {
    ProviderDown: true,
    Rejected: z.object({ reason: z.string() }),
  },
});

const chargeStep = defineStep({
  name: "aiuChargeStep",
  args: z.object({ amount: z.number() }),
  result: z.object({ chargeId: z.string() }),
  compensation: {
    result: z.void(),
    async undo(ctx) {
      if (ctx.info.status === "completed") {
        type _CompletedAttempts = Assert<
          IsEqual<
            typeof ctx.info.attempts,
            HandlerAttemptsReadNamespace<StepAttempt>
          >
        >;
        void (0 as unknown as _CompletedAttempts);

        const rows = await ctx.info.attempts.find({
          fields: { attemptNumber: true, status: true, error: true },
        });
        void rows[0]?.attemptNumber;
      }
      if (ctx.info.status === "cancelled") {
        // @ts-expect-error cancelled forward outcomes do not expose result
        void ctx.info.result;
        void ctx.info.reason;
        await ctx.info.attempts.count();
        await ctx.info.attempts.get(1);
      }
    },
  },
  async execute(ctx) {
    return { chargeId: `c-${ctx.args.amount}` };
  },
});

const aiuWorkflow = defineWorkflow({
  name: "aiuWorkflow",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  requests: {
    compensable: compensableRequest,
    voidComp: voidCompRequest,
    plain: plainRequest,
  },
  queues: { email: emailQueue },
  steps: { charge: chargeStep },
  result: z.object({ ok: z.boolean() }),
  async execute(ctx) {
    await ctx.requests.compensable({ id: "x" });
    return { ok: true };
  },
});

const client = createTestWorkflowClient({ aiu: aiuWorkflow });

declare const workflowHandle: WorkflowHandleExternal<typeof aiuWorkflow>;

// =============================================================================
// ROW TYPES + WHERE TEMPLATES
// =============================================================================

declare const _attemptRow: StepAttempt;
type _AttemptFields = Assert<
  IsEqual<
    keyof StepAttempt,
    | "attemptNumber"
    | "status"
    | "startedAt"
    | "endedAt"
    | "error"
    | "interruption"
    | "cancelReason"
  >
>;
type _AttemptStatus = Assert<
  IsEqual<
    StepAttempt["status"],
    "running" | "succeeded" | "failed" | "interrupted" | "cancelled"
  >
>;
// An attempt is not a failure: its error is absent unless it failed.
type _AttemptError = Assert<
  IsEqual<StepAttempt["error"], AttemptFailure | null>
>;
type _AttemptWhere = Assert<IsEqual<StepAttemptWhereTemplate, StepAttempt>>;

declare const _requestAttempt: RequestHandlerAttempt<_ForwardErrors>;
type _RequestAttemptHasAttempt = Assert<
  "attemptNumber" extends keyof typeof _requestAttempt ? true : false
>;
type _RequestAttemptHasManual = Assert<
  "manual" extends keyof typeof _requestAttempt ? true : false
>;
type _RequestAttemptCancelReason = Assert<
  IsEqual<
    (typeof _requestAttempt)["cancelReason"],
    RequestAttemptCancelReason | null
  >
>;
// Queries see every error kind's fields; rows keep the declared/unhandled split.
type _RequestAttemptWhere = Assert<
  IsEqual<
    keyof RequestHandlerAttemptWhereTemplate,
    keyof RequestHandlerAttempt<_ForwardErrors>
  >
>;
type _RequestAttemptWhereError = Assert<
  IsEqual<
    RequestHandlerAttemptWhereTemplate["error"],
    AttemptErrorWhereTemplate | null
  >
>;

declare const _queueAttempt: QueueHandlerAttempt<{
  ProviderDown: true;
  Rejected: z.ZodObject<{ reason: z.ZodString }>;
}>;
type _QueueAttemptHasDeadLetter = Assert<
  "deadLetter" extends keyof typeof _queueAttempt ? true : false
>;
type _QueueAttemptWhere = Assert<
  IsEqual<keyof QueueHandlerAttemptWhereTemplate, keyof typeof _queueAttempt>
>;
// Queue attempts are never cancelled.
type _QueueAttemptStatus = Assert<
  IsEqual<
    (typeof _queueAttempt)["status"],
    "running" | "succeeded" | "failed" | "interrupted"
  >
>;

declare const _haltRow: HaltRecord;
type _HaltWhere = Assert<IsEqual<HaltWhereTemplate, HaltRecord>>;
type _HaltRecordFields = Assert<
  IsEqual<
    keyof HaltRecord,
    | "id"
    | "workflowId"
    | "afterStepId"
    | "status"
    | "errorType"
    | "errorMessage"
    | "errorStacktrace"
    | "errorDetails"
    | "createdAt"
    | "updatedAt"
  >
>;

// =============================================================================
// HANDLER-RUNTIME ATTEMPT READ NAMESPACE — every method + overload.
// =============================================================================

declare const handlerAttempts: HandlerAttemptsReadNamespace<StepAttempt>;

async function _exerciseHandlerAttemptsNamespace(): Promise<void> {
  const _byNumber = await handlerAttempts.get(1);
  type _Get = Assert<IsEqual<typeof _byNumber, StepAttempt | undefined>>;

  const _byNumberMasked = await handlerAttempts.get(1, {
    status: true,
    attemptNumber: true,
  });
  type _GetMasked = Assert<
    IsEqual<
      typeof _byNumberMasked,
      Pick<StepAttempt, "status" | "attemptNumber"> | undefined
    >
  >;

  const _filtered = await handlerAttempts.find(({ attemptNumber }) =>
    gt(attemptNumber, 1),
  );
  type _FindFiltered = Assert<IsEqual<typeof _filtered, readonly StepAttempt[]>>;

  const _filteredMasked = await handlerAttempts.find(
    ({ error }) => eq(error.type, "NetworkError"),
    { fields: { error: true, endedAt: true } },
  );
  type _FindMasked = Assert<
    IsEqual<
      typeof _filteredMasked,
      readonly Pick<StepAttempt, "error" | "endedAt">[]
    >
  >;

  const _many = await handlerAttempts.find({
    sort: [{ path: "attemptNumber", direction: "desc" }],
    limit: 3,
  });
  type _FindMany = Assert<IsEqual<typeof _many, readonly StepAttempt[]>>;

  const _manyMasked = await handlerAttempts.find({
    fields: { status: true },
    sort: [{ path: "attemptNumber", direction: "asc" }],
  });
  type _FindManyMasked = Assert<
    IsEqual<typeof _manyMasked, readonly Pick<StepAttempt, "status">[]>
  >;

  const _viaTrue = await handlerAttempts.find(whereTrue);
  type _ViaTrue = Assert<IsEqual<typeof _viaTrue, readonly StepAttempt[]>>;

  const _unscoped = await handlerAttempts.find();
  type _UnscopedFind = Assert<IsEqual<typeof _unscoped, readonly StepAttempt[]>>;

  for (const row of await handlerAttempts.find()) {
    type _IterRow = Assert<IsEqual<typeof row, StepAttempt>>;
    void row.attemptNumber;
  }

  const _total = await handlerAttempts.count(({ attemptNumber }) =>
    gt(attemptNumber, 0),
  );
  type _Count = Assert<IsEqual<typeof _total, number>>;

  const _unscopedCount = await handlerAttempts.count();
  type _UnscopedCount = Assert<IsEqual<typeof _unscopedCount, number>>;

  // Handler-runtime namespaces omit operator session.
  await handlerAttempts.find(
    // @ts-expect-error handler attempt queries do not accept session
    session,
  );
}
void _exerciseHandlerAttemptsNamespace;

declare const handlerRequestAttempts: HandlerAttemptsReadNamespace<
  RequestHandlerAttempt<_ForwardErrors>,
  RequestHandlerAttemptWhereTemplate
>;

async function _exerciseHandlerRequestAttempts(): Promise<void> {
  const _rows = await handlerRequestAttempts.find(
    ({ error, manual }) => and(eq(manual, true), eq(error.code, "ForwardFail")),
    { fields: { status: true, error: true } },
  );
  type _Row = Assert<
    IsEqual<
      (typeof _rows)[number],
      Pick<RequestHandlerAttempt<_ForwardErrors>, "status" | "error">
    >
  >;
  void (0 as unknown as _Row);
}
void _exerciseHandlerRequestAttempts;

// =============================================================================
// OPERATOR ATTEMPT NAMESPACE — every method + overload + AttemptHandle.
// =============================================================================

declare const operatorAttempts: OperatorAttemptsNamespaceExternal<StepAttempt>;

async function _exerciseOperatorAttemptsNamespace(): Promise<void> {
  const syncHandle = operatorAttempts.get(3);
  type _SyncGet = Assert<IsEqual<typeof syncHandle, AttemptHandle<StepAttempt>>>;

  // @ts-expect-error get is identity-only; prefetch via find fields
  void operatorAttempts.get(3, { status: true, error: true });

  const _handlesByQuery = await operatorAttempts.find(({ attemptNumber }) =>
    eq(attemptNumber, 2),
  );
  type _FindHandles = Assert<
    IsEqual<typeof _handlesByQuery, readonly AttemptHandle<StepAttempt>[]>
  >;

  const _handlesWithRow = await operatorAttempts.find({
    fields: { endedAt: true },
  });
  type _FindWithRow = Assert<
    IsEqual<
      (typeof _handlesWithRow)[number],
      HandleWithRow<AttemptHandle<StepAttempt>, Pick<StepAttempt, "endedAt">>
    >
  >;

  const _handles = await operatorAttempts.find({
    limit: 5,
  });
  type _FindHandlesLimited = Assert<
    IsEqual<typeof _handles, readonly AttemptHandle<StepAttempt>[]>
  >;

  const _handlesWithRow2 = await operatorAttempts.find({
    fields: { status: true },
  });
  type _FindManyWithRow = Assert<
    IsEqual<
      (typeof _handlesWithRow2)[number],
      HandleWithRow<AttemptHandle<StepAttempt>, Pick<StepAttempt, "status">>
    >
  >;

  for (const handle of await operatorAttempts.find()) {
    type _IterHandle = Assert<IsEqual<typeof handle, AttemptHandle<StepAttempt>>>;
    const _row = await handle.fetchRow({ fields: { startedAt: true } });
    type _Fetch = Assert<
      IsEqual<typeof _row, Pick<StepAttempt, "startedAt"> | undefined>
    >;
    void (0 as unknown as _Fetch);
  }

  // A mask may only name fields of the row: a misspelled or removed field
  // is a type error, not an empty projection.
  // @ts-expect-error `failedAt` is not a field of an attempt row
  await operatorAttempts.find({ fields: { failedAt: true } });
  // @ts-expect-error `message` lives under `error`
  await operatorAttempts.find(({ attemptNumber }) => eq(attemptNumber, 1), {
    fields: { attemptNumber: true, message: true },
  });
  // @ts-expect-error fetchRow masks are checked the same way
  await syncHandle.fetchRow({ fields: { type: true } });
  // @ts-expect-error handler-runtime attempt reads are checked too
  await handlerAttempts.get(1, { code: true });
  // @ts-expect-error and so are their finds
  await handlerAttempts.find({ fields: { failedAt: true } });

  const _total = await operatorAttempts.count();
  type _Count = Assert<IsEqual<typeof _total, number>>;

  type _EntityHandleAlias = Assert<
    IsEqual<AttemptHandle<StepAttempt>, EntityHandle<StepAttempt, number>>
  >;
  void (0 as unknown as _EntityHandleAlias);

  type _SyncHandleId = Assert<IsEqual<(typeof syncHandle)["id"], number>>;
  void (0 as unknown as _SyncHandleId);

  const _freshRow = await syncHandle.fetchRow({
    fields: { attemptNumber: true },
  });
  type _FetchRowMasked = Assert<
    IsEqual<typeof _freshRow, Pick<StepAttempt, "attemptNumber"> | undefined>
  >;
  void (0 as unknown as _FetchRowMasked);
}
void _exerciseOperatorAttemptsNamespace;

// =============================================================================
// HALTS NAMESPACE + HALT HANDLE — full QueryableNamespace surface.
// =============================================================================

async function _exerciseHaltsNamespace(): Promise<void> {
  const _syncHalt = workflowHandle.halts.get(42);
  type _SyncHalt = Assert<IsEqual<typeof _syncHalt, HaltHandle>>;

  // @ts-expect-error get is identity-only; prefetch via find fields
  void workflowHandle.halts.get(42, {
    status: true,
    errorMessage: true,
  });

  const _found = await workflowHandle.halts.find(
    ({ status, afterStepId }) =>
      and(eq(status, "pending"), eq(afterStepId, 10)),
  );
  type _FoundHalts = Assert<IsEqual<typeof _found, readonly HaltHandle[]>>;

  const _foundWithRow = await workflowHandle.halts.find({
    fields: { errorType: true, workflowId: true },
  });
  type _FoundHaltRow = Assert<
    IsEqual<
      (typeof _foundWithRow)[number],
      HandleWithRow<HaltHandle, Pick<HaltRecord, "errorType" | "workflowId">>
    >
  >;

  const many = await workflowHandle.halts.find();
  type _ManyHalts = Assert<IsEqual<typeof many, readonly HaltHandle[]>>;

  for (const haltHandle of many) {
    type _HaltId = Assert<IsEqual<(typeof haltHandle)["id"], number>>;
    void (0 as unknown as _HaltId);

    const _row = await haltHandle.fetchRow();
    type _FullRow = Assert<IsEqual<typeof _row, HaltRecord | undefined>>;
    void (0 as unknown as _FullRow);

    const _masked = await haltHandle.fetchRow({
      fields: { status: true, errorMessage: true },
    });
    type _MaskedRow = Assert<
      IsEqual<
        typeof _masked,
        Pick<HaltRecord, "status" | "errorMessage"> | undefined
      >
    >;
    void (0 as unknown as _MaskedRow);
  }

  const _total = await workflowHandle.halts.count(
    ({ status }) => eq(status, "resolved"),
  );
  type _HaltCount = Assert<IsEqual<typeof _total, number>>;

  // @ts-expect-error halts namespace has no skip()
  void workflowHandle.halts.skip;
}
void _exerciseHaltsNamespace;

// =============================================================================
// FORWARD REQUEST HANDLE — attempts on all requests; `.compensation` conditional.
// =============================================================================

type _CompRequestHandle = RequestHandleExternal<
  "aiuCompensableRequest",
  { id: string },
  { ok: boolean },
  { ok: boolean },
  InferRequestErrors<typeof compensableRequest>,
  InferRequestCompensationDef<typeof compensableRequest>,
  InferRequestCompensationErrors<typeof compensableRequest>,
  RequestCompensationResultFromBlock<
    InferRequestCompensationDef<typeof compensableRequest>
  >
>;

type _PlainRequestHandle = RequestHandleExternal<
  "aiuPlainRequest",
  { id: string },
  { ok: boolean },
  { ok: boolean },
  Record<string, never>,
  undefined,
  Record<string, never>,
  unknown
>;

type _CompHasCompensationProperty = Assert<
  "compensation" extends keyof _CompRequestHandle ? true : false
>;
type _PlainOmitsCompensation = Assert<
  "compensation" extends keyof _PlainRequestHandle ? false : true
>;

async function _exerciseForwardRequestHandles(): Promise<void> {
  const compId = "req-1" as RequestId<"aiuCompensableRequest">;
  const compHandle = client.requests.aiuCompensableRequest.get(compId);
  type _Handle = Assert<IsEqual<typeof compHandle, _CompRequestHandle>>;

  type _ForwardAttemptsNs = Assert<
    IsEqual<
      typeof compHandle.attempts,
      OperatorAttemptsNamespaceExternal<
        RequestHandlerAttempt<InferRequestErrors<typeof compensableRequest>>,
        RequestHandlerAttemptWhereTemplate
      >
    >
  >;
  void (0 as unknown as _ForwardAttemptsNs);

  await compHandle.attempts.find(
    ({ error }) => eq(error.code, "ForwardFail"),
    { fields: { manual: true, error: true } },
  );

  await compHandle.compensation.fetchRow({
    fields: { status: true, payload: true },
  });
  const compSkip: SkipOutcome<RequestCompensationTerminalStatus> =
    await compHandle.compensation.skip({
      undone: true,
    });
  void compSkip;

  const compEscalation: RequestCompensationEscalateToManualOutcome =
    await compHandle.compensation.escalateToManual({
      code: "CompFail",
      message: "Needs operator",
    });
  void compEscalation;

  type _CompAttemptsUseCompErrors = Assert<
    IsEqual<
      typeof compHandle.compensation.attempts,
      OperatorAttemptsNamespaceExternal<
        RequestHandlerAttempt<
          InferRequestCompensationErrors<typeof compensableRequest>
        >,
        RequestHandlerAttemptWhereTemplate
      >
    >
  >;
  void (0 as unknown as _CompAttemptsUseCompErrors);

  await compHandle.compensation.attempts.find(
    ({ error }) => eq(error.code, "CompFail"),
  );

  const plainId = "req-2" as RequestId<"aiuPlainRequest">;
  const plainHandle = client.requests.aiuPlainRequest.get(plainId);
  type _PlainHandle = Assert<IsEqual<typeof plainHandle, _PlainRequestHandle>>;
  // @ts-expect-error non-compensable requests omit `.compensation`
  void plainHandle.compensation;
  await plainHandle.attempts.count();

  const voidId = "req-3" as RequestId<"aiuVoidCompRequest">;
  const voidHandle = client.requests.aiuVoidCompRequest.get(voidId);
  await voidHandle.compensation.skip();
  // @ts-expect-error void compensation skip does not accept a result argument
  await voidHandle.compensation.skip({ undone: true });
}
void _exerciseForwardRequestHandles;

// =============================================================================
// REQUEST COMPENSATION INFO — all forward-outcome variants + forward error typing.
// =============================================================================

type _ForwardInfoCompleted = RequestCompensationInfo<
  { ok: boolean },
  InferRequestErrors<typeof compensableRequest>
>;
type _CompletedHasResponse = Assert<
  Extract<_ForwardInfoCompleted, { status: "completed" }> extends {
    response: { ok: boolean };
    attempts: HandlerAttemptsReadNamespace<
      RequestHandlerAttempt<InferRequestErrors<typeof compensableRequest>>,
      RequestHandlerAttemptWhereTemplate
    >;
  }
    ? true
    : false
>;

type _ForwardInfoCancelled = Extract<
  RequestCompensationInfo<
    { ok: boolean },
    InferRequestErrors<typeof compensableRequest>
  >,
  { status: "cancelled" }
>;
type _CancelledHasReason = Assert<
  IsEqual<
    _ForwardInfoCancelled["reason"],
    "timeout" | "scope_exit" | "workflow_ended"
  >
>;
type _ForwardInfoCancelledAttempts = Assert<
  IsEqual<
    _ForwardInfoCancelled["attempts"],
    HandlerAttemptsReadNamespace<
      RequestHandlerAttempt<InferRequestErrors<typeof compensableRequest>>,
      RequestHandlerAttemptWhereTemplate
    >
  >
>;

client.requests.aiuCompensableRequest.registerHandler(
  async (_ctx) => ({ ok: true }),
  {
    compensation: {
      handler: async (ctx) => {
        type _Ctx = Assert<
          typeof ctx extends RequestCompensationHandlerContext<
            InferRequestCompensationErrors<typeof compensableRequest>,
            { id: string },
            { ok: boolean },
            InferRequestErrors<typeof compensableRequest>
          >
            ? true
            : false
        >;
        void (0 as unknown as _Ctx);

        if (ctx.forward.status === "completed") {
          void ctx.forward.response.ok;
          await ctx.forward.attempts.find({
            fields: { error: true },
          });
          return { undone: !ctx.forward.response.ok };
        }
        return { undone: false };
      },
      retryPolicy: { timeoutSeconds: 30 },
    },
  },
);

// =============================================================================
// HANDLER REGISTRATIONS (DECLARATIVE RETENTION ON DEFINITIONS, #24)
// =============================================================================

client.queues.aiuEmailQueue.registerHandler(async (_ctx) => undefined, {
  retryPolicy: { maxAttempts: 2 },
});

client.requests.aiuCompensableRequest.registerHandler(
  async (_ctx) => ({ ok: true }),
  {
    retryPolicy: { maxAttempts: 1 },
  },
);

// =============================================================================
// DEAD-LETTER HANDLE — operator attempt namespace.
// =============================================================================

async function _exerciseDeadLetterAttempts(): Promise<void> {
  const deadLetterId = "dl-1" as DeadLetterId<"aiuEmailQueue">;
  const handle: DeadLetterHandleExternal<
    "aiuEmailQueue",
    { userId: string },
    InferRequestErrors<typeof emailQueue>
  > = client.queues.aiuEmailQueue.deadLetters.get(deadLetterId);

  type _AttemptsNs = Assert<
    IsEqual<
      typeof handle.attempts,
      OperatorAttemptsNamespaceExternal<
        QueueHandlerAttempt<InferRequestErrors<typeof emailQueue>>,
        QueueHandlerAttemptWhereTemplate
      >
    >
  >;
  void (0 as unknown as _AttemptsNs);

  // @ts-expect-error get is identity-only; prefetch via find fields
  void handle.attempts.get(1, { code: true, deadLetter: true });

  await handle.attempts.find(
    ({ deadLetter }) => eq(deadLetter, true),
  );
}
void _exerciseDeadLetterAttempts;

// =============================================================================
// COMPENSATION BLOCK ROW — `halt` column removed; use `workflow.halts`.
// =============================================================================

declare const _compBlockRow: CompensationBlockRow<
  "aiuChargeStep",
  { amount: number },
  { undone: boolean }
>;
type _CompBlockHasHaltedAt = Assert<
  "haltedAt" extends keyof typeof _compBlockRow ? true : false
>;
// @ts-expect-error compensation block rows no longer embed a halt snapshot
void _compBlockRow.halt;

declare const _compBlockHandle: RequestCompensationUniqueHandleExternal<
  { id: string },
  { undone: boolean },
  _CompErrors
>;
type _CompBlockHandleId = Assert<
  IsEqual<
    typeof _compBlockHandle,
    RequestCompensationUniqueHandleExternal<
      { id: string },
      { undone: boolean },
      _CompErrors
    >
  >
>;
type _CompBlockHandleHasId = Assert<
  "id" extends keyof typeof _compBlockHandle ? true : false
>;
void (0 as unknown as _CompBlockHandleId);
void (0 as unknown as _CompBlockHandleHasId);

async function _exerciseCompBlockHandleFetchRow(): Promise<void> {
  const _row = await _compBlockHandle.fetchRow({
    fields: { status: true, payload: true },
  });
  type _Row = Assert<
    IsEqual<
      typeof _row,
      | Pick<
          RequestCompensationRow<{ id: string }, { undone: boolean }>,
          "status" | "payload"
        >
      | undefined
    >
  >;
  void (0 as unknown as _Row);
}
void _exerciseCompBlockHandleFetchRow;

declare const _compId: CompensationId<typeof chargeStep>;
void _compId;

// =============================================================================
// COMPENSATION INFO (STEP) — attempts namespace on every variant.
// =============================================================================

type _StepCompInfoCompleted = Extract<
  CompensationInfo<{ chargeId: string }>,
  { status: "completed" }
>;
type _StepCompInfoAttempts = Assert<
  IsEqual<
    _StepCompInfoCompleted["attempts"],
    HandlerAttemptsReadNamespace<StepAttempt>
  >
>;

type _StepCompInfoCancelled = Extract<
  CompensationInfo<{ chargeId: string }>,
  { status: "cancelled" }
>;
type _StepCancelledAttempts = Assert<
  IsEqual<
    _StepCompInfoCancelled["attempts"],
    HandlerAttemptsReadNamespace<StepAttempt>
  >
>;
type _StepCancelledReason = Assert<
  IsEqual<
    _StepCompInfoCancelled["reason"],
    "timeout" | "attempts_exhausted" | "scope_exit" | "workflow_ended"
  >
>;
type _StepCancelledNoResult = Assert<
  "result" extends keyof _StepCompInfoCancelled ? false : true
>;
void (0 as unknown as _StepCancelledNoResult);

// =============================================================================
// CLIENT-LEVEL COMPENSATION NAMESPACES — global L1 search keyed by definition name.
// =============================================================================

type _ClientCompensationRequestKeys = Assert<
  IsEqual<
    keyof typeof client.compensations.requests,
    "aiuCompensableRequest" | "aiuVoidCompRequest"
  >
>;
type _ClientCompensationStepKeys = Assert<
  IsEqual<keyof typeof client.compensations.steps, "aiuChargeStep">
>;

type _DirectClientStepNs =
  WorkflowClient<{ aiu: typeof aiuWorkflow }>["compensations"]["steps"]["aiuChargeStep"];

type _DirectStepCompNs = Assert<
  _DirectClientStepNs extends CompensationBlockNamespaceExternal<
    typeof chargeStep,
    { amount: number },
    void
  >
    ? true
    : false
>;

type _VoidCompNs = Assert<
  IsEqual<
    typeof client.compensations.requests.aiuVoidCompRequest,
    RequestCompensationNamespaceExternal<{ id: string }, void>
  >
>;

async function _exerciseClientCompensationNamespaces(): Promise<void> {
  const handles =
    await client.compensations.requests.aiuCompensableRequest.find();
  const found = handles[0];
  if (found) {
    void found.id;
    await found.fetchRow({ fields: { status: true } });
    await found.attempts.find(
      ({ error }) => eq(error.code, "CompFail"),
    );
  }

  const _blocks = await client.compensations.steps.aiuChargeStep.find({
    limit: 10,
  });
  type _Blocks = Assert<
    IsEqual<
      (typeof _blocks)[number]["id"],
      CompensationId<typeof chargeStep>
    >
  >;
  void (0 as unknown as _Blocks);

  // @ts-expect-error non-compensable request definitions are absent from client.compensations.requests
  void client.compensations.requests.aiuPlainRequest;
  // @ts-expect-error workflow slot keys are not valid on client-level namespaces
  void client.compensations.steps.charge;
}
void _exerciseClientCompensationNamespaces;

// =============================================================================
// REMOVED PUBLIC ACCESSOR INTERFACES
// =============================================================================

// @ts-expect-error AttemptAccessor was removed
import type { AttemptAccessor as _RemovedAttemptAccessor } from "../types";
// @ts-expect-error RequestHandlerAttemptAccessor was removed
import type { RequestHandlerAttemptAccessor as _RemovedRequestAttemptAccessor } from "../types";
// @ts-expect-error QueueHandlerAttemptAccessor was removed
import type { QueueHandlerAttemptAccessor as _RemovedQueueAttemptAccessor } from "../types";

void client;
void chargeStep;
void _attemptRow;
void _haltRow;
