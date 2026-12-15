#!/usr/bin/env node
/**
 * 后台代理(`claude --bg`)的权限钩子:PermissionRequest 与 PreToolUse 两个事件共用本脚本,按 stdin 的 hook_event_name 分流。
 *
 * 由 server/routes/agents.js 派发后台代理时经 `--settings` 挂上(配置内容见 server/utils/bg-hook-settings.js),不写用户的
 * ~/.claude/settings.json。纯 node,无第三方依赖(CLI 用系统 node 直接跑本文件)。命令行参数:<端口> [等卡毫秒]。
 *
 * - PermissionRequest(「逐步确认」「规划」档):命令行原生询问时,把请求转给 GUI 的挂起式端点 /api/permissions/request,
 *   以「后台代理」权限卡出现在界面上;输出 { hookSpecificOutput: { hookEventName, decision } },
 *   decision = { behavior:'allow', updatedInput? } | { behavior:'deny', message }。没有这个钩子,代理会永久等待。
 * - PreToolUse(三档都挂,r241):「接受编辑」档原生对 rm 一族直接执行。Bash / PowerShell 命令命中执行前检查判据
 *   (perm-shared.js 的 isHookConfirmCommand,与会话「接受编辑」档同一份)时转卡;允许 → permissionDecision:'allow',
 *   拒绝 → 'deny'(原因进工具结果);没命中不输出,交给命令行原生流程。按输入里的 permission_mode 决定是否判定(派发后档位会变:
 *   规划档批准计划之后、终端接管后 Shift+Tab):逐步确认(default)、规划(plan)、不打扰(dontAsk)档不判定、不输出,命令行自己询问
 *   或拒绝;其余一律判定:接受编辑(acceptEdits)、放任(bypassPermissions)、自动(auto)、没报档或认不出的档位(见 CLI_ASKS_MODES)。
 *
 * fail-safe,任何失败都拒绝,绝不放行。两种拒绝出口:
 *   ① 说得清原因的(用户拒绝、等卡超时、连不上 GUI、非 2xx、应答读不懂):退出码 0 + JSON;
 *   ② 脚本自身出错(读不懂 stdin、不认识的事件、判定模块加载失败、未预料的异常):退出码 2 + stderr。
 *      两个事件下退出码 2 都是拦下,命令行不解析 stdout;node 或脚本不存在由钩子命令外包的 `|| exit 2` 转成同一出口。
 * 等卡从本进程启动算起(命令行给钩子的时限也从起进程算):到点先中止对 GUI 的请求(服务端按连接关闭删挂起记录并撤卡)
 * 再拒绝。命令行时限(600 秒)到了会杀掉钩子,PreToolUse 被杀时工具照常执行,所以脚本必须先到点(上限 295 秒)。
 * 判定在 Worker 线程里跑,限时 JUDGE_LIMIT_MS(r241 安全审计致命 1):判定是同步正则,若被构造的命令拖到很久,在主线程里跑会卡住
 * 整个进程,上面的计时器都触发不了,命令行 600 秒后杀钩子、工具照常执行;放进 Worker 后主线程到点按出口②(退出码 2)拦下。
 *
 * r26-H1 说明:respond 端点已加一次性 nonce 鉴权(随 WS broadcast 下发给前端,
 * 详见 server/routes/permissions.js)。本 hook 【不受影响也无需改造】:它从不调用
 * /respond —— 它的应答通道是 /request 那条被服务端挂起的 HTTP 响应本身,裁决由
 * 前端(已持有 nonce)发起,经服务端 settle 后顺这条挂起的连接送回来。
 */

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// 端口由派发方写进 hook 命令行(GUI 端口可能是 6677..6687 中的任意一个)。
const PORT = process.argv[2] || process.env.CGUI_PORT || '6677';
// 等卡时限:派发方写在第 2 个参数里(后台常驻进程起的会话不一定带上派发时的环境变量),没有时读 CGUI_HOOK_TIMEOUT_MS。
// 只许缩短,上限 295 秒(与 bg-hook-settings.js 的 BG_HOOK_WAIT_MAX_MS 相同,单测钉住两处一致)。
const WAIT_MAX_MS = 295_000;
const rawWait = Math.floor(Number(process.argv[3]) || Number(process.env.CGUI_HOOK_TIMEOUT_MS));
const TIMEOUT_MS = rawWait > 0 ? Math.min(rawWait, WAIT_MAX_MS) : WAIT_MAX_MS;
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
// 判定限时:正常判定在毫秒级(16 KB 以内的命令;更长的不跑正则,直接按需要确认),Worker 起线程与加载判定模块也在百毫秒内;超过这个时限只会是被构造的输入拖慢。
const JUDGE_LIMIT_MS = 5_000;

function emit(hookEventName, fields) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, ...fields } }));
}

// 出口②:退出码 2 + stderr。用 exitCode 而不是 exit(),stderr 写完再退出。
function fail(why) {
  try { process.stderr.write(`cc-gui 权限钩子出错(${why}),本次操作按拒绝处理。\n`); } catch {}
  process.exitCode = 2;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/** 把请求挂到 GUI 上等用户应答。返回 { allow: true, updatedInput } 或 { allow: false, reason }(reason 一定是字符串)。 */
async function askGui(body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(0, TIMEOUT_MS - (Date.now() - STARTED_AT)));
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/permissions/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    if (!r.ok) return { allow: false, reason: `cc-gui 授权端点返回 ${r.status}，本次操作按拒绝处理。` };
    let d = null;
    try { d = await r.json(); } catch (e) { if (ctl.signal.aborted) throw e; d = null; }
    if (!d || typeof d !== 'object') return { allow: false, reason: 'cc-gui 的授权响应无法解析，本次操作按拒绝处理。' };
    // updatedInput:用户在卡片里改过的工具入参,与 canUseTool 的 allow 形态一致。
    if (d.decision === 'allow') return { allow: true, updatedInput: d.updatedInput && typeof d.updatedInput === 'object' ? d.updatedInput : null };
    // 原因要进命令行的输出字段,不是字符串时命令行可能读不懂整段输出,一律换成固定文案。
    return { allow: false, reason: typeof d.reason === 'string' && d.reason ? d.reason : '用户在 cc-gui 中拒绝了该操作。' };
  } catch (e) {
    const why = ctl.signal.aborted ? `等待授权超过 ${Math.round(TIMEOUT_MS / 1000)} 秒` : `无法连接 cc-gui (${e?.message || e})`;
    return { allow: false, reason: `${why}，本次操作按拒绝处理。` };
  } finally {
    clearTimeout(timer);
  }
}

function bridgeBody(input, hookEvent) {
  return {
    toolName: input.tool_name,
    toolInput: input.tool_input || {},
    sessionId: input.session_id || null,
    cwd: input.cwd || null,
    // 卡片强制确认由服务端按 hookEvent 判,不在这里带。
    hookEvent,
    // 卡片要标出"这是后台代理的请求",否则用户会以为是当前会话发起的。
    bgAgent: true,
    ...(typeof input.tool_use_id === 'string' && input.tool_use_id ? { toolUseID: input.tool_use_id } : {}),
  };
}

async function onPermissionRequest(input) {
  // 连工具名都读不出来(形态变了)就别弹卡:那张卡会写着"Claude 想使用 unknown",用户无从判断该不该批。拒绝。
  if (!input.tool_name) {
    emit('PermissionRequest', { decision: { behavior: 'deny', message: 'cc-gui 未能解析本次授权请求（缺少工具名），按拒绝处理。' } });
    return;
  }
  const v = await askGui(bridgeBody(input, 'PermissionRequest'));
  emit('PermissionRequest', {
    decision: v.allow
      ? (v.updatedInput ? { behavior: 'allow', updatedInput: v.updatedInput } : { behavior: 'allow' })
      : { behavior: 'deny', message: v.reason },
  });
}

/**
 * 在 Worker 里跑执行前检查判据(本文件自己作 Worker 入口,见文件末尾)。返回 true / false;判定模块加载失败、判定抛错、
 * 线程起不来或提前退出、超过 JUDGE_LIMIT_MS 都抛出,由调用方按出口②拦下。到点先结束 Worker(V8 能打断卡在正则里的线程,
 * 实测 500 毫秒到点后 3 毫秒内退出);万一线程没停下,2 秒后强制以退出码 2 结束进程。
 */
function judgeInWorker(toolName, toolInput) {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(new URL(import.meta.url), { workerData: { toolName, toolInput } }); }
    catch (e) { reject(new Error(`判定线程起不来:${e?.message || e}`)); return; }
    const settle = (fn, v) => { clearTimeout(timer); worker.terminate().catch(() => {}); fn(v); };
    const timer = setTimeout(() => {
      settle(reject, new Error(`判定超过 ${JUDGE_LIMIT_MS / 1000} 秒`));
      setTimeout(() => process.exit(2), 2_000).unref();
    }, JUDGE_LIMIT_MS);
    // 判定结果由线程原样回传,这里只认布尔值;其余(字符串、数字、undefined、对象等)按判定出错处理,交 fail 以退出码 2 拦下。
    worker.once('message', (m) => {
      if (m && typeof m.error === 'string') settle(reject, new Error(m.error));
      else if (m && typeof m.needsConfirm === 'boolean') settle(resolve, m.needsConfirm);
      else {
        const v = m && Object.hasOwn(m, 'needsConfirm') ? m.needsConfirm : undefined;
        settle(reject, new Error(`判定结果不是布尔值(${v === null ? 'null' : typeof v})`));
      }
    });
    worker.once('error', (e) => settle(reject, new Error(`判定出错:${e?.message || e}`)));
    worker.once('exit', (code) => settle(reject, new Error(`判定线程提前退出(${code})`)));
  });
}

// 命令行对删除会自己询问(不打扰档是直接拒绝)的档位:PreToolUse 不判定,交给命令行;删除询问经 PermissionRequest 钩子转卡。
// 不在这里的一律判定:acceptEdits(原生对 rm 一族直接执行)、bypassPermissions 与 auto(命令行不问或交分类器)、没报档或认不出的档位。
const CLI_ASKS_MODES = new Set(['default', 'plan', 'dontAsk']);

async function onPreToolUse(input) {
  const toolName = input.tool_name;
  if (typeof toolName !== 'string' || !toolName) return fail('输入里没有工具名');
  // 只管两种命令工具,按工具名精确判断,不依赖 matcher。
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return;
  if (typeof input.permission_mode === 'string' && CLI_ASKS_MODES.has(input.permission_mode)) return;
  let needsConfirm;
  try {
    needsConfirm = await judgeInWorker(toolName, input.tool_input);
  } catch (e) {
    return fail(e?.message || String(e));
  }
  if (!needsConfirm) return;
  const v = await askGui(bridgeBody(input, 'PreToolUse'));
  emit('PreToolUse', v.allow
    ? { permissionDecision: 'allow', ...(v.updatedInput ? { updatedInput: v.updatedInput } : {}) }
    : { permissionDecision: 'deny', permissionDecisionReason: v.reason });
}

const main = async () => {
  let input = null;
  try { input = JSON.parse(await readStdin()); } catch { input = null; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('读不懂命令行传来的输入');
  if (input.hook_event_name === 'PreToolUse') return onPreToolUse(input);
  if (input.hook_event_name === 'PermissionRequest') return onPermissionRequest(input);
  return fail(`不认识的钩子事件 ${String(input.hook_event_name).slice(0, 40)}`);
};

if (isMainThread) {
  main().catch((e) => fail(`意外错误:${e?.message || e}`));
} else {
  // Worker 入口:只做判定,结果原样回传主线程(不在这里转成布尔值,由主线程把非布尔值当出错);判定抛错、结果无法传回
  // (如 Promise、函数)都经 error 事件回到主线程。
  let judge = null;
  try { ({ isHookConfirmCommand: judge } = await import('../utils/perm-shared.js')); }
  catch (e) { parentPort.postMessage({ error: `判定模块加载失败:${e?.message || e}` }); }
  if (judge) parentPort.postMessage({ needsConfirm: judge(workerData.toolName, workerData.toolInput) });
}
