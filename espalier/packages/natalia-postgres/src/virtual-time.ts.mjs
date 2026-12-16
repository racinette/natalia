export const description = "virtual-clock SQL rewriting (`now()` substitution) and clock guard";

export const guidance = `Rewrites \`now()\` in SQL statements when a \`VirtualClock\` is configured and rejects other database clock functions (\`current_timestamp\`, \`clock_timestamp()\`, etc.) that virtual time cannot govern.`;
