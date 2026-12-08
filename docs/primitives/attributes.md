# Attributes

An **attribute** is a named, schema-typed, last-write-wins value bound to a workflow (or step compensation block) instance. Inside the body, `ctx.attributes.<name>.set(value)` overwrites the current value and increments its monotonic `version`; outside, observers read a snapshot or long-poll for versions newer than one they already saw.

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const indexingRun = defineWorkflow({
  name: "indexing-run",
  args: z.object({ jobId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ indexed: z.number() }),
  identity: {
    schema: z.object({ jobId: z.string() }),
    deriveIdentity: ({ args }) => ({ jobId: args.jobId }),
    deriveIdempotencyKey: (id) => `index:${id.jobId}`,
  },
  attributes: {
    progress: z.object({
      percent: z.number(),
      phase: z.enum(["queued", "running", "done"]),
    }),
  },
  async execute(ctx) {
    ctx.attributes.progress.set({ percent: 0, phase: "queued" });
    ctx.attributes.progress.set({ percent: 50, phase: "running" });
    ctx.attributes.progress.set({ percent: 100, phase: "done" });
    return { indexed: 1000 };
  },
});
```

## Reading from an external handle

### Snapshot (`getNowait` — available on both `client.*` and `s.*`)

```typescript
const handle = client.workflows.indexingRun.get({ jobId: "job-1" });
const snap = await handle.attributes.progress.getNowait();

if (snap.ok) {
  console.log(snap.version, snap.value.percent, snap.value.phase);
}
```

### Watch / long-poll (`get` — unbound `client.*` handles only)

Pass `afterVersion` to block until a strictly newer version is committed (or omit `afterVersion` to wait until the first value is set):

```typescript
let afterVersion: number | undefined;

for (;;) {
  const next = await handle.attributes.progress.get({
    afterVersion,
    signal: AbortSignal.timeout(30_000),
  });
  if (!next.ok) {
    // next.status === "never" (instance terminal, no newer version will arrive) or "not_found"
    break;
  }
  renderProgress(next.value);
  afterVersion = next.version;
}
```

Step compensation blocks can also declare per-instance `attributes` under `defineStep.compensation.attributes`, exposed on `compHandle.attributes.<name>`.

## Reference

| Method | Modes | Outcomes |
| --- | --- | --- |
| `get({ afterVersion?, signal? })` | Unbound `client.*` | `{ ok: true, status: "ok", value, version }`, `{ ok: false, status: "never" }`, `{ ok: false, status: "not_found" }` |
| `getNowait()` | Unbound `client.*` & session `s.*` | `{ ok: true, status: "ok", value, version }`, `{ ok: false, status: "not_set" }`, `{ ok: false, status: "never" }`, `{ ok: false, status: "not_found" }` |
