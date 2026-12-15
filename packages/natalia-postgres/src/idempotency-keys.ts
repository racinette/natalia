import type { SqlExecutor } from "./sql-transport";
import { quotePgIdentifier } from "./table-names";

/**
 * The tables of records started under an idempotency key: the key table
 * (`idempotency_key` primary key, the `id` of the record it started) and the
 * live and archive tables the record lives in.
 *
 * A single `UNIQUE` index cannot span live and archive (and TimescaleDB
 * hypertables refuse one without the partitioning column), so the key table
 * is what makes concurrent starts with one key agree on one record. A key is
 * held while its record is live or archived.
 */
export interface KeyedTables {
  readonly schemaName: string;
  readonly keys: string;
  readonly live: string;
  readonly archive: string;
}

export type KeyTaken =
  | { readonly taken: true }
  | { readonly taken: false; readonly id: string };

function qualified(tables: KeyedTables) {
  const q = (table: string) =>
    `${quotePgIdentifier(tables.schemaName)}.${quotePgIdentifier(table)}`;
  return { keys: q(tables.keys), live: q(tables.live), archive: q(tables.archive) };
}

/**
 * Record `key` as starting record `id`, or report the record it already
 * started. Call it in the transaction that inserts the record. A start with the
 * same key that has not committed yet makes this wait for it. A key whose
 * record is gone from both tables (removed outside the sweep, such as by a
 * TimescaleDB chunk drop) is taken over.
 */
export async function takeIdempotencyKey(
  exec: SqlExecutor,
  tables: KeyedTables,
  key: string,
  id: string,
): Promise<KeyTaken> {
  const t = qualified(tables);
  for (;;) {
    const inserted = await exec.query(
      `INSERT INTO ${t.keys} (idempotency_key, id) VALUES ($1::text, $2::text)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [key, id],
    );
    if (inserted.rowCount > 0) return { taken: true };

    const existing = await exec.query<{ id: string; kept: boolean }>(
      `SELECT k.id,
              EXISTS (SELECT 1 FROM ${t.live} l WHERE l.id = k.id)
                OR EXISTS (SELECT 1 FROM ${t.archive} a WHERE a.id = k.id) AS kept
       FROM ${t.keys} k
       WHERE k.idempotency_key = $1::text`,
      [key],
    );
    const held = existing.rows[0];
    // Freed by the sweep since the insert: try again.
    if (!held) continue;
    if (held.kept) return { taken: false, id: held.id };

    const takenOver = await exec.query(
      `UPDATE ${t.keys} SET id = $2::text
       WHERE idempotency_key = $1::text AND id = $3::text`,
      [key, id, held.id],
    );
    if (takenOver.rowCount > 0) return { taken: true };
  }
}

/** The id of the record `key` started, if the key is still held. */
export async function findIdByKey(
  exec: SqlExecutor,
  tables: KeyedTables,
  key: string,
): Promise<string | undefined> {
  const res = await exec.query<{ id: string }>(
    `SELECT id FROM ${qualified(tables).keys} WHERE idempotency_key = $1::text`,
    [key],
  );
  return res.rows[0]?.id;
}

/**
 * Free up to `limit` keys whose record is neither live nor archived, so a key
 * can start a record again once retention has purged the last one.
 */
export async function sweepFreedKeys(
  exec: SqlExecutor,
  tables: KeyedTables,
  limit: number,
): Promise<number> {
  const t = qualified(tables);
  const res = await exec.query(
    `DELETE FROM ${t.keys}
     WHERE ctid IN (
       SELECT k.ctid FROM ${t.keys} k
       WHERE NOT EXISTS (SELECT 1 FROM ${t.live} l WHERE l.id = k.id)
         AND NOT EXISTS (SELECT 1 FROM ${t.archive} a WHERE a.id = k.id)
       LIMIT $1::int
     )`,
    [limit],
  );
  return res.rowCount;
}
