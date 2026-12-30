'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { createBeamDropServer } = require('../server');
const { sanitizeRelativePath } = require('../lib/storage');
const QR = require('../public/qr');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function startTempServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamdrop-test-'));
  const { server, setPort } = createBeamDropServer({ storageDir: tmpDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  setPort(port);
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    tmpDir,
    baseUrl,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('sanitizeRelativePath strips traversal and unsafe chars', () => {
  assert.equal(sanitizeRelativePath('../../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeRelativePath('Videos\\Trip\\clip:1?.mp4'), 'Videos/Trip/clip_1_.mp4');
  assert.equal(sanitizeRelativePath('..'), 'unnamed_file');
});

test('offline QR encoder generates valid ISO matrices and SVG', () => {
  for (const url of [
    'http://192.168.43.1:8080',
    'http://172.20.10.14:8080',
    'http://192.168.137.100:8080/share?device=phone&ok=1',
  ]) {
    const { matrix, size, version } = QR.generateMatrix(url);
    assert.ok(version >= 1 && version <= 10);
    assert.equal(size, version * 4 + 17);
    assert.equal(matrix.length, size);
    // Top-left finder center (3,3) is dark, ring at (1,1) is light, corner (0,0) is dark
    assert.equal(matrix[0][0], 1);
    assert.equal(matrix[1][1], 0);
    assert.equal(matrix[3][3], 1);
    // Dark module at (size - 8, 8)
    assert.equal(matrix[size - 8][8], 1);
    // Timing pattern alternating
    for (let i = 8; i < size - 8; i++) {
      assert.equal(matrix[6][i], i % 2 === 0 ? 1 : 0);
      assert.equal(matrix[i][6], i % 2 === 0 ? 1 : 0);
    }
    const svg = QR.renderQRCodeSVG(url);
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('role="img"'));
    assert.ok(svg.includes('<path d="M'));
  }
});

test('full end-to-end streaming upload, resume, range video stream, zip download, notes, and security', async () => {
  const ctx = await startTempServer();
  try {
    // 1. /api/info
    const infoRes = await fetch(`${ctx.baseUrl}/api/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.name, 'BeamDrop');
    assert.equal(info.maxFileSize, null);
    assert.ok(Array.isArray(info.addresses) && info.addresses.length >= 1);

    // 2. Multi-chunk upload + resume recovery
    const videoBuf = crypto.randomBytes(5 * 1024 * 1024 + 12345);
    const expectedHash = sha256(videoBuf);
    const clientKey = 'phone-test-key-1';

    const init1 = await (await fetch(`${ctx.baseUrl}/api/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'Trips/holiday.mp4',
        size: videoBuf.length,
        mimeType: 'video/mp4',
        sender: 'Test Phone',
        senderType: 'phone',
        clientKey,
      }),
    })).json();
    assert.equal(init1.offset, 0);
    assert.equal(init1.resumed, false);

    // Upload first 2 MB chunk
    const part1 = videoBuf.subarray(0, 2 * 1024 * 1024);
    const chunk1Res = await fetch(`${ctx.baseUrl}/api/upload/${init1.uploadId}/chunk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Offset': '0' },
      body: part1,
    });
    assert.equal(chunk1Res.status, 200);
    assert.equal((await chunk1Res.json()).receivedBytes, part1.length);

    // Verify 409 offset mismatch protection
    const badChunk = await fetch(`${ctx.baseUrl}/api/upload/${init1.uploadId}/chunk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Offset': String(part1.length + 100) },
      body: Buffer.from('abc'),
    });
    assert.equal(badChunk.status, 409);
    const badJson = await badChunk.json();
    assert.equal(badJson.expectedOffset, part1.length);

    // Simulate reconnect -> resume same clientKey
    const init2 = await (await fetch(`${ctx.baseUrl}/api/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'Trips/holiday.mp4',
        size: videoBuf.length,
        mimeType: 'video/mp4',
        sender: 'Test Phone',
        senderType: 'phone',
        clientKey,
      }),
    })).json();
    assert.equal(init2.uploadId, init1.uploadId);
    assert.equal(init2.resumed, true);
    assert.equal(init2.offset, part1.length);

    // Upload remaining bytes in two chunks
    const mid = 4 * 1024 * 1024;
    await fetch(`${ctx.baseUrl}/api/upload/${init2.uploadId}/chunk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Offset': String(part1.length) },
      body: videoBuf.subarray(part1.length, mid),
    });
    await fetch(`${ctx.baseUrl}/api/upload/${init2.uploadId}/chunk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Offset': String(mid) },
      body: videoBuf.subarray(mid),
    });

    const completeRes = await fetch(`${ctx.baseUrl}/api/upload/${init2.uploadId}/complete`, {
      method: 'POST',
    });
    assert.equal(completeRes.status, 200);
    const { file: uploadedVideo } = await completeRes.json();
    assert.equal(uploadedVideo.name, 'holiday.mp4');
    assert.equal(uploadedVideo.relativePath, 'Trips/holiday.mp4');
    assert.equal(uploadedVideo.category, 'video');
    assert.equal(uploadedVideo.previewType, 'video');

    // 3. Verify full download SHA-256
    const dlBuf = Buffer.from(await (await fetch(`${ctx.baseUrl}/api/files/${uploadedVideo.id}/download`)).arrayBuffer());
    assert.equal(sha256(dlBuf), expectedHash);

    // 4. Verify HTTP Range 206 streaming (middle, suffix, and invalid 416)
    const rMid = await fetch(`${ctx.baseUrl}/api/files/${uploadedVideo.id}/stream`, {
      headers: { Range: 'bytes=1000-2047' },
    });
    assert.equal(rMid.status, 206);
    assert.equal(rMid.headers.get('content-range'), `bytes 1000-2047/${videoBuf.length}`);
    const rMidBuf = Buffer.from(await rMid.arrayBuffer());
    assert.deepEqual(rMidBuf, videoBuf.subarray(1000, 2048));

    const rSuffix = await fetch(`${ctx.baseUrl}/api/files/${uploadedVideo.id}/stream`, {
      headers: { Range: 'bytes=-512' },
    });
    assert.equal(rSuffix.status, 206);
    const rSuffixBuf = Buffer.from(await rSuffix.arrayBuffer());
    assert.deepEqual(rSuffixBuf, videoBuf.subarray(videoBuf.length - 512));

    const rBad = await fetch(`${ctx.baseUrl}/api/files/${uploadedVideo.id}/stream`, {
      headers: { Range: `bytes=${videoBuf.length + 100}-` },
    });
    assert.equal(rBad.status, 416);

    // 5. Upload a second file & test collision + traversal sanitization
    const noteText = Buffer.from('Hello offline hotspot!');
    const uploadSmall = async (name, data) => {
      const i = await (await fetch(`${ctx.baseUrl}/api/upload/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: name, size: data.length }),
      })).json();
      await fetch(`${ctx.baseUrl}/api/upload/${i.uploadId}/chunk`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Offset': '0' },
        body: data,
      });
      return (await (await fetch(`${ctx.baseUrl}/api/upload/${i.uploadId}/complete`, { method: 'POST' })).json()).file;
    };

    const f1 = await uploadSmall('../../../secret.txt', noteText);
    assert.equal(f1.relativePath, 'secret.txt');
    assert.ok(fs.existsSync(path.join(ctx.tmpDir, 'secret.txt')));

    const f2 = await uploadSmall('secret.txt', Buffer.from('second copy'));
    assert.equal(f2.name, 'secret (1).txt');

    // 6. Test streaming ZIP download & verify validity with Python zipfile
    const zipRes = await fetch(`${ctx.baseUrl}/api/download-zip`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zipPath = path.join(ctx.tmpDir, 'archive-test.zip');
    fs.writeFileSync(zipPath, zipBuf);

    const pyCheck = execFileSync(
      'python3',
      [
        '-c',
        `import zipfile, sys, hashlib
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None, "ZIP CRC check failed"
names = sorted(z.namelist())
assert "Trips/holiday.mp4" in names, names
assert "secret.txt" in names, names
assert "secret (1).txt" in names, names
assert hashlib.sha256(z.read("Trips/holiday.mp4")).hexdigest() == sys.argv[2]
assert z.read("secret.txt") == b"Hello offline hotspot!"
print("ZIP_OK")`,
        zipPath,
        expectedHash,
      ],
      { encoding: 'utf8' }
    ).trim();
    assert.equal(pyCheck, 'ZIP_OK');

    // 7. Static path traversal protection
    const travRes = await fetch(`${ctx.baseUrl}/%2e%2e/server.js`);
    assert.ok(travRes.status === 403 || travRes.status === 200);
    if (travRes.status === 200) {
      const body = await travRes.text();
      assert.ok(!body.includes('createBeamDropServer'), 'Static route must never leak server.js');
    }

    // 8. Notes API
    const noteRes = await (await fetch(`${ctx.baseUrl}/api/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Wi-Fi Pass: 12345678', sender: 'Laptop' }),
    })).json();
    assert.equal(noteRes.ok, true);
    const notesList = await (await fetch(`${ctx.baseUrl}/api/notes`)).json();
    assert.equal(notesList.notes.length, 1);
    assert.equal((await fetch(`${ctx.baseUrl}/api/notes/${noteRes.note.id}`, { method: 'DELETE' })).status, 200);

    // 9. Delete video & verify empty subfolder cleaned up
    assert.equal((await fetch(`${ctx.baseUrl}/api/files/${uploadedVideo.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(fs.existsSync(path.join(ctx.tmpDir, 'Trips')), false);
  } finally {
    await ctx.close();
  }
});
