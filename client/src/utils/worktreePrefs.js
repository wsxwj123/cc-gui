// r352 M10: 独立分支（Git Worktree）前端偏好与同源校验（4 项均 100% 真实生效）
// 校验规则与后端 server/services/worktree-ops.js 的 WORKTREE_NAME_RE / isValidWorktreeName 完全同源。

export const WT_DEFAULT_MODE_KEY = 'cgui-wt-default-mode';
export const WT_NAME_PREFIX_KEY = 'cgui-wt-name-prefix';
export const WT_AUTO_ARCHIVE_KEY = 'cgui-wt-auto-archive';
export const WT_SHOW_PROJECTS_KEY = 'cgui-show-worktree-projects';

export const WT_PREFS_EVENT = 'cgui:worktree-prefs-changed';
export const WT_VISIBILITY_EVENT = 'cgui:worktree-visibility';

export const WORKTREE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const WORKTREE_PREFIX_MAX_LEN = 32;

const WINDOWS_RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/**
 * 校验用户配置的自动分支前缀（允许留空）。
 * 规则与后端 isValidWorktreeName 同源：
 * - 首字符必为 [A-Za-z0-9]（禁前导 - 或 .）
 * - 字符集仅允许 [A-Za-z0-9._-]（不含 / 与空白）
 * - 长度 <= 32（确保拼接短后缀总长 <= 64）
 * - 禁止连续 ..、尾点 .、.lock 结尾及 Windows 保留设备名含点后缀
 */
export function validateWorktreePrefix(raw) {
  if (raw == null || raw === '') {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: '前缀必须为文本。' };
  }
  if (raw !== raw.trim()) {
    return { ok: false, error: '前缀不能包含首尾空格。' };
  }
  if (raw.includes('/') || raw.includes('\\')) {
    return { ok: false, error: '前缀不能包含斜杠（/ 或 \\），请写如 feat 或 fix-。' };
  }
  if (raw.length > WORKTREE_PREFIX_MAX_LEN) {
    return { ok: false, error: `前缀最多 ${WORKTREE_PREFIX_MAX_LEN} 个字符。` };
  }
  if (/^[-.]/.test(raw)) {
    return { ok: false, error: '前缀须以字母或数字开头，不能以 - 或 . 开头。' };
  }
  if (!WORKTREE_NAME_RE.test(raw)) {
    return { ok: false, error: '前缀仅允许字母、数字、点（.）、下划线（_）与连字符（-）。' };
  }
  if (raw.includes('..')) {
    return { ok: false, error: '前缀不能包含连续的 .. 。' };
  }
  if (raw.endsWith('.')) {
    return { ok: false, error: '前缀不能以点（.）结尾。' };
  }
  if (/\.lock$/i.test(raw)) {
    return { ok: false, error: '前缀不能以 .lock 结尾。' };
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(raw)) {
    return { ok: false, error: '前缀不能使用 Windows 保留设备名（如 CON、NUL、COM1 等）。' };
  }
  return { ok: true, value: raw };
}

/**
 * 校验单个完整独立分支 / Worktree 名称（与后端 isValidWorktreeName 同源）。
 */
export function isValidWorktreeNameClient(name) {
  if (typeof name !== 'string' || !WORKTREE_NAME_RE.test(name)) return false;
  if (name.includes('..')) return false;
  if (name.endsWith('.')) return false;
  if (/\.lock$/i.test(name)) return false;
  if (WINDOWS_RESERVED_DEVICE_RE.test(name)) return false;
  return true;
}

/**
 * 按前缀生成冲突安全且严格满足后端校验（总长 <= 64）的独立分支名。
 * 前缀为空或非法时返回 ''（交由后端默认命名）。
 */
export function buildAutoWorktreeName(prefix, now = new Date(), randHex = null) {
  const checked = validateWorktreePrefix(prefix);
  if (!checked.ok || !checked.value) return '';
  const base = checked.value;
  const sep = /[-_]$/.test(base) ? '' : '-';
  const pad2 = (n) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const mo = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  let suffixHex = typeof randHex === 'string' && /^[0-9a-f]{4}$/i.test(randHex) ? randHex.toLowerCase() : '';
  if (!suffixHex) {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint8Array(2);
      crypto.getRandomValues(buf);
      suffixHex = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      suffixHex = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
    }
  }
  const stamp = `${y}${mo}${d}-${hh}${mm}${ss}-${suffixHex}`; // 20 chars
  const maxPrefixBody = Math.max(1, 64 - sep.length - stamp.length);
  const trimmedBase = base.slice(0, maxPrefixBody);
  const candidate = `${trimmedBase}${sep}${stamp}`;
  return isValidWorktreeNameClient(candidate) ? candidate : '';
}

function dispatchWorktreePrefsEvent(key) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(WT_PREFS_EVENT, { detail: { key } }));
  }
}

export function getWorktreeDefaultMode() {
  try {
    return localStorage.getItem(WT_DEFAULT_MODE_KEY) === 'worktree' ? 'worktree' : 'local';
  } catch {
    return 'local';
  }
}

export function setWorktreeDefaultMode(mode) {
  const next = mode === 'worktree' ? 'worktree' : 'local';
  try { localStorage.setItem(WT_DEFAULT_MODE_KEY, next); } catch {}
  dispatchWorktreePrefsEvent(WT_DEFAULT_MODE_KEY);
  return next;
}

export function getWorktreeNamePrefix() {
  try {
    const raw = localStorage.getItem(WT_NAME_PREFIX_KEY) || '';
    const checked = validateWorktreePrefix(raw);
    return checked.ok ? checked.value : '';
  } catch {
    return '';
  }
}

export function setWorktreeNamePrefix(raw) {
  const checked = validateWorktreePrefix(raw);
  if (!checked.ok) return checked;
  try {
    if (checked.value) localStorage.setItem(WT_NAME_PREFIX_KEY, checked.value);
    else localStorage.removeItem(WT_NAME_PREFIX_KEY);
  } catch {}
  dispatchWorktreePrefsEvent(WT_NAME_PREFIX_KEY);
  return checked;
}

export function getWorktreeAutoArchive() {
  try {
    return localStorage.getItem(WT_AUTO_ARCHIVE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setWorktreeAutoArchive(enabled) {
  const next = Boolean(enabled);
  try { localStorage.setItem(WT_AUTO_ARCHIVE_KEY, next ? '1' : '0'); } catch {}
  dispatchWorktreePrefsEvent(WT_AUTO_ARCHIVE_KEY);
  return next;
}

export function getShowWorktreeProjects() {
  try {
    return localStorage.getItem(WT_SHOW_PROJECTS_KEY) === '1';
  } catch {
    return false;
  }
}

export function setShowWorktreeProjects(enabled) {
  const next = Boolean(enabled);
  try { localStorage.setItem(WT_SHOW_PROJECTS_KEY, next ? '1' : '0'); } catch {}
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(WT_VISIBILITY_EVENT));
  }
  dispatchWorktreePrefsEvent(WT_SHOW_PROJECTS_KEY);
  return next;
}

/** 按跨平台路径分隔符提取末段目录名（兼容 Windows 反斜杠） */
export function basenameFromPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const stripped = rawPath.replace(/[\\/]+$/, '');
  if (!stripped) return rawPath;
  const parts = stripped.split(/[\\/]/);
  return parts[parts.length - 1] || stripped;
}
