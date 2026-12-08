# Streams

**Streams** are named, schema-typed, append-only logs scoped to a single workflow (or step compensation block) instance. Inside the body, `ctx.streams.<name>.write(record)` buffers a record and returns its zero-based numeric offset synchronously; outside, callers holding a handle read records by offset.

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const trainingRun = defineWorkflow({
  name: "training-run",
  args: z.object({ runId: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ runId: z.string() }),
    deriveIdentity: ({ args }) => ({ runId: args.runId }),
    deriveIdempotencyKey: (id) => `train:${id.runId}`,
  },
  streams: {
    metrics: z.object({ step: z.number(), loss: z.number() }),
  },
  async execute(ctx) {
    const firstOffset = ctx.streams.metrics.write({ step: 0, loss: 1.42 });
    ctx.logger.info("wrote initial metric", { firstOffset });
  },
});
```

## Reading from an external handle

### Watch reads (`read` — unbound `client.*` handles only)

`handle.streams.<name>.read(offset, { signal? })` waits until `offset` is committed, or resolves immediately if the instance is already terminal without writing `offset`:

```typescript
const run = client.workflows.trainingRun.get({ runId: "run-1" });

for (let offset = 0; ; offset++) {
  const res = await run.streams.metrics.read(offset, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    // res.status === "never" (instance terminal) or "not_found" (no instance row)
    break;
  }
  renderMetric(res.offset, res.data);
}
```

### Snapshot reads (`readNowait` — available on both `client.*` and `s.*`)

`handle.streams.<name>.readNowait(offset)` performs a non-blocking read:

```typescript
const snap = await run.streams.metrics.readNowait(0);
if (snap.ok) {
  console.log(snap.offset, snap.data);
}
```

Step compensation blocks declare their own streams under `defineStep.compensation.streams`, readable via `compHandle.streams.<name>`.

## Reference

| Method | Modes | Outcomes |
| --- | --- | --- |
| `read(offset, { signal? })` | Unbound `client.*` | `{ ok: true, status: "read", data, offset }`, `{ ok: false, status: "never" }`, `{ ok: false, status: "not_found" }` |
| `readNowait(offset)` | Unbound `client.*` & session `s.*` | `{ ok: true, status: "read", data, offset }`, `{ ok: false, status: "not_set" }`, `{ ok: false, status: "never" }`, `{ ok: false, status: "not_found" }` |

- `"not_set"` — the workflow instance is active, and `offset` has not been written yet.
- `"never"` — the workflow instance has reached a terminal state without writing `offset`.
- `"not_found"` — no workflow instance row exists for the handle's identity.
