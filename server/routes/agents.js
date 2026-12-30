import { Router } from 'express';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFile, readdir, writeFile, mkdir, stat, lstat, realpath, open, unlink } from 'fs/promises';
import nodePath, { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import {
  getActiveChatProcesses, claudeSpawn, cleanChildEnv, safeModelArg, stopBgTaskNative,
  startInternalTurn, isWorkflowRunActive, isChatSessionBusy, isChatSessionExternallyLocked, getLiveSessionPermissionMode,
} from './chat.js';
import { checkWorkspacePath, resolveProjectDirName } from '../utils/safe-path.js';
import { workspaceTrustGate } from '../services/workspace-trust.js';
import { resolveClaude } from '../utils/claude-resolver.js';
import { winCmdLineBudget } from '../utils/win-cmd.js';
import {
  WF_RUN_ID, WF_SAFE_ID as WF_SAFE_ID_CANON, WF_MAX_SNAPSHOT_BYTES, WF_MAX_ARGS_BYTES,
  workflowSnapshotPath, workflowJournalPath, validateWorkflowScriptPath, isHiddenWorkflowScriptPath,
  classifyWorkflowResumability, projectWorkflowSnapshot,
} from '../utils/workflow-progress.js';
import { buildWorkflowResumePrompt, sanitizeWorkflowName } from '../utils/controlled-prompts.js';
import { readSessionRecordedCwdAndMode, isSessionIdShape } from '../services/session-reader.js';
import { dropPendingForSession } from './permissions.js';
import { bgHookSettings, writeBgHookSettings, emptyMcpConfigSpec, hooksOffReason } from '../utils/bg-hook-settings.js';
import { mcpjsonLaunch } from '../services/mcpjson-approval.js'; // r249b
import { readAgents, ownProbePids, invalidateCatalog } from '../services/native-catalog.js';

const execFileP = promisify(execFile);
const router = Router();
const AGENTS_DIR = join(homedir(), '.claude', 'agents');
// Bundled agent presets shipped with the GUI (ported from oh-my-opencode-slim).
const BUILTIN_AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'builtin-agents');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
function assertName(name) {
  if (!NAME_RE.test(String(name || ''))) throw new Error('invalid agent name (lowercase letters/digits/dash)');
}

// ─── MCP 工具 → agent tools 自动同步 ───────────────────────────────────
// 子代理的 tools 是白名单,MCP 工具必须显式写 `mcp__<server>__*`,且官方不支持 mcp__*
// 全通配。所以用户加/删 MCP 时,自动把对应 `mcp__<server>__*` 同步进各 agent 的 tools,
// 免去手动逐个改(用户选择:同步到所有 agent)。
// server 名转义:冒号→下划线(plugin:context7:context7 → plugin_context7_context7),
// 连字符保留(paper-search-mcp 不变)——与 Claude Code 的工具命名一致。
function escapeMcpName(n) { return String(n).replace(/:/g, '_'); }

// 改一个 .md 的 frontmatter `tools:` 行:add 追加缺失的 mcp__x__*,remove 删掉该 server 的
// 所有 mcp__x__ 条目。无 tools 字段的 agent(继承全部工具,本就含 MCP)直接跳过。
// 返回新内容,无变化/不适用返回 null。仅按行操作,不碰其它 frontmatter/正文。
function rewriteAgentMcpTools(content, { add = [], remove = [] }) {
  const lines = content.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) { if (lines[i].trim() === '---') { end = i; break; } }
  if (end === -1) return null;
  let ti = -1;
  for (let i = 1; i < end; i++) { if (/^tools:/.test(lines[i])) { ti = i; break; } }
  if (ti === -1) return null; // 无 tools 字段 → 继承全部,不动
  let tokens = lines[ti].replace(/^tools:\s*/, '').split(',').map((s) => s.trim()).filter(Boolean);
  const matches = (t, esc) => t === `mcp__${esc}__*` || t === `mcp__${esc}` || t.startsWith(`mcp__${esc}__`);
  for (const r of remove) { const esc = escapeMcpName(r); tokens = tokens.filter((t) => !matches(t, esc)); }
  for (const a of add) { const esc = escapeMcpName(a); if (!tokens.some((t) => matches(t, esc))) tokens.push(`mcp__${esc}__*`); }
  const newLine = `tools: ${tokens.join(', ')}`;
  if (newLine === lines[ti]) return null;
  lines[ti] = newLine;
  return lines.join('\n');
}

// per-file 串行队列:syncMcpToAgents(后台)与 PUT /agents/:name(用户保存)并发
// 读-改-写同一 .md 会互踩丢内容。同一文件的写操作挂队尾串行,finally 清 Map 项
// (与 sessions.js writeJsonlAtomic 同模式)。
const _agentFileQueues = new Map(); // filePath -> 队尾 Promise
function enqueueAgentFile(file, fn) {
  const prev = _agentFileQueues.get(file) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  _agentFileQueues.set(file, run);
  const cleanup = () => { if (_agentFileQueues.get(file) === run) _agentFileQueues.delete(file); };
  run.then(cleanup, cleanup);
  return run;
}

// 对 ~/.claude/agents/ 下的 .md agent 批量同步。files 省略=全部 agent。
export async function syncMcpToAgents({ add = [], remove = [], files = null } = {}) {
  if (!add.length && !remove.length) return;
  let names = files;
  if (!names) {
    try { names = (await readdir(AGENTS_DIR)).filter((f) => f.endsWith('.md')); } catch { return; }
  }
  for (const f of names) {
    const full = join(AGENTS_DIR, f);
    await enqueueAgentFile(full, async () => {
      let content, mtime;
      try {
        content = await readFile(full, 'utf-8');
        mtime = (await stat(full)).mtimeMs;
      } catch { return; }
      let updated = rewriteAgentMcpTools(content, { add, remove });
      if (!updated || updated === content) return;
      // 乐观锁:最终写之前再对一次 mtime —— 队列外的写入(编辑器/CLI/旧客户端直写)
      // 在读之后动了文件,就重读重算一次;仍不一致则放弃本轮,宁可不同步也不覆盖他人写入。
      try {
        if ((await stat(full)).mtimeMs !== mtime) {
          content = await readFile(full, 'utf-8');
          mtime = (await stat(full)).mtimeMs;
          updated = rewriteAgentMcpTools(content, { add, remove });
          if (!updated || updated === content) return;
        }
      } catch { return; }
      try { await writeFile(full, updated); } catch {}
    });
  }
}

export async function currentUserMcpNames() {
  try {
    const j = JSON.parse(await readFile(join(homedir(), '.claude.json'), 'utf-8'));
    return Object.keys(j.mcpServers || {});
  } catch { return []; }
}

/**
 * GET /api/agents?cwd=&refresh=1 —— r229(方案 1.7、接口 2.2):以命令行原生的子代理表为准(内置、个人、工作区、插件),
 * 个人目录(~/.claude/agents/)的文件始终列出;来源按 frontmatter 的 name 查表推导,只有个人的可编辑。始终 200。
 * 原先的 `claude agents list` 已失效(2.1.341 / 2.1.318 都报 too many arguments,E6),删除。
 */
router.get('/agents', async (req, res) => {
  try {
    res.json(await readAgents({ cwd: req.query.cwd, refresh: req.query.refresh === '1' || req.query.refresh === 'true' }));
  } catch (err) {
    res.json({ agents: [], native: { origin: 'probe', stale: false, error: { code: 'CLI_UNAVAILABLE', message: String(err?.message || err) }, at: Date.now() } });
  }
});

/**
 * GET /api/agents/active — Subagent monitor panel data source.
 *
 * Aggregates two signals:
 *   1. chat.js's `activeProcesses` Map — Claude child processes we spawned
 *      ourselves via the GUI's chat endpoint (most fine-grained metadata)
 *   2. `~/.claude/sessions/*.json` — claude CLI's own registry of every
 *      active session/subagent across the machine. Each file contains
 *      { pid, sessionId, cwd, startedAt, kind, entrypoint }. We filter to
 *      sessions whose pid is actually still alive, since claude leaves
 *      stale entries.
 *
 * The two are merged by pid (so a chat-process we spawned doesn't appear
 * twice). Frontend polls this every ~1.5s when the panel is open.
 */
// CLI 的会话注册表目录。homedir() 而非 process.env.HOME:Windows 上 HOME 为空
// (CO-1 同款教训)→ 读 `undefined/.claude/sessions` 恒失败被吞。
const SESSIONS_DIR = join(homedir(), '.claude', 'sessions');

// 注册表条目(~/.claude/sessions/<pid>.json)→ /agents/active 的一条记录。
// 纯函数(IO 在调用方),便于单测。job = readBgJobState() 结果,仅后台代理传。
//
// status 只认 'waiting' 一个源值,其余一律 'alive':批K 定的语义是"注册表对外部会话
// 只能确知进程还活着"。CLI 目前只在会话真的停下来等人时才写 status/waitingFor
// (busy/shell/idle 等取值前端没有对应桶,盲目透传会把外部终端会话甩进"其他"桶)。
// 'waiting' 是唯一能确知的新事实——它在等人,所以透传。
export function buildCliSessionEntry(s, fallbackId, job = null) {
  const isBg = s.kind === 'bg' || s.kind === 'background';
  const waiting = s.status === 'waiting' || job?.jobState === 'blocked';
  const startedAt = s.startedAt || s.procStart || null;
  return {
    kind: 'cli-session',
    // 注册表自己的 kind(interactive/bg 等)独立返回,前端据此分区。
    cliKind: s.kind || null,
    pid: String(s.pid),
    sessionId: s.sessionId || fallbackId,
    cwd: s.cwd || null,
    model: null,
    promptPreview: s.kind || s.entrypoint || '',
    permissionMode: 'default',
    startedAt,
    elapsedMs: startedAt ? Date.now() - startedAt : null,
    status: waiting ? 'waiting' : 'alive',
    // waitingFor:CLI 写下的等待原因(permission prompt / input needed / dialog open /
    // sandbox request / worker request),前端翻成中文副标题。
    waitingFor: s.waitingFor || null,
    // 后台代理补落盘状态:state=working/blocked/…,needs 是 CLI 写的人话待办
    // (如 "approve Write: /abs/path")= "它在等你什么"的答案。
    ...(isBg ? {
      state: job?.jobState ?? null,
      tempo: job?.tempo ?? s.tempo ?? null,
      needs: job?.needs || s.needs || '',
    } : {}),
    // 后台代理**只读**:多个后台代理的 pid 都指向同一个 CLI supervisor,pid kill 会
    // 连坐全停(见 background/stop 注释)。它们的停止走 `claude stop <id>`,由
    // /api/agents/background 那条通道提供按钮。
    stoppable: !isBg,
    sdkSessionState: null,
  };
}

router.get('/agents/active', async (req, res) => {
  const out = [];
  const seenPids = new Set();
  // CG-5:SDK 引擎下 chat-process 的 pid 是合成 'sdk-N',Number() 后 NaN,按 pid 去重失效
  // → 同一会话既出 chat-process 卡又出 cli-session 卡(双显 + 元数据丢)。改按 sessionId
  // 去重为主,pid 去重保留作旧路径兜底;无 sessionId(draft)退回 pid。
  const seenSessionIds = new Set();

  // 1. Live chat children — always available, richest metadata.
  // Finished turns linger for a 60s grace window (chat.js) so they show as
  // 已完成/错误 (= 会话等待用户回复) instead of vanishing the instant they end.
  for (const p of getActiveChatProcesses()) {
    const finished = p.exitCode !== null;
    // #26:idle = 会话常驻进程在回合间保活等下一条消息 —— 不是"正在跑"。客户端的
    // 运行中判定(侧栏绿点/后台横幅)都要排除 idle;stoppable 保持 true,删除链路照杀。
    const status = finished
      ? (p.exitCode === 0 ? 'done' : 'error')
      : (p.idle ? 'idle' : (p.attached ? 'streaming' : 'starting'));
    out.push({
      kind: 'chat-process',
      pid: p.pid,
      sessionId: p.sessionId,
      draftId: p.draftId || null,
      cwd: p.cwd,
      model: p.model,
      promptPreview: p.promptPreview,
      permissionMode: p.permissionMode,
      startedAt: p.startedAt,
      elapsedMs: finished
        ? (p.startedAt && p.finishedAt ? p.finishedAt - p.startedAt : 0)
        : (p.startedAt ? Date.now() - p.startedAt : 0),
      status,
      stoppable: !finished,
      cronHold: !!p.cronHold, // 建过 cron(/loop),进程被豁免于闲置回收(chat.js CRON_HOLD_MS)
      // r151c:回合代数(常驻进程每开一个新回合加一)。前端按 pid#turnEpoch 认"同一进程上的新回合",
      // 紧跟在上一回合之后开始、轮询看不到中间空闲时也能重新接流(client/src/utils/reattach.js)。
      turnEpoch: p.turnEpoch | 0,
      // r198:转到后台的三项(chat.js liveTurnSnapshot),只在有值时出现。页面据此在切回 / 刷新后重建
      // 「移到后台」按钮(fgTasks)与进程面板里被转走的命令(movedTasks)。
      ...(p.fgTasks ? { fgTasks: p.fgTasks } : {}),
      ...(p.xsTurn ? { xsTurn: true } : {}),
      ...(p.movedTasks ? { movedTasks: p.movedTasks } : {}),
      ...(p.liveBgTasks ? { liveBgTasks: p.liveBgTasks } : {}),
      // r198:活动段编号与被用户停止的那一段(chat.js activitySegment)。页面的停止闩锁据此判断"被停的那一段过去了没有"。
      ...(typeof p.segment === 'string' ? { segment: p.segment } : {}),
      ...(p.stoppedSegment ? { stoppedSegment: p.stoppedSegment } : {}),
      ...(Array.isArray(p.liveSubagents) && p.liveSubagents.length ? { liveSubagents: p.liveSubagents } : {}),
      ...(p.projectHash ? { projectHash: p.projectHash } : {}),
      sdkSessionState: p.sdkSessionState ?? null,
    });
    seenPids.add(Number(p.pid));
    if (p.sessionId) seenSessionIds.add(p.sessionId);
  }

  // 2. CLI's own active session registry
  let entries = [];
  try { entries = await readdir(SESSIONS_DIR); } catch {}
  // r229(方案 F6):读原生列表时起的命令行也会写登记(运行约 0.1–0.6 秒),不算子代理,跳过
  const probePids = ownProbePids();
  for (const f of entries) {
    if (!f.endsWith('.json')) continue;
    try {
      const raw = await readFile(`${SESSIONS_DIR}/${f}`, 'utf-8');
      const s = JSON.parse(raw);
      if (!s.pid) continue;
      if (probePids.has(Number(s.pid))) continue;
      // `claude --bg` 后台代理(注册表 kind='bg';`claude agents --json` 里叫 'background')
      // 以【只读条目】列出(stoppable:false),不给 pid kill 按钮 —— 多个后台代理的 pid 都指向
      // 同一个 CLI supervisor,pid kill 会连坐全停(background/stop 注释警告的危险路径)。
      // 之所以要列:它们的"在等你"(status/waitingFor + jobs 落盘 state/needs)是 app 级角标
      // 的数据源,而这条通道是本机唯一不需要每次 spawn `claude agents` 的廉价来源。
      // 面板里它们仍由 /api/agents/background 那一区呈现(前端按 cliKind 过滤,不重复显示)。
      const isBg = s.kind === 'bg' || s.kind === 'background';
      // 已被 chat-process 收录的会话(按 sessionId 或 pid)不重复显示。
      if ((s.sessionId && seenSessionIds.has(s.sessionId)) || seenPids.has(Number(s.pid))) continue;
      // Check the process is still alive — claude often leaves stale files.
      let alive = false;
      try { process.kill(Number(s.pid), 0); alive = true; } catch {}
      if (!alive) continue;
      // 后台代理:补读 ~/.claude/jobs/<id>/state.json(state/needs/tempo)。
      const job = isBg ? await readBgJobState(bgJobIdOf(s)) : null;
      // 已结束的后台代理不列出:supervisor pid 长期存活,否则终态条目会永久挂在列表里。
      if (isBg && job && BG_TERMINAL_STATES.has(job.jobState)) continue;
      out.push(buildCliSessionEntry(s, f.replace('.json', ''), job));
    } catch {}
  }

  res.json({
    agents: out,
    sources: {
      chatProcesses: out.filter((a) => a.kind === 'chat-process').length,
      cliSessions: out.filter((a) => a.kind === 'cli-session').length,
    },
  });
});

// GET /api/workflow-agents?projectHash=X&sid=Y — 当前会话 workflow 内层 agent 实时状态。
// Workflow 工具起的内层 agent 不流经父流(父流只发 workflow 整体的 task_* 事件,见 App.jsx),
// 其转写落磁盘 <sid>/subagents/workflows/wf_*/agent-*.jsonl。这里【只扫当前打开会话】的
// workflows 目录出实时状态(前端面板关闭即停轮询):journal.jsonl 的 result 条 = 权威 done;
// 否则 agent-*.jsonl mtime 新(<WF_ALIVE_MS)= running,过期 = idle(不谎称完成,同 bgTask 三态
// 哲学)。Win 路径复用 join/readdir 不手拼分隔符。
const WF_ALIVE_MS = 15000;
// 排除纯点名(..)防路径穿透,见 LEARNINGS 同款规矩。r114 起定义收在
// utils/workflow-progress.js(那边的纯函数也要用同一把闸),这里绑同一个对象再导出 ——
// 两处各写一份正则必漂。
export const WF_SAFE_ID = WF_SAFE_ID_CANON;
router.get('/workflow-agents', async (req, res) => {
  const projectHash = String(req.query.projectHash || '');
  const sid = String(req.query.sid || '');
  if (!WF_SAFE_ID.test(projectHash) || !WF_SAFE_ID.test(sid)) return res.json({ agents: [] });
  const wfRoot = join(homedir(), '.claude', 'projects', projectHash, sid, 'subagents', 'workflows');
  let wfDirs = [];
  try { wfDirs = await readdir(wfRoot); } catch { return res.json({ agents: [] }); }
  const now = Date.now();
  const out = [];
  for (const wf of wfDirs) {
    if (!wf.startsWith('wf_')) continue;
    const wfDir = join(wfRoot, wf);
    let files;
    try { files = await readdir(wfDir); } catch { continue; }
    // journal.jsonl:每内层 agent 一条 started + 完成后一条 result(带 agentId)。有 result = 权威 done。
    const doneIds = new Set();
    try {
      const j = await readFile(join(wfDir, 'journal.jsonl'), 'utf-8');
      for (const line of j.split('\n')) {
        if (!line.trim()) continue;
        try { const o = JSON.parse(line); if (o.type === 'result' && o.agentId) doneIds.add(o.agentId); } catch {}
      }
    } catch {}
    for (const af of files) {
      if (!af.startsWith('agent-') || !af.endsWith('.jsonl')) continue;
      const agentId = af.replace(/^agent-/, '').replace(/\.jsonl$/, '');
      let mtimeMs = 0;
      try { mtimeMs = (await stat(join(wfDir, af))).mtimeMs; } catch { continue; }
      let agentType = null;
      try { agentType = JSON.parse(await readFile(join(wfDir, af.replace('.jsonl', '.meta.json')), 'utf-8')).agentType || null; } catch {}
      const status = doneIds.has(agentId) ? 'done' : (now - mtimeMs < WF_ALIVE_MS ? 'running' : 'idle');
      out.push({ id: agentId, workflowId: wf, agentType: agentType || 'workflow-subagent', status, lastActivity: mtimeMs || null });
    }
  }
  res.json({ agents: out });
});

// GET /api/workflow-run?projectHash=X&sid=Y&runId=Z — 一次工作流运行的磁盘快照(只读)。
// 工作流跑完(含被停止)会在 <sid>/workflows/<runId>.json 落一份终态快照:阶段表、
// 每个助手的最终状态、result/error。历史会话重开时,界面就靠它把那次运行画出来。
// 三个参数全来自前端(由服务端在 session-reader 里解析后下发,见 workflowRun),
// 所以这里按【最坏情况】设门:
//   ①三参正则(零 fs)→ ②逐段 lstat 查符号链接 → ③ENOENT → ④目录 → ⑤体积 → ⑥读+解析。
// 次序不能换:符号链接门必须早于 ENOENT(悬空软链的 lstat 不报错但 readFile 会跟随),
// 体积门必须早于 readFile(33MB 读进单进程后端 = 全局卡顿)。
// 只读:本路由不含任何写操作;错误 body 只有一个 error 键、不回显路径。
// r317:工作流断点续跑进程内并发防重集合(key: `${sid}:${runId}`)。
const resumingRunsInFlight = new Set();

async function inspectWorkflowResumability({ parsed, projectHash, sid, runId, projectsRoot, projectsRealRoot, activeOverride = null }) {
  const isActiveRun = activeOverride !== null
    ? activeOverride
    : (resumingRunsInFlight.has(`${sid}:${runId}`) || isWorkflowRunActive(sid, runId, parsed?.taskId || null));
  const base = classifyWorkflowResumability(parsed, { isActiveRun });
  if (!base.resumable) return { resumable: false, reason: base.reason, scriptPath: null };

  const pathOpts = { projectsRoot, projectsRealRoot, pathMod: nodePath, platform: process.platform };
  if (isHiddenWorkflowScriptPath(parsed.scriptPath, projectHash, sid, pathOpts)) {
    return { resumable: false, reason: 'hidden_script', scriptPath: null };
  }
  const scriptCheck = validateWorkflowScriptPath(parsed.scriptPath, projectHash, sid, pathOpts);
  if (!scriptCheck) {
    return { resumable: false, reason: 'script_invalid', scriptPath: null };
  }
  let scriptStat = null;
  for (const seg of scriptCheck.segments) {
    try {
      scriptStat = await lstat(seg);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
        return { resumable: false, reason: 'script_missing', scriptPath: null };
      }
      return { resumable: false, reason: 'script_invalid', scriptPath: null };
    }
    if (scriptStat.isSymbolicLink()) {
      return { resumable: false, reason: 'script_invalid', scriptPath: null };
    }
  }
  if (!scriptStat || !scriptStat.isFile()) {
    return { resumable: false, reason: 'script_invalid', scriptPath: null };
  }

  const journalCheck = workflowJournalPath(projectHash, sid, runId, { projectsRealRoot, join });
  if (!journalCheck) {
    return { resumable: false, reason: 'journal_invalid', scriptPath: null };
  }
  let journalStat = null;
  for (const seg of journalCheck.segments) {
    try {
      journalStat = await lstat(seg);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
        return { resumable: false, reason: 'journal_missing', scriptPath: null };
      }
      return { resumable: false, reason: 'journal_invalid', scriptPath: null };
    }
    if (journalStat.isSymbolicLink()) {
      return { resumable: false, reason: 'journal_invalid', scriptPath: null };
    }
  }
  if (!journalStat || !journalStat.isFile() || journalStat.size === 0) {
    return { resumable: false, reason: 'journal_invalid', scriptPath: null };
  }

  return { resumable: true, reason: null, scriptPath: scriptCheck.path };
}

router.get('/workflow-run', async (req, res) => {
  const projectHash = String(req.query.projectHash || '');
  const sid = String(req.query.sid || '');
  const runId = String(req.query.runId || '');
  // 参数档必须在碰 fs 之前返回 —— 脏参数一个字节都不许落到文件系统上。
  if (!WF_SAFE_ID.test(projectHash) || !WF_SAFE_ID.test(sid) || !WF_RUN_ID.test(runId)) {
    return res.status(400).json({ error: 'bad_request' });
  }
  const projectsRoot = join(homedir(), '.claude', 'projects');
  let projectsRealRoot;
  try {
    projectsRealRoot = await realpath(projectsRoot);
  } catch (e) {
    const code = e?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return res.status(404).json({ error: 'not_found' });
    return res.status(500).json({ error: 'unreadable' });
  }
  const target = workflowSnapshotPath(projectHash, sid, runId, { projectsRealRoot, join });
  if (!target) return res.status(400).json({ error: 'bad_request' });   // startsWith(root) 兜底
  // 符号链接门:正则与 startsWith 只挡字符串穿透。若 <sid> 目录或 <runId>.json 本身是
  // 指向 ~/.claude.json 的软链,字符串校验全过、readFile 跟随链接读到目标,同名键
  // (status/summary/error)会被投影后原样回给前端。故四段路径逐段 lstat,任一段是软链即拒。
  let st = null;
  for (const seg of target.segments) {
    try {
      st = await lstat(seg);
    } catch (e) {
      const code = e?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return res.status(404).json({ error: 'not_found' });
      return res.status(500).json({ error: 'unreadable' });
    }
    if (st.isSymbolicLink()) return res.status(400).json({ error: 'bad_request' });
  }
  if (st.isDirectory()) return res.status(404).json({ error: 'not_found' });
  if (st.size > WF_MAX_SNAPSHOT_BYTES) return res.status(413).json({ error: 'too_large' });
  if (st.size === 0) return res.status(422).json({ error: 'corrupt' });   // 写了一半就被杀
  let raw;
  try {
    raw = await readFile(target.path, 'utf-8');
  } catch (e) {
    const code = e?.code;
    if (code === 'ENOENT' || code === 'EISDIR') return res.status(404).json({ error: 'not_found' });
    return res.status(500).json({ error: 'unreadable' });
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return res.status(422).json({ error: 'corrupt' }); }
  const snapshot = projectWorkflowSnapshot(parsed);
  if (!snapshot) return res.status(422).json({ error: 'corrupt' });      // 顶层不是对象(数组等)
  const resumeInfo = await inspectWorkflowResumability({
    parsed, projectHash, sid, runId, projectsRoot, projectsRealRoot,
  });
  res.json({
    ...snapshot,
    projectHash,
    sid,
    resumable: resumeInfo.resumable,
    resumeUnavailableReason: resumeInfo.reason,
  });
});

// r317:POST /api/workflow-run/resume — 触发工作流一键断点续跑（只读快照与日志，经主会话受控回合触发原生 Workflow 续跑）。
const RESUME_ALLOWED_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
router.post('/workflow-run/resume', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const projectHash = typeof body.projectHash === 'string' ? body.projectHash : '';
  const sid = typeof body.sid === 'string' ? body.sid : '';
  const runId = typeof body.runId === 'string' ? body.runId : '';

  // 1) 三参零 fs 校验（sid 必须满足 UUID 形状，与 /stop-workflow-agent、/subagents/followup 及 holdSendOpLock 一致）
  if (!WF_SAFE_ID.test(projectHash) || !WF_SAFE_ID.test(sid) || !isSessionIdShape(sid) || !WF_RUN_ID.test(runId)) {
    return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '缺少必填参数或工作流标识格式非法' });
  }

  // 2) 读任何磁盘文件之前，先 realpath(projectsRoot) + 逐段 lstat 校验项目目录与母转写文件（阻断软链穿越）
  const projectsRoot = join(homedir(), '.claude', 'projects');
  let projectsRealRoot = null;
  try {
    projectsRealRoot = await realpath(projectsRoot);
  } catch (e) {
    if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') {
      return res.status(500).json({ ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '读取工作流快照目录失败' });
    }
  }
  if (projectsRealRoot) {
    const mainSegs = [
      join(projectsRealRoot, projectHash),
      join(projectsRealRoot, projectHash, `${sid}.jsonl`),
    ];
    for (const seg of mainSegs) {
      let ms;
      try {
        ms = await lstat(seg);
      } catch (e) {
        if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') break;
        return res.status(500).json({ ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '读取会话元数据失败' });
      }
      if (ms.isSymbolicLink()) {
        return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '会话记录路径包含非法符号链接' });
      }
    }
  }

  // 3) 解析并门禁校验 cwd（严格限定在 projectHash 下且逐段拒绝软链，绝不跨项目回退扫描）
  const recorded = await readSessionRecordedCwdAndMode(sid, {
    projectHash,
    strictProjectHash: true,
    rejectSymlink: true,
  });
  const rawCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : (recorded.cwd || '');
  if (!rawCwd) {
    return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '缺少有效工作目录且无法从所属会话记录回填' });
  }
  const cwdGate = await checkWorkspacePath(rawCwd, { label: 'cwd', mustExist: true, requireCanonical: true });
  if (!cwdGate.ok) {
    return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '工作目录无效或未通过安全校验' });
  }

  // 4) plan 只读规划模式硬拒（不越权切活进程档；无存活进程且用户显式传入合法非 plan 档时按用户所选放行）
  const reqMode = typeof body.permissionMode === 'string' && body.permissionMode ? body.permissionMode : null;
  const liveMode = getLiveSessionPermissionMode(sid);
  const hasExplicitNonPlanMode = Boolean(reqMode && reqMode !== 'plan' && RESUME_ALLOWED_MODES.has(reqMode));
  if (
    reqMode === 'plan'
    || liveMode === 'plan'
    || (!liveMode && !hasExplicitNonPlanMode && recorded.permissionMode === 'plan')
  ) {
    return res.status(409).json({ ok: false, code: 'WORKFLOW_PLAN_MODE_FORBIDDEN', error: '当前会话处于只读规划模式，无法执行工作流断点续跑' });
  }
  const effectiveMode = liveMode || (hasExplicitNonPlanMode ? reqMode : (recorded.permissionMode || 'default'));

  // 5) 快照读取：4 段逐段 lstat 软链门（软链 400）→ 404 → 413 → 422
  if (!projectsRealRoot) {
    return res.status(404).json({ ok: false, code: 'WORKFLOW_NOT_FOUND', error: '找不到指定工作流快照' });
  }
  const target = workflowSnapshotPath(projectHash, sid, runId, { projectsRealRoot, join });
  if (!target) {
    return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '工作流快照定位参数无效' });
  }
  let snapStat = null;
  for (const seg of target.segments) {
    try {
      snapStat = await lstat(seg);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
        return res.status(404).json({ ok: false, code: 'WORKFLOW_NOT_FOUND', error: '找不到指定工作流快照' });
      }
      return res.status(500).json({ ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '读取工作流快照元数据失败' });
    }
    if (snapStat.isSymbolicLink()) {
      return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: '工作流快照路径包含非法符号链接' });
    }
  }
  if (snapStat.isDirectory()) {
    return res.status(404).json({ ok: false, code: 'WORKFLOW_NOT_FOUND', error: '找不到指定工作流快照' });
  }
  if (snapStat.size > WF_MAX_SNAPSHOT_BYTES) {
    return res.status(413).json({ ok: false, code: 'WORKFLOW_SNAPSHOT_TOO_LARGE', error: '工作流快照体积超出 32 MiB 上限' });
  }
  if (snapStat.size === 0) {
    return res.status(422).json({ ok: false, code: 'WORKFLOW_SNAPSHOT_CORRUPT', error: '工作流快照文件为空或已损坏' });
  }

  let raw;
  try {
    raw = await readFile(target.path, 'utf-8');
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'EISDIR') {
      return res.status(404).json({ ok: false, code: 'WORKFLOW_NOT_FOUND', error: '找不到指定工作流快照' });
    }
    return res.status(500).json({ ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '读取工作流快照失败' });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return res.status(422).json({ ok: false, code: 'WORKFLOW_SNAPSHOT_CORRUPT', error: '工作流快照 JSON 格式损坏' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return res.status(422).json({ ok: false, code: 'WORKFLOW_SNAPSHOT_CORRUPT', error: '工作流快照结构非法' });
  }

  // 5) 活跃运行态与会话忙检查
  const runKey = `${sid}:${runId}`;
  if (resumingRunsInFlight.has(runKey) || isWorkflowRunActive(sid, runId, parsed.taskId || null)) {
    return res.status(409).json({ ok: false, code: 'WORKFLOW_STILL_RUNNING', error: '该工作流仍在运行中，请先停止后再续跑' });
  }
  if (isChatSessionBusy(sid)) {
    return res.status(409).json({ ok: false, code: 'SESSION_BUSY', error: '所属母会话当前正在回复中，请等待空闲后再续跑' });
  }

  // 6) 原保存 args 体积上限（64 KiB）检查
  if (parsed.args !== undefined) {
    let serializedArgs;
    try {
      serializedArgs = JSON.stringify(parsed.args);
    } catch {
      return res.status(422).json({ ok: false, code: 'WORKFLOW_SNAPSHOT_CORRUPT', error: '工作流参数无法序列化' });
    }
    if (typeof serializedArgs !== 'string' || Buffer.byteLength(serializedArgs, 'utf8') > WF_MAX_ARGS_BYTES) {
      return res.status(422).json({ ok: false, code: 'WORKFLOW_SNAPSHOT_CORRUPT', error: '工作流参数体积超出 64 KiB 上限' });
    }
  }

  // 7) 可续跑性、脚本 5 段 lstat 与 journal 6 段 lstat 核验
  const resumeInfo = await inspectWorkflowResumability({
    parsed, projectHash, sid, runId, projectsRoot, projectsRealRoot, activeOverride: false,
  });
  if (!resumeInfo.resumable) {
    if (resumeInfo.reason === 'completed_all') {
      return res.status(409).json({ ok: false, code: 'WORKFLOW_ALREADY_COMPLETED', error: '该工作流已全部成功完成，无需续跑' });
    }
    return res.status(409).json({
      ok: false,
      code: 'WORKFLOW_NOT_RESUMABLE',
      reason: resumeInfo.reason,
      error: '该工作流当前不满足断点续跑条件',
    });
  }

  // 8) 进程内并发防重占位 + 紧邻起回合前核验外部占用与启动主会话受控续跑回合
  if (resumingRunsInFlight.has(runKey)) {
    return res.status(409).json({ ok: false, code: 'WORKFLOW_STILL_RUNNING', error: '该工作流正在发起断点续跑，请勿重复提交' });
  }
  resumingRunsInFlight.add(runKey);
  try {
    if (isChatSessionBusy(sid)) {
      return res.status(409).json({ ok: false, code: 'SESSION_BUSY', error: '所属母会话当前正在回复中，请等待空闲后再续跑' });
    }
    if (await isChatSessionExternallyLocked(sid)) {
      return res.status(409).json({ ok: false, code: 'SESSION_LOCKED_EXTERNALLY', error: '所属母会话正被外部终端或其他进程占用' });
    }
    const safeWfName = sanitizeWorkflowName(parsed.workflowName);
    const prompt = buildWorkflowResumePrompt({
      runId,
      workflowName: safeWfName,
      scriptPath: resumeInfo.scriptPath,
      args: parsed.args,
    });
    // cwd 传通过门禁后的原始 rawCwd，避免改写尾斜杠/盘符大小写导致 CLI --resume 定位错项目目录；
    // permissionMode 以按 liveMode 优先算出的 effectiveMode 为准，避免意外热切活进程权限档。
    const turnBody = {
      sessionId: sid,
      cwd: rawCwd,
      prompt,
      ...(typeof body.model === 'string' && body.model ? { model: body.model } : {}),
      ...(effectiveMode && RESUME_ALLOWED_MODES.has(effectiveMode) ? { permissionMode: effectiveMode } : {}),
      ...(typeof body.effort === 'string' && body.effort ? { effort: body.effort } : {}),
      ...(typeof body.clientTurnId === 'string' && body.clientTurnId ? { clientTurnId: body.clientTurnId } : {}),
    };
    const out = await startInternalTurn(turnBody, {
      kind: 'workflow-resume',
      guard: {
        kind: 'workflow-resume',
        expectedRunId: runId,
        expectedScriptPath: resumeInfo.scriptPath,
        expectedArgs: parsed.args,
        allowedToolUseId: null,
      },
    });
    if (out.status === 200 && out.body?.ok) {
      return res.json({
        ok: true,
        pid: out.body.pid,
        turnRunId: out.body.runId || out.body.pid,
        workflowRunId: runId,
        workflowName: safeWfName,
        sessionId: sid,
        turnEpoch: Number.isFinite(out.body.turnEpoch) && out.body.turnEpoch >= 1 ? out.body.turnEpoch : 1,
      });
    }
    if (out.status === 400) {
      return res.status(400).json({ ok: false, code: 'WORKFLOW_INVALID_INPUT', error: out.body?.error || '工作目录或请求参数无效' });
    }
    if (out.status === 403) {
      return res.status(403).json(out.body || { ok: false, code: 'WORKSPACE_UNTRUSTED', error: '工作区尚未受信任' });
    }
    if (out.status === 409 && out.body?.code === 'CHAT_SESSION_BUSY') {
      return res.status(409).json({ ok: false, code: 'SESSION_BUSY', error: '所属母会话当前正在回复中，请等待空闲后再续跑' });
    }
    return res.status(500).json({ ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '启动工作流断点续跑回合失败' });
  } catch (e) {
    console.warn('[agents] workflow-run/resume failed:', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ ok: false, code: 'WORKFLOW_RESUME_FAILED', error: '启动工作流断点续跑回合失败' });
  } finally {
    resumingRunsInFlight.delete(runKey);
  }
});

// ── 后台代理(claude --bg / claude agents)────────────────────────────────
// CLI 原生能力包一层:`claude agents --json [--all]` 直接吐 JSON 数组
// {pid,cwd,kind,startedAt,sessionId,name}(实测 2.1.198,非 TTY 可用);后台会话
// 另有 {id,state}(实测 2.1.200,--all 时已结束的 state 为 done/failed/killed 等,
// 无 pid)。停止复用现有 /api/processes/:pid/kill(白名单=同一 ~/.claude/sessions
// 注册表)。

// --json 输出没有结束时间/结果摘要;CLI 把后台会话的落盘状态写在
// ~/.claude/jobs/<id>/state.json({state,detail,output.result,updatedAt,...},
// 实测 2.1.200)。这里尽力而为地补读,读不到不影响列表本身。
async function readBgJobState(id) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''))) return null;
  try {
    const raw = await readFile(join(homedir(), '.claude', 'jobs', String(id), 'state.json'), 'utf-8');
    const s = JSON.parse(raw);
    return {
      endedAt: s.updatedAt ? Date.parse(s.updatedAt) || null : null,
      detail: typeof s.detail === 'string' ? s.detail.slice(0, 300) : '',
      resultPreview: typeof s.output?.result === 'string' ? s.output.result.slice(0, 500) : '',
      // needs:CLI 写的人话待办(如 "approve Write: /abs/path"),blocked 时才有 ——
      // 这就是"后台代理在等你什么"的答案,面板直接显示给用户。
      needs: typeof s.needs === 'string' ? s.needs.slice(0, 300) : '',
      tempo: typeof s.tempo === 'string' ? s.tempo : null,
      // 落盘 state 单独用 jobState 键回传,【不能】叫 state:/agents/background 那边
      // Object.assign 到 base 上会覆盖 `claude agents --json` 的权威 state
      // (两边不同步时终态判定会来回跳)。cli-session 那边没有别的来源,才用它当 state。
      jobState: typeof s.state === 'string' ? s.state : null,
    };
  } catch { return null; }
}

// 后台会话 → jobs 目录名。`claude agents --json` 给 id;注册表文件里叫 jobId;
// 都缺时用 sessionId 前 8 位(实测 2.1.200 的命名规则)。
function bgJobIdOf(a) {
  return a.jobId || a.id || (a.sessionId ? String(a.sessionId).slice(0, 8) : null);
}

// 停止时要清权限卡:前端传来的 id 可能是 jobId 也可能是 sessionId,而权限卡按
// hook 报的 session_id 归属。把 job state 里记的会话 id 一并取出,逐个清。
async function bgSessionIdsFor(id) {
  const ids = new Set([id]);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''))) return ids;
  try {
    const s = JSON.parse(await readFile(join(homedir(), '.claude', 'jobs', String(id), 'state.json'), 'utf-8'));
    for (const k of ['sessionId', 'resumeSessionId']) if (typeof s[k] === 'string' && s[k]) ids.add(s[k]);
  } catch {}
  return ids;
}

// ~/.claude/sessions/*.json 里 CLI 自己写的等待态,按 sessionId 索引。
// 后台代理的 `claude agents --json` 输出没有 status/waitingFor,只有注册表有。
async function readWaitingRegistry() {
  const map = new Map();
  let entries = [];
  try { entries = await readdir(SESSIONS_DIR); } catch { return map; }
  for (const f of entries) {
    if (!f.endsWith('.json')) continue;
    try {
      const s = JSON.parse(await readFile(join(SESSIONS_DIR, f), 'utf-8'));
      if (!s.sessionId) continue;
      map.set(s.sessionId, {
        status: s.status === 'waiting' ? 'waiting' : null,
        waitingFor: s.waitingFor || null,
      });
    } catch {}
  }
  return map;
}

// 后台会话的终态(结束不再变化)。running/working 等一律视为进行中。
const BG_TERMINAL_STATES = new Set(['done', 'failed', 'killed', 'stopped', 'error']);

// GET /api/agents/background?all=1 — 列出后台代理(--all 含已结束)
router.get('/agents/background', async (req, res) => {
  const args = ['agents', '--json'];
  if (req.query.all === '1') args.push('--all');
  try {
    const list = await new Promise((resolve, reject) => {
      const proc = claudeSpawn(args, { stdio: ['ignore', 'pipe', 'pipe'], env: cleanChildEnv() });
      proc.stderr?.resume(); // 只读 stdout,排空 stderr 防 64KB 挂死(v0.2.93 教训)
      let out = '';
      const timer = setTimeout(() => { try { proc.kill(); } catch {} reject(new Error('claude agents 超时')); }, 15000);
      proc.stdout.on('data', (d) => { out += d; });
      proc.on('error', (e) => { clearTimeout(timer); reject(e); });
      proc.on('close', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(out)); } catch { reject(new Error('claude agents 输出不是 JSON')); }
      });
    });
    const registry = await readWaitingRegistry();
    const agents = await Promise.all((Array.isArray(list) ? list : []).map(async (a) => {
      const base = {
        pid: a.pid, cwd: a.cwd || null, kind: a.kind || '', name: a.name || '',
        sessionId: a.sessionId || null, startedAt: a.startedAt || null,
        elapsedMs: a.startedAt ? Date.now() - a.startedAt : null,
        id: a.id || null,
        state: a.state || null,
        projectHash: a.cwd ? (await resolveProjectDirName(a.cwd))?.name ?? null : null,
        endedAt: null, detail: '', resultPreview: '',
        // 等待态四件套(与 /agents/active 的 cli-session 条目同构)
        status: null, waitingFor: null, needs: '', tempo: null,
      };
      // jobs/<id>/state.json(best-effort)。**非终态也读**:blocked 的 needs 才是
      // "它在等你什么"的答案,只在终态读等于把等待信息全丢了。
      if (a.kind === 'background') {
        const extra = await readBgJobState(bgJobIdOf(a));
        if (extra) Object.assign(base, extra);
        // status/waitingFor 只有注册表有(--json 输出不带)。
        const reg = a.sessionId ? registry.get(a.sessionId) : null;
        if (reg) Object.assign(base, reg);
        // 落盘 state 是 blocked 但注册表还没写 waiting 时,仍按"在等你"呈现。
        if (!base.status && base.jobState === 'blocked') base.status = 'waiting';
      }
      return base;
    }));
    res.json({ agents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 后台代理的权限钩子(三档都挂,按档位不同)────────────────────────────────
// GUI 自带的钩子脚本:「逐步确认」「规划」档挂 PermissionRequest,把授权请求转成界面上的权限卡;
// 三档都挂 PreToolUse,档位处在「接受编辑」时删除类命令执行前先弹卡(r241,删除仍先问;派发后档位会变,所以三档都挂)。配置内容见 utils/bg-hook-settings.js。
// 经 `--settings <file>` 挂上,不动用户的 ~/.claude/settings.json(实测 CLI 对
// --settings 是【追加合并】,用户原有配置照常生效;哨兵见 checkSettingsMergeSentinel)。
// 写成【稳定文件】而不是内联 JSON:claudeSpawn 的 Windows 分支会把内联 JSON 落成临时
// 文件、并在**派发进程**退出时删掉,而真正跑代理的是另一个常驻 supervisor,之后再读就没了。
const HOOK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'permission-request-hook.mjs');
const BG_HOOK_DIR = join(homedir(), '.claude-gui');

// 钩子用的 node 与脚本。测试用环境变量 CGUI_TEST_BG_HOOK_NODE / CGUI_TEST_BG_HOOK_SCRIPT 可换成指定路径(用来构造「不存在」),
// 只在后端不是由桌面应用拉起(CGUI_TAURI 不为 1)时认。
function bgHookRunner() {
  const testable = process.env.CGUI_TAURI !== '1';
  return {
    node: (testable && process.env.CGUI_TEST_BG_HOOK_NODE) || process.execPath,
    script: (testable && process.env.CGUI_TEST_BG_HOOK_SCRIPT) || HOOK_SCRIPT,
  };
}

// --settings 合并语义哨兵。实测(CLI 2.1.220)是追加合并:挂了 hook 的后台代理,job
// state 里照样带着用户 settings 的 providerEnv。若哪天变成整体替换,后台代理会静默丢掉
// 用户的 provider 配置(跑错账号/错模型)——那是必须立刻知道的语义变更,故派发后抽查一次。
// 只在用户确实有 ANTHROPIC_* 环境变量时才判(否则 providerEnv 本就该是空的);只 log。
async function checkSettingsMergeSentinel(sinceMs) {
  try {
    const userEnv = JSON.parse((await readFile(join(homedir(), '.claude', 'settings.json'), 'utf-8')).replace(/^\uFEFF/, ''))?.env || {};
    if (!Object.keys(userEnv).some((k) => k.startsWith('ANTHROPIC_'))) return;
    const jobsDir = join(homedir(), '.claude', 'jobs');
    let newest = null;
    for (const d of await readdir(jobsDir)) {
      try {
        const p = join(jobsDir, d, 'state.json');
        const m = (await stat(p)).mtimeMs;
        if (m >= sinceMs && (!newest || m > newest.m)) newest = { m, p };
      } catch {}
    }
    if (!newest) return;
    const s = JSON.parse(await readFile(newest.p, 'utf-8'));
    if (!s.providerEnv || !Object.keys(s.providerEnv).length) {
      console.warn('[bg-dispatch] --settings 似乎已从"合并"变为"替换":新后台代理的 providerEnv 为空,'
        + '而用户 settings.json 里有 ANTHROPIC_* 环境变量。后台代理可能跑在错误的 provider 上,请核实。');
    }
  } catch {}
}

// 后台代理的权限档白名单。不带时为 acceptEdits(既有默认档);白名单外的值回 400,不再静默按 acceptEdits 派发(r241)。
const BG_PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan']);

// POST /api/agents/background/dispatch { cwd, prompt, model?, permissionMode? }
// `claude --bg <prompt>`:派后台代理立即返回。permissionMode 不带时为 acceptEdits。三档都经 --settings 挂钩子:
// 三档都挂 PreToolUse(档位处在「接受编辑」时删除先弹卡,没人点或界面没开按拒绝;派发后档位会变,所以三档都挂),
// default / plan 另挂 PermissionRequest(否则代理会卡在授权等待永不返回)。绝不静默 bypass。
router.post('/agents/background/dispatch', async (req, res) => {
  const { cwd, prompt, model, permissionMode } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim()) return res.status(400).json({ error: 'prompt 必填' });
  if (permissionMode != null && !BG_PERMISSION_MODES.has(permissionMode)) {
    return res.status(400).json({ error: '后台代理的 permissionMode 只能是 default、acceptEdits、plan(不带时为 acceptEdits)' });
  }
  // Windows cmd 注入守卫:r110 后 argv 每 token 各自带引号(winCmdSpawnSpec),元字符已不被 cmd
  // 解释,本守卫的原始依据(libuv 只给含空格的参数加引号)不再成立。作为纵深防御保留:引号层
  // 若被改坏,它仍能挡住无空格的注入形态;代价是无空格 prompt 含 `&|<>^` 会被拒。
  if (process.platform === 'win32' && !/\s/.test(prompt.trim()) && /[&|<>^]/.test(prompt)) {
    return res.status(400).json({ error: 'prompt 含不安全字符(单个词里的 & | < > ^);请用正常任务描述' });
  }
  let dir;
  // 工作区例外版(fable 审计):后台代理语义=在该项目目录跑 claude --bg,Windows
  // 其他盘项目走严格 $HOME 门禁必 400(与 purge 同类)。spawn cwd 用归一化形态无害
  // (claude 记录的是自身 process.cwd())。
  // r243:路径门禁按真实路径判定(工作区里指向外部的链接 400 cwd outside $HOME),起进程用字面路径。
  const gate = await checkWorkspacePath(String(cwd || ''), { label: 'cwd', legacy: true, mustExist: false });
  if (!gate.ok) return res.status(gate.status).json({ error: gate.message });
  dir = gate.lexical;
  // r249a:工作区未信任 → 403,不起进程
  { const deny = await workspaceTrustGate(dir); if (deny) return res.status(deny.status).json(deny.body); }
  // 实测:--bg 与 -p 冲突(-p 不起 interactive 会话,agents 无法 attach)——prompt 必须
  // 走位置参数:`claude --bg '<task>'`。
  const mode = permissionMode ?? 'acceptEdits';
  // acceptEdits 只挂 PreToolUse、不挂 PermissionRequest:原生询问的请求(非删除的 Bash 等)照旧可能永久等待,
  // 在监控面板显示「等待授权」;删除类命令由 PreToolUse 钩子先弹卡(用户定:没人点或界面没开按拒绝)。
  // model 过白名单:Windows cmd.exe /c 下无空格+含 & 的 model 会被当命令分隔执行(RCE 绕权限)。
  // 注:--bg 要求 prompt 走位置参数无法改 stdin,现实 prompt 多含空格会被 libuv 引用;model 是干净活口。
  const safeModel = safeModelArg(model);
  const modelArgs = safeModel ? ['--model', safeModel] : [];
  // 长度门只对"这次真的经 cmd.exe 起进程"的装法生效(.cmd/.bat),判据与量法都收在
  // winCmdLineBudget 里:量的是引号展开后交给 CreateProcess 的那条命令行,不是 prompt 原长。
  // 直执行的 .exe / 无扩展名 shim 走 CreateProcess(上限 32767 且超限显式报错)(r111 沿用
  // 口径,未在 Windows 真机复验),不设门。
  // 量的是**最终**那条 argv:--settings 与空 --mcp-config 的文件名均由配置内容纯计算得出,
  // 可以先入账再落文件 —— 被拒时不留孤儿文件。端口取服务端真实监听端口。
  // r249b:工作区 .mcp.json 里未批准、已拒绝的服务器名并进同一个设置文件(disabledMcpjsonServers),后台代理里不起
  const { off: mcpjsonOff, noMcp: mcpjsonNoMcp } = await mcpjsonLaunch(dir);
  const hookSettings = bgHookSettings({ mode, port: req.socket?.localPort, waitMs: process.env.CGUI_HOOK_TIMEOUT_MS, dir: BG_HOOK_DIR, disabledMcpjsonServers: mcpjsonOff, ...bgHookRunner() });
  const hookArgs = ['--settings', hookSettings.file];
  // r260(R249-16):名单读不全(某份 .mcp.json 超过上限或读取出错)→ 用持久化空 MCP 配置文件替代内联 JSON
  // (路径不以 '{' 开头,绕开 Windows jsonArgsToTempFiles 替换与派发进程退出早删);
  // 所有选项置于 prompt 之前,且 --strict-mcp-config 紧跟在变长选项 --mcp-config <file> 之后,防止吞掉后续参数或 prompt。
  const emptyMcpSpec = mcpjsonNoMcp ? emptyMcpConfigSpec(BG_HOOK_DIR) : null;
  const mcpArgs = emptyMcpSpec ? ['--mcp-config', emptyMcpSpec.file, '--strict-mcp-config'] : [];
  const plannedArgs = ['--bg', ...mcpArgs, '--permission-mode', mode, ...hookArgs, ...modelArgs, prompt.trim()];
  const budget = winCmdLineBudget(resolveClaude()?.path || '', plannedArgs);
  if (budget.over) {
    return res.status(400).json({ error: `Windows 上后台代理的提示词经 cmd.exe 传递,展开后的命令行 ${budget.length} 字符(原文 ${prompt.trim().length} 字符),超过上限 ${budget.limit};请缩短提示词或改用会话内发送` });
  }
  // 同一条命令行的第二个维度(与长度并列,判据同样收在 winCmdLineBudget):经 cmd.exe 的
  // 装法上,多行文本会被 cmd 在第一处断行截断,后半段还可能被当成另一条命令执行。这里
  // 只拒不改 —— 把用户文本里的断行替换掉是静默改写别人的提示词,比拒绝更坏。
  if (budget.newline) {
    return res.status(400).json({ error: 'Windows 上经 cmd.exe 传递的提示词不能含换行(cmd.exe 会在换行处截断整条命令行);请改成单行,或改用会话内发送' });
  }
  // 「接受编辑」档的删除确认靠 PreToolUse 钩子;设置里关了钩子时钩子根本不运行,删除会直接执行 —— 不按这一档派发。
  if (mode === 'acceptEdits') {
    // 检查本身出错同样不派发(偏严),也免得异常从 async 路由漏出去把请求挂住。
    const off = await hooksOffReason({ cwd: dir, home: homedir() }).catch((e) => `设置检查出错:${e?.message || e}`);
    if (off) {
      return res.status(409).json({ error: `无法确认钩子会运行(${off}):「接受编辑」档的删除确认靠钩子,已取消派发;请改用「逐步确认」档,或在设置里打开钩子后重试` });
    }
  }
  // 挂不上钩子或写不出空 MCP 配置就不派:「逐步确认」「规划」档没有应答通道 = 代理必然卡在授权等待永不返回;
  // 「接受编辑」档的删除会不问就执行;名单读不全时缺少空 MCP 配置会放开全部 MCP。都不能降级启动。
  const args = ['--bg'];
  if (emptyMcpSpec) {
    try { args.push('--mcp-config', await writeBgHookSettings(emptyMcpSpec), '--strict-mcp-config'); }
    catch (e) { return res.status(500).json({ error: `无法写入空 MCP 配置(${e.message});已取消派发` }); }
  }
  args.push('--permission-mode', mode);
  try { args.push('--settings', await writeBgHookSettings(hookSettings)); }
  catch (e) { return res.status(500).json({ error: `无法写入授权 hook 配置(${e.message});已取消派发` }); }
  args.push(...modelArgs, prompt.trim());
  const dispatchedAt = Date.now();
  try {
    const proc = claudeSpawn(args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: cleanChildEnv({ workspaceCwd: dir }) });
    let out = '';
    let errOut = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { if (errOut.length < 4000) errOut += d; });
    // --bg 打印派发信息后立即退出;等它退出把 stdout 返回(含 agent 名/说明供前端展示)。
    const done = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ timedOut: true }), 20000);
      proc.on('close', (code) => { clearTimeout(timer); resolve({ code }); });
      proc.on('error', (e) => { clearTimeout(timer); resolve({ error: e.message }); });
    });
    if (done.error) return res.status(500).json({ error: done.error });
    // 退出码非 0 = 派发失败(如 flag 冲突/额度),必须如实报错,不能装 ok。
    if (!done.timedOut && done.code !== 0) {
      return res.status(500).json({ error: (errOut || out || `claude --bg 退出码 ${done.code}`).trim().slice(0, 1000) });
    }
    setTimeout(() => { checkSettingsMergeSentinel(dispatchedAt); }, 3000).unref();
    res.json({ ok: true, mode, output: out.trim().slice(0, 2000), ...(done.timedOut ? { note: '派发进程未在 20s 内退出,代理可能仍已启动' } : {}) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/agents/background/stop { id }
// 停后台代理的【官方】方式:`claude stop <id>`(停会话、保留可 attach)。
// 绝不用 pid kill —— `claude agents --json` 里多个后台代理的 pid 都指向同一个
// CLI supervisor 进程,按 pid kill 会【连坐全停】且常无效(用户实报:停一个全停、
// 停止没反应、已停的仍显示运行中)。用各自的 id 逐个停才正确。
router.post('/agents/background/stop', async (req, res) => {
  const id = String(req.body?.id || '').trim();
  // CLI 的会话 id / sessionId:字母数字加连字符/下划线,不含路径分隔符。
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
    return res.status(400).json({ error: 'id 必填且需为合法会话标识' });
  }
  try {
    const proc = claudeSpawn(['stop', id], { stdio: ['ignore', 'pipe', 'pipe'], env: cleanChildEnv() });
    let out = '', errOut = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { if (errOut.length < 2000) errOut += d; });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { try { proc.kill(); } catch {} resolve(-1); }, 10000);
      proc.on('close', (c) => { clearTimeout(timer); resolve(c); });
      proc.on('error', () => { clearTimeout(timer); resolve(-2); });
    });
    if (code !== 0) {
      return res.status(500).json({ error: (errOut || out || `claude stop 退出码 ${code}`).trim().slice(0, 500) });
    }
    // 停进程不会自动清它的权限卡(卡片是独立态,批J 同款教训):留着就是一张"应答了也
    // 没人收"的卡。id 可能是 jobId 也可能是 sessionId,连同 job state 里记的会话 id
    // 一起清一遍(不匹配的是 no-op)。
    for (const sid of await bgSessionIdsFor(id)) dropPendingForSession(sid);
    res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── Bundled (built-in) agent presets ─────────────────────────────────────
// The GUI ships agent .md presets (explorer/librarian/oracle/designer/fixer +
// orchestrator, ported from oh-my-opencode-slim). They are NOT auto-installed —
// the user installs on demand, after which they live in ~/.claude/agents/ as
// ordinary, fully-editable custom agents.
// NOTE: these routes MUST be registered before `/agents/:name`, otherwise
// Express matches `:name = "builtin"` and returns "agent not found".

async function readBuiltinAgents() {
  const out = [];
  let files = [];
  try { files = await readdir(BUILTIN_AGENTS_DIR); } catch { return out; }
  for (const f of files) {
    if (!f.endsWith('.md')) continue;
    const name = f.replace(/\.md$/, '');
    let content = '';
    try { content = await readFile(join(BUILTIN_AGENTS_DIR, f), 'utf-8'); } catch { continue; }
    let description = '';
    const m = content.match(/^---[\s\S]*?description:\s*(.+?)[\n\r]/);
    if (m) description = m[1].trim();
    let model = '';
    const mm = content.match(/^---[\s\S]*?\bmodel:\s*(.+?)[\n\r]/);
    if (mm) model = mm[1].trim();
    let installed = false;
    try { await stat(join(AGENTS_DIR, f)); installed = true; } catch {}
    out.push({ name, description, model, installed, content });
  }
  return out;
}

/** GET /api/agents/builtin — list bundled presets + whether each is installed. */
router.get('/agents/builtin', async (_req, res) => {
  try {
    const agents = (await readBuiltinAgents()).map(({ content, ...rest }) => rest);
    res.json({ agents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agents/builtin/install  { names?: string[], overwrite?: boolean }
 * Copies bundled presets into ~/.claude/agents/. Without `names`, installs all.
 * Skips already-present files unless `overwrite` is true. Never deletes anything.
 */
router.post('/agents/builtin/install', async (req, res) => {
  try {
    const { names, overwrite } = req.body || {};
    const builtin = await readBuiltinAgents();
    const wanted = Array.isArray(names) && names.length
      ? builtin.filter((a) => names.includes(a.name))
      : builtin;
    if (!wanted.length) return res.status(400).json({ error: '没有匹配的内置 agent' });
    await mkdir(AGENTS_DIR, { recursive: true });
    const installed = [];
    const skipped = [];
    for (const a of wanted) {
      const dest = join(AGENTS_DIR, `${a.name}.md`);
      let exists = false;
      try { await stat(dest); exists = true; } catch {}
      if (exists && !overwrite) { skipped.push(a.name); continue; }
      // 走与 PUT /agents/:name / syncMcpToAgents 相同的 per-file 队列:批量安装与
      // 后台 MCP 同步并发写同一 .md 会互踩。
      await enqueueAgentFile(dest, async () => { await writeFile(dest, a.content, 'utf-8'); });
      installed.push(a.name);
    }
    if (installed.length) invalidateCatalog();
    res.json({ ok: true, installed, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/agents/:name — raw file content (md or json) */
router.get('/agents/:name', async (req, res) => {
  try {
    assertName(req.params.name);
    const candidates = [join(AGENTS_DIR, req.params.name + '.md'), join(AGENTS_DIR, req.params.name + '.json')];
    for (const path of candidates) {
      try {
        const content = await readFile(path, 'utf-8');
        // mtimeMs 供编辑乐观锁:前端保存时带回 expectedMtimeMs,与磁盘比对防
        // MCP 自动同步等后台改写被静默覆盖。
        let mtimeMs = null;
        try { mtimeMs = (await stat(path)).mtimeMs; } catch {}
        return res.json({ name: req.params.name, path, content, mtimeMs });
      } catch {}
    }
    res.status(404).json({ error: 'agent not found' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** PUT /api/agents/:name  { content, expectedMtimeMs? }
 * 乐观锁:带 expectedMtimeMs 时与磁盘 mtime 比对,不一致返 409 + 当前磁盘内容
 * (典型冲突源:用户编辑期间 MCP 面板增删触发 syncMcpToAgents 后台改写同一文件)。
 * 不带 expectedMtimeMs = 无条件覆盖(前端"强制覆盖"选项/旧客户端兼容)。 */
router.put('/agents/:name', async (req, res) => {
  try {
    assertName(req.params.name);
    const { content, expectedMtimeMs } = req.body || {};
    if (typeof content !== 'string') throw new Error('content must be a string');
    await mkdir(AGENTS_DIR, { recursive: true });
    const path = join(AGENTS_DIR, req.params.name + '.md');
    // 乐观锁比对 + 写入挂进与 syncMcpToAgents 相同的 per-file 队列:否则后台同步可能
    // 插在 stat 与 writeFile 之间,先被覆盖再覆盖回去 = 两边内容互丢。
    const { isNew, conflict } = await enqueueAgentFile(path, async () => {
      // 区分新建 vs 编辑:新建时把当前所有 MCP 同步进这个新 agent(让它一创建就能用全部 MCP);
      // 编辑时不动(尊重用户手动增删的 MCP,避免把他刚删的又加回来)。
      let isNew = false;
      let cur = null;
      try { cur = await stat(path); } catch { isNew = true; }
      if (!isNew && expectedMtimeMs != null && cur.mtimeMs !== Number(expectedMtimeMs)) {
        let current = '';
        try { current = await readFile(path, 'utf-8'); } catch {}
        return { conflict: { mtimeMs: cur.mtimeMs, content: current } };
      }
      await writeFile(path, content);
      return { isNew };
    });
    if (conflict) return res.status(409).json({ error: 'conflict', mtimeMs: conflict.mtimeMs, content: conflict.content });
    invalidateCatalog();
    let syncedContent = null;
    if (isNew) {
      try {
        await syncMcpToAgents({ add: await currentUserMcpNames(), files: [req.params.name + '.md'] });
        // 同步可能追加了 mcp__x__* → 回传改写后内容,前端据此刷新编辑区,
        // 否则下次保存会用旧内容把同步结果抹掉。
        const after = await readFile(path, 'utf-8');
        if (after !== content) syncedContent = after;
      } catch {}
    }
    let mtimeMs = null;
    try { mtimeMs = (await stat(path)).mtimeMs; } catch {}
    res.json({ ok: true, path, mtimeMs, ...(syncedContent != null ? { content: syncedContent } : {}) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** DELETE /api/agents/:name — remove the agent .md/.json from ~/.claude/agents. */
router.delete('/agents/:name', async (req, res) => {
  try {
    assertName(req.params.name);
    let removed = false;
    for (const ext of ['.md', '.json']) {
      try { await unlink(join(AGENTS_DIR, req.params.name + ext)); removed = true; } catch {}
    }
    if (!removed) return res.status(404).json({ error: 'agent not found' });
    invalidateCatalog();
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 后台任务 .output 路径白名单(防越权读/越权杀任意进程)。规范化分隔符后兼容两种
// claude 后台输出落盘形态:
//  · macOS/Linux: /tmp/claude-<uid>/<projectHash>/<sid>/tasks/<id>.output(也含 /private/tmp)
//  · Windows:     <盘>:\Users\..\AppData\Local\Temp\claude\<projectHash>\<sid>\tasks\<id>.output
// 安全锚点:必须以 /tasks/<安全id>.output 结尾 + 禁 ..(中间段任意,末段文件名受限字符集)。
function isValidBgOutputPath(p) {
  if (!p || p.includes('..')) return false;
  const norm = String(p).replace(/\\/g, '/');
  return /(?:^|\/)(?:private\/)?tmp\/claude-\d+\/.+\/tasks\/[A-Za-z0-9_-]+\.output$/.test(norm)   // POSIX
    || /(?:^|\/)temp\/claude\/.+\/tasks\/[A-Za-z0-9_-]+\.output$/i.test(norm);                    // Windows
}

// GET /api/bgtask/output?path=<abs>&offset=N
// tail 后台任务的输出文件(claude run_in_background 的 stdout 落盘文件)。按 offset 增量返回。
// 安全:仅允许 /tmp/claude-<uid>/.../tasks/<id>.output 形态的路径,禁 ..(防越权读任意文件)。
router.get('/bgtask/output', async (req, res) => {
  try {
    const p = String(req.query.path || '');
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    if (!isValidBgOutputPath(p)) {
      return res.status(400).json({ error: 'invalid bgtask output path' });
    }
    let st;
    try { st = await stat(p); } catch { return res.json({ exists: false }); }
    const size = st.size;
    let content = '';
    if (size > offset) {
      const fh = await open(p, 'r');
      try {
        const len = Math.min(size - offset, 256 * 1024); // 单次最多 256KB,防超大输出撑爆
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, offset);
        content = buf.toString('utf8');
      } finally { await fh.close(); }
    }
    res.json({ exists: true, size, mtimeMs: st.mtimeMs, content });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/bgtask/kill  { path: <.output 绝对路径> }
// 手动中断仍在跑的后台任务(用户怕它损坏文件时随时停)。**安全第一**:只杀文件句柄/
// 命令行精确引用「那个 .output 路径或其唯一 shellId」的进程,定位不到就如实返回
// located:false(前端提示手动结束),绝不按命令名等宽匹配乱杀。
// r231:先交给命令行停止(这条命令所属的会话进程还在、任务还在跑时,见 chat.js 的 stopBgTaskNative),
// 命令行确认了就返回 via:'native';否则走下面原有的按进程结束,返回 via:'process'。
router.post('/bgtask/kill', async (req, res) => {
  try {
    const p = String(req.body?.path || '');
    if (!isValidBgOutputPath(p)) return res.status(400).json({ error: 'invalid bgtask output path' });
    const norm = p.replace(/\\/g, '/');
    const shellId = norm.split('/').pop().replace(/\.output$/i, ''); // 受限字符集,可安全内插

    // 会话编号 = tasks 的上一级目录名(取自规范化后的路径,Windows 反斜杠路径同样适用);只与会话进程的编号比对,不进路径与命令。
    const sessionDir = norm.split('/').slice(-3, -2)[0] || '';
    if (await stopBgTaskNative(shellId, sessionDir)) {
      return res.json({ ok: true, located: true, killed: [], via: 'native' });
    }

    let pids = [];
    if (process.platform === 'win32') {
      // 无 lsof。查命令行里引用了该 .output 路径或唯一 shellId 的进程(后台 shell 及其子树)。
      // shellId 仅 [A-Za-z0-9_-],无注入风险。CIM 失败回落 wmic。
      const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${shellId}*' } | Select-Object -ExpandProperty ProcessId`;
      try {
        const { stdout } = await execFileP('powershell', ['-NoProfile', '-Command', ps], { timeout: 8000 });
        pids = stdout.split(/\s+/).map((s) => parseInt(s, 10)).filter(Boolean);
      } catch {
        try {
          const { stdout } = await execFileP('wmic', ['process', 'where', `CommandLine like '%${shellId}%'`, 'get', 'ProcessId'], { timeout: 8000 });
          pids = stdout.split(/\s+/).map((s) => parseInt(s, 10)).filter(Boolean);
        } catch {}
      }
      pids = [...new Set(pids)].filter((pid) => pid !== process.pid);
      for (const pid of pids) { try { await execFileP('taskkill', ['/F', '/T', '/PID', String(pid)], { timeout: 6000 }); } catch {} }
    } else {
      // 持有该输出文件的进程(后台 shell 把 stdout 重定向到它,运行期间一直持有句柄)→ 最精确。
      try {
        const { stdout } = await execFileP('lsof', ['-t', '--', p], { timeout: 6000 });
        pids = stdout.split(/\s+/).map((s) => parseInt(s, 10)).filter(Boolean);
      } catch {}
      pids = [...new Set(pids)].filter((pid) => pid !== process.pid);
      for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
      setTimeout(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} } }, 2000).unref();
    }
    res.json({ ok: true, located: pids.length > 0, killed: pids, via: 'process' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
