// r228(方案 1.5、1.6、1.7、1.12;接口 3.2.2、3.2.3、3.2.5):命令行原生文件备份的读取规则、检查点列表、单文件写回与删除、
// 删会话时连带删原生备份目录。读取规则由 .devflow/r228-spike/spike/rule.mjs 定型(E9:与整轮还原逐字节对照 18/18),只读两类行:
// - file-history-snapshot:snapshot.messageId(没有时取行上的 messageId)→ trackedFileBackups(被追踪路径 → 登记);
//   同编号的多行(旧版命令行用 isSnapshotUpdate:true 记本轮新追踪的文件)合并进同一份登记。
// - file-history-delta:按 snapshotMessageId 把 trackingPath → backup 并进那条提问的登记(本轮首次追踪的文件)。
// 登记 = { backupFileName: string | null, version, realParentDir };backupFileName 为 null = 那一轮之前文件不存在(恢复 = 删除)。
// 备份内容是 <配置目录>/file-history/<会话编号>/<backupFileName> 的整份字节;trackingPath 是相对会话工作目录的路径(工作目录外的
// 文件为绝对路径)。会话工作目录 = 第一条带 cwd 的记录的 cwd(session-reader.js 的 cwdFromHead,即启动目录):模型中途 cd 之后
// 记录里的 cwd 会变,登记的基准不变。每条登记还带 realParentDir(备份时所在目录的真实路径)。
// 本模块不读会话记录文件(调用方传入按分支读取那一遍解析好的记录,方案 1.12),不写日志(新日志的约束见方案 R12,由接口层记)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isSessionIdShape, cwdFromHead } from './session-reader.js';
import { liveRegistration } from './cli-session-registry.js';
import { isPromptLine } from '../utils/session-branch.js';
import { isRefId } from '../utils/message-anchor.js';
import { isWindowsNetworkPath } from '../utils/safe-path.js';

export const FILE_CHECKPOINTS_MAX = 100; // 命令行只保留最近 100 个快照(E14cap)
const LABEL_MAX = 80;
// 命令行的备份文件名:16 位十六进制 + @v + 版本号(方案 R4)
export const BACKUP_NAME_RE = /^[0-9a-f]{16}@v[0-9]+$/;

export const FILE_BACKUP_MISSING = Object.freeze({ ok: false, status: 404, code: 'FILE_BACKUP_MISSING', error: '这一轮没有这个文件的备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮，或备份已被清理），无法单独恢复' });
export const FILE_OUTSIDE_WORKSPACE = Object.freeze({ ok: false, status: 403, code: 'FILE_RESTORE_REJECTED', error: '这个文件在工作区外，不能单独恢复' });
export const FILE_NOT_REGULAR = Object.freeze({ ok: false, status: 403, code: 'FILE_RESTORE_REJECTED', error: '这个文件是链接或不是普通文件，不能单独恢复' });
export const FILE_DIR_CHANGED = Object.freeze({ ok: false, status: 403, code: 'FILE_RESTORE_REJECTED', error: '这个文件所在的目录已变，不能单独恢复' });

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const caseFolds = (platform) => platform === 'darwin' || platform === 'win32';
const fold = (p, platform) => (caseFolds(platform) ? p.toLowerCase() : p);

// 合格的登记:backupFileName 是字符串或 null;realParentDir 只认非空字符串
function entryOf(b) {
  if (!isObj(b) || (b.backupFileName !== null && typeof b.backupFileName !== 'string')) return null;
  return {
    backupFileName: b.backupFileName,
    version: Number.isFinite(b.version) ? b.version : null,
    realParentDir: typeof b.realParentDir === 'string' && b.realParentDir ? b.realParentDir : null,
  };
}

/** 会话记录(逐行解析后的对象数组,解析不了的行可为 null)→ Map(提问编号 → Map(trackingPath → 登记))。 */
export function readFileHistory(records) {
  const turns = new Map();
  const put = (id, trackingPath, backup) => {
    const entry = entryOf(backup);
    if (typeof trackingPath !== 'string' || !trackingPath || !entry) return;
    if (!turns.has(id)) turns.set(id, new Map());
    turns.get(id).set(trackingPath, entry);
  };
  for (const r of Array.isArray(records) ? records : []) {
    if (!isObj(r)) continue;
    if (r.type === 'file-history-snapshot' && isObj(r.snapshot)) {
      const id = r.snapshot.messageId || r.messageId;
      if (typeof id !== 'string' || !id) continue;
      if (!turns.has(id)) turns.set(id, new Map());
      for (const [trackingPath, backup] of Object.entries(isObj(r.snapshot.trackedFileBackups) ? r.snapshot.trackedFileBackups : {})) {
        put(id, trackingPath, backup);
      }
    } else if (r.type === 'file-history-delta' && typeof r.snapshotMessageId === 'string' && r.snapshotMessageId) {
      put(r.snapshotMessageId, r.trackingPath, r.backup);
    }
  }
  return turns;
}

// ── 检查点列表(接口 3.2.2、方案 1.6)────────────────────────────────────────────────────────────────
// 提问文字:字符串内容原样;数组内容取 text 块拼接(与 isPromptLine 同一取法)
function promptTextOf(r) {
  const content = r.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => isObj(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

/**
 * viewRecords = 页面读历史那份视图(按当前分支筛选后的记录,branchFilter 的 records;无编号的 file-history 行原样在里面)。
 * 条目 = 视图里的提问行(同一编号出现多次取第一次),且记录里有 messageId 等于其编号的 file-history-snapshot 行;最新在前,最多 limit 条。
 * → [{ messageUuid, ts(毫秒,时间认不出为 null), label(压掉连续空白后的前 80 字) }]。能否还原以预演为准,这里只是候选。
 */
export function listFileCheckpoints(viewRecords, { limit = FILE_CHECKPOINTS_MAX } = {}) {
  const list = Array.isArray(viewRecords) ? viewRecords : [];
  const snapshotIds = new Set();
  for (const r of list) {
    if (!isObj(r) || r.type !== 'file-history-snapshot' || !isObj(r.snapshot)) continue;
    const id = r.snapshot.messageId || r.messageId;
    if (typeof id === 'string' && id) snapshotIds.add(id);
  }
  const prompts = [];
  const seen = new Set();
  for (const r of list) {
    if (!isObj(r) || !isRefId(r.uuid) || seen.has(r.uuid)) continue;
    seen.add(r.uuid);
    if (r.isSidechain === true || !isPromptLine(r) || !snapshotIds.has(r.uuid)) continue;
    const ts = Date.parse(r.timestamp);
    const label = Array.from(promptTextOf(r).replace(/\s+/g, ' ').trim()).slice(0, LABEL_MAX).join('');
    prompts.push({ messageUuid: r.uuid, ts: Number.isFinite(ts) ? ts : null, label });
  }
  return prompts.reverse().slice(0, Math.max(0, limit));
}

// ── 路径比较(方案 1.5)───────────────────────────────────────────────────────────────────────────
// 「所在目录的真实路径 + 文件名」:只解析目录,不解析文件本身(文件是链接时由 lstat 拒绝)。目录不在时取最近一级存在的上级目录的
// 真实路径再接上余下部分。macOS 与 Windows 上比较前转小写,其余平台区分大小写。
async function realPathLoose(p) {
  const abs = path.resolve(p);
  try { return await fs.promises.realpath(abs); } catch {}
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  return path.join(await realPathLoose(parent), path.basename(abs));
}
async function realFileOf(absFile) {
  return path.join(await realPathLoose(path.dirname(absFile)), path.basename(absFile));
}
const insideDir = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// r268 (R228-8): 为续接进程挑出与本轮相对路径备份 realParentDir 全匹配的会话工作目录。
// 按 records 出现顺序去重收集 cwd（首条 cwdFromHead 排最前）；有相对登记且带绝对 realParentDir 时，
// 逐个测试候选目录，取第一个全匹配项；无相对登记时沿用首位候选；全不匹配回 409 FILE_REWIND_CWD_MISMATCH。
export async function selectRewindCwd(records, messageUuid, { platform = process.platform } = {}) {
  const list = Array.isArray(records) ? records : [];
  const candidates = [];
  const seen = new Set();
  for (const r of list) {
    const c = isObj(r) && typeof r.cwd === 'string' ? r.cwd : '';
    if (!c || !path.isAbsolute(c) || isWindowsNetworkPath(c, platform)) continue;
    const key = fold(c, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(c);
  }
  const registration = typeof messageUuid === 'string' && messageUuid ? readFileHistory(list).get(messageUuid) : null;
  const relEntries = [];
  if (registration) {
    for (const [tp, entry] of registration) {
      if (path.isAbsolute(tp)) continue;
      if (typeof entry.realParentDir !== 'string' || !entry.realParentDir) continue;
      if (isWindowsNetworkPath(entry.realParentDir, platform)) {
        return { ok: false, status: 409, code: 'FILE_REWIND_CWD_MISMATCH', error: '工作目录与备份登记对不上' };
      }
      if (!path.isAbsolute(entry.realParentDir)) continue;
      relEntries.push({
        tp,
        expectRaw: fold(path.resolve(entry.realParentDir), platform),
        expectReal: fold(await realPathLoose(entry.realParentDir), platform),
      });
    }
  }
  if (relEntries.length === 0) return { ok: true, cwd: candidates[0] || null };
  for (const cand of candidates) {
    let matched = true;
    for (const item of relEntries) {
      const parent = path.dirname(path.resolve(cand, item.tp));
      if (isWindowsNetworkPath(parent, platform)) { matched = false; break; }
      const got = fold(await realPathLoose(parent), platform);
      if (got !== item.expectReal && got !== item.expectRaw) { matched = false; break; }
    }
    if (matched) return { ok: true, cwd: cand };
  }
  return { ok: false, status: 409, code: 'FILE_REWIND_CWD_MISMATCH', error: '工作目录与备份登记对不上' };
}

// 向上查找包含 .git 的最近目录（git 仓库根）；找不到返回 null。
async function findGitTop(startDir) {
  let cur = startDir;
  while (true) {
    try {
      await fs.promises.lstat(path.join(cur, '.git'));
      return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

// r268 (R228-10): 从 worktree-state 记录收集同仓库下合法的 worktree 根目录（拒绝伪造根/家目录与逃逸路径）。
async function worktreeRootsOf(records, headCwd, sessionId, platform) {
  const list = Array.isArray(records) ? records : [];
  const rawRealHead = await realPathLoose(headCwd);
  const realHead = fold(rawRealHead, platform);
  const gitTop = await findGitTop(rawRealHead);
  const realGitTop = gitTop ? fold(await realPathLoose(gitTop), platform) : null;
  const homeDir = os.homedir();
  const realHome = (typeof homeDir === 'string' && path.isAbsolute(homeDir))
    ? fold(await realPathLoose(homeDir), platform)
    : null;
  const sidLower = typeof sessionId === 'string' ? sessionId.toLowerCase() : '';
  const roots = [];
  const seen = new Set([realHead]);
  for (const r of list) {
    if (!isObj(r) || r.type !== 'worktree-state' || !isObj(r.worktreeSession)) continue;
    const ws = r.worktreeSession;
    if (ws.sessionId !== undefined && ws.sessionId !== null && ws.sessionId !== '') {
      if (typeof ws.sessionId !== 'string' || ws.sessionId.toLowerCase() !== sidLower) continue;
    }
    const wtPath = typeof ws.worktreePath === 'string' ? ws.worktreePath : '';
    const base = (typeof ws.originalCwd === 'string' && ws.originalCwd)
      ? ws.originalCwd
      : (typeof ws.extensionRoot === 'string' ? ws.extensionRoot : '');
    if (!wtPath || !path.isAbsolute(wtPath) || isWindowsNetworkPath(wtPath, platform)) continue;
    if (!base || !path.isAbsolute(base) || isWindowsNetworkPath(base, platform)) continue;
    const rawRealBase = await realPathLoose(base);
    if (path.dirname(rawRealBase) === rawRealBase) continue; // 拒绝文件系统根
    const realBase = fold(rawRealBase, platform);
    if (realHome && (realBase === realHome || insideDir(realBase, realHome))) continue;
    if (realGitTop !== null) {
      if (realBase !== realGitTop) continue;
    } else if (realHead !== realBase && !insideDir(realBase, realHead)) {
      continue;
    }
    if (ws.preEnterOriginalCwd !== undefined && ws.preEnterOriginalCwd !== null && ws.preEnterOriginalCwd !== '') {
      if (typeof ws.preEnterOriginalCwd !== 'string' || !path.isAbsolute(ws.preEnterOriginalCwd) || isWindowsNetworkPath(ws.preEnterOriginalCwd, platform)) continue;
      const realPre = fold(await realPathLoose(ws.preEnterOriginalCwd), platform);
      if (realPre !== realHead && realPre !== realBase && !insideDir(realBase, realPre)) continue;
    }
    const claudeDir = path.join(rawRealBase, '.claude');
    const wtContainerRaw = path.join(claudeDir, 'worktrees');
    let claudeStat;
    let containerStat;
    let wtStat;
    const normalizedWtPath = path.resolve(wtPath); // 剥离尾斜杠，防止 POSIX 下 lstat('/path/symlink/') 解引用软链
    try {
      claudeStat = await fs.promises.lstat(claudeDir);
      containerStat = await fs.promises.lstat(wtContainerRaw);
      wtStat = await fs.promises.lstat(normalizedWtPath);
    } catch {
      continue;
    }
    if (claudeStat.isSymbolicLink() || !claudeStat.isDirectory()) continue;
    if (containerStat.isSymbolicLink() || !containerStat.isDirectory()) continue;
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) continue;
    const realWt = fold(await realPathLoose(normalizedWtPath), platform);
    const wtContainer = fold(wtContainerRaw, platform);
    if (!insideDir(wtContainer, realWt)) continue;
    if (!seen.has(realWt)) {
      seen.add(realWt);
      roots.push(realWt);
    }
  }
  return roots;
}

// ── 单文件恢复(接口 3.2.3、方案 1.5)──────────────────────────────────────────────────────────────
const ERRNO_TEXT = Object.freeze({
  EACCES: '没有权限', EPERM: '没有权限', EROFS: '磁盘是只读的', ENOSPC: '磁盘空间不足', EDQUOT: '磁盘配额不足',
  EBUSY: '文件被占用', ENOENT: '文件或目录不存在', ENOTDIR: '路径里有一段不是目录', EISDIR: '目标是目录', ENAMETOOLONG: '路径太长',
});
// 500:只写错误类别,不带路径与文件内容(接口 3.2 公共约定)
function restoreFailed(e) {
  return { ok: false, status: 500, code: 'FILE_RESTORE_FAILED', error: `恢复没有完成：${ERRNO_TEXT[e?.code] || '读写出错'}` };
}

/**
 * 预演之前的判定(接口 3.2.3 判定顺序里的「403 工作区外」与不依赖预演的 404)。
 * records:按分支读取那一遍解析好的会话记录(从中取会话工作目录 cwdFromHead 与那一轮的登记);configDir:命令行配置目录(~/.claude)。
 * 登记项对应的文件(方案 1.5):trackingPath 是绝对路径时原样用;是相对路径时,登记带 realParentDir(绝对路径)就取
 * 「realParentDir + trackingPath 的文件名」,不带时以会话工作目录为基准展开。
 * → 403 工作区外(按会话工作目录判;会话记录里没有工作目录也按工作区外)
 *   | 404 FILE_BACKUP_MISSING:那一轮没有登记、登记里没有这个文件、备份名不合格、备份文件不在或不是普通文件、或它的真实路径不在
 *     <配置目录>/file-history/<会话编号>/ 内
 *   | { ok:true, plan:{ target, targetKey, backupPath | null, realParentDir | null } }
 *     target = 登记里的路径换成「所在目录的真实路径 + 文件名」(写回只认登记里的路径);backupPath 为 null = 那一轮新建。
 * 参数不合格(会话编号、提问编号、file 或 configDir 不是绝对路径)抛 TypeError。
 */
export async function planFileRestore({ records, sessionId, messageUuid, file, configDir, platform = process.platform } = {}) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) throw new TypeError('planFileRestore:sessionId 不合格');
  if (!isRefId(messageUuid)) throw new TypeError('planFileRestore:messageUuid 不合格');
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('planFileRestore:file 必须是绝对路径');
  if (typeof configDir !== 'string' || !path.isAbsolute(configDir)) throw new TypeError('planFileRestore:configDir 必须是绝对路径');
  // 会话工作目录取第一条带 cwd 的记录,不取最后一条(sdkDirOf):模型中途 cd 进子目录之后最后一条是子目录,启动目录里的文件
  // 会被判成工作区外,相对路径也会错拼成 子目录/子目录/…(.devflow/SECURITY-r228-native-checkpoint.md 末尾实测)
  const cwd = cwdFromHead(Array.isArray(records) ? records : []);
  // r243:会话 cwd 或要恢复的文件是 Windows 网络共享形态时不碰盘,直接按不在工作区内(取真实路径会连到路径里的主机)。
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || isWindowsNetworkPath(cwd, platform) || isWindowsNetworkPath(file, platform)) {
    return { ...FILE_OUTSIDE_WORKSPACE };
  }
  const wantReal = await realFileOf(file);
  const wantKey = fold(wantReal, platform);
  const realHead = fold(await realPathLoose(cwd), platform);
  const allowedRoots = [realHead, ...(await worktreeRootsOf(records, cwd, sessionId, platform))];
  if (!allowedRoots.some((root) => insideDir(root, wantKey))) return { ...FILE_OUTSIDE_WORKSPACE };
  const registration = readFileHistory(records).get(messageUuid);
  if (!registration) return { ...FILE_BACKUP_MISSING };
  let found = null;
  for (const [trackingPath, entry] of registration) {
    // 这条登记对应的文件:相对路径优先按登记里的 realParentDir 定位,不依赖对基准目录的推断;realParentDir 不是绝对路径(不合格)
    // 时按没带处理,改以会话工作目录展开 —— 写入前 applyFileRestore 仍拿它比对所在目录,不合格的必然判成目录已变
    const abs = path.isAbsolute(trackingPath) ? trackingPath
      : entry.realParentDir && path.isAbsolute(entry.realParentDir) ? path.join(entry.realParentDir, path.basename(trackingPath))
        : path.resolve(cwd, trackingPath);
    if (isWindowsNetworkPath(abs, platform)) continue; // r243:会话记录里的网络共享形态路径不取真实路径
    if (fold(path.basename(abs), platform) !== fold(path.basename(wantReal), platform)) continue; // 先按文件名粗筛,少取真实路径
    const real = await realFileOf(abs);
    if (fold(real, platform) === wantKey) { found = { real, entry }; break; }
  }
  if (!found) return { ...FILE_BACKUP_MISSING };
  const plan = { target: found.real, targetKey: wantKey, backupPath: null, realParentDir: found.entry.realParentDir };
  if (found.entry.backupFileName === null) return { ok: true, plan };
  const name = found.entry.backupFileName;
  if (!BACKUP_NAME_RE.test(name)) return { ...FILE_BACKUP_MISSING };
  const historyRoot = path.join(configDir, 'file-history');
  const backupPath = path.join(historyRoot, sessionId, name);
  try {
    if (!(await fs.promises.lstat(backupPath)).isFile()) return { ...FILE_BACKUP_MISSING };
    const realBackupDir = path.dirname(await fs.promises.realpath(backupPath));
    const expectDir = path.join(await fs.promises.realpath(historyRoot), sessionId);
    if (fold(realBackupDir, platform) !== fold(expectDir, platform)) return { ...FILE_BACKUP_MISSING };
  } catch {
    return { ...FILE_BACKUP_MISSING };
  }
  plan.backupPath = backupPath;
  return { ok: true, plan };
}

// 预演清单里有没有这个文件(按同一个键比较)
async function listedInPreview(plan, previewFiles, platform) {
  const base = fold(path.basename(plan.target), platform);
  for (const f of Array.isArray(previewFiles) ? previewFiles : []) {
    if (typeof f !== 'string' || !path.isAbsolute(f) || fold(path.basename(f), platform) !== base) continue;
    if (fold(await realFileOf(f), platform) === plan.targetKey) return true;
  }
  return false;
}

/**
 * 预演之后(接口 3.2.3 判定顺序:403 链接或不是普通文件、所在目录已变 → 200 unchanged → 写盘)。plan 来自 planFileRestore;
 * previewFiles = 对同一条提问预演返回的清单(绝对路径)。
 * → 403 FILE_NOT_REGULAR / FILE_DIR_CHANGED | 500 FILE_RESTORE_FAILED | { ok:true, action:'restored'|'deleted'|'already-absent'|'unchanged' }
 * 登记为 null(那一轮新建)且文件已不在 → already-absent,先于 unchanged(文件不在时预演清单里本来就没有它)。
 * 写回两平台同一写法:同一目录独占新建临时文件(wx)写入备份内容,再 rename 覆盖目标(替换的是目录项,不会顺着链接写到别处);
 * 目标在时沿用它的权限位,不在时用备份文件的。删除只在登记为 null 且 lstat 为普通文件时做。
 */
export async function applyFileRestore(plan, { previewFiles = [], platform = process.platform } = {}) {
  let st = null;
  try {
    st = await fs.promises.lstat(plan.target);
  } catch (e) {
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return restoreFailed(e);
  }
  if (st && (st.isSymbolicLink() || !st.isFile())) return { ...FILE_NOT_REGULAR };
  if (plan.realParentDir) { // 命令行自己的规则(E3、sdk.d.ts 3484):目录真实路径变了不还原
    let realDir = null;
    try { realDir = await fs.promises.realpath(path.dirname(plan.target)); } catch {}
    if (!realDir || fold(realDir, platform) !== fold(plan.realParentDir, platform)) return { ...FILE_DIR_CHANGED };
  }
  if (plan.backupPath === null && !st) return { ok: true, action: 'already-absent' };
  if (!(await listedInPreview(plan, previewFiles, platform))) return { ok: true, action: 'unchanged' };
  if (plan.backupPath === null) {
    try {
      await fs.promises.unlink(plan.target);
    } catch (e) {
      return e?.code === 'ENOENT' ? { ok: true, action: 'already-absent' } : restoreFailed(e);
    }
    return { ok: true, action: 'deleted' };
  }
  return writeBackup(plan, st);
}

async function writeBackup(plan, targetStat) {
  let content;
  let backupMode;
  try {
    // 不跟随链接打开备份(planFileRestore 已 lstat 过,这里防两步之间被换成链接;Windows 没有这个标志,取 0)
    const handle = await fs.promises.open(plan.backupPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const bst = await handle.stat();
      if (!bst.isFile()) return restoreFailed({ code: 'EISDIR' });
      backupMode = bst.mode & 0o777;
      content = await handle.readFile();
    } finally {
      await handle.close().catch(() => {});
    }
  } catch (e) {
    return restoreFailed(e);
  }
  const mode = targetStat ? targetStat.mode & 0o777 : backupMode;
  const tmp = path.join(path.dirname(plan.target), `.cgui-restore-${crypto.randomBytes(6).toString('hex')}`);
  let created = false;
  try {
    const handle = await fs.promises.open(tmp, 'wx', mode);
    created = true;
    try {
      await handle.writeFile(content);
      await handle.chmod(mode).catch(() => {}); // 新建时的权限位受 umask 影响,补一次
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, plan.target);
    created = false;
    return { ok: true, action: 'restored' };
  } catch (e) {
    return restoreFailed(e);
  } finally {
    if (created) await fs.promises.unlink(tmp).catch(() => {});
  }
}

// ── 删会话时连带删原生备份目录(方案 1.7、接口 3.2.5)─────────────────────────────────────────────────
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/**
 * 调用方须已关掉本会话的常驻进程并等它退出、删掉了会话记录。三个条件都满足才删 <配置目录>/file-history/<会话编号>:
 * ① <配置目录>/projects/ 下各目录里都没有 <会话编号>.jsonl(同编号的多份会话记录共用一个备份目录,E10);② 命令行进程登记里没有
 * 存活进程在用这个编号(live 与 unverified 都算在用);③ lstat 确认它是真实目录(不是链接)。只删这一个目录;查不清一律保留。
 * → { removed, reason:'removed'|'transcript-elsewhere'|'in-use'|'absent'|'not-a-directory'|'check-failed'|'remove-failed' };
 * 不抛错(会话编号或配置目录不合格除外,抛 TypeError)。registration 只供单测注入。
 */
export async function removeNativeBackupDir(sessionId, { configDir, registration = null } = {}) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) throw new TypeError('removeNativeBackupDir:sessionId 不合格');
  if (typeof configDir !== 'string' || !path.isAbsolute(configDir)) throw new TypeError('removeNativeBackupDir:configDir 必须是绝对路径');
  const projectsDir = path.join(configDir, 'projects');
  let entries = [];
  try {
    entries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch (e) {
    if (!NOT_THERE.has(e?.code)) return { removed: false, reason: 'check-failed' };
  }
  for (const d of entries) {
    if (!d.isDirectory() && !d.isSymbolicLink()) continue;
    try {
      await fs.promises.stat(path.join(projectsDir, d.name, `${sessionId}.jsonl`));
      return { removed: false, reason: 'transcript-elsewhere' };
    } catch (e) {
      if (!NOT_THERE.has(e?.code)) return { removed: false, reason: 'check-failed' };
    }
  }
  let reg;
  try {
    reg = await (registration ? registration(sessionId) : liveRegistration(sessionId, { configDir }));
  } catch {
    return { removed: false, reason: 'check-failed' };
  }
  if (reg !== 'none') return { removed: false, reason: 'in-use' };
  const dir = path.join(configDir, 'file-history', sessionId);
  let st;
  try {
    st = await fs.promises.lstat(dir);
  } catch (e) {
    return { removed: false, reason: e?.code === 'ENOENT' ? 'absent' : 'check-failed' };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { removed: false, reason: 'not-a-directory' };
  try {
    await fs.promises.rm(dir, { recursive: true });
  } catch {
    return { removed: false, reason: 'remove-failed' };
  }
  return { removed: true, reason: 'removed' };
}

// r268 (R228-5): 列出已删会话遗留的命令行原生备份目录（~/.claude/file-history/<sid>）。
// 沿用与 removeNativeBackupDir 一致的三条件过滤（projects 下无同编号记录、进程登记为 none、lstat 非软链真目录），
// 任何读取 projects 目录出错时保守跳过，宁可不列绝不误删。
export async function listOrphanNativeBackups({ configDir, registration = null, maxEntries = 200_000 } = {}) {
  if (typeof configDir !== 'string' || !path.isAbsolute(configDir)) {
    throw new TypeError('listOrphanNativeBackups:configDir 必须是绝对路径');
  }
  const entryLimit = Number.isFinite(maxEntries) && maxEntries >= 0 ? maxEntries : 200_000;
  const historyRoot = path.join(configDir, 'file-history');
  let histEntries = [];
  try {
    histEntries = await fs.promises.readdir(historyRoot, { withFileTypes: true });
  } catch (e) {
    if (NOT_THERE.has(e?.code)) return { totalBytes: 0, sessions: [] };
    throw e;
  }
  const projectsDir = path.join(configDir, 'projects');
  let projectEntries = [];
  try {
    projectEntries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch (e) {
    if (!NOT_THERE.has(e?.code)) return { totalBytes: 0, sessions: [] }; // 读项目目录失败时保守跳过
  }
  const projectDirs = projectEntries.filter((d) => d.isDirectory() || d.isSymbolicLink());

  const hasTranscript = async (sid) => {
    for (const d of projectDirs) {
      try {
        await fs.promises.stat(path.join(projectsDir, d.name, `${sid}.jsonl`));
        return 'found';
      } catch (e) {
        if (!NOT_THERE.has(e?.code)) return 'error';
      }
    }
    return 'none';
  };

  const sessions = [];
  let totalBytes = 0;
  let scanned = 0;
  for (const ent of histEntries) {
    const sid = ent.name;
    if (sid !== sid.toLowerCase()) continue; // 跳过非小写目录名，避免区分大小写磁盘与删除接口 toLowerCase() 脱节
    if (!isSessionIdShape(sid)) continue;
    const dir = path.join(historyRoot, sid);
    let st;
    try {
      st = await fs.promises.lstat(dir);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if ((await hasTranscript(sid)) !== 'none') continue;
    let reg;
    try {
      reg = await (registration ? registration(sid) : liveRegistration(sid, { configDir }));
    } catch {
      continue;
    }
    if (reg !== 'none') continue;

    let bytes = 0;
    let fileCount = 0;
    const stack = [dir];
    while (stack.length && scanned < entryLimit) {
      const cur = stack.pop();
      let items;
      try {
        items = await fs.promises.readdir(cur);
      } catch {
        continue;
      }
      for (const name of items) {
        if (scanned >= entryLimit) break;
        scanned += 1;
        const full = path.join(cur, name);
        let ist;
        try {
          ist = await fs.promises.lstat(full);
        } catch {
          continue;
        }
        if (ist.isSymbolicLink()) continue;
        if (ist.isDirectory()) stack.push(full);
        else if (ist.isFile()) {
          bytes += ist.size;
          fileCount += 1;
        }
      }
    }
    if (bytes > 0 || fileCount > 0) {
      sessions.push({ sessionId: sid, bytes, fileCount });
      totalBytes += bytes;
    }
  }
  sessions.sort((a, b) => b.bytes - a.bytes);
  return { totalBytes, sessions };
}
