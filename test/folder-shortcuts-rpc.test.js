'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { webcrypto } = require('node:crypto');
const path = require('node:path');
const vm = require('node:vm');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');
const { buildModel } = require('../src/folder-shortcuts');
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
  main.client.request = async (endpoint, request) => {
    eagleCalls.push(endpoint);
    const response = await options?.eagleRequest?.(endpoint, request?.body);
    if (response !== undefined) return response;
    if (endpoint === '/api/v2/library/info') return { path: activePath };
    if (endpoint === '/api/v2/item/get') return { data: [] };
    assert.equal(endpoint, '/api/v2/folder/get?limit=1000');
    onTreeRead?.();
    if (changeDuringTreeRead) activePath = path.join(dir, 'B.library');
    return { data: structuredClone(folders), ...(incompletePage && { hasMore: true }) };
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

test('a live shortcut routes classification, import and subfolder writes to the shared real target', async t => {
  const writes = [];
  let asset = { id: 'asset', name: 'fixture', folders: ['parent'], tags: [], ext: 'png' };
  const parent = { id: 'parent', children: [{ id: 'moving', name: 'Moving' }] };
  const target = { id: 'target', children: [] };
  const folders = [parent, target, { id: 'locked', password: true }];
  let filePath = null;
  const { main, dir, libraryPath, metadata, rpc, setFolders } = await fixture(t, {
    dialog: { showOpenDialog: async () => filePath ? { filePaths: [filePath] } : { canceled: true } },
    eagleRequest(endpoint, body) {
      if (endpoint.startsWith('/api/v2/item/get?id=')) return { data: [asset] };
      if (endpoint === '/api/v2/item/get') return { data: [asset], total: 1 };
      if (endpoint === '/api/v2/item/update') {
        writes.push([endpoint, body]);
        asset = { ...asset, ...body };
        return asset;
      }
      if (endpoint === '/api/item/addFromPaths') {
        writes.push([endpoint, body]);
        return ['asset'];
      }
      if (endpoint === '/api/v2/folder/create') {
        writes.push([endpoint, body]);
        const created = { id: 'created', name: body.name };
        target.children.unshift(created);
        return created;
      }
      if (endpoint === '/api/folder/rename') {
        writes.push([endpoint, body]);
        target.children[0].name = body.newName;
        return {};
      }
      if (endpoint === '/api/v2/folder/update') {
        writes.push([endpoint, body]);
        if (body.id === 'moving') target.children.push(parent.children.shift());
        else target.children[0].iconColor = body.iconColor;
        return {};
      }
    }
  });
  setFolders(folders);
  await main.hub.connect();
  const created = await rpc('create', { libraryPath, revision: 0, parentId: 'parent', targetFolderIds: ['target'] });
  const record = created.affected[0];
  const model = buildModel(folders, created.shortcuts);
  const view = model.viewForInstanceKey(`shortcut:${record.id}`);
  assert.equal(model.writableFolderId({ kind: 'folder', id: 'locked' }), null);
  assert.equal(model.writableFolderId({ ...view, id: record.id }), null);
  const folderId = model.writableFolderId(view);
  assert.equal(folderId, 'target');
  assert.deepEqual(writes, []);

  const call = (name, payload) => main.rpcRegistry.get(name)({ sender: { id: 42 } }, { libraryPath, ...payload });
  const web = await webClient(main);
  await assert.rejects(main.invokeWebRPC('items:import', [{ libraryPath, folderId }], { id: -5 }), /仅桌面版/);
  assert.equal((await call('items:import', { folderId })).canceled, true);
  assert.deepEqual(writes, []);
  await web.mutateSet({ libraryPath, id: asset.id, field: 'folders', add: [folderId], remove: ['parent'] });
  filePath = path.join(dir, 'new.txt');
  await fs.writeFile(filePath, 'synthetic');
  assert.equal((await call('items:import', { folderId })).count, 1);
  assert.equal((await web.createFolder({ libraryPath, name: 'New', parent: folderId })).id, 'created');
  assert.equal((await call('folder:mutate', { id: 'created', name: 'Renamed', baseName: 'New' })).ok, true);
  assert.equal((await web.updateFolderProperties({ libraryPath, id: 'created', patch: { iconColor: 'red' } })).ok, true);

  const handlers = new Map();
  const tasks = [];
  const window = { EagleMVDragDrop: require('../src/drag-drop') };
  const document = { addEventListener: (type, handler) => handlers.set(type, handler) };
  const uiSource = await fs.readFile(path.join(__dirname, '../src/feature-ui.js'), 'utf8');
  vm.runInNewContext(uiSource, { window, document, setTimeout: task => tasks.push(task) });
  let finishMove;
  const moved = new Promise(resolve => { finishMove = resolve; });
  let liveModel = model;
  window.createSelectedFeatureUI({
    api: { moveFolder: async payload => { const result = await web.moveFolder(payload); finishMove(result); return result; } },
    context: () => ({ libraryPath, folders, folderDropTargetId: () => liveModel.writableFolderId(view),
      shortcutSiblingDrop: () => ({ reason: '没有明确的真实锚点' }) }),
    refresh() {}, canStart: () => true, notify() {}
  }).attachFolderDrag();
  const data = new Map();
  const dataTransfer = { get types() { return [...data.keys()]; }, setData: (type, text) => data.set(type, text), getData: type => data.get(type) };
  const sourceRow = { dataset: { folderNodeId: 'moving' } };
  const shortcutRow = { dataset: { shortcutId: record.id }, matches: selector => selector === '.folder-row',
    getBoundingClientRect: () => ({ top: 0, height: 40 }) };
  const drag = (type, node, clientY) => handlers.get(type)({ target: { closest: selector =>
    selector.startsWith('[data-shortcut-id]') && !node.dataset.shortcutId ? null : node }, dataTransfer,
    clientY, preventDefault() {}, stopImmediatePropagation() {} });
  drag('dragstart', sourceRow);
  drag('drop', shortcutRow, 2);
  assert.equal(tasks.length, 0, 'a shortcut edge is not a real folder anchor');
  drag('dragstart', sourceRow);
  drag('drop', shortcutRow, 20);
  liveModel = buildModel(folders);
  tasks.shift()();
  assert.equal(writes.length, 5, 'an entrance removed before the deferred drop cannot write');
  liveModel = model;
  drag('dragstart', sourceRow);
  drag('drop', shortcutRow, 20);
  tasks.shift()();
  assert.equal((await moved).ok, true);
  assert.deepEqual(writes.map(([endpoint, body]) => [endpoint, JSON.parse(JSON.stringify(body))]), [
    ['/api/v2/item/update', { id: 'asset', folders: ['target'] }],
    ['/api/item/addFromPaths', { paths: [filePath], folderId: 'target' }],
    ['/api/v2/folder/create', { name: 'New', parent: 'target' }],
    ['/api/folder/rename', { folderId: 'created', newName: 'Renamed' }],
    ['/api/v2/folder/update', { id: 'created', iconColor: 'red', parent: 'target' }],
    ['/api/v2/folder/update', { id: 'moving', parent: 'target' }]
  ]);
  const pin = await call('pins:set', { folderId, ids: ['asset'], pinned: true });
  assert.ok((await web.getPins({ libraryPath }))[folderId].asset > 0);
  assert.equal((await web.getPins({ libraryPath }))[folderId].asset, pin[folderId].asset);
  const scope = `folder:${folderId}`;
  await web.moveManualOrder({ libraryPath, scope, kind: 'folders', revision: 0,
    ids: ['moving'], anchorId: 'created', position: 'before', knownIds: ['created', 'moving'] });
  assert.deepEqual([...(await call('manual-order:get'))[JSON.stringify([scope, 'folders'])].ids], ['moving', 'created']);
  main.client.thumbnailPath = async () => filePath;
  assert.equal((await web.setFolderCover({ libraryPath, folderId, itemId: 'asset', revision: 0 })).ok, true);
  assert.equal((await call('folder-covers:get')).covers[folderId].itemId, 'asset');
  const count = writes.length;
  const removed = await web.removeFolderShortcuts({ libraryPath, revision: created.revision, shortcutIds: [record.id] });
  assert.equal(removed.shortcuts.length, 0);
  assert.equal(writes.length, count);
  assert.equal(await fs.readFile(metadata, 'utf8'), '{"fixture":true}');
  assert.deepEqual(await fs.readdir(libraryPath), ['metadata.json']);
});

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

test('import to a shortcut keeps Eagle duplicate detection and cancellation before writes', async t => {
  const item = { id: 'original', name: 'Original', ext: 'png', size: 7, folders: ['other'] };
  const { main, dir, libraryPath, metadata, rpc, eagleCalls } = await fixture(t, {
    eagleRequest: endpoint => endpoint.startsWith('/api/v2/item/get?id=') ? { data: [item] } : undefined
  });
  const existing = path.join(libraryPath, 'images', 'original.info');
  const itemMetadata = path.join(existing, 'metadata.json');
  const input = path.join(dir, 'Duplicate.png');
  await fs.mkdir(existing, { recursive: true });
  await fs.writeFile(itemMetadata, JSON.stringify(item));
  await fs.writeFile(path.join(existing, 'Original.png'), 'fixture');
  await fs.writeFile(input, 'fixture');
  const created = await rpc('create', { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] });
  const model = buildModel(main.hub.library.folders, created.shortcuts);
  const folderId = model.writableFolderId(model.viewForInstanceKey(`shortcut:${created.affected[0].id}`));
  const invoke = payload => main.rpcRegistry.get('items:import')({ sender: { id: 42 } }, { libraryPath, folderId, paths: [input], ...payload });
  const decision = await invoke({});
  assert.equal(decision.needsDuplicateDecision, true);
  assert.deepEqual(decision.duplicates.map(item => item.id), ['original']);
  assert.equal((await invoke({ duplicateChoice: 'cancel' })).canceled, true);
  assert.ok(eagleCalls.every(endpoint => !['/api/item/addFromPaths', '/api/v2/item/update'].includes(endpoint)));
  assert.equal(await fs.readFile(metadata, 'utf8'), '{"fixture":true}');
  assert.equal(await fs.readFile(itemMetadata, 'utf8'), JSON.stringify(item));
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

test('shortcut create and move survive an unchanged poll between validation and commit', async t => {
  const { main, libraryPath, rpc, file, setFolders } = await fixture(t);
  const { hub, client } = main;
  let modificationTime = 1;
  client.libraryInfo = async () => ({ path: libraryPath, modificationTime });
  await hub.connect();
  hub.fullReadIntervalMs = 0;
  const store = hub.folderShortcutStore;
  const mutate = store.mutate.bind(store);
  let changeTreeAfterValidation = false;
  t.mock.method(store, 'mutate', (key, revision, change, beforeCommit) => mutate(key, revision,
    async (current, nextRevision) => {
      const result = await change(current, nextRevision);
      if (changeTreeAfterValidation) {
        modificationTime += 1;
        setFolders([{ id: 'parent', children: [{ id: 'nested' }, { id: 'other', name: 'Renamed' }] }]);
      }
      await hub.poll();
      return result;
    }, beforeCommit));

  const commitRevision = hub.snapshotCommitRevision;
  const input = { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] };
  const created = await rpc('create', input);
  assert.equal(created.revision, 1);
  assert.equal(hub.snapshotCommitRevision, commitRevision);
  const moved = await rpc('move', { libraryPath, revision: 1, shortcutId: created.affected[0].id,
    baseParentId: null, parentId: 'other', placement: { position: 'append' } });
  assert.equal(moved.revision, 2);
  assert.equal(moved.affected[0].parentId, 'other');
  assert.equal(hub.snapshotCommitRevision, commitRevision);

  changeTreeAfterValidation = true;
  await assert.rejects(rpc('create', { ...input, revision: 2, targetFolderIds: ['other'] }), /Eagle 文件夹已更新，请重新预览/);
  assert.equal(hub.snapshotCommitRevision, commitRevision + 1);
  assert.deepEqual(await new FolderShortcutStore(file).get(libraryPath), { revision: 2, shortcuts: moved.shortcuts });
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

async function webClient(main, clipboard, { upload, onLogin } = {}) {
  let socket;
  class LocalSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() { this.readyState = LocalSocket.OPEN; socket = this; }
  }
  const window = { addEventListener() {}, EagleMVFolderShortcuts: require('../src/folder-shortcuts') };
  const location = new URL('http://fixture.invalid');
  location.replace = onLogin || (() => {});
  class LocalUpload {
    open(method, url) { this.method = method; this.url = new URL(url, location); }
    setRequestHeader(_key, value) { this.sender = Number(value); }
    send(file) {
      const { status, body } = upload(this.method, this.url, this.sender, file);
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload();
    }
  }
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/web-shim.js'), 'utf8'), {
    window, location, WebSocket: LocalSocket, document: {}, crypto: webcrypto, URLSearchParams, XMLHttpRequest: LocalUpload,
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

test('browser upload through a shortcut sends the real target and stops after losing authentication', async t => {
  const { main, libraryPath, rpc } = await fixture(t);
  const created = await rpc('create', { libraryPath, revision: 0, parentId: null, targetFolderIds: ['nested'] });
  const model = buildModel(main.hub.library.folders, created.shortcuts);
  const folderId = model.writableFolderId(model.viewForInstanceKey(`shortcut:${created.affected[0].id}`));
  const sent = [];
  const redirects = [];
  const web = await webClient(main, null, {
    upload(method, url, sender, file) {
      assert.equal(method, 'POST');
      assert.equal(url.pathname, '/upload');
      assert.equal(sender, -5);
      assert.equal(url.searchParams.get('libraryPath'), libraryPath);
      sent.push([url.searchParams.get('folderId'), file.name]);
      return sent.length === 1 ? { status: 200, body: { ok: true, result: { count: 1, ready: 1 } } } : { status: 401 };
    },
    onLogin: url => redirects.push(url)
  });
  const paths = ['first.png', 'expired.png', 'untouched.png'].map(name => new File(['fixture'], name));
  const result = await web.importItems({ libraryPath, folderId, paths });
  assert.equal(result.count, 1);
  assert.deepEqual([...result.notSubmitted], ['untouched.png']);
  assert.deepEqual(sent, [['nested', 'first.png'], ['nested', 'expired.png']]);
  assert.deepEqual(redirects, ['/login']);
});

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
