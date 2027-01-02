import { Router } from 'express';
import { isTunnelRestrictedRead, rejectTunnelRestrictedReadQuery } from '../services/local-only-gate.js';
import { maskProjectsForTunnel } from '../utils/diagnostic-bundle.js';
import { readdir, stat, readFile, writeFile, rename, mkdir, unlink, rm, chmod } from 'fs/promises';
import { join, dirname, isAbsolute, resolve } from 'path';
import { isLocalReq } from '../services/auth.js';
import { homedir } from 'os';
import { randomUUID } from 'crypto';
import { cleanupSessionAutoDenialState, clearSubagentSessionBypass, closePersistentForSession, hasLiveSessionSlot, sessionCliPids } from './chat.js';
import { dropPendingForSession } from './permissions.js';
import { cleanupCuAccessForSession } from '../computer-use/cu-access.js';
import { processAlive } from '../services/cli-session-registry.js';
import { removeNativeBackupDir } from '../services/file-history-restore.js';
import { abortSideRewindsForSession, hasActiveSideRewindsForSession } from '../services/native-file-rewind.js';
import { withSessionOp } from '../services/session-op-lock.js';
import { isRealUserQuestion } from './fork.js';
import { accessDeniedHint, canOpenAccessSettings, isAccessDenied } from '../utils/access-hint.js';
import { removeSessionFromPrefs, removeSessionsFromPrefs } from './prefs.js';
import { dropSessionCheckpoints } from '../utils/checkpoint-paths.js';
import { dropXsMessagesForSession, forgetXsSession } from '../services/xsession.js';
import { detachChildrenOf, removeSideBranch } from '../services/side-branches.js';
import { handleChildSessionDeleted, handleParentSessionDeleted } from '../services/subsession-proposals.js';
import { deleteRewindPoint } from '../services/rewind-points.js';
import { deleteTurnMetrics } from '../services/turn-metrics-store.js';
import { cancelSessionPredict, markSessionDeletedForPredict } from '../services/input-predict.js';
import { deleteSessionArtifactStorage } from '../services/artifact-store.js';
import { deleteSessionProviderBinding } from '../services/session-providers.js';

// Guard against path traversal: projectHash / sessionId arrive from request
// bodies and queries, then get concatenated into fs paths. A crafted value
// like `../../foo` would escape ~/.claude/projects. Real projectHash is a
// dash-encoded path (no `/`, no `..`); real sessionId is a UUID. Reject
// anything else.
export function safeId(s) {
  if (typeof s !== 'string' || !s) return false;
  if (s === '.' || s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0') || s.includes(':')) return false;
  return true;
}
import {
  listProjects,
  listSessions,
  getSessionMessages,
  getSessionToolPayload,
  prepareSessionHistory,
  matchesIfNoneMatch,
  getSessionMeta,
  getActiveSessions,
  attachmentTextHash,
  isSessionIdShape,
  SESSION_SIDECAR_SUFFIXES,
} from '../services/session-reader.js';
import { forgetDeletedAutomationSession } from '../services/automations-store.js';
import { claudeSpawn, cleanChildEnv, getActiveChatProcesses } from './chat.js';
import { repairOfficialCompat } from '../utils/session-repair.js';
import { sessionTitleLinesAfter } from '../utils/session-title-carry.js';
import { parseHistoryPaging } from '../utils/history-pagination.js';
import { startHistoryReadDeadline } from '../utils/history-read-deadline.js';
import { checkWorkspacePath, isSessionUuid, isWindowsNetworkPath, PATH_GATE_MESSAGES, statWithin, readSidecarCwd } from '../utils/safe-path.js';
import { readJsonlEdges } from '../utils/jsonl-parser.js';
import { createMemorySwr } from '../utils/memory-swr.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import { broadcast, broadcastSessionFileChange } from '../broadcast.js';
import { mergeDraftBindingsBestEffort } from '../services/draft-session-bindings.js';
import { createAttachmentSidecarStore } from '../services/attachment-sidecar-store.js';
import {
  dropSessionBackups, listHistoryBackups, deleteAllHistoryBackups, deleteSessionHistoryBackups,
} from '../services/history-backup-retention.js';

// L4: 附件元数据 sidecar — 写入位置与 session-reader 一致。
const ATTACHMENTS_DIR = join(homedir(), '.claude-gui', 'attachments');
const attachmentSidecarStore = createAttachmentSidecarStore({
  directory: ATTACHMENTS_DIR,
  hashText: attachmentTextHash,
});

const router = Router();

export function sessionFile(projectHash, sessionId) {
  return join(homedir(), '.claude', 'projects', projectHash, `${sessionId}.jsonl`);
}

// r209:会话记录根目录,与 sessionFile() 同口径、调用时才算(不在 import 时固定家目录)。
// history-backup-retention.js 的入口一律要求显式传根目录,产品代码从这里取。
export function projectsRoot() {
  return join(homedir(), '.claude', 'projects');
}

// 合成 file-change 广播(说明见 ../broadcast.js)。r185 起本体在 broadcast.js(chat.js 也要用,
// 从本文件引会和本文件对 chat.js 的 import 成环),这里原样转出,checkpoints / session-history 照旧从本文件引。
export { broadcastSessionFileChange };

export function hasRealConversationLine(lines) {
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'user' || obj.type === 'assistant') return true;
    } catch {}
  }
  return false;
}

// 同一 jsonl 的写操作串行化:trim/compact/strip 并发时,固定临时名会互相覆盖再 rename
// = 会话历史损坏。模块级 per-file Promise 链,新写挂到该文件队尾,finally 清 Map 项。
// 临时名再带 uuid 双保险(崩溃残留/未来漏走队列的调用点也不会互踩)。
const _jsonlWriteQueues = new Map(); // filePath -> 队尾 Promise
export async function writeJsonlAtomic(file, text) {
  const prev = _jsonlWriteQueues.get(file) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const finalText = text.length && !text.endsWith('\n') ? text + '\n' : text;
    const tmp = `${file}.tmp-trim-${randomUUID()}`;
    try {
      // R4:保留原文件权限(原文件 0600 不能被 rename 后的新文件放宽成 0644);原文件不存在按 0600。
      const st = await stat(file).catch(() => null);
      // Windows 没有 POSIX 权限位,chmod 只影响只读属性;沿用原 mode(如 0444)会让后续 unlink 报 EPERM,统一按 0600。
      const mode = process.platform === 'win32' ? 0o600 : (st && Number.isFinite(st.mode) ? (st.mode & 0o777) || 0o600 : 0o600);
      await writeFile(tmp, finalText, { encoding: 'utf-8', mode });
      await chmod(tmp, mode).catch(() => {}); // 抵消 umask 对创建权限的裁剪
      await rename(tmp, file);
    } catch (err) {
      // rename 前抛错会留 tmp-uuid 残留,兜底清掉(文件可能没写成,ENOENT 忽略)。
      try { await unlink(tmp); } catch {}
      throw err;
    }
  });
  _jsonlWriteQueues.set(file, run);
  const cleanup = () => { if (_jsonlWriteQueues.get(file) === run) _jsonlWriteQueues.delete(file); };
  run.then(cleanup, cleanup);
  return run;
}

// ── 定向压缩(summarize from/up to here)────────────────────────────────────
// 调研结论:CLI 交互式 /rewind 菜单的 "Summarize from/up to here" 是 local-jsx 组件,
// headless/SDK 均无法触发;SDK 控制通道的 rewind_conversation 只做纯裁剪(等价 trim,
// 且 SDK 未暴露方法)。故自实现:一次性 claude -p 生成段落摘要 → 改写 jsonl。
// 改写格式逐字段对齐 CLI 自身的 partial compact 落盘形态(实测样本
// ~/.claude/projects/**/14cb7804….jsonl:compact_boundary(parentUuid:null) →
// isCompactSummary user 记录 → 保留段首条被物理重挂到摘要 uuid 下):
//   resume 加载走 parentUuid 链(叶子=末行),链在 boundary(parent null)处终止,
//   被压缩的原始记录物理保留在文件里(GUI 仍完整显示 + compact 分隔线),但不再
//   进入上下文 —— 追加式改写,不删除任何历史记录,天然无孤儿 tool_use 风险。
//
// compactSegmentJsonl(raw, anchorUuid, direction, summaryContent) — 纯函数,可单测。
//   direction 'before':锚点(真实用户消息)之前的对话替换为摘要,锚点及之后保留。
//     布局 [prefix原样…, boundary, summary, 锚点(parentUuid→summary), suffix原样…]。
//   direction 'after':裁掉锚点及之后(同 trim),在余下叶子后追加摘要记录。
//     布局 [prefix原样…, summary(parentUuid→叶子)]。
// 返回 { ok, lines } 或 { ok:false, error }。
export function compactSegmentJsonl(raw, anchorUuid, direction, summaryContent) {
  const lines = String(raw || '').split('\n');
  let anchorIdx = -1;
  let anchorObj = null;
  const parsed = lines.map((line) => {
    if (!line.trim()) return null;
    try { return JSON.parse(line); } catch { return null; }
  });
  for (let i = 0; i < parsed.length; i++) {
    if (parsed[i]?.uuid === anchorUuid) { anchorIdx = i; anchorObj = parsed[i]; break; }
  }
  if (anchorIdx === -1) return { ok: false, error: '锚点消息不在会话记录中' };
  if (!isRealUserQuestion(anchorObj)) return { ok: false, error: '锚点必须是一条用户消息' };

  // 模板字段取自锚点记录,保证新记录与该会话的落盘形态一致。
  const now = new Date().toISOString();
  const base = {
    isSidechain: false,
    userType: anchorObj.userType || 'external',
    cwd: anchorObj.cwd,
    sessionId: anchorObj.sessionId,
    version: anchorObj.version,
    ...(anchorObj.gitBranch !== undefined ? { gitBranch: anchorObj.gitBranch } : {}),
  };
  const summaryUuid = randomUUID();

  const lastMsgUuid = (upto) => {
    for (let i = upto - 1; i >= 0; i--) {
      const o = parsed[i];
      if (o?.uuid && (o.type === 'user' || o.type === 'assistant')) return o.uuid;
    }
    return null;
  };

  if (direction === 'before') {
    const prefixLast = lastMsgUuid(anchorIdx);
    if (!prefixLast) return { ok: false, error: '锚点之前没有可压缩的对话内容' };
    // 边界安全检查:锚点及之后若引用了锚点之前的 tool_use(理论上不会——tool_result
    // 总在下一条真实用户消息之前落盘),压缩会造成孤儿 tool_result → resume 时 API 400。
    // 出现即拒绝,提示换锚点,绝不静默改写语义。
    const suffixToolUse = new Set();
    for (let i = anchorIdx; i < parsed.length; i++) {
      const c = parsed[i]?.message?.content;
      if (parsed[i]?.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) if (b?.type === 'tool_use' && b.id) suffixToolUse.add(b.id);
      }
    }
    for (let i = anchorIdx; i < parsed.length; i++) {
      const c = parsed[i]?.message?.content;
      if (parsed[i]?.type === 'user' && Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === 'tool_result' && b.tool_use_id && !suffixToolUse.has(b.tool_use_id)) {
            return { ok: false, error: '该位置存在跨越锚点的工具调用配对,请选择更晚的一条用户消息' };
          }
        }
      }
    }
    const boundaryUuid = randomUUID();
    const prefixChars = lines.slice(0, anchorIdx).join('\n').length;
    const boundary = {
      parentUuid: null,
      logicalParentUuid: prefixLast,
      ...base,
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      isMeta: false,
      timestamp: now,
      uuid: boundaryUuid,
      level: 'info',
      // preTokens 粗估(chars/4)仅供展示;不写 preservedMessages 元数据——保留段
      // 首条已物理重挂到摘要下,parentUuid 链自洽,任何版本的加载器都能正确接续。
      compactMetadata: { trigger: 'manual', preTokens: Math.round(prefixChars / 4) },
    };
    const summary = {
      parentUuid: boundaryUuid,
      ...base,
      type: 'user',
      message: { role: 'user', content: summaryContent },
      isVisibleInTranscriptOnly: true,
      isCompactSummary: true,
      timestamp: now,
      uuid: summaryUuid,
    };
    const patchedAnchor = JSON.stringify({ ...anchorObj, parentUuid: summaryUuid });
    return {
      ok: true,
      summaryUuid,
      lines: [
        ...lines.slice(0, anchorIdx),
        JSON.stringify(boundary),
        JSON.stringify(summary),
        patchedAnchor,
        ...lines.slice(anchorIdx + 1),
      ],
    };
  }

  if (direction === 'after') {
    const keptLines = lines.slice(0, anchorIdx);
    if (!hasRealConversationLine(keptLines)) {
      return { ok: false, error: '锚点之前没有可保留的对话,请直接使用回滚' };
    }
    const leafUuid = lastMsgUuid(anchorIdx);
    const summary = {
      parentUuid: leafUuid,
      ...base,
      type: 'user',
      message: { role: 'user', content: summaryContent },
      isVisibleInTranscriptOnly: true,
      isCompactSummary: true,
      timestamp: now,
      uuid: summaryUuid,
    };
    // 截掉段(锚点起、含锚点;锚点是用户消息,不会被选中)里的标题类记录按组取最新一条,
    // 原样接在摘要之后(命令行自己压缩后也把会话级记录补写在摘要之后;理由见 session-title-carry.js)。
    return {
      ok: true,
      summaryUuid,
      lines: [...keptLines, JSON.stringify(summary), ...sessionTitleLinesAfter(lines, anchorIdx)],
    };
  }

  return { ok: false, error: 'direction 必须是 before 或 after' };
}

// 把一段 jsonl 记录渲染成给摘要模型看的纯文本转写(用户/助手文本 + 工具调用一行摘要)。
// 超长截断保留最近内容(与 /session-ref 的 200KB 尾部保留同思路)。
export function renderSegmentTranscript(parsedRecords, cap = 150 * 1024) {
  const parts = [];
  for (const o of parsedRecords) {
    if (!o) continue;
    if (o.type === 'user' && isRealUserQuestion(o)) {
      const c = o.message?.content;
      const text = typeof c === 'string'
        ? c
        : (Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');
      if (text.trim()) parts.push(`用户: ${text.trim().slice(0, 6000)}`);
    } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) {
        if (b?.type === 'text' && b.text?.trim()) parts.push(`助手: ${b.text.trim().slice(0, 6000)}`);
        else if (b?.type === 'tool_use') {
          let inp = '';
          try { inp = JSON.stringify(b.input).slice(0, 300); } catch {}
          parts.push(`[工具 ${b.name}] ${inp}`);
        }
      }
    }
  }
  let text = parts.join('\n\n');
  if (text.length > cap) text = '(更早内容因超长被截断)\n\n…' + text.slice(text.length - cap);
  return text;
}

/**
 * r26-E3(契约 C-E3):/projects 顶层目录被系统拒绝时的 403 响应体。
 * 与 /projects/:hash/sessions 的 r17-4 契约同构;判据走 isAccessDenied
 * (r26-E6:fs 结构化错误码为主、本地化文本为辅,不再漏日文/繁中 Windows)。
 * @param {string} [platform] 仅供测试注入;默认 process.platform。
 */
export function projectsAccessDeniedBody(platform) {
  return {
    error: '无法读取工作区目录（系统拒绝访问）',
    code: 'no-disk-access',
    hint: accessDeniedHint(platform) + '工作区文件本身没有丢失。',
    canOpenSettings: canOpenAccessSettings(platform),
  };
}

// GET /api/projects — list all projects
router.get('/projects', async (req, res) => {
  try {
    const projects = await listProjects();
    if (isTunnelRestrictedRead(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(maskProjectsForTunnel(projects));
    }
    res.json(projects);
  } catch (err) {
    // r26-E3:顶层 projects 目录被拒(未授完全磁盘访问/受控文件夹访问等)不能笼统 500
    // 或静默空列表——用户会以为项目数据丢了。分类逻辑放路由层(listProjects 原样上抛,
    // 见 session-reader.js listProjects 注释),与 r17-4 的会话级 403 同构。
    if (isAccessDenied(err)) {
      return res.status(403).json(projectsAccessDeniedBody());
    }
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/reveal-path { path } — r11-①:在系统文件管理器中定位项目文件夹。
 * 校验 path ∈ 已知项目集(listProjects 的 path,含 worktree 项目),不接受任意路径;
 * mac `open -R` 高亮该文件夹,win `explorer /select,`(成功也常以非零码退出,不当失败
 * —— memory Win 三坑),其余平台 xdg-open 打开该目录。数组传参不拼命令串。
 * 远程/手机访问时作用在服务器本机(与 /worktree/reveal 同预期)。
 */
router.post('/reveal-path', async (req, res) => {
  try {
    const p = String(req.body?.path || '');
    if (!p) return res.status(400).json({ error: 'path required' });
    // r243(审计后定案第 6 条):Windows 网络共享形态在交给资源管理器之前拒绝(explorer 会连到路径里的主机并交出当前用户的网络
    // 凭据);这样的工作区仍在列表里(列工作区不碰盘),文件浏览、终端等入口同样拒绝。
    if (isWindowsNetworkPath(p)) return res.status(400).json({ error: PATH_GATE_MESSAGES.network });
    const projects = await listProjects();
    if (!projects.some((x) => x && x.path === p)) {
      return res.status(400).json({ error: 'path is not a known project' });
    }
    let isDir = true;
    try { isDir = (await stat(p)).isDirectory(); } catch { /* 不存在或不可读时沿用目录语义 */ }
    await revealInFileManager(p, { isDir });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/projects/:hash/sessions — list sessions for a project
router.get('/projects/:hash/sessions', async (req, res) => {
  try {
    if (!safeId(req.params.hash)) {
      return res.status(400).json({ error: 'invalid hash' });
    }
    // 核心列表先独立完成；draft 恢复索引是 best-effort 旁路，损坏/不可读不得落入
    // 外层项目权限错误分支（否则索引 EACCES 会被误报成会话目录无权限）。
    const coreSessions = await listSessions(req.params.hash);
    const sessions = await mergeDraftBindingsBestEffort(coreSessions, req.params.hash);
    res.json(sessions);
  } catch (err) {
    // r17-4:权限被拒要说实话。用户实测(另一台 Mac 未授予完全磁盘访问):终端里能读到
    // 会话、GUI 里却一片"暂无会话",第一反应是"数据被删了"——静默的空列表和真的没有
    // 会话长得一模一样,是最坏的一种失败。这里把 EPERM/EACCES 单独标出来交给前端。
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      return res.status(403).json({
        error: '无法读取会话目录（系统拒绝访问）',
        code: 'no-disk-access',
        hint: accessDeniedHint() + '会话文件本身没有丢失。',
        canOpenSettings: canOpenAccessSettings(),
      });
    }
    res.status(500).json({ error: err.message });
  }
});

const ARCHIVED_SESSIONS_SWR_TTL_MS = 15_000;
const ARCHIVED_SCAN_CONCURRENCY = 8;
const archivedSessionsSwr = createMemorySwr({
  ttlMs: ARCHIVED_SESSIONS_SWR_TTL_MS,
  maxEntries: 16,
  failCooldownMs: ARCHIVED_SESSIONS_SWR_TTL_MS,
});

export function invalidateArchivedSessionsCache() {
  archivedSessionsSwr.invalidate();
}

function projectDisplayNameOf(projectPath, fallbackHash) {
  const s = String(projectPath || '').replace(/[/\\]+$/, '');
  if (!s) return fallbackHash;
  const parts = s.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || fallbackHash;
}

function extractUserTextForArchive(record) {
  if (!record || record.type !== 'user' || record.isMeta) return '';
  const content = record.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const joined = content
      .filter((c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim();
    return joined;
  }
  return '';
}

async function readArchivedSessionItem(projDir, projectHash, baseProjectPath, sessionId) {
  const jsonlPath = join(projDir, `${sessionId}.jsonl`);
  const stRes = await statWithin(jsonlPath);
  if (stRes.timedOut || stRes.error || !stRes.stat?.isFile()) return null;

  let customTitle = '';
  let aiTitle = '';
  let firstPrompt = '';
  let detectedCwd = '';
  let lastTsMs = 0;

  try {
    const { head, tail } = await readJsonlEdges(jsonlPath, 20, (rawLine) => {
      if (rawLine.includes('custom-title') || rawLine.includes('ai-title')) {
        try {
          const obj = JSON.parse(rawLine);
          if (obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
            customTitle = obj.customTitle.trim();
          } else if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) {
            aiTitle = obj.aiTitle.trim();
          }
        } catch {}
      }
    });
    for (const r of head) {
      if (!detectedCwd && typeof r?.cwd === 'string' && r.cwd.trim()) {
        detectedCwd = r.cwd.trim();
      }
      if (!firstPrompt) {
        const txt = extractUserTextForArchive(r);
        if (txt) firstPrompt = txt.replace(/\s+/g, ' ').slice(0, 200);
      }
      if (r?.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) {
        customTitle = r.customTitle.trim();
      }
      if (r?.type === 'ai-title' && typeof r.aiTitle === 'string' && r.aiTitle.trim()) {
        aiTitle = r.aiTitle.trim();
      }
    }
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const ts = tail[i]?.timestamp;
      if (typeof ts === 'string' || typeof ts === 'number') {
        const parsed = typeof ts === 'number' ? ts : Date.parse(ts);
        if (Number.isFinite(parsed) && parsed > 0) {
          lastTsMs = parsed;
          break;
        }
      }
    }
  } catch {
    // 单条损坏不影响其余字段，回退文件名与 mtimeMs
  }

  const projectPath = baseProjectPath || detectedCwd || '';
  const projectName = projectDisplayNameOf(projectPath, projectHash);
  const title = (customTitle || aiTitle || firstPrompt || sessionId).slice(0, 200);
  const updatedAt = lastTsMs > 0 ? Math.round(lastTsMs) : Math.round(stRes.stat.mtimeMs || Date.now());

  return {
    sessionId,
    projectHash,
    projectName,
    projectPath,
    title,
    updatedAt,
  };
}

async function scanArchivedSessions(rootDir) {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }

  const dirs = entries.filter((e) => e.isDirectory());
  if (dirs.length === 0) return [];

  const collected = [];
  let cursor = 0;
  const workerCount = Math.min(ARCHIVED_SCAN_CONCURRENCY, dirs.length);

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < dirs.length) {
      const idx = cursor;
      cursor += 1;
      const entry = dirs[idx];
      const projectHash = entry.name;
      const projDir = join(rootDir, projectHash);
      try {
        const dirSt = await statWithin(projDir);
        if (dirSt.timedOut || dirSt.error || !dirSt.stat?.isDirectory()) continue;
        const files = await readdir(projDir);
        const markers = files.filter((f) => f.endsWith('.jsonl.archived'));
        if (markers.length === 0) continue;
        const sidecarCwd = await readSidecarCwd(projDir).catch(() => null);
        const basePath = typeof sidecarCwd === 'string' ? sidecarCwd : '';
        for (const marker of markers) {
          const sid = marker.slice(0, -'.jsonl.archived'.length);
          if (!sid || !safeId(sid)) continue;
          const item = await readArchivedSessionItem(projDir, projectHash, basePath, sid);
          if (item) collected.push(item);
        }
      } catch {
        // 单个工作区目录不可读或损坏时静默跳过，不拖垮整页
      }
    }
  }));

  collected.sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.sessionId).localeCompare(String(b.sessionId)));
  return collected;
}

// GET /api/sessions/archived — r353: 单接口归档会话聚合（仅本机、15s SWR、限并发 8 + statWithin、updatedAt 降序）
// 注意：必须注册在 /sessions/:sessionId 之前，避免被动态参数吞掉。
router.get('/sessions/archived', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  try {
    const rootDir = projectsRoot();
    const force = typeof req.query?.refresh === 'string' && req.query.refresh === '1';
    const { value: items } = await archivedSessionsSwr.get(
      rootDir,
      () => scanArchivedSessions(rootDir),
      { force },
    );
    return res.status(200).json({ ok: true, items });
  } catch (err) {
    const code = String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?');
    return res.status(500).json({ ok: false, error: `读取归档会话目录失败 (${code})` });
  }
});

// GET /api/sessions/:sessionId — session metadata
router.get('/sessions/:sessionId', async (req, res) => {
  try {
    const { projectHash } = req.query;
    if (!projectHash) {
      return res.status(400).json({ error: 'projectHash query param required' });
    }
    if (!safeId(projectHash) || !safeId(req.params.sessionId)) {
      return res.status(400).json({ error: 'invalid projectHash or sessionId' });
    }
    const meta = await getSessionMeta(req.params.sessionId, projectHash);
    res.json(meta);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sessions/:sessionId/messages — full message history
// R12:响应唯一根 schema = { messages, usageTotals, owner, view }。messages/usageTotals 是既有
// 字段(GUI、TaskCard、WorkflowCard 都在读,一字不能少);owner 明确母归属(读子代理转写时
// 带真实 parentSessionId+toolUseId,普通会话两者为 null);view.kind 区分会话/子代理,子代理
// 的有序展示块在 view.blocks。子代理身份与请求的 projectHash 对不上 = 409(归属不可靠),
// 身份哪里都找不到 = 404,读超时 = 504(照旧不写任何东西)。
// r151l:可选 query `limit`(1..2000)与 `before`(非负整数)只切窗口;不传 limit = 全量。
// 响应追加 hasMore/beforeCursor/total,usageTotals 仍按全文件计算。
// r151l 判官修正:响应再追加 historyStats(全量工具调用数/模型/按模型分时段用量),
// 与分页窗口无关 —— 客户端会话徽章的费用/工具数/曾用模型据此按全量显示。
router.get('/sessions/:sessionId/messages', async (req, res) => {
  let deadline = null;
  // r168:请求方断开(前端取消了被顶替的历史请求)就停手:不再读取解析、不再序列化写回,
  // 否则用户连切时每次点击留下的请求在后端排成长队,最新那次排在最后。用 res 的 'close'
  // 判断:正常写完也会触发,靠 writableFinished 区分;req 的 'close' 在请求读完时就会触发,
  // 不能当"断开"用。挂监听前就已断开的(res.destroyed)同样算。
  // r171:"停止读取"信号 = 请求方断开 **或** 15 秒超时,任一发生就中止读取。以前超时只回 504、
  // 不通知读取,后端仍在后台把整个文件读完、组装完才丢弃。两个标志区分是哪一种:断开 = 不写响应;
  // 超时 = 回 504(写回内容与时机不变)。被中止的读取以 AbortError 拒绝,由 Promise.race /
  // 下面的 catch 接住,不会成为未处理的拒绝。
  const stopReading = new AbortController();
  let disconnected = false;
  let timedOut = false;
  const onResponseClose = () => {
    if (!res.writableFinished) {
      disconnected = true;
      stopReading.abort();
    }
  };
  res.on('close', onResponseClose);
  if (res.destroyed) onResponseClose();
  try {
    const sendHistoryErr = (status, code, error) => {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(status).json({ ok: false, code, error });
    };
    // 禁止任意重复同名查询参数（数组值）
    for (const val of Object.values(req.query || {})) {
      if (Array.isArray(val)) {
        return sendHistoryErr(400, 'HISTORY_INVALID_INPUT', '不允许重复的查询参数');
      }
    }
    const { projectHash } = req.query;
    if (!projectHash) {
      return sendHistoryErr(400, 'HISTORY_INVALID_INPUT', 'projectHash query param required');
    }
    const validId = (s) => safeId(s) && s !== '.' && !/[\s\x00-\x1F\x7F]/.test(s);
    if (!validId(projectHash) || !validId(req.params.sessionId)) {
      return sendHistoryErr(400, 'HISTORY_INVALID_INPUT', 'invalid projectHash or sessionId');
    }
    // r151l / r364 / r398: 分页、定位与 compact 投影参数只在这里校验一次(纯函数可单测);非法值在起读盘之前就拒绝。
    const paging = parseHistoryPaging(req.query);
    if (!paging.ok) {
      return sendHistoryErr(400, 'HISTORY_INVALID_INPUT', paging.error);
    }
    // r207 / r364: 将 prepareSessionHistory 与 getSessionMessages 统一纳入断连 signal 与进展超时边界，
    // 防止慢磁盘指纹枚举或非普通文件挂死。先完成目标定位与归属校验（404 / 409），再判定条件请求 304。
    const timeout = new Promise((resolve) => {
      deadline = startHistoryReadDeadline(() => {
        timedOut = true;
        resolve({ timedOut: true });
        stopReading.abort();
      });
    });
    const prepared = await Promise.race([
      prepareSessionHistory(req.params.sessionId, projectHash, {
        ...paging,
        signal: stopReading.signal,
        onProgress: (event) => deadline?.progress(event),
      }),
      timeout,
    ]);
    if (disconnected) return;
    if (timedOut || prepared?.timedOut) {
      return sendHistoryErr(504, 'HISTORY_READ_TIMEOUT', '读取会话历史超时');
    }
    if (prepared?.notFound) {
      return sendHistoryErr(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    if (prepared?.conflict) {
      return sendHistoryErr(409, 'AGENT_OWNER_UNRESOLVED', '子代理归属与请求的工作区不一致');
    }
    if (matchesIfNoneMatch(req.headers['if-none-match'], prepared.etag)) {
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', prepared.etag);
      return res.status(304).end();
    }

    const result = await Promise.race([
      getSessionMessages(req.params.sessionId, projectHash, {
        limit: paging.limit,
        before: paging.before,
        untilUuid: paging.untilUuid,
        anchorUuid: paging.anchorUuid,
        includeTurnIndex: paging.includeTurnIndex,
        compact: paging.compact,
        _prepared: prepared,
        signal: stopReading.signal,
        onProgress: (event) => deadline?.progress(event),
      }),
      timeout,
    ]);
    // 对方已断开:结果没人收,不序列化写回(截图多的会话光序列化就会停住整个进程几百毫秒)。
    if (disconnected) return;
    if (timedOut) {
      return sendHistoryErr(504, 'HISTORY_READ_TIMEOUT', '读取会话历史超时');
    }
    if (result?.notFound) {
      return sendHistoryErr(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    if (result?.conflict) {
      // 子代理转写确实存在,但不在请求给的项目下 —— 归属不可靠,不能拿它当"这个项目的历史"渲染。
      return sendHistoryErr(409, 'AGENT_OWNER_UNRESOLVED', '子代理归属与请求的工作区不一致');
    }
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', prepared.etag);
    res.json(result);
  } catch (err) {
    // r168:断开引起的中止不是故障,而且已经没人收回执。
    if (disconnected) return;
    // r171:超时引起的中止照旧回 504(一般已由上面的 race 先回,这里兜住读取先拒绝的次序)。
    if (timedOut) {
      if (!res.headersSent) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(504).json({ ok: false, code: 'HISTORY_READ_TIMEOUT', error: '读取会话历史超时' });
      }
      return;
    }
    // 失败信封只给稳定 code 与短句:ENOENT 这类异常曾把服务器绝对路径回给调用方。
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ ok: false, code: 'HISTORY_READ_FAILED', error: '读取会话历史失败' });
  } finally {
    deadline?.clear();
    res.off('close', onResponseClose);
  }
});

// r398 M3: GET/HEAD /api/sessions/:sessionId/tool-payload/:toolUseId?projectHash=...
// 单工具全文按需读取端点（兼容主会话与子代理；支持第三方网关含 . 与 : 的合法 ID 且禁止 ..）。
const TOOL_USE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function isValidToolUseId(s) {
  return typeof s === 'string' && TOOL_USE_ID_RE.test(s) && !s.includes('..');
}

router.get('/sessions/:sessionId/tool-payload/:toolUseId', async (req, res) => {
  // 公网受限态单键 projectHash 白名单双检（与 local-only-gate.js 同源）
  if (rejectTunnelRestrictedReadQuery(req, res)) return;

  let deadline = null;
  const stopReading = new AbortController();
  let disconnected = false;
  let timedOut = false;
  const onResponseClose = () => {
    if (!res.writableFinished) {
      disconnected = true;
      stopReading.abort();
    }
  };
  res.on('close', onResponseClose);
  if (res.destroyed) onResponseClose();

  const sendErr = (status, code, error) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') return res.status(status).end();
    return res.status(status).json({ ok: false, code, error });
  };

  try {
    // 禁止重复同名查询参数
    for (const val of Object.values(req.query || {})) {
      if (Array.isArray(val)) {
        return sendErr(400, 'HISTORY_INVALID_INPUT', '不允许重复的查询参数');
      }
    }
    const { projectHash } = req.query;
    const { sessionId, toolUseId } = req.params;
    const validId = (s) => safeId(s) && s !== '.' && !/[\s\x00-\x1F\x7F]/.test(s);
    if (!projectHash || !validId(projectHash) || !validId(sessionId) || !isValidToolUseId(toolUseId)) {
      return sendErr(400, 'HISTORY_INVALID_INPUT', 'invalid projectHash, sessionId or toolUseId');
    }

    const timeout = new Promise((resolve) => {
      deadline = startHistoryReadDeadline(() => {
        timedOut = true;
        resolve({ timedOut: true });
        stopReading.abort();
      });
    });

    const prepared = await Promise.race([
      prepareSessionHistory(sessionId, projectHash, {
        includeTurnIndex: false,
        compact: false,
        signal: stopReading.signal,
        onProgress: (event) => deadline?.progress(event),
      }),
      timeout,
    ]);
    if (disconnected) return;
    if (timedOut || prepared?.timedOut) {
      return sendErr(504, 'HISTORY_READ_TIMEOUT', '读取工具详情超时');
    }
    if (prepared?.notFound) {
      return sendErr(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    if (prepared?.conflict) {
      return sendErr(409, 'AGENT_OWNER_UNRESOLVED', '子代理归属与请求的工作区不一致');
    }

    const payload = await Promise.race([
      getSessionToolPayload(sessionId, projectHash, toolUseId, {
        _prepared: prepared,
        signal: stopReading.signal,
        onProgress: (event) => deadline?.progress(event),
      }),
      timeout,
    ]);
    if (disconnected) return;
    if (timedOut || payload?.timedOut) {
      return sendErr(504, 'HISTORY_READ_TIMEOUT', '读取工具详情超时');
    }
    if (payload?.notFound) {
      return sendErr(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    if (payload?.conflict) {
      return sendErr(409, 'AGENT_OWNER_UNRESOLVED', '子代理归属与请求的工作区不一致');
    }
    if (payload?.toolNotFound) {
      return sendErr(404, 'TOOL_PAYLOAD_NOT_FOUND', '未在指定会话中找到该工具调用');
    }

    res.removeHeader('Pragma');
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.setHeader('ETag', payload.etag);

    if (matchesIfNoneMatch(req.headers['if-none-match'], payload.etag)) {
      return res.status(304).end();
    }
    if (req.method === 'HEAD') {
      return res.status(200).end();
    }
    return res.status(200).json({
      ok: true,
      sessionId: payload.sessionId,
      projectHash: payload.projectHash,
      toolUseId: payload.toolUseId,
      name: payload.name,
      input: payload.input,
      result: payload.result,
    });
  } catch {
    if (disconnected) return;
    if (timedOut) {
      if (!res.headersSent) return sendErr(504, 'HISTORY_READ_TIMEOUT', '读取工具详情超时');
      return;
    }
    return sendErr(500, 'HISTORY_READ_FAILED', '读取工具详情失败');
  } finally {
    deadline?.clear();
    res.off('close', onResponseClose);
  }
});

/**
 * GET /api/recent-session?projectHash=...
 * Returns the most-recently-modified session jsonl for a project (mirrors
 * `claude --continue` semantics). If projectHash is omitted, scans every
 * project and returns the globally newest session.
 * 项目根不存在(全新环境)按没有任何会话处理 → 404。
 */
router.get('/recent-session', async (req, res) => {
  try {
    const { projectHash } = req.query;
    if (projectHash && !safeId(projectHash)) {
      return res.status(400).json({ error: 'invalid projectHash' });
    }
    const projectsDir = join(homedir(), '.claude', 'projects');
    let dirs;
    if (projectHash) {
      dirs = [projectHash];
    } else {
      // 用户从没跑过 Claude Code 时项目根还没创建 = 没有会话,不是故障 → dirs 为空,落到下面的 404。
      // 只吞 ENOENT;EACCES/EPERM 等真故障原样抛给外层 catch 回 500。
      let entries;
      try {
        entries = await readdir(projectsDir, { withFileTypes: true });
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        entries = [];
      }
      dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name);
    }

    let best = null;
    for (const hash of dirs) {
      const projectDir = join(projectsDir, hash);
      let files;
      try { files = await readdir(projectDir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const full = join(projectDir, f);
        let st;
        try { st = await stat(full); } catch { continue; }
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { projectHash: hash, sessionId: f.replace(/\.jsonl$/, ''), mtimeMs: st.mtimeMs };
        }
      }
    }
    if (!best) return res.status(404).json({ error: 'no sessions found' });
    res.json(best);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// L4/R07: POST /sessions/:sessionId/attachments { messageId, text, attachments, displayText? }
// 把附件卡片元数据写入 sidecar。messageId 必须是该人工提交的 uuid/steerUuid：元数据按
// sessionId+messageId 一次写入且不可变——同载荷重试/并发 200 created:false，异载荷 409。
// 旧 textHash 条目仍写一份(客户端普通发送时还不知道 CLI 落盘的 uuid，见 session-reader)。
const ATTACHMENT_MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ATTACHMENT_METADATA_MAX_BYTES = 1024 * 1024;
const ATTACHMENT_WRITE_TIMEOUT_MS = 15_000;

function attachmentError(res, status, code, error) {
  return res.status(status).json({ ok: false, code, error });
}

router.post('/sessions/:sessionId/attachments', async (req, res) => {
  try {
    const sid = req.params.sessionId;
    const { messageId, text, attachments, displayText } = req.body || {};
    if (!safeId(sid)
      || typeof messageId !== 'string' || !ATTACHMENT_MESSAGE_ID_RE.test(messageId)
      || typeof text !== 'string'
      || !Array.isArray(attachments)
      || (displayText !== undefined && displayText !== null && typeof displayText !== 'string')) {
      return attachmentError(res, 400, 'ATTACHMENT_INVALID',
        'messageId(1-128位字母/数字/_/-)、text(字符串)、attachments(数组) 必填;displayText 只能是字符串或 null');
    }
    // 1MiB 按请求体 UTF-8 字节算(index.js 的 json verify 记录原始字节数)。
    if (Number(req.jsonBodyBytes) > ATTACHMENT_METADATA_MAX_BYTES) {
      return attachmentError(res, 413, 'ATTACHMENT_TOO_LARGE', '附件元数据超过 1MiB');
    }
    // 同 session 的独立 HTTP 请求共用一条服务端 Promise 队列：锁内重读最新文件、
    // 合并后写唯一临时文件并 rename(不同 session 可并行)。
    const result = await attachmentSidecarStore.write(sid, {
      messageId, text, attachments, displayText, timeoutMs: ATTACHMENT_WRITE_TIMEOUT_MS,
    });
    res.json({ ok: true, messageId, created: result.created === true });
  } catch (err) {
    if (err?.code === 'ATTACHMENT_CONFLICT' || err?.code === 'ATTACHMENT_TIMEOUT') {
      return attachmentError(res, err.status, err.code, err.message);
    }
    // 500 不回显内部堆栈/路径细节。
    attachmentError(res, 500, 'ATTACHMENT_WRITE_FAILED', '附件元数据写入失败');
  }
});

/**
 * r26-G1:repair 写盘的 TOCTOU 双闸。根因:入口 409 检查到 rename 落盘之间有窗口,
 * 期间 CLI 追加的新行会被 repair 后的文件覆盖丢失。
 *   闸一(写前复查):原子改写前,再次确认会话无在跑进程(与入口 409 同判据,
 *     由调用方注入 checkRunning);
 *   闸二(mtime+size 双判):【r31 修正】stat 必须先于 readFile 拍基准 —— 旧实现先 read 再
 *     stat,「读文件期间 CLI 追加的新行」会同时抬高 read 之后的 stat 基准,而 raw 里没有它,
 *     改写前比对必通过 → 用旧内容覆盖 → 丢新行(备份也是旧内容,救不回)。先 stat 后 read,
 *     基准才是「读前快照」:读期间有写入则 now 尺寸/时间变大 → 判 stale → 放弃 repair
 *     (原文件逐字不动)。
 *   不选应用层锁:CLI 直写文件不经过 JS 层锁,锁不住真正的写入方;mtime+size 双判才是
 *   对文件系统事实的判定。残余窗口(mtime 秒级粒度下同秒同尺寸写入)理论存在,判为
 *   可接受;409 语义让用户可重试。
 * 【r209 起不自带备份】以前这里另写一份 `<file>.bak-<时刻>`(并由 gcRepairBackups 留 5 份),与调用方
 * 刚写的 `.histbak-<时刻>-<令牌>` 内容相同、纯属冗余(卡点 1 用户选 B),已删。备份由调用方先写好:
 * 产品代码只允许在 session-history.js 交给 runWithHistoryBackup 的改写回调里调用它(守卫单测
 * check-r209-histbak-wrapper.mjs 钉住);会话目录里早先留下的 `.bak-<时刻>` 按 r209 的保留规则清理。
 * 【r209 改写的内容必须与本次备份是同一份】调用方先写好备份再调它时,必须传 base = { stat, raw }:raw 是写进
 *   备份的原文,stat 是调用方与 raw 对应的基准(读出 raw 之前拍的快照,或与之 mtime+size 相同的一次)。传了 base:
 *   ①读到的原文与 base.raw 逐字对不上 → 判 stale、不改写(写备份那几秒里有第三方写入:按读到的内容改写,
 *     备份里就缺这些新行);内容逐字比对,读之前的任何改动都漏不过去;
 *   ②改写前的 mtime+size 复查以 base.stat 为基准,与 runSubmitLocked 非 repair 分支的「双闸之二」同一口径。
 *   残余窗口与双闸之二相同:读完到复查之间 mtime 粒度内的同尺寸写入,以及复查到 rename 之间。
 *   不传 base:自拍基准(先 stat 后 read),只保证读到的内容到改写前没被动过,不涉及任何备份。
 * 抽出为可测函数:file 任意路径(单测 /tmp 自建 jsonl,严禁碰真实 ~/.claude/projects),
 * checkRunning 注入。返回:
 *   { status:'ok', report, changed } | { status:'running' } | { status:'stale', report }(①对不上时 report 为 null)
 */
export async function repairSessionFileGuarded(file, checkRunning, base = null) {
  // r31:基准必须是读前快照(先 stat 再读,防读期间写入漏检);传了 base 就用调用方写备份时的那一个。
  const before = base ? base.stat : await stat(file);
  const raw = await readFile(file, 'utf-8');
  if (base && raw !== base.raw) return { status: 'stale', report: null }; // 原文件逐字未动
  const { lines, report } = repairOfficialCompat(raw.split('\n'));
  const changed = !!(report.emptyText || report.emptyThinking || report.droppedLines || report.relinked);
  if (!changed) return { status: 'ok', report, changed: false };
  if (checkRunning()) return { status: 'running' };
  const now = await stat(file);
  if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) {
    return { status: 'stale', report }; // 原文件逐字未动
  }
  await writeJsonlAtomic(file, lines.join('\n'));
  return { status: 'ok', report, changed: true };
}

// r220:删除会话时一并删除同名附属目录 <projects>/<目录名>/<编号>/(subagents/、tool-results/、custom-title.json 等,
// 都是命令行写的,CC-GUI 自己不往里写)。删除对象与先后顺序对照开发包 @anthropic-ai/claude-agent-sdk 0.3.318 的
// deleteSession:先删记录文件,再 rm(recursive、force)删 <编号>/,符号链接只删链接本身。
// 不直接调用 deleteSession:给了工作目录时,它把同一 git 仓库各工作树对应的目录也列为候选,当前目录那份不在或为 0 字节
// 就去删别的工作区目录里的同编号会话(Claude 桌面版切工作树会复制会话,这种布局真实存在);不给工作目录则在全部目录里
// 删找到的第一份。这里只按已校验的目录名定位,只删当前工作区目录这一份。开发包升级后,
// tests/unit/check-r220-session-delete.mjs 的版本号断言会变红,提示人工复核删法。
// 两条前提不满足就不动(记录文件照删,同改前):
//   1. 编号是 UUID 形态:safeId 放行任意名字,而同级还有命令行的自动记忆目录 memory/ 等别的数据;
//   2. 目录名不是 '.':join 会把 projects/. 归一成 projects 根,附属目录就落到 projects/<编号>/。
// 删不掉(Windows 上文件被占用、权限不足)只记一行日志(只记错误代码,不记路径),不改变删除会话的结果。
async function removeSessionSidecarDir(projectsDir, projectHash, sessionId) {
  if (!isSessionUuid(sessionId)) return;
  const projectDir = join(projectsDir, projectHash);
  if (dirname(projectDir) !== projectsDir) return;
  try {
    // maxRetries 是 Node 对 EBUSY / EPERM / ENOTEMPTY 等错误的内置重试,只在出错时生效;force:不存在不报错。
    await rm(join(projectDir, sessionId), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (e) {
    console.warn(`[session-delete] 删除会话时未能删附属目录:${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
  }
}

// r228(方案 1.7、接口 3.2.5):删会话之前等本后端为这个会话起的命令行进程真正退出。closePersistentForSession 只等到消息泵收尾,
// 命令行进程与它的进程登记随后才消失;不等的话,下面判断原生备份目录有没有进程在用时会把自己的进程也算进去。最多等 3 秒,
// 到点仍在就照常往下删会话记录(响应不变),原生备份随后按「登记里有存活进程」保留。
const CLI_EXIT_WAIT_MS = 3000;
async function waitCliExit(pids) {
  const until = Date.now() + CLI_EXIT_WAIT_MS;
  while (pids.some((pid) => processAlive(pid)) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
}

// r228(方案 1.7、接口 3.2.5):会话记录删掉之后连带删命令行的原生备份目录 ~/.claude/file-history/<编号>/(开发包 deleteSession
// 不删它)。同编号在 projects/ 下别处还有记录(多份记录共用一个备份目录)、命令行进程登记里有存活进程在用、或它不是真实目录 → 保留,
// 这些判断在 removeNativeBackupDir 里。编号不是会话编号形态的不动(同 removeSessionSidecarDir)。
// 失败与保留(已删、本来没有、别处还有记录三种除外)只记一行日志:编号前 8 位与原因,不记路径;不改变删除会话的结果。
async function removeNativeBackupForDeletedSession(sessionId) {
  if (!isSessionUuid(sessionId)) return;
  try {
    const { reason } = await removeNativeBackupDir(sessionId, { configDir: join(homedir(), '.claude') });
    if (!['removed', 'absent', 'transcript-elsewhere'].includes(reason)) {
      console.warn(`[file-history] 删除会话时保留了原生备份目录:sid=${sessionId.slice(0, 8)} reason=${reason}`);
    }
  } catch (e) {
    console.warn(`[file-history] 删除会话时未能处理原生备份目录:${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
  }
}

// r363 M2: 批量归档/删除公共上限、运行期安全超时覆写与元素校验去重纯函数
export const BATCH_ARCHIVE_MAX = 100;
export const BATCH_DELETE_MAX = 50;
export const BATCH_DELETE_BUDGET_DEFAULT_MS = 40_000;
export const BATCH_DELETE_BUDGET_MIN_MS = 200;
export const BATCH_DELETE_STOP_TIMEOUT_DEFAULT_MS = 8_000;
export const BATCH_DELETE_STOP_TIMEOUT_MIN_MS = 100;

function parseBoundedEnvMs(env, key, minMs, maxMs, fallbackMs) {
  const raw = env?.[key];
  if (raw == null || String(raw).trim() === '') return fallbackMs;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < minMs || n > maxMs) return fallbackMs;
  return Math.floor(n);
}

export function resolveBatchDeleteBudgetMs(env = process.env) {
  return parseBoundedEnvMs(
    env,
    'CGUI_BATCH_DELETE_BUDGET_MS',
    BATCH_DELETE_BUDGET_MIN_MS,
    BATCH_DELETE_BUDGET_DEFAULT_MS,
    BATCH_DELETE_BUDGET_DEFAULT_MS,
  );
}

export function resolveBatchDeleteStopTimeoutMs(env = process.env) {
  return parseBoundedEnvMs(
    env,
    'CGUI_BATCH_DELETE_STOP_TIMEOUT_MS',
    BATCH_DELETE_STOP_TIMEOUT_MIN_MS,
    BATCH_DELETE_STOP_TIMEOUT_DEFAULT_MS,
    BATCH_DELETE_STOP_TIMEOUT_DEFAULT_MS,
  );
}

export function normalizeBatchSessionItems(items, { platform = process.platform } = {}) {
  const validItems = [];
  const invalidFailed = [];
  const seen = new Set();
  let deduped = 0;

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof item.projectHash !== 'string' || typeof item.sessionId !== 'string') {
      invalidFailed.push({
        projectHash: '',
        sessionId: '',
        code: 'INVALID_SESSION_ITEM',
        error: '会话条目格式非法',
      });
      continue;
    }
    const projectHash = item.projectHash;
    const sessionId = item.sessionId.toLowerCase();
    if (!safeId(projectHash) || !safeId(sessionId)) {
      invalidFailed.push({
        projectHash: '',
        sessionId: '',
        code: 'INVALID_SESSION_ITEM',
        error: '会话标识格式非法',
      });
      continue;
    }
    const dedupeKey = `${platform === 'win32' ? projectHash.toLowerCase() : projectHash}:${sessionId}`;
    if (seen.has(dedupeKey)) {
      deduped += 1;
      continue;
    }
    seen.add(dedupeKey);
    validItems.push({ projectHash, sessionId });
  }
  return { validItems, invalidFailed, deduped };
}

async function runWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const results = new Array(list.length);
  const cap = Math.max(1, Math.min(limit, list.length));
  let cursor = 0;
  const runWorker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: cap }, runWorker));
  return results;
}

export async function archiveSingleSession(projectHash, sessionId, archived, {
  skipBroadcast = false,
  skipCacheInvalidate = false,
} = {}) {
  const projectDir = join(projectsRoot(), projectHash);
  const jsonl = join(projectDir, `${sessionId}.jsonl`);
  const marker = `${jsonl}.archived`;
  try {
    await stat(jsonl);
  } catch (e) {
    if (e?.code === 'ENOENT') {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: 'session not found' };
    }
    console.warn(`[session-archive] 访问会话文件失败 err=${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    return {
      ok: false,
      status: 500,
      code: 'ARCHIVE_FAILED',
      error: '无法访问会话文件',
    };
  }
  try {
    if (archived) {
      await writeFile(marker, String(Date.now()), 'utf-8');
      try { cancelSessionPredict(sessionId); } catch {}
    } else {
      try { await unlink(marker); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    }
    if (!skipCacheInvalidate) invalidateArchivedSessionsCache();
    if (!skipBroadcast) broadcastSessionFileChange(jsonl);
    return { ok: true, status: 200, archived: !!archived };
  } catch (e) {
    console.warn(`[session-archive] 更新归档状态失败 err=${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    return {
      ok: false,
      status: 500,
      code: 'ARCHIVE_FAILED',
      error: '无法更新归档状态',
    };
  }
}

function hasActiveSessionProcess(sid) {
  return hasLiveSessionSlot(sid)
    || sessionCliPids(sid).some((pid) => processAlive(pid))
    || hasActiveSideRewindsForSession(sid);
}

export async function deleteSingleSession(projectHash, rawSessionId, {
  skipBroadcast = false,
  skipCacheInvalidate = false,
  skipPrefsWrite = false,
  skipProcessStop = false,
  isSessionActive = null,
} = {}) {
  const sid = String(rawSessionId || '').toLowerCase();
  const file = join(projectsRoot(), projectHash, `${sid}.jsonl`);
  // r268 (R228-3): 进锁前先确认记录文件在当前 projectHash 下存在（防伪造 projectHash 误杀同名会话）
  try {
    await stat(file);
  } catch (e) {
    if (e?.code === 'ENOENT') {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', body: { error: 'session not found' }, error: 'session not found' };
    }
    console.warn(`[session-delete] 访问会话文件失败 err=${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    return { ok: false, status: 500, code: 'DELETE_FAILED', body: { error: '无法删除会话文件' }, error: '无法删除会话文件' };
  }
  if (!skipProcessStop) await abortSideRewindsForSession(sid);
  try { cancelSessionPredict(sid); } catch {}
  try { markSessionDeletedForPredict(sid); } catch {}
  const runDelete = async () => {
    if (!skipProcessStop) {
      const ownCliPids = sessionCliPids(sid);
      await closePersistentForSession(sid);
      try { cleanupSessionAutoDenialState(sid, { resetChain: true, reason: '会话已删除' }); } catch {}
      try { dropPendingForSession(sid, { reason: '会话已删除' }); } catch {}
      try { cleanupCuAccessForSession(sid); } catch {}
      await abortSideRewindsForSession(sid);
      await waitCliExit(ownCliPids);
    } else {
      // r363: skipProcessStop 路径进锁删盘前必须二次复检活跃状态，堵住批前探测到删盘间的 TOCTOU 竞态
      // 注意：sessionCliPids 包含 60s 宽限留存的已退 slot，必须配合 processAlive(pid) 仅拦截真存活 PID
      const stillActive = typeof isSessionActive === 'function'
        ? Boolean(isSessionActive(sid))
        : hasActiveSessionProcess(sid);
      if (stillActive) {
        return {
          ok: false,
          status: 503,
          code: 'SESSION_BUSY',
          body: { ok: false, code: 'SESSION_BUSY', error: '会话仍有活跃进程运行中，无法删除' },
          error: '会话仍有活跃进程运行中，无法删除',
        };
      }
      try { cleanupSessionAutoDenialState(sid, { resetChain: true, reason: '会话已删除' }); } catch {}
      try { dropPendingForSession(sid, { reason: '会话已删除' }); } catch {}
      try { cleanupCuAccessForSession(sid); } catch {}
    }
    let deletedJsonl = false;
    try {
      await unlink(file);
      deletedJsonl = true;
    } catch (e) {
      if (e.code === 'ENOENT') {
        return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', body: { error: 'session not found' }, error: 'session not found' };
      }
      console.warn(`[session-delete] 删除会话记录失败 err=${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
      return { ok: false, status: 500, code: 'DELETE_FAILED', body: { error: '无法删除会话文件' }, error: '无法删除会话文件' };
    }
    await removeSessionSidecarDir(projectsRoot(), projectHash, sid);
    await removeNativeBackupForDeletedSession(sid);
    try { await deleteRewindPoint(sid); } catch (e) {
      console.warn(`[rewind-point] 删除会话时未能删回退点:${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    try { await deleteTurnMetrics(sid); } catch (e) {
      console.warn(`[turn-metrics] 删除会话时未能删测速旁路:${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    for (const suffix of SESSION_SIDECAR_SUFFIXES) {
      try {
        await unlink(file + suffix);
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          console.warn(`[session-delete] 清理侧车标记(${suffix})失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
        }
      }
    }
    try { await unlink(join(homedir(), '.claude', 'sessions', `${sid}.json`)); } catch {}
    try { await forgetDeletedAutomationSession(sid); } catch (e) {
      console.warn(`[session-delete] 清理自动化会话关联失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    if (!skipPrefsWrite) {
      try { await removeSessionFromPrefs(sid); } catch {}
    }
    try { clearSubagentSessionBypass(sid); } catch {}
    try { await dropXsMessagesForSession(sid); } catch (e) {
      console.warn(`[xsession] 删除会话时未能清理以它为目标的跨会话消息:${String(e?.cause?.code || e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    try { await forgetXsSession(sid); } catch (e) {
      console.warn(`[xsession] 删除会话时未能清理它的发送档案:${String(e?.cause?.code || e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    let proposalExcludeIds = null;
    try {
      const propDel = await handleParentSessionDeleted(sid);
      if (propDel?.excludeSessionIds?.size) proposalExcludeIds = propDel.excludeSessionIds;
    } catch (e) {
      console.warn(`[subsession-proposals] 删除母会话时清理提案失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    try { await handleChildSessionDeleted(sid); } catch (e) {
      console.warn(`[subsession-proposals] 删除子会话时标记提案失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    try { await removeSideBranch(sid); } catch (e) {
      console.warn(`[side-branches] 删除会话时清理支线映射失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    try { await detachChildrenOf(sid, { excludeSessionIds: proposalExcludeIds }); } catch (e) {
      console.warn(`[side-branches] 删除父会话时解绑子支线失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    await dropSessionCheckpoints(sid);
    await dropSessionBackups(projectsRoot(), projectHash, sid);
    try { await deleteSessionArtifactStorage(projectHash, sid); } catch (e) {
      console.warn(`[artifacts] 删除会话时清理产物目录失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    // r376: 永久删除会话时同步清理该会话的服务商绑定记录（归档不清理，保留解档恢复）
    try { await deleteSessionProviderBinding(sid); } catch (e) {
      console.warn(`[session-providers] 删除会话时清理服务商绑定失败:${String(e?.code || e?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    if (!skipCacheInvalidate) invalidateArchivedSessionsCache();
    if (!skipBroadcast) broadcastSessionFileChange(file, 'unlink');
    return { ok: true, status: 200, body: { deleted: deletedJsonl } };
  };
  const out = isSessionIdShape(sid)
    ? await withSessionOp(file, 'delete', async () => runDelete())
    : await runDelete();
  if (out && out.ok === false && out.status === 503) {
    return {
      ok: false,
      status: 503,
      code: out.code || 'SESSION_BUSY',
      body: { ok: false, code: out.code, error: out.error },
      error: out.error || '会话正忙，请稍后重试',
    };
  }
  return out;
}

function sleepWithClear(ms) {
  let timer = null;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    clear: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export async function stopActiveSessionWithin(sid, deadlineMs, deps = {}) {
  const getCliPids = typeof deps.getCliPids === 'function' ? deps.getCliPids : sessionCliPids;
  const closePersistent = typeof deps.closePersistent === 'function' ? deps.closePersistent : closePersistentForSession;
  const abortRewinds = typeof deps.abortRewinds === 'function' ? deps.abortRewinds : abortSideRewindsForSession;
  const isPidAlive = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : processAlive;
  const isSlotAlive = typeof deps.isSlotAlive === 'function' ? deps.isSlotAlive : hasLiveSessionSlot;
  const isRewindAlive = typeof deps.isRewindAlive === 'function' ? deps.isRewindAlive : hasActiveSideRewindsForSession;

  const trackedPids = new Set(getCliPids(sid));
  const rem0 = Math.max(0, deadlineMs - Date.now());
  if (rem0 === 0) return { ok: false };

  let stopSettled = false;
  let closeTimedOut = false;
  const stopPromise = Promise.allSettled([
    Promise.resolve(closePersistent(sid, { timeoutMs: Math.max(50, rem0), forceFinishOnTimeout: false }))
      .then((r) => { if (r?.timedOut) closeTimedOut = true; }),
    Promise.resolve(abortRewinds(sid)),
  ]).finally(() => {
    stopSettled = true;
  });

  while (Date.now() < deadlineMs) {
    for (const pid of getCliPids(sid)) trackedPids.add(pid);
    const anyPidAlive = [...trackedPids].some((pid) => isPidAlive(pid));
    const slotAlive = isSlotAlive(sid);
    const rewindAlive = isRewindAlive(sid);
    if (stopSettled) {
      if (closeTimedOut) return { ok: false };
      if (!anyPidAlive && !slotAlive && !rewindAlive) return { ok: true };
    }
    const waitSlice = Math.min(40, Math.max(1, deadlineMs - Date.now()));
    const sleeper = sleepWithClear(waitSlice);
    try {
      if (!stopSettled) {
        await Promise.race([stopPromise, sleeper.promise]);
      } else {
        await sleeper.promise;
      }
    } finally {
      sleeper.clear();
    }
  }
  for (const pid of getCliPids(sid)) trackedPids.add(pid);
  const anyPidAlive = [...trackedPids].some((pid) => isPidAlive(pid));
  const slotAlive = isSlotAlive(sid);
  const rewindAlive = isRewindAlive(sid);
  if (stopSettled && !closeTimedOut && !anyPidAlive && !slotAlive && !rewindAlive) {
    return { ok: true };
  }
  return { ok: false };
}

/**
 * POST /api/sessions/batch-archive
 * r363 M2: 跨工作区批量归档/取消归档（上限 100 条，复用单条侧车逻辑，单次缓存刷新与聚合广播）。
 */
router.post('/sessions/batch-archive', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '公网受限模式下禁止批量归档会话' });
  }
  const { items, archived } = req.body || {};
  if (!Array.isArray(items) || items.length === 0 || items.length > BATCH_ARCHIVE_MAX || typeof archived !== 'boolean') {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_BATCH_INPUT',
      error: `参数错误：items 须为 1–${BATCH_ARCHIVE_MAX} 条数组且 archived 须为布尔值`,
    });
  }
  try {
    const { validItems, invalidFailed, deduped } = normalizeBatchSessionItems(items);
    const results = await runWithConcurrency(validItems, 4, async (item) => {
      const out = await archiveSingleSession(item.projectHash, item.sessionId, archived, {
        skipBroadcast: true,
        skipCacheInvalidate: true,
      });
      return { item, out };
    });

    const succeeded = [];
    const failed = [...invalidFailed];
    for (const { item, out } of results) {
      if (out?.ok) {
        succeeded.push({ projectHash: item.projectHash, sessionId: item.sessionId });
      } else {
        failed.push({
          projectHash: item.projectHash,
          sessionId: item.sessionId,
          code: out?.code || 'ARCHIVE_FAILED',
          error: out?.error || '归档失败',
        });
      }
    }

    invalidateArchivedSessionsCache();
    if (succeeded.length > 0) {
      broadcast({
        type: 'sessions-batch-changed',
        action: archived ? 'archive' : 'unarchive',
        projectHashes: [...new Set(succeeded.map((x) => x.projectHash))],
        sessionIds: succeeded.map((x) => x.sessionId),
      });
    }
    return res.json({
      ok: true,
      archived,
      total: succeeded.length + failed.length,
      deduped,
      succeeded,
      failed,
    });
  } catch (err) {
    console.warn(`[session-batch-archive] 批量归档失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    return res.status(500).json({ ok: false, code: 'BATCH_ARCHIVE_FAILED', error: '批量归档失败' });
  }
});

/**
 * POST /api/sessions/batch-delete
 * r363 M2: 跨工作区批量删除（上限 50 条，归属预检 + 仅活跃进程并发 8 停池 + 全流程共享软超时预算 + 批末单次 prefs GC 与聚合广播）。
 */
router.post('/sessions/batch-delete', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '公网受限模式下禁止批量删除会话' });
  }
  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0 || items.length > BATCH_DELETE_MAX) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_BATCH_INPUT',
      error: `参数错误：items 须为 1–${BATCH_DELETE_MAX} 条数组`,
    });
  }
  const batchStartedAt = Date.now();
  const budgetMs = resolveBatchDeleteBudgetMs();
  const stopTimeoutMs = resolveBatchDeleteStopTimeoutMs();
  const batchDeadline = batchStartedAt + budgetMs;

  try {
    const { validItems, invalidFailed, deduped } = normalizeBatchSessionItems(items);
    const failed = [...invalidFailed];
    const succeeded = [];

    // Step 1: 批前归属预检（仅确认 <projectsRoot>/<projectHash>/<sid>.jsonl 存在，防伪造 projectHash 误杀同名活进程）
    const rootDir = projectsRoot();
    const probeResults = await runWithConcurrency(validItems, 8, async (item) => {
      const file = join(rootDir, item.projectHash, `${item.sessionId}.jsonl`);
      try {
        await stat(file);
        return { item, exists: true };
      } catch (e) {
        if (e?.code === 'ENOENT') {
          return { item, exists: false, code: 'SESSION_NOT_FOUND', error: 'session not found' };
        }
        return { item, exists: false, code: 'DELETE_FAILED', error: '无法访问会话文件' };
      }
    });

    const existingItems = [];
    for (const r of probeResults) {
      if (r.exists) {
        existingItems.push(r.item);
      } else {
        failed.push({
          projectHash: r.item.projectHash,
          sessionId: r.item.sessionId,
          code: r.code,
          error: r.error,
        });
      }
    }

    // Step 2: 仅活跃进程/续接进程进入并发 8 停池（无活跃进程的空闲会话直接跳过停池）
    const activeItems = [];
    const idleItems = [];
    for (const item of existingItems) {
      if (hasActiveSessionProcess(item.sessionId)) activeItems.push(item);
      else idleItems.push(item);
    }

    const stoppedOkSet = new Set(idleItems);
    if (activeItems.length > 0) {
      const stopResults = await runWithConcurrency(activeItems, 8, async (item) => {
        const now = Date.now();
        if (now >= batchDeadline) {
          return { item, ok: false, timedOutByBudget: true };
        }
        const itemStopDeadline = Math.min(now + stopTimeoutMs, batchDeadline);
        const budgetCappedItem = batchDeadline < (now + stopTimeoutMs);
        const resStop = await stopActiveSessionWithin(item.sessionId, itemStopDeadline);
        if (resStop.ok) return { item, ok: true };
        const timedOutByBudget = budgetCappedItem && Date.now() >= batchDeadline;
        return { item, ok: false, timedOutByBudget };
      });
      for (const r of stopResults) {
        if (r.ok) {
          stoppedOkSet.add(r.item);
        } else if (r.timedOutByBudget) {
          failed.push({
            projectHash: r.item.projectHash,
            sessionId: r.item.sessionId,
            code: 'BATCH_TIMEOUT',
            error: '批量删除超时，已中止剩余会话，请稍后重试',
          });
        } else {
          failed.push({
            projectHash: r.item.projectHash,
            sessionId: r.item.sessionId,
            code: 'SESSION_BUSY',
            error: '会话进程正在退出，请稍后重试',
          });
        }
      }
    }

    // Step 3: 对已确认停稳的条目按原序串行删盘，并与批前停进程共享 batchDeadline 软预算
    const deleteQueue = existingItems.filter((item) => stoppedOkSet.has(item));
    for (let i = 0; i < deleteQueue.length; i += 1) {
      const item = deleteQueue[i];
      if (Date.now() >= batchDeadline) {
        for (let j = i; j < deleteQueue.length; j += 1) {
          const rest = deleteQueue[j];
          failed.push({
            projectHash: rest.projectHash,
            sessionId: rest.sessionId,
            code: 'BATCH_TIMEOUT',
            error: '批量删除超时，已中止剩余会话，请稍后重试',
          });
        }
        break;
      }
      const out = await deleteSingleSession(item.projectHash, item.sessionId, {
        skipProcessStop: true,
        skipBroadcast: true,
        skipCacheInvalidate: true,
        skipPrefsWrite: true,
      });
      if (out?.ok) {
        succeeded.push({ projectHash: item.projectHash, sessionId: item.sessionId });
      } else {
        failed.push({
          projectHash: item.projectHash,
          sessionId: item.sessionId,
          code: out?.code || 'DELETE_FAILED',
          error: out?.error || '无法删除会话文件',
        });
      }
    }

    // Step 4: 批末单次合并清理 prefs.json、单次缓存失效与单次聚合广播
    if (succeeded.length > 0) {
      try { await removeSessionsFromPrefs(succeeded.map((x) => x.sessionId)); } catch {}
      invalidateArchivedSessionsCache();
      broadcast({
        type: 'sessions-batch-changed',
        action: 'delete',
        projectHashes: [...new Set(succeeded.map((x) => x.projectHash))],
        sessionIds: succeeded.map((x) => x.sessionId),
      });
    }

    return res.json({
      ok: true,
      total: succeeded.length + failed.length,
      deduped,
      succeeded,
      failed,
    });
  } catch (err) {
    console.warn(`[session-batch-delete] 批量删除失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    return res.status(500).json({ ok: false, code: 'BATCH_DELETE_FAILED', error: '批量删除失败' });
  }
});

/**
 * DELETE /api/sessions/:sessionId?projectHash=...
 * Permanently removes the session jsonl, its <sessionId>/ directory (r220) + sidecar metadata.
 */
router.delete('/sessions/:sessionId', async (req, res) => {
  try {
    // R228-SEC-1:sessionId 统一转小写再比对/拼接,与落盘文件名大小写一致。
    const sid = req.params.sessionId.toLowerCase();
    const { projectHash } = req.query;
    if (!projectHash) return res.status(400).json({ error: 'projectHash required' });
    if (!safeId(projectHash) || !safeId(sid)) {
      return res.status(400).json({ error: 'invalid projectHash or sessionId' });
    }
    const out = await deleteSingleSession(projectHash, sid);
    res.status(out.status).json(out.body);
  } catch (err) {
    console.warn(`[session-delete] 删除会话失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    res.status(500).json({ error: '无法删除会话文件' });
  }
});

/**
 * POST /api/sessions/:sessionId/archive  { projectHash, archived: boolean }
 * Hide-from-default-list / restore. Implemented as a sibling marker file
 * `<sid>.jsonl.archived` so it survives across restarts and doesn't pollute
 * the jsonl itself. Empty file = archived; absence = active.
 */
router.post('/sessions/:sessionId/archive', async (req, res) => {
  try {
    const sid = String(req.params.sessionId || '').toLowerCase();
    const { projectHash, archived } = req.body || {};
    if (!projectHash) return res.status(400).json({ error: 'projectHash required' });
    if (!safeId(projectHash) || !safeId(sid)) {
      return res.status(400).json({ error: 'invalid projectHash or sessionId' });
    }
    const out = await archiveSingleSession(projectHash, sid, archived);
    if (!out.ok) {
      return res.status(out.status).json({ error: out.error });
    }
    res.json({ archived: out.archived });
  } catch (err) {
    console.warn(`[session-archive] 归档会话失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    res.status(500).json({ error: '无法更新归档状态' });
  }
});

/**
 * r209:设置 → 高级 →「存储清理」用的三条路由,替换旧的 GET / DELETE /api/bak-files(响应从「逐个 .bak 文件」
 * 变成「按会话汇总」,形态完全不同,沿用旧路径会让人误以为兼容)。这里只转交与回状态码;参数校验、列举、
 * 归属判定与删除都在 services/history-backup-retention.js。与删除会话接口同一个 router,受同一套访问密码与
 * 来源校验。全部清理与单个会话分成两条路由:客户端某处出错拼不出「全删」,必须明确请求 /all;不收请求体。
 *   GET    /api/history-backups                          → 列表
 *   DELETE /api/history-backups/all                      → 全部清理
 *   DELETE /api/history-backups/:projectHash/:sessionId  → 删一个会话的(两个参数由路由按 URL 解码)
 */
const histbakUnexpected = (res, code, e) => res.status(500).json({
  ok: false, code, error: `${code === 'HISTBAK_LIST_FAILED' ? '读取会话记录目录失败' : '清理失败'}(${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')})`,
});

router.get('/history-backups', async (req, res) => {
  try {
    const out = await listHistoryBackups(projectsRoot());
    res.status(out.status).json(out.body);
  } catch (e) { histbakUnexpected(res, 'HISTBAK_LIST_FAILED', e); }
});

router.delete('/history-backups/all', async (req, res) => {
  try {
    const out = await deleteAllHistoryBackups(projectsRoot());
    res.status(out.status).json(out.body);
  } catch (e) { histbakUnexpected(res, 'HISTBAK_DELETE_FAILED', e); }
});

router.delete('/history-backups/:projectHash/:sessionId', async (req, res) => {
  try {
    const out = await deleteSessionHistoryBackups(projectsRoot(), req.params.projectHash, req.params.sessionId);
    res.status(out.status).json(out.body);
  } catch (e) { histbakUnexpected(res, 'HISTBAK_DELETE_FAILED', e); }
});

// POST /api/project/purge { cwd } — 彻底清理某项目的 Claude 本地状态。
// 危险操作:调用 CLI `claude project purge -y <path>`,删除 ~/.claude/projects/<hash>
// 下的会话记录(.jsonl)与 memory/ 等 Claude 状态,不触碰项目源码(实测:-y 非交互,
// 退出码 0,源目录文件保留)。cwd 经 checkWorkspacePath 校验:$HOME 内直接放行;$HOME 外
// 但属于"已知 claude 工作区"(~/.claude/projects 有对应 hash)也放行——Windows 项目常在
// D:\ 等其他盘,纯 $HOME 门禁让删除项目报"清理失败:outside $HOME"(用户实报);能出现在
// 项目列表里的路径必然有 hash 目录,恰好被工作区例外覆盖。.. 段仍一律拒绝。
router.post('/project/purge', async (req, res) => {
  // 校验不改写(fable 审计 #4):checkWorkspacePath 可能返回 realpath/normalize 后的
  // 形态(mac /tmp→/private/tmp、Win junction/OneDrive),而 CLI 按【记录时的原始 cwd
  // 字符串】hash 匹配项目——传改写形态可能对不上 hash 清不掉。门禁用解析结果,CLI 用原串
  // (原串即项目列表反解出的记录形态)。
  const rawCwd = String(req.body?.cwd || '');
  let dir;
  // r243:门禁按真实路径判定;命令行按原串匹配项目(只删 ~/.claude 下的会话记录)。
  const gate = await checkWorkspacePath(rawCwd, { label: 'cwd', requireCanonical: true, legacy: true, mustExist: false });
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });
  dir = rawCwd;

  let proc;
  try {
    proc = claudeSpawn(['project', 'purge', '-y', dir], {
      stdio: ['ignore', 'pipe', 'pipe'], env: cleanChildEnv(), // r249a:不给 cwd = CC-GUI 自有空目录(家目录未必已信任;dir 已作为参数给出)
    });
  } catch (e) { return res.status(500).json({ error: 'spawn failed: ' + e.message }); }
  if (!proc.pid) { proc.on('error', () => {}); return res.status(500).json({ error: 'claude CLI not found' }); }

  let out = '', err = '', done = false;
  const finish = (status, data) => {
    if (done) return; done = true;
    clearTimeout(timer);
    try { proc.kill('SIGKILL'); } catch {}
    res.status(status).json(data);
  };
  const timer = setTimeout(() => finish(504, { error: 'purge 超时' }), 30_000);
  proc.stdout.on('data', (c) => { out += c.toString(); });
  proc.stderr.on('data', (c) => { err += c.toString(); });
  proc.on('close', (code) => {
    if (code === 0) invalidateArchivedSessionsCache();
    finish(code === 0 ? 200 : 500, { ok: code === 0, code, stdout: out.trim(), stderr: err.trim() });
  });
  proc.on('error', (e) => finish(500, { error: e.message }));
});

// GET /api/active-sessions — currently running Claude processes
router.get('/active-sessions', async (req, res) => {
  try {
    const sessions = await getActiveSessions();
    res.json(sessions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/session-ref { sessionId, projectHash } — @ 引用会话:把指定会话渲染成
// 精简 Markdown(用户/Claude 文本 + 工具调用一行摘要)写入 ~/.claude-gui/session-refs/<sid>.md,
// 返回绝对路径。前端把 `@<path>` 插进输入框,CLI 原生 @ 语法读文件即获得该会话上下文
// ——比直接塞 jsonl 省 token 且可读。超长会话保留最近 200KB(最近内容最相关)。
const SESSION_REFS_DIR = join(homedir(), '.claude-gui', 'session-refs');
router.post('/session-ref', async (req, res) => {
  const sessionId = String(req.body?.sessionId || '');
  const projectHash = String(req.body?.projectHash || '');
  if (!safeId(sessionId) || !safeId(projectHash)) return res.status(400).json({ error: 'invalid id' });
  try {
    const { messages } = await getSessionMessages(sessionId, projectHash);
    const parts = [];
    for (const m of messages) {
      if (m.type === 'user' && m.text) parts.push(`## 用户\n\n${m.displayText || m.text}`);
      else if (m.type === 'turn') {
        const body = (m.text || []).join('\n\n');
        const tools = (m.toolCalls || []).length ? `\n\n> 工具调用 ×${m.toolCalls.length}:${[...new Set(m.toolCalls.map((t) => t.name))].join(', ')}` : '';
        if (body || tools) parts.push(`## Claude\n\n${body}${tools}`);
      }
    }
    if (!parts.length) return res.status(400).json({ error: '该会话没有可引用的内容' });
    let md = `# 引用会话 ${sessionId}\n\n${parts.join('\n\n---\n\n')}\n`;
    const CAP = 200 * 1024;
    if (Buffer.byteLength(md) > CAP) {
      const buf = Buffer.from(md);
      md = `# 引用会话 ${sessionId}(超长,仅保留最近内容)\n\n…\n${buf.slice(buf.length - CAP).toString().replace(/^[^\n]*\n/, '')}`;
    }
    await mkdir(SESSION_REFS_DIR, { recursive: true });
    const target = join(SESSION_REFS_DIR, `${sessionId}.md`);
    await writeFile(target, md);
    res.json({ path: target });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/export-session { md, fileName?, targetPath? } — 把会话 Markdown 落盘。
// Tauri WKWebView 拦 blob URL 的 a[download](静默失败,用户报"导出点击没反应"),
// 所以 Tauri 环境改走这里落盘;浏览器环境仍用前端 blob 下载。
// targetPath:前端经系统"保存"对话框(@tauri-apps/plugin-dialog save)选的绝对路径,
// 用户明确指定保存位置(用户要求);不传则回落旧行为写 ~/Downloads/<fileName>。
router.post('/export-session', async (req, res) => {
  const md = String(req.body?.md || '');
  if (!md) return res.status(400).json({ error: 'md 必填' });
  try {
    let target;
    const tp = typeof req.body?.targetPath === 'string' ? req.body.targetPath.trim() : '';
    if (tp) {
      if (tp.includes('\0')) return res.status(400).json({ error: 'targetPath 非法' });
      // 分层门禁(用户拍板:导出要能存任意位置含 D 盘,Mac/Win 同):
      //  - 本机请求(桌面 app 原生保存对话框,isLocalReq)→ 任意绝对路径放行,仍拒 ../.
      //    段 + 强制 .md(防写成可执行/配置);
      //  - 局域网客户端 → 维持 $HOME 门禁(端点不设防时 authed 远端可覆盖别处 .md 的
      //    任意写防护,原威胁模型只针对远端)。
      if (isLocalReq(req)) {
        const segs = tp.split(/[\\/]+/);
        if (!isAbsolute(tp) || segs.some((s) => s === '.' || s === '..')) {
          return res.status(400).json({ error: 'targetPath 非法' });
        }
        target = resolve(tp);
      } else {
        // r243:先拼好扩展名再过门禁(只认家目录,按真实路径;H/lnk/x.md 这类经链接指向家目录外的 400),写到真实路径。
        const want = tp.toLowerCase().endsWith('.md') ? tp : `${tp}.md`;
        const gate = await checkWorkspacePath(want, { label: 'targetPath', requireCanonical: true, homeOnly: true, mustExist: false, legacy: true });
        if (!gate.ok) return res.status(gate.status).json({ error: gate.message });
        target = gate.real;
      }
      target = target.toLowerCase().endsWith('.md') ? target : target + '.md';
      await mkdir(dirname(target), { recursive: true });
    } else {
      // 文件名白名单:去路径分隔符与危险字符,只留中英文数字点横杠空格,强制 .md
      let fileName = String(req.body?.fileName || '会话.md')
        .replace(/[/\\]/g, '_')
        .replace(/[^\w一-龥.\-\s]/g, '')
        .trim()
        .slice(0, 120) || '会话.md';
      if (!fileName.toLowerCase().endsWith('.md')) fileName += '.md';
      const dir = join(homedir(), 'Downloads');
      await mkdir(dir, { recursive: true });
      target = join(dir, fileName);
    }
    await writeFile(target, md, 'utf-8');
    res.json({ ok: true, path: target });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 允许落盘的扩展名。**白名单不是装饰**:这个端点写的是任意字节,放开扩展名就等于
// 允许写 .command/.sh/.js 之类"落盘即可执行"的东西。genui 导出只需要这三种。
const EXPORT_EXTS = ['png', 'csv', 'json'];

// POST /api/export-file { base64, ext, fileName?, targetPath? } — 把二进制导出物落盘。
// r69 genui 图表导出用。与上面 /api/export-session **同一条通道、同一套门禁**,区别只在
// 载荷是 base64 二进制(PNG)而不是 Markdown 文本:Tauri 的 WKWebView 拦 blob URL 的
// a[download](点了没反应,会话导出当年就是为这个才加的后端落盘),所以 Tauri 环境下
// 前端拿系统保存对话框选路径 → 这里写盘;浏览器环境前端仍走 blob 下载,不进这里。
router.post('/export-file', async (req, res) => {
  const b64 = typeof req.body?.base64 === 'string' ? req.body.base64 : '';
  const ext = String(req.body?.ext || '').toLowerCase();
  if (!b64) return res.status(400).json({ error: 'base64 必填' });
  if (!EXPORT_EXTS.includes(ext)) return res.status(400).json({ error: '不支持的导出类型' });
  try {
    let target;
    const tp = typeof req.body?.targetPath === 'string' ? req.body.targetPath.trim() : '';
    if (tp) {
      if (tp.includes('\0')) return res.status(400).json({ error: 'targetPath 非法' });
      // 门禁与 /api/export-session 逐条相同:本机请求(桌面 app 的原生保存对话框)
      // 放行任意绝对路径但拒 ../. 段;局域网客户端仍锁在 $HOME 下。
      if (isLocalReq(req)) {
        const segs = tp.split(/[\\/]+/);
        if (!isAbsolute(tp) || segs.some((s) => s === '.' || s === '..')) {
          return res.status(400).json({ error: 'targetPath 非法' });
        }
        target = resolve(tp);
      } else {
        // r243:同上,先拼扩展名再过门禁(只认家目录,按真实路径),写到真实路径。
        const want = tp.toLowerCase().endsWith(`.${ext}`) ? tp : `${tp}.${ext}`;
        const gate = await checkWorkspacePath(want, { label: 'targetPath', requireCanonical: true, homeOnly: true, mustExist: false, legacy: true });
        if (!gate.ok) return res.status(gate.status).json({ error: gate.message });
        target = gate.real;
      }
      target = target.toLowerCase().endsWith(`.${ext}`) ? target : `${target}.${ext}`;
      await mkdir(dirname(target), { recursive: true });
    } else {
      let fileName = String(req.body?.fileName || `导出.${ext}`)
        .replace(/[/\\]/g, '_')
        .replace(/[^\w一-龥.\-\s]/g, '')
        .trim()
        .slice(0, 120) || `导出.${ext}`;
      if (!fileName.toLowerCase().endsWith(`.${ext}`)) fileName += `.${ext}`;
      const dir = join(homedir(), 'Downloads');
      await mkdir(dir, { recursive: true });
      target = join(dir, fileName);
    }
    await writeFile(target, Buffer.from(b64, 'base64'));
    res.json({ ok: true, path: target });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
