import type {
  ClientMode,
  CompensationBlockNamespaceExternal,
  CompensationBlockRow,
  CompensationBlockUniqueHandleExternal,
  CompensationBlockWhereTemplate,
  CompensationId,
} from "../types";
import { encodeSchema } from "../internal/zod-schema";
import {
  buildAttachedChildNamespace,
  buildHaltsNamespace,
  buildPrimitivePlane,
} from "./primitive-plane";
import {
  buildFetchRow,
  buildQueryableNamespace,
  decodeFieldIfPresent,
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

  const decodeCompRow = (
    row: Partial<CompensationBlockRow<unknown>>,
  ): Partial<CompensationBlockRow<unknown>> => {
    const copy: Record<string, unknown> = { ...row };
    decodeFieldIfPresent(
      copy,
      "args",
      stepMeta?.argsSchema,
      `${stepName}.args`,
    );
    decodeFieldIfPresent(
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
      fetchRow: buildFetchRow<CompensationBlockRow<unknown>>((fields) =>
        runTx(async (backend, raw) => {
          const found = await backend.fetchStepCompensationRow(
            raw,
            knownWfDefName ? [knownWfDefName] : workflowDefinitionNames,
            stepName,
            compId,
            parentFilter,
            fields,
          );
          return found ? decodeCompRow(found.row) : undefined;
        }),
      ),
      skip: async (...args: unknown[]) => {
        assertAvailable();
        let encodedResult: unknown = args.length > 0 ? args[0] : undefined;
        if (stepMeta?.compensationResultSchema) {
          encodedResult = encodeSchema(
            stepMeta.compensationResultSchema,
            encodedResult,
            `${stepName}.compensation.result`,
          );
        }
        return runTx((backend, raw) =>
          backend.skipStepCompensation(
            raw,
            knownWfDefName ? [knownWfDefName] : workflowDefinitionNames,
            stepName,
            compId,
            encodedResult,
            true,
          ),
        );
      },
    };
  };

  return buildQueryableNamespace<
    CompensationBlockUniqueHandleExternal<unknown, unknown, unknown, TMode>,
    CompensationBlockWhereTemplate<unknown>,
    CompensationBlockRow<unknown>,
    CompensationId<unknown>,
    {
      readonly id: string;
      readonly workflowDefinitionName: string;
      readonly row: Partial<CompensationBlockRow<unknown>>;
    }
  >({
    get: (id) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findStepCompensations(
          raw,
          workflowDefinitionNames,
          stepName,
          querySpec,
          parentFilter,
        ),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countStepCompensations(
          raw,
          workflowDefinitionNames,
          stepName,
          where,
          parentFilter,
        ),
      ),
    toHandle: (item) => makeHandle(item.id, item.workflowDefinitionName),
    decodeRow: decodeCompRow,
  });
}
