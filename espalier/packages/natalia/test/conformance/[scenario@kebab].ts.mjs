export const description = "a driver conformance scenario group or fixture module";

export const minMatches = 1;

export const referenceImplementation = "packages/natalia/test/conformance/workflows.ts";

export const guidance = `Register every new top-level scenario function in \`test/conformance/index.ts\`. Clean up all created engines and drivers before returning so drivers never leak open connections or schemas.`;
