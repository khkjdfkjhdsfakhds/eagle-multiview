'use strict';
// Perf batch 2, item 7: a selection's folder/tag delta goes to the main
// process as one call (DataHub.mutateSetBatch). The library is checked when
// the batch starts and once its writes are done, the items are written a few
// at a time, every window hears about the batch once, and each item still
// reports on its own (auto tags, what it replaced for 撤销, failures).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DataHub } = require('../lib/data-hub');

function batchClient(items, folders = []) {
  const client = {
    libraryPath: '/library',
    libraryReads: 0,
    writes: [],
    inFlight: 0,
    maxInFlight: 0,
    failIds: new Set(),
    async appInfo() { return { version: '4.0.0' }; },
    async libraryInfo() { client.libraryReads += 1; return { path: client.libraryPath, modificationTime: 1 }; },
    async folderTree() { return structuredClone(folders); },
    async getItem(id) {
      if (!items[id]) throw new Error(`素材 ${id} 不存在`);
      return structuredClone(items[id]);
    },
    async updateItem(id, patch) {
      client.inFlight += 1;
      client.maxInFlight = Math.max(client.maxInFlight, client.inFlight);
      await new Promise(resolve => setTimeout(resolve, 3));
      client.inFlight -= 1;
      if (client.failIds.has(id)) throw new Error('Eagle 拒绝了写入');
      client.writes.push({ id, patch: structuredClone(patch), library: client.libraryPath });
      Object.assign(items[id], structuredClone(patch));
      return structuredClone(items[id]);
    }
  };
  return client;
}

function libraryItems(count, fields = {}) {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`I${index}`, { id: `I${index}`, folders: ['src'], tags: ['原有'], ...structuredClone(fields) }]));
}

function recordEvents(hub) {
  const events = { itemsChanged: [], queryInvalidated: [], tagsTouched: [] };
  hub.on('items-changed', payload => events.itemsChanged.push(payload));
  hub.on('query-invalidated', payload => events.queryInvalidated.push(payload));
  hub.on('item-tags-touched', payload => events.tagsTouched.push(payload));
  return events;
}

test('a batch move checks the library twice, writes a few at a time and announces itself once', async () => {
  const items = libraryItems(40);
  const folders = [{ id: 'src', name: '源', children: [] }, { id: 'dst', name: '目标', tags: ['自动'], children: [] }];
  const client = batchClient(items, folders);
  const hub = new DataHub(client);
  await hub.connect();
  client.libraryReads = 0;
  const events = recordEvents(hub);
  const ids = Object.keys(items);
  const { results } = await hub.mutateSetBatch({ ids, field: 'folders', add: ['dst'], remove: ['src'], autoTags: 'always', libraryPath: '/library', origin: 7 });

  assert.equal(results.length, 40);
  assert.ok(results.every(result => result.ok));
  assert.deepEqual(results.map(result => result.id), ids, 'results keep the order of the request');
  assert.deepEqual(results[0].item.folders, ['dst']);
  assert.deepEqual(results[0].item.tags, ['原有', '自动'], 'the target folder auto tags come with it');
  assert.deepEqual(results[0].previous, { folders: ['src'], tags: ['原有'] }, 'what the write replaced, for 撤销');
  assert.equal(client.writes.length, 40);
  assert.equal(client.libraryReads, 2, 'one fresh check at the start and one once the writes are done');
  assert.ok(client.maxInFlight > 1 && client.maxInFlight <= 8, `bounded concurrency, saw ${client.maxInFlight}`);

  assert.equal(events.itemsChanged.length, 1, 'one items-changed for the whole batch');
  assert.equal(events.itemsChanged[0].items.length, 40);
  assert.equal(events.itemsChanged[0].origin, 7);
  assert.equal(events.itemsChanged[0].source, 'multiview');
  assert.equal(events.queryInvalidated.length, 1, 'one query-invalidated for the whole batch');
  assert.deepEqual(events.queryInvalidated[0], { reason: 'folders-delta', ids, libraryPath: '/library' });
  assert.equal(events.tagsTouched.length, 1);
  assert.deepEqual(events.tagsTouched[0].names, ['自动']);
  assert.ok(hub.itemCache.get('I0')?.folders.includes('dst'), 'the hub cache sees the new folders');
});

test('one failing item leaves the rest of the batch filed and says why', async () => {
  const items = libraryItems(6);
  const client = batchClient(items, [{ id: 'src', children: [] }, { id: 'dst', children: [] }]);
  const hub = new DataHub(client);
  await hub.connect();
  const events = recordEvents(hub);
  client.failIds.add('I2');
  const { results } = await hub.mutateSetBatch({ ids: [...Object.keys(items), 'missing'], field: 'folders', add: ['dst'], remove: ['src'], libraryPath: '/library' });

  assert.deepEqual(results.filter(result => !result.ok).map(result => result.id), ['I2', 'missing']);
  assert.match(results.find(result => result.id === 'I2').error.message, /拒绝/);
  assert.match(results.find(result => result.id === 'missing').error.message, /不存在/);
  assert.equal(results.filter(result => result.ok).length, 5);
  assert.deepEqual(items.I2.folders, ['src'], 'the failed item is untouched');
  assert.equal(events.itemsChanged.length, 1);
  assert.deepEqual(events.itemsChanged[0].items.map(item => item.id), ['I0', 'I1', 'I3', 'I4', 'I5'], 'only written items are announced');
});

test('a library switch before the batch writes nothing; one noticed at the end announces nothing', async () => {
  const items = libraryItems(5);
  const client = batchClient(items, [{ id: 'dst', children: [] }]);
  const hub = new DataHub(client);
  await hub.connect();
  const events = recordEvents(hub);
  client.libraryPath = '/other';
  await assert.rejects(hub.mutateSetBatch({ ids: Object.keys(items), field: 'folders', add: ['dst'], libraryPath: '/library' }), error => error.code === 'LIBRARY_CHANGED');
  assert.equal(client.writes.length, 0);

  client.libraryPath = '/library';
  const update = client.updateItem;
  client.updateItem = async (id, patch) => {
    const result = await update(id, patch);
    if (client.writes.length === Object.keys(items).length) client.libraryPath = '/other';
    return result;
  };
  hub.libraryPathTrustMs = 60000;
  await assert.rejects(hub.mutateSetBatch({ ids: Object.keys(items), field: 'folders', add: ['dst'], libraryPath: '/library' }), error => error.code === 'LIBRARY_CHANGED');
  assert.equal(events.itemsChanged.length, 0, 'a batch that ended in another library is not announced');
  assert.equal(events.queryInvalidated.length, 0);
});

test('a batch shares the per-item write queue, so it never races a single edit of the same item', async () => {
  const items = libraryItems(3);
  const client = batchClient(items, [{ id: 'a', children: [] }, { id: 'b', children: [] }]);
  const hub = new DataHub(client);
  await hub.connect();
  const single = hub.mutateSet({ id: 'I1', field: 'folders', add: ['a'], libraryPath: '/library' });
  const batch = hub.mutateSetBatch({ ids: ['I0', 'I1', 'I2'], field: 'folders', add: ['b'], libraryPath: '/library' });
  await Promise.all([single, batch]);
  assert.deepEqual(items.I1.folders.sort(), ['a', 'b', 'src'], 'both deltas land on I1');
});

test('tag batches keep the tag tally and the per-item publish shape for single writes', async () => {
  const items = libraryItems(2);
  const client = batchClient(items);
  const hub = new DataHub(client);
  await hub.connect();
  const events = recordEvents(hub);
  await hub.mutateSetBatch({ ids: ['I0', 'I1'], field: 'tags', add: ['新'], remove: ['原有'], libraryPath: '/library' });
  assert.deepEqual(events.tagsTouched[0].names.sort(), ['原有', '新'].sort());
  assert.deepEqual(events.queryInvalidated[0], { reason: 'tags-delta', ids: ['I0', 'I1'], libraryPath: '/library' });
  await hub.mutateSet({ id: 'I0', field: 'tags', add: ['再'], libraryPath: '/library' });
  assert.deepEqual(events.queryInvalidated[1], { reason: 'tags-delta', id: 'I0', libraryPath: '/library' }, 'a single write still names its id');
});

test('the batch is one RPC on every transport, desktop and web alike', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const shim = fs.readFileSync(path.join(root, 'src', 'web-shim.js'), 'utf8');
  assert.ok(main.includes("handleRPC('hub:mutate-set-batch', (event, mutation) => hub.mutateSetBatch({ ...mutation, origin: event.sender.id }));"));
  const hostOnly = main.slice(main.indexOf('const HOST_ONLY_CHANNELS'), main.indexOf(']);', main.indexOf('const HOST_ONLY_CHANNELS')));
  assert.equal(hostOnly.includes('mutate-set-batch'), false, 'web clients may file items too');
  assert.ok(preload.includes("mutateSetBatch: mutation => ipcRenderer.invoke('hub:mutate-set-batch', mutation),"));
  assert.ok(shim.includes("mutateSetBatch: mutation => invoke('hub:mutate-set-batch', [mutation]),"));
  const renderer = fs.readFileSync(path.join(root, 'src', 'renderer.js'), 'utf8');
  assert.equal(renderer.includes('window.eagleMV.mutateSet('), false, 'renderer selection writes all go through the batch');
});
