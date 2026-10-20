'use strict';
// Perf batch 2, item 8, in a real renderer: another window's edit swaps only
// the changed card (selection, gif hover, list rows and 瀑布流 slots kept
// right), a wholesale reorder still rebuilds, and a cross-window re-query
// reads the loaded range in big pages and keeps the unchanged cards.
// EAGLEMV_GRID_VIRTUAL=1 runs it on the virtual grid (perf item 13), where
// only the painted cards are in the DOM: the same edits keep the same cards
// among those.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-grid-incremental-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'grid-incremental-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (fn, label) => { for (let i = 0; i < 250; i++) { if (fn()) return; await wait(20); } throw Error('timeout: ' + label); };
    const probe = window.__gridIncremental;
    virtualGridEnabled = ${JSON.stringify(process.env.EAGLEMV_GRID_VIRTUAL === '1')};
    await until(() => state.connected, 'connect');
    const pane = activePane();
    pane.currentView = { kind: 'folder', id: 'mv-folder' };
    state.sort = 'name';
    state.sortDir = 'asc';
    await refresh({ reset: true, paneId: pane.id, minimumCount: 400 });
    // A name sort backfills the whole view (client order).
    await until(() => !pane.loading && pane.items.length === probe.items.length, 'loaded');
    await wait(50);
    const grid = () => document.querySelector('#itemGrid .asset-grid');
    const cards = () => [...grid().children];
    const ids = () => cards().map(card => card.dataset.id);
    const card = id => grid().querySelector('.item-card[data-id="' + id + '"]');
    const mark = () => { const marks = new Map(); for (const node of cards()) marks.set(node.dataset.id, { node, img: node.querySelector('img') }); return marks; };
    const kept = marks => cards().filter(node => marks.get(node.dataset.id)?.node === node && marks.get(node.dataset.id).img === node.querySelector('img')).length;
    const settle = () => wait(80);
    const changed = (id, patch) => {
      const item = Object.assign(probe.items.find(entry => entry.id === id), patch);
      probe.itemsChanged({ items: [JSON.parse(JSON.stringify(item))], source: 'multiview', origin: 'other-window', libraryPath: state.library.path });
    };
    // Grid order: every card in the plain grid, the computed layout's ids in
    // a virtual one; the painted cards must be one run of it.
    const orderIds = () => grid()._virtual ? grid()._virtual.ids : ids();
    const paintedRun = () => { const order = orderIds(); const first = order.indexOf(ids()[0]); return ids().every((id, k) => order[first + k] === id); };
    const out = { loaded: pane.items.length, cards: cards().length, virtual: Boolean(grid()._virtual) };

    // 1. A rename in another window swaps that card only.
    let marks = mark();
    changed('g-0003', { name: 'G 0003 renamed' });
    await settle();
    out.renameKept = kept(marks);
    out.renameText = card('g-0003').querySelector('.card-name').textContent;
    out.renameSameOrder = ids().join() === [...marks.keys()].join();

    // 2. Selection is toggled in place and never counts as a change; a
    // changed selected card comes back selected.
    selectAllItems();
    marks = mark();
    changed('g-0005', { star: 4 });
    changed('g-0006', { tags: ['x'] });
    await settle();
    out.selectAllKept = kept(marks);
    out.selectedAfter = cards().filter(node => node.classList.contains('selected')).length;
    state.selected = new Set(['g-0010']);
    updateCardSelectionStyles();
    changed('g-0010', { name: 'G 0010 again' });
    await settle();
    out.singleSelected = card('g-0010').classList.contains('selected');
    out.othersSelected = cards().filter(node => node.classList.contains('selected')).length;

    // 3. A replaced gif card still animates on hover.
    changed('g-0007', { name: 'G 0007 moving' });
    await settle();
    const gif = card('g-0007');
    gif.dispatchEvent(new MouseEvent('mouseenter'));
    out.gifHover = gif.querySelector('img').src.includes('#original-g-0007');
    gif.dispatchEvent(new MouseEvent('mouseleave'));

    // 4. A rename that moves the card in the sort order: reordered in place.
    marks = mark();
    changed('g-0002', { name: 'G 0300 moved' });
    await settle();
    out.moveKept = kept(marks);
    out.moveCards = cards().length;
    out.moveOrder = orderIds().join() === sortedItems().map(item => item.id).join() && paintedRun();
    out.moveIndex = orderIds().indexOf('g-0002');

    // 5. A new sort direction reorders everything: the full rebuild.
    marks = mark();
    state.sortDir = 'desc';
    renderGrid({ preserveScroll: true });
    out.reverseKept = kept(marks);
    out.reverseFirst = ids()[0];
    state.sortDir = 'asc';
    renderGrid({ preserveScroll: true });

    // 6. List rows: the tag column of the changed row only.
    pane.viewMode = 'list';
    renderGrid({ preserveScroll: true });
    marks = mark();
    changed('g-0011', { tags: ['红色', '蓝色'] });
    await settle();
    out.listKept = kept(marks);
    out.listCards = cards().length;
    out.listTags = card('g-0011').querySelector('.list-col-tags').textContent;

    // 7. 瀑布流: a same-height change keeps every slot; a new aspect lays the
    // grid out again exactly as a fresh build would.
    pane.viewMode = 'waterfall';
    renderGrid({ preserveScroll: false });
    const slots = () => Object.fromEntries(cards().map(node => [node.dataset.id, node.style.left + ',' + node.style.top + ',' + node.style.width]));
    let before = slots();
    marks = mark();
    changed('g-0012', { star: 2 });
    await settle();
    out.waterfallKept = kept(marks);
    out.waterfallCards = cards().length;
    out.waterfallSameSlots = JSON.stringify(slots()) === JSON.stringify(before);
    changed('g-0013', { width: 100, height: 400 });
    await settle();
    const incremental = slots();
    out.waterfallMoved = JSON.stringify(incremental) !== JSON.stringify(before);
    grid().remove();
    renderGrid({ preserveScroll: true });
    out.waterfallMatchesRebuild = JSON.stringify(slots()) === JSON.stringify(incremental);
    pane.viewMode = 'grid';
    renderGrid({ preserveScroll: true });

    // 8. Another window's write invalidates the query: the loaded range is
    // read again in pages of up to 500, side by side; the scroll position,
    // unchanged cards and the selection stay.
    const scroller = document.querySelector('#gridScroller');
    scroller.scrollTop = 900;
    // The virtual grid paints the rows scrolled to from the scroll event.
    scroller.dispatchEvent(new Event('scroll'));
    const scrollBefore = scroller.scrollTop;
    state.selected = new Set(['g-0020', 'g-0021']);
    updateCardSelectionStyles();
    marks = mark();
    const removed = probe.items.splice(probe.items.findIndex(item => item.id === 'g-0030'), 1);
    probe.items.splice(40, 0, { id: 'g-new', name: 'G 0040 new', ext: 'png', width: 100, height: 100, folders: ['mv-folder'], tags: [], modificationTime: 1 });
    Object.assign(probe.items.find(item => item.id === 'g-0050'), { name: 'G 0050 edited' });
    probe.queries.length = 0;
    probe.queryInvalidated({ reason: 'item-update', ids: ['g-0030', 'g-new', 'g-0050'], libraryPath: state.library.path });
    await wait(400);
    await until(() => !pane.loading, 'refreshed');
    await settle();
    out.refreshQueries = probe.queries.map(query => query.offset + '+' + query.limit);
    out.refreshCount = pane.items.length;
    out.refreshOrder = orderIds().join() === sortedItems().map(item => item.id).join() && paintedRun();
    out.refreshHasNew = orderIds().includes('g-new');
    out.refreshDropped = !orderIds().includes(removed[0].id);
    out.refreshKept = kept(marks);
    out.refreshCards = cards().length;
    out.refreshScroll = scroller.scrollTop === scrollBefore;
    out.refreshSelection = [...pane.selected].sort();
    out.refreshSelectedCards = cards().filter(node => node.classList.contains('selected')).map(node => node.dataset.id);
    out.refreshEdited = (card('g-0050') || revealItemCard(pane.id, 'g-0050')).querySelector('.card-name').textContent;
    scroller.scrollTop = scrollBefore;
    scroller.dispatchEvent(new Event('scroll'));

    // 9. New thumbnails for named items: no re-query, only those cards.
    marks = mark();
    probe.queries.length = 0;
    probe.queryInvalidated({ reason: 'thumbnail', libraryPath: state.library.path, thumbnailRevision: 77, thumbnailIds: ['g-0004'] });
    await settle();
    out.thumbQueries = probe.queries.length;
    out.thumbKept = kept(marks);
    out.thumbCards = cards().length;
    out.thumbSrc = card('g-0004').querySelector('img').getAttribute('src').endsWith('?v=77');
    return out;
  })()`);
  console.log('EAGLEMV_GRID_INCREMENTAL ' + JSON.stringify(result));
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
