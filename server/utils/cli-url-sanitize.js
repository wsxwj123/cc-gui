// r327: 统一的 URL 凭据/查询串剥离与受控错误脱敏工具。
// 所有日志、HTTP 响应与 SSE 帧中的 URL 与异常信息均须经过本模块清洗，
// 绝不泄露 user:pass@、?query、#hash、Bearer/API Key 或底层原始堆栈。

const URL_IN_TEXT_RE = /(?:https?|socks5h?|socks4a?):\/\/[^\s"'<>)\]}]+/gi;
// authority 内不允许 / ? #，贪婪匹配至 authority 中最后一个 @，完整剥离含 @ 的密码
const RAW_CRED_URL_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi;

/**
 * 剥离单个 URL 的 userinfo (user:pass@)、query (?...) 与 hash (#...)。
 * 返回仅保留 `protocol//host/pathname` 的安全文本；非标准 URL 时仍强力剥离凭据与查询串。
 */
export function stripUrlCredentialsAndQuery(raw) {
  if (raw === null || raw === undefined) return '';
  if (raw instanceof Error) {
    return sanitizeErrorText(raw);
  }
  const str = String(raw);
  if (!str) return '';
  // 若整串本身像单个 URL，优先走严格 URL 解析
  if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(str.trim())) {
    return sanitizeSingleUrl(str.trim());
  }
  // 否则对文本中出现的全部 URL 做逐个清洗
  return str
    .replace(URL_IN_TEXT_RE, (m) => sanitizeSingleUrl(m))
    .replace(RAW_CRED_URL_RE, '$1');
}

function sanitizeSingleUrl(rawUrl) {
  let trailing = '';
  let candidate = String(rawUrl || '');
  // 剥离尾部标点避免影响 URL 解析
  const punct = candidate.match(/[.,;:!?]+$/);
  if (punct) {
    trailing = punct[0];
    candidate = candidate.slice(0, -trailing.length);
  }
  try {
    const u = new URL(candidate);
    return `${u.protocol}//${u.host}${u.pathname}${trailing}`;
  } catch {
    const cleaned = candidate
      .replace(RAW_CRED_URL_RE, '$1')
      .split(/[?#]/)[0];
    return `${cleaned}${trailing}`;
  }
}

/**
 * 递归清洗 Error / AggregateError / 字符串，剥离全部 URL 凭据与 query/hash 及常见密钥模式。
 * @param {unknown} err
 * @param {{ maxLen?: number, secrets?: string[] }} [opts]
 */
export function sanitizeErrorText(err, { maxLen = 240, secrets = [] } = {}) {
  const parts = [];
  const seen = new Set();

  const walk = (node, depth) => {
    if (node === null || node === undefined || depth > 5) return;
    if (typeof node === 'object') {
      if (seen.has(node)) return;
      seen.add(node);
    }
    if (typeof node === 'string') {
      const s = node.trim();
      if (s) parts.push(s);
      return;
    }
    if (node instanceof Error) {
      const msg = typeof node.message === 'string' ? node.message.trim() : '';
      if (msg) parts.push(msg);
      if (Array.isArray(node.errors)) {
        for (const sub of node.errors) walk(sub, depth + 1);
      }
      if (node.cause !== undefined && node.cause !== null) {
        walk(node.cause, depth + 1);
      }
      return;
    }
    if (typeof node === 'object') {
      if (typeof node.message === 'string' && node.message.trim()) {
        parts.push(node.message.trim());
      }
      if (Array.isArray(node.errors)) {
        for (const sub of node.errors) walk(sub, depth + 1);
      }
      if (node.cause !== undefined && node.cause !== null) {
        walk(node.cause, depth + 1);
      }
    }
  };

  walk(err, 0);
  // 去重并拼接为单行（去除堆栈多行尾部）
  const unique = [];
  for (const p of parts) {
    const firstLine = p.split(/\r?\n/)[0].trim();
    if (firstLine && !unique.includes(firstLine)) unique.push(firstLine);
  }
  let text = unique.join(' | ');
  // 先对文本中的 URL 剥离凭据、query 与 hash
  text = text
    .replace(URL_IN_TEXT_RE, (m) => sanitizeSingleUrl(m))
    .replace(RAW_CRED_URL_RE, '$1');
  // 清洗显式传入的敏感串
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  // 清洗常见授权头/密钥前缀与 query 参数片段
  text = text
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED]')
    .replace(/([?&](?:token|key|api_?key|secret|password|passwd|auth|sig|signature|access_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]');

  if (text.length > maxLen) {
    text = `${text.slice(0, maxLen)}…`;
  }
  return text;
}
