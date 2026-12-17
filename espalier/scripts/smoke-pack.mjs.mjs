export const description = "packs workspace tarballs and smoke-tests ESM, CJS, and strict TypeScript consumers";

export const guidance = `Invoked via \`pnpm smoke:pack\` (and in CI). Packs \`natalia\` and \`natalia-postgres\` into a temporary directory, verifies tarball contents and rewritten peer dependencies, and tests external ESM, CJS, strict \`nodenext\`/\`bundler\` TypeScript, and PGlite-only consumers.`;
