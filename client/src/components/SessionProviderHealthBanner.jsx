// r376: 会话级服务商存储损坏 / 本机摘要密钥损坏全局顶部告警横幅。
// 契约 §4：
// - 绑定存储损坏：顶部醒目告警并引导用户显式确认重置（经 confirmDialog，零原生弹窗）；
// - 摘要密钥损坏：提示排查修复 ~/.claude-gui/provider-fp.key，严禁展示重置绑定表按钮。
import React, { useState } from 'react';
import { AlertTriangle, Loader2 } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';

export function SessionProviderHealthBanner() {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const alertKind = useStore((s) => s.sessionProviderAlert);
  const [resetting, setResetting] = useState(false);

  const isLocalAllowed = remoteAuth?.resolved === true
    && remoteAuth?.viaTunnel !== true
    && remoteAuth?.isLocal === true;

  if (!isLocalAllowed || !alertKind) return null;

  if (alertKind === 'fp_key_corrupt') {
    return (
      <div
        role="alert"
        data-testid="provider-key-corrupt-banner"
        className="fixed top-2 left-1/2 -translate-x-1/2 z-[10080] w-[min(680px,calc(var(--app-w,100%)-24px))] px-3.5 py-2.5 rounded-panel border border-error/50 bg-[var(--cgui-surface-opaque)] shadow-popover flex items-center gap-2.5 text-ink"
      >
        <AlertTriangle size={16} className="shrink-0 text-error" />
        <div className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
          本机服务商摘要密钥异常（~/.claude-gui/provider-fp.key），请排查并修复密钥文件后重试。
        </div>
        <button
          type="button"
          onClick={() => {
            useStore.getState().setSessionProviderAlert(null);
            window.dispatchEvent(new CustomEvent('cgui:session-provider-refresh'));
          }}
          className="shrink-0 px-2.5 py-1 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink hover:bg-canvas-warm"
        >
          重新检测
        </button>
      </div>
    );
  }

  if (alertKind === 'store_corrupt') {
    const handleReset = async () => {
      if (resetting) return;
      const ok = await confirmDialog(
        '确认重置会话服务商绑定表吗？原损坏文件会保留备份，重置后全部会话将恢复跟随全局默认服务商。',
        { danger: true, confirmText: '确认重置', cancelText: '取消' },
      );
      if (!ok) return;
      setResetting(true);
      try {
        const r = await fetch('/api/sessions/provider-bindings/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirmReset: true }),
        });
        const d = await r.json().catch(() => null);
        if (r.ok && d?.ok) {
          useStore.getState().clearSessionProviderStates();
          useStore.getState().setSessionProviderAlert(null);
          window.dispatchEvent(new CustomEvent('cgui:session-provider-refresh'));
          return;
        }
        await confirmDialog(d?.error || `重置失败（HTTP ${r.status}）`, { confirmText: '知道了' });
      } catch (err) {
        await confirmDialog(`重置失败：${err?.message || '网络异常'}`, { confirmText: '知道了' });
      } finally {
        setResetting(false);
      }
    };

    return (
      <div
        role="alert"
        data-testid="provider-store-corrupt-banner"
        className="fixed top-2 left-1/2 -translate-x-1/2 z-[10080] w-[min(680px,calc(var(--app-w,100%)-24px))] px-3.5 py-2.5 rounded-panel border border-error/50 bg-[var(--cgui-surface-opaque)] shadow-popover flex items-center gap-2.5 text-ink"
      >
        <AlertTriangle size={16} className="shrink-0 text-error" />
        <div className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
          会话服务商绑定存储已损坏，为防止误走全局服务商已暂停使用绑定配置，请确认重置绑定表。
        </div>
        <button
          type="button"
          disabled={resetting}
          onClick={() => void handleReset()}
          className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-control bg-error text-white text-[length:var(--fs-ui)] leading-[1.2] font-medium hover:opacity-90 disabled:opacity-50"
        >
          {resetting && <Loader2 size={14} className="animate-spin" />}
          <span>重置绑定表</span>
        </button>
      </div>
    );
  }

  return null;
}
