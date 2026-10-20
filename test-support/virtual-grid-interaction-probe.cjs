'use strict';
// Perf item 13, step 3, in a real renderer: the interactions that used to
// find cards in the DOM work from the computed layout in a virtual grid —
// arrow keys (and the same target as the plain grid, in all four layouts), ⇧-arrows, preview ↑/↓,
// box selection over rows never painted, revealing a far card, the folder
// picker's anchor, and a web drag whose source card scrolls out of range.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-virtual-interaction-'));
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
    const scroller = $('#gridScroller');
    const grid = () => document.querySelector('#itemGrid .asset-grid');
    const scroll = async top => { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); await frame(); };
    const only = () => state.selected.size === 1 ? [...state.selected][0] : null;
    const visible = id => {
      const card = grid().querySelector('.item-card[data-id="' + id + '"]');
      if (!card) return false;
      const r = card.getBoundingClientRect(); const v = scroller.getBoundingClientRect();
      return r.top >= v.top - 1 && r.bottom <= v.bottom + 1;
    };
    pane.currentView = { kind: 'folder', id: 'mv-folder' };
    setPaneViewMode('justified');
    applyThumbnailSize(168, { persist: false });
    await refresh({ reset: true, paneId: pane.id, minimumCount: probe.items.length });
    await until(() => !pane.loading && pane.items.length === probe.items.length, 'loaded');
    // 1. The same arrow-key and preview targets as the flex grid, from 24
    // cards spread over the view (the flex grid has every card in the DOM).
    const sample = Array.from({ length: 24 }, (_, k) => pane.items[Math.floor(k * (pane.items.length - 1) / 23)].id);
    const targets = virtual => {
      virtualGridEnabled = virtual;
      $('#itemGrid')._gridPrefix = null;
      renderGrid({ preserveScroll: false });
      const found = [];
      for (const id of sample) {
        selectItem(id);
        revealItemCard(pane.id, id);
        for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
          const box = selectedCardBox(pane.id);
          found.push(directionalBox(gridCardBoxes(pane.id, { around: virtual ? box : null }), box, key)?.id || null);
        }
        state.previewId = id;
        found.push(previewDirectionalItemId('ArrowDown'), previewDirectionalItemId('ArrowUp'));
        state.previewId = null;
      }
      return found;
    };
    out.sameTargets = 0; out.targetCount = 0; out.mismatch = [];
    for (const mode of ['grid', 'waterfall', 'list', 'justified']) {
      setPaneViewMode(mode);
      const flexTargets = targets(false);
      const virtualTargets = targets(true);
      out.sameTargets += flexTargets.filter((id, k) => id === virtualTargets[k]).length;
      out.targetCount += flexTargets.length;
      out.mismatch.push(...flexTargets.map((id, k) => id === virtualTargets[k] ? null : [mode, k, id, virtualTargets[k]]).filter(Boolean).slice(0, 3));
    }
    await frame();
    // 2. Arrow keys reveal and focus the card they move to.
    await scroll(0);
    selectItem(pane.items[0].id);
    for (let k = 0; k < 12; k += 1) { moveCardFocus('ArrowDown'); await frame(); }
    out.downTwelve = { id: only(), visible: visible(only()), focused: document.activeElement?.dataset?.id === only(), notFirst: only() !== pane.items[0].id };
    // 3. Selected card scrolled out of view: within Eagle's 2000px recycle
    // threshold ↓ still moves (and scrolls back); beyond it ↑/↓ do nothing,
    // as in Eagle, while → still moves from it.
    const near = only();
    await scroll(scroller.scrollTop + scroller.clientHeight + 600);
    moveCardFocus('ArrowDown'); await frame();
    out.nearOffscreen = { moved: only() !== near, visible: visible(only()) };
    const far = only();
    await scroll(scroller.scrollTop + scroller.clientHeight + 4000);
    const scrolledTo = scroller.scrollTop;
    moveCardFocus('ArrowDown'); await frame();
    moveCardFocus('ArrowUp'); await frame();
    out.farVertical = { stayed: only() === far, scroll: Math.abs(scroller.scrollTop - scrolledTo) };
    moveCardFocus('ArrowRight'); await frame();
    out.farRight = { moved: only() !== far, visible: visible(only()) };
    // 4. Nothing selected: ↑ goes to the very last card (not the last painted).
    clearSelection(); await scroll(0);
    moveCardFocus('ArrowUp'); await frame();
    out.lastCard = { id: only() === pane.items.at(-1).id, visible: visible(only()) };
    // 5. ⇧↓ extends the selection and reveals its edge.
    await scroll(0);
    selectItem(pane.items[2].id);
    for (let k = 0; k < 10; k += 1) { stepSelectionByKey(1); await frame(); }
    const edge = sortedItems().map(item => item.id).filter(id => state.selected.has(id)).at(-1);
    out.shiftDown = { size: state.selected.size, edgeVisible: visible(edge) };
    // 6. Box selection: start at the top, scroll far down, finish there; every
    // card the box spans is selected, painted or not.
    clearSelection();
    await scroll(0);
    const sbox = scroller.getBoundingClientRect();
    const startX = sbox.left + 3, startY = sbox.top + 2;
    scroller.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 9, pointerType: 'mouse', clientX: startX, clientY: startY }));
    scroller.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1, pointerId: 9, pointerType: 'mouse', clientX: startX + 40, clientY: startY + 40 }));
    scroller.scrollTop = 6000;
    scroller.dispatchEvent(new Event('scroll'));
    await frame();
    const endX = sbox.left + scroller.clientWidth - 20, endY = sbox.top + 300;
    scroller.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1, pointerId: 9, pointerType: 'mouse', clientX: endX, clientY: endY }));
    await frame();
    scroller.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, pointerType: 'mouse', clientX: endX, clientY: endY }));
    const v = grid()._virtual;
    const gridTop = grid().getBoundingClientRect().top - sbox.top + scroller.scrollTop;
    const bottomInGrid = endY - sbox.top + scroller.scrollTop - gridTop;
    let expected = 0;
    for (let i = 0; i < v.layout.count; i += 1) if (v.layout.top[i] < bottomInGrid) expected += 1;
    out.marquee = { selected: state.selected.size, expected, painted: grid().children.length, firstIn: state.selected.has(pane.items[0].id) };
    clearSelection();
    // 7. A far card is revealed, painted and focused.
    await scroll(0);
    const farId = pane.items[900].id;
    const card = revealItemCard(pane.id, farId, { focus: true });
    out.reveal = { card: Boolean(card), visible: visible(farId), focused: document.activeElement === card };
    // 8. The folder picker anchors under the first selected card, as in the
    // flex grid, painted or not.
    const anchorAt = virtual => {
      virtualGridEnabled = virtual;
      $('#itemGrid')._gridPrefix = null;
      renderGrid({ preserveScroll: true });
      selectItem(pane.items[40].id);
      showFolderAssignmentPicker([pane.items[40].id]);
      const menu = $('#contextMenu').getBoundingClientRect();
      hideContextMenu();
      return [Math.round(menu.left), Math.round(menu.top)];
    };
    await scroll(0);
    out.pickerFlex = anchorAt(false);
    out.pickerVirtual = anchorAt(true);
    // 9. A web (HTML5) drag pins its source card: scrolled far away it stays,
    // so its dragend arrives; then it is let go.
    await scroll(0);
    const source = grid().children[1];
    const sourceId = source.dataset.id;
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
    await scroll(8000);
    out.dragPinned = { connected: source.isConnected, pinned: grid()._virtual.pinned.has(sourceId) };
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
    await scroll(8001);
    out.dragReleased = { pinned: grid()._virtual.pinned.size, connected: source.isConnected };
    return out;
  })()`);
  console.log('EAGLEMV_VIRTUAL_INTERACTION ' + JSON.stringify(result));
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
