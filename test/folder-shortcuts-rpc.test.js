'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { webcrypto } = require('node:crypto');
const path = require('node:path');
const vm = require('node:vm');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');
const { createWebServer } = require('../lib/web-server');
const { loadMain } = require('../test-support/main-data-harness.cjs');

async function fixture(t, options) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-shortcut-rpc-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const libraryPath = path.join(dir, 'A.library');
  const metadata = path.join(libraryPath, 'metadata.json');
  await fs.mkdir(libraryPath);
  await fs.writeFile(metadata, '{"fixture":true}');
  let activePath = libraryPath;
  let changeDuringTreeRead = false;
  let incompletePage = false;
  let onTreeRead;
  let folders = [{ id: 'parent', children: [{ id: 'nested' }, { id: 'other' }] }];
  const eagleCalls = [];
  const main = loadMain(dir, options);
  main.client.request = async endpoint => {
    eagleCalls.push(endpoint);
    if (endpoint === '/api/v2/library/info') return { path: activePath };
    if (endpoint === '/api/v2/item/get') return { data: [] };
    assert.equal(endpoint, '/api/v2/folder/get?limit=1000');
    onTreeRead?.();
    if (changeDuringTreeRead) activePath = path.join(dir, 'B.library');
    return { data: folders, ...(incompletePage && { hasMore: true }) };
  };
  await main.hub.connect();
  const file = path.join(dir, 'state', 'folder-shortcuts.json');
  const store = new FolderShortcutStore(file);
  const events = [];
  main.addFakeWindow({ isDestroyed: () => false, webContents: { send(channel, data) {
    if (channel === 'folder-shortcuts:changed') events.push({ channel, data });
  } } });
  const rpc = (method, data, sender = { id: 42 }) => main.rpcRegistry.get(`folder-shortcuts:${method}`)({ sender }, data);
  return {
    main, dir, libraryPath, metadata, file, store, events, rpc, eagleCalls,
    setFolders: value => { folders = value; },
    onTreeRead: callback => { onTreeRead = callback; },
    setIncompletePage: value => { incompletePage = value; },
    switchDuringTreeRead: () => { changeDuringTreeRead = true; },
    resetActiveLibrary: () => { changeDuringTreeRead = false; activePath = libraryPath; },
    switchLibrary: () => {
      activePath = path.join(dir, 'B.library');
      main.hub.publishLibrarySnapshot({ ...main.hub.library, path: activePath });
      return activePath;
    }
  };
}

test('clipboard registrations preserve order and never substitute another copy or library', async t => {
  const { libraryPath, rpc, store, events, switchLibrary } = await fixture(t);
  const marker = 'eaglemv-folder-shortcut:v1:one-copy';
  const second = 'eaglemv-folder-shortcut:v1:another-copy';
  const request = { libraryPath, marker };
  await rpc('clipboard-set', { ...request, targetFolderIds: ['other', 'nested', 'other'] });
  await rpc('clipboard-set', { libraryPath, marker: second, targetFolderIds: ['nested'] });
  await assert.rejects(rpc('clipboard-set', { ...request, targetFolderIds: ['nested'] }), /标记/);
  await assert.rejects(rpc('clipboard-set', { ...request, marker: `${marker}\n`, targetFolderIds: ['nested'] }), /标记/);
  assert.deepEqual((await rpc('clipboard-get', request)).targetFolderIds, ['other', 'nested']);
  assert.deepEqual(await store.get(libraryPath), { revision: 0, shortcuts: [] });
  assert.equal(events.length, 0);

  const paste = { libraryPath, revision: 0, parentId: null, clipboardMarker: marker };
  await assert.rejects(rpc('create', { ...paste, targetFolderIds: ['nested'] }), /参数/);
  await assert.rejects(rpc('create', { ...paste, parentId: 'parent' }), /直属子文件夹/);
  const result = await rpc('create', paste);
  assert.deepEqual(result.affected.map(record => record.targetFolderId), ['other', 'nested']);
  assert.ok(result.affected.every(record => record.modifiedRevision === 1));
  await assert.rejects(rpc('create', { ...paste, revision: 1 }), /已有同一快捷方式/);
  assert.equal(events.length, 1);
  const otherPath = switchLibrary();
  assert.equal(await rpc('clipboard-get', { libraryPath: otherPath, marker }), null);
  await assert.rejects(rpc('create', { ...paste, libraryPath: otherPath }), /请重新复制快捷方式/);
});

test('an evicted marker cannot paste the latest registered batch', async t => {
  const { libraryPath, rpc } = await fixture(t);
  const marker = index => `eaglemv-folder-shortcut:v1:test-${index}`;
  for (let index = 0; index <= 128; index += 1) {
    await rpc('clipboard-set', { libraryPath, marker: marker(index), targetFolderIds: ['nested'] });
  }
  assert.equal(await rpc('clipboard-get', { libraryPath, marker: marker(0) }), null);
  await assert.rejects(rpc('create', { libraryPath, revision: 0, parentId: null,
    clipboardMarker: marker(0) }), /请重新复制快捷方式/);
  assert.equal((await rpc('create', { libraryPath, revision: 0, parentId: null,
    clipboardMarker: marker(128) })).affected[0].targetFolderId, 'nested');
});

test('desktop clipboard copies plain text and verifies live contents again before creating', async t => {
  let live = { text: 'old image', image: true };
  const clipboard = {
    writeText: text => { live = { text }; },
    readText: () => live.text,
    readImage: () => ({ isEmpty: () => !live.image }),
    availableFormats: () => ['text/plain', ...(live.formats || [])],
    read: type => type === 'public.file-url' ? live.fileURL || '' : ''
  };
  const { libraryPath, rpc, store, metadata, onTreeRead, events, main } = await fixture(t, { clipboard });
  const { marker } = await rpc('clipboard-copy', { libraryPath, targetFolderIds: ['other', 'nested'] });
  assert.match(marker, /^eaglemv-folder-shortcut:v1:[\w-]+$/);
  assert.deepEqual(live, { text: marker });
  assert.equal(await rpc('clipboard-read'), marker);
  await assert.rejects(main.invokeWebRPC('folder-shortcuts:clipboard-read', [], { id: -5 }), /仅桌面版/);
  const request = { libraryPath, revision: 0, parentId: null, clipboardMarker: marker };
  for (const override of [{ text: marker, fileURL: new URL(`file://${metadata}`).href }, { text: marker, image: true },
    { text: marker, formats: ['text/html'] }, { text: 'https://example.com' }, { text: `ordinary ${marker}` }]) {
    live = override;
    assert.equal(await rpc('clipboard-read'), null);
    assert.equal((await rpc('clipboard-paste', request)).clipboardChanged, true);
  }
  live = { text: marker };
  onTreeRead(() => { live = { text: 'newer clipboard' }; });
  assert.equal((await rpc('clipboard-paste', request)).clipboardChanged, true);
  assert.equal((await store.get(libraryPath)).revision, 0);
  assert.equal(events.length, 0);
  onTreeRead(null);
  live = { text: marker };
  const pasted = await rpc('clipboard-paste', request);
  assert.deepEqual(pasted.affected.map(record => record.targetFolderId), ['other', 'nested']);
  const undone = await rpc('remove', { libraryPath, expectedRecords: pasted.affected });
  assert.deepEqual(undone.shortcuts, []);
  assert.equal(events.length, 2);
  assert.equal(await fs.readFile(metadata, 'utf8'), '{"fixture":true}');
});

test('main IPC rejects stale trees and switched libraries while preserving Eagle files', async t => {
  const { libraryPath, metadata, file, store, events, rpc, eagleCalls, setFolders,
    switchDuringTreeRead, resetActiveLibrary } = await fixture(t);
  const input = { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] };
  const created = await rpc('create', input);
  assert.equal(created.revision, 1);
  assert.equal(events[0].channel, 'folder-shortcuts:changed');
  assert.deepEqual((await new FolderShortcutStore(file).get(libraryPath)).shortcuts, created.shortcuts);
  assert.equal((await rpc('create', input)).conflict, true);
  assert.equal(events.length, 1);
  await assert.rejects(rpc('create', { ...input, revision: 1 }), /已有同一快捷方式/);
  setFolders([{ id: 'parent', children: [{ id: 'nested' }] }]);
  await assert.rejects(rpc('create', { ...input, revision: 1, targetFolderIds: ['other'] }), /文件夹/);
  switchDuringTreeRead();
  await assert.rejects(rpc('create', { ...input, revision: 1, targetFolderIds: ['other'] }), /切换资源库/);
  const remove = { libraryPath, revision: 1, shortcutIds: [created.shortcuts[0].id] };
  await assert.rejects(rpc('remove', remove), /切换资源库/);
  assert.equal((await store.get(libraryPath)).revision, 1);
  resetActiveLibrary();
  const removed = await rpc('remove', remove);
  assert.deepEqual(removed.shortcuts, []);
  assert.equal(removed.revision, 2);
  assert.equal(events.length, 2);
  assert.ok(eagleCalls.every(endpoint => ['/api/v2/library/info', '/api/v2/folder/get?limit=1000', '/api/v2/item/get'].includes(endpoint)));
  assert.equal(await fs.readFile(metadata, 'utf8'), '{"fixture":true}');
  assert.deepEqual(await fs.readdir(libraryPath), ['metadata.json']);
});

test('cleanup previews only missing endpoints and commits the exact freshly confirmed set', async t => {
  const { main, libraryPath, metadata, file, events, rpc, setFolders, setIncompletePage, eagleCalls,
    switchDuringTreeRead, resetActiveLibrary } = await fixture(t);
  const created = await rpc('create', { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested', 'other'] });
  const [missing, conflict] = created.affected.map(record => record.id);
  const nextTree = [{ id: 'parent' }, { id: 'other' }];
  const preview = { libraryPath, revision: 1, preview: true };
  const commit = { libraryPath, revision: 1, expectedShortcutIds: [missing] };
  setFolders(nextTree);
  await assert.rejects(rpc('cleanup-broken', preview), /正在更新/);
  main.hub.publishLibrarySnapshot({ ...main.hub.library, folders: nextTree });
  setIncompletePage(true);
  await assert.rejects(rpc('cleanup-broken', preview), /未完整加载/);
  setIncompletePage(false);
  setFolders([{ id: 'parent' }]);
  await assert.rejects(rpc('cleanup-broken', preview), /正在更新/);
  setFolders(nextTree);
  assert.deepEqual((await rpc('cleanup-broken', preview)).cleanableShortcutIds, [missing]);
  assert.equal(events.length, 1);
  await assert.rejects(rpc('cleanup-broken', { ...commit, expectedShortcutIds: [missing, conflict] }), /已变化/);
  setFolders([{ id: 'parent', children: [{ id: 'nested' }] }, { id: 'other' }]);
  await assert.rejects(rpc('cleanup-broken', commit), /已变化/);
  setFolders(nextTree);
  switchDuringTreeRead();
  await assert.rejects(rpc('cleanup-broken', commit), /切换资源库/);
  resetActiveLibrary();
  main.hub.connected = false;
  await assert.rejects(rpc('cleanup-broken', commit), /断开/);
  main.hub.connected = true;
  const result = await rpc('cleanup-broken', commit);
  assert.equal(result.removedCount, 1);
  assert.equal(result.revision, 2);
  assert.deepEqual(result.shortcuts.map(record => record.id), [conflict]);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1].data.shortcuts, result.shortcuts);
  assert.deepEqual((await new FolderShortcutStore(file).get(libraryPath)).shortcuts, result.shortcuts);
  assert.equal((await rpc('cleanup-broken', commit)).conflict, true);
  assert.equal(await fs.readFile(metadata, 'utf8'), '{"fixture":true}');
  assert.ok(eagleCalls.every(endpoint => ['/api/v2/library/info', '/api/v2/folder/get?limit=1000', '/api/v2/item/get'].includes(endpoint)));
});

async function webClient(main, clipboard) {
  let socket;
  class LocalSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() { this.readyState = LocalSocket.OPEN; socket = this; }
  }
  const window = { addEventListener() {}, EagleMVFolderShortcuts: require('../src/folder-shortcuts') };
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/web-shim.js'), 'utf8'), {
    window, location: new URL('http://fixture.invalid'), WebSocket: LocalSocket, document: {}, crypto: webcrypto,
    navigator: { clipboard },
    setTimeout: () => 0, clearTimeout() {}, console,
    fetch: async (url, options) => {
      assert.equal(url, '/rpc');
      const { method, args } = JSON.parse(options.body);
      const id = Number(options.headers['x-eaglemv-client']);
      try {
        const result = await main.invokeWebRPC(method, args, { id });
        return { json: async () => ({ ok: true, result: structuredClone(result) }) };
      } catch (error) {
        return { json: async () => ({ ok: false, message: error.message }) };
      }
    }
  });
  const sendEvent = (channel, payload) => socket.onmessage({ data: JSON.stringify({ channel, payload }) });
  main.setWebServer({ broadcast: sendEvent });
  sendEvent('web:hello', { clientId: -5 });
  return window.eagleMV;
}

test('web shim cleanup shares the main RPC and reaches other windows without a listening port', async t => {
  const { main, libraryPath, events, rpc, setFolders } = await fixture(t);
  const web = await webClient(main);
  const created = await rpc('create', { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] });
  const folders = [{ id: 'parent', children: [{ id: 'other' }] }];
  setFolders(folders);
  main.hub.publishLibrarySnapshot({ ...main.hub.library, folders });
  const notices = [];
  const unsubscribe = web.onFolderShortcutsChanged(payload => notices.push(payload));
  const request = { libraryPath, revision: 1 };
  const preview = await web.cleanupBrokenFolderShortcuts({ ...request, preview: true });
  assert.deepEqual(preview.cleanableShortcutIds, [created.affected[0].id]);
  assert.equal(notices.length, 0);
  const result = await web.cleanupBrokenFolderShortcuts({ ...request, expectedShortcutIds: preview.cleanableShortcutIds });
  assert.deepEqual(result.shortcuts, []);
  assert.deepEqual(structuredClone(notices), [events[1].data]);
  assert.equal(notices[0].origin, -5);
  assert.equal((await web.getFolderShortcuts({ libraryPath })).revision, 2);
  unsubscribe();
});

test('web and desktop can exchange actual markers and observe a whole batch paste and undo', async t => {
  let text;
  const { main, libraryPath, rpc, events } = await fixture(t, { clipboard: {
    readText: () => text,
    readImage: () => ({ isEmpty: () => true }),
    availableFormats: () => ['text/plain'],
    writeText: marker => { text = marker; }
  } });
  const web = await webClient(main, {
    writeText: async marker => { text = marker; },
    read: async () => [{ types: ['text/plain'], getType: async () => new Blob([text]) }]
  });
  const notices = [];
  web.onFolderShortcutsChanged(notice => notices.push(notice));
  const sources = { libraryPath, targetFolderIds: ['other', 'nested'] };
  const webCopy = await web.copyFolderShortcutClipboard(sources);
  assert.equal(webCopy.written, true);
  assert.equal(await rpc('clipboard-read'), webCopy.marker);
  const desktopPaste = await rpc('clipboard-paste', { libraryPath, revision: 0, parentId: null, clipboardMarker: text });
  assert.deepEqual(desktopPaste.affected.map(record => record.targetFolderId), ['other', 'nested']);
  const undone = await web.removeFolderShortcuts({ libraryPath, expectedRecords: desktopPaste.affected });
  assert.deepEqual(undone.shortcuts, []);
  const desktopCopy = await rpc('clipboard-copy', sources);
  const clipboardMarker = await web.readFolderShortcutClipboard();
  assert.equal(clipboardMarker, desktopCopy.marker);
  const webPaste = await web.pasteFolderShortcutClipboard({ libraryPath, revision: undone.revision, parentId: null, clipboardMarker });
  assert.deepEqual(webPaste.affected.map(record => record.targetFolderId), ['other', 'nested']);
  assert.deepEqual(structuredClone(notices), events.map(event => event.data));
  assert.deepEqual(notices.map(notice => notice.origin), [42, -5, -5]);
});

test('authenticated LAN web shim and desktop share the same shortcuts and revisions', { timeout: 8000 }, async t => {
  const { main, libraryPath, events, rpc, setFolders } = await fixture(t);
  const srcDir = path.join(__dirname, '..', 'src');
  const key = 'ABCD-EFGH-JKMN-PQRS';
  const server = createWebServer({ srcDir, accessKey: key, resolveMediaPath: async () => null,
    invoke: (method, args, sender) => main.rpcRegistry.get(method)({ sender }, ...args) });
  main.setWebServer(server);
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }), redirect: 'manual'
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/rpc`, { method: 'POST' })).status, 401);
  assert.match(await (await fetch(`${base}/folder-shortcuts.js`, { headers: { cookie } })).text(), /EagleMVFolderShortcuts/);
  assert.match(await (await fetch(base, { headers: { cookie } })).text(), /folder-shortcuts\.js[\s\S]*renderer\.js/);

  const window = { addEventListener() {} };
  function BrowserSocket(url) {
    return new WebSocket(url, { headers: { Cookie: cookie } });
  }
  Object.assign(BrowserSocket, { CONNECTING: WebSocket.CONNECTING, OPEN: WebSocket.OPEN, CLOSED: WebSocket.CLOSED });
  vm.runInNewContext(await fs.readFile(path.join(srcDir, 'web-shim.js'), 'utf8'), {
    window, location: new URL(base), WebSocket: BrowserSocket, document: {},
    fetch: (url, options) => fetch(new URL(url, base), { ...options, headers: { ...options.headers, cookie } }),
    URLSearchParams, setTimeout, clearTimeout, console
  });
  const web = window.eagleMV;
  assert.ok(await web.identity() < 0);
  const request = { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] };
  assert.equal((await web.getFolderShortcuts({ libraryPath })).revision, 0);
  await assert.rejects(web.createFolderShortcuts({ ...request, targetFolderIds: ['nested', 'missing'] }), /原文件夹已失效/);
  assert.equal((await web.getFolderShortcuts({ libraryPath })).revision, 0);
  let unsubscribe;
  const changed = new Promise(resolve => { unsubscribe = web.onFolderShortcutsChanged(resolve); });
  const created = await web.createFolderShortcuts(request);
  const stale = await rpc('create', request);
  assert.equal(created.revision, 1);
  assert.equal(stale.conflict, true);
  assert.deepEqual(stale.shortcuts, created.shortcuts);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(await changed)), events[0].data);
  unsubscribe();
  const removed = await web.removeFolderShortcuts({ libraryPath, revision: 1, shortcutIds: [created.shortcuts[0].id] });
  assert.equal(removed.revision, 2);
  assert.deepEqual(removed.shortcuts, []);
  assert.equal(events.length, 2);
  const added = await rpc('create', { ...request, revision: 2 });
  const folders = [{ id: 'parent', children: [{ id: 'other' }] }];
  setFolders(folders);
  main.hub.publishLibrarySnapshot({ ...main.hub.library, folders });
  const input = { libraryPath, revision: 3 };
  const preview = await web.cleanupBrokenFolderShortcuts({ ...input, preview: true });
  assert.deepEqual(preview.cleanableShortcutIds, [added.affected[0].id]);
  const cleaned = new Promise(resolve => { unsubscribe = web.onFolderShortcutsChanged(resolve); });
  const cleanup = await web.cleanupBrokenFolderShortcuts({ ...input, expectedShortcutIds: preview.cleanableShortcutIds });
  assert.equal(cleanup.removedCount, 1);
  const notice = await cleaned;
  assert.equal(notice.revision, 4);
  assert.deepEqual(structuredClone(notice.shortcuts), []);
  unsubscribe();
});
