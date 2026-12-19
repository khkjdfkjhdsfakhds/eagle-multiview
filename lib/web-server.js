'use strict';

// Embedded HTTP server for the optional web client. It serves the same src/
// renderer the Electron windows load (index.html gains web-shim.js at serve
// time), bridges window.eagleMV calls to the shared RPC registry over
// POST /rpc, streams library media with Range support over /media, and pushes
// hub broadcasts to browsers over a dependency-free RFC 6455 WebSocket at
// /events. Everything sits behind an access key: login page + HttpOnly
// session cookie, constant-time comparison, no key → server refuses to start.

const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { mimeForPath } = require('./media-mime');
const { writeStoreZip, storeZipSize, dedupeNames } = require('./zip-stream');
const net = require('node:net');

// DNS rebinding defence: a hostile page can point its own public domain at
// this machine, so only names that cannot belong to an outside party are
// served: IP literals, localhost, single-label LAN names and private
// suffixes (mDNS, router, Tailscale MagicDNS, the reserved .test TLD).
const PRIVATE_HOST_SUFFIXES = ['.local', '.lan', '.home', '.home.arpa', '.internal', '.localdomain', '.ts.net', '.test'];

function hostName(value) {
  const host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']') > 0 ? host.indexOf(']') : undefined);
  const colon = host.lastIndexOf(':');
  return colon > 0 && host.indexOf(':') === colon ? host.slice(0, colon) : host;
}

function isAllowedHost(value) {
  const host = hostName(value).replace(/\.$/, '');
  if (!host) return false;
  if (net.isIP(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  if (!host.includes('.')) return true;
  return PRIVATE_HOST_SUFFIXES.some(suffix => host.endsWith(suffix));
}

// A browser always names the page that sent a cross-site request. Requests
// from this app's own pages carry the same host (or no Origin at all).
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

const ACTIVE_CONTENT_TYPE = /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|application\/xml|text\/xml)\b/i;
// Eagle previews PDFs in its own pdf.js viewer (`pdf-viewer/web/viewer.html`
// inside Eagle's app.asar). Phone and tablet WebViews cannot show a PDF
// <embed>, so web clients open that same viewer, read at runtime from the
// installed Eagle app; nothing of Eagle's is copied into MultiView. Only the
// viewer folder and the jQuery file its page loads are reachable.
const EAGLE_VIEWER_PREFIX = '/eagle-app/';
const EAGLE_VIEWER_FILE = /^(?:pdf-viewer\/(?:build|web)\/[A-Za-z0-9_.\/-]+|js\/vendors\/jquery-1\.8\.0\.min\.js)$/;
const eagleViewerMimeByExtension = Object.freeze({
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  properties: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  gif: 'image/gif',
  ttf: 'font/ttf',
  pfb: 'application/octet-stream',
  bcmap: 'application/octet-stream'
});

const MEDIA_SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

function isJSONRequest(req) {
  return /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
}

const SESSION_COOKIE = 'eaglemv_session';
const RPC_BODY_LIMIT = 8 * 1024 * 1024;
// A valid 5 MB TXT may expand sixfold as JSON escapes. Only text writes get
// this transport allowance; the service still validates decoded content size.
const TEXT_RPC_BODY_LIMIT = 32 * 1024 * 1024;
const UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;
// Request bodies are cut off when they stall, not when they run long: a 2 GB
// upload over slow Wi-Fi outlasts any fixed whole-request limit.
const UPLOAD_IDLE_TIMEOUT_MS = 120000;
// How long an upload that matched existing items waits for the duplicate choice.
const PENDING_UPLOAD_TTL_MS = 10 * 60 * 1000;
// A prepared export must start within two minutes; once started, its token
// lives on so an interrupted download can resume.
const EXPORT_RESUME_MS = 60 * 60 * 1000;
const BODY_IDLE_TIMEOUT_MS = 30000;
const EXPORT_TOTAL_LIMIT = 3.5 * 1024 * 1024 * 1024;
const EXPORT_ID_LIMIT = 500;

function attachmentHeader(filename) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_MAX_FRAME = 1024 * 1024;
const WS_PING_INTERVAL_MS = 30000;
const WS_IDLE_TIMEOUT_MS = 75000;
const LOGIN_FAILURE_DELAY_MS = 800;

const staticMimeByExtension = Object.freeze({
  webmanifest: 'application/manifest+json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8'
});

// The access key a person types on their phone: 16 random letters/digits in
// groups of four, skipping lookalikes (0/O, 1/I/L).
function generateAccessKey() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map(byte => alphabet[byte % alphabet.length]);
  return [0, 4, 8, 12].map(offset => chars.slice(offset, offset + 4).join('')).join('-');
}

function timingSafeKeyMatch(candidate, accessKey) {
  const a = crypto.createHash('sha256').update(String(candidate || '')).digest();
  const b = crypto.createHash('sha256').update(String(accessKey || '')).digest();
  return crypto.timingSafeEqual(a, b);
}

// The session cookie is derived from the access key instead of stored server
// side: one login survives app restarts, and resetting the key instantly
// invalidates every device. It never reveals the key itself.
function deriveSessionToken(accessKey) {
  return crypto.createHmac('sha256', String(accessKey || '')).update('eaglemv-web-session-v1').digest('hex');
}

// Serve-time rewrite of the desktop index.html: load web-shim.js before every
// renderer script so window.eagleMV exists, swap the eaglemv: CSP entries for
// same-origin /media plus WebSocket connections, and add the PWA/home-screen
// tags (manifest for Android, apple-* for iOS) only the web build wants.
function transformIndexHTML(html) {
  const csp = "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:";
  const headExtras = [
    // Manifests are fetched with credentials omitted unless this says
    // otherwise — without it the session cookie never goes along, the request
    // 401s and "add to home screen" silently does nothing.
    '<link rel="manifest" href="manifest.webmanifest" crossorigin="use-credentials">',
    '<link rel="apple-touch-icon" href="brand-icon.png">',
    // Without this the browser probes /favicon.ico, which the server does not
    // serve; the tab shows a blank page icon and every load logs a 404.
    '<link rel="icon" href="brand-icon.png">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="mobile-web-app-capable" content="yes">',
    // Not black-translucent: in a home-screen web app that makes height: 100%
    // and every fixed element's bottom stop one status-bar height short of the
    // screen, leaving a blank strip under the status bar.
    '<meta name="apple-mobile-web-app-status-bar-style" content="black">',
    '<meta name="theme-color" content="#111317">'
  ].join('\n  ');
  return String(html)
    .replace(/(<meta http-equiv="Content-Security-Policy" content=")[^"]*(")/, `$1${csp}$2`)
    .replace('</head>', `  ${headExtras}\n</head>`)
    .replace(/(\s*)(<script src=)/, `$1<script src="web-shim.js"></script>$1$2`);
}

// Range: bytes=a-b | a- | -suffix. Returns {start,end}, null to serve the
// whole file, or 'invalid' for an unsatisfiable/malformed header (416).
function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) return match ? 'invalid' : null;
  let start;
  let end;
  if (match[1]) {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  } else {
    const suffix = Math.min(Number(match[2]), size);
    start = size - suffix;
    end = size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return 'invalid';
  return { start, end };
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

const loginPageHTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Eagle MultiView · Web 访问</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #111317; color: #e8eaed; font: 15px/1.6 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .card { width: min(340px, calc(100vw - 48px)); background: #1a1d23; border: 1px solid #2a2e37;
          border-radius: 14px; padding: 28px; box-shadow: 0 18px 48px rgba(0,0,0,.4); }
  h1 { margin: 0 0 6px; font-size: 19px; }
  p { margin: 0 0 18px; color: #9aa1ac; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; background: #111317; color: #e8eaed; border: 1px solid #2f3440;
          border-radius: 8px; padding: 10px 12px; font-size: 15px; letter-spacing: .08em; outline: none; }
  input:focus { border-color: #0072ef; }
  button { width: 100%; margin-top: 14px; background: #0072ef; border: none; color: #fff; border-radius: 8px;
           padding: 10px 12px; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  .error { color: #ff6b6b; font-size: 13px; min-height: 20px; margin-top: 10px; }
</style>
</head>
<body>
<form class="card" id="loginForm">
  <h1>Eagle MultiView</h1>
  <p>输入访问密钥连接到主机资源库。密钥在桌面版菜单“Eagle MultiView › Web 访问…”中查看。</p>
  <input id="keyInput" autocomplete="current-password" type="password" placeholder="XXXX-XXXX-XXXX-XXXX" autofocus>
  <button id="submitButton" type="submit">连接</button>
  <div class="error" id="errorText"></div>
</form>
<script>
Object.defineProperty(window, 'EagleMVBack', {
  configurable: false,
  enumerable: true,
  writable: false,
  value: Object.freeze({
    request() {
      return Object.freeze({ status: 'exit', handled: false, blocked: false, exit: true, action: 'host' });
    }
  })
});
document.getElementById('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = document.getElementById('submitButton');
  const errorText = document.getElementById('errorText');
  button.disabled = true;
  errorText.textContent = '';
  try {
    const response = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: document.getElementById('keyInput').value.trim() })
    });
    const body = await response.json().catch(() => ({}));
    if (body.ok) { location.replace('/'); return; }
    errorText.textContent = body.message || '密钥不正确';
  } catch {
    errorText.textContent = '无法连接主机，请稍后重试';
  }
  button.disabled = false;
});
</script>
</body>
</html>`;

function createWebServer({ srcDir, invoke, resolveMediaPath, eagleViewerRoot = () => null, ensureLibraryPath = async () => {}, accessKey, requireKey = true, uploadImport, uploadDir, onClientGone, logError, loginFailureDelayMs = LOGIN_FAILURE_DELAY_MS, uploadIdleTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS, pendingUploadTtlMs = PENDING_UPLOAD_TTL_MS }) {
  if (!srcDir || !invoke || !resolveMediaPath) throw new Error('createWebServer 缺少必要依赖');
  let currentKey = String(accessKey || '');
  let currentRequireKey = requireKey !== false;
  const clients = new Map();
  const sockets = new Set();
  let nextClientId = -1;
  let indexCache = null;
  let pingTimer = null;
  let listening = false;
  const exportPlans = new Map();
  const pendingUploads = new Map();

  const log = (message, detail) => {
    try {
      logError?.(message, detail);
    } catch {}
  };

  function isAuthenticated(req) {
    if (!currentRequireKey) return true;
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
    const expected = deriveSessionToken(currentKey);
    if (token.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  }

  function safeSrcPath(urlPath) {
    let decoded;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      return null;
    }
    if (decoded.includes('\0') || decoded.includes('..')) return null;
    const resolved = path.normalize(path.join(srcDir, decoded.replace(/^\/+/, '')));
    if (resolved !== srcDir && !resolved.startsWith(srcDir + path.sep)) return null;
    return resolved;
  }

  function sendJSON(res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders
    });
    res.end(body);
  }

  function sendHTML(res, status, html, extraHeaders = {}) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...extraHeaders });
    res.end(html);
  }

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.setTimeout(BODY_IDLE_TIMEOUT_MS, () => {
        reject(new Error('请求体接收超时'));
        req.destroy();
      });
      req.on('data', chunk => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async function serveIndex(res) {
    const indexPath = path.join(srcDir, 'index.html');
    // Cache keyed on mtime: packaged builds never change, dev edits show up
    // without restarting the app.
    const stat = await fsp.stat(indexPath);
    if (!indexCache || indexCache.mtimeMs !== stat.mtimeMs) {
      indexCache = { mtimeMs: stat.mtimeMs, html: transformIndexHTML(await fsp.readFile(indexPath, 'utf8')) };
    }
    sendHTML(res, 200, indexCache.html, { 'Cache-Control': 'no-store' });
  }

  async function serveStatic(res, urlPath) {
    const filePath = safeSrcPath(urlPath);
    if (!filePath) return sendJSON(res, 404, { ok: false, message: 'Not found' });
    let content;
    try {
      content = await fsp.readFile(filePath);
    } catch {
      return sendJSON(res, 404, { ok: false, message: 'Not found' });
    }
    const extension = filePath.split('.').pop().toLowerCase();
    res.writeHead(200, {
      'Content-Type': staticMimeByExtension[extension] || mimeForPath(filePath) || 'application/octet-stream',
      'Content-Length': content.length,
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  }

  async function serveEagleViewer(res, urlPath) {
    let relative;
    try {
      relative = decodeURIComponent(urlPath.slice(EAGLE_VIEWER_PREFIX.length));
    } catch {
      return sendJSON(res, 404, { ok: false, message: 'Not found' });
    }
    const root = await Promise.resolve().then(eagleViewerRoot).catch(() => null);
    if (!root || !EAGLE_VIEWER_FILE.test(relative) || relative.split('/').some(part => part === '..' || part === '.')) {
      return sendJSON(res, 404, { ok: false, message: 'Not found' });
    }
    let content;
    try {
      content = await fsp.readFile(path.join(root, relative));
    } catch {
      return sendJSON(res, 404, { ok: false, message: 'Not found' });
    }
    res.writeHead(200, {
      'Content-Type': eagleViewerMimeByExtension[relative.split('.').pop().toLowerCase()] || 'application/octet-stream',
      'Content-Length': content.length,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  }

  async function serveMedia(req, res, kind, encodedId) {
    let id;
    try {
      id = decodeURIComponent(encodedId);
    } catch {
      return sendJSON(res, 400, { ok: false, message: '无效的素材地址' });
    }
    const filePath = await resolveMediaPath(kind, id);
    const stat = filePath ? await fsp.stat(filePath).catch(() => null) : null;
    if (!stat?.isFile()) return sendJSON(res, 404, { ok: false, message: '找不到素材文件' });
    const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      return res.end();
    }
    const contentType = mimeForPath(filePath) || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      // Library files are untrusted content on this app's origin. Never sniff,
      // and documents that can run script (HTML, SVG, XML) open sandboxed so
      // they cannot call /rpc with the session cookie.
      'X-Content-Type-Options': 'nosniff',
      ...(ACTIVE_CONTENT_TYPE.test(contentType) ? { 'Content-Security-Policy': MEDIA_SANDBOX_CSP } : {}),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': 'private, max-age=60'
    };
    const range = parseRange(req.headers.range, stat.size);
    if (range === 'invalid') {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    const status = range ? 206 : 200;
    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
      headers['Content-Length'] = range.end - range.start + 1;
    } else {
      headers['Content-Length'] = stat.size;
    }
    if (req.method === 'HEAD') {
      res.writeHead(status, headers);
      return res.end();
    }
    res.writeHead(status, headers);
    const stream = fs.createReadStream(filePath, range ? { start: range.start, end: range.end } : undefined);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function handleLogin(req, res) {
    let key = '';
    try {
      const body = await readBody(req, 64 * 1024);
      key = String(JSON.parse(body.toString('utf8') || '{}').key || '');
    } catch {}
    if (currentKey && key && timingSafeKeyMatch(key, currentKey)) {
      const token = deriveSessionToken(currentKey);
      // A year-long cookie: the token only dies when the key is reset.
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000`
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    // One shared brake on brute force: every failed attempt waits before the
    // 401, which caps guessing at ~75 keys/minute per connection pool.
    await new Promise(resolve => setTimeout(resolve, loginFailureDelayMs));
    sendJSON(res, 401, { ok: false, message: '密钥不正确' });
  }

  async function handleRPC(req, res) {
    let payload;
    let bodySize;
    try {
      const body = await readBody(req, TEXT_RPC_BODY_LIMIT);
      bodySize = body.length;
      payload = JSON.parse(body.toString('utf8'));
    } catch (error) {
      return sendJSON(res, 400, { ok: false, message: `无法解析请求：${error.message}` });
    }
    const method = String(payload?.method || '');
    if (bodySize > RPC_BODY_LIMIT && !['text:save', 'text-draft:put'].includes(method)) {
      return sendJSON(res, 413, { ok: false, message: '请求超过 8 MB 限制' });
    }
    const args = Array.isArray(payload?.args) ? payload.args : [];
    const senderId = Number(req.headers['x-eaglemv-client']) || 0;
    try {
      const result = await invoke(method, args, { id: senderId, send: () => {} });
      sendJSON(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (error) {
      sendJSON(res, 200, { ok: false, message: error?.message || 'RPC 调用失败' });
    }
  }

  // Browser uploads: raw file body → staging dir → the shared import
  // pipeline. Eagle copies the file asynchronously after addItems returns,
  // so staging cleanup is delayed (matching the clipboard-paste importer).
  async function handleUpload(req, res, url) {
    if (!uploadImport || !uploadDir) return sendJSON(res, 501, { ok: false, message: '主机未启用上传' });
    const rawName = String(url.searchParams.get('name') || '');
    const name = path.basename(rawName.replaceAll('\0', '')).replace(/^\.+/, '').slice(0, 200);
    if (!name) return sendJSON(res, 400, { ok: false, message: '文件名无效' });
    const folderId = url.searchParams.get('folderId') || null;
    const libraryPath = url.searchParams.get('libraryPath') || null;
    const stagingDir = path.join(uploadDir, crypto.randomBytes(8).toString('hex'));
    await fsp.mkdir(stagingDir, { recursive: true });
    const filePath = path.join(stagingDir, name);
    const cleanup = delayMs => setTimeout(() => {
      fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }, delayMs).unref?.();
    try {
      await new Promise((resolve, reject) => {
        const stream = fs.createWriteStream(filePath);
        let size = 0;
        req.setTimeout(uploadIdleTimeoutMs, () => {
          reject(new Error('上传长时间没有数据，已中止'));
          req.destroy();
          stream.destroy();
        });
        req.on('data', chunk => {
          size += chunk.length;
          if (size > UPLOAD_LIMIT) {
            reject(new Error('文件超过 2GB 上限'));
            req.destroy();
            stream.destroy();
          }
        });
        stream.on('error', reject);
        req.on('error', reject);
        stream.on('finish', resolve);
        req.pipe(stream);
      });
      const origin = Number(req.headers['x-eaglemv-client']) || 0;
      const result = await uploadImport({ paths: [filePath], folderId, libraryPath, waitTimeoutMs: 8000, origin });
      if (result?.needsDuplicateDecision) {
        // The staged file waits for the user's choice on the device that
        // uploaded it; host paths never leave the host (H-08).
        const uploadToken = crypto.randomBytes(16).toString('hex');
        const timer = setTimeout(() => {
          pendingUploads.delete(uploadToken);
          cleanup(0);
        }, pendingUploadTtlMs);
        timer.unref?.();
        pendingUploads.set(uploadToken, { stagingDir, filePath, name, folderId, libraryPath, origin, timer });
        const duplicates = (result.duplicates || []).map(duplicate => ({ name, id: duplicate.id, existingName: duplicate.name, ext: duplicate.ext }));
        return sendJSON(res, 200, { ok: true, result: { canceled: false, needsDuplicateDecision: true, uploadToken, duplicates, rejected: [] } });
      }
      cleanup(result.ready ? 15000 : 5 * 60 * 1000);
      sendJSON(res, 200, { ok: true, result });
    } catch (error) {
      cleanup(0);
      if (!res.headersSent) sendJSON(res, 200, { ok: false, message: error?.message || '上传失败' });
    }
  }

  // Applies the duplicate choice to uploads staged by handleUpload. Tokens are
  // random and single-use; they are not tied to the client id, which changes
  // when the page reconnects (H-09).
  async function handleUploadResolve(req, res) {
    let payload;
    try {
      payload = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
    } catch (error) {
      return sendJSON(res, 400, { ok: false, message: `无法解析请求：${error.message}` });
    }
    const choice = String(payload?.choice || '');
    if (!['use-existing', 'keep-both', 'cancel'].includes(choice)) return sendJSON(res, 400, { ok: false, message: '重复处理方式无效' });
    const origin = Number(req.headers['x-eaglemv-client']) || 0;
    const tokens = [...new Set(Array.isArray(payload?.tokens) ? payload.tokens.map(String) : [])].slice(0, 500);
    const entries = [];
    const missing = [];
    for (const token of tokens) {
      const entry = pendingUploads.get(token);
      if (!entry) { missing.push(token); continue; }
      pendingUploads.delete(token);
      clearTimeout(entry.timer);
      entries.push(entry);
    }
    const remove = (entry, delayMs) => setTimeout(() => {
      fsp.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {});
    }, delayMs).unref?.();
    const result = { canceled: choice === 'cancel', count: 0, ready: 0, ids: [], rejected: missing.map(() => ({ path: '', message: '上传已过期，请重新上传' })), duplicateCount: 0, duplicateFailed: 0 };
    if (choice === 'cancel') {
      for (const entry of entries) remove(entry, 0);
      return sendJSON(res, 200, { ok: true, result });
    }
    // Uploads keep their own target folder and library.
    const groups = new Map();
    for (const entry of entries) {
      const key = JSON.stringify([entry.folderId, entry.libraryPath]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    for (const group of groups.values()) {
      try {
        const imported = await uploadImport({ paths: group.map(entry => entry.filePath), folderId: group[0].folderId, libraryPath: group[0].libraryPath, duplicateChoice: choice, waitTimeoutMs: 8000, origin });
        for (const key of ['count', 'ready', 'duplicateCount', 'duplicateFailed']) result[key] += Number(imported?.[key]) || 0;
        result.ids.push(...(imported?.ids || []));
        result.rejected.push(...(imported?.rejected || []).map(issue => ({ ...issue, path: issue.path ? path.basename(issue.path) : issue.path })));
        if (imported?.nativeDecisionPending) result.nativeDecisionPending = true;
        for (const entry of group) remove(entry, imported?.ready >= group.length ? 15000 : 5 * 60 * 1000);
      } catch (error) {
        result.rejected.push(...group.map(entry => ({ path: entry.name, message: error?.message || '导入失败' })));
        for (const entry of group) remove(entry, 0);
      }
    }
    sendJSON(res, 200, { ok: true, result });
  }

  // Export to the browser device: one file downloads as-is, multiple stream
  // as a STORE zip (media is already compressed; no zip64, so the total is
  // capped and oversized batches are asked to split).
  async function prepareExport(rawIds, libraryPath) {
    const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(id => String(id).trim()).filter(Boolean))];
    if (!ids.length) throw Object.assign(new Error('缺少素材 ID'), { status: 400 });
    if (ids.length > EXPORT_ID_LIMIT) throw Object.assign(new Error('一次最多下载 500 个文件，请减少选择后分批下载'), { status: 400 });
    const entries = [];
    const missingIds = [];
    let total = 0;
    for (const id of ids) {
      await ensureLibraryPath(libraryPath);
      const filePath = await resolveMediaPath('original', id);
      const stat = filePath ? await fsp.stat(filePath).catch(() => null) : null;
      if (!stat?.isFile()) { missingIds.push(id); continue; }
      entries.push({ filePath, size: stat.size, mtime: stat.mtime, mtimeMs: stat.mtimeMs, name: path.basename(filePath) });
      total += stat.size;
    }
    await ensureLibraryPath(libraryPath);
    if (missingIds.length) throw Object.assign(new Error(`${missingIds.length} 个原文件缺失，本次未开始下载；请移除缺失项后重试`), { status: 404, missingIds });
    if (total > EXPORT_TOTAL_LIMIT) throw Object.assign(new Error('一次导出超过 3.5GB，请分批下载'), { status: 400 });
    const names = dedupeNames(entries.map(entry => entry.name));
    entries.forEach((entry, index) => { entry.name = names[index]; });
    return entries;
  }

  async function handleExportPrepare(req, res) {
    try {
      const payload = JSON.parse((await readBody(req, RPC_BODY_LIMIT)).toString('utf8'));
      const entries = await prepareExport(payload?.ids, payload?.libraryPath);
      for (const [token, plan] of exportPlans) if (plan.expires < Date.now()) exportPlans.delete(token);
      if (exportPlans.size >= 128) exportPlans.delete(exportPlans.keys().next().value);
      const token = crypto.randomBytes(24).toString('hex');
      exportPlans.set(token, { entries, expires: Date.now() + 120000 });
      return sendJSON(res, 200, { ok: true, count: entries.length, missing: 0, url: `/export?token=${token}` }, { 'Cache-Control': 'no-store' });
    } catch (error) {
      return sendJSON(res, error.status || 400, { ok: false, message: error.message, missingIds: error.missingIds });
    }
  }

  async function handleExport(req, res, url) {
    let entries;
    try {
      const token = url.searchParams.get('token');
      if (token) {
        const plan = exportPlans.get(token);
        if (!plan || plan.expires < Date.now()) throw Object.assign(new Error('下载准备已过期，请重新选择下载'), { status: 410 });
        // A started download keeps its token so the browser can resume it.
        plan.expires = Math.max(plan.expires, Date.now() + EXPORT_RESUME_MS);
        entries = plan.entries;
        // Never resolve IDs again against a possibly different active library.
        for (const entry of entries) {
          const stat = await fsp.stat(entry.filePath).catch(() => null);
          if (!stat?.isFile() || stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) {
            throw Object.assign(new Error('准备后原文件发生变化，请重新下载'), { status: 409 });
          }
        }
      } else {
        entries = await prepareExport(String(url.searchParams.get('ids') || '').split(','), url.searchParams.get('libraryPath'));
      }
    } catch (error) {
      return sendJSON(res, error.status || 400, { ok: false, message: error.message, missingIds: error.missingIds });
    }
    if (entries.length === 1) {
      const [entry] = entries;
      // A single file resumes with Range; If-Range keeps a resume from
      // splicing two versions of the file together.
      const etag = `"${entry.size.toString(16)}-${Math.floor(entry.mtimeMs).toString(16)}"`;
      const headers = {
        'Content-Type': mimeForPath(entry.filePath) || 'application/octet-stream',
        'Content-Disposition': attachmentHeader(entry.name),
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Last-Modified': new Date(entry.mtimeMs).toUTCString()
      };
      const ifRange = req.headers['if-range'];
      const range = !ifRange || ifRange === etag ? parseRange(req.headers.range, entry.size) : null;
      if (range === 'invalid') {
        res.writeHead(416, { 'Content-Range': `bytes */${entry.size}` });
        res.end();
        return;
      }
      if (range) {
        res.writeHead(206, { ...headers, 'Content-Length': range.end - range.start + 1, 'Content-Range': `bytes ${range.start}-${range.end}/${entry.size}` });
      } else res.writeHead(200, { ...headers, 'Content-Length': entry.size });
      const stream = fs.createReadStream(entry.filePath, range ? { start: range.start, end: range.end } : {});
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': storeZipSize(entries),
      'Content-Disposition': attachmentHeader(`EagleMultiView-${entries.length}项.zip`)
    });
    try {
      await writeStoreZip(res, entries);
      res.end();
    } catch (error) {
      log(`导出打包失败：${error.message}`, error);
      res.destroy();
    }
  }

  // --- RFC 6455 framing -----------------------------------------------------

  function encodeFrame(opcode, payload = Buffer.alloc(0)) {
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    return Buffer.concat([header, payload]);
  }

  function createClient(socket) {
    const clientId = nextClientId--;
    let buffer = Buffer.alloc(0);
    let closed = false;
    const client = {
      id: clientId,
      lastSeen: Date.now(),
      sendText(text) {
        if (!closed && socket.writable) socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
      },
      ping() {
        if (!closed && socket.writable) socket.write(encodeFrame(0x9));
      },
      destroy() {
        if (closed) return;
        closed = true;
        try {
          if (socket.writable) socket.write(encodeFrame(0x8, Buffer.from([0x03, 0xe8])));
        } catch {}
        socket.destroy();
        clients.delete(clientId);
        try {
          onClientGone?.(clientId);
        } catch {}
      }
    };
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const fin = (buffer[0] & 0x80) !== 0;
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const big = buffer.readBigUInt64BE(2);
          if (big > BigInt(WS_MAX_FRAME)) return client.destroy();
          length = Number(big);
          offset = 10;
        }
        if (length > WS_MAX_FRAME || !masked || !fin) return client.destroy();
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = buffer.subarray(offset + 4, offset + 4 + length);
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
        buffer = buffer.subarray(offset + 4 + length);
        client.lastSeen = Date.now();
        if (opcode === 0x8) return client.destroy();
        if (opcode === 0x9 && socket.writable) socket.write(encodeFrame(0xa, payload));
        // 0xA pong refreshes lastSeen above; text/binary payloads are ignored
        // in phase 0 (browsers only listen on this channel).
      }
    });
    socket.on('error', () => client.destroy());
    socket.on('close', () => client.destroy());
    // http.Server upgrade sockets allow half-open: a client FIN only fires
    // 'end', so treat it as a full disconnect or the client entry leaks.
    socket.on('end', () => client.destroy());
    return client;
  }

  function handleUpgrade(req, socket) {
    if (!isAllowedHost(req.headers.host) || !isSameOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.url !== '/events' || !isAuthenticated(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ].join('\r\n'));
    socket.setNoDelay(true);
    const client = createClient(socket);
    clients.set(client.id, client);
    client.sendText(JSON.stringify({ channel: 'web:hello', payload: { clientId: client.id } }));
  }

  // --- routing --------------------------------------------------------------

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const urlPath = url.pathname;
    if (!isAllowedHost(req.headers.host)) return sendJSON(res, 403, { ok: false, message: '不允许的主机名' });
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOrigin(req)) {
      return sendJSON(res, 403, { ok: false, message: '拒绝跨站请求' });
    }
    if (urlPath === '/health/session' && req.method === 'GET') {
      const authenticated = isAuthenticated(req);
      return sendJSON(res, authenticated ? 200 : 401, {
        ok: true,
        online: true,
        authenticated
      }, { 'Cache-Control': 'no-store' });
    }
    if (urlPath === '/login') {
      if (req.method === 'POST') return handleLogin(req, res);
      if (isAuthenticated(req)) {
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
      return sendHTML(res, 200, loginPageHTML, { 'Cache-Control': 'no-store' });
    }
    if (!isAuthenticated(req)) {
      if (urlPath === '/' || urlPath === '/index.html') {
        res.writeHead(302, { Location: '/login' });
        return res.end();
      }
      return sendJSON(res, 401, { ok: false, message: '未登录' });
    }
    // Forms can post text/plain or files cross-site without a preflight; JSON
    // bodies and the client header cannot, so these writes require them.
    if ((urlPath === '/rpc' || urlPath === '/export/prepare' || urlPath === '/upload/resolve') && req.method === 'POST' && !isJSONRequest(req)) {
      return sendJSON(res, 415, { ok: false, message: '请求必须是 JSON' });
    }
    if ((urlPath === '/upload' || urlPath === '/upload/resolve') && req.method === 'POST' && !req.headers['x-eaglemv-client']) {
      return sendJSON(res, 403, { ok: false, message: '缺少客户端标识' });
    }
    if (urlPath === '/rpc' && req.method === 'POST') return handleRPC(req, res);
    if (urlPath === '/upload' && req.method === 'POST') return handleUpload(req, res, url);
    if (urlPath === '/upload/resolve' && req.method === 'POST') return handleUploadResolve(req, res);
    if (urlPath === '/export/prepare' && req.method === 'POST') return handleExportPrepare(req, res);
    if (urlPath === '/export' && req.method === 'GET') return handleExport(req, res, url);
    const mediaMatch = /^\/media\/(thumb|original|preview|folder)\/(.+)$/.exec(urlPath);
    if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      return serveMedia(req, res, mediaMatch[1], mediaMatch[2]);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJSON(res, 405, { ok: false, message: 'Method not allowed' });
    if (urlPath.startsWith(EAGLE_VIEWER_PREFIX)) return serveEagleViewer(res, urlPath);
    if (urlPath === '/' || urlPath === '/index.html') return serveIndex(res);
    return serveStatic(res, urlPath);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(error => {
      log(`Web 请求处理失败：${req.method} ${req.url}`, error);
      if (!res.headersSent) sendJSON(res, 500, { ok: false, message: error?.message || '服务器内部错误' });
      else res.destroy();
    });
  });
  // Node's default 300 s whole-request limit would cut large uploads; bodies
  // use the idle timeouts above, and headers keep Node's own headersTimeout.
  server.requestTimeout = 0;
  server.on('upgrade', (req, socket) => {
    try {
      handleUpgrade(req, socket);
    } catch (error) {
      log('WebSocket 升级失败', error);
      socket.destroy();
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return {
    get listening() {
      return listening;
    },
    get clientCount() {
      return clients.size;
    },
    setAccessKey(nextKey) {
      currentKey = String(nextKey || '');
      // Derived session tokens die with the old key; live sockets get kicked.
      for (const client of clients.values()) client.destroy();
    },
    setRequireKey(next) {
      currentRequireKey = next !== false;
      if (currentRequireKey) for (const client of clients.values()) client.destroy();
    },
    broadcast(channel, payload) {
      if (!clients.size) return;
      const message = JSON.stringify({ channel, payload });
      for (const client of clients.values()) client.sendText(message);
    },
    start(port, host) {
      if (!currentKey) return Promise.reject(new Error('未设置访问密钥，Web 服务拒绝启动'));
      return new Promise((resolve, reject) => {
        const onError = error => reject(error);
        server.once('error', onError);
        const onListen = () => {
          server.removeListener('error', onError);
          listening = true;
          pingTimer = setInterval(() => {
            const now = Date.now();
            for (const client of clients.values()) {
              if (now - client.lastSeen > WS_IDLE_TIMEOUT_MS) client.destroy();
              else client.ping();
            }
          }, WS_PING_INTERVAL_MS);
          pingTimer.unref?.();
          resolve(server.address());
        };
        // Omit host by default so Node binds dual-stack (:: with ipv6Only: false,
        // falling back to 0.0.0.0 where IPv6 is unavailable), serving both IPv4
        // and global IPv6 clients while keeping explicit-host callers unchanged.
        if (host) server.listen(port, host, onListen);
        else server.listen(port, onListen);
      });
    },
    stop() {
      listening = false;
      exportPlans.clear();
      for (const entry of pendingUploads.values()) {
        clearTimeout(entry.timer);
        fsp.rm(entry.stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      pendingUploads.clear();
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      for (const client of clients.values()) client.destroy();
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
}

module.exports = {
  isAllowedHost,
  createWebServer,
  generateAccessKey,
  transformIndexHTML,
  parseRange,
  timingSafeKeyMatch,
  SESSION_COOKIE
};
