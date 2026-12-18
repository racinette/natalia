import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(import.meta.dirname, "..");

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function listTarballEntries(tgzPath) {
  const out = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" });
  return out.split("\n").filter(Boolean);
}

function readTarballJson(tgzPath, entryPath) {
  const raw = execFileSync("tar", ["-xOf", tgzPath, entryPath], {
    encoding: "utf8",
  });
  return JSON.parse(raw);
}

function verifyTarball(name, tgzPath, requiredEntries) {
  const entries = listTarballEntries(tgzPath);
  const entrySet = new Set(entries);
  for (const required of requiredEntries) {
    assert.ok(entrySet.has(required), `${name}: missing ${required} in tarball`);
  }
  for (const entry of entries) {
    assert.ok(
      !entry.includes("types-regression-tests"),
      `${name}: unexpected types-regression-tests file in tarball: ${entry}`,
    );
    assert.ok(
      !entry.startsWith("package/test/"),
      `${name}: unexpected test file in tarball: ${entry}`,
    );
    assert.ok(
      !entry.endsWith(".d.ts.map"),
      `${name}: unexpected .d.ts.map file in tarball: ${entry}`,
    );
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "natalia-smoke-pack-"));
try {
  const packDir = path.join(tmpDir, "pack");
  fs.mkdirSync(packDir, { recursive: true });

  run("pnpm", ["--filter", "natalia", "pack", "--pack-destination", packDir], repoRoot);
  run(
    "pnpm",
    ["--filter", "natalia-postgres", "pack", "--pack-destination", packDir],
    repoRoot,
  );

  const tarballs = fs.readdirSync(packDir);
  const coreTgzName = tarballs.find(
    (f) => f.startsWith("natalia-") && !f.startsWith("natalia-postgres-") && f.endsWith(".tgz"),
  );
  const pgTgzName = tarballs.find(
    (f) => f.startsWith("natalia-postgres-") && f.endsWith(".tgz"),
  );
  assert.ok(coreTgzName, "natalia tarball not produced");
  assert.ok(pgTgzName, "natalia-postgres tarball not produced");

  const coreTgz = path.join(packDir, coreTgzName);
  const pgTgz = path.join(packDir, pgTgzName);

  verifyTarball("natalia", coreTgz, [
    "package/package.json",
    "package/README.md",
    "package/dist/index.js",
    "package/dist/index.d.ts",
    "package/dist/search.js",
    "package/dist/search.d.ts",
    "package/dist/driver.js",
    "package/dist/driver.d.ts",
    "package/dist/testing.js",
    "package/dist/testing.d.ts",
  ]);
  verifyTarball("natalia-postgres", pgTgz, [
    "package/package.json",
    "package/README.md",
    "package/dist/index.js",
    "package/dist/index.d.ts",
    "package/dist/pglite.js",
    "package/dist/pglite.d.ts",
  ]);

  const corePkg = readTarballJson(coreTgz, "package/package.json");
  assert.deepEqual(
    Object.keys(corePkg.dependencies ?? {}),
    ["zod"],
    "natalia must declare zod as its only runtime dependency",
  );
  const pgPkg = readTarballJson(pgTgz, "package/package.json");
  assert.ok(
    typeof pgPkg.peerDependencies?.natalia === "string" &&
      !pgPkg.peerDependencies.natalia.startsWith("workspace:"),
    `natalia-postgres peerDependencies.natalia must not use workspace protocol: ${pgPkg.peerDependencies?.natalia}`,
  );

  // Full consumer: ESM + CJS + strict TS (nodenext & bundler, skipLibCheck: false)
  const fullConsumer = path.join(tmpDir, "consumer-full");
  const fullNm = path.join(fullConsumer, "node_modules");
  fs.mkdirSync(path.join(fullNm, "natalia"), { recursive: true });
  fs.mkdirSync(path.join(fullNm, "natalia-postgres"), { recursive: true });
  fs.mkdirSync(path.join(fullNm, "@electric-sql"), { recursive: true });
  fs.mkdirSync(path.join(fullNm, "@types"), { recursive: true });

  run("tar", ["-xzf", coreTgz, "--strip-components=1", "-C", path.join(fullNm, "natalia")], tmpDir);
  run(
    "tar",
    ["-xzf", pgTgz, "--strip-components=1", "-C", path.join(fullNm, "natalia-postgres")],
    tmpDir,
  );

  const peerLinks = [
    ["kysely", path.join(repoRoot, "packages/natalia-postgres/node_modules/kysely")],
    ["pg", path.join(repoRoot, "packages/natalia-postgres/node_modules/pg")],
    ["zod", path.join(repoRoot, "packages/natalia/node_modules/zod")],
    [
      "@electric-sql/pglite",
      path.join(repoRoot, "packages/natalia-postgres/node_modules/@electric-sql/pglite"),
    ],
    ["@types/pg", path.join(repoRoot, "packages/natalia-postgres/node_modules/@types/pg")],
    ["@types/node", path.join(repoRoot, "node_modules/@types/node")],
    ["typescript", path.join(repoRoot, "node_modules/typescript")],
  ];
  for (const [name, target] of peerLinks) {
    fs.symlinkSync(fs.realpathSync(target), path.join(fullNm, name));
  }

  fs.writeFileSync(
    path.join(fullConsumer, "package.json"),
    JSON.stringify({ name: "consumer-full", private: true, type: "module" }),
  );
  fs.writeFileSync(
    path.join(fullConsumer, "smoke.mjs"),
    `import assert from "node:assert/strict";
import { z } from "zod";
import { PGlite } from "@electric-sql/pglite";
import { WorkflowEngine, defineStep, defineWorkflow, createWorkflowClient, ensureClientSchema } from "natalia";
import { eq, and } from "natalia/search";
import { STORAGE_BACKEND_SYMBOL, SYSTEM_CLOCK, buildStorageSchemaCatalog } from "natalia/driver";
import { createMemoryDriver, createTestHarness } from "natalia/testing";
import { createPostgresDriver, NATALIA_TABLES, CommitOutcomeUnknownError } from "natalia-postgres";
import { createPgliteDriver } from "natalia-postgres/pglite";

assert.equal(typeof createWorkflowClient, "function");
assert.equal(typeof ensureClientSchema, "function");
assert.equal(typeof and, "function");
assert.equal(typeof STORAGE_BACKEND_SYMBOL, "symbol");
assert.equal(typeof SYSTEM_CLOCK.now, "function");
assert.equal(typeof buildStorageSchemaCatalog, "function");
assert.equal(typeof createPostgresDriver, "function");
assert.equal(typeof NATALIA_TABLES.workflows_live, "string");
assert.equal(typeof CommitOutcomeUnknownError, "function");

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});
const step = defineStep({
  name: "pack-double",
  args: z.object({ n: z.number(), at: isoDateCodec }),
  result: z.object({ out: z.number(), at: isoDateCodec }),
  async execute({ args }) {
    assert.ok(args.at instanceof Date);
    return { out: args.n * 2, at: args.at };
  },
});
const wf = defineWorkflow({
  name: "pack_wf",
  args: z.object({ id: z.string(), n: z.number(), at: isoDateCodec }),
  metadata: z.undefined(),
  result: z.object({ out: z.number(), at: isoDateCodec }),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => \`pack:\${id}\`,
  },
  steps: { step },
  async execute(ctx) {
    assert.ok(ctx.args.at instanceof Date);
    return ctx.steps.step({ n: ctx.args.n, at: ctx.args.at });
  },
});

const sampleDate = new Date("2026-06-01T00:00:00.000Z");
const harness = createTestHarness(wf, {
  steps: { step: ({ args }) => ({ out: args.n * 10, at: args.at }) },
});
assert.deepEqual(await harness.execute({ id: "h1", n: 3, at: sampleDate }, { metadata: undefined }), {
  ok: true, status: "completed", data: { out: 30, at: sampleDate },
});

const memEngine = new WorkflowEngine({ driver: createMemoryDriver(), workflows: { wf }, gcIntervalSeconds: null });
await memEngine.start();
try {
  assert.deepEqual(await memEngine.workflows.wf.execute({ id: "m1", n: 7, at: sampleDate }, { metadata: undefined }), {
    ok: true, status: "completed", data: { out: 14, at: sampleDate },
  });
  assert.equal((await memEngine.workflows.wf.find((w) => eq(w.args.at, sampleDate.toISOString()))).length, 1);
} finally {
  await memEngine.shutdown();
}

const db = new PGlite();
const pgDriver = createPgliteDriver({ db, schemaName: "pack_esm" });
const pgEngine = new WorkflowEngine({ driver: pgDriver, workflows: { wf }, gcIntervalSeconds: null });
await pgEngine.start();
try {
  assert.deepEqual(await pgEngine.workflows.wf.execute({ id: "p1", n: 21, at: sampleDate }, { metadata: undefined }), {
    ok: true, status: "completed", data: { out: 42, at: sampleDate },
  });
  assert.equal(await pgEngine.workflows.wf.count((w) => eq(w.status, "completed")), 1);
} finally {
  await pgEngine.shutdown();
  await pgDriver.close();
  await db.close();
}
`,
  );

  fs.writeFileSync(
    path.join(fullConsumer, "smoke.cjs"),
    `const assert = require("node:assert/strict");
const { z } = require("zod");
const { WorkflowEngine, defineStep, defineWorkflow } = require("natalia");
const { eq } = require("natalia/search");
const { STORAGE_BACKEND_SYMBOL } = require("natalia/driver");
const { createMemoryDriver, createTestHarness } = require("natalia/testing");
const { createPostgresDriver } = require("natalia-postgres");
const { createPgliteDriver } = require("natalia-postgres/pglite");

assert.equal(typeof STORAGE_BACKEND_SYMBOL, "symbol");
assert.equal(typeof createPostgresDriver, "function");
assert.equal(typeof createPgliteDriver, "function");

(async () => {
  const step = defineStep({
    name: "cjs-step",
    args: z.object({ n: z.number() }),
    result: z.object({ out: z.number() }),
    async execute({ args }) { return { out: args.n + 1 }; },
  });
  const wf = defineWorkflow({
    name: "cjs_wf",
    args: z.object({ id: z.string(), n: z.number() }),
    metadata: z.undefined(),
    result: z.object({ out: z.number() }),
    identity: {
      schema: z.object({ id: z.string() }),
      deriveIdentity: ({ args }) => ({ id: args.id }),
      deriveIdempotencyKey: ({ id }) => \`cjs:\${id}\`,
    },
    steps: { step },
    async execute(ctx) { return ctx.steps.step({ n: ctx.args.n }); },
  });
  const h = createTestHarness(wf, { steps: { step: ({ args }) => ({ out: args.n + 5 }) } });
  assert.deepEqual(await h.execute({ id: "h", n: 1 }, { metadata: undefined }), {
    ok: true, status: "completed", data: { out: 6 },
  });
  const engine = new WorkflowEngine({ driver: createMemoryDriver(), workflows: { wf }, gcIntervalSeconds: null });
  await engine.start();
  try {
    assert.deepEqual(await engine.workflows.wf.execute({ id: "c1", n: 9 }, { metadata: undefined }), {
      ok: true, status: "completed", data: { out: 10 },
    });
    assert.equal(await engine.workflows.wf.count((w) => eq(w.args.id, "c1")), 1);
  } finally {
    await engine.shutdown();
  }
})().catch((err) => { console.error(err); process.exit(1); });
`,
  );

  fs.writeFileSync(
    path.join(fullConsumer, "smoke.ts"),
    `import { z } from "zod";
import { WorkflowEngine, createWorkflowClient, defineStep, defineWorkflow, ensureClientSchema } from "natalia";
import { and, eq } from "natalia/search";
import { STORAGE_BACKEND_SYMBOL, SYSTEM_CLOCK, type StorageBackend } from "natalia/driver";
import { createMemoryDriver, createTestHarness, type MemoryTopicCursor } from "natalia/testing";
import { CommitOutcomeUnknownError, NATALIA_TABLES, createPostgresDriver, type PgTopicCursor, type PostgresStorageDriver } from "natalia-postgres";
import { createPgliteDriver, type PgliteDatabaseLike, type PgliteStorageDriver } from "natalia-postgres/pglite";

const step = defineStep({
  name: "ts-step",
  args: z.object({ n: z.number() }),
  result: z.object({ out: z.number() }),
  async execute({ args }) { return { out: args.n * 2 }; },
});
const wf = defineWorkflow({
  name: "ts_wf",
  args: z.object({ id: z.string(), n: z.number() }),
  metadata: z.object({ env: z.string() }),
  result: z.object({ out: z.number() }),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => \`ts:\${id}\`,
  },
  steps: { step },
  async execute(ctx) { return ctx.steps.step({ n: ctx.args.n }); },
});

export async function verify(): Promise<void> {
  const mem = createMemoryDriver();
  const pg: PostgresStorageDriver = createPostgresDriver({ connection: "postgres://localhost/db" });
  const pglite: PgliteStorageDriver = createPgliteDriver({ db: {} as PgliteDatabaseLike });
  const _backend: StorageBackend<unknown, MemoryTopicCursor> = mem[STORAGE_BACKEND_SYMBOL];
  const _pgBackend: StorageBackend<unknown, PgTopicCursor> = pg[STORAGE_BACKEND_SYMBOL];
  const _now: number = SYSTEM_CLOCK.now();
  const _wfTable: string = NATALIA_TABLES.workflows_live;
  const _err = new CommitOutcomeUnknownError("x");
  const engine = new WorkflowEngine({ driver: pg, workflows: { wf } });
  const client = createWorkflowClient({ wf }, pglite);
  await ensureClientSchema(pglite);
  await client.workflows.wf.find((w) => and(eq(w.args.id, "1"), eq(w.metadata.env, "prod")));
  const h = createTestHarness(wf, { steps: { step: ({ args }) => ({ out: args.n }) } });
  await h.execute({ id: "t", n: 1 }, { metadata: { env: "test" } });
  void engine; void _backend; void _pgBackend; void _now; void _wfTable; void _err;
}
`,
  );

  fs.writeFileSync(
    path.join(fullConsumer, "tsconfig.nodenext.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["smoke.ts"],
    }),
  );
  fs.writeFileSync(
    path.join(fullConsumer, "tsconfig.bundler.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "esnext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["smoke.ts"],
    }),
  );

  const tscBin = path.join(fullNm, "typescript/bin/tsc");
  run(process.execPath, ["smoke.mjs"], fullConsumer);
  run(process.execPath, ["smoke.cjs"], fullConsumer);
  run(process.execPath, [tscBin, "-p", "tsconfig.nodenext.json"], fullConsumer);
  run(process.execPath, [tscBin, "-p", "tsconfig.bundler.json"], fullConsumer);

  // PGlite-only consumer (no pg, no @types/pg)
  const pgliteOnly = path.join(tmpDir, "consumer-pglite-only");
  const pgliteNm = path.join(pgliteOnly, "node_modules");
  fs.mkdirSync(path.join(pgliteNm, "natalia"), { recursive: true });
  fs.mkdirSync(path.join(pgliteNm, "natalia-postgres"), { recursive: true });
  fs.mkdirSync(path.join(pgliteNm, "@types"), { recursive: true });
  run("tar", ["-xzf", coreTgz, "--strip-components=1", "-C", path.join(pgliteNm, "natalia")], tmpDir);
  run(
    "tar",
    ["-xzf", pgTgz, "--strip-components=1", "-C", path.join(pgliteNm, "natalia-postgres")],
    tmpDir,
  );
  for (const [name, target] of [
    ["kysely", path.join(repoRoot, "packages/natalia-postgres/node_modules/kysely")],
    ["zod", path.join(repoRoot, "packages/natalia/node_modules/zod")],
    ["@types/node", path.join(repoRoot, "node_modules/@types/node")],
    ["typescript", path.join(repoRoot, "node_modules/typescript")],
  ]) {
    fs.symlinkSync(fs.realpathSync(target), path.join(pgliteNm, name));
  }
  fs.writeFileSync(
    path.join(pgliteOnly, "package.json"),
    JSON.stringify({ name: "consumer-pglite-only", private: true, type: "module" }),
  );
  fs.writeFileSync(
    path.join(pgliteOnly, "check.ts"),
    `import { WorkflowEngine } from "natalia";
import { createPgliteDriver, type PgliteDatabaseLike } from "natalia-postgres/pglite";
const driver = createPgliteDriver({ db: {} as PgliteDatabaseLike });
const engine = new WorkflowEngine({ driver, workflows: {} });
void engine;
`,
  );
  fs.writeFileSync(
    path.join(pgliteOnly, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["check.ts"],
    }),
  );
  run(
    process.execPath,
    [path.join(pgliteNm, "typescript/bin/tsc"), "-p", "tsconfig.json"],
    pgliteOnly,
  );
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createPgliteDriver } from "natalia-postgres/pglite"; if (typeof createPgliteDriver !== "function") process.exit(1);`,
    ],
    pgliteOnly,
  );

  process.stdout.write("Package tarball smoke checks passed (ESM, CJS, nodenext, bundler, pglite-only).\n");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
