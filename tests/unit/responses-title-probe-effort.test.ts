import { generateText, wrapLanguageModel } from "ai";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { defaultsMiddleware } from "@/lib/llm/middleware";
import { PROVIDERS } from "@/lib/llm/providers";
import { testConnection } from "@/lib/llm/test-connection";

type Body = { reasoning?: { effort?: string; summary?: string }; max_output_tokens?: number; temperature?: number; store?: boolean };
/** A Responses endpoint whose model takes only `efforts` (undefined = the model's default). */
function endpoint(efforts: (string | undefined)[], refusal = { status: 400, param: "reasoning.effort", message: "Unsupported value: 'none' is not supported with the 'gpt-5' model." }) {
  const bodies: Body[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!init?.body) return Response.json({ data: [{ id: "gpt-5" }] });
    const body = JSON.parse(String(init.body)) as Body;
    bodies.push(body);
    if (!efforts.includes(body.reasoning?.effort))
      return Response.json({ error: { message: refusal.message, type: "invalid_request_error", param: refusal.param, code: "unsupported_value" } }, { status: refusal.status });
    return Response.json({ id: "resp_1", created_at: 1, model: "m", output: [{ type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "OK", annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1 } });
  });
  return { bodies, fetch: fetch as unknown as typeof globalThis.fetch };
}
const config = (reasoning: boolean) => ({ store: false, reasoning });
const secret = { type: "api-key" as const, apiKey: "synthetic" };
const probe = (model: string, fetch: typeof globalThis.fetch, reasoning = false) => testConnection({ kind: "azure", name: "Fixture", baseUrl: "https://unused.invalid/openai/v1", config: config(reasoning), secret, model, fetch });
async function title(model: string, fetch: typeof globalThis.fetch, reasoning = false, purpose: "title" | "chat" = "title") {
  const instance = await PROVIDERS.openai.create({ appId: "a", appName: "Fixture", kind: "openai", baseUrl: null, config: config(reasoning), secret, fetch });
  return generateText({ model: wrapLanguageModel({ model: instance.chat(model), middleware: defaultsMiddleware("openai", config(reasoning), model, purpose) }),
    prompt: "Hello", maxOutputTokens: 30, temperature: 0.3, maxRetries: 0 });
}

describe("reasoning effort for titles and connection tests", () => {
  it.each(["gpt-5", "gpt-5-mini", "gpt-5-2025-08-07", "o3-mini", "o4-mini", "o3"])("sends %s a supported effort without asking for summaries", async (model) => {
    const probed = endpoint(["low"]), titled = endpoint(["low"]);
    expect(await probe(model, probed.fetch)).toMatchObject({ ok: true });
    expect((await title(model, titled.fetch)).text).toBe("OK");
    for (const { bodies } of [probed, titled]) {
      expect(bodies).toHaveLength(1);
      expect(bodies[0].reasoning).toEqual({ effort: "low" });
    }
    expect(titled.bodies[0].max_output_tokens).toBe(2048);
  });

  it.each([["gpt-5-prod", false], ["company-reasoner", true]])("retries deployment %s once without the refused effort", async (model, reasoning) => {
    const probed = endpoint([undefined]), titled = endpoint([undefined]);
    expect(await probe(model, probed.fetch, reasoning)).toMatchObject({ ok: true });
    expect((await title(model, titled.fetch, reasoning)).text).toBe("OK");
    expect(probed.bodies.map((b) => b.reasoning?.effort)).toEqual(["none", undefined]);
    expect(titled.bodies.map((b) => b.max_output_tokens)).toEqual([512, 2048]);
  });

  it("leaves requests of models that take the effort, or none at all, unchanged", async () => {
    for (const [model, effort] of [["gpt-5.1", "none"], ["gpt-5.4-mini", "none"], ["gpt-6-luna", "none"], ["gpt-4.1", undefined], ["gpt-5-chat-latest", undefined]] as const) {
      const { bodies, fetch } = endpoint([effort]);
      await title(model, fetch);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ max_output_tokens: 512, store: false });
      expect(bodies[0].reasoning?.effort).toBe(effort);
    }
  });

  it("doesn't retry other refusals or touch chat requests", async () => {
    const other = endpoint([], { status: 400, param: "input", message: "Invalid input." });
    expect(await probe("gpt-5-prod", other.fetch)).toMatchObject({ ok: false });
    expect(other.bodies).toHaveLength(1);
    const chat = endpoint([undefined]);
    await title("gpt-5", chat.fetch, false, "chat");
    expect(chat.bodies).toHaveLength(1);
    expect(chat.bodies[0]).toMatchObject({ max_output_tokens: 30 });
    expect(chat.bodies[0].reasoning).toBeUndefined();
  });
});
