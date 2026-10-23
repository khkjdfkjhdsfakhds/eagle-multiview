'use strict';
// Real-renderer check for the 添加至文件夹 dialog (Eagle's AddToFolderController):
// recent folders and tree, pre-checked shared folders, search, expanding,
// keyboard, the remove-from-current checkbox and what saving writes.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-add-to-folder-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1200, height: 800, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'renderer-ui-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    localStorage.clear();
    state.library.folders = [
      { id: 'animals', name: '动物', iconColor: 'red', children: [
        { id: 'cats', name: '猫图', children: [{ id: 'kittens', name: '小猫', children: [] }] },
        { id: 'dogs', name: '狗', children: [] }
      ] },
      { id: 'mountain', name: 'Mountain', children: [] }
    ];
    state.recentFolders = [{ id: 'dogs', name: '狗' }, { id: 'gone', name: 'gone' }, { id: 'mountain', name: 'Mountain' }];
    navigate({ kind: 'folder', id: 'cats' }, { refreshView: false, skipDiscard: true });
    const pane = activePane();
    pane.items = [{ id: 'i1', name: 'one', folders: ['cats', 'dogs'] }, { id: 'i2', name: 'two', folders: ['cats'] }];
    pane.selected = new Set(['i1', 'i2']);
    const writes = [];
    window.mutateSelectionSet = async (ids, field, delta, message, paneId, options) => {
      writes.push({ ids, field, delta, message, toast: options.undo.message(ids.length), keepSelection: options.keepSelection, selectNext: options.selectNext });
      return true;
    };

    const dialog = document.querySelector('#addToFolderDialog');
    const input = document.querySelector('#addToFolderInput');
    const rows = () => [...document.querySelectorAll('#addToFolderResults .add-to-folder-row, #addToFolderResults .add-to-folder-label')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top));
    const describe = row => row.classList.contains('add-to-folder-label')
      ? 'label:' + row.textContent.trim()
      : (row.querySelector('.add-to-folder-clock') ? 'recent:' : row.querySelector('.add-to-folder-plus') ? 'create:' : 'folder:') + row.querySelector('.add-to-folder-name').textContent;
    const snapshot = () => ({
      open: !dialog.classList.contains('hidden'),
      focused: document.activeElement === input,
      rows: rows().map(describe),
      checked: rows().filter(row => row.classList.contains('checked')).map(describe),
      active: rows().filter(row => row.classList.contains('active')).map(describe),
      saveDisabled: document.querySelector('#addToFolderSave').disabled,
      removeShown: !document.querySelector('#addToFolderRemoveLabel').classList.contains('hidden')
    });
    const key = (name, extra = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
    const type = async text => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); await wait(90); await frame(); };
    const rowNamed = text => rows().find(row => describe(row) === text);

    // The item menu opens it directly; no submenu any more.
    showContextMenuAt(100, 100, { kind: 'items', ids: ['i1', 'i2'], paneId: pane.id });
    const menuRow = [...document.querySelectorAll('#contextMenu [data-context-action]')].find(row => row.textContent.includes('添加至文件夹…'));
    const menuEntry = { action: menuRow?.dataset.contextAction || null, submenu: Boolean(menuRow?.closest('.has-submenu') || menuRow?.querySelector('.context-submenu')) };
    hideContextMenu();

    runMenuCommand({ command: 'folder-picker', action: 'add-folder' });
    await frame();
    const opening = snapshot();
    const guides = rowNamed('folder:猫图')?.querySelectorAll('.add-to-folder-guide').length;

    rowNamed('folder:猫图').querySelector('[data-add-to-folder-toggle]').click();
    await frame();
    const expanded = snapshot().rows;

    await type('mt');
    const pinyin = snapshot();
    await type('猫');
    const keyword = { ...snapshot(), bold: rowNamed('folder:猫图')?.querySelector('.add-to-folder-name').innerHTML };
    await type('狗');
    const exact = snapshot().rows;
    await type('');

    key('ArrowDown');
    await frame();
    const down = snapshot().active;
    key('Enter');
    await frame();
    const toggled = snapshot();
    rowNamed('recent:Mountain').querySelector('[data-add-to-folder-forget]').click();
    await frame();
    const forgot = snapshot().rows;

    // Unchecking 猫图 (all items' shared folder) and ticking the checkbox.
    rowNamed('folder:猫图').click();
    await frame();
    const unchecked = snapshot();
    const remove = document.querySelector('#addToFolderRemove');
    remove.checked = true;
    remove.dispatchEvent(new Event('change', { bubbles: true }));
    key('Enter', { metaKey: true });
    await wait(30);
    const saved = { open: !dialog.classList.contains('hidden'), remembered: localStorage.getItem('eaglemv.addToFolder.removeFromCurrent'),
      recentTop: state.recentFolders[0]?.id };

    // Reopening: the checkbox is remembered; Esc closes; nothing is written.
    runMenuCommand({ command: 'folder-picker', action: 'add-folder' });
    await frame();
    const reopened = { ...snapshot(), remove: remove.checked };
    key('Escape');
    await frame();
    const escaped = snapshot().open;

    // Outside a folder there is no checkbox.
    navigate({ kind: 'all' }, { refreshView: false, skipDiscard: true });
    activePane().items = [{ id: 'i3', name: 'three', folders: [] }];
    activePane().selected = new Set(['i3']);
    runMenuCommand({ command: 'folder-picker', action: 'add-folder' });
    await frame();
    const outside = snapshot();
    closeAddToFolder();
    return { menuEntry, opening, guides, expanded, pinyin, keyword, exact, down, toggled, forgot, unchecked, saved, reopened, escaped, outside, writes };
  })()`);
  console.log('ADD_TO_FOLDER ' + JSON.stringify(result));
  app.quit();
})().catch(error => { console.error(error); app.exit(1); });
