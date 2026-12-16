import type {
  ClientMode,
  CompensationBlockNamespaceExternal,
  CompensationBlockRow,
  CompensationBlockUniqueHandleExternal,
  CompensationId,
  FetchRowOptions,
} from "../types";
import { validateStandardSchema } from "../internal/standard-schema";
import {
  buildAttachedChildNamespace,
  buildHaltsNamespace,
  buildPrimitivePlane,
} from "./primitive-plane";
import {
  attachPrefetchedRow,
  decodeFieldIfPresent,
  parseCountArgument,
  parseFindArguments,
  type ClientRuntimeContext,
  type TxRunner,
} from "./shared";

// =============================================================================
// STEP COMPENSATION NAMESPACE & HANDLE
// =============================================================================

export function buildStepCompNamespace<TRaw, TMode extends ClientMode>(
  ctx: ClientRuntimeContext<TRaw>,
  stepName: string,
  workflowDefinitionNames: readonly string[],
  parentFilter:
    | { readonly workflowId?: string; readonly idempotencyKey?: string }
    | undefined,
  mode: TMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): CompensationBlockNamespaceExternal<unknown, unknown, unknown, TMode> {
  const stepMeta = ctx.schemaCatalog.stepsByName.get(stepName);
  const rawStep = ctx.rawStepsByName.get(stepName);

  const decodeCompRow = async (
    row: Partial<CompensationBlockRow<unknown>>,
  ): Promise<Partial<CompensationBlockRow<unknown>>> => {
    const copy: Record<string, unknown> = { ...row };
    await decodeFieldIfPresent(
      copy,
      "args",
      stepMeta?.argsSchema,
      `${stepName}.args`,
    );
    await decodeFieldIfPresent(
      copy,
      "result",
      stepMeta?.compensationResultSchema,
      `${stepName}.compensation.result`,
      true,
    );
    return copy as Partial<CompensationBlockRow<unknown>>;
  };

  const makeHandle = (
    compId: string,
    knownWfDefName?: string,
  ): CompensationBlockUniqueHandleExternal<
    unknown,
    unknown,
    unknown,
    TMode
  > => {
    const wfDefForSub = knownWfDefName ?? workflowDefinitionNames[0] ?? "";
    const primitives = buildPrimitivePlane({
      decl: rawStep?.compensation,
      target: {
        kind: "comp",
        workflowDefinitionName: wfDefForSub,
        compId,
      },
      mode,
      runTx,
      getBackend: () => ctx.getBackend(),
      getPollMs: () => ctx.getFallbackIntervalMs(),
      assertAvailable,
    });

    const compChildWorkflows: Record<string, unknown> = {};
    if (stepMeta?.compensationChildSlots) {
      for (const [childSlot, childMeta] of Object.entries(
        stepMeta.compensationChildSlots,
      )) {
        const rawChild =
          rawStep?.compensation?.childWorkflows?.[childSlot] ??
          ctx.rawWorkflowsByName.get(childMeta.name);
        compChildWorkflows[childSlot] = buildAttachedChildNamespace(
          ctx,
          wfDefForSub,
          {
            compId,
            parentIsComp: true,
          },
          childMeta,
          rawChild,
          mode,
          runTx,
          assertAvailable,
        );
      }
    }

    return {
      id: compId as CompensationId<unknown>,
      attributes: primitives.attributes as never,
      events: primitives.events as never,
      channels: primitives.channels as never,
      streams: primitives.streams as never,
      childWorkflows: compChildWorkflows as never,
      halts: buildHaltsNamespace(
        wfDefForSub,
        { compId },
        runTx,
        assertAvailable,
      ),
      fetchRow: (async (
        opts?: FetchRowOptions<CompensationBlockRow<unknown>>,
      ) => {
        return runTx(async (backend, raw) => {
          const found = await backend.fetchStepCompensationRow(
            raw,
            knownWfDefName ? [knownWfDefName] : workflowDefinitionNames,
            stepName,
            compId,
            parentFilter,
            opts?.fields,
          );
          if (!found) return undefined;
          return decodeCompRow(found.row);
        });
      }) as CompensationBlockUniqueHandleExternal<
        unknown,
        unknown,
        unknown,
        TMode
      >["fetchRow"],
      skip: async (...args: unknown[]) => {
        assertAvailable();
        let decodedResult: unknown = args.length > 0 ? args[0] : undefined;
        if (stepMeta?.compensationResultSchema) {
          decodedResult = await validateStandardSchema(
            stepMeta.compensationResultSchema,
            decodedResult,
            `${stepName}.compensation.result`,
          );
        }
        return runTx((backend, raw) =>
          backend.skipStepCompensation(
            raw,
            knownWfDefName ? [knownWfDefName] : workflowDefinitionNames,
            stepName,
            compId,
            decodedResult,
            true,
          ),
        );
      },
    };
  };

  return {
    get: (id: CompensationId<unknown>) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findStepCompensations(
          raw,
          workflowDefinitionNames,
          stepName,
          querySpec,
          parentFilter,
        );
        const out = [];
        for (const item of items) {
          const handle = makeHandle(item.id, item.workflowDefinitionName);
          const decoded = hasFieldsPrefetch
            ? await decodeCompRow(item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
        }
        return out;
      });
    }) as unknown as CompensationBlockNamespaceExternal<
      unknown,
      unknown,
      unknown,
      TMode
    >["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countStepCompensations(
          raw,
          workflowDefinitionNames,
          stepName,
          where,
          parentFilter,
        ),
      );
    },
  };
}
