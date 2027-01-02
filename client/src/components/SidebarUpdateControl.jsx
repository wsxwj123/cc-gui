import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, AlertCircle, X, Download, RotateCw } from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { isTauri } from '../utils/pickDirectory.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { copyText } from '../utils/clipboard.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { useStore } from '../stores/sessionStore.js';
import { useOnboardingStore } from '../stores/onboardingStore.js';
import { isControlFeedRestricted, mergeGuiUpdateWithFeed, useControlFeed } from '../hooks/useControlFeed.js';
import { ControlFeedReleaseBadgeBlock } from './ControlFeedUpdateCard.jsx';
import {
  useUpdateStore,
  METHOD_LABEL,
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

// 收起态顶栏兜底胶囊仅叠放非空闲短标签（总宽 <= 84px，非空闲各态切换宽度差 <= 1px）
const TOPBAR_ACTIVE_RESERVE_LABELS = Object.freeze([
  '有更新',
  '检查中',
  '下载中',
  '100%',
  '更新中',
  '待重启',
  '异常',
]);

function topbarCompactLabel(summary) {
  switch (summary.kind) {
    case 'available': return '有更新';
    case 'checking': return '检查中';
    case 'gui-downloading': return summary.percent != null ? `${summary.percent}%` : '下载中';
    case 'cli-updating':
    case 'both-updating': return '更新中';
    case 'ready': return '待重启';
    case 'error':
    case 'attention-both': return '异常';
    default: return summary.label;
  }
}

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
      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-2 space-y-1.5">
        <div>你是用 npm 安装的，升级请执行：</div>
        <div className="flex items-center gap-1.5">
          <code className="font-mono text-[length:var(--fs-meta)] leading-[1.2] bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded px-1.5 py-0.5 flex-1 min-w-0 truncate select-all">
            {info.npmUpgradeCommand}
          </code>
          <button
            type="button"
            onClick={copyCmd}
            className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] bg-amber-700 text-white rounded hover:bg-amber-800 shrink-0"
          >
            {copied ? '已复制' : '复制命令'}
          </button>
        </div>
        <div>
          {info.serverPlatform === 'win32'
            ? '装完后完全退出桌面客户端，再重新打开即可。'
            : '装完后完全退出桌面客户端（macOS 按 Cmd+Q），再重新打开即可。'}
        </div>
      </div>
    );
  }
  return (
    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-2 space-y-1">
      <div>
        {info.npmChannelUnknown
          ? '暂时查询不到 npm 通道的最新版本（可能是 registry 不可达）。'
          : `GitHub 已发布${info.githubLatestVersion ? ` v${info.githubLatestVersion}` : ''}，npm 通道还没同步到这个版本。`}
      </div>
      <div>可以过一会儿再来看，或直接到 Release 页手动下载安装。</div>
    </div>
  );
}

function renderSummaryIcon(icon, size = 14) {
  if (icon === 'spin') return <RefreshCw size={size} className="shrink-0 animate-spin" />;
  if (icon === 'alert') return <AlertCircle size={size} className="shrink-0" />;
  if (icon === 'restart') return <RotateCw size={size} className="shrink-0" />;
  if (icon === 'download') return <Download size={size} className="shrink-0" />;
  return null;
}

function resolveTriggerToneClass(kind) {
  if (kind === 'available') {
    return 'bg-[var(--cgui-update-btn-bg)] text-[var(--cgui-update-btn-fg)] border-transparent hover:opacity-90';
  }
  if (kind === 'gui-downloading' || kind === 'cli-updating' || kind === 'both-updating' || kind === 'checking') {
    return 'bg-[var(--cgui-downloading-btn-bg)] text-[var(--cgui-downloading-btn-fg)] border-transparent hover:opacity-90';
  }
  if (kind === 'ready') {
    return 'bg-[var(--cgui-restart-btn-bg)] text-[var(--cgui-restart-btn-fg)] border-transparent hover:opacity-90';
  }
  if (kind === 'error' || kind === 'attention-both') {
    return 'bg-error/10 border-error/30 text-error hover:bg-error/15';
  }
  return 'text-ink-muted hover:text-ink cg-hover border-transparent';
}

function GuiUpdateCard({
  state,
  currentVersion,
  guiHasUpdate,
  guiLatest,
  isLocalBuild,
  guiAu,
  guiDl,
  canAutoUpdate,
  asset,
  target,
  downloadDirHint,
  activeSessionStats,
  activeHintParts,
  confirmRestart,
  setConfirmRestart,
  restartBlockedReason,
  handleRestartNow,
  checkGuiUpdate,
  startGuiAutoUpdate,
  startGuiDownload,
  onClose,
  mergedFeed = null,
  isRestricted = true,
}) {
  // r377: 当存在远程推送更新且构建类型未知（localBuild !== false）时保守隐藏公开包一键覆盖升级按钮
  const hasFeedRelease = Boolean(mergedFeed?.feedVersion);
  const blockPublicOneClick = isLocalBuild || (hasFeedRelease && mergedFeed?.canPublicOneClick !== true);
  const displayLatest = (hasFeedRelease && mergedFeed?.maxVersion) ? mergedFeed.maxVersion : guiLatest;
  const effectiveGuiHasUpdate = guiHasUpdate || Boolean(hasFeedRelease && mergedFeed?.hasUpdate);
  return (
    <div
      data-testid="update-card-gui"
      tabIndex={-1}
      className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-2 outline-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-medium text-ink">桌面客户端</span>
            {currentVersion && (
              <span className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">v{currentVersion}</span>
            )}
            {!isLocalBuild && effectiveGuiHasUpdate && displayLatest && (
              <span className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent">→ v{displayLatest}</span>
            )}
          </div>
          {typeof __BUILD_VERSION__ !== 'undefined' && (
            <div className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono mt-0.5 whitespace-nowrap ${currentVersion && currentVersion !== __BUILD_VERSION__ ? 'text-error font-bold' : 'text-ink-faint'}`}>
              界面 v{__BUILD_VERSION__}
              {currentVersion && currentVersion !== __BUILD_VERSION__ && ' · 与服务端不一致'}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-release-notes'))}
            className="px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-ink border border-canvas-deep hover:bg-canvas transition-colors"
          >
            更新说明
          </button>
          <button
            type="button"
            onClick={() => checkGuiUpdate()}
            disabled={state.status === 'checking' || guiAu.status === 'checking' || guiAu.status === 'downloading' || guiDl.status === 'downloading'}
            title="检查桌面客户端更新"
            className="px-1.5 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink cg-hover disabled:opacity-50 inline-flex items-center gap-1 transition-colors"
          >
            <RefreshCw size={14} className={state.status === 'checking' ? 'animate-spin' : ''} />
            {state.status === 'checking' ? '检查中…' : '检查更新'}
          </button>
        </div>
      </div>

      {hasFeedRelease && (
        <ControlFeedReleaseBadgeBlock merged={mergedFeed} isRestricted={isRestricted} />
      )}

      {isLocalBuild ? (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-2 space-y-1">
          {guiLatest && (
            <div className="flex items-center gap-1.5">
              <span>公开版新版:</span>
              <b className="font-mono">v{guiLatest}</b>
            </div>
          )}
          <div>当前是本机构建（含 bot 与本地签名），app 内更新会拉公开版覆盖，请使用本地重建脚本升级，勿在此下载。</div>
          {state.htmlUrl && (
            <button
              type="button"
              onClick={() => openExternalUrl(state.htmlUrl)}
              className="text-accent underline text-[length:var(--fs-ui)] leading-[1.2] bg-transparent border-0 cursor-pointer p-0"
            >
              查看 Release
            </button>
          )}
        </div>
      ) : (
        <>
          <NpmUpgradeHint info={state} />

          {state.viaMirror && (
            <div className="text-[length:var(--fs-ui)] leading-[1.2] bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded p-2">
              检测到镜像源(jsDelivr):自动下载可能失败,建议
              <button
                type="button"
                onClick={(e) => { e.preventDefault(); openExternalUrl(state.htmlUrl); }}
                className="text-accent underline bg-transparent border-0 cursor-pointer p-0 mx-0.5 text-[length:var(--fs-ui)] leading-[1.2]"
              >手动到发布页下载</button>。
            </div>
          )}

          {guiAu.status === 'ready' ? (
            <div className="space-y-2">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-ok border rounded p-1.5">
                ✓ 更新已下载并安装完成，重启应用即可生效。
              </div>

              {activeSessionStats.total > 0 ? (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-2 space-y-1.5">
                  <div data-testid="restart-active-sessions-warn">
                    当前有 {activeSessionStats.total} 个活跃会话（{activeHintParts.join('，')}），立即重启将中断这些会话。
                  </div>
                  {!confirmRestart ? (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={() => setConfirmRestart(true)}
                        className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] bg-amber-700 text-white rounded-md hover:bg-amber-800 transition-colors"
                      >
                        仍要立即重启
                      </button>
                      <button
                        type="button"
                        onClick={onClose}
                        className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] border border-canvas-deep rounded-md text-ink-soft hover:bg-canvas transition-colors"
                      >
                        稍后
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={handleRestartNow}
                        className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] bg-error text-white rounded-md hover:opacity-90 transition-opacity"
                      >
                        确认立即重启
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRestart(false)}
                        className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] border border-canvas-deep rounded-md text-ink-soft hover:bg-canvas transition-colors"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={onClose}
                        className="px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink transition-colors"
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
                    className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] bg-emerald-700 text-white rounded-md hover:bg-emerald-800 transition-colors"
                  >
                    立即重启应用
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] border border-canvas-deep rounded-md text-ink-soft hover:bg-canvas transition-colors"
                  >
                    稍后
                  </button>
                </div>
              )}

              {restartBlockedReason && (
                <div
                  role="alert"
                  data-testid="restart-blocked-reason"
                  className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error/10 border border-error/25 rounded p-1.5 whitespace-pre-line"
                >
                  {restartBlockedReason}
                </div>
              )}
            </div>
          ) : (guiHasUpdate || guiAu.status !== 'idle' || guiDl.status !== 'idle') ? (
            <>
              {guiHasUpdate && guiLatest && (
                <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft">
                  <span>新版本可用:</span>
                  <b className="font-mono text-ink">v{guiLatest}</b>
                  {state.publishedAt && (
                    <span className="text-ink-faint">({new Date(state.publishedAt).toLocaleDateString()})</span>
                  )}
                </div>
              )}
              <div className="flex items-center gap-2 flex-wrap">
                {!blockPublicOneClick && canAutoUpdate && guiAu.status !== 'none' && (
                  <button
                    type="button"
                    onClick={startGuiAutoUpdate}
                    disabled={guiAu.status === 'checking' || guiAu.status === 'downloading'}
                    className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1"
                  >
                    {guiAu.status === 'checking' ? (
                      <><RefreshCw size={14} className="animate-spin" />检查中…</>
                    ) : guiAu.status === 'downloading' ? (
                      <><RefreshCw size={14} className="animate-spin" />下载中… {guiAu.percent || 0}%</>
                    ) : (
                      <>自动更新并重启</>
                    )}
                  </button>
                )}
                {!blockPublicOneClick && !canAutoUpdate && asset && guiDl.status !== 'done' && (
                  <button
                    type="button"
                    onClick={() => startGuiDownload(asset)}
                    disabled={guiDl.status === 'downloading'}
                    className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1"
                    title={`将下载 ${asset.name} 到${downloadDirHint}并自动启动安装`}
                  >
                    {guiDl.status === 'downloading' ? (
                      <><RefreshCw size={14} className="animate-spin" />下载中… {guiDl.percent || 0}%</>
                    ) : (
                      <>
                        一键下载并安装
                        {target && <span className="opacity-90 ml-0.5">· {target}</span>}
                        {asset.size > 0 && (
                          <span className="font-mono opacity-80">({Math.round(asset.size / 1048576)}MB)</span>
                        )}
                      </>
                    )}
                  </button>
                )}
                {state.htmlUrl && (
                  <button
                    type="button"
                    onClick={() => openExternalUrl(state.htmlUrl)}
                    className="text-accent underline text-[length:var(--fs-ui)] leading-[1.2] bg-transparent border-0 cursor-pointer p-0"
                  >
                    手动查看 Release
                  </button>
                )}
              </div>

              {canAutoUpdate && guiAu.status === 'downloading' && (
                <div className="space-y-1">
                  <div className="h-1.5 w-full rounded-full bg-[var(--cg-hover-strong)] overflow-hidden">
                    <div className="h-full bg-[var(--color-warning)] transition-all duration-150" style={{ width: `${guiAu.percent || 0}%` }} />
                  </div>
                  <div className="text-[length:var(--fs-meta)] leading-[1.2] text-[var(--cg-warn-ink)] font-mono tabular-nums">
                    {guiAu.total > 0
                      ? `${guiAu.percent || 0}% · ${Math.round((guiAu.received || 0) / 1048576)}/${Math.round((guiAu.total || 0) / 1048576)}MB`
                      : '下载中…'}
                  </div>
                </div>
              )}

              {guiAu.status === 'fallback' && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-1.5 space-y-1">
                  <div>自动更新通道异常，已回落手动下载{guiAu.message ? `：${guiAu.message}` : ''}</div>
                  {!blockPublicOneClick && asset && (
                    <button
                      type="button"
                      onClick={() => startGuiDownload(asset)}
                      disabled={guiDl.status === 'downloading'}
                      className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] underline disabled:opacity-50"
                    >
                      重试手动下载
                    </button>
                  )}
                </div>
              )}

              {guiDl.status === 'downloading' && (
                <div className="space-y-1">
                  <div className="h-1.5 w-full rounded-full bg-[var(--cg-hover-strong)] overflow-hidden">
                    <div className="h-full bg-[var(--color-warning)] transition-all duration-150" style={{ width: `${guiDl.percent || 0}%` }} />
                  </div>
                  <div className="text-[length:var(--fs-meta)] leading-[1.2] text-[var(--cg-warn-ink)] font-mono tabular-nums">
                    {guiDl.total > 0
                      ? `${guiDl.percent || 0}% · ${Math.round((guiDl.received || 0) / 1048576)}/${Math.round((guiDl.total || 0) / 1048576)}MB`
                      : '下载中…'}
                  </div>
                </div>
              )}

              {guiDl.status === 'done' && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-ok border rounded p-1.5 space-y-1">
                  <div>✓ 已下载并打开安装包</div>
                  {guiDl.path && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] break-all font-mono">{guiDl.path}</div>}
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted">
                    {guiDl.platform === 'darwin'
                      ? '把弹出的应用程序拖到「应用程序」文件夹即可。装完关闭旧版，运行新版。'
                      : guiDl.platform === 'win32'
                        ? 'SmartScreen 提示时点「更多信息 → 仍要运行」。装完关闭旧版，运行新版。'
                        : '装完关闭旧版，运行新版。'}
                  </div>
                </div>
              )}

              {guiDl.status === 'err' && (
                <div className="text-[length:var(--fs-ui)] leading-[1.2] text-error space-y-1">
                  <div>下载失败：{guiDl.message}</div>
                  {!blockPublicOneClick && asset && (
                    <button
                      type="button"
                      onClick={() => startGuiDownload(asset)}
                      className="text-[length:var(--fs-ui)] leading-[1.2] text-error/80 hover:text-error underline"
                    >
                      重试下载
                    </button>
                  )}
                </div>
              )}

              {!canAutoUpdate && !asset && guiHasUpdate && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-[var(--cg-warn-ink)]">
                  没找到当前平台的安装包，请点上方链接手动下载。
                </div>
              )}
            </>
          ) : state.status === 'err' ? (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error">检查失败:{state.message}</div>
          ) : (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success">✓ 已是最新版本</div>
          )}

          {state.status === 'ok' && state.staleError && (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning">结果可能过期:{state.staleError}</div>
          )}
        </>
      )}
    </div>
  );
}

function CliUpdateCard({
  state,
  ccHasUpdate,
  ccLatest,
  updating,
  updateRunning,
  result,
  logLines,
  installs,
  overrideDead,
  overridePaused,
  restoredNote,
  channelNote,
  channelResetError,
  retryingChannelReset,
  onRetryChannelReset,
  onCheckCc,
  onStartCcUpdate,
  doUpdateCancel,
  doUpdateTerminal,
  doInstall,
  switchActive,
  pauseOverride,
  clickMethod,
  onActivateManaged,
  uninstallManagedCli,
}) {
  const installListRef = useRef(null);
  const [manualPath, setManualPath] = useState('');

  return (
    <div
      data-testid="update-card-cli"
      tabIndex={-1}
      className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-2 outline-none"
    >
      {channelResetError && (
        <div
          role="alert"
          data-testid="cli-channel-reset-error"
          className="text-[length:var(--fs-ui)] leading-[1.2] text-error bg-error/10 border border-error/25 rounded p-2 space-y-1.5"
        >
          <div className="leading-snug">{channelResetError}</div>
          <button
            type="button"
            data-testid="cli-channel-reset-retry-btn"
            disabled={retryingChannelReset || updating}
            onClick={onRetryChannelReset}
            className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded border border-error/40 text-error hover:bg-error/15 disabled:opacity-50"
          >
            {retryingChannelReset ? '恢复中…' : '重试恢复跟随'}
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-medium text-ink">Claude Code CLI</span>
            {state.method && state.installed !== false && (
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">· {state.method}</span>
            )}
            {state.installed === false ? (
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">未安装</span>
            ) : state.currentVersion ? (
              <span className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">v{state.currentVersion}</span>
            ) : (state.updating || updateRunning) ? (
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint">更新中…</span>
            ) : state.loadError ? (
              <button type="button" onClick={onCheckCc} className="text-[length:var(--fs-ui)] leading-[1.2] text-error hover:underline font-body">
                检测超时,点重试
              </button>
            ) : (
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">加载中…</span>
            )}
            {ccHasUpdate && ccLatest && (
              <span className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent">→ v{ccLatest}</span>
            )}
          </div>
        </div>

        {state.installed === false ? (
          <div className="flex gap-1 shrink-0">
            <button
              type="button"
              onClick={() => doInstall('npm')}
              disabled={updating}
              className="px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 inline-flex items-center gap-1"
            >
              {updating && <RefreshCw size={14} className="animate-spin" />}
              npm 安装
            </button>
            <button
              type="button"
              onClick={() => doInstall('native')}
              disabled={updating}
              className="px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded-md hover:bg-[var(--cg-warn-bg)] disabled:opacity-50"
            >
              官方安装器
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onCheckCc}
            disabled={state.status === 'checking' || updating}
            title="检查 Claude Code CLI 更新"
            className="px-1.5 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink cg-hover disabled:opacity-50 inline-flex items-center gap-1 shrink-0 transition-colors"
          >
            <RefreshCw size={14} className={state.status === 'checking' ? 'animate-spin' : ''} />
            {state.status === 'checking' ? '检查中…' : '检查更新'}
          </button>
        )}
      </div>

      {state.installed !== false && state.path && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body break-all">
          检测对象:{METHOD_LABEL[state.method] || state.method || '未知方式'} · <code className="font-mono">{state.path}</code>
        </div>
      )}

      {state.installed === false && (
        <>
          <div className="text-[length:var(--fs-ui)] text-ink-faint leading-snug">
            <b>npm</b>:走 npm 源、终端有下载进度,需 Node ≥ 20。
            <b>官方安装器</b>:自包含二进制、不依赖 Node。两者都需联网,墙内请先开代理。
          </div>
          <div className="border-t border-canvas-deep/35 pt-2 space-y-1.5">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
              已经装了却检测不到?手动指定 claude 路径
              <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint mt-0.5">
                终端运行 <code className="font-mono">which claude</code>(mac/linux)或 <code className="font-mono">where claude</code>(Windows)拿到完整路径填入
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeReactKeydown(e) && !updating && manualPath.trim()) {
                    e.preventDefault();
                    switchActive(manualPath.trim());
                  }
                }}
                placeholder="claude 可执行文件的完整路径"
                className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[1.2] font-mono bg-canvas border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none"
              />
              <button
                type="button"
                disabled={updating || !manualPath.trim()}
                onClick={() => switchActive(manualPath.trim())}
                className="shrink-0 px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50"
              >
                使用此路径
              </button>
            </div>
          </div>
        </>
      )}

      {state.status === 'ok' && (
        (state.updating || updateRunning) ? (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-2 flex items-center gap-1.5">
            <RefreshCw size={14} className="animate-spin shrink-0" />
            <span>Claude Code 正在后台更新中…</span>
          </div>
        ) : ccHasUpdate ? (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded p-2 space-y-1.5">
            {ccLatest && (
              <div className="flex items-center gap-1.5">
                <span>Claude Code 新版:</span>
                <b className="font-mono">v{ccLatest}</b>
              </div>
            )}
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={onStartCcUpdate}
                disabled={updating || updateRunning}
                className="px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1"
              >
                {updating ? <><RefreshCw size={14} className="animate-spin" />更新中…</> : <>一键更新</>}
              </button>
              {state.method !== 'managed' && (
                <button
                  type="button"
                  onClick={doUpdateTerminal}
                  disabled={updating || updateRunning}
                  className="text-[length:var(--fs-ui)] leading-[1.2] text-[var(--cg-warn-ink)] opacity-85 hover:opacity-100 underline disabled:opacity-50"
                  title="若应用内更新卡住(如 npm 需 sudo),改用外部终端"
                >
                  改用终端
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success">✓ 已是最新版本</div>
        )
      )}

      {state.status === 'err' && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error">
          检查更新失败:{state.error || '未知原因'}
        </div>
      )}

      {state.status === 'ok' && state.staleError && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning">结果可能过期:{state.staleError}</div>
      )}

      {overrideDead && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-warning/10 border border-warning/30 text-warning rounded p-2 space-y-1.5">
          <div className="leading-snug">
            手动指定的 claude 路径已失效:<code className="font-mono break-all">{overrideDead.override}</code>
            {(() => {
              const act = Array.isArray(installs) ? installs.find((i) => i.active) : null;
              return act
                ? <>;当前回落:<code className="font-mono break-all">{act.path}</code>{act.version ? `(v${act.version})` : ''}</>
                : ';且未找到可回落的安装';
            })()}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={pauseOverride}
              disabled={updating}
              className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] rounded-md border border-warning/40 text-warning hover:bg-warning/15 disabled:opacity-50"
            >
              暂停指定(可恢复)
            </button>
            <button
              type="button"
              onClick={() => installListRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] rounded-md border border-warning/40 text-warning hover:bg-warning/15"
            >
              重新选择
            </button>
            <button
              type="button"
              onClick={() => switchActive('')}
              disabled={updating}
              className="px-1.5 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] text-warning/80 hover:text-warning underline disabled:opacity-50"
              title="彻底删除手动指定,永久回到自动解析(不再自动回钉)"
            >
              彻底清除
            </button>
          </div>
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning/80">暂停后该路径重装恢复时会自动回钉;彻底清除则永久转自动解析。</div>
        </div>
      )}

      {overridePaused && !overrideDead && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep text-ink-muted rounded p-2 space-y-1.5">
          <div className="leading-snug">
            已暂停手动指定:<code className="font-mono break-all">{overridePaused.path}</code>(等待重装恢复;重装成功后自动回钉)
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => switchActive(overridePaused.path)}
              disabled={updating}
              className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-deep/40 disabled:opacity-50"
              title="立即探测该路径并恢复钉选(路径仍无效会提示失败)"
            >
              立即恢复
            </button>
            {(() => {
              const act = Array.isArray(installs) ? installs.find((i) => i.active && !i.broken) : null;
              return (act && act.path !== overridePaused.path)
                ? (
                  <button
                    type="button"
                    onClick={() => switchActive(act.path)}
                    disabled={updating}
                    className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-deep/40 disabled:opacity-50"
                    title={act.path}
                  >
                    改钉当前活跃安装
                  </button>
                )
                : null;
            })()}
            <button
              type="button"
              onClick={() => switchActive('')}
              disabled={updating}
              className="px-1.5 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint hover:text-ink-muted underline disabled:opacity-50"
            >
              彻底清除
            </button>
          </div>
        </div>
      )}

      {restoredNote != null && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-ok border rounded p-2 break-words">
          ✓ 已自动恢复你的手动指定:<code className="font-mono break-all">{restoredNote}</code>
        </div>
      )}

      {/* 使用哪个 Claude：仅保留「原生版 / npm 版」双按钮，更新策略严格跟随所选安装方式 */}
      <div ref={installListRef} className="border-t border-canvas-deep/35 pt-2 space-y-1.5">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          使用哪个 Claude
          {Array.isArray(installs) && installs.length > 0 && (
            <span className="text-ink-faint">（检测到 {installs.length} 处安装）</span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          {[['native', '原生版(官方安装器)'], ['npm', 'npm 版']].map(([m, label]) => {
            const list = Array.isArray(installs) ? installs.filter((i) => i.method === m && !i.broken) : [];
            const it = list.find((i) => i.active) || list[0] || null;
            const isActive = !!(it && it.active);
            return (
              <button
                key={m}
                type="button"
                data-testid={`cli-method-${m}`}
                disabled={updating}
                onClick={() => clickMethod(m)}
                className={`px-2 py-1.5 text-left rounded-md border transition-colors disabled:opacity-50 ${
                  isActive
                    ? 'bg-accent/10 border-accent/40 cursor-default'
                    : 'bg-canvas border-canvas-deep hover:border-accent/40'
                }`}
              >
                <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink">{label}</span>
                <span className={`block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body mt-0.5 ${isActive ? 'text-accent' : it ? 'text-ink-muted' : 'text-ink-faint'}`}>
                  {isActive ? `当前使用${it.version ? ` · v${it.version}` : ''}`
                    : it ? `已安装${it.version ? ` v${it.version}` : ''} · 点击切换`
                    : '未安装 · 点击安装'}
                </span>
              </button>
            );
          })}
        </div>

        {Array.isArray(installs) && installs.some((i) => i.managed || i.method === 'managed') && (() => {
          const managedItem = installs.find((i) => i.managed || i.method === 'managed');
          return (
            <div
              data-testid="settings-managed-cli-card"
              className="rounded-md border border-canvas-deep bg-canvas p-2 flex items-center justify-between gap-2 flex-wrap"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink flex items-center gap-1.5 flex-wrap">
                  <span>应用托管版</span>
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1 rounded border border-accent/40 text-accent">托管</span>
                  {managedItem.version && <span className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted">v{managedItem.version}</span>}
                  {managedItem.active && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1 rounded cg-tone-ok border">当前使用</span>}
                </div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate mt-0.5" title={managedItem.path}>
                  {managedItem.path}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {!managedItem.active && (
                  <button
                    type="button"
                    data-testid="settings-activate-managed-btn"
                    disabled={updating}
                    onClick={onActivateManaged}
                    className="px-2 py-0.5 rounded-md border border-accent/40 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent hover:bg-accent/10 disabled:opacity-50"
                  >
                    启用托管版
                  </button>
                )}
                <button
                  type="button"
                  data-testid="settings-uninstall-managed-btn"
                  disabled={updating}
                  onClick={() => uninstallManagedCli()}
                  className="px-2 py-0.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error hover:border-error/40 disabled:opacity-50"
                >
                  卸载托管版
                </button>
              </div>
            </div>
          );
        })()}

        {Array.isArray(installs) && (
          installs.some((i) => i.method !== 'native' && i.method !== 'npm')
          || installs.some((i) => i.broken)
          || installs.filter((i) => i.method === 'native').length > 1
          || installs.filter((i) => i.method === 'npm').length > 1
        ) && (
          <div className="space-y-1">
            {installs.map((it) => {
              const label = METHOD_LABEL[it.method] || it.method || '未知';
              const isManaged = Boolean(it.managed || it.method === 'managed');
              return (
                <button
                  key={it.path}
                  type="button"
                  disabled={updating || it.active || it.broken}
                  onClick={() => (isManaged ? onActivateManaged() : switchActive(it.path))}
                  title={it.broken ? (it.reason || '壳包未完成安装') : undefined}
                  className={`w-full flex items-center gap-2 px-2 py-1.5 text-left rounded-md border transition-colors ${
                    it.active
                      ? 'bg-accent/10 border-accent/40 cursor-default'
                      : it.broken
                        ? 'bg-canvas border-warning/40 cursor-not-allowed opacity-80'
                        : 'bg-canvas border-canvas-deep hover:border-accent/40 disabled:opacity-50'
                  }`}
                >
                  <span className={`shrink-0 w-3.5 h-3.5 rounded-full border grid place-items-center ${it.active ? 'border-accent' : 'border-ink-faint'}`}>
                    {it.active && <span className="w-2 h-2 rounded-full bg-accent" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink">
                      {label}{it.version ? ` · v${it.version}` : ''}{it.active ? ' · 当前' : ''}
                      {isManaged && <span className="ml-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent border border-accent/40 rounded px-1">应用托管</span>}
                      {it.shim && !it.broken && <span className="ml-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint border border-canvas-deep rounded px-1">npm 壳包</span>}
                      {it.broken && <span className="ml-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning border border-warning/40 rounded px-1">不可用</span>}
                    </span>
                    <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate">{it.path}</span>
                    {it.broken && (
                      <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning font-body">
                        {it.reason || '壳包未完成安装'};不可选择,可用上方按钮重装修复
                      </span>
                    )}
                  </span>
                  {!it.active && !it.broken && <span className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-body">切换</span>}
                </button>
              );
            })}
          </div>
        )}
        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
          切换后立即对聊天/子代理/MCP 生效（不重装、不下载），更新来源自动跟随当前安装方式。
        </div>
      </div>

      {(updateRunning || logLines.length > 0) && (
        <div className="space-y-1">
          {updateRunning && (
            <div className="flex justify-end">
              <button onClick={doUpdateCancel}
                type="button"
                className="text-[length:var(--fs-ui)] leading-[1.2] text-error hover:underline"
                title="终止本次更新(可能留下半成品安装,重跑一次更新即可补齐)">取消更新</button>
            </div>
          )}
          <pre className="text-[length:var(--fs-ui)] leading-snug font-mono text-ink-soft bg-canvas border border-canvas-deep rounded p-2 max-h-36 overflow-auto whitespace-pre-wrap break-all">
            {logLines.length ? logLines.join('\n') : '启动中…'}{updateRunning && <span className="animate-pulse"> ▌</span>}
          </pre>
        </div>
      )}

      {channelNote && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning">{channelNote}</div>
      )}

      {result && (
        result.ok
          ? (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-ok border rounded p-1.5 break-words">
              {result.installedMethod
                ? <>✓ 检测到 {result.installedMethod === 'npm' ? 'npm 版' : '原生版'}安装完成,已自动切换使用。</>
                : result.done
                  ? <>✓ 更新完成。点上方「检查更新」确认新版本。</>
                  : <>✓ 已在终端启动 <code className="font-mono break-all">{result.command}</code>。安装完成后会自动检测并切换(约 5 秒内)。</>}
            </div>
          )
          : (
            <div className="text-[length:var(--fs-ui)] leading-[1.2] text-error space-y-1">
              <div>更新失败:{result.error}</div>
              <div className="flex items-center gap-3">
                {ccHasUpdate && (
                  <button
                    type="button"
                    onClick={onStartCcUpdate}
                    disabled={updating || updateRunning}
                    className="text-[length:var(--fs-ui)] leading-[1.2] text-error/80 hover:text-error underline disabled:opacity-50"
                  >
                    重试
                  </button>
                )}
                {state.method !== 'managed' && (
                  <button
                    type="button"
                    onClick={doUpdateTerminal}
                    disabled={updating || updateRunning}
                    className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error/80 hover:text-error underline disabled:opacity-50"
                  >
                    改用终端更新
                  </button>
                )}
              </div>
            </div>
          )
      )}
    </div>
  );
}

/**
 * 桌面与移动端共用的完整毛玻璃「软件更新」浮层内容体：
 * - 单一数据源（updateStore），关闭浮层不中断后台下载/更新；
 * - 打开时同步拉取 GUI/CLI 状态与安装明细，并对存量显式 updateChannel 执行单飞自动复位（失败显式提示与阻断，绝不静默吞错）。
 */
function UpdatePopoverPanel({
  open,
  onClose,
  updateNotice = null,
  appVersion = '',
  focusSection = null,
  popoverContentRef,
  maxScrollHeightClass = 'max-h-[calc(var(--app-h,100dvh)*0.68)]',
}) {
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restartBlockedReason, setRestartBlockedReason] = useState('');
  const [channelResetError, setChannelResetError] = useState('');
  const [retryingChannelReset, setRetryingChannelReset] = useState(false);
  const mountedRef = useRef(true);
  const alignSeqRef = useRef(0);
  const raf1Ref = useRef(0);
  const raf2Ref = useRef(0);
  const highlightTimerRef = useRef(0);
  const highlightedElRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const guiInfo = useUpdateStore((s) => s.guiInfo);
  const guiCheckStatus = useUpdateStore((s) => s.guiCheckStatus);
  const guiCheckError = useUpdateStore((s) => s.guiCheckError);
  const guiAu = useUpdateStore((s) => s.guiAu);
  const guiDl = useUpdateStore((s) => s.guiDl);
  const ccInfo = useUpdateStore((s) => s.ccInfo);
  const ccCheckStatus = useUpdateStore((s) => s.ccCheckStatus);
  const ccLoadError = useUpdateStore((s) => s.ccLoadError);
  const ccRunning = useUpdateStore((s) => s.ccRunning);
  const ccBusy = useUpdateStore((s) => s.ccBusy);
  const ccResult = useUpdateStore((s) => s.ccResult);
  const ccLogLines = useUpdateStore((s) => s.ccLogLines);
  const ccInstalls = useUpdateStore((s) => s.ccInstalls);
  const ccOverrideDead = useUpdateStore((s) => s.ccOverrideDead);
  const ccOverridePaused = useUpdateStore((s) => s.ccOverridePaused);
  const ccRestoredNote = useUpdateStore((s) => s.ccRestoredNote);
  const ccChannelNote = useUpdateStore((s) => s.ccChannelNote);
  const cornerDismissed = useUpdateStore((s) => s.cornerDismissed);

  const fetchGuiVersionOnly = useUpdateStore((s) => s.fetchGuiVersionOnly);
  const checkGuiUpdate = useUpdateStore((s) => s.checkGuiUpdate);
  const startGuiAutoUpdate = useUpdateStore((s) => s.startGuiAutoUpdate);
  const startGuiDownload = useUpdateStore((s) => s.startGuiDownload);
  const restartGuiApp = useUpdateStore((s) => s.restartGuiApp);
  const loadCcVersion = useUpdateStore((s) => s.loadCcVersion);
  const checkCcUpdate = useUpdateStore((s) => s.checkCcUpdate);
  const loadCcInstalls = useUpdateStore((s) => s.loadCcInstalls);
  const switchCcActive = useUpdateStore((s) => s.switchCcActive);
  const activateManagedCli = useUpdateStore((s) => s.activateManagedCli);
  const uninstallManagedCli = useUpdateStore((s) => s.uninstallManagedCli);
  const pauseCcOverride = useUpdateStore((s) => s.pauseCcOverride);
  const startCcUpdate = useUpdateStore((s) => s.startCcUpdate);
  const cancelCcUpdate = useUpdateStore((s) => s.cancelCcUpdate);
  const startCcUpdateTerminal = useUpdateStore((s) => s.startCcUpdateTerminal);
  const installCc = useUpdateStore((s) => s.installCc);
  const reconcileCcUpdate = useUpdateStore((s) => s.reconcileCcUpdate);
  const dismissCornerFinished = useUpdateStore((s) => s.dismissCornerFinished);
  const loadOnboardingStatus = useOnboardingStore((s) => s.loadOnboardingStatus);

  const runningSessionIds = useStore((s) => s.runningSessionIds);
  const runningCwds = useStore((s) => s.runningCwds);
  const pendingPermissions = useStore((s) => s.pendingPermissions);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = isControlFeedRestricted(remoteAuth);
  const { feed: controlFeed } = useControlFeed();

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

  // r325b E.2: 存量显式更新渠道单飞自动复位（委托 updateStore 单飞，卸载或过期请求跳过 setState）
  const ensureAutoChannelAligned = useCallback(async ({ force = false, afterSwitch = false } = {}) => {
    const seq = ++alignSeqRef.current;
    const res = await useUpdateStore.getState().ensureCcAutoChannelAligned({ force, afterSwitch });
    if (mountedRef.current && seq === alignSeqRef.current && !res?.stale) {
      setChannelResetError(res?.ok ? '' : (res?.error || '历史更新渠道恢复跟随失败，请先重试'));
    }
    return res;
  }, []);

  // 浮层打开时拉取最新 GUI/CLI 完整状态并检查存量显式渠道自动复位
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    void fetchGuiVersionOnly();
    void loadCcVersion();
    void loadCcInstalls();
    void reconcileCcUpdate();
    void loadOnboardingStatus({ autoOpen: false });
    void (async () => {
      const aligned = await ensureAutoChannelAligned({ force: true });
      if (alive && aligned?.ok && aligned.reset) {
        await checkCcUpdate();
      }
    })();
    const onChannelChanged = () => {
      void loadCcVersion();
      void loadCcInstalls();
    };
    window.addEventListener('cgui:claude-channel-changed', onChannelChanged);
    return () => {
      alive = false;
      window.removeEventListener('cgui:claude-channel-changed', onChannelChanged);
    };
  }, [
    open,
    fetchGuiVersionOnly,
    loadCcVersion,
    loadCcInstalls,
    reconcileCcUpdate,
    loadOnboardingStatus,
    ensureAutoChannelAligned,
    checkCcUpdate,
  ]);

  // 打开瞬间先同步将焦点移入浮层容器（消除第 0 帧焦点未到位竞态）；
  // 再经双帧 rAF 定位并高亮目标卡片（2s 品牌高亮环），关闭/卸载时彻底清理零泄漏。
  useLayoutEffect(() => {
    if (!open) return undefined;
    const container = popoverContentRef?.current;
    if (container && document.activeElement && !container.contains(document.activeElement)) {
      container.focus?.({ preventScroll: true });
    }
    return undefined;
  }, [open, popoverContentRef]);

  useEffect(() => {
    const clearHighlight = () => {
      if (raf1Ref.current) { cancelAnimationFrame(raf1Ref.current); raf1Ref.current = 0; }
      if (raf2Ref.current) { cancelAnimationFrame(raf2Ref.current); raf2Ref.current = 0; }
      if (highlightTimerRef.current) { clearTimeout(highlightTimerRef.current); highlightTimerRef.current = 0; }
      if (highlightedElRef.current) {
        highlightedElRef.current.classList.remove('ring-2', 'ring-accent', 'ring-offset-1');
        highlightedElRef.current = null;
      }
    };
    if (!open) {
      clearHighlight();
      return undefined;
    }
    if (typeof requestAnimationFrame !== 'function') return clearHighlight;
    raf1Ref.current = requestAnimationFrame(() => {
      raf1Ref.current = 0;
      raf2Ref.current = requestAnimationFrame(() => {
        raf2Ref.current = 0;
        const container = popoverContentRef?.current;
        if (!container) return;
        const cardTestId = focusSection === 'cc-update'
          ? 'update-card-cli'
          : (focusSection === 'gui-update' ? 'update-card-gui' : null);
        const targetEl = cardTestId ? container.querySelector(`[data-testid="${cardTestId}"]`) : null;
        if (targetEl) {
          targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
          targetEl.focus?.({ preventScroll: true });
          targetEl.classList.add('ring-2', 'ring-accent', 'ring-offset-1');
          highlightedElRef.current = targetEl;
          highlightTimerRef.current = setTimeout(() => {
            highlightTimerRef.current = 0;
            targetEl.classList.remove('ring-2', 'ring-accent', 'ring-offset-1');
            if (highlightedElRef.current === targetEl) highlightedElRef.current = null;
          }, 2000);
        } else if (!container.contains(document.activeElement)) {
          container.focus?.({ preventScroll: true });
        }
      });
    });
    return clearHighlight;
  }, [open, focusSection, popoverContentRef]);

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

  const currentVersion = String(guiInfo?.currentVersion || appVersion || '').trim().replace(/^v/i, '');
  const isLocalBuild = guiInfo?.localBuild === true;
  const mergedFeed = useMemo(
    () => mergeGuiUpdateWithFeed({
      guiInfo,
      updateNotice,
      feedRelease: controlFeed?.release || null,
      dismissedReleases: controlFeed?.dismissed?.release || [],
    }),
    [guiInfo, updateNotice, controlFeed],
  );
  const guiLatest = mergedFeed.maxVersion || guiInfo?.latestVersion || updateNotice?.gui || null;
  const ccLatest = ccInfo?.latestVersion || updateNotice?.cc || null;
  const asset = pickAssetForPlatform(guiInfo?.assets, guiInfo?.serverPlatform);
  const target = describeAssetTarget(asset, guiInfo?.serverPlatform);
  const canAutoUpdate = isTauri() && !isLocalBuild && guiAu.status !== 'fallback';
  const guiHasUpdate = !isLocalBuild && Boolean(guiInfo?.hasUpdate || updateNotice?.gui || mergedFeed.feedVersion);
  const ccHasUpdate = Boolean(ccInfo?.hasUpdate || updateNotice?.cc);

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

  const isRunning = summary.kind === 'both-updating'
    || summary.kind === 'gui-downloading'
    || summary.kind === 'cli-updating'
    || summary.kind === 'checking';
  const isDone = guiDl.status === 'done' || Boolean(ccResult?.ok);
  const isFailed = (!isLocalBuild && (guiDl.status === 'err' || guiAu.status === 'fallback'))
    || (ccResult != null && ccResult.ok === false);
  const hasFinished = !cornerDismissed && (isDone || isFailed);

  const handleRestartNow = async () => {
    setRestartBlockedReason('');
    const ok = await restartGuiApp({ silentDialog: true });
    if (!ok) {
      const reason = useUpdateStore.getState().lastRestartBlockReason;
      setConfirmRestart(false);
      setRestartBlockedReason(reason || '未执行重启（请查看提示原因后重试）。');
    }
  };

  const handleCheckCc = async () => {
    const aligned = await ensureAutoChannelAligned();
    if (!aligned.ok) return;
    await checkCcUpdate();
  };

  const handleStartCcUpdate = async () => {
    const aligned = await ensureAutoChannelAligned();
    if (!aligned?.ok) return;
    if (aligned.reset) {
      await checkCcUpdate({ withInstalls: false });
      const latest = useUpdateStore.getState();
      if (latest.ccCheckStatus === 'err' || latest.ccInfo?.error || !latest.ccInfo?.hasUpdate) {
        return;
      }
    }
    await startCcUpdate();
  };

  const handlePauseOverride = async () => {
    await pauseCcOverride();
    const aligned = await ensureAutoChannelAligned({ afterSwitch: true });
    if (aligned?.ok && aligned.reset) {
      await checkCcUpdate();
    }
  };

  const handleStartCcUpdateTerminal = async () => {
    const aligned = await ensureAutoChannelAligned();
    if (!aligned.ok) return;
    await startCcUpdateTerminal();
  };

  const handleSwitchActive = async (targetPath) => {
    await switchCcActive(targetPath);
    const aligned = await ensureAutoChannelAligned({ afterSwitch: true });
    if (aligned?.ok && aligned.reset) {
      await checkCcUpdate();
    }
  };

  const handleInstall = async (method) => {
    const aligned = await ensureAutoChannelAligned();
    if (!aligned.ok) return;
    await installCc(method, ccInfo?.installed !== false);
  };

  const handleRetryChannelReset = async () => {
    setRetryingChannelReset(true);
    try {
      const aligned = await ensureAutoChannelAligned({ force: true });
      if (aligned?.ok) {
        await checkCcUpdate();
      }
    } finally {
      if (mountedRef.current) setRetryingChannelReset(false);
    }
  };

  const clickMethod = async (m) => {
    useUpdateStore.setState({ ccBusy: true });
    let fresh = Array.isArray(ccInstalls) ? ccInstalls : [];
    try { fresh = (await (await fetch('/api/claude-installs')).json()).installs || []; } catch {}
    useUpdateStore.setState((s) => ({ ccInstalls: fresh, ccBusy: s.ccRunning }));
    const list = fresh.filter((i) => i.method === m && !i.broken);
    if (list.find((i) => i.active)) {
      const aligned = await ensureAutoChannelAligned({ afterSwitch: true });
      if (aligned?.ok && aligned.reset) {
        await checkCcUpdate();
      }
      return;
    }
    if (list.length > 0) {
      await switchCcActive(list[0].path);
      const aligned = await ensureAutoChannelAligned({ afterSwitch: true });
      if (aligned?.ok && aligned.reset) {
        await checkCcUpdate();
      }
      return;
    }
    const aligned = await ensureAutoChannelAligned();
    if (!aligned?.ok) return;
    await installCc(m, ccInfo?.installed !== false);
  };

  const handleActivateManaged = async () => {
    await activateManagedCli(true);
    const aligned = await ensureAutoChannelAligned({ afterSwitch: true });
    if (aligned?.ok && aligned.reset) {
      await checkCcUpdate();
    }
  };

  const guiState = { ...(guiInfo || {}), status: guiCheckStatus, message: guiCheckError };
  const ccState = { ...(ccInfo || {}), status: ccCheckStatus, loadError: ccLoadError };
  const downloadDirHint = guiInfo?.serverPlatform === 'win32' ? '下载目录' : '~/Downloads';
  const activeHintParts = [];
  if (activeSessionStats.runningCount > 0) activeHintParts.push(`${activeSessionStats.runningCount} 个运行中`);
  if (activeSessionStats.pendingCount > 0) activeHintParts.push(`${activeSessionStats.pendingCount} 个待审批`);

  return (
    <div
      ref={popoverContentRef}
      tabIndex={-1}
      data-testid="version-update-popover"
      className="cgui-glass-pop w-full max-h-full rounded-panel flex flex-col overflow-hidden outline-none"
    >
      <div className="shrink-0 px-3 py-2 border-b border-canvas-deep flex items-center justify-between bg-canvas-warm/60">
        <div className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink font-body">软件更新</div>
        <button
          type="button"
          aria-label="收起"
          title="收起（后台更新继续运行）"
          onClick={onClose}
          className="w-7 h-7 rounded-control inline-flex items-center justify-center cg-hover text-ink-muted hover:text-ink transition-colors"
        >
          <X size={14} />
        </button>
      </div>

      <div className={`flex-1 min-h-0 p-3 space-y-2.5 ${maxScrollHeightClass} overflow-y-auto text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body`}>
        <GuiUpdateCard
          state={guiState}
          currentVersion={currentVersion}
          guiHasUpdate={guiHasUpdate}
          guiLatest={guiLatest}
          isLocalBuild={isLocalBuild}
          guiAu={guiAu}
          guiDl={guiDl}
          canAutoUpdate={canAutoUpdate}
          asset={asset}
          target={target}
          downloadDirHint={downloadDirHint}
          activeSessionStats={activeSessionStats}
          activeHintParts={activeHintParts}
          confirmRestart={confirmRestart}
          setConfirmRestart={setConfirmRestart}
          restartBlockedReason={restartBlockedReason}
          handleRestartNow={handleRestartNow}
          checkGuiUpdate={checkGuiUpdate}
          startGuiAutoUpdate={startGuiAutoUpdate}
          startGuiDownload={startGuiDownload}
          onClose={onClose}
          mergedFeed={mergedFeed}
          isRestricted={isRestricted}
        />

        <CliUpdateCard
          state={ccState}
          ccHasUpdate={ccHasUpdate}
          ccLatest={ccLatest}
          updating={ccBusy}
          updateRunning={ccRunning}
          result={ccResult}
          logLines={ccLogLines}
          installs={ccInstalls}
          overrideDead={ccOverrideDead}
          overridePaused={ccOverridePaused}
          restoredNote={ccRestoredNote}
          channelNote={ccChannelNote}
          channelResetError={channelResetError}
          retryingChannelReset={retryingChannelReset}
          onRetryChannelReset={handleRetryChannelReset}
          onCheckCc={handleCheckCc}
          onStartCcUpdate={handleStartCcUpdate}
          doUpdateCancel={cancelCcUpdate}
          doUpdateTerminal={handleStartCcUpdateTerminal}
          doInstall={handleInstall}
          switchActive={handleSwitchActive}
          pauseOverride={handlePauseOverride}
          clickMethod={clickMethod}
          onActivateManaged={handleActivateManaged}
          uninstallManagedCli={uninstallManagedCli}
        />
      </div>

      <div className="shrink-0 px-3 py-2 border-t border-canvas-deep bg-canvas-warm/40 flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="update-popover-goto-about"
          onClick={() => {
            onClose();
            try {
              window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { tab: 'about' } }));
            } catch {}
          }}
          className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body transition-colors"
        >
          查看关于与诊断 →
        </button>
        {!isRunning && hasFinished && (
          <button
            type="button"
            onClick={() => { dismissCornerFinished(); onClose(); }}
            className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink underline"
          >
            关闭提示
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * r325b 移动端唯一常驻「软件更新」模态宿主（仅在 isMobile === true 时由 App 顶层挂载）：
 * - 唯一监听 cgui:open-update-popover，通过 document.body Portal 渲染居中毛玻璃模态；
 * - 逃逸抽屉 transform 包含块且抽屉卸载不销毁模态；
 * - 严格守卫 [data-cgui-confirm] 多层 Esc 栈与焦点归还。
 */
export function MobileUpdateModalHost({ updateNotice = null, appVersion = '' }) {
  const [open, setOpen] = useState(false);
  const [focusSection, setFocusSection] = useState(null);
  const popoverContentRef = useRef(null);
  const openerElRef = useRef(null);

  const closeModal = useCallback(() => {
    setOpen(false);
    setFocusSection(null);
    const opener = openerElRef.current;
    openerElRef.current = null;
    if (opener && opener.isConnected) {
      opener.focus?.();
    }
  }, []);

  useEffect(() => {
    const consumePending = (explicitFocus = null, opener = null) => {
      let pending = explicitFocus;
      if (typeof window !== 'undefined' && window.__cguiPendingUpdatePopoverFocus) {
        pending = pending || window.__cguiPendingUpdatePopoverFocus;
        delete window.__cguiPendingUpdatePopoverFocus;
      }
      const candidate = opener || (typeof document !== 'undefined' ? document.activeElement : null);
      if (candidate && candidate !== document.body && candidate !== document.documentElement) {
        openerElRef.current = candidate;
      }
      setFocusSection(pending || null);
      setOpen(true);
      window.dispatchEvent(new CustomEvent('cgui:dismiss-update-modal'));
    };

    if (typeof window !== 'undefined' && window.__cguiPendingUpdatePopoverFocus) {
      consumePending();
    }

    const onOpenEvent = (e) => {
      consumePending(e?.detail?.focus || null, e?.detail?.openerEl || null);
    };
    window.addEventListener('cgui:open-update-popover', onOpenEvent);
    return () => window.removeEventListener('cgui:open-update-popover', onOpenEvent);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-confirm]')) return;
      e.preventDefault();
      e.stopPropagation();
      closeModal();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [open, closeModal]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      data-testid="mobile-update-modal-backdrop"
      className="fixed inset-0 z-[260] bg-black/40 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeModal();
      }}
    >
      <div className="w-[min(348px,calc(var(--app-w,100vw)-2rem))] max-h-[80%] flex flex-col">
        <UpdatePopoverPanel
          open={open}
          onClose={closeModal}
          updateNotice={updateNotice}
          appVersion={appVersion}
          focusSection={focusSection}
          popoverContentRef={popoverContentRef}
          maxScrollHeightClass="max-h-full"
        />
      </div>
    </div>,
    document.body,
  );
}

/**
 * r325b 左下角 / 收起态融合顶栏单入口毛玻璃「软件更新」组件：
 * - 展开态（topbarFallback=false）：使用 .cgui-stable-btn 预置全 8 态槽位（宽度差 <= 1px），向上弹出；
 * - 收起态（topbarFallback=true）：空闲态为 28×28 紧凑图标钮，非空闲态为 <= 84px 紧凑短胶囊，向下弹出；
 * - 桌面端作为唯一宿主监听 cgui:open-update-popover；移动端仅在 mobileTriggerOnly=true 时纯派发事件交由 MobileUpdateModalHost 渲染。
 */
export function SidebarUpdateControl({
  compact = false,
  topbarFallback = false,
  drop = 'up',
  mobileTriggerOnly = false,
  updateNotice = null,
  appVersion = '',
  onPopoverOpen = null,
}) {
  const [open, setOpen] = useState(false);
  const [focusSection, setFocusSection] = useState(null);
  const btnRef = useRef(null);
  const popoverContentRef = useRef(null);

  const guiInfo = useUpdateStore((s) => s.guiInfo);
  const guiCheckStatus = useUpdateStore((s) => s.guiCheckStatus);
  const guiAu = useUpdateStore((s) => s.guiAu);
  const guiDl = useUpdateStore((s) => s.guiDl);
  const ccInfo = useUpdateStore((s) => s.ccInfo);
  const ccCheckStatus = useUpdateStore((s) => s.ccCheckStatus);
  const ccRunning = useUpdateStore((s) => s.ccRunning);
  const ccResult = useUpdateStore((s) => s.ccResult);
  const cornerDismissed = useUpdateStore((s) => s.cornerDismissed);
  const { feed: controlFeed } = useControlFeed();

  const currentVersion = String(guiInfo?.currentVersion || appVersion || '').trim().replace(/^v/i, '');

  const mergedFeed = useMemo(
    () => mergeGuiUpdateWithFeed({
      guiInfo,
      updateNotice,
      feedRelease: controlFeed?.release || null,
      dismissedReleases: controlFeed?.dismissed?.release || [],
    }),
    [guiInfo, updateNotice, controlFeed],
  );
  const effectiveNotice = useMemo(() => {
    if (!mergedFeed.maxVersion && !updateNotice) return updateNotice;
    if (mergedFeed.maxVersion && guiInfo?.localBuild !== true) {
      return { ...(updateNotice || {}), gui: mergedFeed.maxVersion };
    }
    return updateNotice;
  }, [mergedFeed.maxVersion, updateNotice, guiInfo?.localBuild]);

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
        updateNotice: effectiveNotice,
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
      effectiveNotice,
      currentVersion,
    ],
  );

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    setFocusSection(null);
    if (restoreFocus && btnRef.current?.isConnected) {
      btnRef.current.focus();
    }
  }, []);

  const handlePopoverVisible = useCallback(() => {
    const container = popoverContentRef.current;
    if (container && !container.contains(document.activeElement)) {
      container.focus({ preventScroll: true });
    }
  }, []);

  // 桌面态唯一事件监听者（mobileTriggerOnly=true 时绝不监听，确保全端单宿主互斥）
  useEffect(() => {
    if (mobileTriggerOnly) return undefined;
    const consumePending = (explicitFocus = null) => {
      let pending = explicitFocus;
      if (typeof window !== 'undefined' && window.__cguiPendingUpdatePopoverFocus) {
        pending = pending || window.__cguiPendingUpdatePopoverFocus;
        delete window.__cguiPendingUpdatePopoverFocus;
      }
      setFocusSection(pending || null);
      setOpen(true);
      onPopoverOpen?.();
    };
    if (typeof window !== 'undefined' && window.__cguiPendingUpdatePopoverFocus) {
      consumePending();
    }
    const onOpenEvent = (e) => {
      consumePending(e?.detail?.focus || null);
    };
    window.addEventListener('cgui:open-update-popover', onOpenEvent);
    return () => window.removeEventListener('cgui:open-update-popover', onOpenEvent);
  }, [mobileTriggerOnly, onPopoverOpen]);

  const isLocalBuild = guiInfo?.localBuild === true;
  const guiLatest = guiInfo?.latestVersion || updateNotice?.gui || null;
  const ccLatest = ccInfo?.latestVersion || updateNotice?.cc || null;
  const guiHasUpdate = !isLocalBuild && Boolean(guiInfo?.hasUpdate || updateNotice?.gui);
  const ccHasUpdate = Boolean(ccInfo?.hasUpdate || updateNotice?.cc);

  const reserveSlots = useMemo(() => {
    const ver = currentVersion || '0.0.0';
    return [ver, ...STABLE_RESERVE_LABELS];
  }, [currentVersion]);

  const toneClass = resolveTriggerToneClass(summary.kind);

  const btnTitle = summary.kind === 'both-updating'
    ? '桌面客户端与 Claude Code CLI 正在并行更新 — 点击查看进度'
    : summary.kind === 'gui-downloading'
      ? `桌面客户端${summary.label} — 点击查看进度`
      : summary.kind === 'cli-updating'
        ? 'Claude Code CLI 正在后台更新 — 点击查看进度'
        : summary.kind === 'checking'
          ? '正在检查更新 — 点击查看详情'
          : summary.kind === 'attention-both'
            ? '桌面客户端更新待重启且 Claude Code CLI 更新失败 — 点击处理'
            : summary.kind === 'error'
              ? '更新异常 — 点击查看原因与重试'
              : summary.kind === 'ready'
                ? '桌面客户端更新已就绪 — 点击重启应用'
                : summary.kind === 'available'
                  ? `发现可用更新${guiHasUpdate && guiLatest ? ` · 桌面端 v${guiLatest}` : ''}${ccHasUpdate && ccLatest ? ` · CLI v${ccLatest}` : ''} — 点击展开更新浮层`
                  : `软件更新 · v${currentVersion || '0.0.0'}`;

  const handleToggle = () => {
    if (mobileTriggerOnly) {
      window.dispatchEvent(new CustomEvent('cgui:open-update-popover', {
        detail: { openerEl: btnRef.current },
      }));
      return;
    }
    if (open) {
      closePopover(false);
    } else {
      setFocusSection(null);
      setOpen(true);
      onPopoverOpen?.();
    }
  };

  const renderTrigger = () => {
    if (topbarFallback) {
      if (summary.kind === 'idle') {
        return (
          <button
            ref={btnRef}
            type="button"
            data-tour="version-update"
            data-testid="version-update-btn"
            data-update-kind={summary.kind}
            onClick={handleToggle}
            title={btnTitle}
            aria-label={btnTitle}
            aria-expanded={open}
            aria-haspopup="dialog"
            className={`w-[28px] h-[28px] rounded-control border transition-colors inline-flex items-center justify-center shrink-0 ${toneClass}`}
          >
            <Download size={14} className="shrink-0" />
          </button>
        );
      }
      const activeText = topbarCompactLabel(summary);
      return (
        <button
          ref={btnRef}
          type="button"
          data-tour="version-update"
          data-testid="version-update-btn"
          data-update-kind={summary.kind}
          onClick={handleToggle}
          title={btnTitle}
          aria-label={summary.label}
          aria-expanded={open}
          aria-haspopup="dialog"
          className={`cgui-stable-btn h-[28px] max-w-[84px] px-2 rounded-control border transition-colors text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body shrink-0 tabular-nums ${toneClass}`}
        >
          {TOPBAR_ACTIVE_RESERVE_LABELS.map((slot) => (
            <span key={slot} className="cgui-stable-slot" aria-hidden="true">
              <span className="w-3 h-3 shrink-0" />
              <span className="cgui-stable-ghost-text" data-label={slot} />
            </span>
          ))}
          <span className="cgui-stable-slot">
            {renderSummaryIcon(summary.icon, 12)}
            <span className="whitespace-nowrap">{activeText}</span>
          </span>
        </button>
      );
    }

    if (compact) {
      return (
        <button
          ref={btnRef}
          type="button"
          data-tour="version-update"
          data-testid="version-update-btn"
          data-update-kind={summary.kind}
          onClick={handleToggle}
          title={btnTitle}
          aria-label={summary.label}
          aria-expanded={open}
          aria-haspopup="dialog"
          className={`w-[28px] h-[28px] rounded-control border transition-colors inline-flex items-center justify-center shrink-0 tabular-nums select-text ${toneClass}`}
        >
          {summary.compactLabel ? (
            <span className="text-[length:var(--fs-ui)] font-mono leading-[1.2]">{summary.compactLabel}</span>
          ) : (
            renderSummaryIcon(summary.icon, 13)
          )}
        </button>
      );
    }

    return (
      <button
        ref={btnRef}
        type="button"
        data-tour="version-update"
        data-testid="version-update-btn"
        data-update-kind={summary.kind}
        onClick={handleToggle}
        title={btnTitle}
        aria-label={summary.label}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`cgui-stable-btn h-7 px-2 rounded-control border transition-colors text-[length:var(--fs-ui)] leading-[1.2] font-mono shrink-0 select-text ${toneClass}`}
      >
        {reserveSlots.map((slot, idx) => (
          <span key={slot} className={`cgui-stable-slot ${idx === 0 ? 'font-mono' : 'font-body'}`} aria-hidden="true">
            <span className="w-3 h-3 shrink-0" />
            <span className="cgui-stable-ghost-text" data-label={slot} />
          </span>
        ))}
        <span className="cgui-stable-slot">
          {renderSummaryIcon(summary.icon, 12)}
          <span className={summary.kind === 'idle' ? 'font-mono' : 'font-body'}>{summary.label}</span>
        </span>
      </button>
    );
  };

  return (
    <>
      {renderTrigger()}

      {!mobileTriggerOnly && (
        <AnchoredPopover
          anchorRef={btnRef}
          open={open}
          onRequestClose={(reason) => closePopover(reason === 'escape')}
          onVisible={handlePopoverVisible}
          drop={drop}
          align="left"
          gap={8}
          ignoreOutsideSelector="[data-cgui-confirm]"
          surfaceClassName=""
          className="w-[348px] max-w-[calc(var(--app-w,100vw)-1.5rem)] flex flex-col overflow-hidden"
        >
          <UpdatePopoverPanel
            open={open}
            onClose={() => closePopover(true)}
            updateNotice={updateNotice}
            appVersion={appVersion}
            focusSection={focusSection}
            popoverContentRef={popoverContentRef}
          />
        </AnchoredPopover>
      )}
    </>
  );
}
