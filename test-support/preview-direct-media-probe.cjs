'use strict';
// The desktop preview plays video/audio from its file:// URL, as Eagle does,
// and falls back to the eaglemv: stream when there is no usable path.
const { app, BrowserWindow, protocol } = require('electron');
const fs = require('node:fs'); const path = require('node:path');
const { pathToFileURL } = require('node:url');
const userData = require('./temp-userdata.cjs').tempUserData('eaglemv-direct-media-');
app.setPath('userData', userData); app.setPath('cache', path.join(userData, 'cache'));
protocol.registerSchemesAsPrivileged([{ scheme: 'eaglemv', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

// One second of 8 kHz mono silence.
function wav() {
  const samples = 8000;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + samples * 2, 4); buffer.write('WAVE', 8);
  buffer.write('fmt ', 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

async function run() {
  await app.whenReady();
  const audio = wav();
  const dir = path.join(userData, 'media #1');
  fs.mkdirSync(dir, { recursive: true });
  const files = {};
  for (const id of ['direct', 'slow', 'next']) {
    const file = path.join(dir, `${id} 音频.wav`);
    fs.writeFileSync(file, audio);
    files[id] = pathToFileURL(file).toString();
  }
  files.missing = pathToFileURL(path.join(dir, 'gone.wav')).toString();
  const streamed = [];
  protocol.handle('eaglemv', request => {
    const url = new URL(request.url);
    streamed.push(`${url.hostname}/${url.pathname.slice(1)}`);
    return new Response(audio, { headers: { 'content-type': 'audio/wav' } });
  });
  const window = new BrowserWindow({
    show: false, width: 1200, height: 800,
    webPreferences: { sandbox: false, contextIsolation: false, nodeIntegration: false, preload: path.join(__dirname, 'preview-direct-media-preload.cjs'), additionalArguments: [`--eaglemv-test-files=${JSON.stringify(files)}`] }
  });
  await window.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await window.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (predicate, ms = 3000) => { for (let t = 0; t < ms; t += 20) { if (predicate()) return true; await wait(20); } return false; };
    await until(() => window.state?.connected && document.querySelector('.content-pane .item-card'));
    const media = () => document.querySelector('.content-pane #modalMedia audio');
    const shot = () => ({ src: media()?.getAttribute('src') || null, ready: media()?.readyState || 0, error: media()?.error?.code || null });
    const out = {};
    openPreview('direct');
    await until(() => media()?.readyState >= 1);
    out.direct = shot();
    openPreview('nopath');
    await until(() => media()?.readyState >= 1);
    out.nopath = shot();
    openPreview('missing');
    await until(() => media()?.getAttribute('src')?.startsWith('eaglemv:') && media().readyState >= 1);
    out.missing = shot();
    openPreview('slow');
    await wait(30);
    openPreview('next');
    await wait(500);
    out.switched = shot();
    out.fileURLCalls = window.__fileURLCalls;
    return out;
  })()`);
  result.files = files;
  result.streamed = streamed;
  console.log(`EAGLEMV_DIRECT_MEDIA ${JSON.stringify(result)}`);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
