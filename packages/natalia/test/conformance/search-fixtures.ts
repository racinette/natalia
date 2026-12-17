import assert from "node:assert/strict";
import { z } from "zod";
import {
  WorkflowEngine,
  defineWorkflow,
  type FindOptions,
  type WorkflowRow,
  type WorkflowWhereTemplate,
} from "../../src";
import type { WhereFn } from "../../src/search";
import { NO_POLLING, eventually, type ConformanceDriver } from "./harness";

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const catalogArgs = z.object({
  key: z.string(),
  /** What the body does once the engine runs it. */
  mode: z.enum(["complete", "fail", "halt", "wait"]).optional(),
  name: z.string(),
  amount: z.number(),
  vip: z.boolean().optional(),
  "unit.price": z.number().optional(),
  coupon: z.string().nullable().optional(),
  rank: z.number().nullable().optional(),
  shippedAt: isoDateCodec.optional(),
  tags: z.array(z.string()).optional(),
  items: z
    .array(
      z.object({
        sku: z.string(),
        qty: z.number(),
        note: z.string().optional(),
      }),
    )
    .optional(),
  address: z
    .object({ city: z.string(), zip: z.string().nullable() })
    .optional(),
});
const catalogMetadata = z.object({
  region: z.string(),
  priority: z.number().optional(),
});
const catalogResult = z.object({ total: z.number(), label: z.string() });

const catalogWorkflow = defineWorkflow({
  name: "conf-search-catalog",
  args: catalogArgs,
  metadata: catalogMetadata,
  result: catalogResult,
  identity: {
    schema: z.object({ key: z.string() }),
    deriveIdentity: ({ args }) => ({ key: args.key }),
    deriveIdempotencyKey: ({ key }) => `conf-search-catalog:${key}`,
  },
  errors: { Rejected: z.object({ key: z.string() }) },
  channels: { go: z.object({}) },
  async execute(ctx) {
    const mode = ctx.args.mode ?? "complete";
    if (mode === "wait") {
      await ctx.channels.go.receive();
    }
    if (mode === "fail") {
      throw ctx.errors.Rejected("rejected", { key: ctx.args.key });
    }
    if (mode === "halt") {
      throw new Error("conf-search unmodeled fault");
    }
    return { total: ctx.args.amount * 2, label: `done:${ctx.args.key}` };
  },
});

/** A second definition, to show that a namespace only sees its own rows. */
const otherWorkflow = defineWorkflow({
  name: "conf-search-other",
  args: z.object({ key: z.string() }),
  metadata: z.undefined(),
  result: z.object({ key: z.string() }),
  identity: {
    schema: z.object({ key: z.string() }),
    deriveIdentity: ({ args }) => ({ key: args.key }),
    deriveIdempotencyKey: ({ key }) => `conf-search-other:${key}`,
  },
  async execute(ctx) {
    return { key: ctx.args.key };
  },
});

export type CatalogRow = WorkflowRow<
  z.output<typeof catalogArgs>,
  z.output<typeof catalogResult>,
  z.output<typeof catalogMetadata>
>;
export type CatalogWhereRow = WorkflowWhereTemplate<
  z.input<typeof catalogArgs>,
  z.input<typeof catalogResult>,
  z.input<typeof catalogMetadata>
>;
export type CatalogWhere = WhereFn<CatalogWhereRow>;

/**
 * The `id` column of a predicate scope as a field ref. `WorkflowId` is a
 * branded string, which `WhereScope` maps to an object scope instead of a
 * leaf, so the column cannot be passed to an operator without this cast.
 */
export function createSearchEngine(driver: ConformanceDriver) {
  return new WorkflowEngine({
    driver,
    workflows: { catalog: catalogWorkflow, other: otherWorkflow },
    gcIntervalSeconds: null,
    polling: NO_POLLING,
  });
}
export type Engine = ReturnType<typeof createSearchEngine>;

interface Seed {
  readonly args: Parameters<Engine["workflows"]["catalog"]["start"]>[0];
  readonly metadata: z.input<typeof catalogMetadata>;
}

/**
 * Four rows chosen so every optional field is present, `null`, and missing
 * at least once:
 *
 * | key | name   | amount | vip   | coupon | rank | tags            | region | priority |
 * | a   | apple  | 5      | true  | "SAVE" | 1    | express, gift   | eu     | 3        |
 * | b   | Banana | 10     | false | null   | null | []              | sa     | 20       |
 * | c   | cherry | 25     | -     | -      | -    | -               | eu     | -        |
 * | d   | 10     | -1.5   | true  | ""     | 0    | gift            | us     | 100      |
 */
const CATALOG: readonly Seed[] = [
  {
    args: {
      key: "a",
      name: "apple",
      amount: 5,
      vip: true,
      "unit.price": 7,
      coupon: "SAVE",
      rank: 1,
      shippedAt: new Date("2026-01-10T00:00:00.000Z"),
      tags: ["express", "gift"],
      items: [
        { sku: "s1", qty: 1 },
        { sku: "s2", qty: 12 },
      ],
      address: { city: "Oslo", zip: "0150" },
    },
    metadata: { region: "eu", priority: 3 },
  },
  {
    args: {
      key: "b",
      name: "Banana",
      amount: 10,
      vip: false,
      coupon: null,
      rank: null,
      shippedAt: new Date("2026-02-10T00:00:00.000Z"),
      tags: [],
      items: [],
      address: { city: "Lima", zip: null },
    },
    metadata: { region: "sa", priority: 20 },
  },
  {
    args: { key: "c", name: "cherry", amount: 25 },
    metadata: { region: "eu" },
  },
  {
    args: {
      key: "d",
      name: "10",
      amount: -1.5,
      vip: true,
      coupon: "",
      rank: 0,
      tags: ["gift"],
      items: [{ sku: "s3", qty: 20, note: "fragile" }],
      address: { city: "oslo", zip: "9" },
    },
    metadata: { region: "us", priority: 100 },
  },
];

/** The Postgres drivers: PGlite and a PostgreSQL server share one SQL compiler. */
export function onPostgres(reason: string): Record<string, string> {
  return { pglite: reason, postgres: reason };
}

/** Every driver, for behaviour decided by the engine rather than storage. */
export function onEveryDriver(reason: string): Record<string, string> {
  return { memory: reason, ...onPostgres(reason) };
}

/** Seconds; long enough that a delayed workflow never starts in a scenario. */
export const NEVER_DUE = 3600;

async function seed(
  engine: Engine,
  rows: readonly Seed[],
  delay?: number,
): Promise<void> {
  for (const row of rows) {
    const { created } = await engine.workflows.catalog.start(row.args, {
      metadata: row.metadata,
      delay,
    });
    assert.equal(created, true);
  }
}

/**
 * Keys of the rows matching `where`, in the order `find` returned them.
 * Also checks that `count` agrees with `find` for the same predicate.
 */
export async function keysWhere(
  engine: Engine,
  where: CatalogWhere,
  opts: FindOptions<CatalogWhereRow> = {},
): Promise<string[]> {
  const found = await engine.workflows.catalog.find(where, {
    ...opts,
    fields: { args: true },
  });
  if (opts.limit === undefined) {
    assert.equal(
      await engine.workflows.catalog.count(where),
      found.length,
      "count disagrees with find",
    );
  }
  return found.map((handle) => handle.row.args.key);
}

/** Like {@link keysWhere}, for assertions that do not depend on row order. */
export async function keySetWhere(
  engine: Engine,
  where: CatalogWhere,
): Promise<string[]> {
  return (await keysWhere(engine, where)).sort();
}

/**
 * Run `body` against an engine holding the {@link CATALOG} rows. They are
 * started with a long delay, so they stay `pending` and nothing races the
 * queries.
 */
export async function withCatalog(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
): Promise<void> {
  const engine = createSearchEngine(driver);
  await engine.start();
  try {
    await seed(engine, CATALOG, NEVER_DUE);
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

/**
 * Run `body` against a started engine with one workflow per outcome:
 * `done1` and `done2` completed, `failed` failed, `halted` halted, and
 * `waiting` running (blocked on its `go` channel).
 */
export async function withOutcomes(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
): Promise<void> {
  const engine = createSearchEngine(driver);
  await engine.start();
  try {
    await seed(engine, [
      {
        args: { key: "done1", mode: "complete", name: "one", amount: 1 },
        metadata: { region: "eu" },
      },
      {
        args: { key: "done2", mode: "complete", name: "two", amount: 2 },
        metadata: { region: "us" },
      },
      {
        args: { key: "failed", mode: "fail", name: "three", amount: 3 },
        metadata: { region: "eu" },
      },
      {
        args: { key: "halted", mode: "halt", name: "four", amount: 4 },
        metadata: { region: "us" },
      },
      {
        args: { key: "waiting", mode: "wait", name: "five", amount: 5 },
        metadata: { region: "eu" },
      },
    ]);
    await eventually(async () => {
      const rows = await engine.workflows.catalog.find({
        fields: { status: true },
      });
      const statuses = rows.map((handle) => handle.row.status).sort();
      return statuses.join() === "completed,completed,failed,halted,running"
        ? true
        : undefined;
    });
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}
