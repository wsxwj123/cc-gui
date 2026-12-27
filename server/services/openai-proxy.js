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
import { isCountTokensRequest, estimateInputTokens, recordCountTokensOutcome } from '../utils/context-tokens.js';
import { lookupModelCapabilities, EFFORT_IDS } from '../utils/model-capabilities.js';
import { lookupVisionCapability } from '../utils/vision-capability.js';
import { collectRealToolResultIds } from '../utils/tool-result-reconcile.js';
import { normalizeOpenAIUsage } from '../utils/openai-usage.js';
import { resolveUpstreamModel, noteModelFallback } from '../utils/model-fallback.js';
import {
  SUMMARY_NO_DATA_LINES, isPlainObject, pickUpstreamMsg, reasonFromBodyText, classifyUpstreamError, sendUpstreamError,
  sendNotReplyError, sendOkBodyError, fetchFailureKind, fetchFailureNoRetry, readCapped, UNREC_MAX_UNITS, PARSE_FAIL_MAX, MESSAGE_UNPROCESSABLE,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs, formatUpstreamHeadersTimeoutMessage, isUpstreamHeadersTimeoutError,
} from '../utils/upstream-errors.js';
export { DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, resolveUpstreamHeadersTimeoutMs };
import { recordUsageIssue } from './usage-issue-log.js';
import {
  recordProxyTimingStart, updateProxyTimingFirstContent, finishProxyTiming, abortProxyTiming,
} from '../utils/proxy-timing.js';
import { readDisableResponseCompressionSync } from '../utils/prefs-json.js';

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
const RESERVED_OPENAI_PROXY_PORTS = new Set([6677, 8789, 8798, 8799]);

function parseValidPort(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

export function resolveConfiguredOpenAIProxyPort() {
  const n = parseValidPort(process.env.CGUI_OPENAI_PROXY_PORT);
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
  upstream = {
    baseURL: String(next.baseURL).replace(/\/+$/, ''),
    apiKey: next.apiKey ? String(next.apiKey) : '',
    model,
    defaultModel,
    models: Array.isArray(next.models)
      ? next.models.filter((m) => typeof m === 'string' && m.length > 0)
      : [],
  };
  return upstream;
}

// 只读快照,仅供单测断言 setter 的 model/defaultModel 分离;产品路径不调用。
export function getOpenAIUpstreamForTest() {
  return upstream ? { ...upstream, models: [...upstream.models] } : null;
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
// r63:优先用本次请求体里的 model(body.model)。顶栏换模型只走 --model(纯前端 store),
// 不重调 /api/provider/switch → 模块级 upstream.model 停在切换时刻的 models[0],按它
// 判定与会话实际模型脱钩(该放行的被剥、该剥的放行,双向误判)。requestModel 缺失
// (旧调用点零参 / body 无 model)时回落 upstream.model,行为与旧版逐字一致。
export function upstreamNoVision(requestModel) {
  if (!upstream?.baseURL) return false;
  const model = (typeof requestModel === 'string' && requestModel.trim())
    ? requestModel.trim() : (upstream.model || '');
  const key = `${upstream.baseURL}|${model}`;
  if (key === noVisionCache.key) return noVisionCache.val;
  let val;
  // 主判据:模型名能力表(true=有视觉/false=无视觉/null=查无记录)
  const v = lookupVisionCapability(model);
  if (v !== null) {
    val = !v;
  } else {
    // 兜底:模型查无记录 → 旧 baseURL 正则(原样保留,含 opencode+deepseek 系补判)
    val = NO_VISION_HOSTS.test(upstream.baseURL)
      || (OPENCODE_HOST.test(upstream.baseURL) && DEEPSEEK_MODEL.test(model));
  }
  noVisionCache = { key, val };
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

// r63:第三参 model = 本次请求体的 model(见 upstreamNoVision 注释);旧双参调用不变。
export function anthropicToOpenAIMessages(messages, system, model) {
  const out = [];
  const noVision = upstreamNoVision(model);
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
      parameters: t.input_schema || { type: 'object', properties: {} },
    },
  }));
}

// r96 反向约束(别"顺手补齐"):本函数**故意不发** user / user_id,也不读请求体里的
// metadata。DeepSeek 的 chat/completions 确实有 user_id 参数且用于 KVCache 隔离 —— 正因
// 如此,补上等于给自己建桶,把跨会话共用的那一个缓存桶切碎,命中率只会掉。Anthropic 口的
// A5(user_id 归一)是为了把已有的多个桶并成一个,方向相反,不要照搬。
export function buildOpenAIRequest(body) { // export 仅为可单测(r63 接线哨兵)
  const req = {
    model: body.model,
    // r63:透传 body.model —— 视觉判定按本次请求实际模型(而非切换时刻的 upstream.model)
    messages: anthropicToOpenAIMessages(body.messages, body.system, body.model),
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

const STOP_MAP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'end_turn' };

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
export async function probeUpstreamAuth(url, headers, model) {
  const payload = { ...(model ? { model } : {}), max_tokens: AUTH_PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'ping' }] };
  const ac = new AbortController();
  // 计时器覆盖"等响应头 + 读正文"全程:正文卡住也在 8 秒内收场(回 502,不回半截 401)。
  const timer = setTimeout(() => ac.abort(), AUTH_PROBE_TIMEOUT_MS);
  try {
    // redirect: 'manual':不跟随跳转,防 3xx 把带 Key 的探测引到别的主机。
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ac.signal, redirect: 'manual' });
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
  } catch { return null; } finally { clearTimeout(timer); }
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
  let sawNonBlank = false;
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
      if (payload === '[DONE]') { sawData = true; return undefined; }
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
  });
  const ensureStarted = () => {
    if (started) return;
    started = true;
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
  // 没有打开的 thinking 块时,思考片段先进这个缓冲;出现第一个非空白字符才开块,缓冲
  // (含前导空白)一并发出。开块前遇到正文、新的工具调用或流结束(即会关闭该 thinking
  // 块的时机)时缓冲仍全是空白 → 丢弃。块序号只在真正开块时分配,所以仍从 0 连续。
  // 不变式:缓冲非空时一定没有打开的 thinking 块,且缓冲内容全是空白。
  let pendingThinking = '';
  let nextIndex = 0;
  const toolBlocks = new Map(); // openaiToolIndex → { anthropicIndex, id, name, jsonBuf }
  let finishReason = null;
  let usage = null;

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
      }
    }

    // r26-G11:deepseek-reasoner 等上游的思考内容走 delta.reasoning_content,此前
    // 没有分支被静默丢弃 → 翻成 anthropic thinking 流(thinking_delta,与 anthropic
    // 路 thinking 块输出形态对齐)。放在 content 分支前:reasoning 正常先于正文到达。
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
      ensureStarted(); // 与改前同一时机发 message_start(纯空白片段也算上游已开始输出)
      pendingThinking += delta.reasoning_content;
      // 按不变式,缓冲里此前全是空白:只需看新片段有没有非空白字符(/\S/ 与 trim() 同一空白集)
      if (thinkingOpen !== false || /\S/.test(delta.reasoning_content)) {
        const idx = ensureThinkingBlock();
        sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
          delta: { type: 'thinking_delta', thinking: pendingThinking } });
        pendingThinking = '';
      }
    }

    if (typeof delta.content === 'string' && delta.content.length) {
      pendingThinking = ''; // 正文开始:还没开块的纯空白思考丢弃
      const idx = ensureTextBlock();
      sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: idx,
        delta: { type: 'text_delta', text: delta.content } });
    }

    if (Array.isArray(delta.tool_calls)) {
      // text must close before tool blocks open (Anthropic orders blocks)
      for (const tc of delta.tool_calls) {
        const oaIdx = tc.index ?? 0;
        let entry = toolBlocks.get(oaIdx);
        if (!entry) {
          ensureStarted();
          closeTextBlock();
          closeThinkingBlock(); // G11:工具块前思考块也要闭合(块序合法)
          pendingThinking = ''; // r151r:工具调用开始,还没开块的纯空白思考丢弃
          const aIdx = nextIndex++;
          entry = {
            anthropicIndex: aIdx,
            id: tc.id || ('toolu_' + oaIdx + '_' + msgId),
            name: tc.function?.name || '',
            jsonBuf: '',
          };
          toolBlocks.set(oaIdx, entry);
          sse(clientRes, 'content_block_start', { type: 'content_block_start', index: aIdx,
            content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} } });
        }
        if (tc.id && !entry.id) entry.id = tc.id;
        if (tc.function?.name && !entry.name) entry.name = tc.function.name;
        const argFrag = tc.function?.arguments;
        if (argFrag) {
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
      if (payload && payload !== '[DONE]') { // R240-11 第 5 条:空负载 data: 行当心跳,不解析、不进 handleChunk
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
        withFallbackEnd(() => {
          sendNotReplyError(clientRes, pickUnrecognizedSource(unrecParts.join('\n'), replayRaw), ctx);
        });
        return;
      }
      if (!sawData) {
        aborted = true;
        abortProxyTiming(timingEntry);
        upstreamRes.stop?.();
        withFallbackEnd(() => {
          sendNotReplyError(clientRes, '', ctx, sawNonBlank ? SUMMARY_NO_DATA_LINES : undefined);
        });
        return;
      }
    }
    try {
      ensureStarted(); // 空但成功的流:仍补出合法(空)的 anthropic 收尾
      closeTextBlock();
      closeThinkingBlock();
      pendingThinking = ''; // r151r:流结束时仍未开块的纯空白思考不发出
      for (const entry of toolBlocks.values()) {
        let input = {};
        try { input = JSON.parse(entry.jsonBuf || '{}'); } catch {}
        const clean = JSON.stringify(sanitizeToolInput(entry.name, input));
        if (clean !== '{}') {
          sse(clientRes, 'content_block_delta', { type: 'content_block_delta', index: entry.anthropicIndex,
            delta: { type: 'input_json_delta', partial_json: clean } });
        }
        sse(clientRes, 'content_block_stop', { type: 'content_block_stop', index: entry.anthropicIndex });
      }
      noteUsageIssues(msgId, model, usage);
      finishProxyTiming(timingEntry, { finishedMs: Date.now() });
      sse(clientRes, 'message_delta', { type: 'message_delta',
        delta: { stop_reason: STOP_MAP[finishReason] || 'end_turn', stop_sequence: null },
        usage: usage || { output_tokens: 0 } });
      sse(clientRes, 'message_stop', { type: 'message_stop' });
      sentStop = true;
      ctx?.setOnClientClose?.(null);
      clientRes.end();
    } catch {
      if (!sentStop) abortProxyTiming(timingEntry);
      if (!clientRes.writableEnded) {
        try { clientRes.end(); } catch {}
      }
    }
  }

  upstreamRes.on('error', (err) => {
    if (aborted) return;
    aborted = true;
    abortProxyTiming(timingEntry);
    upstreamRes.stop?.();
    if (!started) {
      // 服务商已回 200 后读正文断开:请求已发出、服务商可能已开始处理,重试可能重复扣费 → 别重试
      withFallbackEnd(() => {
        sendUpstreamError(clientRes, { status: 502, message: 'upstream stream error: ' + (err?.message || ''), noRetry: true, secrets: ctx.secrets });
      });
    } else {
      try { clientRes.end(); } catch {}
    }
  });
}

// non-streaming fallback
function openAIToAnthropicMessage(json, model) {
  const choice = (json.choices || [])[0] || {};
  const m = choice.message || {};
  const content = [];
  // r26-G11:非流式同样翻译 reasoning_content → thinking 块(置于正文前,与流式同序);
  // 空/纯空白不下发(与 G5 请求方向的空 thinking 处置同口径)。
  if (typeof m.reasoning_content === 'string' && m.reasoning_content.trim() !== '') {
    content.push({ type: 'thinking', thinking: m.reasoning_content });
  }
  if (m.content) content.push({ type: 'text', text: m.content });
  for (const tc of m.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function?.arguments || '{}'); } catch {}
    const name = tc.function?.name;
    content.push({ type: 'tool_use', id: tc.id, name, input: sanitizeToolInput(name, input) });
  }
  const usage = normalizeOpenAIUsage(json.usage);
  const id = json.id || ('msg_' + Math.random().toString(36).slice(2));
  noteUsageIssues(id, model, usage);
  return {
    id,
    type: 'message', role: 'assistant', model, content,
    stop_reason: STOP_MAP[choice.finish_reason] || 'end_turn', stop_sequence: null,
    // W8/BB4/r96:与流式同一份候选表与换算(utils/openai-usage.js),两条路不得再各写一遍。
    usage,
  };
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
      if (payload === '[DONE]') { sawData = true; continue; }
    } else if (line[0] === ':' || /^(event|id|retry):/.test(line)) {
      continue; // SSE 字段行与注释(心跳)
    }
    let j;
    try { j = JSON.parse(payload); } catch { j = undefined; failures++; }
    take(j, payload);
    if (failures >= PARSE_FAIL_MAX || (!sawData && unrecUnits >= UNREC_MAX_UNITS)) break;
  }
  if (errorChunk) { sendOkBodyError(clientRes, errorChunk, ctx, normalizeContextOverflow); return; }
  if (!sawData) {
    if (unrec.length > 0) sendNotReplyError(clientRes, pickUnrecognizedSource(unrec.join('\n'), txt), ctx);
    else sendNotReplyError(clientRes, '', ctx, sawNonBlank ? SUMMARY_NO_DATA_LINES : undefined);
    return;
  }
  const message = { role: 'assistant', content: text || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.size > 0) {
    message.tool_calls = [...tools.entries()].sort((a, b) => a[0] - b[0])
      .map(([idx, t]) => ({ ...t, id: t.id || ('toolu_' + idx + '_' + Math.random().toString(36).slice(2, 10)) }));
  }
  const msg = openAIToAnthropicMessage({ id, choices: [{ index: 0, message, finish_reason: finishReason }], usage }, model);
  if (clientRes.writableEnded || clientRes.destroyed) return;
  const timingEntry = recordProxyTimingStart(msg.id, {
    requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
    finishedMs: Date.now(),
    nonStreaming: true,
    source: 'openai-proxy',
  });
  try {
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify(msg));
  } catch (err) {
    abortProxyTiming(timingEntry);
    throw err;
  }
}

async function respondOk(upstreamResp, wantStream, clientRes, model, ctx) {
  if (wantStream) {
    const ct = upstreamResp.headers.get('content-type') || '';
    if (/event-stream/i.test(ct)) {
      const s = streamFromWeb(upstreamResp.body);
      ctx.registerStream?.(s);
      streamOpenAIToAnthropic(s, clientRes, model, ctx);
      return;
    }
  }
  // 判官项3:劣质中转常把真 SSE body 错标成 text/plain/缺失 CT——直接 .json() 必失败。先试 JSON(保住 A 的
  // 200+error 归类,即使 error 文案里恰好含 "data:" 也不会误判),解析失败且 body 有行首 data: 时按流处理。
  // ponytail: 回放是整体缓冲,错标 CT 的上游丢增量流式;要保首字延迟再做首块嗅探。
  // r178b:非流式也先读成文本再解析(要拿得到原文做摘要);解析成功时结果与原来的 .json() 相同。
  // 最多读 16MB;解码与 .text() 相同(UTF-8,去掉开头的 BOM)。
  const { buf, overflow, failed: readFailed } = await readCapped(upstreamResp.body, OK_BODY_MAX_BYTES);
  // 读响应体中途失败(连接中途断开)不属于三类中的任何一类:保持改之前的行为,回 200 空消息,
  // 命令行会自动重试一次(中途断线是瞬时故障,也不能说成「响应体为空」)。
  if (readFailed) {
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify(openAIToAnthropicMessage({}, model)));
    return;
  }
  // 超过 16MB:不是正常回复,已停读;按第 3 类回 502 + 别重试,摘要只取开头 64KB
  if (overflow) { sendNotReplyError(clientRes, new TextDecoder().decode(buf.subarray(0, 64 * 1024)), ctx); return; }
  const txt = new TextDecoder().decode(buf);
  // 规则 1:空响应体 → 第 3 类
  if (!txt.trim()) { sendNotReplyError(clientRes, '', ctx); return; }
  let j = null;
  try { j = JSON.parse(txt); } catch {}
  // 规则 2:带真值 error → 200 但内容是错误,按归类表(r240)
  if (j && j.error) { sendOkBodyError(clientRes, j, ctx, normalizeContextOverflow); return; }
  // 规则 3:回复的形状 → 第 1 / 2 类,照旧转换
  if (isReplyShape(j)) {
    const msg = openAIToAnthropicMessage(j, model);
    if (clientRes.writableEnded || clientRes.destroyed) return;
    const timingEntry = recordProxyTimingStart(msg.id, {
      requestStartMs: ctx?.attemptStartedAt ?? ctx?.startedAt ?? Date.now(),
      finishedMs: Date.now(),
      nonStreaming: true,
      source: 'openai-proxy',
    });
    try {
      clientRes.writeHead(200, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify(msg));
    } catch (err) {
      abortProxyTiming(timingEntry);
      throw err;
    }
    return;
  }
  // 行首(可带空白)的 data: 行。与 /(^|\n)\s*data:/ 等价;\s* 会跨行回溯,正文是大量换行时耗时按平方增长,这里只在一行内回溯。
  if (!j && /(?:^|\n)[^\S\n]*data:/.test(txt)) {
    // 规则 4:流式请求 → 回放给流转换,整段原文作摘要来源
    if (wantStream) {
      const s = streamFromWeb(new Response(txt).body);
      ctx.registerStream?.(s);
      streamOpenAIToAnthropic(s, clientRes, model, ctx, txt);
      return;
    }
    // 规则 5(r240 A16):非流式请求收到流式文本 → 合成完整回复,或按流里的错误报错
    respondAggregatedStream(clientRes, txt, model, ctx);
    return;
  }
  // 规则 6:其余全部 → 第 3 类;已解析出的 JSON 对象直接交给摘要
  sendNotReplyError(clientRes, isPlainObject(j) ? j : txt, ctx);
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
  // r11-⑨:count_tokens —— OpenAI 协议上游没有等价端点,且本函数原来把任何含
  // /v1/messages 的 URL 都当生成请求转 chat/completions:count_tokens 会变成一次
  // 【真实计费的生成调用】且响应缺 input_tokens(实证,精确计算必失败)。这里直接
  // 本地估算返回(与 CLI 第三方本地估算同口径),请求体不转发到任何地址(红线;
  // 对 OpenAI 协议"先透传上游"无意义 —— 端点在协议层就不存在,试探只会误打生成)。
  if (isCountTokensRequest(req.method, req.url)) {
    let parsedBody = {};
    try { parsedBody = JSON.parse(await readBody(req)) || {}; } catch {}
    clientRes.writeHead(200, { 'Content-Type': 'application/json' });
    // r26-G3(契约 C-G3):本地估算打标 estimated:true(响应顶层,不进 token 数字本身),
    // 前端据此标「(估算)」而非当精确值展示。本端点永远是估算(OpenAI 协议无
    // count_tokens 等价端点,见上注释),恒带标记。
    const estimatedBody = { ...estimateInputTokens(parsedBody), estimated: true };
    // r31:估算结果入共享表(estimated:true),快路据其实时补标(见 context-tokens.js 说明)。
    recordCountTokensOutcome({ model: parsedBody.model, estimated: true, inputTokens: estimatedBody.input_tokens });
    clientRes.end(JSON.stringify(estimatedBody));
    return;
  }
  if (req.method !== 'POST' || !req.url.includes('/v1/messages')) {
    clientRes.writeHead(404); clientRes.end('not found'); return;
  }
  // 快照 upstream:整个请求(含重试)只用这一份,避免在途切 provider 把请求/key 发错。
  const up = upstream;
  if (!up) {
    clientRes.writeHead(503, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'OpenAI upstream not configured' } }));
    return;
  }
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch { clientRes.writeHead(400); clientRes.end('bad json'); return; }

  // r151m:转发前按当前 provider 的 models/defaultModel 兜底映射 claude 名。映射只作用于
  // 发往上游的请求(含 vision 判定 / reasoning_effort 等一切上游决策);响应侧继续用客户端
  // 原始 body.model,CLI 看到的模型名不因映射而改变。
  const requestedModel = body?.model;
  const effectiveModel = resolveUpstreamModel(requestedModel, up); // r151q:目标与保护名单跟随用户级 settings
  if (effectiveModel !== requestedModel) {
    noteModelFallback(requestedModel, effectiveModel);
  }
  const upstreamBody = effectiveModel === requestedModel ? body : { ...body, model: effectiveModel };

  const oaReq = buildOpenAIRequest(upstreamBody);
  const wantStream = oaReq.stream;
  const url = up.baseURL + '/chat/completions';
  const incomingAe = typeof req.headers['accept-encoding'] === 'string'
    ? req.headers['accept-encoding'].trim().toLowerCase()
    : '';
  const shouldDisableCompression = () => readDisableResponseCompressionSync() || incomingAe === 'identity';

  // r240/r255:打码用的凭证 = 本次实际发往上游的 Authorization(去掉 Bearer)与配置里的 Key,这里是同一个值。
  let inflight = null;
  let activeStream = null;
  let onClientClose = null;
  let clientGone = Boolean(clientRes.destroyed && !clientRes.writableEnded);
  const ctx = {
    secrets: [up.apiKey],
    startedAt,
    registerStream: (s) => {
      activeStream = s;
      if (clientGone) s?.stop?.();
    },
    setOnClientClose: (fn) => {
      onClientClose = fn;
      if (clientGone && fn) { try { fn(); } catch {} }
    },
  };
  // r240/r255:调用方断开(用户点停止、命令行退出)而响应还没结束时,中止对上游的请求与流读取,不再占着上游连接。
  clientRes.on('close', () => {
    if (clientRes.writableEnded) return;
    clientGone = true;
    inflight?.abort();
    activeStream?.stop?.();
    if (onClientClose) { try { onClientClose(); } catch {} }
  });

  // 连接超时:上游 TCP 连上却迟迟不吐响应头(错 baseURL/geo 卡/上游挂)时,无超时的
  // fetch 会无限挂 → CLI 永久 "connecting" 无反馈(用户实报)。超时到点 abort → 转 502 报错。
  // 收到响应头(fetch settle)即 clearTimeout,故正文流式不受影响(长回复不会被切断)。
  const postUpstream = (payload) => {
    ctx.attemptStartedAt = Date.now();
    const serialized = JSON.stringify(payload);
    const ac = new AbortController();
    inflight = ac;
    const timeoutMs = resolveUpstreamHeadersTimeoutMs();
    let timedOut = false;
    let t = null;
    if (clientGone) {
      ac.abort();
    } else {
      t = setTimeout(() => {
        if (clientGone || ac.signal.aborted) return;
        timedOut = true;
        ac.abort();
      }, timeoutMs);
    }
    try {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${up.apiKey}` };
      if (shouldDisableCompression()) {
        headers['accept-encoding'] = 'identity';
      }
      return fetch(url, {
        method: 'POST',
        headers,
        body: serialized,
        signal: ac.signal,
        // 不跟随重定向:上游 3xx 会把带 apiKey 的请求引到任意主机(密钥外泄/SSRF)。
        // 3xx 落到下方 !ok 分支按原逻辑解析错误体上报。
        redirect: 'manual',
      })
        .finally(() => { if (t !== null) clearTimeout(t); })
        .catch((err) => {
          if ((timedOut || isUpstreamHeadersTimeoutError(err)) && !clientGone) {
            const timeoutErr = new Error(formatUpstreamHeadersTimeoutMessage(timeoutMs), { cause: err });
            timeoutErr.name = 'TimeoutError';
            timeoutErr.upstreamHeadersTimeoutMs = timeoutMs;
            throw timeoutErr;
          }
          throw err;
        });
    } catch (err) {
      if (t !== null) clearTimeout(t);
      throw err;
    }
  };

  if (clientGone) return;
  let upstreamResp;
  try {
    upstreamResp = await postUpstream(oaReq);
  } catch (err) {
    if (clientGone) return;
    if (typeof err?.upstreamHeadersTimeoutMs === 'number') {
      sendUpstreamError(clientRes, {
        status: 502,
        message: formatUpstreamHeadersTimeoutMessage(err.upstreamHeadersTimeoutMs),
        noRetry: true,
        secrets: ctx.secrets,
      });
      return;
    }
    const kind = fetchFailureKind(err);
    // auth-probe:收发途中连接被重置(如 DeepSeek 对错 Key 的大请求直接重置连接)才用同一把 Key 发一次最小探测,
    // 探测得 401/403 才改回鉴权错误。连接没建立(域名、证书、连接被拒或超时)、自身响应头超时或调用方断开、
    // 服务商读完请求后关连接(other side closed)都不探测。
    if (kind === 'reset' && !clientGone) {
      const probeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${up.apiKey}` };
      if (shouldDisableCompression()) {
        probeHeaders['accept-encoding'] = 'identity';
      }
      const probe = await probeUpstreamAuth(url, probeHeaders, oaReq.model);
      if (probe) {
        const raw = probe.body.toString('utf8');
        const reason = raw.trim() ? reasonFromBodyText(raw, ctx.secrets) : { message: `upstream authentication failed (HTTP ${probe.status})`, codes: [] };
        const cls = classifyUpstreamError({ status: probe.status, message: reason.message, codes: reason.codes, startedAt });
        sendUpstreamError(clientRes, { status: cls.status, message: reason.message, noRetry: cls.noRetry, secrets: ctx.secrets });
        return;
      }
    }
    // 域名解析失败、证书错误、请求发出后断开:重试无用 → 别重试;连接被拒、连接超时交给命令行重试(超过 10 秒的除外)。
    const noRetry = fetchFailureNoRetry(kind) || classifyUpstreamError({ status: 502, startedAt }).noRetry;
    sendUpstreamError(clientRes, { status: 502, message: 'upstream fetch failed: ' + (err?.message || ''), noRetry, secrets: ctx.secrets });
    return;
  }

  if (!upstreamResp.ok) {
    // 错误体最多读 256KB(超出的部分不读、不转发)。
    let txt = (await readCapped(upstreamResp.body)).buf.toString('utf8');
    if (clientGone) return;
    if (oaReq.reasoning_effort && /reasoning_effort|unsupported parameter|unknown parameter/i.test(txt)) {
      const retryReq = { ...oaReq };
      delete retryReq.reasoning_effort;
      try {
        upstreamResp = await postUpstream(retryReq);
        if (upstreamResp.ok) {
          return respondOk(upstreamResp, wantStream, clientRes, body.model, ctx);
        }
        txt = (await readCapped(upstreamResp.body)).buf.toString('utf8');
      } catch {}
      if (clientGone) return;
    }
    // r240:原因按格式表取(JSON 取字段,网页与纯文本取摘要),状态与别重试按归类表;
    // 400/413 的上下文超限改写保留(只收这两个状态:某些中转 429 限流文案含 "too many tokens")。
    const reason = reasonFromBodyText(txt, ctx.secrets);
    const cls = classifyUpstreamError({ status: upstreamResp.status, message: reason.message, codes: reason.codes, startedAt });
    const rewrite = cls.status === 400 || cls.status === 413 ? normalizeContextOverflow : undefined;
    sendUpstreamError(clientRes, { status: cls.status, message: reason.message, noRetry: cls.noRetry, secrets: ctx.secrets, rewrite });
    return;
  }

  return respondOk(upstreamResp, wantStream, clientRes, body.model, ctx);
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
