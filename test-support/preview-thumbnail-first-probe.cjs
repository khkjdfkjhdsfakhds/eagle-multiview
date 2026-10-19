'use strict';
// Eagle's forceFitImageSize: the preview opens on the thumbnail laid out at
// the original's size; the decoded original then replaces it in place.
const { app, BrowserWindow, nativeImage, protocol } = require('electron');
const path = require('node:path');
const userData = require('./temp-userdata.cjs').tempUserData('eaglemv-preview-thumb-');
app.setPath('userData', userData); app.setPath('cache', path.join(userData, 'cache'));
protocol.registerSchemesAsPrivileged([{ scheme: 'eaglemv', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

const ORIGINAL_DELAY = 400;
const png = (width, height) => nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, 0x80), { width, height }).toPNG();
const sizes = { small: [400, 300], large: [2400, 1600], nothumb: [400, 300], broken: [400, 300], rotated: [400, 300], late: [400, 300] };
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

async function run() {
  await app.whenReady();
  const originals = {};
  for (const [id, [width, height]] of Object.entries(sizes)) originals[id] = png(width, height);
  const thumbnail = png(40, 30);
  protocol.handle('eaglemv', async request => {
    const url = new URL(request.url);
    const kind = url.hostname;
    const id = url.pathname.slice(1);
    if (kind === 'thumb') {
      if (id === 'nothumb') return new Response('', { status: 404 });
      return new Response(thumbnail, { headers: { 'content-type': 'image/png' } });
    }
    await new Promise(resolve => setTimeout(resolve, ORIGINAL_DELAY));
    if (id === 'broken') return new Response('', { status: 404 });
    if (id === 'anim') return new Response(gif, { headers: { 'content-type': 'image/gif' } });
    return new Response(originals[id], { headers: { 'content-type': 'image/png' } });
  });
  const window = new BrowserWindow({
    show: false, width: 1200, height: 800,
    webPreferences: { sandbox: false, contextIsolation: false, nodeIntegration: false, preload: path.join(__dirname, 'preview-thumbnail-first-preload.cjs') }
  });
  await window.loadFile(path.join(process.env.EAGLEMV_TEST_SOURCE_ROOT || path.resolve(__dirname, '..'), 'src/index.html'));
  const result = await window.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (predicate, ms = 3000) => { for (let t = 0; t < ms; t += 20) { if (predicate()) return true; await wait(20); } return false; };
    await until(() => window.state?.connected && document.querySelector('.content-pane .item-card'));
    const media = () => document.querySelector('.content-pane #modalMedia');
    const img = () => media().querySelector('img');
    const shot = () => {
      const image = img();
      if (!image) return { text: media().textContent.trim() };
      const box = image.getBoundingClientRect();
      return { src: image.getAttribute('src'), pending: Boolean(image.dataset.previewOriginal), width: Math.round(box.width), height: Math.round(box.height), preview: image.classList.contains('preview-image') };
    };
    const room = () => { const box = media().getBoundingClientRect(); return { width: Math.round(box.width), height: Math.round(box.height) }; };
    const out = {};
    const settle = () => until(() => img() && !img().dataset.previewOriginal && img().complete && img().naturalWidth > 0);

    // The moment the original takes over: already decoded, same box.
    const swaps = [];
    const watch = new MutationObserver(() => {
      const image = img();
      if (!image || !image.getAttribute('src').includes('original')) return;
      const box = image.getBoundingClientRect();
      swaps.push({ id: image.getAttribute('src').split('/').pop(), naturalWidth: image.naturalWidth, width: Math.round(box.width), height: Math.round(box.height) });
    });
    watch.observe(media(), { subtree: true, attributes: true, attributeFilter: ['src'] });

    openPreview('large');
    await wait(120);
    out.largeEarly = shot();
    out.room = room();
    setPreviewZoom('actual');
    out.largeActualEarly = shot();
    setPreviewZoom('fit');
    await settle();
    out.largeLate = shot();

    openPreview('small');
    await wait(120);
    out.smallEarly = shot();
    await settle();
    out.smallLate = shot();

    openPreview('nothumb');
    await wait(120);
    out.nothumbEarly = shot();
    await settle();
    out.nothumbLate = shot();

    openPreview('broken');
    await until(() => !img());
    out.brokenLate = shot();

    openPreview('anim');
    await wait(60);
    out.anim = shot();
    openPreview('rotated');
    await wait(60);
    out.rotated = shot();

    // Switching away before the original arrives leaves the next preview alone.
    openPreview('late');
    await wait(60);
    out.lateEarly = shot();
    openPreview('small');
    await wait(${ORIGINAL_DELAY} + 300);
    out.switched = shot();
    watch.disconnect();
    out.swaps = swaps;
    return out;
  })()`);
  console.log(`EAGLEMV_PREVIEW_THUMB ${JSON.stringify(result)}`);
}

run().catch(error => { console.error(error.stack || error); process.exitCode = 1; }).finally(() => app.quit());
