'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('a batch move hides the items from the source view at once and puts failures back', { timeout: 40000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/batch-move-hide-probe.cjs')], { env, timeout: 35000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_BATCH_MOVE_HIDE '));
  assert.ok(line, `missing probe result: ${stdout}`);
  const out = JSON.parse(line.slice('EAGLEMV_BATCH_MOVE_HIDE '.length));
  assert.equal(out.batchCalls, 1, 'one batch RPC for the selection');
  assert.deepEqual(out.batchIds, ['s-1', 's-2']);
  assert.equal(out.singles, 0, 'no per-item writes');
  assert.deepEqual(out.hiddenItems, ['s-0', 's-3', 's-4', 's-5'], 'hidden as the batch is sent');
  assert.equal(out.hiddenTotal, 4);
  assert.deepEqual(out.hiddenSelection, ['s-3'], 'Eagle selects the next item');
  assert.deepEqual(out.hiddenCards, ['s-0', 's-3', 's-4', 's-5']);
  assert.deepEqual(out.afterRefreshItems, ['s-0', 's-3', 's-4', 's-5'], 'a refresh in flight keeps them hidden');
  assert.equal(out.afterRefreshTotal, 4);
  assert.deepEqual(out.settledItems, ['s-0', 's-2', 's-3', 's-4', 's-5'], 'the failure comes back where it was');
  assert.deepEqual(out.settledSelection, ['s-2'], 'and stays selected');
  assert.match(out.partialNotice, /^1 个项目已移动至“Eagle 文件夹”\. · 1 个失败并保持选中（fixture failure）/);

  assert.deepEqual(out.dropHidden, ['s-0', 's-2', 's-5']);
  assert.deepEqual(out.dropRestored, ['s-0', 's-2', 's-3', 's-4', 's-5'], 'a failed batch puts every item back');
  assert.deepEqual(out.dropRestoredSelection.sort(), ['s-3', 's-4']);
  assert.match(out.dropFailNotice, /^移动失败：Eagle 已切换资源库/);

  assert.deepEqual(out.dropDoneItems, ['s-0', 's-2', 's-3', 's-5']);
  assert.match(out.dropDoneNotice, /^1 个项目已移动至“Eagle 文件夹”\.撤销/);
  assert.deepEqual(out.undoWrites.map(({ id, patch }) => ({ id, patch })), [{ id: 's-4', patch: { folders: ['mv-folder'] } }]);
  assert.ok(out.undoItems.includes('s-4'), '撤销 brings it back');
});
