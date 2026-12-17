// Regression tests — workflow identity block, optional child-only workflows (#6),
// callback type enforcement (#21a), and positional (args, opts) start/get semantics (#12, #19).

import { z } from "zod";
import { createTestWorkflowClient } from "./test-client";
import {
  explicitKeyIdentity,
  orderIdIdentity,
  orderRequestedAtIdentity,
  tenantOrderIdentity,
} from "./test-identity";
import {
  defineSchedule,
  defineStep,
  defineWorkflow,
  defineWorkflowHeader,
} from "../workflow";
import type {
  HasDeriveIdentity,
  HasWorkflowIdentity,
  InferWorkflowIdentityInput,
  InferWorkflowIdentityOutput,
} from "../types/helpers";
import type { ExternalWorkflowAccessor } from "../types/context/call-builders";
import type { WorkflowClientAccessor } from "../types/engine";
import type { Assert, IsEqual } from "./type-assertions";

// =============================================================================
// 1. Optional identity for child-only workflows (#6) & callback typechecking (#21a)
// =============================================================================

const childOnlyHeader = defineWorkflowHeader({
  name: "childOnlyHeader",
  args: z.object({ step: z.number() }),
  metadata: z.undefined(),
  result: z.object({ done: z.boolean() }),
});

const childOnlyWorkflow = defineWorkflow({
  name: "childOnlyWorkflow",
  args: z.object({ step: z.number() }),
  metadata: z.undefined(),
  result: z.object({ done: z.boolean() }),
  async execute(ctx) {
    return { done: ctx.args.step > 0 };
  },
});

type _ChildHeaderNoIdentity = Assert<
  IsEqual<HasWorkflowIdentity<typeof childOnlyHeader>, false>
>;
type _ChildWfNoIdentity = Assert<
  IsEqual<HasWorkflowIdentity<typeof childOnlyWorkflow>, false>
>;

// Child-only workflows are accepted in `childWorkflows`.
const _parentWithChildOnly = defineWorkflow({
  name: "parentWithChildOnly",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  childWorkflows: {
    byHeader: childOnlyHeader,
    byDef: childOnlyWorkflow,
  },
  async execute(ctx) {
    await ctx.childWorkflows.byHeader({ step: 1 }, { metadata: undefined });
    await ctx.childWorkflows.byDef({ step: 2 }, { metadata: undefined });
  },
});
void _parentWithChildOnly;

// Child-only workflows are rejected at top-level client registration,
// externalWorkflows, and defineSchedule!
// @ts-expect-error child-only workflow (no identity) cannot be registered on client.workflows
createTestWorkflowClient({ childOnly: childOnlyWorkflow });

defineWorkflow({
  name: "rejectChildOnlyInExternal",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  // @ts-expect-error child-only workflow (no identity) cannot be used in externalWorkflows
  externalWorkflows: { childOnly: childOnlyHeader },
  async execute() {},
});

defineSchedule({
  name: "rejectChildOnlySchedule",
  // @ts-expect-error child-only workflow (no identity) cannot be targeted by defineSchedule
  workflow: childOnlyWorkflow,
  params: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  expression: "0 * * * *",
  start: () => ({
    args: { step: 1 },
    metadata: undefined,
    identity: { key: "k" },
  }),
});

// Callback typechecking (#21a): deriveIdentity return & deriveIdempotencyKey param
// must match TIdentitySchema on both defineWorkflow and defineWorkflowHeader!
// @ts-expect-error deriveIdentity return must match identity.schema input ({ key: string })
defineWorkflowHeader({
  name: "badHeaderDeriveReturn",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ key: z.string() }),
    deriveIdentity: ({ args }) => ({ wrongField: args.id }),
    deriveIdempotencyKey: (id) => id.key,
  },
});

defineWorkflow({
  name: "badWfDeriveKeyParam",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ key: z.string() }),
    deriveIdentity: ({ args }) => ({ key: args.id }),
    // @ts-expect-error id is typed as { key: string }, not `any`
    deriveIdempotencyKey: (id) => id.nonExistentProp,
  },
  async execute() {},
});

const derivedIdentityHeader = defineWorkflowHeader({
  name: "derivedIdentityHeader",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: orderIdIdentity,
});

const _explicitIdentityWorkflow = defineWorkflow({
  name: "explicitIdentityWorkflow",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: explicitKeyIdentity,
  async execute() {
    return { ok: true };
  },
});

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const _derivedIdentityWorkflow = defineWorkflow({
  name: "derivedIdentityWorkflow",
  args: z.object({ orderId: z.string(), requestedAt: isoDateCodec }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: orderRequestedAtIdentity,
  async execute() {
    return { ok: true };
  },
});

const _tenantDerivedWorkflow = defineWorkflow({
  name: "tenantDerivedWorkflow",
  args: z.object({ orderId: z.string() }),
  metadata: z.object({ tenantId: z.string() }),
  result: z.object({ ok: z.boolean() }),
  identity: tenantOrderIdentity,
  async execute() {
    return { ok: true };
  },
});

// =============================================================================
// 2. HasDeriveIdentity & HasWorkflowIdentity discriminate cleanly
// =============================================================================

type _TopLevelHasIdentity = Assert<
  IsEqual<HasWorkflowIdentity<typeof _explicitIdentityWorkflow>, true>
>;
type _ExplicitHasDerive = Assert<
  IsEqual<HasDeriveIdentity<typeof _explicitIdentityWorkflow>, false>
>;
type _DerivedHasDerive = Assert<
  IsEqual<HasDeriveIdentity<typeof _derivedIdentityWorkflow>, true>
>;
type _HeaderDerivedHasDerive = Assert<
  IsEqual<HasDeriveIdentity<typeof derivedIdentityHeader>, true>
>;

// =============================================================================
// 3. InferWorkflowIdentity* helpers surface schema input/output
// =============================================================================

type _ExplicitIdentityOutput = Assert<
  IsEqual<
    InferWorkflowIdentityOutput<typeof _explicitIdentityWorkflow>,
    { key: string }
  >
>;
type _DerivedIdentityInput = Assert<
  IsEqual<
    InferWorkflowIdentityInput<typeof _derivedIdentityWorkflow>,
    { orderId: string; requestedAt: string }
  >
>;
type _TenantIdentityOutput = Assert<
  IsEqual<
    InferWorkflowIdentityOutput<typeof _tenantDerivedWorkflow>,
    { tenantId: string; orderId: string }
  >
>;

// =============================================================================
// 4. Client start — positional (args, opts), conditional identity, { handle, created }
// =============================================================================

declare const explicitClient: WorkflowClientAccessor<
  typeof _explicitIdentityWorkflow
>;
declare const derivedClient: WorkflowClientAccessor<
  typeof _derivedIdentityWorkflow
>;
declare const tenantClient: WorkflowClientAccessor<
  typeof _tenantDerivedWorkflow
>;

async function clientStartAssertions(): Promise<void> {
  const _res = await explicitClient.start(undefined, {
    identity: { key: "run-1" },
    metadata: undefined,
  });
  type _Created = Assert<IsEqual<typeof _res.created, boolean>>;

  // @ts-expect-error identity required when workflow has no deriveIdentity
  await explicitClient.start(undefined, {
    metadata: undefined,
  });

  await explicitClient.start(undefined, {
    identity: { key: "run-2" },
    metadata: undefined,
    // @ts-expect-error idempotencyKey is not a start option under the identity model
    idempotencyKey: "legacy-key",
  });

  await explicitClient.start(undefined, {
    metadata: undefined,
    // @ts-expect-error identity.key must be a string
    identity: { key: 123 },
  });

  await explicitClient.start(undefined, {
    metadata: undefined,
    // @ts-expect-error identity must match the declared schema shape
    identity: { orderId: "wrong-field" },
  });

  // deriveIdentity present => args + metadata only
  await derivedClient.start(
    { orderId: "o-1", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      metadata: undefined,
    },
  );

  await derivedClient.start(
    { orderId: "o-1", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      // @ts-expect-error identity must not be passed when deriveIdentity is declared
      identity: { orderId: "o-1", requestedAt: "2027-01-01T00:00:00.000Z" },
      metadata: undefined,
    },
  );

  await tenantClient.start(
    { orderId: "o-2" },
    {
      metadata: { tenantId: "t-1" },
    },
  );
}
void clientStartAssertions;

// =============================================================================
// 5. Client .get & .execute
// =============================================================================

async function clientGetAssertions(): Promise<void> {
  explicitClient.get({ key: "run-1" });
  derivedClient.get({ orderId: "o-1", requestedAt: "2027-01-01T00:00:00.000Z" });
  tenantClient.get({ tenantId: "t-1", orderId: "o-2" });

  // @ts-expect-error lookup is by identity schema, not idempotency key string
  explicitClient.get("run-1");
  // @ts-expect-error lookup is by identity schema, not idempotency key string
  derivedClient.get("order:o-1");

  // @ts-expect-error get requires the declared identity schema shape
  explicitClient.get({ orderId: "x" });
  // @ts-expect-error identity.key must be a string
  explicitClient.get({ key: 123 });
}
void clientGetAssertions;

async function clientExecuteAssertions(): Promise<void> {
  await explicitClient.execute(undefined, {
    identity: { key: "run-exec-1" },
    metadata: undefined,
  });

  // @ts-expect-error identity required when workflow has no deriveIdentity
  await explicitClient.execute(undefined, {
    metadata: undefined,
  });

  await derivedClient.execute(
    { orderId: "o-exec", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      metadata: undefined,
    },
  );

  await derivedClient.execute(
    { orderId: "o-exec-2", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      metadata: undefined,
      // @ts-expect-error identity must not be passed when deriveIdentity is declared
      identity: { orderId: "o-exec-2", requestedAt: "2027-01-01T00:00:00.000Z" },
    },
  );

  await explicitClient.execute(undefined, {
    identity: { key: "run-exec-2" },
    metadata: undefined,
    // @ts-expect-error idempotencyKey is not a start/execute option under the identity model
    idempotencyKey: "legacy-exec-key",
  });
}
void clientExecuteAssertions;

// =============================================================================
// 6. External workflow start/get parity
// =============================================================================

const explicitExternalChildHeader = defineWorkflowHeader({
  name: "externalExplicitChild",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdempotencyKey: (id: { orderId: string }) => `ext:${id.orderId}`,
  },
});

const externalParent = defineWorkflow({
  name: "externalIdentityParent",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  externalWorkflows: {
    derived: derivedIdentityHeader,
    explicit: explicitExternalChildHeader,
  },
  async execute(ctx) {
    ctx.externalWorkflows.derived.start(
      { orderId: "o-ext" },
      { metadata: undefined },
    );

    ctx.externalWorkflows.explicit.start(
      { orderId: "o-ext-2" },
      { identity: { orderId: "o-ext-2" }, metadata: undefined },
    );

    ctx.externalWorkflows.derived.start(
      { orderId: "o-bad" },
      {
        metadata: undefined,
        // @ts-expect-error external start forbids idempotencyKey
        idempotencyKey: "legacy",
      },
    );

    // @ts-expect-error explicit external child requires identity in start options
    ctx.externalWorkflows.explicit.start({ orderId: "o-missing" }, { metadata: undefined });
  },
});

void externalParent;

declare const extDerived: ExternalWorkflowAccessor<typeof derivedIdentityHeader>;
declare const extExplicit: ExternalWorkflowAccessor<
  typeof explicitExternalChildHeader
>;

extDerived.get({ orderId: "o-ext" });
extExplicit.get({ orderId: "o-ext-2" });

// @ts-expect-error external get is by identity, not string key
extDerived.get("order:o-ext");

// =============================================================================
// 7. End-to-end client wiring with createTestWorkflowClient
// =============================================================================

const withDeriveHeader = defineWorkflowHeader({
  name: "withDeriveChild",
  args: z.object({ orderId: z.string(), requestedAt: isoDateCodec }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: orderRequestedAtIdentity,
});

const withoutDeriveHeader = defineWorkflowHeader({
  name: "withoutDeriveChild",
  args: z.object({ orderId: z.string(), requestedAt: isoDateCodec }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: {
    schema: z.object({ orderId: z.string(), requestedAt: z.string() }),
    deriveIdempotencyKey: (id: { orderId: string; requestedAt: string }) =>
      `manual:${id.orderId}`,
  },
});

const identityParentWorkflow = defineWorkflow({
  name: "identityParent",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: explicitKeyIdentity,
  externalWorkflows: {
    withDerive: withDeriveHeader,
    withoutDerive: withoutDeriveHeader,
  },
  async execute(ctx) {
    ctx.externalWorkflows.withDerive.start(
      { orderId: "o-2", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
      { metadata: undefined },
    );

    ctx.externalWorkflows.withoutDerive.start(
      { orderId: "o-4", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
      {
        identity: {
          orderId: "o-4",
          requestedAt: "2027-01-01T00:00:00.000Z",
        },
        metadata: undefined,
      },
    );

    return { ok: true };
  },
});

const identityClient = createTestWorkflowClient({
  withDerive: defineWorkflow({
    name: "withDeriveWorkflow",
    args: z.object({ orderId: z.string(), requestedAt: isoDateCodec }),
    metadata: z.undefined(),
    result: z.object({ ok: z.boolean() }),
    identity: orderRequestedAtIdentity,
    async execute() {
      return { ok: true };
    },
  }),
  withoutDerive: defineWorkflow({
    name: "withoutDeriveWorkflow",
    args: z.object({ orderId: z.string(), requestedAt: isoDateCodec }),
    metadata: z.undefined(),
    result: z.object({ ok: z.boolean() }),
    identity: {
      schema: z.object({ orderId: z.string(), requestedAt: z.string() }),
      deriveIdempotencyKey: (id: { orderId: string; requestedAt: string }) =>
        `manual:${id.orderId}`,
    },
    async execute() {
      return { ok: true };
    },
  }),
  parent: identityParentWorkflow,
});

async function e2eClientStart(): Promise<void> {
  await identityClient.workflows.withDerive.start(
    { orderId: "o-1", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      metadata: undefined,
    },
  );

  await identityClient.workflows.withDerive.start(
    { orderId: "o-2", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      metadata: undefined,
      // @ts-expect-error idempotencyKey forbidden on client start
      idempotencyKey: "explicit-root",
    },
  );

  await identityClient.workflows.withoutDerive.start(
    { orderId: "o-3", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    // @ts-expect-error identity required when no deriveIdentity
    {
      metadata: undefined,
    },
  );

  await identityClient.workflows.withoutDerive.start(
    { orderId: "o-4", requestedAt: new Date("2027-01-01T00:00:00.000Z") },
    {
      metadata: undefined,
      identity: {
        orderId: "o-4",
        requestedAt: "2027-01-01T00:00:00.000Z",
      },
    },
  );
}
void e2eClientStart;

// =============================================================================
// 8. Remaining user-facing entry points
// =============================================================================

const _lockedExtendHeader = defineWorkflowHeader({
  name: "lockedExtendIdentity",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
});

// @ts-expect-error identity is header-locked — cannot override in extend()
void _lockedExtendHeader.extend({ identity: explicitKeyIdentity });

const _compUndoExtHeader = defineWorkflowHeader({
  name: "compUndoExtPartner",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
});

const _compUndoIdentityStep = defineStep({
  name: "compUndoIdentityStep",
  args: z.object({ token: z.string() }),
  result: z.void(),
  compensation: {
    result: z.void(),
    externalWorkflows: { ext: _compUndoExtHeader },
    async undo(ctx) {
      ctx.externalWorkflows.ext.start(undefined, {
        metadata: undefined,
        identity: { key: "comp-ext-1" },
      });
      ctx.externalWorkflows.ext.get({ key: "comp-ext-1" });

      // @ts-expect-error explicit external start requires identity when no deriveIdentity
      ctx.externalWorkflows.ext.start(undefined, { metadata: undefined });

      // @ts-expect-error external get is by identity object, not string key
      ctx.externalWorkflows.ext.get("comp-ext-1");

      return undefined;
    },
  },
  async execute() {
    return undefined;
  },
});
void _compUndoIdentityStep;
