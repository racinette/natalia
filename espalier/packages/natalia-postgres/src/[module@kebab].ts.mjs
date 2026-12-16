export const description = "a SQL domain operation module backing `postgres-backend.ts`";

export const minMatches = 1;

export const referenceImplementation = "packages/natalia-postgres/src/workflow-runtime.ts";

export const guidance = `Implements a cohesive subset of \`StorageBackend\` queries or mutations (workflows, archive, inbox, wakes, compensations, attempts, halts, primitives, requests, queues, topics, schedules, predicate compilation, or codec).`;
