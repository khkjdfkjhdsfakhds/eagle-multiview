'use strict';
// Like Eagle's ng-model search box: an IME composition does not query until
// it ends; plain typing still queries after the debounce.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const userData = require('./temp-userdata.cjs').tempUserData('eaglemv-search-composition-');
app.setPath('userData', userData); app.setPath('cache', path.join(userData, 'cache'));

async function run() {
  await app.whenReady();
  const window = new BrowserWindow({
    show: false, width: 1200, height: 800,
    webPreferences: { sandbox: false, contextIsolation: false, nodeIntegration: false, preload: path.join(__dirname, 'folder-count-preload.cjs') }
  });
  await window.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await window.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < 150 && !window.state?.connected; i += 1) await wait(20);
    await wait(100);
    const searches = [];
    const query = window.eagleMV.query;
    window.eagleMV.query = async spec => { searches.push(String(spec.search || '')); return query(spec); };
    const input = $('#searchInput');
    const type = (value, composing) => {
      input.value = value;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: composing, data: value }));
    };
    const out = {};
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    type('m', true); type('ma', true); type('mao', true);
    await wait(400);
    out.duringComposition = { searches: [...searches], query: state.query.search };
    type('猫', true);
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '猫' }));
    await wait(400);
    out.afterCompositionEnd = { searches: [...searches], query: state.query.search };
    searches.length = 0;
    type('猫a', false);
    await wait(400);
    out.plainTyping = { searches: [...searches], query: state.query.search };
    searches.length = 0;
    const annotation = $('#annotationFilter');
    annotation.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    annotation.value = 'zhu';
    annotation.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    await wait(400);
    out.annotationDuring = { searches: searches.length, query: state.query.annotation || '' };
    annotation.value = '注';
    annotation.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '注' }));
    await wait(400);
    out.annotationAfter = { searches: searches.length, query: state.query.annotation || '' };
    return out;
  })()`);
  console.log(`EAGLEMV_SEARCH_COMPOSITION ${JSON.stringify(result)}`);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
