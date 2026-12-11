import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("repairs legacy skill ownership and collisions while preserving every procedure", async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE TABLE bots (id text PRIMARY KEY, owner_id text NOT NULL);
      CREATE TABLE skills (id text PRIMARY KEY, bot_id text, owner_id text NOT NULL, slug text NOT NULL,
        created_at timestamptz DEFAULT now(), version int DEFAULT 1);
      CREATE UNIQUE INDEX skills_owner_slug_idx ON skills (owner_id, slug);
      INSERT INTO bots VALUES ('bot', 'owner');
      INSERT INTO skills (id, bot_id, owner_id, slug) VALUES
        ('original', 'bot', 'owner', 'brief'),
        ('hidden', 'bot', 'admin', 'brief'),
        ('another', 'bot', 'owner', 'brief-2'),
        ('global', NULL, 'admin', 'other'),
        ('shared-report', NULL, 'owner', 'report'),
        ('shared-report-2', NULL, 'owner', 'report-2'),
        ('hidden-report', 'bot', 'admin', 'report');
    `);
    await pg.exec(readFileSync("src/db/migrations/0072_skill_scope.sql", "utf8"));
    const rows = await pg.query("SELECT id, owner_id, slug FROM skills ORDER BY id");
    expect(rows.rows).toEqual([
      { id: "another", owner_id: "owner", slug: "brief-2" },
      { id: "global", owner_id: "admin", slug: "other" },
      { id: "hidden", owner_id: "owner", slug: "brief-3" },
      { id: "hidden-report", owner_id: "owner", slug: "report-3" },
      { id: "original", owner_id: "owner", slug: "brief" },
      { id: "shared-report", owner_id: "owner", slug: "report" },
      { id: "shared-report-2", owner_id: "owner", slug: "report-2" },
    ]);
    await pg.exec("INSERT INTO skills (id, bot_id, owner_id, slug) VALUES ('copy', 'bot2','owner','brief')");
    await expect(pg.exec("INSERT INTO skills (id, bot_id, owner_id, slug) VALUES ('bad','bot','owner','brief')")).rejects.toThrow(/duplicate key/);
  } finally {
    await pg.close();
  }
}, 30_000);
