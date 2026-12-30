import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { save as tauriSaveDialog } from '@tauri-apps/plugin-dialog';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Code2,
  Copy,
  CornerLeftUp,
  Download,
  ExternalLink,
  Eye,
  FileDiff,
  FileText,
  Film,
  FolderOpen,
  FolderTree,
  Image,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
  Target,
  Trash2,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { usePanelScope } from './PanelScopeContext.jsx';
import { MarkdownRenderer } from './MarkdownRenderer.jsx';
import { ChatWorkspaceProvider } from './ChatLinkPopover.jsx';
import { DiffViewer } from './DiffViewer.jsx';
import { PreviewBody } from './ArtifactPreview.jsx';
import { UiSelect } from './UiSelect.jsx';
import {
  ARTIFACT_REVIEW_STATE_OPTIONS,
  PLAN_REVIEW_FILL_COMMENTS_EVENT,
  detectPendingPlanReview,
  doesArtifactDockOwnCommentBar,
  formatArtifactReviewCommentsForPrompt,
  inlineCommentSessionKey,
  isArtifactWriteAllowedByAuth,
  isTaskCommentOutdated,
  normalizeDisplayPath,
} from '../utils/inlineComments.js';
import {
  useInlineComments,
  InlineCommentSummaryBar,
  CommentableCodeLines,
  SelectionCommentZone,
} from './InlineCommentLayer.jsx';
import { Splitter, useResizable } from '../hooks/useResizable.jsx';
import { getLayoutDim, setLayoutDim } from '../hooks/useBoundaryDrag.js';
import { copyText } from '../utils/clipboard.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { canRevealLocalPath } from '../utils/revealFile.js';
import { useRevealFile } from '../hooks/useRevealFile.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { fileBaseName, officeMediaKind } from '../utils/officeMedia.js';
import { isTauri } from '../utils/pickDirectory.js';
import {
  extractMarkdownToc,
  findActiveTocId,
  relativeOffsetTop,
} from '../utils/markdownToc.js';
import { buildStaticSvgDataUrl } from '../utils/svgSanitize.js';
import {
  artifactBasename,
  extractPreviewFences,
  hasWindowsReservedOrAds,
  normalizeFenceLangFamily,
} from '../../../server/utils/artifact-id.js';

const OfficeMediaPreview = lazy(() => import('./OfficeMediaPreview.jsx'));

const EMPTY_ARRAY = Object.freeze([]);
const SPLITTER_LAYOUT_PX = 1;
const WIDE_LAYOUT_BREAKPOINT = 680;

// ① 宽屏制品列表栏（左 ↔ 右）
const DEFAULT_LIST_WIDTH = 210;
const MIN_LIST_WIDTH = 148;
const MAX_LIST_WIDTH = 380;
const MIN_VIEWER_WIDTH = 340;
const LIST_WIDTH_STORAGE_KEY = 'cgui-artifacts-list-width';

// ② 宽屏 Markdown 侧栏目录大纲（TOC ↔ 正文）
const SIDE_TOC_MIN_CONTAINER_WIDTH = 496;
const SIDE_TOC_MIN_BODY_WIDTH = 340;
const DEFAULT_TOC_WIDTH = 188;
const MIN_TOC_WIDTH = 136;
const MAX_TOC_WIDTH = 320;
const TOC_WIDTH_STORAGE_KEY = 'cgui-artifacts-toc-width';

// ③ 窄屏顶部制品列表（上 ↕ 下）
const DEFAULT_LIST_HEIGHT = 156;
const MIN_LIST_HEIGHT = 76;
const MAX_LIST_HEIGHT = 360;
const MIN_VIEWER_HEIGHT = 180;
const LIST_HEIGHT_STORAGE_KEY = 'cgui-artifacts-list-height';

const DRAFT_DEBOUNCE_MS = 300;
const TOC_SCROLL_TOP_BREATHING = 12;
const TOC_ACTIVATION_OFFSET = 24;

const FILTER_TABS = Object.freeze([
  { id: 'all', label: '全部', testId: 'artifacts-filter-all' },
  { id: 'document', label: '计划与文档', testId: 'artifacts-filter-document' },
  { id: 'changes', label: '代码变更', testId: 'artifacts-filter-changes' },
  { id: 'media', label: '媒体', testId: 'artifacts-filter-media' },
  { id: 'preview', label: '交互预览', testId: 'artifacts-filter-preview' },
]);

const REVIEW_STATE_BADGE_MAP = Object.freeze(Object.assign(Object.create(null), {
  draft: '草稿',
  in_review: '审阅中',
  approved: '已通过',
  changes_requested: '需修改',
  resolved: '已解决',
}));

const OP_LABELS = Object.freeze(Object.assign(Object.create(null), {
  write: '写入',
  edit: '编辑',
  multiedit: '多处编辑',
  plan: '计划',
  fence: '代码块',
}));

const RENDER_KIND_EXT = Object.freeze(Object.assign(Object.create(null), {
  markdown: '.md',
  html: '.html',
  svg: '.svg',
  mermaid: '.mmd',
  jsx: '.jsx',
  tsx: '.tsx',
  text: '.txt',
}));

const FENCE_SUBTITLE_MAP = Object.freeze(Object.assign(Object.create(null), {
  html: 'HTML 预览',
  svg: 'SVG 图形',
  mermaid: 'Mermaid 图表',
  jsx: 'React 组件',
}));

// r303 R3: 抽屉内落盘/围栏 .svg 制品经 DOMParser 清洗后以非同源 data:image/svg+xml 渲染静态 <img>，
// 杜绝同源 blob: URL 右键「在新标签页中打开图像」导致的交互式同源 XSS。
function StaticSvgPreview({ code, title }) {
  const [loadFailed, setLoadFailed] = useState(false);

  const dataUrl = useMemo(() => buildStaticSvgDataUrl(code), [code]);

  useEffect(() => {
    setLoadFailed(false);
  }, [dataUrl]);

  if (!code || !String(code).trim()) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-4 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
        SVG 内容为空
      </div>
    );
  }

  if (!dataUrl || loadFailed) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-4 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
        无法以静态图像解析该 SVG 内容，请切换至源码视图查看。
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 w-full overflow-auto flex items-center justify-center p-4 bg-canvas">
      <img
        data-testid="artifact-static-svg-preview"
        src={dataUrl}
        alt={title || 'SVG 预览'}
        onError={() => setLoadFailed(true)}
        className="max-w-full max-h-full object-contain block"
      />
    </div>
  );
}

function normalizePathCompare(p) {
  if (typeof p !== 'string' || !p) return '';
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function sameProjectAsScope(sess, scope) {
  if (!sess || !scope) return false;
  if (sess.projectHash && scope.projectHash && sess.projectHash === scope.projectHash) {
    return true;
  }
  if (sess.projectPath && scope.projectPath) {
    return normalizePathCompare(sess.projectPath) === normalizePathCompare(scope.projectPath);
  }
  return false;
}

function parentDirOfPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return '';
  const cleaned = filePath.replace(/[/\\]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx < 0) return '';
  if (idx === 0) return cleaned[0];
  const dir = cleaned.slice(0, idx);
  if (/^[A-Za-z]:$/.test(dir)) return `${dir}\\`;
  return dir;
}

function sanitizeExportFileName(rawName) {
  let s = typeof rawName === 'string' ? rawName.trim() : '';
  s = s.replace(/[/\\<>:"|?*\x00-\x1f\x7f]/g, '_');
  s = s.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  if (!s) s = 'artifact.txt';
  if (s.length > 120) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, Math.max(1, 120 - ext.length)) + ext;
  }
  if (hasWindowsReservedOrAds(s)) {
    s = `artifact_${s}`;
  }
  return s;
}

function buildSuggestedExportName(artifact, versionNum) {
  if (!artifact) return 'artifact.txt';
  if (artifact.sourceType === 'file' && artifact.filePath) {
    const base = artifactBasename(artifact.filePath);
    if (base) return sanitizeExportFileName(base);
  }
  const baseTitle = sanitizeExportFileName(artifact.title || 'artifact');
  const ext = RENDER_KIND_EXT[artifact.renderKind] || '.txt';
  const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(baseTitle);
  if (hasExt) return baseTitle;
  const suffix = versionNum && versionNum > 1 ? `-v${versionNum}` : '';
  return `${baseTitle}${suffix}${ext}`;
}

function formatByteLength(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function canPreviewRenderKind(renderKind) {
  return (
    renderKind === 'markdown'
    || renderKind === 'html'
    || renderKind === 'svg'
    || renderKind === 'mermaid'
    || renderKind === 'jsx'
    || renderKind === 'tsx'
    || renderKind === 'text'
    || renderKind === 'image'
    || renderKind === 'video'
  );
}

function isInteractivePreviewKind(renderKind) {
  return (
    renderKind === 'html'
    || renderKind === 'svg'
    || renderKind === 'mermaid'
    || renderKind === 'jsx'
    || renderKind === 'tsx'
  );
}

function defaultViewModeFor(artifact, versionMeta) {
  if (!artifact) return 'preview';
  if (artifact.streaming) return 'code';
  if (versionMeta?.snapshotQuality === 'patch-only') return 'diff';
  if (canPreviewRenderKind(artifact.renderKind)) return 'preview';
  return 'code';
}

function matchesFilter(artifact, filterId) {
  if (!artifact) return false;
  if (filterId === 'all') return true;
  if (filterId === 'document') {
    if (artifact.artifactKind) return artifact.artifactKind === 'plan_doc';
    return artifact.category === 'document' || artifact.category === 'plan';
  }
  if (filterId === 'changes') {
    return artifact.artifactKind === 'code_diff';
  }
  if (filterId === 'media') {
    return artifact.artifactKind === 'media';
  }
  if (filterId === 'preview') {
    if (artifact.artifactKind) return artifact.artifactKind === 'interactive_preview';
    return artifact.category === 'preview';
  }
  return true;
}

function categoryIcon(artifact) {
  if (!artifact) return FileText;
  if (artifact.artifactKind === 'media') {
    return artifact.artifactSubtype === 'video' ? Film : Image;
  }
  if (artifact.artifactKind === 'code_diff') return FileDiff;
  if (artifact.artifactSubtype === 'task') return ListChecks;
  if (artifact.category === 'plan' || artifact.sourceType === 'plan') return ClipboardList;
  if (artifact.category === 'preview') return Eye;
  return FileText;
}

// 从直播载荷或窗格消息提取流式文本块，使用共享 extractPreviewFences 生成流式草稿条目。
function extractDraftArtifactsFromStream(livePayload, paneMsgs) {
  const drafts = [];
  const seenIds = new Set();

  const pushFromText = (text, meta) => {
    if (typeof text !== 'string' || !text) return;
    const extracted = extractPreviewFences(text, {
      turnKey: meta.turnKey,
      startOrder: meta.startOrder || 0,
    });
    for (const f of extracted) {
      meta.startOrder = Math.max(meta.startOrder || 0, f.fenceOrderInTurn + 1);
      if (f.closed && !f.code.trim()) continue;
      const streaming = !f.closed;
      const slotKey = `${meta.turnKey}::${f.fenceOrderInTurn}`;
      const existingIdx = drafts.findIndex((d) => d.id === f.artifactId);
      const item = {
        id: f.artifactId,
        sourceType: 'fence',
        category: 'preview',
        renderKind: f.renderKind,
        title: f.title,
        subtitle: FENCE_SUBTITLE_MAP[f.langFamily] || f.lang,
        filePath: null,
        language: f.lang,
        langFamily: f.langFamily,
        latestVersion: 1,
        versionCount: 1,
        versionsTruncated: false,
        updatedAt: meta.timestamp || new Date().toISOString(),
        existsOnDisk: false,
        streaming,
        isDraft: true,
        slotKey,
        turnKey: meta.turnKey,
        fenceOrderInTurn: f.fenceOrderInTurn,
        draftContent: f.code,
        versions: [
          {
            version: 1,
            turnIndex: meta.turnIndex ?? 0,
            turnUuid: meta.turnUuid || null,
            turnPrompt: meta.turnPrompt || '',
            timestamp: meta.timestamp || new Date().toISOString(),
            op: 'fence',
            snapshotQuality: streaming ? 'streaming' : 'full',
            contentHash: f.contentHash,
            byteLength: null,
            additions: 0,
            deletions: 0,
            hasDiff: false,
            oversized: false,
            subagent: null,
            approved: null,
          },
        ],
      };
      if (existingIdx >= 0) {
        drafts[existingIdx] = item;
      } else if (!seenIds.has(f.artifactId)) {
        seenIds.add(f.artifactId);
        drafts.push(item);
      }
    }
  };

  if (livePayload && typeof livePayload === 'object') {
    const turnKey = livePayload.turnKey || livePayload.turnUuid || `turn-${livePayload.turnIndex || 'live'}`;
    const meta = {
      turnKey,
      turnIndex: livePayload.turnIndex ?? 0,
      turnUuid: livePayload.turnUuid || null,
      turnPrompt: livePayload.turnPrompt || '',
      timestamp: livePayload.timestamp || new Date().toISOString(),
      startOrder: 0,
    };
    const blocks = Array.isArray(livePayload.blocks) ? livePayload.blocks : [];
    const textBlocks = blocks.filter((b) => b && b.type === 'text' && typeof b.content === 'string' && b.content);
    if (textBlocks.length > 0) {
      for (const b of textBlocks) pushFromText(b.content, meta);
    } else if (typeof livePayload.text === 'string' && livePayload.text) {
      pushFromText(livePayload.text, meta);
    }
  }

  // 兜底检查 paneMessages 末尾本地尚未落盘的流式/chat- 消息
  if (Array.isArray(paneMsgs) && paneMsgs.length > 0) {
    for (let i = Math.max(0, paneMsgs.length - 6); i < paneMsgs.length; i += 1) {
      const m = paneMsgs[i];
      if (!m || typeof m !== 'object') continue;
      const uuid = typeof m.uuid === 'string' ? m.uuid : '';
      const isLocalLive = uuid === 'streaming' || uuid.startsWith('streaming-') || uuid.startsWith('chat-');
      if (!isLocalLive) continue;
      const meta = {
        turnKey: uuid || `local-${i}`,
        turnIndex: i + 1,
        turnUuid: uuid && !uuid.startsWith('streaming') && !uuid.startsWith('chat-') ? uuid : null,
        turnPrompt: '',
        timestamp: m.timestamp || new Date().toISOString(),
        startOrder: 0,
      };
      const blocks = Array.isArray(m.blocks) ? m.blocks : [];
      const textBlocks = blocks.filter((b) => b && b.type === 'text' && typeof (b.content ?? b.text) === 'string');
      if (textBlocks.length > 0) {
        for (const b of textBlocks) pushFromText(b.content ?? b.text, meta);
      } else if (Array.isArray(m.text)) {
        for (const t of m.text) pushFromText(t, meta);
      } else if (typeof m.text === 'string') {
        pushFromText(m.text, meta);
      }
    }
  }

  return drafts;
}

// 行号对齐只读代码区（r329b 统一复用 CommentableCodeLines；>4000 行自动降级纯 <pre>）
function CodeLinesView({ code, ...commentProps }) {
  return <CommentableCodeLines code={code} variant="artifact" {...commentProps} />;
}

export function ArtifactsPanel() {
  const selectedSession = useStore((s) => s.selectedSession);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const pendingPermissions = useStore((s) => s.pendingPermissions);
  const paneSessions = useStore((s) => s.paneSessions);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const paneMessages = useStore((s) => s.paneMessages);
  const paneMessagesSid = useStore((s) => s.paneMessagesSid);
  const { isLocked, lockedScope, effectiveSession } = usePanelScope();
  const canMutateArtifacts = isArtifactWriteAllowedByAuth(remoteAuth);

  const rootRef = useRef(null);
  const lastLockedSessionRef = useRef({ scopeKey: '', session: null });

  const focusedSession = useMemo(() => {
    return (paneSessions && paneSessions[activeTabIndex || 0]) || selectedSession || null;
  }, [paneSessions, activeTabIndex, selectedSession]);

  // 分屏跟随与锁定项目 P 多会话确定性语义（PLAN §1.2）：
  // - 未锁定：始终跟随聚焦窗格会话；
  // - 锁定项目 P：聚焦窗格仍属项目 P → 跟随该聚焦窗格会话（同项目双分屏对比）；
  //               聚焦窗格切至其他项目 Q → 保持锁定项目 P 最近活跃会话（或回落 effectiveSession）。
  const activeSession = useMemo(() => {
    if (!isLocked || !lockedScope) {
      lastLockedSessionRef.current = { scopeKey: '', session: null };
      return focusedSession;
    }
    const scopeKey = `${lockedScope.projectHash || ''}|${normalizePathCompare(lockedScope.projectPath || '')}`;
    if (lastLockedSessionRef.current.scopeKey !== scopeKey) {
      lastLockedSessionRef.current = { scopeKey, session: null };
    }
    if (focusedSession && sameProjectAsScope(focusedSession, lockedScope)) {
      lastLockedSessionRef.current = { scopeKey, session: focusedSession };
      return focusedSession;
    }
    if (
      lastLockedSessionRef.current.session
      && sameProjectAsScope(lastLockedSessionRef.current.session, lockedScope)
    ) {
      return lastLockedSessionRef.current.session;
    }
    if (effectiveSession && sameProjectAsScope(effectiveSession, lockedScope)) {
      lastLockedSessionRef.current = { scopeKey, session: effectiveSession };
      return effectiveSession;
    }
    return null;
  }, [isLocked, lockedScope, focusedSession, effectiveSession]);

  const effectiveSid = activeSession?.sessionId || null;
  const effectiveProjectHash = activeSession?.projectHash || null;
  const effectiveProjectPath = activeSession?.projectPath || '';
  const sessionKey = effectiveSid && effectiveProjectHash ? `${effectiveProjectHash}::${effectiveSid}` : '';
  const artifactLockedProjectPath = isLocked ? (lockedScope?.projectPath || '') : '';
  const artifactLockedProjectHash = isLocked ? (lockedScope?.projectHash || '') : '';
  const artifactCommentSessionKey = inlineCommentSessionKey({
    sessionId: effectiveSid,
    activeSession,
    isLocked,
    lockedProjectPath: artifactLockedProjectPath,
    lockedProjectHash: artifactLockedProjectHash,
  });
  const dockOwnsCommentBar = useStore((s) => doesArtifactDockOwnCommentBar(s.artifactDock, {
    panelScope: 'artifact',
    panelSessionKey: artifactCommentSessionKey,
    focusedSession: (s.paneSessions && s.paneSessions[s.activeTabIndex || 0]) || s.selectedSession || null,
  }));

  const [serverArtifacts, setServerArtifacts] = useState([]);
  const artifactMetaMap = useMemo(() => {
    const m = new Map();
    for (const a of serverArtifacts) {
      if (a?.id) m.set(a.id, a);
    }
    return m;
  }, [serverArtifacts]);

  const inlineComments = useInlineComments({
    scope: 'artifact',
    sessionId: effectiveSid,
    projectHash: effectiveProjectHash,
    activeSession,
    isLocked,
    lockedProjectPath: artifactLockedProjectPath,
    lockedProjectHash: artifactLockedProjectHash,
    readOnly: !canMutateArtifacts,
    artifactMetaMap,
  });

  const pendingPlanReview = useMemo(
    () => detectPendingPlanReview(pendingPermissions, effectiveSid),
    [pendingPermissions, effectiveSid],
  );

  // 找到当前生效会话对应的窗格消息（严格校验归属 paneMessagesSid）
  const activePaneMessages = useMemo(() => {
    if (!effectiveSid || !Array.isArray(paneMessages) || !Array.isArray(paneMessagesSid)) {
      return EMPTY_ARRAY;
    }
    const focusedIdx = activeTabIndex || 0;
    if (paneMessagesSid[focusedIdx] === effectiveSid && Array.isArray(paneMessages[focusedIdx])) {
      return paneMessages[focusedIdx];
    }
    for (let i = 0; i < paneMessagesSid.length; i += 1) {
      if (paneMessagesSid[i] === effectiveSid && Array.isArray(paneMessages[i])) {
        return paneMessages[i];
      }
    }
    return EMPTY_ARRAY;
  }, [effectiveSid, activeTabIndex, paneMessages, paneMessagesSid]);

  // ── Epoch 隔离与统一 AbortController 集合 ───────────────────────────────
  const sessionEpochRef = useRef(0);
  const controllersRef = useRef(new Set());

  const abortAllRequests = useCallback(() => {
    for (const ctrl of [...controllersRef.current]) {
      try { ctrl.abort(); } catch {}
    }
    controllersRef.current.clear();
  }, []);

  const createTrackedController = useCallback(() => {
    const ctrl = new AbortController();
    controllersRef.current.add(ctrl);
    return ctrl;
  }, []);

  const releaseTrackedController = useCallback((ctrl) => {
    controllersRef.current.delete(ctrl);
  }, []);

  useEffect(() => () => abortAllRequests(), [abortAllRequests]);

  // ── 列表、筛选、选中与详情状态 ─────────────────────────────────────────
  const [activeFilter, setActiveFilter] = useState('all'); // 'all' | 'document' | 'changes' | 'media' | 'preview'
  const [listTruncated, setListTruncated] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  // r375: 按需加载代码变更差异 + 审阅态提交与缓存清理反馈
  const [fileChangesList, setFileChangesList] = useState([]);
  const [fileChangesLoading, setFileChangesLoading] = useState(false);
  const [fileChangesError, setFileChangesError] = useState(null);
  const [fileChangesLoadedKey, setFileChangesLoadedKey] = useState('');
  const [reviewSaving, setReviewSaving] = useState(false);
  const [reviewNotice, setReviewNotice] = useState('');
  const reviewNoticeTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(reviewNoticeTimerRef.current), []);
  const [clearingStorage, setClearingStorage] = useState(false);

  const [selectedArtifactId, setSelectedArtifactId] = useState(null);
  const selectedArtifactIdRef = useRef(null);
  selectedArtifactIdRef.current = selectedArtifactId;
  const [selectedVersion, setSelectedVersion] = useState(null);
  const [viewMode, setViewMode] = useState('preview'); // 'preview' | 'code' | 'diff'
  const [htmlAnnotateEnabled, setHtmlAnnotateEnabled] = useState(false);
  const userPickedViewModeRef = useRef(false);
  const [listLoadedTag, setListLoadedTag] = useState('');

  const [versionDetail, setVersionDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(null);
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0);

  const [diffBaseVersion, setDiffBaseVersion] = useState(null);
  const [diffResult, setDiffResult] = useState(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState(null);

  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(copyTimerRef.current), []);
  const [exporting, setExporting] = useState(false);

  // r330: 轻量本地办公/音视频只读预览入口（复用 OfficeMediaPreview，不污染会话制品列表）
  const [localPickerOpen, setLocalPickerOpen] = useState(false);
  const [localPathInput, setLocalPathInput] = useState('');
  const [localPreview, setLocalPreview] = useState(null); // { path, name, kind } | null
  const [localQuickFiles, setLocalQuickFiles] = useState([]);

  const openLocalFilePreview = useCallback((rawTarget) => {
    const trimmed = String(rawTarget || '').trim();
    if (!trimmed) return;
    setLocalPreview({
      path: trimmed,
      name: fileBaseName(trimmed),
      kind: officeMediaKind(trimmed),
    });
    setLocalPickerOpen(false);
  }, []);

  const submitLocalPreviewInput = useCallback(() => {
    openLocalFilePreview(localPathInput);
  }, [localPathInput, openLocalFilePreview]);

  useEffect(() => {
    if (!localPickerOpen || !effectiveProjectPath) {
      setLocalQuickFiles([]);
      return undefined;
    }
    const ctrl = new AbortController();
    fetch(`/api/files/list?path=${encodeURIComponent(effectiveProjectPath)}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (ctrl.signal.aborted || !d || !Array.isArray(d.entries)) return;
        const candidates = d.entries
          .filter((entry) => entry && !entry.isDir && officeMediaKind(entry.name))
          .slice(0, 12);
        setLocalQuickFiles(candidates);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [localPickerOpen, effectiveProjectPath]);

  const handleOpenLocalDefaultApp = useCallback(async (targetPath) => {
    if (!targetPath) return;
    try {
      await fetch('/api/files/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
    } catch {}
  }, []);

  // ── 流式草稿 + 槽位无缝接管（draftSlotToArtifactId）─────────────────────
  const [liveStreamRaw, setLiveStreamRaw] = useState(null);
  const [streamDrafts, setStreamDrafts] = useState([]);
  const draftSlotToArtifactIdRef = useRef(new Map()); // slotKey -> { id, langFamily, turnKey, turnUuid, wasStreaming }
  const pendingSelectRef = useRef(null); // { sessionId?, artifactId, version? }

  // 读取可能由外部事件在面板挂载前写入的待定位目标与实时流快照
  useEffect(() => {
    const pending = window.__cguiPendingArtifactSelect;
    if (pending && (pending.artifactId || pending.filePath || pending.relPath || pending.title)) {
      pendingSelectRef.current = { ...pending };
      delete window.__cguiPendingArtifactSelect;
    }
    const liveSnap = window.__cguiArtifactsLiveStream;
    if (liveSnap && liveSnap.sessionId && liveSnap.sessionId === effectiveSid) {
      setLiveStreamRaw(liveSnap);
    }
  }, [effectiveSid]);

  // 监听实时流同步事件（供 SessionDetail 推送当前流式文本块）
  useEffect(() => {
    const onStreamSync = (e) => {
      const d = e?.detail;
      if (!d || typeof d !== 'object') return;
      if (!effectiveSid || d.sessionId !== effectiveSid) return;
      if (d.cleared || d.isStreaming === false) {
        setLiveStreamRaw(null);
        return;
      }
      setLiveStreamRaw(d);
    };
    window.addEventListener('cgui:artifacts-stream-sync', onStreamSync);
    return () => window.removeEventListener('cgui:artifacts-stream-sync', onStreamSync);
  }, [effectiveSid]);

  // 300ms debounce 提取流式草稿围栏
  useEffect(() => {
    if (!effectiveSid) {
      setStreamDrafts([]);
      return undefined;
    }
    const timer = setTimeout(() => {
      const nextDrafts = extractDraftArtifactsFromStream(liveStreamRaw, activePaneMessages);
      // 检查流式槽位 ID 演化（如前半段用 slot 哈希，后半段出现标题变为 title 哈希）
      for (const d of nextDrafts) {
        const prevSlot = draftSlotToArtifactIdRef.current.get(d.slotKey);
        if (prevSlot && prevSlot.id !== d.id) {
          setSelectedArtifactId((curId) => (curId === prevSlot.id ? d.id : curId));
        }
        draftSlotToArtifactIdRef.current.set(d.slotKey, {
          id: d.id,
          langFamily: d.langFamily,
          turnKey: d.turnKey,
          turnUuid: d.versions[0]?.turnUuid || null,
          contentHash: d.versions[0]?.contentHash || null,
          wasStreaming: d.streaming,
        });
      }
      setStreamDrafts(nextDrafts);
    }, DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [effectiveSid, liveStreamRaw, activePaneMessages]);

  // ── 生效会话切换：立刻递增 Epoch、取消全部在途请求并清空旧会话状态 ─────
  useEffect(() => {
    sessionEpochRef.current += 1;
    abortAllRequests();
    draftSlotToArtifactIdRef.current.clear();
    userPickedViewModeRef.current = false;

    setServerArtifacts([]);
    setListTruncated(false);
    setListLoading(false);
    setListError(null);
    setListLoadedTag('');
    setFileChangesList([]);
    setFileChangesLoading(false);
    setFileChangesError(null);
    setFileChangesLoadedKey('');
    setReviewNotice('');
    setSelectedArtifactId(null);
    setSelectedVersion(null);
    setViewMode('preview');
    setVersionDetail(null);
    setDetailLoading(false);
    setDetailError(null);
    setLocalPreview(null);
    setLocalPickerOpen(false);
    setLocalPathInput('');
    setDiffBaseVersion(null);
    setDiffResult(null);
    setDiffLoading(false);
    setDiffError(null);
    setLiveStreamRaw(
      window.__cguiArtifactsLiveStream?.sessionId === effectiveSid
        ? window.__cguiArtifactsLiveStream
        : null,
    );
    setStreamDrafts([]);
  }, [sessionKey, effectiveSid, abortAllRequests]);

  // ── 监听外部定位与会话刷新事件 ─────────────────────────────────────────
  useEffect(() => {
    const onSelect = (e) => {
      const d = e?.detail;
      if (!d || (!d.artifactId && !d.filePath && !d.relPath && !d.title)) return;
      pendingSelectRef.current = {
        sessionId: d.sessionId || null,
        artifactId: d.artifactId || null,
        filePath: d.filePath || '',
        relPath: d.relPath || '',
        title: d.title || '',
        version: Number.isInteger(d.version) && d.version >= 1 ? d.version : null,
      };
      delete window.__cguiPendingArtifactSelect;
      // 触发重定位检查
      setRefreshNonce((n) => n + 1);
    };

    let debounceTimer = null;
    const triggerRefresh = (delay = 350) => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        setRefreshNonce((n) => n + 1);
      }, delay);
    };

    const onSessionsChanged = (e) => {
      if (!effectiveSid) return;
      const p = e?.detail?.path;
      const ph = e?.detail?.projectHash;
      if (typeof p === 'string' && p && !p.includes(effectiveSid)) return;
      if (ph && effectiveProjectHash && ph !== effectiveProjectHash) return;
      triggerRefresh(300);
    };
    const onChatDone = () => {
      if (effectiveSid) triggerRefresh(250);
    };
    const onWsReconnect = () => {
      if (effectiveSid) triggerRefresh(100);
    };
    const onProjectFileChange = () => {
      if (effectiveSid) triggerRefresh(600);
    };

    window.addEventListener('cgui:artifacts-select', onSelect);
    window.addEventListener('cgui:sessions-changed', onSessionsChanged);
    window.addEventListener('cgui:chat-done', onChatDone);
    window.addEventListener('cgui:ws-reconnected', onWsReconnect);
    window.addEventListener('cgui:project-file-change', onProjectFileChange);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      window.removeEventListener('cgui:artifacts-select', onSelect);
      window.removeEventListener('cgui:sessions-changed', onSessionsChanged);
      window.removeEventListener('cgui:chat-done', onChatDone);
      window.removeEventListener('cgui:ws-reconnected', onWsReconnect);
      window.removeEventListener('cgui:project-file-change', onProjectFileChange);
    };
  }, [effectiveSid, effectiveProjectHash]);

  // ── 拉取后端权威列表 ───────────────────────────────────────────────────
  useEffect(() => {
    if (!effectiveSid || !effectiveProjectHash) return undefined;
    if (refreshNonce > 0) {
      void inlineComments.reloadServerComments();
    }
    const epoch = sessionEpochRef.current;
    const ctrl = createTrackedController();
    setListLoading(true);
    setListError(null);

    const url = `/api/sessions/${encodeURIComponent(effectiveSid)}/artifacts?projectHash=${encodeURIComponent(effectiveProjectHash)}`;
    fetch(url, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted) return;
        if (!res.ok) {
          // 新建草稿/未落盘会话返 404 时静默为空，不砸错误页
          if (res.status === 404 && body?.code === 'ARTIFACT_SESSION_NOT_FOUND') {
            setServerArtifacts([]);
            setListTruncated(false);
            setListError(null);
            return;
          }
          setListError(body?.error || `加载产物列表失败 (${res.status})`);
          return;
        }
        const nextList = Array.isArray(body?.artifacts) ? body.artifacts : [];
        setServerArtifacts(nextList);
        setListTruncated(Boolean(body?.truncated));
        setListError(null);

        // 槽位无缝接管：检查草稿槽位是否已被服务端正式条目落盘替代
        if (draftSlotToArtifactIdRef.current.size > 0 && nextList.length > 0) {
          for (const [slotKey, slotMeta] of [...draftSlotToArtifactIdRef.current.entries()]) {
            let matchedServer = nextList.find((a) => a.id === slotMeta.id);
            if (!matchedServer) {
              matchedServer = nextList.find((a) => {
                if (a.sourceType !== 'fence') return false;
                const aFam = normalizeFenceLangFamily(a.language) || normalizeFenceLangFamily(a.renderKind);
                if (slotMeta.langFamily && aFam && aFam !== slotMeta.langFamily) return false;
                const versions = Array.isArray(a.versions) ? a.versions : [];
                if (slotMeta.contentHash && versions.some((v) => v.contentHash === slotMeta.contentHash)) {
                  return true;
                }
                if (slotMeta.turnUuid && versions.some((v) => v.turnUuid === slotMeta.turnUuid)) {
                  return true;
                }
                return false;
              });
            }
            if (matchedServer) {
              if (selectedArtifactIdRef.current === slotMeta.id) {
                setSelectedArtifactId(matchedServer.id);
                setSelectedVersion(matchedServer.latestVersion);
                if (slotMeta.wasStreaming && !userPickedViewModeRef.current) {
                  setViewMode('preview');
                }
              }
              draftSlotToArtifactIdRef.current.set(slotKey, {
                ...slotMeta,
                id: matchedServer.id,
                wasStreaming: false,
              });
            }
          }
        }
      })
      .catch((err) => {
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted || err?.name === 'AbortError') return;
        setListError(err?.message || '加载产物列表失败');
      })
      .finally(() => {
        releaseTrackedController(ctrl);
        if (epoch === sessionEpochRef.current && !ctrl.signal.aborted) {
          setListLoading(false);
          setListLoadedTag(sessionKey);
        }
      });

    return () => {
      ctrl.abort();
      releaseTrackedController(ctrl);
    };
  }, [effectiveSid, effectiveProjectHash, sessionKey, refreshNonce, createTrackedController, releaseTrackedController]);

  // ── 合并后端权威列表 + 未被接管的流式草稿 ───────────────────────────────
  const mergedArtifacts = useMemo(() => {
    const serverIds = new Set(serverArtifacts.map((a) => a.id));
    const serverFenceHashes = new Set();
    for (const a of serverArtifacts) {
      if (a.sourceType === 'fence' && Array.isArray(a.versions)) {
        for (const v of a.versions) {
          if (v?.contentHash) serverFenceHashes.add(`${normalizeFenceLangFamily(a.language) || a.renderKind}:${v.contentHash}`);
        }
      }
    }
    const extraDrafts = streamDrafts.filter((d) => {
      if (serverIds.has(d.id)) return false;
      const hashKey = `${d.langFamily}:${d.versions[0]?.contentHash || ''}`;
      if (!d.streaming && d.versions[0]?.contentHash && serverFenceHashes.has(hashKey)) return false;
      return true;
    });
    return [...extraDrafts, ...serverArtifacts];
  }, [serverArtifacts, streamDrafts]);

  // ── 消费待定位 cgui:artifacts-select 目标（支持 artifactId 与 filePath/relPath/title 精准定位）──
  useEffect(() => {
    const pending = pendingSelectRef.current;
    if (!pending || (!pending.artifactId && !pending.filePath && !pending.relPath && !pending.title)) return;
    if (pending.sessionId && effectiveSid && pending.sessionId !== effectiveSid) return;

    const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const targetFp = normPath(pending.filePath);
    const targetRel = normPath(pending.relPath);
    const targetTitle = String(pending.title || '').trim().toLowerCase();

    const hit = pending.artifactId
      ? mergedArtifacts.find((a) => a.id === pending.artifactId)
      : mergedArtifacts.find((a) => {
        const aFp = normPath(a.filePath);
        const aRel = normPath(a.relPath || a.relativePath || '');
        const aTitle = String(a.title || a.name || '').trim().toLowerCase();
        if (targetFp && aFp && (aFp === targetFp || (targetRel && aFp.endsWith(`/${targetRel}`)) || (aRel && targetFp.endsWith(`/${aRel}`)))) return true;
        if (targetRel && (aRel === targetRel || (aFp && aFp.endsWith(`/${targetRel}`)))) return true;
        if (targetTitle && aTitle && aTitle === targetTitle) return true;
        return false;
      });

    if (hit) {
      pendingSelectRef.current = null;
      if (!matchesFilter(hit, activeFilter)) {
        setActiveFilter('all');
      }
      userPickedViewModeRef.current = false;
      selectedArtifactIdRef.current = hit.id;
      setSelectedArtifactId(hit.id);
      const targetV = pending.version
        && Array.isArray(hit.versions)
        && hit.versions.some((v) => v.version === pending.version)
        ? pending.version
        : hit.latestVersion;
      setSelectedVersion(targetV);
      const vMeta = Array.isArray(hit.versions) ? hit.versions.find((v) => v.version === targetV) : null;
      setViewMode(defaultViewModeFor(hit, vMeta));
      return;
    }

    if (!listLoading && listLoadedTag === sessionKey) {
      pendingSelectRef.current = null;
    }
  }, [mergedArtifacts, effectiveSid, activeFilter, listLoading, listLoadedTag, sessionKey]);

  // 当前筛选下可见列表
  const filteredArtifacts = useMemo(
    () => mergedArtifacts.filter((a) => matchesFilter(a, activeFilter)),
    [mergedArtifacts, activeFilter],
  );

  // 确保选中态有效（仅在无 pendingSelect 时自动选中可见首项；用 ref 感知同帧刚完成的 pendingSelect）
  useEffect(() => {
    if (pendingSelectRef.current) return;
    if (filteredArtifacts.length === 0) {
      if (selectedArtifactId !== null) {
        selectedArtifactIdRef.current = null;
        setSelectedArtifactId(null);
        setSelectedVersion(null);
      }
      return;
    }
    const effectiveSelectedId = selectedArtifactIdRef.current ?? selectedArtifactId;
    const stillVisible = filteredArtifacts.find((a) => a.id === effectiveSelectedId);
    if (!stillVisible) {
      const first = filteredArtifacts[0];
      userPickedViewModeRef.current = false;
      selectedArtifactIdRef.current = first.id;
      setSelectedArtifactId(first.id);
      setSelectedVersion(first.latestVersion || 1);
      const vMeta = Array.isArray(first.versions)
        ? first.versions.find((v) => v.version === first.latestVersion) || first.versions[first.versions.length - 1]
        : null;
      setViewMode(defaultViewModeFor(first, vMeta));
    } else if (
      selectedVersion == null
      || (Array.isArray(stillVisible.versions)
        && stillVisible.versions.length > 0
        && !stillVisible.versions.some((v) => v.version === selectedVersion))
    ) {
      setSelectedVersion(stillVisible.latestVersion || 1);
    }
  }, [filteredArtifacts, selectedArtifactId, selectedVersion]);

  const activeArtifact = useMemo(
    () => filteredArtifacts.find((a) => a.id === selectedArtifactId) || null,
    [filteredArtifacts, selectedArtifactId],
  );

  const activeVersions = useMemo(
    () => (Array.isArray(activeArtifact?.versions) ? activeArtifact.versions : EMPTY_ARRAY),
    [activeArtifact],
  );

  const effectiveVersionNum = useMemo(() => {
    if (!activeArtifact) return null;
    if (selectedVersion != null && activeVersions.some((v) => v.version === selectedVersion)) {
      return selectedVersion;
    }
    return activeArtifact.latestVersion || activeVersions[activeVersions.length - 1]?.version || 1;
  }, [activeArtifact, activeVersions, selectedVersion]);

  const activeVersionMeta = useMemo(
    () => activeVersions.find((v) => v.version === effectiveVersionNum) || null,
    [activeVersions, effectiveVersionNum],
  );

  // ── 拉取单个版本详情（流式草稿、代码变更摘要与媒体类不请求版本正文） ──────────
  useEffect(() => {
    if (!activeArtifact || !effectiveVersionNum) {
      setVersionDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return undefined;
    }
    if (activeArtifact.artifactKind === 'code_diff' || activeArtifact.artifactKind === 'media') {
      setVersionDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return undefined;
    }
    if (activeArtifact.isDraft) {
      setVersionDetail({
        ok: true,
        artifactId: activeArtifact.id,
        sourceType: activeArtifact.sourceType,
        renderKind: activeArtifact.renderKind,
        title: activeArtifact.title,
        filePath: null,
        language: activeArtifact.language,
        version: 1,
        latestVersion: 1,
        turnIndex: activeVersionMeta?.turnIndex ?? 0,
        turnUuid: activeVersionMeta?.turnUuid || null,
        timestamp: activeArtifact.updatedAt,
        op: 'fence',
        snapshotQuality: activeArtifact.streaming ? 'streaming' : 'full',
        content: activeArtifact.draftContent ?? '',
        truncated: false,
        oversized: false,
        byteLength: null,
        diffFromPrev: null,
        additions: 0,
        deletions: 0,
        existsOnDisk: false,
        approved: null,
      });
      setDetailLoading(false);
      setDetailError(null);
      return undefined;
    }

    if (!effectiveSid || !effectiveProjectHash) return undefined;
    const epoch = sessionEpochRef.current;
    const ctrl = createTrackedController();
    setDetailLoading(true);
    setDetailError(null);

    const url = `/api/sessions/${encodeURIComponent(effectiveSid)}/artifacts/${encodeURIComponent(activeArtifact.id)}/versions/${effectiveVersionNum}?projectHash=${encodeURIComponent(effectiveProjectHash)}`;
    fetch(url, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted) return;
        if (!res.ok) {
          setVersionDetail(null);
          setDetailError(body?.error || `加载版本详情失败 (${res.status})`);
          return;
        }
        setVersionDetail(body);
        setDetailError(null);
        // 若详情收敛为 patch-only 且用户未手动切视图，切到 diff 态直接呈现增量差异
        if (body?.snapshotQuality === 'patch-only' && !userPickedViewModeRef.current) {
          setViewMode('diff');
        }
      })
      .catch((err) => {
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted || err?.name === 'AbortError') return;
        setVersionDetail(null);
        setDetailError(err?.message || '加载版本详情失败');
      })
      .finally(() => {
        releaseTrackedController(ctrl);
        if (epoch === sessionEpochRef.current && !ctrl.signal.aborted) {
          setDetailLoading(false);
        }
      });

    return () => {
      ctrl.abort();
      releaseTrackedController(ctrl);
    };
  }, [
    activeArtifact?.id,
    activeArtifact?.isDraft,
    activeArtifact?.draftContent,
    activeArtifact?.streaming,
    effectiveVersionNum,
    effectiveSid,
    effectiveProjectHash,
    refreshNonce,
    createTrackedController,
    releaseTrackedController,
  ]);

  // r375: 按需加载本会话代码变更差异（仅切至「代码变更」页签或选中 code_diff 产物时触发）
  const shouldLoadFileChanges = Boolean(
    effectiveSid
    && effectiveProjectHash
    && (activeFilter === 'changes' || activeArtifact?.artifactKind === 'code_diff'),
  );
  const targetChangesKey = `${sessionKey}::${refreshNonce}`;

  useEffect(() => {
    if (!shouldLoadFileChanges) return undefined;
    if (fileChangesLoadedKey === targetChangesKey) return undefined;
    const epoch = sessionEpochRef.current;
    const ctrl = createTrackedController();
    setFileChangesLoading(true);
    setFileChangesError(null);

    const url = `/api/sessions/${encodeURIComponent(effectiveSid)}/file-changes?projectHash=${encodeURIComponent(effectiveProjectHash)}`;
    fetch(url, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted) return;
        if (!res.ok) {
          setFileChangesList([]);
          setFileChangesError(body?.error || `加载代码变更失败 (${res.status})`);
          return;
        }
        setFileChangesList(Array.isArray(body) ? body : []);
        setFileChangesError(null);
        setFileChangesLoadedKey(targetChangesKey);
      })
      .catch((err) => {
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted || err?.name === 'AbortError') return;
        setFileChangesList([]);
        setFileChangesError(err?.message || '加载代码变更失败');
      })
      .finally(() => {
        releaseTrackedController(ctrl);
        if (epoch === sessionEpochRef.current && !ctrl.signal.aborted) {
          setFileChangesLoading(false);
        }
      });

    return () => {
      ctrl.abort();
      releaseTrackedController(ctrl);
    };
  }, [
    shouldLoadFileChanges,
    fileChangesLoadedKey,
    targetChangesKey,
    effectiveSid,
    effectiveProjectHash,
    createTrackedController,
    releaseTrackedController,
  ]);

  // ── 对比模式基线选择与两版 Diff 拉取 ────────────────────────────────────
  useEffect(() => {
    if (!activeArtifact || !effectiveVersionNum || activeVersions.length === 0) {
      setDiffBaseVersion(null);
      return;
    }
    const curIdx = activeVersions.findIndex((v) => v.version === effectiveVersionNum);
    const defaultBase = curIdx > 0
      ? activeVersions[curIdx - 1].version
      : activeVersions[0].version;
    setDiffBaseVersion(defaultBase);
  }, [activeArtifact?.id, effectiveVersionNum, activeVersions]);

  useEffect(() => {
    if (viewMode !== 'diff' || !activeArtifact || !effectiveVersionNum) {
      setDiffResult(null);
      setDiffLoading(false);
      setDiffError(null);
      return undefined;
    }
    if (activeArtifact.isDraft) {
      setDiffResult(null);
      setDiffLoading(false);
      setDiffError('流式草稿仅有一版，暂不支持版本对比');
      return undefined;
    }
    // 单版本制品：若有单步 diffFromPrev 则直接展示，不额外请求两版 diff
    if (activeVersions.length <= 1) {
      setDiffResult(
        versionDetail?.diffFromPrev
          ? {
              fromVersion: effectiveVersionNum,
              toVersion: effectiveVersionNum,
              diff: versionDetail.diffFromPrev,
              additions: versionDetail.additions || 0,
              deletions: versionDetail.deletions || 0,
              degraded: false,
              singleStep: true,
            }
          : null,
      );
      setDiffLoading(false);
      setDiffError(versionDetail?.diffFromPrev ? null : '当前产物仅有一个版本，无历史对比差异');
      return undefined;
    }
    if (!diffBaseVersion || !effectiveSid || !effectiveProjectHash) return undefined;

    const epoch = sessionEpochRef.current;
    const ctrl = createTrackedController();
    setDiffLoading(true);
    setDiffError(null);

    const url = `/api/sessions/${encodeURIComponent(effectiveSid)}/artifacts/${encodeURIComponent(activeArtifact.id)}/diff?projectHash=${encodeURIComponent(effectiveProjectHash)}&from=${diffBaseVersion}&to=${effectiveVersionNum}`;
    fetch(url, { signal: ctrl.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted) return;
        if (!res.ok) {
          setDiffResult(null);
          if (res.status === 422 && body?.code === 'ARTIFACT_DIFF_UNAVAILABLE') {
            setDiffError('所选版本缺少完整快照，无法计算跨版本对比；可切换到单个版本查看该步增量差异。');
          } else {
            setDiffError(body?.error || `计算版本差异失败 (${res.status})`);
          }
          return;
        }
        setDiffResult(body);
        setDiffError(null);
      })
      .catch((err) => {
        if (epoch !== sessionEpochRef.current || ctrl.signal.aborted || err?.name === 'AbortError') return;
        setDiffResult(null);
        setDiffError(err?.message || '计算版本差异失败');
      })
      .finally(() => {
        releaseTrackedController(ctrl);
        if (epoch === sessionEpochRef.current && !ctrl.signal.aborted) {
          setDiffLoading(false);
        }
      });

    return () => {
      ctrl.abort();
      releaseTrackedController(ctrl);
    };
  }, [
    viewMode,
    activeArtifact?.id,
    activeArtifact?.isDraft,
    activeVersions.length,
    effectiveVersionNum,
    diffBaseVersion,
    effectiveSid,
    effectiveProjectHash,
    versionDetail?.diffFromPrev,
    versionDetail?.additions,
    versionDetail?.deletions,
    createTrackedController,
    releaseTrackedController,
  ]);

  // ── 响应式容器尺寸测量 + 3 处可记忆/可双击复位区域拖拽协同（r306） ────────
  const hasActiveSession = Boolean(effectiveSid && effectiveProjectHash);
  const hasListError = Boolean(listError);
  const hasArtifacts = filteredArtifacts.length > 0;
  const hasActiveArtifact = Boolean(activeArtifact);

  const contentSplitRef = useRef(null);
  const readingAreaRef = useRef(null);
  const listPaneRef = useRef(null);
  const tocPaneRef = useRef(null);

  const [panelWidth, setPanelWidth] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const [readingWidth, setReadingWidth] = useState(0);

  // r340: 容器测量均走 rAF 合帧 + 整数去重，在全局 data-cgui-resizing 期间暂停重测避免拖 1px 触发整树 React 重渲染，
  // 松手后由 cgui:resize-end 一次性同步夹紧。
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    let raf = 0;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = Math.round(el.clientWidth || 0);
      if (w > 0) setPanelWidth((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(() => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    });
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [hasActiveSession]);

  useLayoutEffect(() => {
    const el = contentSplitRef.current;
    if (!el) return undefined;
    let raf = 0;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const h = Math.round(el.clientHeight || 0);
      if (h > 0) setContentHeight((prev) => (prev === h ? prev : h));
    };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(() => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    });
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [hasActiveSession, hasListError, hasArtifacts]);

  const wideLayout = panelWidth >= WIDE_LAYOUT_BREAKPOINT;

  useLayoutEffect(() => {
    const el = readingAreaRef.current;
    if (!el) return undefined;
    let raf = 0;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = Math.round(el.clientWidth || 0);
      if (w > 0) setReadingWidth((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(() => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    });
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [hasActiveSession, hasListError, hasArtifacts, hasActiveArtifact, wideLayout, viewMode]);

  const dynamicMaxListWidth = panelWidth > 0
    ? Math.max(MIN_LIST_WIDTH, Math.min(MAX_LIST_WIDTH, Math.floor(panelWidth - MIN_VIEWER_WIDTH - SPLITTER_LAYOUT_PX)))
    : MAX_LIST_WIDTH;
  const dynamicMaxTocWidth = readingWidth > 0
    ? Math.max(MIN_TOC_WIDTH, Math.min(MAX_TOC_WIDTH, Math.floor(readingWidth - SIDE_TOC_MIN_BODY_WIDTH - SPLITTER_LAYOUT_PX)))
    : MAX_TOC_WIDTH;
  const dynamicMaxListHeight = contentHeight > 0
    ? Math.max(MIN_LIST_HEIGHT, Math.min(MAX_LIST_HEIGHT, Math.floor(contentHeight - MIN_VIEWER_HEIGHT - SPLITTER_LAYOUT_PX)))
    : MAX_LIST_HEIGHT;

  const [listWidth, onListWidthDrag, resetListWidth, isListWidthDragging] = useResizable({
    initial: getLayoutDim('subArtListW', DEFAULT_LIST_WIDTH),
    min: MIN_LIST_WIDTH,
    max: dynamicMaxListWidth,
    axis: 'x',
    storageKey: LIST_WIDTH_STORAGE_KEY,
    targetRef: listPaneRef,
  });
  const [tocWidth, onTocWidthDrag, resetTocWidth, isTocWidthDragging] = useResizable({
    initial: getLayoutDim('subArtTocW', DEFAULT_TOC_WIDTH),
    min: MIN_TOC_WIDTH,
    max: dynamicMaxTocWidth,
    axis: 'x',
    storageKey: TOC_WIDTH_STORAGE_KEY,
    targetRef: tocPaneRef,
  });
  const [listHeight, onListHeightDrag, resetListHeight, isListHeightDragging] = useResizable({
    initial: DEFAULT_LIST_HEIGHT,
    min: MIN_LIST_HEIGHT,
    max: dynamicMaxListHeight,
    axis: 'y',
    storageKey: LIST_HEIGHT_STORAGE_KEY,
    targetRef: listPaneRef,
  });

  // r349 M8: 同步持久化至 cgui-layout-dims-v1（subArtListW / subArtTocW）并响应一键重置列宽
  useEffect(() => {
    setLayoutDim('subArtListW', listWidth);
  }, [listWidth]);
  useEffect(() => {
    setLayoutDim('subArtTocW', tocWidth);
  }, [tocWidth]);
  useEffect(() => {
    const onResetAll = () => {
      resetListWidth();
      resetTocWidth();
      resetListHeight();
    };
    window.addEventListener('cgui:layout-dims-reset', onResetAll);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetAll);
  }, [resetListWidth, resetTocWidth, resetListHeight]);

  const effectiveListWidth = Math.max(MIN_LIST_WIDTH, Math.min(dynamicMaxListWidth, listWidth));
  const effectiveTocWidth = Math.max(MIN_TOC_WIDTH, Math.min(dynamicMaxTocWidth, tocWidth));
  const effectiveListHeight = Math.max(MIN_LIST_HEIGHT, Math.min(dynamicMaxListHeight, listHeight));

  const canSideToc = readingWidth >= SIDE_TOC_MIN_CONTAINER_WIDTH
    && (readingWidth - MIN_TOC_WIDTH - SPLITTER_LAYOUT_PX) >= SIDE_TOC_MIN_BODY_WIDTH;

  // ── Markdown 目录大纲 TOC + 双节点 ResizeObserver + 二分 ScrollSpy ────────
  const effectiveSnapshotQuality = versionDetail?.snapshotQuality || activeVersionMeta?.snapshotQuality || 'full';
  const displayContent = typeof versionDetail?.content === 'string'
    ? versionDetail.content
    : (activeArtifact?.isDraft ? (activeArtifact.draftContent || '') : '');
  const isPatchOnly = effectiveSnapshotQuality === 'patch-only';
  const isMarkdownPreview = Boolean(
    activeArtifact
    && viewMode === 'preview'
    && activeArtifact.renderKind === 'markdown'
    && !isPatchOnly
    && !activeArtifact.streaming,
  );

  const tocItems = useMemo(
    () => (isMarkdownPreview && displayContent ? extractMarkdownToc(displayContent) : EMPTY_ARRAY),
    [isMarkdownPreview, displayContent],
  );
  const [tocOpen, setTocOpen] = useState(true);
  const showSideToc = isMarkdownPreview && tocItems.length > 0 && canSideToc;

  // 列表栏宽/高同步：仅在自身拖拽时跳过；跨 680px 切换时清空另一轴 inline style 避免残留
  useLayoutEffect(() => {
    const el = listPaneRef.current;
    if (!el) return;
    if ((wideLayout && isListWidthDragging) || (!wideLayout && isListHeightDragging)) return;
    if (wideLayout) {
      el.style.width = `${effectiveListWidth}px`;
      el.style.height = '';
    } else {
      el.style.width = '';
      el.style.height = `${effectiveListHeight}px`;
    }
  }, [
    hasActiveSession,
    hasListError,
    hasArtifacts,
    wideLayout,
    effectiveListWidth,
    effectiveListHeight,
    isListWidthDragging,
    isListHeightDragging,
  ]);

  // 侧栏 TOC 宽同步：仅在自身拖拽时跳过，拖外框/列表栏时实时夹紧
  useLayoutEffect(() => {
    const el = tocPaneRef.current;
    if (!el) return;
    if (isTocWidthDragging) return;
    if (tocOpen) {
      el.style.width = `${effectiveTocWidth}px`;
    } else {
      el.style.width = '';
    }
  }, [
    hasActiveSession,
    hasListError,
    hasArtifacts,
    hasActiveArtifact,
    showSideToc,
    tocOpen,
    effectiveTocWidth,
    isTocWidthDragging,
    viewMode,
  ]);

  const [activeTocId, setActiveTocId] = useState(null);
  const activeTocIdRef = useRef(null);
  const tocOffsetsRef = useRef([]);
  const bodyScrollRef = useRef(null);
  const markdownWrapRef = useRef(null);
  const scrollRafRef = useRef(null);
  const offsetRafRef = useRef(null);
  const tocClickLockUntilRef = useRef(0);

  const headingIdPrefix = useMemo(() => {
    if (!activeArtifact || !effectiveVersionNum) return '';
    const safeId = String(activeArtifact.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    return `cgui-art-${safeId}-v${effectiveVersionNum}`;
  }, [activeArtifact, effectiveVersionNum]);

  const recomputeTocOffsets = useCallback(() => {
    const scrollEl = bodyScrollRef.current;
    const wrapEl = markdownWrapRef.current;
    if (!scrollEl || !wrapEl || tocItems.length === 0) {
      tocOffsetsRef.current = [];
      activeTocIdRef.current = null;
      setActiveTocId(null);
      return;
    }
    const nodes = wrapEl.querySelectorAll('[data-toc-id]');
    const next = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const id = node.getAttribute('data-toc-id');
      if (!id) continue;
      next.push({ id, top: relativeOffsetTop(node, scrollEl) });
    }
    next.sort((a, b) => a.top - b.top);
    tocOffsetsRef.current = next;
    const active = findActiveTocId(next, scrollEl.scrollTop, TOC_ACTIVATION_OFFSET);
    if (active !== activeTocIdRef.current) {
      activeTocIdRef.current = active;
      setActiveTocId(active);
    }
  }, [tocItems.length]);

  const scheduleRecomputeOffsets = useCallback(() => {
    if (offsetRafRef.current != null) cancelAnimationFrame(offsetRafRef.current);
    offsetRafRef.current = requestAnimationFrame(() => {
      offsetRafRef.current = null;
      recomputeTocOffsets();
    });
  }, [recomputeTocOffsets]);

  // 双节点 ResizeObserver：同时观察 artifact-body-scroll 与内部 Markdown 内容包裹节点；
  // r306: 拖拽期（data-cgui-resizing="1"）暂停每帧重算避免回流抖动，松手/双击复位后经 cgui:resize-end 单次重算。
  useEffect(() => {
    if (!isMarkdownPreview || tocItems.length === 0) {
      tocOffsetsRef.current = [];
      activeTocIdRef.current = null;
      setActiveTocId(null);
      return undefined;
    }
    scheduleRecomputeOffsets();
    const scrollEl = bodyScrollRef.current;
    const wrapEl = markdownWrapRef.current;
    const onResizeEnd = () => scheduleRecomputeOffsets();
    window.addEventListener('cgui:resize-end', onResizeEnd);
    if (!scrollEl || !wrapEl || typeof ResizeObserver !== 'function') {
      return () => {
        window.removeEventListener('cgui:resize-end', onResizeEnd);
        if (offsetRafRef.current != null) cancelAnimationFrame(offsetRafRef.current);
      };
    }
    const ro = new ResizeObserver(() => {
      if (document.documentElement.hasAttribute('data-cgui-resizing')) return;
      scheduleRecomputeOffsets();
    });
    ro.observe(scrollEl);
    ro.observe(wrapEl);
    return () => {
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', onResizeEnd);
      if (offsetRafRef.current != null) cancelAnimationFrame(offsetRafRef.current);
    };
  }, [isMarkdownPreview, tocItems, displayContent, tocOpen, canSideToc, scheduleRecomputeOffsets]);

  useEffect(() => () => {
    if (scrollRafRef.current != null) cancelAnimationFrame(scrollRafRef.current);
    if (offsetRafRef.current != null) cancelAnimationFrame(offsetRafRef.current);
  }, []);

  // 滚动回调：零 DOM 布局测量，单帧 rAF 仅读一次 scrollTop 走 O(log N) 二分查找
  const handleBodyScroll = useCallback(() => {
    if (!isMarkdownPreview || tocOffsetsRef.current.length === 0) return;
    if (Date.now() < tocClickLockUntilRef.current) return;
    if (scrollRafRef.current != null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (Date.now() < tocClickLockUntilRef.current) return;
      const scrollEl = bodyScrollRef.current;
      if (!scrollEl) return;
      const active = findActiveTocId(tocOffsetsRef.current, scrollEl.scrollTop, TOC_ACTIVATION_OFFSET);
      if (active !== activeTocIdRef.current) {
        activeTocIdRef.current = active;
        setActiveTocId(active);
      }
    });
  }, [isMarkdownPreview]);

  // 点击 TOC 项：直接写 artifact-body-scroll.scrollTop（不触发外层容器滚动），顶栏零位移
  const handleJumpToc = useCallback((tocId) => {
    const scrollEl = bodyScrollRef.current;
    const wrapEl = markdownWrapRef.current;
    if (!scrollEl || !tocId) return;
    let targetTop = null;
    if (wrapEl) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(tocId)
        : tocId.replace(/["\\]/g, '\\$&');
      const el = wrapEl.querySelector(`[data-toc-id="${escaped}"]`);
      if (el) {
        targetTop = relativeOffsetTop(el, scrollEl);
      }
    }
    if (targetTop == null) {
      const hit = tocOffsetsRef.current.find((item) => item.id === tocId);
      if (hit) targetTop = hit.top;
    }
    if (targetTop != null) {
      tocClickLockUntilRef.current = Date.now() + 200;
      scrollEl.scrollTop = Math.max(0, targetTop - TOC_SCROLL_TOP_BREATHING);
      activeTocIdRef.current = tocId;
      setActiveTocId(tocId);
    }
  }, []);

  // ── 动作栏处理函数 ─────────────────────────────────────────────────────
  const handleSelectArtifact = useCallback((item) => {
    if (!item) return;
    userPickedViewModeRef.current = false;
    setSelectedArtifactId(item.id);
    const ver = item.latestVersion || 1;
    setSelectedVersion(ver);
    const vMeta = Array.isArray(item.versions)
      ? item.versions.find((v) => v.version === ver) || item.versions[item.versions.length - 1]
      : null;
    setViewMode(defaultViewModeFor(item, vMeta));
  }, []);

  const handleVersionChange = useCallback((nextVal) => {
    const v = Number(nextVal);
    if (!Number.isInteger(v) || v < 1) return;
    setSelectedVersion(v);
  }, []);

  const handleSwitchMode = useCallback((nextMode) => {
    userPickedViewModeRef.current = true;
    setViewMode(nextMode);
    if (nextMode !== 'preview') setHtmlAnnotateEnabled(false);
  }, []);

  useEffect(() => {
    setHtmlAnnotateEnabled(false);
  }, [selectedArtifactId, selectedVersion]);

  const handleCopy = useCallback(async () => {
    const payload = isPatchOnly
      ? (versionDetail?.diffFromPrev || diffResult?.diff || '')
      : displayContent;
    if (!payload) return;
    if (await copyText(payload)) {
      clearTimeout(copyTimerRef.current);
      setCopied(true);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    }
  }, [isPatchOnly, versionDetail?.diffFromPrev, diffResult?.diff, displayContent]);

  // 跨平台安全双通道导出：始终仅以清洗后的纯文件名作为建议名（严禁传原计划文件路径），
  // 浏览器态 Blob 下载，Tauri 态经 save() + POST /api/artifacts/export 按服务端实际 path 提示。
  const handleExport = useCallback(async () => {
    if (!canMutateArtifacts) return;
    if (!activeArtifact || exporting) return;
    const contentToExport = isPatchOnly
      ? (versionDetail?.diffFromPrev || '')
      : displayContent;
    if (typeof contentToExport !== 'string') return;
    const suggestedName = sanitizeExportFileName(buildSuggestedExportName(activeArtifact, effectiveVersionNum));

    if (!isTauri()) {
      const cleanName = sanitizeExportFileName(suggestedName);
      try {
        const blob = new Blob([contentToExport], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = cleanName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        await confirmDialog(`导出下载失败：${err?.message || '浏览器不支持下载'}`, {
          confirmText: '知道了',
          cancelText: '关闭',
        });
      }
      return;
    }

    setExporting(true);
    try {
      let pickedPath = null;
      let cancelledByUser = false;
      try {
        const chosen = await tauriSaveDialog({
          title: '导出产物',
          defaultPath: suggestedName,
        });
        if (chosen === null) {
          cancelledByUser = true;
        } else if (typeof chosen === 'string' && chosen.trim()) {
          pickedPath = chosen.trim();
        }
      } catch {
        // 对话框异常时安全回落服务端 ~/Downloads 默认落盘
        pickedPath = null;
      }

      if (cancelledByUser) return;

      const res = await fetch('/api/artifacts/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: contentToExport,
          fileName: suggestedName,
          ...(pickedPath ? { targetPath: pickedPath } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        await confirmDialog(`导出失败：${data?.error || `HTTP ${res.status}`}`, {
          confirmText: '知道了',
          cancelText: '关闭',
        });
        return;
      }
      await confirmDialog(`已导出保存至：\n${data.path}`, {
        confirmText: '知道了',
        cancelText: '关闭',
      });
    } catch (err) {
      await confirmDialog(`导出失败：${err?.message || '网络异常'}`, {
        confirmText: '知道了',
        cancelText: '关闭',
      });
    } finally {
      setExporting(false);
    }
  }, [canMutateArtifacts, activeArtifact, exporting, isPatchOnly, versionDetail?.diffFromPrev, displayContent, effectiveVersionNum]);

  const filePathOnDisk = activeArtifact?.sourceType === 'file'
    && (versionDetail?.existsOnDisk ?? activeArtifact.existsOnDisk)
    && Boolean(activeArtifact.filePath)
    ? activeArtifact.filePath
    : null;
  // 盘面计划文件（~/.claude/plans/*.md|*.mdx）不开放「文件树」跳转，避免误编辑/删除原生计划文件
  const canOpenInFiles = Boolean(filePathOnDisk && activeArtifact?.category !== 'plan');

  const flashReviewNotice = useCallback((msg) => {
    setReviewNotice(msg);
    clearTimeout(reviewNoticeTimerRef.current);
    reviewNoticeTimerRef.current = setTimeout(() => setReviewNotice(''), 3000);
  }, []);

  const handleChangeReviewState = useCallback(async (nextState) => {
    if (!canMutateArtifacts || !activeArtifact || activeArtifact.isDraft || !effectiveSid || !effectiveProjectHash || reviewSaving) {
      return;
    }
    setReviewSaving(true);
    try {
      const url = `/api/sessions/${encodeURIComponent(effectiveSid)}/artifacts/${encodeURIComponent(activeArtifact.id)}/review?projectHash=${encodeURIComponent(effectiveProjectHash)}`;
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewState: nextState }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        flashReviewNotice(data?.error || `更新审阅状态失败 (${res.status})`);
        return;
      }
      setServerArtifacts((prev) => prev.map((item) => (
        item.id === activeArtifact.id ? { ...item, reviewState: data.reviewState } : item
      )));
      flashReviewNotice(`审阅状态已更新为「${REVIEW_STATE_BADGE_MAP[data.reviewState] || data.reviewState}」`);
    } catch {
      flashReviewNotice('更新审阅状态失败：网络异常');
    } finally {
      setReviewSaving(false);
    }
  }, [canMutateArtifacts, activeArtifact, effectiveSid, effectiveProjectHash, reviewSaving, flashReviewNotice]);

  const handleClearMediaStorage = useCallback(async () => {
    if (!canMutateArtifacts || !effectiveSid || !effectiveProjectHash || clearingStorage) return;
    setClearingStorage(true);
    try {
      const url = `/api/sessions/${encodeURIComponent(effectiveSid)}/artifacts/storage?projectHash=${encodeURIComponent(effectiveProjectHash)}`;
      const res = await fetch(url, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        flashReviewNotice(data?.error || `清理缓存媒体失败 (${res.status})`);
        return;
      }
      const deletedCount = Number(data.deletedFiles || 0);
      const freedLabel = formatByteLength(Number(data.freedBytes || 0)) || '0 B';
      flashReviewNotice(`已清理 ${deletedCount} 个缓存媒体文件，释放 ${freedLabel}`);
      setRefreshNonce((n) => n + 1);
    } catch {
      flashReviewNotice('清理缓存媒体失败：网络异常');
    } finally {
      setClearingStorage(false);
    }
  }, [canMutateArtifacts, effectiveSid, effectiveProjectHash, clearingStorage, flashReviewNotice]);

  const handleSubmitReviewComments = useCallback(() => {
    if (!canMutateArtifacts || inlineComments.comments.length === 0) return;
    const text = formatArtifactReviewCommentsForPrompt(inlineComments.comments, { artifactMetaMap });
    if (!text) return;

    if (pendingPlanReview) {
      let handled = false;
      window.dispatchEvent(new CustomEvent(PLAN_REVIEW_FILL_COMMENTS_EVENT, {
        detail: {
          reqId: pendingPlanReview.id,
          sessionId: effectiveSid,
          text,
          onHandled: () => { handled = true; },
        },
      }));
      flashReviewNotice(handled ? '评论已带回计划审查卡修改意见框' : '已尝试带回计划审查卡');
      return;
    }

    const res = inlineComments.dispatchComposerFill(text);
    if (res?.ok) {
      inlineComments.markSubmittedForAutoClear(res.targetKey);
      flashReviewNotice('已回填至主输入框并聚焦，发送后自动清空草稿');
    }
  }, [canMutateArtifacts, inlineComments, artifactMetaMap, pendingPlanReview, effectiveSid, flashReviewNotice]);

  const {
    canReveal: canRevealArtifact,
    revealing: revealingArtifact,
    triggerReveal: handleRevealFile,
  } = useRevealFile(filePathOnDisk, {
    enabled: canRevealLocalPath(filePathOnDisk, remoteAuth),
    onError: (msg) => {
      void confirmDialog(msg || '定位文件失败', {
        confirmText: '知道了',
        cancelText: '关闭',
      });
    },
  });

  const {
    canReveal: canRevealLocalPreview,
    revealing: revealingLocalPreview,
    triggerReveal: handleRevealLocalPreview,
  } = useRevealFile(localPreview?.path || null, {
    enabled: canRevealLocalPath(localPreview?.path, remoteAuth),
    onError: (msg) => {
      void confirmDialog(msg || '定位文件失败', {
        confirmText: '知道了',
        cancelText: '关闭',
      });
    },
  });

  const handleOpenExternal = useCallback(async () => {
    if (!filePathOnDisk) return;
    try {
      const res = await fetch('/api/files/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePathOnDisk }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        await confirmDialog(`外部打开失败：${data?.error || `HTTP ${res.status}`}`, {
          confirmText: '知道了',
          cancelText: '关闭',
        });
      }
    } catch (err) {
      await confirmDialog(`外部打开失败：${err?.message || '网络异常'}`, {
        confirmText: '知道了',
        cancelText: '关闭',
      });
    }
  }, [filePathOnDisk]);

  const handleOpenInFiles = useCallback(() => {
    if (!filePathOnDisk) return;
    const detail = { path: filePathOnDisk, projectPath: effectiveProjectPath || '' };
    window.__cguiPendingFileSelect = detail;
    window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'files', panel: 'files' } }));
    window.dispatchEvent(new CustomEvent('cgui:files-select', { detail }));
  }, [filePathOnDisk, effectiveProjectPath]);

  const jumpTurnUuid = versionDetail?.turnUuid || activeVersionMeta?.turnUuid || null;
  const jumpTurnIndex = versionDetail?.turnIndex ?? activeVersionMeta?.turnIndex ?? null;
  const canJumpTurn = Boolean(effectiveSid && (jumpTurnUuid || (Number.isInteger(jumpTurnIndex) && jumpTurnIndex > 0)));

  const handleJumpToTurn = useCallback(() => {
    if (!canJumpTurn) return;
    const shell = rootRef.current?.closest?.('[data-testid="right-panel-shell"]');
    const isExpandedNow = shell?.getAttribute?.('data-panel-mode') === 'expanded';
    if (isExpandedNow) {
      window.dispatchEvent(new CustomEvent('cgui:exit-panel-expand'));
    }
    window.dispatchEvent(new CustomEvent('cgui:jump-to-turn', {
      detail: {
        sessionId: effectiveSid,
        projectHash: effectiveProjectHash,
        turnUuid: jumpTurnUuid,
        turnIndex: jumpTurnIndex,
      },
    }));
  }, [canJumpTurn, effectiveSid, effectiveProjectHash, jumpTurnUuid, jumpTurnIndex]);

  const handleManualRefresh = useCallback(() => {
    setRefreshNonce((n) => n + 1);
    setPreviewRefreshKey((k) => k + 1);
  }, []);

  // ── 渲染辅助：Markdown TOC 列表（侧栏与顶部受控折叠条共用） ──────────────
  const renderTocList = (compact) => (
    <nav
      data-testid="artifact-toc-nav"
      aria-label="文档目录大纲"
      className={compact
        ? 'max-h-36 overflow-y-auto px-2 py-1.5 space-y-0.5'
        : 'flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-0.5'}
    >
      {tocItems.map((item, idx) => {
        const active = activeTocId === item.id;
        const indentPx = Math.max(0, (item.level - 1) * 10);
        return (
          <button
            key={`${item.id}-${idx}`}
            type="button"
            data-testid={`artifact-toc-item-${idx}`}
            data-toc-level={String(item.level)}
            data-active={active ? 'true' : 'false'}
            onClick={() => handleJumpToc(item.id)}
            style={{ paddingLeft: `${8 + indentPx}px` }}
            title={item.text}
            className={`w-full text-left pr-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body truncate transition-colors block ${
              active
                ? 'bg-accent-subtle text-accent font-medium'
                : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
            }`}
          >
            {item.text}
          </button>
        );
      })}
    </nav>
  );

  const activeServerArtifactIds = useMemo(
    () => new Set(mergedArtifacts.map((a) => a.id)),
    [mergedArtifacts],
  );
  const orphanArtifactIds = useMemo(() => {
    const out = new Set();
    for (const c of inlineComments.comments) {
      if (c?.targetId && String(c.targetId).startsWith('media:') && !activeServerArtifactIds.has(c.targetId)) {
        out.add(c.targetId);
      }
    }
    return out;
  }, [inlineComments.comments, activeServerArtifactIds]);

  const outdatedCommentIds = useMemo(() => {
    const out = new Set();
    if (activeArtifact?.id === 'task:session' && displayContent) {
      for (const c of inlineComments.comments) {
        if (isTaskCommentOutdated(c, displayContent)) out.add(c.id);
      }
    }
    return out;
  }, [activeArtifact?.id, displayContent, inlineComments.comments]);

  const currentArtifactCommentCount = useMemo(() => {
    if (!activeArtifact?.id) return 0;
    return inlineComments.comments.filter((c) => c?.targetId === activeArtifact.id).length;
  }, [inlineComments.comments, activeArtifact?.id]);

  const hasStoredMedia = useMemo(
    () => serverArtifacts.some((a) => a?.artifactKind === 'media' && !a.filePath),
    [serverArtifacts],
  );

  // ── 渲染：无活跃会话 ────────────────────────────────────────────────────
  if (!effectiveSid || !effectiveProjectHash) {
    return (
      <div
        ref={rootRef}
        data-testid="artifacts-panel"
        data-cgui="artifacts-drawer"
        className="h-full flex flex-col items-center justify-center px-6 text-center bg-canvas text-ink"
      >
        <div data-testid="artifacts-empty" className="max-w-xs space-y-2">
          <Layers size={20} className="mx-auto text-ink-faint" />
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-soft font-body">
            {isLocked ? '当前锁定项目暂无活跃会话' : '当前没有活跃会话'}
          </div>
          <p className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-relaxed">
            选择一个会话后，可在此集中浏览本会话产出的文档、实施计划、HTML/SVG/Mermaid/React 交互预览与历史版本。
          </p>
        </div>
      </div>
    );
  }

  const isMediaArtifact = activeArtifact?.artifactKind === 'media';
  const isCodeDiffArtifact = activeArtifact?.artifactKind === 'code_diff';
  const previewAllowed = Boolean(activeArtifact && canPreviewRenderKind(activeArtifact.renderKind) && !isPatchOnly && !isCodeDiffArtifact);
  const diffAllowed = Boolean(
    activeArtifact
    && !activeArtifact.isDraft
    && !isMediaArtifact
    && !isCodeDiffArtifact
    && activeArtifact.artifactSubtype !== 'task'
    && (activeVersions.length >= 2 || versionDetail?.diffFromPrev || isPatchOnly),
  );
  const fileDir = activeArtifact?.filePath ? parentDirOfPath(activeArtifact.filePath) : effectiveProjectPath;
  const artifactDisplayPath = activeArtifact?.filePath
    ? normalizeDisplayPath(activeArtifact.filePath, effectiveProjectPath)
    : (activeArtifact?.title || '');
  const artifactCommentTargetId = activeArtifact?.id || artifactDisplayPath;
  const artifactCommentContentKey = `${artifactCommentTargetId}::v${effectiveVersionNum ?? ''}`;
  const totalSessionCommentCount = inlineComments.comments.length;
  const activeReviewState = activeArtifact?.reviewState || 'draft';

  return (
    <div
      ref={rootRef}
      data-testid="artifacts-panel"
      data-cgui="artifacts-drawer"
      className="h-full flex flex-col min-h-0 min-w-0 bg-canvas text-ink overflow-hidden"
    >
      {/* 顶栏：3 选 1 互斥筛选标签 + 本地文件预览入口 + 手动刷新 */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 border-b border-canvas-deep bg-canvas-warm/40">
        <div className="flex items-center gap-1 min-w-0 flex-wrap" role="tablist" aria-label="产物类别筛选">
          {FILTER_TABS.map((tab) => {
            const active = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={tab.testId}
                onClick={() => {
                  setLocalPreview(null);
                  setActiveFilter(tab.id);
                }}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-accent-subtle text-accent font-medium'
                    : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
                }`}
              >
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {(activeFilter === 'media' || hasStoredMedia) && (
            <button
              type="button"
              data-testid="artifact-storage-clear-btn"
              disabled={!canMutateArtifacts || clearingStorage}
              onClick={() => void handleClearMediaStorage()}
              title={canMutateArtifacts ? '仅清理本会话缓存媒体文件，保留审阅状态与未提交评论' : '公网受限模式下不可清理缓存'}
              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-error hover:bg-error/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              {clearingStorage ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              <span>清理缓存</span>
            </button>
          )}
          <button
            type="button"
            data-testid="artifacts-open-local-preview-btn"
            onClick={() => setLocalPickerOpen((v) => !v)}
            title="打开本地文件预览（.docx / .xlsx / 音视频）"
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors whitespace-nowrap ${
              localPickerOpen || localPreview
                ? 'bg-accent-subtle text-accent font-medium'
                : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
            }`}
          >
            <FolderOpen size={14} />
            <span>打开本地文件预览</span>
          </button>
          <button
            type="button"
            onClick={handleManualRefresh}
            title="刷新会话产物列表"
            aria-label="刷新会话产物列表"
            className="w-6 h-6 rounded inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-canvas-warm shrink-0 transition-colors"
          >
            <RefreshCw size={14} className={listLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* r330: 轻量本地办公/媒体文件预览输入条与工作区快捷选择 */}
      {localPickerOpen && (
        <div
          data-testid="artifacts-local-preview-picker"
          className="shrink-0 px-2.5 py-2 border-b border-canvas-deep bg-canvas-warm space-y-1.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="text"
              data-testid="artifacts-local-preview-input"
              value={localPathInput}
              onChange={(e) => setLocalPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (isImeReactKeydown(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitLocalPreviewInput();
                } else if (e.key === 'Escape') {
                  setLocalPickerOpen(false);
                }
              }}
              placeholder="输入本地文件路径（.docx / .xlsx / 音视频，Enter 预览）"
              className="flex-1 min-w-[140px] px-2 py-1 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink focus:outline-none focus:border-accent"
            />
            <button
              type="button"
              onClick={submitLocalPreviewInput}
              disabled={!localPathInput.trim()}
              className="px-2 py-1 rounded text-[length:var(--fs-ui)] leading-[1.2] font-body bg-accent text-white disabled:opacity-40 hover:opacity-90 shrink-0"
            >
              预览
            </button>
            <button
              type="button"
              onClick={() => setLocalPickerOpen(false)}
              aria-label="关闭本地文件选择"
              className="p-1 rounded text-ink-muted hover:text-ink hover:bg-canvas shrink-0"
            >
              <X size={14} />
            </button>
          </div>
          {localQuickFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2]">
              <span className="text-ink-soft font-body">工作区文件：</span>
              {localQuickFiles.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => openLocalFilePreview(entry.path)}
                  className="px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink hover:bg-accent-subtle hover:text-accent font-mono truncate max-w-[180px]"
                  title={entry.path}
                >
                  {entry.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {localPreview ? (
        <div
          data-testid="artifacts-local-preview-view"
          className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden bg-canvas"
        >
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <button
                type="button"
                onClick={() => setLocalPreview(null)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-soft hover:text-ink hover:bg-canvas border border-canvas-deep shrink-0"
              >
                <ArrowLeft size={14} />
                <span>返回产物列表</span>
              </button>
              <span className="text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink truncate" title={localPreview.path}>
                {localPreview.name}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {canRevealLocalPreview && (
                <button
                  type="button"
                  data-testid="artifacts-local-preview-reveal-btn"
                  disabled={revealingLocalPreview}
                  onClick={() => void handleRevealLocalPreview()}
                  aria-label="打开所在路径"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink border border-canvas-deep bg-canvas hover:bg-canvas-deep disabled:opacity-40 shrink-0"
                  title="打开所在路径（在系统文件管理器中定位并选中此文件）"
                >
                  <FolderOpen size={14} />
                  <span>打开所在路径</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => handleOpenLocalDefaultApp(localPreview.path)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink border border-canvas-deep bg-canvas hover:bg-canvas-deep shrink-0"
                title="用系统默认应用打开"
              >
                <ExternalLink size={14} />
                <span>用默认App打开</span>
              </button>
            </div>
          </div>
          <Suspense
            fallback={(
              <div className="flex-1 flex items-center justify-center gap-2 p-6 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body">
                <Loader2 size={14} className="animate-spin" />
                <span>正在加载预览模块…</span>
              </div>
            )}
          >
            <OfficeMediaPreview
              key={localPreview.path}
              path={localPreview.path}
              name={localPreview.name}
              kind={localPreview.kind}
              onOpenDefaultApp={() => handleOpenLocalDefaultApp(localPreview.path)}
            />
          </Suspense>
        </div>
      ) : (
      <>
      {listTruncated && (
        <div className="shrink-0 px-3 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-warning bg-warning/10 border-b border-canvas-deep">
          当前会话产物数量较多，已按最近更新时间优先展示（最多 200 条）。
        </div>
      )}

      {reviewNotice && (
        <div
          role="status"
          className="shrink-0 px-3 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-accent bg-accent-subtle/60 border-b border-canvas-deep"
        >
          {reviewNotice}
        </div>
      )}

      {filteredArtifacts.length === 0 && !dockOwnsCommentBar && totalSessionCommentCount > 0 && (
        <InlineCommentSummaryBar
          comments={inlineComments.comments}
          onFillAll={handleSubmitReviewComments}
          onClearAll={inlineComments.clearComments}
          onDeleteComment={inlineComments.deleteComment}
          filledFlash={inlineComments.filledFlash}
          fillWarning={inlineComments.fillWarning || inlineComments.syncError}
          readOnly={!canMutateArtifacts}
          orphanArtifactIds={orphanArtifactIds}
          outdatedCommentIds={outdatedCommentIds}
          defaultExpanded={orphanArtifactIds.size > 0 || filteredArtifacts.length === 0}
        />
      )}

      {listError ? (
        <div className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-2">
          <AlertTriangle size={18} className="text-error" />
          <div className="text-[length:var(--fs-ui)] leading-[1.2] text-error font-body">{listError}</div>
          <button
            type="button"
            onClick={handleManualRefresh}
            className="px-2.5 py-1 rounded text-[length:var(--fs-ui)] leading-[1.2] font-body text-accent hover:bg-accent-subtle transition-colors"
          >
            重试加载
          </button>
        </div>
      ) : filteredArtifacts.length === 0 ? (
        <div
          data-testid="artifacts-empty"
          className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-2"
        >
          {listLoading ? (
            <div className="inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
              <Loader2 size={14} className="animate-spin" />
              <span>正在聚合会话产物…</span>
            </div>
          ) : (
            <>
              <Layers size={18} className="text-ink-faint" />
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                {activeFilter === 'document'
                  ? '本会话暂无计划、任务清单或文档产物'
                  : activeFilter === 'changes'
                    ? '本会话暂无代码变更记录'
                    : activeFilter === 'media'
                      ? '本会话暂无截图或录屏媒体产物'
                      : activeFilter === 'preview'
                        ? '本会话暂无 HTML / SVG / Mermaid / React 交互预览'
                        : '本会话暂无可展示的产物'}
              </div>
            </>
          )}
        </div>
      ) : (
        <div
          ref={contentSplitRef}
          className={`flex-1 min-h-0 flex ${wideLayout ? 'flex-row' : 'flex-col'} overflow-hidden`}
        >
          {/* 制品列表区：宽屏可拖宽（默认 210px，148–380px），窄屏可拖高（默认 156px，76–360px）；宽/高唯一由 useLayoutEffect 与 rAF 写入 */}
          <div
            ref={listPaneRef}
            data-testid="artifact-list"
            className="shrink-0 overflow-y-auto p-1.5 space-y-1 bg-canvas-warm/25"
          >
            {filteredArtifacts.map((item, idx) => {
              const selected = item.id === activeArtifact?.id;
              const ItemIcon = categoryIcon(item);
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`artifact-item-${idx}`}
                  data-artifact-id={item.id}
                  data-source-type={item.sourceType}
                  data-category={item.category}
                  onClick={() => handleSelectArtifact(item)}
                  className={`w-full text-left px-2 py-1.5 rounded-md border transition-colors flex items-start gap-2 min-w-0 ${
                    selected
                      ? 'bg-accent-subtle/80 border-accent/30 text-ink'
                      : 'border-transparent hover:bg-canvas-warm text-ink-soft'
                  }`}
                >
                  <ItemIcon
                    size={14}
                    className={`mt-0.5 shrink-0 ${selected ? 'text-accent' : 'text-ink-muted'}`}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body truncate" title={item.title}>
                        {item.title}
                      </span>
                      <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] font-mono px-1 py-px rounded bg-canvas-deep/60 text-ink-muted">
                        {item.streaming
                          ? '流式中'
                          : item.artifactKind === 'code_diff'
                            ? '差异'
                            : item.artifactKind === 'media'
                              ? (item.artifactSubtype === 'video' ? '视频' : '图片')
                              : `v${item.latestVersion || 1}`}
                      </span>
                    </div>
                    {(item.subtitle || (item.reviewState && item.reviewState !== 'draft') || item.pendingCommentCount > 0) && (
                      <div className="flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint truncate mt-0.5" title={item.filePath || item.subtitle}>
                        {item.subtitle && <span className="truncate">{item.subtitle}</span>}
                        {item.reviewState && item.reviewState !== 'draft' && (
                          <span className="shrink-0 px-1 py-px rounded bg-accent-subtle text-accent font-body">
                            {REVIEW_STATE_BADGE_MAP[item.reviewState] || item.reviewState}
                          </span>
                        )}
                        {item.pendingCommentCount > 0 && (
                          <span className="shrink-0 px-1 py-px rounded bg-warning/15 text-warning font-mono">
                            {item.pendingCommentCount}评
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {wideLayout ? (
            <Splitter
              axis="x"
              testId="artifact-list-resizer"
              ariaLabel="调节产物列表宽度"
              onMouseDown={onListWidthDrag}
              onDoubleClick={resetListWidth}
              title="拖动调节产物列表宽度（双击恢复默认）"
            />
          ) : (
            <Splitter
              axis="y"
              testId="artifact-list-height-resizer"
              ariaLabel="调节产物列表高度"
              onMouseDown={onListHeightDrag}
              onDoubleClick={resetListHeight}
              title="拖动调节产物列表高度（双击恢复默认）"
            />
          )}

          {/* 右侧/下方主查看区 */}
          {activeArtifact && (
            <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-canvas">
              {/* 制品头：版本选择 + 模式切换 + 动作栏 */}
              <div className="shrink-0 border-b border-canvas-deep bg-canvas-warm/30 px-3 py-2 space-y-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body truncate" title={activeArtifact.filePath || activeArtifact.title}>
                      {activeArtifact.title}
                    </span>
                    {activeVersions.length > 0 && (
                      <UiSelect
                        data-testid="artifact-version-select"
                        aria-label="选择产物版本"
                        size="sm"
                        value={effectiveVersionNum || 1}
                        onChange={handleVersionChange}
                        options={activeVersions.map((v) => {
                          const opLabel = OP_LABELS[v.op] || v.op || '';
                          const extras = [];
                          if (opLabel) extras.push(opLabel);
                          if (v.turnIndex > 0) extras.push(`回合 ${v.turnIndex}`);
                          if (v.approved === true) extras.push('已批准');
                          if (v.snapshotQuality === 'patch-only') extras.push('仅差异');
                          if (v.snapshotQuality === 'streaming') extras.push('流式中');
                          return {
                            value: v.version,
                            label: `v${v.version}${extras.length ? ` · ${extras.join(' · ')}` : ''}`,
                          };
                        })}
                        className="h-6 bg-canvas font-mono text-ink-soft shrink-0"
                      />
                    )}
                    {activeArtifact.versionsTruncated && (
                      <span
                        title="单个产物仅保留最新 100 个版本"
                        className="text-[length:var(--fs-meta)] leading-[1.2] font-body px-1.5 py-0.5 rounded bg-canvas-deep/60 text-ink-muted shrink-0"
                      >
                        仅保留最新 100 版
                      </span>
                    )}
                  </div>

                  {/* 三态模式切换：预览 / 源码 / 对比（媒体与代码变更按需精简） */}
                  {!isMediaArtifact && !isCodeDiffArtifact && (
                  <div className="flex items-center gap-0.5 rounded-md border border-canvas-deep bg-canvas p-0.5 shrink-0">
                    <button
                      type="button"
                      data-testid="artifact-mode-preview"
                      disabled={!previewAllowed}
                      onClick={() => handleSwitchMode('preview')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors disabled:opacity-40 ${
                        viewMode === 'preview'
                          ? 'bg-accent-subtle text-accent font-medium'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      <Eye size={14} />
                      <span>预览</span>
                    </button>
                    <button
                      type="button"
                      data-testid="artifact-mode-code"
                      onClick={() => handleSwitchMode('code')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors ${
                        viewMode === 'code'
                          ? 'bg-accent-subtle text-accent font-medium'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      <Code2 size={14} />
                      <span>源码</span>
                    </button>
                    <button
                      type="button"
                      data-testid="artifact-mode-diff"
                      disabled={!diffAllowed}
                      onClick={() => handleSwitchMode('diff')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors disabled:opacity-40 ${
                        viewMode === 'diff'
                          ? 'bg-accent-subtle text-accent font-medium'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      <FileDiff size={14} />
                      <span>对比</span>
                    </button>
                  </div>
                  )}
                </div>

                {/* 第二行：动作按钮组（复制 / 导出 / 落盘文件联动 / 回合定位） */}
                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  <div className="flex items-center gap-1 flex-wrap">
                    {viewMode === 'preview' && activeArtifact.renderKind === 'html' && !activeArtifact.streaming && (
                      <button
                        type="button"
                        data-testid="html-preview-annotate-toggle"
                        aria-pressed={htmlAnnotateEnabled}
                        disabled={!canMutateArtifacts}
                        onClick={() => setHtmlAnnotateEnabled((v) => !v)}
                        title={!canMutateArtifacts ? '公网受限模式下仅支持只读预览' : (htmlAnnotateEnabled ? '退出标注元素（恢复页面正常点击）' : '开启标注元素（悬停高亮并点击添加评论）')}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-40 disabled:cursor-not-allowed transition-colors ${
                          htmlAnnotateEnabled
                            ? 'bg-accent text-on-accent shadow-sm'
                            : 'text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep'
                        }`}
                      >
                        <Target size={14} />
                        <span>标注元素</span>
                      </button>
                    )}

                    {!isMediaArtifact && !isCodeDiffArtifact && (
                      <>
                        <button
                          type="button"
                          data-testid="artifact-action-copy"
                          onClick={handleCopy}
                          title="复制当前版本内容"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep transition-colors"
                        >
                          {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
                          <span>{copied ? '已复制' : '复制'}</span>
                        </button>

                        <button
                          type="button"
                          data-testid="artifact-action-export"
                          disabled={!canMutateArtifacts || exporting || (!displayContent && !versionDetail?.diffFromPrev)}
                          onClick={handleExport}
                          title={canMutateArtifacts ? '导出保存当前版本' : '公网受限模式下禁止导出'}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                          <span>导出</span>
                        </button>
                      </>
                    )}

                    {filePathOnDisk && (
                      <>
                        {canRevealArtifact && (
                          <button
                            type="button"
                            data-testid="artifact-action-reveal"
                            disabled={revealingArtifact}
                            onClick={() => void handleRevealFile()}
                            aria-label="打开所在路径"
                            title="打开所在路径（在系统文件管理器中定位并选中此文件）"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep disabled:opacity-40 transition-colors"
                          >
                            <FolderOpen size={14} />
                            <span>打开所在路径</span>
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid="artifact-action-open-external"
                          onClick={handleOpenExternal}
                          title="用系统默认应用打开"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep transition-colors"
                        >
                          <ExternalLink size={14} />
                          <span>外部打开</span>
                        </button>
                        {canOpenInFiles && (
                          <button
                            type="button"
                            data-testid="artifact-action-open-files"
                            onClick={handleOpenInFiles}
                            title="在文件树面板中查看"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep transition-colors"
                          >
                            <FolderTree size={14} />
                            <span>文件树</span>
                          </button>
                        )}
                      </>
                    )}

                    {canJumpTurn && (
                      <button
                        type="button"
                        data-testid="artifact-action-jump-turn"
                        onClick={handleJumpToTurn}
                        title={jumpTurnIndex > 0 ? `定位回第 ${jumpTurnIndex} 轮对话` : '定位回产生该版本的对话回合'}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm border border-transparent hover:border-canvas-deep transition-colors"
                      >
                        <CornerLeftUp size={14} />
                        <span>定位回合</span>
                      </button>
                    )}
                  </div>

                  {/* 元信息角标（字节数 / 子代理来源） */}
                  <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint shrink-0">
                    {activeVersionMeta?.subagent && (
                      <span className="px-1 py-px rounded bg-canvas-deep/60 text-ink-muted">
                        子代理
                      </span>
                    )}
                    {typeof (versionDetail?.byteLength ?? activeVersionMeta?.byteLength) === 'number' && (
                      <span>{formatByteLength(versionDetail?.byteLength ?? activeVersionMeta?.byteLength)}</span>
                    )}
                  </div>
                </div>
              </div>

              {/* 状态横幅：盘面反推提示 / 512 KiB 超长截断提示 / 流式草稿提示 */}
              {effectiveSnapshotQuality === 'reconstructed' && (
                <div
                  data-testid="artifact-reconstructed-notice"
                  className="shrink-0 flex items-start gap-2 px-3 py-1.5 bg-warning/10 border-b border-warning/30 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-warning"
                >
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                  <span>
                    此版本内容由当前磁盘文件反向重建并校验一致，可能包含会话结束后在外部手动修改的内容。
                  </span>
                </div>
              )}

              {(versionDetail?.oversized || versionDetail?.truncated) && (
                <div className="shrink-0 flex items-start gap-2 px-3 py-1.5 bg-canvas-warm border-b border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warning" />
                  <span>
                    该版本正文超过 512 KiB 安全展示上限，已按有界长度截断显示。
                    {filePathOnDisk ? ' 可点击「外部打开」查看完整磁盘文件。' : ''}
                  </span>
                </div>
              )}

              {activeArtifact.streaming && (
                <div className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-canvas-warm border-b border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted">
                  <Loader2 size={14} className="animate-spin text-accent shrink-0" />
                  <span>代码块正在流式输出中，当前以只读源码呈现，闭合后自动开放预览。</span>
                </div>
              )}

              {/* 对比态子栏：选择基线版本 */}
              {viewMode === 'diff' && activeVersions.length >= 2 && (
                <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm/30 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                  <div className="flex items-center gap-1.5">
                    <span className="text-ink-muted">基线版本：</span>
                    <UiSelect
                      data-testid="artifact-diff-base-select"
                      aria-label="选择对比基线版本"
                      size="sm"
                      value={diffBaseVersion || 1}
                      onChange={(nextVal) => {
                        const v = Number(nextVal);
                        if (Number.isInteger(v) && v >= 1) setDiffBaseVersion(v);
                      }}
                      options={activeVersions.map((v) => ({
                        value: v.version,
                        label: `v${v.version}${v.version === effectiveVersionNum ? '（当前）' : ''}`,
                      }))}
                      className="h-6 bg-canvas font-mono text-ink-soft"
                    />
                    <span className="text-ink-faint font-mono">
                      → v{effectiveVersionNum}
                    </span>
                  </div>
                  {diffResult && !diffResult.singleStep && (
                    <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono">
                      {diffResult.additions > 0 && <span className="text-success">+{diffResult.additions}</span>}
                      {diffResult.deletions > 0 && <span className="text-error">-{diffResult.deletions}</span>}
                    </div>
                  )}
                </div>
              )}

              {/* r329b/r375 攒批评论顶部汇总栏（HTML 停靠大图展开时由停靠面板展示，避免双份重复） */}
              {!dockOwnsCommentBar && (
                <InlineCommentSummaryBar
                  comments={inlineComments.comments}
                  onFillAll={handleSubmitReviewComments}
                  onClearAll={inlineComments.clearComments}
                  onDeleteComment={inlineComments.deleteComment}
                  filledFlash={inlineComments.filledFlash}
                  fillWarning={inlineComments.fillWarning || inlineComments.syncError}
                  readOnly={!canMutateArtifacts}
                  orphanArtifactIds={orphanArtifactIds}
                  outdatedCommentIds={outdatedCommentIds}
                  defaultExpanded={orphanArtifactIds.size > 0}
                />
              )}

              {/* r375 评论并发版本冲突 / 离线恢复提示栏（严禁静默覆写） */}
              {inlineComments.conflict && (
                <div
                  role="alert"
                  data-testid="artifact-comments-conflict-banner"
                  className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-warning/15 border-b border-warning/30 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-warning"
                >
                  <span>评论已被其他窗口更新（版本 #{inlineComments.conflict.serverRevision}），请选择处理方式：</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={!canMutateArtifacts}
                      onClick={() => void inlineComments.resolveConflictMerge()}
                      className="px-2 py-0.5 rounded bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] hover:opacity-90 disabled:opacity-40"
                    >
                      刷新合并
                    </button>
                    <button
                      type="button"
                      disabled={!canMutateArtifacts}
                      onClick={() => void inlineComments.resolveConflictOverwrite()}
                      className="px-2 py-0.5 rounded border border-warning/40 text-warning text-[length:var(--fs-meta)] leading-[1.2] hover:bg-warning/10 disabled:opacity-40"
                    >
                      覆盖保存
                    </button>
                    <button
                      type="button"
                      onClick={() => inlineComments.resolveConflictDiscard()}
                      className="px-2 py-0.5 rounded border border-canvas-deep text-ink-muted text-[length:var(--fs-meta)] leading-[1.2] hover:text-ink"
                    >
                      丢弃本地
                    </button>
                  </div>
                </div>
              )}

              {/* 主阅读/预览区域（承载侧栏或顶部 TOC + artifact-body-scroll） */}
              <div ref={readingAreaRef} className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
                {/* Markdown 窄屏顶部受控大纲条（纯 useState 受控折叠） */}
                {isMarkdownPreview && tocItems.length > 0 && !canSideToc && (
                  <div className="shrink-0 border-b border-canvas-deep bg-canvas-warm/40">
                    <button
                      type="button"
                      data-testid="artifact-toc-toggle"
                      aria-expanded={tocOpen}
                      onClick={() => setTocOpen((v) => !v)}
                      className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-soft hover:bg-canvas-warm transition-colors"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <BookOpen size={14} className="text-accent shrink-0" />
                        <span>目录大纲（{tocItems.length}）</span>
                      </span>
                      {tocOpen ? <ChevronDown size={14} className="text-ink-faint" /> : <ChevronRight size={14} className="text-ink-faint" />}
                    </button>
                    {tocOpen && (
                      <div className="border-t border-canvas-deep/60">
                        {renderTocList(true)}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
                  {/* Markdown 宽屏侧栏 TOC（>=496px 且正文剩余 >=340px）；宽度唯一由 useLayoutEffect 与 rAF 写入 */}
                  {showSideToc && (
                    <>
                      <div
                        ref={tocPaneRef}
                        className={`shrink-0 ${tocOpen ? '' : 'border-r border-canvas-deep '}bg-canvas-warm/30 flex flex-col min-h-0`}
                      >
                        <div className="shrink-0 flex items-center justify-between gap-1 px-2 py-1.5 border-b border-canvas-deep/60">
                          {tocOpen && (
                            <span className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body text-ink-soft truncate">
                              <BookOpen size={14} className="text-accent shrink-0" />
                              <span>目录大纲</span>
                            </span>
                          )}
                          <button
                            type="button"
                            data-testid="artifact-toc-toggle"
                            aria-expanded={tocOpen}
                            onClick={() => setTocOpen((v) => !v)}
                            title={tocOpen ? '收起目录大纲' : '展开目录大纲'}
                            className="w-6 h-6 rounded inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-canvas-warm transition-colors shrink-0"
                          >
                            {tocOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </button>
                        </div>
                        {tocOpen && renderTocList(false)}
                      </div>
                      {tocOpen && (
                        <Splitter
                          axis="x"
                          testId="artifact-toc-resizer"
                          ariaLabel="调节目录大纲宽度"
                          onMouseDown={onTocWidthDrag}
                          onDoubleClick={resetTocWidth}
                          title="拖动调节目录大纲宽度（双击恢复默认）"
                        />
                      )}
                    </>
                  )}

                  {/* 正文/预览滚动容器：加 relative 使内部标题的 offsetParent 链稳定命中本容器 */}
                  <div
                    ref={bodyScrollRef}
                    data-testid="artifact-body-scroll"
                    onScroll={handleBodyScroll}
                    className={`relative flex-1 min-w-0 min-h-0 ${
                      viewMode === 'preview' && isInteractivePreviewKind(activeArtifact.renderKind) && !isPatchOnly
                        ? 'overflow-hidden flex flex-col'
                        : 'overflow-y-auto px-4 py-3'
                    }`}
                  >
                    {isCodeDiffArtifact ? (
                      <div data-testid="artifact-code-diff-view" className="space-y-3">
                        {fileChangesLoading ? (
                          <div className="flex items-center justify-center gap-1.5 py-8 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                            <Loader2 size={14} className="animate-spin" />
                            <span>正在按需加载代码变更差异…</span>
                          </div>
                        ) : fileChangesError ? (
                          <div className="rounded-md border border-error/30 bg-error/10 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">
                            {fileChangesError}
                          </div>
                        ) : fileChangesList.length === 0 ? (
                          <div className="rounded-md border border-canvas-deep bg-canvas-warm/50 px-3.5 py-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                            本会话暂无可展示的代码变更差异。
                          </div>
                        ) : (
                          fileChangesList.map((change, idx) => (
                            <div
                              key={change.id || `${change.file}-${idx}`}
                              className="rounded-md border border-canvas-deep overflow-hidden bg-canvas"
                            >
                              <div className="px-3 py-1.5 bg-canvas-warm/60 border-b border-canvas-deep flex items-center justify-between gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">
                                <span className="font-mono text-ink truncate" title={change.file}>
                                  {change.file}
                                </span>
                                <span className="shrink-0 font-mono text-[length:var(--fs-meta)] leading-[var(--lh-ui)] text-ink-muted">
                                  {change.tool || 'Edit'}
                                </span>
                              </div>
                              {change.diff ? (
                                <DiffViewer diff={change.diff} maxHeight="max-h-none" />
                              ) : (
                                <div className="px-3 py-2 text-[length:var(--fs-meta)] leading-[var(--lh-ui)] text-ink-faint font-body">
                                  无文本差异内容
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    ) : isMediaArtifact ? (
                      <div
                        data-testid="artifact-media-preview"
                        className="flex-1 min-h-0 flex flex-col items-center justify-center p-4 gap-3"
                      >
                        {activeArtifact.artifactSubtype === 'video' ? (
                          <video
                            key={activeArtifact.mediaUrl}
                            data-testid="artifact-media-video"
                            src={activeArtifact.mediaUrl}
                            controls
                            preload="metadata"
                            className="max-w-full max-h-full rounded-md border border-canvas-deep bg-black"
                          />
                        ) : (
                          <img
                            key={activeArtifact.mediaUrl}
                            data-testid="artifact-media-image"
                            src={activeArtifact.mediaUrl}
                            alt={activeArtifact.title}
                            className="max-w-full max-h-full object-contain rounded-md border border-canvas-deep block"
                          />
                        )}
                        <div className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint">
                          {activeArtifact.title}
                          {typeof activeArtifact.sizeBytes === 'number' ? ` · ${formatByteLength(activeArtifact.sizeBytes)}` : ''}
                        </div>
                      </div>
                    ) : detailLoading && !versionDetail ? (
                      <div className="h-full flex items-center justify-center gap-1.5 py-8 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                        <Loader2 size={14} className="animate-spin" />
                        <span>正在加载版本内容…</span>
                      </div>
                    ) : detailError ? (
                      <div className="py-8 text-center space-y-2">
                        <div className="text-[length:var(--fs-ui)] leading-[1.2] text-error font-body">{detailError}</div>
                        <button
                          type="button"
                          onClick={handleManualRefresh}
                          className="px-2.5 py-1 rounded text-[length:var(--fs-ui)] leading-[1.2] font-body text-accent hover:bg-accent-subtle transition-colors"
                        >
                          重试
                        </button>
                      </div>
                    ) : viewMode === 'diff' ? (
                      <div className="space-y-2">
                        {diffLoading ? (
                          <div className="flex items-center justify-center gap-1.5 py-8 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                            <Loader2 size={14} className="animate-spin" />
                            <span>正在计算版本差异…</span>
                          </div>
                        ) : diffError ? (
                          <div className="rounded-md border border-canvas-deep bg-canvas-warm/50 px-3.5 py-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                            {diffError}
                          </div>
                        ) : diffResult && !diffResult.diff ? (
                          <div className="rounded-md border border-canvas-deep bg-canvas-warm/50 px-3.5 py-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
                            所选两个版本内容完全一致，无差异。
                          </div>
                        ) : diffResult?.diff ? (
                          <>
                            {diffResult.degraded && (
                              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning font-body px-2 py-1 rounded bg-warning/10 border border-warning/25">
                                文本行数较多，已采用降级对比视图以保持响应流畅。
                              </div>
                            )}
                            <div className="rounded-md border border-canvas-deep overflow-hidden">
                              <DiffViewer diff={diffResult.diff} maxHeight="max-h-none" />
                            </div>
                          </>
                        ) : (
                          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center">
                            暂无可展示的版本差异
                          </div>
                        )}
                      </div>
                    ) : isPatchOnly ? (
                      <div className="space-y-2.5">
                        <div className="rounded-md border border-canvas-deep bg-canvas-warm/50 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted">
                          该版本仅保留增量修改记录（无完整全文快照），以下为本步修改差异：
                        </div>
                        {versionDetail?.diffFromPrev ? (
                          <div className="rounded-md border border-canvas-deep overflow-hidden">
                            <DiffViewer diff={versionDetail.diffFromPrev} maxHeight="max-h-none" />
                          </div>
                        ) : (
                          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-4 text-center">
                            无可用的差异文本
                          </div>
                        )}
                      </div>
                    ) : viewMode === 'code' ? (
                      <CodeLinesView
                        code={displayContent}
                        filePath={artifactDisplayPath}
                        displayName={activeArtifact.title}
                        sourceType="artifact"
                        targetId={artifactCommentTargetId}
                        sessionKey={inlineComments.sessionKey}
                        contentKey={artifactCommentContentKey}
                        comments={inlineComments.comments}
                        onAddComment={canMutateArtifacts ? inlineComments.addComment : null}
                        onDirectFill={canMutateArtifacts ? inlineComments.directFillComment : null}
                        onDeleteComment={canMutateArtifacts ? inlineComments.deleteComment : null}
                        fillWarning={inlineComments.fillWarning}
                      />
                    ) : activeArtifact.renderKind === 'markdown' ? (
                      <div ref={markdownWrapRef} className="min-w-0 pb-6">
                        <SelectionCommentZone
                          filePath={artifactDisplayPath}
                          displayName={activeArtifact.title}
                          sourceType="artifact"
                          targetId={artifactCommentTargetId}
                          sessionKey={inlineComments.sessionKey}
                          contentKey={artifactCommentContentKey}
                          comments={inlineComments.comments}
                          onAddComment={canMutateArtifacts ? inlineComments.addComment : null}
                          onDirectFill={canMutateArtifacts ? inlineComments.directFillComment : null}
                          onDeleteComment={canMutateArtifacts ? inlineComments.deleteComment : null}
                          fillWarning={inlineComments.fillWarning}
                        >
                          <ChatWorkspaceProvider workspaceRoot={effectiveProjectPath} baseDir={fileDir}>
                            <MarkdownRenderer
                              content={displayContent}
                              basePath={fileDir}
                              headingIdPrefix={headingIdPrefix}
                            />
                          </ChatWorkspaceProvider>
                        </SelectionCommentZone>
                      </div>
                    ) : activeArtifact.renderKind === 'text' ? (
                      <SelectionCommentZone
                        filePath={artifactDisplayPath}
                        displayName={activeArtifact.title}
                        sourceType="artifact"
                        targetId={artifactCommentTargetId}
                        sessionKey={inlineComments.sessionKey}
                        contentKey={artifactCommentContentKey}
                        comments={inlineComments.comments}
                        onAddComment={canMutateArtifacts ? inlineComments.addComment : null}
                        onDirectFill={canMutateArtifacts ? inlineComments.directFillComment : null}
                        onDeleteComment={canMutateArtifacts ? inlineComments.deleteComment : null}
                        fillWarning={inlineComments.fillWarning}
                      >
                        <pre className="whitespace-pre-wrap break-words font-body text-[length:var(--fs-ui)] leading-relaxed text-ink m-0">
                          {displayContent}
                        </pre>
                      </SelectionCommentZone>
                    ) : activeArtifact.renderKind === 'svg' ? (
                      <div className="flex-1 min-h-0 w-full flex flex-col">
                        <StaticSvgPreview code={displayContent} title={activeArtifact.title} />
                      </div>
                    ) : isInteractivePreviewKind(activeArtifact.renderKind) ? (
                      <div className="flex-1 min-h-0 w-full flex flex-col">
                        <PreviewBody
                          language={activeArtifact.renderKind}
                          mode="preview"
                          code={displayContent}
                          debounced={displayContent}
                          fullscreen={true}
                          iframeKey={previewRefreshKey}
                          quotaExempt={true}
                          strictDrawerSandbox={true}
                          isStreaming={Boolean(activeArtifact.streaming)}
                          onRequestCodeMode={() => handleSwitchMode('code')}
                          annotateEnabled={activeArtifact.renderKind === 'html' && canMutateArtifacts ? htmlAnnotateEnabled : false}
                          inlineComments={activeArtifact.renderKind === 'html' && canMutateArtifacts ? inlineComments : null}
                          commentMeta={activeArtifact.renderKind === 'html' ? {
                            sourceType: 'artifact',
                            targetId: artifactCommentTargetId,
                            filePath: artifactDisplayPath,
                            displayName: activeArtifact.title,
                          } : null}
                        />
                      </div>
                    ) : (
                      <CodeLinesView
                        code={displayContent}
                        filePath={artifactDisplayPath}
                        displayName={activeArtifact.title}
                        sourceType="artifact"
                        targetId={artifactCommentTargetId}
                        sessionKey={inlineComments.sessionKey}
                        contentKey={artifactCommentContentKey}
                        comments={inlineComments.comments}
                        onAddComment={canMutateArtifacts ? inlineComments.addComment : null}
                        onDirectFill={canMutateArtifacts ? inlineComments.directFillComment : null}
                        onDeleteComment={canMutateArtifacts ? inlineComments.deleteComment : null}
                        fillWarning={inlineComments.fillWarning}
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* r375 底部非阻塞审阅条：审阅状态切换 + 评论计数 + 两态回填提交 */}
              <div
                data-testid="artifact-review-bar"
                className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-t border-canvas-deep bg-canvas-warm/40"
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body shrink-0">
                    审阅状态
                  </span>
                  <UiSelect
                    data-testid="artifact-review-status-select"
                    aria-label="切换产物审阅状态"
                    size="sm"
                    value={activeReviewState}
                    disabled={!canMutateArtifacts || reviewSaving || Boolean(activeArtifact.isDraft)}
                    onChange={(nextVal) => void handleChangeReviewState(nextVal)}
                    options={ARTIFACT_REVIEW_STATE_OPTIONS}
                    className="h-6 bg-canvas text-ink font-body shrink-0 min-w-[92px]"
                  />
                  <span className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body">
                    <MessageSquare size={13} className="shrink-0 text-ink-faint" />
                    <span>
                      本产物 {currentArtifactCommentCount} 条 · 会话共 {totalSessionCommentCount} 条未提交
                    </span>
                  </span>
                </div>
                <button
                  type="button"
                  data-testid="artifact-review-submit-comments"
                  disabled={!canMutateArtifacts || totalSessionCommentCount === 0}
                  onClick={handleSubmitReviewComments}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] font-body font-medium bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
                >
                  <Send size={13} />
                  <span>
                    {pendingPlanReview
                      ? `带回计划审查卡（${totalSessionCommentCount} 条评论）`
                      : `继续执行并提交 ${totalSessionCommentCount} 条评论`}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      </>
      )}
    </div>
  );
}
