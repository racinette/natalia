import { z } from "zod";
import { defineStep, defineWorkflow } from "../workflow";
import type {
  CompensationBlockHaltStatus,
  CompensationBlockOperatorActions,
  ErrorFactories,
  HaltRecord,
  SigkillOutcome,
  SigtermOutcome,
  SkipOutcome,
  StepCompensationTerminalStatus,
  WorkflowHaltStatus,
  WorkflowOperatorActions,
  WorkflowTerminalStatus,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";
import { idArgIdentity } from "./test-identity";

// =============================================================================
// HALT STATUS UNIONS (#10)
//
// - Workflow halts: `"pending" | "resolved" | "abandoned"` (`abandoned` when
//   terminated via `sigterm` / `sigkill` while halted; workflows are not skippable).
// - Compensation block halts: `"pending" | "resolved" | "skipped"`.
// =============================================================================

type _WorkflowHaltStatus = Assert<
  IsEqual<WorkflowHaltStatus, "pending" | "resolved" | "abandoned">
>;
type _CompensationBlockHaltStatus = Assert<
  IsEqual<CompensationBlockHaltStatus, "pending" | "resolved" | "skipped">
>;

// =============================================================================
// HALT RECORD — durable row shape
// =============================================================================

declare const _haltRecord: HaltRecord;

type _HaltRecordHasIds = Assert<IsEqual<typeof _haltRecord.id, number>>;
type _HaltRecordWorkflowId = Assert<
  IsEqual<typeof _haltRecord.workflowId, string>
>;
type _HaltRecordAfterStepId = Assert<
  IsEqual<typeof _haltRecord.afterStepId, number | null>
>;
type _HaltRecordStatusUnion = Assert<
  IsEqual<
    typeof _haltRecord.status,
    WorkflowHaltStatus | CompensationBlockHaltStatus
  >
>;
type _HaltRecordTimestamps = Assert<
  IsEqual<typeof _haltRecord.createdAt, Date>
>;

// =============================================================================
// PER-CONTEXT THROW RULES
// =============================================================================

const auditStep = defineStep({
  name: "haltModelAuditStep",
  args: z.object({ id: z.string() }),
  result: z.void(),
  async execute() {},
});

const compensableStep = defineStep({
  name: "haltModelCompensableStep",
  args: z.object({ id: z.string() }),
  result: z.object({ ack: z.boolean() }),
  compensation: {
    result: z.void(),
    steps: { auditStep },
    async undo(ctx) {
      type _NoErrorsOnCompensationContext = Assert<
        "errors" extends keyof typeof ctx ? false : true
      >;

      await ctx.steps.auditStep({ id: "any" });
    },
  },
  async execute(ctx) {
    return { ack: ctx.args.id.length > 0 };
  },
});

export const haltModelAcceptanceWorkflow = defineWorkflow({
  name: "haltModelAcceptance",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  identity: idArgIdentity,
  errors: {
    WorkflowError: z.object({ id: z.string() }),
  },
  steps: { compensableStep },
  result: z.object({ ok: z.boolean() }),
  async execute(ctx) {
    type _Factories = Assert<
      typeof ctx.errors extends ErrorFactories<{
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- ZodObject `Config` slot; matches z.object() default
        WorkflowError: z.ZodObject<{ id: z.ZodString }, any>;
      }>
        ? true
        : false
    >;

    const declared = ctx.errors.WorkflowError("declared", { id: ctx.args.id });
    void declared;

    // @ts-expect-error workflow body cannot reference an unknown error code
    ctx.errors.UnknownError("not declared", { id: ctx.args.id });

    return { ok: true };
  },
});

void compensableStep;

// =============================================================================
// OPERATOR-ACTION VERB SIGNATURES (#3, #10, #17b, #22a)
//
// Workflows expose `sigkill()` and `sigterm()` only (no `skip`).
// Compensation blocks expose `skip(result)` (no `sigkill` / `sigterm`).
// =============================================================================

declare const workflowActions: WorkflowOperatorActions;
declare const compBlockActions: CompensationBlockOperatorActions<{
  kind: "refunded" | "manual";
}>;
declare const voidCompBlockActions: CompensationBlockOperatorActions<void>;

type _SigkillShape = Assert<
  IsEqual<
    SigkillOutcome,
    | { readonly status: "terminated" }
    | { readonly status: "already_terminal"; readonly current: WorkflowTerminalStatus }
    | { readonly status: "not_found" }
  >
>;

type _SigtermShape = Assert<
  IsEqual<
    SigtermOutcome,
    | { readonly status: "terminated" }
    | { readonly status: "already_terminal"; readonly current: WorkflowTerminalStatus }
    | { readonly status: "not_found" }
  >
>;

type _SkipShape = Assert<
  IsEqual<
    SkipOutcome<StepCompensationTerminalStatus>,
    | { readonly status: "skipped" }
    | {
        readonly status: "already_terminal";
        readonly current: StepCompensationTerminalStatus;
      }
    | { readonly status: "not_found" }
  >
>;

async function _exerciseWorkflowSignals(): Promise<void> {
  const _k1 = await workflowActions.sigkill();
  type _K1 = Assert<IsEqual<typeof _k1, SigkillOutcome>>;

  const _t1 = await workflowActions.sigterm();
  type _T1 = Assert<IsEqual<typeof _t1, SigtermOutcome>>;

  // @ts-expect-error workflows are stateful and do not support skip
  void workflowActions.skip;
}

async function _exerciseCompensationSkip(): Promise<void> {
  const _s1 = await compBlockActions.skip({ kind: "refunded" });
  type _S1 = Assert<
    IsEqual<typeof _s1, SkipOutcome<StepCompensationTerminalStatus>>
  >;

  await compBlockActions.skip({ kind: "manual" });

  // @ts-expect-error result is required when compensation result schema is non-void
  await compBlockActions.skip();

  // @ts-expect-error result must conform to the compensation result schema
  await compBlockActions.skip({ wrongShape: 1 });

  // Void compensation result accepts skip() with no args.
  await voidCompBlockActions.skip();

  // @ts-expect-error compensation blocks cannot be sigkill-ed
  void compBlockActions.sigkill;
  // @ts-expect-error compensation blocks cannot be sigterm-ed
  void compBlockActions.sigterm;
  // @ts-expect-error compensation skip has no strategy option
  await compBlockActions.skip({ kind: "refunded" }, { strategy: "sigkill" });
}

void _exerciseWorkflowSignals;
void _exerciseCompensationSkip;
