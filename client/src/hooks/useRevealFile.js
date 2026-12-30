import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '../stores/sessionStore.js';
import { canRevealLocalPath, isRevealAllowed, revealFileOnDisk } from '../utils/revealFile.js';

/**
 * 统一「打开所在路径」React Hook：
 * - 响应式订阅 remoteAuth，严格 Fail-Closed；
 * - 通过递增序号 reqSeqRef 与 mountedRef 消除在途切文件 / 组件卸载竞态：
 *   切文件或禁用时立即清错误并解锁新文件按钮，旧请求晚返回自动丢弃，绝不覆写当前文件提示；
 * - 支持可选 customReveal（如 ImagePanel 复用 POST /api/image/reveal）与 onSuccess / onError 回调。
 */
export function useRevealFile(filePath, {
  enabled = true,
  allowReveal = true,
  customReveal = null,
  onSuccess = null,
  onError = null,
} = {}) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const hasCustomReveal = typeof customReveal === 'function';
  const canReveal = Boolean(
    enabled
    && allowReveal
    && isRevealAllowed(remoteAuth)
    && canRevealLocalPath(filePath, remoteAuth, { allowTempUpload: hasCustomReveal }),
  );

  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState('');
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const inFlightSeqRef = useRef(0);
  const callbacksRef = useRef({ customReveal, onSuccess, onError });
  callbacksRef.current = { customReveal, onSuccess, onError };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      inFlightSeqRef.current = 0;
    };
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    inFlightSeqRef.current = 0;
    setRevealing(false);
    setRevealError('');
  }, [filePath, enabled, allowReveal]);

  const clearRevealError = useCallback(() => {
    setRevealError('');
  }, []);

  const triggerReveal = useCallback(async () => {
    if (!canReveal || typeof filePath !== 'string' || !filePath.trim()) return null;
    if (inFlightSeqRef.current !== 0) return null;
    const seq = ++reqSeqRef.current;
    inFlightSeqRef.current = seq;
    setRevealing(true);
    setRevealError('');
    try {
      const fn = callbacksRef.current.customReveal;
      let res;
      if (typeof fn === 'function') {
        try {
          const raw = await fn(filePath);
          res = raw && typeof raw === 'object'
            ? { ok: Boolean(raw.ok), error: typeof raw.error === 'string' ? raw.error : '' }
            : { ok: false, error: '定位文件失败' };
        } catch {
          res = { ok: false, error: '定位文件失败：网络异常' };
        }
      } else {
        res = await revealFileOnDisk(filePath);
      }
      if (!mountedRef.current || reqSeqRef.current !== seq) return null;
      inFlightSeqRef.current = 0;
      setRevealing(false);
      if (res.ok) {
        callbacksRef.current.onSuccess?.(res);
      } else {
        const msg = res.error || '定位文件失败';
        setRevealError(msg);
        callbacksRef.current.onError?.(msg, res);
      }
      return res;
    } catch {
      if (!mountedRef.current || reqSeqRef.current !== seq) return null;
      inFlightSeqRef.current = 0;
      setRevealing(false);
      const msg = '定位文件失败：网络异常';
      setRevealError(msg);
      callbacksRef.current.onError?.(msg, { ok: false, error: msg });
      return { ok: false, error: msg };
    }
  }, [canReveal, filePath]);

  return {
    canReveal,
    revealing,
    revealError,
    clearRevealError,
    triggerReveal,
  };
}
