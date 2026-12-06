// Browser stand-ins for the few Node APIs the server modules touch. Only used by the static demo build.
const g = globalThis as unknown as { process?: unknown };
g.process ??= { env: {}, hrtime: { bigint: () => BigInt(Math.round(performance.now() * 1e6)) } };
export {};
