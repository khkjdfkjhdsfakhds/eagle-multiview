'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DataHub } = require('../lib/data-hub');
const { EagleClient } = require('../lib/eagle-client');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');
const { MetadataSearchIndex } = require('../lib/metadata-search-index');
const { buildModel } = require('../src/folder-shortcuts');
const { createQuery } = require('../src/query-spec');
const rendererSource = fs.readFile(path.join(__dirname, '../src/renderer.js'), 'utf8');

async function rendererFunctions(context, names) {
  const source = await rendererSource;
  for (const name of names) {
    vm.runInContext(source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}\\n`, 'm'))[0], context);
  }
}

async function fixture(t, { indexed = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-shortcut-scope-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const libraryPath = path.join(dir, 'Fixture.library');
  const folders = [{ id: 'mount', children: [{ id: 'child' }] },
    { id: 'target', children: [{ id: 'leaf' }] }, { id: 'unrelated' }];
  const shortcutStore = new FolderShortcutStore(path.join(dir, 'state', 'shortcuts.json'));
  const created = await shortcutStore.create({ libraryPath, revision: 0, parentId: 'mount', targetFolderIds: ['target'] });
  const item = (id, folders, size, ext = 'txt') => ({ id, name: `match ${id}`, folders, size, ext });
  const items = [item('outside', ['unrelated'], 100), item('shared', ['mount', 'child', 'leaf'], 2),
    item('target-only', ['target'], 3), item('child-only', ['child'], 4), item('root', [], 5)];
  const client = new EagleClient();
  client.request = async (endpoint, { body } = {}) => {
    assert.ok(['/api/v2/item/get', '/api/v2/item/query'].includes(endpoint), endpoint);
    const { offset = 0, limit = 1000, folders: wanted, fields } = body || {};
    const matched = items.filter(asset => !wanted || wanted.every(id => asset.folders.includes(id)));
    const data = matched.slice(offset, offset + limit).map(asset => fields
      ? Object.fromEntries(fields.map(key => [key, asset[key]])) : asset);
    return { data, total: matched.length };
  };
  const metadataSearchIndex = indexed ? new MetadataSearchIndex({ directory: path.join(dir, 'index'), client }) : null;
  if (indexed) assert.equal((await metadataSearchIndex.start(libraryPath)).ready, true);
  const hub = new DataHub(client, { metadataSearchIndex, folderShortcutStore: shortcutStore });
  hub.publishLibrarySnapshot({ path: libraryPath, folders }, { notify: false });
  return { hub, client, shortcutStore, created, items, item, libraryPath };
}

test('explicit reachable IDs drive the API page, pending imports, full selection, counts, facets and locate', async t => {
  const { hub, item, libraryPath } = await fixture(t);
  hub.setSupplementalItems(libraryPath, [item('fresh', ['leaf'], 7, 'md'), item('fresh-outside', ['unrelated'], 50)]);
  const query = { libraryPath, folderId: 'mount', folderIds: ['mount', 'target', 'leaf', 'target', 'unrelated', 'missing'] };
  for (const search of ['', 'match']) {
    const scope = { ...query, search };
    const first = await hub.query({ ...scope, limit: 2 });
    assert.deepEqual(first.data.map(asset => asset.id), ['fresh', 'shared']);
    assert.equal(first.total, 3);
    assert.deepEqual((await hub.query({ ...scope, offset: first.nextOffset })).data.map(asset => asset.id), ['target-only']);
    assert.deepEqual(await hub.viewIds(scope), ['fresh', 'shared', 'target-only']);
    assert.deepEqual(await hub.viewStats(scope), { count: 3, size: 12 });
    const facets = await hub.viewFacets(scope);
    assert.equal(facets.total, 3);
    assert.deepEqual(facets.exts, { txt: 2, md: 1 });
    assert.deepEqual(await hub.locateItem(scope, 'target-only'), { index: 2 });
    assert.deepEqual(await hub.locateItem(scope, 'child-only'), { index: -1 });
  }
  assert.deepEqual(await hub.viewIds({ folderId: 'mount', search: 'match' }), ['shared', 'child-only']);
  assert.deepEqual(await hub.viewIds({ folderId: 'mount', folderIds: ['mount', 'unrelated'], folderScopeRoots: ['mount', 'unrelated'] }),
    ['fresh-outside', 'outside', 'shared']);
});

test('indexed search keeps the exact same scope and result order, including after shortcut removal', async t => {
  const { hub, libraryPath, shortcutStore, created } = await fixture(t, { indexed: true });
  const query = { libraryPath, folderId: 'mount', folderIds: ['mount', 'target', 'leaf'], search: 'match' };
  const page = await hub.query(query);
  assert.equal(page.metadataIndexed, true);
  assert.deepEqual(page.data.map(asset => asset.id), ['shared', 'target-only']);
  assert.deepEqual(await hub.viewIds(query), ['shared', 'target-only']);
  assert.deepEqual(await hub.locateItem(query, 'target-only'), { index: 1 });
  assert.deepEqual(await hub.viewStats(query), { count: 2, size: 5 });
  assert.equal((await hub.viewFacets(query)).total, 2);
  await shortcutStore.remove({ libraryPath, revision: created.revision, shortcutIds: [created.affected[0].id] });
  assert.deepEqual((await hub.query(query)).data.map(asset => asset.id), ['shared']);
  assert.deepEqual(await hub.viewIds(query), ['shared']);
});

test('multi-select keeps surviving folders after its first root is deleted', async t => {
  const { hub, libraryPath } = await fixture(t);
  const query = { libraryPath, folderId: 'deleted', folderScopeRoots: ['deleted', 'target', 'unrelated'],
    folderIds: ['deleted', 'target', 'leaf', 'unrelated', 'unrelated', 'child'] };
  const page = await hub.query(query);
  assert.deepEqual(page.data.map(asset => asset.id), ['outside', 'shared', 'target-only']);
  assert.deepEqual(await hub.viewStats(query), { count: 3, size: 105 });
});

test('an in-flight page or locate from the old library is rejected after a library switch', async t => {
  const { hub, client, libraryPath } = await fixture(t);
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const request = client.request;
  client.request = async (...args) => { await delayed; return request(...args); };
  const query = { libraryPath, folderId: 'mount', folderIds: ['mount', 'target'] };
  const page = hub.query(query);
  const locate = hub.locateItem(query, 'shared');
  hub.publishLibrarySnapshot({ path: `${libraryPath}-new`, folders: [{ id: 'mount' }] });
  release();
  await assert.rejects(page, { code: 'LIBRARY_CHANGED' });
  await assert.rejects(locate, { code: 'LIBRARY_CHANGED' });
  await assert.rejects(hub.query(query), { code: 'LIBRARY_CHANGED' });
});

test('a newer scope wins when the older pane response arrives last', async () => {
  const library = { path: '/fixture.library', folders: [{ id: 'parent' }, { id: 'target' }] };
  const record = { id: 'sc_target', parentId: 'parent', targetFolderId: 'target', beforeFolderId: null,
    createdRevision: 1, modifiedRevision: 1 };
  let model = buildModel(library.folders, [record]);
  const pane = { id: 'pane', currentView: { kind: 'folder', id: 'parent' }, query: createQuery(),
    refreshToken: 0, items: [], selected: new Set() };
  const state = new Proxy({ library, activePaneId: 'foreground', pageSize: 160, inspectorDirty: true }, {
    get: (object, key) => key in object ? object[key] : pane[key],
    set: (object, key, value) => (key in object ? object[key] = value : pane[key] = value, true)
  });
  const pending = [];
  const renders = [];
  const context = vm.createContext({
    state, cardDisplay: { subfolderContent: true }, folderShortcutModel: () => model,
    cloneQuery: structuredClone, paneById: () => pane, window: { eagleMV: {
      query: query => new Promise(resolve => pending.push({ query, resolve }))
    } },
    $: () => ({ classList: { add() {}, remove() {}, toggle() {} } }),
    withActivePane(id, fn) { const previous = state.activePaneId; state.activePaneId = id; try { return fn(); } finally { state.activePaneId = previous; } },
    setConnection() {}, setSyncStatus() {}, pendingHiddenFor: () => null, renderLocation() {},
    renderResultCount() {}, renderGrid: () => renders.push(pane.items.map(item => item.id)),
    renderInspector: () => assert.fail('A background pane cannot redraw the foreground inspector'),
    reconcileLocalFolderCount() {}, queryFiltersActive: () => false, visibleFolderCards: () => [],
    viewHasClientOrder: () => false, updateScrollUI() {},
    toast: message => assert.fail(message)
  });
  await rendererFunctions(context, ['descriptorKey', 'viewFolderSelection', 'paneItemQuery', 'paneFolderScope', 'refresh']);
  const direct = { ...pane, currentView: { kind: 'folder', id: 'parent' } };
  context.cardDisplay.subfolderContent = false;
  assert.deepEqual([...context.paneFolderScope(direct)], ['parent']);
  direct.query = { ...pane.query, search: 'match' };
  assert.deepEqual([...context.paneFolderScope(direct)], ['parent', 'target']);
  assert.equal(context.paneItemQuery(pane, { kind: 'root' }).unfiled, true);
  assert.equal(context.paneItemQuery(direct, { kind: 'root' }).unfiled, false);
  assert.equal(context.paneItemQuery(pane, { kind: 'all' }).folderIds, undefined);
  context.cardDisplay.subfolderContent = true;
  const earlier = context.refresh({ paneId: pane.id });
  assert.deepEqual([...pending[0].query.folderIds], ['parent', 'target']);
  model = buildModel(library.folders);
  const newer = context.refresh({ paneId: pane.id });
  assert.deepEqual([...pending[1].query.folderIds], ['parent']);
  pending[1].resolve({ data: [{ id: 'new' }], total: 1 });
  await newer;
  pending[0].resolve({ data: [{ id: 'old' }], total: 1 });
  await earlier;
  assert.deepEqual(pane.items, [{ id: 'new' }]);
  assert.deepEqual(renders, [['new']]);
  assert.equal(state.inspectorDirty, true);
  assert.equal(state.activePaneId, 'foreground');
});

test('item and Finder drops use the live shortcut target and preserve Option copy semantics', async () => {
  const folders = [{ id: 'mount' }, { id: 'target', name: 'Target' }];
  const record = { id: 'sc_target', targetFolderId: 'target', parentId: 'mount', beforeFolderId: null,
    createdRevision: 1, modifiedRevision: 1 };
  let model = buildModel(folders, [record]);
  const view = model.viewForInstanceKey('shortcut:sc_target');
  const target = { dataset: { shortcutId: record.id, targetFolderId: record.targetFolderId, shortcutTrail: JSON.stringify(view.shortcutTrail) },
    classList: { remove() {} } };
  const dataTransfer = { files: ['fixture.png'] };
  const writes = [];
  let mode = 'internal-items';
  const context = vm.createContext({
    state: { library: { path: '/fixture.library' } }, folderShortcutModel: () => model,
    resolveItemDrop: () => ({ kind: mode, ids: ['asset'], session: { sourceFolderId: 'mount', sourceFolderIds: ['mount', 'child'] } }),
    scheduleDropTask: task => task(), libraryFolder: () => folders[1], clearDragUI() {},
    addItemsToFolder: (ids, folderId, name, path, options) => writes.push([folderId, options.move, ...options.sourceFolderIds]),
    scheduleExternalFolderImport: (data, folderId, paneId) => writes.push([folderId, paneId, ...data.files])
  });
  await rendererFunctions(context, ['descriptorFromTarget', 'folderDropTargetId', 'handleFolderTargetDrop']);
  const drop = (altKey = false) => context.handleFolderTargetDrop({ dataTransfer, altKey, preventDefault() {}, stopPropagation() {} }, target, 'pane');
  drop();
  drop(true);
  mode = 'external-files';
  drop();
  model = buildModel(folders);
  drop();
  assert.deepEqual(writes, [['target', true, 'mount', 'child'], ['target', false, 'mount', 'child'], ['target', 'pane', 'fixture.png']]);
});
