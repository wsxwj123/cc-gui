// r331b: 本机 Chrome/Edge 白名单只读预览与增量导入器（严禁触碰 Cookies / Login Data / Web Data 等加密凭据）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LOCALE_RE,
  EXTENSION_ID_RE,
  EXTENSION_VER_RE,
  ManagedBrowserError,
  assertProfileId,
  isPlainObject,
  managedProfileDir,
  managedProfilesRoot,
  parseSafeJson,
  sanitizeSingleLine,
  validateUrlSyntax,
} from '../utils/managed-browser-guard.js';
import { resolveImportSource } from './managed-browser-detect.js';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_BOOKMARKS_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_PREFS_BYTES = 10 * 1024 * 1024;     // 10 MiB
const MAX_SQLITE_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_EXT_MANIFEST_BYTES = 256 * 1024;    // 256 KiB
const MAX_EXT_MESSAGES_BYTES = 512 * 1024;    // 512 KiB
const MAX_EXTENSIONS = 200;
const MAX_TOP_SITES = 20;
const MAX_BOOKMARK_DEPTH = 16;
const MAX_BOOKMARK_NODES = 10_000;

export const ALLOWED_PREF_LEAF_PATHS = Object.freeze([
  ['intl', 'accept_languages'],
  ['bookmark_bar', 'show_on_all_tabs'],
  ['browser', 'show_home_button'],
  ['browser', 'theme', 'color_scheme2'],
  ['browser', 'theme', 'follows_system_colors'],
  ['download', 'prompt_for_download'],
  ['spellcheck', 'dictionaries'],
]);

let sqliteAvailableCache = null;

async function loadNodeSqlite() {
  if (sqliteAvailableCache === false) return null;
  try {
    const mod = await import('node:sqlite');
    if (typeof mod?.DatabaseSync === 'function') {
      sqliteAvailableCache = true;
      return mod.DatabaseSync;
    }
  } catch { /* Node < 22.13 or disabled */ }
  sqliteAvailableCache = false;
  return null;
}

export async function isSqliteHistoryImportSupported() {
  return Boolean(await loadNodeSqlite());
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dirPath, 0o700); } catch { /* ignore */ }
  }
}

function assertPathNotSymlink(filePath) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw new ManagedBrowserError(403, 'MB_IMPORT_WRITE_FAILED', `拒绝读写符号链接目标: ${path.basename(filePath)}`);
    }
  } catch (err) {
    if (err instanceof ManagedBrowserError) throw err;
    if (err?.code !== 'ENOENT') throw err;
  }
}

async function renameWithWinRetryAsync(fromPath, toPath) {
  const retryCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
  let delayMs = 30;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      if (attempt === 4 || !retryCodes.has(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }
}

async function atomicWriteJsonFile(targetPath, obj) {
  ensurePrivateDir(path.dirname(targetPath));
  assertPathNotSymlink(targetPath);
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const data = `${JSON.stringify(obj, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    }
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    await renameWithWinRetryAsync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** 用 O_NOFOLLOW 安全读取普通文本文件并校验字节上限，绝不跟随符号链接。 */
function readRegularFileNoFollow(filePath, maxBytes) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!lst.isFile()) return { ok: false, reason: 'not_file' };
  if (lst.size > maxBytes) return { ok: false, reason: 'too_large' };

  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not_file' };
    if (st.size > maxBytes) return { ok: false, reason: 'too_large' };
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, text: buf.subarray(0, offset).toString('utf8') };
  } catch (err) {
    if (err?.code === 'ELOOP') return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function copyRegularFileNoFollow(srcPath, destPath, budget) {
  let lst;
  try {
    lst = fs.lstatSync(srcPath);
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : 'unreadable', bytes: 0 };
  }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', bytes: 0 };
  if (!lst.isFile()) return { ok: false, reason: 'not_file', bytes: 0 };
  if (lst.size > budget.remaining) return { ok: false, reason: 'too_large', bytes: 0 };

  let srcFd;
  let dstFd;
  try {
    srcFd = fs.openSync(srcPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(srcFd);
    if (!st.isFile()) return { ok: false, reason: 'not_file', bytes: 0 };
    if (st.size > budget.remaining) return { ok: false, reason: 'too_large', bytes: 0 };
    dstFd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const n = fs.readSync(srcFd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > budget.remaining) {
        return { ok: false, reason: 'too_large', bytes: total };
      }
      fs.writeSync(dstFd, chunk, 0, n);
    }
    budget.remaining -= total;
    return { ok: true, bytes: total };
  } catch (err) {
    if (err?.code === 'ELOOP') return { ok: false, reason: 'symlink', bytes: 0 };
    return { ok: false, reason: 'unreadable', bytes: 0 };
  } finally {
    if (srcFd !== undefined) { try { fs.closeSync(srcFd); } catch { /* ignore */ } }
    if (dstFd !== undefined) { try { fs.closeSync(dstFd); } catch { /* ignore */ } }
  }
}

function isSafeHttpUrl(raw) {
  const checked = validateUrlSyntax(raw, { allowAboutBlank: false });
  if (!checked.ok || !checked.url) return null;
  return checked.url;
}

// ── 1. 书签白名单解析 ───────────────────────────────────────────────────────

function extractBookmarksFromSource(profileDir) {
  const res = readRegularFileNoFollow(path.join(profileDir, 'Bookmarks'), MAX_BOOKMARKS_BYTES);
  if (!res.ok) {
    return {
      nodes: [],
      count: 0,
      skipped: res.reason === 'missing' ? [] : [`bookmarks:${res.reason}`],
    };
  }
  let doc;
  try {
    doc = parseSafeJson(res.text);
  } catch {
    return { nodes: [], count: 0, skipped: ['bookmarks:corrupt_json'] };
  }
  const roots = doc?.roots;
  if (!roots || typeof roots !== 'object') {
    return { nodes: [], count: 0, skipped: ['bookmarks:invalid_structure'] };
  }

  let totalNodes = 0;
  let urlCount = 0;
  let skippedInvalid = 0;

  const walkChildren = (children, depth) => {
    if (!Array.isArray(children) || depth > MAX_BOOKMARK_DEPTH) return [];
    const seenUrls = new Set();
    const out = [];
    for (const node of children) {
      if (totalNodes >= MAX_BOOKMARK_NODES) break;
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'url') {
        const u = isSafeHttpUrl(node.url);
        if (!u) {
          skippedInvalid += 1;
          continue;
        }
        const href = u.href;
        if (seenUrls.has(href)) continue;
        seenUrls.add(href);
        totalNodes += 1;
        urlCount += 1;
        out.push({
          type: 'url',
          name: sanitizeSingleLine(typeof node.name === 'string' ? node.name : href, 200) || href,
          url: href,
        });
      } else if (node.type === 'folder') {
        if (depth >= MAX_BOOKMARK_DEPTH) {
          skippedInvalid += 1;
          continue;
        }
        const sub = walkChildren(node.children, depth + 1);
        if (sub.length === 0) continue;
        totalNodes += 1;
        out.push({
          type: 'folder',
          name: sanitizeSingleLine(typeof node.name === 'string' ? node.name : '未命名文件夹', 200) || '未命名文件夹',
          children: sub,
        });
      }
    }
    return out;
  };

  const importedChildren = [];
  for (const rootKey of ['bookmark_bar', 'other', 'synced']) {
    const rootNode = roots[rootKey];
    if (rootNode && Array.isArray(rootNode.children)) {
      importedChildren.push(...walkChildren(rootNode.children, 1));
    }
  }

  return {
    nodes: importedChildren,
    count: urlCount,
    skipped: skippedInvalid > 0 ? [`bookmarks:filtered_${skippedInvalid}_invalid`] : [],
  };
}

function findMaxBookmarkId(node, curMax = 3) {
  let max = curMax;
  if (!node || typeof node !== 'object') return max;
  const n = Number(node.id);
  if (Number.isInteger(n) && n > max) max = n;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      max = findMaxBookmarkId(child, max);
    }
  }
  return max;
}

function assignBookmarkIds(nodes, idState) {
  const nowChromeTime = String((Date.now() + 11644473600000) * 1000);
  return nodes.map((node) => {
    idState.next += 1;
    const id = String(idState.next);
    const guid = crypto.randomUUID();
    if (node.type === 'folder') {
      return {
        date_added: nowChromeTime,
        date_modified: nowChromeTime,
        guid,
        id,
        name: node.name,
        type: 'folder',
        children: assignBookmarkIds(node.children || [], idState),
      };
    }
    return {
      date_added: nowChromeTime,
      guid,
      id,
      name: node.name,
      type: 'url',
      url: node.url,
    };
  });
}

// ── 2. 偏好白名单解析（仅 7 个纯值叶键）─────────────────────────────────────

function getNestedValue(obj, pathKeys) {
  let cur = obj;
  for (const k of pathKeys) {
    if (!cur || typeof cur !== 'object' || !(k in cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function isAllowedPrefLeafValue(leafPath, val) {
  const key = leafPath.join('.');
  if (key === 'intl.accept_languages') {
    return typeof val === 'string' && val.length > 0 && val.length <= 200;
  }
  if (key === 'browser.theme.color_scheme2') {
    return Number.isInteger(val) && val >= 0 && val <= 10;
  }
  if (key === 'spellcheck.dictionaries') {
    return Array.isArray(val) && val.length <= 20 && val.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 32);
  }
  return typeof val === 'boolean';
}

function cloneSafePrefValue(val) {
  if (Array.isArray(val)) return val.map((x) => sanitizeSingleLine(String(x), 32)).filter(Boolean);
  if (typeof val === 'string') return sanitizeSingleLine(val, 200);
  return val;
}

function setNestedValue(target, pathKeys, value) {
  let cur = target;
  for (let i = 0; i < pathKeys.length - 1; i += 1) {
    const k = pathKeys[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      cur[k] = Object.create(null);
    }
    cur = cur[k];
  }
  cur[pathKeys[pathKeys.length - 1]] = value;
}

function extractPreferencesFromSource(profileDir) {
  const res = readRegularFileNoFollow(path.join(profileDir, 'Preferences'), MAX_PREFS_BYTES);
  if (!res.ok) {
    return {
      entries: [],
      keys: [],
      skipped: res.reason === 'missing' ? [] : [`preferences:${res.reason}`],
    };
  }
  let doc;
  try {
    doc = parseSafeJson(res.text);
  } catch {
    return { entries: [], keys: [], skipped: ['preferences:corrupt_json'] };
  }
  if (!doc || typeof doc !== 'object') {
    return { entries: [], keys: [], skipped: ['preferences:invalid_structure'] };
  }

  const entries = [];
  const keys = [];
  for (const leafPath of ALLOWED_PREF_LEAF_PATHS) {
    const val = getNestedValue(doc, leafPath);
    if (val === undefined) continue;
    if (!isAllowedPrefLeafValue(leafPath, val)) continue;
    const dotKey = leafPath.join('.');
    entries.push({ path: leafPath, key: dotKey, value: cloneSafePrefValue(val) });
    keys.push(dotKey);
  }
  return { entries, keys, skipped: [] };
}

// ── 3. 常用站点 Top 20（SQLite WAL/SHM 临时隔离副本只读查询）─────────────────

function sanitizeTopSiteUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || Buffer.byteLength(s, 'utf8') > 2048 || /[\x00-\x1f\x7f\\]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.port === '0') return null;
  // 剥离内嵌凭据、query 与 hash，仅留 origin + pathname，并复核清洗结果符合严格 URL 语法
  const cleaned = `${u.origin}${u.pathname || '/'}`;
  const check = validateUrlSyntax(cleaned, { allowAboutBlank: false });
  return check.ok ? cleaned : null;
}

async function querySqliteCopy(DatabaseSync, srcDbPath, tableName, sql, tmpBaseDir) {
  const tmpDir = path.join(tmpBaseDir, crypto.randomUUID());
  ensurePrivateDir(tmpDir);
  const budget = { remaining: MAX_SQLITE_TOTAL_BYTES };
  const baseName = path.basename(srcDbPath);
  const copiedDb = path.join(tmpDir, baseName);

  let db = null;
  try {
    const mainCopy = copyRegularFileNoFollow(srcDbPath, copiedDb, budget);
    if (!mainCopy.ok) {
      return { ok: false, reason: mainCopy.reason, rows: [] };
    }
    for (const suffix of ['-wal', '-shm']) {
      const sideSrc = `${srcDbPath}${suffix}`;
      if (fs.existsSync(sideSrc)) {
        const sideCopy = copyRegularFileNoFollow(sideSrc, `${copiedDb}${suffix}`, budget);
        if (!sideCopy.ok && sideCopy.reason !== 'missing') {
          return { ok: false, reason: sideCopy.reason, rows: [] };
        }
      }
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        // 以独立副本打开后立即启用只读与禁不可信 Schema 防护，杜绝恶意触发器/视图执行
        db = new DatabaseSync(copiedDb, { readOnly: false });
        db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
        const tbl = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(tableName);
        if (!tbl) {
          return { ok: false, reason: 'missing_table', rows: [] };
        }
        const rows = db.prepare(sql).all();
        return { ok: true, reason: null, rows: Array.isArray(rows) ? rows : [] };
      } catch (err) {
        lastErr = err;
        if (db) {
          try { db.close(); } catch { /* ignore */ }
          db = null;
        }
        const msg = String(err?.message || '');
        if (/SQLITE_BUSY|database is locked/i.test(msg) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
          continue;
        }
        if (/SQLITE_CORRUPT|not a database|malformed/i.test(msg)) {
          return { ok: false, reason: 'corrupt', rows: [] };
        }
        return { ok: false, reason: 'sqlite_error', rows: [] };
      }
    }
    return { ok: false, reason: lastErr ? 'busy' : 'sqlite_error', rows: [] };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function extractTopSitesFromSource(profileDir, homeOverride = null) {
  const DatabaseSync = await loadNodeSqlite();
  if (!DatabaseSync) {
    return { sites: [], source: 'none', skipped: ['topSites:sqlite_unavailable'] };
  }
  const tmpBase = path.join(managedProfilesRoot(homeOverride), '.tmp-import');
  ensurePrivateDir(tmpBase);

  const normalizeRows = (rows) => {
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      const cleanUrl = sanitizeTopSiteUrl(row?.url);
      if (!cleanUrl || seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      const title = sanitizeSingleLine(typeof row?.title === 'string' ? row.title : '', 200) || cleanUrl;
      out.push({ url: cleanUrl, title });
      if (out.length >= MAX_TOP_SITES) break;
    }
    return out;
  };

  const skipped = [];
  const topSitesDb = path.join(profileDir, 'Top Sites');
  const topRes = await querySqliteCopy(
    DatabaseSync,
    topSitesDb,
    'top_sites',
    'SELECT url, title FROM top_sites ORDER BY url_rank ASC LIMIT 100',
    tmpBase,
  );
  if (topRes.ok) {
    const sites = normalizeRows(topRes.rows);
    if (sites.length > 0) {
      return { sites, source: 'top_sites', skipped: [] };
    }
  } else if (topRes.reason !== 'missing') {
    skipped.push(`topSites:${topRes.reason}`);
  }

  // 回退读取 History
  const historyDb = path.join(profileDir, 'History');
  const histRes = await querySqliteCopy(
    DatabaseSync,
    historyDb,
    'urls',
    'SELECT url, title FROM urls ORDER BY visit_count DESC, last_visit_time DESC LIMIT 100',
    tmpBase,
  );
  if (histRes.ok) {
    const sites = normalizeRows(histRes.rows);
    if (sites.length > 0) {
      return { sites, source: 'history', skipped: [] };
    }
  } else if (histRes.reason !== 'missing') {
    skipped.push(`history:${histRes.reason}`);
  }

  return { sites: [], source: 'none', skipped };
}

// ── 4. 已装扩展名称清单（仅元数据与固定官方商店链接，绝不复制源码）───────────

function resolveI18nMessage(rawName, verDir, defaultLocale) {
  if (typeof rawName !== 'string') return '';
  const m = rawName.match(/^__MSG_([A-Za-z0-9_@-]+)__$/);
  if (!m) return rawName;
  if (typeof defaultLocale !== 'string' || !DEFAULT_LOCALE_RE.test(defaultLocale)) return rawName;
  const msgPath = path.join(verDir, '_locales', defaultLocale, 'messages.json');
  const res = readRegularFileNoFollow(msgPath, MAX_EXT_MESSAGES_BYTES);
  if (!res.ok) return rawName;
  try {
    const dict = parseSafeJson(res.text);
    const key = m[1];
    const direct = dict?.[key]?.message;
    if (typeof direct === 'string' && direct.trim()) return direct;
    const lowerKey = key.toLowerCase();
    for (const [k, v] of Object.entries(dict || {})) {
      if (k.toLowerCase() === lowerKey && typeof v?.message === 'string' && v.message.trim()) {
        return v.message;
      }
    }
  } catch { /* ignore */ }
  return rawName;
}

function sanitizeExtensionVersion(rawVer, fallbackDirVer) {
  const clean = (v) => String(v || '').trim().replace(/[. ]+$/g, '');
  const cand1 = clean(rawVer);
  if (cand1 && EXTENSION_VER_RE.test(cand1)) return cand1;
  const cand2 = clean(fallbackDirVer);
  if (cand2 && EXTENSION_VER_RE.test(cand2)) return cand2;
  return '0.0.0';
}

function storeUrlForExtension(browser, extId) {
  if (browser === 'edge') {
    return `https://microsoftedge.microsoft.com/addons/detail/${extId}`;
  }
  return `https://chromewebstore.google.com/detail/${extId}`;
}

function extractExtensionsFromSource(profileDir, browser) {
  const extRoot = path.join(profileDir, 'Extensions');
  let lst;
  try {
    lst = fs.lstatSync(extRoot);
  } catch {
    return { extensions: [], skipped: [] };
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { extensions: [], skipped: ['extensions:invalid_dir'] };
  }

  let idEnts;
  try {
    idEnts = fs.readdirSync(extRoot, { withFileTypes: true });
  } catch {
    return { extensions: [], skipped: ['extensions:unreadable'] };
  }

  const extensions = [];
  const skipped = [];
  for (const ent of idEnts) {
    if (extensions.length >= MAX_EXTENSIONS) break;
    if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
    if (!EXTENSION_ID_RE.test(ent.name)) continue;

    const extId = ent.name;
    const extIdDir = path.join(extRoot, extId);
    let verEnts;
    try {
      verEnts = fs.readdirSync(extIdDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const validVers = verEnts
      .filter((v) => !v.isSymbolicLink() && v.isDirectory() && EXTENSION_VER_RE.test(v.name))
      .map((v) => v.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (validVers.length === 0) continue;

    const chosenVer = validVers[0];
    const verDir = path.join(extIdDir, chosenVer);
    const manRes = readRegularFileNoFollow(path.join(verDir, 'manifest.json'), MAX_EXT_MANIFEST_BYTES);
    if (!manRes.ok) {
      skipped.push(`extension:${extId}:${manRes.reason}`);
      continue;
    }
    let manifest;
    try {
      manifest = parseSafeJson(manRes.text);
    } catch {
      skipped.push(`extension:${extId}:corrupt_manifest`);
      continue;
    }
    if (!manifest || typeof manifest !== 'object') continue;
    const resolvedName = resolveI18nMessage(manifest.name || extId, verDir, manifest.default_locale);
    const cleanName = sanitizeSingleLine(resolvedName, 100) || extId;
    const cleanVersion = sanitizeExtensionVersion(manifest.version, chosenVer);
    extensions.push({
      id: extId,
      name: cleanName,
      version: cleanVersion,
      storeUrl: storeUrlForExtension(browser, extId),
    });
  }

  return { extensions, skipped };
}

// ── 5. 对外只读预览、原子导入与已导入数据管理 ─────────────────────────────────

export async function previewImport({ sourceId, targetRunning = false, homeOverride = null } = {}) {
  const source = resolveImportSource(sourceId, { homeOverride });
  if (!source) {
    throw new ManagedBrowserError(400, 'MB_INVALID_SOURCE_ID', '无效的本机浏览器资料源标识');
  }
  const bm = extractBookmarksFromSource(source.profileDir);
  const pr = extractPreferencesFromSource(source.profileDir);
  const ts = await extractTopSitesFromSource(source.profileDir, homeOverride);
  const ex = extractExtensionsFromSource(source.profileDir, source.browser);

  return {
    ok: true,
    sourceId: source.sourceId,
    summary: {
      bookmarksCount: bm.count,
      preferencesKeys: pr.keys,
      topSitesCount: ts.sites.length,
      topSitesSource: ts.source,
      extensionsCount: ex.extensions.length,
    },
    skipped: [...bm.skipped, ...pr.skipped, ...ts.skipped, ...ex.skipped],
    targetRunning: Boolean(targetRunning),
  };
}

function importedDataPath(profileId = 'default', homeOverride = null) {
  return path.join(managedProfileDir(profileId, homeOverride), 'cgui-imported.json');
}

export function readImportedData(profileId = 'default', homeOverride = null) {
  const pid = assertProfileId(profileId);
  const p = importedDataPath(pid, homeOverride);
  const res = readRegularFileNoFollow(p, 2 * 1024 * 1024);
  if (!res.ok) {
    return { ok: true, profileId: pid, topSites: [], extensions: [] };
  }
  try {
    const parsed = parseSafeJson(res.text);
    const topSites = Array.isArray(parsed?.topSites) ? parsed.topSites.slice(0, MAX_TOP_SITES) : [];
    const extensions = Array.isArray(parsed?.extensions) ? parsed.extensions.slice(0, MAX_EXTENSIONS) : [];
    return { ok: true, profileId: pid, topSites, extensions };
  } catch {
    return { ok: true, profileId: pid, topSites: [], extensions: [] };
  }
}

export async function deleteImportedData({ profileId = 'default', kind = 'all', homeOverride = null } = {}) {
  const pid = assertProfileId(profileId);
  if (kind !== 'topSites' && kind !== 'extensions' && kind !== 'all') {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'kind 须为 topSites、extensions 或 all');
  }
  const current = readImportedData(pid, homeOverride);
  const next = {
    topSites: kind === 'topSites' || kind === 'all' ? [] : current.topSites,
    extensions: kind === 'extensions' || kind === 'all' ? [] : current.extensions,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteJsonFile(importedDataPath(pid, homeOverride), next);
  const cleared = kind === 'all' ? ['topSites', 'extensions'] : [kind];
  return { ok: true, cleared };
}

export async function applyImport({
  sourceId,
  profileId = 'default',
  items,
  restartIfRunning = false,
  isProfileRunning = () => false,
  closeProfile = async () => {},
  relaunchProfile = async () => {},
  homeOverride = null,
} = {}) {
  const pid = assertProfileId(profileId);
  const source = resolveImportSource(sourceId, { homeOverride });
  if (!source) {
    throw new ManagedBrowserError(400, 'MB_INVALID_SOURCE_ID', '无效的本机浏览器资料源标识');
  }
  if (!isPlainObject(items)) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'items 必须为对象');
  }
  const wantBookmarks = items.bookmarks === true;
  const wantPrefs = items.preferences === true;
  const wantTopSites = items.topSites === true;
  const wantExtensions = items.extensions === true;
  if (!wantBookmarks && !wantPrefs && !wantTopSites && !wantExtensions) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '至少选择一项可导入内容');
  }

  const needsBrowserStopped = wantBookmarks || wantPrefs;
  const runningBefore = Boolean(isProfileRunning(pid));
  if (needsBrowserStopped && runningBefore && restartIfRunning !== true) {
    throw new ManagedBrowserError(
      409,
      'MB_BROWSER_RUNNING',
      '专属工作浏览器运行中，导入书签或偏好设置前请先关闭浏览器或启用自动重启',
    );
  }

  // 先在内存中抽取全部所选只读白名单数据（完全不修改任何目标文件）
  const skipped = [];
  const bm = wantBookmarks ? extractBookmarksFromSource(source.profileDir) : null;
  const pr = wantPrefs ? extractPreferencesFromSource(source.profileDir) : null;
  const ts = wantTopSites ? await extractTopSitesFromSource(source.profileDir, homeOverride) : null;
  const ex = wantExtensions ? extractExtensionsFromSource(source.profileDir, source.browser) : null;
  if (bm) skipped.push(...bm.skipped);
  if (pr) skipped.push(...pr.skipped);
  if (ts) skipped.push(...ts.skipped);
  if (ex) skipped.push(...ex.skipped);

  let stoppedForImport = false;
  if (needsBrowserStopped && runningBefore && restartIfRunning === true) {
    await closeProfile(pid);
    stoppedForImport = true;
  }

  const targetProfileRoot = managedProfileDir(pid, homeOverride);
  const targetDefaultDir = path.join(targetProfileRoot, 'Default');
  const bmTarget = path.join(targetDefaultDir, 'Bookmarks');
  const bmBak = path.join(targetDefaultDir, 'Bookmarks.cgui.bak');
  const prefTarget = path.join(targetDefaultDir, 'Preferences');
  const prefBak = path.join(targetDefaultDir, 'Preferences.cgui.bak');

  let hadBmBefore = false;
  let hadPrefBefore = false;
  let createdBm = false;
  let createdPref = false;

  try {
    ensurePrivateDir(targetProfileRoot);
    if (needsBrowserStopped) ensurePrivateDir(targetDefaultDir);

    // 写入 Bookmarks（目标已存在时增量归入独立文件夹，不覆盖已有书签；目标读写/备份前强拒软链）
    if (wantBookmarks && bm && bm.nodes.length > 0) {
      assertPathNotSymlink(bmTarget);
      assertPathNotSymlink(bmBak);
      let targetDoc = null;
      if (fs.existsSync(bmTarget)) {
        hadBmBefore = true;
        const bmRes = readRegularFileNoFollow(bmTarget, MAX_BOOKMARKS_BYTES);
        if (!bmRes.ok) {
          throw new Error(`目标书签文件不可安全读取: ${bmRes.reason}`);
        }
        fs.writeFileSync(bmBak, bmRes.text, { mode: 0o600 });
        try {
          const parsed = parseSafeJson(bmRes.text);
          if (parsed?.roots?.bookmark_bar && Array.isArray(parsed.roots.bookmark_bar.children)) {
            targetDoc = parsed;
          }
        } catch {
          targetDoc = null;
        }
      }
      if (!targetDoc) {
        const nowStr = String((Date.now() + 11644473600000) * 1000);
        targetDoc = {
          checksum: '',
          version: 1,
          roots: {
            bookmark_bar: { date_added: nowStr, date_modified: nowStr, guid: crypto.randomUUID(), id: '1', name: 'Bookmarks Bar', type: 'folder', children: [] },
            other: { date_added: nowStr, date_modified: nowStr, guid: crypto.randomUUID(), id: '2', name: 'Other Bookmarks', type: 'folder', children: [] },
            synced: { date_added: nowStr, date_modified: nowStr, guid: crypto.randomUUID(), id: '3', name: 'Mobile Bookmarks', type: 'folder', children: [] },
          },
        };
      }
      const idState = { next: findMaxBookmarkId(targetDoc.roots.bookmark_bar, 10) };
      idState.next = findMaxBookmarkId(targetDoc.roots.other, idState.next);
      idState.next = findMaxBookmarkId(targetDoc.roots.synced, idState.next);

      const newChildren = assignBookmarkIds(bm.nodes, idState);
      if (hadBmBefore && targetDoc.roots.bookmark_bar.children.length > 0) {
        idState.next += 1;
        const folderLabel = `从 ${source.displayName || source.browserName} 导入`;
        const nowStr = String((Date.now() + 11644473600000) * 1000);
        targetDoc.roots.bookmark_bar.children.push({
          date_added: nowStr,
          date_modified: nowStr,
          guid: crypto.randomUUID(),
          id: String(idState.next),
          name: folderLabel,
          type: 'folder',
          children: newChildren,
        });
      } else {
        targetDoc.roots.bookmark_bar.children.push(...newChildren);
      }
      await atomicWriteJsonFile(bmTarget, targetDoc);
      if (!hadBmBefore) createdBm = true;
    }

    // 写入 Preferences（仅 7 叶键增量合并；目标损坏时备份为 Preferences.corrupt.<ts>.bak 并重建）
    if (wantPrefs && pr && pr.entries.length > 0) {
      assertPathNotSymlink(prefTarget);
      assertPathNotSymlink(prefBak);
      let targetPrefs = Object.create(null);
      if (fs.existsSync(prefTarget)) {
        hadPrefBefore = true;
        const prefRes = readRegularFileNoFollow(prefTarget, MAX_PREFS_BYTES);
        if (!prefRes.ok) {
          throw new Error(`目标偏好文件不可安全读取: ${prefRes.reason}`);
        }
        fs.writeFileSync(prefBak, prefRes.text, { mode: 0o600 });
        try {
          const parsed = parseSafeJson(prefRes.text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            targetPrefs = parsed;
          } else {
            throw new Error('not object');
          }
        } catch {
          const corruptBak = path.join(targetDefaultDir, `Preferences.corrupt.${Date.now()}.bak`);
          try {
            assertPathNotSymlink(corruptBak);
            fs.writeFileSync(corruptBak, prefRes.text, { mode: 0o600 });
          } catch { /* ignore */ }
          targetPrefs = Object.create(null);
        }
      }
      for (const entry of pr.entries) {
        setNestedValue(targetPrefs, entry.path, entry.value);
      }
      await atomicWriteJsonFile(prefTarget, targetPrefs);
      if (!hadPrefBefore) createdPref = true;
    }

    // 写入已导入 topSites / extensions 元数据（运行中也允许直接落盘）
    if (wantTopSites || wantExtensions) {
      const existing = readImportedData(pid, homeOverride);
      const nextImported = {
        topSites: wantTopSites ? (ts?.sites || []) : existing.topSites,
        extensions: wantExtensions ? (ex?.extensions || []) : existing.extensions,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJsonFile(importedDataPath(pid, homeOverride), nextImported);
    }

    // 全部落盘成功后清理临时备份文件
    try { if (fs.existsSync(bmBak)) fs.unlinkSync(bmBak); } catch { /* ignore */ }
    try { if (fs.existsSync(prefBak)) fs.unlinkSync(prefBak); } catch { /* ignore */ }
  } catch (err) {
    let rolledBack = true;
    try {
      if (hadBmBefore && fs.existsSync(bmBak)) {
        await renameWithWinRetryAsync(bmBak, bmTarget);
      } else if (createdBm && fs.existsSync(bmTarget)) {
        fs.unlinkSync(bmTarget);
      }
      if (hadPrefBefore && fs.existsSync(prefBak)) {
        await renameWithWinRetryAsync(prefBak, prefTarget);
      } else if (createdPref && fs.existsSync(prefTarget)) {
        fs.unlinkSync(prefTarget);
      }
    } catch {
      rolledBack = false;
    }
    let restarted = false;
    if (stoppedForImport) {
      try {
        await relaunchProfile(pid);
        restarted = true;
      } catch {
        restarted = false;
      }
    }
    throw new ManagedBrowserError(
      500,
      'MB_IMPORT_WRITE_FAILED',
      `导入写盘失败：${err?.message || '未知错误'}`,
      { rolledBack, restarted },
    );
  }

  let restarted = false;
  if (stoppedForImport) {
    await relaunchProfile(pid);
    restarted = true;
  }

  return {
    ok: true,
    profileId: pid,
    imported: {
      bookmarksCount: wantBookmarks ? (bm?.count || 0) : 0,
      preferencesKeys: wantPrefs ? (pr?.keys || []) : [],
      topSitesCount: wantTopSites ? (ts?.sites?.length || 0) : 0,
      extensionsCount: wantExtensions ? (ex?.extensions?.length || 0) : 0,
    },
    skipped,
    restarted,
  };
}

/** 启动巡检清扫超过 5 分钟的 .tmp-import 孤儿目录。 */
export async function sweepImportTempOnBoot(homeOverride = null) {
  const tmpBase = path.join(managedProfilesRoot(homeOverride), '.tmp-import');
  if (!fs.existsSync(tmpBase)) return;
  const cutoff = Date.now() - 5 * 60_000;
  let ents;
  try {
    ents = fs.readdirSync(tmpBase, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of ents) {
    const full = path.join(tmpBase, ent.name);
    try {
      const st = fs.lstatSync(full);
      if (st.mtimeMs < cutoff) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
  }
}
