'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = async virtual => {
  const env = { ...process.env, EAGLEMV_GRID_VIRTUAL: virtual ? '1' : '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/grid-incremental-probe.cjs')], { env, timeout: 35000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_GRID_INCREMENTAL '));
  assert.ok(line, `missing probe result: ${stdout}`);
  return JSON.parse(line.slice('EAGLEMV_GRID_INCREMENTAL '.length));
};

test('item changes swap only the changed cards and a cross-window re-query keeps the rest', { timeout: 40000 }, async () => {
  // The plain grid (localStorage eaglemv.virtualGrid = 0): every card in the DOM.
  const out = await run(false);
  assert.equal(out.virtual, false);
  assert.equal(out.loaded, 1000);
  assert.equal(out.cards, 1000);
  // One edit: one new card, every other card and <img> kept.
  assert.equal(out.renameKept, 999);
  assert.equal(out.renameText, 'G 0003 renamed.png');
  assert.equal(out.renameSameOrder, true);
  // ⌘A then edits that do not show on a card: nothing rebuilt, all selected.
  assert.equal(out.selectAllKept, 1000);
  assert.equal(out.selectedAfter, 1000);
  assert.equal(out.singleSelected, true, 'a changed selected card stays selected');
  assert.equal(out.othersSelected, 1);
  assert.equal(out.gifHover, true, 'a replaced gif card is hydrated');
  // A change that moves the card: reordered in place.
  assert.equal(out.moveKept, 999);
  assert.equal(out.moveOrder, true);
  assert.equal(out.moveIndex, 300);
  // A wholesale reorder falls back to the full rebuild.
  assert.equal(out.reverseKept, 0);
  assert.equal(out.reverseFirst, 'g-0999');
  assert.equal(out.listKept, 999);
  assert.equal(out.listTags, '红色蓝色');
  assert.equal(out.waterfallKept, 1000, 'a change that does not show keeps every 瀑布流 card');
  assert.equal(out.waterfallSameSlots, true);
  assert.equal(out.waterfallMoved, true, 'a new aspect moves the cards below it');
  assert.equal(out.waterfallMatchesRebuild, true, 'to the slots a fresh build gives');
  // Cross-window invalidation: big pages, no 160-item crawl, same result.
  assert.deepEqual(out.refreshQueries, ['0+160', '160+500', '660+460']);
  assert.equal(out.refreshCount, 1000);
  assert.equal(out.refreshOrder, true);
  assert.equal(out.refreshHasNew, true);
  assert.equal(out.refreshDropped, true);
  assert.equal(out.refreshEdited, 'G 0050 edited.png');
  assert.equal(out.refreshKept, 998);
  assert.equal(out.refreshScroll, true);
  assert.deepEqual(out.refreshSelection, ['g-0020', 'g-0021']);
  assert.deepEqual(out.refreshSelectedCards, ['g-0020', 'g-0021']);
  // New thumbnails: no re-query, one card.
  assert.equal(out.thumbQueries, 0);
  assert.equal(out.thumbKept, 999);
  assert.equal(out.thumbSrc, true);
});

test('the same edits keep the same painted cards in the virtual grid (perf item 13)', { timeout: 40000 }, async () => {
  const out = await run(true);
  assert.equal(out.virtual, true);
  assert.equal(out.loaded, 1000);
  assert.ok(out.cards > 0 && out.cards < 200, `painted ${out.cards}`);
  // One edit: one new card among the painted ones.
  assert.equal(out.renameKept, out.cards - 1);
  assert.equal(out.renameText, 'G 0003 renamed.png');
  assert.equal(out.renameSameOrder, true);
  assert.equal(out.selectAllKept, out.cards, 'edits that do not show rebuild nothing');
  assert.equal(out.selectedAfter, out.cards, '⌘A styles every painted card');
  assert.equal(out.singleSelected, true, 'a changed selected card stays selected');
  assert.equal(out.othersSelected, 1);
  assert.equal(out.gifHover, true, 'a replaced gif card is hydrated');
  // The renamed card moves out of the painted rows; the next one comes in.
  assert.equal(out.moveKept, out.moveCards - 1);
  assert.equal(out.moveOrder, true);
  assert.equal(out.moveIndex, 300);
  assert.equal(out.reverseKept, 0);
  assert.equal(out.reverseFirst, 'g-0999');
  assert.equal(out.listKept, out.listCards - 1);
  assert.equal(out.listTags, '红色蓝色');
  assert.equal(out.waterfallKept, out.waterfallCards, 'a change that does not show keeps every painted 瀑布流 card');
  assert.equal(out.waterfallSameSlots, true);
  assert.equal(out.waterfallMoved, true, 'a new aspect moves the cards below it');
  assert.equal(out.waterfallMatchesRebuild, true, 'to the slots a fresh build gives');
  assert.deepEqual(out.refreshQueries, ['0+160', '160+500', '660+460']);
  assert.equal(out.refreshCount, 1000);
  assert.equal(out.refreshOrder, true);
  assert.equal(out.refreshHasNew, true);
  assert.equal(out.refreshDropped, true);
  assert.equal(out.refreshEdited, 'G 0050 edited.png');
  // Only the edited, removed and added cards are new among the painted ones.
  assert.ok(out.refreshKept >= out.refreshCards - 3, `kept ${out.refreshKept} of ${out.refreshCards}`);
  assert.equal(out.refreshScroll, true);
  assert.deepEqual(out.refreshSelection, ['g-0020', 'g-0021']);
  assert.deepEqual(out.refreshSelectedCards, ['g-0020', 'g-0021']);
  assert.equal(out.thumbQueries, 0);
  assert.equal(out.thumbKept, out.thumbCards - 1);
  assert.equal(out.thumbSrc, true);
});
