'use strict';

const { libraryKey } = require('./folder-shortcut-store');
const { buildModel, safeRevision } = require('../src/folder-shortcuts');

function createFolderShortcutRPC({ hub, store, broadcast }) {
  async function request(operation, event, payload = {}) {
    const libraryPath = libraryKey(payload.libraryPath);
    const epoch = hub.libraryEpoch;
    const checkCurrent = () => hub.checkFolderShortcutLibrary(libraryPath, epoch);
    const snapshot = result => ({ libraryPath, hubInstance: hub.instanceId, ...result });
    checkCurrent();
    if (operation === 'get') {
      await hub.readFolderShortcutLibrary(libraryPath, epoch);
      const current = await store.get(libraryPath);
      checkCurrent();
      return snapshot(current);
    }
    let validatedTree;
    const checkTree = () => {
      checkCurrent();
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
      const folders = await hub.folderTreeForShortcuts(libraryPath, epoch);
      const model = buildModel(folders, current.shortcuts);
      for (const id of input.targetFolderIds) {
        const candidate = model.evaluate(id, input.parentId);
        if (!candidate.ok) throw new Error(candidate.reason);
      }
    };
    const result = await store[operation]({ ...payload, libraryPath },
      operation === 'cleanupBroken' ? findCleanable : validate, checkTree);
    if (result.conflict) await hub.readFolderShortcutLibrary(libraryPath, epoch);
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
    create: (event, payload) => request('create', event, payload),
    remove: (event, payload) => request('remove', event, payload),
    cleanupBroken: (event, payload) => request('cleanupBroken', event, payload)
  };
}

module.exports = { createFolderShortcutRPC };
