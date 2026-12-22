import { createHash, randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { assertNoOtherHermes, installationId, HERMES_RELEASE, validateInstallation, type ControllerConfig } from "./config";
import { managedPrompt, managedAnswer, skipManagedPrompt, managedControl, nativeAttachments, type NativeAttachment, type ManagedPrompt, type ManagedRunView } from './interactions';
import { NativeRpc, object, string, type RpcFrame, type RpcObject, type RpcTransport } from "./rpc";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const PairInput = z.object({ runtimeId: id, ownerId: id, name: z.string().trim().min(1).max(80),
  exclusive: z.literal(true), model: z.string().max(200).regex(/^[A-Za-z0-9_./:-]*$/).default(""),
  provider: z.string().max(100).regex(/^[A-Za-z0-9_:-]*$/).default("") }).strict()
  .refine(v => !!v.model === !!v.provider, "Choose both a provider and model, or leave both blank for the native profile default");
const Binding = z.object({ bindingId: id, ownerId: id, botId: id, appId: id, name: z.string(), model: z.string(), provider: z.string() });
export type LocalBinding = z.infer<typeof Binding>;
const Stored = z.object({ runtimeId: id, binding: Binding.optional(), sessions: z.record(z.string(), z.string()),
  receipts: z.record(z.string(), z.object({ runId: id, sessionKey: z.string(), status: z.enum(["running", "completed", "failed", "cancelled", "interrupted"]), digest: z.string().optional() })),
  operations: z.record(z.string(), z.object({ runId: id, digest: z.string(), outcome: z.enum(["pending", "accepted", "rejected"]).optional() })).default({}),
  sessionYolo: z.record(id, z.literal(true)).default({}) });
type Stored = z.infer<typeof Stored>;
export type LocalEvent = { event: string; [key: string]: unknown };
type LocalRun = { id: string; receipt: string; sessionKey: string; nativeId?: string; status: string; cancel: boolean;
  output?: string; error?: string; events: LocalEvent[]; bytes: number; seq: number;
  inputs: Map<string, { nativeId: string | number; prompt: ManagedPrompt }>; queued?: string; queueClaim?: boolean; waitingQueuedStart?: boolean; submitted?: boolean;
  approvals: Map<string, { nativeId: string | number; toolId?: string; allowOnce: boolean; request: LocalEvent }>; tools: Map<string, string>; syntheticApproval?: string;
  terminalCandidate?: { epoch: number; status: "completed" | "failed" | "cancelled"; error?: string; usage: RpcObject }; terminalEpoch?: number; settling?: boolean; controlAdmissions?: number;
  usageBefore?: RpcObject; runtime: RpcObject; timer?: NodeJS.Timeout; cancelTimer?: NodeJS.Timeout };

export class LocalError extends Error { constructor(public status: number, message: string) { super(message); } }
const key = () => randomUUID().replaceAll("-", "");
const active = (r: LocalRun) => r.status === "running" || r.status === "waiting_for_approval" || r.status === "waiting_for_input";

/** Sole engine owner. Persistent file contains IDs/admission receipts only, never transcripts or credentials. */
export class LocalController {
  readonly changes = new EventEmitter();
  readonly runtimeId: string;
  private stored: Stored;
  private rpc?: NativeRpc;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private profileLock = false;
  private runs = new Map<string, LocalRun>();
  private liveSessions = new Map<string, string>();
  private error: string | null = null;
  private storageFailed = false;
  private stateFile: string;
  constructor(readonly config: ControllerConfig, private container?: { validate: () => Promise<void>; transport: () => RpcTransport; authorize?: () => void;
    admission?:{sessionId:()=>string;receipt:()=>string;purpose?:()=> 'chat'|'learning'} }) {
    this.runtimeId = installationId(config);
    this.stateFile = path.join(config.stateDir, "bindings.json");
    try { this.stored = Stored.parse(JSON.parse(readFileSync(this.stateFile, "utf8"))); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Controller metadata is unreadable. Restore its original mapping; do not reset it to retry a turn.");
      this.stored = { runtimeId: this.runtimeId, sessions: {}, receipts: {}, operations: {}, sessionYolo: {} };
    }
    if (this.stored.runtimeId !== this.runtimeId) throw new Error("Installation changed. Restore the original controller paths; retained bindings cannot move to another profile.");
  }
  private save() {
    this.assertStorage();
    try {
    const temp = `${this.stateFile}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.stored), { mode: 0o600, flag: "w" });
    const fd = openSync(temp, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, this.stateFile);
    const dir = openSync(this.config.stateDir, "r"); try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch {
      this.storageFailed = true;
      this.error = "Controller metadata could not be persisted. The engine is being stopped. Repair storage and restart the controller; do not resend uncertain work or erase its receipts.";
      void this.rpc?.stop().catch(() => {});
      throw new LocalError(503, this.error);
    }
  }
  private assertStorage() {
    if (this.storageFailed) throw new LocalError(503, this.error ?? "Controller storage needs repair and restart");
  }
  status() {
    return { runtimeId: this.runtimeId, label: this.config.label, release: HERMES_RELEASE,
      status: this.stopping ? "stopping" : this.starting ? "starting" : this.rpc?.alive ? "ready" : "stopped",
      error: this.error, binding: this.stored.binding ?? null,
      capabilities: ["text", "native-sessions", "native-attachments", "approve-once", "deny", "stop", "steer", "queue", "native-snapshot", ...(this.rpc?.serverRequests ?? []).filter(m => m !== "approval")],
      trust: "Single trusted administrator; exclusive profile; direct native chats only" };
  }
  pair(raw: unknown) {
    this.assertStorage();
    const input = PairInput.parse(raw);
    if (input.runtimeId !== this.runtimeId) throw new LocalError(409, "The detected installation changed. Refresh before pairing.");
    if (!this.rpc?.alive) throw new LocalError(409, "Start the selected installation before pairing.");
    const existing = this.stored.binding;
    if (existing) {
      if (existing.ownerId !== input.ownerId || existing.model !== input.model || existing.provider !== input.provider)
        throw new LocalError(409, "This profile is already paired. Its owner and model binding cannot be replaced.");
      return existing;
    }
    const binding = { bindingId: key(), ownerId: input.ownerId, botId: key(), appId: key(), name: input.name, model: input.model, provider: input.provider };
    this.stored.binding = binding;
    this.save(); return binding;
  }
  assertBinding(bindingId: string) {
    if (this.stored.binding?.bindingId !== bindingId) throw new LocalError(403, "This bot is not paired with this local runtime.");
    return this.stored.binding;
  }
  async start() {
    this.assertStorage();
    if (this.starting) return this.starting;
    if (this.stopping) throw new LocalError(409, "Native Hermes is stopping. Refresh when it has ended.");
    if (this.rpc?.alive) { await this.rpc.call("ping"); return; }
    this.starting = this.startInner();
    try { await this.starting; } finally { this.starting = undefined; }
  }
  private async startInner() {
    this.error = null;
    try {
      if (this.container) {
        await this.container.validate();
      } else {
      const detected = await validateInstallation(this.config);
      if (installationId(detected) !== this.runtimeId) throw new LocalError(409, "Installation paths changed. Restore the selected canonical profile before restarting.");
      // Shared canonical profile lock also rejects controllers with different metadata/socket directories.
      const lock = await open(path.join(this.config.profileHome, ".collectiveui-owner.lock"), "wx", 0o600)
        .catch(() => { throw new LocalError(409, "Profile ownership is locked. Stop its existing controller. After a crash, verify all Hermes processes have exited before the operator removes .collectiveui-owner.lock."); });
      this.profileLock = true;
      await lock.writeFile(JSON.stringify({ controllerPid: process.pid, runtimeId: this.runtimeId })); await lock.close();
      await assertNoOtherHermes(this.config);
      }
      this.rpc = new NativeRpc(this.config, f => this.onFrame(f), () => this.onExit(), () => this.cleanupFailed(), this.container?.transport(), this.container?.authorize);
      await this.rpc.start();
      // Only after exclusive startup proves there is no previous live owner can old receipts settle interrupted.
      for (const receipt of Object.values(this.stored.receipts)) if (receipt.status === "running") receipt.status = "interrupted";
      this.save();
    } catch (e) {
      this.error = e instanceof Error ? e.message : "Native Hermes could not start";
      await this.rpc?.stop(); await this.releaseProfileLock(); throw e;
    }
  }
  async reconnect() {
    this.assertStorage();
    if (!this.rpc?.alive) throw new LocalError(409, "The engine is stopped. Use Start to reopen the existing profile.");
    await this.rpc.call("ping");
  }
  private async releaseProfileLock() {
    if (!this.profileLock) return;
    await unlink(path.join(this.config.profileHome, ".collectiveui-owner.lock")); this.profileLock = false;
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      await this.starting?.catch(() => {});
      await this.rpc?.stop(); await this.releaseProfileLock();
    })();
    try { await this.stopping; } finally { this.stopping = undefined; }
  }
  private cleanupFailed() {
    this.error = "Owned Hermes process cleanup could not be confirmed. Ownership remains locked; the operator must reconcile all runtime processes before restarting.";
  }
  private halt() {
    void this.stop().catch(() => this.cleanupFailed());
  }
  private onExit() {
    if (!this.stopping && !this.error) this.error = "Native Hermes exited. Use Stop to release its confirmed ended process, then Start to reconnect to the saved profile.";
    this.liveSessions.clear();
    if (this.storageFailed) {
      for (const r of this.runs.values()) { clearTimeout(r.timer); clearTimeout(r.cancelTimer); }
      return; // do not turn an uncertain metadata outcome into a confirmed terminal receipt
    }
    for (const r of this.runs.values()) if (active(r)) this.finish(r, "interrupted", "Native Hermes stopped. Its native session is retained; this turn was not retried.");
    // The explicit Stop/Start error path releases ownership. Unexpected exits retain a fail-closed lock.
  }
  private settingsHold = false;
  /** Close admission synchronously before checking active work, including pending approvals. */
  holdForSettings() {
    if (this.settingsHold || this.starting || this.stopping || [...this.runs.values()].some(active))
      throw new LocalError(409, 'A profile in your runtime has unfinished work. Finish or stop its turn before changing settings.');
    this.settingsHold = true;
    return () => { this.settingsHold = false; };
  }
  get supportsSessionApprovalControl() { return !this.container; }
  /** Controller-owned policy; never calls native config.set or changes a profile default. */
  sessionApprovalMode(bindingId: string, sessionId: string, enabled?: boolean) {
    this.assertStorage(); this.assertBinding(bindingId); id.parse(sessionId);
    if (this.container) throw new LocalError(400, 'Session YOLO is not supported on this native transport.');
    if (!this.rpc?.alive || this.starting || this.stopping) throw new LocalError(409, 'Start the local controller before verifying session approvals.');
    if (enabled !== undefined) {
      const release = this.holdForSettings();
      try {
        if (enabled) {
          if (!Object.hasOwn(this.stored.sessionYolo, sessionId) && Object.keys(this.stored.sessionYolo).length >= 1000)
            throw new LocalError(409, 'Session approval metadata capacity reached.');
          this.stored.sessionYolo[sessionId] = true;
        } else delete this.stored.sessionYolo[sessionId];
        this.save();
      } finally { release(); }
    }
    return { session_id: sessionId, profile: bindingId, scope: 'session' as const, enabled: Object.hasOwn(this.stored.sessionYolo, sessionId) };
  }
  begin(bindingId: string, raw: unknown, receipt: string) {
    this.container?.authorize?.();
    if (this.settingsHold) throw new LocalError(409, 'Profile settings are being updated or tested. Try again after they settle.');
    this.assertStorage();
    const binding = this.assertBinding(bindingId);
    const input = z.object({ input: z.string().max(64000), session_id: id, instructions: z.string().max(128000).optional(), model: z.never().optional(), attachments: nativeAttachments.optional() }).strict().refine(v => !!v.input.trim() || !!v.attachments?.length, "Enter a message or attachment").parse(raw);
    if(this.container?.admission?.purpose?.()==='learning')throw new LocalError(403,'Native learning contexts cannot submit ordinary chat.');
    return this.admit(binding,input,receipt,false);
  }
  beginLearning(bindingId:string) {
    this.container?.authorize?.();this.assertStorage();
    const admission=this.container?.admission;
    if(admission?.purpose?.()!=='learning' || this.settingsHold)throw new LocalError(403,'This context cannot start native learning.');
    return this.admit(this.assertBinding(bindingId),{input:'native-learning',session_id:admission.sessionId()},admission.receipt(),true);
  }
  private admit(binding:LocalBinding,input:{input:string;session_id:string;attachments?:NativeAttachment[]},receipt:string,learning:boolean) {
    if(this.container?.admission && (input.session_id!==this.container.admission.sessionId() || receipt!==this.container.admission.receipt()))
      throw new LocalError(403,'This native admission belongs to another run or conversation.');
    const digest = createHash("sha256").update(JSON.stringify([input.input, input.attachments ?? []])).digest("hex");
    id.parse(receipt);
    const previous = this.stored.receipts[receipt];
    if (previous) {
      if (previous.sessionKey !== input.session_id) throw new LocalError(409, "This admission receipt belongs to another session");
      if (previous.digest && previous.digest !== digest) throw new LocalError(409, "This admission receipt belongs to different content");
      return previous.runId;
    }
    if (!this.rpc?.alive || this.starting || this.stopping) throw new LocalError(409, "Start your native runtime before chatting. Personal Docker runtimes are in Settings → Connected accounts.");
    if ([...this.runs.values()].some(active)) throw new LocalError(429, "This personal Hermes profile already has an unfinished turn. Finish its approval or stop it first.");
    if ((Object.keys(this.stored.receipts).length + Object.keys(this.stored.operations).length) >= 10000 || Object.keys(this.stored.sessions).length >= 1000)
      throw new LocalError(409, "Pilot metadata capacity reached. Ask the operator to archive this pilot; receipts are retained to prevent duplicate execution.");
    const runId = `run_${key()}`;
    const r: LocalRun = { id: runId, receipt, sessionKey: input.session_id, status: "running", cancel: false, events: [], bytes: 0, seq: 0,
      inputs: new Map(), approvals: new Map(), tools: new Map(), runtime: {} };
    this.runs.set(runId, r);
    this.stored.receipts[receipt] = { runId, sessionKey: input.session_id, status: "running", digest };
    this.save(); // Write-ahead admission: an uncertain prompt is never silently resubmitted.
    r.timer = setTimeout(() => { this.error = "Local turn exceeded the 30-minute pilot limit."; this.halt(); }, 30 * 60_000);
    const admittedRpc = this.rpc;
    void this.submit(r, input.input, binding, input.attachments ?? [],learning).catch(() => {
      // An old request can reject after Stop completed and a new gateway started.
      if (this.rpc !== admittedRpc || !active(r)) return;
      this.error = "Hermes could not admit or resume this turn. Check its native profile logs. Stop and Start before continuing; no automatic retry was made.";
      // A timeout may have accepted the prompt. Stop our owned process before declaring the turn over.
      this.halt();
    });
    return runId;
  }
  private async submit(r: LocalRun, text: string, binding: LocalBinding, attachments: NativeAttachment[],learning=false) {
    const rpc = this.rpc!;
    let runtime = this.liveSessions.get(r.sessionKey);
    if (!runtime) {
      const storedId = this.stored.sessions[r.sessionKey];
      const response = storedId
        ? await rpc.call("session.resume", { session_id: storedId })
        : await rpc.call("session.create", { cwd: this.config.workDir, ...(binding.model ? { model: binding.model, provider: binding.provider } : {}) });
      const info = object(response.info);
      const durableId = string(response.stored_session_id) || string(info.stored_session_id) || string(response.session_key);
      if (info.desktop_contract !== 8 || !string(response.session_id) || !durableId) throw new Error("Unsupported native session contract");
      // Never attach to auto-continued or already running native work we did not admit.
      if (response.running === true || response.status === "streaming" || response.auto_continue) throw new Error("Native session is already running");
      runtime = string(response.session_id);
      // Hermes may follow the compression continuation of our own stored session. Native lineage is authoritative.
      this.stored.sessions[r.sessionKey] = durableId;
      this.save(); this.liveSessions.set(r.sessionKey, runtime);
      r.runtime = { model: string(info.model), provider: string(info.provider) };
    }
    r.nativeId = runtime;
    if (!active(r)) return;
    if (r.cancel) { this.finish(r, "cancelled"); return; }
    // Gateway usage is cumulative. Capture a baseline, not a made-up per-turn count.
    r.usageBefore = object(await rpc.call("session.usage", { session_id: runtime }));
    if (!active(r)) return;
    if (r.cancel) { this.finish(r, "cancelled"); return; }
    if(learning) {
      const result=await rpc.call('collective.learning.run',{session_id:runtime},90000);
      if(result.finished!==true)throw new Error('Native learning did not confirm completion');
      if(!active(r) || r.cancel)return;
      r.terminalCandidate={epoch:r.terminalEpoch??0,status:'completed',usage:{}};
      await this.settleNative(r);return;
    }
    let outgoing = text;
    let staged = false;
    const cancelStaging = () => {
      if (staged) { this.error = "Attachment staging was cancelled. The owned engine is being stopped to discard pending images before reuse."; this.halt(); }
      else this.finish(r, "cancelled");
    };
    for (const file of attachments) {
      if (!active(r) || r.cancel) { cancelStaging(); return; }
      staged = true; // An uncertain attachment RPC may have staged native bytes.
      const params = { session_id: runtime, filename: file.name, content_base64: file.contentBase64 };
      const attached = file.mediaType.startsWith('image/') ? await rpc.call('image.attach_bytes', params)
        : file.mediaType === 'application/pdf' ? await rpc.call('pdf.attach', params, 60000)
        : await rpc.call('file.attach', { session_id: runtime, name: file.name, data_url: `data:${file.mediaType};base64,${file.contentBase64}` });
      if (attached.attached !== true) throw new Error('Native attachment staging failed');
      if (typeof attached.ref_text === 'string' && attached.ref_text) outgoing += `\n${attached.ref_text}`;
    }
    if (!active(r) || r.cancel) { cancelStaging(); return; }
    const response = await rpc.call("prompt.submit", { session_id: runtime, text: outgoing });
    if (response.status !== "streaming") throw new Error("Native gateway did not exclusively admit this turn");
    r.submitted = true;
    if (r.cancel && active(r)) await this.cancel(r.id);
  }
  private emit(r: LocalRun, e: LocalEvent) {
    const bytes = Buffer.byteLength(JSON.stringify(e));
    if (r.bytes + bytes > 4 * 1024 * 1024 || r.events.length >= 10000) {
      this.error = "Local turn exceeded the pilot event limit; engine stopped to prevent untracked work.";
      this.halt(); return;
    }
    r.events.push({ ...e, _seq: String(++r.seq) }); r.bytes += bytes; this.changes.emit(r.id);
  }
  private finish(r: LocalRun, status: "completed" | "failed" | "cancelled" | "interrupted", error?: string, extra: RpcObject = {}) {
    if (!active(r)) return;
    r.status = status; r.error = error; r.approvals.clear(); r.inputs.clear(); clearTimeout(r.timer); clearTimeout(r.cancelTimer);
    this.stored.receipts[r.receipt].status = status; this.save();
    this.emit(r, { event: `run.${status}`, error, output: r.output, runtime: r.runtime, ...extra });
    this.changes.emit(r.id);
    // Retain bounded display replay in RAM only; durable transcript belongs to Hermes.
    const ended = [...this.runs.values()].filter(v => !active(v));
    for (const old of ended.slice(0, -20)) this.runs.delete(old.id);
  }
  private onFrame(f: RpcFrame) {
    const p = object(f.params), payload = object(p.payload);
    if (f.method === "event" && p.type === "session.info" && string(payload.stored_session_id)) {
      const mapping = [...this.liveSessions].find(([, nativeId]) => nativeId === p.session_id);
      if (mapping) { this.stored.sessions[mapping[0]] = string(payload.stored_session_id); this.save(); }
    }
    const r = [...this.runs.values()].find(v => active(v) && v.nativeId === p.session_id);
    if (!r && f.method === 'event' && p.type === 'message.start' && [...this.liveSessions.values()].includes(string(p.session_id))) {
      this.error = 'Native work started after the recorded turn ended. The owned engine is being stopped to prevent untracked execution.'; this.halt(); return;
    }
    if (f.id !== undefined && f.method) {
      if (r && f.method !== 'approval' && this.rpc?.serverRequests.includes(f.method)) {
        const requestId = key(), prompt = managedPrompt(requestId, f.method, p);
        if (prompt) {
          if (r.cancel) { this.rpc.answer(f.id, skipManagedPrompt(prompt)); return; }
          r.inputs.set(requestId, { nativeId: f.id, prompt }); r.status = 'waiting_for_input';
          this.changes.emit(r.id); return;
        }
      }
      if (f.method !== "approval" || !r) {
        this.rpc?.answer(f.id);
        if (r) { this.error = `Native interaction '${string(f.method).slice(0, 60)}' is not supported in this pilot. Use Hermes directly after stopping the controller.`; this.halt(); }
        return;
      }
      if (r.cancel) { this.rpc?.answer(f.id, { choice: "deny" }); return; }
      const candidates = [...r.tools].filter(([, name]) => name === (string(p.tool_name) || "terminal"));
      if (candidates.length > 1) { this.rpc?.answer(f.id, { choice: "deny" }); this.error = "Concurrent native approvals could not be paired safely; engine stopped."; this.halt(); return; }
      // This is the recoverable approval RPC, after Hermes' hard deny/tool guards.
      // Never grant persistent trust, answer protected prompts, or override a deny-only request.
      if (!this.container && Object.hasOwn(this.stored.sessionYolo, r.sessionKey) &&
          string(p.request_id) && Array.isArray(p.choices) && p.choices.includes('once')) {
        this.rpc?.answer(f.id, { choice: 'once' });
        return;
      }
      const requestId = key();
      let toolId = candidates[0]?.[0];
      if (!toolId) {
        toolId = `approval_${requestId}`; r.syntheticApproval = toolId;
        this.emit(r, { event: "tool.started", tool: "approval", tool_id: toolId, preview: string(p.command) });
      }
      const request = { event: "approval.request", request_id: requestId, tool_id: toolId, command: string(p.command), description: string(p.description) };
      r.approvals.set(requestId, { nativeId: f.id, toolId, allowOnce: Array.isArray(p.choices) && p.choices.includes('once'), request }); r.status = "waiting_for_approval";
      this.emit(r, request);
      return;
    }
    if (f.method !== "event" || !r) return;
    switch (p.type) {
      case "error":
        this.error = "Native Hermes reported a session error. The owned engine was stopped; check the profile logs before restarting.";
        this.halt(); break;
      case "message.start":
        r.terminalCandidate = undefined; r.terminalEpoch = (r.terminalEpoch ?? 0) + 1;
        if (r.waitingQueuedStart) { r.queued = undefined; r.queueClaim = false; r.waitingQueuedStart = false; }
        break;
      case "message.delta": this.emit(r, { event: "message.delta", delta: string(payload.text) }); break;
      case "session.info":
        r.runtime = { model: string(payload.model), provider: string(payload.provider) };
        if (string(payload.stored_session_id)) { this.stored.sessions[r.sessionKey] = string(payload.stored_session_id); this.save(); }
        break;
      case "tool.start": {
        const toolId = string(payload.tool_id), name = string(payload.name);
        if (!toolId || !name) break;
        r.tools.set(toolId, name);
        this.emit(r, { event: "tool.started", tool: name, tool_id: toolId, preview: JSON.stringify(payload.args ?? payload.context ?? "").slice(0, 16000) }); break;
      }
      case "tool.complete": {
        const toolId = string(payload.tool_id), name = r.tools.get(toolId);
        if (!name) break;
        r.tools.delete(toolId);
        this.emit(r, { event: "tool.completed", tool: name, tool_id: toolId, preview: JSON.stringify(payload.result ?? payload.summary ?? "").slice(0, 32000), duration: payload.duration_s, error: !!object(payload.result).error }); break;
      }
      case "request.cancel": {
        for (const [id, pending] of r.approvals) if (pending.nativeId === payload.id) r.approvals.delete(id);
        for (const [id, pending] of r.inputs) if (pending.nativeId === payload.id) r.inputs.delete(id);
        r.status = r.approvals.size ? "waiting_for_approval" : r.inputs.size ? "waiting_for_input" : "running";
        break;
      }
      case "message.complete": {
        r.output = string(payload.text);
        const usage = object(payload.usage), baseline = object(r.usageBefore?.usage ?? r.usageBefore);
        const counts: RpcObject = {};
        for (const [native, target] of [["input", "input_tokens"], ["output", "output_tokens"]]) {
          if (typeof usage[native] === "number" && typeof baseline[native] === "number" && Number(usage[native]) >= Number(baseline[native])) counts[target] = Number(usage[native]) - Number(baseline[native]);
        }
        if (string(usage.model)) r.runtime.model = usage.model;
        if (r.syntheticApproval) { this.emit(r, { event: "tool.completed", tool: "approval", tool_id: r.syntheticApproval, preview: JSON.stringify({ status: "settled", note: "Native approval interaction ended. See Hermes tool results for execution outcome." }) }); r.syntheticApproval = undefined; }
        const status = payload.status === "complete" && !payload.partial ? "completed" : payload.status === "interrupted" ? "cancelled" : "failed";
        if (r.queued || r.queueClaim) r.waitingQueuedStart = true;
        r.terminalCandidate = { epoch: r.terminalEpoch ?? 0, status, usage: counts,
          ...(status === "failed" ? { error: "The native Hermes turn did not complete. Check its profile logs and provider configuration." } : {}) };
        // Failed and interrupted turns can also dispatch accepted native follow-ups after this event.
        void this.settleNative(r);
        break;
      }
    }
  }
  private async settleNative(r: LocalRun) {
    if (r.settling) return;
    r.settling = true;
    const rpc = this.rpc;
    try {
      while (active(r) && rpc?.alive && rpc === this.rpc) {
        const candidate = r.terminalCandidate;
        if (!candidate) break;
        const proof = await rpc.call('collective.session.settled', { session_id: r.nativeId }, 5000);
        if (proof.session_id !== r.nativeId || typeof proof.settled !== 'boolean') throw new Error('Invalid settlement proof');
        if (proof.settled && r.terminalCandidate === candidate && !r.controlAdmissions) {
          // Hermes may acknowledge a queued self-copy without retaining it. A fresh worker proof
          // confirms there is no successor; the local admission claim must not outlive that proof.
          r.queued = undefined; r.queueClaim = false; r.waitingQueuedStart = false;
          const status = r.cancel ? 'cancelled' : candidate.status;
          this.finish(r, status, r.cancel ? undefined : candidate.error, status === 'completed' ? { usage: candidate.usage } : {}); break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch {
      if (rpc === this.rpc && active(r)) { this.error = 'Native worker settlement could not be confirmed. The owned engine is being stopped; this turn will not be replayed.'; this.halt(); }
    } finally {
      r.settling = false;
      // A follow-up can complete while the preceding observer is unwinding.
      if (active(r) && r.terminalCandidate && rpc?.alive && rpc === this.rpc && !this.stopping) void this.settleNative(r);
    }
  }
  private assertRunScope(runId:string) {
    if(this.container?.admission && this.stored.receipts[this.container.admission.receipt()]?.runId!==runId)
      throw new LocalError(403,'This native run belongs to another context.');
  }
  getRun(runId: string) {
    this.container?.authorize?.();
    this.assertRunScope(runId);
    this.assertStorage();
    const r = this.runs.get(runId);
    if (r) {
      // A subscriber that lost the event stream shows the approval card from here.
      const [pending] = r.approvals.values();
      return { run_id: r.id, status: r.status, output: r.output, error: r.error,
        approval: pending && { ...pending.request, tool: r.tools.get(pending.toolId ?? "") ?? "approval" } };
    }
    const receipt = Object.values(this.stored.receipts).find(v => v.runId === runId);
    if (!receipt) throw new LocalError(404, "Unknown local run");
    if (receipt.status === "running") throw new LocalError(409, "Controller restarted with uncertain work. Restore exclusive engine ownership and Start before continuing.");
    // Retained receipt proves admission/outcome, not retained output. Never fabricate a successful answer.
    return { run_id: runId, status: receipt.status === "completed" ? "failed" : receipt.status,
      error: "Turn replay expired. The transcript remains in Hermes; do not resend this admission." };
  }
  events(runId: string, after: number) {
    this.container?.authorize?.();
    this.assertRunScope(runId);
    this.assertStorage();
    const r = this.runs.get(runId);
    if (!r) throw new LocalError(404, "Local replay is unavailable; check the retained run receipt");
    if (!Number.isSafeInteger(after) || after < 0 || after > r.seq) throw new LocalError(400, "Invalid replay cursor");
    return { events: r.events.filter(e => Number(e._seq) > after), ended: !active(r) };
  }
  approve(runId: string, raw: unknown) {
    this.container?.authorize?.();
    this.assertRunScope(runId);
    this.assertStorage();
    const { request_id, choice } = z.object({ request_id: id, choice: z.enum(["once", "deny"]) }).strict().parse(raw);
    const r = this.runs.get(runId), pending = r?.approvals.get(request_id);
    if (!r || !pending || !active(r) || r.cancel || !this.rpc?.alive) throw new LocalError(409, "This native approval expired or was withdrawn");
    if (choice === 'once' && !pending.allowOnce) throw new LocalError(403, 'This native request does not allow one-time approval.');
    r.approvals.delete(request_id); r.status = r.approvals.size ? "waiting_for_approval" : r.inputs.size ? "waiting_for_input" : "running";
    this.rpc.answer(pending.nativeId, { choice });
  }
  async nativeView(runId: string): Promise<ManagedRunView> {
    this.container?.authorize?.();
    this.assertRunScope(runId);
    this.assertStorage();
    const r = this.runs.get(runId);
    if (!r?.nativeId || !this.rpc?.alive || this.liveSessions.get(r.sessionKey) !== r.nativeId)
      throw new LocalError(409, 'Native session inspection is unavailable after restart. Send the next message to resume its retained session.');
    // Activate only this already-owned live runtime, never cold-resume unknown or auto-continued work.
    const snapshot = await this.rpc.call('session.activate', { session_id: r.nativeId, omit_messages: true });
    if (snapshot.session_id !== r.nativeId) throw new LocalError(409, 'Native session identity changed. Reload before continuing.');
    const info = object(snapshot.info), usage = object(info.usage), projected: Record<string, number> = {};
    for (const k of ['input', 'output', 'context_used', 'context_max', 'context_percent', 'cost_usd'])
      if (typeof usage[k] === 'number' && Number.isFinite(usage[k])) projected[k] = usage[k];
    return { running: active(r), status: r.status, model: string(info.model), provider: string(info.provider), usage: projected,
      prompts: [...r.inputs.values()].map(p => p.prompt), queued: r.queued ?? '', features: this.status().capabilities };
  }
  async nativeControl(runId: string, raw: unknown) {
    this.container?.authorize?.();
    this.assertRunScope(runId);
    this.assertStorage();
    const input = managedControl.parse(raw), r = this.runs.get(runId);
    if (!r || !active(r) || r.cancel || !r.nativeId || !this.rpc?.alive || this.liveSessions.get(r.sessionKey) !== r.nativeId)
      throw new LocalError(409, 'This native turn has ended or its identity changed.');
    if (input.operation === 'answer') {
      const pending = r.inputs.get(input.requestId);
      if (!pending) throw new LocalError(409, 'This native prompt expired or was answered elsewhere.');
      let result: RpcObject;
      try { result = managedAnswer(pending.prompt, input.answer); }
      catch { throw new LocalError(400, 'Invalid native prompt answer.'); }
      this.rpc.answer(pending.nativeId, result); r.inputs.delete(input.requestId);
      r.status = r.approvals.size ? 'waiting_for_approval' : r.inputs.size ? 'waiting_for_input' : 'running';
      return { answered: true };
    }
    if (!r.submitted) throw new LocalError(409, 'Wait for Hermes to confirm the current turn before steering or queueing.');
    if (this.settingsHold) throw new LocalError(409, 'Native maintenance is in progress.');
    const digest = createHash('sha256').update(JSON.stringify([input.operation, runId, input.text])).digest('hex');
    const existing = this.stored.operations[input.requestId];
    if (existing) {
      if (existing.runId !== runId || existing.digest !== digest) throw new LocalError(409, 'This native operation receipt belongs to other work.');
      if (existing.outcome === 'rejected') throw new LocalError(409, 'Hermes rejected this operation; it was not replayed.');
      if (existing.outcome !== 'accepted') throw new LocalError(503, 'This operation has an uncertain admission receipt and will not be replayed.');
      return { accepted: true, duplicate: true };
    }
    if (Object.keys(this.stored.operations).length + Object.keys(this.stored.receipts).length >= 10000) throw new LocalError(409, 'Native receipt capacity reached.');
    if (input.operation === 'queue' && (r.queued || r.queueClaim)) throw new LocalError(409, 'Only one next message can be queued.');
    this.stored.operations[input.requestId] = { runId, digest, outcome: "pending" }; this.save();
    if (input.operation === 'queue') { r.queueClaim = true; r.queued = input.text; if (r.terminalCandidate) r.waitingQueuedStart = true; }
    r.terminalEpoch = (r.terminalEpoch ?? 0) + 1;
    if (r.terminalCandidate) r.terminalCandidate = { ...r.terminalCandidate, epoch: r.terminalEpoch };
    r.controlAdmissions = (r.controlAdmissions ?? 0) + 1;
    try {
      const response = input.operation === 'steer'
        ? await this.rpc.call('session.steer', { session_id: r.nativeId, text: input.text })
        : await this.rpc.call('prompt.submit', { session_id: r.nativeId, text: input.text, queued: true });
      if (response.status === 'rejected') {
        this.stored.operations[input.requestId].outcome = 'rejected'; this.save();
        if (input.operation === 'queue') { r.queueClaim = false; r.queued = undefined; }
        throw new LocalError(409, 'Hermes rejected this correction or next message because the turn changed.');
      }
      if (!(input.operation === 'steer' ? ['queued'] : ['queued', 'streaming']).includes(string(response.status))) throw new Error('Native control admission unconfirmed');
      this.stored.operations[input.requestId].outcome = 'accepted'; this.save();
      return { accepted: true, duplicate: false };
    } catch (e) {
      if (e instanceof LocalError && e.status === 409) throw e;
      this.error = 'Native control admission could not be confirmed. The owned engine is being stopped; this operation will not be replayed.'; this.halt();
      throw new LocalError(503, this.error);
    } finally { r.controlAdmissions = (r.controlAdmissions ?? 1) - 1; }
  }
  async cancel(runId: string) {
    this.assertRunScope(runId);
    const r = this.runs.get(runId);
    if (!r) { this.getRun(runId); return; }
    if (!active(r)) return;
    r.cancel = true;
    r.cancelTimer ??= setTimeout(() => {
      this.error = "Hermes did not settle cancellation within 5 seconds. The controller stopped its owned engine; the native session is retained.";
      this.halt();
    }, 5000);
    for (const pending of r.approvals.values()) this.rpc?.answer(pending.nativeId, { choice: "deny" });
    r.approvals.clear();
    for (const pending of r.inputs.values()) this.rpc?.answer(pending.nativeId, skipManagedPrompt(pending.prompt));
    r.inputs.clear(); r.queued = undefined; r.queueClaim = false;
    if (r.nativeId) await this.rpc?.call("session.interrupt", { session_id: r.nativeId }, 8000);
    // Completion event (or explicit process shutdown), never RPC acknowledgement, confirms cancellation.
  }
}
