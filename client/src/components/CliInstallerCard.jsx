// r327: 可复用的免 VPN 一键安装 Claude Code CLI 卡片组件。
// 用于 OnboardingWizard 步骤 1 与 EnvCheckPanel 缺失 CLI 时的原地安装。
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Globe,
  RefreshCw,
  Square,
  Terminal,
  Zap,
} from './Icon.jsx';
import {
  SOURCE_OPTIONS,
  STAGE_LABELS,
  useOnboardingStore,
} from '../stores/onboardingStore.js';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  return `${formatBytes(bps)}/s`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return `约 ${Math.max(1, Math.round(seconds))} 秒`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return s > 0 ? `约 ${m} 分 ${s} 秒` : `约 ${m} 分钟`;
}

export default function CliInstallerCard({
  compact = false,
  localInstallAllowed = true,
  onInstalled = null,
}) {
  const installerStatus = useOnboardingStore((s) => s.installerStatus);
  const mirrorsData = useOnboardingStore((s) => s.mirrorsData);
  const probing = useOnboardingStore((s) => s.probing);
  const selectedSource = useOnboardingStore((s) => s.selectedSource);
  const job = useOnboardingStore((s) => s.job);
  const fallbackNotice = useOnboardingStore((s) => s.fallbackNotice);
  const actionError = useOnboardingStore((s) => s.actionError);
  const activating = useOnboardingStore((s) => s.activating);

  const setSelectedSource = useOnboardingStore((s) => s.setSelectedSource);
  const loadInstallerStatus = useOnboardingStore((s) => s.loadInstallerStatus);
  const loadMirrors = useOnboardingStore((s) => s.loadMirrors);
  const probeMirrors = useOnboardingStore((s) => s.probeMirrors);
  const startInstall = useOnboardingStore((s) => s.startInstall);
  const cancelInstall = useOnboardingStore((s) => s.cancelInstall);
  const activateManaged = useOnboardingStore((s) => s.activateManaged);

  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalLaunched, setTerminalLaunched] = useState(null);
  const [terminalErr, setTerminalErr] = useState('');

  const onInstalledRef = useRef(onInstalled);
  onInstalledRef.current = onInstalled;
  const notifiedJobIdRef = useRef(null);

  useEffect(() => {
    if (localInstallAllowed) {
      void loadInstallerStatus();
    }
    void loadMirrors();
  }, [localInstallAllowed, loadInstallerStatus, loadMirrors]);

  useEffect(() => {
    if (job?.status === 'done' && job?.jobId && notifiedJobIdRef.current !== job.jobId) {
      notifiedJobIdRef.current = job.jobId;
      onInstalledRef.current?.(job);
    } else if (job?.status !== 'done') {
      notifiedJobIdRef.current = null;
    }
  }, [job?.status, job?.jobId]);

  const sourcesList = Array.isArray(mirrorsData?.sources) ? mirrorsData.sources : [];
  const sourceInfoById = new Map(sourcesList.map((s) => [s.id, s]));

  const isRunning = job?.status === 'running';
  const isCancelling = isRunning && job?.stage === 'cancelling';
  const isCritical = isRunning && job?.stage === 'activating';
  const hasPercent = typeof job?.percent === 'number' && Number.isFinite(job.percent) && job?.totalBytes != null;
  const stageText = STAGE_LABELS[job?.stage] || '处理中…';
  const etaText = formatEta(job?.etaSeconds);

  const launchTerminalFallback = async (method) => {
    setTerminalErr('');
    try {
      const r = await fetch('/api/env-check/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'claude', method }),
      });
      const d = await r.json().catch(() => ({}));
      if (d.ok) setTerminalLaunched(method);
      else setTerminalErr(d.error || '无法启动外部终端');
    } catch (e) {
      setTerminalErr(e?.message || '请求失败');
    }
  };

  if (!localInstallAllowed) {
    return (
      <div
        data-testid="cli-installer-remote-notice"
        className="rounded-lg border border-canvas-deep bg-canvas-warm px-3.5 py-3 text-[0.8125rem] text-ink-muted font-body space-y-1.5"
      >
        <div className="flex items-center gap-2 text-ink font-medium">
          <Globe size={14} className="text-accent shrink-0" />
          <span>当前为非本机远程访问</span>
        </div>
        <p className="leading-relaxed">
          安装与登录操作仅限电脑端本地执行，请在电脑桌面端完成配置。
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="cli-installer-card"
      className={`rounded-lg border border-canvas-deep bg-canvas-warm/70 ${compact ? 'p-3' : 'p-3.5'} space-y-3`}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[0.8125rem] font-medium text-ink font-body">
            <Download size={14} className="text-accent shrink-0" />
            <span>免 VPN 一键安装 Claude Code CLI</span>
          </div>
          <p className="text-[0.75rem] text-ink-muted font-body mt-0.5 leading-snug">
            应用内直接流式下载至独立托管目录，不修改全局 npm 配置，可随时切换或卸载。
          </p>
        </div>
        <button
          type="button"
          data-testid="cli-probe-btn"
          onClick={() => probeMirrors(true)}
          disabled={probing || isRunning}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-[0.75rem] text-ink-muted hover:text-ink cg-hover disabled:opacity-50 shrink-0"
        >
          <RefreshCw size={11} className={probing ? 'animate-spin' : ''} />
          <span>{probing ? '测速中…' : '测速'}</span>
        </button>
      </div>

      {installerStatus?.rosettaWarning && (
        <div className="rounded-md border cg-tone-warn px-2.5 py-1.5 text-[0.75rem] font-body flex items-start gap-1.5">
          <AlertTriangle size={13} className="shrink-0 mt-0.5" />
          <span>检测到当前运行在 Apple Silicon Rosetta 转译环境下，将按当前进程架构安装对应版本。</span>
        </div>
      )}

      {/* 封闭安装源选择 */}
      <div className="space-y-1.5">
        <div className="text-[0.75rem] text-ink-muted font-body">下载通道</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
          {SOURCE_OPTIONS.map((opt) => {
            const info = sourceInfoById.get(opt.id);
            const active = selectedSource === opt.id;
            const isRec = opt.id !== 'auto' && mirrorsData?.recommendedSource === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`cli-source-${opt.id}`}
                disabled={isRunning}
                onClick={() => setSelectedSource(opt.id)}
                className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border text-left transition-colors disabled:opacity-60 ${
                  active
                    ? 'border-accent bg-accent/10 text-ink'
                    : 'border-canvas-deep bg-canvas text-ink-soft hover:border-accent/40'
                }`}
              >
                <span className="min-w-0 truncate text-[0.75rem] font-body flex items-center gap-1.5">
                  <span className="truncate">{opt.label}</span>
                  {isRec && (
                    <span className="text-[0.6875rem] px-1 py-0.2 rounded cg-tone-ok border shrink-0">推荐</span>
                  )}
                </span>
                <span className="text-[0.75rem] font-mono tabular-nums shrink-0 text-ink-faint">
                  {opt.id === 'auto' ? (
                    <Zap size={11} className="text-accent" />
                  ) : info?.reachable === true && Number.isFinite(info.latencyMs) ? (
                    <span className="text-success">{info.latencyMs}ms</span>
                  ) : info?.reachable === false ? (
                    <span className="text-warning">不可达</span>
                  ) : (
                    '—'
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 实时进度面板 */}
      {isRunning && (
        <div
          data-testid="cli-install-progress"
          className="rounded-md border border-canvas-deep bg-canvas p-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2 text-[0.75rem] font-body">
            <span className="font-medium text-ink truncate" data-testid="cli-install-stage">
              {stageText}
            </span>
            <span className="text-ink-muted font-mono tabular-nums shrink-0">
              {job?.sourceLabel || (job?.resolvedSource ? SOURCE_OPTIONS.find((o) => o.id === job.resolvedSource)?.label : '')}
              {job?.version ? ` · v${job.version}` : ''}
            </span>
          </div>

          <div
            role="progressbar"
            aria-label="Claude Code CLI 安装进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={hasPercent ? job.percent : undefined}
            className="w-full h-2 rounded-full bg-canvas-deep overflow-hidden"
          >
            {hasPercent ? (
              <div
                className="h-full bg-accent transition-all duration-200"
                style={{ width: `${Math.max(0, Math.min(100, job.percent))}%` }}
              />
            ) : (
              <div className="h-full w-2/5 bg-accent/80 animate-pulse rounded-full" />
            )}
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap text-[0.75rem] text-ink-muted font-mono tabular-nums">
            <span>
              {formatBytes(job?.receivedBytes || 0)}
              {job?.totalBytes != null ? ` / ${formatBytes(job.totalBytes)}` : ''}
              {hasPercent ? ` (${job.percent}%)` : ''}
            </span>
            <span>
              {formatSpeed(job?.speedBps || 0)}
              {etaText ? ` · 剩余 ${etaText}` : ''}
            </span>
          </div>

          {fallbackNotice && (
            <div className="rounded border cg-tone-info px-2 py-1 text-[0.75rem] font-body">
              已自动从 {fallbackNotice.fromSource} 切换至 {fallbackNotice.toSourceLabel || fallbackNotice.toSource} 重试
            </div>
          )}
        </div>
      )}

      {/* 完成态反馈（含外部手动覆盖诚实提示） */}
      {job?.status === 'done' && (
        <div
          data-testid="cli-install-done"
          className="rounded-md border cg-tone-ok px-3 py-2 text-[0.8125rem] font-body space-y-2"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <CheckCircle2 size={14} className="shrink-0" />
            <span>
              {job.effectiveSource === 'override'
                ? `托管版已装好，但当前仍以你手动指定的 CLI 路径为准${job.version ? `（v${job.version}）` : ''}`
                : `Claude Code CLI v${job.version || ''} 已安装并生效`}
            </span>
          </div>
          {job.effectiveSource === 'override' && (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                data-testid="cli-clear-override-activate-btn"
                disabled={activating}
                onClick={() => activateManaged(true)}
                className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-medium hover:bg-accent-hover disabled:opacity-50"
              >
                {activating ? '切换中…' : '清除手动覆盖并启用托管版'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* 取消完成态 */}
      {job?.status === 'cancelled' && (
        <div
          data-testid="cli-install-cancelled"
          className="rounded-md border border-canvas-deep bg-canvas px-3 py-2 text-[0.75rem] text-ink-muted font-body"
        >
          已取消本次安装并清理全部临时文件，你可以重新选择源开始安装。
        </div>
      )}

      {/* 失败态与清晰恢复引导 */}
      {job?.status === 'error' && (
        <div
          data-testid="cli-install-error"
          className="rounded-md border cg-tone-err px-3 py-2.5 text-[0.8125rem] font-body space-y-2"
        >
          <div className="flex items-start gap-1.5">
            <AlertCircle size={14} className="shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium break-words">{job.error || '安装失败'}</div>
              {job.recoveryHint && (
                <div className="text-[0.75rem] opacity-90 leading-snug break-words">{job.recoveryHint}</div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-testid="cli-retry-btn"
              onClick={() => startInstall({ source: selectedSource })}
              className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[0.75rem] font-medium hover:bg-accent-hover"
            >
              重试安装
            </button>
            {job.source === 'official-native' ? (
              <button
                type="button"
                data-testid="cli-switch-cn-btn"
                onClick={() => startInstall({ source: 'auto' })}
                className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-ink text-[0.75rem] cg-hover"
              >
                改用免 VPN 国内镜像（推荐）
              </button>
            ) : (
              <button
                type="button"
                data-testid="cli-switch-official-btn"
                onClick={() => startInstall({ source: 'official-native' })}
                className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-ink text-[0.75rem] cg-hover"
              >
                切换官方原生通道下载
              </button>
            )}
          </div>
        </div>
      )}

      {actionError && (
        <div className="rounded-md border cg-tone-err px-2.5 py-1.5 text-[0.75rem] font-body break-words">
          {actionError}
        </div>
      )}

      {/* 主操作栏 */}
      <div className="flex items-center gap-2 flex-wrap">
        {!isRunning ? (
          <button
            type="button"
            data-testid="cli-install-start-btn"
            disabled={installerStatus && installerStatus.supported === false}
            onClick={() => startInstall({ source: selectedSource })}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-accent text-on-accent text-[0.8125rem] font-medium hover:bg-accent-hover disabled:opacity-50"
          >
            <Download size={13} />
            <span>{job?.status === 'done' ? '重新安装托管版' : '一键安装 Claude Code CLI'}</span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="cli-install-cancel-btn"
            disabled={isCancelling || isCritical}
            onClick={cancelInstall}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[0.8125rem] text-ink hover:border-error/50 hover:text-error disabled:opacity-50"
          >
            <Square size={11} />
            <span>{isCancelling ? '正在取消…' : isCritical ? '正在切换激活…' : '取消安装'}</span>
          </button>
        )}
      </div>

      {/* 折叠外部终端兜底 */}
      <div className="border-t border-canvas-deep/70 pt-2">
        <button
          type="button"
          data-testid="cli-terminal-fallback-toggle"
          onClick={() => setTerminalOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[0.75rem] text-ink-muted hover:text-ink font-body"
        >
          {terminalOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <Terminal size={11} />
          <span>改用外部终端安装（兜底）</span>
        </button>
        {terminalOpen && (
          <div className="mt-2 space-y-1.5 text-[0.75rem] text-ink-muted font-body">
            <p className="leading-snug">
              若希望自行在系统终端运行官方安装脚本或全局 npm 安装，可点击下方按钮打开外部终端：
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => launchTerminalFallback('npm')}
                className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-ink cg-hover"
              >
                终端 npm 全局安装
              </button>
              <button
                type="button"
                onClick={() => launchTerminalFallback('native')}
                className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-ink cg-hover"
              >
                终端官方安装脚本
              </button>
              {terminalLaunched && (
                <span className="text-success">已打开系统终端，完成后返回点击刷新即可</span>
              )}
            </div>
            {terminalErr && <div className="text-error">{terminalErr}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
