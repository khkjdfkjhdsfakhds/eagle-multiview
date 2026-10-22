'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('⌘J opens Eagle\'s quick switcher: four lists, pinyin ranking, keyboard, and each entry opens its view', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/quick-switch-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('QUICK_SWITCH '));
  assert.ok(line, stdout);
  const r = JSON.parse(line.slice('QUICK_SWITCH '.length));

  // Opening: focused box on the folder list, the sidebar tree in order with
  // its depth, every tab counted, and the toolbar search emptied as in Eagle.
  assert.equal(r.opening.open, true);
  assert.equal(r.opening.focused, true);
  assert.equal(r.opening.mode, 'folders');
  assert.deepEqual(r.opening.tabs, ['文件夹 (19)', '标签 (3)', '智能文件夹 (2)', '文档 (1,234)']);
  assert.deepEqual(r.opening.names.slice(0, 5), ['动物', '猫图', 'Kittens', 'Dogs', 'Mountain']);
  assert.equal(r.opening.kittensDepth, '1', 'Dogs sits one level down');
  assert.equal(r.opening.guides, 1, 'with one guide line for its parent');
  assert.equal(r.opening.search, '');
  assert.equal(r.opening.toolbar, '');

  // Pinyin and initials; matched letters are bolded, pinyin matches are not.
  assert.deepEqual(r.pinyin.names, ['猫图']);
  assert.deepEqual(r.initials.names, ['猫图', 'Mountain']);
  assert.deepEqual(r.initials.bold, ['猫图', '<b>M</b>oun<b>t</b>ain']);

  // ↓ then ⏎ opens the folder and closes the panel; it joins the history.
  assert.equal(r.moved, 'Mountain');
  assert.deepEqual(r.folderOpen, { open: false, view: 'folder:mountain', history: ['mountain'] });

  // Reopening keeps the keyword (selected, so typing replaces it) and the
  // place; with more than 15 folders the last opened head the tree.
  assert.equal(r.reopened.value, 'mt');
  assert.equal(r.reopened.selected, true);
  assert.equal(r.reopened.active, 'Mountain');
  assert.deepEqual(r.recent, ['Mountain', '动物']);

  // Tab → tags, grouped ones first; ⏎ shows the items with that tag.
  assert.equal(r.tags.mode, 'tags');
  assert.deepEqual(r.tags.names, ['风景', 'apple', 'cat']);
  assert.deepEqual(r.tagOpen, { open: false, view: 'all', tags: ['风景'] });

  // Smart folders, nested ones included.
  assert.deepEqual(r.smart.names, ['最近导入', '大图']);
  assert.deepEqual(r.smartOpen, { open: false, view: 'smart:smart-b' });

  // The panel reopens on its last list; ⇧Tab goes back. Documents come from
  // the library search and open at their first existing folder.
  assert.equal(r.items.reopenMode, 'smart');
  assert.equal(r.items.backMode, 'tags');
  assert.equal(r.items.mode, 'items');
  assert.equal(r.items.search, 'cat');
  assert.deepEqual(r.items.names, ['cat photo']);
  assert.match(r.items.meta, /^2026\/01\/02 \d\d:04・猫图$/);
  assert.deepEqual(r.itemOpen, { open: false, opened: [{ id: 'item-1', folderId: 'cats' }] });

  // Esc and the back gesture close it.
  assert.equal(r.escClosed, true);
  assert.equal(r.backClosed, true);
});
