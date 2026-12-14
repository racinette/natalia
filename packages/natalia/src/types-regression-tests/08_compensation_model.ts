import { z } from "zod";
import { createTestWorkflowClient } from "./test-client";
import {
  defineQueue,
  defineRequest,
  defineStep,
  defineTopic,
  defineWorkflow,
  defineWorkflowHeader,
} from "../workflow";
import type {
  AttributeDefinitions,
  ChannelDefinitions,
  CompensationId,
  CompensationInfo,
  EventDefinitions,
  PatchDefinitions,
  QueueDefinitions,
  RequestCompensationInfo,
  RequestDefinitions,
  RngDefinitions,
  StepCompensationUndoContext,
  StepDefinitions,
  StreamDefinitions,
  TopicDefinitions,
} from "../types";
import type {
  TopLevelWorkflowDefinitions,
  WorkflowDefinitions,
} from "../types/definitions/workflow-headers";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity } from "./test-identity";

// =============================================================================
// FIXTURES — non-compensable dependencies usable inside a compensation block.
// =============================================================================

const refundStep = defineStep({
  name: "compRefundStep",
  args: z.object({ chargeId: z.string() }),
  result: z.object({ refundId: z.string() }),
  async execute(ctx) {
    return { refundId: `refund:${ctx.args.chargeId}` };
  },
});

const reconcileRequest = defineRequest({
  name: "compReconcileRequest",
  payload: z.object({ chargeId: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

const undoChildHeader = defineWorkflowHeader({
  name: "compUndoChild",
  args: z.object({ chargeId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: explicitKeyIdentity,
});

const undoQueue = defineQueue({
  name: "compUndoQueue",
  message: z.object({ chargeId: z.string() }),
  defaultTtl: 3600,
});

const undoTopic = defineTopic({
  name: "compUndoTopic",
  record: z.object({ event: z.string() }),
  metadata: z.object({ source: z.string() }),
});

// =============================================================================
// STEP COMPENSATION DEFINITION — full Part 2 surface.
//
// Declares per-instance primitives (channels/streams/events/attributes),
// dependency keys (steps/requests/queues/topics/childWorkflows), and an
// optional `result` schema. The `undo` callback receives `ctx.args` (original
// step args, decoded) and `ctx.info` (forward outcome snapshot).
// =============================================================================

const chargeStepArgs = z.object({ customerId: z.string(), amount: z.number() });
const chargeStepResult = z.object({ chargeId: z.string(), amount: z.number() });

const chargeStep = defineStep({
  name: "compChargeStep",
  args: chargeStepArgs,
  result: chargeStepResult,
  compensation: {
    // Per-instance primitives (channels/streams/events/attributes).
    channels: { undoNotification: z.object({ note: z.string() }) },
    streams: { undoAudit: z.object({ entry: z.string() }) },
    events: { undoSettled: true },
    attributes: { undoProgress: z.object({ percent: z.number() }) },

    // Dependencies.
    steps: { refundStep },
    requests: { reconcileRequest },
    queues: { undoQueue },
    topics: { undoTopic },
    childWorkflows: { undoChild: undoChildHeader },

    // Outcome schema.
    result: z.object({
      status: z.enum(["refunded", "manual_review"]),
      refundId: z.string().optional(),
    }),

    async undo(ctx) {
      // ---------------------------------------------------------------------
      // Original step args are typed as `InferOutput<TArgs>`.
      // ---------------------------------------------------------------------
      type _Args = Assert<
        IsEqual<typeof ctx.args, { customerId: string; amount: number }>
      >;

      // ---------------------------------------------------------------------
      // Forward outcome info — discriminated on `status`.
      // ---------------------------------------------------------------------
      type _Info = Assert<
        typeof ctx.info extends CompensationInfo<{
          chargeId: string;
          amount: number;
        }>
          ? true
          : false
      >;

      if (ctx.info.status === "completed") {
        const refund = await ctx.steps.refundStep({
          chargeId: ctx.info.result.chargeId,
        });
        return { status: "refunded" as const, refundId: refund.refundId };
      }

      if (ctx.info.status === "cancelled") {
        type _Reason = Assert<
          IsEqual<
            typeof ctx.info.reason,
            "timeout" | "attempts_exhausted" | "scope_exit" | "workflow_ended"
          >
        >;
        // Cancelled forward outcomes do not expose a `result`.
        // @ts-expect-error cancelled forward outcomes do not expose a result
        void ctx.info.result;

        // `attempts` is available so compensation can reconcile external state.
        await ctx.info.attempts.count();
        const _latest = await ctx.info.attempts.find({
          sort: [{ path: "attemptNumber", direction: "desc" }],
          limit: 1,
        });
        void _latest[0]?.status;
        void _latest[0]?.error?.type;
      }

      // Unified ChildWorkflowUnifiedAccessor works inside compensation undo (#16).
      const _undoChildRes = await ctx.childWorkflows.undoChild(
        { chargeId: "c-1" },
        { metadata: undefined, deadline: 30 },
      );
      void _undoChildRes;

      // ---------------------------------------------------------------------
      // Compensation context only sees its declared dependencies.
      // ---------------------------------------------------------------------

      // @ts-expect-error compensation undo has no `ctx.errors`
      void ctx.errors;

      // @ts-expect-error compensation undo cannot see workflow-only steps
      void ctx.steps.workflowOnlyStep;

      // @ts-expect-error compensation undo cannot see workflow-only requests
      void ctx.requests.workflowOnlyRequest;

      ctx.queues.undoQueue.enqueue({ chargeId: "c-1" });
      ctx.topics.undoTopic.publish(
        { event: "undo.started" },
        { metadata: { source: "compensation" } },
      );

      ctx.attributes.undoProgress.set({ percent: 50 });

      // @ts-expect-error compensation attribute value must match schema
      ctx.attributes.undoProgress.set({ percent: "half" });

      return { status: "manual_review" as const };
    },
  },
  async execute(ctx) {
    return { chargeId: `charge:${ctx.args.customerId}`, amount: ctx.args.amount };
  },
});

type _ChargeUndoCtx = Parameters<
  NonNullable<(typeof chargeStep)["compensation"]>["undo"]
>[0];

type _UndoCtx = Assert<
  Pick<_ChargeUndoCtx, "args" | "info"> extends Pick<
    StepCompensationUndoContext<
      ChannelDefinitions,
      StreamDefinitions,
      EventDefinitions,
      AttributeDefinitions,
      StepDefinitions,
      RequestDefinitions,
      QueueDefinitions,
      TopicDefinitions,
      WorkflowDefinitions,
      TopLevelWorkflowDefinitions,
      PatchDefinitions,
      RngDefinitions,
      typeof chargeStepArgs,
      typeof chargeStepResult
    >,
    "args" | "info"
  >
    ? true
    : false
>;

// =============================================================================
// COMPENSATION-ID BRAND — distinct per compensable step at the type level.
// =============================================================================

declare const _chargeCompensationId: CompensationId<typeof chargeStep>;

type _CompensationIdIsString = Assert<
  typeof _chargeCompensationId extends string ? true : false
>;

// Branded ids from different compensable steps are not interchangeable.
declare const _otherCompensableStep: typeof refundStep;
declare const _otherId: CompensationId<typeof _otherCompensableStep>;
type _BrandSeparation = Assert<
  IsEqual<typeof _chargeCompensationId, typeof _otherId> extends false
    ? true
    : false
>;

// =============================================================================
// DEPENDENCY FILTERING — compensation deps cannot themselves be compensable.
// =============================================================================

// @ts-expect-error compensation steps cannot themselves be compensable
defineStep({
  name: "compRecursiveCompensableStep",
  args: z.object({ chargeId: z.string() }),
  result: z.object({ ok: z.boolean() }),
  compensation: {
    result: z.void(),
    steps: { chargeStep },
    async undo(_ctx) {},
  },
  async execute() {
    return { ok: true };
  },
});

// =============================================================================
// REQUEST COMPENSATION
//
// Declared on the request via `compensation: true | { result }`. Forward and
// compensation handlers register together on `client.requests.<name>.registerHandler`.
// =============================================================================

const approvalRequest = defineRequest({
  name: "compApprovalRequest",
  payload: z.object({ chargeId: z.string() }),
  response: z.object({ approved: z.boolean() }),
  compensation: {
    result: z.object({ cancelled: z.boolean() }),
  },
});

// `compensation: true` — no result schema; handler returns void or throws
// `ctx.errors.X(...)` to enter manual mode.
const manualReviewRequest = defineRequest({
  name: "compManualReviewRequest",
  payload: z.object({ chargeId: z.string() }),
  response: z.object({ accepted: z.boolean() }),
  compensation: {
    result: z.void(),
    errors: {
      NeedsOperator: true,
    },
  },
});

const compRequestsWorkflow = defineWorkflow({
  name: "compRequestsWorkflow",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  requests: {
    compApproval: approvalRequest,
    compManualReview: manualReviewRequest,
  },
  result: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});

const compRequestsClient = createTestWorkflowClient({
  compRequestsWorkflow,
});

const unregisterApprovalCompensation =
  compRequestsClient.requests.compApprovalRequest.registerHandler(
    async (_ctx) => ({ approved: true }),
    {
      compensation: {
        handler: async (ctx) => {
          type _Payload = Assert<
            IsEqual<typeof ctx.payload, { chargeId: string }>
          >;
          type _Forward = Assert<
            typeof ctx.forward extends RequestCompensationInfo<{ approved: boolean }>
              ? true
              : false
          >;
          if (ctx.forward.status === "completed") {
            return { cancelled: !ctx.forward.response.approved };
          }
          // Reconciliation stub: no remote reservation found for payload.
          return { cancelled: false };
        },
        retryPolicy: { timeoutSeconds: 30 },
      },
    },
  );
void unregisterApprovalCompensation;

const unregisterManualReviewCompensation =
  compRequestsClient.requests.compManualReviewRequest.registerHandler(
    async (_ctx) => ({ accepted: true }),
    {
      compensation: {
        handler: async (ctx) => {
          type _Payload = Assert<
            IsEqual<typeof ctx.payload, { chargeId: string }>
          >;

          if (ctx.forward.status === "completed") {
            type _Response = Assert<
              IsEqual<typeof ctx.forward.response, { accepted: boolean }>
            >;
            return;
          }

          if (ctx.forward.status === "cancelled") {
            type _Reason = Assert<
              IsEqual<
                typeof ctx.forward.reason,
                "timeout" | "scope_exit" | "workflow_ended"
              >
            >;
            // @ts-expect-error cancelled request outcomes do not expose a response
            void ctx.forward.response;
          }

          throw ctx.errors.NeedsOperator("Operator must review compensation", {
            manual: true,
          });
        },
        retryPolicy: { timeoutSeconds: 30, totalTimeoutSeconds: 120 },
      },
    },
  );
void unregisterManualReviewCompensation;

// Inline `undo` on the request definition is rejected — handlers register via
// `client.requests.<name>.registerHandler({ compensation: { handler, ... } })`.
defineRequest({
  name: "compInlineUndoRejected",
  payload: z.object({ chargeId: z.string() }),
  response: z.object({ ok: z.boolean() }),
  // @ts-expect-error compensation blocks do not accept inline undo callbacks
  compensation: {
    result: z.object({ undone: z.boolean() }),
    async undo() {
      return { undone: true };
    },
  },
});

// Non-compensable requests cannot have a compensation handler registered.
const nonCompensableRequest = defineRequest({
  name: "compNonCompensableRequest",
  payload: z.object({ chargeId: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

const nonCompensableWorkflow = defineWorkflow({
  name: "compNonCompensableWorkflow",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  requests: { nonCompensable: nonCompensableRequest },
  result: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});

const nonCompensableClient = createTestWorkflowClient({ nonCompensableWorkflow });

nonCompensableClient.requests.compNonCompensableRequest.registerHandler(
  async (_ctx) => ({ ok: true }),
  {
    // @ts-expect-error non-compensable requests cannot register compensation handlers
    compensation: {
    result: z.void(),
      handler: async () => undefined,
      retryPolicy: { timeoutSeconds: 30 },
    },
  },
);

// Compensable requests cannot themselves be compensation dependencies.
// @ts-expect-error compensation requests cannot themselves be compensable
defineStep({
  name: "compRequestRecursiveCompensableStep",
  args: z.object({ chargeId: z.string() }),
  result: z.object({ ok: z.boolean() }),
  compensation: {
    result: z.void(),
    requests: { approvalRequest },
    async undo(_ctx) {},
  },
  async execute() {
    return { ok: true };
  },
});

// =============================================================================
// VOID-RESULT COMPENSATION
//
// When the compensation declares no `result` schema, the `undo` callback
// returns `void` and the compensation block instance's outcome is `void`.
// =============================================================================

const voidResultStep = defineStep({
  name: "compVoidResultStep",
  args: z.object({ id: z.string() }),
  result: z.object({ ok: z.boolean() }),
  compensation: {
    result: z.void(),
    async undo(_ctx) {
      // No return value required.
    },
  },
  async execute() {
    return { ok: true };
  },
});
void voidResultStep;

// =============================================================================
// REMOVED WORKFLOW-LEVEL COMPENSATION SURFACES
// =============================================================================

const childWorkflow = defineWorkflow({
  name: "compChild",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  result: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});

// @ts-expect-error workflow-level compensation hooks are removed
defineWorkflow({
  name: "compensationModelRemovedBeforeHook",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  result: z.void(),
  async beforeCompensate() {},
  async execute() {},
});

export const compensationModelAcceptanceWorkflow = defineWorkflow({
  name: "compensationModelAcceptance",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  steps: { chargeStep },
  requests: { approvalRequest },
  childWorkflows: { childWorkflow },
  result: z.object({ ok: z.boolean() }),
  async execute(ctx) {
    const charge = await ctx.steps.chargeStep({
      customerId: "cust-1",
      amount: 10,
    });

    await ctx.requests.approvalRequest({ chargeId: charge.chargeId });

    const entry = ctx.steps.chargeStep({ customerId: "cust-2", amount: 20 });
    // @ts-expect-error compensation is definition-bound, not call-site-bound
    void entry.compensate(async () => undefined);
    // @ts-expect-error general ad hoc compensation registration is removed
    void ctx.addCompensation(async () => undefined);

    const child = ctx.childWorkflows.childWorkflow(undefined, { metadata: undefined });
    // @ts-expect-error child compensation is no longer call-site-bound
    void child.compensate(async () => undefined);

    return { ok: true };
  },
});

// Introspection over compensation block instances (status, result, args,
// skip, find by query, count, etc.) is verified in step 12.
