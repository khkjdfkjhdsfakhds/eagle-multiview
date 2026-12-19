'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertCleanElectronStderr } = require('../test-support/electron-stderr.cjs');

const execFileAsync = promisify(execFile);

test('touch dual-pane preview preserves independent selections and swipes in lockstep', { timeout: 30000 }, async () => {
  const electron = require('../test-support/electron-binary.cjs');
  const runner = require.resolve('../test-support/touch-sync-panes-probe.cjs');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const { stdout, stderr } = await execFileAsync(electron, ['--disable-logging', runner], { env, timeout: 28000 });
  assertCleanElectronStderr(assert, stderr, 'touch sync panes probe');
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_TOUCH_SYNC '));
  assert.ok(line, `missing touch sync result: ${stdout}`);
  const result = JSON.parse(line.slice('EAGLEMV_TOUCH_SYNC '.length));

  // 1. Same folder independent touch selection -> touch open keeps both panes' items.
  assert.equal(result.sameFolderTouchOpen.p0.preview, 'a-1', 'sibling pane opened its own selected image in same folder');
  assert.equal(result.sameFolderTouchOpen.p1.preview, 'a-4', 'active pane opened its tapped image');
  assert.deepEqual(result.sameFolderTouchOpen.p0.selected, ['a-1'], 'sibling selection remained a-1');
  assert.deepEqual(result.sameFolderTouchOpen.p1.selected, ['a-4'], 'active selection remained a-4');
  assert.equal(result.sameFolderTouchOpen.inspectorName, 'A图 4', 'inspector reflects active pane, not background sibling');

  // 2. Different folders independent touch selection -> both open, close, and reopen cleanly.
  assert.equal(result.diffFolderTouchOpen.p0.preview, 'a-2', 'sibling pane opened its own item across folders');
  assert.equal(result.diffFolderTouchOpen.p1.preview, 'b-5', 'active pane opened its own item across folders');
  assert.equal(result.diffFolderTouchOpen.inspectorName, 'B图 5', 'inspector reflects active pane item');
  assert.equal(result.diffFolderAfterClose.p0.preview, null);
  assert.equal(result.diffFolderAfterClose.p1.preview, null);
  assert.deepEqual(result.diffFolderAfterClose.p0.selected, ['a-2']);
  assert.deepEqual(result.diffFolderAfterClose.p1.selected, ['b-5']);
  assert.equal(result.diffFolderReopen.p0.preview, 'a-2');
  assert.equal(result.diffFolderReopen.p1.preview, 'b-5');

  // 3. Empty sibling selection falls back to opening the active item when present.
  assert.equal(result.emptySiblingFallback.p0.preview, 'a-3', 'empty sibling selection fell back to tapped item');
  assert.equal(result.emptySiblingFallback.p1.preview, 'a-3');

  // 4. Synced touch swipe moves both panes in lockstep and settles quickly without half-second lag.
  assert.ok(result.swipeMidDrag.p1.swipe.imgTransform.includes('translateX(-60px)'), 'active pane follows finger');
  assert.ok(result.swipeMidDrag.p0.swipe.imgTransform.includes('translateX(-60px)'), 'sibling pane follows finger in lockstep');
  assert.equal(result.swipeMidDrag.p1.swipe.peekCount, 1, 'active pane reveals next neighbour peek');
  assert.equal(result.swipeMidDrag.p0.swipe.peekCount, 1, 'sibling pane reveals its own next neighbour peek');
  assert.match(result.swipeMidDrag.p1.swipe.peekSrc, /b-5/, 'active peek is b-5');
  assert.match(result.swipeMidDrag.p0.swipe.peekSrc, /a-3/, 'sibling peek is a-3');

  assert.equal(result.swipeSpringBack.p0.preview, 'a-2', 'short drag springs sibling back');
  assert.equal(result.swipeSpringBack.p1.preview, 'b-4', 'short drag springs active back');
  assert.equal(result.swipeSpringBack.p0.swipe.peekCount, 0, 'sibling peek removed after spring back');
  assert.equal(result.swipeSpringBack.p1.swipe.peekCount, 0, 'active peek removed after spring back');
  assert.equal(result.swipeSpringBack.p0.swipe.imgTransform, '', 'sibling transform cleared');
  assert.equal(result.swipeSpringBack.p1.swipe.imgTransform, '', 'active transform cleared');

  assert.equal(result.swipeTurnTrace.midSlidePeekBoth, true, 'both panes slide peeks in parallel');
  assert.notEqual(result.swipeTurnTrace.p0At, null, 'sibling advanced to a-3');
  assert.notEqual(result.swipeTurnTrace.p1At, null, 'active advanced to b-5');
  assert.ok(result.swipeTurnTrace.p0At < 350, `sibling took ${result.swipeTurnTrace.p0At}ms after touchEnd (expected < 350ms)`);
  assert.ok(Math.abs(result.swipeTurnTrace.p0At - result.swipeTurnTrace.p1At) <= 40, `sibling lagged active by ${result.swipeTurnTrace.p0At - result.swipeTurnTrace.p1At}ms`);
  assert.equal(result.swipeAfterTurn.p0.preview, 'a-3');
  assert.equal(result.swipeAfterTurn.p1.preview, 'b-5');
  assert.equal(result.swipeAfterTurn.p0.swipe.peekCount, 0);
  assert.equal(result.swipeAfterTurn.p1.swipe.peekCount, 0);
  assert.equal(result.swipeAfterTurn.inspectorName, 'B图 5', 'inspector stayed on active pane item');

  // 4c. Swiping on the non-active pane activates it and steps both panes by 1 (never double-stepping).
  assert.equal(result.nonActiveSwipeBack.active, result.nonActiveSwipeBack.p0.id, 'swiping non-active pane activated it');
  assert.equal(result.nonActiveSwipeBack.p0.preview, 'a-2', 'non-active pane stepped back once');
  assert.equal(result.nonActiveSwipeBack.p1.preview, 'b-4', 'previous active sibling pane stepped back once');
  assert.equal(result.nonActiveSwipeBack.inspectorName, 'A图 2', 'inspector updated to newly activated swiped pane');

  // 5. Jittery tap-zone tap steps immediately with zero swipe peeks.
  assert.equal(result.jitterTapTrace.peekSeen, false, '4px jitter tap must not spawn swipe peek');
  assert.equal(result.afterJitterTap.p0.preview, 'a-3');
  assert.equal(result.afterJitterTap.p1.preview, 'b-5');

  // 6. Sibling at end of list rubber-bands and stays at last item cleanly.
  assert.equal(result.endMidDrag.p0.swipe.peekCount, 0, 'end-of-list sibling shows no peek');
  assert.ok(result.endMidDrag.p0.swipe.imgTransform.includes('translateX('), 'end-of-list sibling rubber-bands');
  assert.equal(result.afterEndTurn.p0.preview, 'a-6', 'end-of-list sibling stays on last item');
  assert.equal(result.afterEndTurn.p1.preview, 'b-5', 'active pane still turned');
  assert.equal(result.afterEndTurn.p0.swipe.peekCount, 0);
  assert.equal(result.afterEndTurn.p0.swipe.imgTransform, '');

  // 7. Pinch cancel cleans up both panes.
  assert.equal(result.afterPinchCancel.p0.swipe.peekCount, 0, 'pinch cleans sibling peek');
  assert.equal(result.afterPinchCancel.p1.swipe.peekCount, 0, 'pinch cleans active peek');
  assert.equal(result.afterPinchCancel.p0.swipe.imgTransform, '', 'pinch clears sibling transform');
  assert.equal(result.afterPinchCancel.p1.swipe.imgTransform, '', 'pinch clears active transform');

  // 8. Swipe-down close closes both panes cleanly.
  assert.equal(result.afterSwipeDownClose.p0.preview, null, 'swipe-down closes sibling preview');
  assert.equal(result.afterSwipeDownClose.p1.preview, null, 'swipe-down closes active preview');
});
