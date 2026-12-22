// Production sidebar row, share dialogs and inbox time with synthetic actions. No accounts or application server.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.env.COLLECTIVE_UI_SOURCE_ROOT ?? fileURLToPath(new URL('../../', import.meta.url));
const stubs = {
  'next/navigation': `export const usePathname=()=>'/';const router={refresh(){},push(){}};export const useRouter=()=>router;`,
  'next/link': `export default ({href,children,prefetch,...props})=><a href={href} {...props}>{children}</a>;`,
  '@/app/(chat)/actions': ['archiveConversation', 'createFolder', 'deleteConversationWithFeedback', 'deleteFolder', 'moveConversationToFolder', 'renameFolder', 'setConversationPinned', 'refreshBotStatuses', 'revokeShareLinks']
    .map(name => `export const ${name}=async()=>({});`).join('') +
    `export const createShareLink=async()=>({token:'synthetic'});export const renameConversation=(id,title)=>{window.renames.push(title);return window.renameResult?.()??Promise.resolve();};`,
  '@/app/(chat)/bots/actions': `const template={token:'synthetic',updatedAt:'2026-10-15T00:00:00Z'};export const createBotTemplate=async()=>template,getBotTemplate=async()=>template,revokeBotTemplate=async()=>{},updateBotTemplate=async()=>template,duplicateBot=async()=>({}),createGroupChat=async()=>({});`,
  '@/app/(chat)/bots/navigation-actions': 'export const updateBotNavigation=async()=>({});',
  '@/components/chat/start-side-chat': 'export const StartSideChat=()=>null;',
  './sign-out': 'export const signOutAction=async()=>{};',
};
const bundle = async (contents, options) => build({
  absWorkingDir: root, stdin: { contents, loader: 'tsx', resolveDir: root }, bundle: true, write: false, jsx: 'automatic', outfile: '/tmp/rename-share-time.js',
  define: { 'process.env': '{}', 'process.env.NODE_ENV': '"development"' }, alias: { '@': path.join(root, 'src') },
  plugins: [{ name: 'fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => stubs[args.path] ? { path: args.path, namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path], loader: 'tsx', resolveDir: root }));
  } }], ...options,
});
const js = result => result.outputFiles.find(file => file.path.endsWith('.js')).text;
const app = js(await bundle(`
import { createRoot } from 'react-dom/client'; import { Tooltip } from 'radix-ui'; import { Toaster } from 'sonner';
import { ShellProvider, useShell } from '@/components/chat/shell-context'; import { Sidebar } from '@/components/sidebar/sidebar';
import { ShareButton } from '@/components/chat/share-dialog'; import { ShareTemplateButton } from '@/components/bots/share-template';
window.renames=[];
function Bridge(){const shell=useShell();window.setTitle=title=>shell.upsertConversation({id:'chat',title});return null;}
const chat={id:'chat',title:'New chat',pinned:false,folderId:null,botId:null,appId:null,source:'chat',updatedAt:new Date().toISOString()};
createRoot(document.getElementById('root')).render(<Tooltip.Provider><ShellProvider bots={[]} conversations={[chat]} apps={[]} folders={[]} inboxUnread={0} user={{id:'fixture',name:'Demo User',email:null,isAdmin:false,canCreateBots:false}} branding={{appName:'CollectiveUI',welcomeText:'',logoEmoji:''}}><Bridge/><Sidebar/><ShareButton conversationId="chat"/><ShareTemplateButton botId="bot"/></ShellProvider><Toaster/></Tooltip.Provider>);
`));
const at = '2026-01-15T14:00:00.000Z';
const time = `import { LocalTime } from '@/components/local-time'; export const element = <LocalTime value="${at}"/>;`;
const server = js(await bundle(`${time} import { renderToString } from 'react-dom/server'; export const html = renderToString(element);`, { platform: 'node', format: 'cjs' }));
const { html } = await (async () => { const loaded = { exports: {} }; const { createRequire } = await import('node:module');
  new Function('module', 'exports', 'require', server)(loaded, loaded.exports, createRequire(path.join(root, 'package.json'))); return loaded.exports; })();
const client = js(await bundle(`${time} import { hydrateRoot } from 'react-dom/client'; window.recovered=[]; hydrateRoot(document.getElementById('root'), element, { onRecoverableError: error => window.recovered.push(String(error)) });`));

const web = createServer((req, res) => {
  const script = { '/app.js': app, '/time.js': client }[req.url];
  res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  res.end(script ?? `<!doctype html><body><div id="root">${req.url === '/time' ? html : ''}</div><script src="${req.url === '/time' ? '/time.js' : '/app.js'}"></script></body>`);
});
await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${web.address().port}`;
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
const failures = [];
async function check(name, run, url = '/') {
  const context = await browser.newContext({ timezoneId: 'America/New_York', locale: 'en-US' });
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => route.fulfill({ json: [] }));
  try {
    await page.goto(origin + url);
    await run(page); assert.deepEqual(errors, []);
    console.log('PASS', name);
  } catch (error) { failures.push(name); console.log('FAIL', name, '\n', error.message); }
  await context.close();
}
const field = page => page.getByRole('textbox', { name: 'Chat title' });
async function rename(page) {
  await page.getByRole('button', { name: 'Chat options' }).first().click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await expect(field(page)).toBeFocused();
}
const row = (page, name) => page.getByRole('link', { name, exact: true }).first();

await check('rename starts from the current title and an untouched field saves nothing', async page => {
  await page.evaluate(() => window.setTitle('Trip to Rome'));
  await expect(row(page, 'Trip to Rome')).toBeVisible();
  await rename(page);
  await expect(field(page)).toHaveValue('Trip to Rome');
  await field(page).blur();
  await expect(row(page, 'Trip to Rome')).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.renames), []);
});
await check('a title generated while the untouched field is open is kept', async page => {
  await rename(page);
  await page.evaluate(() => window.setTitle('Trip to Rome'));
  await field(page).press('Enter');
  await expect(row(page, 'Trip to Rome')).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.renames), []);
});
await check('a failed rename restores the previous title', async page => {
  await page.evaluate(() => { window.setTitle('Trip to Rome'); window.renameResult = () => new Promise((_, reject) => { window.failRename = () => reject(Error('offline')); }); });
  await rename(page);
  await field(page).fill('My title'); await field(page).press('Enter');
  await expect(row(page, 'My title')).toBeVisible();
  await page.evaluate(() => window.failRename());
  await expect(page.getByText('Rename failed')).toBeVisible();
  await expect(row(page, 'Trip to Rome')).toBeVisible();
  await expect(page.getByText('My title', { exact: true })).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.renames), ['My title']);
});
for (const [state, clipboard] of [['refused', { writeText: 'reject' }], ['missing', null], ['allowed', { writeText: 'resolve' }]]) {
  const ok = state === 'allowed';
  await check(`share dialogs report a ${state} clipboard honestly`, async page => {
    await page.evaluate(clipboard => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard ? { writeText: () => clipboard.writeText === 'reject' ? Promise.reject(Error('denied')) : Promise.resolve() } : undefined }), clipboard);
    await page.getByRole('button', { name: 'Share chat' }).click();
    await page.getByRole('button', { name: 'Create link' }).click();
    await expect(page.getByText(ok ? 'Link created and copied' : 'Link created, but not copied', { exact: ok })).toBeVisible();
    await expect(page.getByText(`${origin}/share/synthetic`)).toBeVisible();
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByText(ok ? 'Link copied' : 'Could not copy the link', { exact: ok })).toBeVisible();
    await page.reload();
    await page.evaluate(clipboard => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard ? { writeText: () => clipboard.writeText === 'reject' ? Promise.reject(Error('denied')) : Promise.resolve() } : undefined }), clipboard);
    await page.getByRole('button', { name: 'Share template' }).click();
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByText(ok ? 'Link copied' : 'Could not copy the link', { exact: ok })).toBeVisible();
  });
}
await check('a server-rendered time becomes the reader\'s local time without a hydration mismatch', async page => {
  assert.match(html, /2:00:00\sPM UTC/);
  await expect(page.locator('time')).toHaveText(/^1\/15\/2026, 9:00:00\sAM$/);
  assert.equal(await page.locator('time').getAttribute('datetime'), at);
  assert.deepEqual(await page.evaluate(() => window.recovered), []);
}, '/time');
await browser.close(); await new Promise(resolve => web.close(resolve));
if (failures.length) { console.error(`${failures.length} failed`); process.exitCode = 1; }
