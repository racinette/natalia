import { z } from "zod";
import {
  defineRequest,
  defineStep,
  defineWorkflow,
  defineWorkflowHeader,
} from "../workflow";
import { orderIdIdentity, tenantOrderIdentity } from "./test-identity";

export const followUpHeader = defineWorkflowHeader({
  name: "introspectionFollowUp",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: orderIdIdentity,
  channels: { nudge: z.object({ at: z.string() }) },
  errors: {
    FollowUpFailed: z.object({ reason: z.string() }),
  },
});

export const refundStep = defineStep({
  name: "introspectionRefundStep",
  args: z.object({ chargeId: z.string() }),
  result: z.void(),
  async execute() {},
});

export const chargeStep = defineStep({
  name: "introspectionChargeStep",
  args: z.object({ customerId: z.string(), amount: z.number() }),
  result: z.object({ chargeId: z.string() }),
  compensation: {
    steps: { refundStep },
    childWorkflows: { followUp: followUpHeader },
    streams: {
      undoAudit: z.object({ entry: z.string() }),
    },
    result: z.object({
      status: z.enum(["refunded", "manual_review"]),
    }),
    async undo(_ctx) {
      return { status: "refunded" as const };
    },
  },
  async execute(ctx) {
    return { chargeId: `c-${ctx.args.customerId}` };
  },
});

export const noResultCompensableStep = defineStep({
  name: "introspectionNoResultStep",
  args: z.object({ id: z.string() }),
  result: z.void(),
  compensation: {
    result: z.void(),
    async undo(_ctx) {},
  },
  async execute() {},
});

export const notifyStep = defineStep({
  name: "introspectionNotifyStep",
  args: z.object({ orderId: z.string() }),
  result: z.void(),
  async execute() {},
});

export const approvalRequest = defineRequest({
  name: "introspectionApprovalRequest",
  payload: z.object({ chargeId: z.string() }),
  response: z.object({ approved: z.boolean() }),
  compensation: {
    result: z.object({ cancelled: z.boolean() }),
  },
});

export const pingRequest = defineRequest({
  name: "introspectionPingRequest",
  payload: z.object({ orderId: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

export const auditHeader = defineWorkflowHeader({
  name: "introspectionAudit",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ persisted: z.boolean() }),
  identity: orderIdIdentity,
});

export const opsChildWorkflow = defineWorkflow({
  name: "introspectionOpsChild",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ done: z.boolean() }),
  identity: orderIdIdentity,
  channels: {
    childCommand: z.object({ source: z.string() }),
  },
  streams: {
    childLog: z.object({ line: z.string() }),
  },
  events: {
    childReady: true,
  },
  async execute() {
    return { done: true };
  },
});

export const introspectionOrderWorkflow = defineWorkflow({
  name: "introspectionOrder",
  args: z.object({ orderId: z.string() }),
  result: z.object({ ok: z.boolean() }),
  metadata: z.object({ tenantId: z.string() }),
  identity: tenantOrderIdentity,
  channels: {
    orderUpdates: z.object({ orderId: z.string() }),
  },
  streams: {
    orderTimeline: z.object({ stage: z.string() }),
  },
  events: {
    orderReady: true,
  },
  attributes: {
    orderProgress: z.object({ percent: z.number() }),
  },
  errors: {
    OrderInvalid: z.object({ orderId: z.string() }),
  },
  steps: { chargeStep, noResultCompensableStep, notifyStep },
  requests: { approvalRequest, pingRequest },
  childWorkflows: {
    followUp: followUpHeader,
    audit: auditHeader,
    opsChild: opsChildWorkflow,
  },
  externalWorkflows: {
    followUp: followUpHeader,
    audit: auditHeader,
    opsChild: opsChildWorkflow,
  },
  async execute() {
    return { ok: true };
  },
});
