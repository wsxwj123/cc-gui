// r331b: 本机 Chrome/Edge 白名单资料导入对话框（透明展示安全边界、topSitesSource 与跳过原因）。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Download, Loader2, ShieldCheck, X } from './Icon.jsx';
import { isImeKeydown } from '../utils/imeGuard.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import {
  mbApplyImport,
  mbGetImportSources,
  mbPreviewImport,
} from '../utils/managedBrowserApi.js';

export function BrowserImportModal({ open, profileId = 'default', onClose, onImported }) {
  const [sources, setSources] = useState([]);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [loadingSources, setLoadingSources] = useState(false);
  const [preview, setPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  // 用户定案选型 A：默认只勾选书签与基础偏好，常用站点与扩展清单由用户手动勾选
  const [items, setItems] = useState({
    bookmarks: true,
    preferences: true,
    topSites: false,
    extensions: false,
  });

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Esc 捕获关闭（先过输入法守卫且避让确认框）
  useEffect(() => {
    if (!open) return undefined;
    const onEsc = (e) => {
      if (isImeKeydown(e)) return;
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-cgui-confirm="1"]')) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onCloseRef.current?.();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError('');
    setLoadingSources(true);
    mbGetImportSources()
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.sources) ? res.sources : [];
        setSources(list);
        if (list.length > 0) {
          setSelectedSourceId((prev) => (list.some((s) => s.sourceId === prev) ? prev : list[0].sourceId));
        } else {
          setSelectedSourceId('');
          setPreview(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || '扫描本机浏览器资料源失败');
      })
      .finally(() => {
        if (!cancelled) setLoadingSources(false);
      });
    return () => { cancelled = true; };
  }, [open]);

  useEffect(() => {
    if (!open || !selectedSourceId) return;
    let cancelled = false;
    setLoadingPreview(true);
    setError('');
    mbPreviewImport(selectedSourceId, profileId)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview(null);
          setError(err?.message || '预览本机资料失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => { cancelled = true; };
  }, [open, selectedSourceId, profileId]);

  const toggleItem = useCallback((key) => {
    setItems((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleApply = useCallback(async () => {
    if (!selectedSourceId) return;
    if (!items.bookmarks && !items.preferences && !items.topSites && !items.extensions) {
      setError('请至少选择一项要导入的内容');
      return;
    }
    setApplying(true);
    setError('');
    try {
      const res = await mbApplyImport({
        sourceId: selectedSourceId,
        profileId,
        items,
        restartIfRunning: false,
      });
      onImported?.(res);
      onClose?.();
    } catch (err) {
      if (err?.code === 'MB_BROWSER_RUNNING') {
        const ok = await confirmDialog(
          '专属工作浏览器正在运行，导入书签或偏好设置需要短暂关闭并自动重启浏览器窗口。是否继续？',
          { confirmText: '关闭并导入', cancelText: '取消', testId: 'mb-import-restart-confirm' },
        );
        if (ok) {
          try {
            const res = await mbApplyImport({
              sourceId: selectedSourceId,
              profileId,
              items,
              restartIfRunning: true,
            });
            onImported?.(res);
            onClose?.();
            return;
          } catch (retryErr) {
            setError(retryErr?.message || '重启导入失败');
          }
        }
      } else {
        setError(err?.message || '导入失败');
      }
    } finally {
      setApplying(false);
    }
  }, [selectedSourceId, profileId, items, onImported, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const summary = preview?.summary;
  const skipped = Array.isArray(preview?.skipped) ? preview.skipped : [];
  const topSitesSourceLabel = summary?.topSitesSource === 'top_sites'
    ? '来源：Top Sites'
    : summary?.topSitesSource === 'history'
      ? '来源：History 回退'
      : '来源：无可用数据';

  return createPortal(
    <div
      data-cgui-mb-import-modal="1"
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/45 px-4 animate-fade-in"
      onClick={() => onClose?.()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="导入本机浏览器资料"
        data-testid="mb-import-modal"
        className="w-[min(500px,calc(var(--app-w,100vw)-2rem))] max-h-[85%] flex flex-col rounded-panel bg-canvas border border-canvas-deep shadow-popover overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-canvas-deep">
          <div className="flex items-center gap-2 min-w-0">
            <Download size={15} className="text-accent shrink-0" />
            <h3 className="text-sm font-medium text-ink truncate">导入本机浏览器白名单资料</h3>
          </div>
          <button
            type="button"
            onClick={() => onClose?.()}
            className="p-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm transition-colors"
            aria-label="关闭导入对话框"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3 text-xs font-body">
          <div className="flex items-start gap-2 rounded-md border border-canvas-deep bg-canvas-warm/70 p-2.5 text-ink-soft leading-relaxed">
            <ShieldCheck size={15} className="text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-medium text-ink">安全边界说明（只读白名单）</div>
              <p className="mt-0.5">
                仅从本机 Chrome / Edge 资料夹只读提取以下白名单项目，绝不读取、复制或解密 Cookies、已存密码、自动填充数据、钥匙串或账号登录凭据，也不会修改源浏览器目录。
              </p>
            </div>
          </div>

          {loadingSources ? (
            <div className="flex items-center gap-2 py-6 justify-center text-ink-muted">
              <Loader2 size={14} className="animate-spin" />
              <span>正在扫描本机浏览器资料源…</span>
            </div>
          ) : sources.length === 0 ? (
            <div className="rounded-md border border-canvas-deep p-4 text-center text-ink-muted">
              未检测到可导入的 Chrome 或 Edge 资料目录。
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <label className="block text-[0.75rem] font-medium text-ink-soft">选择来源资料夹</label>
                <div className="space-y-1">
                  {sources.map((src) => {
                    const active = src.sourceId === selectedSourceId;
                    return (
                      <button
                        key={src.sourceId}
                        type="button"
                        onClick={() => setSelectedSourceId(src.sourceId)}
                        className={`w-full text-left px-3 py-2 rounded-md border transition-colors flex items-center justify-between gap-2 ${
                          active
                            ? 'border-accent bg-accent/10 text-ink'
                            : 'border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-medium truncate">{src.browserName} · {src.displayName}</div>
                          <div className="text-[0.6875rem] text-ink-muted truncate">{src.profileName}</div>
                        </div>
                        {active && <CheckCircle2 size={14} className="text-accent shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[0.75rem] font-medium text-ink-soft">选择白名单项目</span>
                  {loadingPreview && (
                    <span className="inline-flex items-center gap-1 text-[0.6875rem] text-ink-muted">
                      <Loader2 size={12} className="animate-spin" /> 统计中…
                    </span>
                  )}
                </div>

                <label className="flex items-start gap-2 p-2 rounded border border-canvas-deep hover:bg-canvas-warm/50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={items.bookmarks}
                    onChange={() => toggleItem('bookmarks')}
                    className="mt-0.5 accent-accent"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-ink">书签（增量归入独立导入文件夹）</div>
                    <div className="text-[0.6875rem] text-ink-muted">
                      {summary ? `共 ${summary.bookmarksCount} 条合法 http/https 书签，不覆盖既有书签` : '仅放行 http/https 链接'}
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2 p-2 rounded border border-canvas-deep hover:bg-canvas-warm/50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={items.preferences}
                    onChange={() => toggleItem('preferences')}
                    className="mt-0.5 accent-accent"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-ink">外观与基础偏好（脱敏 7 项叶键）</div>
                    <div className="text-[0.6875rem] text-ink-muted">
                      {summary ? `可合并 ${summary.preferencesKeys?.length || 0} 项白名单偏好` : '仅提取语言、书签栏、主页按钮、主题与下载提示'}
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2 p-2 rounded border border-canvas-deep hover:bg-canvas-warm/50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={items.topSites}
                    onChange={() => toggleItem('topSites')}
                    className="mt-0.5 accent-accent"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-ink">常用站点 Top 20（剥离查询参数与凭据）</div>
                    <div className="text-[0.6875rem] text-ink-muted">
                      {summary ? `${summary.topSitesCount} 条（${topSitesSourceLabel}）` : '可选导入，仅保留 origin 与路径'}
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2 p-2 rounded border border-canvas-deep hover:bg-canvas-warm/50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={items.extensions}
                    onChange={() => toggleItem('extensions')}
                    className="mt-0.5 accent-accent"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-ink">已装扩展名称清单（官方商店安装指引）</div>
                    <div className="text-[0.6875rem] text-ink-muted">
                      {summary ? `共 ${summary.extensionsCount} 个扩展指引（不复制扩展源码）` : '仅记录名称、版本与官方商店链接'}
                    </div>
                  </div>
                </label>
              </div>

              {skipped.length > 0 && (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[0.6875rem] text-ink-soft">
                  <div className="flex items-center gap-1 font-medium text-ink mb-0.5">
                    <AlertTriangle size={12} className="text-amber-600 shrink-0" />
                    <span>部分项目已跳过</span>
                  </div>
                  <div className="break-all">{skipped.join('、')}</div>
                </div>
              )}
            </>
          )}

          {error && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-2 text-red-600">
              {error}
            </div>
          )}
        </div>

        <div className="shrink-0 flex items-center justify-end gap-2 px-4 py-3 border-t border-canvas-deep bg-canvas-warm/30">
          <button
            type="button"
            onClick={() => onClose?.()}
            className="px-3 py-1.5 rounded-md text-xs text-ink-muted hover:bg-canvas-warm transition-colors"
          >
            取消
          </button>
          <button
            type="button"
            disabled={applying || loadingSources || !selectedSourceId}
            onClick={handleApply}
            data-testid="mb-import-confirm-btn"
            className="px-3 py-1.5 rounded-md text-xs font-medium bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50 transition-colors inline-flex items-center gap-1.5"
          >
            {applying && <Loader2 size={12} className="animate-spin" />}
            <span>确认导入</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
