import { z } from "zod";
import { whereTrue } from "../search";
import { AttemptError, defineStep } from "../workflow";
import type {
  AttemptFailure,
  AttemptHandle,
  HandlerAttemptsReadNamespace,
  JsonInput,
  OperatorAttemptsNamespaceExternal,
  StepAttempt,
  StepExecuteContext,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";

// =============================================================================
// `StepAttempt` RECORD — every attempt has a status; failure info is set only
// on a failed one.
// =============================================================================

const running: StepAttempt = {
  attemptNumber: 1,
  status: "running",
  startedAt: new Date(),
  endedAt: null,
  error: null,
  interruption: null,
  cancelReason: null,
};
void running;

const failed: StepAttempt = {
  attemptNumber: 2,
  status: "failed",
  startedAt: new Date(),
  endedAt: new Date(),
  error: { type: "NetworkError", message: "reset", details: undefined },
  interruption: null,
  cancelReason: null,
};
void failed;

const interrupted: StepAttempt = {
  attemptNumber: 3,
  status: "interrupted",
  startedAt: new Date(),
  endedAt: new Date(),
  error: null,
  interruption: "lease_expired",
  cancelReason: null,
};
void interrupted;

type _AttemptFailureShape = Assert<
  IsEqual<
    AttemptFailure,
    {
      readonly type: string | null;
      readonly message: string | null;
      readonly details: JsonInput | undefined;
    }
  >
>;
type _AttemptIsNotAFailure = Assert<
  StepAttempt extends AttemptFailure ? false : true
>;

// =============================================================================
// HANDLER-RUNTIME ATTEMPT READ NAMESPACE — row materialization.
// =============================================================================

declare const handlerAttempts: HandlerAttemptsReadNamespace<StepAttempt>;

async function inspectHandlerAttempts(): Promise<void> {
  const _all = await handlerAttempts.find();
  type _All = Assert<IsEqual<typeof _all, readonly StepAttempt[]>>;

  const _projected = await handlerAttempts.find({
    fields: { status: true },
  });
  type _Projected = Assert<
    IsEqual<typeof _projected, readonly Pick<StepAttempt, "status">[]>
  >;

  const _count = await handlerAttempts.count();
  type _Count = Assert<IsEqual<typeof _count, number>>;

  const _viaTrue = await handlerAttempts.find(whereTrue);
  type _ViaTrue = Assert<IsEqual<typeof _viaTrue, readonly StepAttempt[]>>;

  for (const _item of await handlerAttempts.find()) {
    type _Item = Assert<IsEqual<typeof _item, StepAttempt>>;
  }
}
void inspectHandlerAttempts;

// =============================================================================
// OPERATOR ATTEMPT NAMESPACE — handle materialization.
// =============================================================================

declare const operatorAttempts: OperatorAttemptsNamespaceExternal<StepAttempt>;

async function inspectOperatorAttempts(): Promise<void> {
  const _handles = await operatorAttempts.find({
    fields: { status: true },
  });
  type _HandleRow = Assert<
    IsEqual<
      (typeof _handles)[number],
      AttemptHandle<StepAttempt> & { readonly row: Pick<StepAttempt, "status"> }
    >
  >;

  const _syncHandle = operatorAttempts.get(1);
  type _SyncHandle = Assert<IsEqual<typeof _syncHandle, AttemptHandle<StepAttempt>>>;
}
void inspectOperatorAttempts;

// =============================================================================
// `AttemptError` THROWABLE
// =============================================================================

const _structured = new AttemptError({
  type: "ValidationError",
  message: "payload was invalid",
  details: { field: "email", reason: "missing" },
});
type _AttemptErrorIsError = Assert<typeof _structured extends Error ? true : false>;

const noDetails = new AttemptError({ type: "RemoteSystemDown" });
void noDetails;

const empty = new AttemptError();
void empty;

// @ts-expect-error details must be JSON-serializable (no Set/Map/etc.)
new AttemptError({ details: new Set(["not-json"]) });

const attemptNamespaceStepArgs = z.object({ id: z.string() });

defineStep({
  name: "attemptNamespaceStep",
  args: attemptNamespaceStepArgs,
  result: z.object({ ok: z.boolean() }),
  async execute(ctx) {
    type _CtxIsStepExecute = Assert<
      typeof ctx extends StepExecuteContext<typeof attemptNamespaceStepArgs>
        ? true
        : false
    >;
    type _ArgsDecoded = Assert<
      IsEqual<(typeof ctx)["args"], { id: string }>
    >;
    void ctx.signal;
    // @ts-expect-error step execute has no errors map
    void ctx.errors;

    if (ctx.args.id === "bad") {
      throw new AttemptError({
        type: "StepFailed",
        message: "synthetic",
        details: { id: ctx.args.id },
      });
    }
    return { ok: true };
  },
});

// =============================================================================
// REMOVED PUBLIC NAME
// =============================================================================

// @ts-expect-error AttemptAccessor was removed in favour of attempt namespaces
import type { AttemptAccessor as _RemovedAttemptAccessor } from "../types";
// @ts-expect-error attempts are not failures: use StepAttempt and AttemptFailure
import type { Failure as _RemovedFailure } from "../types";
// @ts-expect-error attempt rows are typed per primitive (StepAttempt, ...)
import type { Attempt as _RemovedAttempt } from "../types";
