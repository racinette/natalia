import { randomUUID } from "node:crypto";
import { after, describe } from "node:test";
import { Pool } from "pg";
import { runDriverConformance } from "../../../natalia/test/conformance";
import { createPostgresDriver } from "../../src";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

// One pool for the whole run; each scenario gets its own schema, dropped at the end.
const pool = new Pool({ connectionString: CONNECTION_STRING, max: 20 });
const runId = randomUUID().slice(0, 8);
let schemaCount = 0;
const openSchemas = new Set<string>();

// The pool keeps the process alive, so it is closed when the suite ends.
describe("Driver conformance", () => {
  after(async () => {
    try {
      for (const schema of [...openSchemas]) {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        openSchemas.delete(schema);
      }
    } finally {
      await pool.end();
    }
  });

  runDriverConformance({
    name: "postgres",
    createDriver: async (options) => {
      const schemaName = `conformance_${runId}_${++schemaCount}`;
      openSchemas.add(schemaName);
      const driver = createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        clock: options?.clock,
        retention: options?.retention,
        gc: { intervalSeconds: null },
        reconcileIntervalMs: null,
      });
      return {
        ...driver,
        async close() {
          try {
            await driver.close();
          } finally {
            if (openSchemas.delete(schemaName)) {
              await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
            }
          }
        },
      };
    },
  });
});
