import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { groupContext, groupTranscript, initialQueue, mergeTurns } from "@/lib/agent/group";
import { compactModelContext } from "@/lib/agent/context-budget";
import { resolveMentions } from "@/lib/agent/mentions";
import type { PortalUIMessage } from "@/lib/chat/store";

const members = [
  { id: "r", name: "Researcher" },
  { id: "w", name: "Writer" },
  { id: "d", name: "Directory Bot" },
];

describe("resolveMentions", () => {
  it("finds mentions in order, with multi-word names", () => {
    expect(resolveMentions("@Writer draft it, then @Directory Bot check names", members)).toEqual(["w", "d"]);
    expect(resolveMentions("ask @directorybot", members)).toEqual(["d"]);
  });
  it("supports @everyone and ignores e-mail addresses and partial words", () => {
    expect(resolveMentions("@everyone update please", members)).toEqual(["r", "w", "d"]);
    expect(resolveMentions("mail bob@writer.com", members)).toEqual([]);
    expect(resolveMentions("@Writers unite", members)).toEqual([]);
  });
  it("prefers a bot's name over the broadcast keyword it starts with", () => {
    const named = [{ id: "w", name: "Writer" }, { id: "c", name: "Channel Ops" }, { id: "a", name: "All-Hands Bot" }, { id: "e", name: "Everyone Else" }];
    expect(resolveMentions("@Channel Ops please draft this", named)).toEqual(["c"]);
    expect(resolveMentions("@channelops and @All-Hands Bot", named)).toEqual(["c", "a"]);
    expect(resolveMentions("@everyone else?", named)).toEqual(["e"]);
    for (const word of ["@channel", "@all", "@everyone, hi"]) expect(resolveMentions(word, named)).toEqual(["w", "c", "a", "e"]);
  });
});

describe("group routing", () => {
  it("routes un-addressed messages to the lead", () => {
    expect(initialQueue("hello team", members)).toEqual(["r"]);
    expect(initialQueue("@Writer go", members)).toEqual(["w"]);
  });

  it("labels teammates' messages when building a bot's transcript", () => {
    const history: PortalUIMessage[] = [
      { id: "1", role: "user", parts: [{ type: "text", text: "Plan the launch" }] },
      {
        id: "2",
        role: "assistant",
        parts: [
          { type: "data-speaker", data: { botId: "r", name: "Researcher", avatar: null } },
          { type: "text", text: "Findings: X. @Writer please draft." },
          { type: "data-speaker", data: { botId: "w", name: "Writer", avatar: null } },
          { type: "text", text: "Draft: Y" },
        ] as PortalUIMessage["parts"],
      },
      { id: "3", role: "user", parts: [{ type: "text", text: "Shorter please" }] },
    ];
    const forWriter = groupTranscript(history, "w");
    expect(forWriter).toEqual([
      { role: "user", content: "Plan the launch\n\n[Researcher]: Findings: X. @Writer please draft." },
      { role: "assistant", content: "Draft: Y" },
      { role: "user", content: "Shorter please" },
    ]);
  });
});

describe("group context budgets", () => {
  const handoff = "[Researcher]: Use the approved wording.\n\nIt's your turn, @Writer.";
  const history: PortalUIMessage[] = [
    { id: "1", role: "user", parts: [{ type: "text", text: "Archived draft. ".repeat(1500) }] },
    { id: "2", role: "assistant", parts: [
      { type: "data-speaker", data: { botId: "r", name: "Researcher", avatar: null } },
      { type: "text", text: "Archived findings." },
      { type: "data-speaker", data: { botId: "d", name: "Directory Bot", avatar: null } },
      { type: "text", text: "Archived contact." },
    ] },
    { id: "3", role: "user", parts: [{ type: "text", text: "Draft a new announcement." }] },
  ];

  it("lets a new speaker omit a large exchange without losing the request or its handoff", async () => {
    const { messages, turnStarts } = groupContext(history, "w", "openai", handoff);
    const bounded = await compactModelContext(messages, { instructions: "Policy", inputBudgetTokens: 2_000, turnStarts });
    expect(bounded.omittedTurns).toBe(1);
    expect(bounded.messages).toEqual([{ role: "user", content: `Draft a new announcement.\n\n${handoff}` }]);
    expect(mergeTurns(messages)).toEqual(mergeTurns([...groupTranscript(history, "w"), { role: "user", content: handoff }]));
  });

  it("never keeps a teammate's reply after evicting the request it answered", async () => {
    // Researcher's own reply is an assistant message. Directory Bot then starts a model user message.
    const { messages, turnStarts } = groupContext(history, "r", "openai");
    const bounded = await compactModelContext(messages, { instructions: "Policy", inputBudgetTokens: 2_000, turnStarts });
    expect(bounded.omittedTurns).toBe(1);
    expect(bounded.messages).toEqual([{ role: "user", content: "Draft a new announcement." }]);
  });

  it("rejects a current request that cannot fit instead of sending a handoff alone", async () => {
    const { messages, turnStarts } = groupContext(history.slice(0, 1), "w", "openai", handoff);
    await expect(compactModelContext(messages, { instructions: "Policy", inputBudgetTokens: 2_000, turnStarts }))
      .rejects.toThrow(/latest turn/i);
  });

  it("keeps the merged transcript for a session-backed Hermes speaker", () => {
    const { messages, turnStarts } = groupContext(history, "w", "hermes", handoff);
    expect(messages).toEqual(mergeTurns([...groupTranscript(history, "w", "hermes"), { role: "user", content: handoff }]));
    expect(turnStarts).toBeUndefined();
  });
});

it("keeps authorized inline image content while merging teammate and user turns", () => {
  const url = "data:image/png;base64,c3ludGhldGlj";
  const history: PortalUIMessage[] = [
    { id: "image", role: "user", parts: [{ type: "text", text: "Look" }, { type: "file", mediaType: "image/png", url }] },
    { id: "reply", role: "assistant", parts: [{ type: "text", text: "A teammate's observation" }] },
  ];
  const transcript = groupTranscript(history, "writer");
  expect(transcript).toHaveLength(1);
  expect(transcript[0].content).toEqual(expect.arrayContaining([{ type: "file", data: url, mediaType: "image/png" }]));
});

it("keeps the full resolved text for the group model", () => {
  const text = "x".repeat(100_000) + "Please summarize the final table.";
  expect(groupTranscript([{ id: "prompt", role: "user", parts: [{ type: "text", text }] }], "writer"))
    .toEqual([{ role: "user", content: text }]);
});

it("preserves original Hermes documents and their names, and filters unresolved URLs", () => {
  const file = { type: "file" as const, filename: "report.pdf", mediaType: "application/pdf", url: "data:application/pdf;base64,JVBERg==" };
  const history: PortalUIMessage[] = [{ id: "prompt", role: "user", parts: [file, { ...file, url: "/api/files/other" }] }];
  expect(groupTranscript(history, "writer", "hermes")).toEqual([{ role: "user", content: [
    { type: "file", mediaType: file.mediaType, data: file.url, filename: file.filename },
  ] }]);
});
