import assert from "node:assert/strict";
import {
  asc,
  desc,
  eq,
  in_,
  isMissing,
  not,
  whereTrue,
} from "../../src/search";
import { scenarios, type ConformanceTarget } from "./harness";
import {
  NEVER_DUE,
  createSearchEngine,
  keySetWhere,
  keysWhere,
  withCatalog,
  withOutcomes,
} from "./search-fixtures";

export function searchResultScenarios(target: ConformanceTarget): void {
  scenarios(target, "Search: sort and limit", (scenario) => {
    scenario("sorts by a JSON number numerically, ascending and descending", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "args.amount", direction: "asc" }] }),
          ["d", "a", "b", "c"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "args.amount", direction: "desc" }] }),
          ["c", "b", "a", "d"],
        );
        // 100 sorts after 20 and 3: numbers are not compared as text.
        assert.deepEqual(
          await keysWhere(engine, (w) => not(isMissing(w.metadata.priority)), {
            sort: [{ path: "metadata.priority", direction: "asc" }],
          }),
          ["a", "b", "d"],
        );
      });
    });

    scenario("sorts by a JSON string in code unit order", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // "10" < "Banana" < "apple" < "cherry"
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "args.name", direction: "asc" }] }),
          ["d", "b", "a", "c"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "args.name", direction: "desc" }] }),
          ["c", "a", "b", "d"],
        );
      });
    });

    scenario("sorts by a JSON date chronologically", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, (w) => not(isMissing(w.args.shippedAt)), {
            sort: [{ path: "args.shippedAt", direction: "desc" }],
          }),
          ["b", "a"],
        );
        assert.deepEqual(
          await keysWhere(engine, (w) => not(isMissing(w.args.shippedAt)), {
            sort: [{ path: "args.shippedAt", direction: "asc" }],
          }),
          ["a", "b"],
        );
      });
    });

    scenario("sorts by a timestamp column with unset timestamps last", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        for (const direction of ["asc", "desc"] as const) {
          const rows = await engine.workflows.catalog.find({
            fields: { completedAt: true, createdAt: true },
            sort: [
              { path: "completedAt", direction },
              { path: "createdAt", direction },
            ],
          });
          const sign = direction === "asc" ? 1 : -1;
          const completed = rows.map((handle) => handle.row.completedAt);
          assert.deepEqual(
            completed.map((at) => at === null),
            [false, false, true, true, true],
          );
          assert.ok(sign * (completed[1]!.getTime() - completed[0]!.getTime()) >= 0);
          const created = rows.slice(2).map((handle) => handle.row.createdAt.getTime());
          assert.deepEqual(created, [...created].sort((a, b) => sign * (a - b)));
        }
      });
    });

    scenario("sorts by a text column", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "idempotencyKey", direction: "desc" }] }),
          ["d", "c", "b", "a"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: [{ path: "idempotencyKey", direction: "asc" }] }),
          ["a", "b", "c", "d"],
        );
      });
    });

    scenario("sorts null and missing values last in both directions", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // rank: a = 1, d = 0, b = null, c = missing. The key breaks the tie.
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [
              { path: "args.rank", direction: "asc" },
              { path: "args.key", direction: "asc" },
            ],
          }),
          ["d", "a", "b", "c"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [
              { path: "args.rank", direction: "desc" },
              { path: "args.key", direction: "asc" },
            ],
          }),
          ["a", "d", "b", "c"],
        );
      });
    });

    scenario("sorts by several keys in order of precedence", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [
              { path: "metadata.region", direction: "asc" },
              { path: "args.amount", direction: "desc" },
            ],
          }),
          ["c", "a", "b", "d"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [
              { path: "metadata.region", direction: "desc" },
              { path: "args.amount", direction: "asc" },
            ],
          }),
          ["d", "b", "a", "c"],
        );
      });
    });

    scenario("limit keeps the first rows of the sorted result", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [{ path: "args.amount", direction: "desc" }],
            limit: 2,
          }),
          ["c", "b"],
        );
        assert.deepEqual(
          await keysWhere(engine, (w) => eq(w.metadata.region, "eu"), {
            sort: [{ path: "args.amount", direction: "asc" }],
            limit: 1,
          }),
          ["a"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, {
            sort: [{ path: "args.amount", direction: "asc" }],
            limit: 50,
          }),
          ["d", "a", "b", "c"],
        );
      });
    });

    scenario("limit without sort caps the number of rows returned", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.equal((await engine.workflows.catalog.find({ limit: 3 })).length, 3);
        assert.equal((await engine.workflows.catalog.find(whereTrue, { limit: 1 })).length, 1);
        // `count` is not affected by a limit used elsewhere.
        assert.equal(await engine.workflows.catalog.count(), 4);
      });
    });

    scenario("limit caps rows drawn from running and settled workflows together", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        assert.equal((await engine.workflows.catalog.find({ limit: 2 })).length, 2);
        assert.equal((await engine.workflows.catalog.find({ limit: 4 })).length, 4);
        assert.equal((await engine.workflows.catalog.find({ limit: 9 })).length, 5);
      });
    });

    scenario("limit 0 returns no rows", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await engine.workflows.catalog.find({ limit: 0 }), []);
        assert.deepEqual(await keysWhere(engine, whereTrue, { limit: 0 }), []);
      });
    });

    scenario("asc and desc build sort entries from field refs", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const entries: { readonly path: string; readonly direction: string }[] = [];
        await engine.workflows.catalog.count((w) => {
          entries.push(asc(w.metadata.region), desc(w.args.amount), desc(w.createdAt));
          return true;
        });
        assert.deepEqual(entries, [
          { path: "metadata.region", direction: "asc" },
          { path: "args.amount", direction: "desc" },
          { path: "createdAt", direction: "desc" },
        ]);
      });
    });

    scenario("sort takes asc and desc entries from the row's scope", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: (w) => [asc(w.args.amount)] }),
          ["d", "a", "b", "c"],
        );
        assert.deepEqual(
          await keysWhere(engine, whereTrue, { sort: (w) => [desc(w.args.amount)] }),
          ["c", "b", "a", "d"],
        );
      });
    });
  });

  scenarios(target, "Search: projection and lookup", (scenario) => {
    scenario("fields projects exactly the requested columns onto handle.row", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const [handle] = await engine.workflows.catalog.find((w) => eq(w.args.key, "b"), {
          fields: { status: true, metadata: true, idempotencyKey: true },
        });
        assert.ok(handle);
        assert.deepEqual(handle.row, {
          status: "pending",
          metadata: { region: "sa", priority: 20 },
          idempotencyKey: "conf-search-catalog:b",
        });
      });
    });

    scenario("projected args keep null, omit missing keys and decode like the workflow sees them", async (driver) => {
      await withCatalog(driver, async (engine) => {
        const rows = await engine.workflows.catalog.find({
          fields: { args: true },
          sort: [{ path: "args.key", direction: "asc" }],
        });
        const [a, b, c] = rows.map((handle) => handle.row.args);
        assert.ok(a && b && c);
        assert.deepEqual(c, { key: "c", name: "cherry", amount: 25 });
        assert.equal(b.coupon, null);
        assert.equal(b.rank, null);
        assert.deepEqual(b.tags, []);
        assert.deepEqual(b.address, { city: "Lima", zip: null });
        assert.deepEqual(a.items, [
          { sku: "s1", qty: 1 },
          { sku: "s2", qty: 12 },
        ]);
        assert.deepEqual(a.shippedAt, new Date("2026-01-10T00:00:00.000Z"));
      });
    });

    scenario("fetchRow reads fresh state and leaves the prefetched row untouched", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const [handle] = await engine.workflows.catalog.find((w) => eq(w.status, "running"), {
          fields: { status: true, result: true },
        });
        assert.ok(handle);
        assert.deepEqual(handle.row, { status: "running", result: null });

        await handle.channels.go.send({});
        await handle.wait({ signal: AbortSignal.timeout(5000) });

        assert.deepEqual(await handle.fetchRow({ fields: { status: true, result: true } }), {
          status: "completed",
          result: { total: 10, label: "done:waiting" },
        });
        assert.equal((await handle.fetchRow())?.status, "completed");
        assert.deepEqual(handle.row, { status: "running", result: null });
      });
    });

    scenario("get builds a handle without reading storage", async (driver) => {
      const engine = createSearchEngine(driver);
      await engine.start();
      try {
        const handle = engine.workflows.catalog.get({ key: "nobody" });
        assert.equal(handle.idempotencyKey, "conf-search-catalog:nobody");
        assert.equal(await handle.fetchRow(), undefined);
        assert.equal(await handle.fetchRow({ fields: { status: true } }), undefined);
        assert.deepEqual(await handle.wait({ signal: AbortSignal.timeout(5000) }), {
          ok: false,
          status: "not_found",
        });
        assert.deepEqual(await handle.sigkill(), { status: "not_found" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("get by identity addresses the same workflow as the handle returned by start", async (driver) => {
      const engine = createSearchEngine(driver);
      await engine.start();
      try {
        const started = await engine.workflows.catalog.start(
          { key: "k1", name: "n", amount: 1 },
          { metadata: { region: "eu" }, delay: NEVER_DUE },
        );
        const handle = engine.workflows.catalog.get({ key: "k1" });
        assert.equal(handle.idempotencyKey, started.handle.idempotencyKey);
        const row = await handle.fetchRow({ fields: { id: true, idempotencyKey: true } });
        assert.deepEqual(row, { id: started.handle.id, idempotencyKey: "conf-search-catalog:k1" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a handle built by get has no id until its row is read", async (driver) => {
      const engine = createSearchEngine(driver);
      await engine.start();
      try {
        const started = await engine.workflows.catalog.start(
          { key: "k2", name: "n", amount: 1 },
          { metadata: { region: "eu" }, delay: NEVER_DUE },
        );
        const handle = engine.workflows.catalog.get({ key: "k2" });
        assert.equal("id" in handle, false);
        assert.deepEqual(await handle.fetchRow({ fields: { id: true } }), {
          id: started.handle.id,
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("the full row of a pending workflow has no outcome columns set", async (driver) => {
      const engine = createSearchEngine(driver);
      await engine.start();
      try {
        const before = Date.now();
        const { handle } = await engine.workflows.catalog.start(
          { key: "p", name: "n", amount: 1, coupon: null },
          { metadata: { region: "eu" }, delay: NEVER_DUE },
        );
        const row = await handle.fetchRow();
        assert.ok(row);
        const { createdAt, scheduledAt, ...rest } = row;
        assert.deepEqual(rest, {
          id: handle.id,
          definitionName: "conf-search-catalog",
          idempotencyKey: "conf-search-catalog:p",
          status: "pending",
          args: { key: "p", name: "n", amount: 1, coupon: null },
          result: null,
          metadata: { region: "eu" },
          error: null,
          attached: false,
          isCompensation: false,
          compensationStepName: null,
          startedAt: null,
          completedAt: null,
          failedAt: null,
          terminatedAt: null,
          deadlineAt: null,
        });
        assert.ok(createdAt instanceof Date);
        // Postgres stamps rows with the database clock; allow for skew.
        assert.ok(Math.abs(createdAt.getTime() - before) < 60_000);
        // Delayed by an hour: `scheduledAt` is when it becomes eligible.
        assert.ok(scheduledAt instanceof Date);
        assert.ok(
          Math.abs(
            scheduledAt.getTime() - createdAt.getTime() - NEVER_DUE * 1000,
          ) < 5_000,
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("fields projects outcome columns of settled workflows found by a query", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const settled = await engine.workflows.catalog.find(
          (w) => in_(w.status, ["completed", "failed"]),
          {
            fields: { status: true, result: true },
            sort: [{ path: "args.amount", direction: "asc" }],
          },
        );
        assert.deepEqual(
          settled.map((handle) => handle.row),
          [
            { status: "completed", result: { total: 2, label: "done:done1" } },
            { status: "completed", result: { total: 4, label: "done:done2" } },
            { status: "failed", result: null },
          ],
        );
      });
    });

    scenario("a completed workflow is looked up by identity with its result and timestamps", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const row = await engine.workflows.catalog.get({ key: "done2" }).fetchRow();
        assert.ok(row);
        assert.equal(row.status, "completed");
        assert.deepEqual(row.result, { total: 4, label: "done:done2" });
        assert.deepEqual(row.args, { key: "done2", mode: "complete", name: "two", amount: 2 });
        assert.deepEqual(row.metadata, { region: "us" });
        assert.equal(row.error, null);
        assert.ok(row.startedAt instanceof Date);
        assert.ok(row.completedAt instanceof Date);
        assert.ok(row.createdAt.getTime() <= row.completedAt.getTime());
        assert.equal(row.failedAt, null);
        assert.equal(row.terminatedAt, null);
      });
    });

    scenario("a failed workflow is looked up by identity with its error", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const row = await engine.workflows.catalog.get({ key: "failed" }).fetchRow();
        assert.ok(row);
        assert.equal(row.status, "failed");
        assert.equal(row.result, null);
        assert.ok(row.error);
        assert.equal(row.error.message, "rejected");
        assert.deepEqual(row.error.details, { key: "failed" });
        assert.ok(row.failedAt instanceof Date);
        assert.equal(row.completedAt, null);
      });
    });

    scenario("running and halted workflows are looked up by identity", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const fields = { status: true, result: true, completedAt: true } as const;
        assert.deepEqual(
          await engine.workflows.catalog.get({ key: "waiting" }).fetchRow({ fields }),
          { status: "running", result: null, completedAt: null },
        );
        assert.deepEqual(
          await engine.workflows.catalog.get({ key: "halted" }).fetchRow({ fields }),
          { status: "halted", result: null, completedAt: null },
        );
      });
    });

    scenario("a settled workflow keeps the id it had while running", async (driver) => {
      await withOutcomes(driver, async (engine) => {
        const handle = engine.workflows.catalog.get({ key: "waiting" });
        const live = await handle.fetchRow({ fields: { id: true, createdAt: true } });
        await handle.channels.go.send({});
        await handle.wait({ signal: AbortSignal.timeout(5000) });
        const settled = await handle.fetchRow({ fields: { id: true, createdAt: true } });
        assert.ok(live && settled);
        assert.equal(settled.id, live.id);
        assert.equal(settled.createdAt.getTime(), live.createdAt.getTime());
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.id, live.id)), ["waiting"]);
      });
    });
  });
}
