import { after } from "node:test";

/**
 * Time a test file's process gets to drain its event loop after its tests
 * finish. Because the timer is `.unref()`'d it adds no delay when the process
 * exits cleanly; if a leaked handle (driver, pool, engine, timer) keeps it
 * alive past this, the process names itself and its active resources and exits
 * non-zero so the runner fails the file instead of hanging.
 */
const EXIT_GRACE_MS = 2_000;

after(() => {
  const timer = setTimeout(() => {
    const file = process.argv[1] ?? "<unknown>";
    const active = process.getActiveResourcesInfo();
    console.error(
      `\n${file}: process did not exit within ${EXIT_GRACE_MS}ms after tests finished (active resources: ${active.join(", ")})`,
    );
    process.exit(1);
  }, EXIT_GRACE_MS);
  timer.unref();
});
