import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { stripHidden } from "./hygiene";
import type { McpToolDef } from "./kinds";

function safeProperties(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([key, child]) =>
    !["__proto__", "constructor", "prototype"].includes(key) && safeProperties(child));
}

type Schema = McpToolDef["inputSchema"];
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Whether a subschema applied to the same arguments accepts fields the top level doesn't declare. */
function declaresOtherFields(schema: unknown, known: Set<string>): boolean {
  if (!isObject(schema)) return false;
  if (["$ref", "$dynamicRef", "$recursiveRef", "patternProperties"].some((key) => schema[key] !== undefined)) return true;
  for (const key of ["additionalProperties", "unevaluatedProperties"]) if (schema[key] !== undefined && schema[key] !== false) return true;
  if (isObject(schema.properties) && Object.keys(schema.properties).some((name) => !known.has(name))) return true;
  return subschemas(schema).some((child) => declaresOtherFields(child, known));
}

function subschemas(schema: Record<string, unknown>): unknown[] {
  return [
    ...["anyOf", "oneOf", "allOf"].flatMap((key) => (Array.isArray(schema[key]) ? schema[key] : [])),
    ...["if", "then", "else"].map((key) => schema[key]),
    ...["dependentSchemas", "dependencies"].flatMap((key) => (isObject(schema[key]) ? Object.values(schema[key]) : [])),
  ];
}

/**
 * True when the server accepts fields its top-level `properties` don't list: free-form arguments, or fields declared
 * in a branch or behind a reference. additionalProperties only sees its own level, so closing such a schema would
 * reject valid calls.
 */
export function acceptsUnlistedArguments(schema: Schema): boolean {
  const { additionalProperties, unevaluatedProperties } = schema as Record<string, unknown>;
  if (additionalProperties !== undefined) return additionalProperties !== false;
  if (unevaluatedProperties !== undefined && unevaluatedProperties !== false) return true;
  if (["$ref", "$dynamicRef", "$recursiveRef"].some((key) => (schema as Record<string, unknown>)[key] !== undefined)) return true;
  const known = new Set(Object.keys(schema.properties ?? {}));
  return subschemas(schema).some((child) => declaresOtherFields(child, known));
}

/**
 * The input schema the model sees and calls are checked against. Undeclared fields are refused unless the server's
 * own schema allows them; service bots always get the closed form (publication refuses schemas it would break).
 */
export function mcpInputSchema(def: Pick<McpToolDef, "inputSchema">, service = false): Schema {
  // Property descriptions reach the model too: clean the whole schema, not only the tool description.
  const schema = JSON.parse(stripHidden(JSON.stringify(def.inputSchema))) as Schema;
  return { ...schema, properties: schema.properties ?? {},
    ...(service || !acceptsUnlistedArguments(schema) ? { additionalProperties: false } : {}) };
}

/**
 * Servers written in other languages escape more characters than JavaScript's u flag allows, so retry without it.
 * There an unknown letter escape such as \A silently means the letter itself; that pattern would reject every call.
 */
const lenientRegExp = Object.assign((pattern: string, flags: string) => {
  try { return new RegExp(pattern, flags); }
  catch (error) {
    for (const [, escaped] of pattern.matchAll(/\\([\s\S])/g))
      if (/[A-Za-z]/.test(escaped) && !/[bBcdDfnrsStuvwWx]/.test(escaped)) throw error;
    return new RegExp(pattern);
  }
}, { code: "new RegExp" });

/**
 * Compile locally: no remote references, coercion, defaults, property removal, or data in errors. Throws for a schema
 * it can't check. Service bots accept only draft-07 and 2020-12 in Ajv's strict mode.
 */
export function mcpInputValidator(schema: Schema, service = false) {
  const { $schema, ...undeclared } = schema as Schema & { $schema?: unknown };
  const dialect = String($schema ?? "");
  // A turn-local compiler avoids registering unbounded fresh schema objects or colliding $ids.
  const Compiler = dialect.includes("2020-12") ? Ajv2020 : !service && dialect.includes("2019-09") ? Ajv2019 : Ajv;
  const ajv = addFormats(new Compiler({ strict: service, allErrors: false, ownProperties: true,
    coerceTypes: false, useDefaults: false, removeAdditional: false, ...(service ? {} : { code: { regExp: lenientRegExp } }) }));
  // Ajv refuses a $schema it has no meta-schema for (draft-04, draft-06, https draft-07), though the keywords are the same;
  // keywords whose meaning did change, such as draft-04's boolean exclusiveMinimum, still fail to compile.
  const validate = ajv.compile(service ? schema : (undeclared as Schema));
  return (input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input) || !safeProperties(input) || !validate(input))
      throw new Error("Tool arguments do not match the reviewed input schema.");
  };
}

/** Names of the tools bots can't be offered, because their input schema can't be checked. */
export function unsupportedMcpTools(defs: McpToolDef[]): string[] {
  return defs.filter((def) => {
    try { mcpInputValidator(mcpInputSchema(def)); return false; } catch { return true; }
  }).map((def) => def.name);
}
