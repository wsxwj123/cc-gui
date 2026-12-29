import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  BookText,
  Bot,
  Clock,
  Cpu,
  FileDiff,
  FolderTree,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Layers,
  Lock,
  Maximize2,
  Minimize2,
  Package,
  Settings,
  Sparkles,
  Terminal,
  Unlock,
  Wrench,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import {
  PANEL_META,
  isProjectScopedPanel,
  canExpandPanelToMain,
} from '../utils/layoutBudget.js';

const PANEL_ICONS = Object.freeze({
  files: FolderTree,
  term: Terminal,
  changes: FileDiff,
  monitor: Activity,
  agents: Bot,
  usage: BarChart3,
  processes: Cpu,
  mcp: Wrench,
  skills: Sparkles,
  memory: BookText,
  image: ImageIcon,
  market: Package,
  automations: Clock,
  artifacts: Layers,
  browser: Globe,
  settings: Settings,
});

function basenameOfPath(p) {
  if (!p || typeof p !== 'string') return '';
  const cleaned = p.replace(/[/\\]+$/, '');
  if (!cleaned) return p;
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

function normalizePathKey(p) {
  if (!p || typeof p !== 'string') return '';
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function sameProjectRef(a, b) {
  if (!a || !b) return false;
  if (a.hash && b.hash && a.hash === b.hash) return true;
  if (a.path && b.path && normalizePathKey(a.path) === normalizePathKey(b.path)) return true;
  return false;
}

function matchProjectFromList(projects, hash, path) {
  if (!Array.isArray(projects) || projects.length === 0) return null;
  if (hash) {
    const byHash = projects.find((p) => p && p.hash === hash);
    if (byHash) return byHash;
  }
  if (path) {
    const target = normalizePathKey(path);
    const byPath = projects.find((p) => p && p.path && normalizePathKey(p.path) === target);
    if (byPath) return byPath;
  }
  return null;
}

const DEFAULT_SCOPE_VALUE = Object.freeze({
  isLocked: false,
  lockedScope: null,
  followProject: null,
  effectiveProject: null,
  effectiveSession: null,
  effectiveBranch: null,
  canLock: false,
  toggleLock: () => {},
  clearLock: () => {},
});

const PanelScopeContext = createContext(DEFAULT_SCOPE_VALUE);

// r339: 只读模块快照，供聊天正文链接点击侧无视右侧面板折叠/切换状态精准判定锁定冲突。
let latestLockedPanelScope = null;
export function getLockedPanelScope() {
  return latestLockedPanelScope;
}

/**
 * r275 右侧面板作用域上下文：
 * - 纯内存态锁定 { projectHash, projectPath }（绝不持久化，刷新自动恢复跟随）；
 * - 仅锁项目不锁分支，分支名按当前生效项目实时派生；
 * - 关闭右侧面板自动清空锁定；切换项目级面板或短暂查看全局面板保持锁定；
 * - 锁定项目从工作区移除或被隐藏时自动回退跟随活动会话。
 */
export function PanelScopeProvider({ rightPanel, children }) {
  const projects = useStore((s) => s.projects);
  const selectedProject = useStore((s) => s.selectedProject);
  const paneSessions = useStore((s) => s.paneSessions);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const selectedSession = useStore((s) => s.selectedSession);
  const hiddenProjects = useStore((s) => s.hiddenProjects);
  const sessionsByProject = useStore((s) => s.sessionsByProject);

  // 纯内存态锁定：仅存 { projectHash, projectPath }
  const [lockedScope, setLockedScope] = useState(null);
  const [branchState, setBranchState] = useState({ pathKey: '', branch: null });

  // 同步只读模块快照（卸载清空）
  latestLockedPanelScope = lockedScope;
  useEffect(() => {
    latestLockedPanelScope = lockedScope;
  }, [lockedScope]);
  useEffect(() => () => {
    latestLockedPanelScope = null;
  }, []);

  // 关闭右侧面板时清空锁定
  useEffect(() => {
    if (!rightPanel) {
      setLockedScope(null);
    }
  }, [rightPanel]);

  const activeSession = useMemo(() => {
    return (paneSessions && paneSessions[activeTabIndex || 0]) || selectedSession || null;
  }, [paneSessions, activeTabIndex, selectedSession]);

  const followProject = useMemo(() => {
    if (activeSession?.projectHash || activeSession?.projectPath) {
      const matched = matchProjectFromList(projects, activeSession.projectHash, activeSession.projectPath);
      if (matched) return matched;
      return {
        hash: activeSession.projectHash || null,
        path: activeSession.projectPath || '',
        name: basenameOfPath(activeSession.projectPath || ''),
      };
    }
    if (selectedProject) {
      const matched = matchProjectFromList(projects, selectedProject.hash, selectedProject.path);
      return matched || selectedProject;
    }
    return null;
  }, [activeSession, projects, selectedProject]);

  // 锁定项目被隐藏或从工作区移除时自动回退跟随活动会话
  useEffect(() => {
    if (!lockedScope) return;
    if (Array.isArray(hiddenProjects) && lockedScope.projectHash && hiddenProjects.includes(lockedScope.projectHash)) {
      setLockedScope(null);
      return;
    }
    if (Array.isArray(projects) && projects.length > 0) {
      const inProjects = Boolean(matchProjectFromList(projects, lockedScope.projectHash, lockedScope.projectPath));
      if (!inProjects) {
        setLockedScope(null);
      }
    }
  }, [lockedScope, projects, hiddenProjects]);

  const effectiveProject = useMemo(() => {
    if (!lockedScope) return followProject;
    const matched = matchProjectFromList(projects, lockedScope.projectHash, lockedScope.projectPath);
    if (matched) return matched;
    return {
      hash: lockedScope.projectHash || null,
      path: lockedScope.projectPath || '',
      name: basenameOfPath(lockedScope.projectPath || ''),
    };
  }, [lockedScope, followProject, projects]);

  const effectiveSession = useMemo(() => {
    if (!lockedScope) return activeSession;
    const lockedRef = { hash: lockedScope.projectHash, path: lockedScope.projectPath };
    if (activeSession && sameProjectRef({ hash: activeSession.projectHash, path: activeSession.projectPath }, lockedRef)) {
      return activeSession;
    }
    if (Array.isArray(paneSessions)) {
      for (const sess of paneSessions) {
        if (sess && sameProjectRef({ hash: sess.projectHash, path: sess.projectPath }, lockedRef)) {
          return sess;
        }
      }
    }
    if (lockedScope.projectHash && sessionsByProject && Array.isArray(sessionsByProject[lockedScope.projectHash])) {
      const first = sessionsByProject[lockedScope.projectHash].find((s) => s && s.sessionId);
      if (first) {
        return {
          ...first,
          projectHash: first.projectHash || lockedScope.projectHash,
          projectPath: first.projectPath || lockedScope.projectPath,
        };
      }
    }
    return null;
  }, [lockedScope, activeSession, paneSessions, sessionsByProject]);

  // 实时派生当前生效项目的 Git 分支（仅在项目级面板打开时拉取）
  const effectivePath = effectiveProject?.path || '';
  const shouldFetchBranch = Boolean(rightPanel && isProjectScopedPanel(rightPanel) && effectivePath);

  useEffect(() => {
    if (!shouldFetchBranch) return undefined;
    const pathKey = normalizePathKey(effectivePath);
    let aborted = false;
    let ctrl = null;
    let pendingBranch = null;

    const commitBranch = (next) => {
      if (aborted) return;
      if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-cgui-resizing')) {
        pendingBranch = next;
        return;
      }
      pendingBranch = null;
      setBranchState((prev) => (prev.pathKey === next.pathKey && prev.branch === next.branch ? prev : next));
    };

    const loadBranch = () => {
      // 公网受限模式下 $HOME 内工作区路径脱敏为 ~/...，非绝对路径跳过本机 git 探测避免 400
      if (!effectivePath || !/^(?:\/|[A-Za-z]:[\\/])/.test(effectivePath)) {
        commitBranch({ pathKey, branch: null });
        return;
      }
      if (ctrl) ctrl.abort();
      ctrl = new AbortController();
      fetch(`/api/git/status?cwd=${encodeURIComponent(effectivePath)}`, { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (aborted) return;
          const b = d?.isRepo && typeof d.branch === 'string' && d.branch.trim() ? d.branch.trim() : null;
          commitBranch({ pathKey, branch: b });
        })
        .catch(() => {});
    };

    const onResizeEnd = () => {
      if (pendingBranch) commitBranch(pendingBranch);
    };

    loadBranch();
    const onFocus = () => loadBranch();
    window.addEventListener('focus', onFocus);
    window.addEventListener('cgui:resize-end', onResizeEnd);
    return () => {
      aborted = true;
      if (ctrl) ctrl.abort();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('cgui:resize-end', onResizeEnd);
    };
  }, [shouldFetchBranch, effectivePath, rightPanel]);

  const effectiveBranch = useMemo(() => {
    if (!effectivePath) return null;
    const pathKey = normalizePathKey(effectivePath);
    if (branchState.pathKey === pathKey && branchState.branch) return branchState.branch;
    if (typeof effectiveProject?.branch === 'string' && effectiveProject.branch.trim()) {
      return effectiveProject.branch.trim();
    }
    return null;
  }, [effectivePath, branchState, effectiveProject]);

  const canLock = Boolean(effectiveProject?.hash || effectiveProject?.path);

  const toggleLock = useCallback(() => {
    setLockedScope((cur) => {
      if (cur) return null;
      const target = followProject;
      if (!target || (!target.hash && !target.path)) return null;
      return {
        projectHash: target.hash || null,
        projectPath: target.path || '',
      };
    });
  }, [followProject]);

  const clearLock = useCallback(() => setLockedScope(null), []);

  const value = useMemo(
    () => ({
      isLocked: lockedScope !== null,
      lockedScope,
      followProject,
      effectiveProject,
      effectiveSession,
      effectiveBranch,
      canLock,
      toggleLock,
      clearLock,
    }),
    [lockedScope, followProject, effectiveProject, effectiveSession, effectiveBranch, canLock, toggleLock, clearLock],
  );

  return (
    <PanelScopeContext.Provider value={value}>
      {children}
    </PanelScopeContext.Provider>
  );
}

export function usePanelScope() {
  return useContext(PanelScopeContext);
}

/**
 * r275 右侧面板统一标题栏：
 * - 左侧：图标 + 面板标题 + 明确作用域徽标（6 个项目级面板显「项目名 · 分支」或「项目名」，7 个全局面板显「全局」）+ 窄窗浮动标；
 * - 右侧：实体 28×28 按钮盒（项目级面板锁定/解锁、term/changes 扩大主区/还原侧栏、关闭按钮）。
 */
export function RightPanelHeader({
  panelId,
  onClose,
  isOverlay = false,
  isExpanded = false,
  onToggleExpand = null,
}) {
  const {
    isLocked,
    effectiveProject,
    effectiveBranch,
    canLock,
    toggleLock,
  } = usePanelScope();

  const meta = PANEL_META[panelId] || null;
  const Icon = PANEL_ICONS[panelId] || Settings;
  const projectScoped = isProjectScopedPanel(panelId);
  const expandable = canExpandPanelToMain(panelId) && typeof onToggleExpand === 'function';

  const projectName = effectiveProject
    ? (effectiveProject.name || basenameOfPath(effectiveProject.path) || '当前项目')
    : '';
  const scopeLabel = projectScoped
    ? (projectName
      ? (effectiveBranch ? `${projectName} · ${effectiveBranch}` : projectName)
      : '未选择项目')
    : '全局';

  const scopeTitle = projectScoped
    ? (effectiveProject?.path
      ? `${isLocked ? '已锁定项目' : '跟随活动会话'}：${effectiveProject.path}${effectiveBranch ? ` (${effectiveBranch})` : ''}`
      : '尚未选择工作区项目')
    : '全局面板（跨所有工作区生效）';

  return (
    <div
      data-testid="right-panel-header"
      className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-canvas-deep/45 shrink-0 min-w-0 bg-canvas-warm/50"
    >
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        <Icon size={14} className="text-accent shrink-0" />
        <span
          className={`text-xs font-medium text-ink font-body truncate ${panelId === 'browser' ? 'min-w-0 flex-1' : 'shrink-0 max-w-[96px]'}`}
          title={meta?.label || meta?.shortLabel || panelId}
        >
          {panelId === 'browser' ? (meta?.label || '浏览器') : (meta?.shortLabel || meta?.label || panelId)}
        </span>

        <span
          data-testid="right-panel-scope-badge"
          data-scope-kind={projectScoped ? 'project' : 'global'}
          data-scope-locked={isLocked && projectScoped ? '1' : '0'}
          title={scopeTitle}
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-control text-[0.75rem] font-body truncate ${
            panelId === 'browser' ? 'shrink-0' : 'min-w-0 flex-1 max-w-[180px]'
          } ${
            projectScoped && isLocked
              ? 'bg-accent-subtle text-accent'
              : 'bg-[var(--cg-hover)] text-ink-muted'
          }`}
        >
          {projectScoped ? (
            effectiveBranch ? <GitBranch size={10} className="shrink-0" /> : null
          ) : (
            <Globe size={10} className="shrink-0" />
          )}
          <span className="truncate">{scopeLabel}</span>
        </span>

        {isOverlay && (
          <span
            data-testid="right-panel-overlay-badge"
            title="窗口较窄，面板已自动转为浮动覆盖层，拉宽窗口后自动恢复停靠"
            className="shrink-0 px-1.5 py-0.5 rounded text-[0.75rem] font-body bg-amber-500/12 text-amber-700 border border-amber-500/30 whitespace-nowrap"
          >
            窄窗浮动
          </span>
        )}
      </div>

      <div className="flex items-center gap-0.5 shrink-0">
        {projectScoped && (
          <button
            type="button"
            data-testid="right-panel-scope-lock"
            onClick={toggleLock}
            disabled={!isLocked && !canLock}
            aria-pressed={isLocked}
            aria-label={isLocked ? '恢复跟随活动会话' : '锁定当前项目'}
            title={isLocked ? '已锁定当前项目（点击恢复跟随活动会话）' : '锁定当前项目（切换会话窗格时保持不变）'}
            className={`w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-40 ${
              isLocked
                ? 'bg-accent-subtle text-accent hover:bg-accent/15'
                : 'text-ink-muted hover:text-ink cg-hover'
            }`}
          >
            {isLocked ? <Lock size={13} /> : <Unlock size={13} />}
          </button>
        )}

        {expandable && (
          <button
            type="button"
            data-testid="right-panel-expand-btn"
            onClick={onToggleExpand}
            aria-pressed={isExpanded}
            aria-label={isExpanded ? '还原侧栏' : '扩大到主区'}
            title={isExpanded ? '还原侧栏' : '扩大到主区'}
            className={`w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 transition-colors ${
              isExpanded
                ? 'bg-accent-subtle text-accent hover:bg-accent/15'
                : 'text-ink-muted hover:text-ink cg-hover'
            }`}
          >
            {isExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        )}

        <button
          type="button"
          data-testid="right-panel-close-btn"
          onClick={onClose}
          title="关闭面板"
          aria-label="关闭面板"
          className="w-7 h-7 rounded-control inline-flex items-center justify-center shrink-0 text-ink-muted hover:text-ink cg-hover transition-colors"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
