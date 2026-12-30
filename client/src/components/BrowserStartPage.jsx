// r362: 内置浏览器清爽起始页（零科普说明书、零常驻 148px 验签底栏；实时双栈开发服务探测 + 快捷端口 + 已导入站点 + 最近访问 + 按需缺核修复条）。
import React from 'react';
import {
  AlertTriangle,
  Download,
  Globe,
  RefreshCw,
  Settings,
  X,
} from './Icon.jsx';

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MiB`;
}

export function BrowserStartPage({
  devServers = [],
  devServersLoading = false,
  quickPorts = [],
  recentUrls = [],
  importedTopSites = [],
  kernel = null,
  statusLoaded = false,
  dlActive = false,
  dlState = 'idle',
  progress = null,
  busyAction = '',
  onOpenUrl,
  onOpenManagedUrl,
  onRemoveRecentUrl,
  onRefreshDevServers,
  onStartDownload,
  onCancelDownload,
  onOpenHomepageSettings,
  onOpenEngineSettings,
  className = '',
}) {
  const needsKernelBanner = Boolean(dlActive || (statusLoaded && kernel && !kernel.available));
  const dlPct = progress?.totalBytes > 0
    ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
    : 0;

  return (
    <div
      data-testid="browser-start-guide"
      className={`flex-1 min-h-0 overflow-y-auto bg-canvas px-4 py-4 space-y-5 min-w-0 font-body ${className}`}
    >
      {/* 1. 轻量极简页头 */}
      <div className="flex items-center justify-between gap-2 pb-1 border-b border-canvas-deep/60">
        <div className="flex items-center gap-2 min-w-0">
          <Globe size={16} className="text-accent shrink-0" />
          <span className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-semibold text-ink truncate">
            浏览器
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onRefreshDevServers?.()}
            disabled={devServersLoading}
            title="刷新本机运行中开发服务"
            aria-label="刷新本机运行中开发服务"
            className="p-1 rounded-control text-ink-faint hover:text-ink hover:bg-canvas-warm transition-colors disabled:opacity-40"
          >
            <RefreshCw size={14} className={devServersLoading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => onOpenHomepageSettings?.()}
            className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-accent transition-colors"
          >
            设置主页
          </button>
        </div>
      </div>

      {/* 2. 按需缺核 / 下载修复条（正常内核存在时零渲染） */}
      {needsKernelBanner && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle size={14} className="text-warning shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">
                {dlActive ? '正在准备独立受管 Chromium 内核' : '未检测到可用的外网浏览内核'}
              </div>
              <div className="text-[length:var(--fs-meta)] leading-snug text-ink-muted">
                本地开发服务可直接预览；访问外部网站需安装系统 Chrome / Edge 或免 VPN 下载独立 Chromium。
              </div>
            </div>
          </div>

          {dlActive ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft">
                <span>阶段：{progress?.phase || dlState}</span>
                <span>{dlPct}%</span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-canvas-deep overflow-hidden">
                <div className="h-full bg-accent transition-all" style={{ width: `${dlPct}%` }} />
              </div>
              <div className="flex items-center justify-between text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted">
                <span>{formatBytes(progress?.downloadedBytes)} / {formatBytes(progress?.totalBytes)}</span>
                <button
                  type="button"
                  onClick={() => onCancelDownload?.()}
                  className="text-error hover:underline"
                >
                  取消下载
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={busyAction === 'download'}
                onClick={() => onStartDownload?.()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-control bg-accent text-on-accent hover:bg-accent/90 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium"
              >
                <Download size={14} />
                <span>免 VPN 下载独立 Chromium</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenEngineSettings?.()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-ink"
              >
                <Settings size={14} />
                <span>前往内核设置</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* 3. 运行中的本地开发服务（双栈探测存活时显示） */}
      {devServers.length > 0 && (
        <section data-testid="browser-running-dev-servers" className="space-y-2">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-muted">
            运行中的本地服务
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {devServers.map((srv) => (
              <button
                key={`${srv.port}-${srv.url}`}
                type="button"
                onClick={() => onOpenUrl?.(srv.url)}
                className="flex items-center gap-2 px-3 py-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 hover:bg-emerald-500/12 text-left transition-colors min-w-0"
                title={srv.url}
              >
                <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink truncate">
                    {srv.label}
                  </div>
                  <div className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-muted truncate">
                    {srv.url}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 4. 常用开发端口 */}
      {quickPorts.length > 0 && (
        <section className="space-y-2">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-muted">
            常用本地端口
          </div>
          <div className="flex flex-wrap gap-1.5">
            {quickPorts.map((item) => {
              const targetUrl = `http://localhost:${item.port}`;
              return (
                <button
                  key={item.port}
                  type="button"
                  onClick={() => onOpenUrl?.(targetUrl)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm hover:border-accent/40 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink transition-colors"
                >
                  <span>{item.label}</span>
                  <span className="font-mono text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
                    :{item.port}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 5. 已导入常用站点（前 12 条） */}
      {importedTopSites.length > 0 && (
        <section className="space-y-2">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-muted">
            常用站点
          </div>
          <div className="flex flex-wrap gap-1.5">
            {importedTopSites.slice(0, 12).map((site) => (
              <button
                key={site.url}
                type="button"
                onClick={() => onOpenManagedUrl?.(site.url)}
                title={site.url}
                className="max-w-full px-2.5 py-1 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft hover:text-ink truncate transition-colors"
              >
                {site.title || site.url}
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 6. 最近访问（统一数据源，支持单条移除） */}
      {recentUrls.length > 0 && (
        <section className="space-y-2">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-muted">
            最近访问
          </div>
          <div className="space-y-1">
            {recentUrls.map((url) => (
              <div
                key={url}
                className="flex items-center gap-1.5 rounded-control border border-canvas-deep bg-canvas px-2.5 py-1.5 min-w-0 hover:bg-canvas-warm/50 transition-colors"
              >
                <button
                  type="button"
                  onClick={() => onOpenUrl?.(url)}
                  className="flex-1 min-w-0 text-left text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink hover:text-accent truncate"
                  title={url}
                >
                  {url}
                </button>
                <button
                  type="button"
                  aria-label={`移除历史 ${url}`}
                  onClick={() => onRemoveRecentUrl?.(url)}
                  className="p-0.5 text-ink-faint hover:text-ink shrink-0"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
