// r114:Workflow(工作流)进度表与磁盘快照的纯函数层。全部无副作用、无 fs 调用,
// 平台相关的东西(home / join)一律参数注入 —— mac 上跑 path.win32 就能覆盖 Windows 分支。
//
// 两个数据源,同一种投影后的形状:
//   实时 = 父流 system/task_progress 的 workflow_progress[](CLI 自己算好的全量阶段+助手表);
//   历史 = <sid>/workflows/<runId>.json 快照里的 workflowProgress(终态权威)。
// 投影 = 键白名单。既是省流量(73 助手档一条 45–125KB、每 ~10s 一份),也是别把
// promptPreview(写给助手的整段提示词原文)往前端和日志里搬。
import { homedir } from 'os';
import nodePath, { join as pathJoin } from 'path';
import { WF_RUN_ID as CANON_WF_RUN_ID, WF_AGENT_ID as CANON_WF_AGENT_ID } from './controlled-prompts.js';

// runId 闸门:连 `.` `/` `\` 都不允许 —— 快照文件名由它拼出来,放宽一格就是路径穿透。
// 失败方向 = 拒绝(读不到快照 → 界面降级),不会穿透。
export const WF_RUN_ID = CANON_WF_RUN_ID;
// projectHash / sid 闸门:排除纯点名(`.` `..`)防上跳。routes/agents.js 的
// /workflow-agents 复用同一个对象(那边 re-export),不许各写一份正则(会漂)。
export const WF_SAFE_ID = /^(?!\.+$)[A-Za-z0-9._-]+$/;
// r317:工作流内/普通子代理标识与工具调用标识统一闸门(零 fs 前置校验)。
export const WF_AGENT_ID = CANON_WF_AGENT_ID;
export const WF_TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// 快照读取上限。1000 助手(官方上限)的快照实测量级 ≈800KB,32MB 是"这文件不对劲"的判据,
// 不是正常容量线;超限直接 413,绝不先读进内存再判(单进程后端,读 33MB = 全局卡顿)。
export const WF_MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
// r317:持久化运行参数 JSON 序列化上限(64 KiB)。
export const WF_MAX_ARGS_BYTES = 65536;

// 进度条目的键白名单。缺失的键一律不补默认值(补了前端会把"未知"当成有值)。
const PHASE_KEYS = ['type', 'index', 'title'];
const AGENT_KEYS = ['type', 'index', 'label', 'phaseIndex', 'phaseTitle', 'agentId', 'agentType',
  'model', 'state', 'error', 'skipped', 'blocked', 'cached', 'attempt', 'lastAttemptReason',
  'queuedAt', 'startedAt', 'durationMs', 'tokens', 'toolCalls', 'lastToolName', 'lastToolSummary',
  'resultPreview'];
// Map 而非字面量对象:entries 来自模型/CLI 产出的数据,`type:'constructor'` 这类键
// 在普通对象上会命中原型链拿到非数组的东西,随后 for..of 直接抛,把整条消息流搞断。
const KEYS_BY_TYPE = new Map([['workflow_phase', PHASE_KEYS], ['workflow_agent', AGENT_KEYS]]);

/**
 * 进度表整表投影。
 * @param {unknown} entries 原始 workflow_progress
 * @returns {Array|null} 非数组入参一律 null(调用方据此"不改写消息");数组 → 新数组。
 *   null 与 [] 是两件事:缺表 ≠ 空表,后者会把前端已有的进度整表清空。
 *   顺序原样保留(排序/分组是前端的事),不去重、不截断(截断 = 1000 助手的工作流少显示助手)。
 */
export function projectWorkflowProgress(entries) {
  if (!Array.isArray(entries)) return null;
  const out = [];
  for (const e of entries) {
    const keys = e && typeof e === 'object' ? KEYS_BY_TYPE.get(e.type) : null;
    if (!keys) continue;                 // 脏条目(null/字符串/未知 type)整条丢弃,不抛
    const o = {};
    for (const k of keys) {
      const v = e[k];
      if (v !== undefined) o[k] = v;     // undefined 的键整个不出现,不写 key:undefined
    }
    out.push(o);
  }
  return out;
}

function isWithinDirBoundary(filePath, dir, joinFn) {
  if (!filePath || !dir) return false;
  const probe = joinFn(dir, 'x');
  const prefix = probe.slice(0, -1);
  return filePath.startsWith(prefix);
}

/**
 * 快照路径拼装 + 三参闸门。任一参数不过校验 → null,**不拼路径**
 * (拼出来再判 = 把穿透路径交给了调用方)。
 * @returns {{path:string, root:string, segments:string[]}|null}
 *   segments = 需要逐段 lstat 查符号链接的四条路径(少一段,那一段换成软链就穿透了)。
 */
export function workflowSnapshotPath(projectHash, sid, runId, { home = homedir(), projectsRealRoot = null, join = pathJoin } = {}) {
  if (typeof projectHash !== 'string' || !WF_SAFE_ID.test(projectHash)) return null;
  if (typeof sid !== 'string' || !WF_SAFE_ID.test(sid)) return null;
  if (typeof runId !== 'string' || !WF_RUN_ID.test(runId)) return null;
  const projects = projectsRealRoot || join(home, '.claude', 'projects');
  const root = join(projects, projectHash, sid, 'workflows');
  const path = join(root, runId + '.json');
  if (!isWithinDirBoundary(path, root, join)) return null;   // join 归一化后仍越界 = 不该发生,发生了就拒
  return {
    path,
    root,
    segments: [join(projects, projectHash), join(projects, projectHash, sid), root, path],
  };
}

/**
 * r317:工作流执行日志 journal.jsonl 路径拼装 + 三参闸门(零 fs)。
 * 返回 6 段逐级 lstat 路径:<projectHash> → <sid> → subagents → workflows → <runId> → journal.jsonl。
 */
export function workflowJournalPath(projectHash, sid, runId, { home = homedir(), projectsRealRoot = null, join = pathJoin } = {}) {
  if (typeof projectHash !== 'string' || !WF_SAFE_ID.test(projectHash)) return null;
  if (typeof sid !== 'string' || !WF_SAFE_ID.test(sid)) return null;
  if (typeof runId !== 'string' || !WF_RUN_ID.test(runId)) return null;
  const projects = projectsRealRoot || join(home, '.claude', 'projects');
  const seg1 = join(projects, projectHash);
  const seg2 = join(seg1, sid);
  const seg3 = join(seg2, 'subagents');
  const seg4 = join(seg3, 'workflows');
  const seg5 = join(seg4, runId);
  const filePath = join(seg5, 'journal.jsonl');
  if (!isWithinDirBoundary(filePath, seg5, join)) return null;
  return {
    path: filePath,
    root: seg5,
    segments: [seg1, seg2, seg3, seg4, seg5, filePath],
  };
}

const WF_SCRIPT_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:m?js|ts)$/;

function extractSingleScriptRel(rawScriptPath, projectHash, sid, {
  home = homedir(),
  projectsRoot = null,
  projectsRealRoot = null,
  pathMod = nodePath,
  platform = process.platform,
} = {}) {
  if (typeof rawScriptPath !== 'string' || !rawScriptPath || rawScriptPath.includes('\0')) return null;
  if (typeof projectHash !== 'string' || !WF_SAFE_ID.test(projectHash)) return null;
  if (typeof sid !== 'string' || !WF_SAFE_ID.test(sid)) return null;
  if (!pathMod.isAbsolute(rawScriptPath)) return null;

  const logicalProjects = projectsRoot || pathMod.join(home, '.claude', 'projects');
  const realProjects = projectsRealRoot || logicalProjects;
  const sep = pathMod.sep;
  const isWin = platform === 'win32' || pathMod === nodePath.win32;
  const norm = (p) => {
    const n = pathMod.normalize(p);
    return n.length > 1 && (n.endsWith('/') || n.endsWith('\\')) ? n.slice(0, -1) : n;
  };
  const scriptsRealRoot = norm(pathMod.join(realProjects, projectHash, sid, 'workflows', 'scripts'));
  const scriptsLogicalRoot = norm(pathMod.join(logicalProjects, projectHash, sid, 'workflows', 'scripts'));
  const normalizedRaw = pathMod.normalize(rawScriptPath);

  const matchPrefix = (root) => {
    const prefix = root.endsWith(sep) ? root : root + sep;
    const hit = isWin
      ? (normalizedRaw.length >= prefix.length && normalizedRaw.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase())
      : normalizedRaw.startsWith(prefix);
    if (!hit) return null;
    return normalizedRaw.slice(prefix.length);
  };

  let rel = matchPrefix(scriptsRealRoot);
  if (rel === null && scriptsLogicalRoot !== scriptsRealRoot) {
    rel = matchPrefix(scriptsLogicalRoot);
  }
  if (rel === null || !rel || rel.includes('/') || rel.includes('\\')) return null;
  return { rel, realProjects, scriptsRealRoot };
}

/**
 * r317:判断快照记录的脚本路径是否指向 scripts 目录下的隐藏文件(以 '.' 开头但非 '.'/'..')。
 * 用于与越界/非法脚本区分返回 hidden_script 原因枚举。
 */
export function isHiddenWorkflowScriptPath(rawScriptPath, projectHash, sid, opts = {}) {
  const hit = extractSingleScriptRel(rawScriptPath, projectHash, sid, opts);
  if (!hit) return false;
  return hit.rel !== '.' && hit.rel !== '..' && hit.rel.startsWith('.');
}

/**
 * r317:校验快照持久化脚本路径并统一映射为 projectsRealRoot 下的规范物理路径(零 fs)。
 * 兼容逻辑/物理基目录双前缀与 Windows 大小写不敏感比较,保留文件名原始大小写。
 * 返回 { path, segments }(5 段逐级 lstat)或 null。
 */
export function validateWorkflowScriptPath(rawScriptPath, projectHash, sid, opts = {}) {
  const pathMod = opts.pathMod || nodePath;
  const hit = extractSingleScriptRel(rawScriptPath, projectHash, sid, opts);
  if (!hit) return null;
  if (!WF_SCRIPT_BASENAME_RE.test(hit.rel)) return null;
  const seg1 = pathMod.join(hit.realProjects, projectHash);
  const seg2 = pathMod.join(seg1, sid);
  const seg3 = pathMod.join(seg2, 'workflows');
  const seg4 = pathMod.join(seg3, 'scripts');
  const canonicalScriptPath = pathMod.join(seg4, hit.rel);
  return {
    path: canonicalScriptPath,
    segments: [seg1, seg2, seg3, seg4, canonicalScriptPath],
  };
}

const RESUMABLE_SNAPSHOT_STATUSES = new Set(['failed', 'killed', 'stopped', 'running', 'completed']);

/**
 * r317:纯函数 4 级优先级判定工作流快照是否允许断点续跑(零 fs)。
 *   优先级 1:isActiveRun === true → running
 *   优先级 2:status === 'completed' 且含 ≥1 条 workflow_agent 且全为 done/cached(无 error/skipped)→ completed_all
 *   优先级 3:可续跑状态(failed/killed/stopped/非活跃 running/含未完成或 0 助手的 completed)→ 查 scriptPath/hiddenScript,通过则交路由层做 fs lstat
 *   优先级 4:其余未知 status → status_unknown
 */
export function classifyWorkflowResumability(rawSnapshot, { isActiveRun = false } = {}) {
  if (isActiveRun === true) return { resumable: false, reason: 'running' };
  if (!rawSnapshot || typeof rawSnapshot !== 'object' || Array.isArray(rawSnapshot)) {
    return { resumable: false, reason: 'status_unknown' };
  }
  const status = typeof rawSnapshot.status === 'string' ? rawSnapshot.status : '';
  const progress = Array.isArray(rawSnapshot.workflowProgress) ? rawSnapshot.workflowProgress : [];
  const agents = progress.filter((e) => e && typeof e === 'object' && e.type === 'workflow_agent');
  if (
    status === 'completed'
    && agents.length > 0
    && agents.every((a) => (a.state === 'done' || a.cached === true) && a.skipped !== true && a.state !== 'error')
  ) {
    return { resumable: false, reason: 'completed_all' };
  }
  if (!RESUMABLE_SNAPSHOT_STATUSES.has(status)) {
    return { resumable: false, reason: 'status_unknown' };
  }
  if (rawSnapshot.hiddenScript === true) {
    return { resumable: false, reason: 'hidden_script' };
  }
  if (typeof rawSnapshot.scriptPath !== 'string' || !rawSnapshot.scriptPath.trim()) {
    return { resumable: false, reason: 'script_missing' };
  }
  return { resumable: true, reason: null };
}

// 值为 null/undefined 的可选键整个不出现;0 / '' / false 是有效值,照常写入。
function put(out, key, value) {
  if (value !== undefined && value !== null) out[key] = value;
}

/**
 * 磁盘快照投影(历史回看的数据来源)。
 * @param {unknown} raw 快照 JSON.parse 后的对象
 * @returns {object|null} 非对象(含数组)→ null。
 *   `script`(脚本源码,内嵌写给助手的 prompt)/`logs`/`scriptPath`/`defaultModel`/`args`
 *   **绝不透传**:体积大、含本机绝对路径,且实时侧本来就看不到同类数据。
 */
export function projectWorkflowSnapshot(raw, { maxResultChars = 20000, maxErrorChars = 2000 } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  put(out, 'runId', raw.runId);
  put(out, 'taskId', raw.taskId);
  put(out, 'workflowName', raw.workflowName);
  put(out, 'status', raw.status);          // completed|failed|killed;未知值原样透传
  put(out, 'summary', raw.summary);
  if (raw.error !== undefined && raw.error !== null) {
    // error 是异常堆栈(实证多行、含 /$bunfs/root/…),截断即可,不加单独的 truncated 标志。
    const err = typeof raw.error === 'string' ? raw.error : String(raw.error);
    out.error = err.length > maxErrorChars ? err.slice(0, maxErrorChars) + '…' : err;
  }
  put(out, 'startTime', raw.startTime);
  put(out, 'durationMs', raw.durationMs);
  put(out, 'agentCount', raw.agentCount);
  put(out, 'totalTokens', raw.totalTokens);
  put(out, 'totalToolCalls', raw.totalToolCalls);
  // phases 只用于"M 个阶段"的计数与标题;分组一律走 progress 里的 workflow_phase 条目
  // (实证快照的 phases 没有 index)。slice 一份,别把响应对象与入参别在一起。
  out.phases = Array.isArray(raw.phases) ? raw.phases.slice() : [];
  out.progress = projectWorkflowProgress(raw.workflowProgress) ?? [];
  let result = null;
  if (raw.result !== undefined && raw.result !== null) {
    result = typeof raw.result === 'string' ? raw.result : JSON.stringify(raw.result);
    if (result === undefined) result = null;   // 不可序列化(函数等)当没有
  }
  out.resultTruncated = typeof result === 'string' && result.length > maxResultChars;
  out.result = out.resultTruncated ? result.slice(0, maxResultChars) : result;
  out.source = 'snapshot';
  return out;
}

/**
 * 从 toolUseResult.transcriptDir 反推 {projectHash, sid, runId}。
 * 形如 `…/.claude/projects/<hash>/<sid>/subagents/workflows/<runId>`(Windows 同形反斜杠)。
 * 取**最后一个** `projects` 段(路径里可能出现两次),形状不符一律 null,**不抛**
 * (抛了会把整条历史消息读挂)。
 */
export function parseWorkflowTranscriptDir(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  const parts = dir.replace(/[/\\]+$/, '').split(/[/\\]+/);
  const p = parts.lastIndexOf('projects');
  if (p < 0 || parts.length !== p + 6) return null;
  const [projectHash, sid, subagents, workflows, runId] = parts.slice(p + 1);
  if (subagents !== 'subagents' || workflows !== 'workflows') return null;
  if (!WF_SAFE_ID.test(projectHash) || !WF_SAFE_ID.test(sid) || !WF_RUN_ID.test(runId)) return null;
  return { projectHash, sid, runId };
}

/**
 * 老会话兜底:从 Workflow 的 tool_result 正文里捞 taskId / runId / transcriptDir。
 * 唯一消费者是 session-reader(结构化 toolUseResult 缺失/不全时);**前端不实现副本**
 * —— 两份正则靠人肉维护必漂,而前端从正文拿不到 hash/sid,快照请求照样发不出去。
 * 三项都没匹配到 → null(不返回全 null 的对象)。
 */
export function parseWorkflowLaunchText(text) {
  if (typeof text !== 'string' || !text) return null;
  const taskId = /Task ID:\s*([A-Za-z0-9_-]{1,64})/.exec(text)?.[1] ?? null;
  const transcriptDir = /Transcript dir:\s*(\S+)/.exec(text)?.[1] ?? null;
  // 同时认 / 与 \;右界断言挡住"超长 runId 被截成合法前缀"绕过 WF_RUN_ID 闸门。
  const runId = /[/\\]workflows[/\\](wf_[A-Za-z0-9-]{4,64})(?=$|[\s"])/m.exec(text)?.[1] ?? null;
  if (taskId === null && transcriptDir === null && runId === null) return null;
  return { taskId, runId, transcriptDir };
}
