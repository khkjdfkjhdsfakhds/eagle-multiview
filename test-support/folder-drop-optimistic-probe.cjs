'use strict';
// Perf item 14: a folder drop is shown in the tree at once and stays through
// snapshots that arrive before Eagle confirms it; drops queue behind each
// other, a failure puts the tree back and cancels the drops still waiting,
// several selected folders move in one batch call, and this window's own
// folder-move snapshot is applied without the sync debounce and reloads only
// the panes whose items depend on the tree.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-folder-drop-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: {
    contextIsolation: false, nodeIntegration: false, sandbox: false, preload: path.join(__dirname, 'feature-ui-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (fn, label) => { for (let i = 0; i < 200; i++) { if (fn()) return; await wait(15); } throw Error('timeout: ' + label); };
    const assert = (value, message) => { if (!value) throw Error(message); };
    await until(() => state.connected && document.querySelector('[data-toggle-folder="eagle-folder"]'), 'connect');
    const calls = [];
    let mode = 'success', release = null;
    const answer = async (kind, payload) => {
      calls.push({ kind, payload: JSON.parse(JSON.stringify(payload)) });
      if (mode === 'pending') await new Promise(resolve => { release = resolve; });
      if (mode === 'failure') throw new Error('移动请求已发送，结果尚未确认；请刷新核对，不要重复提交。');
      return { ok: true, parentId: payload.parentId, folders: [] };
    };
    window.eagleMV.moveFolder = payload => answer('one', payload);
    window.eagleMV.moveFolders = payload => answer('batch', payload);
    const toasts = [];
    const toastNode = document.querySelector('#toast');
    new MutationObserver(() => toasts.push(toastNode?.textContent || '')).observe(toastNode, { childList: true, subtree: true, characterData: true });
    const tree = document.querySelector('#folderTree');
    const row = id => tree.querySelector('.folder-node > .folder-row[data-folder-node-id="' + id + '"]');
    const parentOf = id => row(id)?.parentElement.parentElement.closest('.folder-node')?.firstElementChild.dataset.folderNodeId || null;
    const childrenOf = id => [...(row(id)?.nextElementSibling?.children || [])].map(node => node.firstElementChild.dataset.folderNodeId);
    const drag = (sourceId, targetId, edge = .5) => {
      const dataTransfer = new DataTransfer();
      row(sourceId).dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
      const target = row(targetId), box = target.getBoundingClientRect();
      const point = { clientX: box.left + box.width * .7, clientY: box.top + box.height * edge };
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, ...point }));
      // A synthetic DataTransfer keeps no dropEffect: read the row's feedback.
      const accepted = target.dataset.folderNodeDrop === 'allowed' || Boolean(target.dataset.manualDrop);
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, ...point }));
      return accepted;
    };
    const snapshot = (extra = {}) => window.__uiTestLibraryChanged({ library: { path: window.__featureState.libraryPath, name: '测试资料库',
      folders: structuredClone(window.__featureState.folders), smartFolders: [] }, revision: ++window.__featureState.revision, source: 'multiview', ...extra });
    const resync = async () => { snapshot(); await until(() => parentOf('mv-folder') === null && parentOf('other-parent') === null, 'resync'); };
    const out = {};

    // 1. Shown at once; a snapshot while unconfirmed keeps it; confirmed.
    mode = 'pending';
    assert(drag('mv-folder', 'eagle-folder'), 'drop refused');
    await until(() => calls.length === 1, 'first call');
    out.shownAtOnce = parentOf('mv-folder') === 'eagle-folder';
    snapshot();
    await wait(400);
    out.keptThroughSnapshot = parentOf('mv-folder') === 'eagle-folder';
    // 2. A second drag while the first is pending: accepted and queued, its
    // source parent read from the tree as shown.
    out.secondAccepted = drag('mv-folder', 'other-parent');
    await wait(60);
    out.queued = calls.length === 1 && parentOf('mv-folder') === 'other-parent';
    mode = 'success'; release();
    await until(() => calls.length === 2, 'queued call');
    out.queuedBase = calls[1].payload.baseParentId === 'eagle-folder' && calls[1].payload.parentId === 'other-parent';
    await until(() => toasts.some(text => text.includes('文件夹已移动')), 'success notice');
    out.stillShownAfterConfirm = parentOf('mv-folder') === 'other-parent';
    await resync();

    // 3. Failure puts the tree back and cancels the waiting drop.
    mode = 'pending'; calls.length = 0; toasts.length = 0;
    drag('mv-folder', 'eagle-folder');
    await until(() => calls.length === 1, 'failing call');
    drag('other-parent', 'eagle-folder');
    await wait(30);
    out.bothShown = parentOf('mv-folder') === 'eagle-folder' && parentOf('other-parent') === 'eagle-folder';
    mode = 'failure'; release();
    await until(() => parentOf('mv-folder') === null && parentOf('other-parent') === null, 'revert');
    await wait(60);
    out.revertedAndCancelled = calls.length === 1 && toasts.some(text => text.includes('之后的移动已取消'));

    // 4. Several selected folders: one batch call, in sidebar order, shown at once.
    mode = 'success'; calls.length = 0;
    navigate({ kind: 'folder', id: 'mv-folder' });
    toggleFolderInSelection('other-parent');
    await until(() => row('other-parent').classList.contains('active') && row('mv-folder').classList.contains('active'), 'selection');
    drag('other-parent', 'eagle-folder');
    await until(() => calls.length === 1, 'batch call');
    out.batch = calls[0].kind === 'batch' && JSON.stringify(calls[0].payload.ids) === '["mv-folder","other-parent"]'
      && JSON.stringify(calls[0].payload.baseParentIds) === '[null,null]' && calls[0].payload.parentId === 'eagle-folder';
    out.batchShown = JSON.stringify(childrenOf('eagle-folder')) === '["same-one","mv-folder","other-parent"]';
    await resync();
    // ...and placed together before a row.
    calls.length = 0;
    navigate({ kind: 'folder', id: 'mv-folder' });
    toggleFolderInSelection('other-parent');
    await until(() => row('other-parent').classList.contains('active'), 'selection again');
    drag('mv-folder', 'same-one', .1);
    await until(() => calls.length === 1, 'batch placement');
    out.batchPlaced = calls[0].payload.anchorId === 'same-one' && calls[0].payload.position === 'before'
      && JSON.stringify(childrenOf('eagle-folder')) === '["mv-folder","other-parent","same-one"]';
    await resync();

    // 5. This window's folder-move snapshot: no debounce, only panes whose
    // items follow the tree reload.
    navigate({ kind: 'all' });
    await wait(400);
    let queries = 0;
    const query = window.eagleMV.query;
    window.eagleMV.query = async (...args) => { queries += 1; return query(...args); };
    window.__featureState.folders = window.__featureState.folders.map(folder => folder.id === 'eagle-folder'
      ? { ...folder, children: [...folder.children, { id: 'arrived', name: '新到', children: [] }] } : folder);
    const sent = performance.now();
    snapshot({ reason: 'folder-move', origin: state.windowId });
    await until(() => findFolder(state.library.folders, 'arrived'), 'own snapshot');
    out.ownSnapshotMs = Math.round(performance.now() - sent);
    await wait(400);
    out.allViewQueries = queries;
    // Control: any other snapshot still reloads every pane.
    snapshot();
    await until(() => queries > out.allViewQueries, 'generic snapshot reload');
    out.genericReloads = queries > out.allViewQueries;
    window.eagleMV.query = query;
    return out;
  })()`);
  console.log('FOLDER_DROP_RESULT ' + JSON.stringify(result));
  win.destroy(); app.quit();
})().catch(error => { console.error(error); app.exit(1); });
