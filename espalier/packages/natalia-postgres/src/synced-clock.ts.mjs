export const description = "monotonic-anchored remote database clock (`SyncedClock`)";

export const guidance = `Calibrates a \`RuntimeClock\` offset against PostgreSQL \`clock_timestamp()\` samples using Cristian's midpoint estimator, failing fast if read before \`ready()\`.`;
