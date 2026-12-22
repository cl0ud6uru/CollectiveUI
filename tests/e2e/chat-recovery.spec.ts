import { expect, test, type Page, type Route } from '@playwright/test';

const input = (page: Page) => page.getByLabel('Message', { exact: true });
const state = async (page: Page) => (await page.request.get('/fixture/state')).json();
const configure = async (page: Page, value: Record<string, unknown>) => { await page.request.post('/fixture/config', { data: value }); };
async function open(page: Page, mode = '') {
  await page.request.get('/fixture/reset' + mode);
  await page.goto('/' + mode);
  await expect(input(page)).toBeEnabled();
}
async function upload(page: Page, name = 'sample.txt') {
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('Synthetic attachment') });
  await expect(page.getByRole('button', { name: 'Remove ' + name, exact: true })).toBeVisible();
}
async function start(page: Page) {
  await input(page).fill('Start synthetic work');
  await input(page).press('Enter');
  await expect(page.getByText('Synthetic reply is still running.', { exact: true })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
});

test('failed Stop retains the live stream and retry verifies the saved run', async ({ page }) => {
  await open(page); await configure(page, { stop: 'fail' }); await start(page);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('may still be running');
  expect((await state(page)).streams).toBe(1);
  await input(page).fill('Keep my next draft');
  await expect(page.getByRole('button', { name: 'Stop and send', exact: true })).toBeDisabled();
  await configure(page, { stop: 'success' });
  await page.getByRole('button', { name: 'Retry stop', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await expect(input(page)).toHaveValue('Keep my next draft');
  await expect.poll(async () => (await state(page)).streams).toBe(0);
  expect((await state(page)).stopRequests).toHaveLength(2);
});

test('Stop pending state prevents duplicate cancellation and keeps the stream attached', async ({ page }) => {
  await open(page); await configure(page, { stop: 'delayed' }); await start(page);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stopping reply', exact: true })).toBeDisabled();
  await expect(page.getByRole('status')).toContainText('Waiting for the server');
  expect((await state(page)).streams).toBe(1);
  expect((await state(page)).stopRequests).toHaveLength(1);
  await page.request.get('/fixture/release');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await expect.poll(async () => (await state(page)).streams).toBe(0);
});

test('Stop-and-send keeps a failed follow-up draft and never submits it automatically', async ({ page }) => {
  await open(page); await configure(page, { stop: 'fail' }); await start(page);
  await input(page).fill('Replacement instructions'); await upload(page, 'follow-up.txt');
  await page.getByRole('button', { name: 'Stop and send', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Your draft has been kept');
  await expect(input(page)).toHaveValue('Replacement instructions');
  await expect(page.getByRole('button', { name: 'Remove follow-up.txt', exact: true })).toBeVisible();
  expect((await state(page)).requests).toHaveLength(1);
  await configure(page, { stop: 'success', send: 'accept' });
  await page.getByRole('button', { name: 'Retry stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  expect((await state(page)).requests).toHaveLength(1);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  expect((await state(page)).requests[1].message.parts).toEqual([
    { type: 'file', filename: 'follow-up.txt', mediaType: 'text/plain', url: '/api/files/follow-up.txt' },
    { type: 'text', text: 'Replacement instructions' },
  ]);
});

test('successful Stop-and-send waits for server verification before the replacement request', async ({ page }) => {
  await open(page); await configure(page, { stop: 'delayed' }); await start(page);
  await input(page).fill('Replace this work');
  await page.getByRole('button', { name: 'Stop and send', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Waiting for the server');
  expect((await state(page)).requests).toHaveLength(1);
  await configure(page, { send: 'accept' }); await page.request.get('/fixture/release');
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  expect((await state(page)).requests).toHaveLength(2);
});

test('zero cancellation counts cannot mark an active reply as stopped', async ({ page }) => {
  await open(page); await configure(page, { stop: 'noop' }); await start(page);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('may still be running');
  expect((await state(page)).streams).toBe(1);
  await page.request.get('/fixture/finish');
  await page.getByRole('button', { name: 'Retry stop', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
});

test('positive counts for another run do not confirm an unadmitted first submission', async ({ page }) => {
  await open(page, '?empty'); await configure(page, { stop: 'unrelated', send: 'unadmitted' });
  await input(page).fill('Still admitting'); await input(page).press('Enter');
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await page.clock.install();
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Waiting for the server');
  await page.clock.fastForward(20_001);
  await expect(page.getByRole('alert')).toContainText('may still be running');
  expect((await state(page)).streams).toBe(1);
});

test('queued approval continuation can stop before its stream opens', async ({ page }) => {
  await open(page, '?approval'); await configure(page, { send: 'queued' });
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByText('Stopped before it ran.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('Stop can recover when the first submission is rejected while cancellation is pending', async ({ page }) => {
  await open(page, '?empty'); await configure(page, { send: 'reject', stop: 'delayed' });
  await upload(page); await input(page).fill('Keep the rejected first draft');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect.poll(async () => (await state(page)).stopRequests.length).toBe(1);
  await page.request.get('/fixture/release?first');
  await expect(input(page)).toHaveValue('Keep the rejected first draft');
  await page.request.get('/fixture/release');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Remove sample.txt', exact: true })).toBeVisible();
});

test('Retry stop retains the rejected submission identity after the transcript becomes empty', async ({ page }) => {
  await open(page, '?empty'); await configure(page, { send: 'reject', stop: 'fail' });
  await input(page).fill('Recover this unsaved prompt'); await input(page).press('Enter');
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('may still be running');
  await page.request.get('/fixture/release');
  await expect(input(page)).toHaveValue('Recover this unsaved prompt');
  await page.getByRole('button', { name: 'Retry stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a failed status check keeps Stop unconfirmed until a later snapshot verifies completion', async ({ page }) => {
  await open(page); await configure(page, { snapshotError: true }); await start(page);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('may still be running');
  expect((await state(page)).streams).toBe(1);
  await configure(page, { snapshotError: false, stop: 'noop' });
  await page.getByRole('button', { name: 'Retry stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a delayed regeneration cannot use its old saved prompt as admission evidence', async ({ page }) => {
  await open(page); await configure(page, { send: 'unadmitted', stop: 'noop' });
  await page.getByRole('button', { name: 'Regenerate', exact: true }).click();
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('may still be running');
  expect((await state(page)).streams).toBe(1);
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toHaveCount(0);
});

test('a cancelled response with no saved assistant content still settles Stop', async ({ page }) => {
  await open(page); await configure(page, { send: 'start-only' });
  await input(page).fill('Stop before any text'); await input(page).press('Enter');
  await expect.poll(async () => (await state(page)).streams).toBe(1);
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(async () => (await state(page)).streams).toBe(0);
});

for (const empty of [false, true]) for (const text of ['', 'Read this attachment']) {
  test(`${empty ? 'first' : 'saved'} rejected ${text ? 'text and file' : 'file-only'} submission restores its complete retry`, async ({ page }) => {
    await open(page, empty ? '?empty' : ''); await configure(page, { send: 'reject' });
    await upload(page); if (text) await input(page).fill(text);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect.poll(async () => (await state(page)).requests.length).toBe(1);
    await expect(page.getByRole('button', { name: 'Remove sample.txt', exact: true })).toHaveCount(0);
    await page.request.get('/fixture/release');
    await expect(page.getByRole('button', { name: 'Remove sample.txt', exact: true })).toBeVisible();
    await expect(input(page)).toHaveValue(text);
    await configure(page, { send: 'accept' });
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
    const { requests } = await state(page);
    expect(requests[1].message.parts).toEqual(requests[0].message.parts);
  });
}

test('retrying rejected literal slash text sends a message with the same literal content', async ({ page }) => {
  await open(page, '?hermes'); await configure(page, { send: 'reject' });
  await input(page).fill('//reset');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await page.request.get('/fixture/release');
  await expect(input(page)).toHaveValue('//reset');
  await configure(page, { send: 'accept' });
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  const { requests } = await state(page);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.literalSlash).toBe(true);
    expect(request.message.parts).toEqual([{ type: 'text', text: '/reset' }]);
  }
});

test('first-message rejection preserves newer text and an upload already in flight', async ({ page }) => {
  await open(page, '?empty'); await configure(page, { send: 'reject' });
  await upload(page); await input(page).fill('Original draft');
  const originalComposer = await input(page).elementHandle();
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await expect(input(page)).toBeEnabled(); await input(page).fill('Newer draft');
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>(resolve => { releaseUpload = resolve; });
  await page.route('**/api/files', async route => {
    const response = await route.fetch(); await uploadGate; await route.fulfill({ response });
  });
  await upload(page, 'newer.txt');
  await page.request.get('/fixture/release');
  await expect(input(page)).toHaveValue('Original draft\n\nNewer draft');
  await expect(page.getByRole('button', { name: 'Remove sample.txt', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove newer.txt', exact: true })).toBeVisible();
  expect(await originalComposer!.evaluate(element => element === document.querySelector('textarea'))).toBe(true);
  releaseUpload();
  await configure(page, { send: 'accept' });
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  expect((await state(page)).requests[1].message.parts.map((p: { filename?: string; text?: string }) => p.filename ?? p.text)).toEqual([
    'sample.txt', 'newer.txt', 'Original draft\n\nNewer draft',
  ]);
});

test('an app result creates only an assistant confirmation, with no fabricated user message before or after reload', async ({ page, request }) => {
  await open(page, '?persistent=1');
  const detail = { conversationId: 'synthetic-group', instanceId: 'syntheticInstance1', actionId: 'syntheticAction1234' };
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('mcp-app-action', { detail })), detail);
  await expect(page.getByText('Confirmed, your note was posted.', { exact: true })).toBeVisible();
  const state = await (await request.get('/fixture/state')).json();
  expect(state.requests).toHaveLength(1);
  expect(state.requests[0]).toMatchObject({ appAction: { instanceId: detail.instanceId, actionId: detail.actionId }, parentId: 'source-answer' });
  expect(state.requests[0]).not.toHaveProperty('message');
  await expect(page.getByText('Research findings: focus on a small pilot before launch.', { exact: true })).toHaveCount(1);
  await expect(page.getByText('I submitted an interactive app action', { exact: false })).toHaveCount(0);
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('mcp-app-action', { detail })), detail);
  expect((await (await request.get('/fixture/state')).json()).requests).toHaveLength(1);
  await page.reload();
  await expect(page.getByText('Confirmed, your note was posted.', { exact: true })).toBeVisible();
  await expect(page.getByText('Internal app result', { exact: false })).toHaveCount(0);
  // Only the answer to the user prompt may be regenerated.
  await expect(page.getByRole('button', { name: 'Regenerate', exact: true })).toHaveCount(1);
});

test('retrying a lost app confirmation only repeats the same confirmation request', async ({ page }) => {
  await open(page);
  const detail = { conversationId: 'synthetic-group', instanceId: 'syntheticInstance1', actionId: 'syntheticAction1234' };
  const requests: unknown[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/chat', async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length > 1) return route.continue();
    await waiting;
    await route.abort('connectionreset');
  });
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('mcp-app-action', { detail })), detail);
  await expect.poll(() => requests.length).toBe(1);
  await input(page).fill('My next message');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
  release();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('Confirmed, your note was posted.', { exact: true })).toHaveCount(1);
  const body = { conversationId: detail.conversationId, parentId: 'source-answer',
    appAction: { instanceId: detail.instanceId, actionId: detail.actionId } };
  expect(requests).toEqual([body, body]);
  await expect(input(page)).toHaveValue('My next message');
});

for (const empty of [false, true]) {
  test(`retry after a disconnected ${empty ? 'first' : 'saved'} send preserves the request and next draft`, async ({ page }) => {
    await open(page, empty ? '?empty' : '');
    await configure(page, { send: 'accept' });
    if (empty) await page.route('**/api/chat/synthetic-group', route => route.fulfill({ status: 404, json: { error: 'Not found' } }));
    const posted: unknown[] = [];
    await page.route('**/api/chat', route => {
      posted.push(route.request().postDataJSON());
      return posted.length === 1 ? route.abort('internetdisconnected') : route.continue();
    });
    await upload(page, 'kept.txt');
    await input(page).fill('Original prompt');
    await input(page).press('Enter');
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await input(page).fill('Next draft');
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
    await retry.click();
    await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(posted[0]);
    await expect(input(page)).toHaveValue('Next draft');
    await expect(input(page)).toBeEnabled();
  });
}

test('retry after losing an accepted response loads its saved answer without another POST', async ({ page }) => {
  await open(page);
  await configure(page, { send: 'accept' });
  await page.route('**/api/chat', async route => {
    await route.fetch();
    await route.abort('connectionreset');
  });
  await input(page).fill('Already admitted');
  await input(page).press('Enter');
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await input(page).fill('Unsent follow-up');
  await retry.click();
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect((await state(page)).requests).toHaveLength(1);
  await expect(input(page)).toHaveValue('Unsent follow-up');
});

test('an expired native approval shows its saved denial after a rejected continuation', async ({ page }) => {
  await open(page, '?approval');
  let attempts = 0;
  const reason = 'This reply exhausted its deadline or model-step budget. Start a new request to continue.';
  await page.route('**/api/chat', async route => {
    const sent = route.request().postDataJSON().message;
    attempts++;
    await route.fulfill({ status: 409, json: { error: reason, approvalState: {
      messageId: sent.id,
      parts: [...sent.parts.map((part: Record<string, unknown>) => ({ ...part, state: 'output-denied',
        approval: { id: 'fixture-approval', approved: false, reason } })), { type: 'data-run-error', data: { message: reason } }],
    } } });
  });
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0);
  await expect(page.locator("p").filter({ hasText: reason }).first()).toBeVisible();
  await expect(input(page)).toBeEnabled();
  expect(attempts).toBe(1);
});

function failGroupSave(route: Route, promptId: string) {
  const events = [
    { type: 'start', messageId: 'unsaved' }, { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: 'Unsaved reply' }, { type: 'text-end', id: 'text' },
    { type: 'data-group-reply-unsaved', transient: true, data: { promptId } },
    { type: 'error', errorText: 'Could not save this group reply. Retrying may repeat tool actions.' },
  ];
  return route.fulfill({ contentType: 'text/event-stream',
    body: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n' });
}

test('a failed group regeneration can restore the saved answer without repeating the request', async ({ page }) => {
  await open(page, '?group');
  let posts = 0;
  await page.route('**/api/chat', route => {
    posts++;
    return failGroupSave(route, route.request().postDataJSON().parentId);
  });
  await page.getByRole('button', { name: 'Regenerate', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not save this group reply');
  await input(page).fill('Next draft');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Reload saved reply' }).click();
  await expect(page.getByText('Writer', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Unsaved reply', { exact: true })).toHaveCount(0);
  await expect(input(page)).toHaveValue('Next draft');
  expect(posts).toBe(1);
});

for (const failure of ['connection loss', 'failed reply save']) {
  test(`a saved group prompt can recover after ${failure}`, async ({ page }) => {
    await open(page, '?group');
    let prompt: { id: string; role: string; parts: unknown[] };
    const requests: { message: typeof prompt; recoverGroupReply?: boolean }[] = [];
    await page.route('**/api/chat/synthetic-group', route => route.fulfill({ json: {
      initialRows: [{ id: prompt.id, parentId: null, createdAt: 1, feedback: null, message: prompt }],
      initialLeafId: prompt.id, run: null, resume: false,
    } }));
    await configure(page, { send: 'accept' });
    await page.route('**/api/chat', async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (requests.length === 1) {
        prompt = body.message;
        if (failure === 'connection loss') return route.abort('connectionreset');
        return failGroupSave(route, prompt.id);
      }
      if (requests.length === 2) {
        await route.fulfill({ status: 409, json: { error: 'The group reply is still in progress. Retry to check again.' } });
        return;
      }
      await route.continue();
    });
    await input(page).fill('Recover my group reply');
    await input(page).press('Enter');
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    if (failure === 'failed reply save') {
      await expect(page.getByRole('alert')).toContainText('Could not save this group reply');
      await expect(page.getByText('Unsaved reply', { exact: true })).toBeVisible();
    }
    await input(page).fill('Next draft');
    await retry.click();
    await expect(page.getByRole('alert')).toContainText('still in progress');
    await retry.click();
    await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
    expect(requests.map(body => body.message.id)).toEqual([prompt!.id, prompt!.id, prompt!.id]);
    expect(requests.map(body => body.recoverGroupReply)).toEqual([undefined, true, true]);
    await expect(page.getByText('Recover my group reply', { exact: true })).toHaveCount(1);
    await expect(page.getByText('Unsaved reply', { exact: true })).toHaveCount(0);
    await expect(input(page)).toHaveValue('Next draft');
  });
}

test('search changes after a rejected first prompt update the saved conversation', async ({ page }) => {
  const patches: unknown[] = [];
  const lookups: string[] = [];
  await page.route('**/api/chat/native-search*', async route => {
    if (route.request().method() === 'PATCH') patches.push(route.request().postDataJSON());
    else lookups.push(new URL(route.request().url()).search);
    await route.fulfill({ json: { mode: 'auto', reason: null, maxCalls: 2 } });
  });
  await open(page, '?empty');
  await page.route('**/api/chat', async route => {
    const body = route.request().postDataJSON();
    await route.fulfill({ status: 429, json: { error: 'Concurrent run limit reached.',
      unsavedMessageId: body.message.id, savedConversationId: body.conversationId } });
  });
  await input(page).fill('First prompt');
  await input(page).press('Enter');
  await expect.poll(() => lookups).toContain('?conversationId=synthetic-group');
  await expect(input(page)).toHaveValue('First prompt');
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByLabel('OpenAI native search', { exact: true }).selectOption('off');
  await expect.poll(() => patches).toEqual([{ conversationId: 'synthetic-group', mode: 'off' }]);
});

for (const finished of [false, true]) {
  test(`reopening an unanswered group prompt ${finished ? 'loads its late answer' : 'waits for manual recovery'}`, async ({ page }) => {
    await open(page, '?group&unanswered' + (finished ? '&finished' : ''));
    await configure(page, { send: 'accept' });
    const recover = page.getByRole('button', { name: 'Recover group reply' });
    await expect(recover).toBeEnabled();
    expect((await state(page)).requests).toHaveLength(0);
    await expect(page.getByText(/Retrying may repeat tool actions/)).toBeVisible();
    await recover.click();
    await expect(recover).toHaveCount(0);
    if (finished) {
      expect((await state(page)).requests).toHaveLength(0);
      await expect(page.getByText('Writer', { exact: true }).first()).toBeVisible();
    } else {
      await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
      const { requests } = await state(page);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ recoverGroupReply: true, message: { id: 'source-question' } });
    }
  });
}

const editQuestion = async (page: Page, text: string) => {
  await page.getByText('What should the team prepare for launch?', { exact: true }).hover();
  await page.getByRole('button', { name: 'Edit message', exact: true }).first().click();
  await page.locator('textarea').first().fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
};

test('a rejected edit restores the original question and its replies and keeps the edited text', async ({ page }) => {
  await open(page); await configure(page, { send: 'reject' });
  await editQuestion(page, 'What should the team skip?');
  await expect.poll(async () => (await state(page)).requests.length).toBe(1);
  await expect(page.getByText('What should the team prepare for launch?', { exact: true })).toHaveCount(0);
  await page.request.get('/fixture/release');
  await expect(page.getByText('What should the team prepare for launch?', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Revised findings: measure the pilot before expanding.', { exact: true })).toHaveCount(1);
  await expect(input(page)).toHaveValue('What should the team skip?');
  await configure(page, { send: 'accept' });
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  expect((await state(page)).requests[1].parentId).toBe('source-answer');
});

test('an edit whose response was lost after saving is not duplicated by its originals', async ({ page }) => {
  await open(page); await configure(page, { send: 'accept' });
  await page.route('**/api/chat', async route => { await route.fetch(); await route.abort('connectionreset'); });
  await editQuestion(page, 'What should the team skip?');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toHaveCount(1);
  await expect(page.getByText('What should the team skip?', { exact: true })).toHaveCount(1);
  await expect(page.getByText('What should the team prepare for launch?', { exact: true })).toHaveCount(0);
  await expect(input(page)).toHaveValue('');
  expect((await state(page)).requests).toHaveLength(1);
});

for (const rejected of [false, true]) {
  test(`a ${rejected ? 'rejected' : 'sent'} starter leaves the typed draft alone`, async ({ page }) => {
    await open(page, '?empty&starters'); await configure(page, { send: rejected ? 'reject' : 'accept' });
    if (rejected) await upload(page);
    await input(page).fill('My unsent draft');
    const starter = page.getByRole('button', { name: 'Summarize the launch', exact: true });
    await starter.click();
    await expect.poll(async () => (await state(page)).requests.length).toBe(1);
    expect((await state(page)).requests[0].message.parts.at(-1)).toEqual({ type: 'text', text: 'Summarize the launch' });
    if (rejected) {
      await page.request.get('/fixture/release');
      await expect(starter).toBeEnabled();
      await expect(page.getByRole('button', { name: 'Remove sample.txt', exact: true })).toBeVisible();
    } else await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
    await expect(input(page)).toHaveValue('My unsent draft');
  });
}

test('pasting prefers clipboard text over its rendered picture but still attaches copied files', async ({ page }) => {
  await open(page);
  const paste = (text: string) => input(page).evaluate((el, text) => {
    const clipboardData = new DataTransfer();
    if (text) clipboardData.setData('text/plain', text);
    clipboardData.items.add(new File(['synthetic'], 'image.png', { type: 'image/png' }));
    return el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, text);
  const attached = page.getByRole('button', { name: 'Remove image.png', exact: true });
  expect(await paste('Region\tSales\nNorth\t12')).toBe(true); // Not prevented: the browser inserts the text.
  await expect(attached).toHaveCount(0);
  expect(await paste('')).toBe(false);
  await expect(attached).toHaveCount(1);
  expect(await paste('/Users/demo/image.png')).toBe(false); // File managers add the copied file's name or path.
  await expect(attached).toHaveCount(2);
});

test('dragged text drops into the message box without the file highlight', async ({ page }) => {
  await open(page);
  const source = page.getByText('What should the team prepare for launch?', { exact: true });
  await source.selectText();
  const from = (await source.boundingBox())!, to = (await input(page).boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + from.height / 2 + 5, { steps: 3 });
  await page.mouse.move(to.x + 30, to.y + to.height / 2, { steps: 5 });
  await expect(page.locator('.ring-2.ring-accent')).toHaveCount(0);
  await page.mouse.up();
  await expect(input(page)).toHaveValue('What should the team prepare for launch?');
});

test('the transcript follows late growth at the bottom but not after scrolling up', async ({ page }) => {
  await open(page, '?tall');
  const scroller = page.locator('div.overflow-y-auto').filter({ hasText: 'Launch paragraph 59' });
  const gap = () => scroller.evaluate(el => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
  const grow = (px: number) => scroller.evaluate((el, px) => { (el.firstElementChild!.lastElementChild as HTMLElement).style.paddingBottom = px + 'px'; }, px);
  const jump = page.getByRole('button', { name: 'Scroll to bottom', exact: true });
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect.poll(gap).toBe(0);
  await grow(54); await settle(); expect(await gap()).toBe(0);
  await grow(400); await settle(); expect(await gap()).toBe(0);
  await expect(jump).toHaveCount(0);

  // A small scroll up, still inside the near-bottom range, already stops following.
  await scroller.hover(); await page.mouse.wheel(0, -40);
  await expect.poll(gap).toBe(40);
  await grow(600); await settle(); expect(await gap()).toBe(240);
  await expect(jump).toBeVisible();
  await jump.click();
  await expect.poll(gap).toBe(0);
  await grow(700); await settle(); expect(await gap()).toBe(0);

  // Sending from just above the end follows the new reply.
  await scroller.hover(); await page.mouse.wheel(0, -40);
  await expect.poll(gap).toBe(40);
  await configure(page, { send: 'accept' });
  await input(page).fill('Continue'); await input(page).press('Enter');
  await expect(page.getByText('Synthetic reply accepted.', { exact: true })).toBeVisible();
  await expect.poll(gap).toBe(0);
});

test('expanding a section of a settled reply keeps it in place', async ({ page }) => {
  await open(page, '?tall');
  const scroller = page.locator('div.overflow-y-auto').filter({ hasText: 'Launch paragraph 59' });
  await expect.poll(() => scroller.evaluate(el => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight))).toBe(0);
  // A disclosure at the end of the reply, as used by tool results and search usage.
  await scroller.evaluate(el => {
    const details = document.createElement('details');
    details.innerHTML = '<summary>Synthetic details</summary><div style="height:600px"></div>';
    el.firstElementChild!.append(details);
  });
  const summary = page.getByText('Synthetic details', { exact: true });
  await expect(summary).toBeInViewport();
  const before = (await summary.boundingBox())!.y;
  await summary.click();
  await page.waitForTimeout(100);
  expect((await summary.boundingBox())!.y).toBe(before);
});
