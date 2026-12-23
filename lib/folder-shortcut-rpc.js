'use strict';

const { libraryKey } = require('./folder-shortcut-store');
const { buildModel } = require('../src/folder-shortcuts');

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
    const result = await store[operation]({ ...payload, libraryPath }, validate, checkCurrent);
    if (result.conflict) await hub.readFolderShortcutLibrary(libraryPath, epoch);
    if (result.affected?.length) {
      broadcast('folder-shortcuts:changed', snapshot({
        revision: result.revision, shortcuts: result.shortcuts, origin: event.sender.id
      }));
    }
    return snapshot(result);
  }

  return {
    get: (event, payload) => request('get', event, payload),
    create: (event, payload) => request('create', event, payload),
    remove: (event, payload) => request('remove', event, payload)
  };
}

module.exports = { createFolderShortcutRPC };
