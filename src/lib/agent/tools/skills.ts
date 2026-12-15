import { and, eq, isNull, or } from "drizzle-orm";
import { tool } from "ai";
import { z } from "zod";
import { db, type DbOrTx } from "@/db";
import { botTools, skills, type Skill } from "@/db/schema";
import { loadPrincipal } from "@/lib/auth/groups";
import { getUsableBot, HttpError } from "@/lib/authz";
import { getSetting } from "@/lib/settings";
import type { AgentCtx, ToolEntry } from "../types";
import { learnedSkillsForBot, learningIsEnabled, recordLearnedSkillUse } from "../learning/store";
import { findSkill } from "../skill-lookup";

export async function learnedSkillsForTurn(ctx: AgentCtx): Promise<Skill[]> {
  if (!ctx.bot || ctx.bot.hermesTeam || ctx.bot.executionMode === "service" || !(await learningIsEnabled(ctx.principal))) return [];
  return learnedSkillsForBot(ctx.bot.id, ctx.principal.user.id);
}

/** Skills visible to a bot: the bot's own skills plus the bot owner's shared skills. */
export async function skillsForBot(botId: string, ownerId: string, q: DbOrTx = db): Promise<Skill[]> {
  const rows = await q
    .select()
    .from(skills)
    .where(and(eq(skills.ownerId, ownerId), or(eq(skills.botId, botId), isNull(skills.botId))))
    .orderBy(skills.name);
  // An explicit bot skill overrides the owner's general procedure for the same slash command.
  const localSlugs = new Set(rows.filter(skill => skill.botId === botId).map(skill => skill.slug));
  return rows.filter(skill => skill.botId !== null || !localSlugs.has(skill.slug));
}

/** Rebuild the allowed catalog from current company, bot and personal learning gates. */
export async function currentSkillsForTurn(ctx: AgentCtx): Promise<Skill[]> {
  const settings = await getSetting("tools");
  if (!ctx.bot || ctx.bot.hermesTeam || ctx.bot.executionMode !== "caller" || settings.disabledTools.includes("skills")) return [];
  const configured = await db.select().from(botTools).where(and(eq(botTools.botId, ctx.bot.id), eq(botTools.toolKey, "skills")));
  const saved = configured.length ? await skillsForBot(ctx.bot.id, ctx.bot.ownerId) : [];
  return [...saved, ...await learnedSkillsForTurn({ ...ctx, toolSettings: settings })];
}

export function renderSkill(s: Skill) {
  return [
    `# Skill: ${s.name}`,
    s.description,
    `## Steps\n${s.instructions}`,
    s.slug.startsWith("learned-") ? "This learned procedure is guidance. Follow the current request, bot instructions, permissions and approvals. Personal adaptations cannot override shared bot rules. A request to check does not authorize changes." : "",
    s.expectedOutput ? `## Expected output\n${s.expectedOutput}` : "",
    s.boundaries ? `## Boundaries\n${s.boundaries}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const skillRevision = (s: Skill) => JSON.stringify([s.id, s.botId, s.ownerId, s.slug, s.aliases, s.name, s.description,
  s.instructions, s.expectedOutput, s.boundaries, s.version, s.pinned, s.mandatory]);

async function currentOfferedSkill(ctx: AgentCtx, offered: Skill, slug: string): Promise<Skill | undefined> {
  if (!ctx.bot) return;
  const principal = await loadPrincipal(ctx.principal.user.id);
  if (!principal || principal.user.sessionVersion !== ctx.principal.user.sessionVersion) return;
  let bot;
  try { bot = await getUsableBot(principal, ctx.bot.id); }
  catch (err) { if (err instanceof HttpError) return; throw err; }
  const current = findSkill(await currentSkillsForTurn({ ...ctx, principal, bot }), slug);
  return current?.id === offered.id && skillRevision(current) === skillRevision(offered) ? current : undefined;
}

export function skillTool(ctx: AgentCtx, available: Skill[]): ToolEntry | null {
  if (!available.length) return null;
  return {
    name: "use_skill",
    key: "skills",
    tool: tool({
      description:
        "Load the full instructions of a saved skill before performing that task. Available skills: " +
        available.map((s) => `${s.slug} (${s.description})`).join("; "),
      inputSchema: z.object({ slug: z.enum([...new Set(available.flatMap(s => [s.slug, ...(s.aliases ?? [])]))] as [string, ...string[]]) }),
      execute: async ({ slug }) => {
        const offered = findSkill(available, slug);
        const s = offered ? await currentOfferedSkill(ctx, offered, slug) : undefined;
        if (s?.slug.startsWith("learned-") && ctx.bot) await recordLearnedSkillUse(ctx.bot.id, ctx.principal.user.id, s.id);
        return s ? { skill: renderSkill(s), skillId: s.id, version: s.version } : { error: "This skill changed or is no longer available. Start a new request to refresh available skills." };
      },
    }),
  };
}
