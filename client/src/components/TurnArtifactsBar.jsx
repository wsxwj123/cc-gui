// r349 M6: 回复末尾上方「本轮产物条」独立组件（与 12 文件折叠箭守卫隔离）。
// - 单产物：极简轻框单行「细线类型图标 + 产物名」，点击直达右侧「产物」面板预览；
// - 多产物（N >= 2）：默认单行折叠「已生成 N 个产物 >」，点击原地展开清单直达预览；
// - 已进 r343 内联媒体画廊的工作区 .svg / 媒体已在上游按 normalizeWorkspaceRelPath 去重不重复出现。
import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Code2, FileText, Film, Image, Layers } from './Icon.jsx';

function ArtifactKindIcon({ ext }) {
  const e = String(ext || '').toLowerCase();
  if (e === '.png' || e === '.jpg' || e === '.jpeg' || e === '.webp' || e === '.gif' || e === '.avif') {
    return <Image size={14} className="text-ink-muted shrink-0" />;
  }
  if (e === '.mp4' || e === '.webm') {
    return <Film size={14} className="text-ink-muted shrink-0" />;
  }
  if (e === '.html' || e === '.htm' || e === '.mmd' || e === '.mermaid' || e === '.svg') {
    return <Code2 size={14} className="text-ink-muted shrink-0" />;
  }
  return <FileText size={14} className="text-ink-muted shrink-0" />;
}

function openArtifactPreview(item, sessionId) {
  if (!item) return;
  const detail = {
    sessionId: sessionId || null,
    filePath: item.filePath || item.normPath || '',
    relPath: item.relPath || '',
    title: item.fileName || '',
    ts: Date.now(),
  };
  if (typeof window !== 'undefined') {
    window.__cguiPendingArtifactSelect = detail;
    window.dispatchEvent(new CustomEvent('cgui:open-panel', {
      detail: { id: 'artifacts', panel: 'artifacts', forceOpen: true },
    }));
    window.dispatchEvent(new CustomEvent('cgui:artifacts-select', { detail }));
  }
}

export function TurnArtifactsBar({ artifacts = [], sessionId = null }) {
  const [expanded, setExpanded] = useState(false);

  if (!Array.isArray(artifacts) || artifacts.length === 0) return null;

  // 单产物直达极简行
  if (artifacts.length === 1) {
    const item = artifacts[0];
    return (
      <div data-testid="turn-artifacts-bar" className="mt-2.5">
        <button
          type="button"
          data-testid="turn-artifact-item"
          onClick={() => openArtifactPreview(item, sessionId)}
          title={item.relPath || item.filePath}
          className="w-full flex items-center gap-2 px-3 py-1.5 rounded-[10px] border border-[var(--cgui-card-border)] bg-[var(--cgui-surface-elevated)] hover:bg-canvas-warm/80 transition-colors text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)]"
        >
          <ArtifactKindIcon ext={item.ext} />
          <span className="text-[length:var(--fs-prose)] leading-[var(--lh-ui)] font-body font-medium text-ink truncate">
            {item.fileName}
          </span>
          {item.dirPath && (
            <span className="text-[length:var(--fs-meta)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate flex-1 min-w-0">
              {item.dirPath}
            </span>
          )}
          <ChevronRight size={14} className="text-ink-faint shrink-0 ml-auto" />
        </button>
      </div>
    );
  }

  // 多产物（N >= 2）：默认折叠单行「已生成 N 个产物」，点击原地展开清单
  return (
    <div
      data-testid="turn-artifacts-bar"
      className="mt-2.5 rounded-[10px] border border-[var(--cgui-card-border)] bg-[var(--cgui-surface-elevated)] overflow-hidden"
    >
      <button
        type="button"
        data-testid="turn-artifacts-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-canvas-warm/70 transition-colors text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)]"
      >
        <Layers size={14} className="text-[var(--cgui-brand)] shrink-0" />
        <span className="text-[length:var(--fs-prose)] leading-[var(--lh-ui)] font-body font-medium text-ink">
          已生成 {artifacts.length} 个产物
        </span>
        {expanded
          ? <ChevronDown size={14} className="text-ink-faint shrink-0 ml-auto" />
          : <ChevronRight size={14} className="text-ink-faint shrink-0 ml-auto" />}
      </button>
      {expanded && (
        <div className="border-t border-canvas-deep/50 divide-y divide-canvas-deep/40 max-h-56 overflow-y-auto">
          {artifacts.map((item) => (
            <button
              key={item.key}
              type="button"
              data-testid="turn-artifact-item"
              onClick={() => openArtifactPreview(item, sessionId)}
              title={item.relPath || item.filePath}
              className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-canvas-warm/70 transition-colors text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)]"
            >
              <ArtifactKindIcon ext={item.ext} />
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink truncate shrink-0 max-w-[55%]">
                {item.fileName}
              </span>
              {item.dirPath && (
                <span className="text-[length:var(--fs-meta)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate flex-1 min-w-0">
                  {item.dirPath}
                </span>
              )}
              <ChevronRight size={14} className="text-ink-faint shrink-0 ml-auto" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
