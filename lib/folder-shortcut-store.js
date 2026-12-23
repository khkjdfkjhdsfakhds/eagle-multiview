'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readStateFile, writeStateFile } = require('./json-state-file');
const { safeId, safeEndpoint, safeRevision, validRecord } = require('../src/folder-shortcuts');

const BATCH_LIMIT = 500;
const ANY_REVISION = Symbol('conditional shortcut undo');
const emptyLibrary = () => ({ revision: 0, shortcuts: [] });
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const shortcutId = id => safeId(id) && id.startsWith('sc_');

function libraryKey(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw new Error('快捷方式资源库参数无效');
  }
  return path.resolve(value);
}

function validState(data) {
  return data.version === 1 && object(data.libraries) && Object.entries(data.libraries).every(([key, library]) =>
    path.isAbsolute(key) && !key.includes('\0') && path.resolve(key) === key && object(library)
    && safeRevision(library.revision) && Array.isArray(library.shortcuts)
    && library.shortcuts.every(record => validRecord(record, library.revision))
    && new Set(library.shortcuts.map(record => record.id)).size === library.shortcuts.length);
}

function validBatch(ids, check = safeId) {
  return Array.isArray(ids) && ids.length <= BATCH_LIMIT && ids.every(check);
}

function normalizeTargets(ids) {
  if (!validBatch(ids)) throw new Error('快捷方式创建参数无效');
  return [...new Set(ids)];
}

class FolderShortcutStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = null;
    this.queue = Promise.resolve();
  }

  async load() {
    if (this.data) return;
    this.loading ||= readStateFile(this.filePath, {
      label: '快捷方式状态文件',
      isValid: validState,
      empty: () => ({ version: 1, libraries: {} })
    }).then(data => { this.data = data; }).finally(() => { this.loading = null; });
    await this.loading;
  }

  async get(libraryPath) {
    const key = libraryKey(libraryPath);
    await this.queue;
    await this.load();
    return structuredClone(this.data.libraries[key] || emptyLibrary());
  }

  async create({ libraryPath, revision, parentId, targetFolderIds }, validate = async () => {}, beforeCommit) {
    if (!safeEndpoint(parentId)) throw new Error('快捷方式创建参数无效');
    const targets = normalizeTargets(targetFolderIds);
    return this.mutate(libraryPath, revision, async (current, nextRevision) => {
      await validate(structuredClone(current), { parentId, targetFolderIds: targets });
      const added = targets.map(targetFolderId => ({
        id: `sc_${randomUUID()}`, targetFolderId, parentId, createdRevision: nextRevision,
        modifiedRevision: nextRevision, beforeFolderId: null
      }));
      return { shortcuts: [...current.shortcuts, ...added], affected: added };
    }, beforeCommit);
  }

  async move({ libraryPath, revision, shortcutId: id, shortcutIds, baseParentId, baseParentIds, parentId, placement, destinationTrail }, validate, beforeCommit) {
    const position = placement?.position;
    const anchor = placement?.anchor;
    const ids = shortcutIds !== undefined ? shortcutIds : [id];
    const baseParents = baseParentIds !== undefined ? baseParentIds : [baseParentId];
    if (!validBatch(ids, shortcutId) || !ids.length || new Set(ids).size !== ids.length
      || !Array.isArray(baseParents) || baseParents.length !== ids.length || !baseParents.every(safeEndpoint)
      || !safeEndpoint(parentId)
      || (position !== 'append' && (!['before', 'after'].includes(position)
        || !Array.isArray(placement.siblingOrder)
        || !(anchor?.type === 'folder' ? safeId(anchor.id) : anchor?.type === 'shortcut' && shortcutId(anchor.id))))) {
      throw new Error('快捷方式移动参数无效');
    }
    const movingSet = new Set(ids);
    return this.mutate(libraryPath, revision, async (current, nextRevision) => {
      const recordMap = new Map(current.shortcuts.map(value => [value.id, value]));
      for (let index = 0; index < ids.length; index += 1) {
        const record = recordMap.get(ids[index]);
        if (!record || record.parentId !== baseParents[index]) return { conflict: true };
      }
      const { noop, beforeFolderId, beforeShortcutId } = await validate(structuredClone(current), {
        shortcutId: ids[0], shortcutIds: ids, parentId, placement, destinationTrail
      });
      if (noop) return { affected: [] };
      const moved = ids.map(movingId => ({ ...recordMap.get(movingId), parentId, beforeFolderId, modifiedRevision: nextRevision }));
      const shortcuts = current.shortcuts.filter(value => !movingSet.has(value.id));
      const at = beforeShortcutId ? shortcuts.findIndex(value => value.id === beforeShortcutId) : shortcuts.length;
      shortcuts.splice(at, 0, ...moved);
      return { shortcuts, affected: moved };
    }, beforeCommit);
  }

  async remove({ libraryPath, revision, shortcutIds, expectedRecords }, validate = async () => {}, beforeCommit) {
    if (expectedRecords !== undefined) {
      if (shortcutIds !== undefined || revision !== undefined || !validBatch(expectedRecords, record =>
        object(record) && shortcutId(record.id) && safeRevision(record.modifiedRevision)
        && (!Object.hasOwn(record, 'parentId') || safeEndpoint(record.parentId)))
        || new Set(expectedRecords.map(record => record.id)).size !== expectedRecords.length) {
        throw new Error('快捷方式撤销参数无效');
      }
      return this.removeMatching(libraryPath, ANY_REVISION, async current => {
        await validate();
        const records = new Map(current.shortcuts.map(record => [record.id, record]));
        const matches = expectedRecords.every(expected => {
          const record = records.get(expected.id);
          return record?.modifiedRevision === expected.modifiedRevision
            && (!Object.hasOwn(expected, 'parentId') || record.parentId === expected.parentId);
        });
        return matches ? new Set(expectedRecords.map(record => record.id)) : null;
      }, beforeCommit);
    }
    if (!validBatch(shortcutIds, shortcutId)) throw new Error('快捷方式移除参数无效');
    return this.removeMatching(libraryPath, revision, async () => {
      await validate();
      return new Set(shortcutIds);
    }, beforeCommit);
  }

  async cleanupBroken({ libraryPath, revision, expectedShortcutIds }, findCleanable, beforeCommit) {
    if (!Array.isArray(expectedShortcutIds) || !expectedShortcutIds.every(shortcutId)) {
      throw new Error('快捷方式清理参数无效');
    }
    return this.removeMatching(libraryPath, revision, async current => {
      const ids = new Set(await findCleanable(current));
      if (ids.size !== expectedShortcutIds.length || new Set(expectedShortcutIds).size !== ids.size
        || !expectedShortcutIds.every(id => ids.has(id))) {
        throw new Error('失效快捷方式已变化，请重新预览后确认');
      }
      return ids;
    }, beforeCommit);
  }

  async removeMatching(libraryPath, revision, findIds, beforeCommit) {
    return this.mutate(libraryPath, revision, async current => {
      const ids = await findIds(structuredClone(current));
      if (!ids) return { conflict: true };
      return {
        shortcuts: current.shortcuts.filter(record => !ids.has(record.id)),
        affected: current.shortcuts.filter(record => ids.has(record.id))
      };
    }, beforeCommit);
  }

  async mutate(libraryPath, revision, change, beforeCommit) {
    const key = libraryKey(libraryPath);
    if (revision !== ANY_REVISION && !safeRevision(revision)) throw new Error('快捷方式修订参数无效');
    const operation = this.queue.then(async () => {
      await this.load();
      const current = this.data.libraries[key] || emptyLibrary();
      if (revision !== ANY_REVISION && current.revision !== revision) return { conflict: true, ...structuredClone(current) };
      const nextRevision = current.revision + 1;
      const { shortcuts, affected, conflict } = await change(current, nextRevision);
      if (conflict) return { conflict: true, ...structuredClone(current) };
      if (!affected.length) return { ok: true, ...structuredClone(current), affected: [] };
      if (!safeRevision(nextRevision)) throw new Error('快捷方式修订已达到上限');
      const library = { revision: nextRevision, shortcuts };
      const next = { version: 1, libraries: { ...this.data.libraries, [key]: library } };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      try {
        await writeStateFile(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 });
        const checking = beforeCommit?.();
        if (checking) await checking;
        await fs.rename(temporary, this.filePath);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
      this.data = next;
      return { ok: true, ...structuredClone(library), affected: structuredClone(affected) };
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
}

module.exports = { FolderShortcutStore, libraryKey, normalizeTargets };
