'use strict';
// Perf batch 2, item 9: what the main process sends windows about the library.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadMain } = require('../test-support/main-data-harness.cjs');

const cover = '<img class="sub-folder-cover " src="file:///fixture.library/images/COVER1.info/a_thumbnail.png">';
const eagleFolder = (id, children = []) => ({ id, name: id, covers: [cover], styles: { depth: 0 }, guidelines: [{}], imagesMappings: {}, children });

test('windows get a slim library snapshot and status while the hub keeps Eagle objects', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-snapshot-rpc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const main = loadMain(root), messages = [];
  main.addFakeWindow({ isDestroyed: () => false, webContents: { send: (...args) => messages.push(args) } });
  const library = { path: '/fixture.library', name: 'fixture', modificationTime: 1, folders: [eagleFolder('A', [eagleFolder('B')])] };
  main.hub.library = library;
  main.hub.emit('status', { connected: true, app: { version: 'x' }, library });
  const status = messages.find(([channel]) => channel === 'hub:status')[1];
  assert.equal('library' in status, false);
  assert.equal(status.connected, true);
  main.hub.emit('library-changed', { library, libraryChanged: false, source: 'eagle', revision: 1 });
  const changed = messages.find(([channel]) => channel === 'hub:library-changed')[1];
  assert.deepEqual(changed.library.folders[0].covers, ['COVER1']);
  assert.equal('styles' in changed.library.folders[0].children[0], false);
  assert.equal(changed.revision, 1);
  assert.equal(main.hub.library.folders[0].covers[0], cover, 'folder covers are still resolved from Eagle markup');
  main.hub.connect = async () => ({ app: {}, library, revision: 2 });
  main.hub.ensureLibraryPath = async () => {};
  const connected = await main.rpcRegistry.get('hub:connect')({});
  assert.deepEqual(connected.library.folders[0].children[0].covers, ['COVER1']);
  assert.equal(connected.revision, 2);
});

test('windows reacting to one library change share one listRecent read, without subtrees', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-recent-rpc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const main = loadMain(root);
  main.hub.library = { path: '/fixture.library', folders: [] };
  let reads = 0;
  main.client.listRecentFolders = async () => { reads += 1; return [eagleFolder('A', [eagleFolder('B')])]; };
  const rpc = main.rpcRegistry.get('hub:recent-folders');
  const [first, second] = await Promise.all([rpc({}), rpc({})]);
  assert.equal(reads, 1);
  assert.deepEqual(first, [{ id: 'A', name: 'A', covers: ['COVER1'], children: [] }]);
  assert.deepEqual(second, first);
  main.hub.snapshotRevision += 1;
  await rpc({});
  assert.equal(reads, 2, 'a newer snapshot reads again');
  main.client.listRecentFolders = async () => { reads += 1; throw new Error('down'); };
  main.hub.snapshotRevision += 1;
  await assert.rejects(rpc({}));
  main.client.listRecentFolders = async () => { reads += 1; return []; };
  assert.deepEqual(await rpc({}), [], 'a failed read is not shared');
  assert.equal(reads, 4);
});
