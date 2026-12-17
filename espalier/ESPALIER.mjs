export const description = "Natalia durable workflow engine monorepo";

export const guidance = `Natalia is a type-safe durable workflow engine implemented as a pnpm TypeScript monorepo.

## Workspace packages

- \`packages/natalia/\` — core engine, definition helpers, client, \`natalia/search\` predicates, \`natalia/testing\` harness and in-memory driver, and the \`natalia/driver\` storage protocol.
- \`packages/natalia-postgres/\` — PostgreSQL (\`pg\`) and in-process PGlite storage drivers implementing \`StorageBackend\`.

## Verification commands

- \`pnpm build\` — build all workspace packages
- \`pnpm typecheck\` — run TypeScript typechecking (including compile-time type regression tests)
- \`pnpm lint\` — run ESLint across the repository
- \`pnpm test\` — run unit, memory-conformance, and PGlite tests
- \`pnpm test:pg\` — run real PostgreSQL integration and conformance tests (requires a running PostgreSQL instance)
- \`pnpm espalier:lint\` — validate repository structure and rules
- \`pnpm espalier:check\` — verify generated \`AGENTS.MD\` maps are up to date
- \`pnpm espalier:test\` — run unit tests for custom espalier lint rules
- \`pnpm smoke:pack\` — pack workspace tarballs and verify ESM, CJS, and strict TypeScript consumers

## Repository conventions

- Use static top-level \`import\` statements; avoid dynamic \`import()\` unless strictly required.
- Do not format with Prettier; match the surrounding file's formatting.
- Never use \`Record<string, never>\` as an empty intersection operand in conditional types; use \`Record<never, never>\` so no string index signature leaks into the intersected type.
- User-facing docs in \`docs/\` describe what a feature is and how to use it without design history; code comments state what and why, not history.
`;
