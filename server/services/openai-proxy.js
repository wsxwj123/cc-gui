// Embedded Anthropic↔OpenAI translation proxy.
//
// Why: the `claude` CLI only speaks the Anthropic Messages API. Some cc-switch
// providers (app_type=codex/opencode) expose only an OpenAI-compatible
// /v1/chat/completions endpoint. This loopback proxy lets the CLI target an
// OpenAI-only model: point ANTHROPIC_BASE_URL at this proxy, and it rewrites
// each request to OpenAI shape, forwards it upstream, and streams the reply
// back as Anthropic SSE.
//
// Scope (MVP): text + tool calls + (optional) reasoning, streaming and
// non-streaming. Images and prompt-caching headers are passed through best-
// effort but not translated. Bound to 127.0.0.1 only — no auth, never exposed.

import http from 'node:http';
import { fetch as undiciFetch } from 'undici';
import {
  inspectProxyRequest,
  writeProxyRejection,
  buildSafeUpstreamUrl,
  safeUpstreamFetch,
  registerProxyLifecycle,
  isProxyRegistryShuttingDown,
} from './proxy-route-registry.js';
import { isCountTokensRequest, estimateInputTokens, recordCountTokensOutcome, resolveModelWindow } from '../utils/context-tokens.js';
import { lookupModelCapabilities, EFFORT_IDS } from '../utils/model-capabilities.js';
import { lookupVisionCapability } from '../utils/vision-capability.js';
import { collectRealToolResultIds } from '../utils/tool-result-reconcile.js';
import { normalizeOpenAIUsage } from '../utils/openai-usage.js';
import { resolveUpstreamModel, noteModelFallback } from '../utils/model-fallback.js';
import {
  sanitizeToolSchema, repairToolArgumentsJson, MAX_TOOL_ARGS_UNITS, createThinkTagParser, splitThinkTags,
  isOllamaUpstream, normalizeOllamaChatUrl, resolveOllamaNumCtx,
  isOllamaModelNotFound404, shouldStripOllamaNumCtx,
} from '../utils/openai-compat.js';
import { ApiKeyPool } from '../utils/api-key-pool.js';
import {
  SUMMARY_NO_DATA_LINES, isPlainObject, pickUpstreamMsg, reasonFromBodyText, classifyUpstreamError,
  diagnoseUpstreamError, buildDiagHeaders, sendUpstreamError,
  sendNotReplyError, sendOkBodyError, fetchFailureKind, fetchFailureNoRetry, readCapped,
  UNREC_MAX_UNITS, PARSE_FAIL_MAX, MESSAGE_UNPROCESSABLE,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs, formatUpstreamHeadersTimeoutMessage, isUpstreamHeadersTimeoutError,
} from '../utils/upstream-errors.js';
export { DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs };
import { recordUsageIssue } from './usage-issue-log.js';
import {
  recordProxyTimingStart, updateProxyTimingFirstContent, finishProxyTiming, abortProxyTiming,
} from '../utils/proxy-timing.js';
import { readDisableResponseCompressionSync } from '../utils/prefs-json.js';
import { requestTraceStore } from '../utils/request-trace.js';

function extractOpenAITraceUsage(rawUsage, normUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const d = (rawUsage.prompt_tokens_details && typeof rawUsage.prompt_tokens_details === 'object')
    ? rawUsage.prompt_tokens_details
    : {};
  const pickExplicit = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
    }
    return null;
  };
  const hasPrompt = typeof rawUsage.prompt_tokens === 'number' && Number.isFinite(rawUsage.prompt_tokens) && rawUsage.prompt_tokens >= 0;
  const hasInput = typeof rawUsage.input_tokens === 'number' && Number.isFinite(rawUsage.input_tokens) && rawUsage.input_tokens >= 0;
  const hasOutput = (typeof rawUsage.completion_tokens === 'number' && Number.isFinite(rawUsage.completion_tokens) && rawUsage.completion_tokens >= 0)
    || (typeof rawUsage.output_tokens === 'number' && Number.isFinite(rawUsage.output_tokens) && rawUsage.output_tokens >= 0);
  const cacheReadTokens = pickExplicit(
    d.cached_tokens,
    rawUsage.prompt_cache_hit_tokens,
    rawUsage.cached_tokens,
    rawUsage.cache_read_input_tokens,
    d.cache_read_input_tokens,
  );
  const cacheCreationTokens = pickExplicit(
    d.cache_write_tokens,
    rawUsage.cache_write_tokens,
    rawUsage.cache_creation_input_tokens,
    d.cache_creation_input_tokens,
  );
  return {
    inputTokens: (hasPrompt || hasInput) ? (normUsage?.input_tokens ?? null) : null,
    outputTokens: hasOutput ? (normUsage?.output_tokens ?? null) : null,
    cacheReadTokens,
    cacheCreationTokens,
  };
}

function extractOllamaTraceUsage(rawJson, normUsage) {
  if (!rawJson || typeof rawJson !== 'object') return null;
  const hasIn = typeof rawJson.prompt_eval_count === 'number' && Number.isFinite(rawJson.prompt_eval_count) && rawJson.prompt_eval_count >= 0;
  const hasOut = typeof rawJson.eval_count === 'number' && Number.isFinite(rawJson.eval_count) && rawJson.eval_count >= 0;
  if (!hasIn && !hasOut) return null;
  return {
    inputTokens: hasIn ? (normUsage?.input_tokens ?? Math.floor(rawJson.prompt_eval_count)) : null,
    outputTokens: hasOut ? (normUsage?.output_tokens ?? Math.floor(rawJson.eval_count)) : null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
  };
}

// R22/R24:上游 usage 无效/自相矛盾时,把结论(含原始数字)记进服务端自有存储。
// CLI 落盘只留官方字段,自定义键会被丢掉,所以不能让说明只挂在 usage 上;这里用
// 【返回给 CLI 的 message.id】当键 —— 那个 id 会被 CLI 逐字写进转写的 message.id,
// session-reader 读会话时按它回读(见 usage-issue-log.js)。
function noteUsageIssues(messageId, model, usage) {
  const codes = Array.isArray(usage?.ccgui_usage?.codes) ? usage.ccgui_usage.codes : [];
  if (!messageId || !codes.length) return;
  try {
    recordUsageIssue({
      messageId,
      model: model || null,
      codes,
      raw: usage.ccgui_usage?.raw || null,
      sent: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
      },
    });
  } catch { /* 记录失败不影响转发本身 */ }
}

// Fixed loopback port so the ANTHROPIC_BASE_URL written into settings.json
// stays valid across server restarts (watchdog). Falls back to an ephemeral
// port only if this one is already taken.
export const PROXY_PORT = 8788;
const RESERVED_OPENAI_PROXY_PORTS = new Set([6677, 6689, 6710, 8789, 8790, 8798, 8799]);
const MAX_TOTAL_UPSTREAM_ATTEMPTS = 6;
const MAX_DISTINCT_KEYS_PER_REQ = 5;
const FAILOVER_BUDGET_MS = 30_000;

function parseValidPort(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

export function resolveConfiguredOpenAIProxyPort() {
  const n = parseValidPort(process.env.CGUI_OPENAI_PROXY_PORT || process.env.OPENAI_PROXY_PORT);
  if (n === null || RESERVED_OPENAI_PROXY_PORTS.has(n)) return null;
  const ownPort = parseValidPort(process.env.PORT);
  if (ownPort !== null && n === ownPort) return null;
  const cguiPort = parseValidPort(process.env.CGUI_PORT);
  if (cguiPort !== null && n === cguiPort) return null;
  return n;
}

// Mutable upstream — set when the user activates an OpenAI-format provider.
// { baseURL: 'https://host/v1', apiKey: 'sk-...' }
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

export function setOpenAIUpstream(next) {
  if (!next || !next.baseURL) {
    upstream = null;
    return upstream;
  }
  // r151m:两个字段各司其职,不再互相覆盖:
  //   model        —— provider 当前模型,供 upstreamNoVision 判定视觉能力(请求无 model 时兜底);
  //   defaultModel —— 「claude 名兜底映射」的目标模型(接口文件里叫 model)。
  // 兼容只传其中一个的旧调用点:缺哪边就用另一边补;baseURL+apiKey 的旧调用仍得空串。
  const model = next.model
    ? String(next.model)
    : (next.defaultModel ? String(next.defaultModel) : '');
  const defaultModel = next.defaultModel
    ? String(next.defaultModel)
    : model;
  const apiKey = next.apiKey ? String(next.apiKey) : '';
  const apiKeys = Array.isArray(next.apiKeys) ? next.apiKeys : [];
  const keyPoolStrategy = next.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover';
  const pool = next.pool instanceof ApiKeyPool
    ? next.pool
    : new ApiKeyPool({ primaryKey: apiKey, apiKeys, strategy: keyPoolStrategy });
  const modelWindows = (next.modelWindows && typeof next.modelWindows === 'object' && !Array.isArray(next.modelWindows))
    ? { ...next.modelWindows }
    : null;
  const contextWindow = (next.contextWindow !== undefined && next.contextWindow !== null && Number.isFinite(Number(next.contextWindow)) && Number(next.contextWindow) > 0)
    ? Math.floor(Number(next.contextWindow))
    : null;
  upstream = {
    baseURL: String(next.baseURL).replace(/\/+$/, ''),
    providerName: typeof next.providerName === 'string' && next.providerName.trim()
      ? next.providerName.trim()
      : 'OpenAI 兼容代理',
    apiKey,
    apiKeys,
    keyPoolStrategy,
    providerKind: next.providerKind === 'ollama' ? 'ollama' : undefined,
    contextWindow,
    modelWindows,
    pool,
    model,
    defaultModel,
    models: Array.isArray(next.models)
      ? next.models.filter((m) => typeof m === 'string' && m.length > 0)
      : [],
  };
  return upstream;
}

requestTraceStore.registerSecretProvider('openai', () => {
  if (!upstream) return [];
  const list = upstream.pool?.getAllSecrets?.() || [];
  return list.length ? list : (upstream.apiKey ? [upstream.apiKey] : []);
});

export function getOpenAIKeyPool() {
  return upstream?.pool || null;
}

export function hasOpenAIUpstream() {
  return Boolean(upstream && upstream.baseURL);
}

/** 只读非敏感上游元数据快照（零明文密钥），供旁路预测计算通道/模型列表/指纹。 */
export function getOpenAIUpstreamMeta() {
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

// 只读快照,仅供单测断言 setter 的 model/defaultModel 分离;产品路径不调用。
export function getOpenAIUpstreamForTest() {
  return upstream ? { ...upstream, models: [...upstream.models], apiKeys: [...upstream.apiKeys] } : null;
}

export function getProxyPort() {
  return boundPort;
}

// ── request translation: Anthropic → OpenAI ──────────────────────────────
function systemToText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n');
  }
  return '';
}

// CI-4:已知无 vision 的 OpenAI 兼容上游(对 image_url 报 400 "unknown variant 'image_url'")。
// r26-G6:主判据改模型名能力表(lookupVisionCapability)——按 baseURL 正则判视觉会被
// 同名部署/网关聚合 URL 误判漏判(聚合站 URL 不含 deepseek 字样、或官方 URL 跑无视觉
// 模型)。baseURL 正则降级为「模型名查无记录」时的兜底,维持旧行为不变。
// 命中时把 image block 剥成文本占位,避免整个请求 400 失败。
const NO_VISION_HOSTS = /deepseek/i;
const OPENCODE_HOST = /opencode/i;
const DEEPSEEK_MODEL = /deepseek/i;
// 判定结果按 `${baseURL}|${model}` 缓存(单条即可:同会话内 model 基本不变,变了按新
// key 重算,正则代价可忽略;setOpenAIUpstream 换上游后 key 自然失效重算)。
let noVisionCache = { key: null, val: false };
// r376 (M3): 分支 A 隔离会话专用有界视觉判定缓存（与全局 upstream / noVisionCache 彻底隔离，防并发串台）
const ISOLATED_NO_VISION_CACHE_MAX = 256;
const isolatedNoVisionCache = new Map();
// r63 / r376: 优先用本次请求体里的 model(body.model) 与本次不可变目标快照 targetUpstream。
// 缺省 targetUpstream 时回落模块级 upstream（保持旧全局调用向后兼容）；传入非全局 targetUpstream 时
// 零读写全局 upstream 与单条 noVisionCache。
export function upstreamNoVision(requestModel, targetUpstream = upstream) {
  if (!targetUpstream?.baseURL) return false;
  const model = (typeof requestModel === 'string' && requestModel.trim())
    ? requestModel.trim() : (targetUpstream.model || '');
  const key = `${targetUpstream.baseURL}|${model}`;
  const isGlobal = targetUpstream === upstream;
  if (isGlobal) {
    if (key === noVisionCache.key) return noVisionCache.val;
  } else if (isolatedNoVisionCache.has(key)) {
    return isolatedNoVisionCache.get(key);
  }
  let val;
  // 主判据:模型名能力表(true=有视觉/false=无视觉/null=查无记录)
  const v = lookupVisionCapability(model);
  if (v !== null) {
    val = !v;
  } else {
    // 兜底:模型查无记录 → 旧 baseURL 正则(原样保留,含 opencode+deepseek 系补判)
    val = NO_VISION_HOSTS.test(targetUpstream.baseURL)
      || (OPENCODE_HOST.test(targetUpstream.baseURL) && DEEPSEEK_MODEL.test(model));
  }
  if (isGlobal) {
    noVisionCache = { key, val };
  } else {
    if (isolatedNoVisionCache.size >= ISOLATED_NO_VISION_CACHE_MAX) {
      const oldest = isolatedNoVisionCache.keys().next().value;
      if (oldest !== undefined) isolatedNoVisionCache.delete(oldest);
    }
    isolatedNoVisionCache.set(key, val);
  }
  return val;
}

// 图片剥除占位文本(noVision 上游):顶层 image 分支与 tool_result 内嵌分支共用同一句。
const NO_VISION_PLACEHOLDER = '[图片已忽略:当前 provider 不支持视觉输入]';
// anthropic image block → OpenAI image_url part;无法识别的 source 形态返回 null。
function imageBlockToPart(block) {
  const source = block?.source || {};
  if (source.type === 'base64' && source.data) {
    return {
      type: 'image_url',
      image_url: { url: `data:${source.media_type || 'image/png'};base64,${source.data}` },
    };
  }
  if (source.type === 'url' && source.url) {
    return { type: 'image_url', image_url: { url: source.url } };
  }
  return null;
}

// r63/r376: 第三参 model = 本次请求体的 model，第四参 targetUpstream = 本次不可变上游快照(缺省回落全局 upstream)。
export function anthropicToOpenAIMessages(messages, system, model, targetUpstream = upstream) {
  const out = [];
  const noVision = upstreamNoVision(model, targetUpstream);
  const sys = systemToText(system);
  if (sys) out.push({ role: 'system', content: sys });

  for (const msg of messages || []) {
    const role = msg.role;
    const content = msg.content;

    // r101(真机 DeepSeek OpenAI 口实测,推翻 r96 P0 的取向):会话**中途**的 role:'system'
    // 消息会被上游并入系统段——它的内容一变,整个前缀(含顶部 system 与 tools)全部作废。
    // 同一组 system(3k)+tools(5.5k)+[user, assistant, 元消息, user],元消息内容逐轮变
    // (<total_tokens>1000→1100):元消息 role:'system' 时第 3 轮 hit=0 / miss=8516;
    // 换成 role:'user' 则 hit 恒 8448,只有元消息之后的部分 miss。
    // 而 CLI 每轮都带一条内容变化的元消息(<total_tokens> 提醒等)→ 中途 system 必须消失。
    // 故:顶部 system 字段仍是 messages[0] 的 role:'system'(见上 systemToText),
    // messages[] 里任何非 assistant 消息(字符串形态的历史、数组形态的本轮元消息)一律 'user',
    // 与 Anthropic 直连口一致(Anthropic API 没有会话中途 system,元消息本就是 user 内容块)。
    // 字符串快路与下方数组分支共用这一个判据,两条路径不得再各写一套。
    const outRole = role === 'assistant' ? 'assistant' : 'user';

    if (typeof content === 'string') {
      out.push({ role: outRole, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    // Split a single Anthropic message into: text/image parts, tool_use
    // (assistant tool_calls), and tool_result (separate role:'tool' msgs).
    const textParts = [];
    const imageParts = [];
    const toolCalls = [];
    const toolResults = [];
    const thinkingParts = [];

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        textParts.push(block.text || '');
      } else if (block.type === 'thinking') {
        // 历史 thinking 块不能丢:deepseek 系上游要求 thinking 轮次必须回传 reasoning_content,
        // 缺了同会话续聊报 400。收集后作 assistant 顶层字段,不进 content(正文/思考分离)。
        // r26-G5:空 thinking(thinking.trim()==='')丢弃,不再产出空 reasoning_content —
        // 与 anthropic-proxy/session-repair 的空块处置对齐(空 thinking 块到严格端点可能 400)。
        const t = typeof block.thinking === 'string' ? block.thinking : '';
        if (t.trim() !== '') thinkingParts.push(t);
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input || {}) },
        });
      } else if (block.type === 'tool_result') {
        const c = block.content;
        let text;
        if (typeof c === 'string') text = c;
        else if (Array.isArray(c)) {
          // r63:GUI 发图真实形态 = `@路径` → 模型调 Read → 图片在 tool_result content
          // 的 image block 里(顶层 image 分支 GUI 链路走不到)。此前这里无条件拍平成
          // p?.text||''(image 无 .text → 空串)→ 图片在任何配置下都到不了上游。
          // OpenAI 协议 role:'tool' 的 content 必须是字符串,图塞不进 tool 消息 —— 通行
          // 做法:tool 消息留占位文字,图提到 imageParts,随本条 anthropic 消息末尾的
          // user 多模态消息送达(仍在全部 tool 消息之后,不破坏严格端点「assistant.
          // tool_calls 后必须紧跟全部 tool 消息」的配对约束,见下方 toolResults 先行注释)。
          // 剥图判定与顶层 image 分支同一口径(noVision),占位文本同一句。
          text = c.map((p) => {
            if (p && typeof p === 'object' && p.type === 'image') {
              if (noVision) return NO_VISION_PLACEHOLDER;
              const part = imageBlockToPart(p);
              if (part) { imageParts.push(part); return '(图片内容见下一条 user 消息)'; }
            }
            return typeof p === 'string' ? p : p?.text || '';
          }).join('\n');
        }
        else text = c == null ? '' : JSON.stringify(c);
        toolResults.push({ role: 'tool', tool_call_id: block.tool_use_id, content: text });
      } else if (block.type === 'image') {
        if (noVision) {
          // CI-4:deepseek 等无 vision 上游不认 image_url → 剥成文本占位,模型据此说明
          // "看不到图片",整个请求不再 400(前端也会提前提示,这里是兜底)。
          textParts.push(NO_VISION_PLACEHOLDER);
        } else {
          const part = imageBlockToPart(block);
          if (part) imageParts.push(part);
        }
      }
    }

    if (role === 'assistant') {
      const m = { role: 'assistant' };
      const txt = textParts.join('');
      if (txt) m.content = txt;
      if (toolCalls.length) m.tool_calls = toolCalls;
      if (thinkingParts.length) m.reasoning_content = thinkingParts.join('');
      if (m.content != null || m.tool_calls || m.reasoning_content != null) out.push(m);
    } else {
      // outRole 在循环开头统一算(r101):这里恒为 'user'(assistant 已在上一分支返回),
      // 与字符串快路同口径 —— 同一条元消息无论数组还是字符串形态都是 user,既不每轮翻转
      // (r96 修的老 bug),也不把中途 system 送上去作废整个前缀(r96 P0 的错取向)。
      // user (or tool) — emit tool_result FIRST, then text.
      // OpenAI 协议要求 assistant.tool_calls 后必须立即跟 tool messages 配对,
      // 任何中间 user.content 插入都会被严格端点(DeepSeek 等)拒绝:
      //   API Error 400: "An assistant message with 'tool_calls' must be followed
      //   by tool messages responding to each 'tool_call_id'."
      for (const tr of toolResults) out.push(tr);
      const txt = textParts.join('');
      if (txt || imageParts.length) {
        if (imageParts.length) {
          out.push({
            role: outRole,
            content: [
              ...(txt ? [{ type: 'text', text: txt }] : []),
              ...imageParts,
            ],
          });
        } else {
          out.push({ role: outRole, content: txt });
        }
      }
    }
  }

  // Bug #7 真根因(用户 v0.1.26 仍报错):CLI 在调 Skill 等 context-modifying 工具
  // 时,**根本不把 tool_result 作为 anthropic content block 发上来** —— 它把
  // skill body 用 isMeta=true 的 user.text 注入 system context,只把工具调用的
  // assistant.tool_use 留在 messages 里。结果 openai-proxy 转换出的序列形如:
  //   user: prompt
  //   assistant: tool_calls=[X]
  //   user: <skill body>   ← 缺 tool message!
  // → DeepSeek 严格端点 400 拒绝。
  //
  // 修法:转换完成后扫一遍 messages,任何 assistant.tool_calls 缺真实结果的,
  // 补一条 stub tool message(content="(tool result fed via system context)")。
  // 不影响模型理解 — 真 result 已在 system prompt 里,模型读得到。
  //
  // r26-G2:判定「缺不缺」改为全局扫描(与 anthropic-proxy 的 realResultIds 同方案,
  // 共用 collectRealToolResultIds)。旧实现只扫 assistant 紧邻的连续 tool 段,并行
  // tool_calls 的真实形态 assistant(A) → assistant(B) → tool(result A) 里 A 的结果
  // 不在紧邻段 → 误判缺失插假桩 → 同一 tool_call_id 两条 tool 消息,严格端点报
  // "tool call id is not found"。现在:realResultIds 集内的一律不插,只对真缺的插。
  const realResultIds = collectRealToolResultIds(out);
  let patched = 0;
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    // 找插入点:紧邻的连续 tool 段尾(配对结构仍尽量保持相邻)
    let j = i + 1;
    while (j < out.length && out[j]?.role === 'tool') j++;
    const stubs = m.tool_calls
      .filter((tc) => tc.id && !realResultIds.has(tc.id))
      .map((tc) => ({ role: 'tool', tool_call_id: tc.id, content: '(tool result fed via system context)' }));
    if (stubs.length) {
      out.splice(j, 0, ...stubs);
      patched += stubs.length;
      i = j + stubs.length - 1; // 跳过新插入的
    }
  }
  if (patched && process.env.CGUI_PROXY_DEBUG) {
    process.stderr.write(`[openai-proxy] patched ${patched} missing tool message(s)\n`);
  }

  return out;
}

const READ_PAGES_RE = /^(\d+|\d+\s*-\s*\d+)(\s*,\s*(\d+|\d+\s*-\s*\d+))*$/;
function sanitizeToolInput(name, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const next = { ...input };
  if (name === 'Read' && 'pages' in next) {
    if (typeof next.pages !== 'string' || !READ_PAGES_RE.test(next.pages.trim())) {
      delete next.pages;
    } else {
      next.pages = next.pages.trim().replace(/\s+/g, '');
    }
  }
  return next;
}

// r15-4:'max' 的折算从"一刀切降成 xhigh"改为按目标模型的实测档位决定。
// 旧行为的来历是 OpenAI codex 系(gpt-5*-codex 认 xhigh 不认 max),但一刀切套到所有
// OpenAI 兼容端点就错了:DeepSeek 官方 reasoning_effort 只认 low/high/max,且把 xhigh
// 映射回 high —— 于是中转站上「高」和「极限」发的是同一个东西,max 档白给。
// 判据只信数据表(family==='table'),正则命中的"全档"是兜底猜测、不足以据此升档,
// 故那些情况一律维持既有的 xhigh(保守,不改变未知模型的现状)。
function translateMaxEffort(model) {
  // [1m] 是 GUI 给 1M 上下文会话追加的后缀(App.jsx 发送前拼、chat.js 原样 --model 下发),
  // 带着它查表必落空 → 整套折算对 1M 会话失效(客户端同一 lookup 在 effortCaps.js 早已剥)。
  const hit = lookupModelCapabilities(String(model || '').replace(/\[1m\]/i, ''), 'openai');
  // r26-F5:reasoning===false 必须先于 family 判断 —— 正则判死的模型(如 gpt-4 系、qwen2
  // 系,family 是正则家族名而非 'table')显式关思考永远优先于「维持旧行为 xhigh」,
  // 否则非思考模型被下发 reasoning_effort=xhigh,上游可能报错或静默误解。
  if (hit && hit.reasoning === false) return null;   // 显式关思考(表或正则)→ 干脆不下发
  if (hit?.family !== 'table') return 'xhigh';      // 表外 / 只被正则猜中 → 维持旧行为
  if (!hit.efforts) return 'max';                    // 表说全档 → 它确实认 max
  if (hit.efforts.includes('max')) return 'max';
  if (hit.efforts.includes('xhigh')) return 'xhigh';
  return [...EFFORT_IDS].reverse().find((e) => hit.efforts.includes(e)) || 'xhigh'; // 落该模型最高可用档
}

export function normalizeReasoningEffort(body) { // export 仅为可单测
  const raw = body?.effort || body?.reasoning_effort || body?.thinking?.effort;
  if (typeof raw !== 'string') return null;
  if (raw === 'max') return translateMaxEffort(body?.model);
  if (['low', 'medium', 'high', 'xhigh', 'minimal', 'none'].includes(raw)) return raw;
  return null;
}

function anthropicToolsToOpenAI(tools) {
  if (!Array.isArray(tools)) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: sanitizeToolSchema(t.input_schema),
    },
  }));
}

function formatInvalidToolArgsMessage(toolName, reasonCode) {
  const safeName = typeof toolName === 'string' && toolName.trim() ? toolName.trim().slice(0, 64) : '未知工具';
  const reasonMap = {
    tool_args_truncated: '上游截断或流异常中断导致工具参数不完整',
    tool_args_too_large: '工具参数超过 256 KiB 安全上限',
    tool_args_empty_after_unwrap: '工具参数解包后为空',
    tool_args_unwrap_limit: '工具参数嵌套编码超过解包上限',
    tool_args_not_object: '工具参数不是合法对象',
    tool_args_invalid_json: '工具参数 JSON 格式损坏且无法安全修复',
  };
  const desc = reasonMap[reasonCode] || '工具参数格式异常且无法安全修复';
  return `${desc}（工具：${safeName}，原因：${reasonCode || 'invalid_tool_args'}）`;
}

function sendInvalidToolArgsError(res, toolName, reasonCode, ctx) {
  const headers = buildDiagHeaders({ category: 'invalid_tool_args' }, ctx?.failoverTried || 0);
  sendUpstreamError(res, {
    status: 502,
    type: 'api_error',
    message: formatInvalidToolArgsMessage(toolName, reasonCode),
    noRetry: true,
    secrets: ctx?.secrets || [],
    headers,
  });
}

function buildOllamaChatRequest(body, up) {
  const toolIdToName = new Map();
  const messages = [];
  const sysText = systemToText(body.system);
  if (sysText) messages.push({ role: 'system', content: sysText });

  for (const m of body.messages || []) {
    if (!m || !m.role) continue;
    if (typeof m.content === 'string') {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) {
      messages.push({ role: m.role, content: '' });
      continue;
    }
    if (m.role === 'assistant') {
      const textParts = [];
      const thinkingParts = [];
      const toolCalls = [];
      for (const b of m.content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string') textParts.push(b.text);
        else if (b.type === 'thinking' && typeof b.thinking === 'string') thinkingParts.push(b.thinking);
        else if (b.type === 'tool_use') {
          if (b.id && b.name) toolIdToName.set(b.id, b.name);
          toolCalls.push({
            ...(b.id ? { id: b.id } : {}),
            function: {
              name: b.name || '',
              arguments: isPlainObject(b.input) ? b.input : {},
            },
          });
        }
      }
      const msg = { role: 'assistant', content: textParts.join('') };
      if (thinkingParts.length > 0) msg.thinking = thinkingParts.join('');
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }
    // user（可能含 tool_result / image / text）
    const toolMsgs = [];
    const textParts = [];
    const images = [];
    for (const b of m.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_result') {
        let content = '';
        if (typeof b.content === 'string') content = b.content;
        else if (Array.isArray(b.content)) {
          content = b.content.map((x) => (typeof x === 'string' ? x : (x?.text || ''))).join('\n');
        }
        const toolName = toolIdToName.get(b.tool_use_id) || b.name || '';
        toolMsgs.push({ role: 'tool', ...(toolName ? { tool_name: toolName } : {}), content });
      } else if (b.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string' && b.source.data) {
        images.push(b.source.data);
      } else if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
      }
    }
    for (const tm of toolMsgs) messages.push(tm);
    if (textParts.length > 0 || images.length > 0 || toolMsgs.length === 0) {
      const um = { role: m.role, content: textParts.join('') };
      if (images.length > 0) um.images = images;
      messages.push(um);
    }
  }

  const explicitOptions = isPlainObject(body.options) ? { ...body.options } : {};
  const hasExplicitNumCtx = Number.isInteger(explicitOptions.num_ctx) && explicitOptions.num_ctx > 0;
  const bareModel = String(body.model || '').replace(/\[1m\]/i, '');
  const numCtx = resolveOllamaNumCtx(bareModel, up, explicitOptions, resolveModelWindow);
  explicitOptions.num_ctx = numCtx;

  const req = {
    model: bareModel,
    messages,
    stream: body.stream === true,
    options: explicitOptions,
  };
  if (typeof body.temperature === 'number' && req.options.temperature === undefined) req.options.temperature = body.temperature;
  if (typeof body.top_p === 'number' && req.options.top_p === undefined) req.options.top_p = body.top_p;
  if (body.max_tokens && req.options.num_predict === undefined) req.options.num_predict = body.max_tokens;
  if (!req.stream && Array.isArray(body.stop_sequences)) {
    const stop = body.stop_sequences.filter((s) => typeof s === 'string' && s.length > 0).slice(0, 4);
    if (stop.length) req.options.stop = stop;
  }
  const tools = anthropicToolsToOpenAI(body.tools);
  if (tools && tools.length) req.tools = tools;
  if (body.thinking?.type === 'enabled') req.think = true;
  else if (body.thinking?.type === 'disabled') req.think = false;
  return { req, numCtxAutoInjected: !hasExplicitNumCtx };
}

function normalizeOllamaUsage(json) {
  const inputTokens = Number.isFinite(json?.prompt_eval_count) ? Math.max(0, Math.floor(json.prompt_eval_count)) : 0;
  const outputTokens = Number.isFinite(json?.eval_count) ? Math.max(0, Math.floor(json.eval_count)) : 0;
  const cached = Number.isFinite(json?.prompt_eval_cached_count) ? Math.max(0, Math.floor(json.prompt_eval_cached_count)) : 0;
  const out = { input_tokens: inputTokens, output_tokens: outputTokens };
  if (cached > 0) out.cache_read_input_tokens = cached;
  return out;
}

// r96 反向约束(别"顺手补齐"):本函数**故意不发** user / user_id,也不读请求体里的
// metadata。DeepSeek 的 chat/completions 确实有 user_id 参数且用于 KVCache 隔离 —— 正因
// 如此,补上等于给自己建桶,把跨会话共用的那一个缓存桶切碎,命中率只会掉。Anthropic 口的
// A5(user_id 归一)是为了把已有的多个桶并成一个,方向相反,不要照搬。
export function buildOpenAIRequest(body, targetUpstream = upstream) { // export 仅为可单测(r63/r376 接线哨兵)
  const req = {
    model: body.model,
    // r63/r376: 透传 body.model 与本次不可变 targetUpstream —— 分支 A 视觉判定严禁读全局 upstream
    messages: anthropicToOpenAIMessages(body.messages, body.system, body.model, targetUpstream),
    // r151a:Anthropic 协议缺省就是非流式,只有明确 stream:true 才流式。CLI 主对话请求明确带 true
    // (不受影响);auto 审核等非流式调用不带 stream 字段,旧判定 `!== false` 把它们按流式转发,
    // CLI 收到事件流判"审核不可用"并拒绝(验证 G 的 g2a)。
    stream: body.stream === true,
  };
  if (body.max_tokens) req.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') req.temperature = body.temperature;
  if (typeof body.top_p === 'number') req.top_p = body.top_p;
  const reasoningEffort = normalizeReasoningEffort(body);
  if (reasoningEffort) req.reasoning_effort = reasoningEffort;
  const tools = anthropicToolsToOpenAI(body.tools);
  if (tools && tools.length) {
    req.tools = tools;
    if (body.tool_choice) {
      const tc = body.tool_choice;
      if (tc.type === 'auto') req.tool_choice = 'auto';
      else if (tc.type === 'any') req.tool_choice = 'required';
      else if (tc.type === 'tool' && tc.name) req.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }
  if (req.stream) req.stream_options = { include_usage: true };
  else {
    // r151a:只对非流式请求把 stop_sequences 里的非空字符串转成上游 stop(OpenAI 协议最多 4 个),
    // 审核请求靠它在 </block> 处收住、少花输出 token;流式请求的转换逐字节不变。
    const stop = Array.isArray(body.stop_sequences)
      ? body.stop_sequences.filter((s) => typeof s === 'string' && s.length > 0).slice(0, 4)
      : [];
    if (stop.length) req.stop = stop;
  }
  return req;
}

// ── response translation: OpenAI stream → Anthropic SSE ───────────────────
function sse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

const STOP_MAP = Object.assign(Object.create(null), {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  content_filter: 'end_turn',
});

// 上下文超限错误归一化(auto-compact 修复核心):CLI 只认 anthropic 原文
// "prompt is too long" 才会缩减分组重试摘要请求;OpenAI/中转措辞不被识别 →
// compact 判失败 → 回合被杀。窄匹配超限特征,命中则改写为 CLI 可识别措辞,
// 原文截断保留在后(用户仍看得到上游真实信息)。401/429/余额类不含这些特征,不受影响。
// 后三条为窄字面特征(fable判官补漏):Anthropic "input length and max_tokens exceed
// context limit"(无s)、Gemini 系、Kimi;均不与限流文案("exceeded your per-minute rate
// limit"/"tokens per min (TPM)")重叠,断言见 check-compact-error-normalize.mjs。
const CTX_OVERFLOW_RE = /maximum context length|context_length_exceeded|too many tokens|exceeds\b.{0,40}\bcontext|input\b.{0,20}\btoo long|exceed context limit|exceeds the maximum number of tokens allowed|exceeded model token limit/i;
export function normalizeContextOverflow(msg) {
  const s = String(msg ?? '');
  if (/prompt is too long/i.test(s)) return s; // 已是 CLI 可识别措辞(含幂等:避免重复前缀)
  if (!CTX_OVERFLOW_RE.test(s)) return s;
  return 'prompt is too long: ' + s.slice(0, 400);
}


// auth-probe:主请求网络失败后用同一把 Key 发一次最小请求,判断是不是鉴权错误。
// 典型场景:DeepSeek 对错 Key 的大请求直接重置连接(不回 401),CLI 只看到网络错误会重试 10 次。
const AUTH_PROBE_TIMEOUT_MS = 8000;
const AUTH_PROBE_MAX_BYTES = 64 * 1024;
const AUTH_PROBE_MAX_TOKENS = 8; // 与 settings.js PROBE_MAX_TOKENS 同值同理由(中转要求 >2);不导出
// 探测函数放在 openai-proxy.js 的原因:anthropic-proxy.js 一直从这里引用它。常驻 daemon 固化副本的依赖闭包按相对 import 收集,
// r240 起多了 utils/upstream-errors.js(上游报错的共用处理都在那里)。
// 只在主请求已经网络失败后调用。返回 null = 探测失败或不是 401/403;
// 否则 { status, contentType, body: Buffer(≤64KB) }。不记日志,吞掉所有错误。
export async function probeUpstreamAuth(url, headers, model, { routeEntry = null } = {}) {
  const cleanHeaders = stripInternalPurposeHeader({ ...(headers || {}) });
  const payload = { ...(model ? { model } : {}), max_tokens: AUTH_PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'ping' }] };
  try {
    const out = await safeUpstreamFetch(
      url,
      { method: 'POST', headers: cleanHeaders, body: JSON.stringify(payload) },
      { routeEntry, timeoutMs: AUTH_PROBE_TIMEOUT_MS, fetchImpl: undiciFetch },
    );
    if (out.redirectBlocked || !out.response) return null;
    const r = out.response;
    // 非 401/403 取消未读正文,释放连接。
    if (r.status !== 401 && r.status !== 403) { await r.body?.cancel().catch(() => {}); return null; }
    const chunks = []; let total = 0;
    if (r.body) {
      const reader = r.body.getReader();
      let doneAll = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) { doneAll = true; break; }
          chunks.push(Buffer.from(value)); total += value.byteLength;
          if (total >= AUTH_PROBE_MAX_BYTES) break;
        }
      } finally {
        if (!doneAll) {
          try { await Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
        }
        try { reader.releaseLock(); } catch {}
      }
    }
    // 单块可能超过上限,拼接后再截断。
    return { status: r.status, contentType: r.headers.get('content-type') || '', body: Buffer.concat(chunks).subarray(0, AUTH_PROBE_MAX_BYTES) };
  } catch { return null; }
}
// ── r178b / r240:第 3 类(上游 200 但根本不是回复)的摘要,以及所有上游报错的提取、归类、清理、打码与
// 唯一错误出口,都在 utils/upstream-errors.js(两个代理共用)。
// 流里不认识的内容最多累积 UNREC_MAX_UNITS 个 UTF-16 码元:只为限住内存,摘要本身不再预截断。
const PARSE_FAILED = Symbol('parse-failed'); // 逐行解析失败的标记(JSON.parse 不会返回它)
// 流式转换里一行最长这么多 UTF-16 码元(安全复审 R240-7):正常的数据行远小于它;超出就丢掉这一行、按解析失败计,
// 行缓冲不再无限累积。
const STREAM_LINE_MAX_UNITS = 4 * 1024 * 1024;
// 非流式请求读服务商 2xx 正文的上限(与 anthropic-proxy.js 的整体缓冲上限相同):非流式回复正文通常在 1MB 以内,
// 整段读入后要做多遍同步扫描,超大正文会卡住所有会话(安全审计重要 2)。
const OK_BODY_MAX_BYTES = 16 * 1024 * 1024;

// 流判成第 3 类时摘要用哪一份原文:累积的不认识的内容(unrec)取得到字段就用它;
// 取不到才用回放那一支的整段原文(replayRaw)。export 仅为可单测
export function pickUnrecognizedSource(unrec, replayRaw) {
  if (replayRaw == null) return unrec;
  if (typeof unrec === 'string') {
    const t = unrec.trim();
    if (t[0] === '{') {
      try {
        const j = JSON.parse(t);
        if (isPlainObject(j) && pickUpstreamMsg(j) !== null) return unrec;
      } catch {}
    }
  }
  return replayRaw;
}

// 流里「认得的数据块」:普通对象,并且 choices 是数组或 usage 是对象。export 仅为可单测
export function isStreamChunkShape(j) {
  return isPlainObject(j) && (Array.isArray(j.choices) || isPlainObject(j.usage));
}

// ctx:{ secrets(打码用的凭证), startedAt(代理收到请求的时刻) };replayRaw:只有「错标 CT 的流式文本回放」那一支传,
// 判成第 3 类时用整段原文做摘要。
export function streamOpenAIToAnthropic(upstreamRes, clientRes, model, ctx, replayRaw) { // export 仅为可单测
  const msgId = 'msg_' + Math.random().toString(36).slice(2, 14);
  // r178b:还没往下发过任何东西时记三个标记,流结束时据此判断是不是「根本不是回复」。
  //   sawData:见过 [DONE] 或认得的数据块(带 data: 前缀的与裸 JSON 行都算);
  //   sawNonBlank:见过任何非空行;unrecParts:累积的不认识的内容(总量最多 65536 个码元)。
  // 只更新标记,不改变任何行原有的处理。
  let sawData = false;
  let sawDone = false;
  let sawNonBlank = false;
  let streamAborted = false;
  let successNotified = false;
  const notifySuccessOnce = () => {
    if (successNotified || aborted) return;
    successNotified = true;
    ctx?.onSuccess?.();
  };
  const deferSuccess = Boolean(ctx?.hasTools);
  // 不认识的内容全部累积(多行 JSON / 纯文本 / 网页只记第一行会丢掉上游原话):数组加计数,
  // 流结束时 join 一次;总量(含换行分隔)到 65536 个码元后不再累积。不做逐行拼接再截断(平方级)。
  const unrecParts = [];
  let unrecUnits = 0;
  const noteUnrec = (s) => {
    const room = UNREC_MAX_UNITS - unrecUnits;
    if (room <= 0) return;
    const piece = s.length > room ? s.slice(0, room) : s;
    unrecParts.push(piece);
    unrecUnits += piece.length + 1; // +1:join 时的换行
  };
  const noteShape = (j, text) => { if (isStreamChunkShape(j)) sawData = true; else noteUnrec(text); };
  // 安全复审重要 1:解析失败计数;返回这一行的解析结果(data: 行解析其后内容,裸行解析整行)供下面复用,每行只解析一次。
  // 空行、[DONE]、字段行与注释返回 undefined;解析失败返回 PARSE_FAILED。
  // R240-11 第 5 条:空负载 data: 行(个别中转用作心跳)按空行对待,不计失败、不记不认识内容。
  let parseFailures = 0;
  const parseCounted = (s) => { if (!s) return undefined; try { return JSON.parse(s); } catch { parseFailures++; return PARSE_FAILED; } };
  const noteLineFlags = (line) => {
    if (!line) return undefined;
    sawNonBlank = true;
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (!payload) return undefined; // R240-11 第 5 条:空负载 data: 行当心跳,不计失败、不记不认识内容
      if (payload === '[DONE]') { sawData = true; sawDone = true; return undefined; }
      const j = parseCounted(payload);
      if (j === PARSE_FAILED) noteUnrec(payload); else noteShape(j, payload);
      return j;
    }
    if (line[0] === ':' || /^(event|id|retry):/.test(line)) return undefined; // SSE 字段行与注释(心跳)
    const j = parseCounted(line);
    if (j === PARSE_FAILED) noteUnrec(line); else noteShape(j, line);
    return j;
  };
  // 惰性 message_start:收到首个正常块才发。在此之前发现上游流内错误,可以改回非 200 +
  // anthropic 错误体(CLI 只在非 200 时透出上游 message);已发流则退化成 anthropic error 事件。
  let started = false;
  let aborted = false;
  let sentStop = false;
  let firstContentMs = null;
  let timingEntry = null;
  ctx?.setOnClientClose?.(() => {
    if (clientRes.writableEnded) return;
    aborted = true;
    if (!sentStop) abortProxyTiming(timingEntry);
    upstreamRes.stop?.();
    ctx?.onStreamFailed?.();
  });
  const ensureStarted = () => {
    if (started) return;
    started = true;
    ctx?.onStreamStarted?.();
    timingEntry = recordProxyTimingStart(msgId, {
      requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
      firstContentMs: replayRaw ? null : firstContentMs,
      bufferedReplay: Boolean(replayRaw),
      source: 'openai-proxy',
    });
    clientRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
    });
    sse(clientRes, 'message_start', {
      type: 'message_start',
      message: { id: msgId, type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  };
  const withFallbackEnd = (fn) => {
    try {
      fn();
    } finally {
      if (!clientRes.writableEnded) {
        abortProxyTiming(timingEntry);
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: MESSAGE_UNPROCESSABLE });
        try {
          sendUpstreamError(clientRes, { status: 502, message: MESSAGE_UNPROCESSABLE, noRetry: true, secrets: [] });
        } catch {
          try { clientRes.end(); } catch {}
        }
        if (!clientRes.writableEnded) {
          try { clientRes.end(); } catch {}
        }
      }
    }
  };
  // chunk:顶层带真值 error 的那一整块。还没发头 → 按归类表回非 200;已发 → 统一出口写 SSE error 事件后结束。
  const emitUpstreamError = (chunk) => {
    aborted = true;
    abortProxyTiming(timingEntry);
    upstreamRes.stop?.();
    if (!started && typeof ctx?.onPreStreamError === 'function') {
      ctx.onPreStreamError(chunk);
      return;
    }
    const hit = extractUpstreamErrorSafe(chunk, ctx?.secrets || []);
    const diag = diagnoseUpstreamError({ status: 200, codeStatus: hit.codeStatus, message: hit.message, codes: hit.codes, contentType: 'application/json', startedAt: ctx?.startedAt });
    ctx?.trace?.finish?.({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: hit.message });
    withFallbackEnd(() => {
      sendOkBodyError(clientRes, chunk, ctx, normalizeContextOverflow);
    });
  };

  // Block bookkeeping. Index 0 reserved for text once it starts; tool calls get
  // subsequent indices keyed by the OpenAI tool_call index.
  let textOpen = false;
  let thinkingOpen = false; // r26-G11:thinking 块(上游 reasoning_content 翻译而来)
  // r151r:纯空白思考不开块。官方接口以 "each thinking block must contain non-whitespace
  // thinking" 拒收纯空白 thinking 块,而命令行会把这里发出的块原样写进会话记录。
  let pendingThinking = '';
  const thinkParser = createThinkTagParser();
  let nextIndex = 0;
  const toolBlocks = new Map(); // openaiToolIndex → { anthropicIndex, id, name, jsonBuf }
  let finishReason = null;
  let usage = null;
  let rawUsage = null;

  const emitParsedThinkEvents = (evs) => {
    if (!evs || evs.length === 0) return;
    for (const ev of evs) {
      if (!ev || !ev.text) continue;
      if (ev.type === 'thinking') {
        pendingThinking = ''; // r328: 内联 <think> 开启时清空遗留的纯空白 reasoning_content 缓冲
        const idx = ensureThinkingBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'thinking_delta', thinking: ev.text } });
        if (!deferSuccess && toolBlocks.size === 0) notifySuccessOnce();
      } else {
        pendingThinking = '';
        const idx = ensureTextBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'text_delta', text: ev.text } });
        if (!deferSuccess && toolBlocks.size === 0) notifySuccessOnce();
      }
    }
  };

  const closeThinkingBlock = () => {
    if (thinkingOpen !== false) {
      sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: thinkingOpen });
      thinkingOpen = false;
    }
  };
  // r26-G11:thinking 与 text 互斥开关 —— 谁先到谁开;另一种内容到达时先关前者再开,
  // content 与 reasoning 交错的序列因此保持相对序(deepseek 正常是先 reasoning 后
  // content;交错只是防御性保证,绝不把后到的思考 prepend 到已发出的正文块里)。
  const ensureThinkingBlock = () => {
    ensureStarted();
    if (thinkingOpen === false) {
      closeTextBlock();
      const idx = nextIndex++;
      sse(clientRes, 'content_block_start', { type: 'content_block_start', index: idx,
        content_block: { type: 'thinking', thinking: '' } });
      thinkingOpen = idx;
    }
    return thinkingOpen;
  };
  const ensureTextBlock = () => {
    ensureStarted();
    if (textOpen === false) {
      closeThinkingBlock();
      const idx = nextIndex++;
      sse(clientRes, 'content_block_start', { type: 'content_block_start', index: idx,
        content_block: { type: 'text', text: '' } });
      textOpen = idx;
    }
    return textOpen;
  };
  const closeTextBlock = () => {
    if (textOpen !== false) {
      sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: textOpen });
      textOpen = false;
    }
  };

  const handleChunk = (json) => {
    if (json.error) { emitUpstreamError(json); return; }
    if (json.usage) {
      // W8/BB4/r96:各家缓存字段命名的候选表与换算规则全在 utils/openai-usage.js(与非流式共用)。
      rawUsage = json.usage;
      usage = normalizeOpenAIUsage(json.usage);
    }
    const choice = (json.choices || [])[0];
    if (!choice) return;
    const delta = choice.delta || {};

    if (!replayRaw && firstContentMs === null) {
      const hasContent = (
        (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
        (typeof delta.content === 'string' && delta.content.length > 0) ||
        (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
      );
      if (hasContent) {
        firstContentMs = Date.now();
        if (timingEntry) updateProxyTimingFirstContent(timingEntry, firstContentMs);
        ctx?.trace?.markFirstContent?.(firstContentMs);
      }
    }

    // r26-G11:deepseek-reasoner 等上游的思考内容走 delta.reasoning_content,此前
    // 没有分支被静默丢弃 → 翻成 anthropic thinking 流(thinking_delta,与 anthropic
    // 路 thinking 块输出形态对齐)。放在 content 分支前:reasoning 正常先于正文到达。
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
      // 双通道共存：切入 reasoning_content 前，按到达顺序先冲刷未决行首围栏探测缓冲（≤32）与标签前缀缓冲（≤16）
      emitParsedThinkEvents(thinkParser.flushPendingAsLiteral());
      pendingThinking += delta.reasoning_content;
      // 按不变式,缓冲里此前全是空白:只需看新片段有没有非空白字符(/\S/ 与 trim() 同一空白集)
      if (thinkingOpen !== false || /\S/.test(delta.reasoning_content)) {
        const idx = ensureThinkingBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'thinking_delta', thinking: pendingThinking } });
        pendingThinking = '';
        if (!deferSuccess && toolBlocks.size === 0) notifySuccessOnce();
      }
    }

    if (typeof delta.content === 'string' && delta.content.length) {
      emitParsedThinkEvents(thinkParser.push(delta.content));
    }

    if (Array.isArray(delta.tool_calls)) {
      // 延迟至 finish() 校验全部工具参数通过后再开 tool_use 块（纯工具流异常断流/损坏时可返回 HTTP 502 + invalid_tool_args）
      for (const tc of delta.tool_calls) {
        const oaIdx = tc.index ?? 0;
        let entry = toolBlocks.get(oaIdx);
        if (!entry) {
          emitParsedThinkEvents(thinkParser.flush());
          pendingThinking = ''; // r151r:工具调用开始,还没开块的纯空白思考丢弃
          entry = {
            anthropicIndex: null,
            id: tc.id || ('toolu_' + oaIdx + '_' + msgId),
            name: tc.function?.name || '',
            jsonBuf: '',
          };
          toolBlocks.set(oaIdx, entry);
        }
        if (tc.id && !entry.id) entry.id = tc.id;
        if (tc.function?.name && !entry.name) entry.name = tc.function.name;
        const argFrag = tc.function?.arguments;
        if (argFrag) {
          if (entry.jsonBuf.length + argFrag.length > MAX_TOOL_ARGS_UNITS) {
            aborted = true;
            abortProxyTiming(timingEntry);
            upstreamRes.stop?.();
            ctx?.onStreamFailed?.();
            ctx?.trace?.finish?.({
              status: 'error',
              httpStatus: 502,
              errorCategory: 'invalid_tool_args',
              errorSummary: formatInvalidToolArgsMessage(entry.name, 'tool_args_too_large'),
            });
            withFallbackEnd(() => {
              sendInvalidToolArgsError(clientRes, entry.name, 'tool_args_too_large', ctx);
            });
            return;
          }
          entry.jsonBuf += argFrag;
        }
      }
    }

    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  // 安全复审重要 1:解析失败到上限、或还没见过认得的数据块时不认识的内容到上限,就当流在这里结束,不再往下逐行解析
  const overParseBudget = () => parseFailures >= PARSE_FAIL_MAX || (!sawData && unrecUnits >= UNREC_MAX_UNITS);
  // 达上限中止(R240-11 第 5 条):已经发过 message_start 等(started)又因解析失败到上限,内容不完整,
  // 不能调 finish() 按正常 end_turn 收尾,改写 SSE error 事件后结束响应(HTTP 状态保持 200);
  // 还没发流(第 3 类 502 JSON)、以及「不认识内容达上限」触发的上限,仍走 finish()。
  const stopOverBudget = () => {
    if (started && parseFailures >= PARSE_FAIL_MAX) {
      aborted = true;
      abortProxyTiming(timingEntry);
      upstreamRes.stop?.();
      ctx?.trace?.finish?.({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'unknown',
        errorSummary: '上游流解析失败次数过多,回复不完整,已中止',
      });
      withFallbackEnd(() => {
        sendUpstreamError(clientRes, { status: 502, message: '上游流解析失败次数过多,回复不完整,已中止', noRetry: true, secrets: ctx.secrets });
      });
    } else {
      aborted = true;
      upstreamRes.stop?.();
      finish();
    }
  };

  // r255:流式 TextDecoder + lineParts 线性行缓冲,消除 ConsString O(n^2) 展平与跨 chunk 多字节乱码
  const decoder = new TextDecoder('utf-8');
  const lineParts = [];
  let lineUnits = 0;
  let skippingLine = false; // 正在丢弃超长的一行,直到下一个换行
  const recordOversizedLine = (tail) => {
    parseFailures++;
    if (!started) {
      sawNonBlank = true;
      let prefix = '';
      for (let i = 0; i < lineParts.length && prefix.length < UNREC_MAX_UNITS; i++) {
        const need = UNREC_MAX_UNITS - prefix.length;
        const p = lineParts[i];
        prefix += p.length <= need ? p : p.slice(0, need);
      }
      if (prefix.length < UNREC_MAX_UNITS && tail) {
        const need = UNREC_MAX_UNITS - prefix.length;
        prefix += tail.length <= need ? tail : tail.slice(0, need);
      }
      noteUnrec(prefix);
    }
    lineParts.length = 0;
    lineUnits = 0;
  };
  const consumeCompleteLine = (raw) => {
    if (aborted) return;
    const line = raw.trim();
    if (!line) return;
    const pre = started ? undefined : noteLineFlags(line); // 未发流前已解析过这一行,下面复用
    if (!line.startsWith('data:')) {
      // 兜底:CT 声明是 event-stream,却把裸 JSON 错误体当 body 发(某些中转站)。
      // 未发流时识别 .error → 回非 200。跨行 pretty-JSON 靠改动点 A 的 CT 检查拦下,这里只认单行。
      if (pre !== undefined && pre !== PARSE_FAILED && pre?.error) { emitUpstreamError(pre); return; }
    } else {
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { sawData = true; sawDone = true; }
      else if (payload) { // R240-11 第 5 条:空负载 data: 行当心跳,不解析、不进 handleChunk
        const j = pre !== undefined ? pre : parseCounted(payload);
        if (j !== undefined && j !== PARSE_FAILED) { try { handleChunk(j); } catch {} }
        if (aborted) return;
      }
    }
    if (overParseBudget()) { stopOverBudget(); return; }
  };
  upstreamRes.on('data', (chunk) => {
    if (aborted) return;
    const piece = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    if (!piece) return;
    let pos = 0;
    while (pos < piece.length) {
      if (aborted) return;
      const nl = piece.indexOf('\n', pos);
      if (nl !== -1) {
        if (skippingLine) {
          skippingLine = false;
          lineParts.length = 0;
          lineUnits = 0;
          pos = nl + 1;
          continue;
        }
        const seg = piece.slice(pos, nl);
        pos = nl + 1;
        if (lineUnits + seg.length > STREAM_LINE_MAX_UNITS) {
          recordOversizedLine(seg);
          if (overParseBudget()) { stopOverBudget(); return; }
          continue;
        }
        let raw;
        if (lineParts.length === 0) {
          raw = seg;
        } else {
          lineParts.push(seg);
          raw = lineParts.join('');
          lineParts.length = 0;
          lineUnits = 0;
        }
        consumeCompleteLine(raw);
        if (aborted) return;
        continue;
      }
      if (skippingLine) return;
      const tail = piece.slice(pos);
      if (lineUnits + tail.length > STREAM_LINE_MAX_UNITS) {
        recordOversizedLine(tail);
        skippingLine = true;
        if (overParseBudget()) { stopOverBudget(); return; }
        return;
      }
      lineParts.push(tail);
      lineUnits += tail.length;
      return;
    }
  });

  upstreamRes.on('end', () => {
    if (aborted) return;
    const flushTail = decoder.decode();
    // r178b / r255:缓冲区里剩下的半行只拿来更新标记,不送进 handleChunk(与改前一样不处理它)。
    if (!skippingLine) {
      if (flushTail) lineParts.push(flushTail);
      if (!started && lineParts.length > 0) noteLineFlags(lineParts.join('').trim());
    }
    lineParts.length = 0;
    lineUnits = 0;
    if (aborted) return;
    finish();
  });

  // 流结束(或解析超出上限提前结束)时收尾:还没往下发过东西时判断是不是「根本不是回复」,否则补齐收尾事件
  function finish() {
    if (!started) {
      if (unrecParts.length > 0) {
        aborted = true;
        abortProxyTiming(timingEntry);
        upstreamRes.stop?.();
        const unrecSource = pickUnrecognizedSource(unrecParts.join('\n'), replayRaw);
        if (typeof ctx?.onPreStreamNotReply === 'function') {
          ctx.onPreStreamNotReply(unrecSource);
          return;
        }
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: unrecSource });
        withFallbackEnd(() => {
          sendNotReplyError(clientRes, unrecSource, ctx);
        });
        return;
      }
      if (!sawData) {
        aborted = true;
        abortProxyTiming(timingEntry);
        upstreamRes.stop?.();
        const sumOverride = sawNonBlank ? SUMMARY_NO_DATA_LINES : undefined;
        if (typeof ctx?.onPreStreamNotReply === 'function') {
          ctx.onPreStreamNotReply('', sumOverride);
          return;
        }
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: sumOverride || '上游返回空响应' });
        withFallbackEnd(() => {
          sendNotReplyError(clientRes, '', ctx, sumOverride);
        });
        return;
      }
    }
    try {
      emitParsedThinkEvents(thinkParser.flush());
      // 严守失败闭合：先全量校验所有 tool_call 参数；若尚未写头且任一失败，直接返 HTTP 502 + invalid_tool_args
      let validated = [];
      if (toolBlocks.size > 0) {
        const effectiveAborted = streamAborted || (!sawDone && !finishReason);
        for (const entry of toolBlocks.values()) {
          const rep = repairToolArgumentsJson(entry.jsonBuf, { finishReason, streamAborted: effectiveAborted });
          if (!rep.ok) {
            aborted = true;
            abortProxyTiming(timingEntry);
            upstreamRes.stop?.();
            ctx?.onStreamFailed?.();
            ctx?.trace?.finish?.({
              status: 'error',
              httpStatus: 502,
              errorCategory: 'invalid_tool_args',
              errorSummary: formatInvalidToolArgsMessage(entry.name, rep.error),
            });
            withFallbackEnd(() => {
              sendInvalidToolArgsError(clientRes, entry.name, rep.error, ctx);
            });
            return;
          }
          validated.push({ entry, input: rep.value });
        }
      }
      ensureStarted(); // 空但成功的流:仍补出合法(空)的 anthropic 收尾
      closeTextBlock();
      closeThinkingBlock();
      pendingThinking = ''; // r151r:流结束时仍未开块的纯空白思考不发出
      for (const { entry, input } of validated) {
        const aIdx = entry.anthropicIndex !== null ? entry.anthropicIndex : nextIndex++;
        entry.anthropicIndex = aIdx;
        sse(clientRes, 'content_block_start', { type: 'content_block_start', index: aIdx,
          content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } });
        const clean = JSON.stringify(sanitizeToolInput(entry.name, input));
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: aIdx,
          delta: { type: 'input_json_delta', partial_json: clean } });
        sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: aIdx });
      }
      noteUsageIssues(msgId, model, usage);
      const finalStopReason = STOP_MAP[finishReason] || 'end_turn';
      finishProxyTiming(timingEntry, { finishedMs: Date.now() });
      sse(clientRes, 'message_delta', { type: 'message_delta',
        delta: { stop_reason: finalStopReason, stop_sequence: null },
        usage: usage || { output_tokens: 0 } });
      sse(clientRes, 'message_stop', { type: 'message_stop' });
      sentStop = true;
      notifySuccessOnce();
      ctx?.trace?.finish?.({
        status: 'ok',
        httpStatus: 200,
        stopReason: finalStopReason,
        usage: extractOpenAITraceUsage(rawUsage, usage),
      });
      ctx?.setOnClientClose?.(null);
      clientRes.end();
    } catch (err) {
      if (!sentStop) abortProxyTiming(timingEntry);
      ctx?.onStreamFailed?.();
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: err?.message || 'stream finalize failed' });
      if (!clientRes.writableEnded) {
        try { clientRes.end(); } catch {}
      }
    }
  }

  upstreamRes.on('error', (err) => {
    if (aborted) return;
    streamAborted = true;
    // 若已开出工具调用块且流中途断开，一律走失败闭合（SSE event: error，不发 message_stop，不调 onSuccess）
    if (toolBlocks.size > 0) {
      aborted = true;
      abortProxyTiming(timingEntry);
      upstreamRes.stop?.();
      ctx?.onStreamFailed?.();
      const firstTool = toolBlocks.values().next().value;
      ctx?.trace?.finish?.({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'invalid_tool_args',
        errorSummary: formatInvalidToolArgsMessage(firstTool?.name, 'tool_args_truncated'),
      });
      withFallbackEnd(() => {
        sendInvalidToolArgsError(clientRes, firstTool?.name, 'tool_args_truncated', ctx);
      });
      return;
    }
    aborted = true;
    abortProxyTiming(timingEntry);
    upstreamRes.stop?.();
    if (!started) {
      if (typeof ctx?.onPreStreamError === 'function') {
        ctx.onPreStreamError({ __streamError: err });
        return;
      }
      // 服务商已回 200 后读正文断开:请求已发出、服务商可能已开始处理,重试可能重复扣费 → 别重试
      ctx?.trace?.finish?.({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'network_non_retryable',
        errorSummary: 'upstream stream error: ' + (err?.message || ''),
      });
      withFallbackEnd(() => {
        sendUpstreamError(clientRes, { status: 502, message: 'upstream stream error: ' + (err?.message || ''), noRetry: true, secrets: ctx.secrets });
      });
    } else {
      ctx?.trace?.finish?.({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'network_non_retryable',
        errorSummary: 'upstream stream error: ' + (err?.message || ''),
      });
      try { clientRes.end(); } catch {}
    }
  });
}

class InvalidToolArgsError extends Error {
  constructor(toolName, reasonCode) {
    super(formatInvalidToolArgsMessage(toolName, reasonCode));
    this.code = 'INVALID_TOOL_ARGS';
    this.toolName = toolName;
    this.reasonCode = reasonCode;
  }
}

// non-streaming fallback
function openAIToAnthropicMessage(json, model, { streamAborted = false } = {}) {
  const choice = (json.choices || [])[0] || {};
  const m = choice.message || {};
  const content = [];
  // r26-G11:非流式同样翻译 reasoning_content → thinking 块(置于正文前,与流式同序);
  // 空/纯空白不下发(与 G5 请求方向的空 thinking 处置同口径)。
  if (typeof m.reasoning_content === 'string' && m.reasoning_content.trim() !== '') {
    content.push({ type: 'thinking', thinking: m.reasoning_content });
  }
  if (typeof m.content === 'string' && m.content.length > 0) {
    for (const seg of splitThinkTags(m.content)) {
      if (!seg.text) continue;
      if (seg.type === 'thinking') content.push({ type: 'thinking', thinking: seg.text });
      else content.push({ type: 'text', text: seg.text });
    }
  }
  for (const tc of m.tool_calls || []) {
    const name = tc.function?.name;
    const rep = repairToolArgumentsJson(tc.function?.arguments, {
      finishReason: choice.finish_reason,
      streamAborted,
    });
    if (!rep.ok) {
      throw new InvalidToolArgsError(name, rep.error);
    }
    content.push({ type: 'tool_use', id: tc.id, name, input: sanitizeToolInput(name, rep.value) });
  }
  const usage = normalizeOpenAIUsage(json.usage);
  const id = json.id || ('msg_' + Math.random().toString(36).slice(2));
  noteUsageIssues(id, model, usage);
  return {
    id,
    type: 'message', role: 'assistant', model, content,
    stop_reason: STOP_MAP[choice.finish_reason] || 'end_turn', stop_sequence: null,
    usage,
  };
}

function ollamaToAnthropicMessage(json, model) {
  const msg = isPlainObject(json?.message) ? json.message : {};
  const content = [];
  const id = json?.id || ('msg_' + Math.random().toString(36).slice(2, 14));
  if (typeof msg.thinking === 'string' && /\S/.test(msg.thinking)) {
    content.push({ type: 'thinking', thinking: msg.thinking });
  }
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    for (const seg of splitThinkTags(msg.content)) {
      if (!seg.text) continue;
      if (seg.type === 'thinking') content.push({ type: 'thinking', thinking: seg.text });
      else content.push({ type: 'text', text: seg.text });
    }
  }
  const doneReason = json?.done_reason || null;
  const tcs = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (let i = 0; i < tcs.length; i += 1) {
    const tc = tcs[i];
    const name = tc?.function?.name || '';
    const tcId = tc?.id || `toolu_ollama_${i}_${id}`;
    const rep = repairToolArgumentsJson(tc?.function?.arguments, {
      finishReason: doneReason,
      streamAborted: false,
    });
    if (!rep.ok) throw new InvalidToolArgsError(name, rep.error);
    content.push({ type: 'tool_use', id: tcId, name, input: sanitizeToolInput(name, rep.value) });
  }
  const usage = normalizeOllamaUsage(json);
  noteUsageIssues(id, model, usage);
  const stopReason = STOP_MAP[doneReason] || (tcs.length > 0 ? 'tool_use' : 'end_turn');
  return {
    id,
    type: 'message', role: 'assistant', model, content,
    stop_reason: stopReason, stop_sequence: null,
    usage,
  };
}

export function streamOllamaToAnthropic(upstreamRes, clientRes, model, ctx) {
  const msgId = 'msg_' + Math.random().toString(36).slice(2, 14);
  let started = false;
  let aborted = false;
  let sentStop = false;
  let sawDone = false;
  let sawData = false;
  let streamAborted = false;
  let successNotified = false;
  let firstContentMs = null;
  let timingEntry = null;
  let textOpen = false;
  let thinkingOpen = false;
  let pendingThinking = '';
  const thinkParser = createThinkTagParser();
  let nextIndex = 0;
  const toolBlocks = new Map();
  let finishReason = null;
  let usage = null;
  let rawDoneJson = null;
  const unrecParts = [];
  let unrecUnits = 0;
  let parseFailures = 0;

  const notifySuccessOnce = () => {
    if (successNotified || aborted) return;
    successNotified = true;
    ctx?.onSuccess?.();
  };
  const deferSuccess = Boolean(ctx?.hasTools);

  ctx?.setOnClientClose?.(() => {
    if (clientRes.writableEnded) return;
    aborted = true;
    if (!sentStop) abortProxyTiming(timingEntry);
    upstreamRes.stop?.();
    ctx?.onStreamFailed?.();
  });

  const ensureStarted = () => {
    if (started) return;
    started = true;
    ctx?.onStreamStarted?.();
    timingEntry = recordProxyTimingStart(msgId, {
      requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
      firstContentMs,
      source: 'openai-proxy-ollama',
    });
    clientRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
    });
    sse(clientRes, 'message_start', {
      type: 'message_start',
      message: { id: msgId, type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  };
  const closeThinkingBlock = () => {
    if (thinkingOpen !== false) {
      sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: thinkingOpen });
      thinkingOpen = false;
    }
  };
  const closeTextBlock = () => {
    if (textOpen !== false) {
      sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: textOpen });
      textOpen = false;
    }
  };
  const ensureThinkingBlock = () => {
    ensureStarted();
    if (thinkingOpen === false) {
      closeTextBlock();
      const idx = nextIndex++;
      sse(clientRes, 'content_block_start', { type: 'content_block_start', index: idx,
        content_block: { type: 'thinking', thinking: '' } });
      thinkingOpen = idx;
    }
    return thinkingOpen;
  };
  const ensureTextBlock = () => {
    ensureStarted();
    if (textOpen === false) {
      closeThinkingBlock();
      const idx = nextIndex++;
      sse(clientRes, 'content_block_start', { type: 'content_block_start', index: idx,
        content_block: { type: 'text', text: '' } });
      textOpen = idx;
    }
    return textOpen;
  };
  const emitParsed = (evs) => {
    for (const ev of evs) {
      if (!ev || !ev.text) continue;
      if (ev.type === 'thinking') {
        pendingThinking = '';
        const idx = ensureThinkingBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'thinking_delta', thinking: ev.text } });
        if (!deferSuccess && toolBlocks.size === 0) notifySuccessOnce();
      } else {
        pendingThinking = '';
        const idx = ensureTextBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'text_delta', text: ev.text } });
        if (!deferSuccess && toolBlocks.size === 0) notifySuccessOnce();
      }
    }
  };

  const handleLine = (raw) => {
    if (aborted) return;
    const line = raw.trim();
    if (!line) return;
    let j;
    try { j = JSON.parse(line); } catch {
      parseFailures++;
      const room = UNREC_MAX_UNITS - unrecUnits;
      if (room > 0) { const p = line.slice(0, room); unrecParts.push(p); unrecUnits += p.length + 1; }
      return;
    }
    if (!isPlainObject(j)) {
      const room = UNREC_MAX_UNITS - unrecUnits;
      if (room > 0) { const p = line.slice(0, room); unrecParts.push(p); unrecUnits += p.length + 1; }
      return;
    }
    if (j.error) {
      aborted = true;
      abortProxyTiming(timingEntry);
      upstreamRes.stop?.();
      if (!started && typeof ctx?.onPreStreamError === 'function') {
        ctx.onPreStreamError(j);
        return;
      }
      const hit = extractUpstreamErrorSafe(j, ctx?.secrets || []);
      const diag = diagnoseUpstreamError({ status: 200, codeStatus: hit.codeStatus, message: hit.message, codes: hit.codes, contentType: 'application/json', startedAt: ctx?.startedAt });
      ctx?.trace?.finish?.({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: hit.message });
      sendOkBodyError(clientRes, j, ctx, normalizeContextOverflow);
      return;
    }
    sawData = true;
    const m = isPlainObject(j.message) ? j.message : {};
    if (firstContentMs === null && ((typeof m.thinking === 'string' && m.thinking) || (typeof m.content === 'string' && m.content) || (Array.isArray(m.tool_calls) && m.tool_calls.length))) {
      firstContentMs = Date.now();
      if (timingEntry) updateProxyTimingFirstContent(timingEntry, firstContentMs);
      ctx?.trace?.markFirstContent?.(firstContentMs);
    }
    if (typeof m.thinking === 'string' && m.thinking.length) {
      emitParsed(thinkParser.flushPendingAsLiteral());
      pendingThinking += m.thinking;
      if (thinkingOpen !== false || /\S/.test(m.thinking)) {
        const idx = ensureThinkingBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'thinking_delta', thinking: pendingThinking } });
        pendingThinking = '';
        if (!deferSuccess && toolBlocks.size === 0) notifySuccessOnce();
      }
    }
    if (typeof m.content === 'string' && m.content.length) {
      emitParsed(thinkParser.push(m.content));
    }
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      for (let i = 0; i < m.tool_calls.length; i += 1) {
        const tc = m.tool_calls[i];
        emitParsed(thinkParser.flush());
        pendingThinking = '';
        const idxKey = toolBlocks.size;
        const id = tc?.id || `toolu_ollama_${idxKey}_${msgId}`;
        const name = tc?.function?.name || '';
        const args = tc?.function?.arguments;
        const jsonBuf = typeof args === 'string' ? args : (args !== undefined ? JSON.stringify(args) : '');
        if (jsonBuf.length > MAX_TOOL_ARGS_UNITS) {
          aborted = true;
          abortProxyTiming(timingEntry);
          upstreamRes.stop?.();
          ctx?.onStreamFailed?.();
          ctx?.trace?.finish?.({
            status: 'error',
            httpStatus: 502,
            errorCategory: 'invalid_tool_args',
            errorSummary: formatInvalidToolArgsMessage(name, 'tool_args_too_large'),
          });
          sendInvalidToolArgsError(clientRes, name, 'tool_args_too_large', ctx);
          return;
        }
        const entry = { anthropicIndex: null, id, name, jsonBuf };
        toolBlocks.set(idxKey, entry);
      }
    }
    if (j.done === true) {
      sawDone = true;
      finishReason = j.done_reason || (toolBlocks.size > 0 ? 'tool_calls' : 'stop');
      rawDoneJson = j;
      usage = normalizeOllamaUsage(j);
    }
  };

  const finish = () => {
    if (aborted) return;
    if (!started && !sawData) {
      aborted = true;
      abortProxyTiming(timingEntry);
      upstreamRes.stop?.();
      const unrecRaw = unrecParts.join('\n');
      if (typeof ctx?.onPreStreamNotReply === 'function') {
        ctx.onPreStreamNotReply(unrecRaw);
        return;
      }
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: unrecRaw || '上游返回空响应' });
      sendNotReplyError(clientRes, unrecRaw, ctx);
      return;
    }
    try {
      emitParsed(thinkParser.flush());
      let validated = [];
      if (toolBlocks.size > 0) {
        const effectiveAborted = streamAborted || !sawDone;
        for (const entry of toolBlocks.values()) {
          const rep = repairToolArgumentsJson(entry.jsonBuf, { finishReason, streamAborted: effectiveAborted });
          if (!rep.ok) {
            aborted = true;
            abortProxyTiming(timingEntry);
            upstreamRes.stop?.();
            ctx?.onStreamFailed?.();
            ctx?.trace?.finish?.({
              status: 'error',
              httpStatus: 502,
              errorCategory: 'invalid_tool_args',
              errorSummary: formatInvalidToolArgsMessage(entry.name, rep.error),
            });
            sendInvalidToolArgsError(clientRes, entry.name, rep.error, ctx);
            return;
          }
          validated.push({ entry, input: rep.value });
        }
      }
      ensureStarted();
      closeTextBlock();
      closeThinkingBlock();
      pendingThinking = '';
      for (const { entry, input } of validated) {
        const aIdx = entry.anthropicIndex !== null ? entry.anthropicIndex : nextIndex++;
        entry.anthropicIndex = aIdx;
        sse(clientRes, 'content_block_start', { type: 'content_block_start', index: aIdx,
          content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } });
        const clean = JSON.stringify(sanitizeToolInput(entry.name, input));
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: aIdx,
          delta: { type: 'input_json_delta', partial_json: clean } });
        sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: aIdx });
      }
      noteUsageIssues(msgId, model, usage);
      const finalStopReason = STOP_MAP[finishReason] || (toolBlocks.size > 0 ? 'tool_use' : 'end_turn');
      finishProxyTiming(timingEntry, { finishedMs: Date.now() });
      sse(clientRes, 'message_delta', { type: 'message_delta',
        delta: { stop_reason: finalStopReason, stop_sequence: null },
        usage: usage || { output_tokens: 0 } });
      sse(clientRes, 'message_stop', { type: 'message_stop' });
      sentStop = true;
      notifySuccessOnce();
      ctx?.trace?.finish?.({
        status: 'ok',
        httpStatus: 200,
        stopReason: finalStopReason,
        usage: extractOllamaTraceUsage(rawDoneJson, usage),
      });
      ctx?.setOnClientClose?.(null);
      clientRes.end();
    } catch (err) {
      if (!sentStop) abortProxyTiming(timingEntry);
      ctx?.onStreamFailed?.();
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: err?.message || 'ollama stream finalize failed' });
      if (!clientRes.writableEnded) { try { clientRes.end(); } catch {} }
    }
  };

  const decoder = new TextDecoder('utf-8');
  let rem = '';
  upstreamRes.on('data', (chunk) => {
    if (aborted) return;
    rem += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = rem.indexOf('\n')) !== -1) {
      const line = rem.slice(0, nl);
      rem = rem.slice(nl + 1);
      handleLine(line);
      if (aborted || parseFailures >= PARSE_FAIL_MAX) {
        if (!aborted && parseFailures >= PARSE_FAIL_MAX) {
          aborted = true;
          abortProxyTiming(timingEntry);
          upstreamRes.stop?.();
          ctx?.onStreamFailed?.();
          ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: '上游流解析失败次数过多,回复不完整,已中止' });
          sendUpstreamError(clientRes, { status: 502, message: '上游流解析失败次数过多,回复不完整,已中止', noRetry: true, secrets: ctx.secrets });
        }
        return;
      }
    }
    if (rem.length > STREAM_LINE_MAX_UNITS) {
      parseFailures++;
      rem = '';
      if (parseFailures >= PARSE_FAIL_MAX) {
        aborted = true;
        abortProxyTiming(timingEntry);
        upstreamRes.stop?.();
        ctx?.onStreamFailed?.();
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: '上游流解析失败次数过多,回复不完整,已中止' });
        if (!started && !clientRes.headersSent) {
          sendUpstreamError(clientRes, { status: 502, message: '上游流解析失败次数过多,回复不完整,已中止', noRetry: true, secrets: ctx.secrets });
        } else if (!clientRes.writableEnded) {
          try { clientRes.end(); } catch {}
        }
        return;
      }
    }
  });
  upstreamRes.on('end', () => {
    if (aborted) return;
    rem += decoder.decode();
    if (rem.trim()) handleLine(rem);
    rem = '';
    finish();
  });
  upstreamRes.on('error', (err) => {
    if (aborted) return;
    streamAborted = true;
    aborted = true;
    abortProxyTiming(timingEntry);
    upstreamRes.stop?.();
    if (toolBlocks.size > 0) {
      ctx?.onStreamFailed?.();
      const firstTool = toolBlocks.values().next().value;
      ctx?.trace?.finish?.({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'invalid_tool_args',
        errorSummary: formatInvalidToolArgsMessage(firstTool?.name, 'tool_args_truncated'),
      });
      sendInvalidToolArgsError(clientRes, firstTool?.name, 'tool_args_truncated', ctx);
      return;
    }
    if (!started && typeof ctx?.onPreStreamError === 'function') {
      ctx.onPreStreamError({ __streamError: err });
      return;
    }
    const errMsg = 'upstream stream error: ' + (err?.message || '');
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'network_non_retryable', errorSummary: errMsg });
    if (!started) {
      sendUpstreamError(clientRes, { status: 502, message: errMsg, noRetry: true, secrets: ctx.secrets });
    } else {
      try { clientRes.end(); } catch {}
    }
  });
}

// 上游 HTTP 200 的两种出错(r240,写出口在 utils/upstream-errors.js):
// · 200 但内容是错误(sendOkBodyError):中转站常在 200 下返 JSON 错误体,按归类表回非 200 标准错误体(CLI 才透出上游 message);
// · 200 但不是回复(sendNotReplyError,r178b 第 3 类):502(命中额度类回 429)+ 别重试,message = 固定前缀 + 上游原文摘要。
// 响应头已经发出时由统一出口退化成 SSE error 事件。

// 整段 JSON 是不是「回复的形状」:choices 非空数组,第一个元素是带 message 或 finish_reason 字段的对象。
function isReplyShape(j) {
  if (!isPlainObject(j) || !Array.isArray(j.choices) || j.choices.length === 0) return false;
  const c0 = j.choices[0];
  return isPlainObject(c0) && (Object.prototype.hasOwnProperty.call(c0, 'message') || Object.prototype.hasOwnProperty.call(c0, 'finish_reason'));
}

// r240 A16:非流式请求收到流式文本时,逐行解析(判法与流式转换相同:data: 行与裸 JSON 行;注释与
// event/id/retry 字段行跳过),合成一份非流式回复。去向:
//   1. 有顶层带真值 error 的块 → 按「200 但内容是错误」归类回错误(先给正文后出错的流也在这里显示原因);
//   2. 没有任何认得的数据块、也没有 [DONE] → 第 3 类(摘要取不认识的内容;只有注释时写「流里没有任何数据行」);
//   3. 其余 → 200:有结束标记但没有内容时是空回复(与同一份流走流式请求一致);被截断的流照给已收到的内容,
//      stop_reason 取 end_turn。合成结果交给 openAIToAnthropicMessage,与非流式 JSON 回复同一条翻译路径。
// R240-11 第 5 条:空负载 data: 行(心跳)跳过,不计入解析失败、不记不认识的内容(与流式转换同口径)。
function respondAggregatedStream(clientRes, txt, model, ctx) {
  let sawData = false;
  let sawDone = false;
  let sawNonBlank = false;
  let errorChunk = null;
  const unrec = [];
  let unrecUnits = 0;
  let id;
  let text = '';
  let reasoning = '';
  let finishReason = null;
  let usage;
  const tools = new Map(); // OpenAI tool_call index → { id, type, function: { name, arguments } }
  const take = (j, raw) => {
    if (isPlainObject(j) && j.error) { if (!errorChunk) errorChunk = j; return; }
    if (!isStreamChunkShape(j)) {
      const room = UNREC_MAX_UNITS - unrecUnits; // 按剩余额度切片:单行超长时也只留到上限
      if (room > 0) { const piece = raw.length > room ? raw.slice(0, room) : raw; unrec.push(piece); unrecUnits += piece.length + 1; }
      return;
    }
    sawData = true;
    if (id === undefined && typeof j.id === 'string') id = j.id;
    if (isPlainObject(j.usage)) usage = j.usage; // 取最后一个 usage
    const choice = j.choices?.[0];
    if (!isPlainObject(choice)) return;
    const delta = isPlainObject(choice.delta) ? choice.delta : {};
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (typeof delta.content === 'string') text += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc?.index ?? 0;
        let t = tools.get(idx);
        if (!t) { t = { id: undefined, type: 'function', function: { name: '', arguments: '' } }; tools.set(idx, t); }
        if (tc?.id && !t.id) t.id = tc.id;
        if (tc?.function?.name && !t.function.name) t.function.name = tc.function.name;
        if (typeof tc?.function?.arguments === 'string') t.function.arguments += tc.function.arguments;
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };
  let failures = 0;
  // 逐行用 indexOf 往后走,不生成整段数组。安全复审重要 1:解析失败到 PARSE_FAIL_MAX 次、或还没见过认得的数据块时
  // 不认识的内容累计到 UNREC_MAX_UNITS,就当流在这里结束(还没见过数据块即第 3 类)。
  // R240-11 第 5 条:空负载 data: 行是心跳,跳过、不计失败(聚合应答仍按截断流照给已收到内容)。
  for (let pos = 0; pos < txt.length;) {
    let nl = txt.indexOf('\n', pos);
    if (nl === -1) nl = txt.length;
    const line = txt.slice(pos, nl).trim();
    pos = nl + 1;
    if (!line) continue;
    sawNonBlank = true;
    let payload = line;
    if (line.startsWith('data:')) {
      payload = line.slice(5).trim();
      if (!payload) continue; // R240-11 第 5 条:空负载 data: 行当心跳,不算解析失败、不记不认识内容
      if (payload === '[DONE]') { sawData = true; sawDone = true; continue; }
    } else if (line[0] === ':' || /^(event|id|retry):/.test(line)) {
      continue; // SSE 字段行与注释(心跳)
    }
    let j;
    try { j = JSON.parse(payload); } catch { j = undefined; failures++; }
    take(j, payload);
    if (failures >= PARSE_FAIL_MAX || (!sawData && unrecUnits >= UNREC_MAX_UNITS)) break;
  }
  if (errorChunk) {
    if (typeof ctx?.onPreStreamError === 'function') { ctx.onPreStreamError(errorChunk); return; }
    const hit = extractUpstreamErrorSafe(errorChunk, ctx?.secrets || []);
    const diag = diagnoseUpstreamError({ status: 200, codeStatus: hit.codeStatus, message: hit.message, codes: hit.codes, contentType: 'application/json', startedAt: ctx?.startedAt });
    ctx?.trace?.finish?.({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: hit.message });
    sendOkBodyError(clientRes, errorChunk, ctx, normalizeContextOverflow);
    return;
  }
  if (!sawData) {
    if (unrec.length > 0) {
      const src = pickUnrecognizedSource(unrec.join('\n'), txt);
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: src });
      sendNotReplyError(clientRes, src, ctx);
    } else {
      const sumOverride = sawNonBlank ? SUMMARY_NO_DATA_LINES : undefined;
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: sumOverride || '上游返回空响应' });
      sendNotReplyError(clientRes, '', ctx, sumOverride);
    }
    return;
  }
  const message = { role: 'assistant', content: text || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.size > 0) {
    message.tool_calls = [...tools.entries()].sort((a, b) => a[0] - b[0])
      .map(([idx, t]) => ({ ...t, id: t.id || ('toolu_' + idx + '_' + Math.random().toString(36).slice(2, 10)) }));
  }
  let msg;
  try {
    const streamAborted = tools.size > 0 && !sawDone && !finishReason;
    msg = openAIToAnthropicMessage({ id, choices: [{ index: 0, message, finish_reason: finishReason }], usage }, model, { streamAborted });
  } catch (err) {
    if (err?.code === 'INVALID_TOOL_ARGS') {
      ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: err.message });
      sendInvalidToolArgsError(clientRes, err.toolName, err.reasonCode, ctx);
      return;
    }
    throw err;
  }
  if (clientRes.writableEnded || clientRes.destroyed) return;
  ctx?.onSuccess?.();
  const timingEntry = recordProxyTimingStart(msg.id, {
    requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
    finishedMs: Date.now(),
    nonStreaming: true,
    source: 'openai-proxy',
  });
  try {
    clientRes.writeHead(200, {
      'Content-Type': 'application/json',
      ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
    });
    ctx?.trace?.finish?.({
      status: 'ok',
      httpStatus: 200,
      stopReason: msg.stop_reason,
      usage: extractOpenAITraceUsage(usage, msg.usage),
    });
    clientRes.end(JSON.stringify(msg));
  } catch (err) {
    abortProxyTiming(timingEntry);
    throw err;
  }
}

async function runStreamWithPreRetry(makeStreamFn, clientRes, ctx) {
  return new Promise((resolve) => {
    let settled = false;
    const onClose = () => done({ retry: false });
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (typeof clientRes?.off === 'function') clientRes.off('close', onClose);
      else if (typeof clientRes?.removeListener === 'function') clientRes.removeListener('close', onClose);
      resolve(val);
    };
    if (clientRes?.destroyed && !clientRes?.writableEnded) {
      done({ retry: false });
      return;
    }
    if (typeof clientRes?.once === 'function') clientRes.once('close', onClose);
    const innerCtx = {
      ...ctx,
      onStreamStarted: () => { ctx?.onStreamStarted?.(); done({ retry: false }); },
      onStreamFailed: () => { ctx?.onStreamFailed?.(); done({ retry: false }); },
      onPreStreamError: (chunk) => done({ retry: true, errorChunk: chunk }),
      onPreStreamNotReply: (raw, sumOverride) => done({ retry: false, notReplyRaw: raw, summaryOverride: sumOverride }),
    };
    try {
      makeStreamFn(innerCtx);
    } catch {
      done({ retry: false });
    }
  });
}

async function respondOllamaOk(upstreamResp, wantStream, clientRes, model, ctx) {
  if (wantStream) {
    return runStreamWithPreRetry((innerCtx) => {
      const s = streamFromWeb(upstreamResp.body);
      ctx.registerStream?.(s);
      streamOllamaToAnthropic(s, clientRes, model, innerCtx);
    }, clientRes, ctx);
  }
  const { buf, overflow, failed: readFailed } = await readCapped(upstreamResp.body, OK_BODY_MAX_BYTES);
  if (readFailed) {
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'network_non_retryable', errorSummary: 'upstream response read failed' });
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify(openAIToAnthropicMessage({}, model)));
    return { retry: false };
  }
  if (overflow) {
    const sample = new TextDecoder().decode(buf.subarray(0, 64 * 1024));
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: sample || '上游响应超过 16 MiB 上限' });
    sendNotReplyError(clientRes, sample, ctx);
    return { retry: false };
  }
  const txt = new TextDecoder().decode(buf);
  if (!txt.trim()) {
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: '上游返回空响应' });
    sendNotReplyError(clientRes, '', ctx);
    return { retry: false };
  }
  let j = null;
  try { j = JSON.parse(txt); } catch {}
  if (j && j.error) return { retry: true, errorChunk: j };
  if (isPlainObject(j) && isPlainObject(j.message)) {
    let msg;
    try { msg = ollamaToAnthropicMessage(j, model); } catch (err) {
      if (err?.code === 'INVALID_TOOL_ARGS') {
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: err.message });
        sendInvalidToolArgsError(clientRes, err.toolName, err.reasonCode, ctx);
        return { retry: false };
      }
      throw err;
    }
    if (clientRes.writableEnded || clientRes.destroyed) return { retry: false };
    ctx?.onSuccess?.();
    const timingEntry = recordProxyTimingStart(msg.id, {
      requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
      finishedMs: Date.now(),
      nonStreaming: true,
      source: 'openai-proxy-ollama',
    });
    try {
      clientRes.writeHead(200, {
        'Content-Type': 'application/json',
        ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
      });
      ctx?.trace?.finish?.({
        status: 'ok',
        httpStatus: 200,
        stopReason: msg.stop_reason,
        usage: extractOllamaTraceUsage(j, msg.usage),
      });
      clientRes.end(JSON.stringify(msg));
    } catch (err) {
      abortProxyTiming(timingEntry);
      throw err;
    }
    return { retry: false };
  }
  ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: txt });
  sendNotReplyError(clientRes, isPlainObject(j) ? j : txt, ctx);
  return { retry: false };
}

async function respondOk(upstreamResp, wantStream, clientRes, model, ctx) {
  if (wantStream) {
    const ct = upstreamResp.headers.get('content-type') || '';
    if (/event-stream/i.test(ct)) {
      if (ctx?.allowPreStreamRetry) {
        return runStreamWithPreRetry((innerCtx) => {
          const s = streamFromWeb(upstreamResp.body);
          ctx.registerStream?.(s);
          streamOpenAIToAnthropic(s, clientRes, model, innerCtx);
        }, clientRes, ctx);
      }
      const s = streamFromWeb(upstreamResp.body);
      ctx.registerStream?.(s);
      streamOpenAIToAnthropic(s, clientRes, model, ctx);
      return { retry: false };
    }
  }
  const { buf, overflow, failed: readFailed } = await readCapped(upstreamResp.body, OK_BODY_MAX_BYTES);
  if (readFailed) {
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'network_non_retryable', errorSummary: 'upstream response read failed' });
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify(openAIToAnthropicMessage({}, model)));
    return { retry: false };
  }
  if (overflow) {
    const sample = new TextDecoder().decode(buf.subarray(0, 64 * 1024));
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: sample || '上游响应超过 16 MiB 上限' });
    sendNotReplyError(clientRes, sample, ctx);
    return { retry: false };
  }
  const txt = new TextDecoder().decode(buf);
  if (!txt.trim()) {
    ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: '上游返回空响应' });
    sendNotReplyError(clientRes, '', ctx);
    return { retry: false };
  }
  let j = null;
  try { j = JSON.parse(txt); } catch {}
  if (j && j.error) {
    if (ctx?.allowPreStreamRetry) return { retry: true, errorChunk: j };
    const hit = extractUpstreamErrorSafe(j, ctx?.secrets || []);
    const diag = diagnoseUpstreamError({ status: 200, codeStatus: hit.codeStatus, message: hit.message, codes: hit.codes, contentType: 'application/json', startedAt: ctx?.startedAt });
    ctx?.trace?.finish?.({ status: 'error', httpStatus: diag.status, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: hit.message });
    sendOkBodyError(clientRes, j, ctx, normalizeContextOverflow);
    return { retry: false };
  }
  if (isReplyShape(j)) {
    let msg;
    try { msg = openAIToAnthropicMessage(j, model); } catch (err) {
      if (err?.code === 'INVALID_TOOL_ARGS') {
        ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'invalid_tool_args', errorSummary: err.message });
        sendInvalidToolArgsError(clientRes, err.toolName, err.reasonCode, ctx);
        return { retry: false };
      }
      throw err;
    }
    if (clientRes.writableEnded || clientRes.destroyed) return { retry: false };
    ctx?.onSuccess?.();
    const timingEntry = recordProxyTimingStart(msg.id, {
      requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
      finishedMs: Date.now(),
      nonStreaming: true,
      source: 'openai-proxy',
    });
    try {
      clientRes.writeHead(200, {
        'Content-Type': 'application/json',
        ...(ctx?.failoverTried > 0 ? { 'x-cgui-key-failover-tried': String(ctx.failoverTried) } : {}),
      });
      ctx?.trace?.finish?.({
        status: 'ok',
        httpStatus: 200,
        stopReason: msg.stop_reason,
        usage: extractOpenAITraceUsage(j.usage, msg.usage),
      });
      clientRes.end(JSON.stringify(msg));
    } catch (err) {
      abortProxyTiming(timingEntry);
      throw err;
    }
    return { retry: false };
  }
  if (!j && /(?:^|\n)[^\S\n]*data:/.test(txt)) {
    if (wantStream) {
      if (ctx?.allowPreStreamRetry) {
        return runStreamWithPreRetry((innerCtx) => {
          const s = streamFromWeb(new Response(txt).body);
          ctx.registerStream?.(s);
          streamOpenAIToAnthropic(s, clientRes, model, innerCtx, txt);
        }, clientRes, ctx);
      }
      const s = streamFromWeb(new Response(txt).body);
      ctx.registerStream?.(s);
      streamOpenAIToAnthropic(s, clientRes, model, ctx, txt);
      return { retry: false };
    }
    let aggErr = null;
    const innerCtx = ctx?.allowPreStreamRetry ? { ...ctx, onPreStreamError: (c) => { aggErr = c; } } : ctx;
    respondAggregatedStream(clientRes, txt, model, innerCtx);
    if (aggErr) return { retry: true, errorChunk: aggErr };
    return { retry: false };
  }
  ctx?.trace?.finish?.({ status: 'error', httpStatus: 502, errorCategory: 'unknown', errorSummary: txt });
  sendNotReplyError(clientRes, isPlainObject(j) ? j : txt, ctx);
  return { retry: false };
}

// ── proxy server ──────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handle(req, clientRes) {
  const startedAt = Date.now(); // r240:从代理收到请求起计时(超过 10 秒才决定回错误的,一律别重试)
  const gate = inspectProxyRequest(req, { protocol: 'openai', boundPort });
  if (gate.action === 'reject') {
    writeProxyRejection(clientRes, gate);
    return;
  }
  const routeEntry = gate.action === 'isolated' ? gate.entry : null;
  const effectiveUrl = routeEntry ? gate.strippedUrl : req.url;
  const effectivePathname = routeEntry ? gate.strippedPathname : gate.rawPathname;
  const providerFp = routeEntry ? routeEntry.providerFp : '';

  // r11-⑨:count_tokens —— OpenAI 协议上游没有等价端点，直接本地估算返回，不转发到任何地址。
  if (isCountTokensRequest(req.method, effectiveUrl)) {
    let parsedBody = {};
    try { parsedBody = JSON.parse(await readBody(req)) || {}; } catch {}
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    const estimatedBody = { ...estimateInputTokens(parsedBody), estimated: true };
    recordCountTokensOutcome({ providerFp, model: parsedBody.model, estimated: true, inputTokens: estimatedBody.input_tokens });
    clientRes.end(JSON.stringify(estimatedBody));
    return;
  }
  if (req.method !== 'POST' || !effectivePathname.includes('/v1/messages')) {
    clientRes.writeHead(404); clientRes.end('not found'); return;
  }
  // 快照 upstream:分支 A 严格取不可变 routeEntry.upstream（零读模块级 upstream），分支 B 取全局 upstream。
  const up = routeEntry ? routeEntry.upstream : upstream;
  if (!up) {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'openai',
      transport: 'openai_chat',
      providerName: 'OpenAI 兼容代理',
      upstreamUrl: '',
      bodyBytes: 0,
      startedAt,
    });
    tr.finish({
      status: 'error',
      httpStatus: 503,
      errorCategory: 'upstream_unconfigured',
      errorSummary: 'OpenAI upstream not configured',
    });
    clientRes.writeHead(503, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'OpenAI upstream not configured' } }));
    return;
  }
  const useOllamaInit = isOllamaUpstream(up);
  const openAIUrl = routeEntry
    ? buildSafeUpstreamUrl(up.baseURL, '/chat/completions')
    : (up.baseURL + '/chat/completions');
  const ollamaUrl = useOllamaInit ? normalizeOllamaChatUrl(up.baseURL) : '';
  const initialTransport = useOllamaInit ? 'ollama_native' : 'openai_chat';
  const initialUrl = useOllamaInit ? ollamaUrl : openAIUrl;
  const pool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.apiKey, apiKeys: up.apiKeys, strategy: up.keyPoolStrategy });
  const allSecrets = pool.getAllSecrets();
  const baseReqSecrets = allSecrets.length ? allSecrets : (up.apiKey ? [up.apiKey] : []);
  const reqSecrets = routeEntry
    ? [...new Set([...baseReqSecrets, routeEntry.capToken, routeEntry.reqSecret].filter(Boolean))]
    : baseReqSecrets;

  let rawBodyStr = '';
  try { rawBodyStr = await readBody(req); }
  catch {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'openai',
      transport: initialTransport,
      providerName: up.providerName || 'OpenAI 兼容代理',
      upstreamUrl: initialUrl,
      bodyBytes: 0,
      startedAt,
      secrets: reqSecrets,
    });
    tr.finish({ status: 'aborted' });
    return;
  }
  const rawBodyBytes = Buffer.byteLength(rawBodyStr, 'utf8');
  let body;
  try {
    body = JSON.parse(rawBodyStr);
    if (!isPlainObject(body)) throw new Error('not object');
  } catch {
    const tr = requestTraceStore.beginRequestTrace({
      protocol: 'openai',
      transport: initialTransport,
      providerName: up.providerName || 'OpenAI 兼容代理',
      upstreamUrl: initialUrl,
      bodyBytes: rawBodyBytes,
      startedAt,
      secrets: reqSecrets,
    });
    tr.finish({
      status: 'error',
      httpStatus: 400,
      errorCategory: 'bad_request',
      errorSummary: '请求体不是合法 JSON',
    });
    clientRes.writeHead(400); clientRes.end('bad json'); return;
  }

  // r151m:转发前按当前 provider 的 models/defaultModel 兜底映射 claude 名。映射只作用于
  // 发往上游的请求(含 vision 判定 / reasoning_effort 等一切上游决策);响应侧继续用客户端
  // 原始 body.model,CLI 看到的模型名不因映射而改变。
  const requestedModel = body?.model;
  const effectiveModel = resolveUpstreamModel(requestedModel, up); // r151q:目标与保护名单跟随用户级 settings
  if (effectiveModel !== requestedModel) {
    noteModelFallback(requestedModel, effectiveModel);
  }
  const trace = requestTraceStore.beginRequestTrace({
    protocol: 'openai',
    transport: initialTransport,
    providerName: up.providerName || 'OpenAI 兼容代理',
    upstreamUrl: initialUrl,
    requestedModel,
    effectiveModel,
    requestBody: body,
    bodyBytes: rawBodyBytes,
    startedAt,
    secrets: reqSecrets,
  });
  const upstreamBody = effectiveModel === requestedModel ? body : { ...body, model: effectiveModel };

  const oaReq = buildOpenAIRequest(upstreamBody, up);
  const wantStream = oaReq.stream;
  const ollamaInfo = useOllamaInit ? buildOllamaChatRequest(upstreamBody, up) : null;
  const incomingAe = typeof req.headers['accept-encoding'] === 'string'
    ? req.headers['accept-encoding'].trim().toLowerCase()
    : '';
  const shouldDisableCompression = () => readDisableResponseCompressionSync() || incomingAe === 'identity';

  // r328: 多 Key 轮换池与整池全量打码（含停用备用 Key）
  const singleKeyMode = pool.isSingleKeyMode();
  const maxDistinctKeys = singleKeyMode ? 1 : Math.min(pool.getEnabledCount(), MAX_DISTINCT_KEYS_PER_REQ);

  let inflight = null;
  let activeStream = null;
  let onClientClose = null;
  let clientGone = Boolean(clientRes.destroyed && !clientRes.writableEnded);
  const ctx = {
    secrets: reqSecrets.length ? reqSecrets : [up.apiKey],
    startedAt,
    failoverTried: 0,
    allowPreStreamRetry: true,
    hasTools: Array.isArray(upstreamBody.tools) && upstreamBody.tools.length > 0,
    trace,
    registerStream: (s) => {
      activeStream = s;
      if (clientGone) s?.stop?.();
    },
    setOnClientClose: (fn) => {
      onClientClose = fn;
      if (clientGone && fn) { try { fn(); } catch {} }
    },
  };
  clientRes.once('finish', () => {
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
    inflight?.abort();
    activeStream?.stop?.();
    if (onClientClose) { try { onClientClose(); } catch {} }
    trace.finish({ status: 'aborted' });
  });

  if (clientGone) {
    trace.finish({ status: 'aborted' });
    return;
  }

  // 若为多 Key 池且无可用槽位，直接按混合态规则返回 429/401
  let slot = null;
  if (!singleKeyMode) {
    slot = pool.pick();
    if (!slot) {
      const exh = pool.getExhaustedResponse();
      if (exh) {
        trace.finish({
          status: 'error',
          httpStatus: exh.status,
          errorCategory: exh.category,
          errorSummary: exh.message,
        });
        const headers = { 'x-cgui-error-category': exh.category };
        if (exh.retryAfterSec) headers['Retry-After'] = String(exh.retryAfterSec);
        sendUpstreamError(clientRes, {
          status: exh.status,
          message: exh.message,
          noRetry: exh.noRetry,
          secrets: ctx.secrets,
          headers,
        });
        return;
      }
      slot = { id: 'primary', key: up.apiKey, epoch: 0, index: 0 };
    }
  } else {
    slot = pool.pick() || { id: 'primary', key: up.apiKey, epoch: 0, index: 0 };
  }

  const breakerWasOpen = !singleKeyMode && pool.isForbiddenBreakerOpen();
  const triedKeyIds = new Set();
  let totalAttempts = 0;
  let failoverTried = 0;
  let ollamaFallbackToV1 = false;
  let ollamaNumCtxStripped = false;
  let reasoningEffortStripped = false;
  let currentOllamaReq = ollamaInfo ? ollamaInfo.req : null;
  let currentOpenAIReq = oaReq;

  const postUpstream = (targetUrl, payload, apiKey, timeoutMs) => {
    ctx.attemptStartedAt = Date.now();
    const serialized = JSON.stringify(payload);
    const ac = new AbortController();
    inflight = ac;
    if (clientGone) ac.abort();
    const headers = {
      ...(routeEntry?.customHeaders || null),
      'Content-Type': 'application/json',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (shouldDisableCompression()) headers['accept-encoding'] = 'identity';
    stripInternalPurposeHeader(headers);
    return safeUpstreamFetch(
      targetUrl,
      { method: 'POST', headers, body: serialized },
      { routeEntry, externalSignal: ac.signal, timeoutMs, fetchImpl: undiciFetch },
    ).catch((err) => {
      if ((typeof err?.upstreamHeadersTimeoutMs === 'number' || isUpstreamHeadersTimeoutError(err)) && !clientGone) {
        const timeoutErr = new Error(formatUpstreamHeadersTimeoutMessage(timeoutMs), { cause: err });
        timeoutErr.name = 'TimeoutError';
        timeoutErr.upstreamHeadersTimeoutMs = timeoutMs;
        throw timeoutErr;
      }
      throw err;
    });
  };

  const canTryNextKey = (diag, isFailoverErr = true) => {
    if (clientGone || singleKeyMode || !isFailoverErr || !diag.failoverable) return false;
    if (totalAttempts >= MAX_TOTAL_UPSTREAM_ATTEMPTS) return false;
    if (triedKeyIds.size >= maxDistinctKeys) return false;
    // 403 熔断期内新请求仅试探 1 枚可用 Key，再撞通用 403 即停切
    if (breakerWasOpen && diag.category === 'auth_forbidden' && !diag.isAccountSuspended) return false;
    if (pool.isForbiddenBreakerOpen() && diag.category === 'auth_forbidden' && !diag.isAccountSuspended) return false;
    const remBudget = FAILOVER_BUDGET_MS - (Date.now() - startedAt);
    if (remBudget <= 1000) return false;
    return true;
  };

  const tryPickNextSlot = () => {
    const next = pool.pick({ excludeIds: triedKeyIds });
    if (!next) return null;
    slot = next;
    failoverTried += 1;
    return next;
  };

  const handlePreStreamErrorChunk = (ec, pickedSlot) => {
    if (ec.__streamError) {
      trace.finish({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'network_non_retryable',
        errorSummary: 'upstream stream error: ' + (ec.__streamError?.message || ''),
      });
      sendUpstreamError(clientRes, {
        status: 502,
        message: 'upstream stream error: ' + (ec.__streamError?.message || ''),
        noRetry: true,
        secrets: ctx.secrets,
        headers: buildDiagHeaders({ category: 'network_non_retryable' }, failoverTried),
      });
      return { retry: false };
    }
    const hit = extractUpstreamErrorSafe(ec, ctx.secrets);
    const diag = diagnoseUpstreamError({
      status: 200,
      codeStatus: hit.codeStatus,
      message: hit.message,
      codes: hit.codes,
      contentType: 'application/json',
      notReply: false,
      startedAt,
    });
    const outHeaders = buildDiagHeaders(diag, failoverTried);
    const rewrite = diag.status !== 429 ? normalizeContextOverflow : undefined;
    lastErrorPayload = {
      status: diag.status,
      message: hit.message,
      noRetry: diag.noRetry,
      rewrite,
      headers: outHeaders,
      category: diag.category,
      subKind: diag.subKind,
    };
    pool.markFailure(pickedSlot.id, { category: diag.category, keyStateHint: diag.keyStateHint, retryAfterMs: diag.retryAfterMs, isAccountSuspended: diag.isAccountSuspended });
    if (canTryNextKey(diag) && tryPickNextSlot()) {
      return { retry: true };
    }
    trace.finish({
      status: 'error',
      httpStatus: diag.status,
      errorCategory: diag.category,
      errorSubKind: diag.subKind,
      errorSummary: hit.message,
    });
    if (!clientRes.headersSent) {
      sendOkBodyError(clientRes, ec, ctx, normalizeContextOverflow, outHeaders);
    } else {
      sendOkBodyError(clientRes, ec, ctx, normalizeContextOverflow);
    }
    return { retry: false };
  };

  let lastErrorPayload = null;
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

    const usingOllama = useOllamaInit && !ollamaFallbackToV1;
    const targetUrl = usingOllama ? ollamaUrl : openAIUrl;
    const payload = usingOllama ? currentOllamaReq : currentOpenAIReq;
    trace.recordAttempt({
      slotIndex: pickedSlot.index,
      hasKey: Boolean(pickedSlot.key),
      upstreamUrl: targetUrl,
      transport: usingOllama ? 'ollama_native' : 'openai_chat',
    });

    let upstreamResp;
    let fetchOutcome;
    try {
      fetchOutcome = await postUpstream(targetUrl, payload, pickedSlot.key, timeoutMs);
    } catch (err) {
      if (clientGone) return;
      if (routeEntry?.revoked || err?.code === 'ERR_ROUTE_REVOKED') {
        trace.finish({ status: 'error', httpStatus: 403, errorCategory: 'route_revoked', errorSummary: 'session route revoked' });
        writeProxyRejection(clientRes, { status: 403, message: 'Forbidden session route' });
        return;
      }
      if (typeof err?.upstreamHeadersTimeoutMs === 'number') {
        // r309: 上游响应头超时绝不触发 probeUpstreamAuth，绝不切 Key
        const headers = buildDiagHeaders({ category: 'headers_timeout' }, failoverTried);
        const msg = formatUpstreamHeadersTimeoutMessage(err.upstreamHeadersTimeoutMs);
        trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'headers_timeout', errorSummary: msg });
        sendUpstreamError(clientRes, {
          status: 502,
          message: msg,
          noRetry: true,
          secrets: ctx.secrets,
          headers,
        });
        return;
      }
      const kind = fetchFailureKind(err);
      if (kind === 'reset' && !clientGone && !routeEntry?.revoked) {
        const probeHeaders = { ...(routeEntry?.customHeaders || null), 'Content-Type': 'application/json' };
        if (pickedSlot.key) probeHeaders.Authorization = `Bearer ${pickedSlot.key}`;
        if (shouldDisableCompression()) probeHeaders['accept-encoding'] = 'identity';
        const probe = await probeUpstreamAuth(targetUrl, probeHeaders, payload.model, { routeEntry });
        if (probe) {
          const raw = probe.body.toString('utf8');
          const reason = raw.trim() ? reasonFromBodyText(raw, ctx.secrets) : { message: `upstream authentication failed (HTTP ${probe.status})`, codes: [] };
          const diag = diagnoseUpstreamError({ status: probe.status, message: reason.message, codes: reason.codes, contentType: probe.contentType, startedAt });
          pool.markFailure(pickedSlot.id, { category: diag.category, keyStateHint: diag.keyStateHint, retryAfterMs: diag.retryAfterMs, isAccountSuspended: diag.isAccountSuspended });
          trace.finish({
            status: 'error',
            httpStatus: diag.status,
            errorCategory: diag.category,
            errorSubKind: diag.subKind,
            errorSummary: reason.message,
          });
          sendUpstreamError(clientRes, {
            status: diag.status,
            message: reason.message,
            noRetry: diag.noRetry,
            secrets: ctx.secrets,
            headers: buildDiagHeaders(diag, failoverTried),
          });
          return;
        }
      }
      const diag = diagnoseUpstreamError({ status: 502, fetchKind: kind, startedAt });
      const msg = 'upstream fetch failed: ' + (err?.message || '');
      trace.finish({ status: 'error', httpStatus: 502, errorCategory: diag.category, errorSubKind: diag.subKind, errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        message: msg,
        noRetry: fetchFailureNoRetry(kind) || diag.noRetry,
        secrets: ctx.secrets,
        headers: buildDiagHeaders(diag, failoverTried),
      });
      return;
    }

    trace.markHeaders();

    if (fetchOutcome.redirectBlocked) {
      const msg = `上游返回重定向（HTTP ${fetchOutcome.status}），代理已拒绝跟随`;
      trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'upstream_redirect_blocked', errorSummary: msg });
      sendUpstreamError(clientRes, {
        status: 502,
        message: msg,
        noRetry: true,
        secrets: ctx.secrets,
        headers: buildDiagHeaders({ category: 'upstream_redirect_blocked' }, failoverTried),
      });
      return;
    }
    upstreamResp = fetchOutcome.response;

    if (upstreamResp.ok) {
      const outcome = usingOllama
        ? await respondOllamaOk(upstreamResp, wantStream, clientRes, body.model, ctx)
        : await respondOk(upstreamResp, wantStream, clientRes, body.model, ctx);
      if (outcome && outcome.notReplyRaw !== undefined) {
        trace.finish({
          status: 'error',
          httpStatus: 502,
          errorCategory: 'unknown',
          errorSummary: outcome.summaryOverride || String(outcome.notReplyRaw || ''),
        });
        sendNotReplyError(clientRes, outcome.notReplyRaw, ctx, outcome.summaryOverride);
        return;
      }
      if (outcome && outcome.retry && outcome.errorChunk) {
        const res = handlePreStreamErrorChunk(outcome.errorChunk, pickedSlot);
        if (res.retry) continue;
      }
      return;
    }

    // 非 2xx
    const ct = upstreamResp.headers.get('content-type') || '';
    let txt = (await readCapped(upstreamResp.body)).buf.toString('utf8');
    if (clientGone) return;

    // Ollama 两种 404 精确区分：非 JSON 端点不存在回退 /v1/chat/completions（绝不注 options.num_ctx）；JSON 模型不存在直归 model_not_found_or_denied
    if (usingOllama && upstreamResp.status === 404) {
      if (!isOllamaModelNotFound404(txt, ct) && totalAttempts < MAX_TOTAL_UPSTREAM_ATTEMPTS) {
        const r404 = reasonFromBodyText(txt, ctx.secrets);
        const d404 = diagnoseUpstreamError({ status: 404, message: r404.message, codes: r404.codes, contentType: ct, headers: upstreamResp.headers, startedAt });
        lastErrorPayload = { status: d404.status, message: r404.message, noRetry: d404.noRetry, headers: buildDiagHeaders(d404, failoverTried) };
        ollamaFallbackToV1 = true;
        continue;
      }
    }

    // Ollama 自动注入 options.num_ctx 被 400/422 明确拒收时同 Key 剥离重试一次
    if (usingOllama && ollamaInfo?.numCtxAutoInjected && !ollamaNumCtxStripped && shouldStripOllamaNumCtx(upstreamResp.status, txt) && totalAttempts < MAX_TOTAL_UPSTREAM_ATTEMPTS) {
      const r400 = reasonFromBodyText(txt, ctx.secrets);
      const d400 = diagnoseUpstreamError({ status: upstreamResp.status, message: r400.message, codes: r400.codes, contentType: ct, headers: upstreamResp.headers, startedAt });
      lastErrorPayload = { status: d400.status, message: r400.message, noRetry: d400.noRetry, headers: buildDiagHeaders(d400, failoverTried) };
      ollamaNumCtxStripped = true;
      const nextOpts = { ...(currentOllamaReq.options || {}) };
      delete nextOpts.num_ctx;
      const nextReq = { ...currentOllamaReq };
      if (Object.keys(nextOpts).length > 0) nextReq.options = nextOpts;
      else delete nextReq.options;
      currentOllamaReq = nextReq;
      continue;
    }

    // OpenAI reasoning_effort 被拒时同 Key 原地剥离重试一次（受 30s 切换预算与总往返上限 6 约束；二次超时或失败落回原 400）
    let finalRespStatus = upstreamResp.status;
    let finalCt = ct;
    let finalRespHeaders = upstreamResp.headers;
    const remForStrip = FAILOVER_BUDGET_MS - (Date.now() - startedAt);
    const canStripRetry = !usingOllama && !reasoningEffortStripped && currentOpenAIReq.reasoning_effort
      && /reasoning_effort|unsupported parameter|unknown parameter/i.test(txt)
      && totalAttempts < MAX_TOTAL_UPSTREAM_ATTEMPTS
      && (failoverTried === 0 || remForStrip > 1000);
    if (canStripRetry) {
      reasoningEffortStripped = true;
      totalAttempts += 1;
      const retryReq = { ...currentOpenAIReq };
      delete retryReq.reasoning_effort;
      currentOpenAIReq = retryReq;
      const stripTimeoutMs = failoverTried > 0 ? Math.max(100, Math.min(baseHeadersTimeout, remForStrip)) : baseHeadersTimeout;
      trace.recordAttempt({
        slotIndex: pickedSlot.index,
        hasKey: Boolean(pickedSlot.key),
        upstreamUrl: targetUrl,
        transport: 'openai_chat',
      });
      try {
        const retryOutcome = await postUpstream(targetUrl, retryReq, pickedSlot.key, stripTimeoutMs);
        if (clientGone) return;
        if (retryOutcome.redirectBlocked) {
          const msg = `上游返回重定向（HTTP ${retryOutcome.status}），代理已拒绝跟随`;
          trace.finish({ status: 'error', httpStatus: 502, errorCategory: 'upstream_redirect_blocked', errorSummary: msg });
          sendUpstreamError(clientRes, {
            status: 502,
            message: msg,
            noRetry: true,
            secrets: ctx.secrets,
            headers: buildDiagHeaders({ category: 'upstream_redirect_blocked' }, failoverTried),
          });
          return;
        }
        const retryResp = retryOutcome.response;
        trace.markHeaders();
        if (retryResp.ok) {
          const outcome = await respondOk(retryResp, wantStream, clientRes, body.model, ctx);
          if (outcome && outcome.notReplyRaw !== undefined) {
            trace.finish({
              status: 'error',
              httpStatus: 502,
              errorCategory: 'unknown',
              errorSummary: outcome.summaryOverride || String(outcome.notReplyRaw || ''),
            });
            sendNotReplyError(clientRes, outcome.notReplyRaw, ctx, outcome.summaryOverride);
            return;
          }
          if (outcome && outcome.retry && outcome.errorChunk) {
            const res = handlePreStreamErrorChunk(outcome.errorChunk, pickedSlot);
            if (res.retry) continue;
          }
          return;
        }
        finalRespStatus = retryResp.status;
        finalCt = retryResp.headers.get('content-type') || '';
        finalRespHeaders = retryResp.headers;
        txt = (await readCapped(retryResp.body)).buf.toString('utf8');
      } catch {
        // r309: 二次剥离重试自身超时或网络异常时，落回原 400 响应，不串扰误报 502
      }
      if (clientGone) return;
    }

    const reason = reasonFromBodyText(txt, ctx.secrets);
    const diag = diagnoseUpstreamError({
      status: finalRespStatus,
      message: reason.message,
      codes: reason.codes,
      contentType: finalCt,
      headers: finalRespHeaders,
      startedAt,
    });
    pool.markFailure(pickedSlot.id, {
      category: diag.category,
      keyStateHint: diag.keyStateHint,
      retryAfterMs: diag.retryAfterMs,
      isAccountSuspended: diag.isAccountSuspended,
    });

    const outHeaders = buildDiagHeaders(diag, failoverTried);
    if (diag.category === 'rate_limited' && diag.retryAfterMs) {
      outHeaders['Retry-After'] = String(Math.max(1, Math.ceil(diag.retryAfterMs / 1000)));
    }
    const rewrite = diag.status === 400 || diag.status === 413 ? normalizeContextOverflow : undefined;
    lastErrorPayload = {
      status: diag.status,
      message: reason.message,
      noRetry: diag.noRetry,
      rewrite,
      headers: outHeaders,
      category: diag.category,
      subKind: diag.subKind,
    };

    if (canTryNextKey(diag) && tryPickNextSlot()) {
      continue;
    }

    trace.finish({
      status: 'error',
      httpStatus: diag.status,
      errorCategory: diag.category,
      errorSubKind: diag.subKind,
      errorSummary: reason.message,
    });
    sendUpstreamError(clientRes, {
      status: diag.status,
      message: reason.message,
      noRetry: diag.noRetry,
      secrets: ctx.secrets,
      rewrite,
      headers: outHeaders,
    });
    return;
  }

  if (!clientGone && !clientRes.writableEnded) {
    if (lastErrorPayload) {
      trace.finish({
        status: 'error',
        httpStatus: lastErrorPayload.status,
        errorCategory: lastErrorPayload.category || 'unknown',
        errorSubKind: lastErrorPayload.subKind || null,
        errorSummary: lastErrorPayload.message,
      });
      sendUpstreamError(clientRes, { ...lastErrorPayload, secrets: ctx.secrets });
    } else {
      trace.finish({
        status: 'error',
        httpStatus: 502,
        errorCategory: 'unknown',
        errorSummary: 'upstream retry attempts exhausted',
      });
      sendUpstreamError(clientRes, {
        status: 502,
        message: 'upstream retry attempts exhausted',
        noRetry: true,
        secrets: ctx.secrets,
        headers: buildDiagHeaders({ category: 'unknown' }, failoverTried),
      });
    }
  }
}

function extractUpstreamErrorSafe(obj, secrets) {
  const r = reasonFromBodyText(JSON.stringify(obj), secrets);
  return { codeStatus: r.codeStatus ?? null, message: r.message || '', codes: r.codes || [] };
}

// Wrap a WHATWG ReadableStream in a minimal EventEmitter-like object exposing
// .on('data'|'end'|'error') so streamOpenAIToAnthropic stays transport-agnostic.
export function streamFromWeb(webStream) { // export 仅为可单测
  const listeners = { data: [], end: [], error: [] };
  let reader = null;
  let stopped = false;
  let finished = false;
  let cancelPromise = null;
  const cancelOnce = () => {
    if (cancelPromise) return cancelPromise;
    const target = reader || webStream;
    if (target && typeof target.cancel === 'function') {
      try {
        cancelPromise = Promise.resolve(target.cancel()).catch(() => {});
      } catch {
        cancelPromise = Promise.resolve();
      }
    } else {
      cancelPromise = Promise.resolve();
    }
    return cancelPromise;
  };
  const emitter = {
    on: (ev, cb) => { (listeners[ev] || []).push(cb); return emitter; },
    // 不再往下读(解析超出上限、报错或客户端断开时用):取消读取,之后不再派发任何事件
    stop: () => {
      if (finished) return;
      stopped = true;
      cancelOnce();
    },
  };
  (async () => {
    try {
      await Promise.resolve();
      if (stopped) { await cancelOnce(); return; }
      if (!webStream) {
        finished = true;
        for (const cb of listeners.end) { try { cb(); } catch {} }
        return;
      }
      reader = webStream.getReader();
      if (stopped) { await cancelOnce(); return; }
      for (;;) {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) break;
        const buf = Buffer.from(value);
        for (const cb of listeners.data) {
          if (stopped) break;
          cb(buf);
        }
        if (stopped) return;
      }
      finished = true;
    } catch (err) {
      const wasStopped = stopped;
      stopped = true;
      await cancelOnce();
      if (!wasStopped) {
        for (const cb of listeners.error) { try { cb(err); } catch {} }
      }
      return;
    } finally {
      if (!finished || stopped || cancelPromise) await cancelOnce();
      try { reader?.releaseLock(); } catch {}
    }
    for (const cb of listeners.end) { try { cb(); } catch {} }
  })();
  return emitter;
}

export function startOpenAIProxy(port = resolveConfiguredOpenAIProxyPort() ?? PROXY_PORT) {
  if (isProxyRegistryShuttingDown()) return Promise.resolve(0);
  if (server && boundPort > 0) return boundPort;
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
      // Preferred port busy → fall back to ephemeral so the proxy still works
      // this session (restart-robustness is lost only in this rare case).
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

export function stopOpenAIProxy() {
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

registerProxyLifecycle('openai', {
  start: startOpenAIProxy,
  stop: stopOpenAIProxy,
  getPort: getProxyPort,
});
