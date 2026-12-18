import type {
  StepDefinition,
  StepCompensationDefinition,
  MaximalStepCompensationDefinition,
  NonCompensableStepDefinitions,
  RequestDefinition,
  RequestCompensationConfig,
  RequestCompensationDefinition,
  NonCompensableRequestDefinitions,
  QueueDefinition,
  QueueDefinitions,
  TopicDefinition,
  TopicDefinitions,
  ScheduleDefinition,
  ScheduleDefinitions,
  ScheduleIdentityBlock,
  ScheduleTickStartPayload,
  ScheduleTick,
  ResolvedRetentionPolicy,
  RetentionConfig,
  RetryPolicyOptions,
  TimeBoundary,
  AttributeDefinitions,
  ChannelDefinitions,
  StreamDefinitions,
  EventDefinitions,
  TopLevelWorkflowDefinitions,
  TopLevelWorkflowReference,
  WorkflowDefinitions,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  ErrorDefinitions,
  SchemaOutput,
  StepInterface,
  StepCompensationInterface,
  StepExecuteContext,
} from "../types";
import type { StepDefinitionFromInterface } from "../types/definitions/workflow-contract";
import { assertEncodableSchema } from "./zod-schema";

// =============================================================================
// SHARED VALIDATION HELPERS
// =============================================================================

export function validateRetentionValue(retention: unknown, label: string): void {
  if (retention === undefined || retention === null) {
    return;
  }
  if (typeof retention !== "number" || !Number.isFinite(retention) || retention < 0) {
    throw new Error(`${label} must be a non-negative number (seconds) or null`);
  }
}

export function resolveRetentionPolicy(
  config: RetentionConfig | undefined,
): ResolvedRetentionPolicy {
  if (config === undefined || config === null) {
    return {
      workflows: null,
      requests: null,
      queues: null,
      deadLetters: null,
      topics: null,
      schedules: null,
    };
  }
  if (typeof config === "number") {
    validateRetentionValue(config, "Retention");
    return {
      workflows: config,
      requests: config,
      queues: config,
      deadLetters: null,
      topics: config,
      schedules: config,
    };
  }
  validateRetentionValue(config.workflows, "Workflow retention");
  validateRetentionValue(config.requests, "Request retention");
  validateRetentionValue(config.queues, "Queue retention");
  validateRetentionValue(config.deadLetters, "Dead-letter retention");
  validateRetentionValue(config.topics, "Topic retention");
  validateRetentionValue(config.schedules, "Schedule retention");
  return {
    workflows: config.workflows ?? null,
    requests: config.requests ?? null,
    queues: config.queues ?? null,
    deadLetters: config.deadLetters ?? null,
    topics: config.topics ?? null,
    schedules: config.schedules ?? null,
  };
}

export function validateIdentityBlock(identity: unknown): void {
  if (!identity || typeof identity !== "object" || !("schema" in identity)) {
    throw new Error("identity.schema must be a Zod v4 schema");
  }
  assertEncodableSchema(identity.schema, "identity.schema");
  if (
    !("deriveIdempotencyKey" in identity) ||
    typeof identity.deriveIdempotencyKey !== "function"
  ) {
    throw new Error("identity.deriveIdempotencyKey must be a function");
  }
  if (
    "deriveIdentity" in identity &&
    identity.deriveIdentity !== undefined &&
    typeof identity.deriveIdentity !== "function"
  ) {
    throw new Error("identity.deriveIdentity must be a function when provided");
  }
}

export function validateErrorDefinitions(
  errors: unknown,
  label: string,
): asserts errors is Record<string, JsonSchemaConstraint | true> {
  if (typeof errors !== "object" || errors === null || Array.isArray(errors)) {
    throw new Error(`${label} must be an object`);
  }
  for (const [name, definition] of Object.entries(errors)) {
    if (definition !== true) {
      assertEncodableSchema(definition, `${label}.${name}`);
    }
  }
}

export function validateSchemaMap(
  map: unknown,
  label: string,
): void {
  if (typeof map !== "object" || map === null || Array.isArray(map)) {
    throw new Error(`${label} must be an object`);
  }
  for (const [name, schema] of Object.entries(map)) {
    assertEncodableSchema(schema, `${label}.${name}`);
  }
}

// =============================================================================
// DEFINE STEP
// =============================================================================

export function defineStep<
  TName extends string,
  TArgsSchema extends JsonSchemaConstraint,
  TResultSchema extends JsonSchemaConstraint,
  TCompensationResultSchema extends JsonSchemaConstraint,
  TCompChannels extends ChannelDefinitions = Record<string, never>,
  TCompStreams extends StreamDefinitions = Record<string, never>,
  TCompEvents extends EventDefinitions = Record<string, never>,
  TCompAttributes extends AttributeDefinitions = Record<string, never>,
  TCompensationSteps extends NonCompensableStepDefinitions = Record<string, never>,
  TCompensationRequests extends NonCompensableRequestDefinitions = Record<string, never>,
  TCompQueues extends QueueDefinitions = Record<string, never>,
  TCompTopics extends TopicDefinitions = Record<string, never>,
  TCompChildren extends WorkflowDefinitions = Record<string, never>,
  TCompExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TCompSchedules extends ScheduleDefinitions = Record<string, never>,
>(config: {
  name: TName;
  args: TArgsSchema;
  result: TResultSchema;
  compensation: StepCompensationDefinition<
    TArgsSchema,
    TResultSchema,
    TCompChannels,
    TCompStreams,
    TCompEvents,
    TCompAttributes,
    TCompensationSteps,
    TCompensationRequests,
    TCompQueues,
    TCompTopics,
    TCompChildren,
    TCompExternalWorkflows,
    TCompensationResultSchema,
    TCompSchedules
  >;
  execute: (
    ctx: StepExecuteContext<TArgsSchema>,
  ) => Promise<SchemaOutput<TResultSchema>>;
  retryPolicy?: RetryPolicyOptions;
}): StepDefinition<
  TName,
  TArgsSchema,
  TResultSchema,
  StepCompensationDefinition<
    TArgsSchema,
    TResultSchema,
    TCompChannels,
    TCompStreams,
    TCompEvents,
    TCompAttributes,
    TCompensationSteps,
    TCompensationRequests,
    TCompQueues,
    TCompTopics,
    TCompChildren,
    TCompExternalWorkflows,
    TCompensationResultSchema,
    TCompSchedules
  >
>;
export function defineStep<
  TName extends string,
  TArgsSchema extends JsonSchemaConstraint,
  TResultSchema extends JsonSchemaConstraint,
>(config: {
  name: TName;
  args: TArgsSchema;
  result: TResultSchema;
  compensation?: undefined;
  execute: (
    ctx: StepExecuteContext<TArgsSchema>,
  ) => Promise<SchemaOutput<TResultSchema>>;
  retryPolicy?: RetryPolicyOptions;
}): StepDefinition<TName, TArgsSchema, TResultSchema>;
export function defineStep(config: {
  name: string;
  args: JsonSchemaConstraint;
  result: JsonSchemaConstraint;
  compensation?: MaximalStepCompensationDefinition;
  execute: (ctx: StepExecuteContext) => Promise<unknown>;
  retryPolicy?: RetryPolicyOptions;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- widened return for runtime-checked overload
}): StepDefinition<any, any, any, any> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Step name must be a non-empty string");
  }
  if (typeof config.execute !== "function") {
    throw new Error("Step execute must be a function");
  }
  assertEncodableSchema(config.result, `step "${config.name}".result`);
  assertEncodableSchema(config.args, `step "${config.name}".args`);
  if (config.compensation !== undefined) {
    if (
      typeof config.compensation !== "object" ||
      config.compensation === null ||
      Array.isArray(config.compensation)
    ) {
      throw new Error("Step compensation must be an object");
    }
    if (typeof config.compensation.undo !== "function") {
      throw new Error("Step compensation undo must be a function");
    }
    assertEncodableSchema(
      config.compensation.result,
      `step "${config.name}".compensation.result`,
    );
    if (config.compensation.channels !== undefined) {
      validateSchemaMap(
        config.compensation.channels,
        `step "${config.name}".compensation.channels`,
      );
    }
    if (config.compensation.streams !== undefined) {
      validateSchemaMap(
        config.compensation.streams,
        `step "${config.name}".compensation.streams`,
      );
    }
    if (config.compensation.attributes !== undefined) {
      validateSchemaMap(
        config.compensation.attributes,
        `step "${config.name}".compensation.attributes`,
      );
    }
  }

  return {
    name: config.name,
    execute: config.execute,
    args: config.args,
    result: config.result,
    retryPolicy: config.retryPolicy,
    compensation: config.compensation,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches widened overload return
  } as StepDefinition<any, any, any, any>;
}

// =============================================================================
// DEFINE STEP INTERFACE
// =============================================================================

export function defineStepInterface<
  TName extends string,
  TArgsSchema extends JsonSchemaConstraint,
  TResultSchema extends JsonSchemaConstraint,
  TCompensation extends StepCompensationInterface | undefined = undefined,
>(
  config: StepInterface<TName, TArgsSchema, TResultSchema, TCompensation>,
): StepInterface<TName, TArgsSchema, TResultSchema, TCompensation> & {
  readonly __nataliaAuthoringKind: "step-interface";
  implement: (
    impl: TCompensation extends undefined
      ? {
          execute: (
            ctx: StepExecuteContext<TArgsSchema>,
          ) => Promise<SchemaOutput<TResultSchema>>;
          retryPolicy?: RetryPolicyOptions;
        }
      : {
          execute: (
            ctx: StepExecuteContext<TArgsSchema>,
          ) => Promise<SchemaOutput<TResultSchema>>;
          retryPolicy?: RetryPolicyOptions;
          compensation: StepCompensationDefinition<
            TArgsSchema,
            TResultSchema,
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
            TCompensation extends StepCompensationInterface<
              TArgsSchema,
              TResultSchema,
              infer _TCh,
              infer _TSt,
              infer _TE,
              infer _TA,
              infer _TS,
              infer _TR,
              infer _TQ,
              infer _TT,
              infer _TChild,
              infer TCompRes
            >
              ? TCompRes
              : JsonSchemaConstraint,
            ScheduleDefinitions
          >;
        },
  ) => StepDefinitionFromInterface<TName, TArgsSchema, TResultSchema, TCompensation>;
} {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Step name must be a non-empty string");
  }
  if (typeof (config as { execute?: unknown }).execute === "function") {
    throw new Error("Step interface must not include execute — use implement()");
  }
  assertEncodableSchema(config.result, `stepInterface "${config.name}".result`);
  assertEncodableSchema(config.args, `stepInterface "${config.name}".args`);
  if (config.compensation !== undefined) {
    if (
      typeof config.compensation !== "object" ||
      config.compensation === null ||
      Array.isArray(config.compensation)
    ) {
      throw new Error("Step compensation must be an object");
    }
    if (typeof (config.compensation as { undo?: unknown }).undo === "function") {
      throw new Error("Step interface compensation must not include undo — add it in implement()");
    }
    assertEncodableSchema(
      config.compensation.result,
      `stepInterface "${config.name}".compensation.result`,
    );
    if (config.compensation.channels !== undefined) {
      validateSchemaMap(
        config.compensation.channels,
        `stepInterface "${config.name}".compensation.channels`,
      );
    }
    if (config.compensation.streams !== undefined) {
      validateSchemaMap(
        config.compensation.streams,
        `stepInterface "${config.name}".compensation.streams`,
      );
    }
    if (config.compensation.attributes !== undefined) {
      validateSchemaMap(
        config.compensation.attributes,
        `stepInterface "${config.name}".compensation.attributes`,
      );
    }
    if ((config.compensation as { externalWorkflows?: unknown }).externalWorkflows !== undefined) {
      throw new Error(
        "Step interface compensation must not include externalWorkflows — add it in implement()",
      );
    }
  }

  return {
    ...config,
    __nataliaAuthoringKind: "step-interface" as const,
    implement: (impl) => {
      const mergedComp =
        config.compensation === undefined
          ? undefined
          : {
              ...config.compensation,
              ...(impl as { compensation?: object }).compensation,
            };
      return defineStep({
        name: config.name,
        args: config.args,
        result: config.result,
        retryPolicy: (impl as { retryPolicy?: RetryPolicyOptions }).retryPolicy ?? config.retryPolicy,
        execute: (impl as {
          execute: (
            ctx: StepExecuteContext<TArgsSchema>,
          ) => Promise<SchemaOutput<TResultSchema>>;
        }).execute,
        compensation: mergedComp,
      } as unknown as Parameters<typeof defineStep>[0]) as unknown as StepDefinitionFromInterface<
        TName,
        TArgsSchema,
        TResultSchema,
        TCompensation
      >;
    },
  } as StepInterface<TName, TArgsSchema, TResultSchema, TCompensation> & {
    readonly __nataliaAuthoringKind: "step-interface";
    implement: (
      impl: TCompensation extends undefined
        ? {
            execute: (
              ctx: StepExecuteContext<TArgsSchema>,
            ) => Promise<SchemaOutput<TResultSchema>>;
            retryPolicy?: RetryPolicyOptions;
          }
        : {
            execute: (
              ctx: StepExecuteContext<TArgsSchema>,
            ) => Promise<SchemaOutput<TResultSchema>>;
            retryPolicy?: RetryPolicyOptions;
            compensation: StepCompensationDefinition<
              TArgsSchema,
              TResultSchema,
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
              TCompensation extends StepCompensationInterface<
                TArgsSchema,
                TResultSchema,
                infer _TCh,
                infer _TSt,
                infer _TE,
                infer _TA,
                infer _TS,
                infer _TR,
                infer _TQ,
                infer _TT,
                infer _TChild,
                infer TCompRes
              >
                ? TCompRes
                : JsonSchemaConstraint,
              ScheduleDefinitions
            >;
          },
    ) => StepDefinitionFromInterface<TName, TArgsSchema, TResultSchema, TCompensation>;
  };
}

// =============================================================================
// DEFINE REQUEST
// =============================================================================

export function defineRequest<
  TName extends string,
  TPayloadSchema extends JsonSchemaConstraint,
  TResponseSchema extends JsonSchemaConstraint,
  TErrors extends ErrorDefinitions,
  TCompensationResultSchema extends JsonSchemaConstraint,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
>(config: {
  name: TName;
  payload: TPayloadSchema;
  response: TResponseSchema;
  errors: TErrors;
  compensation: RequestCompensationConfig<
    TCompensationResultSchema,
    TCompensationErrors
  >;
}): RequestDefinition<
  TName,
  TPayloadSchema,
  TResponseSchema,
  TErrors,
  RequestCompensationConfig<TCompensationResultSchema, TCompensationErrors>
>;
export function defineRequest<
  TName extends string,
  TPayloadSchema extends JsonSchemaConstraint,
  TResponseSchema extends JsonSchemaConstraint,
  TCompensationResultSchema extends JsonSchemaConstraint,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
>(config: {
  name: TName;
  payload: TPayloadSchema;
  response: TResponseSchema;
  compensation: RequestCompensationConfig<
    TCompensationResultSchema,
    TCompensationErrors
  >;
}): RequestDefinition<
  TName,
  TPayloadSchema,
  TResponseSchema,
  Record<string, never>,
  RequestCompensationConfig<TCompensationResultSchema, TCompensationErrors>
>;
export function defineRequest<
  TName extends string,
  TPayloadSchema extends JsonSchemaConstraint,
  TResponseSchema extends JsonSchemaConstraint,
  TErrors extends ErrorDefinitions,
>(config: {
  name: TName;
  payload: TPayloadSchema;
  response: TResponseSchema;
  errors: TErrors;
}): RequestDefinition<TName, TPayloadSchema, TResponseSchema, TErrors>;
export function defineRequest<
  TName extends string,
  TPayloadSchema extends JsonSchemaConstraint,
  TResponseSchema extends JsonSchemaConstraint,
>(config: {
  name: TName;
  payload: TPayloadSchema;
  response: TResponseSchema;
}): RequestDefinition<
  TName,
  TPayloadSchema,
  TResponseSchema,
  Record<string, never>,
  undefined
>;
export function defineRequest(config: {
  name: string;
  payload: JsonSchemaConstraint;
  response: JsonSchemaConstraint;
  errors?: ErrorDefinitions;
  compensation?: RequestCompensationDefinition<
    JsonSchemaConstraint,
    ErrorDefinitions
  >;
}): RequestDefinition<
  string,
  JsonSchemaConstraint,
  JsonSchemaConstraint,
  ErrorDefinitions,
  RequestCompensationDefinition<JsonSchemaConstraint, ErrorDefinitions> | undefined
> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Request name must be a non-empty string");
  }
  assertEncodableSchema(config.payload, `request "${config.name}".payload`);
  assertEncodableSchema(config.response, `request "${config.name}".response`);
  if (config.errors !== undefined) {
    validateErrorDefinitions(config.errors, `request "${config.name}".errors`);
  }
  if (config.compensation !== undefined) {
    if (
      typeof config.compensation !== "object" ||
      config.compensation === null ||
      Array.isArray(config.compensation)
    ) {
      throw new Error("Request compensation must be an object");
    }
    assertEncodableSchema(
      config.compensation.result,
      `request "${config.name}".compensation.result`,
    );
    if (config.compensation.errors !== undefined) {
      validateErrorDefinitions(
        config.compensation.errors,
        `request "${config.name}".compensation.errors`,
      );
    }
  }

  return {
    name: config.name,
    payload: config.payload,
    response: config.response,
    errors: config.errors,
    ...(config.compensation !== undefined
      ? { compensation: config.compensation }
      : {}),
  };
}

// =============================================================================
// DEFINE QUEUE
// =============================================================================

export function defineQueue<
  TName extends string,
  TMessageSchema extends JsonSchemaConstraint,
  TDefaultTtl extends TimeBoundary | null | undefined = undefined,
>(config: {
  name: TName;
  message: TMessageSchema;
  defaultDelay?: TimeBoundary;
  defaultTtl?: TDefaultTtl;
}): QueueDefinition<TName, TMessageSchema, Record<string, never>, TDefaultTtl>;
export function defineQueue<
  TName extends string,
  TMessageSchema extends JsonSchemaConstraint,
  TErrors extends ErrorDefinitions,
  TDefaultTtl extends TimeBoundary | null | undefined = undefined,
>(config: {
  name: TName;
  message: TMessageSchema;
  errors: TErrors;
  defaultDelay?: TimeBoundary;
  defaultTtl?: TDefaultTtl;
}): QueueDefinition<TName, TMessageSchema, TErrors, TDefaultTtl>;
export function defineQueue<
  TName extends string,
  TMessageSchema extends JsonSchemaConstraint,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TDefaultTtl extends TimeBoundary | null | undefined = undefined,
>(config: {
  name: TName;
  message: TMessageSchema;
  errors?: TErrors;
  defaultDelay?: TimeBoundary;
  defaultTtl?: TDefaultTtl;
}): QueueDefinition<TName, TMessageSchema, TErrors, TDefaultTtl> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Queue name must be a non-empty string");
  }
  assertEncodableSchema(config.message, `queue "${config.name}".message`);
  if (config.errors !== undefined) {
    validateErrorDefinitions(config.errors, `queue "${config.name}".errors`);
  }

  return {
    name: config.name,
    message: config.message,
    ...(config.errors !== undefined ? { errors: config.errors } : {}),
    defaultDelay: config.defaultDelay,
    defaultTtl: config.defaultTtl,
  };
}

// =============================================================================
// DEFINE TOPIC
// =============================================================================

export function defineTopic<
  TName extends string,
  TRecordSchema extends JsonSchemaConstraint,
  TMetadataSchema extends JsonSchemaConstraint | undefined = undefined,
>(config: {
  name: TName;
  record: TRecordSchema;
  metadata?: TMetadataSchema;
}): TopicDefinition<TName, TRecordSchema, TMetadataSchema>;
export function defineTopic(config: {
  name: string;
  record: JsonSchemaConstraint;
  metadata?: JsonSchemaConstraint;
}): TopicDefinition<string, JsonSchemaConstraint, JsonSchemaConstraint | undefined> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Topic name must be a non-empty string");
  }
  assertEncodableSchema(config.record, `topic "${config.name}".record`);
  if (config.metadata !== undefined) {
    assertEncodableSchema(config.metadata, `topic "${config.name}".metadata`);
  }

  return {
    name: config.name,
    record: config.record,
    metadata: config.metadata,
  };
}

// =============================================================================
// DEFINE SCHEDULE
// =============================================================================

export function defineSchedule<
  TName extends string,
  TWorkflow extends TopLevelWorkflowReference,
  TParams extends JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint,
  TIdentitySchema extends JsonObjectSchemaConstraint,
  const TIdentity extends ScheduleIdentityBlock<TIdentitySchema, TParams, TMetadata>,
>(config: {
  name: TName;
  workflow: TWorkflow;
  params: TParams;
  metadata: TMetadata;
  identity: TIdentity & ScheduleIdentityBlock<TIdentitySchema, TParams, TMetadata>;
  expression:
    | string
    | ((input: {
        readonly params: SchemaOutput<TParams>;
        readonly metadata: SchemaOutput<TMetadata>;
      }) => string);
  timezone?:
    | string
    | ((input: {
        readonly params: SchemaOutput<TParams>;
        readonly metadata: SchemaOutput<TMetadata>;
      }) => string);
  start: (input: {
    readonly tick: ScheduleTick;
    readonly params: SchemaOutput<TParams>;
    readonly metadata: SchemaOutput<TMetadata>;
  }) => ScheduleTickStartPayload<TWorkflow>;
}): ScheduleDefinition<TName, TWorkflow, TParams, TMetadata, TIdentity> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Schedule name must be a non-empty string");
  }
  if (!config.workflow || typeof config.workflow !== "object" || !config.workflow.identity) {
    throw new Error("Schedule target workflow must declare an identity block");
  }
  assertEncodableSchema(config.params, `schedule "${config.name}".params`);
  assertEncodableSchema(config.metadata, `schedule "${config.name}".metadata`);
  validateIdentityBlock(config.identity);
  if (typeof config.expression !== "string" && typeof config.expression !== "function") {
    throw new Error("Schedule expression must be a cron string or function");
  }
  if (
    config.timezone !== undefined &&
    typeof config.timezone !== "string" &&
    typeof config.timezone !== "function"
  ) {
    throw new Error("Schedule timezone must be a string or function");
  }
  if (typeof config.start !== "function") {
    throw new Error("Schedule start must be a function");
  }

  return {
    name: config.name,
    workflow: config.workflow,
    params: config.params,
    metadata: config.metadata,
    identity: config.identity,
    expression: config.expression,
    timezone: config.timezone,
    start: config.start,
  };
}
