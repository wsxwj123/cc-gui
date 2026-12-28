// r217:回退校验进程(接口 3.0.5、3.7)。
// 经开发包 query() 起一次命令行:流式输入、一条消息都不推,只带续接参数(resume + resumeSessionAt [+ resumeDropsTurn])。
// 命令行在应答 initialize 之前载入并校验会话(RESEARCH 第 2 节):初始化正常返回 = 接受;在此之前出错误结果或报错退出 = 拒绝。
// 不加载设置、不起 MCP(settingSources:[]、strictMcpConfig、mcpServers:{}),不发模型请求;工作目录、环境、命令行路径由调用方传入。
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { cliQuery } from './launch-gate.js';
// r249a:开发包会话经 cliQuery 把关(未信任工作区不起进程);保留本文件对开发包的导入,单测的开发包替身照常生效。
const query = (p) => cliQuery(p, sdkQuery);
import { cleanChildEnv } from '../utils/child-env.js';
import { isSessionIdShape } from './session-reader.js';
import { isRefId } from '../utils/message-anchor.js';

const EXIT_WAIT_MS = 3000;          // 接受后结束输入,最多等这么久退出,超时中止
const STDERR_TAIL_MAX = 4000;       // 标准错误只留尾部
const ERROR_TEXT_MAX = 2000;
// 开发包在命令行给出错误结果时抛出的异常文案前缀;万一结果消息没收到,从这里取回 errors[0]
const SDK_ERROR_RESULT_PREFIX = 'Claude Code returned an error result: ';
// 校验进程不加载设置文件(见下面 settingSources 的说明),用户在设置里关掉的非必要联网对它不生效;cleanChildEnv 又剥掉了
// 进程环境里的 CLAUDE_CODE_* 与 DISABLE_AUTOUPDATER。校验只需要读会话记录,这里另加这四项关掉遥测、错误上报、自动更新等联网。
// r228:文件还原的续接进程(native-file-rewind.js)同样不加载设置,共用这四项。
export const PROBE_QUIET_ENV = Object.freeze({
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
});

const settleWithin = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  Promise.resolve(promise).then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
});

/**
 * 起校验进程(返回 Promise)。→ { accepted:true } 或 { accepted:false, resultErrors, errorText, stderrTail, timedOut }。
 * 参数不合格(会话编号、回退点、要丢弃的提问编号)直接拒绝 Promise(TypeError),不起进程。
 * signal(可省):调用方放弃时中止进程,结论为拒绝并另带 aborted:true;调用前已中止则不起进程。
 */
export async function runRewindProbe({ sessionId, cwd, env, claudePath, forkAtUuid, dropsTurnUuid = null, signal = null, timeoutMs = 20000 } = {}) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) throw new TypeError('runRewindProbe:sessionId 不合格');
  if (!isRefId(forkAtUuid)) throw new TypeError('runRewindProbe:forkAtUuid 不合格');
  if (dropsTurnUuid !== null && dropsTurnUuid !== undefined && !isRefId(dropsTurnUuid)) throw new TypeError('runRewindProbe:dropsTurnUuid 不合格');

  const abort = new AbortController();
  let endInput;
  const inputEnded = new Promise((resolve) => { endInput = resolve; });
  // 流式输入但不推任何消息:结束输入 = 生成器返回,开发包随之关闭命令行的标准输入
  async function* noMessages() { await inputEnded; }
  let stderrTail = '';
  const options = {
    resume: sessionId,
    resumeSessionAt: forkAtUuid,
    ...(dropsTurnUuid ? { resumeDropsTurn: dropsTurnUuid } : {}),
    ...(cwd ? { cwd } : {}),
    env: { ...(env || cleanChildEnv({ workspaceCwd: cwd })), ...PROBE_QUIET_ENV }, // 复制一份再加,不改调用方传入的对象
    ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}),
    // 有意不加载任何设置文件:不触发用户的钩子、插件与 MCP(校验进程只为让命令行载入并校验会话);代价是设置里的
    // 联网开关不生效,由上面的 PROBE_QUIET_ENV 补上。
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    abortController: abort,
    stderr: (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-STDERR_TAIL_MAX); },
  };

  const resultErrors = [];
  const errorTexts = [];
  const noteError = (err) => {
    const text = String(err?.message || err || '');
    if (text && !errorTexts.includes(text)) errorTexts.push(text);
  };
  const rejected = (timedOut) => {
    // 结果消息没收到、但开发包抛出的文案里带着它时,取回 errors[0](两者来自同一行输出,先后顺序不由我们定)
    if (!resultErrors.length) {
      for (const text of errorTexts) {
        const at = text.indexOf(SDK_ERROR_RESULT_PREFIX);
        if (at >= 0) { resultErrors.push(text.slice(at + SDK_ERROR_RESULT_PREFIX.length)); break; }
      }
    }
    return { accepted: false, resultErrors, errorText: errorTexts.join('\n').slice(0, ERROR_TEXT_MAX), stderrTail, timedOut };
  };
  if (signal?.aborted) return { ...rejected(false), aborted: true };

  let q;
  try {
    q = query({ prompt: noMessages(), options });
  } catch (err) {
    noteError(err);
    return rejected(false);
  }

  let decide;
  const decided = new Promise((resolve) => { decide = resolve; });
  let pumpDone = false;
  const pump = (async () => {
    try {
      for await (const m of q) {
        if (m?.type === 'result' && m.is_error === true) {
          const errs = Array.isArray(m.errors) ? m.errors.filter((e) => typeof e === 'string') : [];
          if (errs.length) resultErrors.push(...errs);
          else if (typeof m.result === 'string' && m.result) resultErrors.push(m.result);
          decide('rejected');
        }
      }
      decide('exited');
    } catch (err) {
      noteError(err);
      decide('rejected');
    } finally {
      pumpDone = true;
    }
  })();
  const init = typeof q.initializationResult === 'function'
    ? Promise.resolve().then(() => q.initializationResult())
    : Promise.reject(new Error('initializationResult 不可用'));
  init.then(() => decide('accepted'), (err) => { noteError(err); decide('rejected'); });
  const timer = setTimeout(() => decide('timeout'), timeoutMs);
  const onCallerAbort = () => decide('aborted');
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  const verdict = await decided;
  clearTimeout(timer);
  signal?.removeEventListener('abort', onCallerAbort);
  endInput();
  if (verdict === 'timeout' || verdict === 'aborted') {
    abort.abort();
    await settleWithin(pump, EXIT_WAIT_MS);
    return verdict === 'timeout' ? rejected(true) : { ...rejected(false), aborted: true };
  }
  // 结束输入后等它自己退出(拒绝时命令行本来就会退出;接受时退出前追加两行无编号记录),超时中止
  await settleWithin(Promise.allSettled([pump, init]), EXIT_WAIT_MS);
  if (!pumpDone) {
    abort.abort();
    await settleWithin(pump, EXIT_WAIT_MS);
  }
  return verdict === 'accepted' ? { accepted: true } : rejected(false);
}

// ── 校验进程限流(r217 安全审计)──────────────────────────────────────────────────────────────
// 每次校验都起一个完整的命令行进程(最长约 26 秒:20 秒没结论中止,接受后再等最多两个 3 秒退出)。不限流时反复请求能同时堆起
// 几十个命令行进程。闸门的规则:
// - 合并:同一合并键(调用方给,含会话、回退点、要丢弃的提问、会话文件版本)的在途校验只起一个进程,后来的请求等同一个结果;
// - 上限:全局同时在跑的校验进程最多 max 个,从起进程到它退出都占名额;
// - 没有名额:waitMs 不大于 0 → 立即 { busy:true };否则排队(先到先得)等名额,到点仍没有 → { busy:true };
// - 断开:带 signal 的请求中止时立即得到 { detached:true };等这个结果的请求全都走了才中止进程,合并键同时让出(之后同参的另起)。
export const PROBE_RUNNING_MAX = 2;
const PROBE_BUSY = Object.freeze({ accepted: false, busy: true });
const PROBE_DETACHED = Object.freeze({ accepted: false, detached: true });

/**
 * 建一个校验闸门。run(args) 起一次校验(默认 runRewindProbe),args 另带闸门的中止信号 signal。
 * → { probe(key, args, { signal, waitMs }) → Promise<run 的结果 | { busy:true } | { detached:true }>, runningCount() }
 * run 抛错时,等同一个结果的请求都收到这个拒绝。
 */
export function createProbeGate({ run = runRewindProbe, max = PROBE_RUNNING_MAX } = {}) {
  let running = 0;
  const queue = [];          // 排队等名额的 grant(granted) 回调,先到先得
  const flights = new Map(); // 合并键 → { key, waiters, abort, promise }

  // 名额直接交给排队的下一个(running 不变),同一时刻新来的请求插不了队
  const release = () => {
    const next = queue.shift();
    if (next) next(true); else running -= 1;
  };
  const acquire = (waitMs) => {
    if (running < max) { running += 1; return true; }
    if (!(waitMs > 0)) return false;
    return new Promise((resolve) => {
      const grant = (granted) => { clearTimeout(timer); resolve(granted); };
      const timer = setTimeout(() => {
        const at = queue.indexOf(grant);
        if (at >= 0) queue.splice(at, 1);
        resolve(false);
      }, waitMs);
      queue.push(grant);
    });
  };
  const leave = (flight) => {
    flight.waiters -= 1;
    if (flight.waiters > 0) return;
    if (flights.get(flight.key) === flight) flights.delete(flight.key);
    flight.abort.abort();
  };
  const start = (key, args, waitMs) => {
    const flight = { key, waiters: 0, abort: new AbortController(), promise: null };
    flight.promise = (async () => {
      if (!(await acquire(waitMs))) return PROBE_BUSY;
      try {
        if (flight.abort.signal.aborted) return PROBE_DETACHED; // 排队期间等待的请求全走了:不起进程
        return await run({ ...args, signal: flight.abort.signal });
      } finally {
        release();
      }
    })().finally(() => { if (flights.get(key) === flight) flights.delete(key); });
    flight.promise.catch(() => {}); // 等待的请求都已走开时,run 抛错不成为未处理的拒绝
    flights.set(key, flight);
    return flight;
  };

  function probe(key, args, { signal = null, waitMs = 0 } = {}) {
    if (signal?.aborted) return Promise.resolve(PROBE_DETACHED);
    let flight = flights.get(key);
    if (!flight) {
      if (!(waitMs > 0) && running >= max) return Promise.resolve(PROBE_BUSY);
      flight = start(key, args, waitMs);
    }
    flight.waiters += 1;
    if (!signal) return flight.promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => { leave(flight); resolve(PROBE_DETACHED); };
      signal.addEventListener('abort', onAbort, { once: true });
      flight.promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  }

  return { probe, runningCount: () => running };
}
