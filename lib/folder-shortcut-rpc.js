'use strict';

const { libraryKey, normalizeTargets } = require('./folder-shortcut-store');
const { buildModel, safeRevision, isClipboardMarker } = require('../src/folder-shortcuts');
const { orderKey } = require('./manual-order-store');

const CLIPBOARD_LIMIT = 128;

function createFolderShortcutRPC({ hub, store, broadcast, manualOrderStore }) {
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
    const snapshot = result => ({ libraryPath, hubInstance: hub.instanceId, libraryEpoch: epoch, ...result });
    checkCurrent();
    if (operation === 'move' && ((payload.hubInstance !== undefined && payload.hubInstance !== hub.instanceId)
      || (payload.libraryEpoch !== undefined && payload.libraryEpoch !== epoch))) {
      throw new Error('Eagle 连接已更新，请重新拖动');
    }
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
      if (validatedTree && (!hub.snapshotIsCurrent(validatedTree.epoch) || (operation === 'move' && hub.folderTreeDirty)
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
      const folders = await hub.folderTreeForShortcuts(libraryPath, epoch, { complete: Boolean(entry) || operation === 'move' });
      validatedTree = { epoch: hub.snapshotEpoch, revision: hub.snapshotCommitRevision };
      checkTree();
      const model = buildModel(folders, current.shortcuts);
      if (operation === 'move') {
        const trails = payload.sourceTrails !== undefined
          ? payload.sourceTrails
          : payload.sourceTrail !== undefined ? [payload.sourceTrail] : null;
        if (trails !== null) {
          if (!Array.isArray(trails) || trails.length !== input.shortcutIds.length) {
            throw new Error('快捷方式移动参数无效');
          }
          for (let index = 0; index < input.shortcutIds.length; index += 1) {
            const trail = trails[index];
            if (trail === undefined || trail === null) continue;
            const source = current.shortcuts.find(record => record.id === input.shortcutIds[index]);
            const last = Array.isArray(trail) && trail.at(-1);
            if (!source || last?.type !== 'shortcut' || last.id !== source.id
              || !model.resolveTrail({ id: source.targetFolderId, shortcutTrail: trail }).valid) {
              throw new Error('快捷方式来源路径已变化，请重新拖动');
            }
          }
        }
        const order = input.placement.position === 'append' ? null : await readMoveOrder();
        checkTree();
        const plan = input.shortcutIds.length > 1
          ? model.planMoveMany(input, order)
          : model.planMove(input, order);
        validateMoveOrder = input.placement.position === 'append' || plan.noop ? null : async () => {
          if (input.shortcutIds.length > 1) model.planMoveMany(input, await readMoveOrder());
          else model.planMove(input, await readMoveOrder());
        };
        return plan;
      }
      for (const id of input.targetFolderIds) {
        const candidate = model.evaluate(id, input.parentId);
        if (!candidate.ok) throw new Error(candidate.reason);
      }
    };
    const readMoveOrder = async () => {
      const orders = await manualOrderStore?.get(libraryPath);
      const scope = payload.parentId === null ? 'root' : `folder:${payload.parentId}`;
      return orders?.[orderKey(scope, 'folders')];
    };
    let validateMoveOrder;
    const beforeCommit = () => validateMoveOrder ? validateMoveOrder().then(checkTree) : checkTree();
    const result = await store[operation]({ ...payload, libraryPath, ...(entry && { targetFolderIds: entry.targetFolderIds }) },
      operation === 'cleanupBroken' ? findCleanable : validate, beforeCommit);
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
    move: (event, payload) => request('move', event, payload),
    cleanupBroken: (event, payload) => request('cleanupBroken', event, payload),
    clipboardSet,
    clipboardGet: (event, payload) => request('clipboard-get', event, payload)
  };
}

module.exports = { createFolderShortcutRPC };
