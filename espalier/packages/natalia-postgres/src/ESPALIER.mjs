export const description = "PostgreSQL and PGlite driver implementation";

export const fold = true;

export const guidance = `Import core engine contracts from \`"natalia"\` or \`"natalia/driver"\` rather than relative paths into \`packages/natalia/src/\`. Route all SQL database timestamps through \`now()\` so \`src/virtual-time.ts\` can substitute \`VirtualClock\` cleanly.`;
