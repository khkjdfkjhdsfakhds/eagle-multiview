'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const userData = require('./temp-userdata.cjs').tempUserData('eaglemv-touch-sync-');
app.setPath('userData', userData);
app.setPath('cache', path.join(userData, 'cache'));
app.on('will-quit', () => fs.rmSync(userData, { recursive: true, force: true }));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function run() {
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: {
      contextIsolation: false,
      sandbox: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'touch-sync-panes-preload.cjs')
    }
  });
  await win.loadFile(path.join(__dirname, '../src/index.html'));

  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await dbg.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }]
  });

  const js = code => win.webContents.executeJavaScript(code);
  const until = async (expr, label) => {
    for (let i = 0; i < 200; i++) {
      if (await js(expr)) return;
      await wait(20);
    }
    throw new Error(`timeout: ${label}`);
  };

  const touchStart = points => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points });
  const touchMove = points => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points });
  const touchEnd = () => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const touchTap = async pt => {
    await touchStart([{ x: pt.x, y: pt.y, id: 1 }]);
    await wait(25);
    await touchEnd();
    await wait(60);
  };

  const cardPoint = (paneIdx, itemId) => js(`(() => {
    const paneEl = document.querySelectorAll('.content-pane')[${paneIdx}];
    const paneId = paneEl.dataset.paneId;
    const card = window.revealItemCard(paneId, ${JSON.stringify(itemId)}) || paneEl.querySelector('.item-card[data-id="' + ${JSON.stringify(itemId)} + '"]');
    const r = card.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);

  const readSnapshot = () => js(`(() => {
    const p0 = window.state.panes[0];
    const p1 = window.state.panes[1];
    const peekInfo = paneIdx => {
      const paneEl = document.querySelectorAll('.content-pane')[paneIdx];
      const modal = paneEl.querySelector('#previewModal');
      const img = modal.querySelector('#modalMedia img.preview-image');
      const peeks = [...modal.querySelectorAll('.preview-swipe-peek')];
      return {
        imgTransform: img?.style?.transform || '',
        peekCount: peeks.length,
        peekSrc: peeks[0]?.querySelector('img')?.getAttribute('src') || ''
      };
    };
    const inspectorVisible = !document.querySelector('#inspectorContent')?.classList.contains('hidden');
    return {
      active: window.state.activePaneId,
      inspectorName: inspectorVisible ? (document.querySelector('#itemName')?.value || '') : '',
      p0: { id: p0.id, selected: [...p0.selected], preview: p0.previewId, swipe: peekInfo(0) },
      p1: { id: p1.id, selected: [...p1.selected], preview: p1.previewId, swipe: peekInfo(1) }
    };
  })()`);

  const closeAllPreviews = async () => {
    await js(`for (const p of window.state.panes) { if (p.previewId) withActivePane(p.id, () => closePreview({ commitSelection: false })); }`);
    await wait(60);
  };

  await until(`window.state && window.state.connected && document.querySelector('.content-pane .item-card')`, 'initial load');
  await js(`(() => {
    document.querySelector('#syncPanesCheckbox').checked = true;
    document.querySelector('#syncPanesCheckbox').dispatchEvent(new Event('change', { bubbles: true }));
    renderPaneLayout('vertical2');
  })()`);
  await until(`window.state.panes.length === 2 && window.state.panes.every(p => p.items.length === 12) && document.querySelectorAll('.content-pane .item-card').length >= 12`, 'two panes loaded');

  // 1. Same folder: touch-select a-1 in pane 0 and a-4 in pane 1, then tap a-4 again to open.
  await touchTap(await cardPoint(0, 'a-1'));
  await touchTap(await cardPoint(1, 'a-4'));
  await touchTap(await cardPoint(1, 'a-4'));
  await until(`window.state.panes[1].previewId === 'a-4'`, 'same-folder preview opened');
  await wait(80);
  const sameFolderTouchOpen = await readSnapshot();
  await closeAllPreviews();

  // 2. Different folders: pane 0 -> folder-a, pane 1 -> folder-b.
  await js(`(() => {
    withActivePane(window.state.panes[0].id, () => navigate({ kind: 'folder', id: 'folder-a' }));
    withActivePane(window.state.panes[1].id, () => navigate({ kind: 'folder', id: 'folder-b' }));
  })()`);
  await until(`window.state.panes[0].items.length === 6 && window.state.panes[0].items[0].id === 'a-1' && window.state.panes[1].items.length === 6 && window.state.panes[1].items[0].id === 'b-1'`, 'different folders');

  await touchTap(await cardPoint(0, 'a-2'));
  await touchTap(await cardPoint(1, 'b-5'));
  await touchTap(await cardPoint(1, 'b-5'));
  await until(`window.state.panes[1].previewId === 'b-5'`, 'diff-folder preview opened');
  await wait(80);
  const diffFolderTouchOpen = await readSnapshot();

  // Close via close button, ensure both preserve their independent selections, then reopen via touch.
  await js(`document.querySelectorAll('.content-pane')[1].querySelector('#closePreview').click()`);
  await wait(120);
  const diffFolderAfterClose = await readSnapshot();
  await touchTap(await cardPoint(1, 'b-5'));
  await until(`window.state.panes[1].previewId === 'b-5'`, 'diff-folder preview reopened');
  await wait(80);
  const diffFolderReopen = await readSnapshot();
  await closeAllPreviews();

  // 3. Empty sibling selection fallback (same folder).
  await js(`(() => {
    withActivePane(window.state.panes[0].id, () => navigate({ kind: 'folder', id: 'folder-a' }));
    withActivePane(window.state.panes[1].id, () => navigate({ kind: 'folder', id: 'folder-a' }));
  })()`);
  await until(`window.state.panes[0].items.length === 6 && window.state.panes[1].items.length === 6 && window.state.panes[1].items[0].id === 'a-1'`, 'both folder-a');
  await js(`withActivePane(window.state.panes[0].id, () => clearSelection())`);
  await touchTap(await cardPoint(1, 'a-3'));
  await touchTap(await cardPoint(1, 'a-3'));
  await until(`window.state.panes[1].previewId === 'a-3'`, 'fallback preview opened');
  await wait(80);
  const emptySiblingFallback = await readSnapshot();
  await closeAllPreviews();

  // 4. Synced touch swipe lockstep (folder-a in pane 0, folder-b in pane 1).
  await js(`withActivePane(window.state.panes[1].id, () => navigate({ kind: 'folder', id: 'folder-b' }))`);
  await until(`window.state.panes[1].items[0].id === 'b-1'`, 'pane 1 back to folder-b');
  await js(`(async () => {
    await withActivePane(window.state.panes[0].id, () => { selectItem('a-2'); return openPreview('a-2'); });
    await withActivePane(window.state.panes[1].id, () => { selectItem('b-4'); return openPreview('b-4'); });
    activatePane(window.state.panes[1].id);
  })()`);
  await until(`document.querySelectorAll('.content-pane')[0].classList.contains('active') === false && document.querySelectorAll('.content-pane')[0].querySelector('#modalMedia img.preview-image')?.complete && document.querySelectorAll('.content-pane')[1].querySelector('#modalMedia img.preview-image')?.complete`, 'both previews image-gesture ready');
  await wait(60);

  const modal1Box = await js(`(() => {
    const r = document.querySelectorAll('.content-pane')[1].querySelector('#previewModal').getBoundingClientRect();
    return { left: r.left, width: r.width, top: r.top, height: r.height, y: Math.round(r.top + r.height / 2) };
  })()`);

  // 4a. Mid-drag + short slow drag spring-back.
  const startX = Math.round(modal1Box.left + modal1Box.width * 0.75);
  await touchStart([{ x: startX, y: modal1Box.y, id: 1 }]);
  await wait(20);
  await touchMove([{ x: startX - 60, y: modal1Box.y, id: 1 }]);
  await wait(30);
  const swipeMidDrag = await readSnapshot();
  await wait(160);
  await touchEnd();
  await wait(360);
  const swipeSpringBack = await readSnapshot();

  // 4b. Full turn (>25% drag): watch both panes animate and measure touchEnd -> switch lag.
  await js(`(() => {
    window.__turnWatch = { tEnd: null, midSlidePeekBoth: false, p0At: null, p1At: null, events: [] };
    window.addEventListener('touchend', () => { window.__turnWatch.tEnd = performance.now(); }, { capture: true, once: true });
    window.__turnWatchRun = true;
    const loop = () => {
      const tw = window.__turnWatch;
      const m0 = document.querySelectorAll('.content-pane')[0].querySelector('#previewModal');
      const m1 = document.querySelectorAll('.content-pane')[1].querySelector('#previewModal');
      if (tw.tEnd !== null && m0.querySelector('.preview-swipe-peek') && m1.querySelector('.preview-swipe-peek')) {
        tw.midSlidePeekBoth = true;
      }
      if (tw.tEnd !== null) {
        const dt = Math.round(performance.now() - tw.tEnd);
        if (tw.p0At === null && window.state.panes[0].previewId === 'a-3') tw.p0At = dt;
        if (tw.p1At === null && window.state.panes[1].previewId === 'b-5') tw.p1At = dt;
      }
      if (window.__turnWatchRun) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  })()`);
  const farEndX = Math.round(startX - modal1Box.width * 0.35);
  await touchStart([{ x: startX, y: modal1Box.y, id: 1 }]);
  for (let s = 1; s <= 4; s++) {
    await wait(20);
    await touchMove([{ x: Math.round(startX + (farEndX - startX) * s / 4), y: modal1Box.y, id: 1 }]);
  }
  await wait(160);
  await touchEnd();
  await wait(450);
  const swipeTurnTrace = await js(`window.__turnWatchRun = false; window.__turnWatch`);
  const swipeAfterTurn = await readSnapshot();

  // 4c. Touch swipe RIGHT (previous item) on the NON-ACTIVE pane 0 while pane 1 is active.
  const modal0Box = await js(`(() => {
    const r = document.querySelectorAll('.content-pane')[0].querySelector('#previewModal').getBoundingClientRect();
    return { left: r.left, width: r.width, top: r.top, height: r.height, y: Math.round(r.top + r.height / 2) };
  })()`);
  const p0StartX = Math.round(modal0Box.left + modal0Box.width * 0.25);
  const p0EndX = Math.round(p0StartX + modal0Box.width * 0.35);
  await touchStart([{ x: p0StartX, y: modal0Box.y, id: 1 }]);
  for (let s = 1; s <= 4; s++) {
    await wait(20);
    await touchMove([{ x: Math.round(p0StartX + (p0EndX - p0StartX) * s / 4), y: modal0Box.y, id: 1 }]);
  }
  await wait(160);
  await touchEnd();
  await wait(450);
  const nonActiveSwipeBack = await readSnapshot();

  // 5. Jittery tap-zone tap (4px horizontal jitter) -> immediate step, zero .preview-swipe-peek.
  const tapX = Math.round(modal1Box.left + modal1Box.width * 0.85);
  await js(`(() => {
    window.__jitterWatch = { peekSeen: false, p0At: null, p1At: null, tUp: null };
    window.addEventListener('touchend', () => { window.__jitterWatch.tUp = performance.now(); }, { capture: true, once: true });
    window.__jitterRun = true;
    const loop = () => {
      const jw = window.__jitterWatch;
      if (document.querySelector('.preview-swipe-peek')) jw.peekSeen = true;
      if (jw.tUp !== null) {
        const dt = Math.round(performance.now() - jw.tUp);
        if (jw.p0At === null && window.state.panes[0].previewId === 'a-3') jw.p0At = dt;
        if (jw.p1At === null && window.state.panes[1].previewId === 'b-5') jw.p1At = dt;
      }
      if (window.__jitterRun) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  })()`);
  await touchStart([{ x: tapX, y: modal1Box.y, id: 1 }]);
  await wait(16);
  await touchMove([{ x: tapX - 4, y: modal1Box.y, id: 1 }]);
  await wait(16);
  await touchEnd();
  await wait(220);
  const jitterTapTrace = await js(`window.__jitterRun = false; window.__jitterWatch`);
  const afterJitterTap = await readSnapshot();

  // 6. One pane at end of list (pane 0 on a-6 last item, pane 1 on b-4).
  await js(`(async () => {
    await withActivePane(window.state.panes[0].id, () => openPreview('a-6'));
    await withActivePane(window.state.panes[1].id, () => openPreview('b-4'));
    activatePane(window.state.panes[1].id);
  })()`);
  await until(`document.querySelectorAll('.content-pane')[0].querySelector('#modalMedia img.preview-image')?.complete && document.querySelectorAll('.content-pane')[1].querySelector('#modalMedia img.preview-image')?.complete`, 'end-of-list ready');
  await wait(60);
  await touchStart([{ x: startX, y: modal1Box.y, id: 1 }]);
  for (let s = 1; s <= 4; s++) {
    await wait(20);
    await touchMove([{ x: Math.round(startX + (farEndX - startX) * s / 4), y: modal1Box.y, id: 1 }]);
  }
  const endMidDrag = await readSnapshot();
  await wait(150);
  await touchEnd();
  await wait(450);
  const afterEndTurn = await readSnapshot();

  // 7. Pinch cancel cleans up swipe state on both panes.
  await touchStart([{ x: startX, y: modal1Box.y, id: 1 }]);
  await wait(20);
  await touchMove([{ x: startX - 40, y: modal1Box.y, id: 1 }]);
  await wait(20);
  await touchStart([
    { x: startX - 40, y: modal1Box.y, id: 1 },
    { x: startX - 120, y: modal1Box.y, id: 2 }
  ]);
  await wait(40);
  const afterPinchCancel = await readSnapshot();
  await touchEnd();
  await wait(60);

  // 8. Swipe-down close closes both panes and cleans up swipe state.
  await js(`(async () => {
    await withActivePane(window.state.panes[0].id, () => setPreviewZoom('fit'));
    await withActivePane(window.state.panes[1].id, () => setPreviewZoom('fit'));
  })()`);
  await touchStart([{ x: startX, y: Math.round(modal1Box.top + 100), id: 1 }]);
  await wait(20);
  await touchMove([{ x: startX - 30, y: Math.round(modal1Box.top + 240), id: 1 }]);
  await wait(20);
  await touchEnd();
  await wait(120);
  const afterSwipeDownClose = await readSnapshot();

  process.stdout.write(`EAGLEMV_TOUCH_SYNC ${JSON.stringify({
    sameFolderTouchOpen,
    diffFolderTouchOpen,
    diffFolderAfterClose,
    diffFolderReopen,
    emptySiblingFallback,
    swipeMidDrag,
    swipeSpringBack,
    swipeTurnTrace,
    swipeAfterTurn,
    nonActiveSwipeBack,
    jitterTapTrace,
    afterJitterTap,
    endMidDrag,
    afterEndTurn,
    afterPinchCancel,
    afterSwipeDownClose
  })}\n`);

  win.destroy();
  app.quit();
}

run().catch(error => {
  console.error(error);
  app.exit(1);
});
