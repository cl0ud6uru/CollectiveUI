import { and, eq, gt, sql } from "drizzle-orm";
import { db, type DbOrTx, type Tx } from "@/db";
import { conversations, groupBotWork, messages } from "@/db/schema";
import { HttpError } from "@/lib/http-error";
import { newId } from "@/lib/ids";
import { runConfig } from "@/lib/runs/types";

export type GroupReplyAttempt = { promptId: string; id: string; deadline: number };

export function newGroupReplyAttempt(promptId: string): GroupReplyAttempt {
  return { promptId, id: newId(), deadline: Date.now() + runConfig().runTimeoutMs };
}

/** Reclaim only an unanswered prompt. Lock its row through the check so a finishing or competing request wins once. */
export async function reclaimGroupReply(tx: Tx, conversationId: string, attempt: GroupReplyAttempt) {
  const [prompt] = await tx.select({ metadata: messages.metadata }).from(messages)
    .where(and(eq(messages.id, attempt.promptId), eq(messages.conversationId, conversationId), eq(messages.role, "user"))).for("update");
  if (!prompt) throw new HttpError(404, "Group prompt not found.");
  const [conversation] = await tx.select({ leaf: conversations.currentLeafId }).from(conversations)
    .where(eq(conversations.id, conversationId)).for("update");
  const [answer] = await tx.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.parentId, attempt.promptId), eq(messages.role, "assistant"))).limit(1);
  if (answer || conversation?.leaf !== attempt.promptId) throw new HttpError(409, "The group chat changed. Retry to load the saved conversation.");
  const prior = prompt.metadata?.groupReplyAttempt as GroupReplyAttempt | undefined;
  if (prior && prior.deadline > Date.now()) throw new HttpError(409, "The group reply is still in progress. Retry to check again.");
  // A speaker may still be running on a host deployed before prompt ownership was recorded.
  if (!prior) {
    const [speaker] = await tx.select({ id: groupBotWork.id }).from(groupBotWork)
      .where(and(eq(groupBotWork.conversationId, conversationId), gt(groupBotWork.expiresAt, sql`now()`))).limit(1);
    if (speaker) throw new HttpError(409, "A group member is still working in this chat. Retry to check again.");
  }
  await tx.update(messages).set({ metadata: { ...prompt.metadata, groupReplyAttempt: attempt } }).where(eq(messages.id, attempt.promptId));
}

/** Fence a late completion against a newer attempt. Commit this with the assistant response, including empty responses. */
export async function releaseGroupReply(attempt: GroupReplyAttempt, q: DbOrTx = db) {
  const result = await q.update(messages).set({ metadata: sql`${messages.metadata} - 'groupReplyAttempt'` })
    .where(and(eq(messages.id, attempt.promptId), sql`${messages.metadata}->'groupReplyAttempt'->>'id' = ${attempt.id}`))
    .returning({ id: messages.id });
  return result.length > 0;
}
