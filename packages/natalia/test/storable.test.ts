import assert from "node:assert/strict";
import { test } from "node:test";
import {
  UnstorableValueError,
  assertStorableJson,
  findNul,
  storableDetails,
  storableFault,
} from "../src/internal/storable";

test("findNul reports the path to a string or key containing U+0000", () => {
  assert.equal(findNul({ a: ["x", "y"] }), null);
  assert.deepEqual(findNul({ a: ["x", "y\u0000"] }), ["a", 1]);
  assert.deepEqual(findNul({ ok: 1, ["k\u0000"]: 2 }), ["k\u0000"]);
});

test("assertStorableJson rejects an encoded U+0000 but not an escaped backslash before u0000", () => {
  assert.throws(
    () => assertStorableJson(JSON.stringify({ s: "a\u0000b" }), "value"),
    UnstorableValueError,
  );
  assert.throws(
    () => assertStorableJson(JSON.stringify("\\\u0000"), "value"),
    UnstorableValueError,
  );
  assertStorableJson(JSON.stringify({ s: "\\u0000" }), "value");
  assertStorableJson(JSON.stringify("\\\\u0000"), "value");
});

test("storableDetails and storableFault replace U+0000 and keep everything else", () => {
  const details = { msg: "a\u0000b", list: [1, "c\u0000"], when: new Date(0) };
  assert.deepEqual(storableDetails(details), {
    msg: "a�b",
    list: [1, "c�"],
    when: new Date(0),
  });
  const clean = new TypeError("fine");
  assert.equal(storableFault(clean), clean);
  const dirty = storableFault(new TypeError("bad\u0000"));
  assert.equal(dirty.name, "TypeError");
  assert.equal(dirty.message, "bad�");
});
