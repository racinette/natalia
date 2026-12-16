export const description = "Core durable workflow engine package (`natalia`)";

export const guidance = `Core package exposing four public entry points:

- \`natalia\` (\`src/index.ts\`) — definition helpers, \`WorkflowEngine\`, \`createWorkflowClient\`, public types, and errors
- \`natalia/driver\` (\`src/driver.ts\`) — \`StorageBackend\` storage protocol and helpers shared with driver packages
- \`natalia/search\` (\`src/search.ts\`) — row-scoped predicate and sort DSL for search queries
- \`natalia/testing\` (\`src/testing.ts\`) — mocked workflow/compensation harnesses, \`VirtualClock\`, and \`createMemoryDriver\`

Run \`pnpm --filter natalia test\` for unit and memory-conformance tests, and \`pnpm --filter natalia typecheck\` to verify the type surface and \`src/types-regression-tests/\`.`;
