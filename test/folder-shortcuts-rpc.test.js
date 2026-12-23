'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');
const { createWebServer } = require('../lib/web-server');
const { loadMain } = require('../test-support/main-data-harness.cjs');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-shortcut-rpc-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const libraryPath = path.join(dir, 'A.library');
  const metadata = path.join(libraryPath, 'metadata.json');
  await fs.mkdir(libraryPath);
  await fs.writeFile(metadata, '{"fixture":true}');
  let activePath = libraryPath;
  let changeDuringTreeRead = false;
  let incompletePage = false;
  let folders = [{ id: 'parent', children: [{ id: 'nested' }, { id: 'other' }] }];
  const eagleCalls = [];
  const main = loadMain(dir);
  main.client.request = async endpoint => {
    eagleCalls.push(endpoint);
    if (endpoint === '/api/v2/library/info') return { path: activePath };
    if (endpoint === '/api/v2/item/get') return { data: [] };
    assert.equal(endpoint, '/api/v2/folder/get?limit=1000');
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
    setIncompletePage: value => { incompletePage = value; },
    switchDuringTreeRead: () => { changeDuringTreeRead = true; },
    resetActiveLibrary: () => { changeDuringTreeRead = false; activePath = libraryPath; }
  };
}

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

test('web shim cleanup shares the main RPC and reaches other windows without a listening port', async t => {
  const { main, libraryPath, events, rpc, setFolders } = await fixture(t);
  let socket;
  class LocalSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() { this.readyState = LocalSocket.OPEN; socket = this; }
  }
  const window = { addEventListener() {} };
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/web-shim.js'), 'utf8'), {
    window, location: new URL('http://fixture.invalid'), WebSocket: LocalSocket, document: {},
    setTimeout: () => 0, clearTimeout() {}, console,
    fetch: async (url, options) => {
      assert.equal(url, '/rpc');
      const { method, args } = JSON.parse(options.body);
      const id = Number(options.headers['x-eaglemv-client']);
      const result = await main.rpcRegistry.get(method)({ sender: { id } }, ...args);
      return { json: async () => ({ ok: true, result: structuredClone(result) }) };
    }
  });
  const sendEvent = (channel, payload) => socket.onmessage({ data: JSON.stringify({ channel, payload }) });
  main.setWebServer({ broadcast: sendEvent });
  sendEvent('web:hello', { clientId: -5 });
  const created = await rpc('create', { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] });
  const folders = [{ id: 'parent', children: [{ id: 'other' }] }];
  setFolders(folders);
  main.hub.publishLibrarySnapshot({ ...main.hub.library, folders });
  const web = window.eagleMV;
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
