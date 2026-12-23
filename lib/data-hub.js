'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { detectConflicts, applySetDelta } = require('./conflict');
const { folderPlacementScript } = require('./folder-placement');
const { folderRemovalScript, folderRemovalUndoScript } = require('./folder-removal');
const { hasAdvancedSyntax } = require('./metadata-search-index');
const { changedTagNames } = require('./tag-tally');
const { indexedFolder, indexedFolderPath, indexedParentId } = require('../src/folder-index');
const { buildModel } = require('../src/folder-shortcuts');
const { emptyViewFacets, addViewFacet } = require('./eagle-client');

// Folder lookups go through a per-tree index (src/folder-index.js), so the
// "every old id still present" checks below stay linear in the tree size.
// Trees here are Eagle responses or overlayFolder copies, never edited in place.
function findFolder(nodes, id) {
  if (Array.isArray(nodes)) return indexedFolder(nodes, id);
  for (const folder of nodes || []) {
    if (folder.id === id) return folder;
    const child = findFolder(folder.children, id);
    if (child) return child;
  }
  return null;
}

// How long a library/info read vouches for the open library inside a batch
// (ensureLibraryPath with reuse). The hub polls every 900 ms, so the writes of
// a batch ride the polls instead of reading the 1 MB library info per write.
const LIBRARY_PATH_TRUST_MS = 1000;
// Writes in flight at once for a selection batch (mutateSetBatch). A dry run
// (writes replaced by reads) of 160 items took 226/131/90 ms at 4/8/16; real
// writes also occupy Eagle's own process, so it stays moderate and capped.
const SET_BATCH_CONCURRENCY = 8;
const SET_BATCH_MAX_CONCURRENCY = 16;
// Eagle answers /api/v2/library/info by reading and parsing the library's
// whole metadata.json (about 0.9 MB here) synchronously in its own UI process,
// and nothing else in that answer changes without the file being rewritten,
// except the library itself when Eagle switches. With a library probe (stat
// only, never a read) a poll skips the read while metadata.json and Eagle's
// Settings file (it records the library being opened before Eagle switches)
// are unchanged, and only checks Eagle is still up. It still reads at least
// this often, and every poll for a while after Settings changes, since the
// switch itself lands once Eagle has reloaded the new library.
const LIBRARY_FULL_READ_INTERVAL_MS = 5000;
const LIBRARY_SWITCH_WATCH_MS = 15000;

// The colours Eagle's own folder menu offers; '' is "无".
const FOLDER_ICON_COLORS = new Set(['', 'red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'pink']);
const FOLDER_PROPERTY_FIELDS = new Set(['iconColor', 'description']);

function findFolderLocation(nodes, id, parentId = null) {
  if (Array.isArray(nodes) && parentId === null) {
    const folder = indexedFolder(nodes, id);
    return folder ? { folder, parentId: indexedParentId(nodes, id) } : null;
  }
  for (const folder of nodes || []) {
    if (folder.id === id) return { folder, parentId };
    const child = findFolderLocation(folder.children, id, folder.id);
    if (child) return child;
  }
  return null;
}

// A folder's auto tags (Eagle's getExtendTags): its own tags, then each
// ancestor's while the ancestor carries a tags list, de-duplicated and
// reversed so the outermost ancestor's tags come first.
function folderExtendTags(nodes, id) {
  const tags = [];
  let location = findFolderLocation(nodes, id);
  while (location) {
    tags.push(...(Array.isArray(location.folder.tags) ? location.folder.tags : []));
    const parent = location.parentId ? findFolderLocation(nodes, location.parentId) : null;
    if (!parent || !parent.folder.tags) break;
    location = parent;
  }
  return [...new Set(tags)].reverse();
}

function folderStructure(folder) {
  return { id: folder.id, children: (folder.children || []).map(folderStructure) };
}

function overlayFolder(nodes, id, patch) {
  let changed = false;
  const next = (nodes || []).map(folder => {
    if (folder.id === id) {
      changed = true;
      return { ...folder, ...patch };
    }
    const children = overlayFolder(folder.children, id, patch);
    if (children === folder.children) return folder;
    changed = true;
    return { ...folder, children };
  });
  return changed ? next : nodes;
}

function folderIds(nodes, result = new Set()) {
  for (const folder of nodes || []) {
    if (folder?.id) result.add(folder.id);
    folderIds(folder?.children, result);
  }
  return result;
}

class DataHub extends EventEmitter {
  constructor(client, { metadataSearchIndex = null, folderShortcutStore = null, libraryProbe = null } = {}) {
    super();
    this.client = client;
    this.metadataSearchIndex = metadataSearchIndex;
    this.folderShortcutStore = folderShortcutStore;
    // libraryProbe: { settingsPath, stat } when Eagle runs on this machine;
    // without it every poll reads library/info.
    this.libraryProbe = libraryProbe ? {
      settingsPath: libraryProbe.settingsPath || null,
      stat: libraryProbe.stat || (file => require('node:fs').promises.stat(file))
    } : null;
    // The probe signatures the last applied library/info read was based on.
    this.probeState = null;
    this.lastFullReadAt = 0;
    this.fullReadUntil = 0;
    this.fullReadIntervalMs = LIBRARY_FULL_READ_INTERVAL_MS;
    this.library = null;
    this.connected = false;
    this.lastModificationTime = null;
    this.itemCache = new Map();
    this.watchers = new Map();
    this.writeQueues = new Map();
    this.supplementalLibraryPath = null;
    this.supplementalItems = new Map();
    this.pollTimer = null;
    this.polling = false;
    this.tick = 0;
    // Library snapshots may be read by a poll while a folder mutation is in
    // flight.  Epochs invalidate every read that started before the latest
    // accepted write, while depth prevents a read that started during the
    // write from committing before the write publishes its snapshot.
    this.snapshotEpoch = 0;
    this.snapshotWriteDepth = 0;
    this.snapshotRevision = 0;
    // Revisions restart at 0 with the process; clients that outlive a
    // restart compare this id to know their revision counters are obsolete.
    this.instanceId = require('node:crypto').randomUUID();
    this.snapshotCommitRevision = 0;
    this.connectionGeneration = 0;
    this.connectionPromise = null;
    this.libraryEpoch = 0;
    // The library path Eagle last reported and when that read was sent.
    this.libraryPathSeen = null;
    this.libraryPathRead = null;
    this.libraryPathTrustMs = LIBRARY_PATH_TRUST_MS;
    this.librarySwitches = 0;
    this.itemRevisions = new Map();
    this.itemWriteRevision = 0;
    this.folderTreeDirty = false;
    this.metadataSearchIndex?.on('ready', () => {
      this.emit('query-invalidated', {
        reason: 'metadata-index-ready',
        libraryPath: this.library?.path || null
      });
    });
  }

  beginSnapshotWrite() {
    this.snapshotEpoch += 1;
    this.snapshotWriteDepth += 1;
  }

  endSnapshotWrite() {
    this.snapshotEpoch += 1;
    this.snapshotWriteDepth = Math.max(0, this.snapshotWriteDepth - 1);
  }

  snapshotIsCurrent(epoch) {
    return epoch === this.snapshotEpoch && this.snapshotWriteDepth === 0;
  }

  async folderTreeWithContinuity(previousFolders = [], options) {
    const previousIds = folderIds(previousFolders);
    let folders = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      folders = await this.client.folderTree(options);
      const complete = [...previousIds].every(id => findFolder(folders, id));
      if (complete || attempt === 2) return folders;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return folders;
  }

  nextSnapshotRevision() {
    this.snapshotRevision += 1;
    return this.snapshotRevision;
  }

  publishLibrarySnapshot(library, { source = 'multiview', origin = null, notify = true, folderTreeFresh = true,
    reason = null, advanceCommitRevision = true } = {}) {
    if (advanceCommitRevision) this.snapshotCommitRevision += 1;
    const libraryChanged = Boolean(this.library?.path && this.library.path !== library.path);
    if (libraryChanged) {
      this.libraryEpoch += 1;
      this.itemCache.clear();
      this.itemRevisions.clear();
      this.watchers.clear();
      this.setSupplementalItems(null, []);
    }
    this.connected = true;
    this.library = library;
    this.folderTreeDirty = !folderTreeFresh;
    if (folderTreeFresh) this.lastModificationTime = library.modificationTime;
    else if (libraryChanged) this.lastModificationTime = null;
    if (this.metadataSearchIndex && (libraryChanged || !this.metadataSearchIndex.libraryPath)) {
      this.metadataSearchIndex.start(library.path).catch(() => {});
    } else if (this.metadataSearchIndex && notify && source === 'eagle') {
      this.metadataSearchIndex.scheduleRefresh(library.path);
    }
    if (notify || libraryChanged) this.emit('library-changed', {
      library, libraryChanged, source, origin, revision: this.nextSnapshotRevision(), hubInstance: this.instanceId,
      // 'folder-move': only the folder structure changed, by MultiView.
      ...(reason ? { reason } : {})
    });
    return libraryChanged;
  }

  connect({ notify = false, source = 'multiview', origin = null } = {}) {
    const generation = ++this.connectionGeneration;
    const commitRevision = this.snapshotCommitRevision;
    this.beginSnapshotWrite();
    const operation = (async () => {
      try {
        const sentAt = Date.now();
        const [app, library, folders] = await Promise.all([this.client.appInfo(), this.readLibraryInfo(), this.client.folderTree()]);
        this.lastFullReadAt = Math.max(this.lastFullReadAt, sentAt);
        if (generation !== this.connectionGeneration) return this.connectionPromise;
        // A folder mutation may publish while this connect is in flight,
        // without starting another connect. Do not replace its committed tree.
        if (commitRevision !== this.snapshotCommitRevision) return { app, library: this.library };
        library.folders = folders;
        this.publishLibrarySnapshot(library, { notify, source, origin });
        this.emit('status', { connected: true, app, library });
        return { app, library, revision: this.snapshotRevision, hubInstance: this.instanceId };
      } finally { this.endSnapshotWrite(); }
    })();
    this.connectionPromise = operation;
    return operation;
  }

  startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.poll().catch(() => {}), 900);
  }

  stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  // Stat only: the probe never opens Eagle's files. unchanged means the last
  // applied library/info read still stands (see LIBRARY_FULL_READ_INTERVAL_MS);
  // signatures are recorded once a read based on them has been applied.
  async probeLibraryFiles() {
    const probe = this.libraryProbe;
    const libraryPath = this.library?.path;
    if (!probe || !libraryPath || !this.connected || this.folderTreeDirty) return null;
    const signature = async file => {
      try {
        const stat = await probe.stat(file);
        return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      } catch {
        return null;
      }
    };
    const [metadata, settings] = await Promise.all([
      signature(path.join(libraryPath, 'metadata.json')),
      probe.settingsPath ? signature(probe.settingsPath) : ''
    ]);
    const previous = this.probeState;
    const now = Date.now();
    if (previous && settings !== previous.settings) {
      this.fullReadUntil = Math.max(this.fullReadUntil, now + LIBRARY_SWITCH_WATCH_MS);
    }
    const unchanged = Boolean(metadata && previous && previous.libraryPath === libraryPath
      && previous.metadata === metadata && previous.settings === settings
      && now >= this.fullReadUntil && now - this.lastFullReadAt < this.fullReadIntervalMs);
    return { unchanged, signatures: metadata ? { libraryPath, metadata, settings } : null };
  }

  async refreshWatchedOnTick() {
    if (this.tick % 3 === 0 && this.watchers.size) {
      await this.refreshWatchedItems().catch(() => {});
    }
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    this.tick += 1;
    const snapshotEpoch = this.snapshotEpoch;
    try {
      const probe = await this.probeLibraryFiles();
      if (probe?.unchanged) {
        // Nothing library/info reports can have changed; only check that
        // Eagle still answers, as the read used to.
        await this.client.appInfo();
        await this.refreshWatchedOnTick();
        return;
      }
      const sentAt = Date.now();
      const library = await this.readLibraryInfo();
      const libraryChanged = this.library?.path !== library.path;
      const metadataChanged = this.lastModificationTime !== library.modificationTime;
      const previousFolders = this.library?.folders || [];
      const wasConnected = this.connected;
      let folderTreeFresh = true;
      if (libraryChanged || metadataChanged || this.folderTreeDirty) {
        try {
          library.folders = await this.folderTreeWithContinuity(libraryChanged ? [] : previousFolders);
        } catch {
          // libraryInfo succeeded, so Eagle is still connected. Keep the last
          // usable tree instead of disabling every window because one
          // secondary request failed. A library switch gets one clean retry.
          folderTreeFresh = false;
          library.folders = libraryChanged ? [] : previousFolders;
        }
      } else {
        library.folders = previousFolders;
      }
      // A folder rename or library switch published a newer snapshot while
      // this poll was reading.  Never let this late response roll the hub
      // back to an older or partial folder tree.
      if (!this.snapshotIsCurrent(snapshotEpoch)) return;
      const notify = libraryChanged || metadataChanged || this.folderTreeDirty;
      // Keep the latest library info without invalidating validations against
      // an unchanged tree and connection.
      this.publishLibrarySnapshot(library, { source: 'eagle', notify, folderTreeFresh,
        advanceCommitRevision: notify || !wasConnected });
      this.lastFullReadAt = Math.max(this.lastFullReadAt, sentAt);
      this.probeState = probe?.signatures || null;
      if (!wasConnected) this.emit('status', { connected: true, library });
      await this.refreshWatchedOnTick();
    } catch (error) {
      if (!this.snapshotIsCurrent(snapshotEpoch)) return;
      if (this.connected) {
        this.connected = false;
        this.emit('status', { connected: false, message: 'Eagle 未运行或接口暂不可用' });
      }
    } finally {
      this.polling = false;
    }
  }

  setWatchedIds(owner, ids) {
    this.watchers.set(owner, new Set((ids || []).slice(0, 300)));
  }

  removeWatcher(owner) {
    this.watchers.delete(owner);
  }

  async refreshWatchedItems() {
    const read = this.captureItemRead();
    const ids = [...new Set([...this.watchers.values()].flatMap(set => [...set]))];
    const chunks = [];
    for (let index = 0; index < ids.length; index += 100) chunks.push(ids.slice(index, index + 100));
    let cursor = 0;
    let succeeded = 0;
    let firstError = null;
    const run = async () => {
      while (cursor < chunks.length) {
        const chunk = chunks[cursor++];
        let page;
        try {
          page = await this.client.request('/api/v2/item/get', {
            method: 'POST',
            body: { ids: chunk, limit: 100 }
          });
          succeeded += 1;
        } catch (error) {
          firstError ||= error;
          continue;
        }
        const changed = [];
        const tagNames = [];
        if (!this.itemReadIsCurrent(read)) return;
        for (const item of page.data || []) {
          if (this.itemRevisions.get(item.id) !== read.revisions.get(item.id)) continue;
          const old = this.itemCache.get(item.id);
          if (!old || old.modificationTime !== item.modificationTime || JSON.stringify(old) !== JSON.stringify(item)) {
            this.itemCache.set(item.id, item);
            changed.push(item);
            if (old) tagNames.push(...changedTagNames(old, item));
          }
        }
        if (changed.length) this.emit('items-changed', { items: changed, source: 'eagle', libraryPath: read.libraryPath });
        if (tagNames.length) this.emit('item-tags-touched', { names: [...new Set(tagNames)], libraryPath: read.libraryPath });
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, chunks.length) }, run));
    if (chunks.length && !succeeded) throw firstError || new Error('无法刷新可见素材');
  }

  setSupplementalItems(libraryPath, items = []) {
    this.supplementalLibraryPath = libraryPath ? path.resolve(libraryPath) : null;
    this.supplementalItems = new Map((items || []).filter(item => item?.id).map(item => [item.id, item]));
  }

  addSupplementalItems(libraryPath, items = []) {
    const resolved = libraryPath ? path.resolve(libraryPath) : null;
    if (!resolved || resolved !== path.resolve(this.library?.path || '')) return false;
    if (this.supplementalLibraryPath !== resolved) this.setSupplementalItems(resolved, []);
    for (const item of items || []) if (item?.id) this.supplementalItems.set(item.id, item);
    return true;
  }

  updateSupplementalItem(item) {
    if (item?.id && this.supplementalItems.has(item.id)) this.supplementalItems.set(item.id, item);
  }

  supplementalMatches(item, query = {}) {
    if (!item || item.isDeleted || query.random || query.smartFolderId) return false;
    const matcher = this.client.constructor.matchesSearchConstraints;
    if (typeof matcher === 'function' && !matcher(item, query)) return false;
    const search = String(query.search || '').trim().toLocaleLowerCase('zh-CN');
    if (!search) return true;
    const haystack = [item.name, item.annotation, item.url, ...(item.tags || []), this.itemFolderText(item)].join('\n').toLocaleLowerCase('zh-CN');
    return search.split(/\s+/).filter(Boolean).every(term => haystack.includes(term));
  }

  // The names and descriptions of the folders holding an item: Eagle's search
  // scopes 文件夹名称 and 文件夹描述, on by default. The lookup is rebuilt
  // when the folder tree object changes.
  itemFolderText(item) {
    const folders = this.library?.folders;
    if (!Array.isArray(folders) || !(item?.folders || []).length) return '';
    if (this.folderTextSource !== folders) {
      const texts = new Map();
      const visit = nodes => (nodes || []).forEach(folder => {
        if (!folder?.id || texts.has(folder.id)) return;
        texts.set(folder.id, [folder.name, folder.description].filter(Boolean).join('\n'));
        visit(folder.children);
      });
      visit(folders);
      this.folderTextSource = folders;
      this.folderTexts = texts;
    }
    return item.folders.map(id => this.folderTexts.get(id) || '').filter(Boolean).join('\n');
  }

  checkItemQueryLibrary(read, libraryPath = read.libraryPath) {
    if (!this.itemReadIsCurrent(read) || (libraryPath && (typeof libraryPath !== 'string' || !read.libraryPath
      || path.resolve(libraryPath) !== path.resolve(read.libraryPath)))) {
      throw Object.assign(new Error('Eagle 已切换资源库，请重新读取当前视图'), { code: 'LIBRARY_CHANGED' });
    }
  }

  async effectiveItemQuery(query, read) {
    this.checkItemQueryLibrary(read, query.libraryPath);
    const explicit = Array.isArray(query.folderIds);
    const search = Boolean(String(query.search || '').trim());
    if (!explicit && (!query.folderId || !search || !Array.isArray(this.library?.folders))) return query;
    const snapshot = explicit && this.folderShortcutStore && read.libraryPath
      // The shortcut RPC reports store errors. A missing or newer shortcut
      // file must not prevent ordinary folders from opening.
      ? await this.folderShortcutStore.get(read.libraryPath).catch(() => null) : null;
    this.checkItemQueryLibrary(read);
    const folders = this.library?.folders;
    if (!this.itemScopeModel || this.itemScopeModel.folders !== folders
      || this.itemScopeModel.libraryPath !== read.libraryPath || this.itemScopeModel.revision !== snapshot?.revision) {
      this.itemScopeModel = { folders, libraryPath: read.libraryPath, revision: snapshot?.revision,
        model: buildModel(folders, snapshot?.shortcuts) };
    }
    const { model } = this.itemScopeModel;
    if (!explicit) {
      const folderIds = model.folderScope([query.folderId], { descendants: true, shortcuts: false });
      return folderIds.length ? { ...query, folderIds } : query;
    }
    const roots = Array.isArray(query.folderScopeRoots) ? query.folderScopeRoots : [];
    const scopeRoots = [query.folderId, ...roots].filter(id => id && model.canonical.has(id));
    const reachable = new Set(model.folderScope(scopeRoots, { descendants: true }));
    const folderIds = [...new Set(query.folderIds.filter(id => reachable.has(id)))];
    return { ...query, folderId: scopeRoots[0] || query.folderId || roots[0], folderIds };
  }

  matchingSupplemental(query) {
    if (!this.supplementalItems.size || !this.library?.path
      || this.supplementalLibraryPath !== path.resolve(this.library.path)) return [];
    return [...this.supplementalItems.values()].filter(item => this.supplementalMatches(item, query))
      .sort((left, right) => Number(right.modificationTime || right.mtime || 0) - Number(left.modificationTime || left.mtime || 0));
  }

  itemIndexOptions(query, supplemental) {
    const index = this.metadataSearchIndex;
    if (!index?.ready || !this.library?.path || index.libraryPath !== path.resolve(this.library.path)
      || !String(query.search || '').trim() || hasAdvancedSyntax(query.search) || query.random
      || query.smartFolderId || query.searchScope || supplemental.length) return null;
    return {
      matcher: item => this.client.constructor.matchesSearchConstraints(item, query),
      folderText: item => this.itemFolderText(item)
    };
  }

  async scopedViewSummary(query, facets) {
    const read = this.captureItemRead();
    const effectiveQuery = await this.effectiveItemQuery(query, read);
    const summary = facets ? emptyViewFacets() : { count: 0, size: 0 };
    if (effectiveQuery.folderIds?.length === 0) return summary;
    const supplemental = this.matchingSupplemental(effectiveQuery);
    if (!effectiveQuery.folderIds || effectiveQuery.random || !supplemental.length) {
      const fast = await (facets ? this.client.viewFacets(effectiveQuery) : this.client.viewStats(effectiveQuery));
      this.checkItemQueryLibrary(read);
      if (!effectiveQuery.folderIds || effectiveQuery.random || fast) return fast;
    }

    const seen = new Set();
    const add = item => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      if (facets) addViewFacet(summary, item);
      else {
        summary.count += 1;
        summary.size += Number(item.size) || 0;
      }
    };
    const options = this.itemIndexOptions(effectiveQuery, supplemental);
    const matches = options && await this.metadataSearchIndex.matchingEntries(effectiveQuery.search, options.matcher, options.folderText);
    if (matches) matches.forEach(entry => add(entry.item));
    else for await (const page of this.client.viewItemPages(effectiveQuery)) {
      this.checkItemQueryLibrary(read);
      page.forEach(add);
    }
    supplemental.forEach(add);
    this.checkItemQueryLibrary(read);
    return summary;
  }

  viewStats(query = {}) {
    return this.scopedViewSummary(query, false);
  }

  viewFacets(query = {}) {
    return this.scopedViewSummary(query, true);
  }

  discardIndexedSupplemental(ids) {
    if (ids.length) {
      for (const id of ids) this.supplementalItems.delete(id);
      this.emit('supplemental-indexed', { libraryPath: this.library?.path, ids });
    }
  }

  async query(query = {}, staleRetries = 0) {
    const read = this.captureItemRead();
    const effectiveQuery = await this.effectiveItemQuery(query, read);
    this.checkItemQueryLibrary(read);
    const offset = Math.max(0, Number(query.offset) || 0);
    const limit = Math.min(500, Math.max(1, Number(query.limit) || 160));
    if (effectiveQuery.folderIds?.length === 0) return { data: [], total: 0, nextOffset: offset, hasMore: false };
    let supplemental = this.matchingSupplemental(effectiveQuery);
    const indexOptions = this.itemIndexOptions(effectiveQuery, supplemental);
    if (effectiveQuery.folderIds && supplemental.length) {
      const indexed = new Set(await this.client.viewItemIds(effectiveQuery));
      this.checkItemQueryLibrary(read);
      this.discardIndexedSupplemental(supplemental.filter(item => indexed.has(item.id)).map(item => item.id));
      supplemental = supplemental.filter(item => !indexed.has(item.id));
    }
    if (indexOptions) {
      const page = await this.metadataSearchIndex.search(effectiveQuery.search, {
        ...indexOptions,
        offset: effectiveQuery.offset,
        limit: effectiveQuery.limit
      });
      if (page) {
        this.checkItemQueryLibrary(read);
        if (read.writeRevision !== this.itemWriteRevision) return this.retryItemQuery(query, staleRetries);
        for (const item of page.data || []) this.itemCache.set(item.id, item);
        return page;
      }
    }
    const supplementalSlice = supplemental.slice(offset, Math.min(supplemental.length, offset + limit));
    const apiOffset = Math.max(0, offset - supplemental.length);
    const apiLimit = Math.max(1, limit - supplementalSlice.length);
    const page = await this.client.queryItems({ ...effectiveQuery, offset: apiOffset, limit: apiLimit });
    this.checkItemQueryLibrary(read);
    if (read.writeRevision !== this.itemWriteRevision) return this.retryItemQuery(query, staleRetries);
    const pageData = page.data || [];
    const indexedIds = pageData.map(item => item.id).filter(id => this.supplementalItems.has(id));
    if (indexedIds.length) {
      this.discardIndexedSupplemental(indexedIds);
      return this.query(query, staleRetries);
    }
    const data = [...supplementalSlice, ...pageData].slice(0, limit);
    const total = Number(page.total || 0) + supplemental.length;
    const apiNextOffset = Number.isFinite(Number(page.nextOffset)) ? Number(page.nextOffset) : apiOffset + pageData.length;
    const nextOffset = supplementalSlice.length < limit
      ? Math.max(offset + data.length, supplemental.length + apiNextOffset)
      : offset + data.length;
    const merged = {
      ...page,
      data,
      total,
      nextOffset,
      hasMore: Boolean(page.hasMore) || offset + data.length < total
    };
    for (const item of data) this.itemCache.set(item.id, item);
    return merged;
  }

  retryItemQuery(query, staleRetries) {
    if (staleRetries >= 2) {
      throw Object.assign(new Error('素材正在连续更新，请稍后刷新当前视图'), { code: 'QUERY_CHANGED' });
    }
    return this.query(query, staleRetries + 1);
  }

  // Every id of query()'s view (P6-02 ⌘A): not-yet-indexed imports, then
  // the indexed full-text matches or the Eagle API's. Null when it cannot
  // be listed (random views).
  async viewIds(query = {}) {
    const read = this.captureItemRead();
    const effectiveQuery = await this.effectiveItemQuery(query, read);
    this.checkItemQueryLibrary(read);
    if (effectiveQuery.folderIds?.length === 0) return [];
    let supplemental = this.matchingSupplemental(effectiveQuery);
    const options = this.itemIndexOptions(effectiveQuery, supplemental);
    let ids = null;
    if (effectiveQuery.folderIds && supplemental.length) {
      ids = await this.client.viewItemIds(effectiveQuery);
      const indexed = new Set(ids);
      supplemental = supplemental.filter(item => !indexed.has(item.id));
    }
    if (options) ids = await this.metadataSearchIndex.searchIds(effectiveQuery.search, options) || ids;
    if (!ids) ids = await this.client.viewItemIds(effectiveQuery);
    this.checkItemQueryLibrary(read);
    if (!ids) return null;
    return [...new Set([...supplemental.map(item => item.id), ...ids])];
  }

  // Where `id` sits in query()'s order: not-yet-indexed imports come first,
  // then the Eagle API order. -1 when absent, null when it cannot be told.
  async locateItem(query, id) {
    const read = this.captureItemRead();
    const effectiveQuery = await this.effectiveItemQuery(query, read);
    this.checkItemQueryLibrary(read);
    const supplemental = this.matchingSupplemental(effectiveQuery);
    const useScopedOrder = effectiveQuery.folderIds
      && (effectiveQuery.folderIds.length !== 1 || effectiveQuery.search?.trim() || supplemental.length);
    if (useScopedOrder || this.itemIndexOptions(effectiveQuery, supplemental)) {
      const ids = await this.viewIds(query);
      this.checkItemQueryLibrary(read);
      return { index: ids ? ids.indexOf(id) : null };
    }
    const early = supplemental.findIndex(item => item.id === id);
    if (early !== -1) return { index: early };
    const index = await this.client.locateItemIndex(effectiveQuery, id);
    this.checkItemQueryLibrary(read);
    return { index: index === null || index === -1 ? index : supplemental.length + index };
  }

  captureItemRead() {
    return { epoch: this.libraryEpoch, libraryPath: this.library?.path || null, writeRevision: this.itemWriteRevision, revisions: new Map(this.itemRevisions) };
  }

  itemReadIsCurrent(read) {
    return read.epoch === this.libraryEpoch && read.libraryPath === (this.library?.path || null);
  }

  markItemWrite(id) {
    this.itemWriteRevision += 1;
    this.itemRevisions.set(id, (this.itemRevisions.get(id) || 0) + 1);
  }

  publishItemMutation(item, { libraryPath = this.library?.path || null, origin = null, reason = 'item-update', previous = null } = {}) {
    return this.publishItemMutations([{ item, previous }], { libraryPath, origin, reason });
  }

  // A batch is announced once: one items-changed carrying every item and one
  // query-invalidated, so each window re-renders and re-queries once.
  publishItemMutations(entries, { libraryPath = this.library?.path || null, origin = null, reason = 'item-update' } = {}) {
    if (libraryPath !== (this.library?.path || null) || !entries.length) return false;
    const tagNames = new Set();
    for (const entry of entries) {
      const { item } = entry;
      this.markItemWrite(item.id);
      const previous = entry.previous || this.itemCache.get(item.id);
      this.itemCache.set(item.id, item);
      this.metadataSearchIndex?.refreshItem(item, libraryPath).catch(() => {});
      this.updateSupplementalItem(item);
      // Tag edits go through mutate/mutateSet, which pass the version they
      // changed; other publishers (comments, thumbnails, pins) leave tags alone.
      if (previous) for (const name of changedTagNames(previous, item)) tagNames.add(name);
    }
    const items = entries.map(entry => entry.item);
    this.emit('items-changed', { items, source: 'multiview', origin, libraryPath });
    if (tagNames.size) this.emit('item-tags-touched', { names: [...tagNames], libraryPath });
    this.emit('query-invalidated', items.length === 1
      ? { reason, id: items[0].id, libraryPath }
      : { reason, ids: items.map(item => item.id), libraryPath });
    return true;
  }

  enqueue(id, operation) {
    const previous = this.writeQueues.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    this.writeQueues.set(id, current);
    current.then(() => {
      if (this.writeQueues.get(id) === current) this.writeQueues.delete(id);
    }, () => {
      if (this.writeQueues.get(id) === current) this.writeQueues.delete(id);
    });
    return current;
  }

  // Every library/info read the hub makes is noted with the time it was sent
  // and the library epoch then, so the writes of a batch can share one read.
  async readLibraryInfo() {
    const sentAt = Date.now();
    const epoch = this.libraryEpoch;
    try {
      const library = await this.client.libraryInfo();
      this.noteLibraryPath(library?.path, sentAt, epoch);
      return library;
    } catch (error) {
      this.libraryPathSeen = null;
      throw error;
    }
  }

  noteLibraryPath(libraryPath, sentAt, epoch) {
    const resolved = libraryPath ? path.resolve(libraryPath) : null;
    const seen = this.libraryPathSeen;
    if (seen && sentAt < seen.sentAt) {
      // A slower, older read never extends the trust, and a disagreeing one
      // withdraws it.
      if (seen.path !== resolved) this.libraryPathSeen = null;
      return;
    }
    this.libraryPathSeen = { path: resolved, sentAt, epoch };
  }

  // A recent read vouches for the library only while nothing has moved on
  // since: same epoch, the hub still on that library, no switch in progress.
  libraryPathTrusted(target) {
    const seen = this.libraryPathSeen;
    if (!seen || seen.path !== target || seen.epoch !== this.libraryEpoch || this.librarySwitches) return false;
    if (this.library?.path && path.resolve(this.library.path) !== target) return false;
    return Date.now() - seen.sentAt < this.libraryPathTrustMs;
  }

  // Concurrent batch checks (a batch runs four writes at once) join a read
  // that is still in flight if it was sent recently enough to be trusted.
  sharedLibraryRead() {
    const pending = this.libraryPathRead;
    if (pending && !this.librarySwitches && pending.epoch === this.libraryEpoch
      && Date.now() - pending.sentAt < this.libraryPathTrustMs) return pending.promise;
    const read = { sentAt: Date.now(), epoch: this.libraryEpoch, promise: null };
    read.promise = this.readLibraryInfo().finally(() => {
      if (this.libraryPathRead === read) this.libraryPathRead = null;
    });
    this.libraryPathRead = read;
    return read.promise;
  }

  // While MultiView itself switches Eagle's library every check reads again;
  // the connect that finishes the switch moves the epoch on.
  beginLibrarySwitch() {
    this.librarySwitches += 1;
    this.libraryPathSeen = null;
    this.libraryPathRead = null;
  }

  endLibrarySwitch() {
    this.librarySwitches = Math.max(0, this.librarySwitches - 1);
  }

  // reuse: a check between the writes of one batch, which may rely on a read
  // sent within libraryPathTrustMs. Checks at a batch's start and end, and
  // any after waiting on the user or on Eagle, read again (the default).
  async ensureLibraryPath(expectedPath, { reuse = false } = {}) {
    if (!expectedPath) return;
    const target = path.resolve(expectedPath);
    if (reuse && this.libraryPathTrusted(target)) return;
    // Eagle answers /api/v2/library/info from the metadata.json snapshot on
    // disk, which briefly lags while it is rewriting a large import. Reading
    // the old path once used to abort finished work, so the check now only
    // fails after the mismatch survives several reads.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 150 * attempt));
      const current = reuse ? await this.sharedLibraryRead() : await this.readLibraryInfo();
      if (current?.path && path.resolve(current.path) === target) return;
    }
    const error = new Error('Eagle 已切换资源库，本次修改已取消，请在新资源库中重新操作');
    error.code = 'LIBRARY_CHANGED';
    throw error;
  }

  checkFolderShortcutLibrary(libraryPath, epoch, current = this.library) {
    if (!this.connected || this.librarySwitches || this.libraryEpoch !== epoch
      || !current?.path || path.resolve(current.path) !== libraryPath
      || !this.library?.path || path.resolve(this.library.path) !== libraryPath) {
      throw Object.assign(new Error('Eagle 已切换资源库或已断开，请刷新后重试'), { code: 'LIBRARY_CHANGED' });
    }
  }

  async readFolderShortcutLibrary(libraryPath, epoch) {
    this.checkFolderShortcutLibrary(libraryPath, epoch);
    const current = await this.readLibraryInfo();
    this.checkFolderShortcutLibrary(libraryPath, epoch, current);
    return current;
  }

  async folderTreeForShortcuts(libraryPath, epoch, { complete = false } = {}) {
    const before = await this.readFolderShortcutLibrary(libraryPath, epoch);
    const snapshotEpoch = this.snapshotEpoch;
    const commitRevision = this.snapshotCommitRevision;
    const previousIds = folderIds(this.library.folders);
    const folders = await this.folderTreeWithContinuity(this.library.folders, { complete });
    const after = await this.readFolderShortcutLibrary(libraryPath, epoch);
    if (!this.snapshotIsCurrent(snapshotEpoch) || !Array.isArray(folders)
      || (complete && (this.folderTreeDirty || commitRevision !== this.snapshotCommitRevision
        || before.modificationTime !== after.modificationTime))
      || [...previousIds].some(id => !findFolder(folders, id))) {
      throw new Error('Eagle 文件夹正在更新，请刷新后重试');
    }
    return folders;
  }

  async mutate({ id, patch, base, force = false, origin = null, libraryPath = null }) {
    const targetPath = libraryPath || this.library?.path || null;
    return this.enqueue(id, async () => {
      // Item writes arrive as batches of single calls (a drop, a menu on a
      // selection), so these checks share recent reads.
      await this.ensureLibraryPath(targetPath, { reuse: true });
      const current = await this.client.getItem(id);
      const conflicts = force ? [] : detectConflicts(current, base || {}, patch || {});
      if (conflicts.length) return { ok: false, conflict: true, current, conflicts };
      await this.ensureLibraryPath(targetPath, { reuse: true });
      this.markItemWrite(id);
      const updated = await this.client.updateItem(id, patch);
      await this.ensureLibraryPath(targetPath, { reuse: true });
      this.publishItemMutation(updated, { libraryPath: targetPath, origin, previous: current });
      return { ok: true, item: updated };
    });
  }

  // autoTags ('joined' | 'always') files an item the way Eagle's own
  // classify actions do: the target folders' auto tags are added with it —
  // for folders the item newly joins (menus, move dialog), or for every target
  // folder (a drag onto a folder, Eagle's classifySelected).
  async mutateSet({ id, field, add = [], remove = [], autoTags = null, origin = null, libraryPath = null }) {
    const targetPath = libraryPath || this.library?.path || null;
    return this.enqueue(id, async () => {
      await this.ensureLibraryPath(targetPath, { reuse: true });
      const { current, updated, previous } = await this.writeSetDelta({ id, field, add, remove, autoTags, targetPath });
      await this.ensureLibraryPath(targetPath, { reuse: true });
      this.publishItemMutation(updated, { libraryPath: targetPath, origin, reason: `${field}-delta`, previous: current });
      return { ok: true, item: updated, previous };
    });
  }

  // Reads the item, applies the delta (and the target folders' auto tags) and
  // writes it; the library check right before the write may share a recent read.
  async writeSetDelta({ id, field, add, remove, autoTags, targetPath }) {
    const current = await this.client.getItem(id);
    const next = applySetDelta(current[field], add, remove);
    const patch = { [field]: next };
    if (field === 'folders' && autoTags) {
      const joined = autoTags === 'always' ? add : add.filter(folderId => !(current.folders || []).includes(folderId));
      const extra = joined.flatMap(folderId => folderExtendTags(this.library?.folders, folderId));
      const tags = [...new Set([...(current.tags || []), ...extra])];
      if (tags.length !== (current.tags || []).length) patch.tags = tags;
    }
    await this.ensureLibraryPath(targetPath, { reuse: true });
    this.markItemWrite(id);
    const updated = await this.client.updateItem(id, patch);
    // What the write replaced, for the 撤销 of Eagle's notice (P3-05).
    const previous = Object.fromEntries(Object.keys(patch).map(key => [key, current[key] ?? []]));
    return { current, updated, previous };
  }

  // The same delta for a whole selection in one call (a drop, a menu, the
  // move dialog): the library is checked when the batch starts and again once
  // its writes are done, a few items are written at a time, and the windows
  // hear about the batch once. Each item reports on its own, so one failure
  // leaves the rest filed.
  async mutateSetBatch({ ids, field, add = [], remove = [], autoTags = null, origin = null, libraryPath = null, concurrency = SET_BATCH_CONCURRENCY }) {
    const targetPath = libraryPath || this.library?.path || null;
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!uniqueIds.length) return { results: [] };
    await this.ensureLibraryPath(targetPath);
    const outcomes = new Array(uniqueIds.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < uniqueIds.length) {
        const index = cursor++;
        const id = uniqueIds[index];
        try {
          outcomes[index] = { id, ok: true, ...(await this.enqueue(id, () => this.writeSetDelta({ id, field, add, remove, autoTags, targetPath }))) };
        } catch (error) {
          outcomes[index] = { id, ok: false, error: { message: error?.message || '操作失败', code: error?.code || null } };
        }
      }
    };
    const workers = Math.max(1, Math.min(Number(concurrency) || 1, SET_BATCH_MAX_CONCURRENCY, uniqueIds.length));
    await Promise.all(Array.from({ length: workers }, worker));
    const written = outcomes.filter(outcome => outcome.ok);
    if (written.length) {
      await this.ensureLibraryPath(targetPath);
      this.publishItemMutations(written.map(outcome => ({ item: outcome.updated, previous: outcome.current })),
        { libraryPath: targetPath, origin, reason: `${field}-delta` });
    }
    return {
      results: outcomes.map(outcome => outcome.ok
        ? { id: outcome.id, ok: true, item: outcome.updated, previous: outcome.previous }
        : outcome)
    };
  }

  async mutateFolder({ id, name, baseName, force = false, origin = null, libraryPath = null }) {
    const targetPath = libraryPath || this.library?.path || null;
    return this.enqueue(`folder:${id}`, async () => {
      this.beginSnapshotWrite();
      try {
        await this.ensureLibraryPath(targetPath);
        const currentFolders = await this.client.folderTree();
        await this.ensureLibraryPath(targetPath);
        const current = findFolder(currentFolders, id);
        if (!current) throw new Error('文件夹不存在或已不在当前资源库');
        if (indexedFolderPath(currentFolders, id).some(folder => folder.password)) throw new Error('文件夹已加密');
        if (!force && current.name !== baseName) {
          const library = { ...(this.library || {}), folders: currentFolders };
          this.publishLibrarySnapshot(library, { source: 'eagle' });
          return {
            ok: false,
            conflict: true,
            current,
            conflicts: [{ field: 'name', base: baseName, current: current.name, next: name }]
          };
        }
        await this.ensureLibraryPath(targetPath);
        await this.client.updateFolder(id, { name });
        return await this.commitFolderPatch({ id, patch: { name }, currentFolders, targetPath, origin });
      } finally {
        this.endSnapshotWrite();
      }
    });
  }

  // Folder colour and description (P1-12, P2-05) go through
  // /api/v2/folder/update. Its handler treats a missing iconColor as "clear"
  // and a parent that differs from the stored one as "move" (a root folder
  // sent parent:null is moved to the end of the root list), so every write
  // carries the colour to keep and, for a subfolder only, its parent.
  async updateFolderProperties({ id, patch = {}, base = {}, force = false, origin = null, libraryPath = null }) {
    const fields = Object.keys(patch || {});
    if (!fields.length || fields.some(field => !FOLDER_PROPERTY_FIELDS.has(field))) {
      throw Object.assign(new Error('不支持修改这个文件夹属性'), { code: 'INVALID_FOLDER_PATCH' });
    }
    if ('iconColor' in patch && !FOLDER_ICON_COLORS.has(patch.iconColor)) {
      throw Object.assign(new Error('Eagle 不支持这个文件夹颜色'), { code: 'INVALID_FOLDER_PATCH' });
    }
    if ('description' in patch && (typeof patch.description !== 'string' || patch.description.length > 10000)) {
      throw Object.assign(new Error('文件夹描述不能超过 10000 个字符'), { code: 'INVALID_FOLDER_PATCH' });
    }
    const targetPath = libraryPath || this.library?.path || null;
    return this.enqueue(`folder:${id}`, async () => {
      this.beginSnapshotWrite();
      try {
        await this.ensureLibraryPath(targetPath);
        const currentFolders = await this.client.folderTree();
        await this.ensureLibraryPath(targetPath);
        const location = findFolderLocation(currentFolders, id);
        if (!location) throw new Error('文件夹不存在或已不在当前资源库');
        if (indexedFolderPath(currentFolders, id).some(folder => folder.password)) throw new Error('文件夹已加密');
        const current = location.folder;
        const conflicts = fields
          .filter(field => String(current[field] ?? '') !== String(base?.[field] ?? ''))
          .map(field => ({ field, base: base?.[field] ?? '', current: current[field] ?? '', next: patch[field] }));
        if (!force && conflicts.length) {
          this.publishLibrarySnapshot({ ...(this.library || {}), folders: currentFolders }, { source: 'eagle' });
          return { ok: false, conflict: true, current, conflicts };
        }
        const iconColor = 'iconColor' in patch ? patch.iconColor : (current.iconColor || '');
        const body = {
          ...(iconColor ? { iconColor } : {}),
          ...('description' in patch ? { description: patch.description } : {}),
          ...(location.parentId ? { parent: location.parentId } : {})
        };
        await this.ensureLibraryPath(targetPath);
        await this.client.updateFolderProperties(id, body);
        const overlay = { ...patch, iconColor: iconColor || undefined };
        return await this.commitFolderPatch({ id, patch: overlay, currentFolders, targetPath, origin });
      } finally {
        this.endSnapshotWrite();
      }
    });
  }

  // After a folder write: read the tree back and publish it with the
  // confirmed patch overlaid, unless the library or a newer snapshot moved on.
  async commitFolderPatch({ id, patch, currentFolders, targetPath, origin }) {
    const readGeneration = this.connectionGeneration;
    const readCommitRevision = this.snapshotCommitRevision;
    const [library, folders] = await Promise.all([
      this.client.libraryInfo(),
      this.folderTreeWithContinuity(currentFolders)
    ]);
    if (readGeneration !== this.connectionGeneration) {
      const latest = await this.connectionPromise;
      if (targetPath && path.resolve(latest.library.path) !== path.resolve(targetPath)) {
        const error = new Error('文件夹修改后 Eagle 已切换资源库，请回到原库核对结果');
        error.code = 'LIBRARY_CHANGED';
        throw error;
      }
      // A concurrent connect already published a newer same-library
      // snapshot; retain it instead of replacing it with this late read.
      return { ok: true, folder: findFolder(latest.library.folders, id) };
    }
    if (targetPath && path.resolve(library.path) !== path.resolve(targetPath)) {
      library.folders = folders;
      this.publishLibrarySnapshot(library, { origin });
      const error = new Error('文件夹修改后 Eagle 已切换资源库，请回到原库核对结果');
      error.code = 'LIBRARY_CHANGED';
      throw error;
    }
    if (readCommitRevision !== this.snapshotCommitRevision) {
      if (targetPath && (!this.library?.path || path.resolve(this.library.path) !== path.resolve(targetPath))) {
        const error = new Error('文件夹修改后 Eagle 已切换资源库，请回到原库核对结果');
        error.code = 'LIBRARY_CHANGED';
        throw error;
      }
      // A different folder's mutation has committed a newer snapshot.
      // Merge only this confirmed patch, never its stale sibling values.
      const latest = { ...this.library, folders: overlayFolder(this.library.folders, id, patch) };
      this.publishLibrarySnapshot(latest, { origin });
      this.emit('query-invalidated', { reason: 'folder-update', id });
      return { ok: true, folder: findFolder(latest.folders, id) };
    }
    const completeIds = folderIds(currentFolders);
    const foldersAreComplete = [...completeIds].every(pid => findFolder(folders, pid));
    const baseFolders = foldersAreComplete && findFolder(folders, id) ? folders : currentFolders;
    const publishedFolders = overlayFolder(baseFolders, id, patch);
    library.folders = publishedFolders;
    this.publishLibrarySnapshot(library, { origin });
    const updated = findFolder(publishedFolders, id);
    this.emit('query-invalidated', { reason: 'folder-update', id });
    return { ok: true, folder: updated };
  }

  // One folder, as moveFolders; the answer keeps the single-folder shape.
  async moveFolder({ id, parentId, baseParentId, anchorId = null, position = null, targetSiblingIds = null, baseSiblingIds = null, origin = null, libraryPath }) {
    if (typeof id !== 'string' || !id.trim()) {
      throw Object.assign(new Error('文件夹移动需要完整的资源库、来源和目标，请重新打开移动操作'), { code: 'INVALID_FOLDER_MOVE' });
    }
    const result = await this.moveFolders({ ids: [id], baseParentIds: [baseParentId], parentId, anchorId, position,
      targetSiblingIds, baseSiblingIds, origin, libraryPath });
    if (result.conflict) {
      const { current, conflicts } = result;
      return { ok: false, conflict: true, ...(current ? { current, conflicts } : {}) };
    }
    return { ok: true, ...(result.noop ? { noop: true } : {}), folder: result.folders[0], parentId };
  }

  // Several folders to one parent in one write batch, as Eagle's
  // moveFoldersToFolder (appended in the order given, the sidebar's) or, with
  // an anchor, moveFoldersAsSibling (placed together before or after it).
  // One tree read checks every source, one read-back confirms them all, and
  // the windows get one snapshot and one invalidation.
  async moveFolders({ ids, baseParentIds, parentId, anchorId = null, position = null, targetSiblingIds = null, baseSiblingIds = null, origin = null, libraryPath }) {
    const validId = value => typeof value === 'string' && value.trim().length > 0;
    if (!Array.isArray(ids) || !ids.length || !ids.every(validId) || new Set(ids).size !== ids.length
      || !Array.isArray(baseParentIds) || baseParentIds.length !== ids.length
      || !baseParentIds.every(value => value === null || validId(value))
      || !validId(libraryPath) || !(parentId === null || validId(parentId))) {
      throw Object.assign(new Error('文件夹移动需要完整的资源库、来源和目标，请重新打开移动操作'), { code: 'INVALID_FOLDER_MOVE' });
    }
    const placing = anchorId !== null;
    if (placing && (!validId(anchorId) || ids.includes(anchorId) || !['before', 'after'].includes(position)
      || !Array.isArray(targetSiblingIds) || !targetSiblingIds.every(validId)
      || (baseSiblingIds !== null && (!Array.isArray(baseSiblingIds) || !baseSiblingIds.every(validId)))
      || new Set(targetSiblingIds).size !== targetSiblingIds.length)) {
      throw Object.assign(new Error('插入位置无效，请重新拖动'), { code: 'INVALID_FOLDER_MOVE' });
    }
    return this.enqueue('folder-tree:move', async () => {
      this.beginSnapshotWrite();
      let writeAttempted = false;
      try {
        // A reconnect or another metadata write may finish during a tree
        // request. Re-read instead of merging stale topology like a rename.
        // Before writing, the tree read is checked against the library path
        // (a read within the trust window vouches for it, as for batch item
        // writes); the read-back reads the library info itself, so the
        // published snapshot carries Eagle's own modification time.
        const readSnapshot = async ({ afterWrite = false } = {}) => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const generation = this.connectionGeneration;
            const revision = this.snapshotCommitRevision;
            const [library, folders] = await Promise.all([
              afterWrite ? this.readLibraryInfo() : this.ensureLibraryPath(libraryPath, { reuse: true }).then(() => null),
              this.client.folderTree()
            ]);
            if (library && (!library.path || path.resolve(library.path) !== path.resolve(libraryPath))) {
              throw Object.assign(new Error('Eagle 已切换资源库，请回到原库核对移动结果'), { code: 'LIBRARY_CHANGED' });
            }
            if (generation === this.connectionGeneration && revision === this.snapshotCommitRevision) {
              return { ...(library || this.library || {}), folders };
            }
          }
          throw Object.assign(new Error('文件夹正在其他窗口更新，请刷新后重新操作'), { code: 'FOLDER_MOVE_SNAPSHOT_CHANGED' });
        };
        const before = (await readSnapshot()).folders;
        const locations = ids.map(id => findFolderLocation(before, id));
        if (locations.some(location => !location) || (parentId !== null && !findFolder(before, parentId))) {
          throw Object.assign(new Error('来源或目标文件夹已不存在，请刷新后重新操作'), { code: 'FOLDER_NOT_FOUND' });
        }
        if ([...ids, parentId].some(id => id && indexedFolderPath(before, id).some(folder => folder.password))) {
          throw Object.assign(new Error('来源或目标文件夹已加密'), { code: 'FOLDER_LOCKED' });
        }
        const sources = locations.map(location => location.folder);
        if (sources.some(folder => parentId === folder.id || findFolder(folder.children, parentId))) {
          throw Object.assign(new Error('请选择当前文件夹及其子文件夹之外的目标'), { code: 'FOLDER_MOVE_CYCLE' });
        }
        const conflicted = locations.findIndex((location, index) => location.parentId !== baseParentIds[index]);
        if (conflicted >= 0) {
          return { ok: false, conflict: true, id: ids[conflicted], current: sources[conflicted],
            conflicts: [{ field: 'parent', base: baseParentIds[conflicted], current: locations[conflicted].parentId, next: parentId }] };
        }
        // A folder inside another one moved here travels with it (Eagle).
        if (sources.some((folder, index) => sources.some((other, otherIndex) => otherIndex !== index && findFolder(other.children, folder.id)))) {
          throw Object.assign(new Error('文件夹移动需要完整的资源库、来源和目标，请重新打开移动操作'), { code: 'INVALID_FOLDER_MOVE' });
        }
        const siblings = parentId === null ? before : findFolder(before, parentId).children || [];
        let expectedOrder = null;
        if (placing) {
          const rawSiblingIds = siblings.map(folder => folder.id);
          if ((baseSiblingIds ? JSON.stringify(rawSiblingIds) !== JSON.stringify(baseSiblingIds)
            : JSON.stringify(rawSiblingIds) !== JSON.stringify(targetSiblingIds))
            || targetSiblingIds.length !== rawSiblingIds.length
            || targetSiblingIds.some(folderId => !rawSiblingIds.includes(folderId))
            || !siblings.some(folder => folder.id === anchorId)) return { ok: false, conflict: true };
          expectedOrder = targetSiblingIds.filter(folderId => !ids.includes(folderId));
          expectedOrder.splice(expectedOrder.indexOf(anchorId) + (position === 'after' ? 1 : 0), 0, ...ids);
        }
        const staying = locations.every(location => location.parentId === parentId);
        if (staying && (!placing || JSON.stringify(expectedOrder) === JSON.stringify(targetSiblingIds))) {
          return { ok: true, noop: true, folders: sources, parentId };
        }
        // Moving onto its own parent leaves a folder where it is, as the API does.
        const writes = locations.map((location, index) => ({ id: ids[index], folder: sources[index], stays: location.parentId === parentId }));
        await this.ensureLibraryPath(libraryPath, { reuse: true });
        writeAttempted = true;
        if (placing) {
          await this.client.request('/api/script/inject', { method: 'POST', body: {
            script: folderPlacementScript({ ids, baseParentIds, parentId, anchorId, position, targetSiblingIds,
              baseSiblingIds: baseSiblingIds || targetSiblingIds, libraryPath })
          } });
        } else {
          for (const write of writes) if (!write.stays) await this.client.moveFolder(write.id, { parent: parentId, iconColor: write.folder.iconColor });
        }
        let library = await readSnapshot({ afterWrite: true });
        const childIds = snapshot => (parentId === null ? snapshot.folders : findFolder(snapshot.folders, parentId)?.children || []).map(folder => folder.id);
        if (placing) {
          // The script runs in Eagle's memory before it answers; a read that
          // still shows the old order is retried briefly.
          const matches = snapshot => JSON.stringify(childIds(snapshot)) === JSON.stringify(expectedOrder);
          for (let attempt = 0; attempt < 40 && !matches(library); attempt++) {
            await new Promise(resolve => setTimeout(resolve, 25));
            library = await readSnapshot({ afterWrite: true });
          }
          if (!matches(library)) throw Object.assign(new Error('Eagle 未确认插入位置'), { code: 'FOLDER_MOVE_UNCONFIRMED' });
        }
        const folders = library.folders;
        const beforeIds = folderIds(before);
        const confirmed = ids.map(id => findFolderLocation(folders, id));
        if (confirmed.some((location, index) => !location || location.parentId !== parentId
            || JSON.stringify(folderStructure(sources[index])) !== JSON.stringify(folderStructure(location.folder)))
            || ![...beforeIds].every(folderId => findFolder(folders, folderId))) {
          throw Object.assign(new Error('Eagle 已接收移动，但回读结果尚未确认；请刷新核对，不要重复提交'), { code: 'FOLDER_MOVE_UNCONFIRMED' });
        }
        this.publishLibrarySnapshot(library, { origin, reason: 'folder-move' });
        this.emit('query-invalidated', ids.length === 1
          ? { reason: 'folder-move', id: ids[0], libraryPath }
          : { reason: 'folder-move', ids: [...ids], libraryPath });
        return { ok: true, folders: confirmed.map(location => location.folder), parentId };
      } catch (error) {
        if (writeAttempted) {
          error.uncertain = true;
          // Electron may preserve only the message across invoke; keep the
          // no-replay guidance visible even when custom error fields are lost.
          error.message = `移动请求已发送，结果尚未确认；请刷新核对，不要重复提交。${error.message || ''}`;
          this.folderTreeDirty = true;
          this.emit('query-invalidated', { reason: 'folder-move-unconfirmed', ...(ids.length === 1 ? { id: ids[0] } : { ids: [...ids] }), libraryPath });
        }
        throw error;
      } finally {
        this.endSnapshotWrite();
      }
    });
  }

  // Delete a folder through Eagle's own removeFolder (the API has no
  // endpoint). baseName is the name the user confirmed, for the
  // cross-window check; isDeleteImages is Eagle's "把文件夹内项目丢到回收站".
  async removeFolder({ id, baseName = null, isDeleteImages = true, origin = null, libraryPath }) {
    const validId = value => typeof value === 'string' && value.trim().length > 0;
    if (!validId(id) || !validId(libraryPath)) {
      throw Object.assign(new Error('删除文件夹需要完整的资源库和文件夹，请重新操作'), { code: 'INVALID_FOLDER_REMOVE' });
    }
    return this.enqueue('folder-tree:move', async () => {
      this.beginSnapshotWrite();
      let writeAttempted = false;
      try {
        const readSnapshot = async () => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const generation = this.connectionGeneration;
            const revision = this.snapshotCommitRevision;
            const library = await this.client.libraryInfo();
            if (!library.path || path.resolve(library.path) !== path.resolve(libraryPath)) {
              throw Object.assign(new Error('Eagle 已切换资源库，请回到原库核对删除结果'), { code: 'LIBRARY_CHANGED' });
            }
            const folders = await this.client.folderTree();
            await this.ensureLibraryPath(libraryPath);
            if (generation === this.connectionGeneration && revision === this.snapshotCommitRevision) return { ...library, folders };
          }
          throw Object.assign(new Error('文件夹正在其他窗口更新，请刷新后重新操作'), { code: 'FOLDER_REMOVE_SNAPSHOT_CHANGED' });
        };
        const before = (await readSnapshot()).folders;
        const location = findFolderLocation(before, id);
        if (!location) return { ok: false, missing: true };
        if (baseName !== null && location.folder.name !== baseName) {
          return { ok: false, conflict: true, current: location.folder };
        }
        const removedIds = folderIds([location.folder]);
        const keptIds = [...folderIds(before)].filter(folderId => !removedIds.has(folderId));
        await this.ensureLibraryPath(libraryPath);
        writeAttempted = true;
        const undoToken = `folder-undo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        await this.client.request('/api/script/inject', { method: 'POST', body: {
          script: folderRemovalScript({ id, libraryPath, isDeleteImages, token: undoToken })
        } });
        // Eagle opens its prompt after 100 ms; answered at once, the folder
        // leaves its tree within a few hundred. Eagle refuses silently (a
        // locked folder, another Eagle version), so a folder still there
        // after the wait was not deleted.
        let library = await readSnapshot();
        const gone = snapshot => [...removedIds].every(folderId => !findFolder(snapshot.folders, folderId));
        for (let attempt = 0; attempt < 30 && !gone(library); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100));
          library = await readSnapshot();
        }
        if (!gone(library)) {
          if (findFolder(library.folders, id)) {
            writeAttempted = false;
            throw Object.assign(new Error('Eagle 没有执行删除，文件夹未改动。加密文件夹需先在 Eagle 中解锁；也可能是当前 Eagle 版本不支持'), { code: 'FOLDER_REMOVE_REFUSED' });
          }
          throw Object.assign(new Error('Eagle 只删除了部分子文件夹'), { code: 'FOLDER_REMOVE_UNCONFIRMED' });
        }
        if (!keptIds.every(folderId => findFolder(library.folders, folderId))) {
          throw Object.assign(new Error('Eagle 删除后其他文件夹回读不完整'), { code: 'FOLDER_REMOVE_UNCONFIRMED' });
        }
        // Items of the subtree changed folders (and maybe went to the
        // trash); Eagle saves them itself, so drop what this hub cached.
        for (const [itemId, item] of this.itemCache) {
          if ((item?.folders || []).some(folderId => removedIds.has(folderId))) this.itemCache.delete(itemId);
        }
        this.itemWriteRevision += 1;
        this.publishLibrarySnapshot(library, { origin });
        this.metadataSearchIndex?.scheduleRefresh?.(libraryPath);
        this.emit('query-invalidated', { reason: 'folder-remove', id, libraryPath });
        return { ok: true, removedIds: [...removedIds], parentId: location.parentId, undoToken };
      } catch (error) {
        if (writeAttempted) {
          error.uncertain = true;
          error.message = `删除请求已发送，结果尚未确认；请刷新核对，不要重复删除。${error.message || ''}`;
          this.folderTreeDirty = true;
          this.emit('query-invalidated', { reason: 'folder-remove-unconfirmed', id, libraryPath });
        }
        throw error;
      } finally {
        this.endSnapshotWrite();
      }
    });
  }

  // 撤销 of a folder deletion (P3-05) runs Eagle's own restore: the tree,
  // and every item's folders and trash state, as they were. Eagle drops the
  // restore after 12 s or when another notice replaces it; then nothing
  // changes and the folder stays deleted.
  async restoreRemovedFolder({ id, undoToken, origin = null, libraryPath }) {
    if (typeof id !== 'string' || typeof undoToken !== 'string' || typeof libraryPath !== 'string') {
      throw Object.assign(new Error('撤销需要完整的资源库和文件夹'), { code: 'INVALID_FOLDER_RESTORE' });
    }
    return this.enqueue('folder-tree:move', async () => {
      this.beginSnapshotWrite();
      try {
        await this.ensureLibraryPath(libraryPath);
        await this.client.request('/api/script/inject', { method: 'POST', body: {
          script: folderRemovalUndoScript({ token: undoToken, libraryPath })
        } });
        let folders = null;
        for (let attempt = 0; attempt < 20; attempt++) {
          await this.ensureLibraryPath(libraryPath);
          folders = await this.client.folderTree();
          if (findFolder(folders, id)) break;
          folders = null;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!folders) throw Object.assign(new Error('Eagle 的撤销已失效（超时，或 Eagle 里又有了新的操作），文件夹仍是删除状态'), { code: 'FOLDER_RESTORE_EXPIRED' });
        const library = await this.client.libraryInfo();
        this.itemCache.clear();
        this.itemWriteRevision += 1;
        this.publishLibrarySnapshot({ ...library, folders }, { origin });
        this.metadataSearchIndex?.scheduleRefresh?.(libraryPath);
        this.emit('query-invalidated', { reason: 'folder-restore', id, libraryPath });
        return { ok: true };
      } finally {
        this.endSnapshotWrite();
      }
    });
  }
}

module.exports = { DataHub, folderExtendTags };
