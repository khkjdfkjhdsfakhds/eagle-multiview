'use strict';

const { libraryKey, normalizeTargets } = require('./folder-shortcut-store');
const { buildModel, safeRevision, isClipboardMarker } = require('../src/folder-shortcuts');

const CLIPBOARD_LIMIT = 128;

function createFolderShortcutRPC({ hub, store, broadcast }) {
  const clipboardEntries = new Map();
  const clipboardEntry = (libraryPath, marker) => {
    const entry = clipboardEntries.get(marker);
    return entry?.libraryPath === libraryPath ? entry : null;
  };

  async function clipboardSet(_event, { libraryPath, marker, targetFolderIds }) {
    if (!isClipboardMarker(marker)) throw new Error('快捷方式剪贴板标记无效');
    const key = libraryKey(libraryPath);
    const epoch = hub.libraryEpoch;
    const targets = normalizeTargets(targetFolderIds);
    if (!targets.length) throw new Error('没有可复制的文件夹');
    const folders = await hub.folderTreeForShortcuts(key, epoch, { complete: true });
    hub.checkFolderShortcutLibrary(key, epoch);
    const { canonical } = buildModel(folders);
    for (const id of targets) {
      const source = canonical.get(id);
      if (!source) throw new Error('原文件夹已失效');
      if (source.locked) throw new Error('受密码保护');
    }
    const existing = clipboardEntries.get(marker);
    if (existing) {
      if (existing.libraryPath !== key || existing.targetFolderIds.length !== targets.length
        || targets.some((id, index) => id !== existing.targetFolderIds[index])) {
        throw new Error('快捷方式剪贴板标记已绑定');
      }
    } else {
      clipboardEntries.set(marker, { libraryPath: key, marker, targetFolderIds: targets });
      if (clipboardEntries.size > CLIPBOARD_LIMIT) clipboardEntries.delete(clipboardEntries.keys().next().value);
    }
    return { marker };
  }

  async function request(operation, event, payload = {}, verifyClipboard) {
    const libraryPath = libraryKey(payload.libraryPath);
    const epoch = hub.libraryEpoch;
    const checkCurrent = () => hub.checkFolderShortcutLibrary(libraryPath, epoch);
    const snapshot = result => ({ libraryPath, hubInstance: hub.instanceId, ...result });
    checkCurrent();
    if (operation === 'clipboard-get') {
      if (!isClipboardMarker(payload.marker)) throw new Error('快捷方式剪贴板标记无效');
      await hub.readFolderShortcutLibrary(libraryPath, epoch);
      return structuredClone(clipboardEntry(libraryPath, payload.marker));
    }
    if (operation === 'get') {
      await hub.readFolderShortcutLibrary(libraryPath, epoch);
      const current = await store.get(libraryPath);
      checkCurrent();
      return snapshot(current);
    }
    let entry;
    if (operation === 'create' && Object.hasOwn(payload, 'clipboardMarker')) {
      if (Object.hasOwn(payload, 'targetFolderIds') || !isClipboardMarker(payload.clipboardMarker)) {
        throw new Error('快捷方式创建参数无效');
      }
      entry = clipboardEntry(libraryPath, payload.clipboardMarker);
      if (!entry) throw new Error('请重新复制快捷方式');
    }
    let validatedTree;
    const checkTree = () => {
      checkCurrent();
      verifyClipboard?.();
      if (entry && clipboardEntry(libraryPath, payload.clipboardMarker) !== entry) {
        throw new Error('请重新复制快捷方式');
      }
      if (validatedTree && (!hub.snapshotIsCurrent(validatedTree.epoch)
        || validatedTree.revision !== hub.snapshotCommitRevision)) {
        throw new Error('Eagle 文件夹已更新，请重新预览');
      }
    };
    const findCleanable = async current => {
      const folders = await hub.folderTreeForShortcuts(libraryPath, epoch, { complete: true });
      validatedTree = { epoch: hub.snapshotEpoch, revision: hub.snapshotCommitRevision };
      return buildModel(folders, current.shortcuts).cleanableIds;
    };
    if (operation === 'cleanupBroken' && payload.preview === true) {
      if (!safeRevision(payload.revision)) throw new Error('快捷方式修订参数无效');
      const current = await store.get(libraryPath);
      if (current.revision !== payload.revision) return snapshot({ ...current, conflict: true });
      const cleanableShortcutIds = await findCleanable(current);
      const latest = await store.get(libraryPath);
      checkTree();
      if (latest.revision !== current.revision) return snapshot({ ...latest, conflict: true });
      return snapshot({ ...current, cleanableShortcutIds });
    }
    const validate = async (current, input) => {
      // Broken placements must remain removable.
      if (operation === 'remove') return hub.readFolderShortcutLibrary(libraryPath, epoch);
      const folders = await hub.folderTreeForShortcuts(libraryPath, epoch, { complete: Boolean(entry) });
      validatedTree = { epoch: hub.snapshotEpoch, revision: hub.snapshotCommitRevision };
      checkTree();
      const model = buildModel(folders, current.shortcuts);
      for (const id of input.targetFolderIds) {
        const candidate = model.evaluate(id, input.parentId);
        if (!candidate.ok) throw new Error(candidate.reason);
      }
    };
    const result = await store[operation]({ ...payload, libraryPath, ...(entry && { targetFolderIds: entry.targetFolderIds }) },
      operation === 'cleanupBroken' ? findCleanable : validate, checkTree);
    if (result.conflict) {
      await hub.readFolderShortcutLibrary(libraryPath, epoch);
      verifyClipboard?.();
    }
    if (result.affected?.length) {
      broadcast('folder-shortcuts:changed', snapshot({
        revision: result.revision, shortcuts: result.shortcuts, origin: event.sender.id
      }));
    }
    return snapshot(operation === 'cleanupBroken' && result.ok
      ? { ...result, removedCount: result.affected.length } : result);
  }

  return {
    get: (event, payload) => request('get', event, payload),
    create: (event, payload, verifyClipboard) => request('create', event, payload, verifyClipboard),
    remove: (event, payload) => request('remove', event, payload),
    cleanupBroken: (event, payload) => request('cleanupBroken', event, payload),
    clipboardSet,
    clipboardGet: (event, payload) => request('clipboard-get', event, payload)
  };
}

module.exports = { createFolderShortcutRPC };
