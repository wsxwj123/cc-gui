// r330: 纯本地零依赖 Word (.docx) / Excel (.xlsx) / 音视频只读离线预览组件。
// 约束：零 dangerouslySetInnerHTML、零外网请求、明暗双主题与 280px 窄栏高对比度零溢出、
// 音视频 preload="metadata" + 卸载/切换零假报错释放。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  ExternalLink,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Music,
  RefreshCw,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { copyText } from '../utils/clipboard.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { canRevealLocalPath, revealFileOnDisk } from '../utils/revealFile.js';
import {
  buildRawFileUrl,
  colIndexToLabel,
  extractDocxPlainText,
  fileBaseName,
  fileExtLower,
  formatSheetPageToCsv,
  mediaErrorHint,
  officeMediaKind,
  safeDocxHref,
} from '../utils/officeMedia.js';

async function defaultOpenInSystemApp(filePath) {
  if (!filePath) return;
  try {
    await fetch('/api/files/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath }),
    });
  } catch {}
}

function alignTextClass(align) {
  if (align === 'center') return 'text-center';
  if (align === 'right') return 'text-right';
  if (align === 'justify') return 'text-justify';
  return 'text-left';
}

function ErrorFallbackCard({ filePath, fileName, title, reason, onRetry, onOpenDefaultApp }) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const canReveal = canRevealLocalPath(filePath, remoteAuth);
  const [revealing, setRevealing] = useState(false);
  const [revealErr, setRevealErr] = useState('');
  const revealingRef = useRef(false);

  useEffect(() => {
    setRevealErr('');
  }, [filePath]);

  const handleReveal = useCallback(async () => {
    if (!canReveal || !filePath || revealingRef.current) return;
    revealingRef.current = true;
    setRevealing(true);
    setRevealErr('');
    try {
      const res = await revealFileOnDisk(filePath);
      if (!res.ok) setRevealErr(res.error || '定位文件失败');
    } finally {
      revealingRef.current = false;
      setRevealing(false);
    }
  }, [canReveal, filePath]);

  return (
    <div
      data-testid="office-media-error-card"
      className="m-3 rounded-lg border border-canvas-deep bg-canvas-warm p-4 text-ink space-y-2.5 min-w-0 max-w-full"
    >
      <div className="flex items-start gap-2 min-w-0">
        <AlertCircle size={15} className="text-error shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-[0.8125rem] font-medium text-ink font-body break-words">
            {title || '无法预览该文件'}
          </div>
          {fileName && (
            <div className="text-[0.75rem] font-mono text-ink-soft break-all">
              {fileName}
            </div>
          )}
          <div className="text-[0.8125rem] text-ink font-body leading-relaxed break-words">
            {reason || '文件无法在内置预览器中展示，请使用系统默认应用打开。'}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-deep transition-colors"
          >
            <RefreshCw size={11} />
            <span>重试</span>
          </button>
        )}
        {onOpenDefaultApp && (
          <button
            type="button"
            onClick={onOpenDefaultApp}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-deep transition-colors"
          >
            <ExternalLink size={11} />
            <span>用默认App打开</span>
          </button>
        )}
        {canReveal && (
          <button
            type="button"
            data-testid="office-error-reveal-btn"
            disabled={revealing}
            onClick={() => void handleReveal()}
            aria-label="打开所在路径"
            title="打开所在路径"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-deep disabled:opacity-40 transition-colors"
          >
            <FolderOpen size={11} />
            <span>打开所在路径</span>
          </button>
        )}
      </div>
      {revealErr && (
        <div role="alert" className="text-[0.75rem] text-error font-body break-words">
          {revealErr}
        </div>
      )}
    </div>
  );
}

// ── .docx 内嵌安全位图（支持 no-referrer、懒加载与 onError 降级占位）────────────
function DocxEmbeddedImage({ block }) {
  const [failed, setFailed] = useState(false);
  const safeAssetUrl = typeof block?.assetUrl === 'string' && block.assetUrl.startsWith('/api/files/office/asset?')
    ? block.assetUrl
    : null;

  if (failed || !safeAssetUrl) {
    return (
      <div className="rounded-md border border-canvas-deep bg-canvas-warm px-3 py-2 text-[0.8125rem] text-ink font-body flex items-center gap-2 my-1">
        <ImageIcon size={13} className="text-ink-soft shrink-0" />
        <span className="break-words">内嵌图片加载失败（{block.alt || '图片'}）</span>
      </div>
    );
  }

  return (
    <div className="my-2 flex flex-col items-start min-w-0 max-w-full">
      <img
        src={safeAssetUrl}
        alt={block.alt || '内嵌图片'}
        referrerPolicy="no-referrer"
        loading="lazy"
        onError={() => setFailed(true)}
        className="max-w-full max-h-[380px] object-contain rounded border border-canvas-deep bg-canvas block"
      />
    </div>
  );
}

// ── .docx 行内文本与链接渲染（零 HTML 注入，默认忽略文档前景色采用主题 text-ink）───
function DocxRuns({ runs }) {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  return runs.map((run, idx) => {
    if (!run) return null;
    if (run.isLineBreak) {
      return <br key={idx} />;
    }
    const cls = [
      run.bold ? 'font-semibold' : '',
      run.italic ? 'italic' : '',
      run.underline ? 'underline' : '',
      run.strike ? 'line-through' : '',
      run.code ? 'font-mono text-[0.75rem] px-1 py-0.5 rounded bg-canvas-warm border border-canvas-deep text-ink' : '',
    ].filter(Boolean).join(' ');

    if (run.linkBlocked) {
      return (
        <span
          key={idx}
          title="已拦截不安全协议链接"
          className={`${cls} text-ink-soft line-through decoration-dotted cursor-not-allowed`}
        >
          {run.text}
          <span className="ml-1 text-[0.75rem] px-1 py-px rounded border border-canvas-deep bg-canvas-warm text-ink no-underline inline-block">
            已禁用
          </span>
        </span>
      );
    }

    const safeHref = run.href ? safeDocxHref(run.href) : null;
    if (safeHref) {
      return (
        <a
          key={idx}
          href={safeHref}
          title={safeHref}
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            openExternalUrl(safeHref, { allowFallback: false });
          }}
          className={`${cls} text-accent underline underline-offset-2 break-all hover:opacity-80 cursor-pointer`}
        >
          {run.text}
        </a>
      );
    }

    return cls ? <span key={idx} className={cls}>{run.text}</span> : <React.Fragment key={idx}>{run.text}</React.Fragment>;
  });
}

function DocxBlocks({ blocks }) {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  return blocks.map((block, idx) => {
    if (!block || typeof block !== 'object') return null;

    if (block.type === 'heading') {
      const level = Math.min(6, Math.max(1, Number(block.level) || 1));
      const sizeClass = level === 1
        ? 'text-[1.0625rem] font-semibold mt-3 mb-1.5'
        : level === 2
          ? 'text-[0.9375rem] font-semibold mt-2.5 mb-1'
          : level === 3
            ? 'text-[0.8125rem] font-semibold mt-2 mb-1'
            : 'text-[0.8125rem] font-semibold mt-1.5 mb-1';
      const Tag = `h${level}`;
      return (
        <Tag
          key={idx}
          className={`${sizeClass} ${alignTextClass(block.align)} text-ink font-body leading-snug break-words`}
        >
          <DocxRuns runs={block.runs} />
        </Tag>
      );
    }

    if (block.type === 'paragraph') {
      const list = block.list;
      const indentPx = list ? Math.min(6, Math.max(0, Number(list.level) || 0)) * 16 : 0;
      return (
        <p
          key={idx}
          style={indentPx ? { paddingLeft: `${indentPx}px` } : undefined}
          className={`text-[0.8125rem] leading-relaxed text-ink font-body break-words m-0 ${alignTextClass(block.align)} ${list ? 'flex items-start gap-1.5' : ''}`}
        >
          {list && (
            <span className="shrink-0 select-none text-ink-soft font-mono">
              {list.kind === 'number' ? '1.' : '•'}
            </span>
          )}
          <span className="min-w-0 flex-1 break-words">
            <DocxRuns runs={block.runs} />
          </span>
        </p>
      );
    }

    if (block.type === 'table') {
      return (
        <div key={idx} className="my-2 w-full max-w-full min-w-0 overflow-x-auto">
          <table className="border-collapse text-[0.8125rem] text-ink font-body min-w-full">
            <tbody>
              {(block.rows || []).map((row, rIdx) => (
                <tr key={rIdx}>
                  {(row.cells || []).map((cell, cIdx) => {
                    const CellTag = cell.header ? 'th' : 'td';
                    return (
                      <CellTag
                        key={cIdx}
                        colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                        rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                        className={`border border-canvas-deep px-2 py-1.5 align-top ${alignTextClass(cell.align)} ${
                          cell.header ? 'bg-canvas-warm font-semibold text-ink' : 'bg-canvas text-ink'
                        }`}
                      >
                        <div className="space-y-1 min-w-0">
                          <DocxBlocks blocks={cell.blocks} />
                        </div>
                      </CellTag>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {block.truncated && (
            <div className="mt-1 text-[0.75rem] text-ink-soft font-body">
              该表格超出 500 行或 50 列上限，已截断显示。
            </div>
          )}
        </div>
      );
    }

    if (block.type === 'image') {
      return <DocxEmbeddedImage key={idx} block={block} />;
    }

    if (block.type === 'imagePlaceholder') {
      return (
        <div
          key={idx}
          data-testid={`docx-image-placeholder-${block.reason || 'unknown'}`}
          className="my-1.5 rounded-md border border-canvas-deep bg-canvas-warm px-3 py-2 text-[0.8125rem] text-ink font-body flex items-center gap-2 min-w-0"
        >
          <ImageIcon size={13} className="text-ink-soft shrink-0" />
          <span className="break-words">{block.label || '图片占位符'}</span>
        </div>
      );
    }

    if (block.type === 'pageBreak') {
      return (
        <div
          key={idx}
          className="my-3 flex items-center gap-2 text-[0.75rem] text-ink-soft font-body select-none"
        >
          <div className="flex-1 border-t border-dashed border-canvas-deep" />
          <span>分页</span>
          <div className="flex-1 border-t border-dashed border-canvas-deep" />
        </div>
      );
    }

    return null;
  });
}

export function DocxPreview({ path: filePath, name, onOpenDefaultApp }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    if (!filePath) return undefined;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);

    fetch(`/api/files/office/docx?path=${encodeURIComponent(filePath)}`, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (ctrl.signal.aborted) return;
        if (!res.ok || !body?.ok) {
          setError({
            code: body?.code || `HTTP_${res.status}`,
            message: body?.error || `解析 Word 文档失败（HTTP ${res.status}）`,
          });
          return;
        }
        setData(body);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || err?.name === 'AbortError') return;
        setError({ code: 'NETWORK_ERROR', message: '无法读取本地 Word 文档预览，请重试' });
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => ctrl.abort();
  }, [filePath, reloadNonce]);

  const handleCopyText = useCallback(async () => {
    if (!data) return;
    const text = extractDocxPlainText(data);
    const ok = await copyText(text);
    if (ok) {
      clearTimeout(copyTimerRef.current);
      setCopied(true);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    }
  }, [data]);

  const openDefault = onOpenDefaultApp || (() => defaultOpenInSystemApp(filePath));
  const displayName = name || fileBaseName(filePath);

  if (loading) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center gap-2 p-6 text-[0.8125rem] text-ink-soft font-body">
        <Loader2 size={14} className="animate-spin" />
        <span>正在离线解析 Word 文档…</span>
      </div>
    );
  }

  if (error) {
    return (
      <ErrorFallbackCard
        filePath={filePath}
        fileName={displayName}
        title="无法离线预览该 Word 文档"
        reason={error.message}
        onRetry={() => setReloadNonce((n) => n + 1)}
        onOpenDefaultApp={openDefault}
      />
    );
  }

  return (
    <div data-testid="docx-preview" className="flex-1 min-h-0 min-w-0 max-w-full flex flex-col overflow-hidden bg-canvas text-ink">
      {/* 只读工具条：flex-wrap 适配 280px 窄栏 */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.75rem] text-ink font-body min-w-0">
          {data?.docProps?.title && (
            <span className="font-medium truncate max-w-[200px]" title={data.docProps.title}>
              {data.docProps.title}
            </span>
          )}
          {data?.docProps?.author && (
            <span className="text-ink-soft truncate max-w-[140px]">作者：{data.docProps.author}</span>
          )}
          <span className="text-ink-soft font-mono text-[0.75rem]">
            {data?.stats?.paragraphCount ?? 0} 段
            {data?.stats?.tableCount ? ` · ${data.stats.tableCount} 表` : ''}
            {data?.stats?.imageCount ? ` · ${data.stats.imageCount} 图` : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleCopyText}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-deep transition-colors"
            title="复制提取后的纯文本（不修改原文件）"
          >
            {copied ? <Check size={11} className="text-success" /> : <ClipboardCopy size={11} />}
            <span>{copied ? '已复制文本' : '复制文本'}</span>
          </button>
        </div>
      </div>

      {Array.isArray(data?.warnings) && data.warnings.length > 0 && (
        <div className="shrink-0 px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm text-[0.75rem] text-ink font-body space-y-0.5">
          {data.warnings.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle size={12} className="text-warning shrink-0 mt-0.5" />
              <span className="break-words">{w.message}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex-1 min-h-0 min-w-0 max-w-full overflow-y-auto overflow-x-hidden px-3 py-3 space-y-2">
        {Array.isArray(data?.blocks) && data.blocks.length > 0 ? (
          <DocxBlocks blocks={data.blocks} />
        ) : (
          <div className="py-8 text-center text-[0.8125rem] text-ink-soft font-body">
            文档内容为空
          </div>
        )}
      </div>
    </div>
  );
}

// ── .xlsx 离线分页预览组件 ───────────────────────────────────────────────────
export function XlsxPreview({ path: filePath, name, onOpenDefaultApp }) {
  const [sheetIdx, setSheetIdx] = useState(0);
  const [rowOffset, setRowOffset] = useState(0);
  const [colOffset, setColOffset] = useState(0);
  const [jumpInput, setJumpInput] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copiedCsv, setCopiedCsv] = useState(false);
  const copyTimerRef = useRef(null);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  // 切换文件时重置工作表与行列偏移
  useEffect(() => {
    setSheetIdx(0);
    setRowOffset(0);
    setColOffset(0);
    setJumpInput('');
    setData(null);
    setError(null);
  }, [filePath]);

  useEffect(() => {
    if (!filePath) return undefined;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);

    const qs = new URLSearchParams({
      path: filePath,
      sheet: String(sheetIdx),
      rowOffset: String(rowOffset),
      rowLimit: '200',
      colOffset: String(colOffset),
      colLimit: '50',
    });

    fetch(`/api/files/office/xlsx?${qs.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (ctrl.signal.aborted) return;
        if (!res.ok || !body?.ok) {
          setError({
            code: body?.code || `HTTP_${res.status}`,
            message: body?.error || `解析 Excel 工作簿失败（HTTP ${res.status}）`,
          });
          return;
        }
        setData(body);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || err?.name === 'AbortError') return;
        setError({ code: 'NETWORK_ERROR', message: '无法读取本地 Excel 工作簿预览，请重试' });
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => ctrl.abort();
  }, [filePath, sheetIdx, rowOffset, colOffset, reloadNonce]);

  const activeSheet = data?.activeSheet || null;
  const pageSize = activeSheet?.pageSize || 200;
  const colPageSize = activeSheet?.colPageSize || 50;
  const totalRows = activeSheet?.totalRows ?? 0;
  const totalCols = activeSheet?.totalCols ?? 0;
  const totalRowPages = Math.max(1, Math.ceil(totalRows / pageSize));
  const currentRowPage = Math.floor(rowOffset / pageSize) + 1;

  const { mergeMap, skipSet } = useMemo(() => {
    const mMap = new Map();
    const sSet = new Set();
    const merges = activeSheet?.merges || [];
    for (const m of merges) {
      mMap.set(`${m.r}:${m.c}`, m);
      for (let rr = m.r; rr < m.r + m.rowSpan; rr += 1) {
        for (let cc = m.c; cc < m.c + m.colSpan; cc += 1) {
          if (rr === m.r && cc === m.c) continue;
          sSet.add(`${rr}:${cc}`);
        }
      }
    }
    return { mergeMap: mMap, skipSet: sSet };
  }, [activeSheet]);

  const handleCopyCsv = useCallback(async () => {
    if (!activeSheet) return;
    const csv = formatSheetPageToCsv(activeSheet);
    const ok = await copyText(csv);
    if (ok) {
      clearTimeout(copyTimerRef.current);
      setCopiedCsv(true);
      copyTimerRef.current = setTimeout(() => setCopiedCsv(false), 2000);
    }
  }, [activeSheet]);

  const commitPageJump = useCallback(() => {
    const p = parseInt(jumpInput.trim(), 10);
    if (!Number.isFinite(p) || p < 1) return;
    const clamped = Math.min(totalRowPages, Math.max(1, p));
    setRowOffset((clamped - 1) * pageSize);
    setJumpInput('');
  }, [jumpInput, totalRowPages, pageSize]);

  const openDefault = onOpenDefaultApp || (() => defaultOpenInSystemApp(filePath));
  const displayName = name || fileBaseName(filePath);

  if (loading && !data) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center gap-2 p-6 text-[0.8125rem] text-ink-soft font-body">
        <Loader2 size={14} className="animate-spin" />
        <span>正在离线解析 Excel 工作簿…</span>
      </div>
    );
  }

  if (error) {
    return (
      <ErrorFallbackCard
        filePath={filePath}
        fileName={displayName}
        title="无法离线预览该 Excel 工作簿"
        reason={error.message}
        onRetry={() => setReloadNonce((n) => n + 1)}
        onOpenDefaultApp={openDefault}
      />
    );
  }

  const rows = activeSheet?.rows || [];
  const visibleColCount = rows[0]?.length || 0;
  const rowStartDisp = totalRows > 0 ? rowOffset + 1 : 0;
  const rowEndDisp = totalRows > 0 ? Math.min(totalRows, rowOffset + rows.length) : 0;
  const colStartDisp = totalCols > 0 ? colOffset + 1 : 0;
  const colEndDisp = totalCols > 0 ? Math.min(totalCols, colOffset + visibleColCount) : 0;
  const showRowPager = totalRows > pageSize || rowOffset > 0;
  const showColPager = totalCols > colPageSize || colOffset > 0;

  return (
    <div data-testid="xlsx-preview" className="flex-1 min-h-0 min-w-0 max-w-full flex flex-col overflow-hidden bg-canvas text-ink">
      {/* 多 Sheet 页签栏：独立横向滚动，防止 280px 窄栏溢出 */}
      {Array.isArray(data?.sheets) && data.sheets.length > 0 && (
        <div
          role="tablist"
          aria-label="工作表页签"
          className="shrink-0 flex items-center gap-1 overflow-x-auto px-2 py-1.5 border-b border-canvas-deep bg-canvas-warm min-w-0 max-w-full"
        >
          {data.sheets.map((sh) => {
            const active = sh.index === sheetIdx;
            return (
              <button
                key={sh.index}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setSheetIdx(sh.index);
                  setRowOffset(0);
                  setColOffset(0);
                }}
                className={`shrink-0 px-2 py-1 rounded text-[0.75rem] font-body whitespace-nowrap transition-colors border ${
                  active
                    ? 'bg-canvas border-accent text-ink font-medium'
                    : 'bg-transparent border-transparent text-ink-soft hover:text-ink hover:bg-canvas'
                }`}
              >
                {sh.name}
                {sh.state !== 'visible' ? ' (隐藏)' : ''}
              </button>
            );
          })}
        </div>
      )}

      {/* 范围摘要、分页控件与复制当页 CSV（flex-wrap 保证 280px 窄栏无裁切） */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 border-b border-canvas-deep bg-canvas-warm text-[0.75rem] text-ink min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[0.75rem] text-ink">
          <span>
            行 {rowStartDisp}–{rowEndDisp} / {totalRows}
          </span>
          <span>
            列 {colStartDisp}–{colEndDisp} / {totalCols}
          </span>
          {loading && <Loader2 size={11} className="animate-spin text-accent" />}
        </div>

        <div className="flex flex-wrap items-center gap-1 min-w-0">
          {showRowPager && (
            <>
              <button
                type="button"
                disabled={rowOffset <= 0 || loading}
                onClick={() => setRowOffset((r) => Math.max(0, r - pageSize))}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink disabled:opacity-40 hover:bg-canvas-deep text-[0.75rem] font-body"
              >
                <ChevronLeft size={10} />
                <span>上一页</span>
              </button>
              <span className="font-mono text-[0.75rem] text-ink-soft px-0.5">
                {currentRowPage}/{totalRowPages}
              </span>
              <button
                type="button"
                disabled={!activeSheet?.hasMoreRows || loading}
                onClick={() => setRowOffset((r) => r + pageSize)}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink disabled:opacity-40 hover:bg-canvas-deep text-[0.75rem] font-body"
              >
                <span>下一页</span>
                <ChevronRight size={10} />
              </button>
              <input
                type="text"
                inputMode="numeric"
                data-testid="xlsx-page-jump-input"
                value={jumpInput}
                onChange={(e) => setJumpInput(e.target.value.replace(/[^\d]/g, ''))}
                onKeyDown={(e) => {
                  if (isImeReactKeydown(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitPageJump();
                  }
                }}
                placeholder="页码"
                aria-label="跳转页码"
                className="w-11 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink text-[0.75rem] font-mono focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={commitPageJump}
                disabled={!jumpInput || loading}
                className="px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink disabled:opacity-40 hover:bg-canvas-deep text-[0.75rem] font-body"
              >
                跳转
              </button>
            </>
          )}

          {showColPager && (
            <>
              <button
                type="button"
                disabled={colOffset <= 0 || loading}
                onClick={() => setColOffset((c) => Math.max(0, c - colPageSize))}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink disabled:opacity-40 hover:bg-canvas-deep text-[0.75rem] font-body"
              >
                <span>上一列</span>
              </button>
              <button
                type="button"
                disabled={!activeSheet?.hasMoreCols || loading}
                onClick={() => setColOffset((c) => c + colPageSize)}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink disabled:opacity-40 hover:bg-canvas-deep text-[0.75rem] font-body"
              >
                <span>下一列</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleCopyCsv}
            disabled={rows.length === 0}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-ink disabled:opacity-40 hover:bg-canvas-deep text-[0.75rem] font-body"
            title="复制当前可见页为 CSV 文本"
          >
            {copiedCsv ? <Check size={10} className="text-success" /> : <ClipboardCopy size={10} />}
            <span>{copiedCsv ? '已复制 CSV' : '复制当页 CSV'}</span>
          </button>
        </div>
      </div>

      {Array.isArray(data?.warnings) && data.warnings.length > 0 && (
        <div className="shrink-0 px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm text-[0.75rem] text-ink font-body space-y-0.5">
          {data.warnings.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle size={12} className="text-warning shrink-0 mt-0.5" />
              <span className="break-words">{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* 表格滚动容器：吸顶表头使用完全不透明背景防止滚动透字 */}
      <div className="flex-1 min-h-0 min-w-0 max-w-full overflow-auto bg-canvas">
        {rows.length === 0 ? (
          <div className="py-10 text-center text-[0.8125rem] text-ink-soft font-body">
            当前工作表或分页范围无单元格数据
          </div>
        ) : (
          <table className="border-collapse text-[0.75rem] font-mono text-ink min-w-full">
            <thead className="sticky top-0 z-10">
              <tr>
                <th
                  style={{ backgroundColor: 'var(--color-canvas-warm)' }}
                  className="bg-canvas-warm text-ink font-semibold border border-canvas-deep px-2 py-1 text-right select-none whitespace-nowrap"
                >
                  #
                </th>
                {Array.from({ length: visibleColCount }, (_, cIdx) => (
                  <th
                    key={cIdx}
                    style={{ backgroundColor: 'var(--color-canvas-warm)' }}
                    className="bg-canvas-warm text-ink font-semibold border border-canvas-deep px-2 py-1 text-center select-none whitespace-nowrap"
                  >
                    {colIndexToLabel(colOffset + cIdx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  <td
                    style={{ backgroundColor: 'var(--color-canvas-warm)' }}
                    className="bg-canvas-warm text-ink-soft border border-canvas-deep px-2 py-1 text-right select-none whitespace-nowrap"
                  >
                    {rowOffset + rIdx + 1}
                  </td>
                  {row.map((cell, cIdx) => {
                    const key = `${rIdx}:${cIdx}`;
                    if (skipSet.has(key)) return null;
                    const merge = mergeMap.get(key);
                    const safeHref = cell?.href ? safeDocxHref(cell.href) : null;
                    const alignCls = cell?.align === 'right'
                      ? 'text-right'
                      : cell?.align === 'center'
                        ? 'text-center'
                        : 'text-left';
                    const isErrorCell = cell?.t === 'e';
                    const isFormulaOnly = cell?.t === 'f';
                    const hasFormula = Boolean(cell?.formula);

                    return (
                      <td
                        key={cIdx}
                        rowSpan={merge && merge.rowSpan > 1 ? merge.rowSpan : undefined}
                        colSpan={merge && merge.colSpan > 1 ? merge.colSpan : undefined}
                        title={hasFormula ? `公式：=${cell.formula}` : undefined}
                        className={`border border-canvas-deep px-2 py-1 align-top whitespace-nowrap bg-canvas ${alignCls} ${
                          isErrorCell ? 'text-error font-semibold' : 'text-ink'
                        }`}
                      >
                        {isFormulaOnly ? (
                          <span className="inline-flex items-center gap-1">
                            <span className="text-[0.75rem] px-1 py-px rounded bg-canvas-warm border border-canvas-deep text-ink-soft font-mono">
                              fx
                            </span>
                            <span>{cell.v}</span>
                          </span>
                        ) : safeHref ? (
                          <a
                            href={safeHref}
                            title={safeHref}
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              e.preventDefault();
                              openExternalUrl(safeHref, { allowFallback: false });
                            }}
                            className="text-accent underline underline-offset-2 hover:opacity-80 cursor-pointer"
                          >
                            {cell.v}
                          </a>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            <span>{cell?.v ?? ''}</span>
                            {hasFormula && (
                              <span
                                title={`公式：=${cell.formula}`}
                                className="text-[0.75rem] px-0.5 rounded bg-canvas-warm border border-canvas-deep text-ink-soft"
                              >
                                fx
                              </span>
                            )}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ── 音视频只读流式预览组件（Range 拖动、preload=metadata、纯音频 WebM 适配、防假报错清理）──
export function MediaPreview({ path: filePath, name, kind, srcOverride = '', onOpenDefaultApp }) {
  const mediaRef = useRef(null);
  const disposedRef = useRef(false);
  const [retryKey, setRetryKey] = useState(0);
  const [mediaErr, setMediaErr] = useState(null);
  const [audioOnlyWebm, setAudioOnlyWebm] = useState(false);

  const ext = fileExtLower(name || filePath);
  const displayName = name || fileBaseName(filePath);
  const src = useMemo(() => srcOverride || buildRawFileUrl(filePath), [srcOverride, filePath]);
  const isAudio = kind === 'audio';
  const openDefault = onOpenDefaultApp || (() => defaultOpenInSystemApp(filePath));

  // 切换文件、重试或卸载时：先置 disposedRef 并清 onerror，再彻底停止并卸载媒体源（防 StrictMode/卸载假报错）
  useEffect(() => {
    disposedRef.current = false;
    setMediaErr(null);
    setAudioOnlyWebm(false);
    return () => {
      disposedRef.current = true;
      const el = mediaRef.current;
      if (el) {
        el.onerror = null;
        try { el.pause(); } catch {}
        try { el.removeAttribute('src'); } catch {}
        try { el.load(); } catch {}
      }
    };
  }, [src, retryKey]);

  const handleLoadedMetadata = useCallback((ev) => {
    if (disposedRef.current) return;
    const el = ev.currentTarget;
    if (!isAudio && ext === 'webm' && el.videoWidth === 0 && el.videoHeight === 0) {
      setAudioOnlyWebm(true);
    }
  }, [isAudio, ext]);

  const handleError = useCallback((ev) => {
    if (disposedRef.current) return;
    const el = ev.currentTarget;
    // 已移除 src 触发的清空事件绝不当作错误
    if (!el || !el.getAttribute('src')) return;
    const code = el.error?.code;
    setMediaErr(mediaErrorHint(code, ext));
  }, [ext]);

  if (mediaErr) {
    return (
      <ErrorFallbackCard
        filePath={filePath}
        fileName={displayName}
        title="无法播放该媒体文件"
        reason={mediaErr}
        onRetry={() => setRetryKey((k) => k + 1)}
        onOpenDefaultApp={openDefault}
      />
    );
  }

  return (
    <div
      data-testid="media-preview"
      className="flex-1 min-h-0 min-w-0 max-w-full overflow-y-auto overflow-x-hidden p-3 flex flex-col items-center justify-center gap-2.5 bg-canvas text-ink"
    >
      {audioOnlyWebm && (
        <div
          data-testid="audio-only-webm-badge"
          className="w-full max-w-full rounded-md border border-canvas-deep bg-canvas-warm px-3 py-2 flex items-center gap-2 text-[0.8125rem] text-ink font-body"
        >
          <Music size={14} className="text-accent shrink-0" />
          <span className="font-medium">纯音频 WebM 媒体</span>
        </div>
      )}

      {isAudio ? (
        <div className="w-full max-w-full min-w-0 rounded-lg border border-canvas-deep bg-canvas-warm p-3 space-y-2 overflow-x-auto">
          <div className="flex items-center gap-2 text-[0.8125rem] text-ink font-body min-w-0">
            <Music size={14} className="text-accent shrink-0" />
            <span className="truncate font-mono text-[0.75rem]" title={displayName}>{displayName}</span>
          </div>
          <audio
            key={`${src}-${retryKey}`}
            ref={mediaRef}
            src={src}
            controls
            preload="metadata"
            onError={handleError}
            className="w-full max-w-full min-w-0 block"
          />
        </div>
      ) : (
        <div className={`w-full max-w-full min-w-0 flex flex-col items-center ${audioOnlyWebm ? 'rounded-lg border border-canvas-deep bg-canvas-warm p-2.5 overflow-x-auto' : 'overflow-x-auto'}`}>
          {!audioOnlyWebm && (
            <div className="w-full flex items-center gap-1.5 mb-1.5 text-[0.75rem] text-ink-soft font-mono min-w-0">
              <Film size={12} className="shrink-0" />
              <span className="truncate" title={displayName}>{displayName}</span>
            </div>
          )}
          <video
            key={`${src}-${retryKey}`}
            ref={mediaRef}
            src={src}
            controls
            preload="metadata"
            onLoadedMetadata={handleLoadedMetadata}
            onError={handleError}
            className={
              audioOnlyWebm
                ? 'w-full max-w-full min-w-0 h-12 rounded block'
                : 'max-w-full max-h-[380px] w-full rounded border border-canvas-deep bg-black block'
            }
          />
        </div>
      )}
    </div>
  );
}

/** 统一分发入口（支持 .docx / .xlsx / 音频 / 视频，供 FileExplorerPanel 与 ArtifactsPanel 复用）。 */
export function OfficeMediaPreview({ path: filePath, name, kind: explicitKind, srcOverride = '', onOpenDefaultApp }) {
  const kind = explicitKind || officeMediaKind(name || filePath);
  if (kind === 'docx') {
    return <DocxPreview path={filePath} name={name} onOpenDefaultApp={onOpenDefaultApp} />;
  }
  if (kind === 'xlsx') {
    return <XlsxPreview path={filePath} name={name} onOpenDefaultApp={onOpenDefaultApp} />;
  }
  if (kind === 'audio' || kind === 'video') {
    return <MediaPreview path={filePath} name={name} kind={kind} srcOverride={srcOverride} onOpenDefaultApp={onOpenDefaultApp} />;
  }
  return (
    <ErrorFallbackCard
      filePath={filePath}
      fileName={name || fileBaseName(filePath)}
      title="暂不支持内置预览该文件类型"
      reason="仅支持离线预览 .docx、.xlsx 及常见音视频格式，请用系统默认应用打开。"
      onOpenDefaultApp={onOpenDefaultApp || (() => defaultOpenInSystemApp(filePath))}
    />
  );
}

export default OfficeMediaPreview;
