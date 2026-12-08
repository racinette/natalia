import type {
  AttemptError,
  ErrorDefinitions,
  PatchDefinitions,
  RetryPolicyOptions,
  RngDefinitions,
  StepBoundary,
  StepCallOptions,
  StepTimeoutCallOptions,
  TopLevelWorkflowDefinition,
  WorkflowLogger,
} from "../types";
import { ExplicitError } from "../types/results";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { buildRngAccessors } from "./deterministic-rng";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./standard-schema";
import type {
  ClaimedWorkflowSnapshot,
  StorageBackend,
  WorkflowNewEventInput,
  WorkflowReplayEvent,
} from "./storage-backend";

/**
 * Internal control-flow signal thrown to unwind the in-memory JS frame when a
 * workflow passivates (`evictAfterSeconds`) or loses its lease / is aborted.
 */
class WorkflowYieldSignal extends Error {
  readonly reason: "passivated" | "fenced_or_aborted";

  constructor(reason: "passivated" | "fenced_or_aborted") {
    super(`Workflow yielded (${reason})`);
    this.name = "WorkflowYieldSignal";
    this.reason = reason;
  }
}

interface ParsedStepBoundary {
  readonly maxAttempts?: number;
  readonly wallDeadlineMs?: number;
}

function parseStepBoundary(
  boundary: StepBoundary | undefined,
  anchorMs: number,
): ParsedStepBoundary {
  if (boundary === undefined) {
    return {};
  }
  if (typeof boundary === "number") {
    return { wallDeadlineMs: anchorMs + Math.max(0, boundary) * 1000 };
  }
  if (boundary instanceof Date) {
    return { wallDeadlineMs: boundary.getTime() };
  }
  if ("deadline" in boundary) {
    return {
      wallDeadlineMs: boundary.deadline.getTime(),
      maxAttempts: boundary.maxAttempts,
    };
  }
  return {
    maxAttempts: boundary.maxAttempts,
    wallDeadlineMs:
      boundary.seconds !== undefined
        ? anchorMs + Math.max(0, boundary.seconds) * 1000
        : undefined,
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) {
    return Promise.reject(new WorkflowYieldSignal("fenced_or_aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new WorkflowYieldSignal("fenced_or_aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

interface RawRuntimeStepDef {
  readonly name: string;
  readonly args: StandardSchemaV1;
  readonly result: StandardSchemaV1;
  readonly retryPolicy?: RetryPolicyOptions;
  readonly execute: (ctx: {
    readonly args: unknown;
    readonly signal: AbortSignal;
  }) => Promise<unknown>;
}

interface RawRuntimeWorkflowDef {
  readonly name: string;
  readonly args: StandardSchemaV1;
  readonly metadata: StandardSchemaV1;
  readonly result: StandardSchemaV1;
  readonly errors?: ErrorDefinitions;
  readonly steps?: Readonly<Record<string, RawRuntimeStepDef>>;
  readonly patches?: PatchDefinitions;
  readonly rng?: RngDefinitions;
  readonly evictAfterSeconds?: number | null;
  readonly execute: (ctx: unknown) => Promise<unknown>;
}

export interface RunClaimedWorkflowOptions<TRaw> {
  readonly backend: StorageBackend<TRaw>;
  readonly definition: TopLevelWorkflowDefinition;
  readonly snapshot: ClaimedWorkflowSnapshot;
  readonly executorId: string;
  readonly leaseSeconds: number;
  readonly defaultEvictAfterSeconds?: number | null;
  readonly logger?: WorkflowLogger;
  readonly abortSignal: AbortSignal;
}

interface IndexedOpHistory {
  readonly maxOpId: number;
  readonly timerScheduledByOp: ReadonlyMap<number, { readonly targetMs: number }>;
  readonly timerFiredByOp: ReadonlyMap<number, { readonly atMs: number }>;
  readonly stepDispatchedByOp: ReadonlyMap<
    number,
    { readonly stepName: string; readonly hasTimeout: boolean }
  >;
  readonly stepAttemptCountByOp: ReadonlyMap<number, number>;
  readonly stepSettledByOp: ReadonlyMap<
    number,
    {
      readonly outcome: "completed" | "timeout";
      readonly result?: unknown;
      readonly reason?: string;
      readonly atMs: number;
    }
  >;
  readonly patchesFromEvents: ReadonlyMap<string, boolean>;
}

function indexHistory(
  history: readonly WorkflowReplayEvent[],
): IndexedOpHistory {
  let maxOpId = 0;
  const timerScheduledByOp = new Map<number, { readonly targetMs: number }>();
  const timerFiredByOp = new Map<number, { readonly atMs: number }>();
  const stepDispatchedByOp = new Map<
    number,
    { readonly stepName: string; readonly hasTimeout: boolean }
  >();
  const stepAttemptCountByOp = new Map<number, number>();
  const stepSettledByOp = new Map<
    number,
    {
      readonly outcome: "completed" | "timeout";
      readonly result?: unknown;
      readonly reason?: string;
      readonly atMs: number;
    }
  >();
  const patchesFromEvents = new Map<string, boolean>();

  for (const ev of history) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    if (typeof p.opId === "number" && p.opId > maxOpId) {
      maxOpId = p.opId;
    }

    switch (ev.kind) {
      case "patch_recorded": {
        if (ev.slot) {
          patchesFromEvents.set(ev.slot, Boolean(p.enabled));
        }
        break;
      }
      case "timer_scheduled": {
        if (typeof p.opId === "number" && typeof p.targetMs === "number") {
          timerScheduledByOp.set(p.opId, { targetMs: p.targetMs });
        }
        break;
      }
      case "timer_fired": {
        if (typeof p.opId === "number" && typeof p.atMs === "number") {
          timerFiredByOp.set(p.opId, { atMs: p.atMs });
        }
        break;
      }
      case "step_dispatched": {
        if (typeof p.opId === "number") {
          stepDispatchedByOp.set(p.opId, {
            stepName: String(p.stepName ?? ""),
            hasTimeout: Boolean(p.hasTimeout),
          });
        }
        break;
      }
      case "step_attempt_started": {
        if (
          typeof p.opId === "number" &&
          typeof p.attemptNumber === "number"
        ) {
          const prev = stepAttemptCountByOp.get(p.opId) ?? 0;
          if (p.attemptNumber > prev) {
            stepAttemptCountByOp.set(p.opId, p.attemptNumber);
          }
        }
        break;
      }
      case "step_settled": {
        if (typeof p.opId === "number") {
          stepSettledByOp.set(p.opId, {
            outcome: p.outcome === "timeout" ? "timeout" : "completed",
            result: p.result,
            reason: typeof p.reason === "string" ? p.reason : undefined,
            atMs: typeof p.atMs === "number" ? p.atMs : Date.now(),
          });
        }
        break;
      }
    }
  }

  return {
    maxOpId,
    timerScheduledByOp,
    timerFiredByOp,
    stepDispatchedByOp,
    stepAttemptCountByOp,
    stepSettledByOp,
    patchesFromEvents,
  };
}

/**
 * Execute or resume one claimed workflow instance through replay, step/timer
 * orchestration, passivation, halts, or terminal finalization.
 */
export async function runClaimedWorkflow<TRaw>(
  opts: RunClaimedWorkflowOptions<TRaw>,
): Promise<void> {
  const wfDef = opts.definition as unknown as RawRuntimeWorkflowDef;
  const { backend, snapshot, abortSignal } = opts;

  const effectiveEvictAfter =
    wfDef.evictAfterSeconds !== undefined
      ? wfDef.evictAfterSeconds
      : opts.defaultEvictAfterSeconds;

  const indexed = indexHistory(snapshot.history);
  let currentSeq = snapshot.lastSeq;
  let opCounter = 0;
  let currentTimestampMs = snapshot.startedAt.getTime();
  let isLive = snapshot.history.length === 0;

  const attributesState: Record<string, unknown> = { ...snapshot.attributes };
  const eventsState: Record<string, boolean> = { ...snapshot.events };
  const patchesState: Record<string, boolean> = { ...snapshot.patches };
  for (const [k, v] of indexed.patchesFromEvents.entries()) {
    patchesState[k] = v;
  }

  // In-memory patch decisions for this execution (includes replay-past-point `false` decisions).
  const patchDecisions = new Map<string, boolean>();
  for (const [k, v] of Object.entries(patchesState)) {
    patchDecisions.set(k, Boolean(v));
  }

  const bufferedEvents: WorkflowNewEventInput[] = [];

  const bufferEvent = (
    kind: string,
    slot: string | null,
    payload: unknown,
  ): WorkflowNewEventInput => {
    const ev: WorkflowNewEventInput = {
      seq: ++currentSeq,
      kind,
      slot,
      payload,
    };
    bufferedEvents.push(ev);
    return ev;
  };

  const flushBatch = async (options?: {
    releaseLease?: boolean;
    wakeAt?: Date | null;
  }): Promise<void> => {
    if (abortSignal.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    const toFlush = bufferedEvents.splice(0, bufferedEvents.length);
    const release = Boolean(options?.releaseLease);
    const ok = await backend.commitWorkflowBatch({
      definitionName: wfDef.name,
      workflowId: snapshot.id,
      expectedLeaseEpoch: snapshot.leaseEpoch,
      newLastSeq: currentSeq,
      leaseOwner: release ? null : opts.executorId,
      leaseSeconds: release ? null : opts.leaseSeconds,
      wakeAt: options?.wakeAt ?? null,
      attributes: attributesState,
      events: eventsState,
      patches: patchesState,
      newEvents: toFlush,
    });
    if (!ok) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
  };

  const checkWorkflowDeadlineOrAbort = async (): Promise<void> => {
    if (abortSignal.aborted) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
    if (
      snapshot.deadlineAt &&
      Date.now() >= snapshot.deadlineAt.getTime()
    ) {
      const toFlush = bufferedEvents.splice(0, bufferedEvents.length);
      await backend.finalizeWorkflow({
        definitionName: wfDef.name,
        workflowId: snapshot.id,
        idempotencyKey: snapshot.idempotencyKey,
        expectedLeaseEpoch: snapshot.leaseEpoch,
        status: "terminated",
        terminationReason: "deadline_exceeded",
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: toFlush,
      });
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }
  };

  const maybePassivateForWait = async (targetWakeMs: number): Promise<void> => {
    const remainingMs = targetWakeMs - Date.now();
    if (remainingMs <= 0) return;

    if (
      effectiveEvictAfter !== undefined &&
      effectiveEvictAfter !== null &&
      remainingMs > effectiveEvictAfter * 1000
    ) {
      await flushBatch({
        releaseLease: true,
        wakeAt: new Date(targetWakeMs),
      });
      throw new WorkflowYieldSignal("passivated");
    }

    // Wait in-process while periodically renewing the lease and checking workflow deadline.
    while (Date.now() < targetWakeMs) {
      await checkWorkflowDeadlineOrAbort();
      const now = Date.now();
      const deadlineRemaining = snapshot.deadlineAt
        ? Math.max(0, snapshot.deadlineAt.getTime() - now)
        : Number.POSITIVE_INFINITY;
      const heartbeatMs = Math.max(250, (opts.leaseSeconds * 1000) / 2);
      const chunkMs = Math.min(
        targetWakeMs - now,
        deadlineRemaining,
        heartbeatMs,
      );
      if (chunkMs <= 0) {
        await checkWorkflowDeadlineOrAbort();
        break;
      }
      await sleepAbortable(chunkMs, abortSignal);
      if (Date.now() < targetWakeMs) {
        await flushBatch({ wakeAt: null });
      }
    }
    await checkWorkflowDeadlineOrAbort();
  };

  // Decode workflow args upfront (if args schema itself fails on corrupted storage, halt).
  let decodedArgs: unknown;
  try {
    decodedArgs = await validateStandardSchema(
      wfDef.args,
      snapshot.args,
      `${wfDef.name}.args`,
    );
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    await backend.haltWorkflow({
      definitionName: wfDef.name,
      workflowId: snapshot.id,
      expectedLeaseEpoch: snapshot.leaseEpoch,
      lastSeq: currentSeq,
      attributes: attributesState,
      events: eventsState,
      patches: patchesState,
      newEvents: [],
      errorType: e.name,
      errorMessage: e.message,
      errorStacktrace: e.stack ?? null,
      errorDetails: undefined,
    });
    return;
  }

  // Build replay-aware logger
  const baseLogger = opts.logger ?? console;
  const replayLogger: WorkflowLogger = {
    debug(message, data) {
      if (isLive) baseLogger.debug(message, data);
    },
    info(message, data) {
      if (isLive) baseLogger.info(message, data);
    },
    warn(message, data) {
      if (isLive) baseLogger.warn(message, data);
    },
    error(message, data) {
      if (isLive) baseLogger.error(message, data);
    },
  };

  // Build non-enumerable `ctx.patches` getters
  const patchesAccessor: Record<string, boolean> = {};
  if (wfDef.patches) {
    for (const patchName of Object.keys(wfDef.patches)) {
      Object.defineProperty(patchesAccessor, patchName, {
        enumerable: false,
        configurable: false,
        get(): boolean {
          if (patchDecisions.has(patchName)) {
            return patchDecisions.get(patchName)!;
          }
          if (opCounter < indexed.maxOpId) {
            patchDecisions.set(patchName, false);
            return false;
          }
          isLive = true;
          const enabled = Boolean(wfDef.patches?.[patchName]);
          patchDecisions.set(patchName, enabled);
          patchesState[patchName] = enabled;
          bufferEvent("patch_recorded", patchName, { enabled });
          return enabled;
        },
      });
    }
  }

  // Build `ctx.errors` factories
  const errorFactories: Record<string, (...args: unknown[]) => ExplicitError> =
    {};
  const declaredErrorDefs = wfDef.errors ?? {};
  for (const [code, errDef] of Object.entries(declaredErrorDefs)) {
    if (errDef === true) {
      errorFactories[code] = (message: unknown) =>
        new ExplicitError(code, String(message ?? ""), undefined);
    } else if (isStandardSchema(errDef)) {
      errorFactories[code] = (message: unknown, details: unknown) => {
        const validated = validateStandardSchemaSync(
          errDef,
          details,
          `${wfDef.name}.errors.${code}`,
        );
        return new ExplicitError(code, String(message ?? ""), validated);
      };
    }
  }

  // Build `ctx.sleep` & `ctx.sleepUntil`
  const executeDurableTimer = async (
    targetMsComputed: () => number,
  ): Promise<void> => {
    const opId = ++opCounter;
    const alreadyFired = indexed.timerFiredByOp.get(opId);
    if (alreadyFired) {
      if (alreadyFired.atMs > currentTimestampMs) {
        currentTimestampMs = alreadyFired.atMs;
      }
      if (opId >= indexed.maxOpId) {
        isLive = true;
      }
      return;
    }

    isLive = true;
    await checkWorkflowDeadlineOrAbort();

    let targetMs: number;
    const scheduled = indexed.timerScheduledByOp.get(opId);
    if (scheduled) {
      targetMs = scheduled.targetMs;
    } else {
      targetMs = targetMsComputed();
      bufferEvent("timer_scheduled", null, { opId, targetMs });
      await flushBatch({ wakeAt: null });
    }

    await maybePassivateForWait(targetMs);

    const firedAtMs = Math.max(Date.now(), targetMs);
    if (firedAtMs > currentTimestampMs) {
      currentTimestampMs = firedAtMs;
    }
    bufferEvent("timer_fired", null, { opId, atMs: firedAtMs });
    await flushBatch({ wakeAt: null });
  };

  // Build `ctx.steps` accessors
  const stepsAccessors: Record<
    string,
    (args: unknown, callOpts?: StepCallOptions | StepTimeoutCallOptions) => unknown
  > = {};

  if (wfDef.steps) {
    for (const [slot, stepDef] of Object.entries(wfDef.steps)) {
      stepsAccessors[slot] = (
        rawStepArgs: unknown,
        callOpts?: StepCallOptions | StepTimeoutCallOptions,
      ) => {
        const opId = ++opCounter;
        const hasTimeout = Boolean(
          callOpts && "timeout" in callOpts && callOpts.timeout !== undefined,
        );

        let executionPromise: Promise<unknown> | null = null;
        const runStepEntry = async (): Promise<unknown> => {
          const settled = indexed.stepSettledByOp.get(opId);
          if (settled) {
            if (settled.atMs > currentTimestampMs) {
              currentTimestampMs = settled.atMs;
            }
            if (opId >= indexed.maxOpId) {
              isLive = true;
            }
            if (settled.outcome === "timeout") {
              return { ok: false as const, status: "timeout" as const };
            }
            const decodedRes = await validateStandardSchema(
              stepDef.result,
              settled.result,
              `${stepDef.name}.result`,
            );
            return hasTimeout
              ? { ok: true as const, result: decodedRes }
              : decodedRes;
          }

          isLive = true;
          await checkWorkflowDeadlineOrAbort();

          const decodedStepArgs = await validateStandardSchema(
            stepDef.args,
            rawStepArgs,
            `${stepDef.name}.args`,
          );

          const dispatchAnchorMs = Date.now();
          if (!indexed.stepDispatchedByOp.has(opId)) {
            bufferEvent("step_dispatched", slot, {
              opId,
              stepName: stepDef.name,
              args: rawStepArgs,
              hasTimeout,
              dispatchedAtMs: dispatchAnchorMs,
            });
            await flushBatch({ wakeAt: null });
          }

          const retryPolicy: Required<
            Pick<
              RetryPolicyOptions,
              "intervalSeconds" | "backoffRate" | "maxIntervalSeconds"
            >
          > & { timeoutSeconds?: number } = {
            intervalSeconds:
              callOpts?.retry?.intervalSeconds ??
              stepDef.retryPolicy?.intervalSeconds ??
              1,
            backoffRate:
              callOpts?.retry?.backoffRate ??
              stepDef.retryPolicy?.backoffRate ??
              2,
            maxIntervalSeconds:
              callOpts?.retry?.maxIntervalSeconds ??
              stepDef.retryPolicy?.maxIntervalSeconds ??
              300,
            timeoutSeconds:
              callOpts?.retry?.timeoutSeconds ??
              stepDef.retryPolicy?.timeoutSeconds,
          };

          const boundary = parseStepBoundary(
            hasTimeout
              ? (callOpts as StepTimeoutCallOptions).timeout
              : undefined,
            dispatchAnchorMs,
          );

          let attemptNumber = indexed.stepAttemptCountByOp.get(opId) ?? 0;

          for (;;) {
            await checkWorkflowDeadlineOrAbort();

            if (
              boundary.wallDeadlineMs !== undefined &&
              Date.now() >= boundary.wallDeadlineMs
            ) {
              const atMs = Date.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              bufferEvent("step_settled", slot, {
                opId,
                stepName: stepDef.name,
                outcome: "timeout",
                reason: "timeout",
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return { ok: false as const, status: "timeout" as const };
            }

            if (
              boundary.maxAttempts !== undefined &&
              attemptNumber >= boundary.maxAttempts
            ) {
              const atMs = Date.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;
              bufferEvent("step_settled", slot, {
                opId,
                stepName: stepDef.name,
                outcome: "timeout",
                reason: "attempts_exhausted",
                atMs,
              });
              await flushBatch({ wakeAt: null });
              return { ok: false as const, status: "timeout" as const };
            }

            attemptNumber += 1;
            const attemptStartedAtMs = Date.now();

            // Write-ahead attempt start BEFORE invoking `stepDef.execute`!
            bufferEvent("step_attempt_started", slot, {
              opId,
              stepName: stepDef.name,
              attemptNumber,
              startedAtMs: attemptStartedAtMs,
            });
            await flushBatch({ wakeAt: null });

            const attemptAbort = new AbortController();
            const timers: NodeJS.Timeout[] = [];
            let abortedByWallDeadline = false;
            let abortedByAttemptTimeout = false;

            const onParentAbort = () => attemptAbort.abort();
            abortSignal.addEventListener("abort", onParentAbort, {
              once: true,
            });

            if (boundary.wallDeadlineMs !== undefined) {
              const rem = Math.max(0, boundary.wallDeadlineMs - Date.now());
              timers.push(
                setTimeout(() => {
                  abortedByWallDeadline = true;
                  attemptAbort.abort();
                }, rem),
              );
            }

            if (
              retryPolicy.timeoutSeconds !== undefined &&
              retryPolicy.timeoutSeconds > 0
            ) {
              timers.push(
                setTimeout(() => {
                  abortedByAttemptTimeout = true;
                  attemptAbort.abort();
                }, retryPolicy.timeoutSeconds * 1000),
              );
            }

            if (snapshot.deadlineAt) {
              const wfRem = Math.max(
                0,
                snapshot.deadlineAt.getTime() - Date.now(),
              );
              timers.push(
                setTimeout(() => {
                  attemptAbort.abort();
                }, wfRem),
              );
            }

            try {
              const stepExecPromise = stepDef.execute({
                args: decodedStepArgs,
                signal: attemptAbort.signal,
              });

              // Race `stepDef.execute` against abort timers so non-cooperative
              // handlers that ignore `ctx.signal` also respect `timeoutSeconds` / `deadline`!
              const rawResult = await new Promise<unknown>(
                (resolve, reject) => {
                  const onStepAbort = () => {
                    if (abortSignal.aborted) {
                      reject(new WorkflowYieldSignal("fenced_or_aborted"));
                    } else if (abortedByWallDeadline) {
                      reject(new Error("Step wall-clock timeout exceeded"));
                    } else if (abortedByAttemptTimeout) {
                      reject(new Error("Step per-attempt timeout exceeded"));
                    } else {
                      reject(new Error("Workflow deadline exceeded"));
                    }
                  };
                  if (attemptAbort.signal.aborted) {
                    onStepAbort();
                    return;
                  }
                  attemptAbort.signal.addEventListener("abort", onStepAbort, {
                    once: true,
                  });
                  stepExecPromise.then(
                    (val) => {
                      attemptAbort.signal.removeEventListener(
                        "abort",
                        onStepAbort,
                      );
                      resolve(val);
                    },
                    (err) => {
                      attemptAbort.signal.removeEventListener(
                        "abort",
                        onStepAbort,
                      );
                      reject(err);
                    },
                  );
                },
              );

              await checkWorkflowDeadlineOrAbort();

              if (
                abortedByWallDeadline ||
                (boundary.wallDeadlineMs !== undefined &&
                  Date.now() >= boundary.wallDeadlineMs)
              ) {
                const atMs = Date.now();
                if (atMs > currentTimestampMs) currentTimestampMs = atMs;
                bufferEvent("step_settled", slot, {
                  opId,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "timeout",
                  atMs,
                });
                await flushBatch({ wakeAt: null });
                return { ok: false as const, status: "timeout" as const };
              }

              const decodedResult = await validateStandardSchema(
                stepDef.result,
                rawResult,
                `${stepDef.name}.result`,
              );
              const atMs = Date.now();
              if (atMs > currentTimestampMs) currentTimestampMs = atMs;

              bufferEvent("step_settled", slot, {
                opId,
                stepName: stepDef.name,
                outcome: "completed",
                result: rawResult,
                atMs,
              });
              await flushBatch({ wakeAt: null });

              return hasTimeout
                ? { ok: true as const, result: decodedResult }
                : decodedResult;
            } catch (stepErr) {
              if (stepErr instanceof WorkflowYieldSignal) {
                throw stepErr;
              }
              await checkWorkflowDeadlineOrAbort();

              const failedAtMs = Date.now();
              const asAttemptErr = stepErr as Partial<AttemptError> & {
                readonly name?: string;
                readonly message?: string;
              };
              const errType =
                asAttemptErr.name === "AttemptError"
                  ? (asAttemptErr.type ?? "AttemptError")
                  : (asAttemptErr.name ?? "Error");
              const errMsg =
                typeof asAttemptErr.message === "string"
                  ? asAttemptErr.message
                  : String(stepErr);
              const errDetails =
                asAttemptErr.name === "AttemptError"
                  ? asAttemptErr.details
                  : undefined;

              bufferEvent("step_attempt_failed", slot, {
                opId,
                stepName: stepDef.name,
                attemptNumber,
                startedAtMs: attemptStartedAtMs,
                failedAtMs,
                type: errType,
                message: errMsg,
                details: errDetails,
              });
              await flushBatch({ wakeAt: null });

              if (abortedByWallDeadline) {
                if (failedAtMs > currentTimestampMs) {
                  currentTimestampMs = failedAtMs;
                }
                bufferEvent("step_settled", slot, {
                  opId,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "timeout",
                  atMs: failedAtMs,
                });
                await flushBatch({ wakeAt: null });
                return { ok: false as const, status: "timeout" as const };
              }

              if (
                boundary.maxAttempts !== undefined &&
                attemptNumber >= boundary.maxAttempts
              ) {
                if (failedAtMs > currentTimestampMs) {
                  currentTimestampMs = failedAtMs;
                }
                bufferEvent("step_settled", slot, {
                  opId,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "attempts_exhausted",
                  atMs: failedAtMs,
                });
                await flushBatch({ wakeAt: null });
                return { ok: false as const, status: "timeout" as const };
              }

              const rawBackoffSecs = Math.min(
                retryPolicy.maxIntervalSeconds,
                retryPolicy.intervalSeconds *
                  Math.pow(retryPolicy.backoffRate, attemptNumber - 1),
              );
              const nextRetryMs = Date.now() + Math.max(0, rawBackoffSecs) * 1000;

              if (
                boundary.wallDeadlineMs !== undefined &&
                nextRetryMs >= boundary.wallDeadlineMs
              ) {
                await maybePassivateForWait(boundary.wallDeadlineMs);
                const timeoutAtMs = Date.now();
                if (timeoutAtMs > currentTimestampMs) {
                  currentTimestampMs = timeoutAtMs;
                }
                bufferEvent("step_settled", slot, {
                  opId,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "timeout",
                  atMs: timeoutAtMs,
                });
                await flushBatch({ wakeAt: null });
                return { ok: false as const, status: "timeout" as const };
              }

              await maybePassivateForWait(nextRetryMs);
            } finally {
              for (const t of timers) {
                clearTimeout(t);
              }
              abortSignal.removeEventListener("abort", onParentAbort);
            }
          }
        };

        // Start dispatch lazily on first `.then` (or `join`) so sync call order assigns deterministic `opId`s.
        return {
          then(
            onfulfilled?: ((val: unknown) => unknown) | null,
            onrejected?: ((reason: unknown) => unknown) | null,
          ) {
            if (!executionPromise) {
              executionPromise = runStepEntry();
            }
            return executionPromise.then(onfulfilled, onrejected);
          },
        };
      };
    }
  }

  const rngAccessors = buildRngAccessors(
    wfDef.rng,
    snapshot.seed ?? snapshot.id,
  );

  // Assemble WorkflowExecuteContext
  const ctx = {
    workflowId: snapshot.id,
    args: decodedArgs,
    logger: replayLogger,
    rng: rngAccessors,
    patches: patchesAccessor,
    errors: errorFactories,
    steps: stepsAccessors,
    channels: {},
    streams: {},
    events: {},
    attributes: {},
    requests: {},
    queues: {},
    topics: {},
    schedules: {},
    childWorkflows: {},
    externalWorkflows: {},
    get timestamp(): number {
      return currentTimestampMs;
    },
    get date(): Date {
      return new Date(currentTimestampMs);
    },
    sleep(seconds: number) {
      return executeDurableTimer(
        () => currentTimestampMs + Math.max(0, seconds) * 1000,
      );
    },
    sleepUntil(target: Date | number) {
      return executeDurableTimer(() =>
        target instanceof Date ? target.getTime() : target,
      );
    },
    join(handle: PromiseLike<unknown>) {
      return Promise.resolve(handle);
    },
  };

  try {
    await checkWorkflowDeadlineOrAbort();
    const rawWorkflowReturn = await wfDef.execute(ctx);
    await checkWorkflowDeadlineOrAbort();

    const decodedWorkflowResult = await validateStandardSchema(
      wfDef.result,
      rawWorkflowReturn,
      `${wfDef.name}.result`,
    );

    const toFlush = bufferedEvents.splice(0, bufferedEvents.length);
    await backend.finalizeWorkflow({
      definitionName: wfDef.name,
      workflowId: snapshot.id,
      idempotencyKey: snapshot.idempotencyKey,
      expectedLeaseEpoch: snapshot.leaseEpoch,
      status: "completed",
      result: rawWorkflowReturn === undefined ? decodedWorkflowResult : rawWorkflowReturn,
      resultDefined: true,
      attributes: attributesState,
      events: eventsState,
      patches: patchesState,
      newEvents: toFlush,
    });
  } catch (err) {
    let caughtErr: unknown = err;
    if (caughtErr instanceof WorkflowYieldSignal) {
      return;
    }
    if (abortSignal.aborted) {
      return;
    }

    // Check if `caughtErr` is a currently declared `ExplicitError` in `wfDef.errors`:
    if (
      caughtErr instanceof ExplicitError &&
      Object.prototype.hasOwnProperty.call(declaredErrorDefs, caughtErr.code)
    ) {
      const errDef = declaredErrorDefs[caughtErr.code];
      try {
        const validatedDetails =
          errDef === true
            ? undefined
            : isStandardSchema(errDef)
              ? await validateStandardSchema(
                  errDef,
                  caughtErr.details,
                  `${wfDef.name}.errors.${caughtErr.code}`,
                )
              : caughtErr.details;

        const toFlush = bufferedEvents.splice(0, bufferedEvents.length);
        await backend.finalizeWorkflow({
          definitionName: wfDef.name,
          workflowId: snapshot.id,
          idempotencyKey: snapshot.idempotencyKey,
          expectedLeaseEpoch: snapshot.leaseEpoch,
          status: "failed",
          error: {
            type: caughtErr.code,
            code: caughtErr.code,
            message: caughtErr.message,
            details: validatedDetails,
          },
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: toFlush,
        });
        return;
      } catch (validationFault) {
        // Fall through to execution halt if details validation failed!
        caughtErr = validationFault;
      }
    }

    // Any other throw -> Execution Halt (`status = 'halted'`)!
    const fault =
      caughtErr instanceof Error ? caughtErr : new Error(String(caughtErr));
    const toFlush = bufferedEvents.splice(0, bufferedEvents.length);
    await backend.haltWorkflow({
      definitionName: wfDef.name,
      workflowId: snapshot.id,
      expectedLeaseEpoch: snapshot.leaseEpoch,
      lastSeq: currentSeq,
      attributes: attributesState,
      events: eventsState,
      patches: patchesState,
      newEvents: toFlush,
      errorType: fault.name,
      errorMessage: fault.message,
      errorStacktrace: fault.stack ?? null,
      errorDetails:
        caughtErr instanceof ExplicitError
          ? { undeclaredCode: caughtErr.code, details: caughtErr.details }
          : undefined,
    });
  }
}
