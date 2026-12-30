// r349 M2: 设置中心「关于」子页：
// - 纯本地零遥测 3 段式矢量架构图（Desktop Shell ⇄ Local Dual Proxy (:8788/:8789) ⇄ Claude CLI & Agent SDK）
// - 版本矩阵 + CLI 通道切换（GET/PUT /api/claude-update-channel，与左下角更新浮层双向同步）
// - 4 项本地配置/数据目录一键复制（公网受限态由服务端与前端双侧掩码为 ~ 相对路径）
// - 脱敏 .json 诊断包导出（GET /api/diagnostics/bundle，非本机禁用）与使用指引入口
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check, Copy, Download, HelpCircle, RefreshCw, ShieldCheck, AlertCircle,
  ExternalLink, GitBranch, BookOpen, History, MessageSquareWarning,
} from './Icon.jsx';
import { copyText } from '../utils/clipboard.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';

const ABOUT_SWR_KEY = 'about:info';
const ABOUT_SWR_TTL_MS = 15_000;
const CHANNEL_SWR_KEY = 'about:channel';
const CHANNEL_SWR_TTL_MS = 30_000;

const PROJECT_LINKS = Object.freeze([
  {
    id: 'repo',
    title: 'GitHub 仓库主页',
    desc: '源码与项目简介',
    url: 'https://github.com/wsxwj123/claude-gui',
    icon: GitBranch,
  },
  {
    id: 'readme',
    title: '使用文档（README）',
    desc: '快速上手与功能说明',
    url: 'https://github.com/wsxwj123/claude-gui#readme',
    icon: BookOpen,
  },
  {
    id: 'releases',
    title: '更新日志（Releases）',
    desc: '各版本变更记录',
    url: 'https://github.com/wsxwj123/claude-gui/releases',
    icon: History,
  },
  {
    id: 'issues',
    title: '问题反馈（Issues）',
    desc: '提交缺陷与建议',
    url: 'https://github.com/wsxwj123/claude-gui/issues',
    icon: MessageSquareWarning,
  },
]);

const CHANNEL_OPTIONS = [
  { id: 'auto', label: '跟随安装方式' },
  { id: 'native', label: '官方原生二进制' },
  { id: 'npm', label: 'npm 通道' },
];

const PATH_ITEMS = [
  { key: 'configDir', label: 'Claude 配置目录', fallback: '~/.claude' },
  { key: 'guiDataDir', label: '桌面应用数据目录', fallback: '~/.claude-gui' },
  { key: 'settingsFile', label: '全局配置文件', fallback: '~/.claude/settings.json' },
  { key: 'logsDir', label: '运行日志目录', fallback: '~/.claude-gui/logs' },
];

function maskHomePrefixClient(p) {
  if (typeof p !== 'string' || !p) return '';
  if (p.startsWith('~')) return p;
  return p
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^\/home\/[^/]+/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~');
}

export function SettingsAboutTab({
  isLocal = true,
  isRestricted = false,
  onOpenGuide = null,
}) {
  const initialAbout = peekSwr(ABOUT_SWR_KEY)?.data || null;
  const initialChannel = peekSwr(CHANNEL_SWR_KEY)?.data || null;
  const [about, setAbout] = useState(initialAbout);
  const [channelState, setChannelState] = useState(() => (
    initialChannel || { channel: 'native', explicit: null, installMethod: 'native' }
  ));
  const [channelBusy, setChannelBusy] = useState(false);
  const [channelMsg, setChannelMsg] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportErr, setExportErr] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const aboutAbortRef = useRef(null);
  const channelAbortRef = useRef(null);

  const loadAbout = useCallback(async (force = false) => {
    const canForceQuery = Boolean(force && isLocal && !isRestricted);
    aboutAbortRef.current?.abort();
    const ac = new AbortController();
    aboutAbortRef.current = ac;
    if (canForceQuery) invalidateSwr(ABOUT_SWR_KEY);
    try {
      const d = await fetchSwr(
        ABOUT_SWR_KEY,
        async ({ signal }) => {
          const url = canForceQuery ? '/api/about?refresh=1' : '/api/about';
          const r = await fetch(url, { cache: 'no-store', signal });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        },
        {
          ttlMs: ABOUT_SWR_TTL_MS,
          force: canForceQuery,
          signal: ac.signal,
          onBackgroundUpdate: (nextData) => {
            if (!ac.signal.aborted && nextData) setAbout(nextData);
          },
        },
      );
      if (!ac.signal.aborted && d) setAbout(d);
    } catch {}
  }, [isLocal, isRestricted]);

  const loadChannel = useCallback(async (force = false) => {
    channelAbortRef.current?.abort();
    const ac = new AbortController();
    channelAbortRef.current = ac;
    if (force) invalidateSwr(CHANNEL_SWR_KEY);
    try {
      const normalized = await fetchSwr(
        CHANNEL_SWR_KEY,
        async ({ signal }) => {
          const r = await fetch('/api/claude-update-channel', { cache: 'no-store', signal });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const d = await r.json();
          return {
            channel: d.channel || 'native',
            explicit: d.explicit ?? null,
            installMethod: d.installMethod || 'native',
          };
        },
        {
          ttlMs: CHANNEL_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (nextData) => {
            if (!ac.signal.aborted && nextData) setChannelState(nextData);
          },
        },
      );
      if (!ac.signal.aborted && normalized) setChannelState(normalized);
    } catch {}
  }, []);

  useEffect(() => {
    void loadAbout(false);
    void loadChannel(false);
    const onChannelSync = () => { void loadChannel(true); };
    window.addEventListener('cgui:claude-channel-changed', onChannelSync);
    return () => {
      aboutAbortRef.current?.abort();
      channelAbortRef.current?.abort();
      window.removeEventListener('cgui:claude-channel-changed', onChannelSync);
    };
  }, [loadAbout, loadChannel]);

  const handleChannelChange = async (nextId) => {
    if (!isLocal || isRestricted || channelBusy) return;
    setChannelBusy(true);
    setChannelMsg('');
    try {
      const payload = { channel: nextId === 'auto' ? null : nextId };
      const res = await fetch('/api/claude-update-channel', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `切换失败 (HTTP ${res.status})`);
      invalidateSwr(CHANNEL_SWR_KEY);
      await loadChannel(true);
      setChannelMsg(data.channelInstallMissing ? '通道已保存（尚未检测到该通道对应的本机安装）' : 'CLI 更新通道已同步');
      try { window.dispatchEvent(new CustomEvent('cgui:claude-channel-changed', { detail: { channel: nextId } })); } catch {}
    } catch (err) {
      setChannelMsg(err?.message || '切换通道失败');
    } finally {
      setChannelBusy(false);
    }
  };

  const handleCopyPath = async (key, value) => {
    if (!value) return;
    await copyText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1500);
  };

  const handleExportBundle = async () => {
    if (!isLocal || isRestricted || exporting) return;
    setExporting(true);
    setExportErr('');
    try {
      const res = await fetch('/api/diagnostics/bundle', { cache: 'no-store' });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `导出失败 (HTTP ${res.status})`);
      }
      const text = await res.text();
      const disp = res.headers.get('content-disposition') || '';
      const fnMatch = disp.match(/filename="([^"]+)"/);
      const filename = fnMatch?.[1] || `diagnostics-sanitized-${Date.now()}.json`;
      const blob = new Blob([text], { type: 'application/json; charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (err) {
      setExportErr(err?.message || '导出脱敏诊断包失败');
    } finally {
      setExporting(false);
    }
  };

  const versions = about?.versions || {};
  const proxyPorts = about?.proxyPorts || { openai: 8788, anthropic: 8789 };
  const timeoutSec = Math.round((Number(about?.headersTimeoutMs) || 300000) / 1000);
  const currentChannelVal = channelState.explicit || 'auto';
  const rawPaths = about?.paths || {};

  return (
    <div id="set-about" className="space-y-4">
      {/* 1. 纯本地零遥测 3 段式矢量架构图 */}
      <div
        data-testid="settings-about-arch"
        className="settings-group-card space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[0.875rem] font-medium text-ink font-body">纯本地 · 零遥测架构</div>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mt-0.5">
              单用户桌面图形外壳，所有会话、配置与密钥均落盘于本机，不经第三方中转或统计服务
            </div>
          </div>
          <span className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full border cg-tone-ok text-[length:var(--fs-ui)] leading-[1.2] font-body">
            <ShieldCheck size={14} /> 100% 本地运行
          </span>
        </div>

        <div className="rounded-lg border border-canvas-deep bg-canvas p-3 overflow-x-auto">
          <svg
            viewBox="0 0 680 112"
            className="w-full min-w-[480px] h-auto text-ink"
            role="img"
            aria-label="Desktop Shell ⇄ Local Dual Proxy (:8788/:8789) ⇄ Claude CLI & Agent SDK"
          >
            {/* Box 1: Desktop Shell */}
            <rect x="8" y="18" width="184" height="76" rx="10" fill="var(--color-canvas-warm)" stroke="var(--cg-line-2)" strokeWidth="1.2" />
            <text x="100" y="48" textAnchor="middle" fill="var(--color-ink)" fontSize="12.5" fontWeight="600">Desktop Shell</text>
            <text x="100" y="68" textAnchor="middle" fill="var(--color-ink-muted)" fontSize="10.5">React UI · Tauri WebView</text>
            <text x="100" y="83" textAnchor="middle" fill="var(--color-ink-faint)" fontSize="10">127.0.0.1 Loopback</text>

            {/* Arrow 1 */}
            <line x1="196" y1="50" x2="236" y2="50" stroke="var(--cgui-brand)" strokeWidth="1.4" />
            <polyline points="231,46 236,50 231,54" fill="none" stroke="var(--cgui-brand)" strokeWidth="1.4" />
            <line x1="236" y1="62" x2="196" y2="62" stroke="var(--color-ink-faint)" strokeWidth="1.2" />
            <polyline points="201,58 196,62 201,66" fill="none" stroke="var(--color-ink-faint)" strokeWidth="1.2" />

            {/* Box 2: Local Dual Proxy */}
            <rect x="242" y="18" width="196" height="76" rx="10" fill="var(--color-canvas-warm)" stroke="var(--cgui-brand-border)" strokeWidth="1.3" />
            <text x="340" y="48" textAnchor="middle" fill="var(--color-ink)" fontSize="12.5" fontWeight="600">Local Dual Proxy</text>
            <text x="340" y="68" textAnchor="middle" fill="var(--cgui-brand)" fontSize="10.5" fontFamily="var(--font-mono)">
              :{proxyPorts.openai} / :{proxyPorts.anthropic}
            </text>
            <text x="340" y="83" textAnchor="middle" fill="var(--color-ink-faint)" fontSize="10">
              Headers Timeout {timeoutSec}s · Key Pool
            </text>

            {/* Arrow 2 */}
            <line x1="442" y1="50" x2="482" y2="50" stroke="var(--cgui-brand)" strokeWidth="1.4" />
            <polyline points="477,46 482,50 477,54" fill="none" stroke="var(--cgui-brand)" strokeWidth="1.4" />
            <line x1="482" y1="62" x2="442" y2="62" stroke="var(--color-ink-faint)" strokeWidth="1.2" />
            <polyline points="447,58 442,62 447,66" fill="none" stroke="var(--color-ink-faint)" strokeWidth="1.2" />

            {/* Box 3: Claude CLI & Agent SDK */}
            <rect x="488" y="18" width="184" height="76" rx="10" fill="var(--color-canvas-warm)" stroke="var(--cg-line-2)" strokeWidth="1.2" />
            <text x="580" y="48" textAnchor="middle" fill="var(--color-ink)" fontSize="12.5" fontWeight="600">Claude CLI &amp; Agent SDK</text>
            <text x="580" y="68" textAnchor="middle" fill="var(--color-ink-muted)" fontSize="10.5">SDK {versions.agentSdk || '^0.3.358'}</text>
            <text x="580" y="83" textAnchor="middle" fill="var(--color-ink-faint)" fontSize="10">~/.claude · Local JSONL</text>
          </svg>
        </div>
      </div>

      {/* 2. 版本矩阵与 CLI 安装通道切换 */}
      <div
        data-testid="settings-about-versions"
        className="settings-group-card space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink font-body">版本矩阵与 CLI 通道</div>
          <button
            type="button"
            onClick={() => { void loadAbout(true); void loadChannel(true); }}
            className="p-1 rounded text-ink-faint hover:text-ink cg-hover"
            title="刷新版本信息"
          >
            <RefreshCw size={14} />
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">
          <div className="rounded-lg bg-canvas border border-canvas-deep px-2.5 py-2">
            <div className="text-ink-faint font-body">桌面客户端</div>
            <div className="font-mono text-ink mt-0.5">{versions.app ? `v${versions.app}` : '—'}</div>
          </div>
          <div className="rounded-lg bg-canvas border border-canvas-deep px-2.5 py-2">
            <div className="text-ink-faint font-body">Agent SDK</div>
            <div className="font-mono text-ink mt-0.5">{versions.agentSdk || '—'}</div>
          </div>
          <div className="rounded-lg bg-canvas border border-canvas-deep px-2.5 py-2">
            <div className="text-ink-faint font-body">Claude CLI</div>
            <div className="font-mono text-ink mt-0.5 truncate">{versions.cli || '未检测'}</div>
          </div>
          <div className="rounded-lg bg-canvas border border-canvas-deep px-2.5 py-2">
            <div className="text-ink-faint font-body">Node / 平台</div>
            <div className="font-mono text-ink mt-0.5 truncate">
              {versions.node || '—'}{versions.platform ? ` · ${versions.platform}` : ''}
            </div>
          </div>
        </div>

        <div className="pt-1 border-t border-canvas-deep/60 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body">
              Claude Code CLI 更新通道（与左下角软件更新浮层实时同步）
            </span>
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint">
              当前生效：{channelState.channel}
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {CHANNEL_OPTIONS.map((opt) => {
              const active = currentChannelVal === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={!isLocal || isRestricted || channelBusy}
                  onClick={() => { void handleChannelChange(opt.id); }}
                  title={!isLocal || isRestricted ? 'CLI 通道切换仅限电脑本机操作' : opt.label}
                  className={`h-7 px-2.5 rounded-control text-[length:var(--fs-ui)] leading-[1.2] font-body border transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                    active
                      ? 'bg-accent-subtle text-accent border-accent/50 font-medium'
                      : 'bg-canvas text-ink-muted border-canvas-deep hover:text-ink hover:bg-canvas-warm'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {channelMsg && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">{channelMsg}</div>}
          {(!isLocal || isRestricted) && (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
              远程/公网模式下 CLI 通道切换与更新操作已禁用（仅限电脑本机）。
            </div>
          )}
        </div>
      </div>

      {/* 2.5 项目与文档（4 条静态 GitHub 外链：本机调 openExternalUrl，远端放行原生 <a> 防双开） */}
      <div
        data-testid="settings-about-links"
        className="settings-group-card space-y-2.5"
      >
        <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink font-body">项目与文档</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {PROJECT_LINKS.map((item) => {
            const LinkIcon = item.icon;
            return (
              <a
                key={item.id}
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid={`about-link-${item.id}`}
                onClick={(e) => {
                  if (isLocal === true) {
                    e.preventDefault();
                    void openExternalUrl(item.url);
                  }
                }}
                className="group rounded-lg border border-canvas-deep bg-canvas hover:bg-canvas-warm px-3 py-2.5 flex items-start gap-2.5 transition-colors no-underline"
              >
                <span className="mt-0.5 text-ink-muted group-hover:text-accent shrink-0 transition-colors">
                  <LinkIcon size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body truncate">
                    {item.title}
                  </span>
                  <span className="block text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body truncate mt-0.5">
                    {item.desc}
                  </span>
                </span>
                <ExternalLink size={14} className="mt-0.5 text-ink-faint group-hover:text-accent shrink-0 transition-colors" />
              </a>
            );
          })}
        </div>
      </div>

      {/* 3. 4 项本地目录一键复制 */}
      <div className="settings-group-card space-y-2.5">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">本地配置与数据目录</div>
        <div className="divide-y divide-canvas-deep/60 border border-canvas-deep rounded-lg bg-canvas">
          {PATH_ITEMS.map((item) => {
            const rawVal = rawPaths[item.key] || item.fallback;
            const displayVal = (isRestricted || about?.maskedPaths)
              ? maskHomePrefixClient(rawVal)
              : rawVal;
            const copied = copiedKey === item.key;
            return (
              <div key={item.key} className="flex items-center gap-2.5 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">{item.label}</div>
                  <div className="text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink truncate" title={displayVal}>{displayVal}</div>
                </div>
                <button
                  type="button"
                  data-testid="settings-about-copy-path"
                  data-path-key={item.key}
                  onClick={() => { void handleCopyPath(item.key, displayVal); }}
                  className="shrink-0 h-7 px-2 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-muted hover:text-ink cg-hover inline-flex items-center gap-1"
                >
                  {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* 4. 脱敏诊断包导出与使用指引 */}
      <div className="settings-group-card flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink font-body">脱敏诊断包与使用指引</div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body mt-0.5">
            导出不含密钥、Cookie 或会话正文的 .json 诊断快照（上限 256 KiB）
          </div>
          {exportErr && (
            <div className="mt-1.5 flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[1.2] text-error font-body">
              <AlertCircle size={14} className="shrink-0" />
              <span>{exportErr}</span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="settings-about-export-diag"
            disabled={!isLocal || isRestricted || exporting}
            title={!isLocal || isRestricted ? '诊断包导出仅限电脑本机操作' : '导出脱敏 .json 诊断包'}
            onClick={() => { void handleExportBundle(); }}
            className="btn-accent h-8 px-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body inline-flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <Download size={14} />
            {exporting ? '正在导出…' : '导出诊断包 (.json)'}
          </button>
          <button
            type="button"
            onClick={() => onOpenGuide?.()}
            className="h-8 px-3 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-soft hover:text-ink cg-hover inline-flex items-center gap-1.5"
          >
            <HelpCircle size={14} />
            查看指引
          </button>
        </div>
      </div>
    </div>
  );
}
