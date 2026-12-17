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
import { decodeSchema } from "../internal/zod-schema";
import type {
  InferWorkflowResult,
  WorkflowResult,
  ZodSchema,
} from "../types";
import type {
  StartOptions,
  TestHarness,
  TestHarnessOptions,
  TestHistorySnapshot,
  TestRun,
  TestRunClock,
} from "./harness-types";
import { PASSTHROUGH_SCHEMA, type MaybePromise } from "./shared";

const IDLE_STABLE_TICKS = 3;
const DEFAULT_MAX_AUTO_ADVANCES = 10_000;

export type {
  CallSpy,
  ChildWorkflowMock,
  ChildWorkflowMockContext,
  RequestMock,
  RequestMockContext,
  RequestMockFn,
  StartOptions,
  StepCompensationMockContext,
  StepMock,
  StepMockContext,
  StepMockFn,
  TestClockOptions,
  TestHarness,
  TestHarnessOptions,
  TestHistorySnapshot,
  TestRun,
  TestRunClock,
  TestRunSpies,
} from "./harness-types";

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
function spyOnBackend<TCursor>(
  backend: StorageBackend<MemoryTransaction, TCursor>,
  def: RawRuntimeWorkflowDef,
  recorder: Recorder,
  control: RunControl,
): StorageBackend<MemoryTransaction, TCursor> {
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
          const queueDef = def.queues?.[slot];
          const message = queueDef
            ? decodeSchema(
                queueDef.message,
                cmd.payload,
                `queue "${queueDef.name}" message`,
              )
            : cmd.payload;
          recorder.queues[slot]?.enqueued.push({
            message,
            priority: cmd.priority,
          });
        }
      } else if (cmd.kind === "topic_publish") {
        for (const slot of topicSlots.get(cmd.topicName) ?? []) {
          const topicDef = def.topics?.[slot];
          const record = topicDef
            ? decodeSchema(
                topicDef.record,
                cmd.record,
                `topic "${topicDef.name}" record`,
              )
            : cmd.record;
          const metadata = topicDef?.metadata
            ? decodeSchema(
                topicDef.metadata,
                cmd.metadata,
                `topic "${topicDef.name}" metadata`,
              )
            : cmd.metadata;
          recorder.topics[slot]?.published.push({
            record,
            metadata,
          });
        }
      } else if (cmd.kind === "start_external") {
        const extDef = def.externalWorkflows?.[cmd.slot];
        const args = extDef
          ? decodeSchema(extDef.args, cmd.args, `${extDef.name}.args`)
          : cmd.args;
        const metadata = extDef
          ? decodeSchema(extDef.metadata, cmd.metadata, `${extDef.name}.metadata`)
          : cmd.metadata;
        recorder.externalWorkflows[cmd.slot]?.started.push({
          args,
          metadata,
          idempotencyKey: cmd.idempotencyKey,
        });
      } else if (cmd.kind === "channel_send_external") {
        for (const slot of externalSlots.get(cmd.targetDefinitionName) ?? []) {
          const extDef = def.externalWorkflows?.[slot];
          const chSchema = extDef?.channels?.[cmd.channel];
          const message = chSchema
            ? decodeSchema(
                chSchema,
                cmd.payload,
                `${extDef?.name ?? cmd.targetDefinitionName}.channels.${cmd.channel}`,
              )
            : cmd.payload;
          recorder.externalWorkflows[slot]?.channelSends.push({
            idempotencyKey: cmd.targetIdempotencyKey,
            channel: cmd.channel,
            message,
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
          const rawValue = payload.isUndefined ? undefined : payload.value;
          const attrSchema = def.attributes?.[slot];
          const value = attrSchema
            ? decodeSchema(
                attrSchema,
                rawValue,
                `${def.name}.attributes.${slot}`,
              )
            : rawValue;
          spy.history.push(value);
          spy.value = value;
        }
      } else if (ev.kind === "stream_written") {
        const rawData = payload?.isUndefined ? undefined : payload?.data;
        const streamSchema = def.streams?.[slot];
        const data = streamSchema
          ? decodeSchema(
              streamSchema,
              rawData,
              `${def.name}.streams.${slot}`,
            )
          : rawData;
        recorder.streams[slot]?.written.push(data);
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
    while (stable < IDLE_STABLE_TICKS) {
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
    const maxAdvances = options.clock?.maxAutoAdvances ?? DEFAULT_MAX_AUTO_ADVANCES;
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
    readonly args: ZodSchema<unknown, unknown>;
    readonly result: ZodSchema<unknown, unknown>;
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
