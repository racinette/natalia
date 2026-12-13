// =============================================================================
// FIELD PATHS
//
// A predicate or sort addresses a value by a path of keys joined with ".".
// A "." or "\" inside a key is escaped with "\", so every key, whatever it
// contains, is addressed as one segment.
// =============================================================================

/** Append `key` to `path` as one segment. */
export function appendFieldPathSegment(path: string, key: string): string {
  const escaped = key.replace(/\\/g, "\\\\").replace(/\./g, "\\.");
  return path.length === 0 ? escaped : `${path}.${escaped}`;
}

/** The keys a field path addresses, in order; `""` addresses the root. */
export function splitFieldPath(path: string): string[] {
  if (path.length === 0) return [];
  const segments: string[] = [];
  let current = "";
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]!;
    if (ch === "\\" && i + 1 < path.length) {
      current += path[++i];
    } else if (ch === ".") {
      segments.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current);
  return segments;
}
