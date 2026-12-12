import { z } from "zod";
import { defineStep, defineWorkflow } from "../workflow";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity } from "./test-identity";

type IsAny<T> = 0 extends 1 & T ? true : false;

// =============================================================================
// SCHEMA-BACKED STEP DEFINITION
//
// Per REFACTOR.MD Part 18, every step has an `args` schema and a `result`
// schema. The `execute` callback receives the *decoded* args
// (`InferOutput<TArgs>`); the call site accepts the *encoded* args
// (`InferInput<TArgs>`).
// =============================================================================

const SerializableStepArgs = z.object({
  destination: z.string(),
  passengerId: z.string(),
  requestedAt: z.coerce.date(),
});

const SerializableStepResult = z.object({
  confirmationId: z.string(),
  bookedAt: z.coerce.date(),
});

const bookSerializableFlight = defineStep({
  name: "bookSerializableFlight",
  args: SerializableStepArgs,
  result: SerializableStepResult,
  async execute(ctx) {
    type _ExecuteArgsNoAny = Assert<IsAny<typeof ctx.args> extends false ? true : false>;
    type _ExecuteArgsAreDecoded = Assert<
      IsEqual<
        typeof ctx.args,
        {
          destination: string;
          passengerId: string;
          requestedAt: Date;
        }
      >
    >;

    return {
      confirmationId: `${ctx.args.destination}:${ctx.args.passengerId}`,
      bookedAt: new Date(),
    };
  },
});

// =============================================================================
// OLD SHAPES REJECTED
// =============================================================================

defineStep({
  name: "oldShapeRejected",
  args: z.object({ id: z.string() }),
  result: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
  // @ts-expect-error `schema` was renamed to `result`
  schema: z.object({ ok: z.boolean() }),
});

// @ts-expect-error `args` is required so invocation input is persistable
defineStep({
  name: "argsRequired",
  result: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});

// =============================================================================
// CALL-SITE INPUT/OUTPUT DISCIPLINE
//
// - Call sites accept `InferInput<TArgs>` (encoded).
// - `await` resolves to `InferOutput<TResult>` (decoded).
// - Positional call sites are rejected.
// - Missing required props are rejected.
// =============================================================================

export const serializableStepArgsAcceptanceWorkflow = defineWorkflow({
  name: "serializableStepArgsAcceptance",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  steps: { bookSerializableFlight },
  result: z.object({ confirmationId: z.string(), bookedAt: z.coerce.date() }),
  async execute(ctx) {
    const booking = await ctx.steps.bookSerializableFlight({
      destination: "Paris",
      passengerId: "p-123",
      requestedAt: "2027-01-01T00:00:00.000Z",
    });

    type _BookingNoAny = Assert<IsAny<typeof booking> extends false ? true : false>;
    type _BookingDecoded = Assert<
      IsEqual<typeof booking, { confirmationId: string; bookedAt: Date }>
    >;

    // @ts-expect-error positional step args are no longer accepted
    await ctx.steps.bookSerializableFlight("Paris", "p-123");

    await ctx.steps.bookSerializableFlight({
      destination: "Paris",
      passengerId: "p-123",
      // @ts-expect-error call sites accept encoded input, not arbitrary decoded-only values
      requestedAt: { not: "serializable" },
    });

    // @ts-expect-error missing required serialized step arg
    await ctx.steps.bookSerializableFlight({
      destination: "Paris",
      requestedAt: "2027-01-01T00:00:00.000Z",
    });

    return booking;
  },
});

// =============================================================================
// DEFINITION RETAINS THE ARGS/RESULT SCHEMAS FOR INTROSPECTION
// =============================================================================

type _DefinitionStoresArgsSchema = Assert<
  typeof bookSerializableFlight extends {
    readonly args: typeof SerializableStepArgs;
    readonly result: typeof SerializableStepResult;
  }
    ? true
    : false
>;

// =============================================================================
// NON-JSON SCHEMA OUTPUTS REJECTED (#21b)
// =============================================================================

defineStep({
  name: "bigintArgsRejected",
  // @ts-expect-error bigint output is not JSON-serializable
  args: z.object({ id: z.bigint() }),
  result: z.void(),
  async execute() {},
});

defineStep({
  name: "mapResultRejected",
  args: z.undefined(),
  // @ts-expect-error Map output is not JSON-serializable
  result: z.map(z.string(), z.string()),
  async execute() {
    return new Map();
  },
});

defineWorkflow({
  name: "setArgsWorkflowRejected",
  // @ts-expect-error Set output is not JSON-serializable
  args: z.set(z.string()),
  metadata: z.undefined(),
  result: z.void(),
  async execute() {},
});
