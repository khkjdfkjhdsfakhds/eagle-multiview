'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
test('a folder shows its Eagle sort; a drag writes the moved block, or under another sort the whole folder (P1-02/E-11)', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/eagle-folder-order-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLE_FOLDER_ORDER '));
  assert.ok(line, stdout);
  const result = JSON.parse(line.slice('EAGLE_FOLDER_ORDER '.length));
  // Eagle 顺序 in a folder sorted by 标题 in Eagle is natural name order.
  assert.deepEqual(result.byName, ['n1', 'n2', 'n10']);
  assert.match(result.nameTitle, /此文件夹在 Eagle 中为“标题”/);
  assert.match(result.nameTitle, /也可直接拖动调整顺序/);
  // A filter or search turns dragging off.
  assert.doesNotMatch(result.filteredTitle, /拖动/);
  assert.equal(result.filteredMarker, null);
  // Under 标题 the shown order, with the block moved, becomes the manual order.
  assert.equal(result.nameMarker, 'horizontal-before');
  assert.equal(result.rebase.rebase, true);
  assert.equal(result.rebase.folderId, 'F');
  assert.deepEqual(result.rebase.ids, ['n10']);
  assert.equal(result.rebase.anchorId, 'n1');
  assert.equal(result.rebase.position, 'before');
  assert.deepEqual(result.rebase.displayedIds, ['n1', 'n2', 'n10']);
  assert.equal(result.rebase.increase, true);
  assert.deepEqual(result.rebased, { after: ['n10', 'n1', 'n2'], sort: 'manual', orderBy: 'MANUAL' });
  // Manual: order[F], largest first; a drag sends only the moved block.
  assert.deepEqual(result.manual, ['n10', 'n1', 'n2']);
  assert.match(result.manualTitle, /自定义排序.*也可直接拖动调整顺序/);
  assert.equal(result.manualMarker, 'horizontal-before');
  assert.equal(result.move.rebase, undefined);
  assert.equal(result.move.folderId, 'F');
  assert.deepEqual(result.move.ids, ['n2']);
  assert.equal(result.move.anchorId, 'n10');
  assert.equal(result.move.position, 'before');
  assert.deepEqual(result.move.displayedIds, ['n10', 'n1', 'n2']);
  assert.equal(result.move.increase, true);
  assert.deepEqual(result.after, ['n2', 'n10', 'n1']);
  assert.equal(result.sort, 'default', 'the pane stays on Eagle 顺序');
});
