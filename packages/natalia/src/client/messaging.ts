import type {
  AnyScheduleDefinition,
  AttemptHandle,
  ClientMode,
  DeadLetterHandleExternal,
  DeadLetterId,
  DeadLetterNamespaceExternal,
  DeadLetterRetryOptions,
  DeadLetterRow,
  DeadLetterWhereTemplate,
  GroundedScheduleHandleExternal,
  InferScheduleMetadataInput,
  InferScheduleParamsInput,
  OperatorAttemptsNamespaceExternal,
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate,
  QueueHandlerRegistrationOptions,
  QueueNamespaceExternal,
  ScheduleClientAccessor,
  ScheduleHandleExternal,
  ScheduleId,
  ScheduleRow,
  ScheduleWhereTemplate,
  TopicConsumerAttempt,
  TopicConsumerAttemptWhereTemplate,
  TopicConsumerHandleExternal,
  TopicConsumerRow,
  TopicConsumerWhereTemplate,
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
  awaitTopicConsumerInbox,
  buildFetchRow,
  buildQueryableNamespace,
  decodeFieldIfPresent,
  isSignalled,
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
    fetchRow: buildFetchRow<QueueHandlerAttempt>((fields) =>
      runTx(async (backend, raw) => {
        const row = await backend.fetchQueueAttemptRow(
          raw,
          queueName,
          messageId,
          attemptNumber,
          fields,
        );
        return row ? decodeAttemptErrorRow(row, errorDefs, queueName) : undefined;
      }),
    ),
  });

  return buildQueryableNamespace<
    AttemptHandle<QueueHandlerAttempt>,
    QueueHandlerAttemptWhereTemplate,
    QueueHandlerAttempt,
    number,
    { readonly id: number; readonly row: Partial<QueueHandlerAttempt> }
  >({
    get: (id) => {
      assertAvailable();
      return makeAttemptHandle(id);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findQueueAttempts(raw, queueName, messageId, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countQueueAttempts(raw, queueName, messageId, where),
      ),
    toHandle: (item) => makeAttemptHandle(item.id),
    decodeRow: (row) => decodeAttemptErrorRow(row, errorDefs, queueName),
  });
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
    fetchRow: buildFetchRow<DeadLetterRow>((fields) =>
      runTx(async (backend, raw) => {
        const row = await backend.fetchDeadLetterRow(
          raw,
          queueName,
          id,
          fields,
        );
        return row ? decodeDeadLetter(row) : undefined;
      }),
    ),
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

  const deadLetters: DeadLetterNamespaceExternal = buildQueryableNamespace<
    DeadLetterHandleExternal,
    DeadLetterWhereTemplate,
    DeadLetterRow,
    DeadLetterId,
    { readonly id: string; readonly row: Partial<DeadLetterRow> }
  >({
    get: (id) => {
      assertAvailable();
      return makeDeadLetterHandle(id);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findDeadLetters(raw, queueName, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) => backend.countDeadLetters(raw, queueName, where)),
    toHandle: (item) => makeDeadLetterHandle(item.id),
    decodeRow: decodeDeadLetter,
  });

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
    fetchRow: buildFetchRow<TopicConsumerAttempt>((fields) =>
      runTx((backend, raw) =>
        backend.fetchTopicAttemptRow(
          raw,
          topicName,
          consumerName,
          attemptId,
          fields,
        ),
      ),
    ),
  });

  return buildQueryableNamespace<
    AttemptHandle<TopicConsumerAttempt>,
    TopicConsumerAttemptWhereTemplate,
    TopicConsumerAttempt,
    number,
    { readonly id: number; readonly row: Partial<TopicConsumerAttempt> }
  >({
    get: (id) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findTopicAttempts(raw, topicName, consumerName, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countTopicAttempts(raw, topicName, consumerName, where),
      ),
    toHandle: (item) => makeHandle(item.id),
  });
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
    fetchRow: buildFetchRow<TopicConsumerRow>((fields) =>
      runTx((backend, raw) =>
        backend.fetchTopicConsumerRow(raw, topicName, name, fields),
      ),
    ),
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

  const consumers: TopicConsumersNamespaceExternal = buildQueryableNamespace<
    TopicConsumerHandleExternal,
    TopicConsumerWhereTemplate,
    TopicConsumerRow,
    string,
    { readonly name: string; readonly row: Partial<TopicConsumerRow> }
  >({
    get: (name) => {
      assertAvailable();
      return makeConsumerHandle(name);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findTopicConsumers(raw, topicName, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countTopicConsumers(raw, topicName, where),
      ),
    toHandle: (item) => makeConsumerHandle(item.name),
  });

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
    fetchRow: buildFetchRow<ScheduleRow>((fields) =>
      runTx(async (backend, raw) => {
        const row = await backend.fetchScheduleRowByKey(
          raw,
          scheduleName,
          idempotencyKey,
          fields,
        );
        return row ? decodeRow(row) : undefined;
      }),
    ),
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

  const queryable = buildQueryableNamespace<
    ScheduleHandleExternal<AnyScheduleDefinition>,
    ScheduleWhereTemplate<
      string,
      InferScheduleParamsInput<AnyScheduleDefinition>,
      InferScheduleMetadataInput<AnyScheduleDefinition>
    >,
    ScheduleRow,
    unknown,
    {
      readonly id: string;
      readonly idempotencyKey: string;
      readonly row: Partial<ScheduleRow>;
    },
    GroundedScheduleHandleExternal<AnyScheduleDefinition>
  >({
    get: (identity) => {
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
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findSchedules(raw, scheduleName, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countSchedules(raw, scheduleName, where),
      ),
    toHandle: (item) => makeHandle(item.idempotencyKey, item.id),
    decodeRow,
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
    ...queryable,
  } as ScheduleClientAccessor<AnyScheduleDefinition>;
}
