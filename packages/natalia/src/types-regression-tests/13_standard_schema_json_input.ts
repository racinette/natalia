import { z } from "zod";
import type {
  AttributeDefinitions,
  ChannelDefinitions,
  JsonInput,
  JsonInputObject,
  JsonObjectSchemaConstraint,
  JsonSchemaConstraint,
  SchemaInput,
  SchemaOutput,
  StreamDefinitions,
  ZodSchema,
} from "../types";
import type { Assert, IsEqual } from "./type-assertions";

// =============================================================================
// ZOD V4 CODECS × JSON — compile-time regression
//
// Persisted / cross-boundary Zod v4 schemas constrain the wire (`Input`) side
// to `JsonInput | void` (`JsonSchemaConstraint`) or
// `JsonInputObject | void | undefined` (`JsonObjectSchemaConstraint`), while
// allowing arbitrary decoded (`Output`) types through bidirectional `z.codec()`.
// =============================================================================

// -----------------------------------------------------------------------------
// 1. JsonInput — structural sanity
// -----------------------------------------------------------------------------

type JsonScalar = string | number | boolean | null;
type _JsonScalar = Assert<JsonScalar extends JsonInput ? true : false>;

type _JsonNestedObject = Assert<
  { readonly nested: { readonly x: string } } extends JsonInput ? true : false
>;

type _JsonTupleLike = Assert<readonly [1, "a", false] extends JsonInput ? true : false>;

type _BigintNotJsonInput = Assert<bigint extends JsonInput ? false : true>;
type _MapNotJsonInput = Assert<Map<string, string> extends JsonInput ? false : true>;
type _FnNotJsonInput = Assert<(() => void) extends JsonInput ? false : true>;
type _SymbolNotJsonInput = Assert<symbol extends JsonInput ? false : true>;
type _DateNotJsonInput = Assert<Date extends JsonInput ? false : true>;

// -----------------------------------------------------------------------------
// 2. JsonInputObject — metadata-shaped JSON object
// -----------------------------------------------------------------------------

type _PlainMeta = Assert<
  { readonly region: string; readonly count: number } extends JsonInputObject
    ? true
    : false
>;

type _MetaRejectsBigintField = Assert<
  { readonly id: bigint } extends JsonInputObject ? false : true
>;

// -----------------------------------------------------------------------------
// 3. Primitive plane — channels, streams, attributes
// -----------------------------------------------------------------------------

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const bigintCodec = z.codec(z.string(), z.bigint(), {
  decode: (s) => BigInt(s),
  encode: (n) => n.toString(),
});

const mapCodec = z.codec(
  z.array(z.tuple([z.string(), z.string()])),
  z.map(z.string(), z.string()),
  {
    decode: (entries) => new Map(entries),
    encode: (m) => [...m.entries()],
  },
);

const setCodec = z.codec(z.array(z.string()), z.set(z.string()), {
  decode: (items) => new Set(items),
  encode: (s) => [...s],
});

const _channelOk: ChannelDefinitions = {
  ping: z.object({ msg: z.string(), n: z.number().optional() }),
  dated: z.object({ at: isoDateCodec }),
  big: bigintCodec,
};

const _streamOk: StreamDefinitions = {
  tail: z.object({ seq: z.number(), body: z.string() }),
  entries: mapCodec,
};

const _attrOk: AttributeDefinitions = {
  revision: z.object({ version: z.number(), label: z.string() }),
  tags: setCodec,
};

const _channelRejectsDate: ChannelDefinitions = {
  // @ts-expect-error plain z.date() wire input is Date, not JsonInput
  bad: z.date(),
};

const _channelRejectsCoerceDate: ChannelDefinitions = {
  // @ts-expect-error z.coerce.date() wire input is unknown, not JsonInput
  bad: z.object({ at: z.coerce.date() }),
};

const _channelRejectsBigint: ChannelDefinitions = {
  // @ts-expect-error bigint wire input is not JsonInput
  bad: z.object({ id: z.bigint() }),
};

const _streamRejectsMap: StreamDefinitions = {
  // @ts-expect-error Map wire input is not JsonInput
  bad: z.object({ m: z.map(z.string(), z.string()) }),
};

const _attrRejectsDate: AttributeDefinitions = {
  // @ts-expect-error plain z.date() is not JsonInput
  bad: z.date(),
};

type _ChannelMapVariance = Assert<
  Record<string, ZodSchema<unknown, JsonInput | void>> extends ChannelDefinitions
    ? true
    : false
>;

// -----------------------------------------------------------------------------
// 4. Workflow metadata — JsonObjectSchemaConstraint
// -----------------------------------------------------------------------------

const _metadataOk: JsonObjectSchemaConstraint = z.object({
  tenant: z.string(),
  tier: z.enum(["free", "paid"]),
  expiresAt: isoDateCodec.optional(),
});

const _metadataUndefinedOk: JsonObjectSchemaConstraint = z.undefined();
const _metadataVoidOk: JsonObjectSchemaConstraint = z.void();

// @ts-expect-error metadata wire input must be JsonInputObject | void | undefined, not a string root
const _metadataRejectsScalarRoot: JsonObjectSchemaConstraint = z.string();

// @ts-expect-error object field trace uses bigint, which is not JsonInput
const _metadataRejectsBigintField: JsonObjectSchemaConstraint = z.object({
  trace: z.bigint(),
});

// -----------------------------------------------------------------------------
// 5. SchemaInput / SchemaOutput on bidirectional codecs
// -----------------------------------------------------------------------------

const codecObject = z.object({ at: isoDateCodec, count: bigintCodec });

type _CodecWireInput = Assert<
  IsEqual<SchemaInput<typeof codecObject>, { at: string; count: string }>
>;

type _CodecDecodedOutput = Assert<
  IsEqual<SchemaOutput<typeof codecObject>, { at: Date; count: bigint }>
>;

// -----------------------------------------------------------------------------
// 6. Positive & negative JsonSchemaConstraint checks
// -----------------------------------------------------------------------------

const _zodRecordChannel: ChannelDefinitions = {
  row: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
};

const _jsonValueOk: JsonSchemaConstraint = z.json();
const _dateCodecOk: JsonSchemaConstraint = z.object({ at: isoDateCodec });
const _bigintCodecOk: JsonSchemaConstraint = bigintCodec;
const _mapCodecOk: JsonSchemaConstraint = mapCodec;
const _setCodecOk: JsonSchemaConstraint = setCodec;

// @ts-expect-error z.coerce.date() violates JsonSchemaConstraint (unknown wire input)
const _coerceDateSchemaBad: JsonSchemaConstraint = z.object({ at: z.coerce.date() });

// @ts-expect-error plain z.bigint() violates JsonSchemaConstraint
const _bigintSchemaBad: JsonSchemaConstraint = z.object({ id: z.bigint() });

// @ts-expect-error plain z.set() violates JsonSchemaConstraint
const _setSchemaBad: JsonSchemaConstraint = z.set(z.string());

// @ts-expect-error plain z.unknown() violates JsonSchemaConstraint
const _unknownSchemaBad: JsonSchemaConstraint = z.unknown();

void (
  _jsonValueOk &&
  _dateCodecOk &&
  _bigintCodecOk &&
  _mapCodecOk &&
  _setCodecOk &&
  _coerceDateSchemaBad &&
  _bigintSchemaBad &&
  _setSchemaBad &&
  _unknownSchemaBad &&
  _channelOk &&
  _streamOk &&
  _attrOk &&
  _metadataOk &&
  _metadataUndefinedOk &&
  _metadataVoidOk &&
  _zodRecordChannel &&
  codecObject &&
  _channelRejectsDate &&
  _channelRejectsCoerceDate &&
  _channelRejectsBigint &&
  _streamRejectsMap &&
  _attrRejectsDate &&
  _metadataRejectsScalarRoot &&
  _metadataRejectsBigintField
);
