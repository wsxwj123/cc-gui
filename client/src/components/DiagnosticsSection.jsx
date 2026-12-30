import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Activity, AlertCircle, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight,
  Copy, RefreshCw, ShieldAlert, Terminal, Check,
} from './Icon.jsx';
import { copyText } from '../utils/clipboard.js';
import { useStore } from '../stores/sessionStore.js';
import { fetchSwr, peekSwr } from '../utils/swrCache.js';
import RequestTraceSection from './RequestTraceSection.jsx';

const DIAG_LOCAL_SWR_TTL_MS = 15_000;

const SOURCE_LABELS = {
  process_env: '进程环境变量',
  settings_env: '设置文件 env',
};

const CONNECTIVITY_BADGE = {
  ok: ['正常', 'cg-tone-ok'],
  http_error: ['HTTP 异常应答', 'cg-tone-warn'],
  timeout: ['超时', 'cg-tone-warn'],
  unreachable: ['不可达', 'cg-tone-err'],
  not_tested: ['未测试', 'bg-canvas-warm text-ink-muted border-canvas-deep'],
  unknown: ['未知状态', 'bg-canvas-warm text-ink-muted border-canvas-deep'],
};

function BrokenGroup({ title, items }) {
  if (!items || items.length === 0) {
    return (
      <div className="px-2.5 py-2 rounded border border-canvas-deep bg-canvas-warm/40 flex items-center justify-between text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">
        <span className="text-ink-muted font-body font-medium">{title}</span>
        <span className="text-success font-mono">0 项异常</span>
      </div>
    );
  }
  return (
    <div className="rounded border border-canvas-deep overflow-hidden">
      <div className="px-2.5 py-1.5 bg-canvas-warm/60 flex items-center justify-between text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">
        <span className="text-ink font-body font-medium">{title}</span>
        <span className="text-error font-mono">{items.length} 项异常</span>
      </div>
      <div className="divide-y divide-canvas-deep">
        {items.map((item, idx) => (
          <div key={`${item.displayPath}-${item.reasonCode}-${idx}`} className="px-2.5 py-2 space-y-0.5 bg-canvas">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className={`px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-mono border ${
                item.severity === 'error'
                  ? 'cg-tone-err'
                  : 'cg-tone-warn'
              }`}>
                {item.severity === 'error' ? '错误' : '警告'}
              </span>
              <span className="px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-canvas-warm text-ink-faint border border-canvas-deep">
                {item.scope === 'project' ? '工作区' : '用户级'}
              </span>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint">{item.reasonCode}</span>
              {item.event && (
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted">事件: {item.event}</span>
              )}
            </div>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink break-all">{item.displayPath}</div>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted">{item.reason}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function DiagnosticsSection() {
  const selectedProjectPath = useStore((s) => s.selectedProject?.path) || '';
  const [includeWorkspace, setIncludeWorkspace] = useState(false);

  // 本地只读诊断（默认自动加载，零外网、不起 CLI；r353 接 swrCache 二次切页瞬显）
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState(null);
  const [localData, setLocalData] = useState(() => peekSwr('diagnostics:local:')?.data || null);
  const [copiedKey, setCopiedKey] = useState(null);
  const localAbortRef = useRef(null);

  // 按需 claude doctor 诊断（绝不自动运行，仅由用户显式点击触发）
  const [doctorRunning, setDoctorRunning] = useState(false);
  const [doctorError, setDoctorError] = useState(null);
  const [doctorData, setDoctorData] = useState(null);
  const [rawExpanded, setRawExpanded] = useState(false);

  const handleCopy = async (text, key) => {
    if (!text) return;
    try {
      await copyText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {}
  };

  const loadLocalDiagnostics = useCallback(async (withWs, force = false) => {
    localAbortRef.current?.abort();
    const ac = new AbortController();
    localAbortRef.current = ac;
    const useCwd = withWs && selectedProjectPath ? selectedProjectPath : '';
    const swrKey = `diagnostics:local:${useCwd}`;
    const cached = !force ? peekSwr(swrKey) : null;
    if (cached?.data) {
      setLocalData(cached.data);
    }
    if (!cached?.data || force) setLocalLoading(true);
    setLocalError(null);
    try {
      const d = await fetchSwr(
        swrKey,
        async ({ signal }) => {
          const qs = [];
          if (useCwd) qs.push(`cwd=${encodeURIComponent(useCwd)}`);
          if (force) qs.push('refresh=1');
          const url = qs.length ? `/api/diagnostics/local?${qs.join('&')}` : '/api/diagnostics/local';
          const r = await fetch(url, { cache: 'no-store', signal });
          const body = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(body.error || `加载本地诊断失败 (HTTP ${r.status})`);
          return body;
        },
        {
          ttlMs: DIAG_LOCAL_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (next) => {
            if (!ac.signal.aborted) setLocalData(next);
          },
        },
      );
      if (!ac.signal.aborted) setLocalData(d);
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) return;
      setLocalError(err?.message || '本地诊断加载失败');
    } finally {
      if (localAbortRef.current === ac) setLocalLoading(false);
    }
  }, [selectedProjectPath]);

  useEffect(() => {
    void loadLocalDiagnostics(includeWorkspace, false);
    return () => { localAbortRef.current?.abort(); };
  }, [includeWorkspace, loadLocalDiagnostics]);

  const runDoctor = async () => {
    if (doctorRunning) return;
    setDoctorRunning(true);
    setDoctorError(null);
    try {
      const payload = includeWorkspace && selectedProjectPath ? { cwd: selectedProjectPath } : {};
      const r = await fetch('/api/diagnostics/doctor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setDoctorData(null);
        setDoctorError({
          code: d.code || `HTTP_${r.status}`,
          message: d.error || `claude doctor 执行失败 (HTTP ${r.status})`,
          issues: Array.isArray(d.issues) ? d.issues : null,
        });
        return;
      }
      setDoctorData(d);
      setRawExpanded(false);
    } catch (err) {
      setDoctorData(null);
      setDoctorError({ code: 'NETWORK_ERROR', message: err?.message || '请求 claude doctor 失败' });
    } finally {
      setDoctorRunning(false);
    }
  };

  const cfg = localData?.configDir;
  const broken = localData?.broken;
  const conn = doctorData?.connectivity;
  const [connLabel, connCls] = CONNECTIVITY_BADGE[conn?.status] || CONNECTIVITY_BADGE.unknown;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Activity size={15} className="text-accent" />
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">配置诊断与连通性</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedProjectPath && (
            <label className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body select-none cursor-pointer">
              <input
                type="checkbox"
                checked={includeWorkspace}
                onChange={(e) => setIncludeWorkspace(e.target.checked)}
                className="rounded border-canvas-deep"
              />
              同时扫描当前工作区
            </label>
          )}
          <button
            type="button"
            onClick={() => loadLocalDiagnostics(includeWorkspace, true)}
            disabled={localLoading}
            className="flex items-center gap-1 px-2 py-1 rounded border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-50 font-body"
          >
            <RefreshCw size={14} className={localLoading ? 'animate-spin' : ''} />
            刷新本地诊断
          </button>
        </div>
      </div>

      {localError && (
        <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error-subtle border border-error/25 rounded-lg p-2.5 font-body">
          <AlertCircle size={14} className="shrink-0" />
          <span>{localError}</span>
        </div>
      )}

      {/* 1. CLAUDE_CONFIG_DIR 检查区 */}
      <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">
            <ShieldAlert size={14} className={cfg?.status === 'error' ? 'text-error' : cfg?.status === 'warning' ? 'text-amber-600' : 'text-success'} />
            <span>CLAUDE_CONFIG_DIR 检查</span>
          </div>
          {cfg && (
            <span className={`px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] border font-body ${
              cfg.status === 'error'
                ? 'cg-tone-err'
                : cfg.status === 'warning'
                  ? 'cg-tone-warn'
                  : 'cg-tone-ok'
            }`}>
              {cfg.status === 'error' ? '存在错误' : cfg.status === 'warning' ? '存在提醒' : '正常'}
            </span>
          )}
        </div>
        {cfg && (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
            当前生效配置目录：<code className="font-mono text-ink-muted">{cfg.effectiveDir}</code>
            {cfg.usingFallbackDefault && (
              <span className="ml-1.5 text-amber-700">（环境变量非法，本地扫描已回落默认目录）</span>
            )}
          </div>
        )}
        {cfg && cfg.issues.length === 0 && (
          <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success font-body">
            <CheckCircle2 size={14} />
            <span>CLAUDE_CONFIG_DIR 配置正常，未检测到未展开 ~ 或非法路径。</span>
          </div>
        )}
        {cfg && cfg.issues.length > 0 && (
          <div className="space-y-2">
            {cfg.issues.map((issue, idx) => (
              <div
                key={`${issue.source}-${issue.code}-${idx}`}
                className={`rounded-md p-2.5 border space-y-1.5 ${
                  issue.severity === 'error'
                    ? 'bg-[var(--cg-err-bg)] border-[var(--cg-err-border)]'
                    : 'bg-[var(--cg-warn-bg)] border-[var(--cg-warn-border)]'
                }`}
              >
                <div className="flex items-center gap-1.5 flex-wrap text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">
                  <AlertTriangle size={14} className={issue.severity === 'error' ? 'text-[var(--cg-err-ink)]' : 'text-[var(--cg-warn-ink)]'} />
                  <span className="font-medium text-ink font-body">{SOURCE_LABELS[issue.source] || issue.source}</span>
                  <span className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">{issue.code}</span>
                </div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body">{issue.message}</div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                  当前值：<code className="font-mono text-ink break-all bg-canvas px-1 py-0.5 rounded border border-canvas-deep">{issue.rawValue}</code>
                </div>
                {issue.suggestedPath && (
                  <div className="flex items-center gap-2 flex-wrap text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                    <span>建议展开路径：</span>
                    <code className="font-mono text-ink break-all bg-canvas px-1 py-0.5 rounded border border-canvas-deep">{issue.suggestedPath}</code>
                    <button
                      type="button"
                      onClick={() => handleCopy(issue.suggestedPath, `cfg-${idx}`)}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-ink"
                    >
                      {copiedKey === `cfg-${idx}` ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                      {copiedKey === `cfg-${idx}` ? '已复制' : '复制建议路径'}
                    </button>
                  </div>
                )}
                <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{issue.fixHint}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. 损坏配置只读清单区 */}
      <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">损坏 Agent / Skill / Hook 清单</div>
          {broken && (
            <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono">
              <span className={broken.errorCount > 0 ? 'text-error' : 'text-ink-faint'}>错误 {broken.errorCount}</span>
              <span className={broken.warningCount > 0 ? 'text-amber-700' : 'text-ink-faint'}>警告 {broken.warningCount}</span>
            </div>
          )}
        </div>
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
          只读扫描，不会自动修改或删除文件。
          {broken?.truncated && (
            <span className="ml-1 text-amber-700">（部分目录达到单次 500 项扫描上限，已安全截断）</span>
          )}
        </div>
        {broken && (
          <div className="space-y-2">
            <BrokenGroup title="Agents" items={broken.agents} />
            <BrokenGroup title="Skills" items={broken.skills} />
            <BrokenGroup title="Hooks" items={broken.hooks} />
          </div>
        )}
      </div>

      {/* 3. 按需 claude doctor 连通性与健康区 */}
      <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <Terminal size={14} className="text-accent" />
            <div className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink font-body">CLI 健康与 API 连通性（claude doctor）</div>
          </div>
          <button
            type="button"
            onClick={runDoctor}
            disabled={doctorRunning}
            className="btn-accent text-[length:var(--fs-ui)] leading-[1.2] px-2.5 py-1 inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw size={14} className={doctorRunning ? 'animate-spin' : ''} />
            {doctorRunning ? '正在运行 claude doctor…' : '运行 claude doctor'}
          </button>
        </div>
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
          按需执行，默认不自动触发（通常耗时 7–15 秒）。未勾选工作区时将在独立私有空目录运行。
        </div>

        {doctorError && (
          <div className="rounded-md border cg-tone-err p-2.5 space-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">
            <div className="flex items-center gap-1.5 font-medium font-body">
              <AlertCircle size={14} className="shrink-0" />
              <span>{doctorError.message}</span>
            </div>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint">错误码：{doctorError.code}</div>
          </div>
        )}

        {doctorData && (
          <div className="space-y-2.5 pt-1">
            <div className="rounded-md border border-canvas-deep bg-canvas p-2.5 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">API 连通性</span>
                <span className={`px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] border font-body ${connCls}`}>{connLabel}</span>
                {typeof conn?.latencyMs === 'number' && (
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint">{conn.latencyMs} ms</span>
                )}
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint ml-auto">耗时 {doctorData.durationMs} ms</span>
              </div>
              {conn?.summary && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted break-all">{conn.summary}</div>
              )}
              {conn?.status === 'http_error' && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded px-2 py-1 font-body">
                  端点已应答，探测不携带 API Key（返回 HTTP {conn.httpStatus} 通常说明网络可达但未带认证头）。
                </div>
              )}
              {doctorData.configDirSanitized && (
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 font-body">
                  本次运行已自动剔除非法的进程 CLAUDE_CONFIG_DIR 环境变量。
                </div>
              )}
            </div>

            {(doctorData.summary?.running || doctorData.summary?.platform || doctorData.summary?.search || doctorData.summary?.autoUpdates) && (
              <div className="grid grid-cols-2 gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas border border-canvas-deep rounded-md p-2">
                {doctorData.summary.running && <div><span className="text-ink-faint">运行版本：</span><span className="font-mono text-ink">{doctorData.summary.running}</span></div>}
                {doctorData.summary.platform && <div><span className="text-ink-faint">平台：</span><span className="font-mono text-ink">{doctorData.summary.platform}</span></div>}
                {doctorData.summary.search && <div><span className="text-ink-faint">搜索：</span><span className="font-mono text-ink">{doctorData.summary.search}</span></div>}
                {doctorData.summary.autoUpdates && <div><span className="text-ink-faint">自动更新：</span><span className="font-mono text-ink">{doctorData.summary.autoUpdates}</span></div>}
              </div>
            )}

            {doctorData.invalidSettings?.length > 0 && (
              <div className="rounded-md border border-[var(--cg-err-border)] bg-[var(--cg-err-bg)] p-2 space-y-1">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-[var(--cg-err-ink)] font-body">无效设置（Invalid Settings）</div>
                {doctorData.invalidSettings.map((line, i) => (
                  <div key={i} className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink break-all">{line}</div>
                ))}
              </div>
            )}

            {doctorData.ruleWarnings?.length > 0 && (
              <div className="rounded-md border border-[var(--cg-warn-border)] bg-[var(--cg-warn-bg)] p-2 space-y-1">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-[var(--cg-warn-ink)] font-body">规则警告（Rule Warnings）</div>
                {doctorData.ruleWarnings.map((line, i) => (
                  <div key={i} className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink break-all">{line}</div>
                ))}
              </div>
            )}

            {doctorData.warnings?.length > 0 && (
              <div className="rounded-md border border-[var(--cg-warn-border)] bg-[var(--cg-warn-bg)] p-2 space-y-1">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-[var(--cg-warn-ink)] font-body">系统警告（Warnings）</div>
                {doctorData.warnings.map((line, i) => (
                  <div key={i} className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink break-all">{line}</div>
                ))}
              </div>
            )}

            {doctorData.stderrSummary && (
              <div className="rounded-md border border-canvas-deep bg-canvas p-2 space-y-1">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-muted font-body">标准错误摘要</div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint break-all whitespace-pre-wrap">{doctorData.stderrSummary}</div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => setRawExpanded((v) => !v)}
                className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] text-accent hover:text-accent-hover font-body"
              >
                {rawExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                {rawExpanded ? '收起脱敏原文' : '展开脱敏原文'}
              </button>
              <button
                type="button"
                onClick={() => handleCopy(doctorData.rawOutput || '', 'doctor-raw')}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body"
              >
                {copiedKey === 'doctor-raw' ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                {copiedKey === 'doctor-raw' ? '已复制' : '复制原文'}
              </button>
              {doctorData.truncated && (
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 font-body">（已按 256 KB 上限截断）</span>
              )}
            </div>

            {rawExpanded && (
              <pre className="p-2.5 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted whitespace-pre-wrap break-all max-h-64 overflow-y-auto">
                {doctorData.rawOutput || '（无输出）'}
              </pre>
            )}
          </div>
        )}
      </div>

      {/* r333: 模型 API 请求诊断追踪（纯内存有界脱敏环形缓存） */}
      <RequestTraceSection />
    </div>
  );
}
