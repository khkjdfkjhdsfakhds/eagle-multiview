'use strict';
// Perf item 10: the folder tree is updated in place. After every kind of
// change the DOM must equal a full rebuild, rows that did not change must be
// the same elements, and the delegated drop targets must still work.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const userData = require('./temp-userdata.cjs').tempUserData('eaglemv-folder-tree-');
app.setPath('userData', userData); app.setPath('cache', path.join(userData, 'cache'));

async function run() {
  await app.whenReady();
  const window = new BrowserWindow({
    show: false, width: 1400, height: 800,
    webPreferences: { sandbox: false, contextIsolation: false, nodeIntegration: false, preload: path.join(__dirname, 'folder-tree-incremental-preload.cjs') }
  });
  await window.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await window.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 150 && !window.state?.connected; i += 1) await wait(20);
    const tree = document.querySelector('#folderTree');
    const html = () => tree.innerHTML.replace(/>\\s+</g, '><').trim();
    const checks = [];
    // Compares the in-place tree with a from-scratch build of the same state.
    // Every open branch states the rows it holds (its skipped height, perf 14).
    const counted = () => [...tree.querySelectorAll('.folder-children')].every(box =>
      box.style.getPropertyValue('--folder-rows').trim() === String(box.querySelectorAll('.folder-row').length));
    const same = label => {
      const incrementalCounted = counted();
      const incremental = html();
      tree.innerHTML = '';
      renderFolderTree();
      const full = html();
      checks.push({ label, equal: incremental === full, counted: incrementalCounted && counted(), rows: tree.querySelectorAll('.folder-row').length });
    };
    const row = id => tree.querySelector('.folder-node > .folder-row[data-folder-node-id="' + id + '"]');
    const kept = (refs) => refs.every(([id, element]) => element.isConnected && row(id) === element);
    const refs = ids => ids.map(id => [id, row(id)]);
    const all = []; const walk = list => list.forEach(folder => { all.push(folder); walk(folder.children || []); });
    walk(state.library.folders);
    renderFolderTree();
    same('initial');

    for (const folder of all) if (folder.children?.length) state.expandedFolders.add('folder:' + folder.id);
    renderFolderTree();
    same('expand all');

    // Closing and opening a branch by its arrow touches only that branch.
    let before = refs(['F0', 'F0-1-2', 'F4', 'F5-3-0', 'F3']);
    const click = id => tree.querySelector('.folder-node > .folder-row[data-folder-node-id="' + id + '"] [data-toggle-folder]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('F3');
    const closed = { keptOthers: kept(before.filter(([id]) => id !== 'F3')), childrenGone: !row('F3-0'), expanded: row('F3').getAttribute('aria-expanded'), count: row('F3').querySelector('.folder-count')?.textContent };
    same('collapse one');
    before = refs(['F0', 'F4-2', 'F2']);
    click('F2-2');
    click('F2-2');
    const reopened = { keptOthers: kept(before), grandchildren: !!row('F2-2-1') };
    same('collapse and reopen nested');

    // A sync: a new tree object with one count, a rename, a colour, a removed
    // and an added folder and a reorder among top-level folders.
    before = refs(['F0-0', 'F5-3-2', 'F4-1']);
    const next = structuredClone(window.__treeLibrary);
    const find = id => { let hit = null; const go = list => list.forEach(f => { if (f.id === id) hit = f; else go(f.children || []); }); go(next.folders); return hit; };
    find('F1-0-1').imageCount = 99;
    find('F1-2').name = '改名 <b>';
    find('F3-3').iconColor = 'blue';
    find('F0-3').children = find('F0-3').children.filter(f => f.id !== 'F0-3-1');
    find('F5').children.push({ id: 'F5-new', name: 'F5-new', imageCount: 1, children: [] });
    next.folders = [next.folders[1], next.folders[0], ...next.folders.slice(2)];
    state.library = next;
    renderFolderTree();
    const synced = { keptOthers: kept(before), renamed: row('F1-2').title, removed: !row('F0-3-1'), added: !!row('F5-new'), firstTop: [...tree.querySelectorAll(':scope > .folder-section-label')].at(-1).nextElementSibling.firstElementChild.dataset.folderId };
    same('sync');

    // Highlight follows navigation; only the two rows involved are redrawn.
    before = refs(['F0', 'F4-0-0']);
    navigate({ kind: 'folder', id: 'F4-1-1' });
    await wait(30);
    const navigated = { keptOthers: kept(before), active: [...tree.querySelectorAll('.folder-row.active')].map(element => element.dataset.folderId) };
    same('navigate');

    // Folder manual order from another window.
    const key = window.EagleMVManualOrder.key('folder:F4', 'folders');
    acceptManualOrders({ libraryPath: state.library.path, scope: 'folder:F4', kind: 'folders', orders: { [key]: { ids: ['F4-3', 'F4-2', 'F4-1', 'F4-0'], revision: 7 } } });
    const ordered = [...row('F4').parentElement.querySelectorAll(':scope > .folder-children > .folder-node > .folder-row')].map(element => element.dataset.folderId);
    same('manual order');

    // Smart folders, quick access and collapse all (the / key's second half).
    tree.querySelector('[data-smart-folder-id="S0"] [data-toggle-folder]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const smartOpen = !!tree.querySelector('[data-smart-folder-id="S0-0"]');
    same('smart toggle');
    state.expandedFolders.clear();
    renderFolderTree();
    same('collapse all');

    // The same kinds of change back to back, compared only at the end, so
    // drift that builds up across in-place updates shows too.
    for (const folder of all) if (folder.children?.length) state.expandedFolders.add('folder:' + folder.id);
    renderFolderTree();
    click('F1'); click('F0-2'); click('F1');
    const again = structuredClone(state.library);
    again.folders.reverse();
    again.folders[0].children[1].name = 'again';
    again.folders[2].children = [];
    state.library = again;
    renderFolderTree();
    navigate({ kind: 'folder', id: 'F0-2-1', selectedFolderIds: ['F0-2-1', 'F3-0'] });
    await wait(30);
    click('F0-2'); click('F0-2');
    state.library = structuredClone(window.__treeLibrary);
    renderFolderTree();
    click('F4');
    same('chained');

    // Drops on any row, including rows drawn after the first render, reach
    // the folder without per-row listeners.
    state.expandedFolders.clear();
    renderFolderTree();
    click('F5');
    const filed = [];
    window.addItemsToFolder = (ids, folderId, folderName) => { filed.push({ ids, folderId, folderName }); return Promise.resolve(); };
    state.internalDrag = { active: true, ids: ['x1'], sourceFolderId: null, sourcePaneId: state.activePaneId, sourceWindowId: state.windowId, libraryPath: state.library.path };
    state.draggingItemIds = ['x1'];
    const target = row('F5-3').querySelector('.folder-name');
    const data = new DataTransfer();
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data });
    target.dispatchEvent(over);
    const highlighted = row('F5-3').classList.contains('drop-target');
    target.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: data }));
    const cleared = !row('F5-3').classList.contains('drop-target');
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    for (let i = 0; i < 50 && !filed.length; i += 1) await wait(10);
    const dropped = { accepted: over.defaultPrevented, highlighted, cleared, filed, rowCleared: !row('F5-3').classList.contains('drop-target') };
    return { checks, closed, reopened, synced, navigated, ordered, smartOpen, dropped };
  })()`);
  console.log(`EAGLEMV_FOLDER_TREE ${JSON.stringify(result)}`);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
