// r332: 内置精选中文技能只读预览弹窗（无障碍焦点陷阱、关闭还焦、IME 组字 Esc 保护、纯文本零 HTML 注入）。
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, FileText, Loader2, ShieldCheck, X } from './Icon.jsx';
import { copyText } from '../utils/clipboard.js';
import { isImeKeydown } from '../utils/imeGuard.js';

const FOCUSABLE_SEL = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function SkillPreviewModal({ skill, content, loading, error, onClose }) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const closeBtnRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const composingRef = useRef(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);

  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  // 打开时保存原焦点，关闭/卸载时归还；初始聚焦关闭按钮
  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    return () => {
      if (prevFocused && prevFocused.isConnected) {
        try { prevFocused.focus(); } catch { /* ignore */ }
      }
    };
  }, []);

  // Esc 监听（先过 isImeKeydown 与 compositionstart/end 保护，并避让嵌套 confirmDialog）
  useEffect(() => {
    const onCompStart = () => { composingRef.current = true; };
    const onCompEnd = () => { composingRef.current = false; };
    const onEsc = (e) => {
      if (e.key === 'Tab') {
        const root = dialogRef.current;
        if (!root) return;
        const nodes = [...root.querySelectorAll(FOCUSABLE_SEL)].filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (!nodes.length) {
          e.preventDefault();
          root.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!root.contains(document.activeElement)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key !== 'Escape') return;
      if (isImeKeydown(e) || composingRef.current) {
        e.stopPropagation();
        return;
      }
      if (document.querySelector('[data-cgui-confirm="1"]')) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current?.();
    };
    // 挂在 window 捕获相位（早于 App.jsx 的 document 捕获面板关闭监听），确保弹窗优先吃掉 Esc 且不越级关闭右侧面板
    window.addEventListener('compositionstart', onCompStart, true);
    window.addEventListener('compositionend', onCompEnd, true);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      window.removeEventListener('compositionstart', onCompStart, true);
      window.removeEventListener('compositionend', onCompEnd, true);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, []);

  const handleCopy = async () => {
    if (!content) return;
    if (await copyText(content)) {
      clearTimeout(copyTimerRef.current);
      setCopied(true);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  };

  return createPortal(
    <div
      data-cgui-submodal="1"
      className="fixed inset-0 z-[9500] flex items-center justify-center bg-black/40 px-4 py-6 animate-fade-in"
      onClick={() => onClose?.()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="skill-preview-modal"
        className="w-[min(640px,calc(var(--app-w,100vw)-2rem))] max-h-[calc(var(--app-h,100dvh)*0.82)] flex flex-col rounded-panel bg-canvas border border-canvas-deep shadow-popover animate-glass-rise overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
      >
        <div className="shrink-0 flex items-center gap-2 px-4 py-3 border-b border-canvas-deep bg-canvas-warm">
          <FileText size={16} className="text-accent shrink-0" />
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="text-[14px] font-medium text-ink font-body truncate">
              {skill?.title || skill?.name || skill?.id || '技能预览'}
            </h3>
            <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[12px] text-ink-faint font-mono">
              <span>/{skill?.id}</span>
              {skill?.version && <span>v{skill.version}</span>}
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border cg-tone-ok font-body text-[12px]">
                <ShieldCheck size={12} />官方内置验签
              </span>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={() => onClose?.()}
            aria-label="关闭预览"
            className="shrink-0 p-1.5 rounded-md text-ink-muted hover:text-ink hover:bg-canvas-deep transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4" aria-live="polite">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-ink-faint font-body">
              <Loader2 size={15} className="animate-spin" />正在加载 SKILL.md 正文…
            </div>
          ) : error ? (
            <div className="rounded-lg border cg-tone-err p-3 text-[13px] font-body break-words">
              {error}
            </div>
          ) : (
            <pre className="text-[12px] leading-relaxed font-mono text-ink whitespace-pre-wrap break-words bg-canvas-warm border border-canvas-deep rounded-lg p-3">
              {content || ''}
            </pre>
          )}
        </div>

        <div className="shrink-0 flex items-center justify-end gap-2 px-4 py-3 border-t border-canvas-deep bg-canvas-warm">
          <button
            type="button"
            onClick={handleCopy}
            disabled={!content || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep text-[13px] text-ink-muted hover:text-ink hover:bg-canvas-deep transition-colors disabled:opacity-40"
          >
            {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
            {copied ? '已复制' : '复制正文'}
          </button>
          <button
            type="button"
            onClick={() => onClose?.()}
            className="px-3.5 py-1.5 rounded-md bg-accent text-on-accent text-[13px] font-medium hover:bg-accent/90 transition-colors"
          >
            关闭
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
