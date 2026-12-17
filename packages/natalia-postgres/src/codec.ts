/** Encoding and decoding of values at the SQL boundary. */

import {
  assertPgStorableJson,
  sanitizePgJsonb,
} from "./pg-storable";

export function encodeJsonbParam(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  const encoded = JSON.stringify(value);
  assertPgStorableJson(encoded, "A stored value");
  return encoded;
}

/** Encode a fault/error JSONB payload, replacing any U+0000 with U+FFFD. */
export function encodeFaultJsonbParam(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(sanitizePgJsonb(value));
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

/** The fields of a row an operator query asked for; absent means all of them. */
export type FieldSelection = Readonly<Record<string, true | undefined>>;

export function needsField(
  fields: FieldSelection | undefined,
  key: string,
): boolean {
  return !fields || fields[key] === true;
}

/** Keep only the selected fields of `fullRow`. */
export function pickProjected<TRow extends object>(
  fullRow: TRow,
  fields?: FieldSelection,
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
