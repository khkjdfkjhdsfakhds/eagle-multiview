'use strict';
// Public IPC handlers in the real main module, with Electron and networking
// disabled. Only the test's own temporary userData is accessible.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const ROOT = process.env.EAGLEMV_UI_SOURCE_ROOT || path.resolve(__dirname, '..');
function loadMain(root, { dialog = {}, clipboard = {}, BrowserWindow = { fromWebContents: () => null },
  ipcMain = { on() {}, handle() {} }, net, Menu } = {}) {
  const app = new EventEmitter();
  Object.assign(app, { getPath: () => root, setPath() {}, setName() {}, getName: () => 'Review fixture', requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {} });
  const electron = { app, dialog, clipboard, protocol: { registerSchemesAsPrivileged() {} }, BrowserWindow, ipcMain, net, Menu };
  const realRequire = createRequire(path.join(ROOT, 'main.js'));
  const context = { require: name => name === 'electron' ? electron : realRequire(name), module: { exports: {} }, __dirname: ROOT,
    process: { on() {}, platform: 'darwin', pid: process.pid, env: {} }, console, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, structuredClone, URL, Buffer, AbortController, AbortSignal };
  const expose = '\nmodule.exports = { setupIPC, rpcRegistry, invokeWebRPC, hub, client, decodeImageDataURL, copyFolderTree, planFolderCopy, resolveMediaURL, setTagColor, getTagColors, hydrateSupplementalItems, getSupplementalItemStore, ' +
    'setWebServer: value => { webServer = value; }, setWaitForImportedFile: value => { waitForImportedFile = value; }, ' +
    'addFakeWindow: value => windows.add(value), getQuitting: () => quitting, createWindow, ' +
    'setUpdater: value => { updater = value; }, setQuitting: value => { quitting = value; }, setupMenu, isTrustedSender, isMainPageURL, MAIN_PAGE_URL };';
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8') + expose, context, { filename: path.join(ROOT, 'main.js') });
  const result = context.module.exports;
  result.setupIPC();
  result.client.request = async () => { throw new Error('TEST BLOCKED UNMOCKED NETWORK'); };
  result.client.appInfo = async () => ({ version: 'fixture' });
  return { ...result, app };
}
module.exports = { loadMain };
