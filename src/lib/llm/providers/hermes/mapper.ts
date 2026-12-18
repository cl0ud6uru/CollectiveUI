/**
 * Turns Hermes Runs API events into AI SDK stream parts (pure; unit-tested against events recorded from a real
 * Hermes gateway). Hermes runs its tools itself, so tool calls are provider-executed and dynamic, named
 * `hermes__<tool>`, and a flagged command becomes a provider-side approval request on that tool's own call.
 *
 * Older Hermes tool events carry no call id: those completions are paired first-in-first-out per tool name.
 */
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import { HermesError, type HermesEvent, type HermesRunStatus } from "./client";

export const HERMES_TOOL_PREFIX = "hermes__";

/** What must survive while a turn waits for someone to answer an approval (kept with the parked run). */
export type MapperState = {
  runId: string;
  /** Open calls, oldest first. Only unclaimed tool starts retain a preview for matching across pauses. */
  open: { id: string; tool: string; upstreamId?: string; preview?: string; approved?: true }[];
  /** Calls whose approval was denied: the SDK already closed them, so their tool.completed is dropped. */
  denied: string[];
  /** The one decision expected at this pause. Generation is server state, never taken from the client. */
  pendingApproval?: { approvalId: string; executionGeneration?: number };
  /** Replayed prompts can have new SSE sequence numbers or linger in status snapshots. */
  answeredRequests?: string[];
  counter: number;
  /** Hermes' approval timeout, shown on the approval card. */
  approvalTimeoutSec?: number;
};

export type Approval = { approvalId: string; requestId: string; toolCallId: string };

export type Outcome =
  | { kind: "completed"; usage: LanguageModelV4Usage; output: string; runtime: { provider?: string; model?: string } }
  | { kind: "failed"; error: string }
  | { kind: "cancelled" };

export type Step = { parts: LanguageModelV4StreamPart[]; approval?: Approval & { command?: string; reason?: string }; outcome?: Outcome };

/** Stable per run and unique per call; safe inside the approval id (no dots). */
const callId = (runId: string, n: number) => `hc_${runId.replace(/^run_/, "").slice(0, 12)}_${n}`;

/** hermes.<run_id>.<request_id>.<tool_call_id>: everything a later request needs to answer and resume. */
export function approvalIdFor(runId: string, requestId: string, toolCallId: string) {
  return `hermes.${runId}.${requestId}.${toolCallId}`;
}

export function parseApprovalId(id: string): Approval | null {
  const m = /^hermes\.(run_[A-Za-z0-9]+)\.([A-Za-z0-9_-]{1,256})\.(hc_[A-Za-z0-9]+_\d+)$/.exec(id);
  return m ? { approvalId: id, requestId: m[2], toolCallId: m[3] } : null;
}

export const runIdOfApproval = (id: string) => /^hermes\.(run_[A-Za-z0-9]+)\./.exec(id)?.[1] ?? null;

const toolName = (tool: string) => `${HERMES_TOOL_PREFIX}${tool.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 50) || "tool"}`;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const upstreamId = (e: HermesEvent) => str(e.tool_call_id) || str(e.tool_id);

/** Authority prompts and legacy requests have different wire names, but use the same portal approval ID. */
function approvalRequest(e: HermesEvent, runId: string) {
  const requestId = str(e.prompt_id ?? e.request_id);
  const generation = num(e.execution_generation);
  if ((e.run_id !== undefined && e.run_id !== runId) || (e.kind !== undefined && e.kind !== "approval") ||
      (e.request_id !== undefined && e.request_id !== requestId) || !/^[A-Za-z0-9_-]{1,256}$/.test(requestId) ||
      (e.tool_id !== undefined && e.tool_call_id !== undefined && e.tool_id !== e.tool_call_id) ||
      (e.choices !== undefined && (!Array.isArray(e.choices) || !e.choices.includes("once") || !e.choices.includes("deny")))) {
    throw new HermesError("invalid_approval");
  }
  if (e.prompt_id !== undefined || e.execution_generation !== undefined) {
    if (e.prompt_id !== requestId || generation === undefined || !Number.isSafeInteger(generation) || generation < 0) {
      throw new HermesError("invalid_approval");
    }
  }
  return { requestId, generation };
}

export function usageFrom(raw: unknown): LanguageModelV4Usage {
  const u = (raw ?? {}) as Record<string, unknown>;
  const input = num(u.input_tokens);
  const cacheRead = num(u.cache_read_tokens);
  return {
    inputTokens: { total: input, noCache: input !== undefined ? input - (cacheRead ?? 0) : undefined, cacheRead, cacheWrite: num(u.cache_write_tokens) },
    outputTokens: { total: num(u.output_tokens), text: undefined, reasoning: undefined },
  };
}

export const EMPTY_USAGE: LanguageModelV4Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

/** A tool preview is usually JSON text (the tool's own result); keep it structured when it parses. */
function previewValue(preview: string): Record<string, unknown> {
  if (preview.startsWith("{")) {
    try {
      const v = JSON.parse(preview) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // cut at 500 characters by Hermes: fall through
    }
  }
  return { preview };
}

export class HermesMapper {
  readonly state: MapperState;
  private textId: string | null = null;
  private streamedText = "";
  private sawText = false;
  private held: { id: string; tool: string; preview: string } | null = null;
  private seq = 0;

  constructor(state: MapperState) {
    this.state = state;
  }

  static fresh(runId: string, approvalTimeoutSec?: number) {
    return new HermesMapper({ runId, open: [], denied: [], counter: 0, approvalTimeoutSec });
  }

  /** A tool call that started but isn't shown yet (Hermes asks for approval right after tool.started). */
  get holding() {
    return this.held !== null;
  }

  private nextId() {
    this.state.counter += 1;
    return callId(this.state.runId, this.state.counter);
  }

  private endText(parts: LanguageModelV4StreamPart[]) {
    if (this.textId) {
      parts.push({ type: "text-end", id: this.textId });
      this.textId = null;
    }
  }

  private text(parts: LanguageModelV4StreamPart[], delta: string) {
    if (!delta) return;
    if (!this.textId) {
      this.textId = `ht_${++this.seq}`;
      parts.push({ type: "text-start", id: this.textId });
    }
    parts.push({ type: "text-delta", id: this.textId, delta });
    this.streamedText += delta;
    this.sawText = true;
  }

  private toolCall(parts: LanguageModelV4StreamPart[], id: string, tool: string, input: Record<string, unknown>) {
    this.endText(parts);
    parts.push({ type: "tool-call", toolCallId: id, toolName: toolName(tool), input: JSON.stringify(input), providerExecuted: true, dynamic: true });
  }

  /** Shows the held tool call (no approval followed within the hold window). */
  flushHeld(): LanguageModelV4StreamPart[] {
    const parts: LanguageModelV4StreamPart[] = [];
    if (this.held) {
      const h = this.held;
      this.held = null;
      this.toolCall(parts, h.id, h.tool, { preview: h.preview });
    }
    return parts;
  }

  /** Marks an approval the person denied, so the tool's later "blocked" completion isn't shown twice. */
  denied(toolCallId: string) {
    if (!this.state.denied.includes(toolCallId)) this.state.denied.push(toolCallId);
  }

  answered(requestId: string, approvedCall?: string) {
    const call = this.state.open.find(o => o.id === approvedCall);
    if (call) call.approved = true;
    (this.state.answeredRequests ??= []).push(requestId);
    delete this.state.pendingApproval;
  }

  /** Take one unanswered prompt per segment. A later snapshot can contain both old and new prompts. */
  pendingFromStatus(status: HermesRunStatus): HermesEvent | undefined {
    if (status.run_id !== undefined && status.run_id !== this.state.runId) throw new HermesError("invalid_approval");
    const controls = Array.isArray(status.pending_controls) ? status.pending_controls.filter(c => c?.kind === "approval") : [];
    if (controls.some(control => !control.prompt_id)) throw new HermesError("invalid_approval");
    if (!controls.length && status.approval) controls.push(status.approval);
    if (!controls.length) throw new HermesError("invalid_approval");
    for (const control of controls) {
      const event = { ...control, event: "approval.request" };
      const { requestId, generation } = approvalRequest(event, this.state.runId);
      if (status.execution_generation !== undefined && generation !== status.execution_generation) throw new HermesError("stale_approval", 409);
      if (!this.state.answeredRequests?.includes(requestId)) return event;
    }
  }

  onEvent(e: HermesEvent, fromStatus = false): Step {
    const parts: LanguageModelV4StreamPart[] = e.event === "approval.request" ? [] : this.flushHeld();
    switch (e.event) {
      case "message.delta":
        this.text(parts, str(e.delta));
        break;
      case "message.interim":
        if (e.already_streamed !== true) this.text(parts, str(e.text) + "\n\n");
        break;
      case "reasoning.available": {
        // Hermes repeats the final answer here; only real reasoning is shown.
        const text = str(e.text).trim();
        if (text && text !== this.streamedText.trim() && !this.streamedText.includes(text)) {
          this.endText(parts);
          const id = `hr_${++this.seq}`;
          parts.push({ type: "reasoning-start", id }, { type: "reasoning-delta", id, delta: text }, { type: "reasoning-end", id });
        }
        break;
      }
      case "tool.started": {
        const id = this.nextId();
        const tool = str(e.tool) || "tool";
        this.state.open.push({ id, tool, preview: str(e.preview), ...(upstreamId(e) ? { upstreamId: upstreamId(e) } : {}) });
        // Held briefly: if Hermes flags it, the call is shown with the approval reason (see HermesModel).
        this.held = { id, tool, preview: str(e.preview) };
        this.streamedText = "";
        break;
      }
      case "tool.completed": {
        const tool = str(e.tool) || "tool";
        const upstream = upstreamId(e);
        const i = this.state.open.findIndex((o) => upstream ? o.upstreamId === upstream : o.tool === tool);
        if (i < 0) break;
        const [{ id }] = this.state.open.splice(i, 1);
        if (this.state.denied.includes(id)) break;
        const duration = num(e.duration);
        const value = { ...previewValue(str(e.preview)), ...(duration !== undefined ? { duration_s: duration } : {}) };
        this.endText(parts);
        parts.push({ type: "tool-result", toolCallId: id, toolName: toolName(tool), result: value as never, isError: e.error === true, dynamic: true });
        break;
      }
      case "subagent.start": {
        const id = this.nextId();
        this.state.open.push({ id, tool: "delegate_task" });
        this.toolCall(parts, id, "delegate_task", { goal: str(e.goal) || str(e.preview) });
        break;
      }
      case "subagent.complete": {
        const i = this.state.open.findIndex((o) => o.tool === "delegate_task");
        if (i < 0) break;
        const [{ id }] = this.state.open.splice(i, 1);
        const duration = num(e.duration_seconds);
        const result = { status: str(e.status) || "done", summary: str(e.summary) || str(e.preview), ...(duration !== undefined ? { duration_s: duration } : {}) };
        this.endText(parts);
        parts.push({ type: "tool-result", toolCallId: id, toolName: toolName("delegate_task"), result, isError: e.status === "failed", dynamic: true });
        break;
      }
      case "approval.request": {
        const { requestId, generation } = approvalRequest(e, this.state.runId);
        if (this.state.answeredRequests?.includes(requestId)) break;
        const command = str(e.command);
        // A preview may be abbreviated or belong to a different command lost in a stream gap.
        if (!command.trim()) throw new HermesError("invalid_approval");
        const reason = str(e.description) || str(e.pattern_key);
        const timeout = num(e.timeout_s) ?? this.state.approvalTimeoutSec;
        const upstream = upstreamId(e);
        const candidates = this.state.open.filter(o => o.preview !== undefined && (!upstream || o.upstreamId === upstream));
        const matches = !upstream && (fromStatus || candidates.length > 1) ? candidates.filter(o => o.preview === command) : candidates;
        // Never attach an uncorrelated prompt to the most recent of several concurrent calls.
        let target = matches.length === 1 ? matches[0] : undefined;
        if (!target) {
          target = { id: this.nextId(), tool: "approval", ...(upstream ? { upstreamId: upstream } : {}) };
          this.state.open.push(target);
        }

        if (this.held?.id === target.id) this.held = null;
        else parts.push(...this.flushHeld());
        // A late prompt updates the preview in place (same toolCallId) with the actual redacted command.
        this.toolCall(parts, target.id, target.tool, { command, reason, ...(timeout ? { expires_in_s: timeout } : {}) });
        delete target.preview;
        const approvalId = approvalIdFor(this.state.runId, requestId, target.id);
        if (!parseApprovalId(approvalId)) throw new HermesError("invalid_approval");
        this.state.pendingApproval = { approvalId, executionGeneration: generation };
        parts.push({ type: "tool-approval-request", approvalId, toolCallId: target.id });
        return { parts, approval: { approvalId, requestId, toolCallId: target.id, command, reason } };
      }
      case "run.completed": {
        const output = str(e.output);
        // Nothing streamed (e.g. the turn ran in a Hermes desktop's live Bot Chat): show the final answer.
        if (fromStatus && output) {
          // Tool replies can start with blank lines that Hermes trims from status.output.
          // Preserve the formatting already displayed and append only the missing suffix.
          const exact = output.startsWith(this.streamedText);
          const prefix = exact ? this.streamedText : this.streamedText.trimStart();
          const final = exact ? output : output.trimStart();
          if (final.startsWith(prefix)) this.text(parts, final.slice(prefix.length));
          else if (prefix.trimEnd() !== final.trimEnd()) {
            // An unrelated interim message stays in its own part.
            this.endText(parts);
            this.text(parts, output);
          }
        } else if (!this.sawText && output) this.text(parts, output);
        this.endText(parts);
        return { parts, outcome: { kind: "completed", usage: usageFrom(e.usage), output, runtime: (e.runtime ?? {}) as { provider?: string; model?: string } } };
      }
      case "run.failed":
        this.endText(parts);
        return { parts, outcome: { kind: "failed", error: str(e.error) || "The Hermes run failed." } };
      case "run.cancelled":
      case "run.interrupted":
        this.endText(parts);
        return { parts, outcome: { kind: "cancelled" } };
      default:
        break;
    }
    return { parts };
  }

  /**
   * Ends calls that lost their completion event or had no correlated start. Denied calls are already closed.
   */
  closeOpen(resultFor: (approved: boolean) => { result: Record<string, unknown>; isError: boolean }): LanguageModelV4StreamPart[] {
    const parts: LanguageModelV4StreamPart[] = [];
    for (const { id, tool, approved } of this.state.open.splice(0)) {
      if (this.state.denied.includes(id)) continue;
      const { result, isError } = resultFor(approved === true);
      this.endText(parts);
      parts.push({ type: "tool-result", toolCallId: id, toolName: toolName(tool), result: result as never, isError, dynamic: true });
    }
    return parts;
  }

  /** Closes open text at the end of a request (the run itself may continue later). */
  finish(): LanguageModelV4StreamPart[] {
    const parts = this.flushHeld();
    this.endText(parts);
    return parts;
  }
}
