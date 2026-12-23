'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Menu, clipboard, nativeImage, ShareMenu, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { EagleClient } = require('./lib/eagle-client');
const querySpec = require('./src/query-spec');
const paneState = require('./src/pane-state');
const eagleOrder = require('./src/eagle-order');
const { indexedFolder, indexedFolderPath } = require('./src/folder-index');
const { uniqueWindowTitles } = require('./src/window-title');
const { buildIdentity } = require('./lib/app-identity');
const { ThumbnailOperations } = require('./lib/thumbnail-operations');
const { ThumbnailPaths, fileExists } = require('./lib/thumbnail-path');
const { fileInDirectory } = require('./lib/item-paths');
const { createSiteImportService } = require('./lib/site-import');
const { SiteImportSessions } = require('./lib/site-import-session');
const { DataHub, folderExtendTags } = require('./lib/data-hub');
const { PinStore } = require('./lib/pin-store');
const { FolderCoverStore } = require('./lib/folder-cover-store');
const { FolderShortcutStore } = require('./lib/folder-shortcut-store');
const { createFolderShortcutRPC } = require('./lib/folder-shortcut-rpc');
const { clipboardMarkerPrefix, isClipboardMarker } = require('./src/folder-shortcuts');
const { ManualOrderStore, orderKey } = require('./lib/manual-order-store');
const { SupplementalItemStore } = require('./lib/supplemental-item-store');
const { readText, saveText } = require('./lib/text-file-service');
const { createTextPluginBridge } = require('./lib/text-plugin-bridge');
const { TextDraftStore } = require('./lib/text-draft-store');
const { createImportService, prepareImportPaths, waitForImportedItems } = require('./lib/import-service');
const { importFolderTrees, scanFolderTree } = require('./lib/folder-import');
const { commentRestoreScript, locateSmartFolder, smartFolderRestoreScript } = require('./lib/eagle-restore');
const { moveCreatedFolderToFront, setFolderSiblingOrder } = require('./lib/eagle-folder-order');
const {
  keepImportedCopiesScript,
  startKeepingCopiesScript,
  stopKeepingCopiesScript,
  startCopyImportModeScript,
  stopCopyImportModeScript,
  restoreImportedCopiesScript
} = require('./lib/eagle-duplicate-choice');
const { executeNativeSync, cloneNativeStateScript, refreshFolderCoversScript, folderCoverItemId, itemNativeStateMatches, folderNativeStateMatches, moveRelative } = require('./lib/eagle-native-sync');
const { clipboardFilePaths, finalizeMacImageClipboard, writeClipboardFilePaths } = require('./lib/clipboard-files');
const { normalizeClipboardURL, clipboardURLKind } = require('./lib/clipboard-url');
const { createMetadataWorkerReader } = require('./lib/metadata-worker');
const { readStealthMetadata } = require('./lib/stealth-metadata-reader');
const { MetadataSearchIndex } = require('./lib/metadata-search-index');
const { mimeForPath } = require('./lib/media-mime');
const { clientLibrary, clientFolder } = require('./lib/client-library');
const { findPreviewImagePath } = require('./lib/preview-image');
const { isHeicPath, createHeicPreviewCache } = require('./lib/heic-preview');
const { DuplicateIndex, findDuplicateImports, mapWithConcurrency, pairImportedIdsWithFolders } = require('./lib/duplicate-service');
const { createErrorLog } = require('./lib/error-log');
const { createWebServer, generateAccessKey } = require('./lib/web-server');
const { listHostWebAddresses } = require('./lib/web-addresses');
const { createTrashScanService } = require('./lib/trash-scan-service');
const { exportFiles } = require('./lib/export-service');
const { resolveEagleWindowState } = require('./lib/window-location');
const { createWindowRouter } = require('./lib/window-router');
const { UpdateController, appBundlePath } = require('./lib/update-service');
const { installPermissionPolicy } = require('./lib/permission-policy');
const { TagTally } = require('./lib/tag-tally');
const {
  normalizeNewFileType,
  normalizeEagleFolderName,
  validateNewItemName,
  nextAvailableName,
  createTemporaryNewFile
} = require('./lib/new-file-service');

// Review is a genuinely separate app/profile, not just a renamed .app folder.
const identity = buildIdentity(app.getVersion?.());
if (identity.profile) {
  app.setName(identity.name);
  app.setPath('userData', path.join(app.getPath('appData'), identity.profile));
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'eaglemv', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
]);

const client = new EagleClient();
const folderShortcutStore = new FolderShortcutStore(path.join(app.getPath('userData'), 'state', 'folder-shortcuts.json'));
// Parsing runs in worker threads, off the main process (E-02).
const readMetadata = createMetadataWorkerReader({
  onUnavailable: error => logFault('metadata', '无法启动元数据读取线程，改在主进程读取', error)
});
const metadataSearchIndex = new MetadataSearchIndex({
  directory: path.join(app.getPath('userData'), 'state', 'metadata-search'),
  readMetadata,
  readStealthMetadata,
  client,
  concurrency: 4
});
// Eagle runs on this machine (the client always talks to 127.0.0.1), so the
// hub may stat its library and Settings files instead of rereading library
// info on every poll. Eagle keeps Settings in its own userData folder.
const hub = new DataHub(client, {
  metadataSearchIndex,
  folderShortcutStore,
  libraryProbe: { settingsPath: path.join(app.getPath('appData'), 'Eagle', 'Settings') }
});
const tagTally = new TagTally(client);
let tagTallyTimer = null;
const windowRouter = createWindowRouter({
  createWindow,
  resolveEagleWindowState: () => resolveEagleWindowState(client)
});
const windows = new Set();
const thumbnailCache = new ThumbnailPaths({
  limit: 20000,
  libraryPath: () => hub.library?.path || null,
  getItem: id => hub.itemCache.get(id),
  apiPath: id => client.thumbnailPath(id)
});
const convertedDragIconCache = new Map();
const metadataCache = new Map();
const duplicateIndex = new DuplicateIndex();
let duplicateIndexWarmTimer = null;
function scheduleDuplicateIndexWarm(libraryPath, delayMs = 1200) {
  if (!libraryPath) return;
  if (duplicateIndexWarmTimer) clearTimeout(duplicateIndexWarmTimer);
  duplicateIndexWarmTimer = setTimeout(() => {
    duplicateIndexWarmTimer = null;
    duplicateIndex.refresh(libraryPath).catch(() => {});
  }, delayMs);
  duplicateIndexWarmTimer.unref?.();
}
let dragSequence = 0;
const dragCleanupTimers = new Map();
const trashScans = createTrashScanService({ fs: fsp });
let quitting = false;
let pinStore;
let folderCoverStore;
function getFolderCoverStore() {
  return folderCoverStore ||= new FolderCoverStore(path.join(app.getPath('userData'), 'state', 'folder-covers.json'));
}
let manualOrderStore;
let supplementalItemStore;
let tagColorState;
let tagColorLoading = null;
let tagColorQueue = Promise.resolve();
let supplementalHydrationRetry = null;
let errorLog;
let textPluginBridge;
let textDraftStore;

function getTextPluginBridge() {
  textPluginBridge ||= createTextPluginBridge({
    directory: path.join(app.getPath('userData'), 'TXT Bridge'),
    stagingRoot: path.join(app.getPath('userData'), 'Text Backups', 'staging'),
    openCurrentView: async () => {
      const front = await foregroundMultiViewView();
      front.window.show(); front.window.focus();
      front.window.webContents.send('command:open-view', front.view);
      return { ok: true };
    },
    currentView: async () => {
      const front = await foregroundMultiViewView();
      return { ok: true, libraryPath: front.libraryPath, view: front.view };
    }
  });
  return textPluginBridge;
}

// The Eagle plugin window can ask either direction: bring MultiView's own view
// to the front, or read it so Eagle can follow the same folder. Both need the
// same answer to "which MultiView window is the user actually looking at".
async function foregroundMultiViewView() {
  const recent = windowRouter.lastLive();
  const candidates = [...windows].filter(window => window && !window.isDestroyed())
    .sort((a, b) => (Number(b.isFocused?.()) - Number(a.isFocused?.()))
      || (Number(b === recent) - Number(a === recent)));
  for (const window of candidates) {
    try {
      // A hung window must not hold the plugin's request open (B4-08).
      const current = await Promise.race([
        window.webContents.executeJavaScript('window.__eagleMVCurrentView || null', true),
        new Promise(resolve => setTimeout(() => resolve(null), 1000).unref?.())
      ]);
      if (!current?.view) continue;
      return { window, libraryPath: current.libraryPath || null, view: current.view };
    } catch {}
  }
  throw new Error('没有可用的 MultiView 窗口');
}

function getTextDraftStore() {
  textDraftStore ||= new TextDraftStore(path.join(app.getPath('userData'), 'Text Drafts'));
  return textDraftStore;
}

function errorLogDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function getErrorLog() {
  errorLog ||= createErrorLog({ file: path.join(errorLogDir(), 'error.log') });
  return errorLog;
}

function logFault(source, message, detail) {
  console.error(`[${source}] ${message}`, detail ?? '');
  getErrorLog().write({ level: 'error', source, message, detail });
}

// Field-support mode: the user reports issues after the fact, so uncaught
// main-process failures must survive in userData/logs instead of a dialog
// nobody screenshots. Handlers log and keep the app alive.
process.on('uncaughtException', error => {
  logFault('main', `uncaughtException: ${error?.message || error}`, error);
});
process.on('unhandledRejection', reason => {
  logFault('main', `unhandledRejection: ${reason?.message || reason}`, reason);
});
app.on('render-process-gone', (_event, contents, details) => {
  logFault('main', `渲染进程异常退出（${details.reason}，exitCode ${details.exitCode}）：${contents.getURL()}`);
});
app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  logFault('main', `子进程异常退出（${details.type}/${details.reason}，exitCode ${details.exitCode ?? '未知'}）`);
});

async function loadTagColors() {
  if (tagColorState) return tagColorState;
  if (!tagColorLoading) tagColorLoading = (async () => {
    let state = { version: 1, libraries: {} };
    const file = path.join(app.getPath('userData'), 'state', 'tag-colors.json');
    try {
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (parsed?.version === 1 && parsed.libraries && typeof parsed.libraries === 'object') state = parsed;
    } catch (error) {
      if (error.code === 'ENOENT') {
        // First run: no colours yet.
      } else if (error instanceof SyntaxError) {
        // A damaged file must not disable tag colours for good; keep it aside
        // for inspection and start over.
        logFault('main', '标签颜色文件已损坏，已另存并重新开始', error);
        await fsp.rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {});
      } else throw error;
    }
    tagColorState = state;
    return state;
  })().finally(() => { tagColorLoading = null; });
  return tagColorLoading;
}

async function getTagColors(libraryPath) {
  await loadTagColors();
  await tagColorQueue;
  const state = tagColorState;
  return structuredClone(state.libraries[path.resolve(libraryPath)] || {});
}

const TAG_COLOR_LIMIT = 5000;

async function setTagColor(libraryPath, tag, color) {
  tag = typeof tag === 'string' ? tag.trim() : '';
  if (!tag || tag.length > 255 || ['__proto__', 'constructor', 'prototype'].includes(tag)) throw new Error('标签名称无效');
  if (color && !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('颜色需为六位十六进制，例如 #0072ef');
  const operation = tagColorQueue.then(async () => {
    const state = structuredClone(await loadTagColors());
    const key = path.resolve(libraryPath);
    state.libraries[key] ||= {};
    const colors = state.libraries[key];
    if (color && !Object.prototype.hasOwnProperty.call(colors, tag) && Object.keys(colors).length >= TAG_COLOR_LIMIT) {
      throw new Error(`每个资源库最多保存 ${TAG_COLOR_LIMIT} 个标签颜色`);
    }
    if (color) colors[tag] = color;
    else delete colors[tag];
    const file = path.join(app.getPath('userData'), 'state', 'tag-colors.json');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await fsp.rename(temporary, file);
    } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); }
    tagColorState = state;
    return structuredClone(state.libraries[key]);
  });
  tagColorQueue = operation.catch(() => {});
  return operation;
}

const importPaths = createImportService({
  client,
  ensureLibraryPath: (libraryPath, options) => hub.ensureLibraryPath(libraryPath, options),
  onInvalidate: reason => broadcast('hub:query-invalidated', { reason }),
  itemCache: hub.itemCache
});
const creationQueues = new Map();
let copyRunSequence = 0;

// Eagle answers duplicates only after the whole upload queue drains, so a
// per-batch polling window misses late dialogs in a large copy. The keeper
// stays resident for the entire run and answers every duplicate that targets a
// folder this run created.
async function startDuplicateKeeper({ libraryPath, runId, folderIds = [], ids = [], ttlMs = 900000 }) {
  await hub.ensureLibraryPath(libraryPath);
  await client.request('/api/script/inject', { method: 'POST', body: {
    script: startKeepingCopiesScript({ libraryPath, runId, folderIds, ids, ttlMs })
  } });
}

async function stopDuplicateKeeper(libraryPath, runId) {
  if (!libraryPath) return;
  try {
    await client.request('/api/script/inject', { method: 'POST', body: {
      script: stopKeepingCopiesScript({ libraryPath, runId })
    } });
  } catch {}
}

// A folder copy must not depend on when Eagle decides its duplicates: files
// aimed at the folders this copy just created are added directly, and anything
// Eagle still holds back is restored into its visible list before we verify.
// Each copy passes its own runId so concurrent copies never clear each other.
async function startCopyImportHandling({ libraryPath, runId, folderIds = [] }) {
  await hub.ensureLibraryPath(libraryPath);
  await client.request('/api/script/inject', { method: 'POST', body: {
    script: startCopyImportModeScript({ libraryPath, runId, folderIds })
  } });
  await startDuplicateKeeper({ libraryPath, runId, folderIds });
}

async function stopCopyImportHandling(libraryPath, runId) {
  if (!libraryPath) return;
  try {
    await client.request('/api/script/inject', { method: 'POST', body: {
      script: stopCopyImportModeScript({ libraryPath, runId })
    } });
  } catch {}
  await stopDuplicateKeeper(libraryPath, runId);
}

function enqueueCreation(key, operation) {
  const previous = creationQueues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  creationQueues.set(key, current);
  return current.finally(() => {
    if (creationQueues.get(key) === current) creationQueues.delete(key);
  });
}

async function listDestinationItems(folderId) {
  const items = [];
  let offset = 0;
  while (true) {
    const page = await hub.query({
      ...(folderId ? { folderId } : { unfiled: true }),
      offset,
      limit: 500
    });
    const batch = Array.isArray(page?.data) ? page.data : [];
    items.push(...batch);
    const nextOffset = Number(page?.nextOffset ?? offset + batch.length);
    if (!page?.hasMore || nextOffset <= offset || !batch.length) break;
    offset = nextOffset;
  }
  return items;
}

async function waitForImportedFile(id, libraryPath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let item = null;
  while (Date.now() < deadline) {
    await hub.ensureLibraryPath(libraryPath);
    try {
      item = await client.getItem(id);
      const fileURL = await client.fileURLForItem(item, libraryPath);
      await hub.ensureLibraryPath(libraryPath);
      if (fileURL) return { item, fileURL };
    } catch (error) { if (error.code === 'LIBRARY_CHANGED') throw error; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return { item, fileURL: null };
}

function siblingFolders(folders, parentId) {
  if (!parentId) return folders || [];
  return findFolder(folders, parentId)?.children || [];
}

// Reads what a folder copy would take: the subtree and every item filed in
// it, in each folder's Eagle order. Shared by the copy and its confirmation.
async function collectFolderCopySource({ sourceId, parentId = null, libraryPath }) {
  await hub.ensureLibraryPath(libraryPath);
  const folders = await client.folderTree();
  const source = findFolder(folders, sourceId);
  if (!source) throw new Error('来源文件夹已不存在，请刷新后重新选择');
  if (parentId && !findFolder(folders, parentId)) throw new Error('目标文件夹已不存在，请刷新后重新选择');
  const sourceIds = new Set();
  const walk = (folder, parent) => {
    sourceIds.add(folder.id);
    return { folder, parent, children: (folder.children || []).map(child => walk(child, folder.id)) };
  };
  const tree = walk(source, null);
  if (sourceIds.has(parentId)) throw new Error('不能复制到自身或其子文件夹');
  const memberships = new Map();
  const folderItemOrder = new Map();
  for (const folderId of sourceIds) {
    let offset = 0;
    const orderedIds = [];
    while (true) {
      await hub.ensureLibraryPath(libraryPath);
      const page = await client.queryItems({ folderId, offset, limit: 500 });
      const items = Array.isArray(page?.data) ? page.data : [];
      for (const item of items) if (item?.id) {
        orderedIds.push(item.id);
        if (!memberships.has(item.id)) memberships.set(item.id, []);
        memberships.get(item.id).push(folderId);
      }
      offset += items.length;
      if (!items.length || offset >= Number(page?.total || offset)) break;
    }
    folderItemOrder.set(folderId, orderedIds);
  }
  return { tree, sourceIds, memberships, folderItemOrder };
}

// Read-only numbers for the copy confirmation (F-03): nothing is written.
async function planFolderCopy({ sourceId, parentId = null, libraryPath }) {
  const { sourceIds, memberships } = await collectFolderCopySource({ sourceId, parentId, libraryPath });
  return { ok: true, folderCount: sourceIds.size, itemCount: memberships.size };
}

async function copyFolderTree({ sourceId, parentId = null, libraryPath, origin = null, decisionTimeoutMs = 12000, itemWaitMs = null, anchorId = null, position = null }) {
  const { tree, sourceIds, memberships, folderItemOrder } = await collectFolderCopySource({ sourceId, parentId, libraryPath });
  const sourceFolders = new Map();
  (function collect(node) { sourceFolders.set(node.folder.id, node.folder); node.children.forEach(collect); })(tree);
  const originals = await resolveItemFiles([...memberships.keys()]);
  const missing = originals.filter(entry => !entry.filePath);
  if (missing.length) throw new Error(`${missing.length} 个素材原文件无法读取，未开始复制文件夹`);
  const created = new Map();
  const createdParents = new Map();
  const copiedItemsBySourceId = new Map();
  const copiedItemPatches = [];
  let copiedItems = 0;
  let copyStarted = false;
  try {
  const create = async node => {
    const targetParent = node.parent === null ? parentId : created.get(node.parent);
    // Eagle allows same-named siblings (its own UI only sanitises characters),
    // and a copy is meant to be indistinguishable from its source, so the name
    // is carried over verbatim instead of being de-duplicated.
    const name = String(node.folder.name || '未命名文件夹');
    await hub.ensureLibraryPath(libraryPath);
    copyStarted = true;
    const result = await client.createFolder(name, targetParent, {
      description: Object.hasOwn(node.folder, 'description') ? String(node.folder.description || '') : undefined
    });
    const id = result?.id || result?.folder?.id;
    if (!id) throw new Error(`复制文件夹“${name}”后未获得新文件夹 ID`);
    created.set(node.folder.id, id);
    createdParents.set(id, targetParent);
    if (node.folder.iconColor) await client.moveFolder(id, { parent: targetParent, iconColor: node.folder.iconColor });
    for (const child of node.children) await create(child);
  };
  await create(tree);
  const orderChildren = async node => {
    const childIds = node.children.map(child => created.get(child.folder.id));
    if (childIds.length > 1) {
      const ordered = await setFolderSiblingOrder({
        client,
        ensureLibraryPath: value => hub.ensureLibraryPath(value),
        libraryPath,
        parent: created.get(node.folder.id),
        ids: childIds
      });
      if (!ordered) throw new Error(`文件夹“${node.folder.name}”的子文件夹排序未确认`);
    }
    for (const child of node.children) await orderChildren(child);
  };
  await orderChildren(tree);
  // A drop on a sibling's insertion line asks for the copy next to it.
  let placed = null;
  if (anchorId && ['before', 'after'].includes(position)) {
    placed = false;
    await hub.ensureLibraryPath(libraryPath);
    const siblingIds = siblingFolders(await client.folderTree(), parentId).map(folder => folder.id);
    const copyId = created.get(sourceId);
    if (siblingIds.includes(anchorId) && siblingIds.includes(copyId)) {
      const ids = siblingIds.filter(id => id !== copyId);
      ids.splice(ids.indexOf(anchorId) + (position === 'after' ? 1 : 0), 0, copyId);
      placed = await setFolderSiblingOrder({
        client, ensureLibraryPath: value => hub.ensureLibraryPath(value), libraryPath, parent: parentId, ids
      });
    }
  }
  const originalsById = new Map(originals.map(original => [original.id, original]));
  const finalizeLocalCopies = async () => {
    const folderMap = Object.fromEntries(created);
    await getPinStore().cloneFolders(libraryPath, folderMap, Object.fromEntries(copiedItemsBySourceId));
    manualOrderStore ||= new ManualOrderStore(path.join(app.getPath('userData'), 'state', 'manual-order.json'));
    await manualOrderStore.cloneFolders(libraryPath, folderMap, Object.fromEntries(copiedItemsBySourceId));
    await getFolderCoverStore().cloneFolders(libraryPath, folderMap, Object.fromEntries(copiedItemsBySourceId));
  };
  const itemFolderMap = sourceItemId => Object.fromEntries((memberships.get(sourceItemId) || [])
    .map(folderId => [folderId, created.get(folderId)])
    .filter(([, mapped]) => Boolean(mapped)));
  const copiedCoverId = sourceFolderId => {
    const sourceCover = sourceFolders.get(sourceFolderId)?.coverId || null;
    // A cover can point at an item that lives outside the folder (Eagle allows
    // it). Prefer the copied item, and keep the source item otherwise so the
    // copy still shows the same cover image.
    return sourceCover ? (copiedItemsBySourceId.get(sourceCover) || sourceCover) : null;
  };
  const nativeFolderState = (coverOf = copiedCoverId) => [...created].map(([sourceId, targetId]) => ({
    sourceId, targetId, coverItemId: coverOf(sourceId)
  }));
  const nativeItemState = () => [...copiedItemsBySourceId].map(([sourceId, targetId]) => ({
    sourceId, targetId, map: itemFolderMap(sourceId)
  }));
  // Built lazily: the import loop below appends the patches.
  const itemPatchById = () => new Map(copiedItemPatches.map(entry => [entry.id, entry.patch]));
  // Folder tags are the one property the folder API can write directly.
  const copyFolderTags = async () => {
    for (const [sourceId, targetId] of created) {
      const source = sourceFolders.get(sourceId);
      const tags = source?.tags;
      if (!Array.isArray(tags) || !tags.length) continue;
      await hub.ensureLibraryPath(libraryPath);
      // Eagle's folder update moves a folder to the root unless its parent is
      // repeated and clears its colour unless iconColor is, which would pull a
      // tagged subfolder copy out of the tree and drop its colour.
      const parent = createdParents.get(targetId);
      await client.updateFolderProperties(targetId, {
        tags: structuredClone(tags),
        ...(parent ? { parent } : {}),
        ...(source.iconColor ? { iconColor: source.iconColor } : {})
      });
    }
  };
  // Eagle's own import pipeline can still write an item's metadata shortly
  // after it becomes visible, which used to overwrite our name/tag/annotation
  // patch. Write through the API, read the result back, and only finish once
  // every copied item and folder is confirmed equal to its source.
  const unsyncedCopyState = async () => {
    const pendingItems = new Set();
    const nativeItems = nativeItemState();
    await hub.ensureLibraryPath(libraryPath);
    const current = new Map();
    for (let index = 0; index < nativeItems.length; index += 500) {
      const chunk = nativeItems.slice(index, index + 500).map(entry => entry.targetId);
      for (const item of await client.getItems(chunk)) current.set(item.id, item);
    }
    for (const entry of nativeItems) {
      const copy = current.get(entry.targetId);
      const source = originalsById.get(entry.sourceId)?.item || {};
      if (!copy) { pendingItems.add(entry.targetId); continue; }
      const patch = itemPatchById().get(entry.targetId) || {};
      const metadataOk = Object.entries(patch)
        .every(([field, value]) => JSON.stringify(copy[field]) === JSON.stringify(value));
      if (!metadataOk || !itemNativeStateMatches(source, copy, entry.map)) pendingItems.add(entry.targetId);
    }
    await hub.ensureLibraryPath(libraryPath);
    const tree = await client.folderTree();
    const foldersOk = [...created].every(([sourceId, targetId]) => {
      const sourceFolder = findFolder(tree, sourceId);
      const targetFolder = findFolder(tree, targetId);
      const sourceTags = sourceFolder?.tags?.length ? [...sourceFolder.tags] : [];
      const targetTags = targetFolder?.tags?.length ? [...targetFolder.tags] : [];
      return folderNativeStateMatches(sourceFolder, targetFolder, { coverItemId: copiedCoverId(sourceId) })
        && JSON.stringify(sourceTags) === JSON.stringify(targetTags)
        && (sourceFolder?.iconColor || null) === (targetFolder?.iconColor || null);
    });
    return { pendingItems, foldersOk };
  };
  const cloneNativeState = async () => {
    if (!created.size) return;
    await hub.ensureLibraryPath(libraryPath);
    await client.request('/api/script/inject', { method: 'POST', body: {
      script: cloneNativeStateScript({ libraryPath, folders: nativeFolderState(), items: nativeItemState() })
    } });
  };
  // Eagle caches a folder's cover as markup on the folder object and only
  // rewrites that cache when it re-derives image bindings. The pass Eagle runs
  // while the copy is still being patched sees the imported order, so a copied
  // folder shows whichever image landed last instead of the image its source
  // shows. Re-deriving the bindings now that every copy carries its source
  // metadata restores the source cover; a cover Eagle still cannot derive (an
  // image outside the copied tree, or an order it will not reproduce) is pinned
  // to the copy of the source cover image so the folder looks the same anyway.
  const coverMismatches = async () => {
    await hub.ensureLibraryPath(libraryPath);
    const tree = await client.folderTree();
    const mismatched = [];
    for (const [sourceId, targetId] of created) {
      const sourceFolder = findFolder(tree, sourceId);
      const targetFolder = findFolder(tree, targetId);
      const sourceCover = folderCoverItemId(sourceFolder);
      const expected = sourceCover ? (copiedItemsBySourceId.get(sourceCover) || sourceCover) : null;
      if (String(expected || '') === String(folderCoverItemId(targetFolder) || '')) continue;
      mismatched.push({ sourceId, targetId, itemId: expected });
    }
    return mismatched;
  };
  const syncCopiedFolderCovers = async () => {
    if (!created.size) return;
    const settle = async () => {
      let mismatched = await coverMismatches();
      for (let attempt = 0; mismatched.length && attempt < 10; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 300));
        mismatched = await coverMismatches();
      }
      return mismatched;
    };
    await hub.ensureLibraryPath(libraryPath);
    await client.request('/api/script/inject', { method: 'POST', body: {
      script: refreshFolderCoversScript({ libraryPath })
    } });
    let mismatched = await settle();
    if (!mismatched.length) return;
    const pinned = new Map(mismatched.map(entry => [entry.sourceId, entry.itemId]));
    await hub.ensureLibraryPath(libraryPath);
    await client.request('/api/script/inject', { method: 'POST', body: {
      script: cloneNativeStateScript({
        libraryPath, folders: nativeFolderState(sourceId => pinned.get(sourceId) ?? null), items: []
      })
    } });
    mismatched = await settle();
    if (mismatched.length) throw new Error(`${mismatched.length} 个文件夹副本的封面未与来源一致，请刷新后核对`);
  };
  const cloneCopiedState = async () => {
    await copyFolderTags();
    let pending = [...copiedItemsBySourceId.values()];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 300 * 2 ** (attempt - 1)));
      await cloneNativeState();
      for (const id of pending) {
        // The same call persists the native pin/order map set by the script.
        // unsyncedCopyState below checks the library again with a fresh read.
        await hub.ensureLibraryPath(libraryPath, { reuse: true });
        await client.updateItem(id, itemPatchById().get(id) || {});
      }
      const status = await unsyncedCopyState();
      pending = [...status.pendingItems];
      if (!pending.length && status.foldersOk) {
        await syncCopiedFolderCovers();
        return;
      }
    }
    throw new Error(`${pending.length ? `${pending.length} 个素材副本` : '文件夹副本'}的排序、置顶或属性未与来源一致，请刷新后核对`);
  };
  if (!originals.length) {
    await cloneCopiedState();
    await finalizeLocalCopies();
    await hub.ensureLibraryPath(libraryPath);
    await hub.connect({ notify: true, origin });
    return { ok: true, id: created.get(sourceId), folderCount: created.size, copiedItems: 0, placed,
      folderMap: Object.fromEntries(created), itemMap: {} };
  }
  // Group by the first source folder that owns each item. Eagle's import API
  // accepts one destination folder per request; importing the complete tree in
  // one request would flatten every child folder into the first destination.
  // Each group is still a batch, so duplicate dialogs do not queue per item.
  const groups = new Map();
  for (const sourceFolderId of sourceIds) {
    for (const sourceItemId of folderItemOrder.get(sourceFolderId) || []) {
      const original = originalsById.get(sourceItemId);
      if (!original || memberships.get(sourceItemId)?.[0] !== sourceFolderId) continue;
      const target = created.get(sourceFolderId);
      if (!target) throw new Error(`素材“${original.item?.name || original.id}”的目标文件夹未创建`);
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target).push(original);
    }
  }
  const copyRunId = `copy-${process.pid}-${++copyRunSequence}`;
  let copyRenewTimer = null;
  try {
  // Inside the try: if the duplicate keeper fails to start, finally still
  // restores Eagle's import mode instead of leaving it for the 15-min TTL (B4-09).
  await startCopyImportHandling({ libraryPath, runId: copyRunId, folderIds: [...created.values()] });
  // The Eagle-side patches expire after 15 minutes; a long copy renews them
  // (same run id, so the run is replaced, not stacked) until it ends (E-08).
  copyRenewTimer = setInterval(() => {
    startCopyImportHandling({ libraryPath, runId: copyRunId, folderIds: [...created.values()] }).catch(() => {});
  }, 10 * 60 * 1000);
  copyRenewTimer.unref?.();
  for (const group of groups.values()) {
    await hub.ensureLibraryPath(libraryPath);
    const imported = await importPaths({
      paths: group.map(entry => entry.filePath),
      folderId: created.get(memberships.get(group[0].id)[0]),
      libraryPath,
      waitTimeoutMs: 1500
    });
    if (imported.partial || imported.ids?.length !== group.length
      || new Set(imported.ids).size !== group.length) {
      throw new Error(`本批素材复制结果待核对（已返回 ${imported.ids?.length || 0}/${group.length} 个 ID）`);
    }
    const importedIds = imported.ids;
    await hub.ensureLibraryPath(libraryPath);
    await client.request('/api/script/inject', { method: 'POST', body: {
      script: keepImportedCopiesScript({ libraryPath, ids: importedIds })
    } });
    // Imports aimed at the copied folders bypass Eagle's duplicate queue, so
    // this window normally closes in well under a second. A straggler gets a
    // second chance through Eagle's own dialog and then through the direct
    // restore before the copy reports a problem.
    const groupWaitMs = itemWaitMs || Math.min(90000, Math.max(30000, importedIds.length * 2000, decisionTimeoutMs));
    const waitForBatch = () => waitForImportedItems(client, importedIds, groupWaitMs, 200, () => hub.ensureLibraryPath(libraryPath));
    let ready = await waitForBatch();
    if (ready.length !== importedIds.length) {
      await hub.ensureLibraryPath(libraryPath);
      await client.request('/api/script/inject', { method: 'POST', body: {
        script: keepImportedCopiesScript({ libraryPath, ids: importedIds })
      } }).catch(() => {});
      ready = await waitForBatch();
    }
    if (ready.length !== importedIds.length) {
      // Eagle may have accepted the file and written it into the library while
      // leaving its duplicate decision unanswered, which keeps the item out of
      // the visible list. Restoring it matches what "保留两者" would have done.
      const unresolved = importedIds.filter(id => !ready.some(item => item.id === id));
      await hub.ensureLibraryPath(libraryPath);
      await client.request('/api/script/inject', { method: 'POST', body: {
        script: restoreImportedCopiesScript({ libraryPath, ids: unresolved })
      } });
      ready = await waitForBatch();
    }
    if (ready.length !== importedIds.length) {
      const stillMissing = importedIds.filter(id => !ready.some(item => item.id === id));
      throw new Error(`素材“${stillMissing[0] || importedIds[0]}”尚未确认保留两份`);
    }
    // One write of the supplemental list per group instead of one per item,
    // which rewrote the whole file N times (S-14).
    const supplementalIds = [];
    try {
    for (let index = 0; index < group.length; index += 1) {
      const original = group[index];
      const id = importedIds[index];
      copiedItemsBySourceId.set(original.id, id);
      const metadata = original.item || {};
      const patch = {};
      // modificationTime keeps Eagle's default/import ordering identical;
      // noThumbnail/noPreview keep sidecar items looking the same.
      for (const field of ['name', 'tags', 'annotation', 'url', 'star', 'modificationTime', 'noThumbnail', 'noPreview']) {
        if (Object.hasOwn(metadata, field)) patch[field] = structuredClone(metadata[field]);
      }
      if (Object.keys(patch).length) copiedItemPatches.push({ id, patch });
      const targets = memberships.get(original.id).map(folderId => created.get(folderId));
      copiedItems++;
      if (targets.length > 1) await hub.mutateSet({ id, field: 'folders', add: targets.slice(1), libraryPath, origin });
      supplementalIds.push(id);
    }
    } finally {
      if (supplementalIds.length) await getSupplementalItemStore().add(libraryPath, supplementalIds);
    }
  }
  await cloneCopiedState();
  await finalizeLocalCopies();
  await hub.ensureLibraryPath(libraryPath);
  await hub.connect({ notify: true, origin });
  return { ok: true, id: created.get(sourceId), folderCount: created.size, copiedItems, placed,
    folderMap: Object.fromEntries(created), itemMap: Object.fromEntries(copiedItemsBySourceId) };
  } finally {
    clearInterval(copyRenewTimer);
    await stopCopyImportHandling(libraryPath, copyRunId);
  }
  } catch (error) {
    if (copyStarted) {
      broadcast('hub:query-invalidated', { reason: 'folder-copy-partial', libraryPath, origin });
      error.message = `已创建 ${created.size} 个文件夹、确认 ${copiedItems} 个素材副本；复制未完成，请刷新核对，不要直接重复拖动。${error.message}`;
    }
    throw error;
  }
}

function getPinStore() {
  pinStore ||= new PinStore(path.join(app.getPath('userData'), 'state', 'pins.json'));
  return pinStore;
}

function getSupplementalItemStore() {
  supplementalItemStore ||= new SupplementalItemStore(path.join(app.getPath('userData'), 'state', 'supplemental-items.json'));
  return supplementalItemStore;
}

async function hydrateSupplementalItems(libraryPath, { notify = false, attempt = 0 } = {}) {
  clearTimeout(supplementalHydrationRetry);
  supplementalHydrationRetry = null;
  if (!libraryPath) {
    hub.setSupplementalItems(null, []);
    return [];
  }
  const expectedPath = path.resolve(libraryPath);
  const read = hub.captureItemRead();
  const current = () => hub.itemReadIsCurrent(read) && hub.library?.path && path.resolve(hub.library.path) === expectedPath;
  if (!current()) return [];
  const ids = await getSupplementalItemStore().get(libraryPath);
  // Bounded: a long list must not open thousands of requests at once (S-14).
  const loaded = await mapWithConcurrency(ids, 8, async id => {
    try { return { id, item: await client.getItem(id) }; }
    catch (error) { return { id, error }; }
  });
  if (!current()) return [];
  await hub.ensureLibraryPath(libraryPath);
  if (!current()) return [];
  const items = hub.supplementalLibraryPath === expectedPath ? new Map(hub.supplementalItems) : new Map();
  const invalid = [];
  let retry = false;
  for (const result of loaded) {
    if (hub.itemRevisions.get(result.id) !== read.revisions.get(result.id)) continue;
    if (result.error) { retry = true; continue; }
    if (!result.item?.id || result.item.isDeleted) {
      invalid.push(result.id);
      items.delete(result.id);
    } else items.set(result.id, result.item);
  }
  hub.setSupplementalItems(libraryPath, [...items.values()]);
  // Remove only positively invalid IDs; a concurrent add must survive.
  if (invalid.length) await getSupplementalItemStore().remove(libraryPath, invalid);
  if (notify && current()) hub.emit('query-invalidated', { reason: 'supplemental-items-hydrated', libraryPath, ids: [...items.keys()] });
  if (retry && attempt < 3 && current()) {
    supplementalHydrationRetry = setTimeout(() => {
      if (current()) hydrateSupplementalItems(libraryPath, { notify: true, attempt: attempt + 1 }).catch(error => console.error('Supplemental retry failed:', error));
    }, [1000, 3000, 10000][attempt]);
    supplementalHydrationRetry.unref?.();
  }
  return [...items.values()];
}

function findFolder(nodes, id) {
  for (const folder of nodes || []) {
    if (folder.id === id) return folder;
    const child = findFolder(folder.children, id);
    if (child) return child;
  }
  return null;
}

// Eagle answers listRecent with its own folder objects, whole subtrees
// included (about 1.3 MB here), and every window asks again after each library
// change. Windows reacting to one snapshot share one read, and get the
// folders without subtrees: each takes them from its own tree.
const RECENT_FOLDERS_SHARE_MS = 2000;
let recentFoldersRead = null;
function readRecentFolders() {
  const key = `${hub.library?.path || ''}\n${hub.snapshotRevision}`;
  const pending = recentFoldersRead;
  if (pending?.key === key && Date.now() - pending.sentAt < RECENT_FOLDERS_SHARE_MS) return pending.promise;
  const read = { key, sentAt: Date.now(), promise: null };
  read.promise = client.listRecentFolders().then(folders => (Array.isArray(folders) ? folders : []).map(folder => clientFolder(folder, { children: false })));
  read.promise.catch(() => { if (recentFoldersRead === read) recentFoldersRead = null; });
  recentFoldersRead = read;
  return read.promise;
}

function broadcast(channel, payload) {
  for (const window of windows) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
  // Web clients are additional "windows": every hub broadcast fans out to the
  // /events WebSocket so browsers stay in the same live-sync loop. Native drag
  // sessions are desktop-only; browsers track their own HTML5 drags, and their
  // tokens would collide with these.
  if (channel === 'item:drag-state') return;
  webServer?.broadcast(channel, payload);
}

// --- optional web access ----------------------------------------------------
let webServer = null;
let webAccessState = null;
let lastWebServerError = null;

function webAccessFile() {
  return path.join(app.getPath('userData'), 'state', 'web-access.json');
}

async function loadWebAccessState() {
  if (webAccessState) return webAccessState;
  webAccessState = { version: 1, enabled: false, port: identity.webPort, key: null, requireKey: true };
  try {
    const parsed = JSON.parse(await fsp.readFile(webAccessFile(), 'utf8'));
    if (parsed?.version === 1) {
      webAccessState.enabled = Boolean(parsed.enabled);
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) webAccessState.port = port;
      if (typeof parsed.key === 'string' && parsed.key) webAccessState.key = parsed.key;
      if (parsed.requireKey === false) webAccessState.requireKey = false;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') logFault('web', `无法读取 Web 访问设置：${error.message}`, error);
  }
  return webAccessState;
}

async function saveWebAccessState(state) {
  webAccessState = state;
  const file = webAccessFile();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fsp.rename(temporary, file);
}

// Eagle's own pdf.js viewer inside its app.asar (Electron's fs reads into
// asar archives). Looked up per request so an Eagle update or move is seen;
// null when no installed Eagle has it, and web clients then fall back.
function eagleViewerRootForWeb() {
  for (const appPath of ['/Applications/Eagle.app', path.join(os.homedir(), 'Applications', 'Eagle.app')]) {
    const root = path.join(appPath, 'Contents', 'Resources', 'app.asar', 'app');
    if (fs.existsSync(path.join(root, 'pdf-viewer', 'web', 'viewer.html'))) return root;
  }
  return null;
}

async function resolveMediaPathForWeb(kind, id) {
  const fileURL = await resolveMediaURL(kind, id);
  if (!fileURL || !String(fileURL).startsWith('file:')) return null;
  try {
    return fileURLToPath(fileURL);
  } catch {
    return null;
  }
}

async function webAccessStatus() {
  const state = await loadWebAccessState();
  return {
    enabled: state.enabled,
    port: state.port,
    key: state.key,
    requireKey: state.requireKey !== false,
    running: Boolean(webServer?.listening),
    clientCount: webServer?.clientCount || 0,
    addresses: await listHostWebAddresses(state.port),
    error: lastWebServerError
  };
}

async function applyWebAccess() {
  lastWebServerError = null;
  if (webServer) {
    const stopping = webServer;
    webServer = null;
    await stopping.stop().catch(() => {});
  }
  const state = await loadWebAccessState();
  if (!state.enabled || !state.key) return;
  const server = createWebServer({
    srcDir: path.join(__dirname, 'src'),
    invoke: invokeWebRPC,
    resolveMediaPath: resolveMediaPathForWeb,
    eagleViewerRoot: eagleViewerRootForWeb,
    accessKey: state.key,
    requireKey: state.requireKey !== false,
    uploadImport: importWithDuplicateDecision,
    ensureLibraryPath: libraryPath => hub.ensureLibraryPath(libraryPath),
    uploadDir: path.join(app.getPath('userData'), 'temp', 'web-uploads'),
    onClientGone: id => hub.removeWatcher(id),
    logError: (message, detail) => logFault('web', message, detail)
  });
  try {
    const bound = await server.start(state.port);
    webServer = server;
    hub.startPolling();
    const boundLabel = bound?.address === '::' ? `[::]:${state.port}` : `${bound?.address || '0.0.0.0'}:${state.port}`;
    getErrorLog().write({ level: 'info', source: 'web', message: `Web 访问已启动：${boundLabel}` });
  } catch (error) {
    lastWebServerError = error?.message || 'Web 服务启动失败';
    await server.stop().catch(() => {});
    logFault('web', `Web 服务启动失败（端口 ${state.port}）：${lastWebServerError}`);
  }
}

function finishDrag(token) {
  if (!token) return;
  const timer = dragCleanupTimers.get(token);
  if (timer) clearTimeout(timer);
  dragCleanupTimers.delete(token);
  broadcast('item:drag-state', { active: false, token });
}

function focusBrowserWindow(window) {
  if (!window || window.isDestroyed()) return false;
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  app.focus({ steal: true });
  window.focus();
  window.moveTop();
  return true;
}

async function alignCreatedLocalOrder(libraryPath, parent, id, siblings, kind = 'folders', viewScope = null) {
  const scope = viewScope || (parent ? `folder:${parent}` : 'root');
  const key = JSON.stringify([scope, kind]);
  manualOrderStore ||= new ManualOrderStore(path.join(app.getPath('userData'), 'state', 'manual-order.json'));
  for (let attempt = 0; attempt < 3; attempt++) {
    await hub.ensureLibraryPath(libraryPath);
    const orders = await manualOrderStore.get(libraryPath);
    const order = orders[key];
    if (!order?.ids.length || order.ids[0] === id) return;
    const anchorId = order.ids.find(candidate => candidate !== id);
    if (!anchorId) return;
    const result = await manualOrderStore.move({ libraryPath, scope, kind, revision: order.revision,
      ids: [id], knownIds: [...new Set([...order.ids, ...siblings.map(folder => folder.id), id])],
      anchorId, position: 'before' });
    if (result.ok) {
      broadcast('manual-order:changed', { libraryPath, scope, kind, orders: { [key]: result.order } });
      return;
    }
  }
  throw new Error('其他窗口同时调整了顺序，请刷新后核对');
}

// Clients read only the connection state from a status; the library reaches
// them through connect and library-changed.
hub.on('status', ({ library: _library, ...payload }) => broadcast('hub:status', payload));
hub.on('library-changed', payload => {
  // Only a library switch rereads every item; other changes refresh the
  // duplicate index incrementally (E-04).
  if (payload.libraryChanged) {
    duplicateIndex.invalidate();
    duplicateIndex.warm(payload.library?.path).catch(() => {});
  } else {
    duplicateIndex.markStale(payload.library?.path);
    scheduleDuplicateIndexWarm(payload.library?.path, 250);
  }
  trashScans.invalidateAll({ abort: payload.libraryChanged });
  if (payload.libraryChanged) {
    thumbnailCache.clear();
    metadataCache.clear();
    hydrateSupplementalItems(payload.library?.path, { notify: true }).catch(error => console.error('Unable to hydrate supplemental items:', error));
  }
  broadcast('hub:library-changed', { ...payload, library: clientLibrary(payload.library) });
});
hub.on('items-changed', payload => {
  // Keep the duplicate index coherent with files added directly in Eagle,
  // while allowing the import path to reuse the warm index for its own next
  // operation.  Rebuilding the index synchronously before every import made
  // the whole images directory an avoidable foreground cost.
  if (payload.source === 'eagle' && payload.libraryPath) {
    duplicateIndex.markStale(payload.libraryPath);
    scheduleDuplicateIndexWarm(payload.libraryPath, 250);
  }
  // Item changes let a running scan finish for the readers already waiting
  // on it (later readers start afresh); aborting on every change kept a busy
  // large library from ever finishing (E-20). Only a library switch aborts.
  trashScans.invalidateAll();
  broadcast('hub:items-changed', payload);
});
// Item tag edits reach every window's 标签管理 and suggestions: Eagle's own
// tag list does not pick up a new name until it rebinds (V-01).
hub.on('item-tags-touched', ({ names, libraryPath }) => {
  if (!libraryPath) return;
  tagTally.note(libraryPath, names);
  clearTimeout(tagTallyTimer);
  tagTallyTimer = setTimeout(() => broadcast('tag-data:changed', { libraryPath, reason: 'item-tags' }), 300);
});
hub.on('query-invalidated', payload => {
  trashScans.invalidateAll();
  broadcast('hub:query-invalidated', payload);
});
hub.on('supplemental-indexed', payload => {
  getSupplementalItemStore().remove(payload.libraryPath, payload.ids).catch(error => console.error('Unable to prune supplemental items:', error));
});

function createWindow(initialState = null) {
  hub.startPolling();
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    title: identity.name,
    backgroundColor: '#111317',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true
    }
  });
  windows.add(window);
  windowRouter.track(window);
  window.on('page-title-updated', (event, title) => {
    event.preventDefault();
    window.__pageTitle = title;
    refreshWindowTitles();
  });
  const webContentsId = window.webContents.id;
  window.__allowClose = false;
  window.__closePromptPending = false;
  window.__rendererGone = false;
  window.__initialState = initialState;
  window.on('close', event => {
    if (window.__allowClose || window.__rendererGone || window.webContents.isDestroyed() || window.webContents.isCrashed()) return;
    event.preventDefault();
    if (window.__closePromptPending) return;
    window.__closePromptPending = true;
    window.webContents.send('command:request-close');
    armCloseWatchdog(window);
  });
  // A renderer that crashed, hung or never finished starting cannot answer a
  // close request; it must not keep the window (and ⌘Q) hostage.
  window.webContents.on('render-process-gone', () => {
    window.__rendererGone = true;
    const pending = window.__closePromptPending;
    clearCloseWatchdog(window);
    window.__closePromptPending = false;
    if (pending && !window.isDestroyed()) forceCloseWindow(window);
  });
  window.webContents.on('did-start-loading', () => {
    window.__rendererGone = false;
    window.__closePromptPending = false;
    clearCloseWatchdog(window);
  });
  // Once the renderer approved the close, a beforeunload guard must not
  // silently cancel it and leave every later close stuck behind it.
  window.webContents.on('will-prevent-unload', event => {
    if (window.__allowClose) {
      event.preventDefault();
      return;
    }
    // A reload (⌘⇧R) blocked by unsaved edits used to do nothing at all (H-13).
    // Closing asks through the renderer first and arrives with __allowClose.
    if (window.isDestroyed() || window.__closePromptPending) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      buttons: ['重新载入', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: '还有未保存的修改，仍要重新载入窗口吗？',
      detail: '检查器和 TXT 的草稿已在本机备份，重新载入后会提示恢复；正在保存的修改可能尚未写入 Eagle。'
    });
    if (choice === 0) event.preventDefault();
  });
  window.on('closed', () => {
    clearCloseWatchdog(window);
    windows.delete(window);
    hub.removeWatcher(webContentsId);
    refreshWindowTitles();
  });
  window.on('enter-full-screen', () => window.webContents.send('window:chrome-state', { fullScreen: true }));
  window.on('leave-full-screen', () => window.webContents.send('window:chrome-state', { fullScreen: false }));
  window.on('unresponsive', () => logFault(`renderer#${webContentsId}`, '窗口长时间无响应'));
  window.webContents.on('preload-error', (_event, preloadPath, error) =>
    logFault(`renderer#${webContentsId}`, `preload 加载失败：${preloadPath}`, error));
  window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    // -3 (ERR_ABORTED) fires on ordinary in-app navigation cancellations.
    if (isMainFrame && code !== -3) logFault(`renderer#${webContentsId}`, `窗口页面加载失败（${code} ${description}）：${url}`);
  });
  // The bridge stays injected across navigations, so the window must never
  // leave the app page (a link inside a PDF preview, a dropped URL).
  window.webContents.on('will-navigate', (event, url) => {
    if (!isMainPageURL(url)) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  window.loadFile(path.join(__dirname, 'src', 'index.html'));
  return window;
}

const CLOSE_REPLY_TIMEOUT_MS = 5000;

function clearCloseWatchdog(window) {
  clearTimeout(window.__closeWatchdog);
  window.__closeWatchdog = null;
}

// The renderer titles each window after its panes; windows showing the same
// thing get “ 2”, “ 3”… in the order they were opened.
function refreshWindowTitles() {
  const live = [...windows].filter(window => !window.isDestroyed());
  const titles = uniqueWindowTitles(live.map(window => window.__pageTitle || identity.name));
  live.forEach((window, index) => {
    if (window.getTitle() !== titles[index]) window.setTitle(titles[index]);
  });
}

function forceCloseWindow(window) {
  window.__allowClose = true;
  window.destroy();
  if (quitting) setImmediate(() => app.quit());
}

function cancelPendingQuit() {
  quitting = false;
  updater?.quitCancelled();
}

function armCloseWatchdog(window) {
  clearCloseWatchdog(window);
  window.__closeWatchdog = setTimeout(async () => {
    window.__closeWatchdog = null;
    if (window.isDestroyed() || !window.__closePromptPending) return;
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      buttons: ['强制关闭', '继续等待'],
      defaultId: 1,
      cancelId: 1,
      message: '窗口没有响应',
      detail: '强制关闭会丢弃这个窗口里尚未保存的修改。'
    });
    if (window.isDestroyed()) return;
    if (response === 0) {
      forceCloseWindow(window);
      return;
    }
    window.__closePromptPending = false;
    cancelPendingQuit();
  }, CLOSE_REPLY_TIMEOUT_MS);
}

// Read in the focused page before a menu command runs. A MultiView window
// answers with eagleMVMenuFocus(); any other page (the update window) gets
// Eagle's own field test and keeps plain text copy and select-all.
const MENU_FOCUS_PROBE = `(() => {
  if (typeof eagleMVMenuFocus === 'function') return eagleMVMenuFocus();
  const element = document.activeElement;
  const editable = Boolean(element && (element.matches('input, textarea, select, iframe, webview') || element.isContentEditable));
  return { editable, nativeCopy: true, nativeSelectAll: true };
})()`;

async function menuFocus(window) {
  if (!window || window.isDestroyed()) return null;
  try {
    return await window.webContents.executeJavaScript(MENU_FOCUS_PROBE, true);
  } catch {
    return null;
  }
}

// Eagle wraps every menu shortcut so that one typed into a text field does
// nothing (app.bundle.js shouldIgnoreShortcut); a click on the item still
// runs it, and a failed check runs it too. Items marked editAware decide for
// themselves: copy, select-all and undo act on the field when it has focus.
function ignoreShortcutsWhileTyping(template) {
  const wrap = item => {
    const editAware = item.editAware;
    delete item.editAware;
    if (item.accelerator && typeof item.click === 'function' && !editAware) {
      const click = item.click;
      item.click = async (menuItem, window, event) => {
        if (event?.triggeredByAccelerator && window) {
          const focus = await menuFocus(window);
          if (focus?.editable) return;
        }
        return click(menuItem, window, event);
      };
    }
    if (Array.isArray(item.submenu)) item.submenu.forEach(wrap);
  };
  template.forEach(wrap);
  return template;
}

// Copy and select-all follow the focus the way ⌘C and ⌘A do in the page:
// in a field (or over selected text) they edit text, otherwise they copy the
// selected files and select every item in the view (P3-02).
async function runEditCommand(window, kind) {
  if (!window || window.isDestroyed()) return;
  const focus = await menuFocus(window);
  const native = !focus || (kind === 'copy' ? focus.nativeCopy : focus.nativeSelectAll);
  if (native) {
    if (kind === 'copy') window.webContents.copy();
    else window.webContents.selectAll();
    return;
  }
  window.webContents.send('command:menu', { command: kind === 'copy' ? 'copy-items' : 'select-all' });
}

// The menu bar is shared by every window; the layout ticks show the focused
// window's active pane, as reported by its renderer.
const MENU_VIEW_MODES = [['waterfall', '瀑布流'], ['justified', '自适应'], ['grid', '网格'], ['list', '列表']];
const MENU_PANE_LAYOUTS = [
  ['single', '单栏', 'CmdOrCtrl+1'], ['vertical2', '左右两栏', 'CmdOrCtrl+2'], ['horizontal2', '上下两栏'],
  ['grid4', '四格'], ['leftStack', '左大右上下'], ['rightStack', '左上下右大'], ['topStack', '上大下左右'],
  ['bottomStack', '上左右下大'], ['horizontal3', '三行'], ['vertical3', '三栏', 'CmdOrCtrl+3'],
  ['vertical4', '四栏', 'CmdOrCtrl+4'], ['horizontal4', '四行']
];
// 触控尺寸 (src/touch-ui.js): 自动 follows touch, the others pin one size.
const MENU_TOUCH_SIZES = [['auto', '自动'], ['on', '始终'], ['off', '关闭']];
const menuStates = new WeakMap();
const RELEASES_PAGE = 'https://github.com/khkjdfkjhdsfakhds/eagle-multiview/releases';

function applyMenuState(window) {
  const menu = Menu.getApplicationMenu();
  if (!menu || !window || window.isDestroyed()) return;
  const current = menuStates.get(window.webContents);
  if (!current) return;
  const check = id => {
    const item = menu.getMenuItemById(id);
    if (item) item.checked = true;
  };
  check(`view-mode-${current.viewMode}`);
  check(`pane-layout-${current.paneLayout}`);
  check(`touch-size-${current.touchSize}`);
}

function setupMenuState() {
  onRPC('menu:state', (event, report) => {
    const viewMode = MENU_VIEW_MODES.some(([mode]) => mode === report?.viewMode) ? report.viewMode : null;
    const paneLayout = MENU_PANE_LAYOUTS.some(([layout]) => layout === report?.paneLayout) ? report.paneLayout : null;
    const touchSize = MENU_TOUCH_SIZES.some(([size]) => size === report?.touchSize) ? report.touchSize : 'auto';
    menuStates.set(event.sender, { viewMode, paneLayout, touchSize });
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window?.isFocused()) applyMenuState(window);
  });
  app.on('browser-window-focus', (_event, window) => applyMenuState(window));
}

function setupMenu() {
  const send = (command, payload = {}) => (_item, window) => window?.webContents.send('command:menu', { command, ...payload });
  const openView = kind => (_item, window) => window?.webContents.send('command:open-view', { kind });
  const template = [
    {
      label: identity.name,
      submenu: [
        { role: 'about', label: `关于 ${identity.name}` },
        {
          label: '检查更新',
          enabled: !identity.profile,
          click: () => checkForUpdates({ manual: true })
        },
        { type: 'separator' },
        {
          label: 'Web 访问…',
          click: (_item, window) => window?.webContents.send('command:web-access')
        },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${identity.name}` },
        { role: 'hideOthers', label: '隐藏其它' },
        { type: 'separator' },
        { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '资源库',
      submenu: [
        { label: '切换资源库', accelerator: 'CmdOrCtrl+L', click: send('switch-library') },
        { type: 'separator' },
        { role: 'reload', label: '重新载入窗口', accelerator: 'CmdOrCtrl+Shift+R' }
      ]
    },
    {
      label: '文件',
      submenu: [
        { label: '新建…', accelerator: 'CmdOrCtrl+N', click: send('new-menu') },
        { type: 'separator' },
        { label: '新建文件夹', accelerator: 'Alt+N', click: (_item, window) => window?.webContents.send('command:create-folder') },
        { label: '新建 TXT', accelerator: 'Alt+Shift+N', click: (_item, window) => window?.webContents.send('command:create-document', { type: 'txt' }) },
        {
          label: '新建文件',
          submenu: [
            { label: 'Markdown', click: (_item, window) => window?.webContents.send('command:create-document', { type: 'md' }) },
            { label: 'JSON', click: (_item, window) => window?.webContents.send('command:create-document', { type: 'json' }) },
            { label: 'HTML', click: (_item, window) => window?.webContents.send('command:create-document', { type: 'html' }) },
            { label: 'SVG', click: (_item, window) => window?.webContents.send('command:create-document', { type: 'svg' }) }
          ]
        },
        { label: '新建智能文件夹…', accelerator: 'CmdOrCtrl+Shift+Alt+N', click: (_item, window) => window?.webContents.send('command:create-smart-folder') },
        { type: 'separator' },
        {
          label: '新建窗口',
          accelerator: 'CmdOrCtrl+Alt+N',
          click: () => windowRouter.openDefault().catch(error => logFault('window', '无法新建窗口', error))
        },
        { type: 'separator' },
        { label: '导入文件…', accelerator: 'CmdOrCtrl+Shift+O', click: (_item, window) => window?.webContents.send('command:import') },
        { label: '导入本地文件夹…', click: send('import-folders') },
        {
          label: '导入其它',
          submenu: [
            { label: 'ArtStation', accelerator: 'CmdOrCtrl+Shift+Alt+S', click: (_item, window) => window?.webContents.send('command:site-import') }
          ]
        },
        { type: 'separator' },
        { label: '导出到计算机', accelerator: 'CmdOrCtrl+E', click: send('export') }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '重命名', accelerator: 'CmdOrCtrl+R', click: (_item, window) => window?.webContents.send('command:rename') },
        { type: 'separator' },
        { role: 'redo', label: '重做' },
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', editAware: true, click: (_item, window) => window?.webContents.send('command:undo-delete') },
        { role: 'cut', label: '剪切' },
        { label: '复制', accelerator: 'CmdOrCtrl+C', editAware: true, click: (_item, window) => runEditCommand(window, 'copy') },
        { role: 'paste', label: '粘贴' },
        { label: '复制文件路径', accelerator: 'CmdOrCtrl+Alt+C', click: send('copy-path') },
        { label: '复制名称', click: send('copy-name') },
        { type: 'separator' },
        { label: '创建副本', accelerator: 'CmdOrCtrl+D', click: send('duplicate') },
        { type: 'separator' },
        { label: '刷新缩略图', accelerator: 'CmdOrCtrl+Alt+R', click: send('thumbnail', { operation: 'refresh' }) },
        { label: '自定义缩略图（选择文件）', accelerator: 'CmdOrCtrl+Alt+T', click: send('thumbnail', { operation: 'file' }) },
        { label: '自定义缩略图（从剪贴板）', accelerator: 'CmdOrCtrl+Shift+Alt+T', click: send('thumbnail', { operation: 'clipboard' }) },
        { label: '全选', accelerator: 'CmdOrCtrl+A', editAware: true, click: (_item, window) => runEditCommand(window, 'selectAll') },
        { type: 'separator' },
        {
          label: '编辑文件夹',
          submenu: [
            { label: '移动文件夹', click: send('move-current-folder') }
          ]
        },
        { type: 'separator' },
        { label: '从文件夹中移除', accelerator: 'CmdOrCtrl+Shift+Backspace', click: send('remove-from-folder') },
        { label: '丢到回收站', accelerator: 'CmdOrCtrl+Backspace', click: send('trash') }
      ]
    },
    {
      label: '查找',
      submenu: [
        { label: '搜索…', accelerator: 'CmdOrCtrl+F', click: send('search') },
        { label: '在“全部”搜索…', accelerator: 'CmdOrCtrl+Alt+F', click: send('search-all') },
        // Eagle's ⌥⇧F has no ⌘, so the page takes it outside text fields.
        { label: '筛选侧栏项目', click: send('filter-folders') },
        { type: 'separator' },
        {
          label: '筛选器',
          submenu: [
            { label: '打开筛选器', accelerator: 'CmdOrCtrl+Shift+F', click: send('toggle-filter') },
            { label: '重置筛选器', accelerator: 'CmdOrCtrl+Shift+Alt+F', click: send('reset-filter') }
          ]
        },
        { type: 'separator' },
        { label: '切换文件夹', accelerator: 'CmdOrCtrl+J', click: send('quick-switch') },
        { label: '添加至文件夹…', accelerator: 'CmdOrCtrl+Shift+J', click: send('folder-picker', { action: 'add-folder' }) }
      ]
    },
    {
      label: '整理',
      submenu: [
        { label: '添加标签', accelerator: 'CmdOrCtrl+T', click: send('add-tag') },
        { type: 'separator' },
        { label: '添加文件夹', click: send('folder-picker', { action: 'add-folder' }) },
        { label: '添加至上次使用的文件夹…', click: send('last-folder') },
        { label: '移动到文件夹…', click: send('folder-picker', { action: 'move-folder' }) },
        { type: 'separator' },
        { label: '移除评分 (0)', click: send('rating', { rating: 0 }) },
        ...[1, 2, 3, 4, 5].map(rating => ({ label: `${'★'.repeat(rating)} (${rating})`, click: send('rating', { rating }) })),
        { type: 'separator' },
        { label: '复制标签', accelerator: 'CmdOrCtrl+Shift+C', click: send('copy-tags') },
        { label: '粘贴标签', accelerator: 'CmdOrCtrl+Shift+V', click: send('paste-tags') },
        { label: '清除标签', click: send('clear-tags') },
        { type: 'separator' },
        { label: '置顶 / 取消置顶', click: send('toggle-pin') }
      ]
    },
    {
      label: '显示',
      submenu: [
        { label: '全部', click: openView('all') },
        { label: '未分类', click: openView('unfiled') },
        { label: '未标签', click: openView('untagged') },
        { label: '最近使用', click: openView('recent') },
        { label: '随机模式', click: openView('random') },
        { label: '标签管理', click: openView('tags') },
        { label: '回收站', click: openView('trash') },
        { type: 'separator' },
        ...MENU_VIEW_MODES.map(([mode, label]) => ({
          id: `view-mode-${mode}`,
          label,
          type: 'radio',
          click: (_item, window) => {
            window?.webContents.send('command:menu', { command: 'view-mode', mode });
            applyMenuState(window);
          }
        })),
        {
          label: '分栏布局',
          submenu: MENU_PANE_LAYOUTS.map(([layout, label, accelerator]) => ({
            id: `pane-layout-${layout}`,
            label,
            type: 'radio',
            ...(accelerator ? { accelerator } : {}),
            click: (_item, window) => {
              window?.webContents.send('command:menu', { command: 'pane-layout', layout });
              applyMenuState(window);
            }
          }))
        },
        { type: 'separator' },
        { label: '滚动到开头', click: send('scroll', { key: 'Home' }) },
        { label: '滚动到结尾', click: send('scroll', { key: 'End' }) },
        { label: '向上滚动一屏', click: send('scroll', { key: 'PageUp' }) },
        { label: '向下滚动一屏', click: send('scroll', { key: 'PageDown' }) },
        { type: 'separator' },
        { label: '放大', accelerator: 'CmdOrCtrl+=', click: send('zoom', { step: 1 }) },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: send('zoom', { step: -1 }) },
        { label: '原始大小', accelerator: 'CmdOrCtrl+0', click: send('zoom', { step: 0 }) },
        { label: '黑白预览', accelerator: 'CmdOrCtrl+Alt+G', click: send('grayscale') },
        { type: 'separator' },
        { label: '在新窗口打开', accelerator: 'CmdOrCtrl+O', click: send('open-window') },
        { label: '在默认应用打开', click: send('open-default') },
        { label: '使用其他应用程序打开', click: send('open-other') },
        { label: '在访达中打开', accelerator: 'CmdOrCtrl+Enter', click: send('finder') },
        { label: '在浏览器打开链接', click: send('open-url') },
        { type: 'separator' },
        { label: '左栏', accelerator: 'CmdOrCtrl+Shift+L', click: send('toggle-panel', { panel: 'sidebar' }) },
        { label: '右栏', accelerator: 'CmdOrCtrl+Shift+I', click: send('toggle-panel', { panel: 'inspector' }) },
        { label: '左栏 / 右栏', click: send('toggle-panel', { panel: 'both' }) },
        { label: '显示/隐藏名称', accelerator: 'CmdOrCtrl+Alt+4', click: send('card-display', { key: 'name' }) },
        { label: '显示/隐藏尺寸', accelerator: 'CmdOrCtrl+Alt+5', click: send('card-display', { key: 'meta' }) },
        { label: '显示/隐藏标注', accelerator: 'CmdOrCtrl+Alt+6', click: send('card-display', { key: 'annotation' }) },
        { label: '显示子文件夹内容', accelerator: 'CmdOrCtrl+Alt+7', click: send('card-display', { key: 'subfolderContent' }) },
        { type: 'separator' },
        {
          label: '触控尺寸',
          submenu: MENU_TOUCH_SIZES.map(([size, label]) => ({
            id: `touch-size-${size}`,
            label,
            type: 'radio',
            // One preference for every window: the others hear it through
            // their shared localStorage.
            click: send('touch-size', { mode: size })
          }))
        }
      ]
    },
    {
      label: '窗口',
      role: 'window',
      submenu: [
        { role: 'togglefullscreen', label: '切换全屏' },
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' }
      ]
    },
    {
      label: '帮助',
      role: 'help',
      submenu: [
        { label: '查看更新日志', click: () => shell.openExternal(RELEASES_PAGE) },
        {
          label: '打开错误日志文件夹',
          click: async () => {
            await fsp.mkdir(errorLogDir(), { recursive: true }).catch(() => {});
            shell.openPath(errorLogDir());
          }
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(ignoreShortcutsWhileTyping(template)));
  for (const window of BrowserWindow.getAllWindows()) if (window.isFocused()) applyMenuState(window);
}

function setupDockMenu() {
  app.dock?.setMenu(Menu.buildFromTemplate([
    {
      label: '打开新窗口',
      click: () => {
        // A Dock menu click does not activate the app by itself, and the new
        // window should come up in front of whatever the user was in.
        app.focus({ steal: true });
        windowRouter.openDefault().catch(error => logFault('window', '无法打开新窗口', error));
      }
    }
  ]));
}

let updater = null;
let updateWindow = null;

function getUpdater() {
  if (updater) return updater;
  updater = new UpdateController({
    currentVersion: app.getVersion(),
    workDir: path.join(app.getPath('userData'), 'Updates'),
    bundlePath: app.isPackaged ? appBundlePath(app.getPath('exe')) : null,
    fetch: (url, options) => net.fetch(url, options),
    ...(process.env.EAGLE_MV_UPDATE_FEED ? { feedURL: process.env.EAGLE_MV_UPDATE_FEED } : {}),
    logFault
  });
  updater.on('state', state => {
    if (!updateWindow || updateWindow.isDestroyed()) return;
    updateWindow.webContents.send('updater:state', state);
    // Short states have no release notes; keep the window compact for them.
    const compact = ['checking', 'latest', 'error', 'installing'].includes(state.phase);
    if (updateWindow.__compact !== compact) {
      updateWindow.__compact = compact;
      updateWindow.setContentSize(520, compact ? 190 : 400, updateWindow.isVisible());
    }
    const { received, total } = state;
    updateWindow.setProgressBar(state.phase === 'downloading' && total ? Math.min(1, received / total) : -1);
  });
  return updater;
}

function showUpdateWindow() {
  if (updateWindow && !updateWindow.isDestroyed()) {
    if (updateWindow.isMinimized()) updateWindow.restore();
    updateWindow.show();
    updateWindow.focus();
    return updateWindow;
  }
  updateWindow = new BrowserWindow({
    width: 520,
    height: 400,
    useContentSize: true,
    resizable: false,
    title: '软件更新',
    backgroundColor: '#1f2024',
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'lib', 'update-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const window = updateWindow;
  window.__compact = false;
  const compact = ['checking', 'latest', 'error', 'installing'].includes(getUpdater().state.phase);
  if (compact) {
    window.__compact = true;
    window.setContentSize(520, 190);
  }
  window.once('ready-to-show', () => window.show());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('closed', () => {
    if (updateWindow === window) updateWindow = null;
    const controller = getUpdater();
    if (['latest', 'error'].includes(controller.state.phase)) controller.setState({ phase: 'idle' });
    // Closing a ready update (Esc, the close box) is 稍后: install on quit
    // instead of throwing the download away. Closing an offer is 稍后提醒:
    // back to idle so the next scheduled check can remind again (F-09).
    else if (controller.state.phase === 'ready') controller.requestInstall({ relaunch: false });
    else if (controller.state.phase === 'available') controller.setState({ phase: 'idle' });
    // Closing the window of a manual check is its 取消.
    else if (controller.state.phase === 'checking') controller.cancelCheck();
  });
  window.loadFile(path.join(__dirname, 'src', 'update.html'));
  return window;
}

function closeUpdateWindow() {
  if (updateWindow && !updateWindow.isDestroyed()) updateWindow.close();
}

async function checkForUpdates({ manual = false } = {}) {
  if (identity.profile) return null;
  const controller = getUpdater();
  if (manual) showUpdateWindow();
  const state = await controller.check({ manual });
  if (!manual && ['available', 'ready'].includes(state.phase)) showUpdateWindow();
  return state;
}

async function startUpdateSchedule() {
  if (identity.profile) return;
  const controller = getUpdater();
  await controller.loadSettings();
  await controller.cleanupLeftovers();
  const tick = () => {
    if (controller.state.phase !== 'idle' || !controller.dueForAutoCheck()) return;
    checkForUpdates().catch(error => logFault('update', '自动检查更新失败', error));
  };
  setTimeout(tick, 15000).unref?.();
  setInterval(tick, 60 * 60 * 1000).unref?.();
}

function setupUpdateIPC() {
  const fromUpdateWindow = event => updateWindow && !updateWindow.isDestroyed() && event.sender === updateWindow.webContents;
  ipcMain.handle('updater:get-state', event => (fromUpdateWindow(event) ? getUpdater().snapshot() : null));
  ipcMain.handle('updater:action', async (event, { action, value } = {}) => {
    if (!fromUpdateWindow(event)) return null;
    const controller = getUpdater();
    switch (action) {
      case 'check': return checkForUpdates({ manual: true });
      case 'download': {
        const state = await controller.downloadAndPrepare();
        if (state.phase === 'ready') showUpdateWindow();
        return state;
      }
      case 'cancel': controller.cancelDownload(); return null;
      case 'cancel-check': controller.cancelCheck(); closeUpdateWindow(); return null;
      case 'skip': await controller.skip(); closeUpdateWindow(); return null;
      case 'later':
        controller.requestInstall({ relaunch: false });
        closeUpdateWindow();
        return null;
      case 'install':
        if (controller.requestInstall({ relaunch: true })) app.quit();
        return null;
      case 'open-page': {
        const url = String(controller.state.releaseURL || '');
        if (/^https:\/\/github\.com\//.test(url)) await shell.openExternal(url);
        return null;
      }
      case 'auto-check': await controller.setAutoCheck(Boolean(value)); return null;
      case 'close': closeUpdateWindow(); return null;
      default: return null;
    }
  });
}

let heicPreviewCache = null;
function getHeicPreviewCache() {
  return heicPreviewCache ||= createHeicPreviewCache({ directory: path.join(app.getPath('userData'), 'HEIC Previews') });
}

async function resolveMediaURL(kind, id) {
  if (!id) return null;
  if (kind === 'folder') {
    const libraryPath = hub.library?.path;
    // Every folder card asks for its cover; the hub's published tree is
    // never edited in place, so its cached index stays exact.
    const folder = indexedFolder(hub.library?.folders, id);
    if (!folder || folder.password) return null;
    if (libraryPath) {
      try {
        const itemId = await getFolderCoverStore().getCover(libraryPath, id);
        if (itemId) {
          const item = await client.getItem(itemId);
          if (item?.id === itemId && !item.isDeleted) {
            const url = await resolveMediaURL('thumb', itemId);
            if (hub.library?.path !== libraryPath) return null;
            if (url) return url;
          }
        }
      } catch { /* An unavailable local image falls back to Eagle's cover. */ }
      if (hub.library?.path !== libraryPath) return null;
    }
    if (folder.coverId) {
      const url = await resolveMediaURL('thumb', folder.coverId);
      if (hub.library?.path !== libraryPath) return null;
      if (url) return url;
    }
    const cover = folder?.covers?.[0];
    const source = typeof cover === 'string' ? cover.match(/src=["']([^"']+)["']/)?.[1] : null;
    if (!source) return null;
    try {
      const filePath = fileURLToPath(source.replaceAll('&amp;', '&'));
      return await fileExists(filePath) ? pathToFileURL(filePath).toString() : null;
    } catch {
      return null;
    }
  }
  if (kind === 'thumb') {
    const filePath = await thumbnailCache.resolve(id);
    return filePath ? pathToFileURL(filePath).toString() : null;
  }
  if (kind === 'preview') {
    // High-res stand-in for originals Chromium cannot decode (PSD/TIFF/HEIC):
    // Eagle keeps a generated preview image next to the original in .info.
    try {
      const { filePath } = await itemFilePath(id);
      if (filePath) {
        // Eagle decodes HEIC itself and only stores a ~480 px thumbnail, which
        // would otherwise be the "preview" of a 24 MP photo.
        if (isHeicPath(filePath)) {
          const converted = await getHeicPreviewCache().resolve(filePath);
          if (converted) return pathToFileURL(converted).toString();
        }
        const previewPath = await findPreviewImagePath(path.dirname(filePath), path.basename(filePath));
        if (previewPath) return pathToFileURL(previewPath).toString();
      }
    } catch {}
    return resolveMediaURL('thumb', id);
  }
  const item = hub.itemCache.get(id) || await client.getItem(id);
  const library = hub.library || await client.libraryInfo();
  return (await client.fileURLForItem(item, library.path)) || resolveMediaURL('thumb', id);
}

async function itemFilePath(id) {
  const read = hub.captureItemRead();
  const library = hub.library || await client.libraryInfo();
  const item = hub.itemCache.get(id) || await client.getItem(id);
  const fileURL = await client.fileURLForItem(item, library.path);
  if (!hub.itemReadIsCurrent(read)) {
    const error = new Error('Eagle 已切换资源库，请重新选择素材');
    error.code = 'LIBRARY_CHANGED';
    throw error;
  }
  return { item, filePath: fileURL ? fileURLToPath(fileURL) : null };
}

// Whether an item id still exists in the library, from the duplicate index
// when its snapshot is current. Returns null otherwise, and local order and
// pin records are then left as they are rather than trimmed from stale data.
const liveItemIdSets = new WeakMap();
function liveItemCheck(libraryPath) {
  const records = duplicateIndex.peek(libraryPath);
  if (!records) {
    scheduleDuplicateIndexWarm(libraryPath);
    return null;
  }
  let ids = liveItemIdSets.get(records);
  if (!ids) {
    ids = new Set(records.map(record => record.metadata?.id).filter(Boolean));
    liveItemIdSets.set(records, ids);
  }
  return id => ids.has(id);
}

async function settleWithConcurrency(values, worker, concurrency = 8) {
  const results = [];
  let cursor = 0;
  const run = async () => {
    while (cursor < values.length) {
      const index = cursor++;
      try {
        results[index] = { ok: true, value: await worker(values[index]) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), values.length) }, run));
  return results;
}

function isMissingItemError(error) {
  return /素材不存在/.test(error?.message || '');
}

// Eagle leaves trashed items out of its duplicate check. The duplicate index is
// a metadata snapshot that a trash move or restore does not invalidate, so ask
// Eagle for each matched item's current state before reporting a duplicate.
async function liveDuplicateImports(duplicates, libraryPath) {
  const ids = [...new Set(duplicates.map(duplicate => duplicate.id))];
  if (!ids.length) return duplicates;
  await hub.ensureLibraryPath(libraryPath);
  const checks = await settleWithConcurrency(ids, id => client.getItem(id), 4);
  const live = new Set(ids.filter((id, index) => {
    const check = checks[index];
    if (!check.ok) return !isMissingItemError(check.error);
    return Boolean(check.value?.id) && !check.value.isDeleted;
  }));
  return duplicates.filter(duplicate => live.has(duplicate.id));
}

// The duplicate check and decision shared by desktop imports and Web uploads
// (H-08): without a choice, duplicates come back for the user to decide.
// Eagle gives files imported into a folder that folder's auto tags
// (uploadFiles, newFileFromTemplate); its path and bookmark APIs do not.
// The hub's folder tree is the one classify edits use too.
function folderAutoTags(folderId) {
  return folderId ? folderExtendTags(hub.library?.folders, folderId) : [];
}

async function importWithDuplicateDecision({ paths: filePaths, folderId, libraryPath, duplicateChoice = null, origin = 0, waitTimeoutMs = 0, ignoreDirectories = false }) {
  await hub.ensureLibraryPath(libraryPath);
  const prepared = await prepareImportPaths(filePaths, { ignoreDirectories });
  const { ignoredDirectories } = prepared;
  filePaths = prepared.paths;
  // The index is invalidated by Eagle-originated hub changes.  Keeping a
  // warm snapshot here avoids rescanning every metadata.json file before
  // each import. The check follows Eagle's own rules (getHashID fields and
  // the first 4,096,000 bytes), so large files are never read whole.
  const duplicates = await liveDuplicateImports(
    await findDuplicateImports({ paths: filePaths, libraryPath, index: duplicateIndex, includeDeleted: true }),
    libraryPath
  );
  if (!duplicateChoice && duplicates.length) return { canceled: false, needsDuplicateDecision: true, paths: filePaths, duplicates, rejected: prepared.rejected, ignoredDirectories };
  if (duplicateChoice === 'cancel') return { canceled: true };
  const duplicateByPath = new Map();
  for (const duplicate of duplicates) if (!duplicateByPath.has(duplicate.path)) duplicateByPath.set(duplicate.path, duplicate);
  const useExisting = duplicateChoice === 'use-existing';
  const existing = useExisting ? [...duplicateByPath.values()] : [];
  const importPathsToUse = useExisting ? filePaths.filter(candidate => !duplicateByPath.has(path.resolve(candidate))) : filePaths;
  const imported = importPathsToUse.length
    ? await importPaths({ paths: importPathsToUse, folderId, libraryPath, tags: folderAutoTags(folderId), ...(waitTimeoutMs ? { waitTimeoutMs } : {}) })
    : { count: 0, ready: 0, ids: [], rejected: [] };
  if (duplicateChoice === 'keep-both' && duplicates.length && imported.ids.length) {
    try {
      await hub.ensureLibraryPath(libraryPath);
      await client.request('/api/script/inject', { method: 'POST', body: {
        script: keepImportedCopiesScript({ libraryPath, ids: imported.ids })
      } });
      const ready = await waitForImportedItems(client, imported.ids, 12000, 200, () => hub.ensureLibraryPath(libraryPath));
      imported.ready = ready.length;
      if (ready.length < imported.ids.length) imported.nativeDecisionPending = true;
    } catch (error) {
      imported.nativeDecisionPending = true;
      imported.rejected.push({ code: 'DUPLICATE_DECISION_PENDING', message: error.message });
    }
  }
  if (imported.count) {
    // Imported metadata can appear on disk slightly after the API accepts
    // the request. Refresh in the background so the next import sees the
    // new records without adding this work to the current foreground path.
    duplicateIndex.markStale(libraryPath);
    scheduleDuplicateIndexWarm(libraryPath);
  }
  let existingIds = [];
  let duplicateFailed = 0;
  if (useExisting && existing.length) {
    const assignments = await settleWithConcurrency(existing, async duplicate => {
      await hub.ensureLibraryPath(libraryPath);
      const item = await client.getItem(duplicate.id).catch(error => {
        if (isMissingItemError(error)) return null;
        throw error;
      });
      if (!item?.id || item.isDeleted) throw Object.assign(new Error('重复素材已被删除'), { code: 'DUPLICATE_DELETED' });
      await hub.ensureLibraryPath(libraryPath);
      if (!folderId) return item;
      return hub.mutateSet({
        id: duplicate.id,
        field: 'folders',
        add: [folderId],
        // Eagle's 使用已有 adds the folder's auto tags when the item joins it.
        autoTags: 'joined',
        libraryPath,
        origin
      });
    }, 4);
    existingIds = assignments.flatMap((result, index) => result.ok ? [existing[index].id] : []);
    // Trashed between the duplicate prompt and this step: Eagle no longer
    // treats it as a duplicate, so import the file like a new one.
    const revived = existing.filter((_, index) => assignments[index].error?.code === 'DUPLICATE_DELETED').map(duplicate => duplicate.path);
    if (revived.length) {
      const extra = await importPaths({ paths: revived, folderId, libraryPath, tags: folderAutoTags(folderId) });
      imported.count += extra.count;
      imported.ready += extra.ready;
      imported.ids = [...imported.ids, ...extra.ids];
      imported.rejected = [...imported.rejected, ...extra.rejected];
      if (extra.count) {
        duplicateIndex.markStale(libraryPath);
        scheduleDuplicateIndexWarm(libraryPath);
      }
    }
    duplicateFailed = assignments.length - existingIds.length - revived.length;
  }
  const result = {
    ...imported,
    rejected: [...prepared.rejected, ...imported.rejected],
    count: imported.count + existingIds.length,
    ready: imported.ready + existingIds.length,
    ids: [...imported.ids, ...existingIds],
    duplicateCount: existingIds.length,
    duplicateFailed,
    ignoredDirectories
  };
  return { canceled: false, ...result };
}

// 导入本地文件夹 (P4-01) runs in two steps: the scan says how big each folder
// is so the window can ask Eagle's questions, then the run creates and
// imports what was accepted. The scanned trees stay here, keyed by a token,
// so the run only touches folders the user picked or dropped.
const folderImportPlans = new Map();
const FOLDER_IMPORT_PLAN_TTL_MS = 10 * 60 * 1000;

async function planFolderImport({ paths: candidates = [], libraryPath }) {
  await hub.ensureLibraryPath(libraryPath);
  const roots = [];
  const rejected = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const dir = path.resolve(String(candidate || ''));
    if (seen.has(dir)) continue;
    seen.add(dir);
    let stat;
    try { stat = await fsp.stat(dir); } catch (error) { rejected.push({ path: dir, message: error.message }); continue; }
    // Eagle's sidebar drop and folder dialog only take folders.
    if (!stat.isDirectory()) continue;
    if (/\.(library|pxvlibrary)$/i.test(dir) || dir.split(path.sep).some(segment => /\.library$/i.test(segment))) {
      rejected.push({ path: dir, message: '不能导入 Eagle 资源库本身或其中的文件夹' });
      continue;
    }
    roots.push(await scanFolderTree(dir));
  }
  for (const [token, plan] of folderImportPlans) if (Date.now() - plan.createdAt > FOLDER_IMPORT_PLAN_TTL_MS) folderImportPlans.delete(token);
  const token = `folder-import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  if (roots.length) folderImportPlans.set(token, { libraryPath, roots, createdAt: Date.now() });
  return {
    token: roots.length ? token : null,
    roots: roots.map(root => ({ name: root.tree.name, dir: root.tree.dir, depth: root.depth, fileCount: root.fileCount, folderCount: root.folderCount, tooLarge: root.tooLarge, needsConfirm: root.needsConfirm })),
    rejected: [...rejected, ...roots.flatMap(root => root.skipped)]
  };
}

async function runFolderImport({ token, accept = [], parentId = null, libraryPath, duplicateChoice = null, origin = 0 }) {
  const plan = folderImportPlans.get(token);
  if (!plan || plan.libraryPath !== libraryPath) throw new Error('导入已过期，请重新选择文件夹');
  await hub.ensureLibraryPath(libraryPath);
  const roots = plan.roots.filter((root, index) => accept.includes(index) && !root.tooLarge);
  if (!roots.length || duplicateChoice === 'cancel') { folderImportPlans.delete(token); return { canceled: true }; }
  if (parentId && !findFolder(await client.folderTree(), parentId)) throw new Error('目标文件夹已不存在，请刷新后重试');
  const files = roots.flatMap(root => { const all = []; (function walk(node) { all.push(...node.files); node.folders.forEach(walk); })(root.tree); return all; });
  if (!duplicateChoice) {
    const duplicates = await liveDuplicateImports(
      await findDuplicateImports({ paths: files, libraryPath, index: duplicateIndex, includeDeleted: true }), libraryPath);
    if (duplicates.length) return { canceled: false, needsDuplicateDecision: true, duplicates, total: files.length };
  }
  folderImportPlans.delete(token);
  let published = false;
  const result = await importFolderTrees({
    trees: roots.map(root => root.tree),
    parentId,
    ensureCurrent: () => hub.ensureLibraryPath(libraryPath),
    createFolder: async (name, parent) => {
      const created = await client.createFolder(name, parent);
      return created?.id || created?.folder?.id || null;
    },
    readFolders: () => client.folderTree(),
    setOrder: (parent, ids) => setFolderSiblingOrder({ client, ensureLibraryPath: value => hub.ensureLibraryPath(value), libraryPath, parent, ids }),
    importInto: async (paths, folderId) => {
      // Show the new folders before their files arrive, as Eagle does.
      if (!published) { published = true; await hub.connect({ notify: true, origin }); }
      // No duplicate of the library was found when the user was asked;
      // a later match is a file repeated inside the picked folders, kept.
      return importWithDuplicateDecision({ paths, folderId, libraryPath, duplicateChoice: duplicateChoice || 'keep-both', origin });
    }
  });
  await hub.connect({ notify: true, origin }).catch(() => {});
  broadcast('hub:query-invalidated', { reason: 'folder-import', libraryPath, origin });
  return { canceled: false, ...result };
}

async function resolveItemFiles(ids) {
  const uniqueIds = [...new Set(ids || [])].filter(Boolean);
  const results = await settleWithConcurrency(uniqueIds, itemFilePath, 8);
  return results.map((result, index) => result.ok
    ? { id: uniqueIds[index], ...result.value, error: null }
    : { id: uniqueIds[index], item: null, filePath: null, error: result.error });
}

function cachedItemFilePath(id) {
  const item = hub.itemCache.get(id);
  const libraryPath = hub.library?.path;
  if (!item || !libraryPath) return null;
  const itemFolder = path.join(libraryPath, 'images', `${item.id}.info`);
  const expected = fileInDirectory(itemFolder, `${item.name}.${item.ext}`);
  if (expected && fs.existsSync(expected)) return expected;
  try {
    const extension = `.${String(item.ext || '').toLowerCase()}`;
    const match = fs.readdirSync(itemFolder).find(name => name.toLowerCase().endsWith(extension) && !name.includes('_thumbnail'));
    return match ? path.join(itemFolder, match) : null;
  } catch {
    return null;
  }
}

async function copyItemFiles(ids) {
  const resolved = await resolveItemFiles(ids);
  const paths = resolved.map(entry => entry.filePath).filter(Boolean);
  const copied = writeClipboardFilePaths(clipboard, paths);
  if (copied.length === 1) {
    const scriptPath = app.isPackaged
      ? path.join(process.resourcesPath, 'copy-image.applescript')
      : path.join(__dirname, 'resources', 'copy-image.applescript');
    const finalized = finalizeMacImageClipboard(copied[0], scriptPath);
    if (!finalized.ok) {
      return { count: 0, missing: resolved.length - copied.length, message: finalized.message };
    }
  }
  return { count: copied.length, missing: resolved.length - copied.length };
}

// Drag icons. startDrag must run inside the renderer's drag gesture, so the
// icon has to be at hand by then. Eagle's _thumbnail.png files are often WebP,
// which nativeImage cannot read but macOS sips can; the renderer asks for the
// icon on pointerdown (item:prepare-drag-icon) and sips converts the
// thumbnail in a child process meanwhile. The original file is never decoded
// in the gesture: a 30 MB image took 135-207 ms of the main process.
function dragIconKey(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${filePath}\0${stat.size}\0${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function rememberDragIcon(cacheKey, image) {
  convertedDragIconCache.delete(cacheKey);
  convertedDragIconCache.set(cacheKey, image);
  while (convertedDragIconCache.size > 128) {
    convertedDragIconCache.delete(convertedDragIconCache.keys().next().value);
  }
  return image;
}

function cachedDragIcon(cacheKey) {
  const cached = cacheKey && convertedDragIconCache.get(cacheKey);
  return cached && !cached.isEmpty() ? rememberDragIcon(cacheKey, cached) : null;
}

function dragIconTemporaryPath(id) {
  const safeId = String(id || 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(os.tmpdir(), `eaglemv-drag-${process.pid}-${safeId}-${process.hrtime.bigint()}.png`);
}

const SIPS_DRAG_ICON_ARGS = ['-s', 'format', 'png', '-Z', '96'];

function convertedMacDragIcon(id, filePath) {
  if (process.platform !== 'darwin' || !filePath) return nativeImage.createEmpty();
  const cacheKey = dragIconKey(filePath);
  if (!cacheKey) return nativeImage.createEmpty();
  const cached = cachedDragIcon(cacheKey);
  if (cached) return cached;
  const temporaryPath = dragIconTemporaryPath(id);
  try {
    const result = spawnSync('/usr/bin/sips', [...SIPS_DRAG_ICON_ARGS, filePath, '--out', temporaryPath], {
      stdio: 'ignore',
      timeout: 1500,
      windowsHide: true
    });
    if (result.status !== 0) return nativeImage.createEmpty();
    const converted = nativeImage.createFromPath(temporaryPath);
    return converted.isEmpty() ? converted : rememberDragIcon(cacheKey, converted);
  } catch {
    return nativeImage.createEmpty();
  } finally {
    try { fs.unlinkSync(temporaryPath); } catch {}
  }
}

const preparingDragIcons = new Map();
function prepareDragIcon(id) {
  if (process.platform !== 'darwin' || typeof id !== 'string' || !id || preparingDragIcons.has(id)) return null;
  const work = (async () => {
    const thumbnail = await thumbnailCache.resolve(id).catch(() => null);
    const cacheKey = thumbnail && dragIconKey(thumbnail);
    if (!cacheKey || cachedDragIcon(cacheKey)) return;
    // A PNG or JPEG thumbnail decodes at once at drag time; only the rest need sips.
    if (!nativeImage.createFromPath(thumbnail).isEmpty()) return;
    const temporaryPath = dragIconTemporaryPath(id);
    try {
      await new Promise(resolve => {
        const child = spawn('/usr/bin/sips', [...SIPS_DRAG_ICON_ARGS, thumbnail, '--out', temporaryPath], { stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => child.kill(), 3000);
        child.on('error', resolve);
        child.on('exit', () => { clearTimeout(timer); resolve(); });
      });
      const converted = nativeImage.createFromPath(temporaryPath);
      if (!converted.isEmpty()) rememberDragIcon(cacheKey, converted);
    } finally {
      fs.promises.unlink(temporaryPath).catch(() => {});
    }
  })().catch(() => {}).finally(() => preparingDragIcons.delete(id));
  preparingDragIcons.set(id, work);
  return work;
}

function dragIcon(id) {
  const thumbnail = thumbnailCache.get(id);
  if (thumbnail) {
    const prepared = cachedDragIcon(dragIconKey(thumbnail));
    if (prepared) return prepared;
    const image = nativeImage.createFromPath(thumbnail);
    if (!image.isEmpty()) return image.resize({ width: 96, height: 96, quality: 'good' });
    // Not prepared in time: sips on the small thumbnail only.
    const converted = convertedMacDragIcon(id, thumbnail);
    if (!converted.isEmpty()) return converted;
  }
  const fallback = nativeImage.createFromPath(path.join(__dirname, 'src', 'brand-icon.png'));
  return fallback.isEmpty() ? nativeImage.createEmpty() : fallback.resize({ width: 96, height: 96, quality: 'good' });
}

async function readTrashItems(libraryPath) {
  await hub.ensureLibraryPath(libraryPath);
  return trashScans.read(libraryPath);
}

function filterTrashItems(items, query = {}) {
  let filtered = items;
  const keyword = query.search?.trim().toLocaleLowerCase('zh-CN');
  if (keyword) {
    const words = keyword.split(/\s+/).filter(Boolean);
    filtered = filtered.filter(item => words.every(word => `${item.name || ''} ${(item.tags || []).join(' ')} ${item.annotation || ''}`.toLocaleLowerCase('zh-CN').includes(word)));
  }
  // Every panel filter applies here too, through the same table as the
  // other views; the keyword search above and the folder context do not.
  const filters = { ...querySpec.createQuery(query), search: '', folderId: null, smartFolderId: null };
  return filtered.filter(item => querySpec.matchesConstraints({ ...item, isDeleted: false }, filters));
}

// One web address into Eagle: an image is downloaded, anything else becomes
// a bookmark. `image` marks an address taken from a dragged <img>: like Eagle,
// it is downloaded unless the server says it is a page, even when HEAD fails
// (hotlink-protected images often refuse it).
async function importURLItem({ url: value, folderId, libraryPath, image = false, reason = 'clipboard-url' }) {
  const url = normalizeClipboardURL(value);
  if (!url) throw new Error('只能添加 http 或 https 网址');
  await hub.ensureLibraryPath(libraryPath);
  // Ask for the type with a time limit; a server that refuses HEAD gets a GET
  // whose body is dropped, and a missing page is not added at all (E-16).
  let contentType = '';
  try {
    let response = await net.fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    if (response.status === 405 || response.status === 501) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        response = await net.fetch(url, { method: 'GET', signal: controller.signal });
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    }
    if (!response.ok) throw new Error(`网址返回 ${response.status}`);
    contentType = response.headers.get('content-type') || '';
  } catch (error) {
    if (!image) throw new Error(`无法读取网址：${error.name === 'TimeoutError' ? '超时' : error.message}`);
  }
  const kind = image && !/html/i.test(contentType) ? 'image' : clipboardURLKind(contentType);
  const result = kind === 'image'
    ? await client.addSiteAsset({ url, name: path.basename(new URL(url).pathname) || undefined, website: url }, folderId)
    // An image address goes through Eagle's own URL import, which adds the
    // folder's auto tags itself; the bookmark API does not.
    : await client.addBookmark({ url, tags: folderAutoTags(folderId) }, folderId);
  broadcast('hub:query-invalidated', { reason, libraryPath });
  return { count: 1, ready: 0, ids: result?.id ? [result.id] : [], rejected: [], source: 'url', url, kind };
}

async function importClipboard({ folderId, libraryPath, clipboardText = '' }, importWithDecision) {
  const filePaths = clipboardFilePaths(clipboard);
  if (filePaths.length) return { ...(await importWithDecision({ paths: filePaths, folderId, libraryPath })), source: 'files' };

  const image = clipboard.readImage();
  if (image.isEmpty()) {
    const url = normalizeClipboardURL(clipboardText || clipboard.readText());
    if (!url) return { count: 0, ready: 0, rejected: [], source: 'empty' };
    return importURLItem({ url, folderId, libraryPath });
  }
  const temporaryDir = path.join(app.getPath('temp'), 'Eagle MultiView Paste');
  await fsp.mkdir(temporaryDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const temporaryPath = path.join(temporaryDir, `粘贴的图像-${stamp}.png`);
  await fsp.writeFile(temporaryPath, image.toPNG());
  try {
    const result = await importWithDecision({ paths: [temporaryPath], folderId, libraryPath });
    setTimeout(() => fsp.unlink(temporaryPath).catch(() => {}), result.needsDuplicateDecision ? 24 * 60 * 60 * 1000 : result.ready ? 15000 : 5 * 60 * 1000).unref?.();
    return { ...result, source: 'image' };
  } catch (error) {
    setTimeout(() => fsp.unlink(temporaryPath).catch(() => {}), 5 * 60 * 1000);
    throw error;
  }
}

const SHORTCUT_CLIPBOARD_TEXT_FORMATS = new Set([
  'text/plain', 'public.utf8-plain-text', 'public.utf16-plain-text', 'public.utf16-external-plain-text',
  'public.plain-text', 'NSStringPboardType', 'TEXT', 'STRING', 'UTF8_STRING'
]);

function readFolderShortcutClipboard() {
  const marker = clipboard.readText();
  if (!isClipboardMarker(marker) || clipboardFilePaths(clipboard).length || !clipboard.readImage().isEmpty()
    || !clipboard.availableFormats().every(type => SHORTCUT_CLIPBOARD_TEXT_FORMATS.has(type))) return null;
  return clipboard.readText() === marker ? marker : null;
}

// A picture dragged out of a web page as a data: address (D-08). Eagle's
// drop hands it to uploadUrl, which decodes the base64 into a file; here it
// becomes a temporary file imported like a pasted image, so the duplicate
// check and the folder's auto tags apply.
const DATA_URL_IMAGE_TYPES = { png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', bmp: 'bmp', 'svg+xml': 'svg', avif: 'avif', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' };
const DATA_URL_MAX_BYTES = 64 * 1024 * 1024;
function decodeImageDataURL(value) {
  const match = /^data:image\/([a-z0-9.+-]+)((?:;[^,;]*)*?)(;base64)?,(.*)$/is.exec(String(value || ''));
  const ext = match && DATA_URL_IMAGE_TYPES[match[1].toLowerCase()];
  if (!ext) throw new Error('只能添加网页里的图片');
  const body = match[4];
  if (body.length > DATA_URL_MAX_BYTES * 1.4) throw new Error('图片过大，请先存到本地再拖入');
  const bytes = match[3] ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8');
  if (!bytes.length) throw new Error('图片内容为空');
  return { ext, bytes };
}

async function importDataURLItem({ url, folderId, libraryPath }, importWithDecision) {
  const { ext, bytes } = decodeImageDataURL(url);
  const temporaryDir = path.join(app.getPath('temp'), 'Eagle MultiView Paste');
  await fsp.mkdir(temporaryDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const temporaryPath = path.join(temporaryDir, `网页图片-${stamp}.${ext}`);
  await fsp.writeFile(temporaryPath, bytes);
  try {
    const result = await importWithDecision({ paths: [temporaryPath], folderId, libraryPath });
    setTimeout(() => fsp.unlink(temporaryPath).catch(() => {}), result.needsDuplicateDecision ? 24 * 60 * 60 * 1000 : result.ready ? 15000 : 5 * 60 * 1000).unref?.();
    return { ...result, source: 'data-url' };
  } catch (error) {
    setTimeout(() => fsp.unlink(temporaryPath).catch(() => {}), 5 * 60 * 1000);
    throw error;
  }
}

async function installProtocol() {
  protocol.handle('eaglemv', async request => {
    try {
      const url = new URL(request.url);
      const id = decodeURIComponent(url.pathname.replace(/^\//, ''));
      const fileURL = await resolveMediaURL(url.hostname, id);
      if (!fileURL) {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" rx="24" fill="#0b0d11"/><path d="M112 76h58l38 38v110H112z" fill="#242832"/><path d="M170 76v40h38" fill="none" stroke="#59606d" stroke-width="8"/><text x="160" y="178" text-anchor="middle" fill="#7e8590" font-family="sans-serif" font-size="22">FILE</text></svg>', { headers: { 'Content-Type': 'image/svg+xml' } });
      }
      const range = request.headers.get('Range');
      const response = await net.fetch(fileURL, range ? { headers: { Range: range } } : undefined);
      // file:// responses carry no Content-Type and no CORS headers. Images
      // and media survive on sniffing, but Chromium's PDF viewer and fetch()
      // callers are blocked by ORB/CORS without them.
      const headers = new Headers(response.headers);
      const mime = mimeForPath(fileURL.pathname || fileURL);
      if (mime) headers.set('Content-Type', mime);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Accept-Ranges', 'bytes');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (error) {
      return new Response(error.message || 'Media error', { status: 500 });
    }
  });
}

// Every renderer-facing operation registers here once and is served over both
// transports: ipcMain for Electron windows and POST /rpc for web clients.
// Channels in HOST_ONLY_CHANNELS depend on host dialogs, the host clipboard,
// the shell, or window chrome; the web shim implements them locally or hides
// the entry points via its capabilities table, and the web RPC rejects them.
const HOST_ONLY_CHANNELS = new Set([
  'item:thumbnail-file', 'item:thumbnail-clipboard',
  'item:set-custom-thumbnail', 'items:import', 'items:import-clipboard', 'items:import-url',
  'items:import-folders:plan', 'items:import-folders:run',
  'item:show-in-finder', 'item:open-default', 'items:export', 'items:open-other',
  'items:share', 'clipboard:write-files', 'clipboard:write-text', 'shell:open-external',
  'folder-shortcuts:clipboard-copy', 'folder-shortcuts:clipboard-read', 'folder-shortcuts:clipboard-paste',
  'item:start-drag', 'item:prepare-drag-icon', 'item:cancel-drag', 'window:new', 'window:initial-state',
  'window:focus', 'window:is-fullscreen', 'window:confirm-close', 'window:cancel-close',
  'window:defer-close',
  'item:file-url', 'web-access:get', 'web-access:set', 'web-access:reset-key', 'menu:state'
]);
const rpcRegistry = new Map();

const MAIN_PAGE_URL = pathToFileURL(path.join(__dirname, 'src', 'index.html')).href;

function isMainPageURL(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    url.search = '';
    return url.href === MAIN_PAGE_URL;
  } catch {
    return false;
  }
}

// Only the app page's own top frame may use the bridge; anything that got
// navigated into a window (or a subframe) is refused.
function isTrustedSender(event) {
  try {
    const frame = event.senderFrame;
    return Boolean(frame && !frame.parent && isMainPageURL(frame.url));
  } catch {
    // A frame that was disposed mid-call can no longer be trusted.
    return false;
  }
}

function handleRPC(channel, handler) {
  rpcRegistry.set(channel, handler);
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('拒绝来自非应用页面的请求');
    return handler(event, ...args);
  });
}

function onRPC(channel, handler) {
  rpcRegistry.set(channel, handler);
  ipcMain.on(channel, (event, ...args) => {
    if (!isTrustedSender(event)) return;
    return handler(event, ...args);
  });
}

async function invokeWebRPC(method, args, sender) {
  const handler = rpcRegistry.get(method);
  if (!handler || HOST_ONLY_CHANNELS.has(method)) {
    throw new Error(`此操作仅桌面版支持（${method}）`);
  }
  return handler({ sender }, ...(Array.isArray(args) ? args : []));
}

function setupIPC() {
  const discovery = createSiteImportService();
  const siteSessions = new SiteImportSessions({
    discover: options => discovery.discover(options),
    ensureLibraryPath: value => hub.ensureLibraryPath(value),
    ensureDestination: async ({ libraryPath, folderId }) => {
      await hub.ensureLibraryPath(libraryPath);
      if (folderId) {
        const contains = folders => (folders || []).some(folder => folder.id === folderId || contains(folder.children));
        if (!contains(await client.folderTree())) throw new Error('目标文件夹已不存在，请重新识别并选择目标');
      }
      await hub.ensureLibraryPath(libraryPath);
    },
    addAsset: ({ asset, folderId }) => client.addSiteAsset(asset, folderId),
    refresh: async ({ libraryPath }) => {
      await hub.ensureLibraryPath(libraryPath);
      await hub.connect({ notify: true });
      broadcast('hub:query-invalidated', { reason: 'site-import', libraryPath });
    }
  });
  handleRPC('site:start', (event, payload) => siteSessions.start({ ...payload, owner: event.sender.id }));
  handleRPC('site:next', (event, payload) => siteSessions.next({ ...payload, owner: event.sender.id }));
  handleRPC('site:retry', (event, payload) => siteSessions.retry({ ...payload, owner: event.sender.id }));
  handleRPC('site:cancel', (event, payload) => siteSessions.cancel({ ...payload, owner: event.sender.id }));
  handleRPC('site:import', (event, payload) => siteSessions.importSelected({ ...payload, owner: event.sender.id }));
  const thumbnailOperations = new ThumbnailOperations({
    client, ensureLibraryPath: value => hub.ensureLibraryPath(value),
    enqueue: (id, operation) => hub.enqueue(id, operation),
    invalidateThumbnail: id => thumbnailCache.delete(id),
    publishItemMutation: (item, context) => hub.publishItemMutation(item, context)
  });
  const thumbnailTasks = new Map();
  const thumbnailTask = handler => async (event, payload = {}) => {
    if (payload.requestId !== undefined && (typeof payload.requestId !== 'string' || !payload.requestId || payload.requestId.length > 200)) throw new Error('缩略图任务身份无效');
    const key = payload.requestId ? `${event.sender.id}:${payload.requestId}` : Symbol();
    if (thumbnailTasks.has(key) || thumbnailTasks.size >= 30) throw new Error('缩略图任务正在执行，请等待后再操作');
    const controller = new AbortController();
    thumbnailTasks.set(key, controller);
    try { return await handler(event, { ...payload, signal: controller.signal }); }
    finally { thumbnailTasks.delete(key); }
  };
  handleRPC('item:thumbnail-cancel', (event, { requestId } = {}) => {
    const controller = thumbnailTasks.get(`${event.sender.id}:${requestId}`);
    controller?.abort();
    return { canceled: Boolean(controller) };
  });
  const runThumbnails = async (event, payload) => {
    const result = await thumbnailOperations.run({ ...payload, origin: event.sender.id });
    const invalidate = () => {
      if (EagleClient.normalizeLibraryPath(hub.library?.path) !== EagleClient.normalizeLibraryPath(payload.libraryPath)) return;
      for (const outcome of result.outcomes) thumbnailCache.delete(outcome.id);
      broadcast('hub:query-invalidated', { reason: 'thumbnail', libraryPath: payload.libraryPath, thumbnailRevision: Date.now(), thumbnailIds: result.outcomes.map(outcome => outcome.id) });
    };
    invalidate();
    if (result.counts.accepted || result.counts.unknown) {
      // The HTTP refresh receipt is not a completion event. Repaint later,
      // without replaying the write or claiming generation has completed.
      for (const delay of [1800, 6000, 12000]) setTimeout(invalidate, delay).unref?.();
    }
    return result;
  };
  const runThumbnailImage = async (event, payload, image) => {
    if (!image || image.isEmpty()) throw new Error('请选择有效图片，或先复制图片到当前设备剪贴板');
    const size = image.getSize();
    if (size.width * size.height > 32000000) throw new Error('缩略图图片超过 3200 万像素');
    const bytes = image.toPNG();
    if (bytes.length > 5 * 1024 * 1024) throw new Error('缩略图图片超过 5 MB，请选择较小图片');
    await hub.ensureLibraryPath(payload.libraryPath);
    const root = path.join(app.getPath('userData'), 'temp', 'thumbnails');
    await fsp.mkdir(root, { recursive: true });
    const dir = await fsp.mkdtemp(path.join(root, 'image-'));
    const filePath = path.join(dir, 'thumbnail.png');
    await fsp.writeFile(filePath, bytes, { mode: 0o600 });
    try { return await runThumbnails(event, { ...payload, filePath }); }
    finally { setTimeout(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}), 60000).unref?.(); }
  };
  handleRPC('item:thumbnail-operation', thumbnailTask((event, payload) => {
    const { operation, ids, libraryPath, imageData, signal } = payload;
    if (operation === 'refresh') return runThumbnails(event, { operation, ids, libraryPath, signal });
    if (!['file', 'clipboard'].includes(operation) || typeof imageData !== 'string'
      || imageData.length > 7 * 1024 * 1024 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(imageData)) {
      throw new Error('此操作需要当前设备明确选择的图片；取消自定义尚无受支持接口');
    }
    return runThumbnailImage(event, { operation, ids, libraryPath, signal }, nativeImage.createFromDataURL(imageData));
  }));
  handleRPC('item:thumbnail-clipboard', thumbnailTask((event, payload) =>
    runThumbnailImage(event, { ids: payload.ids, libraryPath: payload.libraryPath, signal: payload.signal, operation: 'clipboard' }, clipboard.readImage())));
  handleRPC('item:thumbnail-file', thumbnailTask(async (event, payload) => {
    const chooser = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: '选择自定义缩略图', buttonLabel: '使用缩略图', properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff'] }]
    });
    if (chooser.canceled || !chooser.filePaths[0]) return { canceled: true };
    return runThumbnailImage(event, { ids: payload.ids, libraryPath: payload.libraryPath, signal: payload.signal, operation: 'file' }, nativeImage.createFromPath(chooser.filePaths[0]));
  }));
  onRPC('log:renderer-error', (event, entry) => {
    getErrorLog().write({
      level: entry?.level === 'warn' ? 'warn' : 'error',
      source: `renderer#${event.sender.id}`,
      message: entry?.message,
      detail: entry?.detail
    });
  });
  handleRPC('hub:connect', async () => {
    const result = await hub.connect();
    await hydrateSupplementalItems(result.library?.path);
    duplicateIndex.warm(result.library?.path).catch(() => {});
    return result && { ...result, library: clientLibrary(result.library) };
  });
  handleRPC('hub:identity', event => event.sender.id);
  handleRPC('library:history', async () => {
    const paths = await client.listLibraryHistory();
    return paths.map(libraryPath => ({
      path: libraryPath,
      name: path.basename(libraryPath).replace(/\.library$/i, ''),
      exists: fs.existsSync(libraryPath)
    }));
  });
  handleRPC('library:switch', async (_event, payload = {}) => {
    const libraryPath = EagleClient.normalizeLibraryPath(payload.libraryPath);
    if (!libraryPath) throw new Error('缺少资源库路径');
    if (EagleClient.normalizeLibraryPath(hub.library?.path) === libraryPath) return { switched: false, library: clientLibrary(hub.library) };
    hub.beginLibrarySwitch();
    try {
      await client.switchLibrary(libraryPath);
      if (!await client.waitForLibrary(libraryPath)) {
        throw new Error('Eagle 未能在预期时间内完成切换，请稍后重试');
      }
      // connect() sees the path change and emits library-changed, which the hub
      // listener broadcasts to every window and uses to refresh caches and
      // supplemental items — the same flow as an Eagle-side switch.
      const result = await hub.connect();
      return { switched: true, library: clientLibrary(result.library) };
    } finally {
      hub.endLibrarySwitch();
    }
  });
  handleRPC('hub:query', (_event, query) => hub.query(query));
  handleRPC('hub:view-stats', (_event, query) => hub.viewStats(query));
  handleRPC('hub:view-facets', (_event, query) => hub.viewFacets(query));
  handleRPC('hub:view-ids', async (_event, { libraryPath, trash = false, ...query } = {}) => {
    if (trash) return filterTrashItems(await readTrashItems(libraryPath), query).map(item => item.id);
    return hub.viewIds({ ...query, libraryPath });
  });
  handleRPC('hub:selection-summary', async (_event, { ids, libraryPath, trash = false } = {}) => {
    const list = Array.isArray(ids) ? ids : [];
    // item/get leaves trashed items out, so the trash reads its own scan.
    if (trash) {
      const wanted = new Set(list);
      return paneState.selectionSummary((await readTrashItems(libraryPath)).filter(item => wanted.has(item.id)));
    }
    await hub.ensureLibraryPath(libraryPath);
    return client.selectionSummary(list);
  });
  handleRPC('hub:locate-item', (_event, { query, id } = {}) => hub.locateItem(query || {}, id));
  handleRPC('hub:recent-folders', () => readRecentFolders());
  handleRPC('hub:trash-items', async (_event, { libraryPath, ...query }) => {
    try {
      const filtered = filterTrashItems(await readTrashItems(libraryPath), query);
      const offset = Math.max(0, Number(query.offset) || 0);
      const limit = Math.min(500, Math.max(1, Number(query.limit) || 160));
      const data = filtered.slice(offset, offset + limit);
      return { data, total: filtered.length, nextOffset: offset + data.length, hasMore: offset + data.length < filtered.length };
    } catch (error) {
      if (!['TRASH_SCAN_TIMEOUT', 'TRASH_SCAN_INVALIDATED'].includes(error.code)) throw error;
      return {
        data: [],
        total: 0,
        nextOffset: 0,
        hasMore: false,
        error: { code: error.code, message: error.message }
      };
    }
  });
  handleRPC('hub:get-item', (_event, id) => client.getItem(id));
  const refreshItemAfterCommentMutation = async (event, payload, operation, reason) => {
    const { id, libraryPath } = payload || {};
    if (!id) throw new Error('缺少素材 ID');
    await hub.ensureLibraryPath(libraryPath);
    hub.markItemWrite(id);
    const result = await operation(id);
    await hub.ensureLibraryPath(libraryPath);
    const item = await client.getItem(id);
    await hub.ensureLibraryPath(libraryPath);
    hub.publishItemMutation(item, { libraryPath, origin: event.sender.id, reason });
    return result;
  };
  handleRPC('item:comments', async (_event, { id, libraryPath }) => {
    await hub.ensureLibraryPath(libraryPath);
    return client.getComments(id);
  });
  handleRPC('item:add-comment', (event, payload) => {
    const { id, libraryPath, ...comment } = payload || {};
    return refreshItemAfterCommentMutation(event, { id, libraryPath }, itemId => client.addComment(itemId, comment), 'comment-add');
  });
  handleRPC('item:update-comment', (event, payload) =>
    refreshItemAfterCommentMutation(event, payload, (id) => client.updateComment(id, payload.commentId, payload.patch || {}), 'comment-update'));
  // The removed comment is kept for Eagle's 撤销 (P3-05, 4 s + 5 s).
  const removedComments = new Map();
  handleRPC('item:remove-comment', async (event, payload) => {
    await hub.ensureLibraryPath(payload?.libraryPath);
    const before = await client.getComments(payload?.id).catch(() => []);
    const index = before.findIndex(comment => comment?.id === payload?.commentId);
    await refreshItemAfterCommentMutation(event, payload, (id) => client.removeComment(id, payload.commentId), 'comment-remove');
    for (const [token, entry] of removedComments) if (Date.now() - entry.at > 60000) removedComments.delete(token);
    if (index < 0) return { ok: true, undoToken: null };
    const undoToken = `comment-undo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    removedComments.set(undoToken, { libraryPath: payload.libraryPath, id: payload.id, comment: before[index], index, at: Date.now() });
    return { ok: true, undoToken };
  });
  handleRPC('item:restore-comment', async (event, { libraryPath, undoToken } = {}) => {
    const entry = removedComments.get(undoToken);
    if (!entry || entry.libraryPath !== libraryPath) throw new Error('撤销已失效，标注仍是删除状态');
    removedComments.delete(undoToken);
    return refreshItemAfterCommentMutation(event, { id: entry.id, libraryPath }, async id => {
      await client.request('/api/script/inject', { method: 'POST', body: {
        script: commentRestoreScript({ libraryPath, id, comment: entry.comment, index: entry.index })
      } });
      for (let attempt = 0; attempt < 20; attempt++) {
        await hub.ensureLibraryPath(libraryPath);
        if ((await client.getComments(id)).some(comment => comment?.id === entry.comment.id)) return { ok: true };
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Eagle 没有恢复这条标注');
    }, 'comment-restore');
  });
  handleRPC('item:set-custom-thumbnail', async (event, payload) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const { id, libraryPath } = payload || {};
    if (!id) throw new Error('缺少素材 ID');
    // The file always comes from the host's own picker; the renderer never
    // names a path for Eagle to read.
    let filePath = null;
    {
      const chooser = await dialog.showOpenDialog(parent, {
        title: '选择自定义缩略图',
        buttonLabel: '使用缩略图',
        properties: ['openFile'],
        filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff'] }]
      });
      if (chooser.canceled || !chooser.filePaths[0]) return { canceled: true };
      filePath = chooser.filePaths[0];
    }
    await hub.ensureLibraryPath(libraryPath);
    hub.markItemWrite(id);
    const result = await client.setCustomThumbnail(id, filePath, payload.width, payload.height);
    if (result !== true) throw new Error('Eagle 尚未确认缩略图生成结果，请先刷新核对，不要重复提交');
    thumbnailCache.delete(id);
    await hub.ensureLibraryPath(libraryPath);
    const item = await client.getItem(id);
    await hub.ensureLibraryPath(libraryPath);
    hub.publishItemMutation(item, { libraryPath, origin: event.sender.id, reason: 'custom-thumbnail' });
    return { canceled: false, result, item };
  });
  handleRPC('hub:tags', async () => {
    const libraryPath = hub.library?.path || null;
    return tagTally.merge(libraryPath, await client.listTags());
  });
  handleRPC('hub:tag-groups', () => client.listTagGroups());
  handleRPC('hub:starred-tags', () => client.listStarredTags());
  const refreshLibraryAfterMutation = async (event, libraryPath, operation, reason) => {
    hub.beginSnapshotWrite();
    try {
      await hub.ensureLibraryPath(libraryPath);
      const result = await operation();
      await hub.connect({ notify: true, origin: event.sender.id });
      broadcast('hub:query-invalidated', { reason, libraryPath });
      return result;
    } finally { hub.endSnapshotWrite(); }
  };
  handleRPC('smart-folder:create', (event, { libraryPath, ...payload }) =>
    refreshLibraryAfterMutation(event, libraryPath, () => client.createSmartFolder(payload), 'smart-folder-create'));
  handleRPC('smart-folder:update', (event, { libraryPath, id, patch }) =>
    refreshLibraryAfterMutation(event, libraryPath, () => client.updateSmartFolder(id, patch), 'smart-folder-update'));
  // The removed smart folder is kept for 12 s, as long as Eagle's notice
  // can undo it (P3-05); smart-folder:restore puts it back.
  const removedSmartFolders = new Map();
  handleRPC('smart-folder:remove', async (event, { libraryPath, id }) => {
    await hub.ensureLibraryPath(libraryPath);
    const location = locateSmartFolder(await client.listSmartFolders().catch(() => []), id);
    await refreshLibraryAfterMutation(event, libraryPath, () => client.removeSmartFolder(id), 'smart-folder-remove');
    for (const [token, entry] of removedSmartFolders) if (Date.now() - entry.at > 60000) removedSmartFolders.delete(token);
    if (!location) return { ok: true, undoToken: null };
    const undoToken = `smart-undo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    removedSmartFolders.set(undoToken, { libraryPath, ...location, at: Date.now() });
    return { ok: true, undoToken };
  });
  handleRPC('smart-folder:restore', async (event, { libraryPath, undoToken }) => {
    const entry = removedSmartFolders.get(undoToken);
    if (!entry || entry.libraryPath !== libraryPath) throw new Error('撤销已失效，智能文件夹仍是删除状态');
    removedSmartFolders.delete(undoToken);
    return refreshLibraryAfterMutation(event, libraryPath, async () => {
      await client.request('/api/script/inject', { method: 'POST', body: {
        script: smartFolderRestoreScript({ libraryPath, folder: entry.folder, parentId: entry.parentId, index: entry.index })
      } });
      for (let attempt = 0; attempt < 20; attempt++) {
        await hub.ensureLibraryPath(libraryPath);
        if (locateSmartFolder(await client.listSmartFolders(), entry.folder.id)) return { ok: true, id: entry.folder.id };
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Eagle 没有恢复这个智能文件夹');
    }, 'smart-folder-restore');
  });
  handleRPC('tag-colors:get', (_event, { libraryPath }) => getTagColors(libraryPath));
  handleRPC('tag-colors:set', async (event, { libraryPath, tag, color }) => {
    await hub.ensureLibraryPath(libraryPath);
    const colors = await setTagColor(libraryPath, tag, color);
    broadcast('tag-data:changed', { libraryPath, origin: event.sender.id, reason: 'tag-color', colors });
    return colors;
  });
  const mutateTagData = async (event, libraryPath, operation, reason) => {
    await hub.ensureLibraryPath(libraryPath);
    const result = await operation();
    broadcast('tag-data:changed', { libraryPath, origin: event.sender.id, reason });
    broadcast('hub:query-invalidated', { reason });
    return result;
  };
  handleRPC('tag:rename', (event, { libraryPath, originalName, name }) =>
    mutateTagData(event, libraryPath, () => client.renameTag(originalName, name), 'tag-rename'));
  handleRPC('tag:merge', (event, { libraryPath, source, target }) =>
    mutateTagData(event, libraryPath, () => client.mergeTag(source, target), 'tag-merge'));
  handleRPC('tag-group:create', (event, { libraryPath, name }) =>
    mutateTagData(event, libraryPath, () => client.createTagGroup(name), 'tag-group-create'));
  handleRPC('tag-group:update', (event, { libraryPath, id, patch }) =>
    mutateTagData(event, libraryPath, () => client.updateTagGroup(id, patch), 'tag-group-update'));
  handleRPC('tag-group:remove', (event, { libraryPath, id }) =>
    mutateTagData(event, libraryPath, () => client.removeTagGroup(id), 'tag-group-remove'));
  handleRPC('tag-group:add-tags', (event, { libraryPath, groupId, tags }) =>
    mutateTagData(event, libraryPath, () => client.addTagsToGroup(groupId, tags), 'tag-group-add-tags'));
  handleRPC('tag-group:remove-tags', (event, { libraryPath, groupId, tags }) =>
    mutateTagData(event, libraryPath, () => client.removeTagsFromGroup(groupId, tags), 'tag-group-remove-tags'));
  handleRPC('hub:mutate', (event, mutation) => hub.mutate({ ...mutation, origin: event.sender.id }));
  handleRPC('hub:mutate-set', (event, mutation) => hub.mutateSet({ ...mutation, origin: event.sender.id }));
  handleRPC('hub:mutate-set-batch', (event, mutation) => hub.mutateSetBatch({ ...mutation, origin: event.sender.id }));
  handleRPC('folder:mutate', (event, mutation) => hub.mutateFolder({ ...mutation, origin: event.sender.id }));
  handleRPC('folder:update-properties', (event, mutation) => hub.updateFolderProperties({ ...mutation, origin: event.sender.id }));
  // The confirmed Eagle tree now owns these sibling lists. Remove older local
  // overlays so every window displays the confirmed placement.
  const resetFolderOrderOverlays = async (libraryPath, parentIds, message) => {
    manualOrderStore ||= new ManualOrderStore(path.join(app.getPath('userData'), 'state', 'manual-order.json'));
    for (const parentId of new Set(parentIds)) {
      const scope = parentId === null ? 'root' : `folder:${parentId}`;
      const orders = await manualOrderStore.get(libraryPath);
      const order = orders[JSON.stringify([scope, 'folders'])];
      if (!order?.ids.length) continue;
      const reset = await manualOrderStore.move({ libraryPath, scope, kind: 'folders', reset: true, revision: order.revision });
      if (!reset.ok) throw new Error(message);
      broadcast('manual-order:changed', { libraryPath, scope, kind: 'folders', orders: { [orderKey(scope, 'folders')]: reset.order } });
    }
  };
  handleRPC('folder:move', async (event, mutation) => {
    const result = await hub.moveFolder({ ...mutation, origin: event.sender.id });
    if (result.ok && !result.noop) {
      await resetFolderOrderOverlays(mutation.libraryPath, [mutation.baseParentId, mutation.parentId],
        '文件夹已移动，但其他窗口正在排序；请刷新核对，不要重复移动');
    }
    return result;
  });
  // Several selected folders dropped together (Eagle's moveFoldersToFolder /
  // moveFoldersAsSibling): one batch, one confirmation, one broadcast.
  handleRPC('folder:move-batch', async (event, mutation) => {
    const result = await hub.moveFolders({ ...mutation, origin: event.sender.id });
    if (result.ok && !result.noop) {
      await resetFolderOrderOverlays(mutation.libraryPath, [...new Set([...mutation.baseParentIds, mutation.parentId])],
        '文件夹已移动，但其他窗口正在排序；请刷新核对，不要重复移动');
    }
    return result;
  });
  handleRPC('folder:remove', (event, mutation) => hub.removeFolder({ ...mutation, origin: event.sender.id }));
  handleRPC('folder:restore-removed', (event, data) => hub.restoreRemovedFolder({ ...data, origin: event.sender.id }));
  handleRPC('folder:copy-plan', (_event, request) => planFolderCopy(request));
  handleRPC('folder:copy', async (event, mutation) => {
    const result = await enqueueCreation(`folder-copy:${path.resolve(mutation.libraryPath)}:${mutation.sourceId}:${mutation.parentId || 'root'}`,
      () => copyFolderTree({ ...mutation, origin: event.sender.id }));
    broadcast('hub:query-invalidated', { reason: 'folder-copy', libraryPath: mutation.libraryPath, origin: event.sender.id });
    if (result?.placed) {
      await resetFolderOrderOverlays(mutation.libraryPath, [mutation.parentId ?? null],
        '文件夹已复制，但其他窗口正在排序；请刷新核对，不要重复复制');
    }
    return result;
  });
  onRPC('folder:used', (event, payload = {}) => {
    broadcast('folder:used', {
      folderId: payload.folderId || null,
      libraryPath: payload.libraryPath || null,
      origin: event.sender.id
    });
  });
  handleRPC('hub:watch-items', (event, ids) => {
    hub.setWatchedIds(event.sender.id, ids);
    return true;
  });
  handleRPC('window:new', (_event, initialState = null) => {
    createWindow(initialState);
    return true;
  });
  handleRPC('window:eagle-state', () => resolveEagleWindowState(client));
  handleRPC('window:initial-state', event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const initialState = window?.__initialState || null;
    if (window) window.__initialState = null;
    return initialState;
  });
  handleRPC('window:focus', event => {
    return focusBrowserWindow(BrowserWindow.fromWebContents(event.sender));
  });
  handleRPC('window:is-fullscreen', event => {
    return Boolean(BrowserWindow.fromWebContents(event.sender)?.isFullScreen());
  });
  // The renderer answered a close request and is finishing saves or asking
  // the user; the request stays pending and the quit stays armed.
  onRPC('window:defer-close', event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && !window.isDestroyed()) clearCloseWatchdog(window);
  });
  onRPC('window:confirm-close', event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    clearCloseWatchdog(window);
    window.__closePromptPending = false;
    window.__allowClose = true;
    window.close();
    if (quitting) setImmediate(() => app.quit());
  });
  onRPC('window:cancel-close', event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && !window.isDestroyed()) {
      clearCloseWatchdog(window);
      window.__closePromptPending = false;
    }
    cancelPendingQuit();
  });
  handleRPC('folder:create', (event, { name = '未命名文件夹', parent, libraryPath }) => {
    const requestedName = normalizeEagleFolderName(name);
    const libraryKey = path.resolve(libraryPath);
    return enqueueCreation(`folder:${libraryKey}:${parent || 'root'}`, async () => {
      await hub.ensureLibraryPath(libraryPath);
      const folders = await client.folderTree();
      const ancestors = parent ? indexedFolderPath(folders, parent) : [];
      if (parent && (!ancestors.length || ancestors.some(folder => folder.password))) {
        throw new Error('目标文件夹已不存在或已加密，请刷新后重试');
      }
      const availableName = nextAvailableName(requestedName, siblingFolders(folders, parent));
      const apiResult = await refreshLibraryAfterMutation(event, libraryPath, () => client.createFolder(availableName, parent), 'folder-create');
      const createdFolder = siblingFolders(hub.library?.path === libraryPath ? hub.library.folders : [], parent).find(folder =>
        String(folder?.name || '').trim().toLocaleLowerCase('zh-CN') === availableName.toLocaleLowerCase('zh-CN'));
      const createdId = apiResult?.id || createdFolder?.id || null;
      let orderWarning = null;
      try {
        const siblings = siblingFolders(await client.folderTree(), parent);
        const ordered = await moveCreatedFolderToFront({ client, ensureLibraryPath: value => hub.ensureLibraryPath(value),
          libraryPath, parent, id: createdId, siblings });
        if (!ordered) orderWarning = '文件夹已创建，但 Eagle 未确认顶部排序，请刷新后核对';
        if (ordered) await alignCreatedLocalOrder(libraryPath, parent, createdId, siblings);
        await hub.connect({ notify: true, origin: event.sender.id });
      } catch (error) {
        orderWarning = `文件夹已创建，但顶部排序未完成：${error.message}`;
      }
      return {
        id: createdId,
        orderWarning,
        name: availableName,
        libraryPath,
        libraryChanged: hub.library?.path !== libraryPath,
        renamed: availableName !== requestedName
      };
    });
  });
  handleRPC('document:create', (event, payload = {}) => {
    const type = normalizeNewFileType(payload.type);
    const requestedName = validateNewItemName(payload.name, { extension: type });
    const folderId = payload.folderId || null;
    const libraryPath = payload.libraryPath;
    const libraryKey = path.resolve(libraryPath);
    return enqueueCreation(`document:${libraryKey}:${folderId || 'unfiled'}`, async () => {
      await hub.ensureLibraryPath(libraryPath);
      if (folderId) {
        const folders = await client.folderTree();
        if (!findFolder(folders, folderId)) throw new Error('目标文件夹已不存在，请刷新后重试');
      }
      const existingItems = await listDestinationItems(folderId);
      const availableName = nextAvailableName(requestedName, existingItems, type);
      const temporary = await createTemporaryNewFile({
        root: path.join(app.getPath('userData'), 'temp', 'new-files'),
        name: availableName,
        type
      });
      let importedId = null;
      try {
        const imported = await importPaths({
          paths: [temporary.filePath],
          folderId,
          libraryPath,
          tags: folderAutoTags(folderId),
          waitTimeoutMs: 4000
        });
        if (!imported.count || !imported.ids?.length) {
          throw new Error(imported.rejected?.[0]?.message || 'Eagle 没有返回新文件的素材 ID');
        }
        duplicateIndex.markStale(libraryPath);
        const id = imported.ids[0];
        importedId = id;
        const ready = await waitForImportedFile(id, libraryPath);
        if (!ready.fileURL) throw new Error(`Eagle 未能完成 ${type.toUpperCase()} 文件复制`);
        const item = ready.item;
        let orderWarning = null;
        try {
          const scopes = folderId ? [`folder:${folderId}`, 'all'] : ['root', 'unfiled', 'all'];
          for (const scope of scopes) await alignCreatedLocalOrder(libraryPath, folderId, id, existingItems, 'items', scope);
        } catch (error) { orderWarning = `文件已创建，置顶顺序未完成：${error.message}`; }
        await hub.connect({ notify: true, origin: event.sender.id });
        await hub.ensureLibraryPath(libraryPath);
        if (item) hub.publishItemMutation(item, { libraryPath, origin: event.sender.id, reason: 'document-create' });
        broadcast('hub:items-changed', {
          items: item ? [item] : [],
          ids: [id],
          source: 'multiview',
          libraryPath,
          origin: event.sender.id,
          reason: 'document-create'
        });
        return {
          ...imported,
          id,
          item,
          type,
          name: availableName,
          orderWarning,
          renamed: availableName !== requestedName
        };
      } catch (error) {
        if (importedId) {
          try {
            await hub.ensureLibraryPath(libraryPath);
            await client.updateItem(importedId, { isDeleted: true });
            error.cleanup = { status: 'completed', id: importedId, libraryPath };
          } catch (cleanupError) {
            error.cleanup = { status: 'pending', id: importedId, libraryPath, message: cleanupError.message };
            error.message += `；原资源库可能仍有新建素材 ${importedId}，本次未清理，请回到原库核对后处理`;
          }
          broadcast('hub:query-invalidated', { reason: 'document-create-rollback', libraryPath, id: importedId });
        }
        throw error;
      } finally {
        await temporary.cleanup().catch(error => console.error('Unable to clean new-file temporary directory:', error));
      }
    });
  });
  handleRPC('items:import', async (event, { folderId, libraryPath, paths, duplicateChoice = null, ignoreDirectories = false }) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    let filePaths = paths;
    if (!filePaths?.length) {
      const result = await dialog.showOpenDialog(parent, {
        title: folderId ? '导入到当前 Eagle 文件夹' : '导入到 Eagle 未分类',
        buttonLabel: '导入',
        properties: ['openFile', 'multiSelections']
      });
      if (result.canceled || !result.filePaths.length) return { canceled: true };
      filePaths = result.filePaths;
    }
    // Pull focus back from Eagle afterwards only when this window had it when
    // the import began and the import finished (B4-10).
    const wasFrontmost = Boolean(parent?.isFocused?.());
    let finished = false;
    try {
      const result = await importWithDuplicateDecision({ paths: filePaths, folderId, libraryPath, duplicateChoice, origin: event.sender.id, ignoreDirectories: Boolean(ignoreDirectories) });
      finished = !result.canceled && !result.needsDuplicateDecision;
      return result;
    } finally {
      // Restoring twice used to hide Eagle's unresolved dialog immediately.
      // Keep-both returns focus only after the renderer confirms completion.
      if (duplicateChoice !== 'keep-both' && wasFrontmost && finished) focusBrowserWindow(parent);
    }
  });
  handleRPC('items:import-folders:plan', async (event, { paths, libraryPath } = {}) => {
    let folderPaths = paths;
    if (!folderPaths?.length) {
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        title: '导入本地文件夹',
        properties: ['openDirectory', 'multiSelections']
      });
      if (result.canceled || !result.filePaths.length) return { canceled: true };
      folderPaths = result.filePaths;
    }
    return planFolderImport({ paths: folderPaths, libraryPath });
  });
  handleRPC('items:import-folders:run', (event, data = {}) => runFolderImport({ ...data, origin: event.sender.id }));
  handleRPC('items:import-clipboard', (event, data) => importClipboard(data, payload => rpcRegistry.get('items:import')(event, payload)));
  handleRPC('items:import-url', (event, { url, image, folderId, libraryPath } = {}) => (
    /^data:/i.test(String(url || ''))
      ? importDataURLItem({ url, folderId, libraryPath }, payload => rpcRegistry.get('items:import')(event, payload))
      : importURLItem({ url, image: Boolean(image), folderId, libraryPath, reason: 'drop-url' })
  ));
  handleRPC('item:show-in-finder', async (_event, id) => {
    const { filePath } = await itemFilePath(id);
    if (!filePath) return false;
    shell.showItemInFolder(filePath);
    return true;
  });
  handleRPC('item:file-path', async (_event, id) => {
    const { filePath } = await itemFilePath(id);
    return filePath || null;
  });
  handleRPC('item:file-url', async (_event, id) => {
    const { filePath } = await itemFilePath(id);
    return filePath ? pathToFileURL(filePath).toString() : null;
  });
  handleRPC('item:metadata', async (_event, id) => {
    const { item, filePath } = await itemFilePath(id);
    if (!filePath) return { itemId: id, metadata: null, error: '找不到素材原文件' };
    const cacheKey = `${id}:${item.modificationTime || item.size || 0}`;
    if (metadataCache.has(cacheKey)) return { itemId: id, metadata: metadataCache.get(cacheKey) };
    try {
      const metadata = await readMetadata(filePath, item.ext);
      if (metadataCache.size > 500) metadataCache.delete(metadataCache.keys().next().value);
      metadataCache.set(cacheKey, metadata);
      return { itemId: id, metadata };
    } catch (error) {
      return { itemId: id, metadata: null, error: error.message || '读取元数据失败' };
    }
  });
  handleRPC('item:open-default', async (_event, id) => {
    const { filePath } = await itemFilePath(id);
    if (!filePath) return { ok: false, message: '找不到素材原文件' };
    const message = await shell.openPath(filePath);
    return message ? { ok: false, message } : { ok: true };
  });
  handleRPC('items:export', async (event, { ids, libraryPath }) => {
    const exportLibraryPath = EagleClient.normalizeLibraryPath(libraryPath);
    if (!exportLibraryPath) throw new Error('缺少导出素材所属的资源库');
    const read = hub.captureItemRead();
    const ensureExportLibrary = async () => {
      await hub.ensureLibraryPath(exportLibraryPath);
      if (!hub.itemReadIsCurrent(read) || EagleClient.normalizeLibraryPath(hub.library?.path) !== exportLibraryPath) {
        const error = new Error('Eagle 已切换资源库，本次导出已取消，请重新选择素材');
        error.code = 'LIBRARY_CHANGED';
        throw error;
      }
    };
    await ensureExportLibrary();
    const parent = BrowserWindow.fromWebContents(event.sender);
    const destination = await dialog.showOpenDialog(parent, {
      title: '导出素材到文件夹',
      buttonLabel: '选择导出目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (destination.canceled || !destination.filePaths[0]) return { canceled: true };
    await ensureExportLibrary();
    const resolved = await resolveItemFiles(ids);
    // resolveItemFiles intentionally preserves per-item errors for ordinary
    // missing files. A library transition is not a missing-file partial
    // success: cancel the entire old selection before touching a destination.
    const switched = resolved.find(entry => entry.error?.code === 'LIBRARY_CHANGED');
    if (switched) throw switched.error;
    await ensureExportLibrary();
    const exported = await exportFiles({
      filePaths: resolved.map(entry => entry.filePath).filter(Boolean),
      destinationRoot: destination.filePaths[0],
      libraryPath: exportLibraryPath,
      fs: {
        ...fsp,
        existsSync: candidate => fs.existsSync(candidate),
        mkdir: async (...args) => { await ensureExportLibrary(); return fsp.mkdir(...args); },
        copyFile: async (...args) => { await ensureExportLibrary(); return fsp.copyFile(...args); }
      }
    });
    return {
      canceled: false,
      ...exported,
      missing: exported.missing + resolved.filter(entry => !entry.filePath).length,
      requested: resolved.length
    };
  });
  handleRPC('items:open-other', async (event, { ids }) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const chooser = await dialog.showOpenDialog(parent, {
      title: '选择打开素材的应用',
      buttonLabel: '选择应用',
      defaultPath: process.platform === 'darwin' ? '/Applications' : undefined,
      properties: ['openFile']
    });
    if (chooser.canceled || !chooser.filePaths[0]) return { canceled: true };
    const resolved = await resolveItemFiles(ids);
    const files = resolved.map(entry => entry.filePath).filter(Boolean);
    if (!files.length) return { canceled: false, count: 0, missing: resolved.length };
    if (process.platform !== 'darwin') return { canceled: false, count: 0, missing: 0, message: '其它应用打开目前仅支持 macOS' };
    await new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/open', ['-a', chooser.filePaths[0], ...files], { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return { canceled: false, count: files.length, missing: resolved.length - files.length };
  });
  handleRPC('items:share', async (event, { ids }) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const resolved = await resolveItemFiles(ids);
    const files = resolved.map(entry => entry.filePath).filter(Boolean);
    if (!files.length) return { ok: false, message: '找不到可分享的素材原文件' };
    if (typeof ShareMenu !== 'function') return { ok: false, message: '当前系统不支持分享菜单' };
    new ShareMenu({ filePaths: files }).popup({ window: parent });
    return { ok: true, count: files.length, missing: resolved.length - files.length };
  });
  handleRPC('items:duplicate', async (event, { ids, folderId, libraryPath, preserveFolders = false }) => {
    await hub.ensureLibraryPath(libraryPath);
    const resolved = await resolveItemFiles(ids);
    const paths = resolved.map(entry => entry.filePath).filter(Boolean);
    if (!paths.length) return { count: 0, missing: resolved.length };
    const imported = await importPaths({ paths, folderId: folderId || null, libraryPath });
    if (imported.ids?.length && imported.ready < imported.ids.length) {
      try {
        await hub.ensureLibraryPath(libraryPath);
        await client.request('/api/script/inject', { method: 'POST', body: {
          script: keepImportedCopiesScript({ libraryPath, ids: imported.ids })
        } });
        const ready = await waitForImportedItems(client, imported.ids, 12000, 200, () => hub.ensureLibraryPath(libraryPath));
        imported.ready = ready.length;
        imported.nativeDecisionPending = ready.length < imported.ids.length;
      } catch (error) {
        imported.nativeDecisionPending = true;
        imported.rejected.push({ code: 'DUPLICATE_DECISION_PENDING', message: error.message });
      }
    }
    if (preserveFolders && imported.ids?.length && !imported.nativeDecisionPending) {
      const sources = resolved.filter(entry => entry.filePath);
      const identitiesComplete = imported.ids.length === sources.length && new Set(imported.ids).size === imported.ids.length && imported.ids.every(Boolean);
      const assignments = pairImportedIdsWithFolders(imported.ids, sources);
      const folderAssignments = await settleWithConcurrency(assignments, ({ id, folders }) => hub.mutateSet({
        id,
        field: 'folders',
        add: folders,
        libraryPath,
        origin: event.sender.id
      }), 4);
      imported.folderAssignmentFailed = folderAssignments.filter(result => !result.ok).length;
      if (!identitiesComplete) {
        imported.folderAssignmentFailed += sources.filter(entry => entry.item?.folders?.length).length;
        imported.partial = true;
        imported.rejected ||= [];
        imported.rejected.push({ code: 'DUPLICATE_IDENTITY_UNCERTAIN', message: '副本已提交，但返回的素材身份不完整；未自动设置原文件夹，请核对结果' });
      }
    }
    if (imported.ids?.length) {
      // Register confirmed IDs before best-effort readiness. A transient
      // lookup failure must not make an unindexed duplicate vanish on restart.
      try {
        await getSupplementalItemStore().add(libraryPath, imported.ids);
      } catch (error) {
        imported.partial = true;
        imported.rejected ||= [];
        imported.rejected.push({ code: 'DUPLICATE_REGISTRATION', message: `副本已提交，但本地补充登记失败；请核对已创建素材，勿直接重复创建：${error.message}` });
      }
      try {
        await hub.ensureLibraryPath(libraryPath);
        const supplementalItems = (await Promise.all(imported.ids.map(id => client.getItem(id).catch(() => null)))).filter(item => item?.id && !item.isDeleted);
        await hub.ensureLibraryPath(libraryPath);
        if (hub.addSupplementalItems(libraryPath, supplementalItems)) {
          for (const item of supplementalItems) hub.publishItemMutation(item, { libraryPath, origin: event.sender.id, reason: 'duplicate-supplemental' });
        }
      } catch (error) {
        imported.partial = true;
        imported.rejected ||= [];
        imported.rejected.push({ code: error.code || 'DUPLICATE_READBACK', message: `副本已提交到原库，显示结果待恢复连接后核对：${error.message}` });
      }
    }
    return { ...imported, missing: resolved.length - paths.length };
  });
  handleRPC('clipboard:write-files', (_event, ids) => copyItemFiles(ids));
  handleRPC('clipboard:write-text', (_event, value) => {
    clipboard.writeText(String(value || ''));
    return true;
  });
  handleRPC('shell:open-external', async (_event, value) => {
    const url = String(value || '').trim();
    // Only real web URLs may leave the app; file:, smb: etc. stay blocked.
    if (!/^https?:\/\//i.test(url)) throw new Error('只支持打开 http/https 网址');
    await shell.openExternal(url);
    return true;
  });
  onRPC('item:prepare-drag-icon', (_event, id) => { prepareDragIcon(id); });
  onRPC('item:start-drag', (event, data) => {
    const payload = Array.isArray(data) ? { ids: data } : (data || {});
    const uniqueIds = [...new Set(payload.ids || [])];
    // Resolve from the in-memory item cache synchronously. Calling startDrag
    // after an async IPC round-trip can outlive the renderer's dragstart event
    // and leave Chromium's native drag session waiting indefinitely on macOS.
    const resolved = uniqueIds.map(id => ({ id, filePath: cachedItemFilePath(id) }));
    const files = resolved.map(entry => entry.filePath).filter(Boolean);
    if (!files.length) {
      broadcast('item:drag-state', { active: false });
      event.returnValue = { ok: false, message: '找不到素材原文件' };
      event.sender.send('item:drag-finished', { ok: false, message: '找不到素材原文件' });
      return;
    }
    const token = ++dragSequence;
    broadcast('item:drag-state', {
      active: true,
      token,
      ids: uniqueIds,
      // The exact paths handed to startDrag let drop targets tell this
      // session's files apart from files dragged in from Finder.
      files,
      sourceFolderId: payload.sourceFolderId || null,
      sourceFolderIds: Array.isArray(payload.sourceFolderIds)
        ? payload.sourceFolderIds.filter(id => typeof id === 'string' && id).slice(0, 10000)
        : null,
      sourcePaneId: payload.sourcePaneId || null,
      sourceWindowId: payload.sourceWindowId || null,
      orderContext: payload.orderContext || null,
      libraryPath: payload.libraryPath || hub.library?.path || null
    });
    try {
      event.sender.startDrag({ file: files[0], files, icon: dragIcon(uniqueIds[0]) });
      event.returnValue = { ok: true, count: files.length, missing: uniqueIds.length - files.length };
      event.sender.send('item:drag-finished', { ok: true, count: files.length, missing: uniqueIds.length - files.length });
    } catch (error) {
      finishDrag(token);
      event.returnValue = { ok: false, message: error.message || '无法开始文件拖动' };
      event.sender.send('item:drag-finished', { ok: false, message: error.message || '无法开始文件拖动' });
    }
    // Keep the fallback ids available for the complete native drag session.
    // A short timer made long drags lose their ids before drop and could leave
    // the renderer stuck in a drag state. Renderer drop/dragend clears this;
    // the long timer is only a last-resort recovery for an aborted session.
    clearTimeout(dragCleanupTimers.get(token));
    dragCleanupTimers.set(token, setTimeout(() => {
      finishDrag(token);
    }, 30000));
  });
  onRPC('item:cancel-drag', (_event, token) => finishDrag(token));
  handleRPC('pins:get', async (_event, { libraryPath }) => {
    await hub.ensureLibraryPath(libraryPath);
    return getPinStore().get(libraryPath);
  });
  const folderShortcuts = createFolderShortcutRPC({
    hub, broadcast, store: folderShortcutStore
  });
  handleRPC('folder-shortcuts:get', folderShortcuts.get);
  handleRPC('folder-shortcuts:create', (event, payload) => folderShortcuts.create(event, payload));
  handleRPC('folder-shortcuts:remove', folderShortcuts.remove);
  handleRPC('folder-shortcuts:cleanup-broken', folderShortcuts.cleanupBroken);
  handleRPC('folder-shortcuts:clipboard-set', folderShortcuts.clipboardSet);
  handleRPC('folder-shortcuts:clipboard-get', folderShortcuts.clipboardGet);
  handleRPC('folder-shortcuts:clipboard-copy', async (event, { libraryPath, targetFolderIds }) => {
    const epoch = hub.libraryEpoch;
    const marker = `${clipboardMarkerPrefix}${randomUUID()}`;
    await folderShortcuts.clipboardSet(event, { libraryPath, marker, targetFolderIds });
    hub.checkFolderShortcutLibrary(path.resolve(libraryPath), epoch);
    clipboard.writeText(marker);
    return { marker, written: true };
  });
  handleRPC('folder-shortcuts:clipboard-read', readFolderShortcutClipboard);
  handleRPC('folder-shortcuts:clipboard-paste', async (event, payload) => {
    if (!isClipboardMarker(payload.clipboardMarker) || readFolderShortcutClipboard() !== payload.clipboardMarker) {
      return { clipboardChanged: true };
    }
    const changed = new Error('系统剪贴板已变化');
    try {
      return await folderShortcuts.create(event, payload, () => {
        if (readFolderShortcutClipboard() !== payload.clipboardMarker) throw changed;
      });
    } catch (error) {
      if (error === changed || readFolderShortcutClipboard() !== payload.clipboardMarker) return { clipboardChanged: true };
      throw error;
    }
  });
  handleRPC('folder-covers:get', async (_event, { libraryPath }) => {
    await hub.ensureLibraryPath(libraryPath);
    return getFolderCoverStore().get(libraryPath);
  });
  handleRPC('folder-covers:set', async (_event, payload) => {
    const { libraryPath, folderId, itemId } = payload;
    await hub.ensureLibraryPath(libraryPath);
    const result = await getFolderCoverStore().set(payload, async () => {
      await hub.ensureLibraryPath(libraryPath);
      const ancestors = indexedFolderPath(await client.folderTree(), folderId);
      const folder = ancestors.at(-1);
      if (!folder || ancestors.some(entry => entry.password)) throw new Error('目标文件夹已不存在或已加密');
      if (itemId !== null) {
        const item = payload.syncToEagle ? (await client.getItems([itemId])).find(item => item.id === itemId) : await client.getItem(itemId);
        if (item?.id !== itemId || item.isDeleted || !['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'avif', 'bmp', 'heic', 'tif', 'tiff'].includes(String(item.ext).toLowerCase())) throw new Error('请选择一张可用的图片');
        if (!(await resolveMediaURL('thumb', itemId))) throw new Error('图片缩略图暂不可用，请刷新后重试');
      }
      await hub.ensureLibraryPath(libraryPath);
      if (payload.syncToEagle) {
        if ((folder.coverId || null) !== (payload.eagleCoverId || null)) throw new Error('Eagle 封面已变化，请刷新后重试');
        await executeNativeSync({ client, ensureLibraryPath: (value, options) => hub.ensureLibraryPath(value, options),
          input: { kind: 'cover', libraryPath, folderId, itemId, before: folder.coverId || null },
          verify: async () => (findFolder(await client.folderTree(), folderId)?.coverId || null) === itemId });
        await hub.connect({ notify: true });
      }
    });
    if (result.ok) broadcast('folder-covers:changed', { libraryPath, ...result });
    return result;
  });
  handleRPC('manual-order:get', async (_event, {libraryPath}) => {
    await hub.ensureLibraryPath(libraryPath);
    manualOrderStore ||= new ManualOrderStore(path.join(app.getPath('userData'), 'state', 'manual-order.json'));
    return manualOrderStore.get(libraryPath);
  });
  handleRPC('manual-order:move', async (_event, payload) => {
    await hub.ensureLibraryPath(payload.libraryPath);
    manualOrderStore ||= new ManualOrderStore(path.join(app.getPath('userData'), 'state', 'manual-order.json'));
    let input = null, verify = null;
    const folderId = payload.scope.startsWith('folder:') ? payload.scope.slice(7) : null;
    // Folder items reorder through eagle-order:move, which writes only the
    // moved items (E-11); this path keeps folder-tree order in Eagle and every
    // other view's order locally.
    if (payload.syncToEagle && !payload.reset && payload.kind === 'folders' && (payload.scope === 'root' || folderId)) {
      const siblings = siblingFolders(await client.folderTree(), folderId);
      const before = siblings.map(folder => folder.id);
      const ids = moveRelative(before, payload.ids, payload.anchorId, payload.position);
      input = { kind: 'folders', libraryPath: payload.libraryPath, folderId, before, ids };
      payload = { ...payload, knownIds: ids, rebase: true };
      verify = async () => JSON.stringify(siblingFolders(await client.folderTree(), folderId).map(folder => folder.id)) === JSON.stringify(ids);
    }
    const result = await manualOrderStore.move(payload, async () => {
      if (input) await executeNativeSync({ client, ensureLibraryPath: (value, options) => hub.ensureLibraryPath(value, options), input, verify });
    }, { isLive: payload.kind === 'items' ? liveItemCheck(payload.libraryPath) : null });
    result.syncedToEagle = Boolean(result.ok && input);
    if (result.syncedToEagle) await hub.connect({ notify: true });
    // Other windows merge orders key by key, so only the changed one is sent.
    if (result.ok) broadcast('manual-order:changed', {libraryPath:payload.libraryPath, orders:{ [orderKey(payload.scope, payload.kind)]: result.order },scope:payload.scope,kind:payload.kind,startSort:payload.startSort});
    return result;
  });
  // Eagle's own drag reorder (onDropBoxItem): only the moved items get a new
  // manual value, between their new neighbours in the order the folder
  // shows; the folder switches to manual order unless it already is (E-11).
  handleRPC('eagle-order:move', async (event, { libraryPath, folderId, ids, anchorId, position, displayedIds, increase = true, rebase = false }) => {
    await hub.ensureLibraryPath(libraryPath);
    if (!folderId || !Array.isArray(ids) || !Array.isArray(displayedIds)) throw new Error('排序目标已失效，请刷新后重试');
    if (rebase) return rebaseEagleOrder(event, { libraryPath, folderId, ids, anchorId, position, displayedIds, increase });
    const { block, aboveId, belowId } = eagleOrder.blockNeighbours([...new Set(displayedIds)], [...new Set(ids)], anchorId, position);
    const readIds = [...block, aboveId, belowId].filter(Boolean);
    const items = await client.getItems(readIds);
    const byId = new Map(items.map(item => [item.id, item]));
    for (const id of readIds) {
      const item = byId.get(id);
      if (!item || item.isDeleted || !item.folders?.includes(folderId)) throw new Error('排序素材已变化，请刷新后重试');
    }
    const values = eagleOrder.insertionValues({
      above: aboveId ? eagleOrder.nativeValue(byId.get(aboveId), folderId) : null,
      below: belowId ? eagleOrder.nativeValue(byId.get(belowId), folderId) : null,
      count: block.length,
      increase: increase !== false
    });
    const entries = block.map((id, index) => ({ id, before: byId.get(id).order?.[folderId] ?? null, value: values[index] }));
    await executeNativeSync({ client, ensureLibraryPath: (value, options) => hub.ensureLibraryPath(value, options),
      input: { kind: 'items', libraryPath, folderId, entries }, persistIds: block,
      verify: async () => {
        const current = await client.getItems(block);
        return entries.every(entry => current.find(item => item.id === entry.id)?.order?.[folderId] === entry.value);
      } });
    const moved = await client.getItems(block);
    for (const item of moved) hub.publishItemMutation(item, { libraryPath, origin: event.sender?.id, reason: 'eagle-order' });
    await hub.connect({ notify: true });
    return { ok: true, items: moved };
  });
  // Dragging while a folder shows another sort (名称 and so on): the order on
  // screen becomes the folder's manual order, so every item in the folder gets
  // a value, the dragged block moved, and the folder switches to manual order
  // (as MultiView 1.8.3 did). Only the whole folder, without a filter, can be.
  async function rebaseEagleOrder(event, { libraryPath, folderId, ids, anchorId, position, displayedIds, increase }) {
    const shown = [...new Set(displayedIds)];
    if (shown.length > 3000) throw new Error('请在 3000 个素材以内的文件夹调整顺序');
    const inFolder = await client.viewItemIds({ folderId });
    const shownSet = new Set(shown);
    if (!inFolder || inFolder.length !== shown.length || inFolder.some(id => !shownSet.has(id))) throw new Error('文件夹内容已变化，请刷新后重试');
    const ordered = moveRelative(shown, [...new Set(ids)], anchorId, position);
    const readAll = async () => {
      const items = [];
      for (let offset = 0; offset < ordered.length; offset += 500) items.push(...await client.getItems(ordered.slice(offset, offset + 500)));
      return new Map(items.map(item => [item.id, item]));
    };
    const byId = await readAll();
    for (const id of ordered) {
      const item = byId.get(id);
      if (!item || item.isDeleted || !item.folders?.includes(folderId)) throw new Error('排序素材已变化，请刷新后重试');
    }
    const values = eagleOrder.rebaseValues(ordered.length, increase !== false);
    const entries = ordered.map((id, index) => ({ id, before: byId.get(id).order?.[folderId] ?? null, value: values[index] }));
    await executeNativeSync({ client, ensureLibraryPath: (value, options) => hub.ensureLibraryPath(value, options),
      input: { kind: 'items', libraryPath, folderId, entries }, persistIds: ordered,
      verify: async () => {
        const current = await readAll();
        return entries.every(entry => current.get(entry.id)?.order?.[folderId] === entry.value);
      } });
    const changed = [...(await readAll()).values()];
    hub.publishItemMutations(changed.map(item => ({ item })), { libraryPath, origin: event.sender?.id, reason: 'eagle-order' });
    await hub.connect({ notify: true });
    return { ok: true, items: changed };
  }
  handleRPC('pins:set', async (event, { libraryPath, folderId, ids, pinned, syncToEagle = false, eaglePins = {} }) => {
    await hub.ensureLibraryPath(libraryPath);
    if (syncToEagle) {
      const uniqueIds = [...new Set(ids)];
      if (!uniqueIds.length || uniqueIds.length > 1000) throw new Error('请选择 1–1000 个素材');
      const items = await client.getItems(uniqueIds);
      const stamp = Date.now();
      const entries = uniqueIds.map((id, index) => {
        const item = items.find(item => item.id === id);
        if (!item || item.isDeleted || !item.folders?.includes(folderId)) throw new Error('素材已离开此文件夹，请刷新后重试');
        const before = item.pinned?.[folderId] ?? null;
        if (Object.hasOwn(eaglePins, id) && eaglePins[id] !== before) throw new Error('Eagle 置顶状态已变化，请刷新后重试');
        return { id, before, value: pinned ? stamp - index : null };
      });
      await executeNativeSync({ client, ensureLibraryPath: (value, options) => hub.ensureLibraryPath(value, options),
        input: { kind: 'pins', libraryPath, folderId, entries }, persistIds: uniqueIds,
        verify: async () => {
          const current = await client.getItems(uniqueIds);
          return entries.every(entry => (current.find(item => item.id === entry.id)?.pinned?.[folderId] ?? null) === entry.value);
        } });
      for (const item of await client.getItems(uniqueIds)) hub.publishItemMutation(item, { libraryPath, origin: event.sender?.id, reason: 'pins-sync' });
    }
    const pins = await getPinStore().set(libraryPath, folderId, ids, pinned, { synced: syncToEagle, isLive: liveItemCheck(libraryPath) });
    broadcast('pins:changed', { libraryPath, pins });
    return pins;
  });
  handleRPC('text:read', async (_event, { id, libraryPath }) => {
    await hub.ensureLibraryPath(libraryPath);
    const { item, filePath } = await itemFilePath(id);
    await hub.ensureLibraryPath(libraryPath);
    return readText({ item, filePath, libraryPath });
  });
  handleRPC('text-draft:put', (_event, data) => getTextDraftStore().put(data));
  handleRPC('text-draft:get', (_event, data) => getTextDraftStore().get(data));
  handleRPC('text-draft:list', (_event, data) => getTextDraftStore().list(data));
  handleRPC('text-draft:remove', (_event, data) => getTextDraftStore().remove(data));
  handleRPC('web-access:get', () => webAccessStatus());
  handleRPC('web-access:set', async (_event, payload = {}) => {
    const state = await loadWebAccessState();
    const port = Number(payload.port ?? state.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口无效，应为 1024–65535');
    const enabled = Boolean(payload.enabled);
    const requireKey = payload.requireKey === undefined ? state.requireKey !== false : Boolean(payload.requireKey);
    if (enabled && !state.key) state.key = generateAccessKey();
    await saveWebAccessState({ ...state, enabled, port, requireKey });
    await applyWebAccess();
    return webAccessStatus();
  });
  handleRPC('web-access:reset-key', async () => {
    const state = await loadWebAccessState();
    state.key = generateAccessKey();
    await saveWebAccessState(state);
    // Live sessions and sockets die with the old key.
    webServer?.setAccessKey(state.key);
    return webAccessStatus();
  });
  handleRPC('text:save', async (_event, { id, libraryPath, content, base, force }) => {
    await hub.ensureLibraryPath(libraryPath);
    const { item, filePath } = await itemFilePath(id);
    const result = await saveText({
      item,
      filePath,
      libraryPath,
      content,
      base,
      force,
      backupRoot: path.join(app.getPath('userData'), 'Text Backups'),
      ensureLibraryPath: capturedPath => hub.ensureLibraryPath(capturedPath),
      replaceFile: request => getTextPluginBridge().replaceFile(request)
    });
    if (!result.conflict) {
      // The official plugin owns replacement AND refresh; do not schedule a
      // second refresh against whichever library happens to be active now.
      broadcast('text:changed', { id, libraryPath, origin: _event.sender.id, fingerprint: result.fingerprint });
      broadcast('hub:query-invalidated', { reason: 'text-saved', libraryPath });
    }
    return result;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('will-quit', () => {
    try {
      updater?.runPendingInstall();
    } catch (error) {
      logFault('update', '无法启动更新安装', error);
    }
    clearTimeout(supplementalHydrationRetry);
    try {
      metadataSearchIndex.flushSync();
    } catch (error) {
      logFault('metadata', '退出时无法保存搜索索引，下次启动会重新核对', error);
    }
    readMetadata.close();
    webServer?.stop().catch(() => {});
  });
  app.on('second-instance', () => {
    windowRouter.openDefault().catch(error => logFault('window', '无法响应再次启动', error));
  });
  app.whenReady().then(async () => {
    getErrorLog().write({
      level: 'info',
      source: 'main',
      message: `Eagle MultiView ${app.getVersion()} 启动（Electron ${process.versions.electron}）`
    });
    installPermissionPolicy(session.defaultSession);
    // Custom-thumbnail images left behind by a quit inside the 60 s cleanup
    // window (B4-11); nothing can be using them this early.
    fsp.rm(path.join(app.getPath('userData'), 'temp', 'thumbnails'), { recursive: true, force: true }).catch(() => {});
    setupMenuState();
    setupMenu();
    setupDockMenu();
    setupIPC();
    setupUpdateIPC();
    await getTextPluginBridge().start().catch(error => logFault('text-bridge', 'TXT 后台连接启动失败；草稿仍可保留', error));
    await installProtocol();
    createWindow(null);
    hub.startPolling();
    applyWebAccess().catch(error => logFault('web', `Web 访问初始化失败：${error.message}`, error));
    startUpdateSchedule().catch(error => logFault('update', '更新检查初始化失败', error));
  });
  app.on('activate', () => {
    // The update window alone is not a main window: clicking the Dock icon
    // still opens one (B4-06).
    if (![...windows].some(window => window && !window.isDestroyed())) {
      createWindow(null);
    }
  });
  app.on('window-all-closed', () => {
    // Web clients keep the hub alive: with the server up they still need
    // polling-driven change events even when every desktop window is gone.
    if (!webServer?.listening) hub.stopPolling();
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('will-quit', () => { textPluginBridge?.stop().catch(() => {}); });
}
