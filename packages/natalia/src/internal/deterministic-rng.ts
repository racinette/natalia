import { createHash } from "node:crypto";
import type {
  DeterministicRNG,
  RngAccessors,
  RngDefinitions,
} from "../types";

const DEFAULT_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const UINT32_BITS = 32;
const SEED_WORD_1_OFFSET = 4;
const SEED_WORD_2_OFFSET = 8;
const SEED_WORD_3_OFFSET = 12;
const FALLBACK_NONZERO_SEED = 0x9e3779b9;

const XOSHIRO_MUL_A = 5;
const XOSHIRO_ROTL_A = 7;
const XOSHIRO_MUL_B = 9;
const XOSHIRO_SHIFT_T = 9;
const XOSHIRO_ROTL_S3 = 11;

const FLOAT53_HIGH_SHIFT = 5;
const FLOAT53_LOW_SHIFT = 6;
const FLOAT53_LOW_SCALE = 2 ** 26;
const FLOAT53_DIVISOR = 2 ** 53;

const BYTE_MASK = 0xff;
const BYTE_1_SHIFT = 8;
const BYTE_2_SHIFT = 16;
const BYTE_3_SHIFT = 24;

const UUID_BYTE_LENGTH = 16;
const UUID_VERSION_BYTE_INDEX = 6;
const UUID_VERSION_MASK = 0x0f;
const UUID_VERSION_4_BITS = 0x40;
const UUID_VARIANT_BYTE_INDEX = 8;
const UUID_VARIANT_MASK = 0x3f;
const UUID_VARIANT_RFC4122_BITS = 0x80;
const UUID_GROUP_1_END = 8;
const UUID_GROUP_2_END = 12;
const UUID_GROUP_3_END = 16;
const UUID_GROUP_4_END = 20;
const UUID_HEX_LENGTH = 32;

/** Format the leading 32 hex characters of `hex` as a hyphenated UUID string. */
export function formatUuidHex(hex: string): string {
  return `${hex.slice(0, UUID_GROUP_1_END)}-${hex.slice(UUID_GROUP_1_END, UUID_GROUP_2_END)}-${hex.slice(UUID_GROUP_2_END, UUID_GROUP_3_END)}-${hex.slice(UUID_GROUP_3_END, UUID_GROUP_4_END)}-${hex.slice(UUID_GROUP_4_END, UUID_HEX_LENGTH)}`;
}

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (UINT32_BITS - k))) >>> 0;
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
    this.s1 = digest.readUInt32LE(SEED_WORD_1_OFFSET);
    this.s2 = digest.readUInt32LE(SEED_WORD_2_OFFSET);
    this.s3 = digest.readUInt32LE(SEED_WORD_3_OFFSET);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) {
      this.s0 = FALLBACK_NONZERO_SEED;
    }
  }

  private nextUint32(): number {
    const result =
      Math.imul(
        rotl32(Math.imul(this.s1, XOSHIRO_MUL_A) >>> 0, XOSHIRO_ROTL_A),
        XOSHIRO_MUL_B,
      ) >>> 0;
    const t = (this.s1 << XOSHIRO_SHIFT_T) >>> 0;

    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;

    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl32(this.s3, XOSHIRO_ROTL_S3);

    return result;
  }

  next(): number {
    // 53-bit precision float in [0, 1)
    const high = this.nextUint32() >>> FLOAT53_HIGH_SHIFT; // 27 bits
    const low = this.nextUint32() >>> FLOAT53_LOW_SHIFT; // 26 bits
    return (high * FLOAT53_LOW_SCALE + low) / FLOAT53_DIVISOR;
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
      out[offset++] = word & BYTE_MASK;
      if (offset < length) out[offset++] = (word >>> BYTE_1_SHIFT) & BYTE_MASK;
      if (offset < length) out[offset++] = (word >>> BYTE_2_SHIFT) & BYTE_MASK;
      if (offset < length) out[offset++] = (word >>> BYTE_3_SHIFT) & BYTE_MASK;
    }
    return out;
  }

  uuidv4(): string {
    const b = this.bytes(UUID_BYTE_LENGTH);
    b[UUID_VERSION_BYTE_INDEX] =
      (b[UUID_VERSION_BYTE_INDEX]! & UUID_VERSION_MASK) | UUID_VERSION_4_BITS;
    b[UUID_VARIANT_BYTE_INDEX] =
      (b[UUID_VARIANT_BYTE_INDEX]! & UUID_VARIANT_MASK) |
      UUID_VARIANT_RFC4122_BITS;
    const hex = Buffer.from(b).toString("hex");
    return formatUuidHex(hex);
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
