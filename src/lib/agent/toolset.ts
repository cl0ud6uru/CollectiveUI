import { appResource, withoutAppReference } from "@/lib/mcp/apps-contract";
import { and, eq, inArray } from "drizzle-orm";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { db } from "@/db";
import { aiApps, botTools, groups, mcpServers, toolGrants, type Bot, type McpServer, type Skill } from "@/db/schema";
import { HttpError, listAccessibleMcpServers } from "@/lib/authz";
import type { McpCaller } from "@/lib/mcp/client";
import { cleanDescription } from "@/lib/mcp/hygiene";
import type { IdentitySubject } from "@/lib/mcp/identity";
import { nativeErrorText } from "@/lib/llm/native-errors";
import { isAgentServer } from "@/lib/llm/catalog";
import { sandboxd } from "@/lib/sandbox/client";
import { isHardDenied, requiredIsolation, userMayUseWorkspace } from "@/lib/sandbox/policy";
import { PortalWorkspace } from "@/lib/sandbox/session";
import { touchWorkspaceInstance } from "@/lib/sandbox/store";
import { resolveWorkspace } from "@/lib/workspaces/resolve";
import { getSetting, type SandboxSettings } from "@/lib/settings";
import { slugify } from "@/lib/utils";
import { activeServiceGrants } from "@/lib/bots/service";
import { ENFORCED_APPROVAL_REASON } from "@/lib/bots/service-policy";
import { assertDirectServiceContext, mcpAuthorityBinding } from "@/lib/mcp/authorization";
import { mcpToolsetBinding } from "./toolset-binding";
import { isApprovalEnforced, resolveApproval } from "./approvals";
import { memoryEnabled } from "./memory";
import { knowledgeTool } from "./tools/knowledge";
import { m365Tools } from "./tools/m365";
import { connectedMcpTools, mcpTools, modelToolName } from "./tools/mcp";
import { memoryTools } from "./tools/memory";
import { skillsForBot, skillTool, learnedSkillsForTurn } from "./tools/skills";
import { nativeSearchFor } from "./native-search";
import { webTools } from "./tools/web";
import { adminTools } from "./tools/admin";
import { authorizeArchitectCall } from "./tools/admin-guard";
import { workspaceTools } from "./tools/workspace";
import { workspaceAttachmentTool } from "./tools/workspace-attachment";
import { integratedAgentBrowserTools } from "@/lib/agent-browser/native-integration";
import type { AgentCtx, ToolEntry } from "./types";

import { MAX_DELEGATION_DEPTH } from "@/lib/delegation/policy";
import { assertDelegationPath, delegatedAuthorityBinding, discoverDelegates, type DelegationMode } from "@/lib/coordinator/delegation";
export { MAX_DELEGATION_DEPTH };

export type Toolset = {
  nativeSearch?: import("@/lib/llm/native-search").NativeSearchOptions;
  tools: ToolSet;
  entries: ToolEntry[];
  skills: Skill[];
  delegates: Bot[];
  approval: (opts: { toolCall: { toolName: string; input?: unknown } }) => ReturnType<typeof resolveApproval> | { type: "denied" | "user-approval"; reason: string };
  approvalBinding?: string;
  /** Signs tool approvals: `approvalBinding` without remembered "Always allow" grants (see mcpAuthorityBinding). */
  approvalSigningBinding?: string;
  close: () => Promise<void>;
  warnings: string[];
  /** The person's workspace, when this bot has workspace tools (its description goes into the instructions). */
  workspace: PortalWorkspace | null;
  /** Per-tool timeouts for streamText (`{toolName}Ms`). */
  timeout?: { tools: Record<string, number> };
};

const EMPTY: Toolset = {
  tools: {},
  entries: [],
  skills: [],
  delegates: [],
  approval: () => undefined,
  close: async () => {},
  warnings: [],
  workspace: null,
};

/**
 * The acting person's bot-bound private workspace for this turn. A delegated bot reuses a handle only when it resolves
 * to the same bot; otherwise it receives its own binding or the owner's legacy fallback.
 */
async function workspaceFor(ctx: AgentCtx, settings: SandboxSettings, warnings: string[], closers: (() => Promise<void>)[]) {
  if (!userMayUseWorkspace(ctx.principal, settings)) {
    warnings.push("Workspace tools aren't enabled for you, so this bot can't run commands or edit files.");
    return null;
  }
  const client = sandboxd();
  if (!client) {
    warnings.push("Workspaces aren't set up on this server.");
    return null;
  }
  if (ctx.workspace && ctx.workspaceBotId === ctx.bot?.id) return ctx.workspace;
  if (!ctx.bot) return null;
  const resolved = await resolveWorkspace({ principal: ctx.principal, botId: ctx.bot.id, createIfMissing: true });
  if (!resolved) return null;
  const userId = ctx.principal.user.id;
  let lastTouch = 0;
  const ws = new PortalWorkspace({
    client,
    ref: async () => resolved.sandboxRef,
    runtimeProfileKey: resolved.runtimeProfileKey === "legacy" ? undefined : resolved.runtimeProfileKey,
    // Only template artifacts need an instance-pinned download. Legacy artifacts keep the historical
    // selector-free behavior so their Open action still opens the legacy workspace browser.
    instanceId: resolved.templateVersionId ? resolved.instanceId : undefined,
    isolation: requiredIsolation(settings),
    onUse: () => {
      if (Date.now() - lastTouch < 60_000) return;
      lastTouch = Date.now();
      void touchWorkspaceInstance(resolved.instanceId, userId).catch(() => {});
    },
  });
  ctx.workspace = ws;
  ctx.workspaceBotId = ctx.bot.id;
  closers.push(() => ws.close());
  return ws;
}

export async function buildToolset(ctx: AgentCtx): Promise<Toolset> {
  const bot = ctx.bot;
  if (!bot) return { ...EMPTY, ...await nativeSearchFor(ctx) };
  await assertDirectServiceContext(ctx);
  // Agent servers (Hermes) bring their own tools, memory and skills; portal tools don't apply.
  if (isAgentServer(ctx.app.provider)) return EMPTY;
  if (!ctx.app.supportsTools) return { ...EMPTY, warnings: ["This bot's model endpoint does not support tools."] };

  const delegatedBinding = ctx.delegationPath?.some(edge => edge.mode === "coordinator") ? await delegatedAuthorityBinding(ctx, true) : null;

  const disabled = new Set(ctx.toolSettings.disabledTools);
  const configured = (await db.select().from(botTools).where(eq(botTools.botId, bot.id))).filter(
    (t) => !disabled.has(t.toolKey) && !(t.toolKey.startsWith("mcp:") && disabled.has("mcp")),
  );
  const hosted = await nativeSearchFor(ctx, configured);
  const modes = new Map(configured.map((t) => [t.toolKey, t.approval]));
  const workspaceApprovals = configured.find((t) => t.toolKey === "workspace")?.config?.approvals ?? {};
  const entries: ToolEntry[] = [];
  const closers: (() => Promise<void>)[] = [];
  const warnings: string[] = [...hosted.warnings];
  let skills: Skill[] = [];
  const mcpServerIds: string[] = [];
  let workspace: PortalWorkspace | null = null;
  const timeouts: Record<string, number> = {};
  const bindings: string[] = [], signingBindings: string[] = [];

  const web = webTools(ctx);
  for (const t of configured) {
    try {
      switch (t.toolKey) {
        case "agent_browser": {
          const browser = await integratedAgentBrowserTools(ctx);
          entries.push(...browser.entries);
          closers.push(browser.close);
          break;
        }
        case "web_search":
          entries.push(web.web_search);
          break;
        case "fetch_url":
          entries.push(web.fetch_url);
          break;
        case "knowledge": {
          const k = knowledgeTool(ctx);
          if (k) entries.push(k);
          break;
        }
        case "memory":
          if (await memoryEnabled(ctx.principal.user.id)) entries.push(...memoryTools(ctx));
          break;
        case "skills": {
          skills = await skillsForBot(bot.id, bot.ownerId);
          break;
        }
        case "m365":
          entries.push(...m365Tools(ctx));
          break;
        case "workspace": {
          const settings = await getSetting("sandbox");
          workspace = await workspaceFor(ctx, settings, warnings, closers);
          if (workspace) {
            entries.push(...workspaceTools(workspace, settings));
            // Imports require a file uploaded in this conversation. Delegated
            // children contain text assignments and cannot relay import approvals.
            if (ctx.depth === 0) entries.push(workspaceAttachmentTool(ctx, workspace));
            // The command's own limit ends it first; this only catches a lost stream.
            timeouts.workspace_bashMs = (settings.commandTimeoutSec + 30) * 1000;
          }
          break;
        }
        default:
          if (t.toolKey.startsWith("mcp:")) mcpServerIds.push(t.toolKey.slice(4));
      }
    } catch (err) {
      warnings.push(`Tool "${t.toolKey}" is unavailable right now. ${nativeErrorText(err)}`);
    }
  }

  if (!disabled.has("skills") && bot.executionMode !== "service") {
    try {
      skills.push(...await learnedSkillsForTurn(ctx));
    } catch (err) {
      warnings.push(`Learned procedures are unavailable right now. ${nativeErrorText(err)}`);
    }
    const s = skillTool(ctx, skills);
    if (s) entries.push(s);
  }

  // Installation receipt and fresh actor/session checks, repeated at every dispatch.
  if ((await getSetting("architectBot")).botId === bot.id) {
    try { await authorizeArchitectCall(ctx); entries.push(...adminTools(ctx)); }
    catch { /* Unavailable, non-admin, group and unattended turns receive no admin tools. */ }
  }

  // MCP servers: one access check for all of them. Servers with an accepted tool snapshot connect lazily, on
  // their first tool call; older ones without a snapshot yet connect now, in parallel, so one slow server doesn't
  // hold up the others. A failing server only removes its own tools.
  if (mcpServerIds.length) {
    const serviceGrants = bot.executionMode === "service" ? await activeServiceGrants(bot.id) : [];
    const accessible = new Map((bot.executionMode === "service"
      ? await db.select().from(mcpServers).where(inArray(mcpServers.id, mcpServerIds))
      : await listAccessibleMcpServers(ctx.principal)).map((s) => [s.id, s]));
    const servers = mcpServerIds
      .flatMap((id) => {
        const server = accessible.get(id);
        if (!server) warnings.push("One of this bot's MCP servers isn't available to you, so its tools are missing.");
        return server ? [server] : [];
      })
      .sort((a, b) => a.id.localeCompare(b.id)); // stable catalog and approval binding regardless of database row order
    const caller: McpCaller = { subject: await identitySubject(ctx, servers), botId: bot.id, conversationId: ctx.conversationId };
    const taken = new Set<string>();
    const configs = new Map(configured.map((t) => [t.toolKey, t.config ?? null]));
    const opts = async (s: McpServer) => {
      const config = configs.get(`mcp:${s.id}`) ?? null;
      const grants = serviceGrants.filter((g) => g.serverId === s.id);
      if (bot.executionMode === "service" && (!s.toolsSnapshot || !["enabled", "needs_review"].includes(s.status) || !grants.length))
        throw new HttpError(403, "A service-bot connector grant is unavailable. Ask an admin to review and publish it.");
      const identityGroups = s.identityHeader && caller.subject.kind === "user" ? caller.subject.groups : [];
      const binding = await mcpAuthorityBinding(ctx, s, config, grants, identityGroups);
      bindings.push(binding);
      signingBindings.push(await mcpAuthorityBinding(ctx, s, config, grants, identityGroups, { rememberedApprovals: false }));
      return { caller, config, taken: new Set<string>(), authority: { ctx, binding, grants }, apps: { audience: 'model' as const } };
    };
    const results = await Promise.allSettled(servers.map(async (s) => (s.toolsSnapshot ? mcpTools(s, await opts(s)) : connectedMcpTools(s, await opts(s)))));
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        for (const entry of r.value.entries) {
          if (entry.mcp) entry.name = modelToolName(servers[i], entry.mcp.tool, taken);
          entries.push(entry);
        }
        closers.push(r.value.close);
        const skipped = r.value.skipped ?? [];
        if (skipped.length) {
          const names = skipped.slice(0, 5).map((name) => `"${cleanDescription(name)}"`).join(", ");
          warnings.push(`Some tools from "${servers[i].name}" were left out because their input format isn't supported: ${names}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ""}. Its other tools still work.`);
        }
      } else {
        if (bot.executionMode === "service") throw r.reason;
        warnings.push(`"${servers[i].name}" is unavailable right now. ${nativeErrorText(r.reason)}`);
      }
    });
  }

  // Specialist bots this bot can delegate to (chief-of-staff pattern).
  const choices = await discoverDelegates(ctx);
  const delegates = choices.map(choice => choice.bot);
  for (const choice of choices) {
    const [receiverApp] = ctx.awaitTask ? await db.select().from(aiApps).where(eq(aiApps.id, choice.bot.appId!)) : [];
    const receiverTools = ctx.awaitTask && receiverApp?.provider !== "hermes" ? await db.select().from(botTools).where(eq(botTools.botId, choice.bot.id)) : [];
    const mcpIds = receiverTools.filter(t => t.toolKey.startsWith("mcp:")).map(t => t.toolKey.slice(4));
    const servers = mcpIds.length ? await db.select().from(mcpServers).where(inArray(mcpServers.id, mcpIds)) : [];
    const hasApp = servers.some(server => {
      const selected = receiverTools.find(t => t.toolKey === `mcp:${server.id}`)?.config?.tools;
      return server.toolsSnapshot?.some(def => appResource(def) && (!selected || selected.includes(def.name)));
    });
    const requiresDurableTask = !!ctx.awaitTask && !ctx.inGroup && (receiverTools.some(t => t.toolKey === "workspace") || hasApp);
    entries.push(delegateEntry(ctx, choice.bot, choice.mode, requiresDurableTask));
    if (ctx.awaitTask && ctx.usage?.runId && !ctx.inGroup)
      entries.push(continueDelegateEntry(ctx, choice.bot, choice.mode));
  }
  if (delegatedBinding) for (const entry of entries) {
    const execute = entry.tool.execute;
    if (!execute) continue;
    entry.tool.execute = async function* (input, options) {
      await assertDelegationPath(ctx);
      if (delegatedBinding !== await delegatedAuthorityBinding(ctx)) throw new HttpError(403, "Tool permissions changed. Start a new request to review the current permissions.");
      const result = execute(input, options);
      if (result && typeof result === "object" && Symbol.asyncIterator in result) {
        for await (const value of result as AsyncIterable<unknown>) yield value;
      } else yield await result;
    };
  }

  const grants = new Set(
    (
      await db
        .select({ toolName: toolGrants.toolName })
        .from(toolGrants)
        .where(and(eq(toolGrants.userId, ctx.principal.user.id), eq(toolGrants.botId, bot.id)))
    ).map((g) => g.toolName),
  );
  const byName = new Map(entries.map((e) => [e.name, e]));

  const approval: Toolset["approval"] = ({ toolCall }) => {
    const entry = byName.get(toolCall.toolName);
    if (!entry) return undefined;
    try { entry.validateInput?.(toolCall.input); }
    catch { return { type: "denied", reason: "Tool arguments do not match the reviewed schema or scope. Review the current request before retrying." }; }
    if (entry.name === "workspace_bash") {
      // Refused outright (no Run card), and checked again on every continuation.
      const blocked = isHardDenied(String((toolCall.input as { command?: unknown } | undefined)?.command ?? ""));
      if (blocked) return { type: "denied", reason: blocked };
    }
    const workspaceMode = entry.key === "workspace" ? workspaceApprovals[entry.name] : undefined;
    const explicitWorkspaceMode = workspaceMode === "auto" || workspaceMode === "ask" ? workspaceMode : undefined;
    const decision = resolveApproval({
      toolName: entry.name,
      toolKey: entry.key,
      mode: explicitWorkspaceMode ?? modes.get(entry.key) ?? "auto",
      sensitive: !!entry.sensitive && explicitWorkspaceMode !== "auto",
      enforced: ctx.toolSettings.enforcedApproval,
      grants,
      mcp: entry.mcp,
      grantable: entry.grantable,
    });
    // Only durable workspace and MCP App tasks may pause for their owner’s approval.
    if (decision === "user-approval" && (ctx.inGroup || (ctx.depth > 0 && !((ctx.relayWorkspaceApproval && entry.key === "workspace") || (ctx.relayMcpAppApproval && !!entry.mcp?.app))))) {
      return {
        type: "denied",
        reason: `${entry.name} needs the user's approval, which isn't possible here. Ask the user to open a direct chat with ${bot.name} to do this.`,
      };
    }
    if (decision === "user-approval" && isApprovalEnforced({ toolName: entry.name, toolKey: entry.key,
      enforced: ctx.toolSettings.enforcedApproval, mcp: entry.mcp }))
      return { type: "user-approval", reason: ENFORCED_APPROVAL_REASON };
    return decision;
  };

  return {
    nativeSearch: hosted.nativeSearch,
    tools: { ...Object.fromEntries(entries.map((e) => [e.name, e.tool])), ...hosted.tools },
    entries,
    skills,
    delegates,
    approval,
    ...(bindings.length ? { approvalBinding: mcpToolsetBinding(bindings, entries), approvalSigningBinding: mcpToolsetBinding(signingBindings, entries) } : {}),
    warnings,
    workspace,
    ...(Object.keys(timeouts).length ? { timeout: { tools: timeouts } } : {}),
    close: async () => {
      await Promise.allSettled(closers.map((c) => c()));
    },
  };
}

/** Who is calling, for servers that receive the signed identity (group names are only looked up when one does). */
async function identitySubject(ctx: AgentCtx, servers: McpServer[]): Promise<IdentitySubject> {
  const u = ctx.principal.user;
  const wantsGroups = servers.some((s) => s.identityHeader) && ctx.principal.groupIds.length > 0;
  const names = wantsGroups
    ? (await db.select({ name: groups.name }).from(groups).where(inArray(groups.id, ctx.principal.groupIds))).map((g) => g.name).sort()
    : [];
  return { kind: "user", id: u.id, upn: u.upn, email: u.email, name: u.name, groups: names };
}

function delegateEntry(ctx: AgentCtx, delegate: Bot, authorizationMode: DelegationMode, requiresDurableTask = false): ToolEntry {
  const name = `ask_${slugify(delegate.name).replace(/-/g, "_") || delegate.id}`.slice(0, 50) + `_${delegate.id.slice(-10)}`;
  return {
    name,
    key: `delegate:${delegate.id}`,
    tool: tool({
      description: `Start a NEW task with the specialist bot "${delegate.name}". Its job: ${delegate.description ?? "n/a"}. Give it a complete, self-contained task description. For a related follow-up, use this specialist's continue_* tool with the taskId from its earlier result when offered. New or unrelated work must use this ask_* tool. ${requiresDurableTask ? "This specialist runs durably so its interactive actions can pause for the human owner's approval. Both mode values schedule independent work and return a queued receipt; this reply resumes after the result arrives. Never approve on behalf of the human or repeat an accepted assignment." : ctx.awaitTask ? "Choose sync to ask and wait in this turn, or async to schedule durable independent work. Async results resume this reply automatically; do not start the same task twice. You may start several different async tasks in one model step." : "This context supports synchronous delegation only."}`,
      inputSchema: z.object({ task: z.string().min(1).max(200_000).describe("Self-contained task for the specialist"), mode: z.enum(ctx.awaitTask ? ["sync", "async"] : ["sync"]).default("sync") }),
      toModelOutput: ({ output }) => ({ type: "json", value: withoutAppReference(output) as never }),
      async *execute({ task, mode }, { abortSignal, toolCallId }) {
        try {
          if (mode === "async" || requiresDurableTask) {
            abortSignal?.throwIfAborted();
            const { startAsyncDelegation } = await import("@/lib/delegation/async");
            yield await startAsyncDelegation(ctx, delegate.id, task, `${ctx.toolCallPrefix ?? ""}${toolCallId}`, authorizationMode);
            return;
          }
          const { runDelegation } = await import("@/lib/delegation/execute");
          yield* runDelegation(ctx, delegate.id, task, `${ctx.toolCallPrefix ?? ""}${toolCallId}`, abortSignal, authorizationMode);
        } catch (e) {
          yield { bot: delegate.name, botId: delegate.id, avatar: delegate.avatar, label: delegate.label, status: "error", steps: [], error: nativeErrorText(e) };
        }
      },
    }),
  };
}

function continueDelegateEntry(ctx: AgentCtx, delegate: Bot, authorizationMode: DelegationMode): ToolEntry {
  return {
    name: `continue_${slugify(delegate.name).replace(/-/g, "_") || delegate.id}`.slice(0, 50) + `_${delegate.id.slice(-10)}`,
    // The target's existing delegation approval policy applies equally to follow-ups.
    key: `delegate:${delegate.id}`,
    tool: tool({
      description: `Continue related work with "${delegate.name}" in its existing task conversation. Use the exact taskId from an earlier assignment to this specialist in this originating chat. Prior context is preserved; busy turns queue in order and the result resumes this reply automatically. Give only the new instruction and necessary updates. Never guess IDs, retry an accepted call, or reuse a task merely because the bot is the same. For unrelated work use ask_*. Supported for native engines only.`,
      inputSchema: z.object({ taskId: z.string().min(1).max(200).describe("Exact taskId returned by an earlier related assignment"), task: z.string().min(1).max(200_000).describe("Related follow-up instruction") }),
      toModelOutput: ({ output }) => ({ type: "json", value: withoutAppReference(output) as never }),
      async execute({ taskId, task }, { abortSignal, toolCallId }) {
        try {
          abortSignal?.throwIfAborted();
          const { startAsyncDelegation } = await import("@/lib/delegation/async");
          return await startAsyncDelegation(ctx, delegate.id, task, `${ctx.toolCallPrefix ?? ""}${toolCallId}`, authorizationMode, taskId);
        } catch (e) {
          return { bot: delegate.name, botId: delegate.id, avatar: delegate.avatar, label: delegate.label, status: "error", steps: [], error: nativeErrorText(e) };
        }
      },
    }),
  };
}
