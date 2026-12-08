import type { TimeBoundary } from "../definitions/policies";
import type { AtomicResult, BlockingResult } from "./deterministic-handles";

/** Relative timeout (seconds) or absolute deadline for channel receive. */
export type ChannelReceiveDeadline = TimeBoundary;

// =============================================================================
// CHANNEL HANDLE, STREAM ACCESSOR, EVENT ACCESSOR (WORKFLOW INTERNAL)
// =============================================================================

/**
 * A one-shot receive future returned by `ChannelHandle.receive(...)`.
 *
 * Directly awaitable and can be passed into `ctx.select()` as a finite,
 * one-shot channel wait — the key is removed from `remaining` once the receive
 * resolves. If `select` exits early, an unresolved one-shot receive is dropped
 * without consuming a message.
 */
export interface ChannelReceiveCall<T> extends BlockingResult<T> {
  /** @internal Brand discriminator — do not access at runtime. */
  readonly _kind: "channel_receive_call";
}

/**
 * Channel handle on `ctx.channels`.
 * Can be used directly for `receive`, passed into `ctx.select()`, or async-iterated.
 * `T` is the decoded type (`InferOutput<Schema>`).
 */
export interface ChannelHandle<T> extends AsyncIterable<T> {
  /**
   * Receive a message from this channel (FIFO order).
   * Blocks until a message arrives.
   *
   * Returns a `ChannelReceiveCall<T>` that can be directly awaited or passed
   * into `ctx.select()` as a one-shot branch.
   */
  receive(): ChannelReceiveCall<T>;

  /**
   * Receive with a relative timeout (seconds) or absolute deadline.
   * Returns `undefined` when the deadline passes before a message arrives.
   */
  receive(timeoutOrDeadline: ChannelReceiveDeadline): ChannelReceiveCall<T | undefined>;

  /**
   * Receive with a relative timeout (seconds) or absolute deadline and an
   * explicit timeout default.
   * Returns `defaultValue` when the deadline passes before a message arrives.
   */
  receive<TDefault>(
    timeoutOrDeadline: ChannelReceiveDeadline,
    defaultValue: TDefault,
  ): ChannelReceiveCall<T | TDefault>;

  /**
   * Non-blocking poll — returns immediately.
   * Returns `undefined` if no message is available.
   */
  receiveNowait(): AtomicResult<T | undefined>;

  /**
   * Non-blocking poll with an explicit default.
   * Returns `defaultValue` if no message is available.
   */
  receiveNowait<TDefault>(defaultValue: TDefault): AtomicResult<T | TDefault>;

  /**
   * Async iteration over channel messages.
   */
  [Symbol.asyncIterator](): AsyncIterableIterator<T>;
}

/**
 * Stream accessor on `ctx.streams` (for writing from within the workflow).
 * `T` is the encoded type (`InferInput<Schema>`).
 *
 * `write` is a buffered operation — synchronous return at the public API,
 * committed in the next batch transaction. Returns the assigned monotonic
 * offset for this record within the instance's stream.
 */
export interface StreamAccessor<T> {
  write(data: T): number;
}

/**
 * Event accessor on `ctx.events` (for setting from within the workflow).
 *
 * `set` is a buffered operation — synchronous return.
 */
export interface EventAccessor {
  set(): void;
}

/**
 * Attribute accessor on `ctx.attributes` (for setting from within the workflow
 * or a compensation block body).
 *
 * `set` is a buffered operation — synchronous return.
 */
export interface AttributeAccessor<T> {
  set(value: T): void;
}
