import type { ToolResultPart } from "ai";

type JsonValue = Extract<ToolResultPart["output"], { type: "json" }>["value"];

// Leave evidence at both ends even when the rest of the exchange still exceeds the budget.
const MIN_EDGE = 16;
const OMITTED = "\n[... middle omitted ...]\n";
const jsonBytes = (value: JsonValue) => Buffer.byteLength(JSON.stringify(value));

/** Keep whole Unicode characters at both ends, including when the cut falls inside a surrogate pair. */
function excerpt(text: string, targetBytes: number): string {
  if (text.length <= 2 * MIN_EDGE) return text;
  const cut = (edge: number) => {
    let end = edge;
    let start = text.length - edge;
    if (text.codePointAt(end - 1)! > 0xffff) end++;
    if (text.codePointAt(start - 1)! > 0xffff) start--;
    return text.slice(0, end) + OMITTED + text.slice(start);
  };

  // JSON encoding charges extra bytes for non-ASCII text, quotes and control characters.
  // Search within the target so a multi-megabyte result needs only short candidate previews.
  let best = cut(MIN_EDGE);
  let low = MIN_EDGE + 1;
  let high = Math.min(Math.floor((text.length - 1) / 2), Math.floor(targetBytes / 2));
  while (low <= high) {
    const edge = Math.floor((low + high) / 2);
    const candidate = cut(edge);
    if (jsonBytes(candidate) <= targetBytes) {
      best = candidate;
      low = edge + 1;
    } else {
      high = edge - 1;
    }
  }
  return best;
}

function previewJson(value: JsonValue, bytesToSave: number): JsonValue {
  if (value === null || typeof value !== "object") return value;
  const serialized = JSON.stringify(value);
  const originalBytes = Buffer.byteLength(serialized);
  const targetBytes = originalBytes - bytesToSave;
  let best = value;
  let bestBytes = originalBytes;
  const statusFields: Record<string, JsonValue> = {};
  if (!Array.isArray(value)) {
    // Common results such as fetched pages can keep their schema, URL and status intact.
    const fields = Object.entries(value);
    for (const [key, field] of fields) {
      if (["ok", "isError", "success", "status", "exitCode"].includes(key) &&
          (typeof field === "boolean" || typeof field === "number" || (typeof field === "string" && field.length <= 128))) {
        statusFields[key] = field;
      }
    }
    const strings = fields.filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].length > 2 * MIN_EDGE && !Object.hasOwn(statusFields, entry[0]))
      .sort((a, b) => b[1].length - a[1].length);
    let copy: Record<string, JsonValue | undefined> | undefined;
    for (const [key, text] of strings) {
      const before = jsonBytes(text);
      const preview = excerpt(text, before - (bestBytes - targetBytes));
      const saved = before - jsonBytes(preview);
      if (saved <= 0) continue;
      copy ??= Object.fromEntries(fields);
      copy[key] = preview;
      best = copy;
      bestBytes -= saved;
      if (bestBytes <= targetBytes) return best;
    }
  }
  // Deep objects and arrays get an explicitly labelled excerpt. No partial JSON is presented as a parsed result.
  const wrapperBytes = jsonBytes({ ...statusFields, jsonExcerpt: "" }) - jsonBytes("");
  const fallback = { ...statusFields, jsonExcerpt: excerpt(serialized, targetBytes - wrapperBytes) };
  return jsonBytes(fallback) < bestBytes ? fallback : best;
}

/** Project only the provider-facing output. A result with no removable bytes keeps its identity. */
export function previewToolResult(part: ToolResultPart, bytesToSave: number): ToolResultPart {
  const { output } = part;
  if (!(bytesToSave > 0) || !output) return part;
  const shorten = (text: string) => {
    if (text.length <= 2 * MIN_EDGE || bytesToSave <= 0) return text;
    const originalBytes = jsonBytes(text);
    const preview = excerpt(text, originalBytes - bytesToSave);
    const saved = originalBytes - jsonBytes(preview);
    if (saved <= 0) return text;
    bytesToSave -= saved;
    return preview;
  };
  if (output.type === "content") {
    let changed = false;
    const value = output.value.map(block => {
      if (block.type !== "text") return block;
      const text = shorten(block.text);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    return changed ? { ...part, output: { ...output, value } } : part;
  }
  if (output.type === "text" || output.type === "error-text") {
    const value = shorten(output.value);
    return value === output.value ? part : { ...part, output: { ...output, value } };
  }
  if (output.type === "json" || output.type === "error-json") {
    const value = typeof output.value === "string" ? shorten(output.value) : previewJson(output.value, bytesToSave);
    return value === output.value ? part : { ...part, output: { ...output, value } };
  }
  return part;
}
