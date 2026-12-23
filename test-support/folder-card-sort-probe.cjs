'use strict';
// Real-renderer check for 顺序应用到文件夹: off, folder cards keep Eagle's tree
// order; ticking the box in one pane's sort menu sorts the cards of every pane
// by that pane's sort (where folders have the property), remembers the choice,
// and turns off card reordering while a sort decides the order.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-folder-card-sort-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1400, height: 800, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'renderer-ui-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const assert = (value, message) => { if (!value) throw Error(message); };
    const same = (actual, expected, message) => assert(JSON.stringify(actual) === JSON.stringify(expected), message + ': ' + JSON.stringify(actual));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    const idAt = time => time.toString(36).toUpperCase() + 'AAAAA';
    // Tree order differs from every sort.
    const children = [
      { id: idAt(1700000300000), name: 'b', modificationTime: 1700000900000, children: [] },
      { id: idAt(1700000100000), name: 'a 10', modificationTime: 1700000700000, children: [] },
      { id: idAt(1700000200000), name: 'A 2', modificationTime: 1700000800000, children: [] }
    ];
    state.library.folders = overlayFolder(state.library.folders, 'mv-folder', { children });
    assert(renderPaneLayout('vertical2', { refresh: false }) === true, 'two-pane layout refused');
    await wait(50);
    const [left, right] = state.panes;
    for (const pane of state.panes) {
      pane.currentView = { kind: 'folder', id: 'mv-folder' };
      await refresh({ reset: true, paneId: pane.id });
    }
    const names = paneId => [...paneQuery(paneId, '#itemGrid').querySelectorAll('.folder-card')].map(card => children.find(folder => folder.id === card.dataset.openFolder)?.name);
    const choose = async (paneId, sort, dir) => {
      activatePane(paneId);
      paneQuery(paneId, '#sortSelectButton').click();
      await wait(30);
      paneQuery(paneId, '#sortPopover [data-sort="' + sort + '"]').click();
      await wait(30);
      if (dir) {
        paneQuery(paneId, '#sortSelectButton').click();
        await wait(30);
        paneQuery(paneId, '#sortPopover [data-sort-dir="' + dir + '"]').click();
        await wait(30);
      }
    };
    await choose(left.id, 'name');
    await choose(right.id, 'newest');
    same(names(left.id), ['b', 'a 10', 'A 2'], 'off: left keeps tree order');
    same(names(right.id), ['b', 'a 10', 'A 2'], 'off: right keeps tree order');
    // Tick it from the left pane's menu.
    activatePane(left.id);
    paneQuery(left.id, '#sortSelectButton').click();
    await wait(30);
    const box = paneQuery(left.id, '#sortPopover [data-folder-card-sort]');
    assert(box && box.offsetParent, 'option not shown in a folder view');
    assert(!box.checked, 'option starts off');
    box.click();
    await wait(60);
    assert(localStorage.getItem('eaglemv.folderCardSort') === 'true', 'choice not remembered');
    assert(paneQuery(right.id, '#sortPopover [data-folder-card-sort]').checked, 'other pane checkbox not in sync');
    same(names(left.id), ['A 2', 'a 10', 'b'], 'on: left by name');
    same(names(right.id), ['b', 'A 2', 'a 10'], 'on: right by modification date, newest first');
    assert(withActivePane(left.id, () => folderCardsSorted()), 'reordering should be off under a name sort');
    await choose(left.id, 'name', 'desc');
    same(names(left.id), ['b', 'a 10', 'A 2'], 'name descending');
    await choose(left.id, 'created');
    same(names(left.id), ['b', 'A 2', 'a 10'], 'created, newest first');
    await choose(left.id, 'size');
    same(names(left.id), ['b', 'a 10', 'A 2'], 'size keeps tree order');
    assert(!withActivePane(left.id, () => folderCardsSorted()), 'reordering should stay on when the sort does not apply');
    // Off again: back to Eagle's order.
    activatePane(right.id);
    paneQuery(right.id, '#sortSelectButton').click();
    await wait(30);
    paneQuery(right.id, '#sortPopover [data-folder-card-sort]').click();
    await wait(60);
    same(names(right.id), ['b', 'a 10', 'A 2'], 'off again: tree order');
    assert(localStorage.getItem('eaglemv.folderCardSort') === 'false', 'off not remembered');
    // Not offered where there are no folder cards.
    right.currentView = { kind: 'untagged' };
    await refresh({ reset: true, paneId: right.id });
    activatePane(right.id);
    renderSortControls();
    assert(paneQuery(right.id, '#sortPopover .folder-card-sort-item').classList.contains('hidden'), 'option shown in a view without folder cards');
  })()`);
  console.log('FOLDER_CARD_SORT_OK');
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
