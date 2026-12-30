'use strict';

const fs = require('node:fs');

// Precompute CRC32 table for fast streaming checksums
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32Update(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date: dosDate };
}

function writeChunk(res, buf) {
  if (res.destroyed || res.writableEnded) {
    return Promise.reject(new Error('Response closed'));
  }
  if (res.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Response closed'));
    };
    const cleanup = () => {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

function makeZip64Extra(sizeBig, offsetBig) {
  const includeOffset = typeof offsetBig === 'bigint';
  const buf = Buffer.alloc(4 + (includeOffset ? 24 : 16));
  buf.writeUInt16LE(0x0001, 0); // ZIP64 tag
  buf.writeUInt16LE(includeOffset ? 24 : 16, 2);
  buf.writeBigUInt64LE(sizeBig, 4);  // Uncompressed size
  buf.writeBigUInt64LE(sizeBig, 12); // Compressed size
  if (includeOffset) {
    buf.writeBigUInt64LE(offsetBig, 20);
  }
  return buf;
}

/**
 * Streams multiple files as a valid STORE (zero-compression) ZIP/ZIP64 archive.
 * Uses constant ~1 MB RAM and full disk/Wi-Fi throughput — ideal for huge videos.
 *
 * @param {Array<{ entryName: string, filePath: string, size: number, mtime?: Date }>} entries
 * @param {import('node:http').ServerResponse} res
 */
async function streamZipArchive(entries, res) {
  let offset = 0n;
  const centralRecords = [];
  const usedNames = new Set();

  for (const entry of entries) {
    if (res.destroyed) return;

    // Deduplicate entry names inside the archive
    let name = String(entry.entryName || 'file').replace(/^[/\\]+/, '');
    if (usedNames.has(name)) {
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (usedNames.has(`${base} (${n})${ext}`)) n++;
      name = `${base} (${n})${ext}`;
    }
    usedNames.add(name);

    const nameBuf = Buffer.from(name, 'utf8');
    const sizeBig = BigInt(entry.size || 0);
    const useZip64Entry = sizeBig >= 0xffffffffn || offset >= 0xffffffffn;
    const { time, date } = dosDateTime(entry.mtime);
    const localHeaderOffset = offset;

    // Local file header with data descriptor flag (bit 3) + UTF-8 flag (bit 11)
    const flags = (1 << 3) | (1 << 11);
    const extraLocal = useZip64Entry ? makeZip64Extra(0n) : Buffer.alloc(0);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(useZip64Entry ? 45 : 20, 4); // version needed
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(0, 8); // compression = STORE
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(date, 12);
    localHeader.writeUInt32LE(0, 14); // CRC in data descriptor
    localHeader.writeUInt32LE(useZip64Entry ? 0xffffffff : 0, 18); // comp size
    localHeader.writeUInt32LE(useZip64Entry ? 0xffffffff : 0, 22); // uncomp size
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(extraLocal.length, 28);

    await writeChunk(res, localHeader);
    await writeChunk(res, nameBuf);
    if (extraLocal.length) await writeChunk(res, extraLocal);
    offset += BigInt(localHeader.length + nameBuf.length + extraLocal.length);

    // Stream file contents directly with rolling CRC32
    let crc = 0;
    let actualSize = 0n;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(entry.filePath, { highWaterMark: 1024 * 1024 });
      rs.on('data', (chunk) => {
        crc = crc32Update(crc, chunk);
        actualSize += BigInt(chunk.length);
        if (!res.write(chunk)) {
          rs.pause();
          const onDrain = () => {
            res.removeListener('close', onClose);
            rs.resume();
          };
          const onClose = () => {
            res.removeListener('drain', onDrain);
            rs.destroy();
            reject(new Error('Client disconnected'));
          };
          res.once('drain', onDrain);
          res.once('close', onClose);
        }
      });
      rs.on('end', resolve);
      rs.on('error', reject);
      res.once('close', () => rs.destroy());
    });

    offset += actualSize;

    // Data descriptor
    if (useZip64Entry || actualSize >= 0xffffffffn) {
      const dd = Buffer.alloc(24);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeBigUInt64LE(actualSize, 8);
      dd.writeBigUInt64LE(actualSize, 16);
      await writeChunk(res, dd);
      offset += 24n;
    } else {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeUInt32LE(Number(actualSize), 8);
      dd.writeUInt32LE(Number(actualSize), 12);
      await writeChunk(res, dd);
      offset += 16n;
    }

    centralRecords.push({
      nameBuf,
      crc: crc >>> 0,
      size: actualSize,
      localHeaderOffset,
      time,
      date,
      flags,
      needZip64: useZip64Entry || actualSize >= 0xffffffffn || localHeaderOffset >= 0xffffffffn,
    });
  }

  const cdOffset = offset;
  let cdSize = 0n;

  for (const rec of centralRecords) {
    const extraCd = rec.needZip64 ? makeZip64Extra(rec.size, rec.localHeaderOffset) : Buffer.alloc(0);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(rec.needZip64 ? 45 : 20, 4); // version made by
    cd.writeUInt16LE(rec.needZip64 ? 45 : 20, 6); // version needed
    cd.writeUInt16LE(rec.flags, 8);
    cd.writeUInt16LE(0, 10); // STORE
    cd.writeUInt16LE(rec.time, 12);
    cd.writeUInt16LE(rec.date, 14);
    cd.writeUInt32LE(rec.crc, 16);
    cd.writeUInt32LE(rec.needZip64 ? 0xffffffff : Number(rec.size), 20);
    cd.writeUInt32LE(rec.needZip64 ? 0xffffffff : Number(rec.size), 24);
    cd.writeUInt16LE(rec.nameBuf.length, 28);
    cd.writeUInt16LE(extraCd.length, 30);
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(rec.needZip64 ? 0xffffffff : Number(rec.localHeaderOffset), 42);

    await writeChunk(res, cd);
    await writeChunk(res, rec.nameBuf);
    if (extraCd.length) await writeChunk(res, extraCd);
    cdSize += BigInt(cd.length + rec.nameBuf.length + extraCd.length);
  }

  const countBig = BigInt(centralRecords.length);
  const needZip64Eocd =
    countBig >= 0xffffn || cdSize >= 0xffffffffn || cdOffset >= 0xffffffffn ||
    centralRecords.some((r) => r.needZip64);

  if (needZip64Eocd) {
    const zip64EocdOffset = cdOffset + cdSize;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(countBig, 24);
    z64.writeBigUInt64LE(countBig, 32);
    z64.writeBigUInt64LE(cdSize, 40);
    z64.writeBigUInt64LE(cdOffset, 48);
    await writeChunk(res, z64);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(zip64EocdOffset, 8);
    loc.writeUInt32LE(1, 16);
    await writeChunk(res, loc);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(countBig >= 0xffffn ? 0xffff : Number(countBig), 8);
  eocd.writeUInt16LE(countBig >= 0xffffn ? 0xffff : Number(countBig), 10);
  eocd.writeUInt32LE(cdSize >= 0xffffffffn ? 0xffffffff : Number(cdSize), 12);
  eocd.writeUInt32LE(cdOffset >= 0xffffffffn ? 0xffffffff : Number(cdOffset), 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(res, eocd);
}

module.exports = {
  streamZipArchive,
  crc32Update,
};
