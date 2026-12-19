'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertCleanElectronStderr } = require('../test-support/electron-stderr.cjs');

const execFileAsync = promisify(execFile);

test('touch dual-pane preview edge cases and delayed-HTTP sync invariants', { timeout: 60000 }, async t => {
  const electron = require('../test-support/electron-binary.cjs');
  const runner = require.resolve('../test-support/touch-sync-edge-cases-probe.cjs');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const { stdout, stderr } = await execFileAsync(electron, ['--disable-logging', runner], { env, timeout: 55000 });
  assertCleanElectronStderr(assert, stderr, 'touch sync edge cases probe');
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_TOUCH_EDGE_CASES '));
  assert.ok(line, `missing touch sync edge cases result: ${stdout}`);
  const result = JSON.parse(line.slice('EAGLEMV_TOUCH_EDGE_CASES '.length));

  assert.match(result.mediaBaseFromPreload, /^http:\/\/127\.0\.0\.1:\d+$/, 'local HTTP media base passed to preload');
  assert.deepEqual(result.totalErrors, [], 'no uncaught page errors or unhandled rejections');

  await t.test('H1: rapid double-flick advances both panes by 2; unsynced pane 0 does not block pane 1', () => {
    assert.equal(result.h1DoubleFlick.p0.preview, 'a-3', 'sibling pane advanced by 2 on rapid double-flick');
    assert.equal(result.h1DoubleFlick.p1.preview, 'b-3', 'active pane advanced by 2 on rapid double-flick');
    assert.equal(result.h1DoubleFlick.p0.swipe.peekCount, 0);
    assert.equal(result.h1DoubleFlick.p1.swipe.peekCount, 0);
    assert.equal(result.h1DoubleFlick.p0.swipe.imgTransform, '');
    assert.equal(result.h1DoubleFlick.p1.swipe.imgTransform, '');

    assert.ok(result.h1UnsyncedP1MidDrag.p1.swipe.imgTransform.includes('translateX(-120px)'), 'unsynced pane 1 follows finger immediately while pane 0 turns');
    assert.equal(result.h1UnsyncedP1MidDrag.p1.swipe.peekCount, 1, 'unsynced pane 1 shows its own peek immediately');
    assert.equal(result.h1UnsyncedAfter.p0.preview, 'a-2', 'unsynced pane 0 completed its turn');
    assert.equal(result.h1UnsyncedAfter.p1.preview, 'b-2', 'unsynced pane 1 completed its turn');
  });

  await t.test('H2: cross-pane pagination keeps panes in sync on page-2 failure and 60ms success', () => {
    assert.ok(result.h2FailSiblingPage2Calls >= 1, 'swiping pane 0 triggered sibling folder-b page-2 query');
    assert.equal(result.h2FailSiblingSwipe.p0.preview, 'a-1', 'pane 0 did not advance ahead when sibling page-2 query failed');
    assert.equal(result.h2FailSiblingSwipe.p1.preview, 'b-4', 'pane 1 stayed on last loaded item on page-2 failure');
    assert.equal(result.h2FailSiblingSwipe.p0.swipe.peekCount, 0);
    assert.equal(result.h2FailSiblingSwipe.p0.swipe.imgTransform, '');

    assert.ok(result.h2FailActivePage2Calls >= 1, 'swiping pane 1 triggered folder-b page-2 query');
    assert.equal(result.h2FailActiveSwipe.p0.preview, 'a-1', 'sibling stayed synced when active page-2 query failed');
    assert.equal(result.h2FailActiveSwipe.p1.preview, 'b-4', 'active stayed on last loaded item on page-2 failure');

    assert.ok(result.h2SuccessPage2Calls >= 1, 'page-2 query executed and succeeded');
    assert.equal(result.h2Success.p0.preview, 'a-2', 'pane 0 advanced cleanly once sibling page-2 succeeded');
    assert.equal(result.h2Success.p1.preview, 'b-5', 'pane 1 advanced to newly loaded page-2 item b-5');
    assert.equal(result.h2Success.p0.swipe.peekCount, 0);
    assert.equal(result.h2Success.p1.swipe.peekCount, 0);
  });

  await t.test('H3: navigating from image into TXT drops image-gesture and ignores drags inside #textEditor', () => {
    assert.equal(result.h3EnteredTxt.p1.preview, 'note-2');
    assert.equal(result.h3EnteredTxt.p1.hasTextEditor, true);
    assert.equal(result.h3EnteredTxt.p1.hasImageGesture, false, '#previewModal must not retain image-gesture on TXT preview');
    assert.ok(result.h3EditorBox && result.h3EditorBox.width > 180 && result.h3EditorBox.height > 150, '#textEditor has drag-sized bounds');

    assert.equal(result.h3AfterHorizDrag?.p1.preview, 'note-2', 'horizontal drag inside #textEditor must not navigate away');
    assert.equal(result.h3AfterHorizDrag?.p1.modalHidden, false);
    assert.equal(result.h3AfterVertDrag?.p1.preview, 'note-2', 'downward drag inside #textEditor must not close preview');
    assert.equal(result.h3AfterVertDrag?.p1.modalHidden, false);
  });

  await t.test('M1: Enter, #previewBox click, and Space sync independent sibling selections and empty fallback', () => {
    assert.equal(result.m1EnterDiff.p0.preview, 'a-2', 'Enter opened sibling selection a-2');
    assert.equal(result.m1EnterDiff.p1.preview, 'b-3', 'Enter opened active selection b-3');

    assert.equal(result.m1BoxDiff.p0.preview, 'a-2', '#previewBox click opened sibling selection a-2');
    assert.equal(result.m1BoxDiff.p1.preview, 'b-3', '#previewBox click opened active selection b-3');

    assert.equal(result.m1SpaceDiff.p0.preview, 'a-2', 'Space opened sibling selection a-2');
    assert.equal(result.m1SpaceDiff.p1.preview, 'b-3', 'Space opened active selection b-3');

    assert.equal(result.m1EnterFallback.p0.preview, 'a-4', 'Enter fell back to active item when sibling selection empty');
    assert.equal(result.m1EnterFallback.p1.preview, 'a-4');

    assert.equal(result.m1BoxFallback.p0.preview, 'a-4', '#previewBox click fell back to active item when sibling selection empty');
    assert.equal(result.m1BoxFallback.p1.preview, 'a-4');

    assert.equal(result.m1SpaceFallback.p0.preview, 'a-4', 'Space fell back to active item when sibling selection empty');
    assert.equal(result.m1SpaceFallback.p1.preview, 'a-4');
  });

  await t.test('M2: active pane at last item (!hasMore) does not advance sibling on right-third tap or ArrowRight', () => {
    assert.equal(result.m2AfterTap.p1.preview, 'b-4');
    assert.equal(result.m2AfterTap.p0.preview, 'a-1', 'tapping right 1/3 at end of active pane did not advance sibling');
    assert.equal(result.m2AfterArrowRight.p1.preview, 'b-4');
    assert.equal(result.m2AfterArrowRight.p0.preview, 'a-1', 'pressing ArrowRight at end of active pane did not advance sibling');
  });

  await t.test('M3: closePreview() returns false and keeps both panes open when sibling TXT is dirty and confirm returns false', () => {
    assert.equal(result.m3Result.closeReturned, false, 'closePreview() must return false when sibling TXT discard is declined');
    assert.ok(result.m3Result.confirmCount >= 1, 'discard confirmation prompted for dirty sibling TXT');
    assert.equal(result.m3Snapshot.p0.preview, 'note-2');
    assert.equal(result.m3Snapshot.p0.modalHidden, false, 'sibling TXT modal remained open');
    assert.equal(result.m3Snapshot.p1.preview, 'b-1');
    assert.equal(result.m3Snapshot.p1.modalHidden, false, 'active preview modal remained open');
  });

  await t.test('M4: switching layout vertical2 -> grid4 mid-animation cancels obsolete turn cleanly without stranding gestures', () => {
    assert.deepEqual(result.m4Errors, [], 'layout switch mid-animation threw no errors');
    assert.equal(result.m4AfterSwitch.layout, 'grid4');
    assert.equal(result.m4AfterSwitch.panes.length, 4);
    assert.equal(result.m4AfterSwitch.p0.preview, 'a-2', 'cancelled swipe did not advance rebuilt pane 0');
    assert.equal(result.m4AfterSwitch.p1.preview, 'b-2', 'cancelled swipe did not advance rebuilt pane 1');
    for (const pane of result.m4AfterSwitch.panes) {
      assert.equal(pane.swipe.peekCount, 0);
      assert.equal(pane.swipe.imgTransform, '');
    }

    assert.equal(result.m4PostSwitchSwipe.p0.preview, 'a-3', 'post-switch swipe works cleanly on rebuilt pane 0');
    assert.equal(result.m4PostSwitchSwipe.p1.preview, 'b-3', 'post-switch swipe works cleanly on rebuilt pane 1');
  });

  await t.test('M5: delayed original finishing mid-drag preserves active translateX(...) drag transform', () => {
    assert.equal(result.m5BeforeSwap.p1.imgPendingOriginal, true, 'drag started while thumbnail stood in for delayed original');
    assert.ok(result.m5BeforeSwap.p1.swipe.imgTransform.includes('translateX(-75px)'));

    assert.match(result.m5AfterSwapMidDrag.p1.imgSrc, /original\/m5-1/, 'delayed original swapped in while finger stayed down');
    assert.equal(result.m5AfterSwapMidDrag.p1.imgPendingOriginal, false);
    assert.ok(
      result.m5AfterSwapMidDrag.p1.swipe.imgTransform.includes('translateX(-75px)'),
      `img.style.transform must stay translateX(-75px) after original swap, got: ${JSON.stringify(result.m5AfterSwapMidDrag.p1.swipe.imgTransform)}`
    );
    assert.ok(
      result.m5AfterSwapMidDrag.p0.swipe.imgTransform.includes('translateX('),
      `sibling drag transform must stay intact too, got: ${JSON.stringify(result.m5AfterSwapMidDrag.p0.swipe.imgTransform)}`
    );
  });

  await t.test('M6: pane 0 spring-back finishing must not clear pane 1 active drag transform on either pane', () => {
    assert.ok(
      result.m6DuringP1Drag.p1.swipe.imgTransform.includes('translateX(-85px)'),
      `pane 1 drag transform cleared by pane 0 spring-back: ${JSON.stringify(result.m6DuringP1Drag.p1.swipe.imgTransform)}`
    );
    assert.ok(
      result.m6DuringP1Drag.p0.swipe.imgTransform.includes('translateX('),
      `pane 0 sibling drag transform cleared by pane 0 spring-back: ${JSON.stringify(result.m6DuringP1Drag.p0.swipe.imgTransform)}`
    );
    assert.equal(result.m6DuringP1Drag.p1.swipe.peekCount, 1);
    assert.equal(result.m6DuringP1Drag.p0.swipe.peekCount, 1);
  });

  await t.test('L1: zoomed pane 1 stays pinned at its zoomed item and scale while swiping pane 0', () => {
    assert.equal(result.l1AfterSwipe.p0.preview, 'a-2', 'pane 0 advanced on swipe');
    assert.equal(result.l1AfterSwipe.p1.preview, 'b-2', 'zoomed pane 1 stayed pinned at b-2');
    assert.equal(result.l1AfterSwipe.p1.zoom.mode, 'zoom');
    assert.equal(result.l1AfterSwipe.p1.zoom.scale, 2);
  });

  await t.test('pointercancel: real CDP touchCancel mid-drag springs back cleanly without turning', () => {
    assert.ok(result.cancelMidDrag.p1.swipe.imgTransform.includes('translateX(-240px)'));
    assert.equal(result.cancelMidDrag.p0.swipe.peekCount, 1);
    assert.equal(result.cancelMidDrag.p1.swipe.peekCount, 1);

    assert.equal(result.afterCancel.p0.preview, 'a-2', 'touchCancel did not turn sibling pane');
    assert.equal(result.afterCancel.p1.preview, 'b-2', 'touchCancel did not turn active pane');
    assert.equal(result.afterCancel.p0.swipe.peekCount, 0);
    assert.equal(result.afterCancel.p1.swipe.peekCount, 0);
    assert.equal(result.afterCancel.p0.swipe.imgTransform, '');
    assert.equal(result.afterCancel.p1.swipe.imgTransform, '');

    assert.equal(result.afterPostCancelSwipe.p0.preview, 'a-3', 'subsequent swipe still works after touchCancel');
    assert.equal(result.afterPostCancelSwipe.p1.preview, 'b-3');
  });

  await t.test('L2: failed prefetch entry is evicted so reopening retries /original and loads cleanly', () => {
    assert.equal(result.l2StatsAfterFirst.fail, 1, 'first prefetch attempt hit 500 error');
    assert.ok(result.l2StatsAfterReopen.total >= 2, `reopening l2-1 must retry prefetching l2-2 (requests=${result.l2StatsAfterReopen.total})`);
    assert.ok(result.l2StatsAfterReopen.ok >= 1, 'retry prefetch succeeded on second attempt');
    assert.equal(result.l2AfterStep.p0.preview, 'l2-2');
    assert.equal(result.l2AfterStep.p0.imgComplete, true);
    assert.ok(result.l2AfterStep.p0.imgNaturalWidth > 0, 'l2-2 image decoded cleanly after retry');
    assert.equal(result.l2AfterStep.p0.hasUnsupported, false);
  });
});
