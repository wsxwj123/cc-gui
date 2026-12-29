import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Trash2, X } from './Icon.jsx';
import { buildWordDiffMap } from '../utils/wordDiff.js';
import {
  splitDiffLines,
  parseUnifiedDiffWithLines,
  extractSelectionSnapshot,
  MAX_ANNOTATION_COMMENT_LEN,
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
// 启用行选与行内批注模式;未传 onAddAnnotation 且无已有批注时走零额外开销的纯只读路径。
export function DiffViewer({ diff, maxHeight = 'max-h-72', annotations = null, onAddAnnotation = null, onDeleteAnnotation = null, filePath = '' }) {
  const noteList = Array.isArray(annotations) ? annotations : null;
  const canSelect = typeof onAddAnnotation === 'function';
  const canDelete = typeof onDeleteAnnotation === 'function';
  const hasNotes = Boolean(noteList && noteList.length > 0);
  const showAnnotationLayer = canSelect || hasNotes;

  const parsed = useMemo(() => {
    const info = parseUnifiedDiffWithLines(diff);
    return { ...info, words: buildWordDiffMap(info.rows) };
  }, [diff]);

  const { rows, adds, dels, fileLabel, words } = parsed;
  const effectiveFilePath = (typeof filePath === 'string' && filePath) ? filePath : (fileLabel || '');

  const [selection, setSelection] = useState(null); // { anchor: number, end: number } | null
  const [isDragging, setIsDragging] = useState(false);
  const [draft, setDraft] = useState('');
  const diffRootRef = useRef(null);
  const inputRef = useRef(null);
  const editorRef = useRef(null);
  const draggingRef = useRef(false);
  const didDragRef = useRef(false);
  const handledMouseDownRef = useRef(false);
  const resetFlagTimerRef = useRef(null);

  // diff 内容变更时彻底重置选区、草稿与拖拽状态，避免行索引错位或拖拽态残留
  useEffect(() => {
    setSelection(null);
    setIsDragging(false);
    setDraft('');
    draggingRef.current = false;
    didDragRef.current = false;
    handledMouseDownRef.current = false;
    clearTimeout(resetFlagTimerRef.current);
  }, [diff]);

  // 检测单行内是否有用户横向划选复制的浏览器原生文字选区（限定在本 Diff 容器内）
  const hasNativeSelectionInsideDiff = () => {
    const sel = window.getSelection?.();
    if (!sel || !sel.toString().trim()) return false;
    const root = diffRootRef.current;
    if (!root) return true;
    return Boolean(sel.anchorNode && root.contains(sel.anchorNode));
  };

  // 仅交互选择模式挂载拖拽收尾监听（含 window blur 失焦兜底），只读模式零监听开销：
  // 拖拽进行中仅高亮行、延迟到 mouseup 完成选区后再渲染编辑器，消除向下拖拽时插入编辑器导致的跳动；
  // 若用户仅在单行内横向划选了文字准备复制，不抢焦、不强行打开编辑器。
  useEffect(() => {
    if (!canSelect) return undefined;
    const stopDrag = () => {
      const wasDragging = draggingRef.current;
      const crossedLines = didDragRef.current;
      draggingRef.current = false;
      setIsDragging(false);
      if (wasDragging && !crossedLines && hasNativeSelectionInsideDiff()) {
        setSelection(null);
      }
      clearTimeout(resetFlagTimerRef.current);
      resetFlagTimerRef.current = setTimeout(() => {
        handledMouseDownRef.current = false;
        didDragRef.current = false;
      }, 0);
    };
    window.addEventListener('mouseup', stopDrag);
    window.addEventListener('blur', stopDrag);
    return () => {
      window.removeEventListener('mouseup', stopDrag);
      window.removeEventListener('blur', stopDrag);
      clearTimeout(resetFlagTimerRef.current);
    };
  }, [canSelect]);

  const selectionSnapshot = useMemo(
    () => (canSelect && selection ? extractSelectionSnapshot(rows, selection.anchor, selection.end) : null),
    [canSelect, selection, rows],
  );

  const hasActiveEditor = canSelect && !isDragging && Boolean(selectionSnapshot);

  // 编辑器完成展示（非拖拽中）或选区更新时聚焦输入框，方便用户点行/松手后直接输入
  useEffect(() => {
    if (hasActiveEditor) {
      inputRef.current?.focus();
    }
  }, [hasActiveEditor, selectionSnapshot?.startRowIndex, selectionSnapshot?.endRowIndex]);

  // 面板内 Esc 守卫：App.jsx 在 document 捕获阶段对 [data-cgui-panel] 内输入框调用了
  // e.stopPropagation()（防止面板内 Esc 穿透到会话级停止监听），导致 React onKeyDown 收不到 Esc。
  // 遵循项目分层约定，在 window 捕获阶段先于 document 捕获接管本编辑器的 Esc 取消，
  // 并经 isImeKeydown(e) 避让输入法取消候选词，stopPropagation 同步阻断关面板与会话级监听。
  // 依赖收窄为 hasActiveEditor（布尔），避免扩选时反复卸载重挂监听。
  useEffect(() => {
    if (!hasActiveEditor) return undefined;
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
  }, [hasActiveEditor]);

  const { annotationsByEndRow, annotatedRows } = useMemo(() => {
    const byEnd = new Map();
    const covered = new Set();
    if (!hasNotes) {
      return { annotationsByEndRow: byEnd, annotatedRows: covered };
    }
    let lastCodeIdx = -1;
    for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
      if (rows[idx]?.type !== 'hunk') { lastCodeIdx = idx; break; }
    }
    if (lastCodeIdx < 0) return { annotationsByEndRow: byEnd, annotatedRows: covered };

    for (const ann of noteList) {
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
  }, [hasNotes, noteList, rows]);

  if (rows.length === 0) {
    return <div className="text-[0.75rem] text-ink-faint font-body px-3 py-2">没有可显示的 diff</div>;
  }

  const cancelAnnotation = () => {
    setSelection(null);
    setIsDragging(false);
    setDraft('');
  };

  const saveAnnotation = () => {
    const text = draft.trim();
    if (!text || !selectionSnapshot || !canSelect) return;
    onAddAnnotation({
      filePath: effectiveFilePath,
      lineLabel: selectionSnapshot.lineLabel,
      startRowIndex: selectionSnapshot.startRowIndex,
      endRowIndex: selectionSnapshot.endRowIndex,
      startLine: selectionSnapshot.startLine,
      snippet: selectionSnapshot.snippet,
      comment: text.slice(0, MAX_ANNOTATION_COMMENT_LEN),
    });
    setSelection(null);
    setDraft('');
  };

  const handleLineMouseDown = (rowIdx, e) => {
    if (e.button !== 0) return;
    handledMouseDownRef.current = true;
    didDragRef.current = false;
    if (e.shiftKey) {
      // Shift+点击立即扩展选区并保持编辑器显示，同时阻止浏览器原生跨行文字高亮
      e.preventDefault();
      draggingRef.current = false;
      setIsDragging(false);
      setSelection((prev) => (prev ? { anchor: prev.anchor, end: rowIdx } : { anchor: rowIdx, end: rowIdx }));
      return;
    }
    draggingRef.current = true;
    setIsDragging(true);
    setSelection({ anchor: rowIdx, end: rowIdx });
  };

  const handleLineMouseEnter = (rowIdx) => {
    if (!draggingRef.current) return;
    didDragRef.current = true;
    window.getSelection?.()?.removeAllRanges?.();
    setSelection((prev) => (prev ? { anchor: prev.anchor, end: rowIdx } : { anchor: rowIdx, end: rowIdx }));
  };

  const handleLineClick = (rowIdx, e) => {
    if (handledMouseDownRef.current) {
      handledMouseDownRef.current = false;
      if (didDragRef.current) {
        didDragRef.current = false;
      }
      return;
    }
    // 兼容未触发 mousedown 的合成 click 事件
    if (!e.shiftKey && hasNativeSelectionInsideDiff()) return;
    setIsDragging(false);
    if (e.shiftKey) {
      setSelection((prev) => (prev ? { anchor: prev.anchor, end: rowIdx } : { anchor: rowIdx, end: rowIdx }));
    } else {
      setSelection({ anchor: rowIdx, end: rowIdx });
    }
  };

  const selLo = selectionSnapshot ? selectionSnapshot.startRowIndex : -1;
  const selHi = selectionSnapshot ? selectionSnapshot.endRowIndex : -1;

  return (
    <div ref={diffRootRef} className="tc-diff">
      <div className="tc-diff-file">
        <span title={fileLabel || undefined}>{fileLabel}</span>
        {(adds > 0 || dels > 0) && (
          <span className="tc-diff-stat" data-diff-stat="">
            {adds > 0 && <span className="tc-add">+{adds}</span>}
            {dels > 0 && <span className="tc-del">{'−'}{dels}</span>}
          </span>
        )}
      </div>
      {canSelect && (
        <div className="px-2.5 py-0.5 text-[0.75rem] text-ink-faint font-body border-b border-canvas-deep/60 bg-canvas-warm/40 truncate">
          点击或 Shift / 拖拽框选代码行添加批注
        </div>
      )}
      <div className={`tc-diff-rows ${maxHeight}`}>
        {/* 内层网格宽 = 最宽那一行(至少铺满容器):横向滚动时短行的红绿底也铺到最右 */}
        <div className="tc-diff-inner">
          {rows.map((row, i) => {
            if (row.type === 'hunk') {
              return <div key={i} className="px-2.5 py-px text-ink-muted whitespace-pre">{row.content}</div>;
            }
            const segments = words.get(i);
            const codeBody = (
              <>
                <span className="tc-sg" data-diff-sign="" aria-hidden="true">{SIGN[row.type]}</span>
                <span className="tc-tx">
                  {segments
                    ? segments.map((seg, k) => (seg.changed
                      ? <span key={k} className={row.type === 'add' ? 'tc-wd-add' : 'tc-wd-del'} data-diff-word={row.type}>{seg.text}</span>
                      : <React.Fragment key={k}>{seg.text}</React.Fragment>))
                    : (row.content || ' ')}
                </span>
              </>
            );

            // 非批注只读模式：零额外事件闭包、零多余属性、原样渲染
            if (!showAnnotationLayer) {
              return (
                <div key={i} className="tc-dl" data-diff-line={row.type}>
                  {codeBody}
                </div>
              );
            }

            const isSelected = canSelect && i >= selLo && i <= selHi;
            const isAnnotated = !isSelected && annotatedRows.has(i);
            const rowNotes = annotationsByEndRow.get(i);
            const showEditor = hasActiveEditor && selectionSnapshot.endRowIndex === i;
            const displayLineNum = row.newLine ?? row.oldLine ?? row.hunkLineIndex ?? row.codeIndex;

            const annotatableGutter = canSelect ? (
              <span className="inline-flex items-center gap-1 pl-1 pr-1.5 select-none shrink-0 border-r border-canvas-deep/50">
                <span className="w-[22px] h-[20px] inline-flex items-center justify-center shrink-0">
                  <button
                    type="button"
                    data-testid="code-line-comment-btn"
                    aria-label="添加评论"
                    title="添加该行评论"
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      if (e.shiftKey) e.preventDefault();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsDragging(false);
                      if (e.shiftKey) {
                        setSelection((prev) => (prev ? { anchor: prev.anchor, end: i } : { anchor: i, end: i }));
                      } else {
                        setSelection({ anchor: i, end: i });
                      }
                    }}
                    className={`w-5 h-5 rounded-full inline-flex items-center justify-center bg-accent text-on-accent shadow-xs hover:brightness-110 transition-all shrink-0 ${
                      isSelected
                        ? 'opacity-100'
                        : 'opacity-0 max-md:opacity-85 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100'
                    }`}
                  >
                    <Plus size={12} strokeWidth={2.5} />
                  </button>
                </span>
                <span
                  data-testid="code-line-number"
                  className="min-w-[3ch] text-right font-mono text-[0.72rem] text-ink-faint tabular-nums shrink-0"
                >
                  {displayLineNum ?? ''}
                </span>
              </span>
            ) : null;

            const lineEl = canSelect ? (
              <div
                className="group tc-dl tc-dl-annotatable"
                data-comment-line={displayLineNum != null ? String(displayLineNum) : undefined}
                data-diff-line={row.type}
                data-diff-selected={isSelected ? '1' : undefined}
                data-diff-annotated={isAnnotated ? '1' : undefined}
                onMouseDown={(e) => handleLineMouseDown(i, e)}
                onMouseEnter={() => handleLineMouseEnter(i)}
                onClick={(e) => handleLineClick(i, e)}
              >
                {annotatableGutter}
                {codeBody}
              </div>
            ) : (
              <div
                className="tc-dl"
                data-diff-line={row.type}
                data-diff-annotated={isAnnotated ? '1' : undefined}
              >
                {codeBody}
              </div>
            );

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
                          <span className="inline-block text-[0.75rem] font-mono px-1.5 py-px rounded bg-accent-subtle text-accent">
                            {ann.lineLabel}
                          </span>
                        )}
                        <div className="text-[0.75rem] text-ink font-body whitespace-pre-wrap break-words leading-snug">
                          {ann.comment}
                        </div>
                      </div>
                      {canDelete && (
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
                      <span className="text-[0.75rem] font-mono px-1.5 py-0.5 rounded bg-accent-subtle text-accent shrink-0">
                        {selectionSnapshot.lineLabel}
                      </span>
                      <input
                        ref={inputRef}
                        data-testid="inline-comment-input"
                        type="text"
                        maxLength={MAX_ANNOTATION_COMMENT_LEN}
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        placeholder="输入批注内容（Enter 保存，Esc 取消）"
                        className="flex-1 min-w-[140px] px-2 py-1 text-[0.75rem] font-body bg-canvas border border-canvas-deep rounded text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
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
                        data-testid="inline-comment-submit-btn"
                        onClick={saveAnnotation}
                        disabled={!draft.trim()}
                        className="px-2.5 py-1 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
                      >
                        添加评论
                      </button>
                      <button
                        type="button"
                        onClick={cancelAnnotation}
                        aria-label="取消批注"
                        title="取消"
                        className="inline-flex items-center gap-0.5 px-1.5 py-1 rounded text-[0.75rem] font-body text-ink-muted hover:text-ink cg-hover transition-colors shrink-0 whitespace-nowrap"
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
