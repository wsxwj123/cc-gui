import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, Check, AlertCircle, X, Settings } from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { isTauri } from '../utils/pickDirectory.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { copyText } from '../utils/clipboard.js';
import {
  useUpdateStore,
  pickAssetForPlatform,
  describeAssetTarget,
} from '../stores/updateStore.js';

function CornerNpmUpgradeHint({ info }) {
  const [copied, setCopied] = useState(false);
  if (info?.viaNpm !== true) return null;
  const copyCmd = async () => {
    if (await copyText(info.npmUpgradeCommand)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  if (info.npmUpgradeCommand) {
    return (
      <div className="text-[11px] text-amber-800 bg-amber-100/60 border border-amber-300 rounded p-2 space-y-1.5">
        <div>你是用 npm 安装的，升级请执行：</div>
        <div className="flex items-center gap-1.5">
          <code className="font-mono text-[10.5px] bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5 flex-1 min-w-0 truncate select-all">
            {info.npmUpgradeCommand}
          </code>
          <button
            type="button"
            onClick={copyCmd}
            className="px-2 py-0.5 text-[10.5px] bg-amber-700 text-white rounded hover:bg-amber-800 shrink-0"
          >
            {copied ? '已复制' : '复制命令'}
          </button>
        </div>
        <div>
          {info.serverPlatform === 'win32'
            ? '装完后完全退出 CC-GUI，再执行 cc-gui 重新打开。'
            : '装完后完全退出 CC-GUI（macOS 按 Cmd+Q），再执行 cc-gui 重新打开。'}
        </div>
      </div>
    );
  }
  return (
    <div className="text-[11px] text-amber-800 bg-amber-100/60 border border-amber-300 rounded p-2 space-y-1">
      <div>
        {info.npmChannelUnknown
          ? '暂时查询不到 npm 通道的最新版本（可能是 registry 不可达）。'
          : `GitHub 已发布${info.githubLatestVersion ? ` v${info.githubLatestVersion}` : ''}，npm 通道还没同步到这个版本。`}
      </div>
      <div>可以过一会儿再来看，或直接到 Release 页手动下载安装。</div>
    </div>
  );
}

export function CornerUpdateWidget({ updateNotice, jumpToUpdate, onPopoverOpen }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);

  const guiInfo = useUpdateStore((s) => s.guiInfo);
  const guiAu = useUpdateStore((s) => s.guiAu);
  const guiDl = useUpdateStore((s) => s.guiDl);
  const ccInfo = useUpdateStore((s) => s.ccInfo);
  const ccRunning = useUpdateStore((s) => s.ccRunning);
  const ccBusy = useUpdateStore((s) => s.ccBusy);
  const ccResult = useUpdateStore((s) => s.ccResult);
  const ccLogLines = useUpdateStore((s) => s.ccLogLines);
  const cornerDismissed = useUpdateStore((s) => s.cornerDismissed);

  const startGuiAutoUpdate = useUpdateStore((s) => s.startGuiAutoUpdate);
  const startGuiDownload = useUpdateStore((s) => s.startGuiDownload);
  const restartGuiApp = useUpdateStore((s) => s.restartGuiApp);
  const startCcUpdate = useUpdateStore((s) => s.startCcUpdate);
  const cancelCcUpdate = useUpdateStore((s) => s.cancelCcUpdate);
  const startCcUpdateTerminal = useUpdateStore((s) => s.startCcUpdateTerminal);
  const dismissCornerFinished = useUpdateStore((s) => s.dismissCornerFinished);

  const hasUpdate = !!(updateNotice?.gui || updateNotice?.cc);
  const isGuiDownloading = guiAu.status === 'downloading' || guiDl.status === 'downloading';
  const isGuiChecking = guiAu.status === 'checking';
  const isRunning = isGuiDownloading || isGuiChecking || ccRunning;
  const isGuiReady = guiAu.status === 'ready';
  const isDone = guiDl.status === 'done' || !!ccResult?.ok;
  const isFailed = guiDl.status === 'err' || guiAu.status === 'fallback' || (ccResult != null && !ccResult.ok);
  const hasFinished = !cornerDismissed && (isDone || isFailed);

  const visible = hasUpdate || isRunning || isGuiReady || hasFinished;
  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  if (!visible) return null;

  const dlPercent = guiAu.status === 'downloading' ? (guiAu.percent || 0) : (guiDl.percent || 0);

  let btnLabel = '更新';
  let btnClass = 'text-red-500 hover:bg-red-500/10 animate-pulse';
  let btnIcon = <RefreshCw size={13} className="shrink-0" />;

  if (isGuiDownloading) {
    btnLabel = `${dlPercent}%`;
    btnClass = 'text-amber-600 hover:bg-amber-500/10';
    btnIcon = <RefreshCw size={13} className="shrink-0 animate-spin" />;
  } else if (isGuiChecking) {
    btnLabel = '检查中';
    btnClass = 'text-amber-600 hover:bg-amber-500/10';
    btnIcon = <RefreshCw size={13} className="shrink-0 animate-spin" />;
  } else if (ccRunning) {
    btnLabel = '更新中';
    btnClass = 'text-amber-600 hover:bg-amber-500/10';
    btnIcon = <RefreshCw size={13} className="shrink-0 animate-spin" />;
  } else if (isGuiReady) {
    btnLabel = '重启';
    btnClass = 'text-emerald-600 hover:bg-emerald-500/10';
    btnIcon = <Check size={13} className="shrink-0" />;
  } else if (hasFinished && isFailed) {
    btnLabel = '失败';
    btnClass = 'text-red-500 hover:bg-red-500/10';
    btnIcon = <AlertCircle size={13} className="shrink-0" />;
  } else if (hasFinished && isDone) {
    btnLabel = '已完成';
    btnClass = 'text-emerald-600 hover:bg-emerald-500/10';
    btnIcon = <Check size={13} className="shrink-0" />;
  }

  const guiLatest = guiInfo?.latestVersion || updateNotice?.gui || null;
  const ccLatest = ccInfo?.latestVersion || updateNotice?.cc || null;
  const asset = pickAssetForPlatform(guiInfo?.assets, guiInfo?.serverPlatform);
  const target = describeAssetTarget(asset, guiInfo?.serverPlatform);
  const canAutoUpdate = isTauri() && guiInfo?.localBuild !== true && guiAu.status !== 'fallback';

  const showGuiSection = !!(updateNotice?.gui || (guiInfo?.hasUpdate && !guiInfo?.localBuild) || guiAu.status !== 'idle' || guiDl.status !== 'idle');
  const showCcSection = !!(updateNotice?.cc || ccInfo?.hasUpdate || ccRunning || ccLogLines.length > 0 || ccResult != null);

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) onPopoverOpen?.();
      return next;
    });
  };

  const btnTitle = isGuiDownloading
    ? `CC-GUI 下载中 ${dlPercent}%`
    : isGuiChecking
      ? '正在检查 CC-GUI 更新…'
      : ccRunning
        ? 'Claude Code 正在后台更新中 — 点击查看进度'
        : isGuiReady
          ? 'CC-GUI 更新已就绪 — 点击立即重启'
          : hasFinished && isFailed
            ? '更新失败 — 点击查看原因'
            : hasFinished && isDone
              ? '更新已完成 — 点击查看详情'
              : `有可用更新${updateNotice?.gui ? ` · GUI v${updateNotice.gui}` : ''}${updateNotice?.cc ? ` · Claude Code v${updateNotice.cc}` : ''} — 点击展开更新面板`;

  const downloadDirHint = guiInfo?.serverPlatform === 'win32' ? '下载目录' : '~/Downloads';

  return (
    <div className="shrink-0 p-1.5 border-t border-canvas-deep/50">
      <button
        ref={btnRef}
        type="button"
        data-testid="corner-update-btn"
        onClick={toggleOpen}
        title={btnTitle}
        aria-label={btnTitle}
        aria-expanded={open}
        className={`cgui-rail-item w-full h-7 px-2 rounded-md transition-colors flex items-center gap-2 text-[11px] font-body ${btnClass}`}
      >
        {btnIcon}
        <span className="ctrl-label truncate">{btnLabel}</span>
      </button>

      <AnchoredPopover
        anchorRef={btnRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="up"
        align="right"
        gap={8}
        ignoreOutsideSelector="[data-cgui-confirm]"
        data-testid="corner-update-popover"
        className="w-[320px] max-w-[calc(var(--app-w,100vw)-1.5rem)] rounded-panel overflow-hidden"
      >
        <div className="px-3 py-2 border-b border-canvas-deep flex items-center justify-between bg-canvas-warm/60">
          <div className="text-[12.5px] font-medium text-ink font-body">软件更新</div>
          <button
            type="button"
            aria-label="收起"
            title="收起（后台更新继续运行）"
            onClick={() => setOpen(false)}
            className="p-1 rounded hover:bg-black/5 text-ink-muted hover:text-ink transition-colors"
          >
            <X size={13} />
          </button>
        </div>

        <div className="p-3 space-y-2.5 max-h-[calc(var(--app-h,100vh)*0.65)] overflow-y-auto text-[12px] font-body">
          {showGuiSection && (
            <div className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-ink">CC-GUI</span>
                {guiLatest && <span className="font-mono text-[11.5px] text-accent">v{guiLatest}</span>}
              </div>

              {guiInfo?.localBuild === true ? (
                <div className="text-[11.5px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 space-y-1">
                  <div>当前是本机构建(含 bot 与本地签名)，请用本地重建脚本升级，勿在此下载公开包。</div>
                  {guiInfo?.htmlUrl && (
                    <button
                      type="button"
                      onClick={() => openExternalUrl(guiInfo.htmlUrl)}
                      className="text-accent underline text-[11.5px] bg-transparent border-0 cursor-pointer p-0"
                    >
                      手动查看 Release
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <CornerNpmUpgradeHint info={guiInfo} />
                  <div className="flex items-center gap-2 flex-wrap">
                    {canAutoUpdate && guiAu.status === 'ready' && (
                      <button
                        type="button"
                        onClick={restartGuiApp}
                        className="px-2.5 py-1 text-[11.5px] bg-emerald-700 text-white rounded-md hover:bg-emerald-800"
                      >
                        立即重启
                      </button>
                    )}
                    {canAutoUpdate && guiAu.status !== 'ready' && guiAu.status !== 'none' && (
                      <button
                        type="button"
                        onClick={startGuiAutoUpdate}
                        disabled={guiAu.status === 'checking' || guiAu.status === 'downloading'}
                        className="px-2.5 py-1 text-[11.5px] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1"
                      >
                        {guiAu.status === 'checking' ? (
                          <><RefreshCw size={11} className="animate-spin" />检查中…</>
                        ) : guiAu.status === 'downloading' ? (
                          <><RefreshCw size={11} className="animate-spin" />下载中… {guiAu.percent || 0}%</>
                        ) : (
                          <>自动更新并重启</>
                        )}
                      </button>
                    )}
                    {!canAutoUpdate && asset && guiDl.status !== 'done' && (
                      <button
                        type="button"
                        onClick={() => startGuiDownload(asset)}
                        disabled={guiDl.status === 'downloading'}
                        className="px-2.5 py-1 text-[11.5px] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1"
                        title={`将下载 ${asset.name} 到${downloadDirHint}并自动启动安装`}
                      >
                        {guiDl.status === 'downloading' ? (
                          <><RefreshCw size={11} className="animate-spin" />下载中… {guiDl.percent || 0}%</>
                        ) : (
                          <>
                            一键下载并安装
                            {target && <span className="opacity-90 ml-0.5">· {target}</span>}
                          </>
                        )}
                      </button>
                    )}
                    {guiInfo?.htmlUrl && (
                      <button
                        type="button"
                        onClick={() => openExternalUrl(guiInfo.htmlUrl)}
                        className="text-accent underline text-[11.5px] bg-transparent border-0 cursor-pointer p-0"
                      >
                        手动查看 Release
                      </button>
                    )}
                  </div>

                  {canAutoUpdate && guiAu.status === 'downloading' && (
                    <div className="space-y-1">
                      <div className="h-1.5 w-full rounded-full bg-amber-200 overflow-hidden">
                        <div className="h-full bg-amber-600 transition-all duration-150" style={{ width: `${guiAu.percent || 0}%` }} />
                      </div>
                      <div className="text-[10.5px] text-amber-700 font-mono">
                        {guiAu.percent || 0}% · {Math.round((guiAu.received || 0) / 1048576)}/{Math.round((guiAu.total || 0) / 1048576)}MB
                      </div>
                    </div>
                  )}

                  {canAutoUpdate && guiAu.status === 'ready' && (
                    <div className="text-[11.5px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-1.5">
                      ✓ 更新已下载并安装完成，点「立即重启」即可生效。
                    </div>
                  )}

                  {guiAu.status === 'fallback' && (
                    <div className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded p-1.5">
                      自动更新通道异常，已回落手动下载{guiAu.message ? `：${guiAu.message}` : ''}
                    </div>
                  )}

                  {guiDl.status === 'downloading' && (
                    <div className="space-y-1">
                      <div className="h-1.5 w-full rounded-full bg-amber-200 overflow-hidden">
                        <div className="h-full bg-amber-600 transition-all duration-150" style={{ width: `${guiDl.percent || 0}%` }} />
                      </div>
                      <div className="text-[10.5px] text-amber-700 font-mono">
                        {guiDl.percent || 0}% · {Math.round((guiDl.received || 0) / 1048576)}/{Math.round((guiDl.total || 0) / 1048576)}MB
                      </div>
                    </div>
                  )}

                  {guiDl.status === 'done' && (
                    <div className="text-[11.5px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-1.5 space-y-1">
                      <div>✓ 已下载并打开安装包</div>
                      {guiDl.path && <div className="text-[10.5px] break-all font-mono">{guiDl.path}</div>}
                      <div className="text-[10.5px] text-ink-muted">
                        {guiDl.platform === 'darwin'
                          ? '把弹出的「cc-gui.app」拖到「应用程序」即可。装完关闭旧版，运行新版。'
                          : guiDl.platform === 'win32'
                          ? 'SmartScreen 提示时点「更多信息 → 仍要运行」。装完关闭旧版，运行新版。'
                          : '装完关闭旧版，运行新版。'}
                      </div>
                    </div>
                  )}

                  {guiDl.status === 'err' && (
                    <div className="text-[11.5px] text-error">下载失败：{guiDl.message}</div>
                  )}

                  {!canAutoUpdate && !asset && (
                    <div className="text-[11px] text-amber-700">
                      ⚠️ 没找到当前平台的安装包，请点上方链接手动下载。
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {showCcSection && (
            <div className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-ink">Claude Code CLI</span>
                {ccLatest && <span className="font-mono text-[11.5px] text-accent">v{ccLatest}</span>}
              </div>

              {(updateNotice?.cc || ccInfo?.hasUpdate || ccRunning) && (
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={startCcUpdate}
                    disabled={ccBusy || ccRunning}
                    className="px-2.5 py-1 text-[11.5px] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1"
                  >
                    {ccRunning ? (
                      <><RefreshCw size={11} className="animate-spin" />更新中…</>
                    ) : (
                      <>一键更新</>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={startCcUpdateTerminal}
                    disabled={ccBusy || ccRunning}
                    className="text-[11px] text-amber-800/80 hover:text-amber-900 underline disabled:opacity-50"
                  >
                    改用终端
                  </button>
                </div>
              )}

              {(ccRunning || ccLogLines.length > 0) && (
                <div className="space-y-1">
                  {ccRunning && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={cancelCcUpdate}
                        className="text-[11px] text-error hover:underline"
                      >
                        取消更新
                      </button>
                    </div>
                  )}
                  <pre className="text-[10px] leading-snug font-mono text-ink-soft bg-canvas border border-canvas-deep rounded p-2 max-h-36 overflow-auto whitespace-pre-wrap break-all">
                    {ccLogLines.length ? ccLogLines.join('\n') : '启动中…'}{ccRunning && <span className="animate-pulse"> ▌</span>}
                  </pre>
                </div>
              )}

              {ccResult && (
                ccResult.ok ? (
                  <div className="text-[11.5px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-1.5">
                    {ccResult.done
                      ? '✓ Claude Code 更新完成。'
                      : `✓ 已在终端启动 ${ccResult.command || '更新命令'}。`}
                  </div>
                ) : (
                  <div className="text-[11.5px] text-error space-y-1">
                    <div>更新失败：{ccResult.error}</div>
                    <button
                      type="button"
                      onClick={startCcUpdateTerminal}
                      disabled={ccBusy || ccRunning}
                      className="text-[11px] text-error/80 hover:text-error underline disabled:opacity-50"
                    >
                      改用终端更新
                    </button>
                  </div>
                )
              )}
            </div>
          )}
        </div>

        <div className="px-3 py-2 border-t border-canvas-deep bg-canvas-warm/40 flex items-center justify-between gap-2">
          <div>
            {!isRunning && hasFinished && (
              <button
                type="button"
                onClick={() => { dismissCornerFinished(); setOpen(false); }}
                className="text-[11px] text-ink-muted hover:text-ink underline"
              >
                关闭提示
              </button>
            )}
          </div>
          <a
            href="#settings-update"
            onClick={(e) => {
              e.preventDefault();
              setOpen(false);
              jumpToUpdate?.(updateNotice?.gui ? 'gui-update' : 'cc-update');
            }}
            className="text-[11.5px] text-accent hover:underline flex items-center gap-1 cursor-pointer"
          >
            <Settings size={11} />
            打开完整设置
          </a>
        </div>
      </AnchoredPopover>
    </div>
  );
}
