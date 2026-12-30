'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');

const { listLocalAddresses } = require('./lib/network');
const { getMimeType } = require('./lib/mime');
const { streamZipArchive } = require('./lib/zip-stream');
const { StorageManager, safeResolve } = require('./lib/storage');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PKG_VERSION = '1.0.0';

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT || 8080),
    explicitPort: Boolean(process.env.PORT),
    host: process.env.HOST || '0.0.0.0',
    storageDir: process.env.BEAMDROP_DIR || path.join(os.homedir(), 'BeamDrop Received'),
    pin: process.env.BEAMDROP_PIN ? String(process.env.BEAMDROP_PIN).trim() : '',
    quiet: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') {
      opts.port = Number(argv[++i]);
      opts.explicitPort = true;
    } else if (a === '--dir' || a === '-d') {
      opts.storageDir = argv[++i];
    } else if (a === '--pin') {
      opts.pin = String(argv[++i] || '').trim();
    } else if (a === '--host') {
      opts.host = argv[++i];
    } else if (a === '--quiet') {
      opts.quiet = true;
    }
  }
  return opts;
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1'
  );
}

function detectDeviceType(ua) {
  const s = String(ua || '').toLowerCase();
  if (/ipad|tablet|playbook|silk/.test(s) || (/android/.test(s) && !/mobile/.test(s))) {
    return 'tablet';
  }
  if (/iphone|ipod|android.*mobile|windows phone|blackberry|opera mini|mobile/.test(s)) {
    return 'phone';
  }
  return 'laptop';
}

function defaultDeviceName(ua, type) {
  const s = String(ua || '');
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/iPad/i.test(s)) return 'iPad';
  if (/Android/i.test(s)) {
    const match = s.match(/Android [^;)]+;\s*([^;)]+?)(?:\s+Build\/|;|\))/i);
    if (match && match[1] && !/wv|Mobile|Linux|K/i.test(match[1].trim())) {
      return match[1].trim().slice(0, 32);
    }
    return type === 'tablet' ? 'Android Tablet' : 'Android Phone';
  }
  if (/Macintosh|Mac OS X/i.test(s)) return 'Mac';
  if (/Windows/i.test(s)) return 'Windows PC';
  if (/CrOS/i.test(s)) return 'Chromebook';
  if (/Linux/i.test(s)) return 'Linux PC';
  return type === 'phone' ? 'Phone' : 'Laptop';
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function formatContentDisposition(type, filename) {
  const clean = String(filename || 'download').replace(/[\r\n"]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_') || 'download';
  const encoded = encodeURIComponent(clean)
    .replace(/['()]/g, escape)
    .replace(/\*/g, '%2A');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function serveFileWithRange(req, res, absPath, { filename, mimeType, disposition = 'inline' }) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return sendJson(res, 404, { error: 'File not found' });
  }

  const total = stat.size;
  const headers = {
    'Content-Type': mimeType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': formatContentDisposition(disposition, filename),
    'Cache-Control': disposition === 'inline' ? 'private, max-age=300' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  if (req.method === 'HEAD') {
    headers['Content-Length'] = total;
    res.writeHead(200, headers);
    res.end();
    return;
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && total > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }

    let start = match[1] === '' ? null : Number(match[1]);
    let end = match[2] === '' ? null : Number(match[2]);

    if (start === null && end !== null) {
      // Suffix range: bytes=-500
      start = Math.max(0, total - end);
      end = total - 1;
    } else if (start !== null && end === null) {
      end = total - 1;
    }

    if (
      start === null ||
      end === null ||
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start >= total ||
      start > end
    ) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }

    end = Math.min(end, total - 1);
    const chunkSize = end - start + 1;

    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunkSize,
    });

    const stream = fs.createReadStream(absPath, {
      start,
      end,
      highWaterMark: 1024 * 1024, // 1 MB buffer for smooth 4K streaming
    });
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  headers['Content-Length'] = total;
  res.writeHead(200, headers);
  if (total === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(absPath, { highWaterMark: 1024 * 1024 });
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function createBeamDropServer(options = {}) {
  const storageDir = path.resolve(options.storageDir || path.join(os.homedir(), 'BeamDrop Received'));
  const storage = new StorageManager(storageDir);
  let pinCode = options.pin ? String(options.pin).trim() : '';
  const validTokens = new Set();
  const sseClients = new Map(); // clientId -> { res, device }
  const progressThrottle = new Map(); // uploadId -> lastBroadcastMs
  let serverPort = Number(options.port || 8080);

  function hashToken() {
    return crypto.randomBytes(24).toString('hex');
  }

  function safePinEqual(a, b) {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }

  function isAuthorized(req, urlObj) {
    if (!pinCode) return true;
    if (isLoopbackAddress(req.socket.remoteAddress)) return true;
    const cookies = parseCookies(req.headers.cookie);
    const token =
      req.headers['x-beamdrop-token'] ||
      cookies.beamdrop_token ||
      urlObj.searchParams.get('token') ||
      '';
    return Boolean(token && validTokens.has(token));
  }

  function serializeDevices() {
    const byId = new Map();
    for (const entry of sseClients.values()) {
      byId.set(entry.device.id, entry.device);
    }
    return Array.from(byId.values()).sort(
      (a, b) => new Date(a.connectedAt).getTime() - new Date(b.connectedAt).getTime()
    );
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [cid, entry] of sseClients.entries()) {
      try {
        if (!entry.res.destroyed && !entry.res.writableEnded) {
          entry.res.write(payload);
        } else {
          sseClients.delete(cid);
        }
      } catch {
        sseClients.delete(cid);
      }
    }
  }

  function openFolderInOS(dirPath) {
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = 'explorer';
      args = [dirPath];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [dirPath];
    } else {
      cmd = 'xdg-open';
      args = [dirPath];
    }
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  const server = http.createServer(async (req, res) => {
    // Allow unlimited transfer duration for huge 4K videos / archives over hotspot
    req.setTimeout(0);
    res.setTimeout(0);

    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendJson(res, 400, { error: 'Malformed URL' });
    }

    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    try {
      // --- Public Info & Auth Routes ---
      if (method === 'GET' && pathname === '/api/info') {
        const isHost = isLoopbackAddress(req.socket.remoteAddress);
        const authed = isAuthorized(req, urlObj);
        return sendJson(res, 200, {
          name: 'BeamDrop',
          version: PKG_VERSION,
          port: serverPort,
          addresses: listLocalAddresses(serverPort),
          storageDir: isHost ? storageDir : path.basename(storageDir),
          pinRequired: Boolean(pinCode),
          authorized: authed,
          isHost,
          deviceCount: serializeDevices().length,
          maxFileSize: null, // Unlimited!
          chunkSize: 8 * 1024 * 1024, // 8 MB recommended chunk
        });
      }

      if (method === 'POST' && pathname === '/api/auth/verify') {
        const body = await readJsonBody(req);
        if (!pinCode) {
          return sendJson(res, 200, { ok: true, authorized: true });
        }
        if (safePinEqual(body.pin || '', pinCode)) {
          const token = hashToken();
          validTokens.add(token);
          return sendJson(
            res,
            200,
            { ok: true, authorized: true, token },
            {
              'Set-Cookie': `beamdrop_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`,
            }
          );
        }
        return sendJson(res, 403, { ok: false, error: 'Incorrect PIN' });
      }

      // --- Protected API Routes ---
      if (pathname.startsWith('/api/')) {
        if (!isAuthorized(req, urlObj)) {
          return sendJson(res, 401, { error: 'PIN required', pinRequired: true });
        }

        // SSE Real-time Event Stream
        if (method === 'GET' && pathname === '/api/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          res.flushHeaders?.();

          const ua = req.headers['user-agent'] || '';
          const typeParam = urlObj.searchParams.get('type');
          const deviceType =
            typeParam === 'phone' || typeParam === 'tablet' || typeParam === 'laptop'
              ? typeParam
              : detectDeviceType(ua);
          const deviceId = (urlObj.searchParams.get('deviceId') || crypto.randomUUID()).slice(0, 80);
          const customName = (urlObj.searchParams.get('name') || '').trim().slice(0, 32);
          const clientKey = crypto.randomUUID();
          const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

          const device = {
            id: deviceId,
            name: customName || defaultDeviceName(ua, deviceType),
            type: deviceType,
            ip: remoteIp || 'local',
            isHost: isLoopbackAddress(req.socket.remoteAddress),
            connectedAt: new Date().toISOString(),
          };

          sseClients.set(clientKey, { res, device });

          const initPayload = {
            files: storage.listFiles(),
            notes: storage.listNotes(),
            devices: serializeDevices(),
            pinRequired: Boolean(pinCode),
          };
          res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);
          broadcast('devices', serializeDevices());

          const heartbeat = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) {
              res.write(': ping\n\n');
            }
          }, 20000);

          req.on('close', () => {
            clearInterval(heartbeat);
            sseClients.delete(clientKey);
            broadcast('devices', serializeDevices());
          });
          return;
        }

        // Update device nickname
        if (method === 'POST' && pathname === '/api/device') {
          const body = await readJsonBody(req);
          const deviceId = String(body.deviceId || '').slice(0, 80);
          const newName = String(body.name || '').trim().slice(0, 32);
          if (!deviceId || !newName) {
            return sendJson(res, 400, { error: 'deviceId and name required' });
          }
          for (const entry of sseClients.values()) {
            if (entry.device.id === deviceId) {
              entry.device.name = newName;
            }
          }
          const devices = serializeDevices();
          broadcast('devices', devices);
          return sendJson(res, 200, { ok: true, devices });
        }

        // Settings (PIN toggle)
        if (method === 'POST' && pathname === '/api/settings') {
          const isHost = isLoopbackAddress(req.socket.remoteAddress);
          if (!isHost && pinCode) {
            return sendJson(res, 403, { error: 'Only the host laptop can change PIN settings' });
          }
          const body = await readJsonBody(req);
          if (typeof body.pin === 'string') {
            const cleaned = body.pin.trim();
            if (cleaned.length > 0 && (cleaned.length < 4 || cleaned.length > 12)) {
              return sendJson(res, 400, { error: 'PIN must be 4 to 12 characters (or empty to disable)' });
            }
            pinCode = cleaned;
            validTokens.clear();
            broadcast('settings', { pinRequired: Boolean(pinCode) });
          }
          return sendJson(res, 200, { ok: true, pinRequired: Boolean(pinCode) });
        }

        // Open received folder on host laptop
        if (method === 'POST' && pathname === '/api/open-folder') {
          if (!isLoopbackAddress(req.socket.remoteAddress)) {
            return sendJson(res, 403, { error: 'Available only on the host laptop' });
          }
          const opened = openFolderInOS(storageDir);
          return sendJson(res, 200, { ok: opened, storageDir });
        }

        // --- Files Listing & Deletion ---
        if (method === 'GET' && pathname === '/api/files') {
          return sendJson(res, 200, { files: storage.listFiles() });
        }

        if (method === 'POST' && pathname === '/api/files/clear') {
          const count = storage.clearAllFiles();
          broadcast('files:cleared', { count });
          return sendJson(res, 200, { ok: true, count });
        }

        const fileMatch = /^\/api\/files\/([^/]+)(?:\/(stream|download))?$/.exec(pathname);
        if (fileMatch) {
          const fileId = decodeURIComponent(fileMatch[1]);
          const action = fileMatch[2];

          if (method === 'DELETE' && !action) {
            const removed = storage.deleteFile(fileId);
            if (!removed) return sendJson(res, 404, { error: 'File not found' });
            broadcast('file:deleted', { id: fileId });
            return sendJson(res, 200, { ok: true, id: fileId });
          }

          if ((method === 'GET' || method === 'HEAD') && (action === 'stream' || action === 'download')) {
            const item = storage.getFile(fileId);
            if (!item) return sendJson(res, 404, { error: 'File not found' });
            return serveFileWithRange(req, res, item.absPath, {
              filename: item.meta.name,
              mimeType: item.meta.mimeType,
              disposition: action === 'download' ? 'attachment' : 'inline',
            });
          }
        }

        // --- Streaming ZIP / Multi-file Download ---
        if ((method === 'GET' || method === 'POST') && pathname === '/api/download-zip') {
          let ids = [];
          if (method === 'GET') {
            const q = urlObj.searchParams.get('ids');
            if (q) ids = q.split(',').map((s) => s.trim()).filter(Boolean);
          } else {
            const body = await readJsonBody(req);
            if (Array.isArray(body.ids)) ids = body.ids.map(String);
          }

          const allFiles = storage.listFiles();
          const selected = ids.length > 0
            ? allFiles.filter((f) => ids.includes(f.id))
            : allFiles;

          if (selected.length === 0) {
            return sendJson(res, 404, { error: 'No files selected' });
          }

          const entries = [];
          for (const f of selected) {
            const item = storage.getFile(f.id);
            if (item) {
              entries.push({
                entryName: item.meta.relativePath || item.meta.name,
                filePath: item.absPath,
                size: item.meta.size,
                mtime: new Date(item.meta.createdAt),
              });
            }
          }

          if (entries.length === 0) {
            return sendJson(res, 404, { error: 'Files no longer exist on disk' });
          }

          const stamp = new Date().toISOString().slice(0, 10);
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': formatContentDisposition('attachment', `BeamDrop-${stamp}.zip`),
            'Cache-Control': 'no-store',
          });

          try {
            await streamZipArchive(entries, res);
            res.end();
          } catch {
            if (!res.writableEnded) res.destroy();
          }
          return;
        }

        // --- Unlimited Resumable Binary Streaming Upload ---
        if (method === 'POST' && pathname === '/api/upload/init') {
          const body = await readJsonBody(req);
          const result = storage.createUploadSession({
            filename: body.filename || 'unnamed_file',
            size: body.size ?? 0,
            mimeType: body.mimeType || '',
            sender: body.sender || 'Device',
            senderType: body.senderType || detectDeviceType(req.headers['user-agent']),
            clientKey: body.clientKey || null,
          });
          return sendJson(res, 200, result);
        }

        const uploadMatch = /^\/api\/upload\/([^/]+)(?:\/(chunk|complete|status))?$/.exec(pathname);
        if (uploadMatch) {
          const uploadId = decodeURIComponent(uploadMatch[1]);
          const sub = uploadMatch[2];

          if (method === 'GET' && sub === 'status') {
            const s = storage.getUploadSession(uploadId);
            if (!s) return sendJson(res, 404, { error: 'Upload session not found' });
            return sendJson(res, 200, {
              uploadId: s.id,
              receivedBytes: s.receivedBytes,
              totalSize: s.totalSize,
              name: s.name,
            });
          }

          if (method === 'PUT' && sub === 'chunk') {
            const session = storage.getUploadSession(uploadId);
            if (!session) return sendJson(res, 404, { error: 'Upload session not found' });

            const offsetHeader = req.headers['x-offset'];
            const offset = offsetHeader !== undefined ? Number(offsetHeader) : session.receivedBytes;

            const result = await storage.appendChunkStream(uploadId, offset, req, true);

            // Throttled live progress broadcast so other devices see incoming file speed
            const now = Date.now();
            const last = progressThrottle.get(uploadId) || 0;
            if (now - last > 300 || result.receivedBytes >= result.totalSize) {
              progressThrottle.set(uploadId, now);
              broadcast('transfer:progress', {
                uploadId,
                name: session.name,
                sender: session.sender,
                senderType: session.senderType,
                receivedBytes: result.receivedBytes,
                totalSize: result.totalSize,
              });
            }
            return sendJson(res, 200, result);
          }

          if (method === 'POST' && sub === 'complete') {
            const meta = storage.finalizeUpload(uploadId);
            progressThrottle.delete(uploadId);
            broadcast('transfer:done', { uploadId, fileId: meta.id });
            broadcast('file:added', meta);
            return sendJson(res, 200, { ok: true, file: meta });
          }

          if (method === 'DELETE' && !sub) {
            progressThrottle.delete(uploadId);
            const removed = storage.abortUpload(uploadId);
            broadcast('transfer:done', { uploadId, aborted: true });
            return sendJson(res, 200, { ok: removed });
          }
        }

        // --- Instant Shared Clipboard / Notes ---
        if (method === 'GET' && pathname === '/api/notes') {
          return sendJson(res, 200, { notes: storage.listNotes() });
        }

        if (method === 'POST' && pathname === '/api/notes') {
          const body = await readJsonBody(req);
          const note = storage.addNote({
            text: body.text,
            sender: body.sender || 'Device',
            senderType: body.senderType || detectDeviceType(req.headers['user-agent']),
          });
          broadcast('note:added', note);
          return sendJson(res, 201, { ok: true, note });
        }

        if (method === 'POST' && pathname === '/api/notes/clear') {
          storage.clearNotes();
          broadcast('notes:cleared', {});
          return sendJson(res, 200, { ok: true });
        }

        const noteMatch = /^\/api\/notes\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && noteMatch) {
          const id = decodeURIComponent(noteMatch[1]);
          const ok = storage.deleteNote(id);
          if (!ok) return sendJson(res, 404, { error: 'Note not found' });
          broadcast('note:deleted', { id });
          return sendJson(res, 200, { ok: true, id });
        }

        return sendJson(res, 404, { error: 'API route not found' });
      }

      // --- Static Web UI (100% offline, zero external CDNs) ---
      if (method === 'GET' || method === 'HEAD') {
        const cleanPath = pathname === '/' ? '/index.html' : pathname;
        let absPath;
        try {
          absPath = safeResolve(PUBLIC_DIR, '.' + decodeURIComponent(cleanPath));
        } catch {
          return sendJson(res, 403, { error: 'Forbidden' });
        }

        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
          const ext = path.extname(absPath).toLowerCase();
          const mime = getMimeType(absPath);
          const stat = fs.statSync(absPath);
          const cache =
            ext === '.html' || absPath.endsWith('sw.js')
              ? 'no-cache'
              : 'public, max-age=3600';
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': stat.size,
            'Cache-Control': cache,
            'X-Content-Type-Options': 'nosniff',
          });
          if (method === 'HEAD') return res.end();
          fs.createReadStream(absPath).pipe(res);
          return;
        }

        // SPA fallback for unknown non-API paths
        const indexPath = path.join(PUBLIC_DIR, 'index.html');
        if (fs.existsSync(indexPath)) {
          const stat = fs.statSync(indexPath);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': stat.size,
            'Cache-Control': 'no-cache',
          });
          if (method === 'HEAD') return res.end();
          fs.createReadStream(indexPath).pipe(res);
          return;
        }
      }

      sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      const status = err.status || 500;
      if (!res.headersSent) {
        sendJson(res, status, {
          error: err.message || 'Internal server error',
          ...(err.expectedOffset !== undefined ? { expectedOffset: err.expectedOffset } : {}),
        });
      } else {
        res.destroy();
      }
    }
  });

  // Disable Nagle's algorithm & server timeouts for maximum LAN throughput
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;
  server.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  function setPort(p) {
    serverPort = p;
  }

  return { server, storage, setPort, getPort: () => serverPort };
}

function listenWithFallback(server, host, port, allowFallback) {
  return new Promise((resolve, reject) => {
    const attempt = (currentPort, remaining) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE' && allowFallback && remaining > 0) {
          attempt(currentPort + 1, remaining - 1);
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : currentPort);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(currentPort, host);
    };
    attempt(port, 15);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { server, setPort } = createBeamDropServer(opts);
  const actualPort = await listenWithFallback(server, opts.host, opts.port, !opts.explicitPort);
  setPort(actualPort);

  if (!opts.quiet) {
    const addrs = listLocalAddresses(actualPort);
    const primary = addrs[0];
    console.log('');
    console.log('  BeamDrop — Offline High-Speed Hotspot File & Video Sharing');
    console.log('  ──────────────────────────────────────────────────────────');
    console.log(`  Save folder : ${path.resolve(opts.storageDir)}`);
    console.log(`  Laptop URL  : http://localhost:${actualPort}`);
    console.log(`  Phone URL   : ${primary.url}  (${primary.label})`);
    if (addrs.length > 1) {
      for (const a of addrs.slice(1)) {
        console.log(`  Alt URL     : ${a.url}  (${a.label})`);
      }
    }
    if (opts.pin) {
      console.log(`  PIN lock    : Enabled (${opts.pin})`);
    }
    console.log('  ──────────────────────────────────────────────────────────');
    console.log('  1. Turn on your Phone Wi-Fi Hotspot (no mobile data needed)');
    console.log('  2. Connect your Laptop to that hotspot');
    console.log('  3. Open the Phone URL above or scan the QR code on screen');
    console.log('');
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Failed to start BeamDrop:', err.message);
    process.exit(1);
  });
}

module.exports = { createBeamDropServer };
