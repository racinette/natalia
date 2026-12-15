import { createHash, randomUUID } from "node:crypto";
import { sql, type RawBuilder } from "kysely";
import type { StorageBackend, WorkerRegistration } from "natalia/driver";
import type { BackendContext } from "./context";
import { notify } from "./kysely";
import { quotePgIdentifier } from "./table-names";

export const WORKERS_TABLE = "natalia_workers";
export const WORKERS_LOCK_KEY_SEQUENCE = "natalia_workers_lock_key_seq";

/**
 * The advisory lock namespace of the worker registrations in `schemaName`.
 * Lock keys come from a sequence of the schema, while advisory locks are
 * shared by the whole database: the namespace keeps two schemas' keys apart.
 * It lies in [2^30, 2^31), clear of the topic consumers' namespace 2.
 */
export function workerLockNamespace(schemaName: string): number {
  const digest = createHash("sha256").update(`natalia:workers:${schemaName}`).digest();
  return (digest.readUInt32BE(0) & 0x3fffffff) | 0x40000000;
}

/** How many fresh lock keys to try before giving up on registering. */
const REGISTER_ATTEMPTS = 10;

function qualified<TRaw>(ctx: BackendContext<TRaw>, name: string): string {
  return `${quotePgIdentifier(ctx.schemaName)}.${quotePgIdentifier(name)}`;
}

/**
 * Whether the worker in `ownerColumn` is registered: what it claimed is still
 * its own. A registered worker that is gone holds its work until it is
 * reaped.
 */
export function heldByWorker<TRaw>(
  ctx: BackendContext<TRaw>,
  ownerColumn: string,
): RawBuilder<boolean> {
  return sql<boolean>`exists (select 1 from ${sql.raw(qualified(ctx, WORKERS_TABLE))} w where w.id = ${sql.ref(ownerColumn)})`;
}

/** The negation of `heldByWorker`: no registered worker holds the row. */
export function freeOfWorkers<TRaw>(
  ctx: BackendContext<TRaw>,
  ownerColumn: string,
): RawBuilder<boolean> {
  return sql<boolean>`not ${heldByWorker(ctx, ownerColumn)}`;
}

/**
 * Worker registrations. A worker holds the session advisory lock
 * `(workerLockNamespace(schema), lock_key)` on the transport's lock session
 * for as long as it is registered; a registration whose lock is free belongs to a worker that is
 * gone, and `reapLostWorkers` removes it.
 */
export function workerMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): Pick<StorageBackend<TRaw>, "registerWorker" | "reapLostWorkers"> {
  const workers = qualified(ctx, WORKERS_TABLE);
  const sequence = qualified(ctx, WORKERS_LOCK_KEY_SEQUENCE);
  const namespace = workerLockNamespace(ctx.schemaName);

  return {
    async registerWorker(): Promise<WorkerRegistration> {
      const workerId = `worker-${randomUUID()}`;
      const lostCallbacks = new Set<() => void>();
      let ended = false;
      const onSessionLost = () => {
        if (ended) return;
        ended = true;
        for (const callback of [...lostCallbacks]) callback();
      };

      let unlock: (() => Promise<void>) | null = null;
      for (let attempt = 0; unlock === null; attempt++) {
        if (attempt === REGISTER_ATTEMPTS) {
          throw new Error("Could not take a free worker lock key");
        }
        const next = await ctx.transport.query<{ key: number }>(
          `SELECT nextval('${sequence}')::int AS key`,
        );
        const key = next.rows[0]?.key;
        if (key === undefined) continue;
        // A key in use by a live session (after the sequence wrapped) is
        // skipped. Locked first, registered second: a reaper never sees the
        // registration of a live worker without its lock.
        unlock = await ctx.transport.acquireAdvisoryLock(
          namespace,
          key,
          onSessionLost,
        );
        if (unlock === null) continue;
        try {
          await ctx.transport.query(
            `WITH stale AS (DELETE FROM ${workers} WHERE lock_key = $2::int)
             INSERT INTO ${workers} (id, lock_key) VALUES ($1::text, $2::int)`,
            [workerId, key],
          );
        } catch (err) {
          await unlock();
          throw err;
        }
      }
      const release = unlock;

      return {
        workerId,
        onLost(callback) {
          lostCallbacks.add(callback);
          return () => lostCallbacks.delete(callback);
        },
        async release() {
          if (ended) return;
          ended = true;
          await ctx.transport.transaction(async (_raw, tx) => {
            await tx.query(`DELETE FROM ${workers} WHERE id = $1::text`, [workerId]);
            await notify(tx, ctx.channels.workers, "released");
          });
          await release();
        },
        async abandon() {
          ended = true;
          await release();
        },
      };
    },

    async reapLostWorkers() {
      return ctx.transport.transaction(async (_raw, tx) => {
        const reaped = await tx.query<{ id: string }>(
          `DELETE FROM ${workers}
           WHERE id IN (
             SELECT w.id FROM ${workers} w
             WHERE NOT EXISTS (
               SELECT 1 FROM pg_locks l
               WHERE l.locktype = 'advisory' AND l.granted
                 AND l.classid = ${namespace}
                 AND l.objid = w.lock_key::oid
                 AND l.objsubid = 2
             )
             FOR UPDATE SKIP LOCKED
           )
           RETURNING id`,
        );
        if (reaped.rowCount > 0) await notify(tx, ctx.channels.workers, "reaped");
        return reaped.rowCount;
      });
    },
  };
}
