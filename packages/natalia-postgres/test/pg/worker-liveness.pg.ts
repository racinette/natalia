import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "natalia";
import { createPostgresDriver } from "../../src";
import { workerLockNamespace } from "../../src/workers";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_pg_${prefix}_${randomUUID().slice(0, 8)}`;
}

/**
 * A TCP proxy to the test database whose traffic can be frozen in both
 * directions, as a network partition would: nothing is closed, nothing gets
 * through.
 */
async function startFreezableProxy(): Promise<{
  readonly connectionString: string;
  freeze(): void;
  close(): Promise<void>;
}> {
  const target = new URL(CONNECTION_STRING);
  const sockets = new Set<Socket>();
  let frozen = false;
  const server: Server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on("data", (chunk) => {
        if (!frozen) to.write(chunk);
      });
      from.on("error", () => undefined);
      from.on("close", () => {
        sockets.delete(from);
        if (!frozen) to.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const proxied = new URL(CONNECTION_STRING);
  proxied.hostname = "127.0.0.1";
  proxied.port = String(address.port);
  return {
    connectionString: proxied.toString(),
    freeze() {
      frozen = true;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A workflow with one step: its first attempt runs until it is aborted, and
 * any later attempt returns at once. Records when each happened.
 */
function holdingWorkflow(name: string) {
  const log = {
    firstStarted: Promise.withResolvers<void>(),
    firstAbortedAt: null as number | null,
    laterStartedAt: [] as number[],
  };
  let attempts = 0;
  const hold = defineStep({
    name: `${name}-hold`,
    args: z.undefined(),
    result: z.number(),
    async execute({ signal }) {
      attempts += 1;
      if (attempts > 1) {
        log.laterStartedAt.push(Date.now());
        return attempts;
      }
      log.firstStarted.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      log.firstAbortedAt = Date.now();
      throw new Error("aborted");
    },
  });
  const workflow = defineWorkflow({
    name,
    args: z.object({ id: z.string() }),
    metadata: z.undefined(),
    result: z.number(),
    identity: {
      schema: z.object({ id: z.string() }),
      deriveIdentity: ({ args }) => ({ id: args.id }),
      deriveIdempotencyKey: ({ id }) => `${name}:${id}`,
    },
    steps: { hold },
    async execute(ctx) {
      return ctx.steps.hold(undefined);
    },
  });
  return { workflow, log };
}

describe("Worker liveness on PostgreSQL", () => {
  it("an engine whose lock session is ended stops its step, and the workflow finishes under a new registration", async () => {
    const schemaName = uniqueSchema("lost");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const pool = new Pool({ connectionString: CONNECTION_STRING });
    const { workflow, log } = holdingWorkflow("pg-live-lost");
    const driver = createPostgresDriver({ pool, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: { workflow },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 200 },
    });
    await engine.start();
    try {
      await engine.workflows.workflow.start({ id: "a" }, { metadata: undefined });
      await log.firstStarted.promise;
      const firstWorker = engine.executorId;

      const ended = await adminPool.query<{ ended: boolean }>(
        `SELECT pg_terminate_backend(l.pid) AS ended
         FROM pg_locks l
         JOIN "${schemaName}".natalia_workers w ON l.objid = w.lock_key::oid
         WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
           AND l.classid = $1::oid AND w.id = $2::text`,
        [workerLockNamespace(schemaName), firstWorker],
      );
      assert.deepEqual(ended.rows, [{ ended: true }]);

      const result = await engine.workflows.workflow
        .get({ id: "a" })
        .wait({ signal: AbortSignal.timeout(10_000) });
      assert.deepEqual(result, { ok: true, status: "completed", data: 2 });
      assert.ok(log.firstAbortedAt !== null, "the first attempt was aborted");
      assert.ok(log.firstAbortedAt <= log.laterStartedAt[0]!);
      assert.notEqual(engine.executorId, firstWorker);
      // The lost registration is reaped on a later fallback pass.
      const deadline = Date.now() + 5000;
      let registered: string[] = [];
      while (Date.now() < deadline) {
        const workers = await adminPool.query<{ id: string }>(
          `SELECT id FROM "${schemaName}".natalia_workers`,
        );
        registered = workers.rows.map((row) => row.id);
        if (registered.length === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(registered, [engine.executorId]);
    } finally {
      await engine.shutdown();
      await driver.close();
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("an engine cut off from the database stops its step before a peer takes the workflow over", async () => {
    const schemaName = uniqueSchema("fence");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const proxy = await startFreezableProxy();
    const poolA = new Pool({ connectionString: proxy.connectionString });
    // Clients of the frozen pool fail when the proxy goes away.
    poolA.on("error", () => undefined);
    const poolB = new Pool({ connectionString: CONNECTION_STRING });
    const { workflow, log } = holdingWorkflow("pg-live-fence");
    const driverA = createPostgresDriver({
      pool: poolA,
      schemaName,
      liveness: { timeoutMs: 3000 },
    });
    const driverB = createPostgresDriver({ pool: poolB, schemaName });
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { workflow },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 200 },
    });
    await engineA.start();
    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { workflow },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 200 },
    });
    try {
      await engineA.workflows.workflow.start({ id: "a" }, { metadata: undefined });
      await log.firstStarted.promise;
      await engineB.start();
      const frozenAt = Date.now();
      proxy.freeze();

      const result = await engineB.workflows.workflow
        .get({ id: "a" })
        .wait({ signal: AbortSignal.timeout(15_000) });
      assert.deepEqual(result, { ok: true, status: "completed", data: 2 });
      assert.ok(log.firstAbortedAt !== null, "the cut-off engine stopped its step");
      assert.ok(
        log.firstAbortedAt < log.laterStartedAt[0]!,
        "the cut-off engine stopped before the peer started the step again",
      );
      // The server ended the session no sooner than the liveness timeout.
      assert.ok(log.laterStartedAt[0]! - frozenAt >= 2000);
    } finally {
      await proxy.close();
      await Promise.allSettled([engineA.shutdown(), engineB.shutdown()]);
      await Promise.allSettled([driverA.close(), driverB.close()]);
      await Promise.allSettled([poolA.end(), poolB.end()]);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
