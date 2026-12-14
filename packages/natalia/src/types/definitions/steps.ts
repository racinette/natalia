import type { StandardSchemaV1 } from "../standard-schema";
import type {
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  StepAttempt,
} from "../results";
import type { ErrorDefinitions } from "./errors";
import type { HandlerAttemptsReadNamespace } from "../introspection";
import type { JsonSchemaConstraint } from "../json-input";
import type { CompensationContext } from "../context/context-interfaces";
import type { StepExecuteContext } from "./handlers";
import type { QueueDefinitions, TopicDefinitions } from "./messaging";
import type {
  AttributeDefinitions,
  ChannelDefinitions,
  EventDefinitions,
  StreamDefinitions,
} from "./primitives";
import type { RetryPolicyOptions } from "./policies";
import type { NonCompensableRequestDefinitions } from "./requests";
import type { ScheduleDefinitions } from "./schedules";
import type { NoDefinitionExtension } from "./type-augmentation";
import type { TopLevelWorkflowDefinitions, WorkflowDefinitions } from "./workflow-headers";

// =============================================================================
// STEP DEFINITION
// =============================================================================

/**
 * Step definition - created via defineStep().
 *
 * Steps are durable, idempotent operations executed outside the workflow.
 */
export type StepDefinition<
  TName extends string = string,
  TArgsSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  /* `any` in dependency slots: upper bound must not force contravariant `undo` ctx
   * to accept the maximal surface (breaks real compensations). */
  TCompensation extends
    | StepCompensationDefinition<
        TArgsSchema,
        TResultSchema,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any
      >
    | undefined = undefined,
> = {
  readonly name: TName;
  /**
   * Execute function — must return z.input<schema>.
   * Use your own application logger for step-level logging.
   */
  readonly execute: (
    ctx: StepExecuteContext<TArgsSchema>,
  ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
  /** Argument schema for observable, serializable step input. */
  readonly args: TArgsSchema;
  /** Result schema for encoding/decoding. */
  readonly result: TResultSchema;
  /**
   * Default retry **strategy** (interval, backoff, per-attempt `timeoutSeconds`).
   * Does not cap total attempts — use call-time `timeout` / `maxAttempts` when
   * the caller needs a stop condition.
   */
  readonly retryPolicy?: RetryPolicyOptions;
} & ([TCompensation] extends [undefined]
  ? NoDefinitionExtension
  : {
      /** Isolated compensation block definition for this step. */
      readonly compensation: TCompensation;
    });

export type NonCompensableStepDefinition = StepDefinition<string, any, any, undefined> & {
  readonly compensation?: never;
};

export type NonCompensableStepDefinitions = Record<
  string,
  NonCompensableStepDefinition
>;

export type StepCancellationReason =
  | "timeout"
  | "attempts_exhausted"
  | "scope_exit"
  | "workflow_ended";

export type RequestCancellationReason =
  | "timeout"
  | "scope_exit"
  | "workflow_ended";

/**
 * Forward step outcome on step compensation `undo` `ctx.info`.
 *
 * `attempts` lists every execution attempt whose start was persisted on that
 * forward step. At least one attempt exists whenever `undo` runs.
 */
export type CompensationInfo<TResult> =
  | {
      readonly status: "completed";
      readonly result: TResult;
      readonly attempts: HandlerAttemptsReadNamespace<StepAttempt>;
    }
  | {
      readonly status: "cancelled";
      readonly reason: StepCancellationReason;
      readonly attempts: HandlerAttemptsReadNamespace<StepAttempt>;
    };

/**
 * Forward request outcome snapshot on request compensation handler `ctx.forward`.
 *
 * `attempts` lists forward handler tries whose start was persisted for that
 * request invocation. On `"completed"`, read `response`; on `"cancelled"`,
 * reconcile against remote state.
 */
export type RequestCompensationInfo<
  TResponse,
  TForwardErrors extends ErrorDefinitions = Record<string, never>,
> =
  | {
      readonly status: "completed";
      readonly response: TResponse;
      readonly attempts: HandlerAttemptsReadNamespace<
        RequestHandlerAttempt<TForwardErrors>,
        RequestHandlerAttemptWhereTemplate
      >;
    }
  | {
      readonly status: "cancelled";
      readonly reason: RequestCancellationReason;
      readonly attempts: HandlerAttemptsReadNamespace<
        RequestHandlerAttempt<TForwardErrors>,
        RequestHandlerAttemptWhereTemplate
      >;
    };

/**
 * Step-local compensation block definition.
 */
export interface StepCompensationDefinition<
  TArgsSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TForwardResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TStreams extends StreamDefinitions = Record<string, never>,
  TEvents extends EventDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends NonCompensableStepDefinitions = Record<string, never>,
  TRequests extends NonCompensableRequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> {
  /** Per-instance channels for this compensation block. */
  readonly channels?: TChannels;
  /** Per-instance streams for this compensation block. */
  readonly streams?: TStreams;
  /** Per-instance events for this compensation block. */
  readonly events?: TEvents;
  /** Per-instance attributes for this compensation block. */
  readonly attributes?: TAttributes;
  /** Declared non-compensable step dependencies. */
  readonly steps?: TSteps;
  /** Declared non-compensable request dependencies. */
  readonly requests?: TRequests;
  /** Declared queue dependencies (the workflow can enqueue from compensation). */
  readonly queues?: TQueues;
  /** Declared topic dependencies (the compensation can publish). */
  readonly topics?: TTopics;
  /** Declared child workflow dependencies (exempt from compensable filter). */
  readonly childWorkflows?: TChildren;
  /** Declared external workflow dependencies (must have identity). */
  readonly externalWorkflows?: TExternalWorkflows;
  /** Declared schedule dependencies. */
  readonly schedules?: TSchedules;
  /** Compensation outcome schema (`z.void()` when there is no structured return). */
  readonly result: TResultSchema;
  /**
   * Compensation body. Receives forward step args on `ctx.args` and the
   * forward operation's settlement snapshot on `ctx.info`.
   */
  readonly undo: (
    ctx: CompensationContext<
      TChannels,
      TStreams,
      TEvents,
      TAttributes,
      TSteps,
      TRequests,
      TQueues,
      TTopics,
      TChildren,
      TExternalWorkflows,
      Record<string, never>,
      Record<string, never>,
      [],
      TArgsSchema,
      TForwardResultSchema,
      TSchedules
    >,
  ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
}

/**
 * Widest `StepCompensationDefinition` — upper bound for maps and loose authoring.
 */
export type MaximalStepCompensationDefinition = StepCompensationDefinition<
  JsonSchemaConstraint,
  JsonSchemaConstraint,
  ChannelDefinitions,
  StreamDefinitions,
  EventDefinitions,
  AttributeDefinitions,
  NonCompensableStepDefinitions,
  NonCompensableRequestDefinitions,
  QueueDefinitions,
  TopicDefinitions,
  WorkflowDefinitions,
  TopLevelWorkflowDefinitions,
  JsonSchemaConstraint,
  ScheduleDefinitions
>;

/** Upper-bound step shape used by compensation block typing. */
export type WidestStepDefinition = StepDefinition<string, any, any, any>;

/**
 * Map of step definitions.
 */
export type StepDefinitions = Record<string, StepDefinition<string, any, any, any>>;

export type CompensationBlockStatus =
  | "pending"
  | "running"
  | "completed"
  | "halted"
  | "skipped";
