export const description = "Driver-agnostic conformance suite shared across all storage drivers";

export const guidance = `Imported by \`packages/natalia/test/memory-conformance.test.ts\`, \`packages/natalia-postgres/test/pglite-conformance.test.ts\`, and \`packages/natalia-postgres/test/pg/postgres-conformance.pg.ts\`. Every \`StorageBackend\` behavior that must agree across drivers belongs here.`;
