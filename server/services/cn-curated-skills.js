// r332: 国内精选中文技能中心服务（离线内置原创技能读取、LF 归一化 sha256 验签直装、
// 专用公网 HTTPS 镜像索引校验器、防重定向/防覆盖拉取与断网静默回退）。
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetch as undiciFetch } from 'undici';
import { isBlockedIp, isIpv4In198_18 } from '../utils/plugin-git-url.js';
import { readCapped } from '../utils/read-capped.js';
import { computeSkillDirDigest } from '../utils/skill-security-scanner.js';
import { isValidSkillId } from '../utils/skill-zip.js';
import {
  SkillServiceError,
  createSkillPinnedDispatcher,
  findActiveSkillConflict,
  getArchiveDir,
  getSkillsDir,
  installDirectoryAtomically,
  invalidateSkillDigestCache,
  mergeSkillAuditsUnlocked,
  mergeSkillSourcesUnlocked,
  parseSkillFrontmatter,
  readSkillMdNoFollow,
  withSkillsWriteLock,
} from './skill-staging.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CN_CURATED_ASSETS_DIR = path.join(__dirname, '..', 'assets', 'cn-curated-skills');

const VALID_CATEGORIES = new Set(['office', 'writing', 'data', 'dev']);
const MIRROR_REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;
const MIRROR_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;

function isSafeRepoSlug(repo) {
  if (typeof repo !== 'string') return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('..') || !MIRROR_REPO_SEG_RE.test(seg)) {
      return false;
    }
  }
  return true;
}

function isSafeBranchName(branch) {
  if (typeof branch !== 'string' || !MIRROR_BRANCH_RE.test(branch)) return false;
  if (branch.startsWith('/') || branch.endsWith('/') || branch.includes('//') || branch.includes('..')) {
    return false;
  }
  const segs = branch.split('/');
  return segs.every((s) => s && s !== '.' && s !== '..');
}
const MAX_MIRROR_ITEMS = 200;
const MAX_MIRROR_BYTES = 2 * 1024 * 1024;
const MIRROR_TIMEOUT_MS = 5000;
const ASCII_FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CTRL_OR_NON_ASCII_RE = /[^\x20-\x7e]/;

let _bundledCatalogCache = null;

export function normalizeLfSha256(text) {
  const norm = String(text ?? '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

export function loadBundledCatalog() {
  if (_bundledCatalogCache) return _bundledCatalogCache;
  const raw = fs.readFileSync(path.join(CN_CURATED_ASSETS_DIR, 'catalog.json'), 'utf8');
  const parsed = JSON.parse(raw);
  _bundledCatalogCache = parsed;
  return parsed;
}

export async function readAndVerifyBundledSkillMd(entry, { assetsDir = CN_CURATED_ASSETS_DIR } = {}) {
  const mdPath = path.join(assetsDir, entry.id, 'SKILL.md');
  let raw;
  try {
    raw = await fsp.readFile(mdPath, 'utf8');
  } catch {
    throw new SkillServiceError('SKILL_INTEGRITY_FAILED', 500, '内置精选技能文件缺失或不可读');
  }
  const actual = normalizeLfSha256(raw);
  if (actual !== entry.sha256) {
    throw new SkillServiceError('SKILL_INTEGRITY_FAILED', 500, '内置精选技能完整性校验失败');
  }
  return raw.replace(/\r\n/g, '\n');
}

// ── 专用公网 HTTPS 镜像 URL 校验器（不混用 normalizePluginGitUrl） ────────────────
export async function validateCuratedMirrorUrl(rawUrl, { lookup = dns.lookup, timeoutMs = 4000 } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'empty' };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 512 || CTRL_OR_NON_ASCII_RE.test(trimmed)) {
    return { ok: false, reason: 'invalid_chars' };
  }
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'https_only' };
  if (u.username || u.password) return { ok: false, reason: 'credentials_forbidden' };
  if (u.port && u.port !== '443') return { ok: false, reason: 'blocked_port' };
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host
    || host === 'localhost'
    || host === 'metadata'
    || host === 'metadata.goog'
    || host === 'instance-data'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.lan')
    || host.endsWith('.home.arpa')
  ) {
    return { ok: false, reason: 'blocked_host' };
  }
  if (net.isIP(host) !== 0) {
    if (isBlockedIp(host, { allowClashFakeIp: false })) {
      return { ok: false, reason: 'blocked_ip' };
    }
    return {
      ok: true,
      url: u.href,
      host,
      resolvedRecords: [{ address: host, family: net.isIP(host) === 6 ? 6 : 4 }],
    };
  }
  if (!ASCII_FQDN_RE.test(host)) return { ok: false, reason: 'invalid_host' };

  let records;
  let timer = null;
  try {
    const req = Promise.resolve().then(() => lookup(host, { all: true, verbatim: true }));
    req.catch(() => {});
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('dns timeout')), timeoutMs);
      timer.unref?.();
    });
    records = await Promise.race([req, timeout]);
  } catch {
    return { ok: false, reason: 'dns_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, reason: 'dns_empty' };
  }
  const addrs = records.map((r) => (typeof r === 'string' ? r : r?.address));
  if (addrs.some((a) => typeof a !== 'string' || !a)) return { ok: false, reason: 'dns_invalid' };
  const allPublic = addrs.every((a) => !isBlockedIp(a, { allowClashFakeIp: false }));
  const allFakeIp = addrs.every((a) => isIpv4In198_18(a));
  if (!allPublic && !allFakeIp) {
    return { ok: false, reason: 'blocked_ip' };
  }
  return {
    ok: true,
    url: u.href,
    host,
    resolvedRecords: addrs.map((address) => ({ address, family: net.isIP(address) === 6 ? 6 : 4 })),
  };
}

function sanitizeMirrorText(v, maxLen) {
  if (typeof v !== 'string') return null;
  const clean = v.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!clean || clean.length > maxLen) return null;
  return clean;
}

export function validateMirrorItems(rawItems, bundledLowerIds) {
  if (!Array.isArray(rawItems)) return [];
  const seen = new Set(bundledLowerIds);
  const out = [];
  for (const item of rawItems) {
    if (out.length >= MAX_MIRROR_ITEMS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!isValidSkillId(id)) continue;
    const lower = id.toLowerCase();
    // 禁止覆盖内置精选同名（含大小写碰撞）与批内小写重复
    if (seen.has(lower)) continue;

    const title = sanitizeMirrorText(item.title, 80);
    const summary = sanitizeMirrorText(item.summary, 240);
    const description = sanitizeMirrorText(item.description, 2000);
    const category = typeof item.category === 'string' ? item.category.trim() : '';
    if (!title || !summary || !description || !VALID_CATEGORIES.has(category)) continue;

    if (!Array.isArray(item.tags) || item.tags.length === 0 || item.tags.length > 8) continue;
    const tags = [];
    let tagsOk = true;
    for (const t of item.tags) {
      const ct = sanitizeMirrorText(t, 24);
      if (!ct) { tagsOk = false; break; }
      tags.push(ct);
    }
    if (!tagsOk) continue;

    const src = item.installSource;
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    if (src.type !== 'repo') continue;
    if (src.host !== 'gitee' && src.host !== 'github') continue;
    if (typeof src.repo !== 'string' || !isSafeRepoSlug(src.repo.trim())) continue;
    if (src.branch !== undefined && src.branch !== null && src.branch !== '') {
      if (typeof src.branch !== 'string' || !isSafeBranchName(src.branch.trim())) continue;
    }
    if (typeof src.skillId !== 'string' || !isValidSkillId(src.skillId.trim())) continue;

    const version = sanitizeMirrorText(item.version || '1.0.0', 32) || '1.0.0';
    const author = sanitizeMirrorText(item.author || '社区贡献', 64) || '社区贡献';
    const license = sanitizeMirrorText(item.license || 'MIT', 32) || 'MIT';

    seen.add(lower);
    out.push({
      id,
      name: id,
      title,
      category,
      tags,
      summary,
      description,
      version,
      author,
      license,
      bundled: false,
      auditStatus: 'requires_scan',
      installSource: {
        type: 'repo',
        host: src.host,
        repo: src.repo.trim(),
        ...(src.branch ? { branch: src.branch.trim() } : {}),
        skillId: src.skillId.trim(),
      },
    });
  }
  return out;
}

export async function fetchMirrorCuratedItems(mirrorUrl, bundledLowerIds, {
  lookup = dns.lookup,
  fetchImpl = null,
} = {}) {
  const checked = await validateCuratedMirrorUrl(mirrorUrl, { lookup });
  if (!checked.ok) return { ok: false, items: [] };

  let dispatcher = null;
  let res;
  try {
    if (typeof fetchImpl === 'function') {
      res = await fetchImpl(checked.url, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      });
    } else {
      dispatcher = createSkillPinnedDispatcher(checked.host, {
        pinnedRecords: checked.resolvedRecords,
        lookup,
      });
      res = await undiciFetch(checked.url, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
        dispatcher,
      });
    }
    // 禁止 3xx 重定向跟随
    if (res.status >= 300 && res.status < 400) {
      try { await res.body?.cancel?.(); } catch {}
      return { ok: false, items: [] };
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return { ok: false, items: [] };
    }
    const text = await readCapped(res, MAX_MIRROR_BYTES);
    if (text === null) return { ok: false, items: [] };
    const data = JSON.parse(text);
    const items = validateMirrorItems(data?.skills, bundledLowerIds);
    return { ok: true, items };
  } catch {
    return { ok: false, items: [] };
  } finally {
    if (dispatcher) {
      await dispatcher.close().catch(() => {});
    }
  }
}

async function readLocalInstalledVersions() {
  const skillsDir = getSkillsDir();
  const archiveDir = getArchiveDir();
  const installedMap = new Map(); // lowerId -> version | null
  const archivedSet = new Set(); // lowerId

  try {
    const entries = await fsp.readdir(skillsDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const md = await readSkillMdNoFollow(path.join(skillsDir, e.name));
      if (md !== null) {
        installedMap.set(e.name.toLowerCase(), parseSkillFrontmatter(md).version || null);
      }
    }
  } catch { /* ignore */ }

  try {
    const entries = await fsp.readdir(archiveDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      archivedSet.add(e.name.toLowerCase());
    }
  } catch { /* ignore */ }

  return { installedMap, archivedSet };
}

export async function getCnCuratedCatalog({
  refresh = false,
  mirrorUrl = process.env.CGUI_CN_CURATED_MIRROR_URL || '',
  lookup = dns.lookup,
  fetchImpl = null,
} = {}) {
  const base = loadBundledCatalog();
  const bundledLowerIds = new Set(base.skills.map((s) => s.id.toLowerCase()));
  let mirrorFallback = false;
  let mirrorItems = [];

  if (refresh && mirrorUrl && mirrorUrl.trim()) {
    const fetched = await fetchMirrorCuratedItems(mirrorUrl.trim(), bundledLowerIds, { lookup, fetchImpl });
    if (fetched.ok) {
      mirrorItems = fetched.items;
    } else {
      mirrorFallback = true;
    }
  }

  const { installedMap, archivedSet } = await readLocalInstalledVersions();

  const bundledSkills = base.skills.map((s) => {
    const key = s.id.toLowerCase();
    const installed = installedMap.has(key);
    const installedVersion = installed ? installedMap.get(key) : null;
    const updateAvailable = Boolean(installed && installedVersion && s.version && installedVersion !== s.version);
    return {
      id: s.id,
      name: s.name || s.id,
      title: s.title,
      category: s.category,
      tags: s.tags,
      summary: s.summary,
      description: s.description,
      version: s.version,
      author: s.author,
      license: s.license,
      bundled: true,
      auditStatus: 'verified_builtin',
      installSource: null,
      installed,
      archived: archivedSet.has(key),
      installedVersion,
      updateAvailable,
    };
  });

  const extraSkills = mirrorItems.map((s) => {
    const key = s.id.toLowerCase();
    const installed = installedMap.has(key);
    const installedVersion = installed ? installedMap.get(key) : null;
    return {
      ...s,
      installed,
      archived: archivedSet.has(key),
      installedVersion,
      updateAvailable: Boolean(installed && installedVersion && s.version && installedVersion !== s.version),
    };
  });

  return {
    ok: true,
    schemaVersion: base.schemaVersion || 1,
    offlineReady: true,
    mirrorFallback,
    categories: base.categories,
    skills: [...bundledSkills, ...extraSkills],
  };
}

export async function previewBundledCuratedSkill(id) {
  if (!isValidSkillId(id)) {
    throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
  }
  const base = loadBundledCatalog();
  const entry = base.skills.find((s) => s.id === id);
  if (!entry) {
    throw new SkillServiceError('SKILL_NOT_FOUND', 404, '未找到指定的内置精选技能');
  }
  const content = await readAndVerifyBundledSkillMd(entry);
  return {
    ok: true,
    id: entry.id,
    title: entry.title,
    version: entry.version,
    content,
  };
}

export async function installBundledCuratedSkill(id, { overwrite = false } = {}) {
  if (!isValidSkillId(id)) {
    throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
  }
  const base = loadBundledCatalog();
  const entry = base.skills.find((s) => s.id === id);
  if (!entry) {
    throw new SkillServiceError('SKILL_NOT_FOUND', 404, '未找到指定的内置精选技能');
  }
  // 1. LF 归一化 sha256 验签
  const content = await readAndVerifyBundledSkillMd(entry);

  // 2. 持进程级共享写锁：仅校验活跃目录冲突（归档区存在不阻断），同卷原子迁入
  return await withSkillsWriteLock(async () => {
    const skillsDir = getSkillsDir();
    await fsp.mkdir(skillsDir, { recursive: true });
    const conflict = await findActiveSkillConflict(skillsDir, entry.id);
    if (conflict && !overwrite) {
      throw new SkillServiceError('SKILL_NAME_CONFLICT', 409, '本机已存在同名技能，请确认是否覆盖', {
        conflicts: [{
          id: entry.id,
          targetId: entry.id,
          existingId: conflict.existingId,
          reason: conflict.reason,
        }],
      });
    }

    const tmpDir = path.join(skillsDir, `.cgui-installing-${crypto.randomBytes(6).toString('hex')}`);
    let moveRes;
    try {
      await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
      await fsp.writeFile(path.join(tmpDir, 'SKILL.md'), content, 'utf8');
      moveRes = await installDirectoryAtomically(tmpDir, skillsDir, entry.id, { overwrite: true });
    } catch (err) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    const installedDir = path.join(skillsDir, entry.id);
    const digestRes = await computeSkillDirDigest(installedDir);
    const scannedAt = Date.now();
    const deleteKeys = moveRes.replacedId ? [moveRes.replacedId] : [];

    await mergeSkillSourcesUnlocked(
      { [entry.id]: { curated: true, version: entry.version } },
      deleteKeys,
    ).catch(() => {});

    await mergeSkillAuditsUnlocked(
      {
        [entry.id]: {
          overallRisk: 'safe',
          riskScore: 0,
          findingsCount: 0,
          scannedAt,
          contentDigest: digestRes.ok ? digestRes.digest : null,
        },
      },
      deleteKeys,
    ).catch(() => {});

    invalidateSkillDigestCache();

    return {
      ok: true,
      id: entry.id,
      version: entry.version,
      overwritten: Boolean(conflict),
      audit: {
        overallRisk: 'safe',
        riskScore: 0,
        findingsCount: 0,
        scannedAt,
      },
    };
  });
}
