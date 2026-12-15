import assert from "node:assert/strict";
import { createWorkflowClient } from "../../src";
import { and, eq, in_ } from "../../src/search";
import { eventually, scenarios, type ConformanceTarget } from "./harness";
import {
  APPROVE,
  NO_METADATA,
  approvalWorkflow,
  approveRequest,
  approveRequestInStatus,
  delay,
  gateRequest,
  untilAborted,
  withEngine,
} from "./request-fixtures";

export function requestLifecycleScenarios(target: ConformanceTarget): void {
  scenarios(target, "Request cancellation, replay and queries", (scenario) => {
    // --- Timeout and cancellation -------------------------------------------

    scenario("returns the response wrapped in ok: true when a request with a timeout is resolved in time", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(async () => ({ code: "in-time" }));
        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "bounded", timeout: 5 },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "resolved", code: "in-time" },
        });
        const row = await (await approveRequest(engine, "bounded")).fetchRow();
        assert.ok(row?.deadlineAt instanceof Date);
      });
    });

    scenario("cancels a request with reason timeout when its call-time timeout elapses", async (driver) => {
      await withEngine(driver, async (engine) => {
        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "late", timeout: 0.05 },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "timeout" },
        });

        const request = await approveRequest(engine, "late");
        const row = await request.fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "timeout");
        assert.ok(row?.cancelledAt instanceof Date);
        assert.equal(row?.response, null);
        assert.equal(row?.resolvedAt, null);
      });
    });

    scenario("aborts the in-flight handler when the call-time timeout elapses", async (driver) => {
      await withEngine(driver, async (engine) => {
        let started = 0;
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          started += 1;
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });

        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "cut-off", timeout: 0.4 },
          NO_METADATA,
        );
        assert.equal(result.ok && result.data.outcome, "timeout");
        await eventually(() => (aborted ? true : undefined));
        assert.equal(started, 1);

        // The attempt that was cut off stays in the cancelled request's
        // history, ended by the cancellation.
        const request = await approveRequest(engine, "cut-off");
        assert.equal(await request.attempts.count(), 1);
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "request_cancelled");
        assert.ok(attempt?.endedAt instanceof Date);
      });
    });

    scenario("reports already_terminal when resolving a request that timed out", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.workflows.approvalWorkflow.execute(
          { key: "missed", timeout: 0.05 },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "missed");
        assert.deepEqual(await request.resolve({ code: "late" }), {
          status: "already_terminal",
          current: "cancelled",
        });
        assert.equal((await request.fetchRow())?.response, null);
      });
    });

    scenario("times out a manual request like any other unresolved request", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          throw ctx.errors.Busy("needs a human", { manual: true });
        });
        const result = await engine.workflows.approvalWorkflow.execute(
          { key: "manual-late", timeout: 0.2 },
          NO_METADATA,
        );
        assert.equal(result.ok && result.data.outcome, "timeout");
        const row = await (await approveRequest(engine, "manual-late")).fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "timeout");
      });
    });

    scenario("cancels an unconsumed request with reason scope_exit when its scope exits", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });
        const { handle } = await engine.workflows.scopedWorkflow.start(
          { key: "scoped" },
          NO_METADATA,
        );
        const request = await approveRequestInStatus(engine, "scoped", "claimed");

        // Resolving the gate lets the scope callback return.
        await (await gateRequest(engine, "scoped")).resolve({ go: true });
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { outcome: "left-scope" },
        });

        const row = await request.fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "scope_exit");
        await eventually(() => (aborted ? true : undefined));
        assert.deepEqual(await request.resolve({ code: "late" }), {
          status: "already_terminal",
          current: "cancelled",
        });
      });
    });

    scenario("cancels a pending request with reason workflow_ended when its workflow is terminated", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.approvalWorkflow.start(
          { key: "terminated" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "terminated");

        await handle.sigterm();
        const result = await handle.wait();
        assert.equal(result.status, "terminated");

        const row = await request.fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "workflow_ended");
      });
    });

    scenario("cancels a claimed request and aborts its handler when a client sigkills the workflow", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(ctx.signal);
        });
        await engine.workflows.approvalWorkflow.start({ key: "killed" }, NO_METADATA);
        const request = await approveRequestInStatus(engine, "killed", "claimed");

        // A client that never provisioned the schema still reaches the request.
        const client = createWorkflowClient({ approvalWorkflow }, driver);
        const handle = client.workflows.approvalWorkflow.get({ key: "killed" });
        await handle.sigkill();

        // The cancel of a request its handler is running is applied by the
        // worker running it, after the workflow is gone.
        const row = await eventually(async () => {
          const current = await request.fetchRow();
          return current?.status === "claimed" ? undefined : current;
        });
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "workflow_ended");
        await eventually(() => (aborted ? true : undefined));
        const attempt = await request.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "request_cancelled");
      });
    });

    scenario("hands a claimed request back when its engine shuts down", async (driver) => {
      // The first engine claims the request and stops while its handler runs.
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(async (ctx) => untilAborted(ctx.signal));
        await engine.workflows.approvalWorkflow.start({ key: "handover" }, NO_METADATA);
        await approveRequestInStatus(engine, "handover", "claimed");
      });

      // The abandoned attempt is recorded as interrupted and the request is
      // eligible again, so the next engine runs it at once rather than after
      // the lease.
      await withEngine(driver, async (engine) => {
        const request = await approveRequest(engine, "handover");
        assert.equal((await request.fetchRow())?.status, "pending");
        const abandoned = await request.attempts.get(1).fetchRow();
        assert.equal(abandoned?.status, "interrupted");
        assert.equal(abandoned?.interruption, "worker_shutdown");
        assert.equal(abandoned?.error, null);
        assert.equal(abandoned?.manual, false);

        engine.requests[APPROVE].registerHandler(async () => ({ code: "next-engine" }));
        const handle = engine.workflows.approvalWorkflow.get({ key: "handover" });
        const result = await handle.wait({ signal: AbortSignal.timeout(5000) });
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "resolved", code: "next-engine" },
        });
        assert.equal(await request.attempts.count(), 2);
      });
    });

    scenario("cancels the requests of a child when its parent is sigkilled", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.childApprovalWorkflow.start(
          { key: "orphaned" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "orphaned");

        await handle.sigkill();

        const row = await request.fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "workflow_ended");
      });
    });

    scenario("cancels the requests of a child that exceeds its deadline", async (driver) => {
      await withEngine(driver, async (engine) => {
        const result = await engine.workflows.childApprovalWorkflow.execute(
          // Long enough for the child to issue its request first, even under load.
          { key: "slow-child", childDeadline: 0.5 },
          NO_METADATA,
        );
        assert.deepEqual(result, { ok: true, status: "completed", data: { status: "timeout" } });

        const row = await (await approveRequest(engine, "slow-child")).fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "workflow_ended");
      });
    });

    scenario(
      "cancels a pending request with reason workflow_ended when its workflow exceeds its deadline",
      async (driver) => {
        await withEngine(driver, async (engine) => {
          const result = await engine.workflows.approvalWorkflow.execute(
            { key: "overdue" },
            { metadata: undefined, deadline: 0.1 },
          );
          assert.deepEqual(result, {
            ok: false,
            status: "terminated",
            reason: "deadline_exceeded",
          });

          const request = await approveRequest(engine, "overdue");
          const row = await eventually(
            async () => {
              const current = await request.fetchRow();
              return current?.status === "cancelled" ? current : undefined;
            },
            { timeoutMs: 500 },
          );
          assert.equal(row.cancelledReason, "workflow_ended");
        });
      },
    );

    // --- Replay after passivation -------------------------------------------

    scenario("wakes a passivated workflow when an operator resolves the request it waits on", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.twoApprovalsWorkflow.start(
          { key: "sleepy" },
          NO_METADATA,
        );
        const first = await approveRequest(engine, "sleepy-a");
        // Longer than the workflow's eviction threshold, so it has passivated.
        await delay(120);
        await first.resolve({ code: "A" });

        const second = await approveRequest(engine, "sleepy-b");
        await delay(120);
        await second.resolve({ code: "B" });

        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { codes: ["A", "B"] },
        });
      });
    });

    scenario(
      "does not lose a response that arrives just as the waiting workflow passivates",
      async (driver) => {
        await withEngine(driver, async (engine) => {
          // Handler latencies spread around the workflows' eviction threshold,
          // so some responses land while their workflow is passivating.
          const latencyMs = new Map<string, number>();
          engine.requests[APPROVE].registerHandler(async (ctx) => {
            await delay(latencyMs.get(ctx.payload.key) ?? 0);
            return { code: ctx.payload.key };
          });

          type Handle = Awaited<
            ReturnType<typeof engine.workflows.twoApprovalsWorkflow.start>
          >["handle"];
          const handles: Handle[] = [];
          for (let i = 0; i < 8; i += 1) {
            const key = `race-${i}`;
            latencyMs.set(`${key}-a`, 10 + i * 7);
            latencyMs.set(`${key}-b`, 59 - i * 7);
            const { handle } = await engine.workflows.twoApprovalsWorkflow.start(
              { key },
              NO_METADATA,
            );
            handles.push(handle);
          }

          const unfinished = async () => {
            const rows = await Promise.all(
              handles.map((handle) => handle.fetchRow({ fields: { status: true } })),
            );
            return rows.filter((row) => row?.status !== "completed").length;
          };
          await eventually(async () => ((await unfinished()) === 0 ? true : undefined)).catch(
            () => undefined,
          );
          assert.equal(await unfinished(), 0, "workflows still waiting on resolved requests");
          assert.equal(
            await engine.requests[APPROVE].count((r) => eq(r.status, "resolved")),
            16,
          );
        });
      },
    );

    scenario("does not issue a request again when the workflow replays after passivation", async (driver) => {
      await withEngine(driver, async (engine) => {
        const handled: string[] = [];
        engine.requests[APPROVE].registerHandler(async (ctx) => {
          handled.push(ctx.payload.key);
          // Outlasts the eviction threshold, so the workflow passivates and replays.
          await delay(120);
          return { code: ctx.payload.key };
        });

        const result = await engine.workflows.twoApprovalsWorkflow.execute(
          { key: "replayed" },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { codes: ["replayed-a", "replayed-b"] },
        });
        assert.deepEqual(handled, ["replayed-a", "replayed-b"]);
        assert.equal(await engine.requests[APPROVE].count(), 2);
        const first = await approveRequest(engine, "replayed-a");
        assert.equal(await first.attempts.count(), 1);
      });
    });

    scenario("delivers a request timeout to a workflow that passivated while waiting", async (driver) => {
      await withEngine(driver, async (engine) => {
        const result = await engine.workflows.patientWorkflow.execute(
          { key: "dozing", timeout: 0.25 },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "timeout" },
        });
        const row = await (await approveRequest(engine, "dozing")).fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "timeout");
      });
    });

    scenario("cancels the pending request of a passivated workflow that is terminated", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.twoApprovalsWorkflow.start(
          { key: "asleep" },
          NO_METADATA,
        );
        const request = await approveRequest(engine, "asleep-a");
        // Longer than the workflow's eviction threshold, so it has passivated.
        await delay(120);

        await handle.sigterm();
        assert.equal((await handle.wait()).status, "terminated");
        const row = await request.fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "workflow_ended");
      });
    });

    // --- Operator queries ---------------------------------------------------

    scenario("counts and finds requests by status across pending, claimed, manual, resolved and cancelled", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[APPROVE].registerHandler(
          async (ctx) => {
            if (ctx.payload.key === "q-resolved") return { code: "ok" };
            if (ctx.payload.key === "q-manual") {
              throw ctx.errors.Busy("needs a human", { manual: true });
            }
            return untilAborted(ctx.signal);
          },
          { maxConcurrent: 1 },
        );
        const start = (key: string, timeout?: number) =>
          engine.workflows.approvalWorkflow.start({ key, timeout }, NO_METADATA);

        await (await start("q-resolved")).handle.wait();
        await start("q-manual");
        await approveRequestInStatus(engine, "q-manual", "manual");
        await (await start("q-cancelled", 0.1)).handle.wait();
        await start("q-claimed");
        await approveRequestInStatus(engine, "q-claimed", "claimed");
        // The handler's single slot is taken, so this one stays pending.
        await start("q-pending");
        await approveRequest(engine, "q-pending");

        const requests = engine.requests[APPROVE];
        assert.equal(await requests.count(), 5);
        const statuses = ["pending", "claimed", "manual", "resolved", "cancelled"] as const;
        for (const status of statuses) {
          assert.equal(
            await requests.count((r) => eq(r.status, status)),
            1,
            `count of ${status} requests`,
          );
          const found = await requests.find((r) => eq(r.status, status), {
            fields: { status: true, payload: true },
          });
          assert.deepEqual(
            found.map((f) => f.row),
            [{ status, payload: { key: `q-${status}` } }],
          );
        }

        const open = await requests.find(
          (r) => in_(r.status, ["pending", "claimed", "manual"]),
          { fields: { payload: true } },
        );
        assert.deepEqual(open.map((f) => f.row.payload.key).sort(), [
          "q-claimed",
          "q-manual",
          "q-pending",
        ]);
        assert.equal(
          await requests.count((r) =>
            and(eq(r.status, "cancelled"), eq(r.cancelledReason, "timeout")),
          ),
          1,
        );
        assert.equal(
          await requests.count((r) =>
            and(eq(r.status, "resolved"), eq(r.payload.key, "q-manual")),
          ),
          0,
        );
      });
    });

    scenario("sorts and limits found requests", async (driver) => {
      await withEngine(driver, async (engine) => {
        for (const [key, priority] of [
          ["s-low", 1],
          ["s-high", 9],
          ["s-mid", 5],
        ] as const) {
          await engine.workflows.approvalWorkflow.start({ key, priority }, NO_METADATA);
          await approveRequest(engine, key);
        }

        const byPriority = await engine.requests[APPROVE].find({
          fields: { payload: true, priority: true },
          sort: [{ path: "priority", direction: "desc" }],
        });
        assert.deepEqual(
          byPriority.map((f) => f.row.payload.key),
          ["s-high", "s-mid", "s-low"],
        );

        const lowest = await engine.requests[APPROVE].find(
          (r) => eq(r.status, "pending"),
          {
            fields: { priority: true },
            sort: [{ path: "priority", direction: "asc" }],
            limit: 2,
          },
        );
        assert.deepEqual(
          lowest.map((f) => f.row.priority),
          [1, 5],
        );
      });
    });

    scenario("finds and counts a request's attempts with predicates, also after it is resolved", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[APPROVE].registerHandler(
          async (ctx) => {
            calls += 1;
            if (calls === 1) throw ctx.errors.Busy("first", { manual: false });
            if (calls === 2) throw new Error("second");
            return { code: "ok" };
          },
          { retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 } },
        );
        await engine.workflows.approvalWorkflow.execute({ key: "history" }, NO_METADATA);
        const request = await approveRequest(engine, "history");
        assert.equal((await request.fetchRow())?.status, "resolved");

        const all = await request.attempts.find({
          fields: { attemptNumber: true, status: true, error: true },
        });
        assert.deepEqual(
          all.map(({ row }) => ({
            attemptNumber: row.attemptNumber,
            status: row.status,
            code: row.error?.code ?? null,
            message: row.error?.message ?? null,
          })),
          [
            { attemptNumber: 1, status: "failed", code: "Busy", message: "first" },
            { attemptNumber: 2, status: "failed", code: null, message: "second" },
            { attemptNumber: 3, status: "succeeded", code: null, message: null },
          ],
        );
        assert.deepEqual(
          all.map((a) => a.id),
          [1, 2, 3],
        );

        assert.equal(await request.attempts.count(), 3);
        assert.equal(await request.attempts.count((a) => eq(a.error.code, "Busy")), 1);
        assert.equal(await request.attempts.count((a) => eq(a.status, "succeeded")), 1);
        const busy = await request.attempts.find((a) => eq(a.error.code, "Busy"), {
          fields: { attemptNumber: true },
        });
        assert.deepEqual(
          busy.map((a) => a.row.attemptNumber),
          [1],
        );
        const newestFirst = await request.attempts.find({
          fields: { attemptNumber: true },
          sort: [{ path: "attemptNumber", direction: "desc" }],
          limit: 1,
        });
        assert.deepEqual(
          newestFirst.map((a) => a.row.attemptNumber),
          [3],
        );
        assert.equal(await request.attempts.get(9).fetchRow(), undefined);
      });
    });
  });
}
