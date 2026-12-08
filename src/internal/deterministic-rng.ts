import { createHash } from "node:crypto";
import type {
  DeterministicRNG,
  RngAccessors,
  RngDefinitions,
} from "../types";

const DEFAULT_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/**
 * Seeded `xoshiro128**` deterministic PRNG initialized from a SHA-256 digest.
 */
class SeededDeterministicRng implements DeterministicRNG {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(seedMaterial: string) {
    const digest = createHash("sha256").update(seedMaterial).digest();
    this.s0 = digest.readUInt32LE(0);
    this.s1 = digest.readUInt32LE(4);
    this.s2 = digest.readUInt32LE(8);
    this.s3 = digest.readUInt32LE(12);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) {
      this.s0 = 0x9e3779b9;
    }
  }

  private nextUint32(): number {
    const result = Math.imul(rotl32(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;

    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;

    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl32(this.s3, 11);

    return result;
  }

  next(): number {
    // 53-bit precision float in [0, 1)
    const high = this.nextUint32() >>> 5; // 27 bits
    const low = this.nextUint32() >>> 6; // 26 bits
    return (high * 67108864 + low) / 9007199254740992;
  }

  int(minInclusive = 0, maxInclusive = Number.MAX_SAFE_INTEGER): number {
    const min = Math.ceil(minInclusive);
    const max = Math.floor(maxInclusive);
    if (max < min) {
      throw new RangeError(
        `Invalid DeterministicRNG.int range [${minInclusive}, ${maxInclusive}]`,
      );
    }
    const span = max - min + 1;
    if (span <= 1) return min;
    return min + Math.floor(this.next() * span);
  }

  bool(): boolean {
    return (this.nextUint32() & 1) === 1;
  }

  chance(probability: number): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return this.next() < probability;
  }

  bytes(length: number): Uint8Array {
    if (length < 0 || !Number.isInteger(length)) {
      throw new RangeError(`Invalid bytes length: ${length}`);
    }
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const word = this.nextUint32();
      out[offset++] = word & 0xff;
      if (offset < length) out[offset++] = (word >>> 8) & 0xff;
      if (offset < length) out[offset++] = (word >>> 16) & 0xff;
      if (offset < length) out[offset++] = (word >>> 24) & 0xff;
    }
    return out;
  }

  uuidv4(): string {
    const b = this.bytes(16);
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const hex = Buffer.from(b).toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  string(options: { length: number; alphabet?: string }): string {
    const alphabet = options.alphabet ?? DEFAULT_ALPHABET;
    if (alphabet.length === 0) {
      throw new RangeError("DeterministicRNG.string alphabet cannot be empty");
    }
    if (options.length < 0 || !Number.isInteger(options.length)) {
      throw new RangeError(
        `Invalid DeterministicRNG.string length: ${options.length}`,
      );
    }
    let result = "";
    for (let i = 0; i < options.length; i++) {
      result += alphabet[this.int(0, alphabet.length - 1)]!;
    }
    return result;
  }

  pick<T>(array: readonly T[]): T {
    if (array.length === 0) {
      throw new RangeError("DeterministicRNG.pick cannot pick from empty array");
    }
    return array[this.int(0, array.length - 1)]!;
  }

  weightedPick<T>(items: readonly { value: T; weight: number }[]): T {
    if (items.length === 0) {
      throw new RangeError(
        "DeterministicRNG.weightedPick cannot pick from empty array",
      );
    }
    let totalWeight = 0;
    for (const item of items) {
      if (item.weight < 0) {
        throw new RangeError("Item weight must be non-negative");
      }
      totalWeight += item.weight;
    }
    if (totalWeight <= 0) {
      throw new RangeError("Total weight must be positive");
    }
    let threshold = this.next() * totalWeight;
    for (const item of items) {
      threshold -= item.weight;
      if (threshold <= 0) {
        return item.value;
      }
    }
    return items[items.length - 1]!.value;
  }

  shuffle<T>(array: readonly T[]): T[] {
    const copy = [...array];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  }

  sample<T>(array: readonly T[], count: number): T[] {
    if (count < 0 || count > array.length) {
      throw new RangeError(
        `Invalid sample count ${count} for array of length ${array.length}`,
      );
    }
    const copy = [...array];
    const out: T[] = [];
    for (let i = 0; i < count; i++) {
      const idx = this.int(i, copy.length - 1);
      const tmp = copy[i]!;
      copy[i] = copy[idx]!;
      copy[idx] = tmp;
      out.push(copy[i]!);
    }
    return out;
  }

  weightedSample<T>(
    items: readonly { value: T; weight: number }[],
    count: number,
  ): T[] {
    if (count < 0 || count > items.length) {
      throw new RangeError(
        `Invalid weightedSample count ${count} for ${items.length} items`,
      );
    }
    const pool = [...items];
    const out: T[] = [];
    for (let k = 0; k < count; k++) {
      let total = 0;
      for (const item of pool) {
        if (item.weight < 0) {
          throw new RangeError("Item weight must be non-negative");
        }
        total += item.weight;
      }
      if (total <= 0) {
        throw new RangeError("Remaining total weight must be positive");
      }
      let threshold = this.next() * total;
      let chosenIdx = pool.length - 1;
      for (let i = 0; i < pool.length; i++) {
        threshold -= pool[i]!.weight;
        if (threshold <= 0) {
          chosenIdx = i;
          break;
        }
      }
      out.push(pool[chosenIdx]!.value);
      pool.splice(chosenIdx, 1);
    }
    return out;
  }
}

/**
 * Construct typed `ctx.rng` accessors for a workflow or compensation execution.
 */
export function buildRngAccessors<TRng extends RngDefinitions>(
  rngDefs: TRng | undefined,
  instanceSeed: string,
): RngAccessors<TRng> {
  const accessors: Record<string, unknown> = {};
  if (!rngDefs) {
    return accessors as RngAccessors<TRng>;
  }

  for (const [slot, def] of Object.entries(rngDefs)) {
    if (def === true) {
      accessors[slot] = new SeededDeterministicRng(
        `${instanceSeed}:rng:${slot}`,
      );
    } else if (typeof def === "function") {
      const keyedStreams = new Map<string, DeterministicRNG>();
      accessors[slot] = (...args: unknown[]): DeterministicRNG => {
        const key = def(...args);
        let stream = keyedStreams.get(key);
        if (!stream) {
          stream = new SeededDeterministicRng(
            `${instanceSeed}:rng:${slot}:${key}`,
          );
          keyedStreams.set(key, stream);
        }
        return stream;
      };
    }
  }

  return accessors as RngAccessors<TRng>;
}
