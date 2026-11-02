'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const touchUI = require('../src/touch-ui.js');

const fixture = ({ coarse = false, stored = null } = {}) => {
  const target = new EventTarget();
  const classes = new Set();
  const element = { classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) } };
  const data = new Map(stored ? [[touchUI.STORAGE_KEY, stored]] : []);
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const coarseQuery = Object.assign(new EventTarget(), { matches: coarse });
  const queue = [];
  const changes = [];
  const handle = touchUI.install({ target, element, storage, coarseQuery, defer: callback => queue.push(callback), onChange: active => changes.push(active) });
  const flush = () => { while (queue.length) queue.shift()(); };
  const pointer = (type, pointerType, extra = {}) => {
    const event = new Event(type);
    Object.assign(event, { pointerType, clientX: 0, clientY: 0, buttons: 0, ...extra });
    target.dispatchEvent(event);
  };
  return { target, classes, data, coarseQuery, handle, flush, pointer, changes, on: () => classes.has('touch-ui') };
};

test('a phone or tablet always has touch sizes; a mouse screen starts without', () => {
  assert.equal(fixture({ coarse: true }).on(), true);
  const desk = fixture();
  assert.equal(desk.on(), false);
  desk.pointer('pointermove', 'mouse', { clientX: 200 });
  desk.pointer('wheel', undefined);
  desk.flush();
  assert.equal(desk.on(), false, 'mouse input never turns it on');
});

test('a touch Mac grows under the finger after the tap, and shrinks back on the trackpad', () => {
  const mac = fixture();
  mac.pointer('pointerdown', 'touch');
  assert.equal(mac.on(), false, 'nothing moves between press and click');
  mac.pointer('pointerup', 'touch');
  assert.equal(mac.on(), false, 'still waiting for the click');
  mac.flush();
  assert.equal(mac.on(), true);
  assert.deepEqual(mac.changes, [true]);
  // A nudge of the trackpad is not enough; real travel is.
  mac.pointer('pointermove', 'mouse', { clientX: 0 });
  mac.pointer('pointermove', 'mouse', { clientX: 10 });
  mac.flush();
  assert.equal(mac.on(), true);
  // A held button (a drag) keeps the sizes until it lands.
  mac.pointer('pointermove', 'mouse', { clientX: 100, buttons: 1 });
  mac.flush();
  assert.equal(mac.on(), true);
  mac.pointer('pointermove', 'mouse', { clientX: 30 });
  mac.flush();
  assert.equal(mac.on(), false);
  // A touch scroll (cancelled pointer) counts as touch; a wheel goes back.
  mac.pointer('pointercancel', 'touch');
  mac.flush();
  assert.equal(mac.on(), true);
  mac.pointer('wheel', undefined);
  mac.flush();
  assert.equal(mac.on(), false);
  // A later touch supersedes a pending switch back.
  mac.pointer('pointerup', 'touch');
  mac.flush();
  mac.pointer('wheel', undefined);
  mac.pointer('pointerup', 'touch');
  mac.flush();
  assert.equal(mac.on(), true);
});

test('始终 / 关闭 override detection, persist, and reach other windows', () => {
  const desk = fixture();
  desk.handle.setMode('on');
  assert.equal(desk.on(), true);
  assert.equal(desk.data.get(touchUI.STORAGE_KEY), 'on');
  desk.handle.setMode('auto');
  assert.equal(desk.data.has(touchUI.STORAGE_KEY), false, 'automatic is the default and stores nothing');
  const phone = fixture({ coarse: true, stored: 'off' });
  assert.equal(phone.on(), false);
  phone.pointer('pointerup', 'touch');
  phone.flush();
  assert.equal(phone.on(), false, '关闭 ignores touches');
  assert.equal(fixture({ stored: 'nonsense' }).handle.mode, 'auto');
  const other = fixture();
  const event = new Event('storage');
  Object.assign(event, { key: touchUI.STORAGE_KEY, newValue: 'on' });
  other.target.dispatchEvent(event);
  assert.equal(other.on(), true);
  assert.equal(other.handle.mode, 'on');
});

test('the 显示 menu offers 触控尺寸 and ticks the window\'s setting', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
  assert.ok(main.includes("const MENU_TOUCH_SIZES = [['auto', '自动'], ['on', '始终'], ['off', '关闭']];"));
  assert.ok(main.includes("label: '触控尺寸'"));
  assert.ok(main.includes("check(`touch-size-${current.touchSize}`);"));
  assert.ok(renderer.includes("case 'touch-size':\n      touchUI.setMode(payload.mode);"));
  assert.ok(renderer.includes('touchSize: touchUI.mode'));
});

test('desktop touch sizes in a real renderer: hit areas, rows, and the automatic switch', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/touch-ui-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  assert.match(stdout, /TOUCH_UI_OK/);
});
