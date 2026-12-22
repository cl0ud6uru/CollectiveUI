import { NativeRunBudgetError } from "@/lib/llm/run-budget-policy";
import { applyApprovalDecisions } from "@/lib/agent/approval-merge";
import { resolveContextBudget } from "@/lib/agent/context-budget";
import type { AgentCtx } from "@/lib/agent/types";
import { tool, type UIMessageChunk } from "ai";
import { PgDialect } from "drizzle-orm/pg-core";
import { newestNativeAttachments } from "@/lib/llm/providers/hermes/model";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const h = vi.hoisted(() => ({
  resolveModel: vi.fn(),
  generateTitle: vi.fn(async () => "A title"),
  titleRows: vi.fn(async () => [{ id: "c1" }]),
  updateWhere: vi.fn(),
  buildToolset: vi.fn(),
  attachments: vi.fn(async (history: unknown) => history),
  upsertMessage: vi.fn(async () => {}),
  updateMessageParts: vi.fn(async () => {}),
  setCurrentLeaf: vi.fn(async () => {}),
  scheduleMemoryExtraction: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  route: vi.fn(async () => undefined as string[] | undefined),
  decisionsEnabled: false,
  skillsEnabled: false,
  pickSkills: vi.fn(),
  toolsEnabled: false,
  shortlist: vi.fn(),
}));

vi.mock("@/db", () => {
  const chain = { set: () => chain, where: (condition: unknown) => { h.updateWhere(condition); return { returning: h.titleRows }; }, values: () => chain, onConflictDoUpdate: () => Promise.resolve() };
  return { db: { update: () => chain, insert: () => chain } };
});
vi.mock("@/lib/settings", () => ({ getSetting: async (key: string) => key === "decisions"
  ? { queenRouting: h.decisionsEnabled, skillPicking: h.skillsEnabled, toolShortlisting: h.toolsEnabled } : { maxStepsCap: 10, enabled: h.decisionsEnabled, defaultBotId: "b1" } }));
vi.mock("@/lib/delegation/authority", async (original) => ({ ...(await original<typeof import("@/lib/delegation/authority")>()), delegatedAuthorityBinding: async () => "fixture-authority" }));
vi.mock("@/lib/agent/queen-routing", () => ({ queenRouting: h.route }));
vi.mock("@/lib/agent/skill-picking", () => ({ skillPicking: h.pickSkills }));
vi.mock("@/lib/agent/tool-shortlisting", () => ({ toolShortlisting: h.shortlist }));
vi.mock("@/lib/agent/memory", () => ({ memoryEnabled: async () => false, selectMemories: async () => [] }));
vi.mock("@/lib/hermes-team/learning", () => ({ teamUsesNativeLearning: async () => false }));
vi.mock("@/lib/agent/toolset", () => ({ buildToolset: h.buildToolset }));
vi.mock("@/lib/agent/prepare", () => ({ resolveAttachmentsForModel: h.attachments }));
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  resolveModel: h.resolveModel,
  generateTitle: h.generateTitle,
  utilityApp: async (app: unknown) => app,
}));
vi.mock("@/lib/chat/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat/store")>()),
  upsertMessage: h.upsertMessage,
  updateMessageParts: h.updateMessageParts,
  setCurrentLeaf: h.setCurrentLeaf,
}));
vi.mock("@/lib/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jobs")>()),
  scheduleMemoryExtraction: h.scheduleMemoryExtraction,
}));

import { runTurn, type TurnOptions } from "@/lib/agent/run";
import { ProviderUnavailableError } from "@/lib/llm";
import type { RunHandle } from "@/lib/runs/types";

const USAGE = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};
const finish = (unified: "stop" | "tool-calls" | "error" | "length" | "content-filter" | "other" = "stop"): LanguageModelV4StreamPart => ({
  type: "finish", finishReason: { unified, raw: unified }, usage: USAGE,
});
const reply = (text: string): LanguageModelV4StreamPart[] => [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: text },
  { type: "text-end", id: "t1" },
  finish(),
];
const streamOf = (parts: LanguageModelV4StreamPart[]) => ({ stream: simulateReadableStream({ chunks: parts, chunkDelayInMs: null }) });

let model: MockLanguageModelV4;
const useModel = (doStream: NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>["doStream"]) => {
  model = new MockLanguageModelV4({ doStream });
  h.resolveModel.mockImplementation(async () => ({
    model,
    capabilities: { instructionStyle: "legacy", embeddings: false, responses: false },
    billing: { source: "org", appId: "app1", providerKind: "openai-compatible", modelId: "m", credentialId: null },
    replayKey: null,
  }));
};

const userMsg = { id: "u-msg", role: "user", parts: [{ type: "text", text: "hi" }] };
const base = (over: Partial<TurnOptions> = {}): TurnOptions => ({
  principal: { user: { id: "u1", name: "Alice", prefs: {}, sessionVersion: 1 } } as never,
  conversation: { id: "c1", userId: "u1", title: "Chat" } as never,
  app: { id: "app1", model: "m", provider: "openai-compatible", supportsVision: false } as never,
  bot: null,
  history: [userMsg] as never,
  continuation: false,
  ...over,
});

async function drain(stream: ReadableStream<UIMessageChunk>) {
  const out: UIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out.push(value);
  }
}

async function turn(over: Partial<TurnOptions> = {}) {
  const r = await runTurn(base(over));
  const chunks = await drain(r.stream);
  return { ...r, chunks, done: await r.done };
}

const runHandle = (): RunHandle => ({ id: "run-1", segment: 0, legacy: false, resumeState: null, saveResumeState: vi.fn() });
const nativeTurn = (maxSteps: number) => ({
  run: { ...runHandle(), holder: "worker", deadlineAt: Date.now() + 60_000 },
  bot: { id: "b1", maxSteps } as NonNullable<TurnOptions["bot"]>,
});
const readCall = (toolCallId = "read-1") => streamOf([{ type: "tool-call", toolCallId, toolName: "read", input: "{}" }, finish("tool-calls")]);
function readToolset(execute = async () => "Build passed") {
  return {
    tools: { read: tool({ inputSchema: z.object({}), execute }) },
    approval: () => undefined, skills: [], delegates: [], warnings: [], close: h.close,
  };
}

function expectFinalAnswerRequest(evidence = "Build passed") {
  const request = model.doStreamCalls.at(-1)!;
  expect(request.tools ?? []).toEqual([]);
  expect(JSON.stringify(request.prompt.filter(m => m.role === "system"))).toMatch(/final answer/i);
  expect(JSON.stringify(request.prompt.filter(m => m.role === "tool"))).toContain(evidence);
}

const systemText = () =>
  model.doStreamCalls[0].prompt
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");

describe("runTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.decisionsEnabled = false;
    h.skillsEnabled = false; h.pickSkills.mockResolvedValue(undefined);
    h.toolsEnabled = false; h.shortlist.mockResolvedValue(undefined);
    h.route.mockResolvedValue(undefined);
    h.buildToolset.mockImplementation(async () => ({ tools: {}, skills: [], delegates: [], approval: () => undefined, warnings: [], close: h.close }));
    h.attachments.mockImplementation(async (history: unknown) => history);
    useModel(streamOf(reply("Hello!")));
  });

  it("routes only the first SDK planning step; normal tool approval still denies execution", async () => {
    h.decisionsEnabled = true;
    h.route.mockResolvedValue(["ask_a", "continue_a", "use_skill"]);
    const execute = vi.fn(async () => "should not execute");
    const tools = Object.fromEntries(["ask_a", "ask_b", "continue_a", "use_skill"].map(name => [name, tool({ inputSchema: z.object({ task: z.string() }), execute })]));
    h.buildToolset.mockResolvedValue({ tools, skills: [], delegates: [], approval: () => ({ type: "denied", reason: "Human denied" }), warnings: [], close: h.close });
    useModel([
      streamOf([{ type: "stream-start", warnings: [] }, { type: "tool-call", toolCallId: "ask-call", toolName: "ask_a", input: '{"task":"main agent arguments"}' }, finish("tool-calls")]),
      streamOf(reply("The action needs approval.")),
    ]);
    const r = await turn({ bot: { id: "b1", maxSteps: 3 } as never });
    expect(model.doStreamCalls[0].tools?.map(t => t.name)).toEqual(["ask_a", "continue_a", "use_skill"]);
    expect(model.doStreamCalls[1].tools?.map(t => t.name)).toEqual(Object.keys(tools));
    expect(execute).not.toHaveBeenCalled();
    expect(r.chunks.some(c => c.type === "tool-output-denied")).toBe(true);
    expect(h.route).toHaveBeenCalledTimes(1);
  });

  it("does not invoke the picker when the toggle is off", async () => {
    await turn({ bot: { id: "b1", maxSteps: 3 } as never });
    expect(h.route).not.toHaveBeenCalled();
    expect(h.pickSkills).not.toHaveBeenCalled();
    expect(h.shortlist).not.toHaveBeenCalled();
  });

  it.each([false, true])("shortlists the first SDK step and composes with Queen routing=%s, retaining normal approval denial", async queen => {
    h.toolsEnabled = true; h.decisionsEnabled = queen;
    const execute = vi.fn(async () => "must not execute");
    const tools = Object.fromEntries(["ask_a", "ask_b", "continue_a", "use_skill", "mcp_read", "mcp_write"].map(n => [n, tool({ inputSchema: z.object({ task: z.string() }), execute })]));
    h.shortlist.mockResolvedValue(Object.keys(tools).filter(n => n !== "mcp_write"));
    if (queen) h.route.mockResolvedValue(Object.keys(tools).filter(n => n !== "ask_b"));
    h.buildToolset.mockResolvedValue({ tools, skills: [], delegates: [], approval: () => ({ type: "denied", reason: "Human denied" }), warnings: [], close: h.close });
    useModel([
      streamOf([{ type: "stream-start", warnings: [] }, { type: "tool-call", toolCallId: "read-call", toolName: "mcp_read", input: '{"task":"main agent arguments"}' }, finish("tool-calls")]),
      streamOf(reply("The tool needs approval.")),
    ]);
    const r = await turn({ bot: { id: "b1", maxSteps: 3 } as never });
    expect(model.doStreamCalls[0].tools?.map(t => t.name)).toEqual(Object.keys(tools).filter(n => n !== "mcp_write" && (!queen || n !== "ask_b")));
    expect(model.doStreamCalls[1].tools?.map(t => t.name)).toEqual(Object.keys(tools));
    expect(execute).not.toHaveBeenCalled(); expect(r.chunks.some(c => c.type === "tool-output-denied")).toBe(true);
    expect(h.shortlist).toHaveBeenCalledTimes(1); expect(h.route).toHaveBeenCalledTimes(queen ? 1 : 0);
  });

  it("picks skills independently of Queen and keeps SDK approval enforcement", async () => {
    h.skillsEnabled = true;
    const execute = vi.fn(async () => "must not execute");
    const useSkill = tool({ description: "Selected report skill", inputSchema: z.object({ slug: z.enum(["report"]) }), execute });
    const selected = { slug: "report", description: "Report procedure" };
    h.pickSkills.mockResolvedValue({ skills: [selected], tools: { use_skill: useSkill } });
    h.buildToolset.mockResolvedValue({ tools: { use_skill: useSkill }, skills: [{ slug: "irrelevant", description: "Unrelated" }], delegates: [], approval: () => ({ type: "denied", reason: "Human denied" }), warnings: [], close: h.close });
    useModel([
      streamOf([{ type: "stream-start", warnings: [] }, { type: "tool-call", toolCallId: "skill-call", toolName: "use_skill", input: '{"slug":"report"}' }, finish("tool-calls")]),
      streamOf(reply("The skill needs approval.")),
    ]);
    const r = await turn({ bot: { id: "b1", maxSteps: 3 } as never });
    expect(systemText()).toContain("report: Report procedure"); expect(systemText()).not.toContain("irrelevant");
    expect(execute).not.toHaveBeenCalled(); expect(r.chunks.some(c => c.type === "tool-output-denied")).toBe(true);
    expect(h.pickSkills).toHaveBeenCalledTimes(1); expect(h.route).not.toHaveBeenCalled();
  });

  it("closes the toolset (MCP clients) when turn setup throws", async () => {
    h.attachments.mockRejectedValueOnce(new Error("attachment missing"));
    await expect(runTurn(base())).rejects.toThrow("attachment missing");
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("a plain reply is saved as the pre-allocated message, and the billing source is returned", async () => {
    const r = await turn({ responseMessageId: "msg-pre" });
    expect(r.chunks[0]).toMatchObject({ type: "start", messageId: "msg-pre" });
    expect(r.done).toMatchObject({ responseMessage: { id: "msg-pre" }, pendingApproval: false, error: undefined });
    expect(r.billing).toEqual({ source: "org" });
    expect(h.upsertMessage).toHaveBeenCalledWith("c1", expect.objectContaining({ id: "msg-pre" }), "u-msg", expect.objectContaining({ billingSource: "org" }), expect.anything());
    expect(h.setCurrentLeaf).toHaveBeenCalledWith("c1", "msg-pre", { onlyFrom: undefined }, expect.anything());
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("sends the original multi-MiB PDF to Hermes under the default context budget", async () => {
    const original = Buffer.alloc(4 * 1024 * 1024, 37).toString("base64");
    const file = { type: "file" as const, mediaType: "application/pdf", filename: "report.pdf", url: `data:application/pdf;base64,${original}` };
    const r = await turn({ app: { ...base().app, provider: "hermes" }, history: [{ id: "prompt", role: "user", parts: [file] }] });
    expect(r.done.error).toBeUndefined();
    const [received] = newestNativeAttachments(model.doStreamCalls[0].prompt);
    expect(received.name).toBe("report.pdf");
    expect(received.contentBase64).toBe(original);
  });

  it("finishes a large tool result once, sends the model an excerpt, and saves the full output", async () => {
    const url = "https://example.test/build-report";
    const page = {
      url,
      title: "Build report",
      content: ["Build started on runner 42", "Preparing the workspace.\n".repeat(480),
        "Intermediate progress marker", "Running the build checks.\n".repeat(480), "Final status: build passed"].join("\n"),
      truncated: false,
    };
    const execute = vi.fn(async () => page);
    const tools = { fetch_url: tool({ inputSchema: z.object({ url: z.string() }), execute }) };
    h.buildToolset.mockResolvedValue({ tools, skills: [], delegates: [], approval: () => undefined, warnings: [], close: h.close });
    const call = { toolCallId: "fetch-1", toolName: "fetch_url" };
    useModel([
      streamOf([{ type: "tool-call", ...call, input: JSON.stringify({ url }) }, finish("tool-calls")]),
      streamOf(reply("The build passed.")),
    ]);
    const { inputBudgetTokens } = resolveContextBudget();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeGreaterThan(inputBudgetTokens);
    const prompt = "Did the build pass?";
    const r = await turn({
      bot: { id: "b1", maxSteps: 3 } as never,
      history: [{ id: "req", role: "user", parts: [{ type: "text", text: prompt }] }],
    });

    expect(r.done.error).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(2);
    const followup = model.doStreamCalls[1].prompt;
    expect(followup.find(m => m.role === "user")?.content).toContainEqual(expect.objectContaining({ type: "text", text: prompt }));
    expect(followup.find(m => m.role === "assistant")?.content).toContainEqual(
      expect.objectContaining({ type: "tool-call", ...call, input: { url } }),
    );
    const returned = followup.find(m => m.role === "tool")?.content;
    expect(returned).toHaveLength(1);
    expect(returned?.[0]).toMatchObject({ type: "tool-result", ...call });
    const preview = JSON.stringify(returned);
    expect(preview).toContain("Build started on runner 42");
    expect(preview).toContain("Final status: build passed");
    expect(preview).not.toContain("Intermediate progress marker");
    expect(preview).toMatch(/omitted/i);
    expect(Buffer.byteLength(preview)).toBeLessThan(inputBudgetTokens);
    expect(r.chunks.filter(c => c.type === "data-notice")).toEqual([
      { type: "data-notice", data: { message: expect.stringMatching(/excerpt/i) }, transient: true },
    ]);
    expect(h.upsertMessage).toHaveBeenCalledWith("c1", expect.objectContaining({ parts: expect.arrayContaining([
      expect.objectContaining({ type: "tool-fetch_url", toolCallId: call.toolCallId, state: "output-available", output: page }),
      expect.objectContaining({ type: "text", text: "The build passed." }),
    ]) }), "req", expect.anything(), expect.anything());
  });

  it("reserves the last model step for an answer using the completed tool output", async () => {
    const execute = vi.fn(async () => "Build passed");
    h.buildToolset.mockResolvedValue(readToolset(execute));
    useModel([readCall(), streamOf(reply("All clear."))]);
    const r = await turn(nativeTurn(2));
    expect(r.done).toMatchObject({ error: undefined, native: { stepsUsed: 2, maxSteps: 2 } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[0].tools?.map(t => t.name)).toEqual(["read"]);
    expectFinalAnswerRequest();
  });

  it("restores previously excerpted evidence when the last step frees space for it", async () => {
    const report = "start ".repeat(750) + "middle evidence" + " end".repeat(1_100);
    const execute = vi.fn().mockResolvedValueOnce(report).mockResolvedValueOnce("Verified");
    const read = tool({ description: "Reference ".repeat(240), inputSchema: z.object({}), execute });
    h.buildToolset.mockResolvedValue({ ...readToolset(), tools: { read } });
    useModel([readCall(), readCall("read-2"), streamOf(reply("Verified both."))]);
    const r = await turn(nativeTurn(3));
    expect(r.done.error).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2);
    const evidence = model.doStreamCalls.map(request => JSON.stringify(request.prompt.filter(m => m.role === "tool")));
    expect(evidence[1]).toContain("middle omitted");
    expect(evidence[1]).not.toContain("middle evidence");
    expect(evidence[2]).toContain(report);
    expect(evidence[2]).toContain("Verified");
    expect(evidence[2]).not.toContain("middle omitted");
  });

  it.each([true, false])("respects the retained step limit after a signed decision (approved: %s) even if the bot cap increases", async approved => {
    const execute = vi.fn(async () => "Build passed");
    h.buildToolset.mockResolvedValue({ ...readToolset(execute), approval: () => "user-approval" });
    useModel([readCall(), streamOf(reply(approved ? "All clear." : "Read denied."))]);
    const initial = nativeTurn(2);
    const paused = await turn(initial);
    expect(paused.done).toMatchObject({ pendingApproval: true, error: undefined, native: { stepsUsed: 1 } });
    expect(execute).not.toHaveBeenCalled();
    const request = paused.chunks.find(c => c.type === "tool-approval-request")!;
    const message = paused.done.responseMessage;
    const { parts } = applyApprovalDecisions(message.parts, new Map([[request.approvalId, { approved }]]));
    const resumed = await turn({
      bot: { ...initial.bot, maxSteps: 5 }, continuation: true, history: [...base().history, { ...message, parts }],
      run: { ...initial.run, segment: 1, resumeState: { native: paused.native } },
    });
    expect(resumed.done).toMatchObject({ pendingApproval: false, error: undefined, native: { stepsUsed: 2, maxSteps: 2 } });
    expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(model.doStreamCalls).toHaveLength(2);
    expectFinalAnswerRequest(approved ? "Build passed" : "execution-denied");
  });

  it("reports a one-step tool-only finish and keeps the executed output without another request", async () => {
    h.buildToolset.mockResolvedValue(readToolset());
    useModel(readCall());
    const r = await turn(nativeTurn(1));
    expect(model.doStreamCalls).toHaveLength(1);
    expect(r.done.error).toMatch(/limit/i);
    expect(r.chunks.filter(c => c.type === "error")).toEqual([{ type: "error", errorText: r.done.error }]);
    expect(r.done.responseMessage.parts).toContainEqual(expect.objectContaining({
      type: "tool-read", state: "output-available", output: "Build passed",
    }));
  });

  it("does not mistake a durable task wait for a missing answer", async () => {
    h.buildToolset.mockImplementation(async (ctx: AgentCtx) => readToolset(async () => {
      ctx.awaitTask?.("job");
      return "Queued";
    }));
    useModel(readCall());
    const r = await turn(nativeTurn(3));
    expect(r.done).toMatchObject({ error: undefined, native: { stepsUsed: 1, taskIds: ["job"] } });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(r.chunks.some(c => c.type === "error")).toBe(false);
  });

  it.each([false, true])("falls back to one answer when restored tools exceed context (model repeats the call: %s)", async repeats => {
    h.toolsEnabled = true;
    h.shortlist.mockResolvedValue(["read"]);
    const execute = vi.fn(async () => "Build passed");
    const set = readToolset(execute);
    const oversized = tool({ description: "x".repeat(resolveContextBudget().inputBudgetTokens), inputSchema: z.object({}) });
    h.buildToolset.mockResolvedValue({ ...set, tools: { ...set.tools, oversized } });
    // An endpoint can ignore tool choice and even reuse the first call ID.
    useModel([readCall(), repeats ? readCall() : streamOf(reply("All clear."))]);
    const r = await turn(nativeTurn(4));
    if (repeats) expect(r.done.error).toMatch(/final answer/i);
    else expect(r.done.error).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[0].tools?.map(t => t.name)).toEqual(["read"]);
    expectFinalAnswerRequest();
    expect(r.done.responseMessage.parts.filter(p => "toolCallId" in p)).toEqual([
      expect.objectContaining({ toolCallId: "read-1", state: "output-available", output: "Build passed" }),
    ]);
    expect(r.chunks.filter(c => c.type === "data-notice")).toEqual([
      { type: "data-notice", data: { message: expect.stringMatching(/context/i) }, transient: true },
    ]);
  });

  it("stops before the next dispatch when the intact tool arguments alone exceed the context window", async () => {
    const execute = vi.fn(async () => "Build passed");
    const read = tool({ inputSchema: z.object({ query: z.string() }), execute });
    h.buildToolset.mockResolvedValue({ ...readToolset(), tools: { read } });
    const input = JSON.stringify({ query: "x".repeat(resolveContextBudget().inputBudgetTokens) });
    useModel(streamOf([{ type: "tool-call", toolCallId: "read-1", toolName: "read", input }, finish("tool-calls")]));
    const r = await turn(nativeTurn(3));
    expect(r.done.error).toMatch(/tool exchange exceeds/i);
    expect(r.done.native?.stepsUsed).toBe(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(r.chunks.filter(c => c.type === "error")).toHaveLength(1);
    expect(r.chunks.some(c => c.type === "data-notice")).toBe(false);
  });

  it.each([
    ["length", /output limit/i],
    ["content-filter", /filter/i],
    ["error", /stopped|incomplete/i],
    ["other", /stopped|incomplete/i],
    ["stop", /no final answer/i],
  ] as const)("explains a %s finish without a complete answer or provider error chunk", async (reason, guidance) => {
    const prefix = reason === "stop" ? [] : reply("Partial").slice(0, -1);
    useModel(streamOf([...prefix, finish(reason)]));
    const persist = vi.fn(async () => {});
    const r = await turn({ persist });
    expect(r.done.error).toMatch(guidance);
    expect(r.chunks.filter(c => c.type === "error")).toEqual([{ type: "error", errorText: r.done.error }]);
    expect(persist).toHaveBeenCalledWith(expect.anything(), { error: r.done.error });
    expect(r.done.responseMessage.metadata).toMatchObject({ inputTokens: 3, outputTokens: 2 });
    if (prefix.length) expect(r.done.responseMessage.parts).toContainEqual(expect.objectContaining({ type: "text", text: "Partial" }));
  });

  it("leaves an empty Hermes finish to the provider's own lifecycle", async () => {
    useModel(streamOf([finish()]));
    const r = await turn({ app: { ...base().app, provider: "hermes" } });
    expect(r.done.error).toBeUndefined();
    expect(r.chunks.some(c => c.type === "error")).toBe(false);
  });

  it("distinguishes a provider context overflow from output truncation", async () => {
    useModel(streamOf([{ type: "finish", finishReason: { unified: "length", raw: "model_context_window_exceeded" }, usage: USAGE }]));
    const r = await turn();
    expect(r.done.error).toMatch(/context window/i);
    expect(r.done.error).not.toMatch(/output limit/i);
  });

  it("a model error chunk fails the turn: done.error is the text the chunk showed (never the provider's body)", async () => {
    useModel(
      streamOf([
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "partial" },
        { type: "error", error: new Error("upstream 500: key sk-live-0123456789abcdef rejected") },
        finish("error"),
      ]),
    );
    const persist = vi.fn(async () => {});
    const r = await turn({ persist });
    expect(r.done.error).toMatch(/^Something went wrong\. Try again\. Reference: [\w-]+\.$/);
    expect(r.chunks.filter((c) => c.type === "error")).toEqual([{ type: "error", errorText: r.done.error }]);
    expect(persist).toHaveBeenCalledWith(expect.anything(), { error: r.done.error });
  });

  it("keeps arbitrary outer stream failures out of user-visible chunks", async () => {
    h.buildToolset.mockResolvedValue({ tools: {}, skills: [], delegates: [], approval: () => undefined, close: h.close,
      get warnings() { throw new Error("arbitrary-stream-fixture-secret https://private.fixture.invalid"); } });
    const r = await turn();
    expect(r.chunks.find(c => c.type === "error")).toMatchObject({ errorText: expect.stringMatching(/^Something went wrong\. Try again\. Reference:/) });
    expect(JSON.stringify(r.chunks)).not.toMatch(/arbitrary-stream-fixture-secret|private\.fixture\.invalid/);
  });
  it("an actionable model error is kept as is", async () => {
    useModel(async () => {
      throw new ProviderUnavailableError("Sign in with ChatGPT is turned off. Pick another model.");
    });
    const r = await turn();
    expect(r.done.error).toBe("Sign in with ChatGPT is turned off. Pick another model.");
    expect(r.chunks.find((c) => c.type === "error")).toEqual({ type: "error", errorText: "Sign in with ChatGPT is turned off. Pick another model." });
  });

  it("a failing tool doesn't fail the turn (its error is tool output the model answers)", async () => {
    h.buildToolset.mockImplementation(async () => ({
      tools: {
        boom: tool({
          inputSchema: z.object({}),
          execute: async (): Promise<string> => {
            throw new Error("arbitrary-tool-fixture-secret https://private.fixture.invalid");
          },
        }),
      },
      skills: [],
      delegates: [],
      approval: () => undefined,
      warnings: [],
      close: h.close,
    }));
    useModel([
      streamOf([{ type: "stream-start", warnings: [] }, { type: "tool-call", toolCallId: "call-1", toolName: "boom", input: "{}" }, finish("tool-calls")]),
      streamOf(reply("It failed, sorry.")),
    ]);
    const r = await turn({ bot: { id: "b1", maxSteps: 3 } as never });
    expect(r.chunks.some((c) => c.type === "tool-output-error")).toBe(true);
    expect(JSON.stringify(r.chunks)).not.toMatch(/arbitrary-tool-fixture-secret|private\.fixture\.invalid/);
    expect(r.chunks.some((c) => c.type === "error")).toBe(false);
    expect(r.done.error).toBeUndefined();
  });

  it("the run id and the message id reach the usage scope of every call (model, title, delegates' toolset)", async () => {
    const run = runHandle();
    const r = await turn({ run, responseMessageId: "msg-pre", conversation: { id: "c1", userId: "u1", title: "New chat" } as never });
    const scope = h.resolveModel.mock.calls[0][1].usage;
    expect(scope).toMatchObject({ messageId: "msg-pre", runId: "run-1", rootBudgetId: "msg-pre" });
    expect(h.buildToolset.mock.calls[0][0].usage).toBe(scope);
    expect((h.generateTitle.mock.calls[0] as unknown[])[2]).toMatchObject({ usage: scope });
    expect(r.chunks).toContainEqual({ type: "data-title", data: { title: "A title" }, transient: true });
  });

  it("keeps a manual rename when the title generator finishes later", async () => {
    h.titleRows.mockResolvedValueOnce([]); // The row no longer matches the original title.
    const result = await turn({ conversation: { ...base().conversation, title: "New chat" } });
    const firstUpdate = new PgDialect().sqlToQuery(h.updateWhere.mock.calls[0][0]);
    expect(firstUpdate.sql).toContain('"conversations"."title"');
    expect(firstUpdate.params).toEqual(["c1", "New chat"]);
    expect(result.chunks.some(chunk => chunk.type === "data-title")).toBe(false);
    expect(result.done.error).toBeUndefined();
  });

  it("makes a blocked title's budget reason visible while retaining the text-derived title", async () => {
    h.generateTitle.mockRejectedValueOnce(new NativeRunBudgetError("Fixture title model price is unknown"));
    const result = await turn({ conversation: { id: "c1", userId: "u1", title: "New chat" } as never });
    expect(result.chunks).toContainEqual({ type: "data-notice", data: { message: "Fixture title model price is unknown" }, transient: true });
    expect(result.chunks).toContainEqual({ type: "data-title", data: { title: "hi" }, transient: true });
    expect(result.done.error).toBeUndefined();
  });

  it("a continuation extends the stored assistant message whatever id is passed", async () => {
    const stored = { id: "a-msg", role: "assistant", parts: [{ type: "text", text: "Earlier" }] };
    const r = await turn({ history: [userMsg, stored] as never, continuation: true, responseMessageId: "ignored", run: runHandle() });
    expect(r.done.responseMessage.id).toBe("a-msg");
    expect(h.resolveModel.mock.calls[0][1].usage).toMatchObject({ messageId: "a-msg", runId: "run-1", rootBudgetId: "a-msg" });
    expect(h.updateMessageParts).toHaveBeenCalledWith("c1", expect.objectContaining({ id: "a-msg" }), expect.anything(), expect.anything());
    expect(h.upsertMessage).not.toHaveBeenCalled();
  });

  it("keeps a delegated child and its continuation on the persisted root budget", async () => {
    const authorize = vi.fn(async () => {});
    const delegation = { task: { id: "child", rootMessageId: "root-reply", mode: "sync", depth: 1, ancestry: [] }, authorize } as unknown as NonNullable<TurnOptions["delegation"]>;
    await turn({ delegation, responseMessageId: "child-reply", run: runHandle() });
    expect(h.resolveModel.mock.calls[0][1].usage).toMatchObject({ messageId: "child-reply", rootBudgetId: "root-reply" });
    vi.clearAllMocks();
    await turn({ delegation, continuation: true, history: [userMsg, { id: "child-reply", role: "assistant", parts: [{ type: "text", text: "Earlier" }] }] as never, run: runHandle() });
    expect(h.resolveModel.mock.calls[0][1].usage).toMatchObject({ messageId: "child-reply", rootBudgetId: "root-reply" });
  });

  it("a persist override replaces persistAssistantTurn (no save, no tool log, no memory extraction here)", async () => {
    const persist = vi.fn(async () => {});
    const r = await turn({ persist, responseMessageId: "msg-pre" });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "c1",
        userId: "u1",
        botId: null,
        responseMessage: expect.objectContaining({ id: "msg-pre" }),
        isContinuation: false,
        parentId: "u-msg",
        background: false,
        extra: expect.objectContaining({ billingSource: "org", model: "m", appId: "app1" }),
      }),
      { error: undefined },
    );
    expect(h.upsertMessage).not.toHaveBeenCalled();
    expect(h.setCurrentLeaf).not.toHaveBeenCalled();
    expect(h.scheduleMemoryExtraction).not.toHaveBeenCalled();
    expect(r.done.error).toBeUndefined();
  });

  it("a persist override that throws still closes the toolset and resolves done", async () => {
    const persist = vi.fn(async () => {
      throw new Error("lease lost");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await turn({ persist });
    expect(r.done.responseMessage.parts.length).toBeGreaterThan(0);
    expect(h.close).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it("background (a routine's first segment) adds the note, reaches resolveModel and skips memory extraction", async () => {
    await turn({ background: true });
    expect(systemText()).toContain("## Background run");
    expect(h.resolveModel.mock.calls[0][1]).toMatchObject({ purpose: "chat", background: true });
    expect(h.buildToolset.mock.calls[0][0]).toMatchObject({ background: true });
    expect(h.upsertMessage).toHaveBeenCalled();
    expect(h.scheduleMemoryExtraction).not.toHaveBeenCalled();
  });

  it("not background (every chat turn, routine continuations): no note, memory extraction scheduled", async () => {
    await turn();
    expect(systemText()).not.toContain("## Background run");
    expect(h.resolveModel.mock.calls[0][1]).toMatchObject({ background: false });
    expect(h.scheduleMemoryExtraction).toHaveBeenCalledWith("c1");
  });

  it("interactive and the run handle are passed to resolveModel", async () => {
    const run = runHandle();
    await turn({ interactive: true, run });
    expect(h.resolveModel.mock.calls[0][1]).toMatchObject({ interactive: true, run });
    vi.clearAllMocks();
    await turn();
    expect(h.resolveModel.mock.calls[0][1]).toMatchObject({ interactive: undefined, run: undefined });
  });
});

describe("a voice chat that opens with a spoken line", () => {
  it("sends the model a history that starts with the user, and still titles the chat", async () => {
    vi.clearAllMocks();
    h.buildToolset.mockResolvedValue({ tools: {}, skills: [], delegates: [], approval: () => undefined, warnings: [], close: h.close });
    useModel(streamOf(reply("Found them")));
    await turn({
      conversation: { id: "c1", userId: "u1", title: "New chat" } as never,
      history: [{ id: "ack", role: "assistant", parts: [{ type: "text", text: "Let me check" }] }, userMsg] as never,
    });
    expect(model.doStreamCalls[0].prompt.filter((m) => m.role !== "system").map((m) => m.role)).toEqual(["user"]);
    await vi.waitFor(() => expect(h.generateTitle).toHaveBeenCalled());
  });
});
