import type { TimeBoundary } from "../../types";
import {
  deriveDeterministicChildId,
  deserializeSagaRefs,
  serializeSagaEntries,
} from "../saga-helpers";
import {
  decodeSchema,
  encodeAndDecodeSchema,
  encodeSchema,
  isZodSchema,
} from "../zod-schema";
import { indexHistory } from "./history-index";
import type { ScopeContextEnv } from "./runtime-state";
import {
  ChildWorkflowHaltedError,
  resolveTimeBoundaryMs,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  wrapEntry,
  type ExecuteNestedInstanceFn,
  type ExecutionInstanceAdapter,
  type InternalEntryControl,
} from "./signals";

// =============================================================================
// `ctx.childWorkflows` ACCESSORS (ATTACHED CHILDREN + SAGA PROPAGATION)
// =============================================================================

export function buildChildWorkflowsAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
  executeNestedInstance: ExecuteNestedInstanceFn<TRaw>,
): Record<string, (args: unknown, callOpts?: Record<string, unknown>) => unknown> {
  const { runtime, scopePrefix, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const { isComp, indexed, abortSignal } = runtime;
  const {
    backend,
    clock,
    wfDef,
    definitionLookup,
    adapter,
    channelHub,
    executorId,
    defaultEvictAfterSeconds,
    sigtermSignal,
    registerCompSkipAbort,
  } = runtime.params;

  const childWorkflowsAccessors: Record<
    string,
    (args: unknown, callOpts?: Record<string, unknown>) => unknown
  > = {};

  if (wfDef.childWorkflows) {
    for (const [childSlot, childDef] of Object.entries(wfDef.childWorkflows)) {
      childWorkflowsAccessors[childSlot] = (
        rawChildArgs: unknown,
        callOpts?: Record<string, unknown>,
      ) => {
        const opKey = scopeEnv.nextOpKey();
        const childId = deriveDeterministicChildId(adapter.instanceId, opKey);
        const hasDeadline = Boolean(
          callOpts && callOpts.deadline !== undefined,
        );

        // Child termination on scope exit uses `childSigtermAbort` so child
        // unwinds its own eligible compensations cleanly before terminating!
        const childSigtermAbort = new AbortController();
        let consumed = false;
        let cancelledByScope = false;
        let settled = false;
        let settledValue: unknown = undefined;
        let hasSettledError = false;
        let settledError: unknown = undefined;
        const settledListeners = new Set<() => void>();
        let execPromise: Promise<unknown> | null = null;

        const notifySettled = () => {
          for (const fn of settledListeners) fn();
          settledListeners.clear();
        };

        const decodeChildFailedError = (
          rawErr:
            | {
                readonly type?: string | null;
                readonly code?: string | null;
                readonly message?: string | null;
                readonly details?: unknown;
              }
            | null
            | undefined,
        ) => {
          const code = rawErr?.code ?? rawErr?.type ?? "UnknownError";
          const errDef = childDef.errors?.[code];
          const decodedDetails =
            errDef && isZodSchema(errDef)
              ? decodeSchema(
                  errDef,
                  rawErr?.details,
                  `${childDef.name}.errors.${code}`,
                )
              : rawErr?.details;
          return {
            type: "ExplicitError" as const,
            code,
            message: rawErr?.message ?? "",
            details: decodedDetails,
          };
        };

        const runChildBody = (): Promise<unknown> =>
          runtime.trackWait(async () => {
            const histSettled = indexed.childSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = histSettled.atMs;
              }
              if (scopeEnv.getLocalOpCounter() >= maxLocalOp) {
                runtime.isLive = true;
              }
              if (histSettled.outcome === "timeout") {
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "terminated") {
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "failed") {
                const decodedErr = decodeChildFailedError(histSettled.error);
                return {
                  ok: false as const,
                  status: "failed" as const,
                  error: decodedErr,
                };
              }
              // Re-attach completed child's compensable saga entries onto parent!
              if (
                histSettled.childSagaRefs &&
                histSettled.childSagaRefs.length > 0
              ) {
                const childEntries = deserializeSagaRefs(
                  histSettled.childSagaRefs,
                  definitionLookup,
                );
                if (childEntries.length > 0) {
                  runtime.registerSagaEntry({
                    kind: "child_saga",
                    key: `child:${childId}`,
                    entries: childEntries,
                  });
                }
              }
              const decodedRes = decodeSchema(
                childDef.result,
                histSettled.result,
                `${childDef.name}.result`,
              );
              return { ok: true as const, result: decodedRes };
            }

            runtime.isLive = true;
            await runtime.checkDeadlineOrAbort(scopeAbortSignal);

            const encodedChildArgs = encodeSchema(
              childDef.args,
              rawChildArgs,
              `${childDef.name}.args`,
            );
            const rawChildMeta = callOpts ? callOpts.metadata : undefined;
            const encodedChildMeta = encodeSchema(
              childDef.metadata,
              rawChildMeta,
              `${childDef.name}.metadata`,
            );

            const existingDispatch = indexed.childDispatchedByOp.get(opKey);
            const dispatchAnchorMs =
              existingDispatch?.dispatchedAtMs ?? clock.now();
            const scheduledMs = resolveTimeBoundaryMs(
              callOpts?.delay as TimeBoundary | undefined,
              dispatchAnchorMs,
            );
            const eligibilityAnchor = scheduledMs ?? dispatchAnchorMs;
            const deadlineMs = resolveTimeBoundaryMs(
              callOpts?.deadline as TimeBoundary | undefined,
              eligibilityAnchor,
            );
            const seed =
              typeof callOpts?.seed === "string" ? callOpts.seed : null;

            if (!existingDispatch) {
              runtime.bufferEvent("child_dispatched", childSlot, {
                opId: opKey,
                childId,
                childSlot,
                childDefName: childDef.name,
                hasDeadline,
                dispatchedAtMs: dispatchAnchorMs,
              });
              await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
            } else {
              await runtime.flushBatch({ onlyIfDirty: true });
            }

            const childSnap = await backend.upsertChildWorkflow({
              rootDefinitionName: adapter.rootDefinitionName,
              rootWorkflowId: adapter.rootWorkflowId,
              rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
              childId,
              parentId: adapter.instanceId,
              parentIsComp: isComp,
              childSlot,
              childDefinitionName: childDef.name,
              args: encodedChildArgs,
              metadata: encodedChildMeta,
              seed,
              scheduledAt: scheduledMs !== null ? new Date(scheduledMs) : null,
              deadlineAt: deadlineMs !== null ? new Date(deadlineMs) : null,
            });
            if (!childSnap) {
              throw new WorkflowYieldSignal("fenced_or_aborted");
            }

            if (childSnap.status === "completed") {
              const childHist = indexHistory(childSnap.id, childSnap.history);
              const childSagaRefs = childHist.historySagaRefs.filter(
                (r) => !childHist.compensatedKeys.has(r.key),
              );
              const childEntries = deserializeSagaRefs(
                childSagaRefs,
                definitionLookup,
              );
              if (childEntries.length > 0) {
                runtime.registerSagaEntry({
                  kind: "child_saga",
                  key: `child:${childId}`,
                  entries: childEntries,
                });
              }
              const decodedRes = decodeSchema(
                childDef.result,
                childSnap.result,
                `${childDef.name}.result`,
              );
              const atMs = clock.now();
              if (atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = atMs;
              }
              runtime.bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "completed",
                result: childSnap.result,
                childSagaRefs,
                atMs,
              });
              if (runtime.getActiveWaits() > 1) {
                await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
              }
              return { ok: true as const, result: decodedRes };
            }
            if (childSnap.status === "failed") {
              const decodedErr = decodeChildFailedError(childSnap.error);
              const atMs = clock.now();
              if (atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = atMs;
              }
              runtime.bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "failed",
                error: childSnap.error,
                atMs,
              });
              if (runtime.getActiveWaits() > 1) {
                await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
              }
              return {
                ok: false as const,
                status: "failed" as const,
                error: decodedErr,
              };
            }
            if (childSnap.status === "terminated") {
              const atMs = clock.now();
              if (atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = atMs;
              }
              const isTimeout =
                childSnap.terminationReason === "deadline_exceeded";
              runtime.bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: isTimeout ? "timeout" : "terminated",
                atMs,
              });
              if (runtime.getActiveWaits() > 1) {
                await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
              }
              return { ok: false as const, status: "timeout" as const };
            }

            const combinedChildAbort = scopeAbortSignal
              ? AbortSignal.any([abortSignal, scopeAbortSignal])
              : abortSignal;
            const combinedChildSigterm = sigtermSignal
              ? AbortSignal.any([sigtermSignal, childSigtermAbort.signal])
              : childSigtermAbort.signal;

            const childAdapter: ExecutionInstanceAdapter = {
              instanceKind: "child",
              instanceId: childSnap.id,
              rootDefinitionName: adapter.rootDefinitionName,
              rootWorkflowId: adapter.rootWorkflowId,
              rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
              definitionName: childDef.name,
              idempotencyKey: null,
              sigtermRequested:
                cancelledByScope ||
                childSigtermAbort.signal.aborted ||
                Boolean(sigtermSignal?.aborted),
              seed: childSnap.seed,
              args: childSnap.args,
              attributes: childSnap.attributes,
              events: childSnap.events,
              patches: childSnap.patches,
              startedAt: childSnap.startedAt,
              scheduledAt: childSnap.scheduledAt,
              deadlineAt: childSnap.deadlineAt,
              history: childSnap.history,
              lastSeq: childSnap.lastSeq,
              commitBatch: (p) =>
                backend.commitChildWorkflowBatch({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId: childSnap.id,
                  newLastSeq: p.newLastSeq,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  newEvents: p.newEvents,
                  outboundCommands: p.outboundCommands,
                }),
              tryPopChannel: (p) =>
                backend.tryPopChannelAndCommitBatch({
                  target: {
                    kind: "child",
                    rootDefinitionName: adapter.rootDefinitionName,
                    rootWorkflowId: adapter.rootWorkflowId,
                    rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                    childId: childSnap.id,
                  },
                  channels: p.channels,
                  currentSeq: p.currentSeq,
                  leaseOwner: executorId,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  precedingEvents: p.precedingEvents,
                  outboundCommands: p.outboundCommands,
                  buildConsumedEvent: p.buildConsumedEvent,
                  buildEmptyEvent: p.buildEmptyEvent,
                  parkIfEmpty: p.parkIfEmpty,
                }),
              halt: (p) =>
                backend.haltChildWorkflow({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId: childSnap.id,
                  lastSeq: p.lastSeq,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  newEvents: p.newEvents,
                  outboundCommands: p.outboundCommands,
                  errorType: p.errorType,
                  errorMessage: p.errorMessage,
                  errorStacktrace: p.errorStacktrace,
                  errorDetails: p.errorDetails,
                }),
              finalize: (p) =>
                backend.finalizeChildWorkflow({
                  rootDefinitionName: adapter.rootDefinitionName,
                  rootWorkflowId: adapter.rootWorkflowId,
                  rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                  childId: childSnap.id,
                  status: p.status,
                  result: p.result,
                  resultDefined: p.resultDefined,
                  error: p.error,
                  terminationReason: p.terminationReason,
                  attributes: p.attributes,
                  events: p.events,
                  patches: p.patches,
                  newEvents: p.newEvents,
                  outboundCommands: p.outboundCommands,
                }),
            };

            const childOutcome = await executeNestedInstance({
              backend,
              clock,
              wfDef: childDef,
              definitionLookup,
              adapter: childAdapter,
              channelHub,
              executorId,
              defaultEvictAfterSeconds,
              logger: runtime.params.logger,
              abortSignal: combinedChildAbort,
              sigtermSignal: combinedChildSigterm,
              inScopeContext: runtime.activeScopeDepth > 0,
              registerCompSkipAbort,
            });

            if (cancelledByScope || childSigtermAbort.signal.aborted) {
              return { ok: false as const, status: "timeout" as const };
            }

            if (sigtermSignal?.aborted) {
              throw new WorkflowSigtermSignal();
            }

            if (childOutcome.kind === "yielded") {
              throw new WorkflowYieldSignal(childOutcome.reason, {
                alreadyReleasedLease: childOutcome.alreadyReleasedLease,
                wakeAt: childOutcome.wakeAt,
              });
            }

            if (childOutcome.kind === "halted") {
              throw new ChildWorkflowHaltedError(
                childSnap.id,
                childDef.name,
                childOutcome.errorType,
                childOutcome.errorMessage,
                childOutcome.blockedOnCompId,
              );
            }

            const atMs = clock.now();
            if (atMs > runtime.currentTimestampMs) {
              runtime.currentTimestampMs = atMs;
            }

            if (childOutcome.kind === "completed") {
              const childSagaRefs = serializeSagaEntries(
                childOutcome.eligibleCompensations,
              );
              if (childOutcome.eligibleCompensations.length > 0) {
                runtime.registerSagaEntry({
                  kind: "child_saga",
                  key: `child:${childId}`,
                  entries: childOutcome.eligibleCompensations,
                });
              }
              runtime.bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "completed",
                result: childOutcome.rawResult,
                childSagaRefs,
                atMs,
              });
              // When another wait runs concurrently, persist now so the result
              // is not lost while the sibling runs; otherwise piggyback onto
              // the next commit boundary (the child itself is already durably
              // finalized in storage).
              if (runtime.getActiveWaits() > 1) {
                await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
              }
              return { ok: true as const, result: childOutcome.decodedResult };
            }

            if (childOutcome.kind === "failed") {
              const storedErrVal = {
                type: "ExplicitError" as const,
                code: childOutcome.code,
                message: childOutcome.message,
                details: childOutcome.rawDetails,
              };
              const decodedErrVal = {
                type: "ExplicitError" as const,
                code: childOutcome.code,
                message: childOutcome.message,
                details: childOutcome.details,
              };
              runtime.bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "failed",
                error: storedErrVal,
                atMs,
              });
              if (runtime.getActiveWaits() > 1) {
                await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
              }
              return {
                ok: false as const,
                status: "failed" as const,
                error: decodedErrVal,
              };
            }

            runtime.bufferEvent("child_settled", childSlot, {
              opId: opKey,
              childId,
              outcome:
                childOutcome.reason === "deadline_exceeded"
                  ? "timeout"
                  : "terminated",
              atMs,
            });
            if (runtime.getActiveWaits() > 1) {
              await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
            }
            return { ok: false as const, status: "timeout" as const };
          });

        const buildChildChannelsSurface = () => {
          const channelsMap: Record<string, { send(data: unknown): void }> = {};
          if (childDef.channels) {
            for (const [chName, chSchema] of Object.entries(
              childDef.channels,
            )) {
              channelsMap[chName] = {
                send(data: unknown): void {
                  const encoded = isZodSchema(chSchema)
                    ? encodeSchema(
                        chSchema,
                        data,
                        `${childDef.name}.channels.${chName}`,
                      )
                    : data;
                  runtime.bufferOutboundCommand(scopePrefix, {
                    kind: "channel_send_child",
                    rootDefinitionName: adapter.rootDefinitionName,
                    rootWorkflowId: adapter.rootWorkflowId,
                    childId,
                    channel: chName,
                    payload: encoded,
                  });
                },
              };
            }
          }
          return channelsMap;
        };

        const control: InternalEntryControl = {
          opKey,
          entryKind: "child",
          start() {
            if (!execPromise) {
              execPromise = runChildBody().then(
                (val) => {
                  settled = true;
                  settledValue = val;
                  notifySettled();
                  return val;
                },
                (err) => {
                  settled = true;
                  hasSettledError = true;
                  settledError = err;
                  notifySettled();
                  throw err;
                },
              );
              execPromise.catch(() => undefined);
            }
            return execPromise;
          },
          isConsumed: () => consumed,
          markConsumed: () => {
            consumed = true;
          },
          isSettled: () => settled,
          getSettledValue: () => settledValue,
          getSettledError: () => ({
            hasError: hasSettledError,
            error: settledError,
          }),
          onSettled(cb) {
            if (settled) {
              cb();
              return () => undefined;
            }
            settledListeners.add(cb);
            return () => {
              settledListeners.delete(cb);
            };
          },
          async cancelByScopeExit() {
            if (cancelledByScope) return;
            cancelledByScope = true;
            childSigtermAbort.abort();
            // Await child's clean unwind & finalization before returning!
            if (execPromise) {
              await execPromise.catch(() => undefined);
            }
            if (!indexed.childSettledByOp.has(opKey)) {
              await backend.terminateChildWorkflow({
                rootDefinitionName: adapter.rootDefinitionName,
                rootWorkflowId: adapter.rootWorkflowId,
                rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
                childId,
                reason: "terminated_by_parent",
              });
              const atMs = clock.now();
              runtime.bufferEvent("child_settled", childSlot, {
                opId: opKey,
                childId,
                outcome: "terminated",
                reason: "terminated_by_parent",
                atMs,
              });
              await runtime.flushBatch({ wakeAt: null });
            }
          },
          makeScopeHandle() {
            return wrapEntry(control, {
              channels: buildChildChannelsSurface(),
            });
          },
        };

        return wrapEntry(control);
      };
    }
  }

  return childWorkflowsAccessors;
}

// =============================================================================
// `ctx.externalWorkflows` ACCESSORS
// =============================================================================

export function buildExternalWorkflowsAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): Record<string, unknown> {
  const { runtime, scopePrefix } = scopeEnv;
  const { wfDef, adapter } = runtime.params;

  const externalWorkflowsAccessors: Record<string, unknown> = {};
  if (wfDef.externalWorkflows) {
    for (const [extSlot, extDef] of Object.entries(wfDef.externalWorkflows)) {
      const makeExternalHandle = (idempotencyKey: string) => {
        const extChannels: Record<string, { send(data: unknown): void }> = {};
        if (extDef.channels) {
          for (const [chName, chSchema] of Object.entries(extDef.channels)) {
            extChannels[chName] = {
              send(data: unknown): void {
                const encoded = isZodSchema(chSchema)
                  ? encodeSchema(
                      chSchema,
                      data,
                      `${extDef.name}.channels.${chName}`,
                    )
                  : data;
                runtime.bufferOutboundCommand(scopePrefix, {
                  kind: "channel_send_external",
                  targetDefinitionName: extDef.name,
                  targetIdempotencyKey: idempotencyKey,
                  channel: chName,
                  payload: encoded,
                });
              },
            };
          }
        }
        return { idempotencyKey, channels: extChannels };
      };

      externalWorkflowsAccessors[extSlot] = {
        get(identity: unknown) {
          const decodedId = extDef.identity?.schema
            ? encodeAndDecodeSchema(
                extDef.identity.schema,
                identity,
                `${extDef.name}.identity`,
              ).decoded
            : identity;
          if (!extDef.identity?.deriveIdempotencyKey) {
            throw new Error(
              `External workflow "${extDef.name}" is missing identity.deriveIdempotencyKey`,
            );
          }
          return makeExternalHandle(
            extDef.identity.deriveIdempotencyKey(decodedId),
          );
        },
        start(args: unknown, startOpts: Record<string, unknown>) {
          const argsPair = encodeAndDecodeSchema(
            extDef.args,
            args,
            `${extDef.name}.args`,
          );
          const rawExtMeta = startOpts ? startOpts.metadata : undefined;
          const metaPair = encodeAndDecodeSchema(
            extDef.metadata,
            rawExtMeta,
            `${extDef.name}.metadata`,
          );
          const candidateIdentity = extDef.identity?.deriveIdentity
            ? extDef.identity.deriveIdentity({
                args: argsPair.decoded,
                metadata: metaPair.decoded,
              })
            : startOpts?.identity;
          const decodedId = extDef.identity?.schema
            ? encodeAndDecodeSchema(
                extDef.identity.schema,
                candidateIdentity,
                `${extDef.name}.identity`,
              ).decoded
            : candidateIdentity;
          if (!extDef.identity?.deriveIdempotencyKey) {
            throw new Error(
              `External workflow "${extDef.name}" is missing identity.deriveIdempotencyKey`,
            );
          }
          const idempotencyKey =
            extDef.identity.deriveIdempotencyKey(decodedId);

          const anchorMs = runtime.currentTimestampMs;
          const scheduledMs = resolveTimeBoundaryMs(
            startOpts?.delay as TimeBoundary | undefined,
            anchorMs,
          );
          const deadlineAnchor = scheduledMs ?? anchorMs;
          const deadlineMs = resolveTimeBoundaryMs(
            startOpts?.deadline as TimeBoundary | undefined,
            deadlineAnchor,
          );
          const seed =
            typeof startOpts?.seed === "string" ? startOpts.seed : null;

          runtime.bufferOutboundCommand(scopePrefix, {
            kind: "start_external",
            callerRootDefinitionName: adapter.rootDefinitionName,
            callerWorkflowId: adapter.instanceId,
            slot: extSlot,
            targetDefinitionName: extDef.name,
            idempotencyKey,
            args: argsPair.encoded,
            metadata: metaPair.encoded,
            scheduledAt: scheduledMs !== null ? new Date(scheduledMs) : null,
            deadlineAt: deadlineMs !== null ? new Date(deadlineMs) : null,
            seed,
          });

          return makeExternalHandle(idempotencyKey);
        },
      };
    }
  }

  return externalWorkflowsAccessors;
}
