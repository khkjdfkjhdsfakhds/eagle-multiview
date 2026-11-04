'use strict';
// Real-renderer check, tablet web client under touch emulation: the toolbar's
// sidebar/inspector toggles look on only while their panel is shown. A tap
// leaves :hover on the tapped button (Android keeps it until the next tap
// elsewhere), so a hidden panel's button must not keep a highlight from that,
// and its icon (an <img>, which ignores `color`) dims like the off state.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', require('./temp-userdata.cjs').tempUserData('eaglemv-panel-toggle-touch-'));
(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1100, height: 760, useContentSize: true, webPreferences: {
    sandbox: false, contextIsolation: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'web-mobile-preload.cjs')
  } });
  await win.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }] });
  await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    await wait(300);
  })()`);
  const look = () => win.webContents.executeJavaScript(`(() => {
    const read = id => {
      const button = document.getElementById(id);
      const r = button.getBoundingClientRect();
      return { active: button.classList.contains('active'), hover: button.matches(':hover'),
        bg: getComputedStyle(button).backgroundColor,
        icon: Number(getComputedStyle(button.querySelector('img')).opacity),
        x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    return { compact: document.body.classList.contains('compact-layout'), hoverNone: matchMedia('(hover: none)').matches,
      sidebar: read('toggleSidebarButton'), inspector: read('toggleInspectorButton') };
  })()`);
  const tap = async ({ x, y }) => {
    await dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await dbg.sendCommand('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await new Promise(resolve => setTimeout(resolve, 250));
  };
  const transparent = bg => /rgba\(0, 0, 0, 0\)|transparent/.test(bg);
  let s = await look();
  if (s.compact || !s.hoverNone) throw Error('setup: ' + JSON.stringify(s));
  if (!s.sidebar.active || !s.inspector.active) throw Error('panels should start shown: ' + JSON.stringify(s));
  const onIcon = s.inspector.icon;
  // Hide both panels by tapping their buttons, inspector last (as in the report).
  // The toolbar slides when a panel hides, so read positions before each tap.
  await tap(s.sidebar);
  await new Promise(resolve => setTimeout(resolve, 400));
  await tap((await look()).inspector);
  await new Promise(resolve => setTimeout(resolve, 400));
  s = await look();
  console.log('AFTER_HIDE', JSON.stringify(s));
  const problems = [];
  for (const key of ['sidebar', 'inspector']) {
    const b = s[key];
    if (b.active) problems.push(key + ' still active');
    if (!transparent(b.bg)) problems.push(key + ' off but highlighted ' + b.bg + (b.hover ? ' (sticky :hover)' : ''));
    if (!(b.icon < onIcon - 0.2)) problems.push(key + ' off icon not dimmed: ' + b.icon + ' vs on ' + onIcon);
  }
  // Show the inspector again: it lights up even though it is the hovered one.
  await tap(s.inspector);
  await new Promise(resolve => setTimeout(resolve, 400));
  s = await look();
  if (!s.inspector.active || transparent(s.inspector.bg) || s.inspector.icon !== onIcon) problems.push('inspector on look wrong: ' + JSON.stringify(s.inspector));
  if (problems.length) throw Error(problems.join(' | '));
  console.log('PANEL_TOGGLE_TOUCH_OK');
  win.destroy(); app.quit();
})().catch(error => { console.error(error.stack || error); app.exit(1); });
