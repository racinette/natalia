import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getNextCronTick, parseCronExpression } from "../src/internal/cron";

const next = (expression: string, after: string, timezone = "UTC") =>
  getNextCronTick(expression, timezone, new Date(after)).toISOString();

describe("cron", () => {
  it("ticks on second 0 of the next matching minute for five fields", () => {
    assert.equal(next("* * * * *", "2026-03-01T10:00:00.000Z"), "2026-03-01T10:01:00.000Z");
    assert.equal(next("* * * * *", "2026-03-01T10:00:59.999Z"), "2026-03-01T10:01:00.000Z");
    assert.equal(next("30 6 * * *", "2026-03-01T06:30:00.000Z"), "2026-03-02T06:30:00.000Z");
    assert.equal(next("0 0 1 * *", "2026-12-15T00:00:00.000Z"), "2027-01-01T00:00:00.000Z");
  });

  it("reads a sixth, leading field as seconds", () => {
    assert.equal(next("* * * * * *", "2026-03-01T10:00:00.000Z"), "2026-03-01T10:00:01.000Z");
    assert.equal(next("* * * * * *", "2026-03-01T10:00:00.500Z"), "2026-03-01T10:00:01.000Z");
    assert.equal(next("*/15 * * * * *", "2026-03-01T10:00:15.000Z"), "2026-03-01T10:00:30.000Z");
    assert.equal(next("*/15 * * * * *", "2026-03-01T10:00:45.000Z"), "2026-03-01T10:01:00.000Z");
    assert.equal(next("10 * * * * *", "2026-03-01T10:00:09.000Z"), "2026-03-01T10:00:10.000Z");
    assert.equal(next("10 * * * * *", "2026-03-01T10:00:10.000Z"), "2026-03-01T10:01:10.000Z");
  });

  it("moves to the next matching minute once a minute's seconds are used up", () => {
    assert.equal(next("5,50 30 6 * * *", "2026-03-01T06:30:50.000Z"), "2026-03-02T06:30:05.000Z");
    assert.equal(next("5 30 6 * * *", "2026-03-01T06:29:59.000Z"), "2026-03-01T06:30:05.000Z");
  });

  it("applies seconds in a timezone, across a DST change", () => {
    // Europe/Berlin springs forward at 02:00 local on 2026-03-29.
    assert.equal(
      next("20 30 3 * * *", "2026-03-28T23:00:00.000Z", "Europe/Berlin"),
      "2026-03-29T01:30:20.000Z",
    );
    assert.equal(
      next("0 0 9 * * MON", "2026-03-27T00:00:00.000Z", "America/New_York"),
      "2026-03-30T13:00:00.000Z",
    );
  });

  // Europe/Berlin: 02:00-03:00 local is skipped on 2026-03-29 and repeated on 2026-10-25.
  // America/New_York: 02:00-03:00 local is skipped on 2026-03-08.
  const berlin = (expression: string, after: string) => next(expression, after, "Europe/Berlin");

  it("fires a fixed time that a DST change skips once, right after the gap", () => {
    assert.equal(berlin("30 2 * * *", "2026-03-28T12:00:00.000Z"), "2026-03-29T01:00:00.000Z");
    assert.equal(berlin("30 2 * * *", "2026-03-29T01:00:00.000Z"), "2026-03-30T00:30:00.000Z");
    assert.equal(berlin("15 30 2 * * *", "2026-03-28T12:00:00.000Z"), "2026-03-29T01:00:00.000Z");
    assert.equal(
      next("30 2 * * *", "2026-03-07T12:00:00.000Z", "America/New_York"),
      "2026-03-08T07:00:00.000Z",
    );
    // Two skipped times and the gap's end collapse into one tick.
    assert.equal(berlin("0,30 2,3 * * *", "2026-03-28T12:00:00.000Z"), "2026-03-29T01:00:00.000Z");
    assert.equal(berlin("0,30 2,3 * * *", "2026-03-29T01:00:00.000Z"), "2026-03-29T01:30:00.000Z");
  });

  it("fires a fixed time that a DST change repeats only on its first occurrence", () => {
    assert.equal(berlin("30 2 * * *", "2026-10-24T12:00:00.000Z"), "2026-10-25T00:30:00.000Z");
    assert.equal(berlin("30 2 * * *", "2026-10-25T00:30:00.000Z"), "2026-10-26T01:30:00.000Z");
    assert.equal(berlin("0 1-4 * * *", "2026-10-25T00:00:00.000Z"), "2026-10-25T02:00:00.000Z");
  });

  it("runs a wildcard expression by the wall clock through DST changes", () => {
    // Spring: no catch-up for the skipped hour.
    assert.equal(berlin("*/30 * * * *", "2026-03-29T00:30:00.000Z"), "2026-03-29T01:00:00.000Z");
    assert.equal(berlin("0 */2 * * *", "2026-03-28T23:30:00.000Z"), "2026-03-29T02:00:00.000Z");
    // Autumn: both passes of the repeated hour.
    assert.equal(berlin("0 * * * *", "2026-10-25T00:00:00.000Z"), "2026-10-25T01:00:00.000Z");
    assert.equal(berlin("0 * * * *", "2026-10-25T01:00:00.000Z"), "2026-10-25T02:00:00.000Z");
  });

  it("matches days and weeks in the schedule's zone with a fixed time", () => {
    assert.equal(
      next("0 9 * * MON", "2026-03-27T00:00:00.000Z", "America/New_York"),
      "2026-03-30T13:00:00.000Z",
    );
    assert.equal(berlin("0 0 1 * *", "2026-01-31T23:00:00.000Z"), "2026-02-28T23:00:00.000Z");
    assert.equal(berlin("0 0 29 2 *", "2026-01-01T00:00:00.000Z"), "2028-02-28T23:00:00.000Z");
  });

  it("rejects other field counts and out-of-range seconds", () => {
    assert.throws(() => parseCronExpression("* * * *"), /expected 5 fields/);
    assert.throws(() => parseCronExpression("* * * * * * *"), /got 7/);
    assert.throws(() => parseCronExpression("60 * * * * *"), /out of range/);
  });
});
