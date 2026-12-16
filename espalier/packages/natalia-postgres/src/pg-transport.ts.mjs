export const description = "`pg` transport: dedicated worker connection, liveness heartbeat, operator pool, and `LISTEN`/`NOTIFY`";

export const guidance = `Keeps one dedicated session connection for engine mutations, advisory liveness locks, and notifications, plus a lazy read-only operator pool for client queries and sessions.`;
