import { z } from "zod";
import { WorkflowEngine, defineRequest, defineWorkflow } from "../../src";
import { eq } from "../../src/search";
import { FAST_POLLING, eventually, type ConformanceDriver } from "./harness";

export const APPROVE = "conf-requests-approve";
const GATE = "conf-requests-gate";

const approve = defineRequest({
  name: APPROVE,
  payload: z.object({ key: z.string() }),
  response: z.object({ code: z.string() }),
  errors: {
    Busy: true,
    Flagged: z.object({ score: z.number() }),
  },
});

/** A request nobody handles: an operator resolves it to let a workflow move on. */
const gate = defineRequest({
  name: GATE,
  payload: z.object({ key: z.string() }),
  response: z.object({ go: z.boolean() }),
});

const identity = {
  schema: z.object({ key: z.string() }),
  deriveIdentity: ({ args }: { args: { key: string } }) => ({ key: args.key }),
};

const approvalResult = z.object({
  outcome: z.enum(["resolved", "timeout"]),
  code: z.string().optional(),
});

/** Issues one request, optionally with a priority and a call-time timeout. */
export const approvalWorkflow = defineWorkflow({
  name: "conf-requests-approval",
  args: z.object({
    key: z.string(),
    priority: z.number().optional(),
    timeout: z.number().optional(),
  }),
  metadata: z.undefined(),
  result: approvalResult,
  identity: {
    ...identity,
    deriveIdempotencyKey: ({ key }) => `conf-requests-approval:${key}`,
  },
  requests: { approve },
  async execute(ctx) {
    const payload = { key: ctx.args.key };
    const priority = ctx.args.priority ?? 0;
    if (ctx.args.timeout !== undefined) {
      const bounded = await ctx.requests.approve(payload, {
        priority,
        timeout: ctx.args.timeout,
      });
      return bounded.ok
        ? { outcome: "resolved" as const, code: bounded.result.code }
        : { outcome: "timeout" as const };
    }
    const response = await ctx.requests.approve(payload, { priority });
    return { outcome: "resolved" as const, code: response.code };
  },
});

/** Child-only workflow that issues one `approve` request. */
const approvalChild = defineWorkflow({
  name: "conf-requests-approval-child",
  args: z.object({ key: z.string() }),
  metadata: z.undefined(),
  result: approvalResult,
  requests: { approve },
  async execute(ctx) {
    const response = await ctx.requests.approve({ key: ctx.args.key });
    return { outcome: "resolved" as const, code: response.code };
  },
});

/** Awaits an `approvalChild`, optionally under a child deadline. */
const childApprovalWorkflow = defineWorkflow({
  name: "conf-requests-child-approval",
  args: z.object({ key: z.string(), childDeadline: z.number().optional() }),
  metadata: z.undefined(),
  result: z.object({ status: z.string() }),
  identity: {
    ...identity,
    deriveIdempotencyKey: ({ key }) => `conf-requests-child-approval:${key}`,
  },
  childWorkflows: { approval: approvalChild },
  async execute(ctx) {
    const args = { key: ctx.args.key };
    const outcome =
      ctx.args.childDeadline === undefined
        ? await ctx.childWorkflows.approval(args, { metadata: undefined })
        : await ctx.childWorkflows.approval(args, {
            metadata: undefined,
            deadline: ctx.args.childDeadline,
          });
    return { status: outcome.ok ? "completed" : outcome.status };
  },
});

/** Issues a request with a timeout and passivates long before it elapses. */
const patientWorkflow = defineWorkflow({
  name: "conf-requests-patient",
  args: z.object({ key: z.string(), timeout: z.number() }),
  metadata: z.undefined(),
  result: approvalResult,
  identity: {
    ...identity,
    deriveIdempotencyKey: ({ key }) => `conf-requests-patient:${key}`,
  },
  evictAfterSeconds: 0.03,
  requests: { approve },
  async execute(ctx) {
    const bounded = await ctx.requests.approve(
      { key: ctx.args.key },
      { timeout: ctx.args.timeout },
    );
    return bounded.ok
      ? { outcome: "resolved" as const, code: bounded.result.code }
      : { outcome: "timeout" as const };
  },
});

/** Issues two requests in sequence and passivates quickly while waiting. */
const twoApprovalsWorkflow = defineWorkflow({
  name: "conf-requests-two-approvals",
  args: z.object({ key: z.string() }),
  metadata: z.undefined(),
  result: z.object({ codes: z.array(z.string()) }),
  identity: {
    ...identity,
    deriveIdempotencyKey: ({ key }) => `conf-requests-two-approvals:${key}`,
  },
  evictAfterSeconds: 0.03,
  requests: { approve },
  async execute(ctx) {
    const first = await ctx.requests.approve({ key: `${ctx.args.key}-a` });
    const second = await ctx.requests.approve({ key: `${ctx.args.key}-b` });
    return { codes: [first.code, second.code] };
  },
});

/** Leaves a scope without consuming the request it dispatched there. */
const scopedWorkflow = defineWorkflow({
  name: "conf-requests-scoped",
  args: z.object({ key: z.string() }),
  metadata: z.undefined(),
  result: z.object({ outcome: z.literal("left-scope") }),
  identity: {
    ...identity,
    deriveIdempotencyKey: ({ key }) => `conf-requests-scoped:${key}`,
  },
  requests: { approve, gate },
  async execute(ctx) {
    await ctx.scope(
      "conf-requests-approve-scope",
      { approval: ctx.requests.approve({ key: ctx.args.key }) },
      async (sctx) => {
        await sctx.requests.gate({ key: ctx.args.key });
      },
    );
    return { outcome: "left-scope" as const };
  },
});

/** Issues a request whose payload does not match the request's schema. */
const badPayloadWorkflow = defineWorkflow({
  name: "conf-requests-bad-payload",
  args: z.object({ key: z.string() }),
  metadata: z.undefined(),
  result: approvalResult,
  identity: {
    ...identity,
    deriveIdempotencyKey: ({ key }) => `conf-requests-bad-payload:${key}`,
  },
  requests: { approve },
  async execute(ctx) {
    const invalid = { key: 42 } as unknown as { key: string };
    const response = await ctx.requests.approve(invalid);
    return { outcome: "resolved" as const, code: response.code };
  },
});

function createEngine(driver: ConformanceDriver) {
  return new WorkflowEngine({
    driver,
    workflows: {
      approvalWorkflow,
      patientWorkflow,
      twoApprovalsWorkflow,
      scopedWorkflow,
      badPayloadWorkflow,
      childApprovalWorkflow,
    },
    gcIntervalSeconds: null,
    polling: FAST_POLLING,
  });
}

export type Engine = ReturnType<typeof createEngine>;
type RequestStatus = "pending" | "claimed" | "manual" | "resolved" | "cancelled";

/** Start an engine on `driver`, run `body`, and always shut the engine down. */
export async function withEngine(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
): Promise<void> {
  const engine = createEngine(driver);
  await engine.start();
  try {
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

export const NO_METADATA = { metadata: undefined };

/** A handler body that never returns; it rejects when the attempt is aborted. */
export function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const onAbort = () => reject(new Error("attempt aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type ApproveRequestHandle = ReturnType<Engine["requests"][typeof APPROVE]["get"]>;
type GateRequestHandle = ReturnType<Engine["requests"][typeof GATE]["get"]>;

/** The `approve` request issued for `key`, once it exists. */
export function approveRequest(
  engine: Engine,
  key: string,
): Promise<ApproveRequestHandle> {
  return eventually(async () => {
    const found = await engine.requests[APPROVE].find((r) =>
      eq(r.payload.key, key),
    );
    return found[0];
  });
}

/** The `gate` request issued for `key`, once it exists. */
export function gateRequest(engine: Engine, key: string): Promise<GateRequestHandle> {
  return eventually(async () => {
    const found = await engine.requests[GATE].find((r) => eq(r.payload.key, key));
    return found[0];
  });
}

/** The `approve` request for `key`, once it has reached `status`. */
export async function approveRequestInStatus(
  engine: Engine,
  key: string,
  status: RequestStatus,
): Promise<ApproveRequestHandle> {
  const request = await approveRequest(engine, key);
  await eventually(async () => {
    const row = await request.fetchRow({ fields: { status: true } });
    return row?.status === status ? true : undefined;
  });
  return request;
}
