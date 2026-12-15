import { beforeEach, describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { z } from "zod";
import { finishPart, text } from "./helpers/run-streams";
const f = vi.hoisted(() => ({ active: new Set<string>(), observed: [] as string[][], model: null as unknown,
  build: vi.fn(), close: vi.fn(), controller: null as AbortController | null }));
// Speaker orchestration assumes the assembled reply was saved. The stream completion tests exercise the real transaction.
vi.mock("@/db", () => ({ db: { transaction: async () => true } }));
vi.mock("@/lib/runs/host", () => ({ runHost: () => ({ instanceId: "synthetic-host" }) }));
vi.mock("@/lib/chat/group-bot-work", () => ({ beginGroupBotWork: async ({ botId }: { botId: string }) => {
  f.active.add(botId); return async () => { f.active.delete(botId); };
} }));
vi.mock("@/lib/settings", () => ({ getSetting: async () => ({ maxStepsCap: 6 }) }));
vi.mock("@/lib/agent/memory", () => ({ memoryEnabled: async () => false, selectMemories: async () => [] }));
vi.mock("@/lib/agent/toolset", () => ({ buildToolset: (...args: unknown[]) => f.build(...args) }));
vi.mock("@/lib/agent/prepare", () => ({ resolveAttachmentsForModel: async (history: unknown) => history }));
vi.mock("@/lib/agent/instructions", () => ({ buildInstructionSections: () => [], toModelInstructions: () => "Synthetic group instructions" }));
vi.mock("@/lib/llm", () => ({ newUsageScope: () => ({ pending: [] }), resolveModel: async () => ({ model: f.model, capabilities: { instructionStyle: "legacy" } }), userFacingMessage: () => null }));
vi.mock("@/lib/crypto", () => ({ toolApprovalSecret: () => "synthetic-secret", sha256Hex: () => "synthetic-hash" }));
vi.mock("@/lib/chat/store", () => ({ messageText: (parts: { type: string; text?: string }[]) => parts.filter(p => p.type === "text").map(p => p.text).join(""), insertMessage: vi.fn(), setCurrentLeaf: vi.fn() }));
vi.mock("@/lib/delegation/receipts", () => ({ receiveGroupResults: vi.fn() }));
import { runGroupTurn } from "@/lib/agent/group";
import { newestNativeAttachments } from "@/lib/llm/providers/hermes/model";
const base = () => ({
  principal: { user: { id: "alice", name: "Alice", prefs: {} } },
  conversation: { id: "synthetic-group", userId: "alice", isGroup: true },
  members: ["Researcher", "Writer", "Idle"].map(name => ({ bot: { id: name.toLowerCase(), name, maxSteps: 3 }, app: { id: "app", model: "mock" } })),
  history: [{ id: "question", role: "user", parts: [{ type: "text", text: "Please begin" }] }],
});
async function turn(signal?: AbortSignal, fixture = base()) {
  const stream = await runGroupTurn({ ...fixture, abortSignal: signal } as Parameters<typeof runGroupTurn>[0]);
  const reader = stream.getReader(); const chunks = [];
  for (;;) { const { done, value } = await reader.read(); if (done) return chunks; chunks.push(value); }
}
beforeEach(() => {
  f.active.clear(); f.observed = []; f.controller = null; f.close.mockReset(); f.close.mockResolvedValue(undefined);
  f.build.mockReset(); f.build.mockResolvedValue({ warnings: [], skills: [], tools: {}, close: f.close });
  vi.stubEnv("AUTH_SECRET", "synthetic-offline-test-secret");
});
function model(calls: LanguageModelV4StreamPart[][]) {
  let index = 0;
  f.model = new MockLanguageModelV4({ doStream: async () => {
    f.observed.push([...f.active]);
    return { stream: convertArrayToReadableStream(calls[index++] ?? [finishPart("stop")]) };
  } });
}
describe("real group orchestration with synthetic models", () => {
  it("activates only the current speaker across a handoff and clears work on completion", async () => {
    model([[...text("one", "@Writer please help"), finishPart("stop")], [...text("two", "Finished"), finishPart("stop")]]);
    const chunks = await turn();
    expect(f.observed).toEqual([["researcher"], ["writer"]]); expect([...f.active]).toEqual([]);
    expect(chunks.flatMap(chunk => chunk.type === "data-speaker" && "data" in chunk ? [chunk.data] : [])).toMatchObject([{ botId: "researcher" }, { botId: "writer" }]);
    expect(f.close).toHaveBeenCalledTimes(2);
  });
  it("keeps a truncated reply visible and counted without acting on its partial handoff", async () => {
    const fixture = base();
    fixture.history[0].parts[0].text = "@Researcher and @Idle, check this.";
    model([
      [...text("one", "@Writer please"), finishPart("length")],
      [...text("two", "Checked."), finishPart("stop")],
    ]);
    const chunks = await turn(undefined, fixture);
    expect(f.observed).toEqual([["researcher"], ["idle"]]);
    expect(chunks.filter(chunk => chunk.type === "data-bot-error")).toEqual([
      { type: "data-bot-error", data: { botId: "researcher", message: expect.stringMatching(/output limit/i) } },
    ]);
    expect(chunks.flatMap(chunk => chunk.type === "text-delta" ? [chunk.delta] : []).join("")).toBe("@Writer pleaseChecked.");
    expect(chunks.at(-1)).toMatchObject({ type: "finish", messageMetadata: { inputTokens: 6, outputTokens: 4 } });
  });

  it("keeps the latest request and handoff when a new speaker needs its last step for an answer", async () => {
    const fixture = base();
    fixture.history.unshift({ id: "old", role: "user", parts: [{ type: "text", text: "Archived ".repeat(2000) }] });
    fixture.members[1].bot.maxSteps = 2;
    const execute = vi.fn(async () => "Found the record");
    const tools = { lookup: tool({ inputSchema: z.object({}), execute }) };
    f.build.mockResolvedValue({ warnings: [], skills: [], tools, close: f.close });
    model([
      [...text("a", "@Writer check the record"), finishPart("stop")],
      [{ type: "tool-call", toolCallId: "read-1", toolName: "lookup", input: "{}" }, finishPart("tool-calls")],
      [...text("b", "Record found."), finishPart("stop")],
    ]);
    const chunks = await turn(undefined, fixture);
    expect(chunks.some(chunk => chunk.type === "data-bot-error")).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    const requests = (f.model as MockLanguageModelV4).doStreamCalls;
    expect(requests).toHaveLength(3);
    expect(requests[2].tools ?? []).toEqual([]);
    const prompt = JSON.stringify(requests[2].prompt);
    expect(prompt).toMatch(/1 older conversation turn/);
    expect(prompt).toMatch(/Please begin.*@Writer check the record.*Found the record/);
    expect(prompt).not.toContain("Archived");
  });
  it("lets the group speaker finish after a large tool result and shows the context notice", async () => {
    const tools = { read_log: tool({
      inputSchema: z.object({}),
      execute: async () => "Build log line.\n".repeat(1600) + "Final status: passed",
      toModelOutput: ({ output }) => ({ type: "text", value: output }),
    }) };
    f.build.mockResolvedValue({ warnings: [], skills: [], tools, close: f.close });
    model([
      [{ type: "tool-call", toolCallId: "read-1", toolName: "read_log", input: "{}" }, finishPart("tool-calls")],
      [...text("answer", "The build passed."), finishPart("stop")],
    ]);
    const chunks = await turn();
    expect(f.observed).toEqual([["researcher"], ["researcher"]]);
    expect(chunks.some(chunk => chunk.type === "data-bot-error")).toBe(false);
    expect(chunks.filter(chunk => chunk.type === "data-notice")).toEqual([
      { type: "data-notice", data: { message: expect.stringMatching(/excerpt/i) }, transient: true },
    ]);
    expect(chunks.flatMap(chunk => chunk.type === "text-delta" ? [chunk.delta] : []).join("")).toBe("The build passed.");
  });
  it("delivers an original PDF to the Hermes speaker under the default context budget", async () => {
    const original = Buffer.alloc(64 * 1024, 37).toString("base64");
    const fixture = base();
    let received: ReturnType<typeof newestNativeAttachments> = [];
    f.model = new MockLanguageModelV4({ doStream: async ({ prompt }) => {
      received = newestNativeAttachments(prompt);
      return { stream: convertArrayToReadableStream([...text("reply", "Read the document"), finishPart("stop")]) };
    } });
    const [speaker] = fixture.members;
    const stream = await runGroupTurn({ ...fixture,
      members: [{ ...speaker, app: { ...speaker.app, provider: "hermes" } }],
      history: [{ id: "question", role: "user", parts: [{ type: "file", filename: "report.pdf",
        mediaType: "application/pdf", url: `data:application/pdf;base64,${original}` }] }],
    } as Parameters<typeof runGroupTurn>[0]);
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      expect(value.type).not.toBe("data-bot-error");
    }
    expect(received).toEqual([{ name: "report.pdf", mediaType: "application/pdf", contentBase64: original }]);
  });
  it("keeps arbitrary outer group failures out of user-visible chunks",async()=>{
    model([[...text("one","Fixture answer"),finishPart("stop")]]);
    f.close.mockRejectedValue(new Error("arbitrary-group-fixture-secret https://private.fixture.invalid"));
    const chunks=await turn();
    expect(chunks.find(c=>c.type==="error")).toMatchObject({errorText:expect.stringMatching(/^Something went wrong\. Try again\. Reference:/)});
    expect(JSON.stringify(chunks)).not.toMatch(/arbitrary-group-fixture-secret|private\.fixture\.invalid/);
  });
  it("clears activity when tool setup fails and does not call a model", async () => {
    model([]); f.build.mockRejectedValue(new Error("Synthetic tool setup failure"));
    const chunks = await turn(); expect(f.observed).toEqual([]); expect([...f.active]).toEqual([]);
    expect(chunks.some(chunk => chunk.type === "data-bot-error")).toBe(true);
  });
  it("clears activity on model errors and stops before the next speaker on cancellation", async () => {
    const controller = new AbortController();
    f.model = new MockLanguageModelV4({ doStream: async () => {
      f.observed.push([...f.active]); controller.abort(); throw new DOMException("Synthetic cancellation", "AbortError");
    } });
    await turn(controller.signal); expect(f.observed).toEqual([["researcher"]]); expect([...f.active]).toEqual([]);
    model([[{ type: "error", error: new Error("Synthetic model failure") }, finishPart("stop")]]);
    const chunks = await turn(); expect([...f.active]).toEqual([]); expect(chunks.some(chunk => chunk.type === "data-bot-error")).toBe(true);
  });
  it("clears activity even if closing the toolset fails", async () => {
    model([[...text("one", "Finished"), finishPart("stop")]]); f.close.mockRejectedValue(new Error("Synthetic close failure"));
    await turn(); expect([...f.active]).toEqual([]);
  });
});
