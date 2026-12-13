import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type StorageBackend,
} from "../../src/internal/storage-backend";
import type { ConformanceDriver } from "./harness";

/** What a crashed engine gets back from storage. */
export class StorageSevered extends Error {
  constructor() {
    super("storage severed: this engine has crashed");
    this.name = "StorageSevered";
  }
}

/**
 * A view of `driver` that can be cut off from storage, to stand in for a
 * process that dies. Once `crash()` is called, every storage call made
 * through the view fails, notifications stop reaching it, and the topic
 * consumer locks it held are let go (as a dead process's connection would
 * drop them). Nothing it does afterwards is written: an engine built on the
 * view keeps running in this process, but to storage and to other engines it
 * is gone, and the claims it held only come free when their leases run out.
 *
 * The view does not own `driver`: closing it does nothing.
 */
export function crashable(driver: ConformanceDriver): {
  readonly driver: ConformanceDriver;
  crash(): Promise<void>;
} {
  const backend = getStorageBackend(driver);
  let crashed = false;
  const heldLocks = new Set<() => Promise<void>>();

  const severedBackend = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || property === "registerDefinitions") {
        return value;
      }
      const method = value as (...args: unknown[]) => unknown;
      const name = String(property);

      if (name.startsWith("subscribe")) {
        // Deliveries stop at the crash; unsubscribing still reaches storage
        // so the scenario leaves no listener behind.
        return async (...args: unknown[]) => {
          if (crashed) throw new StorageSevered();
          const wrapped = args.map((arg) =>
            typeof arg === "function"
              ? (...cbArgs: unknown[]) => {
                  if (!crashed) (arg as (...a: unknown[]) => unknown)(...cbArgs);
                }
              : arg,
          );
          return method.apply(target, wrapped);
        };
      }

      if (name === "tryAcquireTopicConsumerLock") {
        return async (...args: unknown[]) => {
          if (crashed) throw new StorageSevered();
          const release = (await method.apply(target, args)) as
            | (() => Promise<void>)
            | null;
          if (!release) return null;
          heldLocks.add(release);
          return async () => {
            heldLocks.delete(release);
            if (crashed) throw new StorageSevered();
            await release();
          };
        };
      }

      return (...args: unknown[]) => {
        if (crashed) return Promise.reject(new StorageSevered());
        return method.apply(target, args);
      };
    },
  }) as StorageBackend<unknown>;

  const view = new Proxy(driver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return severedBackend;
      if (property === "close") return async () => undefined;
      if (property === "session") {
        return (fn: Parameters<ConformanceDriver["session"]>[0]) =>
          crashed ? Promise.reject(new StorageSevered()) : target.session(fn);
      }
      if (property === "ensureSchema") {
        const ensure = Reflect.get(target, property, receiver) as (
          ...args: unknown[]
        ) => Promise<void>;
        return (...args: unknown[]) =>
          crashed ? Promise.reject(new StorageSevered()) : ensure.apply(target, args);
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    driver: view,
    async crash() {
      crashed = true;
      const locks = [...heldLocks];
      heldLocks.clear();
      await Promise.all(locks.map((release) => release().catch(() => undefined)));
    },
  };
}
