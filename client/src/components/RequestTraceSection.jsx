import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Activity, RefreshCw, Download, Trash2, ChevronDown, ChevronRight,
  AlertCircle, CheckCircle2, CircleSlash, Shield, Layers,
} from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';

const PROTOCOL_OPTIONS = [
  { value: '', label: '全部' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
];

const STATUS_OPTIONS = [
  { value: '', label: '全部' },
  { value: 'ok', label: '成功' },
  { value: 'error', label: '失败' },
  { value: 'aborted', label: '中止' },
];

const PROTOCOL_LABEL = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

const TRANSPORT_LABEL = {
  openai_chat: 'openai_chat',
  ollama_native: 'ollama_native',
  anthropic_messages: 'anthropic_messages',
  gemini_native: 'gemini_native',
};

const STATUS_META = {
  ok: { label: '成功', cls: 'cg-tone-ok', Icon: CheckCircle2 },
  error: { label: '失败', cls: 'cg-tone-err', Icon: AlertCircle },
  aborted: { label: '中止', cls: 'cg-tone-warn', Icon: CircleSlash },
};

function formatClock(ms) {
  if (!Number.isFinite(ms)) return '--:--:--';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

function formatPct(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}

function parseFilenameFromDisposition(headerVal) {
  const m = /filename="([^"]+)"/i.exec(String(headerVal || ''));
  return m && m[1] ? m[1] : null;
}

function fallbackExportFilename() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `cc-gui-request-traces-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`;
}

function buildFilterQuery(protocol, status, limit = 100) {
  const params = new URLSearchParams();
  if (protocol) params.set('protocol', protocol);
  if (status) params.set('status', status);
  if (limit && limit !== 100) params.set('limit', String(limit));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export default function RequestTraceSection({ compact = false }) {
  const [protocol, setProtocol] = useState('');
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState('');
  const [data, setData] = useState({ capacity: 100, totalStored: 0, filteredCount: 0, traces: [] });
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const noticeTimerRef = useRef(null);

  const flashNotice = useCallback((msg) => {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(''), 3000);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
  }, []);

  const loadTraces = useCallback(async (proto = protocol, st = status) => {
    setLoading(true);
    setError(null);
    try {
      const qs = buildFilterQuery(proto, st, 100);
      const r = await fetch(`/api/diagnostics/request-traces${qs}`, { cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `加载请求追踪失败 (HTTP ${r.status})`);
      setData({
        capacity: d.capacity ?? 100,
        totalStored: d.totalStored ?? 0,
        filteredCount: d.filteredCount ?? 0,
        traces: Array.isArray(d.traces) ? d.traces : [],
      });
    } catch (err) {
      setError(err?.message || '加载请求追踪失败');
    } finally {
      setLoading(false);
    }
  }, [protocol, status]);

  useEffect(() => {
    loadTraces(protocol, status);
  }, [protocol, status, loadTraces]);

  const toggleExpand = (id) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setError(null);
    try {
      const qs = buildFilterQuery(protocol, status, 100);
      const r = await fetch(`/api/diagnostics/request-traces/export${qs}`, { cache: 'no-store' });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || `导出失败 (HTTP ${r.status})`);
      }
      const filename = parseFilenameFromDisposition(r.headers.get('content-disposition')) || fallbackExportFilename();
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      flashNotice(`已导出脱敏追踪文件：${filename}`);
    } catch (err) {
      setError(err?.message || '导出脱敏 JSON 失败');
    } finally {
      setExporting(false);
    }
  };

  const handleClear = async () => {
    if (clearing) return;
    const confirmed = await confirmDialog(
      '确认清空内存中的全部模型 API 请求诊断追踪记录？\n\n仅清除当前进程内存缓存，不会影响会话历史或配置。',
      { confirmText: '确认清空', cancelText: '取消', danger: true },
    );
    if (!confirmed) return;
    setClearing(true);
    setError(null);
    setExpandedIds(new Set());
    setData((prev) => ({
      ...prev,
      totalStored: 0,
      filteredCount: 0,
      traces: [],
    }));
    try {
      const r = await fetch('/api/diagnostics/request-traces', { method: 'DELETE' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `清空失败 (HTTP ${r.status})`);
      flashNotice(`已清空 ${d.cleared ?? 0} 条追踪记录`);
      await loadTraces(protocol, status);
    } catch (err) {
      setError(err?.message || '清空请求追踪失败');
      await loadTraces(protocol, status);
    } finally {
      setClearing(false);
    }
  };

  const traces = data.traces;
  const chipCls = (active) => (
    `px-2 py-0.5 rounded border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors shrink-0 ${
      active
        ? 'border-accent bg-accent/12 text-accent font-medium'
        : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
    }`
  );

  return (
    <div
      id={compact ? undefined : 'set-request-traces'}
      className={compact
        ? 'space-y-2 min-w-0 max-w-full overflow-x-hidden'
        : 'rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2.5 min-w-0'}
    >
      {!compact && (
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink font-body">
              <Activity size={14} className="text-accent shrink-0" />
              <span>模型 API 请求诊断追踪</span>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint">
                ({data.filteredCount}/{data.totalStored} · 上限 {data.capacity})
              </span>
            </div>
            <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-0.5">
              纯内存有界脱敏记录（绝不落盘、重启清空），仅采集经本机代理发出的模型请求元数据与耗时。
            </p>
          </div>
        </div>
      )}

      {/* 筛选与操作栏：compact 模式下自动折行不溢出 280px 窄宽 */}
      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
        <div role="group" aria-label="按协议筛选" className="flex items-center gap-1 flex-wrap min-w-0">
          {PROTOCOL_OPTIONS.map((opt) => (
            <button
              key={`p-${opt.value || 'all'}`}
              type="button"
              aria-pressed={protocol === opt.value}
              onClick={() => setProtocol(opt.value)}
              className={chipCls(protocol === opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div role="group" aria-label="按状态筛选" className="flex items-center gap-1 flex-wrap min-w-0">
          {STATUS_OPTIONS.map((opt) => (
            <button
              key={`s-${opt.value || 'all'}`}
              type="button"
              aria-pressed={status === opt.value}
              onClick={() => setStatus(opt.value)}
              className={chipCls(status === opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1 flex-wrap ml-auto min-w-0">
          <button
            type="button"
            onClick={() => loadTraces(protocol, status)}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body transition-colors disabled:opacity-50"
            title="刷新请求追踪列表"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={exporting}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body transition-colors disabled:opacity-50"
            title="下载脱敏后的 JSON 诊断记录"
          >
            <Download size={14} />
            <span>{compact ? '导出' : '导出脱敏 JSON'}</span>
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={clearing || data.totalStored === 0}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-error font-body transition-colors disabled:opacity-40"
            title="清空内存中的请求追踪缓存"
          >
            <Trash2 size={14} />
            <span>清空</span>
          </button>
        </div>
      </div>

      {/* 状态与错误实时播报区 */}
      <div aria-live="polite" className="space-y-1 min-w-0">
        {error && (
          <div role="alert" className="rounded border cg-tone-err px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body break-words">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded border cg-tone-ok px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body break-words">
            {notice}
          </div>
        )}
      </div>

      {/* 列表主体 */}
      {traces.length === 0 ? (
        <div className="rounded border border-canvas-deep bg-canvas px-3 py-4 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
          {loading
            ? '正在读取请求追踪…'
            : '暂无请求追踪记录。仅记录经本机代理发出的模型对话请求，纯内存保存并在重启后自动清空。'}
        </div>
      ) : (
        <div className="divide-y divide-canvas-deep rounded border border-canvas-deep bg-canvas overflow-hidden min-w-0">
          {traces.map((t) => {
            const stMeta = STATUS_META[t.status] || STATUS_META.error;
            const StIcon = stMeta.Icon;
            const isExpanded = expandedIds.has(t.id);
            const detailId = `trace-detail-${t.id}`;
            const modelText = t.effectiveModel && t.requestedModel && t.effectiveModel !== t.requestedModel
              ? `${t.requestedModel} → ${t.effectiveModel}`
              : (t.effectiveModel || t.requestedModel || '未指定模型');
            const tokenSummary = t.usage
              ? `入 ${t.usage.inputTokens ?? '—'} / 出 ${t.usage.outputTokens ?? '—'}${t.usage.cacheHitRatio !== null ? ` · 缓存 ${formatPct(t.usage.cacheHitRatio)}` : ''}`
              : null;

            return (
              <div key={t.id} className="min-w-0">
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  aria-controls={detailId}
                  onClick={() => toggleExpand(t.id)}
                  className="w-full text-left px-2.5 py-2 hover:bg-canvas-warm/60 transition-colors min-w-0"
                >
                  {compact ? (
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        {isExpanded
                          ? <ChevronDown size={14} className="text-ink-faint shrink-0" />
                          : <ChevronRight size={14} className="text-ink-faint shrink-0" />}
                        <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[length:var(--fs-meta)] leading-[1.2] font-body shrink-0 ${stMeta.cls}`}>
                          <StIcon size={14} />
                          {stMeta.label}
                        </span>
                        <span className="px-1 py-0.5 rounded bg-canvas-warm border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-muted shrink-0">
                          {PROTOCOL_LABEL[t.protocol] || t.protocol}
                        </span>
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body font-medium text-ink truncate min-w-0 flex-1">
                          {t.providerName || '本地代理'}
                        </span>
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint shrink-0">
                          {formatClock(t.startedAt)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 pl-4 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted min-w-0 flex-wrap">
                        <span className="truncate min-w-0 max-w-full">{modelText}</span>
                        {t.httpStatus !== null && <span className="shrink-0">HTTP {t.httpStatus}</span>}
                        <span className="shrink-0">首字 {formatMs(t.ttfbMs)}</span>
                        <span className="shrink-0">总 {formatMs(t.durationMs)}</span>
                        {t.keyFailover?.switchedCount > 0 && (
                          <span className="px-1 rounded cg-tone-warn border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] shrink-0">
                            切槽 ×{t.keyFailover.switchedCount}
                          </span>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                        {isExpanded
                          ? <ChevronDown size={14} className="text-ink-faint shrink-0" />
                          : <ChevronRight size={14} className="text-ink-faint shrink-0" />}
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint shrink-0">{formatClock(t.startedAt)}</span>
                        <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[length:var(--fs-meta)] leading-[1.2] font-body shrink-0 ${stMeta.cls}`}>
                          <StIcon size={14} />
                          {stMeta.label}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-canvas-warm border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-muted shrink-0">
                          {PROTOCOL_LABEL[t.protocol] || t.protocol}
                        </span>
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body font-medium text-ink truncate min-w-0">
                          {t.providerName || '本地代理'}
                        </span>
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted truncate min-w-0">
                          {modelText}
                        </span>
                        {t.keyFailover?.switchedCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded border cg-tone-warn text-[length:var(--fs-meta)] leading-[1.2] font-mono shrink-0">
                            切槽 ×{t.keyFailover.switchedCount}
                          </span>
                        )}
                        <span className="ml-auto text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint shrink-0">
                          {t.httpStatus !== null ? `HTTP ${t.httpStatus} · ` : ''}
                          TTFB {formatMs(t.ttfbMs)} / 总 {formatMs(t.durationMs)}
                        </span>
                      </div>
                      {tokenSummary && (
                        <div className="pl-5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate">
                          {tokenSummary}
                        </div>
                      )}
                    </div>
                  )}
                </button>

                {isExpanded && (
                  <div
                    id={detailId}
                    className="px-3 py-2.5 bg-canvas-warm/40 border-t border-canvas-deep/70 space-y-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body min-w-0"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">脱敏上游 URL（{TRANSPORT_LABEL[t.transport] || t.transport}）</div>
                      <div className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink break-all bg-canvas border border-canvas-deep rounded px-2 py-1">
                        {t.upstreamUrl}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono">
                      <div className="bg-canvas border border-canvas-deep rounded px-2 py-1">
                        <span className="text-ink-faint block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">响应头耗时</span>
                        <span className="text-ink">{formatMs(t.headersMs)}</span>
                      </div>
                      <div className="bg-canvas border border-canvas-deep rounded px-2 py-1">
                        <span className="text-ink-faint block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">首字 TTFB</span>
                        <span className="text-ink">{formatMs(t.ttfbMs)}</span>
                      </div>
                      <div className="bg-canvas border border-canvas-deep rounded px-2 py-1">
                        <span className="text-ink-faint block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">总耗时</span>
                        <span className="text-ink">{formatMs(t.durationMs)}</span>
                      </div>
                      <div className="bg-canvas border border-canvas-deep rounded px-2 py-1">
                        <span className="text-ink-faint block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">停止原因</span>
                        <span className="text-ink break-all">{t.stopReason || '—'}</span>
                      </div>
                    </div>

                    <div className="bg-canvas border border-canvas-deep rounded px-2 py-1.5 space-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] min-w-0">
                      <div className="flex items-center gap-1 text-ink-muted font-medium">
                        <Shield size={14} className="shrink-0" />
                        <span>多 Key 槽位轨迹（仅掩码槽号）</span>
                      </div>
                      <div className="font-mono text-ink flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>尝试 {t.keyFailover?.attempts ?? 0} 次</span>
                        <span>切换 {t.keyFailover?.switchedCount ?? 0} 次</span>
                        <span>终槽 {t.keyFailover?.finalSlot || '—'}</span>
                        <span>
                          轨迹 {t.keyFailover?.triedSlots?.length ? t.keyFailover.triedSlots.join(' → ') : '无密钥'}
                        </span>
                      </div>
                    </div>

                    {t.usage && (
                      <div className="bg-canvas border border-canvas-deep rounded px-2 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>非缓存输入: {t.usage.inputTokens ?? '—'}</span>
                        <span>输出: {t.usage.outputTokens ?? '—'}</span>
                        <span>缓存读取: {t.usage.cacheReadTokens ?? '—'}</span>
                        <span>缓存写入: {t.usage.cacheCreationTokens ?? '—'}</span>
                        <span>缓存命中率: {formatPct(t.usage.cacheHitRatio)}</span>
                      </div>
                    )}

                    {t.requestSkeleton && (
                      <div className="bg-canvas border border-canvas-deep rounded px-2 py-1.5 space-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] min-w-0">
                        <div className="flex items-center gap-1 text-ink-muted font-medium">
                          <Layers size={14} className="shrink-0" />
                          <span>请求体结构骨架（零对话正文）</span>
                        </div>
                        <div className="font-mono text-ink flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>流式: {t.requestSkeleton.stream ? '是' : '否'}</span>
                          <span>消息: {t.requestSkeleton.messageCount}（U:{t.requestSkeleton.roleCounts?.user ?? 0} A:{t.requestSkeleton.roleCounts?.assistant ?? 0} O:{t.requestSkeleton.roleCounts?.other ?? 0}）</span>
                          <span>系统提示: {t.requestSkeleton.hasSystem ? `${t.requestSkeleton.systemCharCount} 字符` : '无'}</span>
                          <span>工具: {t.requestSkeleton.toolCount}</span>
                          <span>max_tokens: {t.requestSkeleton.maxTokens ?? '—'}</span>
                          <span>思考: {t.requestSkeleton.thinking?.mode} ({t.requestSkeleton.thinking?.enabled ? '开' : '关'}{t.requestSkeleton.thinking?.effort ? `/${t.requestSkeleton.thinking.effort}` : ''})</span>
                          <span>图片/文档: {t.requestSkeleton.imageCount}/{t.requestSkeleton.documentCount}</span>
                          <span>体积: {t.requestSkeleton.bodyBytes} B</span>
                        </div>
                      </div>
                    )}

                    {t.status === 'error' && (t.errorCategory || t.errorSummary) && (
                      <div className="rounded border cg-tone-err px-2.5 py-1.5 space-y-0.5 min-w-0">
                        <div className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium break-all">
                          错误分类：{t.errorCategory || 'unknown'}
                          {t.errorSubKind ? ` (${t.errorSubKind})` : ''}
                        </div>
                        {t.errorSummary && (
                          <div className="font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] break-all whitespace-pre-wrap">
                            {t.errorSummary}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
