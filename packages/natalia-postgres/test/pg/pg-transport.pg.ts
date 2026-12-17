import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, connect, type Socket } from "node:net";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { createPgTransport } from "../../src/pg-transport";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

/**
 * A TCP proxy to the test database that can cut a connection right after
 * forwarding a COMMIT, before the server's reply gets back: the client cannot
 * tell whether it committed.
 */
async function startCuttingProxy(): Promise<{
  readonly connectionString: string;
  cutAfterNextCommit(): void;
  dropNextCommit(): void;
  close(): Promise<void>;
}> {
  const target = new URL(CONNECTION_STRING);
  const sockets = new Set<Socket>();
  let mode: "none" | "cut_after" | "drop_before" = "none";
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    let cut = false;
    sockets.add(client).add(upstream);
    client.on("data", (chunk) => {
      if (cut) return;
      if (mode === "drop_before" && chunk.includes("COMMIT")) {
        mode = "none";
        cut = true;
        // Drop both sides without forwarding COMMIT so the server aborts the
        // transaction while the client sees a connection loss during COMMIT.
        upstream.destroy();
        client.destroy();
        return;
      }
      upstream.write(chunk);
      if (mode === "cut_after" && chunk.includes("COMMIT")) {
        mode = "none";
        cut = true;
        // Let the server process the COMMIT before the client is cut off.
        setTimeout(() => client.destroy(), 200);
      }
    });
    upstream.on("data", (chunk) => {
      if (!cut) client.write(chunk);
    });
    for (const socket of [client, upstream]) {
      socket.on("error", () => undefined);
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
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
    cutAfterNextCommit() {
      mode = "cut_after";
    },
    dropNextCommit() {
      mode = "drop_before";
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A table of its own for one test, dropped afterwards. */
async function withTable(
  admin: Pool,
  body: (table: string) => Promise<void>,
): Promise<void> {
  const table = `nt_transport_${randomUUID().slice(0, 8)}`;
  await admin.query(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);
  try {
    await body(table);
  } finally {
    await admin.query(`DROP TABLE IF EXISTS ${table}`);
  }
}

describe("pg transport: one connection, committed in batches", () => {
  it("commits operations waiting together in one transaction, each failing on its own", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({ connection: CONNECTION_STRING });
    try {
      await withTable(admin, async (table) => {
        // Every fifth operation fails in the database, and every seventh from
        // its own code, each after writing a row.
        const fails = (i: number) => i % 5 === 0 || i % 7 === 3;
        const runs = new Map<number, number>();
        const outcomes = await Promise.allSettled(
          Array.from({ length: 20 }, (_, i) =>
            transport.transaction(async (_raw, tx) => {
              runs.set(i, (runs.get(i) ?? 0) + 1);
              await tx.query(`INSERT INTO ${table} (id) VALUES ($1)`, [String(i)]);
              if (i % 5 === 0) await tx.query("SELECT 1 / 0");
              if (i % 7 === 3) throw new Error(`operation ${i} gave up`);
              const res = await tx.query<{ xid: string }>(
                "SELECT pg_current_xact_id()::text AS xid",
              );
              return res.rows[0]!.xid;
            }),
          ),
        );
        const failed = outcomes.flatMap((o, i) => (o.status === "rejected" ? [i] : []));
        assert.deepEqual(failed, [0, 3, 5, 10, 15, 17]);
        for (const i of failed) {
          const outcome = outcomes[i];
          assert.ok(outcome?.status === "rejected");
          if (i % 5 === 0) assert.equal((outcome.reason as { code?: string }).code, "22012");
          else assert.equal((outcome.reason as Error).message, `operation ${i} gave up`);
          // Once in a batch, then once alone.
          assert.equal(runs.get(i), 2, `operation ${i} ran ${runs.get(i)} times`);
        }
        const xids = new Set(
          outcomes.flatMap((o) => (o.status === "fulfilled" ? [o.value] : [])),
        );
        assert.ok(xids.size < 14, `operations shared transactions (${xids.size} for 14)`);

        const rows = await admin.query<{ id: string }>(`SELECT id FROM ${table}`);
        assert.deepEqual(
          rows.rows.map((r) => Number(r.id)).sort((a, b) => a - b),
          Array.from({ length: 20 }, (_, i) => i).filter((i) => !fails(i)),
        );
      });
    } finally {
      await transport.close();
      await admin.end();
    }
  });

  it("rejects a database call made from inside an operation", async () => {
    const transport = createPgTransport({ connection: CONNECTION_STRING });
    try {
      await assert.rejects(
        transport.transaction(async () => {
          await transport.query("SELECT 1");
        }),
        /from inside another one on the same connection/,
      );
      assert.deepEqual((await transport.query("SELECT 1 AS one")).rows, [{ one: 1 }]);
    } finally {
      await transport.close();
    }
  });

  it("runs a batch again on a new connection when the connection is lost before it commits", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({ connection: CONNECTION_STRING });
    try {
      await withTable(admin, async (table) => {
        let runs = 0;
        const pids: number[] = [];
        const result = await transport.transaction(async (_raw, tx) => {
          runs += 1;
          const pid = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          pids.push(pid.rows[0]!.pid);
          await tx.query(`INSERT INTO ${table} (id) VALUES ('x')`);
          if (runs === 1) {
            await admin.query("SELECT pg_terminate_backend($1)", [pids[0]]);
            await tx.query("SELECT 1");
          }
          return "done";
        });
        assert.equal(result, "done");
        assert.equal(runs, 2);
        assert.notEqual(pids[0], pids[1]);
        const rows = await admin.query(`SELECT id FROM ${table}`);
        assert.equal(rows.rowCount, 1);
      });
    } finally {
      await transport.close();
      await admin.end();
    }
  });

  it("keeps the results of a batch whose connection was lost while it committed, if it committed", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const proxy = await startCuttingProxy();
    const transport = createPgTransport({ connection: proxy.connectionString });
    try {
      await withTable(admin, async (table) => {
        const pid = async () =>
          (await transport.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        const before = await pid();
        let runs = 0;
        proxy.cutAfterNextCommit();
        const result = await transport.transaction(async (_raw, tx) => {
          runs += 1;
          await tx.query(`INSERT INTO ${table} (id) VALUES ('x')`);
          return "inserted";
        });
        assert.equal(result, "inserted");
        assert.equal(runs, 1, "the committed batch was not run again");
        assert.notEqual(await pid(), before, "the connection was cut");
        const rows = await admin.query(`SELECT id FROM ${table}`);
        assert.equal(rows.rowCount, 1);
      });
    } finally {
      await transport.close();
      await proxy.close();
      await admin.end();
    }
  });

  it("runs operator reads on a read-only pool of their own, off the driver's connection", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({ connection: CONNECTION_STRING });
    try {
      await withTable(admin, async (table) => {
        const slowRead = transport.reader.query("SELECT pg_sleep(1)");
        const startedAt = Date.now();
        await transport.query("SELECT 1");
        assert.ok(Date.now() - startedAt < 500, "the driver's work went ahead of the slow read");
        await slowRead;

        await assert.rejects(
          transport.reader.query(`INSERT INTO ${table} (id) VALUES ('read')`),
          (err: { code?: string }) => err.code === "25006",
        );
        await transport.session(async (_raw, tx) => {
          await tx.query(`INSERT INTO ${table} (id) VALUES ('session')`);
        });
        const rows = await admin.query<{ id: string }>(`SELECT id FROM ${table}`);
        assert.deepEqual(rows.rows, [{ id: "session" }]);
      });
    } finally {
      await transport.close();
      await admin.end();
    }
  });

  it("prepares repeated hot queries on the second execution without preparing one-off queries", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({
      connection: CONNECTION_STRING,
      operator: { max: 1 },
    });
    try {
      const hotDriverSql = "SELECT $1::int + 10 AS v";
      const oneOffDriverSql = "SELECT $1::int + 99 AS v";
      assert.deepEqual((await transport.query<{ v: number }>(oneOffDriverSql, [1])).rows, [{ v: 100 }]);
      assert.deepEqual((await transport.query<{ v: number }>(hotDriverSql, [1])).rows, [{ v: 11 }]);
      assert.deepEqual((await transport.query<{ v: number }>(hotDriverSql, [2])).rows, [{ v: 12 }]);
      const driverPrepared = await transport.query<{ name: string; statement: string }>(
        "SELECT name, statement FROM pg_prepared_statements WHERE name LIKE 'nt_%'",
      );
      assert.ok(
        driverPrepared.rows.some((r) => r.statement === hotDriverSql),
        "expected hot driver query to be prepared after second execution",
      );
      assert.ok(
        !driverPrepared.rows.some((r) => r.statement === oneOffDriverSql),
        "expected one-off driver query not to be prepared",
      );

      const hotReadSql = "SELECT $1::int * 2 AS v";
      const oneOffReadSql = "SELECT $1::int * 3 AS v";
      assert.deepEqual((await transport.reader.query<{ v: number }>(oneOffReadSql, [2])).rows, [{ v: 6 }]);
      assert.deepEqual((await transport.reader.query<{ v: number }>(hotReadSql, [2])).rows, [{ v: 4 }]);
      assert.deepEqual((await transport.reader.query<{ v: number }>(hotReadSql, [3])).rows, [{ v: 6 }]);
      const readPrepared = await transport.reader.query<{ name: string; statement: string }>(
        "SELECT name, statement FROM pg_prepared_statements WHERE name LIKE 'nt_r_%'",
      );
      assert.ok(
        readPrepared.rows.some((r) => r.statement === hotReadSql),
        "expected hot reader query to be prepared after second execution",
      );
      assert.ok(
        !readPrepared.rows.some((r) => r.statement === oneOffReadSql),
        "expected one-off reader query not to be prepared",
      );
    } finally {
      await transport.close();
      await admin.end();
    }
  });

  it("retries an in-doubt batch when the dropped COMMIT actually aborted on the server", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const proxy = await startCuttingProxy();
    const transport = createPgTransport({ connection: proxy.connectionString });
    try {
      await withTable(admin, async (table) => {
        let runs = 0;
        proxy.dropNextCommit();
        const result = await transport.transaction(async (_raw, tx) => {
          runs += 1;
          await tx.query(`INSERT INTO ${table} (id) VALUES ('retried')`);
          return `run-${runs}`;
        });
        assert.equal(result, "run-2");
        assert.equal(runs, 2, "aborted in-doubt batch must be retried once");
        const rows = await admin.query<{ id: string }>(`SELECT id FROM ${table}`);
        assert.deepEqual(rows.rows, [{ id: "retried" }]);
      });
    } finally {
      await transport.close();
      await proxy.close();
      await admin.end();
    }
  });

  it("retries an operation that hits lock_timeout without losing sibling operations in the batch", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({
      connection: CONNECTION_STRING,
      lockTimeoutMs: 120,
    });
    try {
      await withTable(admin, async (table) => {
        await admin.query(`INSERT INTO ${table} (id) VALUES ('locked')`);
        const blocker = await admin.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(`SELECT id FROM ${table} WHERE id = 'locked' FOR UPDATE`);

          let contendedRuns = 0;
          const releaseTimer = setTimeout(() => {
            void blocker.query("ROLLBACK").catch(() => undefined);
          }, 180);

          const [contended, sibling] = await Promise.all([
            transport.transaction(async (_raw, tx) => {
              contendedRuns += 1;
              await tx.query(`DELETE FROM ${table} WHERE id = 'locked'`);
              return "unlocked";
            }),
            transport.transaction(async (_raw, tx) => {
              await tx.query(`INSERT INTO ${table} (id) VALUES ('sibling')`);
              return "sibling-ok";
            }),
          ]);
          clearTimeout(releaseTimer);

          assert.equal(contended, "unlocked");
          assert.equal(sibling, "sibling-ok");
          assert.ok(contendedRuns >= 2, `expected lock retry, got ${contendedRuns} run(s)`);

          const rows = await admin.query<{ id: string }>(`SELECT id FROM ${table}`);
          assert.deepEqual(rows.rows, [{ id: "sibling" }]);
        } finally {
          await blocker.query("ROLLBACK").catch(() => undefined);
          blocker.release();
        }
      });
    } finally {
      await transport.close();
      await admin.end();
    }
  });

  it("re-prepares hot queries cleanly after driver and operator pool backends are terminated", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({
      connection: CONNECTION_STRING,
      operator: { max: 1 },
    });
    try {
      const hotDriverSql = "SELECT $1::int + 42 AS v";
      const hotReadSql = "SELECT $1::int * 3 AS v";

      // Warm up both caches (2 hits => prepared).
      assert.deepEqual((await transport.query<{ v: number }>(hotDriverSql, [1])).rows, [{ v: 43 }]);
      assert.deepEqual((await transport.query<{ v: number }>(hotDriverSql, [2])).rows, [{ v: 44 }]);
      assert.deepEqual((await transport.reader.query<{ v: number }>(hotReadSql, [2])).rows, [{ v: 6 }]);
      assert.deepEqual((await transport.reader.query<{ v: number }>(hotReadSql, [3])).rows, [{ v: 9 }]);

      const driverPid = (
        await transport.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0]!.pid;
      const readerPid = (
        await transport.reader.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0]!.pid;

      await admin.query("SELECT pg_terminate_backend($1)", [driverPid]);
      await admin.query("SELECT pg_terminate_backend($1)", [readerPid]);
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Driver connection reconnects with a fresh prepared-statement cache.
      assert.deepEqual((await transport.query<{ v: number }>(hotDriverSql, [3])).rows, [{ v: 45 }]);
      assert.deepEqual((await transport.query<{ v: number }>(hotDriverSql, [4])).rows, [{ v: 46 }]);
      const newDriverPid = (
        await transport.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0]!.pid;
      assert.notEqual(newDriverPid, driverPid);

      // Operator pool replaces the terminated client and re-parses the named statement.
      let readVal: number | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await transport.reader.query<{ v: number }>(hotReadSql, [5]);
          readVal = r.rows[0]?.v;
          break;
        } catch {
          // If the dead idle socket errored on checkout, the next call gets a fresh client.
        }
      }
      assert.equal(readVal, 15);
      const newReaderPid = (
        await transport.reader.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0]!.pid;
      assert.notEqual(newReaderPid, readerPid);
    } finally {
      await transport.close();
      await admin.end();
    }
  });

  it("concurrent listen() callers on the same channel wait until LISTEN completes on the server", async () => {
    const admin = new Pool({ connectionString: CONNECTION_STRING });
    const transport = createPgTransport({ connection: CONNECTION_STRING });
    const channel = `nt_listen_race_${randomUUID().slice(0, 8)}`;
    try {
      // Keep the driver connection busy briefly so the first LISTEN is queued.
      const busy = transport.query("SELECT pg_sleep(0.08)");
      const got1: string[] = [];
      const got2: string[] = [];

      const p1 = transport.listen(channel, (payload) => got1.push(payload));
      const p2 = transport.listen(channel, (payload) => got2.push(payload));
      busy.catch(() => undefined);
      p1.catch(() => undefined);

      // As soon as the second subscriber's listen() resolves, LISTEN must
      // already be active on Postgres so an immediate NOTIFY is never dropped.
      const unsub2 = await p2;
      await admin.query("SELECT pg_notify($1, $2)", [channel, "ping"]);
      const unsub1 = await p1;
      await busy;

      const deadline = Date.now() + 2000;
      while (got2.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(got2, ["ping"]);
      assert.deepEqual(got1, ["ping"]);

      await unsub1();
      await unsub2();
    } finally {
      await transport.close();
      await admin.end();
    }
  });
});
