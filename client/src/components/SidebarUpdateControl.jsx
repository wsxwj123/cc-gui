import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, AlertCircle, X, Settings, Download, RotateCw } from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { isTauri } from '../utils/pickDirectory.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { copyText } from '../utils/clipboard.js';
import { useStore } from '../stores/sessionStore.js';
import {
  useUpdateStore,
  pickAssetForPlatform,
  describeAssetTarget,
  summarizeDualUpdateStatus,
} from '../stores/updateStore.js';

const STABLE_RESERVE_LABELS = Object.freeze([
  '有更新',
  '检查中',
  '下载 100%',
  '更新中 · 2',
  '待重启',
  '更新异常',
  '待处理 · 2',
]);

function NpmUpgradeHint({ info }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  if (info?.viaNpm !== true) return null;
  const copyCmd = async () => {
    if (await copyText(info.npmUpgradeCommand)) {
      clearTimeout(timerRef.current);
      setCopied(true);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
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

function renderSummaryIcon(icon, size = 12) {
  if (icon === 'spin') return <RefreshCw size={size} className="shrink-0 animate-spin" />;
  if (icon === 'alert') return <AlertCircle size={size} className="shrink-0" />;
  if (icon === 'restart') return <RotateCw size={size} className="shrink-0" />;
  if (icon === 'download') return <Download size={size} className="shrink-0" />;
  return null;
}

/**
 * r275 版式 C 底栏版本号位双链路软件更新融合组件：
 * - 展开态（compact=false）使用 .cgui-stable-btn 预置全 8 态槽位，状态切换宽度差严格 0px；
 * - 收起态（compact=true）固定 w-7 h-7（28×28），不撑破 44px 竖轨；
 * - 点击外层按钮永远只开关向上弹出的双链路独立浮层（version-update-popover）；
 * - 关闭浮层或切换面板不中断 updateStore 后台下载/更新；
 * - GUI ready 重启具备运行中/待审批会话软提醒 + 内联二次确认，以及 CLI 更新状态 fail-closed 强阻断。
 */
export function SidebarUpdateControl({
  compact = false,
  updateNotice = null,
  jumpToUpdate = null,
  appVersion = '',
  onPopoverOpen = null,
}) {
  const [open, setOpen] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restartBlockedReason, setRestartBlockedReason] = useState('');
  const btnRef = useRef(null);

  const guiInfo = useUpdateStore((s) => s.guiInfo);
  const guiCheckStatus = useUpdateStore((s) => s.guiCheckStatus);
  const guiCheckError = useUpdateStore((s) => s.guiCheckError);
  const guiAu = useUpdateStore((s) => s.guiAu);
  const guiDl = useUpdateStore((s) => s.guiDl);
  const ccInfo = useUpdateStore((s) => s.ccInfo);
  const ccCheckStatus = useUpdateStore((s) => s.ccCheckStatus);
  const ccRunning = useUpdateStore((s) => s.ccRunning);
  const ccBusy = useUpdateStore((s) => s.ccBusy);
  const ccResult = useUpdateStore((s) => s.ccResult);
  const ccLogLines = useUpdateStore((s) => s.ccLogLines);
  const cornerDismissed = useUpdateStore((s) => s.cornerDismissed);

  const checkGuiUpdate = useUpdateStore((s) => s.checkGuiUpdate);
  const startGuiAutoUpdate = useUpdateStore((s) => s.startGuiAutoUpdate);
  const startGuiDownload = useUpdateStore((s) => s.startGuiDownload);
  const restartGuiApp = useUpdateStore((s) => s.restartGuiApp);
  const checkCcUpdate = useUpdateStore((s) => s.checkCcUpdate);
  const startCcUpdate = useUpdateStore((s) => s.startCcUpdate);
  const cancelCcUpdate = useUpdateStore((s) => s.cancelCcUpdate);
  const startCcUpdateTerminal = useUpdateStore((s) => s.startCcUpdateTerminal);
  const dismissCornerFinished = useUpdateStore((s) => s.dismissCornerFinished);

  const runningSessionIds = useStore((s) => s.runningSessionIds);
  const runningCwds = useStore((s) => s.runningCwds);
  const pendingPermissions = useStore((s) => s.pendingPermissions);

  const activeSessionStats = useMemo(() => {
    const runIds = new Set();
    if (runningSessionIds && typeof runningSessionIds[Symbol.iterator] === 'function') {
      for (const id of runningSessionIds) if (id) runIds.add(id);
    }
    const waitIds = new Set();
    if (Array.isArray(pendingPermissions)) {
      for (const p of pendingPermissions) {
        if (p?.sessionId) waitIds.add(p.sessionId);
        else if (p?.id) waitIds.add(`perm:${p.id}`);
      }
    }
    const runningCount = Math.max(runIds.size, runningCwds?.size || 0);
    const pendingCount = waitIds.size;
    const union = new Set([...runIds, ...waitIds]);
    const total = Math.max(union.size, runningCount, pendingCount);
    return { runningCount, pendingCount, total };
  }, [runningSessionIds, runningCwds, pendingPermissions]);

  const currentVersion = String(guiInfo?.currentVersion || appVersion || '').trim().replace(/^v/i, '');

  const summary = useMemo(
    () => summarizeDualUpdateStatus(
      {
        guiInfo,
        guiCheckStatus,
        guiAu,
        guiDl,
        ccInfo,
        ccCheckStatus,
        ccRunning,
        ccResult,
        cornerDismissed,
        updateNotice,
      },
      currentVersion,
    ),
    [
      guiInfo,
      guiCheckStatus,
      guiAu,
      guiDl,
      ccInfo,
      ccCheckStatus,
      ccRunning,
      ccResult,
      cornerDismissed,
      updateNotice,
      currentVersion,
    ],
  );

  useEffect(() => {
    if (guiAu.status !== 'ready') {
      setConfirmRestart(false);
      setRestartBlockedReason('');
    }
  }, [guiAu.status]);

  useEffect(() => {
    if (!open) {
      setConfirmRestart(false);
      setRestartBlockedReason('');
    }
  }, [open]);

  const isLocalBuild = guiInfo?.localBuild === true;
  const guiLatest = guiInfo?.latestVersion || updateNotice?.gui || null;
  const ccLatest = ccInfo?.latestVersion || updateNotice?.cc || null;
  const asset = pickAssetForPlatform(guiInfo?.assets, guiInfo?.serverPlatform);
  const target = describeAssetTarget(asset, guiInfo?.serverPlatform);
  const canAutoUpdate = isTauri() && !isLocalBuild && guiAu.status !== 'fallback';
  const guiHasUpdate = !isLocalBuild && Boolean(guiInfo?.hasUpdate || updateNotice?.gui);
  const ccHasUpdate = Boolean(ccInfo?.hasUpdate || updateNotice?.cc);

  const isRunning = summary.kind === 'both-updating'
    || summary.kind === 'gui-downloading'
    || summary.kind === 'cli-updating'
    || summary.kind === 'checking';
  const isDone = guiDl.status === 'done' || Boolean(ccResult?.ok);
  const isFailed = (!isLocalBuild && (guiDl.status === 'err' || guiAu.status === 'fallback'))
    || (ccResult != null && ccResult.ok === false);
  const hasFinished = !cornerDismissed && (isDone || isFailed);

  const reserveSlots = useMemo(() => {
    const ver = currentVersion || '0.0.0';
    return [ver, ...STABLE_RESERVE_LABELS];
  }, [currentVersion]);

  const toneClass = summary.tone === 'error'
    ? 'bg-error/10 border-error/30 text-error hover:bg-error/15'
    : summary.tone === 'success'
      ? 'bg-success/10 border-success/30 text-success hover:bg-success/15'
      : summary.tone === 'accent'
        ? 'bg-accent-subtle border-accent/25 text-accent hover:bg-accent/15'
        : 'text-ink-muted hover:text-ink hover:bg-black/5';

  const btnTitle = summary.kind === 'both-updating'
    ? 'CC-GUI 与 Claude Code CLI 正在并行更新 — 点击查看进度'
    : summary.kind === 'gui-downloading'
      ? `CC-GUI 桌面端${summary.label} — 点击查看进度`
      : summary.kind === 'cli-updating'
        ? 'Claude Code CLI 正在后台更新 — 点击查看进度'
        : summary.kind === 'checking'
          ? '正在检查更新 — 点击查看详情'
          : summary.kind === 'attention-both'
            ? 'CC-GUI 更新待重启且 Claude Code CLI 更新失败 — 点击处理'
            : summary.kind === 'error'
              ? '更新异常 — 点击查看原因与重试'
              : summary.kind === 'ready'
                ? 'CC-GUI 更新已就绪 — 点击重启应用'
                : summary.kind === 'available'
                  ? `发现可用更新${guiHasUpdate && guiLatest ? ` · GUI v${guiLatest}` : ''}${ccHasUpdate && ccLatest ? ` · CLI v${ccLatest}` : ''} — 点击展开更新浮层`
                  : `CC-GUI v${currentVersion || '0.0.0'} — 点击检查与管理软件更新`;

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) onPopoverOpen?.();
      return next;
    });
  };

  const handleRestartNow = async () => {
    setRestartBlockedReason('');
    // r275: 在更新浮层内使用 silentDialog=true 走 fail-closed 强阻断核查，
    // 阻断原因直接内联展示在浮层内，避免全屏模态框盖死浮层交互。
    const ok = await restartGuiApp({ silentDialog: true });
    if (!ok) {
      const reason = useUpdateStore.getState().lastRestartBlockReason;
      setConfirmRestart(false);
      setRestartBlockedReason(reason || '未执行重启（请查看提示原因后重试）。');
    }
  };

  const downloadDirHint = guiInfo?.serverPlatform === 'win32' ? '下载目录' : '~/Downloads';
  const activeHintParts = [];
  if (activeSessionStats.runningCount > 0) activeHintParts.push(`${activeSessionStats.runningCount} 个运行中`);
  if (activeSessionStats.pendingCount > 0) activeHintParts.push(`${activeSessionStats.pendingCount} 个待审批`);

  return (
    <>
      {compact ? (
        <button
          ref={btnRef}
          type="button"
          data-tour="version-update"
          data-testid="version-update-btn"
          data-update-kind={summary.kind}
          onClick={toggleOpen}
          title={btnTitle}
          aria-label={summary.label}
          aria-expanded={open}
          aria-haspopup="dialog"
          className={`w-7 h-7 rounded-md border border-transparent transition-colors inline-flex items-center justify-center shrink-0 tabular-nums select-none ${toneClass}`}
        >
          {summary.compactLabel ? (
            <span className="text-[9.5px] font-mono leading-none">{summary.compactLabel}</span>
          ) : (
            renderSummaryIcon(summary.icon, 13)
          )}
        </button>
      ) : (
        <button
          ref={btnRef}
          type="button"
          data-tour="version-update"
          data-testid="version-update-btn"
          data-update-kind={summary.kind}
          onClick={toggleOpen}
          title={btnTitle}
          aria-label={summary.label}
          aria-expanded={open}
          aria-haspopup="dialog"
          className={`cgui-stable-btn h-7 px-2 rounded-md transition-colors text-[11px] font-body shrink-0 select-none ${toneClass}`}
        >
          {reserveSlots.map((slot) => (
            <span key={slot} className="cgui-stable-slot" aria-hidden="true">
              <span className="w-3 h-3 shrink-0" />
              <span className="cgui-stable-ghost-text" data-label={slot} />
            </span>
          ))}
          <span className="cgui-stable-slot">
            {renderSummaryIcon(summary.icon, 12)}
            <span className={summary.kind === 'idle' ? 'font-mono' : ''}>{summary.label}</span>
          </span>
        </button>
      )}

      <AnchoredPopover
        anchorRef={btnRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="up"
        align="left"
        gap={8}
        ignoreOutsideSelector="[data-cgui-confirm]"
        data-testid="version-update-popover"
        className="w-[336px] max-w-[calc(var(--app-w,100vw)-1.5rem)] rounded-panel flex flex-col overflow-hidden"
      >
        <div className="shrink-0 px-3 py-2 border-b border-canvas-deep flex items-center justify-between bg-canvas-warm/60">
          <div className="text-[12.5px] font-medium text-ink font-body">软件更新</div>
          <button
            type="button"
            aria-label="收起"
            title="收起（后台更新继续运行）"
            onClick={() => setOpen(false)}
            className="w-7 h-7 rounded-md inline-flex items-center justify-center hover:bg-black/5 text-ink-muted hover:text-ink transition-colors"
          >
            <X size={13} />
          </button>
        </div>

        <div className="flex-1 min-h-0 p-3 space-y-2.5 max-h-[calc(var(--app-h,100dvh)*0.65)] overflow-y-auto text-[12px] font-body">
          {/* 卡片 1：CC-GUI 桌面端 */}
          <div data-testid="update-card-gui" className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex items-center gap-1.5">
                <span className="font-medium text-ink">CC-GUI 桌面端</span>
                {currentVersion && (
                  <span className="font-mono text-[10.5px] text-ink-faint">v{currentVersion}</span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {!isLocalBuild && guiHasUpdate && guiLatest && (
                  <span className="font-mono text-[11px] text-accent">→ v{guiLatest}</span>
                )}
                <button
                  type="button"
                  onClick={() => checkGuiUpdate()}
                  disabled={guiCheckStatus === 'checking' || guiAu.status === 'checking' || guiAu.status === 'downloading' || guiDl.status === 'downloading'}
                  title="检查 CC-GUI 桌面端更新"
                  className="px-1.5 py-0.5 rounded text-[10.5px] text-ink-muted hover:text-ink hover:bg-black/5 disabled:opacity-50 inline-flex items-center gap-1 transition-colors"
                >
                  <RefreshCw size={10} className={guiCheckStatus === 'checking' ? 'animate-spin' : ''} />
                  检查更新
                </button>
              </div>
            </div>

            {isLocalBuild ? (
              <div className="text-[11.5px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 space-y-1">
                <div>当前是本机构建（含本地签名），请使用本地重建脚本升级，不提供公开包下载。</div>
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
                <NpmUpgradeHint info={guiInfo} />

                {guiAu.status === 'ready' ? (
                  <div className="space-y-2">
                    <div className="text-[11.5px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-1.5">
                      ✓ 更新已下载并安装完成，重启应用即可生效。
                    </div>

                    {activeSessionStats.total > 0 ? (
                      <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 space-y-1.5">
                        <div data-testid="restart-active-sessions-warn">
                          当前有 {activeSessionStats.total} 个活跃会话（{activeHintParts.join('，')}），立即重启将中断这些会话。
                        </div>
                        {!confirmRestart ? (
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              onClick={() => setConfirmRestart(true)}
                              className="px-2.5 py-1 text-[11.5px] bg-amber-700 text-white rounded-md hover:bg-amber-800 transition-colors"
                            >
                              仍要立即重启
                            </button>
                            <button
                              type="button"
                              onClick={() => setOpen(false)}
                              className="px-2.5 py-1 text-[11.5px] border border-canvas-deep rounded-md text-ink-soft hover:bg-canvas transition-colors"
                            >
                              稍后
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              onClick={handleRestartNow}
                              className="px-2.5 py-1 text-[11.5px] bg-error text-white rounded-md hover:opacity-90 transition-opacity"
                            >
                              确认立即重启
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRestart(false)}
                              className="px-2.5 py-1 text-[11.5px] border border-canvas-deep rounded-md text-ink-soft hover:bg-canvas transition-colors"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => setOpen(false)}
                              className="px-2 py-1 text-[11px] text-ink-muted hover:text-ink transition-colors"
                            >
                              稍后
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={handleRestartNow}
                          className="px-2.5 py-1 text-[11.5px] bg-emerald-700 text-white rounded-md hover:bg-emerald-800 transition-colors"
                        >
                          立即重启应用
                        </button>
                        <button
                          type="button"
                          onClick={() => setOpen(false)}
                          className="px-2.5 py-1 text-[11.5px] border border-canvas-deep rounded-md text-ink-soft hover:bg-canvas transition-colors"
                        >
                          稍后
                        </button>
                      </div>
                    )}

                    {restartBlockedReason && (
                      <div
                        role="alert"
                        data-testid="restart-blocked-reason"
                        className="text-[11px] text-error bg-error/10 border border-error/25 rounded p-1.5 whitespace-pre-line"
                      >
                        {restartBlockedReason}
                      </div>
                    )}
                  </div>
                ) : (guiHasUpdate || guiAu.status !== 'idle' || guiDl.status !== 'idle') ? (
                  <>
                    <div className="flex items-center gap-2 flex-wrap">
                      {canAutoUpdate && guiAu.status !== 'none' && (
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
                        <div className="text-[10.5px] text-amber-700 font-mono tabular-nums">
                          {guiAu.total > 0
                            ? `${guiAu.percent || 0}% · ${Math.round((guiAu.received || 0) / 1048576)}/${Math.round((guiAu.total || 0) / 1048576)}MB`
                            : '下载中…'}
                        </div>
                      </div>
                    )}

                    {guiAu.status === 'fallback' && (
                      <div className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded p-1.5 space-y-1">
                        <div>自动更新通道异常，已回落手动下载{guiAu.message ? `：${guiAu.message}` : ''}</div>
                        {asset && (
                          <button
                            type="button"
                            onClick={() => startGuiDownload(asset)}
                            disabled={guiDl.status === 'downloading'}
                            className="text-[11px] text-amber-800 underline disabled:opacity-50"
                          >
                            重试手动下载
                          </button>
                        )}
                      </div>
                    )}

                    {guiDl.status === 'downloading' && (
                      <div className="space-y-1">
                        <div className="h-1.5 w-full rounded-full bg-amber-200 overflow-hidden">
                          <div className="h-full bg-amber-600 transition-all duration-150" style={{ width: `${guiDl.percent || 0}%` }} />
                        </div>
                        <div className="text-[10.5px] text-amber-700 font-mono tabular-nums">
                          {guiDl.total > 0
                            ? `${guiDl.percent || 0}% · ${Math.round((guiDl.received || 0) / 1048576)}/${Math.round((guiDl.total || 0) / 1048576)}MB`
                            : '下载中…'}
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
                      <div className="text-[11.5px] text-error space-y-1">
                        <div>下载失败：{guiDl.message}</div>
                        {asset && (
                          <button
                            type="button"
                            onClick={() => startGuiDownload(asset)}
                            className="text-[11px] text-error/80 hover:text-error underline"
                          >
                            重试下载
                          </button>
                        )}
                      </div>
                    )}

                    {!canAutoUpdate && !asset && guiHasUpdate && (
                      <div className="text-[11px] text-amber-700">
                        没找到当前平台的安装包，请点上方链接手动下载。
                      </div>
                    )}
                  </>
                ) : guiCheckStatus === 'err' && guiCheckError ? (
                  <div className="text-[11px] text-error">检查失败：{guiCheckError}</div>
                ) : (
                  <div className="text-[11px] text-ink-muted">当前已是最新版本</div>
                )}
              </>
            )}
          </div>

          {/* 卡片 2：Claude Code CLI */}
          <div data-testid="update-card-cli" className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex items-center gap-1.5">
                <span className="font-medium text-ink">Claude Code CLI</span>
                {ccInfo?.currentVersion && (
                  <span className="font-mono text-[10.5px] text-ink-faint">v{ccInfo.currentVersion}</span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {ccHasUpdate && ccLatest && (
                  <span className="font-mono text-[11px] text-accent">→ v{ccLatest}</span>
                )}
                <button
                  type="button"
                  onClick={() => checkCcUpdate()}
                  disabled={ccCheckStatus === 'checking' || ccRunning}
                  title="检查 Claude Code CLI 更新"
                  className="px-1.5 py-0.5 rounded text-[10.5px] text-ink-muted hover:text-ink hover:bg-black/5 disabled:opacity-50 inline-flex items-center gap-1 transition-colors"
                >
                  <RefreshCw size={10} className={ccCheckStatus === 'checking' ? 'animate-spin' : ''} />
                  检查更新
                </button>
              </div>
            </div>

            {(ccHasUpdate || ccRunning) && (
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => startCcUpdate()}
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
                  <div className="flex items-center gap-3">
                    {ccHasUpdate && (
                      <button
                        type="button"
                        onClick={() => startCcUpdate()}
                        disabled={ccBusy || ccRunning}
                        className="text-[11px] text-error/80 hover:text-error underline disabled:opacity-50"
                      >
                        重试
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={startCcUpdateTerminal}
                      disabled={ccBusy || ccRunning}
                      className="text-[11px] text-error/80 hover:text-error underline disabled:opacity-50"
                    >
                      改用终端更新
                    </button>
                  </div>
                </div>
              )
            )}

            {!ccHasUpdate && !ccRunning && !ccResult && (
              <div className="text-[11px] text-ink-muted">
                {ccInfo?.installed === false
                  ? '本机暂未检测到 Claude Code CLI'
                  : ccCheckStatus === 'err' && ccInfo?.error
                    ? `检查失败：${ccInfo.error}`
                    : '当前已是最新版本'}
              </div>
            )}
          </div>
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
              jumpToUpdate?.(guiHasUpdate ? 'gui-update' : 'cc-update');
            }}
            className="text-[11.5px] text-accent hover:underline flex items-center gap-1 cursor-pointer"
          >
            <Settings size={11} />
            打开完整设置
          </a>
        </div>
      </AnchoredPopover>
    </>
  );
}
