import type { StandardSchemaV1 } from "./standard-schema";
import type { AttributeDefinitions, ChannelDefinitions, EventDefinitions, StreamDefinitions } from "./definitions/primitives";
import type { ErrorDefinitions } from "./definitions/errors";
import type { QueueDefinition, QueueDefinitions, TopicDefinitions } from "./definitions/messaging";
import type { JsonObjectSchemaConstraint, JsonSchemaConstraint } from "./json-input";
import type {
  RequestCompensationConfig,
  RequestDefinitions,
} from "./definitions/requests";
import type { ScheduleDefinitions } from "./definitions/schedules";
import type { StepDefinitions } from "./definitions/steps";
import type { AnyWorkflowIdentity, TopLevelWorkflowDefinitions, WorkflowDefinitions } from "./definitions/workflow-headers";

// =============================================================================
// TYPE HELPERS
// =============================================================================

export type InferWorkflowResult<W> = W extends {
  readonly result: infer TResultSchema extends StandardSchemaV1<unknown, unknown>;
}
  ? StandardSchemaV1.InferOutput<TResultSchema>
  : never;

export type InferWorkflowChannels<W> = W extends {
  channels?: infer TChannels;
}
  ? TChannels extends ChannelDefinitions
    ? TChannels
    : Record<string, never>
  : Record<string, never>;

export type InferWorkflowStreams<W> = W extends { streams?: infer TStreams }
  ? TStreams extends StreamDefinitions
    ? TStreams
    : Record<string, never>
  : Record<string, never>;

export type InferWorkflowAttributes<W> = W extends { attributes?: infer TAttributes }
  ? TAttributes extends AttributeDefinitions
    ? TAttributes
    : Record<string, never>
  : Record<string, never>;

export type HasWorkflowAttributes<W> =
  IsEmptyDefinitionMap<InferWorkflowAttributes<W>> extends true ? false : true;

export type InferStepCompensationStreams<S> = S extends {
  compensation?: infer C;
}
  ? C extends { streams?: infer TStreams }
    ? TStreams extends StreamDefinitions
      ? TStreams
      : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

export type InferStepCompensationChannels<S> = S extends {
  compensation?: infer C;
}
  ? C extends { channels?: infer TChannels }
    ? TChannels extends ChannelDefinitions
      ? TChannels
      : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

export type InferStepCompensationEvents<S> = S extends {
  compensation?: infer C;
}
  ? C extends { events?: infer TEvents }
    ? TEvents extends EventDefinitions
      ? TEvents
      : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

export type InferStepCompensationAttributes<S> = S extends {
  compensation?: infer C;
}
  ? C extends { attributes?: infer TAttributes }
    ? TAttributes extends AttributeDefinitions
      ? TAttributes
      : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

export type InferStepCompensationChildren<S> = S extends {
  compensation?: infer C;
}
  ? C extends { childWorkflows?: infer TChildren }
    ? TChildren extends WorkflowDefinitions
      ? TChildren
      : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

type IsEmptyDefinitionMap<T> = [T] extends [Record<string, never>] ? true : false;

export type HasStepCompensationAttributes<S> =
  IsEmptyDefinitionMap<InferStepCompensationAttributes<S>> extends true
    ? false
    : true;

export type HasStepCompensationChannels<S> =
  IsEmptyDefinitionMap<InferStepCompensationChannels<S>> extends true
    ? false
    : true;

export type HasStepCompensationEvents<S> =
  IsEmptyDefinitionMap<InferStepCompensationEvents<S>> extends true ? false : true;

export type HasStepCompensationStreams<S> =
  IsEmptyDefinitionMap<InferStepCompensationStreams<S>> extends true ? false : true;

export type HasStepCompensationChildren<S> =
  IsEmptyDefinitionMap<InferStepCompensationChildren<S>> extends true ? false : true;

export type InferWorkflowEvents<W> = W extends { events?: infer TEvents }
  ? TEvents extends EventDefinitions
    ? TEvents
    : Record<string, never>
  : Record<string, never>;

export type InferWorkflowArgs<W> = W extends { args: infer TArgs }
  ? TArgs extends StandardSchemaV1<unknown, unknown>
    ? StandardSchemaV1.InferOutput<TArgs>
    : never
  : never;

export type InferWorkflowArgsInput<W> = W extends { args: infer TArgSchema }
  ? TArgSchema extends StandardSchemaV1<unknown, unknown>
    ? StandardSchemaV1.InferInput<TArgSchema>
    : never
  : never;

export type InferWorkflowArgsSchema<W> = W extends { args: infer TArgSchema }
  ? TArgSchema extends StandardSchemaV1<unknown, unknown>
    ? TArgSchema
    : never
  : never;

export type InferWorkflowMetadataInput<W> = W extends {
  readonly metadata: infer TMetadataSchema extends StandardSchemaV1<unknown, unknown>;
}
  ? StandardSchemaV1.InferInput<TMetadataSchema>
  : never;

export type InferWorkflowMetadata<W> = W extends {
  readonly metadata: infer TMetadataSchema extends StandardSchemaV1<unknown, unknown>;
}
  ? StandardSchemaV1.InferOutput<TMetadataSchema>
  : never;

export type InferWorkflowErrors<W> = W extends { errors?: infer TErrors }
  ? TErrors extends ErrorDefinitions
    ? TErrors
    : Record<string, never>
  : Record<string, never>;

export type InferWorkflowSteps<W> = W extends { steps?: infer TSteps }
  ? TSteps extends StepDefinitions
    ? TSteps
    : never
  : never;

export type InferWorkflowRequests<W> = W extends { requests?: infer TRequests }
  ? TRequests extends RequestDefinitions
    ? TRequests
    : never
  : never;

export type InferWorkflowQueues<W> = W extends { queues?: infer TQueues }
  ? TQueues extends QueueDefinitions
    ? TQueues
    : never
  : never;

export type InferWorkflowTopics<W> = W extends { topics?: infer TTopics }
  ? TTopics extends TopicDefinitions
    ? TTopics
    : never
  : never;

export type InferWorkflowSchedules<W> = W extends { schedules?: infer TSchedules }
  ? TSchedules extends ScheduleDefinitions
    ? TSchedules
    : never
  : never;

export type InferWorkflowChildren<W> = W extends { childWorkflows?: infer TChildren }
  ? TChildren extends WorkflowDefinitions
    ? TChildren
    : never
  : never;

export type InferWorkflowExternal<W> = W extends {
  externalWorkflows?: infer TExternalWorkflows;
}
  ? TExternalWorkflows extends TopLevelWorkflowDefinitions
    ? TExternalWorkflows
    : never
  : never;

/**
 * Extract the `identity` block declared on a workflow or schedule, or
 * `undefined` for child-only workflows.
 */
export type InferWorkflowIdentity<W> = W extends { readonly identity: infer I }
  ? I
  : undefined;

/**
 * True when a workflow declares an `identity` block (top-level startable);
 * false when omitted (child-only).
 */
export type HasWorkflowIdentity<W> = [InferWorkflowIdentity<W>] extends [undefined]
  ? false
  : InferWorkflowIdentity<W> extends AnyWorkflowIdentity
    ? true
    : false;

export type InferWorkflowIdentitySchema<W> = InferWorkflowIdentity<W> extends {
  readonly schema: infer S;
}
  ? S extends JsonObjectSchemaConstraint
    ? S
    : never
  : never;

export type InferWorkflowIdentityInput<W> = StandardSchemaV1.InferInput<
  InferWorkflowIdentitySchema<W>
>;

export type InferWorkflowIdentityOutput<W> = StandardSchemaV1.InferOutput<
  InferWorkflowIdentitySchema<W>
>;

export type HasDeriveIdentity<W> = "deriveIdentity" extends keyof InferWorkflowIdentity<W>
  ? InferWorkflowIdentity<W> extends {
      readonly deriveIdentity: (...args: any[]) => any;
    }
    ? true
    : false
  : false;

export type HasDefaultTtl<Q> = Q extends QueueDefinition<
  string,
  JsonSchemaConstraint,
  ErrorDefinitions,
  infer TDefaultTtl
>
  ? [TDefaultTtl] extends [undefined]
    ? false
    : true
  : false;

export type InferQueueErrors<Q> = Q extends { readonly errors?: infer E }
  ? [E] extends [undefined]
    ? Record<string, never>
    : E extends ErrorDefinitions
      ? E
      : Record<string, never>
  : Record<string, never>;

export type HasQueueErrors<Q> = InferQueueErrors<Q> extends Record<string, never>
  ? false
  : true;

export type InferRequestErrors<R> = R extends { readonly errors?: infer E }
  ? [E] extends [undefined]
    ? Record<string, never>
    : E extends ErrorDefinitions
      ? E
      : Record<string, never>
  : Record<string, never>;

export type HasRequestErrors<R> = InferRequestErrors<R> extends Record<string, never>
  ? false
  : true;

export type InferRequestCompensationErrors<R> = R extends {
  readonly compensation?: infer C;
}
  ? C extends { readonly errors?: infer E }
    ? [E] extends [undefined]
      ? Record<string, never>
      : E extends ErrorDefinitions
        ? E
        : Record<string, never>
    : Record<string, never>
  : Record<string, never>;

export type HasRequestCompensationErrors<R> =
  InferRequestCompensationErrors<R> extends Record<string, never> ? false : true;

export type InferRequestCompensationDef<R> = R extends {
  readonly compensation?: infer C;
}
  ? [C] extends [undefined]
    ? undefined
    : C extends RequestCompensationConfig<any, any>
      ? C
      : undefined
  : undefined;

// =============================================================================
// SCHEDULE HELPERS
// =============================================================================

export type InferScheduleParamsSchema<S> = S extends {
  readonly params: infer P extends StandardSchemaV1<unknown, unknown>;
}
  ? P
  : never;

export type InferScheduleParams<S> = StandardSchemaV1.InferOutput<
  InferScheduleParamsSchema<S>
>;

export type InferScheduleParamsInput<S> = StandardSchemaV1.InferInput<
  InferScheduleParamsSchema<S>
>;

export type InferScheduleMetadata<S> = S extends {
  readonly metadata: infer M extends StandardSchemaV1<unknown, unknown>;
}
  ? StandardSchemaV1.InferOutput<M>
  : never;

export type InferScheduleMetadataInput<S> = S extends {
  readonly metadata: infer M extends StandardSchemaV1<unknown, unknown>;
}
  ? StandardSchemaV1.InferInput<M>
  : never;

export type InferScheduleIdentity<S> = S extends { readonly identity: infer I }
  ? I
  : never;

export type InferScheduleIdentitySchema<S> = InferScheduleIdentity<S> extends {
  readonly schema: infer Sch extends JsonObjectSchemaConstraint;
}
  ? Sch
  : never;

export type InferScheduleIdentityInput<S> = StandardSchemaV1.InferInput<
  InferScheduleIdentitySchema<S>
>;

export type InferScheduleIdentityOutput<S> = StandardSchemaV1.InferOutput<
  InferScheduleIdentitySchema<S>
>;

export type HasScheduleDeriveIdentity<S> = "deriveIdentity" extends keyof InferScheduleIdentity<S>
  ? InferScheduleIdentity<S> extends {
      readonly deriveIdentity: (...args: any[]) => any;
    }
    ? true
    : false
  : false;
