'use strict';

// Run with the accessory Electron binary from folder-shortcuts.integration.test.js.
// Only Eagle's API and OS dialogs are fixtures. Desktop IPC uses the real
// preload and handlers, and the LAN window uses the served browser shim.
const { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, protocol } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const { createWebServer } = require('../lib/web-server');
const { writeClipboardFilePaths } = require('../lib/clipboard-files');
const { loadMain } = require('./main-data-harness.cjs');
const { tempUserData } = require('./temp-userdata.cjs');

const source = path.resolve(__dirname, '..');
const profile = fs.realpathSync(tempUserData('eaglemv-shortcuts-e2e-'));
app.setPath('userData', profile);
app.setPath('cache', path.join(profile, 'cache'));
app.commandLine.appendSwitch('no-proxy-server');
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([
  { scheme: 'eaglemv', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
]);

const libraryPath = path.join(profile, 'Shortcuts.library');
const otherPath = path.join(profile, 'Other.library');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const clipboardPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGOwyTyRN+0eAAnwA1DWNGhfAAAAAElFTkSuQmCC', 'base64');
const folder = (id, name, children = []) => ({ id, name, children });
const originalFolders = [
  folder('origin', 'Originals', [
    folder('target', '摄影', [folder('detail', 'Details')]),
    folder('alpha', 'Alpha'), folder('beta', 'Zulu'), folder('gone', 'Temporary target'),
    folder('copy-source', 'Deep copy source', [folder('copy-child', 'Copied child')])
  ]),
  folder('projects', 'Projects', [folder('left', 'Left', [folder('anchor', 'Middle')]), folder('right', 'Right')]),
  folder('inbox', 'Inbox'), folder('spare', 'Spare')
];
const asset = (id, name, folders) => ({ id, name, folders, ext: 'png', width: 80, height: 80, size: 10, tags: [], modificationTime: 1700000000000 });
const libraries = new Map([
  [libraryPath, { folders: structuredClone(originalFolders), items: [
    asset('shared', 'scope needle', ['target', 'detail']), asset('outside', 'scope needle', ['spare']), asset('drag-me', 'Drag this', ['inbox']),
    ...Array.from({ length: 90 }, (_, index) => asset(`detail-${index}`, `Detail ${index}`, ['detail']))
  ] }],
  // Identical IDs in both trees make leaked shortcuts render normally if the
  // client accidentally reads them using the previous library's key.
  [otherPath, { folders: structuredClone(originalFolders), items: [] }]
]);
const allFolders = nodes => nodes.flatMap(entry => [entry, ...allFolders(entry.children)]);
let currentLibrary = libraryPath;
let fixtureId = 0;
let host;
let server;
let site;
let bookmarkURL;
let copyInProgress = false;
const phases = [];
const rendererErrors = [];
const unexpectedEagleCalls = [];
const writes = [];
const rpcCalls = [];
const installedIPC = new Map();
const monitors = new WeakMap();
const confirms = [];
const dialogs = [];
const observedWindows = [];

function eagleRequest(endpoint, { body = {} } = {}) {
  const { pathname, searchParams } = new URL(endpoint, 'http://fixture.invalid');
  const { folders, items } = libraries.get(currentLibrary);
  const tree = allFolders(folders);
  switch (pathname) {
    case '/api/v2/app/info': return { version: '4.fixture' };
    case '/api/v2/library/info': return { path: currentLibrary, name: path.basename(currentLibrary, '.library') };
    case '/api/library/history': return [...libraries.keys()];
    case '/api/library/switch':
      assert.ok(libraries.has(body.libraryPath), 'only fixture libraries may be opened');
      currentLibrary = body.libraryPath;
      return {};
    case '/api/v2/folder/get': return { data: structuredClone(folders) };
    case '/api/folder/listRecent':
    case '/api/v2/tag/get':
    case '/api/v2/tag/getStarredTags':
    case '/api/v2/tagGroup/get':
    case '/api/v2/smartFolder/get':
    case '/api/v2/item/getComments': return { data: [], total: 0 };
    case '/api/item/thumbnail': return mediaFile;
    case '/api/v2/item/query':
    case '/api/v2/item/get': {
      const id = searchParams.get('id');
      const results = items.filter(item => (!id || item.id === id) && (!body.ids || body.ids.includes(item.id))
        && (!body.folders || body.folders.some(parent => item.folders.includes(parent)))
        && (!body.isUnfiled || !item.folders.length)
        && (!body.query || item.name.toLowerCase().includes(String(body.query).toLowerCase())));
      const offset = body.offset || 0;
      return { data: structuredClone(results.slice(offset, offset + (body.limit || 1000))), total: results.length };
    }
    case '/api/v2/item/update': {
      writes.push({ endpoint: pathname, ...structuredClone(body) });
      const item = items.find(entry => entry.id === body.id);
      assert.ok(item, `fixture item ${body.id}`);
      Object.assign(item, body);
      return structuredClone(item);
    }
    case '/api/item/addFromPaths': {
      writes.push({ endpoint: pathname, ...structuredClone(body) });
      return body.paths.map(file => {
        assert.ok(file.startsWith(`${profile}${path.sep}`), 'import must stay inside the fixture');
        const ext = path.extname(file);
        const created = { ...asset(`import-${++fixtureId}`, path.basename(file, ext), body.folderId ? [body.folderId] : []), ext: ext.slice(1) };
        items.unshift(created);
        return created.id;
      });
    }
    case '/api/item/addBookmark':
      writes.push({ endpoint: pathname, ...structuredClone(body) });
      assert.equal(body.url, bookmarkURL);
      return { id: 'bookmark' };
    case '/api/v2/folder/create': {
      writes.push({ endpoint: pathname, ...structuredClone(body) });
      const created = folder(`created-${++fixtureId}`, body.name);
      (body.parent ? tree.find(entry => entry.id === body.parent).children : folders).unshift(created);
      return structuredClone(created);
    }
    case '/api/script/inject':
      // Only the explicit deep-copy control may use Eagle's native API.
      if (copyInProgress) {
        writes.push({ endpoint: pathname });
        assert.equal(runInNewContext(body.script, { $bodyScope: {
          libraryPath: currentLibrary, folders, folderMappings: Object.fromEntries(tree.map(entry => [entry.id, entry])),
          itemMappings: {}, saveFolder() {}, updateSidebarList() {}, calculateImageBinding(_options, complete) { complete?.(); }
        } }, { timeout: 1000 }), true);
        return null;
      }
      break;
  }
  unexpectedEagleCalls.push(endpoint);
  throw new Error(`Unrecognised Eagle API call: ${endpoint}`);
}

function digestLibraries() {
  function contents(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
      const file = path.join(dir, entry.name);
      return [entry.name, entry.isDirectory() ? contents(file) : fs.readFileSync(file)];
    });
  }
  return [...libraries.keys()].map(contents);
}

async function until(label, check, timeout = 6000) {
  const deadline = Date.now() + timeout;
  do {
    assert.deepEqual(rendererErrors, [], label);
    const result = await check();
    if (result) return result;
    await delay(35);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function monitor(win, label) {
  const { webContents: contents } = win;
  const debug = contents.debugger;
  const record = error => rendererErrors.push(`${label}: ${error}`);
  contents.on('preload-error', (_event, _file, error) => record(error.stack || error));
  contents.on('render-process-gone', (_event, details) => record(`renderer exited: ${details.reason}`));
  debug.attach('1.3');
  debug.on('message', (_event, method, params) => {
    if (method === 'Runtime.exceptionThrown') record(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      record(params.args.map(arg => arg.value ?? arg.description).join(' '));
    }
    if (method === 'Page.javascriptDialogOpening') {
      dialogs.push(params.message);
      const decision = confirms.shift();
      if (params.type !== 'confirm' || decision === undefined) record(`unexpected ${params.type}: ${params.message}`);
      debug.sendCommand('Page.handleJavaScriptDialog', { accept: decision === true }).catch(record);
    }
  });
  await debug.sendCommand('Runtime.enable');
  await debug.sendCommand('Page.enable');
  await debug.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.addEventListener('error', event => {
      if (event instanceof ErrorEvent) console.error('window.onerror', event.error?.stack || event.message);
    });
    window.addEventListener('unhandledrejection', event => {
      console.error('unhandledrejection', event.reason?.stack || String(event.reason));
    });
  ` });
}

class HiddenWindow extends BrowserWindow {
  constructor(options) {
    super({ ...options, show: false, webPreferences: { ...options.webPreferences, backgroundThrottling: false } });
    observedWindows.push(this);
    const label = `desktop ${observedWindows.length}`;
    // The debugger needs a document before it can enable Runtime events.
    monitors.set(this, super.loadURL('about:blank').then(() => monitor(this, label)));
  }

  loadFile(...args) {
    const loaded = monitors.get(this).then(() => super.loadFile(...args));
    loaded.catch(error => rendererErrors.push(error.stack || String(error)));
    return loaded;
  }
}

function startHost() {
  const fixtureIPC = {
    handle(channel, handler) {
      ipcMain.handle(channel, async (event, ...args) => {
        const call = { channel, args };
        rpcCalls.push(call);
        try {
          // Successful imports ask the host to raise their window. Keep all
          // fixture windows hidden, including when run alongside the suite.
          const result = channel === 'window:focus' ? true : await handler(event, ...args);
          call.result = result;
          return result;
        } catch (error) {
          call.error = error.message;
          throw error;
        }
      });
      installedIPC.set(channel, () => ipcMain.removeHandler(channel));
    },
    on(channel, listener) {
      ipcMain.on(channel, listener);
      installedIPC.set(channel, () => ipcMain.removeListener(channel, listener));
    }
  };
  host = loadMain(profile, { clipboard, BrowserWindow: HiddenWindow, ipcMain: fixtureIPC, Menu,
    dialog: { showMessageBox: async () => ({ response: 1 }), showMessageBoxSync: () => 1 },
    net: { fetch: async url => {
      assert.equal(url, bookmarkURL, 'bookmark type check must stay inside the fixture');
      return new Response(null, { headers: { 'content-type': 'text/html' } });
    } }
  });
  host.client.request = async (...args) => eagleRequest(...args);
  host.setupMenu();
  if (server) host.setWebServer(server);
}

function stopHost() {
  host?.hub.stopPolling();
  for (const remove of installedIPC.values()) remove();
  installedIPC.clear();
}

const page = (win, fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
const ready = win => until('renderer boot and initial grid', () => page(win, () => Boolean(
  document.querySelector('#folderTree [data-folder-node-id="origin"]')
    && document.querySelector('#toast').textContent.includes('已连接 Eagle'))), 12000);
const call = (win, name, payload) => page(win, (method, data) => window.eagleMV[method](data), name, payload);
const snapshot = (win, lib = libraryPath) => call(win, 'getFolderShortcuts', { libraryPath: lib });
const records = async (win, parentId) => (await snapshot(win)).shortcuts.filter(record => record.parentId === parentId);
const recordFor = async (win, parentId, targetId) => (await records(win, parentId)).find(record => record.targetFolderId === targetId);
const actions = (win, selector, options = {}) => page(win, (where, opts) => {
  const node = document.querySelector(where);
  if (!node) throw new Error(`Missing UI target: ${where}`);
  if (opts.focus) node.focus();
  if (opts.type) {
    const bounds = node.getBoundingClientRect();
    node.dispatchEvent(new MouseEvent(opts.type, { bubbles: true, cancelable: true,
      clientX: Math.max(12, Math.min(innerWidth - 12, bounds.left + 12)),
      clientY: Math.max(12, Math.min(innerHeight - 12, bounds.top + 12)), ...opts.modifiers }));
  } else if (!opts.focusOnly) node.click();
}, selector, options);
const exists = (win, selector) => page(win, where => Boolean(document.querySelector(where)), selector);
const textAt = (win, selector) => page(win, where => document.querySelector(where)?.textContent.trim() || '', selector);
const textInput = (win, selector, value) => page(win, (where, text) => {
  const field = document.querySelector(where);
  field.focus();
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}, selector, value);
const key = (win, value, modifiers = {}) => page(win, (name, options) => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options }));
}, value, modifiers);
const menuItem = action => `#contextMenu:not(.hidden) [data-context-action="${action}"][aria-disabled="false"]`;
const row = id => `#folderTree [data-folder-instance-key="folder:${id}"]`;
const mount = id => `#folderTree [data-folder-instance-key="shortcut:${id}"]`;
const card = (id, pane = 0) => `${paneAt(pane)} .folder-card[data-folder-instance-key="folder:${id}"]`;
const shortcutCard = (id, pane = 0) => `${paneAt(pane)} .folder-card[data-shortcut-id="${id}"]`;
const paneAt = index => `#paneLayout > .content-pane:nth-child(${index + 1})`;
const grid = (pane = 0) => `${paneAt(pane)} #gridScroller`;
const rootRow = '#folderTree [data-folder-node-root]';
const choose = id => `#folderShortcutPicker [data-shortcut-choice="${id}"]`;
const toast = win => textAt(win, '#toast');

async function menu(win, selector, action, label) {
  await actions(win, selector, { type: 'contextmenu' });
  if (label) assert.equal(await textAt(win, menuItem(action)), label);
  await actions(win, menuItem(action));
}

async function pick(win, selector, action, id) {
  await menu(win, selector, action);
  await actions(win, `${choose(id)}[aria-disabled="false"]`);
  await actions(win, '#folderShortcutPickerConfirm:enabled');
  await until(`picker closes after placing ${id || 'at the root'}`, async () => !await exists(win, '#folderShortcutPicker[open]'));
}

async function expand(win, id) {
  const selector = `${row(id)}[aria-expanded="false"] [data-toggle-folder]`;
  if (await exists(win, selector)) await actions(win, selector);
}

async function go(win, selector, expected, pane = 0, type = 'click') {
  if (selector.startsWith('#folderTree')) await actions(win, paneAt(pane));
  await until(`navigation entry ${selector}`, () => exists(win, selector));
  await actions(win, selector, type === 'click' ? {} : { type });
  const crumb = expected === 'root' ? '[data-crumb-root]' : `[data-crumb-folder-id="${expected}"]`;
  await until(`pane ${pane + 1} shows ${expected}`, () => exists(win, `${paneAt(pane)} #breadcrumb [aria-current="page"]${crumb}`));
}

function nativeMenu(win, label, itemLabel) {
  const item = Menu.getApplicationMenu().items.find(entry => entry.label === label)?.submenu.items.find(entry => entry.label === itemLabel);
  assert.ok(item, `native menu ${label} / ${itemLabel}`);
  return item.click(item, win, { triggeredByAccelerator: true });
}

async function startWeb() {
  const accessKey = 'ABCD-EFGH-JKMN-PQRS';
  server = createWebServer({ srcDir: path.join(source, 'src'), accessKey,
    invoke: (method, args, sender) => host.invokeWebRPC(method, args, sender), resolveMediaPath: async () => mediaFile
  });
  host.setWebServer(server);
  const { port } = await server.start(0, '127.0.0.1');
  site = `http://127.0.0.1:${port}`;
  bookmarkURL = `${site}/login`;
  assert.equal((await fetch(`${site}/rpc`, { method: 'POST' })).status, 401);
  const login = await fetch(`${site}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: accessKey }) });
  assert.equal(login.status, 200);
  const [name, value] = login.headers.get('set-cookie').split(';')[0].split('=');
  const web = new BrowserWindow({ show: false, width: 1150, height: 800, useContentSize: true,
    webPreferences: { partition: 'folder-shortcuts-lan', backgroundThrottling: false } });
  await web.webContents.session.cookies.set({ url: site, name, value, httpOnly: true, sameSite: 'lax' });
  await web.loadURL('about:blank');
  await monitor(web, 'authenticated LAN');
  await web.loadURL(site);
  await ready(web);
  assert.ok(await call(web, 'identity') < 0, 'LAN has a WebSocket client identity');
  return web;
}

const mediaFile = path.join(profile, 'preview.png');

async function creation(first, second, web) {
  await expand(first, 'origin');
  await menu(first, row('target'), 'create-folder-shortcut', '创建快捷方式到…');
  assert.equal(await textAt(first, choose('')), '资源库根目录');
  assert.match(await textAt(first, choose('detail')), /会形成循环/);
  await actions(first, choose('detail'));
  assert.ok(await exists(first, '#folderShortcutPickerConfirm:disabled'));
  const search = '#folderShortcutPickerSearch';
  await textInput(first, search, 'zzzzzzzzzz');
  const creates = () => rpcCalls.filter(entry => entry.channel === 'folder-shortcuts:create').length;
  const beforeEnter = creates();
  await key(first, 'Enter');
  assert.equal(creates(), beforeEnter, 'an unmatched search does not submit root');
  assert.ok(await exists(first, '#folderShortcutPicker[open]'));
  assert.ok(await exists(first, choose('')), 'root remains available when searching');

  const composed = await page(first, (search, inbox) => {
    const field = document.querySelector(search);
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    field.value = 'Inbox';
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    const beforeCommit = Boolean(document.querySelector(inbox));
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    return [beforeCommit, Boolean(document.querySelector(inbox))];
  }, search, choose('inbox'));
  assert.deepEqual(composed, [false, true], 'matching waits for IME to commit');
  assert.ok(await exists(first, choose('inbox')));
  assert.ok(await exists(first, choose('')), 'root remains available when searching');
  assert.equal(await exists(first, choose('detail')), false);
  assert.deepEqual(await page(first, selector => {
    const row = document.querySelector(selector);
    row.click();
    return [row === document.querySelector(selector), row.getAttribute('aria-pressed')];
  }, choose('inbox')), [true, 'true']);
  await key(first, 'Enter');
  const inbox = await until('Enter creates the shortcut in the matched folder', () => recordFor(first, 'inbox', 'target'));
  await until('picker closes after Enter', async () => !await exists(first, '#folderShortcutPicker[open]'));
  assert.equal(await recordFor(first, null, 'target'), undefined);
  const added = await snapshot(first);
  const removed = await call(first, 'removeFolderShortcuts', { libraryPath, revision: added.revision, shortcutIds: [inbox.id] });
  assert.ok(removed.ok);
  await until('test placement removal reaches the picker window', () => page(first, revision =>
    state.folderShortcuts.snapshot?.revision === revision, removed.revision));

  await menu(first, row('target'), 'create-folder-shortcut');
  await textInput(first, search, '根目录');
  await key(first, 'Enter');
  const root = await until('target shortcut committed at root', () => recordFor(first, null, 'target'));
  await until('picker closes after explicit root search', async () => !await exists(first, '#folderShortcutPicker[open]'));
  for (const client of [first, second, web]) {
    await until('root card updates without a reload', () => exists(client, `${shortcutCard(root.id)} .folder-shortcut-badge`));
  }
  await menu(first, row('target'), 'create-folder-shortcut');
  assert.match(await textAt(first, choose('')), /已有同一快捷方式/);
  await actions(first, choose(''));
  assert.ok(await exists(first, '#folderShortcutPickerConfirm:disabled'));
  await actions(first, '#folderShortcutPickerCancel');
  assert.equal((await snapshot(first)).revision, removed.revision + 1);

  await pick(first, grid(), 'add-folder-shortcut', 'alpha');
  await pick(first, grid(), 'add-folder-shortcut', 'gone');
  await expand(first, 'projects');
  await pick(first, row('right'), 'add-folder-shortcut', 'target');
  await go(first, row('projects'), 'projects');
  await pick(first, card('left'), 'add-folder-shortcut', 'target');
  await go(first, card('left'), 'left', 0, 'dblclick');
  await pick(first, grid(), 'add-folder-shortcut', 'beta');

  const left = await recordFor(first, 'left', 'target');
  const right = await recordFor(first, 'right', 'target');
  assert.ok(left && right && left.id !== right.id);
  const split = Menu.getApplicationMenu().getMenuItemById('pane-layout-vertical2');
  split.click(split, first, { triggeredByAccelerator: true });
  await until('two desktop panes', () => exists(first, paneAt(1)));
  // The new pane inherits the active location. Navigate it with its own Up
  // button so each pane is an observer of a different shortcut placement.
  await actions(first, `${paneAt(1)} #upButton:enabled`);
  await until('right pane shows the mount parents', () => exists(first, card('right', 1)));
  await go(first, card('right', 1), 'right', 1, 'dblclick');
  await until('both panes show independent shortcut cards', () => page(first, (a, b) =>
    Boolean(document.querySelector(a) && document.querySelector(b)), shortcutCard(left.id), shortcutCard(right.id, 1)));
  const target = allFolders(libraries.get(libraryPath).folders).find(entry => entry.id === 'target');
  target.name = '摄影更新';
  await host.hub.connect({ notify: true });
  await until('a renamed Eagle target updates both panes and both remote clients', async () => {
    const labels = await Promise.all([textAt(first, shortcutCard(left.id)), textAt(first, shortcutCard(right.id, 1)),
      textAt(second, shortcutCard(root.id)), textAt(web, shortcutCard(root.id))]);
    return labels.every(label => label.includes('摄影更新'));
  });
  target.name = '摄影';
  await host.hub.connect({ notify: true });
  await until('both mounted cards have the original title again', async () =>
    !(await textAt(first, shortcutCard(left.id))).includes('更新') && !(await textAt(first, shortcutCard(right.id, 1))).includes('更新'));

  await pick(web, grid(), 'add-folder-shortcut', 'copy-child');
  const lanShortcut = await recordFor(web, null, 'copy-child');
  await until('an authenticated LAN picker updates the second desktop', () => exists(second, shortcutCard(lanShortcut.id)));
  await menu(web, shortcutCard(lanShortcut.id), 'remove-folder-shortcut');
  await until('LAN removal updates the second desktop', async () => !await exists(second, shortcutCard(lanShortcut.id)));
  assert.deepEqual(writes, [], 'all picker paths are local operations');
  return { root, left, right };
}

// NSPasteboard's change count prevents restoration over a newer external
// copy. Take the snapshot just for these cases, including non-text formats.
const pasteboardScript = `
ObjC.import('AppKit');
function run(args) {
  const [operation, file, expected] = args;
  const board = $.NSPasteboard.generalPasteboard;
  if (operation === 'save') {
    const saved = [];
    const items = board.pasteboardItems;
    for (let i = 0; i < Number(items.count || 0); i++) {
      const item = items.objectAtIndex(i), types = ObjC.deepUnwrap(item.types);
      saved.push(types.map(type => [type, ObjC.unwrap(item.dataForType(type).base64EncodedStringWithOptions(0))]));
    }
    if (!$.NSString.stringWithString(JSON.stringify(saved)).writeToFileAtomicallyEncodingError(file, true, $.NSUTF8StringEncoding, null))
      throw Error('Cannot save pasteboard');
  } else if (operation === 'restore' && Number(expected) === Number(board.changeCount)) {
    const saved = JSON.parse(ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null)));
    const items = $.NSMutableArray.alloc.init;
    saved.forEach(formats => {
      const item = $.NSPasteboardItem.alloc.init;
      formats.forEach(([type, bytes]) => item.setDataForType($.NSData.alloc.initWithBase64EncodedStringOptions(bytes, 0), type));
      items.addObject(item);
    });
    board.clearContents;
    if (saved.length && !board.writeObjects(items)) throw Error('Cannot restore pasteboard');
  }
  return String(board.changeCount);
}`;

function pasteboard(operation, expected = '') {
  return execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', pasteboardScript, operation,
    path.join(profile, 'pasteboard-backup'), expected], { encoding: 'utf8', timeout: 5000 }).trim();
}

async function withPasteboard(run) {
  let last = pasteboard('save');
  const assertOwned = () => assert.equal(pasteboard('count'), last, 'pasteboard changed outside this test');
  const change = async write => {
    assertOwned();
    try { return await write(); }
    finally { last = pasteboard('count'); }
  };
  const restore = () => pasteboard('restore', last);
  const terminate = () => { try { restore(); } finally { app.exit(1); } };
  process.once('SIGTERM', terminate);
  try { return await run(change, assertOwned); }
  finally {
    process.removeListener('SIGTERM', terminate);
    try { restore(); } finally { fs.rmSync(path.join(profile, 'pasteboard-backup'), { force: true }); }
  }
}

async function paste(win, selector) {
  await actions(win, selector, { focus: true, focusOnly: true });
  const event = page(win, () => new Promise((resolve, reject) => {
    const listener = event => { clearTimeout(timer); resolve(event.isTrusted); };
    document.addEventListener('paste', listener, { capture: true, once: true });
    const timer = setTimeout(() => { document.removeEventListener('paste', listener, true); reject(new Error('Native paste did not reach the document')); }, 4000);
  }));
  // A second, synchronous renderer round trip ensures the event listener was
  // installed before invoking Chromium's native Paste (the ⌘V menu role).
  await page(win, () => true);
  win.webContents.paste();
  assert.equal(await event, true, 'paste must come from Chromium and the OS');
}

async function clipboardAndUndo(first, second, web) {
  const localWrites = writes.length;
  await go(second, row('inbox'), 'inbox');
  await expand(first, 'origin');
  const markerPattern = /^eaglemv-folder-shortcut:v1:[\w-]+$/;
  const copied = async before => until('native shortcut marker', () => {
    const marker = clipboard.readText();
    return marker !== before && markerPattern.test(marker) && marker;
  });
  await withPasteboard(async (change, assertOwned) => {
    await change(async () => {
      const before = clipboard.readText();
      await menu(first, row('alpha'), 'copy-folder-shortcut', '复制文件夹快捷方式');
      await copied(before);
    });
    assertOwned();
    await menu(second, grid(), 'paste-folder-shortcut', '粘贴快捷方式');
    const one = await until('cross-window menu paste', () => recordFor(second, 'inbox', 'alpha'));
    await until('first paste advertises Undo', () => exists(second, '#toast .toast-undo'));

    await actions(first, row('beta'), { focus: true, focusOnly: true });
    const marker = await change(async () => {
      const before = clipboard.readText();
      await nativeMenu(first, '编辑', '复制');
      return copied(before);
    });
    await paste(second, '#searchInput');
    assert.equal(await page(second, () => document.querySelector('#searchInput').value), marker);
    assert.equal(await recordFor(second, 'inbox', 'beta'), undefined, 'editable input keeps native paste');
    await textInput(second, '#searchInput', '');
    await paste(second, grid());
    await until('native ⌘V pastes after ⌘C', () => recordFor(second, 'inbox', 'beta'));
    await until('second paste advertises Undo', () => exists(second, '#toast .toast-undo'));
    await nativeMenu(second, '编辑', '撤销');
    await until('⌘Z removes the latest paste', async () => !await recordFor(second, 'inbox', 'beta'));
    await nativeMenu(second, '编辑', '撤销');
    assert.deepEqual((await records(second, 'inbox')).map(record => record.id), [one.id], 'second undo cannot reach the older paste');

    await go(second, row('spare'), 'spare');
    await go(first, row('alpha'), 'alpha');
    await actions(first, row('beta'), { type: 'click', modifiers: { metaKey: true } });
    const batchMarker = await change(async () => {
      const before = clipboard.readText();
      await menu(first, row('alpha'), 'copy-folder-shortcut');
      return copied(before);
    });
    const beforeBatch = await snapshot(second);
    await paste(second, grid());
    await until('one toast for a two-shortcut paste', async () => (await toast(second)).includes('已粘贴 2 个文件夹快捷方式'));
    assert.deepEqual((await records(second, 'spare')).map(entry => entry.targetFolderId).sort(), ['alpha', 'beta']);
    assert.equal((await snapshot(web)).revision, beforeBatch.revision + 1, 'one commit for the whole paste');
    await actions(second, '#toast .toast-undo');
    await until('one click removes the whole batch', async () => (await records(second, 'spare')).length === 0);
    assert.equal((await snapshot(second)).revision, beforeBatch.revision + 2, 'one commit for the entire undo');

    await paste(second, grid());
    await until('second batch offers undo', async () => (await toast(second)).includes('已粘贴 2 个文件夹快捷方式'));
    const current = await snapshot(web);
    const changing = current.shortcuts.find(entry => entry.parentId === 'spare' && entry.targetFolderId === 'alpha');
    const moved = await call(web, 'moveFolderShortcut', { libraryPath, revision: current.revision, shortcutId: changing.id,
      baseParentId: 'spare', parentId: 'projects', placement: { position: 'append' } });
    assert.equal(moved.affected[0].parentId, 'projects');
    await nativeMenu(second, '编辑', '撤销');
    await until('undo reports an externally changed record', async () => (await toast(second)).includes('无法整批撤销'));
    assert.deepEqual((await snapshot(web)).shortcuts, moved.shortcuts, 'failed conditional undo leaves both records');
    await call(web, 'removeFolderShortcuts', { libraryPath, revision: moved.revision,
      shortcutIds: current.shortcuts.filter(entry => entry.parentId === 'spare').map(entry => entry.id) });

    await expand(second, 'inbox');
    await go(second, mount(one.id), 'alpha');
    // A still-live marker is superseded by every kind of external clipboard
    // payload. For positive imports assert the exact API destination.
    const file = path.join(profile, 'finder-note.txt');
    fs.writeFileSync(file, 'Shortcuts clipboard fixture');
    const overrides = [
      ['Finder file', () => writeClipboardFilePaths(clipboard, [file]), '/api/item/addFromPaths'],
      ['image', () => {
        const image = nativeImage.createFromBuffer(clipboardPng);
        assert.equal(image.isEmpty(), false, 'clipboard image fixture decodes');
        clipboard.writeImage(image);
      }, '/api/item/addFromPaths'],
      ['URL', () => clipboard.writeText(bookmarkURL), '/api/item/addBookmark'],
      ['plain text', () => clipboard.writeText('a note without a URL'), null],
      ['wrapped marker', () => clipboard.writeText(`Note: ${batchMarker}`), null]
    ];
    const beforeOverrides = await snapshot(second);
    for (const [label, replace, endpoint] of overrides) {
      await change(() => clipboard.writeText(batchMarker));
      await change(replace);
      const count = writes.length;
      const callCount = rpcCalls.length;
      await page(second, () => { document.querySelector('#toast').textContent = ''; });
      assertOwned();
      await paste(second, grid());
      await until(`${label} completed existing paste behavior`, async () =>
        rpcCalls.slice(callCount).some(entry => ['items:import', 'items:import-clipboard'].includes(entry.channel) && Object.hasOwn(entry, 'result'))
        && (await toast(second)).includes(endpoint ? '已确认接收 1 个素材' : '剪贴板里没有可导入的文件或图片')
        && !await page(second, () => state.importing));
      const imported = writes.slice(count);
      assert.deepEqual(imported.map(entry => [entry.endpoint, entry.folderId]), endpoint ? [[endpoint, 'alpha']] : [], label);
      if (label === 'Finder file') assert.deepEqual(imported[0].paths, [file]);
      if (label === 'image') assert.match(path.basename(imported[0].paths[0]), /^粘贴的图像-.*\.png$/);
      const pasteCalls = rpcCalls.slice(callCount);
      if (!endpoint) assert.equal(pasteCalls.find(entry => entry.channel === 'items:import-clipboard')?.result?.source, 'empty', label);
      assert.equal(pasteCalls.filter(entry => entry.channel === 'folder-shortcuts:clipboard-paste').length, 0, label);
      assert.deepEqual(await snapshot(second), beforeOverrides, label);
    }
    assertOwned();
  });
  assert.equal(writes.length - localWrites, 3, 'only the three intentional imports reached Eagle');
}

const view = (win, pane = 0) => page(win, selector => {
  const crumb = document.querySelector(`${selector} .breadcrumb-full [aria-current="page"]`);
  return { folder: crumb?.dataset.crumbFolderId || null, trail: JSON.parse(crumb?.dataset.shortcutTrail || 'null'),
    names: [...document.querySelectorAll(`${selector} .breadcrumb-full [data-crumb-index]`)].map(node => node.textContent) };
}, paneAt(pane));

const exactInstance = (shortcutId, child) => `shortcut:${shortcutId}${child ? `/folder:${child}` : ''}`;
const projectedCard = (shortcutId, child, pane) => `${paneAt(pane)} .folder-card[data-folder-instance-key="${exactInstance(shortcutId, child)}"]`;
const item = (id, pane = 0) => `${paneAt(pane)} .item-card[data-id="${id}"]`;

async function closeSort(win) {
  if (await exists(win, `${paneAt(0)} #sortPopover:not(.hidden)`)) await actions(win, `${paneAt(0)} #sortSelectButton`);
}

async function navigationAndSearch(first, second, { left, right }) {
  await go(first, row('left'), 'left', 0);
  await go(first, shortcutCard(left.id), 'target', 0, 'dblclick');
  await go(first, projectedCard(left.id, 'detail', 0), 'detail', 0, 'dblclick');
  await go(first, shortcutCard(right.id, 1), 'target', 1, 'dblclick');
  await go(first, projectedCard(right.id, 'detail', 1), 'detail', 1, 'dblclick');
  const leftView = await view(first);
  const rightView = await view(first, 1);
  assert.deepEqual(leftView.names.slice(1), ['Projects', 'Left', '摄影', 'Details']);
  assert.deepEqual(rightView.names.slice(1), ['Projects', 'Right', '摄影', 'Details']);
  assert.notDeepEqual(leftView.trail, rightView.trail, 'both panes keep their own mount path');

  await actions(first, `${paneAt(1)} #upButton:enabled`);
  assert.deepEqual((await view(first, 1)).names.slice(1), ['Projects', 'Right', '摄影']);
  await actions(first, `${paneAt(1)} #backButton:enabled`);
  assert.deepEqual(await view(first, 1), rightView);
  await actions(first, `${paneAt(1)} #forwardButton:enabled`);
  assert.equal((await view(first, 1)).folder, 'target');
  await key(first, 'ArrowUp', { altKey: true });
  assert.equal((await view(first, 1)).folder, 'right');
  await actions(first, `${paneAt(1)} #backButton:enabled`);
  await actions(first, `${paneAt(1)} #backButton:enabled`);
  assert.deepEqual(await view(first, 1), rightView);
  await key(first, '/');
  if (!(await toast(first)).includes('已展开全部文件夹')) await key(first, '/');
  const exact = `[data-folder-instance-key="${exactInstance(right.id, 'detail')}"]`;
  await until('slash reveals the exact mounted sidebar instance', () => exists(first, `#folderTree .located.active${exact}`));
  assert.equal(await exists(first, `#folderTree .located[data-folder-instance-key="${exactInstance(left.id, 'detail')}"]`), false);
  assert.equal(await exists(first, '#folderTree .located[data-folder-instance-key="folder:detail"]'), false);
  await key(first, 'f', { code: 'KeyF', altKey: true, shiftKey: true });
  assert.equal(await page(first, () => document.activeElement.id), 'sidebarFilterInput');
  await textInput(first, '#sidebarFilterInput', 'sheying');
  await until('pinyin keeps both matching shortcuts', () => page(first, (a, b) =>
    Boolean(document.querySelector(a) && document.querySelector(b)) && !document.querySelector('[data-folder-instance-key="folder:beta"]'), mount(left.id), mount(right.id)));
  await menu(first, mount(right.id), 'locate-shortcut-target');
  assert.deepEqual((await view(first, 1)).names.slice(1), ['Originals', '摄影']);
  assert.equal((await view(first, 1)).trail, null);
  assert.ok(await exists(first, `${row('target')}.active`));
  assert.deepEqual(await view(first), leftView, 'location command does not change the other pane');

  await go(second, row('projects'), 'projects');
  await actions(second, `${paneAt(0)} #sortSelectButton`);
  await actions(second, `${paneAt(0)} #sortPopover:not(.hidden) [data-card-display="subfolderContent"]`);
  await closeSort(second);
  await until('shared item appears through the two mounts and two real memberships', () => exists(second, item('shared')));
  const occurrences = () => page(second, selector => document.querySelectorAll(selector).length, item('shared'));
  assert.equal(await occurrences(), 1);
  await actions(second, `${paneAt(0)} #sortSelectButton`);
  await actions(second, `${paneAt(0)} #sortPopover:not(.hidden) [data-card-display="subfolderContent"]`);
  await closeSort(second);
  await until('ordinary project view excludes the descendant item', async () => !await exists(second, item('shared')));
  await textInput(second, '#searchInput', 'scope needle');
  await until('folder search reduces the result to one deduplicated item', () => page(second, selector => {
    const cards = [...document.querySelectorAll(`${selector} .item-card`)];
    return cards.length === 1 && cards[0].dataset.id === 'shared';
  }, paneAt(0)));
  assert.equal(await occurrences(), 1);
  await textInput(second, '#searchInput', '');
}

async function drag(win, from, to, edge = 'center') {
  return page(win, (from, to, edge) => {
    const start = document.querySelector(from);
    const target = document.querySelector(to);
    if (!start || !target) throw new Error(`Missing drag source/target: ${from} → ${to}`);
    const data = new DataTransfer();
    const box = target.getBoundingClientRect();
    const init = { dataTransfer: data, bubbles: true, cancelable: true,
      clientX: box.left + box.width / 2, clientY: box.top + (edge === 'before' ? 1 : box.height / 2) };
    start.dispatchEvent(new DragEvent('dragstart', init));
    target.dispatchEvent(new DragEvent('dragover', init));
    const feedback = target.dataset.manualDrop || target.dataset.folderNodeDrop || (target.classList.contains('drop-target') && 'allowed');
    target.dispatchEvent(new DragEvent('drop', init));
    start.dispatchEvent(new DragEvent('dragend', init));
    return feedback;
  }, from, to, edge);
}

async function realTargetWrites(first, second, web, { root }) {
  const local = await snapshot(first);
  const count = writes.length;
  await go(web, row('inbox'), 'inbox');
  await until('LAN Inbox renders draggable fixture item', () => exists(web, item('drag-me')));
  assert.equal(await drag(web, item('drag-me'), mount(root.id)), 'allowed');
  await until('item move reaches Eagle', () => writes.some(entry => entry.id === 'drag-me' && entry.folders?.includes('target')));
  assert.deepEqual(writes.find(entry => entry.id === 'drag-me').folders, ['target']);

  await go(second, mount(root.id), 'target');
  await until('desktop sees the item moved from LAN', () => exists(second, item('drag-me')));
  await menu(second, grid(), 'create-current-folder');
  await textInput(second, '#folderNameInput', 'Child from shortcut');
  await actions(second, '#folderDialogCreateButton');
  const newFolder = await until('create inside shortcut reaches Eagle', () => writes.find(entry => entry.name === 'Child from shortcut'));
  assert.equal(newFolder.parent, 'target');
  await until('real-folder pane sees the new child', async () => (await textAt(first, `${paneAt(1)} #itemGrid`)).includes('Child from shortcut'));
  await until('creating window finishes revealing the new child', async () =>
    (await toast(second)).includes('已创建 Child from shortcut') && !await exists(second, '#folderDialog:not(.hidden)'));
  assert.deepEqual(writes.slice(count).map(entry => entry.endpoint), ['/api/v2/item/update', '/api/v2/folder/create']);

  // Separate Eagle deep-copy control: the menu opens a confirmation before
  // creating a different real folder and real child in the mock API.
  await expand(second, 'origin');
  const beforeCopy = writes.length;
  await menu(second, row('copy-source'), 'copy-folder-node');
  await until('deep-copy confirmation populated', () => exists(second, '.feature-dialog[open] [data-feature-submit]:enabled'));
  assert.match(await textAt(second, '.feature-dialog[open] [data-copy-summary]'), /2 个文件夹、0 个素材/);
  assert.equal(writes.length, beforeCopy, 'planning a deep copy is read-only');
  copyInProgress = true;
  try {
    await actions(second, '.feature-dialog[open] [data-feature-submit]:enabled');
    await until('deep copy completed', async () => (await toast(second)).includes('已复制') && !await exists(second, '.feature-dialog[open]'));
  } finally { copyInProgress = false; }
  const copies = writes.slice(beforeCopy).filter(entry => entry.endpoint === '/api/v2/folder/create');
  assert.deepEqual(copies.map(entry => entry.name), ['Deep copy source', 'Copied child']);
  assert.equal(copies[0].parent, 'origin');
  assert.match(copies[1].parent, /^created-/);
  assert.deepEqual(await snapshot(first), local, 'real operations do not add or move shortcut records');
}

async function moveAndRemoval(win, web) {
  const count = writes.length;
  const alpha = await recordFor(win, null, 'alpha');
  const beta = await recordFor(win, 'left', 'beta');
  const gone = await recordFor(win, null, 'gone');
  await expand(win, 'projects');
  await expand(win, 'left');
  assert.equal(await drag(win, mount(alpha.id), row('left')), 'allowed');
  await until('moving changes the same shortcut ID to its new parent', async () => (await recordFor(web, 'left', 'alpha'))?.id === alpha.id);
  const siblingKeys = () => page(win, (a, b) => [...document.querySelectorAll('#folderTree [data-shortcut-id]')]
    .map(node => node.dataset.shortcutId).filter(id => id === a || id === b), alpha.id, beta.id);
  await until('moved shortcut appended to sibling rows', async () => (await siblingKeys()).join() === [beta.id, alpha.id].join());
  assert.equal(await drag(win, mount(alpha.id), mount(beta.id), 'before'), 'vertical-before');
  await until('reordered ahead of sibling sharing the append position', async () => (await siblingKeys()).join() === [alpha.id, beta.id].join());
  assert.equal(await exists(win, '[data-folder-node-drop], [data-manual-drop]'), false, 'drop feedback cleared');

  await go(win, row('left'), 'left');
  const cardOrder = () => page(win, selector => [...document.querySelectorAll(`${selector} .folder-card .folder-name`)].map(node => node.textContent), paneAt(0));
  await until('shortcut cards follow manual placement', async () => (await cardOrder()).join() === 'Middle,摄影,Alpha,Zulu');
  await actions(win, `${paneAt(0)} #sortSelectButton`);
  await actions(win, `${paneAt(0)} #sortPopover [data-sort="name"]`);
  await actions(win, `${paneAt(0)} #sortSelectButton`);
  await actions(win, `${paneAt(0)} #sortPopover [data-folder-card-sort]`);
  await until('name sorting applies to cards including shortcuts', async () => (await cardOrder()).filter(name => name !== '摄影').join() === 'Alpha,Middle,Zulu');
  await actions(win, `${paneAt(0)} #sortPopover:not(.hidden) [data-folder-card-sort]`);
  await closeSort(win);

  await actions(win, shortcutCard(alpha.id), { focus: true });
  assert.equal(await exists(win, `${shortcutCard(alpha.id)}[data-folder-node-id]`), false);
  await key(win, 'Backspace', { metaKey: true });
  await until('⌘⌫ removes only the selected card', async () => !await recordFor(web, 'left', 'alpha'));
  await actions(win, mount(beta.id), { focus: true, focusOnly: true });
  await key(win, 'Delete');
  await until('Delete removes only the focused row', async () => !await recordFor(web, 'left', 'beta'));
  await expand(win, 'inbox');
  const inbox = await recordFor(win, 'inbox', 'alpha');
  await menu(win, mount(inbox.id), 'remove-folder-shortcut');
  await until('menu removes only its shortcut', async () => !await recordFor(web, 'inbox', 'alpha'));
  assert.ok(await exists(win, row('left')));

  const beforeBroken = await snapshot(web);
  const hidden = await call(web, 'createFolderShortcuts', { libraryPath, revision: beforeBroken.revision, parentId: 'gone', targetFolderIds: ['beta'] });
  assert.equal(hidden.affected.length, 1);
  // Simulate Eagle externally removing an original and mount parent; the
  // fixture API changes, and every file under both .library directories stays put.
  const origin = libraries.get(libraryPath).folders.find(entry => entry.id === 'origin');
  origin.children = origin.children.filter(entry => entry.id !== 'gone');
  await host.hub.connect({ notify: true });
  await go(win, rootRow, 'root');
  await until('broken shortcut is labelled', async () => (await textAt(win, shortcutCard(gone.id))).includes('原文件夹已失效'));
  await actions(win, shortcutCard(gone.id), { type: 'dblclick' });
  assert.equal((await view(win)).folder, null, 'broken shortcut cannot navigate');
  confirms.push(false);
  await menu(win, grid(), 'cleanup-folder-shortcuts');
  await until('cleanup preview asks about the visible and hidden entries', () => dialogs.at(-1)?.includes('2 个失效快捷方式'));
  await until('cancelled confirmation closes', () => page(win, () => !state.folderShortcuts.cleaning));
  assert.equal((await snapshot(web)).revision, hidden.revision, 'cancel leaves both records untouched');
  confirms.push(true);
  await menu(win, grid(), 'cleanup-folder-shortcuts');
  await until('whole broken batch disappears in one revision', async () => (await snapshot(web)).revision === hidden.revision + 1);
  assert.deepEqual((await snapshot(web)).shortcuts.map(entry => entry.id).sort(),
    beforeBroken.shortcuts.map(entry => entry.id).filter(id => id !== gone.id).sort());
  assert.equal(writes.length, count, 'drag, reorder, removal and cleanup make no Eagle writes');
  assert.equal(rpcCalls.some(entry => entry.channel === 'folder:remove'), false, 'shortcut deletion must never call removeFolder');
  assert.equal(await exists(win, '#trashDialog:not(.hidden)'), false);
}

async function conflictAndRecovery(first, second, web, root) {
  const before = await snapshot(first);
  const writeCount = writes.length;
  const payload = (target, revision = before.revision) => ({ libraryPath, revision, parentId: 'inbox', targetFolderIds: [target] });
  const outcomes = await Promise.all([
    call(second, 'createFolderShortcuts', payload('alpha')),
    call(web, 'createFolderShortcuts', payload('beta'))
  ]);
  assert.equal(outcomes.filter(result => result.ok).length, 1);
  assert.equal(outcomes.filter(result => result.conflict).length, 1);
  const [committed] = outcomes.filter(result => result.ok);
  assert.equal(committed.revision, before.revision + 1);

  await go(first, rootRow, 'root');
  const stateFile = path.join(profile, 'state', 'folder-shortcuts.json');
  const savedFile = `${stateFile}.fixture-saved`;
  const diskBefore = fs.readFileSync(stateFile);
  fs.renameSync(stateFile, savedFile);
  fs.mkdirSync(stateFile);
  try {
    await menu(first, grid(), 'add-folder-shortcut');
    await actions(first, choose('detail'));
    await actions(first, '#folderShortcutPickerConfirm:enabled');
    await until('write failure leaves picker open and ready to retry', async () =>
      /EISDIR|ENOTDIR|EEXIST|ENOTEMPTY/.test(await textAt(first, '#folderShortcutPickerStatus')) &&
      await exists(first, '#folderShortcutPicker[open] #folderShortcutPickerConfirm:enabled'));
    assert.equal((await snapshot(web)).revision, committed.revision);
    assert.equal(await recordFor(web, null, 'detail'), undefined);
    assert.deepEqual(fs.readFileSync(savedFile), diskBefore);
  } finally {
    fs.rmdirSync(stateFile);
    fs.renameSync(savedFile, stateFile);
  }
  await actions(first, '#folderShortcutPickerConfirm:enabled');
  const recovered = await until('same UI submission commits after the disk failure', () => recordFor(web, null, 'detail'));
  await Promise.all([go(second, rootRow, 'root'), go(web, rootRow, 'root')]);
  await until('recovered shortcut is visible in all root grids', async () =>
    (await Promise.all([first, second, web].map(client => exists(client, shortcutCard(recovered.id))))).every(Boolean));

  for (const client of [second, web]) await page(client, () => {
    window.eagleMV.onFolderShortcutsChanged(event => { window.lastShortcutBroadcast = event.revision; });
  });
  second.webContents.send('folder-shortcuts:changed', before);
  server.broadcast('folder-shortcuts:changed', before);
  for (const client of [second, web]) {
    await until('stale broadcast is delivered', () => page(client, revision => window.lastShortcutBroadcast === revision, before.revision));
    assert.ok(await exists(client, shortcutCard(recovered.id)), 'older event does not remove newer card');
  }

  await page(web, () => { window.eagleMV.onIdentityChanged(id => { window.reconnectIdentity = id; }); });
  await server.stop();
  assert.equal(server.clientCount, 0);
  const afterFailure = await snapshot(first);
  const missed = await call(first, 'createFolderShortcuts', { libraryPath, revision: afterFailure.revision, parentId: null, targetFolderIds: ['beta'] });
  assert.ok(missed.ok);
  assert.equal(server.clientCount, 0, 'the write occurred while LAN had no socket');
  await server.start(Number(new URL(site).port), '127.0.0.1');
  await until('LAN reconnects and reads a change missed during disconnect', async () =>
    await page(web, () => window.reconnectIdentity < 0) && await exists(web, shortcutCard(missed.affected[0].id)), 12000);

  await menu(first, grid(), 'add-folder-shortcut');
  await actions(first, choose('copy-child'));
  assert.ok(await exists(first, '#folderShortcutPickerConfirm:enabled'));
  await call(second, 'switchLibrary', { libraryPath: otherPath });
  for (const client of [first, second, web]) {
    await until('switch clears old shortcut projection', async () => (await textAt(client, '.sidebar-library-label')) === 'Other'
      && !await exists(client, '[data-shortcut-id]'));
    assert.deepEqual((await snapshot(client, otherPath)).shortcuts, []);
  }
  assert.equal(await exists(first, '#folderShortcutPicker[open]'), false, 'old library picker discarded its pending choice');
  const staleLibrary = await page(web, async libraryPath => {
    try { await window.eagleMV.getFolderShortcuts({ libraryPath }); }
    catch (error) { return error.message; }
    return '';
  }, libraryPath);
  assert.match(staleLibrary, /切换资源库|已断开/);
  await call(second, 'switchLibrary', { libraryPath });
  for (const client of [first, second, web]) {
    await until('switching back reloads the original records', () => exists(client, shortcutCard(root.id)));
  }
  assert.deepEqual((await snapshot(web)).shortcuts, missed.shortcuts);
  assert.equal(writes.length, writeCount, 'concurrent writes and recovery only modify shortcut storage');
}

async function restoreSession(first, second, web, { left, right }) {
  second.close();
  await until('second desktop closes through the renderer close protocol', () => second.isDestroyed());
  await expand(first, 'projects');
  await go(first, row('left'), 'left');
  await go(first, shortcutCard(left.id), 'target', 0, 'dblclick');
  await go(first, projectedCard(left.id, 'detail', 0), 'detail', 0, 'dblclick');
  await go(first, row('right'), 'right', 1);
  await go(first, shortcutCard(right.id, 1), 'target', 1, 'dblclick');
  await go(first, projectedCard(right.id, 'detail', 1), 'detail', 1, 'dblclick');
  await until('restorable content is present', () => exists(first, item('shared', 1)));
  await actions(first, item('shared', 1), { type: 'dblclick' });
  await until('preview opens and decodes an image from a mounted child', () => page(first, selector =>
    document.querySelector(`${selector} #previewModal:not(.hidden) img.preview-image`)?.naturalWidth > 0, paneAt(1)));
  await key(first, 'Escape');
  await until('preview closes without losing the shortcut path', async () => !await exists(first, `${paneAt(1)} #previewModal:not(.hidden)`));
  // Closing the preview reveals and refocuses its card on the next frame.
  await page(first, () => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await until('mounted view has enough room to scroll', () => page(first, selector => {
    const scroller = document.querySelector(selector);
    return scroller.scrollHeight - scroller.clientHeight >= 200;
  }, grid(1)));
  const scroll = await page(first, selector => {
    const scroller = document.querySelector(selector);
    scroller.scrollTop = 150;
    return scroller.scrollTop;
  }, grid(1));
  assert.ok(scroll > 0, 'synthetic mounted view actually scrolls');
  await until('scroll position persisted automatically', () => page(first, expected =>
    JSON.parse(localStorage.getItem('eaglemv.sessionState')).panes[1].scrollTop === expected, scroll));

  const expectedViews = await Promise.all([view(first), view(first, 1)]);
  const old = await snapshot(first);
  first.destroy();
  stopHost();
  startHost(); // New real hub, IPC registration and store instance on the same disk profile.
  const restored = host.createWindow();
  await ready(restored);
  const fresh = await snapshot(restored);
  assert.notEqual(fresh.hubInstance, old.hubInstance);
  assert.deepEqual(fresh.shortcuts, old.shortcuts);
  assert.equal(fresh.revision, old.revision);
  assert.deepEqual(await Promise.all([view(restored), view(restored, 1)]), expectedViews);
  await until('mount-specific scroll is restored', () => page(restored, (selector, expected) =>
    Math.abs(document.querySelector(selector).scrollTop - expected) <= 2, grid(1), scroll));
  assert.equal(await exists(restored, 'dialog[open], #previewModal:not(.hidden), #contextMenu:not(.hidden)'), false);
  assert.ok((await snapshot(web)).shortcuts.some(entry => entry.id === right.id), 'LAN reads the restarted store');
  return restored;
}

async function narrowTouchLayout(win, web, { root }) {
  await go(win, rootRow, 'root');
  win.setMinimumSize(450, 550);
  win.setContentSize(750, 640);
  const touch = Menu.getApplicationMenu().getMenuItemById('touch-size-on');
  touch.click(touch, win);
  await until('desktop enters touch layout at narrow width', () => page(win, () => innerWidth < 800 && document.documentElement.matches('.touch-ui')));
  const origin = shortcutCard(root.id);
  const badgeFits = client => page(client, selector => {
    const card = document.querySelector(selector);
    const bounds = card.getBoundingClientRect();
    const badge = card.querySelector('.folder-shortcut-badge').getBoundingClientRect();
    const name = card.querySelector('.folder-name').getBoundingClientRect();
    return badge.width > 0 && badge.left >= bounds.left - 1 && badge.right <= bounds.right + 1 && badge.bottom <= name.top + 1;
  }, origin);
  assert.ok(await badgeFits(win), 'badge sits inside the narrow card and above the name');
  await actions(win, origin, { focus: true, focusOnly: true });
  await menu(win, origin, 'create-folder-shortcut');
  const geometry = client => page(client, () => {
    const dialog = document.querySelector('#folderShortcutPicker[open]');
    const rect = dialog.getBoundingClientRect();
    const search = document.querySelector('#folderShortcutPickerSearch');
    const rows = document.querySelector('#folderShortcutPickerRows');
    const footer = document.querySelector('#folderShortcutPickerConfirm').parentElement;
    return {
      fits: rect.left >= -1 && rect.right <= innerWidth + 1 && rect.top >= -1 && rect.bottom <= innerHeight + 1,
      noOverflow: dialog.scrollWidth <= dialog.clientWidth + 1 && rows.scrollWidth <= rows.clientWidth + 1,
      noOverlap: search.getBoundingClientRect().bottom <= rows.getBoundingClientRect().top + 1
        && rows.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top + 1,
      touchTargets: search.clientHeight >= 40 && rows.querySelector('button').getBoundingClientRect().height >= 44,
      focus: document.activeElement === search
    };
  });
  const expected = { fits: true, noOverflow: true, noOverlap: true, touchTargets: true, focus: true };
  assert.deepEqual(await geometry(win), expected);
  await actions(win, '#folderShortcutPickerCancel');
  assert.ok(await page(win, selector => document.activeElement.matches(selector), origin));
  assert.equal(await exists(win, 'dialog[open], #contextMenu:not(.hidden)'), false);
  await go(win, origin, 'target', 0, 'dblclick');

  await go(web, rootRow, 'root');
  web.setContentSize(390, 650);
  await until('phone-sized LAN page with both drawers offscreen', () => page(web, () => innerWidth === 390
    && document.querySelector('.sidebar').getBoundingClientRect().right <= 1
    && document.querySelector('.inspector').getBoundingClientRect().left >= innerWidth - 1));
  const debug = web.webContents.debugger;
  await debug.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await until('touch size applied', () => exists(web, 'html.touch-ui'));
  await page(web, () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const point = await page(web, selector => {
    const mainRow = document.querySelector(selector);
    const box = mainRow.getBoundingClientRect();
    const controlSelector = 'button, input, select, textarea, a, .toolbar, .heading-path-row';
    const controls = Array.from(document.querySelectorAll(controlSelector))
      .filter(control => control.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      .flatMap(control => Array.from(control.getClientRects()))
      .filter(rect => rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
        && rect.left < innerWidth && rect.top < innerHeight);
    // Keep Chromium's touch hit testing away from row edges and controls.
    const clearance = 8;
    const offsets = [-clearance, 0, clearance];
    let bestPoint;
    let bestDistance = -1;
    for (let y = Math.floor(box.top + clearance) + 1; y < box.bottom - clearance; y += 6) {
      for (let x = Math.floor(box.left + clearance) + 1; x < box.right - clearance; x += 6) {
        const blank = offsets.every(dy => offsets.every(dx => {
          const hit = document.elementFromPoint(x + dx, y + dy);
          return mainRow.contains(hit) && !hit.closest(controlSelector);
        }));
        if (!blank) continue;
        let distance = Infinity;
        for (const rect of controls) {
          const dx = Math.max(rect.left - x, 0, x - rect.right);
          const dy = Math.max(rect.top - y, 0, y - rect.bottom);
          distance = Math.min(distance, dx * dx + dy * dy);
        }
        if (distance > bestDistance) {
          bestPoint = { x, y };
          bestDistance = distance;
        }
      }
    }
    if (bestPoint) return bestPoint;
    throw new Error('No blank part of the pane heading is reachable by touch');
  }, `${paneAt(0)} .heading-main-row`);
  await debug.sendCommand('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await until('touch long press opens the workspace menu', () => exists(web, menuItem('add-folder-shortcut')));
  await debug.sendCommand('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.ok(await badgeFits(web), 'LAN phone card leaves room for the badge and name');
  await actions(web, menuItem('add-folder-shortcut'));
  assert.deepEqual(await geometry(web), expected);
  await actions(web, '#folderShortcutPickerCancel');
  assert.equal(await exists(web, 'dialog[open], #contextMenu:not(.hidden)'), false);
  assert.ok(await page(web, selector => document.activeElement.matches(selector), grid()));
}

async function run() {
  await app.whenReady();
  app.dock?.hide();
  fs.writeFileSync(mediaFile, png);
  for (const lib of libraries.keys()) {
    const assetDir = path.join(lib, 'images', 'shared.info');
    fs.mkdirSync(assetDir, { recursive: true });
    fs.writeFileSync(path.join(lib, 'metadata.json'), JSON.stringify({ fixture: path.basename(lib) }));
    fs.writeFileSync(path.join(assetDir, 'metadata.json'), '{"id":"shared","fixture":true}\n');
    fs.writeFileSync(path.join(assetDir, 'scope needle.png'), png);
  }
  const originalBytes = digestLibraries();
  protocol.handle('eaglemv', () => new Response(png, { headers: { 'content-type': 'image/png' } }));
  startHost();
  const first = host.createWindow();
  await ready(first);
  await menu(first, grid(), 'new-window');
  const second = await until('normal New Window action opens a second Electron renderer', () => observedWindows[1]);
  await ready(second);
  const web = await startWeb();
  async function phase(name, operate) {
    process.stdout.write(`folder shortcuts: ${name}\n`);
    const result = await operate();
    assert.deepEqual(digestLibraries(), originalBytes, `${name} changed a synthetic Eagle library file`);
    assert.deepEqual(rendererErrors, [], name);
    assert.deepEqual(unexpectedEagleCalls, [], name);
    phases.push(name);
    return result;
  }
  const mounts = await phase('creation', () => creation(first, second, web));
  await phase('clipboard and undo', () => clipboardAndUndo(first, second, web));
  await phase('navigation and search', () => navigationAndSearch(first, second, mounts));
  await phase('real target writes', () => realTargetWrites(first, second, web, mounts));
  await phase('move and removal', () => moveAndRemoval(first, web));
  await phase('conflict and recovery', () => conflictAndRecovery(first, second, web, mounts.root));
  const restored = await phase('session restore', () => restoreSession(first, second, web, mounts));
  await phase('narrow touch layout', () => narrowTouchLayout(restored, web, mounts));
  process.stdout.write(`FOLDER_SHORTCUTS_RESULT ${JSON.stringify({ phases, rendererErrors, unexpectedEagleCalls })}\n`);
}

run().then(() => 0, error => {
  console.error(error.stack || error);
  console.error(JSON.stringify({ rendererErrors, unexpectedEagleCalls }));
  return 1;
}).then(async exitCode => {
  stopHost();
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  await server?.stop().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
  app.exit(exitCode || 0);
}).catch(error => { console.error(error); app.exit(1); });
