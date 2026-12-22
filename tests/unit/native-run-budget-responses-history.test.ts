import { generateText, isStepCount, tool, wrapLanguageModel, type ModelMessage } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
vi.mock("server-only", () => ({}));
const f = vi.hoisted(() => ({ reserve: vi.fn(), policy: null as unknown }));
vi.mock("@/lib/llm/usage", async (original) => ({ ...(await original<typeof import("@/lib/llm/usage")>()), recordUsage: async () => {} }));
vi.mock("@/lib/llm/run-budget-store", () => ({
  nativeBudgetHandle: async () => ({ policy: f.policy }), reserveNativeBudget: f.reserve,
  markNativeBudgetDispatched: async () => {}, releaseNativeBudget: async () => {}, retainNativeBudget: async () => {}, settleNativeBudget: async () => {},
}));
import { defaultsMiddleware } from "@/lib/llm/middleware";
import { PROVIDERS } from "@/lib/llm/providers";
import { nativeRunBudgetMiddleware } from "@/lib/llm/run-budget-middleware";
import { nativeTextInputBound } from "@/lib/llm/run-budget-policy";
import type { UsageContext } from "@/lib/llm/usage";

const bodies: { input: { type?: string }[] }[] = [];
const output = (item: unknown) => Response.json({ id: "resp_1", created_at: 1, model: "gpt-4.1", output: [item], usage: { input_tokens: 1, output_tokens: 1 } });
const message = { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "Paris is sunny.", annotations: [] }] };
async function modelFor(kind: "openai" | "azure", replies: unknown[], store = false) {
  const fetch = (async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init!.body))); return output(replies.shift()); }) as typeof globalThis.fetch;
  const config = { store, reasoning: false };
  const instance = await PROVIDERS[kind].create({ appId: "a", appName: "Fixture", kind, baseUrl: kind === "azure" ? "https://unused.invalid/openai/v1" : null, config, secret: { type: "api-key", apiKey: "synthetic" }, fetch });
  const ctx = { purpose: "chat", providerKind: kind, model: "gpt-4.1" } as UsageContext;
  return wrapLanguageModel({ model: instance.chat("gpt-4.1"), middleware: [defaultsMiddleware(kind, config, "gpt-4.1", "chat"), nativeRunBudgetMiddleware(ctx)] });
}
const toolCall = { type: "function_call", id: "fc_1", call_id: "call_1", name: "weather", arguments: '{"city":"Paris"}', status: "completed" };
const tools = { weather: tool({ inputSchema: z.object({ city: z.string() }), execute: async () => ({ sky: "clear" }) }) };

beforeEach(() => {
  bodies.length = 0; f.reserve.mockReset(); f.reserve.mockResolvedValue({ id: "receipt" });
  f.policy = { enabled: true, maxTokens: 1_000_000, maxCostMicros: null, maxInputTokensPerCall: 100_000, maxOutputTokensPerCall: 1000,
    routes: ["openai", "azure"].map((provider) => ({ provider, model: "gpt-4.1", inputContract: "conservative-text-v1" })) };
});

describe("native budgets over OpenAI Responses history", () => {
  it.each(["openai", "azure"] as const)("admits a tool loop's second step and a second turn on %s, sent in full", async (kind) => {
    const model = await modelFor(kind, [toolCall, message, message]);
    const first = await generateText({ model, prompt: "Weather in Paris?", tools, stopWhen: isStepCount(3), maxRetries: 0 });
    expect(first.text).toBe("Paris is sunny.");
    const history: ModelMessage[] = [{ role: "user", content: "Weather in Paris?" }, ...first.responseMessages, { role: "user", content: "And tomorrow?" }];
    expect(JSON.stringify(history)).toContain("itemId");
    await generateText({ model, messages: history, tools, maxRetries: 0 });
    expect(bodies).toHaveLength(3);
    expect(bodies[1].input.map((i) => i.type)).toEqual(expect.arrayContaining(["function_call", "function_call_output"]));
    expect(JSON.stringify(bodies[2].input)).toContain("Paris is sunny.");
    expect(JSON.stringify(bodies)).not.toMatch(/item_reference|msg_1|fc_1/);
  });

  it("refuses the same history when the connection stores responses", async () => {
    const model = await modelFor("openai", [toolCall, message], true);
    await expect(generateText({ model, prompt: "Weather in Paris?", tools, stopWhen: isStepCount(3), maxRetries: 0 })).rejects.toThrow("Opaque provider input");
    expect(bodies).toHaveLength(1);
  });

  it("keeps real references opaque", () => {
    const meta = { openai: { itemId: "item_1" } };
    const bound = (part: Record<string, unknown>, options: Record<string, unknown> = {}, role = "assistant") =>
      () => nativeTextInputBound({ prompt: [{ role, content: [{ providerOptions: meta, ...part }] }], providerOptions: { openai: { store: false, ...options } } });
    const text = { type: "text", text: "Hi" };
    expect(bound(text)()).toBeGreaterThan(0);
    for (const refused of [
      bound(text, { store: true }), bound(text, { store: undefined }), bound(text, { conversation: "conv_1" }), bound(text, { previousResponseId: "resp_1" }),
      bound({ type: "reasoning", text: "thinking" }), bound({ type: "tool-call", toolCallId: "c", toolName: "shell", input: {}, providerExecuted: true }),
      bound({ type: "tool-result", toolCallId: "c", toolName: "shell", output: { type: "text", value: "x" } }),
      bound({ ...text, providerOptions: { openai: { itemId: "item_1", fileId: "file_1" } } }), bound({ ...text, providerOptions: { openai: { reasoningEncryptedContent: "sealed" } } }),
      bound({ ...text, providerOptions: { openai: { nested: meta.openai } , other: { itemId: "x" } } }),
      () => nativeTextInputBound({ prompt: [{ role: "assistant", content: [{ ...text, providerOptions: meta }] }] }),
    ]) expect(refused).toThrow("Opaque provider input");
  });
});
