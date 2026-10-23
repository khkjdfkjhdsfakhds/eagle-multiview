'use strict';
// Real-renderer check for the sidebar's 筛选 box (Eagle's #folder-search):
// matches in tree order at their depth, sections without matches unlabelled,
// toggles and navigation keep the filter, clearing restores the tree.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-sidebar-filter-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1200, height: 700, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'renderer-ui-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    state.library.folders = [
      { id: 'animals', name: '动物', children: [
        { id: 'cats', name: '猫图', children: [{ id: 'kittens', name: '小猫', children: [] }] },
        { id: 'dogs', name: 'Dogs', children: [] }
      ] },
      { id: 'mountain', name: 'Mountain', children: [] }
    ];
    state.library.smartFolders = [{ id: 'smart-a', name: '最近导入', children: [] }];
    state.expandedFolders = new Set();
    renderFolderTree();
    const input = document.querySelector('#sidebarFilterInput');
    const tree = document.querySelector('#folderTree');
    const type = async text => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); await wait(90); await frame(); };
    const snapshot = () => ({
      labels: [...tree.querySelectorAll('.folder-section-label')].map(label => label.textContent),
      folders: [...tree.querySelectorAll('.folder-node > .folder-row[data-folder-id]')].map(row => ({
        id: row.dataset.folderId,
        depth: Number(row.parentElement.style.getPropertyValue('--filter-depth') || 0),
        name: row.querySelector('.folder-name').innerHTML
      })),
      smart: [...tree.querySelectorAll('.folder-row[data-smart-folder-id]')].map(row => row.dataset.smartFolderId),
      special: tree.querySelectorAll('[data-special]').length
    });
    const before = snapshot();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Ï', code: 'KeyF', altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    const keyFocused = document.activeElement === input;
    input.blur();
    runMenuCommand({ command: 'filter-folders' });
    const focused = keyFocused && document.activeElement === input;
    await type('mao');
    const mao = snapshot();
    await type('mt');
    const mt = snapshot();
    // A toggle and a navigation keep the filter.
    tree.querySelector('[data-toggle-folder="cats"]')?.click();
    await frame();
    const afterToggle = snapshot().folders.map(folder => folder.id);
    tree.querySelector('.folder-row[data-folder-id="mountain"]').click();
    await wait(30); await frame();
    const afterNavigate = { view: state.currentView.kind + ':' + state.currentView.id, folders: snapshot().folders.map(folder => folder.id),
      active: tree.querySelector('.folder-row.active')?.dataset.folderId };
    await type('zzz');
    const none = snapshot();
    await type('');
    const cleared = { ...snapshot(), expanded: [...state.expandedFolders] };
    await type('dogs');
    // Opening another library empties the box.
    state.library = { ...state.library, path: '/tmp/Other.library' };
    renderFolderTree();
    const otherLibrary = { value: input.value, folders: snapshot().folders.length };
    return { before, focused, mao, mt, afterToggle, afterNavigate, none, cleared, otherLibrary };
  })()`);
  console.log('SIDEBAR_FILTER ' + JSON.stringify(result));
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
