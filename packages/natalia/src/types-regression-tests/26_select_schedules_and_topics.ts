// Regression tests — unified `ctx.select` (#1), `defineSchedule` / `ctx.schedules` /
// `client.schedules` / `ctx.ticks` (#23), and `client.topics.<name>` consumers (#20).

import { z } from "zod";
import { and, eq } from "../search";
import {
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
  defineWorkflowHeader,
  TopicHandlerDeclaredError,
} from "../workflow";
import { createTestWorkflowClient } from "./test-client";
import type {
  AttachedChildWorkflowResult,
  ErrorValue,
  InBodyScheduleHandle,
  InferWorkflowErrors,
  ScheduleCreateResult,
  ScheduleDeleteOutcome,
  SchedulePauseOutcome,
  ScheduleResumeOutcome,
  ScheduleRow,
  ScheduleTick,
  TopicConsumerDeleteOutcome,
  TopicConsumerRow,
  TopicConsumerSkipOutcome,
  Unsubscribe,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity, orderIdIdentity } from "./test-identity";

// =============================================================================
// 1. Unified `ctx.select` — racing channels + entries (full settlement preserved)
// =============================================================================

const selectChildHeader = defineWorkflowHeader({
  name: "selectChildWf",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ receiptId: z.string() }),
  errors: {
    PaymentDeclined: z.object({ reason: z.string() }),
  },
});

const selectStep = defineStep({
  name: "selectStep",
  args: z.object({ x: z.number() }),
  result: z.object({ doubled: z.number() }),
  async execute(ctx) {
    return { doubled: ctx.args.x * 2 };
  },
});

const selectReq = defineRequest({
  name: "selectReq",
  payload: z.object({ orderId: z.string() }),
  response: z.object({ approved: z.boolean() }),
});

const selectWorkflow = defineWorkflow({
  name: "selectRegressionWf",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ status: z.string() }),
  identity: orderIdIdentity,
  channels: {
    cancel: z.object({ reason: z.string() }),
    chat: z.object({ text: z.string() }),
  },
  steps: { compute: selectStep },
  requests: { review: selectReq },
  childWorkflows: { child: selectChildHeader },
  async execute(ctx) {
    const selector = ctx.select({
      cancelOnce: ctx.channels.cancel.receive(60),
      chatStream: ctx.channels.chat,
      stepWork: ctx.steps.compute({ x: 21 }),
      reqWork: ctx.requests.review({ orderId: ctx.args.orderId }, { timeout: 30 }),
      childWork: ctx.childWorkflows.child(
        { orderId: ctx.args.orderId },
        { metadata: undefined, deadline: 120 },
      ),
    });

    type _RemainingKeys = Assert<
      IsEqual<
        typeof selector.remaining,
        ReadonlySet<
          "cancelOnce" | "chatStream" | "stepWork" | "reqWork" | "childWork"
        >
      >
    >;

    for await (const ev of selector) {
      if (ev.key === "cancelOnce") {
        type _CancelMsg = Assert<
          IsEqual<typeof ev.message, { reason: string } | undefined>
        >;
      } else if (ev.key === "chatStream") {
        type _ChatMsg = Assert<IsEqual<typeof ev.message, { text: string }>>;
      } else if (ev.key === "stepWork") {
        type _StepRes = Assert<IsEqual<typeof ev.result, { doubled: number }>>;
      } else if (ev.key === "reqWork") {
        type _ReqRes = Assert<
          IsEqual<
            typeof ev.result,
            | { ok: true; result: { approved: boolean } }
            | { ok: false; status: "timeout" }
          >
        >;
      } else {
        // Full child settlement (including ok: false failed/timeout) is preserved!
        type _ChildRes = Assert<
          IsEqual<
            typeof ev.result,
            | AttachedChildWorkflowResult<
                { receiptId: string },
                ErrorValue<InferWorkflowErrors<typeof selectChildHeader>>
              >
            | { ok: false; status: "timeout" }
          >
        >;
      }
      break;
    }

    // Channels must be top-level properties in `ctx.select`, not nested in arrays.
    // @ts-expect-error channels are not allowed inside array properties of ctx.select
    ctx.select({ bad: [ctx.channels.chat] });

    // Bounded in-body `ctx.ticks` (#23).
    for await (const _tick of ctx.ticks("*/10 * * * *", { timezone: "UTC" })) {
      type _TickShape = Assert<IsEqual<typeof _tick, ScheduleTick>>;
      break;
    }

    return { status: "done" };
  },
});

// =============================================================================
// 2. `defineSchedule`, `ctx.schedules`, and `client.schedules` (#23)
// =============================================================================

const reportWorkflow = defineWorkflow({
  name: "tenantReportWorkflow",
  args: z.object({ tenantId: z.string(), periodIso: z.string() }),
  metadata: z.object({ tier: z.enum(["free", "pro"]) }),
  result: z.object({ sent: z.boolean() }),
  identity: {
    schema: z.object({ tenantId: z.string(), periodIso: z.string() }),
    deriveIdentity: ({ args }) => ({
      tenantId: args.tenantId,
      periodIso: args.periodIso,
    }),
    deriveIdempotencyKey: (id) => `${id.tenantId}:${id.periodIso}`,
  },
  retention: 86400 * 30,
  async execute() {
    return { sent: true };
  },
});

const explicitTargetWorkflow = defineWorkflow({
  name: "explicitTargetWorkflow",
  args: z.object({ job: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  async execute() {},
});

const tenantReportSchedule = defineSchedule({
  name: "tenantReportSchedule",
  workflow: reportWorkflow,
  params: z.object({ tenantId: z.string(), cronHour: z.number() }),
  metadata: z.object({ createdBy: z.string() }),
  identity: {
    schema: z.object({ tenantId: z.string() }),
    deriveIdentity: ({ params }) => ({ tenantId: params.tenantId }),
    deriveIdempotencyKey: (id) => `report:${id.tenantId}`,
  },
  expression: ({ params }) => `0 ${params.cronHour} * * *`,
  timezone: "UTC",
  retention: 86400 * 90,
  start: ({ tick, params }) => ({
    args: {
      tenantId: params.tenantId,
      periodIso: tick.scheduledAt.toISOString(),
    },
    metadata: { tier: "pro" as const },
    deadline: 600,
  }),
});

// When target workflow has no `deriveIdentity`, `schedule.start` must return `identity`.
const explicitTargetSchedule = defineSchedule({
  name: "explicitTargetSchedule",
  workflow: explicitTargetWorkflow,
  params: z.object({ job: z.string() }),
  metadata: z.undefined(),
  identity: {
    schema: z.object({ job: z.string() }),
    deriveIdempotencyKey: (id) => `sched:${id.job}`,
  },
  expression: "0 0 * * *",
  start: ({ tick, params }) => ({
    args: { job: params.job },
    metadata: undefined,
    identity: { key: `${params.job}:${tick.index}` },
  }),
});

defineSchedule({
  name: "missingTargetIdentityRejected",
  workflow: explicitTargetWorkflow,
  params: z.object({ job: z.string() }),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  expression: "0 0 * * *",
  // @ts-expect-error target workflow omits deriveIdentity, so start() must supply identity
  start: ({ params }) => ({
    args: { job: params.job },
    metadata: undefined,
  }),
});

const tenantOnboardingWorkflow = defineWorkflow({
  name: "tenantOnboardingWorkflow",
  args: z.object({ tenantId: z.string(), operator: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ tenantId: z.string() }),
    deriveIdentity: ({ args }) => ({ tenantId: args.tenantId }),
    deriveIdempotencyKey: (id) => id.tenantId,
  },
  schedules: {
    report: tenantReportSchedule,
    explicitJob: explicitTargetSchedule,
  },
  async execute(ctx) {
    const createdHandle = ctx.schedules.report.create(
      { tenantId: ctx.args.tenantId, cronHour: 6 },
      { metadata: { createdBy: ctx.args.operator } },
    );
    type _InBodyHandle = Assert<
      IsEqual<typeof createdHandle, InBodyScheduleHandle>
    >;
    createdHandle.pause();
    createdHandle.resume();

    const lookup = ctx.schedules.report.get({ tenantId: ctx.args.tenantId });
    lookup.delete();

    // @ts-expect-error explicitJob has no deriveIdentity, so create() requires explicit identity
    ctx.schedules.explicitJob.create({ job: "nightly" }, { metadata: undefined });

    ctx.schedules.explicitJob.create(
      { job: "nightly" },
      { metadata: undefined, identity: { job: "nightly" } },
    );
  },
});

// =============================================================================
// 3. `client.topics.<name>` — single & batch consumers + `.consumers` (#20)
// =============================================================================

const orderEventsTopic = defineTopic({
  name: "orderEventsTopic",
  record: z.object({
    orderId: z.string(),
    kind: z.enum(["created", "shipped"]),
  }),
  metadata: z.object({ region: z.string() }),
  retention: 86400 * 14,
});

const standaloneMetricTopic = defineTopic({
  name: "standaloneMetricTopic",
  record: z.object({ metric: z.string(), value: z.number() }),
  retention: null,
});

const combinedClient = createTestWorkflowClient(
  {
    selectWf: selectWorkflow,
    report: reportWorkflow,
    explicitTarget: explicitTargetWorkflow,
    onboarding: tenantOnboardingWorkflow,
  },
  undefined,
  {
    schedules: { standaloneExplicit: explicitTargetSchedule },
    topics: { orderEventsTopic, standaloneMetricTopic },
  },
);

async function exerciseSchedulesOnClient(): Promise<void> {
  const created = await combinedClient.schedules.tenantReportSchedule.create(
    { tenantId: "acme", cronHour: 8 },
    { metadata: { createdBy: "admin" } },
  );
  type _CreatedRes = Assert<
    IsEqual<typeof created, ScheduleCreateResult<typeof tenantReportSchedule>>
  >;
  type _CreatedFlag = Assert<IsEqual<typeof created.created, boolean>>;

  const _row = await created.handle.fetchRow();
  type _RowShape = Assert<
    IsEqual<
      typeof _row,
      | ScheduleRow<
          "tenantReportSchedule",
          { tenantId: string; cronHour: number },
          { createdBy: string }
        >
      | undefined
    >
  >;

  const _paused = await created.handle.pause();
  type _Paused = Assert<IsEqual<typeof _paused, SchedulePauseOutcome>>;
  const _resumed = await created.handle.resume();
  type _Resumed = Assert<IsEqual<typeof _resumed, ScheduleResumeOutcome>>;
  const _deleted = await created.handle.delete();
  type _Deleted = Assert<IsEqual<typeof _deleted, ScheduleDeleteOutcome>>;

  await combinedClient.schedules.tenantReportSchedule.find((s) =>
    and(eq(s.status, "active"), eq(s.params.tenantId, "acme")),
  );
  await combinedClient.schedules.tenantReportSchedule.count();

  // Session-bound schedule calls work identically inside `client.session`.
  await combinedClient.session(async (s) => {
    const bound = s.schedules.tenantReportSchedule.get({ tenantId: "acme" });
    await bound.pause();
  });
}
void exerciseSchedulesOnClient;

function exerciseTopicsOnClient(): void {
  const _unsubSingle = combinedClient.topics.orderEventsTopic.registerConsumer(
    "order-projection",
    async (ctx) => {
      type _Id = Assert<IsEqual<typeof ctx.id, number>>;
      type _Rec = Assert<
        IsEqual<
          typeof ctx.record,
          { orderId: string; kind: "created" | "shipped" }
        >
      >;
      type _Meta = Assert<IsEqual<typeof ctx.metadata, { region: string }>>;

      if (ctx.record.orderId === "") {
        const err = ctx.errors.MalformedOrder(
          "empty orderId",
          { rawId: ctx.record.orderId },
          { action: "skip" },
        );
        type _Err = Assert<
          IsEqual<
            typeof err,
            TopicHandlerDeclaredError<"MalformedOrder", { rawId: string }>
          >
        >;
        throw err;
      }

      // @ts-expect-error undeclared consumer error code
      ctx.errors.UnknownTopicErr("bad", { action: "halt" });
    },
    {
      errors: {
        MalformedOrder: z.object({ rawId: z.string() }),
        DownstreamDown: true,
      },
      filter: ({ record, metadata }) =>
        and(eq(record.kind, "shipped"), eq(metadata.region, "eu")),
      retryPolicy: { maxAttempts: 5, intervalSeconds: 2 },
      onAttemptsExhausted: "halt",
      onOffsetExpired: "skip",
    },
  );
  type _UnsubSingle = Assert<IsEqual<typeof _unsubSingle, Unsubscribe>>;

  const _unsubBatch =
    combinedClient.topics.standaloneMetricTopic.registerBatchConsumer(
      "clickhouse-sink",
      async (ctx) => {
        const first = ctx.records[0];
        if (first) {
          type _Rec = Assert<
            IsEqual<typeof first.record, { metric: string; value: number }>
          >;
          type _Meta = Assert<IsEqual<typeof first.metadata, undefined>>;
        }
        throw ctx.errors.SinkUnavailable("ClickHouse down", {
          action: "retry",
        });
      },
      {
        errors: { SinkUnavailable: true },
        filter: ({ record }) => eq(record.metric, "latency_ms"),
        batch: { maxRecords: 500, intervalSeconds: 2 },
        retryPolicy: { maxAttempts: null, intervalSeconds: 5 },
      },
    );
  type _UnsubBatch = Assert<IsEqual<typeof _unsubBatch, Unsubscribe>>;
}
void exerciseTopicsOnClient;

async function exerciseTopicConsumersNamespace(): Promise<void> {
  const consumer =
    combinedClient.topics.orderEventsTopic.consumers.get("order-projection");
  const _row = await consumer.fetchRow();
  type _Row = Assert<
    IsEqual<typeof _row, TopicConsumerRow<"orderEventsTopic"> | undefined>
  >;

  const _skipped = await consumer.skip();
  type _Skipped = Assert<IsEqual<typeof _skipped, TopicConsumerSkipOutcome>>;
  const _deleted = await consumer.delete();
  type _Deleted = Assert<IsEqual<typeof _deleted, TopicConsumerDeleteOutcome>>;

  await consumer.attempts.find({ limit: 5 });
  await combinedClient.topics.orderEventsTopic.consumers.find((c) =>
    eq(c.status, "halted"),
  );
  await combinedClient.topics.orderEventsTopic.consumers.count();
}
void exerciseTopicConsumersNamespace;
