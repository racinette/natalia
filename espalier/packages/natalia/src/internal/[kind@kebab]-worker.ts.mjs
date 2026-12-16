export const description = "a background primitive worker loop (queues, requests, schedules, topics)";

export const minMatches = 1;

export const referenceImplementation = "packages/natalia/src/internal/queue-worker.ts";

export const guidance = `Implements the claim, execution, retry, and wake loop for one non-workflow primitive registered on \`WorkflowEngine\`.`;
