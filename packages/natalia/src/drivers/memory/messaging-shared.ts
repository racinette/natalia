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

/**
 * The earliest of `times` (epoch milliseconds) later than `now`, as a date:
 * when the next piece of work waiting on time becomes due. `null` entries
 * and times already passed are ignored.
 */
export function earliestAfter(
  now: number,
  times: Iterable<number | null>,
): Date | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const at of times) {
    if (at !== null && at > now && at < earliest) earliest = at;
  }
  return earliest === Number.POSITIVE_INFINITY ? null : new Date(earliest);
}

/** When work waiting on all of `times` becomes due: the latest of them. */
export function dueOnceAll(...times: (number | null)[]): number | null {
  let latest: number | null = null;
  for (const at of times) {
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}
