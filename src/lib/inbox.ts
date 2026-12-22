import { and, count, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agentRuns, bots, conversations, inboxItems } from "@/db/schema";
import type { Principal } from "@/lib/auth/groups";
import { filterTeamConversationViews } from "@/lib/hermes-team/conversations";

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

export type WaitingApproval = { runId: string; conversationId: string; botName: string | null; title: string; since: Date };

/**
 * Chats paused for this person's approval that the listed Inbox items don't already announce. Only routines write an
 * approval item; an interactive chat just waits, so the Inbox looks these up live.
 */
export async function loadWaitingApprovals(p: Principal, items: Pick<typeof inboxItems.$inferSelect, "kind" | "conversationId" | "readAt">[]): Promise<WaitingApproval[]> {
  const rows = await db.select({ runId: agentRuns.id, conversationId: agentRuns.conversationId, botName: bots.name, title: conversations.title, since: agentRuns.updatedAt })
    .from(agentRuns)
    .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
    .leftJoin(bots, eq(bots.id, agentRuns.botId))
    .where(and(eq(agentRuns.userId, p.user.id), eq(conversations.userId, p.user.id), eq(agentRuns.status, "waiting"), isNull(agentRuns.cancelRequestedAt)))
    .orderBy(desc(agentRuns.updatedAt)).limit(50);
  const announced = new Set(items.filter((i) => i.kind === "approval" && !i.readAt).map((i) => i.conversationId));
  const visible = await filterTeamConversationViews(p, rows, (row) => row.conversationId);
  return visible.filter((row) => !announced.has(row.conversationId));
}
