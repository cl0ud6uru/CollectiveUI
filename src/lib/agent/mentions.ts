const BROADCAST = /^(everyone|all|channel)\b/;
const RESERVED = ["everyone", "all", "channel"];

/** Resolve @mentions in group-chat text to member ids (longest-name match, case-insensitive; else @everyone = all). */
export function resolveMentions(text: string, members: { id: string; name: string }[]): string[] {
  const out: string[] = [];
  const add = (id: string) => !out.includes(id) && out.push(id);
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  const lower = text.toLowerCase();
  for (let i = lower.indexOf("@"); i !== -1; i = lower.indexOf("@", i + 1)) {
    if (i > 0 && /[\w.]/.test(lower[i - 1])) continue; // e-mail addresses
    const rest = lower.slice(i + 1);
    const named = sorted.find((m) => {
      const variants = [m.name.toLowerCase(), m.name.toLowerCase().replace(/\s+/g, "")];
      return variants.some((v) => v && rest.startsWith(v) && !/[a-z0-9]/.test(rest.charAt(v.length)));
    });
    // Names first: "@Channel Ops" is that bot, not everyone. A bot named just "Channel" can't take over the keyword.
    if (named && !RESERVED.includes(named.name.trim().toLowerCase())) add(named.id);
    else if (BROADCAST.test(rest)) members.forEach((m) => add(m.id));
  }
  return out;
}
