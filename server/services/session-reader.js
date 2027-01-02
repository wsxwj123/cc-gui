import { readdir, stat, lstat, readFile, realpath, open as openFile } from 'fs/promises';
import { accumulateUsage } from '../utils/usage-normalize.js';
import { attachUsageIssues } from './usage-issue-log.js';
import { existsSync } from 'fs';
import { join, basename, dirname, posix as posixPath, win32 as win32Path } from 'path';
import { isPathWithinRoot } from '../utils/safe-path.js';
import { homedir } from 'os';
import { createHash } from 'crypto';
import { getKnownAutomationSessionIds } from './automations-store.js';
import {
  isApprovedPlanToolCall,
  mergeEquivalentPlanToolCall,
  planSignature,
} from '../utils/plan.js';

import { SESSION_ID_SHAPE, isSessionIdShape } from '../utils/session-id-shape.js';

export { isApprovedPlanToolCall, SESSION_ID_SHAPE, isSessionIdShape };
import { parseJsonl, readJsonlEdges, scanJsonlRange, leadingRecordType } from '../utils/jsonl-parser.js';
// r207:子代理用量搬到 subagent-usage.js(逐转写缓存);readSubagentUsageForToolUse 原名从这里转出,已有调用方不改 import。
import { readSessionSubagentUsage, attachSubagentUsage, readAgentToolUseId, realModelName, listSubagentTranscripts } from './subagent-usage.js';
export { readSubagentUsageForToolUse } from './subagent-usage.js';
import { sliceMessagesForPage, HISTORY_ANCHOR_DEFAULT_LIMIT } from '../utils/history-pagination.js';
import { compactMessages } from '../utils/compact-history.js';
import { buildTurnIndex, estimateValueBytes, isRoundPrompt } from '../utils/turn-index.js';
import { buildHistoryStats } from '../utils/history-stats.js';
import {
  WF_SAFE_ID, WF_RUN_ID, WF_AGENT_ID, WF_TOOL_USE_ID,
  parseWorkflowLaunchText, parseWorkflowTranscriptDir,
} from '../utils/workflow-progress.js';
import { parseControlledPrompt } from '../utils/controlled-prompts.js';
import { scanProfile, PROFILE_VERSION } from './session-profile.js';
import { getEntry, getRawEntry, putEntry, ensureProjectLoaded, noteScan } from './session-index.js';
import { branchFilter, sdkDirOf, isRewindPointLive, sdkReadFailureOf, sdkBranchForeignTo, isPromptLine } from '../utils/session-branch.js';
import { isRefId } from '../utils/message-anchor.js';
// rewind-points.js 也从本文件取 isSessionIdShape(循环引用);双方都只在调用时用对方的函数声明,模块加载时不调用。
import { readRewindPoint, isRewindPointWellFormed, rewindPointPath } from './rewind-points.js';
import {
  projectDirNameOf, sameProjectDirName, sameDirectoryPath, realpathWithinLimit, REALPATH_TIMED_OUT, PROJECT_DIR_NAME_MAX,
  REALPATH_TIMEOUT_MS, workspaceDirPresent, isWindowsNetworkPath, readSidecarCwd, registeredCwdOf,
} from '../utils/safe-path.js';
import { aggregateTurnMetrics } from './turn-metrics.js';
import { loadTurnMetrics, metricsDir } from './turn-metrics-store.js';
import {
  hydrateSessionMediaFromRecords,
  registerSessionFileLocator,
} from './session-media-registry.js';

// r345: 依赖反转注册器（由 services/side-branches.js 顶层注入），避免 session-reader.js → side-branches.js → prefs.js/chat.js 循环导入。
let sideBranchPresenceChecker = null;
export function setSideBranchPresenceChecker(fn) {
  sideBranchPresenceChecker = typeof fn === 'function' ? fn : null;
}

// r114:Workflow 工具的 tool_result 上附一份 workflowRun —— 前端拉磁盘快照(重建历史
// 工作流视图)的唯一依据。两个来源:
//   ①结构化 toolUseResult(taskType === 'local_workflow',新会话都有,实证键集合:
//     status/taskId/taskType/workflowName/runId/summary/transcriptDir/scriptPath);
//   ②老会话没有 toolUseResult(或缺 runId)时,从 tool_result 正文里捞。
// 两条都不成 → 返回 null,调用方不加这个键(其余 tool_result 形状一字不变)。
// 【绝不】把 transcriptDir / 脚本路径这类本机绝对路径透给前端:只回从中解析出的
// projectHash / sid(解析不出就是 null,其余字段照给)。
// r198:这条工具结果是不是「前台命令被转到后台」。只看结构化字段(直播事件的 tool_use_result 与会话文件的
// toolUseResult 同形):用户转的 backgroundedByUser、为送达消息转的 backgroundedToDeliverMessage、前台超时自动转的
// timedOutAfterMs。只有 backgroundTaskId 而三者都没有的,是模型自己用后台方式起的命令,不算。chat.js 共用。
export function isMovedToBackgroundResult(toolUseResult) {
  const tur = toolUseResult && typeof toolUseResult === 'object' ? toolUseResult : null;
  if (!tur) return false;
  return tur.backgroundedByUser === true || tur.backgroundedToDeliverMessage === true || typeof tur.timedOutAfterMs === 'number';
}

function workflowRunOf(toolUseResult, content) {
  const tur = toolUseResult && typeof toolUseResult === 'object' ? toolUseResult : null;
  const isWorkflow = tur?.taskType === 'local_workflow';
  // 正文兜底只在正文里真有 workflows 路径段时才跑正则:runId 必须来自 `workflows/wf_…`
  // (契约也要求"正文能解析出 runId"才兜底),这个前置判据不改变结果,但省掉了对每条
  // 普通 Bash/Read 结果的三遍白扫(大会话几千条 tool_result)。
  // 正文先归一为字符串:缺 content 的 tool_result 传进来的是 undefined(上游 JSON.stringify
  // 对 undefined 返回 undefined),直接调字符串方法会抛 TypeError,且这条路径外层没有
  // try/catch → 一条坏块让整个会话历史 500。归一后它与"正文里没有 workflows"同路,
  // 不加 workflowRun、其余字段照给(与本轮改动前对同一记录的行为一致)。
  const text = typeof content === 'string' ? content : '';
  const fromText = (!isWorkflow || !tur.runId) && text.includes('workflows')
    ? parseWorkflowLaunchText(text) : null;
  if (!isWorkflow && !fromText?.runId) return null;
  const dir = tur?.transcriptDir || fromText?.transcriptDir || null;
  const loc = parseWorkflowTranscriptDir(dir);
  return {
    taskId: tur?.taskId ?? fromText?.taskId ?? null,
    runId: tur?.runId ?? fromText?.runId ?? null,
    workflowName: tur?.workflowName ?? null,
    projectHash: loc?.projectHash ?? null,
    sid: loc?.sid ?? null,
  };
}

// r116:tool_result 的内容块数组拆成「可读文字 + 图片列表」,与前端 client/src/utils/toolResult.js
// 的 extractToolResultText / extractToolResultImages 逐条同口径(流式与读历史同形)。此前数组一律
// JSON.stringify:图片进不了卡片,几十万字符的 base64 当正文塞进 <pre><Linkify> → 界面卡死。
// 字符串原样;数组/字符串以外的形态保持原逻辑(JSON.stringify,缺 content 仍是 undefined)。
// 不含图片不加 images 键(其余 tool_result 形状一字不变)。
// ── r132:图片载荷提取(与 client/src/utils/toolResult.js 的同名函数逐条同口径)──────────
// 有些 provider / 工具把图片塞进**文本**(`data:image/...;base64,…` 或
// `{"type":"image","file":{"base64":…}}`,甚至双层转义),以前整段当正文 → 用户看到满屏
// base64、看不到图(用户实报)。这里把载荷抽成 images 并从正文里摘掉;**不含图片载荷的字符串
// 一字不改**(反向锁见 tests/unit/check-r116-tool-result-shape.mjs)。
const MIN_IMAGE_PAYLOAD = 512;
const IMAGE_MIME_RE = /image\/(png|jpe?g|webp|gif|bmp|avif)/i;
const B64_RUN_RE = /[A-Za-z0-9+/]{512,}={0,2}/g;
const IMAGE_CONTEXT_RE = /image\/(png|jpe?g|webp|gif|bmp|avif)|"type"\s*:\s*"image"|\\"type\\"\s*:\s*\\"image\\"|"base64"|\\"base64\\"/i;

/** 已知图片格式的 base64 前缀 → mime;认不出返回 null(不用 atob/Buffer,两份拷贝逐字相同)。 */
function sniffMimeFromB64(b64) {
  const head = String(b64 || '').slice(0, 24);
  if (head.startsWith('iVBORw0KGgo')) return 'image/png';
  if (head.startsWith('/9j/')) return 'image/jpeg';
  if (head.startsWith('R0lGOD')) return 'image/gif';
  if (head.startsWith('UklGR')) return 'image/webp';
  if (head.startsWith('Qk')) return 'image/bmp';
  return null;
}

/** 字符串 → { images:[{mime,data}], rest }。认不出图片时 rest 与入参逐字相同。 */
/** 单层反转义(有些工具把 JSON 序列化了两次:`{\\"type\\":\\"image\\"…}`)。 */
function unescapeJsonOnce(t) {
  return String(t).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

/** 整个字符串就是一个 JSON 值时:按结构走一遍,抽图(含 file.base64 / source.data / MCP 形态)
 *  并把 text 字段当正文。返回 {images, rest} 或 null(不是 JSON / 没图)。 */
function jsonImageScan(src) {
  const t = String(src).trim();
  if (!/^[[{]/.test(t) || !/[}\]]$/.test(t)) return null;
  for (const cand of [t, unescapeJsonOnce(t)]) {
    let obj;
    try { obj = JSON.parse(cand); } catch { continue; }
    const images = [];
    const texts = [];
    const walk = (n, insideImg) => {
      if (Array.isArray(n)) { for (const x of n) walk(x, insideImg); return; }
      if (!n || typeof n !== 'object') return;
      const str = (v) => (typeof v === 'string' ? v : '');
      const data = str(n.source?.data || n.base64 || n.data || n.file?.base64);
      const typeStr = str(n.type);
      const looksImg = typeStr === 'image' || /^image\//.test(typeStr) || (insideImg && !!data);
      if (looksImg && data) {
        const mime = str(n.source?.media_type || n.mimeType || n.media_type || n.file?.type || (/^image\//.test(typeStr) ? typeStr : '')) || sniffMimeFromB64(data) || 'image/png';
        const dm = data.match(/^data:([\w.+-]+\/[\w.+-]+);base64,(.*)$/);
        images.push(dm
          ? { mime: dm[1].toLowerCase(), data: dm[2].replace(/\s+/g, '') }
          : { mime: mime.toLowerCase(), data });
        return;   // 同一棵子树里的内层 base64 不再重复认
      }
      if (typeof n.text === 'string') texts.push(n.text);
      for (const v of Object.values(n)) walk(v, false);
    };
    walk(obj, false);
    if (images.length) return { images, rest: texts.join('\n').trim() };
  }
  return null;
}

function splitImagePayloadsInString(input) {
  const src = typeof input === 'string' ? input : (input == null ? '' : String(input));
  if (src.length < 256) return { images: [], rest: src };
  const asJson = jsonImageScan(src);
  if (asJson) return asJson;
  const images = [];
  let rest = src.replace(/data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]{256,})/gi, (_m, mime, data) => {
    images.push({ mime: String(mime).toLowerCase(), data: String(data).replace(/\s+/g, '') });
    return '';
  });
  rest = rest.replace(B64_RUN_RE, (run, offset) => {
    const around = rest.slice(Math.max(0, offset - 400), offset + run.length + 400);
    if (!IMAGE_CONTEXT_RE.test(around)) return run;
    const hit = around.match(IMAGE_MIME_RE);
    images.push({ mime: hit ? `image/${hit[1].toLowerCase()}` : (sniffMimeFromB64(run) || 'image/png'), data: run });
    return '';
  });
  if (!images.length) return { images: [], rest: src };
  const cleaned = rest
    .replace(/data:image\/[\w.+-]+;base64,\s*/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // 摘完剩下的是**普通散文**就原样留(不许把"图在这:…完事"这种短句吞掉);
  // 只有当它长得像 JSON 脚手架时,才按"去掉键名后还剩多少可读内容"决定要不要留。
  if (!/[{[\"]/.test(cleaned)) return { images, rest: cleaned };
  const stripped = cleaned.replace(/"(?:type|source|base64|data|media_type|mimeType|file|file_path|dimensions|originalSize|displayWidth|displayHeight|image|text)"\s*:?/g, '');
  const meaningful = stripped.replace(/[\s{}[\]",:\\]+/g, '');
  const hasCJK = /[\u4e00-\u9fff]/.test(meaningful);
  return { images, rest: (hasCJK || meaningful.length >= 24) ? cleaned : '' };
}

function toolResultBody(content) {
  const fromBlocks = (blocks) => blocks
    .filter((b) => b && (b.type === 'image' || typeof b.data === 'string'))
    .map((b) => ({ mime: b.source?.media_type || b.mimeType || 'image/png', data: b.source?.data || b.data || '' }))
    .filter((b) => b.data);
  if (typeof content === 'string') {
    const { images, rest } = splitImagePayloadsInString(content);
    return images.length ? { content: rest, images } : { content };
  }
  if (!Array.isArray(content)) return { content: JSON.stringify(content) };
  const text = content
    .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
    .map((b) => splitImagePayloadsInString(b.text || '').rest)
    .join('\n');
  const images = fromBlocks(content);
  for (const b of content) {
    if (b && typeof b.text === 'string') images.push(...splitImagePayloadsInString(b.text).images);
  }
  return images.length ? { content: text, images } : { content: text };
}

// L4: 附件元数据 sidecar。cc CLI 的 jsonl 由 CLI 写,GUI 无法注入 attachments 字段,
// 改用旁路文件按 textHash 索引,session-reader 读历史消息时 merge 回来。
function attachmentsSidecarPath(sessionId) {
  return join(homedir(), '.claude-gui', 'attachments', `${sessionId}.json`);
}
export function attachmentTextHash(text) {
  return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}
// R07 起 sidecar 有两套索引：新写入按 sessionId+messageId(sidecar.messages)，旧条目按正文哈希
// (顶层其余键)。两者都读，身份索引优先 —— 相同正文的两次独立提交才不会互相串附件。
async function readAttachmentsSidecar(sessionId) {
  try {
    const buf = await readFile(attachmentsSidecarPath(sessionId), 'utf-8');
    const d = JSON.parse(buf);
    if (!d || typeof d !== 'object' || Array.isArray(d)) return { byHash: {}, byMessageId: {} };
    const { messages, ...byHash } = d;
    const byMessageId = (messages && typeof messages === 'object' && !Array.isArray(messages)) ? messages : {};
    return { byHash, byMessageId };
  } catch { return { byHash: {}, byMessageId: {} }; }
}

// 消息视觉身份优先：该人工提交的 uuid / steerUuid 命中新索引就直接用它；
// 命中不了才退回旧的 textHash 条目(无 messageId 的历史数据与客户端尚未拿到 CLI uuid 的普通发送)。
export function attachmentMetaForIdentities(sidecar, identities, text) {
  for (const identity of Array.isArray(identities) ? identities : []) {
    if (typeof identity === 'string' && identity && sidecar?.byMessageId?.[identity]) {
      return sidecar.byMessageId[identity];
    }
  }
  return sidecar?.byHash?.[attachmentTextHash(text)] || null;
}

// 元数据 → 消息字段。空附件数组(合法的「无附件」写入)不注入 attachments/displayText，
// 否则气泡会把 displayText 当成正文渲染成空壳。
export function attachmentMessageFields(sidecar, identities, text) {
  const meta = attachmentMetaForIdentities(sidecar, identities, text);
  if (!meta) return {};
  const attachments = Array.isArray(meta.attachments) ? meta.attachments : [];
  if (!attachments.length) return {};
  return {
    attachments,
    ...(typeof meta.displayText === 'string' ? { displayText: meta.displayText } : {}),
  };
}

// r223(接口 3.8):命令行把排着的几条合成一个提问时,提问行的 uuid 是最后一条的交付编号,其余几条的编号按顺序记在
// mergedSendUuids。提问行的这个字段是非空数组、每个元素合 REF_ID 时返回它的副本(顺序不变),否则 null(按普通提问行处理)。
export function mergedSendUuidsOf(record) {
  const ids = record?.mergedSendUuids;
  if (!Array.isArray(ids) || !ids.length || !ids.every(isRefId) || !isPromptLine(record)) return null;
  return ids.slice();
}

// r223(接口 3.8):合批提问行的附件。按 identities 逐个查身份索引,找到的附件按这个顺序接成一个列表;调用处按推入顺序给
// (mergedSendUuids 依次在前、提问行自己的 uuid 最后,与气泡里各段文字的先后一致)。一个都没找到 → 与 attachmentMessageFields 相同(退回正文哈希)。找到时不注入 displayText:每份
// displayText 只对应合批里的一条,气泡要显示记录里的全文(接口 3.9.8)。
export function mergedAttachmentFields(sidecar, identities, text) {
  const byId = sidecar?.byMessageId;
  const attachments = [];
  let matched = false;
  for (const identity of new Set(Array.isArray(identities) ? identities : [])) {
    if (typeof identity !== 'string' || !identity || !byId || !Object.hasOwn(byId, identity)) continue;
    const meta = byId[identity];
    if (!meta || typeof meta !== 'object') continue;
    matched = true;
    if (Array.isArray(meta.attachments)) attachments.push(...meta.attachments);
  }
  if (!matched) return attachmentMessageFields(sidecar, identities, text);
  return attachments.length ? { attachments } : {};
}

const HOME = homedir();

// Directories that are claude/GUI infrastructure or transient scratch — not real
// user projects. They otherwise clutter the project list (e.g. ~/.claude/dispatcher
// agent state, ~/.claude/channels bots, ~/.claude-mem observer sessions, /tmp
// scratch dirs, and folders that were deleted/moved so their cwd no longer exists).
// r243(R217-3、R221-1):存在性改异步,每项限时 500 毫秒并走按卷熔断,超时或卷卡住按存在处理(网络盘慢时工作区照常显示,
// 用户 2026-12-16 定);Windows 网络共享形态不碰盘、按存在处理(列工作区不再自动连到路径里的主机)。
async function isNonProjectPath(p) {
  if (!p) return true;
  if (!(await workspaceDirPresent(p))) return true;                     // deleted / moved (stale cwd)
  if (p === '/') return true;                                            // filesystem root
  if (p === '/tmp' || p.startsWith('/tmp/') || p.startsWith('/private/tmp')) return true;
  // 反斜杠归一后再比:Windows 上 cwd 是 C:\Users\X\.claude\... 形态,直接拿 `${HOME}/.claude`
  // (含正斜杠)永远匹配不上 → 内部目录混进项目列表。归一为正斜杠统一判断。
  const n = p.replace(/\\/g, '/');
  const h = HOME.replace(/\\/g, '/');
  if (n === `${h}/.claude` || n.startsWith(`${h}/.claude/`)) return true;       // ~/.claude/* internals
  if (n === `${h}/.claude-mem` || n.startsWith(`${h}/.claude-mem/`)) return true; // claude-mem state
  return false;
}

/**
 * r31:判一个项目路径是否该按 worktree 处理——即「别的会话/子代理在某个项目内部开出的
 * 临时工作目录」。这类目录(如 <repo>/.scratch/m6-check/ws-A-…、<repo>/.tmp/…)一跑会话
 * 就会在 ~/.claude/projects 里留一格,但它们不是用户的项目;用户选定:按 worktree 处理,
 * 默认不显示,打开「显示 worktree」才出现。纯字符串判据,零磁盘 IO。
 *
 * 判据(满足其一):
 *   1. 命中既有 worktree 形态:路径含 `-worktrees/` 或 `/.claude/worktrees/`
 *      (GUI 建的树在 <repo名>-worktrees/ 下,CLI agent 自动建的在 <repo>/.claude/worktrees/ 下);
 *   2. 严格位于【另一个已列项目】路径之内,且相对路径里含以 "." 开头的路径段。
 * 反斜杠归一兼容 Windows;比较前各自去尾部斜杠;大小写不敏感(macOS/Windows 文件系统
 * 本身不区分大小写,同一目录的两种写法必须判成同一条)。O(n²) 只是字符串比较,项目
 * 列表量级(百级)可忽略,不做任何额外读盘。
 */
export function isInternalWorktreePath(realPath, listedPaths) {
  const p = String(realPath ?? '').replace(/\\/g, '/');
  if (!p) return false;
  if (/-worktrees\//.test(p) || /\/\.claude\/worktrees\//.test(p)) return true;
  const target = p.toLowerCase().replace(/\/+$/, '');
  for (const other of listedPaths ?? []) {
    const parent = String(other ?? '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    if (!parent || parent === target || !target.startsWith(`${parent}/`)) continue;
    if (target.slice(parent.length + 1).split('/').some((seg) => seg.startsWith('.'))) return true;
  }
  return false;
}

const MANAGED_WT_PATH_RE = /[\\/][^\\/]+-worktrees[\\/]/i;
const CLAUDE_WT_PATH_RE = /[\\/]\.claude[\\/]worktrees[\\/]/i;

/**
 * r333: 零 git 派生计算单条会话记录的 Worktree 标识与分支名：
 * - 命中 `-worktrees/` 或 `/.claude/worktrees/` 判为 isWorktree: true；
 * - 优先取会话记录里的 gitBranch；
 * - 仅对托管 `-worktrees/<name>` 路径无记录分支时按末段回退 `gui/<末段>`，绝不对 `.claude/worktrees/` 或普通外部路径臆测。
 */
export function deriveSessionWorktreeMeta(sessionCwd, recordedGitBranch) {
  const p = String(sessionCwd ?? '');
  if (!p) return { isWorktree: false, worktreeBranch: null };
  const isManaged = MANAGED_WT_PATH_RE.test(p);
  const isWorktree = isManaged || CLAUDE_WT_PATH_RE.test(p);
  if (!isWorktree) return { isWorktree: false, worktreeBranch: null };
  const recorded = typeof recordedGitBranch === 'string' && recordedGitBranch.trim() ? recordedGitBranch.trim() : null;
  if (recorded) return { isWorktree: true, worktreeBranch: recorded };
  if (isManaged) {
    const cleaned = p.replace(/[/\\]+$/, '');
    const segs = cleaned.split(/[/\\]/).filter(Boolean);
    const leaf = segs[segs.length - 1];
    if (leaf) return { isWorktree: true, worktreeBranch: `gui/${leaf}` };
  }
  return { isWorktree: true, worktreeBranch: null };
}

// readSidecarCwd(读 .cgui-meta.json 登记的 cwd)r243 起挪到 safe-path.js,与门禁核对登记的上级共用。

/**
 * Extract the exact launch cwd from a session jsonl's head records.
 *
 * NOTE: the CLI does NOT put cwd on the `system` record — in real jsonl the
 * `cwd` field rides on `attachment` / `user` / `assistant` records (verified
 * against live data: first cwd appears around line 3 on an `attachment`). The
 * old `type === 'system'` filter therefore returned null on essentially every
 * real session, which silently disabled both the de-collision filter and the
 * Unicode-cwd recovery. Match ANY record that carries a string cwd — the first
 * hit is the launch cwd (records written after the model cds elsewhere carry
 * the new cwd, so only the first one is the launch cwd).
 *
 * r228:也是「会话工作目录」(接口 3 开头)的取法,file-rewind.js 与 file-history-restore.js 传整份解析好的记录,找到第一条即停。
 * 与 utils/session-branch.js 的 sdkDirOf 不同:sdkDirOf 取最后一条带 cwd 的记录(给开发包的 dir 用),模型中途 `cd 子目录`
 * 之后它跟着变成子目录;这里取第一条,与 chat.js readHistoricalContextMeta 起进程用的启动目录同一规则,中途换目录不影响。
 * 命令行备份登记里的相对路径以启动目录为基准。没有带 cwd 的记录时 null。
 */
export function cwdFromHead(head) {
  return head.find((r) => typeof r?.cwd === 'string' && r.cwd)?.cwd || null;
}

const CLAUDE_DIR = join(homedir(), '.claude');
const PROJECTS_DIR = join(CLAUDE_DIR, 'projects');
const SESSIONS_DIR = join(CLAUDE_DIR, 'sessions');

// r302: 自动化会话 0 字节侧车标记后缀与统一侧车清理列表（供 runner 写入、reader 识别与 sessions DELETE 清理共用）
export const AUTOMATION_MARKER_SUFFIX = '.automation';
export const SESSION_SIDECAR_SUFFIXES = Object.freeze(['.archived', AUTOMATION_MARKER_SUFFIX]);

const ACCESS_DENIED_ERR_CODES = new Set(['EACCES', 'EPERM']);
const PINNED_POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * r302: 跨平台路径边界判定（目标必须严格位于 rootDir 内部；Windows 统一小写）。
 */
export function isPathInsideDir(targetPath, rootDir, { platform = process.platform } = {}) {
  if (typeof targetPath !== 'string' || typeof rootDir !== 'string' || !targetPath || !rootDir) return false;
  if (targetPath.includes('\0') || rootDir.includes('\0')) return false;
  const pathMod = platform === 'win32' ? win32Path : posixPath;
  let base = pathMod.resolve(rootDir);
  let target = pathMod.resolve(targetPath);
  if (platform === 'win32') {
    base = base.toLowerCase();
    target = target.toLowerCase();
  }
  const rel = pathMod.relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || pathMod.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function hasControlChar(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

export function isSafeProjectDirSegment(name) {
  if (typeof name !== 'string' || !name || name.length > 256) return false;
  if (name === '.' || PINNED_POISON_KEYS.has(name)) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes(':') || hasControlChar(name)) return false;
  return true;
}

async function probePinnedInDir(sessionId, dirName, projectsDir) {
  if (!isSafeProjectDirSegment(dirName)) return { status: 'missing' };
  const projectDir = join(projectsDir, dirName);
  if (!isPathInsideDir(projectDir, projectsDir)) return { status: 'missing' };
  let dirSt;
  try {
    dirSt = await lstat(projectDir);
  } catch (err) {
    if (ACCESS_DENIED_ERR_CODES.has(err?.code)) return { status: 'denied', projectHash: dirName };
    return { status: 'missing' };
  }
  if (dirSt.isSymbolicLink()) return { status: 'symlink' };
  if (!dirSt.isDirectory()) return { status: 'missing' };
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  if (!isPathInsideDir(filePath, projectDir)) return { status: 'missing' };
  let fileSt;
  try {
    fileSt = await lstat(filePath);
  } catch (err) {
    if (ACCESS_DENIED_ERR_CODES.has(err?.code)) return { status: 'denied', projectHash: dirName };
    return { status: 'missing' };
  }
  if (fileSt.isSymbolicLink()) return { status: 'symlink' };
  if (!fileSt.isFile()) return { status: 'missing' };
  return { status: 'found', projectHash: dirName, projectDir, filePath, stat: fileSt };
}

/**
 * r302: 异步定位置顶会话的真实非软链 .jsonl 文件（双层 lstat 防护 + 失效索引回落 + 精确区分 ENOENT vs EACCES/EPERM）。
 */
export async function locatePinnedSessionFile(
  sessionId,
  hintedHash = '',
  projectsDir = join(homedir(), '.claude', 'projects'),
  sharedDirs = null,
) {
  if (!isSessionIdShape(sessionId)) return { status: 'invalid' };
  const hinted = typeof hintedHash === 'string' && isSafeProjectDirSegment(hintedHash) ? hintedHash : '';
  if (hinted) {
    const first = await probePinnedInDir(sessionId, hinted, projectsDir);
    if (first.status === 'found' || first.status === 'denied') return first;
    if (first.status === 'symlink') return { status: 'missing' };
  }

  let dirNames = [];
  if (sharedDirs && sharedDirs.loaded) {
    if (sharedDirs.denied) return { status: 'denied', projectHash: hinted };
    dirNames = sharedDirs.dirs;
  } else {
    try {
      const entries = await readdir(projectsDir, { withFileTypes: true });
      dirNames = entries
        .filter((e) => !e.isSymbolicLink() && e.isDirectory() && isSafeProjectDirSegment(e.name))
        .map((e) => e.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (sharedDirs) {
        sharedDirs.loaded = true;
        sharedDirs.denied = false;
        sharedDirs.dirs = dirNames;
      }
    } catch (err) {
      if (ACCESS_DENIED_ERR_CODES.has(err?.code)) {
        if (sharedDirs) {
          sharedDirs.loaded = true;
          sharedDirs.denied = true;
          sharedDirs.dirs = [];
        }
        return { status: 'denied', projectHash: hinted };
      }
      if (sharedDirs) {
        sharedDirs.loaded = true;
        sharedDirs.denied = false;
        sharedDirs.dirs = [];
      }
      return { status: 'missing' };
    }
  }

  const candidates = hinted ? dirNames.filter((d) => d !== hinted) : dirNames;
  let bestFound = null;
  let bestFoundIdx = Infinity;
  let anyDenied = false;
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(SMALL_READ_LIMIT, candidates.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= candidates.length || i >= bestFoundIdx) return;
      const res = await probePinnedInDir(sessionId, candidates[i], projectsDir);
      if (res.status === 'found') {
        if (i < bestFoundIdx) {
          bestFoundIdx = i;
          bestFound = res;
        }
      } else if (res.status === 'denied') {
        anyDenied = true;
      }
    }
  }));
  if (bestFound) return bestFound;
  // 回落扫盘仅确认存在拒访目录（防误清可能藏在其中的置顶项），严禁把无关目录名错挂给该会话
  if (anyDenied) return { status: 'denied', projectHash: hinted || '' };
  return { status: 'missing' };
}

async function hasRegularSidecar(pathStr) {
  try {
    const st = await lstat(pathStr);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function buildPinnedSessionItem(sid, loc, { projectsDir, knownAutoIds }) {
  const idxHash = projectsDir === PROJECTS_DIR ? loc.projectHash : null;
  let prof;
  try {
    prof = await loadProfile(loc.filePath, loc.stat, 'full', idxHash);
  } catch (err) {
    if (ACCESS_DENIED_ERR_CODES.has(err?.code)) {
      return { sessionId: sid, projectHash: loc.projectHash, accessDenied: true };
    }
    return null;
  }
  const [archived, hasAutoMarker, sidecarCwd] = await Promise.all([
    hasRegularSidecar(`${loc.filePath}.archived`),
    hasRegularSidecar(`${loc.filePath}${AUTOMATION_MARKER_SUFFIX}`),
    prof.cwd40 ? Promise.resolve(null) : readSidecarCwd(loc.projectDir),
  ]);
  const projectPath = prof.cwd40 || sidecarCwd || decodeProjectHash(loc.projectHash);
  const isAutomation = hasAutoMarker || knownAutoIds.has(sid.toLowerCase());
  return {
    sessionId: sid,
    projectHash: loc.projectHash,
    projectPath,
    firstPrompt: prof.firstUserText200 || '',
    customTitle: prof.customTitle || '',
    aiTitle: prof.aiTitle || '',
    messageCount: prof.totalLines,
    startTime: prof.firstUserTs || new Date(loc.stat.birthtimeMs).toISOString(),
    lastActivity: prof.lastTs || new Date(loc.stat.mtimeMs).toISOString(),
    model: prof.tailAssistantModel || prof.headAssistantModel || null,
    archived,
    isAutomation,
  };
}

/**
 * r302: 异步速查置顶会话元数据（全量或按 projectHash 定向刷新；双层 lstat 防软链；零 filePath 泄露）。
 */
export async function resolvePinnedSessionItems(sessionIds, sessionProjects, opts = {}) {
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 100;
  const projectsDir = typeof opts.projectsDir === 'string' && opts.projectsDir
    ? opts.projectsDir
    : join(homedir(), '.claude', 'projects');
  const targetHash = typeof opts.projectHash === 'string' ? opts.projectHash : '';
  const validIds = [];
  const seen = new Set();
  for (const id of Array.isArray(sessionIds) ? sessionIds : []) {
    if (typeof id !== 'string' || !isSessionIdShape(id) || seen.has(id)) continue;
    seen.add(id);
    validIds.push(id);
    if (validIds.length >= limit) break;
  }
  if (validIds.length === 0) return [];

  const knownAutoIds = await getKnownAutomationSessionIds();

  if (targetHash) {
    if (!isSafeProjectDirSegment(targetHash)) return [];
    const targetDir = join(projectsDir, targetHash);
    if (!isPathInsideDir(targetDir, projectsDir)) return [];
    let dirSt;
    try {
      dirSt = await lstat(targetDir);
    } catch (err) {
      if (ACCESS_DENIED_ERR_CODES.has(err?.code)) {
        const deniedOut = [];
        for (const sid of validIds) {
          const mapped = sessionProjects && Object.hasOwn(sessionProjects, sid) ? sessionProjects[sid] : '';
          if (mapped === targetHash) {
            deniedOut.push({ sessionId: sid, projectHash: targetHash, accessDenied: true });
          }
        }
        return deniedOut;
      }
      return [];
    }
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];

    const items = await mapLimit(validIds, SMALL_READ_LIMIT, async (sid) => {
      const filePath = join(targetDir, `${sid}.jsonl`);
      if (!isPathInsideDir(filePath, targetDir)) return null;
      let fileSt;
      try {
        fileSt = await lstat(filePath);
      } catch (err) {
        if (ACCESS_DENIED_ERR_CODES.has(err?.code)) {
          const mapped = sessionProjects && Object.hasOwn(sessionProjects, sid) ? sessionProjects[sid] : '';
          if (mapped === targetHash) {
            return { sessionId: sid, projectHash: targetHash, accessDenied: true };
          }
        }
        return null;
      }
      if (fileSt.isSymbolicLink() || !fileSt.isFile()) return null;
      return buildPinnedSessionItem(
        sid,
        { projectHash: targetHash, projectDir: targetDir, filePath, stat: fileSt },
        { projectsDir, knownAutoIds },
      );
    });
    return items.filter(Boolean);
  }

  const sharedDirs = { loaded: false, dirs: [], denied: false };
  const items = await mapLimit(validIds, SMALL_READ_LIMIT, async (sid) => {
    const hinted = sessionProjects && Object.hasOwn(sessionProjects, sid) && typeof sessionProjects[sid] === 'string'
      ? sessionProjects[sid]
      : '';
    const loc = await locatePinnedSessionFile(sid, hinted, projectsDir, sharedDirs);
    if (loc.status === 'denied') {
      return { sessionId: sid, projectHash: loc.projectHash || '', accessDenied: true };
    }
    if (loc.status !== 'found') return null;
    return buildPinnedSessionItem(sid, loc, { projectsDir, knownAutoIds });
  });
  return items.filter(Boolean);
}

// ── 会话 jsonl 里的标题行 ────────────────────────────────────────────────────
// CLI/SDK 把标题作为独立记录追加进会话 jsonl(无 uuid/timestamp,同一文件可有多行,
// 后写胜出):
//   {"type":"custom-title","customTitle":"...","sessionId":"..."}  手动改名(renameSession)
//   {"type":"ai-title","aiTitle":"...","sessionId":"..."}          CLI 首轮后自动生成
// **两者必须分开取**:SDKSessionInfo.customTitle 把 ai-title 也塞进同一个字段,照抄它
// 会让自动标题覆盖用户手改。GUI 的优先级链靠区分两者(见 client/src/utils/sessionTitle.js)。
// customTitle 为空串 = 用户清空了自定义标题(SDK 的 renameSession 拒绝空标题,清空由
// prefs.js 自己追加空行表达),按"无"处理。
// 回退时补回标题行的认法在 server/utils/session-title-carry.js,改这里时一起看。
function takeTitleLine(raw, acc) {
  if (!raw.includes('"custom-title"') && !raw.includes('"ai-title"')) return;
  try {
    const r = JSON.parse(raw);
    if (r?.type === 'custom-title' && typeof r.customTitle === 'string') acc.customTitle = r.customTitle.trim();
    else if (r?.type === 'ai-title' && typeof r.aiTitle === 'string') acc.aiTitle = r.aiTitle.trim();
  } catch {}
}

/** 单个会话文件的标题行(不需要整份会话时用;edgeSize 0 = 只扫行不解析头尾)。 */
export async function readSessionTitles(filePath) {
  const acc = { customTitle: '', aiTitle: '' };
  try { await readJsonlEdges(filePath, 0, (raw) => takeTitleLine(raw, acc)); } catch {}
  return acc;
}

async function resolveSessionFileInProject(dirName, sessionId, { rejectSymlink = false, projectsRealRoot = null } = {}) {
  if (typeof dirName !== 'string' || !PROJECT_DIR_NAME_RE.test(dirName)) return null;
  if (!rejectSymlink) {
    const p = join(PROJECTS_DIR, dirName, `${sessionId}.jsonl`);
    return existsSync(p) ? p : null;
  }
  let baseRoot = projectsRealRoot;
  if (!baseRoot) {
    try { baseRoot = await realpath(PROJECTS_DIR); } catch { return null; }
  }
  const dirPath = join(baseRoot, dirName);
  let dirStat;
  try { dirStat = await lstat(dirPath); } catch { return null; }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  let realDir;
  try { realDir = await realpath(dirPath); } catch { return null; }
  if (!isPathWithinRoot(baseRoot, realDir) || realDir === baseRoot) return null;
  const filePath = join(realDir, `${sessionId}.jsonl`);
  let fileStat;
  try { fileStat = await lstat(filePath); } catch { return null; }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
  return filePath;
}

/**
 * sessionId → 会话 jsonl 绝对路径。给了 projectHash(格式合格)且该项目目录里有 `<sid>.jsonl` 时返回它;否则逐个项目目录
 * (readdir 顺序)探 `<sid>.jsonl`,返回第一份命中的。同一编号可能在多个项目目录各有一份(例如 Claude 桌面版切进工作树时
 * 会把会话复制进工作树的项目目录接着写),此时返回的是 readdir 顺序的第一份,不一定是正在用的那份。找不到返回 null
 * (未落盘的 draft 会话就是这种情况)。这里是唯一的路径拼接闸门,校验不过连 fs 都不碰。
 * r317 安全选项：
 *   - strictProjectHash: true 时仅检查指定的 projectHash 目录，绝不回退全目录扫描（防跨项目归属混淆）；
 *   - rejectSymlink: true 时经 realpath(PROJECTS_DIR) 后对项目目录与 `<sid>.jsonl` 逐段执行 lstat 拒绝符号链接。
 */
export async function findSessionFile(sessionId, { projectHash, strictProjectHash = false, rejectSymlink = false } = {}) {
  if (!isSessionIdShape(sessionId)) return null;
  let projectsRealRoot = null;
  if (rejectSymlink) {
    try { projectsRealRoot = await realpath(PROJECTS_DIR); } catch { return null; }
  }
  if (strictProjectHash) {
    if (typeof projectHash !== 'string' || !PROJECT_DIR_NAME_RE.test(projectHash)) return null;
    return resolveSessionFileInProject(projectHash, sessionId, { rejectSymlink, projectsRealRoot });
  }
  if (typeof projectHash === 'string' && PROJECT_DIR_NAME_RE.test(projectHash)) {
    const direct = await resolveSessionFileInProject(projectHash, sessionId, { rejectSymlink, projectsRealRoot });
    if (direct) return direct;
  }
  let dirs;
  try { dirs = await readdir(projectsRealRoot || PROJECTS_DIR); } catch { return null; }
  for (const d of dirs) {
    const p = await resolveSessionFileInProject(d, sessionId, { rejectSymlink, projectsRealRoot });
    if (p) return p;
  }
  return null;
}
registerSessionFileLocator(findSessionFile);
const PROJECT_DIR_NAME_RE = /^(?!\.+$)[A-Za-z0-9._-]+$/;

/**
 * Decode project hash back to a readable path.
 * -Users-alice-Desktop-proj → /Users/alice/Desktop/proj
 *
 * Some legacy project dirs in ~/.claude/projects/ have trailing dashes
 * (e.g. `-Users-alice-Desktop-proj----`) — they were created when the CLI
 * was spawned with a cwd ending in extra slashes. Decoding them naively
 * produces `/Users/alice/Desktop/proj////` which then breaks git status,
 * checkpoints, and CLI resume downstream. Collapse multiple slashes here.
 */
function decodeProjectHash(hash) {
  let path = hash.startsWith('-')
    ? '/' + hash.slice(1).replace(/-/g, '/')
    : hash;
  // Collapse runs of `/` and strip trailing `/` (but keep leading `/`).
  path = path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
  return path;
}

/**
 * 上限 3 的并发闸门(p-limit 式手写,不引依赖)。**只给 listProjects 的冷读小用**
 * (每个文件前 10 条记录,单次 ≤ 几十 KB 的纯 I/O):libuv 默认线程池只有 4 槽,
 * 放开跑会把用户正在等的请求堵在池子外面。listSessions 的整文件扫描是 CPU 受限,
 * 保持串行(多开流只是交叉调度,总 CPU 不变)。
 */
const SMALL_READ_LIMIT = 3;
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try { out[i] = await fn(items[i], i); } catch { out[i] = undefined; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/**
 * List all projects with session counts.
 * r26-E3:projectsDir 参数仅供测试注入(单测用 /tmp 自建目录验证 EACCES 行为,
 * 严禁触碰真实 ~/.claude/projects);生产调用一律缺省。
 * 注意:顶层 readdir 的 EACCES/EPERM 不上捞兜住——原样抛给路由层,由 /projects
 * 路由经 isAccessDenied 分类成 403(sessions.js,与 r17-4 契约同构)。
 * 目录不存在(ENOENT)= 全新环境还没跑过 Claude Code、还没有任何项目,返回 [] 而不是报错
 * (否则首启 /api/projects 回 500)。只吞 ENOENT:它是唯一表示"本来就没有"的正常状态;
 * EACCES/EPERM、ENOTDIR 等是真故障或配置问题,吞成 [] 会把"读不到"伪装成"没有项目"。
 */
export async function listProjects(projectsDir = PROJECTS_DIR) {
  let entries;
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const projects = [];
  // r219:计数按「与登记 cwd 是同一个目录」判(同 listSessions);本次调用内按 cwd 缓存取真实路径的结果。
  const cwdCache = new Map();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const projectPath = join(projectsDir, entry.name);
    // 自定义 projectsDir(单测注入临时目录)不接落盘索引:索引按真实 HOME 算目录,
    // 拿测试目录的同名 hash 去读真实索引只会白读。内存缓存与判据不受影响。
    const idxHash = projectsDir === PROJECTS_DIR ? entry.name : null;
    try {
      const files = await readdir(projectPath);
      const fileSet = new Set(files);
      const jsonlFiles = files.filter((f) => f.endsWith('.jsonl'));

      // Empty dirs are usually projects that were just registered via
      // `_addProject` but have no chat sessions yet. We DO want to list
      // them — otherwise the user adds a folder and watches it disappear
      // until they send their first message. Use directory mtime as a
      // proxy for activity in that case.
      let lastModified = 0;
      const stats = new Map(); // 文件 → stat:下面判 cwd 与画像校验复用同一份,不再重复系统调用
      if (jsonlFiles.length > 0) {
        for (const f of jsonlFiles) {
          const s = await stat(join(projectPath, f));
          stats.set(f, s);
          if (s.mtimeMs > lastModified) lastModified = s.mtimeMs;
        }
      } else {
        const ds = await stat(projectPath);
        lastModified = ds.mtimeMs;
      }

      // Resolve the project's real path. Priority:
      //   1. .cgui-meta.json sidecar (exact, Unicode-safe — set when GUI added it)
      //   2. newest session jsonl's launch cwd (exact, recovers Unicode)
      //   3. decodeProjectHash (lossy fallback for pure-ASCII dirs)
      // r243:1、2 两步的取法与门禁核对「按链接路径登记的上级」共用 registeredCwdOf(safe-path.js)。
      // r146c:按修改时间新 → 旧逐个取 cwd,取到为止(最多 REGISTERED_CWD_PROBE_MAX 个)。原来只看最新的那一个:
      // 回退到第一条会把会话裁得只剩摘要行(没有 cwd),它又恰是最新修改的文件 → cwd 落空、退回有损的
      // decodeProjectHash(路径里的空格 / 点 / 中文都被编成了 -)→ 解出的路径不存在 → 下面 isNonProjectPath
      // 把整个项目当"已删除的目录"滤掉:项目连同其余会话一起从列表里消失。
      const { cwd: registeredCwd, sidecarCwd } = await registeredCwdOf(projectPath, {
        newestSessionFiles: async () => [...jsonlFiles].sort((a, b) => stats.get(b).mtimeMs - stats.get(a).mtimeMs),
        // 只要头 10 条判 cwd:head10 级画像读满 10 条可解析记录即收工(不至于为一行
        // cwd 走完整个文件),与 parseJsonl({limit:10})+cwdFromHead 等价(INTERFACE §A.5),
        // 且结果按 (ino,mtimeMs,size) 落盘 —— 冷启动的 /api/projects 因此不必再逐文件头读。
        cwdOfSession: async (f) => (await loadProfile(join(projectPath, f), stats.get(f), 'head10', idxHash)).cwd10,
      });
      let realPath = registeredCwd;
      if (!realPath) realPath = decodeProjectHash(entry.name);

      // Skip infrastructure/scratch/deleted dirs so the project list shows only
      // real user projects (filters ~/.claude internals, /tmp, deleted folders).
      if (await isNonProjectPath(realPath)) continue;

      // sessionCount must match what listSessions will actually show. For a
      // sidecar project sharing a collapsed hash dir with another real path,
      // the raw jsonl count would over-report (it includes the sibling's
      // sessions), giving a non-zero badge over an empty list. Count only the
      // jsonl whose launch cwd matches the sidecar (cwd-less files are kept,
      // matching the filter in listSessions).
      // 判据与 listSessions 相同(r219:与登记 cwd 是同一个目录的计数,sameDirectoryPath;cwd 取不到 / 读失败都算 matched),
      // 读的是画像,并给冷读封上限 3 的并发
      // (libuv 默认只有 4 个线程池槽,不封顶会把用户正在等的请求堵在后面)。
      let sessionCount = jsonlFiles.length;
      let archivedCount = 0;
      if (sidecarCwd && jsonlFiles.length > 0) {
        const cwds = await mapLimit(jsonlFiles, SMALL_READ_LIMIT, async (f) => {
          const st = stats.get(f) || await stat(join(projectPath, f));
          try { return (await loadProfile(join(projectPath, f), st, 'head10', idxHash)).cwd10; } catch { return null; }
        });
        let matched = 0;
        let matchedArchived = 0;
        for (let i = 0; i < jsonlFiles.length; i += 1) {
          const c = cwds[i];
          if (!c || await sameDirectoryPath(c, sidecarCwd, { cache: cwdCache })) {
            matched += 1;
            if (fileSet.has(`${jsonlFiles[i]}.archived`)) matchedArchived += 1;
          }
        }
        sessionCount = matched;
        archivedCount = matchedArchived;
      } else {
        for (const f of jsonlFiles) {
          if (fileSet.has(`${f}.archived`)) archivedCount += 1;
        }
      }

      // isWorktree 循环后统一打:r31 的判据要对照【全部已列项目路径】(见 isInternalWorktreePath)。
      const displayName = String(realPath || '').split(/[/\\]+/).filter(Boolean).pop() || entry.name;
      projects.push({
        hash: entry.name,
        name: displayName,
        path: realPath,
        sessionCount,
        archivedCount,
        lastActivity: new Date(lastModified).toISOString(),
      });
    } catch {
      // skip inaccessible dirs
    }
  }

  // worktree 打标(纯字符串判据,零 git 调用)。
  const listedPaths = projects.map((p) => p.path);
  for (const p of projects) p.isWorktree = isInternalWorktreePath(p.path, listedPaths);

  // Sort by last activity descending
  projects.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return projects;
}

// r29:已知无参控制命令的封闭集合(CLI 内置;内置解析优先于同名 skill,用户 skill
// 无法遮蔽,故按名判定安全)。这些命令是纯 CLI 簿记/本地面板,不产生会话内容,
// 作为会话【首条】出现 = 该会话是 /clear 轮换或误触发的空壳,不进列表。
// 刻意不收:会产生真实模型回合的内置命令(/init /review /security-review 等)——
// 它们裸开场也是真会话。比对口径:reconstructCommandPrompt 的 bareToName 返回
// 恰为命令名(带斜杠),有 args 时是 "name args" 不会命中本集合。
const BARE_CONTROL_COMMANDS = new Set([
  '/agents', '/autocompact', '/bug', '/clear', '/color', '/compact', '/config',
  '/context', '/cost', '/doctor', '/effort', '/exit', '/export', '/fast',
  '/heapdump', '/help', '/hooks', '/ide', '/insights', '/login', '/logout',
  '/mcp', '/memory', '/model', '/output-style', '/permissions',
  '/privacy-settings', '/quit', '/recap', '/release-notes', '/reload-skills',
  '/rename', '/resume', '/status', '/statusline', '/terminal-setup', '/theme',
  '/todos', '/upgrade', '/usage', '/vim',
]);

/**
 * Find the first user record that carries a REAL prompt — same criteria the
 * message view (getSessionMessages) uses to decide what counts as a user bubble.
 * A real session opens with metadata stacking (custom-title / mode /
 * permission-mode / queue-operation×N / system / attachment×N), so the textual
 * user record is often pushed past index 0; and isMeta records (e.g. "Continue
 * from where you left off.") or pure tool_result records are CLI/Desktop
 * bookkeeping, never a prompt. Skipping them prevents both the "会话凭空消失"
 * (real user pushed out of a too-small head) and "firstPrompt 取到空/伪内容" bugs.
 * Returns the record AND the resolved display text (so callers don't re-parse).
 */
function findFirstRealUser(head) {
  let compactRecord = null;
  for (const r of head) {
    if (r.type !== 'user') continue;
    // A /compact-continued session's head can contain NO fresh textual user
    // (the real prompt sits beyond head): its first user is the compact summary,
    // followed by assistant + tool_result records. Such sessions are real long
    // conversations and must NOT be dropped. Remember the compact record as a
    // fallback keep-signal, but keep scanning — a real prompt later in head wins.
    if (r.isCompactSummary) { compactRecord = compactRecord || r; continue; }
    if (r.isMeta) continue;
    const content = normalizeContent(r.message?.content);
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
    // CI-5:列表/标题判定用 bareToName —— 纯 `/skillname`(无 args)也算"真实首条",会话才进列表。
    const cmdPrompt = reconstructCommandPrompt(text, { bareToName: true });
    // Real prompt = a reconstructable /command, OR plain text that isn't a local
    // command echo. tool_result-only / empty-text records fall through.
    // r29:但裸无参【控制命令】(/clear /compact /context /cost /login /logout …,封闭集合
    // 见下)不是真实首条 —— CI-5 的 bareToName 放行本意是 /skillname 开场,控制命令也走
    // 同一分支被当真实,于是 CLI 2.1.x /clear 轮换出的新会话(头部唯一 user 记录就是
    // /clear 命令回声)在列表里冒成一个空的「/clear」会话。有 args 的命令(/compact 主题)
    // 与 /skillname 不在集合内,照旧放行。
    if (cmdPrompt && !BARE_CONTROL_COMMANDS.has(cmdPrompt.toLowerCase())) return { record: r, text: cmdPrompt };
    if (!cmdPrompt && text && !isLocalCommandEcho(text)) return { record: r, text };
  }
  // No real prompt in head, but a compact summary means this is a continued
  // conversation — keep it with a clean label instead of the verbose preamble.
  if (compactRecord) return { record: compactRecord, text: '（接续之前的对话）' };
  return null;
}

/**
 * 会话首条真实用户消息的全文(起标题的素材,POST /api/chat/title 用)。判据同列表的 firstPrompt:
 * findFirstRealUser,只看头部 40 条记录(与列表同一窗口;只读到这里就关文件,大会话不整份扫)。
 * compact 续接兜底返回的「（接续之前的对话）」是界面占位文字,不是用户说的话,不算。读不到、没有都返回 ''。
 */
export async function readFirstRealUserText(filePath) {
  try {
    const hit = findFirstRealUser(await parseJsonl(filePath, { limit: 40 }));
    return hit && !hit.record.isCompactSummary ? hit.text : '';
  } catch {
    return '';
  }
}

/**
 * 续段回退标题:compact 链的根文件缺失(被清理)时,从续段回放区取第一条真实
 * 用户消息当标题。与 findFirstRealUser 的差异:额外跳过每个续段头部固定出现的
 * "This session is being continued" 接续说明、/compact 命令回声、中断占位——
 * 它们都不是用户的原始请求,正是列表里一排 "/compact" 标题的来源。
 */
function findContinuationPrompt(head) {
  for (const r of head) {
    if (r.type !== 'user' || r.isMeta || r.isCompactSummary) continue;
    const content = normalizeContent(r.message?.content);
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
    if (!text) continue;
    if (/^This session is being continued/.test(text)) continue;
    if (/^\[Request interrupted/.test(text)) continue;
    const cmdPrompt = reconstructCommandPrompt(text, { bareToName: true });
    if (cmdPrompt) {
      if (/^\/compact\b/.test(cmdPrompt)) continue;
      return cmdPrompt;
    }
    if (!isLocalCommandEcho(text)) return text;
  }
  return null;
}

/**
 * List sessions for a project hash.
 * Filters out trivial sessions and groups subagent sessions under parents.
 */
// ── 会话画像(profile):取代 r13-p2-6 的 EDGES_CACHE ─────────────────────────
// 旧缓存的值是 head40+tail40 的**原始记录**(实测中位 289 KB/条、3475 条合计 1123 MB),
// 提容量等于把后端内存推到 1 GB 级;新结构每个 jsonl 只留一份常数大小(≈0.4 KB)的
// **派生摘要**,判据从 (mtimeMs,size) 扩到 (ino,mtimeMs,size),并按项目落盘
// (~/.claude-gui/session-index/<hash>.json)→ 重启进程后不必从零重扫。
//
// 关键正确性论证(I1):画像的每个字段都不是「重新实现一遍」,而是把今天 listSessions /
// buildAgentEntry 里的表达式**原样搬进 deriveProfile 执行一次**、只存结果。同一份输入
// (head40/tailRaw40) + 同一个函数调用 ⇒ 逐字段可证相等。
//
// 派生逻辑**留在本文件**(下面的 deriveProfile/applyIncremental + 既有的 findFirstRealUser /
// cwdFromHead / takeTitleLine / findContinuationPrompt 等),新模块 session-profile.js 只做
// I/O 与计数 —— 结构上堵死「两份实现慢慢跑偏」。
const isBoundaryRecord = (r) =>
  r?.type === 'system' && r?.subtype === 'compact_boundary' && typeof r.uuid === 'string';

// 整文件行回调(原样从 readEdgesCached 的调用点搬来,语义一字不变):先子串预筛再 parse,
// 顺路收标题行。扫描器对读到的每一行原样调用它,自己不认识 boundary/title。
const onRawLine = (raw, bUuids, tt) => {
  takeTitleLine(raw, tt);
  if (!raw.includes('"compact_boundary"')) return;
  try {
    const r = JSON.parse(raw);
    if (isBoundaryRecord(r)) bUuids.push(r.uuid);
  } catch {}
};

function parseRawLines(raws) {
  const out = [];
  for (const raw of raws || []) {
    try { out.push(JSON.parse(raw)); } catch {}
  }
  return out;
}

/** 子代理首条用户消息的前 100 字(旧 buildAgentEntry:575-584 的表达式,一字不改)。 */
function agentPrompt100(head5) {
  const first = (head5 || []).find((r) => r.type === 'user');
  if (!first?.message?.content) return '';
  const raw = first.message.content;
  if (typeof raw === 'string') return raw.slice(0, 100);
  if (Array.isArray(raw)) return raw.find((c) => c.type === 'text')?.text?.slice(0, 100) || '';
  return '';
}

/** 子代理上下文占用:tail5 逆序首个带 usage 的 assistant(旧 :593-597)。 */
function agentCtxTokens(tail5) {
  const lastAsst = [...(tail5 || [])].reverse().find((r) => r.type === 'assistant' && r.message?.usage);
  const au = lastAsst?.message?.usage || null;
  return au ? (au.input_tokens || 0) + (au.cache_read_input_tokens || 0) + (au.cache_creation_input_tokens || 0) : null;
}

/** 全量派生:Artifacts → 画像(真值表见 INTERFACE §A.3/§A.4)。纯函数、无 I/O、不抛。 */
export function deriveProfile(art, st) {
  const base = { v: PROFILE_VERSION, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  if (art.depth === 'head10') {
    // listProjects 专用等级:只够判 cwd10(与今天 parseJsonl({limit:10})+cwdFromHead 等价,
    // 见 INTERFACE §A.5)。其余字段「不存在」= 该等级不可用于会话列表(命中级由 getEntry 把关)。
    return { ...base, level: 'head10', cwd10: cwdFromHead((art.head40 || []).slice(0, 10)) };
  }
  const head = art.head40 || [];
  const tailRaw = art.tailRaw40 || [];
  const tail = parseRawLines(tailRaw);
  // tail5 ≠ tail40.slice(-5):tailRaw 是「最后 N 条非空**原始行**」,坏行占名额而解析时被丢,
  // 所以两个窗口必须各自解析(tailRaw5 = tailRaw40.slice(-5) 可证相等)。
  const tail5 = parseRawLines(tailRaw.slice(-5));
  const head5 = head.slice(0, 5);
  const firstRealUser = findFirstRealUser(head);
  const isContinuation = head.some(isBoundaryRecord);
  return {
    ...base,
    level: 'full',
    totalLines: art.totalLines,
    complete: art.complete,
    partial: art.partial,
    completeOffset: art.completeOffset,
    anchorHash: art.anchorHash,
    headFull: art.headFull,
    boundaryUuids: art.boundaryUuids,
    customTitle: art.titles.customTitle,
    aiTitle: art.titles.aiTitle,
    // ── 会话字段(head40 / tail40)──
    firstUserTs: firstRealUser?.record?.timestamp || null,
    firstUserText200: firstRealUser?.text?.slice(0, 200) || '',
    isSidechain: head.some((r) => r?.isSidechain === true),
    hasBoundaryInHead: isContinuation,
    continuationPrompt200: isContinuation ? (findContinuationPrompt(head)?.slice(0, 200) ?? null) : null,
    cwd40: cwdFromHead(head),
    cwd10: cwdFromHead(head.slice(0, 10)),
    headAssistantModel: head.find((r) => r.type === 'assistant')?.message?.model || null,
    tailAssistantModel: [...tail].reverse().find((r) => r.type === 'assistant' && r.message?.model && !/^</.test(r.message.model))?.message?.model || null,
    headGitBranch: head.find((r) => typeof r?.gitBranch === 'string' && r.gitBranch.trim())?.gitBranch.trim() || null,
    tailGitBranch: [...tail].reverse().find((r) => typeof r?.gitBranch === 'string' && r.gitBranch.trim())?.gitBranch.trim() || null,
    lastTs: tail[tail.length - 1]?.timestamp || null,
    // ── 子代理字段(head5 / tail5)──
    agent: {
      prompt100: agentPrompt100(head5),
      assistantModel: head5.find((r) => r.type === 'assistant')?.message?.model || null,
      cwd: head5.find((r) => r?.cwd)?.cwd || tail5.find((r) => r?.cwd)?.cwd || null,
      gitBranch: head5.find((r) => r?.gitBranch)?.gitBranch || null,
      ctxTokens: agentCtxTokens(tail5),
      lastTs: tail5[tail5.length - 1]?.timestamp || null,
    },
  };
}

/**
 * 增量派生:headDerived 从 prev 原样继承(闸门 G-e 保证头窗口已满 40 条可解析记录 ⇒
 * 追加不可能改变它),tailDerived/fileDerived 用与全量**同一份代码**重算。
 *
 * 返回 null = 「这条增量无法保证与全量逐字段相等」→ 调用方 fail-closed 走全量重扫
 * (I3:宁可慢一次,不许错一格)。唯一触发点见下方 agent.cwd 的推导。
 */
export function applyIncremental(prev, art, st) {
  const tail = parseRawLines(art.tailRaw40);
  const tail5 = parseRawLines((art.tailRaw40 || []).slice(-5));
  const tailCwd = tail5.find((r) => r?.cwd)?.cwd || null;
  // agent.cwd = head5 段 || tail5 段,而 head5 段在增量路径上没有原始行可算 → 只能反推:
  //   · prev.agent.cwd === null ⇒ 头段与旧尾段都空 ⇒ 头段必为 null(且不变)⇒ 答案只看新尾窗口(精确)
  //   · 否则当新尾窗口的值与旧值同串 ⇒ 无论旧值来自头段(不变)还是尾段(同值),答案都是它(精确)
  //   · 其余情况分不清旧值出处 ⇒ fail-closed(交给全量重扫)。
  //     ponytail: 这一分支在真实数据上约 3/119 个文件会命中(尾 5 条记录都不带 cwd 的那几个);
  //     要把它也变成增量,只需在这里补一次「有界回读文件头重算 head5 段」,目前不值得。
  if (prev.agent && prev.agent.cwd !== null) {
    if (tailCwd !== prev.agent.cwd) return null;
  }
  return {
    ...prev,
    v: PROFILE_VERSION,
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    level: 'full',
    totalLines: art.totalLines,
    complete: art.complete,
    partial: art.partial,
    completeOffset: art.completeOffset,
    anchorHash: art.anchorHash,
    headFull: true,
    boundaryUuids: art.boundaryUuids,
    customTitle: art.titles.customTitle,
    aiTitle: art.titles.aiTitle,
    // tail 派生字段全部重算(回读窗口自足,不需要旧尾行)
    tailAssistantModel: [...tail].reverse().find((r) => r.type === 'assistant' && r.message?.model && !/^</.test(r.message.model))?.message?.model || null,
    tailGitBranch: [...tail].reverse().find((r) => typeof r?.gitBranch === 'string' && r.gitBranch.trim())?.gitBranch.trim() || null,
    lastTs: tail[tail.length - 1]?.timestamp || null,
    agent: {
      ...prev.agent,
      cwd: prev.agent?.cwd === null || prev.agent?.cwd === undefined ? tailCwd : prev.agent.cwd,
      ctxTokens: agentCtxTokens(tail5),
      lastTs: tail5[tail5.length - 1]?.timestamp || null,
    },
  };
}

/**
 * 缓存未命中时的编排(私有;listSessions 与 listProjects 共用,唯一允许调 scanProfile /
 * deriveProfile / applyIncremental 的地方)。读失败原样抛出(调用方各自的错误语义见 §B.1)。
 */
async function loadProfile(filePath, st, need, hash) {
  if (hash) await ensureProjectLoaded(hash);
  const hit = getEntry(filePath, st, need);
  if (hit) return hit;
  const prev = getRawEntry(filePath);
  // 边界/标题的累加器由扫描器自己管:全量路径从空开始,增量路径才用 prev 播种
  // (播种与否必须与「本次到底走了哪条路径」一致,否则 trim 掉的旧标题会赖着不走)。
  const seed = prev && prev.level === 'full' ? prev : null;
  const opts = need === 'full' ? { need, onRawLine, seed } : { need };
  let art = await scanProfile(filePath, st, prev, opts);
  let prof = art.mode === 'incremental' ? applyIncremental(prev, art, st) : null;
  if (!prof) {
    if (art.mode === 'incremental') {
      // 增量自认不等价(见 applyIncremental 的 fail-closed)→ 全量重扫一次
      art = await scanProfile(filePath, st, null, { need, onRawLine });
      noteScan('rescanned', hash);
    } else {
      noteScan(prev ? 'rescanned' : 'scanned', hash);
    }
    prof = deriveProfile(art, st);
  } else {
    noteScan('incremental', hash);
  }
  putEntry(filePath, prof, { dirty: true });
  return prof;
}

export async function listSessions(projectHash) {
  const projectPath = join(PROJECTS_DIR, projectHash);
  const files = await readdir(projectPath);
  const fileSet = new Set(files);
  const jsonlFiles = files.filter((f) => f.endsWith('.jsonl'));
  const knownAutoIds = await getKnownAutomationSessionIds();

  // If this project was GUI-registered, its sidecar holds the real path. The
  // CLI hash is lossy and can collapse several DIFFERENT real paths into one
  // dir (e.g. two CJK-named folders). When a sidecar exists we only surface
  // sessions whose launch cwd matches it — otherwise a freshly-added project
  // would show another project's old sessions (the "旧会话串入新项目" bug).
  const sidecarCwd = await readSidecarCwd(projectPath);
  // r219:登记 cwd 与会话记录 cwd 按「是不是同一个目录」比(sameDirectoryPath),同 listProjects 的计数;本次调用内按 cwd 缓存。
  const cwdCache = new Map();

  const sessions = [];
  // compact/resume 链折叠的侧表:sessionId → { boundaryUuids, isContinuation, fallbackPrompt }。
  // 不进响应体,只在循环后做链分组用。
  const chainMeta = new Map();
  for (const file of jsonlFiles) {
    const filePath = join(projectPath, file);
    const sessionId = file.replace('.jsonl', '');

    try {
      // r13-p2-6:stat 提到读文件之前 —— 缓存键要用 mtime/size(下方原 stat 复用它)。
      const st0 = await stat(filePath);
      // edgeSize 40 (was 10): real sessions stack custom-title / mode /
      // permission-mode / queue-operation×N / system / attachment×N before the
      // first textual user record (observed at index 27). A 10-line head pushed
      // that user out → the whole session vanished from the list. 40 covers the
      // metadata pile; the cost is reading a few dozen extra lines per file.
      //
      // 顺路收集全文件的 compact_boundary uuid(readJsonlEdges 本就逐行读完整个
      // 文件,零额外 I/O)。回调收到的是**原始行字符串**:先用子串命中率极低的
      // includes 预筛,再对极少数命中行 JSON.parse —— 中部行不再逐条解析。
      // 注意 boundary 不止在头部:/compact 是先写进原文件继续
      // 对话,--resume 才新开文件并把 boundary 起的历史(uuid 原样)回放进新文件,
      // 所以"共享任一 boundary uuid"= 同一条对话链,这是唯一可靠的跨文件链接信号
      // (实测 logicalParentUuid 指向的记录在父文件中部而非尾部,尾部映射法 0 命中)。
      // 标题行同路收集(见 takeTitleLine):追加位置不定(手改在尾、ai-title 在头),
      // 走整文件回调比 head/tail 40 行窗口可靠,且零额外 I/O。
      const prof = await loadProfile(filePath, st0, 'full', projectHash);
      const totalLines = prof.totalLines;

      // Extract metadata from first REAL user message (skips isMeta / pure
      // tool_result / local-command-echo records, aligned with getSessionMessages).
      // 画像里只存结果:firstUserText200 === '' 与今天 firstRealUser === null 可证等价
      // (findFirstRealUser 只在文本非空时返回记录;compact 兜底分支返回固定非空串)。
      let firstPrompt = prof.firstUserText200;
      // The session jsonl records carry the EXACT cwd (including any Unicode
      // characters) the CLI was launched with. We must pass this exact string
      // back to --resume; reconstructing from the hash dir name loses Unicode
      // (`肠骨轴` → `----` is one-way).
      const realCwd = prof.cwd40;

      // De-collision: drop sessions that belong to a different real path which
      // the CLI hash collapsed into this same dir. Sessions whose cwd can't be
      // determined (realCwd === null) are kept — they're rare and more likely
      // ours than a sibling's.
      // r219:同一个目录的不同写法(登记的是符号链接、大小写或分解形式不同)算同一个,两个不同的真实目录仍滤掉。
      if (sidecarCwd && realCwd && !(await sameDirectoryPath(realCwd, sidecarCwd, { cache: cwdCache }))) continue;

      // findFirstRealUser already resolved the display text (plain prompt or a
      // reconstructed `/name args` for skill/slash-started sessions), so we just
      // slice it — no re-parsing of raw content / command blobs needed.
      // 防御:标题生成是一次性隔离调用(POST /api/chat/title),正常带
      // --no-session-persistence 不落盘;万一某版本/某 provider 仍写了 jsonl,
      // 它会以"给下面这段对话起一个标题…"开头污染列表。无论如何都不显示。
      if (/^给下面这段对话起一个/.test(firstPrompt)) continue;

      // security-guidance 官方插件在 Stop/commit/push 时用 Agent SDK 起一次性安全审查会话,
      // cwd=用户项目 → jsonl 落进项目目录被当真实会话列出(无标题,首句=审查 prompt)。
      // 不能按 promptSource/entrypoint 字段过滤(会误杀真会话);prompt 是固定机器串,
      // 真人对话不会这样开头 → 按前缀跳过(与上面标题生成同套防御)。
      if (/^Review this change for security vulnerabilities\./.test(firstPrompt)) continue;

      // BG9:某些外部 agent-teams/orchestration 工具会在项目目录写出名字像 sessionId
      // 的辅助 jsonl,内容是 agent-setting/queue-operation/ai-title 等非对话 type,
      // 没有任何 user/assistant 记录。session-reader 此前不识别 → 当成真实会话列出 →
      // 用户点进去是空白。**没有 user 类型 = 不是 Claude Code 会话,跳过**。
      if (!firstPrompt) continue;

      // 保险:sidechain(子代理)transcript 不进主列表。当前 Desktop/CLI 都把子代理
      // 写在 <sessionId>/subagents/ 子目录(顶层扫不到),但形态若变(写到顶层),
      // 记录里的 isSidechain:true 仍是可靠标记——头部任一记录带真值即跳过。
      if (prof.isSidechain) continue;

      // Skip ONLY truly empty sessions. A brand-new session (just one prompt +
      // reply) is ~3-8 lines, which we want to show. The old `< 20 && !meaningful`
      // filter swallowed every new chat whose prompt didn't pass isMeaningfulPrompt
      // — the user's #1 complaint was new sessions never appearing in history.
      // r345: 已登记支线会话豁免 totalLines < 3 过滤（仍受前置 firstPrompt 非空与 !isSidechain 约束），
      // 保障第 1 轮在途截断后的支线在任意 SDK 版本下可见。
      if (totalLines < 3 && !(sideBranchPresenceChecker?.(sessionId))) continue;

      const s = st0; // r13-p2-6:复用缓存判据用的 stat,免第二次系统调用

      // Archive & automation markers — reuse readdir fileSet with zero extra stat I/O.
      const archived = fileSet.has(`${file}.archived`);
      const isAutomation = fileSet.has(`${file}${AUTOMATION_MARKER_SUFFIX}`) || knownAutoIds.has(sessionId.toLowerCase());

      // Check for subagent sessions
      const subagents = [];
      const subagentDir = join(projectPath, sessionId, 'subagents');
      // 构建单条子代理条目(扁平 Task 子代理 与 workflow 起的 agent 共用)。extra 里带
      // workflowId(workflow agent 特有)等额外字段。
      const buildAgentEntry = async (agentPath, metaPath, extra = {}) => {
        const as = await stat(agentPath); // r13-p2-6:提前 stat(画像判据用它,免第二次系统调用)
        // 子代理字段全部来自画像的 agent.*(head5/tail5 两条窗口各自的派生,见 §A.2):
        // 同一个文件不再按 edgeSize 各扫一遍(旧键 `path#40` / `path#5` 的两份缓存合并成一份)。
        const agentProfile = await loadProfile(agentPath, as, 'full', projectHash);
        const agent = agentProfile.agent || {};
        // R1: sibling meta.json 带 toolUseId(=父会话 Task tool_use 的 id)。workflow agent 的
        // meta 没有 toolUseId(它不对应父流任何 Task 卡片),留空即可。
        let agentMeta = {};
        try { agentMeta = JSON.parse(await readFile(metaPath, 'utf-8')); } catch {}
        const base = agentPath.split(/[/\\]/).pop().replace('.jsonl', '');
        // #2/#11 子代理视图数据:上下文占用取 tail 最后一条 assistant 的 usage(单次调用口径,
        // 与主会话徽章同算法:input+cache_read+cache_creation);cwd 取任一记录顶层 cwd —— 子代理
        // 在 worktree 隔离时它与主项目路径不同,前端据此显示 worktree 徽标。
        return {
          sessionId: base,
          projectHash,
          filePath: agentPath,
          firstPrompt: agent.prompt100 || base.replace('agent-', 'Agent '),
          messageCount: agentProfile.totalLines,
          lastActivity: agent.lastTs || new Date(as.mtimeMs).toISOString(),
          // r200:首尾两个模型(见 agentModelFields),不再只看前 5 条。
          ...agentModelFields(agentProfile, agent),
          toolUseId: agentMeta.toolUseId || null,
          agentType: agentMeta.agentType || null,
          description: typeof agentMeta.description === 'string' && agentMeta.description.trim() ? agentMeta.description.trim() : null,
          contextTokens: agent.ctxTokens,
          cwd: agent.cwd,
          gitBranch: agent.gitBranch,
          isSubagent: true,
          ...extra,
        };
      };
      try {
        const agentFiles = await readdir(subagentDir);
        for (const af of agentFiles) {
          if (!af.endsWith('.jsonl')) continue;
          const agentPath = join(subagentDir, af);
          try {
            subagents.push(await buildAgentEntry(agentPath, join(subagentDir, af.replace('.jsonl', '.meta.json'))));
          } catch {}
        }
        // Workflow(动态工作流)起的 agent 埋在 subagents/workflows/wf_*/agent-*.jsonl(深两层),
        // 上面的一层扫描收不到 → 监控面板看不到 workflow 的 agent(用户报"用了 workflow 就看不到")。
        // 递归进去补上,标 workflowId 供前端区分。实时面板另说(workflow 不走父流 Task 事件)。
        try {
          const wfRoot = join(subagentDir, 'workflows');
          for (const wf of await readdir(wfRoot)) {
            if (!wf.startsWith('wf_')) continue;
            const wfDir = join(wfRoot, wf);
            let wfFiles;
            try { wfFiles = await readdir(wfDir); } catch { continue; }
            for (const af of wfFiles) {
              if (!af.startsWith('agent-') || !af.endsWith('.jsonl')) continue; // 跳过 journal.jsonl 等
              try {
                subagents.push(await buildAgentEntry(
                  join(wfDir, af),
                  join(wfDir, af.replace('.jsonl', '.meta.json')),
                  { workflowId: wf },
                ));
              } catch {}
            }
          }
        } catch {}
      } catch {}

      // 续段 = 头部带 compact_boundary(resume 回放写在最前面几条杂项之后,40 行
      // head 必然覆盖)。回退标题只对续段有意义,顺手在这里算好。
      const isContinuation = prof.hasBoundaryInHead;
      chainMeta.set(sessionId, {
        boundaryUuids: prof.boundaryUuids,
        isContinuation,
        // 画像里只留 200 字 —— 旧表达式的两个使用点(:741/:760)本来都先 .slice(0,200),
        // 结果逐字相同(见 INTERFACE §A.3 对 continuationPrompt200 的说明)。
        fallbackPrompt: isContinuation ? (prof.continuationPrompt200 ?? null) : null,
      });

      const effectiveCwd = realCwd || sidecarCwd || decodeProjectHash(projectHash);
      const wtMeta = deriveSessionWorktreeMeta(effectiveCwd, prof.tailGitBranch || prof.headGitBranch || null);

      sessions.push({
        sessionId,
        projectHash,
        projectPath: realCwd || decodeProjectHash(projectHash),
        filePath,
        firstPrompt,
        // jsonl 里的两种标题,各自独立(不合并,理由见 takeTitleLine)。空串=没有。
        customTitle: prof.customTitle,
        aiTitle: prof.aiTitle,
        messageCount: totalLines,
        startTime: prof.firstUserTs || new Date(s.birthtimeMs).toISOString(),
        lastActivity: prof.lastTs || new Date(s.mtimeMs).toISOString(),
        // #14:模型徽章取【最后一条】assistant 的 model —— 用户切 provider/model 后列表
        // 跟随最新使用的模型;原取 head 首条=创建时初始模型,永不更新(用户实报)。
        // 逆序扫 tail,跳过 <synthetic> 等伪模型 id(compact 摘要/错误占位,同 turn.model
        // 过滤规则);tail 无 assistant(极短/纯用户消息尾)回落 head 原逻辑。
        model: prof.tailAssistantModel || prof.headAssistantModel || null,
        fileSize: s.size,
        subagents: subagents.length > 0 ? subagents : undefined,
        archived,
        isAutomation,
        isWorktree: wtMeta.isWorktree,
        worktreeBranch: wtMeta.worktreeBranch,
      });
    } catch {
      // skip unreadable files
    }
  }

  // —— compact/resume 链折叠 ——
  // 每次 /compact 后 --resume 都会新开一个 jsonl 续写同一场对话,列表里同一场
  // 对话被拆成 N 行、续段标题常是 "/compact"。按共享 boundary uuid 并查集分组,
  // 每链只留 lastActivity 最新的续段(sessionId 用它的,--resume 才接得上),
  // 标题继承链首;计数/时间保持该续段自身的,不跨链累加。
  const visible = collapseCompactChains(sessions, chainMeta);

  visible.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return visible;
}

/**
 * 按共享 compact_boundary uuid 把会话分组成链,每链折叠为最新续段一条。
 * 同一 compact 事件的 boundary 记录会被 resume 原样(同 uuid)回放进所有后代
 * 文件,而 boundary uuid 全局唯一,不可能把两条无关对话并到一起。
 */
function collapseCompactChains(sessions, chainMeta) {
  if (!sessions.some((s) => chainMeta.get(s.sessionId)?.isContinuation)) return sessions;

  // 并查集(路径减半)
  const parent = new Map(sessions.map((s) => [s.sessionId, s.sessionId]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const byBoundary = new Map(); // boundaryUuid → 首个见到的 sessionId
  for (const s of sessions) {
    for (const u of chainMeta.get(s.sessionId)?.boundaryUuids || []) {
      const first = byBoundary.get(u);
      if (first === undefined) byBoundary.set(u, s.sessionId);
      else {
        const ra = find(first);
        const rb = find(s.sessionId);
        if (ra !== rb) parent.set(ra, rb);
      }
    }
  }

  const groups = new Map(); // 根 sessionId → members
  for (const s of sessions) {
    const r = find(s.sessionId);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(s);
  }

  const visible = [];
  for (const members of groups.values()) {
    if (members.length === 1) {
      const s = members[0];
      const m = chainMeta.get(s.sessionId);
      // 孤儿续段(父文件已被清理,链上只剩自己):标题同样不能是 "/compact",
      // 用回退标题顶上。
      if (m?.isContinuation && m.fallbackPrompt) s.firstPrompt = m.fallbackPrompt.slice(0, 200);
      visible.push(s);
      continue;
    }
    // 链内取最新续段展示;标题沿链向根走——链首(头部无 boundary 的原始文件)的
    // 正常标题优先;原始文件缺失时退到最早成员的回退标题(离对话起点最近)。
    let leaf = members[0];
    let earliest = members[0];
    let root = null;
    for (const s of members) {
      if (s.lastActivity > leaf.lastActivity) leaf = s;
      if (s.startTime < earliest.startTime) earliest = s;
      const cont = chainMeta.get(s.sessionId)?.isContinuation;
      if (!cont && (!root || s.startTime < root.startTime)) root = s;
    }
    const inherited = root
      ? root.firstPrompt
      : (chainMeta.get(earliest.sessionId)?.fallbackPrompt
         || chainMeta.get(leaf.sessionId)?.fallbackPrompt);
    if (inherited) leaf.firstPrompt = inherited.slice(0, 200);
    // 标题同理沿链继承:手改/自动标题写在链首文件里,续段自己的 jsonl 没有 ——
    // 不继承等于 compact 之后标题凭空消失。续段自己有的(CLI 会给续段另生成
    // ai-title)优先,不被链首盖掉。
    if (root) {
      leaf.customTitle = leaf.customTitle || root.customTitle;
      leaf.aiTitle = leaf.aiTitle || root.aiTitle;
    }
    if (members.some((m) => m.isAutomation === true)) leaf.isAutomation = true;
    visible.push(leaf);
  }
  return visible;
}

/**
 * Normalize message content to always be an array.
 * Some messages have content as a plain string instead of an array of content blocks.
 */
export function normalizeContent(content) {
  if (!content) return [];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  return [];
}

/**
 * Classify a tool name into a category.
 * - 'skill': skill/knowledge reading (Read, Grep, Search, etc.)
 * - 'write': file modification (Edit, Write, Bash with file ops)
 * - 'call': other tool calls
 */
function classifyTool(name) {
  if (!name) return 'call';
  const lower = name.toLowerCase();
  // Skill/knowledge reading tools
  if (['read', 'grep', 'glob', 'search', 'websearch', 'webfetch',
       'listmcpresourcestool', 'readmcpresourcetool'].includes(lower)) return 'skill';
  // Write tools
  if (['edit', 'write', 'notebookedit', 'mcp__desktop-commander__write_file',
       'mcp__desktop-commander__edit_block'].includes(lower)) return 'write';
  // Bash is special — classify by command
  return 'call';
}

/**
 * Slash commands like /context, /clear, /compact write echo records into the
 * jsonl as `user` messages whose text is a synthetic `<local-command-caveat>`,
 * `<command-name>…`, `<command-message>`, `<command-args>` or
 * `<local-command-stdout>` block. These are CLI bookkeeping, not real user
 * prompts — rendering them as user bubbles is the "斜杠命令多出两条隐藏消息"
 * bug. Detect and drop them.
 *
 * `<task-notification>` is the harness's "background task completed" envelope
 * fed back to the model (task-id / output-file / status / summary). Same shape:
 * never a real user prompt — never becomes a user bubble / session title.
 * R10:消息流里它不再整条消失,而是经 classifyTaskNotification 投影成一行系统通知
 * (见下);本函数对它的作用仍只是"不当作真实首条/标题"。
 */
export function isLocalCommandEcho(text) {
  return /^\s*<(local-command-(caveat|stdout|stderr)|command-(name|message|args)|task-notification|agent-message|cgui-tool-retry)\b/.test(text);
}

// ── r151b T-X5:跨会话消息的读取端投影(接口 X.3.3「历史消息」)─────────────────────────────
// 这类消息落盘是一条 isMeta 的 user 行,原先被整条跳过 → 刷新后只剩一个凭空出现的回复。
// 认法只看 origin:kind 为 peer 且没有 senderTaskId。带 senderTaskId 的是子代理发回主会话的消息,维持原处理;
// 不看 promptSource / turnOrigin(旧 CLI 2.1.273 的行 promptSource 为 sdk、没有 turnOrigin)。
const PEER_TEXT_PREFIX = 'Another Claude session sent a message:\n';
const PEER_TEXT_SUFFIX = '\n\nThis came from another Claude session';

// origin 里没有 body 时(CLI 严格解析失败的形态)从该行文本取:去掉固定前缀与从固定后缀起的结尾,
// 剩下的原样(信封标签不再拆);两段固定文字都找不到 → null。后缀取最后一处:CLI 把它追加在整条末尾,
// 正文里碰巧写了同一句时取第一处会把正文截短。
function peerBodyFromText(text) {
  let rest = text;
  let matched = false;
  if (rest.startsWith(PEER_TEXT_PREFIX)) { rest = rest.slice(PEER_TEXT_PREFIX.length); matched = true; }
  const cut = rest.lastIndexOf(PEER_TEXT_SUFFIX);
  if (cut >= 0) { rest = rest.slice(0, cut); matched = true; }
  return matched ? rest : null;
}

/** 跨会话消息行 → { type:'peer-message', uuid, timestamp, fromName, from, body, hostInjected };不是这类行 → null。 */
export function peerMessageOf(record) {
  const origin = record?.origin;
  if (!origin || typeof origin !== 'object' || origin.kind !== 'peer' || origin.senderTaskId) return null;
  const text = normalizeContent(record.message?.content).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return {
    type: 'peer-message',
    uuid: record.uuid,
    timestamp: record.timestamp,
    fromName: typeof origin.name === 'string' ? origin.name : null,
    from: typeof origin.from === 'string' ? origin.from : null,
    body: typeof origin.body === 'string' ? origin.body : peerBodyFromText(text),
    hostInjected: origin.hostInjected === true,
  };
}

// ── r244:续派给子代理的消息的读取端投影 ─────────────────────────────────────────────
// 命令行 2.1.341 实测落盘:子代理转写里一条 isMeta 用户行,origin.kind 为 coordinator,正文 = 固定前缀 + 原文 + 固定后缀。
// 认法只看 origin.kind;两段固定文字都找不到时原样保留整段(宁可多显示模板,不丢原文)。
const COORDINATOR_TEXT_PREFIX = 'The coordinator sent a message while you were working:\n';
const COORDINATOR_TEXT_SUFFIX = '\n\nAddress this before completing your current task.';

/** 续派消息行 → { type:'user', uuid, timestamp, text, fromCoordinator:true };不是这类行 → null。 */
export function coordinatorMessageOf(record) {
  const origin = record?.origin;
  if (!origin || typeof origin !== 'object' || origin.kind !== 'coordinator') return null;
  let text = normalizeContent(record.message?.content).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (text.startsWith(COORDINATOR_TEXT_PREFIX)) text = text.slice(COORDINATOR_TEXT_PREFIX.length);
  // 后缀只认整条末尾那一处(命令行把它追加在最后):原文里碰巧写了同一句时不截短原文。
  const body = text.replace(/\s+$/, '');
  if (body.endsWith(COORDINATOR_TEXT_SUFFIX)) text = body.slice(0, -COORDINATOR_TEXT_SUFFIX.length);
  return {
    type: 'user',
    uuid: record.uuid,
    timestamp: record.timestamp,
    sessionId: record.sessionId,
    text,
    fromCoordinator: true,
  };
}

// ── R10:task-notification 的读取端投影 ────────────────────────────────────────
// CLI 把同一个后台任务通知信封同时以【两种形态】落盘(真机转写实测):
//   · 普通 user 记录:origin.kind='task-notification' + queueSkipAttachments:true
//   · attachment/queued_command:commandMode='task-notification',无 source_uuid
// 它不是用户说的话。旧行为:普通 user 形态被 isLocalCommandEcho 整条吞掉(用户看不到任务
// 结果),queued_command 形态无条件合成 type:user/steered:true → 界面上冒充"你 / 已并入"。
//
// 分类只认【协议自报的来源】或【受控的整段信封形态】,不"包含标签就吞",也不因"缺
// source_uuid"就吞:
//   declaredKind:user 记录取 record.origin?.kind;queued_command 取
//                commandMode('task-notification'/'prompt')与 source_uuid(人工并入必带)。
//   - 协议说 human / commandMode=prompt / 带 source_uuid → 人工消息(含人工粘贴的
//     完整信封、讨论标签的正文),照旧原样显示,一个字不删。
//   - 协议说 task-notification → 已确认的 CLI 通知。
//   - 没有协议字段但整段就是一份完整信封(旧 CLI 的通知 / 人工粘贴)→ 来源未确认,
//     内容照样保留(前端标"来源未确认"),绝不静默丢。
// 返回 null = 按人工消息处理。
const TASK_NOTIFICATION_ENVELOPE = /^\s*<task-notification\b[\s\S]*<\/task-notification>\s*$/;
const TASK_NOTIFICATION_FIELD = /<(task-id|status)\b/;
const AGENT_MSG_OPEN = '<agent-message';
const AGENT_MSG_CLOSE = '</agent-message>';
const AGENT_MSG_FROM_RE = /\bfrom\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * 线性 O(n) 匹配完整 `<agent-message ...>...</agent-message>` 信封（零回溯抗 ReDoS）。
 * 支持无属性或带任意属性（含 `from="..."` / `from='...'` / 无引号 `from=...`）。
 * 命中时返回 `{ fromAgent, body }`；否则返回 null。
 */
function parseAgentMessageEnvelope(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(AGENT_MSG_OPEN) || !trimmed.endsWith(AGENT_MSG_CLOSE)) return null;
  const nextCh = trimmed[AGENT_MSG_OPEN.length];
  if (nextCh !== '>' && !/\s/.test(nextCh || '')) return null;
  const openEnd = trimmed.indexOf('>', AGENT_MSG_OPEN.length);
  if (openEnd < AGENT_MSG_OPEN.length) return null;
  const closeStart = trimmed.length - AGENT_MSG_CLOSE.length;
  if (closeStart < openEnd + 1) return null;
  const openAttrs = trimmed.slice(AGENT_MSG_OPEN.length, openEnd);
  if (openAttrs.includes('<')) return null;
  const fromMatch = AGENT_MSG_FROM_RE.exec(openAttrs);
  const fromAgent = (fromMatch?.[1] ?? fromMatch?.[2] ?? fromMatch?.[3] ?? '').trim() || null;
  const body = trimmed.slice(openEnd + 1, closeStart);
  return { fromAgent, body };
}

export function classifyTaskNotification(text, declaredKind = null) {
  // 协议明说这是人发的(origin.kind='human' / commandMode='prompt' / 带 source_uuid):
  // 全文照旧当人工消息,哪怕它粘贴了一整封信封(合同:人工来源时不隐藏)。
  if (declaredKind === 'human') return null;
  const raw = typeof text === 'string' ? text : '';
  const agentEnv = parseAgentMessageEnvelope(raw);
  const declaredAgent = declaredKind === 'agent-message';
  if (declaredAgent || agentEnv) {
    return {
      noticeKind: 'agent-message',
      fromAgent: agentEnv?.fromAgent || null,
      confirmed: declaredAgent,
      status: null,
    };
  }
  const declared = declaredKind === 'task-notification';
  const wellFormed = TASK_NOTIFICATION_ENVELOPE.test(raw) && TASK_NOTIFICATION_FIELD.test(raw);
  if (!declared && !wellFormed) return null;
  return {
    confirmed: declared,
    status: raw.match(/<status>([^<]*)<\/status>/)?.[1]?.trim() || null,
    taskId: raw.match(/<task-id>([^<]*)<\/task-id>/)?.[1]?.trim() || null,
  };
}

// genui action 消息(INTERFACE §3.2,PLAN §1.3.5)。历史回读时打一个布尔标记,前端据它
// 把这条渲染成折叠的「界面操作」小标记。**只加标记,不加过滤** —— 消息照常返回、照常
// 可见:它是模型输出唯一一条"以用户身份发言"的通道,用户必须能回溯自己发了什么。
// (顺带:`[genui-action] ` 不以 `<` 开头,isLocalCommandEcho 本来就不会误吞它。)
// 前缀与 client/src/genui/host/action-send.js 的 ACTION_MESSAGE_PREFIX 逐字一致 ——
// 不 import 那个模块:打包只带 server/ 与 client/dist,client/src 不在产物里。
// 两处字面量的一致性由 tests/unit/check-genui-action-fold.mjs 锁住。
const GENUI_ACTION_PREFIX = '[genui-action] ';
const isGenuiAction = (t) => typeof t === 'string' && t.startsWith(GENUI_ACTION_PREFIX);

/**
 * A slash-command invocation (e.g. `/general-sci-writing 看看进度`) is stored as a
 * `user` record whose text bundles `<command-message>` + `<command-name>` +
 * (optionally) `<command-args>`. The args ARE the user's real opening prompt.
 * Dropping the whole record (isLocalCommandEcho) made skill-started sessions lose
 * their first message — the user scrolls to the top and their original request is
 * gone ("看不见最开始的消息"). Reconstruct a single `/name args` user bubble (matches
 * Claude Desktop). Returns the prompt string, or null when there are no args — a
 * bare control command (/clear, /compact, /context) stays hidden so we don't
 * reintroduce the old "斜杠命令多出两条隐藏消息" noise.
 */
export function reconstructCommandPrompt(text, { bareToName = false } = {}) {
  const nameM = text.match(/<command-name>\s*([^<]*?)\s*<\/command-name>/);
  if (!nameM) return null;
  const argsM = text.match(/<command-args>\s*([\s\S]*?)\s*<\/command-args>/);
  const args = argsM ? argsM[1].trim() : '';
  const name = nameM[1].trim();
  if (!args) {
    // CI-5:无 args 的纯命令(如首条只发 `/skillname`)。
    //  - 渲染路径(默认 bareToName=false)仍返回 null —— 保持控制命令(/clear /compact /context)
    //    不冒充用户气泡的既有行为。
    //  - 列表路径(bareToName=true,findFirstRealUser)返回命令名,让纯 `/skillname` 起的会话
    //    也能进左侧列表(否则 findFirstRealUser→null→listSessions `if(!firstUser)continue` 整条
    //    丢弃,用户报告"首条只发斜杠命令的会话不出现在列表")。
    return bareToName ? (name || null) : null;
  }
  return name ? `${name} ${args}` : args;
}

/**
 * Build turn-based message groups from a session's JSONL records.
 *
 * A "turn" = one user prompt + all assistant responses (thinking, text, tool calls)
 * until the next user prompt. Tool result-only messages are merged into the
 * preceding assistant turn.
 *
 * Returns { messages, usageTotals }:
 *   messages — array of
 *     { type: 'user', uuid, text, timestamp }
 *     { type: 'turn', uuid, thinking: [], text: [], toolCalls: [], model, usage, timestamp }
 *   usageTotals — 整会话用量聚合(见下方 sessionUsageById 注释)
 *     { input, output, cacheRead, cacheCreation, apiCalls }
 */
/**
 * 去掉 CLI resume 重放追加的重复记录。两类重放:
 *
 * CJ-1(1086be6):停止/排队场景 CLI 把一段历史【原样重放】追加进同一 jsonl,
 * 连 uuid 都逐字节相同(实测 1157/1848 条与前文 uuid 完全一致,重放段从旧
 * compact_boundary 开始)。按 record.uuid 去重、保留首次出现即可;无 uuid 的
 * 记录(queue-operation 等)不参与。
 *
 * CJ-1 变体(本次):停止→--resume 时重放段带的是【新的 record.uuid】,uuid 去重
 * 认不出 → 同一条 AI 回复渲染两遍(用户实报,内容一字不差、时间戳相同)。这类重放
 * message.id 与内容仍逐字节不变,故对 assistant 记录额外按 (message.id + 内容签名)
 * 去重。为何是"内容签名"而非只按 message.id:CLI 把一次 API 调用(一个 message.id)
 * 的每个内容块【拆成多条记录】写入(thinking / text / tool_use 各一条,uuid 各异),
 * 只按 message.id 去重会吞掉同一次调用的其余块(丢正文/工具调用)。内容签名既能区分
 * 同一 message.id 下的不同块、又能认出重放的同一个块。实测 8 个真实会话此键零误删。
 * user 记录不参与 message.id 去重(可能无/共享 message.id,按 uuid 已足够)。
 */
// r207:主会话文件里行首 type 不是这四类的(元数据行:api-request、queue-operation、last-prompt……)整理时用不到,
// 快速扫描直接跳过、不解析。唯一的例外照常解析:行里出现 "uuid" 键 —— dedupReplayedRecords 按顶层 uuid 认重复、
// 不看类型,跳过带 uuid 的行可能改变哪一条算首见;照常解析就与原来逐条全解析的结果相同。
const MAIN_RECORD_TYPES = new Set(['user', 'assistant', 'system', 'attachment', 'tool_use_summary']);
const UUID_KEY_BYTES = Buffer.from('"uuid"');
function skipMainFileLine(type, rawLine) {
  return !MAIN_RECORD_TYPES.has(type) && rawLine.indexOf(UUID_KEY_BYTES) === -1;
}

// r363 M1: 清洗历史 tool_use_summary 摘要纯文本（剥控制符与 Bidi 覆盖符，按码点截断防 HTML/界面欺骗）。
const TOOL_SUMMARY_CTRL_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
export const TURN_TOOL_SUMMARIES_MAX = 64;

export function sanitizeToolSummaryText(raw, maxLen = 120) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(TOOL_SUMMARY_CTRL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 120;
  const chars = Array.from(cleaned);
  return chars.length > limit ? `${chars.slice(0, limit).join('').trimEnd()}…` : cleaned;
}

const FORBIDDEN_TOOL_SUMMARY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function attachToolSummaryToTurn(turn, toolUseIds, summary) {
  if (!turn || !summary || !Array.isArray(toolUseIds) || toolUseIds.length === 0) return;
  if (!turn.toolSummaries || typeof turn.toolSummaries !== 'object') {
    turn.toolSummaries = Object.create(null);
  }
  const map = turn.toolSummaries;
  for (const rawId of toolUseIds) {
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id || FORBIDDEN_TOOL_SUMMARY_KEYS.has(id)) continue;
    if (Object.prototype.hasOwnProperty.call(map, id)) {
      delete map[id];
    }
    map[id] = summary;
    const keys = Object.keys(map);
    if (keys.length > TURN_TOOL_SUMMARIES_MAX) {
      delete map[keys[0]];
    }
  }
  if (Object.keys(map).length === 0) delete turn.toolSummaries;
}

export function dedupReplayedRecords(rawRecords) {
  const seenRecordUuids = new Set();
  const seenAssistantBlocks = new Set();
  return rawRecords.filter((r) => {
    const u = r?.uuid;
    if (u) {
      if (seenRecordUuids.has(u)) return false;
      seenRecordUuids.add(u);
    }
    if (r?.type === 'assistant') {
      const mid = r?.message?.id;
      if (mid) {
        const sig = mid + '\u0000' + JSON.stringify(r?.message?.content ?? null);
        if (seenAssistantBlocks.has(sig)) return false;
        seenAssistantBlocks.add(sig);
      }
    }
    return true;
  });
}

/**
 * 判断 ExitPlanMode 的 toolCall 是否携带“已批准”结果。
 * 实现在前后端共用的 plan.js；这里保留导出以兼容 reader 调用方。
 *   - SDK 引擎批准 = allow, tool_result 非错误;
 *   - 旧 hook 路径批准 = deny 收尾, 但 result 文案含“用户已批准此计划”。
 */
/**
 * 同计划卡折叠(r32-plan-flood,根因见 getSessionMessages 顶部说明):/goal 的会话级
 * Stop 钩子每轮强制续跑,CLI 每轮把同一份【已批准计划】以 ExitPlanMode 重提一次
 * (input.plan 逐字相同)。这条条都是各自独立的 message.id/uuid,dedupReplayedRecords
 * 按 uuid/message.id 认不出 → 消息流冒出 N 张相同计划卡。这里对【已构建的 messages】拍平:
 * 同一会话历史里 ExitPlanMode.input.plan 逐字相同的,只保留第一条,后续重复块去掉;
 * 若去掉后该 turn 无其余可渲染内容(text/thinking/其余 toolCalls),整条 turn 省去。
 *   · 折叠粒度 = 只去掉重复的计划块,不误伤同一条 assistant 记录里的其他内容块
 *     (该 turn 的 text/thinking/非 ExitPlanMode toolCalls 全部保留);
 *   · 保留第一条而非最后一条:计划卡应在它最初被提出的位置出现(批准/驳回动作紧邻其后),
 *     后续强制续跑重提的是同一份已批准计划的机械重复,保留最后一条会把卡挪到最近一次
 *     重复处,语义上是错的;
 *   · 若首张卡尚未批准/被驳回,而后续重提的同一份计划带有【已批准】结果,则把批准结果
 *     合并到保留卡上,避免折叠后 currentPlan/TurnBubble 只看到一张未批准卡、用户批准后
 *     “已批准的计划”常驻块缺失;
 *   · 不同计划绝不动:input.plan 不同 → 签名不同 → 各自成卡,互不影响。
 */
export function foldRepeatedPlanCards(messages) {
  const seenPlan = new Map(); // plan 签名 -> 当前保留的 ExitPlanMode toolCall
  const out = [];
  for (const m of messages) {
    if (m?.type !== 'turn') { out.push(m); continue; }
    const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
    const isPlan = (tc) => !!planSignature(tc);
    let anyDropped = false;
    const keptToolCalls = [];
    const droppedIds = new Set();
    for (const tc of toolCalls) {
      if (isPlan(tc)) {
        const sig = planSignature(tc);
        const kept = seenPlan.get(sig);
        if (kept) {
          anyDropped = true; droppedIds.add(tc.id);
          // 后来的重复卡若带有批准结果而保留卡没有,把批准结果补到保留卡上。
          const merged = mergeEquivalentPlanToolCall(kept, tc);
          if (merged !== kept) kept.result = merged.result;
          continue;
        }
        seenPlan.set(sig, tc);
      }
      keptToolCalls.push(tc);
    }
    if (!anyDropped) { out.push(m); continue; }
    // 同步去掉 blocks 里对应的 tool_use 块,保留其余内容块
    const blocks = (Array.isArray(m.blocks) ? m.blocks : []).filter(
      (b) => !(b?.type === 'tool_use' && b?.toolCall && droppedIds.has(b.toolCall.id))
    );
    // 若去掉重复计划卡后无任何可渲染内容,整条省去(普通工具回合无其余可渲染内容时同理)。
    const hasRenderable = keptToolCalls.length > 0
      || (Array.isArray(m.text) && m.text.length > 0)
      || (Array.isArray(m.thinking) && m.thinking.length > 0);
    if (hasRenderable) out.push({ ...m, toolCalls: keptToolCalls, blocks });
    // else: 整条 turn 直接省略
  }
  return out;
}

/**
 * goal 未达成提示折叠(r32-plan-flood):Stop 钩子每轮判定未达成就写一条 goal_status
 * (met:false 无 sentinel,带 reason),消息流原本 N 条「目标未达成，已自动继续」。
 * 把同一段"未达成就"(同一 condition、中间无 met:true/sentinel 段界)里的这类记录折叠成
 * 一条 + 次数徽标;达成的最后一条(met:true)永远保留单显。中间的普通 turn 是真实工作
 * 回合(模型被强制续跑期间的实际输出),不打断这段、也不被折叠 —— 只折冗余的目标状态
 * 提示,不动对话内容。
 *   · 实现位置(reader 而非前端):goal_status 只进 transcript 不进 stream-json,折叠发生
 *     在历史消息构建处,历史列表与流式列表的 goal 分支共用同一消息,一处折叠两处生效,
 *     无需在客户端再造一套折叠逻辑(且前端折叠无法被 getSessionMessages 级单测覆盖)。
 *   · "reason 相同或相近":同一目标追读期的 condition 恒同,reason 差异只是钩子反馈文案的
 *     细节,归并到一条(带 ×N)不再连画 N 行;避免把不同目标(condition 不同 / 被
 *     met:true 或 sentinel 隔断)合并。
 * 为不破坏 activeGoal 状态机:折叠后仍保留第一条记录的 met/met/condition/reason,
 * 仅追加 count(单条不折叠、保持原样)。
 */
export function foldRepeatedGoalNotices(messages) {
  // 逐 goal 消息定段:同 condition 的未达成记录归同一段(中间的非 goal 消息不断段);
  // met:true 或 sentinel(设置/清除)记录 = 段界,本身永不折叠。
  const segOf = new Map();    // message index -> segment id(仅未达成记录)
  const condOf = new Map();   // segment id -> condition
  let segNext = 0;
  let open = null;            // { seg }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.type !== 'goal') { continue; }
    const isNotMet = !m.met && !m.sentinel;
    if (!isNotMet) { open = null; continue; }
    const cond = m.condition || '';
    if (open && condOf.get(open.seg) === cond) {
      segOf.set(i, open.seg);
    } else {
      segNext++;
      open = { seg: segNext };
      condOf.set(segNext, cond);
      segOf.set(i, segNext);
    }
  }
  // 统计每段条数 + 段首 index
  const countOf = new Map();
  const firstOf = new Map();
  for (const [i, seg] of segOf) {
    countOf.set(seg, (countOf.get(seg) || 0) + 1);
    if (!firstOf.has(seg)) firstOf.set(seg, i);
  }
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const seg = segOf.get(i);
    if (seg != null) {
      if (firstOf.get(seg) !== i) continue;             // 折叠重复,去掉
      const c = countOf.get(seg) || 1;
      out.push(c > 1 ? { ...m, count: c } : m);          // 单条未达成保持原样
    } else {
      out.push(m);
    }
  }
  return out;
}

function dynamicProjectsDir() {
  return join(homedir(), '.claude', 'projects');
}

/** 在某个 projectHash 下按"父会话目录/subagents[/workflows/wf_*]/<sid>.jsonl"找子代理转写。 */
async function findAgentTranscript(projectHash, sessionId) {
  const rootDir = dynamicProjectsDir();
  let entries;
  try { entries = await readdir(join(rootDir, projectHash), { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const subDir = join(rootDir, projectHash, e.name, 'subagents');
    const cand = join(subDir, `${sessionId}.jsonl`);
    if (existsSync(cand)) {
      return { filePath: cand, parentSessionId: e.name, toolUseId: await readAgentToolUseId(join(subDir, `${sessionId}.meta.json`)) };
    }
    // workflow 起的 agent 深埋 subagents/workflows/wf_*/<sid>.jsonl(点开列表里的 workflow agent
    // 要能找到真身,否则 404)。多探一层 workflows/。
    try {
      for (const wf of await readdir(join(subDir, 'workflows'))) {
        const wfDir = join(subDir, 'workflows', wf);
        const wfCand = join(wfDir, `${sessionId}.jsonl`);
        if (existsSync(wfCand)) {
          return { filePath: wfCand, parentSessionId: e.name, toolUseId: await readAgentToolUseId(join(wfDir, `${sessionId}.meta.json`)) };
        }
      }
    } catch {}
  }
  return null;
}

/**
 * R12:定位会话文件并解析它的归属。三种结果:
 *   { filePath, parentSessionId, toolUseId }  找到了(普通会话 parentSessionId=null)
 *   { conflict: true }                        子代理转写不在调用方给的 projectHash 下,而在别的项目里
 *   null                                      哪里都没有这个身份
 * 归属冲突只对【子代理转写】报:AGENT_OWNER_UNRESOLVED 的名字与语义都只针对代理。普通会话
 * 在别的项目下 = 这次请求的目标不存在(404),不借代理的错误码。
 */
async function locateSessionFile(sessionId, projectHash) {
  const rootDir = dynamicProjectsDir();
  const direct = join(rootDir, projectHash, `${sessionId}.jsonl`);
  if (existsSync(direct)) return { filePath: direct, parentSessionId: null, toolUseId: null };
  const here = await findAgentTranscript(projectHash, sessionId);
  if (here) return here;
  let dirs;
  try { dirs = await readdir(rootDir); } catch { return null; }
  for (const d of dirs) {
    if (d === projectHash) continue;
    if (await findAgentTranscript(d, sessionId)) return { conflict: true };
  }
  return null;
}

/**
 * R12:子代理视图的有序展示块。按会话消息的原顺序摊平 —— 人工提示是 prompt 块,AI 回合沿用
 * messages[].blocks 的原顺序(thinking/text/tool_use,工具结果并在那次 tool_use 块里)。与
 * 母会话共用同一份块结构,前端不必为子代理另写一套渲染。
 */
function agentViewBlocks(messages) {
  const blocks = [];
  for (const m of messages) {
    if (m.type === 'user') {
      blocks.push({ type: 'prompt', content: m.text, uuid: m.uuid, timestamp: m.timestamp });
    } else if (m.type === 'turn') {
      for (const b of (m.blocks || [])) blocks.push(b);
    }
  }
  return blocks;
}

// r200:子代理在历史列表里的模型。首 = 画像前 40 条里第一条助手记录的模型(新版命令行的子代理转写第 17 条
// 才是第一条助手记录,原来只看前 5 条会是空的;前 40 条里那条是伪模型名时退回前 5 条那份),
// 尾 = 后 40 条里最后一条真模型。model 仍给首个(与原来同义);首尾不同再给 models = [首, 尾],页面显示「首 → 尾」。
// 不改画像格式(PROFILE_VERSION 不动),所以中间换过又换回(甲 → 乙 → 甲)的这里只看得到「甲」,完整顺序在子代理页。
function agentModelFields(profile, agent) {
  const first = realModelName(profile?.headAssistantModel) || realModelName(agent?.assistantModel);
  const last = realModelName(profile?.tailAssistantModel);
  return { model: first || last || null, ...(first && last && first !== last ? { models: [first, last] } : {}) };
}

// r200:子代理页要的模型轨迹 —— 按先后用过的模型(相邻相同只记一次,伪模型名不算),以及「原模型的回复被
// 安全检查拦下、命令行换了模型」的那一次(没有给 null)。被拦的两种认法都认:助手记录 message.stop_reason 为
// 'refusal';命令行紧跟着插的 isMeta 用户记录带 refusedMessageId(= 被拦那条的 message.id)。类别取被拦那条的
// message.stop_details.category,没有给 null(页面写「未知」)。
// r206:换上来的模型 = 被拦那次调用之后紧跟的那一次调用(按 message.id 去重后的下一次,伪模型名的记录不算调用)
// 的模型,且与被拦那次不同;紧跟的那次还是原模型(没换)就不认这次被拦。原来取的是模型列表里排在后面的第一个
// 不同模型,隔了很久才换的也被认成「被拦后换的模型」。模型先后列表(models)不受影响。
function agentModelTrail(records) {
  const models = [];
  const calls = [];         // 按 message.id 去重后的助手调用,按先后:{ model, category, index }
  const byId = new Map();   // message.id → calls 里的那一项
  const refused = [];
  const mark = (info) => { if (info && !refused.includes(info)) refused.push(info); };
  for (const rec of records || []) {
    if (rec?.type === 'assistant') {
      const msg = rec.message || {};
      const model = realModelName(msg.model);
      if (!model) continue;
      if (models[models.length - 1] !== model) models.push(model);
      // 同一条消息按内容块拆成几条记录落盘(message.id 相同),只算一次调用,类别以带着 stop_details 的那条为准;
      // 没有 message.id 的记录各算一次。index = 这次调用在 calls 里的位置,calls[index + 1] 就是紧跟的那次。
      let info = typeof msg.id === 'string' ? byId.get(msg.id) : null;
      if (!info) {
        info = { model, category: null, index: calls.length };
        calls.push(info);
        if (typeof msg.id === 'string') byId.set(msg.id, info);
      }
      const category = msg.stop_details?.category;
      if (typeof category === 'string' && category) info.category = category;
      if (msg.stop_reason === 'refusal') mark(info);
    } else if (rec?.type === 'user' && typeof rec.refusedMessageId === 'string') {
      mark(byId.get(rec.refusedMessageId));
    }
  }
  for (const r of refused) {
    const next = calls[r.index + 1];
    if (next && next.model !== r.model) return { models, modelRefusal: { originalModel: r.model, fallbackModel: next.model, category: r.category } };
  }
  return { models, modelRefusal: null };
}

// r200:命令行的换模型通知(system/model_refusal_fallback:原模型的回复被安全检查拦下,命令行换了模型接着答)
// → 对话里一条 'model-fallback' 条目,与页面直播时画的同形(client/src/utils/modelFallback.js 的 modelFallbackNoticeOf)。
// 落盘记录的字段是 originalModel / fallbackModel / apiRefusalCategory,下划线写法也认;没有类别给 null,页面写「未知」。
function modelFallbackNotice(record) {
  const text = (v) => (typeof v === 'string' && v ? v : null);
  return {
    type: 'model-fallback',
    uuid: text(record.uuid) || 'model-fallback-' + (text(record.requestId) || text(record.request_id) || text(record.timestamp) || ''),
    timestamp: text(record.timestamp),
    originalModel: text(record.originalModel) || text(record.original_model),
    fallbackModel: text(record.fallbackModel) || text(record.fallback_model),
    category: text(record.apiRefusalCategory) || text(record.api_refusal_category),
    content: typeof record.content === 'string' ? record.content : '',
  };
}

// ── r217:当前分支(接口 3.0.3)与待生效回退点(接口 3.0.6)────────────────────────────
// 开发包按需加载(只有读历史、回退、分叉的检查用得到),不拖慢只用本文件其他函数的地方。
let sdkModulePromise = null;
const loadSdk = () => (sdkModulePromise ??= import('@anthropic-ai/claude-agent-sdk'));

// 开发包按 dir 换算项目目录名(sdk.mjs 的 No() 与 ju():真实路径,macOS 上 NFC,非字母数字换成 -,超过 200 字符截断加校验码),
// 与命令行相同,换算用 utils/safe-path.js 的 projectDirNameOf。真实路径异步取并限时(realpathWithinLimit,同一路径在途复用),
// 一次调用里的所有候选共用一个期限(REALPATH_TIMEOUT_MS,500 ms):到点就不给 dir,也不再往前找。

// 最后一条 cwd 对不上时往前找,去重后最多看这么多个不同的 cwd(含最后那条):每看一个都要取一次真实路径。
const SDK_DIR_CANDIDATES_MAX = 16;

/**
 * 读当前分支时给开发包的 dir(接口 3.0.3 第 1 步)。不给会话文件路径时同改动前:会话记录里最后一条带 cwd 的记录的 cwd
 * (sdkDirOf),没有时 undefined,不取真实路径。
 * 给了会话文件路径时,按开发包的规则换算 —— cwd 的真实路径(macOS 上再做 NFC 归一)换算出的目录名 —— 就是会话文件所在
 * 目录名才给(macOS 与 Windows 不分大小写),给的是记录里的原始 cwd。先看最后一条 cwd,对得上就给它(只解析这一个,同改前);
 * 对不上时(r221:会话里在终端换过目录,最后一条 cwd 不是会话所在目录)从新到旧往前看记录里其他不同的 cwd,逐个换算,
 * 第一个对得上的就给;去重后最多看 SDK_DIR_CANDIDATES_MAX 个,都对不上返回 undefined。
 * 真实路径取不到(解析出错,例如工作目录已删除)时同开发包(No() 的 catch 分支)改用原路径换算。原始路径换算对得上而真实
 * 路径对不上(cwd 是符号链接)按对不上:开发包只按真实路径找,找不到会话文件时会在该 cwd 下执行 git worktree list(最多
 * 5 秒);不给 dir 时它按会话编号在全部项目目录里找,同一编号在别的项目目录里还有一份时可能读到那一份。
 * 限时:整次调用共用一个期限,从第一次取真实路径之前算起 REALPATH_TIMEOUT_MS,每个候选只给剩下的时间;剩下的不大于 0 或
 * 解析超时,都立即返回 undefined、不再往前找。所以一次调用等真实路径合计不超过一次超时,与只解析最后一条时的上限相同:
 * 返回 undefined 时读取不给 dir、不缓存,每次读历史都要再等一遍,不能让每个候选各等一次(卡住的网络盘,或每个都慢而不超时)。
 * win32:以两个路径分隔符开头的候选(r243 起含最后一条)(反斜杠、正斜杠任意组合:网络共享路径,以及长路径前缀、设备路径
 * 前缀开头的)跳过,不取真实路径、不计入 SDK_DIR_CANDIDATES_MAX。Windows 对网络共享路径取真实路径会连到路径里的主机并带上
 * 当前用户的登录凭据,而会话文件可能是从别处拷来的。r243 起最后一条也照此跳过(R221-1)。macOS / Linux 不按路径形态
 * 跳过(网络盘从路径上看不出),耗时由共用期限兜住。platform、realpathOf 只供单测模拟其他系统与慢的、卡住或出错的解析。
 */
export async function sdkReadDirFor(records, filePath, platform = process.platform, realpathOf = realpath) {
  const dir = sdkDirOf(records);
  if (!dir || typeof filePath !== 'string' || !filePath) return dir;
  const fileDirName = basename(dirname(filePath));
  // 整次调用共用一个期限(写法同 utils/safe-path.js 的 resolveProjectDirName):每个候选取真实路径只给剩下的时间,剩下的
  // 不大于 0 时不再解析、按超时处理。每个候选单独限时的话,每个都慢而不超时(例如各 450 ms)会累积到 16 × 0.5 ≈ 8 秒。
  const deadline = Date.now() + REALPATH_TIMEOUT_MS;
  const realpathBeforeDeadline = (p) => {
    const left = deadline - Date.now();
    return left > 0 ? realpathWithinLimit(realpathOf, p, left) : Promise.resolve(REALPATH_TIMED_OUT);
  };
  // sdkDirOf 给出了 dir,records 必是数组,从新到旧第一个带 cwd 的就是 dir。边往前扫边判,对得上立即返回,不先扫完整份记录。
  const looked = new Set(); // 见过的不同 cwd,去重用(含 win32 上跳过的)
  let resolvedCount = 0;    // 取过真实路径的不同 cwd 个数(含最后那条),到 SDK_DIR_CANDIDATES_MAX 就停
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    // 带 cwd 的记录:与 sdkDirOf 同一判据
    if (!r || typeof r !== 'object' || typeof r.cwd !== 'string' || !r.cwd || looked.has(r.cwd)) continue;
    const cwd = r.cwd;
    looked.add(cwd);
    // win32 上以两个路径分隔符开头的 cwd(网络共享路径、长路径前缀、设备路径前缀,斜杠方向任意组合)一律跳过、不计数,最后一条
    // 也不例外(r243,R221-1):取它的真实路径会连到路径里的主机并带上登录凭据。全部跳过或对不上时返回 undefined,读取随即不带
    // dir 调开发包,开发包按会话编号找会话文件、不解析 cwd。
    if (isWindowsNetworkPath(cwd, platform)) continue;
    resolvedCount++;
    const real = await realpathBeforeDeadline(cwd);
    if (real === REALPATH_TIMED_OUT) return undefined;
    const name = projectDirNameOf(real ?? cwd, platform);
    // win32 上 projectDirNameOf 照旧不截断(Windows 本轮保持现状),开发包却截断:超过 200 字符时两边的名字不同,同改前按对不上。
    const tooLongOnWin32 = platform === 'win32' && name.length > PROJECT_DIR_NAME_MAX;
    if (!tooLongOnWin32 && sameProjectDirName(name, fileDirName, platform)) return cwd;
    if (resolvedCount >= SDK_DIR_CANDIDATES_MAX) break;
  }
  return undefined;
}

/**
 * 开发包 getSessionMessages 读出的当前分支(接口 3.0.3 第 1 步)。dir 按 sdkReadDirFor 取(filePath = 会话文件路径,可省;
 * 省略时同改动前);给了 dir 而读到 0 条时不给 dir 再读一次(开发包按 dir 换算的目录名与会话文件所在目录不一致时返回 0 条、不报错)。
 * 不给 dir 的读取(第一次就不给,或上面的重读)按会话编号在全部项目目录里找,可能读到别的项目目录里同一编号的另一份:
 * 判出不属于这份记录(sdkBranchForeignTo)时返回 null,与读取失败同一口径(一条不藏、回退点按无效)。给了 dir 的读取不查。
 * 读取抛错返回 null;日志由用到结果的地方记(branchFilter 自己记一行 [session-branch]),这里不记。
 * 返回的是精简后冻结的副本(slimSdkMessages),命中缓存与否形态相同。给了 dir 的读取按 readWithDirCached 缓存。
 * sdkRead 只供单测注入假的读取函数,省略时用开发包的 getSessionMessages。
 */
export async function readCurrentBranch(sessionId, records, filePath, { sdkRead } = {}) {
  try {
    const read = sdkRead ?? (await loadSdk()).getSessionMessages;
    const dir = await sdkReadDirFor(records, filePath);
    if (dir) {
      const withDir = await readWithDirCached(read, sessionId, dir, filePath);
      if (!withDir) return null;
      if (withDir.length) return withDir;
    }
    const msgs = await read(sessionId, { includeSystemMessages: true });
    if (!Array.isArray(msgs)) return null;
    return sdkBranchForeignTo(records, msgs) ? null : slimSdkMessages(msgs);
  } catch {
    return null;
  }
}

// 读当前分支的结果缓存(方案风险 R1-2):开发包每次都把整份会话记录重读一遍,几百 MB 的会话在读历史、预览、提交、发送前
// 判回退点各读一遍就各慢近 1 秒。按会话文件路径存一份,最多 BRANCH_CACHE_MAX 份,按最近使用淘汰。
// 不给 dir 的读取不存:开发包按会话编号在全部项目目录里找,读到的未必是这个文件,这个文件没变不能说明结果没变;
// 这种读取只在工作目录对不上(已删除、符号链接、记录里没有 cwd)时才走,不存的代价小。读取失败与空结果也不存。
const BRANCH_CACHE_MAX = 8;
const branchCache = new Map();     // 会话文件路径 → { sig, value }
const branchInflight = new Map();  // 会话文件路径 + 签名 → 读取中的 Promise(同时来的同一份读取只读一次)

// 调用方(session-branch.js 的各函数)只用到 type、uuid,planNativeRewind 另用 timestamp 与 isQueuedCommand:只留这几项,
// 不存消息正文。数组与元素都冻结:同一份结果会交给多个调用方,谁改都会抛错,污染不了缓存。不是对象的元素换成 null
// (调用方本来就跳过),条数不变。
function slimSdkMessages(msgs) {
  return Object.freeze(msgs.map((m) => {
    if (!m || typeof m !== 'object') return null;
    const slim = { type: m.type, uuid: m.uuid };
    if (m.timestamp !== undefined) slim.timestamp = m.timestamp;
    if (m.isQueuedCommand === true) slim.isQueuedCommand = true;
    return Object.freeze(slim);
  }));
}

// 文件没变的判据:大小、修改时刻、改动时刻、inode 都相同(整份重写后改名的 inode 会变)。取不到时 null(不缓存)。
async function fileSignatureOf(filePath) {
  try {
    const st = await stat(filePath);
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  } catch {
    return null;
  }
}

// 给了 dir 的读取:sdkReadDirFor 只在 dir 换算出的目录就是会话文件所在目录时才给,读的就是 filePath 这个文件。
// 会话编号、dir 与文件签名都相同就复用;读之前与读之后各取一次签名,不同(读的时候文件在变)就不存。返回精简副本或 null。
async function readWithDirCached(read, sessionId, dir, filePath) {
  const readNow = async () => {
    const got = await read(sessionId, { dir, includeSystemMessages: true });
    return Array.isArray(got) ? slimSdkMessages(got) : null;
  };
  if (typeof filePath !== 'string' || !filePath) return readNow();
  const before = await fileSignatureOf(filePath);
  if (!before) return readNow();
  const sig = JSON.stringify([sessionId, dir, before]);
  const hit = branchCache.get(filePath);
  if (hit && hit.sig === sig) {
    branchCache.delete(filePath);
    branchCache.set(filePath, hit);
    return hit.value;
  }
  const key = JSON.stringify([filePath, sig]);
  let pending = branchInflight.get(key);
  if (!pending) {
    pending = (async () => {
      const value = await readNow();
      if (value && value.length && (await fileSignatureOf(filePath)) === before) {
        branchCache.delete(filePath);
        branchCache.set(filePath, { sig, value });
        while (branchCache.size > BRANCH_CACHE_MAX) branchCache.delete(branchCache.keys().next().value);
      }
      return value;
    })().finally(() => branchInflight.delete(key));
    branchInflight.set(key, pending);
  }
  return pending;
}

/** 回退点文件里文件级有效的那份;没有文件、读不了、格式不合格都返回 null(读取方只忽略、不删,接口 3.0.6)。 */
export function wellFormedRewindPoint(sessionId) {
  const point = readRewindPoint(sessionId);
  return point && isRewindPointWellFormed(point, sessionId) ? point : null;
}

/**
 * 回退点对应的会话记录(接口 3.3:发送前判回退点、收到 result 后复查):回退点文件里记的 projectHash 那一份,即回退提交时
 * 用的那份(文件级校验不查 projectHash,格式由 findSessionFile 查)。回退点文件级无效、projectHash 缺失或格式不合格、
 * 那份文件不存在时同 findSessionFile 不带 projectHash(readdir 顺序的第一份)。
 */
export async function rewindPointSessionFile(sessionId) {
  return findSessionFile(sessionId, { projectHash: wellFormedRewindPoint(sessionId)?.projectHash });
}

/**
 * 这个会话此刻的有效回退点(文件级 + 记录级都有效,接口 3.0.6),没有时 null。供改写或复制整份记录的操作拦截(接口 3.6)。
 * 没有回退点文件时不读会话记录、不调开发包;开发包读不到时按无效(与读历史同一口径)。
 */
export async function liveRewindPointOf(sessionId, filePath) {
  const point = wellFormedRewindPoint(sessionId);
  if (!point) return null;
  let records;
  try { records = await parseJsonl(filePath); } catch { return null; }
  return isRewindPointLive(point, records, await readCurrentBranch(sessionId, records, filePath)) ? point : null;
}

/**
 * 发送这一轮收到 result 后的复查(接口 3.3 / 3.0.6):回退点此刻该不该删。没有回退点文件 → false;文件级无效(含解析不了)→ true;
 * 记录级无效 → true;没有会话文件、读不了会话记录、开发包读不到 → false:判不出记录级,不删(同提交时的复查)。
 */
export async function rewindPointIsStale(sessionId, filePath) {
  const file = rewindPointPath(sessionId);
  if (!file || !existsSync(file)) return false;
  const point = readRewindPoint(sessionId);
  if (!point || !isRewindPointWellFormed(point, sessionId)) return true;
  if (!filePath) return false;
  let records;
  try { records = await parseJsonl(filePath); } catch { return false; }
  const sdkMessages = await readCurrentBranch(sessionId, records, filePath);
  if (!sdkMessages || sdkReadFailureOf(records, sdkMessages)) return false;
  return !isRewindPointLive(point, records, sdkMessages);
}

// ── r364 / r365: 历史指纹、ETag、分页版本与组装分层缓存 / 订阅去重 ────────────────────
const HISTORY_FORMAT_VERSION = 'r365-v1';
export const PARSED_CACHE_MAX_ENTRIES = 6;
export const PARSED_CACHE_MAX_BYTES = 128 * 1024 * 1024;
export const PARSED_CACHE_SINGLE_FULL_MAX_BYTES = 64 * 1024 * 1024;

const parsedSessionCache = new Map(); // contentSig -> { kind: 'full'|'meta', ..., estimatedBytes }
let parsedSessionCacheBytes = 0;
const parsedInflight = new Map();     // contentSig -> { controller, refCount, promise }

function makeAbortError() {
  return Object.assign(new Error('history read aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

/** 跨平台相对路径归一化（\ -> /、去 ./，win32 下可选转小写）。 */
export function normalizeRelKey(relPath, { platform = process.platform } = {}) {
  let s = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (platform === 'win32') s = s.toLowerCase();
  return s;
}

function statToken(st) {
  if (!st) return 'none';
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
}

async function optionalStatToken(filePath) {
  if (!filePath) return 'none';
  try {
    const st = await stat(filePath);
    return statToken(st);
  } catch {
    return 'none';
  }
}

/**
 * 计算当前会话/子代理内容的强校验指纹 contentSig（严禁包含分页参数元组）。
 * 覆盖主文件、回退点、附件 sidecar、turnMetrics 与按 normalizeRelKey 字典序排序的子代理转写与 meta。
 */
export async function computeHistoryFingerprint(loc, sessionId, projectHash) {
  const mainStat = await stat(loc.filePath);
  const regularFile = mainStat.isFile();
  const viewKey = loc.parentSessionId ? `agent:${loc.parentSessionId}` : 'session';
  const parts = [
    projectHash,
    sessionId,
    viewKey,
    statToken(mainStat),
    await optionalStatToken(attachmentsSidecarPath(sessionId)),
  ];

  if (!loc.parentSessionId) {
    const rewindFile = rewindPointPath(sessionId);
    parts.push(await optionalStatToken(rewindFile));
    const lowerSid = String(sessionId || '').toLowerCase();
    const metricsFile = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(lowerSid)
      ? join(metricsDir(), `${lowerSid}.json`)
      : null;
    parts.push(await optionalStatToken(metricsFile));

    const subDir = join(dynamicProjectsDir(), projectHash, sessionId, 'subagents');
    const subFiles = await listSubagentTranscripts(subDir);
    if (subFiles.length > 0) {
      const normalized = await Promise.all(subFiles.map(async (f) => {
        const relRaw = f.filePath.startsWith(subDir)
          ? f.filePath.slice(subDir.length).replace(/^[/\\]+/, '')
          : f.filePath;
        const rel = normalizeRelKey(relRaw, { platform: 'posix' });
        const metaSig = await optionalStatToken(f.metaPath);
        const st = f.st;
        return {
          rel,
          sig: `${rel}|${st.size}:${st.mtimeMs}:${st.ino}|${metaSig}`,
        };
      }));
      normalized.sort((a, b) => (a.rel < b.rel ? -1 : (a.rel > b.rel ? 1 : 0)));
      for (const item of normalized) parts.push(item.sig);
    }
  } else {
    const metaPath = loc.filePath.endsWith('.jsonl')
      ? `${loc.filePath.slice(0, -'.jsonl'.length)}.meta.json`
      : null;
    parts.push(await optionalStatToken(metaPath));
  }

  const contentSig = createHash('sha1').update(JSON.stringify(parts)).digest('hex');
  return { contentSig, mainStat, regularFile };
}

/**
 * 由 contentSig + 十进制规范化查询参数元组 + 格式版本号生成 24 位 hex historyVersion。
 * 等价十进制参数（如 limit=0120 与 limit=120；传 anchorUuid 缺 limit 归一 '120'）共享同一版本号。
 */
export function computeHistoryVersion(contentSig, paging = {}) {
  const hasAnchor = typeof paging?.anchorUuid === 'string' && paging.anchorUuid.length > 0;
  let effectiveLimit = 'all';
  if (Number.isSafeInteger(paging?.limit) && paging.limit >= 1) {
    effectiveLimit = String(paging.limit);
  } else if (hasAnchor) {
    effectiveLimit = String(HISTORY_ANCHOR_DEFAULT_LIMIT);
  }
  const effectiveBefore = Number.isSafeInteger(paging?.before) && paging.before >= 0
    ? String(paging.before)
    : '';
  const untilUuid = typeof paging?.untilUuid === 'string' ? paging.untilUuid : '';
  const anchorUuid = hasAnchor ? paging.anchorUuid : '';
  const includeTurnIndex = paging?.includeTurnIndex === false ? '0' : '1';
  const compact = paging?.compact === true ? '1' : '0';
  const payload = compact === '1'
    ? [
        HISTORY_FORMAT_VERSION,
        contentSig,
        [effectiveLimit, effectiveBefore, untilUuid, anchorUuid, includeTurnIndex, compact],
      ]
    : [
        HISTORY_FORMAT_VERSION,
        contentSig,
        [effectiveLimit, effectiveBefore, untilUuid, anchorUuid, includeTurnIndex],
      ];
  return createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

/** RFC 9110 If-None-Match 弱比较（支持 * 与多实体标签逗号列表）。 */
export function matchesIfNoneMatch(headerValue, etag) {
  if (typeof headerValue !== 'string' || !headerValue.trim() || typeof etag !== 'string' || !etag) {
    return false;
  }
  const raw = headerValue.trim();
  if (raw === '*') return true;
  const targetOpaque = etag.startsWith('W/') ? etag.slice(2) : etag;
  if (!targetOpaque.startsWith('"') || !targetOpaque.endsWith('"')) return false;

  // 解析逗号分隔的实体标签列表，避免在引号内误切
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === ',')) i += 1;
    if (i >= len) break;
    if (raw[i] === '*') return true;
    let start = i;
    if (raw[i] === 'W' && raw[i + 1] === '/') {
      start = i + 2;
      i = start;
    }
    if (raw[i] !== '"') {
      // 跳过非标准段直到下一个逗号
      while (i < len && raw[i] !== ',') i += 1;
      continue;
    }
    const openQuote = i;
    i += 1;
    while (i < len && raw[i] !== '"') {
      if (raw[i] === '\\' && i + 1 < len) i += 2;
      else i += 1;
    }
    if (i < len && raw[i] === '"') {
      const candidateOpaque = raw.slice(openQuote, i + 1);
      if (candidateOpaque === targetOpaque) return true;
      i += 1;
    }
    while (i < len && raw[i] !== ',') i += 1;
  }
  return false;
}

/** 供路由层先做定位与指纹/ETag 判定（404/409 先于 304），未命中 304 再传给 getSessionMessages 复用。 */
export async function prepareSessionHistory(sessionId, projectHash, paging = {}) {
  const signal = paging?.signal;
  const onProgress = typeof paging?.onProgress === 'function' ? paging.onProgress : null;
  signal?.throwIfAborted();
  const loc = await locateSessionFile(sessionId, projectHash);
  signal?.throwIfAborted();
  if (!loc) return { notFound: true };
  if (loc.conflict) return { conflict: true };
  onProgress?.({ step: 'prepare' });
  const fp = await computeHistoryFingerprint(loc, sessionId, projectHash);
  signal?.throwIfAborted();
  const historyVersion = computeHistoryVersion(fp.contentSig, paging);
  const etag = `W/"${historyVersion}"`;
  return {
    loc,
    contentSig: fp.contentSig,
    mainStat: fp.mainStat,
    regularFile: fp.regularFile,
    historyVersion,
    etag,
  };
}

function getParsedCache(contentSig) {
  const hit = parsedSessionCache.get(contentSig);
  if (!hit) return null;
  parsedSessionCache.delete(contentSig);
  parsedSessionCache.set(contentSig, hit);
  return hit;
}

function putParsedCache(contentSig, entry) {
  const existing = parsedSessionCache.get(contentSig);
  if (existing) {
    parsedSessionCacheBytes -= existing.estimatedBytes;
    parsedSessionCache.delete(contentSig);
  }
  if (entry.estimatedBytes > PARSED_CACHE_MAX_BYTES) return;
  while (
    parsedSessionCache.size >= PARSED_CACHE_MAX_ENTRIES
    || (parsedSessionCacheBytes + entry.estimatedBytes > PARSED_CACHE_MAX_BYTES && parsedSessionCache.size > 0)
  ) {
    const oldestKey = parsedSessionCache.keys().next().value;
    const oldest = parsedSessionCache.get(oldestKey);
    parsedSessionCache.delete(oldestKey);
    parsedSessionCacheBytes -= oldest.estimatedBytes;
  }
  parsedSessionCache.set(contentSig, entry);
  parsedSessionCacheBytes += entry.estimatedBytes;
}

/**
 * 订阅计数型解析在途去重（键严格仅绑定 contentSig）：
 * - 入口先判 reqSignal?.aborted（不增 refCount、不挂监听）；
 * - 维护 progressListeners 集合向所有活跃订阅者广播进度并在取消/完成时注销，防首端断连或慢解析致后来者误 504；
 * - 每订阅者局部 released 幂等释放锁；
 * - refCount 归零时先验身份删键再 controller.abort()；
 * - finally 验身份删键并清空监听集合。
 */
export function subscribeParsedInflight(key, reqSignal, runner, onProgress = null) {
  if (reqSignal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  const progressFn = typeof onProgress === 'function' ? onProgress : null;
  let entry = parsedInflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const progressListeners = new Set();
    if (progressFn) progressListeners.add(progressFn);
    const emitProgress = (ev) => {
      for (const fn of [...progressListeners]) {
        try { fn(ev); } catch {}
      }
    };
    entry = { controller, refCount: 0, promise: null, progressListeners };
    parsedInflight.set(key, entry);
    let started;
    try {
      started = Promise.resolve(runner(controller.signal, emitProgress));
    } catch (err) {
      started = Promise.reject(err);
    }
    const run = started.finally(() => {
      entry.progressListeners.clear();
      if (parsedInflight.get(key) === entry) {
        parsedInflight.delete(key);
      }
    });
    run.catch(() => {});
    entry.promise = run;
  } else if (progressFn) {
    entry.progressListeners.add(progressFn);
  }

  entry.refCount += 1;
  return new Promise((resolve, reject) => {
    let released = false;
    let onAbort = null;

    const release = (isAbort) => {
      if (released) return;
      released = true;
      if (progressFn) entry.progressListeners.delete(progressFn);
      if (reqSignal && onAbort) {
        try { reqSignal.removeEventListener('abort', onAbort); } catch {}
        onAbort = null;
      }
      entry.refCount = Math.max(0, entry.refCount - 1);
      if (isAbort && entry.refCount === 0) {
        if (parsedInflight.get(key) === entry) {
          parsedInflight.delete(key);
        }
        try { entry.controller.abort(); } catch {}
      }
    };

    if (reqSignal) {
      onAbort = () => {
        release(true);
        reject(makeAbortError());
      };
      reqSignal.addEventListener('abort', onAbort, { once: true });
    }

    entry.promise.then(
      (val) => {
        if (released) return;
        release(false);
        resolve(val);
      },
      (err) => {
        if (released) return;
        release(false);
        reject(err);
      },
    );
  });
}

export function _resetParsedSessionCacheForTest() {
  parsedSessionCache.clear();
  parsedSessionCacheBytes = 0;
  for (const [, entry] of parsedInflight) {
    try { entry.controller.abort(); } catch {}
  }
  parsedInflight.clear();
}

export function _getParsedSessionCacheStatsForTest() {
  return {
    entries: parsedSessionCache.size,
    bytes: parsedSessionCacheBytes,
    inflight: parsedInflight.size,
    kinds: [...parsedSessionCache.values()].map((e) => e.kind),
  };
}

function extractForkedFromUuid(record) {
  const ff = record?.forkedFrom;
  if (!ff || typeof ff !== 'object' || Array.isArray(ff)) return null;
  if (typeof ff.messageUuid === 'string' && ff.messageUuid.trim()) return ff.messageUuid.trim();
  return null;
}

function hasForkedFromMarker(record) {
  const ff = record?.forkedFrom;
  if (!ff || typeof ff !== 'object' || Array.isArray(ff)) return false;
  return (typeof ff.sessionId === 'string' && ff.sessionId.trim().length > 0)
    || (typeof ff.messageUuid === 'string' && ff.messageUuid.trim().length > 0);
}

function isDialogueFlowRecord(record, isSubagentView) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (record.type === 'progress') return false;
  if (!isSubagentView && record.isSidechain === true) return false;
  if (record.type === 'assistant') return true;
  if (record.type === 'user') {
    if (peerMessageOf(record)) return true;
    if (isSubagentView && coordinatorMessageOf(record)) return true;
    if (record.isMeta) return false;
    return true;
  }
  if (record.type === 'system') {
    return record.subtype === 'model_refusal_fallback' && record.scope !== 'local';
  }
  if (record.type === 'attachment') {
    const t = record.attachment?.type;
    return t === 'goal_status' || t === 'queued_command';
  }
  return false;
}

function buildInheritanceSummary(finalMessages) {
  if (!Array.isArray(finalMessages) || finalMessages.length === 0) return null;
  let inheritedTurnCount = 0;
  let inheritedItemCount = 0;
  let lastInheritedParentUuid = null;
  for (const m of finalMessages) {
    if (m?.inherited !== true) continue;
    inheritedItemCount += 1;
    if (isRoundPrompt(m)) inheritedTurnCount += 1;
    if (typeof m.forkedFromUuid === 'string' && m.forkedFromUuid) {
      lastInheritedParentUuid = m.forkedFromUuid;
    }
  }
  if (inheritedItemCount === 0) return null;
  return {
    inheritedTurnCount,
    inheritedItemCount,
    lastInheritedParentUuid,
  };
}

function formatHistoryResponse({
  finalMessages, usageTotals, historyStats, owner, view, turnIndexData, inheritanceSummary = null, historyVersion, paging,
}) {
  const page = sliceMessagesForPage(finalMessages, paging);
  const includeTurnIndex = paging?.includeTurnIndex !== false;
  const hasAnchor = typeof paging?.anchorUuid === 'string' && paging.anchorUuid.length > 0;
  const hasUntil = typeof paging?.untilUuid === 'string' && paging.untilUuid.length > 0;
  const isCompact = paging?.compact === true;
  const outMessages = isCompact ? compactMessages(page.messages) : page.messages;
  const outView = isCompact && view?.kind === 'agent'
    ? { ...view, blocks: agentViewBlocks(outMessages) }
    : view;

  const response = {
    messages: outMessages,
    usageTotals,
    historyStats,
    owner,
    view: outView,
    hasMore: page.hasMore,
    beforeCursor: page.beforeCursor,
    total: page.total,
    historyVersion,
    hasNewer: page.hasNewer === true,
    anchorMode: page.anchorMode === true,
  };

  if (isCompact) {
    response.compacted = true;
  }

  if (inheritanceSummary && view?.kind !== 'agent') {
    response.inheritanceSummary = inheritanceSummary;
  }

  if (includeTurnIndex) {
    if (view.kind === 'agent') {
      response.turnIndex = [];
      response.turnIndexTotal = 0;
      response.turnIndexTruncated = false;
    } else {
      response.turnIndex = turnIndexData.turnIndex;
      response.turnIndexTotal = turnIndexData.turnIndexTotal;
      response.turnIndexTruncated = turnIndexData.turnIndexTruncated;
    }
  }

  if (hasAnchor) {
    response.anchorFound = page.anchorFound === true;
  } else if (hasUntil) {
    response.anchorFound = page.anchorFound === true;
    response.untilReached = page.untilReached === true;
  }

  return response;
}

export async function getSessionMessages(sessionId, projectHash, paging = {}) {
  const prepared = paging?._prepared || await prepareSessionHistory(sessionId, projectHash, paging);
  if (prepared?.notFound) return { notFound: true };
  if (prepared?.conflict) return { conflict: true };
  const { loc, contentSig, mainStat: fileStat, regularFile, historyVersion } = prepared;
  const filePath = loc.filePath;
  const signal = paging?.signal;
  const onProgress = typeof paging?.onProgress === 'function' ? paging.onProgress : null;

  signal?.throwIfAborted();
  onProgress?.({ step: 'open', regularFile, bytes: 0 });

  // 1. 常规普通文件优先命中完整解析缓存（按 contentSig 跨分页复用，< 10 ms）
  const cached = regularFile ? getParsedCache(contentSig) : null;
  if (cached && cached.kind === 'full') {
    onProgress?.({ step: 'page' });
    return formatHistoryResponse({
      finalMessages: cached.finalMessages,
      usageTotals: cached.usageTotals,
      historyStats: cached.historyStats,
      owner: cached.owner,
      view: cached.view,
      turnIndexData: cached.turnIndexData,
      inheritanceSummary: cached.inheritanceSummary ?? null,
      historyVersion,
      paging,
    });
  }

  // 2. 解析执行器（完整解析并按 64 MiB 分层缓存；或对 > 64 MiB 命中轻量元缓存时跳过重算统计与索引）
  const parseFull = async (readSignal, metaCached = null, reportProgress = null) => {
    const notifyProgress = typeof reportProgress === 'function' ? reportProgress : onProgress;
    let bytesRead = 0;
    let rawRecords;
    if (regularFile) {
      rawRecords = [];
      await scanJsonlRange(filePath, {
        requireNewline: false,
        skipTypes: skipMainFileLine,
        signal: readSignal,
        onRecord: (record) => { rawRecords.push(record); },
        onProgress: (bytes) => { bytesRead = bytes; notifyProgress?.({ step: 'read', bytes }); },
      });
    } else {
      rawRecords = await parseJsonl(filePath, { signal: readSignal });
    }
    readSignal?.throwIfAborted();

    let shownRawRecords = rawRecords;
    if (!loc.parentSessionId) {
      const sdkMessages = await readCurrentBranch(sessionId, rawRecords, filePath);
      shownRawRecords = branchFilter(rawRecords, { sdkMessages, rewindPoint: wellFormedRewindPoint(sessionId) }).records;
      readSignal?.throwIfAborted();
    }
    notifyProgress?.({ step: 'sidecar', bytes: bytesRead });
    const records = dedupReplayedRecords(rawRecords);
    const shownRecords = shownRawRecords === rawRecords ? records : dedupReplayedRecords(shownRawRecords);
    hydrateSessionMediaFromRecords(loc.parentSessionId || sessionId, records, {
      filePath,
      fileStat,
      isSubagent: Boolean(loc.parentSessionId),
    });
    const attachmentsSidecar = await readAttachmentsSidecar(sessionId);
    const turnMetricsIndex = !loc.parentSessionId
      ? await loadTurnMetrics(sessionId).catch(() => null)
      : null;
    readSignal?.throwIfAborted();
    notifyProgress?.({ step: 'assemble', bytes: bytesRead });

    const assembleView = (records) => {
  // r365: 在过滤 progress 与非对话系统行后的有效对话流上求单调继承前缀 lastInheritedRecIdx（仅主会话视图）
  const isSubagentView = Boolean(loc.parentSessionId);
  let lastInheritedRecIdx = -1;
  if (!isSubagentView) {
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (!isDialogueFlowRecord(rec, false)) continue;
      if (hasForkedFromMarker(rec)) {
        lastInheritedRecIdx = i;
      } else {
        break;
      }
    }
  }
  const withInheritFields = (msg, rec, recIdx) => {
    if (recIdx > lastInheritedRecIdx) return msg;
    const ffUuid = extractForkedFromUuid(rec);
    return ffUuid ? { ...msg, inherited: true, forkedFromUuid: ffUuid } : { ...msg, inherited: true };
  };

  // Collect all tool results first, keyed by tool_use_id
  const toolResultMap = new Map();
  // r365: 记录每条 tool_result 所在底层 user 记录的 uuid、下标与 forkedFromUuid，用于多记录 turn 的 coveredUuids 与继承源回推
  const toolResultRecordMeta = new Map();
  // A 项:runId → 承载它的那次 tool_use 调用(按记录顺序 = 时间顺序)。同一 runId 可有多条
  // (resume/续跑),归属时按时间戳就近挑(见 pickWorkflowCall)。
  const workflowCalls = new Map();
  for (let recIdx = 0; recIdx < records.length; recIdx += 1) {
    const record = records[recIdx];
    if (record.type === 'user') {
      const content = normalizeContent(record.message?.content);
      for (const item of content) {
        if (item.type === 'tool_result') {
          const entry = {
            toolUseId: item.tool_use_id,
            ...toolResultBody(item.content),
            isError: item.is_error || false,
          };
          // r198:命令行把这条前台命令转到了后台(用户转的 / 为送达消息转的 / 前台超时自动转的)→ 附
          // movedToBackground + bgTaskId,卡片据此显示「已移到后台」。其余 tool_result 不多这两个键。
          if (isMovedToBackgroundResult(record.toolUseResult)) {
            entry.movedToBackground = true;
            entry.bgTaskId = typeof record.toolUseResult.backgroundTaskId === 'string' ? record.toolUseResult.backgroundTaskId : null;
          }
          // 工作流的结果才附 workflowRun;其余 tool_result 一个键都不多出来。
          const workflowRun = workflowRunOf(record.toolUseResult, entry.content);
          if (workflowRun) {
            entry.workflowRun = workflowRun;
            if (workflowRun.runId && item.tool_use_id) {
              if (!workflowCalls.has(workflowRun.runId)) workflowCalls.set(workflowRun.runId, []);
              workflowCalls.get(workflowRun.runId).push({ toolUseId: item.tool_use_id, at: record.timestamp || null });
            }
          }
          toolResultMap.set(item.tool_use_id, entry);
          if (item.tool_use_id) {
            toolResultRecordMeta.set(item.tool_use_id, {
              uuid: typeof record.uuid === 'string' && record.uuid ? record.uuid : null,
              recIdx,
              forkedFromUuid: extractForkedFromUuid(record),
            });
          }
        }
      }
    }
  }

  const messages = [];
  let currentTurn = null;
  // r244c:读子代理转写时,同一 API 消息编号(message.id)下已编到第几个内容块(跨记录连续编号,见下面 recordBlockKeys)。
  const subMsgBlockSeq = new Map();
  // CI-6:是否已渲染过真实用户消息。用于放开"开场 bare 斜杠命令"的重建(见下)。
  let sawRealUser = false;
  // 会话级用量汇总(地面真值口径):对全文件 assistant 记录的 message.usage 按
  // message.id 去重后逐条求和 —— 每个 id 对应一次真实底层 API 调用,同一调用的
  // 多条流式分片只记一次。含 sidechain/子代理记录(它们也是本会话的真实消耗;
  // 与上面 per-turn 的 usage 口径不同,后者只归集主回合)。绝不能用 result 事件
  // 的整轮累加 usage 替代(cache_read 会被加 N 遍)。
  const sessionUsageById = new Map();
  let lastPromptTsMs = null;
  let lastFlushedTurn = null;
  let lastFlushedNativeDur = false;
  let userPromptsSinceFlush = 0;

  function flushTurn() {
    if (currentTurn && (currentTurn.text.length > 0 || currentTurn.thinking.length > 0 || currentTurn.toolCalls.length > 0)) {
      const nativeDur = currentTurn._durFromSystem === true;
      delete currentTurn._durFromSystem;
      if (!(Number.isFinite(currentTurn.durationMs) && currentTurn.durationMs > 0)) {
        const endMs = currentTurn.timestamp ? Date.parse(currentTurn.timestamp) : NaN;
        const startMs = Number.isFinite(currentTurn._startTsMs) ? currentTurn._startTsMs : lastPromptTsMs;
        if (Number.isFinite(endMs) && Number.isFinite(startMs)) {
          const diff = endMs - startMs;
          if (diff >= 50 && diff <= 3_600_000) currentTurn.durationMs = diff;
        }
      }
      delete currentTurn._startTsMs;
      // W8(R1/R2):一轮可含 N 次 API 调用(工具循环),usage 此前 last-one-wins →
      // output 系统性少算(只剩最后一次调用的)。改为按 message.id 去重后四字段分别
      // 累加 → `usage`(消耗口径,供气泡输入/输出/缓存与成本)。
      // 同时保留最后一次调用的原始 usage → `ctxUsage`(上下文口径,供顶部徽章:
      // input+cache_read+cache_creation=当前上下文占用;若用累加值,N 次调用的
      // cache_read 会被加 N 遍,徽章直接爆表)。
      if (currentTurn._usageById && currentTurn._usageById.size > 0) {
        const agg = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        let last = null;
        // 逐次 API 调用各留一条 {at, usage}(顺序 = 首次出现顺序):同一个回合可能横跨
        // 分时段价的档位边界,汇总后的四字段没法再拆回"哪一段算高价" —— 客户端按这一列
        // 逐调用计价(定价看调用自己的时刻)。汇总口径与数值一字不变,这里只是**追加**字段。
        const calls = [];
        for (const entry of currentTurn._usageById.values()) {
          const u = entry.usage;
          agg.input_tokens += u.input_tokens || 0;
          agg.output_tokens += u.output_tokens || 0;
          agg.cache_read_input_tokens += u.cache_read_input_tokens || 0;
          agg.cache_creation_input_tokens += u.cache_creation_input_tokens || 0;
          last = u;
          calls.push({ at: entry.at ?? null, usage: u });
        }
        currentTurn.usage = agg;
        currentTurn.ctxUsage = last;
        currentTurn.usageCalls = calls;
      }
      delete currentTurn._usageById;
      if (turnMetricsIndex && (currentTurn._metricUuids?.size || currentTurn._metricMsgIds?.size)) {
        const matchedSteps = [];
        const seenKeys = new Set();
        if (currentTurn._metricUuids) {
          for (const u of currentTurn._metricUuids) {
            const hit = turnMetricsIndex.byUuid.get(u);
            if (hit && !seenKeys.has(hit.key)) {
              seenKeys.add(hit.key);
              matchedSteps.push(hit.step);
            }
          }
        }
        if (currentTurn._metricMsgIds) {
          for (const mid of currentTurn._metricMsgIds) {
            const hit = turnMetricsIndex.byUniqueMsgId.get(mid);
            if (hit && !seenKeys.has(hit.key)) {
              seenKeys.add(hit.key);
              matchedSteps.push(hit.step);
            }
          }
        }
        if (matchedSteps.length > 0) {
          const tm = aggregateTurnMetrics(matchedSteps, currentTurn.durationMs);
          if (tm) currentTurn.turnMetrics = tm;
        }
      }
      delete currentTurn._metricUuids;
      delete currentTurn._metricMsgIds;
      if (currentTurn._inherited === true) {
        currentTurn.inherited = true;
        if (currentTurn._lastForkedFromUuid) {
          currentTurn.forkedFromUuid = currentTurn._lastForkedFromUuid;
        }
      }
      if (currentTurn._coveredUuids && currentTurn._coveredUuids.size > 1) {
        currentTurn.coveredUuids = [...currentTurn._coveredUuids];
      }
      delete currentTurn._inherited;
      delete currentTurn._lastForkedFromUuid;
      delete currentTurn._coveredUuids;
      messages.push(currentTurn);
      lastFlushedTurn = currentTurn;
      lastFlushedNativeDur = nativeDur;
      userPromptsSinceFlush = 0;
    } else if (currentTurn) {
      // R251-1: 无可见内容的空回合被丢弃时必须清空 lastFlushedTurn，防止后续 turn_duration 误加到更早回合
      lastFlushedTurn = null;
      lastFlushedNativeDur = false;
      userPromptsSinceFlush = 0;
    }
    currentTurn = null;
  }

  for (let recIdx = 0; recIdx < records.length; recIdx += 1) {
    const record = records[recIdx];
    if (record.type === 'user') {
      // Claude Desktop injects a synthetic user message ("Continue from where
      // you left off.") flagged isMeta when it resumes a session. isMeta records
      // are CLI/Desktop bookkeeping, never a real prompt — Desktop itself never
      // renders them. Skip so they don't surface as a stray user bubble in the
      // GUI when switching into such a session.
      // r151b T-X5:跨会话消息也是 isMeta 行,要在跳过之前认出来;切一刀保住它在回合之间的位置
      // (它触发的回复从下一段开始),不算用户提问(不置 sawRealUser,没有回滚 / 分叉入口)。
      const peer = peerMessageOf(record);
      if (peer) {
        flushTurn();
        messages.push(withInheritFields(peer, record, recIdx));
        if (recIdx === lastInheritedRecIdx) flushTurn();
        continue;
      }
      // r244:子代理转写里「续派给它的消息」(发消息工具追加的用户行)落盘是 isMeta + origin.kind=coordinator,
      // 原先随 isMeta 整条跳过 → 子代理页面看不到中间有人说话、前后两段回复并成一段。只在读子代理转写时投影成
      // 用户消息(只留原文,去掉命令行加的英文模板),切一刀保住回合边界;不算真实用户提问(不置 sawRealUser)。
      const coordinator = loc.parentSessionId ? coordinatorMessageOf(record) : null;
      if (coordinator) {
        flushTurn();
        messages.push(coordinator);
        continue;
      }
      if (record.isMeta) {
        if (recIdx === lastInheritedRecIdx) flushTurn();
        continue;
      }
      // After /compact the CLI stores the summary as a synthetic `user` message
      // flagged isCompactSummary. Render a collapsed "compacted" divider instead
      // of dumping the full summary as a user bubble (matches Claude Desktop /
      // the CLI terminal UI).
      if (record.isCompactSummary) {
        flushTurn();
        lastFlushedTurn = null;
        lastFlushedNativeDur = false;
        userPromptsSinceFlush = 0;
        messages.push(withInheritFields({ type: 'compact', uuid: record.uuid, timestamp: record.timestamp }, record, recIdx));
      } else {
        const content = normalizeContent(record.message?.content);
        const textParts = content.filter((c) => c.type === 'text');
        const text = textParts.map((c) => c.text).join('\n').trim();
        const hasToolResult = content.some((c) => c?.type === 'tool_result');
        const hasMediaBlock = content.some((c) => c && (c.type === 'image' || c.type === 'document'));

        // R10:先做协议通知分类,再谈斜杠命令/人工气泡。通知在转写里插在回合中间 →
        // 切一刀保住它的真实位置(切的是 AI 回合,不造人工气泡,也就不多一个"你")。
        const notification = text ? classifyTaskNotification(text, record.origin?.kind || null) : null;
        if (notification) {
          flushTurn();
          messages.push(withInheritFields({
            type: 'task-notice',
            uuid: record.uuid,
            timestamp: record.timestamp,
            text,
            ...notification,
          }, record, recIdx));
          if (recIdx === lastInheritedRecIdx) flushTurn();
          continue;
        }

        // CI-6:开场 bare 斜杠命令(首条只发 `/skillname`,无 args)也要渲染成用户气泡。
        const cmdPrompt = reconstructCommandPrompt(text, { bareToName: !sawRealUser });
        const shownText = cmdPrompt || text;
        // 经 classifyTaskNotification 判定非系统通知（返回 null）后，仍以 <task-notification / <agent-message 开头的文本
        // 属于人工消息（人工粘贴、半闭合标签或信封后附提问等），不得再被 isLocalCommandEcho 二次吞没。
        const isHumanNoticeLike = /^\s*<(task-notification|agent-message)\b/.test(text);
        const mergedUuids = mergedSendUuidsOf(record);
        const attFields = mergedUuids
          ? { ...mergedAttachmentFields(attachmentsSidecar, [...mergedUuids, record.uuid], text), mergedUuids }
          : attachmentMessageFields(attachmentsSidecar, [record.uuid], text);
        const isMediaOnlyPrompt = !shownText && !hasToolResult && (hasMediaBlock || Boolean(attFields.attachments?.length));
        if ((shownText && (cmdPrompt || isHumanNoticeLike || !isLocalCommandEcho(text))) || isMediaOnlyPrompt) {
          // This is a real user prompt — flush previous turn and start new user message
          flushTurn();
          userPromptsSinceFlush += 1;
          if (userPromptsSinceFlush >= 2) {
            lastFlushedTurn = null;
            lastFlushedNativeDur = false;
          }
          sawRealUser = true;
          if (record.timestamp) {
            const promptTs = Date.parse(record.timestamp);
            if (Number.isFinite(promptTs)) lastPromptTsMs = promptTs;
          }
          const syntheticAction = !loc.parentSessionId && shownText ? parseControlledPrompt(shownText) : null;
          messages.push(withInheritFields({
            type: 'user',
            uuid: record.uuid,
            text: shownText || '',
            timestamp: record.timestamp,
            sessionId: record.sessionId,
            permissionMode: record.permissionMode,
            ...(syntheticAction ? { syntheticAction } : {}),
            ...(shownText && isGenuiAction(shownText) ? { genuiAction: true } : {}),
            ...attFields,
          }, record, recIdx));
        }
        // tool_result-only messages are silently merged via toolResultMap
      }

    } else if (record.type === 'assistant') {
      // 会话级用量收集(供 usageTotals)。跳过 `<synthetic>` 伪模型记录(错误占位/
      // compact 摘要,不是真实 API 调用)。首见即记,与 per-turn 去重规则一致。
      if (record.message?.usage && !/^</.test(record.message?.model || '')) {
        const sid = record.message?.id || record.uuid;
        if (sid && !sessionUsageById.has(sid)) {
          // R22/R24:上游用量无效/自相矛盾时,代理把结论(含原始数字)记在服务端自有存储里
          // (CLI 落盘只留官方字段,自定义键会被丢掉)。这里按消息 id 回读补上 code,
          // CLI 写下的数字一个字不改。
          sessionUsageById.set(sid, attachUsageIssues(record.message.usage, {
            messageId: record.message?.id || null,
            model: record.message?.model || null,
            timestamp: record.timestamp,
          }));
        }
      }
      const content = normalizeContent(record.message?.content);
      const textParts = content.filter((c) => c.type === 'text');
      const thinkingParts = content.filter((c) => c.type === 'thinking');
      const toolUses = content.filter((c) => c.type === 'tool_use');

      // If no current turn (e.g. assistant message before any user text), start one
      if (!currentTurn) {
        lastFlushedTurn = null;
        lastFlushedNativeDur = false;
        userPromptsSinceFlush = 0;
        currentTurn = {
          type: 'turn',
          uuid: record.uuid,
          thinking: [],
          text: [],
          toolCalls: [],
          // `blocks` mirrors the live-stream's orderedBlocks shape so the
          // client's primary render path (chronological text/thinking/tool
          // interleaving) works for historical messages too. Without this,
          // legacy fallback put all text first and dumped all tools at the
          // bottom — exactly the symptom the user just reported.
          blocks: [],
          model: record.message?.model || null,
          usage: null,
          timestamp: record.timestamp,
          _startTsMs: Number.isFinite(lastPromptTsMs)
            ? lastPromptTsMs
            : (record.timestamp ? Date.parse(record.timestamp) : NaN),
          sessionId: record.sessionId,
        };
      }
      if (!currentTurn._coveredUuids) currentTurn._coveredUuids = new Set();
      if (typeof record.uuid === 'string' && record.uuid) {
        currentTurn._coveredUuids.add(record.uuid);
      }
      if (recIdx <= lastInheritedRecIdx) {
        currentTurn._inherited = true;
        const ffUuid = extractForkedFromUuid(record);
        if (ffUuid) currentTurn._lastForkedFromUuid = ffUuid;
      }

      if (!loc.parentSessionId && !record.isSidechain && !record.parentToolUseId && record.isApiErrorMessage !== true && !/^</.test(record.message?.model || '')) {
        if (typeof record.uuid === 'string' && record.uuid) {
          if (!currentTurn._metricUuids) currentTurn._metricUuids = new Set();
          currentTurn._metricUuids.add(record.uuid);
        }
        if (typeof record.message?.id === 'string' && record.message.id) {
          if (!currentTurn._metricMsgIds) currentTurn._metricMsgIds = new Set();
          currentTurn._metricMsgIds.add(record.message.id);
        }
      }
      // r244:读子代理转写时记下本回合每条助手记录的 uuid(recordUuids)。重新打开一个还在跑的子代理页面时先画读回的
      // 历史、再接实时流进来的部分;流里每条消息的 uuid 与转写里那条记录相同,据此去掉已落盘的重复内容
      // (client/src/utils/agentView.js 的 agentLiveBlocks)。主会话读取不变(不带这个字段)。
      if (loc.parentSessionId && record.uuid) (currentTurn.recordUuids || (currentTurn.recordUuids = [])).push(record.uuid);
      // r244c:实时编号与记录编号对不上时(例:一条上游消息落成一条多块记录,实时事件另起编号)按 API 消息编号 + 块的先后认:
      // 同一 message.id 的内容块跨记录连续编号(命令行把一条消息按内容块拆成多条记录时,序号与只落一条记录时相同),
      // 正文 / 思考块各记一个「<message.id>#<序号>」;工具调用块由客户端按工具调用编号认。主会话读取不变(不带这个字段)。
      if (loc.parentSessionId && record.message?.id) {
        const mid = String(record.message.id);
        let seq = subMsgBlockSeq.get(mid) || 0;
        for (const c of content) {
          if ((c?.type === 'thinking' && c.thinking) || (c?.type === 'text' && c.text)) {
            (currentTurn.recordBlockKeys || (currentTurn.recordBlockKeys = [])).push(`${mid}#${seq}`);
          }
          seq += 1;
        }
        subMsgBlockSeq.set(mid, seq);
      }

      // Walk content in ORDER, appending to both the flat arrays AND blocks.
      // r183b:命令行的合成报错消息(isApiErrorMessage)拆出的文字块打 errorText 标记 ——
      // 报错原文来自上游,界面据此原样显示、不交给 Markdown。标记落在块上,子代理视图把各回合
      // 的块平铺之后也认得出;一条合成消息含多个文字块时每块都带。只多一个可选字段。
      const isApiErrorRecord = record.isApiErrorMessage === true;
      for (const c of content) {
        if (c.type === 'thinking' && c.thinking) {
          currentTurn.thinking.push(c.thinking);
          currentTurn.blocks.push({ type: 'thinking', content: c.thinking });
        } else if (c.type === 'text' && c.text) {
          currentTurn.text.push(c.text);
          currentTurn.blocks.push(isApiErrorRecord
            ? { type: 'text', content: c.text, errorText: true }
            : { type: 'text', content: c.text });
        } else if (c.type === 'tool_use') {
          const toolCall = {
            id: c.id,
            name: c.name,
            input: c.input,
            result: toolResultMap.get(c.id) || null,
            category: classifyTool(c.name),
          };
          const trMeta = toolResultRecordMeta.get(c.id);
          if (trMeta?.uuid) currentTurn._coveredUuids.add(trMeta.uuid);
          if (recIdx <= lastInheritedRecIdx && trMeta && trMeta.recIdx <= lastInheritedRecIdx) {
            currentTurn._inherited = true;
            if (trMeta.forkedFromUuid) currentTurn._lastForkedFromUuid = trMeta.forkedFromUuid;
          }
          currentTurn.toolCalls.push(toolCall);
          currentTurn.blocks.push({ type: 'tool_use', toolCall });
        }
      }

      // Update model (last one wins)。跳过 `<synthetic>` 等伪模型 id —— CLI 给
      // /compact 摘要、错误占位写的不是真实模型,污染 turn.model 会被前端的
      // 历史模型回退当成可发送的模型(U1 家族 bug 的源头之一)。
      if (record.message?.model && !/^</.test(record.message.model)) currentTurn.model = record.message.model;
      // r176:命令行把上游接口的报错写成一条合成助手消息(isApiErrorMessage / error /
      // apiErrorStatus)。把这个标记带到回合上,界面凭它在落盘的报错下面接着显示动作
      // (检查 Provider / 内容审核回退 / 体检与清理)。同一回合之后又来了正常的助手内容
      // (报错后重试成功),标记作废。只多一个可选字段,上面的模型 / 用量口径不变。
      if (record.isApiErrorMessage === true) {
        // text = 这条合成消息自己的报错原文。界面只拿它判该挂哪种动作:同一回合前面可能有
        // 正常正文(含「API key」「must be non-empty」之类字样),整回合文字会让判据放宽。
        currentTurn.apiError = {
          status: Number.isFinite(record.apiErrorStatus) ? record.apiErrorStatus : null,
          kind: typeof record.error === 'string' ? record.error : null,
          text: textParts.map((c) => c.text || '').filter(Boolean).join('\n'),
        };
      } else if (currentTurn.apiError && content.length > 0) {
        delete currentTurn.apiError;
      }
      // W8:usage 按 message.id 去重收集(同一调用的流式分片只记一次),flush 时聚合。
      // 排除 sidechain / 子代理记录(parentToolUseId)——它们的 usage 不属于主回合。
      // r244:读子代理自己的转写时每条记录都是 sidechain,那些用量就是这个子代理各回合的,照常归集(主会话读取不变)。
      if (record.message?.usage && (loc.parentSessionId || (!record.isSidechain && !record.parentToolUseId))) {
        // X2:排除全零 usage —— CLI 在 "Continue from where you left off" meta 后
        // 写入的 synthetic stop_sequence 记录 usage 全零,且因 meta 不触发 flush
        // 被并进上一回合、恰好是 Map 里最后一条 → ctxUsage 全零中毒,徽章恒 0。
        const u0 = record.message.usage;
        const nonZero = (u0.input_tokens || 0) + (u0.output_tokens || 0)
          + (u0.cache_read_input_tokens || 0) + (u0.cache_creation_input_tokens || 0) > 0;
        if (nonZero) {
          if (!currentTurn._usageById) currentTurn._usageById = new Map();
          const mid = record.message?.id || record.uuid || String(currentTurn._usageById.size);
          // **首次出现为准**(与 usage 的去重口径逐字一致):同一 message.id 的流式分片
          // 只记第一片 —— 分片的 usage 不是相同值(中间片 output 常为 0),换成"取末条/
          // 取最大"会让逐调用之和 ≠ usage,两条口径就分叉了。
          if (!currentTurn._usageById.has(mid)) {
            currentTurn._usageById.set(mid, { usage: u0, at: record.timestamp || null });
          }
        }
      }
      if (record.timestamp) currentTurn.timestamp = record.timestamp;
    } else if (record.type === 'tool_use_summary') {
      const summary = sanitizeToolSummaryText(record.summary, 120);
      const ids = Array.isArray(record.preceding_tool_use_ids)
        ? record.preceding_tool_use_ids.filter((id) => typeof id === 'string' && id.trim())
        : [];
      if (summary && ids.length > 0) {
        const idSet = new Set(ids.map((id) => id.trim()));
        const turnHasAny = (t) => Boolean(t && Array.isArray(t.toolCalls) && t.toolCalls.some((tc) => tc && idSet.has(tc.id)));
        let targetTurn = null;
        if (turnHasAny(currentTurn)) {
          targetTurn = currentTurn;
        } else if (turnHasAny(lastFlushedTurn)) {
          targetTurn = lastFlushedTurn;
        } else {
          for (let mi = messages.length - 1; mi >= 0; mi -= 1) {
            const m = messages[mi];
            if (m && m.type === 'turn' && turnHasAny(m)) {
              targetTurn = m;
              break;
            }
          }
          if (!targetTurn) targetTurn = currentTurn || lastFlushedTurn;
        }
        attachToolSummaryToTurn(targetTurn, ids, summary);
      }
    } else if (record.type === 'system' && record.subtype === 'turn_duration') {
      const dur = Number(record.durationMs);
      if (Number.isFinite(dur) && dur > 0) {
        if (currentTurn) {
          if (currentTurn._durFromSystem === true) {
            currentTurn.durationMs = (Number.isFinite(currentTurn.durationMs) ? currentTurn.durationMs : 0) + dur;
          } else {
            currentTurn.durationMs = dur;
            currentTurn._durFromSystem = true;
          }
        } else if (lastFlushedTurn) {
          if (lastFlushedNativeDur) {
            lastFlushedTurn.durationMs = (Number.isFinite(lastFlushedTurn.durationMs) ? lastFlushedTurn.durationMs : 0) + dur;
          } else {
            lastFlushedTurn.durationMs = dur;
            lastFlushedNativeDur = true;
          }
          if (lastFlushedTurn.turnMetrics && Number.isFinite(lastFlushedTurn.durationMs) && lastFlushedTurn.durationMs > 0) {
            lastFlushedTurn.turnMetrics.turnDurationMs = Math.round(lastFlushedTurn.durationMs);
          }
        }
      }
    } else if (record.type === 'system' && record.subtype === 'model_refusal_fallback') {
      // r200:命令行中途换了模型的通知。在换模型的位置切开这一轮、放一行说明(与 task-notice 同口径:切段保住位置)。
      // r206:scope 为 'local' 的是子代理 / 旁问 / 后台分支那一次回复换了模型,会话的模型没变 —— 不画进主对话,
      // 也不切开这一轮。判断放在分支里面、不写进条件:这类记录在这里吃掉,不落进后面的分支。'session' 或没有
      // scope(老版本命令行)的照旧。
      if (record.scope !== 'local') {
        flushTurn();
        messages.push(withInheritFields(modelFallbackNotice(record), record, recIdx));
      }
    } else if (record.type === 'attachment' && record.attachment?.type === 'goal_status') {
      // /goal(会话级 Stop 钩子)的唯一可见信号。实测 CLI 2.1.220:goal_status 只写进
      // transcript,stream-json 一条都不发,所以历史侧不放行 = 目标在 GUI 里完全不可见
      // (用户报"修了 loop 怎么没修 goal")。四种形态(取自 CLI 自身的写入函数):
      //   met:false + sentinel  → 刚设目标
      //   met:false 无 sentinel → 钩子判定未达成(带 reason),模型被强制续跑
      //   met:true  无 sentinel → 达成(带 reason/iterations/durationMs/tokens),目标自动清除
      //   met:true  + sentinel  → 用户 `/goal clear` 手动清除
      // 前端据"最后一条"判当前是否有活动目标,故四种都要放行(少放一种就会有残留徽章)。
      // isLocalCommandEcho 不开口子:`/goal X` 紧邻的 `<local-command-stdout>Goal set: X`
      // 与上面 sentinel 记录的 condition 逐字相同(见 check-goal-visible 的等价断言),
      // 再放行一条就是同一句话连画两行(用户气泡里的 `/goal X` 已是第三遍)。回显整体
      // 过滤是从前修过的功能,不为一条冗余信息破例。
      const g = record.attachment;
      flushTurn();
      messages.push(withInheritFields({
        type: 'goal',
        uuid: record.uuid,
        timestamp: record.timestamp,
        met: !!g.met,
        sentinel: !!g.sentinel,
        condition: typeof g.condition === 'string' ? g.condition : '',
        reason: typeof g.reason === 'string' ? g.reason : '',
        iterations: typeof g.iterations === 'number' ? g.iterations : null,
      }, record, recIdx));
    } else if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
      // 「⚡ 并入」注入的消息,在【本回合还有工具边界】时被 CLI 折叠进同一回合:磁盘上
      // 没有 user 行,原文只存在于这条 attachment —— 写在折叠位置(紧跟 queue-operation
      // {operation:'remove'}、在 AI 后续回应之前),即真实的并入点。实测对该会话 --resume
      // 后模型能一字不差复述这条消息 → CLI 在 resume 时把它重建回上下文,它是一等历史。
      // 不合成的后果:AI 行为变了,但 GUI 对话里永远看不到用户说过什么(0.2.285 的真 bug)。
      // 只认 queued_command:queue-operation 的 dequeue 之后必跟一条真 user 行,给它合成
      // 就是同一句话画两遍。record 自带 uuid,天然参与上面的 uuid 去重(resume 重放安全)。
      const a = record.attachment;
      // r193:带图并入时 CLI 落的 prompt 是数组(文字块 + 图片块,S9)。与用户行同一口径只取文字块拼接,
      // 图片块不进文字(也就不把 base64 带进页面数据);不认这种形态时这条并入消息整条消失(S14)。
      const prompt = typeof a.prompt === 'string'
        ? a.prompt
        : Array.isArray(a.prompt)
          ? a.prompt.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n')
          : '';
      // R10:同一份通知信封折叠进本回合时,CLI 落的是 queued_command(commandMode=
      // 'task-notification',无 source_uuid)。真人工并入是 commandMode='prompt' 且带
      // source_uuid —— 协议字段说了算,不靠"缺 source_uuid"或"包含标签"猜。
      const declared = a.commandMode === 'task-notification'
        ? 'task-notification'
        : a.commandMode === 'agent-message'
          ? 'agent-message'
          : (a.commandMode === 'prompt' || a.source_uuid) ? 'human' : null;
      const notification = prompt.trim() ? classifyTaskNotification(prompt, declared) : null;
      if (notification) {
        // 通知写在折叠点(回合中间)→ 与 user 形态同口径:切段保住位置,不合成人工气泡。
        flushTurn();
        messages.push(withInheritFields({
          type: 'task-notice',
          uuid: record.uuid,
          timestamp: record.timestamp || a.timestamp,
          text: prompt.trim(),
          ...notification,
        }, record, recIdx));
      } else if (prompt.trim()) {
        // flushTurn 把在飞回合从折叠点切开 → 历史天然渲染成「回合A → 引导气泡 → 回合B」,
        // 与 Claude Desktop 一致。
        flushTurn();
        messages.push(withInheritFields({
          type: 'user',
          uuid: record.uuid,
          steered: true,
          steerUuid: a.source_uuid || null,
          // 忙时触发的 action 会进队列、被 CLI 折叠成 queued_command(无 user 行),
          // 这条路径漏打标记 = "排队发出去的那次操作重开会话后展成整段"。
          ...(isGenuiAction(prompt) ? { genuiAction: true } : {}),
          text: prompt,
          timestamp: record.timestamp || a.timestamp,
          // 并入消息同样查附件 sidecar:漏了这步,带图并入的消息重开会话后图片全丢
          // (用户实报"并入的消息有图片不显示")。并入提交的 uuid 就是 steerId=
          // source_uuid,身份索引直接命中;旧的按文本哈希条目继续兜底。
          ...attachmentMessageFields(attachmentsSidecar, [a.source_uuid, record.uuid], prompt),
        }, record, recIdx));
      }
    }
    // Skip 其余 attachment、queue-operation、last-prompt、permission-mode 等
    // r365: 到达继承前缀末条记录后硬切回合，防止继承回合与支线新回合误合
    if (recIdx === lastInheritedRecIdx) {
      flushTurn();
    }
  }

  flushTurn();
  // r32-plan-flood:同计划卡折叠(见 foldRepeatedPlanCards 注释)。放在消息构建之后、
  // usageTotals 之前:折叠只影响 messages 的呈现,不影响按 record 汇总的真实用量
  // (每次底层 API 调用都是真实消耗,不能因计划卡冗余而少算)。
  const foldedMessages = foldRepeatedPlanCards(messages);
  // r32-plan-flood:goal 未达成提示折叠(见 foldRepeatedGoalNotices 注释)—— 在计划卡折叠
  // 之后串接,两者只影响 messages 的呈现,不影响按 record 汇总的真实用量。
  const finalMessages = foldRepeatedGoalNotices(foldedMessages);
  return { finalMessages, workflowCalls, sessionUsageById };
  };
  const shown = metaCached
    ? assembleView(shownRecords)
    : (shownRecords === records ? null : assembleView(shownRecords));
  const whole = metaCached ? null : assembleView(records);
  const shownResult = shown || whole;
  const finalMessages = shownResult.finalMessages;

  notifyProgress?.({ step: 'subagents', bytes: bytesRead });
  try {
    const agents = await readSessionSubagentUsage(projectHash, sessionId, {
      onProgress: notifyProgress && ((bytes) => notifyProgress({ step: 'subagents', bytes: bytesRead + bytes })),
    });
    attachSubagentUsage(finalMessages, agents, shownResult.workflowCalls);
    if (whole && whole !== shownResult) attachSubagentUsage(whole.finalMessages, agents, whole.workflowCalls);
  } catch { /* 子代理用量读不出来 = 这条会话没有金额可显示,历史照常返回 */ }
  readSignal?.throwIfAborted();
  notifyProgress?.({ step: 'page' });

  let usageTotals;
  let historyStats;
  let owner;
  let view;
  let turnIndexData;
  let inheritanceSummary;

  if (metaCached) {
    usageTotals = metaCached.usageTotals;
    historyStats = metaCached.historyStats;
    owner = metaCached.owner;
    view = metaCached.view;
    turnIndexData = metaCached.turnIndexData;
    inheritanceSummary = metaCached.inheritanceSummary ?? null;
  } else {
    usageTotals = accumulateUsage([...whole.sessionUsageById.values()]);
    usageTotals.apiCalls = whole.sessionUsageById.size;
    owner = {
      sessionId,
      projectHash,
      parentSessionId: loc.parentSessionId || null,
      toolUseId: loc.toolUseId || null,
    };
    view = loc.parentSessionId
      ? { kind: 'agent', blocks: agentViewBlocks(finalMessages), ...agentModelTrail(records) }
      : { kind: 'session', blocks: [] };
    historyStats = buildHistoryStats(whole.finalMessages);
    turnIndexData = view.kind === 'agent'
      ? { turnIndex: [], turnIndexTotal: 0, turnIndexTruncated: false }
      : buildTurnIndex(finalMessages);
    inheritanceSummary = view.kind === 'agent'
      ? null
      : buildInheritanceSummary(finalMessages);

    if (regularFile) {
      // 读盘完复核指纹未变才写入缓存，防止边读边写写入半截缓存
      const afterFp = await computeHistoryFingerprint(loc, sessionId, projectHash).catch(() => null);
      if (afterFp && afterFp.contentSig === contentSig) {
        const estFull = estimateValueBytes(
          { finalMessages, usageTotals, historyStats, owner, view, turnIndexData, inheritanceSummary },
          PARSED_CACHE_SINGLE_FULL_MAX_BYTES,
        );
        if (estFull <= PARSED_CACHE_SINGLE_FULL_MAX_BYTES) {
          putParsedCache(contentSig, {
            kind: 'full',
            finalMessages,
            usageTotals,
            historyStats,
            owner,
            view,
            turnIndexData,
            inheritanceSummary,
            estimatedBytes: estFull,
          });
        } else {
          // 极端巨图会话（> 64 MiB）：仅缓 < 1 MiB 轻量元信息与索引（不含 finalMessages / coveredUuids），零 OOM
          const metaOnly = { usageTotals, historyStats, owner, view, turnIndexData, inheritanceSummary };
          const estMeta = estimateValueBytes(metaOnly, 2 * 1024 * 1024);
          if (estMeta <= 2 * 1024 * 1024) {
            putParsedCache(contentSig, {
              kind: 'meta',
              ...metaOnly,
              estimatedBytes: estMeta,
            });
          }
        }
      }
    }
  }

  return {
    finalMessages,
    usageTotals,
    historyStats,
    owner,
    view,
    turnIndexData,
    inheritanceSummary,
  };
  };

  let parsed;
  if (!regularFile) {
    parsed = await parseFull(signal, null, onProgress);
  } else if (cached && cached.kind === 'meta') {
    parsed = await subscribeParsedInflight(
      contentSig,
      signal,
      (sharedSignal, emitProgress) => parseFull(sharedSignal, cached, emitProgress),
      onProgress,
    );
  } else {
    parsed = await subscribeParsedInflight(
      contentSig,
      signal,
      (sharedSignal, emitProgress) => parseFull(sharedSignal, null, emitProgress),
      onProgress,
    );
  }
  signal?.throwIfAborted();

  return formatHistoryResponse({
    finalMessages: parsed.finalMessages,
    usageTotals: parsed.usageTotals,
    historyStats: parsed.historyStats,
    owner: parsed.owner,
    view: parsed.view,
    turnIndexData: parsed.turnIndexData,
    inheritanceSummary: parsed.inheritanceSummary ?? null,
    historyVersion,
    paging,
  });
}

/**
 * r398 M3: 构造单工具全文端点的弱 ETag，同时绑定会话内容指纹与 toolUseId。
 */
export function buildToolPayloadEtag(contentSig, toolUseId) {
  const sig = String(contentSig || '').slice(0, 16);
  return `W/"tp-${sig}-${toolUseId}"`;
}

function findToolCallInMessages(messages, toolUseId) {
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || m.type !== 'turn') continue;
    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        if (tc && tc.id === toolUseId) return tc;
      }
    }
    if (Array.isArray(m.blocks)) {
      for (const b of m.blocks) {
        if (b && b.type === 'tool_use' && b.toolCall && b.toolCall.id === toolUseId) {
          return b.toolCall;
        }
      }
    }
  }
  return null;
}

/**
 * r398 M3: 读取指定会话（兼容主会话与子代理）中单条工具调用的完整未投影 input 与 result。
 * 复用 prepareSessionHistory 与 getSessionMessages（命中 parsedSessionCache 零重复读盘）。
 */
export async function getSessionToolPayload(sessionId, projectHash, toolUseId, options = {}) {
  const signal = options?.signal;
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const prepared = options?._prepared || await prepareSessionHistory(sessionId, projectHash, {
    includeTurnIndex: false,
    compact: false,
    signal,
    onProgress,
  });
  if (prepared?.notFound) return { notFound: true };
  if (prepared?.conflict) return { conflict: true };

  const history = await getSessionMessages(sessionId, projectHash, {
    includeTurnIndex: false,
    compact: false,
    _prepared: prepared,
    signal,
    onProgress,
  });
  if (history?.notFound) return { notFound: true };
  if (history?.conflict) return { conflict: true };

  const hit = findToolCallInMessages(history?.messages, toolUseId);
  if (!hit) return { toolNotFound: true };

  return {
    ok: true,
    sessionId,
    projectHash,
    toolUseId: hit.id,
    name: typeof hit.name === 'string' ? hit.name : '',
    input: hit.input ?? {},
    result: hit.result ?? null,
    contentSig: prepared.contentSig,
    etag: buildToolPayloadEtag(prepared.contentSig, hit.id),
  };
}

// R12:子代理的终态词汇(与 SDK 的 task_notification.status 及 GUI 的终态判据同一套)。
// chat.js 的终态簿记共用这一份,避免两处各写一遍再各自漂移。
export const AGENT_TERMINAL_STATUSES = ['completed', 'failed', 'stopped', 'killed'];

/**
 * 从一份 task-notification 信封正文里取该 toolUseId 的终态。
 * 返回 undefined = 这不是该 toolUseId 的通知;null = 是它的通知但没有可确证的终态。
 */
function notificationStatus(text, toolUseId) {
  if (typeof text !== 'string' || !text.includes(toolUseId)) return undefined;
  const id = text.match(/<tool-use-id>\s*([^<]*?)\s*<\/tool-use-id>/);
  if (!id || id[1] !== toolUseId) return undefined;
  const st = text.match(/<status>\s*([^<]*?)\s*<\/status>/)?.[1] || null;
  return AGENT_TERMINAL_STATUSES.includes(st) ? st : null;
}

/**
 * 一条记录是否留下该 toolUseId 的痕迹;有则给出它能确证的终态(没有就是 null)。
 * 单开函数而不是内联:两种落盘形态(普通 user 信封 / 折叠进回合的 queued_command)与
 * 结构化 tool_use/tool_result 都要认,单测直接喂记录对象即可。
 */
export function agentEvidenceInRecord(record, toolUseId) {
  const content = record?.message?.content;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_use' && b.id === toolUseId) return { seen: true, status: null };
      if (b.type === 'tool_result' && b.tool_use_id === toolUseId) {
        // 结构化 toolUseResult.status:前台 Task 完成时是 'completed'/'failed';
        // 后台启动的是 'async_launched'(还没结束,不算终态)。
        const st = typeof record.toolUseResult?.status === 'string' ? record.toolUseResult.status : null;
        return { seen: true, status: AGENT_TERMINAL_STATUSES.includes(st) ? st : null };
      }
      if (b.type === 'text') {
        const st = notificationStatus(b.text, toolUseId);
        if (st !== undefined) return { seen: true, status: st };
      }
    }
  }
  if (typeof content === 'string') {
    const st = notificationStatus(content, toolUseId);
    if (st !== undefined) return { seen: true, status: st };
  }
  const prompt = record?.attachment?.type === 'queued_command' ? record.attachment.prompt : null;
  if (typeof prompt === 'string') {
    const st = notificationStatus(prompt, toolUseId);
    if (st !== undefined) return { seen: true, status: st };
  }
  return null;
}

/**
 * R12(stop-task 用):某子代理身份(母会话 sid + toolUseId)在磁盘上的证据。
 * 返回 { seen: true, status: 终态或 null };该身份在母会话历史里毫无痕迹则 null ——
 * 调用方据此区分"只有历史、没有运行实例"(409 AGENT_NOT_RUNNING)与"从未找到该身份"(404)。
 * status 只有能从通知/结构化结果确证时才给:宁可 null,不猜一个假终态。
 */
export async function findAgentRunEvidence(parentSessionId, toolUseId, { projectHash, strictProjectHash = false, rejectSymlink = false } = {}) {
  if (!toolUseId) return null;
  const filePath = await findSessionFile(parentSessionId, { projectHash, strictProjectHash, rejectSymlink });
  if (!filePath) return null;
  let found = null;
  try {
    // 只要"出现过该 id 的行":readJsonlEdges 的 onLine 收原始字符串,先做一次子串过滤,
    // 大会话里把 JSON.parse 的次数从数万降到几条。
    await readJsonlEdges(filePath, 0, (raw) => {
      if (!raw.includes(toolUseId)) return;
      let rec;
      try { rec = JSON.parse(raw); } catch { return; }
      const hit = agentEvidenceInRecord(rec, toolUseId);
      if (!hit) return;
      // 同一 task 可以通知多次(每次停下都发)→ 通篇以后者为准。
      found = { seen: true, status: hit.status || found?.status || null };
    });
  } catch { return null; }
  return found;
}

/**
 * r317:只读读取母会话转写记录中真实落盘的 cwd 与最后一条 permissionMode（绝不 decodeProjectHash 伪造 cwd）。
 * 全文件轻量流式扫描：不因尾部超过 20 条非用户记录而回退 head 漏检最近的 permissionMode。
 */
export async function readSessionRecordedCwdAndMode(sessionId, { projectHash, strictProjectHash = false, rejectSymlink = false } = {}) {
  if (!isSessionIdShape(sessionId)) return { found: false, cwd: null, permissionMode: null };
  const filePath = await findSessionFile(sessionId, { projectHash, strictProjectHash, rejectSymlink });
  if (!filePath) return { found: false, cwd: null, permissionMode: null };
  let cwd = null;
  let permissionMode = null;
  try {
    await readJsonlEdges(filePath, 0, (raw) => {
      const wantCwd = !cwd && raw.includes('"cwd"');
      const wantMode = raw.includes('"permissionMode"');
      if (!wantCwd && !wantMode) return;
      let rec;
      try { rec = JSON.parse(raw); } catch { return; }
      if (wantCwd && typeof rec?.cwd === 'string' && rec.cwd) {
        cwd = rec.cwd;
      }
      if (wantMode && typeof rec?.permissionMode === 'string' && rec.permissionMode) {
        permissionMode = rec.permissionMode;
      }
    });
    return { found: true, cwd, permissionMode };
  } catch {
    return { found: false, cwd: null, permissionMode: null };
  }
}

const LAUNCH_AGENT_ID_RE = /agentId:\s*([A-Za-z0-9_-]{4,64})/;

/**
 * r317:核验母会话主转写中 toolUseId 与 agentId 的归属一致性（阻断同会话跨子代理 (T1, A2) 拼凑）。
 * 规则：
 *   0) toolUseId 必须是母会话主转写中真实由 Agent/Task 工具派发的调用（防止普通 Bash/Read/SendMessage 污染）；
 *   1) 仅对 Agent/Task 派发建立归属绑定；单条 user 记录仅在恰有 1 个 tool_result 块时才读取 rec.toolUseResult?.agentId；
 *   2) toolUseId 明确绑定到目标 agentId → true；
 *   3) 任一侧存在不同的明确绑定（T1→A1 或 A2←T2）→ false；
 *   4) 仅当 toolUseId 确有 Agent/Task 派发记录且双方均无冲突绑定时降级通过 → true。
 */
export async function verifySubagentOwnership(parentSessionId, toolUseId, agentId, { projectHash, strictProjectHash = false, rejectSymlink = false } = {}) {
  if (!isSessionIdShape(parentSessionId)) return false;
  if (typeof toolUseId !== 'string' || !WF_TOOL_USE_ID.test(toolUseId)) return false;
  if (typeof agentId !== 'string' || !WF_AGENT_ID.test(agentId)) return false;
  const filePath = await findSessionFile(parentSessionId, { projectHash, strictProjectHash, rejectSymlink });
  if (!filePath) return false;

  const dispatchedTools = new Set();
  const candidateBindings = [];

  try {
    await readJsonlEdges(filePath, 0, (raw) => {
      if (!raw.includes('tool_use') && !raw.includes('tool_result') && !raw.includes(agentId)) return;
      let rec;
      try { rec = JSON.parse(raw); } catch { return; }
      const content = rec?.message?.content;
      if (!Array.isArray(content)) return;
      let trCount = 0;
      for (const b of content) {
        if (b && typeof b === 'object' && b.type === 'tool_result') trCount += 1;
      }
      const singleTurAid = trCount === 1 && typeof rec.toolUseResult?.agentId === 'string'
        ? rec.toolUseResult.agentId
        : null;
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && typeof b.id === 'string') {
          dispatchedTools.add(b.id);
        } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          // r317:单块 tool_result 已有权威 toolUseResult.agentId 时不再正则扫自由文本，防止正文中提及另一子代理 agentId 污染归属。
          if (singleTurAid && WF_AGENT_ID.test(singleTurAid)) {
            candidateBindings.push([b.tool_use_id, singleTurAid]);
          } else {
            const bodyStr = typeof b.content === 'string'
              ? b.content
              : (Array.isArray(b.content) ? b.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : '');
            const m = bodyStr ? LAUNCH_AGENT_ID_RE.exec(bodyStr) : null;
            if (m?.[1] && WF_AGENT_ID.test(m[1])) {
              candidateBindings.push([b.tool_use_id, m[1]]);
            }
          }
        }
      }
    });
  } catch {
    return false;
  }

  if (!dispatchedTools.has(toolUseId)) return false;

  const toolToAgents = new Map();
  const agentToTools = new Map();
  for (const [tuid, aid] of candidateBindings) {
    if (!dispatchedTools.has(tuid)) continue;
    if (!toolToAgents.has(tuid)) toolToAgents.set(tuid, new Set());
    toolToAgents.get(tuid).add(aid);
    if (!agentToTools.has(aid)) agentToTools.set(aid, new Set());
    agentToTools.get(aid).add(tuid);
  }

  const boundForTool = toolToAgents.get(toolUseId);
  const boundForAgent = agentToTools.get(agentId);
  if (boundForTool && boundForTool.has(agentId)) return true;
  if (boundForTool && boundForTool.size > 0) return false;
  if (boundForAgent && boundForAgent.size > 0) return false;
  return true;
}

/**
 * r317:只读检索母会话主转写中某 workflowToolUseId 对应的工作流运行三元组（离线证据查找用，零路径透传）。
 */
export async function findWorkflowRunForToolUse(parentSessionId, workflowToolUseId, { projectHash, strictProjectHash = false, rejectSymlink = false } = {}) {
  if (!isSessionIdShape(parentSessionId)) return { seen: false, workflowRun: null };
  if (typeof workflowToolUseId !== 'string' || !WF_TOOL_USE_ID.test(workflowToolUseId)) return { seen: false, workflowRun: null };
  const filePath = await findSessionFile(parentSessionId, { projectHash, strictProjectHash, rejectSymlink });
  if (!filePath) return { seen: false, workflowRun: null };
  const dirHash = basename(dirname(filePath));
  let seen = false;
  let workflowRun = null;
  try {
    await readJsonlEdges(filePath, 0, (raw) => {
      if (!raw.includes(workflowToolUseId)) return;
      let rec;
      try { rec = JSON.parse(raw); } catch { return; }
      const content = rec?.message?.content;
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' && b.id === workflowToolUseId && b.name === 'Workflow') {
          seen = true;
        } else if (b.type === 'tool_result' && b.tool_use_id === workflowToolUseId) {
          seen = true;
          const body = toolResultBody(b.content);
          const wr = workflowRunOf(rec.toolUseResult, body.content);
          if (wr) {
            workflowRun = {
              runId: wr.runId && WF_RUN_ID.test(wr.runId) ? wr.runId : null,
              projectHash: (wr.projectHash && WF_SAFE_ID.test(wr.projectHash))
                ? wr.projectHash
                : (WF_SAFE_ID.test(dirHash) ? dirHash : null),
              sid: (wr.sid && WF_SAFE_ID.test(wr.sid)) ? wr.sid : parentSessionId,
              taskId: wr.taskId || null,
            };
          }
        }
      }
    });
  } catch {
    return { seen: false, workflowRun: null };
  }
  return { seen, workflowRun };
}

/**
 * Get session metadata (lightweight, for sidebar preview).
 */
export async function getSessionMeta(sessionId, projectHash) {
  const filePath = join(PROJECTS_DIR, projectHash, `${sessionId}.jsonl`);
  const { head, tail, totalLines } = await readJsonlEdges(filePath, 10);
  const s = await stat(filePath);

  const firstUser = head.find((r) => r.type === 'user');
  const models = [...new Set(
    head.concat(tail)
      .filter((r) => r.type === 'assistant' && r.message?.model)
      .map((r) => r.message.model)
  )];
  // EXACT cwd the CLI was launched with (Unicode-safe). Same logic as
  // listSessions — clients use this for --resume.
  const realCwd = cwdFromHead(head);

  return {
    sessionId,
    projectHash,
    projectPath: realCwd || decodeProjectHash(projectHash),
    messageCount: totalLines,
    fileSize: s.size,
    startTime: firstUser?.timestamp,
    lastActivity: tail[tail.length - 1]?.timestamp,
    models,
  };
}

/**
 * Get all active sessions from ~/.claude/sessions/
 */
export async function getActiveSessions() {
  try {
    const files = await readdir(SESSIONS_DIR);
    const sessions = [];

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const data = await parseJsonl(join(SESSIONS_DIR, file));
        // Session files might be single JSON objects, not JSONL
        const sessionData = Array.isArray(data) ? data[0] : data;
        if (sessionData) {
          sessions.push(sessionData);
        }
      } catch {
        // try reading as regular JSON(readFile 已在文件顶部静态导入,无需动态 import)
        try {
          const raw = await readFile(join(SESSIONS_DIR, file), 'utf-8');
          sessions.push(JSON.parse(raw));
        } catch {}
      }
    }

    return sessions;
  } catch {
    return [];
  }
}

// ── r223:排队消息的核对证据(接口 3.0「已处理证据」与取消证据、3.4 的读法)────────────────────────────────────
// 已处理:提问行的 uuid、提问行 mergedSendUuids 里的编号、并入附件(queued_command)的 source_uuid、reason 为
// absorbed_mid_turn 的 queue-operation remove 的 commandUuid。取消:reason 为 cleared_on_cancel 的 remove 的 commandUuid。
// enqueue、dequeue、其他 reason 的 remove 都不算。读法:从文件末尾倒读,只解析行首 type 为 user、attachment、
// queue-operation 的行(行首看不出 type 时照常解析),遇到第一条 timestamp 早于 since − 5000 毫秒的行即停(它本身不算;
// 没有 timestamp 的行照读)。只读,不写任何文件。
// 同一文件在一次后端运行内记住扫过的一段 [startPos, end):每条有证据的行留一项,项里的 m = 从 end 往前到这一行(含)
// 读到的最早 timestamp。再查时只读 end 之后新写的部分;cutoff 变早、记住的一段里没有停止行时再往前接着读。所以结果与每次
// 从末尾重新倒读相同。文件换了(dev / ino)、变小、end 之前的字节变了、新写入太多 → 丢掉记住的,重读。
const EVIDENCE_TYPES = new Set(['user', 'attachment', 'queue-operation']);
const EVIDENCE_TYPE_HINTS = ['"user"', '"attachment"', '"queue-operation"'].map((s) => Buffer.from(s));
const EVIDENCE_SLACK_MS = 5000;
const EVIDENCE_BLOCK_BYTES = 256 * 1024;
const EVIDENCE_MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const EVIDENCE_SIG_BYTES = 64;
const EVIDENCE_MAX_TAIL_BYTES = 16 * 1024 * 1024;
const EVIDENCE_MAX_ENTRIES = 50000;
const EVIDENCE_CACHE_FILES = 16;
const evidenceCache = new Map();   // filePath → { dev, ino, end, startPos, sig, entries, regionMin }

// 一行 → { ts, processed, cancelled }(ts 取不到时为 NaN);不是这三类或解析不了 → null。
function evidenceOfLine(buf) {
  const type = leadingRecordType(buf);
  if (type !== null && !EVIDENCE_TYPES.has(type)) return null;
  // 行首看不出 type 的(助手回复、附件:type 写在对象值之后),行里连这三个词都没有就不解析
  if (type === null && !EVIDENCE_TYPE_HINTS.some((h) => buf.indexOf(h) !== -1)) return null;
  let r;
  try { r = JSON.parse(buf.toString('utf-8')); } catch { return null; }
  if (!r || typeof r !== 'object' || !EVIDENCE_TYPES.has(r.type)) return null;
  const processed = [];
  const cancelled = [];
  if (r.type === 'user') {
    if (isPromptLine(r)) {
      if (typeof r.uuid === 'string' && r.uuid) processed.push(r.uuid);
      if (Array.isArray(r.mergedSendUuids)) for (const id of r.mergedSendUuids) if (typeof id === 'string' && id) processed.push(id);
    }
  } else if (r.type === 'attachment') {
    const source = r.attachment?.type === 'queued_command' ? r.attachment.source_uuid : null;
    if (typeof source === 'string' && source) processed.push(source);
  } else if (r.operation === 'remove' && typeof r.commandUuid === 'string' && r.commandUuid) {
    if (r.reason === 'absorbed_mid_turn') processed.push(r.commandUuid);
    else if (r.reason === 'cleared_on_cancel') cancelled.push(r.commandUuid);
  }
  return { ts: typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN, processed, cancelled };
}

// 把 [from, to) 从后往前逐行交给 onLine(line, lineStart, terminated)(line 不含换行符);from 须在行首。to 之前没有换行的
// 末段(写到一半的行)也交出,terminated 为 false。onLine 返回 true 即停,返回停下那一行的行首;读完返回 from。
async function eachLineBackward(fh, from, to, onLine) {
  let rest = Buffer.alloc(0);   // [pos, pos + rest.length):还没交出的字节,右端是 to 或某一行的行首
  let pos = to;
  let block = EVIDENCE_BLOCK_BYTES;
  for (;;) {
    if (pos > from) {
      const start = Math.max(from, pos - block);
      const chunk = Buffer.allocUnsafe(pos - start);
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, start);
      if (bytesRead !== chunk.length) throw new Error('scanQueueEvidence: session file shrank while reading');
      rest = rest.length ? Buffer.concat([chunk, rest]) : chunk;
      pos = start;
    }
    let end = rest.length;
    while (end > 0) {
      const terminated = rest[end - 1] === 0x0A;
      const nl = terminated ? (end >= 2 ? rest.lastIndexOf(0x0A, end - 2) : -1) : rest.lastIndexOf(0x0A, end - 1);
      if (nl < 0 && pos > from) break;   // 这一行的行首还在更前面:再读一块
      const lineStart = nl + 1;
      if (onLine(rest.subarray(lineStart, terminated ? end - 1 : end), pos + lineStart, terminated)) return pos + lineStart;
      end = lineStart;
    }
    if (end === 0 && pos <= from) return from;
    // 这一块里一行都没交出 = 行很长:下一块读大一些,免得长行反复拼接
    if (end === rest.length) block = Math.min(block * 2, EVIDENCE_MAX_BLOCK_BYTES);
    rest = rest.subarray(0, end);
  }
}

async function evidenceStateFits(fh, state, fst) {
  if (state.dev !== fst.dev || state.ino !== fst.ino || fst.size < state.end || fst.size - state.end > EVIDENCE_MAX_TAIL_BYTES) return false;
  if (!state.sig.length) return true;
  const buf = Buffer.allocUnsafe(state.sig.length);
  const { bytesRead } = await fh.read(buf, 0, buf.length, state.end - state.sig.length);
  return bytesRead === buf.length && buf.equals(state.sig);
}

/**
 * r223(接口 3.4、3.11):在会话文件里找这组交付编号的已处理证据与取消证据。since 为毫秒(不是有限数时不截止)。
 * 返回 Promise<{ exists, processed:Set, cancelled:Set }>,两个集合只含 uuids 里的编号;一个编号可能两边都有,先后由调用方定。
 * 文件不存在 → exists:false;不是普通文件、读的时候出错 → 抛错(路由回 500)。
 */
export async function scanQueueEvidence(filePath, uuids, { since } = {}) {
  const want = new Set((Array.isArray(uuids) ? uuids : []).filter((u) => typeof u === 'string' && u));
  const cutoff = Number.isFinite(since) ? since - EVIDENCE_SLACK_MS : -Infinity;
  const result = { exists: false, processed: new Set(), cancelled: new Set() };
  const missing = (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';
  let st;
  try { st = await stat(filePath); } catch (e) { if (missing(e)) return result; throw e; }
  // 先按路径看类型再打开:命名管道之类打开就会卡住
  if (!st.isFile()) throw new Error('scanQueueEvidence: session file is not a regular file');
  let fh;
  try { fh = await openFile(filePath, 'r'); } catch (e) { if (missing(e)) return result; throw e; }
  try {
    const fst = await fh.stat();
    if (!fst.isFile()) throw new Error('scanQueueEvidence: session file is not a regular file');
    result.exists = true;
    let state = evidenceCache.get(filePath);
    if (state && !(await evidenceStateFits(fh, state, fst))) state = null;
    if (!state) state = { end: 0, startPos: 0, sig: Buffer.alloc(0), entries: [], regionMin: Infinity };
    const take = (ev) => {
      for (const id of ev.processed) if (want.has(id)) result.processed.add(id);
      for (const id of ev.cancelled) if (want.has(id)) result.cancelled.add(id);
    };

    // ① end 之后新写的部分,从后往前读。写到一半的末行只用这一次、不记住;碰到停止行就只用新读的这一段
    const tail = [];          // 有证据的行,新的在前:{ m, processed, cancelled }
    let tailMin = Infinity;
    let newEnd = state.end;
    let frag = null;
    let stopAt = -1;
    let fragStops = false;
    await eachLineBackward(fh, state.end, fst.size, (line, lineStart, terminated) => {
      if (!terminated) {
        frag = evidenceOfLine(line);
        fragStops = !!frag && frag.ts < cutoff;
        return fragStops;
      }
      if (newEnd === state.end) newEnd = lineStart + line.length + 1;
      const ev = evidenceOfLine(line);
      if (!ev) return false;
      if (ev.ts < tailMin) tailMin = ev.ts;
      if (ev.processed.length || ev.cancelled.length) tail.push({ m: tailMin, processed: ev.processed, cancelled: ev.cancelled });
      if (ev.ts < cutoff) { stopAt = lineStart; return true; }
      return false;
    });
    if (fragStops) return result;   // 最后一行就早于截止时刻:一条都不算

    let entries;
    let regionMin;
    let startPos;
    if (stopAt >= 0) {
      // 停在新读的这一段里:它与记住的一段之间有没读的空档,只记新的一段
      entries = tail; regionMin = tailMin; startPos = stopAt;
    } else {
      entries = tail.concat(state.entries.map((e) => (e.m > tailMin ? { ...e, m: tailMin } : e)));
      regionMin = Math.min(tailMin, state.regionMin);
      startPos = state.startPos;
    }
    // ② 记住的一段里没碰到停止行、前面还有没读的 → 接着往前读
    if (stopAt < 0 && !(regionMin < cutoff) && startPos > 0) {
      let runMin = regionMin;
      const older = [];
      startPos = await eachLineBackward(fh, 0, startPos, (line) => {
        const ev = evidenceOfLine(line);
        if (!ev) return false;
        if (ev.ts < runMin) runMin = ev.ts;
        if (ev.processed.length || ev.cancelled.length) older.push({ m: runMin, processed: ev.processed, cancelled: ev.cancelled });
        return ev.ts < cutoff;
      });
      entries = entries.concat(older);
      regionMin = runMin;
    }

    // ③ 计数:m 从新到旧不增,第一项早于截止时刻之后的都不算
    if (frag) take(frag);
    for (const e of entries) {
      if (e.m < cutoff) break;
      take(e);
    }

    evidenceCache.delete(filePath);
    if (entries.length <= EVIDENCE_MAX_ENTRIES) {
      const sigLen = Math.min(EVIDENCE_SIG_BYTES, newEnd);
      const sig = Buffer.alloc(sigLen);
      if (sigLen) await fh.read(sig, 0, sigLen, newEnd - sigLen);
      evidenceCache.set(filePath, { dev: fst.dev, ino: fst.ino, end: newEnd, startPos, sig, entries, regionMin });
      if (evidenceCache.size > EVIDENCE_CACHE_FILES) evidenceCache.delete(evidenceCache.keys().next().value);
    }
    return result;
  } finally {
    await fh.close();
  }
}
