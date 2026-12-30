// r368: 统一「打开所在路径」前端公共工具（复用既有后端 POST /api/files/reveal）
// 严格 Fail-Closed：仅当 remoteAuth 已落定且明确为本机直连时放行。

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
// POSIX 绝对路径：拒绝协议相对/UNC 双斜杠 // 与混合斜杠 /\ 网络路径
const POSIX_ABS_FILE_RE = /^\/(?![/\\]).+/;
// Windows 常规盘符绝对路径（C:\foo 或 C:/foo）
const WIN_ABS_FILE_RE = /^[A-Za-z]:[\\/].+/;
// Windows 本地长路径盘符前缀（\\?\C:\foo 或 \\?\C:/foo），严拒 \\?\UNC\、\\.\、\\?\Volume{
const WIN_LONG_LOCAL_FILE_RE = /^\\\\\?\\[A-Za-z]:[\\/].+/;
// 临时上传附件副本目录（后端 /api/files/reveal 拒 allowUploadDir，避免展示必返 403 的入口）
const TEMP_UPLOAD_ATTACHMENT_RE = /[/\\]cgui-attachments[/\\]/i;

/**
 * 判定当前访问态是否允许执行本地文件定位（Fail-Closed）。
 * 未解析、公网隧道、远程受限模式一律返回 false。
 */
export function isRevealAllowed(remoteAuth) {
  return Boolean(remoteAuth?.resolved && remoteAuth?.isLocal === true);
}

/**
 * 判定路径是否位于临时上传附件副本目录（cgui-attachments，跨平台大小写不敏感）。
 */
export function isTempUploadAttachmentPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  return TEMP_UPLOAD_ATTACHMENT_RE.test(filePath);
}

/**
 * 判定给定路径是否为可在当前本机环境下定位的绝对本地路径。
 * 拒绝空串、空白、控制字符、相对路径、UNC/混合斜杠/设备路径、URL（http(s)/data/blob 等）；
 * 默认同时屏蔽 cgui-attachments 临时上传目录（除非显式传 allowTempUpload: true）。
 */
export function canRevealLocalPath(filePath, remoteAuth, { allowTempUpload = false } = {}) {
  if (!isRevealAllowed(remoteAuth)) return false;
  if (typeof filePath !== 'string') return false;
  if (!filePath.trim() || CONTROL_CHAR_RE.test(filePath)) return false;
  if (!allowTempUpload && isTempUploadAttachmentPath(filePath)) return false;
  return (
    POSIX_ABS_FILE_RE.test(filePath)
    || WIN_ABS_FILE_RE.test(filePath)
    || WIN_LONG_LOCAL_FILE_RE.test(filePath)
  );
}

/**
 * 调用既有后端 POST /api/files/reveal 在系统文件管理器中定位并选中目标文件。
 * 仅判空时 trim，实际发送保留原始路径字符串（保护 macOS/Linux 合法末尾空格文件名）。
 * 永不抛出未捕获异常；失败返回结构化中文错误，调用方须显式展示反馈。
 */
export async function revealFileOnDisk(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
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
      body: JSON.stringify({ path: filePath }),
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
