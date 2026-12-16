import type {
  InferWorkflowArgsInput,
  InferWorkflowAttributes,
  InferWorkflowChannels,
  InferWorkflowChildren,
  InferWorkflowEvents,
  InferWorkflowExternal,
  InferWorkflowMetadataInput,
  InferWorkflowQueues,
  InferWorkflowRequests,
  InferWorkflowResult,
  InferWorkflowSteps,
  InferWorkflowStreams,
  InferWorkflowTopics,
  TimeBoundary,
  WorkflowResult,
} from "../types";
import type { InferIn, InferOut, MaybePromise, SlotMap } from "./shared";

// =============================================================================
// MOCK TYPES
// =============================================================================

export interface StepMockContext<TStep> {
  readonly args: TStep extends { readonly args: infer A } ? InferOut<A> : unknown;
  readonly signal: AbortSignal;
}

type StepResultInput<TStep> = TStep extends { readonly result: infer R }
  ? InferIn<R>
  : unknown;

export type StepMockFn<TStep> = (
  ctx: StepMockContext<TStep>,
) => MaybePromise<StepResultInput<TStep>>;

/** What a step's `undo` receives; `info` is the engine's view of the forward call. */
export interface StepCompensationMockContext<TStep> {
  readonly args: StepMockContext<TStep>["args"];
  readonly info: unknown;
}

export type StepMock<TStep> =
  | StepMockFn<TStep>
  | {
      readonly execute: StepMockFn<TStep>;
      /** Replaces the step's `undo`; required once a rollback reaches the step. */
      readonly compensation?: (
        ctx: StepCompensationMockContext<TStep>,
      ) => MaybePromise<unknown>;
    };

export interface RequestMockContext<TRequest> {
  readonly payload: TRequest extends { readonly payload: infer P }
    ? InferOut<P>
    : unknown;
  readonly signal: AbortSignal;
  /** Factories for the request's declared errors, as in a real handler. */
  readonly errors: Record<
    string,
    (message: string, options?: { readonly manual?: boolean; readonly details?: unknown }) => Error
  >;
}

type RequestResponseInput<TRequest> = TRequest extends {
  readonly response: infer R;
}
  ? InferIn<R>
  : unknown;

export type RequestMockFn<TRequest> = (
  ctx: RequestMockContext<TRequest>,
) => MaybePromise<RequestResponseInput<TRequest>>;

export type RequestMock<TRequest> =
  | RequestMockFn<TRequest>
  /** Park the request until the test calls `run.requests.<slot>.resolve(...)`. */
  | "manual"
  | {
      readonly handler: RequestMockFn<TRequest> | "manual";
      /** Replaces the request's compensation handler. */
      readonly compensation?: (ctx: {
        readonly payload: RequestMockContext<TRequest>["payload"];
        readonly forward: unknown;
        readonly signal: AbortSignal;
      }) => MaybePromise<unknown>;
    };

export interface ChildWorkflowMockContext<TChild> {
  readonly args: TChild extends { readonly args: infer A } ? InferOut<A> : unknown;
  /** Factories for the child's declared errors: `throw ctx.errors.X(message, details)`. */
  readonly errors: Record<string, (message: string, details?: unknown) => Error>;
  /** The child's own channels, to receive what the parent sends inside a scope. */
  readonly channels: Record<
    string,
    {
      receive(timeout?: TimeBoundary, defaultValue?: unknown): Promise<unknown>;
      receiveNowait(defaultValue?: unknown): Promise<unknown>;
    }
  >;
  /**
   * Register work to undo if the parent later rolls back. Handlers run in
   * reverse registration order, as part of the parent's LIFO unwind.
   */
  onCompensate(handler: () => MaybePromise<void>): void;
}

export type ChildWorkflowMock<TChild> = (
  ctx: ChildWorkflowMockContext<TChild>,
) => MaybePromise<
  TChild extends { readonly result: infer R } ? InferIn<R> : unknown
>;

export interface TestClockOptions {
  /** Where virtual time starts. Default: 2026-01-01T00:00:00Z. */
  readonly initialTime?: Date | number;
  /**
   * `"auto"` jumps to the next timer whenever the workflow is waiting only on
   * time; `"manual"` moves time only when the test advances the clock.
   * Default: `"auto"` for `execute()`, `"manual"` for `start()` and `resume()`.
   */
  readonly mode?: "auto" | "manual";
  /** Upper bound on automatic jumps before `AutoClockLimitError`. Default: 10000. */
  readonly maxAutoAdvances?: number;
}

export interface TestHarnessOptions<W> {
  readonly steps?: { readonly [K in keyof SlotMap<InferWorkflowSteps<W>>]?: StepMock<SlotMap<InferWorkflowSteps<W>>[K]> };
  readonly requests?: { readonly [K in keyof SlotMap<InferWorkflowRequests<W>>]?: RequestMock<SlotMap<InferWorkflowRequests<W>>[K]> };
  readonly childWorkflows?: { readonly [K in keyof SlotMap<InferWorkflowChildren<W>>]?: ChildWorkflowMock<SlotMap<InferWorkflowChildren<W>>[K]> };
  /** Override the workflow's patch flags for this harness. */
  readonly patches?: Readonly<Record<string, boolean>>;
  readonly clock?: TestClockOptions;
  /** History exported from another run; required by `resume()`. */
  readonly initialHistory?: TestHistorySnapshot;
}

/** Opaque durable state of a run, produced by `run.exportHistory()`. */
export interface TestHistorySnapshot {
  readonly workflowName: string;
  readonly idempotencyKey: string;
  readonly nowMs: number;
  /** @internal */
  readonly data: Map<string, unknown>;
}

// =============================================================================
// SPY & RUN TYPES
// =============================================================================

export interface CallSpy<TCall> {
  /** One entry per invocation, in order (retries included). */
  readonly calls: readonly TCall[];
}

export interface TestRunSpies<W> {
  readonly steps: { readonly [K in keyof SlotMap<InferWorkflowSteps<W>>]: CallSpy<StepMockContext<SlotMap<InferWorkflowSteps<W>>[K]>["args"]> };
  readonly requests: { readonly [K in keyof SlotMap<InferWorkflowRequests<W>>]: CallSpy<RequestMockContext<SlotMap<InferWorkflowRequests<W>>[K]>["payload"]> };
  readonly childWorkflows: { readonly [K in keyof SlotMap<InferWorkflowChildren<W>>]: CallSpy<ChildWorkflowMockContext<SlotMap<InferWorkflowChildren<W>>[K]>["args"]> };
  readonly queues: { readonly [K in keyof SlotMap<InferWorkflowQueues<W>>]: { readonly enqueued: readonly { readonly message: unknown; readonly priority: number }[] } };
  readonly topics: { readonly [K in keyof SlotMap<InferWorkflowTopics<W>>]: { readonly published: readonly { readonly record: unknown; readonly metadata: unknown }[] } };
  readonly externalWorkflows: {
    readonly [K in keyof SlotMap<InferWorkflowExternal<W>>]: {
      readonly started: readonly { readonly args: unknown; readonly metadata: unknown; readonly idempotencyKey: string }[];
      readonly channelSends: readonly { readonly idempotencyKey: string; readonly channel: string; readonly message: unknown }[];
    };
  };
  readonly attributes: { readonly [K in keyof SlotMap<InferWorkflowAttributes<W>>]: { readonly history: readonly unknown[]; readonly value: unknown } };
  readonly streams: { readonly [K in keyof SlotMap<InferWorkflowStreams<W>>]: { readonly written: readonly unknown[] } };
  readonly events: { readonly [K in keyof SlotMap<InferWorkflowEvents<W>>]: { readonly isSet: boolean } };
  readonly compensations: {
    /** Step slots whose mocked `undo` ran, in execution order. */
    readonly executed: readonly { readonly step: string; readonly args: unknown; readonly info: unknown }[];
  };
}

export interface TestRunClock {
  now(): Date;
  /** Move time forward by `seconds`, firing due timers, then wait until idle. */
  advance(seconds: number): Promise<void>;
  advanceTo(target: Date | number): Promise<void>;
  /** Jump to the next pending timer. Resolves `false` when there is none. */
  advanceToNextTimer(): Promise<boolean>;
}

export interface TestRun<W> extends TestRunSpies<W> {
  /** Settled outcome. Rejects if the workflow halts or calls an unmocked dependency. */
  wait(): Promise<WorkflowResult<InferWorkflowResult<W>>>;
  /** Resolves once the workflow has stopped making progress (parked or settled). */
  waitUntilIdle(): Promise<void>;
  readonly clock: TestRunClock;
  readonly channels: { readonly [K in keyof SlotMap<InferWorkflowChannels<W>>]: { send(message: InferIn<SlotMap<InferWorkflowChannels<W>>[K]>): Promise<void> } };
  readonly requests: TestRunSpies<W>["requests"] & {
    readonly [K in keyof SlotMap<InferWorkflowRequests<W>>]: {
      /** Resolve the oldest request of this slot parked by a `"manual"` mock. */
      resolve(response: RequestResponseInput<SlotMap<InferWorkflowRequests<W>>[K]>): Promise<void>;
    };
  };
  sigterm(): Promise<void>;
  sigkill(): Promise<void>;
  /** Capture the durable history, to replay under another workflow version. */
  exportHistory(): TestHistorySnapshot;
  /** Stop the run's engine. Called automatically once `wait()` settles. */
  dispose(): Promise<void>;
}

export interface StartOptions<W> {
  readonly metadata?: InferWorkflowMetadataInput<W>;
  readonly seed?: string;
  readonly deadline?: TimeBoundary;
}

export interface TestHarness<W> {
  /** Run to completion on an auto-advancing clock and return the outcome. */
  execute(
    args: InferWorkflowArgsInput<W>,
    options?: StartOptions<W>,
  ): Promise<WorkflowResult<InferWorkflowResult<W>>>;
  /** Start a run the test drives step by step (manual clock by default). */
  start(
    args: InferWorkflowArgsInput<W>,
    options?: StartOptions<W>,
  ): Promise<TestRun<W>>;
  /** Continue the run captured in `options.initialHistory` with this workflow's code. */
  resume(): Promise<TestRun<W>>;
  /** Spies of the most recent run started through this harness. */
  readonly lastRun: TestRun<W>;
}
