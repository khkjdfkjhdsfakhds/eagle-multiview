'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('a search lists the matching folders of its whole scope above the items (MultiView addition)', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/search-folders-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('SEARCH_FOLDERS '));
  assert.ok(line, stdout);
  const r = JSON.parse(line.slice('SEARCH_FOLDERS '.length));

  // 全部 and the root: every folder in the library whose name holds the
  // search, at any depth, in sidebar order, under a 文件夹 heading; each card
  // names where it sits.
  for (const view of [r.all, r.root]) {
    assert.deepEqual(view.cards, ['M', 'M2', 'R']);
    assert.equal(view.heading, '文件夹');
    assert.deepEqual(view.titles, ['素材 / 表情包', '素材 / 表情包 / 猫猫表情包', '表情包']);
    assert.equal(view.count, '3 个文件夹 · 0 个文件');
  }
  // Every term must be in the name, as for items.
  assert.deepEqual(r.twoTerms.cards, ['M2']);
  // In a folder: its whole subtree, not the folder itself or its siblings.
  assert.deepEqual(r.inFolder.cards, ['M', 'M2']);
  // Without a search the cards are the children again.
  assert.deepEqual(r.rootPlain.cards, ['P', 'R', 'S']);
  assert.equal(r.rootPlain.heading, '子文件夹');
  assert.deepEqual(r.folderPlain.cards, ['M', 'Q']);
  // Views that show no folder cards stay so.
  assert.deepEqual(r.smart.cards, []);
  // Opening a found folder enters it without the search.
  assert.deepEqual(r.opened, { view: 'folder:M2', search: '' });
});
