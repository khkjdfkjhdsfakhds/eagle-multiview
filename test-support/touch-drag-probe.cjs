'use strict';
// Real-renderer check of touch dragging, driven by real touch input (CDP): hold
// a card, keep the finger down and move. Covers reordering images and folder
// cards, filing into folder cards, the tree and another pane, and on a phone
// opening the folder drawer from the screen edge.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-touch-drag-'));
const MODE = process.env.EAGLEMV_TOUCH_DRAG_MODE || 'tablet';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1100, height: 760, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'touch-drag-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }] });
  // Resized after loading: touches never reach a hidden window created this narrow.
  if (MODE === 'phone') { win.setContentSize(390, 760); await wait(200); }
  const js = code => win.webContents.executeJavaScript(code);
  const assert = (value, message) => { if (!value) throw Error(message); };
  const touchEvent = (type, touchPoints) => dbg.sendCommand('Input.dispatchTouchEvent', { type, touchPoints });
  const down = point => touchEvent('touchStart', [point]);
  const move = point => touchEvent('touchMove', [point]);
  const up = () => touchEvent('touchEnd', []);
  const glide = async (from, to, steps = 6) => {
    for (let step = 1; step <= steps; step++) {
      await move({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps });
      await wait(16);
    }
  };
  const until = async (expression, label) => {
    for (let n = 0; n < 200; n++) {
      if (await js(expression)) return;
      await wait(20);
    }
    throw Error('timeout: ' + label);
  };
  // fx is where in the element to touch: 0 is its left edge, 1 its right.
  const spot = async (selector, fx = 0.5) => {
    const box = await js(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null; node.scrollIntoView({ block: 'nearest' }); const r = node.getBoundingClientRect(); return { x: r.left + r.width * ${fx}, y: r.top + r.height / 2 }; })()`);
    assert(box, 'no element ' + selector);
    return box;
  };
  // Long enough to pick a card up, short of its menu.
  const hold = async point => { await down(point); await wait(420); };
  const holdForMenu = async point => { await down(point); await wait(850); };
  const ghost = () => js(`Boolean(document.querySelector('.touch-drag-ghost'))`);
  const menuOpen = () => js(`!document.querySelector('#contextMenu').classList.contains('hidden')`);
  const reset = () => js(`hideContextMenu(); clearSelection(); document.querySelectorAll('[data-manual-drop]').length`);
  const mutationCount = () => js(`window.__itemDrag.mutations.length`);
  const orderCalls = () => js(`window.__uiTestCalls.filter(call => call.kind === 'manual-order').map(call => call.payload)`);
  const dragTo = async (selector, fx = 0.5, source) => {
    const from = await spot(source);
    await hold(from);
    await glide(from, await spot(selector, fx));
    await wait(40);
  };
  const expectFiled = async (before, id, folder, label) => {
    await until(`window.__itemDrag.mutations.length === ${before + 1}`, label);
    const payload = await js(`window.__itemDrag.mutations.at(-1)`);
    assert(payload.id === id && payload.add[0] === folder, label + ' payload ' + JSON.stringify(payload));
    await until(`!state.operationTracker.active().length`, label + ' finished');
  };

  await until(`state.connected && state.manualOrdersReady`, 'connect');
  await js(`(() => {
    const children = [
      { id: 'child-1', name: 'child one', children: [] },
      { id: 'child-2', name: 'child two', children: [] }
    ];
    state.library.folders = overlayFolder(state.library.folders, 'mv-folder', { children });
    navigate({ kind: 'folder', id: 'mv-folder' }, { skipDiscard: true });
  })()`);
  await until(`document.querySelectorAll('.item-card').length === 4 && document.querySelectorAll('.folder-card').length === 2 && !activePane().loading`, 'grid');
  const card = id => `.item-card[data-id="${id}"]`;
  const folderCard = id => `.folder-card[data-open-folder="${id}"]`;
  const treeRow = id => `#folderTree [data-folder-id="${id}"]`;

  if (MODE === 'phone') {
    // Hold at the left edge: the tab shows, the drawer opens, the row takes the drop.
    assert(await js(`document.body.classList.contains('compact-layout')`), 'phone layout not compact');
    const from = await spot(card('a-0'));
    await hold(from);
    const edge = { x: 14, y: from.y };
    await glide(from, edge);
    assert(await js(`getComputedStyle(document.querySelector('.touch-drag-edge')).display !== 'none'`), 'edge tab missing');
    await until(`state.openDrawer === 'sidebar'`, 'drawer did not open');
    await wait(280);
    // Out onto the backdrop closes it; back to the edge opens it again.
    await move({ x: 370, y: from.y });
    await until(`!state.openDrawer`, 'backdrop did not close the drawer');
    await glide({ x: 370, y: from.y }, edge, 3);
    await until(`state.openDrawer === 'sidebar'`, 'drawer did not reopen');
    await wait(280);
    const before = await mutationCount();
    await glide(edge, await spot(treeRow('eagle-folder')), 4);
    await wait(40);
    await up();
    await expectFiled(before, 'a-0', 'eagle-folder', 'drawer row drop');
    assert(!(await js(`state.openDrawer`)), 'drawer stayed open after the drop');
    assert(!(await ghost()), 'ghost left behind');
    assert(!(await js(`document.body.classList.contains('touch-dragging')`)), 'dragging class left behind');
    console.log('TOUCH_DRAG_OK');
    win.destroy(); app.quit();
    return;
  }

  // Picked up at the first stage: lit, selected nothing, no menu yet.
  let point = await spot(card('a-0'));
  await hold(point);
  assert(await js(`document.querySelector(${JSON.stringify(card('a-0'))}).classList.contains('touch-drag-armed')`), 'card not picked up');
  assert(!(await menuOpen()), 'menu opened at the pick-up stage');
  await up();
  await wait(60);
  assert(!(await js(`document.querySelector('.touch-drag-armed')`)), 'pick-up look left behind');
  assert(!(await menuOpen()), 'a slow tap opened the menu');
  await reset();

  // A hold without moving is still the long-press, and then no longer drags.
  await holdForMenu(point);
  assert(await menuOpen(), 'long-press menu missing');
  // Android cancels the touch if the browser's own long-press lands on our menu.
  assert((await js(`getComputedStyle(document.querySelector('#contextMenu')).pointerEvents`)) === 'none', 'the menu takes touches while the finger is down');
  await glide(point, { x: point.x + 120, y: point.y }, 4);
  await wait(40);
  assert(!(await ghost()), 'moving after the menu opened started a drag');
  assert(await menuOpen(), 'moving after the menu opened closed it');
  await up();
  await wait(60);
  assert((await js(`getComputedStyle(document.querySelector('#contextMenu')).pointerEvents`)) !== 'none', 'the menu stays untouchable after the finger lifts');
  // Running a row closes the menu, so this also shows lifting ran none.
  assert(await menuOpen(), 'the menu did not stay after the finger lifted');
  // A press inside the menu keeps it; a press anywhere else dismisses it.
  await wait(450);
  await down(await spot('#contextMenu .context-menu-row'));
  await wait(40);
  assert(await menuOpen(), 'a press inside the menu closed it');
  await touchEvent('touchCancel', []);
  await wait(60);
  for (const [label, selector] of [['image card', card('a-3')], ['folder tree', treeRow('eagle-folder')], ['search box', '#searchInput']]) {
    await js(`hideContextMenu(); clearSelection()`);
    await holdForMenu(point);
    await up();
    await wait(450);
    assert(await menuOpen(), 'menu did not open before tapping the ' + label);
    await down(await spot(selector));
    await wait(40);
    assert(!(await menuOpen()), 'pressing the ' + label + ' left the menu open');
    await up();
    await wait(450);
    await js(`document.activeElement?.blur(); navigate({ kind: 'folder', id: 'mv-folder' }, { skipDiscard: true })`);
    await until(`document.querySelector(${JSON.stringify(card('a-0'))}) && !activePane().loading`, 'back in the folder');
    point = await spot(card('a-0'));
  }
  await reset();

  // No hold: the finger scrolls, nothing drags.
  point = await spot(card('a-1'));
  await down(point);
  await glide(point, { x: point.x, y: point.y - 60 }, 3);
  assert(!(await ghost()), 'a quick swipe started a drag');
  await up();
  await wait(60);
  await reset();

  // Reorder: menu closes, marker on the half under the finger, one write.
  let calls = (await orderCalls()).length;
  await dragTo(card('a-2'), 0.8, card('a-0'));
  assert(await ghost(), 'no ghost while dragging');
  assert(!(await menuOpen()), 'menu stayed open during the drag');
  assert((await js(`document.querySelector(${JSON.stringify(card('a-2'))}).dataset.manualDrop`)) === 'horizontal-after', 'no insertion marker');
  await up();
  await until(`window.__uiTestCalls.filter(call => call.kind === 'manual-order').length === ${calls + 1}`, 'reorder');
  let payload = (await orderCalls()).at(-1);
  assert(payload.anchorId === 'a-2' && payload.position === 'after' && payload.ids.includes('a-0'), 'reorder payload ' + JSON.stringify(payload));
  assert(!(await ghost()), 'ghost left behind');
  assert(!(await js(`document.querySelector('[data-manual-drop]')`)), 'marker left behind');
  assert((await js(`touchLongPressActive`)) === false, 'long-press state left behind');
  if (MODE === 'desktop') {
    assert(!(await js(`window.__itemDrag.started`)), 'touch drag started a native session');
    console.log('TOUCH_DRAG_OK');
    win.destroy(); app.quit();
    return;
  }
  await wait(450);
  await reset();

  // Lifting back on the source writes nothing; a second finger cancels.
  calls = (await orderCalls()).length;
  point = await spot(card('a-0'));
  await hold(point);
  await glide(point, { x: point.x + 22, y: point.y }, 2);
  assert(await ghost(), 'no ghost for the short drag');
  await up();
  await wait(80);
  assert((await orderCalls()).length === calls, 'dropping on the source reordered');
  await wait(450);
  await reset();
  await hold(point);
  await glide(point, { x: point.x + 40, y: point.y }, 2);
  assert(await ghost(), 'no ghost before the second finger');
  await touchEvent('touchMove', [{ x: point.x + 60, y: point.y, id: 0 }, { x: point.x + 200, y: point.y, id: 1 }]);
  await wait(40);
  assert(!(await ghost()), 'second finger did not cancel');
  await up();
  await wait(450);
  await reset();

  // Image onto a folder card.
  let before = await mutationCount();
  await dragTo(folderCard('child-1'), 0.5, card('a-1'));
  await up();
  await expectFiled(before, 'a-1', 'child-1', 'folder card drop');
  await wait(450);
  await reset();

  // Folder card reorder: the card's outer quarter.
  calls = (await orderCalls()).length;
  await dragTo(folderCard('child-1'), 0.08, folderCard('child-2'));
  await up();
  await until(`window.__uiTestCalls.filter(call => call.kind === 'manual-order').length === ${calls + 1}`, 'folder card reorder');
  payload = (await orderCalls()).at(-1);
  assert(payload.kind === 'folders' && payload.anchorId === 'child-1' && payload.position === 'before', 'folder reorder payload ' + JSON.stringify(payload));
  await wait(450);
  await reset();

  // Image onto a tree row.
  before = await mutationCount();
  await dragTo(treeRow('eagle-folder'), 0.5, card('a-2'));
  await up();
  await expectFiled(before, 'a-2', 'eagle-folder', 'tree row drop');
  await wait(450);
  await reset();

  // Image onto the other pane.
  await js(`renderPaneLayout('vertical2', { refresh: false })`);
  await until(`document.querySelectorAll('#paneLayout > .content-pane').length === 2`, 'two panes');
  await js(`(async () => {
    const [paneA, paneB] = state.panes;
    paneA.currentView = { kind: 'folder', id: 'mv-folder' };
    paneB.currentView = { kind: 'folder', id: 'eagle-folder' };
    await refresh({ reset: true, paneId: paneA.id });
    await refresh({ reset: true, paneId: paneB.id });
  })()`);
  await until(`document.querySelector('.item-card[data-id="a-3"]') && document.querySelector('.item-card[data-id="b-1"]')`, 'pane items');
  const paneOf = id => js(`document.querySelector('.item-card[data-id="${id}"]').closest('.content-pane').dataset.paneId`);
  const sourcePane = await paneOf('a-3');
  const otherPane = await paneOf('b-1');
  before = await mutationCount();
  await dragTo(`.content-pane[data-pane-id="${otherPane}"] .item-card[data-id="b-1"]`, 0.2, `.content-pane[data-pane-id="${sourcePane}"] .item-card[data-id="a-3"]`);
  await up();
  await expectFiled(before, 'a-3', 'eagle-folder', 'other pane drop');
  console.log('TOUCH_DRAG_OK');
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
