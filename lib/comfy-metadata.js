'use strict';

const {
  truncateModelName,
  cleanModelName,
  cleanMainModelName,
  isNonGenerativeModelName,
  extractOtherAIModel,
  attachModelMetadata
} = require('../src/ai-model-metadata');
const { loraWeight, parseA1111 } = require('../src/novelai-metadata');

const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);

const MODEL_FILE_EXTS = ['.safetensors', '.ckpt', '.sft', '.pt', '.pth', '.bin', '.gguf'];
const MODEL_LOOKALIKE_EXTS = ['.safetensors', '.ckpt', '.gguf', '.sft', '.pt', '.pth'];
const NON_PROMPT_EXTS = ['.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.gguf'];
const COMFY_NON_TEXT_INPUTS = new Set([
  'clip', 'model', 'vae', 'image', 'images', 'mask', 'control_net', 'latent', 'latent_image', 'samples', 'pixels',
  'upscale_model', 'clip_vision', 'clip_vision_output', 'style_model', 'ipadapter', 'noise', 'sigmas', 'sampler', 'guider', 'unet'
]);
const DUAL_POS_KEYS = ['positive_prompt', 'prompt', 'positive', 'text_positive'];
const DUAL_NEG_KEYS = ['negative_prompt', 'negative', 'text_negative'];
const COMFY_LOADER_MODEL_KEYS = new Set([
  'ckpt_name', 'unet_name', 'base_ckpt_name', 'checkpoint_name', 'diffusion_model',
  'model_name', 'model_path', 'dit', 'dit_name', 'transformer', 'gguf_name',
  'model_file', 'ckpt', 'model', 'modelname', 'unet', 'base_model_name'
]);
const COMFY_MODEL_LINK_KEYS = ['model', 'unet', 'MODEL', 'base_model', 'model1', 'diffusion_model', 'model_a'];
const EMS_MODEL_ID_RE = /^EMS-\d+-EMS$/i;
const API_MODEL_PREFIX = 'API: ';
const NUMERIC_LITERAL_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const MAX_UI_SCOPES = 256;
const MAX_UI_NODES = 10000;
const UI_WIDGET_TYPES = new Set(['COMBO', 'INT', 'FLOAT', 'STRING', 'BOOLEAN']);

const COMFY_API_IMAGE_HINTS = [
  'gptimage', 'gpt_image', 'gpt-image', 'dalle', 'openaiimage', 'openai_image',
  'geminiimage', 'gemini_image', 'nanobanana', 'nano_banana', 'imagen',
  'seedream', 'seededit', 'bytedanceimage', 'doubao', 'jimeng', 'dreamina',
  'fluxpro', 'flux_pro', 'fluxkontextpro', 'fluxkontextmax', 'fluxultra', 'bfl_',
  'ideogram', 'recraft', 'klingimage', 'kling_image', 'kolors', 'minimaximage', 'hailuoimage',
  'stabilitystableimage', 'stableimageultra', 'lumaimage', 'runwaytexttoimage', 'midjourney', 'mj_imagine',
  'generatenaid', 'texttoimageapi', 'imagetoimageapi', 'imageapi', 'image_api'
];
const COMFY_API_VENDOR_PREFIXES = ['customendpoint', 'rh_', 'comfly', 'grsai', 'bizyair'];
const COMFY_API_NON_IMAGE_HINTS = [
  'llm', 'chat', 'stream', 'caption', 'tagger', 'enhancer', 'prompt', 'translate', 'describe', 'vision', 'video', 'sora', 'tts', 'audio',
  'speech', '3d', 'mesh', 'upscale', 'provider', 'config', 'removebg', 'background', 'music', 'lipsync', 'loader'
];
const COMFY_API_CLASS_LABELS = new Map(Object.entries({
  openaigptimage1: 'GPT Image 1',
  openaidalle3: 'DALL·E 3',
  openaidalle2: 'DALL·E 2',
  fluxproultraimagenode: 'FLUX 1.1 Pro Ultra',
  fluxproimagenode: 'FLUX 1.1 Pro',
  fluxkontextproimagenode: 'FLUX.1 Kontext Pro',
  fluxkontextmaximagenode: 'FLUX.1 Kontext Max',
  fluxproexpandnode: 'FLUX.1 Pro Fill',
  fluxprofillnode: 'FLUX.1 Pro Fill',
  fluxprocannynode: 'FLUX.1 Pro Canny',
  fluxprodepthnode: 'FLUX.1 Pro Depth',
  ideogramv1: 'Ideogram V1',
  ideogramv2: 'Ideogram V2',
  ideogramv3: 'Ideogram V3',
  stabilitystableimageultranode: 'Stable Image Ultra',
  runwaytexttoimagenode: 'Runway Gen-4 Image',
  bytedanceimageeditnode: 'SeedEdit 3.0',
  generatenaid: 'NovelAI'
}));

function isNumericLiteral(s) {
  return typeof s === 'string' && NUMERIC_LITERAL_RE.test(s);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toInvariantString(value) {
  if (value === null || value === undefined || typeof value === 'object') return '';
  const text = String(value).trim();
  return text === 'null' ? '' : text;
}

function parseFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

/**
 * Replace bare NaN / -Infinity / Infinity tokens outside JSON strings with null
 * so Python-exported ComfyUI JSON parses safely without corrupting prompt text.
 */
function replaceLooseJsonTokens(text) {
  let out = '';
  let lastFlush = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    let tokenLen = 0;
    if (text.startsWith('NaN', i)) tokenLen = 3;
    else if (text.startsWith('-Infinity', i)) tokenLen = 9;
    else if (text.startsWith('Infinity', i)) tokenLen = 8;
    if (!tokenLen) continue;

    let prev = i - 1;
    while (prev >= 0 && /\s/.test(text[prev])) prev -= 1;
    let next = i + tokenLen;
    while (next < text.length && /\s/.test(text[next])) next += 1;
    const prevOk = prev < 0 || text[prev] === ':' || text[prev] === '[' || text[prev] === ',';
    const nextOk = next >= text.length || text[next] === ',' || text[next] === ']' || text[next] === '}';
    if (!prevOk || !nextOk) continue;

    out += text.slice(lastFlush, i) + 'null';
    lastFlush = i + tokenLen;
    i += tokenLen - 1;
  }
  return lastFlush === 0 ? text : out + text.slice(lastFlush);
}

function deserializeLooseJson(input) {
  if (isPlainObject(input)) return input;
  if (typeof input !== 'string' || !input.trim()) return null;
  try {
    return JSON.parse(input);
  } catch {
    if (!input.includes('NaN') && !input.includes('Infinity')) return null;
    try {
      return JSON.parse(replaceLooseJsonTokens(input));
    } catch {
      return null;
    }
  }
}

function parseLooseJsonObject(input) {
  const parsed = deserializeLooseJson(input);
  return isPlainObject(parsed) ? parsed : null;
}

function parseComfyApiGraph(input) {
  if (typeof input === 'string' && !input.includes('class_type')) return null;
  const obj = parseLooseJsonObject(input);
  if (!obj) return null;
  for (const val of Object.values(obj)) {
    if (isPlainObject(val) && hasOwn(val, 'class_type')) return obj;
  }
  return null;
}

function isUiWorkflowObject(obj) {
  return isPlainObject(obj) && Array.isArray(obj.nodes);
}

function comfyClassType(node) {
  return isPlainObject(node) ? toInvariantString(node.class_type) : '';
}

function comfyInputs(node) {
  return isPlainObject(node) && isPlainObject(node.inputs) ? node.inputs : null;
}

function comfyNodeOrder(key) {
  const head = String(key ?? '').split(':')[0];
  if (/^\d+$/.test(head)) return Number.parseInt(head, 10);
  return Number.MAX_SAFE_INTEGER;
}

function orderedGraphEntries(graph) {
  return Object.entries(graph).sort((a, b) => comfyNodeOrder(a[0]) - comfyNodeOrder(b[0]));
}

function tryParseComfyLink(value) {
  if (!Array.isArray(value) || value.length !== 2 || value[0] === null || value[0] === undefined) return null;
  if (typeof value[0] !== 'string' && typeof value[0] !== 'number') return null;
  const id = String(value[0]);
  if (!id) return null;
  const rawSlot = value[1];
  const slot = typeof rawSlot === 'number' ? rawSlot : Number.parseInt(String(rawSlot), 10);
  if (!Number.isInteger(slot) || slot < 0) return null;
  return { id, slot };
}

function resolveComfyLinkInputs(graph, link) {
  const parsed = tryParseComfyLink(link);
  if (!parsed) return null;
  return comfyInputs(graph[parsed.id]);
}

function comfyImageOutputAncestors(graph) {
  const roots = [];
  for (const [key, node] of Object.entries(graph)) {
    const inputs = comfyInputs(node);
    if (!inputs) continue;
    const ct = comfyClassType(node).toLowerCase();
    if (!ct.includes('save') && !ct.includes('preview')) continue;
    for (const [inKey, inVal] of Object.entries(inputs)) {
      if ((inKey === 'images' || inKey === 'image') && tryParseComfyLink(inVal)) {
        roots.push(key);
        break;
      }
    }
  }
  if (!roots.length) return null;
  const seen = new Set();
  const stack = [...roots];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const inputs = comfyInputs(graph[cur]);
    if (!inputs) continue;
    for (const inVal of Object.values(inputs)) {
      const link = tryParseComfyLink(inVal);
      if (link && !seen.has(link.id)) stack.push(link.id);
    }
  }
  return seen;
}

function isComfySamplerNode(node) {
  const inputs = comfyInputs(node);
  if (!inputs) return false;
  if (!/sampler/i.test(comfyClassType(node))) return false;
  return (
    inputs.positive !== undefined ||
    inputs.guider !== undefined ||
    inputs.pipe !== undefined ||
    inputs.basic_pipe !== undefined
  );
}

function rankComfySamplers(graph, reach) {
  const res = [];
  for (const [key, node] of orderedGraphEntries(graph)) {
    if (!isComfySamplerNode(node)) continue;
    const inputs = comfyInputs(node);
    let rank = 0;
    const posLink = inputs.positive !== undefined ? tryParseComfyLink(inputs.positive) : null;
    if (posLink && isComfySamplerNode(graph[posLink.id])) rank += 2;
    const dn = parseFiniteNumber(inputs.denoise);
    const st = parseFiniteNumber(inputs.start_at_step);
    if (dn !== null && dn < 0.999) rank += 1;
    else if (st !== null && st > 0) rank += 1;
    if (reach !== null && !reach.has(key)) rank += 10;
    res.push({ id: key, rank });
  }
  return res.sort((a, b) => a.rank - b.rank);
}

function collectPipeChain(graph, startInputs, maxHops = 8) {
  const chain = [];
  let cur = startInputs;
  for (let i = 0; cur && i < maxHops; i += 1) {
    const pl = cur.pipe !== undefined ? cur.pipe : cur.basic_pipe;
    if (pl === undefined) break;
    cur = resolveComfyLinkInputs(graph, pl);
    if (cur) chain.push(cur);
  }
  return chain;
}

function comfySamplerCondSource(graph, sampler) {
  if (sampler && sampler.guider !== undefined) {
    const gi = resolveComfyLinkInputs(graph, sampler.guider);
    if (gi) return gi;
  }
  if (sampler && sampler.positive === undefined) {
    const found = collectPipeChain(graph, sampler).find(src => src.positive !== undefined);
    if (found) return found;
  }
  return sampler || {};
}

function isSideModelInputKey(kl) {
  return (
    kl.includes('upscale') || kl.includes('clip') || kl.includes('vae') || kl.includes('patch') ||
    kl.includes('sam') || kl.includes('bbox') || kl.includes('segm') || kl.includes('control') ||
    kl.includes('ipadapter') || kl.includes('style') || kl.includes('lllite') || kl.includes('llm') ||
    kl.includes('llama') || kl.includes('birefnet') || kl.includes('detector') || kl.includes('vision') ||
    kl.includes('tagger') || kl.includes('refiner') || kl.includes('insightface') || kl.includes('face')
  );
}

function isNonModelLinkKey(kl) {
  return (
    kl === 'positive' || kl === 'negative' || kl.includes('conditioning') || kl.includes('latent') ||
    kl.includes('image') || kl.includes('pixels') || kl.includes('mask') ||
    kl === 'samples' || kl === 'noise' || kl === 'sigmas' || kl === 'sampler' ||
    kl.includes('seed') || kl.includes('text') || kl.includes('prompt') || kl.includes('string') ||
    kl === 'steps' || kl === 'cfg' || kl === 'denoise' ||
    kl.includes('width') || kl.includes('height') || kl.includes('guider') ||
    kl.includes('audio') || kl.includes('context') || isSideModelInputKey(kl)
  );
}

function isComfySwitchNode(lct, inputs) {
  if (lct.includes('switch') || lct.includes('ifelse') || lct.includes('if else') || lct.includes('selector')) {
    return true;
  }
  return inputs.on_true !== undefined || inputs.any_01 !== undefined || inputs.input1 !== undefined;
}

function addIfPresent(dict, key, res) {
  if (hasOwn(dict, key) && dict[key] !== null && dict[key] !== undefined) res.push(dict[key]);
}

const SWITCH_SELECTOR_KEYS = new Set(['boolean', 'switch', 'input', 'condition', 'value', 'select']);

function parseSwitchBoolean(raw) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
    return null;
  }
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === 'on' || s === '1') return true;
  if (s === 'false' || s === 'off' || s === '0') return false;
  return null;
}

function comfySwitchBranches(graph, inputs) {
  const res = [];
  let sw = '';
  for (const key of ['boolean', 'switch', 'Input', 'condition', 'value', 'select']) {
    if (!hasOwn(inputs, key)) continue;
    const resolved = resolveComfyScalar(graph, inputs[key]);
    if (resolved) {
      sw = resolved;
      break;
    }
  }
  if (!sw && typeof inputs.widget_0 === 'boolean') {
    sw = toInvariantString(inputs.widget_0);
  }
  if (hasOwn(inputs, 'on_true') || hasOwn(inputs, 'on_false')) {
    const branchBool = parseSwitchBoolean(sw);
    if (branchBool === true) {
      addIfPresent(inputs, 'on_true', res);
      return res;
    }
    if (branchBool === false) {
      addIfPresent(inputs, 'on_false', res);
      return res;
    }
    addIfPresent(inputs, 'on_true', res);
    addIfPresent(inputs, 'on_false', res);
    return res;
  }
  if (hasOwn(inputs, 'select') || (!sw && typeof inputs.widget_0 === 'number')) {
    const selRaw = hasOwn(inputs, 'select')
      ? resolveComfyScalar(graph, inputs.select)
      : toInvariantString(inputs.widget_0);
    if (/^-?\d+$/.test(selRaw.trim())) {
      const idx = Number.parseInt(selRaw.trim(), 10);
      if (hasOwn(inputs, `input${idx}`)) {
        addIfPresent(inputs, `input${idx}`, res);
        return res;
      }
      if (Object.keys(inputs).some(k => /^input\d+$/i.test(k))) {
        return res;
      }
    }
  }
  const keys = Object.keys(inputs)
    .filter(k => !SWITCH_SELECTOR_KEYS.has(k.toLowerCase()) && typeof inputs[k] !== 'string')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const k of keys) {
    const val = inputs[k];
    if (val !== null && val !== undefined && !res.includes(val)) res.push(val);
  }
  return res;
}

function hasModelExt(low) {
  return MODEL_FILE_EXTS.some(ext => low.endsWith(ext));
}

function looksLikeModelFile(s) {
  if (typeof s !== 'string') return false;
  const trimmed = s.trim();
  if (trimmed.length < 3 || trimmed.length > 260) return false;
  const low = trimmed.toLowerCase();
  if (!MODEL_LOOKALIKE_EXTS.some(ext => low.endsWith(ext))) return false;
  return !(
    low.includes('vae') || low.includes('t5xxl') || low.includes('clip_l') ||
    low.includes('clip_g') || low.includes('umt5')
  );
}

function isValidLoaderValue(sv, keyLower) {
  const s = sv.trim();
  if (s.length < 2 || s.length > 300) return false;
  const low = s.toLowerCase();
  if (
    low === 'none' || low === 'default' || low === 'auto' ||
    low === 'disabled' || low === 'true' || low === 'false' || low.startsWith('disabled')
  ) {
    return false;
  }
  if (looksLikeModelFile(s) || hasModelExt(low)) return true;
  if (s.includes('\\') || s.includes('/')) return true;
  if (keyLower === 'model' || keyLower === 'name') {
    return !low.includes(' ') && low.length >= 4 && !isNumericLiteral(low);
  }
  return !isNumericLiteral(low);
}

function comfyLoaderModelValue(graph, node, inputs) {
  const lct = comfyClassType(node).toLowerCase();
  if (lct.includes('lora') && !lct.includes('checkpoint')) return '';
  const isUi = node._ui === true;

  // TensorArt ECHO loader: ckpt_name is "EMS-<digits>-EMS", tams_ckpt_name holds the real model name.
  if (typeof inputs.tams_ckpt_name === 'string' && inputs.tams_ckpt_name.trim().length > 0) {
    const ck = typeof inputs.ckpt_name === 'string' ? inputs.ckpt_name : '';
    if (!ck || EMS_MODEL_ID_RE.test(cleanModelName(ck))) {
      return cleanMainModelName(inputs.tams_ckpt_name);
    }
  }

  for (let pass = 0; pass < 2; pass += 1) {
    for (const [key, val] of Object.entries(inputs)) {
      const kl = key.toLowerCase();
      if (kl.startsWith('_')) continue;
      const strictKey = COMFY_LOADER_MODEL_KEYS.has(kl);
      const keyOk = strictKey || (
        (kl.endsWith('_model') || kl.endsWith('model_name') || kl.endsWith('ckpt_name') || kl.endsWith('unet_name')) &&
        !isSideModelInputKey(kl) && !kl.includes('text') && !kl.includes('lora') && !kl.includes('tams')
      );
      if (!keyOk) continue;

      let sv = typeof val === 'string' ? val : null;
      if (sv === null) {
        const upLink = tryParseComfyLink(val);
        const upIn = upLink ? comfyInputs(graph[upLink.id]) : null;
        if (upIn) {
          for (const uVal of Object.values(upIn)) {
            if (typeof uVal === 'string' && looksLikeModelFile(uVal)) {
              sv = uVal;
              break;
            }
          }
        }
        if (sv === null) continue;
      }

      const low = sv.trim().toLowerCase();
      const fileLike = hasModelExt(low) || low.includes('\\') || low.includes('/');
      if (pass === 0 ? (fileLike && isValidLoaderValue(sv, kl)) : (strictKey && isValidLoaderValue(sv, kl))) {
        return cleanMainModelName(sv);
      }
    }
  }

  if (isUi) {
    if (lct.includes('vae') || lct.includes('clip') || lct.includes('upscale') || lct.includes('controlnet')) return '';
    for (const [key, val] of Object.entries(inputs)) {
      if (typeof val === 'string' && key.startsWith('widget_') && looksLikeModelFile(val)) {
        return cleanMainModelName(val);
      }
    }
  }
  return '';
}

function traceComfyModel(graph, id, depth, visited, isStart) {
  if (depth > 40 || visited.has(id)) return '';
  visited.add(id);
  const node = graph[id];
  const inputs = comfyInputs(node);
  if (!inputs) return '';
  const lct = comfyClassType(node).toLowerCase();

  for (const key of COMFY_MODEL_LINK_KEYS) {
    const link = hasOwn(inputs, key) ? tryParseComfyLink(inputs[key]) : null;
    if (link) {
      const found = traceComfyModel(graph, link.id, depth + 1, visited, false);
      if (found) return found;
    }
  }
  for (const [key, val] of Object.entries(inputs)) {
    const kl = key.toLowerCase();
    if (!kl.includes('model') || isSideModelInputKey(kl)) continue;
    const link = tryParseComfyLink(val);
    if (link) {
      const found = traceComfyModel(graph, link.id, depth + 1, visited, false);
      if (found) return found;
    }
  }

  if (isComfySwitchNode(lct, inputs)) {
    for (const branch of comfySwitchBranches(graph, inputs)) {
      const link = tryParseComfyLink(branch);
      if (link) {
        const found = traceComfyModel(graph, link.id, depth + 1, visited, false);
        if (found) return found;
      }
    }
    return '';
  }

  if (!isStart) {
    const file = comfyLoaderModelValue(graph, node, inputs);
    if (file) return file;
  }

  for (const [key, val] of Object.entries(inputs)) {
    const kl = key.toLowerCase();
    if (isNonModelLinkKey(kl)) continue;
    const link = tryParseComfyLink(val);
    if (link) {
      const found = traceComfyModel(graph, link.id, depth + 1, visited, false);
      if (found) return found;
    }
  }
  return '';
}

function traceComfyModelFromSampler(graph, samplerId) {
  const sampler = comfyInputs(graph[samplerId]);
  if (!sampler) return '';
  if (sampler.model === undefined && sampler.guider !== undefined) {
    const link = tryParseComfyLink(sampler.guider);
    if (link) return traceComfyModel(graph, link.id, 0, new Set(), true);
  }
  return traceComfyModel(graph, samplerId, 0, new Set(), true);
}

function isComfyApiImageNode(classType) {
  const low = String(classType ?? '').toLowerCase();
  if (!low) return false;
  if (COMFY_API_NON_IMAGE_HINTS.some(h => low.includes(h))) return false;
  if (COMFY_API_IMAGE_HINTS.some(h => low.includes(h))) return true;
  for (const prefix of COMFY_API_VENDOR_PREFIXES) {
    if (
      low.startsWith(prefix) &&
      (low.includes('image') || low.includes('img') || low.includes('banana') ||
        low.includes('gpt') || low.includes('flux') || low.includes('draw') || low.includes('paint'))
    ) {
      return true;
    }
  }
  return false;
}

function humanizeApiClass(ct) {
  let s = String(ct ?? '');
  for (const suf of ['ImageToImage', 'TextToImage', 'Image2Image', 'Text2Image', 'Node', '_Zho']) {
    if (s.endsWith(suf) && s.length > suf.length) s = s.slice(0, s.length - suf.length);
  }
  s = s.replace(/_/g, ' ');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const isUpper = ch >= 'A' && ch <= 'Z';
    if (i > 0 && isUpper && out.length > 0 && out[out.length - 1] !== ' ') {
      const prev = s[i - 1];
      const prevLower = prev >= 'a' && prev <= 'z';
      const prevUpper = prev >= 'A' && prev <= 'Z';
      const prevDigit = prev >= '0' && prev <= '9';
      const next = i + 1 < s.length ? s[i + 1] : '';
      const nextLower = next >= 'a' && next <= 'z';
      if (prevLower || (prevUpper && nextLower) || prevDigit) out += ' ';
    }
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function comfyApiModelValue(graph, inputs, depth, visited) {
  for (const key of ['model', 'model_name', 'model_id', 'model_version', 'modelname', 'api_model']) {
    if (!hasOwn(inputs, key)) continue;
    const val = inputs[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      const low = trimmed.toLowerCase();
      if (trimmed && low !== 'none' && low !== 'auto') return trimmed;
    }
  }
  if (depth > 2) return '';
  for (const [key, val] of Object.entries(inputs)) {
    const kl = key.toLowerCase();
    if (
      !(kl.includes('provider') || kl.includes('config') || kl.includes('option') ||
        kl.includes('client') || kl === 'api' || kl.includes('setting') || kl.includes('model'))
    ) {
      continue;
    }
    const link = tryParseComfyLink(val);
    if (!link || visited.has(link.id)) continue;
    const upIn = comfyInputs(graph[link.id]);
    if (!upIn) continue;
    visited.add(link.id);
    const found = comfyApiModelValue(graph, upIn, depth + 1, visited);
    if (found) return found;
  }
  return '';
}

function detectComfyApiModel(graph, reach) {
  for (const [key, node] of orderedGraphEntries(graph)) {
    if (reach !== null && !reach.has(key)) continue;
    const ct = comfyClassType(node);
    if (!isComfyApiImageNode(ct)) continue;
    const inputs = comfyInputs(node) || {};
    let label = comfyApiModelValue(graph, inputs, 0, new Set([key]));
    if (!label) {
      label = COMFY_API_CLASS_LABELS.get(ct.toLowerCase()) || humanizeApiClass(ct);
    }
    return { apiId: key, model: truncateModelName(`${API_MODEL_PREFIX}${label.trim()}`) };
  }
  return null;
}

function resolveComfyScalar(graph, value, depth = 0, visited = new Set()) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return toInvariantString(value);
  if (depth >= 4) return '';
  const link = tryParseComfyLink(value);
  if (!link || visited.has(link.id)) return '';
  visited.add(link.id);
  const upIn = comfyInputs(graph[link.id]);
  if (!upIn) return '';
  for (const key of ['seed', 'noise_seed', 'value', 'boolean', 'switch', 'select', 'int', 'float', 'number', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise', 'text']) {
    if (hasOwn(upIn, key)) {
      const resolved = resolveComfyScalar(graph, upIn[key], depth + 1, visited);
      if (resolved) return resolved;
    }
  }
  for (const [k, v] of Object.entries(upIn)) {
    if (k.startsWith('_') || typeof v === 'object') continue;
    const s = toInvariantString(v);
    if (s) return s;
  }
  for (const [k, v] of Object.entries(upIn)) {
    if (k.startsWith('_') || !tryParseComfyLink(v)) continue;
    const resolved = resolveComfyScalar(graph, v, depth + 1, visited);
    if (resolved) return resolved;
  }
  return '';
}

function isComfyTextKey(key) {
  const k = String(key ?? '').toLowerCase();
  if (k.startsWith('temp')) return false;
  if (
    k.includes('device') || k.includes('mode') || k.includes('format') || k.includes('method') ||
    k.includes('delimiter') || k.includes('separator') || k.includes('path') || k.includes('file') ||
    k.includes('dir') || k.includes('_type') || k.includes('lang') || k.includes('encoder') ||
    k.includes('seed') || k.includes('count') || k.includes('length') || k.includes('weight') ||
    k.includes('strength') || k.includes('token') || k.includes('system') || k.includes('instruction') ||
    k.includes('rule')
  ) {
    return false;
  }
  return (
    k.includes('text') || k.includes('prompt') || k.includes('string') || k.includes('wildcard') ||
    k === 'value' || k.startsWith('positive') || k.startsWith('negative') ||
    k === 'clip_l' || k === 'clip_g' || k === 't5xxl'
  );
}

function isComfyNonTextLinkKey(key) {
  const k = String(key ?? '').toLowerCase();
  if (k === 'clip_l' || k === 'clip_g' || k === 't5xxl') return false;
  if (COMFY_NON_TEXT_INPUTS.has(k)) return true;
  return (
    k.includes('clip') || k.includes('model') || k.includes('vae') || k.includes('mask') ||
    k.includes('latent') || k.includes('upscale') || k.includes('control') || k.includes('image')
  );
}

function looksLikePromptText(s) {
  if (typeof s !== 'string') return false;
  const trimmed = s.trim().toLowerCase();
  if (!trimmed) return false;
  return !NON_PROMPT_EXTS.some(ext => trimmed.endsWith(ext));
}

function addUniqueText(list, value) {
  if (!list.includes(value)) list.push(value);
}

function inspectCondValue(graph, val, negative, depth, visited, res, state = null) {
  if (typeof val === 'string') {
    if (looksLikePromptText(val)) addUniqueText(res, val.trim());
    return;
  }
  const link = tryParseComfyLink(val);
  if (link) walkComfyCond(graph, link.id, negative, depth + 1, visited, res, link.slot, state);
}

function walkComfyCond(graph, id, negative, depth, visited, res, slot = 0, state = null) {
  if (depth > 30) return;
  const visitKey = `${id}:${slot}:${negative ? 'n' : 'p'}`;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);

  const node = graph[id];
  const inputs = comfyInputs(node);
  if (!inputs) return;
  const ct = comfyClassType(node);
  if (/zeroout/i.test(ct)) {
    if (state) state.zeroed = true;
    return;
  }

  // (a) Explicit positive + negative conditioning/prompt passthrough (ControlNetApplyAdvanced, Efficient Loader)
  if (inputs.positive !== undefined && inputs.negative !== undefined) {
    inspectCondValue(graph, inputs[negative ? 'negative' : 'positive'], negative, depth, visited, res, state);
    return;
  }

  // (b) Dual text inputs (e.g. TextEncodeQwenImage21) isolated by polarity and output slot
  const hasPos = DUAL_POS_KEYS.some(k => hasOwn(inputs, k) && inputs[k] !== undefined);
  const hasNeg = DUAL_NEG_KEYS.some(k => hasOwn(inputs, k) && inputs[k] !== undefined);
  if (hasPos && hasNeg) {
    const keys = negative ? DUAL_NEG_KEYS : DUAL_POS_KEYS;
    for (const k of keys) {
      if (hasOwn(inputs, k)) inspectCondValue(graph, inputs[k], negative, depth, visited, res, state);
    }
    return;
  }
  if (negative && slot === 1) {
    if (hasOwn(inputs, 'text_1')) {
      inspectCondValue(graph, inputs.text_1, negative, depth, visited, res, state);
      return;
    }
    if (hasPos || hasOwn(inputs, 'text')) return;
  }
  if (!negative && slot === 0 && hasOwn(inputs, 'text') && hasOwn(inputs, 'text_1')) {
    inspectCondValue(graph, inputs.text, negative, depth, visited, res, state);
    return;
  }

  const isLoader = ct.toLowerCase().includes('loader');
  for (const [key, val] of Object.entries(inputs)) {
    const kl = key.toLowerCase();
    if (!negative && (kl.startsWith('negative') || DUAL_NEG_KEYS.includes(kl))) continue;
    if (negative && (kl.startsWith('positive') || kl === 'text_positive')) continue;
    if (typeof val === 'string') {
      if (!isLoader && isComfyTextKey(key) && looksLikePromptText(val)) {
        addUniqueText(res, val.trim());
      }
      continue;
    }
    if (isComfyNonTextLinkKey(key)) continue;
    const link = tryParseComfyLink(val);
    if (link) walkComfyCond(graph, link.id, negative, depth + 1, visited, res, link.slot, state);
  }
}

function collectComfyConditioning(graph, source, negative) {
  const res = [];
  const state = { zeroed: false };
  const link = tryParseComfyLink(source);
  if (link) {
    walkComfyCond(graph, link.id, negative, 0, new Set(), res, link.slot, state);
  } else if (typeof source === 'string' && source.trim()) {
    res.push(source.trim());
  }
  return { texts: res, zeroed: state.zeroed };
}

function cleanCondTexts(texts) {
  const out = [];
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('（ConditioningZeroOut')) continue;
    addUniqueText(out, trimmed);
  }
  return out;
}

function extractSamplerParams(graph, sampler) {
  const sources = [sampler];
  for (const key of ['noise', 'sampler', 'guider']) {
    if (!hasOwn(sampler, key)) continue;
    const inputs = resolveComfyLinkInputs(graph, sampler[key]);
    if (inputs) sources.push(inputs);
  }
  // Follow sigmas chain (e.g. SplitSigmas -> BasicScheduler)
  if (hasOwn(sampler, 'sigmas')) {
    let cur = resolveComfyLinkInputs(graph, sampler.sigmas);
    for (let i = 0; cur && i < 4; i += 1) {
      sources.push(cur);
      if (cur.sigmas === undefined) break;
      cur = resolveComfyLinkInputs(graph, cur.sigmas);
    }
  }
  // Follow pipe chain if sampler uses pipe / basic_pipe
  if (hasOwn(sampler, 'pipe') || hasOwn(sampler, 'basic_pipe')) {
    sources.push(...collectPipeChain(graph, sampler));
  }

  const params = {};
  const addParam = (label, keys) => {
    for (const src of sources) {
      for (const k of keys) {
        if (!hasOwn(src, k)) continue;
        const val = resolveComfyScalar(graph, src[k]);
        if (val) {
          params[label] = val;
          return;
        }
      }
    }
  };
  addParam('Steps', ['steps']);
  addParam('CFG scale', ['cfg']);
  addParam('Seed', ['seed', 'noise_seed']);
  addParam('Sampler', ['sampler_name']);
  addParam('Scheduler', ['scheduler']);
  addParam('Denoise', ['denoise']);
  return params;
}

function extractExtraGraphParams(graph, params) {
  for (const [, node] of orderedGraphEntries(graph)) {
    const inputs = comfyInputs(node);
    if (!inputs) continue;
    const ct = comfyClassType(node).toLowerCase();
    if (!hasOwn(params, 'Guidance') && ct.includes('fluxguidance')) {
      const g = resolveComfyScalar(graph, inputs.guidance);
      if (g) params.Guidance = g;
    }
    if (!hasOwn(params, 'Size') && ct.includes('latent') && ct.includes('empty')) {
      const w = resolveComfyScalar(graph, inputs.width);
      const h = resolveComfyScalar(graph, inputs.height);
      if (w && h) params.Size = `${w}x${h}`;
    }
  }
}

function collectComfyLoras(graph) {
  const loras = [];
  const seen = new Set();
  const addLora = (rawName, rawWeight) => {
    const name = cleanModelName(rawName);
    if (!name || /^none$/i.test(name)) return;
    const low = name.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    loras.push({ name, weight: loraWeight(rawWeight) });
  };

  for (const [, node] of orderedGraphEntries(graph)) {
    const inputs = comfyInputs(node);
    if (!inputs || !comfyClassType(node).toLowerCase().includes('lora')) continue;

    if (typeof inputs.lora_name === 'string' && inputs.lora_name.trim() && !/^none$/i.test(inputs.lora_name.trim())) {
      const rawW = inputs.strength_model !== undefined ? inputs.strength_model : inputs.strength;
      addLora(inputs.lora_name, rawW);
    }

    for (const [key, val] of Object.entries(inputs)) {
      if (typeof val === 'string' && !/^temp/i.test(key) && val.trimStart().startsWith('[') && val.toLowerCase().includes('name')) {
        const arr = deserializeLooseJson(val);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (!isPlainObject(item)) continue;
            const toggle = hasOwn(item, 'on') ? item.on : hasOwn(item, 'enabled') ? item.enabled : item.active;
            if (toggle === false) continue;
            const n = toInvariantString(item.name) || toInvariantString(item.lora) || toInvariantString(item.lora_name);
            if (!n) continue;
            const pickNum = k => (hasOwn(item, k) && item[k] !== undefined && item[k] !== null && String(item[k]).trim() !== '' ? item[k] : undefined);
            const w = pickNum('weight') ?? pickNum('strength') ?? pickNum('model_weight');
            addLora(n, w);
          }
        }
        continue;
      }

      if (isPlainObject(val) && hasOwn(val, 'lora')) {
        if (val.on === false) continue;
        const n = typeof val.lora === 'string' ? val.lora.trim() : '';
        if (n && !/^none$/i.test(n)) addLora(n, val.strength);
      } else if (/^lora_name_/i.test(key)) {
        const n = typeof val === 'string' ? val.trim() : '';
        if (!n || /^none$/i.test(n)) continue;
        const idx = key.slice('lora_name_'.length);
        const rawW = hasOwn(inputs, `lora_wt_${idx}`) ? inputs[`lora_wt_${idx}`] : inputs[`model_str_${idx}`];
        addLora(n, rawW);
      }
    }
  }
  return loras;
}

function extractApiNodeParams(graph, apiInputs) {
  const params = {};
  const seed = resolveComfyScalar(graph, apiInputs.seed);
  if (seed) params.Seed = seed;
  const size = resolveComfyScalar(graph, apiInputs.size);
  if (size) {
    params.Size = size;
  } else {
    const w = resolveComfyScalar(graph, apiInputs.width);
    const h = resolveComfyScalar(graph, apiInputs.height);
    if (w && h) params.Size = `${w}x${h}`;
  }
  const ratio = resolveComfyScalar(graph, apiInputs.aspect_ratio);
  if (ratio) params['Aspect ratio'] = ratio;
  return params;
}

function analyzeComfyGraphInternal(graph) {
  if (!isPlainObject(graph)) {
    return { model: '', positive: '', negative: '', params: {}, loras: [], zeroedPositive: false, zeroedNegative: false };
  }
  const reach = comfyImageOutputAncestors(graph);
  const ranked = rankComfySamplers(graph, reach);
  let samplerId = ranked.length > 0 ? ranked[0].id : null;
  const bestRank = ranked.length > 0 ? ranked[0].rank : Number.POSITIVE_INFINITY;
  let apiInfo = null;
  if (samplerId === null || bestRank >= 10) {
    apiInfo = detectComfyApiModel(graph, reach);
  }

  let model = '';
  let positive = '';
  let negative = '';
  let params = {};
  let zeroedPositive = false;
  let zeroedNegative = false;

  if (samplerId !== null && !(bestRank >= 10 && apiInfo)) {
    for (const cand of ranked) {
      if (cand.rank > bestRank) break;
      const traced = traceComfyModelFromSampler(graph, cand.id);
      if (traced && !isNonGenerativeModelName(traced)) {
        model = traced;
        samplerId = cand.id;
        break;
      }
    }

    const sampler = comfyInputs(graph[samplerId]);
    if (sampler) {
      const condSrc = comfySamplerCondSource(graph, sampler);
      const posSource = condSrc.positive !== undefined ? condSrc.positive : condSrc.conditioning;
      const negSource = condSrc.negative;
      const posCond = collectComfyConditioning(graph, posSource, false);
      const negCond = collectComfyConditioning(graph, negSource, true);
      positive = cleanCondTexts(posCond.texts).join('\n\n');
      negative = cleanCondTexts(negCond.texts).join('\n\n');
      zeroedPositive = posCond.zeroed && !positive;
      zeroedNegative = negCond.zeroed && !negative;
      params = extractSamplerParams(graph, sampler);
    }

    if (!model && !apiInfo) apiInfo = detectComfyApiModel(graph, reach);
    if (!model && apiInfo) model = apiInfo.model;
  } else if (apiInfo) {
    model = apiInfo.model;
    const apiInputs = comfyInputs(graph[apiInfo.apiId]);
    if (apiInputs) {
      const posParts = [];
      let sawPosZero = false;
      for (const k of ['prompt', 'positive', 'text', 'positive_prompt', 'user_prompt']) {
        if (!hasOwn(apiInputs, k)) continue;
        const cond = collectComfyConditioning(graph, apiInputs[k], false);
        if (cond.zeroed) sawPosZero = true;
        for (const t of cleanCondTexts(cond.texts)) {
          addUniqueText(posParts, t);
        }
      }
      const negParts = [];
      let sawNegZero = false;
      for (const k of ['negative', 'negative_prompt']) {
        if (!hasOwn(apiInputs, k)) continue;
        const cond = collectComfyConditioning(graph, apiInputs[k], true);
        if (cond.zeroed) sawNegZero = true;
        for (const t of cleanCondTexts(cond.texts)) {
          addUniqueText(negParts, t);
        }
      }
      positive = posParts.join('\n\n');
      negative = negParts.join('\n\n');
      zeroedPositive = sawPosZero && !positive;
      zeroedNegative = sawNegZero && !negative;
      params = extractApiNodeParams(graph, apiInputs);
    }
  }

  extractExtraGraphParams(graph, params);
  const loras = collectComfyLoras(graph);
  return { model, positive, negative, params, loras, zeroedPositive, zeroedNegative };
}

/**
 * Analyze a ComfyUI API graph (or converted UI workflow graph) to extract
 * the primary generative model, positive/negative prompts, sampler params, and LoRAs.
 */
function analyzeComfyGraph(graph) {
  const { model, positive, negative, params, loras } = analyzeComfyGraphInternal(graph);
  return { model, positive, negative, params, loras };
}

const UI_SKIP_NODE_TYPES = new Set(['Reroute', 'GetNode', 'SetNode', 'PrimitiveNode', 'Note', 'MarkdownNote']);
const CONTROL_AFTER_GENERATE_RE = /^(?:fixed|randomize|increment|decrement)$/i;
const JUNK_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/[^\s]*$|https?:\/\/\S+$|%date)/;
const JUNK_FILE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.txt', '.json', '.mp3', '.mp4'];

function isUiPrimitive(v) {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function uiNodeMode(node) {
  const m = Number.parseInt(toInvariantString(node?.mode), 10);
  return Number.isInteger(m) ? m : 0;
}

function uiFirstWidgetString(node) {
  const wv = Array.isArray(node?.widgets_values) ? node.widgets_values : null;
  return wv && wv.length > 0 && typeof wv[0] === 'string' ? wv[0] : '';
}

function isPromptishWidget(s) {
  const t = s.trim();
  if (t.length < 2) return false;
  return t.includes(' ') || t.includes(',') || t.includes('\n') || t.length >= 16;
}

function alignControlAfterGenerate(names, wv) {
  const aligned = [];
  let wi = 0;
  for (let ni = 0; ni < names.length; ni += 1) {
    if (wi >= wv.length) return null;
    aligned.push(wv[wi]);
    wi += 1;
    const isSeed = names[ni] === 'seed' || names[ni] === 'noise_seed';
    if (
      isSeed &&
      wi < wv.length &&
      typeof wv[wi] === 'string' &&
      CONTROL_AFTER_GENERATE_RE.test(wv[wi].trim()) &&
      wv.length - wi > names.length - (ni + 1)
    ) {
      wi += 1;
    }
  }
  return wi === wv.length ? aligned : null;
}

function labelUiWidgets(node, type, inputs) {
  const wvObj = node?.widgets_values;
  if (isPlainObject(wvObj)) {
    for (const [k, v] of Object.entries(wvObj)) {
      if (isUiPrimitive(v)) inputs[k] = v;
    }
    return;
  }
  if (!Array.isArray(wvObj)) return;

  const names = [];
  if (Array.isArray(node.inputs)) {
    for (const inp of node.inputs) {
      const wn = isPlainObject(inp?.widget) ? toInvariantString(inp.widget.name) : '';
      if (wn) names.push(wn);
    }
  }
  if (names.length > 0 && names.length === wvObj.length) {
    for (let i = 0; i < wvObj.length; i += 1) {
      if (isUiPrimitive(wvObj[i])) inputs[names[i]] = wvObj[i];
    }
    return;
  }
  if (names.length > 0 && wvObj.length > names.length) {
    const aligned = alignControlAfterGenerate(names, wvObj);
    if (aligned) {
      for (let i = 0; i < aligned.length; i += 1) {
        if (isUiPrimitive(aligned[i])) inputs[names[i]] = aligned[i];
      }
      return;
    }
  }

  const lt = type.toLowerCase();
  const textNode =
    lt.includes('text') || lt.includes('prompt') || lt.includes('string') || lt.includes('wildcard');
  let textIdx = 0;
  for (let i = 0; i < wvObj.length; i += 1) {
    const v = wvObj[i];
    if (
      typeof v === 'string' &&
      looksLikePromptText(v) &&
      !looksLikeModelFile(v) &&
      (textNode || isPromptishWidget(v))
    ) {
      inputs[textIdx === 0 ? 'text' : `text_${textIdx}`] = v;
      textIdx += 1;
    } else if (isUiPrimitive(v) || (isPlainObject(v) && hasOwn(v, 'lora'))) {
      inputs[`widget_${i}`] = v;
    }
  }
}

function buildUiScope(nodes, linkList, prefix, parent, instance, def, maxNodes = MAX_UI_NODES) {
  const scope = {
    prefix,
    nodes: new Map(),
    links: new Map(),
    parent,
    instance,
    def
  };
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      if (scope.nodes.size >= maxNodes) break;
      if (!isPlainObject(node)) continue;
      const id = toInvariantString(node.id);
      if (id && !scope.nodes.has(id)) scope.nodes.set(id, node);
    }
  }
  if (Array.isArray(linkList)) {
    for (const item of linkList) {
      if (isPlainObject(item)) {
        const lid = toInvariantString(item.id);
        if (lid) {
          scope.links.set(lid, [
            toInvariantString(item.origin_id),
            toInvariantString(item.origin_slot),
            toInvariantString(item.type)
          ]);
        }
      } else if (Array.isArray(item) && item.length >= 3) {
        const lid = toInvariantString(item[0]);
        if (lid) {
          scope.links.set(lid, [
            toInvariantString(item[1]),
            toInvariantString(item[2]),
            item.length >= 6 ? toInvariantString(item[5]) : ''
          ]);
        }
      }
    }
  }
  return scope;
}

function collectUiScopes(scope, ctx, allScopes, depth) {
  if (allScopes.length >= MAX_UI_SCOPES) return;
  allScopes.push(scope);
  if (depth >= 4 || allScopes.length >= MAX_UI_SCOPES || ctx.totalNodes >= MAX_UI_NODES) return;
  for (const [key, node] of scope.nodes.entries()) {
    if (allScopes.length >= MAX_UI_SCOPES || ctx.totalNodes >= MAX_UI_NODES) break;
    const def = ctx.subgraphDefs.get(toInvariantString(node.type));
    if (!def) continue;
    const mode = uiNodeMode(node);
    if (mode === 2 || mode === 4) continue;
    const remaining = MAX_UI_NODES - ctx.totalNodes;
    if (remaining <= 0) break;
    const childKey = `${scope.prefix}${key}`;
    const child = buildUiScope(def.nodes, def.links, `${childKey}:`, scope, node, def, remaining);
    ctx.totalNodes += child.nodes.size;
    ctx.childScopes.set(childKey, child);
    collectUiScopes(child, ctx, allScopes, depth + 1);
  }
}

function indexedWidgetValue(items, wv, targetIndex, isWidgetItem) {
  if (!Array.isArray(items) || !Array.isArray(wv) || targetIndex < 0) return null;
  let total = 0;
  let mine = -1;
  for (let i = 0; i < items.length; i += 1) {
    const d = items[i];
    if (!isPlainObject(d) || !isWidgetItem(d)) continue;
    if (i === targetIndex) mine = total;
    total += 1;
  }
  if (mine < 0 || total !== wv.length) return null;
  return isUiPrimitive(wv[mine]) ? wv[mine] : null;
}

function uiInstanceWidgetValue(instance, inList, slot, defName) {
  const inp = inList && slot >= 0 && slot < inList.length && isPlainObject(inList[slot]) ? inList[slot] : null;
  const widget = inp && isPlainObject(inp.widget) ? inp.widget : null;
  const wName = widget ? toInvariantString(widget.name) : '';
  const named = isPlainObject(instance?.widgets_values_named) ? instance.widgets_values_named : null;
  if (named) {
    if (wName && hasOwn(named, wName)) return isUiPrimitive(named[wName]) ? named[wName] : null;
    if (defName && hasOwn(named, defName)) return isUiPrimitive(named[defName]) ? named[defName] : null;
  }
  if (!widget) return null;
  return indexedWidgetValue(inList, instance?.widgets_values, slot, d => isPlainObject(d.widget));
}

function resolveUiFirstInput(scope, node, wantType, ctx, depth, outputSlot = null) {
  const inList = Array.isArray(node?.inputs) ? node.inputs : null;
  if (!inList) return null;
  const follow = inp => {
    const linkId = toInvariantString(inp?.link);
    return linkId ? resolveUiLink(scope, linkId, ctx, depth + 1) : null;
  };
  if (outputSlot === null || outputSlot === undefined) {
    const want = wantType && wantType !== '*' ? wantType.toLowerCase() : '';
    for (const inp of inList) {
      if (!isPlainObject(inp)) continue;
      if (want && toInvariantString(inp.type).toLowerCase() !== want) continue;
      const linkId = toInvariantString(inp.link);
      if (linkId) return resolveUiLink(scope, linkId, ctx, depth + 1);
    }
    return null;
  }

  const outList = Array.isArray(node?.outputs) ? node.outputs : null;
  const outSlotObj = outList && outputSlot >= 0 && outputSlot < outList.length && isPlainObject(outList[outputSlot])
    ? outList[outputSlot]
    : null;
  const outName = outSlotObj ? toInvariantString(outSlotObj.name).toLowerCase() : '';
  const outType = outSlotObj ? toInvariantString(outSlotObj.type).toLowerCase() : '';
  const rawWant = outType && outType !== '*' ? outType : toInvariantString(wantType).toLowerCase();
  const effectiveType = rawWant && rawWant !== '*' ? rawWant : '';
  const matchesType = inp => !effectiveType || toInvariantString(inp.type).toLowerCase() === effectiveType;

  if (outName) {
    const byName = inList.find(inp =>
      isPlainObject(inp) && toInvariantString(inp.name).toLowerCase() === outName && matchesType(inp)
    );
    if (byName) return follow(byName);
  }

  const typeMatches = inList.filter(inp => isPlainObject(inp) && matchesType(inp));
  if (typeMatches.length === 0) return null;
  if (typeMatches.length === 1) {
    if (outList) {
      if (!outSlotObj) return null;
      const outOrdinal = outList.slice(0, outputSlot).filter(out => isPlainObject(out) && matchesType(out)).length;
      return outOrdinal === 0 ? follow(typeMatches[0]) : null;
    }
    return outputSlot === 0 ? follow(typeMatches[0]) : null;
  }

  if (outList) {
    if (!outSlotObj) return null;
    const outMatches = outList.filter(out => isPlainObject(out) && matchesType(out));
    const outOrdinal = outList.slice(0, outputSlot).filter(out => isPlainObject(out) && matchesType(out)).length;
    if (outMatches.length === typeMatches.length && outOrdinal < typeMatches.length) {
      return follow(typeMatches[outOrdinal]);
    }
    return null;
  }
  return outputSlot >= 0 && outputSlot < typeMatches.length ? follow(typeMatches[outputSlot]) : null;
}

function resolveUiLink(scope, linkId, ctx, depth) {
  if (depth > 40 || !scope) return null;
  const link = scope.links.get(linkId);
  if (!link) return null;
  const [originId, slotText, linkType] = link;
  const slot = Number.parseInt(slotText, 10) || 0;

  if (originId === '-10') {
    if (!scope.parent || !scope.instance) return null;
    const defInputs = Array.isArray(scope.def?.inputs) ? scope.def.inputs : null;
    const defIn = defInputs && slot >= 0 && slot < defInputs.length && isPlainObject(defInputs[slot])
      ? defInputs[slot]
      : null;
    const inName = defIn ? toInvariantString(defIn.name) : '';
    const inList = Array.isArray(scope.instance.inputs) ? scope.instance.inputs : null;
    let inp = null;
    let idx = -1;
    if (inList) {
      for (let i = 0; i < inList.length && !inp; i += 1) {
        const d = inList[i];
        if (isPlainObject(d) && inName && toInvariantString(d.name) === inName) {
          inp = d;
          idx = i;
        }
      }
      if (!inp && !inName && slot >= 0 && slot < inList.length && isPlainObject(inList[slot])) {
        inp = inList[slot];
        idx = slot;
      }
    }
    const outer = inp ? toInvariantString(inp.link) : '';
    if (outer) return resolveUiLink(scope.parent, outer, ctx, depth + 1);

    let wv0 = uiInstanceWidgetValue(scope.instance, inList, idx, inName);
    if (wv0 === null && !inp && defInputs) {
      wv0 = indexedWidgetValue(
        defInputs,
        scope.instance.widgets_values,
        slot,
        d => UI_WIDGET_TYPES.has(toInvariantString(d.type).toUpperCase())
      );
    }
    return wv0;
  }

  const src = scope.nodes.get(originId);
  if (!src) return null;
  const mode = uiNodeMode(src);
  if (mode === 2) return null;
  const type = toInvariantString(src.type);
  if (type === 'Reroute') return resolveUiFirstInput(scope, src, null, ctx, depth);
  if (type === 'GetNode') {
    const setEntry = ctx.setNodes.get(uiFirstWidgetString(src));
    return setEntry ? resolveUiFirstInput(setEntry.scope, setEntry.node, null, ctx, depth) : null;
  }
  if (type === 'PrimitiveNode') {
    const wv = Array.isArray(src.widgets_values) ? src.widgets_values : null;
    return wv && wv.length > 0 && wv[0] !== undefined ? wv[0] : null;
  }
  if (mode === 4) return resolveUiFirstInput(scope, src, linkType, ctx, depth, slot);

  const child = ctx.childScopes.get(`${scope.prefix}${originId}`);
  if (child) {
    const outs = Array.isArray(child.def?.outputs) ? child.def.outputs : null;
    const od = outs && slot >= 0 && slot < outs.length && isPlainObject(outs[slot]) ? outs[slot] : null;
    const linkIds = Array.isArray(od?.linkIds) ? od.linkIds : null;
    if (linkIds && linkIds.length > 0) {
      return resolveUiLink(child, toInvariantString(linkIds[0]), ctx, depth + 1);
    }
  }
  return [`${scope.prefix}${originId}`, slot];
}

/**
 * Convert a LiteGraph UI workflow (`nodes` + `links`, with optional `definitions.subgraphs`)
 * into an API-compatible graph, dropping muted nodes, passing through bypassed nodes,
 * unwrapping Reroute/GetNode/SetNode/PrimitiveNode, and expanding subgraphs up to depth 4.
 */
function convertComfyUiWorkflow(workflowInput) {
  if (typeof workflowInput === 'string' && !workflowInput.includes('"nodes"')) return null;
  const wf = deserializeLooseJson(workflowInput);
  if (!isUiWorkflowObject(wf)) return null;

  const ctx = {
    subgraphDefs: new Map(),
    setNodes: new Map(),
    childScopes: new Map(),
    totalNodes: 0
  };
  const subgraphs = Array.isArray(wf.definitions?.subgraphs) ? wf.definitions.subgraphs : [];
  for (const def of subgraphs) {
    if (!isPlainObject(def)) continue;
    const id = toInvariantString(def.id);
    if (id) ctx.subgraphDefs.set(id, def);
  }

  const root = buildUiScope(wf.nodes, wf.links, '', null, null, null, MAX_UI_NODES);
  if (root.nodes.size === 0) return null;
  ctx.totalNodes = root.nodes.size;

  const allScopes = [];
  collectUiScopes(root, ctx, allScopes, 0);
  for (const sc of allScopes) {
    for (const node of sc.nodes.values()) {
      if (uiNodeMode(node) === 2 || toInvariantString(node.type) !== 'SetNode') continue;
      const name = uiFirstWidgetString(node);
      if (name && !ctx.setNodes.has(name)) ctx.setNodes.set(name, { scope: sc, node });
    }
  }

  const graph = {};
  for (const sc of allScopes) {
    for (const [key, node] of sc.nodes.entries()) {
      const mode = uiNodeMode(node);
      if (mode === 2 || mode === 4) continue;
      const type = toInvariantString(node.type);
      if (UI_SKIP_NODE_TYPES.has(type)) continue;

      const inputs = {};
      labelUiWidgets(node, type, inputs);
      if (Array.isArray(node.inputs)) {
        for (const inp of node.inputs) {
          if (!isPlainObject(inp)) continue;
          const name = toInvariantString(inp.name);
          const linkId = toInvariantString(inp.link);
          if (!name || !linkId) continue;
          const resolved = resolveUiLink(sc, linkId, ctx, 0);
          if (resolved !== null && resolved !== undefined) inputs[name] = resolved;
        }
      }
      graph[`${sc.prefix}${key}`] = { class_type: type, inputs, _ui: true };
    }
  }
  return Object.keys(graph).length > 0 ? graph : null;
}

function isExcludedLoaderType(lowType) {
  if (!lowType) return false;
  return (
    lowType.includes('lora') || lowType.includes('vae') || lowType.includes('clip') ||
    lowType.includes('controlnet') || lowType.includes('upscale') || lowType.includes('ipadapter') ||
    lowType.includes('embedding') || lowType.includes('hypernet') || lowType.includes('style') ||
    lowType.includes('pulid') || lowType.includes('instantid') || lowType.includes('insightface') ||
    lowType.includes('detailer') || lowType.includes('yolo') || lowType.includes('sam') ||
    lowType.includes('seedvr') || lowType.includes('detector') || lowType.includes('tagger') ||
    lowType.includes('llm') || lowType.includes('llama') || lowType.includes('qwente') ||
    lowType.includes('vosr') || lowType.includes('caption')
  );
}

function isMainModelLoaderType(classType) {
  if (!classType) return false;
  const low = classType.toLowerCase();
  if (isExcludedLoaderType(low)) return false;
  return (
    low.includes('checkpoint') || low.includes('unet') || low.includes('diffusionmodel') ||
    low.includes('diffusion_model') || low.includes('modelloader') || low.includes('model_loader') ||
    low.includes('loadmodel') || low.includes('efficient loader') || low.includes('eff. loader') ||
    low.includes('ckpt') || low.includes('hfloader') || low.includes('ditloader')
  );
}

function comfyModelHeuristic(graph) {
  const ordered = orderedGraphEntries(graph);
  for (const [, node] of ordered) {
    const inputs = comfyInputs(node);
    if (!inputs || !isMainModelLoaderType(comfyClassType(node))) continue;
    const v = comfyLoaderModelValue(graph, node, inputs);
    if (v && !isNonGenerativeModelName(v)) return v;
  }
  const strictKeys = ['ckpt_name', 'unet_name', 'base_ckpt_name', 'checkpoint_name', 'diffusion_model'];
  for (const [, node] of ordered) {
    const inputs = comfyInputs(node);
    if (!inputs || isExcludedLoaderType(comfyClassType(node).toLowerCase())) continue;
    for (const sk of strictKeys) {
      const sv = inputs[sk];
      if (typeof sv === 'string' && sv.trim() && sv.trim().toLowerCase() !== 'none') {
        const name = cleanMainModelName(sv);
        if (name && !isNonGenerativeModelName(name)) return name;
      }
    }
  }
  for (const [, node] of ordered) {
    const inputs = comfyInputs(node);
    if (!inputs || isExcludedLoaderType(comfyClassType(node).toLowerCase())) continue;
    for (const [key, val] of Object.entries(inputs)) {
      if (typeof val !== 'string' || !looksLikeModelFile(val)) continue;
      const kl = key.toLowerCase();
      if (kl.includes('lora') || isSideModelInputKey(kl)) continue;
      const name = cleanMainModelName(val);
      if (name && !isNonGenerativeModelName(name)) return name;
    }
  }
  return '';
}

function isJunkComfyText(s) {
  if (s.length < 2) return true;
  const c0 = s[0];
  if ((c0 === '{' || c0 === '[') && (s.includes('":') || s.includes('": '))) return true;
  if (s.includes('b64_json') || s.includes('"inlineData"') || s.includes('base64,')) return true;
  if (isNumericLiteral(s)) return true;
  if (JUNK_PATH_RE.test(s) && !s.includes('\n')) return true;
  const low = s.toLowerCase();
  if (!s.includes('\n') && (low.includes('%date') || low.includes('%time') || low.includes('%seed%'))) return true;
  if (!s.includes(' ') && !s.includes('\n') && JUNK_FILE_EXTS.some(ext => low.endsWith(ext))) return true;
  return false;
}

function collectFallbackTexts(graph) {
  const posFound = [];
  const negFound = [];
  const posSeen = new Set();
  const negSeen = new Set();
  for (const [, node] of orderedGraphEntries(graph)) {
    const inputs = comfyInputs(node);
    if (!inputs) continue;
    const isLoader = comfyClassType(node).toLowerCase().includes('loader');
    for (const [key, val] of Object.entries(inputs)) {
      if (typeof val !== 'string') continue;
      const kl = key.toLowerCase();
      const isNeg = kl.startsWith('negative') || DUAL_NEG_KEYS.includes(kl);
      const isPos = kl.startsWith('positive') || DUAL_POS_KEYS.includes(kl);
      if (!isPos && !isNeg && ((isLoader && !val.toLowerCase().includes('<lora:')) || !isComfyTextKey(key))) continue;
      const s = val.trim();
      if (!looksLikePromptText(s) || isJunkComfyText(s)) continue;
      if (isNeg) {
        if (!negSeen.has(s)) { negSeen.add(s); negFound.push(s); }
      } else if (!posSeen.has(s)) {
        posSeen.add(s);
        posFound.push(s);
      }
    }
  }
  return {
    positive: posFound.join('\n---\n'),
    negative: negFound.join('\n---\n')
  };
}

function splitA1111Text(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized || normalized.startsWith('{')) return { positive: '', negative: '' };
  const stepsIdx = normalized.startsWith('Steps: ') ? 0 : normalized.lastIndexOf('\nSteps: ');
  const head = stepsIdx >= 0 ? normalized.slice(0, stepsIdx) : normalized;
  const negMark = 'Negative prompt:';
  const negIdx = head.startsWith(negMark) ? 0 : head.indexOf(`\n${negMark}`);
  const positive = (negIdx >= 0 ? head.slice(0, negIdx) : head).trim();
  const negative = negIdx >= 0 ? head.slice(negIdx).trim().slice(negMark.length).trim() : '';
  return { positive, negative };
}

function mergeMissingParams(target, source) {
  if (!isPlainObject(source)) return;
  for (const [key, val] of Object.entries(source)) {
    const low = key.trim().toLowerCase();
    if (!low || low === 'model' || low === 'model family') continue;
    if (!hasOwn(target, key) && val !== undefined) target[key] = val;
  }
}

/**
 * Parse ComfyUI workflow, prompt, and optional A1111 parameters text into
 * normalized Eagle MultiView generation metadata with model & family hoisted.
 */
function parseComfy(workflowText, promptText, parametersText = '') {
  const promptObj = parseLooseJsonObject(promptText);
  const workflowObj = parseLooseJsonObject(workflowText);
  let apiGraph = parseComfyApiGraph(promptObj);
  if (!apiGraph && !isUiWorkflowObject(workflowObj)) {
    apiGraph = parseComfyApiGraph(workflowObj);
  }
  if (!apiGraph && !isUiWorkflowObject(workflowObj)) return null;

  const paramsText = String(parametersText ?? '').trim();
  let model = '';
  let positive = '';
  let negative = '';
  let params = {};
  let loras = [];
  let zeroedPositive = false;
  let zeroedNegative = false;

  // Step 1: API prompt graph
  if (apiGraph) {
    const apiRes = analyzeComfyGraphInternal(apiGraph);
    model = apiRes.model;
    positive = apiRes.positive;
    negative = apiRes.negative;
    params = { ...apiRes.params };
    loras = [...apiRes.loras];
    zeroedPositive = apiRes.zeroedPositive;
    zeroedNegative = apiRes.zeroedNegative;
  }

  // Step 2: UI workflow graph when API graph is absent or lacked model
  let uiGraph = null;
  let uiTried = !isUiWorkflowObject(workflowObj);
  if (!uiTried && (!apiGraph || !model)) {
    uiGraph = convertComfyUiWorkflow(workflowObj);
    uiTried = true;
    if (uiGraph) {
      const uiRes = analyzeComfyGraphInternal(uiGraph);
      if (!model && uiRes.model) model = uiRes.model;
      if (!positive && !negative && !paramsText && !zeroedPositive && !zeroedNegative) {
        positive = uiRes.positive;
        negative = uiRes.negative;
        zeroedPositive = zeroedPositive || uiRes.zeroedPositive;
        zeroedNegative = zeroedNegative || uiRes.zeroedNegative;
      }
      if (Object.keys(params).length === 0) params = { ...uiRes.params };
      else mergeMissingParams(params, uiRes.params);
      if (loras.length === 0 && uiRes.loras.length > 0) loras = [...uiRes.loras];
    }
  }

  // Step 3: A1111-style parameters block (e.g. Save Image with Metadata node)
  if (paramsText) {
    if (!model) {
      const pm = extractOtherAIModel(paramsText);
      if (pm && !isNonGenerativeModelName(pm)) model = pm;
    }
    const a1111 = parseA1111(paramsText);
    if (!positive && !negative) {
      if (a1111) {
        positive = a1111.positive || '';
        negative = a1111.negative || '';
      } else {
        const split = splitA1111Text(paramsText);
        positive = split.positive;
        negative = split.negative;
      }
    }
    if (a1111) {
      mergeMissingParams(params, a1111.params);
      if (loras.length === 0 && Array.isArray(a1111.loras) && a1111.loras.length > 0) {
        loras = [...a1111.loras];
      }
    }
  }

  // Step 4: Heuristic model fallback & safe fallback text collection
  if (!model) {
    if (apiGraph) model = comfyModelHeuristic(apiGraph);
    if (!model) {
      if (!uiTried) {
        uiGraph = convertComfyUiWorkflow(workflowObj);
        uiTried = true;
      }
      if (uiGraph) model = comfyModelHeuristic(uiGraph);
    }
  }
  if (!positive && !negative && !zeroedPositive && !zeroedNegative) {
    const apiFb = apiGraph ? collectFallbackTexts(apiGraph) : null;
    const uiFb = uiGraph ? collectFallbackTexts(uiGraph) : null;
    const fb = (apiFb && (apiFb.positive || apiFb.negative)) ? apiFb : uiFb;
    if (fb) {
      positive = fb.positive;
      negative = fb.negative;
    }
  }

  const result = {
    format: 'ComfyUI',
    positive,
    negative,
    params,
    loras,
    workflow: workflowObj || promptObj
  };
  return attachModelMetadata(result, 'comfyui', model, { alreadyClean: true });
}

module.exports = {
  parseComfy,
  analyzeComfyGraph,
  convertComfyUiWorkflow,
  parseLooseJsonObject
};
