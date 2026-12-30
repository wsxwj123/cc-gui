// r339: AI 回复正文链接全局交互宿主：
// 1. ChatWorkspaceContext（结构化 { workspaceRoot, baseDir } 三层上下文）；
// 2. 风格 1 · 无底原生微标本地文件链接渲染件与 MarkdownLink 路由；
// 3. 全局单例网页链接二选一气泡（chat-link-popover）与非阻塞提示条（chat-link-notice）。
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ExternalLink, Globe, X } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { isImeKeydown } from '../utils/imeGuard.js';
import { officeMediaKind } from '../utils/officeMedia.js';
import {
  classifyMarkdownHref,
  createLinkEventNonce,
  determinePathSourceKind,
  dispatchOpenInBrowser,
  fileLinkIconSpec,
  formatFileLinkDisplay,
  getChatWebLinkMode,
  normalizePathKeyForCompare,
  parentDirOfPath,
  resolveWorkspaceFileLink,
} from '../utils/chatLinks.js';
import { getLockedPanelScope } from './PanelScopeContext.jsx';
import {
  EMPTY_INDEX_SNAPSHOT,
  NOOP_SUBSCRIBE,
  formatFileLinkHoverTitle,
  getEmptyWorkspaceIndexSnapshot,
  getWorkspaceAuthEpoch,
  getWorkspaceFileIndexSnapshot,
  subscribeWorkspaceFileIndex,
  syncWorkspaceIndexAuthState,
} from '../utils/chatFileRefs.js';
import { normalizeWorkspaceRelPath } from '../utils/turnChangedFiles.js';

const DEFAULT_CHAT_WORKSPACE = Object.freeze({
  workspaceRoot: '',
  baseDir: '',
  workspaceIndex: EMPTY_INDEX_SNAPSHOT,
  isRestricted: true,
  authEpoch: 0,
});

export const ChatWorkspaceContext = createContext(DEFAULT_CHAT_WORKSPACE);
export const TurnFileRefsContext = createContext(null);
export const InsideLinkContext = createContext(false);

export function useChatWorkspace() {
  return useContext(ChatWorkspaceContext);
}

/**
 * r354 M2: 窗格级单源工作区文件索引 Provider（Fail-Closed 无条件 Hook 订阅 + 单调 authEpoch 隔离）：
 * - 全窗格恒为 1 次无条件 useSyncExternalStore 调用；
 * - 未确认本机身份或公网受限态时传入常量 NOOP_SUBSCRIBE 与 getEmptyWorkspaceIndexSnapshot，零网络请求；
 * - remoteAuth 核心四字段任一变更均同步递增 authEpoch、清空索引缓存并中止全部在途请求。
 */
export function ChatWorkspaceProvider({ workspaceRoot = '', baseDir = '', children }) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const resolved = Boolean(remoteAuth?.resolved);
  const isLocal = remoteAuth?.isLocal === true;
  const viaTunnel = Boolean(remoteAuth?.viaTunnel);
  const accessProfile = remoteAuth?.accessProfile ?? null;
  const isRestricted = !resolved || !isLocal;
  const cleanRoot = typeof workspaceRoot === 'string' ? workspaceRoot : '';
  const cleanBaseDir = typeof baseDir === 'string' ? baseDir : '';
  const authSig = `${resolved ? '1' : '0'}:${isLocal ? '1' : '0'}:${viaTunnel ? '1' : '0'}:${accessProfile ?? ''}`;

  // 先于订阅拉取同步认证状态与 authEpoch（仅在 authSig 变更时递增并清空旧缓存/中止旧请求）
  useLayoutEffect(() => {
    syncWorkspaceIndexAuthState({ resolved, isLocal, viaTunnel, accessProfile });
  }, [resolved, isLocal, viaTunnel, accessProfile]);

  const subscribe = useCallback(
    (onStoreChange) => {
      if (isRestricted || !cleanRoot) return NOOP_SUBSCRIBE(onStoreChange);
      syncWorkspaceIndexAuthState({ resolved, isLocal, viaTunnel, accessProfile });
      return subscribeWorkspaceFileIndex(cleanRoot, onStoreChange);
    },
    // authSig 变化触发退订旧源并按新 authEpoch 重订
    [isRestricted, cleanRoot, authSig, resolved, isLocal, viaTunnel, accessProfile],
  );

  const getSnapshot = useCallback(() => {
    if (isRestricted || !cleanRoot) return getEmptyWorkspaceIndexSnapshot();
    return getWorkspaceFileIndexSnapshot(cleanRoot) || EMPTY_INDEX_SNAPSHOT;
  }, [isRestricted, cleanRoot]);

  const workspaceIndex = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getEmptyWorkspaceIndexSnapshot,
  );

  const authEpoch = getWorkspaceAuthEpoch();
  const contextValue = useMemo(
    () => ({
      workspaceRoot: cleanRoot,
      baseDir: cleanBaseDir,
      workspaceIndex: isRestricted ? EMPTY_INDEX_SNAPSHOT : workspaceIndex,
      isRestricted,
      authEpoch,
    }),
    [cleanRoot, cleanBaseDir, workspaceIndex, isRestricted, authEpoch],
  );

  return (
    <ChatWorkspaceContext.Provider value={contextValue}>
      {children}
    </ChatWorkspaceContext.Provider>
  );
}

// ── 全局单例气泡与提示条总线（仅宿主订阅，MarkdownLink 零订阅零重渲染） ──────────────
let popoverSubscriber = null;
let noticeSubscriber = null;

export function openChatLinkPopover({ url, anchorEl }) {
  if (typeof popoverSubscriber === 'function') {
    popoverSubscriber({ url, anchorEl });
  }
}

export function closeChatLinkPopover() {
  if (typeof popoverSubscriber === 'function') {
    popoverSubscriber(null);
  }
}

export function showChatLinkNotice(message, tone = 'warn') {
  if (typeof noticeSubscriber === 'function') {
    noticeSubscriber({ id: createLinkEventNonce(), message: String(message || ''), tone });
  }
}

// 区分「危险协议/协议相对（严格不可点击惰性文本）」与「被安全拦截的本地路径/畸形 file://（点击弹拒绝提示、不打开面板不发请求）」
const BLOCKED_LOCAL_REASONS = new Set([
  'encoded-separator',
  'reserved-device-name',
  'ads-or-colon',
  'invalid-line-range',
  'empty-file-path',
  'file-userinfo',
  'file-port',
  'file-non-local-host',
  'network-or-device',
  'invalid-file-uri',
  'control-char',
]);

function blockedLocalReasonMessage(reason) {
  switch (reason) {
    case 'encoded-separator':
      return '路径段包含编码路径分隔符，已安全拦截';
    case 'reserved-device-name':
      return '路径命中系统保留设备名，已安全拦截';
    case 'ads-or-colon':
      return '路径包含非法数据流或冒号，已安全拦截';
    case 'invalid-line-range':
      return '路径包含非法行号区间，已安全拦截';
    case 'empty-file-path':
      return '本地文件链接路径为空，已安全拦截';
    case 'file-userinfo':
    case 'file-port':
    case 'file-non-local-host':
      return '非本机或包含端口/认证信息的 file:// 链接已安全拦截';
    case 'network-or-device':
      return '不支持访问网络共享或设备路径，已安全拦截';
    default:
      return '该本地文件链接不符合安全策略，已拦截';
  }
}

// ── 风格 1 · 无底原生微标（11 类轻量内联 SVG + 5 类 CSS ::before 无文本缩写标） ───────
function FileLinkSvgIcon({ icon, tone }) {
  const commonProps = {
    'aria-hidden': 'true',
    'data-file-icon': icon,
    'data-file-tone': tone,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className: 'cgui-file-link-svg',
  };

  switch (icon) {
    case 'html':
      return (
        <svg {...commonProps}>
          <path d="M5.5 4.5 2 8l3.5 3.5" />
          <path d="M10.5 4.5 14 8l-3.5 3.5" />
          <path d="M9 3.5 7 12.5" />
        </svg>
      );
    case 'css':
      return (
        <svg {...commonProps}>
          <path d="M5 3.5h6l-.7 7.8L8 12.5l-2.3-1.2L5 3.5Z" />
          <path d="M6.3 6.5h3.4" />
        </svg>
      );
    case 'json':
      return (
        <svg {...commonProps}>
          <path d="M5.5 3.5c-1.1 0-1.5.6-1.5 1.5v1.8c0 .7-.4 1.2-1 1.2.6 0 1 .5 1 1.2V11c0 .9.4 1.5 1.5 1.5" />
          <path d="M10.5 3.5c1.1 0 1.5.6 1.5 1.5v1.8c0 .7.4 1.2 1 1.2-.6 0-1 .5-1 1.2V11c0 .9-.4 1.5-1.5 1.5" />
        </svg>
      );
    case 'md':
      return (
        <svg {...commonProps}>
          <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
          <path d="M4.2 10V6l1.8 2 1.8-2v4" />
          <path d="M10.8 6v4m0 0-1.2-1.2m1.2 1.2L12 8.8" />
        </svg>
      );
    case 'docx':
      return (
        <svg {...commonProps}>
          <path d="M4 2.5h5.5L13 6v7.5H4V2.5Z" />
          <path d="M6 8h4M6 10.5h3" />
        </svg>
      );
    case 'xlsx':
      return (
        <svg {...commonProps}>
          <rect x="2.5" y="3" width="11" height="10" rx="1.2" />
          <path d="M2.5 6.5h11M6.5 3v10" />
        </svg>
      );
    case 'pdf':
      return (
        <svg {...commonProps}>
          <path d="M4 2.5h5.2L12.5 5.8V13.5H4V2.5Z" />
          <path d="M6 9.5h4M6 7h2.5" />
        </svg>
      );
    case 'img':
      return (
        <svg {...commonProps}>
          <rect x="2.5" y="3" width="11" height="10" rx="1.4" />
          <circle cx="6" cy="6.2" r="1" fill="currentColor" stroke="none" />
          <path d="M3.5 11.5 6.8 8.2l2.2 2.2 1.5-1.4 2 2.5" />
        </svg>
      );
    case 'vid':
      return (
        <svg {...commonProps}>
          <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" />
          <path d="M6.8 6.2 10.2 8 6.8 9.8V6.2Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'sh':
      return (
        <svg {...commonProps}>
          <rect x="2" y="3" width="12" height="10" rx="1.5" />
          <path d="M4.8 6.5 7 8.3 4.8 10" />
          <path d="M8.5 10h2.7" />
        </svg>
      );
    default:
      return (
        <svg {...commonProps}>
          <path d="M4 2.5h5.2L12.5 5.8V13.5H4V2.5Z" />
          <path d="M9 2.5v3.5h3.5" />
        </svg>
      );
  }
}

export function FileLinkBadge({ spec }) {
  if (!spec) return null;
  if (spec.kind === 'badge') {
    // r354 M2: 空元素 + CSS ::before { content: attr(data-file-badge); user-select: none; }
    // 选区与剪贴板严格零脏字符，且无真实文本节点、隐藏于辅助树（不被 sub-12px 文本巡检误拦）
    return (
      <span
        aria-hidden="true"
        data-file-badge={spec.badge}
        data-file-tone={spec.tone}
        className="cgui-file-link-badge cgui-file-badge"
      />
    );
  }
  return <FileLinkSvgIcon icon={spec.icon} tone={spec.tone} />;
}

function extractPlainLabelText(children) {
  if (typeof children === 'string') return children;
  if (Array.isArray(children) && children.every((c) => typeof c === 'string')) {
    return children.join('');
  }
  return null;
}

/**
 * 递归提取 React 元素/数组内的可见纯文本，供富文本内联格式链接（如 `[**client/src/App.jsx**](./.env)`）
 * 执行路径欺骗检测（保留原有加粗/斜体/代码格式不强行折叠，仅在判定欺骗时附加可见目标提示）。
 */
export function extractVisibleLabelText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    let out = '';
    for (let i = 0; i < node.length; i += 1) {
      out += extractVisibleLabelText(node[i]);
    }
    return out;
  }
  if (React.isValidElement(node)) {
    const ariaHidden = node.props?.['aria-hidden'];
    if (ariaHidden === true || ariaHidden === 'true') return '';
    return extractVisibleLabelText(node.props?.children);
  }
  return '';
}

const ANCHOR_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * 禁止将任何协议形态 rawHref（如 `file://...`、`README.md:120`、`Makefile:12`、`C:/...`）
 * 或根相对绝对路径（`/Users/...`，防右键新标签页误发同源 GET）直接写入 `<a href>`；
 * 统一降级为安全本地占位 `#cgui-file`（点击事件始终走 handleLocalClick）。
 */
function buildSafeLocalFileAnchorHref(rawHref) {
  if (typeof rawHref !== 'string') return '#cgui-file';
  const trimmed = rawHref.trim();
  if (!trimmed || ANCHOR_SCHEME_PREFIX_RE.test(trimmed) || trimmed.startsWith('/')) return '#cgui-file';
  return trimmed;
}

/**
 * AI 回复正文与 Markdown 预览通用链接组件：
 * - 普通 inline 流式折行，零 SSR 副作用；
 * - 本地文件链接渲染风格 1 无底原生微标（CSS ::before / aria-hidden SVG），复制纯文本零脏字符；
 * - 显式 Markdown 链接执行安全短名折叠 + 尾段冲突保护 + 路径欺骗可见真实目标提示；
 * - 网页链接按「每次询问 / 默认内置 / 默认外部」三态路由；
 * - 危险协议严格剥离 href 与事件呈惰性文本。
 */
export function MarkdownLink({
  href,
  basePath = '',
  className = '',
  titleOverride = '',
  foldedLabel = '',
  isCodeFileRef = false,
  isBareFileRef = false,
  children,
}) {
  const ctx = useChatWorkspace();
  const classified = classifyMarkdownHref(href);

  // 1. 页内锚点：保持原生 <a href="#...">
  if (classified.kind === 'hash') {
    return (
      <InsideLinkContext.Provider value={true}>
        <a
          href={classified.hash}
          className="text-accent hover:text-accent-hover underline underline-offset-2 decoration-accent-muted hover:decoration-accent transition-colors"
        >
          {children}
        </a>
      </InsideLinkContext.Provider>
    );
  }

  // 2. 邮件链接：维持既有直接外呼行为
  if (classified.kind === 'mailto') {
    return (
      <InsideLinkContext.Provider value={true}>
        <a
          href={classified.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            openExternalUrl(classified.url);
          }}
          className="text-accent hover:text-accent-hover underline underline-offset-2 decoration-accent-muted hover:decoration-accent transition-colors"
        >
          {children}
        </a>
      </InsideLinkContext.Provider>
    );
  }

  // 3. 网页链接（http/https）：点击时同步读取三态偏好
  if (classified.kind === 'web') {
    return (
      <InsideLinkContext.Provider value={true}>
        <a
          href={classified.url}
          target="_blank"
          rel="noopener noreferrer"
          data-link-kind="web"
          onClick={(e) => {
            e.preventDefault();
            const mode = getChatWebLinkMode();
            if (mode === 'builtin') {
              dispatchOpenInBrowser(classified.url, { focus: true, source: 'chat-link' });
            } else if (mode === 'external') {
              openExternalUrl(classified.url);
            } else {
              openChatLinkPopover({ url: classified.url, anchorEl: e.currentTarget });
            }
          }}
          className="text-accent hover:text-accent-hover underline underline-offset-2 decoration-accent-muted hover:decoration-accent transition-colors"
        >
          {children}
        </a>
      </InsideLinkContext.Provider>
    );
  }

  // 4. 合法形态本地文件链接：风格 1 无底原生微标 + 全链路安全门禁
  if (classified.kind === 'local-file') {
    const iconSpec = fileLinkIconSpec(classified.filePath);
    const handleLocalClick = async (e) => {
      e.preventDefault();
      const workspaceRoot = ctx?.workspaceRoot || '';
      const baseDir = ctx?.baseDir || (basePath ? parentDirOfPath(basePath) : '');
      const resolved = resolveWorkspaceFileLink(classified, { workspaceRoot, baseDir });
      if (!resolved.ok) {
        showChatLinkNotice(resolved.message, 'warn');
        return;
      }

      // 锁定冲突检查：直读 PanelScopeContext 只读快照，无视右侧面板折叠/切换状态
      const locked = getLockedPanelScope();
      if (locked && locked.projectPath) {
        const lockedKey = normalizePathKeyForCompare(locked.projectPath);
        const targetRootKey = normalizePathKeyForCompare(resolved.workspaceRoot);
        if (lockedKey && targetRootKey && lockedKey !== targetRootKey) {
          showChatLinkNotice('右侧面板已锁定到其他工作区，请先解锁后再打开该文件', 'warn');
          return;
        }
      }

      // 统一后端校验（文本/代码/MD/HTML 走单次 GET 预检并携带内容避免二次请求竞态，媒体/办公文档走 HEAD raw=1 预检）
      const lowerExt = (resolved.targetPath.split(/[/\\]+/).pop() || '').split('.').pop()?.toLowerCase() || '';
      const isRawHeadOnly = Boolean(
        officeMediaKind(resolved.targetPath)
        || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'pdf'].includes(lowerExt),
      );
      const isSameActiveFile = Boolean(
        !isRawHeadOnly
        && typeof window !== 'undefined'
        && window.__cguiActiveFilePreviewPath
        && normalizePathKeyForCompare(window.__cguiActiveFilePreviewPath) === normalizePathKeyForCompare(resolved.targetPath),
      );
      const jumpNonce = createLinkEventNonce();

      let prefetchedPreview = null;
      try {
        const qs = new URLSearchParams({
          path: resolved.targetPath,
          within: resolved.workspaceRoot,
          ...(isRawHeadOnly || isSameActiveFile ? { raw: '1' } : {}),
        });
        const resp = await fetch(`/api/files/read?${qs.toString()}`, {
          method: (isRawHeadOnly || isSameActiveFile) ? 'HEAD' : 'GET',
        });
        if (!resp.ok) {
          const errCode = resp.headers.get('X-CGUI-Error-Code') || '';
          if (errCode === 'FILE_IS_DIRECTORY') {
            showChatLinkNotice('目标路径是一个目录而非文件，无法直接预览', 'warn');
          } else if (resp.status === 404 || errCode === 'FILE_READ_NOT_FOUND') {
            showChatLinkNotice('目标文件不存在（可能已移动、重命名或删除）', 'warn');
          } else if (resp.status === 403 || errCode === 'FILE_OUTSIDE_WORKSPACE' || errCode === 'FILE_READ_FORBIDDEN') {
            showChatLinkNotice('目标路径超出当前工作区范围或命中安全保护策略，已拒绝打开', 'error');
          } else if (resp.status === 504 || errCode === 'FILE_READ_TIMEOUT') {
            showChatLinkNotice('校验目标文件状态超时，请稍后重试', 'warn');
          } else {
            showChatLinkNotice('目标文件路径无效，无法打开', 'warn');
          }
          return;
        }
        if (!isRawHeadOnly && !isSameActiveFile) {
          prefetchedPreview = await resp.json().catch(() => null);
        }
      } catch {
        showChatLinkNotice('无法连接本地服务校验目标文件，请稍后重试', 'error');
        return;
      }

      // 已打开的同一合法文件且带 #L 行号：后端 HEAD 复检通过后再派发行号跳行事件，杜绝已删/失效文件先闪跳再报错
      if (isSameActiveFile && resolved.hasLineFragment && resolved.startLine) {
        window.dispatchEvent(new CustomEvent('cgui:open-panel', {
          detail: { id: 'files', panel: 'files', forceOpen: true },
        }));
        window.dispatchEvent(new CustomEvent('cgui:files-jump-line', {
          detail: {
            path: resolved.targetPath,
            startLine: resolved.startLine,
            endLine: resolved.endLine,
            hasLineFragment: true,
            nonce: jumpNonce,
          },
        }));
        return;
      }

      const detail = {
        path: resolved.targetPath,
        projectPath: resolved.workspaceRoot,
        startLine: resolved.startLine,
        endLine: resolved.endLine,
        hasLineFragment: resolved.hasLineFragment,
        docFragment: resolved.docFragment,
        prefetchedPreview,
        nonce: jumpNonce,
        ts: Date.now(),
      };
      window.__cguiPendingFileSelect = detail;
      window.dispatchEvent(new CustomEvent('cgui:open-panel', {
        detail: { id: 'files', panel: 'files', forceOpen: true },
      }));
      window.dispatchEvent(new CustomEvent('cgui:files-select', { detail }));
    };

    const workspaceRoot = ctx?.workspaceRoot || '';
    const baseDir = ctx?.baseDir || (basePath ? parentDirOfPath(basePath) : '');
    const preResolved = workspaceRoot
      ? resolveWorkspaceFileLink(classified, { workspaceRoot, baseDir })
      : null;
    const rawRelForDisplay = preResolved?.ok
      ? normalizeWorkspaceRelPath(preResolved.targetPath, workspaceRoot)
      : (workspaceRoot
        ? normalizeWorkspaceRelPath(classified.filePath, workspaceRoot)
        : classified.filePath);
    const displayRel = String(rawRelForDisplay || classified.filePath || '').replace(/^(?:\.\/)+/, '');
    const lineRange = classified.hasLineFragment && Number.isInteger(classified.startLine)
      ? { startLine: classified.startLine, endLine: classified.endLine }
      : null;
    const hoverTitle = titleOverride || formatFileLinkHoverTitle(
      displayRel || classified.filePath,
      lineRange ? lineRange.startLine : null,
      lineRange ? lineRange.endLine : null,
    );

    let renderedLabel = children;
    let targetHint = '';
    if (foldedLabel) {
      renderedLabel = foldedLabel;
    } else if (!isCodeFileRef && !isBareFileRef) {
      const plainLabel = extractPlainLabelText(children);
      if (plainLabel !== null) {
        const display = formatFileLinkDisplay({
          rawLabel: plainLabel,
          labelSourceKind: determinePathSourceKind(plainLabel, 'md-encoded-label'),
          resolvedRelPath: displayRel,
          resolvedAbsPath: preResolved?.ok ? preResolved.targetPath : (classified.isAbsolute ? classified.filePath : ''),
          lineRange,
          indexEntry: ctx?.workspaceIndex || null,
          workspaceRoot,
        });
        if (display.folded && display.displayText) {
          renderedLabel = display.displayText;
        } else if (display.isSpoof && display.targetHint) {
          targetHint = display.targetHint;
        }
      } else {
        const visibleLabel = extractVisibleLabelText(children).trim();
        if (visibleLabel) {
          const display = formatFileLinkDisplay({
            rawLabel: visibleLabel,
            labelSourceKind: determinePathSourceKind(visibleLabel, 'md-encoded-label'),
            resolvedRelPath: displayRel,
            resolvedAbsPath: preResolved?.ok ? preResolved.targetPath : (classified.isAbsolute ? classified.filePath : ''),
            lineRange,
            indexEntry: ctx?.workspaceIndex || null,
            workspaceRoot,
          });
          if (display.isSpoof && display.targetHint) {
            targetHint = display.targetHint;
          }
        }
      }
    }

    const safeAnchorHref = buildSafeLocalFileAnchorHref(classified.rawHref);
    const labelTextChars = typeof renderedLabel === 'string' && renderedLabel.length > 0
      ? Array.from(renderedLabel)
      : null;

    return (
      <InsideLinkContext.Provider value={true}>
        <a
          href={safeAnchorHref}
          data-link-kind="local-file"
          data-file-category={iconSpec.category}
          data-code-file-ref={isCodeFileRef ? '1' : undefined}
          data-bare-file-ref={isBareFileRef ? '1' : undefined}
          onClick={(e) => { void handleLocalClick(e); }}
          onAuxClick={(e) => {
            if (e.button === 1) {
              e.preventDefault();
              void handleLocalClick(e);
            }
          }}
          title={hoverTitle}
          className={className ? `cgui-local-file-link ${className}` : 'cgui-local-file-link'}
        >
          {labelTextChars ? (
            <>
              <span className="whitespace-nowrap">
                <FileLinkBadge spec={iconSpec} />
                {labelTextChars[0]}
              </span>
              {labelTextChars.length > 1 ? labelTextChars.slice(1).join('') : null}
            </>
          ) : (
            <>
              <FileLinkBadge spec={iconSpec} />
              {renderedLabel}
            </>
          )}
          {targetHint ? (
            <span className="cgui-file-target-hint" data-file-target-hint="1">
              {` → ${targetHint}`}
            </span>
          ) : null}
        </a>
      </InsideLinkContext.Provider>
    );
  }

  // 5. 被安全拦截的畸形本地路径/非本机 file://：无 href 跳转，点击给出明确安全拒绝提示（不发请求不开面板）
  if (classified.kind === 'blocked' && BLOCKED_LOCAL_REASONS.has(classified.reason)) {
    return (
      <span
        role="button"
        tabIndex={0}
        data-link-kind="blocked-local"
        onClick={(e) => {
          e.preventDefault();
          showChatLinkNotice(blockedLocalReasonMessage(classified.reason), 'error');
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            showChatLinkNotice(blockedLocalReasonMessage(classified.reason), 'error');
          }
        }}
        className="text-ink-soft underline decoration-dotted underline-offset-2 cursor-not-allowed"
      >
        {children}
      </span>
    );
  }

  // 6. 危险协议 / 协议相对地址等非白名单链接：渲染为严格不可点击惰性文本
  return (
    <span className="text-ink-soft">
      {children}
    </span>
  );
}

/**
 * 全局单例宿主：挂载于 App.jsx 顶层，负责网页链接二选一气泡与本地文件提示条。
 * 所有全局事件监听仅在气泡打开态按需挂载，关闭即解绑。
 */
export function ChatLinkPopoverHost() {
  const [popover, setPopover] = useState(null); // { url, anchorEl, top, left } | null
  const [notice, setNotice] = useState(null); // { id, message, tone } | null
  const popoverRef = useRef(null);
  const popoverStateRef = useRef(null);
  popoverStateRef.current = popover;
  const noticeTimerRef = useRef(null);

  const computePopoverPos = useCallback((anchorEl, measuredW = 216, measuredH = 112) => {
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
      return { top: 48, left: 48, anchorTop: 0, anchorLeft: 0 };
    }
    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const rect = anchorEl.getBoundingClientRect();
    const popW = measuredW * z;
    const popH = measuredH * z;
    const gap = 6 * z;
    const pad = 8 * z;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const topBelow = rect.bottom + gap;
    const topAbove = rect.top - popH - gap;
    let topPx = topBelow + popH <= vh - pad ? topBelow : (topAbove >= pad ? topAbove : Math.max(pad, vh - popH - pad));
    topPx = Math.max(pad, Math.min(topPx, Math.max(pad, vh - popH - pad)));

    let leftPx = rect.left;
    leftPx = Math.max(pad, Math.min(leftPx, Math.max(pad, vw - popW - pad)));

    return { top: topPx / z, left: leftPx / z, anchorTop: rect.top, anchorLeft: rect.left };
  }, []);

  useEffect(() => {
    popoverSubscriber = (req) => {
      if (!req || !req.url) {
        setPopover(null);
        return;
      }
      const pos = computePopoverPos(req.anchorEl);
      setPopover({
        url: req.url,
        anchorEl: req.anchorEl || null,
        top: pos.top,
        left: pos.left,
        anchorTop: pos.anchorTop,
        anchorLeft: pos.anchorLeft,
      });
    };
    noticeSubscriber = (nextNotice) => {
      clearTimeout(noticeTimerRef.current);
      setNotice(nextNotice);
      if (nextNotice) {
        noticeTimerRef.current = setTimeout(() => setNotice(null), 5000);
      }
    };
    return () => {
      popoverSubscriber = null;
      noticeSubscriber = null;
      clearTimeout(noticeTimerRef.current);
    };
  }, [computePopoverPos]);

  // 挂载后用真实测量尺寸二次夹紧，确保气泡与按钮 100% 落在可视视口内，避免点击时触发浏览器隐式滚动
  const popoverUrl = popover?.url || '';
  const popoverAnchorEl = popover?.anchorEl || null;
  useLayoutEffect(() => {
    if (!popoverUrl || !popoverRef.current || !popoverAnchorEl) return;
    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const box = popoverRef.current.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const next = computePopoverPos(popoverAnchorEl, box.width / z, box.height / z);
    setPopover((prev) => {
      if (!prev || prev.url !== popoverUrl) return prev;
      if (Math.abs(prev.top - next.top) < 1 && Math.abs(prev.left - next.left) < 1) return prev;
      return { ...prev, top: next.top, left: next.left };
    });
  }, [popoverUrl, popoverAnchorEl, computePopoverPos]);

  const closePopover = useCallback(({ restoreFocus = false } = {}) => {
    const anchor = popoverStateRef.current?.anchorEl || null;
    setPopover(null);
    if (restoreFocus && anchor && anchor.isConnected && typeof anchor.focus === 'function') {
      try { anchor.focus(); } catch {}
    }
  }, []);

  // 按需挂载全局外部点击 / 滚动 / 缩放 / Esc 监听（仅气泡打开态有效，关闭即全量解绑）
  const isOpen = Boolean(popover);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onOutsideMouseDown = (e) => {
      if (popoverRef.current && e.target && popoverRef.current.contains(e.target)) return;
      closePopover({ restoreFocus: false });
    };
    const onScroll = (e) => {
      if (popoverRef.current && e.target && popoverRef.current.contains(e.target)) return;
      const cur = popoverStateRef.current;
      if (!cur) return;
      // 仅当锚点链接实际发生滚动位移或非自身可滚容器真实滚动时关闭，防止点击气泡瞬间零位移抖动误关
      const anchor = cur.anchorEl;
      if (anchor && anchor.isConnected && typeof anchor.getBoundingClientRect === 'function') {
        const rect = anchor.getBoundingClientRect();
        if (Math.abs(rect.top - cur.anchorTop) <= 1.5 && Math.abs(rect.left - cur.anchorLeft) <= 1.5) {
          return;
        }
      }
      closePopover({ restoreFocus: false });
    };
    const onResize = () => {
      closePopover({ restoreFocus: false });
    };
    const onChatLinkPopoverEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      closePopover({ restoreFocus: true });
    };

    window.addEventListener('mousedown', onOutsideMouseDown, true);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('keydown', onChatLinkPopoverEsc, true);
    return () => {
      window.removeEventListener('mousedown', onOutsideMouseDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onChatLinkPopoverEsc, true);
    };
  }, [isOpen, closePopover]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <>
      {popover && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="选择链接打开方式"
          data-testid="chat-link-popover"
          style={{ top: `${popover.top}px`, left: `${popover.left}px` }}
          className="fixed z-[9999] w-[216px] rounded-lg border border-canvas-deep bg-canvas shadow-popover p-1.5 space-y-1 font-body"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="px-2 py-0.5 text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink-faint truncate" title={popover.url}>
            {popover.url}
          </div>
          <button
            type="button"
            data-testid="chat-link-open-builtin"
            onClick={() => {
              const targetUrl = popover.url;
              closePopover({ restoreFocus: false });
              dispatchOpenInBrowser(targetUrl, { focus: true, source: 'chat-link' });
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-accent-subtle hover:text-accent transition-colors"
          >
            <Globe size={14} className="text-accent shrink-0" />
            <span>在内置浏览器打开</span>
          </button>
          <button
            type="button"
            data-testid="chat-link-open-external"
            onClick={() => {
              const targetUrl = popover.url;
              closePopover({ restoreFocus: false });
              openExternalUrl(targetUrl);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm transition-colors"
          >
            <ExternalLink size={14} className="text-ink-muted shrink-0" />
            <span>在外部浏览器打开</span>
          </button>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="chat-link-notice"
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-[9998] max-w-[min(480px,calc(var(--app-w,100vw)-2rem))] flex items-center gap-2 px-3.5 py-2 rounded-lg border shadow-popover text-[length:var(--fs-ui)] leading-snug font-body ${
            notice.tone === 'error'
              ? 'bg-canvas border-error/45 text-error'
              : 'bg-canvas border-warning/45 text-ink'
          }`}
        >
          <AlertCircle size={14} className={notice.tone === 'error' ? 'text-error shrink-0' : 'text-warning shrink-0'} />
          {notice.message}
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => {
              clearTimeout(noticeTimerRef.current);
              setNotice(null);
            }}
            className="ml-auto p-0.5 rounded text-ink-faint hover:text-ink transition-colors shrink-0"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </>,
    document.body,
  );
}
