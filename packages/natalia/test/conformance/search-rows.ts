import assert from "node:assert/strict";
import {
  and,
  eq,
  gt,
  gte,
  in_,
  isNull,
  lt,
  lte,
  ne,
  not,
  notIn,
  or,
  whereTrue,
  type FieldRef,
} from "../../src/search";
import { scenarios, type ConformanceTarget } from "./harness";
import {
  NEVER_DUE,
  createSearchEngine,
  keySetWhere,
  keysWhere,
  withCatalog,
  withOutcomes,
  type CatalogWhere,
} from "./search-fixtures";

export function searchRowScenarios(target: ConformanceTarget): void {
  scenarios(target, "Search: predicates on row columns", (scenario) => {
    scenario("eq and in_ find workflows by id", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const idOf = async (key: string) => {
          const row = await engine.workflows.catalog
            .get({ key })
            .fetchRow({ fields: { id: true } });
          assert.ok(row);
          return row.id;
        };
        const a = await idOf("a");
        const d = await idOf("d");
        assert.notEqual(a, d);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.id, a)), ["a"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.id, [a, d])), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.id, [a, d])), ["b", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.id, a)), ["b", "c", "d"]);
      });
    });

    scenario("eq, in_ and range comparisons find workflows by idempotency key", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.idempotencyKey, "conf-search-catalog:b")),
          ["b"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            in_(w.idempotencyKey, ["conf-search-catalog:b", "conf-search-catalog:c", "nope"]),
          ),
          ["b", "c"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => gt(w.idempotencyKey, "conf-search-catalog:b")),
          ["c", "d"],
        );
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.idempotencyKey)), []);
      });
    });

    scenario("scalar text range comparisons and sorts order by code unit, not by locale", async (driver) => {
      const engine = createSearchEngine(driver);
      await engine.start();
      try {
        // Code-unit order: "10" < "Banana" < "apple" < "b" < "cherry"
        for (const key of ["apple", "Banana", "cherry", "10"]) {
          await engine.workflows.catalog.start(
            { key, name: key, amount: 0 },
            { metadata: { region: "eu" }, delay: NEVER_DUE },
          );
        }
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "idempotencyKey", direction: "asc" }] }),
          ["10", "Banana", "apple", "cherry"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "idempotencyKey", direction: "desc" }] }),
          ["cherry", "apple", "Banana", "10"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => gte(w.idempotencyKey, "conf-search-catalog:b")),
          ["cherry"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => lt(w.idempotencyKey, "conf-search-catalog:a")),
          ["10", "Banana"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => gt(w.idempotencyKey, "conf-search-catalog:Banana")),
          ["apple", "cherry"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => lte(w.idempotencyKey, "conf-search-catalog:10")),
          ["10"],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("predicates on definitionName and the boolean columns match root workflows", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const all = ["a", "b", "c", "d"];
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.definitionName, "conf-search-catalog")), all);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.definitionName, "conf-search-catalog")), []);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.attached, false)), all);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.attached, true)), []);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.isCompensation, false)), all);
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.compensationStepName)), all);
      });
    });

    scenario("a workflow is found by the exact createdAt read from its row", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const row = await engine.workflows.catalog.get({ key: "b" }).fetchRow();
        assert.ok(row);
        const createdAt = row.createdAt;
        assert.ok(createdAt instanceof Date);
        assert.ok((await keySetWhere(engine, (w) => eq(w.createdAt, createdAt))).includes("b"));
        assert.ok((await keySetWhere(engine, (w) => gte(w.createdAt, createdAt))).includes("b"));
        assert.ok((await keySetWhere(engine, (w) => lte(w.createdAt, createdAt))).includes("b"));
        assert.ok(!(await keySetWhere(engine, (w) => gt(w.createdAt, createdAt))).includes("b"));
        assert.ok(!(await keySetWhere(engine, (w) => lt(w.createdAt, createdAt))).includes("b"));
        assert.ok(!(await keySetWhere(engine, (w) => ne(w.createdAt, createdAt))).includes("b"));
      });
    });

    scenario("range comparisons on createdAt bound rows by time", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const all = ["a", "b", "c", "d"];
        const past = new Date(Date.now() - 3_600_000);
        const future = new Date(Date.now() + 3_600_000);
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.createdAt, past)), all);
        assert.deepEqual(await keySetWhere(engine, (w) => lt(w.createdAt, future)), all);
        assert.deepEqual(await keySetWhere(engine, (w) => gte(w.createdAt, future)), []);
        assert.deepEqual(await keySetWhere(engine, (w) => lte(w.createdAt, past)), []);
        assert.deepEqual(
          await keySetWhere(engine, (w) => and(gt(w.createdAt, past), lt(w.createdAt, future))),
          all,
        );
      });
    });

    scenario("timestamps that are not set yet are null", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const all = ["a", "b", "c", "d"];
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.startedAt)), all);
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.completedAt)), all);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.completedAt, null)), []);
        assert.deepEqual(await keySetWhere(engine, (w) => lt(w.completedAt, new Date())), []);
        assert.deepEqual(await keySetWhere(engine, (w) => not(lt(w.completedAt, new Date()))), all);
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.createdAt as FieldRef<Date | null>)), []);
      });
    });

    scenario("workflows that have not run are pending", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const all = ["a", "b", "c", "d"];
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "pending")), all);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.status, ["running", "completed"])), []);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.status, ["pending", "completed"])), all);
      });
    });
  });

  scenarios(target, "Search: running and settled workflows", (scenario) => {
    scenario("eq on status finds workflows in each state", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "completed")), ["done1", "done2"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "failed")), ["failed"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "halted")), ["halted"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "running")), ["waiting"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "pending")), []);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "terminated")), []);
      });
    });

    scenario("a status filter can span running and settled workflows", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => in_(w.status, ["running", "completed"])),
          ["done1", "done2", "waiting"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => or(eq(w.status, "halted"), eq(w.status, "failed"))),
          ["failed", "halted"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => in_(w.status, ["running", "halted"])),
          ["halted", "waiting"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => in_(w.status, ["completed", "failed", "terminated"])),
          ["done1", "done2", "failed"],
        );
      });
    });

    scenario("negated status filters match every other state", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => ne(w.status, "completed")),
          ["failed", "halted", "waiting"],
        );
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.status, [])), []);
        assert.deepEqual(
          await keySetWhere(engine, (w) => not(eq(w.status, "running"))),
          ["done1", "done2", "failed", "halted"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => notIn(w.status, ["running", "completed"])),
          ["failed", "halted"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => not(in_(w.status, ["failed", "halted"]))),
          ["done1", "done2", "waiting"],
        );
      });
    });

    scenario("status filters combine with JSON predicates across running and settled workflows", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.metadata.region, "eu")),
          ["done1", "failed", "waiting"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            and(in_(w.status, ["running", "completed"]), eq(w.metadata.region, "eu")),
          ),
          ["done1", "waiting"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => or(eq(w.status, "running"), eq(w.args.name, "two"))),
          ["done2", "waiting"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            and(eq(w.status, "completed"), or(eq(w.status, "running"), gt(w.args.amount, 1))),
          ),
          ["done2"],
        );
      });
    });

    scenario("predicates on result paths match only workflows that produced a result", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.result.label, "done:done1")), ["done1"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gte(w.result.total, 2)), ["done1", "done2"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.result.total, 2)), ["done2"]);
        assert.deepEqual(
          await keySetWhere(engine, (w) => ne(w.result.label, "done:done1")),
          ["done2", "failed", "halted", "waiting"],
        );
      });
    });

    scenario("isNull on result matches workflows without a result", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const where: CatalogWhere = (w) =>
          isNull(w.result);
        assert.deepEqual(await keySetWhere(engine, where), ["failed", "halted", "waiting"]);
      });
    });

    scenario("isNull on error matches workflows that did not fail", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const where: CatalogWhere = (w) =>
          isNull(w.error);
        assert.deepEqual(await keySetWhere(engine, where), ["done1", "done2", "halted", "waiting"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.error.message, "rejected")), ["failed"]);
      });
    });

    scenario("lifecycle timestamps are set only for the matching outcome", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const past = new Date(Date.now() - 3_600_000);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.completedAt, null)), ["done1", "done2"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.completedAt, past)), ["done1", "done2"]);
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.completedAt)), ["failed", "halted", "waiting"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.failedAt, null)), ["failed"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.terminatedAt, null)), []);
        assert.deepEqual(
          await keySetWhere(engine, (w) => ne(w.startedAt, null)),
          ["done1", "done2", "failed", "halted", "waiting"],
        );
      });
    });

    scenario("sort and limit apply across running and settled workflows together", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "args.amount", direction: "asc" }] }),
          ["done1", "done2", "failed", "halted", "waiting"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [{ path: "args.amount", direction: "desc" }],
            limit: 2,
          }),
          ["waiting", "halted"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [{ path: "args.amount", direction: "asc" }],
            limit: 2,
          }),
          ["done1", "done2"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [
              { path: "metadata.region", direction: "desc" },
              { path: "args.amount", direction: "desc" },
            ],
          }),
          ["halted", "done2", "waiting", "failed", "done1"],
        );
        // Result is null for unsettled workflows: they sort last.
        assert.deepEqual(
          (
            await keysWhere(engine, whereTrue, {
              sort: [{ path: "result.total", direction: "desc" }],
            })
          ).slice(0, 2),
          ["done2", "done1"],
        );
      });
    });

    scenario("a handle returned by find operates on the workflow it found", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const [running] = await engine.workflows.catalog.find((w) => eq(w.status, "running"));
        assert.ok(running);
        assert.equal(running.idempotencyKey, "conf-search-catalog:waiting");
        assert.equal(
          running.id,
          (await running.fetchRow({ fields: { id: true } }))?.id,
        );
        assert.deepEqual(await running.channels.go.send({}), { ok: true, status: "sent" });
        assert.deepEqual(await running.wait({ signal: AbortSignal.timeout(5000) }), {
          ok: true,
          status: "completed",
          data: { total: 10, label: "done:waiting" },
        });
        assert.equal(await engine.workflows.catalog.count((w) => eq(w.status, "running")), 0);
        assert.equal(await engine.workflows.catalog.count((w) => eq(w.status, "completed")), 3);
      });
    });

    scenario("a terminated workflow is found by status and terminatedAt", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const handle = engine.workflows.catalog.get({ key: "waiting" });
        assert.deepEqual(await handle.sigkill(), { status: "terminated" });
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.status, "terminated")), ["waiting"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.terminatedAt, null)), ["waiting"]);
        assert.deepEqual(
          await keySetWhere(engine, (w) => in_(w.status, ["terminated", "halted"])),
          ["halted", "waiting"],
        );
      });
    });
  });
}
