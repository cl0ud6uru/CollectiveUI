import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type OnFrame = (frame: Record<string, unknown>, epoch: number) => void;
const f = vi.hoisted(() => ({
  row: {} as Record<string, unknown>, delays: [] as number[], transactions: 0, failNext: 0, epoch: 1,
  onFrame: undefined as unknown, resume: undefined as unknown,
}));
/** Every query resolves later or sooner than the one before it, like lock grants on separate pool connections. */
vi.mock('@/db', () => {
  const query = () => {
    const q: Record<string, unknown> = {};
    for (const name of ['from', 'where', 'for', 'set', 'limit', 'values']) q[name] = () => q;
    q.returning = async () => [f.row];
    q.then = (resolve: (rows: unknown[]) => unknown, reject: (e: unknown) => unknown) => Promise.resolve([f.row]).then(resolve, reject);
    return q;
  };
  const db = {
    select: query, update: query, insert: query,
    transaction: async (run: (tx: unknown) => unknown) => {
      f.transactions++;
      await new Promise(r => setTimeout(r, f.delays.shift() ?? 0));
      if (f.failNext && f.failNext-- === 1) throw new Error('Synthetic database failure');
      return run(db);
    },
  };
  return { db };
});
vi.mock('@/db/remote-hermes-recovery-schema', () => ({ remoteRecoveryFenceActive: async () => false }));
vi.mock('@/lib/settings', () => ({ getSetting: async () => ({ enabled: true, privateGateways: [] }) }));
vi.mock('@/lib/remote-hermes/store', () => ({ remoteAccess: vi.fn() }));
vi.mock('@/lib/remote-hermes/transport', () => ({ dashboardAddress: async () => ({ address: '93.184.216.34', family: 4 }), privateHttpTransportTrusted: () => true }));
vi.mock('@/lib/remote-hermes/socket', async original => ({
  ...await original<typeof import('@/lib/remote-hermes/socket')>(),
  DashboardSocket: class {
    state = 'connected';
    constructor(_target: unknown, onFrame: unknown) { f.onFrame = onFrame; }
    get connectionEpoch() { return f.epoch; }
    async callWithEpoch() { return { result: await (f.resume as () => unknown)(), epoch: f.epoch }; }
    async call() { return {}; }
    async answer() {}
    close() {}
  },
}));
import { NativeHub } from '@/lib/remote-hermes/hub';

const snapshot = { session_id: 'runtime', stored_session_id: 'stored', running: true, info: { title: 'Synthetic' }, messages: [] };
const INSTANCE = '00000000-0000-4000-8000-000000000001';
let hub: NativeHub;
const queues = () => (hub as unknown as { frames: Map<string, unknown> }).frames;
const send = (type: string, payload: Record<string, unknown> = {}, session = 'runtime', epoch = 1) =>
  (f.onFrame as OnFrame)({ jsonrpc: '2.0', method: 'event', params: { session_id: session, type, payload } }, epoch);
const view = () => hub.sessions.get('session')!.view;
const settled = () => new Promise(r => setTimeout(r, 200));

beforeEach(async () => {
  f.row = { id: 'session', connectionId: 'connection', profile: 'default', storedId: 'stored', runtimeId: 'runtime', status: 'running', revision: 0,
    ownershipGeneration: 0, queueRequestId: null, queueStatus: null, admissionRequestId: null,
    ownerInstanceId: INSTANCE, generation: 1, socketEpoch: 1, leaseExpiresAt: new Date(Date.now() + 60_000), baseUrl: 'https://hermes.example.com' };
  f.delays = []; f.failNext = 0; f.epoch = 1; f.resume = () => snapshot;
  hub = new NativeHub('owner', 'connection', INSTANCE);
  await hub.refresh(f.row as never);
  f.transactions = 0;
});
afterEach(() => { hub.close(); });

describe('native Hermes frame order', () => {
  it('applies text and tool frames in arrival order when later transactions would finish first', async () => {
    f.delays = [30, 25, 20, 15, 10, 5];
    view().partial = 'stale';
    send('message.start');
    send('message.delta', { text: '0 ' }); send('message.delta', { text: '1 ' });
    send('tool.start', { tool_id: 'tool', name: 'terminal' }); send('tool.complete', { tool_id: 'tool', result: 'ok' });
    send('message.delta', { text: '2 ' }); send('message.delta', { text: '3' });
    await settled();
    expect(view().partial).toBe('0 1 2 3');
    expect(view().tools).toMatchObject([{ id: 'tool', done: true }]);
    expect(f.transactions).toBe(5); // adjacent text shares a transaction
    expect(queues().size).toBe(0);
  });

  it('removes a prompt that is cancelled right after it was requested', async () => {
    f.delays = [20, 0];
    (f.onFrame as OnFrame)({ jsonrpc: '2.0', id: 7, method: 'clarify', params: { session_id: 'runtime', question: 'Synthetic?' } }, 1);
    send('request.cancel', { id: 7 });
    await settled();
    expect(view().prompts).toEqual([]);
  });

  it('continues with the next frame after one fails, and keeps sessions independent', async () => {
    f.delays = [20]; f.failNext = 1;
    send('tool.start', { tool_id: 'lost', name: 'terminal' });
    send('message.delta', { text: 'kept' }, 'unknown-runtime');
    send('message.delta', { text: 'kept' });
    await settled();
    expect(view().tools).toEqual([]);
    expect(view().partial).toBe('kept');
  });

  it('does not merge or apply text from an earlier connection', async () => {
    send('tool.start', { tool_id: 'tool', name: 'terminal' });
    send('message.delta', { text: 'old' }, 'runtime', 0);
    send('message.delta', { text: 'new' });
    await settled();
    expect(view().partial).toBe('new');
  });

  it('applies frames received before a snapshot to the view it replaces, never on top of it', async () => {
    f.delays = [40];
    f.resume = () => {
      send('message.delta', { text: 'word' });
      return { ...snapshot, inflight: { assistant: 'word' } };
    };
    await hub.refresh(f.row as never);
    await settled();
    expect(view().partial).toBe('word');
  });

  it('keeps applying frames while the snapshot after a finished turn is still pending', async () => {
    let release!: (v: unknown) => void;
    f.resume = () => new Promise(r => { release = r; });
    send('message.complete'); send('message.start'); send('message.delta', { text: 'next turn' });
    await vi.waitFor(() => expect(view().partial).toBe('next turn'));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release(snapshot); await settled();
    expect(view().partial).toBe('next turn');
  });

  it('drops queued frames when the hub closes', async () => {
    f.delays = [30];
    send('tool.start', { tool_id: 'tool', name: 'terminal' });
    for (let i = 0; i < 5; i++) { send('tool.complete', { tool_id: 'tool' }); send('message.delta', { text: 'x' }); }
    await new Promise(r => setTimeout(r, 5));
    expect(f.transactions).toBe(1);
    hub.close();
    send('message.delta', { text: 'late' });
    expect(queues().size).toBe(0);
    await new Promise(r => setTimeout(r, 60));
    expect(f.transactions).toBe(1);
    expect(queues().size).toBe(0);
  });
});
