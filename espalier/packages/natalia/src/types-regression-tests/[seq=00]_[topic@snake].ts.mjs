export const description = "a numbered compile-time type regression suite";

export const minMatches = 1;

export const referenceImplementation = "packages/natalia/src/types-regression-tests/01_execution_model_and_entries.ts";

export const guidance = `Name with a two-digit prefix and snake_case topic (\`NN_topic_name.ts\`). Assert both positive inference with \`Assert<IsEqual<...>>\` and rejected shapes with \`@ts-expect-error\`.`;
