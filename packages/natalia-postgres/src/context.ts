import { createHash } from "node:crypto";
import type { SqlExecutor, SqlTransport } from "./sql-transport";
import { TableNaming, type TableNameOverrides } from "./table-names";

const ENGINE_CHANNEL_HASH_LENGTH = 8;
const SCHEMA_TAG_HASH_LENGTH = 6;

export type RequestChannelPrefix =
  | "ntr"
  | "ntrs"
  | "ntra"
  | "ntrc"
  | "ntrcs"
  | "ntrca";

/** LISTEN/NOTIFY channel names, unique to one schema. */
export class ChannelNames {
  /** Announces newly started workflows to engines. */
  readonly engine: string;
  private readonly schemaTag: string;

  constructor(
    schemaName: string,
    private readonly naming: TableNaming,
  ) {
    const hash = createHash("sha256").update(schemaName).digest("hex");
    this.engine = `nt_eng_${hash.slice(0, ENGINE_CHANNEL_HASH_LENGTH)}`;
    this.schemaTag = hash.slice(0, SCHEMA_TAG_HASH_LENGTH);
  }

  workflowSettlement(definitionName: string): string {
    return `nt_${this.schemaTag}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  workflowWatch(definitionName: string): string {
    return `ntw_${this.schemaTag}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  workflowChannelMessage(definitionName: string): string {
    return `ntc_${this.schemaTag}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  request(prefix: RequestChannelPrefix, requestName: string): string {
    return `${prefix}_${this.schemaTag}_${this.naming.requestTableNames(requestName).base}`;
  }

  queue(queueName: string): string {
    return `ntq_${this.schemaTag}_${this.naming.queueTableNames(queueName).base}`;
  }

  topic(topicName: string): string {
    return `ntt_${this.schemaTag}_${this.naming.topicTableNames(topicName).base}`;
  }

  schedule(scheduleName: string): string {
    return `nts_${this.schemaTag}_${this.naming.scheduleTableNames(scheduleName).base}`;
  }

  /** Announces that lost workers were reaped: every subscriber looks again. */
  get workers(): string {
    return `ntk_${this.schemaTag}`;
  }

  /**
   * Whether `channel` wakes a pump that claims eligible work (engine, queue,
   * request, request compensation, schedule or topic), whatever its payload.
   */
  isWorkChannel(channel: string): boolean {
    if (channel === this.engine) return true;
    const prefix = channel.split("_", 1)[0];
    return (
      ["ntq", "ntr", "ntrc", "nts", "ntt"].includes(prefix ?? "") &&
      channel.startsWith(`${prefix}_${this.schemaTag}_`)
    );
  }
}

/** What every part of the backend needs to reach the database. */
export interface BackendContext<TRaw> {
  readonly transport: SqlTransport<TRaw>;
  readonly schemaName: string;
  readonly naming: TableNaming;
  readonly channels: ChannelNames;
  /** Request definitions registered by the clients and engines of this backend. */
  readonly requestNames: Set<string>;
  /** The executor of an operator session, or the transport when `raw` is absent. */
  execFor(raw?: TRaw): SqlExecutor;
  /**
   * The executor of an operator session, or the transport's reader when `raw`
   * is absent: for operator reads, which may be slow.
   */
  readFor(raw?: TRaw): SqlExecutor;
  /**
   * Run `fn` atomically: inside the operator session's own transaction when
   * `raw` is given, else in a transaction of its own.
   */
  atomic<R>(raw: TRaw | undefined, fn: (exec: SqlExecutor) => Promise<R>): Promise<R>;
}

export function createBackendContext<TRaw>(
  transport: SqlTransport<TRaw>,
  schemaName: string,
  tableNames: TableNameOverrides = {},
): BackendContext<TRaw> {
  const naming = new TableNaming(tableNames);
  const channels = new ChannelNames(schemaName, naming);
  transport = lookingAgainOnReap(transport, channels.workers);
  return {
    transport,
    schemaName,
    naming,
    channels,
    requestNames: new Set(),
    execFor: (raw) =>
      raw !== undefined ? transport.executorFromRaw(raw) : transport,
    readFor: (raw) =>
      raw !== undefined ? transport.executorFromRaw(raw) : transport.reader,
    atomic: (raw, fn) =>
      raw !== undefined
        ? fn(transport.executorFromRaw(raw))
        : transport.transaction((_raw, tx) => fn(tx)),
  };
}

/**
 * `transport`, whose subscribers are all called with an empty payload (look
 * again) when lost workers are reaped, by any driver on the store: what the
 * lost workers held may now be theirs to claim.
 */
function lookingAgainOnReap<TRaw>(
  transport: SqlTransport<TRaw>,
  workersChannel: string,
): SqlTransport<TRaw> {
  const subscribers = new Set<(payload: string) => void>();
  let listening: Promise<unknown> | null = null;
  const listenForReaps = () => {
    listening ??= transport
      .listen(workersChannel, (payload) => {
        // An empty payload is the transport's own resync, which reaches
        // every subscriber already.
        if (payload === "") return;
        for (const callback of [...subscribers]) callback("");
      })
      .catch((err: unknown) => {
        listening = null;
        throw err;
      });
    return listening;
  };
  return {
    query: (sql, params) => transport.query(sql, params),
    execMulti: (sql) => transport.execMulti(sql),
    transaction: (fn) => transport.transaction(fn),
    session: (fn) => transport.session(fn),
    reader: transport.reader,
    executorFromRaw: (raw) => transport.executorFromRaw(raw),
    acquireAdvisoryLock: (namespace, key, onLost) =>
      transport.acquireAdvisoryLock(namespace, key, onLost),
    close: () => transport.close(),
    async listen(channel, callback) {
      await listenForReaps();
      const unlisten = await transport.listen(channel, callback);
      subscribers.add(callback);
      return async () => {
        subscribers.delete(callback);
        await unlisten();
      };
    },
  };
}
