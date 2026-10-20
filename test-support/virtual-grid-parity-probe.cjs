'use strict';
// Perf item 13, step 1, in a real renderer: the geometry src/virtual-grid.js
// computes from item sizes matches what the browser (flex, grid) and
// layoutWaterfall lay out, card for card, in all four layouts, at the
// thumbnail extremes and in a wide, a split and a four-way-narrow pane.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-virtual-parity-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1400, height: 900, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'virtual-grid-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const until = async (fn, label) => { for (let i = 0; i < 250; i++) { if (fn()) return; await wait(20); } throw Error('timeout: ' + label); };
    const probe = window.__virtualGrid;
    const vg = window.EagleMVVirtualGrid;
    await until(() => state.connected, 'connect');
    // The browser's own layout: the plain grid.
    virtualGridEnabled = false;
    const pane = activePane();
    pane.currentView = { kind: 'folder', id: 'mv-folder' };
    await refresh({ reset: true, paneId: pane.id, minimumCount: probe.items.length });
    await until(() => !pane.loading && pane.items.length === probe.items.length, 'loaded');
    const pad = document.querySelector('.content-pane');
    const out = [];
    for (const paneWidth of ['', '520px', '150px']) {
      pad.style.flex = paneWidth ? '0 0 ' + paneWidth : '';
      pad.style.width = paneWidth;
      for (const mode of ['justified', 'grid', 'waterfall', 'list']) {
        setPaneViewMode(mode);
        for (const thumbSize of [64, 168, 260]) {
          applyThumbnailSize(thumbSize, { persist: false });
          $('#itemGrid')._gridPrefix = null;
          renderGrid({ preserveScroll: false });
          await frame();
          const grid = document.querySelector('#itemGrid .asset-grid');
          const box = grid.getBoundingClientRect();
          const cards = [...grid.children];
          const dom = cards.map(card => { const r = card.getBoundingClientRect(); return [r.left - box.left, r.top - box.top, r.width, r.height]; });
          const first = cards[0];
          const chrome = first.getBoundingClientRect().height - first.querySelector('.thumb-wrap').getBoundingClientRect().height;
          const width = box.width;
          const thumb = currentThumbnailSize();
          const aspects = pane.items.map(item => Number(itemThumbnailAspect(item).toFixed(4)));
          const layout = mode === 'grid' ? vg.grid(aspects.length, { width, thumb, chrome })
            : mode === 'justified' ? vg.justified(aspects, { width, thumb, chrome })
            : mode === 'waterfall' ? vg.waterfall(aspects, { width, thumb, chrome })
            : vg.list(aspects.length, { width, rowHeight: first.getBoundingClientRect().height });
          let worst = 0, breaks = 0, at = -1, size = 0, rowGap = 0;
          dom.forEach(([left, top, w, h], i) => {
            const d = Math.max(Math.abs(left - layout.left[i]), Math.abs(top - layout.top[i]), Math.abs(w - layout.width[i]), Math.abs(h - layout.height[i]));
            if (d > worst) { worst = d; at = i; }
            size = Math.max(size, Math.abs(w - layout.width[i]), Math.abs(h - layout.height[i]));
            // Each row's step from the previous one (where any drift comes from).
            if (i && Math.abs(top - dom[i - 1][1]) > 0.5) rowGap = Math.max(rowGap, Math.abs((top - dom[i - 1][1]) - (layout.top[i] - layout.top[i - 1])));
            if (mode === 'justified' && i && (Math.abs(top - dom[i - 1][1]) > 0.5) !== (layout.top[i] !== layout.top[i - 1])) breaks += 1;
          });
          const heights = new Set(cards.map(card => +(card.getBoundingClientRect().height - card.querySelector('.thumb-wrap').getBoundingClientRect().height).toFixed(2)));
          out.push({ paneWidth: paneWidth || 'full', mode, thumb: thumbSize, width: +width.toFixed(2), worst: +worst.toFixed(3), at, size: +size.toFixed(3), rowGap: +rowGap.toFixed(3), breaks, chromes: heights.size, height: +Math.abs(box.height - layout.contentHeight).toFixed(3) });
        }
      }
    }
    return out;
  })()`);
  console.log('EAGLEMV_VIRTUAL_PARITY ' + JSON.stringify(result));
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
