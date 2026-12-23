'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadMain } = require('../test-support/main-data-harness.cjs');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');
const { ManualOrderStore } = require('../lib/manual-order-store');
const { buildModel } = require('../src/folder-shortcuts');

const sender = { id: 42 };
const append = { position: 'append' };
const edge = (position, type, id, siblingOrder) => ({ position, anchor: { type, id }, siblingOrder });

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-shortcut-move-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const libraryPath = path.join(dir, 'Example.library');
  const file = path.join(dir, 'state', 'folder-shortcuts.json');
  const manualFile = path.join(dir, 'state', 'manual-order.json');
  let folders = [
    { id: 'mount', children: [{ id: 'first' }, { id: 'second' }] },
    { id: 'sources', children: [{ id: 'one', children: [{ id: 'descendant' }] }, { id: 'two' }, { id: 'three' }] }
  ];
  const events = [];
  const main = loadMain(dir);
  let activePath = libraryPath;
  main.client.request = async endpoint => {
    if (endpoint === '/api/v2/library/info') return { path: activePath };
    if (endpoint === '/api/v2/item/get') return { data: [] };
    assert.equal(endpoint, '/api/v2/folder/get?limit=1000', 'shortcut moves only read Eagle');
    return { data: structuredClone(folders) };
  };
  await main.hub.connect();
  main.addFakeWindow({ isDestroyed: () => false, webContents: { send(channel, data) {
    if (channel === 'folder-shortcuts:changed') events.push(data);
  } } });
  const rpc = (method, data) => main.rpcRegistry.get(`folder-shortcuts:${method}`)({ sender }, { libraryPath, ...data });
  await new ManualOrderStore(manualFile).move({
    libraryPath, scope: 'folder:mount', kind: 'folders', revision: 0,
    ids: ['second'], knownIds: ['first', 'second'], anchorId: 'first', position: 'before'
  });
  const created = await rpc('create', { revision: 0, parentId: 'mount', targetFolderIds: ['one', 'two', 'three'] });
  const [one, two, three] = created.affected.map(record => record.id);
  const move = (shortcutId, revision, parentId, placement, baseParentId = 'mount') =>
    rpc('move', { shortcutId, revision, parentId, baseParentId, placement });
  return { dir, libraryPath, file, manualFile, events, rpc, move, one, two, three, folders,
    setFolders: next => { folders = next; },
    async switchLibrary(next) { activePath = next; await main.hub.connect(); } };
}

test('shortcut RPC uses the manual display order and splices shortcuts that share an anchor', async t => {
  const { libraryPath, file, manualFile, events, move, one, two, three, folders } = await fixture(t);
  const originalOrderFile = await fs.readFile(manualFile, 'utf8');
  const initial = ['folder:second', 'folder:first', `shortcut:${one}`, `shortcut:${two}`, `shortcut:${three}`];
  const moved = await move(one, 1, 'mount', edge('before', 'folder', 'first', initial));
  const sharedAnchor = await move(two, 2, 'mount', edge('before', 'folder', 'first',
    ['folder:second', `shortcut:${one}`, 'folder:first', `shortcut:${two}`, `shortcut:${three}`]));
  const reordered = await move(two, 3, 'mount', edge('before', 'shortcut', one,
    ['folder:second', `shortcut:${one}`, `shortcut:${two}`, 'folder:first', `shortcut:${three}`]));
  assert.equal(moved.affected[0].beforeFolderId, 'first');
  assert.equal(sharedAnchor.affected[0].beforeFolderId, 'first');
  assert.equal(reordered.affected[0].modifiedRevision, 4);
  assert.deepEqual(events.map(event => [event.revision, event.origin]), [[1, 42], [2, 42], [3, 42], [4, 42]]);
  const saved = await new FolderShortcutStore(file).get(libraryPath);
  assert.deepEqual(saved.shortcuts, reordered.shortcuts);
  assert.deepEqual(buildModel(folders, saved.shortcuts).entries('mount', null, { ids: ['second', 'first'] })
    .map(entry => entry.key), ['folder:second', `shortcut:${two}`, `shortcut:${one}`, 'folder:first', `shortcut:${three}`]);
  const noop = await move(two, 4, 'mount', edge('before', 'shortcut', one,
    ['folder:second', `shortcut:${two}`, `shortcut:${one}`, 'folder:first', `shortcut:${three}`]));
  assert.deepEqual([noop.revision, noop.affected, events.length], [4, [], 4]);
  assert.equal(await fs.readFile(manualFile, 'utf8'), originalOrderFile);
});

test('RPC rejects stale revisions, source parents, sibling order, and cross-library moves', async t => {
  const { rpc, move, one, two, three, events } = await fixture(t);
  const initial = ['folder:second', 'folder:first', `shortcut:${one}`, `shortcut:${two}`, `shortcut:${three}`];
  assert.equal((await move(one, 0, null, append)).conflict, true);
  assert.equal((await move(one, 1, null, append, null)).conflict, true);
  await assert.rejects(move(one, 1, 'mount', edge('before', 'folder', 'second', [initial[1], initial[0], ...initial.slice(2)])), /顺序已变化/);
  await assert.rejects(move(one, 1, 'mount', edge('after', 'shortcut', one, initial)), /插入位置已失效/);
  await assert.rejects(rpc('move', { libraryPath: '/other.library', revision: 1,
    shortcutId: one, baseParentId: 'mount', parentId: null, placement: append }), /切换资源库/);
  assert.equal(events.length, 1);
  const result = await move(one, 1, null, append);
  assert.equal(result.affected[0].parentId, null);
});

test('RPC checks creation rules again against the fresh tree before moving a shortcut', async t => {
  const { rpc, move, events, one, two, three, folders, setFolders } = await fixture(t);
  await assert.rejects(move(one, 1, 'one', append), /同一文件夹/);
  await assert.rejects(move(one, 1, 'descendant', append), /会形成循环/);
  await assert.rejects(move(one, 1, 'sources', append), /直属子文件夹/);
  await rpc('create', { revision: 1, parentId: 'second', targetFolderIds: ['one'] });
  await assert.rejects(move(one, 2, 'second', append), /已有同一快捷方式/);
  await rpc('create', { revision: 2, parentId: 'two', targetFolderIds: ['descendant'] });
  await assert.rejects(move(two, 3, 'descendant', append), /会形成循环/);
  const changedTree = structuredClone(folders);
  changedTree[1].children.push(changedTree[0].children.pop());
  setFolders(changedTree);
  await assert.rejects(move(one, 3, 'mount', edge('before', 'folder', 'first',
    ['folder:second', 'folder:first', `shortcut:${one}`, `shortcut:${two}`, `shortcut:${three}`])), /顺序已变化/);
  const oldTrail = [{ type: 'folder', id: 'mount' }, { type: 'shortcut', id: one }];
  await move(one, 3, null, append);
  await assert.rejects(rpc('move', {
    revision: 4, shortcutId: two, baseParentId: 'mount', parentId: 'one', placement: append, destinationTrail: oldTrail
  }), /拖放路径已变化/);
  assert.equal(events.length, 4);
});

test('a drag from before a library switch remains stale after returning to that library', async t => {
  const { libraryPath, rpc, one, switchLibrary } = await fixture(t);
  const old = await rpc('get');
  await switchLibrary('/another.library');
  await switchLibrary(libraryPath);
  const input = { revision: 1, shortcutId: one, baseParentId: 'mount', parentId: null, placement: append };
  await assert.rejects(rpc('move', { ...input, libraryEpoch: old.libraryEpoch }), /连接已更新/);
  const fresh = await rpc('get');
  assert.equal((await rpc('move', { ...input, libraryEpoch: fresh.libraryEpoch })).ok, true);
});
