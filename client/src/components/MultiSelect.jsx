// 通用批量多选删除。提炼自文件浏览器已验证的范式(FileExplorerPanel selMode/selected/batchDelete):
//   进入多选模式 → 列表项出现勾选框 → 「删除所选(N)」→ confirmDialog 危险确认 → 并发调各自单删端点。
// 后端零改动:各面板传入自己的 deleteOne(id)=>Promise(纯后端调用、失败 throw),删完由调用方统一刷新一次。
import { useState, useCallback, useRef } from 'react';
import { CheckSquare, Square } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { toggleVisibleSelection, countHiddenSelected } from '../utils/multiSelect.js';

export function useMultiSelect() {
  const [selMode, setSelMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false); // 批量删除进行中:防二次点击重复触发
  const busyRef = useRef(false); // 同步重入锁:堵住 confirmDialog 挂载前的微任务窗口双击
  const toggle = useCallback((id) => {
    setSelected((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }, []);
  // 全选/清空:整组替换选中集(BatchBar 的「全选」按钮用,调用方传当前可见列表的 ids)。
  const setAll = useCallback((ids) => setSelected(new Set(ids)), []);
  const enter = useCallback(() => setSelMode(true), []);
  const clearAndExit = useCallback(() => { setSelMode(false); setSelected(new Set()); }, []);
  const exit = useCallback(() => {
    if (busyRef.current) return;
    clearAndExit();
  }, [clearAndExit]);
  // deleteOne(id)=>Promise 必须是纯后端调用、失败时 throw;删完统一由调用方刷新列表。
  // 返回 { total, ok, failed:[{id,error}] } 供调用方提示,取消/空选返回 null。
  // sequential:true → 逐个 await(不并发)。用于删除会改写【共享文件】的场景:记忆删除各自
  // read-modify-write 同一个 MEMORY.md 索引,并发会 lost-update 留悬空索引行,必须串行。
  const runDelete = useCallback(async (deleteOne, { noun = '项', nameOf, sequential = false } = {}) => {
    if (busyRef.current || selected.size === 0) return null;
    const ids = [...selected];
    busyRef.current = true;
    try {
      const labels = ids.map((id) => (nameOf ? nameOf(id) : id));
      const preview = labels.slice(0, 8).join('\n') + (labels.length > 8 ? `\n…等共 ${labels.length} 个` : '');
      if (!(await confirmDialog(`删除所选 ${ids.length} ${noun}?\n\n${preview}\n\n删除后不可恢复。`, { danger: true, confirmText: '删除' }))) {
        return null;
      }
      setBusy(true);
      let results;
      if (sequential) {
        results = [];
        for (const id of ids) {
          try { await deleteOne(id); results.push({ status: 'fulfilled' }); }
          catch (e) { results.push({ status: 'rejected', reason: e }); }
        }
      } else {
        results = await Promise.allSettled(ids.map((id) => deleteOne(id)));
      }
      const failed = results
        .map((r, i) => ({ r, id: ids[i] }))
        .filter((x) => x.r.status === 'rejected')
        .map((x) => ({ id: x.id, error: String(x.r.reason?.message || x.r.reason || '失败') }));
      clearAndExit();
      return { total: ids.length, ok: ids.length - failed.length, failed };
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  }, [selected, clearAndExit]);
  return { selMode, selected, busy, count: selected.size, toggle, setAll, enter, exit, runDelete };
}

// 多选模式触发按钮(放面板工具栏)。
export function SelModeToggle({ selMode, onToggle, size = 13, className = '' }) {
  return (
    <button onClick={onToggle} title={selMode ? '退出多选' : '多选(批量删除)'}
      className={`p-1 rounded ${selMode ? 'text-accent bg-accent/10' : 'text-ink-faint hover:text-ink'} ${className}`}>
      <CheckSquare size={size} />
    </button>
  );
}

// 多选工具条:「已选 N · 全选 / 删除所选 / 取消」。放列表顶部。
// allIds(可选):当前可见列表全部可选 id → 显示「全选」;已全选时变「取消全选」。
// 已全选判定用逐项包含而非数量比较:选中集可能残留已切走的过滤视图或折叠工作区里的 id,
// 点击全选/取消全选对当前可见列表做并集/差集,并在计数旁提示隐藏已选条数。
export function BatchBar({
  count,
  busy,
  onDelete,
  onExit,
  noun = '项',
  allIds,
  onSetAll,
  selectedSet,
  onArchive = null,
  archiveLabel = '归档所选',
  archiveDisabled = false,
  deleteDisabled = false,
  busyLabel = '删除中…',
  busyTarget = 'delete',
}) {
  const hasVisibleList = Array.isArray(allIds);
  const visibleIds = hasVisibleList ? allIds : [];
  const allSelected = visibleIds.length > 0 &&
    (selectedSet ? visibleIds.every((id) => selectedSet.has(id)) : count >= visibleIds.length);
  const hiddenCount = hasVisibleList && selectedSet ? countHiddenSelected(selectedSet, visibleIds) : 0;
  const onToggleAll = () => {
    if (!onSetAll) return;
    if (selectedSet) onSetAll(toggleVisibleSelection(selectedSet, visibleIds));
    else onSetAll(allSelected ? [] : visibleIds);
  };
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 bg-canvas-warm border-b border-canvas-deep shrink-0">
      <span className="text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink flex-1 min-w-[110px]">
        {hiddenCount > 0 ? `已选 ${count} ${noun}（含 ${hiddenCount} 隐藏）` : `已选 ${count} ${noun}(点条目勾选)`}
      </span>
      {visibleIds.length > 0 && onSetAll && (
        <button type="button" onClick={onToggleAll} disabled={busy}
          className="text-[length:var(--fs-meta)] leading-[1.2] px-2 py-0.5 rounded border border-canvas-deep text-ink-muted hover:bg-canvas-deep disabled:opacity-40 shrink-0 whitespace-nowrap">
          {allSelected ? '取消全选' : `全选(${visibleIds.length})`}
        </button>
      )}
      {typeof onArchive === 'function' && (
        <button
          type="button"
          data-testid="sidebar-batch-archive-btn"
          onClick={onArchive}
          disabled={!count || busy || archiveDisabled}
          className="text-[length:var(--fs-meta)] leading-[1.2] px-2 py-0.5 rounded border border-accent/40 bg-accent/10 text-accent hover:bg-accent/20 disabled:opacity-40 disabled:cursor-not-allowed shrink-0 whitespace-nowrap"
        >
          {busy && busyTarget === 'archive' ? busyLabel : archiveLabel}
        </button>
      )}
      <button
        type="button"
        data-testid="sidebar-batch-delete-btn"
        onClick={onDelete}
        disabled={!count || busy || deleteDisabled}
        className="text-[length:var(--fs-meta)] leading-[1.2] px-2 py-0.5 rounded bg-red-600 text-white disabled:opacity-40 disabled:cursor-not-allowed hover:bg-red-700 shrink-0 whitespace-nowrap"
      >
        {busy && busyTarget !== 'archive' ? busyLabel : '删除所选'}
      </button>
      <button type="button" onClick={onExit} disabled={busy}
        className="text-[length:var(--fs-meta)] leading-[1.2] px-2 py-0.5 rounded border border-canvas-deep text-ink-muted hover:bg-canvas-deep disabled:opacity-40 shrink-0 whitespace-nowrap">取消</button>
    </div>
  );
}

// 列表项勾选框(selMode 下显示在项目左侧)。
// decorative:true 时渲染纯展示 span(用于外层已是 div[role="button"] 的列表行,避免嵌套 button 违反 ARIA/Tab 双停)。
export function SelCheckbox({ checked, onClick, size = 14, className = '', decorative = false }) {
  const cls = `shrink-0 ${checked ? 'text-accent' : 'text-ink-faint hover:text-ink-muted'} ${className}`;
  if (decorative) {
    return (
      <span aria-hidden="true" className={`inline-flex items-center ${cls}`}>
        {checked ? <CheckSquare size={size} /> : <Square size={size} />}
      </span>
    );
  }
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); onClick?.(); }} className={cls}>
      {checked ? <CheckSquare size={size} /> : <Square size={size} />}
    </button>
  );
}
