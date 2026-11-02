'use strict';
// Real-renderer check for 触控尺寸 on a desktop window (a mouse is the primary
// pointer, as on the touchscreen MacBook Pro): no touch sizes until a touch
// lands, then the toolbar, heading, inspector and popovers measure at finger
// size, the grid lays out again, and trackpad travel switches back.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-touch-ui-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'inspector-refresh-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const assert = (value, message) => { if (!value) throw Error(message); };
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    state.currentView = { kind: 'folder', id: 'mv-folder' };
    await refresh({ reset: true });
    selectItem('i-0');
    await wait(200);
    const root = document.documentElement;
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    // Hit extent through the element's centre along one axis.
    const reach = (selector, axis) => {
      const element = document.querySelector(selector);
      const r = element.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      let total = 1;
      for (const sign of [-1, 1]) {
        for (let step = 1; step <= 30; step++) {
          const hit = document.elementFromPoint(axis === 'x' ? cx + sign * step : cx, axis === 'y' ? cy + sign * step : cy);
          if (!hit || !element.contains(hit)) break;
          total += 1;
        }
      }
      return total;
    };
    const touch = type => window.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', bubbles: true }));
    const mouseMove = x => window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', clientX: x, clientY: 300, bubbles: true }));

    assert(!root.classList.contains('touch-ui'), 'a mouse window starts with pointer sizes');
    assert(box('.folder-row').height === 26, 'Eagle-sized folder rows: ' + box('.folder-row').height);
    const cardBefore = document.querySelector('.asset-grid').getBoundingClientRect().height;

    touch('pointerdown');
    touch('pointerup');
    assert(!root.classList.contains('touch-ui'), 'nothing grows between the press and its click');
    await wait(50);
    assert(root.classList.contains('touch-ui'), 'a touch turns touch sizes on');
    await wait(60);
    assert(box('.folder-row').height === 46, 'finger-sized folder rows');
    assert(document.querySelector('.asset-grid').getBoundingClientRect().height > cardBefore, 'the grid laid out again with the taller meta line');
    assert(reach('#refreshAllPanesButton', 'y') >= 44, 'toolbar icon reaches 44px: ' + reach('#refreshAllPanesButton', 'y'));
    assert(reach('#filterButton', 'y') >= 44, 'filter button reaches 44px');
    assert(box('#backButton').width >= 42 && box('.view-mode-button').width >= 42, 'segmented buttons grow');
    assert(box('.search-box').height >= 44, 'search box is 44px');
    assert(box('#sidebarFilterInput').height >= 44, 'sidebar filter is 44px');
    assert(box('#sizeSlider').height >= 36, 'thumbnail slider is 36px tall');
    assert(box('.inspector-section-toggle').height >= 44, 'inspector section headers are 44px');
    assert(reach('.folder-chip-open', 'y') >= 32, 'the folder chip name answers its full height');
    assert(reach('.tag-chip button:not(.folder-chip-open)', 'y') >= 36, 'the chip remove button answers 36px');

    document.querySelector('.sort-select-button').click();
    await wait(60);
    assert(box('.sort-popover-option').height >= 44, 'sort options are 44px');
    assert(box('.sort-popover-item').height >= 44, 'sort switches are 44px');
    document.body.click();
    document.querySelector('#filterButton').click();
    await wait(60);
    assert(box('.filter-check-row').height >= 44, 'filter folder rows are 44px');
    assert(box('.filter-popover .filter-check').height >= 44, 'filter switches are 44px');
    assert(box('.color-filter-swatch').width >= 32, 'colour swatches are 32px');
    document.querySelector('#filterButton').click();
    openQuickSwitch();
    // Past its 70 ms scale-in.
    await wait(200);
    assert(Math.round(box('.quick-switch-row').height) === 44, 'quick switch rows are 44px');
    const rows = [...document.querySelectorAll('.quick-switch-row')].map(row => row.getBoundingClientRect().top);
    assert(rows.length > 1 && Math.round(rows[1] - rows[0]) === 46, 'quick switch rows are placed 46px apart: ' + rows.join(','));
    closeQuickSwitch();

    // A nudge of the trackpad keeps the sizes; real travel drops them.
    mouseMove(300); mouseMove(310);
    await wait(30);
    assert(root.classList.contains('touch-ui'), 'a nudge keeps touch sizes');
    mouseMove(340);
    await wait(30);
    assert(!root.classList.contains('touch-ui'), 'trackpad travel switches back');
    await wait(60);
    assert(box('.folder-row').height === 26, 'rows return to Eagle size');

    // 始终 from the menu holds through mouse input; 自动 releases it.
    touchUI.setMode('on');
    mouseMove(0); mouseMove(200);
    await wait(30);
    assert(root.classList.contains('touch-ui'), '始终 ignores the mouse');
    assert(localStorage.getItem('eaglemv.touchSize') === 'on', '始终 is remembered');
    touchUI.setMode('auto');
    assert(!root.classList.contains('touch-ui'), '自动 on a mouse window is pointer sizes');
  })()`);
  console.log('TOUCH_UI_OK');
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
