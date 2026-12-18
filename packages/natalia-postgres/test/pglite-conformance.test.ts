import { after, describe } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { runDriverConformance } from "../../natalia/test/conformance";
import { createPgliteDriver } from "../src/pglite";

// One database for the whole run; each scenario gets its own schema.
const db = new PGlite();
let schemaCount = 0;

describe("Driver conformance", () => {
  after(() => db.close());

  runDriverConformance({
    name: "pglite",
    createDriver: async (options) =>
      createPgliteDriver({
        db,
        schemaName: `conformance_${++schemaCount}`,
        clock: options?.clock,
        retention: options?.retention,
      }),
  });
});
