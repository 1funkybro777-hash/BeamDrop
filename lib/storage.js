'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getMimeType, getCategory, isInlinePreviewable } = require('./mime');

function sanitizeSegment(raw) {
  let s = String(raw || '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim();
  // Strip trailing dots/spaces (Windows compatibility)
  s = s.replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') return '';
  return s.slice(0, 180);
}

function sanitizeRelativePath(rawName) {
  const normalized = String(rawName || 'file').replace(/\\/g, '/');
  const parts = normalized
    .split('/')
    .map(sanitizeSegment)
    .filter(Boolean);
  if (parts.length === 0) return 'unnamed_file';
  return parts.join('/');
}

function safeResolve(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Invalid file path');
  }
  return resolvedTarget;
}

function getUniqueFilePath(baseDir, relPath) {
  const cleanRel = sanitizeRelativePath(relPath);
  const target = safeResolve(baseDir, cleanRel);
  if (!fs.existsSync(target)) {
    return { absPath: target, relPath: cleanRel };
  }

  const parsed = path.posix.parse(cleanRel);
  const dir = parsed.dir;
  const base = parsed.name;
  const ext = parsed.ext;

  let counter = 1;
  while (counter < 10000) {
    const candidateName = `${base} (${counter})${ext}`;
    const candidateRel = dir ? `${dir}/${candidateName}` : candidateName;
    const candidateAbs = safeResolve(baseDir, candidateRel);
    if (!fs.existsSync(candidateAbs)) {
      return { absPath: candidateAbs, relPath: candidateRel };
    }
    counter++;
  }
  const fallbackRel = dir ? `${dir}/${Date.now()}-${base}${ext}` : `${Date.now()}-${base}${ext}`;
  return { absPath: safeResolve(baseDir, fallbackRel), relPath: fallbackRel };
}

function formatMeta(record) {
  const mime = getMimeType(record.name, record.mimeType);
  return {
    id: record.id,
    name: record.name,
    relativePath: record.relativePath,
    size: record.size,
    mimeType: mime,
    category: getCategory(record.name, mime),
    previewType: isInlinePreviewable(record.name, mime),
    sender: record.sender || 'Unknown device',
    senderType: record.senderType || 'device',
    createdAt: record.createdAt,
  };
}

class StorageManager {
  constructor(storageDir) {
    this.storageDir = path.resolve(storageDir);
    this.metaDir = path.join(this.storageDir, '.beamdrop');
    this.partialDir = path.join(this.metaDir, 'partials');
    this.indexPath = path.join(this.metaDir, 'index.json');
    this.sessionsPath = path.join(this.metaDir, 'sessions.json');
    this.notesPath = path.join(this.metaDir, 'notes.json');

    fs.mkdirSync(this.storageDir, { recursive: true });
    fs.mkdirSync(this.partialDir, { recursive: true });

    this.files = this._loadJson(this.indexPath, []);
    this.sessions = this._loadJson(this.sessionsPath, {});
    this.notes = this._loadJson(this.notesPath, []);

    this._reconcileFiles();
  }

  _loadJson(filePath, fallback) {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    } catch {
      // Corrupt metadata shouldn't stop the server
    }
    return fallback;
  }

  _saveJson(filePath, data) {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  _reconcileFiles() {
    // Drop index entries whose files were removed manually on disk
    let changed = false;
    const kept = [];
    for (const f of this.files) {
      try {
        const abs = safeResolve(this.storageDir, f.relativePath);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const stat = fs.statSync(abs);
          if (stat.size !== f.size) {
            f.size = stat.size;
            changed = true;
          }
          kept.push(f);
        } else {
          changed = true;
        }
      } catch {
        changed = true;
      }
    }

    // Also discover files placed manually inside the storage folder
    const knownRels = new Set(kept.map((f) => f.relativePath));
    const walk = (dir, prefix) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name === '.beamdrop') continue;
        const abs = path.join(dir, ent.name);
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          walk(abs, rel);
        } else if (ent.isFile() && !knownRels.has(rel)) {
          const stat = fs.statSync(abs);
          kept.push({
            id: crypto.randomUUID(),
            name: ent.name,
            relativePath: rel,
            size: stat.size,
            mimeType: getMimeType(ent.name),
            sender: 'Host folder',
            senderType: 'laptop',
            createdAt: stat.mtime.toISOString(),
          });
          knownRels.add(rel);
          changed = true;
        }
      }
    };
    walk(this.storageDir, '');

    kept.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    this.files = kept;
    if (changed) this._saveJson(this.indexPath, this.files);
  }

  listFiles() {
    this._reconcileFiles();
    return this.files.map(formatMeta);
  }

  getFile(id) {
    const rec = this.files.find((f) => f.id === id);
    if (!rec) return null;
    const absPath = safeResolve(this.storageDir, rec.relativePath);
    if (!fs.existsSync(absPath)) return null;
    return { record: rec, meta: formatMeta(rec), absPath };
  }

  createUploadSession({ filename, size, mimeType, sender, senderType, clientKey }) {
    const cleanRel = sanitizeRelativePath(filename);
    const totalSize = Number(size);
    if (!Number.isFinite(totalSize) || totalSize < 0) {
      throw new Error('Invalid file size');
    }

    // Resume matching unfinished upload from the same device if present
    if (clientKey) {
      const existing = Object.values(this.sessions).find(
        (s) =>
          s.clientKey === clientKey &&
          s.relativePath === cleanRel &&
          s.totalSize === totalSize &&
          fs.existsSync(s.partPath)
      );
      if (existing) {
        const stat = fs.statSync(existing.partPath);
        existing.receivedBytes = stat.size;
        existing.updatedAt = new Date().toISOString();
        this._saveJson(this.sessionsPath, this.sessions);
        return {
          uploadId: existing.id,
          offset: existing.receivedBytes,
          totalSize: existing.totalSize,
          resumed: existing.receivedBytes > 0,
        };
      }
    }

    const id = crypto.randomUUID();
    const partPath = path.join(this.partialDir, `${id}.part`);
    fs.closeSync(fs.openSync(partPath, 'w'));

    const session = {
      id,
      relativePath: cleanRel,
      name: path.posix.basename(cleanRel),
      totalSize,
      receivedBytes: 0,
      mimeType: getMimeType(cleanRel, mimeType),
      sender: sanitizeSegment(sender) || 'Unknown device',
      senderType: senderType === 'phone' || senderType === 'tablet' || senderType === 'laptop' ? senderType : 'device',
      clientKey: clientKey ? String(clientKey).slice(0, 128) : null,
      partPath,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.sessions[id] = session;
    this._saveJson(this.sessionsPath, this.sessions);

    return { uploadId: id, offset: 0, totalSize, resumed: false };
  }

  getUploadSession(uploadId) {
    const s = this.sessions[uploadId];
    if (!s) return null;
    if (fs.existsSync(s.partPath)) {
      s.receivedBytes = fs.statSync(s.partPath).size;
    }
    return s;
  }

  appendChunkStream(uploadId, offset, reqStream, maxOffsetCheck = true) {
    const session = this.getUploadSession(uploadId);
    if (!session) {
      const err = new Error('Upload session not found');
      err.status = 404;
      throw err;
    }

    const startOffset = Number(offset);
    if (!Number.isFinite(startOffset) || startOffset < 0) {
      const err = new Error('Invalid chunk offset');
      err.status = 400;
      throw err;
    }

    if (maxOffsetCheck && startOffset > session.receivedBytes) {
      const err = new Error(`Offset mismatch: expected <= ${session.receivedBytes}, got ${startOffset}`);
      err.status = 409;
      err.expectedOffset = session.receivedBytes;
      throw err;
    }

    return new Promise((resolve, reject) => {
      // Open with r+ so arbitrary resumable offsets never truncate already-written bytes
      const ws = fs.createWriteStream(session.partPath, {
        flags: 'r+',
        start: startOffset,
        highWaterMark: 1024 * 1024,
      });

      let bytesWritten = 0;
      let settled = false;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        ws.destroy();
        reject(err);
      };

      reqStream.on('data', (chunk) => {
        bytesWritten += chunk.length;
      });
      reqStream.on('aborted', () => fail(Object.assign(new Error('Upload aborted'), { status: 499 })));
      reqStream.on('error', fail);
      ws.on('error', fail);

      ws.on('finish', () => {
        if (settled) return;
        settled = true;
        try {
          const stat = fs.statSync(session.partPath);
          session.receivedBytes = stat.size;
          session.updatedAt = new Date().toISOString();
          this._saveJson(this.sessionsPath, this.sessions);
          resolve({
            uploadId,
            receivedBytes: session.receivedBytes,
            chunkBytes: bytesWritten,
            totalSize: session.totalSize,
          });
        } catch (err) {
          reject(err);
        }
      });

      reqStream.pipe(ws);
    });
  }

  finalizeUpload(uploadId) {
    const session = this.getUploadSession(uploadId);
    if (!session) {
      const err = new Error('Upload session not found');
      err.status = 404;
      throw err;
    }

    const stat = fs.statSync(session.partPath);
    if (session.totalSize > 0 && stat.size < session.totalSize) {
      const err = new Error(`Upload incomplete: ${stat.size} of ${session.totalSize} bytes`);
      err.status = 400;
      throw err;
    }

    const { absPath, relPath } = getUniqueFilePath(this.storageDir, session.relativePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    try {
      fs.renameSync(session.partPath, absPath);
    } catch {
      // Cross-device fallback
      fs.copyFileSync(session.partPath, absPath);
      fs.unlinkSync(session.partPath);
    }

    const record = {
      id: crypto.randomUUID(),
      name: path.posix.basename(relPath),
      relativePath: relPath,
      size: stat.size,
      mimeType: getMimeType(relPath, session.mimeType),
      sender: session.sender,
      senderType: session.senderType,
      createdAt: new Date().toISOString(),
    };

    this.files.unshift(record);
    this._saveJson(this.indexPath, this.files);

    delete this.sessions[uploadId];
    this._saveJson(this.sessionsPath, this.sessions);

    return formatMeta(record);
  }

  abortUpload(uploadId) {
    const session = this.sessions[uploadId];
    if (!session) return false;
    try {
      if (fs.existsSync(session.partPath)) fs.unlinkSync(session.partPath);
    } catch {
      // ignore cleanup error
    }
    delete this.sessions[uploadId];
    this._saveJson(this.sessionsPath, this.sessions);
    return true;
  }

  deleteFile(id) {
    const idx = this.files.findIndex((f) => f.id === id);
    if (idx === -1) return null;
    const [removed] = this.files.splice(idx, 1);
    try {
      const absPath = safeResolve(this.storageDir, removed.relativePath);
      if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
      // Clean empty parent subfolders inside storageDir
      let parent = path.dirname(absPath);
      const base = path.resolve(this.storageDir);
      while (parent !== base && parent.startsWith(base + path.sep)) {
        const items = fs.readdirSync(parent);
        if (items.length === 0) {
          fs.rmdirSync(parent);
          parent = path.dirname(parent);
        } else {
          break;
        }
      }
    } catch {
      // ignore unlink error if already gone
    }
    this._saveJson(this.indexPath, this.files);
    return removed;
  }

  clearAllFiles() {
    const ids = this.files.map((f) => f.id);
    for (const id of ids) this.deleteFile(id);
    return ids.length;
  }

  listNotes() {
    return this.notes;
  }

  addNote({ text, sender, senderType }) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('Empty note');
    const note = {
      id: crypto.randomUUID(),
      text: clean.slice(0, 50000),
      sender: sanitizeSegment(sender) || 'Unknown device',
      senderType: senderType === 'phone' || senderType === 'tablet' || senderType === 'laptop' ? senderType : 'device',
      createdAt: new Date().toISOString(),
    };
    this.notes.unshift(note);
    if (this.notes.length > 100) this.notes.length = 100;
    this._saveJson(this.notesPath, this.notes);
    return note;
  }

  deleteNote(id) {
    const idx = this.notes.findIndex((n) => n.id === id);
    if (idx === -1) return false;
    this.notes.splice(idx, 1);
    this._saveJson(this.notesPath, this.notes);
    return true;
  }

  clearNotes() {
    this.notes = [];
    this._saveJson(this.notesPath, this.notes);
  }
}

module.exports = {
  StorageManager,
  sanitizeRelativePath,
  safeResolve,
};
