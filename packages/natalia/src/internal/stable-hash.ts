import { createHash } from "node:crypto";

const POSITIVE_INT32_MASK = 0x7fffffff;

/**
 * Stable positive signed 32-bit integer hash of `key` (1 .. 2^31 - 1), for
 * values that must fit an `INT4` such as lock ids.
 */
export function deriveStableInt32(key: string): number {
  const digest = createHash("sha256").update(key).digest();
  const positive = digest.readUInt32BE(0) & POSITIVE_INT32_MASK;
  return positive === 0 ? 1 : positive;
}
