import { asSchema, type Instructions, type ModelMessage } from "ai";
import { previewToolResult } from "./tool-result-preview";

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

/** Only capacity failures can be reconsidered with fewer tool definitions. */
export class ContextWindowExceeded extends ContextBudgetError {}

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
  const toolTokens = tools === undefined ? 0 : await estimateToolDefinitions(tools) + 512;
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message, hermesAttachments), estimateInstructions(instructions) + toolTokens);
}

function estimateInstructions(instructions: unknown): number {
  return estimateText(typeof instructions === "string" ? instructions : stableJson(instructions)) + 512;
}

function estimateMessageTokens(message: ModelMessage, hermesAttachments = false): number {
  const framing = 128 + (message.providerOptions ? estimateText(stableJson(message.providerOptions)) : 0);
  if (typeof message.content === "string") return framing + estimateText(message.content);
  return message.content.reduce((sum, part) => sum + estimatePart(part, hermesAttachments && message.role === "user"), framing);
}

/** Keep the latest request and its protocol records. Only the prompt copy may contain result excerpts. */
export async function compactModelContext(
  messages: ModelMessage[],
  options: {
    inputBudgetTokens: number;
    instructions: Instructions | undefined;
    tools?: unknown;
    omittedTurnsBefore?: number;
    hermesAttachments?: boolean;
    /** In groups only real user requests begin new turns. Teammates can also have the model role "user". */
    turnStarts?: ReadonlySet<number>;
  },
): Promise<{ messages: ModelMessage[]; omittedTurns: number; notice?: string; instructions: Instructions | undefined; estimatedInputTokens: number }> {
  const projected = messages.slice();
  const originalCosts = messages.map(message => estimateMessageTokens(message, options.hermesAttachments));
  const costs = originalCosts.slice();
  let retainedTokens = costs.reduce((sum, cost) => sum + cost, 0);
  let firstRetained = 0;
  let omittedTurns = options.omittedTurnsBefore ?? 0;
  const omissionNotice = () => omittedTurns ? formatOmissionNotice(omittedTurns) : undefined;
  const toolTokens = options.tools === undefined ? 0 : await estimateToolDefinitions(options.tools) + 512;
  const staticCost = () => toolTokens + estimateInstructions(instructionsWithContextNote(options.instructions, omissionNotice()));
  let staticTokens = staticCost();
  if (staticTokens > options.inputBudgetTokens) throw new ContextWindowExceeded(STATIC_PROMPT_TOO_LARGE);
  const excess = () => retainedTokens + staticTokens - options.inputBudgetTokens;

  // The newest tool batch may contain the only evidence for the next answer. Spend older results first.
  const previewResults = (start: number, end: number) => {
    for (let i = start; i < end && excess() > 0; i++) {
      const message = projected[i];
      if (message.role !== "tool") continue;
      const content = message.content.map(part => {
        if (part.type !== "tool-result" || excess() <= 0) return part;
        const preview = previewToolResult(part, excess());
        if (preview !== part) {
          const saved = estimatePart(part, false) - estimatePart(preview, false);
          costs[i] -= saved;
          retainedTokens -= saved;
        }
        return preview;
      });
      if (content.some((part, j) => part !== message.content[j])) projected[i] = { ...message, content };
    }
  };
  const pendingBatch = messages.findLastIndex(message => message.role === "assistant" || message.role === "user") + 1;
  previewResults(0, pendingBatch);
  for (let next = 1; next < messages.length && excess() > 0; next++) {
    if (messages[next].role !== "user" || (options.turnStarts && !options.turnStarts.has(next))) continue;
    while (firstRetained < next) retainedTokens -= costs[firstRetained++];
    omittedTurns++;
    staticTokens = staticCost();
  }
  if (firstRetained > 0) {
    // Eviction can free more than the deficit. Spend that space on the surviving evidence.
    for (let i = firstRetained; i < pendingBatch; i++) {
      retainedTokens += originalCosts[i] - costs[i];
      costs[i] = originalCosts[i];
      projected[i] = messages[i];
    }
    previewResults(firstRetained, pendingBatch);
  }
  previewResults(Math.max(firstRetained, pendingBatch), messages.length);

  const estimatedInputTokens = retainedTokens + staticTokens;
  if (estimatedInputTokens > options.inputBudgetTokens) {
    if (staticTokens > options.inputBudgetTokens) throw new ContextWindowExceeded(STATIC_PROMPT_TOO_LARGE);
    if (messages.slice(firstRetained).some(message => message.role === "tool"))
      throw new ContextWindowExceeded("The current tool exchange exceeds this model's context budget. Try a smaller tool result or a model with a larger context window.");
    throw new ContextWindowExceeded("The latest turn is too large for this model's configured context budget. Shorten the request or increase the model context window.");
  }
  const retained = projected.slice(firstRetained);
  const previewed = retained.some((message, i) => message !== messages[firstRetained + i]);
  const notice = [omissionNotice(), previewed ? "The model received excerpts of tool output to fit its context budget." : undefined].filter(Boolean).join(" ");
  return {
    messages: retained,
    omittedTurns,
    instructions: instructionsWithContextNote(options.instructions, omissionNotice()),
    estimatedInputTokens,
    ...(notice ? { notice } : {}),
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
  return Buffer.byteLength(text, "utf8");
}

function stableJson(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; }
  catch { throw new ContextBudgetError("Model tool definitions cannot be safely budgeted."); }
}
