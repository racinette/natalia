import type {
  AttemptHandle,
  ClientMode,
  OperatorAttemptsNamespaceExternal,
  RequestCompensationInstanceId,
  RequestCompensationNamespaceExternal,
  RequestCompensationRow,
  RequestCompensationUniqueHandleExternal,
  RequestCompensationWhereTemplate,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  RequestHandleExternal,
  RequestId,
  RequestNamespaceExternal,
  RequestRow,
  RequestWhereTemplate,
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
  buildFetchRow,
  buildManualEscalationRecord,
  buildQueryableNamespace,
  decodeFieldIfPresent,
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
    fetchRow: buildFetchRow<RequestHandlerAttempt>((fields) =>
      runTx(async (backend, raw) => {
        const row = await backend.fetchRequestAttemptRow(
          raw,
          requestName,
          owner,
          attemptNumber,
          fields,
        );
        return row
          ? decodeAttemptErrorRow(row, errorDefs, errorContextLabel)
          : undefined;
      }),
    ),
  });

  return buildQueryableNamespace<
    AttemptHandle<RequestHandlerAttempt>,
    RequestHandlerAttemptWhereTemplate,
    RequestHandlerAttempt,
    number,
    { readonly id: number; readonly row: Partial<RequestHandlerAttempt> }
  >({
    get: (id) => {
      assertAvailable();
      return makeAttemptHandle(id);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findRequestAttempts(raw, requestName, owner, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countRequestAttempts(raw, requestName, owner, where),
      ),
    toHandle: (item) => makeAttemptHandle(item.id),
    decodeRow: (row) => decodeAttemptErrorRow(row, errorDefs, errorContextLabel),
  });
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
    fetchRow: buildFetchRow<RequestCompensationRow>((fields) =>
      runTx(async (backend, raw) => {
        const found = await backend.fetchRequestCompensationRow(
          raw,
          requestName,
          lookup,
          fields,
        );
        return found ? decodeRow(found.row) : undefined;
      }),
    ),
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
          backend.subscribeRequestCompSettlement(requestName, (event) => {
            if (
              event.kind === "resync" ||
              !lookup.compId ||
              event.id === lookup.compId
            ) {
              triggerWake();
            }
          }),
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
          backend.subscribeRequestCompSettlement(requestName, (event) => {
            if (
              event.kind === "resync" ||
              !lookup.compId ||
              event.id === lookup.compId
            ) {
              triggerWake();
            }
          }),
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

  return buildQueryableNamespace<
    RequestCompensationUniqueHandleExternal,
    RequestCompensationWhereTemplate,
    RequestCompensationRow,
    RequestCompensationInstanceId,
    { readonly id: string; readonly row: Partial<RequestCompensationRow> }
  >({
    get: (id) => {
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
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findRequestCompensations(
          raw,
          requestName,
          querySpec,
          parentFilter,
        ),
      ),
    count: (where) =>
      runTx((backend, raw) =>
        backend.countRequestCompensations(
          raw,
          requestName,
          where,
          parentFilter,
        ),
      ),
    toHandle: (item) =>
      buildRequestCompHandle(
        ctx,
        requestName,
        { compId: item.id },
        mode,
        runTx,
        assertAvailable,
      ),
    decodeRow,
  });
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
      fetchRow: buildFetchRow<RequestRow>((fields) =>
        runTx(async (backend, raw) => {
          const found = await backend.fetchRequestRow(
            raw,
            requestName,
            requestId,
            fields,
          );
          return found ? decodeRow(found) : undefined;
        }),
      ),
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
            backend.subscribeRequestSettlement(requestName, (event) => {
              if (event.kind === "resync" || event.id === requestId) {
                triggerWake();
              }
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
            backend.subscribeRequestSettlement(requestName, (event) => {
              if (event.kind === "resync" || event.id === requestId) {
                triggerWake();
              }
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

  const queryable = buildQueryableNamespace<
    RequestHandleExternal,
    RequestWhereTemplate,
    RequestRow,
    RequestId,
    { readonly id: string; readonly row: Partial<RequestRow> }
  >({
    get: (id) => {
      assertAvailable();
      return makeHandle(id);
    },
    find: (querySpec) =>
      runTx((backend, raw) =>
        backend.findRequests(raw, requestName, querySpec),
      ),
    count: (where) =>
      runTx((backend, raw) => backend.countRequests(raw, requestName, where)),
    toHandle: (item) => makeHandle(item.id),
    decodeRow,
  });

  const ns: Record<string, unknown> = { ...queryable };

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
