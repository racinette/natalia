import assert from "node:assert/strict";
import {
  and,
  contains,
  eq,
  every,
  gt,
  gte,
  in_,
  isMissing,
  isNull,
  isNullish,
  lt,
  lte,
  ne,
  not,
  notIn,
  or,
  some,
  whereTrue,
  type FieldRef,
} from "../../src/search";
import { scenarios, type ConformanceTarget } from "./harness";
import {
  NEVER_DUE,
  createSearchEngine,
  keySetWhere,
  onEveryDriver,
  onPostgres,
  withCatalog,
  type CatalogWhere,
} from "./search-fixtures";
import { searchRowScenarios } from "./search-rows";
import { searchResultScenarios } from "./search-results";

export function searchScenarios(target: ConformanceTarget): void {
  scenarios(target, "Search: predicates on JSON fields", (scenario) => {
    scenario("find and count without a predicate cover every row of the definition", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.equal(await engine.workflows.catalog.count(), 4);
        assert.equal(await engine.workflows.catalog.count(whereTrue), 4);
        assert.equal((await engine.workflows.catalog.find()).length, 4);
        assert.deepEqual(await keySetWhere(engine, whereTrue), ["a", "b", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, () => true), ["a", "b", "c", "d"]);
      });
    });

    scenario("a workflow namespace only finds rows of its own definition", async (driver) => {
      await withCatalog(driver, async (engine) => {
        await engine.workflows.other.start({ key: "a" }, { metadata: undefined });
        assert.equal(await engine.workflows.other.count(), 1);
        assert.equal(await engine.workflows.catalog.count(), 4);
        const others = await engine.workflows.other.find({
          fields: { definitionName: true, idempotencyKey: true },
        });
        assert.deepEqual(
          others.map((handle) => handle.row),
          [
            {
              definitionName: "conf-search-other",
              idempotencyKey: "conf-search-other:a",
            },
          ],
        );
      });
    });

    scenario("eq matches a string field exactly and case-sensitively", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.name, "apple")), ["a"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.name, "Apple")), []);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.coupon, "")), ["d"]);
      });
    });

    scenario("eq matches a number field, including negative fractions", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.amount, 10)), ["b"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.amount, -1.5)), ["d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.rank, 0)), ["d"]);
      });
    });

    scenario("a number never equals the string with the same digits", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // The casts smuggle a wrongly typed value past the compiler, as an
        // untyped caller could.
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.args.amount, "10" as unknown as number)),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.args.name, 10 as unknown as string)),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => in_(w.args.amount, ["10" as unknown as number])),
          [],
        );
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.name, "10")), ["d"]);
      });
    });

    scenario("eq false on a boolean field does not match rows missing the field", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.vip, true)), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.vip, false)), ["b"]);
      });
    });

    scenario("ne matches rows where the field is null or missing", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.args.coupon, "SAVE")), ["b", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.args.vip, true)), ["b", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.args.rank, 1)), ["b", "c", "d"]);
      });
    });

    scenario("ne null matches present values and missing keys but not null", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.args.coupon, null)), ["a", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.args.coupon, undefined)), ["a", "b", "d"]);
      });
    });

    scenario("isNull, isMissing and isNullish tell null from a missing key", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.args.coupon)), ["b"]);
        assert.deepEqual(await keySetWhere(engine, (w) => isMissing(w.args.coupon)), ["c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => isNullish(w.args.coupon)), ["b", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => not(isNullish(w.args.coupon))), ["a", "d"]);
      });
    });

    scenario("eq null and eq undefined behave like isNull and isMissing", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.rank, null)), ["b"]);
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.rank, undefined)), ["c"]);
      });
    });

    scenario("in_ and notIn test membership in a list of values", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.name, ["apple", "cherry", "nope"])), ["a", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.args.name, ["apple", "cherry", "nope"])), ["b", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.amount, [5, 25])), ["a", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.vip, [false])), ["b"]);
      });
    });

    scenario("in_ with null matches null but not a missing key", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.coupon, [null, "SAVE"])), ["a", "b"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.coupon, [undefined, "SAVE"])), ["a", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.coupon, [null])), ["b"]);
      });
    });

    scenario("notIn matches rows where the field is null or missing unless listed", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.args.coupon, ["SAVE"])), ["b", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.args.coupon, [null, "SAVE"])), ["c", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.args.coupon, [undefined, null])), ["a", "d"]);
      });
    });

    scenario("in_ with an empty list matches nothing and notIn with an empty list matches everything", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.name, [])), []);
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.args.name, [])), ["a", "b", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.coupon, [])), []);
        assert.deepEqual(await keySetWhere(engine, (w) => notIn(w.args.coupon, [])), ["a", "b", "c", "d"]);
      });
    });

    scenario("gt, gte, lt and lte compare numbers numerically", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.args.amount, 5)), ["b", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gte(w.args.amount, 5)), ["a", "b", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lt(w.args.amount, 5)), ["d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lte(w.args.amount, 5)), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lt(w.args.amount, -1.4)), ["d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.metadata.priority, 9)), ["b", "d"]);
      });
    });

    scenario("range comparisons never match a null or missing field", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.args.rank, 0)), ["a"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gte(w.args.rank, 0)), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lte(w.args.rank, 0)), ["d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lt(w.args.rank, 100)), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => not(gt(w.args.rank, 0))), ["b", "c", "d"]);
      });
    });

    scenario("range comparisons order strings by code unit, not by locale", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // "10" < "Banana" < "apple" < "b" < "cherry"
        assert.deepEqual(await keySetWhere(engine, (w) => gte(w.args.name, "b")), ["c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lt(w.args.name, "a")), ["b", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.args.name, "Banana")), ["a", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => lte(w.args.name, "10")), ["d"]);
      });
    });

    scenario("a range comparison between a number field and a string value matches nothing", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // Casts as above: a mistyped value must not match and must not throw.
        assert.deepEqual(
          await keySetWhere(engine, (w) => gt(w.args.amount, "5" as unknown as number)),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => lt(w.args.amount, "5" as unknown as number)),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => gte(w.args.name, 1 as unknown as string)),
          [],
        );
      });
    });

    scenario("dates stored in JSON compare as instants", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.args.shippedAt, new Date("2026-01-10T00:00:00Z"))),
          ["a"],
        );
        // The same instant written with another UTC offset.
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.args.shippedAt, new Date("2026-01-10T02:00:00+02:00"))),
          ["a"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => gt(w.args.shippedAt, new Date("2026-01-10T00:00:00Z"))),
          ["b"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => gte(w.args.shippedAt, new Date("2026-01-10T00:00:00Z"))),
          ["a", "b"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => lt(w.args.shippedAt, new Date("2026-02-10T00:00:00Z"))),
          ["a"],
        );
        assert.deepEqual(await keySetWhere(engine, (w) => isMissing(w.args.shippedAt)), ["c", "d"]);
      });
    });

    scenario("predicates reach nested object paths, and a missing parent is a missing leaf", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.address.city, "Oslo")), ["a"]);
        assert.deepEqual(await keySetWhere(engine, (w) => ne(w.args.address.city, "Oslo")), ["b", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => isNull(w.args.address.zip)), ["b"]);
        assert.deepEqual(await keySetWhere(engine, (w) => in_(w.args.address.zip, ["9", "0150"])), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gt(w.args.address.zip, "1")), ["d"]);
      });
    });

    scenario("predicates on metadata paths work like predicates on args", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => eq(w.metadata.region, "eu")), ["a", "c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => isMissing(w.metadata.priority)), ["c"]);
        assert.deepEqual(await keySetWhere(engine, (w) => gte(w.metadata.priority, 20)), ["b", "d"]);
      });
    });

    scenario("and, or and not combine predicates", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => and(eq(w.metadata.region, "eu"), gt(w.args.amount, 5))),
          ["c"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => or(eq(w.metadata.region, "sa"), lt(w.args.amount, 0))),
          ["b", "d"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => not(or(eq(w.metadata.region, "sa"), lt(w.args.amount, 0)))),
          ["a", "c"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            and(
              or(eq(w.args.vip, true), isMissing(w.args.vip)),
              not(and(eq(w.metadata.region, "eu"), isNullish(w.args.coupon))),
            ),
          ),
          ["a", "d"],
        );
      });
    });

    scenario("an empty and matches everything and an empty or matches nothing", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, () => and()), ["a", "b", "c", "d"]);
        assert.deepEqual(await keySetWhere(engine, () => or()), []);
        assert.deepEqual(await keySetWhere(engine, () => not(or())), ["a", "b", "c", "d"]);
      });
    });
  });

  scenarios(target, "Search: predicates on arrays", (scenario) => {
    scenario("contains matches arrays holding the value, never empty or missing arrays", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(await keySetWhere(engine, (w) => contains(w.args.tags, "gift")), ["a", "d"]);
        assert.deepEqual(await keySetWhere(engine, (w) => contains(w.args.tags, "express")), ["a"]);
        assert.deepEqual(await keySetWhere(engine, (w) => contains(w.args.tags, "gif")), []);
        assert.deepEqual(await keySetWhere(engine, (w) => not(contains(w.args.tags, "gift"))), ["b", "c"]);
      });
    });

    scenario("contains matches an object element whatever the order of its keys", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => contains(w.args.items, { sku: "s2", qty: 12 })),
          ["a"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => contains(w.args.items, { qty: 12, sku: "s2" })),
          ["a"],
        );
      });
    }, {
      knownFailures: {
        memory: "object elements are compared by JSON.stringify, which is key-order sensitive",
      },
    });

    scenario("contains does not match an object element that only partly equals the value", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // Row d holds { sku: "s3", qty: 20, note: "fragile" }.
        assert.deepEqual(
          await keySetWhere(engine, (w) => contains(w.args.items, { sku: "s3", qty: 20 })),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            contains(w.args.items, { sku: "s3", qty: 20, note: "fragile" }),
          ),
          ["d"],
        );
      });
    }, {
      knownFailures: onPostgres(
        "contains compiles to jsonb @>, which matches a superset object",
      ),
    });

    scenario("some matches when at least one element satisfies the predicate", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => some(w.args.items, (item) => gte(item.qty, 12))),
          ["a", "d"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => some(w.args.items, (item) => isMissing(item.note))),
          ["a"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => some(w.args.tags, (tag) => eq(tag, "express"))),
          ["a"],
        );
      });
    });

    scenario("some requires a single element to satisfy the whole predicate", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // Row a has s1 with qty 1 and s2 with qty 12: no one element is both.
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            some(w.args.items, (item) => and(eq(item.sku, "s1"), gte(item.qty, 12))),
          ),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            and(
              some(w.args.items, (item) => eq(item.sku, "s1")),
              some(w.args.items, (item) => gte(item.qty, 12)),
            ),
          ),
          ["a"],
        );
      });
    });

    scenario("some never matches an empty or missing array", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => some(w.args.items, (item) => ne(item.sku, "zzz"))),
          ["a", "d"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => not(some(w.args.items, (item) => ne(item.sku, "zzz")))),
          ["b", "c"],
        );
      });
    });

    scenario("every matches when all elements satisfy the predicate", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            and(
              some(w.args.items, () => and()),
              every(w.args.items, (item) => gte(item.qty, 12)),
            ),
          ),
          ["d"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) =>
            and(
              some(w.args.tags, () => and()),
              every(w.args.tags, (tag) => ne(tag, "express")),
            ),
          ),
          ["d"],
        );
      });
    });

    scenario("every matches an empty array but not a missing one", async (driver) => {
      await withCatalog(driver, async (engine) => {
        assert.deepEqual(
          await keySetWhere(engine, (w) => every(w.args.items, (item) => gte(item.qty, 12))),
          ["b", "d"],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => every(w.args.items, () => or())),
          ["b"],
        );
      });
    });

    scenario("some and every treat a non-array value as no match", async (driver) => {
      await withCatalog(driver, async (engine) => {
        // `name` is a string; the casts point an array operator at it, as an
        // untyped caller could.
        type Tags = CatalogWhere extends (scope: infer S) => unknown
          ? S extends { readonly args: { readonly tags: infer T } }
            ? T
            : never
          : never;
        const asArray = (ref: FieldRef<string>) => ref as unknown as Tags;
        assert.deepEqual(
          await keySetWhere(engine, (w) => some(asArray(w.args.name), () => and())),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => every(asArray(w.args.name), () => and())),
          [],
        );
        assert.deepEqual(
          await keySetWhere(engine, (w) => contains(asArray(w.args.name), "apple")),
          [],
        );
      });
    });
  });

  scenarios(target, "Search: unusual keys and values", (scenario) => {
    scenario("string values with quotes, backslashes and wildcards match literally", async (driver) => {
      const engine = createSearchEngine(driver);
      await engine.start();
      try {
        const names = [`O'Brien`, `say "hi"`, `back\\slash`, `100%_done`, `100x_done`, `naïve ☃`, ``];
        for (const [index, name] of names.entries()) {
          await engine.workflows.catalog.start(
            { key: `k${index}`, name, amount: index },
            { metadata: { region: name }, delay: NEVER_DUE },
          );
        }
        for (const [index, name] of names.entries()) {
          assert.deepEqual(await keySetWhere(engine, (w) => eq(w.args.name, name)), [`k${index}`]);
          assert.deepEqual(await keySetWhere(engine, (w) => in_(w.metadata.region, [name])), [`k${index}`]);
        }
        assert.deepEqual(
          await keySetWhere(engine, (w) => eq(w.args.name, "' or true --")),
          [],
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario(
      "a key containing a dot is addressed as one key",
      async (driver) => {
        await withCatalog(driver, async (engine) => {
          assert.deepEqual(
            await keySetWhere(engine, (w) => eq(w.args["unit.price"], 7)),
            ["a"],
          );
          assert.deepEqual(
            await keySetWhere(engine, (w) => isMissing(w.args["unit.price"])),
            ["b", "c", "d"],
          );
        });
      },
      {
        knownFailures: onEveryDriver(
          "field paths are joined and split on \".\", so the key is read as unit -> price",
        ),
      },
    );
  });

  searchRowScenarios(target);
  searchResultScenarios(target);
}
