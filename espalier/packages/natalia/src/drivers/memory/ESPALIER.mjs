export const description = "In-memory storage driver internals";

export const guidance = `Implements \`StorageBackend\` completely in memory using \`RuntimeClock\` for all timestamps and deadlines so tests with \`VirtualClock\` stay deterministic.`;
