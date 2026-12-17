export const description = "`pg` transport: dedicated worker connection, liveness heartbeat, clock sampling, operator pool, and `LISTEN`/`NOTIFY`";

export const guidance = `Keeps one dedicated session connection for engine mutations, advisory liveness locks, remote clock probes (\`clock_timestamp()\`), and notifications, plus a lazy read-only operator pool for client queries and sessions.`;
