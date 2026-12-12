// Regression test — operator session model (#3):
// - Unbound `client.*` calls run in implicit one-shot sessions (no `session` argument).
// - `client.session(async (s) => ...)` and `client.adoptSession(raw)` return a
//   session-bound `s` exposing `capabilities`, `origin`, `raw`, and session-bound
//   namespaces (`s.*`) that statically omit long-poll watch methods and worker
//   registrations.

import { z } from "zod";
import { createWorkflowClient } from "../client";
import {
  defineQueue,
  defineRequest,
  defineTopic,
  defineWorkflow,
  SessionClosedError,
} from "../workflow";
import type {
  InferSessionRaw,
  OperatorSession,
  SessionCapabilities,
  SessionOrigin,
  StorageDriver,
  WorkflowClient,
} from "../types";
import {
  createMockSessionRaw,
  MockStorageDriver,
} from "./mock-storage-driver";
import type { MockSessionRaw } from "./mock-storage-driver";
import { createTestWorkflowClient } from "./test-client";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity } from "./test-identity";

// =============================================================================
// CORE SESSION TYPES & SessionClosedError
// =============================================================================

type _SessionCapabilities = Assert<
  IsEqual<
    SessionCapabilities,
    { readonly atomic: boolean; readonly isolated: boolean }
  >
>;

type _SessionOrigin = Assert<IsEqual<SessionOrigin, "engine" | "adopted">>;

declare const _engineSession: OperatorSession<unknown, "engine">;
declare const _adoptedSession: OperatorSession<unknown, "adopted">;

type _EngineOrigin = Assert<IsEqual<typeof _engineSession.origin, "engine">>;
type _AdoptedOrigin = Assert<IsEqual<typeof _adoptedSession.origin, "adopted">>;
type _SessionHasCapabilities = Assert<
  IsEqual<typeof _engineSession.capabilities, SessionCapabilities>
>;
type _SessionRawIsSync = Assert<IsEqual<typeof _engineSession.raw, unknown>>;

const _closedErr = new SessionClosedError();
type _ClosedErrIsError = Assert<typeof _closedErr extends Error ? true : false>;
void _closedErr;

// =============================================================================
// STORAGE DRIVER + INFER SESSION RAW
// =============================================================================

type _MockDriverImplementsStorageDriver = Assert<
  MockStorageDriver extends StorageDriver<infer R>
    ? IsEqual<R, MockSessionRaw>
    : false
>;

type _InferSessionRawFromMock = Assert<
  IsEqual<InferSessionRaw<MockStorageDriver>, MockSessionRaw>
>;

const driver = new MockStorageDriver();

async function driverSessionLifecycle(): Promise<void> {
  const _fromSession = await driver.session(async (s) => {
    type _CallbackOrigin = Assert<IsEqual<typeof s.origin, "engine">>;
    type _CallbackRaw = Assert<IsEqual<typeof s.raw, MockSessionRaw>>;
    return s.raw;
  });

  type _SessionReturnsFnResult = Assert<
    IsEqual<typeof _fromSession, MockSessionRaw>
  >;

  const raw = createMockSessionRaw();
  const _adopted = driver.adoptSession(raw);

  type _AdoptedOrigin = Assert<IsEqual<typeof _adopted.origin, "adopted">>;
  type _AdoptedPreservesRaw = Assert<IsEqual<typeof _adopted.raw, typeof raw>>;
}

// =============================================================================
// WORKFLOW CLIENT — unbound one-shot vs session-bound `s.*` surface
// =============================================================================

const sessionQueue = defineQueue({
  name: "sessionRegressionQueue",
  message: z.object({ id: z.string() }),
  defaultTtl: 60,
});

const sessionRequest = defineRequest({
  name: "sessionRegressionRequest",
  payload: z.object({ id: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

const sessionTopic = defineTopic({
  name: "sessionRegressionTopic",
  record: z.object({ id: z.string() }),
});

const sessionWorkflow = defineWorkflow({
  name: "operatorSessionsRegressionWorkflow",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  channels: { ping: z.object({ note: z.string() }) },
  streams: { log: z.object({ line: z.string() }) },
  events: { ready: true },
  attributes: { progress: z.object({ pct: z.number() }) },
  queues: { q: sessionQueue },
  requests: { r: sessionRequest },
  topics: { t: sessionTopic },
  result: z.object({ ok: z.boolean() }),
  async execute(ctx) {
    ctx.events.ready.set();
    ctx.streams.log.write({ line: "done" });
    ctx.attributes.progress.set({ pct: 100 });
    return { ok: true };
  },
});

const client = createTestWorkflowClient({
  operatorSessionsRegressionWorkflow: sessionWorkflow,
});

type _ClientDriverField = Assert<
  IsEqual<typeof client.driver, MockStorageDriver>
>;

declare const _typedClient: WorkflowClient<
  { operatorSessionsRegressionWorkflow: typeof sessionWorkflow },
  MockStorageDriver
>;

type _TypedClientDriver = Assert<
  IsEqual<typeof _typedClient.driver, MockStorageDriver>
>;

async function unboundClientCalls(): Promise<void> {
  // Unbound one-shot snapshot/command calls take no session parameter.
  const { handle, created: _created } =
    await client.workflows.operatorSessionsRegressionWorkflow.start(undefined, {
      metadata: undefined,
      identity: { key: "sessions-unbound-1" },
    });
  type _Created = Assert<IsEqual<typeof _created, boolean>>;

  await handle.fetchRow({ fields: { status: true } });
  await client.workflows.operatorSessionsRegressionWorkflow.find({ limit: 1 });
  await handle.channels.ping.send({ note: "hi" });
  await handle.events.ready.isSet();
  await handle.streams.log.readNowait(0);
  await handle.attributes.progress.getNowait();

  // Unbound watch calls are available on `client` and its handles.
  await client.workflows.operatorSessionsRegressionWorkflow.execute(undefined, {
    metadata: undefined,
    identity: { key: "sessions-unbound-2" },
    signal: AbortSignal.timeout(1_000),
  });
  await handle.wait({ signal: AbortSignal.timeout(1_000) });
  await handle.events.ready.wait({ signal: AbortSignal.timeout(1_000) });
  await handle.streams.log.read(0, { signal: AbortSignal.timeout(1_000) });
  await handle.attributes.progress.get({ afterVersion: 0 });
}

async function sessionBoundCalls(): Promise<void> {
  await client.session(async (s) => {
    type _EngineSessionOrigin = Assert<IsEqual<typeof s.origin, "engine">>;
    type _ClientSessionRaw = Assert<
      IsEqual<typeof s.raw, InferSessionRaw<MockStorageDriver>>
    >;

    const { handle, created: _created } =
      await s.workflows.operatorSessionsRegressionWorkflow.start(undefined, {
        metadata: undefined,
        identity: { key: "sessions-bound-1" },
      });
    type _Created = Assert<IsEqual<typeof _created, boolean>>;

    await handle.fetchRow({ fields: { status: true } });
    await s.workflows.operatorSessionsRegressionWorkflow.find({ limit: 1 });
    await s.workflows.operatorSessionsRegressionWorkflow.count();
    await handle.channels.ping.send({ note: "tx" });
    await handle.events.ready.isSet();
    await handle.streams.log.readNowait(0);
    await handle.attributes.progress.getNowait();
    await handle.sigterm();
    await handle.sigkill();

    // Long-poll watch methods are statically omitted on session-bound `s.*`!
    // @ts-expect-error execute is watch IO and omitted on session-bound client
    void s.workflows.operatorSessionsRegressionWorkflow.execute;
    // @ts-expect-error wait is watch IO and omitted on session-bound handle
    void handle.wait;
    // @ts-expect-error events.wait is watch IO and omitted on session-bound handle
    void handle.events.ready.wait;
    // @ts-expect-error streams.read is watch IO and omitted on session-bound handle
    void handle.streams.log.read;
    // @ts-expect-error attributes.get is watch IO and omitted on session-bound handle
    void handle.attributes.progress.get;

    // Process-level worker registrations and nested sessions are omitted on `s.*`!
    // @ts-expect-error registerHandler is omitted on session-bound queue namespace
    void s.queues.sessionRegressionQueue.registerHandler;
    // @ts-expect-error registerHandler is omitted on session-bound request namespace
    void s.requests.sessionRegressionRequest.registerHandler;
    // @ts-expect-error registerConsumer is omitted on session-bound topic namespace
    void s.topics.sessionRegressionTopic.registerConsumer;
    // @ts-expect-error nested session() is omitted on BoundOperatorSession
    void s.session;
  });

  const raw = createMockSessionRaw();
  const adopted = client.adoptSession(raw);

  type _AdoptedClientSession = Assert<IsEqual<typeof adopted.origin, "adopted">>;
  type _AdoptedClientRaw = Assert<IsEqual<typeof adopted.raw, typeof raw>>;

  const adoptedHandle = adopted.workflows.operatorSessionsRegressionWorkflow.get({
    key: "adopted-1",
  });
  await adoptedHandle.fetchRow();
  // @ts-expect-error wait is watch IO and omitted on adopted session handle too
  void adoptedHandle.wait;
}

// createWorkflowClient requires an explicit driver at construction time.
// @ts-expect-error driver is required
createWorkflowClient({} as Record<string, never>);

void driverSessionLifecycle;
void unboundClientCalls;
void sessionBoundCalls;
