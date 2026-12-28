// r329c: 内置终端输出清洗、凭据脱敏、缓冲区提取与对话上下文格式化（纯函数，无 DOM/React 依赖）。
import { wrapSafeCodeBlock } from './diffAnnotations.js';

export const DEFAULT_TERMINAL_MAX_LINES = 80;
export const DEFAULT_TERMINAL_MAX_CHARS = 12000;
export const TERMINAL_TRUNCATE_NOTICE = '...(仅保留末尾输出)...';

const SK_ANT_RE = /\bsk-ant-[A-Za-z0-9_-]{12,}/g;
const SK_GENERIC_RE = /\bsk-[A-Za-z0-9_-]{16,}/g;
const GH_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{16,}/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}/g;
const BEARER_RE = /\b(Bearer[ \t]+)([A-Za-z0-9._~+/=-]{6,})/gi;
// scheme://user:pass@ —— scheme / user / pass 字符集与分隔符互斥且有上界，严格 O(n) 无 ReDoS。
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\s/@:?#]{1,128}):([^\s/@?#]{1,256})@/gi;
// 环境变量赋值先匹配有限长度标识符，再由白名单后缀判定，避免多分支共享前缀回溯。
const ENV_ASSIGN_RE = /\b([A-Za-z_][A-Za-z0-9_]{0,63})([ \t]*=[ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'`<>|;&]+))/g;
const SECRET_ENV_NAME_RE = /^(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|DEEPSEEK_API_KEY|AWS_SECRET_ACCESS_KEY|PASSWORD)$|(?:_API_KEY|_SECRET_ACCESS_KEY|_SECRET_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_PASSWORD)$/i;

/**
 * 线性 O(n) 剥离 ANSI 转义序列（CSI / OSC / DCS / 单字节 ESC）与不可见控制字符。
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

    // ESC (0x1b) 序列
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
      } else if (next === 0x5d) {
        // OSC: ESC ] ... (BEL | ST)，若异常未闭合遇到换行即止，避免吞掉后续有效行
        i += 2;
        while (i < len) {
          const c = s.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && s.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          if (c === 0x0a || c === 0x0d) break;
          i += 1;
        }
      } else if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // DCS / SOS / PM / APC: ESC (P|X|^|_) ... ST
        i += 2;
        while (i < len) {
          const c = s.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && s.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          if (c === 0x0a || c === 0x0d) break;
          i += 1;
        }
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

    // 8-bit C1 CSI (0x9b) / OSC (0x9d)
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
    if (code === 0x9d) {
      flush(i);
      i += 1;
      while (i < len) {
        const c = s.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && s.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        if (c === 0x0a || c === 0x0d) break;
        i += 1;
      }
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
 * 对终端输出中的常见凭据、密钥与 URL 账密执行线性无 ReDoS 脱敏，统一替换为 `[REDACTED]`。
 */
export function redactTerminalSecrets(text) {
  let out = String(text ?? '');
  if (!out) return '';

  out = out.replace(URL_CRED_RE, '$1[REDACTED]@');
  out = out.replace(SK_ANT_RE, '[REDACTED]');
  out = out.replace(SK_GENERIC_RE, '[REDACTED]');
  out = out.replace(GH_TOKEN_RE, '[REDACTED]');
  out = out.replace(GOOGLE_API_KEY_RE, '[REDACTED]');
  out = out.replace(BEARER_RE, '$1[REDACTED]');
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
 * - 按逻辑行上限 `maxLines`（默认 80）从末尾截取。
 */
export function extractTerminalLines(buffer, { maxLines = DEFAULT_TERMINAL_MAX_LINES } = {}) {
  if (!buffer || typeof buffer.getLine !== 'function') return [];
  const total = Number.isInteger(buffer.length) && buffer.length > 0 ? buffer.length : 0;
  if (total === 0) return [];
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_TERMINAL_MAX_LINES;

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

    let joined = '';
    for (let k = blockStart; k <= blockEnd; k += 1) {
      const segLine = buffer.getLine(k);
      joined += readBufferLineText(segLine, k === blockEnd);
    }
    collected.push(joined.replace(/[ \t]+$/, ''));
    y = blockStart - 1;
  }

  collected.reverse();
  // 去掉首尾多余的纯空行，保留中间空行以维持输出段落结构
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
 * 汇总待注入的终端输出上下文：
 * - 优先使用非空选区 `selection`（`source: 'selection'`）；
 * - 否则使用最近输出行 `lines`（`source: 'recent'`）；
 * - 依次完成 ANSI 剥离、凭据脱敏、尾部截断至 `maxChars`（默认 12000）。
 */
export function extractTerminalContext({
  selection = '',
  lines = [],
  maxLines = DEFAULT_TERMINAL_MAX_LINES,
  maxChars = DEFAULT_TERMINAL_MAX_CHARS,
} = {}) {
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_TERMINAL_MAX_LINES;
  const charLimit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_TERMINAL_MAX_CHARS;

  const cleanedSelection = stripTerminalAnsi(selection);
  let source = null;
  let raw = '';

  if (cleanedSelection.trim().length > 0) {
    source = 'selection';
    raw = cleanedSelection;
  } else {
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

  const normalized = raw
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
  const redacted = redactTerminalSecrets(normalized);
  const { content, truncated } = truncateTailSafe(redacted, charLimit);
  const lineCount = content ? content.split('\n').length : 0;

  return { content, source, truncated, lineCount };
}

function sanitizeHeaderMeta(val) {
  return String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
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
