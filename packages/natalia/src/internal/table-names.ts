import { createHash } from "node:crypto";

/**
 * Validate and quote a PostgreSQL schema / column / table identifier safely.
 */
export function quotePgIdentifier(identifier: string): string {
  if (identifier.length === 0 || identifier.includes("\0")) {
    throw new Error(`Invalid PostgreSQL identifier: ${JSON.stringify(identifier)}`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Build a deterministic, collision-free PostgreSQL base table prefix for a
 * named definition (`<kindPrefix>_<slug>_<hash8>`), leaving headroom under
 * PostgreSQL's 63-byte `NAMEDATALEN` limit for suffixes such as
 * `_comp_attempts_archive` (22 bytes).
 */
export function deriveEntityTableBase(
  kindPrefix: "wf" | "queue" | "req" | "topic" | "sched",
  definitionName: string,
): string {
  const hash8 = createHash("sha256")
    .update(`${kindPrefix}:${definitionName}`)
    .digest("hex")
    .slice(0, 8);

  const normalized = definitionName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  // Max suffix length is 22 chars (`_comp_attempts_archive`), max prefix is 5 (`sched`).
  // 5 + 1 + 24 + 1 + 8 + 22 = 61 <= 63 bytes.
  const slug = (normalized.length > 0 ? normalized : "def").slice(0, 24);
  return `${kindPrefix}_${slug}_${hash8}`;
}

/**
 * Stable positive signed 32-bit integer hash (used for `topic_<name>_consumers.lock_id`
 * and advisory locks).
 */
export function deriveStableInt32(key: string): number {
  const digest = createHash("sha256").update(key).digest();
  // Mask sign bit to keep within positive PostgreSQL INT4 (1 .. 2^31 - 1).
  const positive = digest.readUInt32BE(0) & 0x7fffffff;
  return positive === 0 ? 1 : positive;
}

export interface WorkflowTableNames {
  readonly base: string;
  readonly live: string;
  readonly archive: string;
  readonly eventsLive: string;
  readonly eventsArchive: string;
  readonly childrenLive: string;
  readonly childrenArchive: string;
  readonly linksLive: string;
  readonly linksArchive: string;
  readonly compLive: string;
  readonly compArchive: string;
  readonly haltsLive: string;
  readonly haltsArchive: string;
  readonly channelsLive: string;
}

export function workflowTableNames(definitionName: string): WorkflowTableNames {
  const base = deriveEntityTableBase("wf", definitionName);
  return {
    base,
    live: `${base}_live`,
    archive: `${base}_archive`,
    eventsLive: `${base}_events_live`,
    eventsArchive: `${base}_events_archive`,
    childrenLive: `${base}_children_live`,
    childrenArchive: `${base}_children_archive`,
    linksLive: `${base}_links_live`,
    linksArchive: `${base}_links_archive`,
    compLive: `${base}_comp_live`,
    compArchive: `${base}_comp_archive`,
    haltsLive: `${base}_halts_live`,
    haltsArchive: `${base}_halts_archive`,
    channelsLive: `${base}_channels_live`,
  };
}

export interface QueueTableNames {
  readonly base: string;
  readonly live: string;
  readonly archive: string;
  readonly deadLetters: string;
  readonly attemptsLive: string;
  readonly attemptsArchive: string;
}

export function queueTableNames(definitionName: string): QueueTableNames {
  const base = deriveEntityTableBase("queue", definitionName);
  return {
    base,
    live: `${base}_live`,
    archive: `${base}_archive`,
    deadLetters: `${base}_dead_letters`,
    attemptsLive: `${base}_attempts_live`,
    attemptsArchive: `${base}_attempts_archive`,
  };
}

export interface RequestTableNames {
  readonly base: string;
  readonly live: string;
  readonly archive: string;
  readonly attemptsLive: string;
  readonly attemptsArchive: string;
  readonly compLive: string;
  readonly compArchive: string;
  readonly compAttemptsLive: string;
  readonly compAttemptsArchive: string;
}

export function requestTableNames(definitionName: string): RequestTableNames {
  const base = deriveEntityTableBase("req", definitionName);
  return {
    base,
    live: `${base}_live`,
    archive: `${base}_archive`,
    attemptsLive: `${base}_attempts_live`,
    attemptsArchive: `${base}_attempts_archive`,
    compLive: `${base}_comp_live`,
    compArchive: `${base}_comp_archive`,
    compAttemptsLive: `${base}_comp_attempts_live`,
    compAttemptsArchive: `${base}_comp_attempts_archive`,
  };
}

export interface TopicTableNames {
  readonly base: string;
  readonly records: string;
  readonly consumers: string;
  readonly attempts: string;
  readonly meta: string;
  readonly notifyChannel: string;
}

export function topicTableNames(definitionName: string): TopicTableNames {
  const base = deriveEntityTableBase("topic", definitionName);
  return {
    base,
    records: base,
    consumers: `${base}_consumers`,
    attempts: `${base}_attempts`,
    meta: `${base}_meta`,
    notifyChannel: `nt_${base}`,
  };
}

export interface ScheduleTableNames {
  readonly base: string;
  readonly live: string;
  readonly archive: string;
}

export function scheduleTableNames(definitionName: string): ScheduleTableNames {
  const base = deriveEntityTableBase("sched", definitionName);
  return {
    base,
    live: `${base}_live`,
    archive: `${base}_archive`,
  };
}
