// r335: 零依赖离线 QR Code Model 2（Version 1–12，Level M，Byte Mode，最高 287 UTF-8 字节）SVG 生成器。
// 严格遵循 ISO/IEC 18004：GF(256) Reed-Solomon、多块纠错交织、定位/对齐/定时图案、
// 8 种掩码与 4 项罚分评估、15 位格式 BCH 与 V7–V12 18 位版本 BCH 编码。零外网请求。

export const QR_MAX_BYTES = 287;

// Version 1–12, Error Correction Level M (ISO/IEC 18004 Table 9)
// [version, ecPerBlock, [[blockCount, dataCodewords], ...], alignmentCenters]
const VERSION_TABLE_M = [
  null,
  { v: 1, ec: 10, groups: [[1, 16]], align: [] },
  { v: 2, ec: 16, groups: [[1, 28]], align: [6, 18] },
  { v: 3, ec: 26, groups: [[1, 44]], align: [6, 22] },
  { v: 4, ec: 18, groups: [[2, 32]], align: [6, 26] },
  { v: 5, ec: 24, groups: [[2, 43]], align: [6, 30] },
  { v: 6, ec: 16, groups: [[4, 27]], align: [6, 34] },
  { v: 7, ec: 18, groups: [[4, 31]], align: [6, 22, 38] },
  { v: 8, ec: 22, groups: [[2, 38], [2, 39]], align: [6, 24, 42] },
  { v: 9, ec: 22, groups: [[3, 36], [2, 37]], align: [6, 26, 46] },
  { v: 10, ec: 26, groups: [[4, 43], [1, 44]], align: [6, 28, 50] },
  { v: 11, ec: 30, groups: [[1, 50], [4, 51]], align: [6, 30, 54] },
  { v: 12, ec: 22, groups: [[6, 36], [2, 37]], align: [6, 32, 58] },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const rsGenCache = new Map();
function rsGeneratorPoly(degree) {
  if (rsGenCache.has(degree)) return rsGenCache.get(degree);
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  rsGenCache.set(degree, poly);
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec) {
  let sum = 0;
  for (const [cnt, dc] of spec.groups) sum += cnt * dc;
  return sum;
}

function maxByteCapacity(spec) {
  const countBits = spec.v >= 10 ? 16 : 8;
  const totalBits = totalDataCodewords(spec) * 8;
  return Math.floor((totalBits - 4 - countBits) / 8);
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 12; v += 1) {
    if (byteLen <= maxByteCapacity(VERSION_TABLE_M[v])) return VERSION_TABLE_M[v];
  }
  return null;
}

function encodeDataCodewords(bytes, spec) {
  const totalDc = totalDataCodewords(spec);
  const totalBits = totalDc * 8;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.v >= 10 ? 16 : 8);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);
  // Terminator (up to 4 zero bits)
  const term = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(totalDc);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j];
    out[byteIdx++] = b;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDc) {
    out[byteIdx++] = padBytes[padIdx];
    padIdx ^= 1;
  }
  return out;
}

function interleaveBlocks(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;
  for (const [cnt, dc] of spec.groups) {
    for (let i = 0; i < cnt; i += 1) {
      const blk = dataCodewords.subarray(offset, offset + dc);
      offset += dc;
      dataBlocks.push(blk);
      ecBlocks.push(rsComputeEcc(blk, spec.ec));
      if (dc > maxDataLen) maxDataLen = dc;
    }
  }
  const totalBytes = dataCodewords.length + ecBlocks.length * spec.ec;
  const result = new Uint8Array(totalBytes);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result[pos++] = blk[i];
    }
  }
  for (let i = 0; i < spec.ec; i += 1) {
    for (const ec of ecBlocks) result[pos++] = ec[i];
  }
  return result;
}

// Level M format indicator bits = 00
function computeFormatBits(mask) {
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

// Version 7..12 18-bit BCH(18, 6) code with generator 0x1f25
function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function createMatrix(size) {
  return Array.from({ length: size }, () => new Uint8Array(size));
}

function setFunc(modules, isFunc, r, c, dark) {
  modules[r][c] = dark ? 1 : 0;
  isFunc[r][c] = 1;
}

function drawFinderPattern(modules, isFunc, top, left, size) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark = inOuter && (
        dr === 0 || dr === 6 || dc === 0 || dc === 6
        || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
      );
      setFunc(modules, isFunc, r, c, dark);
    }
  }
}

function drawAlignmentPattern(modules, isFunc, cr, cc) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunc(modules, isFunc, cr + dr, cc + dc, dist !== 1);
    }
  }
}

function drawFunctionPatterns(spec) {
  const size = spec.v * 4 + 17;
  const modules = createMatrix(size);
  const isFunc = createMatrix(size);

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFunc(modules, isFunc, 6, i, i % 2 === 0);
    setFunc(modules, isFunc, i, 6, i % 2 === 0);
  }

  // Three finder patterns + separators
  drawFinderPattern(modules, isFunc, 0, 0, size);
  drawFinderPattern(modules, isFunc, 0, size - 7, size);
  drawFinderPattern(modules, isFunc, size - 7, 0, size);

  // Alignment patterns (skip corners overlapping finder patterns)
  const centers = spec.align;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const isCorner = (i === 0 && j === 0)
        || (i === 0 && j === centers.length - 1)
        || (i === centers.length - 1 && j === 0);
      if (!isCorner) drawAlignmentPattern(modules, isFunc, centers[i], centers[j]);
    }
  }

  // Reserve format info strips + fixed dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(modules, isFunc, 8, i, false);
      setFunc(modules, isFunc, i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(modules, isFunc, 8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i += 1) {
    setFunc(modules, isFunc, size - 1 - i, 8, false);
  }
  setFunc(modules, isFunc, size - 8, 8, true);

  // Version info blocks for V7..V12
  if (spec.v >= 7) {
    const vBits = computeVersionBits(spec.v);
    for (let i = 0; i < 18; i += 1) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(modules, isFunc, b, a, bit);
      setFunc(modules, isFunc, a, b, bit);
    }
  }

  return { size, modules, isFunc };
}

function drawFormatBits(modules, size, mask) {
  const bits = computeFormatBits(mask);
  // Copy 1 (ISO/IEC 18004 Fig. 25): bit 0 at (r=0,c=8) ... bit 7 at (r=8,c=8) ... bit 14 at (r=8,c=0)
  for (let i = 0; i <= 5; i += 1) modules[i][8] = (bits >>> i) & 1;
  modules[7][8] = (bits >>> 6) & 1;
  modules[8][8] = (bits >>> 7) & 1;
  modules[8][7] = (bits >>> 8) & 1;
  for (let i = 9; i < 15; i += 1) modules[8][14 - i] = (bits >>> i) & 1;
  // Copy 2: bit 0..7 at (r=8, c=size-1..size-8), bit 8..14 at (r=size-7..size-1, c=8)
  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = (bits >>> i) & 1;
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = (bits >>> i) & 1;
  modules[size - 8][8] = 1;
}

function placeDataCodewords(modules, isFunc, size, codewords) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
  }
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    case 7: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
    default: return false;
  }
}

function applyMask(baseModules, isFunc, size, mask) {
  const out = createMatrix(size);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const v = baseModules[r][c];
      out[r][c] = !isFunc[r][c] && maskBit(mask, r, c) ? (v ^ 1) : v;
    }
  }
  drawFormatBits(out, size, mask);
  return out;
}

function countFinderLikePatterns(line) {
  // 1:1:3:1:1 preceded or followed by 4 light modules
  let hits = 0;
  const n = line.length;
  for (let i = 0; i <= n - 11; i += 1) {
    if (
      line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1
      && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1
      && line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0
    ) {
      hits += 1;
    }
    if (
      line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0
      && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1
      && line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1
    ) {
      hits += 1;
    }
  }
  return hits;
}

function penaltyScore(modules, size) {
  let score = 0;

  // Rule 1: runs of >=5 same color in rows and columns
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
    score += countFinderLikePatterns(modules[r]) * 40;
  }

  const colBuf = new Uint8Array(size);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) colBuf[r] = modules[r][c];
    let runColor = colBuf[0];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (colBuf[r] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = colBuf[r];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
    score += countFinderLikePatterns(colBuf) * 40;
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 4: balance of dark modules
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) dark += modules[r][c];
  }
  const total = size * size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  score += k * 10;

  return score;
}

/**
 * 编码文本为 QR Code Model 2（Level M，Byte Mode，V1–V12，上限 287 字节）。
 * 超出上限时返回 `{ ok: false, reason: 'overflow', byteLength, maxBytes: 287 }`，绝不抛错。
 */
export function encodeQrMatrix(text) {
  if (typeof text !== 'string' || !text.length) {
    return { ok: false, reason: 'empty', byteLength: 0, maxBytes: QR_MAX_BYTES };
  }
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > QR_MAX_BYTES) {
    return { ok: false, reason: 'overflow', byteLength: bytes.length, maxBytes: QR_MAX_BYTES };
  }
  const spec = pickVersion(bytes.length);
  if (!spec) {
    return { ok: false, reason: 'overflow', byteLength: bytes.length, maxBytes: QR_MAX_BYTES };
  }

  const dataCodewords = encodeDataCodewords(bytes, spec);
  const finalCodewords = interleaveBlocks(dataCodewords, spec);
  const { size, modules: base, isFunc } = drawFunctionPatterns(spec);
  placeDataCodewords(base, isFunc, size, finalCodewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const masked = applyMask(base, isFunc, size, mask);
    const sc = penaltyScore(masked, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestModules = masked;
    }
  }

  return {
    ok: true,
    version: spec.v,
    mask: bestMask,
    size,
    byteLength: bytes.length,
    modules: bestModules,
  };
}

/**
 * 生成离线纯本地高对比白底静区 SVG 字符串（单 `<path>` 合并渲染，无外链）。
 */
export function generateQrSvg(text, { quietZone = 4, darkColor = '#111111', lightColor = '#ffffff' } = {}) {
  const encoded = encodeQrMatrix(text);
  if (!encoded.ok) return encoded;

  const qz = Math.max(2, Math.min(8, Math.trunc(quietZone)));
  const { size, modules } = encoded;
  const viewSize = size + qz * 2;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (!modules[r][c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && modules[r][c]) c += 1;
      const w = c - start;
      parts.push(`M${start + qz},${r + qz}h${w}v1h-${w}z`);
    }
  }
  const pathD = parts.join('');
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="公网隧道访问二维码">`,
    `<rect width="${viewSize}" height="${viewSize}" fill="${lightColor}"/>`,
    `<path d="${pathD}" fill="${darkColor}"/>`,
    '</svg>',
  ].join('');

  return {
    ...encoded,
    quietZone: qz,
    viewSize,
    pathD,
    svg,
  };
}
