import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { finishPart, text, userMessage } from "./helpers/run-streams";

const f = vi.hoisted(() => ({ engine: null as PGlite | null }));
vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  f.engine = new PGlite();
  return { db: drizzle(f.engine) };
});
vi.mock("@/lib/settings", () => ({ getSetting: async () => ({ maxStepsCap: 6 }) }));
vi.mock("@/lib/agent/memory", () => ({ memoryEnabled: async () => false }));
vi.mock("@/lib/agent/toolset", () => ({ buildToolset: async () => ({ warnings: [], skills: [], tools: {}, close: async () => {} }) }));
vi.mock("@/lib/llm", () => ({
  newUsageScope: () => ({ pending: [] }),
  resolveModel: async () => ({
    model: new MockLanguageModelV4({ doStream: async () => ({
      stream: convertArrayToReadableStream([...text("reply", "The answer"), finishPart("stop")]),
    }) }),
    capabilities: { instructionStyle: "legacy" },
  }),
}));

import { db } from "@/db";
import { runGroupTurn } from "@/lib/agent/group";
import { newGroupReplyAttempt, reclaimGroupReply, type GroupReplyAttempt } from "@/lib/chat/group-reply-attempt";
import { insertMessage, loadMessageRows, pathTo, rowToUIMessage } from "@/lib/chat/store";

const prompt = userMessage("prompt", "Please answer");
beforeAll(async () => {
  await f.engine!.exec(`
    CREATE TABLE conversations (id text PRIMARY KEY, current_leaf_id text, updated_at timestamptz);
    CREATE TABLE group_bot_work (id text PRIMARY KEY, conversation_id text, user_id text, bot_id text, expires_at timestamptz);
    CREATE TABLE messages (id text PRIMARY KEY, conversation_id text, parent_id text, role text, parts jsonb, metadata jsonb,
      model text, input_tokens integer, output_tokens integer, billing_source text, provider_kind text, app_id text,
      feedback smallint, search_text text, search_tsv tsvector, created_at timestamptz DEFAULT now());
  `);
}, 45_000);
afterAll(async () => { await f.engine!.close(); });
beforeEach(async () => {
  await f.engine!.exec("TRUNCATE conversations, messages, group_bot_work; INSERT INTO conversations VALUES ('chat', 'prompt');");
  await insertMessage("chat", prompt, null);
});
afterEach(() => vi.restoreAllMocks());

function claim() {
  const attempt = newGroupReplyAttempt(prompt.id);
  return db.transaction(async tx => {
    await reclaimGroupReply(tx, "chat", attempt);
    return attempt;
  });
}

async function turn(attempt: GroupReplyAttempt, onFinish?: () => void) {
  const stream = await runGroupTurn({
    principal: { user: { id: "alice", name: "Alice" } },
    conversation: { id: "chat", userId: "alice", isGroup: true },
    members: [{ bot: { id: "bot", name: "Bot", maxSteps: 3 }, app: { id: "app", provider: "openai" } }],
    history: [prompt], attempt,
  } as Parameters<typeof runGroupTurn>[0]);
  const reader = stream.getReader();
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return chunks;
    if (value.type === "finish") onFinish?.();
    chunks.push(value);
  }
}

describe("group reply stream completion", () => {
  it("sends one finish only after commit and reloads the same answer and token counts", async () => {
    const attempt = await claim();
    const transaction = vi.spyOn(db, "transaction");
    const chunks = await turn(attempt, () => expect(transaction).toHaveResolvedTimes(1));
    expect(chunks.some(c => c.type === "data-group-reply-unsaved" || c.type === "error")).toBe(false);
    expect(chunks.filter(c => c.type === "finish")).toEqual([
      { type: "finish", messageMetadata: { inputTokens: 3, outputTokens: 2, finishedAt: expect.any(Number) } },
    ]);
    expect(chunks.at(-1)?.type).toBe("finish");
    const start = chunks.find(c => c.type === "start");
    const { rows: [chat] } = await f.engine!.query<{ current_leaf_id: string }>("SELECT current_leaf_id FROM conversations");
    expect(chat.current_leaf_id).toBe(start?.messageId);
    const messages = pathTo(await loadMessageRows("chat"), chat.current_leaf_id).map(rowToUIMessage);
    expect(messages).toMatchObject([{ id: prompt.id }, {
      role: "assistant", metadata: { inputTokens: 3, outputTokens: 2, finishedAt: expect.any(Number) },
      parts: expect.arrayContaining([expect.objectContaining({ type: "text", text: "The answer" })]),
    }]);
  });

  it("rolls back, reports a safe error instead of finish, and lets an explicit retry claim the prompt", async () => {
    // Fail the leaf update after inserting the reply and releasing the claim within the transaction.
    await f.engine!.exec("ALTER TABLE conversations ADD CONSTRAINT private_failure CHECK (current_leaf_id = 'prompt')");
    const chunks = await turn(await claim());
    await f.engine!.exec("ALTER TABLE conversations DROP CONSTRAINT private_failure");
    expect(chunks.some(c => c.type === "text-delta")).toBe(true);
    expect(chunks.some(c => c.type === "finish")).toBe(false);
    expect(chunks.slice(-2)).toEqual([
      { type: "data-group-reply-unsaved", transient: true, data: { promptId: prompt.id } },
      { type: "error", errorText: expect.stringMatching(/save/i) },
    ]);
    expect(JSON.stringify(chunks)).not.toMatch(/private_failure|current_leaf_id|constraint|failed query/i);
    expect(await loadMessageRows("chat")).toMatchObject([{ id: prompt.id, metadata: {} }]);
    expect((await turn(await claim())).at(-1)?.type).toBe("finish");
  });

  it("never acknowledges a late reply that lost ownership to another attempt", async () => {
    const current = await claim();
    const chunks = await turn(newGroupReplyAttempt(prompt.id));
    expect(chunks.some(c => c.type === "finish")).toBe(false);
    expect(chunks.at(-1)?.type).toBe("error");
    expect(await loadMessageRows("chat")).toMatchObject([{ id: prompt.id, metadata: { groupReplyAttempt: current } }]);
  });
});
