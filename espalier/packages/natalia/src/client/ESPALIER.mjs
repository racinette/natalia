export const description = "Workflow client handle, namespace, and watch-loop builders";

export const guidance = `Domain-sliced implementation modules backing \`src/client.ts\` (\`AbstractWorkflowClient\`). Each module builds one operator surface (primitive plane & attached children, workflows & external lineage, step compensations, requests & request compensations, or messaging/schedules).`;
