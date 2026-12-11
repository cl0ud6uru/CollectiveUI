import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const f = vi.hoisted(() => ({ engine: null as PGlite | null }));
vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  f.engine = new PGlite();
  return { db: drizzle(f.engine) };
});
import { db } from "@/db";
import { newGroupReplyAttempt, reclaimGroupReply, releaseGroupReply } from "@/lib/chat/group-reply-attempt";

beforeAll(async () => {
  await f.engine!.exec(`CREATE TABLE conversations (id text PRIMARY KEY, current_leaf_id text);
    CREATE TABLE group_bot_work (id text PRIMARY KEY, conversation_id text, expires_at timestamptz);
    CREATE TABLE messages (id text PRIMARY KEY, conversation_id text, role text, parent_id text, metadata jsonb);`);
}, 45_000);
beforeEach(async () => {
  await f.engine!.exec(`TRUNCATE conversations, messages, group_bot_work;
    INSERT INTO conversations VALUES ('chat','prompt');
    INSERT INTO messages VALUES ('prompt','chat','user',null,'{"replyTo":{"messageId":"source"}}');`);
});
afterAll(async () => { await f.engine!.close(); });

const claim = (attempt: ReturnType<typeof newGroupReplyAttempt>) => db.transaction(tx => reclaimGroupReply(tx, "chat", attempt));

describe("group reply recovery", () => {
  it("allows a single active request until it settles, and preserves prompt metadata", async () => {
    const original = newGroupReplyAttempt("prompt"), retry = newGroupReplyAttempt("prompt");
    await claim(original);
    await expect(claim(retry)).rejects.toThrow("still in progress");
    expect(await releaseGroupReply(original)).toBe(true);
    await claim(retry);
    expect(await releaseGroupReply(original)).toBe(false);
    expect(await releaseGroupReply(retry)).toBe(true);
    expect((await f.engine!.query("SELECT metadata FROM messages")).rows).toEqual([{ metadata: { replyTo: { messageId: "source" } } }]);
  });

  it("waits for a live speaker on an older host that has no whole-turn ownership marker", async () => {
    await f.engine!.exec("INSERT INTO group_bot_work VALUES ('speaker', 'chat', now() + interval '30 seconds')");
    const retry = newGroupReplyAttempt("prompt");
    await expect(claim(retry)).rejects.toThrow("still working");
    await f.engine!.exec("UPDATE group_bot_work SET expires_at = now() - interval '1 second'");
    await expect(claim(retry)).resolves.toBeUndefined();
  });

  it("recovers an expired owner and prevents that owner from committing its answer later", async () => {
    const expired = { ...newGroupReplyAttempt("prompt"), deadline: Date.now() - 1000 };
    await claim(expired);
    const retry = newGroupReplyAttempt("prompt");
    await claim(retry);
    expect(await releaseGroupReply(expired)).toBe(false);
    expect(await releaseGroupReply(retry)).toBe(true);
  });

  it("refuses recovery after the answer commits or the user selects a different branch", async () => {
    await f.engine!.exec("INSERT INTO messages VALUES ('answer','chat','assistant','prompt',null)");
    await expect(claim(newGroupReplyAttempt("prompt"))).rejects.toThrow("chat changed");
    await f.engine!.exec("DELETE FROM messages WHERE id='answer'; UPDATE conversations SET current_leaf_id='other'");
    await expect(claim(newGroupReplyAttempt("prompt"))).rejects.toThrow("chat changed");
  });
});
