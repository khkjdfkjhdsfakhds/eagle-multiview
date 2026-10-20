'use strict';
// Perf item 13: the virtual grid in a real renderer (test-support/virtual-grid-probe.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('virtual grid: a small DOM window placed by the computed layout in all four layouts, through scrolling, paging, changes and relayouts', { timeout: 90000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/virtual-grid-probe.cjs')], { env, timeout: 85000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_VIRTUAL_GRID '));
  assert.ok(line, `missing probe result: ${stdout}`);
  const out = JSON.parse(line.slice('EAGLEMV_VIRTUAL_GRID '.length));
  assert.equal(out.flexCards, 1200, 'with the switch off every card is in the DOM');
  const window = (label, entry, { contiguous = true } = {}) => {
    assert.ok(entry.count > 0 && entry.count < 200, `${label}: ${entry.count} cards in the DOM (of 1200)`);
    assert.ok(entry.off < 0.05, `${label}: cards ${entry.off}px off their computed boxes`);
    if (contiguous) assert.equal(entry.contiguous, true, `${label}: one run of cards`);
    assert.equal(entry.covers, true, `${label}: the viewport's top is covered`);
    assert.equal(entry.coversBottom, true, `${label}: the viewport's bottom is covered`);
  };
  assert.equal(out.firstPage.virtual, true);
  window('first page', out.firstPage);
  window('paged in', out.paged);
  assert.equal(out.paged.items, 1200);
  assert.equal(out.paged.kept, out.firstPage.count, 'cards painted before a page arrived stay');
  // The flex grid would put the cards in the same places (1/64 px rounding
  // adds up over the rows).
  assert.ok(out.flexDrift < 3, `drift from the flex grid: ${out.flexDrift}px`);
  assert.ok(out.scrollHeight < 3, `grid height differs by ${out.scrollHeight}px`);
  window('middle', out.middle);
  window('bottom', out.bottom);
  assert.equal(out.selectAllPainted, true, 'cards painted after ⌘A come in selected');
  assert.equal(out.cleared, true);
  window('item change', out.change);
  assert.equal(out.change.kept, out.change.total - 1, 'one item change swaps one card');
  assert.match(out.change.text, / renamed\.png$/);
  assert.equal(out.revealFar, true, 'a far card is scrolled to and painted');
  assert.equal(out.focusKept, true, 'the focused card is not recycled');
  // The focused card stays out of range from here on.
  window('narrower pane', out.resize, { contiguous: false });
  assert.ok(out.resize.width > 0 && out.resize.width < 600);
  assert.ok(out.resize.anchorOffset !== null && out.resize.anchorOffset < 1, `first visible card moved ${out.resize.anchorOffset}px`);
  window('thumbnail size', out.thumb, { contiguous: false });
  assert.ok(out.thumb.anchorOffset !== null && out.thumb.anchorOffset < 1, `first visible card moved ${out.thumb.anchorOffset}px`);
  assert.equal(out.grid.virtual, true);
  window('网格', out.grid, { contiguous: false });
  window('hidden pane shown again', out.shown, { contiguous: false });
  // 瀑布流 and 列表 put every card and row where their own layouts do.
  for (const mode of ['waterfall', 'list']) {
    assert.equal(out.modes[mode].virtual, true, `${mode} is virtual`);
    assert.ok(out.modes[mode].off < 0.05, `${mode}: ${out.modes[mode].off}px from the plain layout`);
    window(mode, out.modes[mode]);
  }
  assert.equal(out.modes.list.header, true, 'the list keeps its column header');
  assert.equal(out.modes.list.columns, true, 'every row has its columns');
  assert.equal(out.modes.list.tagShown, true, 'a changed row shows its new tags');
  assert.equal(out.compressed.compressed, true);
  assert.equal(out.compressed.height, 20000);
  assert.equal(out.compressed.lastVisible, true, 'the compressed range reaches the last card');
  assert.equal(out.compressedTop, true);
  assert.equal(out.compressedReveal, true);
});
