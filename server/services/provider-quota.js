// r16-2 / r353: 第三方 provider 额度 / 余额 —— 零 IO 纯函数层。
// 包含：
//   - 覆盖全部 70 条内置预设的声明式元数据表 PROVIDER_QUOTA_META（32 live / 2 local / 36 console-only）
//   - 统一 5 步分类纯函数 classifyProviderQuota(provider)（供 provider-quota 与 custom-providers 共用）
//   - 候选端点选择 pickCandidates、响应解析 parseQuota（含 StepFun / Poe / Hyperbolic / AiHubMix / Yunwu）
//   - 探测循环 probeQuota、低额度红点与滞回 computeLow / computeAlert
// 严禁在本文件与 routes/provider-quota.js 中使用任何 console 输出或落盘，防止密钥泄露。
import { BUILTIN_PROVIDERS, matchPresetByBaseURL } from '../utils/builtin-providers.js';

const ZHIPU_CN_PRESETS = ['zhipu-glm', 'glm-coding', 'glm-anthropic']; // host = open.bigmodel.cn
const ZAI_PRESETS = ['zai-intl', 'zai-coding', 'zai-coding-anthropic']; // host = api.z.ai
const LOCAL_MODEL_PRESETS = ['ollama-local', 'lmstudio-local'];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

// 智谱 CN 账户余额（唯一同法人官方子域白名单例外，常量地址不可由调用方传入）。
const ZHIPU_BALANCE_URL = 'https://www.bigmodel.cn/api/biz/account/query-customer-account-report';

// One-API 系"无限额度"的哨兵值。
const UNLIMITED = 1e8;

// 全部 70 家内置 Provider 额度元数据表（严格与 BUILTIN_PROVIDERS 70 条 1:1 对应）：
//   ① 类 live：32 条
//   ② 类 local：2 条
//   ③ 类 console-only：36 条（18 条唯一静态 HTTPS 控制台 URL）
export const PROVIDER_QUOTA_META = Object.freeze({
  // ── ① 类：真实公开余额/额度探针（32 条） ──────────────────────────────────
  'deepseek-official': { category: 'live', officialHosts: ['api.deepseek.com'], consoleUrl: 'https://platform.deepseek.com/usage', consoleLabel: 'DeepSeek 控制台' },
  'deepseek-anthropic': { category: 'live', officialHosts: ['api.deepseek.com'], consoleUrl: 'https://platform.deepseek.com/usage', consoleLabel: 'DeepSeek 控制台' },
  openai: { category: 'live', officialHosts: ['api.openai.com'], consoleUrl: 'https://platform.openai.com/usage', consoleLabel: 'OpenAI 控制台' },
  moonshot: { category: 'live', officialHosts: ['api.moonshot.cn'], consoleUrl: 'https://platform.moonshot.cn/console/account', consoleLabel: 'Moonshot 控制台' },
  'moonshot-anthropic': { category: 'live', officialHosts: ['api.moonshot.cn'], consoleUrl: 'https://platform.moonshot.cn/console/account', consoleLabel: 'Moonshot 控制台' },
  'moonshot-intl': { category: 'live', officialHosts: ['api.moonshot.ai'], consoleUrl: 'https://platform.moonshot.ai/console/account', consoleLabel: 'Moonshot 国际站控制台' },
  'moonshot-intl-anthropic': { category: 'live', officialHosts: ['api.moonshot.ai'], consoleUrl: 'https://platform.moonshot.ai/console/account', consoleLabel: 'Moonshot 国际站控制台' },
  'kimi-code': { category: 'live', officialHosts: ['api.kimi.com'], consoleUrl: 'https://www.kimi.com/code', consoleLabel: 'Kimi Code 控制台' },
  'kimi-code-anthropic': { category: 'live', officialHosts: ['api.kimi.com'], consoleUrl: 'https://www.kimi.com/code', consoleLabel: 'Kimi Code 控制台' },
  'zhipu-glm': { category: 'live', officialHosts: ['open.bigmodel.cn'], consoleUrl: 'https://open.bigmodel.cn/finance-center/finance/overview', consoleLabel: '智谱开放平台控制台' },
  'glm-coding': { category: 'live', officialHosts: ['open.bigmodel.cn'], consoleUrl: 'https://open.bigmodel.cn/finance-center/finance/overview', consoleLabel: '智谱开放平台控制台' },
  'glm-anthropic': { category: 'live', officialHosts: ['open.bigmodel.cn'], consoleUrl: 'https://open.bigmodel.cn/finance-center/finance/overview', consoleLabel: '智谱开放平台控制台' },
  'zai-intl': { category: 'live', officialHosts: ['api.z.ai'], consoleUrl: 'https://z.ai/manage-apikey/billing', consoleLabel: 'Z.ai 控制台' },
  'zai-coding': { category: 'live', officialHosts: ['api.z.ai'], consoleUrl: 'https://z.ai/manage-apikey/billing', consoleLabel: 'Z.ai 控制台' },
  'zai-coding-anthropic': { category: 'live', officialHosts: ['api.z.ai'], consoleUrl: 'https://z.ai/manage-apikey/billing', consoleLabel: 'Z.ai 控制台' },
  minimax: { category: 'live', officialHosts: ['api.minimaxi.com'], consoleUrl: 'https://platform.minimaxi.com/user-center/payment/balance', consoleLabel: 'MiniMax 控制台' },
  'minimax-anthropic': { category: 'live', officialHosts: ['api.minimaxi.com'], consoleUrl: 'https://platform.minimaxi.com/user-center/payment/balance', consoleLabel: 'MiniMax 控制台' },
  'minimax-tokenplan': { category: 'live', officialHosts: ['api.minimax.cn'], consoleUrl: 'https://platform.minimaxi.com/user-center/payment/balance', consoleLabel: 'MiniMax 控制台' },
  'minimax-tokenplan-anthropic': { category: 'live', officialHosts: ['api.minimax.cn'], consoleUrl: 'https://platform.minimaxi.com/user-center/payment/balance', consoleLabel: 'MiniMax 控制台' },
  'minimax-intl': { category: 'live', officialHosts: ['api.minimax.io'], consoleUrl: 'https://platform.minimax.io/user-center/payment/balance', consoleLabel: 'MiniMax 国际站控制台' },
  'minimax-intl-anthropic': { category: 'live', officialHosts: ['api.minimax.io'], consoleUrl: 'https://platform.minimax.io/user-center/payment/balance', consoleLabel: 'MiniMax 国际站控制台' },
  siliconflow: { category: 'live', officialHosts: ['api.siliconflow.cn', 'api.siliconflow.com'], consoleUrl: 'https://cloud.siliconflow.cn/expensebill', consoleLabel: '硅基流动控制台' },
  openrouter: { category: 'live', officialHosts: ['openrouter.ai'], consoleUrl: 'https://openrouter.ai/settings/credits', consoleLabel: 'OpenRouter 控制台' },
  'openrouter-anthropic': { category: 'live', officialHosts: ['openrouter.ai'], consoleUrl: 'https://openrouter.ai/settings/credits', consoleLabel: 'OpenRouter 控制台' },
  stepfun: { category: 'live', officialHosts: ['api.stepfun.com'], consoleUrl: 'https://platform.stepfun.com/account-overview', consoleLabel: '阶跃星辰控制台' },
  'stepfun-anthropic': { category: 'live', officialHosts: ['api.stepfun.com'], consoleUrl: 'https://platform.stepfun.com/account-overview', consoleLabel: '阶跃星辰控制台' },
  poe: { category: 'live', officialHosts: ['api.poe.com'], consoleUrl: 'https://poe.com/api/keys', consoleLabel: 'Poe API 控制台' },
  hyperbolic: { category: 'live', officialHosts: ['api.hyperbolic.xyz', 'api.hyperbolic.ai'], consoleUrl: 'https://app.hyperbolic.xyz/billing', consoleLabel: 'Hyperbolic 控制台' },
  aihubmix: { category: 'live', officialHosts: ['aihubmix.com'], consoleUrl: 'https://aihubmix.com/token', consoleLabel: 'AiHubMix 控制台' },
  'aihubmix-anthropic': { category: 'live', officialHosts: ['aihubmix.com'], consoleUrl: 'https://aihubmix.com/token', consoleLabel: 'AiHubMix 控制台' },
  dmxapi: { category: 'live', officialHosts: ['www.dmxapi.cn', 'www.dmxapi.com'], consoleUrl: 'https://www.dmxapi.cn/token', consoleLabel: 'DMXAPI 控制台' },
  yunwu: { category: 'live', officialHosts: ['yunwu.ai'], consoleUrl: 'https://yunwu.ai/token', consoleLabel: '云雾控制台' },

  // ── ② 类：本机本地模型（2 条，零外网请求） ─────────────────────────────────
  'ollama-local': { category: 'local', officialHosts: [], consoleUrl: null, consoleLabel: null },
  'lmstudio-local': { category: 'local', officialHosts: [], consoleUrl: null, consoleLabel: null },

  // ── ③ 类：官方控制台专属（36 条，18 条唯一已核验 HTTPS URL，零无效探测） ────
  'anthropic-official': { category: 'console-only', officialHosts: ['api.anthropic.com'], consoleUrl: 'https://console.anthropic.com/settings/billing', consoleLabel: 'Anthropic 控制台' },
  'qwen-dashscope': { category: 'console-only', officialHosts: ['dashscope.aliyuncs.com'], consoleUrl: 'https://bailian.console.aliyun.com/', consoleLabel: '阿里云百炼控制台' },
  'qwen-dashscope-anthropic': { category: 'console-only', officialHosts: ['dashscope.aliyuncs.com'], consoleUrl: 'https://bailian.console.aliyun.com/', consoleLabel: '阿里云百炼控制台' },
  'qwen-coding-anthropic': { category: 'console-only', officialHosts: ['coding.dashscope.aliyuncs.com'], consoleUrl: 'https://bailian.console.aliyun.com/', consoleLabel: '阿里云百炼控制台' },
  'doubao-volc': { category: 'console-only', officialHosts: ['ark.cn-beijing.volces.com'], consoleUrl: 'https://console.volcengine.com/ark', consoleLabel: '火山方舟控制台' },
  'volc-coding': { category: 'console-only', officialHosts: ['ark.cn-beijing.volces.com'], consoleUrl: 'https://console.volcengine.com/ark', consoleLabel: '火山方舟控制台' },
  'volc-coding-anthropic': { category: 'console-only', officialHosts: ['ark.cn-beijing.volces.com'], consoleUrl: 'https://console.volcengine.com/ark', consoleLabel: '火山方舟控制台' },
  'ernie-qianfan': { category: 'console-only', officialHosts: ['qianfan.baidubce.com'], consoleUrl: 'https://console.bce.baidu.com/qianfan/overview', consoleLabel: '百度千帆控制台' },
  'ernie-qianfan-anthropic': { category: 'console-only', officialHosts: ['qianfan.baidubce.com'], consoleUrl: 'https://console.bce.baidu.com/qianfan/overview', consoleLabel: '百度千帆控制台' },
  'qianfan-coding': { category: 'console-only', officialHosts: ['qianfan.baidubce.com'], consoleUrl: 'https://console.bce.baidu.com/qianfan/overview', consoleLabel: '百度千帆控制台' },
  'qianfan-coding-anthropic': { category: 'console-only', officialHosts: ['qianfan.baidubce.com'], consoleUrl: 'https://console.bce.baidu.com/qianfan/overview', consoleLabel: '百度千帆控制台' },
  'qianfan-tokenplan': { category: 'console-only', officialHosts: ['qianfan.baidubce.com'], consoleUrl: 'https://console.bce.baidu.com/qianfan/overview', consoleLabel: '百度千帆控制台' },
  'qianfan-tokenplan-anthropic': { category: 'console-only', officialHosts: ['qianfan.baidubce.com'], consoleUrl: 'https://console.bce.baidu.com/qianfan/overview', consoleLabel: '百度千帆控制台' },
  hunyuan: { category: 'console-only', officialHosts: ['api.hunyuan.cloud.tencent.com'], consoleUrl: 'https://console.cloud.tencent.com/hunyuan', consoleLabel: '腾讯云混元控制台' },
  'hunyuan-anthropic': { category: 'console-only', officialHosts: ['api.hunyuan.cloud.tencent.com'], consoleUrl: 'https://console.cloud.tencent.com/hunyuan', consoleLabel: '腾讯云混元控制台' },
  'tencent-tokenhub-coding': { category: 'console-only', officialHosts: ['api.lkeap.cloud.tencent.com'], consoleUrl: 'https://console.cloud.tencent.com/hunyuan', consoleLabel: '腾讯云混元控制台' },
  'tencent-tokenhub-coding-anthropic': { category: 'console-only', officialHosts: ['api.lkeap.cloud.tencent.com'], consoleUrl: 'https://console.cloud.tencent.com/hunyuan', consoleLabel: '腾讯云混元控制台' },
  'mimo-tokenplan': { category: 'console-only', officialHosts: ['token-plan-cn.xiaomimimo.com'], consoleUrl: 'https://platform.xiaomimimo.com/', consoleLabel: '小米 MiMo 控制台' },
  'mimo-tokenplan-anthropic': { category: 'console-only', officialHosts: ['token-plan-cn.xiaomimimo.com'], consoleUrl: 'https://platform.xiaomimimo.com/', consoleLabel: '小米 MiMo 控制台' },
  'mimo-payg': { category: 'console-only', officialHosts: ['api.xiaomimimo.com'], consoleUrl: 'https://platform.xiaomimimo.com/', consoleLabel: '小米 MiMo 控制台' },
  'mimo-payg-anthropic': { category: 'console-only', officialHosts: ['api.xiaomimimo.com'], consoleUrl: 'https://platform.xiaomimimo.com/', consoleLabel: '小米 MiMo 控制台' },
  '302ai': { category: 'console-only', officialHosts: ['api.302.ai'], consoleUrl: 'https://302.ai/', consoleLabel: '302.AI 控制台' },
  '302ai-anthropic': { category: 'console-only', officialHosts: ['api.302.ai'], consoleUrl: 'https://302.ai/', consoleLabel: '302.AI 控制台' },
  gemini: { category: 'console-only', officialHosts: ['generativelanguage.googleapis.com'], consoleUrl: 'https://aistudio.google.com/spend', consoleLabel: 'Google AI Studio 控制台' },
  'gemini-native': { category: 'console-only', officialHosts: ['generativelanguage.googleapis.com'], consoleUrl: 'https://aistudio.google.com/spend', consoleLabel: 'Google AI Studio 控制台' },
  'xai-grok': { category: 'console-only', officialHosts: ['api.x.ai'], consoleUrl: 'https://console.x.ai/', consoleLabel: 'xAI 控制台' },
  groq: { category: 'console-only', officialHosts: ['api.groq.com'], consoleUrl: 'https://console.groq.com/settings/billing', consoleLabel: 'Groq 控制台' },
  mistral: { category: 'console-only', officialHosts: ['api.mistral.ai'], consoleUrl: 'https://console.mistral.ai/billing/', consoleLabel: 'Mistral 控制台' },
  perplexity: { category: 'console-only', officialHosts: ['api.perplexity.ai'], consoleUrl: 'https://www.perplexity.ai/settings/api', consoleLabel: 'Perplexity 控制台' },
  together: { category: 'console-only', officialHosts: ['api.together.ai', 'api.together.xyz'], consoleUrl: 'https://api.together.ai/settings/billing', consoleLabel: 'Together AI 控制台' },
  fireworks: { category: 'console-only', officialHosts: ['api.fireworks.ai'], consoleUrl: 'https://fireworks.ai/account/billing', consoleLabel: 'Fireworks AI 控制台' },
  'fireworks-anthropic': { category: 'console-only', officialHosts: ['api.fireworks.ai'], consoleUrl: 'https://fireworks.ai/account/billing', consoleLabel: 'Fireworks AI 控制台' },
  cerebras: { category: 'console-only', officialHosts: ['api.cerebras.ai'], consoleUrl: 'https://cloud.cerebras.ai/', consoleLabel: 'Cerebras 控制台' },
  deepinfra: { category: 'console-only', officialHosts: ['api.deepinfra.com'], consoleUrl: 'https://deepinfra.com/dash/usage', consoleLabel: 'DeepInfra 控制台' },
  'nvidia-nim': { category: 'console-only', officialHosts: ['integrate.api.nvidia.com'], consoleUrl: 'https://build.nvidia.com/', consoleLabel: 'NVIDIA Build 控制台' },
  cohere: { category: 'console-only', officialHosts: ['api.cohere.ai', 'api.cohere.com'], consoleUrl: 'https://dashboard.cohere.com/billing', consoleLabel: 'Cohere 控制台' },
});

// 建立 host -> presetId[] 反查索引（保持 BUILTIN_PROVIDERS 声明顺序，供步骤 ④ 官方域反查使用）
const OFFICIAL_HOST_TO_PRESETS = (() => {
  const map = new Map();
  for (const p of BUILTIN_PROVIDERS) {
    const meta = PROVIDER_QUOTA_META[p.id];
    if (!meta || !Array.isArray(meta.officialHosts)) continue;
    for (const h of meta.officialHosts) {
      const key = h.toLowerCase();
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(p);
    }
  }
  return map;
})();

// 明确没有额度接口的 host（保留既有文案口径，供 noEndpointNote 区分第②类与第③类）
const NO_QUOTA_HOSTS = ['xiaomimimo', 'aliyuncs', 'dashscope', 'volces', 'tencentcloud', 'hunyuan', 'lkeap.cloud.tencent.com', 'baidubce', 'qianfan'];
export const NO_ENDPOINT_KNOWN_HOSTS = ['anthropic.com', ...NO_QUOTA_HOSTS];
export const NO_ENDPOINT_KNOWN_NOTE = '该 provider 有额度接口，本期尚未接入，请去官网查看';

export function noEndpointNote(provider) {
  const host = safeURL(provider?.baseURL)?.hostname.toLowerCase() || '';
  return NO_ENDPOINT_KNOWN_HOSTS.some((h) => host.includes(h))
    ? NO_ENDPOINT_KNOWN_NOTE
    : reasonNote('no-endpoint');
}

export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !v.trim()) return null;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : null;
}

const arr = (v) => (Array.isArray(v) ? v : []);

export function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e11 ? v : Math.round(v * 1000);
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function windowLabel(w, fallback = '额度') {
  const n = typeof w === 'number' ? w : null;
  if (n !== null && Number.isFinite(n) && n > 0) {
    if (n % 604800 === 0) return n === 604800 ? '周' : `${n / 604800} 周`;
    if (n % 86400 === 0) return n === 86400 ? '日' : `${n / 86400} 天`;
    if (n % 3600 === 0) return `${n / 3600} 小时`;
    return `${n} 秒`;
  }
  const s = String(w || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'weekly' || s === 'week' || s === '7d') return '周';
  if (s === 'daily' || s === 'day' || s === '1d') return '日';
  if (s === 'monthly' || s === 'month' || s === '30d') return '月';
  if (s === 'rolling' || s === 'session') return '滚动窗口';
  const hour = s.match(/^(\d+)\s*h(ours?)?$/);
  if (hour) return `${Number(hour[1])} 小时`;
  return String(w);
}

const v1 = (base, path) => (/\/v1$/.test(base) ? `${base}/${path}` : `${base}/v1/${path}`);

function safeURL(baseURL) {
  if (typeof baseURL !== 'string' || !baseURL.trim()) return null;
  try {
    const u = new URL(baseURL.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u : null;
  } catch { return null; }
}

export function sameQuotaURL(a, b) {
  const norm = (s) => {
    const t = String(s ?? '').trim();
    try { return new URL(t).href; } catch { return t; }
  };
  return norm(a) === norm(b);
}

export function sameHostURL(a, b) {
  const host = (s) => { try { return new URL(String(s ?? '').trim()).host; } catch { return null; } };
  const ha = host(a);
  return !!ha && ha === host(b);
}

// ── 自定义额度端点（手填通道） ────────────────────────────────────────────────
export const QUOTA_URL_MAX = 2048;
export const QUOTA_PATH_MAX = 200;
const QUOTA_URL_ERR = '额度查询接口必须是 http(s) 地址';
const QUOTA_PATH_ERR = `取值路径非法（上限 ${QUOTA_PATH_MAX} 字符，不含 __proto__ / constructor / prototype）`;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function validPathSegment(seg) {
  const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(seg);
  if (!m) return false;
  const name = m[1];
  if (!name && !m[2]) return false;
  return !FORBIDDEN_SEGMENTS.has(name);
}

export function quotaPathError(path) {
  if (path.length > QUOTA_PATH_MAX) return QUOTA_PATH_ERR;
  if (path && !path.split('.').every(validPathSegment)) return QUOTA_PATH_ERR;
  return null;
}

export function checkQuotaConfig(raw) {
  const urlIn = typeof raw?.quotaURL === 'string' ? raw.quotaURL.trim() : '';
  if (!urlIn) return { error: QUOTA_URL_ERR };
  if (urlIn.length > QUOTA_URL_MAX) return { error: `额度查询接口地址过长（上限 ${QUOTA_URL_MAX} 字符）` };
  let u;
  try { u = new URL(urlIn); } catch { return { error: QUOTA_URL_ERR }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: QUOTA_URL_ERR };
  const path = typeof raw?.quotaPath === 'string' ? raw.quotaPath.trim() : '';
  const pErr = quotaPathError(path);
  if (pErr) return { error: pErr };
  return {
    url: urlIn,
    path,
    auth: raw?.quotaAuth === 'raw' || raw?.quotaAuth === 'none' ? raw.quotaAuth : 'bearer',
    currency: raw?.quotaCurrency === 'CNY' || raw?.quotaCurrency === 'USD' ? raw.quotaCurrency : null,
  };
}

export function readByPath(obj, path) {
  const p = typeof path === 'string' ? path.trim() : '';
  if (!p) return obj;
  let cur = obj;
  for (const seg of p.split('.')) {
    const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(seg);
    if (!m) return undefined;
    const name = m[1];
    if (name) {
      if (FORBIDDEN_SEGMENTS.has(name)) return undefined;
      if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, name)) return undefined;
      cur = cur[name];
    }
    for (const idx of m[2].matchAll(/\[(\d+)\]/g)) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(idx[1])];
    }
  }
  return cur;
}

export function customHost(candidate) {
  try { return new URL(arr(candidate?.urls)[0]).host; } catch { return ''; }
}

export function customNote(reason, candidate) {
  const host = customHost(candidate);
  if (reason === 'auth') return `自定义额度接口拒绝了当前密钥（HTTP 401/403）：${host}`;
  if (reason === 'network') return `自定义额度接口请求失败（网络不可达或超时）：${host}`;
  if (reason === 'blocked') return `自定义额度接口指向内网地址，已拒绝查询（SSRF 防护）：${host}`;
  const path = candidate?.path || '';
  return `自定义额度接口未返回可读的余额：${host}`
    + (path ? `（请求失败，或响应中没有「${path}」）` : '（请求失败，或响应不是可读的数字）');
}

export function pathHintsFor(body, { depth = 3, max = 60 } = {}) {
  const out = [];
  const walk = (node, prefix, d) => {
    if (out.length >= max || d > depth || node === null || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (out.length >= max) return;
      if (!k || k.length > 40 || FORBIDDEN_SEGMENTS.has(k)) continue;
      const p = prefix ? `${prefix}.${k}` : k;
      if (p.length > 80) continue;
      out.push(p);
      if (v !== null && typeof v === 'object') walk(v, p, d + 1);
    }
  };
  walk(body, '', 1);
  return out;
}

export function customCandidateOf(provider) {
  const url = typeof provider?.quotaURL === 'string' ? provider.quotaURL.trim() : '';
  if (!url) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return {
    vendor: 'custom',
    auth: provider?.quotaAuth === 'raw' || provider?.quotaAuth === 'none' ? provider.quotaAuth : 'bearer',
    urls: [url],
    path: typeof provider?.quotaPath === 'string' ? provider.quotaPath.trim() : '',
    currency: provider?.quotaCurrency === 'CNY' || provider?.quotaCurrency === 'USD' ? provider.quotaCurrency : null,
  };
}

function parseCustomQuota(body, candidate) {
  const v = num(readByPath(body, candidate?.path));
  if (v === null) return null;
  return { kind: 'amount', currency: candidate?.currency ?? null, items: [item({ label: '余额', direction: 'left', value: v })] };
}

function pickBestPresetFromList(list, type, pathname) {
  if (!Array.isArray(list) || !list.length) return null;
  const normPath = String(pathname || '/').replace(/\/+$/, '') || '/';
  const pool = type ? list.filter((p) => p.type === type) : list;
  const candidates = pool.length ? pool : list;
  let best = candidates[0];
  let bestScore = -1;
  for (const p of candidates) {
    let pPath = '/';
    try { pPath = new URL(p.baseURL).pathname.replace(/\/+$/, '') || '/'; } catch {}
    let score = -1;
    if (pPath !== '/' && (normPath === pPath || normPath.startsWith(`${pPath}/`))) {
      score = pPath.length;
    }
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

/**
 * r353 单一分类纯函数（供 provider-quota 与 custom-providers 共用），严格遵循 5 步优先级：
 *   ① 非空合法 quotaURL → 'custom'（仅填 quotaKey 不归 custom）
 *   ② 本地模型（ollama-local / lmstudio-local / providerKind:'ollama' 或命中本地模型回环端口）且回环无 userinfo → 'local'（改指非回环归 'relay'）
 *   ③ 内置 ID 命中 PROVIDER_QUOTA_META：严格验 https: + 默认端口 + 无 userinfo + officialHosts → 按元数据归 'live' 或 'console-only'（否则归 'relay'）
 *   ④ 自定义 ID 或无 ID：严格验 https: + 默认端口 + 无 userinfo 后按 host 反查官方表（自定义非空 ID 填 api.openai.com 跳过本机 Codex，归 'console-only'）
 *   ⑤ 其余全部归 'relay'（绝不向官方域发反代密钥，绝不触发本机 Codex）
 */
export function classifyProviderQuota(provider) {
  if (!provider || typeof provider !== 'object') {
    return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
  }

  // ① 自定义额度地址独占
  if (customCandidateOf(provider)) {
    return { category: 'custom', presetId: null, consoleUrl: null, consoleLabel: null };
  }

  const u = safeURL(provider.baseURL);
  if (!u) {
    return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
  }

  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const hasUserInfo = Boolean(u.username || u.password);
  const isLoopback = LOOPBACK_HOSTS.has(host) && !hasUserInfo;
  const isStrictOfficialHttps = u.protocol === 'https:' && u.port === '' && !hasUserInfo;
  const rawId = typeof provider.id === 'string' && provider.id.trim() ? provider.id.trim() : '';

  // ② 独立 'local' 分支
  if (provider.providerKind === 'ollama') {
    if (isLoopback) {
      return { category: 'local', presetId: 'ollama-local', consoleUrl: null, consoleLabel: null };
    }
    return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
  }
  if (rawId && LOCAL_MODEL_PRESETS.includes(rawId)) {
    if (isLoopback) {
      return { category: 'local', presetId: rawId, consoleUrl: null, consoleLabel: null };
    }
    // 本地模型预设被改指远程非回环或带 userinfo → 落入 relay
    return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
  }
  if (isLoopback) {
    const localMatched = matchPresetByBaseURL(provider.baseURL, { type: provider.type });
    if (localMatched.matched && LOCAL_MODEL_PRESETS.includes(localMatched.preset.id)) {
      return { category: 'local', presetId: localMatched.preset.id, consoleUrl: null, consoleLabel: null };
    }
    return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
  }

  // ③ 内置 ID 严格主机核验分支
  if (rawId && Object.hasOwn(PROVIDER_QUOTA_META, rawId)) {
    const meta = PROVIDER_QUOTA_META[rawId];
    if (isStrictOfficialHttps && meta.officialHosts.includes(host)) {
      if ((rawId === 'kimi-code' || rawId === 'kimi-code-anthropic') && !u.pathname.includes('/coding')) {
        return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
      }
      return {
        category: meta.category,
        presetId: rawId,
        consoleUrl: meta.consoleUrl || null,
        consoleLabel: meta.consoleLabel || null,
      };
    }
    // 内置 ID 改指非官方域、非默认端口、明文 http 或带 userinfo → 统一归 relay
    return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
  }

  // ④ 自定义 ID（或无 ID 纯函数调用）官方域反查分支
  if (isStrictOfficialHttps) {
    const presetsForHost = OFFICIAL_HOST_TO_PRESETS.get(host);
    if (presetsForHost && presetsForHost.length > 0) {
      const picked = pickBestPresetFromList(presetsForHost, provider.type, u.pathname);
      if (picked) {
        const meta = PROVIDER_QUOTA_META[picked.id];
        if ((picked.id === 'kimi-code' || picked.id === 'kimi-code-anthropic') && !u.pathname.includes('/coding')) {
          return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
        }
        // 显式边界：自定义非空 ID 填 api.openai.com 时跳过本机 Codex RPC，归为 'console-only'
        if (picked.id === 'openai' && rawId && rawId !== 'openai') {
          return {
            category: 'console-only',
            presetId: 'openai',
            consoleUrl: meta.consoleUrl || null,
            consoleLabel: meta.consoleLabel || null,
          };
        }
        return {
          category: meta.category,
          presetId: picked.id,
          consoleUrl: meta.consoleUrl || null,
          consoleLabel: meta.consoleLabel || null,
        };
      }
    }
  }

  // ⑤ 其余全部归 relay
  return { category: 'relay', presetId: null, consoleUrl: null, consoleLabel: null };
}

/**
 * provider 配置 → 候选端点列表（按探测顺序）。
 * 所有内置官方探针均已由 classifyProviderQuota 强制核验 https: + 默认端口 + 无 userinfo + officialHosts。
 */
export function pickCandidates(provider) {
  const custom = customCandidateOf(provider);
  if (custom) return [custom];
  const u = safeURL(provider?.baseURL);
  if (!u) return [];

  const cls = classifyProviderQuota(provider);
  if (cls.category === 'local' || cls.category === 'console-only') return [];

  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  const base = provider.baseURL.trim().replace(/\/+$/, '');
  const origin = u.origin;

  if (cls.category === 'live' && cls.presetId) {
    const pid = cls.presetId;
    if (pid === 'kimi-code' || pid === 'kimi-code-anthropic') {
      return [{ vendor: 'kimi-coding', auth: 'bearer', urls: [v1(base, 'usages')] }];
    }
    if (pid === 'moonshot' || pid === 'moonshot-anthropic') {
      return [{ vendor: 'moonshot', auth: 'bearer', urls: [`${origin}/v1/users/me/balance`], currency: 'CNY' }];
    }
    if (pid === 'moonshot-intl' || pid === 'moonshot-intl-anthropic') {
      return [{ vendor: 'moonshot', auth: 'bearer', urls: [`${origin}/v1/users/me/balance`], currency: 'USD' }];
    }
    if (pid === 'deepseek-official' || pid === 'deepseek-anthropic') {
      return [{ vendor: 'deepseek', auth: 'bearer', urls: ['https://api.deepseek.com/user/balance'] }];
    }
    if (ZHIPU_CN_PRESETS.includes(pid)) {
      return [
        { vendor: 'zhipu', auth: 'raw', urls: [`${origin}/api/monitor/usage/quota/limit`], accumulate: true },
        { vendor: 'zhipu-cn-balance', auth: 'raw', urls: [ZHIPU_BALANCE_URL], currency: 'CNY' },
      ];
    }
    if (ZAI_PRESETS.includes(pid)) {
      return [{ vendor: 'zhipu', auth: 'raw', urls: [`${origin}/api/monitor/usage/quota/limit`] }];
    }
    if (pid === 'openai') {
      return [{ vendor: 'codex', auth: 'none', urls: [] }];
    }
    if (pid.startsWith('minimax')) {
      return [{ vendor: 'minimax', auth: 'bearer', urls: [`${origin}/v1/token_plan/remains`] }];
    }
    if (pid === 'siliconflow') {
      return [{ vendor: 'siliconflow', auth: 'bearer', urls: [`${base}/user/info`] }];
    }
    if (pid === 'openrouter' || pid === 'openrouter-anthropic') {
      if (String(provider?.quotaKey || '').trim()) {
        return [{ vendor: 'openrouter-credits', auth: 'bearer', urls: ['https://openrouter.ai/api/v1/credits'], currency: 'USD' }];
      }
      return [{ vendor: 'openrouter', auth: 'bearer', urls: ['https://openrouter.ai/api/v1/key'], currency: 'USD' }];
    }
    if (pid === 'stepfun' || pid === 'stepfun-anthropic') {
      return [{ vendor: 'stepfun', auth: 'bearer', urls: ['https://api.stepfun.com/v1/accounts'], currency: 'CNY' }];
    }
    if (pid === 'poe') {
      return [{ vendor: 'poe', auth: 'bearer', urls: ['https://api.poe.com/usage/current_balance'], currency: null }];
    }
    if (pid === 'hyperbolic') {
      return [{ vendor: 'hyperbolic', auth: 'bearer', urls: [`${origin}/v2/customer/balance`], currency: 'USD' }];
    }
    if (pid === 'aihubmix' || pid === 'aihubmix-anthropic') {
      const oneapiFallback = {
        vendor: 'oneapi',
        auth: 'bearer',
        urls: ['https://aihubmix.com/v1/dashboard/billing/subscription', 'https://aihubmix.com/v1/dashboard/billing/usage'],
        keySource: 'apiKey',
      };
      if (String(provider?.quotaKey || '').trim()) {
        return [
          {
            vendor: 'aihubmix-self',
            auth: 'raw',
            urls: ['https://aihubmix.com/api/user/self'],
            currency: 'USD',
            stopOnAuthError: true,
            keySource: 'quotaKey',
          },
          oneapiFallback,
        ];
      }
      return [oneapiFallback];
    }
    if (pid === 'dmxapi') {
      return [{
        vendor: 'oneapi',
        auth: 'bearer',
        urls: [`${base}/dashboard/billing/subscription`, `${base}/dashboard/billing/usage`],
      }];
    }
    if (pid === 'yunwu') {
      return [
        { vendor: 'yunwu', auth: 'bearer', urls: ['https://yunwu.ai/api/usage/token/'], currency: 'USD' },
        { vendor: 'oneapi', auth: 'bearer', urls: ['https://yunwu.ai/v1/dashboard/billing/subscription', 'https://yunwu.ai/v1/dashboard/billing/usage'] },
      ];
    }
  }

  // relay 分支：仅保留既有 opencode.ai 兼容与通用同源 One-API 兜底，绝不向官方域发反代密钥
  if (host === 'opencode.ai' && u.protocol === 'https:' && u.port === '' && !u.username && !u.password) {
    return [{ vendor: 'opencode', auth: 'bearer', urls: [v1(base, 'usage')] }];
  }
  if (host === 'api.kimi.com' && !u.pathname.includes('/coding')) return [];
  if (NO_QUOTA_HOSTS.some((h) => host.includes(h))) return [];
  if (provider?.type === 'openai') {
    return [{
      vendor: 'oneapi',
      auth: 'bearer',
      urls: [`${base}/dashboard/billing/subscription`, `${base}/dashboard/billing/usage`],
    }];
  }
  return [];
}

export function authHeaders(auth, apiKey) {
  if (auth === 'none') return {};
  if (!apiKey) return {};
  return { Authorization: auth === 'raw' ? String(apiKey) : `Bearer ${apiKey}` };
}

const item = (o) => {
  const it = { label: o.label, direction: o.direction };
  if (typeof o.percent === 'number') it.percent = Math.round(o.percent * 10) / 10;
  if (typeof o.value === 'number') it.value = o.value;
  if (typeof o.max === 'number') it.max = o.max;
  it.resetAt = o.resetAt ?? null;
  it.unlimited = !!o.unlimited;
  if (o.limitKind) it.limitKind = o.limitKind;
  if (o.skipLowAlert === true) it.skipLowAlert = true;
  return it;
};

// ── 各家解析（全部返回 {kind, currency, items} 或 null；null = 静默降级） ────────

function parseKimiCoding(j) {
  const items = [];
  const remaining = num(j?.usage?.remaining);
  const limit = num(j?.usage?.limit);
  if (remaining !== null) items.push(item({ label: '额度', direction: 'left', value: remaining, max: limit ?? undefined }));
  for (const l of arr(j?.limits)) {
    const d = (l && typeof l.detail === 'object' && l.detail) || l || {};
    const left = num(d.remaining);
    if (left === null) continue;
    items.push(item({
      label: windowLabel(l?.window), direction: 'left',
      value: left, max: num(d.limit) ?? undefined, resetAt: toMs(d.resets_at ?? d.resetsAt),
    }));
  }
  return items.length ? { kind: 'amount', currency: null, items } : null;
}

function parseMoonshot(j, currency) {
  const v = num(j?.data?.available_balance);
  if (v === null) return null;
  return { kind: 'amount', currency: currency || null, items: [item({ label: '余额', direction: 'left', value: v })] };
}

function parseDeepseek(j) {
  for (const b of arr(j?.balance_infos)) {
    const v = num(b?.total_balance);
    if (v === null) continue;
    const cur = b?.currency === 'USD' ? 'USD' : b?.currency === 'CNY' ? 'CNY' : null;
    return { kind: 'amount', currency: cur, items: [item({ label: '余额', direction: 'left', value: v })] };
  }
  return null;
}

function zhipuLabel(l) {
  if (l?.type === 'TIME_LIMIT') return '月';
  const unit = num(l?.unit);
  const n = num(l?.number);
  if (unit === 3 && n !== null) return `${n} 小时`;
  if (unit === 6 && n !== null) return n === 1 ? '周' : `${n} 周`;
  return '额度';
}

function parseZhipu(j) {
  const code = num(j?.code);
  if (code !== null && code !== 200 && code !== 0) return null;
  const items = [];
  for (const l of arr(j?.data?.limits)) {
    const p = num(l?.percentage);
    if (p === null) continue;
    items.push(item({ label: zhipuLabel(l), direction: 'used', percent: p, resetAt: toMs(l?.reset_time ?? l?.resetTime) }));
  }
  return items.length ? { kind: 'percent', currency: null, items } : null;
}

function parseZhipuCnBalance(j, currency) {
  const code = num(j?.code);
  if (code !== null && code !== 200 && code !== 0) return null;
  const d = j?.data;
  if (!d || typeof d !== 'object') return null;
  const available = num(d.availableBalance);
  if (available === null) return null;
  return {
    kind: 'amount', currency: currency || 'CNY',
    items: [item({ label: '余额', direction: 'left', value: available })],
  };
}

function parseMinimax(j) {
  const st = num(j?.base_resp?.status_code);
  if (st !== null && st !== 0) return null;
  const m = arr(j?.model_remains)[0];
  if (!m) return null;
  const items = [];
  const fiveLeft = num(m.current_interval_remaining_percent);
  const fiveUsed = fiveLeft === null ? num(m.current_interval_used_percent) : null;
  if (fiveLeft !== null) {
    items.push(item({ label: '5 小时', direction: 'left', percent: fiveLeft, resetAt: toMs(m.interval_reset_time ?? m.next_reset_time) }));
  } else if (fiveUsed !== null) {
    items.push(item({ label: '5 小时', direction: 'used', percent: fiveUsed, resetAt: toMs(m.interval_reset_time ?? m.next_reset_time) }));
  }
  const weekLeft = num(m.current_weekly_remaining_percent);
  const weekUsed = weekLeft === null ? num(m.current_weekly_used_percent) : null;
  if (weekLeft !== null) {
    items.push(item({ label: '周', direction: 'left', percent: weekLeft, resetAt: toMs(m.weekly_reset_time) }));
  } else if (weekUsed !== null) {
    items.push(item({ label: '周', direction: 'used', percent: weekUsed, resetAt: toMs(m.weekly_reset_time) }));
  }
  return items.length ? { kind: 'percent', currency: null, items } : null;
}

function parseOpencode(j) {
  const u = j?.usage;
  if (!u || typeof u !== 'object') return null;
  const items = [];
  for (const [key, label] of [['rolling', '滚动窗口'], ['weekly', '周'], ['monthly', '月']]) {
    const p = num(u[key]?.percent);
    if (p === null) continue;
    items.push(item({ label, direction: 'used', percent: p, resetAt: toMs(u[key]?.resetsAt) }));
  }
  return items.length ? { kind: 'percent', currency: null, items } : null;
}

function parseSiliconflow(j) {
  const v = num(j?.data?.balance);
  if (v === null) return null;
  return { kind: 'amount', currency: null, items: [item({ label: '余额', direction: 'left', value: v })] };
}

function parseOpenrouter(j, currency) {
  const d = j?.data;
  if (!d || typeof d !== 'object') return null;
  const has = (k) => Object.prototype.hasOwnProperty.call(d, k);
  if (has('limit') && has('limit_remaining') && d.limit === null && d.limit_remaining === null) {
    return { kind: 'amount', currency, items: [item({ label: '额度', direction: 'left', unlimited: true, limitKind: 'none' })] };
  }
  const left = num(d.limit_remaining);
  if (left === null) return null;
  const max = num(d.limit);
  const label = d.limit_reset == null ? '累计（终身）' : windowLabel(d.limit_reset, '额度');
  return {
    kind: 'amount', currency,
    items: [item({ label, direction: 'left', value: left, max: max ?? undefined, limitKind: 'set' })],
  };
}

function parseOpenrouterCredits(j, currency) {
  const total = num(j?.data?.total_credits);
  const used = num(j?.data?.total_usage);
  if (total === null || used === null) return null;
  return {
    kind: 'amount', currency,
    items: [item({ label: '余额', direction: 'left', value: Math.round((total - used) * 100) / 100 })],
  };
}

// r353 StepFun: GET /v1/accounts -> { object: "account", type: "prepaid"|"postpaid", balance }
// postpaid 账户 0 或负余额合法透出且跳过金额低额度红点告警
function parseStepfun(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const bal = num(j.balance);
  if (bal === null) return null;
  const isPostpaid = j.type === 'postpaid';
  return {
    kind: 'amount',
    currency: 'CNY',
    items: [item({
      label: isPostpaid ? '后付费余额' : '余额',
      direction: 'left',
      value: Math.round(bal * 100) / 100,
      ...(isPostpaid ? { skipLowAlert: true } : {}),
    })],
  };
}

// r353 Poe: GET /usage/current_balance -> { current_point_balance: int }
// 无币种积分跳过金额低额度红点告警
function parsePoe(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const pts = num(j.current_point_balance);
  if (pts === null) return null;
  return {
    kind: 'amount',
    currency: null,
    items: [item({ label: '积分', direction: 'left', value: pts, skipLowAlert: true })],
  };
}

// r353 Hyperbolic: GET /v2/customer/balance -> { balanceCents: number }
function parseHyperbolic(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const cents = num(j.balanceCents);
  if (cents === null) return null;
  return {
    kind: 'amount',
    currency: 'USD',
    items: [item({ label: '余额', direction: 'left', value: Math.round(cents) / 100 })],
  };
}

// r353 AiHubMix: GET /api/user/self (裸 ManageKey) -> { success: true, data: { quota, used_quota } }
function parseAihubmixSelf(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (j.success === false) return null;
  const quota = num(j.data?.quota);
  if (quota === null) return null;
  return {
    kind: 'amount',
    currency: 'USD',
    items: [item({ label: '余额', direction: 'left', value: Math.round((quota / 500000) * 100) / 100 })],
  };
}

// r353 Yunwu: GET /api/usage/token/ (带尾斜杠) -> { code: true, data: { total_granted, total_used, total_available, unlimited_quota, expires_at } }
function parseYunwu(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (j.code === false) return null;
  const d = j.data;
  if (!d || typeof d !== 'object') return null;
  const resetAt = toMs(d.expires_at);
  if (d.unlimited_quota === true) {
    const usedRaw = num(d.total_used);
    const usedUsd = usedRaw !== null ? Math.round((usedRaw / 500000) * 100) / 100 : undefined;
    return {
      kind: 'amount',
      currency: 'USD',
      items: [item({
        label: usedUsd !== undefined ? `已用 $${usedUsd.toFixed(2)} · 额度` : '额度',
        direction: 'left',
        unlimited: true,
        skipLowAlert: true,
        resetAt,
      })],
    };
  }
  const avail = num(d.total_available);
  if (avail === null) return null;
  const granted = num(d.total_granted);
  const availUsd = Math.round((avail / 500000) * 100) / 100;
  const maxUsd = granted !== null && granted > 0 ? Math.round((granted / 500000) * 100) / 100 : undefined;
  return {
    kind: 'amount',
    currency: 'USD',
    items: [item({ label: '余额', direction: 'left', value: availUsd, max: maxUsd, resetAt })],
  };
}

function parseOneAPI([sub, used]) {
  const hard = num(sub?.hard_limit_usd);
  if (hard === null) return null;
  if (hard >= UNLIMITED) {
    return { kind: 'amount', currency: null, items: [item({ label: '额度', direction: 'left', unlimited: true })] };
  }
  const total = num(used?.total_usage);
  if (total === null) return null;
  const left = hard - total / 100;
  return { kind: 'amount', currency: null, items: [item({ label: '额度', direction: 'left', value: Math.round(left * 100) / 100, max: hard })] };
}

export function parseQuota(candidate, bodies) {
  const b = arr(bodies);
  switch (candidate?.vendor) {
    case 'kimi-coding': return parseKimiCoding(b[0]);
    case 'moonshot': return parseMoonshot(b[0], candidate.currency);
    case 'deepseek': return parseDeepseek(b[0]);
    case 'zhipu': return parseZhipu(b[0]);
    case 'zhipu-cn-balance': return parseZhipuCnBalance(b[0], candidate.currency);
    case 'minimax': return parseMinimax(b[0]);
    case 'opencode': return parseOpencode(b[0]);
    case 'siliconflow': return parseSiliconflow(b[0]);
    case 'openrouter': return parseOpenrouter(b[0], candidate.currency || 'USD');
    case 'openrouter-credits': return parseOpenrouterCredits(b[0], candidate.currency || 'USD');
    case 'stepfun': return parseStepfun(b[0]);
    case 'poe': return parsePoe(b[0]);
    case 'hyperbolic': return parseHyperbolic(b[0]);
    case 'aihubmix-self': return parseAihubmixSelf(b[0]);
    case 'yunwu': return parseYunwu(b[0]);
    case 'oneapi': return parseOneAPI(b);
    case 'custom': return parseCustomQuota(b[0], candidate);
    default: return null;
  }
}

export const CODEX_ANNOTATION = '本机 codex 登录的 ChatGPT/Codex 账户额度，与当前 API key 无绑定';

export const CODEX_NOTES = {
  'no-binary': '本机未找到 codex（ChatGPT 应用），无法读取 OpenAI 额度，请去官网查看',
  'not-logged-in': '本机 codex 未登录 ChatGPT 账户，无法读取额度，请去官网查看',
  failed: 'codex 额度查询失败（超时或返回异常），请稍后重试',
};

export function projectCodexRateLimits(result) {
  const multi = result?.rateLimitsByLimitId;
  const buckets = (multi && typeof multi === 'object' && Object.keys(multi).length)
    ? Object.values(multi)
    : (result?.rateLimits && typeof result.rateLimits === 'object' ? [result.rateLimits] : []);
  const items = [];
  for (const b of buckets) {
    if (!b || typeof b !== 'object') continue;
    const name = typeof b.limitName === 'string' ? b.limitName.trim() : '';
    for (const w of [b.primary, b.secondary]) {
      const used = num(w?.usedPercent);
      if (used === null) continue;
      const mins = num(w?.windowDurationMins);
      const win = mins !== null && mins > 0 ? windowLabel(mins * 60, '额度') : '额度';
      items.push(item({
        label: name ? `${win} · ${name}` : win,
        direction: 'used', percent: used, resetAt: toMs(w?.resetsAt),
      }));
    }
  }
  return items.length ? { kind: 'percent', currency: null, items } : null;
}

export async function probeCodexQuota(read, locate) {
  const bin = locate();
  if (!bin) return { ok: false, reason: 'no-endpoint', note: CODEX_NOTES['no-binary'] };
  let r = null;
  try { r = await read(bin); } catch { r = null; }
  if (!r?.ok) {
    const code = r?.code === 'not-logged-in' ? 'not-logged-in' : 'failed';
    return { ok: false, reason: code === 'not-logged-in' ? 'auth' : 'network', note: CODEX_NOTES[code] };
  }
  const parsed = projectCodexRateLimits(r.result);
  if (!parsed) return { ok: false, reason: 'network', note: CODEX_NOTES.failed };
  return { ok: true, endpoint: 'codex', annotation: CODEX_ANNOTATION, ...parsed };
}

const REASON_RANK = { 'no-endpoint': 0, network: 1, auth: 2 };

export async function probeQuota(candidates, fetcher) {
  const list = arr(candidates);
  let reason = 'no-endpoint';
  let winner = null;
  const note = (r) => { if (REASON_RANK[r] > REASON_RANK[reason]) reason = r; };
  for (const c of list) {
    const bodies = [];
    let failed = false;
    let authStopped = false;
    for (const url of arr(c.urls)) {
      let r;
      try { r = await fetcher(url, c); } catch { note('network'); failed = true; break; }
      if (r?.status === 401 || r?.status === 403) {
        note('auth');
        failed = true;
        if (c.stopOnAuthError) authStopped = true;
        break;
      }
      if (r?.status !== 200) { failed = true; break; }
      bodies.push(r.body);
    }
    if (authStopped) return { ok: false, reason: 'auth' };
    if (failed) continue;
    const parsed = parseQuota(c, bodies);
    if (!parsed) continue;
    if (winner) {
      winner.items.push(...parsed.items);
      if (winner.currency == null) winner.currency = parsed.currency ?? null;
      continue;
    }
    winner = { ok: true, endpoint: c.vendor, kind: parsed.kind, currency: parsed.currency, items: parsed.items };
    if (!c.accumulate) break;
  }
  return winner || { ok: false, reason };
}

export const DEFAULT_THRESHOLDS = { usedPercent: 90, leftPercent: 10, cny: 10, usd: 2 };

export function normalizeThresholds(raw) {
  const t = { ...DEFAULT_THRESHOLDS };
  if (!raw || typeof raw !== 'object') return t;
  for (const k of Object.keys(DEFAULT_THRESHOLDS)) {
    const v = raw[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) t[k] = v;
  }
  return t;
}

export function computeLow(payload, thresholds = DEFAULT_THRESHOLDS) {
  const t = normalizeThresholds(thresholds);
  const currency = payload?.currency;
  return arr(payload?.items).some((it) => {
    if (!it || it.unlimited || it.skipLowAlert) return false;
    if (typeof it.percent === 'number') {
      return it.direction === 'used' ? it.percent >= t.usedPercent : it.percent <= t.leftPercent;
    }
    if (typeof it.value !== 'number') return false;
    if (typeof it.max === 'number' && it.max > 0) return (it.value / it.max) * 100 <= t.leftPercent;
    return it.value <= (currency === 'USD' ? t.usd : t.cny);
  });
}

export const QUOTA_ALERT_ON = 0.9;
export const QUOTA_ALERT_OFF = 0.85;

export function computeAlert(payload, thresholds = DEFAULT_THRESHOLDS, prevOn = false) {
  const t = normalizeThresholds(thresholds);
  const currency = payload?.currency;
  const band = QUOTA_ALERT_ON - QUOTA_ALERT_OFF;
  for (const it of arr(payload?.items)) {
    if (!it || it.unlimited || it.skipLowAlert) continue;
    if (typeof it.percent === 'number' || (typeof it.value === 'number' && typeof it.max === 'number' && it.max > 0)) {
      const f = typeof it.percent === 'number'
        ? (it.direction === 'used' ? it.percent / 100 : 1 - it.percent / 100)
        : (it.direction === 'used' ? it.value / it.max : 1 - it.value / it.max);
      const on = it.direction === 'used' ? t.usedPercent / 100 : 1 - t.leftPercent / 100;
      const off = Math.max(0, on - band);
      if (prevOn ? f >= off : f >= on) return true;
      continue;
    }
    if (typeof it.value === 'number' && it.value <= (currency === 'USD' ? t.usd : t.cny)) return true;
  }
  return false;
}

export function reasonNote(reason) {
  if (reason === 'auth') return '额度接口拒绝了当前密钥（可能未开通该接口或权限不足）';
  if (reason === 'network') return '额度接口请求失败（网络不可达或超时）';
  if (reason === 'blocked') return '该 provider 的地址指向内网，已拒绝查询额度（SSRF 防护）';
  return '该 provider 未登记额度接口，请去官网查看';
}
