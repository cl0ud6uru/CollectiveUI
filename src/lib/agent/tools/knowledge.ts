import { NativeRunBudgetError } from "@/lib/llm/run-budget-policy";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { tool } from "ai";
import { z } from "zod";
import { db } from "@/db";
import { attachments, knowledgeChunks } from "@/db/schema";
import { embedTexts, type EmbedContext, type UsageScope } from "@/lib/llm";
import type { AgentCtx, ToolEntry } from "../types";

export async function searchKnowledge(botId: string, query: string, k = 6, usage: EmbedContext = {}, scope?: UsageScope) {
  const cols = {
    content: knowledgeChunks.content,
    filename: attachments.filename,
    chunkIndex: knowledgeChunks.chunkIndex,
  };
  const vec = await embedTexts([query], { botId, ...usage }, { usage: scope }).catch(error => {
    if (error instanceof NativeRunBudgetError) throw error;
    return null;
  });
  const q = sql`websearch_to_tsquery('english', ${query})`;
  const textRank = sql<number>`ts_rank(${knowledgeChunks.tsv}, ${q})`;
  const queryVector = vec?.[0];
  // Files uploaded without embeddings, or with a different vector dimension, remain searchable by text.
  const compatible = queryVector && sql`vector_dims(${knowledgeChunks.embedding}) = ${queryVector.length}`;
  const textCandidates = db.select({
    ...cols, id: knowledgeChunks.id, lexical: sql<boolean>`true`.as("lexical"),
    distance: sql<number>`-(${textRank})`.as("distance"),
  })
    .from(knowledgeChunks).innerJoin(attachments, eq(attachments.id, knowledgeChunks.attachmentId))
    .where(and(eq(knowledgeChunks.botId, botId), sql`${knowledgeChunks.tsv} @@ ${q}`,
      compatible ? or(isNull(knowledgeChunks.embedding), sql`not (${compatible})`) : undefined))
    .orderBy(desc(textRank), knowledgeChunks.id).limit(k);
  if (!queryVector || !compatible) {
    return (await textCandidates).map(({ content, filename, chunkIndex }) => ({ content, filename, chunkIndex }));
  }
  const distance = sql<number>`${knowledgeChunks.embedding} <=> ${`[${queryVector.join(",")}]`}::vector`;
  const semanticCandidates = db.select({
    ...cols, id: knowledgeChunks.id, lexical: sql<boolean>`false`.as("lexical"),
    distance: distance.as("distance"),
  })
    .from(knowledgeChunks).innerJoin(attachments, eq(attachments.id, knowledgeChunks.attachmentId))
    .where(and(eq(knowledgeChunks.botId, botId), compatible))
    .orderBy(distance, knowledgeChunks.id).limit(k);
  // Interleave the two disjoint top-k lists. Their rank scores use different scales.
  const candidates = unionAll(textCandidates, semanticCandidates).as("candidates");
  return db.select({ content: candidates.content, filename: candidates.filename, chunkIndex: candidates.chunkIndex })
    .from(candidates)
    .orderBy(sql`row_number() over (partition by ${candidates.lexical} order by ${candidates.distance}, ${candidates.id})`, desc(candidates.lexical))
    .limit(k);
}

export function knowledgeTool(ctx: AgentCtx): ToolEntry | null {
  if (!ctx.bot) return null;
  const botId = ctx.bot.id;
  return {
    name: "search_knowledge",
    key: "knowledge",
    tool: tool({
      description: "Search this bot's knowledge files (uploaded documents). Cite the filename when you use a result.",
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => ({
        results: await searchKnowledge(botId, query, 6, { userId: ctx.principal.user.id, conversationId: ctx.conversationId }, ctx.usage),
      }),
    }),
  };
}
