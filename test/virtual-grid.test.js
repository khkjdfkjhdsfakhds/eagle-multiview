'use strict';

// Geometry of the virtual grid (perf item 13): the four layouts computed from
// item sizes, their resumable appends, and the visible range.
const test = require('node:test');
const assert = require('node:assert/strict');
const virtual = require('../src/virtual-grid');
const waterfall = require('../src/waterfall-layout');

test('virtual grid: justified rows break and grow like the flex-wrap grid', () => {
  // 600 wide, thumb 100: 2 + 1 + 1.5 = 450 + 24 gap fits; the next 2.0 does not.
  const layout = virtual.justified([2, 1, 1.5, 2, 1], { width: 600, thumb: 100, chrome: 40 });
  assert.deepEqual(layout.rowStart, [0, 3]);
  // Row 1 grows by 126 shared 2 : 1 : 1.5 (no clamp: 1.5× max is not reached).
  assert.ok(Math.abs(layout.width[0] - 256) < 1e-9);
  assert.ok(Math.abs(layout.width[1] - 128) < 1e-9);
  assert.ok(Math.abs(layout.width[2] - 192) < 1e-9);
  assert.equal(layout.left[1], 268);
  // Card height = chrome + (width - 12) / aspect, the row as tall as its tallest.
  assert.ok(Math.abs(layout.height[0] - (40 + 244 / 2)) < 1e-9);
  assert.equal(layout.top[3], layout.rowBottom[0] + 12);
  // The last row shares its free space with the 999-weight filler: it barely grows.
  assert.ok(layout.width[3] > 200 && layout.width[3] < 201);
  assert.equal(layout.contentHeight, layout.rowBottom[1]);
  // Without room for the filler the last row grows like any other, and the
  // filler's own line adds one gap below it.
  const wrapped = virtual.justified([2, 1, 1], { width: 600, thumb: 100, chrome: 0 });
  assert.equal(wrapped.width[0], 288);
  assert.equal(wrapped.contentHeight, wrapped.rowBottom[0] + 12);
});

test('virtual grid: growth stops at 1.5× the thumbnail width', () => {
  // A lone portrait before a panorama that cannot join its row.
  const layout = virtual.justified([0.5, 5], { width: 400, thumb: 100, chrome: 0 });
  assert.deepEqual(layout.rowStart, [0, 1]);
  assert.equal(layout.width[0], 75);
  // The panorama alone is wider than the pane and shrinks to fit it.
  assert.equal(layout.width[1], 400);
});

const aspectsOf = count => Array.from({ length: count }, (_, index) => [1, 1.5, 0.66, 5, 0.2, 1.78, 0.56, 0.98, 1.33, 0.04 + 0.2][(index * 7 + (index >> 3)) % 10]);
const sameLayout = (a, b) => {
  assert.equal(a.count, b.count);
  for (const key of ['left', 'top', 'width', 'height']) assert.deepEqual([...a[key]], [...b[key]], key);
  assert.deepEqual(a.rowStart, b.rowStart);
  assert.deepEqual(a.rowTop, b.rowTop);
  assert.deepEqual(a.rowBottom, b.rowBottom);
  assert.equal(a.contentHeight, b.contentHeight);
};

test('virtual grid: an appended page resumes from the last row and matches a fresh layout', () => {
  const options = { width: 898, thumb: 168, chrome: 55.5 };
  const all = aspectsOf(1000);
  const page = virtual.justified(all.slice(0, 160), options);
  sameLayout(virtual.justified(all, options, page), virtual.justified(all, options));
  // The same items again (a re-render): only the last row is laid out again.
  const full = virtual.justified(all, options);
  sameLayout(virtual.justified(all, options, full), full);
  // Other options never resume.
  sameLayout(virtual.justified(all, { ...options, width: 700 }, page), virtual.justified(all, { ...options, width: 700 }));
  const fall = virtual.waterfall(all.slice(0, 160), options);
  sameLayout(virtual.waterfall(all, options, fall), virtual.waterfall(all, options));
  // A change in the middle (an item moved or its size changed) keeps the
  // rows, or column heights, before it.
  const changed = all.slice();
  changed[517] = 3.3;
  changed.splice(700, 1);
  sameLayout(virtual.justified(changed, options, full, 517), virtual.justified(changed, options));
  const fullFall = virtual.waterfall(all, options);
  sameLayout(virtual.waterfall(changed, options, fullFall, 517), virtual.waterfall(changed, options));
  sameLayout(virtual.justified(changed, options, full, 0), virtual.justified(changed, options));
  // Other options never resume, and never borrow the old column heights.
  sameLayout(virtual.waterfall(all, { ...options, width: 500 }, fullFall, 900), virtual.waterfall(all, { ...options, width: 500 }));
});

test('virtual grid: square cells and the visible range', () => {
  const layout = virtual.grid(10, { width: 348, thumb: 100, chrome: 30 });
  assert.equal(layout.columns, 3);
  assert.equal(layout.width[0], 108);
  assert.equal(layout.height[0], 30 + 96);
  assert.deepEqual(layout.rowStart, [0, 3, 6, 9]);
  assert.deepEqual(virtual.range(layout, 0, 10), [0, 3]);
  assert.deepEqual(virtual.range(layout, 130, 140), [3, 6]);
  assert.deepEqual(virtual.range(layout, 0, 10000), [0, 10]);
  assert.deepEqual(virtual.range(layout, 10000, 20000), [0, 0]);
  // A pane narrower than the thumbnail is one shrunken column.
  const narrow = virtual.grid(3, { width: 80, thumb: 168, chrome: 30 });
  assert.equal(narrow.columns, 1);
  assert.equal(narrow.width[0], 80);
});

test('virtual grid: 瀑布流 places like layoutWaterfall, by whole-pixel heights', () => {
  const aspects = [1, 0.5, 2, 1.3, 0.7, 1, 3];
  const options = { width: 600, thumb: 168, chrome: 55.5 };
  const layout = virtual.waterfall(aspects, options);
  const columns = waterfall.columnsFor(600, 168);
  assert.equal(layout.columns, columns.count);
  // Thumbnail heights are rounded to Blink's 1/64 px layout unit.
  const heightOf = aspect => 55.5 + Math.round((columns.width - 12) / aspect * 64) / 64;
  const expected = waterfall.place(new Array(columns.count).fill(0), aspects.map(aspect => Math.round(heightOf(aspect))), columns.width);
  expected.forEach(({ left, top }, index) => {
    assert.equal(layout.left[index], left);
    assert.equal(layout.top[index], top);
    assert.equal(layout.width[index], columns.width);
    assert.equal(layout.height[index], heightOf(aspects[index]));
  });
  // Tops never decrease and each row's bottom is the lowest so far, so the
  // range bisects: every card overlapping the window is in it.
  const many = virtual.waterfall(aspectsOf(500), options);
  for (let index = 1; index < many.count; index += 1) {
    assert.ok(many.top[index] >= many.top[index - 1]);
    assert.ok(many.rowBottom[index] >= many.rowBottom[index - 1]);
  }
  for (const [from, to] of [[0, 300], [5000, 5600], [20000, 20900]]) {
    const [start, end] = virtual.range(many, from, to);
    for (let index = 0; index < many.count; index += 1) {
      const overlaps = many.top[index] <= to && many.top[index] + many.height[index] >= from;
      if (overlaps) assert.ok(index >= start && index < end, `card ${index} overlaps ${from}–${to}`);
    }
  }
});

test('virtual grid: list rows', () => {
  const layout = virtual.list(4, { width: 500, rowHeight: 52 });
  assert.deepEqual([...layout.top], [0, 54, 108, 162]);
  assert.deepEqual([...layout.width], [500, 500, 500, 500]);
  assert.equal(layout.contentHeight, 214);
  assert.deepEqual(virtual.range(layout, 60, 100), [1, 2]);
});
