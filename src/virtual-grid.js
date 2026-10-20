'use strict';

// Card geometry computed from item sizes (perf item 13), so a grid can keep
// only the cards near the viewport in the DOM, as Eagle's InfiniteGrid does
// (DOMRenderer.updateSize sizes cards from their data, not the DOM). The four
// layouts reproduce what the CSS / layoutWaterfall would lay out:
// - justified (自适应): the flex-wrap rows of `.asset-grid.justified` (flex:
//   aspect 1 calc(thumb * aspect), max-width thumb * aspect * 1.5, and the
//   trailing ::after filler flex: 999 1 thumb * 2), resolved with the flexbox
//   algorithm so rows break and grow exactly where the browser puts them.
// - grid (网格): `repeat(auto-fill, minmax(min(thumb, 100%), 1fr))` square cells.
// - waterfall (瀑布流): src/waterfall-layout.js, every card into the shortest
//   column, placed by its whole-pixel height as layoutWaterfall reads it.
// - list (列表): full-width rows of one measured height, 2px apart.
// A card's height is its chrome (padding, border, the fixed name and meta
// lines, measured once from a real card) plus its thumbnail box.
//
// A layout is { count, left, top, width, height } (Float64Array per card)
// and rows { rowStart, rowTop, rowBottom } with rowTop and rowBottom never
// decreasing, so the cards near a scroll position are found by bisection.
// A 瀑布流 card is its own row whose bottom is the lowest bottom so far.
(function exposeVirtualGrid(root, factory) {
  const waterfall = root?.EagleMVWaterfall || (typeof require === 'function' ? require('./waterfall-layout') : null);
  const api = factory(waterfall);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVVirtualGrid = api;
})(typeof window !== 'undefined' ? window : globalThis, waterfall => {
  const GAP = 12;
  const LIST_GAP = 2;
  // .item-card: 5px padding and a 1px border on each side.
  const CARD_INSET = 12;
  // .thumb-wrap's 1px border on each side: its narrowest box.
  const THUMB_BORDER = 2;
  const FILLER_GROW = 999;
  // Blink lays out in 1/64 px units: a thumbnail box's height from its
  // aspect-ratio is rounded to one, and over hundreds of rows the difference
  // would add up to pixels.
  const layoutUnit = value => Math.round(value * 64) / 64;
  const thumbHeight = (cardWidth, aspect) => layoutUnit(Math.max(THUMB_BORDER, cardWidth - CARD_INSET) / aspect);

  // CSS Flexbox §9.7 for one line of growing items: grow ∝ flex factor,
  // clamp at max, freeze the violators, repeat. Items: { basis, max, grow }.
  function resolveLine(items, available) {
    const sizes = items.map(item => Math.min(item.basis, item.max));
    const used = sizes.reduce((sum, size) => sum + size, 0);
    // Overflow only happens to a line's lone first card (a panorama wider
    // than the pane): flex-shrink 1 scaled by basis, down to its border box.
    if (used >= available) {
      const scaled = items.reduce((sum, item) => sum + item.basis, 0) || 1;
      return sizes.map((size, index) => Math.max(CARD_INSET, size - (used - available) * items[index].basis / scaled));
    }
    const frozen = items.map(item => !(item.grow > 0) || item.basis > item.max);
    const initialFree = available - used;
    for (let guard = 0; guard < items.length + 1; guard += 1) {
      let free = available;
      let growSum = 0;
      for (let index = 0; index < items.length; index += 1) {
        if (frozen[index]) free -= sizes[index];
        else { free -= items[index].basis; growSum += items[index].grow; }
      }
      if (!growSum) break;
      if (growSum < 1) free = Math.min(free, initialFree * growSum);
      let violation = 0;
      const clamped = [];
      for (let index = 0; index < items.length; index += 1) {
        if (frozen[index]) continue;
        const target = items[index].basis + free * items[index].grow / growSum;
        const size = Math.min(target, items[index].max);
        sizes[index] = size;
        if (size < target) { violation += size - target; clamped.push(index); }
      }
      if (!violation) break;
      for (const index of clamped) frozen[index] = true;
    }
    return sizes;
  }

  function allocate(count, previous, keep) {
    const out = { count, left: new Float64Array(count), top: new Float64Array(count), width: new Float64Array(count), height: new Float64Array(count) };
    if (previous && keep) {
      for (const key of ['left', 'top', 'width', 'height']) out[key].set(previous[key].subarray(0, keep));
    }
    return out;
  }

  const sameOptions = (a, b) => Boolean(a && b) && a.width === b.width && a.thumb === b.thumb && a.chrome === b.chrome && a.gap === b.gap;

  // The last row of `previous` that starts at or before card `from`.
  function rowAtOrBefore(previous, from) {
    let low = 0;
    let high = previous.rowStart.length - 1;
    while (low < high) { const mid = (low + high + 1) >> 1; if (previous.rowStart[mid] <= from) low = mid; else high = mid - 1; }
    return low;
  }

  // aspects: thumbnail aspect per card (width / height, as --item-aspect).
  // previous: an earlier layout of the same options whose first `from` cards
  // (all of them by default) are the same as these. A row broke where its
  // next card did not fit, so the rows that end before the last unchanged
  // card are kept; the one holding that card may take the changed ones (and
  // the last row the appended ones), and is laid out again with the rest.
  function justified(aspects, { width, thumb, chrome, gap = GAP }, previous = null, from = Infinity) {
    const count = aspects.length;
    const options = { width, thumb, chrome, gap };
    const resume = previous?.kind === 'justified' && sameOptions(previous.options, options) && previous.rowStart.length
      ? rowAtOrBefore(previous, Math.min(from, previous.count, count) - 1)
      : 0;
    const startIndex = resume ? previous.rowStart[resume] : 0;
    const out = allocate(count, previous, startIndex);
    const rowStart = resume ? previous.rowStart.slice(0, resume) : [];
    const rowTop = resume ? previous.rowTop.slice(0, resume) : [];
    const rowBottom = resume ? previous.rowBottom.slice(0, resume) : [];
    let top = resume ? previous.rowTop[resume] : 0;
    let index = startIndex;
    const lineOf = start => {
      const line = [];
      let used = 0;
      let cursor = start;
      for (; cursor <= count; cursor += 1) {
        const filler = cursor === count;
        const basis = filler ? thumb * 2 : thumb * aspects[cursor];
        const max = filler ? Infinity : thumb * aspects[cursor] * 1.5;
        const hypothetical = Math.min(basis, max);
        const outer = hypothetical + (line.length ? gap : 0);
        if (line.length && used + outer > width) break;
        line.push({ basis, max, grow: filler ? FILLER_GROW : aspects[cursor], filler });
        used += outer;
      }
      return { line, end: cursor };
    };
    while (index <= count) {
      const { line, end } = lineOf(index);
      const sizes = resolveLine(line, width - gap * (line.length - 1));
      let left = 0;
      let rowHeight = 0;
      const realCount = line.length - (line.at(-1)?.filler ? 1 : 0);
      for (let k = 0; k < realCount; k += 1) {
        const card = index + k;
        const cardWidth = Math.floor(sizes[k] * 64) / 64;
        const cardHeight = chrome + thumbHeight(cardWidth, aspects[card]);
        out.left[card] = left;
        out.top[card] = top;
        out.width[card] = cardWidth;
        out.height[card] = cardHeight;
        if (cardHeight > rowHeight) rowHeight = cardHeight;
        left += cardWidth + gap;
      }
      if (realCount) {
        rowStart.push(index);
        rowTop.push(top);
        rowBottom.push(top + rowHeight);
      }
      // A line holding only the filler still adds its gap below the last row.
      top += rowHeight + gap;
      index = end;
      if (end > count) break;
    }
    return Object.assign(out, { kind: 'justified', options, rowStart, rowTop, rowBottom, contentHeight: Math.max(0, top - gap) });
  }

  function grid(count, { width, thumb, chrome, gap = GAP }) {
    const out = allocate(count);
    const track = Math.min(thumb, width);
    const columns = Math.max(1, Math.floor((width + gap) / (track + gap)));
    const columnWidth = (width - gap * (columns - 1)) / columns;
    const cardHeight = chrome + thumbHeight(columnWidth, 1);
    const rowStart = [];
    const rowTop = [];
    const rowBottom = [];
    for (let index = 0; index < count; index += 1) {
      const row = Math.floor(index / columns);
      const column = index % columns;
      out.left[index] = column * (columnWidth + gap);
      out.top[index] = row * (cardHeight + gap);
      out.width[index] = columnWidth;
      out.height[index] = cardHeight;
      if (!column) {
        rowStart.push(index);
        rowTop.push(out.top[index]);
        rowBottom.push(out.top[index] + cardHeight);
      }
    }
    return Object.assign(out, {
      kind: 'grid', options: { width, thumb, chrome, gap }, columns, rowStart, rowTop, rowBottom,
      contentHeight: rowStart.length ? rowBottom.at(-1) : 0
    });
  }

  // previous / from: as for justified; 瀑布流 continues from the column
  // heights the unchanged cards left, so they never move (layoutWaterfall's
  // append).
  function waterfallLayout(aspects, { width, thumb, chrome, gap = GAP }, previous = null, from = Infinity) {
    const count = aspects.length;
    const options = { width, thumb, chrome, gap };
    const columns = waterfall.columnsFor(width, thumb, gap);
    const resume = previous?.kind === 'waterfall' && sameOptions(previous.options, options);
    const keep = resume ? Math.min(from, previous.count, count) : 0;
    const out = allocate(count, previous, keep);
    let heights = new Array(columns.count).fill(0);
    if (resume && keep === previous.count) heights = previous.heights.slice();
    else {
      for (let index = 0; index < keep; index += 1) {
        const column = Math.round(previous.left[index] / (columns.width + gap));
        heights[column] = Math.max(heights[column], previous.top[index] + Math.round(previous.height[index]) + gap);
      }
    }
    const rowStart = resume ? previous.rowStart.slice(0, keep) : [];
    const rowTop = resume ? previous.rowTop.slice(0, keep) : [];
    const rowBottom = resume ? previous.rowBottom.slice(0, keep) : [];
    let lowest = rowBottom.length ? rowBottom.at(-1) : 0;
    const exact = [];
    const sizes = [];
    for (let index = keep; index < count; index += 1) {
      const height = chrome + thumbHeight(columns.width, aspects[index]);
      exact.push(height);
      // layoutWaterfall places by offsetHeight, the box rounded to a pixel.
      sizes.push(Math.round(height));
    }
    waterfall.place(heights, sizes, columns.width, gap).forEach(({ left, top }, k) => {
      const index = keep + k;
      out.left[index] = left;
      out.top[index] = top;
      out.width[index] = columns.width;
      out.height[index] = exact[k];
      lowest = Math.max(lowest, top + exact[k]);
      rowStart.push(index);
      rowTop.push(top);
      rowBottom.push(lowest);
    });
    return Object.assign(out, {
      kind: 'waterfall', options, columns: columns.count, heights, rowStart, rowTop, rowBottom,
      contentHeight: waterfall.contentHeight(heights, gap)
    });
  }

  function list(count, { width, rowHeight, gap = LIST_GAP }) {
    const out = allocate(count);
    const rowStart = new Array(count);
    const rowTop = new Array(count);
    const rowBottom = new Array(count);
    for (let index = 0; index < count; index += 1) {
      const top = index * (rowHeight + gap);
      out.top[index] = top;
      out.width[index] = width;
      out.height[index] = rowHeight;
      rowStart[index] = index;
      rowTop[index] = top;
      rowBottom[index] = top + rowHeight;
    }
    return Object.assign(out, {
      kind: 'list', options: { width, rowHeight, gap }, rowStart, rowTop, rowBottom,
      contentHeight: count ? rowBottom[count - 1] : 0
    });
  }

  // [start, end) of the cards whose rows overlap [from, to].
  function range(layout, from, to) {
    const { rowStart, rowTop, rowBottom } = layout;
    if (!rowStart?.length) return [0, 0];
    let low = 0;
    let high = rowStart.length;
    while (low < high) { const mid = (low + high) >> 1; if (rowBottom[mid] < from) low = mid + 1; else high = mid; }
    const first = low;
    high = rowStart.length;
    while (low < high) { const mid = (low + high) >> 1; if (rowTop[mid] <= to) low = mid + 1; else high = mid; }
    const last = low; // exclusive row
    if (first >= last) return [0, 0];
    return [rowStart[first], last < rowStart.length ? rowStart[last] : layout.count];
  }

  return { GAP, LIST_GAP, CARD_INSET, THUMB_BORDER, resolveLine, justified, grid, waterfall: waterfallLayout, list, range };
});
