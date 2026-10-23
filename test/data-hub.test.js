'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DataHub, folderExtendTags } = require('../lib/data-hub');

class FakeClient {
  constructor(item) {
    this.item = structuredClone(item);
    this.folders = [];
    this.libraryPath = '/library';
    this.libraryModificationTime = 1;
    this.updateFolderCalls = 0;
  }
  async getItem() { return structuredClone(this.item); }
  async updateItem(_id, patch) {
    await new Promise(resolve => setTimeout(resolve, 5));
    this.item = { ...this.item, ...structuredClone(patch), modificationTime: this.item.modificationTime + 1 };
    return structuredClone(this.item);
  }
  async libraryInfo() { return { path: this.libraryPath, modificationTime: this.libraryModificationTime }; }
  async folderTree() { return structuredClone(this.folders); }
  async updateFolder(id, patch) {
    this.updateFolderCalls += 1;
    const visit = nodes => {
      for (const folder of nodes) {
        if (folder.id === id) return Object.assign(folder, structuredClone(patch));
        const child = visit(folder.children || []);
        if (child) return child;
      }
      return null;
    };
    const updated = visit(this.folders);
    this.libraryModificationTime += 1;
    return structuredClone(updated);
  }
}

test('serializes writes and merges edits to different fields', async () => {
  const base = { id: 'A', name: '原名', annotation: '', tags: ['a'], folders: [], modificationTime: 1 };
  const client = new FakeClient(base);
  const hub = new DataHub(client);
  const first = hub.mutate({ id: 'A', patch: { name: '窗口一' }, base });
  const second = hub.mutate({ id: 'A', patch: { annotation: '窗口二备注' }, base });
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.ok, true);
  assert.equal(two.ok, true);
  assert.equal(client.item.name, '窗口一');
  assert.equal(client.item.annotation, '窗口二备注');
});

test('stops a same-field overwrite and returns conflict details', async () => {
  const base = { id: 'A', name: '原名', tags: [], folders: [], modificationTime: 1 };
  const client = new FakeClient({ ...base, name: 'Eagle 中的新名字', modificationTime: 2 });
  const hub = new DataHub(client);
  const result = await hub.mutate({ id: 'A', patch: { name: '伴侣窗口的新名字' }, base });
  assert.equal(result.conflict, true);
  assert.equal(result.conflicts[0].field, 'name');
  assert.equal(client.item.name, 'Eagle 中的新名字');
});

test('intent-based tag update preserves concurrently added tags', async () => {
  const client = new FakeClient({ id: 'A', tags: ['原标签', '外部新增'], folders: [], modificationTime: 3 });
  const hub = new DataHub(client);
  await hub.mutateSet({ id: 'A', field: 'tags', add: ['伴侣新增'], remove: ['原标签'] });
  assert.deepEqual(client.item.tags.sort(), ['伴侣新增', '外部新增']);
});

test('folder auto tags follow Eagle getExtendTags: own, then ancestors, outermost first (P1-10)', () => {
  const tree = [{ id: 'P', tags: ['人物', '共用'], children: [
    { id: 'C', tags: ['共用', '近景'], children: [{ id: 'G', tags: [], children: [] }] },
    { id: 'N', children: [{ id: 'U', tags: ['子'], children: [] }] }
  ] }];
  assert.deepEqual(folderExtendTags(tree, 'C'), ['人物', '近景', '共用']);
  assert.deepEqual(folderExtendTags(tree, 'G'), ['人物', '近景', '共用']);
  assert.deepEqual(folderExtendTags(tree, 'U'), ['子'], 'an ancestor without a tags list ends the chain');
  assert.deepEqual(folderExtendTags(tree, 'missing'), []);
});

test('filing into a folder adds its auto tags the way Eagle classifies (P1-10)', async () => {
  const client = new FakeClient({ id: 'A', tags: ['已有'], folders: ['C'], modificationTime: 1 });
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: [{ id: 'P', tags: ['人物'], children: [{ id: 'C', tags: ['近景'], children: [] }] }, { id: 'X', tags: ['外景'], children: [] }] };
  await hub.mutateSet({ id: 'A', field: 'folders', add: ['C'], autoTags: 'joined' });
  assert.deepEqual(client.item.tags, ['已有'], 'menus add tags only for a folder the item newly joins');
  await hub.mutateSet({ id: 'A', field: 'folders', add: ['C'], autoTags: 'always' });
  assert.deepEqual(client.item.tags, ['已有', '人物', '近景'], 'a drop always applies them');
  await hub.mutateSet({ id: 'A', field: 'folders', add: ['X'], remove: ['C'], autoTags: 'joined' });
  assert.deepEqual(client.item.folders, ['X']);
  assert.deepEqual(client.item.tags, ['已有', '人物', '近景', '外景'], 'moving keeps earlier tags, like Eagle');
  await hub.mutateSet({ id: 'A', field: 'folders', add: ['P'] });
  assert.deepEqual(client.item.tags, ['已有', '人物', '近景', '外景'], 'copies and imports without autoTags stay untouched');
});

test('a successful edit is broadcast immediately to every window listener', async () => {
  const base = { id: 'A', name: '原名', tags: [], folders: [], modificationTime: 1 };
  const hub = new DataHub(new FakeClient(base));
  const changes = [];
  const invalidations = [];
  hub.on('items-changed', payload => changes.push(payload));
  hub.on('query-invalidated', payload => invalidations.push(payload));
  await hub.mutate({ id: 'A', patch: { name: '新名字' }, base, origin: 42 });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].items[0].name, '新名字');
  assert.equal(changes[0].origin, 42);
  assert.equal(invalidations.length, 1);
});

test('renames a folder through Eagle and broadcasts the refreshed folder tree', async () => {
  const client = new FakeClient({ id: 'A' });
  client.folders = [{ id: 'F', name: '原文件夹', children: [] }];
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: structuredClone(client.folders) };
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  const result = await hub.mutateFolder({
    id: 'F',
    name: '新文件夹',
    baseName: '原文件夹',
    libraryPath: '/library',
    origin: 42
  });

  assert.equal(result.ok, true);
  assert.equal(result.folder.name, '新文件夹');
  assert.equal(client.updateFolderCalls, 1);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].library.folders[0].name, '新文件夹');
  assert.equal(changes[0].origin, 42);
});

test('keeps a renamed folder in the published snapshot when Eagle briefly returns an incomplete tree', async () => {
  const client = new FakeClient({ id: 'A' });
  client.folders = [{ id: 'F', name: '原文件夹', children: [] }];
  const originalFolderTree = client.folderTree.bind(client);
  let folderTreeCalls = 0;
  client.folderTree = async () => {
    folderTreeCalls += 1;
    if (folderTreeCalls === 2) return [];
    return originalFolderTree();
  };
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: structuredClone(client.folders) };
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  const result = await hub.mutateFolder({
    id: 'F',
    name: '新文件夹',
    baseName: '原文件夹',
    libraryPath: '/library'
  });

  assert.equal(result.ok, true);
  assert.equal(result.folder.name, '新文件夹');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].library.folders[0].id, 'F');
  assert.equal(changes[0].library.folders[0].name, '新文件夹');
});

test('a poll that started before a folder rename cannot overwrite the newer snapshot', async () => {
  const client = new FakeClient({ id: 'A' });
  client.folders = [{ id: 'F', name: '原文件夹', children: [] }];
  let libraryInfoCalls = 0;
  let releasePoll;
  let pollStarted;
  const pollStartedPromise = new Promise(resolve => { pollStarted = resolve; });
  const originalLibraryInfo = client.libraryInfo.bind(client);
  client.libraryInfo = async () => {
    libraryInfoCalls += 1;
    if (libraryInfoCalls === 1) {
      pollStarted();
      return new Promise(resolve => { releasePoll = resolve; });
    }
    if (libraryInfoCalls === 2) return originalLibraryInfo();
    return originalLibraryInfo();
  };
  const hub = new DataHub(client);
  hub.library = { path: '/library', modificationTime: 1, folders: structuredClone(client.folders) };
  hub.lastModificationTime = 1;
  hub.connected = true;
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  const pollPromise = hub.poll();
  await pollStartedPromise;
  const rename = await hub.mutateFolder({
    id: 'F',
    name: '新文件夹',
    baseName: '原文件夹',
    libraryPath: '/library'
  });
  assert.equal(rename.ok, true);
  assert.equal(hub.library.folders[0].name, '新文件夹');

  releasePoll({ path: '/library', modificationTime: 1 });
  await pollPromise;

  assert.equal(changes.length, 1);
  assert.equal(changes[0].library.folders[0].name, '新文件夹');
  assert.equal(changes[0].revision, 1);
  assert.equal(hub.lastModificationTime, 2);
});

test('stops a stale folder rename and broadcasts the name currently in Eagle', async () => {
  const client = new FakeClient({ id: 'A' });
  client.folders = [{ id: 'F', name: 'Eagle 中的新名称', children: [] }];
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: [{ id: 'F', name: '旧名称', children: [] }] };
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  const result = await hub.mutateFolder({
    id: 'F',
    name: 'MultiView 的名称',
    baseName: '旧名称',
    libraryPath: '/library'
  });

  assert.equal(result.conflict, true);
  assert.equal(result.current.name, 'Eagle 中的新名称');
  assert.equal(client.updateFolderCalls, 0);
  assert.equal(changes[0].library.folders[0].name, 'Eagle 中的新名称');
});

test('tracks visible items from more than one window', () => {
  const hub = new DataHub(new FakeClient({ id: 'A' }));
  hub.setWatchedIds(1, ['A', 'B']);
  hub.setWatchedIds(2, ['C']);
  assert.deepEqual([...new Set([...hub.watchers.values()].flatMap(set => [...set]))].sort(), ['A', 'B', 'C']);
  hub.removeWatcher(1);
  assert.deepEqual([...hub.watchers.get(2)], ['C']);
});

test('visible-item polling keeps successful chunks when one chunk fails', async () => {
  let active = 0;
  let maximum = 0;
  const client = {
    async request(_path, { body }) {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 4));
      active -= 1;
      if (body.ids.includes('bad')) throw new Error('one chunk failed');
      return { data: body.ids.map(id => ({ id, modificationTime: 1 })) };
    }
  };
  const hub = new DataHub(client);
  const ids = Array.from({ length: 205 }, (_, index) => index === 100 ? 'bad' : `item-${index}`);
  hub.setWatchedIds('window-1', ids);
  await hub.refreshWatchedItems();
  assert.ok(maximum > 1);
  assert.ok(maximum <= 3);
  assert.equal(hub.itemCache.has('item-0'), true);
  assert.equal(hub.itemCache.has('item-204'), true);
  assert.equal(hub.itemCache.has('bad'), false);
});

test('folder-tree refresh failure keeps the app connected with the previous tree', async () => {
  const oldFolders = [{ id: 'old', name: 'Old' }];
  const client = {
    libraryInfo: async () => ({ path: '/library', modificationTime: 2 }),
    folderTree: async () => { throw new Error('temporary folder failure'); }
  };
  const hub = new DataHub(client);
  hub.library = { path: '/library', modificationTime: 1, folders: oldFolders };
  hub.lastModificationTime = 1;
  hub.connected = true;
  await hub.poll();
  assert.equal(hub.connected, true);
  assert.deepEqual(hub.library.folders, oldFolders);
  assert.equal(hub.lastModificationTime, 1, 'a failed folder read must not advance its success watermark');
  assert.equal(hub.folderTreeDirty, true);
});

test('polling retains the folder tree when the library metadata is unchanged', async () => {
  const client = new FakeClient({ id: 'A' });
  client.libraryInfo = async () => ({ path: '/library', modificationTime: 10 });
  client.folderTree = async () => { throw new Error('folder tree should not be reloaded'); };
  const hub = new DataHub(client);
  hub.connected = true;
  hub.lastModificationTime = 10;
  hub.library = { path: '/library', modificationTime: 10, folders: [{ id: 'folder-a' }] };
  await hub.poll();
  assert.deepEqual(hub.library.folders, [{ id: 'folder-a' }]);
});

test('a library switch clears item and window watcher caches before broadcasting the new tree', async () => {
  const client = new FakeClient({ id: 'A' });
  client.libraryInfo = async () => ({ path: '/new-library', modificationTime: 20 });
  client.folderTree = async () => [{ id: 'new-folder' }];
  const hub = new DataHub(client);
  hub.connected = true;
  hub.lastModificationTime = 10;
  hub.library = { path: '/old-library', modificationTime: 10, folders: [{ id: 'old-folder' }] };
  hub.itemCache.set('A', { id: 'A', name: 'old cached item' });
  hub.setWatchedIds(7, ['A']);
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  await hub.poll();

  assert.equal(hub.itemCache.size, 0);
  assert.equal(hub.watchers.size, 0);
  assert.deepEqual(hub.library.folders, [{ id: 'new-folder' }]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].libraryChanged, true);
});

test('a queued mutation is cancelled if Eagle changed libraries', async () => {
  const client = new FakeClient({ id: 'A', name: 'unchanged', modificationTime: 1 });
  client.libraryInfo = async () => ({ path: '/new-library', modificationTime: 20 });
  let updateCalls = 0;
  client.updateItem = async () => { updateCalls += 1; throw new Error('must not write'); };
  const hub = new DataHub(client);
  hub.library = { path: '/old-library' };

  await assert.rejects(
    hub.mutate({
      id: 'A',
      patch: { name: 'should not be written' },
      base: client.item,
      libraryPath: '/old-library'
    }),
    error => error.code === 'LIBRARY_CHANGED'
  );
  assert.equal(updateCalls, 0);
});

test('a stale library snapshot is re-read before a finished write is abandoned', async () => {
  const client = new FakeClient({ id: 'A', name: 'unchanged', modificationTime: 1 });
  let reads = 0;
  client.libraryInfo = async () => (++reads <= 2
    ? { path: '/library-rewriting', modificationTime: 5 }
    : { path: '/library', modificationTime: 5 });
  const hub = new DataHub(client);
  await hub.ensureLibraryPath('/library');
  assert.equal(reads, 3, 'the mismatch must be re-read until the snapshot settles');
});

test('a library that stays switched still cancels the queued write', async () => {
  const client = new FakeClient({ id: 'A', name: 'unchanged', modificationTime: 1 });
  client.libraryInfo = async () => ({ path: '/somewhere-else', modificationTime: 5 });
  const hub = new DataHub(client);
  await assert.rejects(hub.ensureLibraryPath('/library'), error => error.code === 'LIBRARY_CHANGED');
});

test('checks outside a batch always read, even right after another read', async () => {
  const client = countingLibraryClient({ id: 'A' });
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: [] };
  await hub.ensureLibraryPath('/library');
  await hub.ensureLibraryPath('/library');
  assert.equal(client.libraryReads, 2);
  client.libraryPath = '/other';
  await assert.rejects(hub.ensureLibraryPath('/library'), error => error.code === 'LIBRARY_CHANGED');
});

function countingLibraryClient(item) {
  const client = new FakeClient(item);
  client.libraryReads = 0;
  client.writes = [];
  const read = client.libraryInfo.bind(client);
  client.libraryInfo = async () => { client.libraryReads += 1; return read(); };
  client.items = new Map();
  client.getItem = async id => structuredClone(client.items.get(id) || { id, folders: [], tags: [], modificationTime: 1 });
  client.updateItem = async (id, patch) => {
    client.writes.push({ id, library: client.libraryPath });
    const next = { ...(client.items.get(id) || { id, folders: [], tags: [], modificationTime: 1 }), ...structuredClone(patch) };
    client.items.set(id, next);
    return structuredClone(next);
  };
  return client;
}

test('a batch of writes shares one fresh library check instead of three per item', async () => {
  const client = countingLibraryClient({ id: 'A' });
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: [] };
  const ids = Array.from({ length: 50 }, (_, index) => `I${index}`);
  const results = await Promise.all(ids.map(id => hub.mutateSet({ id, field: 'folders', add: ['F'], libraryPath: '/library' })));
  assert.ok(results.every(result => result.ok));
  assert.equal(client.writes.length, 50);
  assert.equal(client.libraryReads, 1, 'concurrent first checks share one read and the rest reuse it');
});

test('a library switch noticed mid-batch cancels every later write', async () => {
  const client = countingLibraryClient({ id: 'A' });
  const hub = new DataHub(client);
  client.folders = [{ id: 'F', children: [] }];
  client.appInfo = async () => ({ version: '4.0.0' });
  await hub.connect();
  assert.equal((await hub.mutateSet({ id: 'I1', field: 'folders', add: ['F'], libraryPath: '/library' })).ok, true);
  client.libraryPath = '/other';
  await hub.poll();
  assert.equal(hub.library.path, '/other');
  await assert.rejects(hub.mutateSet({ id: 'I2', field: 'folders', add: ['F'], libraryPath: '/library' }), error => error.code === 'LIBRARY_CHANGED');
  await assert.rejects(hub.mutate({ id: 'I3', patch: { name: 'x' }, base: {}, libraryPath: '/library' }), error => error.code === 'LIBRARY_CHANGED');
  assert.deepEqual(client.writes.map(write => write.id), ['I1']);
});

test('a switch nobody has polled yet is caught once the shared check expires', async () => {
  const client = countingLibraryClient({ id: 'A' });
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: [] };
  hub.libraryPathTrustMs = 40;
  await hub.mutateSet({ id: 'I1', field: 'folders', add: ['F'], libraryPath: '/library' });
  client.libraryPath = '/other';
  await new Promise(resolve => setTimeout(resolve, 60));
  await assert.rejects(hub.mutateSet({ id: 'I2', field: 'folders', add: ['F'], libraryPath: '/library' }), error => error.code === 'LIBRARY_CHANGED');
  assert.deepEqual(client.writes.map(write => write.id), ['I1']);
});

test('a failed read, an older disagreeing read or a MultiView switch withdraws the shared check', async () => {
  const client = countingLibraryClient({ id: 'A' });
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: [] };
  await hub.ensureLibraryPath('/library');
  assert.equal(hub.libraryPathTrusted('/library'), true);

  const fail = client.libraryInfo;
  client.libraryInfo = async () => { throw new Error('offline'); };
  await assert.rejects(hub.readLibraryInfo());
  assert.equal(hub.libraryPathTrusted('/library'), false);
  client.libraryInfo = fail;

  await hub.ensureLibraryPath('/library');
  hub.noteLibraryPath('/other', hub.libraryPathSeen.sentAt - 1, hub.libraryEpoch);
  assert.equal(hub.libraryPathTrusted('/library'), false);

  await hub.ensureLibraryPath('/library');
  hub.beginLibrarySwitch();
  const reads = client.libraryReads;
  await hub.ensureLibraryPath('/library', { reuse: true });
  await hub.ensureLibraryPath('/library', { reuse: true });
  assert.equal(client.libraryReads, reads + 2, 'every check reads while a switch is in progress');
  hub.endLibrarySwitch();
  await hub.ensureLibraryPath('/library', { reuse: true });
  assert.equal(client.libraryReads, reads + 2, 'after the switch a fresh read is shared again');

  await hub.ensureLibraryPath('/library');
  hub.libraryEpoch += 1;
  assert.equal(hub.libraryPathTrusted('/library'), false, 'a newer library epoch never reuses the old read');
});

test('connect broadcasts a library switch so already-open windows cannot remain on the old library', async () => {
  const client = new FakeClient({ id: 'A' });
  client.appInfo = async () => ({ version: '4.0' });
  client.libraryInfo = async () => ({ path: '/new-library', modificationTime: 30 });
  client.folderTree = async () => [{ id: 'new-folder' }];
  const hub = new DataHub(client);
  hub.library = { path: '/old-library', folders: [{ id: 'old-folder' }] };
  hub.itemCache.set('A', { id: 'A' });
  hub.setWatchedIds(9, ['A']);
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  await hub.connect();

  assert.equal(changes.length, 1);
  assert.equal(changes[0].library.path, '/new-library');
  assert.equal(hub.itemCache.size, 0);
  assert.equal(hub.watchers.size, 0);
});

test('supplemental API-created items remain visible when Eagle query omits byte-identical duplicates', async () => {
  class QueryClient {
    static matchesSearchConstraints(item, query) {
      return !query.folderId || (item.folders || []).includes(query.folderId);
    }
    async queryItems(query) {
      const data = [{ id: 'indexed', name: 'Indexed', folders: ['F'], modificationTime: 1 }];
      const offset = Number(query.offset) || 0;
      const limit = Number(query.limit) || 160;
      return { data: data.slice(offset, offset + limit), total: data.length, nextOffset: offset + data.length, hasMore: false };
    }
  }
  const hub = new DataHub(new QueryClient());
  hub.library = { path: '/library' };
  hub.setSupplementalItems('/library', [{ id: 'duplicate', name: 'Duplicate', folders: ['F'], modificationTime: 2 }]);

  const first = await hub.query({ folderId: 'F', offset: 0, limit: 1 });
  const second = await hub.query({ folderId: 'F', offset: 1, limit: 1 });
  assert.deepEqual(first.data.map(item => item.id), ['duplicate']);
  assert.deepEqual(second.data.map(item => item.id), ['indexed']);
  assert.equal(first.total, 2);
  assert.equal(second.total, 2);
});

test('supplemental items are pruned after Eagle begins returning them normally', async () => {
  class QueryClient {
    static matchesSearchConstraints() { return true; }
    async queryItems() {
      return { data: [{ id: 'duplicate', name: 'Duplicate', folders: ['F'] }], total: 1, nextOffset: 1, hasMore: false };
    }
  }
  const hub = new DataHub(new QueryClient());
  hub.library = { path: '/library' };
  hub.setSupplementalItems('/library', [{ id: 'duplicate', name: 'Duplicate', folders: ['F'] }]);
  const indexed = [];
  hub.on('supplemental-indexed', payload => indexed.push(payload));

  const page = await hub.query({ folderId: 'F', offset: 0, limit: 10 });
  assert.deepEqual(page.data.map(item => item.id), ['duplicate']);
  assert.equal(page.total, 1);
  assert.equal(hub.supplementalItems.size, 0);
  assert.deepEqual(indexed[0].ids, ['duplicate']);
});

test('renaming a nested parent folder retains its children hierarchy and updates in-place', async () => {
  const client = new FakeClient({ id: 'A' });
  client.folders = [{
    id: 'parent-1',
    name: '原父文件夹',
    children: [
      { id: 'child-1', name: '子文件夹 1', children: [] },
      { id: 'child-2', name: '子文件夹 2', children: [{ id: 'grandchild-1', name: '孙文件夹', children: [] }] }
    ]
  }];
  const hub = new DataHub(client);
  hub.library = { path: '/library', folders: structuredClone(client.folders) };
  const changes = [];
  hub.on('library-changed', payload => changes.push(payload));

  const result = await hub.mutateFolder({
    id: 'parent-1',
    name: '新父文件夹',
    baseName: '原父文件夹',
    libraryPath: '/library'
  });

  assert.equal(result.ok, true);
  assert.equal(result.folder.name, '新父文件夹');
  assert.equal(result.folder.children.length, 2);
  assert.equal(result.folder.children[1].children[0].id, 'grandchild-1');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].library.folders[0].name, '新父文件夹');
  assert.equal(changes[0].library.folders[0].children[0].id, 'child-1');
  assert.equal(changes[0].library.folders[0].children[1].children[0].id, 'grandchild-1');
});

test('default search uses the ready metadata index while preserving Eagle constraints', async () => {
  class QueryClient {
    static matchesSearchConstraints(item, query) { return !query.folderId || item.folders?.includes(query.folderId); }
    async queryItems() { throw new Error('Eagle text search should not run when metadata index is ready'); }
  }
  const metadataSearchIndex = {
    ready: true,
    libraryPath: '/library',
    async search(text, options) {
      assert.equal(text, 'artist:reoen');
      return { data: [{ id: 'match', folders: ['F'], name: 'old' }], total: 1, nextOffset: 1, hasMore: false, metadataIndexed: true };
    },
    on() { return () => {}; }
  };
  const hub = new DataHub(new QueryClient(), { metadataSearchIndex });
  hub.library = { path: '/library' };
  const page = await hub.query({ search: 'artist:reoen', folderId: 'F', offset: 0, limit: 20 });
  assert.deepEqual(page.data.map(item => item.id), ['match']);
  assert.equal(page.metadataIndexed, true);
});

test('search matches the names and descriptions of an item\'s folders, as Eagle\'s default search scope does', async () => {
  class QueryClient {
    static matchesSearchConstraints() { return true; }
  }
  let lookup = null;
  const metadataSearchIndex = {
    ready: true,
    libraryPath: '/library',
    async search(_text, options) { lookup = options.folderText; return { data: [], total: 0, nextOffset: 0, hasMore: false }; },
    async searchIds(_text, options) { lookup = options.folderText; return []; },
    on() { return () => {}; }
  };
  const hub = new DataHub(new QueryClient(), { metadataSearchIndex });
  hub.library = { path: '/library', folders: [
    { id: 'P', name: '素材', children: [{ id: 'M', name: '表情包', description: 'Reaction images', children: [] }] }
  ] };
  await hub.query({ search: '表情包', offset: 0, limit: 20 });
  assert.equal(lookup({ folders: ['M', 'gone'] }), '表情包\nReaction images');
  assert.equal(lookup({ folders: [] }), '');
  lookup = null;
  await hub.viewIds({ search: '表情包' });
  assert.equal(lookup({ folders: ['P'] }), '素材');
  // A renamed folder counts at once: the lookup follows the tree object.
  hub.library = { ...hub.library, folders: [{ id: 'P', name: '图片', children: [] }] };
  assert.equal(lookup({ folders: ['P'] }), '图片');
  // Imports Eagle has not indexed yet follow the same rule.
  hub.setSupplementalItems('/library', [{ id: 'fresh', name: 'x', folders: ['P'], modificationTime: 1 }]);
  assert.equal(hub.supplementalMatches(hub.supplementalItems.get('fresh'), { search: '图片' }), true);
  assert.equal(hub.supplementalMatches(hub.supplementalItems.get('fresh'), { search: '图片 y' }), false);
});

test('locateItem counts not-yet-indexed imports ahead of the Eagle order', async () => {
  class LocateClient {
    static matchesSearchConstraints(item, query) {
      return !query.folderId || (item.folders || []).includes(query.folderId);
    }
    async locateItemIndex(_query, id) { return { indexed: 0, later: 5 }[id] ?? -1; }
  }
  const hub = new DataHub(new LocateClient());
  hub.library = { path: '/library' };
  hub.setSupplementalItems('/library', [{ id: 'fresh', name: 'Fresh', folders: ['F'], modificationTime: 2 }]);
  assert.deepEqual(await hub.locateItem({ folderId: 'F' }, 'fresh'), { index: 0 });
  assert.deepEqual(await hub.locateItem({ folderId: 'F' }, 'later'), { index: 6 });
  assert.deepEqual(await hub.locateItem({ folderId: 'F' }, 'gone'), { index: -1 });
  assert.deepEqual(await hub.locateItem({ folderId: 'other' }, 'indexed'), { index: 0 }, 'non-matching imports do not shift the index');
});

// T-18 (H-02): a restarted host counts revisions from the start again, and
// its snapshots carry a new instance id so windows reset their counters.
test('a new hub instance restarts revisions and announces a different instance id', async () => {
  const makeHub = () => {
    const client = new FakeClient({ id: 'A' });
    client.appInfo = async () => ({ version: '4.0' });
    return new DataHub(client);
  };
  const first = makeHub();
  const firstChanges = [];
  first.on('library-changed', payload => firstChanges.push(payload));
  const connected = await first.connect({ notify: true });
  first.publishLibrarySnapshot({ ...first.library, modificationTime: 2 }, { notify: true });
  first.publishLibrarySnapshot({ ...first.library, modificationTime: 3 }, { notify: true });
  assert.ok(firstChanges.length >= 2);
  const lastRevision = firstChanges.at(-1).revision;
  assert.ok(lastRevision > firstChanges[0].revision, 'revisions grow within one host');
  assert.ok(firstChanges.every(change => change.hubInstance === first.instanceId));
  assert.equal(connected.hubInstance, first.instanceId);

  const restarted = makeHub();
  const restartedChanges = [];
  restarted.on('library-changed', payload => restartedChanges.push(payload));
  const reconnected = await restarted.connect({ notify: true });
  assert.notEqual(restarted.instanceId, first.instanceId);
  assert.equal(reconnected.hubInstance, restarted.instanceId);
  assert.ok(restartedChanges.length >= 1);
  assert.ok(restartedChanges[0].revision < lastRevision, 'the restarted host counts from the start again');
  assert.equal(restartedChanges[0].hubInstance, restarted.instanceId);
});

test('every classify entry asks for auto tags; drops always, menus for newly joined folders (P1-10)', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
  const body = name => { const start = source.indexOf(`async function ${name}(`); return source.slice(start, source.indexOf('\n}\n', start)); };
  assert.ok(body('addSelectionToFolder').includes("autoTags: 'joined'"));
  assert.ok(body('moveSelectionToFolder').includes("autoTags: 'joined'"));
  assert.ok(body('addItemsToFolder').includes("autoTags: 'always'"));
  assert.ok(body('handlePaneItemDrop').includes("autoTags: 'always'"));
  const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(main.includes("handleRPC('hub:mutate-set', (event, mutation) => hub.mutateSet({ ...mutation, origin: event.sender.id }))"));
});

test('viewIds lists not-yet-indexed imports first, then the API ids, once each (P6-02)', async () => {
  class IdsClient {
    static matchesSearchConstraints(item, query) {
      return !query.folderId || (item.folders || []).includes(query.folderId);
    }
    async viewItemIds() { return ['indexed', 'fresh']; }
  }
  const hub = new DataHub(new IdsClient());
  hub.library = { path: '/library' };
  hub.setSupplementalItems('/library', [
    { id: 'fresh', name: 'Fresh', folders: ['F'] },
    { id: 'other', name: 'Other', folders: ['G'] }
  ]);
  assert.deepEqual(await hub.viewIds({ folderId: 'F' }), ['fresh', 'indexed']);
});
