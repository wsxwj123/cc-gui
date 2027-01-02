import React, { useCallback, useEffect, useState } from 'react';
import { getCuGrantToken } from '../utils/cuGrantToken.js';
import { useStore } from '../stores/sessionStore.js';

// r250 T5:电脑操控确认卡(模型调 request_access 时在该会话对话区底部弹出)。
// 数据来源:WS 事件 cu:access-request / cu:access-resolved + 挂载/重连时 GET /computer-use/access/pending。
// 按 sessionId 归属当前会话;同一会话服务端同时只给一张活动卡。
const CLIPBOARD_NAME = '读写剪贴板';
const BROWSER_NAME = '使用已登录的浏览器（会带上你的登录状态）';

// r250:与服务端 sanitizeDisplayText 同口径的展示清洗(双保险):剔除非空白控制符/格式符(含 bidi、零宽)/
// 行段分隔符,空白控制符与连续空白折叠为单个空格,trim,按码点截断 200 加省略号。
function reasonShown(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw
    .replace(/[\t\n\v\f\r\u0085]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const chars = Array.from(text);
  return chars.length > 200 ? `${chars.slice(0, 200).join('')}…` : text;
}

export function CuAccessCard({ sessionId = null }) {
  const [card, setCard] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isLocalCu = remoteAuth?.resolved === true && remoteAuth?.isLocal === true;
  const sid = typeof sessionId === 'string' ? sessionId : '';

  useEffect(() => {
    let cancelled = false;
    setCard(null);
    setErr('');
    setBusy(false);
    if (!sid || !isLocalCu) return undefined;
    const load = () => {
      const headers = {};
      const token = getCuGrantToken();
      if (token) headers['X-CGUI-Grant-Token'] = token;
      fetch(`/api/computer-use/access/pending?sessionId=${encodeURIComponent(sid)}`, { headers })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (cancelled || !d) return;
          const list = Array.isArray(d.requests) ? d.requests : [];
          const mine = list.find((r) => r && r.sessionId === sid);
          if (mine) setCard(mine);
        })
        .catch(() => { /* 断线时由重连事件补拉 */ });
    };
    load();
    const onRequest = (e) => {
      const p = e?.detail;
      if (!cancelled && p && p.sessionId === sid) { setErr(''); setCard(p); }
    };
    const onResolved = (e) => {
      const p = e?.detail;
      if (!p) return;
      setCard((prev) => (prev && prev.id === p.id ? null : prev));
    };
    const onReconnect = () => load();
    window.addEventListener('cgui:cu:access-request', onRequest);
    window.addEventListener('cgui:cu:access-resolved', onResolved);
    window.addEventListener('cgui:ws-reconnected', onReconnect);
    // r250:确认卡 effect 可能早于原生窗口取得面板凭证,挂载那次拉取拿 403;凭证就绪后补拉一次。
    window.addEventListener('cgui:cu-grant-token', onReconnect);
    return () => {
      cancelled = true;
      window.removeEventListener('cgui:cu:access-request', onRequest);
      window.removeEventListener('cgui:cu:access-resolved', onResolved);
      window.removeEventListener('cgui:ws-reconnected', onReconnect);
      window.removeEventListener('cgui:cu-grant-token', onReconnect);
    };
  }, [sid, isLocalCu]);

  const respond = useCallback(async (decision) => {
    if (!card || busy) return;
    setBusy(true);
    setErr('');
    const headers = { 'Content-Type': 'application/json' };
    if (decision !== 'deny') {
      const token = getCuGrantToken();
      if (token) headers['X-CGUI-Grant-Token'] = token;
    }
    try {
      const r = await fetch(`/api/computer-use/access/respond/${encodeURIComponent(card.id)}`, {
        method: 'POST', headers, body: JSON.stringify({ decision }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok !== true) throw new Error(d?.error || `HTTP ${r.status}`);
      setCard((prev) => (prev && prev.id === card.id ? null : prev));
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }, [card, busy]);

  if (!card || !sid || card.sessionId !== sid) return null;
  const reason = reasonShown(card.reason);
  const items = Array.isArray(card.items) ? card.items : [];
  return (
    <div className="px-6 pb-2 max-w-[var(--content-max)] mx-auto w-full">
      <div
        data-testid="cu-access-card"
        data-request-id={card.id}
        className="rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden"
      >
        <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-amber-500/10">
          <div data-testid="cu-access-title" className="text-[0.8125rem] font-medium text-ink flex-1">
            AI 请求操控以下内容
          </div>
        </div>
        <div className="px-4 py-3 space-y-2">
          {reason && (
            <div data-testid="cu-access-reason" className="text-[0.8125rem] text-ink-muted leading-snug break-words">
              {`理由：${reason}`}
            </div>
          )}
          <div className="space-y-1.5">
            {items.map((item, idx) => {
              const forbidden = Boolean(item.forbidden);
              const kind = item.kind;
              const name = item.name || (kind === 'clipboard' ? CLIPBOARD_NAME : kind === 'browserProfile' ? BROWSER_NAME : '');
              return (
                <div
                  key={`${kind}:${item.id}:${idx}`}
                  data-testid="cu-access-item"
                  data-kind={kind}
                  {...(forbidden ? { 'data-forbidden': 'true' } : {})}
                  className="rounded-md border border-canvas-deep bg-canvas-warm px-3 py-2 text-[0.8125rem] text-ink"
                >
                  {forbidden ? (
                    <div className="text-rose-700">{`${name} · 不可授权：${item.forbidden.label || ''}`}</div>
                  ) : kind === 'app' ? (
                    <>
                      <div className="font-medium">{name}</div>
                      <div className="text-[0.75rem] text-ink-faint font-mono break-all">{item.id}</div>
                    </>
                  ) : (
                    <div>{name || (kind === 'clipboard' ? CLIPBOARD_NAME : BROWSER_NAME)}</div>
                  )}
                </div>
              );
            })}
          </div>
          {err && <div className="text-[0.75rem] text-rose-600 leading-snug break-words">{err}</div>}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              data-testid="cu-access-always"
              disabled={busy}
              onClick={() => respond('always')}
              className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-on-accent bg-accent hover:opacity-90 disabled:opacity-50"
            >
              以后都允许
            </button>
            <button
              type="button"
              data-testid="cu-access-session"
              disabled={busy}
              onClick={() => respond('session')}
              className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-accent border border-accent/40 hover:bg-accent/10 disabled:opacity-50"
            >
              只这个会话
            </button>
            <button
              type="button"
              data-testid="cu-access-deny"
              disabled={busy}
              onClick={() => respond('deny')}
              className="ml-auto px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted border border-canvas-deep hover:bg-canvas-warm disabled:opacity-50"
            >
              拒绝
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
