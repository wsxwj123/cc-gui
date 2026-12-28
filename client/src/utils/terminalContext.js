// r329c: 内置终端输出清洗、凭据脱敏、缓冲区提取、对话上下文格式化与注入目标路由（纯函数，无 DOM/React 依赖）。
import { wrapSafeCodeBlock, resolveComposerTargetKey } from './diffAnnotations.js';
import { queueKeyFor, HOME_DRAFT_KEY } from './steerQueue.js';

export const DEFAULT_TERMINAL_MAX_LINES = 80;
export const DEFAULT_TERMINAL_MAX_CHARS = 12000;
export const DEFAULT_TERMINAL_MAX_LINE_CHARS = DEFAULT_TERMINAL_MAX_CHARS * 2;
export const TERMINAL_TRUNCATE_NOTICE = '...(仅保留末尾输出)...';

const SK_ANT_RE = /\bsk-ant-[A-Za-z0-9_-]{12,}/g;
const SK_GENERIC_RE = /\bsk-[A-Za-z0-9_-]{16,}/g;
const GH_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{16,}/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}/g;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const BEARER_RE = /\b(Bearer[ \t]+)([A-Za-z0-9._~+/=-]{6,})/gi;
const BASIC_AUTH_RE = /\b((?:Proxy-)?Authorization[ \t]*:[ \t]*Basic[ \t]+)([A-Za-z0-9+/=]{6,})/gi;
// scheme://user:pass@ —— 字符集与分隔符互斥且有上界（支持最长 2048 字符 JWT 凭据），严格 O(n) 无 ReDoS。
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\s/@:?#]{1,256}):([^\s/@?#]{1,2048})@/gi;
// 环境变量赋值先匹配有限长度标识符，再由敏感键名正则判定，避免多分支共享前缀回溯。
const ENV_ASSIGN_RE = /\b([A-Za-z_][A-Za-z0-9_]{0,63})([ \t]*=[ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'`<>|;&]+))/g;
// 对齐服务端 SENSITIVE_ENV_KEY_RE：覆写独立名与 *_ 后缀（API_KEY/AUTH_TOKEN/ACCESS_TOKEN/SECRET/PASSWORD/TOKEN）。
const SECRET_ENV_NAME_RE = /^(?:[A-Z0-9_]*_)?(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY|SECRET_KEY|SECRET|PASSWORD|TOKEN)$/i;

/**
 * 扫描字符串终止型控制负载（OSC / DCS / SOS / PM / APC）：
 * 遇 BEL(0x07)、8-bit ST(0x9c)、7-bit ST(ESC \) 消耗终止符并停止；
 * 若畸形未闭合则遇换行（\n / \r）安全停止，绝不吞掉后续有效输出行。
 */
function skipStringPayload(s, startIdx, len) {
  let i = startIdx;
  while (i < len) {
    const c = s.charCodeAt(i);
    if (c === 0x07 || c === 0x9c) return i + 1;
    if (c === 0x1b && i + 1 < len && s.charCodeAt(i + 1) === 0x5c) return i + 2;
    if (c === 0x0a || c === 0x0d) return i;
    i += 1;
  }
  return i;
}

/**
 * 线性 O(n) 剥离 ANSI 转义序列（7-bit 与 8-bit C1：CSI / OSC / DCS / SOS / PM / APC / ESC）与不可见控制字符。
 * 保留 `\n`、`\t`，并将 `\r\n` 与孤立 `\r` 统一归一化为 `\n`。
 */
export function stripTerminalAnsi(text) {
  const s = String(text ?? '');
  const len = s.length;
  if (len === 0) return '';

  const chunks = [];
  let segStart = 0;
  let i = 0;

  const flush = (end) => {
    if (end > segStart) chunks.push(s.slice(segStart, end));
  };

  while (i < len) {
    const code = s.charCodeAt(i);

    // 归一化 \r\n 与孤立 \r 为 \n
    if (code === 0x0d) {
      flush(i);
      chunks.push('\n');
      i += (i + 1 < len && s.charCodeAt(i + 1) === 0x0a) ? 2 : 1;
      segStart = i;
      continue;
    }

    // 7-bit ESC (0x1b) 序列
    if (code === 0x1b) {
      flush(i);
      if (i + 1 >= len) {
        i += 1;
        segStart = i;
        break;
      }
      const next = s.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [ [0x30-0x3f]* [0x20-0x2f]* [0x40-0x7e]
        i += 2;
        while (i < len) {
          const c = s.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) {
            i += 1;
            break;
          }
          if (c >= 0x20 && c <= 0x3f) {
            i += 1;
            continue;
          }
          break;
        }
      } else if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // OSC (]) / DCS (P) / SOS (X) / PM (^) / APC (_): 直到 BEL / 8-bit ST (0x9c) / 7-bit ST (ESC \)
        i = skipStringPayload(s, i + 2, len);
      } else if (next >= 0x20 && next <= 0x2f) {
        // 字符集选择等中间字节序列，例如 ESC ( B
        i += 2;
        while (i < len && s.charCodeAt(i) >= 0x20 && s.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && s.charCodeAt(i) >= 0x30 && s.charCodeAt(i) <= 0x7e) i += 1;
      } else if (next >= 0x30 && next <= 0x7e) {
        // 两字节 ESC 序列，例如 ESC = / ESC > / ESC M
        i += 2;
      } else {
        i += 1;
      }
      segStart = i;
      continue;
    }

    // 8-bit C1 CSI (0x9b)
    if (code === 0x9b) {
      flush(i);
      i += 1;
      while (i < len) {
        const c = s.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) {
          i += 1;
          break;
        }
        if (c >= 0x20 && c <= 0x3f) {
          i += 1;
          continue;
        }
        break;
      }
      segStart = i;
      continue;
    }

    // 8-bit C1 字符串型控制序列：DCS(0x90) / SOS(0x98) / OSC(0x9d) / PM(0x9e) / APC(0x9f)
    if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
      flush(i);
      i = skipStringPayload(s, i + 1, len);
      segStart = i;
      continue;
    }

    // 不可见控制字符（保留 \n=0x0a 与 \t=0x09）
    if (
      (code < 0x20 && code !== 0x0a && code !== 0x09)
      || code === 0x7f
      || (code >= 0x80 && code <= 0x9f)
    ) {
      flush(i);
      i += 1;
      segStart = i;
      continue;
    }

    i += 1;
  }

  if (segStart === 0 && chunks.length === 0) return s;
  flush(len);
  return chunks.join('');
}

/**
 * 对终端输出中的常见凭据、密钥、授权头与 URL 账密执行线性无 ReDoS 脱敏，统一替换为 `[REDACTED]`。
 */
export function redactTerminalSecrets(text) {
  let out = String(text ?? '');
  if (!out) return '';

  out = out.replace(URL_CRED_RE, '$1[REDACTED]@');
  out = out.replace(SK_ANT_RE, '[REDACTED]');
  out = out.replace(SK_GENERIC_RE, '[REDACTED]');
  out = out.replace(GITHUB_PAT_RE, '[REDACTED]');
  out = out.replace(GH_TOKEN_RE, '[REDACTED]');
  out = out.replace(GOOGLE_API_KEY_RE, '[REDACTED]');
  out = out.replace(AWS_ACCESS_KEY_RE, '[REDACTED]');
  out = out.replace(BEARER_RE, '$1[REDACTED]');
  out = out.replace(BASIC_AUTH_RE, '$1[REDACTED]');
  out = out.replace(ENV_ASSIGN_RE, (full, key, eq, dq, sq, bare) => {
    if (!SECRET_ENV_NAME_RE.test(key)) return full;
    if (dq !== undefined) {
      if (!dq || dq === '[REDACTED]') return full;
      return `${key}${eq}"[REDACTED]"`;
    }
    if (sq !== undefined) {
      if (!sq || sq === '[REDACTED]') return full;
      return `${key}${eq}'[REDACTED]'`;
    }
    if (!bare || bare === '[REDACTED]') return full;
    return `${key}${eq}[REDACTED]`;
  });

  return out;
}

function readBufferLineText(line, trimRight) {
  if (!line || typeof line.translateToString !== 'function') return '';
  return String(line.translateToString(trimRight) ?? '');
}

/**
 * 从 xterm `term.buffer.active` 读取最近有效非空输出行：
 * - 忽略尾部全空行；
 * - 兼容 `line.isWrapped` 自动折行拼接，还原完整逻辑行；
 * - 对超长单逻辑行实施 `maxLineChars` 字符采集上限（仅保留尾部），防止巨型折行拖慢主线程；
 * - 按逻辑行上限 `maxLines`（默认 80）从末尾截取。
 */
export function extractTerminalLines(buffer, {
  maxLines = DEFAULT_TERMINAL_MAX_LINES,
  maxLineChars = DEFAULT_TERMINAL_MAX_LINE_CHARS,
} = {}) {
  if (!buffer || typeof buffer.getLine !== 'function') return [];
  const total = Number.isInteger(buffer.length) && buffer.length > 0 ? buffer.length : 0;
  if (total === 0) return [];
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_TERMINAL_MAX_LINES;
  const lineCharCap = Number.isInteger(maxLineChars) && maxLineChars > 0
    ? maxLineChars
    : DEFAULT_TERMINAL_MAX_LINE_CHARS;

  // 跳过缓冲区尾部全空行
  let endIdx = total - 1;
  while (endIdx >= 0) {
    const line = buffer.getLine(endIdx);
    const text = readBufferLineText(line, true);
    if (text.trim().length > 0) break;
    endIdx -= 1;
  }
  if (endIdx < 0) return [];

  const collected = [];
  let y = endIdx;
  while (y >= 0 && collected.length < limit) {
    const blockEnd = y;
    let blockStart = y;
    while (blockStart > 0) {
      const cur = buffer.getLine(blockStart);
      if (!cur || !cur.isWrapped) break;
      blockStart -= 1;
    }

    // 从逻辑行尾向前收集物理行，达到 lineCharCap 上限即停，防止超长折行无界拼接
    const segs = [];
    let accChars = 0;
    for (let k = blockEnd; k >= blockStart; k -= 1) {
      const segText = readBufferLineText(buffer.getLine(k), k === blockEnd);
      if (accChars + segText.length > lineCharCap) {
        const remain = lineCharCap - accChars;
        if (remain > 0) segs.push(segText.slice(-remain));
        break;
      }
      segs.push(segText);
      accChars += segText.length;
    }
    segs.reverse();
    collected.push(segs.join('').replace(/[ \t]+$/, ''));
    y = blockStart - 1;
  }

  collected.reverse();
  while (collected.length > 0 && collected[0].trim().length === 0) collected.shift();
  while (collected.length > 0 && collected[collected.length - 1].trim().length === 0) collected.pop();
  return collected;
}

function truncateTailSafe(text, maxChars) {
  if (text.length <= maxChars) return { content: text, truncated: false };
  const prefix = `${TERMINAL_TRUNCATE_NOTICE}\n`;
  if (maxChars <= prefix.length) {
    return { content: text.slice(-maxChars), truncated: true };
  }
  const keepBudget = maxChars - prefix.length;
  let start = text.length - keepBudget;
  // 避免切在 UTF-16 低代理码元处产生孤立乱码
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return {
    content: `${prefix}${text.slice(start)}`,
    truncated: true,
  };
}

/**
 * 严格 O(n) 线性索引扫描去除首尾仅含空格或制表符的空白整行，杜绝正则回溯 ReDoS，
 * 同时完整保留有效首末行的缩进与中间空行。
 */
export function trimBlankEdgeLines(str) {
  const s = String(str ?? '');
  const len = s.length;
  if (len === 0) return '';

  let start = 0;
  while (start < len) {
    let lineEnd = s.indexOf('\n', start);
    if (lineEnd === -1) lineEnd = len;
    let blank = true;
    for (let i = start; i < lineEnd; i += 1) {
      const c = s.charCodeAt(i);
      if (c !== 0x20 && c !== 0x09) {
        blank = false;
        break;
      }
    }
    if (!blank) break;
    if (lineEnd === len) return '';
    start = lineEnd + 1;
  }

  let end = len;
  while (end > start) {
    const prevNl = s.lastIndexOf('\n', end - 1);
    const lineStart = prevNl === -1 ? start : Math.max(start, prevNl + 1);
    let blank = true;
    for (let i = lineStart; i < end; i += 1) {
      const c = s.charCodeAt(i);
      if (c !== 0x20 && c !== 0x09) {
        blank = false;
        break;
      }
    }
    if (!blank) break;
    if (prevNl < start) return '';
    end = prevNl;
  }

  return s.slice(start, end);
}

/**
 * 汇总待注入的终端输出上下文：
 * - 优先使用非空选区 `selection`（`source: 'selection'`，对超大选区先按尾部窗口截断对齐换行防阻塞主线程）；
 * - 否则使用最近输出行 `lines`（`source: 'recent'`）；
 * - 依次完成 ANSI 剥离、线性首尾空行裁剪、凭据脱敏、尾部截断至 `maxChars`（默认 12000）。
 */
export function extractTerminalContext({
  selection = '',
  lines = [],
  maxLines = DEFAULT_TERMINAL_MAX_LINES,
  maxChars = DEFAULT_TERMINAL_MAX_CHARS,
} = {}) {
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_TERMINAL_MAX_LINES;
  const charLimit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_TERMINAL_MAX_CHARS;

  const rawSelection = String(selection ?? '');
  const selectionWindow = Math.max(charLimit * 4, 65536);
  let selectionSlice = rawSelection;
  let selectionPreTrimmed = false;
  if (rawSelection.length > selectionWindow) {
    selectionPreTrimmed = true;
    let start = rawSelection.length - selectionWindow;
    const nextNl = rawSelection.indexOf('\n', start);
    if (nextNl !== -1 && nextNl < rawSelection.length - 1) {
      start = nextNl + 1;
    } else if (start > 0 && start < rawSelection.length) {
      const code = rawSelection.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    }
    selectionSlice = rawSelection.slice(start);
  }

  const cleanedSelection = stripTerminalAnsi(selectionSlice);
  let source = null;
  let raw = '';

  if (cleanedSelection.trim().length > 0) {
    source = 'selection';
    raw = cleanedSelection;
  } else {
    selectionPreTrimmed = false;
    const rawLines = Array.isArray(lines)
      ? lines.map((item) => stripTerminalAnsi(item))
      : stripTerminalAnsi(lines).split('\n');
    const trimmedLines = rawLines.slice();
    while (trimmedLines.length > 0 && trimmedLines[trimmedLines.length - 1].trim().length === 0) {
      trimmedLines.pop();
    }
    const recent = trimmedLines.length > lineLimit ? trimmedLines.slice(-lineLimit) : trimmedLines;
    while (recent.length > 0 && recent[0].trim().length === 0) recent.shift();
    if (recent.length > 0) {
      source = 'recent';
      raw = recent.join('\n');
    }
  }

  if (!source || !raw.trim()) {
    return { content: '', source: null, truncated: false, lineCount: 0 };
  }

  const normalized = trimBlankEdgeLines(raw);
  if (!normalized) {
    return { content: '', source: null, truncated: false, lineCount: 0 };
  }
  const redacted = redactTerminalSecrets(normalized);
  let { content, truncated } = truncateTailSafe(redacted, charLimit);
  if (selectionPreTrimmed && !truncated) {
    const prefix = `${TERMINAL_TRUNCATE_NOTICE}\n`;
    if (charLimit > prefix.length) {
      content = truncateTailSafe(redacted, charLimit - prefix.length).content;
      if (!content.startsWith(prefix)) content = `${prefix}${content}`;
    }
    truncated = true;
  }
  const lineCount = content ? content.split('\n').length : 0;

  return { content, source, truncated, lineCount };
}

function sanitizeHeaderMeta(val) {
  return stripTerminalAnsi(val).replace(/[\r\n\t]+/g, ' ').trim();
}

/**
 * 将清洗后的终端输出封装为可直接回填聊天框的 Markdown 块（复用 wrapSafeCodeBlock 防反引号逃逸）。
 */
export function formatTerminalContextForPrompt({
  content = '',
  source = 'recent',
  tabLabel = '',
  cwd = '',
} = {}) {
  const body = String(content ?? '');
  if (!body.trim()) return '';

  const kindTag = source === 'selection' ? '[终端选中输出]' : '[终端最近输出]';
  const label = sanitizeHeaderMeta(tabLabel);
  const dir = sanitizeHeaderMeta(cwd);

  const metaParts = [kindTag];
  if (label) metaParts.push(label);
  if (dir) metaParts.push(`(${dir})`);

  return `${metaParts.join(' ')}\n${wrapSafeCodeBlock(body, 'text')}`;
}

function normalizeProjectPathForMatch(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function sameProjectIdentity(a, b) {
  if (!a || !b) return false;
  if (a.hash && b.hash && a.hash === b.hash) return true;
  if (a.path && b.path) {
    const na = normalizeProjectPathForMatch(a.path);
    const nb = normalizeProjectPathForMatch(b.path);
    if (na && nb && na === nb) return true;
  }
  return false;
}

/**
 * 解析内置终端输出注入聊天框的唯一 targetKey：
 * - 未锁定面板时：优先精准路由到当前聚焦窗格 `paneSessions[activeTabIndex]`（同时支持已有会话与新建草稿会话）；
 *   若当前聚焦为空白首页槽，定向写入 `HOME_DRAFT_KEY`，绝不静默回落错填到非聚焦的 `selectedSession` 窗格；
 * - 已锁定面板时：仅允许写入属于锁定项目的已开窗格（支持真实会话与草稿会话）或锁定项目对应的空白首页，
 *   若锁定项目未在主区打开则拒绝注入并由 UI 内联提示。
 */
export function resolveTerminalComposerTarget({
  isLocked = false,
  lockedProjectHash = '',
  lockedProjectPath = '',
  effectiveSession = null,
  paneSessions = [],
  paneCount = null,
  activeTabIndex = 0,
  selectedSession = null,
  selectedProject = null,
  projectsCount = null,
} = {}) {
  const panes = Array.isArray(paneSessions) ? paneSessions : [];
  const safeCount = Number.isInteger(paneCount) && paneCount > 0
    ? paneCount
    : Math.max(panes.length, 1);
  const openPanes = Array.from({ length: safeCount }, (_, i) => panes[i] || null);
  const safeIdx = Number.isInteger(activeTabIndex) && activeTabIndex >= 0 && activeTabIndex < openPanes.length
    ? activeTabIndex
    : 0;
  const focusedPane = openPanes[safeIdx] || null;
  const hasZeroProjectsEmptyState = projectsCount === 0 && !selectedProject;

  if (!isLocked) {
    if (focusedPane) {
      return {
        matched: true,
        targetKey: queueKeyFor(focusedPane),
        reason: focusedPane.sessionId ? 'focused-pane' : 'focused-draft-pane',
      };
    }
    // 零项目 EmptyState 下主区无首页输入框，明确拒填避免「已注入」假成功
    if (hasZeroProjectsEmptyState) {
      return { matched: false, targetKey: null, reason: 'no-project' };
    }
    // 聚焦为空槽（首页槽）：定向写入 HOME_DRAFT_KEY，严禁回落写入非聚焦的 selectedSession
    return {
      matched: true,
      targetKey: HOME_DRAFT_KEY,
      reason: 'home-draft',
    };
  }

  const lockedRef = (lockedProjectHash || lockedProjectPath)
    ? { hash: lockedProjectHash || '', path: lockedProjectPath || '' }
    : null;

  // 已锁定面板：优先匹配聚焦窗格（需属于锁定项目），再匹配同项目已开窗格
  if (focusedPane && (!lockedRef || sameProjectIdentity({ hash: focusedPane.projectHash, path: focusedPane.projectPath }, lockedRef))) {
    return {
      matched: true,
      targetKey: queueKeyFor(focusedPane),
      reason: focusedPane.sessionId ? 'locked-focused-pane' : 'locked-focused-draft-pane',
    };
  }

  if (effectiveSession?.sessionId) {
    // 锁定分支严禁传 selectedSession，避免主区空槽时回落错命中残留旧 selectedSession
    const bySession = resolveComposerTargetKey({
      sessionId: effectiveSession.sessionId,
      paneSessions: openPanes,
      paneCount: safeCount,
      activeTabIndex: safeIdx,
      selectedSession: null,
    });
    if (bySession.matched && bySession.targetKey) return bySession;
  }

  if (lockedRef) {
    const matchedPane = openPanes.find((p) => p && sameProjectIdentity({ hash: p.projectHash, path: p.projectPath }, lockedRef));
    if (matchedPane) {
      return {
        matched: true,
        targetKey: queueKeyFor(matchedPane),
        reason: matchedPane.sessionId ? 'locked-open-pane' : 'locked-open-draft-pane',
      };
    }
    if (!focusedPane && !hasZeroProjectsEmptyState && selectedProject && sameProjectIdentity({ hash: selectedProject.hash, path: selectedProject.path }, lockedRef)) {
      return { matched: true, targetKey: HOME_DRAFT_KEY, reason: 'locked-home-draft' };
    }
  }

  return { matched: false, targetKey: null, reason: 'session-not-open' };
}
