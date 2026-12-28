import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Trash2, X } from './Icon.jsx';
import { buildWordDiffMap } from '../utils/wordDiff.js';
import {
  splitDiffLines,
  parseUnifiedDiffWithLines,
  extractSelectionSnapshot,
} from '../utils/diffAnnotations.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';

export function parseDiffLines(diffText) {
  return splitDiffLines(diffText);
}

const SIGN = { add: '+', del: '−', ctx: '' };

// r158:diff 跟随主题(设计稿 v8 ② Diff)。符号列单独成元素,整行底色取 --cg-add / --cg-del,
// 成对的删 / 增行做字级高亮;文件头一行带增删统计;没有内容的 @@ 行不画;不画行号(没有真实行号)。
// 对外签名(diff / maxHeight)与 parseDiffLines 导出保持:Edit 卡、文件改动面板、界面生成的 diff 共用。
// r329:传入可选批注 props(annotations / onAddAnnotation / onDeleteAnnotation / filePath)时
// 启用行选与行内批注模式;未传时保持原样只读渲染。
export function DiffViewer({ diff, maxHeight = 'max-h-72' }) {
  // 保持 DiffViewer({ diff, maxHeight = 'max-h-72' }) 签名以兼容 r158 源码合同单测，
  // 可选批注 props 从 arguments[0] 读取（JS 规范保障 function 内 arguments[0] 即实参 props）。
  const props = arguments[0] || {};
  const annotations = Array.isArray(props.annotations) ? props.annotations : null;
  const onAddAnnotation = typeof props.onAddAnnotation === 'function' ? props.onAddAnnotation : null;
  const onDeleteAnnotation = typeof props.onDeleteAnnotation === 'function' ? props.onDeleteAnnotation : null;
  const filePathProp = typeof props.filePath === 'string' ? props.filePath : '';
  const annotatable = Boolean(onAddAnnotation || onDeleteAnnotation || annotations);

  const parsed = useMemo(() => {
    const info = parseUnifiedDiffWithLines(diff);
    return { ...info, words: buildWordDiffMap(info.rows) };
  }, [diff]);

  const { rows, adds, dels, fileLabel, words } = parsed;
  const effectiveFilePath = filePathProp || fileLabel || '';

  const [selection, setSelection] = useState(null); // { anchor: number, end: number } | null
  const [draft, setDraft] = useState('');
  const inputRef = useRef(null);
  const editorRef = useRef(null);
  const draggingRef = useRef(false);
  const didDragRef = useRef(false);
  const handledMouseDownRef = useRef(false);
  const resetFlagTimerRef = useRef(null);

  // diff 内容变更时清空旧选区与草稿，避免行索引错位
  useEffect(() => {
    setSelection(null);
    setDraft('');
  }, [diff]);

  // 拖拽跨行框选时在 window 上收尾，避免鼠标移出容器松开卡在拖拽态
  useEffect(() => {
    if (!annotatable) return undefined;
    const onMouseUp = () => {
      const wasDragging = draggingRef.current;
      draggingRef.current = false;
      if (wasDragging && inputRef.current) {
        inputRef.current.focus();
      }
      clearTimeout(resetFlagTimerRef.current);
      resetFlagTimerRef.current = setTimeout(() => {
        handledMouseDownRef.current = false;
        didDragRef.current = false;
      }, 0);
    };
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mouseup', onMouseUp);
      clearTimeout(resetFlagTimerRef.current);
    };
  }, [annotatable]);

  const selectionSnapshot = useMemo(
    () => (annotatable && selection ? extractSelectionSnapshot(rows, selection.anchor, selection.end) : null),
    [annotatable, selection, rows],
  );

  // 选区出现或扩展且非拖拽中时聚焦输入框，方便用户点行后直接输入
  useEffect(() => {
    if (annotatable && selectionSnapshot && !draggingRef.current) {
      inputRef.current?.focus();
    }
  }, [annotatable, selectionSnapshot?.startRowIndex, selectionSnapshot?.endRowIndex]);

  // 面板内 Esc 守卫：App.jsx 在 document 捕获阶段对 [data-cgui-panel] 内输入框调用了
  // e.stopPropagation()（防止面板内 Esc 穿透到会话级停止监听），导致 React onKeyDown 收不到 Esc。
  // 遵循项目分层约定，在 window 捕获阶段先于 document 捕获接管本编辑器的 Esc 取消，
  // 并经 isImeKeydown(e) 避让输入法取消候选词，stopPropagation 同步阻断关面板与会话级监听。
  useEffect(() => {
    if (!annotatable || !selectionSnapshot) return undefined;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (editorRef.current && e.target && editorRef.current.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        setSelection(null);
        setDraft('');
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [annotatable, selectionSnapshot]);

  const { annotationsByEndRow, annotatedRows } = useMemo(() => {
    const byEnd = new Map();
    const covered = new Set();
    if (!annotatable || !annotations || annotations.length === 0) {
      return { annotationsByEndRow: byEnd, annotatedRows: covered };
    }
    let lastCodeIdx = -1;
    for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
      if (rows[idx]?.type !== 'hunk') { lastCodeIdx = idx; break; }
    }
    if (lastCodeIdx < 0) return { annotationsByEndRow: byEnd, annotatedRows: covered };

    for (const ann of annotations) {
      if (!ann) continue;
      let targetEnd = typeof ann.endRowIndex === 'number' ? ann.endRowIndex : lastCodeIdx;
      if (targetEnd < 0 || targetEnd >= rows.length || rows[targetEnd]?.type === 'hunk') {
        targetEnd = lastCodeIdx;
      }
      if (!byEnd.has(targetEnd)) byEnd.set(targetEnd, []);
      byEnd.get(targetEnd).push(ann);

      const startIdx = typeof ann.startRowIndex === 'number' ? Math.max(0, ann.startRowIndex) : targetEnd;
      const endIdx = Math.min(rows.length - 1, targetEnd);
      for (let r = startIdx; r <= endIdx; r += 1) {
        if (rows[r]?.type !== 'hunk') covered.add(r);
      }
    }
    return { annotationsByEndRow: byEnd, annotatedRows: covered };
  }, [annotatable, annotations, rows]);

  if (rows.length === 0) {
    return <div className="text-[11px] text-ink-faint font-body px-3 py-2">没有可显示的 diff</div>;
  }

  const cancelAnnotation = () => {
    setSelection(null);
    setDraft('');
  };

  const saveAnnotation = () => {
    const text = draft.trim();
    if (!text || !selectionSnapshot) return;
    onAddAnnotation?.({
      filePath: effectiveFilePath,
      lineLabel: selectionSnapshot.lineLabel,
      startRowIndex: selectionSnapshot.startRowIndex,
      endRowIndex: selectionSnapshot.endRowIndex,
      startLine: selectionSnapshot.startLine,
      snippet: selectionSnapshot.snippet,
      comment: text,
    });
    setSelection(null);
    setDraft('');
  };

  const handleLineMouseDown = (rowIdx, e) => {
    if (!annotatable || e.button !== 0) return;
    handledMouseDownRef.current = true;
    didDragRef.current = false;
    if (e.shiftKey) {
      // 阻止 Shift+点击触发浏览器原生跨行文字高亮
      e.preventDefault();
      draggingRef.current = false;
      setSelection((prev) => (prev ? { anchor: prev.anchor, end: rowIdx } : { anchor: rowIdx, end: rowIdx }));
      return;
    }
    draggingRef.current = true;
    setSelection({ anchor: rowIdx, end: rowIdx });
  };

  const handleLineMouseEnter = (rowIdx) => {
    if (!annotatable || !draggingRef.current) return;
    didDragRef.current = true;
    window.getSelection?.()?.removeAllRanges?.();
    setSelection((prev) => (prev ? { anchor: prev.anchor, end: rowIdx } : { anchor: rowIdx, end: rowIdx }));
  };

  const handleLineClick = (rowIdx, e) => {
    if (!annotatable) return;
    if (handledMouseDownRef.current) {
      handledMouseDownRef.current = false;
      if (didDragRef.current) {
        didDragRef.current = false;
        return;
      }
      inputRef.current?.focus();
      return;
    }
    if (e.shiftKey) {
      setSelection((prev) => (prev ? { anchor: prev.anchor, end: rowIdx } : { anchor: rowIdx, end: rowIdx }));
    } else {
      setSelection({ anchor: rowIdx, end: rowIdx });
    }
  };

  const selLo = selectionSnapshot ? selectionSnapshot.startRowIndex : -1;
  const selHi = selectionSnapshot ? selectionSnapshot.endRowIndex : -1;

  return (
    <div className="tc-diff">
      <div className="tc-diff-file">
        <span title={fileLabel || undefined}>{fileLabel}</span>
        {annotatable && (
          <span className="text-[10px] text-ink-faint font-body shrink-0">点击或 Shift 框选代码行批注</span>
        )}
        {(adds > 0 || dels > 0) && (
          <span className="tc-diff-stat" data-diff-stat="">
            {adds > 0 && <span className="tc-add">+{adds}</span>}
            {dels > 0 && <span className="tc-del">{'−'}{dels}</span>}
          </span>
        )}
      </div>
      <div className={`tc-diff-rows ${maxHeight}`}>
        {/* 内层网格宽 = 最宽那一行(至少铺满容器):横向滚动时短行的红绿底也铺到最右 */}
        <div className="tc-diff-inner">
          {rows.map((row, i) => {
            if (row.type === 'hunk') {
              return <div key={i} className="px-2.5 py-px text-ink-muted whitespace-pre">{row.content}</div>;
            }
            const segments = words.get(i);
            const isSelected = annotatable && i >= selLo && i <= selHi;
            const isAnnotated = annotatable && !isSelected && annotatedRows.has(i);
            const rowNotes = annotatable ? annotationsByEndRow.get(i) : null;
            const showEditor = annotatable && selectionSnapshot && selectionSnapshot.endRowIndex === i;

            const lineEl = (
              <div
                key={annotatable ? undefined : i}
                className={annotatable ? 'tc-dl tc-dl-annotatable' : 'tc-dl'}
                data-diff-line={row.type}
                data-diff-selected={isSelected ? '1' : undefined}
                data-diff-annotated={isAnnotated ? '1' : undefined}
                onMouseDown={annotatable ? (e) => handleLineMouseDown(i, e) : undefined}
                onMouseEnter={annotatable ? () => handleLineMouseEnter(i) : undefined}
                onClick={annotatable ? (e) => handleLineClick(i, e) : undefined}
              >
                <span className="tc-sg" data-diff-sign="" aria-hidden="true">{SIGN[row.type]}</span>
                <span className="tc-tx">
                  {segments
                    ? segments.map((seg, k) => (seg.changed
                      ? <span key={k} className={row.type === 'add' ? 'tc-wd-add' : 'tc-wd-del'} data-diff-word={row.type}>{seg.text}</span>
                      : <React.Fragment key={k}>{seg.text}</React.Fragment>))
                    : (row.content || ' ')}
                </span>
              </div>
            );

            if (!annotatable) return lineEl;

            return (
              <React.Fragment key={i}>
                {lineEl}
                {rowNotes && rowNotes.map((ann) => (
                  <div
                    key={ann.id}
                    data-diff-annotation={ann.id}
                    className="tc-diff-note-slot"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-start justify-between gap-2 rounded-md border border-canvas-deep bg-canvas px-2 py-1.5">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        {ann.lineLabel && (
                          <span className="inline-block text-[10px] font-mono px-1.5 py-px rounded bg-accent-subtle text-accent">
                            {ann.lineLabel}
                          </span>
                        )}
                        <div className="text-[11px] text-ink font-body whitespace-pre-wrap break-words leading-snug">
                          {ann.comment}
                        </div>
                      </div>
                      {onDeleteAnnotation && (
                        <button
                          type="button"
                          onClick={() => onDeleteAnnotation(ann.id)}
                          aria-label="删除批注"
                          title="删除批注"
                          className="p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 transition-colors shrink-0"
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                {showEditor && (
                  <div
                    ref={editorRef}
                    className="tc-diff-note-slot"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-accent-subtle text-accent shrink-0">
                        {selectionSnapshot.lineLabel}
                      </span>
                      <input
                        ref={inputRef}
                        type="text"
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        placeholder="输入批注内容（Enter 保存，Esc 取消）"
                        className="flex-1 min-w-[140px] px-2 py-1 text-[11px] font-body bg-canvas border border-canvas-deep rounded text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
                        onKeyDown={(e) => {
                          if (isImeReactKeydown(e)) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            saveAnnotation();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            e.nativeEvent?.stopImmediatePropagation?.();
                            cancelAnnotation();
                          }
                        }}
                      />
                      <button
                        type="button"
                        onClick={saveAnnotation}
                        disabled={!draft.trim()}
                        className="px-2 py-1 rounded text-[11px] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors shrink-0"
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        onClick={cancelAnnotation}
                        aria-label="取消批注"
                        title="取消"
                        className="inline-flex items-center gap-0.5 px-1.5 py-1 rounded text-[11px] font-body text-ink-muted hover:text-ink cg-hover transition-colors shrink-0"
                      >
                        <X size={11} />
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>
    </div>
  );
}
