// r380: 单会话独立 Provider 的模型目录与校验上下文解析（纯函数，零 React/DOM/store 依赖，裸 Node 可单测）。
// 统一收口 ModelSelector / MobileModelPage / resolveSelectorModel / App.jsx 徽章与发送 / backgroundDrain
// 对 sessionProviderByKey 的读取与目标 Provider 模型白名单解析，避免独立绑定会话被全局目录串扰或误杀。
import { HOME_DRAFT_KEY, queueKeyFor } from './steerQueue.js';

export const BUILTIN_OFFICIAL_ID = 'builtin-official';
export const HOME_DRAFT_BINDING_KEY = 'home-draft';

const OFFICIAL_CLI_ALIAS_MODELS = Object.freeze([
  Object.freeze({ id: 'sonnet', name: 'Sonnet (alias)', tier: 'Sonnet', context1m: false, source: 'cli-alias' }),
  Object.freeze({ id: 'opus', name: 'Opus (alias)', tier: 'Opus', context1m: false, source: 'cli-alias' }),
  Object.freeze({ id: 'haiku', name: 'Haiku (alias)', tier: 'Haiku', context1m: false, source: 'cli-alias' }),
  Object.freeze({ id: 'fable', name: 'Fable (alias)', tier: 'Fable', context1m: false, source: 'cli-alias' }),
]);

const DRAFT_ID_TAIL_RE = /-(d\d+-\d+)$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafePropertyKey(key) {
  return typeof key === 'string' && key.length > 0 && !DANGEROUS_KEYS.has(key);
}

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === 'object' && isSafePropertyKey(key) && Object.prototype.hasOwnProperty.call(obj, key));
}

function readOwn(obj, key) {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function uniqueNonEmptyStrings(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function toModelRows(ids, source) {
  return uniqueNonEmptyStrings(ids).map((id) => ({
    id,
    name: id.replace(/\[1m\]/i, ''),
    tier: '',
    context1m: /\[1m\]/i.test(id),
    source,
  }));
}

function bareModelId(id) {
  return typeof id === 'string' ? id.replace(/\[1m\]/i, '') : '';
}

export function isBoundSessionProviderEntry(entry) {
  return Boolean(
    entry
    && typeof entry === 'object'
    && entry.mode === 'session'
    && typeof entry.binding?.providerId === 'string'
    && entry.binding.providerId.trim(),
  );
}

/**
 * 根据 permKey（或显式 session 对象）从 store.sessionProviderByKey 解析当前窗格的独立 Provider 绑定条目。
 * 仅当命中的条目处于 `mode === 'session'` 且 `binding.providerId` 存在时返回该条目（原引用），否则返回 null。
 */
export function resolveSessionProviderBindingForPermKey(s, permKey, opts = {}) {
  if (!s || typeof s !== 'object') return null;
  const map = s.sessionProviderByKey;
  if (!map || typeof map !== 'object') return null;

  const explicitSession = opts?.session;
  if (explicitSession && typeof explicitSession === 'object') {
    if (explicitSession.sessionId && !explicitSession.draft) {
      const k = `session:${explicitSession.sessionId}`;
      if (hasOwn(map, k)) return isBoundSessionProviderEntry(map[k]) ? map[k] : null;
    } else if (explicitSession.draft && explicitSession.draftId) {
      const k = `draft:${explicitSession.draftId}`;
      if (hasOwn(map, k)) return isBoundSessionProviderEntry(map[k]) ? map[k] : null;
    }
  }

  if (typeof permKey !== 'string' || !permKey) return null;

  if (permKey === HOME_DRAFT_KEY) {
    return hasOwn(map, HOME_DRAFT_BINDING_KEY) && isBoundSessionProviderEntry(map[HOME_DRAFT_BINDING_KEY])
      ? map[HOME_DRAFT_BINDING_KEY]
      : null;
  }

  const sessionKey = `session:${permKey}`;
  if (hasOwn(map, sessionKey)) {
    return isBoundSessionProviderEntry(map[sessionKey]) ? map[sessionKey] : null;
  }

  if (permKey.startsWith('sb-draft:')) {
    const draftId = permKey.slice('sb-draft:'.length);
    const dk = draftId ? `draft:${draftId}` : '';
    if (dk && hasOwn(map, dk)) return isBoundSessionProviderEntry(map[dk]) ? map[dk] : null;
    return null;
  }

  if (permKey.startsWith('draft-')) {
    const candidates = [
      ...(Array.isArray(s.paneSessions) ? s.paneSessions : []),
      s.selectedSession,
    ];
    for (const item of candidates) {
      if (!item || typeof item !== 'object') continue;
      if (item.draftId && queueKeyFor(item) === permKey) {
        const dk = `draft:${item.draftId}`;
        if (hasOwn(map, dk)) return isBoundSessionProviderEntry(map[dk]) ? map[dk] : null;
      }
    }
    const tailMatch = permKey.match(DRAFT_ID_TAIL_RE);
    if (tailMatch?.[1]) {
      const dk = `draft:${tailMatch[1]}`;
      if (hasOwn(map, dk)) return isBoundSessionProviderEntry(map[dk]) ? map[dk] : null;
    }
    // 兜底匹配非 `d<ts>-<seq>` 形态的自定义 draftId（如 `draft-<hash>-<customDraftId>`）；
    // 按 draftId 长度降序匹配，避免短后缀抢先截胡造成跨草稿串扰。
    const prefixLen = 'draft-'.length;
    const draftCandidates = Object.keys(map)
      .filter((k) => k.startsWith('draft:') && k.length > 'draft:'.length)
      .map((k) => ({ key: k, draftId: k.slice('draft:'.length) }))
      .sort((a, b) => b.draftId.length - a.draftId.length);
    for (const { key: k, draftId } of draftCandidates) {
      if (permKey.length > prefixLen + draftId.length && permKey.endsWith(`-${draftId}`)) {
        return isBoundSessionProviderEntry(map[k]) ? map[k] : null;
      }
    }
  }

  return null;
}

/**
 * 从 GET /api/providers 原始数据与 GET /api/provider-models 的 selections 中按 providerId 构造模型目录描述符。
 */
export function resolveProviderDescriptorById(rawProviders, providerId, selections = null, opts = {}) {
  const pid = typeof providerId === 'string' ? providerId.trim() : '';
  const hasRaw = Boolean(
    rawProviders
    && typeof rawProviders === 'object'
    && (Array.isArray(rawProviders.customProviders)
      || Array.isArray(rawProviders.providers)
      || Array.isArray(rawProviders.openaiProviders)),
  );
  const bindingState = opts?.bindingState || null;
  const selMap = (selections && typeof selections === 'object') ? selections : {};
  const bindModel = typeof bindingState?.binding?.model === 'string' ? bindingState.binding.model.trim() : '';
  const effModel = typeof bindingState?.effective?.model === 'string' ? bindingState.effective.model.trim() : '';

  if (!pid) {
    return {
      found: false,
      catalogLoaded: hasRaw,
      curProv: null,
      providerId: '',
      providerName: '',
      officialAnthropic: false,
      protocol: 'anthropic',
      availableModels: [],
      hasSelection: false,
      defaultModel: '',
    };
  }

  // 1. customProviders（优先级与 resolveCurrentProvider 一致）
  const custom = (Array.isArray(rawProviders?.customProviders) ? rawProviders.customProviders : [])
    .find((p) => p?.id === pid);
  if (custom) {
    const rawModels = uniqueNonEmptyStrings(custom.models);
    const cfgDefault = typeof custom.defaultModel === 'string' ? custom.defaultModel.trim() : '';
    const mergedIds = uniqueNonEmptyStrings([...rawModels, ...(cfgDefault ? [cfgDefault] : [])]);
    const ids = mergedIds.length ? mergedIds : uniqueNonEmptyStrings([bindModel, effModel]);
    const defaultModel = cfgDefault || rawModels[0] || bindModel || effModel || '';
    const protocol = custom.type === 'openai' ? 'openai' : 'anthropic';
    return {
      found: true,
      catalogLoaded: true,
      curProv: {
        kind: 'custom',
        id: custom.id,
        name: custom.name || custom.id,
        type: custom.type,
        baseURL: custom.baseURL,
        models: rawModels,
        selectionKey: null,
      },
      providerId: custom.id,
      providerName: custom.name || bindingState?.effective?.name || custom.id,
      officialAnthropic: false,
      protocol,
      availableModels: toModelRows(ids, protocol === 'openai' ? 'openai-provider' : 'custom-provider'),
      hasSelection: false,
      defaultModel,
    };
  }

  // 2. providers（官方 builtin-official / cc-switch claude 导入项）
  const claude = (Array.isArray(rawProviders?.providers) ? rawProviders.providers : [])
    .find((p) => p?.id === pid);
  const isOfficial = pid === BUILTIN_OFFICIAL_ID
    || claude?.category === 'official'
    || claude?.id === BUILTIN_OFFICIAL_ID;
  if (claude || isOfficial) {
    const selectionKey = isOfficial ? BUILTIN_OFFICIAL_ID : claude.id;
    const rawSel = readOwn(selMap, selectionKey);
    const selArr = Array.isArray(rawSel) ? uniqueNonEmptyStrings(rawSel) : [];
    const hasSelection = selArr.length > 0;
    if (isOfficial) {
      let rows = [];
      const globalOfficial = opts?.globalProviderHint === 'anthropic';
      const globalAvail = Array.isArray(opts?.globalAvailableModels) ? opts.globalAvailableModels : [];
      if (globalOfficial && globalAvail.length > 0) {
        if (!hasSelection) {
          rows = [...globalAvail];
        } else {
          const keep = new Set(selArr.map(bareModelId));
          rows = globalAvail.filter((m) => (
            keep.has(bareModelId(m?.id))
            || m?.source === 'cli-alias'
            || (effModel && m?.id === effModel)
            || (bindModel && m?.id === bindModel)
          ));
          for (const id of selArr) {
            if (!rows.some((m) => bareModelId(m?.id) === bareModelId(id))) {
              rows.push({ id, name: bareModelId(id), tier: '', context1m: /\[1m\]/i.test(id), source: 'provider-selection' });
            }
          }
        }
      } else {
        const baseIds = hasSelection
          ? selArr
          : uniqueNonEmptyStrings([bindModel, effModel, 'claude-sonnet-4-6']);
        rows = toModelRows(baseIds, hasSelection ? 'provider-selection' : 'official-default');
        for (const aliasRow of OFFICIAL_CLI_ALIAS_MODELS) {
          if (!rows.some((m) => m.id === aliasRow.id)) rows.push(aliasRow);
        }
      }
      for (const extra of uniqueNonEmptyStrings([bindModel, effModel])) {
        if (!rows.some((m) => m.id === extra)) {
          rows.push({ id: extra, name: bareModelId(extra), tier: '', context1m: /\[1m\]/i.test(extra), source: 'session-binding' });
        }
      }
      const defaultModel = bindModel
        || effModel
        || (globalOfficial ? (opts?.globalModel || '') : '')
        || selArr[0]
        || 'claude-sonnet-4-6';
      return {
        found: true,
        catalogLoaded: true,
        curProv: {
          kind: 'official',
          id: claude?.id || BUILTIN_OFFICIAL_ID,
          name: claude?.name || 'Claude 官方',
          models: Array.isArray(claude?.models) ? claude.models : [],
          selectionKey: BUILTIN_OFFICIAL_ID,
        },
        providerId: pid,
        providerName: 'Anthropic',
        officialAnthropic: true,
        protocol: 'anthropic',
        availableModels: rows,
        hasSelection,
        defaultModel,
      };
    }

    const rawModels = uniqueNonEmptyStrings(claude.models);
    const chosenIds = hasSelection ? selArr : rawModels;
    const ids = chosenIds.length ? chosenIds : uniqueNonEmptyStrings([bindModel, effModel]);
    const defaultModel = bindModel || effModel || ids[0] || '';
    return {
      found: true,
      catalogLoaded: true,
      curProv: {
        kind: 'claude',
        id: claude.id,
        name: claude.name || claude.id,
        models: rawModels,
        selectionKey,
      },
      providerId: claude.id,
      providerName: claude.name || bindingState?.effective?.name || claude.id,
      officialAnthropic: false,
      protocol: 'anthropic',
      availableModels: toModelRows(ids, hasSelection ? 'provider-selection' : 'claude-provider'),
      hasSelection,
      defaultModel,
    };
  }

  // 3. openaiProviders（cc-switch openai 导入项）
  const openai = (Array.isArray(rawProviders?.openaiProviders) ? rawProviders.openaiProviders : [])
    .find((p) => p?.id === pid);
  if (openai) {
    const selectionKey = openai.id;
    const rawSel = readOwn(selMap, selectionKey);
    const selArr = Array.isArray(rawSel) ? uniqueNonEmptyStrings(rawSel) : [];
    const hasSelection = selArr.length > 0;
    const rawModels = uniqueNonEmptyStrings(openai.models);
    const chosenIds = hasSelection ? selArr : rawModels;
    const ids = chosenIds.length ? chosenIds : uniqueNonEmptyStrings([bindModel, effModel]);
    const defaultModel = bindModel || effModel || ids[0] || '';
    return {
      found: true,
      catalogLoaded: true,
      curProv: {
        kind: 'openai',
        id: openai.id,
        name: openai.name || openai.id,
        models: rawModels,
        selectionKey,
      },
      providerId: openai.id,
      providerName: openai.name || bindingState?.effective?.name || openai.id,
      officialAnthropic: false,
      protocol: 'openai',
      availableModels: toModelRows(ids, hasSelection ? 'provider-selection' : 'openai-provider'),
      hasSelection,
      defaultModel,
    };
  }

  // 4. 目录尚未加载或服务商已失效：用 bindingState 里的有效模型兜底，不误杀已有选择
  const fallbackIds = uniqueNonEmptyStrings([bindModel, effModel]);
  return {
    found: false,
    catalogLoaded: hasRaw,
    curProv: null,
    providerId: pid,
    providerName: bindingState?.effective?.name || pid,
    officialAnthropic: false,
    protocol: 'anthropic',
    availableModels: toModelRows(fallbackIds, 'session-binding-fallback'),
    hasSelection: false,
    defaultModel: fallbackIds[0] || '',
  };
}

/**
 * 基于已订阅字段构造某会话生效的模型上下文（供 React 组件 useMemo 与纯函数共用，避免在 Zustand selector 中新建对象）。
 */
export function resolveEffectiveModelContextFromBinding({
  bindingState = null,
  providerCatalogRaw = null,
  providerModelSelections = null,
  globalAvailableModels = [],
  globalCurrentProvider = null,
  globalProviderName = '',
  globalCurrentModel = '',
} = {}) {
  const globalAvail = Array.isArray(globalAvailableModels) ? globalAvailableModels : [];
  const globalHint = globalCurrentProvider?.providerHint || 'anthropic';
  const globalOfficial = globalHint === 'anthropic';
  const globalProtocol = globalCurrentProvider?.protocol || 'anthropic';

  if (!isBoundSessionProviderEntry(bindingState)) {
    return {
      isSessionBound: false,
      bindingState: null,
      bindingUnavailable: false,
      providerId: null,
      providerName: globalProviderName || '',
      curProv: null,
      hasSelection: false,
      officialAnthropic: globalOfficial,
      providerHint: globalHint,
      protocol: globalProtocol,
      availableModels: globalAvail,
      guardAvailableModels: globalAvail,
      fallbackModel: globalCurrentModel || '',
      catalogLoaded: true,
      providerFound: true,
    };
  }

  const desc = resolveProviderDescriptorById(
    providerCatalogRaw,
    bindingState.binding.providerId,
    providerModelSelections,
    {
      bindingState,
      globalAvailableModels: globalAvail,
      globalProviderHint: globalHint,
      globalModel: globalCurrentModel || '',
    },
  );
  // 已加载目录仍未找到该服务商，或服务端已明确判定该绑定失效：显式标记 bindingUnavailable，
  // 绝不因空列表退化为放行残留旧全局模型。
  const bindingUnavailable = Boolean(
    (desc.catalogLoaded && !desc.found)
    || bindingState.effective?.available === false,
  );
  if (bindingUnavailable) {
    return {
      isSessionBound: true,
      bindingState,
      bindingUnavailable: true,
      providerId: bindingState.binding.providerId,
      providerName: desc.providerName || bindingState.effective?.name || bindingState.binding.providerId,
      curProv: null,
      hasSelection: false,
      officialAnthropic: false,
      providerHint: 'custom',
      protocol: 'anthropic',
      availableModels: [],
      guardAvailableModels: [],
      fallbackModel: '',
      catalogLoaded: desc.catalogLoaded,
      providerFound: false,
    };
  }

  const fallbackModel = (typeof bindingState.binding?.model === 'string' && bindingState.binding.model.trim())
    || (typeof bindingState.effective?.model === 'string' && bindingState.effective.model.trim())
    || desc.defaultModel
    || '';

  return {
    isSessionBound: true,
    bindingState,
    bindingUnavailable: false,
    providerId: bindingState.binding.providerId,
    providerName: desc.providerName || bindingState.effective?.name || bindingState.binding.providerId,
    curProv: desc.curProv,
    hasSelection: desc.hasSelection,
    officialAnthropic: desc.officialAnthropic,
    providerHint: desc.officialAnthropic ? 'anthropic' : 'custom',
    protocol: desc.protocol,
    availableModels: desc.availableModels,
    // 目录尚未加载完成时跳过白名单拦截，避免开机竞态误杀已 pin 的第三方模型
    guardAvailableModels: desc.found ? desc.availableModels : [],
    fallbackModel,
    catalogLoaded: desc.catalogLoaded,
    providerFound: desc.found,
  };
}

/**
 * 一步式：根据 store 状态快照与 permKey 解析生效的模型上下文。
 */
export function resolveEffectiveModelContextForSession(s, permKey, opts = {}) {
  const st = s && typeof s === 'object' ? s : {};
  const bindingState = resolveSessionProviderBindingForPermKey(st, permKey, opts);
  return resolveEffectiveModelContextFromBinding({
    bindingState,
    providerCatalogRaw: st.providerCatalogRaw,
    providerModelSelections: st.providerModelSelections,
    globalAvailableModels: st.availableModels,
    globalCurrentProvider: st.currentProvider,
    globalProviderName: st.providerName,
    globalCurrentModel: st.currentModel,
  });
}

/**
 * 解析「拉取模型候选 / 保存勾选模型」允许操作的目标 Provider。
 * 当处于单会话独立绑定态（或显式关闭 allowGlobalFallback）时，严禁回退至全局 globalCurProv，
 * 避免失效绑定或目录未就绪窗口误操作全局服务商配置。
 */
export function resolveProviderOperationTarget({
  curProv = null,
  globalCurProv = null,
  isSessionBound = false,
  bindingUnavailable = false,
  allowGlobalFallback = true,
} = {}) {
  const noGlobalFallback = Boolean(isSessionBound) || allowGlobalFallback === false;
  if (noGlobalFallback) {
    if (!curProv || bindingUnavailable) {
      return {
        prov: null,
        blocked: true,
        noGlobalFallback: true,
        reason: '当前会话绑定的服务商不可用，已禁止操作全局服务商',
      };
    }
    return { prov: curProv, blocked: false, noGlobalFallback: true, reason: '' };
  }
  return { prov: curProv || globalCurProv || null, blocked: false, noGlobalFallback: false, reason: '' };
}
