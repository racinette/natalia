import type { StandardSchemaV1 } from "../types/standard-schema";
import type {
  AttributeDefinitions,
  ChannelDefinitions,
  StreamDefinitions,
  EventDefinitions,
  TopLevelWorkflowDefinitions,
  WorkflowDefinitions,
  WorkflowDefinition,
  AnyWorkflowIdentity,
  WorkflowIdentityBlock,
  WorkflowReference,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  PatchDefinitions,
  RngDefinitions,
  WorkflowErrorDefinitions,
  WorkflowInterface,
  WorkflowImplementInput,
  StepInterfaces,
  RequestInterfaces,
  QueueInterfaces,
  TopicInterfaces,
  ScheduleInterfaces,
} from "../types";
import type {
  StepsFromInterfaces,
  RequestsFromInterfaces,
  QueuesFromInterfaces,
  TopicsFromInterfaces,
  SchedulesFromInterfaces,
  ForbidWorkflowHeaderLockedFieldsInExtend,
} from "../types/definitions/workflow-contract";
import { WORKFLOW_HEADER_LOCKED_IN_EXTEND } from "../types/definitions/workflow-contract";
import {
  validateErrorDefinitions,
  validateIdentityBlock,
  validateRetentionValue,
} from "./define-primitives";
import { defineWorkflow } from "./define-workflow";

// =============================================================================
// DEFINE WORKFLOW HEADER
// =============================================================================

type ExtStreamsSel<Ext> = Ext extends { streams?: infer St }
  ? St extends StreamDefinitions
    ? St
    : Record<string, never>
  : Record<string, never>;

type ExtEventsSel<Ext> = Ext extends { events?: infer Ev }
  ? Ev extends EventDefinitions
    ? Ev
    : Record<string, never>
  : Record<string, never>;

type ExtAttributesSel<Ext> = Ext extends { attributes?: infer At }
  ? At extends AttributeDefinitions
    ? At
    : Record<string, never>
  : Record<string, never>;

type ExtStepsSel<Ext> = Ext extends { steps?: infer S }
  ? S extends StepInterfaces
    ? S
    : Record<string, never>
  : Record<string, never>;

type ExtRequestsSel<Ext> = Ext extends { requests?: infer R }
  ? R extends RequestInterfaces
    ? R
    : Record<string, never>
  : Record<string, never>;

type ExtQueuesSel<Ext> = Ext extends { queues?: infer Q }
  ? Q extends QueueInterfaces
    ? Q
    : Record<string, never>
  : Record<string, never>;

type ExtTopicsSel<Ext> = Ext extends { topics?: infer T }
  ? T extends TopicInterfaces
    ? T
    : Record<string, never>
  : Record<string, never>;

type ExtSchedulesSel<Ext> = Ext extends { schedules?: infer Sch }
  ? Sch extends ScheduleInterfaces
    ? Sch
    : Record<string, never>
  : Record<string, never>;

type ExtChildrenSel<Ext> = Ext extends { childWorkflows?: infer C }
  ? C extends WorkflowDefinitions
    ? C
    : Record<string, never>
  : Record<string, never>;

type ExtPatchesSel<Ext> = Ext extends { patches?: infer P }
  ? P extends PatchDefinitions
    ? P
    : Record<string, never>
  : Record<string, never>;

type ExtRngSel<Ext> = Ext extends { rng?: infer G }
  ? G extends RngDefinitions
    ? G
    : Record<string, never>
  : Record<string, never>;

type WorkflowHeaderReturn<
  TName extends string,
  TChannels extends ChannelDefinitions,
  TArgs extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TResult extends JsonSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions,
  TIdentity extends AnyWorkflowIdentity | undefined,
> = WorkflowReference<
  TName,
  TChannels,
  TArgs,
  TMetadata,
  TResult,
  TErrors,
  TIdentity
> & {
  readonly __nataliaAuthoringKind: "header";
  extend: <const Ext extends object>(
    extension: Ext & ForbidWorkflowHeaderLockedFieldsInExtend,
  ) => WorkflowInterfaceReturn<
    TName,
    TChannels,
    ExtStreamsSel<Ext>,
    ExtEventsSel<Ext>,
    ExtAttributesSel<Ext>,
    ExtStepsSel<Ext>,
    ExtRequestsSel<Ext>,
    ExtQueuesSel<Ext>,
    ExtTopicsSel<Ext>,
    ExtChildrenSel<Ext>,
    TResult,
    TArgs,
    TMetadata,
    TErrors,
    TIdentity,
    ExtPatchesSel<Ext>,
    ExtRngSel<Ext>,
    ExtSchedulesSel<Ext>
  >;
};

type WorkflowInterfaceReturn<
  TName extends string,
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions,
  TSteps extends StepInterfaces,
  TRequests extends RequestInterfaces,
  TQueues extends QueueInterfaces,
  TTopics extends TopicInterfaces,
  TChildren extends WorkflowDefinitions,
  TResultSchema extends JsonSchemaConstraint,
  TArgs extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions,
  TIdentity extends AnyWorkflowIdentity | undefined,
  TPatches extends PatchDefinitions,
  TRng extends RngDefinitions,
  TSchedules extends ScheduleInterfaces,
> = WorkflowInterface<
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
  TResultSchema,
  TArgs,
  TMetadata,
  TErrors,
  TIdentity,
  TPatches,
  TRng,
  TSchedules
> & {
  readonly __nataliaAuthoringKind: "interface";
  implement: <TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>>(
    impl: WorkflowImplementInput<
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
      TSchedules
    >,
  ) => WorkflowDefinition<
    TName,
    TChannels,
    TStreams,
    TEvents,
    TAttributes,
    StepsFromInterfaces<TSteps>,
    RequestsFromInterfaces<TRequests>,
    QueuesFromInterfaces<TQueues>,
    TopicsFromInterfaces<TTopics>,
    TChildren,
    TExternalWorkflows,
    TResultSchema,
    TArgs,
    TMetadata,
    TErrors,
    TPatches,
    TRng,
    TIdentity,
    SchedulesFromInterfaces<TSchedules>
  > & { readonly __nataliaAuthoringKind: "definition" };
};

function assertWorkflowHeaderExtendHasNoLockedKeys(extension: object): void {
  for (const k of WORKFLOW_HEADER_LOCKED_IN_EXTEND) {
    if (Object.prototype.hasOwnProperty.call(extension, k)) {
      throw new Error(
        `defineWorkflowHeader(...).extend() must not receive header field "${k}" — it is fixed on the header.`,
      );
    }
  }
}

/**
 * Define a minimal workflow descriptor for use in `childWorkflows` and
 * `externalWorkflows` references before the full workflow is defined.
 *
 * Omit `identity` for child-only workflows.
 */
export function defineWorkflowHeader<
  TName extends string,
  TArgs extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TResult extends JsonSchemaConstraint,
  TIdentitySchema extends JsonObjectSchemaConstraint,
  const TIdentity extends WorkflowIdentityBlock<TIdentitySchema, TArgs, TMetadata>,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
>(config: {
  name: TName;
  args: TArgs;
  metadata: TMetadata;
  result: TResult;
  identity: TIdentity &
    WorkflowIdentityBlock<TIdentitySchema, TArgs, TMetadata>;
  channels?: TChannels;
  errors?: TErrors;
}): WorkflowHeaderReturn<
  TName,
  TChannels,
  TArgs,
  TMetadata,
  TResult,
  TErrors,
  TIdentity
>;
export function defineWorkflowHeader<
  TName extends string,
  TArgs extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TResult extends JsonSchemaConstraint,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
>(config: {
  name: TName;
  args: TArgs;
  metadata: TMetadata;
  result: TResult;
  identity?: undefined;
  channels?: TChannels;
  errors?: TErrors;
}): WorkflowHeaderReturn<
  TName,
  TChannels,
  TArgs,
  TMetadata,
  TResult,
  TErrors,
  undefined
>;
export function defineWorkflowHeader(config: {
  name: string;
  args: JsonSchemaConstraint;
  metadata: JsonObjectSchemaConstraint;
  result: JsonSchemaConstraint;
  identity?: AnyWorkflowIdentity;
  channels?: ChannelDefinitions;
  errors?: WorkflowErrorDefinitions;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- widened overload implementation return
}): WorkflowHeaderReturn<any, any, any, any, any, any, any> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Workflow name must be a non-empty string");
  }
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
  if (
    !config.result ||
    typeof config.result !== "object" ||
    !("~standard" in config.result)
  ) {
    throw new Error("result must be a standard schema");
  }
  if (config.errors !== undefined) {
    validateErrorDefinitions(config.errors, "errors");
  }
  if (config.identity !== undefined) {
    validateIdentityBlock(config.identity);
  }
  return {
    ...config,
    __nataliaAuthoringKind: "header" as const,
    extend: (extension: Record<string, unknown>) => {
      assertWorkflowHeaderExtendHasNoLockedKeys(extension);
      return defineWorkflowInterface({
        ...config,
        ...extension,
      } as unknown as Parameters<typeof defineWorkflowInterface>[0]);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches widened overload implementation return
  } as unknown as WorkflowHeaderReturn<any, any, any, any, any, any, any>;
}

// =============================================================================
// DEFINE WORKFLOW INTERFACE
// =============================================================================

export function defineWorkflowInterface<
  TName extends string,
  TIdentitySchema extends JsonObjectSchemaConstraint,
  const TIdentity extends WorkflowIdentityBlock<TIdentitySchema, TArgs, TMetadata>,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TStreams extends StreamDefinitions = Record<string, never>,
  TEvents extends EventDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepInterfaces = Record<string, never>,
  TRequests extends RequestInterfaces = Record<string, never>,
  TQueues extends QueueInterfaces = Record<string, never>,
  TTopics extends TopicInterfaces = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TSchedules extends ScheduleInterfaces = Record<string, never>,
>(
  config: WorkflowInterface<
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
    TResultSchema,
    TArgs,
    TMetadata,
    TErrors,
    TIdentity,
    TPatches,
    TRng,
    TSchedules
  > & {
    readonly identity: TIdentity &
      WorkflowIdentityBlock<TIdentitySchema, TArgs, TMetadata>;
  },
): WorkflowInterfaceReturn<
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
  TResultSchema,
  TArgs,
  TMetadata,
  TErrors,
  TIdentity,
  TPatches,
  TRng,
  TSchedules
>;
export function defineWorkflowInterface<
  TName extends string,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TStreams extends StreamDefinitions = Record<string, never>,
  TEvents extends EventDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepInterfaces = Record<string, never>,
  TRequests extends RequestInterfaces = Record<string, never>,
  TQueues extends QueueInterfaces = Record<string, never>,
  TTopics extends TopicInterfaces = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TSchedules extends ScheduleInterfaces = Record<string, never>,
>(
  config: WorkflowInterface<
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
    TResultSchema,
    TArgs,
    TMetadata,
    TErrors,
    undefined,
    TPatches,
    TRng,
    TSchedules
  > & {
    readonly identity?: undefined;
  },
): WorkflowInterfaceReturn<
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
  TResultSchema,
  TArgs,
  TMetadata,
  TErrors,
  undefined,
  TPatches,
  TRng,
  TSchedules
>;
export function defineWorkflowInterface<
  TName extends string,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TStreams extends StreamDefinitions = Record<string, never>,
  TEvents extends EventDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepInterfaces = Record<string, never>,
  TRequests extends RequestInterfaces = Record<string, never>,
  TQueues extends QueueInterfaces = Record<string, never>,
  TTopics extends TopicInterfaces = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  const TIdentity extends AnyWorkflowIdentity | undefined = AnyWorkflowIdentity | undefined,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TSchedules extends ScheduleInterfaces = Record<string, never>,
>(
  config: WorkflowInterface<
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
    TResultSchema,
    TArgs,
    TMetadata,
    TErrors,
    TIdentity,
    TPatches,
    TRng,
    TSchedules
  >,
): WorkflowInterfaceReturn<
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
  TResultSchema,
  TArgs,
  TMetadata,
  TErrors,
  TIdentity,
  TPatches,
  TRng,
  TSchedules
> {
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
  if (config.identity !== undefined) {
    validateIdentityBlock(config.identity);
  }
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
  if (config.steps !== undefined) {
    if (typeof config.steps !== "object" || Array.isArray(config.steps)) {
      throw new Error("steps must be an object");
    }
    for (const [name, step] of Object.entries(config.steps)) {
      if (!step || typeof step !== "object") {
        throw new Error(`Step interface '${name}' must be an object`);
      }
      if (typeof (step as { execute?: unknown }).execute === "function") {
        throw new Error(
          `Step interface '${name}' must not include execute — use defineStepInterface(...).implement(...)`,
        );
      }
      if (!(step as { name?: unknown }).name || typeof (step as { name: string }).name !== "string") {
        throw new Error(`Step interface '${name}' must have a name`);
      }
      if (
        !(step as { args?: unknown }).args ||
        typeof (step as { args: object }).args !== "object" ||
        !("~standard" in (step as { args: object }).args)
      ) {
        throw new Error(`Step interface '${name}' must have a standard args schema`);
      }
      if (
        !(step as { result?: unknown }).result ||
        typeof (step as { result: object }).result !== "object" ||
        !("~standard" in (step as { result: object }).result)
      ) {
        throw new Error(`Step interface '${name}' must have a standard result schema`);
      }
      const comp = (step as { compensation?: { undo?: unknown } }).compensation;
      if (comp !== undefined && typeof comp === "object" && comp !== null && typeof comp.undo === "function") {
        throw new Error(
          `Step interface '${name}' compensation must not include undo — add it in implement()`,
        );
      }
      if (
        comp !== undefined &&
        typeof comp === "object" &&
        comp !== null &&
        (comp as { externalWorkflows?: unknown }).externalWorkflows !== undefined
      ) {
        throw new Error(
          `Step interface '${name}' compensation must not include externalWorkflows — add it in implement()`,
        );
      }
    }
  }
  if (config.requests !== undefined) {
    if (typeof config.requests !== "object" || Array.isArray(config.requests)) {
      throw new Error("requests must be an object");
    }
    for (const [name, request] of Object.entries(config.requests)) {
      if (!request || typeof request !== "object") {
        throw new Error(`Request interface '${name}' must be an object`);
      }
      if (typeof (request as { registerHandler?: unknown }).registerHandler === "function") {
        throw new Error(
          `Request interface '${name}' must not include registerHandler — use defineRequest() inside implement()`,
        );
      }
      if (!(request as { name?: unknown }).name || typeof (request as { name: string }).name !== "string") {
        throw new Error(`Request interface '${name}' must have a name`);
      }
      if (
        !(request as { payload?: unknown }).payload ||
        typeof (request as { payload: object }).payload !== "object" ||
        !("~standard" in (request as { payload: object }).payload)
      ) {
        throw new Error(`Request interface '${name}' must have a standard payload schema`);
      }
      if (
        !(request as { response?: unknown }).response ||
        typeof (request as { response: object }).response !== "object" ||
        !("~standard" in (request as { response: object }).response)
      ) {
        throw new Error(`Request interface '${name}' must have a standard response schema`);
      }
    }
  }
  if (config.queues !== undefined) {
    if (typeof config.queues !== "object" || Array.isArray(config.queues)) {
      throw new Error("queues must be an object");
    }
    for (const [name, queue] of Object.entries(config.queues)) {
      if (!queue || typeof queue !== "object") {
        throw new Error(`Queue interface '${name}' must be an object`);
      }
      if (typeof (queue as { registerHandler?: unknown }).registerHandler === "function") {
        throw new Error(
          `Queue interface '${name}' must not include registerHandler — register on client.queues.<definitionName>`,
        );
      }
      if (!(queue as { name?: unknown }).name || typeof (queue as { name: string }).name !== "string") {
        throw new Error(`Queue interface '${name}' must have a name`);
      }
      if (
        !(queue as { message?: unknown }).message ||
        typeof (queue as { message: object }).message !== "object" ||
        !("~standard" in (queue as { message: object }).message)
      ) {
        throw new Error(`Queue interface '${name}' must have a standard message schema`);
      }
    }
  }
  if (config.topics !== undefined) {
    if (typeof config.topics !== "object" || Array.isArray(config.topics)) {
      throw new Error("topics must be an object");
    }
    for (const [name, topic] of Object.entries(config.topics)) {
      if (!topic || typeof topic !== "object") {
        throw new Error(`Topic interface '${name}' must be an object`);
      }
      if (!(topic as { name?: unknown }).name || typeof (topic as { name: string }).name !== "string") {
        throw new Error(`Topic interface '${name}' must have a name`);
      }
      if (
        !(topic as { record?: unknown }).record ||
        typeof (topic as { record: object }).record !== "object" ||
        !("~standard" in (topic as { record: object }).record)
      ) {
        throw new Error(`Topic interface '${name}' must have a standard record schema`);
      }
      if (
        (topic as { metadata?: unknown }).metadata !== undefined &&
        (typeof (topic as { metadata: object }).metadata !== "object" ||
          !("~standard" in (topic as { metadata: object }).metadata))
      ) {
        throw new Error(`Topic interface '${name}' metadata must be a standard schema when provided`);
      }
    }
  }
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
  if (config.childWorkflows !== undefined) {
    if (typeof config.childWorkflows !== "object" || Array.isArray(config.childWorkflows)) {
      throw new Error("childWorkflows must be an object");
    }
    for (const [name, wf] of Object.entries(config.childWorkflows)) {
      if (!wf || typeof wf !== "object") {
        throw new Error(`Child workflow '${name}' must be a valid workflow definition or header`);
      }
      if (!(wf as { name?: unknown }).name || typeof (wf as { name: string }).name !== "string") {
        throw new Error(`Child workflow '${name}' must have a name`);
      }
    }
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
        throw new Error(`RNG '${name}' must be true (simple) or a key derivation function (parametrized)`);
      }
    }
  }
  validateRetentionValue(config.retention, "Workflow retention");
  if (config.evictAfterSeconds !== undefined && config.evictAfterSeconds !== null) {
    if (typeof config.evictAfterSeconds !== "number" || config.evictAfterSeconds <= 0) {
      throw new Error("evictAfterSeconds must be a positive number or null");
    }
  }

  return {
    ...config,
    __nataliaAuthoringKind: "interface" as const,
    implement: <TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>>(
      impl: WorkflowImplementInput<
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
        TSchedules
      >,
    ) => {
      if ((impl as { queues?: unknown }).queues !== undefined) {
        throw new Error(
          "queues must be declared on the workflow interface — pass them to extend(), not implement()",
        );
      }
      if ((impl as { topics?: unknown }).topics !== undefined) {
        throw new Error(
          "topics must be declared on the workflow interface — pass them to extend(), not implement()",
        );
      }
      if ((impl as { schedules?: unknown }).schedules !== undefined) {
        throw new Error(
          "schedules must be declared on the workflow interface — pass them to extend(), not implement()",
        );
      }
      if (impl.externalWorkflows !== undefined) {
        if (typeof impl.externalWorkflows !== "object" || Array.isArray(impl.externalWorkflows)) {
          throw new Error("externalWorkflows must be an object");
        }
        for (const [name, wf] of Object.entries(impl.externalWorkflows)) {
          if (!wf || typeof wf !== "object" || !wf.identity) {
            throw new Error(`External workflow '${name}' must be a top-level workflow with an identity block`);
          }
          if (!(wf as { name?: unknown }).name || typeof (wf as { name: string }).name !== "string") {
            throw new Error(`External workflow '${name}' must have a name`);
          }
        }
      }
      const merged = {
        ...config,
        ...impl,
        steps: impl.steps ?? ({} as StepsFromInterfaces<TSteps>),
        requests: impl.requests ?? ({} as RequestsFromInterfaces<TRequests>),
        queues: config.queues ?? ({} as QueuesFromInterfaces<TQueues>),
        topics: config.topics ?? ({} as TopicsFromInterfaces<TTopics>),
        schedules: config.schedules ?? ({} as SchedulesFromInterfaces<TSchedules>),
        __nataliaAuthoringKind: "definition" as const,
      };
      return defineWorkflow(merged as unknown as Parameters<typeof defineWorkflow>[0]) as unknown as WorkflowDefinition<
        TName,
        TChannels,
        TStreams,
        TEvents,
        TAttributes,
        StepsFromInterfaces<TSteps>,
        RequestsFromInterfaces<TRequests>,
        QueuesFromInterfaces<TQueues>,
        TopicsFromInterfaces<TTopics>,
        TChildren,
        TExternalWorkflows,
        TResultSchema,
        TArgs,
        TMetadata,
        TErrors,
        TPatches,
        TRng,
        TIdentity,
        SchedulesFromInterfaces<TSchedules>
      > & { readonly __nataliaAuthoringKind: "definition" };
    },
  } as WorkflowInterfaceReturn<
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
    TResultSchema,
    TArgs,
    TMetadata,
    TErrors,
    TIdentity,
    TPatches,
    TRng,
    TSchedules
  >;
}
