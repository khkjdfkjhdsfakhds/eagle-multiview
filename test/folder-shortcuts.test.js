'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shortcuts = require('../src/folder-shortcuts');

const tree = [
  { id: 'a', name: '甲', children: [{ id: 'b', name: '<乙>' }] },
  { id: 'c', name: '丙' },
  { id: 'locked', password: 'protected', children: [{ id: 'hidden' }] }
];
const record = (id, parentId, targetFolderId, createdRevision = 1) => ({
  id, parentId, targetFolderId, createdRevision, modifiedRevision: createdRevision, beforeFolderId: null
});

test('candidate validation follows real and active shortcut edges, including at root', () => {
  const model = shortcuts.buildModel(tree, [record('sc_1', 'b', 'c')]);
  assert.equal(model.evaluate('a', 'a').reason, '同一文件夹');
  assert.equal(model.evaluate('a', 'c').reason, '会形成循环');
  assert.equal(model.evaluate('b', 'a').reason, '目标已是直属子文件夹');
  assert.equal(model.evaluate('a', null).reason, '目标已是直属子文件夹');
  assert.equal(model.evaluate('c', 'b').reason, '已有同一快捷方式');
  assert.equal(model.evaluate('missing', 'a').reason, '原文件夹已失效');
  assert.equal(model.evaluate('b', 'missing').reason, '挂载文件夹已失效');
  assert.equal(model.evaluate('hidden', null).reason, '受密码保护');
  assert.equal(model.evaluate('b', 'hidden').reason, '受密码保护');
  assert.equal(model.evaluate('b', null).ok, true);
  assert.equal(model.pickerEvaluator('a', true)('c').reason, '会形成循环');
  assert.equal(model.pickerEvaluator('c', false)('a').reason, '会形成循环');
  assert.equal(model.pickerEvaluator(null, false)('b').ok, true);
  assert.deepEqual(model.path('b').map(folder => folder.name), ['甲', '<乙>']);
});

test('classifies external tree conflicts in creation order and preserves broken records', () => {
  const records = [record('sc_4', 'b', 'gone'), record('sc_3', 'c', 'a', 2),
    record('sc_2', 'b', 'c'), record('sc_1', 'a', 'b'), record('sc_5', 'gone', 'a')];
  const model = shortcuts.buildModel(tree, records);
  assert.deepEqual(records.map(({ id }) => model.status.get(id).kind),
    ['broken-target', 'conflict', 'active', 'conflict', 'broken-parent']);
  assert.deepEqual(model.children('b').map(({ id }) => id), ['sc_4', 'sc_2']);
  assert.equal(shortcuts.buildModel(tree, records.filter(({ id }) => id !== 'sc_2')).status.get('sc_3').kind, 'active');
  assert.equal(shortcuts.folderInstanceKey('b'), 'folder:b');
  assert.equal(shortcuts.shortcutInstanceKey('sc_2', 'folder:b'), 'folder:b/shortcut:sc_2');
  for (const id of ['__proto__', 'constructor', 'prototype', '../b', '汉', '', 'a'.repeat(129)]) {
    assert.equal(shortcuts.safeId(id), false);
  }
});

test('canonical traversal terminates when given cyclic or repeated objects', () => {
  const a = { id: 'a', children: [] };
  const b = { id: 'b', children: [a] };
  a.children.push(b, b);
  const model = shortcuts.buildModel([a]);
  assert.deepEqual([...model.canonical.keys()], ['a', 'b']);
  assert.equal(model.evaluate('a', 'b').reason, '会形成循环');
});

test('older broadcasts cannot overwrite a snapshot and a new host can restart its revision', () => {
  const current = { libraryPath: '/fixture.library', hubInstance: 'host-a', revision: 4, shortcuts: [] };
  const scope = { libraryPath: current.libraryPath, hubInstance: current.hubInstance, snapshot: current };
  assert.equal(shortcuts.acceptsSnapshot(scope, { ...current, revision: 3 }), false);
  assert.equal(shortcuts.acceptsSnapshot(scope, { ...current, revision: 5 }), true);
  assert.equal(shortcuts.acceptsSnapshot(scope, { ...current, libraryPath: '/other.library' }), false);
  const restarted = { ...scope, hubInstance: 'host-b', snapshot: null };
  assert.equal(shortcuts.acceptsSnapshot(restarted, current), false);
  assert.equal(shortcuts.acceptsSnapshot(restarted, { ...current, hubInstance: 'host-b', revision: 0 }), true);
});
