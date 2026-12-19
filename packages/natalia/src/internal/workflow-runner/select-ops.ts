import type { JoinOptions, TimeBoundary, ZodSchema } from "../../types";
import { MS_PER_SECOND, type ClockTimerHandle } from "../clock";
import { decodeSchema, isZodSchema } from "../zod-schema";
import type { ScopeContextEnv } from "./runtime-state";
import {
  FAR_FUTURE_WAKE_AT,
  getChannelHandleDesc,
  getChannelReceiveCallDesc,
  getEntryControl,
  resolveTimeBoundaryMs,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  type InternalEntryControl,
} from "./signals";

// =============================================================================
// `ctx.join` & `ctx.select` DETERMINISTIC MULTIPLEXING
// =============================================================================

export function createJoinFn<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
): (handle: unknown, joinOpts?: JoinOptions) => Promise<unknown> {
  const { runtime, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const { indexed, abortSignal } = runtime;
  const { clock, sigtermSignal } = runtime.params;

  return async (handle: unknown, joinOpts?: JoinOptions): Promise<unknown> => {
    await runtime.flushBatch({ onlyIfDirty: true });

    const ctrl = getEntryControl(handle);
    if (!ctrl) {
      return Promise.resolve(handle as PromiseLike<unknown>);
    }

    if (!joinOpts || joinOpts.timeout === undefined) {
      ctrl.markConsumed();
      return ctrl.start();
    }

    const joinOpKey = scopeEnv.nextOpKey();
    const histResolved = indexed.joinResolvedByOp.get(joinOpKey);
    if (histResolved) {
      if (histResolved.atMs > runtime.currentTimestampMs) {
        runtime.currentTimestampMs = histResolved.atMs;
      }
      if (scopeEnv.getLocalOpCounter() >= maxLocalOp) runtime.isLive = true;
      if (histResolved.timedOut) {
        return { ok: false as const, status: "join_timeout" as const };
      }
      ctrl.markConsumed();
      return ctrl.start();
    }

    runtime.isLive = true;
    await runtime.checkDeadlineOrAbort(scopeAbortSignal);

    const entryPromise = ctrl.start();

    if (ctrl.isSettled()) {
      const atMs = clock.now();
      if (atMs > runtime.currentTimestampMs) runtime.currentTimestampMs = atMs;
      runtime.bufferEvent("join_resolved", null, {
        opId: joinOpKey,
        timedOut: false,
        atMs,
      });
      await runtime.flushBatch({ wakeAt: null });
      ctrl.markConsumed();
      return entryPromise;
    }

    const existingStart = indexed.joinWaitStartedByOp.get(joinOpKey);
    const deadlineMs =
      existingStart?.deadlineMs ??
      resolveTimeBoundaryMs(
        joinOpts.timeout,
        Math.max(runtime.currentTimestampMs, clock.now()),
      )!;
    if (!existingStart) {
      runtime.bufferEvent("join_wait_started", null, {
        opId: joinOpKey,
        deadlineMs,
      });
      await runtime.flushBatch({ wakeAt: null });
    }

    const wonByEntry = ctrl.isSettled()
      ? true
      : await new Promise<boolean>((resolve, reject) => {
          let done = false;
          let unsubSettled: (() => void) | null = null;
          let timer: ClockTimerHandle | null = null;
          const combined = scopeAbortSignal
            ? AbortSignal.any([abortSignal, scopeAbortSignal])
            : abortSignal;

          const finish = (entryWon: boolean, err?: unknown) => {
            if (done) return;
            done = true;
            timer?.cancel();
            combined.removeEventListener("abort", onAbort);
            sigtermSignal?.removeEventListener("abort", onSigterm);
            unsubSettled?.();
            if (err !== undefined) reject(err);
            else resolve(entryWon);
          };

          const onAbort = () =>
            finish(false, new WorkflowYieldSignal("fenced_or_aborted"));
          const onSigterm = () => finish(false, new WorkflowSigtermSignal());
          const remMs = Math.max(0, deadlineMs - clock.now());
          timer = clock.setTimeout(() => finish(false), remMs);
          combined.addEventListener("abort", onAbort, { once: true });
          sigtermSignal?.addEventListener("abort", onSigterm, { once: true });
          unsubSettled = ctrl.onSettled(() => finish(true));
          if (done) {
            unsubSettled();
            return;
          }
          // An abort that came before the listeners were added fires no event.
          if (combined.aborted) onAbort();
          else if (sigtermSignal?.aborted) onSigterm();
        });

    if (wonByEntry) {
      const errInfo = ctrl.getSettledError();
      if (errInfo.hasError) throw errInfo.error;
      const atMs = clock.now();
      if (atMs > runtime.currentTimestampMs) runtime.currentTimestampMs = atMs;
      runtime.bufferEvent("join_resolved", null, {
        opId: joinOpKey,
        timedOut: false,
        atMs,
      });
      await runtime.flushBatch({ wakeAt: null });
      ctrl.markConsumed();
      return ctrl.getSettledValue();
    }

    const atMs = Math.max(clock.now(), deadlineMs);
    if (atMs > runtime.currentTimestampMs) runtime.currentTimestampMs = atMs;
    runtime.bufferEvent("join_resolved", null, {
      opId: joinOpKey,
      timedOut: true,
      atMs,
    });
    await runtime.flushBatch({ wakeAt: null });
    return { ok: false as const, status: "join_timeout" as const };
  };
}

export function createSelectFn<TRaw>(scopeEnv: ScopeContextEnv<TRaw>) {
  const { runtime, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const {
    indexed,
    abortSignal,
    effectiveEvictAfter,
    attributesState,
    eventsState,
    patchesState,
  } = runtime;
  const {
    clock,
    wfDef,
    adapter,
    channelHub,
    sigtermSignal,
  } = runtime.params;

  return (sources: Record<string, unknown>) => {
    interface SelectEntryItem {
      readonly key: string;
      readonly control: InternalEntryControl;
      readonly itemIndex?: number;
      readonly mapKey?: string | number;
      yielded: boolean;
    }

    interface SelectChannelBranch {
      readonly key: string;
      readonly channelName: string;
      readonly schema: ZodSchema;
      readonly oneShot: boolean;
      readonly hasDeadline: boolean;
      readonly deadline?: TimeBoundary;
      readonly defaultValue: unknown;
      deadlineMs: number | null;
      exhausted: boolean;
    }

    const remaining = new Set<string>();
    const entryItemsByKey = new Map<string, SelectEntryItem[]>();
    const allEntryItems: SelectEntryItem[] = [];
    const channelBranches: SelectChannelBranch[] = [];
    const channelBranchByKey = new Map<string, SelectChannelBranch>();

    for (const [key, val] of Object.entries(sources)) {
      const chHandle = getChannelHandleDesc(val);
      if (chHandle) {
        const br: SelectChannelBranch = {
          key,
          channelName: chHandle.channelName,
          schema: chHandle.schema,
          oneShot: false,
          hasDeadline: false,
          defaultValue: undefined,
          deadlineMs: null,
          exhausted: false,
        };
        channelBranches.push(br);
        channelBranchByKey.set(key, br);
        remaining.add(key);
        continue;
      }

      const chRecv = getChannelReceiveCallDesc(val);
      if (chRecv) {
        const br: SelectChannelBranch = {
          key,
          channelName: chRecv.channelName,
          schema: chRecv.schema,
          oneShot: true,
          hasDeadline: chRecv.hasDeadline,
          deadline: chRecv.deadline,
          defaultValue: chRecv.defaultValue,
          deadlineMs: null,
          exhausted: false,
        };
        channelBranches.push(br);
        channelBranchByKey.set(key, br);
        remaining.add(key);
        continue;
      }

      const directCtrl = getEntryControl(val);
      if (directCtrl) {
        const item: SelectEntryItem = {
          key,
          control: directCtrl,
          yielded: false,
        };
        entryItemsByKey.set(key, [item]);
        allEntryItems.push(item);
        remaining.add(key);
        continue;
      }

      if (Array.isArray(val)) {
        const items: SelectEntryItem[] = [];
        for (let i = 0; i < val.length; i++) {
          const ctrl = getEntryControl(val[i]);
          if (!ctrl) {
            throw new Error(
              `ctx.select() property "${key}" contains a non-entry array item`,
            );
          }
          const item: SelectEntryItem = {
            key,
            control: ctrl,
            itemIndex: i,
            yielded: false,
          };
          items.push(item);
          allEntryItems.push(item);
        }
        entryItemsByKey.set(key, items);
        if (items.length > 0) remaining.add(key);
        continue;
      }

      if (val instanceof Map) {
        const items: SelectEntryItem[] = [];
        for (const [mk, mv] of val.entries()) {
          const ctrl = getEntryControl(mv);
          if (!ctrl) {
            throw new Error(
              `ctx.select() property "${key}" contains a non-entry map item`,
            );
          }
          const item: SelectEntryItem = {
            key,
            control: ctrl,
            mapKey: mk as string | number,
            yielded: false,
          };
          items.push(item);
          allEntryItems.push(item);
        }
        entryItemsByKey.set(key, items);
        if (items.length > 0) remaining.add(key);
        continue;
      }

      throw new Error(
        `ctx.select() property "${key}" is not a valid channel or entry`,
      );
    }

    const selectStartOpKey = scopeEnv.nextOpKey();
    let initialized = false;

    const ensureInitialized = async (): Promise<void> => {
      if (initialized) return;
      initialized = true;
      for (const item of allEntryItems) item.control.start();

      const hasAnyOneShotDeadline = channelBranches.some(
        (b) => b.oneShot && b.hasDeadline && b.deadline !== undefined,
      );
      if (hasAnyOneShotDeadline) {
        const existing = indexed.selectStartedByOp.get(selectStartOpKey);
        if (existing) {
          for (const br of channelBranches) {
            if (br.oneShot && br.hasDeadline) {
              br.deadlineMs = existing.oneShotDeadlines[br.key] ?? null;
            }
          }
        } else {
          const anchor = Math.max(runtime.currentTimestampMs, clock.now());
          const deadlinesMap: Record<string, number | null> = {};
          for (const br of channelBranches) {
            if (br.oneShot && br.hasDeadline && br.deadline !== undefined) {
              br.deadlineMs = resolveTimeBoundaryMs(br.deadline, anchor);
              deadlinesMap[br.key] = br.deadlineMs;
            }
          }
          runtime.bufferEvent("select_started", null, {
            opId: selectStartOpKey,
            oneShotDeadlines: deadlinesMap,
          });
          await runtime.flushBatch({ wakeAt: null });
        }
      }
    };

    const markEntryItemYielded = (item: SelectEntryItem): void => {
      item.yielded = true;
      item.control.markConsumed();
      const siblings = entryItemsByKey.get(item.key) ?? [];
      if (siblings.every((s) => s.yielded)) remaining.delete(item.key);
    };

    const buildEntryEvent = (item: SelectEntryItem, result: unknown) => {
      const ev: Record<string, unknown> = { key: item.key, result };
      if (item.itemIndex !== undefined) ev.index = item.itemIndex;
      if (item.mapKey !== undefined) ev.mapKey = item.mapKey;
      return ev;
    };

    const iteratorImpl: AsyncIterableIterator<unknown> = {
      [Symbol.asyncIterator]() {
        return this;
      },
      async next(): Promise<IteratorResult<unknown>> {
        await ensureInitialized();
        await runtime.flushBatch({ onlyIfDirty: true });

        if (remaining.size === 0) {
          return { done: true, value: undefined };
        }

        const yieldOpKey = scopeEnv.nextOpKey();
        const histYield = indexed.selectYieldByOp.get(yieldOpKey);
        if (histYield) {
          if (histYield.atMs > runtime.currentTimestampMs) {
            runtime.currentTimestampMs = histYield.atMs;
          }
          if (scopeEnv.getLocalOpCounter() >= maxLocalOp) runtime.isLive = true;

          if (histYield.kind === "entry") {
            const candidates = entryItemsByKey.get(histYield.key) ?? [];
            const matched = candidates.find(
              (item) =>
                !item.yielded &&
                item.itemIndex === histYield.itemIndex &&
                item.mapKey === histYield.mapKey,
            );
            if (!matched) {
              throw new Error(
                `Replay mismatch in ctx.select(): entry "${histYield.key}" not found`,
              );
            }
            const res = await matched.control.start();
            markEntryItemYielded(matched);
            return { done: false, value: buildEntryEvent(matched, res) };
          }

          const br = channelBranchByKey.get(histYield.key);
          if (!br) {
            throw new Error(
              `Replay mismatch in ctx.select(): channel key "${histYield.key}" not found`,
            );
          }
          if (br.oneShot) {
            br.exhausted = true;
            remaining.delete(br.key);
          }
          if (!histYield.found) {
            return {
              done: false,
              value: { key: br.key, message: br.defaultValue },
            };
          }
          const rawMsg = histYield.payloadIsUndefined
            ? undefined
            : histYield.payload;
          const decoded = isZodSchema(br.schema)
            ? decodeSchema(
                br.schema,
                rawMsg,
                `${wfDef.name}.channels.${br.channelName}`,
              )
            : rawMsg;
          return { done: false, value: { key: br.key, message: decoded } };
        }

        runtime.isLive = true;
        const waitStartedAtMs = clock.monotonicNow();
        if (channelBranches.length > 0) {
          await channelHub.watch(adapter.instanceId);
        }

        for (;;) {
          await runtime.checkDeadlineOrAbort(scopeAbortSignal);
          const seenNotifications = channelHub.seq(adapter.instanceId);

          const readyEntry = allEntryItems.find(
            (item) => !item.yielded && item.control.isSettled(),
          );
          if (readyEntry) {
            const errInfo = readyEntry.control.getSettledError();
            if (errInfo.hasError) throw errInfo.error;
            const result = readyEntry.control.getSettledValue();
            const atMs = clock.now();
            if (atMs > runtime.currentTimestampMs) {
              runtime.currentTimestampMs = atMs;
            }
            runtime.bufferEvent("select_yielded", readyEntry.key, {
              opId: yieldOpKey,
              kind: "entry",
              key: readyEntry.key,
              itemIndex: readyEntry.itemIndex,
              mapKey: readyEntry.mapKey,
              atMs,
            });
            await runtime.flushBatch({ wakeAt: null });
            markEntryItemYielded(readyEntry);
            return {
              done: false,
              value: buildEntryEvent(readyEntry, result),
            };
          }

          const activeChannels = channelBranches.filter((b) => !b.exhausted);
          if (activeChannels.length > 0) {
            const watchedChannelNames = [
              ...new Set(activeChannels.map((b) => b.channelName)),
            ];

            const popRes = await runtime.withCommitLock(async () => {
              if (abortSignal.aborted || scopeAbortSignal?.aborted) {
                throw new WorkflowYieldSignal("fenced_or_aborted");
              }
              const { events, commands } = runtime.drainBufferedToSequenced();
              const res = await adapter.tryPopChannel({
                channels: watchedChannelNames,
                currentSeq: runtime.currentSeq,
                attributes: attributesState,
                events: eventsState,
                patches: patchesState,
                precedingEvents: events,
                outboundCommands: commands,
                buildConsumedEvent: (msg) => {
                  const matchedBr = activeChannels.find(
                    (b) => b.channelName === msg.channel,
                  )!;
                  return {
                    seq: msg.seq,
                    kind: "select_yielded",
                    slot: matchedBr.key,
                    payload: {
                      opId: yieldOpKey,
                      kind: "channel",
                      key: matchedBr.key,
                      channelName: msg.channel,
                      found: true,
                      payload: msg.payloadIsUndefined ? null : msg.payload,
                      payloadIsUndefined: msg.payloadIsUndefined,
                      atMs: msg.atMs,
                    },
                  };
                },
              });
              if (res.fenced) {
                throw new WorkflowYieldSignal("fenced_or_aborted");
              }
              runtime.currentSeq = res.newLastSeq;
              return res;
            });

            if (popRes.found) {
              const matchedBr = activeChannels.find(
                (b) => b.channelName === popRes.channel,
              )!;
              if (popRes.atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = popRes.atMs;
              }
              if (matchedBr.oneShot) {
                matchedBr.exhausted = true;
                remaining.delete(matchedBr.key);
              }
              const rawMsg = popRes.payloadIsUndefined
                ? undefined
                : popRes.payload;
              const decoded = isZodSchema(matchedBr.schema)
                ? decodeSchema(
                    matchedBr.schema,
                    rawMsg,
                    `${wfDef.name}.channels.${matchedBr.channelName}`,
                  )
                : rawMsg;
              return {
                done: false,
                value: { key: matchedBr.key, message: decoded },
              };
            }

            const nowMs = clock.now();
            const expiredOneShot = activeChannels.find(
              (b) => b.oneShot && b.deadlineMs !== null && nowMs >= b.deadlineMs,
            );
            if (expiredOneShot) {
              const atMs = Math.max(nowMs, expiredOneShot.deadlineMs!);
              if (atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = atMs;
              }
              runtime.bufferEvent("select_yielded", expiredOneShot.key, {
                opId: yieldOpKey,
                kind: "channel",
                key: expiredOneShot.key,
                channelName: expiredOneShot.channelName,
                found: false,
                timedOut: true,
                atMs,
              });
              await runtime.flushBatch({ wakeAt: null });
              expiredOneShot.exhausted = true;
              remaining.delete(expiredOneShot.key);
              return {
                done: false,
                value: {
                  key: expiredOneShot.key,
                  message: expiredOneShot.defaultValue,
                },
              };
            }
          }

          const activeEntries = allEntryItems.filter((item) => !item.yielded);
          if (
            activeEntries.length === 0 &&
            activeChannels.length > 0 &&
            effectiveEvictAfter !== undefined &&
            effectiveEvictAfter !== null &&
            clock.monotonicNow() - waitStartedAtMs >=
              effectiveEvictAfter * MS_PER_SECOND
          ) {
            const earliestDeadline = activeChannels.reduce<number>(
              (min, b) =>
                b.oneShot && b.deadlineMs !== null
                  ? Math.min(min, b.deadlineMs)
                  : min,
              Number.POSITIVE_INFINITY,
            );
            const parkWakeAt =
              earliestDeadline === Number.POSITIVE_INFINITY
                ? FAR_FUTURE_WAKE_AT
                : new Date(earliestDeadline);
            const watchedChannelNames = [
              ...new Set(activeChannels.map((b) => b.channelName)),
            ];

            const parkRes = await runtime.withCommitLock(async () => {
              if (abortSignal.aborted || scopeAbortSignal?.aborted) {
                throw new WorkflowYieldSignal("fenced_or_aborted");
              }
              const { events, commands } = runtime.drainBufferedToSequenced();
              const res = await adapter.tryPopChannel({
                channels: watchedChannelNames,
                currentSeq: runtime.currentSeq,
                attributes: attributesState,
                events: eventsState,
                patches: patchesState,
                precedingEvents: events,
                outboundCommands: commands,
                parkIfEmpty: { wakeAt: parkWakeAt },
                buildConsumedEvent: (msg) => {
                  const matchedBr = activeChannels.find(
                    (b) => b.channelName === msg.channel,
                  )!;
                  return {
                    seq: msg.seq,
                    kind: "select_yielded",
                    slot: matchedBr.key,
                    payload: {
                      opId: yieldOpKey,
                      kind: "channel",
                      key: matchedBr.key,
                      channelName: msg.channel,
                      found: true,
                      payload: msg.payloadIsUndefined ? null : msg.payload,
                      payloadIsUndefined: msg.payloadIsUndefined,
                      atMs: msg.atMs,
                    },
                  };
                },
              });
              if (res.fenced) {
                throw new WorkflowYieldSignal("fenced_or_aborted");
              }
              runtime.currentSeq = res.newLastSeq;
              return res;
            });

            if (parkRes.found) {
              const matchedBr = activeChannels.find(
                (b) => b.channelName === parkRes.channel,
              )!;
              if (parkRes.atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = parkRes.atMs;
              }
              if (matchedBr.oneShot) {
                matchedBr.exhausted = true;
                remaining.delete(matchedBr.key);
              }
              const rawMsg = parkRes.payloadIsUndefined
                ? undefined
                : parkRes.payload;
              const decoded = isZodSchema(matchedBr.schema)
                ? decodeSchema(
                    matchedBr.schema,
                    rawMsg,
                    `${wfDef.name}.channels.${matchedBr.channelName}`,
                  )
                : rawMsg;
              return {
                done: false,
                value: { key: matchedBr.key, message: decoded },
              };
            }

            if (parkRes.parked) {
              throw new WorkflowYieldSignal("passivated", {
                alreadyReleasedLease: true,
                wakeAt: parkWakeAt,
              });
            }
          }

          const earliestDeadline = activeChannels.reduce<number>(
            (min, b) =>
              b.oneShot && b.deadlineMs !== null
                ? Math.min(min, b.deadlineMs)
                : min,
            Number.POSITIVE_INFINITY,
          );
          const wfDeadlineMs =
            adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
          const evictWaitMs =
            activeEntries.length === 0 &&
            activeChannels.length > 0 &&
            effectiveEvictAfter !== undefined &&
            effectiveEvictAfter !== null
              ? Math.max(
                  0,
                  waitStartedAtMs +
                    effectiveEvictAfter * MS_PER_SECOND -
                    clock.monotonicNow(),
                )
              : Number.POSITIVE_INFINITY;
          const targetStopMs = Math.min(earliestDeadline, wfDeadlineMs);
          const deadlineWaitMs =
            targetStopMs === Number.POSITIVE_INFINITY
              ? Number.POSITIVE_INFINITY
              : Math.max(0, targetStopMs - clock.now());
          const waitMs = Math.min(deadlineWaitMs, evictWaitMs);

          await new Promise<void>((resolve, reject) => {
            let done = false;
            const unsubs: (() => void)[] = [];
            const combined = scopeAbortSignal
              ? AbortSignal.any([abortSignal, scopeAbortSignal])
              : abortSignal;

            const finish = (err?: unknown) => {
              if (done) return;
              done = true;
              timer?.cancel();
              combined.removeEventListener("abort", onAbort);
              sigtermSignal?.removeEventListener("abort", onSigterm);
              for (const u of unsubs) u();
              unsubs.length = 0;
              if (err !== undefined) reject(err);
              else resolve();
            };

            const onAbort = () =>
              finish(new WorkflowYieldSignal("fenced_or_aborted"));
            const onSigterm = () => finish(new WorkflowSigtermSignal());
            const timer: ClockTimerHandle | null =
              waitMs === Number.POSITIVE_INFINITY
                ? null
                : clock.setTimeout(() => finish(), waitMs);
            combined.addEventListener("abort", onAbort, { once: true });
            sigtermSignal?.addEventListener("abort", onSigterm, {
              once: true,
            });

            for (const item of activeEntries) {
              if (done) return;
              unsubs.push(item.control.onSettled(() => finish()));
            }
            if (done) return;

            if (activeChannels.length > 0) {
              unsubs.push(channelHub.listen(adapter.instanceId, () => finish()));
              // A message announced while this iteration looked for one.
              if (channelHub.seq(adapter.instanceId) !== seenNotifications) {
                finish();
                return;
              }
            }
            // An abort that came before the listeners were added fires no event.
            if (combined.aborted) onAbort();
            else if (sigtermSignal?.aborted) onSigterm();
          });
        }
      },
      async return(): Promise<IteratorResult<unknown>> {
        return { done: true, value: undefined };
      },
    };

    return {
      get remaining(): ReadonlySet<string> {
        return remaining;
      },
      [Symbol.asyncIterator]() {
        return iteratorImpl;
      },
    };
  };
}
