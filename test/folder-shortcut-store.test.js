'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-shortcuts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state', 'folder-shortcuts.json');
  return { file, store: new FolderShortcutStore(file), libraryPath: path.join(dir, 'A.library') };
}

test('serializes competing revisions, preserves no-ops and reloads resolved keys', async t => {
  const { file, store, libraryPath } = await fixture(t);
  const input = { libraryPath: `${libraryPath}/../A.library`, revision: 0, parentId: null, targetFolderIds: ['b', 'b'] };
  const [created, stale] = await Promise.all([store.create(input), store.create({ ...input, targetFolderIds: ['c'] })]);
  assert.equal(created.revision, 1);
  assert.match(created.shortcuts[0].id, /^sc_/);
  assert.deepEqual(created.shortcuts, [{
    id: created.shortcuts[0].id, targetFolderId: 'b', parentId: null, beforeFolderId: null, createdRevision: 1, modifiedRevision: 1
  }]);
  assert.equal(stale.conflict, true);
  assert.deepEqual(stale.shortcuts, created.shortcuts);
  const before = await fs.readFile(file, 'utf8');
  assert.equal((await store.remove({ libraryPath, revision: 1, shortcutIds: ['sc_missing'] })).revision, 1);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.deepEqual(JSON.parse(before), { version: 1, libraries: { [libraryPath]: { revision: 1, shortcuts: created.shortcuts } } });
  const restarted = new FolderShortcutStore(file);
  assert.deepEqual(await restarted.get(libraryPath), { revision: 1, shortcuts: created.shortcuts });
  assert.deepEqual(await restarted.get(`${libraryPath}-other`), { revision: 0, shortcuts: [] });
  const removed = await restarted.remove({ libraryPath, revision: 1, shortcutIds: [created.shortcuts[0].id] });
  assert.deepEqual(removed.shortcuts, []);
  assert.equal(removed.revision, 2);
});

test('keeps memory and revision intact after a failed write and permits retry', async t => {
  const { file, store, libraryPath } = await fixture(t);
  const input = { libraryPath, revision: 0, parentId: null, targetFolderIds: ['b'] };
  await store.get(libraryPath);
  await fs.writeFile(path.dirname(file), 'blocked');
  await assert.rejects(store.create(input));
  assert.deepEqual(await store.get(libraryPath), { revision: 0, shortcuts: [] });
  await fs.unlink(path.dirname(file));
  assert.equal((await store.create(input)).revision, 1);
  await assert.rejects(store.create({ ...input, revision: 1, targetFolderIds: ['__proto__'] }), /参数无效/);
  assert.equal((await store.get(libraryPath)).revision, 1);
});

test('conditional removal ignores unrelated revisions and conflicts atomically on changed records', async t => {
  const { store, libraryPath } = await fixture(t);
  const input = { libraryPath, revision: 0, parentId: null, targetFolderIds: ['a', 'b'] };
  const { affected } = await store.create(input);
  const expectedRecords = affected.map(({ id, modifiedRevision }) => ({ id, modifiedRevision }));
  const unrelated = await store.create({ ...input, revision: 1, targetFolderIds: ['c'] });
  const stale = expectedRecords.map(record => ({ ...record }));
  stale[1].modifiedRevision += 1;
  assert.equal((await store.remove({ libraryPath, expectedRecords: stale })).conflict, true);
  assert.deepEqual((await store.get(libraryPath)).shortcuts, unrelated.shortcuts);
  const removed = await store.remove({ libraryPath, expectedRecords });
  assert.deepEqual(removed.affected, affected);
  const recreated = await store.create({ ...input, revision: removed.revision });
  assert.equal((await store.remove({ libraryPath, expectedRecords })).conflict, true);
  assert.deepEqual((await store.get(libraryPath)).shortcuts, recreated.shortcuts);
  const [first, second] = recreated.affected;
  const wrongParent = await store.remove({ libraryPath, expectedRecords: [first, { ...second, parentId: 'changed' }] });
  assert.equal(wrongParent.conflict, true);
  const [ordinary, undo] = await Promise.all([
    store.remove({ libraryPath, revision: recreated.revision, shortcutIds: [second.id] }),
    store.remove({ libraryPath, expectedRecords: recreated.affected })
  ]);
  assert.equal(undo.conflict, true);
  assert.equal(ordinary.shortcuts.find(record => record.id === first.id)?.targetFolderId, 'a');
  assert.deepEqual(undo.shortcuts, ordinary.shortcuts);
});

test('an aborted shortcut move can be retried without invalidating undo until the move commits', async t => {
  const { file, store, libraryPath } = await fixture(t);
  const created = await store.create({ libraryPath, revision: 0, parentId: 'mount', targetFolderIds: ['target'] });
  const [record] = created.affected;
  const request = { libraryPath, revision: 1, shortcutId: record.id, baseParentId: 'mount', parentId: null,
    placement: { position: 'append' } };
  const place = async () => ({ beforeFolderId: null });
  await assert.rejects(store.move(request, place, async () => { throw new Error('placement changed'); }), /placement changed/);
  assert.deepEqual(await new FolderShortcutStore(file).get(libraryPath), { revision: 1, shortcuts: [record] });
  const result = await store.move(request, place);
  assert.deepEqual(result.affected, [{ ...record, parentId: null, modifiedRevision: 2 }]);
  const undo = await store.remove({ libraryPath, expectedRecords: [{ id: record.id, modifiedRevision: 1 }] });
  assert.equal(undo.conflict, true);
  assert.deepEqual(undo.shortcuts, result.shortcuts);
});

test('aborted cleanup keeps the confirmed records and queued calls see the correct revision', async t => {
  const { file, store, libraryPath } = await fixture(t);
  const created = await store.create({ libraryPath, revision: 0, parentId: null, targetFolderIds: ['a', 'b'] });
  const ids = created.affected.map(record => record.id);
  const request = { libraryPath, revision: 1, expectedShortcutIds: ids };
  await assert.rejects(store.cleanupBroken(request, async () => [ids[0]]), /已变化/);
  await assert.rejects(store.cleanupBroken(request, async () => ids, () => { throw new Error('tree changed'); }), /tree changed/);
  assert.equal((await new FolderShortcutStore(file).get(libraryPath)).revision, 1);
  assert.equal((await store.get(libraryPath)).shortcuts.length, 2);
  const [cleaned, stale] = await Promise.all([
    store.cleanupBroken(request, async () => [...ids].reverse()),
    store.remove({ libraryPath, revision: 1, shortcutIds: [ids[0]] })
  ]);
  assert.equal(cleaned.revision, 2);
  assert.deepEqual(cleaned.shortcuts, []);
  assert.equal(stale.conflict, true);
});

test('isolates damaged files and refuses to overwrite a newer version', async t => {
  const { file, store, libraryPath } = await fixture(t);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{torn');
  assert.deepEqual(await store.get(libraryPath), { revision: 0, shortcuts: [] });
  assert.match((await fs.readdir(path.dirname(file)))[0], /^folder-shortcuts.json.corrupt-/);
  const newer = '{"version":2,"libraries":{}}';
  await fs.writeFile(file, newer);
  const restarted = new FolderShortcutStore(file);
  await assert.rejects(restarted.create({ libraryPath, revision: 0, parentId: null, targetFolderIds: ['b'] }),
    { code: 'STATE_VERSION_NEWER' });
  assert.equal(await fs.readFile(file, 'utf8'), newer);
});
