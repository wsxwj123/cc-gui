// r10-9:思考强度按模型自适应——能力查询与切模型回落(纯函数,单测钉住)。
// 数据源:GET /api/model 的 modelMeta(当前激活 provider 的 {[modelId]:{reasoning?,efforts?}};
// null/缺条目 = 无声明 = 全档可用,即官方与未声明模型维持现状)。
import { useEffect, useRef } from 'react';

// r15-2:五档,不含 minimal —— 依据是本机 CLI 2.1.235 的 `claude --help`,`--effort` 只接受
// low/medium/high/xhigh/max。与 server EFFORT_LEVEL_IDS / chat.js VALID_EFFORTS /
// ChatInput EFFORT_LEVELS 四处必须同一集合(单测钉住),漂了就会出现"算得出、传不过去"。
export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

export const EFFORT_LEVELS = [
  { id: '',       label: '默认', desc: '让 CLI 自己决定' },
  { id: 'low',    label: '低',   desc: '快速、便宜' },
  { id: 'medium', label: '中',   desc: '平衡' },
  { id: 'high',   label: '高',   desc: '深思' },
  { id: 'xhigh',  label: '极高', desc: '复杂推理' },
  { id: 'max',    label: '极限', desc: '最大努力' },
];

// r26-F6:per-model 力度记忆键带 provider 段 —— 旧键 `cgui-effort-<modelId>` 不带
// provider,同模型 id 在不同 provider 下力度记忆互相串。provider 取
// currentProvider.providerHint(与 sessionStore lastProviderBySession 同口径)。
// 旧键一次性忽略不迁移:旧键无 provider 段无法判定归属,记错的代价是一次重选,
// 迁移逻辑的正确性风险高于收益。
export function effortMemoryKey(providerHint, modelId) {
  const bare = String(modelId || '').replace(/\[1m\]/i, '');
  return `cgui-effort-${providerHint || 'anthropic'}-${bare}`;
}

// r105:机器预填的两种 source —— 'catalog'(精确命中/正则)与 'table-variant'(变体 id
// 回退到基名命中,额外带 viaId)。二者语义相同(可被目录刷新、可被用户声明压过),判
// "是否用户声明"一律用它,与 server/utils/model-capabilities.js 的同名导出同口径。
export const isCatalogSource = (s) => s === 'catalog' || s === 'table-variant';

export const VALID_EFFORT_VALUES = new Set(['', ...EFFORT_ORDER]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isDangerousObjectKey(key) {
  return typeof key !== 'string' || !key || DANGEROUS_KEYS.has(key);
}

export function sanitizeGlobalEffort(val) {
  return (typeof val === 'string' && VALID_EFFORT_VALUES.has(val)) ? val : '';
}

export function readGlobalEffort(storage = typeof localStorage !== 'undefined' ? localStorage : null, key = 'cgui-effort') {
  if (!storage || typeof storage.getItem !== 'function') return '';
  let raw = null;
  try { raw = storage.getItem(key); } catch { return ''; }
  if (raw == null) return '';
  if (VALID_EFFORT_VALUES.has(raw)) return raw;
  try { storage.setItem?.(key, ''); } catch {}
  return '';
}

// 强校验 cgui-effort-by-session：仅接受 plain object，过滤原型链污染键，仅保留合法档位值，返回无原型安全字典。
export function sanitizeEffortBySession(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (isDangerousObjectKey(k)) continue;
    if (typeof v !== 'string' || !VALID_EFFORT_VALUES.has(v)) continue;
    out[k] = v;
  }
  return out;
}

export function readEffortBySession(storage = typeof localStorage !== 'undefined' ? localStorage : null, key = 'cgui-effort-by-session') {
  const empty = Object.create(null);
  if (!storage || typeof storage.getItem !== 'function') return empty;
  let rawText = null;
  try { rawText = storage.getItem(key); } catch { return empty; }
  if (rawText == null) return empty;
  let parsed;
  try { parsed = JSON.parse(rawText); } catch {
    try { storage.setItem?.(key, '{}'); } catch {}
    return empty;
  }
  const clean = sanitizeEffortBySession(parsed);
  const isPlainObj = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    && (Object.getPrototypeOf(parsed) === Object.prototype || Object.getPrototypeOf(parsed) === null);
  const needsHeal = !isPlainObj || Object.keys(parsed).length !== Object.keys(clean).length
    || Object.keys(clean).some((k) => parsed[k] !== clean[k]);
  if (needsHeal) {
    try { storage.setItem?.(key, JSON.stringify(clean)); } catch {}
  }
  return clean;
}

export function readOwnEffort(map, sessionKey, fallbackEffort = '') {
  const safeFallback = sanitizeGlobalEffort(fallbackEffort);
  if (!sessionKey || isDangerousObjectKey(sessionKey)) return safeFallback;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return safeFallback;
  if (Object.prototype.hasOwnProperty.call(map, sessionKey)) {
    const val = map[sessionKey];
    if (typeof val === 'string' && VALID_EFFORT_VALUES.has(val)) return val;
  }
  return safeFallback;
}

// 强校验 cgui-custom-models：仅保留非空字符串并去重。
export function sanitizeCustomModels(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const v = item.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export function readCustomModels(storage = typeof localStorage !== 'undefined' ? localStorage : null, key = 'cgui-custom-models') {
  if (!storage || typeof storage.getItem !== 'function') return [];
  let rawText = null;
  try { rawText = storage.getItem(key); } catch { return []; }
  if (rawText == null) return [];
  let parsed;
  try { parsed = JSON.parse(rawText); } catch {
    try { storage.setItem?.(key, '[]'); } catch {}
    return [];
  }
  const clean = sanitizeCustomModels(parsed);
  const needsHeal = !Array.isArray(parsed) || parsed.length !== clean.length
    || clean.some((v, i) => parsed[i] !== v);
  if (needsHeal) {
    try { storage.setItem?.(key, JSON.stringify(clean)); } catch {}
  }
  return clean;
}

// 当前模型的能力。查询剥 [1m] 后缀(1M 变体与本体同能力)。
export function effortCapsFor(modelMeta, modelId) {
  const bare = String(modelId || '').replace(/\[1m\]/i, '');
  const entry = (modelMeta && typeof modelMeta === 'object' && !Array.isArray(modelMeta)
    && bare && !isDangerousObjectKey(bare)
    && Object.prototype.hasOwnProperty.call(modelMeta, bare))
    ? modelMeta[bare]
    : null;
  return {
    reasoning: entry?.reasoning === false ? false : true,
    efforts: Array.isArray(entry?.efforts) && entry.efforts.length ? entry.efforts : null,
  };
}

// r105:档位来源说明 —— 该 model id 表里没有、靠"去尾段"回退到基名(viaId)命中时,
// 下拉里如实说明档位取自哪个 id;精确命中/家族正则/无声明一律返回 ''(不显示)。
export function effortSourceNote(modelMeta, modelId) {
  const bare = String(modelId || '').replace(/\[1m\]/i, '');
  const entry = (modelMeta && typeof modelMeta === 'object' && !Array.isArray(modelMeta)
    && bare && !isDangerousObjectKey(bare)
    && Object.prototype.hasOwnProperty.call(modelMeta, bare))
    ? modelMeta[bare]
    : null;
  if (entry?.source !== 'table-variant' || !entry?.viaId) return '';
  // 文案不提"表":用户面前没有"表"这个指代物,只需知道档位取自哪个 id、以及为什么。
  return `档位按 ${entry.viaId} 判定(未收录 ${bare} 的实测档位)`;
}

// 某档在该模型下是否可用。''(默认档=不传 --effort)在支持思考时恒可用;
// reasoning:false 时任何非空档都不可用(锁 off);非法档位值一律返回 false。
export function effortAllowed(caps, effortId) {
  if (typeof effortId !== 'string' || !VALID_EFFORT_VALUES.has(effortId)) return false;
  if (!effortId) return caps.reasoning !== false;
  if (caps.reasoning === false) return false;
  return !caps.efforts || caps.efforts.includes(effortId);
}

// 切模型时的档位解算:锁思考 → 清档;该模型的记忆档合法 → 优先;当前档合法 → 保留;
// 否则回落该模型最高可用档(无 efforts 声明时仅合法档位保留,非法脏值回落最高可用档)。
export function resolveEffortOnModelChange(caps, current, remembered) {
  const cur = typeof current === 'string' ? current : '';
  if (caps.reasoning === false) {
    return { effort: '', changed: !!cur, reason: 'locked' };
  }
  if (typeof remembered === 'string' && VALID_EFFORT_VALUES.has(remembered)
    && remembered !== cur && effortAllowed(caps, remembered)) {
    return { effort: remembered, changed: true, reason: 'remembered' };
  }
  if (effortAllowed(caps, cur)) {
    return { effort: cur, changed: false, reason: 'kept' };
  }
  const supported = (caps.efforts || EFFORT_ORDER).filter((e) => VALID_EFFORT_VALUES.has(e) && e);
  const highest = [...EFFORT_ORDER].reverse().find((e) => supported.includes(e)) || '';
  return { effort: highest, changed: true, reason: 'fallback' };
}

// r26-F3:「当前档不被新模型支持时回落」的挂载钩子 —— 从 ChatInput EffortSelector
// 抽出,桌面顶栏与手机 MobileEffortPage 两端共用同一套判据(此前手机端只有显示层
// 过滤,没有持久化回落:选了不支持的档,界面说极高、发送静默摘空)。
// 语义逐字保留原 effect:
//   · permKey 变化(切窗格/会话/draft→真 sid)= 不算"换模型",但照样跑合法性检查;
//   · per-model 记忆只在真换了模型时参与(能力表变化路径要的是"拉回合法",不是拿
//     旧记忆覆盖用户刚选的档);
//   · meta(能力表)与 effort 在 deps 里:能力表异步到达 / 跨设备同步改档都触发重估。
// setEffort 由调用方注入(写哪个键它知道);onNotice 可选(桌面弹 toast,手机静默)。
export function useEffortFallback({ permKey, bareModelId, meta, effort, memoryKey, setEffort, onNotice }) {
  const lastModelRef = useRef({ permKey, model: bareModelId });
  useEffect(() => {
    const prev = lastModelRef.current;
    lastModelRef.current = { permKey, model: bareModelId };
    if (!bareModelId) return;
    const caps = effortCapsFor(meta, bareModelId);
    // 换了窗格/会话时两次的 model 不可比(是两个会话各自的模型),不算"换模型"。
    const paneChanged = prev.permKey !== permKey;
    const modelChanged = !paneChanged && !!prev.model && prev.model !== bareModelId;
    if (!modelChanged && effortAllowed(caps, effort || '')) return;
    let remembered = null;
    if (modelChanged && memoryKey) { try { remembered = localStorage.getItem(memoryKey); } catch {} }
    if (remembered != null && !VALID_EFFORT_VALUES.has(remembered)) remembered = null;
    const r = resolveEffortOnModelChange(caps, effort, remembered);
    if (!r.changed) return;
    setEffort(r.effort);
    onNotice?.(r);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permKey, bareModelId, meta, effort, memoryKey]);
}
