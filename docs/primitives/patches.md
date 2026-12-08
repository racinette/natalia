# Patches

A **patch** is a named, replay-safe version gate declared on a workflow (`patches: { <name>: boolean }`) so you can evolve workflow code while existing instances are still running.

Inside `execute` (and inside `ctx.scope` callbacks), `ctx.patches.<name>` is a **synchronous `boolean` getter**:

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const checkout = defineWorkflow({
  name: "checkout",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `checkout:${id.orderId}`,
  },
  patches: {
    antifraudV2: true,
  },
  steps: { fraudCheckV1, fraudCheckV2 },
  async execute(ctx) {
    if (ctx.patches.antifraudV2) {
      await ctx.steps.fraudCheckV2({ orderId: ctx.args.orderId });
    } else {
      await ctx.steps.fraudCheckV1({ orderId: ctx.args.orderId });
    }
    return { ok: true };
  },
});
```

## Live and replay evaluation rules

`ctx.patches` properties are non-enumerable getters, so logging or spreading `ctx` never records accidental patch markers. On the first read of `ctx.patches.<name>` within an instance:

| Execution state | Value returned by `ctx.patches.<name>` | Persistence |
| --- | --- | --- |
| **Live run** (not yet recorded for `<name>`) | Current boolean from `patches.<name>` on the definition | Buffered `patch_check` marker committed with the next batch (first-read-wins for `<name>`). |
| **Replay with recorded marker** | Recorded boolean from the history marker | Reuses recorded decision regardless of current definition boolean. |
| **Replay past point with no marker** (instance ran past this point before the patch existed) | `false` | Takes the legacy `else` branch deterministically. |
| **Replay encountering a marker for a removed patch** | Ignored | History markers for deleted patch names are skipped safely. |

## Rollout lifecycle

1. **Introduce (`patches: { myChange: true }`)** — branch with `if (ctx.patches.myChange) { /* new */ } else { /* legacy */ }`. New instances record `true`; in-flight instances that already passed the check take `false`. If you need to roll back for new runs without breaking runs that already took `true`, flip `myChange: false`.
2. **Retire** — once no live workflow instances remain on the `false` path (including older live instances without the marker), delete `myChange` from `patches` and keep only the new branch body. Recorded markers for `myChange` in remaining histories are ignored on replay.
