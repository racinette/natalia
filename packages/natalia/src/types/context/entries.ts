import type { SchemaOutput, ZodSchema } from "../json-input";
import type { RetryPolicyOptions, TimeBoundary } from "../definitions/policies";

declare const nataliaEntryBrand: unique symbol;
declare const nataliaEntryValue: unique symbol;
declare const stepEntryBrand: unique symbol;
declare const workflowEntryBrand: unique symbol;
declare const requestEntryBrand: unique symbol;

export interface AwaitableEntry<T> extends PromiseLike<T> {
  readonly [nataliaEntryBrand]: true;
  readonly [nataliaEntryValue]?: T;
}

export interface StepEntry<T> extends AwaitableEntry<T> {
  readonly [stepEntryBrand]: true;
}

export interface WorkflowEntry<T> extends AwaitableEntry<T> {
  readonly [workflowEntryBrand]: true;
}

export interface RequestEntry<T> extends AwaitableEntry<T> {
  readonly [requestEntryBrand]: true;
}

export interface StepCallOptions {
  readonly retry?: RetryPolicyOptions;
}

export interface StepTimeoutCallOptions extends StepCallOptions {
  readonly timeout: StepBoundary;
}

export type StepBoundary =
  | TimeBoundary
  | { maxAttempts: number; seconds?: number }
  | { seconds: number; maxAttempts?: number }
  | { deadline: Date; maxAttempts?: number };

export interface StepAccessor<TArgsSchema extends ZodSchema, TResult> {
  (args: SchemaOutput<TArgsSchema>): StepEntry<TResult>;
  (
    args: SchemaOutput<TArgsSchema>,
    opts: StepTimeoutCallOptions,
  ): StepEntry<TimeoutResult<TResult>>;
  (
    args: SchemaOutput<TArgsSchema>,
    opts: StepCallOptions,
  ): StepEntry<TResult>;
}

export type TimeoutResult<T> =
  | { ok: true; result: T }
  | { ok: false; status: "timeout" };

export interface JoinOptions {
  readonly timeout: TimeBoundary;
}

export type JoinTimeoutResult = { ok: false; status: "join_timeout" };

export type JoinResult<H> = H extends AwaitableEntry<infer T> ? T : never;
