export const description = "Public TypeScript type system modules";

export const guidance = `Type-only modules forming Natalia's public type surface (re-exported via \`src/types.ts\`). Generic bounds may use \`any\` (permitted by \`eslint.config.mjs\` here). Never use \`Record<string, never>\` as an empty intersection operand—use \`Record<never, never>\` so no string index signature leaks onto the intersected type.`;
