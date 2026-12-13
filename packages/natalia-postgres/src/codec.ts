/** Encoding and decoding of values at the SQL boundary. */

export function encodeJsonbParam(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value);
}

export function decodeJsonbValue(rawVal: unknown, isSqlNull: boolean): unknown {
  if (isSqlNull) {
    return undefined;
  }
  return rawVal;
}

export function decodeSettledResult(
  rawVal: unknown,
  isSqlNull: boolean,
  isDefined: boolean,
): unknown {
  if (!isDefined) {
    return null;
  }
  if (isSqlNull) {
    return undefined;
  }
  return rawVal;
}

export function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value);
  }
  throw new Error(`Expected timestamp value, got ${String(value)}`);
}

export function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return toDate(value);
}

/** Keep only the properties of `fullRow` enabled in `fields`; all of them when `fields` is absent. */
export function pickProjected<TRow extends object>(
  fullRow: TRow,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<TRow> {
  if (!fields) {
    return fullRow;
  }
  const out: Record<string, unknown> = {};
  for (const [k, enabled] of Object.entries(fields)) {
    if (enabled === true && k in fullRow) {
      out[k] = (fullRow as Record<string, unknown>)[k];
    }
  }
  return out as Partial<TRow>;
}
