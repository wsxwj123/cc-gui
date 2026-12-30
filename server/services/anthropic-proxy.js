// Embedded Anthropic passthrough proxy.
//
// Why: when the user is logged into a Claude subscription, the `claude` CLI
// attaches that subscription's OAuth token (keychain `claudeAiOauth`) to EVERY
// request and it takes precedence over the `ANTHROPIC_AUTH_TOKEN` a third-party
// provider sets in settings.json. So a deepseek/mimo/anthropic-relay provider
// gets the WRONG token (the subscription one) and dies with 401 — even though
// its own key is perfectly valid. Logging out fixes it but then the subscription
// itself is unusable.
//
// This loopback proxy breaks the conflict: point ANTHROPIC_BASE_URL at it, and
// it DROPS whatever auth the CLI sends (the poisoned OAuth token) and injects the
// real provider token before forwarding upstream. Pure passthrough — the body is
// already in Anthropic wire format, so unlike openai-proxy nothing is translated.
//
// Bound to 127.0.0.1 only — no auth, never exposed.

import http from 'node:http';
import { fetch as undiciFetch } from 'undici';
import { normalizeContextOverflow, probeUpstreamAuth } from './openai-proxy.js';
import {
  inspectProxyRequest,
  writeProxyRejection,
  buildSafeUpstreamUrl,
  safeUpstreamFetch,
  registerProxyLifecycle,
  isProxyRegistryShuttingDown,
} from './proxy-route-registry.js';
import {
  SUMMARY_NO_DATA_LINES, MESSAGE_UNPROCESSABLE, isPlainObject, summarizeUpstreamBody, extractUpstreamError, isMeaningfulStructuredError, reasonFromBodyText,
  classifyUpstreamError, diagnoseUpstreamError, buildDiagHeaders,
  statusForErrorType, parseJsonRedacted, finalizeMessage, sendUpstreamError, sendNotReplyError, sendOkBodyError,
  fetchFailureKind, fetchFailureNoRetry, readCapped, redactSecrets, compileSecretMatcher, hasSecretInText, normalizeVisibleForScan, findNormalizedTailSplit, stripAnsi,
  UNREC_MAX_UNITS, PARSE_FAIL_MAX,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs, formatUpstreamHeadersTimeoutMessage, isUpstreamHeadersTimeoutError,
} from '../utils/upstream-errors.js';
export { DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs };
import { ApiKeyPool } from '../utils/api-key-pool.js';
import { isCountTokensRequest, estimateInputTokens, parseUpstreamCountTokens, COUNT_TOKENS_UPSTREAM_TIMEOUT_MS, recordCountTokensOutcome } from '../utils/context-tokens.js';
import { collectRealToolResultIds } from '../utils/tool-result-reconcile.js';
import { normalizeUserIdInBody } from '../utils/user-id-normalize.js';
import { resolveUpstreamModel, noteModelFallback } from '../utils/model-fallback.js';
import { recordProxyTimingStart, abortProxyTiming } from '../utils/proxy-timing.js';
import { readDisableResponseCompressionSync } from '../utils/prefs-json.js';
import { requestTraceStore } from '../utils/request-trace.js';

function extractAnthropicTraceUsage(u) {
  if (!isPlainObject(u)) return null;
  const pick = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const inputTokens = pick(u.input_tokens);
  const outputTokens = pick(u.output_tokens);
  const cacheReadTokens = pick(u.cache_read_input_tokens);
  const cacheCreationTokens = pick(u.cache_creation_input_tokens);
  if (inputTokens === null && outputTokens === null && cacheReadTokens === null && cacheCreationTokens === null) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
}

function mergeTraceUsage(base, patch) {
  if (!patch) return base;
  if (!base) return { ...patch };
  return {
    inputTokens: patch.inputTokens !== null ? patch.inputTokens : base.inputTokens,
    outputTokens: patch.outputTokens !== null ? patch.outputTokens : base.outputTokens,
    cacheReadTokens: patch.cacheReadTokens !== null ? patch.cacheReadTokens : base.cacheReadTokens,
    cacheCreationTokens: patch.cacheCreationTokens !== null ? patch.cacheCreationTokens : base.cacheCreationTokens,
  };
}

// Fixed loopback port (distinct from openai-proxy's 8788) so the URL written into
// settings.json survives watchdog restarts. Ephemeral fallback if it's taken.
export const ANTHROPIC_PROXY_PORT = 8789;
const RESERVED_ANTHROPIC_PROXY_PORTS = new Set([6677, 6689, 6710, 8788, 8790, 8798, 8799]);
const MAX_TOTAL_UPSTREAM_ATTEMPTS = 6;
const MAX_DISTINCT_KEYS_PER_REQ = 5;
const FAILOVER_BUDGET_MS = 30_000;

function parseValidPort(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

export function resolveConfiguredAnthropicProxyPort() {
  const n = parseValidPort(process.env.CGUI_ANTHROPIC_PROXY_PORT || process.env.ANTHROPIC_PROXY_PORT);
  if (n === null || RESERVED_ANTHROPIC_PROXY_PORTS.has(n)) return null;
  const ownPort = parseValidPort(process.env.PORT);
  if (ownPort !== null && n === ownPort) return null;
  const cguiPort = parseValidPort(process.env.CGUI_PORT);
  if (cguiPort !== null && n === cguiPort) return null;
  return n;
}

// Mutable upstream — set when an Anthropic-format third-party provider activates.
// { baseURL: 'https://api.deepseek.com/anthropic', authToken: 'sk-...' }
let upstream = null;
let server = null;
let boundPort = 0;
let startPromise = null;
let closingPromise = null;
let cancelStart = null;
let lifecycleGen = 0;

function closeServerSafe(s) {
  return new Promise((resolve) => {
    try { s.closeAllConnections?.(); } catch {}
    try {
      s.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

export function setAnthropicUpstream(next) {
  const authToken = next?.authToken ? String(next.authToken) : '';
  const apiKeys = Array.isArray(next?.apiKeys) ? next.apiKeys : [];
  const hasAnyKey = Boolean(authToken || apiKeys.some((k) => k && k.enabled !== false && k.key));
  if (!(next && next.baseURL && hasAnyKey)) {
    upstream = null;
    return upstream;
  }
  const keyPoolStrategy = next.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover';
  const pool = next.pool instanceof ApiKeyPool
    ? next.pool
    : new ApiKeyPool({ primaryKey: authToken, apiKeys, strategy: keyPoolStrategy });
  // r151m:model/defaultModel 是 claude 名兜底映射的目标模型(接口文件里叫 model;
  // 新调用点传 defaultModel),models 是当前 provider 的模型列表。
  const defaultModel = next.defaultModel
    ? String(next.defaultModel)
    : (next.model ? String(next.model) : '');
  upstream = {
    baseURL: String(next.baseURL).replace(/\/+$/, ''),
    providerName: typeof next.providerName === 'string' && next.providerName.trim()
      ? next.providerName.trim()
      : 'Anthropic 透传代理',
    authToken,
    apiKeys,
    keyPoolStrategy,
    pool,
    model: defaultModel,
    defaultModel,
    models: Array.isArray(next.models)
      ? next.models.filter((m) => typeof m === 'string' && m.length > 0)
      : [],
  };
  return upstream;
}

requestTraceStore.registerSecretProvider('anthropic', () => {
  if (!upstream) return [];
  const list = upstream.pool?.getAllSecrets?.() || [];
  return list.length ? list : (upstream.authToken ? [upstream.authToken] : []);
});

export function getAnthropicKeyPool() {
  return upstream?.pool || null;
}

export function hasAnthropicUpstream() {
  return Boolean(upstream && upstream.baseURL);
}

/** 只读非敏感上游元数据快照（零明文密钥），供旁路预测计算通道/模型列表/指纹。 */
export function getAnthropicUpstreamMeta() {
  if (!upstream || !upstream.baseURL) return null;
  return {
    baseURL: upstream.baseURL,
    providerName: upstream.providerName || '',
    model: upstream.model || '',
    defaultModel: upstream.defaultModel || '',
    models: Array.isArray(upstream.models) ? [...upstream.models] : [],
  };
}

function stripInternalPurposeHeader(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === 'x-cgui-purpose') delete headers[k];
  }
  return headers;
}

export function getAnthropicProxyPort() {
  return boundPort;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Bug #5+#7:Claude Code CLI 在调用 Skill / WebSearch 等"context-modifying"工具
// 时,把 skill body / 搜索结果用 `isMeta=true` 的 user 消息塞进下一轮 system
// context,**而不发对应的 anthropic tool_result content block**。
// 对真正实现 anthropic spec 的端点没问题(Claude 官方/MiMo 透传),但 DeepSeek
// 的 anthropic 兼容端点内部转 openai 时严格检查 tool_call_id 配对 → 报 400
// "An assistant message with 'tool_calls' must be followed by tool messages
// responding to each 'tool_call_id'".
//
// 修法:扫 messages,任何 assistant.tool_use 缺对应 tool_result,补一条空的
// tool_result(content="" 或"(no result returned)"),让请求结构合法。补的内容
// 不影响模型理解 — CLI 已经把真实 result(skill body)注入 system context,模型
// 看得见。
export function normalizeMessagesForCompat(body) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf-8')); } catch { return body; }
  if (!parsed || !Array.isArray(parsed.messages)) return body;

  const msgs = parsed.messages;
  let patched = 0;

  // r9-fix: 丢弃空 text 块。CLI 取消/中断回合时会在 jsonl 里留下
  // assistant(text:"") 的空轮(bf36c461 第 1239 行实测:user 收到
  // task-notification 后回复被取消,留下一条 content 只含空 text 的
  // assistant)。Kimi 的 anthropic 兼容端点看到 text:"" 就报 400
  // "text content is empty"。修法:过滤掉所有空 text 块;若某条消息因此
  // content 清空(纯空 text、无工具块),整条消息删掉——空消息对模型无语义,
  // 留在这里只会被新 provider 拒收。非 text 块(工具/图像)一律保留,不影响
  // tool_use↔tool_result 配对。
  //
  // r26-G5:空 thinking 块同滤(thinking.trim()==='' 丢弃)。此前本路只滤空 text
  // 不滤空 thinking,而 session-repair.js 的 R2 早已删空 thinking、openai-proxy
  // 会把空 thinking 翻成空 reasoning_content 下发 —— 三路不一致,空 thinking 块
  // 泄漏到严格端点同样可能 400。现两路 proxy 与 session-repair 对齐:空 thinking
  // 一律丢弃(非空 thinking 保留,无论 signature 是否为空串,严格验签上游由下方 400 反应式剥离兜底)。
  const mergedAfterDelete = new WeakSet();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || !Array.isArray(m.content)) continue;
    const orig = m.content;
    const kept = orig.filter((c) => !(c && typeof c === 'object'
      && ((c.type === 'text' && (!c.text || String(c.text).trim() === ''))
        || (c.type === 'thinking' && (!c.thinking || String(c.thinking).trim() === '')))));
    if (kept.length === orig.length) continue;
    if (kept.length === 0) {
      msgs.splice(i, 1);
      if (i > 0 && i < msgs.length && msgs[i] && typeof msgs[i] === 'object') {
        mergedAfterDelete.add(msgs[i]);
      }
      patched++;
    } else {
      m.content = kept;
      patched++;
    }
  }
  // 因剔除变空消息而新产生的相邻同角色消息，兼容 string/array 形态合并（不改变原生相邻 string user 的既有契约）。
  for (let i = msgs.length - 1; i > 0; i--) {
    const prev = msgs[i - 1], cur = msgs[i];
    if (!cur || typeof cur !== 'object' || !mergedAfterDelete.has(cur)) continue;
    if (!prev || prev.role !== cur.role) continue;
    const a = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: String(prev.content ?? '') }];
    const b = Array.isArray(cur.content) ? cur.content : [{ type: 'text', text: String(cur.content ?? '') }];
    prev.content = [...a, ...b];
    msgs.splice(i, 1);
  }

  // r9-fix: 跨协议 provider 切换时,历史里的 document 块(CLI 读 PDF/文档注入的
  // isMeta context)会被原样发给新 provider。DeepSeek 等 OpenAI 兼容端点对
  // document 块做 base64 解码没问题,但 Kimi 的 anthropic 兼容端点不认
  // document 块 → 400 "Invalid request Error"(真机复现:opencode/deepseek 会话
  // 切到 Kimi 必 400)。修法:把 document 块就地降级成 text 块,保留标题说明,
  // 不丢内容(模型仍能看到文件名/来源),结构上回到纯 text/tool 类型。
  let strippedDocs = 0;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || !Array.isArray(m.content)) continue;
    const out = [];
    for (const c of m.content) {
      if (!c || typeof c !== 'object' || c.type !== 'document') { out.push(c); continue; }
      const src = c.source;
      const title = c.title || (src && src.file_name) || 'document';
      const media = (src && src.media_type) || 'unknown';
      // base64 数据不转发(Kimi 用不上,还占请求体),只留一句占位让模型知道
      // 这里原本有个文档。真实内容在会话历史/本地文件里,CLI 的 context 已带。
      out.push({ type: 'text', text: `[document attachment: ${title} (${media}) — content omitted]` });
      strippedDocs++;
    }
    m.content = out;
  }
  if (strippedDocs > 0) patched += strippedDocs;

  // r9-fix: 合并相邻的连续 user 消息。CLI 在 OpenAI 协议(如 opencode/deepseek)
  // 下读 PDF 时,会把同一轮 Read 工具的"tool_result"和"document"输出拆成两条
  // 相邻 user 消息(resume 后仍是两条)。Kimi 的 anthropic 兼容端点对
  // "tool_result 后紧跟另一条 user"做严格配对校验 → 400 "Invalid request Error"。
  // Anthropic 规范允许连续 user 消息,合并无副作用;Kimi 需要它们合成一条。
  for (let i = msgs.length - 1; i > 0; i--) {
    if (msgs[i]?.role !== 'user' || msgs[i-1]?.role !== 'user') continue;
    const a = msgs[i-1].content, b = msgs[i].content;
    const aArr = Array.isArray(a), bArr = Array.isArray(b);
    if (!aArr || !bArr) continue; // 只合并数组形式的(block 消息)
    msgs[i-1].content = [...a, ...b];
    msgs.splice(i, 1);
    patched++;
  }
  // r9-fix: 合并相邻的**纯 tool_use** assistant 消息。真实历史里 CLI 会把一轮里的
  // 多个工具调用拆成多条 assistant 消息(各含一个 tool_use),例如:
  //   assistant(tool_use A) → assistant(tool_use B) → user(result A | result B)
  // Kimi 的 anthropic 兼容端点转 OpenAI 时,要求每条 assistant(tool_calls) 的
  // 结果紧跟其后 → 两个独立 assistant tool_use 会让第一个的结果错位 → 400
  // "an assistant message with 'tool_calls' must be followed by tool messages
  // responding to each 'tool_call_id'".修法:把相邻的纯 tool_use assistant 消息
  // 合并成一条(Anthropic 规范允许单条 assistant 含多个 tool_use;实测 Kimi
  // 接受单 assistant 多 tool_use + 合并 user)。只合并**不含 text 块**的 assistant,
  // 避免把带正文的轮次捏在一起。
  const isBlockObj = (b) => !!b && typeof b === 'object';
  const isThoughtBlock = (b) => b.type === 'thinking' || b.type === 'redacted_thinking';
  const splitAssistantBlocks = (content) => {
    const thoughts = [], others = [], tools = [];
    for (const b of content) {
      if (!isBlockObj(b)) continue;
      if (b.type === 'tool_use') tools.push(b);
      else if (isThoughtBlock(b)) thoughts.push(b);
      else if (b.type !== 'text') others.push(b);
    }
    return { thoughts, others, tools };
  };
  for (let i = msgs.length - 1; i > 0; i--) {
    const cur = msgs[i], prev = msgs[i-1];
    if (cur?.role !== 'assistant' || prev?.role !== 'assistant') continue;
    if (!Array.isArray(cur.content) || !Array.isArray(prev.content)) continue;
    const prevSplit = splitAssistantBlocks(prev.content);
    const curSplit = splitAssistantBlocks(cur.content);
    const prevHasText = prev.content.some((b) => isBlockObj(b) && b.type === 'text');
    const curHasText = cur.content.some((b) => isBlockObj(b) && b.type === 'text');
    // 两条都必须不含 text 块且至少含 1 个 tool_use；合并保留 thinking / redacted_thinking 与其他非 text 块（思考在前、其余居中、tool_use 在后、不去重）。
    if (curSplit.tools.length === 0 || curHasText) continue;
    if (prevSplit.tools.length === 0 || prevHasText) continue;
    prev.content = [
      ...prevSplit.thoughts,
      ...curSplit.thoughts,
      ...prevSplit.others,
      ...curSplit.others,
      ...prevSplit.tools,
      ...curSplit.tools,
    ];
    msgs.splice(i, 1);
    patched++;
  }
  // r9-fix: 修复"文本 user 夹在 tool_use 和它的 tool_result 之间"的结构。
  // 真实历史里会看到:assistant(tool_use) → user(纯文本"继续") → user(tool_result)。
  // Anthropic 官方允许,但 Kimi 的 anthropic 兼容端点转 OpenAI 时要求 tool 消息
  // 必须紧跟 tool_calls 消息 → 中间插文本就报 400
  // "an assistant message with 'tool_calls' must be followed by tool messages
  // responding to each 'tool_call_id'".修法:把挡在 tool_use 与其 tool_result 之间的
  // 纯文本 user 消息**挪到** tool_result 之后,保持配对相邻。文本内容不丢,
  // 只是位置后移(模型仍看得到)。
  // ⚠️ 触发条件必须极保守:只有当 tool_use 的**下一条**就是纯文本 user(不含
  // tool_result 的 text/string),且再往后的纯文本 user 之后紧跟着含对应
  // tool_result 的 user 时才挪。中间一旦出现 assistant 或含 tool_result 的 user
  // 就立即停 —— 绝不跨过任何 assistant 消息,否则会把别的 tool_use 一起挪走
  // (真机踩过:assistant(tool_use A) → assistant(tool_use B) → user(result A)
  // 的结构被误当成"夹文本",把 tool_use B 挪到错误位置,结构全乱)。
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m?.role !== 'assistant') continue;
    const toolIds = (Array.isArray(m.content) ? m.content : [])
      .filter((c) => c?.type === 'tool_use' && c.id).map((c) => c.id);
    if (toolIds.length === 0) continue;
    // 下一条必须是非 tool_result 的纯文本 user,否则不处理
    const next = msgs[i + 1];
    if (next?.role !== 'user') continue;
    if (Array.isArray(next.content) && next.content.some((c) => c?.type === 'tool_result')) continue;
    if (Array.isArray(next.content) && next.content.some((c) => c?.type === 'tool_use')) continue;
    // 收集从 i+1 起的连续纯文本 user(允许 string 或纯 text 数组)
    const textBlocks = [];
    let j = i + 1;
    while (j < msgs.length) {
      const cand = msgs[j];
      if (cand?.role !== 'user') break;
      const blocks = Array.isArray(cand.content) ? cand.content : [];
      if (blocks.some((c) => c?.type === 'tool_result')) {
        // 这条是含 tool_result 的 user —— 若它含我们的 tool_result,把前面收的文本挪到它后
        if (textBlocks.length > 0 && blocks.some((c) => c?.type === 'tool_result' && toolIds.includes(c.tool_use_id))) {
          msgs.splice(i + 1, textBlocks.length);            // 摘掉纯文本块
          const targetIdx = i + 1;                           // tool_result 所在 user 现在的位置
          msgs.splice(targetIdx + 1, 0, ...textBlocks);      // 插到它之后
          patched += textBlocks.length;
        }
        break;
      }
      const isPureText = typeof cand.content === 'string'
        || (Array.isArray(cand.content) && cand.content.length > 0 && cand.content.every((c) => c?.type === 'text'));
      if (!isPureText) break;
      textBlocks.push(cand);
      j++;
    }
  }

  // 补丁前先收集全部"真实存在的 tool_result id"——在**任意**后续消息里能找到的
  // tool_result 都不算缺失,补丁绝不能给它们插假的(真机踩过:assistant(tool_use A)
  // → assistant(tool_use B) → user(result A) 的结构里,把 A 的 tool_result 在更后面
  // 存在却被当"缺失"提前插假补丁 → Kimi 报 "tool call id Agent:0 is not found")。
  // r26-G2:收集逻辑抽成共用纯函数 collectRealToolResultIds(openai-proxy 同 import),
  // 行为不变。
  const realResultIds = collectRealToolResultIds(msgs);

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m?.role !== 'assistant') continue;
    const toolUses = Array.isArray(m.content)
      ? m.content.filter((c) => c?.type === 'tool_use' && c.id)
      : [];
    if (toolUses.length === 0) continue;

    // 找下一条 user message,看它的 content 是不是包含 tool_result for 每个 id
    const next = msgs[i + 1];
    const nextResults = (next?.role === 'user' && Array.isArray(next.content))
      ? new Set(next.content.filter((c) => c?.type === 'tool_result' && c.tool_use_id).map((c) => c.tool_use_id))
      : new Set();
    const missing = toolUses.filter((tu) => !nextResults.has(tu.id) && !realResultIds.has(tu.id));
    if (missing.length === 0) continue;

    // 补 tool_result:就近合并到下一条 user(如果它已经是 user 的话),否则插入新 user
    const stubs = missing.map((tu) => ({
      type: 'tool_result',
      tool_use_id: tu.id,
      content: '(tool result fed via system context)',
    }));
    if (next?.role === 'user') {
      next.content = Array.isArray(next.content) ? [...stubs, ...next.content] : stubs.concat([{ type: 'text', text: String(next.content || '') }]);
    } else {
      msgs.splice(i + 1, 0, { role: 'user', content: stubs });
    }
    patched += missing.length;
  }

  if (patched === 0) return body;
  if (process.env.CGUI_PROXY_DEBUG) {
    process.stderr.write(`[anthropic-proxy] patched ${patched} missing tool_result(s)\n`);
  }
  return Buffer.from(JSON.stringify(parsed));
}

// r328b/r350: 收到严格验签 Anthropic 中转返回 HTTP 400 思考签名错误时，双语序思考语境判定（允许点号路径、
// 同行间距 <= 80、不误伤 HMAC/JWT 等非思考签名 400），同步剥离历史全部 thinking 与 redacted_thinking 块、
// 剔除变空消息并合并因此产生的相邻同角色消息，用于同 Key 原地单次重试（保留请求顶层 thinking 开关）。
const THINKING_SIG_PAIR_RE = /\b(?:redacted_)?thinking\b[^\r\n]{0,80}\bsignature\b|\bsignature\b[^\r\n]{0,80}\b(?:redacted_)?thinking\b/i;
const THINKING_SIG_REASON_RE = /\b(?:required|empty|invalid|blank|missing|mismatch|malformed|corrupt(?:ed)?|unrecognized|cannot be empty)\b/i;
export const isThinkingSignature400 = (s) => String(s ?? '')
  .split(/\r?\n|\r/)
  .some((line) => THINKING_SIG_PAIR_RE.test(line) && THINKING_SIG_REASON_RE.test(line));

export function stripAllThinkingFromAnthropicBody(body) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf-8')); } catch { return { changed: false, empty: false, body }; }
  if (!parsed || !Array.isArray(parsed.messages)) return { changed: false, empty: false, body };

  let changed = false;
  const nextMsgs = [];
  for (const m of parsed.messages) {
    if (!m || typeof m !== 'object') continue;
    if (!Array.isArray(m.content)) {
      nextMsgs.push(m);
      continue;
    }
    const kept = m.content.filter((c) => !(c && typeof c === 'object' && (c.type === 'thinking' || c.type === 'redacted_thinking')));
    if (kept.length !== m.content.length) changed = true;
    if (kept.length === 0) continue;
    nextMsgs.push({ ...m, content: kept });
  }
  if (!changed) return { changed: false, empty: false, body };

  const merged = [];
  for (const m of nextMsgs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      const a = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: String(prev.content ?? '') }];
      const b = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }];
      prev.content = [...a, ...b];
    } else {
      merged.push(m);
    }
  }

  if (merged.length === 0) return { changed: true, empty: true, body };
  parsed.messages = merged;
  return { changed: true, empty: false, body: Buffer.from(JSON.stringify(parsed)) };
}
// (保证既有 normalize/user_id 的「无改动就不重写 body」性质不被本功能破坏)。
// 响应透传不在此处理:Anthropic 形态上游会看到映射后的模型,响应里的 model 因此是
// 上游模型名(与 OpenAI 代理回译路径不同,见验收报告偏差说明)。
function applyModelFallbackToBody(body, up) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf-8')); } catch { return body; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
  const requested = parsed.model;
  const effective = resolveUpstreamModel(requested, up); // r151q:目标与保护名单跟随用户级 settings
  if (effective === requested) return body;
  noteModelFallback(requested, effective);
  parsed.model = effective;
  return Buffer.from(JSON.stringify(parsed));
}

async function handle(req, clientRes) {
  const startedAt = Date.now(); // r240:从代理收到请求起计时(超过 10 秒才决定回错误的,一律别重试)
  const gate = inspectProxyRequest(req, { protocol: 'anthropic', boundPort });
  if (gate.action === 'reject') {
    writeProxyRejection(clientRes, gate);
    return;
  }
  const routeEntry = gate.action === 'isolated' ? gate.entry : null;
  const effectiveUrl = routeEntry ? gate.strippedUrl : req.url;
  const effectivePathname = routeEntry ? gate.strippedPathname : gate.rawPathname;
  const effectiveQuery = gate.rawQuery || '';
  const providerFp = routeEntry ? routeEntry.providerFp : '';

  const isMessagesPost = req.method === 'POST' && effectivePathname === '/v1/messages';
  // 快照 upstream:分支 A 仅取不可变 routeEntry.upstream（零读模块级 upstream），分支 B 取全局 upstream。
  const up = routeEntry ? routeEntry.upstream : upstream;
  if (!up) {
    if (isMessagesPost) {
      const tr = requestTraceStore.beginRequestTrace({
        protocol: 'anthropic',
        transport: 'anthropic_messages',
        providerName: 'Anthropic 透传代理',
        upstreamUrl: '',
        bodyBytes: 0,
        startedAt,
      });
      tr.finish({
        status: 'error',
        httpStatus: 503,
        errorCategory: 'upstream_unconfigured',
        errorSummary: 'anthropic upstream not configured',
      });
    }
    clientRes.writeHead(503, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'anthropic upstream not configured' } }));
    return;
  }

  let body = (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')
    ? await readBody(req)
    : undefined;

  // r11-⑨:count_tokens —— 先透传当前 upstream(2s 短超时;anthropic 协议中转可能真支持),
  // 上游 404/4xx/超时/网络错/响应缺 input_tokens → 本地估算回退(与 CLI 第三方本地估算
  // 同口径的字符启发式)。目标:第三方精确上下文计算秒级成功,永不 8s 干等 504。
  // 红线:只转发到当前 up.baseURL,不发往任何其他地址。
  const pool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.authToken, apiKeys: up.apiKeys, strategy: up.keyPoolStrategy });
  const allSecrets = pool.getAllSecrets();
  const singleKeyMode = pool.isSingleKeyMode();
  const maxDistinctKeys = singleKeyMode ? 1 : Math.min(pool.getEnabledCount(), MAX_DISTINCT_KEYS_PER_REQ);

  if (isCountTokensRequest(req.method, effectiveUrl)) {
    const respond = (obj) => {
      clientRes.writeHead(200, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify(obj));
    };
    let parsedBody = {};
    try { parsedBody = JSON.parse(body.toString('utf-8')) || {}; } catch {}
    try {
      const enabledSlots = pool.getEnabledSlots();
      const ctKey = enabledSlots.find((s) => s.isPrimary)?.key || enabledSlots[0]?.key || up.authToken;
      const ctHeaders = {
        ...(routeEntry?.customHeaders || null),
        'content-type': req.headers['content-type'] || 'application/json',
        'x-api-key': ctKey,
        'authorization': `Bearer ${ctKey}`,
        'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
      };
      if (req.headers['anthropic-beta']) ctHeaders['anthropic-beta'] = req.headers['anthropic-beta'];
      const ctIncomingAe = typeof req.headers['accept-encoding'] === 'string'
        ? req.headers['accept-encoding'].trim().toLowerCase()
        : '';
      if (readDisableResponseCompressionSync() || ctIncomingAe === 'identity') {
        ctHeaders['accept-encoding'] = 'identity';
      }
      stripInternalPurposeHeader(ctHeaders);
      const ctUrl = routeEntry
        ? buildSafeUpstreamUrl(up.baseURL, effectivePathname, effectiveQuery)
        : (up.baseURL + effectiveUrl);
      const ctFetch = await safeUpstreamFetch(
        ctUrl,
        { method: 'POST', headers: ctHeaders, body },
        { routeEntry, timeoutMs: COUNT_TOKENS_UPSTREAM_TIMEOUT_MS, fetchImpl: undiciFetch },
      );
      if (!ctFetch.redirectBlocked && ctFetch.response?.ok) {
        const upstreamCount = parseUpstreamCountTokens(await ctFetch.response.text());
        if (upstreamCount) recordCountTokensOutcome({ providerFp, model: parsedBody.model, estimated: false, inputTokens: upstreamCount.input_tokens });
        if (upstreamCount) return respond(upstreamCount);
      }
    } catch { /* 超时/网络错/3xx 拦截 → 本地估算回退；count_tokens 探测不调用 pool.markFailure */ }
    const estimatedBody = { ...estimateInputTokens(parsedBody), estimated: true };
    recordCountTokensOutcome({ providerFp, model: parsedBody.model, estimated: true, inputTokens: estimatedBody.input_tokens });
    return respond(estimatedBody);
  }

  // 仅对 /v1/messages 做规范化(其他端点不动)
  let trace = null;
  let wantStream = false;
  const baseSecretList = allSecrets.length ? allSecrets : [up.authToken].filter(Boolean);
  const secretList = routeEntry
    ? [...new Set([...baseSecretList, routeEntry.capToken, routeEntry.reqSecret].filter(Boolean))]
    : baseSecretList;
  const url = routeEntry
    ? buildSafeUpstreamUrl(up.baseURL, effectivePathname, effectiveQuery)
    : (up.baseURL + effectiveUrl);
  if (isMessagesPost) {
    const rawBytes = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body || ''), 'utf8');
    let origParsed = null;
    try { origParsed = body ? JSON.parse(body.toString('utf-8')) : null; } catch {}
    const origRequestedModel = typeof origParsed?.model === 'string' ? origParsed.model : null;
    const effModel = origRequestedModel ? resolveUpstreamModel(origRequestedModel, up) : null;
    wantStream = origParsed?.stream === true;
    trace = requestTraceStore.beginRequestTrace({
      protocol: 'anthropic',
      transport: 'anthropic_messages',
      providerName: up.providerName || 'Anthropic 透传代理',
      upstreamUrl: url,
      requestedModel: origRequestedModel,
      effectiveModel: effModel,
      requestBody: origParsed,
      bodyBytes: rawBytes,
      startedAt,
      secrets: secretList,
    });
    origParsed = null;
  }
  if (body && effectivePathname && effectivePathname.includes('/v1/messages') && req.method === 'POST') {
    // r151m:转发前把 body.model 按当前 provider 的 models/defaultModel 兜底映射,
    // 与下面两个 normalize 同段处理(只改写上游请求体,响应仍透传)。
    body = applyModelFallbackToBody(body, up);
    body = normalizeMessagesForCompat(body);
    // r89-A5:归一 metadata.user_id 里每会话都变的 session_id —— DeepSeek 拿 user_id 整串
    // 做 KVCache 隔离键,不归一则每个新会话的系统提示+工具前缀都从零缓存(V3 实测)。
    // 官方上游在函数里被判掉,一字不动。
    body = normalizeUserIdInBody(body, up.baseURL);
  }

  // Build a CLEAN header set. The CLI's incoming Authorization / x-api-key / Host are
  // DROPPED and only the immutable provider snapshot credentials are injected upstream.
  const incomingAe = typeof req.headers['accept-encoding'] === 'string'
    ? req.headers['accept-encoding'].trim().toLowerCase()
    : '';
  const disableCompression = readDisableResponseCompressionSync() || incomingAe === 'identity';

  const makeAuthHeaders = (token) => {
    const h = {
      ...(routeEntry?.customHeaders || null),
      'content-type': req.headers['content-type'] || 'application/json',
      'x-api-key': token,
      'authorization': `Bearer ${token}`,
      'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
    };
    if (req.headers['anthropic-beta']) h['anthropic-beta'] = req.headers['anthropic-beta'];
    if (req.headers['accept']) h['accept'] = req.headers['accept'];
    if (disableCompression) h['accept-encoding'] = 'identity';
    return stripInternalPurposeHeader(h);
  };
  // r240/r255/r328: 整池全量凭证打码（含已停用备用 Key）
  const matcher = compileSecretMatcher(secretList);
  let clientGone = Boolean(clientRes.destroyed && !clientRes.writableEnded);
  let onClientClose = null;
  let activeAc = null;
  const ctx = {
    secrets: secretList,
    matcher,
    startedAt,
    singleKeyMode,
    failoverTried: 0,
    trace,
    setOnClientClose: (fn) => {
      onClientClose = fn;
      if (clientGone && fn) { try { fn(); } catch {} }
    },
  };

  clientRes.once('finish', () => {
    if (!trace) return;
    const code = Number.isInteger(clientRes.statusCode) ? clientRes.statusCode : 200;
    if (code >= 400) {
      trace.finish({ status: 'error', httpStatus: code, errorCategory: 'unknown', errorSummary: `HTTP ${code}` });
    } else {
      trace.finish({ status: 'ok', httpStatus: code });
    }
  });
  clientRes.on('close', () => {
    if (clientRes.writableEnded) return;
    clientGone = true;
    activeAc?.abort();
    if (onClientClose) { try { onClientClose(); } catch {} }
    trace?.finish({ status: 'aborted' });
  });
  if (clientGone) {
    trace?.finish({ status: 'aborted' });
    return;
  }

  let slot = null;
  if (!singleKeyMode) {
    slot = pool.pick();
    if (!slot) {
      const exh = pool.getExhaustedResponse();
      if (exh) {
        trace?.finish({
          status: 'error',
          httpStatus: exh.status,
          errorCategory: exh.category,
          errorSummary: exh.message,
        });
        const eh = { 'x-cgui-error-category': exh.category };
        if (exh.retryAfterSec) eh['Retry-After'] = String(exh.retryAfterSec);
        sendUpstreamError(clientRes, {
          status: exh.status,
          message: exh.message,
          noRetry: exh.noRetry,
          secrets: matcher,
          headers: eh,
        });
        return;
      }
      slot = { id: 'primary', key: up.authToken, epoch: 0, index: 0 };
    }
  } else {
    slot = pool.pick() || { id: 'primary', key: up.authToken, epoch: 0, index: 0 };
  }

  const breakerWasOpen = !singleKeyMode && pool.isForbiddenBreakerOpen();
  const triedKeyIds = new Set();
  let totalAttempts = 0;
  let failoverTried = 0;
  let thinkingStrippedRetry = false;
  let currentBody = body;

  const canTryNextKey = (diag) => {
    if (clientGone || singleKeyMode || !isMessagesPost || !diag.failoverable) return false;
    if (totalAttempts >= MAX_TOTAL_UPSTREAM_ATTEMPTS) return false;
    if (triedKeyIds.size >= maxDistinctKeys) return false;
    if (breakerWasOpen && diag.category === 'auth_forbidden' && !diag.isAccountSuspended) return false;
    if (pool.isForbiddenBreakerOpen() && diag.category === 'auth_forbidden' && !diag.isAccountSuspended) return false;
    if (FAILOVER_BUDGET_MS - (Date.now() - startedAt) <= 1000) return false;
    return true;
  };

  let lastErrorState = null;
  for (;;) {
    if (clientGone) return;
    if (totalAttempts >= MAX_TOTAL_UPSTREAM_ATTEMPTS) break;

    const baseHeadersTimeout = resolveUpstreamHeadersTimeoutMs();
    const remBudget = FAILOVER_BUDGET_MS - (Date.now() - startedAt);
    if (failoverTried > 0 && remBudget <= 0) break;
    const timeoutMs = failoverTried > 0
      ? Math.max(100, Math.min(baseHeadersTimeout, remBudget))
      : baseHeadersTimeout;

    triedKeyIds.add(slot.id);
    totalAttempts += 1;
    ctx.failoverTried = failoverTried;
    const pickedSlot = slot;
    ctx.onSuccess = () => { pool.markSuccess(pickedSlot.id, pickedSlot.epoch); };
    trace?.recordAttempt({
      slotIndex: pickedSlot.index,
      hasKey: Boolean(pickedSlot.key),
      upstreamUrl: url,
      transport: 'anthropic_messages',
    });

    let upstreamResp;
    let fetchOutcome;
    const ac = new AbortController();
    activeAc = ac;
    try {
      fetchOutcome = await safeUpstreamFetch(
        url,
        {
          method: req.method,
          headers: makeAuthHeaders(pickedSlot.key),
          body: currentBody,
        },
        {
          routeEntry,
          externalSignal: ac.signal,
          timeoutMs,
          fetchImpl: undiciFetch,
        },
      );
    } catch (err) {
      if (clientGone) return;
      if (routeEntry?.revoked || err?.code === 'ERR_ROUTE_REVOKED') {
        trace?.finish({ status: 'error', httpStatus: 403, errorCategory: 'route_revoked', errorSummary: 'session route revoked' });
        writeProxyRejection(clientRes, { status: 403, message: 'Forbidden session route' });
        return;
      }
      if (typeof err?.upstreamHeadersTimeoutMs === 'number' || isUpstreamHeadersTimeoutError(err)) {
        const msg = formatUpstreamHeadersTimeoutMessage(timeoutMs);
        trace?.finish({ status: 'error', httpStatus: 502, errorCategory: 'headers_timeout', errorSummary: msg });
        sendUpstreamError(clientRes, {
          status: 502,
          message: msg,
          noRetry: true,
          secrets: matcher,
          headers: buildDiagHeaders({ category: 'headers_timeout' }, failoverTried),
        });
        return;
      }
      const kind = fetchFailureKind(err);
      if (isMessagesPost && kind === 'reset' && !clientGone && !routeEntry?.revoked) {
        let model;
        try { const m = JSON.parse(String(body)).model; if (typeof m === 'string') model = m; } catch {}
        const probeHeaders = {
          ...(routeEntry?.customHeaders || null),
          'content-type': 'application/json',
          'x-api-key': pickedSlot.key,
          'authorization': `Bearer ${pickedSlot.key}`,
          'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
        };
        if (disableCompression) probeHeaders['accept-encoding'] = 'identity';
        stripInternalPurposeHeader(probeHeaders);
        const probeUrl = routeEntry
          ? buildSafeUpstreamUrl(up.baseURL, '/v1/messages')
          : (up.baseURL + '/v1/messages');
        const probe = await probeUpstreamAuth(probeUrl, probeHeaders, model, { routeEntry });
        if (probe) {
          const pText = probe.body.toString('utf8');
          const pReason = pText.trim() ? reasonFromBodyText(pText, matcher) : { message: '', codes: [] };
          const pDiag = diagnoseUpstreamError({ status: probe.status, message: pReason.message, codes: pReason.codes, contentType: probe.contentType || 'application/json', startedAt });
          pool.markFailure(pickedSlot.id, { category: pDiag.category, keyStateHint: pDiag.keyStateHint, retryAfterMs: pDiag.retryAfterMs, isAccountSuspended: pDiag.isAccountSuspended });
          trace?.finish({
            status: 'error',
            httpStatus: pDiag.status,
            errorCategory: pDiag.category,
            errorSubKind: pDiag.subKind,
            errorSummary: pReason.message || `HTTP ${probe.status}`,
          });
          respondErrorBody(clientRes, probe.status, probe.contentType || 'application/json', probe.body, false, ctx, buildDiagHeaders(pDiag, failoverTried), pDiag);
          return;
        }
      }
      const diag = diagnoseUpstreamError({ status: 502, fetchKind: kind, startedAt });
      const noRetry = fetchFailureNoRetry(kind) || diag.noRetry;
      const msg = 'upstream fetch failed: ' + (err?.message || '');
      trace?.finish({ status: 'error', httpStatus: 502, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        message: msg,
        noRetry,
        secrets: matcher,
        headers: buildDiagHeaders(diag, failoverTried),
      });
      return;
    }

    if (fetchOutcome.redirectBlocked) {
      const msg = `上游返回重定向（HTTP ${fetchOutcome.status}），代理已拒绝跟随`;
      trace?.finish({ status: 'error', httpStatus: 502, errorCategory: 'upstream_redirect_blocked', errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        message: msg,
        noRetry: true,
        secrets: matcher,
        headers: buildDiagHeaders({ category: 'upstream_redirect_blocked' }, failoverTried),
      });
      return;
    }
    upstreamResp = fetchOutcome.response;

    trace?.markHeaders();
    const ct = upstreamResp.headers.get('content-type') || 'application/json';

    if (!upstreamResp.ok) {
      const { buf, overflow } = await readCapped(upstreamResp.body);
      if (clientGone) return;
      const errText = buf.toString('utf8');
      const reason = reasonFromBodyText(errText, matcher);
      const diag = diagnoseUpstreamError({
        status: upstreamResp.status,
        message: reason.message,
        codes: reason.codes,
        contentType: ct,
        headers: upstreamResp.headers,
        startedAt,
      });
      const extraHeaders = buildDiagHeaders(diag, failoverTried);
      if (diag.category === 'rate_limited' && diag.retryAfterMs) {
        extraHeaders['Retry-After'] = String(Math.max(1, Math.ceil(diag.retryAfterMs / 1000)));
      }
      lastErrorState = { status: upstreamResp.status, ct, buf, overflow, extraHeaders, diag, message: reason.message };
      // r328b: 跨 Provider 切回严格验签的第三方 Anthropic 中转遇 400 思考签名错误时，
      // 同 Key 反应式剥离全部历史 thinking 块、剔除变空消息并合并相邻同角色后重试 1 次（不标 Key 故障）。
      if (
        isMessagesPost
        && upstreamResp.status === 400
        && !thinkingStrippedRetry
        && totalAttempts < MAX_TOTAL_UPSTREAM_ATTEMPTS
        && (failoverTried === 0 || (FAILOVER_BUDGET_MS - (Date.now() - startedAt)) > 1000)
        && isThinkingSignature400(`${reason.message}\n${errText}`.slice(0, 4096))
      ) {
        const stripped = stripAllThinkingFromAnthropicBody(currentBody);
        if (stripped.changed && !stripped.empty) {
          thinkingStrippedRetry = true;
          currentBody = stripped.body;
          continue;
        }
      }
      if (isMessagesPost) {
        pool.markFailure(pickedSlot.id, {
          category: diag.category,
          keyStateHint: diag.keyStateHint,
          retryAfterMs: diag.retryAfterMs,
          isAccountSuspended: diag.isAccountSuspended,
        });
        if (canTryNextKey(diag)) {
          const next = pool.pick({ excludeIds: triedKeyIds });
          if (next) { slot = next; failoverTried += 1; continue; }
        }
      }
      trace?.finish({
        status: 'error',
        httpStatus: diag.status,
        errorCategory: diag.category,
        errorSubKind: diag.subKind,
        errorSummary: reason.message,
      });
      respondErrorBody(clientRes, upstreamResp.status, ct, buf, overflow, ctx, extraHeaders, diag);
      return;
    }

    if (isMessagesPost) {
      let preStreamErr = null;
      const innerCtx = {
        ...ctx,
        onPreStreamError: (obj, overrideStatus = null) => {
          preStreamErr = { obj, overrideStatus };
        },
      };
      await respondMessagesOk(upstreamResp, clientRes, ct, wantStream, innerCtx);
      if (preStreamErr) {
        const rawHit = extractUpstreamError(preStreamErr.obj);
        const hit = (rawHit && isMeaningfulStructuredError(rawHit, preStreamErr.obj))
          ? rawHit
          : { codeStatus: null, message: summarizeUpstreamBody(preStreamErr.obj, matcher), codes: [] };
        const effCodeStatus = preStreamErr.overrideStatus ?? hit.codeStatus;
        const diag = diagnoseUpstreamError({
          status: 200,
          codeStatus: effCodeStatus,
          message: hit.message,
          codes: hit.codes,
          contentType: 'application/json',
          notReply: false,
          startedAt,
        });
        const extraHeaders = buildDiagHeaders(diag, failoverTried);
        const rewrite = diag.status !== 429 ? normalizeContextOverflow : undefined;
        lastErrorState = {
          directError: { status: diag.status, message: hit.message, noRetry: diag.noRetry, rewrite, headers: extraHeaders, category: diag.category, subKind: diag.subKind },
        };
        pool.markFailure(pickedSlot.id, {
          category: diag.category,
          keyStateHint: diag.keyStateHint,
          retryAfterMs: diag.retryAfterMs,
          isAccountSuspended: diag.isAccountSuspended,
        });
        if (canTryNextKey(diag)) {
          const next = pool.pick({ excludeIds: triedKeyIds });
          if (next) { slot = next; failoverTried += 1; continue; }
        }
        trace?.finish({
          status: 'error',
          httpStatus: diag.status,
          errorCategory: diag.category,
          errorSubKind: diag.subKind,
          errorSummary: hit.message,
        });
        sendUpstreamError(clientRes, {
          status: diag.status,
          message: hit.message,
          noRetry: diag.noRetry,
          secrets: matcher,
          rewrite,
          headers: extraHeaders,
        });
      }
      return;
    }

    clientRes.writeHead(upstreamResp.status, { 'Content-Type': ct, 'Cache-Control': 'no-cache' });
    if (!upstreamResp.body) { clientRes.end(); return; }
    const reader = upstreamResp.body.getReader();
    let streamDone = false;
    let cancelPromise = null;
    const cancelOnce = () => {
      if (cancelPromise) return cancelPromise;
      try { cancelPromise = Promise.resolve(reader.cancel()).catch(() => {}); }
      catch { cancelPromise = Promise.resolve(); }
      return cancelPromise;
    };
    ctx.setOnClientClose(() => { if (!streamDone) cancelOnce(); });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { streamDone = true; break; }
        clientRes.write(Buffer.from(value));
      }
    } catch { /* upstream aborted mid-stream */ } finally {
      ctx.setOnClientClose(null);
      if (!streamDone || cancelPromise) await cancelOnce();
      try { reader.releaseLock(); } catch {}
    }
    try { clientRes.end(); } catch {}
    return;
  }

  if (!clientGone && !clientRes.writableEnded) {
    if (lastErrorState?.directError) {
      trace?.finish({
        status: 'error',
        httpStatus: lastErrorState.directError.status,
        errorCategory: lastErrorState.directError.category || 'unknown',
        errorSubKind: lastErrorState.directError.subKind || null,
        errorSummary: lastErrorState.directError.message,
      });
      sendUpstreamError(clientRes, { ...lastErrorState.directError, secrets: matcher });
    } else if (lastErrorState) {
      trace?.finish({
        status: 'error',
        httpStatus: lastErrorState.diag?.status ?? lastErrorState.status,
        errorCategory: lastErrorState.diag?.category || 'unknown',
        errorSubKind: lastErrorState.diag?.subKind || null,
        errorSummary: lastErrorState.message || '',
      });
      respondErrorBody(clientRes, lastErrorState.status, lastErrorState.ct, lastErrorState.buf, lastErrorState.overflow, ctx, lastErrorState.extraHeaders, lastErrorState.diag);
    } else {
      trace?.finish({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'unknown',
        errorSummary: 'upstream retry attempts exhausted',
      });
      sendUpstreamError(clientRes, {
        status: 502,
        message: 'upstream retry attempts exhausted',
        noRetry: true,
        secrets: matcher,
        headers: buildDiagHeaders({ category: 'unknown' }, failoverTried),
      });
    }
  }
}

// r240/r328:服务商的错误体(非 2xx,或鉴权探测得到的 401/403)；状态码与 x-should-retry 严格与 diagnoseUpstreamError 一致。
function respondErrorBody(clientRes, upstreamStatus, ct, buf, overflow, ctx, extraHeaders = {}, preDiag = null) {
  const secretArg = ctx.matcher || ctx.secrets;
  const text = buf.toString('utf8');
  const parsed = overflow ? null : parseJsonRedacted(text, secretArg);
  const obj = parsed && isPlainObject(parsed.value) ? parsed.value : null;
  const rawHit = obj && extractUpstreamError(obj);
  const reason = (rawHit && isMeaningfulStructuredError(rawHit, obj)) ? rawHit : reasonFromBodyText(text, secretArg);
  const diag = preDiag || diagnoseUpstreamError({
    status: upstreamStatus,
    message: reason.message,
    codes: reason.codes,
    contentType: ct,
    headers: extraHeaders,
    startedAt: ctx.startedAt,
  });
  const rewrite = diag.status === 400 || diag.status === 413 ? normalizeContextOverflow : undefined;
  const mergedHeaders = { 'Cache-Control': 'no-cache', ...extraHeaders };
  if (obj && obj.type === 'error' && isPlainObject(obj.error) && typeof obj.error.type === 'string') {
    let changed = parsed.changed;
    if (typeof obj.error.message === 'string') {
      const fin = finalizeMessage(obj.error.message, secretArg, rewrite);
      if (fin !== obj.error.message) { obj.error.message = fin; changed = true; }
    }
    let out = null;
    try { out = changed ? JSON.stringify(obj) : text; } catch {}
    if (out !== null && !textHasSecret(out, secretArg)) {
      try {
        clientRes.writeHead(diag.status, { 'Content-Type': /json/i.test(ct) ? ct : 'application/json', ...mergedHeaders, ...(diag.noRetry ? { 'x-should-retry': 'false' } : {}) });
        clientRes.end(changed ? out : buf);
      } catch { /* 调用方已断开 */ }
      return;
    }
    sendUpstreamError(clientRes, { status: diag.status, message: reason.message, type: obj.error.type, noRetry: diag.noRetry, secrets: secretArg, rewrite, headers: mergedHeaders });
    return;
  }
  sendUpstreamError(clientRes, { status: diag.status, message: reason.message, noRetry: diag.noRetry, secrets: secretArg, rewrite, headers: mergedHeaders });
}

const parseOrUndefined = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

// SSE 的行尾(\r\n、\r、\n,命令行的解析器三种都认)与空行(两个行尾相连,分隔事件块)。只向前扫,不生成整段数组。
// 单独的 \r 后面不能紧跟 \n:否则回溯时会把一个 \r\n 拆成两个行尾,当成空行。
const SSE_BLOCK_END_RE = /(?:\r\n|\r(?!\n)|\n)(?:\r\n|\r(?!\n)|\n)/g;
const SSE_LINE_END_RE = /\r\n|\r|\n/g;
// s 里从 from 起的下一个事件块边界:{ end: 块结束位置, next: 分隔之后的位置 };没有返回 null。
function nextBlockEnd(s, from) {
  SSE_BLOCK_END_RE.lastIndex = from;
  const m = SSE_BLOCK_END_RE.exec(s);
  return m ? { end: m.index, next: m.index + m[0].length } : null;
}
// 一个事件块:event 名、data(多行按换行拼接,字段值去掉开头一个空格;没有 data 行为 null)、既不是字段行也不是注释的
// 其它行的码元数 junk。junk 超过 junkLimit 就不再往下看(构造的超长块不逐行走完)。
function readSseBlock(block, junkLimit = Infinity) {
  let event = '';
  const data = [];
  let junk = 0;
  for (let pos = 0; ;) {
    SSE_LINE_END_RE.lastIndex = pos;
    const m = SSE_LINE_END_RE.exec(block);
    const line = block.slice(pos, m ? m.index : block.length);
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
    else if (line !== '' && line[0] !== ':' && !/^(id|retry):/.test(line)) { junk += line.length; if (junk > junkLimit) break; }
    if (!m) break;
    pos = m.index + m[0].length;
  }
  return { event, data: data.length ? data.join('\n') : null, junk };
}

// 透传时的打码(r240 安全审计重要 1;安全复审 R240-8 推广到流里任何位置的块;r255 统一收口至 4 阶段流水线)。
const NORMAL_EVENT_TYPES = new Set(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop', 'ping']);
const SSE_DATA_CONT_RE = /(?:\r\n|\r|\n)data: ?/g;
// 致命 2: 跳过多行 data: 间夹杂的任意非 data: 行(含 foo: bar、无冒号 data、注释及控制字段行)
const SSE_INTERLEAVED_SKIP_RE = /(?:\r\n|\r|\n)(?!data:)[^\r\n]*(?=\r\n|\r|\n)/g;
const SSE_INTERLEAVED_TEST_RE = /(?:\r\n|\r|\n)(?!data:)[^\r\n]+(?=\r\n|\r|\n)/;
// 致命 1/2: 批快路径遇 OSC/DCS/SOS/PM/APC 引导符, 或同时含 <(含 \u003c/%3c) 与 !(含 \u0021/%21) 即降级逐块慢路径
const BATCH_ESC_SEQ_RE = /[\u0090\u0098\u009D\u009E\u009F]|\u001B[\]PX^_]|\\u00(?:1[bB]|9[08dDeEfF])|%1[bB]|%[cC]2%9[08dDeEfF]/;
const BATCH_LT_RE = /<|\\u003[cC]|%3[cC]/;
const BATCH_BANG_RE = /!|\\u0021|%21/;
function batchNeedsSlowPath(batchUtf8) {
  return BATCH_ESC_SEQ_RE.test(batchUtf8) || (BATCH_LT_RE.test(batchUtf8) && BATCH_BANG_RE.test(batchUtf8));
}
// 致命 3 / 四轮 F1: 进入 oversized 后仅允许单行 data: 负载延续, 禁止块内出现任何后续非空行,
// 同时拦截未转义的 "type":"error" 与 "error":(含 \uXXXX 写法)
const OVERSIZED_ANY_NEXT_LINE_RE = /(?:\r\n|\r|\n)[^\r\n]/;
const OVERSIZED_ERROR_FIELD_RE = /(?<!\\)"(?:type"\s*:\s*"error"|error"\s*:)/;
const JSON_U_ESCAPED_RE = /(\\+)u([0-9a-fA-F]{4})/g;
const JSON_WS_STRIP_RE = /[ \t\r\n]+/g;
const FIRST_DATA_LINE_RE = /(?:^|\r\n|\r|\n)data:[^\r\n]*/;
// 重要 1: 顶层 JSON 前 256 字节内匹配未转义 "type" 与 "error", 兼容 {"index":0,"type":"content_block_delta"} 等键序
const DATA_TYPE_HEAD_RE = /^\s*\{[^{}]{0,256}(?<!\\)"type"\s*:\s*"([^"]+)"/;
const DATA_ERROR_HEAD_RE = /^\s*\{[^{}]{0,256}(?<!\\)"error"\s*:/;
const SMALL_CHUNK_SCAN_THRESHOLD = 4096;

function isLineBreakCode(c) {
  return c === 0x0a || c === 0x0d;
}

// 建议 2: latin1 按步长切片转 UTF-8 时, 若切点落在 UTF-8 续字节(0x80..0xBF)上, 最多向前回退 3 字节防 \uFFFD
function alignUtf8Boundary(binStr, minStart, targetEnd) {
  if (targetEnd >= binStr.length || targetEnd <= minStart) return targetEnd;
  if ((binStr.charCodeAt(targetEnd) & 0xc0) !== 0x80) return targetEnd;
  let end = targetEnd;
  let back = 0;
  while (end > minStart && back < 3 && (binStr.charCodeAt(end) & 0xc0) === 0x80) {
    end--;
    back++;
  }
  return end > minStart ? end : targetEnd;
}

// 检查 latin1 串末尾是否截断了未完结的 UTF-8 多字节序列, 返回完整前缀长度(最多回退 3 字节)
function trimIncompleteUtf8Tail(binStr) {
  const len = binStr.length;
  if (len === 0) return 0;
  for (let back = 1; back <= 3 && back <= len; back++) {
    const b = binStr.charCodeAt(len - back);
    if (b < 0x80) return len; // ASCII, 完整
    if ((b & 0xc0) === 0x80) continue; // 续字节, 继续向左找引导字节
    const expected = b >= 0xf0 ? 4 : (b >= 0xe0 ? 3 : (b >= 0xc0 ? 2 : 1));
    return back < expected ? len - back : len;
  }
  return len;
}

// 仅解码前导奇数个反斜杠的 \uXXXX, 避免将字面 \\u0022error\\u0022: 误解码为 "error":
function decodeOddJsonUnicode(s) {
  return s.replace(JSON_U_ESCAPED_RE, (m, slashes, hex) => {
    if ((slashes.length & 1) === 0) return m;
    return slashes.slice(0, -1) + String.fromCharCode(parseInt(hex, 16));
  });
}

function hasErrorField(winUtf8) {
  if (OVERSIZED_ERROR_FIELD_RE.test(winUtf8)) return true;
  if (winUtf8.indexOf('\\u') !== -1) {
    const dec = decodeOddJsonUnicode(winUtf8);
    if (OVERSIZED_ERROR_FIELD_RE.test(dec)) return true;
  }
  return false;
}

// 复用 upstream-errors.js 单一事实来源的同源保坐标安全切点(终结分散手写正则与全部编码/零宽混排绕过)
function findSafeTailSplit(s) {
  return findNormalizedTailSplit(s, 256);
}

// 互不锁死的多轨互补可见滑窗(六/八轮致命 1):
// 轨 A1(visCarryOsc, mode:'osc'): 专管跨片 >4096B OSC, 永不被前文未闭合 DCS/SOS/PM/APC 锁死;
// 轨 A2(visCarryDcs, mode:'dcs'): 专管跨片 >4096B DCS/SOS/PM/APC, 永不被前文未闭合 OSC 锁死;
// 轨 A3(visCarry, mode:'all'): 覆盖跨片混合 OSC + DCS;
// 轨 B(visCarryStateless, mode:'none'): 永不锁死 OSC/DCS, 同时完整保留 CSI/nF 跨片态与有界 htmlPending;
// 轨 C(visCarryKeep): 保留注释与 OSC/DCS 载荷正文。
function createVisibleWindowState() {
  return {
    visCarryOsc: '',
    visCarryDcs: '',
    visCarry: '',
    visCarryStateless: '',
    visCarryKeep: '',
    rawTail: '',
    escStateOsc: { inEscString: 0, mode: 'osc', htmlPending: '' },
    escStateDcs: { inEscString: 0, mode: 'dcs', htmlPending: '' },
    escState: { inEscString: 0, mode: 'all', htmlPending: '' },
    escStateNone: { inEscString: 0, mode: 'none', htmlPending: '' },
  };
}

function feedVisibleWindow(pieceUtf8, visState, matcher) {
  const combined = visState.rawTail + pieceUtf8;
  if (!combined) return false;
  let cut = findSafeTailSplit(combined);
  if (cut === 0 && combined.length > 256) cut = combined.length;
  const safePrefix = cut > 0 ? combined.slice(0, cut) : '';
  const tail = cut < combined.length ? combined.slice(cut) : '';
  if (safePrefix) {
    const visOsc = normalizeVisibleForScan(safePrefix, false, visState.escStateOsc, false);
    if (visOsc) {
      const winOsc = visState.visCarryOsc + visOsc;
      if (hasSecretInText(winOsc, matcher)) return true;
      visState.visCarryOsc = winOsc.slice(-4096);
    }
    const visDcs = normalizeVisibleForScan(safePrefix, false, visState.escStateDcs, false);
    if (visDcs) {
      const winDcs = visState.visCarryDcs + visDcs;
      if (hasSecretInText(winDcs, matcher)) return true;
      visState.visCarryDcs = winDcs.slice(-4096);
    }
    const visMain = normalizeVisibleForScan(safePrefix, false, visState.escState, false);
    if (visMain) {
      const winMain = visState.visCarry + visMain;
      if (hasSecretInText(winMain, matcher)) return true;
      visState.visCarry = winMain.slice(-4096);
    }
    const visStateless = normalizeVisibleForScan(safePrefix, false, visState.escStateNone, false);
    if (visStateless) {
      const winStateless = visState.visCarryStateless + visStateless;
      if (hasSecretInText(winStateless, matcher)) return true;
      visState.visCarryStateless = winStateless.slice(-4096);
    }
    const visKeep = normalizeVisibleForScan(safePrefix, true, null, false);
    if (visKeep) {
      const winKeep = visState.visCarryKeep + visKeep;
      if (hasSecretInText(winKeep, matcher)) return true;
      visState.visCarryKeep = winKeep.slice(-4096);
    }
  }
  const hasHtmlPending = Boolean(
    visState.escStateOsc.htmlPending || visState.escStateDcs.htmlPending
    || visState.escState.htmlPending || visState.escStateNone.htmlPending
  );
  if (tail || hasHtmlPending) {
    // 对尚未提交的 rawTail 与 htmlPending 做全轨只读即时探测(复制 escState 快照且 flush=true), 防止末尾明文凭证漏检
    const tailOsc = normalizeVisibleForScan(tail, false, { ...visState.escStateOsc }, true);
    if (tailOsc && hasSecretInText(visState.visCarryOsc + tailOsc, matcher)) return true;
    const tailDcs = normalizeVisibleForScan(tail, false, { ...visState.escStateDcs }, true);
    if (tailDcs && hasSecretInText(visState.visCarryDcs + tailDcs, matcher)) return true;
    const tailMain = normalizeVisibleForScan(tail, false, { ...visState.escState }, true);
    if (tailMain && hasSecretInText(visState.visCarry + tailMain, matcher)) return true;
    const tailNone = normalizeVisibleForScan(tail, false, { ...visState.escStateNone }, true);
    if (tailNone && hasSecretInText(visState.visCarryStateless + tailNone, matcher)) return true;
    if (tail) {
      const tailKeep = normalizeVisibleForScan(tail, true, null, true);
      if (tailKeep && hasSecretInText(visState.visCarryKeep + tailKeep, matcher)) return true;
    }
  }
  visState.rawTail = tail;
  return false;
}

function flushVisibleWindow(visState, matcher) {
  const hasHtmlPending = Boolean(
    visState.escStateOsc.htmlPending || visState.escStateDcs.htmlPending
    || visState.escState.htmlPending || visState.escStateNone.htmlPending
  );
  if (!visState.rawTail && !hasHtmlPending) return false;
  const tail = visState.rawTail;
  visState.rawTail = '';
  const visOsc = normalizeVisibleForScan(tail, false, visState.escStateOsc, true);
  if (visOsc && hasSecretInText(visState.visCarryOsc + visOsc, matcher)) return true;
  const visDcs = normalizeVisibleForScan(tail, false, visState.escStateDcs, true);
  if (visDcs && hasSecretInText(visState.visCarryDcs + visDcs, matcher)) return true;
  const visMain = normalizeVisibleForScan(tail, false, visState.escState, true);
  if (visMain && hasSecretInText(visState.visCarry + visMain, matcher)) return true;
  const visNone = normalizeVisibleForScan(tail, false, visState.escStateNone, true);
  if (visNone && hasSecretInText(visState.visCarryStateless + visNone, matcher)) return true;
  if (tail) {
    const visKeep = normalizeVisibleForScan(tail, true, null, true);
    if (visKeep && hasSecretInText(visState.visCarryKeep + visKeep, matcher)) return true;
  }
  return false;
}

// 完整连续换行段感知的反向定界(r255):在 [minStart, maxEnd) 内从右向左查找最后一个不超出 maxEnd 的合法块分隔符终点。
// runEnd 右延上限封顶 Math.min(len, hi + 3),既完整覆盖跨 hi 边界的最长 4 字节 \r\n\r\n,又杜绝纯连续换行 O(n^2) 阻塞。
function findLastSeparatorEnd(str, minStart, maxEnd) {
  const len = str.length;
  const hi = Math.min(maxEnd, len);
  const runEndLimit = Math.min(len, hi + 3);
  for (let i = hi - 1; i >= minStart;) {
    if (!isLineBreakCode(str.charCodeAt(i))) { i--; continue; }
    let runEnd = i + 1;
    while (runEnd < runEndLimit && isLineBreakCode(str.charCodeAt(runEnd))) runEnd++;
    let runStart = i;
    while (runStart > minStart && isLineBreakCode(str.charCodeAt(runStart - 1))) runStart--;
    let p = runStart;
    let bestEnd = 0;
    while (p < runEnd) {
      const p1 = (str.charCodeAt(p) === 0x0d && p + 1 < runEnd && str.charCodeAt(p + 1) === 0x0a) ? p + 2 : p + 1;
      if (p1 >= runEnd) break;
      const p2 = (str.charCodeAt(p1) === 0x0d && p1 + 1 < runEnd && str.charCodeAt(p1 + 1) === 0x0a) ? p1 + 2 : p1 + 1;
      if (p2 <= hi) {
        bestEnd = p2;
        p = p2;
      } else {
        break;
      }
    }
    if (bestEnd > minStart) return bestEnd;
    i = runStart - 1;
  }
  return 0;
}

function trailingLineBreakKeep(s) {
  let keep = 0;
  for (let i = s.length - 1; i >= 0 && keep < 3; i--) {
    if (!isLineBreakCode(s.charCodeAt(i))) break;
    keep++;
  }
  return keep;
}

function textHasSecret(text, secretsOrMatcher) {
  if (text.indexOf('data:') === -1) return hasSecretInText(text, secretsOrMatcher);
  const withMeta = text.replace(SSE_DATA_CONT_RE, '');
  if (hasSecretInText(withMeta, secretsOrMatcher)) return true;
  if (SSE_INTERLEAVED_TEST_RE.test(text)) {
    const stripped = text.replace(SSE_INTERLEAVED_SKIP_RE, '').replace(SSE_DATA_CONT_RE, '');
    if (stripped !== withMeta && hasSecretInText(stripped, secretsOrMatcher)) return true;
  }
  return false;
}

// 超长块正向白名单门禁(r255 致命 3 + 重要 1 + 四轮 F1):强制要求顶层前 256 字节内存在合法正常 dataType,
// 兼容任意顶层键序且禁止出现 "error": 或 "type":"error"(含 \uXXXX 写法),禁止前 128 KiB 内多行 data:
// 或首个 data: 行后出现任何其他非空行,同时 event: 若存在须属白名单。
function canPassOversizedBlock(head, matcher) {
  if (textHasSecret(head, matcher)) return false;
  if (hasErrorField(head)) return false;
  const headEv = readSseBlock(head, 1);
  if (headEv.data === null || headEv.junk > 0) return false;
  if (headEv.data.indexOf('\n') !== -1) return false;
  const dataLineMatch = FIRST_DATA_LINE_RE.exec(head);
  if (!dataLineMatch) return false;
  const afterData = head.slice(dataLineMatch.index + dataLineMatch[0].length);
  if (/[^\r\n]/.test(afterData)) return false;
  if (DATA_ERROR_HEAD_RE.test(headEv.data)) return false;
  const m = DATA_TYPE_HEAD_RE.exec(headEv.data);
  const dataType = m ? m[1] : null;
  if (dataType === null || !NORMAL_EVENT_TYPES.has(dataType)) return false;
  if (headEv.event !== '' && !NORMAL_EVENT_TYPES.has(headEv.event)) return false;
  return true;
}

function oversizedWindowUnsafe(pieceUtf8, state, matcher) {
  const rawWin = state.carry + pieceUtf8;
  if (OVERSIZED_ANY_NEXT_LINE_RE.test(rawWin)) return true;
  if (hasErrorField(rawWin)) return true;
  if (textHasSecret(rawWin, matcher)) return true;
  state.carry = rawWin.slice(-4096);
  // 去 JSON 空白紧凑滑窗(五轮重要 1): 阻断在键名与冒号间插 4200 空格冲刷 rawWin
  const errCompact = pieceUtf8.replace(JSON_WS_STRIP_RE, '');
  if (errCompact) {
    const errWin = state.errCarry + errCompact;
    if (hasErrorField(errWin)) return true;
    state.errCarry = errWin.slice(-4096);
  }
  if (feedVisibleWindow(pieceUtf8, state.vis, matcher)) return true;
  return false;
}

function oversizedBodyTailUnsafe(binStr, startOffset, state, matcher) {
  const STEP = 256 * 1024;
  let pos = Math.max(0, startOffset);
  while (pos < binStr.length) {
    const rawEnd = Math.min(binStr.length, pos + STEP);
    const end = alignUtf8Boundary(binStr, pos, rawEnd);
    const pieceUtf8 = Buffer.from(binStr.slice(pos, end), 'latin1').toString('utf8');
    if (oversizedWindowUnsafe(pieceUtf8, state, matcher)) return { unsafe: true, state };
    pos = end;
  }
  return { unsafe: false, state };
}

function initOversizedHeadState(head, matcher) {
  const vis = createVisibleWindowState();
  // head 已通过 canPassOversizedBlock(不含凭证),仅建立三轨 visCarry / errCarry / rawTail / escState 初态
  const unsafe = feedVisibleWindow(head, vis, matcher);
  const errCarry = head.replace(JSON_WS_STRIP_RE, '').slice(-4096);
  return { unsafe, state: { carry: head.slice(-4096), errCarry, vis } };
}

function classifyNonSseStart(s) {
  let k = 0;
  while (k < s.length) {
    const c = s.charCodeAt(k);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0xfeff) { k++; continue; }
    break;
  }
  if (k >= s.length) return 0; // 仅空白,尚未定性
  const rest = s.slice(k);
  if (rest.charCodeAt(0) === 58 /* ':' */) return 1;
  for (const field of ['data:', 'event:', 'id:', 'retry:']) {
    if (rest.startsWith(field)) return 1;
    if (field.startsWith(rest)) return 0; // 字段名前缀未收全
  }
  return 2; // 确定为非 SSE 正文开头
}

// 透传时的一个事件块(latin1 字节串,不含分隔的空行)。返回 null 表示原样转发;{ block } 是打码后的整块(文字,按 UTF-8 写出);
// { fatal } 表示含非注释非法行/控制字段行藏凭证或改写后仍查得到凭证,由调用方走统一出口报错并结束。
export function redactSseBlock(blockBin, secretsOrMatcher) {
  const matcher = compileSecretMatcher(secretsOrMatcher);
  let text = Buffer.from(blockBin, 'latin1').toString('utf8');
  const bom = text.charCodeAt(0) === 0xfeff; // 正文开头的 BOM:判断时去掉,改写时照样带上
  if (bom) text = text.slice(1);
  if (!textHasSecret(text, matcher)) return null;
  const ev = readSseBlock(text, 1);
  if (ev.junk > 0) {
    const j0 = ev.data !== null ? parseOrUndefined(ev.data) : undefined;
    return { fatal: { obj: isPlainObject(j0) ? j0 : null, data: ev.data ?? MESSAGE_UNPROCESSABLE } };
  }
  const lines = text.split(/\r\n|\r|\n/);
  const controlLines = [];
  for (const line of lines) {
    if (line === '' || line[0] === ':' || line.startsWith('data:')) continue;
    controlLines.push(line);
    if (textHasSecret(line, matcher)) {
      const j0 = parseOrUndefined(ev.data ?? text);
      return { fatal: { obj: isPlainObject(j0) ? j0 : null, data: ev.data ?? text } };
    }
  }
  if (controlLines.length > 1 && textHasSecret(controlLines.join('\n'), matcher)) {
    const j0 = parseOrUndefined(ev.data ?? text);
    return { fatal: { obj: isPlainObject(j0) ? j0 : null, data: ev.data ?? text } };
  }
  if (ev.data === null) return null; // 经前两步过滤,此时必为纯 : 注释块或不含凭证的纯字段行
  const j = parseOrUndefined(ev.data);
  const isError = ev.event === 'error' || (isPlainObject(j) && (j.type === 'error' || !!j.error));
  if (!isError && isPlainObject(j) && NORMAL_EVENT_TYPES.has(j.type)) return null;
  const dataHasSecret = hasSecretInText(ev.data, matcher);
  const parsed = parseJsonRedacted(ev.data, matcher);
  if (parsed && isPlainObject(parsed.value)) {
    const obj = parsed.value;
    if (isPlainObject(obj.error) && typeof obj.error.message === 'string') {
      obj.error.message = finalizeMessage(obj.error.message, matcher);
    }
    let data = null;
    try { data = JSON.stringify(obj); } catch {}
    if (data !== null) {
      const others = lines.filter((l) => !l.startsWith('data:')).map((l) => stripAnsi(l) + '\n').join('');
      const block = (bom ? '\uFEFF' : '') + others + 'data: ' + data;
      if (!hasSecretInText(data, matcher) && !textHasSecret(block, matcher)) {
        if (!dataHasSecret || parsed.changed || block !== text) return { block };
      }
    }
  }
  return { fatal: { obj: isPlainObject(j) ? j : null, data: ev.data } };
}

const FIRST_EVENT_MAX_BYTES = 64 * 1024; // 流式请求等首个完整 data 事件:最多缓冲这么多
const FIRST_EVENT_MAX_MS = 30000; // ……最多等这么久;超出就写头开始透传(退回改前的做法)
function resolveFirstEventTimeoutMs() {
  const raw = process.env.CGUI_PROXY_FIRST_EVENT_TIMEOUT_MS;
  if (typeof raw !== 'string' || !/^\s*\d+\s*$/.test(raw)) return FIRST_EVENT_MAX_MS;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 50 && n <= 300000 ? n : FIRST_EVENT_MAX_MS;
}
const OK_BODY_MAX_BYTES = 16 * 1024 * 1024; // 整体缓冲上限:非流式回复正文通常在 1MB 以内,超出就把已缓冲部分与其余原样透传
const PASS_BLOCK_MAX_BYTES = 1024 * 1024; // 透传时一个事件块最多先留这么多(正常的事件远小于它)
const PASS_BATCH_TARGET_BYTES = 64 * 1024; // 透传按块边界分批目标尺寸
// 安全复审 R240-6:原样转发原字节之前,对已缓冲文本的开头这么多码元清理后查一次凭证片段,查到就改走统一出口
const RAW_CHECK_UNITS = 128 * 1024;
const SMALL_TEXT_FLUSH_UNITS = 16 * 1024;
// 行首(可带空白)的 data: 行、event: 行与注释行(: 开头)。与 /(^|\n)\s*data:/ 这类写法等价;\s* 会跨行回溯,
// 在大正文上是平方级,这里只在一行内回溯。
const SSE_DATA_LINE_RE = /(?:^|\n)[^\S\n]*data:/;
const SSE_EVENT_LINE_RE = /(?:^|\n)[^\S\n]*event:/;
const SSE_COMMENT_LINE_RE = /(?:^|\n)[^\S\n]*:/;

// r240 方案 2.5 / r255 加固:POST /v1/messages 的 2xx 内容检查。
async function respondMessagesOk(upstreamResp, clientRes, ct, wantStream, ctx) {
  const status = upstreamResp.status;
  const matcher = ctx.matcher || compileSecretMatcher(ctx.secrets);
  const reader = upstreamResp.body ? upstreamResp.body.getReader() : null;
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  const textParts = [];
  let smallBuf = '';
  let text = '';
  let ended = !reader;
  let readerDone = !reader;
  let failed = false;
  let pending = null;
  let timingEntry = null;

  const appendText = (piece) => {
    if (!piece) return;
    if (piece.length < 4096) {
      smallBuf += piece;
      if (smallBuf.length >= SMALL_TEXT_FLUSH_UNITS) {
        textParts.push(smallBuf);
        smallBuf = '';
      }
    } else {
      if (smallBuf) { textParts.push(smallBuf); smallBuf = ''; }
      textParts.push(piece);
    }
  };
  const getText = () => {
    if (smallBuf) { textParts.push(smallBuf); smallBuf = ''; }
    if (textParts.length > 0) {
      text = text ? text + textParts.join('') : textParts.join('');
      textParts.length = 0;
    }
    return text;
  };
  const getTextPrefix = (maxUnits) => {
    if (maxUnits <= 0) return '';
    if (text.length >= maxUnits) return text.slice(0, maxUnits);
    let out = text;
    for (let i = 0; i < textParts.length && out.length < maxUnits; i++) {
      const need = maxUnits - out.length;
      const p = textParts[i];
      out += p.length <= need ? p : p.slice(0, need);
    }
    if (out.length < maxUnits && smallBuf) {
      const need = maxUnits - out.length;
      out += smallBuf.length <= need ? smallBuf : smallBuf.slice(0, need);
    }
    return out;
  };
  // 全源滑窗凭证检测(r255 + 四轮 I1):严格按序遍历 text → textParts → smallBuf,
  // 单片 >256 KiB 步进切片并留 4 KiB 原始重叠,同时并行维护双轨可见文本滑窗防 256 KiB 边界插入 2500x"\\b" 冲刷
  const bufferedHasSecret = () => {
    const STEP = 256 * 1024;
    const OVERLAP = 4 * 1024;
    let tailPending = '';
    const visState = createVisibleWindowState();
    const feedSrc = (src) => {
      if (!src) return false;
      for (let off = 0; off < src.length; off += STEP) {
        const piece = src.slice(off, off + STEP);
        const win = tailPending + piece;
        if (textHasSecret(win, matcher)) return true;
        if (feedVisibleWindow(piece, visState, matcher)) return true;
        tailPending = win.slice(Math.max(0, win.length - OVERLAP));
      }
      return false;
    };
    if (text && feedSrc(text)) return true;
    for (let i = 0; i < textParts.length; i++) {
      if (feedSrc(textParts[i])) return true;
    }
    if (smallBuf && feedSrc(smallBuf)) return true;
    if (flushVisibleWindow(visState, matcher)) return true;
    return false;
  };

  // 读下一块进缓冲。deadline(时间戳)先到时返回 { status: 'timeout', piece: '' },那一次读留在 pending 里,透传时接着用。
  const readMore = async (deadline) => {
    if (ended) return { status: 'end', piece: '' };
    pending ??= reader.read();
    let timer;
    try {
      const res = await (deadline === undefined ? pending
        : Promise.race([pending, new Promise((r) => { timer = setTimeout(() => r(null), Math.max(0, deadline - Date.now())); })]));
      if (res === null) return { status: 'timeout', piece: '' };
      pending = null;
      if (res.done) {
        ended = true;
        readerDone = true;
        const tail = decoder.decode();
        if (tail) appendText(tail);
        return { status: 'end', piece: tail };
      }
      const b = Buffer.from(res.value);
      chunks.push(b);
      total += b.length;
      const piece = decoder.decode(b, { stream: true });
      if (piece) appendText(piece);
      return { status: 'data', piece };
    } catch {
      pending = null; ended = true; failed = true; return { status: 'end', piece: '' };
    } finally {
      clearTimeout(timer);
    }
  };
  let cancelPromise = null;
  const cancelReaderOnce = () => {
    if (cancelPromise) return cancelPromise;
    if (!reader) { cancelPromise = Promise.resolve(); return cancelPromise; }
    try { cancelPromise = Promise.resolve(reader.cancel()).catch(() => {}); }
    catch { cancelPromise = Promise.resolve(); }
    return cancelPromise;
  };
  const stopReading = () => { if (!ended && reader) cancelReaderOnce(); ended = true; };
  ctx.setOnClientClose?.(() => {
    abortProxyTiming(timingEntry);
    stopReading();
  });

  // 透传(r255 增量定界 + 块边界 <=64 KiB 分批 + 快/慢路径 + 正向白名单超长块门禁与流式守卫 + 末尾换行保留)。
  let traceMeta = { stopReason: null, usage: null, sawFirstContent: false };
  const sniffSseBlockForTrace = (blockUtf8) => {
    if (!ctx.trace || !blockUtf8 || blockUtf8.length > 32768) return;
    if (!traceMeta.sawFirstContent && blockUtf8.includes('"content_block_delta"')) {
      traceMeta.sawFirstContent = true;
      ctx.trace.markFirstContent();
    }
    if (blockUtf8.includes('"message_start"') || blockUtf8.includes('"message_delta"')) {
      const ev = readSseBlock(blockUtf8);
      if (!ev.data) return;
      const parsed = parseOrUndefined(ev.data);
      if (!isPlainObject(parsed)) return;
      if (parsed.type === 'message_start' && isPlainObject(parsed.message)) {
        if (parsed.message.usage) {
          traceMeta.usage = mergeTraceUsage(traceMeta.usage, extractAnthropicTraceUsage(parsed.message.usage));
        }
      } else if (parsed.type === 'message_delta') {
        if (typeof parsed.delta?.stop_reason === 'string') traceMeta.stopReason = parsed.delta.stop_reason;
        if (parsed.usage) {
          traceMeta.usage = mergeTraceUsage(traceMeta.usage, extractAnthropicTraceUsage(parsed.usage));
        }
      }
    }
  };
  const sniffCompleteBatchForTrace = (batchUtf8) => {
    if (!ctx.trace || !batchUtf8) return;
    if (!traceMeta.sawFirstContent && batchUtf8.includes('"content_block_delta"')) {
      traceMeta.sawFirstContent = true;
      ctx.trace.markFirstContent();
    }
    if (!batchUtf8.includes('"message_start"') && !batchUtf8.includes('"message_delta"')) return;
    for (let pos = 0; pos < batchUtf8.length;) {
      const e = nextBlockEnd(batchUtf8, pos);
      const blk = e ? batchUtf8.slice(pos, e.end) : batchUtf8.slice(pos);
      pos = e ? e.next : batchUtf8.length;
      if (blk.length > 0 && blk.length <= 32768) sniffSseBlockForTrace(blk);
    }
  };
  const passThrough = async (sse = true, presetMeta = null) => {
    if (presetMeta) {
      if (presetMeta.stopReason !== undefined) traceMeta.stopReason = presetMeta.stopReason;
      if (presetMeta.usage !== undefined) traceMeta.usage = presetMeta.usage;
    }
    let pendParts = []; // 未闭合段分片暂存,避免 4096x256B 未闭合块触发 V8 ConsString O(n^2) 展平
    let pendLen = 0;
    let pendTail = ''; // 未闭合段末尾最多 3 字节(用于跨块边界增量探查)
    let nonSseState = 0; // 0=待定, 1=合法SSE开头, 2=确定非SSE正文开头
    let nonSseHead = ''; // 待定阶段暂存首个非空白开头(<=16 字节)
    let nonSseCarry = ''; // 非 SSE 未闭合正文跨块滑窗尾部(<=4 KiB)
    let nonSsePendingParts = []; // 非 SSE 小分片攒批缓冲(>=4 KiB / 换行 / 50ms 触发一次扫描)
    let nonSsePendingLen = 0;
    let nonSseLastScanAt = 0;
    let oversized = false; // 当前块超过上限、开头已原样转发:到下一个空行为止都原样转发
    let oversizedGuard = { carry: '', errCarry: '', vis: createVisibleWindowState() }; // oversized 状态流式守卫: 原始 4 KiB + 去空白紧凑 + 三轨可见滑窗
    let oversizedPendingParts = []; // oversized 小分片攒批缓冲(>=4 KiB / 换行 / 闭合 / EOF 触发)
    let oversizedPendingLen = 0;
    let fatal = null;
    const writeBin = (s) => clientRes.write(Buffer.from(s, 'latin1'));
    const resetNonSse = () => {
      nonSseState = 0;
      nonSseHead = '';
      nonSseCarry = '';
      nonSsePendingParts = [];
      nonSsePendingLen = 0;
      nonSseLastScanAt = 0;
    };
    const flushOversizedPending = (force = false) => {
      if (fatal) return;
      if (oversizedPendingLen === 0) {
        if (force && flushVisibleWindow(oversizedGuard.vis, matcher)) {
          fatal = { obj: null, data: MESSAGE_UNPROCESSABLE };
        }
        return;
      }
      const joined = oversizedPendingParts.length === 1 ? oversizedPendingParts[0] : oversizedPendingParts.join('');
      const cut = force ? joined.length : trimIncompleteUtf8Tail(joined);
      if (cut === 0) return;
      const toSend = cut === joined.length ? joined : joined.slice(0, cut);
      const remain = cut === joined.length ? '' : joined.slice(cut);
      oversizedPendingParts = remain ? [remain] : [];
      oversizedPendingLen = remain.length;
      const pieceUtf8 = Buffer.from(toSend, 'latin1').toString('utf8');
      // 建议 2: 严格「先检后写」, force 时在 writeBin(toSend) 之前完成 flushVisibleWindow 校验
      if (oversizedWindowUnsafe(pieceUtf8, oversizedGuard, matcher)
        || (force && flushVisibleWindow(oversizedGuard.vis, matcher))) {
        fatal = { obj: null, data: MESSAGE_UNPROCESSABLE };
        return;
      }
      writeBin(toSend);
    };
    const joinPend = () => {
      if (pendParts.length === 0) return '';
      const s = pendParts.length === 1 ? pendParts[0] : pendParts.join('');
      pendParts = [];
      pendLen = 0;
      pendTail = '';
      return s;
    };
    const setPend = (s) => {
      resetNonSse();
      if (s) {
        pendParts = [s];
        pendLen = s.length;
        pendTail = s.slice(-3);
      } else {
        pendParts = [];
        pendLen = 0;
        pendTail = '';
      }
    };
    const checkPendingNonSse = (pieceBin, isInitialRest = false) => {
      if (nonSseState === 1 || fatal) return;
      if (nonSseState === 0) {
        let sample;
        if (nonSseHead) {
          sample = nonSseHead + pieceBin.slice(0, 32);
        } else {
          let k = 0;
          while (k < pieceBin.length) {
            const c = pieceBin.charCodeAt(k);
            if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) { k++; continue; }
            break;
          }
          if (k >= pieceBin.length) return;
          sample = pieceBin.slice(k, k + 32);
        }
        const cls = classifyNonSseStart(Buffer.from(sample, 'latin1').toString('utf8'));
        nonSseState = cls;
        if (cls === 0) {
          nonSseHead = sample.slice(0, 16);
          return;
        }
        nonSseHead = '';
        if (cls === 1) return;
        const fullBin = isInitialRest ? pieceBin : joinPend();
        if (!isInitialRest) { pendParts = [fullBin]; pendLen = fullBin.length; pendTail = fullBin.slice(-3); }
        const fullUtf8 = Buffer.from(fullBin, 'latin1').toString('utf8');
        nonSseLastScanAt = Date.now();
        if (textHasSecret(fullUtf8, matcher)) {
          const headEnd = alignUtf8Boundary(fullBin, 0, Math.min(fullBin.length, RAW_CHECK_UNITS));
          const headText = Buffer.from(fullBin.slice(0, headEnd), 'latin1').toString('utf8');
          const j0 = parseOrUndefined(headText.trim());
          fatal = { obj: isPlainObject(j0) ? j0 : null, data: headText };
          return;
        }
        nonSseCarry = fullUtf8.slice(-4096);
        return;
      }
      // nonSseState === 2: 小分片攒批至 >=4 KiB、含换行或距上次扫描 >=50ms 再触发一次滑窗扫描
      nonSsePendingParts.push(pieceBin);
      nonSsePendingLen += pieceBin.length;
      const now = Date.now();
      const shouldScan = nonSsePendingLen >= SMALL_CHUNK_SCAN_THRESHOLD
        || pieceBin.indexOf('\n') !== -1 || pieceBin.indexOf('\r') !== -1
        || (now - nonSseLastScanAt >= 50);
      if (!shouldScan) return;
      const joined = nonSsePendingParts.length === 1 ? nonSsePendingParts[0] : nonSsePendingParts.join('');
      const cut = trimIncompleteUtf8Tail(joined);
      if (cut === 0) return;
      const batchBin = cut === joined.length ? joined : joined.slice(0, cut);
      const remain = cut === joined.length ? '' : joined.slice(cut);
      nonSsePendingParts = remain ? [remain] : [];
      nonSsePendingLen = remain.length;
      nonSseLastScanAt = now;
      const pieceUtf8 = Buffer.from(batchBin, 'latin1').toString('utf8');
      const win = nonSseCarry + pieceUtf8;
      if (textHasSecret(win, matcher)) {
        const fullBin = joinPend();
        const headEnd = alignUtf8Boundary(fullBin, 0, Math.min(fullBin.length, RAW_CHECK_UNITS));
        const headText = Buffer.from(fullBin.slice(0, headEnd), 'latin1').toString('utf8');
        const j0 = parseOrUndefined(headText.trim());
        fatal = { obj: isPlainObject(j0) ? j0 : null, data: headText };
        return;
      }
      nonSseCarry = win.slice(-4096);
    };
    const emit = (blockBin, sepBin) => {
      if (!oversized && blockBin.length <= 32768) {
        sniffSseBlockForTrace(Buffer.from(blockBin, 'latin1').toString('utf8'));
      }
      const r = oversized ? null : redactSseBlock(blockBin, matcher);
      oversized = false;
      if (r === null) writeBin(blockBin + sepBin);
      else if (r.block !== undefined) { clientRes.write(Buffer.from(r.block, 'utf8')); writeBin(sepBin); }
      else fatal = r.fatal;
    };
    const processComplete = (completePart) => {
      let batchStart = 0;
      while (batchStart < completePart.length && !fatal) {
        let batchEnd;
        if (completePart.length - batchStart <= PASS_BATCH_TARGET_BYTES) {
          batchEnd = completePart.length;
        } else {
          const cut = findLastSeparatorEnd(completePart, batchStart, batchStart + PASS_BATCH_TARGET_BYTES);
          if (cut > batchStart) {
            batchEnd = cut;
          } else {
            const singleEnd = nextBlockEnd(completePart, batchStart);
            batchEnd = singleEnd ? singleEnd.next : completePart.length;
            if (batchEnd - batchStart > PASS_BLOCK_MAX_BYTES) {
              const singleBin = completePart.slice(batchStart, batchEnd);
              const singleEndIdx = singleEnd ? singleEnd.end - batchStart : singleBin.length;
              const headEnd = alignUtf8Boundary(singleBin, 0, Math.min(singleEndIdx, RAW_CHECK_UNITS));
              const head = Buffer.from(singleBin.slice(0, headEnd), 'latin1').toString('utf8');
              if (!canPassOversizedBlock(head, matcher)) {
                fatal = { obj: null, data: head };
                return;
              }
              const init = initOversizedHeadState(head, matcher);
              if (init.unsafe
                || oversizedBodyTailUnsafe(singleBin.slice(0, singleEndIdx), headEnd, init.state, matcher).unsafe
                || flushVisibleWindow(init.state.vis, matcher)) {
                fatal = { obj: null, data: head };
                return;
              }
              writeBin(singleBin);
              batchStart = batchEnd;
              continue;
            }
          }
        }
        const batch = completePart.slice(batchStart, batchEnd);
        batchStart = batchEnd;
        const batchUtf8 = Buffer.from(batch, 'latin1').toString('utf8');
        sniffCompleteBatchForTrace(batchUtf8);
        if (!batchNeedsSlowPath(batchUtf8) && !textHasSecret(batchUtf8, matcher)) {
          writeBin(batch);
          continue;
        }
        let pos = 0;
        let rawStart = 0;
        while (pos < batch.length && !fatal) {
          const e = nextBlockEnd(batch, pos);
          if (!e) break;
          const blockBin = batch.slice(pos, e.end);
          const sepBin = batch.slice(e.end, e.next);
          if (blockBin.length === 0
            || (blockBin.charCodeAt(0) === 58 /* ':' */ && blockBin.indexOf('\n') === -1 && blockBin.indexOf('\r') === -1)) {
            pos = e.next;
            continue;
          }
          const r = redactSseBlock(blockBin, matcher);
          if (r === null) { pos = e.next; continue; }
          if (pos > rawStart) writeBin(batch.slice(rawStart, pos));
          if (r.block !== undefined) {
            clientRes.write(Buffer.from(r.block, 'utf8'));
            writeBin(sepBin);
            rawStart = e.next;
            pos = e.next;
          } else {
            fatal = r.fatal;
            return;
          }
        }
        if (!fatal && rawStart < batch.length) writeBin(batch.slice(rawStart));
        if (fatal) return;
      }
    };
    const feed = (b) => {
      if (!sse) { clientRes.write(b); return; }
      const pieceBin = b.toString('latin1');
      if (!pieceBin) return;

      // 步骤 1:顺序流水处理 oversized === true(含 >=4 KiB 小分片攒批 + 原始/可见双 4 KiB 滑窗守卫)
      if (oversized) {
        const cur = joinPend() + pieceBin;
        const scanLimit = cur.endsWith('\r') ? cur.length - 1 : cur.length;
        const scanStr = scanLimit === cur.length ? cur : cur.slice(0, scanLimit);
        const e = nextBlockEnd(scanStr, 0);
        if (!e) {
          const keep = trailingLineBreakKeep(cur);
          const flushLen = cur.length - keep;
          if (flushLen > 0) {
            const flushPart = cur.slice(0, flushLen);
            oversizedPendingParts.push(flushPart);
            oversizedPendingLen += flushPart.length;
            if (oversizedPendingLen >= SMALL_CHUNK_SCAN_THRESHOLD
              || flushPart.indexOf('\n') !== -1 || flushPart.indexOf('\r') !== -1) {
              flushOversizedPending(false);
              if (fatal) return;
            }
          }
          setPend(keep > 0 ? cur.slice(flushLen) : '');
          return;
        }
        if (e.end > 0) {
          const tailBody = cur.slice(0, e.end);
          oversizedPendingParts.push(tailBody);
          oversizedPendingLen += tailBody.length;
        }
        flushOversizedPending(true);
        if (fatal) return;
        writeBin(cur.slice(e.end, e.next));
        oversized = false;
        oversizedGuard = { carry: '', errCarry: '', vis: createVisibleWindowState() };
        oversizedPendingParts = [];
        oversizedPendingLen = 0;
        const rest = cur.slice(e.next);
        if (!rest) return;
        const rLimit = rest.endsWith('\r') ? rest.length - 1 : rest.length;
        const rStr = rLimit === rest.length ? rest : rest.slice(0, rLimit);
        if (nextBlockEnd(rStr, 0)) {
          const lastNext = findLastSeparatorEnd(rStr, 0, rLimit);
          if (lastNext > 0) {
            const completePart = rest.slice(0, lastNext);
            const rem = rest.slice(lastNext);
            setPend(rem);
            processComplete(completePart);
            if (fatal) return;
            if (rem) { checkPendingNonSse(rem, true); if (fatal) return; }
          } else {
            setPend(rest);
            checkPendingNonSse(rest, true);
            if (fatal) return;
          }
        } else {
          setPend(rest);
          checkPendingNonSse(rest, true);
          if (fatal) return;
        }
      } else {
        // 步骤 2:oversized === false 增量 O(n) 定界(仅探查 pendTail + pieceBin 窗口,不展平未闭合前缀)
        const probe = pendTail + pieceBin;
        const pLimit = probe.endsWith('\r') ? probe.length - 1 : probe.length;
        const pStr = pLimit === probe.length ? probe : probe.slice(0, pLimit);
        const prevLen = pendLen;
        pendParts.push(pieceBin);
        pendLen += pieceBin.length;
        pendTail = probe.slice(-3);
        if (nextBlockEnd(pStr, 0)) {
          const cur = joinPend();
          const scanLimit = cur.endsWith('\r') ? cur.length - 1 : cur.length;
          const scanStr = scanLimit === cur.length ? cur : cur.slice(0, scanLimit);
          const winStart = Math.max(0, prevLen - 3);
          const lastNext = findLastSeparatorEnd(scanStr, winStart, scanLimit);
          if (lastNext > 0) {
            // 步骤 3:切出完整块并按 <=64 KiB 分批处理
            const completePart = cur.slice(0, lastNext);
            const rem = cur.slice(lastNext);
            setPend(rem);
            processComplete(completePart);
            if (fatal) return;
            if (rem) { checkPendingNonSse(rem, true); if (fatal) return; }
          } else {
            setPend(cur);
            checkPendingNonSse(cur, true);
            if (fatal) return;
          }
        } else {
          checkPendingNonSse(pieceBin, false);
          if (fatal) return;
        }
      }

      // 步骤 4:未闭合 pend 超长门禁(白名单 + 已累积 128 KiB..pend 尾部流式守卫)
      if (!fatal && pendLen > PASS_BLOCK_MAX_BYTES) {
        const cur = joinPend();
        const headEnd = alignUtf8Boundary(cur, 0, Math.min(cur.length, RAW_CHECK_UNITS));
        const head = Buffer.from(cur.slice(0, headEnd), 'latin1').toString('utf8');
        if (!canPassOversizedBlock(head, matcher)) {
          fatal = { obj: null, data: head };
          return;
        }
        const keep = trailingLineBreakKeep(cur);
        const flushLen = keep === 0
          ? trimIncompleteUtf8Tail(cur)
          : alignUtf8Boundary(cur, 0, cur.length - keep);
        const init = initOversizedHeadState(head, matcher);
        if (init.unsafe) {
          fatal = { obj: null, data: head };
          return;
        }
        const tailCheck = oversizedBodyTailUnsafe(cur.slice(0, flushLen), headEnd, init.state, matcher);
        if (tailCheck.unsafe) {
          fatal = { obj: null, data: head };
          return;
        }
        oversizedGuard = tailCheck.state;
        oversizedPendingParts = [];
        oversizedPendingLen = 0;
        if (flushLen > 0) writeBin(cur.slice(0, flushLen));
        setPend(flushLen < cur.length ? cur.slice(flushLen) : '');
        oversized = true;
      }
    };
    try {
      clientRes.writeHead(status, {
        'Content-Type': ct,
        'Cache-Control': 'no-cache',
        ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
      });
      for (const c of chunks) {
        feed(c);
        if (fatal) break;
        await new Promise((r) => setImmediate(r)); // 已缓冲的部分可能有 16MB:逐块让出事件循环
      }
      chunks.length = 0;
      if (!ended && !fatal) {
        for (;;) {
          const res = await (pending ?? reader.read());
          pending = null;
          if (res.done) { ended = true; readerDone = true; break; }
          feed(Buffer.from(res.value));
          if (fatal) break;
        }
      }
    } catch {
      /* 上游中途断开或调用方已断开 */
      abortProxyTiming(timingEntry);
    }
    try {
      if (!fatal && oversized) {
        if (pendLen > 0) {
          const cur = joinPend();
          if (cur.replace(/[\r\n]/g, '').length > 0) {
            oversizedPendingParts.push(cur);
            oversizedPendingLen += cur.length;
            flushOversizedPending(true);
          } else {
            flushOversizedPending(true);
            if (!fatal) writeBin(cur);
          }
        } else {
          flushOversizedPending(true);
        }
      } else if (!fatal && pendLen > 0) {
        const cur = joinPend();
        const lastNext = findLastSeparatorEnd(cur, 0, cur.length);
        let rest = cur;
        if (lastNext > 0) {
          processComplete(cur.slice(0, lastNext));
          rest = cur.slice(lastNext);
        }
        if (!fatal && rest) emit(rest, '');
      }
    } catch {
      abortProxyTiming(timingEntry);
    }
    if (fatal) {
      abortProxyTiming(timingEntry);
      stopReading();
      const { obj, data } = fatal;
      const rawHit = obj && extractUpstreamError(obj);
      const hit = (rawHit && isMeaningfulStructuredError(rawHit, obj))
        ? rawHit
        : { message: summarizeUpstreamBody(obj ?? data, matcher) };
      const type = isPlainObject(obj?.error) && typeof obj.error.type === 'string' ? obj.error.type : 'api_error';
      ctx.trace?.finish({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: hit.message });
      sendUpstreamError(clientRes, { status: 502, message: hit.message, type, noRetry: true, secrets: matcher });
      return;
    }
    try {
      ctx.trace?.finish({
        status: 'ok',
        httpStatus: status,
        stopReason: traceMeta.stopReason,
        usage: traceMeta.usage,
      });
      clientRes.end();
    } catch { abortProxyTiming(timingEntry); }
  };

  const finishTraceOkBodyError = (obj) => {
    if (!ctx.trace) return;
    const rawHit = extractUpstreamError(obj);
    const hit = (rawHit && isMeaningfulStructuredError(rawHit, obj))
      ? rawHit
      : { message: summarizeUpstreamBody(obj, matcher), codes: [] };
    const diag = diagnoseUpstreamError({ status: 200, codeStatus: hit.codeStatus, message: hit.message, codes: hit.codes, contentType: 'application/json', startedAt: ctx.startedAt });
    ctx.trace.finish({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: hit.message });
  };
  const finishTraceNotReply = (raw, sumOverride) => {
    if (!ctx.trace) return;
    const summary = sumOverride || (typeof raw === 'string' ? raw : summarizeUpstreamBody(raw, matcher)) || '上游返回空响应';
    ctx.trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: summary });
  };
  let sseLike = false;
  const passThroughGuarded = async (sseMode) => {
    const head = getTextPrefix(RAW_CHECK_UNITS);
    const nonSse = !sseLike || (!SSE_DATA_LINE_RE.test(head) && readSseBlock(head, 1).junk > 0);
    if (nonSse && bufferedHasSecret()) {
      stopReading();
      const fullText = total <= OK_BODY_MAX_BYTES ? getText() : null;
      const j = fullText !== null ? parseOrUndefined(fullText) : null;
      if (isPlainObject(j) && j.error) {
        finishTraceOkBodyError(j);
        sendOkBodyError(clientRes, j, ctx);
      } else {
        finishTraceNotReply(head);
        sendNotReplyError(clientRes, head, ctx);
      }
      return;
    }
    await passThrough(sseMode);
  };

  try {
    // 流式请求从收到响应头起最多等 FIRST_EVENT_MAX_MS(可由 CGUI_PROXY_FIRST_EVENT_TIMEOUT_MS 受控配置)
    const deadline = wantStream ? Date.now() + resolveFirstEventTimeoutMs() : undefined;
    // 安全复审 R240-4 / r255:等首字符只对新增 piece 执行 /\S/.exec,彻底消除 O(n^2) 展平
    let first = '';
    for (;;) {
      if (ended || total > OK_BODY_MAX_BYTES) break;
      const { status: st, piece } = await readMore(deadline);
      if (piece) {
        const m = /\S/.exec(piece);
        if (m) { first = m[0]; break; }
      }
      if (st === 'timeout') { await passThroughGuarded(true); return; }
      if (st === 'end') break;
    }
    if (failed) { await passThroughGuarded(false); return; }
    sseLike = first === 'e' || first === 'd' || first === ':';

    if (wantStream && sseLike) {
      let evBuf = getText();
      const evParts = [];
      let evHasBreak = evBuf.indexOf('\n') !== -1 || evBuf.indexOf('\r') !== -1;
      let blockStart = 0; // evBuf 里还没切出的那一块的开头
      let searchFrom = 0; // 之前查到的位置:块边界最长 4 个字符,往回让 3 个,接上跨块的边界
      for (;;) {
        if (failed) { await passThroughGuarded(true); return; }
        if (evParts.length > 0 && (evHasBreak || ended)) {
          evBuf += evParts.join('');
          evParts.length = 0;
        }
        let firstData = null;
        if (evHasBreak || ended) {
          const scanLimit = (!ended && evBuf.endsWith('\r')) ? evBuf.length - 1 : evBuf.length;
          const scanStr = scanLimit === evBuf.length ? evBuf : evBuf.slice(0, scanLimit);
          for (let b; firstData === null && (b = nextBlockEnd(scanStr, Math.max(blockStart, searchFrom - 3)));) {
            firstData = readSseBlock(scanStr.slice(blockStart, b.end)).data;
            blockStart = b.next;
          }
          searchFrom = scanLimit;
          evHasBreak = false;
        }
        if (firstData === null && ended && blockStart < evBuf.length) {
          firstData = readSseBlock(evBuf.slice(blockStart)).data;
        }
        if (firstData !== null) {
          const j = parseOrUndefined(firstData);
          if (isPlainObject(j) && typeof j.type === 'string') {
            if (j.type === 'error' && !ctx.singleKeyMode && typeof ctx.onPreStreamError === 'function') {
              stopReading();
              ctx.onPreStreamError(j, statusForErrorType(isPlainObject(j.error) ? j.error.type : undefined));
              return;
            }
            if (j.type === 'message_start' && typeof j.message?.id === 'string' && j.message.id && !clientRes.writableEnded && !clientRes.destroyed) {
              timingEntry = recordProxyTimingStart(j.message.id, {
                requestStartMs: ctx?.startedAt ?? Date.now(),
                source: 'anthropic-proxy',
              });
            }
            if (j.type !== 'error') ctx.onSuccess?.();
            await passThrough(); // 首个事件是标准 error 时由透传的逐块打码处理(只在查到凭证时改字节)
            return;
          }
          stopReading();
          if (isPlainObject(j) && j.error) {
            if (typeof ctx.onPreStreamError === 'function') { ctx.onPreStreamError(j); return; }
            finishTraceOkBodyError(j);
            sendOkBodyError(clientRes, j, ctx);
          } else {
            const rawText = getText();
            finishTraceNotReply(rawText);
            sendNotReplyError(clientRes, rawText, ctx);
          }
          return;
        }
        if (ended) {
          const full = getText();
          // 没有 data: 行、但有 event: 行或注释行时用固定文案(与 OpenAI 转换代理一致);连这些流格式行都没有的纯文本
          // (首字符是 e、d,如 `error code: 1015`)不是流,按第 3 类用原文做摘要(裁判建议 1、任务文件安全审计修复第 6 条)
          const noDataLines = !SSE_DATA_LINE_RE.test(full) && (SSE_EVENT_LINE_RE.test(full) || SSE_COMMENT_LINE_RE.test(full));
          const sumOverride = noDataLines ? SUMMARY_NO_DATA_LINES : undefined;
          finishTraceNotReply(full, sumOverride);
          sendNotReplyError(clientRes, full, ctx, sumOverride);
          return;
        }
        if (total > FIRST_EVENT_MAX_BYTES) { await passThroughGuarded(true); return; }
        const { status: st, piece } = await readMore(deadline);
        if (st === 'timeout') { await passThroughGuarded(true); return; }
        if (piece) {
          evParts.push(piece);
          if (piece.indexOf('\n') !== -1 || piece.indexOf('\r') !== -1 || evBuf.endsWith('\r')) evHasBreak = true;
        }
      }
    }

    // 其余情形整体缓冲(最多 16MB)
    while (!ended && total <= OK_BODY_MAX_BYTES) await readMore();
    if (failed) { await passThroughGuarded(sseLike); return; }
    if (total > OK_BODY_MAX_BYTES) {
      if (sseLike) { await passThrough(true); return; }
      // 超 16MB 的 JSON 原样转发前(R240-6 / r255):全量 16MB 滑窗查凭证片段,查到就按第 3 类报错(统一出口打码)
      if (first === '{' && !bufferedHasSecret()) { await passThrough(false); return; }
      stopReading();
      const prefix = getTextPrefix(RAW_CHECK_UNITS);
      finishTraceNotReply(prefix);
      sendNotReplyError(clientRes, prefix, ctx);
      return;
    }
    if (!first) {
      finishTraceNotReply('', '上游返回空响应');
      sendNotReplyError(clientRes, '', ctx);
      return;
    }
    const full = getText();
    if (first === '{') {
      const j = parseOrUndefined(full);
      if (isPlainObject(j) && j.type === 'message') {
        if (clientRes.writableEnded || clientRes.destroyed) return;
        ctx.onSuccess?.();
        if (typeof j.id === 'string' && j.id) {
          timingEntry = recordProxyTimingStart(j.id, {
            requestStartMs: ctx?.startedAt ?? Date.now(),
            finishedMs: Date.now(),
            nonStreaming: true,
            source: 'anthropic-proxy',
          });
        }
        await passThrough(false, {
          stopReason: typeof j.stop_reason === 'string' ? j.stop_reason : null,
          usage: extractAnthropicTraceUsage(j.usage),
        });
        return;
      }
      if (isPlainObject(j) && j.error) {
        if (typeof ctx.onPreStreamError === 'function') { ctx.onPreStreamError(j); return; }
        finishTraceOkBodyError(j);
        sendOkBodyError(clientRes, j, ctx);
        return;
      }
      finishTraceNotReply(full);
      sendNotReplyError(clientRes, isPlainObject(j) ? j : full, ctx);
      return;
    }
    if (sseLike) {
      // 首字符像流、整段却没有 data: 或 event: 行:不按 200 原样透传,按第 3 类报错(裁判建议 1)。只有注释行时用固定文案
      // (与 OpenAI 转换代理一致),连注释行也没有的纯文本用原文做摘要(任务文件安全审计修复第 6 条)
      if (!SSE_DATA_LINE_RE.test(full) && !SSE_EVENT_LINE_RE.test(full)) {
        const sumOverride = SSE_COMMENT_LINE_RE.test(full) ? SUMMARY_NO_DATA_LINES : undefined;
        finishTraceNotReply(full, sumOverride);
        sendNotReplyError(clientRes, full, ctx, sumOverride);
        return;
      }
      // 逐个事件块往后走(不生成整段数组),任一事件是错误就报错。安全复审重要 1:解析失败到 PARSE_FAIL_MAX 次、或不认识的
      // 内容累计到 UNREC_MAX_UNITS 就停:还没见过认得的事件(带字符串 type 的对象)→ 第 3 类;见过 → 不再往下找,照旧透传。
      let recognized = false;
      let failures = 0;
      let junk = 0;
      for (let pos = 0; pos < full.length;) {
        const b = nextBlockEnd(full, pos);
        const ev = readSseBlock(full.slice(pos, b ? b.end : full.length), UNREC_MAX_UNITS - junk);
        pos = b ? b.next : full.length;
        junk += ev.junk;
        const j = ev.data === null ? undefined : parseOrUndefined(ev.data);
        if (ev.data !== null && j === undefined) { failures++; junk += ev.data.length; }
        else if (ev.data !== null && !(isPlainObject(j) && (typeof j.type === 'string' || j.error))) junk += ev.data.length;
        if (failures >= PARSE_FAIL_MAX || junk >= UNREC_MAX_UNITS) {
          if (!recognized) {
            finishTraceNotReply(full);
            sendNotReplyError(clientRes, full, ctx);
            return;
          }
          break;
        }
        if (!isPlainObject(j)) continue;
        if (typeof j.type === 'string' && j.type !== 'error') recognized = true;
        if (j.type === 'error') {
          if (typeof ctx.onPreStreamError === 'function') {
            ctx.onPreStreamError(j, statusForErrorType(isPlainObject(j.error) ? j.error.type : undefined));
            return;
          }
          const rawHit = extractUpstreamError(j);
          const hit = (rawHit && isMeaningfulStructuredError(rawHit, j))
            ? rawHit
            : { message: summarizeUpstreamBody(j, matcher), codes: [] };
          const cls = classifyUpstreamError({ status: statusForErrorType(isPlainObject(j.error) ? j.error.type : undefined), message: hit.message, codes: hit.codes, startedAt: ctx.startedAt });
          const diag = diagnoseUpstreamError({ status: cls.status, message: hit.message, codes: hit.codes, contentType: 'application/json', startedAt: ctx.startedAt });
          ctx.trace?.finish({ status: 'error', httpStatus: cls.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: hit.message });
          sendUpstreamError(clientRes, { status: cls.status, message: hit.message, noRetry: cls.noRetry, secrets: matcher });
          return;
        }
        if (typeof j.type !== 'string' && j.error) {
          if (typeof ctx.onPreStreamError === 'function') { ctx.onPreStreamError(j); return; }
          finishTraceOkBodyError(j);
          sendOkBodyError(clientRes, j, ctx);
          return;
        }
      }
      // 没有错误事件:原样透传(中转对非流式请求强制回流式正文的情形,本轮不处理)
      ctx.onSuccess?.();
      await passThrough();
      return;
    }
    finishTraceNotReply(full);
    sendNotReplyError(clientRes, full, ctx);
  } finally {
    ctx.setOnClientClose?.(null);
    if (reader && (!readerDone || cancelPromise)) await cancelReaderOnce();
    if (reader) { try { reader.releaseLock(); } catch {} }
  }
}

export function startAnthropicProxy(port = resolveConfiguredAnthropicProxyPort() ?? ANTHROPIC_PROXY_PORT) {
  if (isProxyRegistryShuttingDown()) return Promise.resolve(0);
  if (server && boundPort > 0) return Promise.resolve(boundPort);
  if (startPromise) return startPromise;

  const gen = ++lifecycleGen;
  let cancelled = false;
  let settled = false;
  let resolveStart = null;
  let p = null;

  const cancelCurrent = () => {
    cancelled = true;
    settle(0);
  };

  const settle = (result) => {
    if (settled) return;
    settled = true;
    if (cancelStart === cancelCurrent) cancelStart = null;
    if (startPromise === p) startPromise = null;
    resolveStart(result);
  };

  p = new Promise((resolve) => {
    resolveStart = resolve;
  });
  cancelStart = cancelCurrent;
  startPromise = p;

  (async () => {
    if (closingPromise) {
      await closingPromise;
    }
    if (cancelled || gen !== lifecycleGen) {
      settle(0);
      return;
    }

    const s = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.end(); } catch {} }); });
    s.keepAliveTimeout = 65_000;
    s.headersTimeout = 70_000;
    s.requestTimeout = 0;
    server = s;
    boundPort = 0;
    let retriedEphemeral = false;

    const cleanupCancelledServer = () => {
      s.removeListener('error', onErr);
      s.removeListener('listening', onListening);
      // 吞掉取消后迟到的异步绑定错误（如 EADDRINUSE），防止未捕获 error 事件。
      s.on('error', () => {});
      if (server === s) {
        server = null;
        boundPort = 0;
      }
      closeServerSafe(s);
    };

    const onListening = () => {
      if (cancelled || gen !== lifecycleGen || server !== s) {
        cleanupCancelledServer();
        settle(0);
        return;
      }
      s.removeListener('error', onErr);
      const addr = s.address();
      boundPort = addr && typeof addr === 'object' ? addr.port : 0;
      settle(boundPort);
    };

    const onErr = (err) => {
      if (cancelled || gen !== lifecycleGen || server !== s) {
        cleanupCancelledServer();
        settle(0);
        return;
      }
      if (err && err.code === 'EADDRINUSE' && port !== 0 && !retriedEphemeral) {
        retriedEphemeral = true;
        try {
          s.listen(0, '127.0.0.1');
        } catch {
          cleanupCancelledServer();
          settle(0);
        }
        return;
      }
      cleanupCancelledServer();
      settle(0);
    };

    s.on('error', onErr);
    s.on('listening', onListening);

    try {
      s.listen(port, '127.0.0.1');
    } catch {
      cleanupCancelledServer();
      settle(0);
    }
  })();

  return p;
}

export function stopAnthropicProxy() {
  lifecycleGen++;
  const cancel = cancelStart;
  if (cancel) {
    cancelStart = null;
    cancel();
  }
  const s = server;
  if (!s) {
    return closingPromise || Promise.resolve();
  }
  server = null;
  boundPort = 0;
  if (!s.listening) {
    s.on('error', () => {});
    s.once('listening', () => { closeServerSafe(s); });
  }
  const p = closeServerSafe(s).finally(() => {
    if (closingPromise === p) closingPromise = null;
  });
  closingPromise = p;
  return p;
}

registerProxyLifecycle('anthropic', {
  start: startAnthropicProxy,
  stop: stopAnthropicProxy,
  getPort: getAnthropicProxyPort,
});
