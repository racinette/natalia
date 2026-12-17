import type {
  AnyScheduleDefinition,
  AttemptHandle,
  ClientMode,
  DeadLetterHandleExternal,
  DeadLetterId,
  DeadLetterNamespaceExternal,
  DeadLetterRetryOptions,
  DeadLetterRow,
  FetchRowOptions,
  GroundedScheduleHandleExternal,
  OperatorAttemptsNamespaceExternal,
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate,
  QueueHandlerRegistrationOptions,
  QueueNamespaceExternal,
  ScheduleClientAccessor,
  ScheduleHandleExternal,
  ScheduleId,
  ScheduleRow,
  TopicConsumerAttempt,
  TopicConsumerHandleExternal,
  TopicConsumerRow,
  TopicConsumersNamespaceExternal,
  TopicNamespaceExternal,
} from "../types";
import {
  parseCronExpression,
  validateTimezone,
} from "../internal/cron";
import { decodeAttemptErrorRow } from "../internal/declared-errors";
import { startQueueHandlerWorker } from "../internal/queue-worker";
import { encodeAndDecodeSchema } from "../internal/zod-schema";
import {
  startTopicConsumerWorker,
  type TopicWorkerRegistrationOptions,
} from "../internal/topic-worker";
import {
  attachPrefetchedRow,
  awaitTopicConsumerInbox,
  decodeFieldIfPresent,
  isSignalled,
  parseCountArgument,
  parseFindArguments,
  type ClientRuntimeContext,
  type TxRunner,
} from "./shared";

// =============================================================================
// QUEUES & DEAD LETTERS
// =============================================================================

function buildQueueAttemptsNamespace<TRaw>(
  queueName: string,
  messageId: string,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
  errorDefs?: Readonly<Record<string, unknown>>,
): OperatorAttemptsNamespaceExternal<
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate
> {
  const makeAttemptHandle = (
    attemptNumber: number,
  ): AttemptHandle<QueueHandlerAttempt> => ({
    id: attemptNumber,
    fetchRow: (async (opts?: FetchRowOptions<QueueHandlerAttempt>) => {
      return runTx(async (backend, raw) => {
        const row = await backend.fetchQueueAttemptRow(
          raw,
          queueName,
          messageId,
          attemptNumber,
          opts?.fields,
        );
        return row ? decodeAttemptErrorRow(row, errorDefs, queueName) : undefined;
      });
    }) as AttemptHandle<QueueHandlerAttempt>["fetchRow"],
  });

  return {
    get: (id: number) => {
      assertAvailable();
      return makeAttemptHandle(id);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findQueueAttempts(
          raw,
          queueName,
          messageId,
          querySpec,
        );
        return items.map((item) =>
          attachPrefetchedRow(
            makeAttemptHandle(item.id),
            hasFieldsPrefetch,
            hasFieldsPrefetch
              ? decodeAttemptErrorRow(item.row, errorDefs, queueName)
              : undefined,
          ),
        );
      });
    }) as unknown as OperatorAttemptsNamespaceExternal<
      QueueHandlerAttempt,
      QueueHandlerAttemptWhereTemplate
    >["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countQueueAttempts(raw, queueName, messageId, where),
      );
    },
  };
}

export function buildQueueNamespace<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  queueName: string,
  mode: ClientMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): QueueNamespaceExternal {
  const queueMeta = ctx.schemaCatalog.queuesByName.get(queueName);

  const decodeDeadLetter = (
    row: Partial<DeadLetterRow>,
  ): Partial<DeadLetterRow> => {
    const copy: Record<string, unknown> = { ...row };
    decodeFieldIfPresent(
      copy,
      "payload",
      queueMeta?.messageSchema,
      `${queueName}.message`,
    );
    return copy as Partial<DeadLetterRow>;
  };

  const makeDeadLetterHandle = (id: string): DeadLetterHandleExternal => ({
    id: id as DeadLetterId,
    attempts: buildQueueAttemptsNamespace(
      queueName,
      id,
      runTx,
      assertAvailable,
      queueMeta?.errors,
    ),
    fetchRow: (async (opts?: FetchRowOptions<DeadLetterRow>) => {
      return runTx(async (backend, raw) => {
        const row = await backend.fetchDeadLetterRow(
          raw,
          queueName,
          id,
          opts?.fields,
        );
        if (!row) return undefined;
        return decodeDeadLetter(row);
      });
    }) as DeadLetterHandleExternal["fetchRow"],
    retry: async (opts?: DeadLetterRetryOptions) => {
      const ttlSpecified = Boolean(
        opts && "ttl" in opts && opts.ttl !== undefined,
      );
      const ttlVal = ttlSpecified ? opts!.ttl : undefined;
      const ttlSeconds =
        typeof ttlVal === "number" ? Math.max(0, ttlVal) : null;
      const expiresAt = ttlVal instanceof Date ? ttlVal : null;
      return runTx((backend, raw) =>
        backend.retryDeadLetter(raw, queueName, id, {
          ttlSpecified,
          ttlSeconds,
          expiresAt,
        }),
      );
    },
    purge: async () => {
      return runTx((backend, raw) =>
        backend.purgeDeadLetter(raw, queueName, id),
      );
    },
  });

  const deadLetters: DeadLetterNamespaceExternal = {
    get: (id: DeadLetterId) => {
      assertAvailable();
      return makeDeadLetterHandle(id);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findDeadLetters(raw, queueName, querySpec);
        const out = [];
        for (const item of items) {
          const handle = makeDeadLetterHandle(item.id);
          const decoded = hasFieldsPrefetch
            ? decodeDeadLetter(item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
        }
        return out;
      });
    }) as unknown as DeadLetterNamespaceExternal["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countDeadLetters(raw, queueName, where),
      );
    },
  };

  const ns: Record<string, unknown> = { deadLetters };
  if (mode === "unbound") {
    ns.registerHandler = (
      handler: (ctx: unknown) => Promise<void>,
      options: QueueHandlerRegistrationOptions = {},
    ) => {
      assertAvailable();
      if (!queueMeta) {
        throw new Error(`Queue "${queueName}" is not registered`);
      }
      const backend = ctx.getBackend();
      const worker = startQueueHandlerWorker({
        backend,
        queueMeta,
        handler,
        options,
        fallbackIntervalMs: ctx.getFallbackIntervalMs(),
        session: ctx.workerSession(),
      });
      ctx.registeredWorkers.add(worker);
      return () => {
        ctx.registeredWorkers.delete(worker);
        worker.unsubscribe();
      };
    };
  }
  return ns as unknown as QueueNamespaceExternal;
}

// =============================================================================
// TOPICS & TOPIC CONSUMERS
// =============================================================================

function buildTopicAttemptsNamespace<TRaw>(
  topicName: string,
  consumerName: string,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): OperatorAttemptsNamespaceExternal<TopicConsumerAttempt> {
  const makeHandle = (
    attemptId: number,
  ): AttemptHandle<TopicConsumerAttempt> => ({
    id: attemptId,
    fetchRow: (async (opts?: FetchRowOptions<TopicConsumerAttempt>) => {
      return runTx((backend, raw) =>
        backend.fetchTopicAttemptRow(
          raw,
          topicName,
          consumerName,
          attemptId,
          opts?.fields,
        ),
      );
    }) as AttemptHandle<TopicConsumerAttempt>["fetchRow"],
  });

  return {
    get: (id: number) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findTopicAttempts(
          raw,
          topicName,
          consumerName,
          querySpec,
        );
        return items.map((item) =>
          attachPrefetchedRow(
            makeHandle(item.id),
            hasFieldsPrefetch,
            item.row,
          ),
        );
      });
    }) as unknown as OperatorAttemptsNamespaceExternal<TopicConsumerAttempt>["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countTopicAttempts(raw, topicName, consumerName, where),
      );
    },
  };
}

export function buildTopicNamespace<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  topicName: string,
  mode: ClientMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): TopicNamespaceExternal {
  const makeConsumerHandle = (name: string): TopicConsumerHandleExternal => ({
    name,
    attempts: buildTopicAttemptsNamespace(
      topicName,
      name,
      runTx,
      assertAvailable,
    ),
    fetchRow: (async (opts?: FetchRowOptions<TopicConsumerRow>) => {
      return runTx((backend, raw) =>
        backend.fetchTopicConsumerRow(raw, topicName, name, opts?.fields),
      );
    }) as TopicConsumerHandleExternal["fetchRow"],
    skip: async () => {
      const outcome = await runTx((backend, raw) =>
        backend.skipTopicConsumer(raw, topicName, name),
      );
      if (!isSignalled(outcome)) return outcome;
      if (mode === "unbound") {
        await awaitTopicConsumerInbox(ctx, topicName, name, assertAvailable);
      }
      return { status: "skipped" };
    },
    delete: async () => {
      const outcome = await runTx((backend, raw) =>
        backend.deleteTopicConsumer(raw, topicName, name),
      );
      if (!isSignalled(outcome)) return outcome;
      if (mode === "unbound") {
        await awaitTopicConsumerInbox(ctx, topicName, name, assertAvailable);
      }
      return { status: "deleted" };
    },
  });

  const consumers: TopicConsumersNamespaceExternal = {
    get: (name: string) => {
      assertAvailable();
      return makeConsumerHandle(name);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findTopicConsumers(
          raw,
          topicName,
          querySpec,
        );
        return items.map((item) =>
          attachPrefetchedRow(
            makeConsumerHandle(item.name),
            hasFieldsPrefetch,
            item.row,
          ),
        );
      });
    }) as unknown as TopicConsumersNamespaceExternal["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countTopicConsumers(raw, topicName, where),
      );
    },
  };

  const topicMeta = ctx.schemaCatalog.topicsByName.get(topicName);
  const ns: Record<string, unknown> = { consumers };
  if (mode === "unbound") {
    ns.registerConsumer = (
      consumerName: string,
      handler: (ctx: unknown) => Promise<void>,
      options: TopicWorkerRegistrationOptions = {},
    ) => {
      assertAvailable();
      if (!topicMeta) {
        throw new Error(`Topic "${topicName}" is not registered`);
      }
      const backend = ctx.getBackend();
      const worker = startTopicConsumerWorker({
        backend,
        topicMeta,
        consumerName,
        mode: "single",
        handler,
        options,
        fallbackIntervalMs: ctx.getFallbackIntervalMs(),
      });
      ctx.registeredWorkers.add(worker);
      return () => {
        ctx.registeredWorkers.delete(worker);
        worker.unsubscribe();
      };
    };
    ns.registerBatchConsumer = (
      consumerName: string,
      handler: (ctx: unknown) => Promise<void>,
      options: TopicWorkerRegistrationOptions,
    ) => {
      assertAvailable();
      if (!topicMeta) {
        throw new Error(`Topic "${topicName}" is not registered`);
      }
      const backend = ctx.getBackend();
      const worker = startTopicConsumerWorker({
        backend,
        topicMeta,
        consumerName,
        mode: "batch",
        handler,
        options,
        fallbackIntervalMs: ctx.getFallbackIntervalMs(),
      });
      ctx.registeredWorkers.add(worker);
      return () => {
        ctx.registeredWorkers.delete(worker);
        worker.unsubscribe();
      };
    };
  }

  return ns as unknown as TopicNamespaceExternal;
}

// =============================================================================
// SCHEDULES
// =============================================================================

export function buildScheduleAccessor<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  scheduleName: string,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): ScheduleClientAccessor<AnyScheduleDefinition> {
  const schedMeta = ctx.schemaCatalog.schedulesByName.get(scheduleName);

  const decodeRow = (
    row: Partial<ScheduleRow>,
  ): Partial<ScheduleRow> => {
    const copy: Record<string, unknown> = { ...row };
    decodeFieldIfPresent(
      copy,
      "params",
      schedMeta?.paramsSchema,
      `${scheduleName}.params`,
    );
    decodeFieldIfPresent(
      copy,
      "metadata",
      schedMeta?.metadataSchema,
      `${scheduleName}.metadata`,
    );
    return copy as Partial<ScheduleRow>;
  };

  // A handle grounded by identity has not read the schedule: no id.
  const makeGroundedHandle = (
    idempotencyKey: string,
  ): GroundedScheduleHandleExternal<AnyScheduleDefinition> => ({
    idempotencyKey,
    fetchRow: (async (opts?: FetchRowOptions<ScheduleRow>) => {
      return runTx(async (backend, raw) => {
        const row = await backend.fetchScheduleRowByKey(
          raw,
          scheduleName,
          idempotencyKey,
          opts?.fields,
        );
        if (!row) return undefined;
        return decodeRow(row);
      });
    }) as ScheduleHandleExternal<AnyScheduleDefinition>["fetchRow"],
    pause: () =>
      runTx((backend, raw) =>
        backend.pauseSchedule(raw, scheduleName, idempotencyKey),
      ),
    resume: () =>
      runTx((backend, raw) =>
        backend.resumeSchedule(raw, scheduleName, idempotencyKey),
      ),
    delete: () =>
      runTx((backend, raw) =>
        backend.deleteSchedule(raw, scheduleName, idempotencyKey),
      ),
  });
  const makeHandle = (
    idempotencyKey: string,
    id: string,
  ): ScheduleHandleExternal<AnyScheduleDefinition> => ({
    ...makeGroundedHandle(idempotencyKey),
    id: id as ScheduleId,
  });

  return {
    create: async (params: unknown, options: Record<string, unknown>) => {
      assertAvailable();
      const paramsPair = schedMeta?.paramsSchema
        ? encodeAndDecodeSchema(
            schedMeta.paramsSchema,
            params,
            `${scheduleName}.params`,
          )
        : { encoded: params, decoded: params };
      const metaPair = schedMeta?.metadataSchema
        ? encodeAndDecodeSchema(
            schedMeta.metadataSchema,
            options?.metadata,
            `${scheduleName}.metadata`,
          )
        : { encoded: options?.metadata, decoded: options?.metadata };

      const candidateIdentity = schedMeta?.deriveIdentity
        ? schedMeta.deriveIdentity({
            params: paramsPair.decoded,
            metadata: metaPair.decoded,
          })
        : options?.identity;

      const decodedIdentity = schedMeta?.identitySchema
        ? encodeAndDecodeSchema(
            schedMeta.identitySchema,
            candidateIdentity,
            `${scheduleName}.identity`,
          ).decoded
        : candidateIdentity;

      if (!schedMeta?.deriveIdempotencyKey) {
        throw new Error(
          `Schedule "${scheduleName}" is missing identity.deriveIdempotencyKey`,
        );
      }
      const idempotencyKey = schedMeta.deriveIdempotencyKey(decodedIdentity);
      const exprSource = schedMeta.expression;
      const expression =
        typeof exprSource === "function"
          ? exprSource({ params: paramsPair.decoded, metadata: metaPair.decoded })
          : (exprSource ?? "* * * * *");
      const tzSource = schedMeta.timezone;
      const timezone =
        typeof tzSource === "function"
          ? tzSource({ params: paramsPair.decoded, metadata: metaPair.decoded })
          : (tzSource ?? "UTC");

      parseCronExpression(expression);
      validateTimezone(timezone);

      return runTx(async (backend, raw) => {
        const created = await backend.createSchedule(raw, {
          scheduleName,
          idempotencyKey,
          params: paramsPair.encoded,
          metadata: metaPair.encoded,
          expression,
          timezone,
          nextTickAt: null,
        });
        return {
          handle: makeHandle(created.idempotencyKey, created.id),
          created: created.created,
        };
      });
    },

    get: (identity: unknown) => {
      assertAvailable();
      const decodedIdentity = schedMeta?.identitySchema
        ? encodeAndDecodeSchema(
            schedMeta.identitySchema,
            identity,
            `${scheduleName}.identity`,
          ).decoded
        : identity;
      if (!schedMeta?.deriveIdempotencyKey) {
        throw new Error(
          `Schedule "${scheduleName}" is missing identity.deriveIdempotencyKey`,
        );
      }
      const idempotencyKey = schedMeta.deriveIdempotencyKey(decodedIdentity);
      return makeGroundedHandle(idempotencyKey);
    },

    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findSchedules(raw, scheduleName, querySpec);
        const out = [];
        for (const item of items) {
          const handle = makeHandle(item.idempotencyKey, item.id);
          const decoded = hasFieldsPrefetch
            ? decodeRow(item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
        }
        return out;
      });
    }) as unknown as ScheduleClientAccessor<AnyScheduleDefinition>["find"],

    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countSchedules(raw, scheduleName, where),
      );
    },
  } as ScheduleClientAccessor<AnyScheduleDefinition>;
}
