import type { TimeBoundary, WorkflowLogger } from "../../types";
import { ExplicitError } from "../../types/results";
import type { StandardSchemaV1 } from "../../types/standard-schema";
import { MS_PER_SECOND } from "../clock";
import { buildRngAccessors } from "../deterministic-rng";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "../standard-schema";
import type { InstanceRuntime, ScopeContextEnv } from "./runtime-state";
import {
  CHANNEL_HANDLE_SYMBOL,
  CHANNEL_RECEIVE_CALL_SYMBOL,
  FAR_FUTURE_WAKE_AT,
  isStandardSchema,
  resolveTimeBoundaryMs,
  TicksCancelledError,
  WorkflowYieldSignal,
  type ChannelHandleDescriptor,
  type ChannelReceiveCallDescriptor,
} from "./signals";

// =============================================================================
// INSTANCE-LEVEL I/O ACCESSORS (LOGGER, ERRORS, RNG, STREAMS, EVENTS, ATTRS)
// =============================================================================

export interface InstanceAccessors {
  readonly replayLogger: WorkflowLogger;
  readonly errorFactories: Record<string, (...args: unknown[]) => ExplicitError>;
  readonly declaredErrorDefs: Readonly<Record<string, unknown>>;
  readonly rngAccessors: Record<string, unknown>;
  readonly streamsAccessors: Record<string, { write(data: unknown): number }>;
  readonly eventsAccessors: Record<string, { set(): void }>;
  readonly attributesAccessors: Record<string, { set(value: unknown): void }>;
}

export function buildInstanceAccessors<TRaw>(
  runtime: InstanceRuntime<TRaw>,
): InstanceAccessors {
  const {
    params,
    indexed,
    attributesState,
    eventsState,
    streamWriteCounters,
    attrWriteCounters,
  } = runtime;
  const { wfDef, adapter } = params;

  const baseLogger = params.logger ?? console;
  const replayLogger: WorkflowLogger = {
    debug(message, data) {
      if (runtime.isLive) baseLogger.debug(message, data);
    },
    info(message, data) {
      if (runtime.isLive) baseLogger.info(message, data);
    },
    warn(message, data) {
      if (runtime.isLive) baseLogger.warn(message, data);
    },
    error(message, data) {
      if (runtime.isLive) baseLogger.error(message, data);
    },
  };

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

  const rngAccessors = buildRngAccessors(
    wfDef.rng,
    adapter.seed ?? adapter.instanceId,
  );

  const streamsAccessors: Record<string, { write(data: unknown): number }> = {};
  if (wfDef.streams) {
    for (const [stName, stSchema] of Object.entries(wfDef.streams)) {
      streamsAccessors[stName] = {
        write(data: unknown): number {
          const offset = streamWriteCounters.get(stName) ?? 0;
          streamWriteCounters.set(stName, offset + 1);
          const persistedCount = indexed.streamCountByName.get(stName) ?? 0;
          if (offset < persistedCount) return offset;
          if (isStandardSchema(stSchema)) {
            validateStandardSchemaSync(
              stSchema,
              data,
              `${wfDef.name}.streams.${stName}`,
            );
          }
          runtime.isLive = true;
          runtime.bufferEvent("stream_written", stName, {
            offset,
            data: data === undefined ? null : data,
            isUndefined: data === undefined,
          });
          return offset;
        },
      };
    }
  }

  const eventsAccessors: Record<string, { set(): void }> = {};
  if (wfDef.events) {
    for (const evName of Object.keys(wfDef.events)) {
      eventsAccessors[evName] = {
        set(): void {
          if (eventsState[evName] === true) return;
          runtime.isLive = true;
          eventsState[evName] = true;
          runtime.bufferEvent("event_set", evName, { set: true });
        },
      };
    }
  }

  const attributesAccessors: Record<string, { set(value: unknown): void }> = {};
  if (wfDef.attributes) {
    for (const [attrName, attrSchema] of Object.entries(wfDef.attributes)) {
      attributesAccessors[attrName] = {
        set(value: unknown): void {
          const nextVersion = (attrWriteCounters.get(attrName) ?? 0) + 1;
          attrWriteCounters.set(attrName, nextVersion);
          const persistedCount = indexed.attrCountByName.get(attrName) ?? 0;
          if (nextVersion <= persistedCount) return;
          if (isStandardSchema(attrSchema)) {
            validateStandardSchemaSync(
              attrSchema,
              value,
              `${wfDef.name}.attributes.${attrName}`,
            );
          }
          runtime.isLive = true;
          const entry = {
            version: nextVersion,
            value: value === undefined ? null : value,
            isUndefined: value === undefined,
          };
          attributesState[attrName] = entry;
          runtime.bufferEvent("attribute_set", attrName, entry);
        },
      };
    }
  }

  return {
    replayLogger,
    errorFactories,
    declaredErrorDefs,
    rngAccessors,
    streamsAccessors,
    eventsAccessors,
    attributesAccessors,
  };
}

// =============================================================================
// SCOPED PATCHES, DURABLE TIMERS & CHANNELS
// =============================================================================

export function buildPatchesAccessor<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): Record<string, boolean> {
  const { runtime, maxLocalOp } = scopeEnv;
  const { wfDef } = runtime.params;
  const { patchDecisions, patchesState } = runtime;

  // Non-enumerable `ctx.patches`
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
          if (scopeEnv.getLocalOpCounter() < maxLocalOp) {
            patchDecisions.set(patchName, false);
            return false;
          }
          runtime.isLive = true;
          const enabled = Boolean(wfDef.patches?.[patchName]);
          patchDecisions.set(patchName, enabled);
          patchesState[patchName] = enabled;
          runtime.bufferEvent("patch_recorded", patchName, { enabled });
          return enabled;
        },
      });
    }
  }
  return patchesAccessor;
}

export type DurableTimerExecutor = (
  targetMsComputed: () => number,
  cancelSignal?: AbortSignal,
) => Promise<void>;

export function createDurableTimerExecutor<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): DurableTimerExecutor {
  const { runtime, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const { indexed } = runtime;
  const { clock } = runtime.params;

  return (
    targetMsComputed: () => number,
    cancelSignal?: AbortSignal,
  ): Promise<void> =>
    runtime.trackWait(async () => {
      if (cancelSignal?.aborted) {
        throw new TicksCancelledError();
      }
      const opKey = scopeEnv.nextOpKey();
      const alreadyFired = indexed.timerFiredByOp.get(opKey);
      if (alreadyFired) {
        if (alreadyFired.atMs > runtime.currentTimestampMs) {
          runtime.currentTimestampMs = alreadyFired.atMs;
        }
        if (scopeEnv.getLocalOpCounter() >= maxLocalOp) runtime.isLive = true;
        return;
      }

      runtime.isLive = true;
      await runtime.checkDeadlineOrAbort(scopeAbortSignal);

      let targetMs: number;
      const scheduled = indexed.timerScheduledByOp.get(opKey);
      if (scheduled) {
        targetMs = scheduled.targetMs;
        await runtime.flushBatch({ onlyIfDirty: true });
      } else {
        targetMs = targetMsComputed();
        runtime.bufferEvent("timer_scheduled", null, { opId: opKey, targetMs });
        await runtime.flushBatch({ wakeAt: null });
      }

      const waitAbort =
        cancelSignal && scopeAbortSignal
          ? AbortSignal.any([scopeAbortSignal, cancelSignal])
          : (cancelSignal ?? scopeAbortSignal);
      try {
        await runtime.maybePassivateForWait(targetMs, waitAbort);
      } catch (waitErr) {
        if (cancelSignal?.aborted) {
          throw new TicksCancelledError();
        }
        throw waitErr;
      }
      if (cancelSignal?.aborted) {
        throw new TicksCancelledError();
      }

      const firedAtMs = Math.max(clock.now(), targetMs);
      if (firedAtMs > runtime.currentTimestampMs) {
        runtime.currentTimestampMs = firedAtMs;
      }
      runtime.bufferEvent("timer_fired", null, { opId: opKey, atMs: firedAtMs });
      await runtime.flushBatch({ wakeAt: null });
    });
}

export function buildChannelsAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): Record<string, unknown> {
  const { runtime, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const {
    indexed,
    abortSignal,
    effectiveEvictAfter,
    attributesState,
    eventsState,
    patchesState,
  } = runtime;
  const { clock, wfDef, adapter, channelHub } = runtime.params;

  // Standalone channel receive & receiveNowait
  const executeStandaloneChannelReceive = (
    desc: ChannelReceiveCallDescriptor,
  ): Promise<unknown> =>
    runtime.trackWait(async () => {
      const opKey = scopeEnv.nextOpKey();
      const alreadyRecv = indexed.channelRecvByOp.get(opKey);
      if (alreadyRecv) {
        if (alreadyRecv.atMs > runtime.currentTimestampMs) {
          runtime.currentTimestampMs = alreadyRecv.atMs;
        }
        if (scopeEnv.getLocalOpCounter() >= maxLocalOp) runtime.isLive = true;
        if (!alreadyRecv.found) return desc.defaultValue;
        const rawMsg = alreadyRecv.payloadIsUndefined
          ? undefined
          : alreadyRecv.payload;
        return isStandardSchema(desc.schema)
          ? validateStandardSchema(
              desc.schema,
              rawMsg,
              `${wfDef.name}.channels.${desc.channelName}`,
            )
          : rawMsg;
      }

      runtime.isLive = true;
      await runtime.checkDeadlineOrAbort(scopeAbortSignal);

      let deadlineMs: number | null = null;
      const existingWait = indexed.channelWaitStartedByOp.get(opKey);
      if (existingWait) {
        deadlineMs = existingWait.deadlineMs;
      } else if (desc.hasDeadline && desc.deadline !== undefined) {
        deadlineMs = resolveTimeBoundaryMs(
          desc.deadline,
          Math.max(runtime.currentTimestampMs, clock.now()),
        );
      }

      const waitStartedAtMs = clock.monotonicNow();
      let persistedWaitMarker = Boolean(existingWait);
      await channelHub.watch(adapter.instanceId);

      for (;;) {
        await runtime.checkDeadlineOrAbort(scopeAbortSignal);

        const seenNotifications = channelHub.seq(adapter.instanceId);
        const popResult = await runtime.withCommitLock(async () => {
          if (abortSignal.aborted || scopeAbortSignal?.aborted) {
            throw new WorkflowYieldSignal("fenced_or_aborted");
          }
          const { events, commands } = runtime.drainBufferedToSequenced();
          const res = await adapter.tryPopChannel({
            channels: [desc.channelName],
            currentSeq: runtime.currentSeq,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            precedingEvents: events,
            outboundCommands: commands,
            buildConsumedEvent: (msg) => ({
              seq: msg.seq,
              kind: "channel_received",
              slot: msg.channel,
              payload: {
                opId: opKey,
                channel: msg.channel,
                found: true,
                payload: msg.payloadIsUndefined ? null : msg.payload,
                payloadIsUndefined: msg.payloadIsUndefined,
                atMs: msg.atMs,
              },
            }),
          });
          if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
          runtime.currentSeq = res.newLastSeq;
          return res;
        });

        if (popResult.found) {
          if (popResult.atMs > runtime.currentTimestampMs) {
            runtime.currentTimestampMs = popResult.atMs;
          }
          const rawMsg = popResult.payloadIsUndefined
            ? undefined
            : popResult.payload;
          return isStandardSchema(desc.schema)
            ? validateStandardSchema(
                desc.schema,
                rawMsg,
                `${wfDef.name}.channels.${desc.channelName}`,
              )
            : rawMsg;
        }

        if (deadlineMs !== null && clock.now() >= deadlineMs) {
          const atMs = Math.max(clock.now(), deadlineMs);
          if (atMs > runtime.currentTimestampMs) {
            runtime.currentTimestampMs = atMs;
          }
          runtime.bufferEvent("channel_received", desc.channelName, {
            opId: opKey,
            channel: desc.channelName,
            found: false,
            timedOut: true,
            atMs,
          });
          await runtime.flushBatch({ wakeAt: null });
          return desc.defaultValue;
        }

        if (!persistedWaitMarker) {
          persistedWaitMarker = true;
          runtime.bufferEvent("channel_wait_started", desc.channelName, {
            opId: opKey,
            channel: desc.channelName,
            deadlineMs,
          });
          await runtime.flushBatch({ wakeAt: null });
        }

        if (
          effectiveEvictAfter !== undefined &&
          effectiveEvictAfter !== null &&
          clock.monotonicNow() - waitStartedAtMs >=
            effectiveEvictAfter * MS_PER_SECOND
        ) {
          const parkWakeAt =
            deadlineMs !== null ? new Date(deadlineMs) : FAR_FUTURE_WAKE_AT;
          const parkRes = await runtime.withCommitLock(async () => {
            if (abortSignal.aborted || scopeAbortSignal?.aborted) {
              throw new WorkflowYieldSignal("fenced_or_aborted");
            }
            const { events, commands } = runtime.drainBufferedToSequenced();
            const res = await adapter.tryPopChannel({
              channels: [desc.channelName],
              currentSeq: runtime.currentSeq,
              attributes: attributesState,
              events: eventsState,
              patches: patchesState,
              precedingEvents: events,
              outboundCommands: commands,
              parkIfEmpty: { wakeAt: parkWakeAt },
              buildConsumedEvent: (msg) => ({
                seq: msg.seq,
                kind: "channel_received",
                slot: msg.channel,
                payload: {
                  opId: opKey,
                  channel: msg.channel,
                  found: true,
                  payload: msg.payloadIsUndefined ? null : msg.payload,
                  payloadIsUndefined: msg.payloadIsUndefined,
                  atMs: msg.atMs,
                },
              }),
            });
            if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
            runtime.currentSeq = res.newLastSeq;
            return res;
          });

          if (parkRes.found) {
            if (parkRes.atMs > runtime.currentTimestampMs) {
              runtime.currentTimestampMs = parkRes.atMs;
            }
            const rawMsg = parkRes.payloadIsUndefined
              ? undefined
              : parkRes.payload;
            return isStandardSchema(desc.schema)
              ? validateStandardSchema(
                  desc.schema,
                  rawMsg,
                  `${wfDef.name}.channels.${desc.channelName}`,
                )
              : rawMsg;
          }

          if (parkRes.parked) {
            throw new WorkflowYieldSignal("passivated", {
              alreadyReleasedLease: true,
              wakeAt: parkWakeAt,
            });
          }
        }

        const remainingEvictMs =
          effectiveEvictAfter !== undefined && effectiveEvictAfter !== null
            ? Math.max(
                0,
                effectiveEvictAfter * MS_PER_SECOND -
                  (clock.monotonicNow() - waitStartedAtMs),
              )
            : Number.POSITIVE_INFINITY;
        const nextWaitCap = Number.isFinite(remainingEvictMs)
          ? Math.min(
              deadlineMs ?? Number.POSITIVE_INFINITY,
              clock.now() + remainingEvictMs,
            )
          : deadlineMs;
        await runtime.waitForChannelOrTimeout(
          nextWaitCap === Number.POSITIVE_INFINITY ? null : nextWaitCap,
          seenNotifications,
          scopeAbortSignal,
        );
      }
    });

  const executeChannelReceiveNowait = async (
    channelName: string,
    schema: StandardSchemaV1,
    defaultValue: unknown,
  ): Promise<unknown> => {
    const opKey = scopeEnv.nextOpKey();
    const alreadyRecv = indexed.channelRecvByOp.get(opKey);
    if (alreadyRecv) {
      if (alreadyRecv.atMs > runtime.currentTimestampMs) {
        runtime.currentTimestampMs = alreadyRecv.atMs;
      }
      if (scopeEnv.getLocalOpCounter() >= maxLocalOp) runtime.isLive = true;
      if (!alreadyRecv.found) return defaultValue;
      const rawMsg = alreadyRecv.payloadIsUndefined
        ? undefined
        : alreadyRecv.payload;
      return isStandardSchema(schema)
        ? validateStandardSchema(
            schema,
            rawMsg,
            `${wfDef.name}.channels.${channelName}`,
          )
        : rawMsg;
    }

    runtime.isLive = true;
    await runtime.checkDeadlineOrAbort(scopeAbortSignal);

    const popRes = await runtime.withCommitLock(async () => {
      if (abortSignal.aborted || scopeAbortSignal?.aborted) {
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
      const { events, commands } = runtime.drainBufferedToSequenced();
      const res = await adapter.tryPopChannel({
        channels: [channelName],
        currentSeq: runtime.currentSeq,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        precedingEvents: events,
        outboundCommands: commands,
        buildConsumedEvent: (msg) => ({
          seq: msg.seq,
          kind: "channel_received",
          slot: msg.channel,
          payload: {
            opId: opKey,
            channel: msg.channel,
            found: true,
            payload: msg.payloadIsUndefined ? null : msg.payload,
            payloadIsUndefined: msg.payloadIsUndefined,
            atMs: msg.atMs,
          },
        }),
        buildEmptyEvent: (atMs, nextSeq) => ({
          seq: nextSeq,
          kind: "channel_received",
          slot: channelName,
          payload: {
            opId: opKey,
            channel: channelName,
            found: false,
            atMs,
          },
        }),
      });
      if (res.fenced) throw new WorkflowYieldSignal("fenced_or_aborted");
      runtime.currentSeq = res.newLastSeq;
      return res;
    });

    if (popRes.atMs > runtime.currentTimestampMs) {
      runtime.currentTimestampMs = popRes.atMs;
    }
    if (!popRes.found) return defaultValue;
    const rawMsg = popRes.payloadIsUndefined ? undefined : popRes.payload;
    return isStandardSchema(schema)
      ? validateStandardSchema(
          schema,
          rawMsg,
          `${wfDef.name}.channels.${channelName}`,
        )
      : rawMsg;
  };

  // Build `ctx.channels`
  const channelsAccessors: Record<string, unknown> = {};
  if (wfDef.channels) {
    for (const [chName, chSchema] of Object.entries(wfDef.channels)) {
      const handleDesc: ChannelHandleDescriptor = {
        channelName: chName,
        schema: chSchema,
      };
      const receiveFn = (...args: unknown[]) => {
        const hasDeadline = args.length >= 1 && args[0] !== undefined;
        const desc: ChannelReceiveCallDescriptor = {
          channelName: chName,
          schema: chSchema,
          hasDeadline,
          deadline: hasDeadline ? (args[0] as TimeBoundary) : undefined,
          defaultValue: args[1],
        };
        let standalonePromise: Promise<unknown> | null = null;
        return {
          [CHANNEL_RECEIVE_CALL_SYMBOL]: desc,
          then(
            onfulfilled?: ((v: unknown) => unknown) | null,
            onrejected?: ((r: unknown) => unknown) | null,
          ) {
            if (!standalonePromise) {
              standalonePromise = executeStandaloneChannelReceive(desc);
            }
            return standalonePromise.then(onfulfilled, onrejected);
          },
        };
      };

      channelsAccessors[chName] = {
        [CHANNEL_HANDLE_SYMBOL]: handleDesc,
        receive: receiveFn,
        receiveNowait(defaultValue?: unknown) {
          return executeChannelReceiveNowait(chName, chSchema, defaultValue);
        },
        async *[Symbol.asyncIterator]() {
          for (;;) {
            yield await (receiveFn() as PromiseLike<unknown>);
          }
        },
      };
    }
  }

  return channelsAccessors;
}
