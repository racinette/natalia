# natalia

Core type-safe durable workflow engine for TypeScript and Node.js.

Zero runtime dependencies. Accepts any [Standard Schema v1](https://standardschema.dev/) schema library (Zod, Valibot, ArkType, etc.).

## Installation

```bash
pnpm add natalia natalia-postgres pg
```

For unit testing or in-memory execution only:

```bash
pnpm add natalia
```

## Entry points

| Subpath | Contents |
| --- | --- |
| `natalia` | Definition helpers (`defineWorkflow`, `defineStep`, `defineRequest`, `defineQueue`, `defineTopic`, `defineSchedule`, interfaces/headers), `WorkflowEngine`, `createWorkflowClient`, `ensureClientSchema`, and error classes. |
| `natalia/search` | Typed query predicates (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in_`, `notIn`, `contains`, `and`, `or`, `not`, `some`, `every`, `isNull`, `isMissing`, `isNullish`) and sort helpers (`asc`, `desc`). |
| `natalia/testing` | `createTestHarness`, `createCompensationTestHarness`, `evaluateSchedule`, `VirtualClock`, and `createMemoryDriver`. |
| `natalia/driver` | `StorageBackend` protocol and shared helpers for custom storage driver authors. |

## Usage

```typescript
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "natalia";
import { createMemoryDriver } from "natalia/testing";
import { eq } from "natalia/search";

const greet = defineStep({
  name: "greet",
  args: z.object({ who: z.string() }),
  result: z.object({ greeting: z.string() }),
  async execute({ args }) {
    return { greeting: `Hello, ${args.who}!` };
  },
});

const greeter = defineWorkflow({
  name: "greeter",
  args: z.object({ id: z.string(), who: z.string() }),
  metadata: z.undefined(),
  result: z.object({ greeting: z.string() }),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `greeter:${id}`,
  },
  steps: { greet },
  async execute(ctx) {
    return ctx.steps.greet({ who: ctx.args.who });
  },
});

const engine = new WorkflowEngine({
  driver: createMemoryDriver(),
  workflows: { greeter },
});

await engine.start();
const result = await engine.workflows.greeter.execute(
  { id: "1", who: "world" },
  { metadata: undefined },
);
const completed = await engine.workflows.greeter.find((w) =>
  eq(w.status, "completed"),
);
await engine.shutdown();
```

## Documentation

Full guides and API documentation live in the repository [`docs/`](https://github.com/racinette/natalia/tree/main/docs).

## Requirements

- Node.js `>= 22.12`

## License

ISC
