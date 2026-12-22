import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const f = vi.hoisted(() => ({ connect: vi.fn(), rows: new Map<unknown, unknown[]>(), servers: vi.fn(), refresh: vi.fn() }));
vi.mock("@/db", () => ({ db: { select: () => ({ from: (table: unknown) => {
  const q = { innerJoin: () => q, where: async () => f.rows.get(table) ?? [] };
  return q;
} }) } }));
vi.mock("@/lib/authz", async (original) => ({ ...(await original<typeof import("@/lib/authz")>()), listAccessibleMcpServers: f.servers }));
vi.mock("@/lib/mcp/client", async (original) => ({ ...(await original<typeof import("@/lib/mcp/client")>()), connectMcp: f.connect }));
vi.mock("@/lib/mcp/servers", async (original) => ({ ...(await original<typeof import("@/lib/mcp/servers")>()), refreshMcpServer: f.refresh }));
vi.mock("@/lib/session", () => ({ requireAdmin: async () => ({ user: { id: "admin" } }) }));
vi.mock("@/lib/agent/learning/store", () => ({ learningIsEnabled: async () => false, learnedSkillsForBot: async () => [] }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
import { botDelegates, botTools, toolGrants, type AiApp, type Bot, type McpServer } from "@/db/schema";
import { testMcpServer } from "@/app/admin/actions";
import { buildToolset } from "@/lib/agent/toolset";
import { connectedMcpTools, mcpTools } from "@/lib/agent/tools/mcp";
import { acceptsUnlistedArguments, mcpInputSchema, mcpInputValidator, unsupportedMcpTools } from "@/lib/mcp/input";
import type { McpToolDef } from "@/lib/mcp/kinds";

type Schema = McpToolDef["inputSchema"];
const def = (name: string, inputSchema: Record<string, unknown>): McpToolDef => ({ name, inputSchema: { type: "object", ...inputSchema } as Schema });
const text = { type: "string" };
const good = def("find_customer", { properties: { id: text }, required: ["id"] });
const bad = [
  def("inline_flags", { properties: { code: { type: "string", pattern: "(?i)^[a-z]{3}$" } } }),
  def("python_anchors", { properties: { code: { type: "string", pattern: "\\A[a-z]+[a-z\\_]*\\Z" } } }),
  def("boolean_exclusive", { $schema: "http://json-schema.org/draft-04/schema#", properties: { n: { type: "number", minimum: 0, exclusiveMinimum: true } } }),
];
const server = (tools: McpToolDef[]) => ({ id: "a", name: "Alpha", toolsSnapshot: tools, toolsDrift: null, toolPolicy: {}, resultBudgetKb: 64, timeoutMs: 5_000, trust: "trusted", identityHeader: null }) as unknown as McpServer;
const opts = () => ({ caller: { subject: { kind: "system" as const } }, config: null, taken: new Set<string>() });
const accepts = (tool: McpToolDef, input: unknown, service = false) => {
  const validate = mcpInputValidator(mcpInputSchema(tool, service), service);
  try { validate(input); return true; } catch { return false; }
};
const names = (ts: { entries: { mcp?: { tool: string } }[] }) => ts.entries.map((e) => e.mcp?.tool);

beforeEach(() => { vi.clearAllMocks(); f.rows.clear(); });

describe("MCP tools whose input schema can't be checked", () => {
  it("skips and names only those tools, for snapshot and live tool lists", async () => {
    const ts = mcpTools(server([bad[0], good, bad[1], bad[2]]), opts());
    expect(names(ts)).toEqual(["find_customer"]);
    expect(ts.skipped).toEqual(["inline_flags", "python_anchors", "boolean_exclusive"]);
    f.connect.mockResolvedValue({ listTools: async () => ({ tools: [bad[0], good] }), close: async () => {} });
    const live = await connectedMcpTools(server([]), opts());
    expect(names(live)).toEqual(["find_customer"]);
    expect(live.skipped).toEqual(["inline_flags"]);
  });

  it("keeps the connector in the turn and warns with the tool's name", async () => {
    f.rows.set(botTools, [{ toolKey: "mcp:a", approval: "auto" }]);
    f.rows.set(botDelegates, []); f.rows.set(toolGrants, []);
    f.servers.mockResolvedValue([server([good, bad[0]])]);
    const ts = await buildToolset({
      principal: { user: { id: "u1", name: "Alice", upn: "alice@fixture.invalid", email: null }, groupIds: [] } as never,
      conversationId: "c1", bot: { id: "b1", name: "Bot", ownerId: "u1" } as Bot, app: { supportsTools: true } as AiApp,
      depth: 0, background: false, toolSettings: { disabledTools: [], enforcedApproval: [], maxStepsCap: 10 } as never,
    });
    expect(names(ts)).toEqual(["find_customer"]);
    expect(ts.warnings).toEqual([expect.stringMatching(/"Alpha".*"inline_flags"/)]);
    await ts.close();
  });

  it("reports them when an admin tests the server", async () => {
    f.refresh.mockResolvedValue({ ok: true, result: "captured", tools: [good, bad[0]], drift: null });
    expect(await testMcpServer("a")).toMatchObject({ ok: true, tools: ["find_customer", "inline_flags"], unsupported: ["inline_flags"] });
  });

  it.each([
    "http://json-schema.org/draft-04/schema#", "http://json-schema.org/draft-06/schema#", "https://json-schema.org/draft-07/schema#",
    "http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2019-09/schema", "https://json-schema.org/draft/2020-12/schema",
  ])("checks ordinary schemas declared as %s", ($schema) => {
    const tool = def("lookup", { $schema, properties: { id: { type: "string", pattern: "^[a-z\\_]+$" } }, required: ["id"] });
    expect(unsupportedMcpTools([tool])).toEqual([]);
    expect(accepts(tool, { id: "a_b" })).toBe(true);
    expect(accepts(tool, { id: "A" })).toBe(false);
    expect(accepts(tool, { id: "a", extra: 1 })).toBe(false);
  });

  it("stays strict for service bots", () => {
    for (const tool of [...bad, def("draft4", { $schema: "http://json-schema.org/draft-04/schema#" }), def("escape", { properties: { id: { type: "string", pattern: "[a-z\\_]" } } })])
      expect(() => mcpInputValidator(mcpInputSchema(tool, true), true)).toThrow();
  });
});

describe("arguments the top level doesn't list", () => {
  const branches = [{ properties: { id: text }, required: ["id"] }, { properties: { email: text }, required: ["email"] }];
  it.each(["anyOf", "oneOf"])("accepts fields declared in a %s branch, by the server's own rules", (key) => {
    const tool = def("lookup", { [key]: branches });
    expect(accepts(tool, { email: "a" })).toBe(true);
    expect(accepts(tool, { email: 1 })).toBe(false);
    expect(accepts(tool, {})).toBe(false);
  });

  it("accepts allOf, $ref and explicit free-form fields", () => {
    expect(accepts(def("all", { allOf: branches }), { id: "1", email: "a" })).toBe(true);
    expect(accepts(def("ref", { $ref: "#/$defs/input", $defs: { input: branches[0] } }), { id: "1" })).toBe(true);
    expect(accepts(def("free", { properties: { id: text }, additionalProperties: true }), { id: "1", color: "red" })).toBe(true);
    const typed = def("typed", { additionalProperties: { type: "number" } });
    expect(accepts(typed, { size: 1 })).toBe(true);
    expect(accepts(typed, { size: "1" })).toBe(false);
  });

  it("still refuses undeclared fields everywhere else", () => {
    const required = def("either", { properties: { id: text, email: text }, anyOf: [{ required: ["id"] }, { required: ["email"] }] });
    for (const tool of [good, def("closed", { properties: { id: text }, additionalProperties: false }), required]) {
      expect(acceptsUnlistedArguments(tool.inputSchema)).toBe(false);
      expect(accepts(tool, { id: "1" })).toBe(true);
      expect(accepts(tool, { id: "1", admin: true })).toBe(false);
    }
    expect(accepts(def("none", {}), { anything: 1 })).toBe(false);
  });

  it("keeps the closed form for service bots", () => {
    expect(accepts(def("free", { properties: { id: text }, additionalProperties: true }), { id: "1", color: "red" }, true)).toBe(false);
  });
});
