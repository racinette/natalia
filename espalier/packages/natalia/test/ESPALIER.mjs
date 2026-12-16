export const description = "Core unit tests and shared driver conformance suite";

export const fold = true;

export const guidance = `Tests use \`node:test\` and run with \`scripts/test-exit-guard.ts\` preloaded so leaked timers, engines, or drivers fail the file. Always stop engines and close drivers in \`finally\` or \`t.after\`.`;
