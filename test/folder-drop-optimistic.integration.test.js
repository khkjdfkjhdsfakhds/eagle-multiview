'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

// Perf item 14 (C): folder drops show at once, queue, roll back on failure,
// move several selected folders in one batch, and this window's folder-move
// snapshot skips the debounce and the full reload.
test('folder drops are shown at once, queued, rolled back and batched like Eagle', { timeout: 40000 }, async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'),
    ['--disable-logging', require.resolve('../test-support/folder-drop-optimistic-probe.cjs')], { env, timeout: 35000, maxBuffer: 4 * 1024 * 1024 });
  const result = JSON.parse(stdout.match(/FOLDER_DROP_RESULT (.*)/)[1]);
  assert.equal(result.shownAtOnce, true, 'a drop is shown before Eagle answers');
  assert.equal(result.keptThroughSnapshot, true, 'a snapshot during the move does not put the folder back');
  assert.equal(result.secondAccepted, true, 'a drag while a move is pending is accepted');
  assert.equal(result.queued, true, 'the second drop waits for the first and is shown at once');
  assert.equal(result.queuedBase, true, 'the queued drop is based on the first one\'s result');
  assert.equal(result.stillShownAfterConfirm, true);
  assert.equal(result.bothShown, true);
  assert.equal(result.revertedAndCancelled, true, 'a failure puts the tree back and cancels the waiting drop');
  assert.equal(result.batch, true, 'selected folders go in one batch call, in sidebar order');
  assert.equal(result.batchShown, true, 'appended to the target as Eagle\'s moveFoldersToFolder');
  assert.equal(result.batchPlaced, true, 'placed together before the row as Eagle\'s moveFoldersAsSibling');
  assert.ok(result.ownSnapshotMs < 200, `own folder-move snapshot waited ${result.ownSnapshotMs} ms`);
  assert.equal(result.allViewQueries, 0, 'a pane unaffected by the tree reloaded');
  assert.equal(result.genericReloads, true);
});
