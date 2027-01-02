// r398-remote-tunnel-accel 纯黑盒验收公共脚手架（零内部源码导入、零内部层 Mock）
// 端口硬隔离：独占动态端口区间 6860–6899，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const CLIENT_DIST_DIR = path.join(WORKTREE, 'client', 'dist');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = Number(process.env.R398_PORT_MIN || 6860);
export const PORT_MAX = Number(process.env.R398_PORT_MAX || 6899);

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过 .cmd 假 CLI 权限触发子用例'
  : false;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();
export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* ignore */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
};

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

// ===========================================================================
// 1. 端口与文件系统工具
// ===========================================================================

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= 6700 && n <= 6999, `${label}: 端口必须位于测试区间 6700–6999，实际 ${n}`);
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const start = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(start + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(() => fn()).catch(() => null);
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

export function safeSymlink(target, linkPath, type = 'file') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try { fs.unlinkSync(linkPath); } catch { /* ignore */ }
  fs.symlinkSync(target, linkPath, type);
  return linkPath;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
}

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R398_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeShim(dir, baseName, targetScript, shimEnv = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    const envLines = Object.entries(shimEnv)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `set "${k}=${String(v)}"`);
    fs.writeFileSync(cmdPath, `@echo off\r\n${envLines.join('\r\n')}\r\n"${process.execPath}" "${targetScript}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const dest = path.join(dir, baseName);
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv)) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(targetScript)} "$@"`);
  fs.writeFileSync(dest, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(dest, 0o755);
  return dest;
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R398_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r398-${tag}-`)));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ctl'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspaces'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'outside'), { recursive: true });
  return dir;
}

/** 确保工作树 client/dist 存在生产构建产物（仅在缺失或显式要求时执行对外构建命令）。 */
export function ensureClientDistBuilt({ force = false } = {}) {
  const indexHtml = path.join(CLIENT_DIST_DIR, 'index.html');
  if (!force && fs.existsSync(indexHtml)) return CLIENT_DIST_DIR;
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: path.join(WORKTREE, 'client'),
    stdio: 'pipe',
    timeout: 180_000,
    env: { ...process.env, NO_PROXY: '127.0.0.1,localhost,::1' },
  });
  assert.ok(fs.existsSync(indexHtml), '构建完成后 client/dist/index.html 须存在');
  return CLIENT_DIST_DIR;
}

// ===========================================================================
// 2. 纯零依赖二进制图片夹具生成器与元信息解析器
// ===========================================================================

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** 生成指定尺寸高熵确定性 PNG（> 100 KiB 时不会误命中 <= 64 KiB 回退阈值；alpha=true 时上半区含真实透明通道）。 */
export function makeNoisyPng(width, height, { alpha = false, seed = 0x1234567 } = {}) {
  const bpp = alpha ? 4 : 3;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // RGBA or RGB
  const rowLen = 1 + width * bpp;
  const raw = Buffer.alloc(rowLen * height);
  let state = seed >>> 0;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowLen;
    raw[rowOff] = 0;
    const transparentBand = alpha && y < Math.floor(height / 3);
    const semiBand = alpha && y >= Math.floor(height / 3) && y < Math.floor((height * 2) / 3);
    for (let x = 0; x < width; x += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const p = rowOff + 1 + x * bpp;
      raw[p] = ((state >>> 24) ^ (x & 0xff)) & 0xff;
      raw[p + 1] = ((state >>> 16) ^ (y & 0xff)) & 0xff;
      raw[p + 2] = ((state >>> 8) ^ ((x + y) & 0xff)) & 0xff;
      if (alpha) {
        raw[p + 3] = transparentBand ? 0 : (semiBand ? 128 : 255);
      }
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成 <= 64 KiB 的小 PNG。 */
export function makeSmallPng(width = 64, height = 48, rgb = [0x25, 0x63, 0xeb]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = rgb[0];
      raw[off + 2 + x * 3] = rgb[1];
      raw[off + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成合法结构但声明超大分辨率（20000×2000 = 40MP > 25MP，且单边 > 16384px）的防爆测试 PNG（> 70 KiB）。 */
export function makePixelBombPng(width = 20000, height = 2000) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; // 1-bit grayscale -> 每行仅 2501 字节
  ihdr[9] = 0;
  const rowBytes = 1 + Math.ceil(width / 8);
  const raw = Buffer.alloc(rowBytes * height, 0);
  const idat = zlib.deflateSync(raw, { level: 1 });
  const pad = Buffer.alloc(70 * 1024, 0x78); // 确保文件大于 64 KiB，命中像素防爆而非小图阈值
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'ascii'), pad])),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成 > 70 KiB 的合法 GIF89a（含注释扩展填充，确保命中 GIF 跳过缩略而非 <= 64 KiB 小图阈值）。 */
export function makeLargeGif() {
  const base = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  // 在末尾 0x3B (Trailer) 前插入合规 GIF Comment Extension 块
  const prefix = base.subarray(0, base.length - 1);
  const chunks = [prefix, Buffer.from([0x21, 0xfe])];
  const subBlock = Buffer.concat([Buffer.from([255]), Buffer.alloc(255, 0x41)]);
  for (let i = 0; i < 300; i += 1) chunks.push(subBlock);
  chunks.push(Buffer.from([0x00, 0x3b]));
  return Buffer.concat(chunks);
}

/** 构造标准 EXIF APP1 段（big-endian MM，写入 Orientation tag 0x0112）。 */
function buildExifOrientationApp1(orientation = 6) {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'ascii');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4); // IFD0 offset
  tiff.writeUInt16BE(1, 8); // 1 entry
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14); // count = 1
  tiff.writeUInt16BE(orientation, 18); // SHORT value (big-endian left-justified in bytes 18..21)
  tiff.writeUInt16BE(0, 20);
  tiff.writeUInt32BE(0, 22); // next IFD = 0
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0xff;
  hdr[1] = 0xe1;
  hdr.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([hdr, payload]);
}

/** 生成 1200×800 合法大图 JPEG（> 100 KiB）并写入 EXIF Orientation=6（顺时针 90°，纠偏后应为竖图 width < height）。 */
export function makeExifRotatedJpeg(width = 1200, height = 800, orientation = 6) {
  const pngBuf = makeNoisyPng(width, height, { alpha: false, seed: 0x99887766 });
  let baseJpeg = null;
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r398-jpg-'));
    try {
      const srcPng = path.join(tmpDir, 'src.png');
      const dstJpg = path.join(tmpDir, 'dst.jpg');
      fs.writeFileSync(srcPng, pngBuf);
      execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', srcPng, '--out', dstJpg], { stdio: 'ignore' });
      baseJpeg = fs.readFileSync(dstJpg);
    } finally {
      rmDirSafe(tmpDir);
    }
  }
  if (!baseJpeg) {
    // 非 macOS 回退：注入合法最小基线 JPEG 结构并带 EXIF（仅在跨平台无 sips 时使用）
    const minimalJpg = Buffer.from(
      '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
      'base64',
    );
    const padCom = Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, 0xf0]), Buffer.alloc(0xffee, 0x42)]);
    baseJpeg = Buffer.concat([minimalJpg.subarray(0, 2), padCom, padCom, minimalJpg.subarray(2)]);
  }
  assert.ok(baseJpeg.length > 2 && baseJpeg[0] === 0xff && baseJpeg[1] === 0xd8, '基础 JPEG 必须以 SOI 开头');
  // 剔除已有 APP1 Exif 段后在 SOI 后直接插入标准 Orientation=6 APP1
  const outParts = [baseJpeg.subarray(0, 2), buildExifOrientationApp1(orientation)];
  let pos = 2;
  while (pos + 4 <= baseJpeg.length && baseJpeg[pos] === 0xff) {
    const marker = baseJpeg[pos + 1];
    if (marker === 0xda) { // SOS: 剩余全量拷贝
      outParts.push(baseJpeg.subarray(pos));
      pos = baseJpeg.length;
      break;
    }
    const segLen = baseJpeg.readUInt16BE(pos + 2);
    const isExifApp1 = marker === 0xe1 && baseJpeg.subarray(pos + 4, pos + 10).toString('ascii') === 'Exif\0\0';
    if (!isExifApp1) outParts.push(baseJpeg.subarray(pos, pos + 2 + segLen));
    pos += 2 + segLen;
  }
  if (pos < baseJpeg.length) outParts.push(baseJpeg.subarray(pos));
  return Buffer.concat(outParts);
}

export function makeSafeSvg(label = 'R398_SVG') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120"><rect width="240" height="120" rx="10" fill="#2563eb"/><text x="20" y="68" fill="#ffffff" font-size="18">${label}</text></svg>\n`;
}

export function parsePngInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (!buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  let hasTrns = false;
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (type === 'tRNS') hasTrns = true;
    if (type === 'IEND') break;
    pos += 12 + len;
  }
  return { width, height, bitDepth, colorType, hasAlpha: colorType === 4 || colorType === 6 || hasTrns };
}

export function parseJpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  let width = 0;
  let height = 0;
  let orientation = 1;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) { pos += 1; continue; }
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos];
    pos += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xd0 && marker <= 0xd8) continue;
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      height = buf.readUInt16BE(pos + 3);
      width = buf.readUInt16BE(pos + 5);
    } else if (marker === 0xe1 && buf.subarray(pos + 2, pos + 8).toString('ascii') === 'Exif\0\0') {
      const tiffStart = pos + 8;
      if (tiffStart + 8 <= pos + segLen) {
        const le = buf.subarray(tiffStart, tiffStart + 2).toString('ascii') === 'II';
        const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
        const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
        const ifdOff = tiffStart + r32(tiffStart + 4);
        if (ifdOff + 2 <= pos + segLen) {
          const count = r16(ifdOff);
          for (let i = 0; i < count; i += 1) {
            const ent = ifdOff + 2 + i * 12;
            if (ent + 12 > pos + segLen) break;
            if (r16(ent) === 0x0112) orientation = r16(ent + 8);
          }
        }
      }
    }
    pos += segLen;
  }
  return { width, height, orientation };
}

// ===========================================================================
// 3. 原始 HTTP / TCP / RFC 6455+7692 WebSocket 工具
// ===========================================================================

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口');
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({ host: target, port, agent: false, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: buf, text, json });
      });
      res.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy(new Error(`HTTP ${method} ${reqPath} 超时`));
        reject(new Error(`HTTP ${method} ${reqPath} 超时`));
      }
    }, timeoutMs);
    req.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

/** 通过原始 TCP 发送未规范化的 HTTP 请求行（用于测 .. / %2e / %2f / %5c / 控制字符等）。 */
export function tcpRawHttp(port, rawPath, { method = 'GET', headers = {}, timeoutMs = 8_000 } = {}) {
  assertSafePort(port, 'tcpRawHttp 目标端口');
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      if (err) { reject(err); return; }
      const raw = Buffer.concat(chunks);
      const sepIdx = raw.indexOf('\r\n\r\n');
      const headStr = sepIdx >= 0 ? raw.subarray(0, sepIdx).toString('latin1') : raw.toString('latin1');
      const body = sepIdx >= 0 ? raw.subarray(sepIdx + 4) : Buffer.alloc(0);
      const lines = headStr.split('\r\n');
      const m = /^HTTP\/\d\.\d\s+(\d+)/.exec(lines[0] || '');
      const hdrs = {};
      for (const l of lines.slice(1)) {
        const idx = l.indexOf(':');
        if (idx > 0) hdrs[l.slice(0, idx).trim().toLowerCase()] = l.slice(idx + 1).trim();
      }
      resolve({ status: m ? Number(m[1]) : 0, headers: hdrs, body, text: body.toString('utf8') });
    };
    const timer = setTimeout(() => finish(new Error(`tcpRawHttp 超时: ${rawPath}`)), timeoutMs);
    sock.on('connect', () => {
      const lines = [
        `${method} ${rawPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: close',
      ];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => finish(null));
    sock.on('error', (err) => {
      if (chunks.length > 0) finish(null);
      else finish(err);
    });
  });
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.98',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r398-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
}

/** 构造已掩码的客户端 RFC 6455 WebSocket 帧（支持显式置 RSV1=1 发送 permessage-deflate 压缩帧）。 */
export function buildClientWsFrame(opcode, payloadBuf, { fin = true, rsv1 = false } = {}) {
  const len = payloadBuf.length;
  const b0 = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | (opcode & 0x0f);
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = b0;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

/** 原始 RFC 6455 / RFC 7692 客户端：可观测单帧 RSV1 压缩位、支持底端 socket.pause() 背压与压缩炸弹注入。 */
export function openRawWs(port, {
  wsPath = '/ws',
  perMessageDeflate = true,
  headers = {},
  timeoutMs = 10_000,
} = {}) {
  assertSafePort(port, 'openRawWs 目标端口');
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    let closed = false;
    let closeCode = null;
    const frames = [];
    const messages = [];
    const closeWaiters = [];

    // 分片消息重组缓冲
    let fragOpcode = null;
    let fragRsv1 = false;
    let fragChunks = [];

    const markClosed = () => {
      if (closed) return;
      closed = true;
      while (closeWaiters.length) closeWaiters.shift()({ closed: true, closeCode });
    };

    const parseFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = Boolean(b0 & 0x80);
        const rsv1 = Boolean(b0 & 0x40);
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;
        let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskKey = buf.subarray(offset, offset + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3];
        }
        buf = buf.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x08) { // Close
          if (payload.length >= 2) closeCode = payload.readUInt16BE(0);
          frames.push({ opcode, fin, rsv1, rawLen: payload.length, closeCode });
          try { sock.end(); } catch { /* ignore */ }
          markClosed();
          continue;
        }
        if (opcode === 0x09) { // Ping -> Pong
          try { sock.write(buildClientWsFrame(0x0a, payload)); } catch { /* ignore */ }
          continue;
        }
        if (opcode === 0x0a) continue; // Pong

        // 数据帧（支持单帧与续帧）
        let finalOpcode = opcode;
        let finalRsv1 = rsv1;
        let fullPayload = payload;
        if (!fin || opcode === 0x00) {
          if (opcode !== 0x00) {
            fragOpcode = opcode;
            fragRsv1 = rsv1;
            fragChunks = [payload];
          } else {
            fragChunks.push(payload);
          }
          if (!fin) continue;
          finalOpcode = fragOpcode ?? 0x01;
          finalRsv1 = fragRsv1;
          fullPayload = Buffer.concat(fragChunks);
          fragOpcode = null;
          fragRsv1 = false;
          fragChunks = [];
        }

        const rawLen = fullPayload.length;
        let decodedBuf = fullPayload;
        if (finalRsv1) {
          decodedBuf = zlib.inflateRawSync(
            Buffer.concat([fullPayload, Buffer.from([0x00, 0x00, 0xff, 0xff])]),
            { finishFlush: zlib.constants.Z_SYNC_FLUSH },
          );
        }
        const text = finalOpcode === 0x01 ? decodedBuf.toString('utf8') : null;
        let json = null;
        if (text !== null) {
          try { json = JSON.parse(text); } catch { /* ignore */ }
        }
        const entry = {
          opcode: finalOpcode,
          fin: true,
          rsv1: finalRsv1,
          rawLen,
          uncompressedLen: decodedBuf.length,
          text,
          json,
          receivedAt: Date.now(),
        };
        frames.push(entry);
        if (json !== null) messages.push(entry);
      }
    };

    const timer = setTimeout(() => {
      if (!upgraded) {
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error(`openRawWs 握手超时: ${wsPath}`));
      }
    }, timeoutMs);

    sock.on('connect', () => {
      const reqHeaders = {
        Host: `127.0.0.1:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        Origin: `http://127.0.0.1:${port}`,
        ...(perMessageDeflate ? { 'Sec-WebSocket-Extensions': 'permessage-deflate; client_no_context_takeover' } : {}),
        ...headers,
      };
      const lines = [`GET ${wsPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(reqHeaders)) {
        if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
      }
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headText = buf.subarray(0, sep).toString('latin1');
        buf = buf.subarray(sep + 4);
        const lines = headText.split('\r\n');
        const statusLine = lines[0] || '';
        const respHeaders = {};
        for (const l of lines.slice(1)) {
          const i = l.indexOf(':');
          if (i > 0) respHeaders[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
        }
        clearTimeout(timer);
        if (!/^HTTP\/1\.1\s+101\b/.test(statusLine)) {
          try { sock.destroy(); } catch { /* ignore */ }
          reject(new Error(`WS 握手未返回 101: ${statusLine}`));
          return;
        }
        upgraded = true;
        parseFrames();
        resolve({
          socket: sock,
          headers: respHeaders,
          frames,
          messages,
          get closed() { return closed; },
          get closeCode() { return closeCode; },
          sendJson(obj) {
            const raw = Buffer.from(JSON.stringify(obj), 'utf8');
            sock.write(buildClientWsFrame(0x01, raw, { rsv1: false }));
          },
          sendRawFrame(opcode, payloadBuf, opts = {}) {
            sock.write(buildClientWsFrame(opcode, payloadBuf, opts));
          },
          sendCompressedBomb(uncompressedSizeBytes) {
            const big = Buffer.alloc(uncompressedSizeBytes, 0x41); // 高压缩比重复 'A'
            const deflated = zlib.deflateRawSync(big);
            // 按 RFC 7692 剥离尾部 00 00 ff ff 块标记
            const tail = Buffer.from([0x00, 0x00, 0xff, 0xff]);
            const trimmed = deflated.length >= 4 && deflated.subarray(deflated.length - 4).equals(tail)
              ? deflated.subarray(0, deflated.length - 4)
              : deflated;
            sock.write(buildClientWsFrame(0x01, trimmed, { rsv1: true }));
            return { rawFrameBytes: trimmed.length, uncompressedSizeBytes };
          },
          pauseReading() {
            sock.pause();
          },
          resumeReading() {
            sock.resume();
          },
          async waitMessage(pred, waitMs = 10_000, startIndex = 0) {
            return waitFor(() => {
              for (let i = startIndex; i < messages.length; i += 1) {
                if (pred(messages[i])) return messages[i];
              }
              return null;
            }, waitMs, 25);
          },
          async waitClose(waitMs = 10_000) {
            if (closed) return { closed: true, closeCode };
            return new Promise((res) => {
              const t = setTimeout(() => res({ closed: false, closeCode }), waitMs);
              closeWaiters.push((v) => { clearTimeout(t); res(v); });
            });
          },
          close() {
            try { sock.destroy(); } catch { /* ignore */ }
            markClosed();
          },
        });
      } else {
        parseFrames();
      }
    });

    sock.on('close', markClosed);
    sock.on('end', markClosed);
    sock.on('error', (err) => {
      if (!upgraded) {
        clearTimeout(timer);
        reject(err);
      } else {
        markClosed();
      }
    });
  });
}

// ===========================================================================
// 4. 透明公网隧道边缘代理（支持浏览器登录 Cookie 往返 & 可控 WS pong 拦截）
// ===========================================================================

function createWsFrameFilter(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk, forward) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const fullFrame = buf.subarray(0, off + maskLen + len);
      let payload = buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mk = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mk[i & 3];
      }
      buf = buf.subarray(off + maskLen + len);
      const keep = onFrame({ opcode, payload, fullFrame });
      if (keep !== false) forward(fullFrame);
    }
  };
}

/**
 * 透明公网隧道边缘代理：
 * - injectCookie 传入时强制附加该 Cookie；不传时透传浏览器真实 Cookie（并在本机 HTTP 边缘剥离 Set-Cookie 的 Secure 标记以支持真实表单登录与登出）。
 * - wsControl 可选：{ dropPong, rejectWs, onClientPing, onServerPong }，用于精准黑盒测试心跳快检与断线重连。
 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, {
  cfIp = '203.0.113.98',
  injectCookie = null,
  wsControl = null,
} = {}) {
  assertSafePort(serverPort, 'edge proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  const wsClientSockets = new Set();
  let closing = false;

  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    const done = () => {
      activeSockets.delete(sock);
      wsClientSockets.delete(sock);
    };
    sock.once('close', done);
    sock.once('error', done);
  };

  const server = http.createServer((req, res) => {
    if (closing) {
      if (!res.headersSent) res.writeHead(503);
      res.end('closing');
      return;
    }
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = tunnelHost;
    fwdHeaders['cf-ray'] = `r398-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = cfIp;
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
    if (fwdHeaders.referer) fwdHeaders.referer = `https://${tunnelHost}/`;
    if (injectCookie) {
      fwdHeaders.cookie = fwdHeaders.cookie ? `${injectCookie}; ${fwdHeaders.cookie}` : injectCookie;
    }
    const up = http.request({
      host: '127.0.0.1',
      port: serverPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const respHeaders = { ...upRes.headers };
      // 本地 HTTP 边缘代理剥离 Secure，使浏览器能在 http://127.0.0.1:<proxyPort> 保存并回传真实登录 Cookie
      if (respHeaders['set-cookie']) {
        const list = Array.isArray(respHeaders['set-cookie']) ? respHeaders['set-cookie'] : [respHeaders['set-cookie']];
        respHeaders['set-cookie'] = list.map((c) => c.replace(/;\s*Secure\b/gi, ''));
      }
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('upstream error');
    });
    req.on('aborted', () => up.destroy());
    req.pipe(up);
  });

  server.on('connection', (sock) => { if (closing) sock.destroy(); else trackSocket(sock); });
  server.on('upgrade', (req, clientSocket, head) => {
    if (closing || wsControl?.rejectWs) {
      try { clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      clientSocket.destroy();
      return;
    }
    trackSocket(clientSocket);
    wsClientSockets.add(clientSocket);
    const upSocket = net.connect(serverPort, '127.0.0.1', () => {
      if (closing || wsControl?.rejectWs) { upSocket.destroy(); clientSocket.destroy(); return; }
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = tunnelHost;
      hdrs.origin = `https://${tunnelHost}`;
      hdrs['cf-ray'] = `r398-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = cfIp;
      hdrs['cf-visitor'] = JSON.stringify({ scheme: 'https' });
      if (injectCookie) hdrs.cookie = hdrs.cookie ? `${injectCookie}; ${hdrs.cookie}` : injectCookie;
      // 启用 wsControl 帧级拦截时剥离扩展协商，让代理可直接解析标准明文 WS 帧
      if (wsControl) delete hdrs['sec-websocket-extensions'];
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upSocket.write(head);

      if (!wsControl) {
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
      } else {
        let upHandshakeDone = false;
        let upHeadBuf = Buffer.alloc(0);
        const s2cFilter = createWsFrameFilter(({ opcode, payload }) => {
          if (opcode === 0x01) {
            try {
              const obj = JSON.parse(payload.toString('utf8'));
              if (obj?.type === 'pong') {
                wsControl.onServerPong?.(Date.now());
                if (wsControl.dropPong) return false;
              }
            } catch { /* ignore */ }
          }
          return true;
        });
        const c2sFilter = createWsFrameFilter(({ opcode, payload }) => {
          if (opcode === 0x01) {
            try {
              const obj = JSON.parse(payload.toString('utf8'));
              if (obj?.type === 'ping') wsControl.onClientPing?.(Date.now());
            } catch { /* ignore */ }
          }
          return true;
        });
        upSocket.on('data', (chunk) => {
          if (!upHandshakeDone) {
            upHeadBuf = Buffer.concat([upHeadBuf, chunk]);
            const idx = upHeadBuf.indexOf('\r\n\r\n');
            if (idx < 0) return;
            upHandshakeDone = true;
            clientSocket.write(upHeadBuf.subarray(0, idx + 4));
            const rest = upHeadBuf.subarray(idx + 4);
            upHeadBuf = Buffer.alloc(0);
            if (rest.length) s2cFilter(rest, (f) => { if (!clientSocket.destroyed) clientSocket.write(f); });
          } else {
            s2cFilter(chunk, (f) => { if (!clientSocket.destroyed) clientSocket.write(f); });
          }
        });
        clientSocket.on('data', (chunk) => {
          c2sFilter(chunk, (f) => { if (!upSocket.destroyed) upSocket.write(f); });
        });
      }
    });
    trackSocket(upSocket);
    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
    upSocket.on('close', () => { if (!clientSocket.destroyed) clientSocket.destroy(); });
    clientSocket.on('close', () => { if (!upSocket.destroyed) upSocket.destroy(); });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(proxyPort, '127.0.0.1', resolve);
  });

  return {
    port: proxyPort,
    base: `http://127.0.0.1:${proxyPort}`,
    dropActiveWs() {
      for (const s of [...wsClientSockets]) { try { s.destroy(); } catch { /* ignore */ } }
      wsClientSockets.clear();
    },
    async close() {
      closing = true;
      for (const s of [...activeSockets]) { try { s.destroy(); } catch { /* ignore */ } }
      activeSockets.clear();
      wsClientSockets.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
        const t = setTimeout(fin, 3000);
        t.unref?.();
        try { server.close(() => fin()); } catch { fin(); }
      });
      releasePort(proxyPort);
    },
  };
}

// ===========================================================================
// 5. 隔离真实后端实例启动器
// ===========================================================================

export async function startIsolatedServer({
  tag = 'srv',
  enableFakeCloudflared = false,
  tauri = false,
  initialSettings = null,
  extraEnv = {},
} = {}) {
  const runDir = makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const outsideDir = path.join(runDir, 'outside');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  let pkgVer = '0.2.525';
  try { pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || pkgVer; } catch { /* ignore */ }

  writeFileEnsure(path.join(home, '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: pkgVer }, null, 2)}\n`);
  writeFileEnsure(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  writeFileEnsure(
    path.join(home, '.claude', 'settings.json'),
    `${JSON.stringify(initialSettings || { model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`,
  );
  writeFileEnsure(
    path.join(home, '.claude.json'),
    `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`,
  );

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R398_CTL_DIR: ctl,
    ...(process.env.R398_PIDFILE ? { R398_PIDFILE: process.env.R398_PIDFILE } : {}),
  });
  writeFileEnsure(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    writeFileEnsure(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R398_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R398_PIDFILE ? { R398_PIDFILE: process.env.R398_PIDFILE } : {}),
    });
  }

  const port = await findFreePort();
  const oaPort = await findFreePort();
  const anPort = await findFreePort();
  const gmPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token|cu_allow_)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: `${fakebin}${path.delimiter}${env.PATH || '/usr/bin:/bin'}`,
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaPort),
    ANTHROPIC_PROXY_PORT: String(anPort),
    CGUI_GEMINI_PROXY_PORT: String(gmPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_NO_OPEN: '1',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    R398_CTL_DIR: ctl,
    ...(tauri ? { CGUI_TAURI: '1' } : {}),
    ...extraEnv,
  });

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
    detached: process.platform !== 'win32',
  });
  recordPid(`server-${tag}`, child.pid);
  const base = `http://127.0.0.1:${port}`;

  const ready = await waitFor(async () => {
    if (child.exitCode !== null) return null;
    const r = await httpRaw(port, { method: 'GET', path: '/api/health', timeoutMs: 1500 });
    return r.status === 200 ? true : null;
  }, 25_000, 100);

  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1800); } catch { /* ignore */ }
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child.exitCode}):\n${tail}`);
  }

  if (!tauri) {
    await httpRaw(port, { method: 'POST', path: '/api/onboarding/dismiss', body: { mode: 'dismiss' }, timeoutMs: 3000 }).catch(() => {});
  }

  const claudeJsonFile = path.join(home, '.claude.json');
  const networkConfigPath = path.join(home, '.claude-gui', 'network.json');

  const inst = {
    runDir,
    home,
    tmpDir,
    ctl,
    wsRoot,
    outsideDir,
    networkConfigPath,
    port,
    base,

    createWorkspace(name = 'ws', { exactName = false } = {}) {
      fs.mkdirSync(wsRoot, { recursive: true });
      let dir;
      if (exactName) {
        dir = path.join(wsRoot, name);
        fs.mkdirSync(dir, { recursive: true });
        dir = fs.realpathSync(dir);
      } else {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      }
      writeFileEnsure(path.join(dir, 'src', 'app.js'), 'export const ok = true;\n');
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      writeFileEnsure(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
      cj.projects = cj.projects || {};
      cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
      fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
      const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
      let tObj = {};
      try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')) || {}; } catch { /* ignore */ }
      if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
      if (!tObj.ccGui.includes(dir)) tObj.ccGui.push(dir);
      fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    writeRawSession(proj, { sid = newUuid(), title = 'R398测试会话', lines = [] } = {}) {
      const all = [...lines];
      if (title && !all.some((l) => l.type === 'custom-title')) {
        all.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      writeFileEnsure(file, `${all.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return { sid, file, title, cwd: proj.cwd, hash: proj.hash };
    },

    seedSession(proj, {
      sid = newUuid(),
      title = 'R398会话',
      turns = [],
      model = 'claude-sonnet-4-6',
      ageMs = 60_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const baseFields = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      const lines = [];
      let parentUuid = null;
      turns.forEach((turn, idx) => {
        const turnTs = turn.tsMs || (t0 + idx * 5000);
        const uId = turn.uUuid || newUuid();
        lines.push({
          ...baseFields,
          parentUuid,
          type: 'user',
          isMeta: false,
          uuid: uId,
          timestamp: new Date(turnTs).toISOString(),
          message: { role: 'user', content: turn.q || `${title} turn ${idx + 1}` },
        });
        parentUuid = uId;

        if (turn.thinking || (Array.isArray(turn.tools) && turn.tools.length > 0)) {
          const aToolId = newUuid();
          const content = [];
          if (turn.thinking) content.push({ type: 'thinking', thinking: turn.thinking });
          for (const t of (turn.tools || [])) {
            content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input });
          }
          lines.push({
            ...baseFields,
            parentUuid,
            type: 'assistant',
            uuid: aToolId,
            timestamp: new Date(turnTs + 1000).toISOString(),
            message: {
              id: `msg_${aToolId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: turn.tools && turn.tools.length > 0 ? 'tool_use' : 'end_turn',
              content,
              usage: { input_tokens: 200, output_tokens: 80 },
            },
          });
          parentUuid = aToolId;

          if (Array.isArray(turn.tools) && turn.tools.length > 0) {
            const trId = newUuid();
            lines.push({
              ...baseFields,
              parentUuid,
              type: 'user',
              isMeta: false,
              uuid: trId,
              timestamp: new Date(turnTs + 2000).toISOString(),
              message: {
                role: 'user',
                content: turn.tools.map((t) => ({
                  type: 'tool_result',
                  tool_use_id: t.id,
                  is_error: Boolean(t.isError),
                  content: t.result ?? 'OK',
                })),
              },
            });
            parentUuid = trId;
          }
        }

        if (!turn.omitFinalAssistant) {
          const aId = turn.aUuid || newUuid();
          lines.push({
            ...baseFields,
            parentUuid,
            type: 'assistant',
            uuid: aId,
            timestamp: new Date(turnTs + 3000).toISOString(),
            message: {
              id: `msg_${aId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: turn.a || `${title}_REPLY_${idx + 1}` }],
              usage: { input_tokens: 240, output_tokens: 100 },
            },
          });
          parentUuid = aId;
        }
      });
      return inst.writeRawSession(proj, { sid, title, lines });
    },

    writeSubagent(proj, parentSid, agentId, { tools = [], finalText = 'SUBAGENT_DONE', toolUseId = null, description = null } = {}) {
      const subDir = path.join(proj.pDir, parentSid, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const ts = Date.now() - 10_000;
      const baseFields = { sessionId: agentId, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: true };
      const u1 = newUuid();
      const lines = [
        { ...baseFields, parentUuid: null, type: 'user', uuid: u1, timestamp: new Date(ts).toISOString(), message: { role: 'user', content: 'subagent task' } },
      ];
      let prev = u1;
      if (tools.length > 0) {
        const a1 = newUuid();
        lines.push({
          ...baseFields,
          parentUuid: prev,
          type: 'assistant',
          uuid: a1,
          timestamp: new Date(ts + 500).toISOString(),
          message: {
            id: `msg_sub_${a1.slice(0, 6)}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'tool_use',
            content: tools.map((t) => ({ type: 'tool_use', id: t.id, name: t.name, input: t.input })),
          },
        });
        prev = a1;
        const tr = newUuid();
        lines.push({
          ...baseFields,
          parentUuid: prev,
          type: 'user',
          uuid: tr,
          timestamp: new Date(ts + 1000).toISOString(),
          message: {
            role: 'user',
            content: tools.map((t) => ({
              type: 'tool_result',
              tool_use_id: t.id,
              is_error: Boolean(t.isError),
              content: t.result ?? 'OK',
            })),
          },
        });
        prev = tr;
      }
      const aEnd = newUuid();
      lines.push({
        ...baseFields,
        parentUuid: prev,
        type: 'assistant',
        uuid: aEnd,
        timestamp: new Date(ts + 1500).toISOString(),
        message: {
          id: `msg_sub_${aEnd.slice(0, 6)}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: finalText }],
        },
      });
      writeFileEnsure(path.join(subDir, `${agentId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      writeFileEnsure(
        path.join(subDir, `${agentId}.meta.json`),
        JSON.stringify({ toolUseId: toolUseId || `toolu_${agentId}`, agentType: 'general', description: description || agentId }),
      );
      return { agentId, subDir };
    },

    writeScript(name, steps) {
      writeFileEnsure(path.join(ctl, 'scripts', `${name}.json`), JSON.stringify(steps, null, 2));
    },

    touchCtl(rel) {
      writeFileEnsure(path.join(ctl, rel), String(Date.now()));
    },

    setFakeCfState(state) {
      writeFileEnsure(cfStatePath, JSON.stringify(state, null, 2));
    },

    api(method, reqPath, body, { headers = {}, timeoutMs = 20_000 } = {}) {
      return httpRaw(port, { method, path: reqPath, body, headers, timeoutMs });
    },

    async uploadArtifactMedia(sid, hash, { fileName, mimeType, bytes }) {
      return inst.api(
        'POST',
        `/api/sessions/${encodeURIComponent(sid)}/artifacts/media?projectHash=${encodeURIComponent(hash)}`,
        { fileName, mimeType, contentBase64: bytes.toString('base64') },
      );
    },

    async startTunnel({ accessProfile = 'standard', slug = 'r398-tun', password = 'R398!Tunnel#2026', setPassword = true } = {}) {
      if (setPassword) {
        const pwRes = await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
        assert.equal(pwRes.status, 200, `设置隧道密码应返 200: ${pwRes.text}`);
      }
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      inst.setFakeCfState({ mode: 'quick-ok', slug });
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
      const hostname = st.json?.status?.hostname;
      assert.ok(hostname, `隧道启动须返回 hostname: ${st.text}`);
      return { hostname, password, accessProfile };
    },

    async startTunnelAndLogin(accessProfile = 'standard', slug = 'r398-tun', password = 'R398!Tunnel#2026', cfIp = '203.0.113.98') {
      const { hostname } = await inst.startTunnel({ accessProfile, slug, password, setPassword: true });
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(hostname, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '隧道登录须返回会话 Cookie');
      return {
        hostname,
        password,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie, extra }),
        anonHeaders: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie: null, extra }),
      };
    },

    enableStaticTunnelNoPassword(staticHost = 'static-r398.example.com') {
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(networkConfigPath, 'utf8')); } catch { cfg = {}; }
      cfg.tunnelHostname = staticHost;
      writeFileEnsure(networkConfigPath, `${JSON.stringify(cfg, null, 2)}\n`);
      return staticHost;
    },

    async stop() {
      if (child && child.exitCode === null) {
        const pid = child.pid;
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
        }
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const end = Date.now() + 4500;
        while (child.exitCode === null && Date.now() < end) await sleep(60);
        if (child.exitCode === null) {
          if (process.platform !== 'win32') {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
          }
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        activeChildPids.delete(pid);
      }
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      const cliPidFile = path.join(ctl, 'cli-pids.log');
      if (fs.existsSync(cliPidFile)) {
        for (const l of fs.readFileSync(cliPidFile, 'utf8').split('\n').filter(Boolean)) {
          const p = Number(l.trim().split(/\s+/).at(-1));
          if (Number.isInteger(p) && p > 1) { try { process.kill(p, 'SIGKILL'); } catch { /* ignore */ } }
        }
      }
      for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
      rmDirSafe(runDir);
    },
  };

  return inst;
}
