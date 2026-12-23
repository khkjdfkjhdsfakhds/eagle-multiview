'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shortcuts = require('../src/folder-shortcuts');
const quickSwitch = require('../src/quick-switch');

const tree = [
  { id: 'a', name: '甲', children: [{ id: 'b', name: '<乙>' }] },
  { id: 'c', name: '丙' },
  { id: 'locked', password: 'protected', children: [{ id: 'hidden' }] }
];
const record = (id, parentId, targetFolderId, createdRevision = 1) => ({
  id, parentId, targetFolderId, createdRevision, modifiedRevision: createdRevision, beforeFolderId: null
});

test('material scope follows active shortcuts transitively and unions real folder IDs', () => {
  const folders = [{ id: 'parent', children: [{ id: 'child' }] },
    { id: 'other', children: [{ id: 'leaf' }] }, { id: 'last' }, { id: 'unrelated' }];
  const model = shortcuts.buildModel(folders, [record('sc_parent', 'parent', 'other'),
    record('sc_child', 'child', 'leaf'), record('sc_nested', 'leaf', 'last'),
    record('sc_cycle', 'last', 'parent', 2), record('sc_broken', 'child', 'missing')]);
  assert.deepEqual(model.folderScope(['parent', 'other', 'parent']), ['parent', 'other']);
  assert.deepEqual(new Set(model.folderScope(['parent', 'leaf'], { descendants: true })),
    new Set(['parent', 'child', 'other', 'leaf', 'last']));
  assert.deepEqual(model.folderScope(['last'], { descendants: true }), ['last']);
});

test('folder search and pinyin filtering retain both paths to a matching nested shortcut', () => {
  const model = shortcuts.buildModel([{ id: 'mount', children: [{ id: 'side' }] },
    { id: 'target' }, { id: 'other', name: '插画' }], [record('sc_first', 'mount', 'target'),
    record('sc_second', 'side', 'target'), record('sc_inner', 'target', 'other')]);
  const matches = Array.from(model.projectedEntries('mount', null, {
    matches: folder => quickSwitch.filter([folder], 'chahua').length > 0
  }), ({ entry }) => entry);
  assert.deepEqual(matches.map(entry => entry.key), ['shortcut:sc_second/shortcut:sc_inner', 'shortcut:sc_first/shortcut:sc_inner']);
  assert.deepEqual(matches.map(entry => model.resolveTrail(entry.view).entries.map(segment => segment.view.id)),
    [['mount', 'side', 'target', 'other'], ['mount', 'target', 'other']]);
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

test('a shortcut whose order anchor leaves its parent joins the trailing group in stored order', () => {
  const records = [record('sc_one', 'a', 'c'), record('sc_two', 'a', 'd', 2)];
  records[0].beforeFolderId = 'b';
  assert.deepEqual(shortcuts.buildModel([...tree, { id: 'd' }], records).entries('a').map(entry => entry.key),
    ['shortcut:sc_one', 'folder:b', 'shortcut:sc_two']);
  const updated = [{ ...tree[0], children: [{ id: 'new' }] }, { ...tree[1], children: [tree[0].children[0]] }, tree[2], { id: 'd' }];
  assert.deepEqual(shortcuts.buildModel(updated, records).entries('a').map(entry => entry.key),
    ['folder:new', 'shortcut:sc_one', 'shortcut:sc_two']);
});

test('moving a nested shortcut returns the old pane to its closest usable mount ancestor', () => {
  const folders = [{ id: 'mount' }, { id: 'targets', children: [{ id: 'outer', children: [{ id: 'leaf' }] }, { id: 'inner' }] }];
  const outer = record('sc_outer', 'mount', 'outer');
  const inner = record('sc_inner', 'leaf', 'inner');
  const old = shortcuts.buildModel(folders, [outer, inner]).viewForInstanceKey('shortcut:sc_outer/folder:leaf/shortcut:sc_inner');
  const next = shortcuts.buildModel(folders, [outer, { ...inner, parentId: null, modifiedRevision: 2 }]);
  const fallback = next.resolveTrail(old);
  assert.equal(fallback.valid, false);
  assert.equal(fallback.view.id, 'leaf');
  assert.equal(shortcuts.trailKey(fallback.view.shortcutTrail), 'shortcut:sc_outer/folder:leaf');
  assert.equal(next.viewForInstanceKey('shortcut:sc_inner').id, 'inner');
});

test('canonical traversal terminates when given cyclic or repeated objects', () => {
  const a = { id: 'a', children: [] };
  const b = { id: 'b', children: [a] };
  a.children.push(b, b);
  const model = shortcuts.buildModel([a]);
  assert.deepEqual([...model.canonical.keys()], ['a', 'b']);
  assert.equal(model.evaluate('a', 'b').reason, '会形成循环');
});

test('projects distinct instances and resolves the longest still-valid virtual path', () => {
  const folders = [{ id: 'library', children: [{ id: 'target', children: [{ id: 'leaf' }] }] },
    { id: 'mount' }, { id: 'destination' }];
  const records = [record('sc_root', null, 'target'), record('sc_mount', 'mount', 'target'),
    record('sc_inner', 'leaf', 'destination')];
  const model = shortcuts.buildModel(folders, records);
  const rootEntry = model.entries(null).find(entry => entry.shortcut?.id === 'sc_root');
  const mountEntry = model.entries('mount').find(entry => entry.shortcut?.id === 'sc_mount');
  const leaf = model.entries('target', mountEntry.view.shortcutTrail)[0];
  const inner = model.entries('leaf', leaf.view.shortcutTrail)[0];
  assert.equal(rootEntry.key, 'shortcut:sc_root');
  assert.equal(leaf.key, 'shortcut:sc_mount/folder:leaf');
  assert.equal(model.entries('target', rootEntry.view.shortcutTrail)[0].key, 'shortcut:sc_root/folder:leaf');
  assert.equal(model.entries('target')[0].key, 'folder:leaf');
  assert.deepEqual(inner.view, { kind: 'folder', id: 'destination', shortcutTrail: [
    { type: 'folder', id: 'mount' }, { type: 'shortcut', id: 'sc_mount' },
    { type: 'folder', id: 'leaf' }, { type: 'shortcut', id: 'sc_inner' }
  ] });
  assert.deepEqual(model.resolveTrail(inner.view).entries.map(entry => entry.key),
    ['folder:mount', 'shortcut:sc_mount', 'shortcut:sc_mount/folder:leaf', inner.key]);
  assert.deepEqual(model.viewForInstanceKey(inner.key), inner.view);
  const changed = shortcuts.buildModel(folders, records.slice(0, 2));
  assert.deepEqual(changed.resolveTrail(inner.view).view, leaf.view);
  assert.equal(changed.resolveTrail(inner.view).valid, false);
  assert.deepEqual(shortcuts.buildModel(folders).resolveTrail(inner.view).view, { kind: 'folder', id: 'mount' });
  assert.deepEqual(shortcuts.buildModel(folders).resolveTrail(rootEntry.view).view, { kind: 'root' });
  assert.equal(model.resolveTrail({ ...inner.view, id: 'target' }).valid, false);
  const lockedMount = shortcuts.buildModel([{ id: 'mount', password: true }, folders[0], folders[2]], records);
  assert.deepEqual(lockedMount.resolveTrail(inner.view).view, { kind: 'root' });
});

test('moving a real folder onto a shortcut placement blocks it and moving it out restores it', () => {
  const records = [record('sc_target', 'mount', 'target'), record('sc_orphan', 'gone', 'target')];
  const original = [{ id: 'mount' }, { id: 'source', children: [{ id: 'target' }] }];
  const ready = shortcuts.buildModel(original, records);
  const [shortcut] = ready.entries('mount');
  const duplicate = shortcuts.buildModel([{ id: 'mount', children: [{ id: 'target' }] }], records);
  assert.deepEqual(duplicate.cleanableIds, ['sc_orphan']);
  assert.equal(duplicate.children('gone').length, 0);
  assert.equal(duplicate.status.get('sc_target').kind, 'conflict');
  assert.equal(duplicate.entries('mount').find(entry => entry.shortcut?.id === 'sc_target').view, null);
  assert.deepEqual(duplicate.resolveTrail(shortcut.view).view, { kind: 'folder', id: 'mount' });
  assert.equal(shortcuts.buildModel(original, records).resolveTrail(shortcut.view).valid, true);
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
