/**
 * Settle with `work`, or reject with `abortReason()` as soon as `signal`
 * aborts, at once if it already has. `work` is observed either way, so one
 * that rejects after the abort is no unhandled rejection.
 */
export function raceWithAttemptAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  abortReason: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
