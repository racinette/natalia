import type { ErrorDefinitions } from "./definitions/errors";
import type {
  JsonSchemaConstraint,
  SchemaInput,
  SchemaOutput,
  ZodSchema,
} from "./json-input";
import type { AnyWorkflowHeader } from "./definitions/workflow-headers";
import type {
  AnyScheduleDefinition,
  ScheduleDefinition,
  ScheduleDefinitions,
} from "./definitions/schedules";
import type {
  QueueDefinition,
  QueueDefinitions,
  TopicDefinition,
  TopicDefinitions,
} from "./definitions/messaging";
import type {
  InferQueueErrors,
  InferRequestCompensationDef,
  InferRequestCompensationErrors,
  InferRequestErrors,
  InferWorkflowQueues,
  InferWorkflowRequests,
  InferWorkflowSchedules,
  InferWorkflowSteps,
  InferWorkflowTopics,
} from "./helpers";
import type { StepDefinition } from "./definitions/steps";
import type {
  RequestDefinition,
  RequestDefinitions,
} from "./definitions/requests";
import type {
  ClientMode,
  CompensationBlockNamespaceExternal,
  QueueNamespaceExternal,
  RequestCompensationNamespaceExternal,
  RequestNamespaceExternal,
  ScheduleClientAccessor,
  TopicNamespaceExternal,
} from "./external-handles";

// =============================================================================
// CLIENT NAMESPACE EXTRACTION HELPERS
// =============================================================================

export type IsAny<T> = 0 extends (1 & T) ? true : false;

export type StepArgsForCompensationNamespace<TStep> =
  TStep extends StepDefinition<string, infer TArgsSchema, any, any>
    ? SchemaOutput<TArgsSchema>
    : unknown;

export type StepArgsInputForCompensationNamespace<TStep> =
  TStep extends StepDefinition<string, infer TArgsSchema, any, any>
    ? SchemaInput<TArgsSchema>
    : unknown;

export type StepCompensationResultForNamespace<TStep> = TStep extends {
  readonly compensation: { readonly result: infer TResultSchema };
}
  ? TResultSchema extends ZodSchema<unknown, unknown>
    ? SchemaOutput<TResultSchema>
    : void
  : unknown;

export type StepCompensationResultInputForNamespace<TStep> = TStep extends {
  readonly compensation: { readonly result: infer TResultSchema };
}
  ? TResultSchema extends ZodSchema<unknown, unknown>
    ? SchemaInput<TResultSchema>
    : void
  : unknown;

export type RequestPayloadForCompensationNamespace<TRequest> =
  TRequest extends RequestDefinition<string, infer TPayloadSchema, any, any, any>
    ? SchemaOutput<TPayloadSchema>
    : unknown;

export type RequestPayloadInputForCompensationNamespace<TRequest> =
  TRequest extends RequestDefinition<string, infer TPayloadSchema, any, any, any>
    ? SchemaInput<TPayloadSchema>
    : unknown;

export type RequestCompensationResultForNamespace<TRequest> = TRequest extends {
  readonly compensation: { readonly result: infer TResultSchema };
}
  ? TResultSchema extends ZodSchema<unknown, unknown>
    ? SchemaOutput<TResultSchema>
    : void
  : unknown;

export type RequestCompensationResultInputForNamespace<TRequest> = TRequest extends {
  readonly compensation: { readonly result: infer TResultSchema };
}
  ? TResultSchema extends ZodSchema<unknown, unknown>
    ? SchemaInput<TResultSchema>
    : void
  : unknown;

type WorkflowClientLooseRequests<TMode extends ClientMode> = Record<
  string,
  RequestNamespaceExternal<
    string,
    unknown,
    unknown,
    Record<string, never>,
    undefined,
    Record<string, never>,
    TMode
  >
>;

type WorkflowClientLooseQueues<TMode extends ClientMode> = Record<
  string,
  QueueNamespaceExternal<string, unknown, Record<string, never>, TMode>
>;

type WorkflowClientLooseTopics<TMode extends ClientMode> = Record<
  string,
  TopicNamespaceExternal<string, unknown, unknown, TMode>
>;

type WorkflowClientLooseSchedules = Record<
  string,
  ScheduleClientAccessor<AnyScheduleDefinition>
>;

type StepDefinitionUnionFromWorkflow<W> =
  InferWorkflowSteps<W> extends infer TSteps
    ? [TSteps] extends [never]
      ? never
      : IsAny<TSteps> extends true
        ? StepDefinition<string, any, any, any>
        : TSteps extends Record<string, unknown>
          ? TSteps[keyof TSteps & string]
          : never
    : never;

type StepDefinitionUnionFromWorkflows<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = {
  [K in keyof TWfs & string]: StepDefinitionUnionFromWorkflow<TWfs[K]>;
}[keyof TWfs & string];

type StepCompensationRequestsFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly requests?: infer R };
}
  ? R extends RequestDefinitions
    ? R[keyof R & string]
    : never
  : never;

type StepCompensationQueuesFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly queues?: infer Q };
}
  ? Q extends QueueDefinitions
    ? Q[keyof Q & string]
    : never
  : never;

type StepCompensationTopicsFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly topics?: infer T };
}
  ? T extends TopicDefinitions
    ? T[keyof T & string]
    : never
  : never;

type StepCompensationSchedulesFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly schedules?: infer S };
}
  ? S extends ScheduleDefinitions
    ? S[keyof S & string]
    : never
  : never;

type RequestPayloadForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, infer TPayloadSchema, any, any, any>
    ? SchemaOutput<TPayloadSchema>
    : unknown;

type RequestPayloadInputForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, infer TPayloadSchema, any, any, any>
    ? SchemaInput<TPayloadSchema>
    : unknown;

type RequestResponseForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, any, infer TResponseSchema, any, any>
    ? SchemaOutput<TResponseSchema>
    : unknown;

type RequestResponseInputForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, any, infer TResponseSchema, any, any>
    ? SchemaInput<TResponseSchema>
    : unknown;

type RequestErrorsForNamespace<TRequest> = InferRequestErrors<TRequest>;

type RequestCompensationDefForNamespace<TRequest> =
  InferRequestCompensationDef<TRequest>;

type RequestCompensationErrorsForNamespace<TRequest> =
  InferRequestCompensationErrors<TRequest>;

type RequestDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowRequests<W> extends infer TRequests
      ? [TRequests] extends [never]
        ? never
        : IsAny<TRequests> extends true
          ? RequestDefinition<string, any, any, any, any>
          : TRequests extends RequestDefinitions
            ? TRequests[keyof TRequests & string]
            : never
      : never)
  | StepCompensationRequestsFromStep<StepDefinitionUnionFromWorkflow<W>>;

type RequestDefinitionUnionFromWorkflows<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = {
  [K in keyof TWfs & string]: RequestDefinitionUnionFromWorkflow<TWfs[K]>;
}[keyof TWfs & string];

type WorkflowClientRequestNamespacesFromUnion<
  TRequestUnion,
  TMode extends ClientMode,
> = {
  [TRequest in TRequestUnion as TRequest extends RequestDefinition<
    infer TName,
    any,
    any,
    any,
    any
  >
    ? TName
    : never]: TRequest extends RequestDefinition<infer TName, any, any, any, any>
    ? RequestNamespaceExternal<
        TName,
        RequestPayloadForNamespace<TRequest>,
        RequestResponseForNamespace<TRequest>,
        RequestErrorsForNamespace<TRequest>,
        RequestCompensationDefForNamespace<TRequest>,
        RequestCompensationErrorsForNamespace<TRequest>,
        TMode,
        RequestPayloadInputForNamespace<TRequest>,
        RequestResponseInputForNamespace<TRequest>
      >
    : never;
};

export type WorkflowClientRequestNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseRequests<TMode>
  : RequestDefinitionUnionFromWorkflows<TWfs> extends infer TRequestUnion
    ? [TRequestUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientRequestNamespacesFromUnion<TRequestUnion, TMode>
    : Record<string, never>;

type QueueMessageForNamespace<TQueue> =
  TQueue extends QueueDefinition<string, infer TMessageSchema, any, any>
    ? SchemaOutput<TMessageSchema>
    : unknown;

type QueueMessageInputForNamespace<TQueue> =
  TQueue extends QueueDefinition<string, infer TMessageSchema, any, any>
    ? SchemaInput<TMessageSchema>
    : unknown;

type QueueErrorsForNamespace<TQueue> = InferQueueErrors<TQueue>;

type QueueDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowQueues<W> extends infer TQueues
      ? [TQueues] extends [never]
        ? never
        : IsAny<TQueues> extends true
          ? QueueDefinition<
              string,
              JsonSchemaConstraint,
              ErrorDefinitions,
              undefined
            >
          : TQueues extends QueueDefinitions
            ? TQueues[keyof TQueues & string]
            : never
      : never)
  | StepCompensationQueuesFromStep<StepDefinitionUnionFromWorkflow<W>>;

type QueueDefinitionUnionFromWorkflows<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = {
  [K in keyof TWfs & string]: QueueDefinitionUnionFromWorkflow<TWfs[K]>;
}[keyof TWfs & string];

type WorkflowClientQueueNamespacesFromUnion<
  TQueueUnion,
  TMode extends ClientMode,
> = {
  [TQueue in TQueueUnion as TQueue extends QueueDefinition<
    infer TName,
    any,
    any,
    any
  >
    ? TName
    : never]: TQueue extends QueueDefinition<infer TName, any, any, any>
    ? QueueNamespaceExternal<
        TName,
        QueueMessageForNamespace<TQueue>,
        QueueErrorsForNamespace<TQueue>,
        TMode,
        QueueMessageInputForNamespace<TQueue>
      >
    : never;
};

export type WorkflowClientQueueNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseQueues<TMode>
  : QueueDefinitionUnionFromWorkflows<TWfs> extends infer TQueueUnion
    ? [TQueueUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientQueueNamespacesFromUnion<TQueueUnion, TMode>
    : Record<string, never>;

type TopicRecordForNamespace<TTopic> =
  TTopic extends TopicDefinition<string, infer TRecordSchema, any>
    ? SchemaOutput<TRecordSchema>
    : unknown;

type TopicRecordInputForNamespace<TTopic> =
  TTopic extends TopicDefinition<string, infer TRecordSchema, any>
    ? SchemaInput<TRecordSchema>
    : unknown;

type TopicMetadataForNamespace<TTopic> =
  TTopic extends TopicDefinition<string, any, infer TMetaSchema>
    ? [TMetaSchema] extends [undefined]
      ? undefined
      : TMetaSchema extends ZodSchema<unknown, unknown>
        ? SchemaOutput<TMetaSchema>
        : undefined
    : undefined;

type TopicMetadataInputForNamespace<TTopic> =
  TTopic extends TopicDefinition<string, any, infer TMetaSchema>
    ? [TMetaSchema] extends [undefined]
      ? undefined
      : TMetaSchema extends ZodSchema<unknown, unknown>
        ? SchemaInput<TMetaSchema>
        : undefined
    : undefined;

type TopicDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowTopics<W> extends infer TTopics
      ? [TTopics] extends [never]
        ? never
        : IsAny<TTopics> extends true
          ? TopicDefinition<string, JsonSchemaConstraint, undefined>
          : TTopics extends TopicDefinitions
            ? TTopics[keyof TTopics & string]
            : never
      : never)
  | StepCompensationTopicsFromStep<StepDefinitionUnionFromWorkflow<W>>;

type TopicDefinitionUnionFromExtra<TTopics extends TopicDefinitions> =
  [keyof TTopics & string] extends [never]
    ? never
    : TTopics[keyof TTopics & string];

type TopicDefinitionUnionFromClient<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TTopics extends TopicDefinitions,
> =
  | {
      [K in keyof TWfs & string]: TopicDefinitionUnionFromWorkflow<TWfs[K]>;
    }[keyof TWfs & string]
  | TopicDefinitionUnionFromExtra<TTopics>;

type WorkflowClientTopicNamespacesFromUnion<
  TTopicUnion,
  TMode extends ClientMode,
> = {
  [TTopic in TTopicUnion as TTopic extends TopicDefinition<
    infer TName,
    any,
    any
  >
    ? TName
    : never]: TTopic extends TopicDefinition<infer TName, any, any>
    ? TopicNamespaceExternal<
        TName,
        TopicRecordForNamespace<TTopic>,
        TopicMetadataForNamespace<TTopic>,
        TMode,
        TopicRecordInputForNamespace<TTopic>,
        TopicMetadataInputForNamespace<TTopic>
      >
    : never;
};

export type WorkflowClientTopicNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseTopics<TMode>
  : TopicDefinitionUnionFromClient<TWfs, TTopics> extends infer TTopicUnion
    ? [TTopicUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientTopicNamespacesFromUnion<TTopicUnion, TMode>
    : Record<string, never>;

type ScheduleDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowSchedules<W> extends infer TSchedules
      ? [TSchedules] extends [never]
        ? never
        : IsAny<TSchedules> extends true
          ? AnyScheduleDefinition
          : TSchedules extends ScheduleDefinitions
            ? TSchedules[keyof TSchedules & string]
            : never
      : never)
  | StepCompensationSchedulesFromStep<StepDefinitionUnionFromWorkflow<W>>;

type ScheduleDefinitionUnionFromExtra<TSchedules extends ScheduleDefinitions> =
  [keyof TSchedules & string] extends [never]
    ? never
    : TSchedules[keyof TSchedules & string];

type ScheduleDefinitionUnionFromClient<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TSchedules extends ScheduleDefinitions,
> =
  | {
      [K in keyof TWfs & string]: ScheduleDefinitionUnionFromWorkflow<TWfs[K]>;
    }[keyof TWfs & string]
  | ScheduleDefinitionUnionFromExtra<TSchedules>;

type WorkflowClientScheduleNamespacesFromUnion<TScheduleUnion> = {
  [TSched in TScheduleUnion as TSched extends ScheduleDefinition<
    infer TName,
    any,
    any,
    any,
    any
  >
    ? TName
    : never]: TSched extends AnyScheduleDefinition
    ? ScheduleClientAccessor<TSched>
    : never;
};

export type WorkflowClientScheduleNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseSchedules
  : ScheduleDefinitionUnionFromClient<TWfs, TSchedules> extends infer TScheduleUnion
    ? [TScheduleUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientScheduleNamespacesFromUnion<TScheduleUnion>
    : Record<string, never>;

type WorkflowClientLooseCompensationSteps<TMode extends ClientMode> = Record<
  string,
  CompensationBlockNamespaceExternal<unknown, unknown, unknown, TMode>
>;

type WorkflowClientLooseCompensationRequests = Record<
  string,
  RequestCompensationNamespaceExternal
>;

type WorkflowClientCompensationStepNamespacesFromUnion<
  TStepUnion,
  TMode extends ClientMode,
> = {
  [TStep in TStepUnion as TStep extends StepDefinition<
    infer TName,
    any,
    any,
    any
  >
    ? TStep extends { compensation: unknown }
      ? TName
      : never
    : never]: TStep extends StepDefinition<any, any, any, any>
    ? CompensationBlockNamespaceExternal<
        TStep,
        StepArgsForCompensationNamespace<TStep>,
        StepCompensationResultForNamespace<TStep>,
        TMode,
        StepArgsInputForCompensationNamespace<TStep>,
        StepCompensationResultInputForNamespace<TStep>
      >
    : never;
};

type WorkflowClientCompensationRequestNamespacesFromUnion<TRequestUnion> = {
  [TRequest in TRequestUnion as TRequest extends RequestDefinition<
    infer TName,
    any,
    any,
    any,
    any
  >
    ? InferRequestCompensationDef<TRequest> extends undefined
      ? never
      : TName
    : never]: TRequest extends RequestDefinition<any, any, any, any, any>
    ? RequestCompensationNamespaceExternal<
        RequestPayloadForCompensationNamespace<TRequest>,
        RequestCompensationResultForNamespace<TRequest>,
        InferRequestCompensationErrors<TRequest>,
        RequestPayloadInputForCompensationNamespace<TRequest>,
        RequestCompensationResultInputForNamespace<TRequest>
      >
    : never;
};

type WorkflowClientCompensationStepNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseCompensationSteps<TMode>
  : StepDefinitionUnionFromWorkflows<TWfs> extends infer TStepUnion
    ? [TStepUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientCompensationStepNamespacesFromUnion<TStepUnion, TMode>
    : Record<string, never>;

type WorkflowClientCompensationRequestNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseCompensationRequests
  : RequestDefinitionUnionFromWorkflows<TWfs> extends infer TRequestUnion
    ? [TRequestUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientCompensationRequestNamespacesFromUnion<TRequestUnion>
    : Record<string, never>;

export type WorkflowClientCompensationsTree<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = {
  readonly requests: WorkflowClientCompensationRequestNamespaces<TWfs>;
  readonly steps: WorkflowClientCompensationStepNamespaces<TWfs, TMode>;
};
