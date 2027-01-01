// r332: 两阶段隔离暂存提交状态机、进程级共享写锁、无检出安全 Git 克隆器、
// 快速指纹 LRU 缓存、~/.agents/skills/ 安全复制与删除、以及原子元数据持久层。
// 关键工程约束：所有 ~/.claude/、~/.agents/、~/.claude-gui/ 路径一律按调用动态求值 os.homedir()。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs, { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici';
import { atomicWriteJson } from '../utils/atomic-json.js';
import {
  PluginGitUrlError,
  assertSafePluginGitUrl,
  isBlockedIp,
  isIpv4In198_18,
  isStrictlyInsideDir,
  sanitizePluginErrorText,
} from '../utils/plugin-git-url.js';
import { killTreeByPid } from '../utils/process-tree.js';
import { taskkillExePath } from '../utils/win-cmd.js';
import {
  computeSkillDirDigest,
  scanSkillDirectory,
  scanSkillFiles,
} from '../utils/skill-security-scanner.js';
import {
  MAX_SINGLE_FILE_BYTES,
  MAX_SKILL_DEPTH,
  MAX_SKILL_FILES,
  MAX_TOTAL_UNPACKED_BYTES,
  SkillArchiveError,
  extractSkillPackages,
  isValidSkillId,
  parseSkillZip,
} from '../utils/skill-zip.js';
import { matchFrontmatterLine } from './native-catalog-parse.js';

export const STAGE_TTL_MS = 10 * 60 * 1000;
export const MAX_ACTIVE_STAGES = 16;
export const MAX_STAGE_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_STAGE_BYTES = 128 * 1024 * 1024;
export const MAX_INLINE_MD_BYTES = 512 * 1024;
export const MAX_CLONE_DIR_BYTES = 50 * 1024 * 1024;
export const GIT_CLONE_TIMEOUT_MS = 30_000;
export const GIT_CMD_TIMEOUT_MS = 15_000;
export const DIGEST_CACHE_MAX = 500;
export const STAGE_ID_RE = /^stg_[0-9a-f]{32}$/;
export const MAX_GIT_TREE_ENTRIES = 5000;

const OID_RE = /^[0-9a-f]{40,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const FORBIDDEN_DICT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const WIN_RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QUOTED_FILE_URL_RE = /(["'])file:\/\/[^"'\r\n]{1,512}\1/gi;
const FILE_URL_RE = /\bfile:\/\/[^\s'",:;()[\]{}<>]+/gi;
const QUOTED_WIN_PATH_RE = /(["'])[A-Za-z]:[\\/][^"'\r\n]{1,512}\1/g;
const QUOTED_UNC_PATH_RE = /(["'])\\\\[A-Za-z0-9._-]+\\[^"'\r\n]{1,512}\1/g;
const QUOTED_POSIX_PATH_RE = /(["'])\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|srv|root|Library|Applications|proc|sys|dev|usr)\/[^"'\r\n]{1,512}\1/g;
const QUOTED_ANY_POSIX_PATH_RE = /(["'])\/(?:[^/"'\r\n]+\/)+[^"'\r\n]{1,512}\1/g;
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9:/.-])\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|srv|root|Library|Applications|proc|sys|dev|usr)\/[^\s'",:;()[\]{}<>]+/g;
const POSIX_DEEP_PATH_RE = /(?<![A-Za-z0-9:/.-])\/(?:[A-Za-z0-9._-]+\/){2,}[^\s'",:;()[\]{}<>]+/g;
const WIN_ABS_PATH_RE = /\b[A-Za-z]:[\\/][^\s'",:;()[\]{}<>]+/g;
const WIN_UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s'",:;()[\]{}<>]+/g;

/**
 * 统一对外错误文案净化：先截断防超长输入回溯，再剥离 file://、宿主机 POSIX/Windows（含正斜杠与引号内含空格/非白名单根）绝对路径与凭据。
 */
export function sanitizePublicErrorMessage(raw, fallback = '操作失败', maxLen = 200) {
  if (raw === null || raw === undefined) return fallback;
  let text = String(raw).slice(0, 2048);
  text = text
    .replace(QUOTED_FILE_URL_RE, "'<local-path>'")
    .replace(FILE_URL_RE, '[path]')
    .replace(QUOTED_UNC_PATH_RE, "'<local-path>'")
    .replace(QUOTED_WIN_PATH_RE, "'<local-path>'")
    .replace(QUOTED_POSIX_PATH_RE, "'<local-path>'")
    .replace(QUOTED_ANY_POSIX_PATH_RE, "'<local-path>'")
    .replace(WIN_UNC_PATH_RE, '[path]')
    .replace(WIN_ABS_PATH_RE, '[path]')
    .replace(POSIX_ABS_PATH_RE, '[path]')
    .replace(POSIX_DEEP_PATH_RE, '[path]');
  const cleaned = sanitizePluginErrorText(text, maxLen).trim();
  return cleaned || fallback;
}

function toNullProtoDict(obj) {
  const out = Object.create(null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_DICT_KEYS.has(k)) continue;
    out[k] = obj[k];
  }
  return out;
}

export class SkillServiceError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = 'SkillServiceError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

// ── 动态路径求值（严禁模块顶层固化 homedir()） ────────────────────────────────────
export const getSkillsDir = () => path.join(os.homedir(), '.claude', 'skills');
export const getArchiveDir = () => path.join(os.homedir(), '.claude', 'skills-archive');
export const getAgentsSkillsDir = () => path.join(os.homedir(), '.agents', 'skills');
export const getStageRootDir = () => path.join(os.homedir(), '.claude', '.cgui-skill-stage');
export const getLegacyImportTmpDir = () => path.join(os.homedir(), '.claude', '.cgui-skill-tmp');
export const getGuiConfigDir = () => path.join(os.homedir(), '.claude-gui');
export const getSourcesFile = () => path.join(getGuiConfigDir(), 'skill-sources.json');
export const getReposFile = () => path.join(getGuiConfigDir(), 'skill-repos.json');
export const getAuditsFile = () => path.join(getGuiConfigDir(), 'skill-audits.json');

// ── 进程级共享写锁（仅包落盘临界区，绝不包网络/克隆/解包/全盘扫描） ───────────────
let _writeLockChain = Promise.resolve();
export function withSkillsWriteLock(fn) {
  const p = _writeLockChain.then(fn, fn);
  _writeLockChain = p.catch(() => {});
  return p;
}

// ── Frontmatter 解析（复用 native-catalog-parse 线性扫描，零回溯） ────────────────
const cleanVal = (s) => s.trim().replace(/^["']|["']$/g, '');
export function parseSkillFrontmatter(content) {
  const out = { name: null, description: null, version: null };
  if (!content || content.slice(0, 3) !== '---') return out;
  const end = content.indexOf('\n---', 3);
  if (end === -1) return out;
  let inMetadata = false;
  for (const line of content.slice(3, end).replace(/\r/g, '').split('\n')) {
    const kv = matchFrontmatterLine(line);
    if (kv && (kv.key === 'name' || kv.key === 'description' || kv.key === 'version')) {
      out[kv.key] = cleanVal(kv.value);
      inMetadata = false;
      continue;
    }
    const topKey = line.match(/^([A-Za-z_][\w-]*):\s*/);
    if (topKey) {
      inMetadata = topKey[1] === 'metadata';
      continue;
    }
    if (inMetadata && !out.version) {
      const indented = line.trimStart();
      const mv = indented !== line ? matchFrontmatterLine(indented) : null;
      if (mv && mv.key === 'version') out.version = cleanVal(mv.value);
    }
  }
  return out;
}

async function readFileHandleCapped(fh, maxBytes) {
  const chunks = [];
  let total = 0;
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, total);
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

export async function readSkillMdNoFollow(dirPath) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  for (const fn of ['SKILL.md', 'skill.md']) {
    const p = path.join(dirPath, fn);
    let fh = null;
    try {
      // 前置 lstat（跨 Windows 无 O_NOFOLLOW 时亦阻断符号链接与多硬链接）
      const lst = await fsp.lstat(p);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SINGLE_FILE_BYTES) continue;
      if (typeof lst.nlink === 'number' && lst.nlink > 1) continue;

      fh = await fsp.open(p, openFlags);
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_SINGLE_FILE_BYTES) continue;
      if (typeof st.nlink === 'number' && st.nlink > 1) continue;

      const buf = await readFileHandleCapped(fh, MAX_SINGLE_FILE_BYTES);
      if (buf === null) continue;
      return buf.toString('utf8');
    } catch {
      // try next
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }
  return null;
}

// ── 原子元数据持久化（skill-sources.json / skill-repos.json / skill-audits.json） ──
async function readJsonObjectStrict(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return toNullProtoDict(parsed);
  } catch (err) {
    if (err?.code === 'ENOENT') return Object.create(null);
    throw err;
  }
}

export async function readSkillSourcesSafe() {
  try {
    return { sources: await readJsonObjectStrict(getSourcesFile()), readError: false };
  } catch {
    return { sources: Object.create(null), readError: true };
  }
}

export async function readSkillSources() {
  const { sources } = await readSkillSourcesSafe();
  return sources;
}

export async function writeSkillSourcesUnlocked(map) {
  await atomicWriteJson(getSourcesFile(), toNullProtoDict(map));
}

export async function mergeSkillSourcesUnlocked(patch, deleteKeys = []) {
  const cur = await readSkillSources();
  for (const k of deleteKeys) {
    if (typeof k === 'string' && !FORBIDDEN_DICT_KEYS.has(k) && Object.hasOwn(cur, k)) {
      delete cur[k];
    }
  }
  if (patch && typeof patch === 'object') {
    for (const k of Object.keys(patch)) {
      if (FORBIDDEN_DICT_KEYS.has(k)) continue;
      cur[k] = patch[k];
    }
  }
  await atomicWriteJson(getSourcesFile(), cur);
}

export async function readSkillRepos() {
  try {
    const raw = await fsp.readFile(getReposFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function writeSkillReposUnlocked(list) {
  await atomicWriteJson(getReposFile(), list);
}

export async function readSkillAudits() {
  try {
    return await readJsonObjectStrict(getAuditsFile());
  } catch {
    return Object.create(null);
  }
}

export async function mergeSkillAuditsUnlocked(patch, deleteKeys = []) {
  const cur = await readSkillAudits();
  for (const k of deleteKeys) {
    if (typeof k === 'string' && !FORBIDDEN_DICT_KEYS.has(k) && Object.hasOwn(cur, k)) {
      delete cur[k];
    }
  }
  if (patch && typeof patch === 'object') {
    for (const k of Object.keys(patch)) {
      if (FORBIDDEN_DICT_KEYS.has(k)) continue;
      cur[k] = patch[k];
    }
  }
  await atomicWriteJson(getAuditsFile(), cur);
}

// ── 列表快速指纹 LRU 缓存（500 条上限） ──────────────────────────────────────────
const digestLru = new Map(); // dirPath -> { fp, digest }

export function invalidateSkillDigestCache() {
  digestLru.clear();
}

function lruGet(key) {
  if (!digestLru.has(key)) return null;
  const val = digestLru.get(key);
  digestLru.delete(key);
  digestLru.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (digestLru.has(key)) digestLru.delete(key);
  digestLru.set(key, val);
  while (digestLru.size > DIGEST_CACHE_MAX) {
    const oldest = digestLru.keys().next().value;
    digestLru.delete(oldest);
  }
}

async function computeQuickDirFingerprint(dirPath) {
  const parts = [];
  let fileCount = 0;
  let totalBytes = 0n;
  const maxTotal = BigInt(MAX_TOTAL_UNPACKED_BYTES);
  const maxSingle = BigInt(MAX_SINGLE_FILE_BYTES);
  let abort = false;

  async function walk(cur, relPrefix, depth) {
    if (abort || depth > MAX_SKILL_DEPTH) { abort = true; return; }
    let names;
    try { names = await fsp.readdir(cur); } catch { abort = true; return; }
    names.sort();
    for (const name of names) {
      if (abort) return;
      const abs = path.join(cur, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try { st = await fsp.lstat(abs, { bigint: true }); } catch { abort = true; return; }
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) { abort = true; return; }
      if (st.isDirectory()) {
        await walk(abs, rel, depth + 1);
        continue;
      }
      if (st.nlink > 1n) { abort = true; return; }
      fileCount += 1;
      if (fileCount > MAX_SKILL_FILES) { abort = true; return; }
      if (st.size > maxSingle || totalBytes + st.size > maxTotal) { abort = true; return; }
      totalBytes += st.size;
      parts.push(`${rel}|${st.size}|${st.mtimeNs}|${st.ctimeNs}|${st.ino}`);
    }
  }

  await walk(dirPath, '', 0);
  if (abort) return null;
  return parts.join('\n');
}

export async function getCachedSkillDirDigest(dirPath) {
  const fp = await computeQuickDirFingerprint(dirPath);
  if (fp === null) return { ok: false, digest: null };
  const hit = lruGet(dirPath);
  if (hit && hit.fp === fp) {
    return { ok: true, digest: hit.digest, cached: true };
  }
  const computed = await computeSkillDirDigest(dirPath);
  if (!computed.ok) return { ok: false, digest: null };
  lruSet(dirPath, { fp, digest: computed.digest });
  return { ok: true, digest: computed.digest, cached: false };
}

// ── 活跃目录冲突检测（含跨平台大小写碰撞） ───────────────────────────────────────
export async function findActiveSkillConflict(skillsBaseDir, targetId) {
  let entries;
  try {
    entries = await fsp.readdir(skillsBaseDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const lower = targetId.toLowerCase();
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.name === targetId) {
      return { existingId: e.name, reason: 'exact' };
    }
    if (e.name.toLowerCase() === lower) {
      return { existingId: e.name, reason: 'case_collision' };
    }
  }
  return null;
}

// ── 同卷原子备份 + 覆盖 + EXDEV 隐藏目录迁入原语 ─────────────────────────────────
async function renameWithWinRetry(from, to, { renameImpl = fsp.rename, platform = process.platform } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(from, to);
      return;
    } catch (err) {
      if (platform !== 'win32' || attempt >= 3 || !WIN_RETRYABLE.has(err?.code)) {
        throw err;
      }
      await sleep(50 * (attempt + 1));
    }
  }
}

async function copyDirRegularOnly(srcDir, dstDir) {
  await fsp.mkdir(dstDir, { recursive: true });
  const names = await fsp.readdir(srcDir);
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  for (const name of names) {
    const s = path.join(srcDir, name);
    const d = path.join(dstDir, name);
    const st = await fsp.lstat(s);
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
      throw new Error(`拒绝复制非常规条目: ${name}`);
    }
    if (st.isDirectory()) {
      await copyDirRegularOnly(s, d);
    } else {
      if (typeof st.nlink === 'number' && st.nlink > 1) {
        throw new Error(`拒绝复制多硬链接文件: ${name}`);
      }
      const fh = await fsp.open(s, openFlags);
      try {
        const fst = await fh.stat();
        if (!fst.isFile() || (typeof fst.nlink === 'number' && fst.nlink > 1)) {
          throw new Error(`拒绝复制非常规句柄: ${name}`);
        }
        const buf = await fh.readFile();
        await fsp.writeFile(d, buf);
      } finally {
        await fh.close().catch(() => {});
      }
    }
  }
}

/**
 * 将 srcDir 原子迁入 skillsBaseDir/<targetId>：
 * - 若存在旧目录（exact 或 case_collision），先同卷 rename 到 .cgui-backup-<existingId>-<rand>；
 * - 优先同卷 rename，遇 EXDEV 时先拷贝至同卷隐藏目录 .cgui-installing-<rand> 再同卷 rename；
 * - 任一步失败原子回滚旧目录，成功后删备份并回报 replacedId（大小写覆盖时用于清理旧键）。
 */
export async function installDirectoryAtomically(srcDir, skillsBaseDir, targetId, {
  overwrite = false,
  renameImpl = fsp.rename,
  platform = process.platform,
} = {}) {
  await fsp.mkdir(skillsBaseDir, { recursive: true });
  const conflict = await findActiveSkillConflict(skillsBaseDir, targetId);
  if (conflict && !overwrite) {
    throw new SkillServiceError('SKILL_NAME_CONFLICT', 409, '本机已存在同名技能，请确认是否覆盖', {
      conflicts: [{
        id: targetId,
        targetId,
        existingId: conflict.existingId,
        reason: conflict.reason,
      }],
    });
  }

  const rand = crypto.randomBytes(6).toString('hex');
  const destPath = path.join(skillsBaseDir, targetId);
  let backupPath = null;
  let existingPath = null;
  let crossVolTmp = null;

  if (conflict) {
    existingPath = path.join(skillsBaseDir, conflict.existingId);
    backupPath = path.join(skillsBaseDir, `.cgui-backup-${conflict.existingId}-${rand}`);
    await renameWithWinRetry(existingPath, backupPath, { renameImpl, platform });
  }

  try {
    try {
      await renameWithWinRetry(srcDir, destPath, { renameImpl, platform });
    } catch (err) {
      if (err?.code !== 'EXDEV') throw err;
      // 跨卷：先完整拷贝至同卷隐藏目录，再同卷原子 rename（CLI 与列表忽略 '.' 开头目录）
      crossVolTmp = path.join(skillsBaseDir, `.cgui-installing-${rand}`);
      await copyDirRegularOnly(srcDir, crossVolTmp);
      await renameWithWinRetry(crossVolTmp, destPath, { renameImpl, platform });
      crossVolTmp = null;
      await fsp.rm(srcDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    if (crossVolTmp) {
      await fsp.rm(crossVolTmp, { recursive: true, force: true }).catch(() => {});
    }
    if (backupPath && existingPath) {
      await renameWithWinRetry(backupPath, existingPath, { renameImpl, platform }).catch(() => {});
    }
    throw err;
  }

  if (backupPath) {
    await fsp.rm(backupPath, { recursive: true, force: true }).catch(() => {});
  }

  return {
    overwritten: Boolean(conflict),
    replacedId: conflict && conflict.existingId !== targetId ? conflict.existingId : null,
  };
}

// ── 启动清理与关机清理 ───────────────────────────────────────────────────────────
export async function sweepSkillStageOnBoot() {
  // 1. 清空暂存根目录与旧版导入临时目录
  await fsp.rm(getStageRootDir(), { recursive: true, force: true }).catch(() => {});
  await fsp.rm(getLegacyImportTmpDir(), { recursive: true, force: true }).catch(() => {});

  // 2. 清扫 ~/.claude/skills/ 下残留孤儿目录
  const skillsDir = getSkillsDir();
  let entries;
  try {
    entries = await fsp.readdir(skillsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const abs = path.join(skillsDir, e.name);
    if (e.name.startsWith('.cgui-installing-')) {
      await fsp.rm(abs, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const m = e.name.match(/^\.cgui-backup-(.+)-[0-9a-f]{12}$/);
    if (m) {
      const targetId = m[1];
      if (!isValidSkillId(targetId)) {
        console.warn(`[skills] 跳过命名异常的备份目录 ${e.name}`);
        continue;
      }
      const targetDir = path.join(skillsDir, targetId);
      let targetIntact = false;
      try {
        const st = await fsp.lstat(targetDir);
        if (st.isDirectory()) {
          const children = await fsp.readdir(targetDir);
          targetIntact = children.length > 0;
        }
      } catch {
        targetIntact = false;
      }
      if (targetIntact) {
        await fsp.rm(abs, { recursive: true, force: true }).catch(() => {});
      } else {
        console.warn(`[skills] 保留异常备份目录 ${e.name}（对应目标 ${targetId} 缺失或不完整）`);
      }
    }
  }
}

// ── 暂存会话内存注册表 ───────────────────────────────────────────────────────────
const stageSessions = new Map(); // stageId -> session

function activeStageCountAndBytes() {
  let count = 0;
  let bytes = 0;
  for (const s of stageSessions.values()) {
    if (s.status === 'STAGED') {
      count += 1;
      bytes += s.totalBytes || 0;
    }
  }
  return { count, bytes };
}

export async function pruneExpiredStages(now = Date.now()) {
  const expiredDirs = [];
  for (const [id, s] of stageSessions.entries()) {
    if (s.committing) continue;
    if (s.expiresAt <= now) {
      if (s.stageDir) expiredDirs.push(s.stageDir);
      stageSessions.delete(id);
    }
  }
  for (const dir of expiredDirs) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function cleanupAllSkillStagesSync() {
  for (const [id, s] of stageSessions.entries()) {
    if (s.stageDir) {
      try { fs.rmSync(s.stageDir, { recursive: true, force: true }); } catch {}
    }
    stageSessions.delete(id);
  }
  try { fs.rmSync(getStageRootDir(), { recursive: true, force: true }); } catch {}
}

export function getStageSessionForTest(stageId) {
  return stageSessions.get(stageId) || null;
}

export async function ensureStageQuota(incomingBytes = 0) {
  await pruneExpiredStages();
  const { count, bytes } = activeStageCountAndBytes();
  if (count >= MAX_ACTIVE_STAGES) {
    throw new SkillServiceError('SKILL_STAGE_LIMIT_EXCEEDED', 429, `未决暂存会话已达上限（最多 ${MAX_ACTIVE_STAGES} 个），请先取消或完成现有任务`);
  }
  if (incomingBytes > MAX_STAGE_BYTES) {
    throw new SkillServiceError('SKILL_ARCHIVE_REJECTED', 422, '单次暂存技能总体积超过 25 MiB 上限', { reason: 'unpacked_too_large' });
  }
  if (bytes + incomingBytes > MAX_TOTAL_STAGE_BYTES) {
    throw new SkillServiceError('SKILL_STAGE_LIMIT_EXCEEDED', 429, '全局暂存空间已满（上限 128 MiB），请先清理未决任务');
  }
}

async function createStageDir(stageId) {
  const root = getStageRootDir();
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const dir = path.join(root, stageId);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function summarizeStageResponse(session) {
  let maxRiskRank = 0;
  const riskOrder = { safe: 0, low: 1, medium: 2, high: 3, critical: 4 };
  const publicItems = session.items.map((it) => {
    const r = riskOrder[it.report.overallRisk] || 0;
    if (r > maxRiskRank) maxRiskRank = r;
    return {
      id: it.id,
      name: it.name,
      description: it.description,
      version: it.version,
      metaMissing: it.metaMissing,
      contentDigest: it.contentDigest,
      conflict: it.conflict,
      conflictWith: it.conflictWith,
      hardBlocked: it.hardBlocked,
      canCommit: it.canCommit,
      requiresCriticalAck: it.requiresCriticalAck,
      report: it.report,
    };
  });
  const overallRisk = ['safe', 'low', 'medium', 'high', 'critical'][maxRiskRank] || 'safe';
  const canCommit = publicItems.some((i) => i.canCommit);

  return {
    ok: true,
    stageId: session.stageId,
    confirmToken: session.confirmToken,
    expiresAt: session.expiresAt,
    sourceType: session.sourceType,
    fakeIpDetected: Boolean(session.fakeIpDetected),
    policy: { criticalBlocked: false },
    overallRisk,
    canCommit,
    items: publicItems,
    failed: session.failed || [],
  };
}

/**
 * 扫描暂存目录中的若干技能子目录并注册暂存会话。
 * stagedSpecs: Array<{ id, dir, preFindings?, sourceMeta? }>
 */
export async function finalizeStagedSession({
  stageId,
  stageDir,
  sourceType,
  fakeIpDetected = false,
  stagedSpecs,
  failed = [],
}) {
  const skillsDir = getSkillsDir();
  const items = [];
  let totalBytes = 0;

  for (const spec of stagedSpecs) {
    const scanRes = await scanSkillDirectory(spec.dir, { preFindings: spec.preFindings || [] });
    const digestRes = await computeSkillDirDigest(spec.dir);
    // 若因目录内软链导致无法算全常规文件摘要，仍以确定性占位哈希记录（该项必已 hardBlocked）
    const contentDigest = digestRes.ok
      ? digestRes.digest
      : crypto.createHash('sha256').update(`blocked:${stageId}:${spec.id}`).digest('hex');
    totalBytes += scanRes.report.stats.totalBytes || 0;

    const md = await readSkillMdNoFollow(spec.dir);
    const fm = parseSkillFrontmatter(md || '');
    const conflict = await findActiveSkillConflict(skillsDir, spec.id);
    const hardBlocked = Boolean(scanRes.hardBlocked);
    const canCommit = !hardBlocked;
    const requiresCriticalAck = !hardBlocked && scanRes.report.overallRisk === 'critical';

    items.push({
      id: spec.id,
      name: fm.name || spec.id,
      description: fm.description || '',
      version: fm.version || null,
      metaMissing: !fm.name,
      contentDigest,
      conflict: Boolean(conflict),
      conflictWith: conflict ? conflict.existingId : null,
      hardBlocked,
      canCommit,
      requiresCriticalAck,
      report: scanRes.report,
      stageSkillDir: spec.dir,
      sourceMeta: spec.sourceMeta || null,
    });
  }

  try {
    await ensureStageQuota(totalBytes);
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const confirmToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const session = {
    stageId,
    confirmToken,
    status: 'STAGED',
    committing: false,
    createdAt: now,
    expiresAt: now + STAGE_TTL_MS,
    sourceType,
    fakeIpDetected: Boolean(fakeIpDetected),
    stageDir,
    totalBytes,
    items,
    failed,
  };
  stageSessions.set(stageId, session);
  return summarizeStageResponse(session);
}

// ── 1. 单文件 inline_md 暂存 ─────────────────────────────────────────────────────
export async function stageInlineMd(id, content) {
  if (!isValidSkillId(id)) {
    throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
  }
  if (typeof content !== 'string' || content.length === 0) {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '缺少技能正文 content');
  }
  const buf = Buffer.from(content, 'utf8');
  if (buf.length > MAX_INLINE_MD_BYTES) {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '单文件 SKILL.md 正文超过 512 KiB 上限');
  }
  await ensureStageQuota(buf.length);
  const stageId = `stg_${crypto.randomBytes(16).toString('hex')}`;
  const stageDir = await createStageDir(stageId);
  try {
    const skillDir = path.join(stageDir, id);
    await fsp.mkdir(skillDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(skillDir, 'SKILL.md'), buf);
    return await finalizeStagedSession({
      stageId,
      stageDir,
      sourceType: 'inline_md',
      stagedSpecs: [{ id, dir: skillDir }],
    });
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ── 2. 压缩包 .zip 暂存 ──────────────────────────────────────────────────────────
export async function stageArchiveBuffer(zipBuf, uploadName = '') {
  await ensureStageQuota(0);
  const parsed = parseSkillZip(zipBuf);
  const packages = extractSkillPackages(parsed.entries, { packageNameHint: uploadName });
  const stageId = `stg_${crypto.randomBytes(16).toString('hex')}`;
  const stageDir = await createStageDir(stageId);
  try {
    const stagedSpecs = [];
    for (const pkg of packages) {
      const skillDir = path.join(stageDir, pkg.id);
      await fsp.mkdir(skillDir, { recursive: true, mode: 0o700 });
      for (const f of pkg.files) {
        const dest = path.join(skillDir, ...f.path.split('/'));
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, f.content);
      }
      stagedSpecs.push({ id: pkg.id, dir: skillDir });
    }
    return await finalizeStagedSession({
      stageId,
      stageDir,
      sourceType: 'archive',
      stagedSpecs,
    });
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ── 3. 开放生态 ~/.agents/skills/<id> 安全复制到暂存 ─────────────────────────────
export async function stageFromAgentsDir(id) {
  if (!isValidSkillId(id)) {
    throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
  }
  await ensureStageQuota(0);
  const agentsRoot = getAgentsSkillsDir();
  const srcRoot = path.join(agentsRoot, id);

  let topSt;
  try {
    topSt = await fsp.lstat(srcRoot);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new SkillServiceError('SKILL_NOT_FOUND', 404, '开放生态目录中未找到该技能');
    }
    throw err;
  }
  // 顶层符号链接一律硬拒不跟随
  if (topSt.isSymbolicLink()) {
    throw new SkillServiceError('SKILL_SYMLINK_ESCAPE', 422, '开放生态技能顶层为符号链接，已拒绝扫描或导入');
  }
  if (!topSt.isDirectory()) {
    throw new SkillServiceError('SKILL_NOT_FOUND', 404, '开放生态目录中未找到该技能目录');
  }

  const stageId = `stg_${crypto.randomBytes(16).toString('hex')}`;
  const stageDir = await createStageDir(stageId);
  const dstRoot = path.join(stageDir, id);
  const preFindings = [];
  let fileCount = 0;
  let totalBytes = 0;
  let limitHit = false;
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);

  async function copySafe(curSrc, curDst, relPrefix, depth) {
    if (depth > MAX_SKILL_DEPTH) {
      if (!limitHit) {
        limitHit = true;
        preFindings.push({
          ruleId: 'struct-limit-exceeded',
          file: relPrefix || '.',
          excerpt: `目录深度超过 ${MAX_SKILL_DEPTH} 层限制`,
          context: 'structure',
        });
      }
      return;
    }
    await fsp.mkdir(curDst, { recursive: true, mode: 0o700 });
    const names = (await fsp.readdir(curSrc)).sort();
    for (const name of names) {
      const s = path.join(curSrc, name);
      const d = path.join(curDst, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try { st = await fsp.lstat(s); } catch { continue; }
      if (st.isSymbolicLink()) {
        preFindings.push({
          ruleId: 'struct-symlink-escape',
          file: rel,
          excerpt: `开放生态技能深层包含符号链接: ${rel}`,
          context: 'structure',
        });
        continue;
      }
      if (st.isDirectory()) {
        await copySafe(s, d, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) {
        preFindings.push({
          ruleId: 'struct-symlink-escape',
          file: rel,
          excerpt: `开放生态技能包含非常规特殊文件: ${rel}`,
          context: 'structure',
        });
        continue;
      }
      if (typeof st.nlink === 'number' && st.nlink > 1) {
        preFindings.push({
          ruleId: 'struct-symlink-escape',
          file: rel,
          excerpt: `文件存在多硬链接 (nlink=${st.nlink}): ${rel}`,
          context: 'structure',
        });
        continue;
      }
      fileCount += 1;
      if (fileCount > MAX_SKILL_FILES) {
        if (!limitHit) {
          limitHit = true;
          preFindings.push({
            ruleId: 'struct-limit-exceeded',
            file: rel,
            excerpt: `单技能文件数超过 ${MAX_SKILL_FILES} 上限`,
            context: 'structure',
          });
        }
        continue;
      }
      if (st.size > MAX_SINGLE_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_UNPACKED_BYTES) {
        if (!limitHit) {
          limitHit = true;
          preFindings.push({
            ruleId: 'struct-limit-exceeded',
            file: rel,
            excerpt: '单文件或总体积超出安全上限',
            context: 'structure',
          });
        }
        continue;
      }
      let fh = null;
      try {
        fh = await fsp.open(s, openFlags);
        const fst = await fh.stat();
        if (!fst.isFile() || (typeof fst.nlink === 'number' && fst.nlink > 1)) {
          preFindings.push({
            ruleId: 'struct-symlink-escape',
            file: rel,
            excerpt: `打开文件时检测到符号链接或硬链接: ${rel}`,
            context: 'structure',
          });
          continue;
        }
        const remain = Math.min(MAX_SINGLE_FILE_BYTES, Math.max(0, MAX_TOTAL_UNPACKED_BYTES - totalBytes));
        const buf = await readFileHandleCapped(fh, remain);
        if (buf === null) {
          if (!limitHit) {
            limitHit = true;
            preFindings.push({
              ruleId: 'struct-limit-exceeded',
              file: rel,
              excerpt: '单文件或总复制体积超过安全上限',
              context: 'structure',
            });
          }
          continue;
        }
        totalBytes += buf.length;
        await fsp.writeFile(d, buf);
      } catch (err) {
        if (err?.code === 'ELOOP') {
          preFindings.push({
            ruleId: 'struct-symlink-escape',
            file: rel,
            excerpt: `打开文件时命中符号链接: ${rel}`,
            context: 'structure',
          });
        }
      } finally {
        if (fh) await fh.close().catch(() => {});
      }
    }
  }

  try {
    await copySafe(srcRoot, dstRoot, '', 0);
    return await finalizeStagedSession({
      stageId,
      stageDir,
      sourceType: 'agents',
      stagedSpecs: [{
        id,
        dir: dstRoot,
        preFindings,
        sourceMeta: { fromAgents: true, agentsId: id },
      }],
    });
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ── 4. 开放生态 ~/.agents/skills/<id> 安全移除（含 Windows 非递归 rmdir 回退 unlink） ──
export async function deleteAgentsSkill(id, {
  platform = process.platform,
  fspImpl = fsp,
  agentsDir = null,
} = {}) {
  if (!isValidSkillId(id)) {
    throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
  }
  const agentsRoot = agentsDir || getAgentsSkillsDir();
  const target = path.join(agentsRoot, id);

  // 将 lstat 与删除放入同一写锁临界区，消除锁外探测到锁内删除之间的 TOCTOU
  return await withSkillsWriteLock(async () => {
    let st;
    try {
      st = await fspImpl.lstat(target);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new SkillServiceError('SKILL_NOT_FOUND', 404, '开放生态目录中未找到该技能');
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      if (platform === 'win32') {
        try {
          await fspImpl.rmdir(target);
        } catch (err) {
          if (err?.code === 'ENOTDIR' || err?.code === 'EINVAL') {
            await fspImpl.unlink(target);
          } else if (err?.code === 'ENOENT') {
            throw new SkillServiceError('SKILL_NOT_FOUND', 404, '开放生态目录中未找到该技能');
          } else {
            throw err;
          }
        }
      } else {
        try {
          await fspImpl.unlink(target);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            throw new SkillServiceError('SKILL_NOT_FOUND', 404, '开放生态目录中未找到该技能');
          }
          throw err;
        }
      }
      invalidateSkillDigestCache();
      return { ok: true, id, unlinkedSymlink: true };
    }

    // 常规目录：realpath + 严格子树校验后递归移除
    const [rootReal, targetReal] = await Promise.all([
      fspImpl.realpath(agentsRoot),
      fspImpl.realpath(target),
    ]);
    if (!isStrictlyInsideDir(rootReal, targetReal, { platform })) {
      throw new SkillServiceError('SKILL_SYMLINK_ESCAPE', 422, '目标路径逃逸出开放生态目录，已拒绝删除');
    }
    await fspImpl.rm(target, { recursive: true, force: true });
    invalidateSkillDigestCache();
    return { ok: true, id, unlinkedSymlink: false };
  });
}

// ── 5. 无检出受控 Git 浅克隆 + ls-tree 全树审计 + cat-file 受控提取 ──────────────
const SAFE_GIT_ENV_KEYS = [
  'PATH', 'Path', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec',
  'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL',
  'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY',
];

export function buildIsolatedGitEnv({ protocol, emptyGitconfig, baseEnv = process.env }) {
  const env = {};
  for (const k of SAFE_GIT_ENV_KEYS) {
    if (typeof baseEnv[k] === 'string' && baseEnv[k]) env[k] = baseEnv[k];
  }
  // Windows 展开普通对象可能使用任意大小写 Path 键，兜底按大小写无关复制并防当前目录劫持裸名 git
  if (!env.PATH && !env.Path) {
    for (const [k, v] of Object.entries(baseEnv || {})) {
      if (k.toLowerCase() === 'path' && typeof v === 'string' && v) {
        env[k] = v;
        break;
      }
    }
  }
  env.NoDefaultCurrentDirectoryInExePath = '1';
  if (protocol === 'ssh' && typeof baseEnv.SSH_AUTH_SOCK === 'string' && baseEnv.SSH_AUTH_SOCK) {
    env.SSH_AUTH_SOCK = baseEnv.SSH_AUTH_SOCK;
  }
  env.GIT_CONFIG_GLOBAL = emptyGitconfig;
  env.GIT_CONFIG_SYSTEM = emptyGitconfig;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_LFS_SKIP_SMUDGE = '1';
  if (protocol === 'ssh') {
    env.GIT_SSH_COMMAND = 'ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ProxyCommand=none -o PermitLocalCommand=no -o ClearAllForwardings=yes -o RequestTTY=no';
  }
  return env;
}

function killChildTreeAsync(pid, env = process.env) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    // 红线：Windows 在线请求路径超时杀进程树严禁同步 execFileSync('taskkill')，走异步 spawn 并吞掉 error 防进程崩
    try {
      const child = spawn(taskkillExePath(env), ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref?.();
    } catch {}
    return null;
  }
  // POSIX: runGitProcess 已设 detached:true，先按进程组 -pid 发送 SIGTERM，再兜底 SIGKILL 与子进程树清理
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  const forceTimer = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
  }, 3000);
  forceTimer.unref?.();
  killTreeByPid(pid);
  return forceTimer;
}

/**
 * 构造兼容 undici@7 `options.all` 的 DNS 钉住连接器，消除预检到建连之间的 DNS 重绑定 TOCTOU。
 * - 若传入 pinnedRecords，必先二次执行公网/Clash Fake-IP 全组校验（任一私网立即整组阻断）；
 * - 否则实时调用 lookup 并强制全组校验；绝不对空数组访问 recs[0]。
 */
export function createSkillPinnedDispatcher(allowedHost, {
  pinnedRecords = null,
  lookup = dns.lookup,
  allowClashFakeIp = true,
} = {}) {
  const normAllowed = String(allowedHost || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const validateRecordList = (list) => {
    if (!Array.isArray(list) || list.length === 0) return null;
    const normalized = [];
    for (const r of list) {
      const address = typeof r === 'string' ? r : r?.address;
      if (typeof address !== 'string' || net.isIP(address) === 0) return null;
      normalized.push({ address, family: r?.family === 6 || net.isIP(address) === 6 ? 6 : 4 });
    }
    const allPublic = normalized.every((r) => !isBlockedIp(r.address, { allowClashFakeIp: false }));
    const allFakeIp = allowClashFakeIp && normalized.every((r) => isIpv4In198_18(r.address));
    if (!allPublic && !allFakeIp) return null;
    return normalized;
  };
  const hasExplicitPinned = pinnedRecords !== null && pinnedRecords !== undefined;
  const validPinned = hasExplicitPinned ? validateRecordList(pinnedRecords) : null;

  const pinnedLookup = (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!cleanHost || cleanHost !== normAllowed) {
      cb(new SkillServiceError('SKILL_BLOCKED_HOST', 400, '连接目标主机与已校验域名不匹配，已拦截'));
      return;
    }
    const emit = (recs) => {
      if (!Array.isArray(recs) || recs.length === 0) {
        cb(new SkillServiceError('SKILL_DNS_FAILED', 400, '目标域名解析为空'));
        return;
      }
      if (opts && opts.all === true) {
        cb(null, recs.map((r) => ({ address: r.address, family: r.family })));
      } else {
        cb(null, recs[0].address, recs[0].family);
      }
    };
    if (hasExplicitPinned) {
      if (!validPinned) {
        cb(new SkillServiceError('SKILL_BLOCKED_HOST', 400, '固定连接目标包含非法或非公网地址，已阻断'));
        return;
      }
      emit(validPinned);
      return;
    }
    Promise.resolve()
      .then(() => lookup(cleanHost, { all: true, verbatim: true }))
      .then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          cb(new SkillServiceError('SKILL_DNS_FAILED', 400, '目标域名解析为空'));
          return;
        }
        const checked = validateRecordList(records);
        if (!checked) {
          cb(new SkillServiceError('SKILL_BLOCKED_HOST', 400, '目标域名解析包含非公网地址，已阻断'));
          return;
        }
        emit(checked);
      })
      .catch((err) => {
        cb(err instanceof SkillServiceError ? err : new SkillServiceError('SKILL_DNS_FAILED', 400, '目标域名解析失败'));
      });
  };

  return new UndiciAgent({
    connect: {
      rejectUnauthorized: true,
      lookup: pinnedLookup,
    },
  });
}

async function computeDirSizeBytes(dir) {
  let total = 0;
  async function walk(d) {
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      try {
        const st = await fsp.lstat(p);
        if (st.isDirectory()) await walk(p);
        else if (st.isFile()) total += st.size;
      } catch {}
    }
  }
  await walk(dir);
  return total;
}

function runGitProcess(args, { env, cwd = null, timeoutMs = GIT_CMD_TIMEOUT_MS, watchDir = null, maxWatchBytes = MAX_CLONE_DIR_BYTES, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const safeCwd = cwd || (watchDir && fs.existsSync(watchDir) ? watchDir : os.tmpdir());
    const child = spawn('git', args, {
      cwd: safeCwd,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;
    let sizeExceeded = false;
    const killTimers = [];
    const triggerKill = () => {
      const t = killChildTreeAsync(child.pid, env);
      if (t) killTimers.push(t);
    };

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      for (const kt of killTimers) clearTimeout(kt);
      killTimers.length = 0;
      if (err) reject(err);
      else resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      triggerKill();
    }, timeoutMs);
    timer.unref?.();

    let pollTimer = null;
    if (watchDir) {
      let measuring = false;
      pollTimer = setInterval(async () => {
        if (settled || measuring) return;
        measuring = true;
        try {
          const sz = await computeDirSizeBytes(watchDir).catch(() => 0);
          if (sz > maxWatchBytes) {
            sizeExceeded = true;
            triggerKill();
          }
        } finally {
          measuring = false;
        }
      }, 250);
      pollTimer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen <= MAX_TOTAL_UNPACKED_BYTES + 4 * 1024 * 1024) {
        outChunks.push(chunk);
      } else {
        sizeExceeded = true;
        triggerKill();
      }
    });
    child.stderr.on('data', (chunk) => {
      errLen += chunk.length;
      if (errLen <= 64 * 1024) errChunks.push(chunk);
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (sizeExceeded) {
        return finish(new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '仓库体积超过安全上限，已中止克隆', { reason: 'unpacked_too_large' }));
      }
      if (timedOut) {
        return finish(new SkillServiceError('SKILL_FETCH_TIMEOUT', 504, 'Git 仓库拉取超时，请检查网络后重试'));
      }
      finish(null, {
        code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function mapPluginGitUrlError(err) {
  const codeMap = {
    INVALID_GIT_URL: 'SKILL_INVALID_GIT_URL',
    EMBEDDED_CREDENTIALS: 'SKILL_EMBEDDED_CREDENTIALS',
    BLOCKED_HOST: 'SKILL_BLOCKED_HOST',
    DNS_FAILED: 'SKILL_DNS_FAILED',
  };
  const code = codeMap[err.code] || 'SKILL_INVALID_GIT_URL';
  return new SkillServiceError(code, err.status || 400, err.message);
}

/**
 * 对 HTTPS Git 仓库执行不跟随重定向且钉住已校验 DNS IP 的协议预检，
 * 阻断 DNS 重绑定 TOCTOU 与 3xx 跳转至内网/非安全地址。
 */
async function preflightHttpsGitNoRedirect(normalizedUrl, {
  host = null,
  pinnedRecords = null,
  lookup = dns.lookup,
  fetchImpl = null,
} = {}) {
  const probeUrl = `${normalizedUrl}/info/refs?service=git-upload-pack`;
  const targetHost = host || (() => {
    try { return new URL(probeUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return ''; }
  })();
  let dispatcher = null;
  let res;
  try {
    if (typeof fetchImpl === 'function') {
      res = await fetchImpl(probeUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'git/2.40 (cc-gui-skills)' },
        signal: AbortSignal.timeout(8000),
      });
    } else {
      dispatcher = createSkillPinnedDispatcher(targetHost, { pinnedRecords, lookup });
      res = await undiciFetch(probeUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'git/2.40 (cc-gui-skills)' },
        signal: AbortSignal.timeout(8000),
        dispatcher,
      });
    }
  } catch (err) {
    if (err instanceof SkillServiceError) throw err;
    if (err?.cause instanceof SkillServiceError) throw err.cause;
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new SkillServiceError('SKILL_FETCH_TIMEOUT', 504, '连接 Git 仓库超时');
    }
    throw new SkillServiceError('SKILL_FETCH_FAILED', 502, '无法连接目标 Git 仓库');
  } finally {
    if (res) {
      try { await res.body?.cancel?.(); } catch {}
    }
    if (dispatcher) {
      await dispatcher.close().catch(() => {});
    }
  }

  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location') || '';
    try {
      const target = new URL(loc, probeUrl);
      const redirHost = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (target.protocol !== 'https:' || redirHost === 'localhost' || redirHost.endsWith('.local') || isBlockedIp(redirHost)) {
        throw new SkillServiceError('SKILL_BLOCKED_HOST', 400, '目标仓库返回了指向本机、内网或非 HTTPS 地址的重定向，已拒绝');
      }
    } catch (e) {
      if (e instanceof SkillServiceError) throw e;
    }
    throw new SkillServiceError('SKILL_FETCH_FAILED', 502, '目标仓库返回重定向，安全策略禁止自动跟随重定向');
  }
}

export function parseGitLsTreeOutput(buf) {
  const records = buf.toString('utf8').split('\0').filter(Boolean);
  if (records.length > MAX_GIT_TREE_ENTRIES) {
    throw new SkillArchiveError(
      'SKILL_ARCHIVE_REJECTED',
      422,
      `Git 仓库条目总数超过安全上限（最多 ${MAX_GIT_TREE_ENTRIES} 条）`,
      { reason: 'entries_exceeded' },
    );
  }
  const out = [];
  for (const rec of records) {
    const tabIdx = rec.indexOf('\t');
    if (tabIdx === -1) continue;
    const header = rec.slice(0, tabIdx).trim();
    const filePath = rec.slice(tabIdx + 1);
    const parts = header.split(/\s+/);
    if (parts.length < 4) continue;
    const [mode, type, oid, rawSize] = parts;
    const size = rawSize === '-' ? 0 : Number(rawSize);
    if (mode === '120000') {
      out.push({ path: filePath, mode, type, oid, size: 0, specialKind: 'symlink' });
      continue;
    }
    if (mode === '160000' || type === 'commit') {
      out.push({ path: filePath, mode, type, oid, size: 0, specialKind: 'submodule' });
      continue;
    }
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) continue;
    if (!OID_RE.test(oid) || !Number.isFinite(size) || size < 0) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, 'Git 树对象包含异常元数据', { reason: 'invalid_filename' });
    }
    out.push({ path: filePath, mode, type, oid, size });
  }
  return out;
}

async function readGitBlobsBatch(cloneDir, oids, env) {
  if (!oids.length) return new Map();
  for (const oid of oids) {
    if (!OID_RE.test(oid)) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, '非法 Git 对象哈希', { reason: 'invalid_filename' });
    }
  }
  const input = `${oids.join('\n')}\n`;
  const res = await runGitProcess(['-C', cloneDir, 'cat-file', '--batch'], {
    env,
    timeoutMs: GIT_CMD_TIMEOUT_MS,
    input,
  });
  if (res.code !== 0) {
    throw new SkillServiceError('SKILL_FETCH_FAILED', 502, '读取 Git 仓库对象失败');
  }
  const buf = res.stdout;
  const map = new Map();
  let offset = 0;
  for (const expectedOid of oids) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) throw new SkillServiceError('SKILL_FETCH_FAILED', 502, '解析 Git 对象流失败');
    const hdr = buf.subarray(offset, nl).toString('utf8').trim();
    offset = nl + 1;
    const [oid, type, sizeStr] = hdr.split(' ');
    if (oid !== expectedOid || type !== 'blob') {
      throw new SkillServiceError('SKILL_FETCH_FAILED', 502, 'Git 对象流类型异常');
    }
    const sz = Number(sizeStr);
    if (!Number.isSafeInteger(sz) || sz < 0 || sz > MAX_SINGLE_FILE_BYTES || offset + sz > buf.length) {
      throw new SkillArchiveError('SKILL_ARCHIVE_REJECTED', 422, 'Git 对象体积超限', { reason: 'unpacked_too_large' });
    }
    map.set(oid, Buffer.from(buf.subarray(offset, offset + sz)));
    offset += sz;
    if (offset < buf.length && buf[offset] === 0x0a) offset += 1;
  }
  return map;
}

export async function stageFromGitUrl(rawUrl, idsFilter = null, { lookup } = {}) {
  let parsed;
  try {
    parsed = await assertSafePluginGitUrl(rawUrl, lookup ? { lookup } : {});
  } catch (err) {
    if (err instanceof PluginGitUrlError) throw mapPluginGitUrlError(err);
    throw new SkillServiceError('SKILL_INVALID_GIT_URL', 400, 'Git 仓库地址校验失败');
  }
  if (parsed.ref && parsed.ref.startsWith('-')) {
    throw new SkillServiceError('SKILL_INVALID_GIT_URL', 400, '引用名 (#ref) 不能以 - 开头');
  }
  if (parsed.protocol === 'https' && parsed.port !== null && parsed.port !== 443) {
    throw new SkillServiceError('SKILL_INVALID_GIT_URL', 400, 'HTTPS Git 仓库仅允许标准 443 端口');
  }
  if (idsFilter !== null && idsFilter !== undefined) {
    if (!Array.isArray(idsFilter)) {
      throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'ids 必须是字符串数组');
    }
    for (const rawId of idsFilter) {
      if (!isValidSkillId(rawId)) {
        throw new SkillServiceError('SKILL_INVALID_ID', 400, '包含非法技能 ID');
      }
    }
  }

  await ensureStageQuota(0);

  if (parsed.protocol === 'https') {
    await preflightHttpsGitNoRedirect(parsed.normalizedUrl, {
      host: parsed.host,
      pinnedRecords: parsed.resolvedRecords,
      lookup,
    });
  }

  const stageId = `stg_${crypto.randomBytes(16).toString('hex')}`;
  const stageDir = await createStageDir(stageId);
  const cloneDir = path.join(stageDir, `_clone_${stageId}`);
  const emptyDir = path.join(stageDir, '_empty_tpl');
  const emptyHooks = path.join(stageDir, '_empty_hooks');
  const emptyGitconfig = path.join(stageDir, '_empty_gitconfig');

  try {
    await fsp.mkdir(emptyDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(emptyHooks, { recursive: true, mode: 0o700 });
    await fsp.writeFile(emptyGitconfig, '', { mode: 0o600 });

    const env = buildIsolatedGitEnv({ protocol: parsed.protocol, emptyGitconfig });
    const proto = parsed.protocol === 'ssh' ? 'ssh' : 'https';
    const cloneArgs = [
      'clone', '--depth', '1', '--single-branch', '--no-checkout',
      `--template=${emptyDir}`,
      '-c', 'protocol.allow=never',
      '-c', `protocol.${proto}.allow=always`,
      '-c', 'http.followRedirects=false',
      '-c', `core.hooksPath=${emptyHooks}`,
      '-c', 'core.symlinks=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false',
      '-c', 'credential.helper=',
      '-c', 'filter.lfs.smudge=',
      '-c', 'filter.lfs.process=',
      '--no-recurse-submodules',
    ];
    if (parsed.ref) cloneArgs.push('--branch', parsed.ref);
    cloneArgs.push('--', parsed.normalizedUrl, cloneDir);

    const cloneRes = await runGitProcess(cloneArgs, {
      env,
      timeoutMs: GIT_CLONE_TIMEOUT_MS,
      watchDir: cloneDir,
      maxWatchBytes: MAX_CLONE_DIR_BYTES,
    });
    if (cloneRes.code !== 0) {
      throw new SkillServiceError('SKILL_FETCH_FAILED', 502, `Git 克隆失败：${sanitizePublicErrorMessage(cloneRes.stderr, '请检查仓库地址与网络', 160)}`);
    }

    // 全程不执行 git checkout：静态 ls-tree 审计全树
    const treeRes = await runGitProcess(['-C', cloneDir, 'ls-tree', '-r', '-l', '-z', 'HEAD'], {
      env,
      timeoutMs: GIT_CMD_TIMEOUT_MS,
    });
    if (treeRes.code !== 0 || !treeRes.stdout.length) {
      throw new SkillArchiveError('SKILL_EMPTY_PACKAGE', 422, 'Git 仓库为空或不包含可读取的提交树');
    }

    const entries = parseGitLsTreeOutput(treeRes.stdout);
    if (!entries.length) {
      throw new SkillArchiveError('SKILL_EMPTY_PACKAGE', 422, 'Git 仓库未发现任何文件');
    }

    const repoName = parsed.repoPath.split('/').pop().replace(/\.git$/i, '');
    const packages = extractSkillPackages(entries, { packageNameHint: repoName });
    const wanted = Array.isArray(idsFilter) && idsFilter.length ? new Set(idsFilter) : null;
    const selectedPkgs = wanted ? packages.filter((p) => wanted.has(p.id)) : packages;
    if (!selectedPkgs.length) {
      throw new SkillArchiveError('SKILL_EMPTY_PACKAGE', 422, '仓库中未匹配到指定技能');
    }

    // 仅批量提取通过校验的普通 blob
    const uniqueOids = [...new Set(selectedPkgs.flatMap((p) => p.files.map((f) => f.oid)))];
    const blobMap = await readGitBlobsBatch(cloneDir, uniqueOids, env);

    const stagedSpecs = [];
    for (const pkg of selectedPkgs) {
      const skillDir = path.join(stageDir, pkg.id);
      await fsp.mkdir(skillDir, { recursive: true, mode: 0o700 });
      for (const f of pkg.files) {
        const content = blobMap.get(f.oid);
        if (!content) throw new SkillServiceError('SKILL_FETCH_FAILED', 502, '提取仓库文件内容失败');
        const dest = path.join(skillDir, ...f.path.split('/'));
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, content);
      }
      const preFindings = pkg.specialEntries.map((sp) => ({
        ruleId: 'struct-symlink-escape',
        file: sp.path,
        excerpt: sp.specialKind === 'submodule'
          ? `Git 仓库技能内包含子模块引用 (160000): ${sp.path}`
          : `Git 仓库技能内包含符号链接 (120000): ${sp.path}`,
        context: 'structure',
      }));
      stagedSpecs.push({
        id: pkg.id,
        dir: skillDir,
        preFindings,
        sourceMeta: { gitUrl: parsed.canonicalSpec },
      });
    }

    // 扫描前立即清理克隆目录与辅助目录
    await fsp.rm(cloneDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(emptyDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(emptyHooks, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(emptyGitconfig, { force: true }).catch(() => {});

    return await finalizeStagedSession({
      stageId,
      stageDir,
      sourceType: 'git',
      fakeIpDetected: parsed.fakeIpDetected,
      stagedSpecs,
    });
  } catch (err) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ── 6. 取消暂存与并发保护 ────────────────────────────────────────────────────────
export async function deleteStageSession(stageId) {
  if (typeof stageId !== 'string' || !STAGE_ID_RE.test(stageId)) {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '非法暂存会话标识');
  }
  await pruneExpiredStages();
  const session = stageSessions.get(stageId);
  if (!session) {
    return { ok: true, stageId, cleaned: false };
  }
  if (session.committing) {
    throw new SkillServiceError('SKILL_STAGE_COMMITTING', 409, '该暂存任务正在提交安装，请稍候');
  }
  if (session.status !== 'STAGED') {
    stageSessions.delete(stageId);
    return { ok: true, stageId, cleaned: false };
  }
  const dir = session.stageDir;
  stageSessions.delete(stageId);
  if (dir) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return { ok: true, stageId, cleaned: true };
}

// ── 7. 提交安装（零 await 同步并发保护 + 风控门禁 + 冲突检查 + TOCTOU 复核 + 原子迁入） ──
function verifyTokenConstantTime(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (!HEX64_RE.test(expected) || !HEX64_RE.test(actual)) return false;
  const bufA = Buffer.from(expected, 'utf8');
  const bufB = Buffer.from(actual, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function commitStageSession(body, { renameImpl = fsp.rename } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '请求体必须是 JSON 对象');
  }
  const stageId = typeof body.stageId === 'string' ? body.stageId.trim() : '';
  const confirmToken = typeof body.confirmToken === 'string' ? body.confirmToken.trim() : '';
  if (!stageId || !confirmToken) {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '缺少 stageId 或 confirmToken');
  }

  // 先在同步段直接查找并检查并发锁（零 await 前检查！）
  const session = stageSessions.get(stageId);
  if (!session) {
    throw new SkillServiceError('SKILL_STAGE_NOT_FOUND', 404, '暂存会话不存在或已过期清理');
  }
  if (session.committing) {
    throw new SkillServiceError('SKILL_STAGE_COMMITTING', 409, '该暂存任务正在提交安装，请稍候');
  }
  if (session.status === 'CONSUMED') {
    throw new SkillServiceError('SKILL_STAGE_CONSUMED', 409, '该确认票据已被使用，请重新执行安全体检');
  }
  if (session.status === 'TAMPERED_DESTROYED') {
    throw new SkillServiceError('SKILL_STAGE_TAMPERED', 409, '暂存内容曾检测到异常变动并已销毁，请重新体检');
  }
  if (session.expiresAt <= Date.now()) {
    const expiredDir = session.stageDir;
    stageSessions.delete(stageId);
    if (expiredDir) await fsp.rm(expiredDir, { recursive: true, force: true }).catch(() => {});
    throw new SkillServiceError('SKILL_STAGE_NOT_FOUND', 404, '暂存会话已过期，请重新执行安全体检');
  }
  if (!verifyTokenConstantTime(session.confirmToken, confirmToken)) {
    throw new SkillServiceError('SKILL_INVALID_CONFIRM_TOKEN', 403, '暂存确认票据无效');
  }

  // 立即同步置位 committing，确保后续并发重入必被 409 挡回，且只有首次获取者才在 finally 复位
  let acquiredCommit = false;
  session.committing = true;
  acquiredCommit = true;

  try {
    const byId = new Map(session.items.map((it) => [it.id, it]));
    let selectedItems;
    if (body.selectedIds !== undefined) {
      if (!Array.isArray(body.selectedIds) || body.selectedIds.length === 0) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'selectedIds 必须是非空技能标识数组');
      }
      const seen = new Set();
      selectedItems = [];
      for (const rawId of body.selectedIds) {
        if (typeof rawId !== 'string' || seen.has(rawId) || !byId.has(rawId)) {
          throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'selectedIds 包含重复项或不属于本次暂存会话的标识');
        }
        seen.add(rawId);
        selectedItems.push(byId.get(rawId));
      }
    } else {
      selectedItems = [...session.items];
    }

    // 校验 renameMap 及批内跨平台大小写互撞
    const renameMap = body.renameMap;
    if (renameMap !== undefined && (renameMap === null || typeof renameMap !== 'object' || Array.isArray(renameMap))) {
      throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'renameMap 必须是对象');
    }
    const targetPlan = [];
    const batchLowerTargets = new Set();
    for (const item of selectedItems) {
      let targetId = item.id;
      if (renameMap && Object.prototype.hasOwnProperty.call(renameMap, item.id)) {
        const candidate = renameMap[item.id];
        if (!isValidSkillId(candidate)) {
          throw new SkillServiceError('SKILL_INVALID_ID', 400, '重命名目标技能 ID 不合法');
        }
        targetId = candidate;
      }
      const lower = targetId.toLowerCase();
      if (batchLowerTargets.has(lower)) {
        throw new SkillServiceError('SKILL_INVALID_INPUT', 400, '同一批次中存在冲突或大小写碰撞的目标技能名称');
      }
      batchLowerTargets.add(lower);
      targetPlan.push({
        item,
        sourceId: item.id,
        targetId,
        isRenamed: targetId.toLowerCase() !== item.id.toLowerCase(),
      });
    }

    // 风控门禁（仅针对选中子集；前置拒绝均保持 STAGED 不消费票据）
    const overwrite = body.overwrite === true;
    const acknowledgedHighRisk = body.acknowledgedHighRisk === true;
    const acknowledgeCritical = body.acknowledgeCritical === true;

    for (const { item } of targetPlan) {
      if (item.hardBlocked) {
        throw new SkillServiceError('SKILL_CRITICAL_BLOCKED', 403, '所选技能包含不可绕过的结构安全阻断项，禁止安装');
      }
    }
    for (const { item } of targetPlan) {
      if (item.requiresCriticalAck && !acknowledgeCritical) {
        throw new SkillServiceError('SKILL_CRITICAL_BLOCKED', 403, '所选技能包含极高危风险，须勾选二次知情确认后方可继续安装');
      }
    }
    for (const { item } of targetPlan) {
      if (item.report.overallRisk === 'high' && !acknowledgedHighRisk && !acknowledgeCritical) {
        throw new SkillServiceError('SKILL_RISK_ACK_REQUIRED', 400, '所选技能包含高风险告警，须显式确认后方可安装');
      }
    }

    // 落盘临界区持进程级共享写锁
    return await withSkillsWriteLock(async () => {
      const skillsDir = getSkillsDir();
      await fsp.mkdir(skillsDir, { recursive: true });

      // 1. 复核活跃目录冲突（冲突且未覆盖返 409 且不消费票据；
      //    经 renameMap 改名的新目标 ID 若撞上本机其他无关技能，即使 overwrite:true 也一律 409 拒绝覆盖）
      const conflicts = [];
      for (const { sourceId, targetId, isRenamed } of targetPlan) {
        const hit = await findActiveSkillConflict(skillsDir, targetId);
        if (hit && (isRenamed || !overwrite)) {
          conflicts.push({
            id: sourceId,
            targetId,
            existingId: hit.existingId,
            reason: isRenamed ? 'rename_target_exists' : hit.reason,
          });
        }
      }
      if (conflicts.length > 0) {
        throw new SkillServiceError(
          'SKILL_NAME_CONFLICT',
          409,
          conflicts.some((c) => c.reason === 'rename_target_exists')
            ? '重命名后的目标技能 ID 已存在，请更换其他名称'
            : '本机已存在同名技能，请确认覆盖或重命名',
          { conflicts },
        );
      }

      // 2. TOCTOU 完整性复核：逐项重算暂存目录全常规文件 sha256
      for (const { item } of targetPlan) {
        const recheck = await computeSkillDirDigest(item.stageSkillDir);
        if (!recheck.ok || recheck.digest !== item.contentDigest) {
          session.status = 'TAMPERED_DESTROYED';
          session.items = [];
          session.failed = [];
          session.totalBytes = 0;
          const dir = session.stageDir;
          session.stageDir = null;
          if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
          throw new SkillServiceError('SKILL_STAGE_TAMPERED', 409, '暂存文件完整性复核不通过，疑似被篡改，已销毁暂存目录');
        }
      }

      // 3. 进入磁盘迁入阶段（无论全成或部分失败，均消费票据并清理暂存目录）
      const imported = [];
      const installedIds = [];
      const installed = [];
      const badMeta = [];
      const failed = [];
      const sourcesPatch = Object.create(null);
      const auditsPatch = Object.create(null);
      const obsoleteKeys = [];

      for (const { item, sourceId, targetId, isRenamed } of targetPlan) {
        try {
          const moveRes = await installDirectoryAtomically(item.stageSkillDir, skillsDir, targetId, {
            overwrite: overwrite && !isRenamed,
            renameImpl,
          });
          imported.push(sourceId);
          installedIds.push(targetId);
          installed.push({
            sourceId,
            targetId,
            overwritten: moveRes.overwritten,
          });
          if (moveRes.replacedId) obsoleteKeys.push(moveRes.replacedId);
          if (item.metaMissing) badMeta.push(targetId);

          if (item.sourceMeta && item.sourceMeta.repo) {
            sourcesPatch[targetId] = {
              repo: item.sourceMeta.repo,
              branch: item.sourceMeta.branch || '',
              root: typeof item.sourceMeta.root === 'string' ? item.sourceMeta.root : '',
              host: item.sourceMeta.host || 'github',
              sha: item.sourceMeta.sha || null,
              remoteSkillId: item.sourceMeta.remoteSkillId || sourceId,
            };
          } else if (item.sourceMeta && item.sourceMeta.fromAgents) {
            sourcesPatch[targetId] = {
              fromAgents: true,
              agentsId: item.sourceMeta.agentsId || sourceId,
            };
          }

          auditsPatch[targetId] = {
            overallRisk: item.report.overallRisk,
            riskScore: item.report.riskScore,
            findingsCount: item.report.totalFindingsCount,
            scannedAt: item.report.scannedAt,
            contentDigest: item.contentDigest,
          };
        } catch (err) {
          failed.push({ id: sourceId, error: sanitizePublicErrorMessage(err?.message, '安装失败', 160) });
        }
      }

      if (Object.keys(sourcesPatch).length || obsoleteKeys.length) {
        await mergeSkillSourcesUnlocked(sourcesPatch, obsoleteKeys).catch(() => {});
      }
      if (Object.keys(auditsPatch).length || obsoleteKeys.length) {
        await mergeSkillAuditsUnlocked(auditsPatch, obsoleteKeys).catch(() => {});
      }

      session.status = 'CONSUMED';
      session.items = [];
      session.failed = [];
      session.totalBytes = 0;
      const dir = session.stageDir;
      session.stageDir = null;
      if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      invalidateSkillDigestCache();

      return {
        ok: true,
        imported,
        installedIds,
        installed,
        badMeta,
        failed,
      };
    });
  } finally {
    if (acquiredCommit) session.committing = false;
  }
}

// ── 8. 已安装与开放生态技能只读一键复检（单条 + 批量不因软链中断） ────────────────
export async function auditInstalledSkills({ scope = 'claude', id = null, all = false } = {}) {
  if (scope !== 'claude' && scope !== 'agents') {
    throw new SkillServiceError('SKILL_INVALID_INPUT', 400, 'scope 只能为 claude 或 agents');
  }
  const baseDir = scope === 'agents' ? getAgentsSkillsDir() : getSkillsDir();

  if (all === true) {
    let entries = [];
    try {
      entries = await fsp.readdir(baseDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const candidates = entries
      .filter((e) => !e.name.startsWith('.') && !e.name.startsWith('_') && isValidSkillId(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    const results = [];
    const summary = { safe: 0, low: 0, medium: 0, high: 0, critical: 0 };
    const auditsPatch = Object.create(null);

    for (const entry of candidates) {
      const target = path.join(baseDir, entry.name);
      let st;
      try { st = await fsp.lstat(target); } catch { continue; }

      if (st.isSymbolicLink()) {
        // 批量复检遇顶层符号链接绝不跟随、不中断整批，直接以纯内存记录 struct-symlink-escape
        const symOnly = scanSkillFiles([], {
          preFindings: [{
            ruleId: 'struct-symlink-escape',
            file: entry.name,
            excerpt: `技能目录顶层为符号链接（拒绝跟随）: ${entry.name}`,
            context: 'structure',
          }],
        });
        const digest = crypto.createHash('sha256').update(`symlink:${entry.name}`).digest('hex');
        results.push({ id: entry.name, contentDigest: digest, report: symOnly.report });
        summary.critical += 1;
        if (scope === 'claude') {
          auditsPatch[entry.name] = {
            overallRisk: 'critical',
            riskScore: symOnly.report.riskScore,
            findingsCount: symOnly.report.totalFindingsCount,
            scannedAt: symOnly.report.scannedAt,
            contentDigest: digest,
          };
        }
        continue;
      }

      if (!st.isDirectory()) continue;
      // 仅对含 SKILL.md 的技能目录执行复检
      const hasMd = (await readSkillMdNoFollow(target)) !== null;
      if (!hasMd) continue;

      const scanRes = await scanSkillDirectory(target);
      const digestRes = await computeSkillDirDigest(target);
      const contentDigest = digestRes.ok
        ? digestRes.digest
        : crypto.createHash('sha256').update(`nonreg:${entry.name}:${scanRes.report.scannedAt}`).digest('hex');
      results.push({ id: entry.name, contentDigest, report: scanRes.report });
      if (summary[scanRes.report.overallRisk] !== undefined) {
        summary[scanRes.report.overallRisk] += 1;
      }
      if (scope === 'claude') {
        auditsPatch[entry.name] = {
          overallRisk: scanRes.report.overallRisk,
          riskScore: scanRes.report.riskScore,
          findingsCount: scanRes.report.totalFindingsCount,
          scannedAt: scanRes.report.scannedAt,
          contentDigest,
        };
      }
    }

    if (scope === 'claude' && Object.keys(auditsPatch).length) {
      await withSkillsWriteLock(async () => {
        await mergeSkillAuditsUnlocked(auditsPatch);
        invalidateSkillDigestCache();
      });
    }

    return {
      ok: true,
      scope,
      auditedCount: results.length,
      summary,
      results,
    };
  }

  // 单条指定 ID 复检
  if (!isValidSkillId(id)) {
    throw new SkillServiceError('SKILL_INVALID_ID', 400, '技能 ID 不符合合法标识符规范');
  }
  const target = path.join(baseDir, id);
  let st;
  try {
    st = await fsp.lstat(target);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new SkillServiceError('SKILL_NOT_FOUND', 404, '未找到指定的技能目录');
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new SkillServiceError('SKILL_SYMLINK_ESCAPE', 422, '目标技能目录顶层为符号链接，已拒绝扫描');
  }
  if (!st.isDirectory()) {
    throw new SkillServiceError('SKILL_NOT_FOUND', 404, '未找到指定的技能目录');
  }

  const scanRes = await scanSkillDirectory(target);
  const digestRes = await computeSkillDirDigest(target);
  const contentDigest = digestRes.ok
    ? digestRes.digest
    : crypto.createHash('sha256').update(`nonreg:${id}:${scanRes.report.scannedAt}`).digest('hex');

  if (scope === 'claude') {
    await withSkillsWriteLock(async () => {
      await mergeSkillAuditsUnlocked({
        [id]: {
          overallRisk: scanRes.report.overallRisk,
          riskScore: scanRes.report.riskScore,
          findingsCount: scanRes.report.totalFindingsCount,
          scannedAt: scanRes.report.scannedAt,
          contentDigest,
        },
      });
      invalidateSkillDigestCache();
    });
  }

  const summary = { safe: 0, low: 0, medium: 0, high: 0, critical: 0 };
  if (summary[scanRes.report.overallRisk] !== undefined) {
    summary[scanRes.report.overallRisk] = 1;
  }
  return {
    ok: true,
    scope,
    auditedCount: 1,
    summary,
    results: [{ id, contentDigest, report: scanRes.report }],
  };
}
