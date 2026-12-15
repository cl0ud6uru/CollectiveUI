import { and, count, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { inboxItems } from "@/db/schema";

export async function unreadInboxCount(userId: string) {
  const [row] = await db.select({ count: count() }).from(inboxItems)
    .where(and(eq(inboxItems.userId, userId), isNull(inboxItems.readAt)));
  return row.count;
}

export async function loadInboxPage(userId: string) {
  const [items, unreadCount] = await Promise.all([
    db.select().from(inboxItems).where(eq(inboxItems.userId, userId)).orderBy(desc(inboxItems.createdAt)).limit(100),
    unreadInboxCount(userId),
  ]);
  return { items, unreadCount };
}
