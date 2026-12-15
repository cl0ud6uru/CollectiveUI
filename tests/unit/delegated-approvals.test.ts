import { readFileSync, readdirSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { AgentCtx } from "@/lib/agent/types";
import type { Principal } from "@/lib/auth/groups";
const fixture = vi.hoisted(() => ({ client: null as PGlite | null, enqueue: vi.fn(async () => "fixture-job"), exec: vi.fn(), write: vi.fn(), model: vi.fn(), lock: vi.fn(async (tx: unknown, userId: string) => { void tx; void userId; }), afterSaved: vi.fn(async () => {}) }));
vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite"); const { drizzle } = await import("drizzle-orm/pglite"); const schema = await import("@/db/schema");
  fixture.client = new PGlite(); return { db: drizzle(fixture.client, { schema }), schema };
});
vi.mock("@/lib/agent/persist", async original => ({ ...await original<typeof import("@/lib/agent/persist")>(), afterAssistantSaved: fixture.afterSaved }));
vi.mock("@/lib/runs/lock", () => ({ lockUserRuns: fixture.lock })); // Embedded Postgres serializes transactions; no advisory locks.
vi.mock("@/lib/runs/host", () => ({ runHost: () => ({ instanceId:"fixture-worker", shuttingDown:false, track:()=>()=>{} }) }));
vi.mock("@/lib/jobs", () => ({ enqueueRun:fixture.enqueue, enqueue:async()=>null, scheduleMemoryExtraction:async()=>{}, getBoss:async()=>{throw new Error("No fixture queue transport");} }));
vi.mock("@/lib/llm", async original => ({ ...await original<typeof import("@/lib/llm")>(), resolveModel: fixture.model, utilityApp:async()=>undefined, generateTitle:async()=>"Fixture" }));
vi.mock("@/lib/sandbox/client", async original => ({ ...await original<typeof import("@/lib/sandbox/client")>(), sandboxd:()=>({exec:fixture.exec,writeFile:fixture.write,kill:async()=>({killed:false})}) }));
import { db, schema } from "@/db";
import { loadPrincipal } from "@/lib/auth/groups";
import { getSetting, setSetting } from "@/lib/settings";
import { newUsageScope } from "@/lib/llm";
import { upsertMessage, updateMessageParts, rowToUIMessage } from "@/lib/chat/store";
import { startAsyncDelegation, suspendForTasks, reconcileAsyncTasks } from "@/lib/delegation/async";
import { answerTaskApproval, pendingTaskApprovals } from "@/lib/delegation/approvals";
import { getRun, requestCancelTx } from "@/lib/runs/state";
import { expireWaitingApprovals } from "@/lib/runs/sweeper";
import type { ResumeState } from "@/lib/runs/types";
import { executeRun } from "@/lib/runs/execute";
import { continueRun, stopRuns } from "@/lib/runs/store";
import { rebuildMessage, replayFilter } from "@/lib/runs/replay";
import { readEvents } from "@/lib/runs/log";
import { buildToolset } from "@/lib/agent/toolset";
let owner: Principal; let other: Principal;
const usage = {inputTokens:{total:1,noCache:1,cacheRead:0,cacheWrite:0},outputTokens:{total:1,text:1,reasoning:0}};
const finish = (reason:"stop"|"tool-calls"):LanguageModelV4StreamPart => ({type:"finish",finishReason:{unified:reason,raw:reason},usage});
const call = (id:string, command="printf fixture"):LanguageModelV4StreamPart => ({type:"tool-call",toolCallId:id,toolName:"workspace_bash",input:JSON.stringify({command})});
const response = ():LanguageModelV4StreamPart[] => [{type:"text-start",id:"text"},{type:"text-delta",id:"text",delta:"Fixture done"},{type:"text-end",id:"text"},finish("stop")];
function scripted(parts:LanguageModelV4StreamPart[]=[call("command"),finish("tool-calls")]) {
  let calls=0;
  const model = new MockLanguageModelV4({ doStream:async()=>({stream:convertArrayToReadableStream(calls++===0?parts:response())}) });
  fixture.model.mockResolvedValue({model,capabilities:{instructionStyle:"legacy",embeddings:false,responses:false},billing:{source:"org"},replayKey:null});
  return model;
}
beforeAll(async()=>{
  await fixture.client!.waitReady;
  for(const file of readdirSync("src/db/migrations").filter(f=>f.endsWith(".sql")).sort()) await fixture.client!.exec(readFileSync(`src/db/migrations/${file}`,"utf8").replace("CREATE EXTENSION IF NOT EXISTS vector;","").replace(/\bvector\b/g,"real[]"));
},45_000);
beforeEach(async()=>{
  vi.stubEnv("AUTH_SECRET","synthetic-fixture-secret-never-a-provider-credential");
  await fixture.client!.exec("TRUNCATE users, ai_apps, settings CASCADE");
  await db.insert(schema.users).values([{id:"owner",upn:"owner@test.invalid",name:"Owner",authSource:"ldap"},{id:"other",upn:"other@test.invalid",name:"Other",authSource:"ldap"}]);
  owner=(await loadPrincipal("owner"))!; other=(await loadPrincipal("other"))!;
  await db.insert(schema.aiApps).values({id:"model",name:"Fixture model",provider:"openai",model:"fixture",supportsTools:true,isPublic:true});
  await db.insert(schema.bots).values([{id:"queen",ownerId:"owner",appId:"model",name:"Queen"},{id:"bot",ownerId:"owner",appId:"model",name:"Worker"}]);
  await db.insert(schema.botDelegates).values({botId:"queen",delegateBotId:"bot"});
  await db.insert(schema.botTools).values({botId:"bot",toolKey:"workspace",approval:"auto"});
  await setSetting("sandbox",{enabled:true,access:"everyone",allowedGroupIds:[],allowedUpns:[],allowRunc:false,commandTimeoutSec:120,outputKb:32,deleteAfterDays:30});
  await db.insert(schema.conversations).values([{id:"origin",userId:"owner",botId:"queen",title:"Fixture origin"},{id:"unrelated",userId:"owner",botId:"queen"},{id:"foreign",userId:"other",botId:"queen"}]);
  fixture.write.mockReset();fixture.write.mockImplementation(async (_ref: string, input: {contentB64:string}) => ({created:true,bytes:Buffer.from(input.contentB64,"base64").length}));fixture.exec.mockReset();fixture.exec.mockResolvedValue({t:"exit",code:0,reason:"exited",ms:1,dropped:0});fixture.enqueue.mockClear();fixture.afterSaved.mockReset();fixture.afterSaved.mockResolvedValue(undefined);fixture.lock.mockReset();fixture.lock.mockResolvedValue(undefined);scripted();
});
afterAll(async()=>{await fixture.client!.close();vi.unstubAllEnvs();});
async function paused(parts?:LanguageModelV4StreamPart[], expected: "waiting" | "failed" = "waiting") {
  const [app]=await db.select().from(schema.aiApps).where(eq(schema.aiApps.id,"model")); const [bot]=await db.select().from(schema.bots).where(eq(schema.bots.id,"queen"));
  const [parent]=await db.insert(schema.agentRuns).values({id:"parent",userId:"owner",conversationId:"origin",messageId:"parent-message",botId:"queen",appId:"model",status:"running",holder:"fixture-worker"}).returning();
  const native={deadlineAt:Date.now()+60_000,sessionVersion:0,stepsUsed:1,maxSteps:20,taskIds:[] as string[]};
  const ctx:AgentCtx={principal:owner,bot,app,conversationId:"origin",depth:0,background:false,toolSettings:await getSetting("tools"),usage:newUsageScope({messageId:parent.messageId,runId:parent.id}),execution:{holder:"fixture-worker",deadlineAt:native.deadlineAt,segment:0},awaitTask:id=>native.taskIds.push(id)};
  const receipt=await startAsyncDelegation(ctx,"bot","Fixture workspace task","assignment");
  await upsertMessage("origin",{id:parent.messageId,role:"assistant",parts:[{type:"tool-ask_worker",toolCallId:"assignment",state:"output-available",input:{task:"Fixture workspace task"},output:receipt} as never]},null,{});
  await suspendForTasks(parent,"fixture-worker",native,[]);
  const [task]=await db.select().from(schema.delegatedTasks).where(eq(schema.delegatedTasks.id,receipt.taskId));
  scripted(parts);await executeRun(task.childRunId!);
  expect((await getRun(task.childRunId!))?.status).toBe(expected);expect(fixture.exec).not.toHaveBeenCalled();
  return {task,requests:await pendingTaskApprovals(owner,"origin")};
}
describe("durable native workspace approvals with embedded PostgreSQL and real executor/SDK",()=>{
  it.each(["draft_note", "draft_ticket"])("keeps %s widget references after the parent resumes and saves its completed reply", async toolName => {
    const { task, requests } = await paused();
    const request = requests[0];
    await answerTaskApproval(owner, "origin", { runId: request.runId, approvalId: request.part.approval!.id, approved: true });
    scripted(response());
    await executeRun(request.runId);
    await reconcileAsyncTasks();
    expect((await getRun("parent"))?.status).toBe("queued");
    const [row] = await db.select().from(schema.messages).where(eq(schema.messages.id, "parent-message"));
    const widgetId = "fixtureAppInstance1234";
    const directId = "fixtureDirectApp12345";
    const message = rowToUIMessage(row);
    message.parts = message.parts.map(part => "output" in part && part.output && typeof part.output === "object" && "taskId" in part.output && part.output.taskId === task.id
      ? { ...part, output: { ...part.output, apps: [widgetId] } } : part);
    message.parts.push({ type: "dynamic-tool", toolName, toolCallId: "direct-draft", state: "output-available", input: {}, output: { content: [{ type: "text", text: "Draft ready" }], _mcpApp: directId } });
    await updateMessageParts("origin", message);
    const model = scripted(response());
    await executeRun("parent");
    expect((await getRun("parent"))?.status).toBe("succeeded");
    const [saved] = await db.select().from(schema.messages).where(eq(schema.messages.id, "parent-message"));
    const reloaded = rowToUIMessage(saved);
    const outputs = reloaded.parts.flatMap(part => "output" in part ? [part.output] : []);
    expect(outputs).toContainEqual(expect.objectContaining({ taskId: task.id, apps: [widgetId] }));
    expect(outputs).toContainEqual(expect.objectContaining({ _mcpApp: directId }));
    expect(JSON.stringify(model.doStreamCalls)).not.toContain(widgetId);
    expect(JSON.stringify(model.doStreamCalls)).not.toContain(directId);
  });

  it("shows the same durable request to the owner in coordinator and task chats, then dispatches once",async()=>{
    const {task,requests}=await paused();expect(requests).toHaveLength(1);
    expect(await pendingTaskApprovals(owner,task.childConversationId!)).toEqual(requests);
    const request=requests[0];const retained=(await getRun(request.runId))!.resumeState as import("@/lib/runs/types").ResumeState;const answer={runId:request.runId,approvalId:request.part.approval!.id,approved:true};
    await answerTaskApproval(owner,"origin",answer);await answerTaskApproval(owner,task.childConversationId!,answer);
    expect((await getRun(request.runId))?.segment).toBe(1);
    expect(((await getRun(request.runId))!.resumeState as import("@/lib/runs/types").ResumeState).native).toMatchObject({deadlineAt:retained.native!.deadlineAt,stepsUsed:retained.native!.stepsUsed,maxSteps:retained.native!.maxSteps});
    scripted(response());await executeRun(request.runId);await executeRun(request.runId);
    expect(fixture.exec).toHaveBeenCalledTimes(1);expect((await getRun(request.runId))?.status).toBe("succeeded");
  });
  it("closes an approval produced by the final allowed model step before anyone can answer it", async () => {
    await db.update(schema.bots).set({ maxSteps: 1 }).where(eq(schema.bots.id, "bot"));
    const { task, requests } = await paused(undefined, "failed");
    expect(requests).toEqual([]);
    expect(await getRun(task.childRunId!)).toMatchObject({ status: "failed", error: expect.stringMatching(/exhausted/) });
    expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("persists and replays a truncated final answer after approval without repeating the command", async () => {
    await db.update(schema.bots).set({ maxSteps: 2 }).where(eq(schema.bots.id, "bot"));
    const { requests: [request] } = await paused();
    await answerTaskApproval(owner, "origin", { runId: request.runId, approvalId: request.part.approval!.id, approved: true });
    const model = scripted([
      ...response().slice(0, -1),
      { type: "finish", finishReason: { unified: "length", raw: "max_tokens" }, usage },
    ]);
    await executeRun(request.runId);
    await executeRun(request.runId);
    const run = (await getRun(request.runId))!;
    expect(run).toMatchObject({ status: "failed", error: expect.stringMatching(/output limit/i) });
    expect(fixture.exec).toHaveBeenCalledTimes(1);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0].tools ?? []).toEqual([]);
    const [stored] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.messageId));
    expect(stored.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: "command", state: "output-available" }),
      expect.objectContaining({ type: "text", text: "Fixture done" }),
      { type: "data-run-error", data: { message: run.error } },
    ]));
    const filter = replayFilter(run.segment);
    const chunks = [];
    for (const event of await readEvents(run.id, 0, 1000)) {
      const chunk = filter(event);
      if (chunk === "end") break;
      if (chunk) chunks.push(chunk);
    }
    expect(chunks.filter(chunk => chunk.type === "error")).toEqual([{ type: "error", errorText: run.error }]);
    const replayed = await rebuildMessage(null, chunks, run.messageId);
    expect(JSON.parse(JSON.stringify(replayed.parts))).toEqual(stored.parts);
  });
  it.each(["deadline", "steps"] as const)("rejects exhausted delegated %s before committing even a partial approval",async kind=>{
    const {requests}=await paused([call("a"),call("b"),finish("tool-calls")]);const r=requests[0];
    const run=(await getRun(r.runId))!;const state=run.resumeState as import("@/lib/runs/types").ResumeState;
    const native={...state.native!,...(kind==="deadline"?{deadlineAt:Date.now()-1}:{stepsUsed:state.native!.maxSteps})};
    await db.update(schema.agentRuns).set({resumeState:{...state,native}}).where(eq(schema.agentRuns.id,r.runId));
    fixture.enqueue.mockClear();
    await expect(answerTaskApproval(owner,"origin",{runId:r.runId,approvalId:r.part.approval!.id,approved:true})).rejects.toMatchObject({status:409,message:expect.stringMatching(/exhausted/)});
    const parts = (await db.select().from(schema.messages).where(eq(schema.messages.id,run.messageId)))[0].parts as {state?:string}[];
    expect(parts.filter(part => part.state === "output-denied")).toHaveLength(2);
    expect((await getRun(r.runId))?.status).toBe("failed");
    expect(fixture.enqueue.mock.calls.flat()).not.toContainEqual(expect.objectContaining({id:r.runId}));
    expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("atomically closes an unanswered and a previously approved call when a partially answered assignment expires", async () => {
    const { requests: [first, second] } = await paused([call("first"), call("second"), finish("tool-calls")]);
    await answerTaskApproval(owner, "origin", { runId: first.runId, approvalId: first.part.approval!.id, approved: true });
    const run = (await getRun(first.runId))!;
    const native = (run.resumeState as import("@/lib/runs/types").ResumeState).native!;
    await db.update(schema.agentRuns).set({ resumeState: { native: { ...native, deadlineAt: Date.now() - 1 } } }).where(eq(schema.agentRuns.id, run.id));
    const answer = () => answerTaskApproval(owner, "origin", { runId: run.id, approvalId: second.part.approval!.id, approved: true });
    await fixture.client!.exec("ALTER TABLE tool_calls ADD CONSTRAINT reject_expiry_audit CHECK (status <> 'denied') NOT VALID");
    try { await expect(answer()).rejects.toThrow(); }
    finally { await fixture.client!.exec("ALTER TABLE tool_calls DROP CONSTRAINT reject_expiry_audit"); }
    expect((await getRun(run.id))?.status).toBe("waiting");
    await expect(answer()).rejects.toMatchObject({ status: 409 });
    const audit = await db.select().from(schema.toolCalls).where(eq(schema.toolCalls.runId, run.id));
    expect(audit.map(row => row.status).sort()).toEqual(["denied", "error"]);
    expect((await getRun(run.id))?.status).toBe("failed");
    expect(fixture.exec).not.toHaveBeenCalled();
  });

  it.each(["deadline", "steps"] as const)("rejects exhausted direct %s before answering or requeueing",async kind=>{
    const [conversation]=await db.select().from(schema.conversations).where(eq(schema.conversations.id,"origin"));
    const native={deadlineAt:kind==="deadline"?Date.now()-1:Date.now()+60_000,sessionVersion:0,stepsUsed:kind==="steps"?2:1,maxSteps:2,taskIds:[]};
    await upsertMessage("origin",{id:"direct-reply",role:"assistant",parts:[{type:"tool-remember",toolCallId:"direct-call",state:"approval-requested",input:{},approval:{id:"direct-approval"}} as never]},null,{});
    await db.insert(schema.agentRuns).values({id:"direct-run",userId:"owner",conversationId:"origin",messageId:"direct-reply",botId:"queen",appId:"model",status:"waiting",resumeState:{native}});
    await expect(continueRun({principal:owner,conversation,messageId:"direct-reply",decisions:new Map([["direct-approval",{approved:kind === "steps"}]])})).rejects.toMatchObject({status:409,message:expect.stringMatching(/exhausted/)});
    const stored = (await db.select().from(schema.messages).where(eq(schema.messages.id,"direct-reply")))[0];
    expect(stored.parts).toContainEqual(expect.objectContaining({state:"output-denied",approval:expect.objectContaining({approved:false})}));
    expect(await getRun("direct-run")).toMatchObject({status:"failed",resumeState:null});
    expect(fixture.enqueue).not.toHaveBeenCalled();
    const { assertHermesIdle } = await import("@/lib/runs/hermes-context");
    await db.transaction(tx => assertHermesIdle(tx, conversation.id));
  });
  it.each(["approval", "success"] as const)("Stop wins after %s outcome selection and before settlement",async kind=>{
    await db.insert(schema.botTools).values({botId:"queen",toolKey:"workspace",approval:"auto"});
    await upsertMessage("origin",{id:"race-prompt",role:"user",parts:[{type:"text",text:"Fixture request"}]},null,{});
    await db.insert(schema.agentRuns).values({id:"race",userId:"owner",conversationId:"origin",messageId:"race-reply",parentMessageId:"race-prompt",botId:"queen",appId:"model"});
    let reached!:()=>void;const checkpoint=new Promise<void>(r=>{reached=r;});let release!:()=>void;const barrier=new Promise<void>(r=>{release=r;});
    fixture.afterSaved.mockImplementation(async()=>{reached();await barrier;});scripted(kind==="approval"?undefined:response());
    const executing=executeRun("race");await checkpoint;
    try { expect(await stopRuns(owner,"origin")).toEqual({cancelled:0,signalled:1}); } finally { release(); }
    await executing;
    const run=(await getRun("race"))!;expect(run.status).toBe("cancelled");expect(run.holder).toBeNull();expect(run.resumeState).toBeNull();
    const [stored]=await db.select().from(schema.messages).where(eq(schema.messages.id,"race-reply"));
    expect((stored.parts as {state?:string}[]).some(p=>p.state==="approval-requested")).toBe(false);
    const events=await readEvents(run.id,0,1000);const filter=replayFilter(run.segment);const chunks=[];
    for(const event of events){const chunk=filter(event);if(chunk==="end")break;if(chunk)chunks.push(chunk);}
    const replayed=await rebuildMessage(null,chunks,run.messageId);
    expect(JSON.parse(JSON.stringify(replayed.parts))).toEqual(stored.parts);
    expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("denial resumes the child without executing the command",async()=>{
    const {requests}=await paused();const r=requests[0];await answerTaskApproval(owner,"origin",{runId:r.runId,approvalId:r.part.approval!.id,approved:false});scripted(response());await executeRun(r.runId);
    expect(fixture.exec).not.toHaveBeenCalled();expect((await getRun(r.runId))?.status).toBe("succeeded");
  });
  it("rejects foreign owners, unrelated chats and guessed request IDs",async()=>{
    const {requests}=await paused();const r=requests[0];const answer={runId:r.runId,approvalId:r.part.approval!.id,approved:true};
    await expect(pendingTaskApprovals(other,"origin")).rejects.toMatchObject({status:404});
    await expect(answerTaskApproval(other,"foreign",answer)).rejects.toMatchObject({status:404});
    await expect(answerTaskApproval({...other,isAdmin:true},"origin",answer)).rejects.toMatchObject({status:404});
    await expect(answerTaskApproval(owner,"unrelated",answer)).rejects.toMatchObject({status:404});
    await expect(answerTaskApproval(owner,"origin",{...answer,approvalId:"guessed"})).rejects.toMatchObject({status:404});
    expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("keeps partial approvals waiting and prevents conflicting replays",async()=>{
    const {requests}=await paused([call("a"),call("b"),finish("tool-calls")]);expect(requests).toHaveLength(2);
    const [a,b]=requests;await answerTaskApproval(owner,"origin",{runId:a.runId,approvalId:a.part.approval!.id,approved:true});expect((await getRun(a.runId))?.status).toBe("waiting");
    await expect(answerTaskApproval(owner,"origin",{runId:a.runId,approvalId:a.part.approval!.id,approved:false})).rejects.toMatchObject({status:409});
    await answerTaskApproval(owner,"origin",{runId:b.runId,approvalId:b.part.approval!.id,approved:false});scripted(response());await executeRun(a.runId);expect(fixture.exec).toHaveBeenCalledTimes(1);
  });
  it("preserves waiting requests across recovery without executing and expires them safely",async()=>{
    const {task,requests}=await paused();await reconcileAsyncTasks();expect(await pendingTaskApprovals(owner,"origin")).toEqual(requests);expect(fixture.exec).not.toHaveBeenCalled();
    await db.update(schema.delegatedTasks).set({deadlineAt:new Date(0)}).where(eq(schema.delegatedTasks.id,task.id));
    await expect(answerTaskApproval(owner,"origin",{runId:requests[0].runId,approvalId:requests[0].part.approval!.id,approved:true})).rejects.toMatchObject({status:409});
    await reconcileAsyncTasks();expect((await getRun(task.childRunId!))?.status).toBe("failed");expect(await pendingTaskApprovals(owner,"origin")).toEqual([]);
  });
  it.each(["origin","task"])("cancels paused children when Stop is pressed in %s",async(where)=>{
    const {task}=await paused();await stopRuns(owner,where==="origin"?"origin":task.childConversationId!);await reconcileAsyncTasks();expect((await getRun(task.childRunId!))?.status).toBe("cancelled");expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("keeps a parent's Stop when the approval sweeper finds the cancelled child past its deadline", async () => {
    const { task } = await paused();
    const child = (await getRun(task.childRunId!))!;
    const native = (child.resumeState as ResumeState).native!;
    await db.update(schema.agentRuns).set({ resumeState: { native: { ...native, deadlineAt: 0 } } }).where(eq(schema.agentRuns.id, child.id));
    await db.transaction(tx => requestCancelTx(tx, task.parentRunId!));
    await expireWaitingApprovals();

    expect(await getRun(child.id)).toMatchObject({ status: "cancelled", error: null });
    const [message] = await db.select().from(schema.messages).where(eq(schema.messages.id, child.messageId));
    expect(message.parts).toContainEqual(expect.objectContaining({ state: "output-denied", approval: expect.objectContaining({ approved: false, reason: "Not answered." }) }));
    expect(message.parts).not.toContainEqual(expect.objectContaining({ type: "data-run-error" }));
    const closing = (await readEvents(child.id, child.lastSeq)).map(event => event.chunk);
    expect(closing).toContainEqual({ type: "tool-output-denied", toolCallId: "command" });
    expect(closing).not.toContainEqual(expect.objectContaining({ type: "error" }));
    expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("revokes pending requests when the delegation edge or owner session changes",async()=>{
    const {task,requests}=await paused();await db.delete(schema.botDelegates).where(and(eq(schema.botDelegates.botId,"queen"),eq(schema.botDelegates.delegateBotId,"bot")));
    await expect(answerTaskApproval(owner,"origin",{runId:requests[0].runId,approvalId:requests[0].part.approval!.id,approved:true})).rejects.toMatchObject({status:403});await reconcileAsyncTasks();expect((await getRun(task.childRunId!))?.status).toBe("failed");expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("uses durable scheduling even when a native workspace specialist is requested in sync mode",async()=>{
    const [bot]=await db.select().from(schema.bots).where(eq(schema.bots.id,"queen"));const [app]=await db.select().from(schema.aiApps).where(eq(schema.aiApps.id,"model"));
    const ctx:AgentCtx={principal:owner,bot,app,conversationId:"origin",depth:0,background:false,toolSettings:await getSetting("tools"),awaitTask:()=>{}};
    const tools=await buildToolset(ctx);expect(tools.entries.find(e=>e.name.startsWith("ask_"))?.tool.description).toContain("Both mode values schedule independent work");await tools.close();
  });
  it("serializes simultaneous answers from coordinator and task views into one queued segment",async()=>{
    const {task,requests}=await paused();const r=requests[0];const answer={runId:r.runId,approvalId:r.part.approval!.id,approved:true};fixture.enqueue.mockClear();
    await Promise.all([answerTaskApproval(owner,"origin",answer),answerTaskApproval(owner,task.childConversationId!,answer)]);
    expect((await getRun(r.runId))?.segment).toBe(1);expect(fixture.enqueue).toHaveBeenCalledTimes(1);
    scripted(response());await executeRun(r.runId);expect(fixture.exec).toHaveBeenCalledTimes(1);
  });
  it("blocks stale owner sessions and changed tool configuration before dispatch",async()=>{
    const {requests}=await paused();const r=requests[0];const answer={runId:r.runId,approvalId:r.part.approval!.id,approved:true};
    await db.update(schema.users).set({sessionVersion:1}).where(eq(schema.users.id,"owner"));
    await expect(answerTaskApproval(owner,"origin",answer)).rejects.toMatchObject({status:403});
    await db.update(schema.users).set({sessionVersion:0}).where(eq(schema.users.id,"owner"));
    await answerTaskApproval(owner,"origin",answer);
    await db.update(schema.botTools).set({approval:"ask"}).where(eq(schema.botTools.botId,"bot"));
    scripted(response());await executeRun(r.runId);expect(fixture.exec).not.toHaveBeenCalled();expect((await getRun(r.runId))?.status).toBe("failed");
  });
  it("cancels when a running child pauses after the initial Stop snapshot",async()=>{
    const {task}=await paused();await db.update(schema.agentRuns).set({status:"running",holder:"fixture-worker"}).where(eq(schema.agentRuns.id,task.childRunId!));
    fixture.lock.mockImplementationOnce(async (value: unknown) => { const tx=value as typeof db; await tx.update(schema.agentRuns).set({status:"waiting",holder:null}).where(eq(schema.agentRuns.id,task.childRunId!)); });
    const result=await stopRuns(owner,task.childConversationId!);expect(result.cancelled).toBe(1);expect((await getRun(task.childRunId!))?.status).toBe("cancelled");expect(fixture.exec).not.toHaveBeenCalled();
  });
  it("recovers an approved queued segment after lost queue delivery without replaying a command",async()=>{
    const {requests}=await paused();const r=requests[0];fixture.enqueue.mockRejectedValueOnce(new Error("Synthetic queue unavailable"));
    await answerTaskApproval(owner,"origin",{runId:r.runId,approvalId:r.part.approval!.id,approved:true});expect((await getRun(r.runId))?.status).toBe("queued");
    scripted(response());await executeRun(r.runId);await executeRun(r.runId);expect(fixture.exec).toHaveBeenCalledTimes(1);
  });
  it("rotates healthy recovery rows so later expired requests cannot starve",async()=>{
    const {task}=await paused();const original=(await getRun(task.childRunId!))!;
    // Simulate a global batch across many owners without invoking production admission or tools.
    const runs=Array.from({length:101},(_,i)=>({...original,id:`batch-run-${i}`,messageId:`batch-message-${i}`,conversationId:`batch-chat-${i}`,updatedAt:new Date(1000+i)}));
    await db.insert(schema.conversations).values(runs.map(run=>({id:run.conversationId,userId:"owner",botId:"bot",source:"delegation" as const})));
    await db.insert(schema.agentRuns).values(runs);
    await db.insert(schema.delegatedTasks).values(runs.map((run,i)=>({...task,id:`batch-task-${i}`,rootTaskId:`batch-task-${i}`,childRunId:run.id,childConversationId:run.conversationId,originToolCallId:`batch-call-${i}`,deadlineAt:i===100?new Date(0):new Date(Date.now()+60_000)})));
    await reconcileAsyncTasks();expect((await getRun("batch-run-100"))?.status).toBe("waiting");
    await reconcileAsyncTasks();expect((await getRun("batch-run-100"))?.status).toBe("failed");expect(fixture.exec).not.toHaveBeenCalled();
  },30_000); // Two 100-row embedded Postgres batches exceed the default timeout in CI Docker.

  it("relays and executes the approved file write with its original bytes once",async()=>{
    const content='<svg xmlns="http://www.w3.org/2000/svg"><text>fixture</text></svg>';
    const {requests}=await paused([{type:"tool-call",toolCallId:"write",toolName:"workspace_write",input:JSON.stringify({path:"drawing.svg",content})},finish("tool-calls")]);
    expect(fixture.write).not.toHaveBeenCalled();const r=requests[0];
    await answerTaskApproval(owner,"origin",{runId:r.runId,approvalId:r.part.approval!.id,approved:true});scripted(response());await executeRun(r.runId);await executeRun(r.runId);
    expect(fixture.write).toHaveBeenCalledTimes(1);expect(Buffer.from(fixture.write.mock.calls[0][1].contentB64,"base64").toString()).toBe(content);expect(fixture.exec).not.toHaveBeenCalled();
  });

});
