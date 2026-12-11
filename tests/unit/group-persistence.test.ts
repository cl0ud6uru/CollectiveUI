import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { PortalUIMessage } from "@/lib/chat/store";
const f = vi.hoisted(() => ({ engine: null as PGlite | null,
  onEnd: null as ((input: { responseMessage: PortalUIMessage }) => Promise<void>) | null }));
vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  f.engine = new PGlite();
  return { db: drizzle(f.engine) };
});
vi.mock("ai", async original => ({ ...await original<typeof import("ai")>(), createUIMessageStream: (opts: { onEnd: typeof f.onEnd }) => {
  f.onEnd = opts.onEnd;
  return new ReadableStream({ start(controller) { controller.close(); } });
} }));
vi.mock("@/lib/settings", () => ({ getSetting: async () => ({ maxStepsCap: 6 }) }));
vi.mock("@/lib/agent/memory", () => ({ memoryEnabled: async () => false }));
vi.mock("@/lib/chat/store", async original => ({ ...await original<typeof import("@/lib/chat/store")>(), insertMessage: async () => {} }));
vi.mock("@/lib/delegation/receipts", () => ({ receiveGroupResults: async () => {} }));
import { runGroupTurn } from "@/lib/agent/group";
import { db } from "@/db";
import { toolCalls } from "@/db/schema";

beforeAll(async () => {
  await f.engine!.exec(`
    CREATE TABLE conversations (id text primary key, updated_at timestamptz, current_leaf_id text);
    INSERT INTO conversations VALUES ('chat', now());
    CREATE TABLE messages (id text PRIMARY KEY, metadata jsonb);
    CREATE TABLE tool_calls (id text primary key, provider_call_id text, conversation_id text, message_id text,
      run_id text, user_id text, bot_id text, tool_name text, input jsonb, output jsonb, status text, decided_by text,
      duration_ms integer, created_at timestamptz default now());
  `);
});
afterAll(async () => { await f.engine!.close(); });

describe("group tool audit persistence", () => {
  it.each([["question", "reply"], ["other-branch", "other-branch"]])(
    "saves a group turn without displacing the selected leaf %s", async (selected, expected) => {
      await runGroupTurn({ principal: { user: { id: "alice" } }, conversation: { id: "chat" }, members: [],
        history: [{ id: "question", role: "user", parts: [{ type: "text", text: "Hello" }] }] } as never);
      await f.engine!.query("UPDATE conversations SET current_leaf_id = $1 WHERE id = 'chat'", [selected]);
      await f.onEnd!({ responseMessage: { id: "reply", role: "assistant", parts: [{ type: "text", text: "Answer" }] } });
      const state = await f.engine!.query("SELECT current_leaf_id FROM conversations WHERE id = 'chat'");
      expect(state.rows).toEqual([{ current_leaf_id: expected }]);
    },
  );
  it.each([
    { selected: "previous-answer", text: "", expected: "previous-answer" },
    { selected: "previous-answer", text: "Replacement", expected: "regenerated" },
    { selected: "other-branch", text: "Replacement", expected: "other-branch" },
  ])("regenerates from the previous answer without losing the selected branch ($expected)", async ({ selected, text, expected }) => {
    await f.engine!.query("UPDATE conversations SET current_leaf_id = 'previous-answer' WHERE id = 'chat'");
    await runGroupTurn({ principal: { user: { id: "alice" } }, conversation: { id: "chat" }, members: [],
      history: [{ id: "question", role: "user", parts: [{ type: "text", text: "Hello" }] }],
      replaceLeafId: "previous-answer",
    } as never);
    await f.engine!.query("UPDATE conversations SET current_leaf_id = $1 WHERE id = 'chat'", [selected]);
    await f.onEnd!({ responseMessage: { id: "regenerated", role: "assistant", parts: text ? [{ type: "text", text }] : [] } });
    const state = await f.engine!.query("SELECT current_leaf_id FROM conversations WHERE id = 'chat'");
    expect(state.rows).toEqual([{ current_leaf_id: expected }]);
  });
  it("commits group tool input/output containing NULs and lone surrogates to PostgreSQL JSONB", async () => {
    await runGroupTurn({ principal: { user: { id: "alice" } }, conversation: { id: "chat" }, members: [], history: [] } as never);
    const message: PortalUIMessage = { id: "answer", role: "assistant", parts: [
      { type: "data-speaker", data: { botId: "researcher", name: "Researcher", avatar: null } },
      { type: "dynamic-tool", toolName: "lookup", toolCallId: "call", state: "output-available",
        input: { query: "bad\u0000input\ud800" }, output: { nested: ["result\u0000\udc00", "valid 😀"], "key\u0000": 1 } },
    ] };
    await f.onEnd!({ responseMessage: message });
    const [row] = await db.select().from(toolCalls);
    expect(row).toMatchObject({ botId: "researcher", messageId: "answer", status: "done",
      input: { query: "bad�input�" }, output: { nested: ["result��", "valid 😀"], "key�": 1 } });
    expect(message.parts[1]).toMatchObject({ input: { query: "bad\u0000input\ud800" } });
  });
});

it("fences late group stream completion and releases an empty stream for immediate recovery", async () => {
  const prompt = { id: "claimed-prompt", role: "user", parts: [{ type: "text", text: "Hello" }] };
  const current = { id: "new-attempt", promptId: prompt.id, deadline: Date.now() + 60_000 };
  await f.engine!.query("INSERT INTO messages VALUES ($1, $2::jsonb)", [prompt.id, JSON.stringify({ groupReplyAttempt: current })]);
  await f.engine!.query("UPDATE conversations SET current_leaf_id = $1 WHERE id = 'chat'", [prompt.id]);

  async function complete(attemptId: string, parts: PortalUIMessage["parts"]) {
    await runGroupTurn({ principal: { user: { id: "alice" } }, conversation: { id: "chat" }, members: [],
      history: [prompt], attempt: { ...current, id: attemptId } } as never);
    await f.onEnd!({ responseMessage: { id: "old-answer", role: "assistant", parts } });
    const result = await f.engine!.query("SELECT metadata, current_leaf_id FROM messages, conversations WHERE messages.id = $1", [prompt.id]);
    return result.rows[0];
  }
  expect(await complete("expired-attempt", [{ type: "text", text: "Late response" }]))
    .toEqual({ metadata: { groupReplyAttempt: current }, current_leaf_id: prompt.id });
  expect(await complete(current.id, [])).toEqual({ metadata: {}, current_leaf_id: prompt.id });
});
