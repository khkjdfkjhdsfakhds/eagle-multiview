'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createdTime, effectiveSort, sortFolders, sortFolderEntries } = require('../src/folder-card-order');

const idAt = (time, tail = 'AAAAA') => time.toString(36).toUpperCase() + tail;
// Tree order on purpose differs from every sort below.
const folders = [
  { id: idAt(1_700_000_300_000), name: 'b', modificationTime: 1_700_000_900_000 },
  { id: idAt(1_700_000_100_000), name: 'a 10', modificationTime: 1_700_000_700_000 },
  { id: idAt(1_700_000_200_000), name: 'A 2', modificationTime: 1_700_000_800_000 },
  { id: idAt(1_700_000_400_000), name: '中', modificationTime: 1_700_000_600_000 }
];
// Names order as the items' 名称 sort (zh-CN collation: Han first).
const names = list => list.map(folder => folder.name);

test('computed folder card sorts mix projections with real cards using the target and instance', () => {
  const entries = [
    { key: 'shortcut:sc_z', folder: folders[3], shortcut: {}, view: { id: folders[3].id } },
    { key: 'folder:b', folder: folders[0] },
    { key: 'shortcut:sc_a', folder: folders[3], shortcut: {}, view: { id: folders[3].id } },
    { key: 'folder:a10', folder: folders[1] }
  ];
  const keys = list => list.map(entry => entry.key);
  assert.deepEqual(keys(sortFolderEntries(entries, { sort: 'name' })),
    ['shortcut:sc_a', 'shortcut:sc_z', 'folder:a10', 'folder:b']);
  assert.deepEqual(keys(sortFolderEntries(entries, { sort: 'newest' })),
    ['folder:b', 'folder:a10', 'shortcut:sc_a', 'shortcut:sc_z']);
  assert.strictEqual(sortFolderEntries(entries, { sort: 'manual' }), entries);
  const random = { sort: 'random', seed: 27 };
  assert.deepEqual(keys(sortFolderEntries(entries, random)), keys(sortFolderEntries(entries.slice().reverse(), random)));
  const differences = Array.from({ length: 12 }, (_, seed) => {
    const order = keys(sortFolderEntries(entries, { ...random, seed }));
    return order.indexOf('shortcut:sc_a') < order.indexOf('shortcut:sc_z');
  });
  assert.deepEqual(new Set(differences), new Set([true, false]));
});

test('creation time comes from the base-36 timestamp at the start of an Eagle id', () => {
  assert.equal(createdTime(folders[1]), 1_700_000_100_000);
  // Not an Eagle-style id: fall back to the modification time.
  assert.equal(createdTime({ id: 'mv-folder', modificationTime: 5 }), 5);
});

test('name, date and random sorts order folder cards; direction follows the pane', () => {
  assert.deepEqual(names(sortFolders(folders, { sort: 'name', sortDir: 'auto' })), ['中', 'A 2', 'a 10', 'b']);
  assert.deepEqual(names(sortFolders(folders, { sort: 'name', sortDir: 'desc' })), ['b', 'a 10', 'A 2', '中']);
  assert.deepEqual(names(sortFolders(folders, { sort: 'newest', sortDir: 'auto' })), ['b', 'A 2', 'a 10', '中']);
  assert.deepEqual(names(sortFolders(folders, { sort: 'newest', sortDir: 'asc' })), ['中', 'a 10', 'A 2', 'b']);
  for (const sort of ['added', 'created']) {
    assert.deepEqual(names(sortFolders(folders, { sort, sortDir: 'auto' })), ['中', 'b', 'A 2', 'a 10']);
  }
  const shuffled = names(sortFolders(folders, { sort: 'random', seed: 7 }));
  assert.deepEqual(names(sortFolders(folders, { sort: 'random', seed: 7 })), shuffled, 'same seed, same order');
  assert.deepEqual([...shuffled].sort(), [...names(folders)].sort());
});

test('sorts folders have no property for keep the order they came in, without copying', () => {
  for (const sort of ['size', 'resolution', 'rating', 'type', 'manual', 'default', 'tags', undefined]) {
    assert.equal(sortFolders(folders, { sort, sortDir: 'desc' }), folders, String(sort));
  }
});

test('a folder view\'s Eagle 顺序 maps the folder\'s own Eagle sort onto folders', () => {
  const order = eagleOrder => names(sortFolders(folders, { sort: 'default', eagleOrder }));
  assert.deepEqual(order({ orderBy: 'NAME', increase: true }), ['中', 'A 2', 'a 10', 'b']);
  assert.deepEqual(order({ orderBy: 'NAME', increase: false }), ['b', 'a 10', 'A 2', '中']);
  // Eagle runs dates newest first when sortIncrease is true (eagle-order.js).
  assert.deepEqual(order({ orderBy: 'MTIME', increase: true }), ['b', 'A 2', 'a 10', '中']);
  assert.deepEqual(order({ orderBy: 'IMPORT', increase: false }), ['a 10', 'A 2', 'b', '中']);
  assert.deepEqual(order({ orderBy: 'BTIME', increase: true }), ['中', 'b', 'A 2', 'a 10']);
  for (const orderBy of ['MANUAL', 'FILESIZE', 'RATING', 'EXT', 'RESOLUTION']) assert.equal(effectiveSort({ sort: 'default', eagleOrder: { orderBy, increase: true } }), null, orderBy);
  assert.deepEqual(effectiveSort({ sort: 'default', eagleOrder: { orderBy: 'RANDOM' } }), { sort: 'random' });
});
