'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HEIC_EXTENSIONS = new Set(['heic', 'heif', 'hif']);
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const MAX_CONCURRENT_CONVERSIONS = 2;
const CONVERSION_TIMEOUT_MS = 60_000;

function isHeicPath(filePath) {
  return HEIC_EXTENSIONS.has(path.extname(String(filePath || '')).slice(1).toLowerCase());
}

// Chromium cannot decode HEIC and Eagle only stores a ~480 px thumbnail next
// to it, so the preview needs its own full-size JPEG. sips keeps the pixels,
// the colour profile and the EXIF orientation Chromium then applies.
function convertWithSips(source, destination) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', source, '--out', destination], {
      stdio: 'ignore', windowsHide: true, timeout: CONVERSION_TIMEOUT_MS
    });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`sips exited with ${code}`)));
  });
}

// Converted previews live in MultiView's own userData and never touch the
// library. A key covers the path, size and mtime, so a replaced original gets
// a new entry and old entries age out of the size cap.
function createHeicPreviewCache({ directory, convert = convertWithSips, maxBytes = DEFAULT_MAX_BYTES }) {
  const inFlight = new Map();
  const waiting = [];
  let running = 0;

  function withSlot(task) {
    return new Promise((resolve, reject) => {
      const start = () => {
        running += 1;
        Promise.resolve().then(task).then(resolve, reject).finally(() => {
          running -= 1;
          waiting.shift()?.();
        });
      };
      if (running < MAX_CONCURRENT_CONVERSIONS) start();
      else waiting.push(start);
    });
  }

  async function prune(keep) {
    const entries = [];
    for (const name of await fs.readdir(directory)) {
      const full = path.join(directory, name);
      const stat = await fs.stat(full).catch(() => null);
      if (stat?.isFile()) entries.push({ full, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= maxBytes) break;
      if (entry.full === keep) continue;
      await fs.rm(entry.full, { force: true });
      total -= entry.size;
    }
  }

  async function produce(sourcePath, destination) {
    const cached = await fs.stat(destination).catch(() => null);
    if (cached?.size > 0) {
      const now = new Date();
      await fs.utimes(destination, now, now).catch(() => {});
      return destination;
    }
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${destination}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await withSlot(() => convert(sourcePath, temporary));
      await fs.rename(temporary, destination);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
    await prune(destination).catch(() => {});
    return destination;
  }

  // The JPEG's path, or null when the original cannot be converted (the
  // caller then falls back to Eagle's generated image).
  async function resolve(sourcePath) {
    const stat = await fs.stat(sourcePath).catch(() => null);
    if (!stat?.isFile()) return null;
    const key = crypto.createHash('sha256').update(`${sourcePath}\0${stat.size}\0${stat.mtimeMs}`).digest('hex').slice(0, 40);
    if (!inFlight.has(key)) {
      const pending = produce(sourcePath, path.join(directory, `${key}.jpg`)).catch(() => null)
        .finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return inFlight.get(key);
  }

  return { resolve };
}

module.exports = { isHeicPath, convertWithSips, createHeicPreviewCache };
