import { SYSTEM_CLOCK, type ClockTimerHandle, type RuntimeClock } from "natalia/driver";

/**
 * A single remote-clock probe: monotonic timestamps captured directly around
 * sending and receiving `SELECT clock_timestamp() AS now` over the wire,
 * paired with the returned database epoch timestamp.
 */
export interface ClockSample {
  readonly sentAtMonotonicMs: number;
  readonly receivedAtMonotonicMs: number;
  readonly remoteTimeMs: number;
}

/**
 * A `RuntimeClock` anchored to a remote database's wall clock via monotonic
 * offset estimation (Cristian's algorithm).
 *
 * `now()` and `date()` throw until at least one sample has been recorded (via
 * `await clock.ready()` or an automatic connect sample), preventing silent
 * fallback to an unsynchronized local wall clock.
 */
export interface SyncedClock extends RuntimeClock {
  /** Whether at least one remote clock sample has been recorded. */
  readonly synced: boolean;
  /** Incorporate a fresh clock sample (for example from connect or heartbeat). */
  recordSample(sample: ClockSample): void;
}

export interface SyncedClockOptions {
  /** Fetch a fresh clock sample from the remote database. */
  readonly fetchSample: () => Promise<ClockSample>;
  /** Monotonic millisecond clock (defaults to `() => performance.now()`). */
  readonly monotonicNow?: () => number;
  /**
   * Number of samples fetched during initial `ready()` calibration
   * (defaults to `2`, anchoring to the lowest-RTT sample).
   */
  readonly initialSamples?: number;
  /**
   * Maximum age (ms) after which even a high-RTT sample is accepted so
   * prolonged network degradation cannot freeze the offset indefinitely
   * (defaults to `120_000`).
   */
  readonly staleAfterMs?: number;
}

const MAX_RECENT_RTTS = 8;
const DEFAULT_INITIAL_SAMPLES = 2;
const MIDPOINT_DIVISOR = 2;
const LARGE_STEP_THRESHOLD_MS = 500;
const OUTLIER_MIN_RTT_MS = 50;
const OUTLIER_RTT_MULTIPLIER = 4;
const CLEAN_STEP_MIN_RTT_MS = 25;
const CLEAN_STEP_RTT_MULTIPLIER = 2;
const HIGH_CONFIDENCE_MIN_RTT_MS = 10;
const HIGH_CONFIDENCE_RTT_MULTIPLIER = 1.5;
const HIGH_CONFIDENCE_SMOOTHING_ALPHA = 0.5;
const LOW_CONFIDENCE_SMOOTHING_ALPHA = 0.25;
const DEFAULT_STALE_AFTER_MS = 120_000;

function parseSample(sample: ClockSample): {
  readonly rttMs: number;
  readonly offsetMs: number;
  readonly receivedAtMs: number;
} | null {
  const { sentAtMonotonicMs, receivedAtMonotonicMs, remoteTimeMs } = sample;
  if (
    !Number.isFinite(sentAtMonotonicMs) ||
    !Number.isFinite(receivedAtMonotonicMs) ||
    !Number.isFinite(remoteTimeMs)
  ) {
    return null;
  }
  const rttMs = Math.max(0, receivedAtMonotonicMs - sentAtMonotonicMs);
  const midpointMs = sentAtMonotonicMs + rttMs / MIDPOINT_DIVISOR;
  return {
    rttMs,
    offsetMs: remoteTimeMs - midpointMs,
    receivedAtMs: receivedAtMonotonicMs,
  };
}

/**
 * Create a `SyncedClock` backed by monotonic `performance.now() + offset`.
 *
 * - Rejects high-RTT outliers (e.g. transient GC pauses) once calibrated.
 * - Smooths small drift while snapping cleanly on large clock steps (such as
 *   a database NTP step or host VM suspend/resume) once confirmed by a low-RTT
 *   probe or two consecutive samples.
 * - Throws if `now()` or `date()` is read before `ready()` / initial sync.
 */
export function createSyncedClock(options: SyncedClockOptions): SyncedClock {
  const getMonotonicNow = options.monotonicNow ?? (() => performance.now());
  const initialSamples = Math.max(
    1,
    options.initialSamples ?? DEFAULT_INITIAL_SAMPLES,
  );
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;

  let isSynced = false;
  let offsetMs = 0;
  let lastAcceptedAtMs = Number.NEGATIVE_INFINITY;
  let consecutiveLargeDelta = 0;
  const recentRtts: number[] = [];
  let initPromise: Promise<void> | null = null;

  const pushRtt = (rttMs: number): void => {
    recentRtts.push(rttMs);
    if (recentRtts.length > MAX_RECENT_RTTS) {
      recentRtts.shift();
    }
  };

  const baselineRtt = (): number => {
    let min = Number.POSITIVE_INFINITY;
    for (const r of recentRtts) {
      if (r < min) min = r;
    }
    return min;
  };

  const anchorDirectly = (sample: ClockSample): void => {
    const parsed = parseSample(sample);
    if (!parsed) return;
    isSynced = true;
    offsetMs = parsed.offsetMs;
    lastAcceptedAtMs = parsed.receivedAtMs;
    consecutiveLargeDelta = 0;
    recentRtts.length = 0;
    recentRtts.push(parsed.rttMs);
  };

  const recordSample = (sample: ClockSample): void => {
    const parsed = parseSample(sample);
    if (!parsed) return;

    if (!isSynced) {
      anchorDirectly(sample);
      return;
    }

    const { rttMs, offsetMs: sampleOffsetMs, receivedAtMs } = parsed;
    const delta = sampleOffsetMs - offsetMs;
    const minRtt = recentRtts.length > 0 ? baselineRtt() : rttMs;
    const isStale = receivedAtMs - lastAcceptedAtMs >= staleAfterMs;

    // Ignore isolated high-RTT spikes whose apparent offset shift is larger
    // than their own half-RTT uncertainty, unless the estimate has gone stale.
    const isHighRttOutlier =
      rttMs > Math.max(OUTLIER_MIN_RTT_MS, minRtt * OUTLIER_RTT_MULTIPLIER) &&
      Math.abs(delta) > rttMs / MIDPOINT_DIVISOR;
    if (isHighRttOutlier && !isStale) {
      return;
    }

    if (Math.abs(delta) > LARGE_STEP_THRESHOLD_MS) {
      // Snap immediately on a clean low-RTT sample, a stale clock, or a
      // second consecutive agreeing sample (handles DB NTP steps / VM resume).
      if (
        rttMs <= Math.max(CLEAN_STEP_MIN_RTT_MS, minRtt * CLEAN_STEP_RTT_MULTIPLIER) ||
        consecutiveLargeDelta >= 1 ||
        isStale
      ) {
        anchorDirectly(sample);
      } else {
        consecutiveLargeDelta += 1;
      }
      return;
    }

    consecutiveLargeDelta = 0;
    const alpha =
      rttMs <=
      Math.max(
        HIGH_CONFIDENCE_MIN_RTT_MS,
        minRtt * HIGH_CONFIDENCE_RTT_MULTIPLIER,
      )
        ? HIGH_CONFIDENCE_SMOOTHING_ALPHA
        : LOW_CONFIDENCE_SMOOTHING_ALPHA;
    offsetMs += delta * alpha;
    pushRtt(rttMs);
    lastAcceptedAtMs = receivedAtMs;
  };

  const clock: SyncedClock = {
    isVirtual: false,

    get synced(): boolean {
      return isSynced;
    },

    recordSample,

    ready(): Promise<void> {
      if (isSynced) return Promise.resolve();
      if (initPromise) return initPromise;
      initPromise = (async () => {
        const samples: ClockSample[] = [];
        for (let i = 0; i < initialSamples; i++) {
          samples.push(await options.fetchSample());
        }
        let best = samples[0]!;
        let bestRtt = Math.max(
          0,
          best.receivedAtMonotonicMs - best.sentAtMonotonicMs,
        );
        for (let i = 1; i < samples.length; i++) {
          const candidate = samples[i]!;
          const rtt = Math.max(
            0,
            candidate.receivedAtMonotonicMs - candidate.sentAtMonotonicMs,
          );
          if (rtt < bestRtt) {
            best = candidate;
            bestRtt = rtt;
          }
        }
        anchorDirectly(best);
      })().finally(() => {
        initPromise = null;
      });
      return initPromise;
    },

    now(): number {
      if (!isSynced) {
        throw new Error(
          "Storage clock is not initialized yet; await clock.ready() before reading time",
        );
      }
      return Math.round(getMonotonicNow() + offsetMs);
    },

    date(): Date {
      return new Date(clock.now());
    },

    monotonicNow(): number {
      return getMonotonicNow();
    },

    setTimeout(callback: () => void, delayMs: number): ClockTimerHandle {
      return SYSTEM_CLOCK.setTimeout(callback, delayMs);
    },
  };

  return clock;
}
