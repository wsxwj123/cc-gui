// r349 M6: 回复末尾下方「本轮更改文件审查条」独立组件（与 12 文件折叠箭守卫隔离）。
// - 默认折叠单行：左侧「已更改 N 个文件  +X -Y  >」，右侧固定独立轻框按钮「审查」；
// - 点击「审查」打开右侧「审查」面板并默认定位展开本轮首文件 Diff；
// - 展开态列表容器限高 max-h-60 overflow-y-auto，每行含 FileLinkBadge + 文件名 + 浅灰路径 + 绿+X 红-Y；
// - 点击任意文件行精准定位展开对应文件 Diff。
import React, { useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff } from './Icon.jsx';
import { FileLinkBadge } from './ChatLinkPopover.jsx';
import { fileLinkIconSpec } from '../utils/chatLinks.js';

function openFileChangesReview(targetFile, sessionId) {
  const detail = {
    sessionId: sessionId || null,
    filePath: targetFile?.filePath || targetFile?.normPath || '',
    relPath: targetFile?.relPath || '',
    fileName: targetFile?.fileName || '',
    ts: Date.now(),
  };
  if (typeof window !== 'undefined') {
    window.__cguiPendingChangesFocus = detail;
    window.dispatchEvent(new CustomEvent('cgui:open-panel', {
      detail: { id: 'changes', panel: 'changes', forceOpen: true },
    }));
    window.dispatchEvent(new CustomEvent('cgui:changes-focus', { detail }));
  }
}

export function TurnChangedFilesCard({ files = [], sessionId = null }) {
  const [expanded, setExpanded] = useState(false);

  if (!Array.isArray(files) || files.length === 0) return null;

  const totalAdd = files.reduce((sum, f) => sum + (f.additions || 0), 0);
  const totalDel = files.reduce((sum, f) => sum + (f.deletions || 0), 0);
  const hideTotalStats = totalAdd === 0 && totalDel === 0 && files.some((f) => f?.statsTruncated === true);
  const firstFile = files[0];

  return (
    <div
      data-testid="turn-changed-files-bar"
      className="mt-2 rounded-[10px] border border-[var(--cgui-card-border)] bg-[var(--cgui-surface-elevated)] overflow-hidden"
    >
      <div className="flex items-center gap-2 px-3 py-1.5 min-h-[40px]">
        <button
          type="button"
          data-testid="turn-changed-files-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex-1 min-w-0 min-h-[32px] flex items-center gap-2 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] hover:opacity-85 transition-opacity"
        >
          <span className="text-[length:var(--fs-prose)] leading-[var(--lh-ui)] font-body font-medium text-ink whitespace-nowrap">
            已更改 {files.length} 个文件
          </span>
          {!hideTotalStats && (
            <span className="inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-mono tabular-nums shrink-0">
              <span className="text-emerald-600 dark:text-emerald-400">+{totalAdd}</span>
              <span className="text-red-500 dark:text-red-400">-{totalDel}</span>
            </span>
          )}
          {expanded
            ? <ChevronDown size={15} className="text-ink-faint shrink-0" />
            : <ChevronRight size={15} className="text-ink-faint shrink-0" />}
        </button>

        <button
          type="button"
          data-testid="turn-changed-files-review-btn"
          onClick={() => openFileChangesReview(firstFile, sessionId)}
          className="shrink-0 h-8 px-3 rounded-[8px] border border-canvas-deep bg-canvas-warm/70 hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[1.2] font-body font-medium text-ink-soft hover:text-ink transition-colors inline-flex items-center gap-1.5"
          title="打开右侧审查面板查看本轮更改 Diff"
        >
          <FileDiff size={16} className="shrink-0" />
          <span>审查</span>
        </button>
      </div>

      {expanded && (
        <div className="border-t border-canvas-deep/50 divide-y divide-canvas-deep/40 max-h-60 overflow-y-auto">
          {files.map((f) => {
            const spec = fileLinkIconSpec(f.filePath || f.relPath || f.fileName);
            return (
              <button
                key={f.key}
                type="button"
                data-testid="turn-changed-file-row"
                onClick={() => openFileChangesReview(f, sessionId)}
                title={f.relPath || f.filePath}
                className="w-full flex items-center gap-2 px-3 py-2 hover:bg-canvas-warm/70 transition-colors text-left"
              >
                <span className="shrink-0 inline-flex items-center">
                  <FileLinkBadge spec={spec} />
                </span>
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink truncate shrink-0 max-w-[45%]">
                  {f.fileName}
                </span>
                {f.dirPath && (
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate flex-1 min-w-0">
                    {f.dirPath}
                  </span>
                )}
                {!(f?.statsTruncated === true && (f.additions || 0) === 0 && (f.deletions || 0) === 0) && (
                  <span className="ml-auto inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-mono tabular-nums shrink-0">
                    <span className="text-emerald-600 dark:text-emerald-400">+{f.additions}</span>
                    <span className="text-red-500 dark:text-red-400">-{f.deletions}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
