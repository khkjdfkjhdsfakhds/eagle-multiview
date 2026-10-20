'use strict';

// Poll relief (perf batch 2, item 9): the hub stats Eagle's files instead of
// rereading library/info on every poll, and windows get a slimmer snapshot.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { DataHub } = require('../lib/data-hub');
const { clientLibrary, clientFolder } = require('../lib/client-library');

class ProbeClient {
  constructor() {
    this.libraryPath = '/probe.library';
    this.modificationTime = 1;
    this.folders = [{ id: 'F1', name: '一', children: [] }];
    this.calls = { libraryInfo: 0, folderTree: 0, appInfo: 0 };
    this.appUp = true;
  }
  async appInfo() {
    this.calls.appInfo += 1;
    if (!this.appUp) throw new Error('down');
    return { version: 'probe' };
  }
  async libraryInfo() {
    this.calls.libraryInfo += 1;
    return { path: this.libraryPath, name: 'probe', modificationTime: this.modificationTime };
  }
  async folderTree() {
    this.calls.folderTree += 1;
    return structuredClone(this.folders);
  }
}

function probeHub() {
  const client = new ProbeClient();
  const files = new Map([
    [path.join(client.libraryPath, 'metadata.json'), { mtimeMs: 1, size: 10, ino: 1 }],
    ['/Eagle/Settings', { mtimeMs: 1, size: 5, ino: 2 }]
  ]);
  const stats = [];
  const hub = new DataHub(client, {
    libraryProbe: {
      settingsPath: '/Eagle/Settings',
      stat: async file => {
        stats.push(file);
        const stat = files.get(file);
        if (!stat) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return stat;
      }
    }
  });
  const touch = file => {
    const stat = files.get(file);
    files.set(file, { ...stat, mtimeMs: stat.mtimeMs + 1 });
  };
  return { hub, client, files, stats, touch, metadataPath: path.join(client.libraryPath, 'metadata.json') };
}

test('polls skip library/info while metadata.json and Eagle Settings are unchanged, but still check Eagle is up', async () => {
  const { hub, client } = probeHub();
  await hub.connect();
  const events = [];
  hub.on('library-changed', payload => events.push(payload));
  await hub.poll(); // first probe: no recorded signatures yet, so it reads
  assert.equal(client.calls.libraryInfo, 2);
  for (let index = 0; index < 4; index += 1) await hub.poll();
  assert.equal(client.calls.libraryInfo, 2, 'unchanged files: no library/info');
  assert.equal(client.calls.folderTree, 1);
  assert.ok(client.calls.appInfo >= 5, 'each skipped poll asks app/info instead');
  assert.equal(events.length, 0);
  assert.equal(hub.connected, true);
});

test('a rewritten metadata.json is read on the next poll and a new modificationTime refreshes the tree', async () => {
  const { hub, client, touch, metadataPath } = probeHub();
  await hub.connect();
  await hub.poll();
  const events = [];
  hub.on('library-changed', payload => events.push(payload));
  client.modificationTime = 2;
  client.folders = [{ id: 'F1', name: '改名', children: [] }];
  await hub.poll();
  assert.equal(events.length, 0, 'no stat change: the change waits');
  touch(metadataPath);
  await hub.poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].library.folders[0].name, '改名');
  assert.equal(hub.lastModificationTime, 2);
  const reads = client.calls.libraryInfo;
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads, 'the new signature is recorded once applied');
});

test('library/info is still read at least every few seconds, and when the probe cannot stat', async () => {
  const { hub, client, files, metadataPath } = probeHub();
  await hub.connect();
  await hub.poll();
  const reads = client.calls.libraryInfo;
  hub.lastFullReadAt = Date.now() - hub.fullReadIntervalMs - 1;
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 1, 'periodic full read');
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 1);
  files.delete(metadataPath);
  await hub.poll();
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 3, 'no metadata.json to stat: every poll reads');
});

test('a changed Eagle Settings file (Eagle opening another library) keeps every poll reading until the switch lands', async () => {
  const { hub, client, touch } = probeHub();
  await hub.connect();
  await hub.poll();
  const events = [];
  hub.on('library-changed', payload => events.push(payload));
  touch('/Eagle/Settings');
  await hub.poll();
  const reads = client.calls.libraryInfo;
  await hub.poll();
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 2, 'Eagle is still loading: keep reading');
  client.libraryPath = '/other.library';
  client.folders = [{ id: 'F9', name: '另一个库', children: [] }];
  await hub.poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].libraryChanged, true);
  assert.equal(events[0].library.path, '/other.library');
  hub.fullReadUntil = 0;
  // The new library's metadata.json has no signature yet.
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 4);
});

test('a probed read that a newer snapshot overtakes is not recorded, so the next poll reads again', async () => {
  const { hub, client, touch, metadataPath } = probeHub();
  await hub.connect();
  await hub.poll();
  touch(metadataPath);
  const original = client.libraryInfo.bind(client);
  client.libraryInfo = async () => {
    const library = await original();
    hub.beginSnapshotWrite();
    hub.endSnapshotWrite();
    return library;
  };
  await hub.poll();
  client.libraryInfo = original;
  const reads = client.calls.libraryInfo;
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 1);
});

test('a skipped poll still reports Eagle going away, and the next poll after it returns reads in full', async () => {
  const { hub, client } = probeHub();
  await hub.connect();
  await hub.poll();
  const statuses = [];
  hub.on('status', payload => statuses.push(payload.connected));
  client.appUp = false;
  await hub.poll();
  assert.deepEqual(statuses, [false]);
  assert.equal(hub.connected, false);
  client.appUp = true;
  const reads = client.calls.libraryInfo;
  await hub.poll();
  assert.equal(client.calls.libraryInfo, reads + 1);
  assert.deepEqual(statuses, [false, true]);
});

test('batch path checks stay as strict when polls skip library/info: an expired check reads again', async () => {
  const { hub, client } = probeHub();
  await hub.connect();
  await hub.poll();
  await hub.poll();
  const reads = client.calls.libraryInfo;
  await hub.ensureLibraryPath('/probe.library', { reuse: true });
  assert.equal(client.calls.libraryInfo, reads, 'a read within the trust window vouches');
  hub.libraryPathSeen = { ...hub.libraryPathSeen, sentAt: Date.now() - hub.libraryPathTrustMs - 1 };
  await hub.poll();
  await hub.ensureLibraryPath('/probe.library', { reuse: true });
  assert.equal(client.calls.libraryInfo, reads + 1, 'skipped polls never extend the trust');
  client.libraryPath = '/switched.library';
  hub.libraryPathSeen = { ...hub.libraryPathSeen, sentAt: Date.now() - hub.libraryPathTrustMs - 1 };
  await assert.rejects(hub.ensureLibraryPath('/probe.library', { reuse: true }), error => error.code === 'LIBRARY_CHANGED');
});

test('without a library probe every poll reads library/info as before', async () => {
  const client = new ProbeClient();
  const hub = new DataHub(client);
  await hub.connect();
  await hub.poll();
  await hub.poll();
  await hub.poll();
  assert.equal(client.calls.libraryInfo, 4);
  assert.equal(client.calls.appInfo, 1);
});

test('the client snapshot drops Eagle view state, keeps every field windows read, and leaves the hub tree intact', () => {
  const cover = '<img class="sub-folder-cover " src="file:///x.library/images/ITEM01.info/a_thumbnail.png">';
  const folder = {
    id: 'F1', name: '文件夹', description: '说明', tags: ['自动'], extendTags: ['自动'], password: '', passwordTips: '',
    iconColor: 'red', coverId: 'ITEM02', covers: [cover], orderBy: 'NAME', sortIncrease: false, imageCount: 3,
    descendantImageCount: 5, pinyin: 'wenjianjia', modificationTime: 9, size: 1, depth: 0, parent: undefined,
    guidelines: [{}], styles: { depth: 0 }, images: ['A'], imagesMappings: { A: true }, vstype: 'folder',
    isVisible: true, isExpand: true, newFolderName: 'x', $$hashKey: 'object:1',
    children: [{ id: 'F2', name: '子', covers: [], styles: {}, children: [] }]
  };
  const library = { path: '/x.library', name: 'x', modificationTime: 9, smartFolders: [{ id: 'S' }], quickAccess: [{ id: 'F1' }], tagsGroups: [{ id: 'G' }], folders: [folder] };
  const before = JSON.stringify(library);
  const slim = clientLibrary(library);
  assert.equal(JSON.stringify(library), before, 'the hub keeps Eagle objects');
  assert.deepEqual(Object.keys(slim).sort(), Object.keys(library).sort());
  const [result] = slim.folders;
  for (const field of ['guidelines', 'styles', 'images', 'imagesMappings', 'vstype', 'isVisible', 'isExpand', 'newFolderName', '$$hashKey']) {
    assert.equal(field in result, false, field);
  }
  for (const field of ['id', 'name', 'description', 'tags', 'extendTags', 'password', 'passwordTips', 'iconColor', 'coverId', 'orderBy', 'sortIncrease', 'imageCount', 'descendantImageCount', 'pinyin', 'modificationTime']) {
    assert.deepEqual(result[field], folder[field], field);
  }
  assert.deepEqual(result.covers, ['ITEM01'], 'covers keeps its length and names the cover item');
  assert.deepEqual(result.children, [{ id: 'F2', name: '子', covers: [], children: [] }]);
  assert.deepEqual(clientFolder(folder, { children: false }).children, []);
  assert.ok(JSON.stringify(slim).length < before.length);
});
