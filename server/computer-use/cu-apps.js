// r250 T5 —— 已安装应用的枚举与身份解析(macOS 扫描 .app 的 Info.plist;Windows 分支留接口待真机 E7)。
// 不依赖第三方库:XML plist 用正则取三个键;二进制 plist(bplist00)用最小解析器读字典/数组/字符串。
import { existsSync, readFileSync as fsReadFileSync, readdirSync as fsReaddirSync, realpathSync, statSync as fsStatSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { basename, join } from 'node:path';
import { stripWindowsExecutableExtension } from './forbidden-apps.js';

const MAC_APP_MAX = 3000;
const MAC_SCAN_DEPTH = 4;
const SKIP_DIRS = new Set(['Contents', 'Resources', 'Frameworks', 'PlugIns', 'Helpers', 'XPCServices', 'MacOS']);
const MAC_ROOTS = [
  '/Applications', '/Applications/Utilities',
  '/System/Applications', '/System/Applications/Utilities',
  '/System/Library/CoreServices/Applications', '/System/Library/CoreServices',
];

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** 从 XML plist 文本提取 CFBundleIdentifier / CFBundleDisplayName / CFBundleName(取第一处)。 */
export function plistValuesFromXml(text) {
  const out = {};
  for (const key of ['CFBundleIdentifier', 'CFBundleDisplayName', 'CFBundleName']) {
    const re = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>([^<]*)</string>`);
    const m = re.exec(text);
    if (m) out[key] = decodeXmlEntities(m[1]).trim();
  }
  return out;
}

function readUIntAt(buf, pos, size) {
  let v = 0;
  for (let i = 0; i < size; i += 1) v = v * 256 + buf[pos + i];
  return v;
}

/** 最小 bplist00 解析器:支持 dict/array/string/int/real/date/data/bool/uid;异常返回 null。 */
export function parseBinaryPlist(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40) return null;
  const trailer = buf.length - 32;
  const offSize = buf[trailer + 6];
  const refSize = buf[trailer + 7];
  const numObjects = readUIntAt(buf, trailer + 8, 8);
  const top = readUIntAt(buf, trailer + 16, 8);
  const offsetTable = readUIntAt(buf, trailer + 24, 8);
  if (!offSize || !refSize || numObjects < 1 || top >= numObjects) return null;
  if (offsetTable + numObjects * offSize > buf.length) return null;
  const memo = new Map();
  const readLength = (pos) => {
    const marker = buf[pos];
    const type = marker >> 4;
    const info = marker & 15;
    if (type === 1) {
      const size = 1 << info;
      if (size > 8 || pos + 1 + size > buf.length) return null;
      return { len: readUIntAt(buf, pos + 1, size), next: pos + 1 + size };
    }
    return { len: info, next: pos + 1 };
  };
  const readObj = (index, depth) => {
    if (index >= numObjects || depth > 32) return null;
    if (memo.has(index)) return memo.get(index);
    const off = readUIntAt(buf, offsetTable + index * offSize, offSize);
    if (off >= buf.length) return null;
    const marker = buf[off];
    const type = marker >> 4;
    const info = marker & 15;
    let val = null;
    if (type === 0) {
      val = info === 8 ? false : info === 9 ? true : null;
    } else if (type === 1) {
      const size = 1 << info;
      if (size > 8 || off + 1 + size > buf.length) return null;
      if (size === 8) {
        const hi = readUIntAt(buf, off + 1, 4);
        const lo = readUIntAt(buf, off + 5, 4);
        val = hi * 0x100000000 + lo;
      } else val = readUIntAt(buf, off + 1, size);
    } else if (type === 2) {
      if (info === 2 && off + 5 <= buf.length) val = buf.readFloatBE(off + 1);
      else if (info === 3 && off + 9 <= buf.length) val = buf.readDoubleBE(off + 1);
    } else if (type === 3) {
      if (off + 9 <= buf.length) val = buf.readDoubleBE(off + 1);
    } else if (type === 4) {
      const L = readLength(off);
      if (!L) return null;
      val = buf.subarray(L.next, Math.min(buf.length, L.next + L.len));
    } else if (type === 5 || type === 6) {
      const L = readLength(off);
      if (!L) return null;
      const byteLen = type === 5 ? L.len : L.len * 2;
      if (L.next + byteLen > buf.length) return null;
      const slice = buf.subarray(L.next, L.next + byteLen);
      val = type === 5 ? slice.toString('latin1') : Buffer.from(slice).swap16().toString('utf16le');
    } else if (type === 0xA) {
      const L = readLength(off);
      if (!L) return null;
      const arr = [];
      for (let i = 0; i < L.len; i += 1) {
        const refPos = L.next + i * refSize;
        if (refPos + refSize > buf.length) return null;
        arr.push(readObj(readUIntAt(buf, refPos, refSize), depth + 1));
      }
      val = arr;
    } else if (type === 0xD) {
      const L = readLength(off);
      if (!L) return null;
      const obj = {};
      for (let i = 0; i < L.len; i += 1) {
        const keyPos = L.next + i * refSize;
        const valPos = L.next + (L.len + i) * refSize;
        if (valPos + refSize > buf.length) return null;
        const key = readObj(readUIntAt(buf, keyPos, refSize), depth + 1);
        const item = readObj(readUIntAt(buf, valPos, refSize), depth + 1);
        if (typeof key === 'string') obj[key] = item;
      }
      val = obj;
    } else if (type === 0x8) {
      val = readUIntAt(buf, off + 1, Math.min(info + 1, 4));
    }
    memo.set(index, val);
    return val;
  };
  try {
    return readObj(top, 0);
  } catch {
    return null;
  }
}

/** 解析 Info.plist 文本/二进制缓冲,提取应用身份与名称;失败返回 null。 */
export function parseAppPlist(buf) {
  if (!buf || !buf.length) return null;
  let values = null;
  if (buf.length >= 8 && buf.subarray(0, 6).toString('latin1') === 'bplist') {
    const parsed = parseBinaryPlist(buf);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) values = parsed;
  } else {
    values = plistValuesFromXml(buf.toString('utf8'));
  }
  return values && typeof values === 'object' ? values : null;
}

export function appFromBundleDir(dir, { readFile = fsReadFileSync, platform = process.platform } = {}) {
  const plistPath = join(dir, 'Contents', 'Info.plist');
  let buf;
  try {
    buf = readFile(plistPath);
  } catch {
    return null;
  }
  const values = parseAppPlist(buf);
  if (!values) return null;
  const rawId = typeof values.CFBundleIdentifier === 'string' ? values.CFBundleIdentifier.trim() : '';
  if (!rawId || rawId.length > 200) return null;
  const rawName = [values.CFBundleDisplayName, values.CFBundleName]
    .find((v) => typeof v === 'string' && v.trim());
  const name = (rawName ? rawName.trim() : basename(dir).replace(/\.app$/i, '')) || rawId;
  return { id: rawId, name: name.slice(0, 200), platform };
}

function listDir(dir, readdir) {
  try {
    const entries = readdir(dir, { withFileTypes: true });
    return entries.map((e) => ({ name: String(e.name || ''), isDir: Boolean(e.isDirectory && e.isDirectory()) }));
  } catch {
    return [];
  }
}

/**
 * 扫描 macOS 常见应用目录,返回 [{id, name}](按 bundle id 去重,保留同名不同 id 供歧义判定)。
 * 目录/文件读取可通过参数注入便于单测;Windows 返回空数组(应用按可执行文件路径解析)。
 */
export function listInstalledApps({
  platform = process.platform,
  homedir = () => osHomedir(),
  readdir = fsReaddirSync,
  readFile = fsReadFileSync,
  stat = fsStatSync,
  roots = null,
} = {}) {
  if (platform !== 'darwin') return [];
  const home = (() => { try { return homedir(); } catch { return osHomedir(); } })();
  const startDirs = (Array.isArray(roots) ? roots : [...MAC_ROOTS, home ? join(home, 'Applications') : null])
    .filter((d) => typeof d === 'string' && d);
  const seenIds = new Set();
  const apps = [];
  const queue = startDirs.map((dir) => ({ dir, depth: 0 }));
  while (queue.length && apps.length < MAC_APP_MAX) {
    const { dir, depth } = queue.shift();
    let entries = listDir(dir, readdir);
    if (!entries.length) {
      // 某些注入实现(或文件系统异常)不返回 Dirent:兜底用 stat 判定是否为目录。
      let names = [];
      try { names = readdir(dir); } catch { names = []; }
      entries = names.map((name) => ({ name: String(name), isDir: (() => { try { return stat(join(dir, String(name))).isDirectory(); } catch { return false; } })() }));
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (/\.app$/i.test(entry.name)) {
        const app = appFromBundleDir(full, { readFile, platform });
        if (!app || seenIds.has(app.id)) continue;
        seenIds.add(app.id);
        apps.push({ id: app.id, name: app.name });
        if (apps.length >= MAC_APP_MAX) break;
        continue;
      }
      if (entry.isDir && depth < MAC_SCAN_DEPTH && !SKIP_DIRS.has(entry.name)) queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return apps;
}

/** macOS 输入解析:bundle id 精确匹配优先,否则应用名大小写不敏感精确匹配。返回 {matches, byId}。 */
export function resolveMacAppInput(input, apps) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) return { matches: [], byId: false };
  const byId = (Array.isArray(apps) ? apps : []).filter((a) => a && a.id === text);
  if (byId.length) return { matches: byId, byId: true };
  const low = text.normalize('NFC').toLowerCase();
  const byName = (Array.isArray(apps) ? apps : []).filter((a) => a && typeof a.name === 'string'
    && a.name.normalize('NFC').toLowerCase() === low);
  return { matches: byName, byId: false };
}

function lexicalWindowsPath(raw) {
  const unified = raw.replace(/\//g, '\\');
  const segs = unified.split('\\');
  const drive = segs[0];
  const rest = segs.slice(1).filter((s) => s !== '' && s !== '.');
  return `${drive}\\${rest.join('\\')}`;
}

function isWindowsDrivePath(text) {
  return /^[A-Za-z]:[\\/]/.test(text);
}

function hasParentSegment(text) {
  return text.split(/[\\/]+/).slice(1).some((s) => s === '..');
}

/**
 * Windows 分支(静态加固;真机 E7 仍待验证):应用身份为可执行文件绝对路径。
 * - 只接受盘符绝对路径(^[A-Za-z]:[\\/]);UNC / \\?\ / \\.\ 设备路径、相对路径、含 `..` 段或控制符一律拒绝;
 * - 解析真实路径(realpath 注入优先;未注入时仅 win32 平台用 realpathSync.native),去掉 `\\?\` 前缀;
 *   解析失败 → not_found;非 win32 且未注入 realpath 时只做词法规范化(便于单测);
 * - 存在性:fileExists 注入则用之;未注入且 win32 用 existsSync;注入 realpath 且成功即存在;
 * - id 用规范化后的真实路径(保留大小写),显示名取末段去尾部空格/点并剥可执行扩展名。
 */
export function resolveWindowsApp(input, { fileExists = null, realpath = null } = {}) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return { ok: false, reason: 'not_found' };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return { ok: false, reason: 'not_found' };
  if (!isWindowsDrivePath(raw)) return { ok: false, reason: 'not_found' };
  if (hasParentSegment(raw)) return { ok: false, reason: 'not_found' };
  const lexical = lexicalWindowsPath(raw);
  if (!isWindowsDrivePath(lexical)) return { ok: false, reason: 'not_found' };

  if (typeof fileExists === 'function') {
    let exists = false;
    try { exists = fileExists(lexical) === true; } catch { exists = false; }
    if (!exists) return { ok: false, reason: 'not_found' };
  }
  let resolved = lexical;
  const realFn = typeof realpath === 'function'
    ? realpath
    : (process.platform === 'win32' ? (p) => realpathSync.native(p) : null);
  if (realFn) {
    let real;
    try { real = realFn(lexical); } catch { return { ok: false, reason: 'not_found' }; }
    if (typeof real !== 'string' || !real) return { ok: false, reason: 'not_found' };
    let clean = real.replace(/^\\\\\?\\/, '');
    if (clean.startsWith('\\\\')) return { ok: false, reason: 'not_found' };
    if (!isWindowsDrivePath(clean)) return { ok: false, reason: 'not_found' };
    clean = lexicalWindowsPath(clean);
    if (!isWindowsDrivePath(clean) || hasParentSegment(clean)) return { ok: false, reason: 'not_found' };
    resolved = clean;
  } else if (typeof fileExists !== 'function' && process.platform === 'win32') {
    if (!existsSync(lexical)) return { ok: false, reason: 'not_found' };
  }

  const parts = resolved.split(/[\\/]+/).filter(Boolean);
  let file = parts.length ? parts[parts.length - 1] : resolved;
  while (file.endsWith(' ') || file.endsWith('.')) file = file.slice(0, -1);
  const name = stripWindowsExecutableExtension(file) || file;
  return { ok: true, app: { id: resolved, name: name.slice(0, 200) } };
}

/** 候选列表的展示文本:名称加身份,用「、」连接。 */
export function formatAppCandidates(apps) {
  return (Array.isArray(apps) ? apps : []).map((a) => `${a.name}（${a.id}）`).join('、');
}
