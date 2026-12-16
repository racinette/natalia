export const description = "Compile-time TypeScript type regression tests";

export const guidance = `Verified by \`pnpm typecheck\` (not executed at runtime). Uses \`Assert\`, \`IsEqual\`, and \`@ts-expect-error\` to guard public type inference, negative assignability, and API contracts.`;
