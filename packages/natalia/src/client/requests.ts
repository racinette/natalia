import type {
  AttemptHandle,
  ClientMode,
  FetchRowOptions,
  OperatorAttemptsNamespaceExternal,
  RequestCompensationInstanceId,
  RequestCompensationNamespaceExternal,
  RequestCompensationRow,
  RequestCompensationUniqueHandleExternal,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  RequestHandleExternal,
  RequestId,
  RequestNamespaceExternal,
  RequestRow,
} from "../types";
import {
  decodeAttemptErrorRow,
  decodeSerializedErrorRecord,
} from "../internal/declared-errors";
import {
  startRequestHandlerWorker,
  type RequestWorkerOptions,
} from "../internal/request-worker";
import { encodeSchema } from "../internal/zod-schema";
import {
  attachPrefetchedRow,
  buildManualEscalationRecord,
  decodeFieldIfPresent,
  parseCountArgument,
  parseFindArguments,
  untilApplied,
  type ClientRuntimeContext,
  type TxRunner,
} from "./shared";

// =============================================================================
// REQUEST & REQUEST-COMPENSATION ATTEMPTS
// =============================================================================

export function buildRequestAttemptsNamespace<TRaw>(
  requestName: string,
  owner: {
    readonly requestId?: string;
    readonly compId?: string;
    readonly compByRequestId?: string;
  },
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
  errorDefs?: Readonly<Record<string, unknown>>,
  errorContextLabel: string = requestName,
): OperatorAttemptsNamespaceExternal<
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate
> {
  const makeAttemptHandle = (
    attemptNumber: number,
  ): AttemptHandle<RequestHandlerAttempt> => ({
    id: attemptNumber,
    fetchRow: (async (opts?: FetchRowOptions<RequestHandlerAttempt>) => {
      return runTx(async (backend, raw) => {
        const row = await backend.fetchRequestAttemptRow(
          raw,
          requestName,
          owner,
          attemptNumber,
          opts?.fields,
        );
        return row ? decodeAttemptErrorRow(row, errorDefs, errorContextLabel) : undefined;
      });
    }) as AttemptHandle<RequestHandlerAttempt>["fetchRow"],
  });

  return {
    get: (id: number) => {
      assertAvailable();
      return makeAttemptHandle(id);
    },
    find: (async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findRequestAttempts(
          raw,
          requestName,
          owner,
          querySpec,
        );
        return items.map((item) =>
          attachPrefetchedRow(
            makeAttemptHandle(item.id),
            hasFieldsPrefetch,
            hasFieldsPrefetch
              ? decodeAttemptErrorRow(item.row, errorDefs, errorContextLabel)
              : undefined,
          ),
        );
      });
    }) as unknown as OperatorAttemptsNamespaceExternal<
      RequestHandlerAttempt,
      RequestHandlerAttemptWhereTemplate
    >["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countRequestAttempts(raw, requestName, owner, where),
      );
    },
  };
}

// =============================================================================
// REQUEST COMPENSATION HANDLE & NAMESPACE
// =============================================================================

function decodeEscalationIfPresent(
  target: Record<string, unknown>,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  contextLabel: string,
): void {
  if (!("escalation" in target) || !errorDefs) return;
  target.escalation = decodeSerializedErrorRecord(
    target.escalation,
    errorDefs,
    contextLabel,
  );
}

export function buildRequestCompHandle<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  requestName: string,
  lookup: { readonly compId?: string; readonly requestId?: string },
  mode: ClientMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): RequestCompensationUniqueHandleExternal {
  const reqMeta = ctx.schemaCatalog.requestsByName.get(requestName);
  const decodeRow = (
    row: Partial<RequestCompensationRow>,
  ): Partial<RequestCompensationRow> => {
    const copy: Record<string, unknown> = { ...row };
    decodeFieldIfPresent(
      copy,
      "payload",
      reqMeta?.payloadSchema,
      `${requestName}.payload`,
    );
    decodeFieldIfPresent(
      copy,
      "result",
      reqMeta?.compensationResultSchema,
      `${requestName}.compensation.result`,
      true,
    );
    decodeEscalationIfPresent(
      copy,
      reqMeta?.compensationErrors,
      `${requestName}.compensation`,
    );
    return copy as Partial<RequestCompensationRow>;
  };

  const attemptsOwner = lookup.compId
    ? { compId: lookup.compId }
    : { compByRequestId: lookup.requestId };

  return {
    id: (lookup.compId ?? "") as RequestCompensationInstanceId,
    attempts: buildRequestAttemptsNamespace(
      requestName,
      attemptsOwner,
      runTx,
      assertAvailable,
      reqMeta?.compensationErrors,
      `${requestName}.compensation`,
    ),
    fetchRow: (async (opts?: FetchRowOptions<RequestCompensationRow>) => {
      return runTx(async (backend, raw) => {
        const found = await backend.fetchRequestCompensationRow(
          raw,
          requestName,
          lookup,
          opts?.fields,
        );
        if (!found) return undefined;
        return decodeRow(found.row);
      });
    }) as RequestCompensationUniqueHandleExternal["fetchRow"],
    skip: async (...args: unknown[]) => {
      assertAvailable();
      let encodedResult: unknown = args.length > 0 ? args[0] : undefined;
      if (reqMeta?.compensationResultSchema) {
        encodedResult = encodeSchema(
          reqMeta.compensationResultSchema,
          encodedResult,
          `${requestName}.compensation.result`,
        );
      }
      return untilApplied(ctx, {
        mode,
        runTx,
        act: (backend, raw) =>
          backend.skipRequestComp(raw, requestName, lookup, encodedResult, true),
        subscribe: (backend, triggerWake) =>
          backend.subscribeRequestCompSettlement(requestName, triggerWake),
        whenSignalled: { status: "skipped" },
        // Skips are applied in turn, so a skip seen settled once this
        // one was left is this one or one before it.
        reported: (outcome) =>
          outcome.status === "already_terminal" && outcome.current === "skipped"
            ? ({ status: "skipped" } as const)
            : outcome,
        assertAvailable,
      });
    },
    escalateToManual: async (escalation: unknown) => {
      assertAvailable();
      const record = buildManualEscalationRecord(
        escalation,
        reqMeta?.compensationErrors,
        `${requestName}.compensation`,
      );
      return untilApplied(ctx, {
        mode,
        runTx,
        act: (backend, raw) =>
          backend.escalateRequestCompToManual(raw, requestName, lookup, record),
        subscribe: (backend, triggerWake) =>
          backend.subscribeRequestCompSettlement(requestName, triggerWake),
        whenSignalled: { status: "manual" },
        reported: (outcome) => outcome,
        assertAvailable,
      });
    },
  };
}

export function buildRequestCompNamespace<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  requestName: string,
  parentFilter:
    | {
        readonly workflowDefinitionName: string;
        readonly workflowId?: string;
        readonly idempotencyKey?: string;
      }
    | undefined,
  mode: ClientMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): RequestCompensationNamespaceExternal {
  const reqMeta = ctx.schemaCatalog.requestsByName.get(requestName);

  const decodeRow = (
    row: Partial<RequestCompensationRow>,
  ): Partial<RequestCompensationRow> => {
    const copy: Record<string, unknown> = { ...row };
    decodeFieldIfPresent(
      copy,
      "payload",
      reqMeta?.payloadSchema,
      `${requestName}.payload`,
    );
    decodeFieldIfPresent(
      copy,
      "result",
      reqMeta?.compensationResultSchema,
      `${requestName}.compensation.result`,
      true,
    );
    decodeEscalationIfPresent(
      copy,
      reqMeta?.compensationErrors,
      `${requestName}.compensation`,
    );
    return copy as Partial<RequestCompensationRow>;
  };

  return {
    get: (id: RequestCompensationInstanceId) => {
      assertAvailable();
      return buildRequestCompHandle(
        ctx,
        requestName,
        { compId: id },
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
        const items = await backend.findRequestCompensations(
          raw,
          requestName,
          querySpec,
          parentFilter,
        );
        const out = [];
        for (const item of items) {
          const handle = buildRequestCompHandle(
            ctx,
            requestName,
            { compId: item.id },
            mode,
            runTx,
            assertAvailable,
          );
          const decoded = hasFieldsPrefetch
            ? decodeRow(item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
        }
        return out;
      });
    }) as unknown as RequestCompensationNamespaceExternal["find"],
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countRequestCompensations(
          raw,
          requestName,
          where,
          parentFilter,
        ),
      );
    },
  };
}

// =============================================================================
// FORWARD REQUEST NAMESPACE
// =============================================================================

export function buildRequestNamespace<TRaw>(
  ctx: ClientRuntimeContext<TRaw>,
  requestName: string,
  mode: ClientMode,
  runTx: TxRunner<TRaw>,
  assertAvailable: () => void,
): RequestNamespaceExternal {
  const reqMeta = ctx.schemaCatalog.requestsByName.get(requestName);

  const decodeRow = (
    row: Partial<RequestRow>,
  ): Partial<RequestRow> => {
    const copy: Record<string, unknown> = { ...row };
    decodeFieldIfPresent(
      copy,
      "payload",
      reqMeta?.payloadSchema,
      `${requestName}.payload`,
    );
    decodeFieldIfPresent(
      copy,
      "response",
      reqMeta?.responseSchema,
      `${requestName}.response`,
      true,
    );
    decodeEscalationIfPresent(copy, reqMeta?.errors, requestName);
    return copy as Partial<RequestRow>;
  };

  const makeHandle = (requestId: string): RequestHandleExternal => {
    const handle: Record<string, unknown> = {
      id: requestId as RequestId,
      attempts: buildRequestAttemptsNamespace(
        requestName,
        { requestId },
        runTx,
        assertAvailable,
        reqMeta?.errors,
        requestName,
      ),
      fetchRow: async (opts?: FetchRowOptions<RequestRow>) => {
        return runTx(async (backend, raw) => {
          const found = await backend.fetchRequestRow(
            raw,
            requestName,
            requestId,
            opts?.fields,
          );
          if (!found) return undefined;
          return decodeRow(found);
        });
      },
      resolve: async (response: unknown) => {
        assertAvailable();
        const encodedResponse = reqMeta?.responseSchema
          ? encodeSchema(
              reqMeta.responseSchema,
              response,
              `${requestName}.response`,
            )
          : response;
        return untilApplied(ctx, {
          mode,
          runTx,
          act: (backend, raw) =>
            backend.resolveRequest(raw, requestName, requestId, encodedResponse, true),
          subscribe: (backend, triggerWake) =>
            backend.subscribeRequestSettlement(requestName, (settledId) => {
              if (!settledId || settledId === requestId) triggerWake();
            }),
          whenSignalled: { status: "resolved" },
          // Resolves are applied in turn, so a request seen resolved once
          // this one was left was resolved by it or one before it.
          reported: (outcome) =>
            outcome.status === "already_terminal" && outcome.current === "resolved"
              ? ({ status: "resolved" } as const)
              : outcome,
          assertAvailable,
        });
      },
      escalateToManual: async (escalation: unknown) => {
        assertAvailable();
        const record = buildManualEscalationRecord(
          escalation,
          reqMeta?.errors,
          requestName,
        );
        return untilApplied(ctx, {
          mode,
          runTx,
          act: (backend, raw) =>
            backend.escalateRequestToManual(raw, requestName, requestId, record),
          subscribe: (backend, triggerWake) =>
            backend.subscribeRequestSettlement(requestName, (settledId) => {
              if (!settledId || settledId === requestId) triggerWake();
            }),
          whenSignalled: { status: "manual" },
          reported: (outcome) => outcome,
          assertAvailable,
        });
      },
    };

    if (reqMeta?.isCompensable) {
      handle.compensation = buildRequestCompHandle(
        ctx,
        requestName,
        { requestId },
        mode,
        runTx,
        assertAvailable,
      );
    }

    return handle as unknown as RequestHandleExternal;
  };

  const ns: Record<string, unknown> = {
    get: (id: RequestId) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: async (arg0?: unknown, arg1?: unknown) => {
      const { querySpec, hasFieldsPrefetch } = parseFindArguments(
        arg0 as never,
        arg1 as never,
      );
      return runTx(async (backend, raw) => {
        const items = await backend.findRequests(
          raw,
          requestName,
          querySpec,
        );
        const out = [];
        for (const item of items) {
          const handle = makeHandle(item.id);
          const decoded = hasFieldsPrefetch
            ? decodeRow(item.row)
            : undefined;
          out.push(attachPrefetchedRow(handle, hasFieldsPrefetch, decoded));
        }
        return out;
      });
    },
    count: async (arg0?: unknown) => {
      const where = parseCountArgument(arg0 as never);
      return runTx((backend, raw) =>
        backend.countRequests(raw, requestName, where),
      );
    },
  };

  if (mode === "unbound") {
    ns.registerHandler = (
      handler: (ctx: unknown) => Promise<unknown>,
      options?: RequestWorkerOptions,
    ) => {
      assertAvailable();
      if (!reqMeta) {
        throw new Error(`Request "${requestName}" is not registered`);
      }
      const backend = ctx.getBackend();
      const worker = startRequestHandlerWorker({
        backend,
        requestMeta: reqMeta,
        forwardHandler: handler,
        options,
        fallbackIntervalMs: ctx.getFallbackIntervalMs(),
        session: ctx.workerSession(),
      });
      ctx.registeredWorkers.add(worker);
      return () => {
        ctx.registeredWorkers.delete(worker);
        worker.unsubscribe();
      };
    };
  }

  return ns as unknown as RequestNamespaceExternal;
}
