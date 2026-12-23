'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readStateFile, writeStateFile } = require('./json-state-file');
const { safeId, safeEndpoint, safeRevision, validRecord } = require('../src/folder-shortcuts');

const BATCH_LIMIT = 500;
const emptyLibrary = () => ({ revision: 0, shortcuts: [] });
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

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
    if (!safeEndpoint(parentId) || !validBatch(targetFolderIds)) throw new Error('快捷方式创建参数无效');
    const targets = [...new Set(targetFolderIds)];
    return this.mutate(libraryPath, revision, async (current, nextRevision) => {
      await validate(structuredClone(current), { parentId, targetFolderIds: targets });
      const added = targets.map(targetFolderId => ({
        id: `sc_${randomUUID()}`, targetFolderId, parentId, createdRevision: nextRevision,
        modifiedRevision: nextRevision, beforeFolderId: null
      }));
      return { shortcuts: [...current.shortcuts, ...added], affected: added };
    }, beforeCommit);
  }

  async remove({ libraryPath, revision, shortcutIds }, validate = async () => {}, beforeCommit) {
    if (!validBatch(shortcutIds, id => safeId(id) && id.startsWith('sc_'))) throw new Error('快捷方式移除参数无效');
    return this.removeMatching(libraryPath, revision, async () => {
      await validate();
      return new Set(shortcutIds);
    }, beforeCommit);
  }

  async cleanupBroken({ libraryPath, revision, expectedShortcutIds }, findCleanable, beforeCommit) {
    if (!Array.isArray(expectedShortcutIds) || !expectedShortcutIds.every(id => safeId(id) && id.startsWith('sc_'))) {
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
      return {
        shortcuts: current.shortcuts.filter(record => !ids.has(record.id)),
        affected: current.shortcuts.filter(record => ids.has(record.id))
      };
    }, beforeCommit);
  }

  async mutate(libraryPath, revision, change, beforeCommit) {
    const key = libraryKey(libraryPath);
    if (!safeRevision(revision)) throw new Error('快捷方式修订参数无效');
    const operation = this.queue.then(async () => {
      await this.load();
      const current = this.data.libraries[key] || emptyLibrary();
      if (current.revision !== revision) return { conflict: true, ...structuredClone(current) };
      const nextRevision = revision + 1;
      const { shortcuts, affected } = await change(current, nextRevision);
      if (!affected.length) return { ok: true, ...structuredClone(current), affected: [] };
      if (!safeRevision(nextRevision)) throw new Error('快捷方式修订已达到上限');
      const library = { revision: nextRevision, shortcuts };
      const next = { version: 1, libraries: { ...this.data.libraries, [key]: library } };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      try {
        await writeStateFile(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 });
        beforeCommit?.();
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

module.exports = { FolderShortcutStore, libraryKey };
