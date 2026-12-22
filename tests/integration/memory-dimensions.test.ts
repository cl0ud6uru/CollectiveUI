import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { embedTexts } from "@/lib/llm";
import { selectMemories } from "@/lib/agent/memory";

vi.mock("@/lib/llm", async (original) => ({ ...(await original<typeof import("@/lib/llm")>()), embedTexts: vi.fn(async () => [[1, 0, 0]]) }));

const suite = process.env.DATABASE_URL ? describe : describe.skip;

suite("memory recall after the embedding model changed (integration)", () => {
  const userId = `it-memory-${process.pid}-${Date.now()}`;
  beforeAll(async () => {
    const { db, schema } = await import("@/db");
    await db.insert(schema.users).values({ id: userId, upn: `${userId}@it.local`, name: "Memory Test", authSource: "ldap" });
    await db.insert(schema.memories).values([
      { userId, content: "pinned", pinned: true, embedding: [1, 0] },
      { userId, content: "old model, newest", embedding: [1, 0], updatedAt: new Date("2026-03-01") },
      { userId, content: "far", embedding: [0, 1, 0], updatedAt: new Date("2026-02-01") },
      { userId, content: "near", embedding: [1, 0.1, 0], updatedAt: new Date("2026-01-01") },
      { userId, content: "never embedded", updatedAt: new Date("2025-12-01") },
    ]);
  });
  afterAll(async () => {
    const { db, pool, schema } = await import("@/db");
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await pool.end();
  });

  it("ranks compatible vectors and falls back to recent memories for the rest", async () => {
    const recalled = await selectMemories({ userId, botId: null, query: "x" });
    expect(recalled.map((m) => m.content)).toEqual(["pinned", "near", "far", "old model, newest", "never embedded"]);
  });

  it("still recalls pinned and recent memories when no stored vector fits", async () => {
    vi.mocked(embedTexts).mockResolvedValueOnce([[1, 0, 0, 0]]);
    const recalled = await selectMemories({ userId, botId: null, query: "x", limit: 3 });
    expect(recalled.map((m) => m.content)).toEqual(["pinned", "old model, newest", "far"]);
  });
});
