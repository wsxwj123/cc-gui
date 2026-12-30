import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

// Tauri 的 WKWebView/WebView2 会禁用原生 window.confirm() —— 破坏性操作的确认框
// 点了没反应(confirm 同步返回 false → 直接 return)。这是之前删除会话按钮失效的根因。
// 用一个 promise-based、自挂载的 React modal 替代:任何地方 `await confirmDialog(msg)`
// 即可,返回 true/false。Esc/点击遮罩=取消,Enter/确定按钮=确认。
// testId(可选,INTERFACE §10.11⑥):给验收用例一个稳定的定位钩子 —— 根节点 + 两键。
// 不传 = DOM 与今天逐字相同(现有调用方零影响);传了只多三个 data-testid 属性,不改行为。
// okTestId(可选,r151c):确认键另用这个标识(接口文件写死了确认键的标识时用);不传照旧为 `${testId}-confirm`。
// detail(可选,r209):在正文之后另起一行追加一段,同样式。给已有确认框加一句说明而不动原句时用
// (删除会话确认框的原句与调用形态有单测逐字核对)。不传 = DOM 与今天逐字相同。
function ConfirmModal({ message, detail, danger, confirmText, cancelText, checkbox, testId, okTestId, onResolve }) {
  const [checked, setChecked] = useState(false);
  // 有 checkbox 时把勾选状态一并回传 → { confirmed, checked };否则保持布尔(向后兼容)。
  const resolve = (confirmed) => onResolve(checkbox ? { confirmed, checked } : confirmed);
  useEffect(() => {
    // 只全局监听 Escape=取消。Enter=确认交给下方按钮的 autoFocus(焦点在按钮时
    // 浏览器原生用 Enter 激活),避免 input 聚焦场景下全局 Enter 误确认危险操作。
    const onKey = (e) => {
      // stopPropagation:确认框吃掉这次 Esc,不让它继续冒到 window 上的会话级监听
      // (生成中单击 Esc 即停 —— 取消一个确认框不该顺手停掉整回合)。
      if (e.key === 'Escape') { e.stopPropagation(); resolve(false); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onResolve, checked]);

  return (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 px-4 animate-fade-in"
      onClick={() => resolve(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid={testId || undefined}
        className="w-[min(420px,calc(var(--app-w,100vw)-2rem))] rounded-panel bg-canvas border border-canvas-deep shadow-popover p-5 animate-glass-rise"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 正文可长(如代码块「运行」要把完整命令摊开给用户核对):给上限高度自己滚,
            不撑破弹窗、也不截断内容。 */}
        <div className="text-[0.8125rem] text-ink font-body whitespace-pre-wrap leading-relaxed mb-4 max-h-[calc(var(--app-h,100vh)*0.4)] overflow-y-auto">
          {message}
          {detail ? `\n${detail}` : null}
        </div>
        {checkbox && (
          <label className="flex items-start gap-2 mb-4 cursor-pointer text-[0.8125rem] text-ink-soft font-body select-none">
            <input
              type="checkbox"
              data-testid={testId ? `${testId}-checkbox` : undefined}
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 accent-red-600 shrink-0"
            />
            <span>{checkbox.label}</span>
          </label>
        )}
        <div className="flex justify-end gap-2">
          {/* danger 时焦点给取消键:队列化后弹窗一个接一个弹,若确认键 autoFocus,上一个通知弹窗
              按 Enter 关闭后下一个 danger 删除弹窗立即挂载并聚焦红键,Enter 连击/长按会未经阅读误删。 */}
          <button
            autoFocus={danger}
            data-testid={testId ? `${testId}-cancel` : undefined}
            onClick={() => resolve(false)}
            className="px-3 py-1.5 rounded-md text-[0.8125rem] text-ink-muted hover:bg-canvas-warm font-body transition-colors"
          >
            {cancelText}
          </button>
          <button
            autoFocus={!danger}
            data-testid={okTestId || (testId ? `${testId}-confirm` : undefined)}
            onClick={() => resolve(true)}
            className={`px-3 py-1.5 rounded-md text-[0.8125rem] font-body transition-colors ${danger ? 'bg-red-600 hover:bg-red-500 text-white' : 'bg-accent hover:bg-accent/90 text-on-accent'}`}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

// 并发弹窗队列化:多处同时 confirmDialog(如多个技能同时更新完成)时,若各自独立挂载
// 会完全同位重叠只见最上一个,且每个都监听 document Esc → 按一次全关、底下的通知丢失。
// 用模块级 promise 链排队:同一时刻只显示一个,确认后下一个自动弹出。
let _dialogQueue = Promise.resolve();
export function confirmDialog(message, opts) {
  const p = _dialogQueue.then(() => showConfirmDialog(message, opts));
  _dialogQueue = p.catch(() => {});
  return p;
}

function showConfirmDialog(message, { detail = null, danger = false, confirmText = '确定', cancelText = '取消', checkbox = null, testId = null, okTestId = null } = {}) {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    // 标记供别处避让:确认框的 Esc 监听在 document 冒泡阶段,更早相位的监听(如面板页
    // 的 document 捕获 Esc)必须先查这个标记再动手,否则会「底下的面板关了、确认框还在」。
    // 宿主自身铺满视口(与内层 fixed 遮罩同尺寸),避免脱离文档流的 0px 高度宿主被可视性检查误判为 hidden。
    host.dataset.cguiConfirm = '1';
    host.className = 'fixed inset-0 z-[10000]';
    document.body.appendChild(host);
    const root = createRoot(host);
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      root.unmount();
      host.remove();
      resolve(result);
    };
    root.render(
      <ConfirmModal
        message={message}
        detail={detail}
        danger={danger}
        confirmText={confirmText}
        cancelText={cancelText}
        checkbox={checkbox}
        testId={testId}
        okTestId={okTestId}
        onResolve={finish}
      />
    );
  });
}
