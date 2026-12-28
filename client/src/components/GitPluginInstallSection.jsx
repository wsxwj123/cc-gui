// r318: 可复用的 Git 仓库插件直装区块（供 MCPPanel「添加插件」弹层与 MarketPanel「插件」页签共用）。
// 安全约束：所有外部仓库元信息一律以 React 文本节点渲染，零 HTML 注入；图标统一走 ./Icon.jsx；
// 安装前强制走 POST /api/plugins/git/inspect 预检 + confirmDialog 明文确认（含 fakeIpDetected 警示）；
// 遭遇 WKWebView 60s 断连/网络中断绝不自动重试克隆，仅提示并静默对账。
import { useState, useRef, useEffect } from 'react';
import { GitBranch, Download, RefreshCw, Check, AlertTriangle } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { formatPluginReloadNotice } from '../utils/builtinPlugins.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';

function isNetworkDisconnectError(err) {
  if (!err) return false;
  if (err instanceof TypeError) return true;
  const msg = String(err?.message || err);
  return /load failed|failed to fetch|networkerror|network request failed|connection reset|err_connection|econnreset/i.test(msg);
}

export function GitPluginInstallSection({ onInstalled, onReconcile, compact = false }) {
  const [url, setUrl] = useState('');
  const [phase, setPhase] = useState('idle'); // 'idle' | 'inspecting' | 'installing'
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selection, setSelection] = useState(null);
  const [installingName, setInstallingName] = useState('');
  const [installedNames, setInstalledNames] = useState(() => new Set());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const submitInstall = async ({ targetUrl, confirmedSpec, pluginName = null }) => {
    setPhase('installing');
    setInstallingName(pluginName || '');
    setError('');
    setNotice('');
    try {
      const res = await fetch('/api/plugins/install-git', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetUrl,
          confirmedSpec,
          ...(pluginName ? { pluginName } : {}),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!mounted.current) return;
      if (!res.ok) {
        const msg = (typeof d.error === 'string' && d.error.trim()) ? d.error : `安装失败 (HTTP ${res.status})`;
        setError(msg);
        return;
      }
      if (d.status === 'select_plugin') {
        setSelection({
          url: targetUrl,
          confirmedSpec: d.canonicalSpec || confirmedSpec,
          marketplace: d.marketplace || '',
          normalizedUrl: d.normalizedUrl || '',
          ref: d.ref || null,
          fakeIpDetected: Boolean(d.fakeIpDetected),
          plugins: Array.isArray(d.plugins) ? d.plugins : [],
        });
        setInstalledNames(new Set());
        return;
      }
      if (d.status === 'installed') {
        if (pluginName) {
          setInstalledNames((prev) => new Set(prev).add(d.name || pluginName));
        } else {
          setUrl('');
          setSelection(null);
        }
        try { await onInstalled?.(d); } catch {}
        if (!mounted.current) return;
        setPhase('idle');
        setInstallingName('');
        await confirmDialog(
          `插件「${d.name || pluginName || ''}」已从 Git 仓库安装\n${formatPluginReloadNotice(d.reload)}`,
          { confirmText: '知道了' },
        );
      }
    } catch (err) {
      if (!mounted.current) return;
      if (isNetworkDisconnectError(err)) {
        // 绝不自动重试克隆：提示并静默重读已安装插件列表对账
        setNotice('请求已中断或耗时较长，后台可能仍在完成安装，正在核对已安装插件列表…');
        try { await onReconcile?.(); } catch {}
      } else {
        setError(String(err?.message || err || '安装失败'));
      }
    } finally {
      if (mounted.current) {
        setPhase('idle');
        setInstallingName('');
      }
    }
  };

  const handleInspectAndInstall = async () => {
    if (phase !== 'idle') return;
    setError('');
    setNotice('');
    setSelection(null);
    setPhase('inspecting');
    const rawUrl = url;
    try {
      const res = await fetch('/api/plugins/git/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl }),
      });
      const d = await res.json().catch(() => ({}));
      if (!mounted.current) return;
      if (!res.ok) {
        const msg = (typeof d.error === 'string' && d.error.trim()) ? d.error : `校验失败 (HTTP ${res.status})`;
        setError(msg);
        setPhase('idle');
        return;
      }

      const confirmLines = [
        '即将从以下第三方 Git 仓库添加市场并安装插件，请核对：',
        '',
        `规范化仓库地址：${d.normalizedUrl}`,
        `目标版本 / 分支：${d.ref || '默认分支'}`,
      ];
      if (d.fakeIpDetected === true) {
        confirmLines.push('', '⚠️ 检测到代理虚拟 IP，本地无法校验目标域名的真实解析 IP，请确认域名可信。');
      }
      confirmLines.push('', '安全提示：第三方插件可能提供命令、技能、子代理或 MCP 配置，仅安装你信任来源的仓库。');

      const confirmed = await confirmDialog(confirmLines.join('\n'), {
        confirmText: '确认安装',
        cancelText: '取消',
        testId: 'plugin-git-confirm',
      });
      if (!mounted.current) return;
      if (!confirmed) {
        setPhase('idle');
        return;
      }
      await submitInstall({ targetUrl: rawUrl, confirmedSpec: d.canonicalSpec });
    } catch (err) {
      if (!mounted.current) return;
      setError(String(err?.message || err || '仓库地址预检失败'));
      setPhase('idle');
    }
  };

  const busy = phase !== 'idle';

  return (
    <div
      data-testid="plugin-git-install-section"
      className={`${compact ? 'bg-canvas-warm border border-canvas-deep rounded-lg p-2.5' : 'border-b border-canvas-deep pb-3'} space-y-2`}
    >
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.75rem] font-medium text-ink font-body">
        <GitBranch size={12} className="text-accent shrink-0" />
        <span>从 Git 仓库安装</span>
        <span className="text-[0.75rem] font-normal text-ink-faint">（仅公网 https:// 或 git@，支持 #ref）</span>
      </div>

      <div className="flex items-center gap-2">
        <input
          type="text"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            if (error) setError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeReactKeydown(e)) {
              e.preventDefault();
              void handleInspectAndInstall();
            }
          }}
          disabled={busy}
          data-testid="plugin-git-url-input"
          placeholder="https://github.com/owner/repo.git#v1.0.0 或 git@github.com:owner/repo.git"
          className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-lg px-2.5 py-1.5 text-[0.75rem] font-mono text-ink placeholder:text-ink-ghost focus:outline-none focus:border-accent/50 disabled:opacity-60"
        />
        <button
          type="button"
          onClick={() => void handleInspectAndInstall()}
          disabled={busy || !url.trim()}
          data-testid="plugin-git-install-btn"
          className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[0.75rem] font-medium font-body bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-50 transition-colors"
        >
          {busy ? <RefreshCw size={12} className="animate-spin" /> : <Download size={12} />}
          {phase === 'inspecting' ? '校验中…' : phase === 'installing' && !installingName ? '安装中…' : '安装'}
        </button>
      </div>

      {error && (
        <div
          data-testid="plugin-git-error"
          className="text-[0.75rem] text-error bg-error/10 border border-error/20 rounded px-2 py-1.5 break-all font-body"
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          data-testid="plugin-git-notice"
          className="flex items-start gap-1.5 text-[0.75rem] text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded px-2 py-1.5 font-body"
        >
          <AlertTriangle size={12} className="shrink-0 mt-0.5" />
          <span className="break-words">{notice}</span>
        </div>
      )}

      {selection && (
        <div
          data-testid="plugin-git-select-list"
          className="rounded-lg border border-canvas-deep bg-canvas p-2.5 space-y-2"
        >
          <div className="flex items-center justify-between gap-2 text-[0.75rem] font-body">
            <span className="text-ink font-medium truncate">
              仓库市场「{selection.marketplace}」包含 {selection.plugins.length} 个插件，请选择要安装的项：
            </span>
            <button
              type="button"
              onClick={() => setSelection(null)}
              disabled={busy}
              className="shrink-0 text-[0.75rem] text-ink-faint hover:text-ink disabled:opacity-50"
            >
              收起
            </button>
          </div>
          <div className="space-y-1.5 max-h-56 overflow-y-auto">
            {selection.plugins.map((row) => {
              const isInstalled = Boolean(row.installed) || installedNames.has(row.name);
              const isRowBusy = phase === 'installing' && installingName === row.name;
              return (
                <div
                  key={row.name}
                  data-testid="plugin-git-select-row"
                  data-plugin-name={row.name}
                  className="bg-canvas-warm border border-canvas-deep rounded-md px-2.5 py-2 flex items-center gap-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-ink font-body truncate">{row.name}</span>
                      {row.version && (
                        <span className="shrink-0 text-[0.6875rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono">
                          v{row.version}
                        </span>
                      )}
                    </div>
                    {row.description && (
                      <div className="text-[0.75rem] text-ink-faint font-body leading-snug mt-0.5 break-words">
                        {row.description}
                      </div>
                    )}
                  </div>
                  {isInstalled ? (
                    <button
                      type="button"
                      disabled
                      data-testid="plugin-git-select-install-btn"
                      className="shrink-0 flex items-center gap-1 px-2 py-1 rounded text-[0.75rem] font-medium text-success bg-canvas-deep/50 opacity-75 cursor-not-allowed"
                    >
                      <Check size={11} />已安装
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid="plugin-git-select-install-btn"
                      onClick={() => void submitInstall({
                        targetUrl: selection.url,
                        confirmedSpec: selection.confirmedSpec,
                        pluginName: row.name,
                      })}
                      className="shrink-0 flex items-center gap-1 px-2 py-1 rounded text-[0.75rem] font-medium text-on-accent bg-accent hover:bg-accent-hover disabled:opacity-50"
                    >
                      {isRowBusy ? <RefreshCw size={11} className="animate-spin" /> : <Download size={11} />}
                      {isRowBusy ? '安装中…' : '安装'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
