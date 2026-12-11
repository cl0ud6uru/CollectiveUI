import { getToolOrDynamicToolName, isToolUIPart } from "ai";
import { and, eq } from "drizzle-orm";
import { db, type DbOrTx } from "@/db";
import { botTools, conversations, messages, type Conversation, type Message } from "@/db/schema";
import type { PortalUIMessage } from "@/lib/chat/store";
import { getSetting } from "@/lib/settings";

export async function personalLearningPath(conv: Conversation, path: Message[], q: DbOrTx) {
  // Assistant replies in a continued chat can repeat the sharer's words. Only new user
  // statements are personal evidence in that chat, even when the recipient asks for a summary.
  const recipientTurns = (rows: Message[]) => rows.filter(row => row.role === "user" && row.metadata?.inheritedFromSharedChat !== true);
  if (path.some(row => row.metadata?.inheritedFromSharedChat === true)) return recipientTurns(path);

  // Old shares inserted their entire transcript with the conversation in one transaction.
  // Compare exact database timestamps: JavaScript dates could also match an ordinary later turn in the same millisecond.
  const root = path[0];
  if (conv.source !== "chat" || !root || root.parentId !== null || root.createdAt.getTime() !== conv.createdAt.getTime()) return path;
  const initialRows = await q.select({ id: messages.id }).from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(conversations.id, conv.id), eq(messages.createdAt, conversations.createdAt)));
  const initialIds = new Set(initialRows.map(row => row.id));
  let end = 0;
  while (end < path.length && initialIds.has(path[end].id)) end++;
  const prefix = path.slice(0, end);
  if (!prefix.some(row => row.role === "user") || !prefix.some(row => row.role === "assistant")) return path;
  return recipientTurns(path.slice(end));
}

/**
 * Automatic extraction is a separate write, so a grant/approval for one remember call
 * does not authorize it. Respect the current bot and organization memory policy.
 */
export async function memoryConsentRequired(botId: string | null, q: DbOrTx = db) {
  const settings = await getSetting("tools", q);
  if (settings.disabledTools.includes("memory") || settings.enforcedApproval.some(name => name === "memory" || name === "remember")) return true;
  if (!botId) return false;
  const [memory] = await q.select({ approval: botTools.approval }).from(botTools)
    .where(and(eq(botTools.botId, botId), eq(botTools.toolKey, "memory")));
  return memory?.approval === "ask";
}

/**
 * Stored server tool state is the consent evidence, never transcript/model claims.
 * Check the entire conversation, including old turns and inactive branches. Without
 * a reliable semantic equivalence check, conservatively keep this source inert for
 * automatic writes rather than risk saving a paraphrase of a denied fact.
 */
export function hasUnapprovedMemoryWrite(rows: Pick<Message, "role" | "parts">[]) {
  return rows.some(row => row.role === "assistant" && (row.parts as PortalUIMessage["parts"]).some(part => {
    if (!isToolUIPart(part) || getToolOrDynamicToolName(part) !== "remember") return false;
    return part.approval?.approved === false || part.state !== "output-available" || part.preliminary === true;
  }));
}
