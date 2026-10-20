'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { fileInDirectory } = require('./item-paths');
const { readMediaInfo } = require('./media-header');

// Eagle's import duplicate check (app.bundle.js): a new item is a duplicate
// when getHashID(new) names a mapped item that is not in the trash
// (isDuplicateImage), and the first 4,096,000 bytes of both files are equal
// (file-uploaded: readChunk.sync(path, 0, 4096000) then Buffer.equals).
const EAGLE_HEAD_BYTES = 4096000;
// Read when a field getHashID uses cannot be taken from the file header; a
// stand-in for that field, so only files larger than the head need it.
const TAIL_BYTES = 1024 * 1024;
// mvhd/Matroska durations and Chromium's video.duration (what Eagle stores)
// differ by up to a few hundredths of a second.
const DURATION_TOLERANCE = 0.1;
// macOS 15+ Eagle stores a PSD's size from a QuickLook thumbnail capped here.
const QUICKLOOK_MAX = 6000;

// EagleConfig.SUPPORT_FORMATS_DARWIN; EPS is dropped on macOS 13 and later.
const EAGLE_FORMATS = new Set(['afx', 'eva', 'vap', '360', 'avif', 'url', 'html', 'mhtml', 'png', 'jpg', 'jfif', 'jxl', 'jpe', 'insp', 'gif', 'tiff', 'tif', 'jpeg', 'psd', 'psdt', 'psb', 'ai', 'ait', 'pdf', 'svg', 'bmp', 'icns', 'ico', 'txt', 'xd', 'c4d', 'blend', 'clip', 'skp', 'dwg', 'prd', 'webp', 'fig', 'sketch', 'af', 'afpub', 'afdesign', 'afphoto', 'mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'ts', '3gp', 'mp4', 'mkv', 'mpg', 'mov', 'm4v', 'webm', 'avi', 'mts', 'wmv', 'flv', 'm2ts', 'f4v', 'key', 'pages', 'number', 'potx', 'pptx', 'ppt', 'doc', 'docx', 'xls', 'xlsx', 'numbers', 'glb', 'fbx', 'obj', '3ds', '3mf', 'dae', 'ifc', 'ply', 'stl', 'hdr', 'exr', 'cdr', 'skt', 'hif', 'heic', 'heif', 'pxd', 'ttf', 'otf', 'ttc', 'woff', 'graffle', 'xmind', 'mindnode', 'tga', 'indd', 'indt', 'idml', 'dds', 'arw', 'cr2', 'cr3', 'crw', 'dng', 'raf', 'rw2', 'orf', 'nef', 'nrw', 'raw', '3fr', 'erf', 'srw', 'sr2', 'pef', 'x3f', 'mrw', 'eddx', 'emmx']);
const EAGLE_VIDEO = new Set(['ts', '3gp', '360', 'afx', 'vap', 'eva', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv', 'mpg', 'mts', 'flv', 'm2ts', 'f4v']);
const EAGLE_AUDIO = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac']);
const EAGLE_FONTS = new Set(['ttf', 'otf', 'ttc', 'woff']);
// getHashID gives these no key; isDuplicateImage and findDupclipate also skip tif/tiff.
const EAGLE_UNCHECKED = new Set(['svg', 'tga', 'bmp', 'txt', 'tif', 'tiff']);
// i18n "general.untitled.title": Eagle's new-from-template files never count.
// Eagle compares with its current language only, which is not known here.
const EAGLE_UNTITLED = new Set(['未命名', 'Untitled', 'Unbenannt', 'Без названия', '無題', '제목 없음']);

function fontKeyPart(item, field) {
  const metas = item?.fontMetas?.[field];
  return metas?.en ?? metas?.zh ?? metas?.jp;
}

// getHashID(image) as Eagle calls it for imports (no colour info). Plugin
// thumbnail formats are not known here and get no key.
function eagleDuplicateKey(item) {
  if (!item) return '';
  const ext = item.ext;
  if (EAGLE_UNTITLED.has(item.name)) return '';
  if (!EAGLE_FORMATS.has(ext)) return '';
  if (EAGLE_VIDEO.has(ext)) return `v-${item.size}${item.duration}`;
  if (EAGLE_UNCHECKED.has(ext)) return '';
  if (ext === 'url') return `u-${item.videoID || item.url}`;
  if (EAGLE_AUDIO.has(ext)) return `ad${item.size}${item.duration}${ext}${item.bpm || ''}`;
  if (ext === 'pdf') return `pdf-${item.size}${item.width}${item.height}`;
  if (EAGLE_FONTS.has(ext)) {
    const uniqueID = fontKeyPart(item, 'uniqueID') ?? item?.fontMetas?.ID;
    if (!uniqueID) return '';
    return `${ext}-${item.size}${uniqueID}${fontKeyPart(item, 'postScriptName')}${fontKeyPart(item, 'version')}`;
  }
  return `image-${item.size}${item.width}${item.height}${ext}`;
}

function duplicateKind(ext) {
  if (EAGLE_VIDEO.has(ext)) return 'video';
  if (EAGLE_AUDIO.has(ext) || EAGLE_FONTS.has(ext) || ext === 'pdf' || ext === 'url') return 'other';
  return 'image';
}

// What the import's new item would be named (processImage: the file name
// without its extension, trimmed, NFC).
function importName(filePath, ext) {
  const base = path.basename(filePath);
  return base.replace(`.${ext}`, '').trim().normalize('NFC');
}

// The header fields getHashID compares beyond size and extension, as Eagle
// would store them, or null when they cannot be read cheaply.
async function candidateFields(candidate) {
  const info = await readMediaInfo(candidate.path, candidate.ext, candidate.size);
  if (!info) return null;
  if (candidate.kind === 'video') return Number.isFinite(info.duration) ? { duration: info.duration } : null;
  if (!info.width || !info.height) return null;
  if (['psd', 'psb', 'psdt'].includes(candidate.ext) && Math.max(info.width, info.height) > QUICKLOOK_MAX) return null;
  return { width: info.width, height: info.height };
}

// Whether a library item could be the import's duplicate before any bytes
// are compared. Returns false, 'head' (the head comparison decides) or
// 'tail' (a header field was not known: the tail is compared as well).
function metadataMatch(candidate, metadata, fields) {
  if (Number(metadata.size) !== candidate.size) return false;
  const kind = candidate.kind;
  if (kind === 'video' ? !EAGLE_VIDEO.has(metadata.ext) : metadata.ext !== candidate.ext) return false;
  if (!eagleDuplicateKey(metadata)) return false;
  // Equal heads cover the whole file; equal bytes give equal fields.
  if (candidate.size <= EAGLE_HEAD_BYTES) return 'head';
  if (kind === 'video') {
    if (!fields || !Number.isFinite(Number(metadata.duration))) return 'tail';
    return Math.abs(fields.duration - Number(metadata.duration)) <= DURATION_TOLERANCE ? 'head' : false;
  }
  if (kind === 'image') {
    if (!fields || !Number.isFinite(metadata.width) || !Number.isFinite(metadata.height)) return 'tail';
    return fields.width === metadata.width && fields.height === metadata.height ? 'head' : false;
  }
  return 'tail';
}

async function readRange(filePath, position, length) {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function mapWithConcurrency(values, limit, mapper) {
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < values.length) {
      const value = values[cursor++];
      const result = await mapper(value);
      if (result !== null && result !== undefined) results.push(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), values.length) }, worker));
  return results;
}

function pairImportedIdsWithFolders(importedIds = [], entries = []) {
  // A truncated or deduplicated response no longer identifies which source
  // produced each ID. Never assign another file's folders by guessed index.
  if (importedIds.length !== entries.length || new Set(importedIds).size !== importedIds.length || importedIds.some(id => !id)) return [];
  return importedIds.map((id, index) => {
    const folders = [...new Set((entries[index]?.item?.folders || []).filter(Boolean))];
    return id && folders.length ? { id, folders } : null;
  }).filter(Boolean);
}

async function mediaPathForMetadata(imagesRoot, folder, metadata) {
  const directory = path.join(imagesRoot, folder.name);
  const extension = `.${String(metadata.ext || '').toLowerCase()}`;
  const expected = fileInDirectory(directory, `${metadata.name}${extension}`);
  try {
    if (expected) {
      await fs.access(expected);
      return expected;
    }
  } catch {}
  try {
    const names = await fs.readdir(directory);
    const match = names.find(name => name.toLowerCase().endsWith(extension) && !name.includes('_thumbnail'));
    return match ? path.join(directory, match) : null;
  } catch {
    return null;
  }
}

// Only what getHashID, the trash check and the file lookup use is kept, so
// the resident snapshot of a large library stays small.
const RECORD_FIELDS = ['id', 'name', 'ext', 'size', 'width', 'height', 'duration', 'bpm', 'url', 'videoID', 'fontMetas', 'isDeleted'];

async function readRecord(imagesRoot, folder) {
  try {
    const full = JSON.parse(await fs.readFile(path.join(imagesRoot, folder.name, 'metadata.json'), 'utf8'));
    const metadata = {};
    for (const field of RECORD_FIELDS) if (full[field] !== undefined) metadata[field] = full[field];
    return { folder, metadata };
  } catch {
    return null;
  }
}

async function readLibraryRecords(libraryPath, metadataConcurrency = 128) {
  const imagesRoot = path.join(libraryPath, 'images');
  let folders;
  try { folders = await fs.readdir(imagesRoot, { withFileTypes: true }); } catch { return []; }
  const metadataFolders = folders.filter(folder => folder.isDirectory() && folder.name.endsWith('.info'));
  return mapWithConcurrency(metadataFolders, metadataConcurrency, folder => readRecord(imagesRoot, folder));
}

// Item folders are read once per library; later changes only read the item
// folders that appeared since and drop those that went away (E-04). Changes
// inside an existing item are not re-read: trash state is checked live before
// a duplicate is reported, and a renamed file is found by listing its folder.
class DuplicateIndex {
  constructor({ metadataConcurrency = 128 } = {}) {
    this.metadataConcurrency = metadataConcurrency;
    this.libraryPath = null;
    this.records = null;
    this.loading = null;
    this.recordsMtime = null;
    this.revision = 0;
    this.stale = false;
  }

  async imagesMtime(resolvedPath) {
    try { return (await fs.stat(path.join(resolvedPath, 'images'))).mtimeMs; } catch { return null; }
  }

  warm(libraryPath) {
    if (!libraryPath) return Promise.resolve([]);
    const resolvedPath = path.resolve(libraryPath);
    if (this.libraryPath === resolvedPath) {
      if (this.loading) return this.loading;
      if (this.records) return this.stale ? this.refresh(resolvedPath) : Promise.resolve(this.records);
    }
    this.libraryPath = resolvedPath;
    this.records = null;
    this.recordsMtime = null;
    this.stale = false;
    return this.track(resolvedPath, async () => {
      // The directory time is taken first, so folders added during the read
      // make the snapshot look outdated rather than complete.
      const mtime = await this.imagesMtime(resolvedPath);
      const records = await readLibraryRecords(resolvedPath, this.metadataConcurrency).catch(() => []);
      return { records, mtime };
    });
  }

  // Brings the snapshot up to date by reading only new item folders.
  refresh(libraryPath) {
    if (!libraryPath) return Promise.resolve([]);
    const resolvedPath = path.resolve(libraryPath);
    if (this.libraryPath !== resolvedPath || !this.records) return this.warm(resolvedPath);
    if (this.loading) return this.loading.then(() => this.refresh(resolvedPath));
    const base = this.records;
    return this.track(resolvedPath, async () => {
      const mtime = await this.imagesMtime(resolvedPath);
      const imagesRoot = path.join(resolvedPath, 'images');
      let folders;
      try { folders = await fs.readdir(imagesRoot, { withFileTypes: true }); } catch { return { records: [], mtime }; }
      const known = new Map(base.map(record => [record.folder.name, record]));
      const kept = [];
      const added = [];
      for (const folder of folders) {
        if (!folder.isDirectory() || !folder.name.endsWith('.info')) continue;
        const record = known.get(folder.name);
        if (record) kept.push(record);
        else added.push(folder);
      }
      const read = await mapWithConcurrency(added, this.metadataConcurrency, folder => readRecord(imagesRoot, folder));
      return { records: [...kept, ...read], mtime };
    });
  }

  track(resolvedPath, load) {
    const revision = ++this.revision;
    const loading = load().then(({ records, mtime }) => {
      if (this.libraryPath === resolvedPath && this.revision === revision) {
        this.records = records;
        this.recordsMtime = mtime;
        this.stale = false;
      }
      return records;
    });
    this.loading = loading;
    return loading.finally(() => {
      if (this.loading === loading) this.loading = null;
    });
  }

  // The library changed: the next use refreshes the snapshot incrementally.
  markStale(libraryPath = null) {
    if (libraryPath && this.libraryPath !== path.resolve(libraryPath)) return;
    this.stale = true;
  }

  // The current snapshot, or null while it is stale or still loading.
  peek(libraryPath) {
    if (!libraryPath || this.libraryPath !== path.resolve(libraryPath) || this.stale || this.loading) return null;
    return this.records;
  }

  invalidate(libraryPath = null) {
    if (libraryPath && this.libraryPath !== path.resolve(libraryPath)) return;
    this.revision += 1;
    this.records = null;
    this.recordsMtime = null;
    this.loading = null;
    this.stale = false;
  }

  async recordsFor(libraryPath) {
    const resolvedPath = path.resolve(libraryPath);
    if (this.libraryPath === resolvedPath && this.records && !this.loading) {
      if (!this.stale && await this.imagesMtime(resolvedPath) === this.recordsMtime) return this.records;
      return this.refresh(resolvedPath);
    }
    return this.warm(resolvedPath);
  }
}

// Eagle's duplicate rules (see EAGLE_HEAD_BYTES) checked before the import:
// the size, extension and header fields getHashID uses, then the first
// 4,096,000 bytes. Files only Eagle's own processing could measure (audio,
// PDF, fonts, unreadable headers) compare their last 1 MB in its place.
async function findDuplicateImports({ paths = [], libraryPath, index = null, includeDeleted = false, metadataConcurrency = 128, readConcurrency = 4 } = {}) {
  const accepted = [];
  for (const candidate of [...new Set(paths)]) {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) continue;
      const resolved = path.resolve(candidate);
      const ext = path.extname(resolved).slice(1).toLowerCase();
      // getHashID gives the new item no key: Eagle never calls it a duplicate.
      if (!EAGLE_FORMATS.has(ext) || EAGLE_UNCHECKED.has(ext) || EAGLE_UNTITLED.has(importName(resolved, ext))) continue;
      accepted.push({ path: resolved, size: stat.size, ext, kind: duplicateKind(ext) });
    } catch {}
  }
  if (!accepted.length || !libraryPath) return [];
  const bySize = new Map();
  for (const entry of accepted) {
    if (!bySize.has(entry.size)) bySize.set(entry.size, []);
    bySize.get(entry.size).push(entry);
  }
  const records = index
    ? await index.recordsFor(libraryPath)
    : await readLibraryRecords(libraryPath, metadataConcurrency);
  const sizeMatched = [];
  for (const record of records) {
    if (record.metadata.isDeleted && !includeDeleted) continue;
    const candidates = bySize.get(Number(record.metadata.size));
    if (candidates?.length) sizeMatched.push({ record, candidates });
  }
  if (!sizeMatched.length) return [];

  // Header fields are only needed past the compared head.
  const fieldsByPath = new Map();
  const large = [...new Set(sizeMatched.flatMap(match => match.candidates))].filter(candidate => candidate.size > EAGLE_HEAD_BYTES);
  await mapWithConcurrency(large, readConcurrency, async candidate => {
    fieldsByPath.set(candidate.path, await candidateFields(candidate));
  });
  const byCandidate = new Map();
  for (const { record, candidates } of sizeMatched) {
    for (const candidate of candidates) {
      const match = metadataMatch(candidate, record.metadata, fieldsByPath.get(candidate.path));
      if (!match) continue;
      if (!byCandidate.has(candidate)) byCandidate.set(candidate, []);
      byCandidate.get(candidate).push({ record, tail: match === 'tail' });
    }
  }
  if (!byCandidate.size) return [];

  const imagesRoot = path.join(libraryPath, 'images');
  // One import at a time per worker: its head is read once for all the
  // library items it could match, and memory stays bounded.
  const matches = await mapWithConcurrency([...byCandidate], readConcurrency, async ([candidate, possible]) => {
    const headLength = Math.min(candidate.size, EAGLE_HEAD_BYTES);
    const tailStart = Math.max(0, candidate.size - TAIL_BYTES);
    let head;
    let tail = null;
    try { head = await readRange(candidate.path, 0, headLength); } catch { return null; }
    const found = [];
    for (const { record, tail: needsTail } of possible) {
      const mediaPath = await mediaPathForMetadata(imagesRoot, record.folder, record.metadata);
      if (!mediaPath) continue;
      try {
        if (!head.equals(await readRange(mediaPath, 0, headLength))) continue;
        if (needsTail) {
          tail ||= await readRange(candidate.path, tailStart, TAIL_BYTES);
          if (!tail.equals(await readRange(mediaPath, tailStart, TAIL_BYTES))) continue;
        }
      } catch {
        continue;
      }
      found.push({ path: candidate.path, id: record.metadata.id, name: record.metadata.name, ext: record.metadata.ext });
    }
    return found;
  });
  const pathOrder = new Map(accepted.map((candidate, index) => [candidate.path, index]));
  return matches.flat().sort((left, right) => {
    const order = pathOrder.get(left.path) - pathOrder.get(right.path);
    return order || String(left.id).localeCompare(String(right.id));
  });
}

module.exports = { DuplicateIndex, eagleDuplicateKey, findDuplicateImports, mapWithConcurrency, pairImportedIdsWithFolders, readLibraryRecords };
