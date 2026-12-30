/* Pure-JS ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M, Versions 1–10).
 * 100% offline, zero dependencies.
 */
(function (root) {
  'use strict';

  // GF(256) log/exp tables with primitive polynomial 0x11d
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGenerator(degree) {
    let g = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(g.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < g.length; j++) {
        next[j] ^= g[j];
        next[j + 1] ^= gfMul(g[j], factor);
      }
      g = next;
    }
    return g;
  }

  function rsRemainder(data, ecCount) {
    const gen = rsGenerator(ecCount);
    const res = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ res[0];
      res.copyWithin(0, 1);
      res[ecCount - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecCount; j++) {
          res[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return res;
  }

  // Version tables for ECC Level M (index = version 1..10)
  // Format: [ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
  const ECC_M_BLOCKS = [
    null,
    [10, 1, 16, 0, 0],  // V1 (21x21)
    [16, 1, 28, 0, 0],  // V2 (25x25)
    [26, 1, 44, 0, 0],  // V3 (29x29)
    [18, 2, 32, 0, 0],  // V4 (33x33)
    [24, 2, 43, 0, 0],  // V5 (37x37)
    [16, 4, 27, 0, 0],  // V6 (41x41)
    [18, 4, 31, 0, 0],  // V7 (45x45)
    [22, 2, 38, 2, 39], // V8 (49x49)
    [22, 3, 36, 2, 37], // V9 (53x53)
    [26, 4, 43, 1, 44], // V10 (57x57)
  ];

  // Alignment pattern centers per version (V1..V10)
  const ALIGN_POS = [
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
  ];

  function getTotalDataBytes(version) {
    const [, g1b, g1d, g2b, g2d] = ECC_M_BLOCKS[version];
    return g1b * g1d + g2b * g2d;
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    const raw = unescape(encodeURIComponent(str));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function pickVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const capBytes = getTotalDataBytes(v);
      const headerBits = v <= 9 ? 12 : 20; // 4-bit mode + 8/16-bit len
      const neededBytes = Math.ceil((headerBits + byteLen * 8) / 8);
      if (neededBytes <= capBytes) return v;
    }
    throw new Error('QR payload too long');
  }

  function buildCodewords(bytes, version) {
    const totalData = getTotalDataBytes(version);
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };

    // Byte mode indicator = 0100
    pushBits(0b0100, 4);
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    // Terminator (up to 4 zero bits)
    const maxBits = totalData * 8;
    const term = Math.min(4, maxBits - bits.length);
    pushBits(0, term);

    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const data = new Uint8Array(totalData);
    for (let i = 0; i < bits.length / 8; i++) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
      data[i] = b;
    }

    // Pad codewords alternating 0xec, 0x11
    let padToggle = true;
    for (let i = bits.length / 8; i < totalData; i++) {
      data[i] = padToggle ? 0xec : 0x11;
      padToggle = !padToggle;
    }

    // Split into blocks & compute Reed-Solomon EC codewords
    const [ecLen, g1b, g1d, g2b, g2d] = ECC_M_BLOCKS[version];
    const dataBlocks = [];
    const ecBlocks = [];
    let pos = 0;
    for (let i = 0; i < g1b; i++) {
      const blk = data.slice(pos, pos + g1d);
      pos += g1d;
      dataBlocks.push(blk);
      ecBlocks.push(rsRemainder(blk, ecLen));
    }
    for (let i = 0; i < g2b; i++) {
      const blk = data.slice(pos, pos + g2d);
      pos += g2d;
      dataBlocks.push(blk);
      ecBlocks.push(rsRemainder(blk, ecLen));
    }

    // Interleave data codewords, then EC codewords
    const out = [];
    const maxDataLen = Math.max(g1d, g2d);
    for (let i = 0; i < maxDataLen; i++) {
      for (const blk of dataBlocks) {
        if (i < blk.length) out.push(blk[i]);
      }
    }
    for (let i = 0; i < ecLen; i++) {
      for (const blk of ecBlocks) out.push(blk[i]);
    }
    return new Uint8Array(out);
  }

  function bchFormatBits(mask) {
    // ECC Level M = 00
    const data = (0b00 << 3) | mask;
    let rem = data << 10;
    for (let i = 4; i >= 0; i--) {
      if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function bchVersionBits(version) {
    let rem = version << 12;
    for (let i = 5; i >= 0; i--) {
      if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
    }
    return (version << 12) | rem;
  }

  function makeMatrix(version) {
    const size = version * 4 + 17;
    const grid = Array.from({ length: size }, () => new Uint8Array(size));
    const reserved = Array.from({ length: size }, () => new Uint8Array(size));

    function setMod(r, c, dark) {
      grid[r][c] = dark ? 1 : 0;
      reserved[r][c] = 1;
    }

    function drawFinder(top, left) {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const rr = top + r;
          const cc = left + c;
          if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
          const inBox = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          const isDark =
            inBox &&
            (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
          setMod(rr, cc, isDark);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setMod(6, i, i % 2 === 0);
      setMod(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const aligns = ALIGN_POS[version];
    for (const r of aligns) {
      for (const c of aligns) {
        if (reserved[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setMod(r + dr, c + dc, dist === 2 || dist === 0);
          }
        }
      }
    }

    // Dark module
    setMod(size - 8, 8, true);

    // Reserve format information areas
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        reserved[8][i] = 1;
        reserved[i][8] = 1;
      }
    }
    for (let i = 0; i < 8; i++) {
      reserved[8][size - 1 - i] = 1;
      reserved[size - 1 - i][8] = 1;
    }

    // Version info for V7+
    if (version >= 7) {
      const vBits = bchVersionBits(version);
      for (let i = 0; i < 18; i++) {
        const bit = (vBits >>> i) & 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setMod(a, b, bit === 1);
        setMod(b, a, bit === 1);
      }
    }

    return { size, grid, reserved };
  }

  function placeData(grid, reserved, codewords) {
    const size = grid.length;
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let up = true;

    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--; // Skip vertical timing column
      for (let i = 0; i < size; i++) {
        const r = up ? size - 1 - i : i;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (reserved[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          grid[r][c] = bit;
        }
      }
      up = !up;
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function applyFormat(grid, mask) {
    const size = grid.length;
    const bits = bchFormatBits(mask);

    // Top-left & side strips
    for (let i = 0; i <= 5; i++) grid[8][i] = (bits >>> (14 - i)) & 1;
    grid[8][7] = (bits >>> 8) & 1;
    grid[8][8] = (bits >>> 7) & 1;
    grid[7][8] = (bits >>> 6) & 1;
    for (let i = 9; i <= 14; i++) grid[14 - i][8] = (bits >>> (14 - i)) & 1;

    // Bottom-left & top-right strips
    for (let i = 0; i <= 6; i++) grid[size - 1 - i][8] = (bits >>> (14 - i)) & 1;
    for (let i = 7; i <= 14; i++) grid[8][size - 15 + i] = (bits >>> (14 - i)) & 1;
  }

  function penaltyScore(grid) {
    const n = grid.length;
    let score = 0;

    // Rule 1: runs of 5+ same color
    for (let r = 0; r < n; r++) {
      let run = 1;
      for (let c = 1; c < n; c++) {
        if (grid[r][c] === grid[r][c - 1]) run++;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < n; c++) {
      let run = 1;
      for (let r = 1; r < n; r++) {
        if (grid[r][c] === grid[r - 1][c]) run++;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }

    // Rule 2: 2x2 blocks
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
          score += 3;
        }
      }
    }

    // Rule 3: finder-like patterns
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c <= n - 11; c++) {
        let m1 = true, m2 = true;
        for (let k = 0; k < 11; k++) {
          if (grid[r][c + k] !== p1[k]) m1 = false;
          if (grid[r][c + k] !== p2[k]) m2 = false;
        }
        if (m1 || m2) score += 40;
      }
    }
    for (let c = 0; c < n; c++) {
      for (let r = 0; r <= n - 11; r++) {
        let m1 = true, m2 = true;
        for (let k = 0; k < 11; k++) {
          if (grid[r + k][c] !== p1[k]) m1 = false;
          if (grid[r + k][c] !== p2[k]) m2 = false;
        }
        if (m1 || m2) score += 40;
      }
    }

    // Rule 4: dark module balance
    let dark = 0;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) dark += grid[r][c];
    }
    const pct = (dark * 100) / (n * n);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;

    return score;
  }

  function generateMatrix(text) {
    const bytes = encodeUtf8(String(text || ''));
    const version = pickVersion(bytes.length);
    const codewords = buildCodewords(bytes, version);
    const base = makeMatrix(version);
    placeData(base.grid, base.reserved, codewords);

    let bestGrid = null;
    let bestScore = Infinity;

    for (let mask = 0; mask < 8; mask++) {
      const candidate = base.grid.map((row, r) =>
        row.map((val, c) => (base.reserved[r][c] ? val : (val ^ (maskBit(mask, r, c) ? 1 : 0))))
      );
      applyFormat(candidate, mask);
      const s = penaltyScore(candidate);
      if (s < bestScore) {
        bestScore = s;
        bestGrid = candidate;
      }
    }

    return { matrix: bestGrid, version, size: bestGrid.length };
  }

  function renderQRCodeSVG(text, opts) {
    const options = opts || {};
    const margin = options.margin !== undefined ? options.margin : 4;
    const fg = options.fg || '#111827';
    const bg = options.bg || '#ffffff';
    const { matrix, size } = generateMatrix(text);
    const total = size + margin * 2;

    // Merge horizontal dark runs into clean SVG path segments
    const parts = [];
    for (let r = 0; r < size; r++) {
      let c = 0;
      while (c < size) {
        if (matrix[r][c]) {
          const start = c;
          while (c < size && matrix[r][c]) c++;
          parts.push(`M${start + margin},${r + margin}h${c - start}v1h-${c - start}z`);
        } else {
          c++;
        }
      }
    }

    const escapedLabel = String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code for ${escapedLabel}"><title>Scan to open ${escapedLabel}</title><rect width="${total}" height="${total}" fill="${bg}"/><path d="${parts.join('')}" fill="${fg}"/></svg>`;
  }

  const api = { generateMatrix, renderQRCodeSVG };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.BeamQR = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
