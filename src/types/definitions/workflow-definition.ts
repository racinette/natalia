import type { StandardSchemaV1 } from "../standard-schema";
import type { JsonObjectSchemaConstraint, JsonSchemaConstraint } from "../json-input";
import type { WorkflowExecuteContext } from "../context/context-interfaces";
import type { WorkflowErrorDefinitions } from "./errors";
import type {
  PatchDefinitions,
  AttributeDefinitions,
  ChannelDefinitions,
  EventDefinitions,
  StreamDefinitions,
} from "./primitives";
import type { QueueDefinitions, TopicDefinitions } from "./messaging";
import type { RequestDefinitions } from "./requests";
import type { RetentionValue } from "./policies";
import type { RngDefinitions } from "./rng";
import type { ScheduleDefinitions } from "./schedules";
import type { StepDefinitions } from "./steps";
import type {
  AnyWorkflowIdentity,
  TopLevelWorkflowDefinitions,
  WorkflowHeader,
  WorkflowDefinitions,
} from "./workflow-headers";

/**
 * Any workflow definition shape (includes child-only workflows).
 */
export type AnyWorkflowDefinition = WorkflowDefinition<
  string,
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
  JsonSchemaConstraint,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  WorkflowErrorDefinitions,
  PatchDefinitions,
  RngDefinitions,
  AnyWorkflowIdentity | undefined,
  ScheduleDefinitions
>;

/**
 * Top-level workflow definition shape (requires an `identity` block).
 */
export type TopLevelWorkflowDefinition = WorkflowDefinition<
  string,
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
  JsonSchemaConstraint,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  WorkflowErrorDefinitions,
  PatchDefinitions,
  RngDefinitions,
  AnyWorkflowIdentity,
  ScheduleDefinitions
>;

// =============================================================================
// WORKFLOW DEFINITION
// =============================================================================

/**
 * Workflow definition — the blueprint for workflow instances.
 */
export type WorkflowDefinition<
  TName extends string = string,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TStreams extends StreamDefinitions = Record<string, never>,
  TEvents extends EventDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TIdentity extends AnyWorkflowIdentity | undefined = AnyWorkflowIdentity | undefined,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = WorkflowHeader<
  TName,
  TChannels,
  TStreams,
  TEvents,
  TAttributes,
  TArgs,
  TMetadata,
  TResultSchema,
  TErrors,
  TIdentity
> & {
  /** Step definitions */
  readonly steps?: TSteps;

  /** Request definitions */
  readonly requests?: TRequests;

  /** Queue definitions (for ctx.queues) */
  readonly queues?: TQueues;

  /** Topic definitions (for ctx.topics) */
  readonly topics?: TTopics;

  /** Schedule definitions (for ctx.schedules) */
  readonly schedules?: TSchedules;

  /**
   * Child workflow definitions. Child workflows are always parent-owned and
   * awaitable.
   */
  readonly childWorkflows?: TChildren;

  /** External workflow definitions (for ctx.externalWorkflows — must have identity) */
  readonly externalWorkflows?: TExternalWorkflows;

  /**
   * Patch definitions for safe workflow evolution.
   */
  readonly patches?: TPatches;

  /**
   * RNG definitions for deterministic randomness.
   */
  readonly rng?: TRng;

  /**
   * Declarative archive retention duration in seconds, or `null` to keep forever.
   */
  readonly retention?: RetentionValue;

  /**
   * Passivation threshold for this workflow definition.
   */
  readonly evictAfterSeconds?: number | null;

  /**
   * Workflow execution function.
   */
  execute(
    ctx: WorkflowExecuteContext<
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
      TPatches,
      TRng,
      TErrors,
      TArgs,
      TSchedules
    >,
  ): Promise<StandardSchemaV1.InferInput<TResultSchema>>;
};
