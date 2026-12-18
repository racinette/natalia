import { sql, type InferResult } from "kysely";
import type {
  AttemptInterruption,
  JsonInput,
  TopicConsumerAttempt,
  TopicConsumerRow,
  TopicConsumerStatus,
  WorkflowErrorEnvelope,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import { decodeJsonbValue, pickProjected, toDate, toDateOrNull } from "./codec";
import type { BackendContext } from "./context";
import { run } from "./kysely";
import {
  compilePredicate,
  compileSort,
  type TableColumnMap,
} from "./predicate-compiler";
import { nataliaDb, type NataliaDb } from "./schema";

type Fields = Readonly<Record<string, true | undefined>>;

const TOPIC_CONSUMER_COLUMNS: TableColumnMap = {
  topicName: { kind: "scalar", column: "r.topic_name", scalarType: "text" },
  name: { kind: "scalar", column: "r.name", scalarType: "text" },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  lastId: { kind: "scalar", column: "r.last_id", scalarType: "bigint" },
  lastError: { kind: "jsonb", column: "r.last_error", unset: "null" },
  updatedAt: {
    kind: "scalar",
    column: "r.updated_at",
    scalarType: "timestamptz",
  },
};

const TOPIC_ATTEMPT_COLUMNS: TableColumnMap = {
  attemptNumber: {
    kind: "scalar",
    column: "r.attempt_number",
    scalarType: "int",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  startedAt: {
    kind: "scalar",
    column: "r.started_at",
    scalarType: "timestamptz",
  },
  endedAt: {
    kind: "scalar",
    column: "r.ended_at",
    scalarType: "timestamptz",
  },
  error: { kind: "jsonb", column: "r.error", unset: "null" },
  interruption: { kind: "scalar", column: "r.interruption", scalarType: "text" },
};

/** The error of a failed topic attempt as one JSONB value, for predicates. */
const TOPIC_ATTEMPT_ERROR_JSONB = sql<unknown>`CASE WHEN status = 'failed' THEN jsonb_build_object('type', error_type, 'message', error_message, 'details', error_details) END`;

/** The consumers of a topic. */
function consumerRows(db: NataliaDb, topicName: string) {
  return db
    .selectFrom("topic_consumers")
    .select([
      "topic_name",
      "name",
      "status",
      "last_id",
      "last_error",
      "updated_at",
    ])
    .where("topic_name", "=", topicName);
}

function mapTopicConsumerRow(
  row: InferResult<ReturnType<typeof consumerRows>>[number],
  fields?: Fields,
): Partial<TopicConsumerRow> {
  const full: TopicConsumerRow = {
    topicName: row.topic_name,
    name: row.name,
    status: row.status as TopicConsumerStatus,
    lastId: Number(row.last_id),
    lastError: (row.last_error as WorkflowErrorEnvelope | null) ?? null,
    updatedAt: toDate(row.updated_at),
  };
  return pickProjected(full, fields);
}

/** The attempts recorded for one consumer. */
function attemptRows(db: NataliaDb, topicName: string, consumerName: string) {
  return db
    .selectFrom("topic_attempts")
    .select((eb) => [
      "id",
      "attempt_number",
      "status",
      "started_at",
      "ended_at",
      "error_message",
      "error_type",
      "error_details",
      eb("error_details", "is", null).as("details_is_null"),
      "interruption",
      TOPIC_ATTEMPT_ERROR_JSONB.as("error"),
    ])
    .where("topic_name", "=", topicName)
    .where("consumer_name", "=", consumerName);
}

function mapTopicAttemptRow(
  row: InferResult<ReturnType<typeof attemptRows>>[number],
  fields?: Fields,
): Partial<TopicConsumerAttempt> {
  const status = row.status as TopicConsumerAttempt["status"];
  const full: TopicConsumerAttempt = {
    attemptNumber: Number(row.attempt_number),
    status,
    startedAt: toDate(row.started_at),
    endedAt: toDateOrNull(row.ended_at),
    error:
      status === "failed"
        ? {
            type: row.error_type,
            message: row.error_message,
            details: decodeJsonbValue(
              row.error_details,
              Boolean(row.details_is_null),
            ) as JsonInput | undefined,
          }
        : null,
    interruption: row.interruption as AttemptInterruption | null,
  };
  return pickProjected(full, fields);
}

type TopicQueryMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchTopicConsumerRow"
  | "findTopicConsumers"
  | "countTopicConsumers"
  | "fetchTopicAttemptRow"
  | "findTopicAttempts"
  | "countTopicAttempts"
>;

/** Operator reads over topic consumers and consumer attempts. */
export function topicQueryMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): TopicQueryMethods<TRaw> {
  return {
    async fetchTopicConsumerRow(raw, topicName, consumerName, fields) {
      const res = await run(
        ctx.readFor(raw),
        consumerRows(nataliaDb(ctx), topicName)
          .where("name", "=", consumerName)
          .limit(1),
      );
      return res.rows[0] ? mapTopicConsumerRow(res.rows[0], fields) : undefined;
    },

    /** Consumers matching `query`, by name by default. */
    async findTopicConsumers(raw, topicName, query) {
      const db = nataliaDb(ctx);
      const order = compileSort(query.sort, TOPIC_CONSUMER_COLUMNS);
      let select = db
        .selectFrom(consumerRows(db, topicName).as("r"))
        .selectAll("r")
        .where(compilePredicate(query.where, TOPIC_CONSUMER_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.name", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.readFor(raw), select);
      return res.rows.map((row) => ({
        name: row.name,
        row: query.fields ? mapTopicConsumerRow(row, query.fields) : {},
      }));
    },

    async countTopicConsumers(raw, topicName, where) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(consumerRows(db, topicName).as("r"))
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"),
          )
          .where(compilePredicate(where, TOPIC_CONSUMER_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    async fetchTopicAttemptRow(raw, topicName, consumerName, attemptId, fields) {
      const res = await run(
        ctx.readFor(raw),
        attemptRows(nataliaDb(ctx), topicName, consumerName).where(
          "id",
          "=",
          attemptId,
        ),
      );
      return res.rows[0] ? mapTopicAttemptRow(res.rows[0], fields) : undefined;
    },

    /** Failed attempts of a consumer matching `query`, oldest first by default. */
    async findTopicAttempts(raw, topicName, consumerName, query) {
      const db = nataliaDb(ctx);
      const order = compileSort(query.sort, TOPIC_ATTEMPT_COLUMNS);
      let select = db
        .selectFrom(attemptRows(db, topicName, consumerName).as("r"))
        .selectAll("r")
        .where(compilePredicate(query.where, TOPIC_ATTEMPT_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.attempt_number", "asc").orderBy("r.id", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.readFor(raw), select);
      return res.rows.map((row) => ({
        id: Number(row.id),
        row: query.fields ? mapTopicAttemptRow(row, query.fields) : {},
      }));
    },

    async countTopicAttempts(raw, topicName, consumerName, where) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(attemptRows(db, topicName, consumerName).as("r"))
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"),
          )
          .where(compilePredicate(where, TOPIC_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
