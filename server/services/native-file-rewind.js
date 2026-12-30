// r228(方案 1.2、接口 3.2.1):整轮文件还原的续接进程执行者,以及两种执行者(常驻进程、续接进程)共用的结果形态。
// 本会话没有可用的常驻进程时,起一个续接进程调用开发包 rewindFiles。形态照抄 r217 校验进程(rewind-probe.js):流式输入、
// 一条消息都不推,resume + enableFileCheckpointing,不加载设置、不起 MCP(settingSources:[]、strictMcpConfig、mcpServers:{}),
// 环境 = cleanChildEnv() + 四个静默变量(PROBE_QUIET_ENV),工作目录由调用方给(会话工作目录:第一条带 cwd 的记录,cwdFromHead)。
// 从起进程到拿到结果整体限时 10 秒;拿到结果后结束输入,3 秒不退出则中止。全局同时在跑的续接进程最多 2 个,从起进程到它退出都占
// 名额;没有名额不排队、不起进程(调用方回 503)。执行者的选择、清单哈希比对与错误码由接口层定,这里只给执行结果。
//
// 执行结果(两种执行者相同;rewind 一类调用不抛错,参数不合格除外):
//   { ok:true, result:{ canRewind, error?, filesChanged:[], insertions, deletions, skippedLinks } }
//     命令行对「没有备份」的两种原文(方案 1.10),不论来自预演的返回还是真还原抛出的异常,都归成 canRewind:false。
//   { ok:false, kind:'failed', reason, error, partial, detail }
//     reason:'timeout' 超时 | 'aborted' 调用方中止 | 'exited' 进程没给结果就退出 | 'cli-error' 命令行报错 | 'spawn' 进程没起来;
//     error 是中文短句;partial:真还原请求已发出却没拿到结果(超时、中止、退出、报错)为 true,预演恒为 false;
//     detail 是原文尾部(只进日志,不回给页面)。
//   { ok:false, kind:'running' }:只有常驻进程会给(真还原时本会话有进程不空闲,chat.js 的 rewindFilesOnLiveSlot)。
//   { busy:true }:只有续接进程会给(名额满,withSideRewind 不调 work)。
import path from 'node:path';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { cliQuery } from './launch-gate.js';
// r249a:开发包会话经 cliQuery 把关(未信任工作区不起进程);保留本文件对开发包的导入,单测的开发包替身照常生效。
const query = (p) => cliQuery(p, sdkQuery);
import { cleanChildEnv } from '../utils/child-env.js';
import { isSessionIdShape } from './session-reader.js';
import { isRefId } from '../utils/message-anchor.js';
import { PROBE_QUIET_ENV } from './rewind-probe.js';
import { processAlive } from './cli-session-registry.js';

export const SIDE_REWIND_MAX = 2;
export const SIDE_REWIND_TIMEOUT_MS = 10 * 1000;
const EXIT_WAIT_MS = 3000;
const STDERR_TAIL_MAX = 4000;
const DETAIL_MAX = 500;

// 命令行对「这一轮没有文件备份」的两种说法:不读设置的续接进程与常驻进程在设置里关了快照时说法不同,CC-GUI 区分不出(E12)。
export const CHECKPOINT_MISSING_TEXTS = Object.freeze(['No file checkpoint found for this message.', 'File rewinding is not enabled.']);
export function isCheckpointMissingText(text) {
  const t = String(text ?? '');
  return CHECKPOINT_MISSING_TEXTS.some((s) => t.includes(s));
}

const countOf = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** 开发包 rewindFiles 的返回 → 统一形态(缺的数按 0,清单只留非空字符串;不是对象按 canRewind:false)。 */
export function normalizeRewindResult(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    canRewind: r.canRewind === true,
    ...(typeof r.error === 'string' && r.error ? { error: r.error } : {}),
    filesChanged: Array.isArray(r.filesChanged) ? r.filesChanged.filter((f) => typeof f === 'string' && f) : [],
    insertions: countOf(r.insertions),
    deletions: countOf(r.deletions),
    skippedLinks: countOf(r.skippedLinks),
  };
}

const REASON_TEXT = Object.freeze({
  aborted: '操作已取消',
  exited: '命令行进程没有给出结果就退出了',
  'cli-error': '命令行报错',
  spawn: '命令行进程没有启动',
});

/** 失败结果。timeoutMs 只在 reason 为 'timeout' 时用来写句子。 */
export function rewindFailure(reason, { partial = false, detail = '', timeoutMs = SIDE_REWIND_TIMEOUT_MS } = {}) {
  const error = reason === 'timeout'
    ? `命令行 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有完成`
    : (REASON_TEXT[reason] || REASON_TEXT['cli-error']);
  return { ok: false, kind: 'failed', reason, error, partial: partial === true, detail: String(detail || '').slice(-DETAIL_MAX) };
}

/**
 * 控制请求被拒(开发包把命令行的错误文案作为异常抛出)→ 执行结果。「没有备份」的两种原文 → canRewind:false(真还原时命令行
 * 以异常报出,接口层与预演同样归为没有备份);其余 → 命令行报错,真还原时 partial:true(请求已发出,工作区可能已部分还原)。
 */
export function outcomeOfRejection(err, dryRun) {
  const text = String(err?.message || err || '');
  if (isCheckpointMissingText(text)) return { ok: true, result: normalizeRewindResult({ canRewind: false, error: text }) };
  return rewindFailure('cli-error', { partial: dryRun !== true, detail: text });
}

// ── 续接进程 ─────────────────────────────────────────────────────────────────────────────────────
let sideRunning = 0;
/** 正在占名额的续接进程个数(单测与诊断用)。 */
export const sideRewindRunningCount = () => sideRunning;

// r268 (R228-3): 按小写 sessionId 追踪在跑的续接进程终止句柄，删会话前可主动中止并等它们完全退出。
const activeSideRewinds = new Map(); // sessionId(小写) -> Set<(reason: string) => Promise<void>>

/** r363 M2: 查询指定会话是否存在正在运行的续接进程。 */
export function hasActiveSideRewindsForSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const set = activeSideRewinds.get(sessionId.toLowerCase());
  return Boolean(set && set.size > 0);
}

/** 中止指定会话下全部正在运行的续接进程，并等待它们退出。 */
export async function abortSideRewindsForSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const set = activeSideRewinds.get(sessionId.toLowerCase());
  if (!set || set.size === 0) return;
  const handles = [...set];
  await Promise.allSettled(handles.map((terminate) => Promise.resolve().then(() => terminate('aborted'))));
}

const settleWithin = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  Promise.resolve(promise).then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
});

/**
 * 占一个续接进程名额,起一个续接进程,把 rewind(messageUuid, { dryRun }) 交给 work(rewind);work 结束(含抛错)后结束输入,最多等
 * 3 秒退出,不退就中止并再等最多 3 秒,然后还名额。→ 名额满:{ busy:true }(不起进程、不调 work);否则 work 的返回值(work 抛错照抛)。
 * 同一个进程上可以先预演、再真还原(接口 3.2.1「在同一执行者上先预演」)。从起进程起整体限时 timeoutMs:到点或 signal 中止时先中止
 * 进程并等它退出,在途与之后的 rewind 才返回失败 —— 调用方拿到 timeout / aborted 时执行者已经终止,可以直接放会话锁。
 * 参数不合格(会话编号、工作目录不是绝对路径、work 不是函数)抛 TypeError,不起进程;rewind 的参数不合格同样抛 TypeError。
 */
export async function withSideRewind({ sessionId, cwd, env = null, claudePath = null, signal = null, timeoutMs = SIDE_REWIND_TIMEOUT_MS } = {}, work) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) throw new TypeError('withSideRewind:sessionId 不合格');
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new TypeError('withSideRewind:cwd 必须是绝对路径');
  if (typeof work !== 'function') throw new TypeError('withSideRewind:work 必须是函数');
  if (sideRunning >= SIDE_REWIND_MAX) return { busy: true };
  sideRunning += 1;
  try {
    return await runSideProcess({ sessionId, cwd, env, claudePath, signal, timeoutMs }, work);
  } finally {
    sideRunning -= 1;
  }
}

async function runSideProcess({ sessionId, cwd, env, claudePath, signal, timeoutMs }, work) {
  const abort = new AbortController();
  let endInput;
  const inputEnded = new Promise((resolve) => { endInput = resolve; });
  // 流式输入但不推任何消息:结束输入 = 生成器返回,开发包随之关闭命令行的标准输入
  async function* noMessages() { await inputEnded; }
  let stderrTail = '';
  let childPid = null;
  const errorTexts = [];
  const noteError = (text) => { const t = String(text || ''); if (t && !errorTexts.includes(t)) errorTexts.push(t); };
  const detailNow = () => [...errorTexts, stderrTail].filter(Boolean).join('\n');
  const options = {
    resume: sessionId,
    enableFileCheckpointing: true,
    cwd,
    env: { ...(env || cleanChildEnv({ workspaceCwd: cwd })), ...PROBE_QUIET_ENV }, // 复制一份再加,不改调用方传入的对象
    ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}),
    // 有意不加载任何设置文件:不触发用户的钩子、插件与 MCP。续接进程只调用 rewindFiles,不发模型请求(E1:环境里没有鉴权变量也成功)。
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    abortController: abort,
    stderr: (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-STDERR_TAIL_MAX); },
    // 记下命令行的进程号:中止时开发包先结束消息迭代、子进程稍后才退出,「等它退出」按进程号确认(chat.js 同样用这个选项)
    onProcessSpawned: (pid) => { if (Number.isSafeInteger(pid) && pid > 0) childPid = pid; },
  };

  let stopReason = signal?.aborted ? 'aborted' : null; // 'timeout' | 'aborted':置上之后在途与之后的 rewind 都按它失败
  let q = null;
  let spawnError = '';
  if (!stopReason) {
    try { q = query({ prompt: noMessages(), options }); } catch (err) { spawnError = String(err?.message || err || ''); }
  }
  let pumpEnded = !q;
  let markExited;
  const exited = new Promise((resolve) => { markExited = resolve; });
  const pump = q ? (async () => {
    try {
      for await (const m of q) {
        if (m?.type === 'result' && m.is_error === true) {
          for (const e of (Array.isArray(m.errors) ? m.errors : [])) if (typeof e === 'string') noteError(e);
        }
      }
    } catch (err) {
      noteError(err?.message || err);
    } finally {
      pumpEnded = true;
      markExited();
    }
  })() : Promise.resolve();
  if (!q) markExited();
  const stillRunning = () => (childPid ? processAlive(childPid) : !pumpEnded);
  // 等进程退出:先等消息泵结束,再按进程号确认,合计最多 ms
  const waitExit = async (ms) => {
    const until = Date.now() + ms;
    await settleWithin(pump, ms);
    while (stillRunning() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
  };

  // 终止(超时或调用方中止):结束输入、中止进程、等它退出(最多 3 秒);幂等。stopped 在这些都做完之后兑现。
  let terminating = null;
  let markStopped;
  const stopped = new Promise((resolve) => { markStopped = resolve; });
  const terminate = (reason) => {
    if (!stopReason) stopReason = reason;
    if (!terminating) {
      terminating = (async () => { endInput(); abort.abort(); await waitExit(EXIT_WAIT_MS); markStopped(); })();
    }
    return terminating;
  };
  const stopFailure = (sent, dryRun) => rewindFailure(stopReason, { partial: sent && !dryRun, timeoutMs, detail: detailNow() });
  const timer = setTimeout(() => { terminate('timeout'); }, timeoutMs);
  const onAbort = () => { terminate('aborted'); };
  signal?.addEventListener('abort', onAbort, { once: true });

  const sessionKey = sessionId.toLowerCase();
  let activeSet = activeSideRewinds.get(sessionKey);
  if (!activeSet) {
    activeSet = new Set();
    activeSideRewinds.set(sessionKey, activeSet);
  }
  activeSet.add(terminate);

  const rewind = async (messageUuid, { dryRun } = {}) => {
    if (!isRefId(messageUuid)) throw new TypeError('rewind:messageUuid 不合格');
    if (typeof dryRun !== 'boolean') throw new TypeError('rewind:dryRun 必须是布尔值');
    if (stopReason) {
      if (terminating) await terminating;
      return stopFailure(false, dryRun);
    }
    if (!q) return rewindFailure('spawn', { detail: spawnError });
    if (pumpEnded) return rewindFailure('exited', { detail: detailNow() });
    let request;
    try { request = Promise.resolve(q.rewindFiles(messageUuid, { dryRun })); } catch (err) { request = Promise.reject(err); }
    request.catch(() => {}); // 先被超时 / 退出抢先时,之后的拒绝不成为未处理的拒绝
    const v = await Promise.race([
      request.then((value) => ({ value }), (err) => ({ err })),
      exited.then(() => ({ exited: true })),
      stopped.then(() => ({ stopped: true })),
    ]);
    if ('value' in v) return { ok: true, result: normalizeRewindResult(v.value) };
    // 中止进程时开发包会先拒掉在途请求、消息泵随之结束:只要终止原因已置上,一律等进程终止后按它报
    if (stopReason) {
      await terminating;
      return stopFailure(true, dryRun);
    }
    if (v.err) return outcomeOfRejection(v.err, dryRun);
    return rewindFailure('exited', { partial: !dryRun, detail: detailNow() });
  };

  try {
    return await work(rewind);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    try {
      if (terminating) {
        await terminating;
      } else if (q) {
        // 拿到结果后结束输入,等它自己退出(退出前追加两行无编号记录,E6);3 秒不退出则中止
        endInput();
        await waitExit(EXIT_WAIT_MS);
        if (stillRunning()) {
          abort.abort();
          await waitExit(EXIT_WAIT_MS);
        }
      }
    } finally {
      activeSet.delete(terminate);
      if (activeSet.size === 0) activeSideRewinds.delete(sessionKey);
    }
  }
}
