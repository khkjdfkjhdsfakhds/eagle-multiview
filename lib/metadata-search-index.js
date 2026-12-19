'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
let saveSequence = 0;

const INDEX_VERSION = 4;
const DEFAULT_CONCURRENCY = 4;
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);
// readMetadata loads whole JPEG/WebP files (a PNG only has its text chunks
// read); larger originals are not scanned.
const MAX_METADATA_FILE_BYTES = 128 * 1024 * 1024;
const REFRESH_READ_CONCURRENCY = 3;
// The cache file is ~115 MB for 86k items: it is written at most once per
// interval (and at quit / library switch), a slice of entries at a time so
// the main process never stalls on one big JSON.stringify.
const SAVE_INTERVAL_MS = 30000;
const SAVE_DEBOUNCE_MS = 500;
const SAVE_CHUNK = 1000;
// After an Eagle-side change, look once more a little later: Eagle rewrites
// mtime.json on its own debounce.
const REFRESH_RECHECK_MS = 5000;
// More changed items than this reconcile with a full listing instead.
const MAX_INCREMENTAL_ITEMS = 500;
const ITEM_FIELDS = [
  'id', 'name', 'ext', 'folders', 'tags', 'annotation', 'url', 'star',
  'width', 'height', 'size', 'btime', 'mtime', 'modificationTime',
  'isDeleted', 'palettes', 'noThumbnail', 'noPreview'
];

function lower(value) {
  return String(value ?? '').toLocaleLowerCase('zh-CN');
}

function compactItem(item, sequence = 0) {
  if (!item?.id) return null;
  const result = {};
  for (const field of ITEM_FIELDS) {
    if (item[field] !== undefined) result[field] = item[field];
  }
  result.sequence = sequence;
  return result;
}

function sameValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameValue(value, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

// Compact items compared field by field; `sequence` is only the position in
// Eagle's listing and is recomputed by every build.
function sameItem(left, right) {
  if (!left || !right) return left === right;
  return ITEM_FIELDS.every(field => sameValue(left[field], right[field]));
}

function metadataText(metadata) {
  if (!metadata) return '';
  const values = [metadata.positive];
  for (const character of metadata.characters || []) values.push(character?.positive);
  return values.filter(value => value !== null && value !== undefined && String(value).trim()).join('\n');
}

function itemText(item) {
  return [item.name, item.ext, item.annotation, item.url, ...(item.tags || [])]
    .filter(value => value !== null && value !== undefined && String(value).trim()).join('\n');
}

function searchTerms(value) {
  return lower(value).trim().split(/\s+/).map(term => term.replace(/^[()[\]{}<>,]+|[()[\]{}<>,]+$/g, '')).filter(Boolean);
}

function hasAdvancedSyntax(value) {
  return /\b(?:OR|NOT)\b|(^|\s)-\S/i.test(String(value || ''));
}

function libraryKey(libraryPath) {
  return crypto.createHash('sha256').update(path.resolve(String(libraryPath || ''))).digest('hex').slice(0, 20);
}

class MetadataSearchIndex {
  constructor({ directory, readMetadata, readStealthMetadata = null, client, concurrency = DEFAULT_CONCURRENCY } = {}) {
    this.directory = directory;
    this.readMetadata = readMetadata;
    this.readStealthMetadata = readStealthMetadata;
    this.client = client;
    this.concurrency = Math.max(1, Number(concurrency) || DEFAULT_CONCURRENCY);
    this.libraryPath = null;
    this.entries = new Map();
    this.ready = false;
    this.building = false;
    this.buildPromise = null;
    this.activeBuildGeneration = null;
    this.generation = 0;
    this.listeners = new Set();
    this.saveTimer = null;
    this.saveQueue = Promise.resolve();
    this.lastSaveAt = 0;
    // Content changes counted since load: `pendingChanges` is the count the
    // latest save captured, `savedChanges` the count already on disk.
    this.changes = 0;
    this.pendingChanges = 0;
    this.savedChanges = 0;
    this.closed = false;
    this.activeFileReads = 0;
    this.waitingFileReads = [];
    this.refreshTimer = null;
    this.recheckTimer = null;
    this.refreshing = null;
    this.refreshQueued = false;
    // What the last full reconcile saw: Eagle's item total and mtime.json.
    this.reconciled = null;
  }

  on(event, callback) {
    if (event === 'ready' && typeof callback === 'function') this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  emitReady(payload) {
    for (const callback of this.listeners) {
      try { callback(payload); } catch {}
    }
  }

  filePath() {
    return path.join(this.directory, `${libraryKey(this.libraryPath)}.json`);
  }

  async load(libraryPath) {
    this.libraryPath = libraryPath ? path.resolve(libraryPath) : null;
    this.entries = new Map();
    this.ready = false;
    this.reconciled = null;
    this.changes = 0;
    this.pendingChanges = 0;
    this.savedChanges = 0;
    if (!this.libraryPath) return false;
    this.removeStaleTemporaries().catch(() => {});
    try {
      const payload = JSON.parse(await fs.readFile(this.filePath(), 'utf8'));
      if (payload.version !== INDEX_VERSION || path.resolve(payload.libraryPath || '') !== this.libraryPath) return false;
      for (const entry of payload.entries || []) {
        if (entry?.id && entry.item && typeof entry.text === 'string') this.entries.set(entry.id, entry);
      }
      this.ready = true;
      this.emitReady({ ready: true, indexed: this.entries.size, cached: true });
      return true;
    } catch {
      return false;
    }
  }

  // A write cut short by a crash or quit leaves its temporary file behind.
  async removeStaleTemporaries() {
    const prefix = `${path.basename(this.filePath())}.`;
    const own = `.${process.pid}.`;
    for (const name of await fs.readdir(this.directory)) {
      if (name.startsWith(prefix) && name.endsWith('.tmp') && !name.includes(own)) {
        await fs.rm(path.join(this.directory, name), { force: true }).catch(() => {});
      }
    }
  }

  markChanged() {
    this.changes += 1;
  }

  // Captures the entries now (a library switch right after still saves the
  // previous library) and writes after any save already in progress.
  save() {
    if (!this.libraryPath) return Promise.resolve();
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const snapshot = {
      file: this.filePath(),
      libraryPath: this.libraryPath,
      entries: [...this.entries.values()],
      changes: this.changes,
      generation: this.generation
    };
    this.pendingChanges = snapshot.changes;
    this.lastSaveAt = Date.now();
    const run = this.saveQueue.then(() => this.writeSnapshot(snapshot)).then(written => {
      if (written && snapshot.generation === this.generation) this.savedChanges = Math.max(this.savedChanges, snapshot.changes);
    }, error => {
      if (snapshot.generation === this.generation && this.pendingChanges === snapshot.changes) this.pendingChanges = this.savedChanges;
      throw error;
    });
    this.saveQueue = run.catch(() => {});
    return run;
  }

  async writeSnapshot({ file, libraryPath, entries }) {
    await fs.mkdir(this.directory, { recursive: true });
    // One name per write: overlapping saves must not rename each other's file.
    const temporary = `${file}.${process.pid}.${++saveSequence}.tmp`;
    let handle = null;
    try {
      handle = await fs.open(temporary, 'w');
      // Same JSON as one JSON.stringify of the payload, written in slices.
      await handle.write(`{"version":${INDEX_VERSION},"libraryPath":${JSON.stringify(libraryPath)},"updatedAt":${Date.now()},"entries":[`);
      for (let start = 0; start < entries.length; start += SAVE_CHUNK) {
        const slice = entries.slice(start, start + SAVE_CHUNK).map(entry => JSON.stringify(entry)).join(',');
        await handle.write(start ? `,${slice}` : slice);
      }
      await handle.write(']}');
      await handle.close();
      handle = null;
      // Quit already wrote the newest entries synchronously.
      if (this.closed) return false;
      await fs.rename(temporary, file);
      return true;
    } finally {
      await handle?.close().catch(() => {});
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }

  // At quit the process exits right after: write unsaved changes now, in one
  // go, and stop every timer.
  flushSync() {
    this.closed = true;
    clearTimeout(this.saveTimer);
    clearTimeout(this.refreshTimer);
    clearTimeout(this.recheckTimer);
    this.saveTimer = this.refreshTimer = this.recheckTimer = null;
    if (!this.libraryPath || this.changes === this.savedChanges) return false;
    const file = this.filePath();
    const temporary = `${file}.${process.pid}.${++saveSequence}.tmp`;
    try {
      fsSync.mkdirSync(this.directory, { recursive: true });
      fsSync.writeFileSync(temporary, JSON.stringify({
        version: INDEX_VERSION,
        libraryPath: this.libraryPath,
        updatedAt: Date.now(),
        entries: [...this.entries.values()]
      }), 'utf8');
      fsSync.renameSync(temporary, file);
      this.savedChanges = this.changes;
      return true;
    } finally {
      try { fsSync.rmSync(temporary, { force: true }); } catch {}
    }
  }

  async start(libraryPath) {
    const resolved = libraryPath ? path.resolve(libraryPath) : null;
    if (resolved !== this.libraryPath) {
      // A refresh queued for the previous library must not switch back (E-05).
      clearTimeout(this.refreshTimer);
      clearTimeout(this.recheckTimer);
      this.refreshTimer = null;
      this.recheckTimer = null;
      // Unsaved changes of the library being left are written first.
      if (this.libraryPath && this.changes !== this.pendingChanges) this.save().catch(() => {});
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.generation += 1;
      await this.load(resolved);
    }
    if (this.building) {
      if (this.activeBuildGeneration === this.generation) return this.buildPromise;
      return this.buildPromise?.finally(() => this.start(resolved));
    }
    if (!this.libraryPath) return null;
    const generation = this.generation;
    this.building = true;
    this.activeBuildGeneration = generation;
    this.buildPromise = this.build(generation).finally(() => {
      this.building = false;
      this.activeBuildGeneration = null;
      this.buildPromise = null;
    });
    return this.buildPromise;
  }

  // At most one write per SAVE_INTERVAL_MS; changes made meanwhile ride on
  // the timer already waiting.
  scheduleSave() {
    if (this.closed || this.saveTimer || this.changes === this.pendingChanges) return;
    const wait = Math.max(SAVE_DEBOUNCE_MS, this.lastSaveAt + SAVE_INTERVAL_MS - Date.now());
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save().catch(() => {});
    }, wait);
    this.saveTimer.unref?.();
  }

  scheduleRefresh(libraryPath = this.libraryPath) {
    clearTimeout(this.refreshTimer);
    clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (libraryPath && path.resolve(libraryPath) !== this.libraryPath) return;
      this.refresh(libraryPath).catch(() => {});
    }, 2000);
  }

  // Eagle's item total plus its mtime.json (id → lastModified, rewritten by
  // Eagle whenever an item is added or changed; only ever read here). Null
  // when either is unavailable: changes are then found by a full listing.
  async itemTotal() {
    if (typeof this.client?.request !== 'function') return null;
    const page = await this.client.request('/api/v2/item/get', { method: 'POST', body: { offset: 0, limit: 1 } });
    const total = Number(page?.total);
    return Number.isFinite(total) ? total : null;
  }

  async itemStampsStat(libraryPath) {
    const stat = await fs.stat(path.join(libraryPath, 'mtime.json'));
    return `${stat.mtimeMs}:${stat.size}`;
  }

  async itemStamps(libraryPath) {
    const file = path.join(libraryPath, 'mtime.json');
    const mtime = await this.itemStampsStat(libraryPath);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const stamps = new Map();
    for (const [id, stamp] of Object.entries(raw)) {
      if (id !== 'all') stamps.set(id, stamp);
    }
    return { mtime, stamps };
  }

  async fingerprint(libraryPath) {
    try {
      const [total, stamps] = await Promise.all([this.itemTotal(), this.itemStamps(libraryPath)]);
      return total === null || !stamps ? null : { total, ...stamps };
    } catch {
      return null;
    }
  }

  // Ids changed since the last reconcile, or null when only a full listing
  // can tell (items added or removed, too many changes, nothing to compare).
  async changesSince(base, libraryPath) {
    if (!base) return null;
    const total = await this.itemTotal();
    if (total === null || total !== base.total) return null;
    if (await this.itemStampsStat(libraryPath) === base.mtime) return { ids: [], fingerprint: base };
    const current = await this.itemStamps(libraryPath);
    if (!current) return null;
    const ids = [];
    for (const [id, stamp] of current.stamps) {
      if (base.stamps.get(id) === stamp) continue;
      if (!this.entries.has(id) || ids.length >= MAX_INCREMENTAL_ITEMS) return null;
      ids.push(id);
    }
    return { ids, fingerprint: { total, ...current } };
  }

  // An Eagle-side change: re-read only the items whose stamp moved. Writes
  // MultiView made itself were already applied by refreshItem and compare
  // equal here, so they neither rebuild nor save.
  async refresh(libraryPath = this.libraryPath, { recheck = true } = {}) {
    const resolved = libraryPath ? path.resolve(libraryPath) : null;
    if (resolved !== this.libraryPath) return null;
    if (this.refreshing) {
      this.refreshQueued = true;
      return this.refreshing;
    }
    this.refreshing = this.refreshChanged(resolved).finally(() => {
      this.refreshing = null;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.refresh(resolved, { recheck: false }).catch(() => {});
      }
    });
    const result = await this.refreshing;
    if (recheck && !this.closed && resolved === this.libraryPath) {
      clearTimeout(this.recheckTimer);
      this.recheckTimer = setTimeout(() => {
        this.recheckTimer = null;
        this.refresh(resolved, { recheck: false }).catch(() => {});
      }, REFRESH_RECHECK_MS);
      this.recheckTimer.unref?.();
    }
    return result;
  }

  async refreshChanged(libraryPath) {
    if (!this.ready || this.building || !this.reconciled) return this.start(libraryPath);
    const generation = this.generation;
    let plan = null;
    try {
      plan = await this.changesSince(this.reconciled, libraryPath);
      if (plan?.ids.length) {
        const items = new Map();
        for (let index = 0; index < plan.ids.length; index += 100) {
          const chunk = plan.ids.slice(index, index + 100);
          const page = await this.client.request('/api/v2/item/get', { method: 'POST', body: { ids: chunk, limit: chunk.length } });
          for (const item of Array.isArray(page?.data) ? page.data : []) {
            if (item?.id) items.set(item.id, item);
          }
        }
        // Eagle does not list trashed items by id: reconcile in full.
        if (plan.ids.some(id => !items.has(id))) plan = null;
        else plan.items = [...items.values()];
      }
    } catch {
      plan = null;
    }
    if (generation !== this.generation || libraryPath !== this.libraryPath) return null;
    if (!plan) return this.start(libraryPath);
    const before = this.changes;
    for (const item of plan.items || []) await this.refreshItem(item, libraryPath);
    if (generation !== this.generation) return null;
    this.reconciled = plan.fingerprint;
    const result = { ready: true, indexed: this.entries.size };
    if (this.changes !== before) this.emitReady(result);
    return result;
  }

  // Item edits (tags, names, ratings) arrive in batches of hundreds; only a
  // few original files are read at a time.
  async withFileRead(task) {
    if (this.activeFileReads >= REFRESH_READ_CONCURRENCY) {
      await new Promise(resolve => this.waitingFileReads.push(resolve));
    }
    this.activeFileReads += 1;
    try {
      return await task();
    } finally {
      this.activeFileReads -= 1;
      this.waitingFileReads.shift()?.();
    }
  }

  /** Read file metadata, falling back to stealth pixels when missing or partial (model-only). */
  async readEmbeddedMetadata(filePath, ext) {
    const metadata = await this.readMetadata(filePath, ext);
    if (metadata && !metadata.partial) return metadata;
    const stealth = this.readStealthMetadata ? await this.readStealthMetadata(filePath, ext) : null;
    return stealth || metadata;
  }

  async refreshItem(item, libraryPath = this.libraryPath) {
    if (!this.ready || !item?.id || path.resolve(String(libraryPath || '')) !== this.libraryPath) return false;
    const ext = String(item.ext || '').toLowerCase();
    const previous = this.entries.get(item.id);
    // A metadata edit leaves the original untouched: when its type and size
    // are unchanged, keep the embedded text already indexed instead of
    // reading the whole file again.
    let embeddedText = null;
    if (previous?.item && typeof previous.text === 'string' && previous.item.size === item.size
      && String(previous.item.ext || '').toLowerCase() === ext) {
      const prefix = lower(itemText(previous.item));
      if (previous.text.startsWith(prefix)) embeddedText = previous.text.slice(prefix.length + 1);
    }
    if (embeddedText === null) {
      let embedded = null;
      if (IMAGE_EXTENSIONS.has(ext) && !(Number(item.size) > MAX_METADATA_FILE_BYTES)) {
        embedded = await this.withFileRead(async () => {
          try {
            const fileURL = await this.client.fileURLForItem(item, this.libraryPath);
            if (!fileURL) return null;
            const filePath = fileURLToPath(fileURL);
            return await this.readEmbeddedMetadata(filePath, item.ext);
          } catch {
            return null;
          }
        });
      }
      embeddedText = lower(metadataText(embedded));
    }
    if (path.resolve(String(libraryPath || '')) !== this.libraryPath) return false;
    const sequence = previous?.sequence ?? this.entries.size;
    const revision = `${item.modificationTime || item.mtime || item.size || 0}`;
    const compact = compactItem(item, sequence);
    const text = `${lower(itemText(item))}\n${embeddedText}`;
    if (previous?.revision === revision && previous.text === text && sameItem(previous.item, compact)) return true;
    this.entries.set(item.id, { id: item.id, revision, sequence, item: compact, text });
    this.markChanged();
    this.scheduleSave();
    return true;
  }

  async build(generation) {
    let items;
    // Read before listing: a change landing in between shows up again on
    // the next refresh instead of being missed.
    const fingerprint = await this.fingerprint(this.libraryPath);
    try {
      items = await this.client.listAllItems();
    } catch {
      return { ready: this.ready, indexed: this.entries.size, error: 'Eagle 无法读取全部素材' };
    }
    if (generation !== this.generation) return { ready: false, indexed: 0 };

    let dirty = false;
    const liveIds = new Set(items.map(item => item?.id).filter(Boolean));
    for (const id of this.entries.keys()) {
      if (!liveIds.has(id)) {
        this.entries.delete(id);
        dirty = true;
      }
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length && generation === this.generation) {
        const sequence = cursor;
        const item = items[cursor++];
        if (!item?.id || item.isDeleted) {
          if (item?.id) {
            const next = { id: item.id, item: compactItem(item, sequence), text: '' };
            const previous = this.entries.get(item.id);
            if (!previous || previous.text !== '' || previous.revision !== undefined || !sameItem(previous.item, next.item)) dirty = true;
            this.entries.set(item.id, next);
          }
          continue;
        }
        const compact = compactItem(item, sequence);
        const revision = `${item.modificationTime || item.mtime || item.size || 0}`;
        const previous = this.entries.get(item.id);
        if (previous?.revision === revision && previous.item) {
          // A new position alone is not worth a write: the next build
          // recomputes every sequence anyway.
          if (!sameItem(previous.item, compact)) dirty = true;
          previous.item = compact;
          previous.sequence = sequence;
          continue;
        }
        let embedded = null;
        if (IMAGE_EXTENSIONS.has(String(item.ext || '').toLowerCase()) && !(Number(item.size) > MAX_METADATA_FILE_BYTES)) {
          try {
            const fileURL = await this.client.fileURLForItem(item, this.libraryPath);
            if (fileURL) {
              const filePath = fileURLToPath(fileURL);
              embedded = await this.readEmbeddedMetadata(filePath, item.ext);
            }
          } catch {}
        }
        this.entries.set(item.id, {
          id: item.id,
          revision,
          sequence,
          item: compact,
          text: lower(`${itemText(item)}\n${metadataText(embedded)}`)
        });
        dirty = true;
        if (sequence % 200 === 0) await new Promise(resolve => setImmediate(resolve));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, items.length || 1) }, worker));
    if (generation !== this.generation) return { ready: false, indexed: this.entries.size };
    const hadReadyIndex = this.ready;
    this.ready = true;
    this.reconciled = fingerprint;
    if (dirty) this.markChanged();
    // A first build is written right away; later ones join the throttle.
    if (!hadReadyIndex) await this.save().catch(() => {});
    else this.scheduleSave();
    const result = { ready: true, indexed: this.entries.size };
    this.emitReady(result);
    return result;
  }

  async search(query, { offset = 0, limit = 160, matcher = null, folderText = null } = {}) {
    const matches = await this.matchingEntries(query, matcher, folderText);
    if (!matches) return null;
    const start = Math.max(0, Number(offset) || 0);
    const pageSize = Math.min(500, Math.max(1, Number(limit) || 160));
    const data = matches.slice(start, start + pageSize).map(entry => entry.item);
    return {
      data,
      total: matches.length,
      offset: start,
      limit: pageSize,
      nextOffset: start + data.length,
      hasMore: start + data.length < matches.length,
      estimated: false,
      metadataIndexed: true
    };
  }

  // Every matching id, in search() order (⌘A over a search, P6-02).
  async searchIds(query, { matcher = null, folderText = null } = {}) {
    const matches = await this.matchingEntries(query, matcher, folderText);
    return matches ? matches.map(entry => entry.item.id) : null;
  }

  // Each term must be in the item's own text or, as Eagle's search scopes
  // 文件夹名称 and 文件夹描述 (both on by default) have it, in the name or
  // description of a folder holding it: folderText(item), read at query time
  // so a renamed folder needs no reindex.
  async matchingEntries(query, matcher, folderText = null) {
    const terms = searchTerms(query);
    if (!terms.length || !this.ready) return null;
    const matches = [];
    let examined = 0;
    for (const entry of this.entries.values()) {
      examined += 1;
      if (!entry?.item || entry.item.isDeleted) continue;
      if (matcher && !matcher(entry.item)) continue;
      let folders = null;
      const inFolders = term => {
        if (!folderText) return false;
        if (folders === null) folders = lower(folderText(entry.item));
        return folders.includes(term);
      };
      if (terms.every(term => entry.text.includes(term) || inFolders(term))) matches.push(entry);
      if (examined % 500 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    matches.sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0));
    return matches;
  }
}

module.exports = { MetadataSearchIndex, metadataText, itemText, searchTerms, hasAdvancedSyntax };
