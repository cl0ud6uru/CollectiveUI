import { NativeRunBudgetError } from "@/lib/llm/run-budget-policy";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { generateText, Output } from "ai";
import { z } from "zod";
import { db, type DbOrTx } from "@/db";
import { aiApps, conversations, memories, users, type AiApp } from "@/db/schema";
import { embedTexts, newUsageScope, restoreUsageAfterRollback, resolveModel, utilityApp, type UsageScope } from "@/lib/llm";
import { learnedPreferences } from "./learning/store";
import { loadMessageRows, partsToText, pathTo } from "@/lib/chat/store";
import { withNonTeamLearning } from '@/lib/hermes-team/learning';
import { getSetting } from "@/lib/settings";
import { hasUnapprovedMemoryWrite, memoryConsentRequired, personalLearningPath } from "./memory-consent";

export type MemoryRow = { id: string; content: string; pinned: boolean; botId: string | null };

/** Choose memories for the system prompt: pinned first, then most relevant (vector) or most recent. */
export async function selectMemories(opts: {
  userId: string;
  botId: string | null;
  query?: string;
  limit?: number;
  conversationId?: string;
  usage?: UsageScope;
}, q: DbOrTx = db): Promise<MemoryRow[]> {
  const limit = opts.limit ?? 20;
  const scope = and(
    eq(memories.userId, opts.userId),
    opts.botId ? or(isNull(memories.botId), eq(memories.botId, opts.botId)) : isNull(memories.botId),
  );
  const cols = { id: memories.id, content: memories.content, pinned: memories.pinned, botId: memories.botId };
  const pinned = await q.select(cols).from(memories).where(and(scope, eq(memories.pinned, true))).limit(limit);
  const preferences = opts.botId ? await learnedPreferences(opts.userId, opts.botId, Math.min(5, Math.max(0, limit - pinned.length)), q) : [];
  const remaining = limit - pinned.length - preferences.length;
  if (remaining <= 0) return [...pinned, ...preferences];

  let rest: MemoryRow[] = [];
  const vec = opts.query
    ? await embedTexts([opts.query], { userId: opts.userId, botId: opts.botId, conversationId: opts.conversationId }, { ...(q !== db ? { q } : {}), ...(opts.usage ? { usage: opts.usage } : {}) }).catch(error => { if (error instanceof NativeRunBudgetError) throw error; return null; })
    : null;
  if (vec) {
    rest = await q
      .select(cols)
      .from(memories)
      .where(and(scope, eq(memories.pinned, false), sql`vector_dims(${memories.embedding}) = ${vec[0].length}`))
      // Vectors from an earlier embedding model may have another size, and comparing those is an error. SQL doesn't
      // promise that the filter runs first; CASE does.
      .orderBy(sql`case when vector_dims(${memories.embedding}) = ${vec[0].length} then ${memories.embedding} <=> ${`[${vec[0].join(",")}]`}::vector end`)
      .limit(remaining);
  }
  if (rest.length < remaining) {
    const seen = new Set(rest.map((r) => r.id));
    const recent = await q
      .select(cols)
      .from(memories)
      .where(and(scope, eq(memories.pinned, false)))
      .orderBy(desc(memories.updatedAt))
      .limit(remaining);
    rest.push(...recent.filter((r) => !seen.has(r.id)).slice(0, remaining - rest.length));
  }
  return [...pinned, ...preferences, ...rest];
}

export async function addMemory(userId: string, botId: string | null, content: string, sourceConversationId?: string, q: DbOrTx = db, abortSignal?: AbortSignal, usage?: UsageScope, mayWrite?: () => Promise<boolean>) {
  abortSignal?.throwIfAborted();
  const [emb] = (await embedTexts([content], { userId, botId, conversationId: sourceConversationId }, { ...(abortSignal ? { abortSignal } : {}), ...(usage ? { usage } : {}), ...(q !== db ? { q, maxRetries: 0 } : {}) }).catch(error => { if (error instanceof NativeRunBudgetError) throw error; return null; })) ?? [];
  abortSignal?.throwIfAborted();
  // Background embeddings can finish after consent changes, too.
  if (mayWrite && !(await mayWrite())) return null;
  abortSignal?.throwIfAborted();
  const [row] = await q
    .insert(memories)
    .values({ userId, botId, content: content.slice(0, 1000), embedding: emb, sourceConversationId })
    .returning({ id: memories.id });
  return row.id;
}

export async function memoryEnabled(userId: string, q: DbOrTx = db) {
  const [u] = await q.select({ prefs: users.prefs }).from(users).where(eq(users.id, userId));
  return u?.prefs?.memoryEnabled !== false;
}

/**
 * Background job: read a finished conversation and store durable facts about the user.
 * Runs in the worker a few minutes after the last message.
 */
export async function extractMemoriesFromConversation(conversationId: string) {
  let total = 0;
  let through: number | undefined;
  for (;;) {
    const batch = await extractMemoryBatch(conversationId, through);
    total += batch.added;
    if (!batch.more) return total;
    through = batch.through;
  }
}

const MEMORY_TURNS_PER_BATCH = 10;
const noMemoryWork = { added: 0, more: false, through: 0 };

async function extractMemoryBatch(conversationId: string, through?: number) {
  let usage: UsageScope | undefined;
  try {
    return await withNonTeamLearning(conversationId, noMemoryWork, async q => {
      // Only extraction jobs take this lock. A retry sees the previous job's committed checkpoint,
      // while conversation turns remain free to arrive during model and embedding calls.
      await q.execute(sql`select pg_advisory_xact_lock(hashtextextended('memory-extraction:' || ${conversationId}, 0))`);
      const [conv] = await q.select().from(conversations).where(eq(conversations.id, conversationId));
      if (!conv || !(await memoryEnabled(conv.userId, q))) return noMemoryWork;
      const rows = await loadMessageRows(conversationId, q);
      const mayExtract = async () => (await memoryEnabled(conv.userId, q)) && !(await memoryConsentRequired(conv.botId, q)) &&
        (await getSetting("tools", q)).learningRequireApproval !== true &&
        !hasUnapprovedMemoryWrite(await loadMessageRows(conversationId, q));
      if (hasUnapprovedMemoryWrite(rows) || !(await mayExtract())) return noMemoryWork;
      const path = await personalLearningPath(conv, pathTo(rows, conv.currentLeafId), q);
      const since = conv.memoryProcessedAt?.getTime() ?? 0;
      const pending = path.map((message, index) => ({ message, index }))
        .filter(({ message }) => message.role === "user" && message.createdAt.getTime() > since &&
          (through === undefined || message.createdAt.getTime() <= through))
        .sort((a, b) => a.message.createdAt.getTime() - b.message.createdAt.getTime());
      if (!pending.length) return noMemoryWork;
      // Bound this job to its original backlog. A later message gets its own debounced job.
      const lastTimestamp = through ?? pending[pending.length - 1].message.createdAt.getTime();
      const checkpoint = pending[Math.min(MEMORY_TURNS_PER_BATCH, pending.length) - 1].message.createdAt;
      // Imported turns can share an exact timestamp. Commit the whole tie together so a retry cannot skip one.
      const batch = pending.filter(({ message }) => message.createdAt <= checkpoint);

      let convApp: AiApp | undefined;
      if (conv.appId) [convApp] = await q.select().from(aiApps).where(eq(aiApps.id, conv.appId));
      const app = await utilityApp(convApp, q);
      if (!app) return noMemoryWork;

      const scope = usage = newUsageScope({}, q);
      let added = 0;
      for (let offset = 0; offset < batch.length; offset += MEMORY_TURNS_PER_BATCH) {
        if (offset && !(await mayExtract())) return { ...noMemoryWork, added };
        const turns = batch.slice(offset, offset + MEMORY_TURNS_PER_BATCH).sort((a, b) => a.index - b.index);
        const last = turns[turns.length - 1].index;
        const end = last + (path[last + 1]?.role === "assistant" ? 2 : 1);
        const start = Math.max(0, end - MEMORY_TURNS_PER_BATCH * 2);
        // Retain recent context when it fits. Widely separated turns still get their text and first response.
        const transcriptRows = turns[0].index >= start ? path.slice(start, end) : turns.flatMap(({ message, index }) =>
          path[index + 1]?.role === "assistant" ? [message, path[index + 1]] : [message]);
        const abortSignal = AbortSignal.timeout(60000);
        const existing = await selectMemories({ userId: conv.userId, botId: conv.botId, limit: 50 }, q);
        const transcript = transcriptRows
          .map(m => `${m.role.toUpperCase()}: ${partsToText(m.parts).slice(0, 2000)}`)
          .join("\n\n");
        const generation = generateText({
          model: (await resolveModel(app, { purpose: "memory", userId: conv.userId, botId: conv.botId, conversationId, usage: scope, q })).model,
          output: Output.object({
            schema: z.object({
              memories: z
                .array(z.object({ content: z.string(), shared: z.boolean() }))
                .describe("New durable facts. Empty if nothing worth remembering."),
            }),
          }),
          instructions: `You maintain long-term memory for an AI assistant at work. Extract durable, useful facts about the USER
      (role, team, projects, preferences, recurring tasks, tools they use). Ignore one-off requests, secrets, passwords and
      sensitive personal data. Do not repeat facts already known. Mark shared=true if the fact is useful to any assistant,
      false if it only matters to this specific bot.

      Already known:
      ${existing.map((m) => `- ${m.content}`).join("\n") || "(nothing)"}`,
          prompt: transcript,
          abortSignal, maxRetries: 0,
        });
        const { output } = await generation.finally(async () => { await Promise.allSettled(scope.pending); });

        // A delayed result cannot outlive a denial or consent change during generation.
        if (!(await mayExtract())) return { ...noMemoryWork, added };

        for (const m of output?.memories.slice(0, 5) ?? []) {
          if (!m.content.trim()) continue;
          const id = await addMemory(conv.userId, m.shared || !conv.botId ? null : conv.botId, m.content.trim(), conversationId, q, abortSignal, usage, mayExtract);
          if (!id) return { ...noMemoryWork, added };
          added++;
        }
      }
      // The checkpoint counts user turns present in the prompt, even when a newer turn has already arrived.
      await q.update(conversations).set({ memoryProcessedAt: checkpoint }).where(eq(conversations.id, conversationId));
      return { added, more: batch.length < pending.length, through: lastTimestamp };
    });
  } catch (err) {
    await restoreUsageAfterRollback(usage);
    throw err;
  }
}
