import { asSchema, type Instructions, type ModelMessage } from "ai";

/** Conservative fallback for models whose context size has not been configured. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 16_384;
/** Reserved for generation when an app has no explicit maxTokens setting. */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 2_048;

/** Every message is a fixed string written for the person: it never carries prompt, tool or provider content. */
export class ContextBudgetError extends Error {
  readonly userFacing = true;
  constructor(message: string) {
    super(message);
    this.name = "ContextBudgetError";
  }
}

const STATIC_PROMPT_TOO_LARGE = "This model's instructions and tools exceed its configured context budget. Remove some tools or ask an admin to increase the model context window.";

export type ContextBudget = {
  inputBudgetTokens: number;
  outputReserveTokens: number;
  contextWindowTokens: number;
};

/**
 * This is deliberately a byte-based safety estimate, not a tokenizer. Text uses one token per UTF-8 byte plus
 * per-message framing, which is conservative for ordinary text but cannot promise provider-exact accounting.
 * Images with known inline bytes receive a large fixed allowance; unknown or remote multimodal data is rejected.
 */
export async function estimateModelContextTokens(messages: ModelMessage[], instructions: unknown, tools?: unknown, hermesAttachments = false): Promise<number> {
  let total = estimateText(typeof instructions === "string" ? instructions : stableJson(instructions)) + 512;
  if (tools !== undefined) total += await estimateToolDefinitions(tools) + 512;
  for (const message of messages) {
    total += 128;
    if ("providerOptions" in message && message.providerOptions) total += estimateText(stableJson(message.providerOptions));
    if (typeof message.content === "string") {
      total += estimateText(message.content);
      continue;
    }
    for (const part of message.content as unknown[]) total += estimatePart(part, hermesAttachments && message.role === "user");
  }
  return total;
}

/** Drops whole oldest user turns; the latest turn and every tool/approval exchange within a turn stay intact. */
export async function compactModelContext(
  messages: ModelMessage[],
  options: { inputBudgetTokens: number; instructions: Instructions | undefined; tools?: unknown; omittedTurnsBefore?: number; hermesAttachments?: boolean },
): Promise<{ messages: ModelMessage[]; omittedTurns: number; notice?: string; instructions: Instructions | undefined; estimatedInputTokens: number }> {
  const turns = splitTurns(messages);
  const omittedTurnsBefore = options.omittedTurnsBefore ?? 0;
  const buildPrompt = (omittedTurns: number) => instructionsWithContextNote(
    options.instructions,
    omittedTurns ? formatOmissionNotice(omittedTurns) : undefined,
  );
  if (!turns.length) {
    const instructions = buildPrompt(omittedTurnsBefore);
    const estimatedInputTokens = await estimateModelContextTokens([], instructions, options.tools);
    if (estimatedInputTokens > options.inputBudgetTokens) throw new ContextBudgetError(STATIC_PROMPT_TOO_LARGE);
    return { messages: [], omittedTurns: omittedTurnsBefore, instructions, estimatedInputTokens,
      ...(omittedTurnsBefore ? { notice: formatOmissionNotice(omittedTurnsBefore) } : {}) };
  }
  const retained = turns.slice();
  const omittedTurns = () => omittedTurnsBefore + turns.length - retained.length;
  const cost = async () => estimateModelContextTokens(retained.flat(), buildPrompt(omittedTurns()), options.tools, options.hermesAttachments);
  while (retained.length > 1 && await cost() > options.inputBudgetTokens) retained.shift();
  const estimatedInputTokens = await cost();
  if (estimatedInputTokens > options.inputBudgetTokens) {
    // Name the real cause when the tools and instructions alone don't fit: shortening the request can't help then.
    if (await estimateModelContextTokens([], buildPrompt(omittedTurns()), options.tools) > options.inputBudgetTokens)
      throw new ContextBudgetError(STATIC_PROMPT_TOO_LARGE);
    throw new ContextBudgetError("The latest turn is too large for this model's configured context budget. Shorten the request or increase the model context window.");
  }
  const totalOmittedTurns = omittedTurns();
  const instructions = buildPrompt(totalOmittedTurns);
  return {
    messages: retained.flat(),
    omittedTurns: totalOmittedTurns,
    instructions,
    estimatedInputTokens,
    ...(totalOmittedTurns ? { notice: formatOmissionNotice(totalOmittedTurns) } : {}),
  };
}

function instructionsWithContextNote(instructions: Instructions | undefined, notice?: string): Instructions | undefined {
  if (!notice) return instructions;
  const note = { role: "system" as const, content: `Context note: ${notice}` };
  if (Array.isArray(instructions)) return [...instructions, note];
  return instructions ? `${instructions}\n\n${note.content}` : note.content;
}

function formatOmissionNotice(omittedTurns: number): string {
  return `${omittedTurns} older conversation ${omittedTurns === 1 ? "turn was" : "turns were"} omitted to fit the configured model context budget. No summary was generated.`;
}

export function resolveContextBudget(contextWindowTokens?: number | null, maxOutputTokens?: number | null): ContextBudget {
  const outputReserve = maxOutputTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
  const contextWindow = contextWindowTokens ?? Math.max(DEFAULT_CONTEXT_WINDOW_TOKENS, outputReserve + 1_024);
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1 || !Number.isSafeInteger(outputReserve) || outputReserve < 1 || outputReserve >= contextWindow) {
    throw new ContextBudgetError("The model context window must be larger than its output token reserve.");
  }
  return { contextWindowTokens: contextWindow, outputReserveTokens: outputReserve, inputBudgetTokens: contextWindow - outputReserve };
}

function splitTurns(messages: ModelMessage[]): ModelMessage[][] {
  const turns: ModelMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user" && turns.at(-1)?.length) turns.push([]);
    if (!turns.length) turns.push([]);
    turns.at(-1)!.push(message);
  }
  return turns;
}

function estimatePart(value: unknown, hermesAttachment: boolean): number {
  if (!value || typeof value !== "object") throw new ContextBudgetError("Unknown model content cannot be safely budgeted.");
  const part = value as Record<string, unknown>;
  if (part.type === "text" && typeof part.text === "string") return estimateText(part.text) + estimateMetadata(part) + 8;
  if (part.type === "reasoning" && typeof part.text === "string") return estimateText(part.text) + estimateMetadata(part) + 8;
  if (part.type === "image") {
    const mediaType = typeof part.mediaType === "string" ? part.mediaType : undefined;
    const data = part.image ?? part.data;
    const inline = typeof data === "string" && /^(data:image\/[a-z0-9.+-]+;base64,|[A-Za-z0-9+/]+={0,2}$)/i.test(data);
    const bytes = data instanceof Uint8Array;
    if (!mediaType?.startsWith("image/") || (!inline && !bytes)) throw new ContextBudgetError("Unknown or remote multimodal content cannot be safely budgeted.");
    const byteLength = typeof data === "string" ? data.slice(data.indexOf(",") + 1).length * 3 / 4 : (data as Uint8Array).byteLength;
    if (byteLength > 8 * 1024 * 1024) throw new ContextBudgetError("Inline images larger than 8 MiB cannot be safely budgeted.");
    return 8_192 + Math.ceil(byteLength / (64 * 1024)) * 256 + estimateMetadata(part);
  }
  if (part.type === "file" && typeof part.mediaType === "string") {
    const tagged = part.data as { type?: unknown; text?: unknown } | null;
    if (tagged?.type === "text" && typeof tagged.text === "string" && !part.mediaType.startsWith("image/")) {
      return estimateText(tagged.text) + estimateMetadata(part);
    }
    const data = inlineFileData(part.data, part.mediaType);
    if (typeof data === "string" && data.startsWith("data:")) {
      const payload = data.slice(data.indexOf(",") + 1);
      const byteLength = /;base64,/i.test(data) ? Buffer.byteLength(payload, "base64") : estimateText(decodeURIComponent(payload));
      if (hermesAttachment) return hermesManifestCost(part, byteLength);
      if (part.mediaType.startsWith("image/")) {
        if (byteLength > 8 * 1024 * 1024) throw new ContextBudgetError("Inline images larger than 8 MiB cannot be safely budgeted.");
        return 8_192 + Math.ceil(byteLength / (64 * 1024)) * 256 + estimateMetadata(part);
      }
      return estimateText(data) + estimateMetadata(part);
    }
    if (data instanceof Uint8Array) {
      if (hermesAttachment) return hermesManifestCost(part, data.byteLength);
      if (part.mediaType.startsWith("image/")) {
        if (data.byteLength > 8 * 1024 * 1024) throw new ContextBudgetError("Inline images larger than 8 MiB cannot be safely budgeted.");
        return 8_192 + Math.ceil(data.byteLength / (64 * 1024)) * 256 + estimateMetadata(part);
      }
      return data.byteLength + estimateMetadata(part);
    }
    throw new ContextBudgetError("Unknown or remote multimodal content cannot be safely budgeted.");
  }
  if (part.type === "file" && typeof part.data === "string" && part.data.startsWith("data:text/")) return estimateText(part.data) + estimateMetadata(part) + 16;
  // Tool calls/results and approval protocol parts are small JSON structures with potentially large text outputs.
  if (typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool")) {
    return estimateText(stableJson(part)) + 32;
  }
  throw new ContextBudgetError("Unknown model content cannot be safely budgeted.");
}

/** Hermes stages the bytes and includes the name, media type and a generated filesystem path in its prompt. */
function hermesManifestCost(part: Record<string, unknown>, byteLength: number): number {
  if (byteLength > 8 * 1024 * 1024) throw new ContextBudgetError("A Hermes attachment exceeds 8 MiB.");
  return 512 + estimateText(stableJson({ name: part.filename, media_type: part.mediaType })) + estimateMetadata(part);
}

/** Read the SDK's tagged file union without rewriting the messages sent to the provider. */
function inlineFileData(value: unknown, mediaType: string): unknown {
  if (!value || typeof value !== "object") return value;
  const tagged = value as { type?: unknown; data?: unknown; url?: unknown };
  if (tagged.type === "url") {
    // Only inline data is bounded here; never fetch remote URLs or accept provider references.
    return tagged.url instanceof URL && tagged.url.protocol === "data:" ? tagged.url.href : undefined;
  }
  if (tagged.type === "data") {
    if (tagged.data instanceof ArrayBuffer) return new Uint8Array(tagged.data);
    if (tagged.data instanceof Uint8Array) return tagged.data;
    if (typeof tagged.data === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(tagged.data)) {
      return `data:${mediaType};base64,${tagged.data}`;
    }
    return undefined;
  }
  return value;
}

function estimateMetadata(part: Record<string, unknown>): number {
  const metadata = Object.fromEntries(Object.entries(part).filter(([key]) =>
    key !== "type" && key !== "text" && key !== "image" && key !== "data" && key !== "url" && key !== "filename" && key !== "mediaType",
  ));
  return Object.keys(metadata).length ? estimateText(stableJson(metadata)) : 0;
}

async function estimateToolDefinitions(tools: unknown): Promise<number> {
  if (!tools || typeof tools !== "object") return estimateText(stableJson(tools));
  let total = 0;
  for (const [name, value] of Object.entries(tools as Record<string, unknown>)) {
    if (!value || typeof value !== "object") {
      total += 256 + estimateText(name) + estimateText(stableJson(value));
      continue;
    }
    const tool = value as Record<string, unknown>;
    // Match the AI SDK's provider conversion: input schemas (including Zod descriptions) become JSON Schema
    // before dispatch. JSON.stringify(tool) alone drops that schema metadata and can severely undercount.
    const schema = "inputSchema" in tool
      ? await asSchema(tool.inputSchema as Parameters<typeof asSchema>[0]).jsonSchema
      : undefined;
    const extraDefinition = { ...tool };
    delete extraDefinition.inputSchema;
    delete extraDefinition.outputSchema;
    delete extraDefinition.execute;
    delete extraDefinition.toModelOutput;
    delete extraDefinition.onInputStart;
    delete extraDefinition.onInputDelta;
    const providerDefinition = {
      name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(schema !== undefined ? { parameters: schema } : {}),
      // Preserve provider-specific serializable fields while excluding callback/schema objects already
      // accounted for in their provider-bound form.
      ...(schema !== undefined ? { definition: stableJson(extraDefinition) } : { definition: stableJson(tool) }),
    };
    total += 256 + estimateText(name) + estimateText(stableJson(providerDefinition));
  }
  return total;
}

function estimateText(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function stableJson(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; }
  catch { throw new ContextBudgetError("Model tool definitions cannot be safely budgeted."); }
}
