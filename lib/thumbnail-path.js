'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { fileInDirectory } = require('./item-paths');

// Eagle's own rule (FileUrlHelper.getThumbnailPath, and getThumbnailPath
// behind /api/item/thumbnail): <library>/images/<id>.info/<name>_thumbnail.png,
// the original <name>.<ext> when the item has no thumbnail, and an SVG's
// original unless forceThumbnail. A custom thumbnail overwrites that same
// _thumbnail.png and clears noThumbnail. The API URI-encodes the name and
// `#`; the client decodes it again, so the raw name is the same path.
function eagleThumbnailPath(libraryPath, item) {
  if (!libraryPath || !item?.id || !item.name) return null;
  const folder = fileInDirectory(path.join(libraryPath, 'images'), `${item.id}.info`);
  if (!folder) return null;
  const original = item.noThumbnail || (item.ext === 'svg' && !item.forceThumbnail);
  return fileInDirectory(folder, original ? `${item.name}.${item.ext}` : `${item.name}_thumbnail.png`);
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Thumbnail paths by item id, least recently used first (B4-11). A miss is
// answered from the item the main process already holds, checked with an
// asynchronous stat; Eagle's API is asked only when that item is unknown or
// its computed file is missing.
class ThumbnailPaths {
  constructor({ limit = 20000, libraryPath = () => null, getItem = () => null, apiPath = async () => null, exists = fileExists } = {}) {
    this.limit = limit;
    this.libraryPath = libraryPath;
    this.getItem = getItem;
    this.apiPath = apiPath;
    this.exists = exists;
    this.paths = new Map();
  }

  get size() { return this.paths.size; }
  get(id) { return this.paths.get(id); }
  delete(id) { return this.paths.delete(id); }
  clear() { this.paths.clear(); }

  remember(id, filePath, libraryPath) {
    // A lookup that outlived a library switch must not fill the new cache.
    if (this.libraryPath() !== libraryPath) return;
    this.paths.delete(id);
    this.paths.set(id, filePath);
    if (this.paths.size > this.limit) this.paths.delete(this.paths.keys().next().value);
  }

  // The thumbnail file for an item id, or null when it does not exist.
  async resolve(id) {
    if (!id) return null;
    const libraryPath = this.libraryPath();
    const local = eagleThumbnailPath(libraryPath, this.getItem(id));
    const cached = this.paths.get(id);
    if (cached && (!local || local === cached)) {
      this.remember(id, cached, libraryPath);
      return await this.exists(cached) ? cached : null;
    }
    // A cached path that no longer matches the item (renamed, thumbnail
    // generated or reset since) is replaced by the item's current one.
    if (local && await this.exists(local)) {
      this.remember(id, local, libraryPath);
      return local;
    }
    if (cached) return await this.exists(cached) ? cached : null;
    const filePath = await this.apiPath(id);
    if (!filePath) return null;
    this.remember(id, filePath, libraryPath);
    return await this.exists(filePath) ? filePath : null;
  }
}

module.exports = { eagleThumbnailPath, fileExists, ThumbnailPaths };
