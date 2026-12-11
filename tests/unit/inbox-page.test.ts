import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { loadInboxPage } from "@/lib/inbox";
import { GET } from "@/app/api/mobile/v1/inbox/route";
import InboxPage from "@/app/(chat)/inbox/page";

const fixture = vi.hoisted(() => ({ client: null as PGlite | null }));
vi.mock("@/lib/session", () => {
  const principal = async () => ({ user: { id: "owner" } });
  return { requirePrincipal: principal, requirePagePrincipal: principal };
});
vi.mock("@/components/bots/inbox-actions", () => ({ InboxActions: "inbox-action", MarkAllRead: "mark-all-read" }));
vi.mock("@/components/page-frame", () => ({ PageFrame: "inbox-frame" }));
vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("@/db/schema");
  fixture.client = new PGlite();
  return { db: drizzle(fixture.client, { schema }), schema };
});

beforeAll(async () => {
  await fixture.client!.exec(`CREATE TABLE inbox_items (id text, user_id text, kind text, title text, body text,
    conversation_id text, routine_run_id text, created_at timestamptz, read_at timestamptz);
    INSERT INTO inbox_items (id,user_id,kind,title,created_at,read_at)
      SELECT n::text, 'owner', 'task_result', 'Result', to_timestamp(n), CASE WHEN n>0 THEN now() END FROM generate_series(0,100) n;
    INSERT INTO inbox_items (user_id) VALUES ('another-user');`);
});
afterAll(async () => { await fixture.client!.close(); });

it("provides Mark all read with the whole account count on web and mobile", async () => {
  const page = await loadInboxPage("owner");
  expect(page.items).toHaveLength(100);
  expect(page.items.every(item => item.readAt)).toBe(true);
  expect(page.unreadCount).toBe(1);
  expect((await InboxPage()).props.actions.type).toBe("mark-all-read");
  expect(await (await GET()).json()).toMatchObject({ unreadCount: 1 });
  await db.update(schema.inboxItems).set({ readAt: new Date() }).where(eq(schema.inboxItems.userId, "owner"));
  expect((await loadInboxPage("owner")).unreadCount).toBe(0);
  expect((await InboxPage()).props.actions).toBe(false);
});
