'use strict';

const { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, protocol } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const { loadMain } = require('./main-data-harness.cjs');
const { createWebServer } = require('../lib/web-server');
const { tempUserData } = require('./temp-userdata.cjs');

const source = path.resolve(__dirname, '..');
const profile = fs.realpathSync(tempUserData('eaglemv-fms-e2e-'));
app.setPath('userData', profile);
app.setPath('cache', path.join(profile, 'cache'));
app.commandLine.appendSwitch('no-proxy-server');
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([
  { scheme: 'eaglemv', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
]);

const libraryPath = path.join(profile, 'MultiSelect.library');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const folder = (id, name, children = [], extra = {}) => ({ id, name, children, modificationTime: 1700000000000, ...extra });
const makeTree = () => [
  folder('box', 'BoxParent', [
    folder('f1', 'Alpha', [], { modificationTime: 1700000003000 }),
    folder('f2', 'Bravo', [], { modificationTime: 1700000002000 }),
    folder('locked', 'Secret', [], { password: 'pw' }),
    folder('f3', 'Charlie', [folder('f3c', 'CharlieChild')], { modificationTime: 1700000001000 }),
    folder('f4', 'Delta', [], { modificationTime: 1700000004000 })
  ]),
  folder('dest', 'DestParent', [folder('d1', 'DestChild')]),
  folder('searchBoxA', 'MatchGroupA', [folder('hit1', 'Needle One')]),
  folder('searchBoxB', 'MatchGroupB', [folder('hit2', 'Needle Two')]),
  folder('src1', 'SourceOne'),
  folder('src2', 'SourceTwo'),
  folder('goneTarget', 'TempGone'),
  folder('goneSide1', 'GoneSide1'),
  folder('goneSide2', 'GoneSide2'),
  folder('remoteHolder', 'RemoteHolder', [
    folder('r1', 'RemOne'),
    folder('r2', 'RemTwo'),
    folder('r3', 'RemThree')
  ])
];

const asset = (id, name, folders) => ({ id, name, folders, ext: 'png', width: 80, height: 80, size: 100, tags: [], modificationTime: 1700000000000 });
const allFolders = nodes => nodes.flatMap(entry => [entry, ...allFolders(entry.children)]);

const stateData = {
  folders: makeTree(),
  items: [
    asset('a1', 'Asset One', ['box']),
    asset('a2', 'Asset Two', ['box']),
    asset('a3', 'Box Asset', ['f1']),
    asset('a4', 'Charlie Asset', ['f3'])
  ]
};

const phases = [];
const rendererErrors = [];
const unexpectedEagleCalls = [];
const eagleWrites = [];
const installedIPC = new Map();
const monitors = new WeakMap();
const confirms = [];
const observedWindows = [];
let host;
let server;
const mediaFile = { status: 200, path: path.join(profile, 'pixel.png') };
fs.writeFileSync(mediaFile.path, png);

function locateFolder(nodes, id, parent = null) {
  for (let i = 0; i < (nodes || []).length; i += 1) {
    if (nodes[i].id === id) return { folder: nodes[i], siblings: nodes, index: i, parent };
    const hit = locateFolder(nodes[i].children || [], id, nodes[i].id);
    if (hit) return hit;
  }
  return null;
}

function buildFolderMappings(nodes, parent = null, map = {}) {
  for (const node of nodes || []) {
    node.parent = parent;
    map[node.id] = node;
    buildFolderMappings(node.children || [], node.id, map);
  }
  return map;
}

function eagleRequest(endpoint, { body = {} } = {}) {
  const { pathname, searchParams } = new URL(endpoint, 'http://fixture.invalid');
  const { folders, items } = stateData;
  const tree = allFolders(folders);
  switch (pathname) {
    case '/api/v2/app/info': return { version: '4.fixture' };
    case '/api/v2/library/info': return { path: libraryPath, name: '多选测试库' };
    case '/api/library/history': return [libraryPath];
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
      const results = items.filter(item => (!id || item.id === id)
        && (!body.ids || body.ids.includes(item.id))
        && (!body.folders || body.folders.some(parent => item.folders.includes(parent)))
        && (!body.query || item.name.toLowerCase().includes(String(body.query).toLowerCase())));
      const offset = body.offset || 0;
      return { data: structuredClone(results.slice(offset, offset + (body.limit || 1000))), total: results.length };
    }
    case '/api/folder/rename': {
      eagleWrites.push({ endpoint: pathname, ...structuredClone(body) });
      const hit = locateFolder(folders, body.folderId);
      if (hit) hit.folder.name = body.newName;
      return structuredClone(hit?.folder || {});
    }
    case '/api/v2/folder/update': {
      eagleWrites.push({ endpoint: pathname, ...structuredClone(body) });
      const hit = locateFolder(folders, body.id);
      assert.ok(hit, `missing folder ${body.id}`);
      if (body.iconColor !== undefined) hit.folder.iconColor = body.iconColor;
      if (body.parent !== undefined && body.parent !== hit.parent) {
        hit.siblings.splice(hit.index, 1);
        const destList = body.parent === null ? folders : locateFolder(folders, body.parent)?.folder.children;
        assert.ok(destList, `missing dest parent ${body.parent}`);
        destList.push(hit.folder);
      }
      return structuredClone(hit.folder);
    }
    case '/api/script/inject': {
      const script = String(body.script || '');
      if (script.includes('removeFolder')) {
        const mappings = buildFolderMappings(folders);
        let removedId = null;
        const removeFolder = function (targetFolder, params) {
          /* dialog.removeFolder.desc input:'checkbox' checkOperationSafety2(folder.descendantImageCount params.isDeleteImages=(result==1) removeFolder(folder,params) */
          removedId = targetFolder.id;
          eagleWrites.push({ endpoint: '/api/script/inject:removeFolder', id: targetFolder.id, isDeleteImages: Boolean(params.isDeleteImages) });
          const loc = locateFolder(folders, targetFolder.id);
          if (loc) loc.siblings.splice(loc.index, 1);
          delete mappings[targetFolder.id];
        };
        const $bodyScope = { libraryPath, folders, folderMappings: mappings, currentFolder: null, removeFolder, $root: {} };
        const swal = () => Promise.resolve(1);
        runInNewContext(script, { $bodyScope, window: { swal }, setInterval, clearInterval }, { timeout: 1000 });
        assert.ok(removedId, 'removeFolder script did not delete folder');
        return true;
      }
      if (script.includes('saveFolder')) {
        eagleWrites.push({ endpoint: '/api/script/inject:nativeSync' });
        const mappings = buildFolderMappings(folders);
        const $bodyScope = {
          libraryPath, folders, folderMappings: mappings, itemMappings: {},
          saveFolder() {}, resetFolderCover() {}, calculateImageBinding() {}, updateSidebarList() {}
        };
        assert.equal(runInNewContext(script, { $bodyScope }, { timeout: 1000 }), true);
        return true;
      }
      break;
    }
  }
  unexpectedEagleCalls.push(endpoint);
  throw new Error(`Unexpected Eagle API call: ${endpoint}`);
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
      const decision = confirms.shift();
      if (decision === undefined) record(`unexpected ${params.type}: ${params.message}`);
      debug.sendCommand('Page.handleJavaScriptDialog', { accept: decision === true }).catch(record);
    }
  });
  await debug.sendCommand('Runtime.enable');
  await debug.sendCommand('Page.enable');
}

class HiddenWindow extends BrowserWindow {
  constructor(options) {
    super({ ...options, show: false, webPreferences: { ...options.webPreferences, backgroundThrottling: false } });
    observedWindows.push(this);
    monitors.set(this, super.loadURL('about:blank').then(() => monitor(this, `desktop ${observedWindows.length}`)));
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
      ipcMain.handle(channel, async (event, ...args) => (
        channel === 'window:focus' ? true : handler(event, ...args)
      ));
      installedIPC.set(channel, () => ipcMain.removeHandler(channel));
    },
    on(channel, listener) {
      ipcMain.on(channel, listener);
      installedIPC.set(channel, () => ipcMain.removeListener(channel, listener));
    }
  };
  host = loadMain(profile, { clipboard, BrowserWindow: HiddenWindow, ipcMain: fixtureIPC, Menu,
    dialog: { showMessageBox: async () => ({ response: 1 }), showMessageBoxSync: () => 1 },
    net: { fetch: async () => new Response(null) }
  });
  host.client.request = async (...args) => eagleRequest(...args);
  host.setupMenu();
}

async function startCompactWeb() {
  const accessKey = 'ABCD-EFGH-JKMN-PQRS';
  server = createWebServer({
    srcDir: path.join(source, 'src'),
    accessKey,
    invoke: (method, args, sender) => host.invokeWebRPC(method, args, sender),
    resolveMediaPath: async () => mediaFile
  });
  host.setWebServer(server);
  const { port } = await server.start(0, '127.0.0.1');
  const site = `http://127.0.0.1:${port}`;
  const login = await fetch(`${site}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: accessKey })
  });
  const [name, value] = login.headers.get('set-cookie').split(';')[0].split('=');
  const web = new BrowserWindow({ show: false, width: 420, height: 780, useContentSize: true,
    webPreferences: { partition: 'fms-compact-web', backgroundThrottling: false } });
  observedWindows.push(web);
  await web.webContents.session.cookies.set({ url: site, name, value, httpOnly: true, sameSite: 'lax' });
  await web.loadURL('about:blank');
  await monitor(web, 'compact web');
  await web.loadURL(site);
  await until('compact web ready', () => page(web, () => Boolean(document.querySelector('#gridScroller') && state.connected)), 12000);
  return web;
}

const page = async (win, fn, ...args) => {
  const res = await win.webContents.executeJavaScript(`((async () => {
    try { return { ok: true, value: await (${fn})(...${JSON.stringify(args)}) }; }
    catch (err) { return { ok: false, stack: err?.stack || String(err) }; }
  })())`, true);
  if (!res?.ok) throw new Error(`Page script error after phases [${phases.join(', ')}]: ${res?.stack}`);
  return res.value;
};
async function until(label, check, timeout = 7000) {
  const deadline = Date.now() + timeout;
  do {
    assert.deepEqual(rendererErrors, [], label);
    const result = await check();
    if (result) return result;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}
const ready = win => until('renderer ready', () => page(win, () => Boolean(
  document.querySelector('#folderTree [data-folder-node-id="box"]')
    && document.querySelector('#toast').textContent.includes('已连接 Eagle'))), 12000);
const snapshot = win => page(win, lib => window.eagleMV.getFolderShortcuts({ libraryPath: lib }), libraryPath);

(async () => {
  await app.whenReady();
  startHost();
  await host.hub.connect({ notify: true });
  const win = host.createWindow();
  await ready(win);
  const win2 = host.createWindow();
  await until('win2 ready', () => page(win2, () => Boolean(
    document.querySelector('#folderTree [data-folder-node-id="box"]') && state.folderShortcuts.snapshot)), 12000);
  await until('shortcuts loaded', () => page(win, () => Boolean(state.folderShortcuts.snapshot)));
  await page(win, () => navigate({ kind: 'folder', id: 'box' }));
  await until('box rendered', () => page(win, () => state.currentView.id === 'box' && Boolean(document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]'))));

  // 1. Grid click, Cmd toggle, Shift range, locked guard, broken shortcut allowed
  const s1 = await page(win, lib => window.eagleMV.createFolderShortcuts({
    libraryPath: lib, revision: state.folderShortcuts.snapshot.revision, parentId: 'box', targetFolderIds: ['src1', 'src2']
  }), libraryPath);
  assert.equal(s1.ok, true, 'seed s1 failed: ' + JSON.stringify(s1));
  const brokenSeed = await page(win, (lib, rev) => window.eagleMV.createFolderShortcuts({
    libraryPath: lib, revision: rev, parentId: 'box', targetFolderIds: ['goneTarget']
  }), libraryPath, s1.revision);
  assert.equal(brokenSeed.ok, true, 'seed broken failed: ' + JSON.stringify(brokenSeed));
  const brokenScId = brokenSeed.affected[0].id;
  const gLoc = locateFolder(stateData.folders, 'goneTarget');
  gLoc.siblings.splice(gLoc.index, 1);
  await host.hub.connect({ notify: true });
  await until('box shortcut cards rendered', () => page(win, sid => Boolean(
    document.querySelector(`.folder-card[data-shortcut-id="${sid}"].folder-shortcut-unavailable`)), brokenScId));

  const p1Res = await page(win, async (bId) => {
    const assert = (v, m) => { if (!v) throw new Error(m); };
    const card = id => document.querySelector(`#itemGrid .folder-card[data-folder-instance-key="${id}"]`);
    const clickCard = (id, init = {}) => card(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    const selectedKeys = () => [...document.querySelectorAll('#itemGrid .folder-card.selected')].map(n => n.dataset.folderInstanceKey);

    clickCard('folder:f1');
    assert(JSON.stringify(selectedKeys()) === '["folder:f1"]', 'plain click failed');
    clickCard('folder:f3', { metaKey: true });
    assert(JSON.stringify(selectedKeys()) === '["folder:f1","folder:f3"]', 'Cmd click failed');
    // Cmd click locked -> refused cleanly, previous stays
    clickCard('folder:locked', { metaKey: true });
    assert(JSON.stringify(selectedKeys()) === '["folder:f1","folder:f3"]', 'locked Cmd click leaked');
    assert(document.querySelector('#toast').textContent.includes('已加密'), 'locked toast missing');
    // Shift backward/forward from f1 -> skips locked, selects f1, f2, f3, f4
    clickCard('folder:f1');
    clickCard('folder:f4', { shiftKey: true });
    const withSkippedLock = selectedKeys();
    assert(!withSkippedLock.includes('folder:locked'), 'locked joined Shift range');
    assert(JSON.stringify(withSkippedLock) === '["folder:f1","folder:f2","folder:f3","folder:f4"]', 'Shift range failed: ' + withSkippedLock);
    // Shift on already-selected card drops it
    clickCard('folder:f2', { shiftKey: true });
    assert(JSON.stringify(selectedKeys()) === '["folder:f1","folder:f3","folder:f4"]', 'Shift on selected did not drop: ' + selectedKeys());
    // Broken shortcut included in multi-select
    clickCard(`shortcut:${bId}`, { metaKey: true });
    assert(selectedKeys().includes(`shortcut:${bId}`), 'broken shortcut refused in multi-select');
    return true;
  }, brokenScId).catch(e => { throw e; });
  assert.ok(p1Res);
  phases.push('clicks and locked guards');

  // 2. Mutual exclusion & keys (selectItem, Cmd+A, Enter 1 vs 2+, Esc, blank click)
  await page(win, () => {
    const assert = (v, m) => { if (!v) throw new Error(m); };
    const card = id => document.querySelector(`#itemGrid .folder-card[data-folder-instance-key="${id}"]`);
    const itemCard = id => document.querySelector(`#itemGrid .item-card[data-id="${id}"]`);
    const selectedKeys = () => [...document.querySelectorAll('#itemGrid .folder-card.selected')].map(n => n.dataset.folderInstanceKey);

    card('folder:f1').click();
    card('folder:f2').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    assert(selectedKeys().length === 2, 'should have 2 cards');
    // Enter on 2+ cards must NOT navigate away from box
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert(state.currentView.id === 'box', 'Enter on multi-select navigated away');
    // Clicking an item clears folder cards
    itemCard('a1').click();
    assert(selectedKeys().length === 0 && state.selected.has('a1'), 'item click did not clear folder cards');
    // Cmd-click folder clears items
    card('folder:f1').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    assert(state.selected.size === 0 && selectedKeys().length === 1, 'folder click did not clear items');
    // Cmd+A clears folder cards
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true }));
    assert(selectedKeys().length === 0 && state.selected.size >= 2, 'Cmd+A did not clear folder cards');
    // Esc clears folder cards
    card('folder:f1').click();
    card('folder:f2').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert(selectedKeys().length === 0, 'Esc did not clear folder cards');
    // Blank pointer click clears folder cards
    card('folder:f1').click();
    card('folder:f2').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const scroller = document.querySelector('#gridScroller');
    const box = scroller.getBoundingClientRect();
    const pt = { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: box.right - 20, clientY: box.bottom - 20 };
    scroller.dispatchEvent(new PointerEvent('pointerdown', pt));
    scroller.dispatchEvent(new PointerEvent('pointerup', pt));
    assert(selectedKeys().length === 0, 'blank click did not clear folder cards');
    // Marquee cancel restores prior multi-selected folder cards
    card('folder:f1').click();
    card('folder:f2').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    scroller.dispatchEvent(new PointerEvent('pointerdown', pt));
    scroller.dispatchEvent(new PointerEvent('pointermove', { ...pt, clientX: box.left + 20, clientY: box.top + 20 }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert(selectedKeys().length === 2 && selectedKeys().includes('folder:f1') && selectedKeys().includes('folder:f2'),
      'marquee Esc cancel did not restore prior folder card multi-selection');
    // Enter on single card enters folder
    card('folder:f3').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert(state.currentView.id === 'f3', 'Enter on single card did not enter folder');
  });
  await until('back to box', () => page(win, () => navigate({ kind: 'folder', id: 'box' }) && state.currentView.id === 'box'));
  phases.push('mutual exclusion and keys');

  // 3. Sorted folder cards & cross-parent search results Shift order + per-folder baseParentIds
  await page(win, () => {
    setFolderCardSortEnabled(true);
    state.sort = 'name';
    state.sortDir = 'desc';
    renderGrid({ preserveScroll: false });
    const cards = [...document.querySelectorAll('#itemGrid .folder-card[data-folder-node-id]')].map(n => n.dataset.folderNodeId);
    // In name desc: locked(Secret), f4(Delta), f3(Charlie), f2(Bravo), f1(Alpha)
    const f4 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f4"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    f4.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    const sel = [...document.querySelectorAll('#itemGrid .folder-card.selected')].map(n => n.dataset.folderNodeId);
    if (JSON.stringify(sel) !== JSON.stringify(['f4', 'f3', 'f2'])) throw new Error('sorted Shift order mismatch: ' + sel.join(','));
    setFolderCardSortEnabled(false);
    state.sort = 'default';
    state.sortDir = 'auto';
  });
  await page(win, () => navigate({ kind: 'root' }));
  await until('root rendered', () => page(win, () => Boolean(document.querySelector('#itemGrid .folder-card[data-folder-node-id="searchBoxA"]'))));
  await page(win, () => {
    const search = document.querySelector('#searchInput');
    search.value = 'Needle';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await until('search folder cards rendered', () => page(win, () => Boolean(
    document.querySelector('#itemGrid .folder-card[data-folder-node-id="hit1"]')
      && document.querySelector('#itemGrid .folder-card[data-folder-node-id="hit2"]'))));
  await page(win, () => {
    const h1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="hit1"]');
    const h2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="hit2"]');
    h1.click();
    h2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    const dt = new DataTransfer();
    h1.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const payload = JSON.parse(dt.getData(window.EagleMVDragDrop.FOLDER_TYPE));
    if (JSON.stringify(payload.ids) !== '["hit1","hit2"]' || JSON.stringify(payload.baseParentIds) !== '["searchBoxA","searchBoxB"]') {
      throw new Error('unexpected cross-parent search drag payload: ' + JSON.stringify(payload));
    }
    document.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const search = document.querySelector('#searchInput');
    search.value = 'Charlie';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await until('ancestor and descendant search cards rendered', () => page(win, () => Boolean(
    document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]')
      && document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3c"]'))));
  await page(win, () => {
    const f3 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]');
    const f3c = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3c"]');
    f3.click();
    f3c.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const dt = new DataTransfer();
    f3c.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const payload = JSON.parse(dt.getData(window.EagleMVDragDrop.FOLDER_TYPE));
    if (payload.id !== 'f3' || payload.ids || payload.baseParentId !== 'box') {
      throw new Error('dragging descendant of selected ancestor did not promote outer ancestor: ' + JSON.stringify(payload));
    }
    document.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const search = document.querySelector('#searchInput');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page(win, () => navigate({ kind: 'folder', id: 'box' }));
  await until('box view back', () => page(win, () => state.currentView.id === 'box' && Boolean(document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]'))));
  phases.push('sorted and search order');

  // 4. Inspector multi-folder summary + narrow selection bar + right-click switching rules
  await page(win, async () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f3 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]');
    const f4 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f4"]');
    f1.click();
    f3.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    if (document.querySelector('#categoryName').value !== '已选定 2 个文件夹') {
      throw new Error('bad inspector title: ' + document.querySelector('#categoryName').value);
    }
    // Unselected card right-click resets to single menu
    f4.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    if (state.selectedFolderCards.size !== 1 || !state.selectedFolderCards.has('f4') || state.contextMenu.kind !== 'folder') {
      throw new Error('right-clicking unselected card did not narrow selection');
    }
    hideContextMenu();
    // Selected card right-click & Shift+F10 keyboard menu + ArrowDown navigation
    f1.click();
    f3.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    f1.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    if (state.contextMenu.kind !== 'folder-cards' || state.selectedFolderCards.size !== 2) {
      throw new Error('right-clicking selected card did not open folder-cards menu');
    }
    hideContextMenu();
    // Unselected focused card + Shift+F10 keeps focus inside context menu across animation frames
    f4.focus();
    f4.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const rows = [...document.querySelectorAll('#contextMenu [data-context-action]:not(.disabled)')];
    if (state.contextMenu.kind !== 'folder' || !state.selectedFolderCards.has('f4') || rows.length < 2 || document.activeElement !== rows[0]) {
      throw new Error('keyboard Shift+F10 on unselected card lost focus across frames');
    }
    rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    if (document.activeElement !== rows[1]) throw new Error('ArrowDown did not advance focus in folder menu');
    hideContextMenu();
    // Selected card keyboard Shift+F10 -> multi-folder menu
    f1.click();
    f3.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    f1.focus();
    f1.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const multiRows = [...document.querySelectorAll('#contextMenu [data-context-action]:not(.disabled)')];
    if (state.contextMenu.kind !== 'folder-cards' || multiRows.length < 2 || document.activeElement !== multiRows[0]) {
      throw new Error('keyboard Shift+F10 did not focus first multi-folder menu item');
    }
    multiRows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    if (document.activeElement !== multiRows[1]) throw new Error('ArrowDown did not advance focus in folder-cards menu');
    hideContextMenu();
  });
  const compactWeb = await startCompactWeb();
  await page(compactWeb, () => navigate({ kind: 'folder', id: 'box' }));
  await until('compact web box cards rendered', () => page(compactWeb, () => Boolean(
    document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]')
      && document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]'))));
  await page(compactWeb, () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f3 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]');
    f1.click();
    if (!document.querySelector('#selectionBar').classList.contains('hidden')) {
      throw new Error('compact selection bar appeared unexpectedly for single folder card');
    }
    // Touch long-press adds second folder card cleanly without needing modifier keys
    triggerTouchLongPress(f3, state.activePaneId, { x: 100, y: 120 });
    if (state.selectedFolderCards.size !== 2) throw new Error('touch long-press did not add second folder card');
  });
  await until('compact selection bar visible for multi-folder', () => page(compactWeb, () => (
    !document.querySelector('#selectionBar').classList.contains('hidden')
      && document.querySelector('#selectionBarTitle').textContent.includes('已选 2 个文件夹')
  )));
  await page(compactWeb, () => {
    document.querySelector('#selectionBarClear').click();
    if (state.selectedFolderCards.size !== 0) throw new Error('selectionBarClear did not clear folders');
  });
  phases.push('inspector and compact bar');

  // 5. Real batch menus (创建快捷方式到…, Cmd+C/V + Undo, color, batch rename, move dialog, batch delete staying in box, batch drag reorder & move)
  await page(win, async () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    f1.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    f1.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    document.querySelector('#contextMenu [data-context-action="create-folder-shortcut"]').click();
  });
  await until('picker open for multi real', () => page(win, () => document.querySelector('#folderShortcutPicker').open
    && document.querySelector('#folderShortcutPickerEndpoint').textContent === '已选 2 个文件夹'));
  await page(win, () => {
    document.querySelector('#folderShortcutPickerRows [data-shortcut-choice="dest"]').click();
    document.querySelector('#folderShortcutPickerConfirm').click();
  });
  await until('2 shortcuts created in dest', async () => {
    const snap = await snapshot(win);
    return snap.shortcuts.filter(s => s.parentId === 'dest' && ['f1', 'f2'].includes(s.targetFolderId)).length === 2;
  });

  // Batch copy shortcut via Cmd+C and paste into searchBoxA then Undo
  await page(win, () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    f1.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
  });
  await until('clipboard marker written for batch', () => clipboard.readText().startsWith('eaglemv-folder-shortcut:v1:'));
  const clipSnapBefore = await snapshot(win);
  await page(win, () => navigate({ kind: 'folder', id: 'searchBoxA' }));
  await until('in searchBoxA', () => page(win, () => state.currentView.id === 'searchBoxA'));
  await page(win, () => {
    document.querySelector('#gridScroller').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 250, clientY: 250 }));
    document.querySelector('#contextMenu [data-context-action="paste-folder-shortcut"]').click();
  });
  await until('2 pasted shortcuts in searchBoxA', async () => (await snapshot(win)).shortcuts.filter(s => s.parentId === 'searchBoxA').length === 2);
  await page(win, () => {
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }));
  });
  await until('undo removed batch pasted shortcuts', async () => (await snapshot(win)).revision > clipSnapBefore.revision
    && (await snapshot(win)).shortcuts.filter(s => s.parentId === 'searchBoxA').length === 0);
  await page(win, () => navigate({ kind: 'folder', id: 'box' }));
  await until('back in box for reorder/edit', () => page(win, () => state.currentView.id === 'box' && Boolean(document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]'))));

  // Batch drag reorder f1, f2 after f4
  await page(win, () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    const f4 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f4"]');
    f1.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const dt = new DataTransfer();
    f1.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const r = f4.getBoundingClientRect();
    const pt = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.right - 2, clientY: r.top + r.height / 2 };
    f4.dispatchEvent(new DragEvent('dragover', pt));
    f4.dispatchEvent(new DragEvent('drop', pt));
  });
  await until('f1 & f2 reordered after f4 in Eagle', () => {
    const boxIds = locateFolder(stateData.folders, 'box').folder.children.map(f => f.id);
    return boxIds.indexOf('f4') < boxIds.indexOf('f1') && boxIds.indexOf('f1') < boxIds.indexOf('f2');
  });

  // Batch color + Cmd+R batch rename
  await page(win, () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    f1.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    f1.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    document.querySelector('#contextMenu [data-context-action="set-folders-color"][data-context-payload*="red"]').click();
  });
  await until('colors updated on f1 and f2', () => (
    locateFolder(stateData.folders, 'f1').folder.iconColor === 'red'
      && locateFolder(stateData.folders, 'f2').folder.iconColor === 'red'
  ));
  await page(win, () => {
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true, cancelable: true }));
  });
  await until('batch rename dialog open from grid cards', () => page(win, () => Boolean(document.querySelector('dialog.batch-rename-dialog[open]'))));
  await page(win, () => {
    const dlg = document.querySelector('dialog.batch-rename-dialog');
    const input = dlg.querySelector('input');
    input.value = 'GridRenamed-%N';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    dlg.querySelector('[data-feature-submit]').click();
  });
  await until('f1 and f2 renamed in Eagle', () => locateFolder(stateData.folders, 'f1').folder.name.startsWith('GridRenamed-')
    && locateFolder(stateData.folders, 'f2').folder.name.startsWith('GridRenamed-'));

  // Batch drag reparent [f1, f2] onto DestParent tree row -> and batch delete [f1, f2] inside DestParent staying in DestParent!
  await page(win, () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    const destRow = document.querySelector('#folderTree .folder-row[data-folder-node-id="dest"]');
    f1.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const dt = new DataTransfer();
    f1.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const r = destRow.getBoundingClientRect();
    const pt = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + r.height / 2 };
    destRow.dispatchEvent(new DragEvent('dragover', pt));
    destRow.dispatchEvent(new DragEvent('drop', pt));
  });
  await until('f1 & f2 moved into dest in Eagle', () => {
    const children = locateFolder(stateData.folders, 'dest').folder.children.map(f => f.id);
    return children.includes('f1') && children.includes('f2');
  });
  await page(win, () => navigate({ kind: 'folder', id: 'dest' }));
  await until('dest shows moved folders', () => page(win, () => Boolean(
    document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]')
      && document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]'))));
  confirms.push(true);
  await page(win, () => {
    const f1 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f1"]');
    const f2 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f2"]');
    f1.click();
    f2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    f1.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    document.querySelector('#contextMenu [data-context-action="remove-folder-nodes"]').click();
  });
  await until('trash dialog for 2 folders', () => page(win, () => !document.querySelector('#trashDialog').classList.contains('hidden')));
  await page(win, () => document.querySelector('#trashDeleteButton').click());
  await until('f1 and f2 deleted while staying in dest', () => (
    !locateFolder(stateData.folders, 'f1') && !locateFolder(stateData.folders, 'f2')
  ) && page(win, () => state.currentView.id === 'dest' && !state.selectedFolderCards.size));
  phases.push('real batch menus and drag');

  // 6. Pure shortcut multi-select in grid (active + broken -> batch remove; 2 active -> drag move together + live broadcast to win2 & LAN web)
  await page(win2, () => navigate({ kind: 'folder', id: 'dest' }));
  await page(compactWeb, () => navigate({ kind: 'folder', id: 'dest' }));
  await until('win2 and compactWeb open dest before broadcast', async () => (
    await page(win2, () => state.currentView.id === 'dest')
      && await page(compactWeb, () => state.currentView.id === 'dest')
  ));
  await page(win, () => navigate({ kind: 'folder', id: 'box' }));
  await until('in box with 2 active shortcuts + 1 broken', () => page(win, sid => Boolean(
    document.querySelector(`.folder-card[data-shortcut-id="${sid}"]`)
      && document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]:not(.folder-shortcut-unavailable)').length === 2), brokenScId));
  await page(win, async () => {
    const activeCards = [...document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]:not(.folder-shortcut-unavailable)')];
    activeCards[0].click();
    activeCards[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    activeCards[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    if (!document.querySelector('#contextMenu [data-context-action="remove-folder-shortcuts"]')) {
      throw new Error('missing batch shortcut remove menu item');
    }
    hideContextMenu();
    // Batch drag active shortcuts onto dest tree row
    const destRow = document.querySelector('#folderTree .folder-row[data-folder-node-id="dest"]');
    const dt = new DataTransfer();
    activeCards[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const r = destRow.getBoundingClientRect();
    const pt = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + r.height / 2 };
    destRow.dispatchEvent(new DragEvent('dragover', pt));
    destRow.dispatchEvent(new DragEvent('drop', pt));
  });
  await until('both active shortcuts moved together into dest and synced live to win2 & LAN web', async () => (
    (await page(win2, () => document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]:not(.folder-shortcut-unavailable)').length === 2))
      && (await page(compactWeb, () => document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]:not(.folder-shortcut-unavailable)').length === 2))
  ));

  // Batch remove active shortcuts in dest + broken shortcut in box via Delete/Cmd+Backspace
  await page(win, () => navigate({ kind: 'folder', id: 'dest' }));
  await until('dest shows 2 active shortcut cards', () => page(win, () =>
    document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]:not(.folder-shortcut-unavailable)').length === 2));
  const writesBeforeShortcutDelete = eagleWrites.length;
  await page(win, () => {
    const scs = [...document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]:not(.folder-shortcut-unavailable)')];
    scs[0].click();
    scs[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }));
  });
  await until('dest shortcuts removed atomically', async () => (
    (await snapshot(win)).shortcuts.filter(s => s.parentId === 'dest' && ['src1', 'src2'].includes(s.targetFolderId)).length === 0
  ));
  assert.equal(eagleWrites.length, writesBeforeShortcutDelete, 'shortcut batch removal must never write to Eagle');
  phases.push('shortcut batch ops and drag');

  // 7. Mixed real + shortcut multi-select blocks Eagle delete & drag safely
  await page(win, () => navigate({ kind: 'folder', id: 'box' }));
  await until('box ready for mixed check', () => page(win, sid => Boolean(
    document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]')
      && document.querySelector(`.folder-card[data-shortcut-id="${sid}"]`)), brokenScId));
  const writesBeforeMixed = eagleWrites.length;
  await page(win, sid => {
    const f3 = document.querySelector('#itemGrid .folder-card[data-folder-node-id="f3"]');
    const sc = document.querySelector(`#itemGrid .folder-card[data-shortcut-id="${sid}"]`);
    f3.click();
    sc.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    f3.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
    if (document.querySelector('#contextMenu [data-context-action="remove-folder-nodes"]')) {
      throw new Error('mixed menu exposed Eagle delete');
    }
    if (!document.querySelector('#contextMenu').textContent.includes('请分别选择真实文件夹或快捷方式')) {
      throw new Error('mixed menu missing safety note');
    }
    hideContextMenu();
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }));
    const dt = new DataTransfer();
    f3.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    if (dt.types.length > 0) throw new Error('mixed drag started unexpectedly');
  }, brokenScId);
  assert.equal(eagleWrites.length, writesBeforeMixed, 'mixed selection must not trigger Eagle writes');
  // Clean broken shortcut individually now
  await page(win, sid => {
    document.querySelector(`.folder-card[data-shortcut-id="${sid}"]`).click();
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
  }, brokenScId);
  await until('broken shortcut removed', async () => !(await snapshot(win)).shortcuts.some(s => s.id === brokenScId));

  // Duplicate-target shortcut drag rejection in search results
  await page(win, async lib => {
    const rev1 = state.folderShortcuts.snapshot.revision;
    await window.eagleMV.createFolderShortcuts({ libraryPath: lib, revision: rev1, parentId: 'box', targetFolderIds: ['src1'] });
    const rev2 = state.folderShortcuts.snapshot.revision;
    await window.eagleMV.createFolderShortcuts({ libraryPath: lib, revision: rev2, parentId: 'dest', targetFolderIds: ['src1'] });
  }, libraryPath);
  await page(win, () => navigate({ kind: 'root' }));
  await until('root ready for dup search', () => page(win, () => state.currentView.kind === 'root'));
  await page(win, () => {
    const search = document.querySelector('#searchInput');
    search.value = 'SourceOne';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await until('duplicate target shortcuts rendered in search', () => page(win, () =>
    document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]').length === 2));
  await page(win, () => {
    const dupCards = [...document.querySelectorAll('#itemGrid .folder-card[data-shortcut-id]')];
    dupCards[0].click();
    dupCards[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const dt = new DataTransfer();
    dupCards[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const targetRow = document.querySelector('#folderTree .folder-row[data-folder-node-id="searchBoxB"]');
    const r = targetRow.getBoundingClientRect();
    targetRow.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + r.height / 2 }));
    targetRow.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + r.height / 2 }));
    document.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const search = document.querySelector('#searchInput');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await until('duplicate target collision notice shown and shortcuts unmoved', () => page(win, () =>
    document.querySelector('#toast')?.textContent.includes('所选快捷方式指向同一原文件夹，不能放到同一位置')
      && !state.folderShortcuts.snapshot.shortcuts.some(s => s.parentId === 'searchBoxB')));
  await page(win, async lib => {
    const ids = state.folderShortcuts.snapshot.shortcuts
      .filter(s => s.targetFolderId === 'src1' && ['box', 'dest'].includes(s.parentId)).map(s => s.id);
    if (ids.length) {
      await window.eagleMV.removeFolderShortcuts({
        libraryPath: lib, revision: state.folderShortcuts.snapshot.revision, shortcutIds: ids
      });
    }
  }, libraryPath);
  phases.push('mixed selection guards');

  // 8. Sidebar multi-select parity: Cmd+R batch rename on real folders, multi-shortcut menu + batch remove,
  //    broken-shortcut multi-select + focus-independent Cmd+Backspace, and mixed sidebar Cmd+R guard.
  await page(win, () => navigate({ kind: 'folder', id: 'box' }));
  await until('box active for sidebar parity', () => page(win, () => state.currentView.id === 'box'));
  await page(win, async lib => {
    await window.eagleMV.createFolderShortcuts({
      libraryPath: lib, revision: state.folderShortcuts.snapshot.revision, parentId: 'box', targetFolderIds: ['src1', 'src2']
    });
  }, libraryPath);
  await until('2 sidebar shortcuts mounted under box', () => page(win, () => {
    const toggle = document.querySelector('#folderTree [data-toggle-folder="box"]');
    if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();
    return document.querySelectorAll('#folderTree [data-shortcut-id]').length >= 2;
  }));
  await page(win, () => {
    const row = i => document.querySelectorAll('#folderTree [data-shortcut-id]')[i];
    row(0).click();
    row(1).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    row(0).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 200 }));
    const btn = document.querySelector('#contextMenu [data-context-action="remove-folder-shortcuts"]');
    if (!btn) throw new Error('sidebar multi-shortcut menu missing batch remove');
    btn.click();
  });
  await until('sidebar batch shortcuts removed', async () => (
    (await snapshot(win)).shortcuts.filter(s => s.parentId === 'box').length === 0
  ));
  // Sidebar broken shortcuts: Cmd-select both, inspect batch menu, focus #gridScroller, remove via Cmd+Backspace
  await page(win, async lib => {
    await window.eagleMV.createFolderShortcuts({
      libraryPath: lib, revision: state.folderShortcuts.snapshot.revision, parentId: 'box', targetFolderIds: ['goneSide1', 'goneSide2']
    });
  }, libraryPath);
  for (const id of ['goneSide1', 'goneSide2']) {
    const loc = locateFolder(stateData.folders, id);
    if (loc) loc.siblings.splice(loc.index, 1);
  }
  await host.hub.connect({ notify: true });
  await until('2 broken shortcuts mounted in sidebar under box', () => page(win, () => Boolean(
    document.querySelector('#folderTree .folder-row.folder-shortcut-unavailable[data-target-folder-id="goneSide1"]')
      && document.querySelector('#folderTree .folder-row.folder-shortcut-unavailable[data-target-folder-id="goneSide2"]'))));
  const writesBeforeBrokenSidebar = eagleWrites.length;
  await page(win, () => {
    const brokenRow = targetId => document.querySelector(
      `#folderTree .folder-row.folder-shortcut-unavailable[data-target-folder-id="${targetId}"]`
    );
    brokenRow('goneSide1').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    brokenRow('goneSide2').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const rows = [brokenRow('goneSide1'), brokenRow('goneSide2')];
    if (!rows.every(r => r.classList.contains('active'))) throw new Error('broken sidebar rows not highlighted active');
    // Mixing with real folder box blocks drag & move-current-folder & Cmd+R; then toggling box back leaves pure broken shortcuts
    const boxBtn = () => document.querySelector('#folderTree .folder-row[data-folder-node-id="box"]');
    boxBtn().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    document.body.focus();
    const mixedDt = new DataTransfer();
    boxBtn().dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: mixedDt }));
    if (mixedDt.types.length > 0) throw new Error('mixed sidebar real+broken drag leaked payload');
    runMenuCommand({ command: 'move-current-folder' });
    if (document.querySelector('.feature-dialog[open]')) throw new Error('mixed sidebar move-current-folder opened move dialog');
    // Cmd+R while mixed must NOT open rename dialog
    renameSelection();
    if (document.querySelector('dialog[open]')) throw new Error('mixed sidebar Cmd+R opened rename dialog');
    boxBtn().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    brokenRow('goneSide1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 200 }));
    const removeBtn = document.querySelector('#contextMenu [data-context-action="remove-folder-shortcuts"]');
    if (!removeBtn || !removeBtn.textContent.includes('移除 2 个快捷方式')) {
      throw new Error('broken sidebar batch remove menu missing: ' + document.querySelector('#contextMenu').innerHTML);
    }
    hideContextMenu();
    document.querySelector('#gridScroller').focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }));
  });
  await until('sidebar broken shortcuts batch removed outside #folderTree', async () => {
    const snap = await snapshot(win);
    return !snap.shortcuts.some(s => ['goneSide1', 'goneSide2'].includes(s.targetFolderId));
  });
  assert.equal(eagleWrites.length, writesBeforeBrokenSidebar, 'broken sidebar shortcut removal touched Eagle');
  await page(win, () => {
    const src1Row = document.querySelector('#folderTree .folder-row[data-folder-node-id="src1"]');
    const src2Row = document.querySelector('#folderTree .folder-row[data-folder-node-id="src2"]');
    src1Row.click();
    src2Row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true, cancelable: true }));
  });
  await until('sidebar Cmd+R opened batch rename', () => page(win, () => Boolean(document.querySelector('dialog.batch-rename-dialog[open]'))));
  await page(win, () => document.querySelector('dialog.batch-rename-dialog [data-feature-cancel]').click());
  phases.push('sidebar parity');

  // 9. Multi-pane isolation & remote deletion pruning (keep surviving 2 of 3 selected cards)
  await page(win, () => {
    navigate({ kind: 'folder', id: 'remoteHolder' });
    renderPaneLayout('vertical2', { refresh: true });
  });
  await until('both panes loaded and remoteHolder rendered', () => page(win, () => state.panes.length === 2
    && state.panes[0].currentView.id === 'remoteHolder'
    && state.panes[1].currentView.id === 'remoteHolder'
    && Boolean(paneQuery(state.panes[0].id, '.folder-card[data-folder-node-id="r1"]'))
    && Boolean(paneQuery(state.panes[1].id, '.folder-card[data-folder-node-id="r2"]'))));
  clipboard.writeText('');
  await page(win, () => {
    const p1 = state.panes[0].id;
    const p2 = state.panes[1].id;
    activatePane(p1);
    const c1 = paneQuery(p1, '.folder-card[data-folder-node-id="r1"]');
    const c3 = paneQuery(p1, '.folder-card[data-folder-node-id="r3"]');
    c1.click();
    c3.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    if (paneById(p1).selectedFolderCards.size !== 3 || paneById(p2).selectedFolderCards.size !== 0) {
      throw new Error('multi-pane selection leaked across panes');
    }
    // Tab focus into pane 2 card while pane 1 is active: Cmd+C must activate pane 2 instead of copying pane 1
    const c2InP2 = paneQuery(p2, '.folder-card[data-folder-node-id="r2"]');
    paneById(p2).selectedFolderCards = new Set(['r2']);
    c2InP2.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
    if (state.activePaneId !== p2) throw new Error('Cmd+C on focused pane 2 card did not activate pane 2');
  });
  await until('Cmd+C on focused pane 2 copied r2 instead of pane 1 batch', async () => {
    const clip = clipboard.readText();
    if (!clip.startsWith('eaglemv-folder-shortcut:v1:')) return false;
    const entry = await page(win, (lib, marker) => window.eagleMV.getFolderShortcutClipboard({ libraryPath: lib, marker }), libraryPath, clip);
    return JSON.stringify(entry?.targetFolderIds) === '["r2"]';
  });
  await page(win, () => {
    const p1 = state.panes[0].id;
    const p2 = state.panes[1].id;
    activatePane(p1);
    paneById(p2).selectedFolderCards.clear();
  });
  // Remotely delete r2 in Eagle; push snapshot to hub and wait for poll to prune ONLY r2 in pane 0
  const r2Loc = locateFolder(stateData.folders, 'r2');
  r2Loc.siblings.splice(r2Loc.index, 1);
  await host.hub.connect({ notify: true });
  await until('remote deletion pruned only r2, keeping r1 and r3 selected', () => page(win, () => {
    const s = state.panes[0].selectedFolderCards;
    return s.size === 2 && s.has('r1') && s.has('r3') && !s.has('r2');
  }), 10000);
  phases.push('pane isolation and remote prune');

  console.log(`FOLDER_CARD_MULTISELECT_RESULT ${JSON.stringify({ phases, rendererErrors, unexpectedEagleCalls })}`);
  host?.hub.stopPolling();
  await server?.stop?.().catch(() => {});
  for (const w of observedWindows) if (!w.isDestroyed()) w.destroy();
  app.quit();
})().catch(error => {
  console.error(error?.stack || error);
  host?.hub?.stopPolling?.();
  server?.stop?.().catch(() => {});
  for (const w of observedWindows) if (!w.isDestroyed()) w.destroy();
  app.exit(1);
});
