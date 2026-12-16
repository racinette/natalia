import type { StandardSchemaV1 } from "../types/standard-schema";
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
  RetentionValue,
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
  StepInterface,
  StepCompensationInterface,
  StepExecuteContext,
} from "../types";
import type { StepDefinitionFromInterface } from "../types/definitions/workflow-contract";

// =============================================================================
// SHARED VALIDATION HELPERS
// =============================================================================

export function isStandardSchema(value: unknown): value is JsonSchemaConstraint {
  return (
    !!value &&
    typeof value === "object" &&
    "~standard" in value
  );
}

export function validateRetentionValue(retention: unknown, label: string): void {
  if (retention === undefined || retention === null) {
    return;
  }
  if (typeof retention !== "number" || retention < 0) {
    throw new Error(`${label} must be a non-negative number (seconds) or null`);
  }
}

export function validateIdentityBlock(identity: unknown): void {
  if (
    !identity ||
    typeof identity !== "object" ||
    !("schema" in identity) ||
    !identity.schema ||
    typeof identity.schema !== "object" ||
    !("~standard" in identity.schema)
  ) {
    throw new Error("identity.schema must be a standard schema");
  }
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
    if (definition !== true && !isStandardSchema(definition)) {
      throw new Error(
        `${label.slice(0, -1)} '${name}' must be true or a standard schema`,
      );
    }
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
  ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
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
  ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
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
  if (!config.result || !("~standard" in config.result)) {
    throw new Error("Step result must be a standard schema");
  }
  if (!config.args || !("~standard" in config.args)) {
    throw new Error("Step args must be a standard schema");
  }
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
    if (
      !config.compensation.result ||
      typeof config.compensation.result !== "object" ||
      !("~standard" in config.compensation.result)
    ) {
      throw new Error("Step compensation result must be a standard schema");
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
          ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
          retryPolicy?: RetryPolicyOptions;
        }
      : {
          execute: (
            ctx: StepExecuteContext<TArgsSchema>,
          ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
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
  if (!config.result || !("~standard" in config.result)) {
    throw new Error("Step result must be a standard schema");
  }
  if (!config.args || !("~standard" in config.args)) {
    throw new Error("Step args must be a standard schema");
  }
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
    if (
      !config.compensation.result ||
      typeof config.compensation.result !== "object" ||
      !("~standard" in config.compensation.result)
    ) {
      throw new Error("Step interface compensation result must be a standard schema");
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
          ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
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
            ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
            retryPolicy?: RetryPolicyOptions;
          }
        : {
            execute: (
              ctx: StepExecuteContext<TArgsSchema>,
            ) => Promise<StandardSchemaV1.InferInput<TResultSchema>>;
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
  retention?: RetentionValue;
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
  retention?: RetentionValue;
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
  retention?: RetentionValue;
}): RequestDefinition<TName, TPayloadSchema, TResponseSchema, TErrors>;
export function defineRequest<
  TName extends string,
  TPayloadSchema extends JsonSchemaConstraint,
  TResponseSchema extends JsonSchemaConstraint,
>(config: {
  name: TName;
  payload: TPayloadSchema;
  response: TResponseSchema;
  retention?: RetentionValue;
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
  retention?: RetentionValue;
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
  if (!config.payload || !("~standard" in config.payload)) {
    throw new Error("Request payload must be a standard schema");
  }
  if (!config.response || !("~standard" in config.response)) {
    throw new Error("Request response must be a standard schema");
  }
  validateRetentionValue(config.retention, "Request retention");
  if (config.errors !== undefined) {
    for (const [key, definition] of Object.entries(config.errors)) {
      if (definition !== true && !isStandardSchema(definition)) {
        throw new Error(
          `Request error "${key}" must be \`true\` or a standard schema`,
        );
      }
    }
  }
  if (config.compensation !== undefined) {
    if (
      typeof config.compensation !== "object" ||
      config.compensation === null ||
      Array.isArray(config.compensation)
    ) {
      throw new Error("Request compensation must be an object");
    }
    if (
      !config.compensation.result ||
      !isStandardSchema(config.compensation.result)
    ) {
      throw new Error("Request compensation result must be a standard schema");
    }
    if (config.compensation.errors !== undefined) {
      for (const [key, definition] of Object.entries(config.compensation.errors)) {
        if (definition !== true && !isStandardSchema(definition)) {
          throw new Error(
            `Request compensation error "${key}" must be \`true\` or a standard schema`,
          );
        }
      }
    }
  }

  return {
    name: config.name,
    payload: config.payload,
    response: config.response,
    errors: config.errors,
    retention: config.retention,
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
  retention?: RetentionValue;
  deadLetterRetention?: RetentionValue;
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
  retention?: RetentionValue;
  deadLetterRetention?: RetentionValue;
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
  retention?: RetentionValue;
  deadLetterRetention?: RetentionValue;
}): QueueDefinition<TName, TMessageSchema, TErrors, TDefaultTtl> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Queue name must be a non-empty string");
  }
  if (!isStandardSchema(config.message)) {
    throw new Error("Queue message must be a standard schema");
  }
  validateRetentionValue(config.retention, "Queue retention");
  validateRetentionValue(config.deadLetterRetention, "Queue deadLetterRetention");
  if (config.errors !== undefined) {
    for (const [key, definition] of Object.entries(config.errors)) {
      if (definition !== true && !isStandardSchema(definition)) {
        throw new Error(
          `Queue error "${key}" must be \`true\` or a standard schema`,
        );
      }
    }
  }

  return {
    name: config.name,
    message: config.message,
    ...(config.errors !== undefined ? { errors: config.errors } : {}),
    defaultDelay: config.defaultDelay,
    defaultTtl: config.defaultTtl,
    retention: config.retention,
    deadLetterRetention: config.deadLetterRetention,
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
  retention?: RetentionValue;
}): TopicDefinition<TName, TRecordSchema, TMetadataSchema>;
export function defineTopic(config: {
  name: string;
  record: JsonSchemaConstraint;
  metadata?: JsonSchemaConstraint;
  retention?: RetentionValue;
}): TopicDefinition<string, JsonSchemaConstraint, JsonSchemaConstraint | undefined> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Topic name must be a non-empty string");
  }
  if (!isStandardSchema(config.record)) {
    throw new Error("Topic record must be a standard schema");
  }
  if (config.metadata !== undefined && !isStandardSchema(config.metadata)) {
    throw new Error("Topic metadata must be a standard schema");
  }
  validateRetentionValue(config.retention, "Topic retention");

  return {
    name: config.name,
    record: config.record,
    metadata: config.metadata,
    retention: config.retention,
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
        readonly params: StandardSchemaV1.InferOutput<TParams>;
        readonly metadata: StandardSchemaV1.InferOutput<TMetadata>;
      }) => string);
  timezone?:
    | string
    | ((input: {
        readonly params: StandardSchemaV1.InferOutput<TParams>;
        readonly metadata: StandardSchemaV1.InferOutput<TMetadata>;
      }) => string);
  retention?: RetentionValue;
  start: (input: {
    readonly tick: ScheduleTick;
    readonly params: StandardSchemaV1.InferOutput<TParams>;
    readonly metadata: StandardSchemaV1.InferOutput<TMetadata>;
  }) => ScheduleTickStartPayload<TWorkflow>;
}): ScheduleDefinition<TName, TWorkflow, TParams, TMetadata, TIdentity> {
  if (!config.name || typeof config.name !== "string") {
    throw new Error("Schedule name must be a non-empty string");
  }
  if (!config.workflow || typeof config.workflow !== "object" || !config.workflow.identity) {
    throw new Error("Schedule target workflow must declare an identity block");
  }
  if (!isStandardSchema(config.params)) {
    throw new Error("Schedule params must be a standard schema");
  }
  if (!isStandardSchema(config.metadata)) {
    throw new Error("Schedule metadata must be a standard schema");
  }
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
  validateRetentionValue(config.retention, "Schedule retention");

  return {
    name: config.name,
    workflow: config.workflow,
    params: config.params,
    metadata: config.metadata,
    identity: config.identity,
    expression: config.expression,
    timezone: config.timezone,
    retention: config.retention,
    start: config.start,
  };
}
