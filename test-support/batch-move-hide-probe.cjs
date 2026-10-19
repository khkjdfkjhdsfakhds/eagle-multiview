'use strict';
// Perf batch 2, item 7, in a real renderer: moving a selection hides it from
// the source view as the one batch is sent (Eagle's classifySelected →
// hiddenByCurrentFilter), a refresh meanwhile keeps it hidden, failures come
// back where they were and stay selected, and 撤销 still restores the move.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-batch-move-hide-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'batch-move-hide-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (fn, label) => { for (let i = 0; i < 250; i++) { if (fn()) return; await wait(20); } throw Error('timeout: ' + label); };
    const probe = window.__batchMove;
    await until(() => state.connected, 'connect');
    renderPaneLayout('vertical2', { refresh: false });
    await until(() => document.querySelectorAll('#paneLayout > .content-pane').length === 2, 'two panes');
    const [source, target] = state.panes;
    source.currentView = { kind: 'folder', id: 'mv-folder' };
    target.currentView = { kind: 'folder', id: 'eagle-folder' };
    await refresh({ reset: true, paneId: source.id });
    await refresh({ reset: true, paneId: target.id });
    state.activePaneId = source.id;
    const idle = () => until(() => !state.operationTracker.active().length, 'idle');
    const cards = pane => [...document.querySelectorAll('.content-pane[data-pane-id="' + pane.id + '"] .item-card')].map(card => card.dataset.id);
    const notice = () => document.querySelector('#toast').textContent;
    const out = {};

    // 1. 移动到文件夹 with s-1, s-2 selected: gone at once, count down, next selected.
    source.selected = new Set(['s-1', 's-2']);
    probe.hold = true;
    probe.failIds = ['s-2'];
    const move = moveSelectionToFolder({ ids: ['s-1', 's-2'], folderId: 'eagle-folder', paneId: source.id });
    out.batchCalls = probe.batches.length;
    out.batchIds = probe.batches[0]?.ids;
    out.hiddenItems = source.items.map(item => item.id);
    out.hiddenTotal = source.total;
    out.hiddenSelection = [...source.selected];
    await wait(60);
    out.hiddenCards = cards(source);
    out.hiddenCount = document.querySelector('.content-pane[data-pane-id="' + source.id + '"] #resultCount, .content-pane[data-pane-id="' + source.id + '"] [data-pane-role="resultCount"]')?.textContent || null;
    // A refresh while the batch is in flight must not bring them back.
    await refresh({ reset: true, preserveScroll: true, paneId: source.id });
    out.afterRefreshItems = source.items.map(item => item.id);
    out.afterRefreshTotal = source.total;
    probe.release();
    await move;
    await idle();
    out.settledItems = source.items.map(item => item.id);
    out.settledSelection = [...source.selected];
    out.partialNotice = notice();
    out.singles = probe.singles;

    // 2. A drop whose batch fails outright puts every item back in place.
    probe.hold = false;
    probe.failIds = [];
    probe.reject = 'Eagle 已切换资源库，本次修改已取消，请在新资源库中重新操作';
    source.selected = new Set(['s-3', 's-4']);
    const drop = addItemsToFolder(['s-3', 's-4'], 'eagle-folder', 'Eagle 文件夹', state.library.path, { move: true, sourceFolderId: 'mv-folder', sourcePaneId: source.id });
    out.dropHidden = source.items.map(item => item.id);
    await drop;
    await idle();
    out.dropRestored = source.items.map(item => item.id);
    out.dropRestoredSelection = [...source.selected];
    out.dropFailNotice = notice();

    // 3. A successful drop stays hidden; 撤销 brings it back after a refresh.
    probe.reject = null;
    source.selected = new Set(['s-4']);
    await addItemsToFolder(['s-4'], 'eagle-folder', 'Eagle 文件夹', state.library.path, { move: true, sourceFolderId: 'mv-folder', sourcePaneId: source.id });
    await idle();
    out.dropDoneItems = source.items.map(item => item.id);
    out.dropDoneNotice = notice();
    const before = probe.mutates.length;
    routeUndoCommand();
    await until(() => probe.mutates.length > before, 'undo write');
    await idle();
    await until(() => source.items.some(item => item.id === 's-4'), 'undo refresh');
    out.undoWrites = probe.mutates.slice(before);
    out.undoItems = source.items.map(item => item.id);
    return out;
  })()`);
  console.log('EAGLEMV_BATCH_MOVE_HIDE ' + JSON.stringify(result));
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
