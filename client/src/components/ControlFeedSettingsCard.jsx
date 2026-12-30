// r377: 设置中心「通知」页 — 推送更新与每日金句配置卡。
// 安全约束：双层 Fail-Closed 订阅 remoteAuth（未解析态与受限态均禁用写与刷新并隐藏地址明文）、
// 输入框接入 isImeReactKeydown、字号统一 text-[length:var(--fs-*)]、零 Emoji、零裸 <select>。
import React, { useEffect, useId, useRef, useState } from 'react';
import { RefreshCw, Shield, ShieldCheck } from './Icon.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { useStore } from '../stores/sessionStore.js';
import {
  applyControlFeedSnapshot,
  isControlFeedRestricted,
  loadControlFeed,
  useControlFeed,
} from '../hooks/useControlFeed.js';

const SOURCE_KIND_LABELS = Object.freeze({
  none: '未配置',
  default: '默认源',
  custom: '自定义源',
});

const STATUS_LABELS = Object.freeze({
  disabled: '已关闭',
  unconfigured: '未配置数据源',
  ok: '已同步',
  stale: '使用缓存（待同步）',
  error: '同步失败',
});

const ERROR_CODE_LABELS = Object.freeze({
  FEED_PENDING: '首次同步进行中，稍后自动更新',
  FEED_TIMEOUT: '拉取超时（超过 5 秒），已保留本地回退',
  FEED_NETWORK_ERROR: '无法连接推送数据源，已保留本地回退',
  FEED_REDIRECT_BLOCKED: '推送源返回了重定向，出于安全策略已拒绝',
  FEED_HTTP_ERROR: '推送源返回了非 200 状态码',
  FEED_TOO_LARGE: '推送文件超过 64 KiB 安全上限，已拒收',
  FEED_INVALID_JSON: '推送内容不是合法 JSON',
  FEED_MODE_MISMATCH: '签名模式与数据源格式不匹配，请检查是否配置了公钥',
  FEED_BAD_SIGNATURE: '签名校验未通过，已拒收该数据',
  FEED_REPLAY_DETECTED: '检测到过期或篡改序号（防回放拦截）',
  FEED_EXPIRED: '推送内容已超过有效期',
  FEED_INVALID_SCHEMA: '推送数据结构不符合安全规范，已拒收',
  FEED_BLOCKED_ADDRESS: '目标地址属于受限内网或保留地址，已拦截',
});

function formatSyncTime(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '尚未同步';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '已同步';
  }
}

export function ControlFeedSettingsCard() {
  const urlInputId = useId();
  const pubKeyInputId = useId();
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = isControlFeedRestricted(remoteAuth);

  const { feed, refreshing, refresh } = useControlFeed();

  const [enabled, setEnabled] = useState(true);
  const [savedUrl, setSavedUrl] = useState('');
  const [urlDraft, setUrlDraft] = useState('');
  const [pubKeyDraft, setPubKeyDraft] = useState('');
  const [hasTrustedPublicKey, setHasTrustedPublicKey] = useState(false);
  const [customUrlMasked, setCustomUrlMasked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const mountedRef = useRef(true);
  const urlDirtyRef = useRef(false);
  const enabledDirtyRef = useRef(false);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    if (remoteAuth?.resolved !== true) {
      urlDirtyRef.current = false;
      enabledDirtyRef.current = false;
      setSavedUrl('');
      setUrlDraft('');
      setPubKeyDraft('');
      return undefined;
    }
    let cancelled = false;
    const restrictedNow = isControlFeedRestricted(remoteAuth);
    if (restrictedNow) {
      urlDirtyRef.current = false;
      enabledDirtyRef.current = false;
      setSavedUrl('');
      setUrlDraft('');
      setPubKeyDraft('');
    }
    (async () => {
      try {
        const res = await fetch('/api/prefs/control-feed', { cache: 'no-store' });
        if (!res.ok || cancelled || seq !== loadSeqRef.current) return;
        const data = await res.json().catch(() => null);
        if (!data || data.ok !== true || cancelled || seq !== loadSeqRef.current) return;
        if (!enabledDirtyRef.current) {
          setEnabled(data.enabled === true);
        }
        setHasTrustedPublicKey(data.hasTrustedPublicKey === true);
        setCustomUrlMasked(data.customUrlMasked === true);
        if (restrictedNow) {
          urlDirtyRef.current = false;
          enabledDirtyRef.current = false;
          setSavedUrl('');
          setUrlDraft('');
          setPubKeyDraft('');
        } else {
          const urlVal = typeof data.customUrl === 'string' ? data.customUrl : '';
          setSavedUrl(urlVal);
          if (!urlDirtyRef.current) {
            setUrlDraft(urlVal);
          }
        }
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [remoteAuth?.resolved, remoteAuth?.viaTunnel, remoteAuth?.isLocal, remoteAuth?.accessProfile]);

  const submitPrefs = async (payload, { preserveDrafts = false } = {}) => {
    if (isRestricted || saving) return false;
    setSaving(true);
    setErrorMsg('');
    setFeedback('');
    try {
      const res = await fetch('/api/prefs/control-feed', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!mountedRef.current) return false;
      if (!res.ok || !data || data.ok !== true) {
        setErrorMsg(data?.error || `保存失败 (HTTP ${res.status})`);
        return false;
      }
      // 递增 loadSeq 使此前仍在途的初始加载回包自动作废，防止迟到回包回退已保存配置
      loadSeqRef.current += 1;
      enabledDirtyRef.current = false;
      setEnabled(data.enabled === true);
      const nextUrl = typeof data.customUrl === 'string' ? data.customUrl : '';
      setSavedUrl(nextUrl);
      if (!preserveDrafts) {
        urlDirtyRef.current = false;
        setUrlDraft(nextUrl);
        setPubKeyDraft('');
      }
      setHasTrustedPublicKey(data.hasTrustedPublicKey === true);
      setCustomUrlMasked(false);
      setFeedback('已保存配置');
      void loadControlFeed();
      return true;
    } catch {
      if (mountedRef.current) setErrorMsg('保存失败，请检查服务连接后重试');
      return false;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleToggleEnabled = async () => {
    if (isRestricted || saving) return;
    enabledDirtyRef.current = true;
    const nextEnabled = !enabled;
    setEnabled(nextEnabled);
    const ok = await submitPrefs(
      {
        enabled: nextEnabled,
        customUrl: savedUrl,
      },
      { preserveDrafts: true },
    );
    if (!ok && mountedRef.current) {
      enabledDirtyRef.current = false;
      setEnabled(!nextEnabled);
    }
  };

  const handleSaveForm = async () => {
    if (isRestricted || saving) return;
    const payload = {
      enabled,
      customUrl: urlDraft.trim(),
    };
    const trimmedKey = pubKeyDraft.trim();
    if (trimmedKey !== '') {
      payload.trustedPublicKey = trimmedKey;
    }
    await submitPrefs(payload);
  };

  const handleClearPublicKey = async () => {
    if (isRestricted || saving) return;
    await submitPrefs(
      {
        enabled,
        customUrl: savedUrl,
        trustedPublicKey: '',
      },
      { preserveDrafts: true },
    );
  };

  const handleRefresh = async () => {
    if (isRestricted || refreshing || saving) return;
    setErrorMsg('');
    setFeedback('');
    const res = await refresh();
    if (!mountedRef.current) return;
    if (!res.ok) {
      setErrorMsg(res.error || '刷新失败');
    } else if (res.data) {
      applyControlFeedSnapshot(res.data);
      setFeedback('已触发同步检查');
    }
  };

  const sourceKindText = SOURCE_KIND_LABELS[feed?.sourceKind || 'none'] || '未配置';
  const statusText = STATUS_LABELS[feed?.status || (enabled ? 'unconfigured' : 'disabled')] || '未配置';
  const feedErrHint = feed?.errorCode ? (ERROR_CODE_LABELS[feed.errorCode] || feed.errorCode) : '';

  return (
    <div
      data-testid="control-feed-settings-card"
      className="bg-canvas-warm border border-canvas-deep rounded-lg"
    >
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5 flex-wrap">
            <span>推送更新与每日金句</span>
            <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-normal">
              零遥测只读
            </span>
          </div>
          <div className="text-[length:var(--fs-meta)] leading-[1.3] text-ink-faint font-body mt-0.5">
            纯静态 HTTPS 单向拉取每日金句、公告与分级更新提醒；未配置或关闭时不发外网请求。
          </div>
        </div>
        <button
          type="button"
          data-testid="control-feed-enabled-toggle"
          role="switch"
          aria-checked={enabled}
          aria-label="启用推送更新与每日金句"
          disabled={isRestricted || saving}
          onClick={handleToggleEnabled}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative disabled:opacity-50 disabled:cursor-not-allowed ${
            enabled ? 'bg-accent' : 'bg-ink-faint/30'
          }`}
          title={enabled ? '已开启' : '已关闭'}
        >
          <span
            className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${
              enabled ? 'left-[18px]' : 'left-0.5'
            }`}
          />
        </button>
      </div>

      <div className="px-3 pb-3 pt-1 border-t border-canvas-deep/50 space-y-2.5">
        {isRestricted && (
          <div
            data-testid="control-feed-restricted-notice"
            className="rounded-md border cg-tone-warn px-2.5 py-1.5 text-[length:var(--fs-meta)] leading-[1.3] font-body flex items-center gap-1.5"
          >
            <Shield size={14} className="shrink-0" />
            <span>公网受限模式下仅支持只读查看推送状态，编辑地址、公钥与手动刷新已禁用。</span>
          </div>
        )}

        <div className="space-y-1">
          <label
            htmlFor={urlInputId}
            className="block text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body"
          >
            自定义推送源地址（公网 HTTPS）
          </label>
          <input
            id={urlInputId}
            type="text"
            data-testid="control-feed-url-input"
            value={isRestricted ? '' : urlDraft}
            disabled={isRestricted || saving}
            readOnly={isRestricted}
            placeholder={
              isRestricted
                ? (customUrlMasked ? '公网访问已隐藏本机配置的自定义地址' : '未配置自定义地址')
                : '留空不拉取，例如 https://example.com/feed.json'
            }
            onChange={(e) => {
              urlDirtyRef.current = true;
              setUrlDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleSaveForm();
              }
            }}
            className="w-full px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink font-mono placeholder:text-ink-faint focus:outline-none focus:border-accent disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label
              htmlFor={pubKeyInputId}
              className="block text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body"
            >
              受信任 Ed25519 公钥（可选，Base64 SPKI，不含 PEM 头尾）
            </label>
            {hasTrustedPublicKey && (
              <span
                data-testid="control-feed-pubkey-badge"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border cg-tone-ok text-[length:var(--fs-meta)] leading-[1.2] font-body"
              >
                <ShieldCheck size={13} className="shrink-0" />
                <span>已启用签名校验</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              id={pubKeyInputId}
              type="text"
              data-testid="control-feed-pubkey-input"
              value={isRestricted ? '' : pubKeyDraft}
              disabled={isRestricted || saving}
              readOnly={isRestricted}
              placeholder={
                hasTrustedPublicKey
                  ? '已配置公钥（留空保留原值，输入新值可替换）'
                  : '留空使用明文校验模式；粘贴 44–128 位 Base64 公钥开启签名校验'
              }
              onChange={(e) => setPubKeyDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeReactKeydown(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveForm();
                }
              }}
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink font-mono placeholder:text-ink-faint focus:outline-none focus:border-accent disabled:opacity-50 disabled:cursor-not-allowed"
            />
            {hasTrustedPublicKey && (
              <button
                type="button"
                data-testid="control-feed-clear-pubkey-btn"
                disabled={isRestricted || saving}
                onClick={handleClearPublicKey}
                className="shrink-0 px-2.5 py-1.5 rounded-md border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-error hover:border-error/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                清除公钥
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
          <div
            data-testid="control-feed-status"
            className="text-[length:var(--fs-meta)] leading-[1.35] text-ink-muted font-body flex flex-wrap items-center gap-x-3 gap-y-1"
          >
            <span>来源：{sourceKindText}</span>
            <span>状态：{statusText}</span>
            <span>最近同步：{formatSyncTime(feed?.lastFetchedAt)}</span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="control-feed-save-btn"
              disabled={isRestricted || saving}
              onClick={handleSaveForm}
              className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] font-medium hover:bg-accent/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {saving ? '保存中…' : '保存配置'}
            </button>
            <button
              type="button"
              data-testid="control-feed-refresh-btn"
              disabled={isRestricted || saving || refreshing || !enabled}
              onClick={handleRefresh}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft hover:text-ink disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <RefreshCw size={13} className={refreshing ? 'animate-spin shrink-0' : 'shrink-0'} />
              <span>{refreshing ? '刷新中…' : '立即刷新'}</span>
            </button>
          </div>
        </div>

        {feedErrHint && (
          <div
            data-testid="control-feed-sync-error"
            className="text-[length:var(--fs-meta)] leading-[1.3] text-warning font-body"
          >
            {feedErrHint}
          </div>
        )}
        {feedback && (
          <div
            data-testid="control-feed-feedback"
            className="text-[length:var(--fs-meta)] leading-[1.3] text-success font-body"
          >
            {feedback}
          </div>
        )}
        {errorMsg && (
          <div
            data-testid="control-feed-error"
            className="text-[length:var(--fs-meta)] leading-[1.3] text-error font-body"
          >
            {errorMsg}
          </div>
        )}
      </div>
    </div>
  );
}

export default ControlFeedSettingsCard;
