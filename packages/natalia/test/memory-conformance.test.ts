import { createMemoryDriver } from "../src/drivers/memory";
import { runDriverConformance } from "./conformance";

runDriverConformance({
  name: "memory",
  createDriver: async () => createMemoryDriver(),
});
