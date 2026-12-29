// CK-4 & r332: Skill 市场（国内精选 + 6 大海外源 + 自定义仓库 + 开放生态 ~/.agents/skills/ + 强制安装前安全体检）。
// 关键约束：
// - 所有 ~/.claude/、~/.agents/、~/.claude-gui/ 路径一律按调用动态求值 homedir()；
// - 全部落盘写操作共用 withSkillsWriteLock 与 atomicWriteJson，操作完成后主动失效指纹缓存；
// - 所有第三方安装与更新均须经过隔离暂存 5 维静态安全体检闭环。
import crypto from 'node:crypto';
import { Router } from 'express';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAuthorized, isLocalReq } from '../services/auth.js';
import { isTunnelRestrictedRead } from '../services/local-only-gate.js';
import { createMemorySwr } from '../utils/memory-swr.js';
import { readPublicDiskCache, writePublicDiskCache } from '../utils/public-disk-cache.js';
import {
  getCnCuratedCatalog,
  installBundledCuratedSkill,
  previewBundledCuratedSkill,
} from '../services/cn-curated-skills.js';
import {
  SkillServiceError,
  auditInstalledSkills,
  commitStageSession,
  deleteAgentsSkill,
  deleteStageSession,
  ensureStageQuota,
  finalizeStagedSession,
  findActiveSkillConflict,
  getAgentsSkillsDir,
  getArchiveDir,
  getCachedSkillDirDigest,
  getSkillsDir,
  getStageRootDir,
  invalidateSkillDigestCache,
  mergeSkillAuditsUnlocked,
  mergeSkillSourcesUnlocked,
  parseSkillFrontmatter,
  readSkillAudits,
  readSkillMdNoFollow,
  readSkillRepos,
  readSkillSources,
  readSkillSourcesSafe,
  sanitizePublicErrorMessage,
  stageArchiveBuffer,
  stageFromAgentsDir,
  stageFromGitUrl,
  stageInlineMd,
  withSkillsWriteLock,
  writeSkillReposUnlocked,
} from '../services/skill-staging.js';
import { gfetch } from '../utils/github-fetch.js';
import { clearGithubToken, resolveGithubToken, saveGithubToken, TOKEN_RE } from '../utils/github-token.js';
import { checkWorkspacePath } from '../utils/safe-path.js';
import {
  MAX_SINGLE_FILE_BYTES,
  MAX_SKILL_FILES,
  MAX_TOTAL_UNPACKED_BYTES,
  MAX_ZIP_BYTES,
  SkillArchiveError,
  assertNoCaseCollisions,
  decodeUploadName,
  isValidSkillId,
  validateEntryPath,
} from '../utils/skill-zip.js';

const router = Router();

// 所有 /api/skills* 响应统一禁用缓存（契约 §1）
router.use('/skills', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const BUILTIN_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'builtin-skills');
const GH_HEADERS = { 'User-Agent': 'claude-gui-skills', 'Accept': 'application/vnd.github+json' };
const ghApiBase = () => (process.env.CGUI_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const ghRawBase = () => (process.env.CGUI_GITHUB_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
const DESC_CAP = 30;
const REPO_SEG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HOST_RE = /^(github|gitee)$/;
const BRANCH_CHAR_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const REMOTE_FILE_TIMEOUT_MS = 15_000;
const MAX_API_JSON_BYTES = 10 * 1024 * 1024;

function isSafeRepoSlug(repo) {
  if (typeof repo !== 'string') return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('..') || !REPO_SEG_RE.test(seg)) {
      return false;
    }
  }
  return true;
}

function isSafeBranchName(branch) {
  if (typeof branch !== 'string' || !BRANCH_CHAR_RE.test(branch)) return false;
  if (branch.startsWith('/') || branch.endsWith('/') || branch.includes('//') || branch.includes('..')) {
    return false;
  }
  return branch.split('/').every((s) => s && s !== '.' && s !== '..');
}

function isSafeSkillRoot(root) {
  if (root === '') return true;
  if (typeof root !== 'string' || root.length > 256) return false;
  if (/[\x00-\x1f\x7f\\]/.test(root)) return false;
  if (root.startsWith('/') || root.endsWith('/') || root.includes('//')) return false;
  return root.split('/').every((seg) => seg && seg !== '.' && seg !== '..' && REPO_SEG_RE.test(seg));
}

function encodePathSegments(p) {
  return String(p || '').split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function parseStrictIds(rawIds, { required = true } = {}) {
  if (rawIds === undefined || rawIds === null) {
    if (required) {
      throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 不能为空');
    }
    return null;
  }
  if (!Array.isArray(rawIds)) {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 必须是字符串数组');
  }
  if (rawIds.length === 0) {
    if (required) {
      throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 不能为空');
    }
    return null;
  }
  const seenExact = new Set();
  const seenLower = new Map(); // lower -> first exact id
  const out = [];
  for (const item of rawIds) {
    if (!isValidSkillId(item)) {
      throw new SkillServiceError('SKILL_INVALID_ID', 400, 'ids 包含非法技能 ID');
    }
    if (seenExact.has(item)) continue;
    const lower = item.toLowerCase();
    if (seenLower.has(lower)) {
      throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 包含跨平台大小写冲突的技能名称');
    }
    seenExact.add(item);
    seenLower.set(lower, item);
    out.push(item);
  }
  return out;
}

async function readResponseBufferCapped(res, maxSingleBytes, budgetState) {
  const clHeader = res.headers?.get?.('content-length');
  if (clHeader !== null && clHeader !== undefined && clHeader !== '') {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxSingleBytes) {
      try { await res.body?.cancel?.(); } catch {}
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '单文件体积超过 5 MiB 上限', { reason: 'unpacked_too_large' });
    }
    if (budgetState && Number.isFinite(declared) && budgetState.totalBytes + declared > budgetState.maxTotalBytes) {
      try { await res.body?.cancel?.(); } catch {}
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '技能包总体积超过 20 MiB 上限', { reason: 'unpacked_too_large' });
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let fileBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const len = value.byteLength;
        fileBytes += len;
        if (fileBytes > maxSingleBytes) {
          await reader.cancel().catch(() => {});
          throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '单文件体积超过 5 MiB 上限', { reason: 'unpacked_too_large' });
        }
        if (budgetState) {
          budgetState.totalBytes += len;
          if (budgetState.totalBytes > budgetState.maxTotalBytes) {
            await reader.cancel().catch(() => {});
            throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '技能包总体积超过 20 MiB 上限', { reason: 'unpacked_too_large' });
          }
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, fileBytes);
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxSingleBytes) {
    throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '单文件体积超过 5 MiB 上限', { reason: 'unpacked_too_large' });
  }
  if (budgetState) {
    budgetState.totalBytes += buf.length;
    if (budgetState.totalBytes > budgetState.maxTotalBytes) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '技能包总体积超过 20 MiB 上限', { reason: 'unpacked_too_large' });
    }
  }
  return buf;
}

const ALLOWED_ARCHIVE_MIMES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/octet-stream',
]);

// 既有 6 个海外源：严格保持顺序与名称零回归（契约 §2.5）
const SOURCES = [
  { id: 'anthropic', name: 'Anthropic 官方', repo: 'anthropics/skills', url: 'https://github.com/anthropics/skills' },
  { id: 'superpowers', name: 'Superpowers', repo: 'obra/superpowers', url: 'https://github.com/obra/superpowers' },
  { id: 'composio', name: '开源社区 (Composio)', repo: 'ComposioHQ/awesome-claude-skills', url: 'https://github.com/ComposioHQ/awesome-claude-skills' },
  { id: 'vercel', name: 'Vercel (skills.sh)', repo: 'vercel-labs/agent-skills', url: 'https://github.com/vercel-labs/agent-skills' },
  { id: 'hermes', name: 'Hermes (Nous)', repo: 'NousResearch/hermes-agent', url: 'https://github.com/NousResearch/hermes-agent' },
  { id: 'garden', name: 'Garden Skills', repo: 'ConardLi/garden-skills', url: 'https://github.com/ConardLi/garden-skills' },
];

const HOSTS = Object.assign(Object.create(null), {
  github: {
    label: 'GitHub', domain: 'github.com',
    api: (repo) => `${ghApiBase()}/repos/${encodePathSegments(repo)}`,
    tree: (repo, branch) => `${ghApiBase()}/repos/${encodePathSegments(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    raw: (repo, branch, p) => `${ghRawBase()}/${encodePathSegments(repo)}/${encodePathSegments(branch)}/${encodePathSegments(p)}`,
    rateHint: 'GitHub API 限流(匿名 60 次/小时,按出口 IP 计):在导入页填入 GitHub 令牌可提升配额,或稍后重试',
  },
  gitee: {
    label: 'Gitee', domain: 'gitee.com',
    api: (repo) => `https://gitee.com/api/v5/repos/${encodePathSegments(repo)}`,
    tree: (repo, branch) => `https://gitee.com/api/v5/repos/${encodePathSegments(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    raw: (repo, branch, p) => `https://gitee.com/${encodePathSegments(repo)}/raw/${encodePathSegments(branch)}/${encodePathSegments(p)}`,
    rateHint: 'Gitee API 限流,请稍后重试',
  },
});
const hostOf = (h) => (typeof h === 'string' && Object.hasOwn(HOSTS, h) ? HOSTS[h] : HOSTS.github);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sendSkillError(res, err) {
  if (res.headersSent || res.writableEnded) return;
  if (err instanceof SkillServiceError) {
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: sanitizePublicErrorMessage(err.message, '操作失败', 240),
      ...(err.extra || {}),
    });
  }
  if (err instanceof SkillArchiveError) {
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      ...(err.reason ? { reason: err.reason } : {}),
      error: sanitizePublicErrorMessage(err.message, '压缩包校验失败', 240),
    });
  }
  if (err?.status === 403) {
    return res.status(429).json({ ok: false, code: 'SKILL_FETCH_FAILED', error: sanitizePublicErrorMessage(err.message, '上游接口限流', 240) });
  }
  console.error('[skills] internal error:', err?.code || err?.name || 'Error');
  return res.status(500).json({ ok: false, code: 'SKILL_INTERNAL_ERROR', error: '服务端处理失败，请稍后重试' });
}

function requireLocal(req, res) {
  if (!isLocalReq(req)) {
    res.status(403).json({ ok: false, code: 'SKILL_LOCAL_ONLY', error: '该操作仅限本机执行' });
    return false;
  }
  return true;
}

function requireJsonObject(req, res) {
  // express.json 对空 body 赋 {}；若前端传了数组或原始值，或未带合法对象，显式拒绝
  if (!isPlainObject(req.body)) {
    res.status(400).json({ ok: false, code: 'SKILL_INVALID_INPUT', error: '请求体必须是 JSON 对象' });
    return false;
  }
  return true;
}

// ── 通用 SKILL.md 定位（r124 兼容纯函数） ─────────────────────────────────────────
function locateSkills(tree, repoName = '') {
  const seen = new Set();
  const out = [];
  let rootMd = false;
  for (const t of tree) {
    if (t.type !== 'blob' || typeof t.path !== 'string') continue;
    if (t.path.startsWith('/') || t.path.split('/').some((seg) => seg === '..')) continue;
    if (/^SKILL\.md$/i.test(t.path)) { rootMd = true; continue; }
    const m = t.path.match(/^(?:(.*)\/)?([^/]+)\/SKILL\.md$/i);
    if (!m) continue;
    if (m[1] && /(^|\/)(node_modules|\.[^/]+)(\/|$)/.test(m[1])) continue;
    const id = m[2];
    if (!isValidSkillId(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, root: t.path.replace(/\/SKILL\.md$/i, '') });
  }
  if (rootMd && repoName && isValidSkillId(repoName) && !seen.has(repoName)) out.push({ id: repoName, root: '' });
  return out;
}
const mdPath = (root) => (root ? `${root}/SKILL.md` : 'SKILL.md');
const inRoot = (root, p) => (root ? p.startsWith(`${root}/`) : true);
const relTo = (root, p) => (root ? p.slice(root.length + 1) : p);
const repoNameOf = (repo) => String(repo || '').split('/').pop().replace(/\.git$/i, '');

const repoSwr = createMemorySwr({
  ttlMs: 60 * 60 * 1000,
  maxEntries: 256,
  failCooldownMs: 60_000,
});
const TTL = 60 * 60 * 1000;
const OFFICIAL_SOURCE_TIMEOUT_MS = 8000; // r353: 单源超时上限 8 秒
const SKILLS_DISK_NAMESPACE = 'skills-repos';
const SKILLS_DISK_SCHEMA_VERSION = 1;
const BUILTIN_OFFICIAL_REPOS = new Set(SOURCES.map((s) => s.repo));

function mergeAbortSignal(timeoutMs, outerSignal) {
  const t = AbortSignal.timeout(timeoutMs);
  if (!outerSignal) return t;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([t, outerSignal]);
  return t;
}

async function ghJson(url, hostLabel = 'GitHub', { timeoutMs = REMOTE_FILE_TIMEOUT_MS, signal = null } = {}) {
  let r;
  try {
    r = await gfetch(url, {
      headers: GH_HEADERS,
      signal: mergeAbortSignal(timeoutMs, signal),
      maxBytes: MAX_API_JSON_BYTES,
    });
  } catch (e) {
    const err = new Error(`无法连接 ${hostLabel}(网络受限?可尝试代理):${sanitizePublicErrorMessage(e?.message, '网络错误', 120)}`);
    err.status = 502;
    throw err;
  }
  if (!r.ok) { const e = new Error(`${hostLabel} API ${r.status}`); e.status = r.status; throw e; }
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) {
    const e = new Error(`${hostLabel} 未返回 JSON(可能被网络拦截或需代理)`); e.status = 502; throw e;
  }
  const buf = await readResponseBufferCapped(r, MAX_API_JSON_BYTES, null);
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const e = new Error(`${hostLabel} 返回了非法 JSON`);
    e.status = 502;
    throw e;
  }
}

async function ghDefaultBranch(repo, host = 'github', opts = {}) {
  const h = hostOf(host);
  return (await ghJson(h.api(repo), h.label, opts)).default_branch || 'main';
}

function isValidDiskSkillsSnap(data) {
  return Boolean(data && typeof data === 'object' && Array.isArray(data.skills) && typeof data.branch === 'string');
}

async function fetchRepoFresh(repo, branchArg, host, { timeoutMs = REMOTE_FILE_TIMEOUT_MS, persistOfficial = false, outerSignal = null } = {}) {
  const h = hostOf(host);
  const sharedSignal = mergeAbortSignal(timeoutMs, outerSignal);
  const branch = (branchArg && String(branchArg).trim()) || await ghDefaultBranch(repo, host, { timeoutMs, signal: sharedSignal });
  if (!isSafeBranchName(branch)) {
    const e = new Error('远端仓库默认分支名不合法');
    e.status = 502;
    throw e;
  }
  const treeRes = await ghJson(h.tree(repo, branch), h.label, { timeoutMs, signal: sharedSignal });
  const tree = treeRes.tree || [];
  const located = locateSkills(tree, repoNameOf(repo));
  located.sort((a, b) => a.id.localeCompare(b.id));
  let skills;
  if (located.length <= DESC_CAP) {
    skills = await Promise.all(located.map(async (s) => {
      let name = s.id, description = '', version = null;
      try {
        const raw = await gfetch(h.raw(repo, branch, mdPath(s.root)), {
          signal: sharedSignal,
          maxBytes: MAX_SINGLE_FILE_BYTES,
        });
        if (raw.ok) {
          const mdBuf = await readResponseBufferCapped(raw, MAX_SINGLE_FILE_BYTES, null);
          const fm = parseSkillFrontmatter(mdBuf.toString('utf8'));
          name = fm.name || s.id;
          description = fm.description || '';
          version = fm.version || null;
        }
      } catch { /* 留空 */ }
      return { id: s.id, name, description, version, root: s.root };
    }));
  } else {
    skills = located.map((s) => ({ id: s.id, name: s.id, description: '', version: null, root: s.root }));
  }
  const dirShas = Object.create(null);
  for (const t of tree) if (t.type === 'tree') dirShas[t.path] = t.sha;
  if (typeof treeRes.sha === 'string') dirShas[''] = treeRes.sha;
  const specialEntries = tree.filter((t) => t.mode === '120000' || t.mode === '160000' || t.type === 'commit');
  const files = tree.filter((t) => t.type === 'blob' && t.mode !== '120000' && t.mode !== '160000');
  const entry = { skills, files, specialEntries, dirShas, branch, at: Date.now(), repo, host };

  if (persistOfficial) {
    // 严格仅写公开目录元数据（绝不写 installed、私有仓库或本机路径）
    const publicPayload = {
      repo,
      host,
      branch,
      skills: skills.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        version: s.version || null,
        root: s.root,
      })),
    };
    await writePublicDiskCache(SKILLS_DISK_NAMESPACE, `${host}:${repo}`, publicPayload, {
      schemaVersion: SKILLS_DISK_SCHEMA_VERSION,
    }).catch(() => {});
  }
  return entry;
}

async function loadRepo(repo, branchArg, force = false, host = 'github', {
  timeoutMs = REMOTE_FILE_TIMEOUT_MS,
  allowDiskCache = false,
} = {}) {
  const cleanBranch = branchArg && String(branchArg).trim() ? String(branchArg).trim() : '';
  const isBuiltinOfficial = Boolean(
    allowDiskCache
    && host === 'github'
    && !cleanBranch
    && BUILTIN_OFFICIAL_REPOS.has(repo),
  );
  const cacheKey = `${host}:${repo}@${cleanBranch || '__default__'}`;
  const fetcher = ({ signal }) => fetchRepoFresh(repo, cleanBranch, host, {
    timeoutMs,
    persistOfficial: isBuiltinOfficial,
    outerSignal: signal,
  });

  if (isBuiltinOfficial && !force && !repoSwr.peek(cacheKey)) {
    const snap = await readPublicDiskCache(SKILLS_DISK_NAMESPACE, `${host}:${repo}`, {
      schemaVersion: SKILLS_DISK_SCHEMA_VERSION,
    });
    if (snap && isValidDiskSkillsSnap(snap.data)) {
      const isExpired = (Date.now() - snap.savedAt) >= TTL;
      const hydrated = {
        skills: snap.data.skills,
        files: [],
        specialEntries: [],
        dirShas: Object.create(null),
        branch: snap.data.branch,
        at: snap.savedAt,
        repo,
        host,
        diskSnapshotOnly: true,
      };
      repoSwr.seed(cacheKey, hydrated, { updatedAt: snap.savedAt, onlyIfEmpty: true });
      if (isExpired) {
        // 过期磁盘快照先返回并走 memory-swr 后台静默刷新与 60s 冷却
        await repoSwr.get(cacheKey, fetcher, { ttlMs: TTL });
      }
      return { ...hydrated, stale: isExpired };
    }
  }

  // stage/update 等需要完整 files/dirShas 的调用方（allowDiskCache=false）遇仅有磁盘快照的条目须走实时树拉取
  const existing = repoSwr.peek(cacheKey);
  const needFullTree = !allowDiskCache && existing?.value?.diskSnapshotOnly === true;
  const out = await repoSwr.get(cacheKey, fetcher, { force: force || needFullTree, ttlMs: TTL });
  return { ...out.value, stale: Boolean(out.stale) };
}

async function rememberRepo(repo, branch, host = 'github') {
  const b = branch || '';
  return withSkillsWriteLock(async () => {
    const list = await readSkillRepos();
    if (list.some((r) => r.repo === repo && (r.branch || '') === b && (r.host || 'github') === host)) return;
    list.push({ repo, branch: b, host });
    await writeSkillReposUnlocked(list);
  });
}

// ── 统一远端仓库提取至隔离暂存并 5 维体检（official / repo / update 共用） ────────
async function stageFromRemoteRepo({
  repo,
  branchArg = '',
  host = 'github',
  idEntries, // Array<{ remoteId: string, localId: string }>
  force = false,
  sourceType = 'repo',
}) {
  await ensureStageQuota(0);
  const h = hostOf(host);
  let loaded;
  try {
    loaded = await loadRepo(repo, branchArg, force, host);
  } catch (err) {
    if (err?.status === 403) {
      throw new SkillServiceError('SKILL_FETCH_FAILED', 429, h.rateHint);
    }
    throw new SkillServiceError('SKILL_FETCH_FAILED', 502, sanitizePublicErrorMessage(err?.message, '拉取远端仓库失败', 180));
  }
  const { skills, files, specialEntries = [], branch, dirShas = Object.create(null) } = loaded;
  const byId = new Map(skills.map((s) => [s.id, s]));

  const stageId = `stg_${crypto.randomBytes(16).toString('hex')}`;
  const stageRoot = getStageRootDir();
  await mkdir(stageRoot, { recursive: true, mode: 0o700 });
  const stageDir = join(stageRoot, stageId);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  const stagedSpecs = [];
  const failed = [];
  const sourcesPatch = Object.create(null);

  try {
    const budgetState = { totalBytes: 0, maxTotalBytes: MAX_TOTAL_UNPACKED_BYTES };
    for (const { remoteId, localId } of idEntries) {
      const meta = byId.get(remoteId);
      if (!meta) {
        failed.push({ id: localId, error: '源仓库无此 skill' });
        continue;
      }
      const blobs = files.filter((f) => inRoot(meta.root, f.path));
      const matchedSpecials = specialEntries.filter((sp) => inRoot(meta.root, sp.path));
      if (!blobs.length && !matchedSpecials.length) {
        failed.push({ id: localId, error: '无文件' });
        continue;
      }
      if (blobs.length > MAX_SKILL_FILES) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `单技能文件数超过 ${MAX_SKILL_FILES} 上限`, { reason: 'unpacked_too_large' });
      }
      for (const f of blobs) {
        if (typeof f.size === 'number' && f.size > MAX_SINGLE_FILE_BYTES) {
          throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '单文件体积超过 5 MiB 上限', { reason: 'unpacked_too_large' });
        }
      }
      const relPaths = blobs.map((f) => {
        const rel = relTo(meta.root, f.path);
        return validateEntryPath(rel);
      });
      assertNoCaseCollisions(relPaths);

      const skillDir = join(stageDir, localId);
      await mkdir(skillDir, { recursive: true, mode: 0o700 });

      let idx = 0;
      await Promise.all(Array.from({ length: Math.min(5, Math.max(1, blobs.length)) }, async () => {
        while (idx < blobs.length) {
          const curIdx = idx++;
          const f = blobs[curIdx];
          const rel = relPaths[curIdx];
          const target = join(skillDir, ...rel.split('/'));
          await mkdir(dirname(target), { recursive: true });
          const raw = await gfetch(h.raw(repo, branch, f.path), {
            signal: AbortSignal.timeout(REMOTE_FILE_TIMEOUT_MS),
            maxBytes: MAX_SINGLE_FILE_BYTES,
          });
          if (!raw.ok) throw new SkillServiceError('SKILL_FETCH_FAILED', 502, `下载 ${rel} 失败 (HTTP ${raw.status})`);
          const buf = await readResponseBufferCapped(raw, MAX_SINGLE_FILE_BYTES, budgetState);
          await writeFile(target, buf);
        }
      }));

      const preFindings = matchedSpecials.map((sp) => {
        const spRel = relTo(meta.root, sp.path);
        const isSubmodule = sp.mode === '160000' || sp.type === 'commit';
        return {
          ruleId: 'struct-symlink-escape',
          file: spRel,
          excerpt: isSubmodule
            ? `远端仓库技能内包含子模块引用 (160000): ${spRel}`
            : `远端仓库技能内包含符号链接 (120000): ${spRel}`,
          context: 'structure',
        };
      });

      // 兼容 r124 来源记录内容锁形态并附带 remoteSkillId
      const id = localId;
      sourcesPatch[id] = { repo, branch, root: meta.root, host, sha: dirShas[meta.root] || null };
      stagedSpecs.push({
        id: localId,
        dir: skillDir,
        preFindings,
        sourceMeta: { ...sourcesPatch[id], remoteSkillId: remoteId },
      });
    }

    if (!stagedSpecs.length) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      if (failed.length) {
        return {
          ok: true,
          stageId: null,
          confirmToken: null,
          expiresAt: Date.now(),
          sourceType,
          fakeIpDetected: false,
          policy: { criticalBlocked: false },
          overallRisk: 'safe',
          canCommit: false,
          items: [],
          failed,
        };
      }
      throw new SkillArchiveError('SKILL_EMPTY_PACKAGE', 422, '未在目标仓库中找到指定技能');
    }

    return await finalizeStagedSession({
      stageId,
      stageDir,
      sourceType,
      stagedSpecs,
      failed,
    });
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ── 2.1 国内精选中文技能中心 ──────────────────────────────────────────────────────
router.get('/skills/cn-curated', async (req, res) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await getCnCuratedCatalog({ refresh });
    res.json(data);
  } catch (err) {
    sendSkillError(res, err);
  }
});

router.get('/skills/cn-curated/:id/preview', async (req, res) => {
  try {
    const data = await previewBundledCuratedSkill(String(req.params.id || ''));
    res.json(data);
  } catch (err) {
    sendSkillError(res, err);
  }
});

router.post('/skills/cn-curated/install', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  try {
    const id = typeof req.body.id === 'string' ? req.body.id : '';
    const overwrite = req.body.overwrite === true;
    const data = await installBundledCuratedSkill(id, { overwrite });
    res.json(data);
  } catch (err) {
    sendSkillError(res, err);
  }
});

// ── 2.2 多源已安装、开放生态 ~/.agents/skills/ 与当前项目技能列表 ────────────────
async function scanClaudeSkillsWithAudit() {
  const skillsDir = getSkillsDir();
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const audits = await readSkillAudits();
  const dirs = entries.filter((e) => !e.name.startsWith('.') && !e.name.startsWith('_'));
  const list = (await Promise.all(dirs.map(async (e) => {
    const dir = join(skillsDir, e.name);
    let st;
    try { st = await lstat(dir); } catch { return null; }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const md = await readSkillMdNoFollow(dir);
    if (md === null) return null;
    const fm = parseSkillFrontmatter(md);
    const saved = Object.hasOwn(audits, e.name) ? audits[e.name] : null;
    let audit = null;
    if (saved) {
      const dig = await getCachedSkillDirDigest(dir);
      const stale = !dig.ok || !saved.contentDigest || dig.digest !== saved.contentDigest;
      audit = {
        overallRisk: saved.overallRisk || 'safe',
        riskScore: typeof saved.riskScore === 'number' ? saved.riskScore : 0,
        findingsCount: typeof saved.findingsCount === 'number' ? saved.findingsCount : 0,
        scannedAt: saved.scannedAt || null,
        stale,
      };
    }
    return {
      id: e.name,
      name: fm.name || e.name,
      description: fm.description || '',
      version: fm.version || null,
      metaMissing: !fm.name,
      sourceKind: 'claude',
      ...(audit ? { audit } : {}),
    };
  }))).filter(Boolean);
  list.sort((a, b) => a.id.localeCompare(b.id));
  return list;
}

async function scanAgentsSkills() {
  const agentsDir = getAgentsSkillsDir();
  const skillsDir = getSkillsDir();
  let entries;
  try {
    entries = await readdir(agentsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const sources = await readSkillSources();
  const list = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
    const target = join(agentsDir, e.name);
    let st;
    try { st = await lstat(target); } catch { continue; }

    // 顶层符号链接一律硬拒不跟随，明确标记逃逸告警
    if (st.isSymbolicLink()) {
      list.push({
        id: e.name,
        name: e.name,
        description: '顶层为符号链接，存在越界逃逸风险，已禁止自动扫描与导入',
        version: null,
        metaMissing: false,
        sourceKind: 'agents',
        sourceLabel: '开放生态 (~/.agents/skills)',
        readOnly: true,
        symlinkEscape: true,
        importable: false,
        syncState: 'not_imported',
        conflictWith: null,
      });
      continue;
    }

    if (!st.isDirectory()) continue;
    const md = await readSkillMdNoFollow(target);
    if (md === null) continue;
    const fm = parseSkillFrontmatter(md);

    let syncState = 'not_imported';
    let conflictWith = null;
    const activeConflict = await findActiveSkillConflict(skillsDir, e.name);
    if (activeConflict) {
      const existingId = activeConflict.existingId;
      const existingDir = join(skillsDir, existingId);
      const [agentDig, claudeDig] = await Promise.all([
        getCachedSkillDirDigest(target),
        getCachedSkillDirDigest(existingDir),
      ]);
      if (agentDig.ok && claudeDig.ok && agentDig.digest === claudeDig.digest) {
        syncState = 'synced';
        conflictWith = null;
      } else if (Object.hasOwn(sources, existingId) && sources[existingId]?.fromAgents === true && sources[existingId]?.agentsId === e.name) {
        syncState = 'outdated';
        conflictWith = null;
      } else {
        syncState = 'conflict';
        conflictWith = existingId;
      }
    }

    list.push({
      id: e.name,
      name: fm.name || e.name,
      description: fm.description || '',
      version: fm.version || null,
      metaMissing: !fm.name,
      sourceKind: 'agents',
      sourceLabel: '开放生态 (~/.agents/skills)',
      readOnly: true,
      symlinkEscape: false,
      importable: true,
      syncState,
      conflictWith,
    });
  }
  list.sort((a, b) => a.id.localeCompare(b.id));
  return list;
}

async function scanProjectSkills(cwdParam) {
  if (typeof cwdParam !== 'string' || !cwdParam.trim()) return [];
  const gate = await checkWorkspacePath(cwdParam.trim(), { label: 'cwd', mustExist: true });
  if (!gate.ok) return [];
  const projSkillsDir = join(gate.real, '.claude', 'skills');
  let entries;
  try {
    entries = await readdir(projSkillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
    const dir = join(projSkillsDir, e.name);
    let st;
    try { st = await lstat(dir); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const md = await readSkillMdNoFollow(dir);
    if (md === null) continue;
    const fm = parseSkillFrontmatter(md);
    out.push({
      id: e.name,
      name: fm.name || e.name,
      description: fm.description || '',
      version: fm.version || null,
      metaMissing: !fm.name,
      sourceKind: 'project',
      sourceLabel: '当前项目 (.claude/skills)',
      readOnly: true,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

router.get('/skills', async (req, res) => {
  try {
    const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
    const [skills, agentsSkills, projectSkills] = await Promise.all([
      scanClaudeSkillsWithAudit(),
      scanAgentsSkills(),
      scanProjectSkills(cwd),
    ]);
    res.json({ skills, agentsSkills, projectSkills });
  } catch (e) {
    res.json({ skills: [], agentsSkills: [], projectSkills: [], error: sanitizePublicErrorMessage(e?.message, '读取失败', 160) });
  }
});

router.post('/skills/agents/delete', async (req, res) => {
  if (!requireLocal(req, res)) return;
  if (!requireJsonObject(req, res)) return;
  try {
    const id = typeof req.body.id === 'string' ? req.body.id : '';
    const result = await deleteAgentsSkill(id);
    res.json(result);
  } catch (err) {
    sendSkillError(res, err);
  }
});

// ── 2.3 两阶段隔离暂存、二进制压缩包上传、确认提交与取消清理 ──────────────────────
router.post('/skills/stage', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  try {
    const sourceType = typeof req.body.sourceType === 'string' ? req.body.sourceType.trim() : '';
    if (sourceType === 'agents') {
      if (!requireLocal(req, res)) return;
      const id = typeof req.body.id === 'string' ? req.body.id : '';
      return res.json(await stageFromAgentsDir(id));
    }
    if (sourceType === 'inline_md') {
      if (!requireLocal(req, res)) return;
      const id = typeof req.body.id === 'string' ? req.body.id : '';
      return res.json(await stageInlineMd(id, req.body.content));
    }
    if (sourceType === 'git') {
      const url = typeof req.body.url === 'string' ? req.body.url : '';
      const ids = parseStrictIds(req.body.ids, { required: false });
      return res.json(await stageFromGitUrl(url, ids));
    }
    if (sourceType === 'official') {
      const src = SOURCES.find((s) => s.id === req.body.source) || SOURCES[0];
      const ids = parseStrictIds(req.body.ids, { required: true });
      return res.json(await stageFromRemoteRepo({
        repo: src.repo,
        branchArg: '',
        host: 'github',
        idEntries: ids.map((id) => ({ remoteId: id, localId: id })),
        force: false,
        sourceType: 'official',
      }));
    }
    if (sourceType === 'repo') {
      const repoParam = typeof req.body.repo === 'string' ? req.body.repo.trim() : '';
      if (!isSafeRepoSlug(repoParam)) throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'repo 格式应为合法的 owner/repo');
      const host = HOST_RE.test(String(req.body.host || '')) ? req.body.host : 'github';
      const rawBranch = typeof req.body.branch === 'string' ? req.body.branch.trim() : '';
      if (rawBranch && !isSafeBranchName(rawBranch)) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'branch 分支名称格式不合法');
      }
      const ids = parseStrictIds(req.body.ids, { required: true });
      return res.json(await stageFromRemoteRepo({
        repo: repoParam,
        branchArg: rawBranch,
        host,
        idEntries: ids.map((id) => ({ remoteId: id, localId: id })),
        force: false,
        sourceType: 'repo',
      }));
    }
    if (sourceType === 'update') {
      const id = typeof req.body.id === 'string' ? req.body.id : '';
      if (!isValidSkillId(id)) throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
      const sources = await readSkillSources();
      const src = Object.hasOwn(sources, id) ? sources[id] : null;
      if (!src?.repo || !isSafeRepoSlug(src.repo)) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '该技能无合法远程来源记录，无法从上游更新');
      }
      if (src.branch && !isSafeBranchName(src.branch)) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '该技能来源分支名不合法，无法自动更新');
      }
      const srcHost = src.host || 'github';
      if (typeof srcHost !== 'string' || !Object.hasOwn(HOSTS, srcHost)) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '该技能来源托管平台不合法，无法自动更新');
      }
      const remoteId = typeof src.remoteSkillId === 'string' && isValidSkillId(src.remoteSkillId)
        ? src.remoteSkillId
        : id;
      return res.json(await stageFromRemoteRepo({
        repo: src.repo,
        branchArg: src.branch || '',
        host: srcHost,
        idEntries: [{ remoteId, localId: id }],
        force: true,
        sourceType: 'update',
      }));
    }
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '不支持的 sourceType 参数');
  } catch (err) {
    sendSkillError(res, err);
  }
});

router.post('/skills/stage/archive', (req, res) => {
  if (!requireLocal(req, res)) {
    req.resume();
    return;
  }
  const rawCt = String(req.headers['content-type'] || '');
  const mime = rawCt.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_ARCHIVE_MIMES.has(mime)) {
    req.resume();
    return res.status(400).json({
      ok: false,
      code: 'SKILL_INVALID_INPUT',
      error: '仅支持 application/zip、application/x-zip-compressed 或 application/octet-stream 压缩包流',
    });
  }

  const sendTooLargeAndClose = (alreadyRead = 0) => {
    if (res.headersSent) return;
    // 兜底消费 req error 事件，防止早退路径在销毁连接时冒泡未捕获异常
    req.on('error', () => {});
    res.setHeader('Connection', 'close');
    // 扣减已读字节：流中超限后额外排水上限 <= 2 MiB，总接收封顶 MAX_ZIP_BYTES + 2 MiB 且 1000ms 硬超时必毁
    let drained = 0;
    const drainCap = Math.max(0, (MAX_ZIP_BYTES + 2 * 1024 * 1024) - Math.max(0, alreadyRead));
    const killTimer = setTimeout(() => {
      if (!req.destroyed) req.destroy();
    }, 1000);
    killTimer.unref?.();
    const clearKill = () => clearTimeout(killTimer);
    req.once('end', clearKill);
    req.once('close', clearKill);
    req.on('data', (c) => {
      drained += c.length;
      if (drained > drainCap && !req.destroyed) {
        clearTimeout(killTimer);
        req.destroy();
      }
    });
    req.resume();
    res.status(413).json({
      ok: false,
      code: 'SKILL_ARCHIVE_TOO_LARGE',
      error: '上传压缩包体积超过 15 MiB 上限，已中止接收',
    });
  };

  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_ZIP_BYTES) {
    sendTooLargeAndClose(0);
    return;
  }

  const uploadName = decodeUploadName(String(req.headers['x-upload-name'] || ''));
  const chunks = [];
  let total = 0;
  let aborted = false;

  const onData = (chunk) => {
    if (aborted) return;
    total += chunk.length;
    if (total > MAX_ZIP_BYTES) {
      aborted = true;
      chunks.length = 0;
      req.off('data', onData);
      sendTooLargeAndClose(total);
      return;
    }
    chunks.push(chunk);
  };
  req.on('data', onData);

  req.on('error', () => {
    if (!aborted && !res.headersSent) {
      res.status(400).json({ ok: false, code: 'SKILL_ARCHIVE_INVALID', error: '接收压缩包数据流失败' });
    }
  });

  req.on('end', async () => {
    if (aborted || res.headersSent) return;
    try {
      const buf = Buffer.concat(chunks, total);
      const data = await stageArchiveBuffer(buf, uploadName);
      res.json(data);
    } catch (err) {
      sendSkillError(res, err);
    }
  });
});

router.post('/skills/commit', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  try {
    const result = await commitStageSession(req.body);
    res.json(result);
  } catch (err) {
    sendSkillError(res, err);
  }
});

router.delete('/skills/stage/:stageId', async (req, res) => {
  try {
    const result = await deleteStageSession(String(req.params.stageId || ''));
    res.json(result);
  } catch (err) {
    sendSkillError(res, err);
  }
});

// ── 2.4 一键复检 ─────────────────────────────────────────────────────────────────
router.post('/skills/audit', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  try {
    const scope = typeof req.body.scope === 'string' ? req.body.scope.trim() : 'claude';
    const all = req.body.all === true;
    const id = typeof req.body.id === 'string' ? req.body.id : null;
    const result = await auditInstalledSkills({ scope, id, all });
    res.json(result);
  } catch (err) {
    sendSkillError(res, err);
  }
});

// ── 已归档技能 / 删除 / 归档 / 恢复 ───────────────────────────────────────────────
router.get('/skills/archived', async (_req, res) => {
  try {
    const archiveDir = getArchiveDir();
    let entries;
    try { entries = await readdir(archiveDir, { withFileTypes: true }); } catch { return res.json({ skills: [] }); }
    const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'));
    const skills = await Promise.all(dirs.map(async (e) => {
      const fm = parseSkillFrontmatter(await readSkillMdNoFollow(join(archiveDir, e.name)) || '');
      return { id: e.name, name: fm.name || e.name, description: fm.description || '' };
    }));
    skills.sort((a, b) => a.id.localeCompare(b.id));
    res.json({ skills });
  } catch (e) { res.json({ skills: [], error: sanitizePublicErrorMessage(e?.message, '读取归档失败', 160) }); }
});

router.post('/skills/delete', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const id = String(req.body?.id || '');
  if (!isValidSkillId(id)) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_ID', error: '非法 skill id' });
  try {
    await withSkillsWriteLock(async () => {
      await rm(join(getSkillsDir(), id), { recursive: true, force: true });
      await rm(join(getArchiveDir(), id), { recursive: true, force: true });
      await mergeSkillSourcesUnlocked({}, [id]).catch(() => {});
      await mergeSkillAuditsUnlocked({}, [id]).catch(() => {});
      invalidateSkillDigestCache();
    });
    res.json({ ok: true });
  } catch (e) { sendSkillError(res, e); }
});

router.post('/skills/archive', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const id = String(req.body?.id || '');
  if (!isValidSkillId(id)) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_ID', error: '非法 skill id' });
  try {
    const result = await withSkillsWriteLock(async () => {
      const skillsDir = getSkillsDir();
      const archiveDir = getArchiveDir();
      try { await stat(join(skillsDir, id)); }
      catch { return { ok: true, alreadyGone: true }; }
      await mkdir(archiveDir, { recursive: true });
      const dest = join(archiveDir, id);
      try { await rm(dest, { recursive: true, force: true }); } catch { /* 覆盖旧同名归档 */ }
      await rename(join(skillsDir, id), dest);
      invalidateSkillDigestCache();
      return { ok: true };
    });
    res.json(result);
  } catch (e) { sendSkillError(res, e); }
});

router.post('/skills/restore', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const id = String(req.body?.id || '');
  if (!isValidSkillId(id)) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_ID', error: '非法 skill id' });
  try {
    const conflictOrOk = await withSkillsWriteLock(async () => {
      const skillsDir = getSkillsDir();
      const archiveDir = getArchiveDir();
      const dest = join(skillsDir, id);
      const conflict = await findActiveSkillConflict(skillsDir, id);
      if (conflict) {
        return { conflict: true };
      }
      await mkdir(skillsDir, { recursive: true });
      await rename(join(archiveDir, id), dest);
      invalidateSkillDigestCache();
      return { conflict: false };
    });
    if (conflictOrOk.conflict) return res.status(409).json({ error: '本机已存在同名 skill,请先处理' });
    res.json({ ok: true });
  } catch (e) { sendSkillError(res, e); }
});

// ── 随应用分发的内置技能（如 cgui-ui，保留 r64 三态协议） ────────────────────────
async function builtinSkillState(id) {
  const isDir = async (p) => { try { return (await stat(p)).isDirectory(); } catch { return false; } };
  if (await isDir(join(getSkillsDir(), id))) return 'installed';
  if (await isDir(join(getArchiveDir(), id))) return 'archived';
  return 'missing';
}

router.get('/skills/builtin/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!isValidSkillId(id)) return res.status(400).json({ error: '非法 skill id' });
  try { res.json({ id, state: await builtinSkillState(id) }); }
  catch (e) { res.status(500).json({ error: sanitizePublicErrorMessage(e?.message, '读取内置技能状态失败', 160) }); }
});

router.post('/skills/builtin/:id/install', async (req, res) => {
  const id = String(req.params.id || '');
  if (!isValidSkillId(id)) return res.status(400).json({ error: '非法 skill id' });
  try {
    const out = await withSkillsWriteLock(async () => {
      const cur = await builtinSkillState(id);
      if (cur !== 'missing') return { status: 200, body: { id, state: cur, skipped: true } };
      let md;
      try { md = await readFile(join(BUILTIN_SKILLS_DIR, id, 'SKILL.md'), 'utf-8'); }
      catch { return { status: 404, body: { error: `安装失败:安装包里没有内置技能 ${id}`, state: 'missing' } }; }
      const destDir = join(getSkillsDir(), id);
      await mkdir(destDir, { recursive: true });
      await writeFile(join(destDir, 'SKILL.md'), md);
      invalidateSkillDigestCache();
      return { status: 200, body: { id, state: 'installed' } };
    });
    res.status(out.status).json(out.body);
  } catch (e) {
    const state = await builtinSkillState(id).catch(() => 'missing');
    res.status(500).json({ error: `安装失败:${sanitizePublicErrorMessage(e?.message, '写入失败', 160)}`, state });
  }
});

// ── 既有海外源、GitHub 令牌与自定义仓库列表 ──────────────────────────────────────
router.get('/skills/sources', (_req, res) => {
  res.json({ sources: SOURCES.map((s) => ({ id: s.id, name: s.name, url: s.url })) });
});

router.get('/skills/github-token', async (_req, res) => {
  res.json({ source: (await resolveGithubToken())?.source || null });
});

router.post('/skills/github-token', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const token = String(req.body?.token || '').trim();
  if (!TOKEN_RE.test(token)) return res.status(400).json({ error: '令牌格式不对:应为 GitHub 生成的 token(无空格与中文,长度 8-255)' });
  try {
    try {
      const r = await gfetch(`${ghApiBase()}/rate_limit`, { headers: { ...GH_HEADERS, Authorization: `Bearer ${token}` } });
      if (r.status === 401) return res.status(400).json({ error: '令牌无效(GitHub 返回 401):请检查是否复制完整、是否已过期' });
    } catch { /* 网络不通验不了 ≠ 无效 */ }
    await saveGithubToken(token);
    res.json({ ok: true, source: (await resolveGithubToken())?.source || null });
  } catch (e) { res.status(e.status || 500).json({ error: sanitizePublicErrorMessage(e?.message, '保存令牌失败', 160) }); }
});

router.delete('/skills/github-token', async (_req, res) => {
  try {
    await clearGithubToken();
    res.json({ ok: true, source: (await resolveGithubToken())?.source || null });
  } catch (e) { res.status(500).json({ error: sanitizePublicErrorMessage(e?.message, '清除令牌失败', 160) }); }
});

router.get('/skills/official', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  const repoParam = typeof req.query.repo === 'string' ? req.query.repo.trim() : '';
  const useCustom = isSafeRepoSlug(repoParam);
  const src = SOURCES.find((s) => s.id === req.query.source) || SOURCES[0];
  const repo = useCustom ? repoParam : src.repo;
  const host = useCustom && HOST_RE.test(String(req.query.host || '')) ? req.query.host : 'github';
  if (repoParam && !useCustom) return res.json({ skills: [], error: 'repo 格式应为合法的 owner/repo' });
  const rawBranch = typeof req.query.branch === 'string' ? req.query.branch.trim() : '';
  if (rawBranch && !isSafeBranchName(rawBranch)) return res.json({ skills: [], error: 'branch 分支名称格式不合法' });
  const fresh = typeof req.query?.fresh === 'string' && req.query.fresh === '1';
  try {
    const { skills, branch, stale } = await loadRepo(repo, rawBranch, fresh, host, {
      timeoutMs: OFFICIAL_SOURCE_TIMEOUT_MS,
      allowDiskCache: !useCustom && !rawBranch && host === 'github',
    });
    let installedLower = new Set();
    try { installedLower = new Set((await readdir(getSkillsDir())).map((n) => n.toLowerCase())); } catch { /* 无目录 */ }
    if (useCustom) { try { await rememberRepo(repo, rawBranch, host); } catch { /* 记住失败不影响拉取 */ } }
    res.json({
      source: useCustom ? repo : src.id, repo, branch, host, count: skills.length,
      truncatedDesc: skills.length > DESC_CAP,
      stale: Boolean(stale),
      skills: skills.map((s) => ({ id: s.id, name: s.name, description: s.description, version: s.version || null, installed: installedLower.has(s.id.toLowerCase()) })),
    });
  } catch (e) {
    res.json({ skills: [], error: e.status === 403 ? hostOf(host).rateHint : sanitizePublicErrorMessage(e?.message, '拉取仓库失败', 180) });
  }
});

router.get('/skills/repos', async (_req, res) => {
  res.json({ repos: await readSkillRepos() });
});

router.delete('/skills/repos', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const repo = String(req.body?.repo || '');
  const branch = String(req.body?.branch || '');
  const host = String(req.body?.host || 'github');
  try {
    await withSkillsWriteLock(async () => {
      const list = (await readSkillRepos()).filter((r) => !(r.repo === repo && (r.branch || '') === branch && (r.host || 'github') === host));
      await writeSkillReposUnlocked(list);
    });
    res.json({ ok: true });
  } catch (e) { sendSkillError(res, e); }
});

router.get('/skills/sources-map', async (_req, res) => {
  const { sources, readError } = await readSkillSourcesSafe();
  res.json({ sources, readError });
});

// ── 检查更新（支持 remoteSkillId 映射与根目录空串 root） ──────────────────────────
router.post('/skills/check-updates', async (_req, res) => {
  const sources = await readSkillSources();
  const updates = Object.create(null);
  const groups = new Map();
  for (const [id, src] of Object.entries(sources)) {
    if (!src?.repo || typeof src?.root !== 'string') continue;
    if (!isValidSkillId(id) || !isSafeRepoSlug(src.repo) || !isSafeSkillRoot(src.root)) continue;
    if (src.branch && !isSafeBranchName(src.branch)) continue;
    const hostKey = src.host || 'github';
    if (typeof hostKey !== 'string' || !Object.hasOwn(HOSTS, hostKey)) continue;
    const key = `${hostKey}:${src.repo}@${src.branch || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([id, src, hostKey]);
  }
  await Promise.all([...groups.values()].map(async (entries) => {
    const [, src0, hostKey0] = entries[0];
    const h = hostOf(hostKey0);
    let resolvedBranch = typeof src0.branch === 'string' && isSafeBranchName(src0.branch) ? src0.branch : '';
    let dirShas = null;
    if (entries.some(([, s]) => s.sha)) {
      try {
        if (!resolvedBranch) {
          const defBr = await ghDefaultBranch(src0.repo, hostKey0);
          if (isSafeBranchName(defBr)) resolvedBranch = defBr;
        }
        if (resolvedBranch) {
          const treeRes = await ghJson(h.tree(src0.repo, resolvedBranch), h.label);
          dirShas = Object.create(null);
          for (const t of treeRes.tree || []) if (t.type === 'tree') dirShas[t.path] = t.sha;
          if (typeof treeRes.sha === 'string') dirShas[''] = treeRes.sha;
        }
      } catch { dirShas = null; }
    }
    await Promise.all(entries.map(async ([id, src]) => {
      const localMd = await readSkillMdNoFollow(join(getSkillsDir(), id));
      if (localMd === null) return;
      const local = parseSkillFrontmatter(localMd).version;
      if (src.sha && dirShas && Object.hasOwn(dirShas, src.root) && dirShas[src.root]) {
        updates[id] = { local, remote: null, hasUpdate: src.sha !== dirShas[src.root], via: 'sha' };
        return;
      }
      const rawBranch = (typeof src.branch === 'string' && isSafeBranchName(src.branch))
        ? src.branch
        : resolvedBranch;
      if (!rawBranch || !isSafeBranchName(rawBranch)) return;
      try {
        const r = await gfetch(h.raw(src.repo, rawBranch, mdPath(src.root)), {
          signal: AbortSignal.timeout(REMOTE_FILE_TIMEOUT_MS),
          maxBytes: MAX_SINGLE_FILE_BYTES,
        });
        if (!r.ok) return;
        const remoteBuf = await readResponseBufferCapped(r, MAX_SINGLE_FILE_BYTES, null);
        const remoteText = remoteBuf.toString('utf8');
        const remote = parseSkillFrontmatter(remoteText).version;
        const hasUpdate = local && remote ? local !== remote : localMd !== remoteText;
        updates[id] = { local, remote, hasUpdate, via: local && remote ? 'version' : 'content' };
      } catch { /* 网络失败静默跳过 */ }
    }));
  }));
  res.json({ updates });
});

// ── 2.5 既有导入与更新端点安全强化（强制先隔离体检，有风险即 422 拦截） ──────────
router.post('/skills/import', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const repoParam = typeof req.body?.repo === 'string' ? req.body.repo.trim() : '';
  const useCustom = isSafeRepoSlug(repoParam);
  const src = SOURCES.find((s) => s.id === req.body?.source) || SOURCES[0];
  const repo = useCustom ? repoParam : src.repo;
  const host = useCustom && HOST_RE.test(String(req.body?.host || '')) ? req.body.host : 'github';
  if (repoParam && !useCustom) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_INPUT', error: 'repo 格式应为合法的 owner/repo' });
  const rawBranch = typeof req.body?.branch === 'string' ? req.body.branch.trim() : '';
  if (rawBranch && !isSafeBranchName(rawBranch)) {
    return res.status(400).json({ ok: false, code: 'SKILL_INVALID_INPUT', error: 'branch 分支名称格式不合法' });
  }
  const overwrite = !!req.body?.overwrite;

  try {
    const ids = parseStrictIds(req.body?.ids, { required: true });
    const staged = await stageFromRemoteRepo({
      repo,
      branchArg: rawBranch,
      host,
      idEntries: ids.map((id) => ({ remoteId: id, localId: id })),
      force: false,
      sourceType: useCustom ? 'repo' : 'official',
    });

    if (!staged.items.length) {
      return res.json({ imported: [], conflicts: [], failed: staged.failed || [], badMeta: [], securitySummary: { overallRisk: 'safe', findingsCount: 0 } });
    }

    // 任意风险项强制拦截落盘，保留暂存会话并返回统一 422 契约
    if (staged.overallRisk !== 'safe' || staged.items.some((it) => it.report.totalFindingsCount > 0 || it.hardBlocked)) {
      return res.status(422).json({
        ok: false,
        code: 'SKILL_SECURITY_REVIEW_REQUIRED',
        error: '检测到潜在安全风险，请在体检报告中核对并显式确认后再安装',
        stageId: staged.stageId,
        confirmToken: staged.confirmToken,
        expiresAt: staged.expiresAt,
        sourceType: staged.sourceType,
        fakeIpDetected: staged.fakeIpDetected,
        policy: staged.policy,
        overallRisk: staged.overallRisk,
        canCommit: staged.canCommit,
        items: staged.items,
        failed: staged.failed,
      });
    }

    // 全部安全（0 风险）：拆分冲突项与可装项，保持既有 200 向后兼容
    const conflicts = [];
    const installable = [];
    for (const it of staged.items) {
      if (it.conflict && !overwrite) conflicts.push(it.id);
      else installable.push(it.id);
    }
    if (!installable.length) {
      await deleteStageSession(staged.stageId).catch(() => {});
      return res.json({
        imported: [],
        conflicts,
        failed: staged.failed || [],
        badMeta: [],
        securitySummary: { overallRisk: 'safe', findingsCount: 0 },
      });
    }

    const committed = await commitStageSession({
      stageId: staged.stageId,
      confirmToken: staged.confirmToken,
      selectedIds: installable,
      overwrite,
    });
    return res.json({
      imported: committed.imported,
      conflicts,
      failed: [...(staged.failed || []), ...(committed.failed || [])],
      badMeta: committed.badMeta,
      securitySummary: { overallRisk: 'safe', findingsCount: 0 },
    });
  } catch (err) {
    sendSkillError(res, err);
  }
});

router.post('/skills/update', async (req, res) => {
  if (!requireJsonObject(req, res)) return;
  const id = String(req.body?.id || '');
  if (!isValidSkillId(id)) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_ID', error: '非法 skill id' });
  const sources = await readSkillSources();
  const src = Object.hasOwn(sources, id) ? sources[id] : null;
  if (!src?.repo || !isSafeRepoSlug(src.repo)) {
    return res.status(400).json({
      ok: false,
      code: 'SKILL_INVALID_INPUT',
      error: '该 skill 无来源记录(非从 GitHub/Gitee 仓库导入,无法自动更新)',
    });
  }
  if (src.branch && !isSafeBranchName(src.branch)) {
    return res.status(400).json({
      ok: false,
      code: 'SKILL_INVALID_INPUT',
      error: '该 skill 来源分支名不合法,无法自动更新',
    });
  }
  const srcHost = src.host || 'github';
  if (typeof srcHost !== 'string' || !Object.hasOwn(HOSTS, srcHost)) {
    return res.status(400).json({
      ok: false,
      code: 'SKILL_INVALID_INPUT',
      error: '该 skill 来源托管平台不合法,无法自动更新',
    });
  }

  try {
    const beforeMd = await readSkillMdNoFollow(join(getSkillsDir(), id)) || '';
    const remoteId = typeof src.remoteSkillId === 'string' && isValidSkillId(src.remoteSkillId) ? src.remoteSkillId : id;
    const staged = await stageFromRemoteRepo({
      repo: src.repo,
      branchArg: src.branch || '',
      host: srcHost,
      idEntries: [{ remoteId, localId: id }],
      force: true,
      sourceType: 'update',
    });

    if (!staged.items.length) {
      return res.status(500).json({ ok: false, code: 'SKILL_FETCH_FAILED', error: staged.failed?.[0]?.error || '更新失败' });
    }

    if (staged.overallRisk !== 'safe' || staged.items.some((it) => it.report.totalFindingsCount > 0 || it.hardBlocked)) {
      return res.status(422).json({
        ok: false,
        code: 'SKILL_SECURITY_REVIEW_REQUIRED',
        error: '上游更新包含潜在安全风险，已拦截覆盖，请在体检报告中核对后再确认',
        stageId: staged.stageId,
        confirmToken: staged.confirmToken,
        expiresAt: staged.expiresAt,
        sourceType: staged.sourceType,
        fakeIpDetected: staged.fakeIpDetected,
        policy: staged.policy,
        overallRisk: staged.overallRisk,
        canCommit: staged.canCommit,
        items: staged.items,
        failed: staged.failed,
      });
    }

    const committed = await commitStageSession({
      stageId: staged.stageId,
      confirmToken: staged.confirmToken,
      selectedIds: [id],
      overwrite: true,
    });
    if (committed.imported.includes(id)) {
      const afterMd = await readSkillMdNoFollow(join(getSkillsDir(), id)) || '';
      const fm = parseSkillFrontmatter(afterMd);
      return res.json({
        ok: true,
        repo: src.repo,
        branch: src.branch || '',
        host: src.host || 'github',
        version: fm.version || null,
        changed: beforeMd !== afterMd,
        securitySummary: { overallRisk: 'safe', findingsCount: 0 },
      });
    }
    return res.status(500).json({ ok: false, code: 'SKILL_FETCH_FAILED', error: committed.failed?.[0]?.error || '更新失败' });
  } catch (err) {
    sendSkillError(res, err);
  }
});

// ── /api/skills* 请求体解析错误处理器（先守 401 鉴权与本机 403，再映射 400/413 + no-store） ──
const SKILLS_URL_RE = /^\/api\/skills(?:\/|\?|$)/i;
const SKILLS_LOCAL_ONLY_URL_RE = /^\/api\/skills\/(?:agents\/delete|stage\/archive)\/?(?:\?|$)/i;
export function skillsBodyErrorHandler(err, req, res, next) {
  const url = req.originalUrl || '';
  const isBodyError = typeof err?.type === 'string' && err.status >= 400 && err.status < 500;
  if (!SKILLS_URL_RE.test(url) || !isBodyError || res.headersSent) {
    return next(err);
  }
  res.setHeader('Cache-Control', 'no-store');
  if (!isAuthorized(req)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized', needAuth: true });
  }
  if (req.method === 'POST' && SKILLS_LOCAL_ONLY_URL_RE.test(url) && !isLocalReq(req)) {
    return res.status(403).json({ ok: false, code: 'SKILL_LOCAL_ONLY', error: '该操作仅限本机执行' });
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({
      ok: false,
      code: 'SKILL_ARCHIVE_TOO_LARGE',
      error: '请求体体积超过上限',
    });
  }
  return res.status(400).json({
    ok: false,
    code: 'SKILL_INVALID_INPUT',
    error: '请求体必须是合法 JSON 对象',
  });
}

// 导出纯函数供 r124 与 r332 单测复用
export {
  locateSkills, mdPath, inRoot, relTo, repoNameOf, ghApiBase, ghRawBase, hostOf,
  isSafeRepoSlug, isSafeBranchName, isSafeSkillRoot, parseStrictIds,
};
export default router;
