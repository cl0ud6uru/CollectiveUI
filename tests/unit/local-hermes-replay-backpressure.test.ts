import { EventEmitter } from 'node:events';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamText } from 'ai';
import { LocalController, type LocalEvent } from '@/local-hermes/controller';
import { serveNative } from '@/local-hermes/server';
import { LOCAL_ORIGIN, socketFetch } from '@/lib/local-hermes/client';
import { runEvents } from '@/lib/llm/providers/hermes/client';
import { HermesLanguageModel } from '@/lib/llm/providers/hermes/model';
import { closeAllParked } from '@/lib/llm/providers/hermes/runs';

const RUN = 'run_synthetic';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.useRealTimers(); closeAllParked(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function controllerWith(events: LocalEvent[], ended: boolean, status: Record<string, unknown> = {}) {
  const state = { events: events.map((e, i): LocalEvent => ({ ...e, _seq: String(i + 1) })), ended, revoked: false };
  const approvals: unknown[] = [];
  const controller = {
    changes: new EventEmitter(), assertBinding() {},
    begin: () => RUN,
    getRun: () => ({ run_id: RUN, status: 'running', ...status }),
    approve: (_run: string, input: unknown) => { approvals.push(input); },
    cancel: async () => {},
    events: (_run: string, after: number) => {
      if (state.revoked) throw new Error('revoked');
      return { events: state.events.filter(e => Number(e._seq) > after), ended: state.ended };
    },
  };
  return { controller: controller as unknown as LocalController, changes: controller.changes, state, approvals };
}
async function serve(controller: LocalController) {
  const dir = await mkdtemp(path.join(tmpdir(), 'lh-replay-')), socketPath = path.join(dir, 'c.sock');
  const server = createServer((req, res) => {
    void serveNative(controller, 'binding', req.url!.replace('/p/binding', ''), req, res).catch(() => res.destroy());
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); });
  return { target: { baseUrl: LOCAL_ORIGIN, profile: 'binding', apiKey: '', fetch: socketFetch(socketPath), local: true }, socketPath };
}
const largeResults = (count: number, bytes: number): LocalEvent[] => Array.from({ length: count }, (_, i) => ({ event: 'tool.completed', tool: 'terminal', preview: `${i}:`.padEnd(bytes, 'x') }));

/** A response whose socket never drains by itself. */
function stuckResponse() {
  const writes: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, full: true,
    writeHead() {}, write(chunk: string) { writes.push(chunk); return !res.full; },
    end() { res.writableEnded = true; }, destroy() { if (!res.destroyed) { res.destroyed = true; res.emit('close'); } },
  });
  return { res, writes };
}
const open = (controller: LocalController, res: unknown, after = '0') =>
  serveNative(controller, 'binding', `/v1/runs/${RUN}/events`, { method: 'GET', headers: { 'last-event-id': after } } as unknown as IncomingMessage, res as ServerResponse);

describe('Local Hermes event replay backpressure', () => {
  it('delivers a backlog larger than the socket buffer, in order, on one connection', async () => {
    const { controller } = controllerWith([...largeResults(60, 20_000), { event: 'run.completed', output: 'Done' }], true);
    const { target } = await serve(controller);
    const seen: unknown[] = [];
    for await (const event of runEvents(target, RUN)) seen.push(event._seq);
    expect(seen).toEqual(Array.from({ length: 61 }, (_, i) => String(i + 1)));
  });

  it('continues after a subscriber that paused mid-replay reads again', async () => {
    const { controller, state, changes } = controllerWith(largeResults(60, 20_000), false);
    const { socketPath } = await serve(controller);
    const res = await new Promise<IncomingMessage>(resolve => request({ socketPath, path: `/p/binding/v1/runs/${RUN}/events` }, resolve).end());
    res.pause();
    await new Promise(r => setTimeout(r, 50));
    state.events.push({ event: 'run.completed', _seq: '61' }); state.ended = true; changes.emit(RUN);
    let body = '';
    for await (const chunk of res) body += chunk;
    expect(body.match(/^id: \d+$/gm)).toEqual(Array.from({ length: 61 }, (_, i) => `id: ${i + 1}`));
  });

  it('stops writing while the socket is full and drops only a subscriber that stays stalled', async () => {
    vi.useFakeTimers();
    const { controller, changes } = controllerWith(largeResults(5, 10), false);
    const { res, writes } = stuckResponse();
    await open(controller, res);
    expect(writes).toHaveLength(1);
    changes.emit(RUN);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(writes).toHaveLength(1); // no event or keepalive is buffered behind a full socket
    expect(res.destroyed).toBe(false);
    res.emit('drain');
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain('id: 2\n');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(res.destroyed).toBe(true);
    expect(changes.listenerCount(RUN)).toBe(0);
    expect(res.listenerCount('drain')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not deliver the rest of a stalled replay after access is revoked', async () => {
    vi.useFakeTimers();
    const { controller, state, changes } = controllerWith(largeResults(5, 10), false);
    const { res, writes } = stuckResponse();
    await open(controller, res);
    state.revoked = true; changes.emit(RUN);
    expect(res.destroyed).toBe(true);
    expect(writes).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Local Hermes approval recovery from status', () => {
  const approval = { event: 'approval.request', request_id: 'request1', tool_id: 'tool1', tool: 'terminal', command: 'synthetic command', description: 'Synthetic reason' };
  const model = (target: Awaited<ReturnType<typeof serve>>['target'], interactive = true) =>
    new HermesLanguageModel('native', { target, sessionId: 'session', sessionKey: null, interactive, approvalTimeoutSec: 300 });

  it('shows the pending approval with its command when the tool start was lost with the stream', async () => {
    const { controller } = controllerWith([], true, { status: 'waiting_for_approval', approval });
    const { target } = await serve(controller);
    const parts = [];
    for await (const part of streamText({ model: model(target), prompt: 'Synthetic' }).stream) parts.push(part);
    expect(parts.filter(p => p.type === 'tool-approval-request')).toHaveLength(1);
    expect(parts.find(p => p.type === 'tool-call')).toMatchObject({ toolName: 'hermes__terminal', input: { command: 'synthetic command', reason: 'Synthetic reason' } });
  });

  it('polls, instead of spinning, while an approval has no details to show', async () => {
    const { controller } = controllerWith([], true);
    let reads = 0;
    (controller as unknown as { getRun: () => unknown }).getRun = () => ({ run_id: RUN, status: ++reads < 2 ? 'waiting_for_approval' : 'completed', output: 'Done' });
    const { target } = await serve(controller);
    const started = Date.now();
    expect(await streamText({ model: model(target), prompt: 'Synthetic' }).text).toBe('Done');
    expect(reads).toBe(2);
    expect(Date.now() - started).toBeGreaterThan(900);
  });
});
