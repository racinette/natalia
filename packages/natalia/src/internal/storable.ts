/**
 * U+0000 (NUL), which PostgreSQL can hold in neither `text` nor `jsonb`.
 *
 * Every driver treats it the same way: user data containing it is rejected,
 * and text taken from a thrown error has it replaced, so a failure can always
 * be recorded.
 */
const NUL = "\u0000";
const REPLACEMENT = "�";

/** Thrown by a driver asked to store a JSON value containing U+0000. */
export class UnstorableValueError extends TypeError {
  constructor(context: string) {
    super(`${context} contains U+0000 (NUL), which storage cannot hold`);
    this.name = "UnstorableValueError";
  }
}

/**
 * The path to the first string or object key in `value` that contains
 * U+0000, or `null` when there is none.
 */
export function findNul(value: unknown): (string | number)[] | null {
  const seen = new Set<object>();
  const walk = (
    v: unknown,
    path: (string | number)[],
  ): (string | number)[] | null => {
    if (typeof v === "string") return v.includes(NUL) ? path : null;
    if (typeof v !== "object" || v === null || v instanceof Date) return null;
    if (seen.has(v)) return null;
    seen.add(v);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const found = walk(v[i], [...path, i]);
        if (found) return found;
      }
      return null;
    }
    for (const [key, child] of Object.entries(v)) {
      if (key.includes(NUL)) return [...path, key];
      const found = walk(child, [...path, key]);
      if (found) return found;
    }
    return null;
  };
  return walk(value, []);
}

/** Matches an escaped U+0000 in `JSON.stringify` output (not an escaped backslash before "u0000"). */
const ENCODED_NUL = /(?:^|[^\\])(?:\\\\)*\\u0000/;

/**
 * Reject a `JSON.stringify` result that encodes U+0000; drivers call this on
 * every JSON value they store.
 */
export function assertStorableJson(encoded: string, context: string): void {
  if (encoded.includes("\\u0000") && ENCODED_NUL.test(encoded)) {
    throw new UnstorableValueError(context);
  }
}

/** `text` with U+0000 replaced by U+FFFD. */
export function storableText(text: string): string {
  return text.includes(NUL) ? text.replaceAll(NUL, REPLACEMENT) : text;
}

/** `value` with U+0000 replaced by U+FFFD in every string and object key. */
export function storableDetails<T>(value: T): T {
  if (findNul(value) === null) return value;
  const copies = new Map<object, unknown>();
  const replace = (v: unknown): unknown => {
    if (typeof v === "string") return storableText(v);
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
      out[storableText(key)] = replace(child);
    }
    return out;
  };
  return replace(value) as T;
}

/**
 * The name, message and stack of a thrown value, as an `Error` whose text can
 * be stored.
 */
export function storableFault(thrown: unknown): Error {
  const err = thrown instanceof Error ? thrown : new Error(String(thrown));
  const name = storableText(err.name);
  const message = storableText(err.message);
  const stack = err.stack === undefined ? undefined : storableText(err.stack);
  if (name === err.name && message === err.message && stack === err.stack) {
    return err;
  }
  const copy = new Error(message);
  copy.name = name;
  copy.stack = stack;
  return copy;
}
