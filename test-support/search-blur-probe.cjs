'use strict';
// Clicking the blank grid after typing in the search box (or the sidebar
// filter) moves focus off the field, like Eagle's content click.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const profile = require('./temp-userdata.cjs').tempUserData('eaglemv-search-blur-');
app.setPath('userData', profile);
app.on('will-quit', () => fs.rmSync(profile, { recursive: true, force: true }));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'folder-count-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_UI_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const js = code => win.webContents.executeJavaScript(code);
  const settle = () => js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Real input events, so default focus handling and preventDefault apply.
  const click = async ({ x, y }) => {
    win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    await settle();
  };
  const typeText = async text => {
    for (const ch of text) win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
    await settle();
  };
  const active = () => js(`document.activeElement?.id || document.activeElement?.tagName || null`);
  const value = id => js(`document.getElementById(${JSON.stringify(id)}).value`);
  win.webContents.focus();
  await js(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    await wait(150);
  })()`);
  const point = selector => js(`(() => {
    const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  })()`);
  const blankPoint = () => js(`(() => {
    const scroller = document.querySelector('#gridScroller');
    const box = scroller.getBoundingClientRect();
    for (let y = box.bottom - 12; y > box.top + 8; y -= 12) {
      for (let x = box.left + 12; x < box.right - 24; x += 24) {
        const hit = document.elementFromPoint(x, y);
        if (hit && scroller.contains(hit) && !hit.closest('.item-card, .folder-card, button, input, select, textarea, a')) return { x: Math.round(x), y: Math.round(y) };
      }
    }
    return null;
  })()`);
  const report = {};
  for (const [label, id, text] of [['emptySearch', 'searchInput', ''], ['typedSearch', 'searchInput', 'ab'], ['sidebarFilter', 'sidebarFilterInput', 'zz']]) {
    await click(await point('#' + id));
    const focused = await active();
    await typeText(text);
    await wait(600);
    const blank = await blankPoint();
    if (!blank) throw Error(label + ': no blank grid area');
    await click(blank);
    const after = await active();
    // Keys pressed after the click no longer land in the field.
    await typeText('x');
    report[label] = { focused, after, value: await value(id) };
    await js(`(() => { const input = document.getElementById(${JSON.stringify(id)}); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur(); })()`);
    await wait(600);
  }
  console.log('SEARCH_BLUR_RESULT ' + JSON.stringify(report));
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
