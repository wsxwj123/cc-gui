// r376/r381: 单会话服务商绑定状态同步、切换逻辑与向后兼容的独立触发器。
// 零反向依赖 SessionSelectors.jsx（打破 ESM 循环），供 App.jsx（无渲染同步器）、
// ChatInput.jsx（ComposerProviderContext）与 SessionSelectors.jsx（ModelSelector 服务商子页）共享。
import React, { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, Server, AlertTriangle } from './Icon.jsx';
import { AnchoredPopover } from './AnchoredPopover.jsx';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { mergeProviderLists, SOURCE_BADGE } from '../utils/providerList.js';
import { fetchProviderList, getCachedProviderList } from '../utils/providerListFetch.js';
import { queueKeyFor } from '../utils/steerQueue.js';
import { makeProviderModelGuard } from '../utils/routing.js';
import { resolveProviderDescriptorById } from '../utils/sessionProviderModel.js';

const EMPTY_LIST = Object.freeze([]);

// r381: 可选向 ModelSelector 透传所在窗格的生成态/受限态/会话对象（避免改写 ChatInput 内既有 <ModelSelector /> 属性契约）；
// ChatInput 未透传 session / isRestricted 时，ModelSelector 从 store 按 permKey 精确解析会话，并仍由全局 remoteAuth 双层 Fail-Closed 门禁收口。
export const ComposerProviderContext = createContext(null);

const _bindingPutEpochByKey = new Map();
function readBindingEpoch(cacheKey) {
  return cacheKey ? (_bindingPutEpochByKey.get(cacheKey) || 0) : 0;
}
function bumpBindingEpoch(cacheKey) {
  if (!cacheKey) return;
  _bindingPutEpochByKey.set(cacheKey, readBindingEpoch(cacheKey) + 1);
}

// 修正批#6: 来源徽章（模型卡片服务商子页 / 独立选择器 / 管理页 / 手机页共用）。
// 官方不打徽章（基准项恒置顶）；合并了同名 cc-switch 导入项的自定义条目加提示。
export function ProviderSourceBadge({ p }) {
  if (p.source === 'official') return null;
  const merged = (p.dupOf || []).some((d) => d.source === 'ccswitch' || d.source === 'openai');
  return (
    <span
      className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-canvas-warm border border-canvas-deep text-ink-faint rounded font-body shrink-0"
      title={merged ? '同名的 cc-switch 导入项已合并进此条(以可编辑的自定义项为准)' : undefined}
    >
      {SOURCE_BADGE[p.source] || p.source}{merged ? '·含导入' : ''}
    </span>
  );
}

export function bindingCacheKeyOf(session) {
  if (!session) return null;
  if (session.sessionId && !session.draft) return `session:${session.sessionId}`;
  if (session.draft && session.draftId) return `draft:${session.draftId}`;
  return null;
}

export function isLocalSessionProviderAllowed(remoteAuth, isRestricted = false) {
  // 双层 Fail-Closed：仅当 remoteAuth 已落定、非公网隧道且明确为本机直连时放行
  return remoteAuth?.resolved === true
    && remoteAuth?.viaTunnel !== true
    && remoteAuth?.isLocal === true
    && !isRestricted;
}

export async function putSessionProviderBinding({
  session,
  targetId,
  isDraft = false,
  cacheKey,
  permKey,
  nextProviderId,
  isRestricted = false,
  skipModelSync = false,
  silentError = false,
}) {
  if (!isLocalSessionProviderAllowed(useStore.getState().remoteAuth, isRestricted)) {
    return { ok: false, blocked: true, alert: null, error: '仅限本机访问时切换单会话服务商' };
  }
  if (!targetId || !cacheKey) return { ok: false, alert: null };
  bumpBindingEpoch(cacheKey);
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(targetId)}/provider`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: nextProviderId,
        draft: isDraft,
      }),
    });
    const d = await r.json().catch(() => null);
    if (r.ok && d?.ok) {
      bumpBindingEpoch(cacheKey);
      const st = useStore.getState();
      st.setSessionProviderState(cacheKey, d);
      const resolvedPermKey = permKey || queueKeyFor(session);
      if (!skipModelSync && resolvedPermKey) {
        if (nextProviderId !== null) {
          let raw = st.providerCatalogRaw || getCachedProviderList();
          if (!raw) {
            try {
              raw = await fetchProviderList();
              if (raw) useStore.setState({ providerCatalogRaw: raw });
            } catch {}
          }
          const curSt = useStore.getState();
          const desc = resolveProviderDescriptorById(
            raw,
            nextProviderId,
            curSt.providerModelSelections,
            {
              bindingState: d,
              globalAvailableModels: curSt.availableModels,
              globalProviderHint: curSt.currentProvider?.providerHint,
              globalModel: curSt.currentModel,
            },
          );
          const curPin = curSt.modelBySession?.[resolvedPermKey] || '';
          const inNewProvider = desc.availableModels.length > 0
            ? makeProviderModelGuard({
              availableModels: desc.availableModels,
              customModels: EMPTY_LIST,
              officialAnthropic: desc.officialAnthropic,
            })
            : () => false;
          const nextModel = (typeof d?.effective?.model === 'string' && d.effective.model.trim())
            || desc.defaultModel
            || desc.availableModels[0]?.id
            || '';
          // 仅更新或清理本会话的模型钉选，绝不改写全局 currentModel 或其他窗格
          if (nextModel && (!curPin || !inNewProvider(curPin))) {
            curSt.setModelFor(resolvedPermKey, nextModel);
          } else if (!nextModel && curPin && !inNewProvider(curPin)) {
            curSt.clearModelFor?.(resolvedPermKey);
          }
        } else {
          const curPin = st.modelBySession?.[resolvedPermKey] || '';
          if (curPin) {
            const globalAvail = Array.isArray(st.availableModels) ? st.availableModels : EMPTY_LIST;
            const globalOfficial = (st.currentProvider?.providerHint || 'anthropic') === 'anthropic';
            const inGlobal = globalAvail.length > 0
              ? makeProviderModelGuard({
                availableModels: globalAvail,
                customModels: EMPTY_LIST,
                officialAnthropic: globalOfficial,
              })
              : () => true;
            if (!inGlobal(curPin)) {
              st.clearModelFor?.(resolvedPermKey);
            }
          }
        }
      }
      window.dispatchEvent(new CustomEvent('cgui:session-provider-changed', {
        detail: { sessionId: isDraft ? null : targetId, draftId: isDraft ? targetId : null },
      }));
      return { ok: true, alert: null, data: d };
    }
    if (r.status === 409 && d?.code === 'SESSION_PROVIDER_STORE_CORRUPT') {
      useStore.getState().setSessionProviderAlert('store_corrupt');
      return { ok: false, alert: 'store_corrupt', error: d?.error || '单会话服务商存储异常' };
    }
    if (r.status === 409 && d?.code === 'PROVIDER_FP_KEY_CORRUPT') {
      useStore.getState().setSessionProviderAlert('fp_key_corrupt');
      return { ok: false, alert: 'fp_key_corrupt', error: d?.error || '服务商摘要密钥异常' };
    }
    const errMsg = d?.error || `切换单会话服务商失败（HTTP ${r.status}）`;
    if (!silentError) await confirmDialog(errMsg, { confirmText: '知道了' });
    return { ok: false, alert: null, error: errMsg };
  } catch (err) {
    const errMsg = `切换单会话服务商失败：${err?.message || '网络异常'}`;
    if (!silentError) await confirmDialog(errMsg, { confirmText: '知道了' });
    return { ok: false, alert: null, error: errMsg };
  }
}

export function useSessionProviderBinding(session, { isRestricted = false, onNeedCatalog = null } = {}) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const cacheKey = bindingCacheKeyOf(session);
  const state = useStore((s) => (cacheKey ? s.sessionProviderByKey?.[cacheKey] || null : null));
  const isLocalAllowed = isLocalSessionProviderAllowed(remoteAuth, isRestricted);
  const isDraft = Boolean(session?.draft && !session?.sessionId);
  const targetId = isDraft ? (session?.draftId || null) : (session?.sessionId || null);

  const fetchSeqRef = useRef(0);
  const abortRef = useRef(null);

  const fetchBinding = useCallback(async () => {
    if (!isLocalAllowed || !targetId || !cacheKey) return;
    const seq = ++fetchSeqRef.current;
    const epochAtStart = readBindingEpoch(cacheKey);
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const url = `/api/sessions/${encodeURIComponent(targetId)}/provider${isDraft ? '?draft=true' : ''}`;
      const r = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
      const d = await r.json().catch(() => null);
      if (ctrl.signal.aborted || seq !== fetchSeqRef.current || readBindingEpoch(cacheKey) !== epochAtStart) {
        return;
      }
      if (r.ok && d?.ok) {
        useStore.getState().setSessionProviderState(cacheKey, d);
        if (d.mode === 'session' && !useStore.getState().providerCatalogRaw) {
          if (typeof onNeedCatalog === 'function') {
            void onNeedCatalog(false);
          } else {
            fetchProviderList()
              .then((raw) => {
                if (raw && !useStore.getState().providerCatalogRaw) {
                  useStore.setState({ providerCatalogRaw: raw });
                }
              })
              .catch(() => {});
          }
        }
        return;
      }
      if (r.status === 409 && d?.code === 'SESSION_PROVIDER_STORE_CORRUPT') {
        useStore.getState().setSessionProviderAlert('store_corrupt');
        return;
      }
      if (r.status === 409 && d?.code === 'PROVIDER_FP_KEY_CORRUPT') {
        useStore.getState().setSessionProviderAlert('fp_key_corrupt');
      }
    } catch {
      // 主动 abort 或网络暂不可用不抛未捕获异常
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
    }
  }, [isLocalAllowed, targetId, cacheKey, isDraft, onNeedCatalog]);

  useEffect(() => {
    if (!isLocalAllowed || !targetId || !cacheKey) return undefined;
    void fetchBinding();
    const onRefresh = () => { void fetchBinding(); };
    const onChanged = (e) => {
      const det = e?.detail;
      const hitKey = det?.sessionId ? `session:${det.sessionId}` : (det?.draftId ? `draft:${det.draftId}` : null);
      if (!hitKey || hitKey === cacheKey) {
        fetchSeqRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
      }
    };
    window.addEventListener('cgui:provider-change', onRefresh);
    window.addEventListener('cgui:session-provider-refresh', onRefresh);
    window.addEventListener('cgui:session-provider-changed', onChanged);
    return () => {
      fetchSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      window.removeEventListener('cgui:provider-change', onRefresh);
      window.removeEventListener('cgui:session-provider-refresh', onRefresh);
      window.removeEventListener('cgui:session-provider-changed', onChanged);
    };
  }, [isLocalAllowed, targetId, cacheKey, fetchBinding]);

  return { cacheKey, state, isLocalAllowed, isDraft, targetId, fetchBinding };
}

// r381: 无渲染同步组件，每个窗格仅挂载一次，承担挂载水合与 409 存储/密钥损坏告警检测。
export function SessionProviderBindingSync({ session, isRestricted = false, onNeedCatalog = null }) {
  useSessionProviderBinding(session, { isRestricted, onNeedCatalog });
  return null;
}

export function SessionProviderSelector({
  session,
  isStreaming = false,
  isRestricted = false,
  compact = false,
  onNeedCatalog = null,
}) {
  const { cacheKey, state, isLocalAllowed, isDraft, targetId } = useSessionProviderBinding(session, {
    isRestricted,
    onNeedCatalog,
  });

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [providerCatalog, setProviderCatalog] = useState(() => {
    const cached = getCachedProviderList();
    return cached ? mergeProviderLists(cached) : EMPTY_LIST;
  });
  const [catalogErr, setCatalogErr] = useState('');
  const triggerRef = useRef(null);

  const loadCatalog = useCallback(() => {
    fetchProviderList().then((d) => {
      if (d && useStore.getState().providerCatalogRaw !== d) {
        useStore.setState({ providerCatalogRaw: d });
      }
      setProviderCatalog(mergeProviderLists(d));
      setCatalogErr('');
    }).catch((err) => {
      setCatalogErr(err?.message || '服务商列表加载失败');
    });
  }, []);

  useEffect(() => {
    if (!open || !isLocalAllowed) return;
    loadCatalog();
  }, [open, isLocalAllowed, loadCatalog]);

  // 非本机态收起任何已展开菜单
  useEffect(() => {
    if (!isLocalAllowed && open) setOpen(false);
  }, [isLocalAllowed, open]);

  const mode = state?.mode === 'session' ? 'session' : 'global';
  const isBound = mode === 'session';
  const unavailable = isBound && state?.effective?.available === false;
  const displayLabel = useMemo(() => {
    if (!isBound) return '跟随全局';
    return state?.effective?.name || state?.binding?.providerId || '独立服务商';
  }, [isBound, state?.effective?.name, state?.binding?.providerId]);

  const selectProvider = async (nextProviderId) => {
    if (!isLocalAllowed || !targetId || !cacheKey || busy || isStreaming) return;
    setBusy(true);
    try {
      const res = await putSessionProviderBinding({
        session,
        targetId,
        isDraft,
        cacheKey,
        permKey: queueKeyFor(session),
        nextProviderId,
        isRestricted,
      });
      if (res?.ok || res?.alert) setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  // 非本机或无目标会话 ID 时禁用（契约 §4：非本机态隐藏或置为不可用）
  if (!targetId) return null;

  const isDisabled = !isLocalAllowed || busy || isStreaming;

  return (
    <div className="relative inline-flex items-center shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="session-provider-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-disabled={isDisabled ? 'true' : undefined}
        disabled={isDisabled}
        onClick={(e) => {
          e.stopPropagation();
          if (isDisabled) return;
          setOpen((v) => !v);
        }}
        title={
          !isLocalAllowed
            ? '仅限本机访问时切换单会话服务商'
            : isStreaming
              ? '当前会话正在生成中，结束后可切换服务商'
              : unavailable
                ? (state?.effective?.unavailableReason || '当前会话绑定的服务商已失效，点击重新确认或恢复跟随全局')
                : isBound
                  ? `本会话独立使用：${displayLabel}（不影响全局设置）`
                  : '当前会话跟随全局默认服务商 · 点击可为本会话单独指定服务商'
        }
        className={`inline-flex items-center gap-1 rounded-control border transition-colors font-body max-w-[220px] min-w-0 disabled:opacity-45 disabled:cursor-not-allowed ${
          compact
            ? 'h-6 px-1.5 text-[length:var(--fs-meta)] leading-[1.2]'
            : 'h-7 px-2 text-[length:var(--fs-ui)] leading-[1.2]'
        } ${
          unavailable
            ? 'border-error/50 bg-error/10 text-error'
            : isBound
              ? 'border-accent/45 bg-accent/10 text-accent hover:bg-accent/15'
              : 'border-canvas-deep/70 bg-canvas-warm/70 text-ink-muted hover:text-ink cg-hover'
        }`}
      >
        {busy ? (
          <Loader2 size={14} className="shrink-0 animate-spin" />
        ) : unavailable ? (
          <AlertTriangle size={14} className="shrink-0" />
        ) : (
          <Server size={14} className="shrink-0" />
        )}
        {isBound && <span className="shrink-0 opacity-75">服务商·</span>}
        <span className="truncate">{displayLabel}</span>
        {unavailable && <span className="shrink-0 text-[length:var(--fs-meta)]">·失效</span>}
        <ChevronDown size={13} className="shrink-0 opacity-70" />
      </button>

      <AnchoredPopover
        anchorRef={triggerRef}
        open={open && isLocalAllowed}
        onRequestClose={() => setOpen(false)}
        align="right"
        gap={6}
        repositionOnScroll
        aria-label="单会话服务商选择"
        className="w-[272px] p-1.5"
      >
        <div className="px-2 py-1 text-[length:var(--fs-meta)] leading-[1.3] text-ink-faint border-b border-canvas-deep/60 mb-1">
          单会话服务商（仅作用于当前会话）
        </div>
        {unavailable && state?.effective?.unavailableReason && (
          <div className="mx-1 mb-1 px-2 py-1 rounded bg-error/10 border border-error/30 text-[length:var(--fs-meta)] leading-[1.3] text-error">
            {state.effective.unavailableReason}
          </div>
        )}
        <div role="listbox" aria-label="单会话服务商选择" className="max-h-[260px] overflow-y-auto space-y-0.5">
          <button
            type="button"
            role="option"
            aria-selected={!isBound}
            disabled={busy}
            onClick={() => void selectProvider(null)}
            className={`w-full text-left px-2 py-1.5 rounded text-[length:var(--fs-ui)] leading-[1.2] flex items-center gap-2 transition-colors ${
              !isBound ? 'bg-accent/12 text-accent font-medium' : 'text-ink hover:bg-canvas-warm'
            }`}
          >
            <span className="flex-1 min-w-0 truncate">跟随全局</span>
            {!isBound && <Check size={14} className="shrink-0" />}
          </button>

          {catalogErr && (
            <div className="px-2 py-1.5 text-[length:var(--fs-meta)] leading-[1.3] text-error">
              {catalogErr}
            </div>
          )}

          {providerCatalog.map((p) => {
            const selected = isBound && state?.binding?.providerId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={busy}
                onClick={() => void selectProvider(p.id)}
                className={`w-full text-left px-2 py-1.5 rounded text-[length:var(--fs-ui)] leading-[1.2] flex items-center gap-1.5 transition-colors ${
                  selected ? 'bg-accent/12 text-accent font-medium' : 'text-ink hover:bg-canvas-warm'
                }`}
              >
                <span className="flex-1 min-w-0 truncate">{p.name}</span>
                <ProviderSourceBadge p={p} />
                {selected && <Check size={14} className="shrink-0" />}
              </button>
            );
          })}
        </div>
      </AnchoredPopover>
    </div>
  );
}
