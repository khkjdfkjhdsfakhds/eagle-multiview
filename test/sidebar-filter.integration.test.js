'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('the sidebar 筛选 box shows matching folders in tree order at their depth, as Eagle does', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/sidebar-filter-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('SIDEBAR_FILTER '));
  assert.ok(line, stdout);
  const r = JSON.parse(line.slice('SIDEBAR_FILTER '.length));
  const ids = snapshot => snapshot.folders.map(folder => folder.id);

  assert.deepEqual(ids(r.before), ['animals', 'mountain'], 'collapsed tree before filtering');
  assert.equal(r.focused, true, '查找 › 筛选侧栏项目 focuses the box');

  // Matches anywhere in the tree, by pinyin, in tree order at their own
  // depth; an ancestor that does not match is not shown. The smart folder
  // section without matches loses its label; the special rows stay.
  assert.deepEqual(r.mao.folders, [
    { id: 'cats', depth: 1, name: '猫图' },
    { id: 'kittens', depth: 2, name: '小猫' }
  ]);
  assert.deepEqual(r.mao.labels, ['文件夹 (5)']);
  assert.deepEqual(r.mao.smart, []);
  assert.equal(r.mao.special, 8);
  // Tree order, not score order; letters matched in the name are bolded.
  assert.deepEqual(r.mt.folders, [
    { id: 'cats', depth: 1, name: '猫图' },
    { id: 'mountain', depth: 0, name: '<b>M</b>oun<b>t</b>ain' }
  ]);

  // Toggling a branch or opening a folder keeps the filter.
  assert.deepEqual(r.afterToggle, ['cats', 'mountain']);
  assert.deepEqual(r.afterNavigate, { view: 'folder:mountain', folders: ['cats', 'mountain'], active: 'mountain' });

  // No match: no section labels at all.
  assert.deepEqual(r.none.labels, []);
  assert.deepEqual(r.none.folders, []);

  // Clearing the box restores the tree with its own open branches.
  assert.deepEqual(ids(r.cleared), ['animals', 'mountain']);
  assert.deepEqual(r.cleared.labels, ['智能文件夹', '文件夹 (5)']);

  // Another library starts unfiltered.
  assert.deepEqual(r.otherLibrary, { value: '', folders: 2 });
});
