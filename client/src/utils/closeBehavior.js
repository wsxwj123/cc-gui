// r335b: 关闭窗口行为设置纯逻辑、平台说明文案与桌面完全退出封装。
// 不静态 import @tauri-apps/*，确保 Node 单测可直接导入验证纯逻辑。

export const VALID_CLOSE_BEHAVIORS = Object.freeze(['ask', 'minimize', 'quit']);

export const CLOSE_BEHAVIOR_OPTIONS = Object.freeze([
  ['ask', '每次询问'],
  ['minimize', '最小化到托盘'],
  ['quit', '完全退出'],
]);

export function isValidCloseBehavior(value) {
  return typeof value === 'string' && VALID_CLOSE_BEHAVIORS.includes(value);
}

export function isTauriDesktop() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isMacPlatform(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const raw = String(nav.platform || nav.userAgent || '');
  return /Mac/i.test(raw);
}

export function getCloseBehaviorHint(isMac) {
  if (isMac) {
    return '选择「最小化到托盘」后，关闭窗口会隐藏到后台并常驻顶部菜单栏图标，可点击顶部菜单栏图标或 Dock 图标恢复窗口，也可通过顶部菜单栏菜单或 ⌘Q 完全退出；「完全退出」会结束后台服务及其全部子进程。';
  }
  return '选择「最小化到托盘」后，关闭窗口会隐藏到系统托盘（Windows 下任务栏右键「关闭窗口」与点击关闭按钮等效），可点击系统托盘图标恢复窗口，或右键系统托盘图标选择「完全退出 CC-GUI」；「完全退出」会结束后台服务及其全部子进程。';
}

export async function fetchCloseBehavior(fetchImpl = fetch) {
  const res = await fetchImpl('/api/prefs/close-behavior', { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`读取关闭窗口行为失败（HTTP ${res.status}）`);
  }
  const data = await res.json();
  return isValidCloseBehavior(data?.behavior) ? data.behavior : 'ask';
}

export async function saveCloseBehavior(behavior, fetchImpl = fetch) {
  if (!isValidCloseBehavior(behavior)) {
    throw new Error('关闭窗口行为必须为 ask、minimize 或 quit');
  }
  const res = await fetchImpl('/api/prefs/close-behavior', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ behavior }),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const msg = typeof body?.error === 'string' && body.error.trim()
      ? body.error.trim()
      : `保存失败（HTTP ${res.status}）`;
    const err = new Error(msg);
    err.status = res.status;
    if (body?.code) err.code = body.code;
    throw err;
  }
  return isValidCloseBehavior(body?.behavior) ? body.behavior : behavior;
}

export async function invokeQuitApp({ isTauriImpl = isTauriDesktop, invokeImpl } = {}) {
  if (!isTauriImpl()) {
    throw new Error('仅桌面客户端支持完全退出应用');
  }
  if (typeof invokeImpl === 'function') {
    await invokeImpl('quit_app');
    return;
  }
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('quit_app');
}
