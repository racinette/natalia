/** Ordering of `TEXT` columns in default sorts (`ORDER BY id ASC`). */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Split off up to `batchSize` rows matching `expired` (one sweep batch of a table). */
export function removeBatch<T>(
  rows: readonly T[],
  expired: (row: T) => boolean,
  batchSize: number,
): { kept: T[]; removed: T[] } {
  const kept: T[] = [];
  const removed: T[] = [];
  for (const row of rows) {
    if (removed.length < batchSize && expired(row)) {
      removed.push(row);
    } else {
      kept.push(row);
    }
  }
  return { kept, removed };
}
