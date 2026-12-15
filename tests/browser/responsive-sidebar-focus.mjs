import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Render the production shell and sidebar with synthetic data, without accounts or model calls.
const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(root, 'package.json'));
const { build } = require('esbuild');
const { chromium, expect } = require('@playwright/test');
const postcss = require('postcss'), tailwind = require('@tailwindcss/postcss');
const dir = await mkdtemp(path.join(tmpdir(), 'responsive-sidebar-focus-'));
const entry = path.join(dir, 'entry.tsx');
await import('node:fs/promises').then(({ writeFile }) => writeFile(entry, `
import React from 'react';
import { createRoot } from '${root}/node_modules/react-dom/client';
import { Tooltip } from 'radix-ui';
import { Toaster } from 'sonner';
import { ShellProvider, useShell } from '${root}/src/components/chat/shell-context';
import { ChatShell } from '${root}/src/components/chat/chat-shell';
function Controls() { const shell=useShell(); return <><button id="open" onClick={()=>shell.setMobileOpen(true)}>Open sidebar</button><button id="start-side-chat">Start side chat</button><button onClick={()=>shell.setSidebarOpen(false)}>Collapse desktop sidebar</button><button onClick={()=>shell.setSidebarOpen(true)}>Expand desktop sidebar</button></>; }
const bots=[{kind:'bot',id:'bot-a',name:'Alpha',icon:null,description:'Fixture bot',label:null,pinned:true},{kind:'bot',id:'bot-b',name:'Beta',icon:null,description:'Fixture bot',label:null,pinned:true}];
const conversations=[{id:'chat-fixture',title:'Fixture chat',pinned:false,folderId:null,botId:null,appId:null,source:'chat',updatedAt:'2026-10-15T00:00:00.000Z'}];
const folders=[{id:'folder-fixture',name:'Example project'}];
const initial={bots,conversations,apps:[],folders,inboxUnread:0,user:{id:'fixture',name:'Demo User',email:'demo@example.invalid',isAdmin:false,canCreateBots:true},branding:{appName:'CollectiveUI',welcomeText:'',logoEmoji:''}};
createRoot(document.getElementById('root')).render(<Tooltip.Provider><ShellProvider {...initial}><ChatShell><Controls/></ChatShell></ShellProvider><Toaster/></Tooltip.Provider>);
`));
const noAction = 'async()=>{}';
const actions = Object.fromEntries(['archiveConversation','createFolder','deleteConversationWithFeedback','deleteFolder','moveConversationToFolder','renameConversation','renameFolder','setConversationPinned','refreshBotStatuses'].map(name=>[name,noAction]));
actions.deleteConversationWithFeedback = 'async()=>({ok:false,error:"Team execution history must be retained. Archive these conversations instead, or delete other conversations individually."})';
const stubs = {
  'next/navigation': `export const usePathname=()=>'/';export const useRouter=()=>({refresh:()=>{},push:()=>{}});`,
  'next/link': `import React from 'react';export default function Link({href,onClick,children,...props}){return <a href={href} {...props} onClick={e=>{e.preventDefault();onClick?.(e);}}>{children}</a>;}`,
  '@/app/(chat)/actions': Object.entries(actions).map(([name,value])=>`export const ${name}=${value};`).join(''),
  '@/app/(chat)/bots/navigation-actions': 'export const updateBotNavigation=async()=>({});',
  '@/app/(chat)/bots/actions': 'export const duplicateBot=async()=>({id:"copy"});export const createGroupChat=async()=>({id:"group-fixture"});',
  '@/components/chat/start-side-chat': 'export const StartSideChat=()=>null;',
  './sign-out': 'export const signOutAction=async()=>{};',
};
const bundle = await build({ entryPoints:[entry], outfile:path.join(dir,'bundle.js'), write:false, bundle:true, platform:'browser', format:'iife', jsx:'automatic', nodePaths:[path.join(root,'node_modules')], alias:{'@':path.join(root,'src')}, plugins:[{name:'synthetic-boundaries',setup(build){build.onResolve({filter:/.*/},args=>stubs[args.path]?{path:args.path,namespace:'fixture'}:undefined);build.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'tsx',resolveDir:root}));}}] });
const css = await postcss([tailwind({base:root})]).process(await readFile(path.join(root,'src/app/globals.css'),'utf8'),{from:path.join(root,'src/app/globals.css')});
const server = createServer((req,res) => {
  if (req.url === '/bundle.js') { res.setHeader('Content-Type','application/javascript'); res.end(bundle.outputFiles.find(file=>file.path.endsWith('.js')).contents); return; }
  if (req.url === '/style.css') { res.setHeader('Content-Type','text/css'); res.end(css.css); return; }
  res.setHeader('Content-Type','text/html'); res.end('<html class="dark"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser = await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{})});
try {
  const page = await browser.newPage({viewport:{width:590,height:900}});
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const opener = page.getByRole('button',{name:'Open sidebar'});
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog',{name:'Main navigation drawer'});
  await expect(dialog).toBeVisible();
  await expect(page.locator('main')).toHaveJSProperty('inert',true);
  const close = dialog.getByRole('button',{name:'Close sidebar'});
  await expect(close).toBeFocused();
  await page.keyboard.press('Control+k');
  const searchDialog = page.getByRole('dialog',{name:'Search chats'});
  await expect(searchDialog).toBeVisible();
  const search = searchDialog.getByRole('textbox',{name:'Search chats and bots'});
  await expect(search).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(searchDialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(searchDialog).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(page.locator('main')).toHaveJSProperty('inert',true);
  await expect(close).toBeFocused();
  // A failed history request must leave local bot matches usable and the query retryable.
  let attempts = 0;
  await page.route('**/api/search?*', route => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (query !== 'alpha') return route.fulfill({json:{results:[]}});
    if (++attempts === 1) return route.fulfill({status:503,json:{}});
    return route.fulfill({json:{results:[{conversationId:'chat-fixture',title:'Alpha notes',snippet:'<mark>Alpha</mark> launch',updatedAt:'2026-10-15T00:00:00Z'}]}});
  });
  await dialog.getByRole('button',{name:'Search chats'}).click();
  await search.fill('unmatched');
  await expect(searchDialog.getByText('No matching chats or bots')).toBeVisible();
  await search.fill(' alpha ');
  await expect(searchDialog.getByRole('alert')).toHaveText('Couldn’t search chats');
  const botMatch = searchDialog.getByRole('link',{name:'Alpha',exact:true});
  await expect(botMatch).toBeVisible();
  await searchDialog.getByRole('button',{name:'Try again'}).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue(' alpha ');
  await expect(searchDialog.locator('mark')).toHaveText('Alpha');
  await search.press('ArrowDown');
  await expect(botMatch).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(searchDialog.getByRole('link',{name:/Alpha notes/})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(searchDialog).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();
  await page.keyboard.press('Control+Shift+o');
  await expect(searchDialog).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('main')).toHaveJSProperty('inert',false);
  await opener.click();
  const botToggle = dialog.getByRole('button',{name:'Bots',exact:true});
  await botToggle.click();
  await expect(dialog.locator('[data-navigation-bot] a').first()).toBeHidden();
  await botToggle.click();
  await expect(dialog.locator('[data-navigation-bot] a').first()).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Chat options'}).first()).toHaveCSS('opacity','1');
  await expect(dialog.getByRole('button',{name:'Project options'})).toHaveCSS('opacity','1');
  await dialog.getByRole('button',{name:'New group chat'}).click();
  const groupDialog = page.getByRole('dialog',{name:'New group chat'});
  await expect(groupDialog).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(groupDialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(groupDialog).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(page.locator('main')).toHaveJSProperty('inert',true);
  const chatOptions = dialog.getByRole('button',{name:'Chat options'}).first();
  await chatOptions.click();
  const menu = page.getByRole('menu').first();
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem',{name:'Move to project'}).focus();
  await page.keyboard.press('ArrowRight');
  const submenu = page.getByRole('menu').last();
  await expect(submenu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(submenu.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Shift+Tab');
  await expect(submenu.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(page.locator('main')).toHaveJSProperty('inert',true);
  for (let i=0; i<24; i++) {
    await page.keyboard.press('Tab');
    await expect(dialog.locator(':focus')).toHaveCount(1);
    expect(await page.evaluate(()=>document.activeElement?.id)).not.toBe('start-side-chat');
  }
  for (let i=0; i<24; i++) {
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.locator(':focus')).toHaveCount(1);
    expect(await page.evaluate(()=>document.activeElement?.id)).not.toBe('start-side-chat');
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Close sidebar'}).click();
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(dialog).toBeVisible();
  await page.setViewportSize({width:1280,height:900});
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
  await page.getByRole('button',{name:'Project options'}).focus();
  await expect(page.getByRole('button',{name:'Project options'})).toHaveCSS('opacity','1');
  await page.keyboard.press('Control+k');
  await expect(search).toHaveValue('');
  await search.fill('unmatched');
  await searchDialog.getByRole('button',{name:'Clear search'}).click();
  await expect(search).toBeFocused();
  await expect(searchDialog.getByText('Fixture chat')).toBeVisible();
  await searchDialog.getByRole('button',{name:'Close search'}).click();
  await expect(page.getByRole('button',{name:'Project options'})).toBeFocused();
  await expect(page.locator('main')).toHaveJSProperty('inert',false);
  await expect(page.locator('#start-side-chat')).toBeVisible();
  await page.locator('#start-side-chat').focus();
  await expect(page.locator('#start-side-chat')).toBeFocused();
  await page.setViewportSize({width:590,height:900});
  await expect(page.locator('main')).toHaveJSProperty('inert',false);
  await opener.click();
  await expect(dialog).toBeVisible();
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  // A collapsed desktop sidebar remains mounted for animation, but must leave the accessibility tree and tab order.
  await page.setViewportSize({width:1280,height:900});
  const desktopSidebar = page.locator('#root > div > div').first();
  await page.getByRole('button',{name:'Collapse desktop sidebar',exact:true}).click();
  await expect(desktopSidebar).toHaveJSProperty('inert',true);
  await expect(desktopSidebar).toHaveAttribute('aria-hidden','true');
  await expect(desktopSidebar.getByRole('link')).toHaveCount(0);
  expect(await page.locator('body').ariaSnapshot()).not.toContain('navigation "Main navigation"');
  await desktopSidebar.locator('a').first().evaluate(element=>element.focus());
  expect(await desktopSidebar.evaluate(element=>element.contains(document.activeElement))).toBe(false);
  for (let i=0;i<16;i++) {
    await page.keyboard.press('Tab');
    expect(await desktopSidebar.evaluate(element=>element.contains(document.activeElement))).toBe(false);
  }
  await page.getByRole('button',{name:'Expand desktop sidebar',exact:true}).click();
  await expect(desktopSidebar).toHaveJSProperty('inert',false);
  await expect(desktopSidebar).toHaveAttribute('aria-hidden','false');
  expect(await page.locator('body').ariaSnapshot()).toContain('navigation "Main navigation"');
  // Expected Server Action failures return safe feedback without optimistically hiding retained history.
  await desktopSidebar.getByRole('button',{name:'Chat options'}).first().click();
  page.once('dialog', dialog=>dialog.accept());
  await page.getByRole('menuitem',{name:'Delete',exact:true}).click();
  await expect(page.getByText('Team execution history must be retained. Archive these conversations instead, or delete other conversations individually.',{exact:true})).toBeVisible();
  await expect(desktopSidebar.getByRole('link',{name:'Fixture chat'})).toBeVisible();
  console.log('Responsive sidebar containment, nested portals, resize recovery, and collapsed desktop accessibility/tab exclusion passed.');
} finally {
  await browser.close();
  await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
