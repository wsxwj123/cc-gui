// r249a 信任此工作区:界面上的入口(侧栏新建会话、首页选择工作区、添加工作区、发送被拒、输入框上方的提示行)统一走这里。
// 判定与写入都在服务端(GET / POST /api/workspace-trust);这里只负责问用户。判定接口出错时不拦界面,真正起进程时服务端仍会把关。
let opener = null;
let closer = null;
let sendWaitingForTrust = 0;
const listeners = new Set();

/** WorkspaceTrustDialog 挂载时登记弹框函数:opener(info) → Promise<boolean>(true = 用户点了「信任」且写入成功)。 */
export function registerTrustDialogOpener(fn) {
  opener = fn;
  return () => { if (opener === fn) opener = null; };
}
/** WorkspaceTrustDialog 挂载时登记取消函数:返回 'cancelled'(确有一个等待选择的信任框并已按取消关闭) / 'busy'(正在写入信任记录) / 'none'(没有弹框)。 */
export function registerTrustDialogCloser(fn) {
  closer = fn;
  return () => { if (closer === fn) closer = null; };
}
/** 发送后正等用户在信任框里选择(尚无命令行进程)时点停止:收起信任框并等同用户点了「取消」。返回 'cancelled' / 'busy' / 'none'。 */
export function cancelWorkspaceTrustPrompt() {
  if (sendWaitingForTrust <= 0) return 'none'; // 只管发送被拒后等信任的重发;其它入口打开的信任框不归停止键管
  try {
    const r = closer ? closer() : 'none';
    return r === 'cancelled' || r === 'busy' ? r : 'none';
  } catch { return 'none'; }
}
/** 信任状态变化(某个工作区刚被信任)时通知,参数为被信任的 cwd。返回取消订阅函数。 */
export function onWorkspaceTrustChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function notifyWorkspaceTrusted(cwd) {
  for (const fn of listeners) { try { fn(cwd); } catch { /* 订阅方自己的错误不影响别人 */ } }
}

/** GET 判定;路径不合法或请求失败 → null。 */
export async function fetchWorkspaceTrust(cwd) {
  if (!cwd) return null;
  try {
    const r = await fetch(`/api/workspace-trust?cwd=${encodeURIComponent(cwd)}`);
    const j = await r.json().catch(() => null);
    return r.ok && j && typeof j.trusted === 'boolean' ? j : null;
  } catch { return null; }
}

/** POST 信任;返回 { ok, status, body }。 */
export async function postWorkspaceTrust(cwd, expectRoot) {
  const r = await fetch('/api/workspace-trust', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd, expectRoot }),
  });
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body };
}

/**
 * 确认工作区已信任:已信任 → true;未信任 → 弹「信任此工作区？」框,点「信任」且写入成功 → true,取消 → false。
 * 判定接口出错(路径不合法、网络失败)→ true,不拦界面。
 */
export async function ensureWorkspaceTrusted(cwd) {
  if (!cwd) return true;
  const info = await fetchWorkspaceTrust(cwd);
  if (!info || info.trusted) return true;
  if (!opener) return false;
  const ok = await opener(info);
  if (ok) notifyWorkspaceTrusted(cwd);
  return !!ok;
}

/**
 * 发送收到 403 WORKSPACE_NOT_TRUSTED 时:弹框确认,点「信任」且写入成功 → 调 resend() 用同一请求体重发(同一 clientTurnId),
 * 返回重发的应答;其余情况(不是这种 403、resend 为 null、用户取消、读不出应答)原样返回第一次的应答,由调用方按 403 收尾。
 * 只用 clone() 偷看应答体,调用方照常对返回的应答 res.json()。
 */
export async function resendAfterWorkspaceTrust(first, cwd, resend) {
  if (!first || first.status !== 403 || typeof resend !== 'function') return first; // 不重发的(resend 为 null)不弹框
  let body = null;
  try { body = await first.clone().json(); } catch { return first; }
  if (body?.code !== 'WORKSPACE_NOT_TRUSTED') return first;
  sendWaitingForTrust += 1;
  let ok = false;
  try { ok = await ensureWorkspaceTrusted(cwd || body.trust?.directory); }
  finally { sendWaitingForTrust -= 1; }
  if (!ok) return first;
  return resend();
}
