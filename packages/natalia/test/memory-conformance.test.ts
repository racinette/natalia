import { createMemoryDriver } from "../src/drivers/memory";
import { runDriverConformance } from "./conformance";

runDriverConformance({
  name: "memory",
  createDriver: async (options) =>
    createMemoryDriver({
      clock: options?.clock,
      retention: options?.retention,
    }),
});
