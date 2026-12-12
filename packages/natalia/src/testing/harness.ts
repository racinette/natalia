import { createMemoryDriverFromStore } from "../drivers/memory";
import { MemoryStore, type MemoryTransaction } from "../drivers/memory/store";
import { releaseWorkflowLeases } from "../drivers/memory/workflows";
import { WorkflowEngine } from "../engine";
import { VirtualClock } from "../internal/clock";
import {
  AutoClockLimitError,
  UnmockedDependencyError,
  WorkflowHaltedInTestError,
  WorkflowIdleTimeoutError,
} from "../internal/errors";
import type {
  RawRuntimeRequestDef,
  RawRuntimeStepDef,
  RawRuntimeWorkflowDef,
} from "../internal/saga-helpers";
import {
  STORAGE_BACKEND_SYMBOL,
  type StorageBackend,
  type WorkflowNewEventInput,
  type WorkflowOutboundCommand,
} from "../internal/storage-backend";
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
import type { StandardSchemaV1 } from "../types/standard-schema";
import {
  PASSTHROUGH_SCHEMA,
  type InferIn,
  type InferOut,
  type MaybePromise,
  type SlotMap,
} from "./shared";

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

// =============================================================================
// IMPLEMENTATION
// =============================================================================

type AnyRecord = Record<string, unknown>;
type LooseMock = ((ctx: never) => unknown) | "manual" | AnyRecord | undefined;

const SYNTHETIC_IDENTITY_KEY = "natalia-test-run";
const MOCK_SAGA_STEP = "__nataliaMockCompensation";

interface Recorder {
  readonly steps: Record<string, { calls: unknown[] }>;
  readonly requests: Record<string, { calls: unknown[] }>;
  readonly childWorkflows: Record<string, { calls: unknown[] }>;
  readonly queues: Record<string, { enqueued: { message: unknown; priority: number }[] }>;
  readonly topics: Record<string, { published: { record: unknown; metadata: unknown }[] }>;
  readonly externalWorkflows: Record<
    string,
    {
      started: { args: unknown; metadata: unknown; idempotencyKey: string }[];
      channelSends: { idempotencyKey: string; channel: string; message: unknown }[];
    }
  >;
  readonly attributes: Record<string, { history: unknown[]; value: unknown }>;
  readonly streams: Record<string, { written: unknown[] }>;
  readonly events: Record<string, { isSet: boolean }>;
  readonly compensations: { executed: { step: string; args: unknown; info: unknown }[] };
}

function slotRecord<T>(
  slots: Readonly<Record<string, unknown>> | undefined,
  make: () => T,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const slot of Object.keys(slots ?? {})) out[slot] = make();
  return out;
}

function createRecorder(def: RawRuntimeWorkflowDef): Recorder {
  return {
    steps: slotRecord(def.steps, () => ({ calls: [] })),
    requests: slotRecord(def.requests, () => ({ calls: [] })),
    childWorkflows: slotRecord(def.childWorkflows, () => ({ calls: [] })),
    queues: slotRecord(def.queues, () => ({ enqueued: [] })),
    topics: slotRecord(def.topics, () => ({ published: [] })),
    externalWorkflows: slotRecord(def.externalWorkflows, () => ({
      started: [],
      channelSends: [],
    })),
    attributes: slotRecord(def.attributes, () => ({
      history: [],
      value: undefined,
    })),
    streams: slotRecord(def.streams, () => ({ written: [] })),
    events: slotRecord(def.events, () => ({ isSet: false })),
    compensations: { executed: [] },
  };
}

/** Shared failure/in-flight bookkeeping of one run. */
class RunControl {
  inFlight = 0;
  failure: Error | null = null;
  private readonly failureListeners: ((err: Error) => void)[] = [];

  fail(err: Error): Error {
    if (!this.failure) {
      this.failure = err;
      for (const listener of this.failureListeners.splice(0)) listener(err);
    }
    return err;
  }

  /** A promise that rejects when the run fails; never resolves. */
  failed(): Promise<never> {
    return new Promise<never>((_, reject) => {
      if (this.failure) reject(this.failure);
      else this.failureListeners.push(reject);
    });
  }

  async track<T>(fn: () => MaybePromise<T>): Promise<T> {
    this.inFlight += 1;
    try {
      return await fn();
    } finally {
      this.inFlight -= 1;
    }
  }
}

function buildMockedStep(
  slot: string,
  stepDef: RawRuntimeStepDef,
  mock: LooseMock,
  recorder: Recorder,
  control: RunControl,
): RawRuntimeStepDef {
  const execute =
    typeof mock === "function"
      ? mock
      : mock && mock !== "manual"
        ? (mock.execute as (ctx: never) => unknown)
        : undefined;
  const compensation =
    mock && typeof mock === "object"
      ? (mock.compensation as ((ctx: never) => unknown) | undefined)
      : undefined;

  const mocked: RawRuntimeStepDef = {
    name: stepDef.name,
    args: stepDef.args,
    result: stepDef.result,
    retryPolicy: stepDef.retryPolicy,
    execute: (ctx) =>
      control.track(() => {
        if (!execute) {
          throw control.fail(
            new UnmockedDependencyError("step", slot, stepDef.name),
          );
        }
        recorder.steps[slot]?.calls.push(ctx.args);
        return execute(ctx as never);
      }),
  };
  if (!stepDef.compensation) return mocked;

  return {
    ...mocked,
    compensation: {
      result: stepDef.compensation.result,
      undo: (rawCtx) =>
        control.track(() => {
          const ctx = rawCtx as { readonly args: unknown; readonly info: unknown };
          if (!compensation) {
            throw control.fail(
              new UnmockedDependencyError(
                "step_compensation",
                slot,
                stepDef.name,
              ),
            );
          }
          recorder.compensations.executed.push({
            step: slot,
            args: ctx.args,
            info: ctx.info,
          });
          return compensation({ args: ctx.args, info: ctx.info } as never);
        }),
    },
  };
}

function buildMockedChild(
  slot: string,
  childDef: RawRuntimeWorkflowDef,
  mock: LooseMock,
  recorder: Recorder,
  control: RunControl,
): RawRuntimeWorkflowDef {
  const sagaStep: RawRuntimeStepDef = {
    name: `${childDef.name}.${MOCK_SAGA_STEP}`,
    args: PASSTHROUGH_SCHEMA,
    result: PASSTHROUGH_SCHEMA,
    execute: async () => null,
    compensation: {
      result: PASSTHROUGH_SCHEMA,
      undo: (rawCtx) =>
        control.track(async () => {
          const { args } = rawCtx as { readonly args: { readonly token: number } };
          const handlers = pendingCompensations.get(args.token) ?? [];
          for (const handler of [...handlers].reverse()) await handler();
          return null;
        }),
    },
  };
  // Handlers are closures, so they stay in memory keyed by a durable token.
  const pendingCompensations = new Map<number, (() => MaybePromise<void>)[]>();
  let nextToken = 1;

  return {
    name: childDef.name,
    args: childDef.args,
    metadata: childDef.metadata,
    result: childDef.result,
    errors: childDef.errors,
    channels: childDef.channels,
    steps: { [MOCK_SAGA_STEP]: sagaStep },
    execute: (rawCtx) =>
      control.track(async () => {
        if (typeof mock !== "function") {
          throw control.fail(
            new UnmockedDependencyError("child_workflow", slot, childDef.name),
          );
        }
        const ctx = rawCtx as {
          readonly args: unknown;
          readonly errors: unknown;
          readonly channels: unknown;
          readonly steps: Record<string, (args: unknown) => Promise<unknown>>;
        };
        recorder.childWorkflows[slot]?.calls.push(ctx.args);
        const handlers: (() => MaybePromise<void>)[] = [];
        const result = await mock({
          args: ctx.args,
          errors: ctx.errors,
          channels: ctx.channels,
          onCompensate: (handler: () => MaybePromise<void>) => {
            handlers.push(handler);
          },
        } as never);
        if (handlers.length > 0) {
          const token = nextToken++;
          pendingCompensations.set(token, handlers);
          await ctx.steps[MOCK_SAGA_STEP]?.({ token });
        }
        return result;
      }),
  };
}

function buildMockedDefinition(
  def: RawRuntimeWorkflowDef,
  options: {
    readonly steps?: Readonly<Record<string, LooseMock>>;
    readonly childWorkflows?: Readonly<Record<string, LooseMock>>;
    readonly patches?: Readonly<Record<string, boolean>>;
  },
  recorder: Recorder,
  control: RunControl,
  fixedIdempotencyKey: string | undefined,
): RawRuntimeWorkflowDef {
  const steps: Record<string, RawRuntimeStepDef> = {};
  for (const [slot, stepDef] of Object.entries(def.steps ?? {})) {
    steps[slot] = buildMockedStep(
      slot,
      stepDef,
      options.steps?.[slot],
      recorder,
      control,
    );
  }
  const childWorkflows: Record<string, RawRuntimeWorkflowDef> = {};
  for (const [slot, childDef] of Object.entries(def.childWorkflows ?? {})) {
    childWorkflows[slot] = buildMockedChild(
      slot,
      childDef,
      options.childWorkflows?.[slot],
      recorder,
      control,
    );
  }

  return {
    ...def,
    steps,
    childWorkflows,
    patches: { ...def.patches, ...options.patches },
    identity:
      fixedIdempotencyKey !== undefined
        ? {
            deriveIdentity: () => ({}),
            deriveIdempotencyKey: () => fixedIdempotencyKey,
          }
        : (def.identity ?? {
            deriveIdentity: () => ({}),
            deriveIdempotencyKey: () => SYNTHETIC_IDENTITY_KEY,
          }),
  };
}

/** Wrap the backend so every committed event and outbound command is observed. */
function spyOnBackend(
  backend: StorageBackend<MemoryTransaction>,
  def: RawRuntimeWorkflowDef,
  recorder: Recorder,
  control: RunControl,
): StorageBackend<MemoryTransaction> {
  const slotsByName = (
    defs: Readonly<Record<string, { readonly name: string }>> | undefined,
  ): Map<string, string[]> => {
    const out = new Map<string, string[]>();
    for (const [slot, d] of Object.entries(defs ?? {})) {
      out.set(d.name, [...(out.get(d.name) ?? []), slot]);
    }
    return out;
  };
  const queueSlots = slotsByName(def.queues);
  const topicSlots = slotsByName(def.topics);
  const externalSlots = slotsByName(def.externalWorkflows);

  const recordCommands = (
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): void => {
    for (const cmd of commands ?? []) {
      if (cmd.kind === "queue_enqueue") {
        for (const slot of queueSlots.get(cmd.queueName) ?? []) {
          recorder.queues[slot]?.enqueued.push({
            message: cmd.payload,
            priority: cmd.priority,
          });
        }
      } else if (cmd.kind === "topic_publish") {
        for (const slot of topicSlots.get(cmd.topicName) ?? []) {
          recorder.topics[slot]?.published.push({
            record: cmd.record,
            metadata: cmd.metadata,
          });
        }
      } else if (cmd.kind === "start_external") {
        recorder.externalWorkflows[cmd.slot]?.started.push({
          args: cmd.args,
          metadata: cmd.metadata,
          idempotencyKey: cmd.idempotencyKey,
        });
      } else if (cmd.kind === "channel_send_external") {
        for (const slot of externalSlots.get(cmd.targetDefinitionName) ?? []) {
          recorder.externalWorkflows[slot]?.channelSends.push({
            idempotencyKey: cmd.targetIdempotencyKey,
            channel: cmd.channel,
            message: cmd.payload,
          });
        }
      }
    }
  };

  const recordRootEvents = (
    events: readonly WorkflowNewEventInput[],
  ): void => {
    for (const ev of events) {
      const slot = ev.slot ?? "";
      const payload = ev.payload as AnyRecord | undefined;
      if (ev.kind === "attribute_set") {
        const spy = recorder.attributes[slot];
        if (spy && payload) {
          const value = payload.isUndefined ? undefined : payload.value;
          spy.history.push(value);
          spy.value = value;
        }
      } else if (ev.kind === "stream_written") {
        recorder.streams[slot]?.written.push(
          payload?.isUndefined ? undefined : payload?.data,
        );
      } else if (ev.kind === "event_set") {
        const spy = recorder.events[slot];
        if (spy) spy.isSet = true;
      }
    }
  };

  const halted = (what: string, input: {
    readonly errorType: string | null;
    readonly errorMessage: string | null;
    readonly errorStacktrace: string | null;
  }): void => {
    control.fail(
      new WorkflowHaltedInTestError(
        what,
        input.errorType,
        input.errorMessage,
        input.errorStacktrace,
      ),
    );
  };

  return {
    ...backend,
    async commitWorkflowBatch(input) {
      const ok = await backend.commitWorkflowBatch(input);
      if (ok) {
        recordRootEvents(input.newEvents);
        recordCommands(input.outboundCommands);
      }
      return ok;
    },
    async finalizeWorkflow(input) {
      const ok = await backend.finalizeWorkflow(input);
      if (ok) {
        recordRootEvents(input.newEvents);
        recordCommands(input.outboundCommands);
      }
      return ok;
    },
    async haltWorkflow(input) {
      const ok = await backend.haltWorkflow(input);
      if (ok) {
        recordRootEvents(input.newEvents);
        recordCommands(input.outboundCommands);
        halted(`Workflow "${input.definitionName}"`, input);
      }
      return ok;
    },
    async tryPopChannelAndCommitBatch(input) {
      const res = await backend.tryPopChannelAndCommitBatch(input);
      if (!res.fenced) {
        if (input.target.kind === "workflow") {
          recordRootEvents(input.precedingEvents);
        }
        recordCommands(input.outboundCommands);
      }
      return res;
    },
    async commitChildWorkflowBatch(input) {
      const ok = await backend.commitChildWorkflowBatch(input);
      if (ok) recordCommands(input.outboundCommands);
      return ok;
    },
    async finalizeChildWorkflow(input) {
      const ok = await backend.finalizeChildWorkflow(input);
      if (ok) recordCommands(input.outboundCommands);
      return ok;
    },
    async haltChildWorkflow(input) {
      const ok = await backend.haltChildWorkflow(input);
      if (ok) halted(`Child workflow ${input.childId}`, input);
      return ok;
    },
    async commitStepCompensationBatch(input) {
      const ok = await backend.commitStepCompensationBatch(input);
      if (ok) recordCommands(input.outboundCommands);
      return ok;
    },
    async finalizeStepCompensation(input) {
      const ok = await backend.finalizeStepCompensation(input);
      if (ok) recordCommands(input.outboundCommands);
      return ok;
    },
    async haltStepCompensation(input) {
      const ok = await backend.haltStepCompensation(input);
      if (ok) halted(`Step compensation ${input.compId}`, input);
      return ok;
    },
  };
}

interface LooseHandle {
  readonly idempotencyKey: string;
  wait(): Promise<unknown>;
  sigterm(): Promise<unknown>;
  sigkill(): Promise<unknown>;
  readonly channels: Record<string, { send(message: unknown): Promise<{ ok: boolean }> }>;
}

interface LooseRequestNamespace {
  registerHandler(
    handler: (ctx: never) => Promise<unknown>,
    options?: AnyRecord,
  ): unknown;
  find(query: AnyRecord): Promise<readonly { resolve(response: unknown): Promise<{ ok?: boolean; status: string }> }[]>;
}

const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

/** @internal Shared by the workflow and compensation harnesses. */
export async function launchRun<W>(
  workflow: W,
  options: TestHarnessOptions<W>,
  mode: "auto" | "manual",
  begin:
    | { readonly kind: "start"; readonly args: unknown; readonly options?: StartOptions<W> }
    | { readonly kind: "resume"; readonly history: TestHistorySnapshot },
  /** Adjust the definition after its dependencies were replaced by mocks. */
  transform: (mocked: RawRuntimeWorkflowDef) => RawRuntimeWorkflowDef = (d) => d,
): Promise<TestRun<W>> {
  const def = workflow as unknown as RawRuntimeWorkflowDef;
  const loose = options as {
    readonly steps?: Readonly<Record<string, LooseMock>>;
    readonly requests?: Readonly<Record<string, LooseMock>>;
    readonly childWorkflows?: Readonly<Record<string, LooseMock>>;
    readonly patches?: Readonly<Record<string, boolean>>;
  };

  const clock = new VirtualClock(
    begin.kind === "resume" ? begin.history.nowMs : options.clock?.initialTime,
  );
  const store = new MemoryStore(clock);
  if (begin.kind === "resume") {
    store.importData(begin.history.data);
    releaseWorkflowLeases(store, def.name);
  }

  const recorder = createRecorder(def);
  const control = new RunControl();
  const mockedDef = transform(
    buildMockedDefinition(
      def,
      loose,
      recorder,
      control,
      begin.kind === "resume" ? begin.history.idempotencyKey : undefined,
    ),
  );

  const baseDriver = createMemoryDriverFromStore(store);
  const driver = {
    ...baseDriver,
    [STORAGE_BACKEND_SYMBOL]: spyOnBackend(
      baseDriver[STORAGE_BACKEND_SYMBOL],
      def,
      recorder,
      control,
    ),
  };

  const engine = new WorkflowEngine({
    driver,
    workflows: { workflow: mockedDef as never },
    gcIntervalSeconds: null,
    logger: SILENT_LOGGER,
  });
  await engine.start();

  // --- request mocks: real handlers registered on the engine -----------------
  const requestNamespaces = engine.requests as unknown as Record<
    string,
    LooseRequestNamespace | undefined
  >;
  const registered = new Set<string>();
  for (const [slot, reqDef] of Object.entries(def.requests ?? {}) as [
    string,
    RawRuntimeRequestDef,
  ][]) {
    if (registered.has(reqDef.name)) continue;
    registered.add(reqDef.name);
    const mock = loose.requests?.[slot];
    const handlerMock =
      mock && typeof mock === "object" ? (mock.handler as LooseMock) : mock;
    const compMock =
      mock && typeof mock === "object"
        ? (mock.compensation as ((ctx: never) => unknown) | undefined)
        : undefined;
    if (handlerMock === "manual" && !reqDef.compensation) continue;

    const ns = requestNamespaces[reqDef.name];
    if (!ns) continue;
    const forward = (ctx: never): Promise<unknown> =>
      control.track(() => {
        if (typeof handlerMock !== "function") {
          throw control.fail(
            new UnmockedDependencyError("request", slot, reqDef.name),
          );
        }
        recorder.requests[slot]?.calls.push(
          (ctx as { readonly payload: unknown }).payload,
        );
        return handlerMock(ctx);
      });
    const compensation = reqDef.compensation
      ? {
          compensation: {
            handler: (ctx: never): Promise<unknown> =>
              control.track(() => {
                if (!compMock) {
                  throw control.fail(
                    new UnmockedDependencyError(
                      "request_compensation",
                      slot,
                      reqDef.name,
                    ),
                  );
                }
                return compMock(ctx);
              }),
          },
        }
      : {};
    if (handlerMock === "manual") {
      // Compensable but manually resolved: only the compensation side is served.
      ns.registerHandler(
        () => new Promise<never>(() => undefined),
        compensation,
      );
    } else {
      ns.registerHandler(forward, compensation);
    }
  }

  // --- idle detection & clock driving ---------------------------------------
  const waitUntilIdle = async (): Promise<void> => {
    let stable = 0;
    let last = store.activityCount();
    while (stable < 3) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const current = store.activityCount();
      if (control.inFlight === 0 && current === last) {
        stable += 1;
      } else {
        stable = 0;
        last = current;
      }
    }
  };

  const runClock: TestRunClock = {
    now: () => clock.date(),
    async advance(seconds) {
      await waitUntilIdle();
      await clock.advance(seconds);
      await waitUntilIdle();
    },
    async advanceTo(target) {
      await waitUntilIdle();
      await clock.advanceTo(target);
      await waitUntilIdle();
    },
    async advanceToNextTimer() {
      await waitUntilIdle();
      const fired = await clock.advanceToNextTimer();
      await waitUntilIdle();
      return fired;
    },
  };

  // --- start or resume the workflow ------------------------------------------
  const workflows = engine.workflows as unknown as {
    readonly workflow: {
      start(args: unknown, options: AnyRecord): Promise<{ readonly handle: LooseHandle }>;
      get(identity: unknown): LooseHandle;
    };
  };
  const handle: LooseHandle =
    begin.kind === "start"
      ? (
          await workflows.workflow.start(begin.args, {
            ...begin.options,
            metadata: begin.options?.metadata,
          })
        ).handle
      : workflows.workflow.get({});

  let settled = false;
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await engine.shutdown();
    await baseDriver.close();
  };

  const outcome = handle.wait().then((result) => {
    settled = true;
    return result as WorkflowResult<InferWorkflowResult<W>>;
  });
  // Observed here so a failure before the test calls wait() is not "unhandled".
  outcome.catch(() => undefined);

  if (mode === "auto") {
    const maxAdvances = options.clock?.maxAutoAdvances ?? 10_000;
    void (async () => {
      for (let advances = 0; ; advances++) {
        await waitUntilIdle();
        if (settled || control.failure || disposed) return;
        if (advances >= maxAdvances) {
          control.fail(new AutoClockLimitError(maxAdvances));
          return;
        }
        if (!(await clock.advanceToNextTimer())) {
          await waitUntilIdle();
          if (settled || control.failure || disposed) return;
          control.fail(new WorkflowIdleTimeoutError(def.name));
          return;
        }
      }
    })();
  }

  let waitPromise: Promise<WorkflowResult<InferWorkflowResult<W>>> | null = null;
  const wait = (): Promise<WorkflowResult<InferWorkflowResult<W>>> => {
    waitPromise ??= Promise.race([outcome, control.failed()]).finally(dispose);
    return waitPromise;
  };

  const channels: Record<string, { send(message: unknown): Promise<void> }> = {};
  for (const name of Object.keys(def.channels ?? {})) {
    channels[name] = {
      async send(message) {
        const res = await handle.channels[name]?.send(message);
        if (!res?.ok) {
          throw new Error(
            `Cannot send on channel "${name}": the workflow is no longer running`,
          );
        }
        await waitUntilIdle();
      },
    };
  }

  const requests: Record<string, AnyRecord> = {};
  for (const [slot, reqDef] of Object.entries(def.requests ?? {})) {
    requests[slot] = {
      get calls() {
        return recorder.requests[slot]?.calls ?? [];
      },
      async resolve(response: unknown) {
        await waitUntilIdle();
        const pending = await requestNamespaces[reqDef.name]?.find({});
        for (const req of pending ?? []) {
          const res = await req.resolve(response);
          if (res.status === "resolved") {
            await waitUntilIdle();
            return;
          }
        }
        throw new Error(
          `No pending "${slot}" request to resolve (request "${reqDef.name}")`,
        );
      },
    };
  }

  const run = {
    ...recorder,
    requests,
    channels,
    clock: runClock,
    wait,
    async waitUntilIdle() {
      await waitUntilIdle();
      if (control.failure) throw control.failure;
    },
    async sigterm() {
      await handle.sigterm();
      await waitUntilIdle();
    },
    async sigkill() {
      await handle.sigkill();
      await waitUntilIdle();
    },
    exportHistory(): TestHistorySnapshot {
      return {
        workflowName: def.name,
        idempotencyKey: handle.idempotencyKey,
        nowMs: clock.now(),
        data: store.exportData(),
      };
    },
    dispose,
  };
  return run as unknown as TestRun<W>;
}

/**
 * Create a unit-test harness for one workflow definition.
 *
 * The workflow body runs on the real engine against in-memory storage and a
 * virtual clock. Its steps, requests, and child workflows never run for real:
 * each one the body reaches must be mocked, or the run fails with
 * `UnmockedDependencyError`.
 */
export function createTestHarness<
  W extends {
    readonly name: string;
    readonly args: StandardSchemaV1;
    readonly result: StandardSchemaV1;
  },
>(workflow: W, options: TestHarnessOptions<W> = {}): TestHarness<W> {
  let lastRun: TestRun<W> | null = null;
  const remember = (run: TestRun<W>): TestRun<W> => {
    lastRun = run;
    return run;
  };

  return {
    async execute(args, startOptions) {
      const run = remember(
        await launchRun(workflow, options, options.clock?.mode ?? "auto", {
          kind: "start",
          args,
          options: startOptions,
        }),
      );
      return run.wait();
    },
    async start(args, startOptions) {
      return remember(
        await launchRun(workflow, options, options.clock?.mode ?? "manual", {
          kind: "start",
          args,
          options: startOptions,
        }),
      );
    },
    async resume() {
      if (!options.initialHistory) {
        throw new Error("resume() requires options.initialHistory");
      }
      if (options.initialHistory.workflowName !== workflow.name) {
        throw new Error(
          `History was exported from workflow "${options.initialHistory.workflowName}", not "${workflow.name}"`,
        );
      }
      return remember(
        await launchRun(workflow, options, options.clock?.mode ?? "manual", {
          kind: "resume",
          history: options.initialHistory,
        }),
      );
    },
    get lastRun() {
      if (!lastRun) {
        throw new Error("No run has been started through this harness yet");
      }
      return lastRun;
    },
  };
}
