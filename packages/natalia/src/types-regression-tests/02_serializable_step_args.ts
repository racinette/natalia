import { z } from "zod";
import { defineStep, defineWorkflow } from "../workflow";
import type { Assert, IsEqual } from "./type-assertions";
import { explicitKeyIdentity } from "./test-identity";

type IsAny<T> = 0 extends 1 & T ? true : false;

// =============================================================================
// SCHEMA-BACKED STEP DEFINITION
//
// Every step has an `args` schema and a `result` schema. Both call sites and
// `execute` callbacks work with decoded values (`SchemaOutput<S>`), while
// bidirectional codecs encode/decode to JSON (`SchemaInput<S>`) for storage.
// =============================================================================

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const SerializableStepArgs = z.object({
  destination: z.string(),
  passengerId: z.string(),
  requestedAt: isoDateCodec,
});

const SerializableStepResult = z.object({
  confirmationId: z.string(),
  bookedAt: isoDateCodec,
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
// - Call sites accept `SchemaOutput<TArgs>` (decoded).
// - `await` resolves to `SchemaOutput<TResult>` (decoded).
// - Positional call sites are rejected.
// - Missing required props are rejected.
// =============================================================================

export const serializableStepArgsAcceptanceWorkflow = defineWorkflow({
  name: "serializableStepArgsAcceptance",
  args: z.undefined(),
  metadata: z.undefined(),
  identity: explicitKeyIdentity,
  steps: { bookSerializableFlight },
  result: z.object({ confirmationId: z.string(), bookedAt: isoDateCodec }),
  async execute(ctx) {
    const booking = await ctx.steps.bookSerializableFlight({
      destination: "Paris",
      passengerId: "p-123",
      requestedAt: new Date("2027-01-01T00:00:00.000Z"),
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
      // @ts-expect-error call sites accept decoded Date, not raw wire ISO strings
      requestedAt: "2027-01-01T00:00:00.000Z",
    });

    await ctx.steps.bookSerializableFlight({
      destination: "Paris",
      passengerId: "p-123",
      // @ts-expect-error call sites reject arbitrary objects
      requestedAt: { not: "serializable" },
    });

    // @ts-expect-error missing required step arg
    await ctx.steps.bookSerializableFlight({
      destination: "Paris",
      requestedAt: new Date("2027-01-01T00:00:00.000Z"),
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
// NON-JSON WIRE SCHEMAS REJECTED, CODECS ACCEPTED
// =============================================================================

defineStep({
  name: "bigintArgsRejected",
  // @ts-expect-error plain z.bigint() is not JSON-serializable on the wire
  args: z.object({ id: z.bigint() }),
  result: z.void(),
  async execute() {},
});

defineStep({
  name: "coerceDateArgsRejected",
  // @ts-expect-error z.coerce.date() has unknown wire input; use z.codec()
  args: z.object({ at: z.coerce.date() }),
  result: z.void(),
  async execute() {},
});

defineStep({
  name: "plainDateArgsRejected",
  // @ts-expect-error plain z.date() is not JSON-serializable on the wire
  args: z.object({ at: z.date() }),
  result: z.void(),
  async execute() {},
});

defineStep({
  name: "mapResultRejected",
  args: z.undefined(),
  // @ts-expect-error plain z.map() is not JSON-serializable on the wire
  result: z.map(z.string(), z.string()),
  async execute() {
    return new Map();
  },
});

defineWorkflow({
  name: "setArgsWorkflowRejected",
  // @ts-expect-error plain z.set() is not JSON-serializable on the wire
  args: z.set(z.string()),
  metadata: z.undefined(),
  result: z.void(),
  async execute() {},
});

// Bidirectional codecs for bigint and Set ARE accepted because their wire side is JSON.
const bigintCodec = z.codec(z.string(), z.bigint(), {
  decode: (s) => BigInt(s),
  encode: (n) => n.toString(),
});

const stringSetCodec = z.codec(z.array(z.string()), z.set(z.string()), {
  decode: (arr) => new Set(arr),
  encode: (set) => [...set],
});

const _codecStepAccepted = defineStep({
  name: "codecStepAccepted",
  args: z.object({ id: bigintCodec }),
  result: stringSetCodec,
  async execute(ctx) {
    type _ArgIsBigint = Assert<IsEqual<typeof ctx.args, { id: bigint }>>;
    return new Set([ctx.args.id.toString()]);
  },
});
void _codecStepAccepted;
