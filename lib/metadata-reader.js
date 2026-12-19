'use strict';

const fs = require('node:fs/promises');
const zlib = require('node:zlib');
const MAX_TEXT_CHUNK_BYTES = 1024 * 1024;
const MAX_INFLATED_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_META_SEGMENT_BYTES = 16 * 1024 * 1024;
const { parseNovelAI, parseNovelAIExif, parseA1111, loraWeight, stripExifUserCommentPrefix } = require('../src/novelai-metadata');
const { attachModelMetadata, isExplicitNovelAIModelName } = require('../src/ai-model-metadata');
const { parseComfy, parseLooseJsonObject } = require('./comfy-metadata');

const EXIF_EXTRA_TEXT_TAGS = new Set([0x010d, 0x010e, 0x010f, 0x0110, 0x0131, 0x013b, 0x8298]);
const EXIF_TEXT_TAG_ORDER = [0x9286, 0x9c9c, 0x010f, 0x0110, 0x010e, 0x9c9b, 0x9c9f, 0x013b, 0x8298];
const NAI_WRAPPER_KEYS = ['Title', 'Description', 'Software', 'Source', 'Generation time', 'Comment'];
const NAI_ARTIST_MODEL_RE = /\bNovelAI\b|\bStable Diffusion XL\b|DiffusionModelMetaName\.NAIv|\bnai-diffusion-/i;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
let shiftJisDecoder = null;

function readPngChunks(buffer) {
  const chunks = {};
  if (buffer.length < 24 || buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return chunks;
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    if (offset + length + 12 > buffer.length) break;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    // A crafted file must not stall the main process: oversized text chunks
    // are skipped and decompression stops at a fixed output size.
    if (length > MAX_TEXT_CHUNK_BYTES && /^(tEXt|zTXt|iTXt)$/.test(type)) {
      offset += length + 12;
      continue;
    }
    if (type === 'tEXt') {
      const split = data.indexOf(0);
      if (split >= 0) chunks[data.toString('latin1', 0, split)] = data.toString('utf8', split + 1);
    } else if (type === 'zTXt') {
      const split = data.indexOf(0);
      if (split >= 0 && data[split + 1] === 0) {
        try { chunks[data.toString('latin1', 0, split)] = zlib.inflateSync(data.subarray(split + 2), { maxOutputLength: MAX_INFLATED_TEXT_BYTES }).toString('utf8'); } catch {}
      }
    } else if (type === 'iTXt') {
      const keyEnd = data.indexOf(0);
      if (keyEnd >= 0) {
        let cursor = keyEnd + 1;
        const compressed = data[cursor++] === 1;
        cursor++;
        const languageEnd = data.indexOf(0, cursor);
        if (languageEnd >= 0) {
          cursor = languageEnd + 1;
          const translatedEnd = data.indexOf(0, cursor);
          if (translatedEnd >= 0) {
            cursor = translatedEnd + 1;
            try {
              const value = compressed ? zlib.inflateSync(data.subarray(cursor), { maxOutputLength: MAX_INFLATED_TEXT_BYTES }).toString('utf8') : data.toString('utf8', cursor);
              chunks[data.toString('latin1', 0, keyEnd)] = value;
            } catch {}
          }
        }
      }
    }
    offset += length + 12;
    if (type === 'IEND') break;
  }
  return chunks;
}

function textScanFallback(buffer) {
  const text = buffer.subarray(0, Math.min(buffer.length, 65536)).toString('utf8');
  const marker = text.indexOf('Steps:');
  if (marker < 0) return null;
  let start = marker;
  for (let index = marker - 1; index >= 0; index--) {
    const code = text.charCodeAt(index);
    if (code < 9 || (code > 13 && code < 32)) { start = index + 1; break; }
    if (index === 0) start = 0;
  }
  return text.slice(start, Math.min(start + 8192, text.length));
}


function parseInvoke(text, legacy = false) {
  if (!text) return null;
  if (legacy) {
    const match = String(text).match(/^"?(.*?)"?\s*\[([^\]]+)\]/s);
    if (!match) return null;
    const result = { format: 'InvokeAI', positive: match[1].trim(), negative: '', params: {}, loras: [], workflow: null };
    for (const [regex, key] of [[/seed:(\d+)/, 'Seed'], [/-s(\d+)/, 'Steps'], [/-W(\d+)/, 'Width'], [/-H(\d+)/, 'Height'], [/-C([\d.]+)/, 'CFG scale'], [/-A([\w_]+)/, 'Sampler']]) { const found = match[2].match(regex); if (found) result.params[key] = found[1]; }
    if (result.params.Width && result.params.Height) result.params.Size = `${result.params.Width}x${result.params.Height}`;
    delete result.params.Width; delete result.params.Height;
    return attachModelMetadata(result, 'other_ai', '');
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const result = { format: 'InvokeAI', positive: data.positive_prompt || data.prompt || '', negative: data.negative_prompt || '', params: {}, loras: [], workflow: null };
    for (const [source, target] of [['cfg_scale', 'CFG scale'], ['steps', 'Steps'], ['seed', 'Seed'], ['scheduler', 'Sampler'], ['strength', 'Denoising strength']]) if (data[source] !== undefined) result.params[target] = String(data[source]);
    const modelCandidate = data.model?.name || data.model?.model_name || (typeof data.model === 'string' ? data.model : '') || data.model_name || '';
    if (data.vae?.name) result.params.VAE = String(data.vae.name);
    if (data.width && data.height) result.params.Size = `${data.width}x${data.height}`;
    if (Array.isArray(data.loras)) result.loras = data.loras.map(lora => ({ name: String(lora.name || lora.lora?.name || '?'), weight: loraWeight(lora.weight ?? lora.strength) }));
    return attachModelMetadata(result, 'other_ai', modelCandidate);
  } catch { return null; }
}

function decodeTextBytes(buf) {
  if (!buf || !buf.length) return '';
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    return Buffer.isBuffer(buf) ? buf.toString('latin1') : Buffer.from(buf).toString('latin1');
  }
}

function decodeShiftJis(buf) {
  if (!buf || !buf.length) return '';
  try {
    shiftJisDecoder ||= new TextDecoder('shift_jis');
    return shiftJisDecoder.decode(buf);
  } catch {
    return decodeTextBytes(buf);
  }
}

function decodeUtf16BE(buf) {
  const evenLen = buf.length & ~1;
  if (evenLen <= 0) return '';
  const copy = Buffer.from(buf.subarray(0, evenLen));
  copy.swap16();
  return copy.toString('utf16le');
}

function commonCharScore(str) {
  let score = 0;
  const n = Math.min(str.length, 4096);
  for (let i = 0; i < n; i += 1) {
    const c = str.charCodeAt(i);
    if (
      (c >= 0x20 && c < 0x7f) || c === 10 || c === 13 ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3040 && c <= 0x30ff) ||
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0xff00 && c <= 0xffef) ||
      (c >= 0xac00 && c <= 0xd7af)
    ) {
      score += 1;
    }
  }
  return score;
}

function decodeUtf16Guess(slice, tiffLe) {
  const evenLen = slice.length & ~1;
  if (evenLen <= 0) return '';
  const bytes = slice.subarray(0, evenLen);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16BE(bytes.subarray(2));

  let evenZero = 0;
  let oddZero = 0;
  const n = Math.min(evenLen, 8192);
  for (let i = 0; i < n; i += 1) {
    if (bytes[i] === 0) {
      if ((i & 1) === 0) evenZero += 1;
      else oddZero += 1;
    }
  }
  if (evenZero > oddZero * 2) return decodeUtf16BE(bytes);
  if (oddZero > evenZero * 2) return bytes.toString('utf16le');

  const be = decodeUtf16BE(bytes);
  const le = bytes.toString('utf16le');
  const sb = commonCharScore(be);
  const sl = commonCharScore(le);
  if (sb === sl) return tiffLe ? le : be;
  return sb > sl ? be : le;
}

function decodeAutoText(slice, tiffLe) {
  if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
    return decodeTextBytes(slice.subarray(3));
  }
  if (slice.length >= 2 && ((slice[0] === 0xff && slice[1] === 0xfe) || (slice[0] === 0xfe && slice[1] === 0xff))) {
    return decodeUtf16Guess(slice, tiffLe);
  }
  let zeros = 0;
  const n = Math.min(slice.length, 4096);
  for (let i = 0; i < n; i += 1) {
    if (slice[i] === 0) zeros += 1;
  }
  if (n >= 4 && zeros * 4 >= n) return decodeUtf16Guess(slice, tiffLe);
  return decodeTextBytes(slice);
}

function decodeExifUserComment(data, off, len, tiffLe) {
  if (len <= 0) return '';
  const raw = data.subarray(off, off + len);
  if (raw.length >= 8) {
    const prefix = raw.subarray(0, 8).toString('latin1');
    if (prefix === 'ASCII\0\0\0') return decodeTextBytes(raw.subarray(8));
    if (prefix === 'UNICODE\0') return decodeUtf16Guess(raw.subarray(8), tiffLe);
    if (prefix === 'JIS\0\0\0\0\0') return decodeShiftJis(raw.subarray(8));
    let allZero = true;
    for (let i = 0; i < 8; i += 1) {
      if (raw[i] !== 0) { allZero = false; break; }
    }
    if (allZero) return decodeAutoText(raw.subarray(8), tiffLe);
  }
  return decodeAutoText(raw, tiffLe);
}

function parseExifIfd(data, baseOff, ifdOff, little, readU16, readU32, tags, visited, depth) {
  if (depth > 4 || ifdOff <= 0 || visited.has(ifdOff)) return;
  visited.add(ifdOff);
  const p = baseOff + ifdOff;
  if (p < baseOff || p + 2 > data.length) return;
  const count = readU16(p);
  if (count > 512) return;
  for (let i = 0; i < count; i += 1) {
    const e = p + 2 + i * 12;
    if (e + 12 > data.length) return;
    const tag = readU16(e);
    const type = readU16(e + 2);
    const cnt = readU32(e + 4);
    if (tag === 0x8769) {
      parseExifIfd(data, baseOff, readU32(e + 8), little, readU16, readU32, tags, visited, depth + 1);
      continue;
    }
    const unit = (type === 3 || type === 8) ? 2 : (type === 4 || type === 9 || type === 11) ? 4 : (type === 5 || type === 10 || type === 12) ? 8 : 1;
    const size = cnt * unit;
    if (size <= 0 || size > MAX_META_SEGMENT_BYTES) continue;
    const isText = type === 2 || tag === 0x9286 || (tag >= 0x9c9b && tag <= 0x9c9f) || ((type === 7 || type === 1) && EXIF_EXTRA_TEXT_TAGS.has(tag));
    if (!isText) continue;
    const vOff = size <= 4 ? e + 8 : baseOff + readU32(e + 8);
    if (vOff < baseOff || vOff > data.length || size > data.length - vOff) continue;
    let val;
    if (tag === 0x9286) val = decodeExifUserComment(data, vOff, size, little);
    else if (tag >= 0x9c9b && tag <= 0x9c9f) val = data.subarray(vOff, vOff + (size & ~1)).toString('utf16le');
    else val = decodeTextBytes(data.subarray(vOff, vOff + size));
    val = val.replace(/\0+$/, '').trim();
    if (val.length > 0 && tags[tag] === undefined) tags[tag] = val;
  }
}

function parseExifTags(data, tags = {}) {
  if (!Buffer.isBuffer(data)) return tags;
  const baseOff = data.length >= 6 && data.subarray(0, 6).toString('ascii') === 'Exif\0\0' ? 6 : 0;
  if (data.length < baseOff + 8) return tags;
  const byteOrder = data.subarray(baseOff, baseOff + 2).toString('ascii');
  if (byteOrder !== 'II' && byteOrder !== 'MM') return tags;
  const little = byteOrder === 'II';
  const readU16 = off => little ? data.readUInt16LE(off) : data.readUInt16BE(off);
  const readU32 = off => little ? data.readUInt32LE(off) : data.readUInt32BE(off);
  if (readU16(baseOff + 2) !== 42) return tags;
  const ifd0 = readU32(baseOff + 4);
  parseExifIfd(data, baseOff, ifd0, little, readU16, readU32, tags, new Set(), 0);
  return tags;
}

function extractJsonObjects(text, maxCount = 8) {
  const results = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;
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
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        results.push(text.slice(start, i + 1));
        start = -1;
        if (results.length >= maxCount) break;
      }
    }
  }
  return results;
}

function absorbMetaJson(js, forced, chunks) {
  const obj = parseLooseJsonObject(js);
  if (!obj) return false;

  if (forced === 'workflow' || (obj.nodes !== undefined && obj.links !== undefined)) {
    if (!Object.hasOwn(chunks, 'workflow')) chunks.workflow = js;
    return true;
  }
  if (forced === 'prompt' || Object.values(obj).some(v => v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, 'class_type'))) {
    if (!Object.hasOwn(chunks, 'prompt')) chunks.prompt = js;
    return true;
  }
  if (obj.sui_image_params && typeof obj.sui_image_params === 'object' && !Array.isArray(obj.sui_image_params)) {
    if (!Object.hasOwn(chunks, 'parameters')) chunks.parameters = js;
    return true;
  }

  let naiHits = 0;
  for (const key of NAI_WRAPPER_KEYS) {
    if (Object.hasOwn(obj, key)) naiHits += 1;
  }
  if (naiHits >= 2 && (Object.hasOwn(obj, 'Comment') || Object.hasOwn(obj, 'Source') || Object.hasOwn(obj, 'Software'))) {
    if (obj.Description !== undefined && obj.Description !== null && typeof obj.Description !== 'string') return false;
    for (const [key, val] of Object.entries(obj)) {
      if (val === null || val === undefined || !key || key.startsWith('_')) continue;
      if (typeof val === 'string') chunks[key] = val;
      else if (typeof val === 'object') chunks[key] = JSON.stringify(val);
      else chunks[key] = String(val);
    }
    return true;
  }

  if (Object.hasOwn(obj, 'uc') || Object.hasOwn(obj, 'v4_prompt') || (typeof obj.prompt === 'string' && (obj.steps !== undefined || obj.sampler !== undefined || obj.scale !== undefined))) {
    if (!Object.hasOwn(chunks, 'Comment')) chunks.Comment = js;
    return true;
  }

  if ((typeof obj.positive_prompt === 'string' || typeof obj.prompt === 'string') && (obj.cfg_scale !== undefined || obj.model?.name || Array.isArray(obj.loras))) {
    if (!Object.hasOwn(chunks, 'invokeai_metadata')) chunks.invokeai_metadata = js;
    return true;
  }
  return false;
}

function absorbMetaText(raw, chunks) {
  if (!raw || typeof raw !== 'string') return false;
  let t = stripExifUserCommentPrefix(raw.trimStart());
  if (t.length < 2) return false;
  let forced = null;
  const colon = t.indexOf(':');
  if (colon > 0 && colon <= 12) {
    const head = t.slice(0, colon).trim().toLowerCase();
    const rest = t.slice(colon + 1).trim();
    if ((head === 'prompt' || head === 'workflow') && rest.startsWith('{')) {
      forced = head;
      t = rest;
    }
  }
  let any = false;
  if (t.startsWith('{')) {
    for (const js of extractJsonObjects(t, 8)) any = absorbMetaJson(js, forced, chunks) || any;
    if (any) return true;
  } else if (t.indexOf('{') > 0 && (t.includes('class_type') || t.includes('"nodes"') || t.includes('"uc"') || t.includes('sui_image_params') || t.includes('"Comment"') || t.includes('NovelAI'))) {
    for (const js of extractJsonObjects(t, 8)) any = absorbMetaJson(js, null, chunks) || any;
  }
  if (!Object.hasOwn(chunks, 'parameters') && /(?:Steps|Sampler):\s*/i.test(t)) {
    chunks.parameters = t;
    return true;
  }
  return any;
}

function buildChunksFromImageMeta(exifBlocks, extraTexts = [], xmpMeta = {}) {
  const chunks = {};
  const tags = {};
  for (const block of exifBlocks) {
    try { parseExifTags(block, tags); } catch {}
  }

  let descUsed = false;
  for (const tag of EXIF_TEXT_TAG_ORDER) {
    const value = tags[tag];
    if (value && absorbMetaText(value, chunks) && tag === 0x010e) descUsed = true;
  }
  for (const text of extraTexts) absorbMetaText(text, chunks);

  const setIfMissing = (key, value, { maxLen = 300, disallowJson = true } = {}) => {
    if (Object.hasOwn(chunks, key) || typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (maxLen > 0 && trimmed.length >= maxLen) return;
    if (disallowJson && trimmed.startsWith('{')) return;
    chunks[key] = trimmed;
  };

  setIfMissing('Software', tags[0x0131]);
  setIfMissing('Software', xmpMeta.software);
  const isNovelAISourceCandidate = value => {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length >= 300 || trimmed.startsWith('{')) return false;
    return isExplicitNovelAIModelName(trimmed) || NAI_ARTIST_MODEL_RE.test(trimmed);
  };
  const canUpgradeSource = !chunks.Source || /^(?:novelai|cleaned)$/i.test(chunks.Source.trim());
  if (canUpgradeSource) {
    const candidates = [xmpMeta.source, tags[0x013b]].filter(isNovelAISourceCandidate).map(s => s.trim());
    const candidateSource = candidates.find(s => !/^(?:novelai|cleaned)$/i.test(s)) || candidates[0] || '';
    if (candidateSource && (!/^(?:novelai|cleaned)$/i.test(candidateSource) || !Object.hasOwn(chunks, 'Source'))) {
      chunks.Source = candidateSource;
    }
  }
  setIfMissing('Title', tags[0x010d]);
  setIfMissing('Title', xmpMeta.title);

  const naiLike = /\bNovelAI\b|DiffusionModelMetaName\.NAIv/i.test(`${chunks.Software || ''} ${chunks.Source || ''}`) ||
    isExplicitNovelAIModelName(chunks.Source) || isExplicitNovelAIModelName(chunks.Software);
  if (naiLike && !descUsed) {
    setIfMissing('Description', tags[0x010e], { maxLen: 0 });
    setIfMissing('Description', xmpMeta.description, { maxLen: 0 });
  }
  if (naiLike && chunks.Description && !Object.hasOwn(chunks, 'Comment') && typeof xmpMeta.instructions === 'string' && xmpMeta.instructions.trim()) {
    chunks.Comment = JSON.stringify({ uc: xmpMeta.instructions.trim() });
  }
  return chunks;
}

const XMP_PREFIX = 'http://ns.adobe.com/xap/1.0/';
const EXTENDED_XMP_PREFIX = 'http://ns.adobe.com/xmp/extension/\0';
const EXTENDED_XMP_GUID_LEN = 32;
const EXTENDED_XMP_HEADER_LEN = EXTENDED_XMP_PREFIX.length + EXTENDED_XMP_GUID_LEN + 8;
const MAX_EXTENDED_XMP_GUIDS = 8;
const MAX_XMP_TEXT_ENTRIES = 512;
const MAX_XMP_TEXT_CHARS = MAX_INFLATED_TEXT_BYTES;
const MAX_TOTAL_EXTRA_TEXTS = MAX_XMP_TEXT_ENTRIES + 64;
const JPEG_BINARY_APP_PREFIXES = [
  'JFIF\0', 'JFXX\0', 'ICC_PROFILE\0', 'Photoshop 3.0\0', 'Adobe\0', 'Ducky\0', 'MPF\0', 'Exif\0\0'
];
const APPX_PRINTABLE_MARKERS = [
  XMP_PREFIX, 'class_type', '"nodes"', 'Steps:', '"uc"', '"Comment"', 'sui_image_params', 'NovelAI'
];
const XMP_ATTR_RE = /(?:UserComment|description|ImageDescription|parameters|prompt|workflow)="([^"]*)"/gi;
const XML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g;
const XML_NAMED_ENTITIES = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'"
});

function unescapeXml(text) {
  if (!text || !text.includes('&')) return text || '';
  return text.replace(XML_ENTITY_RE, entity => {
    if (XML_NAMED_ENTITIES[entity]) return XML_NAMED_ENTITIES[entity];
    const isHex = entity.startsWith('&#x');
    const code = Number.parseInt(entity.slice(isHex ? 3 : 2, -1), isHex ? 16 : 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function pushCapped(list, value, maxEntries = MAX_XMP_TEXT_ENTRIES, charState = null) {
  if (list.length >= maxEntries || typeof value !== 'string' || !value) return false;
  if (charState) {
    if (charState.chars >= MAX_XMP_TEXT_CHARS || value.length > MAX_XMP_TEXT_CHARS - charState.chars) {
      return false;
    }
    charState.chars += value.length;
  }
  list.push(value);
  return list.length < maxEntries;
}

function extractTagContents(xml, tagName, maxEntries = MAX_XMP_TEXT_ENTRIES) {
  const results = [];
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let pos = 0;
  while (pos < xml.length && results.length < maxEntries) {
    const start = xml.indexOf(openPrefix, pos);
    if (start < 0) break;
    const afterName = xml[start + openPrefix.length];
    if (afterName !== '>' && !/\s/.test(afterName || '')) {
      pos = start + openPrefix.length;
      continue;
    }
    const gt = xml.indexOf('>', start + openPrefix.length);
    if (gt < 0) break;
    if (xml[gt - 1] === '/') {
      pos = gt + 1;
      continue;
    }
    const end = xml.indexOf(closeTag, gt + 1);
    if (end < 0) break;
    results.push(xml.slice(gt + 1, end));
    pos = end + closeTag.length;
  }
  return results;
}

const XMP_FIELD_ATTR_RES = Object.freeze({
  'photoshop:Source': /(?:^|\s)photoshop:Source\s*=\s*"([^"]*)"/i,
  'xmp:CreatorTool': /(?:^|\s)xmp:CreatorTool\s*=\s*"([^"]*)"/i,
  'dc:title': /(?:^|\s)dc:title\s*=\s*"([^"]*)"/i,
  'dc:description': /(?:^|\s)dc:description\s*=\s*"([^"]*)"/i,
  'photoshop:Instructions': /(?:^|\s)photoshop:Instructions\s*=\s*"([^"]*)"/i
});

function extractFirstXmpValue(xml, tagName, { unwrapRdfLi = false } = {}) {
  for (const rawInner of extractTagContents(xml, tagName, MAX_XMP_TEXT_ENTRIES)) {
    const candidate = unwrapRdfLi ? (extractTagContents(rawInner, 'rdf:li', 1)[0] ?? rawInner) : rawInner;
    if (!candidate.includes('<')) {
      const value = unescapeXml(candidate).trim();
      if (value) return value;
    }
  }
  const attrRe = XMP_FIELD_ATTR_RES[tagName];
  const attrMatch = attrRe ? xml.match(attrRe) : null;
  return attrMatch ? unescapeXml(attrMatch[1]).trim() : '';
}

function extractXmpMetadata(xmpText) {
  const texts = [];
  const fields = {};
  if (!xmpText || typeof xmpText !== 'string') return { texts, fields };
  const charState = { chars: 0 };
  for (const li of extractTagContents(xmpText, 'rdf:li', MAX_XMP_TEXT_ENTRIES)) {
    if (!li.includes('<') && !pushCapped(texts, unescapeXml(li), MAX_XMP_TEXT_ENTRIES, charState)) break;
  }
  let attrMatch;
  XMP_ATTR_RE.lastIndex = 0;
  while (
    texts.length < MAX_XMP_TEXT_ENTRIES &&
    charState.chars < MAX_XMP_TEXT_CHARS &&
    (attrMatch = XMP_ATTR_RE.exec(xmpText)) !== null
  ) {
    if (!pushCapped(texts, unescapeXml(attrMatch[1]), MAX_XMP_TEXT_ENTRIES, charState)) break;
  }
  fields.source = extractFirstXmpValue(xmpText, 'photoshop:Source');
  fields.software = extractFirstXmpValue(xmpText, 'xmp:CreatorTool');
  fields.title = extractFirstXmpValue(xmpText, 'dc:title', { unwrapRdfLi: true });
  fields.description = extractFirstXmpValue(xmpText, 'dc:description', { unwrapRdfLi: true });
  fields.instructions = extractFirstXmpValue(xmpText, 'photoshop:Instructions');
  return { texts, fields };
}

function collectXmpInto(xmpText, texts, xmpFields) {
  const extracted = extractXmpMetadata(xmpText);
  for (const item of extracted.texts) {
    if (!pushCapped(texts, item, MAX_XMP_TEXT_ENTRIES)) break;
  }
  for (const [key, value] of Object.entries(extracted.fields)) {
    if (value && !xmpFields[key]) xmpFields[key] = value;
  }
}

function collectJpegXmpData(data, texts, xmpFields) {
  const xmlStart = data[XMP_PREFIX.length] === 0 ? XMP_PREFIX.length + 1 : XMP_PREFIX.length;
  collectXmpInto(decodeTextBytes(data.subarray(xmlStart)), texts, xmpFields);
}

function collectExtendedXmpFragment(data, extendedXmpGroups) {
  if (data.length <= EXTENDED_XMP_HEADER_LEN) return;
  const guidStart = EXTENDED_XMP_PREFIX.length;
  const guid = data.subarray(guidStart, guidStart + EXTENDED_XMP_GUID_LEN).toString('latin1');
  const totalLen = data.readUInt32BE(guidStart + EXTENDED_XMP_GUID_LEN);
  const chunkOffset = data.readUInt32BE(guidStart + EXTENDED_XMP_GUID_LEN + 4);
  const chunkData = data.subarray(EXTENDED_XMP_HEADER_LEN);
  if (
    totalLen <= 0 ||
    totalLen > MAX_INFLATED_TEXT_BYTES ||
    chunkData.length === 0 ||
    chunkOffset >= totalLen ||
    chunkData.length > totalLen - chunkOffset
  ) {
    return;
  }
  let entry = extendedXmpGroups.get(guid);
  if (!entry && extendedXmpGroups.size < MAX_EXTENDED_XMP_GUIDS) {
    entry = { totalLen, received: 0, parts: [] };
    extendedXmpGroups.set(guid, entry);
  }
  if (entry && entry.totalLen === totalLen && entry.received + chunkData.length <= MAX_INFLATED_TEXT_BYTES * 2) {
    entry.received += chunkData.length;
    entry.parts.push({ offset: chunkOffset, data: chunkData });
  }
}

function collectAppxPayload(data, texts, xmpFields) {
  const head = data.subarray(0, Math.min(data.length, 16)).toString('latin1');
  if (JPEG_BINARY_APP_PREFIXES.some(prefix => head.startsWith(prefix))) return;
  if (!APPX_PRINTABLE_MARKERS.some(marker => data.includes(marker))) return;
  if (data.subarray(0, XMP_PREFIX.length).toString('ascii') === XMP_PREFIX) {
    collectJpegXmpData(data, texts, xmpFields);
    return;
  }
  const appText = decodeTextBytes(data).replace(/\0+$/, '').trim();
  if (!appText) return;
  if (appText.includes(XMP_PREFIX) && (appText.includes('<x:xmpmeta') || appText.includes('<rdf:RDF') || appText.includes('<rdf:Description'))) {
    const xmlStart = appText.indexOf('<');
    collectXmpInto(xmlStart >= 0 ? appText.slice(xmlStart) : appText, texts, xmpFields);
    return;
  }
  pushCapped(texts, appText, MAX_TOTAL_EXTRA_TEXTS);
}

function readJpegMetadataChunks(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return {};
  const exifBlocks = [];
  const texts = [];
  const xmpFields = {};
  const extendedXmpGroups = new Map();
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      const next = buffer.indexOf(0xff, offset);
      if (next < 0) break;
      offset = next;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) break;
    const marker = buffer[offset++];
    if (marker === 0xda || marker === 0xd9 || marker === 0x00) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > buffer.length) break;
    const segLen = buffer.readUInt16BE(offset);
    offset += 2;
    if (segLen < 2) break;
    const payloadLen = segLen - 2;
    if (payloadLen > buffer.length - offset) break;
    const data = buffer.subarray(offset, offset + payloadLen);
    offset += payloadLen;
    if (marker === 0xe1 && payloadLen > 6 && data.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
      exifBlocks.push(data);
    } else if (marker === 0xe1 && data.subarray(0, XMP_PREFIX.length).toString('ascii') === XMP_PREFIX) {
      try { collectJpegXmpData(data, texts, xmpFields); } catch {}
    } else if (marker === 0xe1 && data.subarray(0, EXTENDED_XMP_PREFIX.length).toString('ascii') === EXTENDED_XMP_PREFIX) {
      try { collectExtendedXmpFragment(data, extendedXmpGroups); } catch {}
    } else if (marker === 0xfe && payloadLen > 0) {
      const comText = decodeTextBytes(data).replace(/\0+$/, '').trim();
      if (comText) pushCapped(texts, comText, MAX_TOTAL_EXTRA_TEXTS);
    } else if (marker >= 0xe0 && marker <= 0xef && payloadLen > 0 && marker !== 0xe1) {
      try { collectAppxPayload(data, texts, xmpFields); } catch {}
    }
  }
  let extendedBudget = MAX_INFLATED_TEXT_BYTES;
  for (const entry of extendedXmpGroups.values()) {
    if (entry.totalLen > extendedBudget || !entry.parts.length) continue;
    extendedBudget -= entry.totalLen;
    try {
      const assembled = Buffer.alloc(entry.totalLen);
      for (const part of entry.parts) {
        part.data.copy(assembled, part.offset);
      }
      collectXmpInto(decodeTextBytes(assembled), texts, xmpFields);
    } catch {}
  }
  return buildChunksFromImageMeta(exifBlocks, texts, xmpFields);
}

function readWebpMetadataChunks(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 20 || buffer.subarray(0, 4).toString('ascii') !== 'RIFF' || buffer.subarray(8, 12).toString('ascii') !== 'WEBP') return {};
  const exifBlocks = [];
  const texts = [];
  const xmpFields = {};
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const type = buffer.subarray(offset, offset + 4).toString('ascii');
    const length = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start > buffer.length || length > buffer.length - start) break;
    if ((type === 'EXIF' || type === 'XMP ') && length <= MAX_META_SEGMENT_BYTES) {
      const data = buffer.subarray(start, start + length);
      if (type === 'EXIF') exifBlocks.push(data);
      else {
        try { collectXmpInto(decodeTextBytes(data), texts, xmpFields); } catch {}
      }
    }
    offset = start + length + (length % 2);
  }
  return buildChunksFromImageMeta(exifBlocks, texts, xmpFields);
}

function classifyChunks(chunks) {
  if (!chunks || !Object.keys(chunks).length) return null;
  const novel = parseNovelAI(chunks.Description, chunks.Comment, chunks.Software, chunks.Source);
  if (novel) return novel;
  const hasComfyInputs = chunks.workflow !== undefined || chunks.prompt !== undefined;
  let comfyCache;
  const getComfy = () => {
    if (!hasComfyInputs) return null;
    if (comfyCache === undefined) comfyCache = parseComfy(chunks.workflow, chunks.prompt, chunks.parameters);
    return comfyCache;
  };
  const looksLikeComfy = (typeof chunks.prompt === 'string' && chunks.prompt.includes('class_type')) ||
    (typeof chunks.workflow === 'string' && /"nodes"\s*:\s*\[\s*\{/.test(chunks.workflow));
  if (looksLikeComfy) {
    const comfy = getComfy();
    if (comfy) return comfy;
  }
  const a1111 = parseA1111(chunks.parameters);
  if (a1111) return a1111;
  const comfy = getComfy();
  if (comfy) return comfy;
  const invoke = parseInvoke(chunks.invokeai_metadata) || parseInvoke(chunks.dream || chunks.Dream, true);
  if (invoke) return invoke;
  for (const key of ['sd-metadata', 'metadata', 'UserComment']) {
    const fallback = parseA1111(chunks[key]) || parseInvoke(chunks[key]) || parseNovelAIExif(chunks[key]);
    if (fallback) return fallback;
  }
  return null;
}

// `scanBuffer` is what the plain-text fallback searches; it defaults to the
// buffer itself.
function readMetadataBuffer(buffer, ext = '', { scanBuffer = buffer } = {}) {
  if (!Buffer.isBuffer(buffer)) return null;
  const extension = String(ext).toLowerCase();
  let chunks = readPngChunks(buffer);
  if (!Object.keys(chunks).length && (extension === 'jpg' || extension === 'jpeg' || (buffer[0] === 0xff && buffer[1] === 0xd8))) {
    chunks = readJpegMetadataChunks(buffer);
  } else if (!Object.keys(chunks).length && (extension === 'webp' || (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP'))) {
    chunks = readWebpMetadataChunks(buffer);
  }
  const classified = classifyChunks(chunks);
  if (classified) return classified;
  return parseA1111(textScanFallback(scanBuffer));
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const TEXT_SCAN_BYTES = 65536;

// A PNG is walked chunk by chunk: only chunk headers and the text chunks are
// read, so the image data (IDAT, often most of the file) never enters memory
// (E-02). Text chunks after the image data are still found. Returns null when
// the file is not a PNG.
async function readPngTextChunks(filePath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, TEXT_SCAN_BYTES));
    await handle.read(head, 0, head.length, 0);
    if (head.length < 8 || !head.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    const parts = [PNG_SIGNATURE];
    const header = Buffer.alloc(8);
    let offset = 8;
    while (offset + 12 <= size) {
      await handle.read(header, 0, 8, offset);
      const length = header.readUInt32BE(0);
      const type = header.toString('ascii', 4, 8);
      if (offset + length + 12 > size) break;
      if (/^(tEXt|zTXt|iTXt)$/.test(type) && length <= MAX_TEXT_CHUNK_BYTES) {
        // readPngChunks ignores CRCs, so the chunk is copied without one.
        const chunk = Buffer.alloc(length + 12);
        header.copy(chunk, 0);
        await handle.read(chunk, 8, length, offset + 8);
        parts.push(chunk);
      }
      offset += length + 12;
      if (type === 'IEND') break;
    }
    const end = Buffer.alloc(12);
    end.write('IEND', 4, 'ascii');
    parts.push(end);
    return { buffer: Buffer.concat(parts), head };
  } finally {
    await handle.close();
  }
}

async function readMetadata(filePath, ext) {
  if (!filePath) return null;
  const extension = ext || filePath.split('.').pop();
  const png = await readPngTextChunks(filePath);
  if (png) return readMetadataBuffer(png.buffer, extension, { scanBuffer: png.head });
  const buffer = await fs.readFile(filePath);
  return readMetadataBuffer(buffer, extension);
}

module.exports = { readMetadata, readMetadataBuffer, readPngChunks, readPngTextChunks, parseA1111 };
