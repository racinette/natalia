import type {
  AnyScheduleDefinition,
  BoundOperatorSession,
  CompensationBlockNamespaceExternal,
  DeadLetterHandleExternal,
  DeadLetterNamespaceExternal,
  InferSessionRaw,
  QueueNamespaceExternal,
  RequestCompensationNamespaceExternal,
  RequestNamespaceExternal,
  ScheduleClientAccessor,
  ScheduleDefinitions,
  StorageDriver,
  TopicConsumerHandleExternal,
  TopicConsumersNamespaceExternal,
  TopicDefinitions,
  TopicNamespaceExternal,
  TopLevelWorkflowHeader,
  WorkflowClient,
  WorkflowClientAccessor,
  WorkflowClientOptions,
} from "./types";

interface CompensableItemLike {
  readonly name?: string;
  readonly compensation?: {
    readonly requests?: Record<string, { readonly name?: string; readonly compensation?: unknown }>;
    readonly queues?: Record<string, { readonly name?: string }>;
    readonly topics?: Record<string, { readonly name?: string }>;
    readonly schedules?: Record<string, { readonly name?: string }>;
  };
}

interface WorkflowLike {
  readonly requests?: Record<string, { readonly name?: string; readonly compensation?: unknown }>;
  readonly steps?: Record<string, CompensableItemLike>;
  readonly queues?: Record<string, { readonly name?: string }>;
  readonly topics?: Record<string, { readonly name?: string }>;
  readonly schedules?: Record<string, { readonly name?: string }>;
}

/**
 * Generic client surface shared by concrete clients and the executable engine.
 */
export abstract class AbstractWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> implements WorkflowClient<TWfs, TDriver, TSchedules, TTopics>
{
  public readonly driver: TDriver;

  public readonly workflows: {
    [K in keyof TWfs]: WorkflowClientAccessor<TWfs[K]>;
  };
  public readonly requests: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["requests"];
  public readonly queues: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["queues"];
  public readonly topics: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["topics"];
  public readonly schedules: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["schedules"];
  public readonly compensations: WorkflowClient<
    TWfs,
    TDriver,
    TSchedules,
    TTopics
  >["compensations"];

  constructor(
    workflows: TWfs,
    driver: TDriver,
    options?: WorkflowClientOptions<TSchedules, TTopics>,
  ) {
    this.driver = driver;
    const workflowAccessors: Record<
      string,
      WorkflowClientAccessor<TopLevelWorkflowHeader>
    > = {};
    const requestAccessors: Record<string, RequestNamespaceExternal> = {};
    const queueAccessors: Record<string, QueueNamespaceExternal> = {};
    const topicAccessors: Record<string, TopicNamespaceExternal> = {};
    const scheduleAccessors: Record<
      string,
      ScheduleClientAccessor<AnyScheduleDefinition>
    > = {};
    const compensationStepAccessors: Record<
      string,
      CompensationBlockNamespaceExternal<unknown>
    > = {};
    const compensationRequestAccessors: Record<
      string,
      RequestCompensationNamespaceExternal
    > = {};

    const registerRequest = (request: {
      readonly name?: string;
      readonly compensation?: unknown;
    }) => {
      if (request.name && !requestAccessors[request.name]) {
        requestAccessors[request.name] = this.createRequestAccessor();
      }
      if (
        request.name &&
        request.compensation !== undefined &&
        !compensationRequestAccessors[request.name]
      ) {
        compensationRequestAccessors[request.name] =
          this.createRequestCompensationNamespace();
      }
    };

    const registerQueue = (queue: { readonly name?: string }) => {
      if (queue.name && !queueAccessors[queue.name]) {
        queueAccessors[queue.name] = this.createQueueAccessor();
      }
    };

    const registerTopic = (topic: { readonly name?: string }) => {
      if (topic.name && !topicAccessors[topic.name]) {
        topicAccessors[topic.name] = this.createTopicAccessor();
      }
    };

    const registerSchedule = (schedule: { readonly name?: string }) => {
      if (schedule.name && !scheduleAccessors[schedule.name]) {
        scheduleAccessors[schedule.name] = this.createScheduleAccessor();
      }
    };

    for (const [name, wfValue] of Object.entries(workflows)) {
      workflowAccessors[name] = {
        start: async (_args: unknown, _options: unknown) => {
          this.assertClientAvailable();
          throw new Error("Not implemented");
        },
        execute: async (_args: unknown, _options: unknown) => {
          this.assertClientAvailable();
          throw new Error("Not implemented");
        },
        get: (_identity: unknown) => {
          this.assertClientAvailable();
          throw new Error("Not implemented");
        },
        find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
          this.assertClientAvailable();
          throw new Error("Not implemented");
        }) as WorkflowClientAccessor<TopLevelWorkflowHeader>["find"],
        count: async (_queryOrOpts?: unknown) => {
          this.assertClientAvailable();
          throw new Error("Not implemented");
        },
      } as WorkflowClientAccessor<TopLevelWorkflowHeader>;

      const wf = wfValue as unknown as WorkflowLike;

      if (wf.requests) {
        for (const request of Object.values(wf.requests)) {
          registerRequest(request);
        }
      }

      if (wf.steps) {
        for (const step of Object.values(wf.steps)) {
          if (
            step.name &&
            step.compensation !== undefined &&
            !compensationStepAccessors[step.name]
          ) {
            compensationStepAccessors[step.name] =
              this.createCompensationBlockNamespace();
          }
          if (step.compensation?.requests) {
            for (const req of Object.values(step.compensation.requests)) {
              registerRequest(req);
            }
          }
          if (step.compensation?.queues) {
            for (const q of Object.values(step.compensation.queues)) {
              registerQueue(q);
            }
          }
          if (step.compensation?.topics) {
            for (const t of Object.values(step.compensation.topics)) {
              registerTopic(t);
            }
          }
          if (step.compensation?.schedules) {
            for (const s of Object.values(step.compensation.schedules)) {
              registerSchedule(s);
            }
          }
        }
      }

      if (wf.queues) {
        for (const queue of Object.values(wf.queues)) {
          registerQueue(queue);
        }
      }

      if (wf.topics) {
        for (const topic of Object.values(wf.topics)) {
          registerTopic(topic);
        }
      }

      if (wf.schedules) {
        for (const schedule of Object.values(wf.schedules)) {
          registerSchedule(schedule);
        }
      }
    }

    if (options?.topics) {
      for (const topic of Object.values(options.topics)) {
        registerTopic(topic);
      }
    }

    if (options?.schedules) {
      for (const schedule of Object.values(options.schedules)) {
        registerSchedule(schedule);
      }
    }

    this.workflows = workflowAccessors as unknown as {
      [K in keyof TWfs]: WorkflowClientAccessor<TWfs[K]>;
    };
    this.requests = requestAccessors as WorkflowClient<
      TWfs,
      TDriver,
      TSchedules,
      TTopics
    >["requests"];
    this.queues = queueAccessors as WorkflowClient<
      TWfs,
      TDriver,
      TSchedules,
      TTopics
    >["queues"];
    this.topics = topicAccessors as WorkflowClient<
      TWfs,
      TDriver,
      TSchedules,
      TTopics
    >["topics"];
    this.schedules = scheduleAccessors as WorkflowClient<
      TWfs,
      TDriver,
      TSchedules,
      TTopics
    >["schedules"];
    this.compensations = {
      steps: compensationStepAccessors,
      requests: compensationRequestAccessors,
    } as WorkflowClient<TWfs, TDriver, TSchedules, TTopics>["compensations"];
  }

  session<R>(
    _fn: (
      session: BoundOperatorSession<
        InferSessionRaw<TDriver>,
        "engine",
        TWfs,
        TSchedules,
        TTopics
      >,
    ) => Promise<R>,
  ): Promise<R> {
    this.assertClientAvailable();
    throw new Error("Not implemented");
  }

  adoptSession(
    _raw: InferSessionRaw<TDriver>,
  ): BoundOperatorSession<
    InferSessionRaw<TDriver>,
    "adopted",
    TWfs,
    TSchedules,
    TTopics
  > {
    this.assertClientAvailable();
    throw new Error("Not implemented");
  }

  protected abstract assertClientAvailable(): void;

  protected createRequestAccessor(): RequestNamespaceExternal {
    return {
      get: (_id: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as RequestNamespaceExternal["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      registerHandler: () => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    };
  }

  protected createRequestCompensationNamespace(): RequestCompensationNamespaceExternal {
    return {
      get: (_id: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as RequestCompensationNamespaceExternal["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    };
  }

  protected createCompensationBlockNamespace(): CompensationBlockNamespaceExternal<unknown> {
    return {
      get: (_id: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as CompensationBlockNamespaceExternal<unknown>["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    };
  }

  protected createQueueAccessor(): QueueNamespaceExternal {
    return {
      registerHandler: () => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      deadLetters: this.createDeadLetterNamespace(),
    };
  }

  protected createTopicAccessor(): TopicNamespaceExternal {
    return {
      registerConsumer: () => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      registerBatchConsumer: () => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      consumers: this.createTopicConsumersNamespace(),
    };
  }

  protected createTopicConsumersNamespace(): TopicConsumersNamespaceExternal {
    return {
      get: (_name: string): TopicConsumerHandleExternal => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as TopicConsumersNamespaceExternal["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    };
  }

  protected createScheduleAccessor(): ScheduleClientAccessor<AnyScheduleDefinition> {
    return {
      create: async (_params: unknown, _options: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      get: (_identity: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as ScheduleClientAccessor<AnyScheduleDefinition>["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    } as ScheduleClientAccessor<AnyScheduleDefinition>;
  }

  protected createDeadLetterNamespace(): DeadLetterNamespaceExternal {
    return {
      get: (_id: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as DeadLetterNamespaceExternal["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    };
  }

  protected createOperatorAttemptsNamespace(): DeadLetterHandleExternal["attempts"] {
    return {
      get: (_id: number) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      find: ((_queryOrOpts?: unknown, _opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      }) as DeadLetterHandleExternal["attempts"]["find"],
      count: async (_queryOrOpts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
    };
  }

  protected createDeadLetterHandle(): DeadLetterHandleExternal {
    return {
      id: "" as DeadLetterHandleExternal["id"],
      fetchRow: async (_opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      retry: async (_opts?: unknown) => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      purge: async () => {
        this.assertClientAvailable();
        throw new Error("Not implemented");
      },
      attempts: this.createOperatorAttemptsNamespace(),
    } as DeadLetterHandleExternal;
  }
}

class StaticWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> extends AbstractWorkflowClient<TWfs, TDriver, TSchedules, TTopics>
{
  protected assertClientAvailable(): void {
    // The static client has no lifecycle guard of its own.
  }
}

/**
 * Create a typed client surface from top-level workflow public contracts.
 *
 * Accepts `WorkflowHeader`, `WorkflowInterface`, or full `WorkflowDefinition`
 * maps whose entries declare an `identity` block. Child-only workflows (no
 * `identity`) are rejected at compile time.
 */
export function createWorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader>,
  TDriver extends StorageDriver<unknown>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
>(
  workflows: TWfs,
  driver: TDriver,
  options?: WorkflowClientOptions<TSchedules, TTopics>,
): WorkflowClient<TWfs, TDriver, TSchedules, TTopics> {
  return new StaticWorkflowClient(workflows, driver, options);
}
