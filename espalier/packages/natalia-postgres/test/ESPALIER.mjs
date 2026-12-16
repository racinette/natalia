export const description = "In-process PGlite tests and real PostgreSQL integration suites";

export const fold = true;

export const guidance = `Always close \`PGlite\` instances, drivers, and engines in \`finally\` or \`t.after\` so \`scripts/test-exit-guard.ts\` passes cleanly. In-process PGlite tests live directly in \`test/*.test.ts\`; real PostgreSQL tests live in \`test/pg/*.pg.ts\`.`;
