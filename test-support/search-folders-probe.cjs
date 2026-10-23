'use strict';
// Real-renderer check for folders in search results (a MultiView addition):
// searching lists matching folders from the whole scope above the items.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-search-folders-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1200, height: 800, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'renderer-ui-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    state.library.folders = [
      { id: 'P', name: '素材', children: [
        { id: 'M', name: '表情包', children: [{ id: 'M2', name: '猫猫表情包', children: [] }] },
        { id: 'Q', name: '风景', children: [] }
      ] },
      { id: 'R', name: '表情包', children: [] },
      { id: 'S', name: 'Other', children: [] }
    ];
    const show = async (view, search) => {
      navigate(view, { refreshView: false, skipDiscard: true });
      state.query.search = search;
      renderGrid({ preserveScroll: false });
      renderResultCount();
      await wait(20);
      const grid = document.querySelector('#itemGrid');
      return {
        cards: [...grid.querySelectorAll('.folder-card')].map(card => card.dataset.openFolder),
        titles: [...grid.querySelectorAll('.folder-card')].map(card => card.title),
        heading: grid.querySelector('[data-toggle-subfolders] span')?.textContent || null,
        count: document.querySelector('#resultCount').textContent
      };
    };
    const all = await show({ kind: 'all' }, '表情包');
    const twoTerms = await show({ kind: 'all' }, '猫猫 表情');
    const root = await show({ kind: 'root' }, '表情包');
    const rootPlain = await show({ kind: 'root' }, '');
    const inFolder = await show({ kind: 'folder', id: 'P' }, '表情');
    const folderPlain = await show({ kind: 'folder', id: 'P' }, '');
    const smart = await show({ kind: 'unfiled' }, '表情包');
    // Opening a found folder enters it and leaves the search behind.
    await show({ kind: 'all' }, '表情包');
    document.querySelector('#itemGrid .folder-card[data-open-folder="M2"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await wait(30);
    const opened = { view: state.currentView.kind + ':' + state.currentView.id, search: state.query.search };
    return { all, twoTerms, root, rootPlain, inFolder, folderPlain, smart, opened };
  })()`);
  console.log('SEARCH_FOLDERS ' + JSON.stringify(result));
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
