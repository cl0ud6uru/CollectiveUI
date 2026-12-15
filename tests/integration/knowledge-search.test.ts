import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const embed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/llm", () => ({ embedTexts: embed }));

describe.skipIf(!process.env.DATABASE_URL)("knowledge search with mixed indexing", () => {
  const ownerId = `knowledge-search-${process.pid}-${Date.now()}`;
  let botId: string;
  beforeAll(async () => {
    const { db, schema } = await import("@/db");
    await db.insert(schema.users).values({ id: ownerId, upn: `${ownerId}@test.invalid`, name: "Knowledge owner", authSource: "ldap" });
    const [bot] = await db.insert(schema.bots).values({ name: "Knowledge", ownerId }).returning();
    botId = bot.id;
    const [attachment] = await db.insert(schema.attachments).values({ userId: ownerId, filename: "notes.txt", storageKey: ownerId, size: 100, mediaType: "text/plain" }).returning();
    await db.insert(schema.knowledgeChunks).values([
      { chunkIndex: 0, content: "The airlock reference is kestrel.", embedding: null },
      { chunkIndex: 1, content: "Routine maintenance.", embedding: [1, 0] },
      { chunkIndex: 2, content: "Old turbines.", embedding: [0, 1] },
      { chunkIndex: 3, content: "The retired engine reference is osprey.", embedding: [0, 1, 0] },
    ].map(chunk => ({ ...chunk, botId, attachmentId: attachment.id })));
  });

  afterAll(async () => {
    const { db, schema, pool } = await import("@/db");
    await db.delete(schema.users).where(eq(schema.users.id, ownerId));
    await pool.end();
  });

  it("retrieves keyword-only matches even when enough vectors exist to fill the result limit", async () => {
    const { searchKnowledge } = await import("@/lib/agent/tools/knowledge");
    embed.mockResolvedValue([[1, 0]]);
    expect((await searchKnowledge(botId, "kestrel", 2)).map(r => r.chunkIndex)).toEqual([0, 1]);
    expect((await searchKnowledge(botId, "osprey", 1)).map(r => r.chunkIndex)).toEqual([3]);
    expect((await searchKnowledge(botId, "unmatched", 2)).map(r => r.chunkIndex)).toEqual([1, 2]);
  });

  it("searches every chunk by text when the embedding provider is unavailable", async () => {
    const { searchKnowledge } = await import("@/lib/agent/tools/knowledge");
    embed.mockResolvedValue(null);
    expect((await searchKnowledge(botId, "maintenance OR kestrel")).map(r => r.chunkIndex).sort()).toEqual([0, 1]);
  });
});
