export type ApprovalField = { label: string; value: string; code: boolean };

const LABELS: Record<string, string> = { url: "Web page", q: "Search", query: "Search", path: "File", id: "ID" };

function label(key: string) {
  if (Object.hasOwn(LABELS, key)) return LABELS[key];
  const words = key.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

/**
 * A tool's arguments as labelled rows for the approval card. Every argument is listed in full, because the person
 * is approving exactly these values. Null means the input has no named arguments to list.
 */
export function approvalFields(input: unknown): ApprovalField[] | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const entries = Object.entries(input).filter(([, value]) => value !== undefined);
  // Two arguments must never look like the same one.
  const labels = entries.map(([key]) => label(key));
  return entries.map(([key, value], i) => {
    const name = labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i]) ? labels[i] : key;
    if (typeof value === "string") return { label: name, value: value || "(empty)", code: false };
    if (typeof value === "boolean") return { label: name, value: value ? "Yes" : "No", code: false };
    if (typeof value === "number") return { label: name, value: String(value), code: false };
    if (value === null) return { label: name, value: "None", code: false };
    if (Array.isArray(value) && value.length && value.every((v) => typeof v === "string" && v && !v.includes("\n"))) return { label: name, value: value.join("\n"), code: false };
    return { label: name, value: JSON.stringify(value, null, 2), code: true };
  });
}
