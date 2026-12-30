// r362: 共享组件「消息中网页链接打开方式」—— 由 SettingsPanel（常规页）与 BrowserSettingsTab（浏览器页）单向共同导入，消除循环依赖并保持同源双向同步。
import React, { useSyncExternalStore } from 'react';
import {
  getChatWebLinkMode,
  setChatWebLinkMode,
  subscribeChatWebLinkMode,
} from '../utils/chatLinks.js';

const CHAT_WEB_LINK_MODE_OPTIONS = Object.freeze([
  { id: 'ask', testId: 'chat-link-mode-ask', label: '每次询问', desc: '点击链接时在旁弹出轻量气泡，自由选择内置或外部浏览器' },
  { id: 'builtin', testId: 'chat-link-mode-builtin', label: '默认内置浏览器', desc: '点击网页链接直接于右侧内置浏览器面板打开' },
  { id: 'external', testId: 'chat-link-mode-external', label: '默认外部浏览器', desc: '点击网页链接直接调用系统默认浏览器打开' },
]);

export function ChatWebLinkModePicker({ embedded = false } = {}) {
  const mode = useSyncExternalStore(
    subscribeChatWebLinkMode,
    getChatWebLinkMode,
    () => 'ask',
  );
  const currentOpt = CHAT_WEB_LINK_MODE_OPTIONS.find((o) => o.id === mode) || CHAT_WEB_LINK_MODE_OPTIONS[0];
  return (
    <div className={embedded ? 'space-y-2.5' : 'settings-group-card space-y-2.5'}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">消息中网页链接打开方式</span>
            <span
              className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1 py-0.5 rounded border font-body cg-tone-ok"
              title="该设置的生效时机"
            >
              即时
            </span>
          </div>
          <div className="text-[length:var(--fs-meta)] text-ink-faint font-body mt-0.5 leading-snug">
            控制点击正文中网页链接的默认打开方式。
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5" role="group" aria-label="消息中网页链接打开方式">
        {CHAT_WEB_LINK_MODE_OPTIONS.map((opt) => {
          const active = mode === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              data-testid={opt.testId}
              aria-pressed={active}
              onClick={() => setChatWebLinkMode(opt.id)}
              className={`px-2.5 py-1.5 rounded-control text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body border transition-colors text-center ${
                active
                  ? 'bg-accent-subtle text-accent border-accent/50 font-medium'
                  : 'bg-canvas text-ink-muted border-canvas-deep hover:text-ink hover:bg-canvas-warm'
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
      <div className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-snug">
        {currentOpt.desc}
      </div>
    </div>
  );
}
