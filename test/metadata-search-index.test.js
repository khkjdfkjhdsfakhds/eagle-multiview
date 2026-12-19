'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { MetadataSearchIndex } = require('../lib/metadata-search-index');

async function makeIndex(t, items, metadataById, stealthById = new Map()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-metadata-index-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Map();
  for (const item of items) {
    const file = path.join(root, `${item.id}.${item.ext || 'png'}`);
    await fs.writeFile(file, 'fixture');
    files.set(item.id, file);
  }
  const client = {
    async listAllItems() { return items; },
    async fileURLForItem(item) { return pathToFileURL(files.get(item.id)).toString(); }
  };
  const index = new MetadataSearchIndex({
    directory: path.join(root, 'state'),
    client,
    readMetadata: async filePath => metadataById.get(path.basename(filePath).split('.')[0]) || null,
    readStealthMetadata: async filePath => stealthById.get(path.basename(filePath).split('.')[0]) || null
  });
  await index.start(path.join(root, 'library.library'));
  return { index, root };
}

test('metadata index searches Eagle fields and embedded prompt text together', async t => {
  const items = [
    { id: 'one', name: 'old-one', ext: 'png', tags: ['reference'], folders: ['folder-a'], modificationTime: 1 },
    { id: 'two', name: 'old-two', ext: 'png', tags: [], folders: ['folder-b'], modificationTime: 2 },
    { id: 'three', name: 'old-three', ext: 'png', tags: [], folders: [], modificationTime: 3 }
  ];
  const { index } = await makeIndex(t, items, new Map([
    ['one', { format: 'NovelAI', positive: 'artist:reoen, masterpiece', negative: 'lowres', params: { Seed: 'secret-seed' }, loras: [{ name: 'secret-lora' }], characters: [{ positive: 'artist:character' }] }],
    ['two', { format: 'NovelAI', positive: 'artist:fuzichoco, masterpiece', negative: '', params: {} }],
    ['three', null]
  ]));
  const all = await index.search('masterpiece', { limit: 10 });
  assert.deepEqual(all.data.map(item => item.id), ['one', 'two']);
  const artist = await index.search('artist:reoen', { limit: 10 });
  assert.deepEqual(artist.data.map(item => item.id), ['one']);
  const eagleField = await index.search('reference', { limit: 10 });
  assert.deepEqual(eagleField.data.map(item => item.id), ['one']);
  const characterPositive = await index.search('artist:character', { limit: 10 });
  assert.deepEqual(characterPositive.data.map(item => item.id), ['one']);
  for (const excluded of ['lowres', 'secret-seed', 'secret-lora', 'novelai']) {
    assert.equal((await index.search(excluded, { limit: 10 })).total, 0, `${excluded} should not be indexed`);
  }
});

test('metadata index also matches the names and descriptions of an item\'s folders, term by term', async t => {
  const items = [
    { id: 'one', name: 'cat-photo', ext: 'png', tags: [], folders: ['memes'], modificationTime: 1 },
    { id: 'two', name: 'dog-photo', ext: 'png', tags: [], folders: ['other'], modificationTime: 2 },
    { id: 'three', name: 'plain', ext: 'png', tags: [], folders: [], modificationTime: 3 }
  ];
  const { index } = await makeIndex(t, items, new Map());
  const folders = new Map([['memes', '表情包\nReaction Images'], ['other', '其他']]);
  const folderText = item => (item.folders || []).map(id => folders.get(id) || '').join('\n');
  const ids = async (query, options = {}) => (await index.search(query, { limit: 10, ...options })).data.map(item => item.id);
  assert.deepEqual(await ids('表情包'), [], 'without a folder lookup only the item\'s own text counts');
  assert.deepEqual(await ids('表情包', { folderText }), ['one']);
  assert.deepEqual(await ids('reaction', { folderText }), ['one'], 'descriptions count, case-insensitively');
  // Terms may match different fields: one in the folder, one in the name.
  assert.deepEqual(await ids('表情包 cat', { folderText }), ['one']);
  assert.deepEqual(await ids('表情包 dog', { folderText }), []);
  assert.deepEqual(await index.searchIds('photo 其他', { folderText }), ['two']);
});

test('metadata index paginates and persists across reloads', async t => {
  const items = Array.from({ length: 5 }, (_, index) => ({
    id: `item-${index}`, name: `image-${index}`, ext: 'png', tags: [], folders: [], modificationTime: index + 1
  }));
  const { index, root } = await makeIndex(t, items, new Map(items.map(item => [item.id, { positive: 'shared artist:demo' }])));
  const page = await index.search('artist:demo', { offset: 1, limit: 2 });
  assert.deepEqual(page.data.map(item => item.id), ['item-1', 'item-2']);
  assert.equal(page.total, 5);
  assert.equal(page.hasMore, true);

  const reloaded = new MetadataSearchIndex({
    directory: path.join(root, 'state'),
    client: { async listAllItems() { throw new Error('reload should use cache'); } },
    readMetadata: async () => null
  });
  assert.equal(await reloaded.load(path.join(root, 'library.library')), true);
  const cached = await reloaded.search('artist:demo', { limit: 10 });
  assert.equal(cached.total, 5);
});

test('deleted items do not appear in metadata results', async t => {
  const items = [{ id: 'deleted', name: 'gone', ext: 'png', isDeleted: true, tags: [], folders: [] }];
  const { index } = await makeIndex(t, items, new Map([['deleted', { positive: 'artist:gone' }]]));
  const result = await index.search('artist:gone', { limit: 10 });
  assert.equal(result.total, 0);
});

test('metadata index falls back to alpha-embedded prompt metadata', async t => {
  const items = [{ id: 'stealth', name: '001', ext: 'webp', tags: [], folders: [], modificationTime: 1 }];
  const { index } = await makeIndex(t, items, new Map(), new Map([
    ['stealth', { format: 'NovelAI', positive: '0.6::artist:nyong nyong ::, 0.8::artist:hiro (dismaless) ::' }]
  ]));
  const result = await index.search('artist:nyong nyong', { limit: 10 });
  assert.deepEqual(result.data.map(item => item.id), ['stealth']);
});

test('Bug 1: metadata index falls back to stealth prompts when public metadata is partial (model-only)', async t => {
  const items = [
    { id: 'both', name: '001', ext: 'png', size: 10, tags: [], folders: [], modificationTime: 1 },
    { id: 'partial-only', name: '002', ext: 'webp', size: 10, tags: [], folders: [], modificationTime: 1 }
  ];
  const metadataById = new Map([
    ['both', {
      format: 'NovelAI',
      positive: '',
      negative: '',
      characters: [],
      params: { Model: 'NovelAI Diffusion V5 0ADF9AB7', 'Model family': 'NAI V5 Full' },
      model: 'NovelAI Diffusion V5 0ADF9AB7',
      modelFamily: 'NAI V5 Full',
      partial: true
    }],
    ['partial-only', {
      format: 'NovelAI',
      positive: '',
      negative: '',
      characters: [],
      params: { Model: 'NovelAI Diffusion V5 0ADF9AB7', 'Model family': 'NAI V5 Full' },
      model: 'NovelAI Diffusion V5 0ADF9AB7',
      modelFamily: 'NAI V5 Full',
      partial: true
    }]
  ]);
  const stealthById = new Map([
    ['both', { format: 'NovelAI', positive: 'artist:stealth-alpha, moonlit spire', characters: [{ positive: 'char:aurora' }] }],
    ['partial-only', null]
  ]);
  const { index } = await makeIndex(t, items, metadataById, stealthById);

  const built = await index.search('artist:stealth-alpha', { limit: 10 });
  assert.deepEqual(built.data.map(item => item.id), ['both']);
  const charMatch = await index.search('char:aurora', { limit: 10 });
  assert.deepEqual(charMatch.data.map(item => item.id), ['both']);
  assert.equal((await index.search('0adf9ab7', { limit: 10 })).total, 0, 'model names remain unindexed');

  stealthById.set('both', { format: 'NovelAI', positive: 'refreshed stealth galaxy' });
  await index.refreshItem({ ...items[0], size: 20, modificationTime: 2 });
  const refreshed = await index.search('stealth galaxy', { limit: 10 });
  assert.deepEqual(refreshed.data.map(item => item.id), ['both']);
});

test('E-01: metadata edits reuse indexed prompt text, skip non-images and read few files at a time', async t => {
  const items = [
    { id: 'img', name: 'cat', ext: 'png', size: 10, tags: [], folders: [], modificationTime: 1 },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, name: `p${i}`, ext: 'png', size: 10, tags: [], folders: [], modificationTime: 1 })),
    { id: 'vid', name: 'clip', ext: 'mp4', size: 10, tags: [], folders: [], modificationTime: 1 }
  ];
  const { index } = await makeIndex(t, items, new Map([['img', { positive: 'Glowing nebula' }]]));
  let reads = 0, active = 0, peak = 0;
  index.readMetadata = async () => {
    reads += 1; active += 1; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active -= 1;
    return { positive: 'Fresh prompt' };
  };
  await index.refreshItem({ ...items[0], tags: ['space'], modificationTime: 2 });
  assert.equal(reads, 0, 'a tag edit does not read the original again');
  const tagged = await index.search('nebula space');
  assert.deepEqual(tagged.data.map(item => item.id), ['img'], 'old prompt text and the new tag are both searchable');
  await index.refreshItem({ ...items.at(-1), tags: ['x'], size: 99 });
  assert.equal(reads, 0, 'videos are never read');
  await Promise.all(items.slice(1, 9).map(item => index.refreshItem({ ...item, size: 11 })));
  assert.equal(reads, 8, 'a changed file is read again');
  assert.ok(peak <= 3, `at most three files at a time, saw ${peak}`);
});

test('a refresh queued for the previous library does not switch the index back (E-05)', async t => {
  const { index, root } = await makeIndex(t, [{ id: 'one', name: 'one', ext: 'png', tags: [], folders: [], modificationTime: 1 }], new Map());
  const first = path.join(root, 'library.library');
  const second = path.join(root, 'other.library');
  index.scheduleRefresh(first);
  await index.start(second);
  assert.equal(index.refreshTimer, null, 'switching library cancels the queued refresh');
  // A stale timer that slipped through is ignored too.
  index.scheduleRefresh(first);
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(index.libraryPath, path.resolve(second));
});

// A library whose mtime.json and item total the index can read, as Eagle's.
async function makeEagleLibrary(t, items) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-metadata-refresh-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const library = path.join(root, 'library.library');
  await fs.mkdir(library);
  const live = new Map(items.map(item => [item.id, { ...item }]));
  const calls = { list: 0, ids: [], totals: 0 };
  const writeStamps = async () => {
    const stamps = { all: live.size };
    for (const item of live.values()) if (item.lastModified) stamps[item.id] = item.lastModified;
    await fs.writeFile(path.join(library, 'mtime.json'), JSON.stringify(stamps));
  };
  await writeStamps();
  const client = {
    async listAllItems() { calls.list += 1; return [...live.values()].map(item => ({ ...item })); },
    async fileURLForItem() { return null; },
    async request(endpoint, { body }) {
      assert.equal(endpoint, '/api/v2/item/get');
      if (body.ids) {
        calls.ids.push(...body.ids);
        return { data: body.ids.map(id => live.get(id)).filter(item => item && !item.isDeleted).map(item => ({ ...item })) };
      }
      calls.totals += 1;
      return { data: [], total: live.size };
    }
  };
  const index = new MetadataSearchIndex({ directory: path.join(root, 'state'), client, readMetadata: async () => null });
  const writes = [];
  const writeSnapshot = index.writeSnapshot.bind(index);
  index.writeSnapshot = snapshot => { writes.push(snapshot.entries.length); return writeSnapshot(snapshot); };
  await index.start(library);
  return { index, library, live, calls, writes, writeStamps, root };
}

test('an Eagle-side change re-reads only the items whose mtime.json stamp moved', async t => {
  const items = Array.from({ length: 4 }, (_, i) => ({
    id: `i${i}`, name: `n${i}`, ext: 'mp4', tags: [], folders: [], modificationTime: 1, lastModified: 100 + i
  }));
  const { index, library, live, calls, writes, writeStamps } = await makeEagleLibrary(t, items);
  assert.equal(calls.list, 1);
  assert.equal(writes.length, 1, 'the first build is written right away');
  let readyEvents = 0;
  index.on('ready', () => { readyEvents += 1; });

  // Nothing changed: no listing, no item reads, no write, no ready event.
  await index.refresh(library, { recheck: false });
  assert.equal(calls.list, 1);
  assert.deepEqual(calls.ids, []);
  assert.equal(readyEvents, 0);

  // MultiView's own edit: refreshItem already applied it, so the refresh
  // reads that one item, finds it equal and neither rebuilds nor emits.
  Object.assign(live.get('i1'), { tags: ['mine'], modificationTime: 2, lastModified: 200 });
  await index.refreshItem({ ...live.get('i1') }, library);
  await writeStamps();
  await index.refresh(library, { recheck: false });
  assert.deepEqual(calls.ids, ['i1']);
  assert.equal(calls.list, 1);
  assert.equal(readyEvents, 0);
  assert.deepEqual((await index.search('mine')).data.map(item => item.id), ['i1']);

  // An edit made in Eagle: indexed incrementally, windows told once.
  calls.ids.length = 0;
  Object.assign(live.get('i2'), { tags: ['eagle-edit'], modificationTime: 3, lastModified: 300 });
  await writeStamps();
  await index.refresh(library, { recheck: false });
  assert.deepEqual(calls.ids, ['i2']);
  assert.equal(calls.list, 1);
  assert.equal(readyEvents, 1);
  assert.deepEqual((await index.search('eagle-edit')).data.map(item => item.id), ['i2']);

  // An added item changes the total: full reconcile.
  live.set('new', { id: 'new', name: 'fresh', ext: 'mp4', tags: [], folders: [], modificationTime: 4, lastModified: 400 });
  await writeStamps();
  await index.refresh(library, { recheck: false });
  assert.equal(calls.list, 2);
  assert.deepEqual((await index.search('fresh')).data.map(item => item.id), ['new']);

  // A trashed item is not returned by id: full reconcile drops it from results.
  Object.assign(live.get('i3'), { isDeleted: true, modificationTime: 5, lastModified: 500 });
  await writeStamps();
  await index.refresh(library, { recheck: false });
  assert.equal(calls.list, 3);
  assert.equal((await index.search('n3')).total, 0);
});

test('saves are throttled, flushed at quit and readable as before', async t => {
  const items = Array.from({ length: 3 }, (_, i) => ({
    id: `i${i}`, name: `n${i}`, ext: 'mp4', tags: [], folders: [], modificationTime: 1, lastModified: 100
  }));
  const { index, library, writes, root } = await makeEagleLibrary(t, items);
  assert.equal(writes.length, 1);
  for (let round = 0; round < 5; round += 1) {
    await index.refreshItem({ ...items[0], tags: [`t${round}`], modificationTime: 10 + round }, library);
  }
  assert.ok(index.saveTimer, 'edits wait for one throttled save');
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(writes.length, 1, 'no second write inside the interval');
  // An unchanged item is not a change.
  const pending = index.changes;
  await index.refreshItem({ ...items[0], tags: ['t4'], modificationTime: 14 }, library);
  assert.equal(index.changes, pending);

  assert.equal(index.flushSync(), true, 'quit writes the pending edits');
  assert.equal(index.saveTimer, null);
  assert.equal(index.flushSync(), false, 'nothing left after that');
  const reloaded = new MetadataSearchIndex({ directory: path.join(root, 'state'), client: {}, readMetadata: async () => null });
  assert.equal(await reloaded.load(library), true);
  assert.deepEqual((await reloaded.search('t4')).data.map(item => item.id), ['i0']);
  const entries = JSON.parse(await fs.readFile(reloaded.filePath(), 'utf8')).entries;
  assert.equal(entries.length, 3);
});

test('a new position alone is not written, and leaving a library saves its edits first', async t => {
  const items = Array.from({ length: 3 }, (_, i) => ({
    id: `i${i}`, name: `n${i}`, ext: 'mp4', tags: [], folders: [], modificationTime: 1
  }));
  const { index, library, live, writes, root } = await makeEagleLibrary(t, items);
  const before = index.changes;
  // Same items, listed in another order.
  const reversed = [...live.values()].reverse();
  live.clear();
  for (const item of reversed) live.set(item.id, item);
  await index.start(library);
  assert.equal(index.changes, before);
  assert.deepEqual((await index.search('n')).data.map(item => item.id), ['i2', 'i1', 'i0'], 'search order follows the new listing');

  await index.refreshItem({ ...live.get('i0'), tags: ['kept'], modificationTime: 9 }, library);
  const other = path.join(root, 'other.library');
  await index.start(other);
  await index.saveQueue;
  assert.equal(writes.at(-2), 3, 'the edits of the library being left were written');
  const reloaded = new MetadataSearchIndex({ directory: path.join(root, 'state'), client: {}, readMetadata: async () => null });
  assert.equal(await reloaded.load(library), true);
  assert.deepEqual((await reloaded.search('kept')).data.map(item => item.id), ['i0']);
});
