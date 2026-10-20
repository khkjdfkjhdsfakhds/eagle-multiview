'use strict';
// Perf item 13, step 6: what the virtual grid lifts and what it keeps.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');

test('the manual-order render limit only holds the plain grid back', () => {
  // The virtual grid paints only the rows near the viewport, so a manual
  // order shows every loaded item; the plain grid still renders 3000 at a
  // time and grows as it is scrolled.
  assert.ok(renderer.includes("const items = state.sort === 'manual' && !virtualGridEnabled ? orderedItems.slice(0, activePane()?.manualRenderLimit || SORT_FETCH_CAP) : orderedItems;"));
  assert.ok(renderer.includes("if (!virtualGridEnabled && pane.sort==='manual' && pane.items.length>(pane.manualRenderLimit || SORT_FETCH_CAP)"));
  for (const site of ["if (state.sort === 'manual' && !virtualGridEnabled) {", "if (target.sort === 'manual' && !virtualGridEnabled) {", "if (pane.sort === 'manual' && !virtualGridEnabled) {"]) {
    assert.ok(renderer.includes(site), site);
  }
  assert.equal((renderer.match(/manualRenderLimit = index \+ 1|manualRenderLimit=index\+1/g) || []).length, 2);
});

test('client sorts still stop their backfill at SORT_FETCH_CAP', () => {
  // Measured with the cap lifted over 86k items: a 名称 render took 146ms
  // (the sort alone 137ms), a cross-window reset re-read 1.9s and the
  // backfill 7.6s, so the cap stays until sorting and re-reading are cheaper.
  assert.ok(renderer.includes('const SORT_FETCH_CAP = 3000;'));
  assert.ok(renderer.includes("const continueBackfill = sortBackfillActive && (state.sort === 'manual' || state.items.length < SORT_FETCH_CAP);"));
});
