import { loadInboxPage } from "@/lib/inbox";
import { errorResponse, requirePrincipal } from "@/lib/session";

/** Routine and task results and approval requests, newest first (the web Inbox page). */
export async function GET() {
  try {
    const p = await requirePrincipal();
    const { items, unreadCount } = await loadInboxPage(p.user.id);
    return Response.json({
      unreadCount,
      items: items.map((i) => ({
        id: i.id, kind: i.kind, title: i.title, body: i.body, conversationId: i.conversationId,
        createdAt: i.createdAt.toISOString(), read: !!i.readAt,
      })),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
