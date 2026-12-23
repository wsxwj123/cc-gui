// r250 T5 / r483-5 —— 已安装应用的枚举与身份解析(macOS 扫描 .app 的 Info.plist;Windows 单次 PS 聚合 + 缓存)。
// 不依赖第三方库:XML plist 用正则取三个键;二进制 plist(bplist00)用最小解析器读字典/数组/字符串。
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync as fsReadFileSync, readdirSync as fsReaddirSync, realpathSync, statSync as fsStatSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { stripWindowsExecutableExtension } from './forbidden-apps.js';
import {
  APP_ID_MAX_LENGTH, emitLog, normalizeAppId, normalizeAppIdForGrant, sameAppId, sanitizeDisplayText,
} from './cu-common.js';
import { powershellExePath } from '../utils/win-cmd.js';

const execFileAsync = promisify(execFile);
const MAC_APP_MAX = 3000;
const WIN_APP_MAX = 3000;
const WIN_APPS_CACHE_TTL_MS = 30_000;
const WIN_APPS_TIMEOUT_MS = 15000;
const WIN_APPS_MAX_BUFFER = 4 * 1024 * 1024;
const MAC_SCAN_DEPTH = 4;
const SKIP_DIRS = new Set(['Contents', 'Resources', 'Frameworks', 'PlugIns', 'Helpers', 'XPCServices', 'MacOS']);
const MAC_ROOTS = [
  '/Applications', '/Applications/Utilities',
  '/System/Applications', '/System/Applications/Utilities',
  '/System/Library/CoreServices/Applications', '/System/Library/CoreServices',
];

const WIN_SOURCE_PRIORITY = Object.freeze({
  running: 5,
  startmenu: 4,
  uninstall: 3,
  apppaths: 2,
  builtin: 1,
});
const WIN_NOISE_EXE_RE = /^(?:unins\d*|uninstall|uninst|setup|install|installer|update|updater|squirrel|msiexec|crashpad_handler|elevate|helper)$/i;
const WIN_HOST_SHELL_NAMES = new Set(['applicationframehost', 'explorer']);
const WIN_STARTMENU_NOISE_EN_RE = /^(?:uninstall|readme|help|manual|license|release notes|documentation|website)\b/i;
const WIN_STARTMENU_NOISE_ZH_RE = /^(?:卸载|删除|帮助|说明|自述|许可|文档|更新|升级|修复|安装)/;

// Windows 单次只读枚举脚本(零用户输入拼接、脚本内仅使用单引号、无 BOM UTF-8、COM 对象 finally 释放、上限 2000 早停)。
const WIN_APPS_PS_SCRIPT = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false);',
  "$ErrorActionPreference = 'SilentlyContinue';",
  '$max = 2000;',
  '$dq = [string][char]34;',
  '$list = New-Object System.Collections.Generic.List[object];',
  'function Clean-ExePath([string]$raw) {',
  '  if ([string]::IsNullOrWhiteSpace($raw)) { return $null }',
  '  $p = [Environment]::ExpandEnvironmentVariables($raw);',
  "  $p = ($p -replace '\\s*,\\s*-?\\d+\\s*$','').Trim().Trim($dq).Trim();",
  "  $p = ($p -replace '\\s*,\\s*-?\\d+\\s*$','').Trim();",
  "  if ([string]::IsNullOrWhiteSpace($p) -or $p -match '[\\x00-\\x1f\\x7f]') { return $null }",
  "  if ($p -notmatch '^[A-Za-z]:[\\\\/]') { return $null }",
  "  if ($p.Substring(2).Contains(':')) { return $null }",
  "  if ($p -match '(?:^|[\\\\/])\\.\\.[\\s.]*(?:[\\\\/]|$)') { return $null }",
  "  if ($p -match '\\.exe$' -and (Test-Path -LiteralPath $p -PathType Leaf)) { return $p }",
  '  return $null',
  '}',
  'function Add-Item([string]$src, [string]$name, [string]$rawPath) {',
  '  if ($list.Count -ge $max) { return }',
  '  $p = Clean-ExePath $rawPath;',
  '  if ($p) { [void]$list.Add([pscustomobject]@{ source = $src; name = $name; path = $p }) }',
  '}',
  'try {',
  '  foreach ($proc in (Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })) {',
  '    if ($list.Count -ge $max) { break }',
  '    $exe = $null; $dn = $null;',
  '    try { $exe = $proc.MainModule.FileName } catch {}',
  '    if (-not $exe) { continue }',
  '    try { $dn = $proc.MainModule.FileVersionInfo.FileDescription } catch {}',
  '    if ([string]::IsNullOrWhiteSpace($dn)) { $dn = $proc.ProcessName }',
  "    Add-Item 'running' ([string]$dn) ([string]$exe);",
  '  }',
  '} catch {}',
  'try {',
  '  $roots = @();',
  "  if ($env:ProgramData) { $roots += (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs') }",
  "  if ($env:APPDATA) { $roots += (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs') }",
  '  $sh = $null;',
  '  try {',
  '    $sh = New-Object -ComObject WScript.Shell;',
  '    $q = New-Object System.Collections.Generic.Queue[object];',
  '    foreach ($r in $roots) { if (Test-Path -LiteralPath $r -PathType Container) { $q.Enqueue(@{ d = $r; dep = 0 }) } }',
  '    while ($q.Count -gt 0 -and $list.Count -lt $max) {',
  '      $cur = $q.Dequeue();',
  '      $items = Get-ChildItem -LiteralPath $cur.d -Force;',
  '      foreach ($it in $items) {',
  '        if ($list.Count -ge $max) { break }',
  '        if ($it.PSIsContainer) {',
  '          if ($cur.dep -lt 4) { $q.Enqueue(@{ d = $it.FullName; dep = ($cur.dep + 1) }) }',
  "        } elseif ($it.Extension -ieq '.lnk') {",
  '          $sc = $null;',
  '          try {',
  '            $sc = $sh.CreateShortcut($it.FullName);',
  "            Add-Item 'startmenu' ([System.IO.Path]::GetFileNameWithoutExtension($it.Name)) $sc.TargetPath;",
  '          } catch {} finally {',
  '            if ($sc) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sc) }',
  '          }',
  '        }',
  '      }',
  '    }',
  '  } finally {',
  '    if ($sh) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($sh) }',
  '  }',
  '} catch {}',
  'try {',
  '  $uKeys = @(',
  "    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
  "    'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
  "    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
  "    'HKCU:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
  '  );',
  '  foreach ($k in $uKeys) {',
  '    if ($list.Count -ge $max) { break }',
  '    foreach ($p in (Get-ItemProperty -Path $k)) {',
  '      if ($list.Count -ge $max) { break }',
  '      if ($p.SystemComponent -eq 1 -or $p.ParentKeyName -or [string]::IsNullOrWhiteSpace($p.DisplayName)) { continue }',
  "      if ($p.DisplayIcon) { Add-Item 'uninstall' ([string]$p.DisplayName) ([string]$p.DisplayIcon) }",
  '    }',
  '  }',
  '} catch {}',
  'try {',
  '  $aKeys = @(',
  "    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*',",
  "    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*'",
  '  );',
  '  foreach ($k in $aKeys) {',
  '    if ($list.Count -ge $max) { break }',
  '    foreach ($p in (Get-ItemProperty -Path $k)) {',
  '      if ($list.Count -ge $max) { break }',
  "      $defVal = $p.'(default)';",
  "      if ($defVal) { Add-Item 'apppaths' ([System.IO.Path]::GetFileNameWithoutExtension([string]$p.PSChildName)) ([string]$defVal) }",
  '    }',
  '  }',
  '} catch {}',
  'try {',
  '  $sr = if ($env:SystemRoot) { $env:SystemRoot } else { \'C:\\Windows\' };',
  "  Add-Item 'builtin' 'Notepad' (Join-Path $sr 'System32\\notepad.exe');",
  "  Add-Item 'builtin' 'Paint' (Join-Path $sr 'System32\\mspaint.exe');",
  '} catch {}',
  "if ($list.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($list) -Compress -Depth 3 }",
].join(' ');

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

function extractExecStdout(res) {
  if (typeof res === 'string') return res;
  if (res && typeof res.stdout === 'string') return res.stdout;
  return '';
}

function parseWindowsAppsJsonStrict(rawText) {
  if (typeof rawText !== 'string') return { ok: false, entries: [] };
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) return { ok: false, entries: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, entries: [] };
  }
  if (parsed === null) return { ok: true, entries: [] };
  if (Array.isArray(parsed)) {
    return { ok: true, entries: parsed.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) };
  }
  if (typeof parsed === 'object') {
    return { ok: true, entries: [parsed] };
  }
  return { ok: false, entries: [] };
}

/** 容错解析 Windows 应用枚举 JSON(支持 UTF-8 BOM、空串、单对象或数组;非法 JSON 返回 [] 不抛错)。 */
export function parseWindowsAppsJson(rawText) {
  return parseWindowsAppsJsonStrict(rawText).entries;
}

function extractWindowsCandidatePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.replace(/^\uFEFF/, '').trim();
  p = p.replace(/\s*,\s*-?\d+\s*$/, '').trim();
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
    p = p.slice(1, -1).trim();
  } else {
    p = p.replace(/^"+|"+$/g, '').trim();
  }
  p = p.replace(/\s*,\s*-?\d+\s*$/, '').trim();
  return p;
}

function isNoiseOrHostExe(winPath) {
  const parts = winPath.split(/[\\/]+/).filter(Boolean);
  let file = parts.length ? parts[parts.length - 1] : '';
  while (file.endsWith(' ') || file.endsWith('.')) file = file.slice(0, -1);
  if (!file.toLowerCase().endsWith('.exe')) return true;
  const stem = file.slice(0, -4).toLowerCase();
  if (!stem) return true;
  if (WIN_HOST_SHELL_NAMES.has(stem)) return true;
  if (WIN_NOISE_EXE_RE.test(stem)) return true;
  return false;
}

/**
 * 两阶段清洗 Windows 应用候选列表:
 *   阶段 1(纯内存):路径提取、安全形态、.exe、显示名清洗与噪音/宿主壳过滤、授权 id 长度/字符校验、来源优先级初去重;
 *   阶段 2(文件系统校验):对幸存候选走 resolveWindowsApp 并复核真实路径、终去重与截断。
 */
export function normalizeWindowsAppEntries(
  entries,
  { fileExists = null, realpath = null, max = WIN_APP_MAX, includePath = false, logger = null } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const limit = Number.isInteger(max) && max > 0 ? max : WIN_APP_MAX;
  const stage1 = new Map();
  let skippedTooLong = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const extracted = extractWindowsCandidatePath(entry.path);
    if (!extracted) continue;
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(extracted)) continue;
    if (!isWindowsDrivePath(extracted)) continue;
    if (hasWindowsAdsColon(extracted)) continue;
    if (hasParentSegment(extracted)) continue;
    const lexical = lexicalWindowsPath(extracted);
    if (!isWindowsDrivePath(lexical)) continue;
    if (!/\.exe$/i.test(lexical)) continue;
    if (isNoiseOrHostExe(lexical)) continue;

    const source = typeof entry.source === 'string' ? entry.source.toLowerCase() : '';
    const cleanName = sanitizeDisplayText(typeof entry.name === 'string' ? entry.name : '', 200);
    if (source === 'startmenu' && cleanName) {
      if (WIN_STARTMENU_NOISE_EN_RE.test(cleanName) || WIN_STARTMENU_NOISE_ZH_RE.test(cleanName)) continue;
    }

    const grantCheck = normalizeAppIdForGrant(lexical, 'win32');
    if (!grantCheck.ok) {
      if (lexical.trim().normalize('NFC').length > APP_ID_MAX_LENGTH) skippedTooLong += 1;
      continue;
    }

    const key = normalizeAppId(grantCheck.id, 'win32');
    if (!key) continue;
    const prio = WIN_SOURCE_PRIORITY[source] || 0;
    const prev = stage1.get(key);
    if (!prev) {
      stage1.set(key, { path: grantCheck.id, name: cleanName, prio });
    } else if (prio > prev.prio) {
      stage1.set(key, { path: grantCheck.id, name: cleanName || prev.name, prio });
    } else if (prio === prev.prio && !prev.name && cleanName) {
      stage1.set(key, { ...prev, name: cleanName });
    }
  }

  if (skippedTooLong > 0) {
    emitLog(logger, 'debug', `[cu-apps] skipped ${skippedTooLong} windows app(s) exceeding max id length`);
  }

  const ordered = [...stage1.values()].sort((a, b) => b.prio - a.prio);
  const finalMap = new Map();
  for (const cand of ordered) {
    const r = resolveWindowsApp(cand.path, { fileExists, realpath });
    if (!r.ok) continue;
    const realId = r.app.id;
    if (!/\.exe$/i.test(realId)) continue;
    if (isNoiseOrHostExe(realId)) continue;
    const grantCheck = normalizeAppIdForGrant(realId, 'win32');
    if (!grantCheck.ok) continue;
    const finalKey = normalizeAppId(realId, 'win32');
    if (!finalKey) continue;
    const finalName = cand.name || sanitizeDisplayText(r.app.name, 200) || realId;
    const existing = finalMap.get(finalKey);
    if (existing) {
      if (cand.prio > existing.prio) {
        finalMap.set(finalKey, { id: realId, name: cand.name || existing.name, prio: cand.prio });
      }
      continue;
    }
    if (finalMap.size >= limit) continue;
    finalMap.set(finalKey, { id: realId, name: finalName, prio: cand.prio });
  }

  return [...finalMap.values()].map((item) => (
    includePath ? { id: item.id, name: item.name, path: item.id } : { id: item.id, name: item.name }
  ));
}

let winAppsCache = { expiresAt: 0, records: null };
let winAppsInFlight = null;
let winAppsCacheEpoch = 0;

/** 清空 Windows 已安装应用异步缓存并推进 epoch(测试隔离 / 手动刷新)。 */
export function clearWindowsAppsCache() {
  winAppsCacheEpoch += 1;
  winAppsCache = { expiresAt: 0, records: null };
  winAppsInFlight = null;
}

function projectWindowsApps(records, includePath) {
  return records.map((r) => (includePath ? { id: r.id, name: r.name, path: r.id } : { id: r.id, name: r.name }));
}

function listDarwinInstalledApps({
  platform = 'darwin',
  homedir = () => osHomedir(),
  readdir = fsReaddirSync,
  readFile = fsReadFileSync,
  stat = fsStatSync,
  roots = null,
  includePath = false,
} = {}) {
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
        apps.push(includePath ? { id: app.id, name: app.name, path: full } : { id: app.id, name: app.name });
        if (apps.length >= MAC_APP_MAX) break;
        continue;
      }
      if (entry.isDir && depth < MAC_SCAN_DEPTH && !SKIP_DIRS.has(entry.name)) queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return apps;
}

/**
 * 同步扫描已安装应用:
 *   - darwin:扫描常见 .app 目录(默认返回 [{id, name}],includePath: true 附带 path);
 *   - win32:同步调用单次 PowerShell 枚举 + Node 清洗(不读写异步缓存 winAppsCache,也不与单飞状态交互)。
 */
export function listInstalledApps(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform || process.platform;
  if (platform === 'darwin') return listDarwinInstalledApps(opts);
  if (platform === 'win32') {
    const run = typeof opts.execFileSync === 'function' ? opts.execFileSync : execFileSync;
    const timeout = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WIN_APPS_TIMEOUT_MS;
    const env = opts.env || process.env;
    let raw;
    try {
      raw = run(
        powershellExePath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_APPS_PS_SCRIPT],
        {
          encoding: 'utf8',
          timeout,
          windowsHide: true,
          maxBuffer: WIN_APPS_MAX_BUFFER,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
    } catch {
      return [];
    }
    const parsed = parseWindowsAppsJsonStrict(typeof raw === 'string' ? raw : '');
    if (!parsed.ok) return [];
    return normalizeWindowsAppEntries(parsed.entries, {
      fileExists: opts.fileExists || null,
      realpath: opts.realpath || null,
      max: opts.max ?? WIN_APP_MAX,
      includePath: opts.includePath === true,
      logger: opts.logger || null,
    });
  }
  return [];
}

/**
 * 异步枚举已安装应用(请求路径首选):
 *   - darwin:直接返回 listInstalledApps(options);
 *   - win32:异步 PowerShell + 30s TTL 单飞缓存(缓存仅由显式 noCache 控制;失败/非法 JSON 不写缓存;读出按 includePath 投影新对象)。
 */
export async function listInstalledAppsAsync(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return listInstalledApps(opts);

  const run = typeof opts.execFile === 'function' ? opts.execFile : execFileAsync;
  const timeout = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WIN_APPS_TIMEOUT_MS;
  const env = opts.env || process.env;
  const includePath = opts.includePath === true;
  const noCache = opts.noCache === true;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const max = opts.max ?? WIN_APP_MAX;
  const fileExists = opts.fileExists || null;
  const realpath = opts.realpath || null;
  const logger = opts.logger || null;

  const fetchOnce = async () => {
    let raw;
    try {
      const res = await run(
        powershellExePath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_APPS_PS_SCRIPT],
        {
          encoding: 'utf8',
          timeout,
          windowsHide: true,
          maxBuffer: WIN_APPS_MAX_BUFFER,
        },
      );
      raw = extractExecStdout(res);
    } catch {
      return { ok: false, records: [] };
    }
    const parsed = parseWindowsAppsJsonStrict(raw);
    if (!parsed.ok) return { ok: false, records: [] };
    const normalized = normalizeWindowsAppEntries(parsed.entries, {
      fileExists,
      realpath,
      max,
      includePath: false,
      logger,
    });
    return { ok: true, records: normalized };
  };

  if (noCache) {
    const res = await fetchOnce();
    return projectWindowsApps(res.records, includePath);
  }

  const nowMs = now();
  if (winAppsCache.records && winAppsCache.expiresAt > nowMs) {
    return projectWindowsApps(winAppsCache.records, includePath);
  }

  if (winAppsInFlight) {
    const recs = await winAppsInFlight;
    return projectWindowsApps(recs, includePath);
  }

  const startEpoch = winAppsCacheEpoch;
  const currentPromise = (async () => {
    const res = await fetchOnce();
    if (res.ok && startEpoch === winAppsCacheEpoch) {
      winAppsCache = {
        expiresAt: now() + WIN_APPS_CACHE_TTL_MS,
        records: res.records,
      };
    }
    return res.records;
  })();

  winAppsInFlight = currentPromise;
  try {
    const recs = await currentPromise;
    return projectWindowsApps(recs, includePath);
  } finally {
    if (winAppsInFlight === currentPromise) {
      winAppsInFlight = null;
    }
  }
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

function hasWindowsAdsColon(text) {
  return typeof text === 'string' && text.length > 2 && text.slice(2).includes(':');
}

function hasParentSegment(text) {
  return text.split(/[\\/]+/).slice(1).some((s) => /^\.\.[\s.]*$/u.test(s));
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
  if (hasWindowsAdsColon(raw)) return { ok: false, reason: 'not_found' };
  if (hasParentSegment(raw)) return { ok: false, reason: 'not_found' };
  const lexical = lexicalWindowsPath(raw);
  if (!isWindowsDrivePath(lexical) || hasWindowsAdsColon(lexical)) return { ok: false, reason: 'not_found' };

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
    if (!isWindowsDrivePath(clean) || hasWindowsAdsColon(clean)) return { ok: false, reason: 'not_found' };
    clean = lexicalWindowsPath(clean);
    if (!isWindowsDrivePath(clean) || hasWindowsAdsColon(clean) || hasParentSegment(clean)) return { ok: false, reason: 'not_found' };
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

/**
 * Windows 输入解析:
 *   - 路径形态(含 \ / : 或等于 . / ..):仅走 resolveWindowsApp(非法形态不触碰文件系统),匹配已安装列表时优先沿用友好名;
 *   - 普通应用名:在 installedApps 中按 NFC + 大小写不敏感精确匹配,唯一命中后经 resolveWindowsApp 二次核实存在性。
 */
export function resolveWindowsAppInput(input, installedApps, { fileExists = null, realpath = null } = {}) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return { matches: [], byId: false };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return { matches: [], byId: false };
  const list = Array.isArray(installedApps) ? installedApps : [];
  const isPathLike = /[\\/:]/.test(raw) || raw === '.' || raw === '..';
  if (isPathLike) {
    const r = resolveWindowsApp(raw, { fileExists, realpath });
    if (!r.ok) return { matches: [], byId: false };
    const grantCheck = normalizeAppIdForGrant(r.app.id, 'win32');
    if (!grantCheck.ok) return { matches: [], byId: false };
    const hit = list.find((a) => a && sameAppId(a.id || a.bundleId, grantCheck.id, 'win32'));
    const name = (hit && typeof hit.name === 'string' && hit.name.trim()) ? hit.name.trim() : r.app.name;
    return { matches: [{ id: grantCheck.id, name }], byId: true };
  }
  const want = raw.normalize('NFC').toLowerCase();
  const byName = [];
  const seen = new Set();
  for (const a of list) {
    if (!a || typeof a.name !== 'string') continue;
    if (a.name.normalize('NFC').toLowerCase() !== want) continue;
    const id = typeof a.id === 'string' ? a.id : (typeof a.bundleId === 'string' ? a.bundleId : '');
    const key = normalizeAppId(id, 'win32');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    byName.push({ id, name: a.name });
  }
  if (byName.length === 0) return { matches: [], byId: false };
  if (byName.length > 1) return { matches: byName, byId: false };
  const hit = byName[0];
  const verified = resolveWindowsApp(hit.id, { fileExists, realpath });
  if (!verified.ok) return { matches: [], byId: false };
  const grantCheck = normalizeAppIdForGrant(verified.app.id, 'win32');
  if (!grantCheck.ok) return { matches: [], byId: false };
  return {
    matches: [{ id: grantCheck.id, name: hit.name || verified.app.name }],
    byId: false,
  };
}

/** 候选列表的展示文本:名称加身份,用「、」连接。 */
export function formatAppCandidates(apps) {
  return (Array.isArray(apps) ? apps : []).map((a) => `${a.name}（${a.id}）`).join('、');
}
