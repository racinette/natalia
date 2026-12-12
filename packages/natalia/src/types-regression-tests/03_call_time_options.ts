import { z } from "zod";
import {
  defineRequest,
  defineStep,
  defineWorkflow,
  defineWorkflowHeader,
} from "../workflow";
import type {
  AwaitableEntry,
  ExternalWorkflowHandle,
  RetryPolicyOptions,
  StepBoundary,
  TimeBoundary,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity, idArgIdentity } from "./test-identity";

type IsAny<T> = 0 extends 1 & T ? true : false;

// =============================================================================
// RETRY POLICY OPTIONS — retry behavior only (no workflow-side deadlines).
// =============================================================================

const _retryPolicy: RetryPolicyOptions = {
  intervalSeconds: 1,
  backoffRate: 2,
  maxIntervalSeconds: 60,
  timeoutSeconds: 5, // per-attempt execution timeout
};

// @ts-expect-error retry policy no longer owns total workflow-side deadlines
const _retryPolicyNoDeadline: RetryPolicyOptions = { deadline: 30 };

const _timeBoundaryRel: TimeBoundary = 30;
const _timeBoundaryAbs: TimeBoundary = new Date("2027-01-01T00:00:00.000Z");
void _timeBoundaryRel;
void _timeBoundaryAbs;
// @ts-expect-error TimeBoundary rejects attempt-cap objects (those belong on StepBoundary only)
const _badTimeBoundary: TimeBoundary = { maxAttempts: 3 };
void _badTimeBoundary;

// =============================================================================
// STEP BOUNDARY — workflow-side observation boundary.
// =============================================================================

const _relativeBoundary: StepBoundary = 30;
const _dateBoundary: StepBoundary = new Date("2027-01-01T00:00:00.000Z");
const _attemptBoundary: StepBoundary = { maxAttempts: 5 };
const _secondsAndAttemptsBoundary: StepBoundary = { seconds: 30, maxAttempts: 3 };
const _deadlineAndAttemptsBoundary: StepBoundary = {
  deadline: new Date("2027-01-01T00:00:00.000Z"),
  maxAttempts: 3,
};

// @ts-expect-error StepBoundary uses `deadline`, not `deadlineUntil`
const _invalidBoundary: StepBoundary = { deadlineUntil: new Date() };

// =============================================================================
// FIXTURES
// =============================================================================

const TimedStepArgs = z.object({ id: z.string() });
const TimedStepResult = z.object({ value: z.string() });

const timedStep = defineStep({
  name: "timedStep",
  args: TimedStepArgs,
  result: TimedStepResult,
  async execute(ctx) {
    return { value: ctx.args.id };
  },
});

const childHeader = defineWorkflowHeader({
  name: "callTimeOptionsChild",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.object({ childValue: z.string() }),
  identity: idArgIdentity,
  channels: {
    cancel: z.object({ reason: z.string() }),
    nudge: z.object({ at: z.string() }),
  },
  errors: {
    ChildFailed: z.object({ reason: z.string() }),
  },
});

const externalHeader = defineWorkflowHeader({
  name: "callTimeOptionsExternal",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  channels: {
    ping: z.object({ at: z.string() }),
  },
});

const humanReviewRequest = defineRequest({
  name: "humanReview",
  payload: z.object({ documentId: z.string() }),
  response: z.object({ approved: z.boolean() }),
});

// =============================================================================
// CALL-TIME OPTIONS — the core acceptance.
// =============================================================================

export const callTimeOptionsAcceptanceWorkflow = defineWorkflow({
  name: "callTimeOptionsAcceptance",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  steps: { timedStep },
  childWorkflows: { child: childHeader },
  externalWorkflows: { ops: externalHeader, child: childHeader },
  requests: { humanReview: humanReviewRequest },
  result: z.object({ ok: z.boolean() }),
  async execute(ctx) {
    // -------------------------------------------------------------------------
    // STEPS
    //
    // Three overloads:
    //   - (args)                                 → T directly
    //   - (args, { retry })                      → T directly (retry-only)
    //   - (args, { retry?, timeout })            → timeout union
    // -------------------------------------------------------------------------

    const _directStep = await ctx.steps.timedStep({ id: "s-1" });
    type _DirectStepNoAny = Assert<IsAny<typeof _directStep> extends false ? true : false>;
    type _DirectStepResult = Assert<IsEqual<typeof _directStep, { value: string }>>;

    const _retryOnlyStep = await ctx.steps.timedStep(
      { id: "s-1r" },
      { retry: { intervalSeconds: 1, backoffRate: 2 } },
    );
    type _RetryOnlyStepResult = Assert<IsEqual<typeof _retryOnlyStep, { value: string }>>;

    const timedStepResult = await ctx.steps.timedStep(
      { id: "s-2" },
      { retry: { intervalSeconds: 1 }, timeout: { maxAttempts: 3 } },
    );
    type _TimedStepResult = Assert<
      IsEqual<
        typeof timedStepResult,
        | { ok: true; result: { value: string } }
        | { ok: false; status: "timeout" }
      >
    >;

    if (!timedStepResult.ok) {
      type _TimedStepStatus = Assert<IsEqual<typeof timedStepResult.status, "timeout">>;
    }

    // -------------------------------------------------------------------------
    // CHILD WORKFLOWS
    //
    // Overloads:
    //   - (args, { metadata, delay? })            → success-or-failure union
    //   - (args, { metadata, deadline, delay? })  → success-or-failure-or-timeout union
    //
    // Children are not retried by the parent; there is no `retry` option.
    //
    // AttachedChildWorkflowEntry: awaitable for the success/failure union only
    // (no `channels.*.send` on the direct entry; no `identity` on invocation opts).
    // -------------------------------------------------------------------------

    const childEntry = ctx.childWorkflows.child(
      {
        id: "c-1",
      },
      { metadata: undefined },
    );

    type _ChildEntryAwaitable = Assert<
      typeof childEntry extends AwaitableEntry<infer _> ? true : false
    >;
    type _ChildEntryNoChannelsKey = Assert<
      "channels" extends keyof typeof childEntry ? false : true
    >;

    ctx.childWorkflows.child(
      { id: "c-1" },
      // @ts-expect-error child workflow options omit identity (independent roots use externalWorkflows.start)
      { metadata: undefined, identity: { id: "c-1" } },
    );

    // The entry is awaitable for the success/failure union:
    const _child = await childEntry;
    type _ChildHasSuccessBranch = Assert<
      Extract<typeof _child, { ok: true; result: { childValue: string } }> extends never
        ? false
        : true
    >;
    type _ChildHasFailedBranch = Assert<
      Extract<typeof _child, { ok: false; status: "failed" }> extends never
        ? false
        : true
    >;
    type _ChildHasNoTimeoutBranch = Assert<
      Extract<typeof _child, { ok: false; status: "timeout" }> extends never
        ? true
        : false
    >;

    await ctx.scope(
      "callTimeChildChannels",
      { c: ctx.childWorkflows.child({ id: "c-1b" }, { metadata: undefined }) },
      async (sctx, { c }) => {
        const sendReturn: void = c.channels.cancel.send({ reason: "user" });
        void sendReturn;
        c.channels.nudge.send({ at: "2027-01-01T00:00:00.000Z" });
        await sctx.join(c);
        return undefined;
      },
    );

    // Deadline overload (`deadline: TimeBoundary`) adds `{ ok: false; status: "timeout" }`.
    const _timedChild = await ctx.childWorkflows.child(
      { id: "c-2" },
      { metadata: undefined, delay: 5, deadline: 60 },
    );
    type _TimedChildHasTimeout = Assert<
      Extract<typeof _timedChild, { ok: false; status: "timeout" }> extends never
        ? false
        : true
    >;

    const _absDeadlineChild = await ctx.childWorkflows.child(
      { id: "c-2b" },
      { metadata: undefined, deadline: new Date("2027-01-01T00:00:00.000Z") },
    );
    type _AbsTimedChildHasTimeout = Assert<
      Extract<typeof _absDeadlineChild, { ok: false; status: "timeout" }> extends never
        ? false
        : true
    >;

    ctx.childWorkflows.child(
      { id: "c-3" },
      // @ts-expect-error `retry` is not a child-call option (workflows are not retried)
      { metadata: undefined, retry: { intervalSeconds: 1 } },
    );

    // -------------------------------------------------------------------------
    // DETACHED CHILD WORKFLOW STARTS
    //
    // Buffered, synchronous; returns ExternalWorkflowHandle<W>. Send-capable
    // and carries derived idempotencyKey. Not awaitable.
    // -------------------------------------------------------------------------

    const detached = ctx.externalWorkflows.child.start(
      { id: "d-1" },
      { metadata: undefined },
    );
    type _DetachedIsForeignHandle = Assert<
      typeof detached extends ExternalWorkflowHandle<infer _> ? true : false
    >;
    type _DetachedHasIdempotencyKey = Assert<
      typeof detached.idempotencyKey extends string ? true : false
    >;
    detached.channels.cancel.send({ reason: "from parent" });
    detached.channels.nudge.send({ at: "2027-01-01T00:00:00.000Z" });
    // Detached handles are NOT awaitable entries — they have no PromiseLike
    // surface.
    type _DetachedNotAwaitable = Assert<
      typeof detached extends PromiseLike<unknown> ? false : true
    >;
    // @ts-expect-error childWorkflows are attached-only; detached starts live on externalWorkflows.<name>.start()
    void ctx.childWorkflows.child({ id: "x" }, { metadata: undefined }).start;

    // -------------------------------------------------------------------------
    // EXTERNAL WORKFLOW ACCESSORS
    // -------------------------------------------------------------------------
    const externalHandle = ctx.externalWorkflows.ops.get({ key: "externalWorkflows-1" });
    type _ExternalHandle = Assert<
      typeof externalHandle extends ExternalWorkflowHandle<infer _> ? true : false
    >;
    externalHandle.channels.ping.send({ at: "2027-01-01T00:00:00.000Z" });

    // -------------------------------------------------------------------------
    // REQUESTS
    //
    // Two overloads:
    //   - (payload)                              → response directly
    //   - (payload, { metadata: undefined, priority?, timeout })      → timeout union (timeout required when opts supplied)
    //
    // Requests delegate resolution; configuration of retries, deadlines,
    // and exhaustion-fallbacks lives on the handler registration, not here.
    // -------------------------------------------------------------------------

    const _request = await ctx.requests.humanReview({ documentId: "d-1" });
    type _RequestDirect = Assert<IsEqual<typeof _request, { approved: boolean }>>;

    const _timedRequest = await ctx.requests.humanReview(
      { documentId: "d-2" },
      { priority: 1, timeout: new Date("2027-01-01T00:00:00.000Z") },
    );
    type _TimedRequest = Assert<
      IsEqual<
        typeof _timedRequest,
        | { ok: true; result: { approved: boolean } }
        | { ok: false; status: "timeout" }
      >
    >;

    // priority alone (without timeout) is valid (#22b) and returns response directly.
    const _priorityOnlyRequest = await ctx.requests.humanReview(
      { documentId: "d-3" },
      { priority: 5 },
    );
    type _PriorityOnlyDirect = Assert<
      IsEqual<typeof _priorityOnlyRequest, { approved: boolean }>
    >;

    // @ts-expect-error request timeout takes TimeBoundary, not StepBoundary maxAttempts
    ctx.requests.humanReview({ documentId: "d-4" }, { timeout: { maxAttempts: 3 } });

    // -------------------------------------------------------------------------
    // BUILDER METHODS REMOVED ON ENTRIES
    // -------------------------------------------------------------------------

    const stepEntry = ctx.steps.timedStep({ id: "s-3" });
    // @ts-expect-error retry is a call option, not a builder
    void stepEntry.retry({ intervalSeconds: 1 });
    // @ts-expect-error timeout is a call option, not a builder
    void stepEntry.timeout(30);
    // @ts-expect-error priority does not apply to steps
    void ctx.steps.timedStep({ id: "s-4" }, { priority: 1 });
    // @ts-expect-error request priority is a call option, not a builder
    void ctx.requests.humanReview({ documentId: "d-3" }).priority;

    return { ok: true };
  },
});
