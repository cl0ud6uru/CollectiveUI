import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiApp } from "@/db/schema";
const f = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("@/lib/llm/resolve", () => ({ resolveModel: f.resolve }));
import { generateTitle } from "@/lib/llm/title";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const reply = (text: string, reason: "stop" | "length" = "stop") => ({ content: [{ type: "text" as const, text }], finishReason: { unified: reason, raw: reason }, usage, warnings: [] });
const question = "How do I rotate the VPN certificates?";
const context = { userId: "alice", conversationId: "chat" };
const run = async (provider: string, ...replies: ReturnType<typeof reply>[]) => {
  const queue = [...replies];
  const model = new MockLanguageModelV4({ doGenerate: async () => (queue.length > 1 ? queue.shift()! : queue[0]) });
  f.resolve.mockResolvedValue({ model });
  const title = await generateTitle({ id: "app", provider } as AiApp, question, context);
  return { title, caps: model.doGenerateCalls.map((c) => c.maxOutputTokens) };
};
beforeEach(() => vi.clearAllMocks());

describe("titles from a model that returns no text", () => {
  it.each(["openai-compatible", "openrouter"])("gives a %s model that ran out while reasoning one larger budget", async (provider) => {
    expect(await run(provider, reply("", "length"), reply("Rotating VPN certificates"))).toEqual({ title: "Rotating VPN certificates", caps: [30, 1024] });
  });
  it("uses the person's words when there is still no title", async () => {
    expect(await run("openrouter", reply("", "length"))).toEqual({ title: question, caps: [30, 1024] });
    expect(await run("openai-compatible", reply(' "" '))).toEqual({ title: question, caps: [30] });
    expect(await run("openai", reply("", "length"))).toEqual({ title: question, caps: [30] });
  });
  it("sends one unchanged request when a title comes back", async () => {
    expect(await run("openai-compatible", reply('"VPN certificates."', "length"))).toEqual({ title: "VPN certificates", caps: [30] });
  });
});
