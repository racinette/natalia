import type { ClockTimerHandle, RuntimeClock } from "./clock";

/**
 * Renew a claim every third of its lease for as long as the work runs, so
 * work that takes longer than one lease is not claimed a second time.
 *
 * `renew` resolves `false` once the claim is no longer held (another worker
 * took it after the lease ran out); `onLost` then runs once and renewal
 * stops. A failed renewal (a dropped connection, say) is retried at the next
 * tick: the claim is only given up when storage says it is gone. Under a
 * virtual clock leases do not run out, so nothing is scheduled.
 *
 * Returns a function that stops renewing.
 */
export function keepLeaseAlive(params: {
  readonly clock: RuntimeClock;
  readonly leaseSeconds: number;
  readonly renew: () => Promise<boolean>;
  readonly onLost: () => void;
}): () => void {
  const { clock, leaseSeconds, renew, onLost } = params;
  if (clock.isVirtual) return () => undefined;

  const intervalMs = Math.max(100, (leaseSeconds * 1000) / 3);
  let stopped = false;
  let timer: ClockTimerHandle | null = null;

  const schedule = () => {
    timer = clock.setTimeout(() => {
      timer = null;
      void tick();
    }, intervalMs);
    timer.unref();
  };

  const tick = async () => {
    if (stopped) return;
    let held = true;
    try {
      held = await renew();
    } catch {
      // Storage unreachable: keep the work running and try again.
    }
    if (stopped) return;
    if (!held) {
      stopped = true;
      onLost();
      return;
    }
    schedule();
  };

  schedule();
  return () => {
    stopped = true;
    timer?.cancel();
    timer = null;
  };
}
