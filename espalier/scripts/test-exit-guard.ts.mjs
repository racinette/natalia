export const description = "test-runner preload hook that fails files with leaked handles";

export const guidance = `Preloaded via \`--import ../../scripts/test-exit-guard.ts\` by package test scripts. Uses an unref'd post-suite timer so clean tests pay zero overhead while leaked pools, timers, or handles fail the file instead of hanging.`;
