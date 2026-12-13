import { HERMES_COMMANDS, routeProvider, type HermesCommand, type HermesModelRoute } from "./hermes-commands";

export type ComposerCommand = { value: string; args?: string; description: string; group: "Commands" | "Skills" };
type Skill = { slug: string; name: string; description: string };

/**
 * What the composer's "/" button lists: only what this chat can actually run. Hermes chats get the Hermes controls;
 * native bot chats get a fresh chat (not in the embedded builder preview, where it would navigate away) and their
 * skills; plain model and group chats have no slash commands.
 */
export function composerCommands({ kind, hermes, embedded = false, skills = [], catalogCommands }: {
  kind?: "app" | "bot" | "group"; hermes: boolean; embedded?: boolean; skills?: Skill[];
  catalogCommands?: readonly HermesCommand[];
}): ComposerCommand[] {
  if (!kind || kind === "group") return [];
  // A missing catalog permits the built-in fallback. An empty catalog explicitly offers no commands.
  if (hermes) return (catalogCommands ?? HERMES_COMMANDS)
    .filter((c) => !embedded || (c.name !== "new" && c.name !== "reset"))
    .map((c) => ({ value: `/${c.name}`, args: c.args, description: c.description, group: "Commands" }));
  if (kind !== "bot") return [];
  return [
    ...(embedded ? [] : [
      { value: "/new", description: "Start a new chat with this bot and keep this one in your history", group: "Commands" as const },
      { value: "/reset", description: "Same as /new", group: "Commands" as const },
    ]),
    ...skills.map((s) => ({ value: `/${s.slug}`, description: s.description || s.name, group: "Skills" as const })),
  ];
}

type CommandMatch = { value: string; description: string; group?: string; disabled?: boolean; current?: boolean };

/** Typed completions use the same catalog and preview restrictions as the "/" button. */
export function hermesCommandMatches(text: string, commands: readonly ComposerCommand[], model: {
  models: string[]; routes: HermesModelRoute[]; requested: string | null;
}): CommandMatch[] {
  const prefix = /^\/hermes\s/i.test(text) ? "/hermes " : "/";
  const query = /^\/(?:hermes\s+)?([\w-]*)$/i.exec(text)?.[1]?.toLowerCase();
  if (query !== undefined) return commands
    .filter(c => c.group === "Commands" && c.value.startsWith(`/${query}`))
    .map(c => ({ value: prefix + c.value.slice(1), description: c.description }));

  const modelQuery = /^\/(?:hermes\s+)?model\s+(\S*)$/i.exec(text)?.[1]?.toLowerCase();
  if (modelQuery === undefined || !commands.some(c => c.value === "/model")) return [];
  // Keep disabled routes visible so users can tell why they can't select them.
  const routes = model.routes.length ? model.routes : model.models.map(id => ({ id, allowed: true }));
  return [
    ...("default".startsWith(modelQuery) ? [{ value: `${prefix}model default`, group: "Hermes default", description: "Clear this chat's model request", current: model.requested === null }] : []),
    ...routes.filter(r => r.id.toLowerCase().includes(modelQuery))
      .sort((a, b) => routeProvider(a.id).localeCompare(routeProvider(b.id)) || a.id.localeCompare(b.id))
      .map(r => ({ value: `${prefix}model ${r.id}`, group: routeProvider(r.id), disabled: !r.allowed, current: model.requested === r.id,
        description: r.allowed ? "Request this route for future turns" : "Not enabled by an admin for this app" })),
  ];
}

/**
 * Puts a chosen command at the start of the draft without losing anything typed: a partial command being typed
 * ("/sta") is replaced, any other text is kept after the command. Nothing is sent.
 */
export function insertCommandIntoDraft(draft: string, command: string): string {
  const text = draft.replace(/^\s+/, "");
  if (!text) return `${command} `;
  const partial = /^\/(?!\/)(?:hermes\s+)?[\w-]*(?=\s|$)\s*/i.exec(text);
  const rest = partial ? text.slice(partial[0].length) : text;
  return `${command} ${rest}`;
}

/** Command requests carry control fields only, never model-message settings. */
export function buildCommandRequest({ conversationId, appId, botId, text, revision, newConversationId, messageId }: {
  conversationId: string; appId?: string; botId?: string; text: string; revision?: number; newConversationId?: string; messageId?: string;
}) {
  return { conversationId, appId, botId, text, revision, newConversationId, messageId };
}
