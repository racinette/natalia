import { NATALIA_TABLES, qualifiedTable } from "./ddl";
import type { SqlExecutor } from "./sql-transport";

/**
 * The static tables of records started under `(definition_name, idempotency_key)`:
 * the key table (`PRIMARY KEY (definition_name, idempotency_key)` -> `id`) and
 * the live and archive tables the record lives in.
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

export function workflowKeyTables(schemaName: string): KeyedTables {
  return {
    schemaName,
    keys: NATALIA_TABLES.workflow_keys,
    live: NATALIA_TABLES.workflows_live,
    archive: NATALIA_TABLES.workflows_archive,
  };
}

export function scheduleKeyTables(schemaName: string): KeyedTables {
  return {
    schemaName,
    keys: NATALIA_TABLES.schedule_keys,
    live: NATALIA_TABLES.schedules_live,
    archive: NATALIA_TABLES.schedules_archive,
  };
}

export type KeyTaken =
  | { readonly taken: true }
  | { readonly taken: false; readonly id: string };

function qualified(tables: KeyedTables) {
  return {
    keys: qualifiedTable(tables.schemaName, tables.keys),
    live: qualifiedTable(tables.schemaName, tables.live),
    archive: qualifiedTable(tables.schemaName, tables.archive),
  };
}

/**
 * Record `(definitionName, key)` as starting record `id`, or report the record
 * it already started. Call it in the transaction that inserts the record. A
 * start with the same key that has not committed yet makes this wait for it. A
 * key whose record is gone from both tables (removed outside the sweep, such
 * as by a TimescaleDB chunk drop) is taken over.
 */
export async function takeIdempotencyKey(
  exec: SqlExecutor,
  tables: KeyedTables,
  definitionName: string,
  key: string,
  id: string,
): Promise<KeyTaken> {
  const t = qualified(tables);
  for (;;) {
    const inserted = await exec.query(
      `INSERT INTO ${t.keys} (definition_name, idempotency_key, id)
       VALUES ($1::text, $2::text, $3::text)
       ON CONFLICT (definition_name, idempotency_key) DO NOTHING
       RETURNING id`,
      [definitionName, key, id],
    );
    if (inserted.rowCount > 0) return { taken: true };

    const existing = await exec.query<{ id: string; kept: boolean }>(
      `SELECT k.id,
              EXISTS (SELECT 1 FROM ${t.live} l WHERE l.id = k.id)
                OR EXISTS (SELECT 1 FROM ${t.archive} a WHERE a.id = k.id) AS kept
       FROM ${t.keys} k
       WHERE k.definition_name = $1::text
         AND k.idempotency_key = $2::text`,
      [definitionName, key],
    );
    const held = existing.rows[0];
    // Freed by the sweep since the insert: try again.
    if (!held) continue;
    if (held.kept) return { taken: false, id: held.id };

    const takenOver = await exec.query(
      `UPDATE ${t.keys} SET id = $3::text
       WHERE definition_name = $1::text
         AND idempotency_key = $2::text
         AND id = $4::text`,
      [definitionName, key, id, held.id],
    );
    if (takenOver.rowCount > 0) return { taken: true };
  }
}

/** The id of the record `(definitionName, key)` started, if the key is still held. */
export async function findIdByKey(
  exec: SqlExecutor,
  tables: KeyedTables,
  definitionName: string,
  key: string,
): Promise<string | undefined> {
  const res = await exec.query<{ id: string }>(
    `SELECT id FROM ${qualified(tables).keys}
     WHERE definition_name = $1::text AND idempotency_key = $2::text`,
    [definitionName, key],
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
