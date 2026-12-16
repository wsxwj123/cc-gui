// r249a 信任此工作区:界面上的入口(侧栏新建会话、首页选择工作区、添加工作区、发送被拒、输入框上方的提示行)统一走这里。
// 判定与写入都在服务端(GET / POST /api/workspace-trust);这里只负责问用户。判定接口出错时不拦界面,真正起进程时服务端仍会把关。
let opener = null;
const listeners = new Set();

/** WorkspaceTrustDialog 挂载时登记弹框函数:opener(info) → Promise<boolean>(true = 用户点了「信任」且写入成功)。 */
export function registerTrustDialogOpener(fn) {
  opener = fn;
  return () => { if (opener === fn) opener = null; };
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
