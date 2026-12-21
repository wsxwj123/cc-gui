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
import { normalizeContextOverflow, probeUpstreamAuth } from './openai-proxy.js';
import {
  SUMMARY_NO_DATA_LINES, isPlainObject, summarizeUpstreamBody, extractUpstreamError, reasonFromBodyText, classifyUpstreamError,
  statusForErrorType, parseJsonRedacted, finalizeMessage, sendUpstreamError, sendNotReplyError, sendOkBodyError,
  fetchFailureKind, fetchFailureNoRetry, readCapped, cleanMessageText, redactSecrets, UNREC_MAX_UNITS, PARSE_FAIL_MAX,
} from '../utils/upstream-errors.js';
import { isCountTokensRequest, estimateInputTokens, parseUpstreamCountTokens, COUNT_TOKENS_UPSTREAM_TIMEOUT_MS, recordCountTokensOutcome } from '../utils/context-tokens.js';
import { collectRealToolResultIds } from '../utils/tool-result-reconcile.js';
import { normalizeUserIdInBody } from '../utils/user-id-normalize.js';
import { resolveUpstreamModel, noteModelFallback } from '../utils/model-fallback.js';
import { recordProxyTimingStart, abortProxyTiming } from '../utils/proxy-timing.js';

// Fixed loopback port (distinct from openai-proxy's 8788) so the URL written into
// settings.json survives watchdog restarts. Ephemeral fallback if it's taken.
export const ANTHROPIC_PROXY_PORT = 8789;

// Mutable upstream — set when an Anthropic-format third-party provider activates.
// { baseURL: 'https://api.deepseek.com/anthropic', authToken: 'sk-...' }
let upstream = null;
let server = null;
let boundPort = 0;

export function setAnthropicUpstream(next) {
  if (!(next && next.baseURL && next.authToken)) {
    upstream = null;
    return upstream;
  }
  // r151m:model/defaultModel 是 claude 名兜底映射的目标模型(接口文件里叫 model;
  // 新调用点传 defaultModel),models 是当前 provider 的模型列表。
  const defaultModel = next.defaultModel
    ? String(next.defaultModel)
    : (next.model ? String(next.model) : '');
  upstream = {
    baseURL: String(next.baseURL).replace(/\/+$/, ''),
    authToken: String(next.authToken),
    model: defaultModel,
    defaultModel,
    models: Array.isArray(next.models)
      ? next.models.filter((m) => typeof m === 'string' && m.length > 0)
      : [],
  };
  return upstream;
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
  // 一律丢弃(非空 thinking 保留,deepseek 系上游要求 thinking 轮次回传)。
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || !Array.isArray(m.content)) continue;
    const orig = m.content;
    const kept = orig.filter((c) => !(c && typeof c === 'object'
      && ((c.type === 'text' && (!c.text || String(c.text).trim() === ''))
        || (c.type === 'thinking' && (!c.thinking || String(c.thinking).trim() === '')))));
    if (kept.length === orig.length) continue;
    if (kept.length === 0) { msgs.splice(i, 1); patched++; }
    else { m.content = kept; patched++; }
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
  for (let i = msgs.length - 1; i > 0; i--) {
    const cur = msgs[i], prev = msgs[i-1];
    if (cur?.role !== 'assistant' || prev?.role !== 'assistant') continue;
    if (!Array.isArray(cur.content) || !Array.isArray(prev.content)) continue;
    const curTools = cur.content.filter((b) => b?.type === 'tool_use');
    const curText = cur.content.filter((b) => b?.type === 'text');
    const prevTools = prev.content.filter((b) => b?.type === 'tool_use');
    const prevText = prev.content.filter((b) => b?.type === 'text');
    // 两条都必须"只有 tool_use,没有 text"(纯调用轮)
    if (curTools.length === 0 || curText.length > 0) continue;
    if (prevTools.length === 0 || prevText.length > 0) continue;
    prev.content = [...prevTools, ...curTools];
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

// r151m:claude 名兜底映射。只在真的发生映射时重新序列化,未映射请求逐字节不动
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
  // 快照 upstream:整个请求生命周期只用这一份。否则回合在途(await fetch 前后)时
  // 用户切 provider 改了模块级 upstream → 同一请求可能被发到新 baseURL / 注入新 token。
  const up = upstream;
  if (!up) {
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
  if (isCountTokensRequest(req.method, req.url)) {
    const respond = (obj) => {
      clientRes.writeHead(200, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify(obj));
    };
    let parsedBody = {};
    try { parsedBody = JSON.parse(body.toString('utf-8')) || {}; } catch {}
    try {
      const ac2 = new AbortController();
      const t2 = setTimeout(() => ac2.abort(), COUNT_TOKENS_UPSTREAM_TIMEOUT_MS);
      const ctHeaders = {
        'content-type': req.headers['content-type'] || 'application/json',
        'x-api-key': up.authToken,
        'authorization': `Bearer ${up.authToken}`,
        'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
      };
      if (req.headers['anthropic-beta']) ctHeaders['anthropic-beta'] = req.headers['anthropic-beta'];
      const r = await fetch(up.baseURL + req.url, {
        method: 'POST', headers: ctHeaders, body, signal: ac2.signal, redirect: 'manual',
      }).finally(() => clearTimeout(t2));
      if (r.ok) {
        const upstreamCount = parseUpstreamCountTokens(await r.text());
        // 精确路径(上游真支持 count_tokens):原样透传,**不加 estimated 标记**(互斥)。
        // r31:精确结果也入共享结果表(estimated:false)供快路回查;返回行保持原样透传
        // (r26-G3 t3 哨兵钉死这里不展开包装——展开就可能误带 estimated)。
        if (upstreamCount) recordCountTokensOutcome({ model: parsedBody.model, estimated: false, inputTokens: upstreamCount.input_tokens });
        if (upstreamCount) return respond(upstreamCount);
      }
    } catch { /* 超时/网络错 → 本地估算回退 */ }
    // r26-G3(契约 C-G3):估算回落打标 estimated:true(响应顶层),前端据此标「(估算)」。
    // r31:估算结果入共享表(estimated:true),快路据其实时补标(见 context-tokens.js 说明)。
    const estimatedBody = { ...estimateInputTokens(parsedBody), estimated: true };
    recordCountTokensOutcome({ model: parsedBody.model, estimated: true, inputTokens: estimatedBody.input_tokens });
    return respond(estimatedBody);
  }

  // 仅对 /v1/messages 做规范化(其他端点不动)
  if (body && req.url && req.url.includes('/v1/messages') && req.method === 'POST') {
    // r151m:转发前把 body.model 按当前 provider 的 models/defaultModel 兜底映射,
    // 与下面两个 normalize 同段处理(只改写上游请求体,响应仍透传)。
    body = applyModelFallbackToBody(body, up);
    body = normalizeMessagesForCompat(body);
    // r89-A5:归一 metadata.user_id 里每会话都变的 session_id —— DeepSeek 拿 user_id 整串
    // 做 KVCache 隔离键,不归一则每个新会话的系统提示+工具前缀都从零缓存(V3 实测)。
    // 官方上游在函数里被判掉,一字不动。
    body = normalizeUserIdInBody(body, up.baseURL);
  }

  // Build a CLEAN header set. The CLI's incoming Authorization / x-api-key carries
  // the poisoned subscription OAuth token — we DROP it and inject the real provider
  // token instead. deepseek/mimo/anthropic relays accept either header shape, so we
  // send both (a server checks one and ignores the other).
  const headers = {
    'content-type': req.headers['content-type'] || 'application/json',
    'x-api-key': up.authToken,
    'authorization': `Bearer ${up.authToken}`,
    'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
  };
  if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
  if (req.headers['accept']) headers['accept'] = req.headers['accept'];

  const url = up.baseURL + req.url;
  // r240:打码用的凭证 = 本次实际发出的 x-api-key 与 Authorization(去掉 Bearer)的值,再并入配置里的 Key;这里都是 authToken。
  const ctx = { secrets: [up.authToken], startedAt };
  const isMessagesPost = req.method === 'POST' && req.url.split('?')[0] === '/v1/messages';
  let wantStream = false;
  if (isMessagesPost) { try { wantStream = JSON.parse(String(body)).stream === true; } catch {} }

  let upstreamResp;
  // 连接超时:上游 TCP 连上却迟迟不吐响应头(错 baseURL/geo 卡/上游挂)时,无超时的 fetch
  // 会无限挂 → CLI 永久 "connecting" 无反馈(用户实报)。90s 到点 abort → 转 502。收到响应头
  // (fetch settle)即 clearTimeout,故正文流式不受影响(长回复不被切断)。
  const ac = new AbortController();
  // r240:调用方断开(用户点停止、命令行退出)而响应还没结束时,中止对上游的请求与读取(含等首个事件、整体缓冲)。
  let clientGone = false;
  clientRes.on('close', () => {
    if (clientRes.writableEnded) return;
    clientGone = true;
    ac.abort();
  });
  const timer = setTimeout(() => ac.abort(), 90000);
  try {
    // 不跟随重定向:上游 3xx 会把带 authToken 的请求引到任意主机(密钥外泄/SSRF)。
    upstreamResp = await fetch(url, { method: req.method, headers, body, signal: ac.signal, redirect: 'manual' });
  } catch (err) {
    const kind = fetchFailureKind(err);
    // auth-probe:仅 POST /v1/messages,收发途中连接被重置(如 DeepSeek 对错 Key 大请求直接重置连接)才用同一把 Key
    // 向固定路径发一次最小探测;连接没建立(域名、证书、连接被拒或超时)、自身 90s 超时或调用方断开、
    // 服务商读完请求后关连接(other side closed)都不探测。finally 照旧清 90s 计时器。
    if (isMessagesPost && kind === 'reset' && !clientGone) {
      // model 取最终发给上游的 body(已过模型兜底映射与规范化)。
      let model;
      try { const m = JSON.parse(String(body)).model; if (typeof m === 'string') model = m; } catch {}
      const probeHeaders = {
        'content-type': 'application/json',
        'x-api-key': up.authToken,
        'authorization': `Bearer ${up.authToken}`,
        'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
      };
      const probe = await probeUpstreamAuth(up.baseURL + '/v1/messages', probeHeaders, model);
      if (probe) { respondErrorBody(clientRes, probe.status, probe.contentType || 'application/json', probe.body, false, ctx); return; }
    }
    // 域名解析失败、证书错误、请求发出后断开:重试无用 → 别重试;连接被拒、连接超时交给命令行重试(超过 10 秒的除外)。
    const noRetry = fetchFailureNoRetry(kind) || classifyUpstreamError({ status: 502, startedAt }).noRetry;
    sendUpstreamError(clientRes, { status: 502, message: 'upstream fetch failed: ' + (err?.message || ''), noRetry, secrets: ctx.secrets });
    return;
  } finally {
    clearTimeout(timer);
  }

  // Mirror upstream content-type. Deliberately DON'T copy content-encoding:
  // fetch already decompressed the body, so re-advertising gzip would corrupt it.
  const ct = upstreamResp.headers.get('content-type') || 'application/json';

  // r240:非 2xx 一律缓冲(最多 256KB,超出部分不读不转发)、打码,按归类表定状态与别重试(见 respondErrorBody)。
  if (!upstreamResp.ok) {
    const { buf, overflow } = await readCapped(upstreamResp.body);
    respondErrorBody(clientRes, upstreamResp.status, ct, buf, overflow, ctx);
    return;
  }
  // r240:POST /v1/messages 的 2xx 做内容检查(方案 2.5);其余端点(如 /v1/models)原样透传。
  if (isMessagesPost) { await respondMessagesOk(upstreamResp, clientRes, ct, wantStream, ctx); return; }
  clientRes.writeHead(upstreamResp.status, { 'Content-Type': ct, 'Cache-Control': 'no-cache' });
  if (!upstreamResp.body) { clientRes.end(); return; }
  try {
    const reader = upstreamResp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      clientRes.write(Buffer.from(value));
    }
  } catch { /* upstream aborted mid-stream */ }
  clientRes.end();
}

// r240:服务商的错误体(非 2xx,或鉴权探测得到的 401/403)。
// 「error 是对象且带字符串 type」视为服务商的标准错误 JSON:逐值打码后原样转发(没有改动就发原字节,保留它自己的 type;
// message 照样清理、截断,400/413 的上下文超限改写保留);其余(非 JSON、网页、没有 type 的 error)改写成标准错误体,
// 原因按格式表取(网页与纯文本取摘要)。状态与别重试按归类表。overflow:读到 256KB 上限被截断,不按 JSON 解析。
function respondErrorBody(clientRes, upstreamStatus, ct, buf, overflow, ctx) {
  const text = buf.toString('utf8');
  const parsed = overflow ? null : parseJsonRedacted(text, ctx.secrets);
  const obj = parsed && isPlainObject(parsed.value) ? parsed.value : null;
  const reason = (obj && extractUpstreamError(obj)) || reasonFromBodyText(text, ctx.secrets);
  const cls = classifyUpstreamError({ status: upstreamStatus, message: reason.message, codes: reason.codes, startedAt: ctx.startedAt });
  // 只收 400/413(真超限状态码):某些中转 429 限流文案含 "too many tokens",改写会让 CLI 误触发 compact 而非退避。
  const rewrite = cls.status === 400 || cls.status === 413 ? normalizeContextOverflow : undefined;
  if (obj && isPlainObject(obj.error) && typeof obj.error.type === 'string') {
    let changed = parsed.changed;
    if (typeof obj.error.message === 'string') {
      const fin = finalizeMessage(obj.error.message, ctx.secrets, rewrite);
      if (fin !== obj.error.message) { obj.error.message = fin; changed = true; }
    }
    // 安全复审 R240-6:要发出的文字(原字节或重新序列化的)再查一次凭证片段:凭证在键名里、同名键被覆盖时逐值打码看不到,
    // 查到(或序列化失败)就改走统一出口,保留它自己的 type
    let out = null;
    try { out = changed ? JSON.stringify(obj) : text; } catch {}
    if (out !== null && !textHasSecret(out, ctx.secrets)) {
      try {
        clientRes.writeHead(cls.status, { 'Content-Type': /json/i.test(ct) ? ct : 'application/json', 'Cache-Control': 'no-cache', ...(cls.noRetry ? { 'x-should-retry': 'false' } : {}) });
        clientRes.end(changed ? out : buf);
      } catch { /* 调用方已断开 */ }
      return;
    }
    sendUpstreamError(clientRes, { status: cls.status, message: reason.message, type: obj.error.type, noRetry: cls.noRetry, secrets: ctx.secrets, rewrite, headers: { 'Cache-Control': 'no-cache' } });
    return;
  }
  sendUpstreamError(clientRes, { status: cls.status, message: reason.message, noRetry: cls.noRetry, secrets: ctx.secrets, rewrite, headers: { 'Cache-Control': 'no-cache' } });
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

// 透传时的打码(r240 安全审计重要 1;安全复审 R240-8 推广到流里任何位置的块)。
const NORMAL_EVENT_TYPES = new Set(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop', 'ping']);
// 查凭证前先还原 JSON 里的 \uXXXX 与 \/ 转义:命令行解析后显示的是还原后的字符(整段写成 \u0073k-… 的凭证、
// 被 \u200b 这类不可见字符隔开的凭证,显示时都会连成一片);还原后再按出口的清理规则去掉不可见字符。
const JSON_U_ESCAPE_RE = /\\u([0-9a-fA-F]{4})/g;
function textHasSecret(text, secrets) {
  const t = cleanMessageText(text.replace(JSON_U_ESCAPE_RE, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, '/'));
  return redactSecrets(t, secrets) !== t;
}
// 透传时的一个事件块(latin1 字节串,不含分隔的空行)。返回 null 表示原样转发;{ block } 是打码后的整块(文字,按 UTF-8 写出);
// { fatal } 表示改写后仍查得到凭证(在键名里、嵌套太深逐值打码失败等),由调用方走统一出口报错并结束。
// 只在查到凭证片段时才看块的内容:正常块(已知的事件类型,不带 error)原样转发,模型输出里可能有用户自己贴的 Key;
// 报错块(event: error、data 的 type 为 error 或带 error 对象)与认不出的块:data 逐值打码、error.message 按出口定稿、
// 重新序列化,event 等其它行保留、type 不变。export 仅为可单测。
export function redactSseBlock(blockBin, secrets) {
  let text = Buffer.from(blockBin, 'latin1').toString('utf8');
  const bom = text.charCodeAt(0) === 0xfeff; // 正文开头的 BOM:判断时去掉,改写时照样带上
  if (bom) text = text.slice(1);
  if (!textHasSecret(text, secrets)) return null;
  const ev = readSseBlock(text);
  if (ev.data === null) return null; // 没有 data 行:命令行不会派发这个事件
  const j = parseOrUndefined(ev.data);
  const isError = ev.event === 'error' || (isPlainObject(j) && (j.type === 'error' || !!j.error));
  if (!isError && isPlainObject(j) && NORMAL_EVENT_TYPES.has(j.type)) return null;
  const parsed = parseJsonRedacted(ev.data, secrets);
  if (parsed && isPlainObject(parsed.value)) {
    const obj = parsed.value;
    if (isPlainObject(obj.error) && typeof obj.error.message === 'string') obj.error.message = finalizeMessage(obj.error.message, secrets);
    let data = null;
    try { data = JSON.stringify(obj); } catch {}
    if (data !== null) {
      const others = text.split(/\r\n|\r|\n/).filter((l) => !l.startsWith('data:')).map((l) => l + '\n').join('');
      const block = (bom ? String.fromCharCode(0xfeff) : '') + others + 'data: ' + data;
      if (!textHasSecret(block, secrets)) return { block };
    }
  }
  return { fatal: { obj: isPlainObject(j) ? j : null, data: ev.data } };
}

const FIRST_EVENT_MAX_BYTES = 64 * 1024; // 流式请求等首个完整 data 事件:最多缓冲这么多
const FIRST_EVENT_MAX_MS = 30000; // ……最多等这么久;超出就写头开始透传(退回改前的做法)
const OK_BODY_MAX_BYTES = 16 * 1024 * 1024; // 整体缓冲上限:非流式回复正文通常在 1MB 以内,超出就把已缓冲部分与其余原样透传
const PASS_BLOCK_MAX_BYTES = 1024 * 1024; // 透传时一个事件块最多先留这么多(正常的事件远小于它)
// 安全复审 R240-6:原样转发原字节之前,对已缓冲文本的开头这么多码元清理后查一次凭证片段,查到就改走统一出口
const RAW_CHECK_UNITS = 128 * 1024;
// 行首(可带空白)的 data: 行、event: 行与注释行(: 开头)。与 /(^|\n)\s*data:/ 这类写法等价;\s* 会跨行回溯,
// 在大正文上是平方级,这里只在一行内回溯。
const SSE_DATA_LINE_RE = /(?:^|\n)[^\S\n]*data:/;
const SSE_EVENT_LINE_RE = /(?:^|\n)[^\S\n]*event:/;
const SSE_COMMENT_LINE_RE = /(?:^|\n)[^\S\n]*:/;

// r240 方案 2.5:POST /v1/messages 的 2xx 内容检查。按请求的 stream 字段与正文首个非空白字符判断,不看 Content-Type
// (命令行不看它,SSE 正文标成 JSON、纯文本或不标都能正常解析)。正常回复的字节原样发出。
//   流式请求 + 正文像 SSE(首字符 e、d、:):等到首个完整 data 事件(64KB 内;从收到响应头起 30 秒内);是带字符串 type 的对象
//     (含标准 error 事件,交给命令行按流内错误处理)→ 写头、写出缓冲、之后逐块透传;没有 type 但顶层有 error → 按归类表;
//     其它对象、不能解析、首事件前流就结束 → 第 3 类。
//   首字符 {(流式与非流式):整体缓冲;type 为 message → 原样发出;顶层有 error → 按归类表;其它 → 第 3 类。
//   非流式请求 + SSE 正文:整体缓冲,任一 data 事件是错误(标准 type:error 按 error.type 定状态;顶层 error 按归类表)
//     → 报错;没有错误事件 → 原样透传。
//   空体(含 204)、<、其它 → 第 3 类。读正文中途失败 → 已收到的照旧发回(与改前一样)。
async function respondMessagesOk(upstreamResp, clientRes, ct, wantStream, ctx) {
  const status = upstreamResp.status;
  const reader = upstreamResp.body ? upstreamResp.body.getReader() : null;
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  let text = '';
  let ended = !reader;
  let failed = false;
  let pending = null;
  let timingEntry = null;
  // 读下一块进缓冲。deadline(时间戳)先到时返回 'timeout',那一次读留在 pending 里,透传时接着用。
  const readMore = async (deadline) => {
    if (ended) return 'end';
    pending ??= reader.read();
    let timer;
    try {
      const res = await (deadline === undefined ? pending
        : Promise.race([pending, new Promise((r) => { timer = setTimeout(() => r(null), Math.max(0, deadline - Date.now())); })]));
      if (res === null) return 'timeout';
      pending = null;
      if (res.done) { ended = true; text += decoder.decode(); return 'end'; }
      const b = Buffer.from(res.value);
      chunks.push(b);
      total += b.length;
      text += decoder.decode(b, { stream: true });
      return 'data';
    } catch {
      pending = null; ended = true; failed = true; return 'end';
    } finally {
      clearTimeout(timer);
    }
  };
  const stopReading = () => { if (!ended && reader) reader.cancel().catch(() => {}); ended = true; };
  // 透传。sse 为 true 时按事件块转发(安全复审 R240-8):正常块原字节;报错块与认不出的块含凭证片段时改写打码,
  // 改写不了就写一个打过码的 SSE error 事件后结束(统一出口)。块收到结尾的空行前先留着(命令行也要等到空行才处理
  // 这个事件,不增加可见的延迟),所以跨读取拆开的块拼齐了再判;一块超过 PASS_BLOCK_MAX_BYTES 就原样转发这一块。
  const passThrough = async (sse = true) => {
    let pend = ''; // 还没转发的字节(latin1:一字节一字符,下标就是字节位置)
    let searchFrom = 0;
    let oversized = false; // 当前块超过上限、开头已原样转发:到下一个空行为止都原样转发
    let fatal = null;
    const writeBin = (s) => clientRes.write(Buffer.from(s, 'latin1'));
    const emit = (blockBin, sepBin) => {
      const r = oversized ? null : redactSseBlock(blockBin, ctx.secrets);
      oversized = false;
      if (r === null) writeBin(blockBin + sepBin);
      else if (r.block !== undefined) { clientRes.write(Buffer.from(r.block, 'utf8')); writeBin(sepBin); }
      else fatal = r.fatal;
    };
    const feed = (b) => {
      if (!sse) { clientRes.write(b); return; }
      pend += b.toString('latin1');
      for (let e; !fatal && (e = nextBlockEnd(pend, Math.max(0, searchFrom - 3)));) {
        const blockBin = pend.slice(0, e.end);
        const sepBin = pend.slice(e.end, e.next);
        pend = pend.slice(e.next);
        searchFrom = 0;
        emit(blockBin, sepBin);
      }
      searchFrom = pend.length;
      if (!fatal && !oversized && pend.length > PASS_BLOCK_MAX_BYTES) {
        // 超长块原样转发前(R240-6):开头 128K 查到凭证片段就改走统一出口
        const head = Buffer.from(pend.slice(0, RAW_CHECK_UNITS), 'latin1').toString('utf8');
        if (textHasSecret(head, ctx.secrets)) { fatal = { obj: null, data: head }; return; }
      }
      if (!fatal && pend.length > PASS_BLOCK_MAX_BYTES) { writeBin(pend); pend = ''; searchFrom = 0; oversized = true; }
    };
    try {
      clientRes.writeHead(status, { 'Content-Type': ct, 'Cache-Control': 'no-cache' });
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
          if (res.done) break;
          feed(Buffer.from(res.value));
          if (fatal) break;
        }
      }
    } catch {
      /* 上游中途断开或调用方已断开 */
      abortProxyTiming(timingEntry);
    }
    try { if (!fatal && pend) emit(pend, ''); } catch { abortProxyTiming(timingEntry); }
    if (fatal) {
      abortProxyTiming(timingEntry);
      stopReading();
      const { obj, data } = fatal;
      const hit = (obj && extractUpstreamError(obj)) || { message: summarizeUpstreamBody(obj ?? data, ctx.secrets) };
      const type = isPlainObject(obj?.error) && typeof obj.error.type === 'string' ? obj.error.type : 'api_error';
      sendUpstreamError(clientRes, { status: 502, message: hit.message, type, noRetry: true, secrets: ctx.secrets });
      return;
    }
    try { clientRes.end(); } catch { abortProxyTiming(timingEntry); }
  };

  // 流式请求从收到响应头起最多等 30 秒(含等首个非空白字符);超时就写头开始透传(退回改前的做法)。
  const deadline = wantStream ? Date.now() + FIRST_EVENT_MAX_MS : undefined;
  // 安全复审 R240-4:等首字符、首个事件时只扫新到的片段,不每收一块就重扫全文、重新切分。
  let first = '';
  const nonSpace = /\S/g;
  for (;;) {
    const m = nonSpace.exec(text);
    if (m) { first = m[0]; break; }
    nonSpace.lastIndex = text.length; // 没找到时 lastIndex 会归零:下次从已查过的末尾接着查
    if (ended || total > OK_BODY_MAX_BYTES) break;
    if (await readMore(deadline) === 'timeout') { await passThrough(); return; }
  }
  if (failed) { await passThrough(); return; }
  const sseLike = first === 'e' || first === 'd' || first === ':';

  if (wantStream && sseLike) {
    let blockStart = 0; // text 里还没切出的那一块的开头
    let searchFrom = 0; // 之前查到的位置:块边界最长 4 个字符,往回让 3 个,接上跨块的边界
    for (;;) {
      if (failed) { await passThrough(); return; }
      let firstData = null;
      for (let b; firstData === null && (b = nextBlockEnd(text, Math.max(blockStart, searchFrom - 3)));) {
        firstData = readSseBlock(text.slice(blockStart, b.end)).data;
        blockStart = b.next;
      }
      searchFrom = text.length;
      if (firstData === null && ended && blockStart < text.length) firstData = readSseBlock(text.slice(blockStart)).data;
      if (firstData !== null) {
        const j = parseOrUndefined(firstData);
        if (isPlainObject(j) && typeof j.type === 'string') {
          if (j.type === 'message_start' && typeof j.message?.id === 'string' && j.message.id && !clientRes.writableEnded && !clientRes.destroyed) {
            timingEntry = recordProxyTimingStart(j.message.id, {
              requestStartMs: ctx?.startedAt ?? Date.now(),
              source: 'anthropic-proxy',
            });
          }
          await passThrough(); // 首个事件是标准 error 时由透传的逐块打码处理(只在查到凭证时改字节)
          return;
        }
        stopReading();
        if (isPlainObject(j) && j.error) sendOkBodyError(clientRes, j, ctx);
        else sendNotReplyError(clientRes, text, ctx);
        return;
      }
      if (ended) {
        // 没有 data: 行、但有 event: 行或注释行时用固定文案(与 OpenAI 转换代理一致);连这些流格式行都没有的纯文本
        // (首字符是 e、d,如 `error code: 1015`)不是流,按第 3 类用原文做摘要(裁判建议 1、任务文件安全审计修复第 6 条)
        const noDataLines = !SSE_DATA_LINE_RE.test(text) && (SSE_EVENT_LINE_RE.test(text) || SSE_COMMENT_LINE_RE.test(text));
        sendNotReplyError(clientRes, text, ctx, noDataLines ? SUMMARY_NO_DATA_LINES : undefined);
        return;
      }
      if (total > FIRST_EVENT_MAX_BYTES || await readMore(deadline) === 'timeout') { await passThrough(); return; }
    }
  }

  // 其余情形整体缓冲(最多 16MB)
  while (!ended && total <= OK_BODY_MAX_BYTES) await readMore();
  if (failed) { await passThrough(); return; }
  if (total > OK_BODY_MAX_BYTES) {
    if (sseLike) { await passThrough(true); return; }
    // 超 16MB 的 JSON 原样转发前(R240-6):开头 128K 查到凭证片段就按第 3 类报错(统一出口打码)
    if (first === '{' && !textHasSecret(text.slice(0, RAW_CHECK_UNITS), ctx.secrets)) { await passThrough(false); return; }
    stopReading();
    sendNotReplyError(clientRes, text, ctx);
    return;
  }
  if (!first) { sendNotReplyError(clientRes, '', ctx); return; }
  if (first === '{') {
    const j = parseOrUndefined(text);
    if (isPlainObject(j) && j.type === 'message') {
      if (clientRes.writableEnded || clientRes.destroyed) return;
      if (typeof j.id === 'string' && j.id) {
        timingEntry = recordProxyTimingStart(j.id, {
          requestStartMs: ctx?.startedAt ?? Date.now(),
          finishedMs: Date.now(),
          nonStreaming: true,
          source: 'anthropic-proxy',
        });
      }
      await passThrough(false);
      return;
    }
    if (isPlainObject(j) && j.error) { sendOkBodyError(clientRes, j, ctx); return; }
    sendNotReplyError(clientRes, isPlainObject(j) ? j : text, ctx);
    return;
  }
  if (sseLike) {
    // 首字符像流、整段却没有 data: 或 event: 行:不按 200 原样透传,按第 3 类报错(裁判建议 1)。只有注释行时用固定文案
    // (与 OpenAI 转换代理一致),连注释行也没有的纯文本用原文做摘要(任务文件安全审计修复第 6 条)
    if (!SSE_DATA_LINE_RE.test(text) && !SSE_EVENT_LINE_RE.test(text)) {
      sendNotReplyError(clientRes, text, ctx, SSE_COMMENT_LINE_RE.test(text) ? SUMMARY_NO_DATA_LINES : undefined);
      return;
    }
    // 逐个事件块往后走(不生成整段数组),任一事件是错误就报错。安全复审重要 1:解析失败到 PARSE_FAIL_MAX 次、或不认识的
    // 内容累计到 UNREC_MAX_UNITS 就停:还没见过认得的事件(带字符串 type 的对象)→ 第 3 类;见过 → 不再往下找,照旧透传。
    let recognized = false;
    let failures = 0;
    let junk = 0;
    for (let pos = 0; pos < text.length;) {
      const b = nextBlockEnd(text, pos);
      const ev = readSseBlock(text.slice(pos, b ? b.end : text.length), UNREC_MAX_UNITS - junk);
      pos = b ? b.next : text.length;
      junk += ev.junk;
      const j = ev.data === null ? undefined : parseOrUndefined(ev.data);
      if (ev.data !== null && j === undefined) { failures++; junk += ev.data.length; }
      else if (ev.data !== null && !(isPlainObject(j) && (typeof j.type === 'string' || j.error))) junk += ev.data.length;
      if (failures >= PARSE_FAIL_MAX || junk >= UNREC_MAX_UNITS) {
        if (!recognized) { sendNotReplyError(clientRes, text, ctx); return; }
        break;
      }
      if (!isPlainObject(j)) continue;
      if (typeof j.type === 'string' && j.type !== 'error') recognized = true;
      if (j.type === 'error') {
        const hit = extractUpstreamError(j) || { message: summarizeUpstreamBody(j, ctx.secrets), codes: [] };
        const cls = classifyUpstreamError({ status: statusForErrorType(isPlainObject(j.error) ? j.error.type : undefined), message: hit.message, codes: hit.codes, startedAt: ctx.startedAt });
        sendUpstreamError(clientRes, { status: cls.status, message: hit.message, noRetry: cls.noRetry, secrets: ctx.secrets });
        return;
      }
      if (typeof j.type !== 'string' && j.error) { sendOkBodyError(clientRes, j, ctx); return; }
    }
    // 没有错误事件:原样透传(中转对非流式请求强制回流式正文的情形,本轮不处理)
    await passThrough();
    return;
  }
  sendNotReplyError(clientRes, text, ctx);
}

export function startAnthropicProxy(port = ANTHROPIC_PROXY_PORT) {
  if (server) return Promise.resolve(boundPort);
  server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.end(); } catch {} }); });
  return new Promise((resolve) => {
    const onErr = (err) => {
      if (err && err.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onErr);
        server.listen(0, '127.0.0.1', () => { boundPort = server.address().port; resolve(boundPort); });
      } else {
        server = null; boundPort = 0; resolve(0);
      }
    };
    server.once('error', onErr);
    server.listen(port, '127.0.0.1', () => {
      boundPort = server.address().port;
      resolve(boundPort);
    });
  });
}
