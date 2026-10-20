'use strict';
// Perf item 13, in a real renderer: with the virtual grid on, only the cards
// near the viewport are in the DOM, placed where the computed layout puts
// them (and where the flex / grid layout would), while scrolling, paging,
// selection, item changes, relayouts, focus and hidden panes keep working.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-virtual-grid-'));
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
    await until(() => state.connected, 'connect');
    const pane = activePane();
    const out = {};
    const grid = () => document.querySelector('#itemGrid .asset-grid');
    const scroller = $('#gridScroller');
    const scroll = async top => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); await frame(); };
    // The painted cards against the model and the viewport.
    const check = () => {
      const g = grid();
      const v = g._virtual;
      const box = g.getBoundingClientRect();
      const ids = [...g.children].map(card => card.dataset.id);
      const indices = ids.map(id => v.ids.indexOf(id));
      let off = 0;
      for (const [k, card] of [...g.children].entries()) {
        const r = card.getBoundingClientRect();
        const i = indices[k];
        off = Math.max(off, Math.abs(r.left - box.left - v.layout.left[i]), Math.abs(r.top - box.top - v.layout.top[i] - v.shift), Math.abs(r.width - v.layout.width[i]), Math.abs(r.height - v.layout.height[i]));
      }
      const sbox = scroller.getBoundingClientRect();
      const rects = [...g.children].map(card => card.getBoundingClientRect());
      return {
        count: ids.length, off: +off.toFixed(3),
        contiguous: indices.every((index, k) => !k || index === indices[k - 1] + 1),
        covers: rects.some(r => r.top <= sbox.top) || scroller.scrollTop < 50,
        coversBottom: rects.some(r => r.bottom >= sbox.bottom) || indices.at(-1) === v.ids.length - 1
      };
    };
    pane.currentView = { kind: 'folder', id: 'mv-folder' };
    setPaneViewMode('justified');
    applyThumbnailSize(168, { persist: false });
    // Flex positions with the virtual grid off, for comparison.
    virtualGridEnabled = false;
    await refresh({ reset: true, paneId: pane.id, minimumCount: probe.items.length });
    await until(() => !pane.loading && pane.items.length === probe.items.length, 'loaded');
    const flexBox = grid().getBoundingClientRect();
    const flex = [...grid().children].map(card => { const r = card.getBoundingClientRect(); return [r.left - flexBox.left, r.top - flexBox.top, r.width]; });
    out.flexCards = grid().children.length;
    // 1. On: a page at a time, from the top.
    virtualGridEnabled = true;
    await refresh({ reset: true, paneId: pane.id });
    await until(() => !pane.loading, 'first page');
    out.firstPage = { items: pane.items.length, ...check(), virtual: grid().classList.contains('virtual') };
    // Paging in appends and resumes the layout; painted cards stay.
    const marks = new Map([...grid().children].map(card => [card.dataset.id, card]));
    await refresh({ reset: false, paneId: pane.id, preserveScroll: true, minimumCount: probe.items.length });
    await until(() => !pane.loading && pane.items.length === probe.items.length, 'all pages');
    out.paged = { items: pane.items.length, kept: [...grid().children].filter(card => marks.get(card.dataset.id) === card).length, ...check() };
    // Same places as the flex grid.
    const v = grid()._virtual;
    let drift = 0;
    flex.forEach(([left, top, width], i) => { drift = Math.max(drift, Math.abs(left - v.layout.left[i]), Math.abs(top - v.layout.top[i]), Math.abs(width - v.layout.width[i])); });
    out.flexDrift = +drift.toFixed(3);
    out.scrollHeight = Math.abs(grid().getBoundingClientRect().height - flexBox.height);
    // 2. Scrolling paints the rows that come into range.
    await scroll(scroller.scrollHeight / 2);
    out.middle = check();
    await scroll(scroller.scrollHeight);
    out.bottom = check();
    await scroll(0);
    // 3. ⌘A: cards painted afterwards come in selected.
    selectAllItems();
    await scroll(scroller.scrollHeight / 3);
    out.selectAllPainted = [...grid().children].every(card => card.classList.contains('selected'));
    clearSelection();
    out.cleared = [...grid().children].every(card => !card.classList.contains('selected'));
    // 4. An item change swaps only its own card.
    const before = new Map([...grid().children].map(card => [card.dataset.id, card]));
    const target = grid().children[5].dataset.id;
    const at = pane.items.findIndex(item => item.id === target);
    const renamed = { ...pane.items[at], name: pane.items[at].name + ' renamed' };
    pane.items[at] = renamed; pane.itemMap.set(renamed.id, renamed);
    renderGrid({ preserveScroll: true });
    out.change = { kept: [...grid().children].filter(card => before.get(card.dataset.id) === card).length, total: grid().children.length, text: grid().querySelector('.item-card[data-id="' + target + '"] .card-name').textContent, ...check() };
    // 5. A far card is revealed: scrolled to and painted.
    const far = pane.items.at(-3).id;
    const card = revealVirtualCard(pane.id, far);
    out.revealFar = Boolean(card) && card.dataset.id === far && card.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().bottom + 1;
    // 6. A focused card stays in the DOM when scrolled far away.
    card.focus();
    await scroll(0);
    out.focusKept = document.activeElement === card && card.isConnected;
    grid().children[0].focus();
    await scroll(scroller.scrollHeight / 2);
    // 7. A narrower pane and another thumbnail size lay out again and keep the
    // first visible card where it was.
    const anchorOf = () => {
      const g = grid(); const vv = g._virtual; const sbox = scroller.getBoundingClientRect();
      const first = [...g.children].map(c => [c, c.getBoundingClientRect()]).filter(([, r]) => r.bottom > sbox.top).sort((a, b) => a[1].top - b[1].top || a[1].left - b[1].left)[0];
      return { id: first[0].dataset.id, top: first[1].top - sbox.top };
    };
    const anchor = anchorOf();
    const content = document.querySelector('.content-pane');
    content.style.flex = '0 0 600px'; content.style.width = '600px';
    await frame(); await frame();
    const anchorCard = grid().querySelector('.item-card[data-id="' + anchor.id + '"]');
    out.resize = { width: grid()._virtual.width, anchorOffset: anchorCard ? +Math.abs(anchorCard.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top).toFixed(2) : null, ...check() };
    const anchor2 = anchorOf();
    applyThumbnailSize(240, { persist: false });
    await frame(); await frame();
    const anchorCard2 = grid().querySelector('.item-card[data-id="' + anchor2.id + '"]');
    out.thumb = { anchorOffset: anchorCard2 ? +Math.abs(anchorCard2.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor2.top).toFixed(2) : null, ...check() };
    // 8. 网格 the same way.
    setPaneViewMode('grid');
    await frame();
    out.grid = { virtual: grid().classList.contains('virtual') && grid().classList.contains('grid'), ...check() };
    // 9. A hidden pane lays out once shown.
    content.style.display = 'none';
    await frame(); await frame();
    content.style.display = '';
    await frame(); await frame();
    out.shown = { width: grid()._virtual.width, ...check() };
    // 11. 瀑布流 and 列表: the cards and rows where their own layouts put
    // them (layoutWaterfall, the flex column), the list header and columns kept.
    content.style.flex = ''; content.style.width = '';
    applyThumbnailSize(168, { persist: false });
    out.modes = {};
    for (const mode of ['waterfall', 'list']) {
      setPaneViewMode(mode);
      virtualGridEnabled = false;
      $('#itemGrid')._gridPrefix = null;
      renderGrid({ preserveScroll: false });
      await frame();
      const plainBox = grid().getBoundingClientRect();
      const plain = [...grid().children].map(card => { const r = card.getBoundingClientRect(); return [r.left - plainBox.left, r.top - plainBox.top, r.width, r.height]; });
      virtualGridEnabled = true;
      $('#itemGrid')._gridPrefix = null;
      renderGrid({ preserveScroll: false });
      await frame();
      const layout = grid()._virtual.layout;
      let off = 0;
      plain.forEach(([left, top, width, height], i) => { off = Math.max(off, Math.abs(left - layout.left[i]), Math.abs(top - layout.top[i]), Math.abs(width - layout.width[i]), Math.abs(height - layout.height[i])); });
      await scroll(scroller.scrollHeight / 2);
      const entry = { virtual: grid().classList.contains('virtual') && grid().classList.contains(mode), off: +off.toFixed(3), ...check() };
      if (mode === 'list') {
        entry.header = Boolean(document.querySelector('#itemGrid .list-header'));
        entry.columns = [...grid().children].every(card => card.querySelector('.list-col-resolution'));
        const row = grid().children[3];
        const id = row.dataset.id;
        const at = pane.items.findIndex(item => item.id === id);
        const tagged = { ...pane.items[at], tags: ['新标签'] };
        pane.items[at] = tagged; pane.itemMap.set(id, tagged);
        renderGrid({ preserveScroll: true });
        entry.tagShown = grid().querySelector('.item-card[data-id="' + id + '"] .list-col-tags')?.textContent.includes('新标签');
      }
      out.modes[mode] = entry;
    }
    // 10. A layout taller than a box can be: the scroll range is compressed
    // and still reaches the first and the last card.
    setPaneViewMode('justified');
    virtualGridMaxHeight = 20000;
    $('#itemGrid')._gridPrefix = null;
    renderGrid({ preserveScroll: false });
    await scroll(scroller.scrollHeight);
    const lastId = pane.items.at(-1).id;
    const last = grid().querySelector('.item-card[data-id="' + lastId + '"]');
    out.compressed = {
      compressed: grid()._virtual.compressed, height: grid().getBoundingClientRect().height,
      lastVisible: Boolean(last) && last.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().bottom + 1 && last.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top,
      ...check()
    };
    await scroll(0);
    out.compressedTop = grid().children[0]?.dataset.id === pane.items[0].id;
    const revealed = revealVirtualCard(pane.id, pane.items[600].id);
    out.compressedReveal = Boolean(revealed) && revealed.getBoundingClientRect().top >= scroller.getBoundingClientRect().top - 1 && revealed.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().bottom + 1;
    virtualGridMaxHeight = 30000000;
    return out;
  })()`);
  console.log('EAGLEMV_VIRTUAL_GRID ' + JSON.stringify(result));
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
