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
  stageArchiveBuffer,
  stageFromAgentsDir,
  stageFromGitUrl,
  stageInlineMd,
  withSkillsWriteLock,
  writeSkillReposUnlocked,
} from '../services/skill-staging.js';
import { gfetch } from '../utils/github-fetch.js';
import { clearGithubToken, resolveGithubToken, saveGithubToken, TOKEN_RE } from '../utils/github-token.js';
import { sanitizePluginErrorText } from '../utils/plugin-git-url.js';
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
const ID_RE = /^(?!\.+$)[a-zA-Z0-9._-]+$/;
const GH_HEADERS = { 'User-Agent': 'claude-gui-skills', 'Accept': 'application/vnd.github+json' };
const ghApiBase = () => (process.env.CGUI_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const ghRawBase = () => (process.env.CGUI_GITHUB_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
const DESC_CAP = 30;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const HOST_RE = /^(github|gitee)$/;
const BRANCH_RE = /^[\w.\/-]{1,120}$/;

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

const HOSTS = {
  github: {
    label: 'GitHub', domain: 'github.com',
    api: (repo) => `${ghApiBase()}/repos/${repo}`,
    tree: (repo, branch) => `${ghApiBase()}/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    raw: (repo, branch, p) => `${ghRawBase()}/${repo}/${branch}/${p}`,
    rateHint: 'GitHub API 限流(匿名 60 次/小时,按出口 IP 计):在导入页填入 GitHub 令牌可提升配额,或稍后重试',
  },
  gitee: {
    label: 'Gitee', domain: 'gitee.com',
    api: (repo) => `https://gitee.com/api/v5/repos/${repo}`,
    tree: (repo, branch) => `https://gitee.com/api/v5/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    raw: (repo, branch, p) => `https://gitee.com/${repo}/raw/${branch}/${p}`,
    rateHint: 'Gitee API 限流,请稍后重试',
  },
};
const hostOf = (h) => HOSTS[h] || HOSTS.github;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sendSkillError(res, err) {
  if (res.headersSent || res.writableEnded) return;
  if (err instanceof SkillServiceError) {
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: sanitizePluginErrorText(err.message, 240) || '操作失败',
      ...(err.extra || {}),
    });
  }
  if (err instanceof SkillArchiveError) {
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      ...(err.reason ? { reason: err.reason } : {}),
      error: sanitizePluginErrorText(err.message, 240) || '压缩包校验失败',
    });
  }
  if (err?.status === 403) {
    return res.status(429).json({ ok: false, code: 'SKILL_FETCH_FAILED', error: sanitizePluginErrorText(err.message, 240) || '上游接口限流' });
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
    if (t.type !== 'blob') continue;
    if (/^SKILL\.md$/i.test(t.path)) { rootMd = true; continue; }
    const m = t.path.match(/^(?:(.*)\/)?([^/]+)\/SKILL\.md$/i);
    if (!m) continue;
    if (m[1] && /(^|\/)(node_modules|\.[^/]+)(\/|$)/.test(m[1])) continue;
    const id = m[2];
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, root: t.path.replace(/\/SKILL\.md$/i, '') });
  }
  if (rootMd && repoName && ID_RE.test(repoName) && !seen.has(repoName)) out.push({ id: repoName, root: '' });
  return out;
}
const mdPath = (root) => (root ? `${root}/SKILL.md` : 'SKILL.md');
const inRoot = (root, p) => (root ? p.startsWith(`${root}/`) : true);
const relTo = (root, p) => (root ? p.slice(root.length + 1) : p);
const repoNameOf = (repo) => String(repo || '').split('/').pop().replace(/\.git$/i, '');

const repoCache = new Map();
const TTL = 60 * 60 * 1000;

async function ghJson(url, hostLabel = 'GitHub') {
  let r;
  try { r = await gfetch(url, { headers: GH_HEADERS }); }
  catch (e) { const err = new Error(`无法连接 ${hostLabel}(网络受限?可尝试代理):${e.message}`); err.status = 502; throw err; }
  if (!r.ok) { const e = new Error(`${hostLabel} API ${r.status}`); e.status = r.status; throw e; }
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) {
    const e = new Error(`${hostLabel} 未返回 JSON(可能被网络拦截或需代理)`); e.status = 502; throw e;
  }
  return r.json();
}

async function ghDefaultBranch(repo, host = 'github') {
  const h = hostOf(host);
  return (await ghJson(h.api(repo), h.label)).default_branch || 'main';
}

async function loadRepo(repo, branchArg, force = false, host = 'github') {
  const h = hostOf(host);
  const branch = (branchArg && String(branchArg).trim()) || await ghDefaultBranch(repo, host);
  const cacheKey = `${host}:${repo}@${branch}`;
  const now = Date.now();
  const c = repoCache.get(cacheKey);
  if (!force && c && now - c.at < TTL) return c;
  const treeRes = await ghJson(h.tree(repo, branch), h.label);
  const tree = treeRes.tree || [];
  const located = locateSkills(tree, repoNameOf(repo));
  located.sort((a, b) => a.id.localeCompare(b.id));
  let skills;
  if (located.length <= DESC_CAP) {
    skills = await Promise.all(located.map(async (s) => {
      let name = s.id, description = '', version = null;
      try {
        const raw = await gfetch(h.raw(repo, branch, mdPath(s.root)));
        if (raw.ok) {
          const fm = parseSkillFrontmatter(await raw.text());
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
  const dirShas = {};
  for (const t of tree) if (t.type === 'tree') dirShas[t.path] = t.sha;
  if (typeof treeRes.sha === 'string') dirShas[''] = treeRes.sha;
  const entry = { skills, files: tree.filter((t) => t.type === 'blob'), dirShas, branch, at: now, repo, host };
  repoCache.set(cacheKey, entry);
  return entry;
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
  const h = hostOf(host);
  let loaded;
  try {
    loaded = await loadRepo(repo, branchArg, force, host);
  } catch (err) {
    if (err?.status === 403) {
      throw new SkillServiceError('SKILL_FETCH_FAILED', 429, h.rateHint);
    }
    throw new SkillServiceError('SKILL_FETCH_FAILED', 502, err?.message || '拉取远端仓库失败');
  }
  const { skills, files, branch, dirShas = {} } = loaded;
  const byId = new Map(skills.map((s) => [s.id, s]));

  const stageId = `stg_${crypto.randomBytes(16).toString('hex')}`;
  const stageRoot = getStageRootDir();
  await mkdir(stageRoot, { recursive: true, mode: 0o700 });
  const stageDir = join(stageRoot, stageId);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  const stagedSpecs = [];
  const failed = [];
  const sourcesPatch = {};

  try {
    let totalBytes = 0;
    for (const { remoteId, localId } of idEntries) {
      const meta = byId.get(remoteId);
      if (!meta) {
        failed.push({ id: localId, error: '源仓库无此 skill' });
        continue;
      }
      const blobs = files.filter((f) => inRoot(meta.root, f.path));
      if (!blobs.length) {
        failed.push({ id: localId, error: '无文件' });
        continue;
      }
      if (blobs.length > MAX_SKILL_FILES) {
        throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, `单技能文件数超过 ${MAX_SKILL_FILES} 上限`, { reason: 'unpacked_too_large' });
      }
      const relPaths = blobs.map((f) => {
        const rel = relTo(meta.root, f.path);
        return validateEntryPath(rel);
      });
      assertNoCaseCollisions(relPaths);

      const skillDir = join(stageDir, localId);
      await mkdir(skillDir, { recursive: true, mode: 0o700 });

      let idx = 0;
      await Promise.all(Array.from({ length: Math.min(5, blobs.length) }, async () => {
        while (idx < blobs.length) {
          const curIdx = idx++;
          const f = blobs[curIdx];
          const rel = relPaths[curIdx];
          const target = join(skillDir, ...rel.split('/'));
          await mkdir(dirname(target), { recursive: true });
          const raw = await gfetch(h.raw(repo, branch, f.path));
          if (!raw.ok) throw new SkillServiceError('SKILL_FETCH_FAILED', 502, `下载 ${rel} 失败 (HTTP ${raw.status})`);
          const buf = Buffer.from(await raw.arrayBuffer());
          if (buf.length > MAX_SINGLE_FILE_BYTES) {
            throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '单文件体积超过 5 MiB 上限', { reason: 'unpacked_too_large' });
          }
          totalBytes += buf.length;
          if (totalBytes > MAX_TOTAL_UNPACKED_BYTES) {
            throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '技能包总体积超过 20 MiB 上限', { reason: 'unpacked_too_large' });
          }
          await writeFile(target, buf);
        }
      }));

      // 兼容 r124 来源记录内容锁形态并附带 remoteSkillId
      const id = localId;
      sourcesPatch[id] = { repo, branch, root: meta.root, host, sha: dirShas[meta.root] || null };
      stagedSpecs.push({
        id: localId,
        dir: skillDir,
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
    const saved = audits[e.name] || null;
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
      } else if (sources[existingId]?.fromAgents === true && sources[existingId]?.agentsId === e.name) {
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
    res.json({ skills: [], agentsSkills: [], projectSkills: [], error: sanitizePluginErrorText(e?.message || '读取失败', 160) });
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
      const ids = Array.isArray(req.body.ids) ? req.body.ids.filter((s) => isValidSkillId(s)) : null;
      return res.json(await stageFromGitUrl(url, ids));
    }
    if (sourceType === 'official') {
      const src = SOURCES.find((s) => s.id === req.body.source) || SOURCES[0];
      const rawIds = Array.isArray(req.body.ids) ? req.body.ids : [];
      const ids = rawIds.filter((s) => isValidSkillId(s));
      if (!ids.length) throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 不能为空');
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
      if (!REPO_RE.test(repoParam)) throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'repo 格式应为 owner/repo');
      const host = HOST_RE.test(String(req.body.host || '')) ? req.body.host : 'github';
      const branchParam = typeof req.body.branch === 'string' && BRANCH_RE.test(req.body.branch.trim()) ? req.body.branch.trim() : '';
      const rawIds = Array.isArray(req.body.ids) ? req.body.ids : [];
      const ids = rawIds.filter((s) => isValidSkillId(s));
      if (!ids.length) throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 不能为空');
      return res.json(await stageFromRemoteRepo({
        repo: repoParam,
        branchArg: branchParam,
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
      const src = sources[id];
      if (!src?.repo) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '该技能无远程来源记录，无法从上游更新');
      }
      const remoteId = typeof src.remoteSkillId === 'string' && isValidSkillId(src.remoteSkillId)
        ? src.remoteSkillId
        : id;
      return res.json(await stageFromRemoteRepo({
        repo: src.repo,
        branchArg: src.branch || '',
        host: src.host || 'github',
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

  const uploadName = decodeUploadName(String(req.headers['x-upload-name'] || ''));
  const chunks = [];
  let total = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    if (aborted) return;
    total += chunk.length;
    if (total > MAX_ZIP_BYTES) {
      aborted = true;
      chunks.length = 0;
      if (!res.headersSent) {
        res.setHeader('Connection', 'close');
        res.status(413).json({
          ok: false,
          code: 'SKILL_ARCHIVE_TOO_LARGE',
          error: '上传压缩包体积超过 15 MiB 上限，已中止接收',
        });
      }
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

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
  } catch (e) { res.json({ skills: [], error: sanitizePluginErrorText(e.message, 160) }); }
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
      try {
        if ((await stat(dest)).isDirectory()) {
          return { conflict: true };
        }
      } catch { /* 不存在=可恢复 */ }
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
  if (!ID_RE.test(id)) return res.status(400).json({ error: '非法 skill id' });
  try { res.json({ id, state: await builtinSkillState(id) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/skills/builtin/:id/install', async (req, res) => {
  const id = String(req.params.id || '');
  if (!ID_RE.test(id)) return res.status(400).json({ error: '非法 skill id' });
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
    res.status(500).json({ error: `安装失败:${e.message}`, state });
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
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/skills/github-token', async (_req, res) => {
  try {
    await clearGithubToken();
    res.json({ ok: true, source: (await resolveGithubToken())?.source || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/skills/official', async (req, res) => {
  const repoParam = typeof req.query.repo === 'string' ? req.query.repo.trim() : '';
  const useCustom = REPO_RE.test(repoParam);
  const src = SOURCES.find((s) => s.id === req.query.source) || SOURCES[0];
  const repo = useCustom ? repoParam : src.repo;
  const host = useCustom && HOST_RE.test(String(req.query.host || '')) ? req.query.host : 'github';
  if (repoParam && !useCustom) return res.json({ skills: [], error: 'repo 格式应为 owner/repo' });
  const branchParam = typeof req.query.branch === 'string' && BRANCH_RE.test(req.query.branch.trim()) ? req.query.branch.trim() : '';
  try {
    const { skills, branch } = await loadRepo(repo, branchParam, false, host);
    let installed = new Set();
    try { installed = new Set(await readdir(getSkillsDir())); } catch { /* 无目录 */ }
    if (useCustom) { try { await rememberRepo(repo, branchParam, host); } catch { /* 记住失败不影响拉取 */ } }
    res.json({
      source: useCustom ? repo : src.id, repo, branch, host, count: skills.length,
      truncatedDesc: skills.length > DESC_CAP,
      skills: skills.map((s) => ({ id: s.id, name: s.name, description: s.description, version: s.version || null, installed: installed.has(s.id) })),
    });
  } catch (e) {
    res.json({ skills: [], error: e.status === 403 ? hostOf(host).rateHint : sanitizePluginErrorText(e.message, 180) });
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
  const updates = {};
  const groups = new Map();
  for (const [id, src] of Object.entries(sources)) {
    if (!src?.repo || typeof src?.root !== 'string') continue;
    const key = `${src.host || 'github'}:${src.repo}@${src.branch || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([id, src]);
  }
  await Promise.all([...groups.values()].map(async (entries) => {
    const src0 = entries[0][1];
    const h = hostOf(src0.host || 'github');
    let dirShas = null;
    if (entries.some(([, s]) => s.sha)) {
      try {
        const branch = src0.branch || await ghDefaultBranch(src0.repo, src0.host || 'github');
        const treeRes = await ghJson(h.tree(src0.repo, branch), h.label);
        dirShas = {};
        for (const t of treeRes.tree || []) if (t.type === 'tree') dirShas[t.path] = t.sha;
        if (typeof treeRes.sha === 'string') dirShas[''] = treeRes.sha;
      } catch { dirShas = null; }
    }
    await Promise.all(entries.map(async ([id, src]) => {
      const localMd = await readSkillMdNoFollow(join(getSkillsDir(), id));
      if (localMd === null) return;
      const local = parseSkillFrontmatter(localMd).version;
      if (src.sha && dirShas?.[src.root]) {
        updates[id] = { local, remote: null, hasUpdate: src.sha !== dirShas[src.root], via: 'sha' };
        return;
      }
      try {
        const r = await gfetch(h.raw(src.repo, src.branch, mdPath(src.root)), { signal: AbortSignal.timeout(15000) });
        if (!r.ok) return;
        const remoteText = await r.text();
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
  const useCustom = REPO_RE.test(repoParam);
  const src = SOURCES.find((s) => s.id === req.body?.source) || SOURCES[0];
  const repo = useCustom ? repoParam : src.repo;
  const host = useCustom && HOST_RE.test(String(req.body?.host || '')) ? req.body.host : 'github';
  if (repoParam && !useCustom) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_INPUT', error: 'repo 格式应为 owner/repo' });
  const branchParam = typeof req.body?.branch === 'string' && BRANCH_RE.test(req.body.branch.trim()) ? req.body.branch.trim() : '';
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((s) => isValidSkillId(s)) : [];
  const overwrite = !!req.body?.overwrite;
  if (!ids.length) return res.status(400).json({ ok: false, code: 'SKILL_INVALID_INPUT', error: 'ids 为空' });

  try {
    const staged = await stageFromRemoteRepo({
      repo,
      branchArg: branchParam,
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
  const src = sources[id];
  if (!src?.repo) {
    return res.status(400).json({
      ok: false,
      code: 'SKILL_INVALID_INPUT',
      error: '该 skill 无来源记录(非从 GitHub/Gitee 仓库导入,无法自动更新)',
    });
  }

  try {
    const beforeMd = await readSkillMdNoFollow(join(getSkillsDir(), id)) || '';
    const remoteId = typeof src.remoteSkillId === 'string' && isValidSkillId(src.remoteSkillId) ? src.remoteSkillId : id;
    const staged = await stageFromRemoteRepo({
      repo: src.repo,
      branchArg: src.branch || '',
      host: src.host || 'github',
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

// ── /api/skills* 请求体解析错误处理器（统一映射为 400 SKILL_INVALID_INPUT + no-store） ──
const SKILLS_URL_RE = /^\/api\/skills(?:\/|\?|$)/i;
export function skillsBodyErrorHandler(err, req, res, next) {
  const url = req.originalUrl || '';
  const isBodyError = typeof err?.type === 'string' && err.status >= 400 && err.status < 500;
  if (!SKILLS_URL_RE.test(url) || !isBodyError || res.headersSent || !isAuthorized(req)) {
    return next(err);
  }
  res.setHeader('Cache-Control', 'no-store');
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

// 导出纯函数供 r124 单测复用
export { locateSkills, mdPath, inRoot, relTo, repoNameOf, ghApiBase, ghRawBase, hostOf };
export default router;
