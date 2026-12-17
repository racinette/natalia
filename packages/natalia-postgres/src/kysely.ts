import {
  DummyDriver,
  Kysely,
  OperationNodeTransformer,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SchemableIdentifierNode,
  type Compilable,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type RawBuilder,
  type UnknownRow,
  sql,
} from "kysely";
import { encodeFaultJsonbParam, encodeJsonbParam } from "./codec";
import { assertPgStorableText } from "./pg-storable";
import type { SqlExecutor, SqlQueryResult } from "./sql-transport";

/**
 * Rewrites the logical table names a query is written against (`live`,
 * `dead_letters`, ...) to the schema-qualified tables of one definition.
 * Names outside the map — CTEs and aliases — pass through unchanged.
 */
class PhysicalTablesTransformer extends OperationNodeTransformer {
  constructor(
    private readonly schemaName: string,
    private readonly tables: Readonly<Record<string, string>>,
  ) {
    super();
  }

  protected override transformSchemableIdentifier(
    node: SchemableIdentifierNode,
  ): SchemableIdentifierNode {
    const physical = node.schema
      ? undefined
      : this.tables[node.identifier.name];
    return physical === undefined
      ? node
      : SchemableIdentifierNode.createWithSchema(this.schemaName, physical);
  }
}

class PhysicalTablesPlugin implements KyselyPlugin {
  private readonly transformer: PhysicalTablesTransformer;

  constructor(schemaName: string, tables: Readonly<Record<string, string>>) {
    this.transformer = new PhysicalTablesTransformer(schemaName, tables);
  }

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    return this.transformer.transformNode(args.node);
  }

  transformResult(
    args: PluginTransformResultArgs,
  ): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }
}

const COMPILER = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

/**
 * A query builder typed by `TDb`, whose keys are logical table names mapped
 * to physical tables by `tables`. It only builds and compiles queries; run
 * them with {@link run} on the driver's own connection.
 */
export function queryBuilder<TDb>(
  schemaName: string,
  tables: Readonly<Record<keyof TDb & string, string>>,
): Kysely<TDb> {
  return COMPILER.withPlugin(
    new PhysicalTablesPlugin(schemaName, tables),
  ) as Kysely<TDb>;
}

/** Compile `query` and run it on `exec`, with rows typed by the query. */
export function run<TRow>(
  exec: SqlExecutor,
  query: Compilable<TRow>,
): Promise<SqlQueryResult<TRow>> {
  const compiled = query.compile();
  for (const param of compiled.parameters) {
    if (typeof param === "string") {
      assertPgStorableText(param, "A stored text value");
    }
  }
  return exec.query<TRow>(compiled.sql, compiled.parameters);
}

/** The database clock; prefer it to a client-side `new Date()`. */
export const now = sql<Date>`now()`;

/**
 * Read the database clock, for a time that is needed as a value rather than
 * written by a statement. Inside a transaction this is the same instant every
 * `now` in that transaction stands for.
 */
export async function databaseNow(exec: SqlExecutor): Promise<Date> {
  const res = await exec.query<{ now: Date | string }>("SELECT now() AS now");
  return new Date(res.rows[0]!.now);
}

export function secondsFromNow(seconds: number): RawBuilder<Date> {
  return sql<Date>`now() + make_interval(secs => ${seconds}::double precision)`;
}

/** The right-hand side of `column = any(...)` over a list of ids. */
export function anyOf(ids: readonly string[]): RawBuilder<string> {
  return sql<string>`any(${ids}::text[])`;
}

/** A JSONB value; `undefined` is stored as SQL NULL. */
export function jsonb(value: unknown): RawBuilder<string> {
  return sql<string>`${encodeJsonbParam(value)}::jsonb`;
}

/** A fault/error JSONB value with U+0000 sanitized so failure recording never fails. */
export function faultJsonb(value: unknown): RawBuilder<string> {
  return sql<string>`${encodeFaultJsonbParam(value)}::jsonb`;
}

export function timestamptz<T extends Date | null>(value: T): RawBuilder<T> {
  return sql<T>`${value === null ? null : value.toISOString()}::timestamptz`;
}

/** A timestamp expression, or SQL NULL. */
export function timestampOrNull(
  value: RawBuilder<Date> | null,
): RawBuilder<Date | null> {
  return value ?? timestamptz(null);
}

export async function notify(
  exec: SqlExecutor,
  channel: string,
  payload: string,
): Promise<void> {
  await exec.query("SELECT pg_notify($1::text, $2::text)", [channel, payload]);
}

/** Hold a transaction-scoped advisory lock on `key` until commit or rollback. */
export async function advisoryXactLock(
  exec: SqlExecutor,
  key: string,
): Promise<void> {
  await exec.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
    [key],
  );
}
