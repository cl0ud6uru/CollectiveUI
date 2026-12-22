import { readFileSync, readdirSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ client: null as PGlite | null }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/entra", () => ({ graphFetch: vi.fn(async () => ({})) }));
vi.mock("@/lib/jobs", () => ({ enqueue: vi.fn(async () => "job"), enqueueRun: vi.fn(async () => "job"), scheduleMemoryExtraction: vi.fn(), QUEUES: { routineRun: "routine.run" } }));
vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("@/db/schema");
  fixture.client = new PGlite();
  return { db: drizzle(fixture.client, { schema }), schema };
});

import { db, schema } from "@/db";
import { scheduleDueRoutines } from "@/lib/agent/routine-runner";
import type { Principal } from "@/lib/auth/groups";
import { afterRunTransition } from "@/lib/runs/hooks";
import { closeApprovalWindow, NATIVE_BUDGET_EXHAUSTED, openApprovalWindow, ROUTINE_APPROVAL_EXPIRED } from "@/lib/runs/native-budget";
import { pauseRun } from "@/lib/runs/state";
import { continueRun } from "@/lib/runs/store";
import { expireWaitingApprovals } from "@/lib/runs/sweeper";
import type { ResumeState } from "@/lib/runs/types";

const MIN = 60_000;
const START = Date.parse("2026-10-01T19:00:00Z");
const run = { background: true, executionMode: "worker" as const };
const native = { deadlineAt: START + 10 * MIN, sessionVersion: 1, stepsUsed: 2, maxSteps: 8, taskIds: [], background: true };

const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
const agent = async () => (await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, "agent-run")))[0];
const inbox = () => db.select().from(schema.inboxItems);
const answer = async () => {
  const [user] = await db.select().from(schema.users);
  const [conversation] = await db.select().from(schema.conversations);
  const principal: Principal = { user, groupIds: [], isAdmin: false, canCreateBots: false };
  return continueRun({ principal, conversation, messageId: "reply", decisions: new Map([["approval", { approved: true }]]) });
};
/** The executor's pause, after three minutes of execution. */
async function pause() {
  at(START + 3 * MIN);
  const paused = await pauseRun({ id: "agent-run", segment: 0 }, "worker", { native: openApprovalWindow(await agent(), native) });
  await afterRunTransition(paused!, "waiting", null);
}

beforeAll(async () => {
  await fixture.client!.waitReady;
  for (const file of readdirSync("src/db/migrations").filter(f => f.endsWith(".sql")).sort())
    await fixture.client!.exec(readFileSync(`src/db/migrations/${file}`, "utf8").replace("CREATE EXTENSION IF NOT EXISTS vector;", "").replace(/\bvector\b/g, "real[]"));
}, 45_000);
beforeEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await fixture.client!.exec("TRUNCATE users, ai_apps, settings CASCADE");
  await db.insert(schema.users).values({ id: "owner", name: "Owner", upn: "owner@fixture.invalid", authSource: "local", identityRealm: "local" });
  await db.insert(schema.aiApps).values({ id: "model", name: "Synthetic model", provider: "openai-compatible", baseUrl: "https://model.fixture.invalid", model: "fixture" });
  await db.insert(schema.bots).values({ id: "bot", name: "Digest bot", ownerId: "owner", appId: "model" });
  await db.insert(schema.routines).values({ id: "routine", ownerId: "owner", botId: "bot", name: "Daily digest", prompt: "Synthetic digest", triggerType: "cron", cron: "0 8 * * *", timezone: "Pacific/Auckland" });
  await db.insert(schema.conversations).values({ id: "chat", userId: "owner", botId: "bot", source: "routine" });
  await db.insert(schema.routineRuns).values({ id: "routine-run", routineId: "routine", trigger: "schedule", status: "running", conversationId: "chat" });
  await db.insert(schema.messages).values({ id: "reply", conversationId: "chat", role: "assistant", parts: [
    { type: "tool-m365_send_mail", state: "approval-requested", toolCallId: "call", input: {}, approval: { id: "approval" } }] });
  await db.insert(schema.agentRuns).values({ id: "agent-run", userId: "owner", conversationId: "chat", messageId: "reply", botId: "bot", appId: "model", routineRunId: "routine-run", background: true, status: "running", holder: "worker" });
});
afterAll(async () => { vi.restoreAllMocks(); await fixture.client!.close(); });

describe("routine approval window", () => {
  it("keeps the execution time left and the budgets, whatever the wait", () => {
    const open = openApprovalWindow(run, native, START + 3 * MIN);
    expect(open).toEqual({ ...native, remainingMs: 7 * MIN, deadlineAt: START + 3 * MIN + 24 * 60 * MIN });
    expect(closeApprovalWindow(open, START + 90 * MIN)).toEqual({ ...native, deadlineAt: START + 97 * MIN });
    expect(closeApprovalWindow(native, START + 90 * MIN)).toEqual(native);
  });

  it("changes nothing for interactive replies, delegated tasks and routines with no time left", () => {
    expect(openApprovalWindow({ ...run, background: false }, native, START)).toEqual(native);
    expect(openApprovalWindow({ background: true, executionMode: "async_delegate" }, native, START)).toEqual(native);
    expect(openApprovalWindow(run, native, native.deadlineAt)).toEqual(native);
  });

  it("says when the approval expires, survives the sweeper and resumes with only the remaining time", async () => {
    await pause();
    expect(await inbox()).toMatchObject([{ kind: "approval", body: expect.stringContaining("by 3 Oct 2026, 08:03 (Pacific/Auckland)") }]);

    at(START + 90 * MIN);
    await expireWaitingApprovals();
    expect((await agent()).status).toBe("waiting");
    await answer();
    const resumed = await agent();
    expect(resumed.status).toBe("queued");
    expect((resumed.resumeState as ResumeState).native).toEqual({ ...native, background: false, deadlineAt: START + 97 * MIN });
  });

  it("denies the approval once its configured window passes, for the sweeper and a late answer alike", async () => {
    vi.stubEnv("ROUTINE_APPROVAL_TIMEOUT_MS", String(60 * MIN));
    await pause();
    at(START + 64 * MIN);
    await expect(answer()).rejects.toMatchObject({ status: 409, message: ROUTINE_APPROVAL_EXPIRED });
    expect(await agent()).toMatchObject({ status: "failed", error: ROUTINE_APPROVAL_EXPIRED });

    await db.update(schema.agentRuns).set({ status: "running", holder: "worker" });
    await db.update(schema.routineRuns).set({ status: "running" });
    await db.delete(schema.inboxItems);
    await pause();
    at(START + 64 * MIN);
    await expireWaitingApprovals();
    expect(await agent()).toMatchObject({ status: "failed", error: ROUTINE_APPROVAL_EXPIRED });
    expect((await inbox()).find(item => item.kind === "routine_error")?.body).toBe(ROUTINE_APPROVAL_EXPIRED);
  });

  it("keeps the step budget and a pending Stop authoritative inside the window", async () => {
    await pause();
    const state = (await agent()).resumeState as ResumeState;
    await db.update(schema.agentRuns).set({ resumeState: { native: { ...state.native!, stepsUsed: 8 } } });
    await expireWaitingApprovals();
    expect(await agent()).toMatchObject({ status: "failed", error: NATIVE_BUDGET_EXHAUSTED });

    await db.update(schema.agentRuns).set({ status: "waiting", resumeState: state, cancelRequestedAt: new Date() });
    await expect(answer()).rejects.toMatchObject({ status: 409 });
    expect((await agent()).status).toBe("waiting");
  });

  it("keeps the original deadline for approvals paused before the upgrade", async () => {
    at(START + 3 * MIN);
    await pauseRun({ id: "agent-run", segment: 0 }, "worker", { native });
    at(START + 11 * MIN);
    await expireWaitingApprovals();
    expect(await agent()).toMatchObject({ status: "failed", error: NATIVE_BUDGET_EXHAUSTED });
  });
});

describe("scheduling across a clock change at midnight", () => {
  it("queues the due run and advances past the skipped midnight", async () => {
    const due = new Date("2027-03-13T05:00:00Z"); // 13 March 00:00 in Havana; 14 March has no 00:00
    await db.update(schema.routineRuns).set({ status: "succeeded" });
    await db.update(schema.routines).set({ cron: "0 0 * * *", timezone: "America/Havana", nextRunAt: due });
    expect(await scheduleDueRoutines(new Date(+due + 20_000))).toBe(1);
    expect((await db.select().from(schema.routines))[0].nextRunAt?.toISOString()).toBe("2027-03-15T04:00:00.000Z");
    expect((await db.select().from(schema.routineRuns)).filter(r => r.status === "queued")).toHaveLength(1);
  });
});
