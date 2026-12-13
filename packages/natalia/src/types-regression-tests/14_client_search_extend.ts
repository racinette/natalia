/**
 * Client registry typing: `createWorkflowClient`, search predicates (`eq`, `and`,
 * `or`, `in_`, `gt`, `not`, …), `find` / `count` + `sort`
 * (typed literal paths per `SearchSort`, like `11_search_query_generalization`),
 * and **`extend`** on header-derived handles (weak root + attached child).
 */
import { z } from "zod";
import { createTestWorkflowClient } from "./test-client";
import {
  defineWorkflowHeader,
  defineWorkflowInterface,
} from "../workflow";
import type {
  AttachedChildWorkflowExternalHandle,
  FindResult,
  InferWorkflowArgs,
  InferWorkflowMetadata,
  InferWorkflowResult,
  WorkflowClient,
  GroundedWorkflowHandleExternal,
  WorkflowHandleExternal,
} from "../types";
import type {
  AttachedChildWorkflowId,
  WorkflowWhereTemplate,
} from "../types/schema";
import {
  and,
  eq,
  gt,
  in_,
  ne,
  not,
  or,
  type SearchSort,
} from "../types/search-query";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity, flagArgIdentity } from "./test-identity";

// =============================================================================
// Contracts — catalog (rich row), shadow (different args), worker header + iface
// =============================================================================

const catalogHeader = defineWorkflowHeader({
  name: "client14Catalog",
  args: z.object({ sku: z.string(), qty: z.number() }),
  result: z.object({ lineId: z.string() }),
  metadata: z.object({ region: z.string() }),
  identity: {
    schema: z.object({ sku: z.string(), qty: z.number(), region: z.string() }),
    deriveIdentity: ({
      args,
      metadata,
    }: {
      args: { sku: string; qty: number };
      metadata: { region: string };
    }) => ({
      sku: args.sku,
      qty: args.qty,
      region: metadata.region,
    }),
    deriveIdempotencyKey: (id: { sku: string; qty: number; region: string }) =>
      `${id.region}:${id.sku}:${id.qty}`,
  },
});

const catalogInterface = catalogHeader.extend({
  streams: { out: z.object({ seq: z.number() }) },
});

const catalogWorkflow = catalogInterface.implement({
  async execute() {
    return { lineId: "L1" };
  },
});

const shadowInterface = defineWorkflowInterface({
  name: "client14Shadow",
  args: z.object({ flag: z.boolean() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: flagArgIdentity,
});

const shadowWorkflow = shadowInterface.implement({
  async execute() {
    return undefined;
  },
});

const workerHeader = defineWorkflowHeader({
  name: "client14Worker",
  args: z.object({ task: z.string() }),
  metadata: z.undefined(),
  result: z.number(),
  identity: {
    schema: z.object({ task: z.string() }),
    deriveIdentity: ({
      args,
    }: {
      args: { task: string };
      metadata: unknown;
    }) => ({ task: args.task }),
    deriveIdempotencyKey: (id: { task: string }) => id.task,
  },
});

const workerInterface = workerHeader.extend({
  streams: { progress: z.object({ pct: z.number() }) },
  events: { done: true },
});

const orchestratorHeader = defineWorkflowHeader({
  name: "client14Orchestrator",
  args: z.object({ ref: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ ref: z.string() }),
    deriveIdentity: ({
      args,
    }: {
      args: { ref: string };
      metadata: unknown;
    }) => ({ ref: args.ref }),
    deriveIdempotencyKey: (id: { ref: string }) => id.ref,
  },
});

const orchestratorInterface = orchestratorHeader.extend({
  childWorkflows: { worker: workerHeader },
});

const orchestratorWorkflow = orchestratorInterface.implement({
  async execute() {
    return undefined;
  },
});

void catalogWorkflow;
void shadowWorkflow;

const client14Registry = {
  catalog: catalogInterface,
  shadow: shadowInterface,
  orchestrator: orchestratorWorkflow,
  workerWeak: workerHeader,
} as const;

const client14 = createTestWorkflowClient(client14Registry);

type _ClientKeys = Assert<
  IsEqual<
    keyof typeof client14.workflows,
    "catalog" | "shadow" | "orchestrator" | "workerWeak"
  >
>;

type CatalogWhereRow = WorkflowWhereTemplate<
  InferWorkflowArgs<typeof catalogInterface>,
  InferWorkflowResult<typeof catalogInterface>,
  InferWorkflowMetadata<typeof catalogInterface>
>;

const catalogSortExample: readonly SearchSort<CatalogWhereRow>[] = [
  { path: "createdAt", direction: "asc" },
  { path: "failedAt", direction: "desc" },
];

// =============================================================================
// Search API — predicates + sort + count (typed against each workflow's row template)
// =============================================================================

async function _client14SearchSurface(
  c: WorkflowClient<{
    catalog: typeof catalogInterface;
    shadow: typeof shadowInterface;
    orchestrator: typeof orchestratorWorkflow;
    workerWeak: typeof workerHeader;
  }>,
) {
  const _catalogCount = await c.workflows.catalog.count((s) =>
    in_(s.status, ["running", "pending"] as const),
  );
  type _CatalogCount = Assert<IsEqual<typeof _catalogCount, number>>;

  const _catalogFind = await c.workflows.catalog.find(
    (s) =>
      and(
        eq(s.status, "completed"),
        eq(s.args.sku, "A-1"),
        eq(s.metadata.region, "eu"),
        not(eq(s.idempotencyKey, "exclude-me")),
        ne(s.definitionName, "other"),
      ),
    { limit: 2 },
  );
  type _CatalogFind = Assert<
    IsEqual<
      typeof _catalogFind,
      readonly WorkflowHandleExternal<typeof catalogInterface>[]
    >
  >;
  void _catalogFind;

  const catalogMany = c.workflows.catalog.find(
    (s) =>
      or(
        eq(s.status, "halted"),
        and(eq(s.status, "failed"), gt(s.createdAt, new Date(0))),
      ),
    {
      sort: catalogSortExample,
      limit: 25,
    },
  );
  type _CatalogManyHandle = Assert<
    IsEqual<
      typeof catalogMany,
      FindResult<WorkflowHandleExternal<typeof catalogInterface>>
    >
  >;
  const catalogManyRows = await catalogMany;
  type _CatalogManyRows = Assert<
    IsEqual<
      typeof catalogManyRows,
      readonly WorkflowHandleExternal<typeof catalogInterface>[]
    >
  >;
  void catalogManyRows;

  const _shadowFind = await c.workflows.shadow.find((s) => eq(s.args.flag, true));
  type _ShadowFind = Assert<
    IsEqual<
      typeof _shadowFind,
      readonly WorkflowHandleExternal<typeof shadowInterface>[]
    >
  >;
  void _shadowFind;

  const orch = c.workflows.orchestrator.get({ ref: "idem-orch" });
  type _OrchHandle = Assert<
    IsEqual<typeof orch, GroundedWorkflowHandleExternal<typeof orchestratorWorkflow>>
  >;

  const workerMany = orch.childWorkflows.worker.find((s) =>
    eq(s.args.task, "ping"),
  );
  type _WorkerManyHandle = Assert<
    IsEqual<
      typeof workerMany,
      FindResult<AttachedChildWorkflowExternalHandle<typeof workerHeader>>
    >
  >;
  const workerManyRows = await workerMany;
  type _WorkerManyRows = Assert<
    IsEqual<
      typeof workerManyRows,
      readonly AttachedChildWorkflowExternalHandle<typeof workerHeader>[]
    >
  >;
  void workerManyRows;

  const workerCount = await orch.childWorkflows.worker.count((s) =>
    gt(s.createdAt, new Date(0)),
  );
  type _WorkerCount = Assert<IsEqual<typeof workerCount, number>>;
  void workerCount;

  // @ts-expect-error — `shadow` rows have `{ flag: boolean }` args, not `sku`
  await c.workflows.shadow.find((s) => eq(s.args.sku, "nope"));

  // @ts-expect-error — not a valid `WorkflowStatus` literal
  await c.workflows.catalog.find((s) => eq(s.status, "not-a-status"));

  // @ts-expect-error — child namespace is typed to worker args (`task`), not catalog `sku`
  await orch.childWorkflows.worker.find((s) => eq(s.args.sku, "x"));
}

void _client14SearchSurface(client14);

// =============================================================================
// `.extend` — header-derived weak root + attached child; second `extend` rejected
// =============================================================================

async function _client14ExtendSurface(
  c: WorkflowClient<{
    catalog: typeof catalogInterface;
    shadow: typeof shadowInterface;
    orchestrator: typeof orchestratorWorkflow;
    workerWeak: typeof workerHeader;
  }>,
) {
  const catalogRoot = c.workflows.catalog.get({
    sku: "idem-catalog",
    qty: 1,
    region: "us",
  });
  type _CatalogRoot = Assert<
    IsEqual<typeof catalogRoot, GroundedWorkflowHandleExternal<typeof catalogInterface>>
  >;
  void catalogRoot.streams.out;

  type _CatalogNoExtendKey = Assert<
    IsEqual<"extend" extends keyof typeof catalogRoot ? true : false, false>
  >;
  // @ts-expect-error — catalog registry entry is `WorkflowInterface`: handle has no `extend`
  void catalogRoot.extend(catalogInterface);

  const weakRoot = c.workflows.workerWeak.get({ task: "idem-worker-weak" });
  type _WeakRoot = Assert<
    IsEqual<typeof weakRoot, GroundedWorkflowHandleExternal<typeof workerHeader>>
  >;

  const workerStrong = weakRoot.extend(workerInterface);
  type _WorkerStrong = Assert<
    typeof workerStrong extends WorkflowHandleExternal<typeof workerInterface>
      ? true
      : false
  >;
  void workerStrong.streams.progress.read(0);
  void workerStrong.events.done.isSet();
  type _WorkerStrongNoExtendKey = Assert<
    IsEqual<"extend" extends keyof typeof workerStrong ? true : false, false>
  >;
  // @ts-expect-error — after widen, `extend` is completely absent from the handle type
  void workerStrong.extend(workerInterface);

  const orch2 = c.workflows.orchestrator.get({ ref: "idem-orch-2" });
  type _Orch2Handle = Assert<
    IsEqual<typeof orch2, GroundedWorkflowHandleExternal<typeof orchestratorWorkflow>>
  >;
  // Synthetic branded id for typing `.get` / `.extend` (real ids come from the engine).
   
  const childId = "ch-1" as AttachedChildWorkflowId<typeof workerHeader>;
  const rawChild = orch2.childWorkflows.worker.get(childId);
  type _RawChild = Assert<
    IsEqual<
      typeof rawChild,
      AttachedChildWorkflowExternalHandle<typeof workerHeader>
    >
  >;

  const childStrong = rawChild.extend(workerInterface);
  type _ChildStrong = Assert<
    typeof childStrong extends AttachedChildWorkflowExternalHandle<
      typeof workerInterface
    >
      ? true
      : false
  >;
  void childStrong.streams.progress;
  void childStrong.events.done;

  // @ts-expect-error — widened handle is no longer header-derived: no second `extend`
  void childStrong.extend(workerInterface);
}

void _client14ExtendSurface(client14);

// =============================================================================
// `extend` — incompatible `TW` (name / channel keys / nested args / stream schema)
// =============================================================================

const extendWrongNameHeader = defineWorkflowHeader({
  name: "extContractWN",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
});

const extendWrongNameIface = defineWorkflowInterface({
  name: "extContractWN_Other",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
});

const extendChHeader = defineWorkflowHeader({
  name: "extContractCh",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  channels: { ch1: z.object({ a: z.string() }) },
});

const extendChIfaceWrongKey = defineWorkflowInterface({
  name: "extContractCh",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  channels: { ch2: z.object({ a: z.string() }) },
});

const extendChIfaceOk = defineWorkflowInterface({
  name: "extContractCh",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  channels: {
    ch1: z.object({ a: z.string() }),
    chAux: z.boolean(),
  },
});

const extendArgsHeader = defineWorkflowHeader({
  name: "extContractArgs",
  args: z.object({ a: z.array(z.object({ b: z.string() })) }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ a: z.array(z.object({ b: z.string() })) }),
    deriveIdentity: ({
      args,
    }: {
      args: { a: Array<{ b: string }> };
      metadata: unknown;
    }) => ({ a: args.a }),
    deriveIdempotencyKey: (id: { a: Array<{ b: string }> }) =>
      JSON.stringify(id.a),
  },
});

const extendArgsIfaceWrong = defineWorkflowInterface({
  name: "extContractArgs",
  args: z.object({ a: z.array(z.object({ b: z.number() })) }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ a: z.array(z.object({ b: z.number() })) }),
    deriveIdentity: ({
      args,
    }: {
      args: { a: Array<{ b: number }> };
      metadata: unknown;
    }) => ({ a: args.a }),
    deriveIdempotencyKey: (id: { a: Array<{ b: number }> }) =>
      JSON.stringify(id.a),
  },
});

/** Same channel key as the header, but incompatible decoded payload (easy to miss vs a wrong key). */
const extendChPayloadHeader = defineWorkflowHeader({
  name: "extContractChPayload",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  channels: { ch1: z.object({ n: z.number() }) },
});

const extendChPayloadIfaceWrong = defineWorkflowInterface({
  name: "extContractChPayload",
  args: z.void(),
  metadata: z.undefined(),
  result: z.void(),
  identity: explicitKeyIdentity,
  channels: { ch1: z.object({ n: z.string() }) },
});

const extendContractClient = createTestWorkflowClient({
  wrongName: extendWrongNameHeader,
  wrongCh: extendChHeader,
  wrongArgs: extendArgsHeader,
  wrongChPayload: extendChPayloadHeader,
});

async function _client14ExtendWrongContract(
  cx: WorkflowClient<{
    wrongName: typeof extendWrongNameHeader;
    wrongCh: typeof extendChHeader;
    wrongArgs: typeof extendArgsHeader;
    wrongChPayload: typeof extendChPayloadHeader;
  }>,
) {
  const hN = cx.workflows.wrongName.get({ key: "idem-wn" });
  // @ts-expect-error — widen target must share the same `name` literal as the header
  void hN.extend(extendWrongNameIface);

  const hC = cx.workflows.wrongCh.get({ key: "idem-ch" });
  void hC.extend(extendChIfaceOk);
  // @ts-expect-error — header exposes `ch1`; widen target replaces the slot with `ch2`
  void hC.extend(extendChIfaceWrongKey);

  const hA = cx.workflows.wrongArgs.get({ a: [{ b: "idem-args" }] });
  // @ts-expect-error — decoded `args` disagree on nested `b` (`string` vs `number`)
  void hA.extend(extendArgsIfaceWrong);

  const hP = cx.workflows.wrongChPayload.get({ key: "idem-p" });
  // @ts-expect-error — same channel key `ch1` but incompatible nested field type (`number` vs `string`)
  void hP.extend(extendChPayloadIfaceWrong);
}

void _client14ExtendWrongContract(extendContractClient);
