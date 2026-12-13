/**
 * Zero-dependency cron parser and IANA timezone next-tick calculator.
 *
 * Format: `[<second>] <minute> <hour> <day-of-month> <month> <day-of-week>`
 * - `second`: 0..59, optional; five fields mean second 0
 * - `minute`: 0..59
 * - `hour`:   0..23
 * - `dom`:    1..31
 * - `month`:  1..12 (or JAN..DEC)
 * - `dow`:    0..6  (0 or 7 = Sunday; or SUN..SAT)
 *
 * Uses standard Vixie cron semantics: when both `dom` and `dow` are restricted
 * (neither is literal `*`), a day matches if either `dom` OR `dow` matches.
 *
 * Daylight-saving changes, also as in Vixie cron: an expression with a fixed
 * time of day (no `*` in its second, minute or hour field) fires a time the
 * change skips once, at the first instant after the gap, and a time the
 * change repeats only on its first occurrence. Other expressions follow the
 * wall clock as it runs: nothing for a skipped stretch, both passes of a
 * repeated one.
 */

export interface ParsedCronExpression {
  readonly source: string;
  readonly seconds: readonly number[];
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  readonly minuteSet: ReadonlySet<number>;
  readonly hourSet: ReadonlySet<number>;
  readonly domSet: ReadonlySet<number>;
  readonly monthSet: ReadonlySet<number>;
  readonly dowSet: ReadonlySet<number>;
  readonly domIsWildcard: boolean;
  readonly dowIsWildcard: boolean;
  /** No `*` in the second, minute or hour field: see daylight-saving changes above. */
  readonly fixedTime: boolean;
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const WEEKDAY_SHORT_TO_DOW: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseFieldValue(
  raw: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
): number {
  const upper = raw.toUpperCase();
  if (names && Object.prototype.hasOwnProperty.call(names, upper)) {
    return names[upper]!;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron token "${raw}"`);
  }
  const num = Number(raw);
  if (allowSevenAsZero && num === 7) {
    return 7;
  }
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(
      `Cron value ${raw} out of range [${min}, ${allowSevenAsZero ? 7 : max}]`,
    );
  }
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
): number[] {
  const values = new Set<number>();
  const parts = field.split(",");
  if (parts.length === 0) {
    throw new Error(`Empty cron field "${field}"`);
  }

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) {
      throw new Error(`Empty segment in cron field "${field}"`);
    }

    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax "${part}" in cron field "${field}"`);
    }

    const rangePart = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1]!;
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid step "${stepStr}" in cron field "${field}"`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Cron step must be positive in "${part}"`);
      }
    }

    let start: number;
    let end: number;

    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid range "${rangePart}" in cron field "${field}"`);
      }
      start = parseFieldValue(bounds[0]!, min, max, names, allowSevenAsZero);
      end = parseFieldValue(bounds[1]!, min, max, names, allowSevenAsZero);
      // Allow `5-7` for Fri-Sun when `allowSevenAsZero` is enabled.
      if (allowSevenAsZero && start === 7 && end !== 7) {
        start = 0;
      }
      if (start > end) {
        throw new Error(
          `Cron range start > end in "${rangePart}" (field "${field}")`,
        );
      }
    } else {
      start = parseFieldValue(rangePart, min, max, names, allowSevenAsZero);
      end = slashParts.length === 2 ? max : start;
      if (allowSevenAsZero && start === 7) {
        start = 0;
        if (slashParts.length === 1) {
          end = 0;
        }
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  return [...values].sort((a, b) => a - b);
}

const parsedCronCache = new Map<string, ParsedCronExpression>();

export function parseCronExpression(expression: string): ParsedCronExpression {
  const trimmed = expression.trim();
  const cached = parsedCronCache.get(trimmed);
  if (cached) return cached;

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 fields (minute hour dom month dow) or 6 (second minute hour dom month dow), got ${fields.length}`,
    );
  }

  const [secField, minField, hourField, domField, monthField, dowField] = (
    fields.length === 6 ? fields : ["0", ...fields]
  ) as [string, string, string, string, string, string];

  const seconds = parseCronField(secField, 0, 59);
  const minutes = parseCronField(minField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const daysOfMonth = parseCronField(domField, 1, 31);
  const months = parseCronField(monthField, 1, 12, MONTH_NAMES);
  const daysOfWeek = parseCronField(dowField, 0, 6, DOW_NAMES, true);

  if (
    seconds.length === 0 ||
    minutes.length === 0 ||
    hours.length === 0 ||
    daysOfMonth.length === 0 ||
    months.length === 0 ||
    daysOfWeek.length === 0
  ) {
    throw new Error(`Cron expression "${expression}" matches no dates`);
  }

  const parsed: ParsedCronExpression = {
    source: trimmed,
    seconds,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    minuteSet: new Set(minutes),
    hourSet: new Set(hours),
    domSet: new Set(daysOfMonth),
    monthSet: new Set(months),
    dowSet: new Set(daysOfWeek),
    domIsWildcard: domField === "*",
    dowIsWildcard: dowField === "*",
    fixedTime: ![secField, minField, hourField].some((field) => field.startsWith("*")),
  };

  if (parsedCronCache.size < 1024) {
    parsedCronCache.set(trimmed, parsed);
  }
  return parsed;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatterForTimezone(timezone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    if (dtfCache.size < 256) {
      dtfCache.set(timezone, fmt);
    }
  }
  return fmt;
}

export function validateTimezone(timezone: string): void {
  if (timezone === "UTC" || timezone === "Etc/UTC") return;
  getFormatterForTimezone(timezone);
}

interface WallClockParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dow: number;
}

function getWallClockParts(epochMs: number, timezone: string): WallClockParts {
  if (timezone === "UTC" || timezone === "Etc/UTC") {
    const d = new Date(epochMs);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      dow: d.getUTCDay(),
    };
  }

  const fmt = getFormatterForTimezone(timezone);
  const parts = fmt.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;

  for (const p of parts) {
    switch (p.type) {
      case "year":
        year = Number(p.value);
        break;
      case "month":
        month = Number(p.value);
        break;
      case "day":
        day = Number(p.value);
        break;
      case "hour": {
        const h = Number(p.value);
        hour = h === 24 ? 0 : h;
        break;
      }
      case "minute":
        minute = Number(p.value);
        break;
      case "weekday":
        dow = WEEKDAY_SHORT_TO_DOW[p.value] ?? 0;
        break;
    }
  }

  return { year, month, day, hour, minute, dow };
}

function dayMatches(
  parsed: ParsedCronExpression,
  day: number,
  dow: number,
): boolean {
  const domOk = parsed.domSet.has(day);
  const dowOk = parsed.dowSet.has(dow);
  if (parsed.domIsWildcard || parsed.dowIsWildcard) {
    return domOk && dowOk;
  }
  return domOk || dowOk;
}

function findNextGreater(
  sorted: readonly number[],
  current: number,
): number | null {
  for (const v of sorted) {
    if (v > current) return v;
  }
  return null;
}

const MINUTE_MS = 60_000;

/**
 * Compute the first nominal cron tick STRICTLY after `afterDate` in `timezone`.
 *
 * Ticks fall on whole seconds (on second 0 of the minute for a five-field
 * expression). Searches up to 8 years ahead (covers leap years including
 * century boundaries) and throws if the expression cannot match any calendar
 * date (e.g. Feb 30).
 */
export function getNextCronTick(
  expressionOrParsed: string | ParsedCronExpression,
  timezone: string,
  afterDate: Date,
): Date {
  const parsed =
    typeof expressionOrParsed === "string"
      ? parseCronExpression(expressionOrParsed)
      : expressionOrParsed;

  const tz = timezone || "UTC";
  validateTimezone(tz);
  if (parsed.fixedTime && tz !== "UTC" && tz !== "Etc/UTC") {
    return new Date(nextFixedTimeTick(parsed, tz, afterDate));
  }

  const afterMs = afterDate.getTime();
  const minuteStartMs = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS;

  // A later second of the minute `afterDate` falls in, if that minute matches.
  const sameMinute = firstMatchingMinute(parsed, tz, minuteStartMs, afterDate);
  if (sameMinute === minuteStartMs) {
    for (const second of parsed.seconds) {
      const tickMs = minuteStartMs + second * 1000;
      if (tickMs > afterMs) return new Date(tickMs);
    }
  }
  const nextMinute =
    sameMinute === minuteStartMs
      ? firstMatchingMinute(parsed, tz, minuteStartMs + MINUTE_MS, afterDate)
      : sameMinute;
  return new Date(nextMinute + parsed.seconds[0]! * 1000);
}

/** `local - utc` in `tz` at instant `atMs`, in milliseconds (whole minutes). */
function offsetAt(atMs: number, tz: string): number {
  const minuteMs = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
  const p = getWallClockParts(minuteMs, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - minuteMs;
}

const OFFSET_SPAN_MS = 14 * 3_600_000;

/**
 * The instant a fixed-time expression fires for wall-clock time `localMs`
 * (expressed as if it were UTC): the instant itself, the first of two in a
 * repeated stretch, or the end of the gap for a skipped one. `before` and
 * `after` are the offsets on either side of the day's transition.
 */
function resolveWallTime(localMs: number, tz: string, before: number, after: number): number {
  const candidates = [localMs - before, localMs - after]
    .filter((at) => at + offsetAt(at, tz) === localMs)
    .sort((a, b) => a - b);
  if (candidates.length > 0) return candidates[0]!;
  // Skipped: the gap ends at the transition, the first instant on `after`.
  let low = localMs - after;
  let high = localMs - before;
  while (high - low > MINUTE_MS) {
    const mid = Math.floor((low + high) / 2 / MINUTE_MS) * MINUTE_MS;
    if (offsetAt(mid, tz) === after) high = mid;
    else low = mid;
  }
  return high;
}

/** The next tick of a fixed-time expression in a zone with offset changes. */
function nextFixedTimeTick(parsed: ParsedCronExpression, tz: string, afterDate: Date): number {
  const afterMs = afterDate.getTime();
  const start = getWallClockParts(afterMs, tz);
  // From the local day before, for an instant that maps to an earlier day.
  const firstDayMs = Date.UTC(start.year, start.month - 1, start.day - 1);
  for (let k = 0; k <= 8 * 366 + 3; k++) {
    const dayMs = firstDayMs + k * 86_400_000;
    const day = new Date(dayMs);
    if (!parsed.monthSet.has(day.getUTCMonth() + 1)) continue;
    if (!dayMatches(parsed, day.getUTCDate(), day.getUTCDay())) continue;

    const before = offsetAt(dayMs - OFFSET_SPAN_MS, tz);
    const after = offsetAt(dayMs + 86_400_000 + OFFSET_SPAN_MS, tz);
    for (const hour of parsed.hours) {
      for (const minute of parsed.minutes) {
        for (const second of parsed.seconds) {
          const localMs = dayMs + ((hour * 60 + minute) * 60 + second) * 1000;
          const atMs =
            before === after
              ? localMs - before
              : resolveWallTime(localMs, tz, before, after);
          if (atMs > afterMs) return atMs;
        }
      }
    }
  }
  throw new Error(
    `Cron expression "${parsed.source}" in timezone "${tz}" has no matching date within 8 years of ${afterDate.toISOString()}`,
  );
}

/** The first whole minute at or after `fromMs` that the expression matches. */
function firstMatchingMinute(
  parsed: ParsedCronExpression,
  tz: string,
  fromMs: number,
  afterDate: Date,
): number {
  let candidateMs = fromMs;

  // Search ceiling: 8 years + 2 days ahead
  const maxMs = candidateMs + (8 * 366 + 2) * 86_400_000;

  if (tz === "UTC" || tz === "Etc/UTC") {
    while (candidateMs <= maxMs) {
      const d = new Date(candidateMs);
      const year = d.getUTCFullYear();
      const month = d.getUTCMonth() + 1;
      const day = d.getUTCDate();
      const hour = d.getUTCHours();
      const minute = d.getUTCMinutes();
      const dow = d.getUTCDay();

      if (!parsed.monthSet.has(month)) {
        const nextMonth = findNextGreater(parsed.months, month);
        if (nextMonth !== null) {
          candidateMs = Date.UTC(year, nextMonth - 1, 1, 0, 0, 0, 0);
        } else {
          candidateMs = Date.UTC(year + 1, parsed.months[0]! - 1, 1, 0, 0, 0, 0);
        }
        continue;
      }

      if (!dayMatches(parsed, day, dow)) {
        candidateMs = Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0);
        continue;
      }

      if (!parsed.hourSet.has(hour)) {
        const nextHour = findNextGreater(parsed.hours, hour);
        if (nextHour !== null) {
          candidateMs = Date.UTC(year, month - 1, day, nextHour, 0, 0, 0);
        } else {
          candidateMs = Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0);
        }
        continue;
      }

      if (!parsed.minuteSet.has(minute)) {
        const nextMinute = findNextGreater(parsed.minutes, minute);
        if (nextMinute !== null) {
          candidateMs = Date.UTC(year, month - 1, day, hour, nextMinute, 0, 0);
        } else {
          candidateMs = Date.UTC(year, month - 1, day, hour + 1, 0, 0, 0);
        }
        continue;
      }

      return candidateMs;
    }

    throw new Error(
      `Cron expression "${parsed.source}" has no matching date within 8 years of ${afterDate.toISOString()}`,
    );
  }

  // Non-UTC IANA timezone: DST-safe forward stepping via wall-clock parts.
  while (candidateMs <= maxMs) {
    const p = getWallClockParts(candidateMs, tz);

    if (!parsed.monthSet.has(p.month) || !dayMatches(parsed, p.day, p.dow)) {
      // Advance to the next local day's start (`00:00` or first post-midnight DST minute).
      const minsToNextDay = (23 - p.hour) * 60 + (60 - p.minute);
      candidateMs += Math.max(1, minsToNextDay) * MINUTE_MS;
      continue;
    }

    if (!parsed.hourSet.has(p.hour)) {
      // Advance to the start of the next local hour (`:00` or first post-gap DST minute).
      const minsToNextHour = 60 - p.minute;
      candidateMs += Math.max(1, minsToNextHour) * MINUTE_MS;
      continue;
    }

    if (!parsed.minuteSet.has(p.minute)) {
      const nextMinute = findNextGreater(parsed.minutes, p.minute);
      if (nextMinute !== null) {
        candidateMs += (nextMinute - p.minute) * MINUTE_MS;
      } else {
        candidateMs += Math.max(1, 60 - p.minute) * MINUTE_MS;
      }
      continue;
    }

    return candidateMs;
  }

  throw new Error(
    `Cron expression "${parsed.source}" in timezone "${tz}" has no matching date within 8 years of ${afterDate.toISOString()}`,
  );
}
