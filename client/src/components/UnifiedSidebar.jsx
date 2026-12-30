import { ensureWorkspaceTrusted } from '../utils/workspaceTrust'; // r249a
// r10-11:单层项目折叠面板 —— ProjectList/SessionList(原 App.jsx 互斥切换)合并为
// 单面板:项目行(默认折叠)→展开显该项目会话。**展开≠选中**:点项目行只展开+懒拉
// (fetchSessionsForPanel→sessionsByProject);点会话才走既有 setSelectedProject+选会话
// 链路(store.sessions 单值槽/selectedProject 语义一字不动,权限卡门禁/@面板/监控照旧)。
// 功能全保留:添加/搜索/置顶/隐藏/清理/新建/worktree/归档/重命名/分叉/删除撤销。
import React, { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  Plus, Search, FolderOpen, EyeOff, Trash2, Pin, PinOff, X, GitBranch, GitMerge,
  ChevronDown, ChevronRight, RefreshCw, Archive, Loader2, MoreHorizontal,
  Check, CheckSquare, SlidersHorizontal, GripVertical, CornerLeftUp, AlertTriangle, RotateCcw,
} from './Icon.jsx';
import { useMultiSelect, BatchBar } from './MultiSelect.jsx';
import { SidebarPendingDrawer } from './SidebarPendingDrawer.jsx';
import {
  useStore,
  EMPTY_SDK_SESSION_STATE,
  canCreateSideBranchByAuth,
  isSideBranchDraftSession,
  isSideBranchDraftDirty,
  abortSideBranchDraftCreation,
  resolveBranchProjectHash,
  resolveParentProjectHash,
} from '../stores/sessionStore.js';
import { useStreamProgressStore } from '../stores/streamProgressStore.js';
import { sessionHistoryCache } from '../utils/sessionHistoryCache.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { resolveSessionTitle } from '../utils/sessionTitle.js';
import { triggerForkFlow } from './ForkChoiceModal.jsx';
import { queueKeyFor, HOME_DRAFT_KEY } from '../utils/steerQueue.js';
import {
  composePanelProjects,
  nestSideBranches,
  excludeNestedSessions,
  sessionQueryMatchHashes,
  sortProjectRows,
  flattenSessionRows,
  singleModeVisibleProjects,
  sessionEmptyHint,
  showAccessSettingsButton,
  reorderManual,
  watcherRefreshTargets,
  clampPaneIndex,
  ACCESS_DENIED_HINT,
  setSidebarShownProjects,
  computeOffsetTopInContainer,
  computeRevealScrollTop,
  DEFAULT_SIDEBAR_FILTERS,
  getActiveFilterTags,
  filterSessionsByCriteria,
  filterProjectsByCriteria,
  composePinnedEntries,
  collectVisibleSessionKeys,
  computePendingSessions,
  WORKTREE_PATH_RE,
  stripWorkspaceTrailingSlash,
  normalizeWorkspacePathForCompare,
  parentDirectoryOfPath,
} from '../utils/projectPanel.js';
import { pickDirectory, isTauri } from '../utils/pickDirectory.js';
import { completionTracker, subscribeDots, getDotsVersion } from '../utils/sessionDots.js';
import { AnchoredPopover } from './SessionSelectors.jsx';
import {
  WT_VISIBILITY_EVENT,
  buildAutoWorktreeName,
  getWorktreeNamePrefix,
  getShowWorktreeProjects,
  setShowWorktreeProjects,
} from '../utils/worktreePrefs.js';
import {
  deleteSessionPermanently,
  registerPendingUndoCanceller,
  cancelPendingUndo,
  markSessionsRecentlyDeleted,
} from '../utils/sessionDelete.js';

const SidebarSearchBox = React.memo(function SidebarSearchBox({ value, onChange }) {
  return (
    <div className="relative">
      <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
      <input
        type="search"
        placeholder="搜索工作区 / 会话 / 消息…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // 阻止中文 IME 组字态按 Escape 时触发原生 input[type="search"] 清空搜索词
          if (e.key === 'Escape' && isImeReactKeydown(e)) {
            e.preventDefault();
          }
        }}
        data-cgui="sidebar-search"
        className={`w-full bg-canvas border border-canvas-sunken rounded-lg pl-8 ${value ? 'pr-7' : 'pr-3'} py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-body [&::-webkit-search-cancel-button]:hidden`}
      />
      {value && (
        <button
          type="button"
          data-cgui="sidebar-search-clear"
          onClick={() => onChange('')}
          title="清空搜索"
          aria-label="清空搜索"
          className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-ink-ghost hover:text-ink-soft"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
});
import { escYieldCardId, isEditableTarget } from '../utils/escAction.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
// 循环 import(App.jsx ⇄ 本文件)安全性:这些都是 App.jsx 的模块级 function 声明
// (提升,求值前可用)或组件渲染期才解引用的 live binding;本模块顶层不调用它们。
import {
  newDraftId, formatPath, formatPathShort, finalizeSessionAgents,
  StatusDot, GlobalSearchResults, DeleteButton, SessionItem,
  adoptFork, importGitState, GitInitBanner,
} from '../App.jsx';
import { removeInputHistory } from '../utils/inputHistory.js';
import { dropRetained } from '../utils/retainedCopies.js';
import { useXsProjectPendingMap, useXsStore, xsProjectPending } from '../utils/xsession.js';

const EMPTY_ARRAY = Object.freeze([]);
const EMPTY_OBJECT = Object.freeze({});
const EMPTY_SET = new Set();

function notifySidebarError(message) {
  const msg = String(message || '操作失败，请重试');
  try {
    window.dispatchEvent(new CustomEvent('cgui:sidebar-notice', { detail: { message: msg } }));
  } catch {}
}

// 新建会话继承「上一个活跃会话」的思考强度(权限恒 default)——原 SessionList 逻辑。
// r11-②:提为模块级导出,Home(App.jsx)与本面板的 6 处创建点共用同一 seed 链路;
// 全部经 getState() 取值,无组件闭包依赖。
// r31:键一律走 queueKeyFor(r26-B5 起 draft 键带 draftId)——prev 是 draft 时也用它,
// 不再手写旧形态 `draft-${hash}`(无 draftId 段)。新 draft 的 seed 写到
// `draft-<hash>-<draftId>`(调用方传 draftId),否则与窗格 permKey 不相等,继承设置
// 落到孤儿键 `draft-<hash>`,新会话读不到 → 「新建会话不再继承思考强度」。draftId
// 未传(极旧路径)时退回旧形态兜底(不改变既有行为)。
export const seedNewSessionDefaults = (draftProjectHash, draftId) => {
  const st = useStore.getState();
  const prev = st.splitMode ? st.paneSessions?.[st.activeTabIndex] : st.selectedSession;
  const prevKey = prev ? queueKeyFor(prev) : null;
  const draftKey = draftId != null
    ? queueKeyFor({ projectHash: draftProjectHash || 'none', draftId })
    : `draft-${draftProjectHash || 'none'}`;
  if (prevKey && prevKey !== draftKey) {
    // r80:原此处有一行 `st.setModelFor(draftKey, '')`(意为"model 跟 provider 默认,
    // 不跟上条会话")—— 被 setModelFor 首行 `if (!model) return` 吞掉,恒 no-op,是死代码。
    // 其意图由"新 draft 的 draftId 唯一 ⇒ 新键上本就没有 pin"天然达成,删除零行为变化。
    st.setEffortFor(draftKey, st.getEffortFor(prevKey));
  }
  st.setActiveAgentFor(draftKey, '');
  st.setPermissionMode(st.defaultPermissionMode || 'default', draftKey);
};

// r13-①:项目行「⋯」菜单——hover 三枚(文件夹/置顶/隐藏)与原钻入头图标(worktree/归档)
// 全部收纳于此,能力一个不丢。弹层沿 p5-2 口径(gap=4 + 侧栏容器夹紧);
// 虚拟(未落盘)项目不显示「在文件夹中显示」(客户端+服务端双关既有语义)。
function ProjectRowMenu({
  project,
  pinned,
  showArchived,
  hasArchiveToggle,
  archivedCount,
  globalArchivedOnly = false,
  onExitGlobalArchived = null,
  rowRef = null,
  onReveal,
  onTogglePin,
  onHide,
  onWorktree,
  onQuickWorktree = null,
  onToggleArchived,
  isRestricted = false,
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const item = 'w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body hover:bg-canvas-warm transition-colors';
  const run = (fn) => (e) => { e.stopPropagation(); setOpen(false); fn?.(e); };
  const isWorktreeProject = Boolean(project?.isWorktree || WORKTREE_PATH_RE.test(project?.path || ''));
  return (
    <>
      <button
        ref={btnRef}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        className={`transition-opacity p-1 hover:bg-canvas-deep/60 rounded-md ${open ? 'opacity-100 bg-canvas-deep/60' : 'opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100'}`}
        aria-label="工作区操作"
        title="工作区操作"
      >
        <MoreHorizontal size={14} className="text-ink-muted" />
      </button>
      <AnchoredPopover anchorRef={btnRef} open={open} onRequestClose={() => setOpen(false)} drop="down" align="right" gap={4} clampSelector=".sidebar-flank" topAlignRef={rowRef} role="menu" data-testid="project-menu-popover" className="w-52 py-1">
        {!isRestricted && !project.virtual && (
          <button role="menuitem" onClick={run(onReveal)} className={item}>
            <FolderOpen size={14} className="text-ink-faint" />在文件夹中显示
          </button>
        )}
        <button role="menuitem" onClick={run(onTogglePin)} className={item}>
          <Pin size={14} className={pinned ? 'text-accent fill-accent' : 'text-ink-faint'} />
          {pinned ? '取消置顶' : '置顶到列表最前'}
        </button>
        {!isRestricted && !isWorktreeProject && onQuickWorktree && (
          <button
            role="menuitem"
            data-testid="project-menu-quick-worktree"
            onClick={run(onQuickWorktree)}
            className={item}
            title="在独立分支自动创建隔离工作树并新建会话"
          >
            <GitBranch size={14} className="text-accent" />在独立分支新建会话
          </button>
        )}
        {!isRestricted && (
          <button
            role="menuitem"
            data-cgui="new-worktree-btn"
            data-tour="new-worktree"
            data-testid="project-menu-manage-worktrees"
            onClick={run(onWorktree)}
            className={item}
            title="查看或新建该仓库的隔离工作树与分支"
          >
            <GitBranch size={14} className="text-ink-faint" />管理隔离分支…
          </button>
        )}
        {globalArchivedOnly ? (
          <button role="menuitem" onClick={run(onExitGlobalArchived)} className={item}>
            <Archive size={14} className="text-accent" />
            退出全局归档视图
          </button>
        ) : hasArchiveToggle && (
          <button role="menuitem" onClick={run(onToggleArchived)} className={item}>
            <Archive size={14} className={showArchived ? 'text-accent' : 'text-ink-faint'} />
            {showArchived ? '回到活跃会话' : `查看已归档会话(${archivedCount})`}
          </button>
        )}
        <button role="menuitem" onClick={run(onHide)} className={`${item} border-t border-canvas-deep/40 mt-1 pt-1.5`}
          title="从侧栏隐藏（不删除本地文件，下次按 + 重新添加同路径即可恢复）">
          <EyeOff size={14} className="text-ink-faint" />从侧栏隐藏
        </button>
      </AnchoredPopover>
    </>
  );
}

// r13-②/r302: 排序/分组 + 3 项临时会话态筛选 + 解耦的持久化「显示自动化会话」视图偏好。
// 菜单内切换选项默认保持打开以支持组合筛选，点外部或按 Esc 关闭。
function SidebarViewMenu() {
  const view = useStore((s) => s.sidebarView);
  const putSidebarView = useStore((s) => s.putSidebarView);
  const sidebarFilters = useStore((s) => s.sidebarFilters);
  const setSidebarFilters = useStore((s) => s.setSidebarFilters);
  const resetSidebarFilters = useStore((s) => s.resetSidebarFilters);
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const desktop = typeof window !== 'undefined' && !!window.matchMedia?.('(min-width: 768px)')?.matches;
  const activeTags = useMemo(() => getActiveFilterTags(sidebarFilters), [sidebarFilters]);
  const activeCount = activeTags.length;

  const head = 'px-2.5 pt-1.5 pb-0.5 text-[length:var(--fs-meta)] leading-[1.2] uppercase tracking-widest text-ink-faint font-body';
  const item = (on, disabled) => `w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors ${disabled ? 'opacity-40 cursor-default' : 'hover:bg-canvas-warm'} ${on ? 'text-accent' : 'text-ink-soft'}`;

  const pickView = async (patch) => {
    const res = await putSidebarView(patch);
    if (res && res.ok === false) {
      notifySidebarError(res.error || '写入侧栏视图偏好失败，请重试');
    }
  };
  const showAuto = view.showAutomationSessions !== false;
  const [showWorktrees, setShowWorktrees] = useState(() => getShowWorktreeProjects());
  useEffect(() => {
    const sync = () => setShowWorktrees(getShowWorktreeProjects());
    window.addEventListener(WT_VISIBILITY_EVENT, sync);
    return () => window.removeEventListener(WT_VISIBILITY_EVENT, sync);
  }, []);
  const toggleShowWorktrees = () => {
    setShowWorktrees(setShowWorktreeProjects(!showWorktrees));
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-tour="sidebar-view"
        data-testid="sidebar-view-menu-btn"
        onClick={() => setOpen((v) => !v)}
        aria-label="排序与分组及筛选"
        title={`排序、分组与筛选（当前${view.groupMode === 'single' ? '平铺' : '按工作区'}）`}
        className={`relative w-[26px] h-[26px] rounded-control border border-transparent inline-flex items-center justify-center transition-colors shrink-0 ${
          activeCount > 0
            ? 'bg-[var(--cgui-sidebar-active)] text-[var(--cgui-brand)]'
            : (open ? 'bg-[var(--cg-hover)] text-ink' : 'bg-transparent text-ink-muted hover:text-ink cg-hover')
        }`}
      >
        <SlidersHorizontal size={14} className="shrink-0" />
        {activeCount > 0 && (
          <span
            data-testid="sidebar-filter-count"
            className="absolute -top-0.5 -right-0.5 min-w-[18px] min-h-[18px] px-0.5 rounded-full bg-[var(--cgui-brand)] text-on-accent text-[length:var(--fs-meta)] font-mono leading-[1.2] tabular-nums inline-flex items-center justify-center pointer-events-none"
          >
            {activeCount}
          </span>
        )}
      </button>
      <AnchoredPopover
        anchorRef={btnRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="down"
        align="right"
        gap={4}
        clampSelector=".sidebar-flank"
        role="menu"
        data-testid="sidebar-view-menu-popover"
        className="w-56 py-1 max-h-[calc(var(--app-h,100dvh)-6rem)] overflow-y-auto"
      >
        <div className={head}>分组方式</div>
        <button type="button" onClick={() => void pickView({ groupMode: 'project' })} className={item(view.groupMode === 'project')}>
          {view.groupMode === 'project' ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}按工作区
        </button>
        <button type="button" onClick={() => void pickView({ groupMode: 'single' })} className={item(view.groupMode === 'single')}>
          {view.groupMode === 'single' ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}单列表(全部会话按时间)
        </button>
        {view.groupMode === 'project' && (
          <>
            <div className={`${head} border-t border-canvas-deep/40 mt-1`}>排序方式</div>
            <button type="button" onClick={() => void pickView({ sortMode: 'recent' })} className={item(view.sortMode === 'recent')}>
              {view.sortMode === 'recent' ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}最近更新
            </button>
            <button
              type="button"
              disabled={!desktop}
              onClick={() => { if (desktop) void pickView({ sortMode: 'manual' }); }}
              className={item(view.sortMode === 'manual', !desktop)}
              title={desktop ? '工作区行出现拖拽柄,可拖动重排' : '手动排序需在桌面端拖拽'}
            >
              {view.sortMode === 'manual' ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}手动排序
              {!desktop && <span className="ml-auto text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">桌面端拖拽</span>}
            </button>
          </>
        )}

        <div className={`${head} border-t border-canvas-deep/40 mt-1 flex items-center justify-between`}>
          <span>活跃时间</span>
          {activeCount > 0 && (
            <button
              type="button"
              onClick={() => resetSidebarFilters()}
              className="text-[length:var(--fs-ui)] leading-[1.2] normal-case tracking-normal text-accent hover:underline"
            >
              重置筛选
            </button>
          )}
        </div>
        {[
          { value: 'all', label: '全部时间' },
          { value: 'today', label: '今天' },
          { value: '7d', label: '最近 7 天' },
          { value: '30d', label: '最近 30 天' },
        ].map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => setSidebarFilters({ timeRange: opt.value })}
            className={item(sidebarFilters.timeRange === opt.value)}
          >
            {sidebarFilters.timeRange === opt.value ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}
            {opt.label}
          </button>
        ))}

        <div className={`${head} border-t border-canvas-deep/40 mt-1`}>会话状态</div>
        {[
          { value: 'all', label: '全部' },
          { value: 'running', label: '运行中' },
          { value: 'attention', label: '待处理 / 未读' },
        ].map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => setSidebarFilters({ statusFilter: opt.value })}
            className={item(sidebarFilters.statusFilter === opt.value)}
          >
            {sidebarFilters.statusFilter === opt.value ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}
            {opt.label}
          </button>
        ))}

        <div className={`${head} border-t border-canvas-deep/40 mt-1`}>归档范围</div>
        <button
          type="button"
          onClick={() => setSidebarFilters({ archivedOnly: !sidebarFilters.archivedOnly })}
          className={item(!!sidebarFilters.archivedOnly)}
        >
          {sidebarFilters.archivedOnly ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}
          仅看已归档
        </button>

        <div className={`${head} border-t border-canvas-deep/40 mt-1`}>视图偏好</div>
        <button
          type="button"
          onClick={() => void pickView({ showAutomationSessions: !showAuto })}
          className={item(showAuto)}
        >
          {showAuto ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}
          显示自动化会话
        </button>
        <button
          type="button"
          data-tour="sidebar-wt"
          data-testid="sidebar-worktree-visibility-toggle"
          onClick={toggleShowWorktrees}
          className={item(showWorktrees)}
        >
          {showWorktrees ? <Check size={14} className="shrink-0" /> : <span className="w-3 shrink-0" />}
          显示隔离工作树目录
        </button>
      </AnchoredPopover>
    </>
  );
}

export function UnifiedSidebar() {
  // r151b:各项目的跨会话待处理条数(含侧栏没列出的会话;总开关关时为空表)。项目折叠时显示在项目行上。
  const xsProjectMap = useXsProjectPendingMap();
  const xsPendingBySession = useXsStore((s) => s.pendingBySession) || EMPTY_OBJECT;
  const dotsVersion = useSyncExternalStore(subscribeDots, getDotsVersion, getDotsVersion);
  const unreadEntries = useMemo(() => {
    void dotsVersion;
    return completionTracker.getUnreadSessionEntries();
  }, [dotsVersion]);
  const unreadSessionIds = useMemo(() => new Set(unreadEntries.map((e) => e.sessionId)), [unreadEntries]);
  const pendingPermissions = useStore((s) => s.pendingPermissions) || EMPTY_ARRAY;
  const pendingPermissionSessionIds = useMemo(
    () => new Set(pendingPermissions.map((p) => p?.sessionId).filter(Boolean)),
    [pendingPermissions],
  );
  // r17-4:磁盘访问被系统拒绝时,空列表要说实话 —— 静默的「暂无会话」和真的没有
  // 会话长得一模一样,用户实测的第一反应是「数据被删了」。
  // r26-E2(C-E2 契约,PKG-2 产出):错误态按 projectHash 存 ——
  // sessionsAccessErrorByProject: { [hash]: { hint, canOpenSettings } };
  // 缺省 undefined = 正常。旧全局单值(sessionsAccessError)已退役:A 项目拒访会把
  // B 项目空态染红,B 任何一次成功又把 A 的错误清掉(600ms watcher 抖动)。
  const errByProject = useStore((st) => st.sessionsAccessErrorByProject) || EMPTY_OBJECT;
  // r26-E3(C-E3 延伸契约,PKG-2 产出):顶层 projects 目录整体拒访(如 ~/.claude 没
  // 开磁盘权限)时 fetchProjects 置 projectsAccessError 单值({hint, canOpenSettings}),
  // 项目空态渲染点只读它,不自拉。undefined = 正常。
  const projectsAccessError = useStore((st) => st.projectsAccessError);
  // ── store(旧槽语义零改动;新面板数据走 sessionsByProject)─────────────────
  const projects = useStore((s) => s.projects);
  const fetchProjects = useStore((s) => s.fetchProjects);
  const searchQuery = useStore((s) => s.searchQuery);
  const setSearchQuery = useStore((s) => s.setSearchQuery);
  const runningCwds = useStore((s) => s.runningCwds);
  const runningSessionIds = useStore((s) => s.runningSessionIds);
  const sdkSessionStateBySid = useStore((s) => s.sdkSessionStateBySid) || EMPTY_SDK_SESSION_STATE;
  const sdkIdleExplicitBySid = useStore((s) => s.sdkIdleExplicitBySid) || EMPTY_SDK_SESSION_STATE;
  const selectedProject = useStore((s) => s.selectedProject);
  const splitMode = useStore((s) => s.splitMode);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const paneSessions = useStore((s) => s.paneSessions);
  const selectedSession = useStore((s) => s.selectedSession);
  const sessionsByProject = useStore((s) => s.sessionsByProject);
  const expandedProjects = useStore((s) => s.expandedProjects); // r13-①:折叠树展开集(数组,Set 语义)
  const expandedSet = useMemo(() => new Set(expandedProjects), [expandedProjects]);
  const pinnedProjects = useStore((s) => s.pinnedProjects);
  const pinnedSessions = useStore((s) => s.pinnedSessions);
  const pinnedSessionMeta = useStore((s) => s.pinnedSessionMeta) || EMPTY_OBJECT;
  const pinnedSectionCollapsed = useStore((s) => s.pinnedSectionCollapsed);
  const pinnedExpandedProjects = useStore((s) => s.pinnedExpandedProjects) || EMPTY_ARRAY;
  const pinnedExpandedSet = useMemo(() => new Set(pinnedExpandedProjects), [pinnedExpandedProjects]);
  const sidebarFilters = useStore((s) => s.sidebarFilters) || DEFAULT_SIDEBAR_FILTERS;
  const setSidebarFilters = useStore((s) => s.setSidebarFilters);
  const resetSidebarFilters = useStore((s) => s.resetSidebarFilters);
  const customTitles = useStore((s) => s.customTitles);
  const autoTitles = useStore((s) => s.autoTitles);
  const sideBranchesById = useStore((s) => s.sideBranchesById);
  const creatingBranchByParent = useStore((s) => s.creatingBranchByParent);
  const focusSession = (paneSessions && paneSessions[activeTabIndex]) || null;

  const pinnedProjSet = useMemo(() => new Set(pinnedProjects || EMPTY_ARRAY), [pinnedProjects]);
  const pinnedSessSet = useMemo(() => new Set(pinnedSessions || EMPTY_ARRAY), [pinnedSessions]);
  const activeFilterTags = useMemo(() => getActiveFilterTags(sidebarFilters), [sidebarFilters]);
  const [sidebarNotice, setSidebarNotice] = useState('');
  const [expandedDeniedSid, setExpandedDeniedSid] = useState(null);
  useEffect(() => {
    let timer = null;
    const onNotice = (e) => {
      const msg = e?.detail?.message;
      if (!msg) return;
      setSidebarNotice(msg);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setSidebarNotice(''), 5000);
    };
    window.addEventListener('cgui:sidebar-notice', onNotice);
    return () => {
      window.removeEventListener('cgui:sidebar-notice', onNotice);
      if (timer) clearTimeout(timer);
    };
  }, []);

  const titleOf = useCallback(
    (s) => resolveSessionTitle(s, customTitles[s.sessionId], autoTitles[s.sessionId]),
    [customTitles, autoTitles],
  );

  // ── 挂载拉取:项目列表 / 置顶(含元数据速查)/ 隐藏列表 ───────────────────────
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isSidebarRestricted = !remoteAuth?.resolved || remoteAuth?.isLocal !== true;
  const storeHiddenProjects = useStore((s) => s.hiddenProjects);
  const [hidden, setHidden] = useState(() => new Set(storeHiddenProjects || EMPTY_ARRAY));
  const [hiddenLoaded, setHiddenLoaded] = useState(() => storeHiddenProjects !== null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const pickSeqRef = useRef(0);
  useEffect(() => {
    if (storeHiddenProjects != null) {
      setHidden(new Set(storeHiddenProjects));
      setHiddenLoaded(true);
    }
  }, [storeHiddenProjects]);
  useEffect(() => { fetchProjects(); }, []);
  // r27/r302: 启动补拉已展开的主工作区组与顶部置顶工作区组
  useEffect(() => {
    if (!projects.length) return;
    const st = useStore.getState();
    const curHidden = st.hiddenProjects ?? hiddenRef.current;
    const toFetch = new Set([
      ...watcherRefreshTargets(st.expandedProjects, curHidden),
      ...watcherRefreshTargets(st.pinnedExpandedProjects, curHidden),
    ]);
    for (const h of toFetch) {
      if (!st.sessionsByProject[h]) st.fetchSessionsForPanel(h);
    }
  }, [projects]);
  useEffect(() => {
    void useStore.getState().hydratePinned({ includeMeta: true });
  }, []);
  useEffect(() => {
    let active = true;
    fetch('/api/prefs/hidden-projects')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => {
        if (!active || !d) return;
        const serverSet = new Set(Array.isArray(d.hidden) ? d.hidden : []);
        let legacy = [];
        try { legacy = JSON.parse(localStorage.getItem('cgui-hidden-projects') || '[]'); } catch {}
        if (serverSet.size === 0 && legacy.length > 0) {
          const merged = new Set(legacy);
          setHidden(merged);
          useStore.getState().applyHiddenProjects([...merged]);
          persistHidden(merged);
        } else {
          setHidden(serverSet);
          useStore.getState().applyHiddenProjects([...serverSet]);
        }
      })
      .catch((err) => {
        if (!active) return;
        const st = useStore.getState();
        if (st.hiddenProjects === null) {
          useStore.setState({
            hiddenProjectsLoading: false,
            hiddenProjectsError: err?.message ? `隐藏列表加载失败（${err.message}）` : '隐藏列表加载失败',
          });
        }
      })
      .finally(() => {
        if (active) setHiddenLoaded(true);
      });
    return () => { active = false; };
  }, []);
  const persistHidden = (set) => {
    fetch('/api/prefs/hidden-projects', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: [...set] }),
    }).catch(() => {});
  };
  const toggleHidden = (hash) => {
    const st = useStore.getState();
    const base = (st.hiddenProjects != null ? st.hiddenProjects : [...hiddenRef.current]);
    const baseSet = new Set(base);
    if (!baseSet.has(hash)) {
      // r27:有会话正在窗格中打开的项目不可隐藏——隐藏后窗口还开着、数据路径全断
      const openHere = [...(st.paneSessions || []), st.selectedSession]
        .some((s) => s && s.projectHash === hash);
      if (openHere) {
        confirmDialog('该工作区有会话正在窗格中打开。请先把这些窗格关掉（或切换到别的会话），再隐藏该工作区。', { confirmText: '知道了' });
        return;
      }
    }
    const next = new Set(baseSet);
    const willHide = !next.has(hash);
    if (willHide) next.add(hash); else next.delete(hash);
    if (willHide) {
      flushOrphanedPendingDeletes({ hidden: next });
    }
    st.applyHiddenProjects([...next]);
    setHidden(next);
    persistHidden(next);
  };
  const togglePinProject = async (hash) => {
    const st = useStore.getState();
    const willUnpin = (st.pinnedProjects || []).includes(hash);
    if (willUnpin) {
      flushOrphanedPendingDeletes({
        pinnedProjects: (st.pinnedProjects || []).filter((h) => h !== hash),
        pinnedExpandedProjects: (st.pinnedExpandedProjects || []).filter((h) => h !== hash),
      });
    }
    const res = await st.togglePinProject(hash);
    if (res && res.ok === false) {
      notifySidebarError(res.error || '置顶工作区失败，请重试');
    }
  };
  const togglePinSession = async (sessionOrSid) => {
    const sid = typeof sessionOrSid === 'object' && sessionOrSid ? sessionOrSid.sessionId : sessionOrSid;
    if (!sid) return;
    const st = useStore.getState();
    const willUnpin = (st.pinnedSessions || []).includes(sid);
    if (willUnpin) {
      flushOrphanedPendingDeletes({
        pinnedSessions: (st.pinnedSessions || []).filter((x) => x !== sid),
      });
    }
    const res = await st.togglePinSession(sessionOrSid);
    if (res && res.ok === false) {
      notifySidebarError(res.error || '置顶会话失败，请重试');
    }
  };

  // ── worktree 项目显示开关(设置里控制,localStorage+事件同步,原 ProjectList 逻辑)──
  const [showWorktreeProjects, setShowWorktreeProjects] = useState(() => {
    try { return localStorage.getItem('cgui-show-worktree-projects') === '1'; } catch { return false; }
  });
  useEffect(() => {
    const h = () => { try { setShowWorktreeProjects(localStorage.getItem('cgui-show-worktree-projects') === '1'); } catch {} };
    window.addEventListener('cgui:worktree-visibility', h);
    return () => window.removeEventListener('cgui:worktree-visibility', h);
  }, []);

  // ── r13-①:折叠树切换(dsh 式,项目/会话二合一;钻入两页退役)。收起组时落实
  //    失去全部载体的待删(撤销条随组收起消失,不落实=看着删了其实没删);展开时懒拉会话。
  const toggleProject = (hash) => {
    const st = useStore.getState();
    const isOpen = st.expandedProjects.includes(hash);
    if (isOpen) flushPendingForProject(hash);
    st.toggleProjectExpanded(hash);
    if (!isOpen) st.fetchSessionsForPanel(hash);
  };
  const togglePinnedProject = (hash) => {
    const st = useStore.getState();
    const isOpen = (st.pinnedExpandedProjects || []).includes(hash);
    if (isOpen) {
      flushOrphanedPendingDeletes({
        pinnedExpandedProjects: (st.pinnedExpandedProjects || []).filter((h) => h !== hash),
      });
    }
    st.togglePinnedProjectExpanded(hash);
    if (!isOpen) st.fetchSessionsForPanel(hash);
  };
  const handleTogglePinnedSection = () => {
    const st = useStore.getState();
    const willCollapse = !st.pinnedSectionCollapsed;
    if (willCollapse) {
      flushOrphanedPendingDeletes({ pinnedSectionCollapsed: true });
    }
    st.togglePinnedSectionCollapsed();
  };
  // 选中项目自动展开(点会话/分屏跟随切过来时组跟随可见);用户手动折叠后不强制
  // 重展,直到 selectedProject 变化(effect deps 语义与旧版一致)。
  useEffect(() => {
    const hash = selectedProject?.hash;
    if (!hash) return;
    useStore.getState().ensureProjectExpanded(hash);
    if (!useStore.getState().sessionsByProject[hash]) useStore.getState().fetchSessionsForPanel(hash);
  }, [selectedProject?.hash]);

  // r285:顶栏选择工作区后,确保目标工作区展开并将侧栏滚动容器定位到该工作区顶部。
  // 严禁使用 el.scrollIntoView()(WKWebView/WebView2 下会把外层容器连同顶栏拉偏出视口),
  // 仅通过纯布局偏移计算目标 scrollTop 并直接写入 listScrollRef.current.scrollTop。
  const listScrollRef = useRef(null);
  useEffect(() => {
    let raf1 = null;
    let raf2 = null;
    let seq = 0;
    const cancelPending = () => {
      if (raf1 !== null) { cancelAnimationFrame(raf1); raf1 = null; }
      if (raf2 !== null) { cancelAnimationFrame(raf2); raf2 = null; }
    };
    const scrollToProject = (hash, token) => {
      cancelPending();
      raf1 = requestAnimationFrame(() => {
        raf1 = null;
        raf2 = requestAnimationFrame(() => {
          raf2 = null;
          if (token !== seq) return;
          const container = listScrollRef.current;
          const row = projRowRefs.current.get(hash)?.current;
          if (!container || !row) return;
          const rowTop = computeOffsetTopInContainer(row, container);
          const targetTop = computeRevealScrollTop({
            rowTop,
            containerScrollHeight: container.scrollHeight,
            containerClientHeight: container.clientHeight,
          });
          if (targetTop === null) return;
          container.scrollTop = targetTop;
        });
      });
    };
    const onReveal = (e) => {
      const hash = e?.detail?.hash;
      if (!hash) return;
      const token = ++seq;
      const st = useStore.getState();
      st.ensureProjectExpanded(hash);
      const fetchPromise = !st.sessionsByProject[hash] ? st.fetchSessionsForPanel(hash) : null;
      scrollToProject(hash, token);
      if (fetchPromise && typeof fetchPromise.finally === 'function') {
        fetchPromise.finally(() => {
          if (token !== seq) return;
          scrollToProject(hash, token);
        });
      }
    };
    window.addEventListener('cgui:reveal-project', onReveal);
    return () => {
      seq += 1;
      cancelPending();
      window.removeEventListener('cgui:reveal-project', onReveal);
    };
  }, []);

  // ── 刷新(watcher 多路,600ms 全局去抖):主展开组 + 置顶展开组 + 未展开置顶单会话低频聚合 + maxWait fetchProjects ──
  const pendingPinnedHashesRef = useRef(new Set());
  const pendingPinnedAllRef = useRef(false);
  useEffect(() => {
    let timer = null;
    let pinnedTimer = null;
    let projTimer = null;
    let projFirstQueuedAt = 0;

    const flushPinnedRefresh = () => {
      if (pinnedTimer) { clearTimeout(pinnedTimer); pinnedTimer = null; }
      const doAll = pendingPinnedAllRef.current || pendingPinnedHashesRef.current.size >= 3;
      const hashes = [...pendingPinnedHashesRef.current];
      pendingPinnedHashesRef.current.clear();
      pendingPinnedAllRef.current = false;
      const st = useStore.getState();
      if (!(st.pinnedSessions || []).length) return;
      if (doAll) {
        void st.hydratePinned({ includeMeta: true });
      } else {
        for (const h of hashes) void st.hydratePinned({ includeMeta: true, projectHash: h });
      }
    };

    const scheduleProjectsRefresh = () => {
      const now = Date.now();
      if (!projFirstQueuedAt) projFirstQueuedAt = now;
      const elapsed = now - projFirstQueuedAt;
      const wait = elapsed >= 4000 ? 0 : Math.min(800, 4000 - elapsed);
      if (projTimer) clearTimeout(projTimer);
      projTimer = setTimeout(() => {
        projTimer = null;
        projFirstQueuedAt = 0;
        void useStore.getState().fetchProjects();
      }, wait);
    };

    const extractHashFromDetail = (detail) => {
      if (detail?.projectHash) return detail.projectHash;
      const p = detail?.path;
      if (typeof p === 'string') {
        const m = /[\\/]projects[\\/]([^\\/]+)[\\/][^\\/]+\.jsonl$/i.exec(p);
        if (m) return m[1];
      }
      return null;
    };

    const onChange = (e) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const st = useStore.getState();
        // r13-①/r26-I7②:全部展开组保鲜(跳过 hidden 展开组)
        for (const h of watcherRefreshTargets(st.expandedProjects, st.hiddenProjects ?? hiddenRef.current)) st.fetchSessionsForPanel(h);
        // r302: 置顶区独立展开组同步保鲜（跳过已由主展开组刚拉过的 hash）
        const mainExp = new Set(st.expandedProjects);
        for (const h of watcherRefreshTargets(st.pinnedExpandedProjects, st.hiddenProjects ?? hiddenRef.current)) {
          if (!mainExp.has(h)) st.fetchSessionsForPanel(h);
        }
        // 旧槽保鲜:selectedProject 的 sessions 单值槽仍被权限卡门禁/@面板消费。
        if (st.selectedProject?.hash) st.fetchSessions(st.selectedProject.hash, { silent: true });
      }, 600);

      const st = useStore.getState();
      const ph = extractHashFromDetail(e?.detail);
      if (ph && !st.projects.some((p) => p.hash === ph)) {
        scheduleProjectsRefresh();
      } else if (ph && !st.expandedProjects.includes(ph) && !(st.pinnedExpandedProjects || []).includes(ph)) {
        // 未展开项目外部文件变动时，用带 maxWait=4000ms 的节流刷新项目 archivedCount/lastActivity
        scheduleProjectsRefresh();
      }

      // 未展开置顶项目的单会话低频聚合保鲜（Set 收集，缺失 hash 或 >=3 合并全量）
      const pinnedSess = st.pinnedSessions || [];
      if (pinnedSess.length > 0) {
        const loadedExp = new Set([...st.expandedProjects, ...(st.pinnedExpandedProjects || [])]);
        if (!ph) {
          pendingPinnedAllRef.current = true;
        } else if (!loadedExp.has(ph)) {
          const hasPinnedInHash = pinnedSess.some((sid) => {
            const m = st.pinnedSessionMeta?.[sid];
            return !m || m.projectHash === ph;
          });
          if (hasPinnedInHash) pendingPinnedHashesRef.current.add(ph);
        }
        if (pendingPinnedAllRef.current || pendingPinnedHashesRef.current.size > 0) {
          const allRunning = st.runningSessionIds?.size > 0
            && pinnedSess.every((sid) => st.runningSessionIds.has(sid));
          const delay = allRunning ? 5000 : 3000;
          if (!pinnedTimer) {
            pinnedTimer = setTimeout(flushPinnedRefresh, delay);
          }
        }
      }
    };
    const onBatchChanged = (e) => {
      const hashes = Array.isArray(e?.detail?.projectHashes) ? e.detail.projectHashes.filter((h) => typeof h === 'string' && h) : [];
      const st = useStore.getState();
      const loadedSet = new Set([
        ...watcherRefreshTargets(st.expandedProjects, st.hiddenProjects ?? hiddenRef.current),
        ...watcherRefreshTargets(st.pinnedExpandedProjects, st.hiddenProjects ?? hiddenRef.current),
      ]);
      for (const h of hashes) {
        if (loadedSet.has(h) || Array.isArray(st.sessionsByProject?.[h])) {
          st.fetchSessionsForPanel(h);
        }
        if (st.selectedProject?.hash === h) {
          st.fetchSessions(h, { silent: true });
        }
      }
      scheduleProjectsRefresh();
    };
    window.addEventListener('cgui:sessions-changed', onChange);
    window.addEventListener('cgui:sessions-batch-changed', onBatchChanged);
    window.addEventListener('cgui:ws-reconnected', onChange);
    return () => {
      window.removeEventListener('cgui:sessions-changed', onChange);
      window.removeEventListener('cgui:sessions-batch-changed', onBatchChanged);
      window.removeEventListener('cgui:ws-reconnected', onChange);
      if (timer) clearTimeout(timer);
      if (pinnedTimer) clearTimeout(pinnedTimer);
      if (projTimer) clearTimeout(projTimer);
    };
  }, []);

  // ── 渲染源:projects ∪ 窗格虚拟节点(纯函数,单测钉住)────────────────────────
  const panes = useMemo(() => {
    const list = [];
    for (const p of [...(paneSessions || EMPTY_ARRAY), selectedSession]) {
      if (p?.projectHash) list.push({ projectHash: p.projectHash, projectPath: p.projectPath });
    }
    return list;
  }, [paneSessions, selectedSession]);
  const q = searchQuery.trim().toLowerCase();
  const queryMatchHashes = useMemo(
    () => sessionQueryMatchHashes({ sessionsByProject, query: q, titleOf }),
    [sessionsByProject, q, titleOf],
  );
  const queryMatchCount = useMemo(() => {
    if (!q) return 0;
    let n = 0;
    for (const list of Object.values(sessionsByProject)) {
      for (const s of (list || [])) if (!s.archived && String(titleOf(s) || '').toLowerCase().includes(q)) n += 1;
    }
    return n;
  }, [sessionsByProject, q, titleOf]);
  const view = useStore((s) => s.sidebarView);
  const showAutomationSessions = view.showAutomationSessions !== false;

  const baseRows = useMemo(() => composePanelProjects({
    projects, hidden, showWorktrees: showWorktreeProjects, query: q,
    panes, pinned: EMPTY_SET, queryMatchHashes,
  }), [projects, hidden, showWorktreeProjects, q, panes, queryMatchHashes]);

  const rows = useMemo(() => filterProjectsByCriteria(baseRows, {
    filters: sidebarFilters,
    sessionsByProject,
    showAutomationSessions,
    runningCwds,
    runningSessionIds,
    pendingPermissions,
    unreadEntries,
    xsProjectPendingMap: xsProjectMap,
    xsPendingBySession,
    pinnedSessionMeta,
    paneSessions,
    expandedHashes: expandedSet,
  }), [
    baseRows, sidebarFilters, sessionsByProject, showAutomationSessions,
    runningCwds, runningSessionIds, pendingPermissions, unreadEntries,
    xsProjectMap, xsPendingBySession, pinnedSessionMeta, paneSessions, expandedSet,
  ]);

  const hiddenOnly = projects.length > 0 && baseRows.length === 0 && q === '' && activeFilterTags.length === 0 && hidden.size > 0;
  // ── r13-②/r302 方案 A: 下方主列表按纯时间/手动序自然停留（保留图钉标记，不再把置顶项目再次提拔到最前）──
  const [drag, setDrag] = useState(null); // { hash, preview: string[] } | null(拖拽中本地预览,松手才 PUT)
  useEffect(() => {
    if (!drag) return;
    const up = () => { useStore.getState().putSidebarView({ projectOrder: drag.preview }); setDrag(null); };
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, [drag]);
  const dragEnabled = view.sortMode === 'manual' && activeFilterTags.length === 0 && !q;
  const sortedRows = useMemo(() => sortProjectRows(rows, {
    sortMode: view.sortMode, order: drag ? drag.preview : view.projectOrder,
  }), [rows, view.sortMode, view.projectOrder, drag]);
  const manualOrderHashes = useMemo(() => sortedRows.map((p) => p.hash), [sortedRows]);

  // 顶部独立「置顶」栏目条目合成（基于全量 projects，豁免 WT 关闭；服从 hidden/筛选/自动化偏好与搜索）
  const pinnedView = useMemo(() => composePinnedEntries({
    projects,
    pinnedProjects,
    pinnedSessions,
    pinnedSessionMeta,
    sessionsByProject,
    hidden,
    query: q,
    queryMatchHashes,
    filters: sidebarFilters,
    showAutomationSessions,
    titleOf,
    formatProjectName: formatPathShort,
    runningCwds,
    runningSessionIds,
    pendingPermissions,
    unreadEntries,
    xsProjectPendingMap: xsProjectMap,
    xsPendingBySession,
    paneSessions,
    pinnedExpandedHashes: pinnedExpandedSet,
  }), [
    projects, pinnedProjects, pinnedSessions, pinnedSessionMeta, sessionsByProject,
    hidden, q, queryMatchHashes, sidebarFilters, showAutomationSessions, titleOf,
    runningCwds, runningSessionIds, pendingPermissions, unreadEntries,
    xsProjectMap, xsPendingBySession, paneSessions, pinnedExpandedSet,
  ]);

  const singleModeRows = useMemo(
    () => singleModeVisibleProjects({ projects, hidden, panes, pinned: EMPTY_SET }),
    [projects, hidden, panes],
  );
  const singleCandidateRows = useMemo(() => filterProjectsByCriteria(singleModeRows, {
    filters: sidebarFilters,
    sessionsByProject,
    showAutomationSessions,
    runningCwds,
    runningSessionIds,
    pendingPermissions,
    unreadEntries,
    xsProjectPendingMap: xsProjectMap,
    xsPendingBySession,
    pinnedSessionMeta,
    paneSessions,
  }), [
    singleModeRows, sidebarFilters, sessionsByProject, showAutomationSessions,
    runningCwds, runningSessionIds, pendingPermissions, unreadEntries,
    xsProjectMap, xsPendingBySession, pinnedSessionMeta, paneSessions,
  ]);
  const visibleHashes = useMemo(() => new Set(singleModeRows.map((p) => p.hash)), [singleModeRows]);
  const visibleHashesRef = useRef(visibleHashes);
  visibleHashesRef.current = visibleHashes;
  const singleCandidateHashes = useMemo(() => new Set(singleCandidateRows.map((p) => p.hash)), [singleCandidateRows]);

  const shownProjectHashes = useMemo(() => (view.groupMode === 'single'
    ? visibleHashes
    : new Set(composePanelProjects({ projects, hidden, showWorktrees: showWorktreeProjects, query: '', panes, pinned: EMPTY_SET }).map((p) => p.hash))),
  [view.groupMode, visibleHashes, projects, hidden, showWorktreeProjects, panes]);
  useEffect(() => {
    setSidebarShownProjects(shownProjectHashes);
    return () => setSidebarShownProjects(null);
  }, [shownProjectHashes]);

  // 单列表模式：先按筛选条件预裁候选工作区，再走可取消的受控并发懒拉（并发 3）
  const [singleLoading, setSingleLoading] = useState(false);
  const singleFetchHashesKey = useMemo(
    () => singleCandidateRows.filter((p) => !p.virtual).map((p) => p.hash).join(','),
    [singleCandidateRows],
  );
  useEffect(() => {
    if (view.groupMode !== 'single') {
      setSingleLoading(false);
      return undefined;
    }
    const st = useStore.getState();
    const toFetch = singleCandidateRows
      .filter((p) => !p.virtual && !st.sessionsByProject[p.hash])
      .map((p) => p.hash);
    if (toFetch.length === 0) {
      setSingleLoading(false);
      return undefined;
    }
    const ac = new AbortController();
    setSingleLoading(true);
    void st.fetchSessionsForPanelsLimited(toFetch, { concurrency: 3, signal: ac.signal })
      .finally(() => { if (!ac.signal.aborted) setSingleLoading(false); });
    return () => { ac.abort(); };
  }, [view.groupMode, singleFetchHashesKey]);

  const projByHash = useMemo(() => new Map((projects || []).map((p) => [p.hash, p])), [projects]);
  // flatSessions 依赖 pendingIds(声明在删除挂起区,下方)——useMemo 回调与 deps 数组
  // 都在渲染时同步求值,放这里会在 const 初始化前读取(TDZ 崩渲染),故声明移至
  // pendingIds 之后(见删除挂起区尾)。0.2.296 全端崩溃根因,勿回移。

  // ── 面板级刷新:某项目会话变动后同刷 panel 缓存 + (若是选中项目)旧槽 ─────────
  const refreshProjectSessions = (projectHash) => {
    const st = useStore.getState();
    st.fetchSessionsForPanel(projectHash);
    if (st.selectedProject?.hash === projectHash) st.fetchSessions(projectHash, { silent: true });
  };

  // ── 选会话/新建(点会话才走既有 setSelectedProject+选会话链路;展开≠选中)──────
  const selectProjectIfNeeded = (project) => {
    const st = useStore.getState();
    if (st.selectedProject?.hash !== project.hash) {
      st.setSelectedProject(project);
      st.fetchSessions(project.hash, { silent: true }); // 旧槽填充(权限卡门禁读它)
    }
  };
  const handleSelect = async (session, project) => {
    const stBefore = useStore.getState();
    const targetIdx = splitMode ? activeTabIndex : 0;
    const curPane = stBefore.paneSessions?.[targetIdx];
    if (isSideBranchDraftSession(curPane)) {
      if (curPane.creating) {
        abortSideBranchDraftCreation(curPane.draftId);
      } else if (isSideBranchDraftDirty(stBefore, curPane)) {
        const ok = await confirmDialog('当前支线草稿还有未发送的内容，切换会话后将不会保存。确定放弃吗？', {
          danger: true,
          confirmText: '放弃并切换',
          cancelText: '继续编辑',
        });
        if (!ok) return;
      }
    }
    pickSeqRef.current += 1;
    selectProjectIfNeeded(project);
    const st = useStore.getState();
    if (splitMode) {
      st.setActiveTabSession(session);
      st.setViewingAgent(activeTabIndex, null);
      st.fetchMessages(session.sessionId, session.projectHash, { tab: activeTabIndex });
    } else {
      st.setSelectedSession(session);
      st.setViewingAgent(0, null);
      st.fetchMessages(session.sessionId, session.projectHash);
    }
  };
  // seedNewSessionDefaults 已提为模块级导出(r11-②,Home 共用),行为不变。
  // r13-p2-8:新建会话统一进 Home(图标+问候+输入框+项目选择器),不再直接开 draft
  // 会话页。项目经 selectProjectIfNeeded 预设 → Home 的 pickHomeProject 即选中它,
  // 发送时才由 buildHomeDraft 建 draft(档位继承 seedNewSessionDefaults 照旧)。
  const handleNew = (project) => {
    if (!project) return;
    // r251:等信任确认框期间旧搜索重取即作废 —— 先递增序号(若等确认后再递增,对话框期间
    // 返回的旧搜索重取会先一步打开别的会话/工作区)
    pickSeqRef.current += 1;
    // r249a:未信任的工作区先确认(弹框异步);取消则不新建会话,确认后才动选择与窗格
    void ensureWorkspaceTrusted(project.path).then((trusted) => {
      if (!trusted) return;
      selectProjectIfNeeded(project);
      const st = useStore.getState();
      st.clearPermissionModeOverride(HOME_DRAFT_KEY);
      if (splitMode) {
        st.setActiveTabSession(null);
        st.setPaneMessages(activeTabIndex, []);
      } else {
        st.setSelectedSession(null);
        useStore.setState({ messages: [] });
        st.setPaneMessages(0, []);
      }
    });
  };

  // ── 归档 / 分叉(原 SessionList 逻辑,刷新改按 session.projectHash 双路)────────
  const [forking, setForking] = useState(null);
  const [archivedOpen, setArchivedOpen] = useState(() => new Set()); // 每项目独立的"已归档"视图
  const toggleArchivedView = (hash) => setArchivedOpen((prev) => {
    const next = new Set(prev);
    if (next.has(hash)) next.delete(hash); else next.add(hash);
    return next;
  });
  const handleArchive = async (session) => {
    const hash = session?.projectHash;
    const sid = session?.sessionId;
    if (!hash || !sid) return;
    const nextArchived = !session.archived;
    const st = useStore.getState();
    const prevList = st.sessionsByProject?.[hash];
    const isLoaded = Array.isArray(prevList);
    const prevPinnedMeta = st.pinnedSessionMeta?.[sid];

    if (isLoaded) {
      const updated = prevList.map((s) => (s?.sessionId === sid ? { ...s, archived: nextArchived } : s));
      useStore.setState((cur) => ({
        sessionsByProject: { ...cur.sessionsByProject, [hash]: updated },
      }));
      useStore.getState().syncProjectArchivedCount(hash, updated);
      if (!nextArchived && updated.every((s) => !s?.archived)) {
        setArchivedOpen((prev) => {
          if (!prev.has(hash)) return prev;
          const next = new Set(prev);
          next.delete(hash);
          return next;
        });
      }
    } else {
      st.adjustProjectArchivedCount(hash, nextArchived ? 1 : -1);
    }
    st.patchPinnedSessionMeta(sid, { archived: nextArchived });

    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sid)}/archive`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash: hash, archived: nextArchived }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d?.error || `HTTP ${r.status}`);
      }
      // r364: 归档状态变更成功后精准失效会话历史内存缓存与滚位记忆；归档当前已打开会话时同步清空对应窗格，不残留旧消息
      useStore.getState().invalidateSessionHistoryCache?.(sid, hash);
      if (nextArchived) {
        const curSt = useStore.getState();
        (curSt.paneSessions || []).forEach((p, i) => {
          if (p?.sessionId && p.sessionId === sid) {
            curSt.setPaneSession(i, null);
            curSt.setPaneMessages(i, []);
          }
        });
      }
      if (isLoaded) {
        refreshProjectSessions(hash);
      } else if ((useStore.getState().pinnedSessions || []).includes(sid)) {
        void useStore.getState().hydratePinned({ includeMeta: true, projectHash: hash });
      }
    } catch (err) {
      if (isLoaded) {
        useStore.setState((cur) => ({
          sessionsByProject: { ...cur.sessionsByProject, [hash]: prevList },
        }));
        useStore.getState().syncProjectArchivedCount(hash, prevList);
      } else {
        useStore.getState().adjustProjectArchivedCount(hash, nextArchived ? -1 : 1);
      }
      if (prevPinnedMeta) {
        useStore.getState().patchPinnedSessionMeta(sid, { archived: !!prevPinnedMeta.archived });
      }
      notifySidebarError('归档失败：' + (err?.message || '请重试'));
    }
  };
  const handleFork = async (session, project) => {
    const isRunning = useStore.getState().runningSessionIds.has(session.sessionId);
    const openForkedInPane = (fork) => {
      const st = useStore.getState();
      if (st.splitMode) {
        const idx = st.activeTabIndex;
        st.setPaneSession(idx, fork);
        st.fetchMessages(fork.sessionId, fork.projectHash, { tab: idx });
      } else {
        st.setPaneCount(2, { equalWeights: true });
        st.setPaneSession(1, fork);
        st.setActiveTabIndex(1);
        st.fetchMessages(fork.sessionId, fork.projectHash, { tab: 1 });
      }
    };
    await triggerForkFlow({
      session,
      project,
      anchor: null,
      isRunning,
      confirmText: '继续分支',
      failPrefix: '分支失败：',
      onForkStart: (sid) => setForking(sid),
      onForkEnd: () => setForking(null),
      onInPlaceSuccess: ({ newSessionId, title }) => {
        const fork = {
          sessionId: newSessionId,
          projectHash: session.projectHash,
          projectPath: session.projectPath,
          firstPrompt: session.firstPrompt,
          model: session.model,
          messageCount: session.messageCount,
        };
        const st = useStore.getState();
        adoptFork(st, session, newSessionId, title);
        selectProjectIfNeeded(project);
        refreshProjectSessions(session.projectHash);
        openForkedInPane(fork);
      },
      onWorktreeSuccess: async ({ newSessionId, title, projectHash: wtHash, projectPath: wtPath, worktree }) => {
        const st = useStore.getState();
        adoptFork(st, session, newSessionId, title);
        await st.fetchProjects();
        const stAfter = useStore.getState();
        stAfter.ensureProjectExpanded(wtHash);
        stAfter.fetchSessions(wtHash, { silent: true });
        stAfter.fetchSessionsForPanel(wtHash);
        const wtProj = stAfter.projects.find((p) => p.hash === wtHash)
          || { hash: wtHash, path: wtPath, isWorktree: true, sessionCount: 1, lastActivity: new Date().toISOString() };
        selectProjectIfNeeded(wtProj);
        const fork = {
          sessionId: newSessionId,
          projectHash: wtHash,
          projectPath: wtPath,
          cwd: wtPath,
          firstPrompt: session.firstPrompt,
          model: session.model,
          messageCount: session.messageCount,
          isWorktree: true,
          worktreeBranch: worktree?.branch || null,
        };
        openForkedInPane(fork);
        stAfter.showWorktreeNotice(
          worktree?.branch ? `已在独立分支 ${worktree.branch} 创建分叉会话` : '已在独立工作树创建分叉会话',
        );
      },
    });
  };

  // ── 删除 + 撤销倒计时(原 SessionList 逻辑)。落实时机新语义(G22):
  //    倒计时结束 / 收起该项目(flushPendingForProject) / beforeunload / 卸载兜底。
  //    面板常驻不再随切项目卸载,原"卸载即落实"不够,补前两者;卸载兜底留给手机
  //    抽屉页切走等真卸载场景(幂等:flush 前先从列表摘除)。
  const [pendingDeletes, setPendingDeletes] = useState([]);
  const pendingDeletesRef = useRef([]);
  pendingDeletesRef.current = pendingDeletes;

  const reallyDelete = async (session) => {
    const res = await deleteSessionPermanently(session, {
      finalizeSessionAgentsFn: finalizeSessionAgents,
      refreshProjectSessions,
      fallbackToParent: false,
    });
    if (!res.ok) {
      confirmDialog('删除失败：' + (res.error || '未知错误'));
    }
  };
  const handleDelete = (session) => {
    const sid = session.sessionId;
    if (pendingDeletesRef.current.some((p) => p.session.sessionId === sid)) return;
    useStore.getState().markSessionDeleting?.(sid); // r196:撤销窗口里后台排空不发这个会话的排队
    completionTracker.forget(sid); // r11-p2-3b:会话移除即清"完成未读"边沿态(不留孤儿)
    const st = useStore.getState();
    const panes2 = [];
    (st.paneSessions || []).forEach((p, i) => {
      if (p?.sessionId && p.sessionId === sid) {
        panes2.push(i);
        st.setPaneSession(i, null);
        st.setPaneMessages(i, []);
      }
    });
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      const cur = pendingDeletesRef.current.find((p) => p.session.sessionId === sid);
      if (!cur) { clearInterval(timer); return; }
      const left = Math.ceil((cur.deadline - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(timer);
        setPendingDeletes((arr) => arr.filter((p) => p.session.sessionId !== sid));
        reallyDelete(cur.session);
      } else if (left !== cur.secondsLeft) {
        setPendingDeletes((arr) => arr.map((p) => (p.session.sessionId === sid ? { ...p, secondsLeft: left } : p)));
      }
    }, 200);
    // r352 M12: 向共享删除模块登记撤销取消钩子，监控抽屉立即删除时可自动撤掉侧栏倒计时避免双删撞 404
    registerPendingUndoCanceller(sid, () => {
      clearInterval(timer);
      setPendingDeletes((arr) => arr.filter((p) => p.session.sessionId !== sid));
    });
    setPendingDeletes((arr) => [...arr, { session, panes: panes2, timer, deadline, secondsLeft: 5 }]);
  };
  const undoDelete = (sid) => {
    const p = pendingDeletesRef.current.find((x) => x.session.sessionId === sid);
    if (!p) return;
    cancelPendingUndo(sid);
    clearInterval(p.timer);
    setPendingDeletes((arr) => arr.filter((x) => x.session.sessionId !== sid));
    useStore.getState().unmarkSessionDeleting?.(sid); // r196
    const st = useStore.getState();
    // r26-I10:删除时记下的 pane 下标在撤销时可能已不可见(期间关了窗格,paneCount
    // 变小)——setPaneSession 只夹到硬上限 5,不夹 paneCount,会写进不可见槽(孤儿
    // pane:会话回来了但用户看不见)。夹到 paneCount-1。
    p.panes.forEach((i) => {
      const idx = clampPaneIndex(i, st.paneCount);
      st.setPaneSession(idx, p.session);
      st.fetchMessages(p.session.sessionId, p.session.projectHash, { tab: idx, silent: true });
    });
  };
  // r302: 四区删除撤销载体完整公式（单列表可见 ∨ 主工作区展开 ∨ 置顶工作区展开 ∨ 置顶单会话可见，且工作区未隐藏）
  const hasDeleteCarrier = (session, override = {}) => {
    const st = useStore.getState();
    const hiddenSet = override.hidden ?? hiddenRef.current;
    const h = session?.projectHash;
    if (h && hiddenSet?.has(h)) return false;
    const gm = override.groupMode ?? st.sidebarView?.groupMode ?? 'project';
    const exp = override.expandedProjects ?? st.expandedProjects ?? EMPTY_ARRAY;
    const pinCollapsed = override.pinnedSectionCollapsed ?? st.pinnedSectionCollapsed;
    const pinProjs = override.pinnedProjects ?? st.pinnedProjects ?? EMPTY_ARRAY;
    const pinExp = override.pinnedExpandedProjects ?? st.pinnedExpandedProjects ?? EMPTY_ARRAY;
    const pinSess = override.pinnedSessions ?? st.pinnedSessions ?? EMPTY_ARRAY;
    const singleHashes = override.singleVisibleHashes ?? visibleHashesRef.current;
    const sid = session?.sessionId;
    if (gm === 'single' && h && singleHashes.has(h)) return true;
    if (gm !== 'single' && h && exp.includes(h)) return true;
    if (!pinCollapsed && h && pinProjs.includes(h) && pinExp.includes(h)) return true;
    if (!pinCollapsed && sid && pinSess.includes(sid)) return true;
    return false;
  };
  const flushOrphanedPendingDeletes = (override = {}) => {
    const orphaned = pendingDeletesRef.current.filter((p) => !hasDeleteCarrier(p.session, override));
    if (!orphaned.length) return;
    const orphanIds = new Set(orphaned.map((p) => p.session.sessionId));
    setPendingDeletes((arr) => arr.filter((p) => !orphanIds.has(p.session.sessionId)));
    orphaned.forEach((p) => { clearInterval(p.timer); reallyDelete(p.session); });
  };
  // 收起项目组时立即落实失去全部载体的待删（撤销条随载体全部消失而无法恢复）。
  const flushPendingForProject = (projectHash) => {
    const st = useStore.getState();
    flushOrphanedPendingDeletes({
      expandedProjects: (st.expandedProjects || []).filter((h) => h !== projectHash),
    });
  };
  // 单列表切回按工作区模式时，检查并落实失去全部载体的待删项
  const prevGroupModeRef = useRef(view.groupMode);
  useEffect(() => {
    const prev = prevGroupModeRef.current;
    prevGroupModeRef.current = view.groupMode;
    if (prev === 'single' && view.groupMode !== 'single') {
      flushOrphanedPendingDeletes({ groupMode: view.groupMode });
    }
  }, [view.groupMode]);
  // beforeunload / 卸载兜底:剩余 pending 全部落实(keepalive fetch)。两处共用同一
  // flush,先摘列表保证幂等。
  // r26-I5:原来 DELETE 排在 stopSessionProcs(...).then 之后 —— 没有 keepalive 的
  // stopSessionProcs 在页面卸载瞬间被浏览器掐死,then 永不执行,DELETE 根本发不出
  // (会话没删掉,下次启动又冒出来)。前置核实结论:服务端 DELETE 会话路由自带兜底
  // (sessions.js 删除分支在 unlink 前 await closePersistentForSession 停掉该会话全部
  // 在跑/常驻进程),所以卸载路径跳过客户端停进程,直接发 keepalive DELETE ——
  // keepalive 请求由浏览器代理完成,不依赖 JS 存活。正常路径(reallyDelete)不受影响,
  // 那里先停进程再删仍是对的(删除响应快、撤销窗内进程即停)。
  const flushAllPending = () => {
    const all = pendingDeletesRef.current;
    if (!all.length) return;
    pendingDeletesRef.current = [];
    all.forEach((p) => {
      clearInterval(p.timer);
      useStore.getState().markSessionDeleting?.(p.session.sessionId); // r196
      useStore.getState().clearQueue?.(p.session.sessionId);
      removeInputHistory(localStorage, p.session.sessionId); // r149 S5:同 reallyDelete
      dropRetained(p.session.sessionId); // r182:同 reallyDelete
      fetch(
        `/api/sessions/${p.session.sessionId}?projectHash=${encodeURIComponent(p.session.projectHash)}`,
        { method: 'DELETE', keepalive: true },
      ).catch(() => {});
    });
  };
  useEffect(() => {
    window.addEventListener('beforeunload', flushAllPending);
    return () => {
      window.removeEventListener('beforeunload', flushAllPending);
      flushAllPending(); // 卸载兜底(手机抽屉页切走等)
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const pendingIds = useMemo(() => new Set(pendingDeletes.map((p) => p.session.sessionId)), [pendingDeletes]);

  // ── r295 / r363 M2: 批量多选归档与删除会话（跨工作区支持；公网受限 Fail-Closed 禁用） ──
  const ms = useMultiSelect();
  const [batchOp, setBatchOp] = useState(null); // null | 'archive' | 'delete'
  const batchBusyRef = useRef(false);
  const sessionMetaRef = useRef(new Map());
  const sessKey = (s) => `${s?.projectHash || ''}::${s?.sessionId || ''}`;
  const parseSessKey = (key) => {
    const idx = key.indexOf('::');
    return idx >= 0
      ? { projectHash: key.slice(0, idx), sessionId: key.slice(idx + 2) }
      : { projectHash: '', sessionId: key };
  };
  const resolveSessionByKey = (key) => {
    const { projectHash, sessionId } = parseSessKey(key);
    const st = useStore.getState();
    const list = projectHash ? st.sessionsByProject?.[projectHash] : null;
    const fromStore = Array.isArray(list) ? list.find((s) => s.sessionId === sessionId) : null;
    return fromStore || st.pinnedSessionMeta?.[sessionId] || sessionMetaRef.current.get(key) || { sessionId, projectHash };
  };
  const toggleSessionSelect = (session) => {
    if (!session?.sessionId || session.draft || session.accessDenied) return;
    const key = sessKey(session);
    sessionMetaRef.current.set(key, session);
    ms.toggle(key);
  };
  const exitBatchSelect = useCallback(() => {
    if (ms.busy) return;
    if (batchBusyRef.current) return;
    ms.exit();
    sessionMetaRef.current.clear();
  }, [ms.busy, ms.exit]);

  const batchArchiveIsRestore = useMemo(() => {
    if (sidebarFilters.archivedOnly) return true;
    if (ms.selected.size === 0) return false;
    for (const key of ms.selected) {
      const s = resolveSessionByKey(key);
      if (s?.archived !== true) return false;
    }
    return true;
  }, [sidebarFilters.archivedOnly, ms.selected, sessionsByProject, pinnedSessionMeta]);

  const formatBatchFailedNotice = (actionLabel, succeededCount, failedList) => {
    const details = failedList
      .slice(0, 5)
      .map((f) => {
        const key = f?.projectHash && f?.sessionId ? `${f.projectHash}::${f.sessionId}` : '';
        const name = key ? (titleOf(resolveSessionByKey(key)) || f.sessionId) : '非法条目';
        const reason = f?.error || f?.code || '失败';
        return `${name}（${reason}）`;
      })
      .join('；');
    const suffix = failedList.length > 5 ? `…等共 ${failedList.length} 条` : '';
    return `${actionLabel}完成：成功 ${succeededCount} 条，失败 ${failedList.length} 条：${details}${suffix}`;
  };

  const handleBatchArchive = async () => {
    if (isSidebarRestricted || batchBusyRef.current || ms.busy || ms.selected.size === 0) return;
    const selectedKeys = [...ms.selected];
    const targetArchived = !batchArchiveIsRestore;
    const actionLabel = targetArchived ? '批量归档' : '批量取消归档';
    const items = selectedKeys.map((key) => {
      const { projectHash, sessionId } = parseSessKey(key);
      const meta = resolveSessionByKey(key);
      return {
        projectHash: projectHash || meta?.projectHash || '',
        sessionId: sessionId || meta?.sessionId || '',
      };
    });
    batchBusyRef.current = true;
    setBatchOp('archive');
    setSidebarNotice('');
    try {
      const r = await fetch('/api/sessions/batch-archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, archived: targetArchived }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setSidebarNotice(`${actionLabel}失败：${data?.error || `HTTP ${r.status}`}`);
        return;
      }
      const succeeded = Array.isArray(data.succeeded) ? data.succeeded : [];
      const failed = Array.isArray(data.failed) ? data.failed : [];
      const touchedHashes = new Set();

      if (succeeded.length > 0) {
        const byHash = new Map();
        for (const item of succeeded) {
          if (!item?.projectHash || !item?.sessionId) continue;
          touchedHashes.add(item.projectHash);
          if (!byHash.has(item.projectHash)) byHash.set(item.projectHash, new Set());
          byHash.get(item.projectHash).add(item.sessionId.toLowerCase());
          useStore.getState().patchPinnedSessionMeta(item.sessionId, { archived: targetArchived });
        }
        for (const [hash, sidLowSet] of byHash.entries()) {
          const curList = useStore.getState().sessionsByProject?.[hash];
          if (Array.isArray(curList)) {
            const updated = curList.map((s) => (
              s?.sessionId && sidLowSet.has(s.sessionId.toLowerCase())
                ? { ...s, archived: targetArchived }
                : s
            ));
            useStore.setState((cur) => ({
              sessionsByProject: { ...cur.sessionsByProject, [hash]: updated },
            }));
            useStore.getState().syncProjectArchivedCount(hash, updated);
          } else {
            useStore.getState().adjustProjectArchivedCount(hash, targetArchived ? sidLowSet.size : -sidLowSet.size);
          }
        }
        for (const hash of touchedHashes) {
          if (Array.isArray(useStore.getState().sessionsByProject?.[hash])) {
            refreshProjectSessions(hash);
          }
        }
        void fetchProjects();
      }

      if (failed.length > 0) {
        const selectedByLow = new Map(selectedKeys.map((k) => [k.toLowerCase(), k]));
        const validFailedKeys = failed
          .filter((f) => typeof f?.projectHash === 'string' && f.projectHash && typeof f?.sessionId === 'string' && f.sessionId)
          .map((f) => {
            const rawKey = `${f.projectHash}::${f.sessionId}`;
            return selectedByLow.get(rawKey.toLowerCase()) || rawKey;
          });
        setSidebarNotice(formatBatchFailedNotice(actionLabel, succeeded.length, failed));
        if (validFailedKeys.length > 0) {
          ms.setAll(validFailedKeys);
        } else {
          ms.exit();
          sessionMetaRef.current.clear();
        }
      } else {
        ms.exit();
        sessionMetaRef.current.clear();
      }
    } catch (err) {
      setSidebarNotice(`${actionLabel}失败：${err?.message || '网络异常，请重试'}`);
    } finally {
      batchBusyRef.current = false;
      setBatchOp(null);
    }
  };

  const handleBatchDelete = async () => {
    if (isSidebarRestricted || batchBusyRef.current || ms.busy || ms.selected.size === 0) return;
    const selectedKeys = [...ms.selected];
    const nameOf = (key) => {
      const s = resolveSessionByKey(key);
      return titleOf(s) || s.sessionId || key;
    };
    const labels = selectedKeys.map(nameOf);
    const preview = labels.slice(0, 8).join('\n') + (labels.length > 8 ? `\n…等共 ${labels.length} 个` : '');
    if (!(await confirmDialog(`删除所选 ${selectedKeys.length} 个会话?\n\n${preview}\n\n删除后不可恢复。`, { danger: true, confirmText: '删除' }))) {
      return;
    }

    const items = selectedKeys.map((key) => {
      const { projectHash, sessionId } = parseSessKey(key);
      const meta = resolveSessionByKey(key);
      return {
        projectHash: projectHash || meta?.projectHash || '',
        sessionId: sessionId || meta?.sessionId || '',
      };
    });

    const targetSids = items.map((x) => x.sessionId).filter(Boolean);
    batchBusyRef.current = true;
    setBatchOp('delete');
    setSidebarNotice('');
    useStore.getState().markSessionDeleting?.(targetSids);
    try {
      const r = await fetch('/api/sessions/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setSidebarNotice(`批量删除失败：${data?.error || `HTTP ${r.status}`}`);
        return;
      }
      const succeeded = Array.isArray(data.succeeded) ? data.succeeded : [];
      const failed = Array.isArray(data.failed) ? data.failed : [];
      const touchedHashes = new Set();

      if (succeeded.length > 0) {
        const st = useStore.getState();
        const delIds = succeeded.map((x) => x.sessionId).filter(Boolean);
        const delLowSet = new Set(delIds.map((id) => id.toLowerCase()));
        markSessionsRecentlyDeleted(delIds);

        for (const item of succeeded) {
          const sid = item.sessionId;
          if (!sid) continue;
          const sidLow = sid.toLowerCase();
          const pending = pendingDeletesRef.current.find((p) => p.session?.sessionId?.toLowerCase() === sidLow);
          if (pending) {
            clearInterval(pending.timer);
            setPendingDeletes((arr) => arr.filter((p) => p.session?.sessionId?.toLowerCase() !== sidLow));
          }
          cancelPendingUndo(sid);
          completionTracker.forget(sid);
          st.clearSessionStopped?.(sid);
          st.clearQueue?.(sid);
          st.clearRoundAbnormal?.(sid);
          removeInputHistory(localStorage, sid);
          dropRetained(sid);
          try { sessionHistoryCache.invalidateSession(sid, item.projectHash); } catch {}
          try { finalizeSessionAgents(sid); } catch {}
          try { useStreamProgressStore.getState().clearSessionProgress(sid); } catch {}
        }

        st.clearSdkSessionStateForIds?.(delIds);
        st.removePinnedSessionMeta?.(delIds);

        // 同步清理 sideBranchesById 与正在查看被删会话子代理的 viewingAgentByTab / viewingAgent
        useStore.setState((prev) => {
          const patch = {};
          if (prev.sideBranchesById && typeof prev.sideBranchesById === 'object') {
            let branchChanged = false;
            const nextBranches = { ...prev.sideBranchesById };
            for (const k of Object.keys(nextBranches)) {
              if (delLowSet.has(k.toLowerCase())) {
                delete nextBranches[k];
                branchChanged = true;
              }
            }
            if (branchChanged) patch.sideBranchesById = nextBranches;
          }
          if (prev.viewingAgentByTab && typeof prev.viewingAgentByTab === 'object') {
            let viewingChanged = false;
            const nextViewing = { ...prev.viewingAgentByTab };
            for (const [tabKey, aid] of Object.entries(nextViewing)) {
              if (!aid) continue;
              const ag = prev.activeAgents?.[aid];
              const paneSess = prev.paneSessions?.[Number(tabKey)];
              const agHit = typeof ag?.sessionId === 'string' && delLowSet.has(ag.sessionId.toLowerCase());
              const paneHit = typeof paneSess?.sessionId === 'string' && delLowSet.has(paneSess.sessionId.toLowerCase());
              if (agHit || paneHit) {
                nextViewing[tabKey] = null;
                viewingChanged = true;
              }
            }
            if (viewingChanged) patch.viewingAgentByTab = nextViewing;
          }
          if (typeof prev.viewingAgent?.sessionId === 'string' && delLowSet.has(prev.viewingAgent.sessionId.toLowerCase())) {
            patch.viewingAgent = null;
          }
          return Object.keys(patch).length > 0 ? patch : prev;
        });

        // 重置任何打开了被删除会话的窗格
        const stPane = useStore.getState();
        if (Array.isArray(stPane.paneSessions)) {
          stPane.paneSessions.forEach((p, idx) => {
            if (p?.sessionId && delLowSet.has(p.sessionId.toLowerCase())) {
              stPane.setViewingAgent?.(idx, null);
              stPane.setPaneSession?.(idx, null);
              stPane.setPaneMessages?.(idx, []);
            }
          });
        }

        const byHash = new Map();
        for (const item of succeeded) {
          if (!item?.projectHash) continue;
          touchedHashes.add(item.projectHash);
          if (!byHash.has(item.projectHash)) byHash.set(item.projectHash, []);
          byHash.get(item.projectHash).push(item);
        }
        for (const [hash, deletedInHash] of byHash.entries()) {
          const curList = useStore.getState().sessionsByProject?.[hash];
          if (Array.isArray(curList)) {
            const updated = curList.filter((s) => !s?.sessionId || !delLowSet.has(s.sessionId.toLowerCase()));
            useStore.setState((s) => ({
              sessionsByProject: { ...s.sessionsByProject, [hash]: updated },
            }));
            useStore.getState().syncProjectArchivedCount(hash, updated);
          } else {
            const archDelta = deletedInHash.filter((x) => {
              const meta = resolveSessionByKey(`${hash}::${x.sessionId}`);
              return meta?.archived === true;
            }).length;
            if (archDelta > 0) useStore.getState().adjustProjectArchivedCount(hash, -archDelta);
          }
        }
        for (const hash of touchedHashes) {
          if (Array.isArray(useStore.getState().sessionsByProject?.[hash])) {
            refreshProjectSessions(hash);
          }
        }
        void fetchProjects();
      }

      if (failed.length > 0) {
        const selectedByLow = new Map(selectedKeys.map((k) => [k.toLowerCase(), k]));
        const validFailedKeys = failed
          .filter((f) => typeof f?.projectHash === 'string' && f.projectHash && typeof f?.sessionId === 'string' && f.sessionId)
          .map((f) => {
            const rawKey = `${f.projectHash}::${f.sessionId}`;
            return selectedByLow.get(rawKey.toLowerCase()) || rawKey;
          });
        setSidebarNotice(formatBatchFailedNotice('批量删除', succeeded.length, failed));
        if (validFailedKeys.length > 0) {
          ms.setAll(validFailedKeys);
        } else {
          ms.exit();
          sessionMetaRef.current.clear();
        }
      } else {
        ms.exit();
        sessionMetaRef.current.clear();
      }
    } catch (err) {
      setSidebarNotice(`批量删除失败：${err?.message || '网络异常，请重试'}`);
    } finally {
      useStore.getState().unmarkSessionDeleting?.(targetSids);
      batchBusyRef.current = false;
      setBatchOp(null);
    }
  };

  // ── r363 M2: 侧栏顶部「待处理」会话收拢（含未展开工作区与纯 WS requires_action 兜底） ──
  const pendingSessions = useMemo(() => computePendingSessions({
    projects,
    sessionsByProject,
    pinnedSessionMeta,
    paneSessions,
    runningSessionIds,
    pendingPermissions,
    unreadEntries,
    sdkSessionStateBySid,
    sdkIdleExplicitBySid,
    customTitles,
    autoTitles,
    titleOf,
    formatProjectName: formatPathShort,
  }), [
    projects, sessionsByProject, pinnedSessionMeta, paneSessions,
    runningSessionIds, pendingPermissions, unreadEntries,
    sdkSessionStateBySid, sdkIdleExplicitBySid, customTitles, autoTitles, titleOf,
  ]);

  const handleOpenPendingSession = useCallback((item) => {
    const sid = item?.sessionId;
    if (!sid) return;
    const st = useStore.getState();
    let projectHash = item.projectHash || null;
    if (!projectHash) {
      const fromPinned = st.pinnedSessionMeta?.[sid]?.projectHash;
      if (fromPinned) projectHash = fromPinned;
    }
    if (!projectHash) {
      for (const p of (st.paneSessions || [])) {
        if (p?.sessionId === sid && p.projectHash) { projectHash = p.projectHash; break; }
      }
    }
    if (!projectHash) {
      for (const [h, list] of Object.entries(st.sessionsByProject || {})) {
        if (Array.isArray(list) && list.some((s) => s?.sessionId === sid)) { projectHash = h; break; }
      }
    }
    if (!projectHash && item.projectPath) {
      const normP = normalizeWorkspacePathForCompare(item.projectPath);
      const hitProj = (st.projects || []).find((p) => p?.path && normalizeWorkspacePathForCompare(p.path) === normP);
      if (hitProj) projectHash = hitProj.hash;
    }
    if (!projectHash) {
      void fetchProjects();
      notifySidebarError('正在同步该会话所属工作区，请稍后再试');
      return;
    }

    completionTracker.markRead(sid);
    const proj = (st.projects || []).find((p) => p.hash === projectHash)
      || { hash: projectHash, path: item.projectPath || '' };
    const known = item.session
      || (st.sessionsByProject?.[projectHash] || []).find((s) => s?.sessionId === sid)
      || st.pinnedSessionMeta?.[sid]
      || null;
    const targetSession = known || {
      sessionId: sid,
      projectHash,
      projectPath: proj.path || item.projectPath || '',
      firstPrompt: item.title || '',
    };
    handleSelect(targetSession, proj);
    if (!known) {
      void st.fetchSessionsForPanel?.(projectHash);
    }
  }, [fetchProjects, handleSelect]);

  const handleToggleUnread = (session) => {
    const sid = session?.sessionId;
    if (!sid) return;
    if (completionTracker.has(sid)) {
      completionTracker.markRead(sid);
      return;
    }
    const st = useStore.getState();
    if (st.runningSessionIds?.has(sid)) return;
    const activeSess = st.paneSessions?.[st.activeTabIndex] || null;
    const isCurrentlySelected = activeSess?.sessionId === sid;
    const hash = session.projectHash
      || st.pinnedSessionMeta?.[sid]?.projectHash
      || st.selectedProject?.hash
      || '';
    completionTracker.markManualUnread(sid, hash, { isSelected: isCurrentlySelected });
  };

  const handleOpenSplit = (session, project) => {
    const sid = session?.sessionId;
    if (!sid) return;
    pickSeqRef.current += 1;
    const st = useStore.getState();
    const paneCount = Math.max(1, Math.min(6, st.paneCount || 1));
    const panes = st.paneSessions || [];
    const existingIdx = panes.slice(0, paneCount).findIndex((p, idx) => {
      if (p?.sessionId !== sid) return false;
      if (st.viewingAgentByTab?.[idx]) return false;
      const pid = st.paneIds?.[idx];
      if (pid && st.subagentSplitPaneIds?.[pid]) return false;
      return true;
    });
    if (existingIdx >= 0) {
      if (project?.hash) selectProjectIfNeeded(project);
      st.setActiveTabIndex(existingIdx);
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cgui:exit-panel-expand'));
      return;
    }
    const fullSess = {
      ...session,
      projectHash: session.projectHash || project?.hash || '',
      projectPath: session.projectPath || project?.path || '',
    };
    const emptyIdx = panes.slice(0, paneCount).findIndex((p) => !p);
    let targetIdx;
    let expandedPane = false;
    if (emptyIdx >= 0) {
      targetIdx = emptyIdx;
    } else if (paneCount < 6) {
      targetIdx = paneCount;
      expandedPane = true;
      st.setPaneCount(paneCount + 1, { equalWeights: true });
    } else {
      targetIdx = Math.max(0, Math.min(paneCount - 1, st.activeTabIndex ?? (paneCount - 1)));
    }
    if (project?.hash) selectProjectIfNeeded(project);
    st.setPaneSession(targetIdx, fullSess);
    st.setViewingAgent(targetIdx, null);
    st.setActiveTabIndex(targetIdx);
    if (fullSess.projectHash) {
      st.fetchMessages(fullSess.sessionId, fullSess.projectHash, { tab: targetIdx });
    }
    if (!expandedPane && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('cgui:exit-panel-expand'));
    }
  };

  const handleCreateSideBranch = (session, project) => {
    const sid = session?.sessionId;
    const hash = session?.projectHash || project?.hash || '';
    if (!sid || !hash) return;
    const st = useStore.getState();
    if (!canCreateSideBranchByAuth(st.remoteAuth)) {
      st.showSideBranchNotice({ tone: 'warn', text: '当前公网访问模式不允许新建支线会话' });
      return;
    }
    st.openSideBranchDraft({
      parentSessionId: sid,
      projectHash: hash,
      projectPath: session?.projectPath || project?.path || '',
      parentTitle: titleOf(session),
    });
  };

  const handleOpenBranchSplit = (branchSession, project) => {
    if (!branchSession?.sessionId) return;
    const st = useStore.getState();
    st.openSessionInSplit(branchSession, {
      projectHash: branchSession.projectHash || project?.hash || '',
      projectPath: branchSession.projectPath || project?.path || '',
      role: 'side-branch',
    });
  };

  const handleOpenSubagentSplit = (parentSession, subagent) => {
    if (!parentSession?.sessionId || !subagent) return;
    useStore.getState().openSubagentInSplit(parentSession, subagent);
  };

  // ── r13-p2-1:SessionItem 的稳定回调(memo 前提)────────────────────────────
  const cbRef = useRef({});
  cbRef.current = {
    handleSelect, handleFork, handleArchive, handleDelete, handleToggleUnread,
    handleOpenSplit, togglePinSession, toggleSessionSelect,
    handleCreateSideBranch, handleOpenBranchSplit, handleOpenSubagentSplit,
  };
  const projRef = useRef(new Map());
  const boundRef = useRef(new Map());
  const branchChildrenCacheRef = useRef(new Map());
  const pinnedBranchChildrenCacheRef = useRef(new Map());
  const flatBranchChildrenCacheRef = useRef(new Map());
  const pinnedSingleBranchChildrenCacheRef = useRef(new Map());
  // 项目行元素 ref(按 hash 缓存,身份稳定):⋯ 菜单顶对齐 + r285 定位滚动只绑主工作区行。
  const projRowRefs = useRef(new Map());
  const projectRowRef = useCallback((hash) => {
    let r = projRowRefs.current.get(hash);
    if (!r) { r = { current: null }; projRowRefs.current.set(hash, r); }
    return r;
  }, []);
  // r302: 顶部置顶项目行独立 ref Map，绝不污染主列表 projRowRefs（守护 r285 顶栏工作区定位）。
  const pinnedProjRowRefs = useRef(new Map());
  const pinnedProjectRowRef = useCallback((hash) => {
    let r = pinnedProjRowRefs.current.get(hash);
    if (!r) { r = { current: null }; pinnedProjRowRefs.current.set(hash, r); }
    return r;
  }, []);
  const resolveSessionProject = useCallback((sess, fallbackHash) => {
    const sessHash = typeof sess?.projectHash === 'string' && sess.projectHash ? sess.projectHash : '';
    if (sessHash && sessHash !== fallbackHash) {
      const fromRef = projRef.current.get(sessHash);
      if (fromRef) return fromRef;
      const fromStore = (useStore.getState().projects || []).find((p) => p?.hash === sessHash);
      if (fromStore) return fromStore;
      return { hash: sessHash, path: sess?.projectPath || '' };
    }
    return projRef.current.get(fallbackHash);
  }, []);
  const bindRow = useCallback((project) => {
    const hash = project?.hash || '';
    projRef.current.set(hash, project);
    let b = boundRef.current.get(hash);
    if (!b) {
      b = {
        onSelect: (sess) => cbRef.current.handleSelect(sess, resolveSessionProject(sess, hash)),
        onFork: (sess) => cbRef.current.handleFork(sess, resolveSessionProject(sess, hash)),
        onArchive: (sess) => cbRef.current.handleArchive(sess),
        onDelete: (sess) => cbRef.current.handleDelete(sess),
        onToggleUnread: (sess) => cbRef.current.handleToggleUnread(sess),
        onOpenSplit: (sess) => cbRef.current.handleOpenSplit(sess, resolveSessionProject(sess, hash)),
        onTogglePin: (sessOrSid) => cbRef.current.togglePinSession(sessOrSid),
        onToggleSelect: (sess) => cbRef.current.toggleSessionSelect(sess),
        onCreateSideBranch: (sess) => cbRef.current.handleCreateSideBranch(sess, resolveSessionProject(sess, hash)),
        onOpenBranchSplit: (sess) => cbRef.current.handleOpenBranchSplit(sess, resolveSessionProject(sess, hash)),
        onOpenSubagentSplit: (parentSess, sub) => cbRef.current.handleOpenSubagentSplit(parentSess, sub),
      };
      boundRef.current.set(hash, b);
    }
    return b;
  }, [resolveSessionProject]);

  const flatRawSessions = useMemo(() => (view.groupMode === 'single'
    ? flattenSessionRows(sessionsByProject, singleCandidateHashes, null, { showArchived: sidebarFilters.archivedOnly })
      .filter((s) => !pendingIds.has(s.sessionId) && (!q || String(titleOf(s) || '').toLowerCase().includes(q)))
    : EMPTY_ARRAY), [view.groupMode, sessionsByProject, singleCandidateHashes, sidebarFilters.archivedOnly, pendingIds, q, titleOf]);
  const flatHiddenAutoCount = useMemo(() => {
    if (view.groupMode !== 'single' || showAutomationSessions) return 0;
    return flatRawSessions.filter((s) => s.isAutomation === true).length;
  }, [view.groupMode, showAutomationSessions, flatRawSessions]);
  // 拆分为基础前置过滤（隐藏自动化会话，不触发 forceExpandIds 自动展开）与显式筛选谓词（搜索/时间/状态筛选）
  const branchBasePredicate = useMemo(() => (
    !showAutomationSessions
      ? (sess) => sess?.accessDenied === true || sess?.isAutomation !== true
      : null
  ), [showAutomationSessions]);
  const branchCriteriaPredicate = useMemo(() => {
    const hasCriteriaFilter = Boolean(sidebarFilters.timeRange && sidebarFilters.timeRange !== 'all')
      || Boolean(sidebarFilters.statusFilter && sidebarFilters.statusFilter !== 'all');
    if (!hasCriteriaFilter) return null;
    return (sess) => filterSessionsByCriteria([sess], {
      filters: sidebarFilters,
      showAutomationSessions,
      runningSessionIds,
      pendingPermissionSessionIds,
      unreadSessionIds,
      xsPendingBySession,
      skipArchivedFilter: true,
    }).length > 0;
  }, [
    sidebarFilters, showAutomationSessions, runningSessionIds,
    pendingPermissionSessionIds, unreadSessionIds, xsPendingBySession,
  ]);

  // r359 P1-PINNED-DEDUPE-01: 顶部「置顶」分区实际展示的单会话小写 ID 集合（仅当顶部置顶区已渲染且非删除中才剔除重复项；
  // 归档/筛选未进顶部置顶区的置顶会话不在本集合中，绝不会被凭空隐藏；取消置顶后自动恢复回原项目列表）。
  const pinnedSingleShownIds = useMemo(() => {
    if (!hiddenLoaded) return EMPTY_SET;
    const list = pinnedView.sessions;
    if (!Array.isArray(list) || list.length === 0) return EMPTY_SET;
    const set = new Set();
    for (const s of list) {
      if (s?.sessionId && !pendingIds.has(s.sessionId)) set.add(String(s.sessionId).toLowerCase());
    }
    return set.size > 0 ? set : EMPTY_SET;
  }, [hiddenLoaded, pinnedView.sessions, pendingIds]);

  const flatNested = useMemo(() => {
    if (view.groupMode !== 'single') {
      return {
        topSessions: EMPTY_ARRAY,
        childrenByParent: new Map(),
        archivedParentBranchIds: new Set(),
        forceExpandIds: new Set(),
        excludedTopCount: 0,
      };
    }
    const combined = [];
    const seenIds = new Set();
    for (const h of singleCandidateHashes) {
      const list = sessionsByProject[h];
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        if (!s || pendingIds.has(s.sessionId)) continue;
        const low = String(s.sessionId || '').toLowerCase();
        if (!low || seenIds.has(low)) continue;
        seenIds.add(low);
        combined.push(s.projectHash ? s : { ...s, projectHash: h });
      }
    }
    // r366: 单列表模式补充跨 Worktree 支线子会话（Worktree 项目可能尚未单独加载进 sessionsByProject）
    if (sideBranchesById && typeof sideBranchesById === 'object') {
      const storeProjects = useStore.getState().projects || [];
      for (const b of Object.values(sideBranchesById)) {
        if (!b?.sessionId || !b.parentSessionId || pendingIds.has(b.sessionId)) continue;
        const bLow = String(b.sessionId).toLowerCase();
        if (seenIds.has(bLow)) continue;
        const parentPh = resolveParentProjectHash(b);
        const branchPh = resolveBranchProjectHash(b);
        if (!parentPh || !branchPh || parentPh === branchPh) continue;
        if (!seenIds.has(String(b.parentSessionId).toLowerCase())) continue;
        const fromChildList = Array.isArray(sessionsByProject[branchPh])
          ? sessionsByProject[branchPh].find((x) => x?.sessionId?.toLowerCase() === bLow)
          : null;
        const childProj = storeProjects.find((p) => p?.hash === branchPh);
        seenIds.add(bLow);
        combined.push(fromChildList
          ? (fromChildList.projectHash ? fromChildList : { ...fromChildList, projectHash: branchPh })
          : {
              sessionId: b.sessionId,
              projectHash: branchPh,
              projectPath: childProj?.path || '',
              firstPrompt: b.title || '',
              customTitle: b.title || '',
              lastActivity: b.updatedAt || b.createdAt || '',
              archived: false,
            });
      }
    }
    combined.sort((a, b) => (Date.parse(b.lastActivity || '') || 0) - (Date.parse(a.lastActivity || '') || 0));
    const nested = nestSideBranches({
      allSessions: combined,
      sideBranchesById,
      pinned: EMPTY_SET,
      query: q,
      titleOf,
      showArchived: sidebarFilters.archivedOnly,
      basePredicate: branchBasePredicate,
      predicate: branchCriteriaPredicate,
      prevChildrenCache: flatBranchChildrenCacheRef.current,
    });
    return excludeNestedSessions(nested, pinnedSingleShownIds);
  }, [
    view.groupMode, singleCandidateHashes, sessionsByProject, pendingIds, sideBranchesById,
    q, titleOf, sidebarFilters.archivedOnly, branchBasePredicate, branchCriteriaPredicate,
    pinnedSingleShownIds,
  ]);
  const flatSessions = flatNested.topSessions;

  // r366: 组装指定项目的会话集合：排除归属其他项目母会话的跨 Worktree 子会话，并合入跨 Worktree 归属本项目的子会话。
  const buildProjectSessionsForNesting = useCallback((hash, rawList) => {
    const list = Array.isArray(rawList) ? rawList : [];
    const seen = new Set();
    const out = [];
    for (const s of list) {
      if (!s || !s.sessionId || pendingIds.has(s.sessionId)) continue;
      const sidLow = String(s.sessionId).toLowerCase();
      const meta = sideBranchesById?.[sidLow] || sideBranchesById?.[s.sessionId] || null;
      if (meta && meta.parentSessionId) {
        const parentPh = resolveParentProjectHash(meta);
        if (parentPh && parentPh !== hash && !s.archived) {
          // 跨 Worktree 子会话由母项目侧栏归属，避免在 Worktree 原项目重复露出
          continue;
        }
      }
      seen.add(sidLow);
      out.push(s.projectHash ? s : { ...s, projectHash: hash });
    }
    if (sideBranchesById && typeof sideBranchesById === 'object') {
      const storeProjects = useStore.getState().projects || [];
      for (const b of Object.values(sideBranchesById)) {
        if (!b?.sessionId || !b.parentSessionId || pendingIds.has(b.sessionId)) continue;
        const parentPh = resolveParentProjectHash(b);
        const branchPh = resolveBranchProjectHash(b);
        if (parentPh !== hash || !branchPh || branchPh === hash) continue;
        const bLow = String(b.sessionId).toLowerCase();
        if (seen.has(bLow)) continue;
        const childList = sessionsByProject[branchPh];
        const loadedChild = Array.isArray(childList)
          ? childList.find((x) => x?.sessionId?.toLowerCase() === bLow)
          : null;
        const childProj = storeProjects.find((p) => p?.hash === branchPh);
        seen.add(bLow);
        out.push(loadedChild
          ? (loadedChild.projectHash ? loadedChild : { ...loadedChild, projectHash: branchPh })
          : {
              sessionId: b.sessionId,
              projectHash: branchPh,
              projectPath: childProj?.path || '',
              firstPrompt: b.title || '',
              customTitle: b.title || '',
              lastActivity: b.updatedAt || b.createdAt || '',
              archived: false,
            });
      }
    }
    return out;
  }, [pendingIds, sessionsByProject, sideBranchesById]);

  const pinnedSingleBranchMeta = useMemo(() => {
    const childrenBySid = new Map();
    const archivedParentBranchIds = new Set();
    const forceExpandIds = new Set();
    if (pinnedSectionCollapsed || !Array.isArray(pinnedView.sessions) || pinnedView.sessions.length === 0) {
      return { childrenBySid, archivedParentBranchIds, forceExpandIds };
    }
    const hashes = new Set();
    for (const s of pinnedView.sessions) {
      if (s?.projectHash && !s.accessDenied && !pendingIds.has(s.sessionId)) hashes.add(s.projectHash);
    }
    for (const hash of hashes) {
      const raw = sessionsByProject[hash];
      if (!Array.isArray(raw)) continue;
      const nonPending = buildProjectSessionsForNesting(hash, raw);
      const nested = nestSideBranches({
        allSessions: nonPending,
        sideBranchesById,
        pinned: EMPTY_SET,
        query: q,
        titleOf,
        showArchived: sidebarFilters.archivedOnly,
        basePredicate: branchBasePredicate,
        predicate: branchCriteriaPredicate,
        prevChildrenCache: pinnedSingleBranchChildrenCacheRef.current,
      });
      // r359: 若母会话与子支线同时置顶，从母会话挂接列表中剔除已单独置顶的子支线，避免置顶区内部重复出现；
      // 保留置顶母会话下挂未置顶子支线在搜索/筛选命中时的自动展开标识（r345 B16）。
      const deduped = excludeNestedSessions(nested, pinnedSingleShownIds);
      for (const [pid, kids] of deduped.childrenByParent) childrenBySid.set(pid, kids);
      for (const bid of deduped.archivedParentBranchIds) archivedParentBranchIds.add(bid);
      for (const fid of nested.forceExpandIds) {
        if (deduped.childrenByParent.has(fid)) forceExpandIds.add(fid);
      }
    }
    return { childrenBySid, archivedParentBranchIds, forceExpandIds };
  }, [
    pinnedSectionCollapsed, pinnedView.sessions, sessionsByProject, pendingIds, buildProjectSessionsForNesting,
    sideBranchesById, q, titleOf, sidebarFilters.archivedOnly, branchBasePredicate, branchCriteriaPredicate,
    pinnedSingleShownIds,
  ]);

  const computeGroupSessions = useCallback((projectList, openSet, cacheMap, excludeIds = null) => {
    const map = new Map();
    const hiddenAutoMap = new Map();
    const excludedPinnedMap = new Map();
    const childrenByHash = new Map();
    const archivedParentIdsByHash = new Map();
    const forceExpandByHash = new Map();

    for (const project of projectList) {
      const hash = project.hash;
      if (!openSet.has(hash)) continue;
      const rawSessions = sessionsByProject[hash];
      if (!Array.isArray(rawSessions)) continue;
      const effectiveArchived = sidebarFilters.archivedOnly || archivedOpen.has(hash);
      const nonPending = buildProjectSessionsForNesting(hash, rawSessions);
      const hiddenAuto = !showAutomationSessions
        ? nonPending.filter((s) => !!s.archived === !!effectiveArchived && s.isAutomation === true).length
        : 0;
      const nested = nestSideBranches({
        allSessions: nonPending,
        sideBranchesById,
        pinned: EMPTY_SET,
        query: q,
        titleOf,
        showArchived: effectiveArchived,
        basePredicate: branchBasePredicate,
        predicate: branchCriteriaPredicate,
        prevChildrenCache: cacheMap,
      });
      const deduped = excludeIds && excludeIds.size > 0
        ? excludeNestedSessions(nested, excludeIds)
        : nested;
      map.set(hash, deduped.topSessions);
      hiddenAutoMap.set(hash, hiddenAuto);
      if (deduped.excludedTopCount > 0) excludedPinnedMap.set(hash, deduped.excludedTopCount);
      childrenByHash.set(hash, deduped.childrenByParent);
      archivedParentIdsByHash.set(hash, deduped.archivedParentBranchIds);
      forceExpandByHash.set(hash, deduped.forceExpandIds);
    }
    return { map, hiddenAutoMap, excludedPinnedMap, childrenByHash, archivedParentIdsByHash, forceExpandByHash };
  }, [
    sessionsByProject, sideBranchesById, sidebarFilters.archivedOnly, archivedOpen, q, titleOf, buildProjectSessionsForNesting,
    showAutomationSessions, branchBasePredicate, branchCriteriaPredicate,
  ]);

  const {
    map: groupSessionsByHash,
    hiddenAutoMap: groupHiddenAutoByHash,
    excludedPinnedMap: groupExcludedPinnedByHash,
    childrenByHash: groupBranchChildrenByHash,
    archivedParentIdsByHash: groupArchivedParentBranchByHash,
    forceExpandByHash: groupForceExpandByHash,
  } = useMemo(
    () => (view.groupMode === 'single'
      ? { map: new Map(), hiddenAutoMap: new Map(), excludedPinnedMap: new Map(), childrenByHash: new Map(), archivedParentIdsByHash: new Map(), forceExpandByHash: new Map() }
      : computeGroupSessions(sortedRows, expandedSet, branchChildrenCacheRef.current, pinnedSingleShownIds)),
    [view.groupMode, computeGroupSessions, sortedRows, expandedSet, pinnedSingleShownIds],
  );
  const {
    map: pinnedGroupSessionsByHash,
    hiddenAutoMap: pinnedGroupHiddenAutoByHash,
    excludedPinnedMap: pinnedGroupExcludedPinnedByHash,
    childrenByHash: pinnedBranchChildrenByHash,
    archivedParentIdsByHash: pinnedArchivedParentBranchByHash,
    forceExpandByHash: pinnedForceExpandByHash,
  } = useMemo(
    () => (pinnedSectionCollapsed
      ? { map: new Map(), hiddenAutoMap: new Map(), excludedPinnedMap: new Map(), childrenByHash: new Map(), archivedParentIdsByHash: new Map(), forceExpandByHash: new Map() }
      : computeGroupSessions(pinnedView.projects, pinnedExpandedSet, pinnedBranchChildrenCacheRef.current, pinnedSingleShownIds)),
    [pinnedSectionCollapsed, computeGroupSessions, pinnedView.projects, pinnedExpandedSet, pinnedSingleShownIds],
  );

  // 三区可见会话采集与去重（置顶项目子列表 + 置顶单会话区 + 主列表/单列表），排除 draft / accessDenied / pendingIds
  const { keys: visibleSessionKeys, sessions: visibleSessions } = useMemo(() => {
    const pinnedProjectSessions = [];
    if (!pinnedSectionCollapsed) {
      for (const project of pinnedView.projects) {
        const list = pinnedGroupSessionsByHash.get(project.hash);
        if (list) pinnedProjectSessions.push(...list);
      }
    }
    const pinnedSingleSessions = !pinnedSectionCollapsed
      ? pinnedView.sessions.filter((s) => s && !s.accessDenied && !pendingIds.has(s.sessionId))
      : EMPTY_ARRAY;
    const mainSessions = [];
    if (view.groupMode === 'single') {
      mainSessions.push(...flatSessions);
    } else {
      for (const project of sortedRows) {
        const list = groupSessionsByHash.get(project.hash);
        if (list) mainSessions.push(...list);
      }
    }
    return collectVisibleSessionKeys({
      pinnedProjectSessions,
      pinnedSessions: pinnedSingleSessions,
      mainSessions,
      pendingIds,
      keyOf: sessKey,
    });
  }, [
    pinnedSectionCollapsed, pinnedView.projects, pinnedView.sessions, pinnedGroupSessionsByHash,
    view.groupMode, flatSessions, sortedRows, groupSessionsByHash, pendingIds,
  ]);
  useEffect(() => {
    if (!ms.selMode) return;
    for (const s of visibleSessions) sessionMetaRef.current.set(sessKey(s), s);
  }, [ms.selMode, visibleSessions]);

  const flatAccessEntry = useMemo(() => {
    for (const p of singleModeRows) {
      const e = errByProject[p.hash];
      if (e) return e;
    }
    return undefined;
  }, [singleModeRows, errByProject]);
  const enableShowAutomation = async () => {
    const res = await useStore.getState().putSidebarView({ showAutomationSessions: true });
    if (res && res.ok === false) notifySidebarError(res.error || '写入侧栏视图偏好失败，请重试');
  };
  const emptyHint = (fallback, entry, { hiddenAutoCount = 0 } = {}) => {
    if (entry) {
      const text = sessionEmptyHint({ accessError: entry?.hint, query: q, fallback });
      return (
        <span className="text-[var(--cg-warn-ink)]" title={entry.hint}>
          {text}
          {showAccessSettingsButton({ accessError: entry.hint, canOpenSettings: entry.canOpenSettings }) && (
            <button
              type="button"
              onClick={() => { fetch('/api/system/open-fda-settings', { method: 'POST' }).catch(() => {}); }}
              className="ml-1.5 px-2 py-0.5 rounded cg-tone-warn cg-tone-hover text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium align-middle"
              title="打开「系统设置 → 隐私与安全性 → 完全磁盘访问」；已勾选的先取消再重新勾选"
            >打开系统设置</button>
          )}
        </span>
      );
    }
    if (q) return '没有匹配的会话';
    if (!showAutomationSessions && hiddenAutoCount > 0) {
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>已隐藏 {hiddenAutoCount} 条自动化会话</span>
          <button
            type="button"
            onClick={() => void enableShowAutomation()}
            className="text-accent hover:underline font-medium"
          >
            显示自动化
          </button>
        </span>
      );
    }
    if (activeFilterTags.length > 0) {
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>没有符合当前筛选条件的会话</span>
          <button
            type="button"
            onClick={() => resetSidebarFilters()}
            className="text-accent hover:underline font-medium"
          >
            重置筛选
          </button>
        </span>
      );
    }
    return fallback;
  };

  // ── 添加项目(系统选择器/路径弹窗/cgui:add-project,原 ProjectList 逻辑原样)────
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [addPathInput, setAddPathInput] = useState('');
  const [addInitGit, setAddInitGit] = useState(false);
  const [addDirProbe, setAddDirProbe] = useState(null);
  const [addDirProbing, setAddDirProbing] = useState(false);
  const [addError, setAddError] = useState('');
  const [addingProject, setAddingProject] = useState(false);
  const addDialogMountedRef = useRef(true);
  const probeSeqRef = useRef(0);
  const probeTimerRef = useRef(null);
  const userTouchedInitGitRef = useRef(false);

  const fetchProjectDirProbe = useCallback(async (rawPath) => {
    const trimmed = String(rawPath || '').trim();
    if (!trimmed) return null;
    try {
      const r = await fetch(`/api/projects/probe-dir?path=${encodeURIComponent(trimmed)}`, { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json().catch(() => null);
      return d && typeof d === 'object' ? d : null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    addDialogMountedRef.current = true;
    return () => {
      addDialogMountedRef.current = false;
      if (probeTimerRef.current) {
        clearTimeout(probeTimerRef.current);
        probeTimerRef.current = null;
      }
    };
  }, []);

  // 弹窗关闭时重置目录探测与勾选状态；输入路径变化时防抖探测目录决定是否默认勾选初始化 Git
  useEffect(() => {
    if (!addDialogOpen) {
      if (probeTimerRef.current) {
        clearTimeout(probeTimerRef.current);
        probeTimerRef.current = null;
      }
      probeSeqRef.current += 1;
      userTouchedInitGitRef.current = false;
      setAddInitGit(false);
      setAddDirProbe(null);
      setAddDirProbing(false);
      return;
    }
    if (probeTimerRef.current) {
      clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    const trimmed = addPathInput.trim();
    const seq = ++probeSeqRef.current;
    if (!trimmed) {
      setAddDirProbe(null);
      setAddDirProbing(false);
      if (!userTouchedInitGitRef.current) setAddInitGit(false);
      return;
    }
    setAddDirProbing(true);
    probeTimerRef.current = setTimeout(async () => {
      probeTimerRef.current = null;
      const info = await fetchProjectDirProbe(trimmed);
      if (!addDialogMountedRef.current || seq !== probeSeqRef.current) return;
      setAddDirProbing(false);
      setAddDirProbe(info ? { ...info, path: trimmed } : null);
      if (!userTouchedInitGitRef.current) {
        setAddInitGit(Boolean(info?.defaultInitGit));
      }
    }, 180);
    return () => {
      if (probeTimerRef.current) {
        clearTimeout(probeTimerRef.current);
        probeTimerRef.current = null;
      }
    };
  }, [addDialogOpen, addPathInput, fetchProjectDirProbe]);

  // r147 K4:路径弹窗的 Esc 只关弹窗(同「取消」按钮)。挂 window 捕获、stopPropagation(同 ChatSearch
  // 等浮层):不拦的话焦点在输入框里按 Esc 会冒到 window 上的会话级监听 —— 生成中一击停掉整轮,
  // 弹窗反倒还开着。组字中的 Esc 是取消候选词;确认框开着时这一击归确认框。
  useEffect(() => {
    if (!addDialogOpen) return;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-confirm]')) return;
      e.preventDefault();
      e.stopPropagation();
      setAddDialogOpen(false);
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [addDialogOpen]);
  const isMobileLayout = typeof window !== 'undefined' && window.innerWidth < 768;
  const registerProjectPath = async (rawPath, opts = {}) => {
    const path = String(rawPath || '').trim();
    if (!path) return;
    // r249a:未信任的文件夹先确认;取消则不添加（绝不在信任确认前提前探测目录）
    if (!(await ensureWorkspaceTrusted(path))) return;
    setAddingProject(true);
    setAddError('');
    try {
      let effectiveInitGit = Boolean(opts.initGit);
      if (opts.fromPicker) {
        const pickerProbe = await fetchProjectDirProbe(path);
        if (pickerProbe?.defaultInitGit === true) {
          effectiveInitGit = await confirmDialog(
            '检测到所选文件夹为空目录，是否同时初始化 Git 仓库？',
            { confirmText: '同时初始化', cancelText: '仅添加工作区' },
          );
        } else {
          effectiveInitGit = false;
        }
      } else if (opts.resolveInitGitIfPending && !opts.userTouchedInitGit && opts.probedPath !== path) {
        // 弹窗提交时若防抖探测尚未落定且用户未手动改过勾选，即时探测一次；失败/超时/非 2xx 严格 fail-closed 为 false
        const latestProbe = await fetchProjectDirProbe(path);
        effectiveInitGit = Boolean(latestProbe?.defaultInitGit);
      }
      let r = await fetch('/api/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _addProject: path, _initGit: effectiveInitGit }),
      });
      let data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      if (data.needsCreate) {
        const ok = await confirmDialog(`文件夹不存在：\n${data.addedPath}\n\n是否新建该文件夹并作为工作区？`);
        if (!ok) { setAddDialogOpen(false); setAddPathInput(''); return; }
        r = await fetch('/api/settings', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ _addProject: path, _createDir: true, _initGit: effectiveInitGit }),
        });
        data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      }
      await fetchProjects();
      const fresh = useStore.getState().projects;
      const clean = data.addedPath || stripWorkspaceTrailingSlash(path) || '/';
      const cleanNorm = normalizeWorkspacePathForCompare(clean);
      if (data.addedHash) {
        setHidden((prev) => {
          if (!prev.has(data.addedHash)) return prev;
          const next = new Set(prev);
          next.delete(data.addedHash);
          persistHidden(next);
          return next;
        });
      }
      // r219:目录名只用服务端给的(addedHash 或列表里的条目),页面取不到真实路径、不再按路径自算。都没有(只在开发环境
      // 前后端版本不一致时出现)就重拉一次列表按 path 找,仍没有就不构造条目、不选中。
      let proj = (data.addedHash && fresh.find((p) => p.hash === data.addedHash))
        || fresh.find((p) => p?.path && normalizeWorkspacePathForCompare(p.path) === cleanNorm)
        || (data.addedHash ? { path: clean, hash: data.addedHash, sessionCount: 0, lastActivity: null } : null);
      if (!proj) {
        await fetchProjects();
        proj = useStore.getState().projects.find((p) => p?.path && normalizeWorkspacePathForCompare(p.path) === cleanNorm) || null;
      }
      // 单面板语义:添加成功 = 选中 + 展开该项目(旧版是切进其会话列表)。
      if (proj) {
        useStore.getState().setSelectedProject(proj);
        useStore.getState().fetchSessions(proj.hash, { silent: true });
        useStore.getState().ensureProjectExpanded(proj.hash);
        useStore.getState().fetchSessionsForPanel(proj.hash);
        if (proj.hash) {
          window.dispatchEvent(new CustomEvent('cgui:reveal-project', { detail: { hash: proj.hash } }));
        }
      }
      try {
        localStorage.setItem('cgui-picker-last-start', parentDirectoryOfPath(clean));
      } catch {}
      const gitState = data.gitState || (data.noGitHead ? 'legacy' : 'ok');
      if (data.gitInitError || gitState !== 'ok') {
        if (gitState === 'repoNoCommit') importGitState.set(clean, gitState);
        const reasonText = {
          gitMissing: '未检测到 git',
          timeout: 'git 命令超时',
          ownership: 'git 拒绝访问该仓库（属主与当前用户不一致）',
        }[data.gitCheckReason] || data.gitCheckDetail || '原因未知';
        useStore.getState().pushCompletionToast({
          sessionId: null,
          projectHash: data.addedHash || null,
          session: null,
          title: '已添加工作区',
          suffix: '提示',
          summary: data.gitInitError
            ? `初始化 Git 仓库失败（${data.gitInitError}），工作区已正常添加。`
            : gitState === 'repoNoCommit'
              ? '该目录所在的 git 仓库还没有任何提交。worktree 与回滚基线需要至少一个提交，侧栏横幅提供「创建基线提交」。'
              : gitState === 'notRepo'
                ? '该文件夹不是 git 仓库。worktree 与回滚基线不可用，侧栏横幅提供「立即初始化」。'
                : gitState === 'legacy'
                  ? '该文件夹不是 git 仓库或没有提交，worktree 与回滚基线不可用，详见侧栏横幅。'
                  : `git 检查未能完成（${reasonText}），未能判断该文件夹是否为 git 仓库。导入不受影响。`,
          ts: Date.now(),
        });
      }
      setAddDialogOpen(false);
      setAddPathInput('');
    } catch (err) {
      setAddError(err.message || '添加失败');
    } finally {
      setAddingProject(false);
    }
  };
  const openAddProject = async () => {
    let path = null;
    const lastStart = (() => {
      try { return localStorage.getItem('cgui-picker-last-start') || ''; } catch { return ''; }
    })();
    const isLocalHost = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
    if (isTauri() || (isLocalHost && !isMobileLayout)) {
      try {
        const data = await pickDirectory({ prompt: '选择工作区目录', startDir: lastStart || undefined });
        if (data.path === null) return;
        path = data.path;
      } catch {
        setAddDialogOpen(true);
        return;
      }
    }
    if (!path) {
      setAddDialogOpen(true);
      return;
    }
    await registerProjectPath(path, { fromPicker: true });
  };
  const submitAddProjectDialog = () => {
    if (addingProject || !addPathInput.trim()) return;
    registerProjectPath(addPathInput, {
      initGit: addInitGit,
      userTouchedInitGit: userTouchedInitGitRef.current,
      probedPath: addDirProbe?.path || '',
      resolveInitGitIfPending: true,
    });
  };
  const openAddProjectRef = useRef(openAddProject);
  openAddProjectRef.current = openAddProject;
  useEffect(() => {
    const f = () => openAddProjectRef.current?.();
    window.addEventListener('cgui:add-project', f);
    return () => window.removeEventListener('cgui:add-project', f);
  }, []);

  // ── 全局搜索命中跳转(原 ProjectList handlePickHit,选中链路走旧槽)────────────
  // 命中行自带 sessionId/projectHash —— 能切就【当场】切,不再等 fetchSessions 那一轮
  // 往返(原实现 await 之后才写会话:用户点一下要等一个网络回来才有反应,自动化也会
  // 读到"上一屏"的窗格身份)。列表对象优先(标题/路径/计数都全);列表里还没有这条会话
  // 时先用命中行 + 项目路径造最小对象顶上,列表回来后再用完整对象补齐 —— 只在窗格仍停
  // 在这条会话时补,绝不抢用户后来的选择。
  const handlePickHit = async (hit) => {
    const seq = ++pickSeqRef.current;
    const q0 = useStore.getState().searchQuery;
    let project = projects.find((p) => p.hash === hit.projectHash);
    if (!project) {
      // 工作区可能是在页面打开之后才新建的:重取一次列表再从最新快照里找
      try {
        await fetchProjects();
      } catch {
        // 重取失败按找不到处理,不留下未处理的 Promise 拒绝
      }
      project = (useStore.getState().projects || []).find((p) => p.hash === hit.projectHash);
      // 重取在飞期间用户又点了别的命中或改了/清空了搜索:旧续体不再打开,也不动搜索词
      if (seq !== pickSeqRef.current || useStore.getState().searchQuery !== q0) return;
    }
    if (project) {
      const st = useStore.getState();
      const sid = hit.sessionId;
      const hash = hit.projectHash;
      const apply = (obj, refetch = true) => {
        const cur = useStore.getState();
        // r26-I6:多窗格下不许恒抢 pane 0 —— 与 handleSelect 同款写聚焦窗格。
        if (cur.splitMode) {
          cur.setActiveTabSession(obj);
          if (refetch) cur.fetchMessages(sid, hash, { tab: cur.activeTabIndex });
        } else {
          cur.setSelectedSession(obj);
          if (refetch) cur.fetchMessages(sid, hash);
        }
      };
      st.setSelectedProject(project);
      const known = (st.sessions || []).find((s) => s.sessionId === sid)
        || ((st.sessionsByProject || {})[hash] || []).find((s) => s.sessionId === sid);
      apply(known || { sessionId: sid, projectHash: hash, projectPath: project.path, firstPrompt: '' });
      if (!known) {
        void st.fetchSessions(hash).then(() => {
          const full = (useStore.getState().sessions || []).find((s) => s.sessionId === sid);
          if (!full) return;
          const cur = useStore.getState();
          if (cur.paneSessions?.[cur.activeTabIndex]?.sessionId !== sid) return; // 已切走 → 不补
          apply(full, false);                    // 只补对象(标题/路径/计数),消息已经在拉了
        }).catch(() => {});
      }
      st.ensureProjectExpanded(hash);
      st.fetchSessionsForPanel(hash);
    }
    setSearchQuery('');
  };

  // ── r143 侧栏搜索的「退出」手段 ─────────────────────────────────────────────
  // 以前清空搜索词只有一条路径(handlePickHit 末尾),而 Escape 没绑在这个输入框上:任何一次
  // "点击没走完拾取链路"都会把侧栏永久过滤成只剩一条,用户只能手清输入框。绑定放在侧栏根节点
  // (不是 input)上:点完搜索结果/会话行后焦点会落在被点的行元素上,只绑 input 收不到那一击。
  // 顺带堵掉一个坏味道:以前这一击会冒到 window 上的会话级 Esc(生成中单击即停),
  // 在搜索框里按 Esc 反而停掉正在跑的回合。
  // 让行判据(按相位读码定,见 .devflow/PLAN-r143-sidebar-search.md §3.6.1/§3.6.2):
  //   · 捕获相位的浮层(灯箱/预览/选择器/菜单/勾选弹窗/速查/右侧面板/窗内检索)先于 React 根
  //     容器且自己 stopPropagation,这里根本收不到,不用判;
  //   · 晚于这里的两类层要显式让行:确认框(document 冒泡)、权限/计划/越界卡(window 冒泡)。
  const onSidebarKeyDown = (e) => {
    // IME 组字中的 Esc = 取消候选词,不是"清空搜索":判据取**原生事件**的 isComposing
    // —— React 合成事件的 KeyboardEventInterface 不含 isComposing,写 e.isComposing 会恒为
    // undefined 变成死代码(同 ChatInput.jsx:801 / App.jsx:2173 的 e.nativeEvent?.isComposing 写法)。
    if (e.key !== 'Escape' || e.nativeEvent?.isComposing || e.keyCode === 229) return;
    if (!searchQuery && !(ms.selMode && !ms.busy && batchOp === null)) return;      // 空击不吞:会话级 Esc 语义照旧
    const t = e.target;
    // 别的可编辑控件(会话/项目内联重命名、worktree 命名等)自己管 Esc —— 一律不接管,
    // 否则在重命名框里按 Esc 会把搜索词一起清掉(React 根容器只有一份监听,行内那句
    // native stopImmediatePropagation 挡不住冒泡到这里的 React 处理器)。
    if (isEditableTarget(t) && t?.dataset?.cgui !== 'sidebar-search') return;
    if (document.querySelector('[data-cgui-confirm]')) return;  // 确认框开着 → 这一击归它
    const st = useStore.getState();
    const yieldId = escYieldCardId({                            // 权限/计划/越界卡开着 → 让行(同 App.jsx:7618)
      targetTag: t,
      pendingList: st.pendingPermissions,
      psid: (st.paneSessions && st.paneSessions[st.activeTabIndex || 0])?.sessionId || null,
      yieldedForId: null,
    });
    if (yieldId) return;
    e.preventDefault();
    e.stopPropagation();                                        // 挡住 App.jsx 的会话级 Esc
    if (searchQuery) setSearchQuery('');
    else if (ms.selMode && !ms.busy && batchOp === null) exitBatchSelect();
  };

  // r11-p3-4:「彻底清理项目」前端入口随项目头🗑按钮按用户指令整体移除
  // (原 purgeProject 函数一并删;POST /api/project/purge 端点保留,恢复入口时直接接回)。

  // ── r11-①:项目行「在文件夹中显示」(POST /api/reveal-path,服务端校验 ∈ 已知项目集;
  //    虚拟行(未落盘 draft)无实体目录保证,不显示该按钮)──────────────────────────
  const revealProject = async (project, e) => {
    e?.stopPropagation();
    if (isSidebarRestricted || !project?.path || project.virtual) return;
    try {
      const r = await fetch('/api/reveal-path', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: project.path }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        confirmDialog('打开失败：' + (d.error || r.status));
      }
    } catch (err) {
      confirmDialog('打开失败：' + err.message);
    }
  };

  // ── worktree picker(原 SessionList 逻辑,参数化 wtProject:哪个项目组打开的)────
  const [wtProject, setWtProject] = useState(null); // null=关闭;{hash,path,...}=为该项目打开
  const [worktreeList, setWorktreeList] = useState(null);
  const [newWorktreeName, setNewWorktreeName] = useState('');
  const [worktreeBranches, setWorktreeBranches] = useState([]);
  const [newWorktreeBase, setNewWorktreeBase] = useState('');
  const [wtBaseOpen, setWtBaseOpen] = useState(false);
  const wtBaseBtnRef = useRef(null);
  useEffect(() => {
    if (!wtBaseOpen) return;
    const onEsc = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setWtBaseOpen(false);
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [wtBaseOpen]);
  const [wtExpand, setWtExpand] = useState(null);
  const [wtAgentOpen, setWtAgentOpen] = useState(false);

  useEffect(() => {
    if (!isSidebarRestricted) return;
    setWtProject(null);
    setWtExpand(null);
    setWtBaseOpen(false);
  }, [isSidebarRestricted]);

  const openWorktreePicker = async (project = wtProject) => {
    if (isSidebarRestricted || !project) return;
    setWtProject(project);
    setWorktreeList(null);
    setWtExpand(null);
    setWtBaseOpen(false);
    try {
      const r = await fetch(`/api/worktree?cwd=${encodeURIComponent(project.path)}`);
      const d = await r.json();
      if (r.ok) { setWorktreeList(d.trees || []); setWorktreeBranches(d.branches || []); }
      else setWorktreeList({ error: d.error || `${r.status}` });
    } catch (e) {
      setWorktreeList({ error: e.message });
    }
  };
  const enterWorktree = async (tree) => {
    if (!tree?.path || !wtProject) return;
    // projectHash 必须是 worktree 自己的 cwd 对应的会话目录名 —— 红线迁移项。r219:用服务端给的 tree.projectHash(命令行的
    // 换算;页面取不到真实路径,不再按路径自算)。缺字段(只在开发环境前后端版本不一致时出现)就重拉一次工作树列表再取,
    // 仍没有就不进入。
    let wtHash = typeof tree.projectHash === 'string' && tree.projectHash ? tree.projectHash : null;
    if (!wtHash) {
      try {
        const r = await fetch(`/api/worktree?cwd=${encodeURIComponent(wtProject.path)}`);
        const d = await r.json();
        const again = r.ok && Array.isArray(d?.trees) ? d.trees.find((t) => t?.path === tree.path) : null;
        if (typeof again?.projectHash === 'string' && again.projectHash) wtHash = again.projectHash;
      } catch {}
      if (!wtHash) return;
    }
    const draftId = newDraftId();
    seedNewSessionDefaults(wtHash, draftId);
    const st = useStore.getState();
    const wtProj = st.projects.find((p) => p.hash === wtHash) || { hash: wtHash, path: tree.path, isWorktree: true, sessionCount: 0, lastActivity: null };
    st.setSelectedProject(wtProj);
    st.fetchSessions(wtHash);
    st.ensureProjectExpanded(wtHash);
    st.fetchSessionsForPanel(wtHash);
    const draft = {
      draft: true,
      draftId,
      sessionId: null,
      projectHash: wtHash,
      projectPath: tree.path,
      isWorktree: true,
      worktreeBranch: tree.branch || null,
      firstPrompt: `新会话 · ${tree.branch || formatPathShort(tree.path)}`,
    };
    if (splitMode) {
      st.setActiveTabSession(draft);
      st.setPaneMessages(activeTabIndex, []);
    } else {
      st.setSelectedSession(draft);
      useStore.setState({ messages: [] });
      st.setPaneMessages(0, []);
    }
    setWtProject(null);
  };
  const quickNewWorktreeSession = async (project) => {
    if (isSidebarRestricted || !project?.path) return;
    if (project.isWorktree || WORKTREE_PATH_RE.test(project.path)) return;
    if (!(await ensureWorkspaceTrusted(project.path))) return;
    try {
      const autoName = buildAutoWorktreeName(getWorktreeNamePrefix());
      const payload = autoName ? { cwd: project.path, name: autoName } : { cwd: project.path };
      const r = await fetch('/api/worktree', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        return confirmDialog('在独立分支新建会话失败：' + (d.error || r.status), { confirmText: '知道了' });
      }
      const wtHash = d.projectHash;
      if (!wtHash) return;
      const draftId = newDraftId();
      seedNewSessionDefaults(wtHash, draftId);
      const st = useStore.getState();
      const wtProj = st.projects.find((p) => p.hash === wtHash)
        || { hash: wtHash, path: d.path, isWorktree: true, sessionCount: 0, lastActivity: new Date().toISOString() };
      st.setSelectedProject(wtProj);
      st.fetchProjects();
      st.fetchSessions(wtHash);
      st.ensureProjectExpanded(wtHash);
      st.fetchSessionsForPanel(wtHash);
      const draft = {
        draft: true,
        draftId,
        sessionId: null,
        projectHash: wtHash,
        projectPath: d.path,
        isWorktree: true,
        worktreeBranch: d.branch || null,
        firstPrompt: `新会话 · ${d.branch || formatPathShort(d.path)}`,
      };
      if (splitMode) {
        st.setActiveTabSession(draft);
        st.setPaneMessages(activeTabIndex, []);
      } else {
        st.setSelectedSession(draft);
        useStore.setState({ messages: [] });
        st.setPaneMessages(0, []);
      }
    } catch (err) {
      confirmDialog('在独立分支新建会话失败：' + (err?.message || '网络错误'), { confirmText: '知道了' });
    }
  };
  const createWorktree = async () => {
    if (isSidebarRestricted || !wtProject) return;
    const autoName = buildAutoWorktreeName(getWorktreeNamePrefix());
    const name = (newWorktreeName || '').trim() || autoName || `session-${Date.now()}`;
    try {
      const r = await fetch('/api/worktree', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: wtProject.path, name, ...(newWorktreeBase ? { base: newWorktreeBase } : {}) }),
      });
      const d = await r.json();
      if (!r.ok) return confirmDialog('创建隔离工作树失败：' + d.error);
      if (d.reusedBranch) {
        confirmDialog(`已复用同名的已有分支 ${d.branch}（可能不是最新代码——是之前清理工作树时保留下来的）。如需从最新开始，请换一个分支名。`, { confirmText: '知道了' });
      }
      enterWorktree({ path: d.path, branch: d.branch, projectHash: d.projectHash });
      setNewWorktreeName('');
      setNewWorktreeBase('');
    } catch (err) {
      confirmDialog('创建隔离工作树失败：' + err.message);
    }
  };
  const revealWorktree = async (tree, e) => {
    e?.stopPropagation();
    if (isSidebarRestricted || !tree?.path || !wtProject) return;
    try {
      const r = await fetch('/api/worktree/reveal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: wtProject.path, path: tree.path }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        confirmDialog('打开失败：' + (d.error || r.status));
      }
    } catch (err) {
      confirmDialog('打开失败：' + err.message);
    }
  };
  const wtBaseLabel = (t) => (t.aheadBase === 'upstream' ? '上游' : (t.aheadBase || '主分支'));
  const mergeWorktree = async (tree, e) => {
    e?.stopPropagation();
    if (isSidebarRestricted || !tree?.path || !wtProject || tree.isMain) return;
    const mainTree = Array.isArray(worktreeList) ? worktreeList.find((t) => t.isMain) : null;
    const branchDisplay = (!tree.branch || tree.branch === '(detached)') ? '游离提交（未挂分支）' : tree.branch;
    const msg = `把分支 ${branchDisplay} 合并到 ${mainTree?.branch || '主工作树当前分支'}？\n\n` +
      `该分支相对${wtBaseLabel(tree)}领先 ${tree.aheadCount || 0} 个提交。合并在主工作树执行；若有冲突会自动取消,不留半合并状态。`;
    if (!(await confirmDialog(msg))) return;
    try {
      const r = await fetch('/api/worktree/merge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: wtProject.path, path: tree.path }),
      });
      const d = await r.json();
      if (!r.ok || d.ok === false) {
        const conflicts = d.conflicts || [];
        const note = conflicts.length
          ? `合并冲突（已自动取消合并，主工作树未留下半合并状态）。冲突文件：\n\n${conflicts.slice(0, 20).join('\n')}` +
            (conflicts.length > 20 ? `\n…共 ${conflicts.length} 个` : '') +
            '\n\n请到会话里手动处理这些冲突后再合并。'
          : `合并失败：${d.error || r.status}`;
        return confirmDialog(note, { confirmText: '知道了' });
      }
      let note = `已把 ${d.branch} 合并进 ${d.targetBranch}（${d.mergedCommits} 个提交）。`;
      if (d.warning) note += `\n\n${d.warning}`;
      await confirmDialog(note, { confirmText: '好' });
      openWorktreePicker();
    } catch (err) {
      confirmDialog('合并失败：' + err.message);
    }
  };
  const deleteWorktree = async (tree, e) => {
    e?.stopPropagation();
    if (isSidebarRestricted || !tree?.path || !wtProject || tree.isMain) return;
    const dirty = tree.dirtyFileCount > 0;
    const hasBranch = tree.branch && tree.branch !== '(detached)';
    const aheadNote = tree.aheadCount > 0 ? `该工作树领先 ${tree.aheadCount} 个提交，删除后分支保留、提交不丢。\n` : '';
    const msg = dirty
      ? `删除这个 worktree 会丢失 ${tree.dirtyFileCount} 个未提交修改：\n${tree.path}\n\n${aheadNote}默认只删工作树文件夹，分支 ${tree.branch || ''} 保留。确定强制删除？`
      : `删除 worktree：\n${tree.path}\n\n${aheadNote}默认只删工作树文件夹，分支 ${tree.branch || ''} 保留。确定？`;
    const res = await confirmDialog(msg, {
      danger: true,
      checkbox: hasBranch ? { label: `同时删除分支 ${tree.branch}（未合并的提交会一起丢失，不可恢复）` } : null,
    });
    const confirmed = hasBranch ? res?.confirmed : res;
    if (!confirmed) return;
    const deleteBranch = hasBranch ? !!res.checked : false;
    try {
      const r = await fetch('/api/worktree', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: wtProject.path, path: tree.path, force: dirty, deleteBranch }),
      });
      const d = await r.json();
      if (!r.ok) return confirmDialog('删除失败：' + (d.error || ''));
      if (deleteBranch && d.branch && !d.branchDeleted) {
        confirmDialog(`工作树已删除，但分支 ${d.branch} 未能删除：${d.branchError || '未知原因'}`, { confirmText: '知道了' });
      }
      if (useStore.getState().selectedProject?.path === tree.path) useStore.getState().setSelectedProject(null);
      else openWorktreePicker();
    } catch (err) {
      confirmDialog('删除失败：' + err.message);
    }
  };
  // r249a:工作区未信任时提交列表、脏文件清单回 403 WORKSPACE_NOT_TRUSTED。这是预期状态,不按错误显示(不用红字),
  // 展开区里用普通文字给出服务端的说明。
  const wtUntrusted = (r, d) => r.status === 403 && d?.code === 'WORKSPACE_NOT_TRUSTED';
  const toggleWtCommits = async (t) => {
    if (wtExpand?.path === t.path && wtExpand.mode === 'commits') { setWtExpand(null); return; }
    setWtExpand({ path: t.path, mode: 'commits', loading: true });
    try {
      const qy = `cwd=${encodeURIComponent(wtProject.path)}&path=${encodeURIComponent(t.path)}`;
      const r = await fetch(`/api/worktree/commits?${qy}`);
      const d = await r.json();
      setWtExpand((s) => s && s.path === t.path
        ? (r.ok ? { ...s, loading: false, commits: d.commits || [], base: d.base }
                : wtUntrusted(r, d) ? { ...s, loading: false, notice: d.error }
                : { ...s, loading: false, error: d.error || `${r.status}` })
        : s);
    } catch (e) {
      setWtExpand((s) => s && s.path === t.path ? { ...s, loading: false, error: e.message } : s);
    }
  };
  const toggleWtDirty = async (t) => {
    if (wtExpand?.path === t.path && wtExpand.mode === 'dirty') { setWtExpand(null); return; }
    setWtExpand({ path: t.path, mode: 'dirty', loading: true, checked: new Set(), message: '' });
    try {
      const qy = `cwd=${encodeURIComponent(wtProject.path)}&path=${encodeURIComponent(t.path)}`;
      const r = await fetch(`/api/worktree/dirty?${qy}`);
      const d = await r.json();
      setWtExpand((s) => s && s.path === t.path
        ? (r.ok ? { ...s, loading: false, files: d.files || [], checked: new Set((d.files || []).map((f) => f.file)) }
                : wtUntrusted(r, d) ? { ...s, loading: false, notice: d.error }
                : { ...s, loading: false, error: d.error || `${r.status}` })
        : s);
    } catch (e) {
      setWtExpand((s) => s && s.path === t.path ? { ...s, loading: false, error: e.message } : s);
    }
  };
  const wtToggleFile = (file) => setWtExpand((s) => {
    if (!s?.checked) return s;
    const checked = new Set(s.checked);
    if (checked.has(file)) checked.delete(file); else checked.add(file);
    return { ...s, checked };
  });
  const wtCommit = async (t) => {
    if (isSidebarRestricted) return;
    const s = wtExpand;
    if (!s || s.path !== t.path) return;
    const files = [...(s.checked || [])];
    const message = (s.message || '').trim();
    if (files.length === 0) return confirmDialog('未勾选任何文件。');
    if (!message) return confirmDialog('请填写 commit message。');
    if (!(await confirmDialog(`提交 ${files.length} 个文件到 ${t.branch || t.path}？\n\n${message}`, { danger: false }))) return;
    setWtExpand((x) => x && x.path === t.path ? { ...x, committing: true } : x);
    try {
      const r = await fetch('/api/worktree/commit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: wtProject.path, path: t.path, files, message }),
      });
      const d = await r.json();
      if (!r.ok) { setWtExpand((x) => x && x.path === t.path ? { ...x, committing: false } : x); return confirmDialog('提交失败：' + (d.error || r.status)); }
      setWtExpand(null);
      openWorktreePicker();
    } catch (err) {
      setWtExpand((x) => x && x.path === t.path ? { ...x, committing: false } : x);
      confirmDialog('提交失败：' + err.message);
    }
  };

  // ── 渲染 ───────────────────────────────────────────────────────────────────
  return (
    <div data-tour="sidebar-list" className="relative flex flex-col h-full" onKeyDown={onSidebarKeyDown}>
      <div className="px-3 pt-3 pb-2.5">
        <div className="flex items-center justify-between gap-2 mb-2 overflow-hidden">
          <h2 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body truncate min-w-0">
            工作区
          </h2>
          <div
            data-cgui-group="sidebar-tools"
            className="flex items-center gap-0.5 shrink-0"
          >
            <SidebarViewMenu />
            <button
              type="button"
              data-testid="sidebar-batch-delete-toggle"
              disabled={ms.busy || batchOp !== null || (remoteAuth?.resolved === true && remoteAuth?.isLocal !== true)}
              onClick={() => {
                if (isSidebarRestricted) return;
                if (ms.selMode) exitBatchSelect();
                else ms.enter();
              }}
              aria-pressed={ms.selMode}
              aria-label={ms.selMode ? '退出批量删除' : '批量删除会话'}
              title={ms.selMode ? '退出批量删除' : '批量删除会话'}
              className={`w-[26px] h-[26px] rounded-control border border-transparent inline-flex items-center justify-center transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed ${
                ms.selMode
                  ? 'bg-[var(--cgui-sidebar-active)] text-[var(--cgui-brand)]'
                  : 'bg-transparent text-ink-muted hover:text-ink cg-hover'
              }`}
            >
              <CheckSquare size={14} className="shrink-0" />
            </button>
            <button
              type="button"
              onClick={openAddProject}
              data-cgui="add-project-btn"
              data-tour="add-project"
              aria-label="添加工作区"
              className="w-[26px] h-[26px] rounded-control border border-transparent bg-transparent text-ink-muted hover:text-ink cg-hover inline-flex items-center justify-center transition-colors shrink-0"
              title="添加工作区（系统文件选择器）"
            >
              <Plus size={14} className="shrink-0" />
            </button>
          </div>
        </div>
        <SidebarSearchBox value={searchQuery} onChange={setSearchQuery} />
      </div>
      <SidebarPendingDrawer pending={pendingSessions} onOpenSession={handleOpenPendingSession} />
      {sidebarNotice && (
        <div
          role="status"
          data-testid="sidebar-error-banner"
          className="mx-2.5 mb-2 px-2.5 py-1.5 rounded-md border cg-tone-warn text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body flex items-center justify-between gap-2"
        >
          <span className="min-w-0 break-words">{sidebarNotice}</span>
          <button
            type="button"
            onClick={() => setSidebarNotice('')}
            aria-label="关闭提示"
            className="shrink-0 p-0.5 rounded hover:bg-[var(--cg-hover)]"
          >
            <X size={14} />
          </button>
        </div>
      )}
      {activeFilterTags.length > 0 && (
        <div
          data-testid="sidebar-filter-bar"
          className="mx-2.5 mb-2 px-2 py-1.5 rounded-md bg-accent-subtle/50 border border-accent/20 flex flex-wrap items-center gap-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body"
        >
          {activeFilterTags.map((tag) => (
            <span
              key={tag.key}
              className="inline-flex items-center gap-1 pl-1.5 pr-1 py-0.5 rounded bg-canvas border border-canvas-deep/60 text-ink-soft"
            >
              <span>{tag.label}</span>
              <button
                type="button"
                aria-label={`移除筛选 ${tag.label}`}
                onClick={() => setSidebarFilters({ [tag.key]: DEFAULT_SIDEBAR_FILTERS[tag.key] })}
                className="p-0.5 rounded hover:bg-canvas-warm text-ink-faint hover:text-ink"
              >
                <X size={14} />
              </button>
            </span>
          ))}
          <button
            type="button"
            data-testid="sidebar-reset-filters"
            onClick={() => resetSidebarFilters()}
            className="ml-auto inline-flex items-center gap-0.5 text-accent hover:underline shrink-0 font-medium"
          >
            <RotateCcw size={14} />
            <span>重置筛选</span>
          </button>
        </div>
      )}
      {ms.selMode && (
        <BatchBar
          count={ms.count}
          busy={ms.busy || batchOp !== null}
          onArchive={handleBatchArchive}
          archiveLabel={batchArchiveIsRestore ? '取消归档所选' : '归档所选'}
          archiveDisabled={isSidebarRestricted}
          deleteDisabled={isSidebarRestricted}
          busyLabel={batchOp === 'archive' ? (batchArchiveIsRestore ? '恢复中…' : '归档中…') : '删除中…'}
          busyTarget={batchOp === 'archive' ? 'archive' : 'delete'}
          onDelete={handleBatchDelete}
          onExit={exitBatchSelect}
          noun="个会话"
          allIds={visibleSessionKeys}
          onSetAll={ms.setAll}
          selectedSet={ms.selected}
        />
      )}
      {/* 删除撤销条(多条叠加,每条独立倒计时;DOM 序置前避免标题含「撤销」字的会话行抢占焦点/辅助定位) */}
      {pendingDeletes.length > 0 && (
        <div className="absolute bottom-3 left-3 right-3 z-20 flex flex-col gap-1.5 max-h-[45%] overflow-y-auto">
          {pendingDeletes.map((p) => (
            <div key={p.session.sessionId} className="glass-popover px-3 py-2 flex items-center gap-2 animate-fade-in min-w-0">
              <Trash2 size={14} className="text-red-400 shrink-0" />
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body truncate flex-1 min-w-0">
                已删除「{titleOf(p.session).slice(0, 18) || '(空会话)'}」
              </span>
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-mono shrink-0">{p.secondsLeft}s</span>
              <button
                type="button"
                onClick={() => undoDelete(p.session.sessionId)}
                className="shrink-0 px-2 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] rounded font-body bg-accent/15 text-accent hover:bg-accent/25 transition-colors"
              >撤销</button>
            </div>
          ))}
        </div>
      )}
      <div ref={listScrollRef} className="relative flex-1 overflow-y-auto px-2 stagger">
        {searchQuery.length >= 2 && (
          <GlobalSearchResults q={searchQuery} onPick={handlePickHit} />
        )}
        {q && (
          <div data-cgui="sidebar-search-filter-hint"
            className="px-3 py-2 flex items-center justify-between gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">
            <span>已按搜索词过滤 · 匹配 {queryMatchCount} 条会话</span>
            <button type="button" data-cgui="sidebar-search-clear-hint" onClick={() => setSearchQuery('')}
              className="shrink-0 text-accent hover:underline">清空</button>
          </div>
        )}

        {/* ── r302: 顶部独立「置顶」栏目（支持置顶工作区文件夹与单个会话；等待 hiddenLoaded 防止隐藏项首帧闪烁） ── */}
        {hiddenLoaded && pinnedView.visibleCount > 0 && (
          <section
            data-testid="pinned-section"
            className="mb-2 pb-1.5 border-b border-canvas-deep/55"
          >
            <button
              type="button"
              data-testid="pinned-section-toggle"
              aria-label={pinnedSectionCollapsed ? '展开置顶栏目' : '折叠置顶栏目'}
              aria-expanded={!pinnedSectionCollapsed}
              onClick={handleTogglePinnedSection}
              className="w-full px-2 py-1 rounded-md flex items-center gap-1.5 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-faint hover:text-ink hover:bg-canvas-warm/50 transition-colors font-body"
            >
              <ChevronRight size={14} className={`shrink-0 transition-transform ${pinnedSectionCollapsed ? '' : 'rotate-90'}`} />
              <Pin size={14} className="text-accent fill-accent shrink-0" />
              <span>置顶</span>
              <span className="ml-auto text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums text-ink-faint">
                {pinnedView.visibleCount < pinnedView.baseCount
                  ? `${pinnedView.visibleCount}/${pinnedView.baseCount}`
                  : String(pinnedView.baseCount)}
              </span>
            </button>
            {!pinnedSectionCollapsed && (
              <div className="mt-0.5 space-y-0.5">
                {pinnedView.projects.map((project) => {
                  const hash = project.hash;
                  const isSelProj = selectedProject?.hash === hash;
                  const isPinOpen = pinnedExpandedSet.has(hash);
                  const xsProjectCount = isPinOpen ? 0 : xsProjectPending(xsProjectMap, project.path);
                  const rawSessions = sessionsByProject[hash];
                  const showArchived = sidebarFilters.archivedOnly || archivedOpen.has(hash);
                  const activeCount = Array.isArray(rawSessions) ? rawSessions.filter((s) => !s.archived).length : null;
                  const archivedCount = Array.isArray(rawSessions) ? rawSessions.filter((s) => !!s.archived).length : null;
                  const hasArchiveToggle = archivedCount != null && (activeCount > 0 || archivedCount > 0);
                  const groupSessions = pinnedGroupSessionsByHash.get(hash) || EMPTY_ARRAY;
                  const hiddenAutoCount = pinnedGroupHiddenAutoByHash.get(hash) || 0;
                  const excludedPinnedCount = pinnedGroupExcludedPinnedByHash.get(hash) || 0;
                  return (
                    <div key={`pin-proj:${hash}`}>
                      <div className="relative group">
                        <div
                          ref={pinnedProjectRowRef(hash)}
                          role="button"
                          tabIndex={0}
                          data-cgui="project-row"
                          data-pinned="true"
                          aria-expanded={isPinOpen}
                          onClick={() => togglePinnedProject(hash)}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePinnedProject(hash); } }}
                          title={`${formatPath(project.path)}${project.virtual ? '（未落盘）' : ''}`}
                          className={`w-full text-left min-h-[var(--row-h)] pl-2 pr-[76px] py-1 rounded-md cursor-pointer transition-colors flex items-center gap-1.5 min-w-0 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal text-ink font-body ${
                            isSelProj ? 'bg-canvas-warm/50' : 'hover:bg-canvas-warm/35'
                          }`}
                          style={{ marginBottom: 'var(--row-gap)' }}
                        >
                          <ChevronRight size={14} className={`text-ink-faint shrink-0 transition-transform ${isPinOpen ? 'rotate-90' : ''}`} />
                          <StatusDot running={runningCwds.has(project.path)} lastActivity={project.lastActivity} />
                          <span className="text-[0.875rem] font-normal text-ink truncate font-body min-w-0">
                            {formatPathShort(project.path) || project.name || project.hash}
                          </span>
                          {project.isWorktree && (
                            <span className="inline-flex items-center px-1 py-0.5 bg-canvas-deep/60 text-accent rounded shrink-0" title="独立分支（隔离工作树，非主仓目录）"><GitBranch size={14} /></span>
                          )}
                          <Pin size={14} className="text-accent fill-accent shrink-0" />
                          {xsProjectCount > 0 && (
                            <span className="ml-auto shrink-0 flex items-center" title={`${xsProjectCount} 条跨会话消息待处理`}>
                              <span className="inline-flex items-center gap-0.5 px-1 rounded-full bg-accent/12 text-accent text-[length:var(--fs-meta)] leading-[1.2] font-body">
                                <CornerLeftUp size={14} className="shrink-0" />
                                <span data-testid="xs-unread-project" className="tabular-nums">{xsProjectCount}</span>
                              </span>
                            </span>
                          )}
                        </div>
                        <div className="absolute top-1/2 -translate-y-1/2 right-1 flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); void togglePinProject(hash); }}
                            className="opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100 transition-opacity p-1 hover:bg-canvas-deep/60 rounded-md"
                            aria-label="取消置顶"
                            title="取消置顶"
                          >
                            <PinOff size={14} className="text-ink-muted hover:text-accent" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleNew(project); }}
                            className="opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100 transition-opacity p-1 hover:bg-canvas-deep/60 rounded-md"
                            aria-label="新建会话"
                            title="新建会话"
                          >
                            <Plus size={14} className="text-ink-muted" />
                          </button>
                          <ProjectRowMenu
                            project={project}
                            rowRef={pinnedProjectRowRef(hash)}
                            pinned
                            showArchived={showArchived}
                            hasArchiveToggle={hasArchiveToggle}
                            archivedCount={archivedCount}
                            globalArchivedOnly={!!sidebarFilters.archivedOnly}
                            onExitGlobalArchived={() => setSidebarFilters({ archivedOnly: false })}
                            onReveal={(e) => revealProject(project, e)}
                            onTogglePin={() => void togglePinProject(hash)}
                            onHide={() => toggleHidden(hash)}
                            onWorktree={() => openWorktreePicker(project)}
                            onQuickWorktree={() => quickNewWorktreeSession(project)}
                            onToggleArchived={() => { if (!pinnedExpandedSet.has(hash)) togglePinnedProject(hash); toggleArchivedView(hash); }}
                            isRestricted={isSidebarRestricted}
                          />
                        </div>
                      </div>
                      {isPinOpen && (
                        <div className="pb-1">
                          <GitInitBanner cwd={project.path} />
                          {rawSessions === undefined ? (
                            <div className="px-3 py-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body flex items-center gap-1.5">
                              <Loader2 size={14} className="animate-spin" />加载会话…
                            </div>
                          ) : groupSessions.length === 0 ? (
                            <div className="px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                              {excludedPinnedCount > 0 && !errByProject[hash]
                                ? '全部会话已置顶，见顶部「置顶」区'
                                : emptyHint(showArchived ? '没有已归档的会话' : '暂无会话,点行尾「+」新建', errByProject[hash], { hiddenAutoCount })}
                            </div>
                          ) : groupSessions.map((session) => {
                            const sidLow = session.sessionId?.toLowerCase() || '';
                            const childBranches = pinnedBranchChildrenByHash.get(hash)?.get(sidLow) || EMPTY_ARRAY;
                            const isArchivedParentBranch = Boolean(pinnedArchivedParentBranchByHash.get(hash)?.has(sidLow));
                            const forceExpand = Boolean(pinnedForceExpandByHash.get(hash)?.has(sidLow));
                            return (
                              <SessionItem
                                key={`pin-proj-${hash}:${session.sessionId}`}
                                session={session}
                                isSelected={!!session.sessionId && focusSession?.sessionId === session.sessionId}
                                focusSessionId={focusSession?.sessionId || null}
                                pinnedSessSet={pinnedSessSet}
                                {...bindRow(project)}
                                forking={forking === session.sessionId}
                                creatingBranch={Boolean(sidLow && creatingBranchByParent?.[sidLow])}
                                childSideBranches={childBranches}
                                archivedParentBranch={isArchivedParentBranch}
                                forceExpandSideBranches={forceExpand}
                                running={runningSessionIds.has(session.sessionId)}
                                pinned={pinnedSessSet.has(session.sessionId)}
                                selMode={ms.selMode}
                                checked={ms.selMode && ms.selected.has(sessKey(session))}
                              />
                            );
                          })}
                          {!sidebarFilters.archivedOnly && archivedCount > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleArchivedView(hash)}
                              className="w-full text-left px-3 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:text-ink font-body transition-colors"
                            >
                              {showArchived ? '返回活跃会话' : `已归档 (${archivedCount})`}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {pinnedView.sessions.filter((s) => !pendingIds.has(s.sessionId)).map((session) => {
                  const proj = projByHash.get(session.projectHash) || {
                    hash: session.projectHash || '',
                    path: session.projectPath || '',
                  };
                  const projLabel = formatPathShort(session.projectPath || proj.path || '');
                  if (session.accessDenied === true) {
                    const isGuideOpen = expandedDeniedSid === session.sessionId;
                    const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');
                    return (
                      <div key={`pin-sess:${session.sessionId}`} data-testid="pinned-session-restricted" className="rounded-md">
                        <div className="flex items-center gap-1 min-w-0">
                          {ms.selMode && (
                            <input
                              type="checkbox"
                              disabled
                              checked={false}
                              readOnly
                              aria-label="权限受限会话不可勾选"
                              className="ml-2 shrink-0 opacity-40 cursor-not-allowed"
                            />
                          )}
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => setExpandedDeniedSid((cur) => (cur === session.sessionId ? null : session.sessionId))}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setExpandedDeniedSid((cur) => (cur === session.sessionId ? null : session.sessionId));
                              }
                            }}
                            title="系统拒绝访问该会话目录，点击查看权限指引"
                            className="flex-1 min-w-0 text-left px-2.5 py-1.5 rounded-md cursor-pointer hover:bg-[var(--cg-warn-bg)] transition-colors flex items-center gap-1.5"
                          >
                            <AlertTriangle size={14} className="text-[var(--cg-warn-ink)] shrink-0" />
                            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-[var(--cg-warn-ink)] truncate font-body min-w-0">
                              无法读取（权限受限 · {session.sessionId.slice(0, 8)}）
                            </span>
                            {projLabel && (
                              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint truncate max-w-[32%] shrink-0 font-body">
                                {projLabel}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            data-testid="pinned-unpin-session"
                            aria-label="取消置顶"
                            title="取消置顶"
                            onClick={(e) => { e.stopPropagation(); void togglePinSession(session); }}
                            className="shrink-0 h-6 w-6 rounded-md inline-flex items-center justify-center text-ink-faint hover:text-accent hover:bg-canvas-warm transition-colors"
                          >
                            <PinOff size={14} />
                          </button>
                        </div>
                        {isGuideOpen && (
                          <div className="mx-2 mb-1 px-2.5 py-1.5 rounded-md cg-tone-warn border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body space-y-1">
                            <div>系统拒绝访问该置顶会话目录，本地会话文件未丢失。请在系统设置授予完全磁盘访问权限后重试。</div>
                            {isMac && (
                              <button
                                type="button"
                                onClick={() => { fetch('/api/system/open-fda-settings', { method: 'POST' }).catch(() => {}); }}
                                className="px-2 py-0.5 rounded bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] hover:bg-[var(--cg-hover)] text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium"
                              >
                                打开系统设置
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }
                  const sidLow = session.sessionId?.toLowerCase() || '';
                  const childBranches = pinnedSingleBranchMeta.childrenBySid.get(sidLow) || EMPTY_ARRAY;
                  const isArchivedParentBranch = pinnedSingleBranchMeta.archivedParentBranchIds.has(sidLow);
                  const forceExpand = pinnedSingleBranchMeta.forceExpandIds.has(sidLow);
                  return (
                    <div
                      key={`pin-sess:${session.sessionId}`}
                      className="flex items-center gap-0.5 min-w-0 group/pin"
                    >
                      <div className="flex-1 min-w-0">
                        <SessionItem
                          session={session}
                          projectLabel={projLabel}
                          isSelected={!!session.sessionId && focusSession?.sessionId === session.sessionId}
                          focusSessionId={focusSession?.sessionId || null}
                          pinnedSessSet={pinnedSessSet}
                          {...bindRow(proj)}
                          forking={forking === session.sessionId}
                          creatingBranch={Boolean(sidLow && creatingBranchByParent?.[sidLow])}
                          childSideBranches={childBranches}
                          archivedParentBranch={isArchivedParentBranch}
                          forceExpandSideBranches={forceExpand}
                          running={runningSessionIds.has(session.sessionId)}
                          pinned={pinnedSessSet.has(session.sessionId)}
                          selMode={ms.selMode}
                          checked={ms.selMode && ms.selected.has(sessKey(session))}
                        />
                      </div>
                      {!ms.selMode && (
                        <button
                          type="button"
                          data-testid="pinned-unpin-session"
                          aria-label="取消置顶"
                          title="取消置顶"
                          onClick={(e) => { e.stopPropagation(); void togglePinSession(session); }}
                          className="shrink-0 h-6 w-6 rounded-md inline-flex items-center justify-center text-ink-faint hover:text-accent hover:bg-canvas-warm transition-all [@media(hover:hover)_and_(pointer:fine)]:w-0 [@media(hover:hover)_and_(pointer:fine)]:p-0 [@media(hover:hover)_and_(pointer:fine)]:border-0 [@media(hover:hover)_and_(pointer:fine)]:overflow-hidden [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/pin:w-6 [@media(hover:hover)_and_(pointer:fine)]:group-hover/pin:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/pin:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/pin:w-6 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/pin:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/pin:pointer-events-auto"
                        >
                          <PinOff size={14} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* r13-② 单列表模式:项目行隐藏,全部会话跨项目平铺按时间(会话行样式不变)。 */}
        {hiddenLoaded && view.groupMode === 'single' && flatSessions.map((session) => {
          const proj = projByHash.get(session.projectHash) || { hash: session.projectHash, path: session.projectPath || '' };
          const sidLow = session.sessionId?.toLowerCase() || '';
          const childBranches = flatNested.childrenByParent.get(sidLow) || EMPTY_ARRAY;
          const isArchivedParentBranch = flatNested.archivedParentBranchIds.has(sidLow);
          const forceExpand = flatNested.forceExpandIds.has(sidLow);
          return (
            <SessionItem
              key={session.sessionId}
              session={session}
              isSelected={!!session.sessionId && focusSession?.sessionId === session.sessionId}
              focusSessionId={focusSession?.sessionId || null}
              pinnedSessSet={pinnedSessSet}
              {...bindRow(proj)}
              forking={forking === session.sessionId}
              creatingBranch={Boolean(sidLow && creatingBranchByParent?.[sidLow])}
              childSideBranches={childBranches}
              archivedParentBranch={isArchivedParentBranch}
              forceExpandSideBranches={forceExpand}
              running={runningSessionIds.has(session.sessionId)}
              pinned={pinnedSessSet.has(session.sessionId)}
              selMode={ms.selMode}
              checked={ms.selMode && ms.selected.has(sessKey(session))}
            />
          );
        })}
        {hiddenLoaded && view.groupMode === 'single' && flatSessions.length === 0 && (
          <div className="px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
            {singleLoading ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 size={14} className="animate-spin" />正在加载会话…
              </span>
            ) : (!flatAccessEntry && flatNested.excludedTopCount > 0) ? (
              '全部会话已置顶，见顶部「置顶」区'
            ) : emptyHint(hiddenOnly ? '所有工作区都已隐藏' : '暂无会话', flatAccessEntry, { hiddenAutoCount: flatHiddenAutoCount })}
          </div>
        )}
        {hiddenLoaded && view.groupMode !== 'single' && sortedRows.map((project) => {
          const hash = project.hash;
          const isSelProj = selectedProject?.hash === hash;
          const isOpen = expandedSet.has(hash);
          const xsProjectCount = isOpen ? 0 : xsProjectPending(xsProjectMap, project.path);
          const rawSessions = sessionsByProject[hash];
          const showArchived = sidebarFilters.archivedOnly || archivedOpen.has(hash);
          const activeCount = Array.isArray(rawSessions) ? rawSessions.filter((s) => !s.archived).length : null;
          const archivedCount = Array.isArray(rawSessions) ? rawSessions.filter((s) => !!s.archived).length : null;
          const hasArchiveToggle = archivedCount != null && (activeCount > 0 || archivedCount > 0);
          const groupSessions = groupSessionsByHash.get(hash) || EMPTY_ARRAY;
          const hiddenAutoCount = groupHiddenAutoByHash.get(hash) || 0;
          const excludedPinnedCount = groupExcludedPinnedByHash.get(hash) || 0;
          return (
            <div key={hash} className="border-b border-canvas-deep/25">
              <div className="relative group">
                <div
                  ref={projectRowRef(hash)}
                  role="button"
                  tabIndex={0}
                  data-cgui="project-row"
                  data-pinned={pinnedProjSet.has(hash) ? 'true' : undefined}
                  aria-expanded={isOpen}
                  onClick={() => toggleProject(hash)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleProject(hash); } }}
                  onPointerEnter={() => {
                    if (drag && drag.hash !== hash) {
                      setDrag((d) => d && ({ ...d, preview: reorderManual(d.preview, d.hash, d.preview.indexOf(hash)) }));
                    }
                  }}
                  title={`${formatPath(project.path)}${project.virtual ? '（未落盘）' : ''}`}
                  className={`w-full text-left min-h-[var(--row-h)] pl-2 pr-[54px] py-1 rounded-md cursor-pointer transition-colors flex items-center gap-1.5 min-w-0 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-normal text-ink font-body ${
                    isSelProj ? 'bg-canvas-warm/50' : 'hover:bg-canvas-warm/35'
                  }`}
                  style={{ marginBottom: 'var(--row-gap)' }}
                >
                  <ChevronRight size={14} className={`text-ink-faint shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
                  <StatusDot running={runningCwds.has(project.path)} lastActivity={project.lastActivity} />
                  <span className="text-[0.875rem] font-normal text-ink truncate font-body min-w-0">
                    {formatPathShort(project.path) || project.name || project.hash}
                  </span>
                  {project.isWorktree && (
                    <span className="inline-flex items-center px-1 py-0.5 bg-canvas-deep/60 text-accent rounded shrink-0" title="独立分支（隔离工作树，非主仓目录）"><GitBranch size={14} /></span>
                  )}
                  {pinnedProjSet.has(hash) && <Pin size={14} className="text-accent fill-accent shrink-0" />}
                  {xsProjectCount > 0 && (
                    <span className="ml-auto shrink-0 flex items-center" title={`${xsProjectCount} 条跨会话消息待处理`}>
                      <span className="inline-flex items-center gap-0.5 px-1 rounded-full bg-accent/12 text-accent text-[length:var(--fs-meta)] leading-[1.2] font-body">
                        <CornerLeftUp size={14} className="shrink-0" />
                        <span data-testid="xs-unread-project" className="tabular-nums">{xsProjectCount}</span>
                      </span>
                    </span>
                  )}
                </div>
                <div className="absolute top-1/2 -translate-y-1/2 right-1 flex items-center gap-0.5">
                  {dragEnabled && (
                    <button
                      type="button"
                      onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); setDrag({ hash, preview: manualOrderHashes }); }}
                      onClick={(e) => e.stopPropagation()}
                      className="hidden md:flex opacity-0 group-hover:opacity-100 transition-opacity p-1 rounded-md cursor-grab active:cursor-grabbing"
                      aria-label="拖拽排序"
                      title="拖拽重排"
                    >
                      <GripVertical size={14} className="text-ink-faint" />
                    </button>
                  )}
                  <button
                    data-cgui="new-session-btn"
                    data-tour="new-session"
                    onClick={(e) => { e.stopPropagation(); handleNew(project); }}
                    className="opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:opacity-100 transition-opacity p-1 hover:bg-canvas-deep/60 rounded-md"
                    aria-label="新建会话"
                    title="新建会话"
                  >
                    <Plus size={14} className="text-ink-muted" />
                  </button>
                  <ProjectRowMenu
                    project={project}
                    rowRef={projectRowRef(hash)}
                    pinned={pinnedProjSet.has(hash)}
                    showArchived={showArchived}
                    hasArchiveToggle={hasArchiveToggle}
                    archivedCount={archivedCount}
                    globalArchivedOnly={!!sidebarFilters.archivedOnly}
                    onExitGlobalArchived={() => setSidebarFilters({ archivedOnly: false })}
                    onReveal={(e) => revealProject(project, e)}
                    onTogglePin={() => void togglePinProject(hash)}
                    onHide={() => toggleHidden(hash)}
                    onWorktree={() => openWorktreePicker(project)}
                    onQuickWorktree={() => quickNewWorktreeSession(project)}
                    onToggleArchived={() => { if (!expandedSet.has(hash)) toggleProject(hash); toggleArchivedView(hash); }}
                    isRestricted={isSidebarRestricted}
                  />
                </div>
              </div>
              {isOpen && (
                <div className="pb-1">
                  <GitInitBanner cwd={project.path} />
                  {rawSessions === undefined ? (
                    <div className="px-3 py-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body flex items-center gap-1.5">
                      <Loader2 size={14} className="animate-spin" />加载会话…
                    </div>
                  ) : groupSessions.length === 0 ? (
                    <div className="px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                      {excludedPinnedCount > 0 && !errByProject[hash]
                        ? '全部会话已置顶，见顶部「置顶」区'
                        : emptyHint(showArchived ? '没有已归档的会话' : '暂无会话,点行尾「+」新建', errByProject[hash], { hiddenAutoCount })}
                    </div>
                  ) : groupSessions.map((session) => {
                    const sidLow = session.sessionId?.toLowerCase() || '';
                    const childBranches = groupBranchChildrenByHash.get(hash)?.get(sidLow) || EMPTY_ARRAY;
                    const isArchivedParentBranch = Boolean(groupArchivedParentBranchByHash.get(hash)?.has(sidLow));
                    const forceExpand = Boolean(groupForceExpandByHash.get(hash)?.has(sidLow));
                    return (
                      <SessionItem
                        key={session.sessionId}
                        session={session}
                        isSelected={!!session.sessionId && focusSession?.sessionId === session.sessionId}
                        focusSessionId={focusSession?.sessionId || null}
                        pinnedSessSet={pinnedSessSet}
                        {...bindRow(project)}
                        forking={forking === session.sessionId}
                        creatingBranch={Boolean(sidLow && creatingBranchByParent?.[sidLow])}
                        childSideBranches={childBranches}
                        archivedParentBranch={isArchivedParentBranch}
                        forceExpandSideBranches={forceExpand}
                        running={runningSessionIds.has(session.sessionId)}
                        pinned={pinnedSessSet.has(session.sessionId)}
                        selMode={ms.selMode}
                        checked={ms.selMode && ms.selected.has(sessKey(session))}
                      />
                    );
                  })}
                  {!sidebarFilters.archivedOnly && archivedCount > 0 && (
                    <button
                      type="button"
                      onClick={() => toggleArchivedView(hash)}
                      className="w-full text-left px-3 py-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink font-body transition-colors"
                    >
                      {showArchived ? '返回活跃会话' : `已归档 (${archivedCount})`}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {hiddenLoaded && view.groupMode !== 'single' && rows.length === 0 && (
          <div className="px-4 py-8 text-center">
            {!q && !hiddenOnly && projectsAccessError ? (
              <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-[var(--cg-warn-ink)] font-body" title={projectsAccessError.hint}>
                {projectsAccessError.hint || ACCESS_DENIED_HINT}
                {projectsAccessError.canOpenSettings && (
                  <button
                    type="button"
                    onClick={() => { fetch('/api/system/open-fda-settings', { method: 'POST' }).catch(() => {}); }}
                    className="ml-1.5 px-2 py-0.5 rounded cg-tone-warn cg-tone-hover text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium align-middle"
                    title="打开「系统设置 → 隐私与安全性 → 完全磁盘访问」；已勾选的先取消再重新勾选"
                  >打开系统设置</button>
                )}
              </p>
            ) : q ? (
              <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">没有匹配的工作区</p>
            ) : activeFilterTags.length > 0 ? (
              <div className="space-y-2.5">
                <p className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">没有符合当前筛选条件的工作区</p>
                <button
                  type="button"
                  onClick={() => resetSidebarFilters()}
                  className="px-3 py-1.5 rounded-full bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body"
                >
                  重置筛选
                </button>
              </div>
            ) : (
              <>
                <p className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">
                  {hiddenOnly ? '所有工作区都已隐藏' : '没有找到工作区'}
                </p>
                {!hiddenOnly && (
                  <button
                    type="button"
                    onClick={openAddProject}
                    className="mt-3 px-3 py-1.5 rounded-full bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body"
                  >
                    添加工作区文件夹
                  </button>
                )}
                {hiddenOnly && (
                  <button
                    type="button"
                    onClick={() => { const next = new Set(); setHidden(next); useStore.getState().applyHiddenProjects([]); persistHidden(next); }}
                    className="mt-3 px-3 py-1.5 rounded-full bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body"
                  >
                    显示全部工作区
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {addDialogOpen && createPortal(
        <div className="fixed inset-0 z-[80] bg-black/25 flex items-end md:items-center justify-center p-3">
          <div className="w-full max-w-md rounded-panel bg-canvas border border-canvas-deep shadow-popover overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-canvas-deep">
              <div className="text-[0.9375rem] font-display font-semibold text-ink">添加工作区</div>
              <button onClick={() => setAddDialogOpen(false)} className="p-1.5 rounded-lg hover:bg-canvas-warm">
                <X size={16} className="text-ink-muted" />
              </button>
            </div>
            <form
              className="p-4"
              onSubmit={(e) => {
                e.preventDefault();
                submitAddProjectDialog();
              }}
            >
              <label className="block text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body mb-2">工作区路径</label>
              <input
                autoFocus
                value={addPathInput}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    if (isImeReactKeydown(e)) {
                      e.preventDefault();
                      return;
                    }
                    e.preventDefault();
                    submitAddProjectDialog();
                  }
                }}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  if (nextVal.trim() !== addPathInput.trim()) {
                    userTouchedInitGitRef.current = false;
                    probeSeqRef.current += 1;
                    if (probeTimerRef.current) {
                      clearTimeout(probeTimerRef.current);
                      probeTimerRef.current = null;
                    }
                    setAddDirProbe(null);
                    setAddInitGit(false);
                  }
                  setAddPathInput(nextVal);
                  setAddError('');
                }}
                placeholder="~/Desktop/my-project"
                className="w-full bg-canvas-warm border border-canvas-deep rounded-panel px-3 py-3 text-[1rem] text-ink font-body focus:outline-none focus:border-accent/50"
              />
              <div className="mt-3">
                <label className="inline-flex items-center gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body cursor-pointer select-none">
                  <input
                    type="checkbox"
                    data-testid="add-project-init-git-checkbox"
                    checked={addInitGit}
                    disabled={addingProject}
                    onChange={(e) => {
                      userTouchedInitGitRef.current = true;
                      setAddInitGit(e.target.checked);
                    }}
                    className="w-4 h-4 rounded border border-canvas-deep accent-accent cursor-pointer"
                  />
                  <span>同时初始化 Git 仓库</span>
                </label>
                <div className="mt-1 pl-6 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                  {addDirProbing
                    ? '正在检测目录状态…'
                    : addDirProbe?.isGitRepo
                      ? '该目录已是 Git 仓库，将保持原样不动'
                      : addDirProbe && !addDirProbe.exists
                        ? '目录不存在，新建后将默认勾选初始化 Git 仓库'
                        : addDirProbe?.isEmpty
                          ? '检测到空文件夹，默认勾选初始化 Git 仓库'
                          : addDirProbe && addDirProbe.exists && !addDirProbe.isEmpty
                            ? '检测到已有非空文件夹，默认不改动（可按需手动勾选）'
                            : '新建或空文件夹默认勾选；已有非空文件夹默认不改动'}
                </div>
              </div>
              {addError && <div className="mt-2 text-[length:var(--fs-ui)] leading-[1.2] text-error font-body">{addError}</div>}
              <div className="mt-4 flex justify-end gap-2">
                <button type="button" onClick={() => setAddDialogOpen(false)} className="px-3 py-2 rounded-lg text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:bg-canvas-warm">
                  取消
                </button>
                <button disabled={addingProject || !addPathInput.trim()} className="px-4 py-2 rounded-lg bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] disabled:opacity-50">
                  {addingProject ? '添加中...' : '添加'}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body,
      )}
      {!isSidebarRestricted && wtProject && createPortal((
        <WorktreePickerModal
          wtProject={wtProject}
          worktreeList={worktreeList}
          worktreeBranches={worktreeBranches}
          newWorktreeName={newWorktreeName}
          setNewWorktreeName={setNewWorktreeName}
          newWorktreeBase={newWorktreeBase}
          setNewWorktreeBase={setNewWorktreeBase}
          wtBaseOpen={wtBaseOpen}
          setWtBaseOpen={setWtBaseOpen}
          wtBaseBtnRef={wtBaseBtnRef}
          wtExpand={wtExpand}
          setWtExpand={setWtExpand}
          wtAgentOpen={wtAgentOpen}
          setWtAgentOpen={setWtAgentOpen}
          onClose={() => setWtProject(null)}
          onRefresh={() => openWorktreePicker()}
          enterWorktree={enterWorktree}
          createWorktree={createWorktree}
          revealWorktree={revealWorktree}
          mergeWorktree={mergeWorktree}
          deleteWorktree={deleteWorktree}
          toggleWtCommits={toggleWtCommits}
          toggleWtDirty={toggleWtDirty}
          wtToggleFile={wtToggleFile}
          wtCommit={wtCommit}
          wtBaseLabel={wtBaseLabel}
        />
      ), document.body)}
    </div>
  );
}

// worktree 选择/新建弹窗(原 SessionList 内联 JSX 原样搬出为受控子组件;
// state 与动作全部由 UnifiedSidebar 持有,行为不变)。
function WorktreePickerModal({
  wtProject, worktreeList, worktreeBranches,
  newWorktreeName, setNewWorktreeName, newWorktreeBase, setNewWorktreeBase,
  wtBaseOpen, setWtBaseOpen, wtBaseBtnRef, wtExpand, setWtExpand,
  wtAgentOpen, setWtAgentOpen, onClose, onRefresh,
  enterWorktree, createWorktree, revealWorktree, mergeWorktree, deleteWorktree,
  toggleWtCommits, toggleWtDirty, wtToggleFile, wtCommit, wtBaseLabel,
}) {
  const selProjPath = useStore((s) => s.selectedProject?.path);
  // r147 K4:Esc 只关本弹窗(同右上角 ✕)。挂 window 捕获、stopPropagation,理由同上方路径弹窗:
  // 不拦就冒到会话级监听,在分支名框里按 Esc 会停掉正在生成的回合。起点分支下拉开着时这一击归下拉
  // (下拉自己的 Esc 监听也挂 window 捕获,同一相位谁先谁后看注册顺序,靠不住 —— 由这里主动让行)。
  useEffect(() => {
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (wtBaseOpen) return;
      if (document.querySelector('[data-cgui-confirm]')) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [wtBaseOpen, onClose]);
  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 backdrop-blur-soft animate-fade-in"
      onClick={onClose}
    >
      <div
        className="glass-popover w-[480px] max-w-[calc(var(--app-w,100vw)-1.5rem)] max-h-[min(80vh,calc(var(--app-h,100dvh)-2rem))] flex flex-col py-1 animate-glass-rise"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-2.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body flex items-center justify-between border-b border-canvas-deep shrink-0">
          <span>管理隔离分支 · {formatPathShort(wtProject.path)}</span>
          <div className="flex items-center gap-1">
            <button onClick={onRefresh} title="刷新列表"
              className="p-1 hover:bg-canvas-warm rounded" disabled={worktreeList === null}>
              <RefreshCw size={14} className={worktreeList === null ? 'animate-spin' : ''} />
            </button>
            <button onClick={onClose} className="p-1 hover:bg-canvas-warm rounded">
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {worktreeList === null ? (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-6 text-center font-body">加载中…</div>
          ) : worktreeList.error ? (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-red-600 py-6 text-center font-body px-4">{worktreeList.error}</div>
          ) : worktreeList.length === 0 ? (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-6 text-center font-body">没有现有 worktree</div>
          ) : (() => {
            const isAgentTree = (t) => /[\\/]\.claude[\\/]worktrees[\\/]agent-/.test(t.path || '');
            const agentTrees = worktreeList.filter(isAgentTree);
            const userTrees = worktreeList.filter((t) => !isAgentTree(t));
            const mainBranchName = worktreeList.find((t) => t.isMain)?.branch;
            const renderTree = (t) => (
              <div key={t.path} className="mb-1">
               <div className="flex items-stretch gap-1">
                {/* 行容器 div role=button:徽章是可点击控件,button 嵌 button 非法(WKWebView) */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => { if (!t.prunable) enterWorktree(t); }}
                  onKeyDown={(e) => { if (!t.prunable && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); enterWorktree(t); } }}
                  title={t.prunable ? '目录已丢失(被手动删除),只能删除此记录' : undefined}
                  className={`flex-1 min-w-0 text-left px-3 py-2 rounded-lg border transition-colors group ${t.prunable ? 'opacity-50 cursor-not-allowed border-canvas-deep' : selProjPath === t.path ? 'border-accent bg-accent/8 cursor-pointer' : 'border-canvas-deep hover:bg-canvas-warm cursor-pointer'}`}
                >
                  <div className="flex items-center gap-2 mb-0.5 min-w-0 flex-wrap">
                    <GitBranch size={14} className="text-accent shrink-0" />
                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-mono text-ink truncate min-w-0">
                      {(!t.branch || t.branch === '(detached)') ? '游离提交（未挂分支）' : t.branch}
                    </span>
                    {t.isMain && (
                      <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-body">主</span>
                    )}
                    {selProjPath === t.path && (
                      <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-accent/15 text-accent rounded font-body">当前</span>
                    )}
                    {t.prunable && (
                      <span className="text-[length:var(--fs-ui)] leading-[1.2] px-1.5 py-0.5 cg-tone-err rounded font-body">目录已丢失</span>
                    )}
                    {t.aheadCount > 0 && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); toggleWtCommits(t); }}
                        title={`领先${wtBaseLabel(t)} ${t.aheadCount} 个提交,点击查看列表`}
                        className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1.5 py-0.5 rounded font-body transition-colors ${wtExpand?.path === t.path && wtExpand.mode === 'commits' ? 'bg-accent/20 text-accent' : 'cg-tone-info cg-tone-hover'}`}
                      >
                        领先 <span className="font-mono tabular-nums">{t.aheadCount}</span> 提交
                      </button>
                    )}
                    {t.behindCount > 0 && (
                      <span
                        title={`${wtBaseLabel(t)}有 ${t.behindCount} 个此树没有的提交`}
                        className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1.5 py-0.5 rounded font-body cg-tone-warn"
                      >
                        落后 <span className="font-mono tabular-nums">{t.behindCount}</span>
                      </span>
                    )}
                    {t.dirtyFileCount > 0 && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); toggleWtDirty(t); }}
                        title="未提交的文件,点击勾选提交"
                        className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1.5 py-0.5 rounded font-body transition-colors ${wtExpand?.path === t.path && wtExpand.mode === 'dirty' ? 'bg-accent/20 text-accent' : 'bg-warning/15 text-warning hover:bg-warning/25'}`}
                      >
                        <span className="font-mono tabular-nums">{t.dirtyFileCount}</span> 未提交文件
                      </button>
                    )}
                  </div>
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono truncate">{t.path}</div>
                  {t.lastCommit?.subject && (
                    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body truncate mt-0.5">
                      {t.lastCommit.subject}
                      <span className="text-ink-ghost ml-2 font-mono">
                        {t.lastCommit.ts ? new Date(t.lastCommit.ts).toLocaleDateString('zh-CN') : ''}
                      </span>
                    </div>
                  )}
                </div>
                {!t.prunable && (
                  <button
                    onClick={(e) => revealWorktree(t, e)}
                    title="在文件管理器中显示"
                    className="shrink-0 px-2 rounded-lg border border-canvas-deep text-ink-faint hover:text-ink hover:bg-canvas-warm transition-colors flex items-center"
                  >
                    <FolderOpen size={14} />
                  </button>
                )}
                {!t.isMain && !t.prunable && t.aheadCount > 0 && (
                  <button
                    onClick={(e) => mergeWorktree(t, e)}
                    title={`合并到 ${mainBranchName || '主工作树当前分支'}（相对${wtBaseLabel(t)}领先 ${t.aheadCount} 个提交）` + (t.behindCount > 0 ? `。该树落后${wtBaseLabel(t)} ${t.behindCount} 个提交,合并可能产生冲突` : '')}
                    className="shrink-0 px-2 rounded-lg border border-canvas-deep text-ink-faint hover:text-accent hover:border-accent/40 hover:bg-canvas-warm transition-colors flex items-center"
                  >
                    <GitMerge size={14} />
                  </button>
                )}
                {!t.isMain && (
                  <button
                    onClick={(e) => deleteWorktree(t, e)}
                    title="删除此 worktree（弹窗可勾选是否连分支一起删）"
                    className="shrink-0 px-2 rounded-lg border border-canvas-deep text-ink-faint hover:text-error hover:border-error/40 hover:bg-error-subtle transition-colors flex items-center"
                  >
                    <Trash2 size={14} />
                  </button>
                )}
               </div>
               {wtExpand?.path === t.path && (
                 <div
                   style={{ marginRight: 35 * ((t.prunable ? 0 : 1) + (!t.isMain && !t.prunable && t.aheadCount > 0 ? 1 : 0) + (t.isMain ? 0 : 1)) }}
                   className="mt-1 ml-2 rounded-lg border border-canvas-deep bg-canvas-warm/40 p-2 animate-fade-in">
                   {wtExpand.loading ? (
                     <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-2 text-center font-body">加载中…</div>
                   ) : wtExpand.error ? (
                     <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-red-600 py-2 text-center font-body px-2">{wtExpand.error}</div>
                   ) : wtExpand.notice ? (
                     <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-2 text-center font-body px-2">{wtExpand.notice}</div>
                   ) : wtExpand.mode === 'commits' ? (
                     (wtExpand.commits || []).length === 0 ? (
                       <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-2 text-center font-body">没有领先的提交</div>
                     ) : (
                       <div className="flex flex-col gap-1">
                         {wtExpand.commits.map((c) => (
                           <div key={c.sha} className="flex items-baseline gap-2 min-w-0">
                             <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-accent shrink-0">{c.sha.slice(0, 7)}</span>
                             <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body truncate min-w-0 flex-1">{c.subject}</span>
                             <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-ghost font-mono shrink-0">
                               {c.ts ? new Date(c.ts).toLocaleDateString('zh-CN') : ''}
                             </span>
                           </div>
                         ))}
                       </div>
                     )
                   ) : (
                     (wtExpand.files || []).length === 0 ? (
                       <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-2 text-center font-body">没有未提交的文件</div>
                     ) : (
                       <div className="flex flex-col gap-1.5">
                         <div className="max-h-40 overflow-y-auto flex flex-col gap-0.5">
                           {wtExpand.files.map((f) => (
                             <label key={f.file} className="flex items-center gap-2 min-w-0 cursor-pointer hover:bg-canvas-warm rounded px-1 py-0.5">
                               <input
                                 type="checkbox"
                                 checked={wtExpand.checked?.has(f.file) || false}
                                 onChange={() => wtToggleFile(f.file)}
                                 className="shrink-0"
                               />
                               <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-amber-700 shrink-0 w-5">{f.status || '?'}</span>
                               <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-soft truncate min-w-0">{f.file}</span>
                             </label>
                           ))}
                         </div>
                         <input
                           type="text"
                           value={wtExpand.message || ''}
                           onChange={(e) => setWtExpand((s) => s && s.path === t.path ? { ...s, message: e.target.value } : s)}
                           placeholder="commit message"
                           className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink focus:outline-none focus:border-accent/40"
                         />
                         <div className="flex items-center justify-between gap-2">
                           <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">已选 {wtExpand.checked?.size || 0} / {wtExpand.files.length} 个文件</span>
                           <button
                             type="button"
                             disabled={wtExpand.committing}
                             onClick={() => wtCommit(t)}
                             className="btn-accent px-3 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50"
                           >
                             {wtExpand.committing ? '提交中…' : '提交所选'}
                           </button>
                         </div>
                       </div>
                     )
                   )}
                 </div>
               )}
              </div>
            );
            return (
              <>
                {userTrees.map(renderTree)}
                {agentTrees.length > 0 && (
                  <div className="mt-1">
                    <button
                      type="button"
                      onClick={() => setWtAgentOpen((v) => !v)}
                      className="w-full flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body hover:bg-canvas-warm rounded-lg transition-colors"
                    >
                      <ChevronDown size={14} className={`transition-transform ${wtAgentOpen ? '' : '-rotate-90'}`} />
                      <span>agent 临时工作树</span>
                      <span className="font-mono">×{agentTrees.length}</span>
                    </button>
                    {wtAgentOpen && agentTrees.map(renderTree)}
                  </div>
                )}
              </>
            );
          })()}
        </div>
        <div className="border-t border-canvas-deep p-3 bg-canvas-warm/40 shrink-0">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body mb-1.5">新建 worktree</div>
          <div className="flex gap-1.5">
            <input
              type="text"
              value={newWorktreeName}
              onChange={(e) => setNewWorktreeName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) createWorktree(); }}
              placeholder="分支名 (如 feature-X)"
              className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink focus:outline-none focus:border-accent/40"
            />
            {worktreeBranches.length > 0 && (
              <div ref={wtBaseBtnRef} className="relative shrink-0 max-w-[38%]">
                <button
                  type="button"
                  onClick={() => setWtBaseOpen((v) => !v)}
                  title="新工作树里的代码从哪条分支的最新提交开始复制。默认=当前分支"
                  className="w-full flex items-center gap-1 bg-canvas border border-canvas-deep rounded px-1.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink focus:outline-none focus:border-accent/40 hover:border-accent/40"
                >
                  <span className="truncate flex-1 text-left">{newWorktreeBase ? `起点：${newWorktreeBase}` : '起点：当前分支'}</span>
                  <ChevronDown size={14} className={`shrink-0 text-ink-faint transition-transform ${wtBaseOpen ? 'rotate-180' : ''}`} />
                </button>
                <AnchoredPopover anchorRef={wtBaseBtnRef} open={wtBaseOpen} onRequestClose={() => setWtBaseOpen(false)}
                  drop="up" align="right"
                  className="w-60 max-w-[calc(var(--app-w,100vw)-1.5rem)] py-1 max-h-56 overflow-y-auto">
                  {['', ...worktreeBranches.slice(0, 50)].map((b) => (
                    <button
                      key={b || '(HEAD)'}
                      type="button"
                      onClick={() => { setNewWorktreeBase(b); setWtBaseOpen(false); }}
                      className={`w-full text-left px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono truncate hover:bg-canvas-warm ${newWorktreeBase === b ? 'text-accent' : 'text-ink-soft'}`}
                    >
                      {b ? b : '当前分支（默认）'}
                    </button>
                  ))}
                  {worktreeBranches.length > 50 && (
                    <button type="button" disabled
                      className="w-full text-left px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-faint cursor-default">
                      (仅显示前 50 条,共 {worktreeBranches.length} 条)
                    </button>
                  )}
                </AnchoredPopover>
              </div>
            )}
            <button
              onClick={createWorktree}
              className="btn-accent px-3 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-body"
            >
              新建
            </button>
          </div>
          <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mt-1.5">
            创建 <code className="font-mono">gui/&lt;name&gt;</code> 分支 + 检出到隔离工作树
          </p>
        </div>
      </div>
    </div>
  );
}
