export const description = "AST-based in-memory mutation testing runner for core state machines";

export const guidance = `Invoked via \`pnpm mutate <source-file.ts> --test <test-file.ts> ...\`. Mutates TypeScript AST operators, boolean literals, and branch conditions in memory via a Node preload hook (never touching workspace files on disk) and reports surviving mutants.`;
