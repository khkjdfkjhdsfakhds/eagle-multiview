'use strict';

const { app, BrowserWindow, ipcMain, nativeImage, protocol } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const userData = require('./temp-userdata.cjs').tempUserData('eaglemv-touch-edge-');
app.setPath('userData', userData);
app.setPath('cache', path.join(userData, 'cache'));
app.on('will-quit', () => fs.rmSync(userData, { recursive: true, force: true }));

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'eaglemv',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
  }
]);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const httpGetBuffer = url => new Promise((resolve, reject) => {
  const req = http.get(url, res => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => {
      resolve({
        status: res.statusCode || 200,
        contentType: res.headers['content-type'] || 'application/octet-stream',
        cacheControl: res.headers['cache-control'] || 'no-store',
        body: Buffer.concat(chunks)
      });
    });
  });
  req.on('error', reject);
});

async function run() {
  await app.whenReady();

  const tinyPng = nativeImage.createFromBitmap(Buffer.from([0x3b, 0x6e, 0x8c, 0xff]), { width: 1, height: 1 }).toPNG();

  const mediaState = {
    thumbDelayMs: 15,
    originalDelayMs: 10,
    originalDelayById: new Map(),
    oneShotOriginalFailures: new Map(),
    stats: new Map()
  };

  const bumpStat = (key, ok) => {
    const entry = mediaState.stats.get(key) || { total: 0, ok: 0, fail: 0 };
    entry.total += 1;
    if (ok) entry.ok += 1;
    else entry.fail += 1;
    mediaState.stats.set(key, entry);
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const parts = reqUrl.pathname.split('/').filter(Boolean);
    const kind = parts[0] || '';
    const id = decodeURIComponent(parts[1] || '');
    const key = `/${kind}/${id}`;

    const delayMs = kind === 'thumb'
      ? mediaState.thumbDelayMs
      : (mediaState.originalDelayById.get(id) ?? mediaState.originalDelayMs);
    if (delayMs > 0) await wait(delayMs);

    if (kind === 'original') {
      const remainingFailures = mediaState.oneShotOriginalFailures.get(id) || 0;
      if (remainingFailures > 0) {
        mediaState.oneShotOriginalFailures.set(id, remainingFailures - 1);
        bumpStat(key, false);
        res.writeHead(500, {
          'Content-Type': 'text/plain',
          'Cache-Control': 'no-store',
          'Connection': 'close'
        });
        res.end('simulated original failure');
        return;
      }
    }

    bumpStat(key, true);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'no-store',
      'Connection': 'close'
    });
    res.end(tinyPng);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const mediaBase = `http://127.0.0.1:${port}`;
  process.env.EAGLEMV_EDGE_MEDIA_BASE = mediaBase;

  ipcMain.handle('edge:set-media-rule', (_event, rule = {}) => {
    if (typeof rule.thumbDelayMs === 'number') mediaState.thumbDelayMs = rule.thumbDelayMs;
    if (typeof rule.originalDelayMs === 'number') mediaState.originalDelayMs = rule.originalDelayMs;
    if (rule.originalDelayById) {
      for (const [id, ms] of Object.entries(rule.originalDelayById)) {
        if (ms == null) mediaState.originalDelayById.delete(id);
        else mediaState.originalDelayById.set(id, Number(ms));
      }
    }
    if (rule.oneShotOriginalFailures) {
      for (const [id, count] of Object.entries(rule.oneShotOriginalFailures)) {
        if (!count) mediaState.oneShotOriginalFailures.delete(id);
        else mediaState.oneShotOriginalFailures.set(id, Number(count));
      }
    }
    return true;
  });

  ipcMain.handle('edge:get-media-stats', (_event, key) => {
    if (key) return mediaState.stats.get(key) || { total: 0, ok: 0, fail: 0 };
    return Object.fromEntries(mediaState.stats.entries());
  });

  ipcMain.handle('edge:reset-media-stats', () => {
    mediaState.stats.clear();
    return true;
  });

  protocol.handle('eaglemv', async request => {
    const parsed = new URL(request.url);
    const kind = parsed.hostname;
    const id = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    const target = `${mediaBase}/${encodeURIComponent(kind)}/${encodeURIComponent(id)}${parsed.search}`;
    const result = await httpGetBuffer(target);
    return new Response(result.body, {
      status: result.status,
      headers: {
        'content-type': result.contentType,
        'cache-control': result.cacheControl
      }
    });
  });

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: {
      contextIsolation: false,
      sandbox: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'touch-sync-edge-cases-preload.cjs')
    }
  });

  try {
    await win.loadFile(path.join(__dirname, '../src/index.html'));

    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await dbg.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }]
    });

    const pageConsole = [];
    win.webContents.on('console-message', details => {
      if ((details?.level === 'error' || details?.level === 'warning')) {
        pageConsole.push({ level: details.level, message: details.message, line: details.lineNumber, sourceId: details.sourceId });
      }
    });

    const js = async code => {
      try {
        return await win.webContents.executeJavaScript(code);
      } catch (error) {
        const snippet = String(code).replace(/\s+/g, ' ').slice(0, 160);
        throw new Error(`executeJavaScript failed (${snippet}): ${error.message}\nconsole: ${JSON.stringify(pageConsole)}`);
      }
    };
    const until = async (exprOrFn, label, maxMs = 4000) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        const ok = typeof exprOrFn === 'function' ? await exprOrFn() : await js(exprOrFn);
        if (ok) return true;
        await wait(20);
      }
      throw new Error(`timeout: ${label}`);
    };
    const untilSoft = async (expr, maxMs = 800) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (await js(expr)) return true;
        await wait(20);
      }
      return false;
    };

    const touchStart = points => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points });
    const touchMove = points => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points });
    const touchEnd = () => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const touchCancel = () => dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });

    const sendKey = async (key, code, keyCode, text) => {
      const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
      await dbg.sendCommand('Input.dispatchKeyEvent', text ? { type: 'keyDown', ...base, text } : { type: 'keyDown', ...base });
      await wait(10);
      await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };

    const mouseClick = async (x, y) => {
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await wait(15);
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };

    const modalBox = paneIdx => js(`(() => {
      const r = document.querySelectorAll('.content-pane')[${paneIdx}].querySelector('#previewModal').getBoundingClientRect();
      return { left: r.left, width: r.width, top: r.top, height: r.height, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);

    const readSnapshot = () => js(`(() => {
      const paneNodes = [...document.querySelectorAll('.content-pane')];
      const panes = window.state.panes.map((p, idx) => {
        const paneEl = paneNodes[idx];
        const modal = paneEl?.querySelector('#previewModal');
        const img = modal?.querySelector('#modalMedia img.preview-image');
        const anyImg = modal?.querySelector('#modalMedia img');
        const peeks = modal ? [...modal.querySelectorAll('.preview-swipe-peek')] : [];
        return {
          id: p.id,
          selected: [...p.selected],
          preview: p.previewId,
          hasMore: Boolean(p.hasMore),
          zoom: { mode: p.previewZoom?.mode || 'fit', scale: p.previewZoom?.scale ?? 1 },
          swipe: {
            imgTransform: img?.style?.transform || '',
            peekCount: peeks.length,
            peekSrc: peeks[0]?.querySelector('img')?.getAttribute('src') || ''
          },
          imgSrc: anyImg?.getAttribute('src') || '',
          imgPendingOriginal: Boolean(anyImg?.dataset?.previewOriginal),
          imgComplete: Boolean(anyImg?.complete),
          imgNaturalWidth: anyImg?.naturalWidth || 0,
          hasImageGesture: Boolean(modal?.classList.contains('image-gesture')),
          modalHidden: Boolean(modal?.classList.contains('hidden')),
          hasTextEditor: Boolean(modal?.querySelector('#textEditor')),
          hasUnsupported: Boolean(modal?.querySelector('.unsupported-preview'))
        };
      });
      return {
        active: window.state.activePaneId,
        layout: document.querySelector('#paneLayout')?.dataset?.layout || '',
        syncPanesEnabled: Boolean(document.querySelector('#syncPanesCheckbox')?.checked),
        panes,
        p0: panes[0] || null,
        p1: panes[1] || null
      };
    })()`);

    const closeAllPreviews = async () => {
      await js(`for (const p of window.state.panes) {
        if (p.textSession) discardTextSession(p.textSession);
        if (p.previewId) withActivePane(p.id, () => closePreview({ commitSelection: false, skipDiscard: true, syncBroadcast: false }));
      }`);
      await wait(60);
    };

    const setSyncEnabled = async enabled => {
      await js(`(() => {
        const cb = document.querySelector('#syncPanesCheckbox');
        if (cb.checked !== ${Boolean(enabled)}) {
          cb.checked = ${Boolean(enabled)};
          cb.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`);
      await wait(20);
    };

    const navigatePane = async (paneIdx, folderId, expectedLength, firstId) => {
      await js(`withActivePane(window.state.panes[${paneIdx}].id, () => navigate({ kind: 'folder', id: ${JSON.stringify(folderId)} }))`);
      await until(
        `window.state.panes[${paneIdx}] && !window.state.panes[${paneIdx}].loading && window.state.panes[${paneIdx}].items.length === ${expectedLength} && window.state.panes[${paneIdx}].items[0]?.id === ${JSON.stringify(firstId)}`,
        `pane ${paneIdx} navigate ${folderId}`
      );
    };

    const openPair = async (p0Id, p1Id, activeIdx = 1, { waitForOriginals = true } = {}) => {
      await js(`(async () => {
        if (${p0Id !== null}) await withActivePane(window.state.panes[0].id, () => { selectItem(${JSON.stringify(p0Id)}); return openPreview(${JSON.stringify(p0Id)}); });
        if (${p1Id !== null}) await withActivePane(window.state.panes[1].id, () => { selectItem(${JSON.stringify(p1Id)}); return openPreview(${JSON.stringify(p1Id)}); });
        activatePane(window.state.panes[${activeIdx}].id);
      })()`);
      if (waitForOriginals) {
        const checks = [];
        if (p0Id !== null) checks.push(`(() => { const img = document.querySelectorAll('.content-pane')[0].querySelector('#modalMedia img.preview-image'); return img && img.complete && img.naturalWidth > 0 && !img.dataset.previewOriginal; })()`);
        if (p1Id !== null) checks.push(`(() => { const img = document.querySelectorAll('.content-pane')[1].querySelector('#modalMedia img.preview-image'); return img && img.complete && img.naturalWidth > 0 && !img.dataset.previewOriginal; })()`);
        if (checks.length) await until(checks.join(' && '), `originals loaded (${p0Id}, ${p1Id})`);
      }
      await wait(30);
    };

    const flickLeft = async (box, distance = 115) => {
      const startX = Math.round(box.left + box.width * 0.8);
      await touchStart([{ x: startX, y: box.y, id: 1 }]);
      await wait(12);
      await touchMove([{ x: startX - Math.round(distance * 0.48), y: box.y, id: 1 }]);
      await wait(12);
      await touchMove([{ x: startX - distance, y: box.y, id: 1 }]);
      await wait(8);
      await touchEnd();
    };

    const dragFarLeft = async (box, fraction = 0.45) => {
      const startX = Math.round(box.left + box.width * 0.82);
      const endX = Math.round(startX - Math.max(95, Math.round(box.width * fraction)));
      await touchStart([{ x: startX, y: box.y, id: 1 }]);
      for (let s = 1; s <= 4; s += 1) {
        await wait(15);
        await touchMove([{ x: Math.round(startX + (endX - startX) * s / 4), y: box.y, id: 1 }]);
      }
      await wait(140);
      await touchEnd();
    };

    await js(`(() => {
      window.__edgeErrors = [];
      window.addEventListener('error', event => window.__edgeErrors.push(String(event.message || event.error || 'error')));
      window.addEventListener('unhandledrejection', event => window.__edgeErrors.push(String(event.reason?.message || event.reason || 'rejection')));
    })()`);

    await until(`window.state && window.state.connected && document.querySelector('.content-pane .item-card')`, 'initial load');
    await setSyncEnabled(true);
    await js(`renderPaneLayout('vertical2')`);
    await until(`window.state.panes.length === 2 && window.state.panes.every(p => p.items.length === 10)`, 'two panes loaded');

    const mediaBaseFromPreload = await js(`window.__edgeControl.mediaBase`);

    // -------------------------------------------------------------------------
    // 1. H1: Rapid consecutive double-flick + unsynced parallel swipe
    // -------------------------------------------------------------------------
    await navigatePane(0, 'folder-a', 6, 'a-1');
    await navigatePane(1, 'folder-b', 4, 'b-1');
    await openPair('a-1', 'b-1', 1);
    let box1 = await modalBox(1);
    await flickLeft(box1);
    await wait(40);
    await flickLeft(box1);
    await untilSoft(`window.state.panes[0].previewId === 'a-3' && window.state.panes[1].previewId === 'b-3' && !document.querySelector('.preview-swipe-peek')`, 900);
    await wait(80);
    const h1DoubleFlick = await readSnapshot();
    await closeAllPreviews();

    // H1 part B: syncPanesEnabled = false -> swiping pane 0 must not block immediate swipe on pane 1.
    await setSyncEnabled(false);
    await openPair('a-1', 'b-1', 0);
    let box0 = await modalBox(0);
    box1 = await modalBox(1);
    await flickLeft(box0);
    await wait(35);
    const p1DragStart = Math.round(box1.left + box1.width * 0.82);
    await touchStart([{ x: p1DragStart, y: box1.y, id: 1 }]);
    await wait(15);
    await touchMove([{ x: p1DragStart - 120, y: box1.y, id: 1 }]);
    await wait(15);
    const h1UnsyncedP1MidDrag = await readSnapshot();
    await touchMove([{ x: p1DragStart - 240, y: box1.y, id: 1 }]);
    await wait(15);
    await touchEnd();
    await untilSoft(`window.state.panes[0].previewId === 'a-2' && window.state.panes[1].previewId === 'b-2' && !document.querySelector('.preview-swipe-peek')`, 800);
    await wait(80);
    const h1UnsyncedAfter = await readSnapshot();
    await setSyncEnabled(true);
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 2. H2: Pane 0 has local next, Pane 1 at last loaded item with hasMore: true
    // -------------------------------------------------------------------------
    await js(`(() => {
      window.__edgeControl.resetQueryCalls();
      window.__edgeControl.folderBHasMore = false;
      window.__edgeControl.folderBPage2Mode = 'fail';
      window.__edgeControl.folderBPage2DelayMs = 60;
      window.state.panes[1].hasMore = true;
      window.state.panes[1].nextOffset = 4;
      window.state.panes[1].total = 6;
    })()`);
    await openPair('a-1', 'b-4', 0);
    box0 = await modalBox(0);
    await dragFarLeft(box0);
    await wait(520);
    const h2FailSiblingSwipe = await readSnapshot();
    const h2FailSiblingPage2Calls = await js(`window.__edgeControl.queryCalls.filter(c => c.folderId === 'folder-b' && c.offset >= 4).length`);

    // Also verify swiping Pane 1 (active) when page 2 fails keeps both in sync.
    await js(`(() => {
      window.__edgeControl.resetQueryCalls();
      window.state.panes[1].hasMore = true;
      window.state.panes[1].nextOffset = 4;
      window.state.panes[1].total = 6;
    })()`);
    await openPair('a-1', 'b-4', 1);
    box1 = await modalBox(1);
    await dragFarLeft(box1);
    await wait(520);
    const h2FailActiveSwipe = await readSnapshot();
    const h2FailActivePage2Calls = await js(`window.__edgeControl.queryCalls.filter(c => c.folderId === 'folder-b' && c.offset >= 4).length`);

    // Now configure page 2 to succeed after ~60ms.
    await js(`(() => {
      window.__edgeControl.resetQueryCalls();
      window.__edgeControl.folderBPage2Mode = 'success';
      window.__edgeControl.folderBPage2DelayMs = 60;
      window.state.panes[1].hasMore = true;
      window.state.panes[1].nextOffset = 4;
      window.state.panes[1].total = 6;
    })()`);
    await openPair('a-1', 'b-4', 0);
    box0 = await modalBox(0);
    await dragFarLeft(box0);
    await untilSoft(`window.state.panes[0].previewId === 'a-2' && window.state.panes[1].previewId === 'b-5' && !document.querySelector('.preview-swipe-peek')`, 1200);
    await wait(120);
    const h2Success = await readSnapshot();
    const h2SuccessPage2Calls = await js(`window.__edgeControl.queryCalls.filter(c => c.folderId === 'folder-b' && c.offset >= 4).length`);
    await closeAllPreviews();

    // Reset folder-b back to 4 items without page 2 for M2.
    await js(`window.__edgeControl.folderBHasMore = false`);
    await navigatePane(1, 'folder-b', 4, 'b-1');

    // -------------------------------------------------------------------------
    // 3. H3: Navigate from image into TXT -> no image-gesture, drags in #textEditor stay inert
    // -------------------------------------------------------------------------
    await navigatePane(1, 'folder-txt', 3, 'img-1');
    await openPair('a-1', 'img-1', 1);
    box1 = await modalBox(1);
    await dragFarLeft(box1);
    await untilSoft(`window.state.panes[1].previewId === 'note-2' && Boolean(document.querySelectorAll('.content-pane')[1].querySelector('#textEditor'))`, 900);
    await wait(80);
    const h3EnteredTxt = await readSnapshot();

    const editorBox = await js(`(() => {
      const ed = document.querySelectorAll('.content-pane')[1].querySelector('#textEditor');
      if (!ed) return null;
      const r = ed.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    let h3AfterHorizDrag = null;
    let h3AfterVertDrag = null;
    if (editorBox) {
      await touchStart([{ x: Math.round(editorBox.left + editorBox.width * 0.75), y: Math.round(editorBox.top + 40), id: 1 }]);
      await wait(15);
      await touchMove([{ x: Math.round(editorBox.left + editorBox.width * 0.15), y: Math.round(editorBox.top + 40), id: 1 }]);
      await wait(20);
      await touchEnd();
      await wait(350);
      h3AfterHorizDrag = await readSnapshot();

      await touchStart([{ x: Math.round(editorBox.left + editorBox.width * 0.5), y: Math.round(editorBox.top + 25), id: 1 }]);
      await wait(15);
      await touchMove([{ x: Math.round(editorBox.left + editorBox.width * 0.5), y: Math.round(editorBox.top + Math.min(200, editorBox.height - 15)), id: 1 }]);
      await wait(20);
      await touchEnd();
      await wait(350);
      h3AfterVertDrag = await readSnapshot();
    }
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 4. M1: Enter, #previewBox click, and Space sync sibling selections + empty-sibling fallback
    // -------------------------------------------------------------------------
    await navigatePane(0, 'folder-a', 6, 'a-1');
    await navigatePane(1, 'folder-b', 4, 'b-1');
    await js(`(() => {
      activatePane(window.state.panes[0].id);
      selectItem('a-2');
      activatePane(window.state.panes[1].id);
      selectItem('b-3');
      document.activeElement?.blur?.();
    })()`);
    await wait(50);

    await sendKey('Enter', 'Enter', 13);
    await wait(120);
    const m1EnterDiff = await readSnapshot();
    await closeAllPreviews();

    const boxClickPoint = await js(`(() => {
      const el = document.querySelector('#previewBox');
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) throw new Error('#previewBox hidden before diff click');
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), width: r.width, height: r.height };
    })()`);
    await mouseClick(boxClickPoint.x, boxClickPoint.y);
    await wait(120);
    const m1BoxDiff = await readSnapshot();
    await closeAllPreviews();

    await js(`document.activeElement?.blur?.()`);
    await sendKey(' ', 'Space', 32, ' ');
    await wait(120);
    const m1SpaceDiff = await readSnapshot();
    await closeAllPreviews();

    // M1 part B: Empty sibling selection fallback (both panes in folder-a).
    await navigatePane(1, 'folder-a', 6, 'a-1');
    const prepFallback = async () => {
      await js(`(() => {
        activatePane(window.state.panes[0].id);
        clearSelection();
        activatePane(window.state.panes[1].id);
        selectItem('a-4');
        document.activeElement?.blur?.();
      })()`);
      await wait(40);
    };

    await prepFallback();
    await sendKey('Enter', 'Enter', 13);
    await wait(120);
    const m1EnterFallback = await readSnapshot();
    await closeAllPreviews();

    await prepFallback();
    const boxFallbackPt = await js(`(() => {
      const r = document.querySelector('#previewBox').getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) throw new Error('#previewBox hidden before fallback click');
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await mouseClick(boxFallbackPt.x, boxFallbackPt.y);
    await wait(120);
    const m1BoxFallback = await readSnapshot();
    await closeAllPreviews();

    await prepFallback();
    await sendKey(' ', 'Space', 32, ' ');
    await wait(120);
    const m1SpaceFallback = await readSnapshot();
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 5. M2: Active pane at last item (!hasMore) -> tap right 1/3 or ArrowRight does NOT advance sibling
    // -------------------------------------------------------------------------
    await navigatePane(1, 'folder-b', 4, 'b-1');
    await openPair('a-1', 'b-4', 1);
    box1 = await modalBox(1);
    const rightThirdX = Math.round(box1.left + box1.width * 0.85);
    await touchStart([{ x: rightThirdX, y: box1.y, id: 1 }]);
    await wait(20);
    await touchEnd();
    await wait(180);
    const m2AfterTap = await readSnapshot();

    await sendKey('ArrowRight', 'ArrowRight', 39);
    await wait(180);
    const m2AfterArrowRight = await readSnapshot();
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 6. M3: Sibling has dirty unsaved TXT -> closePreview() on active returns false & keeps both open
    // -------------------------------------------------------------------------
    await navigatePane(0, 'folder-txt', 3, 'img-1');
    await js(`(async () => {
      await withActivePane(window.state.panes[0].id, () => openPreview('note-2'));
      await withActivePane(window.state.panes[1].id, () => openPreview('b-1'));
      activatePane(window.state.panes[1].id);
    })()`);
    await until(
      `Boolean(window.state.panes[0].textSession && document.querySelectorAll('.content-pane')[0].querySelector('#textEditor')) && window.state.panes[1].previewId === 'b-1'`,
      'M3 TXT and image open'
    );
    const m3Result = await js(`(() => {
      const editor = document.querySelectorAll('.content-pane')[0].querySelector('#textEditor');
      editor.value = 'unsaved dirty draft';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      clearTimeout(window.state.panes[0].textSession.autoSaveTimer);
      let confirmCount = 0;
      const origConfirm = window.confirm;
      window.confirm = () => { confirmCount += 1; return false; };
      activatePane(window.state.panes[1].id);
      const closeReturned = closePreview();
      window.confirm = origConfirm;
      return { closeReturned, confirmCount };
    })()`);
    await wait(80);
    const m3Snapshot = await readSnapshot();
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 7. M4: Switch layout (vertical2 -> grid4) 30ms into swipe turn cleanly cancels without throwing or stranding
    // -------------------------------------------------------------------------
    await navigatePane(0, 'folder-a', 6, 'a-1');
    await openPair('a-2', 'b-2', 1);
    await js(`window.__edgeErrors = []`);
    box1 = await modalBox(1);
    await dragFarLeft(box1);
    await wait(30);
    await js(`document.querySelector('#paneLayoutPopover [data-layout="grid4"]').click()`);
    await until(`window.state.panes.length === 4 && document.querySelectorAll('.content-pane').length === 4`, 'grid4 layout built');
    await wait(550);
    const m4AfterSwitch = await readSnapshot();
    const m4Errors = await js(`[...window.__edgeErrors]`);

    // Verify gestures are not stranded on the rebuilt grid4 layout.
    await until(
      `(() => {
        const i0 = document.querySelectorAll('.content-pane')[0]?.querySelector('#modalMedia img.preview-image');
        const i1 = document.querySelectorAll('.content-pane')[1]?.querySelector('#modalMedia img.preview-image');
        return i0 && i0.complete && !i0.dataset.previewOriginal && i1 && i1.complete && !i1.dataset.previewOriginal;
      })()`,
      'grid4 originals ready'
    );
    box1 = await modalBox(1);
    await dragFarLeft(box1, 0.55);
    await untilSoft(`window.state.panes[0].previewId === 'a-3' && window.state.panes[1].previewId === 'b-3' && !document.querySelector('.preview-swipe-peek')`, 900);
    await wait(80);
    const m4PostSwitchSwipe = await readSnapshot();

    await js(`renderPaneLayout('vertical2', { refresh: false })`);
    await until(`window.state.panes.length === 2`, 'back to vertical2');
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 8. M5: Delayed original (~240ms) finishes mid-drag -> img.style.transform keeps translateX(...)
    // -------------------------------------------------------------------------
    mediaState.originalDelayById.set('m5-1', 240);
    await navigatePane(1, 'folder-m5', 2, 'm5-1');
    await openPair('a-1', 'm5-1', 1, { waitForOriginals: false });
    await until(
      `(() => {
        const i0 = document.querySelectorAll('.content-pane')[0]?.querySelector('#modalMedia img.preview-image');
        const i1 = document.querySelectorAll('.content-pane')[1]?.querySelector('#modalMedia img.preview-image');
        return i0 && i0.complete && i1 && i1.complete && Boolean(i1.dataset.previewOriginal);
      })()`,
      'M5 thumbnail standing in before original finishes'
    );
    box1 = await modalBox(1);
    const m5StartX = Math.round(box1.left + box1.width * 0.78);
    await touchStart([{ x: m5StartX, y: box1.y, id: 1 }]);
    await wait(12);
    await touchMove([{ x: m5StartX - 75, y: box1.y, id: 1 }]);
    await wait(15);
    const m5BeforeSwap = await readSnapshot();
    await untilSoft(
      `(() => {
        const img = document.querySelectorAll('.content-pane')[1]?.querySelector('#modalMedia img.preview-image');
        return Boolean(img && !img.dataset.previewOriginal && img.getAttribute('src')?.includes('original/m5-1') && img.complete);
      })()`,
      1200
    );
    await wait(45);
    const m5AfterSwapMidDrag = await readSnapshot();
    await touchEnd();
    await wait(350);
    mediaState.originalDelayById.delete('m5-1');
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 9. M6: Short drag + release on pane 0 (spring-back), 30ms later drag pane 1 -> both transforms intact after spring-back window
    // -------------------------------------------------------------------------
    await navigatePane(1, 'folder-b', 4, 'b-1');
    await openPair('a-2', 'b-2', 0);
    box0 = await modalBox(0);
    box1 = await modalBox(1);
    const m6P0Start = Math.round(box0.left + box0.width * 0.78);
    await touchStart([{ x: m6P0Start, y: box0.y, id: 1 }]);
    await wait(15);
    await touchMove([{ x: m6P0Start - 45, y: box0.y, id: 1 }]);
    await wait(160);
    await touchEnd();
    await wait(30);

    const m6P1Start = Math.round(box1.left + box1.width * 0.78);
    await touchStart([{ x: m6P1Start, y: box1.y, id: 1 }]);
    await wait(15);
    await touchMove([{ x: m6P1Start - 85, y: box1.y, id: 1 }]);
    await wait(360);
    const m6DuringP1Drag = await readSnapshot();
    await touchEnd();
    await wait(350);
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 10. L1: Pane 1 zoomed in (mode: 'zoom', scale: 2) -> swiping pane 0 leaves pane 1 pinned
    // -------------------------------------------------------------------------
    await openPair('a-1', 'b-2', 0);
    await js(`withActivePane(window.state.panes[1].id, () => setPreviewZoom('zoom', 2))`);
    await wait(30);
    box0 = await modalBox(0);
    await dragFarLeft(box0);
    await untilSoft(`window.state.panes[0].previewId === 'a-2' && !document.querySelector('.preview-swipe-peek')`, 900);
    await wait(120);
    const l1AfterSwipe = await readSnapshot();
    await js(`withActivePane(window.state.panes[1].id, () => setPreviewZoom('fit'))`);
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 11. pointercancel: real CDP touchCancel mid-drag springs back without turning
    // -------------------------------------------------------------------------
    await openPair('a-2', 'b-2', 1);
    box1 = await modalBox(1);
    const pcStartX = Math.round(box1.left + box1.width * 0.82);
    await touchStart([{ x: pcStartX, y: box1.y, id: 1 }]);
    await wait(15);
    await touchMove([{ x: pcStartX - 240, y: box1.y, id: 1 }]);
    await wait(25);
    const cancelMidDrag = await readSnapshot();
    await touchCancel();
    await wait(420);
    const afterCancel = await readSnapshot();

    // Confirm normal swipe still works after touchCancel.
    await dragFarLeft(box1);
    await untilSoft(`window.state.panes[0].previewId === 'a-3' && window.state.panes[1].previewId === 'b-3' && !document.querySelector('.preview-swipe-peek')`, 900);
    await wait(80);
    const afterPostCancelSwipe = await readSnapshot();
    await closeAllPreviews();

    // -------------------------------------------------------------------------
    // 12. L2: Prefetch on /original returning 500 first, 200 second -> evicted & retries cleanly
    // -------------------------------------------------------------------------
    mediaState.stats.clear();
    mediaState.oneShotOriginalFailures.set('l2-2', 1);
    await navigatePane(0, 'folder-l2', 3, 'l2-1');
    await js(`(async () => {
      activatePane(window.state.panes[0].id);
      await withActivePane(window.state.panes[0].id, () => openPreview('l2-1'));
    })()`);
    await until(() => (mediaState.stats.get('/original/l2-2')?.fail || 0) >= 1, 'L2 first prefetch failed');
    await wait(80);
    const l2StatsAfterFirst = { ...(mediaState.stats.get('/original/l2-2') || { total: 0, ok: 0, fail: 0 }) };

    await closeAllPreviews();
    await wait(40);

    await js(`(async () => {
      activatePane(window.state.panes[0].id);
      await withActivePane(window.state.panes[0].id, () => openPreview('l2-1'));
    })()`);
    const retryDeadline = Date.now() + 700;
    while (Date.now() < retryDeadline) {
      if ((mediaState.stats.get('/original/l2-2')?.ok || 0) >= 1) break;
      await wait(20);
    }
    await wait(60);
    const l2StatsAfterReopen = { ...(mediaState.stats.get('/original/l2-2') || { total: 0, ok: 0, fail: 0 }) };

    await js(`withActivePane(window.state.panes[0].id, () => movePreview(1))`);
    await untilSoft(
      `(() => {
        const img = document.querySelectorAll('.content-pane')[0]?.querySelector('#modalMedia img.preview-image');
        return window.state.panes[0].previewId === 'l2-2' && img && img.getAttribute('src')?.includes('original/l2-2') && img.complete && img.naturalWidth > 0;
      })()`,
      900
    );
    await wait(50);
    const l2AfterStep = await readSnapshot();
    const totalErrors = await js(`[...window.__edgeErrors]`);

    process.stdout.write(`EAGLEMV_TOUCH_EDGE_CASES ${JSON.stringify({
      mediaBaseFromPreload,
      totalErrors,
      h1DoubleFlick,
      h1UnsyncedP1MidDrag,
      h1UnsyncedAfter,
      h2FailSiblingSwipe,
      h2FailSiblingPage2Calls,
      h2FailActiveSwipe,
      h2FailActivePage2Calls,
      h2Success,
      h2SuccessPage2Calls,
      h3EnteredTxt,
      h3EditorBox: editorBox,
      h3AfterHorizDrag,
      h3AfterVertDrag,
      m1EnterDiff,
      m1BoxDiff,
      m1SpaceDiff,
      m1EnterFallback,
      m1BoxFallback,
      m1SpaceFallback,
      m2AfterTap,
      m2AfterArrowRight,
      m3Result,
      m3Snapshot,
      m4AfterSwitch,
      m4Errors,
      m4PostSwitchSwipe,
      m5BeforeSwap,
      m5AfterSwapMidDrag,
      m6DuringP1Drag,
      l1AfterSwipe,
      cancelMidDrag,
      afterCancel,
      afterPostCancelSwipe,
      l2StatsAfterFirst,
      l2StatsAfterReopen,
      l2AfterStep
    })}\n`);
  } finally {
    win.destroy();
    server.closeAllConnections?.();
    server.close();
    app.quit();
  }
}

run().catch(error => {
  console.error(error);
  app.exit(1);
});
