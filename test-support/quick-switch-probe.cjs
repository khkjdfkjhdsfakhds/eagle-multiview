'use strict';
// Real-renderer check for the ⌘J quick switcher (Eagle's quick-search-modal):
// tabs, pinyin ranking, keyboard, opening each kind of entry, history.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-quick-switch-'));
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
    const leaf = (id, n) => Array.from({ length: n }, (_, index) => ({ id: id + index, name: id + index, children: [] }));
    state.library.folders = [
      { id: 'animals', name: '动物', iconColor: 'red', children: [
        { id: 'cats', name: '猫图', children: [{ id: 'kittens', name: 'Kittens', children: [] }] },
        { id: 'dogs', name: 'Dogs', children: [] }
      ] },
      { id: 'mountain', name: 'Mountain', children: [] },
      ...leaf('misc', 14)
    ];
    state.library.smartFolders = [{ id: 'smart-a', name: '最近导入', children: [{ id: 'smart-b', name: '大图', children: [] }] }];
    state.availableTags = ['风景', { name: 'cat', imageCount: 3 }, 'apple'];
    state.tagGroups = [{ id: 'g1', name: '主题', tags: ['风景'] }];
    const queries = [];
    window.eagleMV.query = async query => {
      queries.push(query);
      if (query.limit === 1 || !query.search) return { data: [], total: 1234, nextOffset: 1, hasMore: false };
      return { data: [{ id: 'item-1', name: 'cat photo', ext: 'jpg', folders: ['cats', 'gone'], modificationTime: Date.UTC(2026, 0, 2, 3, 4) }], total: 1, nextOffset: 1, hasMore: false };
    };
    const opened = [];
    window.openItemLocation = async (id, folderId) => { opened.push({ id, folderId }); return true; };
    navigate({ kind: 'all' }, { refreshView: false, skipDiscard: true });
    state.query.search = 'leftover';
    renderQueryControls();

    const dialog = document.querySelector('#quickSwitchDialog');
    const input = document.querySelector('#quickSwitchInput');
    const rows = () => [...document.querySelectorAll('#quickSwitchResults [data-quick-switch-index]')]
      .sort((a, b) => a.dataset.quickSwitchIndex - b.dataset.quickSwitchIndex);
    const names = () => rows().map(row => row.querySelector('.quick-switch-name').textContent);
    const key = (keyName, extra = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true, ...extra }));
    const type = async text => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); await wait(90); await frame(); };
    const snapshot = () => ({
      open: dialog.open,
      focused: document.activeElement === input,
      mode: document.querySelector('[data-quick-switch-mode].active')?.dataset.quickSwitchMode,
      tabs: [...document.querySelectorAll('[data-quick-switch-mode]')].map(tab => tab.textContent.replace(/\\s+/g, ' ').trim()),
      names: names(),
      active: rows().find(row => row.classList.contains('active'))?.querySelector('.quick-switch-name').textContent || null,
      empty: document.querySelector('#quickSwitchEmpty').classList.contains('hidden') ? null : document.querySelector('#quickSwitchEmpty').textContent
    });

    runMenuCommand({ command: 'quick-switch' });
    await wait(30); await frame();
    const opening = { ...snapshot(), search: state.query.search, toolbar: document.querySelector('#searchInput').value,
      kittensDepth: rows()[3]?.style.getPropertyValue('--depth'), guides: rows()[3]?.querySelectorAll('.quick-switch-guide').length };

    await type('mao');
    const pinyin = snapshot();
    await type('mt');
    const initials = { ...snapshot(), bold: rows().map(row => row.querySelector('.quick-switch-name').innerHTML) };
    key('ArrowDown');
    await frame();
    const moved = snapshot().active;
    key('Enter');
    await wait(30); await frame();
    const folderOpen = { open: dialog.open, view: state.currentView.kind + ':' + state.currentView.id,
      history: JSON.parse(localStorage.getItem('eaglemv.quickSwitch.folderHistory')) };

    runMenuCommand({ command: 'quick-switch' });
    await wait(30); await frame();
    const reopened = { ...snapshot(), value: input.value, selected: input.selectionStart === 0 && input.selectionEnd === input.value.length };
    await type('');
    const recent = snapshot().names.slice(0, 2);

    key('Tab');
    await wait(30); await frame();
    const tags = snapshot();
    await type('fj');
    key('Enter');
    await wait(30); await frame();
    const tagOpen = { open: dialog.open, view: state.currentView.kind, tags: state.query.tags };

    runMenuCommand({ command: 'quick-switch' });
    await wait(30); await frame();
    await type('');
    key('Tab');
    await wait(30); await frame();
    const smart = snapshot();
    key('ArrowDown');
    key('Enter');
    await wait(30); await frame();
    const smartOpen = { open: dialog.open, view: state.currentView.kind + ':' + state.currentView.id };

    runMenuCommand({ command: 'quick-switch' });
    await wait(30); await frame();
    // The panel reopens on the list it closed on (smart folders): ⇧Tab steps
    // back to tags, two Tabs reach the documents.
    const reopenMode = snapshot().mode;
    key('Tab', { shiftKey: true });
    await wait(30); await frame();
    const backMode = snapshot().mode;
    key('Tab');
    key('Tab');
    await wait(60); await frame();
    await type('cat');
    await wait(60); await frame();
    const items = { ...snapshot(), reopenMode, backMode, meta: rows()[0]?.querySelector('.quick-switch-meta').textContent,
      search: queries.filter(query => query.limit !== 1).at(-1)?.search };
    key('Enter');
    await wait(30);
    const itemOpen = { open: dialog.open, opened: opened.slice() };

    runMenuCommand({ command: 'quick-switch' });
    await wait(30);
    key('Escape');
    const escClosed = !dialog.open;
    runMenuCommand({ command: 'quick-switch' });
    await wait(30);
    const backClosed = Boolean(closeTopTransientSurface({ selection: false })) && !dialog.open;
    return { opening, pinyin, initials, moved, folderOpen, reopened, recent, tags, tagOpen, smart, smartOpen, items, itemOpen, escClosed, backClosed };
  })()`);
  console.log('QUICK_SWITCH ' + JSON.stringify(result));
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
