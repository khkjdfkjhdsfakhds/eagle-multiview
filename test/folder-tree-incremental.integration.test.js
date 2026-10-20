'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('folder tree updates in place and matches a full rebuild after every change', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/folder-tree-incremental-probe.cjs')], { env, timeout: 25000 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_FOLDER_TREE '));
  assert.ok(line, `missing folder tree result: ${stdout}`);
  const result = JSON.parse(line.slice('EAGLEMV_FOLDER_TREE '.length));
  for (const check of result.checks) assert.ok(check.equal, `${check.label}: in-place tree differs from a full rebuild`);
  for (const check of result.checks) assert.ok(check.counted, `${check.label}: an open branch's --folder-rows is not its row count`);
  assert.deepEqual(result.checks.map(check => check.label), ['initial', 'expand all', 'collapse one', 'collapse and reopen nested', 'sync', 'navigate', 'manual order', 'smart toggle', 'collapse all', 'chained']);
  assert.ok(result.checks[1].rows > 100, 'expand all shows every folder');
  assert.deepEqual(result.closed, { keptOthers: true, childrenGone: true, expanded: 'false', count: '33' }, 'closing shows the subtree total and keeps other rows');
  assert.deepEqual(result.reopened, { keptOthers: true, grandchildren: true });
  assert.deepEqual(result.synced, { keptOthers: true, renamed: '改名 <b>', removed: true, added: true, firstTop: 'F1' });
  assert.deepEqual(result.navigated, { keptOthers: true, active: ['F4-1-1'] });
  assert.deepEqual(result.ordered, ['F4-3', 'F4-2', 'F4-1', 'F4-0']);
  assert.equal(result.smartOpen, true);
  assert.equal(result.dropped.accepted, true, 'a row drawn later accepts the drag');
  assert.equal(result.dropped.highlighted, true);
  assert.equal(result.dropped.cleared, true);
  assert.equal(result.dropped.rowCleared, true);
  assert.deepEqual(result.dropped.filed, [{ ids: ['x1'], folderId: 'F5-3', folderName: 'F5-3' }]);
});
