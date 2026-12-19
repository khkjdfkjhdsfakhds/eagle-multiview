'use strict';

const { app, BrowserWindow, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const profile = require('./temp-userdata.cjs').tempUserData('eaglemv-metadata-model-');

app.setPath('userData', profile);
protocol.registerSchemesAsPrivileged([
  { scheme: 'eaglemv', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
]);
app.on('will-quit', () => fs.rmSync(profile, { recursive: true, force: true }));

(async () => {
  await app.whenReady();
  let naiStealthFixture = '';
  let naiNoSourceStealthFixture = '';
  let plainPngFixture = '';
  let swarmRgbStealthFixture = '';
  protocol.handle('eaglemv', request => {
    const pathname = new URL(request.url).pathname;
    const isSwarm = pathname.includes('swarm-rgb');
    const isNoSource = pathname.includes('nai-no-source');
    const isPlain = pathname.includes('plain-no-stealth');
    const url = isSwarm ? swarmRgbStealthFixture
      : isNoSource ? naiNoSourceStealthFixture
        : isPlain ? plainPngFixture
          : naiStealthFixture;
    const mime = (isSwarm || isNoSource || isPlain) ? 'image/png' : 'image/webp';
    return new Response(Buffer.from(url.split(',')[1], 'base64'), {
      headers: { 'Content-Type': mime, 'Access-Control-Allow-Origin': '*' }
    });
  });

  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 820,
    webPreferences: {
      sandbox: false,
      contextIsolation: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'renderer-ui-preload.cjs')
    }
  });
  const root = process.env.EAGLEMV_UI_SOURCE_ROOT || path.resolve(__dirname, '..');
  await win.loadFile(path.join(root, 'src/index.html'));

  const naiPayload = zlib.gzipSync(Buffer.from(JSON.stringify({
    Software: 'NovelAI',
    Source: 'NovelAI Diffusion V5 0ADF9AB7',
    Description: 'stealth castle',
    Comment: JSON.stringify({ uc: 'blurry', steps: 28, seed: 42 })
  })));
  const naiLength = Buffer.alloc(4);
  naiLength.writeUInt32BE(naiPayload.length * 8);
  const naiEncoded = Buffer.concat([Buffer.from('stealth_pngcomp'), naiLength, naiPayload]);
  naiStealthFixture = await win.webContents.executeJavaScript(`(() => {
    const bytes = ${JSON.stringify([...naiEncoded])};
    const canvas = document.createElement('canvas'); canvas.width = 96; canvas.height = 96;
    const ctx = canvas.getContext('2d'); const pixels = ctx.createImageData(96, 96);
    pixels.data.fill(255);
    bytes.forEach((byte, index) => {
      for (let bit = 0; bit < 8; bit++) {
        const n = index * 8 + bit, x = Math.floor(n / 96), y = n % 96;
        pixels.data[(y * 96 + x) * 4 + 3] = 254 | ((byte >> (7 - bit)) & 1);
      }
    });
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/webp', 0.9);
  })()`);

  const naiNoSourcePayload = zlib.gzipSync(Buffer.from(JSON.stringify({
    Software: 'NovelAI',
    Description: 'stealth garden, sunrise',
    Comment: JSON.stringify({ uc: 'bad anatomy', steps: 28, seed: 77 })
  })));
  const naiNoSourceLen = Buffer.alloc(4);
  naiNoSourceLen.writeUInt32BE(naiNoSourcePayload.length * 8);
  const naiNoSourceEncoded = Buffer.concat([Buffer.from('stealth_pngcomp'), naiNoSourceLen, naiNoSourcePayload]);
  naiNoSourceStealthFixture = await win.webContents.executeJavaScript(`(() => {
    const bytes = ${JSON.stringify([...naiNoSourceEncoded])};
    const canvas = document.createElement('canvas'); canvas.width = 96; canvas.height = 96;
    const ctx = canvas.getContext('2d'); const pixels = ctx.createImageData(96, 96);
    pixels.data.fill(255);
    bytes.forEach((byte, index) => {
      for (let bit = 0; bit < 8; bit++) {
        const n = index * 8 + bit, x = Math.floor(n / 96), y = n % 96;
        pixels.data[(y * 96 + x) * 4 + 3] = 254 | ((byte >> (7 - bit)) & 1);
      }
    });
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/png');
  })()`);
  plainPngFixture = await win.webContents.executeJavaScript(`(() => {
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 32;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#abcdef'; ctx.fillRect(0, 0, 32, 32);
    return canvas.toDataURL('image/png');
  })()`);

  const swarmText = JSON.stringify({
    sui_image_params: {
      prompt: 'rgb swarm girl',
      negativeprompt: 'bad hands',
      steps: 22,
      sampler: 'euler',
      model: 'checkpoints/flux/flux1-dev.safetensors'
    }
  });
  const swarmLength = Buffer.alloc(4);
  swarmLength.writeUInt32BE(Buffer.byteLength(swarmText) * 8);
  const swarmEncoded = Buffer.concat([Buffer.from('stealth_rgbinfo'), swarmLength, Buffer.from(swarmText)]);
  swarmRgbStealthFixture = await win.webContents.executeJavaScript(`(() => {
    const bytes = ${JSON.stringify([...swarmEncoded])}, width = 300, height = 20;
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d'); const pixels = ctx.createImageData(width, height);
    pixels.data.fill(255);
    bytes.forEach((byte, index) => {
      for (let bit = 0; bit < 8; bit++) {
        const n = index * 8 + bit, pixel = Math.floor(n / 3), x = Math.floor(pixel / height), y = pixel % height;
        pixels.data[(y * width + x) * 4 + n % 3] = 254 | ((byte >> (7 - bit)) & 1);
      }
    });
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/png');
  })()`);

  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let n = 0; n < 150 && !state.connected; n++) await wait(20);
    await wait(100);
    const assert = (value, message) => { if (!value) throw Error(message); };

    // Slice 1: Browser script load order exposes EagleMVAIModelMetadata before EagleMVNovelAIMetadata.
    assert(typeof window.EagleMVAIModelMetadata?.normalizeParamsWithModel === 'function', 'window.EagleMVAIModelMetadata must load in src/index.html');
    assert(typeof window.EagleMVAIModelMetadata?.orderedParamEntries === 'function', 'window.EagleMVAIModelMetadata.orderedParamEntries must be exposed');
    assert(typeof window.EagleMVAIModelMetadata?.truncateModelName === 'function', 'window.EagleMVAIModelMetadata.truncateModelName must be exposed');
    const naiBundle = JSON.stringify({
      Software: 'NovelAI',
      Source: 'NovelAI Diffusion V5 0ADF9AB7',
      Description: '1girl, sunset',
      Comment: JSON.stringify({ uc: 'lowres', steps: 28, seed: 42 })
    });
    const naiParsed = window.EagleMVNovelAIMetadata.parseStealthText(naiBundle);
    assert(naiParsed && naiParsed.model === 'NovelAI Diffusion V5 0ADF9AB7', 'stealth NAI model missing: ' + JSON.stringify(naiParsed));
    assert(naiParsed.modelFamily === 'NAI V5 Full', 'stealth NAI modelFamily mismatch: ' + JSON.stringify(naiParsed));
    assert(JSON.stringify(Object.keys(naiParsed.params).slice(0, 2)) === JSON.stringify(['Model', 'Model family']), 'stealth NAI params must put Model and Model family first');

    const swarmText = JSON.stringify({
      sui_image_params: {
        prompt: '1girl, garden',
        negativeprompt: 'blurry',
        steps: 24,
        sampler: 'euler',
        model: 'checkpoints/sdxl/animagineXL_v31.safetensors'
      }
    });
    const swarmParsed = window.EagleMVNovelAIMetadata.parseStealthText(swarmText);
    assert(swarmParsed && swarmParsed.model === 'animagineXL_v31', 'stealth SwarmUI model mismatch: ' + JSON.stringify(swarmParsed));
    assert(swarmParsed.modelFamily === 'Animagine XL', 'stealth SwarmUI modelFamily mismatch: ' + JSON.stringify(swarmParsed));
    assert(JSON.stringify(Object.keys(swarmParsed.params).slice(0, 2)) === JSON.stringify(['Model', 'Model family']), 'stealth SwarmUI params order mismatch');

    const a1111Text = '1girl, cafe\\nNegative prompt: blurry\\nSteps: 20, Sampler: Euler a, CFG scale: 7, Model: illustrious/oneObsession_v19.safetensors';
    const a1111Parsed = window.EagleMVNovelAIMetadata.parseStealthText(a1111Text);
    assert(a1111Parsed && a1111Parsed.model === 'oneObsession_v19', 'stealth A1111 model mismatch: ' + JSON.stringify(a1111Parsed));
    assert(a1111Parsed.modelFamily === 'Illustrious', 'stealth A1111 modelFamily mismatch: ' + JSON.stringify(a1111Parsed));
    assert(JSON.stringify(Object.keys(a1111Parsed.params).slice(0, 2)) === JSON.stringify(['Model', 'Model family']), 'stealth A1111 params order mismatch');

    // Slice 2: Inspector params ordering, deduplication, omission rules, and strict UI contract.
    const section = document.querySelector('#generationMetadataSection');
    const panel = document.querySelector('#generationMetadata');
    const paramRows = () => [...panel.querySelectorAll('.metadata-params dt')].map(dt => [dt.textContent, dt.nextElementSibling?.textContent]);

    // 2a) Model placed last in params (A1111 style) moves to 1st, Model family to 2nd.
    renderGenerationMetadata({
      format: 'Automatic1111 / FORGE',
      positive: '1girl, cityscape',
      negative: 'lowres',
      characters: [{ index: 1, positive: 'red scarf' }],
      params: { Steps: '28', Sampler: 'Euler a', 'CFG scale': '7', Model: 'animagineXL_v31', 'Model family': 'Animagine XL' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'animagineXL_v31'],
      ['Model family', 'Animagine XL'],
      ['Steps', '28'],
      ['Sampler', 'Euler a'],
      ['CFG scale', '7']
    ]), 'A1111 Model-last rows mismatch: ' + JSON.stringify(paramRows()));

    // Strict UI contract: no top model bar/pill and prompt headings stay unchanged.
    assert(section.children.length === 3, 'unexpected extra children in #generationMetadataSection: ' + section.children.length);
    const headingChildren = [...section.querySelector('.generation-metadata-heading').children].map(el => el.tagName + '#' + (el.id || ''));
    assert(JSON.stringify(headingChildren) === JSON.stringify(['H3#', 'SPAN#generationMetadataFormat']), 'heading altered: ' + JSON.stringify(headingChildren));
    assert(!section.querySelector('.model-pill, .model-bar, .metadata-model-bar, [data-model-pill]'), 'top model pill/bar must not exist');
    const promptHeadings = [...panel.querySelectorAll('.metadata-block-heading .metadata-label')].map(el => el.textContent);
    assert(JSON.stringify(promptHeadings) === JSON.stringify(['正向提示词', '角色 1 提示词', '负向提示词']), 'prompt headings altered: ' + JSON.stringify(promptHeadings));

    // 2b) Only top-level metadata.model / metadata.modelFamily set (outside params), even with empty params.
    renderGenerationMetadata({
      format: 'ComfyUI',
      positive: '1girl',
      negative: 'bad',
      model: 'qwen_image_21_bf16',
      modelFamily: 'Qwen Image 2.1',
      params: { Steps: '20', Sampler: 'euler' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'qwen_image_21_bf16'],
      ['Model family', 'Qwen Image 2.1'],
      ['Steps', '20'],
      ['Sampler', 'euler']
    ]), 'top-level model/modelFamily mismatch: ' + JSON.stringify(paramRows()));

    renderGenerationMetadata({
      format: 'ComfyUI',
      positive: '1girl',
      model: 'flux1-dev',
      modelFamily: 'FLUX'
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'flux1-dev'],
      ['Model family', 'FLUX']
    ]), 'top-level model with omitted params mismatch: ' + JSON.stringify(paramRows()));

    // 2c) Case-insensitive deduplication of model / model family keys.
    renderGenerationMetadata({
      format: 'Automatic1111 / FORGE',
      positive: '1girl',
      params: { model: 'dupLower', Steps: '20', Model: 'primaryModel', 'model family': 'SDXL' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'primaryModel'],
      ['Model family', 'SDXL'],
      ['Steps', '20']
    ]), 'case-insensitive dedup mismatch: ' + JSON.stringify(paramRows()));

    renderGenerationMetadata({
      format: 'Automatic1111 / FORGE',
      positive: '1girl',
      params: { Steps: '18', model: 'lowerOnly', 'model family': 'Pony' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'lowerOnly'],
      ['Model family', 'Pony'],
      ['Steps', '18']
    ]), 'lowercase model/family dedup mismatch: ' + JSON.stringify(paramRows()));

    // 2d) Omit Model family when empty or equal to Model.
    renderGenerationMetadata({
      format: 'NovelAI',
      positive: '1girl',
      model: 'NovelAI Diffusion V5',
      modelFamily: '',
      params: { Steps: '28' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'NovelAI Diffusion V5'],
      ['Steps', '28']
    ]), 'empty Model family should be omitted: ' + JSON.stringify(paramRows()));

    renderGenerationMetadata({
      format: 'NovelAI',
      positive: '1girl',
      model: 'NovelAI（未知型号）',
      modelFamily: 'NovelAI（未知型号）',
      params: { Steps: '28' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'NovelAI（未知型号）'],
      ['Steps', '28']
    ]), 'identical Model family should be omitted: ' + JSON.stringify(paramRows()));

    renderGenerationMetadata({
      format: 'Automatic1111 / FORGE',
      positive: '1girl',
      params: { Steps: '20', Model: 'SDXL', 'Model family': 'SDXL' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'SDXL'],
      ['Steps', '20']
    ]), 'identical params Model family should be omitted: ' + JSON.stringify(paramRows()));

    // 2e) Fallback behavior when window.EagleMVAIModelMetadata is unavailable.
    const savedModelApi = window.EagleMVAIModelMetadata;
    try {
      window.EagleMVAIModelMetadata = null;
      const fallbackEntries = orderedMetadataParams({
        model: 'fallback_ckpt',
        modelFamily: 'SDXL',
        params: { Steps: '20', model: 'old', 'model family': 'Other' }
      });
      assert(JSON.stringify(fallbackEntries) === JSON.stringify([
        ['Model', 'fallback_ckpt'],
        ['Model family', 'SDXL'],
        ['Steps', '20']
      ]), 'fallback orderedMetadataParams mismatch: ' + JSON.stringify(fallbackEntries));
    } finally {
      window.EagleMVAIModelMetadata = savedModelApi;
    }

    // 2f) Numeric keys cannot jump ahead of Model, and model strings are HTML-escaped.
    renderGenerationMetadata({
      format: 'ComfyUI',
      positive: '1girl',
      model: 'bad<img src=x>model',
      modelFamily: 'SDXL',
      params: { '1': 'firstNumeric', Steps: '28' }
    });
    assert(JSON.stringify(paramRows()) === JSON.stringify([
      ['Model', 'bad<img src=x>model'],
      ['Model family', 'SDXL'],
      ['1', 'firstNumeric'],
      ['Steps', '28']
    ]), 'numeric key or escaped model rows mismatch: ' + JSON.stringify(paramRows()));
    assert(!panel.querySelector('.metadata-params img'), 'model name must be HTML-escaped');

    // Slice 3: End-to-end stealth load via loadGenerationMetadata, narrow 240px & zoom layout, and switch clearing.
    window.eagleMV.mediaURL = (kind, id) => 'eaglemv://' + kind + '/' + id;
    window.eagleMV.readMetadata = async () => ({ metadata: null });

    const naiItem = { id: 'nai-alpha', ext: 'webp', size: 101 };
    state.items = [naiItem]; state.itemMap = new Map([[naiItem.id, naiItem]]); state.selected = new Set([naiItem.id]);
    await loadGenerationMetadata(naiItem);
    assert(JSON.stringify(paramRows().slice(0, 2)) === JSON.stringify([
      ['Model', 'NovelAI Diffusion V5 0ADF9AB7'],
      ['Model family', 'NAI V5 Full']
    ]), 'loaded NAI stealth panel rows mismatch: ' + JSON.stringify(paramRows()));

    const swarmItem = { id: 'swarm-rgb', ext: 'png', size: 202 };
    state.items.push(swarmItem); state.itemMap.set(swarmItem.id, swarmItem); state.selected = new Set([swarmItem.id]);
    await loadGenerationMetadata(swarmItem);
    assert(JSON.stringify(paramRows().slice(0, 2)) === JSON.stringify([
      ['Model', 'flux1-dev'],
      ['Model family', 'FLUX']
    ]), 'loaded SwarmUI stealth panel rows mismatch: ' + JSON.stringify(paramRows()));

    // Bug 1: Public partial (model-only) NovelAI metadata still runs stealth inspection, merges public model, and caches stealth-only.
    const inspectOrig = window.EagleMVStealthMetadata.inspectImage;
    let inspectCalls = 0;
    window.EagleMVStealthMetadata.inspectImage = async (...args) => {
      inspectCalls += 1;
      return inspectOrig(...args);
    };
    try {
      const partialPng = { id: 'nai-no-source', ext: 'png', size: 505 };
      const partialWebp = { id: 'nai-alpha', ext: 'webp', size: 506 };
      const plainPartial = { id: 'plain-no-stealth', ext: 'png', size: 507 };
      state.items.push(partialPng, partialWebp, plainPartial);
      state.itemMap.set(partialPng.id, partialPng);
      state.itemMap.set(partialWebp.id, partialWebp);
      state.itemMap.set(plainPartial.id, plainPartial);

      const publicPartial = {
        format: 'NovelAI',
        positive: '',
        negative: '',
        characters: [],
        params: { Model: 'NovelAI Diffusion V5 0ADF9AB7', 'Model family': 'NAI V5 Full' },
        loras: [],
        workflow: null,
        model: 'NovelAI Diffusion V5 0ADF9AB7',
        modelFamily: 'NAI V5 Full',
        partial: true
      };
      window.eagleMV.readMetadata = async () => ({ metadata: publicPartial });
      state.selected = new Set([partialPng.id]);
      inspectCalls = 0;
      await loadGenerationMetadata(partialPng);
      assert(inspectCalls === 1, 'partial PNG should inspect stealth once, saw ' + inspectCalls);
      const positiveText = panel.querySelector('[data-metadata-copy="positive"]')?.closest('.metadata-block')?.querySelector('.metadata-text')?.textContent || '';
      const negativeText = panel.querySelector('[data-metadata-copy="negative"]')?.closest('.metadata-block')?.querySelector('.metadata-text')?.textContent || '';
      assert(positiveText === 'stealth garden, sunrise', 'partial PNG stealth positive mismatch: ' + positiveText);
      assert(negativeText === 'bad anatomy', 'partial PNG stealth negative mismatch: ' + negativeText);
      assert(JSON.stringify(paramRows().slice(0, 2)) === JSON.stringify([
        ['Model', 'NovelAI Diffusion V5 0ADF9AB7'],
        ['Model family', 'NAI V5 Full']
      ]), 'partial PNG retained model rows mismatch: ' + JSON.stringify(paramRows()));

      // Revisit uses cache without re-decoding AND retains public model even if public model changes (cache holds raw stealth only).
      window.eagleMV.readMetadata = async () => ({
        metadata: {
          ...publicPartial,
          params: { Model: 'NovelAI Diffusion V4.5 B5A2A797', 'Model family': 'NAI V4.5 Curated' },
          model: 'NovelAI Diffusion V4.5 B5A2A797',
          modelFamily: 'NAI V4.5 Curated'
        }
      });
      await loadGenerationMetadata(partialPng);
      assert(inspectCalls === 1, 'cached revisit should not call inspectImage again, saw ' + inspectCalls);
      assert(JSON.stringify(paramRows().slice(0, 2)) === JSON.stringify([
        ['Model', 'NovelAI Diffusion V4.5 B5A2A797'],
        ['Model family', 'NAI V4.5 Curated']
      ]), 'cached stealth must merge current public model cleanly: ' + JSON.stringify(paramRows()));

      // WebP with public partial model + stealth alpha payload also yields stealth prompts + model.
      window.eagleMV.readMetadata = async () => ({ metadata: publicPartial });
      state.selected = new Set([partialWebp.id]);
      await loadGenerationMetadata(partialWebp);
      const webpPos = panel.querySelector('[data-metadata-copy="positive"]')?.closest('.metadata-block')?.querySelector('.metadata-text')?.textContent || '';
      assert(webpPos === 'stealth castle', 'partial WebP stealth positive mismatch: ' + webpPos);
      assert(JSON.stringify(paramRows().slice(0, 2)) === JSON.stringify([
        ['Model', 'NovelAI Diffusion V5 0ADF9AB7'],
        ['Model family', 'NAI V5 Full']
      ]), 'partial WebP model rows mismatch: ' + JSON.stringify(paramRows()));

      // Plain image with partial public model and NO stealth payload falls back to public model on both first load and cached revisit.
      state.selected = new Set([plainPartial.id]);
      inspectCalls = 0;
      await loadGenerationMetadata(plainPartial);
      assert(inspectCalls === 1, 'plain partial should inspect once');
      assert(JSON.stringify(paramRows()) === JSON.stringify([
        ['Model', 'NovelAI Diffusion V5 0ADF9AB7'],
        ['Model family', 'NAI V5 Full']
      ]), 'plain partial first load should fall back to public model: ' + JSON.stringify(paramRows()));
      await loadGenerationMetadata(plainPartial);
      assert(inspectCalls === 1, 'plain partial revisit should use cached null');
      assert(JSON.stringify(paramRows()) === JSON.stringify([
        ['Model', 'NovelAI Diffusion V5 0ADF9AB7'],
        ['Model family', 'NAI V5 Full']
      ]), 'plain partial cached load should fall back to public model: ' + JSON.stringify(paramRows()));
    } finally {
      window.EagleMVStealthMetadata.inspectImage = inspectOrig;
    }

    // Narrow 240px inspector layout at 100% and 150% zoom with an 80-char unbroken model name.
    document.querySelector('#noSelection').classList.add('hidden');
    document.querySelector('#inspectorContent').classList.remove('hidden');
    for (const child of document.querySelector('#inspectorContent').children) {
      if (child !== section) child.classList.add('hidden');
    }
    document.documentElement.style.setProperty('--inspector-width', '240px');
    const longModel = 'verylongunbrokencustommodelfilenamev5checkpointfp16prunedemaonlyfinalabcdefghijklm';
    const checkNarrowLayout = async (label, { checkDtFullText = false } = {}) => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert(panel.clientWidth > 0 && panel.scrollWidth <= panel.clientWidth + 1, label + ' panel horizontal overflow: ' + JSON.stringify({ client: panel.clientWidth, scroll: panel.scrollWidth }));
      const dl = panel.querySelector('.metadata-params');
      assert(dl && dl.clientWidth > 0 && dl.scrollWidth <= dl.clientWidth + 1, label + ' .metadata-params overflow: ' + JSON.stringify({ client: dl?.clientWidth, scroll: dl?.scrollWidth }));
      const dlRect = dl.getBoundingClientRect();
      for (const dt of dl.querySelectorAll('dt')) {
        const dd = dt.nextElementSibling;
        const dtRect = dt.getBoundingClientRect();
        const ddRect = dd.getBoundingClientRect();
        assert(dtRect.width > 0 && dtRect.height > 0 && ddRect.width > 0 && ddRect.height > 0, label + ' zero-sized cell: ' + dt.textContent);
        assert(dtRect.right <= ddRect.left + 0.5, label + ' dt overlaps dd: ' + dt.textContent);
        assert(dtRect.left >= dlRect.left - 0.5 && ddRect.right <= dlRect.right + 0.5, label + ' cell escapes dl bounds: ' + dt.textContent);
        assert(dd.scrollWidth <= dd.clientWidth + 1, label + ' dd horizontal overflow: ' + JSON.stringify({ key: dt.textContent, client: dd.clientWidth, scroll: dd.scrollWidth }));
        if (checkDtFullText) {
          assert(dt.scrollWidth <= dt.clientWidth + 1, label + ' dt clipped/truncated: ' + JSON.stringify({ key: dt.textContent, client: dt.clientWidth, scroll: dt.scrollWidth }));
        }
      }
      const dds = [...dl.querySelectorAll('dd')];
      const modelDd = dds[0];
      const shortDd = dds[dds.length - 1];
      assert(modelDd.getBoundingClientRect().height > shortDd.getBoundingClientRect().height * 1.5, label + ' long model name should wrap onto multiple lines: ' + JSON.stringify({ modelH: modelDd.getBoundingClientRect().height, shortH: shortDd.getBoundingClientRect().height }));
    };

    renderGenerationMetadata({
      format: 'ComfyUI',
      positive: '1girl, ' + 'long-tag-segment-'.repeat(6),
      negative: 'lowres',
      model: longModel,
      modelFamily: 'Illustrious',
      params: { Steps: '28', Sampler: 'euler_ancestral' }
    });
    applyMetadataZoom(100, { persist: false });
    await checkNarrowLayout('240px@100%', { checkDtFullText: true });

    applyMetadataZoom(150, { persist: false });
    await checkNarrowLayout('240px@150%');
    applyMetadataZoom(100, { persist: false });

    // Switching to an image with no model or null metadata clears stale Model / Model family rows.
    const noModelItem = { id: 'no-model', ext: 'jpg', size: 303 };
    state.selected = new Set([noModelItem.id]);
    window.eagleMV.readMetadata = async () => ({
      metadata: { format: 'Automatic1111 / FORGE', positive: 'landscape', params: { Steps: '20' } }
    });
    await loadGenerationMetadata(noModelItem);
    assert(JSON.stringify(paramRows()) === JSON.stringify([['Steps', '20']]), 'stale model rows retained after switching to model-free image: ' + JSON.stringify(paramRows()));

    const noMetaItem = { id: 'no-meta', ext: 'jpg', size: 404 };
    state.selected = new Set([noMetaItem.id]);
    window.eagleMV.readMetadata = async () => ({ metadata: null });
    await loadGenerationMetadata(noMetaItem);
    assert(section.classList.contains('hidden') && panel.childElementCount === 0, 'null metadata left stale content in inspector');

    return {
      browserStealthParsed: true,
      paramsOrdering: true,
      strictUiContract: true,
      stealthLoadedInPanel: true,
      partialStealthFallback: true,
      narrow240Layout: true,
      zoom150Layout: true,
      clearedOnSwitch: true
    };
  })()`);

  console.log('METADATA_MODEL_DISPLAY_RESULT ' + JSON.stringify(result));
  win.destroy();
  app.quit();
})().catch(error => {
  console.error(error.stack || error);
  app.exit(1);
});
