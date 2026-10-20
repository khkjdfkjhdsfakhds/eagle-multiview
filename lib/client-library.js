'use strict';

// The library snapshot windows and web clients receive. Eagle's folder objects
// carry its own view state as well (about 4.3 MB for 5,900 folders here, a
// third of it the cover markup), and every snapshot is copied to each window.
// The main process keeps Eagle's objects (folder covers are resolved from
// `covers` there); clients get the folders without the fields no client reads.

// Eagle-internal view state: layout guides and styles, the item list caches,
// its own sidebar's expansion and Angular bookkeeping.
const OMITTED_FOLDER_FIELDS = new Set([
  'guidelines', 'styles', 'images', 'imagesMappings', 'vstype', 'isVisible', 'isExpand', 'newFolderName', '$$hashKey'
]);

// Clients only ask whether a folder has a cover (covers.length); the main
// process serves the image. Each cover markup becomes the item id it shows,
// so a changed cover still changes the snapshot.
function coverMark(markup) {
  if (typeof markup !== 'string') return '';
  const match = markup.match(/\/images\/([^/]+)\.info\//);
  return match ? match[1] : '';
}

function clientFolder(folder, { children = true } = {}) {
  if (!folder || typeof folder !== 'object') return folder;
  const result = {};
  for (const [key, value] of Object.entries(folder)) {
    if (OMITTED_FOLDER_FIELDS.has(key)) continue;
    if (key === 'children') result.children = children && Array.isArray(value) ? clientFolders(value) : [];
    else if (key === 'covers') result.covers = Array.isArray(value) ? value.map(coverMark) : value;
    else result[key] = value;
  }
  return result;
}

function clientFolders(folders) {
  return Array.isArray(folders) ? folders.map(folder => clientFolder(folder)) : folders;
}

// Built per call, once per broadcast: a cache keyed on the tree would miss
// folder objects patched in place by a caller.
function clientLibrary(library) {
  if (!library || typeof library !== 'object') return library;
  const result = { ...library };
  if (Array.isArray(library.folders)) result.folders = clientFolders(library.folders);
  return result;
}

module.exports = { clientLibrary, clientFolders, clientFolder, OMITTED_FOLDER_FIELDS };
