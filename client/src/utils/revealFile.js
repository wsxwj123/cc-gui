// r368: 统一「打开所在路径」前端公共工具（复用既有后端 POST /api/files/reveal）
// 严格 Fail-Closed：仅当 remoteAuth 已落定且明确为本机直连时放行。

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const POSIX_ABS_FILE_RE = /^\/(?!\/).+/;
const WIN_ABS_FILE_RE = /^[A-Za-z]:[\\/].+/;

/**
 * 判定当前访问态是否允许执行本地文件定位（Fail-Closed）。
 * 未解析、公网隧道、远程受限模式一律返回 false。
 */
export function isRevealAllowed(remoteAuth) {
  return Boolean(remoteAuth?.resolved && remoteAuth?.isLocal === true);
}

/**
 * 判定给定路径是否为可在当前本机环境下定位的绝对本地路径。
 * 拒绝空串、空白、控制字符、相对路径、UNC/协议相对路径及 URL（http(s)/data/blob 等）。
 */
export function canRevealLocalPath(filePath, remoteAuth) {
  if (!isRevealAllowed(remoteAuth)) return false;
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;
  return POSIX_ABS_FILE_RE.test(trimmed) || WIN_ABS_FILE_RE.test(trimmed);
}

/**
 * 调用既有后端 POST /api/files/reveal 在系统文件管理器中定位并选中目标文件。
 * 永不抛出未捕获异常；失败返回结构化中文错误，调用方须显式展示反馈。
 */
export async function revealFileOnDisk(filePath) {
  const target = typeof filePath === 'string' ? filePath.trim() : '';
  if (!target) {
    return {
      ok: false,
      status: 0,
      code: 'FILE_REVEAL_INVALID_PATH',
      error: '定位文件失败：目标路径无效',
    };
  }
  try {
    const res = await fetch('/api/files/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: target }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok) {
      return { ok: true };
    }
    const errText = (typeof data?.error === 'string' && data.error.trim())
      ? data.error.trim()
      : `定位文件失败（HTTP ${res.status}）`;
    return {
      ok: false,
      status: res.status,
      code: typeof data?.code === 'string' ? data.code : '',
      error: errText,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK_ERROR',
      error: '定位文件失败：网络异常',
    };
  }
}
