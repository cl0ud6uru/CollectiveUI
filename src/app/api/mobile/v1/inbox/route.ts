import { loadInboxPage, loadWaitingApprovals } from "@/lib/inbox";
import { errorResponse, requirePrincipal } from "@/lib/session";

/** Routine and task results and approval requests, newest first (the web Inbox page). */
export async function GET() {
  try {
    const p = await requirePrincipal();
    const { items, unreadCount } = await loadInboxPage(p.user.id);
    const waiting = await loadWaitingApprovals(p, items);
    return Response.json({
      unreadCount,
      // Chats waiting for approval come first. They have no stored item, so they arrive as already read.
      items: [...waiting.map((w) => ({
        id: `waiting_${w.runId}`, kind: "approval", title: `${w.botName ?? w.title} needs your approval`, body: w.botName ? w.title : null,
        conversationId: w.conversationId, createdAt: w.since.toISOString(), read: true,
      })), ...items.map((i) => ({
        id: i.id, kind: i.kind, title: i.title, body: i.body, conversationId: i.conversationId,
        createdAt: i.createdAt.toISOString(), read: !!i.readAt,
      }))],
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
