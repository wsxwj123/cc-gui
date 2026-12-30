// r11-⑨:第三方精确上下文通路的纯函数层。
// 取证(2026-08-17,装机 CLI 二进制字符串层,只读):
//  · CLI 的 getContextUsage 对每个分类打 POST `/v1/messages/count_tokens?beta=true`
//    (SDK client.beta.messages.countTokens),消费响应的 `.input_tokens` 数字;
//  · 两个本地代理(anthropic-proxy 8789 / openai-proxy 8788)此前都没实现该端点:
//    anthropic-proxy 盲透传(第三方上游多为 404),openai-proxy 更糟 —— URL 含
//    /v1/messages 就当成生成请求转 chat/completions(真实计费调用)。
//    → 第三方链路 count_tokens 永不成功,快路 8s 后 504,精确计算必超时。

/** count_tokens 请求判定(路径可带 ?beta=true 等查询串)。 */
export function isCountTokensRequest(method, url) {
  return method === 'POST' && /^\/v1\/messages\/count_tokens(?:\?|$)/.test(String(url || ''));
}

/** 上游透传的短超时:2s 内没结果就本地估算(比 CLI 自己的失败链路快一个量级)。 */
export const COUNT_TOKENS_UPSTREAM_TIMEOUT_MS = 2000;

/**
 * 本地估算回退:与 CLI 第三方本地估算同口径的字符启发式 ——
 * JSON.stringify(messages+system+tools).length / 4 量级。
 * 响应形态凑官方 count_tokens:{ input_tokens }(CLI 只读这个字段,二进制实证)。
 *
 * r26-G4:image 块的 base64 data 不按字符计(一张图几十万物料,chars/4 会虚高到
 * 几十万),按固定当量 ESTIMATED_TOKENS_PER_IMAGE 计(Anthropic 官方经验值约
 * (w×h)/750,无尺寸信息时取中位常量);文本块照旧 chars/4。无图片输入时序列化
 * 内容与旧口径逐字节一致(纯文本回归哨兵靠这点成立)。
 */
export const ESTIMATED_TOKENS_PER_IMAGE = 1500;

export function estimateInputTokens(body) {
  let size = 0;
  let images = 0;
  try {
    const messages = (body?.messages ?? []).map((m) => {
      if (!m || !Array.isArray(m.content)) return m;
      const kept = m.content.filter((b) => {
        if (b && typeof b === 'object' && b.type === 'image') { images++; return false; }
        return true;
      });
      return kept.length === m.content.length ? m : { ...m, content: kept };
    });
    size = JSON.stringify({
      messages,
      system: body?.system ?? '',
      tools: body?.tools ?? [],
    }).length;
  } catch { size = 0; images = 0; }
  return { input_tokens: Math.max(0, Math.ceil(size / 4) + images * ESTIMATED_TOKENS_PER_IMAGE) };
}

/** 上游 200 响应体校验:必须带数字 input_tokens 才透传,否则回退估算(垃圾 200 不喂 CLI)。 */
export function parseUpstreamCountTokens(text) {
  try {
    const j = JSON.parse(text);
    if (j && Number.isFinite(j.input_tokens)) return j;
  } catch {}
  return null;
}

/**
 * /context 快路超时预算(自适应):基础 8s,每 100k 已知 tokens +2s,上限 30s。
 * knownTokens 缺失/非法按 0(维持旧 8s 行为)。
 */
export function contextTimeoutBudget(knownTokens) {
  const n = Number.isFinite(knownTokens) && knownTokens > 0 ? knownTokens : 0;
  return Math.min(30000, 8000 + 2000 * Math.floor(n / 100000));
}

// ── r31:共享最近 count_tokens 结果表 ─────────────────────────────────────────
// 背景:第三方 provider 的 /context 快路经 SDK slot.query.getContextUsage() 拿数据,
// SDK 不透传自定义字段,代理层在 count_tokens 响应顶层打标的 estimated:true 到不了前端
// (被误标成「精确·SDK 实测」)。两个本地 proxy 与 chat.js 同在一个 server 进程,用这张
// 内存档桥接:proxy 在返回响应前 record,快路拿到 usage 后按 model 在时间窗内回查,
// 命中且 estimated 就把标记补进 usage 再进 mapSdkContextUsage。官方 provider 不走 proxy,
// 永不写入,快路自然查不到、绝无误标(宁可不标也不错标)。
const MAX_COUNT_TOKENS_OUTCOMES = 64;
const COUNT_TOKENS_OUTCOME_TTL_MS = 10_000; // 保留窗:比快路 3s 回查窗宽松,命中率高
const countTokensOutcomes = [];             // [{ at, key, providerFp, model, estimated, inputTokens }],按时间升序

export function countTokensOutcomeKey(providerFp, model) {
  const fp = typeof providerFp === 'string' ? providerFp : '';
  const m = typeof model === 'string' ? model : '';
  return `${fp}\0${m}`;
}

/**
 * 记录一次 count_tokens 结果(代理层返回响应前调用)。
 * r376: 使用 providerFp + '\0' + model 复合键隔离多服务商并发同名模型记录。
 */
export function recordCountTokensOutcome({ providerFp = '', model, estimated, inputTokens }) {
  const now = Date.now();
  const fp = typeof providerFp === 'string' ? providerFp : '';
  const m = typeof model === 'string' ? model : '';
  countTokensOutcomes.push({
    at: now,
    key: `${fp}\0${m}`,
    providerFp: fp,
    model: m,
    estimated: estimated === true,
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
  });
  // 只留最近 MAX 条或 TTL 内,闲置进程内存不涨。
  while (countTokensOutcomes.length > MAX_COUNT_TOKENS_OUTCOMES) countTokensOutcomes.shift();
  const cutoff = now - COUNT_TOKENS_OUTCOME_TTL_MS;
  while (countTokensOutcomes.length && countTokensOutcomes[0].at < cutoff) countTokensOutcomes.shift();
}

/**
 * 回查最近一次 count_tokens 结果(按 providerFp + '\0' + model 复合键)。
 * 兼容两种调用形式：
 *   - latestCountTokensOutcome(`${providerFp}\0${model}`, opts)
 *   - latestCountTokensOutcome(model, { providerFp, withinMs, now })
 */
export function latestCountTokensOutcome(keyOrModel, { providerFp, withinMs = 3000, now = Date.now() } = {}) {
  const raw = typeof keyOrModel === 'string' ? keyOrModel : '';
  const targetKey = providerFp !== undefined
    ? countTokensOutcomeKey(providerFp, raw)
    : (raw.includes('\0') ? raw : `\0${raw}`);
  const cutoff = now - withinMs;
  for (let i = countTokensOutcomes.length - 1; i >= 0; i--) {
    const r = countTokensOutcomes[i];
    if (r.key !== targetKey) continue;
    if (r.at < cutoff) return null; // 该键最新一条都已超窗,更早的必不在窗内
    return r;
  }
  return null;
}

// ── r328: 从 chat.js 下沉的内置模型窗口规则表（零内部依赖，供 chat.js 与代理 Ollama 适配共用）──
export const MODEL_WINDOW_RULES = [
  [/deepseek-?v4|deepseek.*-(flash|pro)\b/i, 1_048_576], // DeepSeek V4 flash/pro 均 1M
  [/deepseek-(chat|reasoner|coder)/i, 131_072],          // DeepSeek 旧系 128K
  [/glm-?5\.[2-9]|glm-?[6-9]/i, 1_048_576],              // GLM 5.2+ 1M
  [/glm-?(4\.[5-9]|5(\.[01])?)\b/i, 204_800],            // GLM 4.5~5.1 200K
  [/qwen-?3\.7.*max|qwen.*-1m\b/i, 1_048_576],           // Qwen3.7-Max 1M
  [/^k3-?256k/i, 262_144],                               // Kimi Code k3-256k 固定 256K 档
  [/kimi-?k3|^k3([.-]|$)/i, 1_048_576],                  // Kimi K3 全系 1M
  [/kimi-(k2\.[6-9]|for-coding)/i, 262_144],             // Kimi k2.6+/coding 256K
  [/mimo-?v?2\.5|mimo-?v?([3-9]|[1-9]\d(?!\d))/i, 1_000_000], // 小米 MiMo v2.5+ 1M
  [/minimax|abab/i, 204_800],                            // MiniMax M2 系 ~200K
  [/grok-?[4-9]/i, 262_144],
  [/grok-?3/i, 131_072],
  [/gemini/i, 1_048_576],
  [/gpt-?5\.([4-9]|[1-9]\d(?!\d))/i, 1_050_000],         // GPT-5.4 起全系 1.05M
  [/gpt-?5/i, 400_000],                                  // GPT-5 / mini / nano 400K
  [/sonar/i, 131_072],                                   // Perplexity Sonar 128K
];

export function resolveModelWindowInfo(model, providerEntry) {
  const m = String(model || '');
  if (/\[1m\]/i.test(m)) return { window: 1_000_000, origin: '1m' };
  const base = m.replace(/\[1m\]/i, '');
  const mw = providerEntry?.modelWindows;
  if (mw && Object.hasOwn(mw, base) && Number.isFinite(Number(mw[base]))) return { window: Number(mw[base]), origin: 'fetched' };
  if (providerEntry && Number.isFinite(Number(providerEntry.contextWindow))) {
    return { window: Number(providerEntry.contextWindow), origin: 'manual' };
  }
  for (const [re, win] of MODEL_WINDOW_RULES) if (re.test(m)) return { window: win, origin: 'rules' };
  return { window: null, origin: null };
}

export function resolveModelWindow(model, providerEntry) {
  return resolveModelWindowInfo(model, providerEntry).window;
}
