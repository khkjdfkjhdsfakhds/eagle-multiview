'use strict';

(function exposeAIModelMetadata(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVAIModelMetadata = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const MAX_MODEL_NAME_LENGTH = 80;
  const API_MODEL_PREFIX = 'API: ';
  const OTHER_API_FAMILY = '其它 API';
  const OTHER_FAMILY = '其它模型';
  const NAI_UNKNOWN_FAMILY = 'NovelAI（未知型号）';
  const NAI_HASH_FAMILIES = Object.freeze({
    // V5
    '0ADF9AB7': 'NAI V5 Full',
    '81E2A1BD': 'NAI V5 Full',
    '70AB5786': 'NAI V5 Full Turbo',
    '93F4BD30': 'NAI V5 Full Turbo',
    DB276663: 'NAI V5 Curated',
    AD5A716B: 'NAI V5 Curated',
    '657484A5': 'NAI V5 Full Inpainting',
    // V4.5
    '4BDE2A90': 'NAI V4.5 Full',
    B9F340FD: 'NAI V4.5 Full',
    F3D95188: 'NAI V4.5 Full',
    C02D4F98: 'NAI V4.5 Curated',
    B5A2A797: 'NAI V4.5 Curated',
    '5AB81C7C': 'NAI V4.5 Curated',
    '1229B44F': 'NAI V4.5 Full Inpainting',
    // V4
    '37442FCA': 'NAI V4 Full',
    '79F47848': 'NAI V4 Full',
    '4F49EC75': 'NAI V4 Full',
    CA4B7203: 'NAI V4 Full',
    F6302A9D: 'NAI V4 Full',
    F6E18726: 'NAI V4 Curated',
    '7ABFFA2A': 'NAI V4 Curated',
    C1CCBA86: 'NAI V4 Curated',
    '770A9E12': 'NAI V4 Curated',
    // V3 & V3 Furry
    C1E1DE52: 'NAI V3',
    '7BCCAA2C': 'NAI V3',
    B0BDF6C1: 'NAI V3',
    '1120E6A9': 'NAI V3',
    '8BA2AF87': 'NAI V3',
    '9CC2F394': 'NAI V3 Furry',
    '4BE8C60C': 'NAI V3 Furry',
    C8704949: 'NAI V3 Furry',
    '37C2B166': 'NAI V3 Furry',
    F306816B: 'NAI V3 Furry'
  });
  const NAI_FURRY_API_RE = /nai-diffusion-furry-(\d+)(?:-(\d+))?(?:-preview)?(-medium|-turbo)?(-inpainting)?/;
  const NAI_API_NAME_RE = /nai-diffusion-(\d+)(?:-(\d+))?(?:-(full|curated|furry))?(?:-preview)?(-medium|-turbo)?(-inpainting)?/;
  const NAI_HASH_RE = /(?:v\d+(?:\.\d+)?(?:next)?|xl)\s+([0-9a-f]{8})/i;
  const NAI_VERSION_RE = /(?:novelai diffusion v|naiv)(\d+(?:\.\d+)?)/;
  const MODEL_FILE_EXTS = ['.safetensors', '.ckpt', '.sft', '.pt', '.pth', '.bin', '.gguf'];
  const GENERIC_MODEL_STEM_RE = /^(?:model|models|transformer|transformers|diffusion_pytorch_model|diffusion_model|pytorch_model|unet|dit|turbo|base|main|checkpoint|ckpt|weights?|model[-_.]fp16)$/i;
  const SHARDED_MODEL_STEM_RE = /-\d{5}-of-\d{5}$/;
  const GENERIC_MODEL_DIR_RE = /^(?:models?|diffusion_models|unet|unets|checkpoints?|transformers?|dit|stable-diffusion|comfyui|[a-z]:)$/i;
  const FAMILY_FLAT_RE = /[\s_\-.,()[\]/\\]+/g;
  const FAM_SAM_RE = / sam\d*[a-z]? /;
  const FAM_QWEN_LLM_RE = / (?:vl|instruct|abliterated|mmproj|qwen[23]\d*[a-z]*) /;
  const FAM_ANIMA_RE = /anima(?:(?=\d)|(?= )(?! pencil )|(?=yume|pulse))/;
  const FAM_ILLU_RE = /illu(?:st)?(?=[0-9 ]|xl)/;
  const FAM_Z_IMAGE_RE = / z ?image/;
  const ILLUSTRIOUS_SUFFIX_RE = /_il(?:v?\d)/;
  const A1111_MODEL_RE = /(?:^|[,\r\n])[ \t]*Model[ \t]*:[ \t]*([^\s,\r\n][^,\r\n]*)/i;
  const JSON_MODEL_NAME_RE = /"model_name"\s*:\s*"([^"]+)"/i;
  const SWARM_MODEL_RE = /"model"\s*:\s*"([^"]+)"/;
  const CIVITAI_MODEL_NAME_RE = /"modelName"\s*:\s*"([^"]+)"/;
  const CIVITAI_MODEL_VERSION_RE = /"modelVersionName"\s*:\s*"([^"]*)"/;
  const CIVITAI_SCAN_WINDOW = 4096;
  const SWARM_SCAN_WINDOW = 65536;
  const API_FAMILY_RULES = [
    ['GPT Image（API）', 'gptimage', 'dalle', 'openai', 'gpt4o', 'chatgpt', 'sora'],
    ['Gemini（API）', 'gemini', 'imagen', 'nanobanana', 'banana', 'google', 'flashlite'],
    ['Seedream（API）', 'seedream', 'seededit', 'doubao', 'bytedance', 'jimeng', 'dreamina', '即梦', '豆包'],
    ['FLUX（API）', 'flux', 'kontext', 'bfl'],
    ['Ideogram（API）', 'ideogram'],
    ['Recraft（API）', 'recraft'],
    ['Kling（API）', 'kling', 'kolors', '可灵'],
    ['MiniMax（API）', 'minimax', 'hailuo', 'image01', '海螺'],
    ['Stability（API）', 'stability', 'stableimage', 'sd35', 'sd3', 'stablediffusion'],
    ['Midjourney（API）', 'midjourney', 'niji'],
    ['NovelAI（API）', 'naidiffusion', 'novelai'],
    ['Qwen / 万相（API）', 'qwen', 'wanx', 'wan2', 'tongyi', '通义', '万相']
  ];
  const NON_GENERATIVE_FLAT_KEYWORDS = [
    'yolo', 'groundingdino', 'esrgan', 'seedvr', 'upscale', 'remacri', 'ultrasharp',
    'swinir', 'vosr', 'nmkd', 'birefnet', 'rmbg', 'depthanything', 'dwpose', 'openpose',
    'controlnet', 'lllite', 'ipadapter', 'clipvision', 'florence', 'wd14', 'tagger',
    'joycaption', 'llava', 'gemma', 'huihui', 'segmentanything'
  ];
  const NON_GENERATIVE_TOKENS = [' sr ', ' segm ', ' bbox ', ' 4x ', ' llama '];

  /** Trim a model name and cap at 80 UTF-16 code units without splitting surrogate pairs. */
  function truncateModelName(value) {
    const s = String(value ?? '').trim();
    if (s.length <= MAX_MODEL_NAME_LENGTH) return s;
    let cut = MAX_MODEL_NAME_LENGTH;
    const prev = s.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
    return s.slice(0, cut);
  }

  /** Strip a single known weight file extension (case-insensitive) when a stem remains. */
  function stripModelExt(value) {
    const s = String(value ?? '');
    if (!s) return '';
    const lower = s.toLowerCase();
    for (const ext of MODEL_FILE_EXTS) {
      if (lower.endsWith(ext) && s.length > ext.length) {
        return s.slice(0, s.length - ext.length);
      }
    }
    return s;
  }

  function normalizeSlashAndQuotes(raw) {
    if (raw === null || raw === undefined) return '';
    return String(raw).trim().replace(/^["']+|["']+$/g, '').trim().replace(/\//g, '\\');
  }

  /** Clean a model or LoRA path down to its trimmed basename without extension (<= 80 chars). */
  function cleanModelName(raw) {
    let s = normalizeSlashAndQuotes(raw);
    if (!s) return '';
    const slash = s.lastIndexOf('\\');
    if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1);
    return truncateModelName(stripModelExt(s).trim());
  }

  function isGenericModelStem(stem) {
    return GENERIC_MODEL_STEM_RE.test(stem) || SHARDED_MODEL_STEM_RE.test(stem);
  }

  /** Clean a main checkpoint/UNet path; keep the nearest meaningful parent directory for generic stems. */
  function cleanMainModelName(raw) {
    const s = normalizeSlashAndQuotes(raw).replace(/\\+$/, '');
    if (!s) return '';
    const segments = s.split(/\\+/).filter(Boolean);
    if (!segments.length) return '';
    const last = stripModelExt(segments[segments.length - 1]).trim();
    let name = last;
    if (isGenericModelStem(last)) {
      for (let index = segments.length - 2; index >= 0; index -= 1) {
        const segment = segments[index].trim();
        if (!segment || GENERIC_MODEL_DIR_RE.test(segment)) continue;
        name = `${segment}/${last}`;
        break;
      }
    }
    return truncateModelName(name);
  }

  /**
   * Tokenize a model name on ASCII case/symbol boundaries into a lowercase,
   * space-padded string (e.g. "kirazuriAnima_v40" -> " kirazuri anima v40 ").
   */
  function modelNameTokens(model) {
    const s = String(model ?? '');
    let out = ' ';
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      const lower = code >= 97 && code <= 122;
      const upper = code >= 65 && code <= 90;
      const digit = code >= 48 && code <= 57;
      if (!lower && !upper && !digit) {
        if (!out.endsWith(' ')) out += ' ';
        continue;
      }
      if (upper && i > 0 && !out.endsWith(' ')) {
        const prev = s.charCodeAt(i - 1);
        const prevLower = prev >= 97 && prev <= 122;
        const prevUpper = prev >= 65 && prev <= 90;
        const nextCode = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        const nextLower = nextCode >= 97 && nextCode <= 122;
        if (prevLower || (prevUpper && nextLower)) out += ' ';
      }
      out += upper ? String.fromCharCode(code + 32) : s[i];
    }
    if (!out.endsWith(' ')) out += ' ';
    return out;
  }

  /** Return true when a model name identifies an upscaler, detector, tagger, ControlNet, or non-image LLM/VLM. */
  function isNonGenerativeModelName(model) {
    if (!model || typeof model !== 'string') return false;
    const flat = model.toLowerCase().replace(FAMILY_FLAT_RE, '');
    if (!flat) return false;
    const tokens = modelNameTokens(model);
    if (NON_GENERATIVE_FLAT_KEYWORDS.some(keyword => flat.includes(keyword))) return true;
    if (FAM_SAM_RE.test(tokens) || NON_GENERATIVE_TOKENS.some(tok => tokens.includes(tok))) return true;
    if (flat.startsWith('4x') || flat.startsWith('2x')) return true;
    if (FAM_QWEN_LLM_RE.test(tokens) && !(flat.includes('image') || flat.includes('mage') || flat.includes('edit'))) {
      return true;
    }
    return false;
  }

  function formatNaiApiFamily(major, minor, variant, turbo, inpainting) {
    const ver = minor ? `${major}.${minor}` : major;
    let name = `NAI V${ver}`;
    if (variant && !(ver === '3' && variant !== 'furry')) {
      name += ` ${variant[0].toUpperCase()}${variant.slice(1)}`;
    }
    if (turbo) name += ' Turbo';
    if (inpainting) name += ' Inpainting';
    return name;
  }

  /** Classify a NovelAI model or Source string into its canonical NAI family label. */
  function classifyNaiFamily(model) {
    const text = String(model ?? '').trim();
    const low = text.toLowerCase();
    if (!low || low === 'cleaned' || low === 'novelai') return NAI_UNKNOWN_FAMILY;

    const furryMatch = low.match(NAI_FURRY_API_RE);
    if (furryMatch) {
      return formatNaiApiFamily(furryMatch[1], furryMatch[2], 'furry', furryMatch[3], furryMatch[4]);
    }

    const apiMatch = low.match(NAI_API_NAME_RE);
    if (apiMatch) {
      return formatNaiApiFamily(apiMatch[1], apiMatch[2], apiMatch[3], apiMatch[4], apiMatch[5]);
    }

    const hashMatch = text.match(NAI_HASH_RE);
    if (hashMatch) {
      const known = NAI_HASH_FAMILIES[hashMatch[1].toUpperCase()];
      if (known) return known;
    }

    if (low.includes('stable diffusion xl')) return 'NAI V3';
    if (low.includes('naiv4next')) return 'NAI V4.5（其它）';
    const verMatch = low.match(NAI_VERSION_RE);
    if (verMatch) return `NAI V${verMatch[1]}（其它）`;
    return NAI_UNKNOWN_FAMILY;
  }

  /** Group a ComfyUI API image model name ("API: <model>") into its provider family. */
  function classifyApiFamily(model) {
    const text = String(model ?? '');
    const rest = text.startsWith(API_MODEL_PREFIX) ? text.slice(API_MODEL_PREFIX.length) : text;
    const flat = rest.toLowerCase().replace(FAMILY_FLAT_RE, '');
    if (!flat) return OTHER_API_FAMILY;
    for (const [family, ...keywords] of API_FAMILY_RULES) {
      if (keywords.some(keyword => flat.includes(keyword))) return family;
    }
    return OTHER_API_FAMILY;
  }

  /** Classify a local open-weight model name into its base architecture series. */
  function classifySeriesFamily(model) {
    const text = String(model ?? '');
    const low = text.toLowerCase();
    const flat = low.replace(FAMILY_FLAT_RE, '');
    if (!flat || isNonGenerativeModelName(text)) return OTHER_FAMILY;
    const tokens = modelNameTokens(text);

    if (flat.includes('qwen')) {
      if (flat.includes('edit')) return 'Qwen Image Edit';
      if (flat.includes('qwenimage21') || flat.includes('qwen21')) return 'Qwen Image 2.1';
      return 'Qwen Image';
    }
    if (tokens.includes(' moss')) return 'MOSS Image';
    if (flat.includes('krea2') || flat.includes('kera2')) return 'Krea 2';
    if (flat.includes('animagine')) return 'Animagine XL';
    if (FAM_ANIMA_RE.test(tokens) || flat.includes('novaanimeam')) return 'Anima';
    if (flat.includes('minimax') || flat.includes('h3image')) return 'MiniMax H3';
    if (tokens.includes(' flux2') || (tokens.includes(' flux ') && flat.includes('flux2'))) return 'FLUX.2';
    if (tokens.includes(' flux')) return 'FLUX';
    if (FAM_Z_IMAGE_RE.test(tokens)) return 'Z-Image';
    if (tokens.includes(' pony')) return 'Pony';
    if (flat.includes('noob') || flat.includes('naixl') || flat.includes('shadowforge') || flat.includes('shadowneoforge')) {
      return 'NoobAI';
    }
    if (
      flat.includes('illustri') ||
      FAM_ILLU_RE.test(tokens) ||
      ILLUSTRIOUS_SUFFIX_RE.test(low) ||
      flat.includes('oneobsession') ||
      flat.includes('plantmilk') ||
      flat.includes('miaomiao')
    ) {
      return 'Illustrious';
    }
    if (flat.includes('sdxl')) return 'SDXL';
    return OTHER_FAMILY;
  }

  /** Classify a model name into its readable Model family based on source format. */
  function classifyModelFamily(source, model) {
    const m = String(model ?? '').trim();
    const src = String(source ?? '').trim().toLowerCase();
    if (!m || src === 'none') return '';
    if (src === 'novelai') return classifyNaiFamily(m);
    if (m.startsWith(API_MODEL_PREFIX)) return classifyApiFamily(m);
    return classifySeriesFamily(m);
  }

  function isNaiPlaceholderModel(value) {
    const t = String(value ?? '').trim();
    return !t || /^novelai$/i.test(t) || /^cleaned$/i.test(t);
  }

  /**
   * Return true when value is an explicit non-placeholder NovelAI model identifier
   * (e.g. "NovelAI Diffusion V5 0ADF9AB7", "DiffusionModelMetaName.NAIv5 DB276663",
   * "Stable Diffusion XL C1E1DE52", or "nai-diffusion-*").
   */
  function isExplicitNovelAIModelName(value) {
    const text = String(value ?? '').trim();
    if (isNaiPlaceholderModel(text)) return false;
    const low = text.toLowerCase();
    if (NAI_FURRY_API_RE.test(low) || NAI_API_NAME_RE.test(low) || /\bnai-diffusion-/i.test(low)) {
      return true;
    }
    const hashMatch = text.match(NAI_HASH_RE);
    if (hashMatch && Boolean(NAI_HASH_FAMILIES[hashMatch[1].toUpperCase()])) return true;
    return low.includes('naiv4next') || NAI_VERSION_RE.test(low);
  }

  function parseJsonObject(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function readObjString(obj, key) {
    if (!obj || !Object.prototype.hasOwnProperty.call(obj, key)) return '';
    const value = obj[key];
    if (value === null || value === undefined || typeof value === 'object') return '';
    return String(value).trim();
  }

  function isNovelAISourceValue(value) {
    const text = String(value ?? '').trim();
    if (!text) return false;
    return isExplicitNovelAIModelName(text) || /\bnovelai\b|\bstable diffusion xl\b|diffusionmodelmetaname\.naiv|\bnai-diffusion-/i.test(text);
  }

  /**
   * Extract a NovelAI model identifier by priority:
   * Source -> Comment.source -> Comment.model_name+model_hash -> Comment.model -> v4_prompt -> Software -> placeholder/NovelAI.
   */
  function extractNovelAIModel(options = {}) {
    const { source, commentData, software } = options && typeof options === 'object' ? options : {};
    const src = String(source ?? '').trim();
    const recognizedSrc = isNovelAISourceValue(src);
    if (!isNaiPlaceholderModel(src) && recognizedSrc) return truncateModelName(src);

    const obj = parseJsonObject(commentData);
    if (obj) {
      const commentSource = readObjString(obj, 'source');
      if (!isNaiPlaceholderModel(commentSource)) return truncateModelName(commentSource);

      const modelName = readObjString(obj, 'model_name');
      const modelHash = readObjString(obj, 'model_hash');
      if (modelName && (!isNaiPlaceholderModel(modelName) || modelHash)) {
        const combined = modelHash && !modelName.toLowerCase().includes(modelHash.toLowerCase())
          ? `${modelName} ${modelHash}`
          : modelName;
        return truncateModelName(combined);
      }

      const commentModel = readObjString(obj, 'model');
      if (!isNaiPlaceholderModel(commentModel)) return truncateModelName(commentModel);

      if (Object.prototype.hasOwnProperty.call(obj, 'v4_prompt') && (!src || (!recognizedSrc && !isNaiPlaceholderModel(src)))) {
        return 'NovelAI V4+';
      }
    }

    const sw = String(software ?? '').trim();
    if ((/diffusion/i.test(sw) && /novelai/i.test(sw)) || isExplicitNovelAIModelName(sw)) {
      return truncateModelName(sw);
    }
    return (recognizedSrc || isNaiPlaceholderModel(src) ? src : '') || 'NovelAI';
  }

  function findEnclosingBraceStart(text, fromIndex, minIndex) {
    let depth = 0;
    for (let i = fromIndex; i >= minIndex; i -= 1) {
      const ch = text[i];
      if (ch === '}') depth += 1;
      else if (ch === '{') {
        if (depth === 0) return i;
        depth -= 1;
      }
    }
    return minIndex;
  }

  function findEnclosingBraceEnd(text, fromIndex, maxIndex) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = fromIndex; i < maxIndex; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        if (depth === 0) return i + 1;
        depth -= 1;
      }
    }
    return maxIndex;
  }

  function formatCivitaiModel(name, version) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) return '';
    const cleanVer = typeof version === 'string' ? version.trim() : '';
    return truncateModelName(cleanVer ? `${cleanName} ${cleanVer}` : cleanName);
  }

  function extractCivitaiCheckpoint(text) {
    if (!text.includes('checkpoint')) return '';
    const typeRe = /"type"\s*:\s*"checkpoint"/g;
    let match;
    while ((match = typeRe.exec(text)) !== null) {
      const start = findEnclosingBraceStart(text, match.index - 1, Math.max(0, match.index - CIVITAI_SCAN_WINDOW));
      const afterType = match.index + match[0].length;
      const end = findEnclosingBraceEnd(text, afterType, Math.min(text.length, afterType + CIVITAI_SCAN_WINDOW));
      const slice = text.slice(start, end);
      if (slice.startsWith('{') && slice.endsWith('}')) {
        const parsed = parseJsonObject(slice);
        if (parsed && parsed.type === 'checkpoint') {
          const formatted = formatCivitaiModel(parsed.modelName, parsed.modelVersionName);
          if (formatted) return formatted;
        }
      }
      const nameMatch = slice.match(CIVITAI_MODEL_NAME_RE);
      if (nameMatch) {
        const verMatch = slice.match(CIVITAI_MODEL_VERSION_RE);
        const formatted = formatCivitaiModel(nameMatch[1], verMatch ? verMatch[1] : '');
        if (formatted) return formatted;
      }
      if (end > typeRe.lastIndex) typeRe.lastIndex = end;
    }
    return '';
  }

  function extractSwarmModel(text) {
    const idx = text.indexOf('sui_image_params');
    if (idx < 0) return '';
    if (text.trimStart().startsWith('{')) {
      const parsed = parseJsonObject(text);
      const swarmModel = parsed?.sui_image_params?.model;
      if (typeof swarmModel === 'string' && swarmModel.trim()) {
        const cleaned = cleanMainModelName(swarmModel);
        if (cleaned) return cleaned;
      }
    }
    const windowSlice = text.slice(idx, Math.min(text.length, idx + SWARM_SCAN_WINDOW));
    const match = windowSlice.match(SWARM_MODEL_RE);
    return match ? cleanMainModelName(match[1]) : '';
  }

  /** Extract a cleaned model name from A1111, JSON model_name, Civitai resources, or SwarmUI payloads. */
  function extractOtherAIModel(text) {
    if (typeof text !== 'string' || !text) return '';
    for (const pattern of [A1111_MODEL_RE, JSON_MODEL_NAME_RE]) {
      const match = text.match(pattern);
      if (match) {
        const cleaned = cleanMainModelName(match[1]);
        if (cleaned) return cleaned;
      }
    }
    const civitai = extractCivitaiCheckpoint(text);
    if (civitai) return civitai;
    return extractSwarmModel(text);
  }

  /**
   * Return an ordered array of [key, value] entries with Model (1st) and
   * Model family (2nd, omitted when empty or equal to Model) hoisted ahead of
   * case-insensitively deduplicated parameter entries. Returns an array so JS
   * integer-index keys (e.g. "0", "1") cannot jump ahead of "Model".
   */
  function orderedParamEntries(params, model, modelFamily) {
    const cleanModel = truncateModelName(model);
    const cleanFamily = String(modelFamily ?? '').trim();
    const entries = [];
    if (cleanModel) entries.push(['Model', cleanModel]);
    if (cleanFamily && cleanFamily !== cleanModel) entries.push(['Model family', cleanFamily]);

    if (params && typeof params === 'object' && !Array.isArray(params)) {
      const seen = new Set(['model', 'model family']);
      for (const [key, value] of Object.entries(params)) {
        const lowKey = String(key).trim().toLowerCase();
        if (!lowKey || seen.has(lowKey) || value === undefined) continue;
        seen.add(lowKey);
        entries.push([key, value]);
      }
    }
    return entries;
  }

  /**
   * Return a new plain parameter dictionary with Model (1st) and Model family
   * (2nd, omitted when empty or equal to Model) hoisted ahead of deduplicated
   * entries. Note: plain JS objects always iterate non-negative integer-index
   * keys (e.g. "0", "1") before string keys; use orderedParamEntries() for
   * guaranteed display order.
   */
  function normalizeParamsWithModel(params, model, modelFamily) {
    return Object.fromEntries(orderedParamEntries(params, model, modelFamily));
  }

  /**
   * Clean rawModel (unless alreadyClean, NovelAI, or "API: ..."), classify its
   * family, attach result.model / result.modelFamily, and hoist params ordering.
   */
  function attachModelMetadata(result, source, rawModel, options = {}) {
    if (!result || typeof result !== 'object') return result;
    const { alreadyClean = false } = options && typeof options === 'object' ? options : {};
    const src = String(source ?? result.format ?? '').trim();
    const rawText = String(rawModel ?? '').trim();
    const keepVerbatim = alreadyClean || src.toLowerCase() === 'novelai' || rawText.startsWith(API_MODEL_PREFIX);
    const model = rawText ? (keepVerbatim ? truncateModelName(rawText) : cleanMainModelName(rawText)) : '';
    const modelFamily = model ? classifyModelFamily(src, model) : '';
    result.model = model;
    result.modelFamily = modelFamily;
    result.params = normalizeParamsWithModel(result.params, model, modelFamily);
    return result;
  }

  return {
    NAI_HASH_FAMILIES,
    truncateModelName,
    stripModelExt,
    cleanModelName,
    cleanMainModelName,
    modelNameTokens,
    isNonGenerativeModelName,
    classifyNaiFamily,
    classifyApiFamily,
    classifySeriesFamily,
    classifyModelFamily,
    isExplicitNovelAIModelName,
    extractNovelAIModel,
    extractOtherAIModel,
    orderedParamEntries,
    normalizeParamsWithModel,
    attachModelMetadata
  };
});
