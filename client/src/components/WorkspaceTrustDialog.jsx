// r249a「信任此工作区？」框。由 utils/workspaceTrust.js 的 ensureWorkspaceTrusted 打开;默认按钮是「取消」,Esc 等于取消。
import React, { useEffect, useRef, useState } from 'react';
import { registerTrustDialogOpener, registerTrustDialogCloser, postWorkspaceTrust, fetchWorkspaceTrust } from '../utils/workspaceTrust';
import { isImeKeydown } from '../utils/imeGuard.js';

const NATIVE_UNVERIFIED = '命令行未认这条信任记录。当前桌面应用内可用，命令行里仍会询问。';

export default function WorkspaceTrustDialog() {
  const [state, setState] = useState(null); // { info, resolve, busy, error }
  const [toast, setToast] = useState('');
  const cancelRef = useRef(null);
  const stateRef = useRef(null);
  const putState = (next) => { stateRef.current = next; setState(next); };
  useEffect(() => registerTrustDialogOpener((info) => new Promise((resolve) => {
    stateRef.current?.resolve(false);
    putState({ info, resolve, busy: false, error: '' });
  })), []);
  useEffect(() => { if (state) cancelRef.current?.focus(); }, [state?.info]);
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(''), 8000);
    return () => clearTimeout(t);
  }, [toast]);
  const close = (value) => {
    const s = stateRef.current;
    stateRef.current = null;
    if (s) s.resolve(value);
    setState(null);
  };
  // r249-20:等待用户选择(非 busy)时可被输入框停止键取消——等同点「取消」:close(false) 让发送方按 403 收尾。
  const closer = () => {
    const s = stateRef.current;
    if (!s) return 'none';
    if (s.busy) return 'busy';
    close(false);
    return 'cancelled';
  };
  useEffect(() => registerTrustDialogCloser(closer), []);
  useEffect(() => {
    if (!state) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (isImeKeydown(e)) return;
      const cur = stateRef.current;
      if (cur) {
        e.preventDefault();
        e.stopPropagation();
        if (!cur.busy) close(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [state]);

  const onTrust = async () => {
    const cur = stateRef.current;
    if (!cur) return;
    const { info } = cur;
    putState({ ...cur, busy: true, error: '' });
    let r = null;
    try { r = await postWorkspaceTrust(info.directory, info.root); } catch { /* 网络失败 */ }
    if (r?.ok) {
      if (r.body?.nativeVerified === false) setToast(NATIVE_UNVERIFIED);
      close(true);
      return;
    }
    if (r?.body?.code === 'TRUST_SCOPE_CHANGED') {
      // 根变了(比如刚在这里建了 git 仓库):按新的判定重新显示,请用户再确认一次
      const fresh = await fetchWorkspaceTrust(info.directory);
      if (fresh?.trusted) { close(true); return; }
      if (fresh) {
        const latest = stateRef.current;
        if (latest) putState({ ...latest, info: fresh, busy: false, error: '信任范围已变化，请核对后重新确认。' });
        return;
      }
    }
    const latest = stateRef.current;
    if (latest) putState({ ...latest, busy: false, error: r?.body?.error || '信任没有写入，请重试。' });
  };

  const info = state?.info;
  const inGit = !!info && (info.inGit || info.root !== info.directory);
  return (
    <>
      {state && (
        <div data-cgui-trust-dialog="1" className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40" onMouseDown={(e) => { if (e.target === e.currentTarget && !state.busy) close(false); }}>
          <div role="dialog" aria-modal="true" aria-labelledby="cgui-trust-title" className="w-[min(560px,calc(var(--app-w,100vw)*0.92))] rounded-panel bg-canvas p-5 shadow-popover border border-canvas-deep/60 font-body text-ink">
            <h2 id="cgui-trust-title" className="text-[0.9375rem] font-semibold mb-3">信任此工作区？</h2>
            <div className="text-[0.8125rem] font-mono break-all rounded-md bg-canvas-warm px-2.5 py-1.5 mb-3">{info.directory}</div>
            {info.isHome ? (
              <p className="text-[0.8125rem] mb-2 text-ink-soft">这是家目录。信任只在当前桌面应用本次运行期间有效，不保存。</p>
            ) : info.rootIsHome ? (
              <p className="text-[0.8125rem] mb-2 text-ink-soft">此仓库包含你的家目录。信任后，家目录里没有单独建仓的文件夹都算已信任，包括以后加入的。</p>
            ) : inGit ? (
              <p className="text-[0.8125rem] mb-2 text-ink-soft">{`此文件夹属于 git 仓库 ${info.root}。信任作用于整个仓库，包括以后加入的内容。`}</p>
            ) : null}
            <p className="text-[0.8125rem] leading-relaxed text-ink-soft">
              信任后，会话可以读取、修改、执行这里的文件，工作区设置（钩子、MCP 服务器、权限规则、辅助命令）生效。来源不明的文件夹，先查看内容再信任。
              {info.isHome ? '' : `信任记录写入 ${info.configPath}，与命令行共用。`}
            </p>
            {state.error && <p className="mt-3 text-[0.8125rem] text-red-600">{state.error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button ref={cancelRef} type="button" disabled={state.busy} onClick={() => close(false)} className="px-3.5 py-1.5 rounded-md text-[0.8125rem] border border-canvas-deep hover:bg-canvas-warm">取消</button>
              <button type="button" disabled={state.busy} onClick={onTrust} className="px-3.5 py-1.5 rounded-md text-[0.8125rem] bg-accent text-white hover:bg-accent-hover disabled:opacity-60">信任</button>
            </div>
          </div>
        </div>
      )}
      {toast && (
        <div role="status" className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[10100] rounded-lg bg-canvas border border-canvas-deep/60 shadow-popover px-4 py-2 text-[0.8125rem] font-body text-ink">{toast}</div>
      )}
    </>
  );
}
