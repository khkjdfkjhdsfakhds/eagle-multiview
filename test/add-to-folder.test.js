'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRows, step, firstSelectable, offsets, rowAt, sharedFolders, saveDelta } = require('../src/add-to-folder.js');

// 动物 > 猫图 > 小猫, 动物 > 狗, 风景
const tree = [
  { id: 'a', name: '动物', parentId: null, depth: 0, guides: [] },
  { id: 'b', name: '猫图', parentId: 'a', depth: 1, guides: [''] },
  { id: 'c', name: '小猫', parentId: 'b', depth: 2, guides: ['', ''] },
  { id: 'd', name: '狗', parentId: 'a', depth: 1, guides: [''] },
  { id: 'e', name: '风景', parentId: null, depth: 0, guides: [] }
];
const types = rows => rows.map(row => row.type);
const folderIds = rows => rows.filter(row => row.type === 'folder').map(row => row.id);

test('without a keyword: recent folders, then the label and the tree as far as it is expanded', () => {
  const rows = buildRows({ tree, recent: [{ id: 'd', name: '狗' }], expanded: new Set(['a', 'e']) });
  assert.deepEqual(types(rows), ['separator', 'recent', 'separator', 'label', 'folder', 'folder', 'folder', 'folder']);
  assert.equal(rows.find(row => row.type === 'label').count, 5);
  assert.deepEqual(folderIds(rows), ['a', 'b', 'd', 'e'], '小猫 waits for 猫图 to expand');
  const folder = id => rows.find(row => row.type === 'folder' && row.id === id);
  assert.equal(folder('b').hasChildren, true);
  assert.equal(folder('d').hasChildren, false);
  assert.deepEqual(folderIds(buildRows({ tree, expanded: new Set(['a', 'b']) })), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(folderIds(buildRows({ tree, expanded: new Set(['b']) })), ['a', 'e'], 'a collapsed parent hides an expanded child');
  assert.deepEqual(types(buildRows({ tree, expanded: new Set() })).slice(0, 2), ['separator', 'label'], 'no recent block when there are none');
  const many = Array.from({ length: 12 }, (_, n) => ({ id: `r${n}`, name: `r${n}` }));
  assert.equal(buildRows({ tree, recent: many }).filter(row => row.type === 'recent').length, 8);
});

test('with a keyword: matches in tree order, ancestors of name matches expanded, and a create row', () => {
  const expanded = new Set();
  const rows = buildRows({ tree, keyword: '猫', expanded });
  assert.deepEqual(folderIds(rows), ['a', 'b', 'c'], 'the ancestors of 猫图 and 小猫 stay to show where they are');
  assert.ok(expanded.has('a') && expanded.has('b'), 'Eagle expands those ancestors');
  assert.equal(rows[0].type, 'separator');
  assert.equal(rows.at(-1).type, 'create');
  assert.equal(rows.at(-1).name, '猫');
  assert.deepEqual(folderIds(buildRows({ tree, keyword: 'mt' })), ['b'], 'pinyin initials match');
  assert.notEqual(buildRows({ tree, keyword: '狗' }).at(-1).type, 'create', 'an exact name needs no create row');
  assert.deepEqual(folderIds(buildRows({ tree, keyword: 'fj', showChildren: new Set(['a']) })), ['b', 'd', 'e'], 'forced-open children show');
});

test('the keyboard steps over separators and labels and stops at the ends', () => {
  const rows = buildRows({ tree, recent: [{ id: 'd', name: '狗' }], expanded: new Set(['a']) });
  const first = firstSelectable(rows);
  assert.equal(rows[first].type, 'recent');
  const next = step(rows, first, 1);
  assert.equal(rows[next].id, 'a', 'down from the last recent folder skips the separator and label');
  assert.equal(step(rows, next, -1), first);
  assert.equal(step(rows, first, -1), first, 'up at the top stays');
  const last = rows.length - 1;
  assert.equal(step(rows, last, 1), last);
});

test('offsets place each row and find the row under a point', () => {
  const rows = buildRows({ tree, expanded: new Set(['a']) });
  const { tops, height } = offsets(rows);
  assert.equal(tops[0], 0);
  assert.equal(tops[2], 8 + 25);
  assert.equal(height, 8 + 25 + 27 * 4);
  assert.equal(rowAt(tops, 0), 0);
  assert.equal(rowAt(tops, 8 + 25 + 27 + 1), 3);
  assert.equal(rowAt(tops, 100000), rows.length - 1);
});

test('the folders checked at first are those every item is in', () => {
  assert.deepEqual(sharedFolders([{ folders: ['a', 'b'] }, { folders: ['b', 'c'] }]), ['b']);
  assert.deepEqual(sharedFolders([{ folders: ['a'] }, { folders: [] }]), []);
  assert.deepEqual(sharedFolders([]), []);
});

test('saving adds the checked folders and removes unchecked shared ones and, if asked, the current one', () => {
  assert.deepEqual(saveDelta({ checked: ['x'], existing: [] }), { add: ['x'], remove: [] });
  assert.deepEqual(saveDelta({ checked: ['x'], existing: ['b', 'x'] }), { add: ['x'], remove: ['b'] });
  assert.deepEqual(saveDelta({ checked: ['cur', 'x'], existing: ['cur'], removeFromCurrent: true, currentScope: ['cur'] }),
    { add: ['x'], remove: ['cur'] }, 'the checkbox takes the items out of the current folder even when it stays checked');
});
