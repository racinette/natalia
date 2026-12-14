import { createHash } from "node:crypto";
import type {
  AttemptFailure,
  AttemptInterruption,
  AttemptStatus,
  ErrorDefinitions,
  PatchDefinitions,
  RequestCancellationReason,
  RetryPolicyOptions,
  RngDefinitions,
  StepAttempt,
  StepAttemptCancelReason,
  StepCancellationReason,
  TimeBoundary,
} from "../types";
import type { StandardSchemaV1 } from "../types/standard-schema";

export interface RawRuntimeQueueDef {
  readonly name: string;
  readonly message: StandardSchemaV1;
  readonly errors?: ErrorDefinitions;
  readonly defaultDelay?: TimeBoundary;
  readonly defaultTtl?: TimeBoundary | null;
}

export interface RawRuntimeTopicDef {
  readonly name: string;
  readonly record: StandardSchemaV1;
  readonly metadata?: StandardSchemaV1;
}

export interface RawRuntimeScheduleIdentityDef {
  readonly schema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly params: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
}

export interface RawRuntimeScheduleDef {
  readonly name: string;
  readonly params?: StandardSchemaV1;
  readonly metadata?: StandardSchemaV1;
  readonly identity?: RawRuntimeScheduleIdentityDef;
  readonly expression?:
    | string
    | ((input: {
        readonly params: unknown;
        readonly metadata: unknown;
      }) => string);
  readonly timezone?:
    | string
    | ((input: {
        readonly params: unknown;
        readonly metadata: unknown;
      }) => string);
}

export interface RawRuntimeStepCompDef {
  readonly channels?: Readonly<Record<string, StandardSchemaV1>>;
  readonly streams?: Readonly<Record<string, StandardSchemaV1>>;
  readonly events?: Readonly<Record<string, true>>;
  readonly attributes?: Readonly<Record<string, StandardSchemaV1>>;
  readonly steps?: Readonly<Record<string, RawRuntimeStepDef>>;
  readonly requests?: Readonly<Record<string, RawRuntimeRequestDef>>;
  readonly queues?: Readonly<Record<string, RawRuntimeQueueDef>>;
  readonly topics?: Readonly<Record<string, RawRuntimeTopicDef>>;
  readonly schedules?: Readonly<Record<string, RawRuntimeScheduleDef>>;
  readonly childWorkflows?: Readonly<Record<string, RawRuntimeWorkflowDef>>;
  readonly externalWorkflows?: Readonly<Record<string, RawRuntimeWorkflowDef>>;
  readonly result: StandardSchemaV1;
  readonly undo: (ctx: unknown) => Promise<unknown>;
}

export interface RawRuntimeStepDef {
  readonly name: string;
  readonly args: StandardSchemaV1;
  readonly result: StandardSchemaV1;
  readonly retryPolicy?: RetryPolicyOptions;
  readonly compensation?: RawRuntimeStepCompDef;
  readonly execute: (ctx: {
    readonly args: unknown;
    readonly signal: AbortSignal;
  }) => Promise<unknown>;
}

export interface RawRuntimeRequestDef {
  readonly name: string;
  readonly payload: StandardSchemaV1;
  readonly response: StandardSchemaV1;
  readonly errors?: ErrorDefinitions;
  readonly compensation?: {
    readonly result: StandardSchemaV1;
    readonly errors?: ErrorDefinitions;
  };
}

export interface RawRuntimeIdentityDef {
  readonly schema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly args: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
}

export interface RawRuntimeWorkflowDef {
  readonly name: string;
  readonly args: StandardSchemaV1;
  readonly metadata: StandardSchemaV1;
  readonly result: StandardSchemaV1;
  readonly identity?: RawRuntimeIdentityDef;
  readonly errors?: ErrorDefinitions;
  readonly channels?: Readonly<Record<string, StandardSchemaV1>>;
  readonly streams?: Readonly<Record<string, StandardSchemaV1>>;
  readonly events?: Readonly<Record<string, true>>;
  readonly attributes?: Readonly<Record<string, StandardSchemaV1>>;
  readonly steps?: Readonly<Record<string, RawRuntimeStepDef>>;
  readonly requests?: Readonly<Record<string, RawRuntimeRequestDef>>;
  readonly queues?: Readonly<Record<string, RawRuntimeQueueDef>>;
  readonly topics?: Readonly<Record<string, RawRuntimeTopicDef>>;
  readonly schedules?: Readonly<Record<string, RawRuntimeScheduleDef>>;
  readonly childWorkflows?: Readonly<Record<string, RawRuntimeWorkflowDef>>;
  readonly externalWorkflows?: Readonly<Record<string, RawRuntimeWorkflowDef>>;
  readonly patches?: PatchDefinitions;
  readonly rng?: RngDefinitions;
  readonly evictAfterSeconds?: number | null;
  readonly execute: (ctx: unknown) => Promise<unknown>;
}

/** How a step attempt ended; see {@link StepAttempt}. */
export type StepAttemptEnding =
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly error: AttemptFailure }
  | { readonly status: "interrupted"; readonly interruption: AttemptInterruption }
  | { readonly status: "cancelled"; readonly cancelReason: StepAttemptCancelReason };

/** A step attempt as a run tracks it: ended in place when it ends. */
export interface MutableStepAttempt {
  readonly attemptNumber: number;
  readonly startedAtMs: number;
  status: AttemptStatus;
  endedAtMs: number | null;
  error: AttemptFailure | null;
  interruption: AttemptInterruption | null;
  cancelReason: StepAttemptCancelReason | null;
}

/** A step attempt as stored with a compensation's forward info. */
export type SerializedStepAttempt = Readonly<MutableStepAttempt>;

/** A step attempt that has started and not yet ended. */
export function runningStepAttempt(
  attemptNumber: number,
  startedAtMs: number,
): MutableStepAttempt {
  return {
    attemptNumber,
    startedAtMs,
    status: "running",
    endedAtMs: null,
    error: null,
    interruption: null,
    cancelReason: null,
  };
}

/** Record how `attempt` ended, at `endedAtMs`. */
export function endStepAttemptRecord(
  attempt: MutableStepAttempt,
  ending: StepAttemptEnding,
  endedAtMs: number,
): void {
  attempt.status = ending.status;
  attempt.endedAtMs = endedAtMs;
  attempt.error = ending.status === "failed" ? ending.error : null;
  attempt.interruption =
    ending.status === "interrupted" ? ending.interruption : null;
  attempt.cancelReason =
    ending.status === "cancelled" ? ending.cancelReason : null;
}

export type SerializedSagaRef =
  | {
      readonly kind: "step";
      readonly key: string;
      readonly ownerInstanceId: string;
      readonly opKey: string;
      readonly stepSlot: string;
      readonly stepName: string;
      readonly rawArgs: unknown;
      readonly status: "completed" | "cancelled";
      readonly result?: unknown;
      readonly cancelReason?: StepCancellationReason;
      readonly attempts: readonly SerializedStepAttempt[];
    }
  | {
      readonly kind: "request";
      readonly key: string;
      readonly requestId: string;
      readonly opKey: string;
      readonly reqSlot: string;
      readonly reqName: string;
      readonly payload: unknown;
      readonly status: "in_flight" | "completed" | "cancelled";
      readonly response?: unknown;
      readonly responseDefined?: boolean;
      readonly cancelReason?: RequestCancellationReason;
    };

export type SagaEntry =
  | {
      readonly kind: "step";
      readonly key: string;
      readonly ownerInstanceId: string;
      readonly opKey: string;
      readonly stepSlot: string;
      readonly stepDef: RawRuntimeStepDef;
      readonly rawArgs: unknown;
      status: "completed" | "cancelled";
      result?: unknown;
      cancelReason?: StepCancellationReason;
      readonly attempts: MutableStepAttempt[];
    }
  | {
      readonly kind: "request";
      readonly key: string;
      readonly requestId: string;
      readonly opKey: string;
      readonly reqSlot: string;
      readonly reqDef: RawRuntimeRequestDef;
      readonly payload: unknown;
      status: "in_flight" | "completed" | "cancelled";
      response?: unknown;
      responseDefined?: boolean;
      cancelReason?: RequestCancellationReason;
    }
  | {
      readonly kind: "child_saga";
      readonly key: string;
      readonly entries: readonly SagaEntry[];
    };

function sha256Uuid(input: string): string {
  const hex = createHash("sha256").update(input).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function deriveDeterministicChildId(
  parentInstanceId: string,
  opKey: string,
): string {
  return sha256Uuid(`child:${parentInstanceId}:${opKey}`);
}

export function deriveDeterministicCompId(
  rootWorkflowId: string,
  ownerInstanceId: string,
  opKey: string,
): string {
  return sha256Uuid(`comp:${rootWorkflowId}:${ownerInstanceId}:${opKey}`);
}

export function deriveDeterministicRequestId(
  rootWorkflowId: string,
  ownerInstanceId: string,
  opKey: string,
): string {
  return sha256Uuid(`req:${rootWorkflowId}:${ownerInstanceId}:${opKey}`);
}

export function deriveDeterministicRequestCompId(requestId: string): string {
  return sha256Uuid(`reqcomp:${requestId}`);
}

export function toPublicAttempts(
  attempts: readonly SerializedStepAttempt[],
): StepAttempt[] {
  return attempts.map((a) => ({
    attemptNumber: a.attemptNumber,
    status: a.status,
    startedAt: new Date(a.startedAtMs),
    endedAt: a.endedAtMs === null ? null : new Date(a.endedAtMs),
    error: a.error,
    interruption: a.interruption,
    cancelReason: a.cancelReason,
  }));
}

export function flattenSagaEntries(
  entries: readonly SagaEntry[],
): (Extract<SagaEntry, { kind: "step" | "request" }>)[] {
  const out: Extract<SagaEntry, { kind: "step" | "request" }>[] = [];
  for (const e of entries) {
    if (e.kind === "child_saga") {
      out.push(...flattenSagaEntries(e.entries));
    } else {
      out.push(e);
    }
  }
  return out;
}

export function serializeSagaEntries(
  entries: readonly SagaEntry[],
): SerializedSagaRef[] {
  return flattenSagaEntries(entries).map((e) => {
    if (e.kind === "step") {
      return {
        kind: "step",
        key: e.key,
        ownerInstanceId: e.ownerInstanceId,
        opKey: e.opKey,
        stepSlot: e.stepSlot,
        stepName: e.stepDef.name,
        rawArgs: e.rawArgs,
        status: e.status,
        result: e.result,
        cancelReason: e.cancelReason,
        attempts: e.attempts.map((a) => ({ ...a })),
      };
    }
    return {
      kind: "request",
      key: e.key,
      requestId: e.requestId,
      opKey: e.opKey,
      reqSlot: e.reqSlot,
      reqName: e.reqDef.name,
      payload: e.payload,
      status: e.status,
      response: e.response,
      responseDefined: e.responseDefined,
      cancelReason: e.cancelReason,
    };
  });
}

export interface WorkflowDefinitionLookup {
  readonly stepsByName: ReadonlyMap<string, RawRuntimeStepDef>;
  readonly requestsByName: ReadonlyMap<string, RawRuntimeRequestDef>;
}

export function buildWorkflowDefinitionLookup(
  rootWfDef: RawRuntimeWorkflowDef,
): WorkflowDefinitionLookup {
  const stepsByName = new Map<string, RawRuntimeStepDef>();
  const requestsByName = new Map<string, RawRuntimeRequestDef>();
  const visited = new Set<RawRuntimeWorkflowDef>();

  const visitWf = (wf: RawRuntimeWorkflowDef): void => {
    if (visited.has(wf)) return;
    visited.add(wf);
    if (wf.steps) {
      for (const s of Object.values(wf.steps)) {
        if (!stepsByName.has(s.name)) stepsByName.set(s.name, s);
        if (s.compensation?.steps) {
          for (const cs of Object.values(s.compensation.steps)) {
            if (!stepsByName.has(cs.name)) stepsByName.set(cs.name, cs);
          }
        }
        if (s.compensation?.requests) {
          for (const cr of Object.values(s.compensation.requests)) {
            if (!requestsByName.has(cr.name)) requestsByName.set(cr.name, cr);
          }
        }
        if (s.compensation?.childWorkflows) {
          for (const cw of Object.values(s.compensation.childWorkflows)) {
            visitWf(cw);
          }
        }
      }
    }
    if (wf.requests) {
      for (const r of Object.values(wf.requests)) {
        if (!requestsByName.has(r.name)) requestsByName.set(r.name, r);
      }
    }
    if (wf.childWorkflows) {
      for (const cw of Object.values(wf.childWorkflows)) {
        visitWf(cw);
      }
    }
  };

  visitWf(rootWfDef);
  return { stepsByName, requestsByName };
}

export function deserializeSagaRefs(
  refs: readonly SerializedSagaRef[],
  lookup: WorkflowDefinitionLookup,
): SagaEntry[] {
  const out: SagaEntry[] = [];
  for (const ref of refs) {
    if (ref.kind === "step") {
      const stepDef = lookup.stepsByName.get(ref.stepName);
      if (!stepDef || !stepDef.compensation) continue;
      out.push({
        kind: "step",
        key: ref.key,
        ownerInstanceId: ref.ownerInstanceId,
        opKey: ref.opKey,
        stepSlot: ref.stepSlot,
        stepDef,
        rawArgs: ref.rawArgs,
        status: ref.status,
        result: ref.result,
        cancelReason: ref.cancelReason,
        attempts: ref.attempts.map((a) => ({ ...a })),
      });
    } else {
      const reqDef = lookup.requestsByName.get(ref.reqName);
      if (!reqDef || !reqDef.compensation) continue;
      out.push({
        kind: "request",
        key: ref.key,
        requestId: ref.requestId,
        opKey: ref.opKey,
        reqSlot: ref.reqSlot,
        reqDef,
        payload: ref.payload,
        status: ref.status,
        response: ref.response,
        responseDefined: ref.responseDefined,
        cancelReason: ref.cancelReason,
      });
    }
  }
  return out;
}
