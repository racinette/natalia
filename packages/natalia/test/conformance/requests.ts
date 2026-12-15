import assert from "node:assert/strict";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type StorageBackend,
} from "../../src/internal/storage-backend";
import { eq } from "../../src/search";
import {
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";
import { requestCompensationScenarios } from "./request-compensations";
import {
  APPROVE,
  NO_METADATA,
  approveRequest,
  approveRequestInStatus,
  delay,
  untilAborted,
  withEngine,
} from "./request-fixtures";
import { requestLifecycleScenarios } from "./request-lifecycle";
import { gate } from "./workflows-support";

/**
 * A view of `driver` whose request workers are never told to abort, so an
 * attempt only learns of an operator's action when it ends; `signalled`
 * settles once an operator's resolve was left for a worker holding the
 * request.
 */
function deafToRequestAborts(driver: ConformanceDriver) {
  const backend = getStorageBackend(driver);
  const signalled = gate();
  const deaf = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => Promise<unknown>;
      if (property === "subscribeRequestAbort") {
        return async () => async () => undefined;
      }
      if (property === "resolveRequest") {
        return async (...args: unknown[]) => {
          const outcome = (await method.apply(target, args)) as { status: string };
          if (outcome.status === "signalled") signalled.open();
          return outcome;
        };
      }
      return value;
    },
  }) as StorageBackend<unknown>;
  const view = new Proxy(driver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return deaf;
      if (property === "close") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  return { driver: view, signalled: signalled.opened };
}

export function requestScenarios(target: ConformanceTarget): void {
  scenarios(target, "Requests", (scenario) => {
    // --- Handler resolution -------------------------------------------------

    scenario("resolves a request with the response its handler returns", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(async (ctx) => ({
          code: `ok:${ctx.payload.key}`,
        }));

        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "handled" },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "resolved", code: "ok:handled" },
        });

        const request = await approveRequest(engine, "handled");
        const row = await request.fetchRow();
        assert.equal(row?.status, "resolved");
        assert.deepEqual(row?.payload, { key: "handled" });
        assert.deepEqual(row?.response, { code: "ok:handled" });
        assert.ok(row?.resolvedAt instanceof Date);
        assert.equal(row?.cancelledReason, null);
      });
    });

    scenario("leaves a request pending while no handler is registered", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start({ key: "unhandled" }, NO_METADATA);

        const request = await approveRequest(engine, "unhandled");
        const row = await request.fetchRow();
        assert.equal(row?.status, "pending");
        assert.equal(row?.priority, 0);
        assert.equal(row?.response, null);
        assert.equal(row?.claimedAt, null);
        assert.equal(await request.attempts.count(), 0);
      });
    });

    scenario("shows a request as claimed while its handler is running", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler((ctx) => untilAborted(ctx.signal));
        await engine.workflows.approvalWorkflow.start({ key: "busy" }, NO_METADATA);

        const request = await approveRequestInStatus(engine, "busy", "claimed");
        const row = await request.fetchRow();
        assert.ok(row?.claimedAt instanceof Date);
        assert.equal(await request.attempts.count(), 1);
      });
    });

    scenario("hands pending requests to a handler by priority, then by creation order", async (driver) => {
      await withEngine(driver, async (engine) => {
        const starts = [
          { key: "low-1", priority: 0 },
          { key: "high", priority: 10 },
          { key: "low-2", priority: 0 },
        ];
        const handles = [];
        for (const args of starts) {
          const { handle } = await engine.workflows.approvalWorkflow.start(
            args,
            NO_METADATA,
          );
          handles.push(handle);
          // Each request exists before the next is issued, fixing creation order.
          await approveRequest(engine, args.key);
        }

        const claimed: string[] = [];
        engine.requests[APPROVE].registerHandler(
          async (ctx) => {
            claimed.push(ctx.payload.key);
            return { code: "ok" };
          },
          { maxConcurrent: 1 },
        );

        for (const handle of handles) {
          assert.equal((await handle.wait()).ok, true);
        }
        assert.deepEqual(claimed, ["high", "low-1", "low-2"]);
      });
    });

    scenario("records the call-time priority on the request", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start(
          { key: "urgent", priority: 7 },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "urgent");
        const row = await request.fetchRow({ fields: { priority: true } });
        assert.equal(row?.priority, 7);
      });
    });

    // --- Handler failure, retry and manual escalation -----------------------

    scenario("retries a handler that throws until it returns a response", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[APPROVE].registerHandler(
          async () => {
            calls += 1;
            if (calls < 3) throw new TypeError(`boom ${calls}`);
            return { code: "third-time" };
          },
          { retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 } },
        );

        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "flaky" },
          NO_METADATA,
        );
        assert.equal(result.ok && result.data.code, "third-time");
        assert.equal(calls, 3);

        const request = await approveRequest(engine, "flaky");
        assert.equal(await request.attempts.count(), 3);
        const first = await request.attempts.get(1).fetchRow();
        assert.equal(first?.attemptNumber, 1);
        assert.equal(first?.status, "failed");
        assert.ok(first?.endedAt instanceof Date);
        assert.deepEqual(first?.error, {
          code: null,
          type: "TypeError",
          message: "boom 1",
          details: { status: "unspecified" },
        });
        assert.equal(first?.manual, false);
        const last = await request.attempts.get(3).fetchRow();
        assert.equal(last?.status, "succeeded");
        assert.equal(last?.error, null);
      });
    });

    scenario("retries a declared error thrown with manual: false", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[APPROVE].registerHandler(
          async (ctx) => {
            calls += 1;
            if (calls === 1) throw ctx.errors.Busy("slow down", { manual: false });
            return { code: "after-busy" };
          },
          { retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 } },
        );

        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "busy-once" },
          NO_METADATA,
        );
        assert.equal(result.ok && result.data.code, "after-busy");

        const request = await approveRequest(engine, "busy-once");
        const first = await request.attempts.get(1).fetchRow();
        assert.equal(first?.status, "failed");
        assert.equal(first?.error?.code, "Busy");
        assert.equal(first?.error?.message, "slow down");
        assert.equal(first?.manual, false);
      });
    });

    scenario("waits for the retry interval before the next attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const callTimes: number[] = [];
        engine.requests[APPROVE].registerHandler(
          async () => {
            callTimes.push(Date.now());
            if (callTimes.length === 1) throw new Error("first attempt fails");
            return { code: "ok" };
          },
          { retryPolicy: { intervalSeconds: 0.2, backoffRate: 1 } },
        );

        await engine.workflows.approvalWorkflow.execute({ key: "spaced" }, NO_METADATA);
        assert.equal(callTimes.length, 2);
        const gapMs = callTimes[1]! - callTimes[0]!;
        // Small allowance: the handler's clock and the driver's clock differ.
        assert.ok(gapMs >= 180, `retried after ${gapMs}ms`);
      });
    });

    scenario("parks a request at manual when the handler throws a declared error with manual: true", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[APPROVE].registerHandler(
          async (ctx) => {
            calls += 1;
            throw ctx.errors.Flagged("suspected fraud", { score: 97 }, { manual: true });
          },
          { retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 } },
        );
        await engine.workflows.approvalWorkflow.start({ key: "flagged" }, NO_METADATA);

        const request = await approveRequestInStatus(engine, "flagged", "manual");
        const row = await request.fetchRow();
        assert.ok(row?.manualAt instanceof Date);
        assert.equal(row?.response, null);

        assert.deepEqual(row?.escalation, {
          source: "handler",
          code: "Flagged",
          type: null,
          message: "suspected fraud",
          details: { ok: true, status: "serialized", result: { score: 97 } },
        });

        assert.equal(await request.attempts.count(), 1);
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "failed");
        assert.equal(attempt?.error?.code, "Flagged");
        assert.equal(attempt?.error?.message, "suspected fraud");
        assert.equal(attempt?.manual, true);
        assert.deepEqual(attempt?.error?.details, {
          ok: true,
          status: "serialized",
          result: { score: 97 },
        });

        // A manual request is not handed to the handler again.
        await delay(100);
        assert.equal(calls, 1);
      });
    });

    scenario("parks a request at manual once the handler has used all its attempts", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[APPROVE].registerHandler(
          async () => {
            calls += 1;
            throw new Error(`failure ${calls}`);
          },
          { retryPolicy: { intervalSeconds: 0.02, backoffRate: 1, maxAttempts: 2 } },
        );
        await engine.workflows.approvalWorkflow.start({ key: "exhausted" }, NO_METADATA);

        const request = await approveRequestInStatus(engine, "exhausted", "manual");
        assert.equal(calls, 2);
        assert.equal(await request.attempts.count(), 2);
        const first = await request.attempts.get(1).fetchRow();
        assert.equal(first?.manual, false);
        const last = await request.attempts.get(2).fetchRow();
        assert.equal(last?.error?.message, "failure 2");
        assert.equal(last?.manual, true);
        const row = await request.fetchRow();
        assert.equal(row?.escalation?.source, "retry_limit");
        assert.equal(row?.escalation?.message, "failure 2");
      });
    });

    scenario("lets another handler take over the retry after the failing handler is unregistered", async (driver) => {
      await withEngine(driver, async (engine) => {
        const unregister = engine.requests[APPROVE].registerHandler(
          async () => {
            throw new Error("first handler fails");
          },
          { retryPolicy: { intervalSeconds: 0.1, backoffRate: 1 } },
        );
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "handover" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "handover");
        await eventually(async () => {
          const first = await request.attempts.get(1).fetchRow();
          return first?.error?.message === "first handler fails" ? true : undefined;
        });
        unregister();

        engine.requests[APPROVE].registerHandler(async () => ({ code: "second-handler" }));
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "second-handler");
        assert.equal(await request.attempts.count(), 2);
      });
    });

    scenario("fails an attempt that exceeds the per-attempt timeout and retries it", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        const aborted: boolean[] = [];
        engine.requests[APPROVE].registerHandler(
          async (ctx) => {
            calls += 1;
            if (calls > 1) return { code: "second-attempt" };
            try {
              return await untilAborted(ctx.signal);
            } finally {
              aborted.push(ctx.signal.aborted);
            }
          },
          {
            retryPolicy: { timeoutSeconds: 0.05, intervalSeconds: 0.02, backoffRate: 1 },
          },
        );

        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "slow" },
          NO_METADATA,
        );
        assert.equal(result.ok && result.data.code, "second-attempt");
        assert.deepEqual(aborted, [true]);
        const request = await approveRequest(engine, "slow");
        assert.equal(await request.attempts.count(), 2);
      });
    });

    scenario("does not resolve a request with a handler response that fails the response schema", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(
          async () => ({ code: 42 }) as unknown as { code: string },
          { retryPolicy: { intervalSeconds: 0.02, backoffRate: 1, maxAttempts: 1 } },
        );
        await engine.workflows.approvalWorkflow.start({ key: "bad-response" }, NO_METADATA);

        const request = await approveRequestInStatus(engine, "bad-response", "manual");
        const row = await request.fetchRow();
        assert.equal(row?.response, null);
        assert.equal(await request.attempts.count(), 1);
      });
    });

    scenario("halts a workflow that issues a request with a schema-invalid payload", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.badPayloadWorkflow.start(
          { key: "bad-payload" },
          NO_METADATA,
        );
        await eventually(async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "halted" ? true : undefined;
        });
        assert.equal(await engine.requests[APPROVE].count(), 0);
      });
    });

    // --- Operator resolution ------------------------------------------------

    scenario("wakes the waiting workflow with the response an operator resolves a pending request with", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "operator" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "operator");

        assert.deepEqual(await request.resolve({ code: "by-operator" }), {
          status: "resolved",
        });
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { outcome: "resolved", code: "by-operator" },
        });
        const row = await request.fetchRow();
        assert.equal(row?.status, "resolved");
        assert.deepEqual(row?.response, { code: "by-operator" });
      });
    });

    scenario("resolves a manual request from an operator session", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          throw ctx.errors.Busy("needs a human", { manual: true });
        });
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "session" },
          NO_METADATA,
        );
        await approveRequestInStatus(engine, "session", "manual");

        const outcomes = await engine.session(async (s) => {
          const waiting = await s.requests[APPROVE].find(
            ({ status }) => eq(status, "manual"),
            { fields: { id: true, payload: true } },
          );
          const resolved = [];
          for (const request of waiting) {
            resolved.push(
              await request.resolve({ code: `session:${request.row.payload.key}` }),
            );
          }
          return resolved;
        });
        assert.deepEqual(outcomes, [{ status: "resolved" }]);

        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "session:session");
      });
    });

    scenario("does not resolve a request when the operator session that resolved it fails", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start({ key: "rollback" }, NO_METADATA);
        const request = await approveRequest(engine, "rollback");

        await assert.rejects(
          engine.session(async (s) => {
            await s.requests[APPROVE].get(request.id).resolve({ code: "discarded" });
            throw new Error("abandon the session");
          }),
          /abandon the session/,
        );

        const row = await request.fetchRow();
        assert.equal(row?.status, "pending");
        assert.equal(row?.response, null);
      });
    });

    scenario("aborts the in-flight handler when an operator resolves the request", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "overtaken" },
          NO_METADATA,
        );
        const request = await approveRequestInStatus(engine, "overtaken", "claimed");

        assert.deepEqual(await request.resolve({ code: "operator-wins" }), {
          status: "resolved",
        });
        await eventually(() => (aborted ? true : undefined));
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "operator-wins");
      });
    });

    scenario("reports already_terminal when resolving a request that is already resolved", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "twice" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "twice");
        await request.resolve({ code: "first" });

        assert.deepEqual(await request.resolve({ code: "second" }), {
          status: "already_terminal",
          current: "resolved",
        });
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "first");
        assert.deepEqual((await request.fetchRow())?.response, { code: "first" });
      });
    });

    scenario("reports not_found for operator actions on an unknown request id", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start({ key: "known" }, NO_METADATA);
        const known = await approveRequest(engine, "known");
        const unknown = engine.requests[APPROVE].get(
          `${known.id}-missing` as typeof known.id,
        );

        assert.equal(await unknown.fetchRow(), undefined);
        assert.deepEqual(await unknown.resolve({ code: "x" }), { status: "not_found" });
        assert.deepEqual(await unknown.escalateToManual({ message: "x" }), {
          status: "not_found",
        });
        assert.equal(await unknown.attempts.count(), 0);
      });
    });

    scenario("rejects an operator response that fails the response schema and leaves the request open", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "strict" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "strict");

        await assert.rejects(
          request.resolve({ code: 42 } as unknown as { code: string }),
        );
        assert.equal((await request.fetchRow())?.status, "pending");

        await request.resolve({ code: "valid" });
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "valid");
      });
    });

    // --- Operator escalation ------------------------------------------------

    scenario("escalateToManual aborts the in-flight handler and parks the request at manual", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "escalated" },
          NO_METADATA,
        );
        const request = await approveRequestInStatus(engine, "escalated", "claimed");

        assert.deepEqual(
          await request.escalateToManual({ message: "operator takes over" }),
          { status: "manual" },
        );
        await eventually(() => (aborted ? true : undefined));
        const row = await request.fetchRow();
        assert.equal(row?.status, "manual");
        assert.ok(row?.manualAt instanceof Date);
        // The attempt that was running ends with the request's move to manual.
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "escalated");
        assert.ok(attempt?.endedAt instanceof Date);

        // The workflow keeps waiting until the request is resolved.
        assert.deepEqual(await request.resolve({ code: "after-escalation" }), {
          status: "resolved",
        });
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "after-escalation");
      });
    });

    scenario("resolving a request while its handler runs aborts the handler and ends its attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "overridden" },
          NO_METADATA,
        );
        const request = await approveRequestInStatus(engine, "overridden", "claimed");

        assert.deepEqual(await request.resolve({ code: "by-operator" }), {
          status: "resolved",
        });
        await eventually(() => (aborted ? true : undefined));
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "by-operator");
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "resolved");
      });
    });

    scenario("an operator session's resolve of a request a handler is running takes effect once the session commits", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "session-held" },
          NO_METADATA,
        );
        const request = await approveRequestInStatus(engine, "session-held", "claimed");

        // The worker running the handler applies the resolve, so the session
        // reports it as taken without waiting for that.
        const outcome = await engine.session((s) =>
          s.requests[APPROVE].get(request.id).resolve({ code: "from-session" }),
        );
        assert.deepEqual(outcome, { status: "resolved" });

        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "from-session");
        await eventually(() => (aborted ? true : undefined));
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "resolved");
      });
    });

    scenario("a handler that returns after an operator resolved its request settles it with the operator's response", async (driver) => {
      const view = deafToRequestAborts(driver);
      await withEngine(view.driver, async (engine) => {
        const finish = gate();
        engine.requests[APPROVE].registerHandler(async () => {
          await finish.opened;
          return { code: "from-handler" };
        });
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "late-handler" },
          NO_METADATA,
        );
        const request = await approveRequestInStatus(engine, "late-handler", "claimed");

        const resolving = request.resolve({ code: "from-operator" });
        await view.signalled;
        finish.open();

        assert.deepEqual(await resolving, { status: "resolved" });
        const result = await handle.wait();
        assert.equal(result.ok && result.data.code, "from-operator");
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "resolved");
      });
    });

    scenario("escalateToManual keeps a pending request away from handlers", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start({ key: "held" }, NO_METADATA);
        const held = await approveRequest(engine, "held");
        assert.deepEqual(await held.escalateToManual({ message: "hold for review" }), {
          status: "manual",
        });

        const handled: string[] = [];
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          handled.push(ctx.payload.key);
          return { code: "ok" };
        });
        // A second request proves the handler is live and claiming.
        await engine.workflows.approvalWorkflow.execute({ key: "free" }, NO_METADATA);

        assert.deepEqual(handled, ["free"]);
        assert.equal((await held.fetchRow())?.status, "manual");
      });
    });

    scenario("escalateToManual records the operator's escalation on the request, not as an attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start({ key: "noted" }, NO_METADATA);
        const request = await approveRequest(engine, "noted");
        await request.escalateToManual({
          code: "Flagged",
          message: "operator intervened",
          details: { score: 80 },
        });

        assert.deepEqual((await request.fetchRow())?.escalation, {
          source: "operator",
          code: "Flagged",
          type: null,
          message: "operator intervened",
          details: { ok: true, status: "serialized", result: { score: 80 } },
        });
        assert.equal(await request.attempts.count(), 0);
      });
    });

    scenario(
      "escalateToManual on an already-manual request keeps its first escalation",
      async (driver) => {
        await withEngine(driver, async (engine) => {
          await engine.workflows.approvalWorkflow.start({ key: "re-escalated" }, NO_METADATA);
          const request = await approveRequest(engine, "re-escalated");
          await request.escalateToManual({ message: "first escalation" });
          const manualAt = (await request.fetchRow())?.manualAt;

          assert.deepEqual(await request.escalateToManual({ message: "second escalation" }), {
            status: "manual",
          });
          const row = await request.fetchRow();
          assert.equal(row?.escalation?.message, "first escalation");
          assert.deepEqual(row?.manualAt, manualAt);
        });
      },
    );

    scenario("escalateToManual reports already_terminal for a resolved or cancelled request", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.start({ key: "done" }, NO_METADATA);
        const resolved = await approveRequest(engine, "done");
        await resolved.resolve({ code: "done" });
        await engine.workflows.approvalWorkflow.execute(
          { key: "expired", timeout: 0.05 },
          NO_METADATA,
        );
        const cancelled = await approveRequest(engine, "expired");

        assert.deepEqual(await resolved.escalateToManual({ message: "too late" }), {
          status: "already_terminal",
          current: "resolved",
        });
        assert.deepEqual(await cancelled.escalateToManual({ message: "too late" }), {
          status: "already_terminal",
          current: "cancelled",
        });
        assert.equal((await resolved.fetchRow())?.status, "resolved");
        assert.equal((await cancelled.fetchRow())?.status, "cancelled");
      });
    });
  });

  requestLifecycleScenarios(target);
  requestCompensationScenarios(target);
}
