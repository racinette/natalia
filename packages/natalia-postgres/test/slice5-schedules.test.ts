import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  defineSchedule,
  defineStep,
  defineWorkflow,
} from "natalia";
import { TableNaming } from "../src";
import { createPgliteDriver } from "../src/pglite";

const naming = new TableNaming();
const scheduleTableNames = (name: string) => naming.scheduleTableNames(name);

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Slice 5: Schedules and ctx.ticks", () => {
  it("4. Schedules (`defineSchedule` + `ctx.schedules`) & in-body `ctx.ticks` with passivation/replay", async () => {
    const db = new PGlite();
    const driver = createPgliteDriver({ db, schemaName: "s5_schedules" });

    const billingRun = defineWorkflow({
      name: "billing-run",
      args: z.object({ accountId: z.string(), periodIso: z.string(), tickIndex: z.number() }),
      metadata: z.object({ tier: z.enum(["standard", "enterprise"]) }),
      result: z.object({ invoiceId: z.string() }),
      identity: {
        schema: z.object({ accountId: z.string(), periodIso: z.string() }),
        deriveIdentity: ({ args }) => ({
          accountId: args.accountId,
          periodIso: args.periodIso,
        }),
        deriveIdempotencyKey: (id) => `billing:${id.accountId}:${id.periodIso}`,
      },
      async execute(ctx) {
        return {
          invoiceId: `inv:${ctx.args.accountId}:${ctx.args.tickIndex}:${ctx.args.periodIso}`,
        };
      },
    });

    const accountBillingSchedule = defineSchedule({
      name: "account-billing",
      workflow: billingRun,
      params: z.object({ accountId: z.string(), hourUtc: z.number() }),
      metadata: z.object({ createdBy: z.string() }),
      identity: {
        schema: z.object({ accountId: z.string() }),
        deriveIdentity: ({ params }) => ({ accountId: params.accountId }),
        deriveIdempotencyKey: (id) => `acct-billing:${id.accountId}`,
      },
      expression: ({ params }) => `0 ${params.hourUtc} * * *`,
      timezone: "UTC",
      start: ({ tick, params }) => ({
        args: {
          accountId: params.accountId,
          periodIso: tick.scheduledAt.toISOString(),
          tickIndex: tick.index,
        },
        metadata: { tier: "enterprise" as const },
      }),
    });

    const onboardAccount = defineWorkflow({
      name: "onboard-account",
      args: z.object({ accountId: z.string(), hourUtc: z.number() }),
      metadata: z.undefined(),
      result: z.object({ scheduleKey: z.string() }),
      identity: {
        schema: z.object({ accountId: z.string() }),
        deriveIdentity: ({ args }) => ({ accountId: args.accountId }),
        deriveIdempotencyKey: (id) => `onboard:${id.accountId}`,
      },
      schedules: { billing: accountBillingSchedule },
      async execute(ctx) {
        const sched = ctx.schedules.billing.create(
          { accountId: ctx.args.accountId, hourUtc: ctx.args.hourUtc },
          { metadata: { createdBy: "onboarding" } },
        );
        return { scheduleKey: sched.idempotencyKey };
      },
    });

    let tickStepExecutions = 0;
    const recordTickStep = defineStep({
      name: "record-tick",
      args: z.object({ index: z.number(), iso: z.string() }),
      result: z.object({ recorded: z.string() }),
      async execute({ args }) {
        tickStepExecutions += 1;
        return { recorded: `${args.index}:${args.iso}` };
      },
    });

    const tickPollerWf = defineWorkflow({
      name: "tick-poller",
      args: z.object({ key: z.string(), resumeAtIso: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        ticks: z.array(
          z.object({
            index: z.number(),
            scheduledAtIso: z.string(),
            secondsUntilNext: z.number(),
            stepOutput: z.string(),
          }),
        ),
      }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: (id) => `poller:${id.key}`,
      },
      evictAfterSeconds: 0.02,
      steps: { recordTick: recordTickStep },
      async execute(ctx) {
        const seen: {
          index: number;
          scheduledAtIso: string;
          secondsUntilNext: number;
          stepOutput: string;
        }[] = [];

        const ticks = ctx.ticks("*/5 * * * *", {
          timezone: "UTC",
          resumeAt: new Date(ctx.args.resumeAtIso),
        });

        for await (const tick of ticks) {
          const stepRes = await ctx.steps.recordTick({
            index: tick.index,
            iso: tick.scheduledAt.toISOString(),
          });
          seen.push({
            index: tick.index,
            scheduledAtIso: tick.scheduledAt.toISOString(),
            secondsUntilNext: tick.secondsUntilNext,
            stepOutput: stepRes.recorded,
          });
          // Trigger passivation after tick 1 so ticks 0..1 replay deterministically before tick 2!
          if (tick.index === 1) {
            await ctx.sleep(0.06);
          }
          if (tick.index >= 2) {
            ticks.cancel();
            break;
          }
        }

        return { ticks: seen };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { billingRun, onboardAccount, tickPollerWf },
      schedules: { accountBilling: accountBillingSchedule },
      gcIntervalSeconds: null,
      // It writes to storage directly, unannounced, as an outside process
      // might: only the fallback wake finds those writes.
      polling: { fallbackIntervalMs: 100 },
    });

    await engine.start();

    try {
      // A. Create schedule from inside a workflow body (`ctx.schedules.billing.create`)
      const onboardRes = await engine.workflows.onboardAccount.execute(
        { accountId: "acct-42", hourUtc: 6 },
        { metadata: undefined },
      );
      assert.equal(onboardRes.ok, true);
      if (onboardRes.ok) {
        assert.equal(onboardRes.data.scheduleKey, "acct-billing:acct-42");
      }

      const schedHandle = engine.schedules["account-billing"].get({
        accountId: "acct-42",
      });
      const initialRow = await schedHandle.fetchRow();
      assert.equal(initialRow?.status, "active");
      assert.equal(initialRow?.expression, "0 6 * * *");
      assert.equal(initialRow?.timezone, "UTC");
      assert.ok(initialRow?.nextTickAt instanceof Date);
      assert.ok(initialRow!.nextTickAt!.getTime() > Date.now() - 1000);

      // Backdate `next_tick_at` to the most recent past 06:00 UTC slot so exactly ONE tick is due!
      const schedTables = scheduleTableNames("account-billing");
      const nowUtc = new Date();
      const candidateSlot = new Date(
        Date.UTC(
          nowUtc.getUTCFullYear(),
          nowUtc.getUTCMonth(),
          nowUtc.getUTCDate(),
          6,
          0,
          0,
          0,
        ),
      );
      if (candidateSlot.getTime() > nowUtc.getTime() - 60_000) {
        candidateSlot.setUTCDate(candidateSlot.getUTCDate() - 1);
      }
      const nominalSlot = candidateSlot.toISOString();
      const expectedNextSlot = new Date(
        candidateSlot.getTime() + 86_400_000,
      ).toISOString();
      await db.query(
        `UPDATE "s5_schedules"."${schedTables.live}"
         SET next_tick_at = $1::timestamptz
         WHERE idempotency_key = $2`,
        [nominalSlot, "acct-billing:acct-42"],
      );

      // Wait for target `billing-run` workflow to complete for that exact nominal slot!
      const billingHandle = engine.workflows.billingRun.get({
        accountId: "acct-42",
        periodIso: nominalSlot,
      });
      await waitForCondition(async () => {
        const row = await billingHandle.fetchRow({ fields: { status: true } });
        return row?.status === "completed";
      });
      const billingResult = await billingHandle.wait();
      assert.equal(billingResult.ok, true);
      if (billingResult.ok) {
        assert.equal(
          billingResult.data.invoiceId,
          `inv:acct-42:0:${nominalSlot}`,
        );
      }

      // Schedule row advanced `lastTickAt` and `nextTickAt` cleanly
      const afterTickRow = await schedHandle.fetchRow();
      assert.equal(afterTickRow?.lastTickAt?.toISOString(), nominalSlot);
      assert.equal(
        afterTickRow?.nextTickAt?.toISOString(),
        expectedNextSlot,
      );

      // Pause -> backdate -> must NOT fire while paused!
      assert.deepEqual(await schedHandle.pause(), { status: "paused" });
      const pausedSlot = new Date(
        candidateSlot.getTime() - 86_400_000,
      ).toISOString();
      await db.query(
        `UPDATE "s5_schedules"."${schedTables.live}"
         SET next_tick_at = $1::timestamptz
         WHERE idempotency_key = $2`,
        [pausedSlot, "acct-billing:acct-42"],
      );
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        await engine.workflows.billingRun
          .get({ accountId: "acct-42", periodIso: pausedSlot })
          .fetchRow(),
        undefined,
      );

      // Resume -> recomputes future `nextTickAt` (does not fire stale paused slot)
      assert.deepEqual(await schedHandle.resume(), { status: "active" });
      const resumedRow = await schedHandle.fetchRow();
      assert.equal(resumedRow?.status, "active");
      assert.ok(
        resumedRow?.nextTickAt &&
          resumedRow.nextTickAt.getTime() > Date.now(),
      );

      // Delete -> archives cleanly
      assert.deepEqual(await schedHandle.delete(), { status: "deleted" });
      const deletedRow = await schedHandle.fetchRow();
      assert.equal(deletedRow?.status, "deleted");

      // B. In-body `ctx.ticks` with deterministic replay across passivation
      const resumeAt = new Date(Date.now() - 20 * 60_000);
      // Align resumeAt to an exact 5-minute mark so expected tick timestamps are trivial to verify
      const alignedResumeMs =
        Math.floor(resumeAt.getTime() / (5 * 60_000)) * (5 * 60_000);
      const alignedResume = new Date(alignedResumeMs);

      const pollRes = await engine.workflows.tickPollerWf.execute(
        { key: "poll-1", resumeAtIso: alignedResume.toISOString() },
        { metadata: undefined },
      );
      assert.equal(pollRes.ok, true);
      if (pollRes.ok) {
        assert.equal(pollRes.data.ticks.length, 3);
        assert.equal(pollRes.data.ticks[0]!.index, 0);
        assert.equal(
          pollRes.data.ticks[0]!.scheduledAtIso,
          new Date(alignedResumeMs + 5 * 60_000).toISOString(),
        );
        assert.equal(pollRes.data.ticks[0]!.secondsUntilNext, 300);
        assert.equal(pollRes.data.ticks[1]!.index, 1);
        assert.equal(
          pollRes.data.ticks[1]!.scheduledAtIso,
          new Date(alignedResumeMs + 10 * 60_000).toISOString(),
        );
        assert.equal(pollRes.data.ticks[2]!.index, 2);
        assert.equal(
          pollRes.data.ticks[2]!.scheduledAtIso,
          new Date(alignedResumeMs + 15 * 60_000).toISOString(),
        );
      }
      // Step ran exactly 3 times (ticks 0 and 1 replayed from history after passivation!)
      assert.equal(tickStepExecutions, 3);
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });
});
