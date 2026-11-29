// r217:回退校验进程(接口 3.0.5、3.7)。
// 经开发包 query() 起一次命令行:流式输入、一条消息都不推,只带续接参数(resume + resumeSessionAt [+ resumeDropsTurn])。
// 命令行在应答 initialize 之前载入并校验会话(RESEARCH 第 2 节):初始化正常返回 = 接受;在此之前出错误结果或报错退出 = 拒绝。
// 不加载设置、不起 MCP(settingSources:[]、strictMcpConfig、mcpServers:{}),不发模型请求;工作目录、环境、命令行路径由调用方传入。
import { query } from '@anthropic-ai/claude-agent-sdk';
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
const PROBE_QUIET_ENV = Object.freeze({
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
 */
export async function runRewindProbe({ sessionId, cwd, env, claudePath, forkAtUuid, dropsTurnUuid = null, timeoutMs = 20000 } = {}) {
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
    env: { ...(env || cleanChildEnv()), ...PROBE_QUIET_ENV }, // 复制一份再加,不改调用方传入的对象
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

  let q;
  try {
    q = query({ prompt: noMessages(), options });
  } catch (err) {
    noteError(err);
    return rejected(false);
  }

  let signal;
  const decided = new Promise((resolve) => { signal = resolve; });
  let pumpDone = false;
  const pump = (async () => {
    try {
      for await (const m of q) {
        if (m?.type === 'result' && m.is_error === true) {
          const errs = Array.isArray(m.errors) ? m.errors.filter((e) => typeof e === 'string') : [];
          if (errs.length) resultErrors.push(...errs);
          else if (typeof m.result === 'string' && m.result) resultErrors.push(m.result);
          signal('rejected');
        }
      }
      signal('exited');
    } catch (err) {
      noteError(err);
      signal('rejected');
    } finally {
      pumpDone = true;
    }
  })();
  const init = typeof q.initializationResult === 'function'
    ? Promise.resolve().then(() => q.initializationResult())
    : Promise.reject(new Error('initializationResult 不可用'));
  init.then(() => signal('accepted'), (err) => { noteError(err); signal('rejected'); });
  const timer = setTimeout(() => signal('timeout'), timeoutMs);

  const verdict = await decided;
  clearTimeout(timer);
  endInput();
  if (verdict === 'timeout') {
    abort.abort();
    await settleWithin(pump, EXIT_WAIT_MS);
    return rejected(true);
  }
  // 结束输入后等它自己退出(拒绝时命令行本来就会退出;接受时退出前追加两行无编号记录),超时中止
  await settleWithin(Promise.allSettled([pump, init]), EXIT_WAIT_MS);
  if (!pumpDone) {
    abort.abort();
    await settleWithin(pump, EXIT_WAIT_MS);
  }
  return verdict === 'accepted' ? { accepted: true } : rejected(false);
}
