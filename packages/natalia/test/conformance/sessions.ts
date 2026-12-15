import assert from "node:assert/strict";
import { z } from "zod";
import { SessionClosedError, WorkflowEngine, defineWorkflow } from "../../src";
import { eq } from "../../src/search";
import {
  NO_POLLING,
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

const taskWorkflow = defineWorkflow({
  name: "conf-sessions-task",
  args: z.object({ key: z.string(), wait: z.boolean() }),
  metadata: z.undefined(),
  result: z.object({ key: z.string(), note: z.string() }),
  identity: {
    schema: z.object({ key: z.string() }),
    deriveIdentity: ({ args }) => ({ key: args.key }),
    deriveIdempotencyKey: ({ key }) => `conf-sessions-task:${key}`,
  },
  channels: { go: z.object({ note: z.string() }) },
  async execute(ctx) {
    if (!ctx.args.wait) {
      return { key: ctx.args.key, note: "none" };
    }
    const message = await ctx.channels.go.receive();
    return { key: ctx.args.key, note: message.note };
  },
});

function createEngine(driver: ConformanceDriver) {
  return new WorkflowEngine({
    driver,
    workflows: { task: taskWorkflow },
    gcIntervalSeconds: null,
    polling: NO_POLLING,
  });
}
type Engine = ReturnType<typeof createEngine>;

async function withEngine(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
): Promise<void> {
  const engine = createEngine(driver);
  await engine.start();
  try {
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

/** Start a workflow that blocks on its `go` channel and wait until it runs. */
async function startWaiting(engine: Engine, key: string) {
  const { handle } = await engine.workflows.task.start(
    { key, wait: true },
    { metadata: undefined },
  );
  await eventually(async () => {
    const row = await handle.fetchRow({ fields: { status: true } });
    return row?.status === "running" ? true : undefined;
  });
  return handle;
}

async function statusOf(engine: Engine, key: string) {
  const row = await engine.workflows.task
    .get({ key })
    .fetchRow({ fields: { status: true } });
  return row?.status;
}

/** Bound a `wait` so a workflow that never settles fails the scenario fast. */
const bounded = () => ({ signal: AbortSignal.timeout(5000) });

/** `use` must fail with `SessionClosedError`, thrown or as a rejection. */
async function assertSessionClosed(use: () => unknown): Promise<void> {
  await assert.rejects(
    async () => {
      await use();
    },
    (error: unknown) => error instanceof SessionClosedError,
  );
}

class Abort extends Error {}

export function sessionScenarios(target: ConformanceTarget): void {
  scenarios(target, "Operator sessions", (scenario) => {
    scenario("a session resolves to the value its callback returns", async (driver) => {
      await withEngine(driver, async (engine) => {
        const value = await engine.session(async (s) => {
          const { created } = await s.workflows.task.start(
            { key: "ret", wait: true },
            { metadata: undefined },
          );
          return { created, answer: 42 };
        });
        assert.deepEqual(value, { created: true, answer: 42 });
      });
    });

    scenario("writes made in a session are all visible once it commits", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.session(async (s) => {
          await s.workflows.task.start({ key: "c1", wait: true }, { metadata: undefined });
          await s.workflows.task.start({ key: "c2", wait: true }, { metadata: undefined });
        });
        assert.equal(await engine.workflows.task.count(), 2);
        assert.notEqual(await statusOf(engine, "c1"), undefined);
        assert.notEqual(await statusOf(engine, "c2"), undefined);
      });
    });

    scenario("a workflow started in a committed session runs to completion", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.session(async (s) => {
          await s.workflows.task.start({ key: "run", wait: false }, { metadata: undefined });
        });
        assert.deepEqual(await engine.workflows.task.get({ key: "run" }).wait(bounded()), {
          ok: true,
          status: "completed",
          data: { key: "run", note: "none" },
        });
      });
    });

    scenario("reads inside a session see the session's own writes", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.session(async (s) => {
          assert.equal(await s.workflows.task.count(), 0);
          const { handle } = await s.workflows.task.start(
            { key: "own", wait: true },
            { metadata: undefined },
          );
          assert.equal(await s.workflows.task.count(), 1);
          const found = await s.workflows.task.find((w) => eq(w.args.key, "own"), {
            fields: { idempotencyKey: true },
          });
          assert.deepEqual(
            found.map((h) => h.row.idempotencyKey),
            ["conf-sessions-task:own"],
          );
          assert.notEqual(await handle.fetchRow(), undefined);
          assert.notEqual(
            await s.workflows.task.get({ key: "own" }).fetchRow(),
            undefined,
          );
        });
      });
    });

    scenario("starting the same identity twice in one session attaches to the first start", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.session(async (s) => {
          const first = await s.workflows.task.start({ key: "dup", wait: true }, { metadata: undefined });
          const second = await s.workflows.task.start({ key: "dup", wait: true }, { metadata: undefined });
          assert.equal(first.created, true);
          assert.equal(second.created, false);
          assert.equal(second.handle.id, first.handle.id);
        });
        assert.equal(await engine.workflows.task.count(), 1);
      });
    });

    scenario("a session start attaches to a workflow that already exists", async (driver) => {
      await withEngine(driver, async (engine) => {
        const existing = await startWaiting(engine, "pre");
        const attached = await engine.session((s) =>
          s.workflows.task.start({ key: "pre", wait: true }, { metadata: undefined }),
        );
        assert.equal(attached.created, false);
        assert.equal(attached.handle.id, existing.id);
        assert.equal(await engine.workflows.task.count(), 1);
      });
    });

    scenario("a session that throws rejects with the thrown error", async (driver) => {
      await withEngine(driver, async (engine) => {
        const failure = new Abort("conf-sessions abort");
        await assert.rejects(
          engine.session(async () => {
            throw failure;
          }),
          (error: unknown) => error === failure,
        );
      });
    });

    scenario("a session that throws rolls back every workflow it started", async (driver) => {
      await withEngine(driver, async (engine) => {
        await assert.rejects(
          engine.session(async (s) => {
            await s.workflows.task.start({ key: "r1", wait: false }, { metadata: undefined });
            await s.workflows.task.start({ key: "r2", wait: true }, { metadata: undefined });
            assert.equal(await s.workflows.task.count(), 2);
            throw new Abort();
          }),
          Abort,
        );
        assert.equal(await engine.workflows.task.count(), 0);
        assert.equal(await statusOf(engine, "r1"), undefined);
        assert.deepEqual(await engine.workflows.task.get({ key: "r1" }).wait(bounded()), {
          ok: false,
          status: "not_found",
        });
      });
    });

    scenario("an identity started in a rolled-back session can be started again", async (driver) => {
      await withEngine(driver, async (engine) => {
        await assert.rejects(
          engine.session(async (s) => {
            await s.workflows.task.start({ key: "again", wait: false }, { metadata: undefined });
            throw new Abort();
          }),
          Abort,
        );
        const { created, handle } = await engine.workflows.task.start(
          { key: "again", wait: false },
          { metadata: undefined },
        );
        assert.equal(created, true);
        assert.deepEqual(await handle.wait(bounded()), {
          ok: true,
          status: "completed",
          data: { key: "again", note: "none" },
        });
      });
    });

    scenario("a session that throws rolls back a termination", async (driver) => {
      await withEngine(driver, async (engine) => {
        const handle = await startWaiting(engine, "kill");
        await assert.rejects(
          engine.session(async (s) => {
            // The engine holds the waiting workflow, so the signal goes to its
            // inbox for the engine to apply once the session commits.
            const bound = s.workflows.task.get({ key: "kill" });
            assert.deepEqual(await bound.sigkill(), { status: "terminated" });
            throw new Abort();
          }),
          Abort,
        );
        assert.equal(await statusOf(engine, "kill"), "running");
        await handle.channels.go.send({ note: "alive" });
        assert.deepEqual(await handle.wait(bounded()), {
          ok: true,
          status: "completed",
          data: { key: "kill", note: "alive" },
        });
      });
    });

    scenario("a session that throws rolls back a channel send", async (driver) => {
      await withEngine(driver, async (engine) => {
        const handle = await startWaiting(engine, "send");
        await assert.rejects(
          engine.session(async (s) => {
            const sent = await s.workflows.task.get({ key: "send" }).channels.go.send({ note: "lost" });
            assert.deepEqual(sent, { ok: true, status: "sent" });
            throw new Abort();
          }),
          Abort,
        );
        assert.equal(await statusOf(engine, "send"), "running");
        // The workflow takes the first message it gets: the rolled-back one
        // must not be it.
        await handle.channels.go.send({ note: "kept" });
        assert.deepEqual(await handle.wait(bounded()), {
          ok: true,
          status: "completed",
          data: { key: "send", note: "kept" },
        });
      });
    });

    scenario("a rollback undoes the writes of the session but nothing committed before it", async (driver) => {
      await withEngine(driver, async (engine) => {
        await startWaiting(engine, "before");
        await assert.rejects(
          engine.session(async (s) => {
            await s.workflows.task.start({ key: "during", wait: true }, { metadata: undefined });
            await s.workflows.task.get({ key: "before" }).sigkill();
            throw new Abort();
          }),
          Abort,
        );
        assert.equal(await engine.workflows.task.count(), 1);
        assert.equal(await statusOf(engine, "before"), "running");
        assert.equal(await statusOf(engine, "during"), undefined);
      });
    });

    scenario("a channel send in a committed session reaches the workflow", async (driver) => {
      await withEngine(driver, async (engine) => {
        const handle = await startWaiting(engine, "deliver");
        await engine.session(async (s) => {
          await s.workflows.task.get({ key: "deliver" }).channels.go.send({ note: "from-session" });
        });
        assert.deepEqual(await handle.wait(bounded()), {
          ok: true,
          status: "completed",
          data: { key: "deliver", note: "from-session" },
        });
      });
    });

    scenario("a session can find workflows and act on each of them atomically", async (driver) => {
      await withEngine(driver, async (engine) => {
        await startWaiting(engine, "t1");
        await startWaiting(engine, "t2");
        const outcomes = await engine.session(async (s) => {
          const running = await s.workflows.task.find((w) => eq(w.status, "running"));
          return Promise.all(running.map((handle) => handle.sigkill()));
        });
        assert.deepEqual(outcomes, [{ status: "terminated" }, { status: "terminated" }]);
        // The engine holding a workflow applies its kill once the session commits.
        await eventually(async () =>
          (await engine.workflows.task.count((w) => eq(w.status, "terminated"))) === 2
            ? true
            : undefined,
        );
        assert.equal(await engine.workflows.task.count((w) => eq(w.status, "running")), 0);
      });
    });

    scenario("a session and its handles throw SessionClosedError after it commits", async (driver) => {
      await withEngine(driver, async (engine) => {
        const leaked = await engine.session(async (s) => {
          const { handle } = await s.workflows.task.start(
            { key: "leak", wait: true },
            { metadata: undefined },
          );
          return { s, handle };
        });
        await assertSessionClosed(() => leaked.s.raw);
        await assertSessionClosed(() => leaked.s.workflows.task.get({ key: "leak" }));
        await assertSessionClosed(() => leaked.s.workflows.task.count());
        await assertSessionClosed(() =>
          leaked.s.workflows.task.start({ key: "late", wait: true }, { metadata: undefined }),
        );
        await assertSessionClosed(() => leaked.handle.fetchRow());
        await assertSessionClosed(() => leaked.handle.sigkill());
        await assertSessionClosed(() => leaked.handle.channels.go.send({ note: "late" }));
        // Nothing leaked through: the workflow is untouched and `late` absent.
        assert.equal(await statusOf(engine, "late"), undefined);
        assert.notEqual(await statusOf(engine, "leak"), "terminated");
      });
    });

    scenario("a session and its handles throw SessionClosedError after it rolls back", async (driver) => {
      await withEngine(driver, async (engine) => {
        const leaked: { use?: () => Promise<unknown>; raw?: () => unknown } = {};
        await assert.rejects(
          engine.session(async (s) => {
            const { handle } = await s.workflows.task.start(
              { key: "leak", wait: true },
              { metadata: undefined },
            );
            leaked.use = () => handle.fetchRow();
            leaked.raw = () => s.raw;
            throw new Abort();
          }),
          Abort,
        );
        assert.ok(leaked.use && leaked.raw);
        await assertSessionClosed(leaked.use);
        await assertSessionClosed(leaked.raw);
      });
    });

    scenario("an engine-opened session reports its origin and atomic capability", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.session(async (s) => {
          assert.equal(s.origin, "engine");
          assert.equal(s.capabilities.atomic, true);
          assert.equal(typeof s.capabilities.isolated, "boolean");
          assert.notEqual(s.raw, undefined);
        });
      });
    });

    scenario("session-bound namespaces and handles do not expose watch methods", async (driver) => {
      await withEngine(driver, async (engine) => {
        await engine.session(async (s) => {
          assert.equal("execute" in s.workflows.task, false);
          const { handle } = await s.workflows.task.start(
            { key: "watch", wait: true },
            { metadata: undefined },
          );
          assert.equal("wait" in handle, false);
          assert.equal("wait" in s.workflows.task.get({ key: "watch" }), false);
        });
        assert.equal("execute" in engine.workflows.task, true);
        assert.equal("wait" in engine.workflows.task.get({ key: "watch" }), true);
      });
    });

    scenario("sessions run one after another on the same engine", async (driver) => {
      await withEngine(driver, async (engine) => {
        for (const key of ["s1", "s2", "s3"]) {
          await engine.session(async (s) => {
            await s.workflows.task.start({ key, wait: true }, { metadata: undefined });
          });
        }
        await assert.rejects(
          engine.session(async (s) => {
            await s.workflows.task.start({ key: "s4", wait: true }, { metadata: undefined });
            throw new Abort();
          }),
          Abort,
        );
        await engine.session(async (s) => {
          assert.equal(await s.workflows.task.count(), 3);
        });
      });
    });
  });
}
