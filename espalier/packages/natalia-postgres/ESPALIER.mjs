export const description = "PostgreSQL and PGlite storage driver package (`natalia-postgres`)";

export const guidance = `Implements \`natalia/driver\`'s \`StorageBackend\` for PostgreSQL 14+ (\`pg\`) and in-process PGlite (\`@electric-sql/pglite\`), using Kysely for typed queries and the \`_live\` / \`_archive\` table layout specified in \`docs/implementation-details/storage-postgresql.md\`.

Public entry points:
- \`natalia-postgres\` (\`src/index.ts\`) — \`createPostgresDriver\`
- \`natalia-postgres/pglite\` (\`src/pglite.ts\`) — \`createPgliteDriver\`

Run \`pnpm --filter natalia-postgres test\` for in-process PGlite tests and \`pnpm test:pg\` for real PostgreSQL integration and conformance tests.`;
