import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
const f = vi.hoisted(() => ({ call: vi.fn(), epoch: 1, frame: undefined as unknown }));
vi.mock('@/lib/settings', () => ({ getSetting: async () => ({ enabled: true, privateGateways: [] }) }));
vi.mock('@/lib/remote-hermes/store', () => ({ remoteAccess: vi.fn() }));
vi.mock('@/lib/remote-hermes/transport', () => ({ dashboardAddress: async () => ({ address: '93.184.216.34', family: 4 }) }));
vi.mock('@/lib/remote-hermes/socket', async original => {
  const actual = await original<typeof import('@/lib/remote-hermes/socket')>();
  return { ...actual, DashboardSocket: class {
    state = 'connected';
    connectionEpoch = 1;
    call = f.call;
    constructor(_target: unknown, frame: unknown) { f.frame = frame; }
    async callWithEpoch(...args: unknown[]) {
      // Capture the epoch that dispatched the RPC, not the epoch when its reply arrives.
      const epoch = f.epoch;
      return { result: await f.call(...args), epoch };
    }
    close() {}
  } };
});
import { remoteHermesConnections, remoteHermesHubOwners, remoteHermesSessions, remoteHermesTurns, users } from '@/db/schema';
import { newId } from '@/lib/ids';
import { assertDisposableHermesDatabase } from '../fixtures/remote-hermes-disposable-database';
let db: typeof import('@/db').db, pool: typeof import('@/db').pool;
let nativeHub: typeof import('@/lib/remote-hermes/hub').nativeHub;
let nativeControl: typeof import('@/lib/remote-hermes/sessions').nativeControl, nativeSnapshot: typeof import('@/lib/remote-hermes/sessions').nativeSnapshot;
const enabled = process.env.REMOTE_HERMES_INTEGRATION === '1';
const id1 = '9fd64d53-084f-4898-96e0-59ea8fdc623f', id2 = 'af63e18c-0581-44c5-8654-8f226b2660a8';
const idle = { session_id: 'runtime', stored_session_id: 'stored', running: false, info: { title: 'Synthetic' }, messages: [] };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
let owner: string, connection: string, session: string;
const row = async () => (await db.select().from(remoteHermesSessions).where(eq(remoteHermesSessions.id, session)))[0];
describe.skipIf(!enabled)('native Hermes reservations with real PostgreSQL locks', () => {
  beforeAll(async () => {
    assertDisposableHermesDatabase(process.env.DATABASE_URL);
    ({ db, pool } = await import('@/db'));
    ({ nativeHub } = await import('@/lib/remote-hermes/hub'));
    ({ nativeControl, nativeSnapshot } = await import('@/lib/remote-hermes/sessions'));
  });
  beforeEach(async () => {
    vi.clearAllMocks(); f.epoch = 1; owner = newId(); connection = newId(); session = newId();
    await db.insert(users).values({ id: owner, upn: `fixture-${owner}`, name: 'Synthetic fixture', identityRealm: 'local', authSource: 'local' });
    await db.insert(remoteHermesConnections).values({ id: connection, userId: owner, name: 'Fixture', baseUrl: `https://${connection}.example.com`, authMode: 'sessionToken', secretEnc: 'synthetic' });
    await db.insert(remoteHermesSessions).values({ id: session, connectionId: connection, profile: 'default', storedId: 'stored', status: 'running' });
    f.call.mockImplementation(async (method: string) => method === 'session.resume' ? { ...idle, running: true } : { status: 'queued' });
  });
  afterEach(async () => { nativeHub(owner, connection).close(); await db.delete(users).where(eq(users.id, owner)); });
  afterAll(async () => { await pool?.end(); });
  it('retains the dispatch epoch for a delayed resume and uses the next epoch after reconnect', async () => {
    const snapshot = deferred<unknown>(); f.call.mockReturnValueOnce(snapshot.promise);
    const hub = nativeHub(owner, connection);
    f.epoch = 7;
    const refresh = hub.refresh(await row());
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledWith('session.resume', {
      session_id: 'stored', profile: 'default', cols: 80, close_on_disconnect: false,
    }));
    f.epoch = 8; snapshot.resolve(idle); await refresh;
    expect(hub.sessions.get(session)?.socketEpoch).toBe(7);
    await hub.refresh(await row());
    expect(hub.sessions.get(session)?.socketEpoch).toBe(8);
    expect((await row()).runtimeId).toBe('runtime');
  });
  it('applies a burst of socket frames in arrival order across pool connections', async () => {
    const hub = nativeHub(owner, connection);
    await hub.refresh(await row());
    const send = (type: string, payload: Record<string, unknown>) =>
      (f.frame as (frame: unknown, epoch: number) => void)({ jsonrpc: '2.0', method: 'event', params: { session_id: 'runtime', type, payload } }, 1);
    for (let round = 0; round < 10; round++) {
      for (let i = 0; i < 5; i++) {
        send('tool.start', { tool_id: `${round}-${i}`, name: 'terminal' });
        send('message.delta', { text: `${round}.${i} ` });
        send('tool.complete', { tool_id: `${round}-${i}`, result: 'ok' });
      }
    }
    const view = (): import('@/lib/remote-hermes/view').NativeSessionView => hub.sessions.get(session)!.view;
    await vi.waitFor(() => expect(view().tools.filter(t => t.done)).toHaveLength(50), { timeout: 10_000 });
    expect(view().partial).toBe(Array.from({ length: 50 }, (_, n) => `${Math.floor(n / 5)}.${n % 5} `).join(''));
    expect(view().tools.map(t => t.id)).toEqual(Array.from({ length: 50 }, (_, n) => `${Math.floor(n / 5)}-${n % 5}`));
  });
  it('initializes reservation columns and rejects inconsistent queue states', async () => {
    expect(await row()).toMatchObject({ revision: 0, admissionRequestId: null, queueRequestId: null, queueStatus: null });
    await expect(db.update(remoteHermesSessions).set({ queueStatus: 'queued' }).where(eq(remoteHermesSessions.id, session))).rejects.toThrow();
    await expect(db.update(remoteHermesSessions).set({ queueRequestId: id1 }).where(eq(remoteHermesSessions.id, session))).rejects.toThrow();
  });
  it('dispatches only one of two queue requests whose acknowledgements are withheld', async () => {
    const ack = deferred<unknown>(); f.call.mockImplementation((method: string) => method === 'session.resume' ? Promise.resolve({ ...idle, running: true }) : ack.promise);
    const attempt = (id: string, text: string) => nativeControl(owner, connection, session, 'queue', { requestId: id, text })
      .then(() => ({ id, error: null }), error => ({ id, error: error as { status: number } }));
    const first = attempt(id1, 'Queue A'), second = attempt(id2, 'Queue B');
    try {
      await vi.waitFor(() => expect(f.call.mock.calls.filter(c => c[0] === 'prompt.submit')).toHaveLength(1));
      // Either transaction can acquire the row lock first; the loser must finish before the winner's acknowledgement.
      let observed: Awaited<typeof first> | undefined;
      const outcome = Promise.race([first, second]).then(result => { observed = result; return result; });
      await vi.waitFor(() => expect(observed?.error?.status).toBe(409));
      const loser = await outcome;
      expect(loser.error?.status).toBe(409);
      const reserved = await row();
      expect(reserved).toMatchObject({ queueRequestId: loser.id === id1 ? id2 : id1, queueStatus: 'admitting' });
      const submitted = f.call.mock.calls.find(c => c[0] === 'prompt.submit');
      expect(submitted?.[1].text).toBe(reserved.queueRequestId === id1 ? 'Queue A' : 'Queue B');
      expect(await db.select().from(remoteHermesTurns).where(eq(remoteHermesTurns.sessionId, session))).toHaveLength(1);
    } finally {
      ack.resolve({ status: 'queued' });
      await Promise.all([first, second]);
    }
    const results = await Promise.all([first, second]);
    expect(results.filter(result => result.error === null)).toHaveLength(1);
    expect(results.filter(result => result.error?.status === 409)).toHaveLength(1);
    expect((await row()).queueStatus).toBe('queued');
  });
  it('preserves a newer process admission when an older idle snapshot completes', async () => {
    await db.update(remoteHermesSessions).set({ status: 'idle' }).where(eq(remoteHermesSessions.id, session));
    f.call.mockResolvedValue(idle); const hub = nativeHub(owner, connection); await hub.refresh(await row());
    const snapshot = deferred<unknown>(); f.call.mockReturnValueOnce(snapshot.promise);
    const refresh = hub.refresh(await row()); await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(2));
    await db.update(remoteHermesSessions).set({ status: 'admitting', admissionRequestId: id1, revision: sql`${remoteHermesSessions.revision} + 1` }).where(eq(remoteHermesSessions.id, session));
    snapshot.resolve(idle); expect((await refresh).uncertain).toBe(true);
    expect(await row()).toMatchObject({ status: 'admitting', admissionRequestId: id1 });
  });
  it('retains unknown queue outcomes after the hub cache is discarded', async () => {
    f.call.mockImplementation(async (method: string) => { if (method === 'session.resume') return { ...idle, running: true }; throw new Error('Synthetic lost acknowledgement'); });
    await expect(nativeControl(owner, connection, session, 'queue', { requestId: id1, text: 'Queue A' })).rejects.toThrow('lost acknowledgement');
    nativeHub(owner, connection).close(); f.call.mockResolvedValue(idle);
    expect(await nativeSnapshot(owner, connection, session)).toMatchObject({ uncertain: true, queuePending: true });
    await expect(nativeControl(owner, connection, session, 'queue', { requestId: id2, text: 'Queue B' })).rejects.toThrow('unfinished');
    expect(f.call.mock.calls.filter(c => c[0] === 'prompt.submit')).toHaveLength(1);
  });
  it('keeps an in-flight queue receipt across a portal process loss and never replays it in another process', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'portal-queue-worker-'));
    const dispatched = path.join(dir, 'prompt-dispatched');
    const worker = path.resolve('tests/integration/remote-hermes-reservations-worker.test.ts');
    const vitest = path.resolve('node_modules/vitest/vitest.mjs');
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Do not inherit the parent Vitest worker's identity into a fresh runner process.
    delete env.VITEST;
    delete env.VITEST_POOL_ID;
    delete env.VITEST_WORKER_ID;
    Object.assign(env, {
      REMOTE_HERMES_PORTAL_WORKER: 'dispatch',
      REMOTE_HERMES_PORTAL_WORKER_OWNER: owner,
      REMOTE_HERMES_PORTAL_WORKER_CONNECTION: connection,
      REMOTE_HERMES_PORTAL_WORKER_SESSION: session,
      REMOTE_HERMES_PORTAL_WORKER_REQUEST: id1,
      REMOTE_HERMES_PORTAL_WORKER_OTHER_REQUEST: id2,
      REMOTE_HERMES_PORTAL_WORKER_SIGNAL: dispatched,
    });
    let first: ReturnType<typeof spawn> | undefined;
    let output = '';
    const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-6000); };
    const waitForExit = (child: ReturnType<typeof spawn>, timeoutMs: number) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve({ code: child.exitCode, signal: child.signalCode }); return; }
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Portal fixture worker did not exit before its deadline.')); }, timeoutMs);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    try {
      first = spawn(process.execPath, [vitest, 'run', '--project', 'integration', worker, '--pool=threads', '--maxWorkers=1'], {
        cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      first.stdout?.on('data', capture); first.stderr?.on('data', capture);
      await vi.waitFor(() => {
        if (first?.exitCode !== null && first?.exitCode !== undefined) throw new Error(`Dispatch worker exited before its synthetic RPC was held. ${output}`);
        return expect(existsSync(dispatched)).toBe(true);
      }, { timeout: 20000 });
      expect(await row()).toMatchObject({ queueRequestId: id1, queueStatus: 'admitting' });
      const [originalOwner] = await db.select().from(remoteHermesHubOwners).where(eq(remoteHermesHubOwners.connectionId, connection));
      expect(originalOwner).toBeDefined();
      const firstExitPromise = waitForExit(first, 5000);
      first.kill('SIGKILL');
      const firstExit = await firstExitPromise;
      expect(firstExit.signal).toBe('SIGKILL');

      const second = spawn(process.execPath, [vitest, 'run', '--project', 'integration', worker, '--pool=threads', '--maxWorkers=1'], {
        cwd: process.cwd(), env: { ...env, REMOTE_HERMES_PORTAL_WORKER: 'verify' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      second.stdout?.on('data', capture); second.stderr?.on('data', capture);
      const secondExit = await waitForExit(second, 30000);
      expect(secondExit.code, output).toBe(0);
      const [retainedOwner] = await db.select().from(remoteHermesHubOwners).where(eq(remoteHermesHubOwners.connectionId, connection));
      expect(retainedOwner).toEqual(originalOwner);
      expect(await row()).toMatchObject({ queueRequestId: id1, queueStatus: 'admitting' });
      const receipts = await db.select().from(remoteHermesTurns).where(eq(remoteHermesTurns.sessionId, session));
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({ requestId: id1 });
    } finally {
      if (first && first.exitCode === null) first.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
  it('ignores a late queue acknowledgement after native recovery admits a different queue', async () => {
    const ackA = deferred<unknown>(), ackB = deferred<unknown>(), sentA = deferred<void>(), sentB = deferred<void>();
    f.call.mockImplementation((method: string) => {
      if (method === 'session.resume') return Promise.resolve({ ...idle, running: true });
      sentA.resolve(); return ackA.promise;
    });
    const a = nativeControl(owner, connection, session, 'queue', { requestId: id1, text: 'Queue A' });
    let b: Promise<unknown> | undefined;
    try {
      // Wait for actual dispatch, not an arbitrary one-second database latency.
      await Promise.race([sentA.promise, a]);
      expect(f.call.mock.calls.filter(call => call[0] === 'prompt.submit')).toHaveLength(1);
      const hub = nativeHub(owner, connection);
      f.call.mockImplementation(async () => ({ ...idle, running: true, queued: { user: 'Queue A' } })); await hub.refresh(await row());
      f.call.mockImplementation((method: string) => {
        if (method === 'session.resume') return Promise.resolve({ ...idle, running: true });
        sentB.resolve(); return ackB.promise;
      });
      await hub.refresh(await row());
      b = nativeControl(owner, connection, session, 'queue', { requestId: id2, text: 'Queue B' });
      await Promise.race([sentB.promise, b]);
      expect((await row()).queueRequestId).toBe(id2);
      ackA.resolve({ status: 'queued' }); await a;
      expect(await row()).toMatchObject({ queueRequestId: id2, queueStatus: 'admitting' });
      expect(hub.sessions.get(session)!.view.queued).not.toBe('Queue A');
      ackB.resolve({ status: 'queued' }); await b; expect(hub.sessions.get(session)!.view.queued).toBe('Queue B');
    } finally {
      ackA.resolve({ status: 'queued' }); ackB.resolve({ status: 'queued' });
      await Promise.allSettled([a, b]);
    }
  }, 15000);
});
