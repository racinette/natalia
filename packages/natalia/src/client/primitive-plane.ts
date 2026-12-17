import type {
  AnyWorkflowHeader,
  AttachedChildWorkflowExternalHandle,
  AttachedChildWorkflowId,
  AttachedChildWorkflowNamespaceExternal,
  ClientMode,
  FetchRowOptions,
  HaltHandle,
  HaltRecord,
  HaltsNamespaceExternal,
  WorkflowRow,
} from "../types";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { validateStandardSchema } from "../internal/standard-schema";
import type {
  PrimitivePlaneTarget,
  RegisteredChildWorkflowMeta,
  StorageBackend,
} from "../internal/storage-backend";
import {
  attachPrefetchedRow,
  decodeWorkflowRow,
  isStandardSchema,
  parseCountArgument,
  parseFindArguments,
  runWatchLoop,
  type ClientRuntimeContext,
  type RawPrimitiveMapsLike,
  type TxRunner,
} from "./shared";

// =============================================================================
// PRIMITIVE PLANE (CHANNELS, STREAMS, EVENTS, ATTRIBUTES)
// =============================================================================

function targetRootDefinitionName(target: PrimitivePlaneTarget): string {
  switch (target.kind) {
    case "workflow":
      return target.definitionName;
    case "child":
      return target.parentDefinitionName;
    case "comp":
      return target.workflowDefinitionName;
  }
}

function initialTargetInstanceId(
  target: PrimitivePlaneTarget,
): string | undefined {
  switch (target.kind) {
    case "workflow":
      return target.id;
    case "child":
      return target.childId;
    case "comp":
      return target.compId;
  }
}

export function buildPrimitivePlane<TRaw>(params: {
  readonly decl: RawPrimitiveMapsLike | undefined;
  readonly target: PrimitivePlaneTarget;
  readonly mode: ClientMode;
  readonly runTx: TxRunner<TRaw>;
  readonly getBackend: () => StorageBackend<TRaw>;
  readonly getPollMs: () => number;
  readonly assertAvailable: () => void;
}): {
  readonly channels: Record<string, unknown>;
  readonly streams: Record<string, unknown>;
  readonly events: Record<string, unknown>;
  readonly attributes: Record<string, unknown>;
} {
  const { decl, target, mode, runTx, getBackend, getPollMs, assertAvailable } =
    params;
  const channels: Record<string, unknown> = {};
  const streams: Record<string, unknown> = {};
  const events: Record<string, unknown> = {};
  const attributes: Record<string, unknown> = {};
  const rootDefName = targetRootDefinitionName(target);
  // Once resolved from a grounded handle's first read, cache the instance id
  // so subsequent watches filter out notifications for sibling instances.
  let cachedInstanceId = initialTargetInstanceId(target);

  const subscribeTargetedWatch = (wake: () => void) =>
    getBackend().subscribePrimitiveWatch(rootDefName, (notifiedId) => {
      if (
        !notifiedId ||
        !cachedInstanceId ||
        notifiedId === cachedInstanceId
      ) {
        wake();
      }
    });

  if (decl?.channels) {
    for (const [chName, rawSchema] of Object.entries(decl.channels)) {
      channels[chName] = {
        send: async (data: unknown) => {
          assertAvailable();
          if (isStandardSchema(rawSchema)) {
            await validateStandardSchema(
              rawSchema,
              data,
              `${rootDefName}.channels.${chName}`,
            );
          }
          return runTx((backend, raw) =>
            backend.sendChannelMessage(raw, target, chName, data),
          );
        },
      };
    }
  }

  if (decl?.streams) {
    for (const [stName, rawSchema] of Object.entries(decl.streams)) {
      const readRaw = async (offset: number) => {
        const res = await runTx((backend, raw) =>
          backend.readStreamOffset(raw, target, stName, offset),
        );
        if (!res.ok) {
          if (res.status === "not_set" && res.instanceId) {
            cachedInstanceId = res.instanceId;
          }
          return { ok: false as const, status: res.status };
        }
        const decoded = isStandardSchema(rawSchema)
          ? await validateStandardSchema(
              rawSchema,
              res.data,
              `${rootDefName}.streams.${stName}`,
            )
          : res.data;
        return {
          ok: true as const,
          status: "read" as const,
          data: decoded,
          offset: res.offset,
        };
      };

      const reader: Record<string, unknown> = { readNowait: readRaw };
      if (mode === "unbound") {
        reader.read = async (
          offset: number,
          opts?: { readonly signal?: AbortSignal },
        ) =>
          runWatchLoop({
            subscribe: subscribeTargetedWatch,
            checkOnce: async () => {
              const snap = await readRaw(offset);
              return snap.status === "not_set" ? null : snap;
            },
            clock: getBackend().clock,
            pollMs: getPollMs(),
            signal: opts?.signal,
            assertAvailable,
          });
      }
      streams[stName] = reader;
    }
  }

  if (decl?.events) {
    for (const evName of Object.keys(decl.events)) {
      const isSet = async () => {
        const res = await runTx((backend, raw) =>
          backend.checkEventSet(raw, target, evName),
        );
        if (!res.ok && res.status === "not_set") {
          if (res.instanceId) cachedInstanceId = res.instanceId;
          return { ok: false as const, status: "not_set" as const };
        }
        return res;
      };

      const accessor: Record<string, unknown> = { isSet };
      if (mode === "unbound") {
        accessor.wait = async (opts?: { readonly signal?: AbortSignal }) =>
          runWatchLoop({
            subscribe: subscribeTargetedWatch,
            checkOnce: async () => {
              const snap = await isSet();
              return snap.status === "not_set" ? null : snap;
            },
            clock: getBackend().clock,
            pollMs: getPollMs(),
            signal: opts?.signal,
            assertAvailable,
          });
      }
      events[evName] = accessor;
    }
  }

  if (decl?.attributes) {
    for (const [attrName, rawSchema] of Object.entries(decl.attributes)) {
      const fetchAttr = async (afterVersion?: number) => {
        const res = await runTx((backend, raw) =>
          backend.getAttributeSnapshot(raw, target, attrName, afterVersion),
        );
        if (!res.ok) {
          if (res.status === "not_set" && res.instanceId) {
            cachedInstanceId = res.instanceId;
          }
          return { ok: false as const, status: res.status };
        }
        const decoded = isStandardSchema(rawSchema)
          ? await validateStandardSchema(
              rawSchema,
              res.value,
              `${rootDefName}.attributes.${attrName}`,
            )
          : res.value;
        return {
          ok: true as const,
          status: "ok" as const,
          value: decoded,
          version: res.version,
        };
      };

      const accessor: Record<string, unknown> = {
        getNowait: () => fetchAttr(undefined),
      };
      if (mode === "unbound") {
        accessor.get = async (opts?: {
          readonly signal?: AbortSignal;
          readonly afterVersion?: number;
        }) =>
          runWatchLoop({
            subscribe: subscribeTargetedWatch,
            checkOnce: async () => {
              const snap = await fetchAttr(opts?.afterVersion);
              return snap.status === "not_set" ? null : snap;
            },
            clock: getBackend().clock,
            pollMs: getPollMs(),
            signal: opts?.signal,
            assertAvailable,
          });
      }
      attributes[attrName] = accessor;
    }
  }

  return { channels, streams, events, attributes };
}

// =============================================================================
// HALTS NAMESPACE
// =============================================================================

export function buildHaltsNamespace<TRaw>(
  workflowDefinitionName: string,
  owner: {
    readonly workflowId?: string;
    readonly idempotencyKey?: string;
    readonly compId?: string;
  },
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): HaltsNamespaceExternal {
  const makeHandle = (haltId: number): HaltHandle => ({
    id: haltId,
    fetchRow: (async (opts?: FetchRowOptions<HaltRecord>) => {
      return runTx((backend, raw) =>
        backend.fetchHaltRow(
          raw,
          workflowDefinitionName,
          owner,
          haltId,
          opts?.fields,
        ),
      );
    }) as HaltHandle["fetchRow"],
  });

  return {
    get: (id: number) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findHalts(
          raw,
          workflowDefinitionName,
          owner,
          querySpec,
        );
        return items.map((item) =>
          attachPrefetchedRow(
            makeHandle(item.id),
            hasFieldsPrefetch,
            item.row,
          ),
        );
      });
    }) as unknown as HaltsNamespaceExternal["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countHalts(raw, workflowDefinitionName, owner, where),
      );
    },
  };
}

// =============================================================================
// ATTACHED CHILD WORKFLOW HANDLE & NAMESPACE
// =============================================================================

export function buildAttachedChildHandle<TRaw, TMode extends ClientMode>(
  ctx: ClientRuntimeContext<TRaw>,
  parentDefinitionName: string,
  parentRef: {
    readonly workflowId?: string;
    readonly idempotencyKey?: string;
    readonly compId?: string;
    readonly parentIsComp: boolean;
  },
  resolveParentId: (
    backend: StorageBackend<TRaw>,
    raw: TRaw | undefined,
  ) => Promise<string | null>,
  childMeta: RegisteredChildWorkflowMeta,
  rawChild: RawPrimitiveMapsLike | undefined,
  childId: string,
  mode: TMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): AttachedChildWorkflowExternalHandle<AnyWorkflowHeader, TMode> {
  const primitives = buildPrimitivePlane({
    decl: rawChild ?? ctx.rawWorkflowsByName.get(childMeta.name),
    target: {
      kind: "child",
      parentDefinitionName,
      parentId: parentRef.parentIsComp
        ? parentRef.compId
        : parentRef.workflowId,
      parentIdempotencyKey: parentRef.parentIsComp
        ? undefined
        : parentRef.idempotencyKey,
      parentIsComp: parentRef.parentIsComp,
      childSlot: childMeta.slot,
      childId,
    },
    mode,
    runTx,
    getBackend: () => ctx.getBackend(),
    getPollMs: () => ctx.getFallbackIntervalMs(),
    assertAvailable,
  });
  const handle: Record<string, unknown> = {
    id: childId as AttachedChildWorkflowId<AnyWorkflowHeader>,
    attributes: primitives.attributes,
    streams: primitives.streams,
    events: primitives.events,
    channels: primitives.channels,
    fetchRow: async (opts?: FetchRowOptions<WorkflowRow>) => {
      return runTx(async (backend, raw) => {
        const parentId = await resolveParentId(backend, raw);
        if (!parentId) return undefined;
        const row = await backend.fetchChildWorkflowRow(
          raw,
          parentDefinitionName,
          parentId,
          parentRef.parentIsComp,
          childMeta.slot,
          childId,
          opts?.fields,
        );
        if (!row) return undefined;
        return decodeWorkflowRow(childMeta, row);
      });
    },
    extend: (contract: unknown) => {
      assertAvailable();
      const c = contract as {
        readonly name?: string;
        readonly args?: StandardSchemaV1;
        readonly metadata?: StandardSchemaV1;
        readonly result?: StandardSchemaV1;
      } & RawPrimitiveMapsLike;
      const extMeta: RegisteredChildWorkflowMeta = {
        slot: childMeta.slot,
        name: c.name ?? childMeta.name,
        argsSchema: c.args ?? childMeta.argsSchema,
        metadataSchema: c.metadata ?? childMeta.metadataSchema,
        resultSchema: c.result ?? childMeta.resultSchema,
      };
      return buildAttachedChildHandle(
        ctx,
        parentDefinitionName,
        parentRef,
        resolveParentId,
        extMeta,
        c,
        childId,
        mode,
        runTx,
        assertAvailable,
      );
    },
  };
  return handle as unknown as AttachedChildWorkflowExternalHandle<
    AnyWorkflowHeader,
    TMode
  >;
}

export function buildAttachedChildNamespace<TRaw, TMode extends ClientMode>(
  ctx: ClientRuntimeContext<TRaw>,
  parentDefinitionName: string,
  parentRef: {
    readonly workflowId?: string;
    readonly idempotencyKey?: string;
    readonly compId?: string;
    readonly parentIsComp: boolean;
  },
  childMeta: RegisteredChildWorkflowMeta,
  rawChild: RawPrimitiveMapsLike | undefined,
  mode: TMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): AttachedChildWorkflowNamespaceExternal<AnyWorkflowHeader, TMode> {
  const resolveParentId = async (
    backend: StorageBackend<TRaw>,
    raw: TRaw | undefined,
  ): Promise<string | null> => {
    if (parentRef.parentIsComp) {
      return parentRef.compId ?? null;
    }
    if (parentRef.workflowId) return parentRef.workflowId;
    if (!parentRef.idempotencyKey) return null;
    const wfRow = await backend.fetchWorkflowRowByKey(
      raw,
      parentDefinitionName,
      parentRef.idempotencyKey,
      { id: true },
    );
    return wfRow?.id ?? null;
  };

  return {
    get: (childId: AttachedChildWorkflowId<AnyWorkflowHeader>) => {
      assertAvailable();
      return buildAttachedChildHandle(
        ctx,
        parentDefinitionName,
        parentRef,
        resolveParentId,
        childMeta,
        rawChild,
        childId,
        mode,
        runTx,
        assertAvailable,
      );
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const parentId = await resolveParentId(backend, raw);
        if (!parentId) return [];
        const items = await backend.findChildWorkflows(
          raw,
          parentDefinitionName,
          parentId,
          parentRef.parentIsComp,
          childMeta.slot,
          querySpec,
        );
        const out = [];
        for (const item of items) {
          const handle = buildAttachedChildHandle(
            ctx,
            parentDefinitionName,
            parentRef,
            resolveParentId,
            childMeta,
            rawChild,
            item.id,
            mode,
            runTx,
            assertAvailable,
          );
          const decodedRow = hasFieldsPrefetch
            ? await decodeWorkflowRow(childMeta, item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decodedRow));
        }
        return out;
      });
    }) as unknown as AttachedChildWorkflowNamespaceExternal<
      AnyWorkflowHeader,
      TMode
    >["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx(async (backend, raw) => {
        const parentId = await resolveParentId(backend, raw);
        if (!parentId) return 0;
        return backend.countChildWorkflows(
          raw,
          parentDefinitionName,
          parentId,
          parentRef.parentIsComp,
          childMeta.slot,
          where,
        );
      });
    },
  };
}
