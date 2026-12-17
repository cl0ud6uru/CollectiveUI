import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { convertToModelMessages, lastAssistantMessageIsCompleteWithApprovalResponses, streamText, toUIMessageStream, type UIMessageChunk } from 'ai';
import { ToolPartView } from '@/components/chat/tool-part';
import { applyApprovalDecisions, readyForApprovalContinuation } from '@/lib/agent/approval-merge';
import { nativeErrorText } from '@/lib/llm/native-errors';
import { applyFilter, eventLog, reduce, stored, userMessage } from './helpers/run-streams';
import { closeOpenParts, continueHermesStep, replayFilter } from '@/lib/runs/replay';
import { shouldStopProviderRun } from '@/lib/runs/decide';
import type { PortalUIMessage } from '@/lib/chat/store';
import { HermesLanguageModel } from '@/lib/llm/providers/hermes/model';
import { closeAllParked } from '@/lib/llm/providers/hermes/runs';
import type { ResumeState, RunHandle } from '@/lib/runs/types';
import type { HermesEvent } from '@/lib/llm/providers/hermes/client';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/session', () => ({}));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const frame = (event: HermesEvent, seq?: number) => `${seq !== undefined ? `id: ${seq}\n` : ''}data: ${JSON.stringify(event)}\n\n`;
function events(frames: string[], broken = false) {
  let offset = 0;
  return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
    if (offset < frames.length) controller.enqueue(new TextEncoder().encode(frames[offset++]));
    else if (broken) controller.error(new TypeError('Synthetic stream failure'));
    else controller.close();
  } }), { status: 200 });
}
function fixture(streams: (() => Response)[], status = { status: 'completed', output: 'Status result', usage: {} }) {
  const calls: { path: string; method: string; headers: Record<string, string> }[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname, method = init.method ?? 'GET';
    calls.push({ path, method, headers: init.headers as Record<string, string> });
    if (path.endsWith('/events')) return streams.shift()?.() ?? events([], true);
    if (method === 'POST' && path.endsWith('/runs')) return json({ run_id: 'run_synthetic' });
    if (path.endsWith('/stop')) return json({ status: 'stopping' });
    if (path.endsWith('/approval')) return json({ resolved: 1 });
    return json({ run_id: 'run_synthetic', ...status });
  }) as typeof fetch;
  return { calls, fetcher };
}
const model = (fetcher: typeof fetch, runId?: string | RunHandle, interactive = true) => new HermesLanguageModel('fixture', {
  target: { baseUrl: 'https://hermes.example.com', profile: 'fixture', apiKey: 'synthetic-key', fetch: fetcher },
  run: typeof runId === 'string' ? { id: runId, segment: 0, legacy: false, resumeState: null, saveResumeState() {} } : runId,
  sessionId: 'session-synthetic', sessionKey: 'scope-synthetic', interactive, approvalTimeoutSec: 1,
});
async function run(fetcher: typeof fetch, abortSignal?: AbortSignal) {
  const result = streamText({ model: model(fetcher), prompt: 'Synthetic fixture', abortSignal });
  const parts = [];
  for await (const part of result.fullStream) parts.push(part);
  return { text: await result.text, parts, messages: (await result.response).messages };
}
afterEach(() => { closeAllParked(); });

const control = { kind: 'approval', prompt_id: 'prompt-A', execution_generation: 17, choices: ['once', 'deny'],
  command: 'printf test', description: 'Review this command', timeout_s: 45 };
const started = { event: 'tool.started', tool: 'terminal', tool_call_id: 'call-A', preview: 'printf …' };
const request = { event: 'approval.request', ...control };
const question = { prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Test' }] }] };
const decision = (approvalId: string, approved: boolean) => ({ prompt: [{ role: 'tool' as const,
  content: [{ type: 'tool-approval-response' as const, approvalId, approved }] }] });

/** Serialize between segments, as the worker does when resuming a paused run. */
function turn(fetcher: typeof fetch, interactive = true, observe?: (handle: RunHandle) => void) {
  let saved: ResumeState | null = null;
  let segment = 0;
  return () => {
    const handle: RunHandle = { id: 'portal-test', legacy: false, segment: segment++, resumeState: saved,
      saveResumeState(state) { saved = stored(state); } };
    observe?.(handle);
    return model(fetcher, handle, interactive);
  };
}

describe('Hermes authority approvals', () => {
  it.each([true, false])('shows one actionable UI card and resumes only its command (approve=%s)', async approved => {
    // An intervening frame flushes the abbreviated preview before the full approval arrives.
    const f = fixture([() => events([frame(started, 0), frame({ event: 'progress' }, 1), frame(request, 2), frame(request, 3),
      frame({ event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-A', error: !approved }, 4),
      frame({ event: 'run.completed', output: 'Done' }, 5)])]);
    const bodies: unknown[] = [];
    const next = turn((async (url: string, init: RequestInit) => {
      if (!url.endsWith('/approval')) return f.fetcher(url, init);
      bodies.push(JSON.parse(String(init.body)));
      return json({ status: 'resolved', prompt_id: 'prompt-A', run_id: 'run_synthetic' });
    }) as typeof fetch);
    const result = streamText({ model: next(), prompt: 'Test' });
    const chunks: UIMessageChunk[] = [];
    await toUIMessageStream({ stream: result.stream }).pipeTo(new WritableStream({ write(chunk) { chunks.push(chunk); } }));
    const message = await reduce(chunks);
    const cards = message.parts.filter(p => p.type === 'dynamic-tool' && p.state === 'approval-requested');
    expect(cards).toEqual([expect.objectContaining({ toolName: 'hermes__terminal',
      input: { command: control.command, reason: control.description, expires_in_s: 45 } })]);
    expect(message.parts.filter(p => p.type === 'dynamic-tool')).toHaveLength(1);
    const card = cards[0];
    if (card.type !== 'dynamic-tool') throw new Error('Missing command');
    const html = renderToStaticMarkup(createElement(ToolPartView, { part: card, onApprove: vi.fn(), onDeny: vi.fn() }));
    expect(html).toContain(control.command);
    expect(html).toContain('Allow once');
    expect(html).toContain('Deny');
    expect(html).not.toContain('Always allow');
    const approvalId = chunks.find(c => c.type === 'tool-approval-request')!.approvalId;
    const answers = new Map([[approvalId, { approved }]]);
    const answered = applyApprovalDecisions(message.parts as never[], answers);
    expect(lastAssistantMessageIsCompleteWithApprovalResponses({ messages: [{ ...message, parts: answered.parts }] })).toBe(true);
    expect(bodies).toEqual([]);
    const resumed = await next().doGenerate(decision(approvalId, approved));
    expect(bodies).toEqual([{ request_id: 'prompt-A', execution_generation: 17, choice: approved ? 'once' : 'deny' }]);
    expect(resumed.content.filter(p => p.type === 'tool-result')).toHaveLength(approved ? 1 : 0);
    expect(resumed.content).toContainEqual({ type: 'text', text: 'Done' });
    expect(f.calls.filter(c => c.path.endsWith('/runs'))).toHaveLength(1);
  });

  it.each(['', '   ', undefined])('never presents an old preview for a command missing after an SSE gap (%s)', async command => {
    const f = fixture([() => events([frame(started, 0), frame({ event: 'progress' }, 2)])]);
    const next = turn((async (url: string, init: RequestInit) => url.endsWith('/run_synthetic') ? json({
      status: 'waiting_for_approval', pending_controls: [{ ...control, prompt_id: 'prompt-B', command }],
    }) : f.fetcher(url, init)) as typeof fetch);
    await expect(next().doGenerate(question)).rejects.toMatchObject({ code: 'invalid_approval' });
    expect(f.calls.some(c => c.path.endsWith('/approval'))).toBe(false);
  });

  it.each([[false, true], [true, true], [true, false]])('pairs concurrent approvals and out-of-order results (restart=%s, approve first=%s)', async (restart, approveFirst) => {
    const frames = [started, { ...started, tool_call_id: 'call-B', preview: 'other …' },
      { ...request, tool_call_id: 'call-A' },
      { ...request, prompt_id: 'prompt-B', command: 'printf second', tool_call_id: 'call-B' },
      { event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-B', preview: 'second' },
      { event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-A', preview: 'first' },
      { event: 'run.completed', output: 'Done' }].map(frame);
    const f = fixture([() => events(frames), () => events(frames.slice(3)), () => events(frames.slice(4))]);
    const posts: string[] = [];
    let worker: RunHandle;
    const next = turn((async (url: string, init: RequestInit) => {
      if (!url.endsWith('/approval')) return f.fetcher(url, init);
      const body = JSON.parse(String(init.body));
      posts.push(`${body.request_id}:${body.choice}`);
      return json({ status: 'resolved', prompt_id: body.request_id });
    }) as typeof fetch, true, handle => { worker = handle; });
    const log = eventLog();
    const user = userMessage('user', 'Test');
    let message: PortalUIMessage | undefined;
    for (let i = 0; i < 3; i++) {
      const messages = await convertToModelMessages(message ? [user, message] : [user], { ignoreIncompleteToolCalls: true });
      const result = streamText({ model: next(), messages });
      const chunks: UIMessageChunk[] = [];
      const stream = continueHermesStep(toUIMessageStream({ stream: result.stream }), worker!.resumeState?.hermes);
      await stream.pipeTo(new WritableStream({ write(chunk) { chunks.push(chunk); } }));
      const current: PortalUIMessage = await reduce(chunks, message);
      const closed = closeOpenParts(current, i < 2 ? 'waiting' : 'succeeded');
      log.chunks(i, chunks).chunks(i, closed.chunks).end(i);
      message = stored(closed.message);
      const calls = message.parts.filter(p => p.type === 'dynamic-tool');
      expect(calls).toHaveLength(2);
      expect(calls.some(p => p.state === 'output-error')).toBe(false);
      expect(readyForApprovalContinuation({ messages: [message] })).toBe(false);
      if (i === 2) {
        expect(calls).toMatchObject([approveFirst ? { state: 'output-available', output: { preview: 'first' } } : { state: 'output-denied' },
          { state: 'output-available', output: { preview: 'second' } }]);
        break;
      }
      const pending = calls[i];
      expect(pending).toMatchObject({ state: 'approval-requested', input: { command: i ? 'printf second' : control.command } });
      const approvalId = pending.approval!.id;
      const approved = i > 0 || approveFirst;
      message.parts = applyApprovalDecisions(message.parts as never[], new Map([[approvalId, { approved }]])).parts;
      expect(readyForApprovalContinuation({ messages: [message] })).toBe(true);
      log.chunks(i, [{ type: 'tool-approval-response', approvalId, approved }]);
      if (restart) closeAllParked();
    }
    expect(posts).toEqual([approveFirst ? 'prompt-A:once' : 'prompt-A:deny', 'prompt-B:once']);
    const replay = await reduce(applyFilter(replayFilter(2), log.events).chunks);
    expect(stored(replay.parts)).toEqual(stored(message!.parts));
  });

  it('recovers only pending approvals, one per pause, even with a stale snapshot and worker restarts', async () => {
    const second = { ...control, prompt_id: 'prompt-B', command: 'printf second' };
    const bodies: unknown[] = [];
    const f = fixture([() => events([frame({ event: 'replay.truncated' })])]);
    let reads = 0;
    const next = turn((async (url: string, init: RequestInit) => {
      if (url.endsWith('/approval')) {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return json({ status: 'resolved', prompt_id: body.request_id });
      }
      if (url.endsWith('/run_synthetic') && ++reads <= 2) return json({ run_id: 'run_synthetic',
        status: 'waiting_for_approval', execution_generation: 17,
        pending_controls: [{ kind: 'clarify', prompt_id: 'different' }, control, second] });
      return f.fetcher(url, init);
    }) as typeof fetch);
    const first = await next().doGenerate(question);
    const a = first.content.find(p => p.type === 'tool-approval-request');
    expect(a).toBeDefined();
    closeAllParked();
    const paused = await next().doGenerate(decision(a!.approvalId, true));
    const b = paused.content.find(p => p.type === 'tool-approval-request');
    expect(b?.toolCallId).not.toEqual(a?.toolCallId);
    expect(paused.content.find(p => p.type === 'tool-call')?.input).toContain(second.command);
    closeAllParked();
    const result = await next().doGenerate(decision(b!.approvalId, false));
    expect(result.content).toContainEqual({ type: 'text', text: 'Status result' });
    expect(result.content.filter(p => p.type === 'tool-result')).toMatchObject([{ toolCallId: a!.toolCallId, result: { status: 'approved' } }]);
    expect(bodies).toEqual([{ choice: 'once', request_id: 'prompt-A', execution_generation: 17 },
      { choice: 'deny', request_id: 'prompt-B', execution_generation: 17 }]);
    expect(f.calls.filter(c => c.path.endsWith('/events'))).toHaveLength(1);
  });

  it('denies once with the generation when nobody can answer', async () => {
    const f = fixture([() => events([frame(started), frame(request), frame(request), frame({ event: 'run.completed' })])]);
    const bodies: unknown[] = [];
    const next = turn((async (url: string, init: RequestInit) => {
      if (!url.endsWith('/approval')) return f.fetcher(url, init);
      bodies.push(JSON.parse(String(init.body)));
      return json({ status: 'resolved', prompt_id: 'prompt-A' });
    }) as typeof fetch, false);
    const result = await next().doGenerate(question);
    expect(result.content.some(p => p.type === 'tool-approval-request')).toBe(false);
    expect(bodies).toEqual([{ choice: 'deny', request_id: 'prompt-A', execution_generation: 17 }]);
  });

  it.each([true, false])('does not re-read an unsequenced stream after a worker restart (approved=%s)', async approved => {
    const f = fixture([() => events([frame(started), frame(request)])]);
    const bodies: unknown[] = [];
    const next = turn((async (url: string, init: RequestInit) => {
      if (!url.endsWith('/approval')) return f.fetcher(url, init);
      bodies.push(JSON.parse(String(init.body)));
      return json({ status: 'resolved', prompt_id: 'prompt-A' });
    }) as typeof fetch);
    const first = await next().doGenerate(question);
    const id = first.content.find(p => p.type === 'tool-approval-request')!.approvalId;
    closeAllParked();
    const done = await next().doGenerate(decision(id, approved));
    expect(done.content).toContainEqual({ type: 'text', text: 'Status result' });
    expect(f.calls.filter(c => c.path.endsWith('/events'))).toHaveLength(1);
    expect(bodies).toEqual([{ request_id: 'prompt-A', execution_generation: 17, choice: approved ? 'once' : 'deny' }]);
  });

  it('never starts a new run for an unreadable response to a saved pause', async () => {
    const f = fixture([() => events([frame(started), frame(request)])]);
    const next = turn(f.fetcher);
    await next().doGenerate(question);
    closeAllParked();
    await expect(next().doGenerate({ prompt: [...question.prompt, ...decision('hermes.invalid', true).prompt] }))
      .rejects.toThrow(/approval/i);
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  });

  it.each(['expired', 'stale', 'already resolved', 'lost reply', 'wrong receipt', 'wrong prompt'])(
    'fails visibly and does not retry a decision: %s', async fault => {
      const f = fixture([() => events([frame(started), frame(request)])]);
      let posts = 0;
      let worker: RunHandle;
      const next = turn((async (url: string, init: RequestInit) => {
        if (!url.endsWith('/approval')) return f.fetcher(url, init);
        ++posts;
        if (fault === 'lost reply') throw new TypeError('lost');
        if (fault === 'already resolved') return json({ status: 'already_resolved', prompt_id: 'prompt-A' });
        if (fault === 'wrong receipt') return json({ status: 'resolved', prompt_id: 'prompt-B' });
        return Response.json({ error: { code: fault === 'stale' ? 'stale_generation' : 'approval_not_pending' } }, { status: 409 });
      }) as typeof fetch, true, handle => { worker = handle; });
      const first = await next().doGenerate(question);
      const id = first.content.find(p => p.type === 'tool-approval-request')!.approvalId;
      closeAllParked();
      const resumed = next().doGenerate(decision(fault === 'wrong prompt' ? id.replace('prompt-A', 'prompt-B') : id, true));
      const error = await resumed.catch(e => e);
      expect(nativeErrorText(error)).toMatch(/approval.*(expired|stale|confirmed)/i);
      expect(posts).toBe(fault === 'wrong prompt' ? 0 : 1);
      const stale = fault !== 'lost reply' && fault !== 'wrong receipt';
      expect(shouldStopProviderRun('failed', worker!)).toBe(!stale);
      expect(shouldStopProviderRun('cancelled', worker!)).toBe(true);
      if (stale) {
        expect(f.calls.some(c => c.path.endsWith('/stop'))).toBe(false);
        expect(worker!).toMatchObject({ hermesApprovalStale: true });
      }
    });

  it.each([undefined, -1, 1.2, '17', Number.MAX_SAFE_INTEGER + 1])('never guesses a generation (%s)', async generation => {
    const f = fixture([() => events([frame({ ...request, execution_generation: generation })])]);
    await expect(turn(f.fetcher)().doGenerate(question)).rejects.toThrow(/approval/i);
    expect(f.calls.some(c => c.path.endsWith('/approval'))).toBe(false);
  });
});

describe('Hermes Runs stream recovery', () => {
  it.each([false, true])('resumes after a stream break/early EOF with cursor zero and deduplicates text/tools (broken=%s)', async broken => {
    const first = { event: 'message.delta', delta: 'One ' };
    const tool = { event: 'tool.started', tool: 'terminal', preview: 'Synthetic fixture' };
    const f = fixture([
      () => events([frame(first, 0)], broken),
      () => events([frame(first, 0), frame(tool, 1), frame(tool, 1), frame({ event: 'tool.completed', tool: 'terminal', preview: '{"output":"fixture"}' }, 2), frame({ event: 'message.delta', delta: 'two' }, 3), frame({ event: 'run.completed', output: 'One two', usage: {} }, 4)]),
    ]);
    const result = await run(f.fetcher);
    expect(result.text).toBe('One two');
    expect(result.parts.filter(p => p.type === 'tool-call')).toHaveLength(1);
    expect(result.parts.filter(p => p.type === 'tool-result')).toHaveLength(1);
    expect(f.calls.filter(c => c.path.endsWith('/events')).map(c => c.headers['Last-Event-ID'])).toEqual([undefined, '0']);
    expect(f.calls.filter(c => c.method === 'POST' && c.path.endsWith('/runs'))).toHaveLength(1);
  });
  it('falls back to status without reconnect when the failed stream had no sequence ids', async () => {
    const f = fixture([() => events([], true)]);
    expect((await run(f.fetcher)).text).toBe('Status result');
    expect(f.calls.filter(c => c.path.endsWith('/events'))).toHaveLength(1);
  });
  it.each(['missing', 'gap', 'truncated', 'invalid', 'unsafe integer'])('uses status when replay is unsafe (%s)', async fault => {
    const bad = fault === 'truncated' ? frame({ event: 'replay.truncated' }) : fault === 'invalid' ? 'id: opaque\ndata: {"event":"message.delta","delta":"duplicate"}\n\n' : frame({ event: 'message.delta', delta: 'duplicate' }, fault === 'gap' ? 9 : fault === 'unsafe integer' ? Number.MAX_SAFE_INTEGER + 1 : undefined);
    const f = fixture([() => events([frame({ event: 'reasoning.available', text: 'Synthetic' }, 0)], true), () => events([bad])]);
    const result = await run(f.fetcher);
    expect(result.text).toBe('Status result');
    expect(result.text).not.toContain('duplicate');
  });
  it('completes a partially streamed answer from the authoritative status', async () => {
    const f = fixture([() => events([frame({ event: 'message.delta', delta: 'The first' })], true)],
      { status: 'completed', output: 'The first and second steps.', usage: {} });
    expect((await run(f.fetcher)).text).toBe('The first and second steps.');
  });

  it.each(['signal', 'reader'])('closes idle SSE on %s cancellation even when remote stop fails', async how => {
    let reading!: () => void;
    const idle = new Promise<void>(resolve => { reading = resolve; });
    let openedSignal: AbortSignal | null | undefined;
    let stops = 0;
    const f = fixture([]);
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/events')) {
        openedSignal = init.signal;
        return new Response(new ReadableStream({
          pull(controller) {
            reading();
            return new Promise<void>(resolve => init.signal!.addEventListener('abort', () => {
              controller.close();
              resolve();
            }, { once: true }));
          },
        }));
      }
      if (url.endsWith('/stop')) { stops++; return Response.json({}, { status: 503 }); }
      return f.fetcher(url, init);
    }) as typeof fetch;
    const abort = new AbortController();
    const { stream } = await model(fetcher).doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }], abortSignal: abort.signal });
    await idle;
    if (how === 'reader') await stream.cancel();
    else {
      abort.abort();
      await stream.pipeTo(new WritableStream());
    }
    expect(openedSignal?.aborted).toBe(true);
    expect(stops).toBe(1);
  });

  it('bounds cursor reconnect attempts before status fallback', async () => {
    const f = fixture([() => events([frame({ event: 'reasoning.available', text: 'Synthetic' }, 0)], true)]);
    expect((await run(f.fetcher)).text).toBe('Status result');
    expect(f.calls.filter(c => c.path.endsWith('/events'))).toHaveLength(3);
  });
  it('keeps one approval after cursor replay and discards its duplicate on explicit continuation', async () => {
    const tool = { event: 'tool.started', tool: 'terminal', preview: 'Synthetic fixture' };
    const approval = { event: 'approval.request', request_id: 'approval-synthetic', command: 'Synthetic fixture', choices: ['once', 'deny'] };
    const f = fixture([() => events([frame(tool, 0)], true), () => events([frame(tool, 0), frame(approval, 1), frame(approval, 1), frame({ event: 'run.completed', output: 'Done', usage: {} }, 2)])]);
    const result = await run(f.fetcher);
    expect(result.parts.filter(p => p.type === 'tool-approval-request')).toHaveLength(1);
    expect(result.parts.filter(p => p.type === 'tool-call')).toHaveLength(1);
    expect(f.calls.some(c => c.path.endsWith('/approval'))).toBe(false);
    const request = result.parts.find(p => p.type === 'tool-approval-request')!;
    const resumed = streamText({ model: model(f.fetcher), messages: [
      { role: 'user', content: 'Synthetic fixture' }, ...result.messages,
      { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: request.approvalId, approved: false, providerExecuted: true }] },
    ] });
    const parts = []; for await (const part of resumed.fullStream) parts.push(part);
    expect(parts.filter(p => p.type === 'tool-approval-request')).toHaveLength(0);
    expect(f.calls.filter(c => c.path.endsWith('/approval'))).toHaveLength(1);
  });
  it('preserves one durable admission after acceptance loses its reply and gives distinct turns distinct keys', async () => {
    const keys: string[] = []; const admissions = new Map<string, { run_id: string }>(); let lost = true;
    const f = fixture([() => events([frame({ event: 'run.completed', output: 'Done', usage: {} }, 0)]), () => events([frame({ event: 'run.completed', output: 'Done', usage: {} }, 0)])]);
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST' && url.endsWith('/runs')) {
        const key = (init.headers as Record<string, string>)['Idempotency-Key']; keys.push(key);
        if (!admissions.has(key)) {
          // The synthetic server accepts durably before the transport loses its response.
          await f.fetcher(url, init);
          admissions.set(key, { run_id: `run_synthetic_${admissions.size + 1}` });
        }
        if (lost) { lost = false; throw new TypeError('Synthetic lost reply after admission'); }
        return json(admissions.get(key));
      }
      return f.fetcher(url, init);
    }) as typeof fetch;
    const options = { prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Synthetic fixture' }] }] };
    await expect(model(fetcher, 'portal-turn-one').doGenerate(options)).rejects.toThrow('reachable');
    expect(admissions.size).toBe(1);
    const originalRun = admissions.get('portal-portal-turn-one')!.run_id;
    expect((await model(fetcher, 'portal-turn-one').doGenerate(options)).content).toContainEqual({ type: 'text', text: 'Done' });
    expect(admissions.size).toBe(1);
    expect(f.calls.filter(c => c.path.endsWith('/events'))[0].path).toContain(originalRun);
    await model(fetcher, 'portal-turn-two').doGenerate(options);
    expect(admissions.size).toBe(2);
    expect(admissions.get('portal-portal-turn-two')!.run_id).not.toBe(originalRun);
    expect(f.calls.filter(c => c.method === 'POST' && c.path.endsWith('/runs'))).toHaveLength(2);
    expect(keys).toEqual(['portal-portal-turn-one', 'portal-portal-turn-one', 'portal-portal-turn-two']);
  });
  it('routes Stop to the same remote run during cursor reconnection', async () => {
    const abort = new AbortController(); let stream!: ReadableStreamDefaultController<Uint8Array>;
    const f = fixture([() => events([frame({ event: 'message.delta', delta: 'Partial' }, 0)], true),
      () => new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }))]);
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/stop')) {
        stream.enqueue(new TextEncoder().encode(frame({ event: 'run.cancelled' }, 1))); stream.close();
      }
      return f.fetcher(url, init);
    }) as typeof fetch;
    const result = run(fetcher, abort.signal);
    await vi.waitFor(() => expect(f.calls.filter(c => c.path.endsWith('/events'))).toHaveLength(2));
    abort.abort(); await expect(result).rejects.toHaveProperty('name', 'AbortError');
    expect(f.calls.filter(c => c.path.endsWith('/stop')).map(c => c.path)).toEqual(['/p/fixture/v1/runs/run_synthetic/stop']);
    expect(f.calls.filter(c => c.method === 'POST' && c.path.endsWith('/runs'))).toHaveLength(1);
  });

  it('keeps status fallback across an approval pause and worker restart without replaying an old approval', async () => {
    let saved: ResumeState | undefined; let answered = false; let streams = 0;
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/runs') && init.method === 'POST') return json({ run_id: 'run_synthetic' });
      if (url.endsWith('/events')) {
        ++streams;
        if (streams === 1) return events([frame({ event: 'tool.started', tool: 'terminal', preview: 'Synthetic' }, 0)], true);
        return events([frame({ event: 'replay.truncated' })]);
      }
      if (url.endsWith('/approval')) { answered = true; return json({ resolved: 1 }); }
      return json(answered ? { status: 'completed', output: 'Done', usage: {} } : {
        status: 'waiting_for_approval', approval: { request_id: 'approval-synthetic', command: 'Synthetic', choices: ['once', 'deny'] },
      });
    }) as typeof fetch;
    const ctx = {
      target: { baseUrl: 'https://hermes.example.com', profile: 'fixture', apiKey: 'synthetic-key', fetch: fetcher },
      sessionId: 'session-synthetic', sessionKey: 'scope-synthetic', interactive: true, approvalTimeoutSec: 1,
    };
    const handle = (resumeState: ResumeState | null) => ({ id: 'portal-turn', segment: resumeState ? 1 : 0, legacy: false, resumeState, saveResumeState(state: ResumeState) { saved = state; } });
    const first = streamText({ model: new HermesLanguageModel('fixture', { ...ctx, run: handle(null) }), prompt: 'Synthetic fixture' });
    const parts = [];
    for await (const part of first.fullStream) parts.push(part);
    const request = parts.find(p => p.type === 'tool-approval-request');
    expect(request).toBeDefined(); expect(saved?.hermes?.statusOnly).toBe(true);
    closeAllParked();
    const resumed = streamText({ model: new HermesLanguageModel('fixture', { ...ctx, run: handle(saved!) }), messages: [
      { role: 'user', content: 'Synthetic fixture' }, ...(await first.response).messages,
      { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: request!.approvalId, approved: false, providerExecuted: true }] },
    ] });
    const resumedParts = [];
    for await (const part of resumed.fullStream) resumedParts.push(part);
    expect(streams).toBe(2);
    expect(resumedParts.filter(p => p.type === 'tool-approval-request')).toHaveLength(0);
    expect(await resumed.text).toBe('Done');
  });

});
