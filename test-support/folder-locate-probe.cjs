'use strict';
// Real-renderer check for /: it toggles between expanding every folder
// (locating the current one) and collapsing every folder, as Eagle does.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-folder-locate-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1200, height: 360, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'renderer-ui-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    const leaf = (id, n) => Array.from({ length: n }, (_, index) => ({ id: id + index, name: id + index, children: [] }));
    // Enough siblings above the current folder that it starts out of view.
    state.library.folders = [
      { id: 'other', name: 'Other', children: leaf('o', 3) },
      ...leaf('top', 20),
      { id: 'A', name: 'A', children: [{ id: 'B', name: 'B', children: [{ id: 'C', name: 'C', children: [{ id: 'D', name: 'D', children: [] }] }, ...leaf('b', 3)] }] }
    ];
    navigate({ kind: 'folder', id: 'C' }, { refreshView: false, skipDiscard: true });
    state.expandedFolders = new Set(['folder:A', 'folder:B']);
    renderFolderTree();
    const press = async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
      await frame();
      const tree = document.querySelector('#folderTree');
      const active = tree.querySelector('.folder-row.active');
      const box = active?.getBoundingClientRect(), outer = tree.getBoundingClientRect();
      return {
        expanded: [...state.expandedFolders].sort(),
        toast: document.querySelector('#toast').textContent,
        activeVisible: Boolean(box && box.top >= outer.top - 1 && box.bottom <= outer.bottom + 1),
        rows: tree.querySelectorAll('.folder-row').length
      };
    };
    const first = await press();
    const second = await press();
    const third = await press();
    const fourth = await press();
    navigate({ kind: 'all' }, { refreshView: false, skipDiscard: true });
    state.expandedFolders = new Set(['folder:A', 'folder:B', 'folder:C', 'folder:other']);
    renderFolderTree();
    const rootCollapse = await press();
    const scope = state.folderShortcuts;
    const revision = (scope.snapshot?.revision || 0) + 1;
    const records = [
      { id: 'sc_root', parentId: null, targetFolderId: 'C' },
      { id: 'sc_other', parentId: 'other', targetFolderId: 'C' }
    ].map(record => ({ ...record, createdRevision: revision, modifiedRevision: revision, beforeFolderId: null }));
    const snapshot = { libraryPath: state.library.path, hubInstance: scope.hubInstance, revision };
    acceptFolderShortcuts({ ...snapshot, shortcuts: records });
    await press();
    const row = key => document.querySelector('#folderTree [data-folder-instance-key="' + key + '"]');
    const rootShortcut = row('shortcut:sc_root');
    rootShortcut.click();
    row('shortcut:sc_root/folder:D').click();
    const opened = {
      queryFolder: state.currentView.id,
      crumbLabels: $('#breadcrumb')._crumbs.map(crumb => crumb.label).slice(1),
      editable: $('#breadcrumb').dataset.eagleEditable,
      activeKey: $('#folderTree .folder-row.active').dataset.folderInstanceKey,
      otherVisible: !!row('shortcut:sc_other/folder:D'),
      canonicalVisible: !!row('folder:D'),
      realDeleteDataset: rootShortcut.dataset.folderNodeId || null,
      targetDataset: rootShortcut.dataset.targetFolderId
    };
    const collapseVirtual = await press();
    const expandVirtual = await press();
    const flashed = row('shortcut:sc_root/folder:D').classList.contains('located')
      && !row('shortcut:sc_other/folder:D').classList.contains('located') && !row('folder:D').classList.contains('located');
    $('#upButton').click();
    const up = state.currentView.shortcutTrail.at(-1).id;
    $('#backButton').click();
    const back = state.currentView.id;
    acceptFolderShortcuts({ ...snapshot, revision: revision + 1, shortcuts: [records[1]] });
    const afterRemoval = { view: state.currentView.kind, selected: state.selected.size, toast: $('#toast').textContent };
    return { first, second, third, fourth, rootCollapse, opened, collapseVirtual, expandVirtual, flashed, up, back, afterRemoval };
  })()`);
  console.log('FOLDER_LOCATE ' + JSON.stringify(result));
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
