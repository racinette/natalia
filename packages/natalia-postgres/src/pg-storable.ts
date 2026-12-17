/**
 * PostgreSQL rejects U+0000 (NUL) in both `text` and `jsonb` columns.
 *
 * User data containing U+0000 is rejected at the SQL boundary with
 * `UnstorableValueError`, while text and details extracted from thrown faults
 * have U+0000 replaced with U+FFFD so error and halt records can always be
 * persisted.
 */

const NUL = "\u0000";
const REPLACEMENT = "\uFFFD";

/** Matches an escaped U+0000 in `JSON.stringify` output (not an escaped backslash before "u0000"). */
const ENCODED_NUL = /(?:^|[^\\])(?:\\\\)*\\u0000/;

/** Thrown by `natalia-postgres` when asked to store a value containing U+0000. */
export class UnstorableValueError extends TypeError {
  constructor(context: string) {
    super(
      `${context} contains U+0000 (NUL), which PostgreSQL text/jsonb cannot hold`,
    );
    this.name = "UnstorableValueError";
  }
}

/** Reject a `JSON.stringify` result that encodes U+0000. */
export function assertPgStorableJson(encoded: string, context: string): void {
  if (encoded.includes("\\u0000") && ENCODED_NUL.test(encoded)) {
    throw new UnstorableValueError(context);
  }
}

/** Reject a text parameter containing U+0000. */
export function assertPgStorableText(text: string, context: string): void {
  if (text.includes(NUL)) {
    throw new UnstorableValueError(context);
  }
}

/** Replace any U+0000 in `text` with U+FFFD. */
export function sanitizePgText(text: string): string {
  return text.includes(NUL) ? text.replaceAll(NUL, REPLACEMENT) : text;
}

/** Replace any U+0000 in a nullable string with U+FFFD. */
export function sanitizePgTextOrNull(text: string | null): string | null {
  return text === null ? null : sanitizePgText(text);
}

function containsNul(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === "string") return value.includes(NUL);
  if (typeof value !== "object" || value === null || value instanceof Date) {
    return false;
  }
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsNul(item, seen)) return true;
    }
    return false;
  }
  for (const [k, v] of Object.entries(value)) {
    if (k.includes(NUL) || containsNul(v, seen)) return true;
  }
  return false;
}

/** Replace U+0000 with U+FFFD across all strings and object keys in `value`. */
export function sanitizePgJsonb<T>(value: T): T {
  if (!containsNul(value)) return value;
  const copies = new Map<object, unknown>();
  const replace = (v: unknown): unknown => {
    if (typeof v === "string") return sanitizePgText(v);
    if (typeof v !== "object" || v === null || v instanceof Date) return v;
    const known = copies.get(v);
    if (known !== undefined) return known;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      copies.set(v, out);
      for (const child of v) out.push(replace(child));
      return out;
    }
    const out: Record<string, unknown> = {};
    copies.set(v, out);
    for (const [key, child] of Object.entries(v)) {
      out[sanitizePgText(key)] = replace(child);
    }
    return out;
  };
  return replace(value) as T;
}
