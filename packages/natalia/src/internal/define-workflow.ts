import type { StandardSchemaV1 } from "../types/standard-schema";
import type {
  QueueDefinitions,
  TopicDefinitions,
  ScheduleDefinitions,
  RetentionValue,
  AttributeDefinitions,
  ChannelDefinitions,
  StreamDefinitions,
  EventDefinitions,
  StepDefinitions,
  RequestDefinitions,
  TopLevelWorkflowDefinitions,
  WorkflowDefinitions,
  WorkflowDefinition,
  AnyWorkflowIdentity,
  WorkflowIdentityBlock,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  WorkflowExecuteContext,
  PatchDefinitions,
  RngDefinitions,
  WorkflowErrorDefinitions,
} from "../types";
import {
  validateErrorDefinitions,
  validateIdentityBlock,
  validateRetentionValue,
} from "./define-primitives";

// =============================================================================
// DEFINE WORKFLOW
// =============================================================================

export function defineWorkflow<
  TName extends string,
  TArgs extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TResultSchema extends JsonSchemaConstraint,
  TIdentitySchema extends JsonObjectSchemaConstraint,
  const TIdentity extends WorkflowIdentityBlock<TIdentitySchema, TArgs, TMetadata>,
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
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
>(config: {
  name: TName;
  args: TArgs;
  metadata: TMetadata;
  result: TResultSchema;
  identity: TIdentity &
    WorkflowIdentityBlock<TIdentitySchema, TArgs, TMetadata>;
  channels?: TChannels;
  streams?: TStreams;
  events?: TEvents;
  attributes?: TAttributes;
  steps?: TSteps;
  requests?: TRequests;
  queues?: TQueues;
  topics?: TTopics;
  schedules?: TSchedules;
  childWorkflows?: TChildren;
  externalWorkflows?: TExternalWorkflows;
  patches?: TPatches;
  rng?: TRng;
  errors?: TErrors;
  retention?: RetentionValue;
  evictAfterSeconds?: number | null;
  execute: (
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
  ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
}): WorkflowDefinition<
  TName,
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
  TResultSchema,
  TArgs,
  TMetadata,
  TErrors,
  TPatches,
  TRng,
  TIdentity,
  TSchedules
>;
export function defineWorkflow<
  TName extends string,
  TArgs extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TResultSchema extends JsonSchemaConstraint,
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
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
>(config: {
  name: TName;
  args: TArgs;
  metadata: TMetadata;
  result: TResultSchema;
  identity?: undefined;
  channels?: TChannels;
  streams?: TStreams;
  events?: TEvents;
  attributes?: TAttributes;
  steps?: TSteps;
  requests?: TRequests;
  queues?: TQueues;
  topics?: TTopics;
  schedules?: TSchedules;
  childWorkflows?: TChildren;
  externalWorkflows?: TExternalWorkflows;
  patches?: TPatches;
  rng?: TRng;
  errors?: TErrors;
  retention?: RetentionValue;
  evictAfterSeconds?: number | null;
  execute: (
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
  ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
}): WorkflowDefinition<
  TName,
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
  TResultSchema,
  TArgs,
  TMetadata,
  TErrors,
  TPatches,
  TRng,
  undefined,
  TSchedules
>;
export function defineWorkflow(config: {
  name: string;
  args: JsonSchemaConstraint;
  metadata: JsonObjectSchemaConstraint;
  result: JsonSchemaConstraint;
  identity?: AnyWorkflowIdentity;
  channels?: ChannelDefinitions;
  streams?: StreamDefinitions;
  events?: EventDefinitions;
  attributes?: AttributeDefinitions;
  steps?: StepDefinitions;
  requests?: RequestDefinitions;
  queues?: QueueDefinitions;
  topics?: TopicDefinitions;
  schedules?: ScheduleDefinitions;
  childWorkflows?: WorkflowDefinitions;
  externalWorkflows?: TopLevelWorkflowDefinitions;
  patches?: PatchDefinitions;
  rng?: RngDefinitions;
  errors?: WorkflowErrorDefinitions;
  retention?: RetentionValue;
  evictAfterSeconds?: number | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- widened overload implementation ctx
  execute: (ctx: any) => Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- widened overload implementation return
}): WorkflowDefinition<any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Workflow name must be a non-empty string");
  }
  if (
    !config.result ||
    typeof config.result !== "object" ||
    !("~standard" in config.result)
  ) {
    throw new Error("result must be a standard schema");
  }

  const channels = config.channels ?? {};
  if (config.channels !== undefined) {
    if (typeof config.channels !== "object" || Array.isArray(config.channels)) {
      throw new Error("channels must be an object");
    }
    for (const [name, schema] of Object.entries(config.channels)) {
      if (!schema || typeof schema !== "object" || !("~standard" in schema)) {
        throw new Error(`Channel '${name}' must have a standard schema`);
      }
    }
  }

  const streams = config.streams ?? {};
  if (config.streams !== undefined) {
    if (typeof config.streams !== "object" || Array.isArray(config.streams)) {
      throw new Error("streams must be an object");
    }
    for (const [name, schema] of Object.entries(config.streams)) {
      if (!schema || typeof schema !== "object" || !("~standard" in schema)) {
        throw new Error(`Stream '${name}' must have a standard schema`);
      }
    }
  }

  const events = config.events ?? {};
  if (config.events !== undefined) {
    if (typeof config.events !== "object" || Array.isArray(config.events)) {
      throw new Error("events must be an object");
    }
    for (const [name, value] of Object.entries(config.events)) {
      if (value !== true) {
        throw new Error(`Event '${name}' must be true`);
      }
    }
  }

  const attributes = config.attributes ?? {};
  if (config.attributes !== undefined) {
    if (typeof config.attributes !== "object" || Array.isArray(config.attributes)) {
      throw new Error("attributes must be an object");
    }
    for (const [name, schema] of Object.entries(config.attributes)) {
      if (!schema || typeof schema !== "object" || !("~standard" in schema)) {
        throw new Error(`Attribute '${name}' must have a standard schema`);
      }
    }
  }

  const steps = config.steps ?? {};
  if (config.steps !== undefined) {
    if (typeof config.steps !== "object" || Array.isArray(config.steps)) {
      throw new Error("steps must be an object");
    }
    for (const [name, step] of Object.entries(config.steps)) {
      if (!step || typeof step !== "object") {
        throw new Error(`Step '${name}' must be a valid step definition`);
      }
      if (typeof step.execute !== "function") {
        throw new Error(`Step '${name}' must have an execute function`);
      }
    }
  }

  const requests = config.requests ?? {};
  if (config.requests !== undefined) {
    if (typeof config.requests !== "object" || Array.isArray(config.requests)) {
      throw new Error("requests must be an object");
    }
    for (const [name, request] of Object.entries(config.requests)) {
      if (!request || typeof request !== "object") {
        throw new Error(`Request '${name}' must be a valid request definition`);
      }
      if (!request.name || typeof request.name !== "string") {
        throw new Error(`Request '${name}' must have a name`);
      }
      if (!request.payload || !("~standard" in request.payload)) {
        throw new Error(`Request '${name}' must have a standard payload schema`);
      }
      if (!request.response || !("~standard" in request.response)) {
        throw new Error(`Request '${name}' must have a standard response schema`);
      }
    }
  }

  const queues = config.queues ?? {};
  if (config.queues !== undefined) {
    if (typeof config.queues !== "object" || Array.isArray(config.queues)) {
      throw new Error("queues must be an object");
    }
    for (const [name, queue] of Object.entries(config.queues)) {
      if (!queue || typeof queue !== "object") {
        throw new Error(`Queue '${name}' must be a valid queue definition`);
      }
      if (!queue.name || typeof queue.name !== "string") {
        throw new Error(`Queue '${name}' must have a name`);
      }
      if (!queue.message || !("~standard" in queue.message)) {
        throw new Error(`Queue '${name}' must have a standard message schema`);
      }
    }
  }

  const topics = config.topics ?? {};
  if (config.topics !== undefined) {
    if (typeof config.topics !== "object" || Array.isArray(config.topics)) {
      throw new Error("topics must be an object");
    }
    for (const [name, topic] of Object.entries(config.topics)) {
      if (!topic || typeof topic !== "object") {
        throw new Error(`Topic '${name}' must be a valid topic definition`);
      }
      if (!topic.name || typeof topic.name !== "string") {
        throw new Error(`Topic '${name}' must have a name`);
      }
      if (!topic.record || !("~standard" in topic.record)) {
        throw new Error(`Topic '${name}' must have a standard record schema`);
      }
      if (
        topic.metadata !== undefined &&
        (typeof topic.metadata !== "object" || !("~standard" in topic.metadata))
      ) {
        throw new Error(`Topic '${name}' metadata must be a standard schema when provided`);
      }
    }
  }

  const schedules = config.schedules ?? {};
  if (config.schedules !== undefined) {
    if (typeof config.schedules !== "object" || Array.isArray(config.schedules)) {
      throw new Error("schedules must be an object");
    }
    for (const [name, sched] of Object.entries(config.schedules)) {
      if (!sched || typeof sched !== "object" || !sched.name) {
        throw new Error(`Schedule '${name}' must be a valid schedule definition`);
      }
    }
  }

  const childWorkflows = config.childWorkflows ?? {};
  if (config.childWorkflows !== undefined) {
    if (typeof config.childWorkflows !== "object" || Array.isArray(config.childWorkflows)) {
      throw new Error("childWorkflows must be an object");
    }
    for (const [name, wf] of Object.entries(config.childWorkflows)) {
      if (!wf || typeof wf !== "object") {
        throw new Error(
          `Child workflow '${name}' must be a valid workflow definition or header`,
        );
      }
      if (!wf.name || typeof wf.name !== "string") {
        throw new Error(`Child workflow '${name}' must have a name`);
      }
    }
  }

  const externalWorkflows = config.externalWorkflows ?? {};
  if (config.externalWorkflows !== undefined) {
    if (typeof config.externalWorkflows !== "object" || Array.isArray(config.externalWorkflows)) {
      throw new Error("externalWorkflows must be an object");
    }
    for (const [name, wf] of Object.entries(config.externalWorkflows)) {
      if (!wf || typeof wf !== "object" || !wf.identity) {
        throw new Error(
          `External workflow '${name}' must be a top-level workflow with an identity block`,
        );
      }
      if (!wf.name || typeof wf.name !== "string") {
        throw new Error(`External workflow '${name}' must have a name`);
      }
    }
  }

  if (typeof config.execute !== "function") {
    throw new Error("execute must be a function");
  }
  if (
    !config.args ||
    typeof config.args !== "object" ||
    !("~standard" in config.args)
  ) {
    throw new Error("args must be a standard schema");
  }
  if (
    !config.metadata ||
    typeof config.metadata !== "object" ||
    !("~standard" in config.metadata)
  ) {
    throw new Error("metadata must be a standard schema");
  }

  if (config.identity !== undefined) {
    validateIdentityBlock(config.identity);
  }

  const errors = config.errors ?? {};
  if (config.errors !== undefined) {
    validateErrorDefinitions(config.errors, "errors");
  }

  if (config.patches !== undefined) {
    if (typeof config.patches !== "object" || Array.isArray(config.patches)) {
      throw new Error("patches must be an object");
    }
    for (const [name, value] of Object.entries(config.patches)) {
      if (typeof value !== "boolean") {
        throw new Error(`Patch '${name}' must be a boolean`);
      }
    }
  }

  if (config.rng !== undefined) {
    if (typeof config.rng !== "object" || Array.isArray(config.rng)) {
      throw new Error("rng must be an object");
    }
    for (const [name, value] of Object.entries(config.rng)) {
      if (value !== true && typeof value !== "function") {
        throw new Error(
          `RNG '${name}' must be true (simple) or a key derivation function (parametrized)`,
        );
      }
    }
  }

  validateRetentionValue(config.retention, "Workflow retention");

  if (config.evictAfterSeconds !== undefined && config.evictAfterSeconds !== null) {
    if (
      typeof config.evictAfterSeconds !== "number" ||
      config.evictAfterSeconds <= 0
    ) {
      throw new Error("evictAfterSeconds must be a positive number or null");
    }
  }

  const patches = config.patches ?? {};
  const rng = config.rng ?? {};

  return {
    ...config,
    channels,
    streams,
    events,
    attributes,
    steps,
    requests,
    queues,
    topics,
    schedules,
    childWorkflows,
    externalWorkflows,
    errors,
    patches,
    rng,
    __nataliaAuthoringKind: "definition" as const,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches widened overload implementation return
  } as unknown as WorkflowDefinition<any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any>;
}
