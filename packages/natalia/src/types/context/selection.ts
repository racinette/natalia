import type { AwaitableEntry } from "./entries";
import type { ChannelHandle, ChannelReceiveCall } from "./io-accessors";
import type { MatchEventForProperty } from "./scope-results";

// =============================================================================
// SELECT — UNIFIED CHANNEL & ENTRY MULTIPLEXING (`ctx.select`)
// =============================================================================

/**
 * Channel handle shapes accepted as top-level properties in `ctx.select()`.
 *
 * - `ChannelReceiveCall<T>` (`channel.receive(...)`): one-shot; removed from
 *   `remaining` once it fires, and dropped without consuming a message if
 *   `select` exits early.
 * - `ChannelHandle<T>` (`ctx.channels.X`): streaming; yields messages
 *   indefinitely and never drops out of `remaining`.
 */
export type SelectableChannel = ChannelHandle<any> | ChannelReceiveCall<any>;

type InvalidSelectStructure = [
  "ctx.select() expects a top-level object whose properties are channel handles, channel.receive() calls, dispatched entries, arrays/tuples of entries, or maps of entries (channels are top-level keys only)",
];

type SelectPropertyValidation<V> =
  V extends SelectableChannel
    ? []
    : V extends AwaitableEntry<any>
      ? []
      : V extends readonly (infer Item)[]
        ? Item extends SelectableChannel
          ? InvalidSelectStructure
          : Item extends AwaitableEntry<any>
            ? []
            : InvalidSelectStructure
        : V extends ReadonlyMap<any, infer Item>
          ? Item extends SelectableChannel
            ? InvalidSelectStructure
            : Item extends AwaitableEntry<any>
              ? []
              : InvalidSelectStructure
          : InvalidSelectStructure;

export type SelectInputValidation<E> = E extends (...args: any[]) => any
  ? InvalidSelectStructure
  : E extends SelectableChannel | AwaitableEntry<any> | readonly unknown[] | ReadonlyMap<any, any>
    ? InvalidSelectStructure
    : E extends object
      ? {
          [K in keyof E]: SelectPropertyValidation<E[K]>;
        }[keyof E] extends []
        ? []
        : InvalidSelectStructure
      : InvalidSelectStructure;

export type SelectEventForProperty<TKey extends PropertyKey, TValue> =
  TValue extends ChannelHandle<infer TMsg>
    ? { key: TKey; message: TMsg }
    : TValue extends ChannelReceiveCall<infer TMsg>
      ? { key: TKey; message: TMsg }
      : MatchEventForProperty<TKey, TValue>;

/**
 * Discriminated union of events yielded by `ctx.select(handles)`.
 *
 * - Channel keys yield `{ key, message }`.
 * - Entry keys yield `{ key, result }` (plus `index` for arrays/tuples, `mapKey` for maps).
 */
export type SelectEvents<E> = E extends object
  ? {
      [K in keyof E & PropertyKey]: SelectEventForProperty<K, E[K]>;
    }[keyof E & PropertyKey]
  : never;

/**
 * Multiplexed async iterator returned by `ctx.select(handles)` across all
 * workflow and compensation contexts.
 *
 * `remaining` tracks keys that have not yet exhausted (one-shot entries and
 * `channel.receive()` calls drop out once yielded; raw `ChannelHandle` keys
 * remain permanently).
 */
export interface Selector<E> extends AsyncIterable<SelectEvents<E>> {
  readonly remaining: ReadonlySet<keyof E & string>;
}
