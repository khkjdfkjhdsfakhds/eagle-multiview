'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('添加至文件夹 opens Eagle\'s dialog: recent folders, tree, checks, search, keyboard and the save delta', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/add-to-folder-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('ADD_TO_FOLDER '));
  assert.ok(line, stdout);
  const r = JSON.parse(line.slice('ADD_TO_FOLDER '.length));

  // The item menu entry opens the dialog instead of a submenu.
  assert.deepEqual(r.menuEntry, { action: 'add-to-folder-dialog', submenu: false });

  // Recent folders (missing ones dropped), 全部分类 with the folder count, the
  // first level expanded; the folder both items share starts checked.
  assert.equal(r.opening.open, true);
  assert.equal(r.opening.focused, true);
  assert.deepEqual(r.opening.rows, ['recent:狗', 'recent:Mountain', 'label:全部分类 (5)', 'folder:动物', 'folder:猫图', 'folder:狗', 'folder:Mountain']);
  assert.deepEqual(r.opening.checked, ['folder:猫图']);
  assert.deepEqual(r.opening.active, ['recent:狗']);
  assert.equal(r.opening.removeShown, true, 'inside a folder the remove checkbox shows');
  assert.equal(r.guides, 1);
  assert.ok(r.expanded.includes('folder:小猫'), 'the arrow expands a folder');

  // Search: pinyin initials, ancestors of name matches, bolded letters, the
  // create row unless a name matches exactly.
  assert.deepEqual(r.pinyin.rows, ['folder:猫图', 'folder:Mountain', 'create:新增文件夹 “mt”']);
  assert.deepEqual(r.keyword.rows, ['folder:动物', 'folder:猫图', 'folder:小猫', 'create:新增文件夹 “猫”']);
  assert.equal(r.keyword.bold, '<b>猫</b>图');
  assert.deepEqual(r.exact, ['folder:动物', 'folder:狗']);

  // ↓ moves, ⏎ checks: a recent row and its tree row are the same folder.
  assert.deepEqual(r.down, ['recent:Mountain']);
  assert.deepEqual(r.toggled.checked, ['recent:Mountain', 'folder:猫图', 'folder:Mountain']);
  assert.ok(!r.forgot.includes('recent:Mountain'), 'the × hides a recent folder');
  assert.deepEqual(r.unchecked.checked, ['folder:Mountain']);

  // ⌘⏎ saves: Mountain is added, 猫图 (unchecked, and the current folder)
  // removed; Eagle's message; the checkbox is remembered and the folder
  // returns to the top of the recent list.
  assert.equal(r.writes.length, 1);
  assert.deepEqual(r.writes[0].ids, ['i1', 'i2']);
  assert.deepEqual(r.writes[0].delta, { add: ['mountain'], remove: ['cats'], autoTags: 'joined' });
  assert.equal(r.writes[0].toast, '2 个项目已移动至“Mountain”.');
  assert.equal(r.writes[0].selectNext, true);
  assert.deepEqual(r.saved, { open: false, remembered: 'true', recentTop: 'mountain' });
  assert.equal(r.reopened.remove, true);
  assert.deepEqual(r.reopened.rows.slice(0, 2), ['recent:Mountain', 'recent:狗']);
  assert.equal(r.escaped, false, 'Esc closes it');

  // Outside a folder: no checkbox; with nothing checked 添加 is disabled.
  assert.equal(r.outside.removeShown, false);
  assert.deepEqual(r.outside.checked, []);
  assert.equal(r.outside.saveDisabled, true);
});
