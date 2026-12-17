import type {
  AnyWorkflowHeader,
  ClientMode,
  FetchRowOptions,
  TimeBoundary,
  TopLevelWorkflowHeader,
  WorkflowClientAccessor,
  WorkflowHandleExternal,
  WorkflowId,
  WorkflowRow,
} from "../types";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { buildStorageSchemaCatalog } from "../internal/schema-catalog";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "../internal/standard-schema";
import type { RegisteredWorkflowMeta } from "../internal/storage-backend";
import {
  buildAttachedChildNamespace,
  buildHaltsNamespace,
  buildPrimitivePlane,
} from "./primitive-plane";
import { buildRequestCompNamespace } from "./requests";
import {
  attachPrefetchedRow,
  awaitWorkflowSettled,
  decodeWorkflowRow,
  parseCountArgument,
  parseFindArguments,
  resolveStartTiming,
  runWatchLoop,
  type ClientRuntimeContext,
  type RawPrimitiveMapsLike,
  type TxRunner,
} from "./shared";
import { buildStepCompNamespace } from "./step-compensations";

// =============================================================================
// WORKFLOW HANDLE & EXTERNAL LINEAGE NAMESPACE
// =============================================================================

export function buildExternalLineageNamespace<TRaw, TMode extends ClientMode>(
  ctx: ClientRuntimeContext<TRaw>,
  callerDefinitionName: string,
  callerGrounding: {
    readonly id?: WorkflowId;
    readonly idempotencyKey: string;
  },
  slot: string,
  targetMeta: RegisteredWorkflowMeta,
  rawTarget: RawPrimitiveMapsLike | undefined,
  mode: TMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
) {
  return {
    get: (identity: unknown) => {
      assertAvailable();
      const decodedIdentity = targetMeta.identitySchema
        ? validateStandardSchemaSync(
            targetMeta.identitySchema,
            identity,
            `${targetMeta.name}.identity`,
          )
        : identity;
      if (!targetMeta.deriveIdempotencyKey) {
        throw new Error(
          `External workflow "${targetMeta.name}" is missing identity.deriveIdempotencyKey`,
        );
      }
      const idempotencyKey = targetMeta.deriveIdempotencyKey(decodedIdentity);
      return buildWorkflowHandle(
        ctx,
        targetMeta,
        rawTarget,
        { idempotencyKey },
        mode,
        runTx,
        assertAvailable,
      );
    },
    find: async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findExternalLineageWorkflows(
          raw,
          callerDefinitionName,
          callerGrounding,
          slot,
          targetMeta.name,
          querySpec,
        );
        const out = [];
        for (const item of items) {
          const handle = buildWorkflowHandle(
            ctx,
            targetMeta,
            rawTarget,
            { id: item.id, idempotencyKey: item.idempotencyKey },
            mode,
            runTx,
            assertAvailable,
          );
          const decodedRow = hasFieldsPrefetch
            ? await decodeWorkflowRow(targetMeta, item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decodedRow));
        }
        return out;
      });
    },
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countExternalLineageWorkflows(
          raw,
          callerDefinitionName,
          callerGrounding,
          slot,
          targetMeta.name,
          where,
        ),
      );
    },
  };
}

async function decodeWaitSnapshot(
  wfMeta: RegisteredWorkflowMeta,
  rawWf: RawPrimitiveMapsLike | undefined,
  snap: Awaited<
    ReturnType<
      ClientRuntimeContext<unknown>["getBackend"]
    >["fetchWorkflowWaitSnapshot"] extends (...args: never[]) => infer R
      ? R
      : never
  >,
) {
  if (snap.state === "not_found") {
    return { ok: false as const, status: "not_found" as const };
  }
  if (snap.state === "live") {
    return null;
  }
  if (snap.status === "completed") {
    const data =
      wfMeta.resultSchema && snap.resultDefined
        ? await validateStandardSchema(
            wfMeta.resultSchema,
            snap.result,
            `${wfMeta.name}.result`,
          )
        : snap.result;
    return {
      ok: true as const,
      status: "completed" as const,
      data,
    };
  }
  if (snap.status === "failed") {
    const code = snap.error?.code ?? snap.error?.type ?? "UnknownError";
    const errDef = rawWf?.errors?.[code];
    const decodedDetails =
      errDef && typeof errDef === "object" && "~standard" in errDef
        ? await validateStandardSchema(
            errDef as StandardSchemaV1,
            snap.error?.details,
            `${wfMeta.name}.errors.${code}`,
          )
        : snap.error?.details;
    return {
      ok: false as const,
      status: "failed" as const,
      error: {
        type: "ExplicitError" as const,
        code,
        message: snap.error?.message ?? "",
        details: decodedDetails,
      },
    };
  }
  return {
    ok: false as const,
    status: "terminated" as const,
    reason: snap.terminationReason ?? "terminated_by_signal",
  };
}

export function buildWorkflowHandle<TRaw, TMode extends ClientMode>(
  ctx: ClientRuntimeContext<TRaw>,
  wfMeta: RegisteredWorkflowMeta,
  rawWf: RawPrimitiveMapsLike | undefined,
  grounding: {
    readonly id?: WorkflowId;
    readonly idempotencyKey: string;
  },
  mode: TMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): WorkflowHandleExternal<AnyWorkflowHeader, TMode> {
  const resolvedRawWf = rawWf ?? ctx.rawWorkflowsByName.get(wfMeta.name);
  const primitives = buildPrimitivePlane({
    decl: resolvedRawWf,
    target: {
      kind: "workflow",
      definitionName: wfMeta.name,
      id: grounding.id,
      idempotencyKey: grounding.idempotencyKey,
    },
    mode,
    runTx,
    getBackend: () => ctx.getBackend(),
    getPollMs: () => ctx.getFallbackIntervalMs(),
    assertAvailable,
  });

  const childWorkflows: Record<string, unknown> = {};
  for (const [childSlot, childMeta] of Object.entries(wfMeta.childSlots)) {
    const rawChild =
      resolvedRawWf?.childWorkflows?.[childSlot] ??
      ctx.rawWorkflowsByName.get(childMeta.name);
    childWorkflows[childSlot] = buildAttachedChildNamespace(
      ctx,
      wfMeta.name,
      {
        workflowId: grounding.id,
        idempotencyKey: grounding.idempotencyKey,
        parentIsComp: false,
      },
      childMeta,
      rawChild,
      mode,
      runTx,
      assertAvailable,
    );
  }

  const externalWorkflows: Record<string, unknown> = {};
  for (const [extSlot, targetWfName] of Object.entries(wfMeta.externalSlots)) {
    const targetMeta = ctx.schemaCatalog.workflowsByName.get(targetWfName);
    if (targetMeta) {
      const rawTarget =
        resolvedRawWf?.externalWorkflows?.[extSlot] ??
        ctx.rawWorkflowsByName.get(targetMeta.name);
      externalWorkflows[extSlot] = buildExternalLineageNamespace(
        ctx,
        wfMeta.name,
        grounding,
        extSlot,
        targetMeta,
        rawTarget,
        mode,
        runTx,
        assertAvailable,
      );
    }
  }

  const compSteps: Record<string, unknown> = {};
  for (const [stepSlot, stepName] of Object.entries(
    wfMeta.compensableStepSlots,
  )) {
    compSteps[stepSlot] = buildStepCompNamespace(
      ctx,
      stepName,
      [wfMeta.name],
      {
        workflowId: grounding.id,
        idempotencyKey: grounding.idempotencyKey,
      },
      mode,
      runTx,
      assertAvailable,
    );
  }

  const compRequests: Record<string, unknown> = {};
  for (const [reqSlot, reqName] of Object.entries(
    wfMeta.compensableRequestSlots,
  )) {
    compRequests[reqSlot] = buildRequestCompNamespace(
      ctx,
      reqName,
      {
        workflowDefinitionName: wfMeta.name,
        workflowId: grounding.id,
        idempotencyKey: grounding.idempotencyKey,
      },
      mode,
      runTx,
      assertAvailable,
    );
  }

  const halts = buildHaltsNamespace(
    wfMeta.name,
    {
      workflowId: grounding.id,
      idempotencyKey: grounding.idempotencyKey,
    },
    runTx,
    assertAvailable,
  );

  // A handle grounded by identity has not read the workflow: no id.
  const handle: Record<string, unknown> = {
    ...(grounding.id !== undefined ? { id: grounding.id } : {}),
    idempotencyKey: grounding.idempotencyKey,
    attributes: primitives.attributes,
    streams: primitives.streams,
    events: primitives.events,
    channels: primitives.channels,
    halts,
    childWorkflows,
    externalWorkflows,
    compensations: {
      steps: compSteps,
      requests: compRequests,
    },
    fetchRow: async (opts?: FetchRowOptions<WorkflowRow>) => {
      return runTx(async (backend, raw) => {
        const row = grounding.id
          ? await backend.fetchWorkflowRowById(
              raw,
              wfMeta.name,
              grounding.id,
              opts?.fields,
            )
          : await backend.fetchWorkflowRowByKey(
              raw,
              wfMeta.name,
              grounding.idempotencyKey,
              opts?.fields,
            );
        if (!row) return undefined;
        return decodeWorkflowRow(wfMeta, row);
      });
    },
    sigkill: async () => {
      const outcome = await runTx((backend, raw) =>
        backend.signalWorkflowTerminate(raw, wfMeta.name, grounding, "sigkill"),
      );
      if (outcome.status !== "signalled") return outcome;
      // Its owner archives it; outside a session, wait until it has.
      if (mode !== "unbound") return { status: "terminated" };
      return awaitWorkflowSettled(ctx, wfMeta.name, grounding, assertAvailable);
    },
    sigterm: async () => {
      const outcome = await runTx((backend, raw) =>
        backend.signalWorkflowTerminate(raw, wfMeta.name, grounding, "sigterm"),
      );
      // A workflow asked to unwind is terminating, whoever applies it.
      return outcome.status === "signalled" ? { status: "terminated" } : outcome;
    },
    extend: (contract: unknown) => {
      assertAvailable();
      const extCatalog = buildStorageSchemaCatalog({
        [wfMeta.slot]: contract,
      });
      const extMeta = extCatalog.workflowsByName.get(wfMeta.name) ?? wfMeta;
      return buildWorkflowHandle(
        ctx,
        extMeta,
        contract as RawPrimitiveMapsLike,
        grounding,
        mode,
        runTx,
        assertAvailable,
      );
    },
  };

  if (mode === "unbound") {
    handle.wait = async (options?: { readonly signal?: AbortSignal }) => {
      const backend = ctx.getBackend();
      return runWatchLoop({
        subscribe: (triggerWake) =>
          backend.subscribeWorkflowSettlement(wfMeta.name, (notifiedKey) => {
            if (!notifiedKey || notifiedKey === grounding.idempotencyKey) {
              triggerWake();
            }
          }),
        checkOnce: async () => {
          const snap = await runTx((b, raw) =>
            b.fetchWorkflowWaitSnapshot(raw, wfMeta.name, grounding),
          );
          return decodeWaitSnapshot(wfMeta, rawWf, snap);
        },
        clock: backend.clock,
        pollMs: ctx.getFallbackIntervalMs(),
        signal: options?.signal,
        assertAvailable,
      });
    };
  }

  return handle as unknown as WorkflowHandleExternal<AnyWorkflowHeader, TMode>;
}

// =============================================================================
// WORKFLOW CLIENT ACCESSOR
// =============================================================================

export function buildWorkflowAccessor<TRaw, TMode extends ClientMode>(
  ctx: ClientRuntimeContext<TRaw>,
  wfMeta: RegisteredWorkflowMeta,
  rawWf: RawPrimitiveMapsLike | undefined,
  mode: TMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): WorkflowClientAccessor<TopLevelWorkflowHeader, TMode> {
  const deriveStartInput = async (
    args: unknown,
    options: Record<string, unknown> | undefined,
  ) => {
    const decodedArgs = wfMeta.argsSchema
      ? await validateStandardSchema(
          wfMeta.argsSchema,
          args,
          `${wfMeta.name}.args`,
        )
      : args;

    const rawMeta = options ? options.metadata : undefined;
    const decodedMetadata = wfMeta.metadataSchema
      ? await validateStandardSchema(
          wfMeta.metadataSchema,
          rawMeta,
          `${wfMeta.name}.metadata`,
        )
      : rawMeta;

    const candidateIdentity = wfMeta.deriveIdentity
      ? wfMeta.deriveIdentity({
          args: decodedArgs,
          metadata: decodedMetadata,
        })
      : options?.identity;

    const decodedIdentity = wfMeta.identitySchema
      ? await validateStandardSchema(
          wfMeta.identitySchema,
          candidateIdentity,
          `${wfMeta.name}.identity`,
        )
      : candidateIdentity;

    if (!wfMeta.deriveIdempotencyKey) {
      throw new Error(
        `Top-level workflow "${wfMeta.name}" is missing identity.deriveIdempotencyKey`,
      );
    }
    const idempotencyKey = wfMeta.deriveIdempotencyKey(decodedIdentity);
    const { scheduledAt, deadlineAt } = resolveStartTiming(
      options?.delay as TimeBoundary | undefined,
      options?.deadline as TimeBoundary | undefined,
    );
    const seed = typeof options?.seed === "string" ? options.seed : null;

    return {
      definitionName: wfMeta.name,
      idempotencyKey,
      args: decodedArgs,
      metadata: decodedMetadata,
      scheduledAt,
      deadlineAt,
      seed,
    };
  };

  const accessor: Record<string, unknown> = {
    start: async (args: unknown, options: Record<string, unknown>) => {
      assertAvailable();
      const startInput = await deriveStartInput(args, options);
      return runTx(async (backend, raw) => {
        const started = await backend.startWorkflow(raw, startInput);
        const handle = buildWorkflowHandle(
          ctx,
          wfMeta,
          rawWf,
          {
            id: started.id,
            idempotencyKey: started.idempotencyKey,
          },
          mode,
          runTx,
          assertAvailable,
        );
        return {
          handle,
          created: started.created,
        };
      });
    },

    get: (identity: unknown) => {
      assertAvailable();
      const decodedIdentity = wfMeta.identitySchema
        ? validateStandardSchemaSync(
            wfMeta.identitySchema,
            identity,
            `${wfMeta.name}.identity`,
          )
        : identity;
      if (!wfMeta.deriveIdempotencyKey) {
        throw new Error(
          `Top-level workflow "${wfMeta.name}" is missing identity.deriveIdempotencyKey`,
        );
      }
      const idempotencyKey = wfMeta.deriveIdempotencyKey(decodedIdentity);
      return buildWorkflowHandle(
        ctx,
        wfMeta,
        rawWf,
        { idempotencyKey },
        mode,
        runTx,
        assertAvailable,
      );
    },

    find: async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findWorkflows(raw, wfMeta.name, querySpec);
        const out = [];
        for (const item of items) {
          const handle = buildWorkflowHandle(
            ctx,
            wfMeta,
            rawWf,
            { id: item.id, idempotencyKey: item.idempotencyKey },
            mode,
            runTx,
            assertAvailable,
          );
          const decodedRow = hasFieldsPrefetch
            ? await decodeWorkflowRow(wfMeta, item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decodedRow));
        }
        return out;
      });
    },

    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countWorkflows(raw, wfMeta.name, where),
      );
    },
  };

  if (mode === "unbound") {
    accessor.execute = async (
      args: unknown,
      options: Record<string, unknown>,
    ) => {
      assertAvailable();
      const signal = options?.signal as AbortSignal | undefined;
      if (signal?.aborted) {
        throw (
          signal.reason ??
          new DOMException("The operation was aborted.", "AbortError")
        );
      }
      const startInput = await deriveStartInput(args, options);
      const backend = ctx.getBackend();
      let grounding: {
        readonly id?: WorkflowId;
        readonly idempotencyKey: string;
      } = { idempotencyKey: startInput.idempotencyKey };

      // Subscribe before starting so a brand-new workflow skips the redundant
      // initial snapshot read while still catching settlements that finish
      // before startWorkflow resolves.
      return runWatchLoop({
        subscribe: (triggerWake) =>
          backend.subscribeWorkflowSettlement(wfMeta.name, (notifiedKey) => {
            if (!notifiedKey || notifiedKey === startInput.idempotencyKey) {
              triggerWake();
            }
          }),
        onSubscribed: async () => {
          const started = await runTx((b, raw) =>
            b.startWorkflow(raw, startInput),
          );
          grounding = {
            id: started.id,
            idempotencyKey: started.idempotencyKey,
          };
          return { skipInitialCheck: started.created };
        },
        checkOnce: async () => {
          const snap = await runTx((b, raw) =>
            b.fetchWorkflowWaitSnapshot(raw, wfMeta.name, grounding),
          );
          return decodeWaitSnapshot(wfMeta, rawWf, snap);
        },
        clock: backend.clock,
        pollMs: ctx.getFallbackIntervalMs(),
        signal,
        assertAvailable,
      });
    };
  }

  return accessor as unknown as WorkflowClientAccessor<
    TopLevelWorkflowHeader,
    TMode
  >;
}
