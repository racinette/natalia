import type { StorageSchemaCatalog } from "natalia/driver";

/** PostgreSQL truncates identifiers longer than this many bytes. */
const MAX_IDENTIFIER_BYTES = 63;

/** Headroom for LISTEN/NOTIFY channel names derived from a table base. */
const CHANNEL_PREFIX_BYTES = 11;

export function quotePgIdentifier(identifier: string): string {
  if (identifier.length === 0 || identifier.includes("\0")) {
    throw new Error(`Invalid PostgreSQL identifier: ${JSON.stringify(identifier)}`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

export type TableKind = "workflow" | "request" | "queue" | "topic" | "schedule";

const KIND_PREFIX: Record<TableKind, string> = {
  workflow: "wf",
  request: "req",
  queue: "queue",
  topic: "topic",
  schedule: "sched",
};

/** Longest table suffix appended to the base name of each kind. */
const LONGEST_SUFFIX: Record<TableKind, string> = {
  workflow: "_comp_attempts_archive",
  request: "_comp_attempts_archive",
  queue: "_attempts_archive",
  topic: "_consumers",
  schedule: "_archive",
};

const OVERRIDE_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * Table name overrides, keyed by definition name. Each value replaces the
 * name part of the table base: `{ workflows: { "a-very-long-name": "short" } }`
 * stores that workflow in `wf_short_live`, `wf_short_archive`, and so on.
 */
export interface TableNameOverrides {
  readonly workflows?: Readonly<Record<string, string>>;
  readonly requests?: Readonly<Record<string, string>>;
  readonly queues?: Readonly<Record<string, string>>;
  readonly topics?: Readonly<Record<string, string>>;
  readonly schedules?: Readonly<Record<string, string>>;
}

const OVERRIDE_KEY: Record<TableKind, keyof TableNameOverrides> = {
  workflow: "workflows",
  request: "requests",
  queue: "queues",
  topic: "topics",
  schedule: "schedules",
};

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
  readonly inbox: string;
  readonly keys: string;
}

export interface QueueTableNames {
  readonly base: string;
  readonly live: string;
  readonly archive: string;
  readonly deadLetters: string;
  readonly attemptsLive: string;
  readonly attemptsArchive: string;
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
  readonly inbox: string;
}

export interface TopicTableNames {
  readonly base: string;
  readonly records: string;
  readonly consumers: string;
  readonly attempts: string;
  readonly meta: string;
  readonly inbox: string;
  readonly notifyChannel: string;
}

export interface ScheduleTableNames {
  readonly base: string;
  readonly live: string;
  readonly archive: string;
  readonly keys: string;
}

export class InvalidTableNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTableNameError";
  }
}

/**
 * Maps definition names to PostgreSQL table names.
 *
 * A definition named `ship-order` uses tables prefixed `wf_ship_order`: the
 * name is lower-cased and every run of other characters becomes `_`. Names
 * that cannot produce a valid identifier within PostgreSQL's 63-byte limit
 * throw `InvalidTableNameError`; give such a definition an override.
 */
export class TableNaming {
  private readonly overrides: TableNameOverrides;
  private readonly bases = new Map<string, string>();

  constructor(overrides: TableNameOverrides = {}) {
    this.overrides = overrides;
  }

  /** Base table name (`<kind prefix>_<name>`) for a definition. */
  base(kind: TableKind, definitionName: string): string {
    const cacheKey = `${kind}:${definitionName}`;
    const cached = this.bases.get(cacheKey);
    if (cached !== undefined) return cached;

    const override = this.overrides[OVERRIDE_KEY[kind]]?.[definitionName];
    const describe = `${kind} "${definitionName}"`;
    let namePart: string;
    if (override !== undefined) {
      if (!OVERRIDE_PATTERN.test(override)) {
        throw new InvalidTableNameError(
          `Table name override "${override}" for ${describe} must match ${String(OVERRIDE_PATTERN)}`,
        );
      }
      namePart = override;
    } else {
      namePart = definitionName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      if (namePart.length === 0) {
        throw new InvalidTableNameError(
          `Cannot derive a table name for ${describe}: the name has no letters or digits. Set a tableNames override for it.`,
        );
      }
    }

    const base = `${KIND_PREFIX[kind]}_${namePart}`;
    const maxBase =
      MAX_IDENTIFIER_BYTES -
      Math.max(LONGEST_SUFFIX[kind].length, CHANNEL_PREFIX_BYTES);
    if (base.length > maxBase) {
      throw new InvalidTableNameError(
        `Table name "${base}" for ${describe} is ${base.length - maxBase} character(s) too long for PostgreSQL (limit ${maxBase}). Shorten the name or set a tableNames override for it.`,
      );
    }
    this.bases.set(cacheKey, base);
    return base;
  }

  /**
   * Check every definition in `catalog`: each must map to a valid table name,
   * and two definitions of the same kind must map to different ones.
   */
  validateCatalog(catalog: StorageSchemaCatalog): void {
    const groups: [TableKind, Iterable<{ readonly name: string }>][] = [
      ["workflow", catalog.workflowsByName.values()],
      ["request", catalog.requestsByName.values()],
      ["queue", catalog.queuesByName.values()],
      ["topic", catalog.topicsByName.values()],
      ["schedule", catalog.schedulesByName.values()],
    ];
    for (const [kind, defs] of groups) {
      const owners = new Map<string, string>();
      for (const def of defs) {
        const base = this.base(kind, def.name);
        const other = owners.get(base);
        if (other !== undefined && other !== def.name) {
          throw new InvalidTableNameError(
            `${kind} definitions "${other}" and "${def.name}" both map to table name "${base}". Rename one or set a tableNames override for it.`,
          );
        }
        owners.set(base, def.name);
      }
    }
  }

  workflowTableNames(definitionName: string): WorkflowTableNames {
    const base = this.base("workflow", definitionName);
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
      inbox: `${base}_inbox`,
      keys: `${base}_keys`,
    };
  }

  queueTableNames(definitionName: string): QueueTableNames {
    const base = this.base("queue", definitionName);
    return {
      base,
      live: `${base}_live`,
      archive: `${base}_archive`,
      deadLetters: `${base}_dead_letters`,
      attemptsLive: `${base}_attempts_live`,
      attemptsArchive: `${base}_attempts_archive`,
    };
  }

  requestTableNames(definitionName: string): RequestTableNames {
    const base = this.base("request", definitionName);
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
      inbox: `${base}_inbox`,
    };
  }

  topicTableNames(definitionName: string): TopicTableNames {
    const base = this.base("topic", definitionName);
    return {
      base,
      records: base,
      consumers: `${base}_consumers`,
      attempts: `${base}_attempts`,
      meta: `${base}_meta`,
      inbox: `${base}_inbox`,
      notifyChannel: `nt_${base}`,
    };
  }

  scheduleTableNames(definitionName: string): ScheduleTableNames {
    const base = this.base("schedule", definitionName);
    return {
      base,
      live: `${base}_live`,
      archive: `${base}_archive`,
      keys: `${base}_keys`,
    };
  }
}
