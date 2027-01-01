import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Send, Loader2, Square, ChevronDown, X, Paperclip, Shield, ShieldOff, ClipboardList, Check, Pencil, Smartphone, MessagesSquare, Sparkles, ArrowDownToLine, Zap, BellOff, Activity, Target, Clock, CornerLeftUp, FileText, AlertTriangle, GitBranch, FolderOpen } from './Icon.jsx';
import { basenameFromPath } from '../utils/worktreePrefs.js';
import { getLayoutDim, useBoundaryDrag } from '../hooks/useBoundaryDrag.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { canAcceptSuggestionOnTab, canDismissSuggestionOnEsc } from '../utils/composerSuggestion.js';
import { useXsEnabled, useXsInbox } from '../utils/xsession.js';
import { visiblePlanItems } from '../utils/plan.js';
import { fetchWorkspaceTrust, onWorkspaceTrustChange, ensureWorkspaceTrusted } from '../utils/workspaceTrust'; // r249a
import { fetchMcpjsonHint, onMcpjsonChange } from '../utils/mcpjsonApproval.js'; // r249b
import { repairMojibake, insertTextAtCaret } from '../utils/mojibake.js';
import { useStore, PERMISSION_MODES, openPaneSessionKeys, resolvePermissionModeFor, EMPTY_CONTEXT_CHIPS, waitForPendingCanvasRecompose } from '../stores/sessionStore.js';
import { ComposerContextChips } from './ComposerContextChips.jsx';
import { buildContextAwareMessage, guardPlainTextAgainstEnvelope } from '../utils/contextChipEnvelope.js';
import { canSendAnnotatedMessage } from '../utils/contextChips.js';
import { uploadAnnotatedBlob } from '../utils/canvasCompose.js';
import { PermissionPrompt } from './PermissionPrompt.jsx';
import { CuAccessCard } from './CuAccessCard.jsx';
import { XsInbox } from './XsInbox.jsx';
import { TodoPanel } from './TodoPanel.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { GoalBar } from './GoalBar.jsx';
import { SessionMonitorDrawer } from './SessionMonitorDrawer.jsx';
import {
  buildArchivedSessionIdSet,
  countActiveSideBranchesForFamily,
  filterActiveSideBranchesForFamily,
  formatMonitorBadgeCount,
  isBgTaskActive,
  isSideBranchActive,
} from '../utils/sessionMonitorState.js';
import { ImageLightbox } from './ImageLightbox.jsx';
import { AnchoredPopover, ModelSelector } from './SessionSelectors.jsx';
import { ComposerProviderContext } from './SessionProviderSelector.jsx';
import { isAutoContinueItem, isDelivered, firstSteerableIndex, isSteerBarrier, steerBlockReason, blocksHistoryOnArrowUp, HOME_DRAFT_KEY, isLocalOnlyCommand, resolveBusyEnterAction } from '../utils/steerQueue.js';
import { holdReasonText } from '../utils/backgroundDrain.js';
import { QUEUE_NOTICE } from '../utils/nativeQueue.js';
import { ElapsedTime } from './LoadingBits.jsx';
import { resolveSelectorModel } from '../utils/routing.js';
import { attachmentBlockReason, buildAttachmentMessage, pendingAttachment, uploadAttachmentFile, draftAttachmentRestoreNotice } from '../utils/attachments.js';
import { attachmentNoVision } from '../../../server/utils/vision-capability.js';
import { buildSessionComposerPriorityAttrs, buildStatusPillsPriorityAttrs } from '../utils/priorityLayout.js';
import { readOwnEffort } from '../utils/effortCaps.js';
import { resolveEffectiveModelContextFromBinding, resolveSessionProviderBindingForPermKey } from '../utils/sessionProviderModel.js';

const ComposerFileInput = React.memo(function ComposerFileInput({ inputRef, onPickRef }) {
  return (
    <input
      ref={inputRef}
      type="file"
      multiple
      accept="image/*,text/*,application/pdf,.pdf,.txt,.md,.markdown,.csv,.tsv,.log,.json,.jsonl,.js,.jsx,.ts,.tsx,.css,.html,.xml,.yaml,.yml,.toml,.ini,.sh,.py,.sql,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
      onChange={(e) => onPickRef.current?.(e)}
      className="hidden"
    />
  );
});
import { PendingAttachmentList } from './PendingAttachmentList.jsx';
import { listboxKeyAction, listboxOpenIndex } from '../utils/listboxKeyboard.js';
import { filterSlashCommands, slashBlocked, fetchSlashCommands, retryIfStale } from '../utils/slashCommands.js';
import { SlashCommandMenu } from './SlashCommandMenu.jsx';
import { useAtRef } from '../hooks/useAtRef.js';
import { AtRefPanel } from './AtRefPanel.jsx';
import { readInputHistory, saveInputHistoryEntry } from '../utils/inputHistory.js';
import {
  isThirdPartyProvider, officialAutoKey, thirdPartyAutoKey, autoUnavailableKeyFor, THIRD_PARTY_AUTO_DESC, auditModelLineText,
} from '../utils/autoAudit.js';
import { measureCaretLines, caretLineAllowsHistory } from '../utils/caretLines.js';

// Permission mode metadata — mirrors `claude --permission-mode <choice>`。
// P2.1:文案对齐官方六档语义(RESEARCH-mode-semantics §④b);bypass 中文名保持「放任」。
export const MODE_META = {
  default:           { label: '逐步确认', desc: '每次编辑 / 命令 / 网络请求前都询问；只读操作直接执行', icon: Shield,        tone: 'text-ink-muted' },
  acceptEdits:       { label: '接受编辑', desc: '文件编辑、读取，以及工作区内的 mkdir / touch / cp / mv / 写入重定向直接执行；删除与其他命令、网络请求、工作区外路径、未勾选自动执行的 MCP 逐次询问', icon: Check,         tone: 'text-amber-600' },
  plan:              { label: '规划', desc: '只读研究并给出方案，批准前不改任何文件；批准计划后自动切到执行档', icon: ClipboardList, tone: 'text-blue-600' },
  auto:              { label: '自动', desc: '由后台安全分类器逐动作审查，通过即执行、有风险才询问；少弹窗但非零风险', icon: Zap,           tone: 'text-emerald-600' },
  dontAsk:           { label: '不打扰', desc: '只读操作与已勾选自动执行的 MCP 直接执行；其余操作（含 AI 的提问）一律拒绝且不弹窗。适合让它自己跑完不被打断', icon: BellOff,       tone: 'text-violet-600' },
  bypassPermissions: { label: '放任', desc: '跳过权限确认卡，工具直接执行；设置里写了询问规则的仍会询问，AI 的提问卡（AskUserQuestion）仍会弹出（危险，仅建议在隔离环境使用）', icon: ShieldOff,     tone: 'text-red-500' },
};

// ── auto 档可用性(T3 两层门控) ──────────────────────────────────
// 静态过滤:仅官方 Anthropic provider 显示「自动」(第三方中转不支持 SDK auto 分类器);
// 运行时失败(账户/模型/CLI 版本不够)由发送错误链路调用 markAutoUnavailable 记本地标记
// (provider+model 键,换 provider/模型自动重试),此后该组合下隐藏。
// r151a:第三方 provider 也可开「自动」档(总开关 thirdPartyAuto,默认关)。判据与键的写法在 utils/autoAudit.js。
const AUTO_UNAVAILABLE_KEY = 'cgui-auto-unavailable';
const readAutoUnavailable = () => {
  try { return JSON.parse(localStorage.getItem(AUTO_UNAVAILABLE_KEY) || '{}') || {}; } catch { return {}; }
};
export function isAutoUnavailable(hint, model) {
  return !!readAutoUnavailable()[officialAutoKey(hint, model)];
}
// 按当前 provider(官方 / 第三方)记"该 provider|模型 不可用"。state = useStore.getState()。
export function markAutoUnavailable(state, model) {
  try {
    const map = readAutoUnavailable();
    map[autoUnavailableKeyFor(state.autoAuditStatus, state.currentProvider?.providerHint, model)] = true;
    localStorage.setItem(AUTO_UNAVAILABLE_KEY, JSON.stringify(map));
  } catch {}
  window.dispatchEvent(new CustomEvent('cgui:auto-availability'));
}
// 当前可见的权限档列表(desktop 模式按钮与手机模式分页共用同一份门控)。
// 官方:与改动前相同(未被记不可用就显示);第三方:总开关开 且 该 provider|模型 未被记不可用 才显示。
export function useVisiblePermissionModes(permKey = null) {
  const providerHint = useStore((s) => s.currentProvider?.providerHint || 'anthropic');
  const model = useStore((s) => (permKey && s.modelBySession[permKey]) || s.currentModel || '');
  const auditStatus = useStore((s) => s.autoAuditStatus);
  const [, setBump] = useState(0);
  useEffect(() => {
    const f = () => setBump((n) => n + 1);
    window.addEventListener('cgui:auto-availability', f);
    return () => window.removeEventListener('cgui:auto-availability', f);
  }, []);
  const thirdParty = isThirdPartyProvider(auditStatus, providerHint);
  return PERMISSION_MODES.filter((m) => {
    if (m !== 'auto') return true;
    if (!thirdParty) return !isAutoUnavailable(providerHint, model);
    return auditStatus?.enabled === true && !readAutoUnavailable()[thirdPartyAutoKey(auditStatus?.providerId, model)];
  });
}

// 修正批#1b 模式按钮:composer 工具行最左(桌面+手机同入口),弹层上弹。
// r251:桌面端其右侧紧跟思考强度(EffortSelector),手机端工具行只放权限模式。
// 文案自适应:有空间显示档位名,容器变窄自动只留图标(container query,
// .cgui-composer-tools / .cgui-perm-label / .cgui-effort-label 见 index.css)——桌面窄分屏与手机同一套逻辑。
export function PermissionModeSelector({ permKey, tourAnchor = false, drop = 'up' }) {
  const effectiveKey = permKey || HOME_DRAFT_KEY;
  // Read THIS session's mode (keyed); drafts fall back to defaultPermissionMode,
  // existing real sessions without an explicit entry always fall back to 'default'.
  const permissionMode = useStore((s) => resolvePermissionModeFor(s.permissionModeBySession, s.defaultPermissionMode, effectiveKey));
  const setPermissionMode = useStore((s) => s.setPermissionMode);
  const visibleModes = useVisiblePermissionModes(effectiveKey);
  // r151a:第三方下「自动」档换专用说明,并在其下显示审核模型(官方不变)。
  const auditStatus = useStore((s) => s.autoAuditStatus);
  const selectorHint = useStore((s) => s.currentProvider?.providerHint || 'anthropic');
  const thirdPartyView = isThirdPartyProvider(auditStatus, selectorHint);
  const descOf = (m) => (m === 'auto' && thirdPartyView ? THIRD_PARTY_AUTO_DESC : (MODE_META[m] || MODE_META.default).desc);
  // r49b①:切档被 CLI 拒绝时,档位已回滚,这里把原因说出来(6s 自清,形态同思考力度回落 toast)。
  const modeNotice = useStore((s) => s.permissionModeNotice);
  const myNotice = modeNotice && (modeNotice.key === permKey || modeNotice.key === effectiveKey) ? modeNotice : null;
  useEffect(() => {
    if (!myNotice) return;
    const id = setTimeout(() => useStore.getState().clearPermissionModeNotice(), 6000);
    return () => clearTimeout(id);
  }, [myNotice]);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);
  const optionRefs = useRef([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const current = MODE_META[permissionMode] || MODE_META.default;
  const Icon = current.icon;
  const focusOption = (index) => {
    if (index < 0) return;
    setActiveIndex(index);
    requestAnimationFrame(() => optionRefs.current[index]?.focus());
  };
  const openListbox = (key = '') => {
    const index = listboxOpenIndex(visibleModes.indexOf(permissionMode), visibleModes.length, key);
    setOpen(true);
    focusOption(index);
  };
  const closeListbox = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const selectIndex = (index) => {
    const mode = visibleModes[index];
    if (!mode) return;
    // plan 与 agent 不再互斥:内置 agent 的 tools 已含 ExitPlanMode,
    // agent 主控本体在 plan 模式下能正常出计划卡片(headless 实证)。
    setPermissionMode(mode, effectiveKey);
    closeListbox(true);
  };
  const onListboxKeyDown = (event) => {
    const action = listboxKeyAction(event.key, activeIndex, visibleModes.length);
    if (!action.handled) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.close) closeListbox(true);
    else if (action.select) selectIndex(action.nextIndex);
    else focusOption(action.nextIndex);
  };

  return (
    <div ref={wrapRef} className="relative min-w-0" data-cgui="mode-selector" data-tour={tourAnchor ? 'mode-selector' : undefined}>
      <button ref={triggerRef}
        onClick={() => (open ? closeListbox() : openListbox())}
        onKeyDown={(event) => {
          if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            openListbox(event.key);
          }
        }}
        data-testid="permission-mode-selector"
        aria-haspopup="listbox" aria-expanded={open}
        className="flex items-center gap-1 md:h-7 px-2 max-md:py-1 rounded-control cg-hover transition-colors min-w-0 max-w-full overflow-hidden"
        title={`权限模式: ${current.label} — ${descOf(permissionMode)}`}>
        <Icon size={14} className={`${current.tone} shrink-0`} />
        <span className={`ctrl-label cgui-perm-label text-[length:var(--fs-ui)] leading-[1.2] font-body whitespace-nowrap min-w-0 truncate ${current.tone}`}>{current.label}</span>
        <ChevronDown size={14} className="ctrl-caret text-ink-faint shrink-0" />
      </button>
      {myNotice && (
        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1 z-[120] px-2.5 py-1 rounded-md bg-ink/90 text-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body max-w-[18rem] shadow-popover pointer-events-none">
          档位未切换:{myNotice.text}
        </div>
      )}
      <AnchoredPopover anchorRef={wrapRef} open={open}
        onRequestClose={(reason) => closeListbox(reason === 'escape')} drop={drop}
        className="w-64 max-w-[calc(var(--app-w,100%)-1.5rem)] py-1 max-h-[calc(var(--app-h,100%)-6rem)] overflow-y-auto">
        <div className="px-3 py-1.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body">权限模式 (--permission-mode)</div>
        <div role="listbox" aria-label="权限模式" onKeyDown={onListboxKeyDown}>
          {visibleModes.map((m, index) => {
            const meta = MODE_META[m];
            const MIcon = meta.icon;
            return (
              <button key={m}
                ref={(node) => { optionRefs.current[index] = node; }}
                role="option"
                data-mode={m}
                aria-selected={permissionMode === m}
                tabIndex={activeIndex === index ? 0 : -1}
                onFocus={() => setActiveIndex(index)}
                onClick={() => selectIndex(index)}
                className={`w-full text-left px-3 py-2 flex items-start gap-2 ${permissionMode === m ? 'bg-accent/12' : ''} cg-hover`}>
                <MIcon size={14} className={`${meta.tone} mt-0.5 shrink-0`} />
                <div className="flex-1 min-w-0">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">{meta.label}</div>
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">{descOf(m)}</div>
                  {m === 'auto' && thirdPartyView && (
                    <div data-testid="auto-audit-model" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-0.5">{auditModelLineText(auditStatus)}</div>
                  )}
                </div>
                {permissionMode === m && <div className="w-1.5 h-1.5 rounded-full bg-accent mt-1.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </AnchoredPopover>
    </div>
  );
}

// 修正批#1b:composer ⋮ 菜单已删除(用户终稿布局)。远程控制迁顶栏
// (RemoteControlButton,手机走 MobileMenu 同一行);「转后台」并入流式时的
// 输入行独立按钮(全平台,原仅手机兜底的那颗)。单一入口,无功能丢失。

export const EFFORT_LEVELS = [
  { id: '',       label: '默认', desc: '让 CLI 自己决定' },
  { id: 'low',    label: '低',   desc: '快速、便宜' },
  { id: 'medium', label: '中',   desc: '平衡' },
  { id: 'high',   label: '高',   desc: '深思' },
  { id: 'xhigh',  label: '极高', desc: '复杂推理' },
  { id: 'max',    label: '极限', desc: '最大努力' },
];

// r325 模块 10: 独立 EffortSelector 已合并入 SessionSelectors.jsx 的复合 ModelSelector。

// #12:任务清单转圈的"仍在工作"判定用的终态集(与监控页 AgentMonitorPanel 口径一致)。
const TODO_AGENT_TERMINAL = ['done', 'error', 'stopped'];
const TODO_BG_TERMINAL = ['done', 'failed', 'killed', 'stopped', 'error'];

// 并入条目(⚡、Cmd/Ctrl+Enter 交给命令行后的 steering)的统一说法 —— 队列条上的状态行与「⚡ 并入」的 hover 共用(r116 起)。
// 读到的时点由模型的下一个工具调用决定,不是"点了多久"(实测 3.3~148 秒),所以只能如实说"等它读到",不能承诺秒数。
// r223:这条消息已归命令行;这一轮结束前没读到的,命令行在这一轮结束后接着单独处理(排在普通排队消息之前),页面不再改动它。
const STEER_WAIT_NOTE = '已送进当前回合，模型在下一个工具调用处读到它（通常几秒，也可能几分钟）。这一轮结束前没读到的，命令行会在这一轮结束后接着单独处理它，排在普通排队消息之前。';

// r116:「⚡ 并入」为灰时 hover 必须说清是【哪一条】把它挡住了。原来只按 canSteer 分句:
// 队首被 accepted/needs-review 条目挡住时按钮是灰的,文案却写着"把队列里的下一条消息
// 并入当前回合"——按钮和文案互相打脸(用户实报"并入按钮有时候点不了"就得自己猜)。
function steerBlockTitle(canSteer, queueItems) {
  if (!canSteer) return '当前没有可并入的回合（回合正在建立或已结束）。消息留在队列中，回合结束后自动发出。';
  const reason = steerBlockReason(queueItems);
  // 能点:原来说明照旧(只是"下一个工具结果处"改口径为"下一个工具调用处",与队列条状态行同词)。
  if (!reason) return '把队列里的下一条消息并入当前回合：不打断生成，模型在下一个工具调用处读到它并调整后续动作。并入后不可撤回。';
  switch (reason) {
    // r223(接口 3.9.3):已交给命令行的队首。steering 沿用改动前「已并入、等待模型读到」那一句。
    case 'steering': return `队列最前面的消息${STEER_WAIT_NOTE}`;
    case 'sending': return '队列最前面的消息正在交给命令行，完成后才能并入。';
    case 'withdrawing': return '队列最前面的消息正在取回，完成后才能并入。';
    case 'reconcile': return '队列最前面的消息正在核对是否已经发出，核对完成后才能并入。';
    case 'review': return '队列最前面有一条并入结果无法确认的消息：先「取回为新消息」「保留不发」或删除它，后面的消息才能并入。';
    case 'claiming': return '队列最前面有一条消息正在安全取回，完成后才能并入下一条。';
    case 'bg-sending': return '队列最前面的消息正在自动发出，发出之前不能并入下一条。'; // r196
    case 'auto-continue': return '队列最前面是一条自动续跑消息，需等当前回合结束后自动发出，不能并入当前回合。';
    case 'hidden': return '队列最前面还有一条系统消息（如计划续跑）尚未处理，处理完成后才能并入。';
    default: return '队列最前面没有可并入的消息。消息留在队列中，回合结束后自动发出。';
  }
}

// r223(接口 3.9.3):已交给命令行、正等模型读到的并入条目(mode:'now' 已被收下)。与改动前的「已并入」一样不计入条数。
const isSteeringItem = (q) => isDelivered(q) && q.delivery.state === 'steering';
// 排队栏栏头的悬停说明(接口 3.9.3)。
const QUEUE_BAR_NOTE = '排着的消息在当前回复结束后合成一条发给模型，模型回复一次（与终端里的 Claude Code 相同）；斜杠命令单独发出。';
// 已交付条目的状态行(接口 3.9.3);queued 与 steering 不在这里(queued 没有状态行,steering 带秒表单独画)。
function deliveryStatusText(q, busyBy) {
  switch (q.delivery.state) {
    case 'sending': return '正在交给命令行…';
    case 'withdrawing': return '正在取回…';
    case 'reconcile': return busyBy === 'cli' ? '命令行仍在处理这个会话，处理完后再核对这条消息。' : '正在核对是否已经发出…';
    default: return null;
  }
}

// r148 P6:记忆化。会话组件在流式期间每帧都重渲染;输入框自己的属性没变时不必跟着重跑
// (它有一千行、十几个 store 选择器,流式时在同一格打字发涩的来源之一)。
// 前提是传进来的回调引用稳定 —— 见 App.jsx 里 <ChatInput> 上方的 useCallback。
// 比较规则:逐个属性按引用比;todos / plans 例外,按内容比 —— 它们是从流式缓冲派生出来的纯数据,
// 流式期间每帧都是"内容一样的新对象"(实测:纯文字流式时 plans 每帧换一个新的空数组),按引用比等于每帧都变。
const sameContent = (a, b) => {
  try { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); } catch { return false; }
};
function chatInputPropsEqual(prev, next) {
  for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (prev[key] === next[key]) continue;
    if ((key === 'todos' || key === 'plans') && sameContent(prev[key], next[key])) continue;
    return false;
  }
  return true;
}
const NO_ATTACHMENTS = Object.freeze([]);

export const ChatInput = React.memo(function ChatInput({ onSend, onBeforeSend = null, onStop, onStopBackground, onAccelerate, canSteer = false, onBackground, suggestion = null, onDismissSuggestion, disabled, isStreaming, stopping = false, backgroundWorking = false, queueLength = 0, queueItems = [], onRemoveFromQueue, onEditFromQueue, paneId = null, claimDraft = null, onRefreshQueueEvidence, todos = null, plan = '', plans = null, goal = null, permKey = null, sessionId = null, tabIndex = null, onBtwOpen, btwUnread = 0, onAutoContinue = null, coveredBySubagent = false, cwd = '', gitBranch = '', isWorktreeSession = false, ephemeralDraft = false, onEphemeralDirtyChange = null, onComposerDirtyChange = null }) {
  const [text, setText] = useState('');
  // 编辑重发态(#4):点击「重新编辑并发送」后进入。此时历史消息尚未被破坏,
  // 按 Esc 可整条取消(清空输入+通知上层撤销待回滚),给用户反悔余地。
  const [editingResend, setEditingResend] = useState(false);
  const [historyCursor, setHistoryCursor] = useState(-1);
  const [showCommands, setShowCommands] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [commands, setCommands] = useState([]);
  const [provider, setProvider] = useState('Anthropic');
  const [isAnthropic, setIsAnthropic] = useState(true);
  const composerProviderCtx = useMemo(() => ({ isStreaming: Boolean(isStreaming) }), [isStreaming]);
  // Pending attachments: { kind, path, preview?, name, bytes, status, id, file? }
  // r247:附件按会话键存在状态库(draftAttachments),切会话、分屏换会话、刷新后随文字草稿恢复,分屏各格按各自的键取;
  // 「取回编辑」期间显示与编辑的是取回条目自己的附件(claimAttachments),不碰会话键下的那份。
  const attKey = permKey || 'global';
  const claimMode = !!claimDraft?.sendable;
  const [claimAttachments, setClaimAttachments] = useState(NO_ATTACHMENTS);
  const keyedAttachments = useStore((s) => s.draftAttachments?.[attKey]);
  const attachments = claimMode ? claimAttachments : (keyedAttachments || NO_ATTACHMENTS);
  const keyedContextChips = useStore((s) => s.draftContextChips?.[attKey]);
  const draftContextChips = claimMode ? EMPTY_CONTEXT_CHIPS : (keyedContextChips || EMPTY_CONTEXT_CHIPS);
  const [sendingContext, setSendingContext] = useState(false);
  const sendingContextRef = useRef(false);
  const attachmentTargetRef = useRef(null);
  attachmentTargetRef.current = { claim: claimMode, key: attKey };
  // 写附件。target 缺省为本窗格此刻显示的会话;上传完成 / 失败按上传开始时记下的 target 写回(见 uploadAttachment)。
  const setAttachments = (updater, target = attachmentTargetRef.current) => {
    if (target.claim) setClaimAttachments(updater);
    else useStore.getState().setDraftAttachments(target.key, updater);
  };
  const [attachmentError, setAttachmentError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [zoomImage, setZoomImage] = useState(null); // #7 单击放大的图片附件
  // Layout C / r349 M3 输入框上方状态胶囊条：
  // · 非阻断研发抽屉（会话监控 / 目标 / 待办 / 计划 / 排队）默认收起，点击对应胶囊互斥向上展开，保持输入区零位移；
  // · 阻断审批(PermissionPrompt)与跨会话(XsInbox)有待处理时默认展开，新增条目自动展开防遗漏。
  const [monitorOpen, setMonitorOpen] = useState(false);
  const monitorGroupsBySessionRef = useRef(new Map());
  const [permFolded, setPermFolded] = useState(false);
  const [xsFolded, setXsFolded] = useState(false);
  const [goalFolded, setGoalFolded] = useState(true);
  const [todoFolded, setTodoFolded] = useState(true);
  const [queueFolded, setQueueFolded] = useState(true);
  const [userTaHeight, setUserTaHeight] = useState(() => getLayoutDim('compTaH', null));
  const chatMode = useStore((s) => s.chatMode);
  const busySendMode = useStore((s) => s.busySendMode || 'queue');
  const [narrowComposer, setNarrowComposer] = useState(false);
  const composerColRef = useRef(null);
  const drawerStackRef = useRef(null);
  const pillsRef = useRef(null);
  const sessionToolsRef = useRef(null);
  const sessionPrioCollapsedRef = useRef(null);
  const pillsPrioCollapsedRef = useRef(null);
  const [composerToolsWidth, setComposerToolsWidth] = useState(0);
  const [pillsWidth, setPillsWidth] = useState(0);
  const prioModel = useStore((s) => resolveSelectorModel(s, permKey) || '');
  const prioEffort = useStore((s) => readOwnEffort(s.effortBySession, permKey, s.effort) || '');
  const prioPerm = useStore((s) => resolvePermissionModeFor(s.permissionModeBySession, s.defaultPermissionMode, permKey) || 'default');
  const prioProviderBinding = useStore((s) => resolveSessionProviderBindingForPermKey(s, permKey));
  const prioProviderCatalogRaw = useStore((s) => s.providerCatalogRaw);
  const prioProviderModelSelections = useStore((s) => s.providerModelSelections);
  const prioGlobalAvailableModels = useStore((s) => s.availableModels);
  const prioGlobalCurrentProvider = useStore((s) => s.currentProvider);
  const prioGlobalProviderName = useStore((s) => s.providerName || '');
  const prioGlobalCurrentModel = useStore((s) => s.currentModel);
  const prioProviderCtx = useMemo(() => resolveEffectiveModelContextFromBinding({
    bindingState: prioProviderBinding,
    providerCatalogRaw: prioProviderCatalogRaw,
    providerModelSelections: prioProviderModelSelections,
    globalAvailableModels: prioGlobalAvailableModels,
    globalCurrentProvider: prioGlobalCurrentProvider,
    globalProviderName: prioGlobalProviderName,
    globalCurrentModel: prioGlobalCurrentModel,
  }), [
    prioProviderBinding,
    prioProviderCatalogRaw,
    prioProviderModelSelections,
    prioGlobalAvailableModels,
    prioGlobalCurrentProvider,
    prioGlobalProviderName,
    prioGlobalCurrentModel,
  ]);
  // r361a: 窄窗格与桌面小分屏（<=540px）经单帧 rAF 合批 ResizeObserver 切换属性收起底栏按钮文字，避免 container-type 劫持内部浮层。
  // r387: 拖动面板边界时窗格宽度逐帧变化，RO 回调与 rAF 在 data-cgui-resizing 期间早退暂停读取 clientWidth，松手由 cgui:resize-end 单次同步。
  useEffect(() => {
    const el = composerColRef.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    let rafId = 0;
    const isResizing = () => document.documentElement?.hasAttribute('data-cgui-resizing');
    const measure = () => {
      rafId = 0;
      if (isResizing()) return;
      const w = el.clientWidth;
      if (w > 0) {
        setNarrowComposer((prev) => {
          const next = w <= 540;
          return prev === next ? prev : next;
        });
      }
      const tw = sessionToolsRef.current?.clientWidth || w;
      if (tw > 0) setComposerToolsWidth((prev) => (Math.abs(prev - tw) < 1 ? prev : tw));
      const pw = pillsRef.current?.clientWidth || w;
      if (pw > 0) setPillsWidth((prev) => (Math.abs(prev - pw) < 1 ? prev : pw));
    };
    measure();
    const ro = new ResizeObserver(() => {
      if (isResizing()) return;
      if (!rafId) rafId = requestAnimationFrame(measure);
    });
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);
  const xsEnabled = useXsEnabled();
  const xsItems = useXsInbox(sessionId);
  const xsCount = xsEnabled && sessionId ? xsItems.length : 0;
  const pendingPermCount = useStore((s) => (
    sessionId ? (s.pendingPermissions || []).filter((p) => p?.sessionId === sessionId).length : 0
  ));
  const liveBgIdsArr = useStore((s) => {
    const sidLow = sessionId ? String(sessionId).toLowerCase() : '';
    const map = s.liveBgTaskIdsBySession;
    return sidLow && map && Object.prototype.hasOwnProperty.call(map, sidLow) ? map[sidLow] : null;
  });
  const liveBgIdsSet = useMemo(() => (Array.isArray(liveBgIdsArr) && liveBgIdsArr.length > 0 ? new Set(liveBgIdsArr) : null), [liveBgIdsArr]);
  const sessionActiveAgentsCount = useStore((s) => {
    if (!sessionId) return 0;
    return Object.values(s.activeAgents || {}).filter((a) => (
      a && !a.hydrated && a.sessionId === sessionId
      && !['done', 'stopped', 'error'].includes(a.status)
    )).length;
  });
  const sessionActiveBgCount = useStore((s) => {
    if (!sessionId) return 0;
    const sidLow = String(sessionId).toLowerCase();
    const map = s.liveBgTaskIdsBySession;
    const rawIds = sidLow && map && Object.prototype.hasOwnProperty.call(map, sidLow) ? map[sidLow] : null;
    const idSet = Array.isArray(rawIds) && rawIds.length > 0 ? new Set(rawIds) : null;
    return Object.values(s.bgTasks || {}).filter((t) => Boolean(t?.sessionId) && isBgTaskActive(t, idSet, sessionId)).length;
  });
  const sessionSideBranchCount = useStore((s) => {
    if (!sessionId) return 0;
    const archivedIds = buildArchivedSessionIdSet({
      sessions: s.sessions,
      sessionsByProject: s.sessionsByProject,
      paneSessions: s.paneSessions,
      selectedSession: s.selectedSession,
    });
    return countActiveSideBranchesForFamily(s.sideBranchesById, sessionId, archivedIds);
  });
  const sessionActiveSideBranchCount = useStore((s) => {
    if (!sessionId) return 0;
    const archivedIds = buildArchivedSessionIdSet({
      sessions: s.sessions,
      sessionsByProject: s.sessionsByProject,
      paneSessions: s.paneSessions,
      selectedSession: s.selectedSession,
    });
    const family = filterActiveSideBranchesForFamily(s.sideBranchesById, sessionId, archivedIds);
    return family.filter((b) => isSideBranchActive({
      sessionId: b.sessionId,
      runningSessionIds: s.runningSessionIds,
      backgroundSessions: s.backgroundSessions,
      pendingPermissions: s.pendingPermissions,
    })).length;
  });
  const monitorActiveTotal = sessionActiveAgentsCount + sessionActiveBgCount + sessionActiveSideBranchCount;
  const monitorBadgeText = formatMonitorBadgeCount(monitorActiveTotal);
  const prevPermCountRef = useRef(pendingPermCount);
  useEffect(() => {
    if (pendingPermCount > prevPermCountRef.current) setPermFolded(false);
    if (pendingPermCount === 0) setPermFolded(false);
    prevPermCountRef.current = pendingPermCount;
  }, [pendingPermCount]);
  const prevXsCountRef = useRef(xsCount);
  useEffect(() => {
    if (xsCount > prevXsCountRef.current) setXsFolded(false);
    if (xsCount === 0) setXsFolded(false);
    prevXsCountRef.current = xsCount;
  }, [xsCount]);
  useEffect(() => {
    setMonitorOpen(false);
    setPermFolded(false);
    setXsFolded(false);
    setGoalFolded(true);
    setTodoFolded(true);
    setQueueFolded(true);
  }, [permKey]);
  const visiblePlanCount = visiblePlanItems(plans, plan).length;
  const todoTotal = Array.isArray(todos) ? todos.length : 0;
  const todoDone = todoTotal > 0 ? todos.filter((t) => t.status === 'completed').length : 0;
  const visibleQueueCount = queueItems.filter((q) => !q.hidden && !isSteeringItem(q)).length;
  const isActiveGoal = Boolean(goal && !goal.met);

  // r349 M3: 监听一键重置列宽，同步恢复默认输入框高度
  useEffect(() => {
    const onResetDims = () => {
      setUserTaHeight(null);
      document.documentElement?.style?.removeProperty('--cgui-dim-comp-ta-h');
    };
    window.addEventListener('cgui:layout-dims-reset', onResetDims);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetDims);
  }, []);

  // r349 M3: 顶缘 6px 调高柄（38–220px，向上拖动 scaleY=-1 增高，双击复位默认自适应高度）
  const { handleProps: taResizerProps } = useBoundaryDrag({
    axis: 'y',
    dimKeyY: 'compTaH',
    cssVarY: '--cgui-dim-comp-ta-h',
    minY: 38,
    maxY: 220,
    defaultValueY: 46,
    scaleY: -1,
    cursor: 'ns-resize',
    getStartValueY: () => {
      if (Number.isFinite(userTaHeight)) return userTaHeight;
      const cur = textareaRef.current?.offsetHeight || 46;
      return Math.max(38, Math.min(220, Math.round(cur)));
    },
    onChange: (_x, nextH) => {
      if (textareaRef.current && Number.isFinite(nextH)) {
        textareaRef.current.style.height = `${nextH}px`;
      }
    },
    onCommit: (_x, nextH) => {
      if (Number.isFinite(nextH)) setUserTaHeight(nextH);
    },
    onReset: () => {
      setUserTaHeight(null);
      document.documentElement?.style?.removeProperty('--cgui-dim-comp-ta-h');
    },
  });
  const sessions = useStore((s) => s.sessions);
  // @ 引用面板的上下文:优先本窗格会话,回落全局选中项目(per-pane 不串扰)。
  // 两个选择器各自只返回字符串(不返回对象),避免 zustand 新引用重渲。
  const atCwd = useStore((s) => (((s.paneSessions || []).find((x) => x?.sessionId && x.sessionId === sessionId) || s.selectedSession)?.projectPath || s.selectedProject?.path || ''));
  // r249a:未信任工作区里的已有会话:输入框上方一行提示 +「信任此工作区」按钮,信任后提示消失。
  const [wsUntrusted, setWsUntrusted] = useState(false);
  useEffect(() => {
    let alive = true;
    const check = () => {
      if (!sessionId || !atCwd) { setWsUntrusted(false); return; }
      fetchWorkspaceTrust(atCwd).then((info) => { if (alive) setWsUntrusted(!!info && !info.trusted); });
    };
    check();
    const off = onWorkspaceTrustChange(check);
    return () => { alive = false; off(); };
  }, [sessionId, atCwd]);
  // r249b:工作区 .mcp.json 有未批准或解析不了的服务器:输入框上方一行提示。按本窗格会话的工作区读(分屏各格各读各的);
  // 信任状态变了、面板里批准 / 拒绝 / 撤销之后重读。只采纳最后一次读取,工作区未信任时服务端不给名单、不出这一行。
  const [mcpjsonHint, setMcpjsonHint] = useState('');
  useEffect(() => {
    let alive = true;
    let seq = 0;
    const check = () => {
      const mine = ++seq;
      if (!sessionId || !atCwd) { setMcpjsonHint(''); return; }
      fetchMcpjsonHint(atCwd).then((t) => { if (alive && mine === seq) setMcpjsonHint(t); });
    };
    check();
    const offTrust = onWorkspaceTrustChange(check);
    const offMcp = onMcpjsonChange(check);
    return () => { alive = false; offTrust(); offMcp(); };
  }, [sessionId, atCwd]);
  // r249a:发送因未信任被拒、用户在框里点了「取消」:原文放回这个会话的输入框(输入框已有内容时不覆盖)。
  useEffect(() => {
    const f = (e) => {
      const d = e?.detail || {};
      if ((d.sessionId || null) !== (sessionId || null)) return;
      setText((t) => (t && t.trim() ? t : String(d.text || '')));
    };
    window.addEventListener('cgui:restore-input', f);
    return () => window.removeEventListener('cgui:restore-input', f);
  }, [sessionId]);
  const atProjectHash = useStore((s) => (((s.paneSessions || []).find((x) => x?.sessionId && x.sessionId === sessionId) || s.selectedSession)?.projectHash || s.selectedProject?.hash || ''));
  // P2.4:data-tour 锚点只挂在【活跃窗格】—— composer per-pane 渲染后锚点会出现多份,
  // GuideTour querySelector 取首个可能圈错窗格;cgui:open-provider 也按此门控单实例响应。
  // r388: 聚焦态不再作为整块输入区的 store 订阅（切换聚焦不重渲两格输入区）：
  // 事件处理现查 store；导览锚点 data-tour 由下方订阅 effect 原地维护。
  const isPaneActiveNow = () => {
    const s = useStore.getState();
    return (s.paneCount || 1) === 1 || (s.activeTabIndex || 0) === (tabIndex ?? 0);
  };
  // 渲染期快照值（不订阅 store）：切换聚焦时由下方订阅 effect 原地更新 data-tour 锚点，不重渲整块输入区。
  const paneIsActive = isPaneActiveNow();
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const attachBtnRef = useRef(null);
  const asideBtnRef = useRef(null);

  // r388: 导览锚点 data-tour 只挂当前聚焦窗格（GuideTour querySelector 取首个）；
  // 由 store 订阅原地维护属性，切换聚焦不再重渲整块输入区。
  useEffect(() => {
    const col = composerColRef.current;
    const modelEl = col?.querySelector('[data-cgui="model-selector"]') || null;
    const modeEl = col?.querySelector('[data-cgui="mode-selector"]') || null;
    const setAttr = (el, name, active) => {
      if (!el) return;
      if (active) el.setAttribute('data-tour', name);
      else el.removeAttribute('data-tour');
    };
    const applyTourAnchors = (active) => {
      setAttr(col, 'section-composer', active);
      setAttr(textareaRef.current, 'composer', active);
      setAttr(attachBtnRef.current, 'attach', active);
      setAttr(asideBtnRef.current, 'aside', active);
      setAttr(modelEl?.isConnected ? modelEl : col?.querySelector('[data-cgui="model-selector"]'), 'model-selector', active);
      setAttr(modeEl?.isConnected ? modeEl : col?.querySelector('[data-cgui="mode-selector"]'), 'mode-selector', active);
    };
    const readActive = (s) => (s.paneCount || 1) === 1 || (s.activeTabIndex || 0) === (tabIndex ?? 0);
    let prev = readActive(useStore.getState());
    applyTourAnchors(prev);
    return useStore.subscribe((s) => {
      const active = readActive(s);
      if (active === prev) return;
      prev = active;
      applyTourAnchors(active);
    });
  }, [tabIndex]);

  // r349 M3: Cmd/Ctrl+4 路由开关当前焦点窗格的向上会话监控抽屉
  useEffect(() => {
    const onToggleMonitor = (e) => {
      const targetTab = e?.detail?.tabIndex;
      if (targetTab !== undefined && targetTab !== null) {
        if (targetTab !== (tabIndex ?? 0)) return;
      } else if (!isPaneActiveNow()) {
        return;
      }
      setMonitorOpen((v) => !v);
    };
    window.addEventListener('cgui:toggle-session-monitor', onToggleMonitor);
    return () => window.removeEventListener('cgui:toggle-session-monitor', onToggleMonitor);
  }, [tabIndex]);

  // r349 M3: 会话监控向上抽屉打开时 Esc 单层退场（先过 IME 与高层弹窗/确认框/弹层/居中设置让行）
  useEffect(() => {
    if (!monitorOpen) return undefined;
    const onDrawerEsc = (e) => {
      if (e.key !== 'Escape' || e.repeat || isImeKeydown(e)) return;
      if (!isPaneActiveNow()) return;
      if (document.querySelector('[data-cgui-settings-modal="1"], [data-cgui-confirm], [data-cgui-submodal="1"], [data-cgui-popover-open="1"], [data-cgui-modelpick], [data-cgui-skin-dialog]')) return;
      e.stopPropagation();
      setMonitorOpen(false);
    };
    document.addEventListener('keydown', onDrawerEsc, true);
    return () => document.removeEventListener('keydown', onDrawerEsc, true);
  }, [monitorOpen, tabIndex]);
  // @ 引用选择器(Tutti 式上下文引用):光标前出现 `@xxx` 时弹出,文件 tab 插入
  // `@相对路径`(CLI 原生 @ 语法读文件),会话 tab 把该会话导出为精简 md 后插入 `@绝对路径`。
  // 状态机在 hooks/useAtRef.js,与首页输入框共用。
  const at = useAtRef({
    cwd: atCwd,
    projectHash: atProjectHash,
    sessions,
    excludeSessionId: sessionId,
    text,
    setText,
    inputRef: textareaRef,
  });
  const draftBeforeHistoryRef = useRef('');
  const navigatingHistoryRef = useRef(false);
  // 短交互定时器(高亮环褪去/延迟 focus/光标归位)统一登记,卸载 cleanup 全清。
  const timersRef = useRef(new Set());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const t of timersRef.current) clearTimeout(t);
      timersRef.current.clear();
    };
  }, []);
  const later = (fn, ms) => {
    const t = setTimeout(() => { timersRef.current.delete(t); fn(); }, ms);
    timersRef.current.add(t);
  };

  // 双击 Esc 停止生成:唯一实现在 App.jsx 的 window 级 effect(带 paneIsActive 守卫
  // + permission 让行 + backgroundPid 支持)。这里曾有第二份 document 捕获实现(CD-2),
  // 无 pane 守卫且捕获阶段先于守卫版执行 → 分屏多窗格流式时一次双击全停(用户实报,
  // AZ1 只守卫了 App.jsx 那份漏了这份)——已删,禁止在此重加。textarea 的 Esc 默认只
  // preventDefault 不停传播,照常冒泡到 window 让守卫版收到;唯独【已被本组件消费】的三种
  // Esc(关斜杠菜单 / 关 @ 面板 / 取消编辑重发)会 stopImmediatePropagation 挡住全局,
  // 否则生成中单击即停会把「关个菜单」连带停掉整回合。
  // Permission mode lives in the store, keyed per-session via permKey so each
  // conversation keeps its own mode. Existing real sessions without an explicit
  // override fall back to 'default'; drafts fall back to defaultPermissionMode.
  const permissionMode = useStore((s) => resolvePermissionModeFor(s.permissionModeBySession, s.defaultPermissionMode, permKey));
  const setPermissionMode = useStore((s) => s.setPermissionMode);
  // CI-4/r63:发图黄条判据 —— 与服务端 openai-proxy 的剥图口径对齐。旧判据
  // (providerHint/baseUrl 含 deepseek 字样即命中)双向皆错:openai 协议下 baseUrl 是
  // 回环代理(127.0.0.1:8788)恒不命中 → 真被剥图时不提示;anthropic 协议
  // api.deepseek.com/anthropic 恒命中 → 透传路 image 全量保留却误报"不支持"。
  // (注释刻意不写旧正则字面量:t10 源断言按字面量咬 revert。)
  // 新口径:仅 openai 协议 + 会话实际模型(与顶栏显示同一 resolveSelectorModel 口径,
  // 而非切换时刻的 provider.model)查视觉能力表 —— 判据本体在 attachmentNoVision
  // (纯函数,check-r63 单测 t10 四方向钉死 + 本文件接线源级断言,revert 即红)。
  const noVision = useStore((s) => attachmentNoVision((s.currentProvider || {}).protocol, resolveSelectorModel(s, permKey)));
  // r223(接口 3.9.3):这个会话最近一次核对排队消息时的 busyBy('cli' 时待核对条目的状态行说命令行仍在处理)。
  const reconcileBusyBy = useStore((s) => (permKey ? s.reconcileBusyBy[permKey] ?? null : null));
  // While the session is handed off to phone remote control, lock the composer:
  // the hidden `--remote-control` pty owns the session file, so spawning a `-p`
  // turn here would double-write the same jsonl. Reclaim to unlock.
  const rcLocked = useStore((s) => (sessionId ? !!s.remoteControlled[sessionId] : false));
  const composerStateRef = useRef(null);
  composerStateRef.current = { text, attachments, disabled: !!disabled || rcLocked, permKey, paneId };
  // #12:任务清单转圈跟随"会话整体是否仍有工作":本地流式 || 本会话活跃子代理(含主会话
  // 停止后仍在跑的后台化子代理)|| 本会话 run_in_background 后台长任务(如模型训练)。
  // 主会话+子代理+后台任务全停才停转。selector 返回布尔,引用稳定不多渲。
  const agentsWorking = useStore((s) => (sessionId
    ? Object.values(s.activeAgents || {}).some((a) => a && a.sessionId === sessionId && !TODO_AGENT_TERMINAL.includes(a.status))
    : false));
  // 部件②总闸计数:本会话仍非终态的子代理/teammate 数。仅用于「回合已结束」(!working)时
  // 显示独立「停止后台 N」按钮 —— 门控见下方按钮区。selector 返回数字(基元,引用稳定不多渲)。
  const bgSubagentCount = useStore((s) => (sessionId
    ? Object.values(s.activeAgents || {}).filter((a) => a && a.sessionId === sessionId && !TODO_AGENT_TERMINAL.includes(a.status)).length
    : 0));
  // livePhase 由 App 根的全局活性轮询维护('running'/'idle');'idle'=输出30s无增长≈
  // 不再工作(自然结束无退出码事件,这是唯一可得信号)。无 livePhase(刚起跑)按工作中。
  const bgWorking = useStore((s) => (sessionId
    ? Object.values(s.bgTasks || {}).some((t) => Boolean(t?.sessionId) && isBgTaskActive(t, liveBgIdsSet, sessionId))
    : false));
  // 停止按钮「工作中」判据 = 主会话流在进行 || 本会话有待处理授权卡。服务端已修「子代理后主 agent
  // 续跑过早关流」(chat.js idle 复活守卫),isStreaming 现在能准确反映主流是否在进行(含等前台
  // 子代理、续跑 reattach 期间都保持 true),故不再需要 agentsWorking 兜底。刻意【不含 agentsWorking
  // /bgWorking】:主会话回复完成后即使还有子代理/后台任务在跑,也应显示「发送」让用户继续发消息
  // (对齐 claude desktop:主流完成→可发、主流未完成→入队);且 onStop 停不了后台化子代理 /
  // run_in_background(需进程管理区),那时显示「停止」会误导。
  const hasPendingPerm = useStore((s) => (sessionId ? (s.pendingPermissions || []).some((p) => p.sessionId === sessionId) : false));
  const working = isStreaming || hasPendingPerm;
  const reclaimRemote = async () => {
    if (!sessionId) return;
    try {
      await fetch('/api/remote-control/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
    } catch {}
    useStore.getState().setRemoteControl(sessionId, false);
  };

  const draftKey = `cgui-draft:${permKey || 'global'}`;
  // 输入历史按会话隔离(permKey=sessionId 或 draft-项目hash):全局单一列表会让 A 会话的
  // 输入在 B 会话上键翻出(用户实报)。存取规则在 utils/inputHistory.js:
  // 写 —— 只写本会话自己发过的(r149 S1:原来本会话键为空时把旧全局键回落读到的 100 条连同新条目整份
  //       写进本会话键,每个新会话抄一份,两百多个会话把本地存储占满);
  // 读 —— 上键翻出来的是本会话的在前、隔离改造前旧全局键里的在后(去重),升级前的历史仍翻得出来。
  const readHistory = () => (ephemeralDraft ? [] : readInputHistory(localStorage, permKey));
  // 写不进(本地存储满)时会自动腾空间重试(r149 S4);正在各窗格显示的会话的输入历史不在可腾之列。
  const saveHistoryEntry = (value) => {
    if (ephemeralDraft) return;
    saveInputHistoryEntry(localStorage, permKey, value, { openSessionKeys: openPaneSessionKeys() });
  };

  // r146b:每次渲染递增的序号。装载草稿的 effect 记下"在哪一次提交里装载",持久化 effect 在同一次
  // 提交里(装载的 setText 还没生效,text 仍是挂载 / 换键之前的值)一律不写 —— 原来挂载帧(会话区
  // loading 早返回后的重挂载、StrictMode 的 effect 双跑)会拿初始空值 removeItem,把刚要读回来的
  // 草稿删掉:切走再切回,输入框里的草稿就没了(回退中途切走时留回输入框的原文也随之丢失)。
  const renderSeqRef = useRef(0);
  renderSeqRef.current += 1;
  const hydrateSeqRef = useRef(null);
  const prevEphemeralKeyRef = useRef({ ephemeral: ephemeralDraft, key: draftKey });
  useEffect(() => {
    const prevMeta = prevEphemeralKeyRef.current;
    prevEphemeralKeyRef.current = { ephemeral: ephemeralDraft, key: draftKey };
    hydrateSeqRef.current = { key: draftKey, seq: renderSeqRef.current };
    // r365: 纯内存草稿支线（ephemeralDraft）跳过一切 localStorage 读写；且草稿转正首次绑定新 sid 时保留已恢复的输入态不触发空重载覆盖
    if (ephemeralDraft) {
      setText('');
      setClaimAttachments(NO_ATTACHMENTS);
      setAttachmentError('');
      setHistoryCursor(-1);
      setEditingResend(false);
      draftBeforeHistoryRef.current = '';
      return;
    }
    const promotedFromEphemeral = prevMeta?.ephemeral === true && prevMeta?.key !== draftKey;
    try {
      const storedText = claimDraft?.sendable ? claimDraft.text : (localStorage.getItem(draftKey) || '');
      if (promotedFromEphemeral && !storedText) {
        // 首次从草稿转正且新键尚无存储草稿时，保持当前状态不清空刚恢复的内容
      } else {
        setText(storedText);
      }
    } catch {
      if (!promotedFromEphemeral) setText('');
    }
    setClaimAttachments(claimDraft?.sendable && Array.isArray(claimDraft.attachments) ? claimDraft.attachments : NO_ATTACHMENTS);
    // r247:提示行(上传失败、附件未能恢复)属于换走之前的会话,换键时清掉,不带进别的会话。
    setAttachmentError('');
    setHistoryCursor(-1);
    setEditingResend(false);
    draftBeforeHistoryRef.current = '';
    // r247:会话键下的附件不随换键清空(状态库按键保存)。刷新或重开后第一次进入这个会话、内存里还没有时,由状态库
    // 从本地存储镜像恢复;恢复不了的个数只提示在仍显示这个会话的输入框里,提示一次。
    if (!claimDraft?.sendable) {
      const restoringKey = attKey;
      useStore.getState().restoreDraftAttachments(restoringKey).then(() => {
        const now = attachmentTargetRef.current;
        if (!mountedRef.current || now.claim || now.key !== restoringKey) return;
        const lost = useStore.getState().takeDraftAttachmentRestoreNotice(restoringKey);
        if (lost > 0) setAttachmentError(draftAttachmentRestoreNotice(lost));
      });
      useStore.getState().restoreDraftContextChips(restoringKey);
    }
  }, [draftKey, ephemeralDraft, claimDraft?.claimId, claimDraft?.sendable]);

  // r365: 纯内存草稿支线实时同步脏态至 store（含文字、附件或上下文标签任一非空），零 Web Storage 写入
  useEffect(() => {
    if (!ephemeralDraft || typeof onEphemeralDirtyChange !== 'function') return;
    const hasContent = Boolean(
      (typeof text === 'string' && text.trim().length > 0)
      || (Array.isArray(attachments) && attachments.length > 0)
      || (Array.isArray(draftContextChips) && draftContextChips.length > 0),
    );
    onEphemeralDirtyChange(hasContent);
  }, [ephemeralDraft, onEphemeralDirtyChange, text, attachments, draftContextChips]);

  // r394: 仅在输入框草稿脏态 false <-> true 翻转时通知父组件，避免每次按键重渲 SessionDetail
  const lastComposerDirtyRef = useRef(false);
  useEffect(() => {
    if (typeof onComposerDirtyChange !== 'function') return;
    const hasContent = Boolean(
      (typeof text === 'string' && text.trim().length > 0)
      || (Array.isArray(attachments) && attachments.length > 0)
      || (Array.isArray(draftContextChips) && draftContextChips.length > 0),
    );
    if (lastComposerDirtyRef.current !== hasContent) {
      lastComposerDirtyRef.current = hasContent;
      onComposerDirtyChange(hasContent);
    }
  }, [onComposerDirtyChange, text, attachments, draftContextChips]);

  // r26-B2③:切会话防串 —— 本 pane 名下的 sendable claim 若其来源会话不是当前 permKey
  // (窗格切到了别的会话),释放回源会话队列(可见 needs-review):A 会话取回的草稿绝不
  // 显示在 B 会话输入框。判据用 claimDraft.sessionKey 而非队列键 —— draft→真 sid 迁移
  // (migrateSessionKey)会同步 sessionKey,同一会话的升级不触发释放。
  useEffect(() => {
    if (!paneId) return;
    const st = useStore.getState();
    for (const list of Object.values(st.messageQueue || {})) {
      const hit = (Array.isArray(list) ? list : []).find((i) => i?.claimDraft?.sendable
        && i.claimDraft.targetPaneId === paneId && i.claimDraft.sessionKey !== permKey);
      if (hit) { st.releaseClaimDraft(paneId, hit.claimDraft.claimId); break; }
    }
  }, [permKey, paneId]);

  // 串扰#10b:key 变更帧跳过持久化 —— 切会话时本 effect 先于上面的 load effect 引发的
  // rerender 执行,会以【旧 text + 新 key】写一次 localStorage(A 的草稿写进 B 的 key,
  // 随即被 load 覆盖自愈;若两 effect 间卸载/崩溃则残留)。跳过该帧只堵错写,load 后
  // text 的正常变更照常持久化。
  const prevDraftKeyRef = useRef(draftKey);
  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) { prevDraftKeyRef.current = draftKey; return; }
    if (ephemeralDraft) return;
    const h = hydrateSeqRef.current;
    if (h && h.key === draftKey && h.seq === renderSeqRef.current) return; // r146b:装载尚未生效的那次提交,见上
    try {
      if (claimDraft?.sendable) {
        const saved = useStore.getState().updateClaimDraft(paneId, claimDraft.claimId, { text, attachments });
        const persistErr = '草稿内容过大，未写入本地存储（刷新页面可能丢失）';
        if (!saved) setAttachmentError(persistErr);
        else setAttachmentError((prev) => (prev === persistErr ? '' : prev));
        localStorage.removeItem(draftKey);
      } else if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    } catch {}
  }, [draftKey, ephemeralDraft, text, attachments, paneId, claimDraft?.claimId, claimDraft?.sendable]);

  // Pane-targeted composer fill ("重新编辑" rollback + queue edit). The event
  // carries targetKey = the originating pane's permKey; only the pane whose key
  // matches fills its composer. Without this guard a fill triggered in ONE split
  // pane wrote into EVERY pane's input box (the "其他会话也被填" bug). Controlled-
  // component setText only — writing textareaRef.value directly desyncs React's
  // value tracker so handleSend's text.trim() sees '' and silently no-ops.
  useEffect(() => {
    const onFill = (e) => {
      const detail = e?.detail || {};
      const t = detail.text || '';
      const fillAttach = Array.isArray(detail.attachments) ? detail.attachments : null;
      const fillChips = Array.isArray(detail.chips) ? detail.chips : null;
      const fillUploadFiles = Array.isArray(detail.uploadFiles) && detail.uploadFiles.length > 0 ? detail.uploadFiles : null;
      if (!t && !fillAttach && !fillChips && !fillUploadFiles) return;
      const targetKey = detail.targetKey;
      if (fillUploadFiles && !targetKey) {
        detail.onHandled?.({ ok: false, reason: 'missing-target-key' });
        return;
      }
      if (targetKey && targetKey !== permKey) return;
      const hasOwnTabIndex = Number.isInteger(tabIndex);
      if (hasOwnTabIndex) {
        if (Number.isInteger(detail.targetTabIndex)) {
          if (detail.targetTabIndex !== tabIndex) return;
        } else if (detail.requireEditable || fillUploadFiles) {
          const activeIdx = useStore.getState().activeTabIndex ?? 0;
          if (activeIdx !== tabIndex) return;
        }
      }
      const hasExpectedSession = Object.hasOwn(detail, 'expectedSessionId') && detail.expectedSessionId !== undefined;
      const currentSid = sessionId ?? null;
      if (hasExpectedSession && detail.expectedSessionId !== currentSid) {
        detail.onHandled?.({ ok: false, reason: 'session-mismatch' });
        return;
      }
      if (prevDraftKeyRef.current !== draftKey) {
        detail.onHandled?.({ ok: false, reason: 'draft-hydrating' });
        return;
      }
      const stNow = useStore.getState();
      const writeBlocked = !stNow.remoteAuth?.resolved || stNow.remoteAccessProfile === 'readonly-approve';
      if ((detail.requireEditable || fillUploadFiles) && (coveredBySubagent || disabled || rcLocked || writeBlocked)) {
        detail.onHandled?.({
          ok: false,
          reason: coveredBySubagent
            ? 'covered-by-subagent'
            : (stNow.remoteAccessProfile === 'readonly-approve' ? 'readonly' : (!stNow.remoteAuth?.resolved ? 'auth-unresolved' : 'not-editable')),
        });
        return;
      }
      if (claimMode && fillChips && (detail.requireEditable || (!t && !fillAttach && !fillUploadFiles))) {
        detail.onHandled?.({ ok: false, reason: 'claim-mode' });
        return;
      }
      // append 模式(文件浏览器右键"添加到上下文"):在现有草稿末尾追加,不覆盖。
      // 纯附件回填(t 为空,如截图热键)不动文本框 —— 否则 setText('') 会清掉用户已写的草稿。
      if (detail.append) setText((prev) => (prev && !/\s$/.test(prev) ? prev + ' ' : prev) + t);
      else if (t || (detail.editMode && fillChips)) setText(t);
      // 编辑重发:恢复原附件为卡片(缩略图/文件名),可删除、可继续新增,不再是裸 @path 文本。
      // append 模式(如截图热键):在现有附件末尾追加,不覆盖用户已挂的图/文件(按 path 去重)。
      if (fillAttach) {
        if (detail.appendAttachments) {
          setAttachments((prev) => {
            const seen = new Set(prev.map((a) => a.path));
            return [...prev, ...fillAttach.filter((a) => !seen.has(a.path))];
          });
        } else {
          setAttachments(fillAttach);
        }
      }
      if (fillChips) {
        if (detail.appendChips) {
          for (const ch of fillChips) useStore.getState().addDraftContextChip(attKey, ch);
        } else {
          useStore.getState().setDraftContextChips(attKey, fillChips);
        }
      }
      if (fillUploadFiles) {
        for (const f of fillUploadFiles) {
          if (f) void uploadAttachment(f);
        }
      }
      if (detail.editMode) setEditingResend(true);
      const ta = textareaRef.current;
      if (ta) {
        // Visual flash so the user can't miss the fill.
        ta.classList.add('ring-2', 'ring-accent', 'ring-offset-2');
        later(() => {
          ta.classList.remove('ring-2', 'ring-accent', 'ring-offset-2');
        }, 1600);
        later(() => ta.focus(), 0);
      }
      detail.onHandled?.({ ok: true, targetKey: permKey, sessionId: currentSid });
    };
    window.addEventListener('cgui:composer-fill', onFill);
    return () => window.removeEventListener('cgui:composer-fill', onFill);
  }, [permKey, sessionId, tabIndex, claimMode, coveredBySubagent, disabled, rcLocked]);

  // 空闲态双击 Esc 清空输入框(对齐 CLI 的 "double tap esc to clear input")。判定和
  // 「清掉的文本」都在 SessionDetail 手里(它按 targetKey 定位窗格),这里只负责清;
  // 想找回就再双击一次 Esc,那边会经 composer-fill 原样填回。draft 的 localStorage
  // 由下方持久化 effect 随 text='' 自动删,这里不用重复删。
  useEffect(() => {
    const onClear = (e) => {
      const targetKey = e?.detail?.targetKey;
      if (targetKey && targetKey !== permKey) return;
      // r26-B2①:清输入框 = 用户放弃这次取回编辑 → 把 hidden 占位槽还原为可见
      // needs-review 条目(原文 queueText),否则队列被空文本槽永久卡死且无删除口。
      if (claimDraft?.sendable && paneId) {
        useStore.getState().releaseClaimDraft(paneId, claimDraft.claimId);
      }
      setText('');
      setHistoryCursor(-1);
      draftBeforeHistoryRef.current = '';
    };
    window.addEventListener('cgui:composer-clear', onClear);
    return () => window.removeEventListener('cgui:composer-clear', onClear);
  }, [permKey, paneId, claimDraft?.claimId, claimDraft?.sendable]);

  const uploadAttachment = async (file, existingId = null) => {
    const pending = existingId
      ? { id: existingId, file, name: file?.name || 'file', bytes: file?.size || 0, status: 'uploading' }
      : pendingAttachment(file);
    // r247:写回目标在上传开始时记下(取回编辑的条目,或当时的会话键)。完成 / 失败只改那一份里这个编号的项,不读此刻
    // 窗格显示的是哪个会话:上传途中切走,结果不会写进别的会话;新会话途中换了正式编号,按编号照样找得到。
    const target = attachmentTargetRef.current;
    const settle = (next) => {
      if (target.claim) setClaimAttachments((prev) => prev.map((item) => (item.id === pending.id ? next : item)));
      else useStore.getState().patchDraftAttachments([pending.id], () => next);
    };
    setAttachmentError('');
    setAttachments((prev) => existingId
      ? prev.map((item) => (item.id === existingId ? pending : item))
      : [...prev, pending], target);
    try {
      const uploaded = await uploadAttachmentFile(file);
      settle({ ...uploaded, id: pending.id, file });
    } catch (err) {
      const message = `上传失败：${err.message || '未知错误'}`;
      const now = attachmentTargetRef.current;
      if (mountedRef.current && now.claim === target.claim && now.key === target.key) setAttachmentError(message);
      settle({ ...pending, status: 'failed', error: message });
    }
  };

  const handlePaste = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    // 处理所有文件类型(不只图片):以前只接 image/*,粘贴 PDF/Word/代码等文件时被忽略
    // → OS 退化成把文件路径当纯文本贴进输入框(用户报告的"自动转成路径文本" #3)。
    // 现在所有 kind==='file' 的项都上传为附件,在输入框上方显示缩略图/文件名;普通文本
    // 粘贴(kind==='string')不受影响。
    let handledFile = false;
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) { uploadAttachment(f); handledFile = true; }
      }
    }
    if (handledFile) { e.preventDefault(); return; }
    // 终端/日志里复制来的 UTF-8 乱码(被当成 MacRoman/CP1252 解码)在粘贴时还原;
    // 检测不确定就原样放行(见 utils/mojibake.js)。
    const raw = e.clipboardData.getData('text/plain');
    const fixed = repairMojibake(raw);
    if (fixed !== raw) {
      e.preventDefault();
      insertTextAtCaret(e.currentTarget, fixed);
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer?.files || []);
    for (const f of files) {
      uploadAttachment(f);
    }
  };

  const handleFilePick = (e) => {
    const files = Array.from(e.target.files || []);
    for (const f of files) uploadAttachment(f);
    e.target.value = '';
  };

  const removeAttachment = (attachment) => {
    setAttachments((prev) => prev.filter((item) => item !== attachment));
    setAttachmentError('');
  };

  const handleTextChange = (e) => {
    if (!navigatingHistoryRef.current) {
      setHistoryCursor(-1);
      draftBeforeHistoryRef.current = '';
    }
    setText(e.target.value);
    // @ 引用检测:光标前是 `@词`(@ 在行首或空白后)时打开面板;/ 命令面板优先不冲突。
    at.onTextChange(e.target.value, e.target.selectionStart);
  };

  // Refresh slash commands whenever the model/provider may have changed
  // (re-fetch on focus so cc switch picks up without page reload).
  // r229:带上本窗格的会话编号(后端据此列出这个会话进程里的 MCP 提示命令);输入框开头敲出「/」
  // (打开菜单)时也重取一次,会话进程是发第一条消息后才起的,挂载时取的列表里还没有这些条目。
  // 后端返回旧值(native.stale)时 3 秒后再取一次(retryIfStale),重取的那次不再接着重取。
  const [slashNative, setSlashNative] = useState(null);
  const loadCommandsRef = useRef(null);
  useEffect(() => {
    let cancelled = false;
    let seq = 0; // 只认最后一次发出的请求:先发的晚到时不覆盖后发的
    let retryTimer = null;
    const load = (allowRetry = true, { refresh = false } = {}) => {
      // 项目级命令按当前窗格会话的项目 cwd 扫描(同 @ 引用面板的快照口径:
      // 优先本窗格会话,回落全局选中项目,per-pane 不串扰)
      const st = useStore.getState();
      const pane = (st.paneSessions || []).find((x) => x?.sessionId && x.sessionId === sessionId);
      const cwd = (pane || st.selectedSession)?.projectPath || st.selectedProject?.path || '';
      const mine = ++seq;
      fetchSlashCommands(cwd, { sessionId: sessionId || undefined, ...(refresh ? { refresh: true } : {}) })
        .then((d) => {
          if (cancelled || mine !== seq) return;
          setCommands(d.commands);
          setProvider(d.provider);
          setIsAnthropic(d.isAnthropic);
          setSlashNative(d.native || null);
          if (allowRetry) { clearTimeout(retryTimer); retryTimer = retryIfStale(d, () => load(false)); }
        })
        .catch(() => {});
    };
    loadCommandsRef.current = load;
    load();
    const onFocus = () => load();
    const onPluginsChanged = () => load(true, { refresh: true });
    window.addEventListener('focus', onFocus);
    window.addEventListener('cgui:plugins-changed', onPluginsChanged);
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      loadCommandsRef.current = null;
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('cgui:plugins-changed', onPluginsChanged);
    };
  }, [sessionId]); // 会话切换 → cwd 可能变 → 重取项目级命令
  const slashTyped = text.startsWith('/');
  useEffect(() => { if (slashTyped) loadCommandsRef.current?.(); }, [slashTyped]);

  // Auto-resize textarea. 若用户已通过上缘调高柄手调 compTaH，保持手调高（38–220px）；双击复位后恢复自动按内容增高。
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (Number.isFinite(userTaHeight)) {
      el.style.height = `${Math.max(38, Math.min(220, userTaHeight))}px`;
      return;
    }
    el.style.height = 'auto';
    el.style.height = (el.value ? Math.max(38, Math.min(el.scrollHeight, 220)) : 38) + 'px';
  }, [text, userTaHeight]);

  // r349 M3: 仅测量向上抽屉栈自身实测高度，将 --cgui-drawer-pad-b 写入窗格根壳供内部滚区消息列表底部留白，
  // 绝不触碰外层滚区高度观测壳，从物理上彻底切断 ResizeObserver 震荡死循环。
  const hasVisibleQueue = !queueFolded && visibleQueueCount > 0;
  const hasVisiblePerm = !permFolded && pendingPermCount > 0;
  const hasVisibleXs = !chatMode && !xsFolded && xsCount > 0;
  const hasVisibleTodoOrPlan = !chatMode && !todoFolded && (todoTotal > 0 || visiblePlanCount > 0);
  const hasVisibleGoal = ((!chatMode && !!goal) || (chatMode && isActiveGoal)) && !goalFolded;
  const hasVisibleMonitor = !chatMode && monitorOpen;
  const hasAnyDrawerContent = hasVisiblePerm || hasVisibleXs || hasVisibleTodoOrPlan || hasVisibleGoal || hasVisibleMonitor || hasVisibleQueue;

  useEffect(() => {
    const shell = composerColRef.current?.closest?.('[data-cgui-pane-shell]');
    if (!shell) return undefined;
    let rafId = 0;
    let lastVal = null;
    const syncPad = () => {
      const h = drawerStackRef.current ? Math.round(drawerStackRef.current.offsetHeight || 0) : 0;
      const next = h > 0 ? `${h + 12}px` : '0px';
      if (next === lastVal) return;
      lastVal = next;
      shell.style.setProperty('--cgui-drawer-pad-b', next);
    };
    const scheduleSyncPad = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncPad();
      });
    };
    syncPad();
    const stackEl = drawerStackRef.current;
    if (!stackEl || typeof ResizeObserver === 'undefined') {
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
        shell.style.setProperty('--cgui-drawer-pad-b', '0px');
      };
    }
    const ro = new ResizeObserver(scheduleSyncPad);
    ro.observe(stackEl);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      shell.style.setProperty('--cgui-drawer-pad-b', '0px');
    };
  }, [hasAnyDrawerContent, monitorOpen, permFolded, xsFolded, goalFolded, todoFolded, queueFolded, chatMode]);

  // 大小写不敏感的整串前缀匹配 + 第三方端点下不兼容命令沉底(与首页同一份实现)。
  const filteredCommands = filterSlashCommands(commands, text, isAnthropic);

  useEffect(() => {
    setShowCommands(filteredCommands.length > 0 && text.startsWith('/') && text.length > 0);
    setSelectedIndex(0);
    // 含 filteredCommands.length:commands 异步拉取完成时 text 未变,只靠 [text] 不会重跑 →
    // 已输入 / 的情况下列表永远空。count 由 commands/isAnthropic 派生,变化即触发更新。
  }, [text, filteredCommands.length]);

  const canSendNow = Boolean(
    text.trim()
    || attachments.length > 0
    || (!claimMode && draftContextChips.length > 0 && canSendAnnotatedMessage({ text, chips: draftContextChips })),
  );

  const dispatchBuiltMessage = async (built, submitOpts, hadContextChips, rawChipsSnapshot = EMPTY_CONTEXT_CHIPS) => {
    const rawDraftSnapshot = {
      text,
      attachments: Array.isArray(attachments) ? [...attachments] : [],
      chips: Array.isArray(rawChipsSnapshot) ? [...rawChipsSnapshot] : [],
    };
    let committedBranchSession = null;
    // r364 / r365: 锚点历史窗口退尾或草稿支线原子创建前回调；失败时完整保留文字、附件与上下文标签不清空
    if (typeof onBeforeSend === 'function') {
      const prep = await onBeforeSend({
        prompt: built.prompt,
        rawText: text,
        attachments: rawDraftSnapshot.attachments,
        chips: rawDraftSnapshot.chips,
      });
      if (prep && prep.ok === false) {
        if (!prep.silent) {
          setAttachmentError(prep.error || '发送前准备失败，请稍后重试；输入内容已保留。');
        }
        return;
      }
      if (prep?.committedBranchSession) {
        committedBranchSession = prep.committedBranchSession;
      }
    }
    if (!ephemeralDraft) {
      if (built.displayText && !hadContextChips) saveHistoryEntry(built.displayText);
      else if (text.trim()) saveHistoryEntry(text.trim());
    }
    let enqueueFailure = '';
    const sendResult = onSend(built.prompt, {
      ...submitOpts,
      ...(built.meta ? { meta: built.meta } : {}),
      ...(committedBranchSession ? { committedBranchSession, restoreSnapshot: rawDraftSnapshot } : {}),
      // r150c S4:标明这次发送来自输入框 —— 存不进时的报错据此才说「输入内容仍在输入框中。」(下面失败即返回,不清空)。
      fromComposer: true,
      onEnqueueFailure: (message) => { enqueueFailure = message; setAttachmentError(message); },
    });
    if (enqueueFailure || (committedBranchSession && sendResult === false)) return;
    window.dispatchEvent(new CustomEvent('cgui:chat-sent', {
      detail: {
        sessionId: committedBranchSession?.sessionId || sessionId || null,
        targetKey: permKey || null,
      },
    }));
    if (claimDraft?.sendable) useStore.getState().clearClaimDraft(paneId, claimDraft.claimId);
    const clearKey = committedBranchSession?.sessionId || attKey;
    if (hadContextChips && !claimMode) {
      useStore.getState().clearDraftContextChips(attKey);
      if (clearKey !== attKey) useStore.getState().clearDraftContextChips(clearKey);
    }
    setText('');
    setEditingResend(false);
    setHistoryCursor(-1);
    draftBeforeHistoryRef.current = '';
    setAttachments([]);
    if (clearKey !== attKey) useStore.getState().setDraftAttachments(clearKey, []);
    setAttachmentError('');
    setShowCommands(false);
    at.close();
    if (!ephemeralDraft) {
      try { localStorage.removeItem(draftKey); } catch {}
    }
    textareaRef.current?.focus();
  };

  const handleSend = async (submitOpts = {}) => {
    if (disabled || rcLocked || sendingContextRef.current) return;
    if (attachmentBlockReason(attachments)) return;
    // r361a: 无论回车还是直接点击「并入」按钮，编辑重发态与 6 类本地命令均不得被改道并入当前回合。
    const effectiveSteer = Boolean(submitOpts?.steer) && !editingResend && !isLocalOnlyCommand(text);
    const normalizedSubmitOpts = submitOpts?.steer === effectiveSteer
      ? submitOpts
      : { ...submitOpts, steer: effectiveSteer };
    const currentChips = claimMode ? EMPTY_CONTEXT_CHIPS : (useStore.getState().draftContextChips?.[attKey] || EMPTY_CONTEXT_CHIPS);
    if (currentChips.length === 0) {
      const safeText = guardPlainTextAgainstEnvelope(text);
      const built = buildAttachmentMessage(safeText, attachments);
      if (!built) return;
      // r364 + r361a: 锚点历史窗口发送消息可能异步等待退尾完成，全程持互斥锁防并发，并透传 normalizedSubmitOpts
      sendingContextRef.current = true;
      try {
        await dispatchBuiltMessage(built, normalizedSubmitOpts, false);
      } finally {
        sendingContextRef.current = false;
      }
      return;
    }

    // 公网只读访问模式硬拦截，严禁上传标注图与发送
    if (useStore.getState().remoteAccessProfile === 'readonly-approve') {
      const msg = '当前为公网只读模式（readonly-approve），禁止标注上传与发送';
      setAttachmentError(msg);
      useStore.getState().setContextChipNotice({ level: 'warning', text: msg });
      return;
    }
    // 防空发校验：仅含无文字说明的画笔/矩形且输入框为空时拒绝发送并提示补充说明
    if (!text.trim() && attachments.length === 0 && !canSendAnnotatedMessage({ text, chips: currentChips })) {
      useStore.getState().setContextChipNotice({
        level: 'info',
        text: '请先补充批注、画布文字或左侧修改指令后再发送',
      });
      textareaRef.current?.focus();
      return;
    }

    sendingContextRef.current = true;
    setSendingContext(true);
    try {
      await waitForPendingCanvasRecompose(attKey);
      const stNow = useStore.getState();
      const latestChips = stNow.draftContextChips?.[attKey] || EMPTY_CONTEXT_CHIPS;
      const canvasSnapshots = stNow.draftCanvasSnapshots?.[attKey] || {};
      const packed = await buildContextAwareMessage({
        text,
        chips: latestChips,
        normalAttachments: attachments,
        canvasSnapshots,
        uploadBlobFn: uploadAnnotatedBlob,
      });
      const built = buildAttachmentMessage(packed.text, packed.attachments);
      if (!built) return;
      await dispatchBuiltMessage(built, normalizedSubmitOpts, latestChips.length > 0, latestChips);
    } catch (err) {
      setAttachmentError(`上下文打包失败：${err?.message || '未知错误'}`);
    } finally {
      sendingContextRef.current = false;
      if (mountedRef.current) setSendingContext(false);
    }
  };

  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;
  useEffect(() => {
    const onFocusComposer = (e) => {
      const targetKey = e?.detail?.key || e?.detail?.targetKey;
      if (targetKey && targetKey !== attKey && targetKey !== permKey) return;
      if (!targetKey && !isPaneActiveNow()) return;
      textareaRef.current?.focus();
    };
    const onSendComposer = (e) => {
      const targetKey = e?.detail?.key || e?.detail?.targetKey;
      if (targetKey && targetKey !== attKey && targetKey !== permKey) return;
      if (!targetKey && !isPaneActiveNow()) return;
      void handleSendRef.current?.();
    };
    window.addEventListener('cgui:focus-composer', onFocusComposer);
    window.addEventListener('cgui:send-composer', onSendComposer);
    return () => {
      window.removeEventListener('cgui:focus-composer', onFocusComposer);
      window.removeEventListener('cgui:send-composer', onSendComposer);
    };
  }, [attKey, permKey, tabIndex]);

  const claimQueueItem = async (item) => {
    if (!item?.queueId || item.steerState !== 'needs-review' || !paneId || !permKey) return;
    const evidence = await onRefreshQueueEvidence?.(item.queueId);
    if (evidence?.matched || !mountedRef.current) return;
    if (!evidence?.refreshed || !evidence.current) {
      await confirmDialog('无法刷新会话历史，暂不取回这条消息。', { confirmText: '知道了', cancelText: '关闭' });
      return;
    }
    const empty = () => {
      const state = composerStateRef.current;
      return mountedRef.current && state?.permKey === permKey && state?.paneId === paneId
        && !state.disabled && !state.text.trim() && state.attachments.length === 0;
    };
    if (!empty()) {
      await confirmDialog('请先处理当前草稿或解除输入框锁定，再取回这条消息。', { confirmText: '知道了', cancelText: '关闭' });
      return;
    }
    const confirmed = await confirmDialog(
      '原消息可能已被模型接收，再次发送可能重复。是否取回为新消息？',
      { confirmText: '继续取回', cancelText: '取消' },
    );
    if (!confirmed || !empty()) return;
    const attachmentsToRestore = Array.isArray(item.opts?.meta?.attachments) ? item.opts.meta.attachments : [];
    try {
      const checks = await Promise.all(attachmentsToRestore.map((attachment) => (
        typeof attachment?.path === 'string' && attachment.path
          ? fetch(`/api/files/read?path=${encodeURIComponent(attachment.path)}`, { method: 'HEAD' })
          : Promise.resolve({ ok: false })
      )));
      if (checks.some((response) => !response.ok)) throw new Error('attachment-unavailable');
    } catch {
      await confirmDialog('附件无法完整恢复，消息仍保留在待复核队列。', { confirmText: '知道了', cancelText: '关闭' });
      return;
    }
    const current = (useStore.getState().messageQueue[permKey] || []).find((entry) => entry?.queueId === item.queueId);
    if (!empty() || current?.steerState !== 'needs-review' || current.text !== item.text) return;
    const store = useStore.getState();
    const claimId = store.beginQueueClaim(permKey, item.queueId, paneId);
    if (!claimId) return;
    if (!useStore.getState().writePendingClaimDraft(permKey, item.queueId, claimId, paneId)
      || !useStore.getState().finalizeQueueClaim(permKey, item.queueId, claimId, paneId)) {
      useStore.getState().rollbackQueueClaim(permKey, item.queueId, claimId, paneId);
      await confirmDialog('取回未完成，消息仍保留在待复核队列。', { confirmText: '知道了', cancelText: '关闭' });
    }
  };

  const selectCommand = (cmd) => {
    if (typeof cmd === 'object') {
      // Block selecting a fully-incompatible slash on a third-party endpoint.
      if (slashBlocked(cmd, isAnthropic)) return;
      setText(cmd.name + ' ');
    } else {
      setText(cmd + ' ');
    }
    setShowCommands(false);
    // 补全后退出历史浏览态:斜杠菜单是从"翻历史翻出 /xxx"这条路径进来的,cursor 还 ≥0 时
    // 紧接着按 ↑ 会继续翻历史,把刚补全的命令覆盖掉。
    setHistoryCursor(-1);
    textareaRef.current?.focus();
  };

  // ── @ 引用选择器 ──────────────────────────────────────────────
  // 检测/层级浏览/防抖搜索/会话引用生成的整个状态机在 hooks/useAtRef.js(与首页共用),
  // 这里只留 `at` 的接线:onTextChange / keyDown / close / panelProps。

  const handleKeyDown = (e) => {
    // While the IME is composing (typing Chinese/Japanese/Korean via candidates),
    // Enter commits the candidate — it must NOT send the message or pick a slash
    // command, and arrows navigate the candidate list. Let the IME own all keys.
    if (isImeReactKeydown(e)) return;
    if (showCommands) {
      // 正在翻历史(historyCursor>=0)时翻出 `/xxx` 会把斜杠菜单顶出来,此时 ↑↓ 必须继续归历史,
      // 否则一翻到 / 开头的条目就再也翻不动。只门控这两个箭头分支:Tab/Enter 补全、Esc 关菜单
      // 保持原样(Esc 一旦不被菜单消费就会穿透到全局"停止生成",见下方注释)。
      if (e.key === 'ArrowDown' && historyCursor < 0) {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, filteredCommands.length - 1));
        return;
      }
      if (e.key === 'ArrowUp' && historyCursor < 0) {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && filteredCommands.length > 0)) {
        const picked = filteredCommands[selectedIndex];
        const pickedName = typeof picked === 'object' ? String(picked?.name || '') : String(picked || '');
        const isExactBareSubmit = e.key === 'Enter'
          && !e.shiftKey
          && pickedName
          && text.trim().toLowerCase() === pickedName.toLowerCase();
        if (isExactBareSubmit) {
          setShowCommands(false);
        } else {
          e.preventDefault();
          selectCommand(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        // 这次 Esc 已被斜杠菜单消费,必须挡住 window 上的全局停止监听(生成中单击即停):
        // 关菜单和停回合是两回事。React 合成事件的 stopPropagation 只在 React 树内生效,
        // 原生事件仍会冒泡到 window → 必须停原生事件本身(全仓统一手法,见 ImageLightbox)。
        e.nativeEvent?.stopImmediatePropagation?.();
        setShowCommands(false);
        return;
      }
    }

    // @ 引用面板:上下选、Enter 选中、Tab 切文件/会话、Esc 关(实现在 hooks/useAtRef.js)。
    if (at.keyDown(e)) return;

    // r363 M1: 空输入框存在预测建议时，单次 Tab 接纳填入末尾（不自动发送），Esc 忽略关闭胶囊（恢复常规 Tab 焦点切换）。
    if (canAcceptSuggestionOnTab({
      e,
      text,
      suggestion,
      isStreaming,
      rcLocked,
      disabled,
      showCommands,
      atOpen: at.open,
      historyCursor,
    })) {
      e.preventDefault();
      setText(suggestion);
      onDismissSuggestion?.();
      later(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          const len = suggestion.length;
          try { el.setSelectionRange(len, len); } catch {}
        }
      }, 0);
      return;
    }
    if (canDismissSuggestionOnEsc({
      e,
      text,
      suggestion,
      isStreaming,
      rcLocked,
      disabled,
      showCommands,
      atOpen: at.open,
      editingResend,
    })) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      onDismissSuggestion?.();
      return;
    }

    // 编辑重发态下按 Esc:取消本次编辑重发,清空输入并通知上层撤销待回滚(历史
    // 尚未被破坏,所以纯属"反悔",不会丢任何消息)。
    if (e.key === 'Escape' && editingResend) {
      e.preventDefault();
      e.nativeEvent?.stopImmediatePropagation?.(); // 取消编辑重发已消费这次 Esc,不再计入全局(停止/清空)语义
      setText('');
      setEditingResend(false);
      try { localStorage.removeItem(draftKey); } catch {}
      window.dispatchEvent(new CustomEvent('cgui:composer-cancel-edit', { detail: { targetKey: permKey } }));
      textareaRef.current?.blur();
      return;
    }


    // 上键召回排队消息(对齐 Claude Desktop):输入框为空且本会话有排队中的消息时,
    // ArrowUp 把最近入队的一条放回输入框并从队列移除(复用 onEditFromQueue 的出队+回填)。
    // 优先于历史导航——先召回队列,队列空了再翻历史。
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && text.trim() === '') {
      // 已注入的条目跳过:它已经送达 CLI,召回到输入框等于给了一个撤不回来的撤回。
      // ③判官必修-3:barrier(unknown/needs-review/claiming/accepted)同样跳过——否则 ↑ 会把
      // "可能已送达"的条目无确认回填重发(且 removeFromQueue 拒删使队列还残留第三份);
      // needs-review 的编辑必须走"取回"确认流程。'kept' 是用户决定不发,也不参与召回。
      // r223(接口 3.9.3):已交给命令行的条目只有 queued 可召回(先撤回,确认后回填);sending / steering / withdrawing /
      // reconcile 跳过。
      let lastIdx = -1;
      for (let i = queueItems.length - 1; i >= 0; i--) {
        const q = queueItems[i];
        if (isDelivered(q) && q.delivery.state !== 'queued') continue;
        if (!q?.hidden && !isAutoContinueItem(q) && !isSteerBarrier(q) && q?.steerState !== 'kept') { lastIdx = i; break; }
      }
      if (lastIdx >= 0 && onEditFromQueue) {
        e.preventDefault();
        onEditFromQueue(queueItems[lastIdx].queueId); // r196:按条目的 queueId 取出(下标在队列变动后会指错)
        return;
      }
      // r196:队列里有正在自动发出的条目时,↑ 也不翻输入历史 —— 历史里多半就是那一条的原文,取回来再发就是两次。
      // r223(接口 3.9.4):有条目正交给命令行(sending)或撤回在途(withdrawing)时同样什么都不做:撤回确认后要把原文填回
      // 输入框,先翻出的历史会被覆盖或与它混在一起;交付在途的那条原文多半也正是历史里最近的一条。
      if (blocksHistoryOnArrowUp(queueItems)) { e.preventDefault(); return; }
    }

    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const el = textareaRef.current;
      // r192:按光标所在的【显示行】判断(手动换行与自动折行都算行):上键看选区起点是否在第一行,
      // 下键看选区终点是否在最后一行;不在就不拦,交给浏览器移动光标。只有一行(含空文本)时两个
      // 条件天然成立,单行一按就翻(保住 2026-07-22「单行行尾按上键没反应」的修复);进历史前
      // 会把当前文本存进 draftBeforeHistoryRef(下方),按 ↓ 到底可找回。量不出行时退回保守判据
      // (上键要在最开头、下键要在最末尾)。
      // `/` 排除只针对【手打斜杠命令】(那时 cursor=-1,箭头归斜杠菜单);已经在翻历史时
      // (cursor>=0)翻出的 `/compact` 之类不算手打,否则历史里一有 / 开头条目就卡死翻不过去。
      const caretLines = measureCaretLines(el);
      const canUseHistory = (!text.startsWith('/') || historyCursor >= 0) && caretLineAllowsHistory({
        key: e.key,
        lines: caretLines,
        selectionStart: el ? el.selectionStart : 0,
        selectionEnd: el ? el.selectionEnd : text.length,
        textLength: el ? el.value.length : text.length,
      });
      if (canUseHistory) {
        const history = readHistory();
        // ↓ 只在【正在浏览历史】(historyCursor>=0)时有意义:cursor=-1 时按 ↓ 无历史可回退,
        // 必须原样放行让光标正常下移。否则(单行放行 ↑↓ 后新引入)会走进下面的 ArrowDown 分支:
        // setText(draftBeforeHistoryRef) 清空正在输入的文本,且 cursor 被减到 -2 让之后的 ↑
        // 永远算不出 >=0 变成死键。必须在 preventDefault 之前 return。
        if (e.key === 'ArrowDown' && historyCursor < 0) return;
        if (history.length > 0 || historyCursor >= 0) {
          e.preventDefault();
          navigatingHistoryRef.current = true;
          if (e.key === 'ArrowUp') {
            const nextCursor = Math.min(historyCursor + 1, history.length - 1);
            if (historyCursor === -1) draftBeforeHistoryRef.current = text;
            if (nextCursor >= 0) {
              setHistoryCursor(nextCursor);
              setText(history[nextCursor]);
            }
          } else {
            // 钳位 -1(=退出历史、回填进历史前的草稿):再往下减会让 ↑ 的 min(cursor+1,…) 恒 <0。
            const nextCursor = Math.max(historyCursor - 1, -1);
            setHistoryCursor(nextCursor);
            setText(nextCursor >= 0 ? history[nextCursor] : draftBeforeHistoryRef.current);
          }
          later(() => {
            const ta = textareaRef.current;
            if (ta) {
              const pos = ta.value.length;
              ta.setSelectionRange(pos, pos);
            }
            navigatingHistoryRef.current = false;
          }, 0);
          return;
        }
      }
    }

    // 发送语义对齐设置项「AI 运行中发送消息默认方式」(queue=排队 / steer=并入):
    // 空闲态 Enter / Cmd(Ctrl)+Enter 正常提交,Shift+Enter 换行,Alt+Enter 不误触发;
    // 忙回合下 Enter 走默认方式、Cmd/Ctrl+Enter 临时切换,编辑重发与 6 类本地命令绝不误并入。
    // IME 合成期已在本函数顶部 return,中文候选回车不会误发。stopPropagation 阻止冒泡到 window
    // 上的 plan/权限卡片 Enter 监听(否则那个 Enter 会被吃掉去"批准计划")。
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      const action = resolveBusyEnterAction({
        isStreaming,
        busySendMode,
        modKey: e.metaKey || e.ctrlKey,
        editingResend,
        text,
        canSteer,
      });
      handleSend({
        steer: action.steer,
        ...(action.fallbackToQueue ? { steerFallbackNotice: true } : {}),
      });
    }
  };

  const filePickRef = useRef(null);
  filePickRef.current = handleFilePick;

  const PRIO_PERM_LABELS = { default: '默认权限', acceptEdits: '接受编辑', plan: '计划', auto: '自动', bypassPermissions: '放任' };
  const pillsPrioRes = useMemo(() => buildStatusPillsPriorityAttrs({
    containerWidth: pendingPermCount > 0 && pillsWidth > 68 ? pillsWidth - 68 : pillsWidth,
    hasQueue: visibleQueueCount > 0,
    queueLabel: `排队 ${visibleQueueCount}`,
    hasXs: !chatMode && xsCount > 0,
    xsLabel: `跨会话 ${xsCount}`,
    hasMonitor: !chatMode,
    monitorLabel: '会话监控',
    hasTodo: !chatMode && todoTotal > 0,
    todoLabel: `待办 ${todoDone}/${todoTotal}`,
    hasPlan: !chatMode && visiblePlanCount > 0,
    planLabel: visiblePlanCount > 1 ? `计划 ${visiblePlanCount}` : '计划',
    hasGoal: Boolean((!chatMode && goal) || (chatMode && isActiveGoal)),
    goalLabel: '目标',
    prevCollapsedIds: pillsPrioCollapsedRef.current,
  }), [
    pendingPermCount,
    pillsWidth,
    visibleQueueCount,
    chatMode,
    xsCount,
    todoTotal,
    todoDone,
    visiblePlanCount,
    goal,
    isActiveGoal,
  ]);
  useEffect(() => {
    pillsPrioCollapsedRef.current = pillsPrioRes.collapsedIds;
  }, [pillsPrioRes]);

  const prioEffortLabel = EFFORT_LEVELS.find((e) => e.id === prioEffort)?.label || '';
  const prioPermLabel = Object.prototype.hasOwnProperty.call(PRIO_PERM_LABELS, prioPerm)
    ? PRIO_PERM_LABELS[prioPerm]
    : String(prioPerm || '');
  const prioProviderLabel = prioProviderCtx.isSessionBound
    ? (prioProviderCtx.bindingUnavailable ? '失效' : (prioProviderCtx.providerName || ''))
    : '';
  const prioProviderUnavailable = Boolean(prioProviderCtx.isSessionBound && prioProviderCtx.bindingUnavailable);
  const sessionPrioRes = useMemo(() => buildSessionComposerPriorityAttrs({
    containerWidth: composerToolsWidth,
    modelLabel: String(prioModel).replace(/\[1m\]/gi, '').trim() || '模型',
    has1m: /\[1m\]/i.test(prioModel),
    effortLabel: prioEffort ? prioEffortLabel : '',
    permLabel: prioPermLabel,
    providerLabel: prioProviderLabel,
    providerUnavailable: prioProviderUnavailable,
    sendLabel: working ? '停止' : '发送',
    extraFixedWidth: onBtwOpen ? 68 : 34,
    prevCollapsedIds: sessionPrioCollapsedRef.current,
  }), [
    composerToolsWidth,
    prioModel,
    prioEffort,
    prioEffortLabel,
    prioPermLabel,
    prioProviderLabel,
    prioProviderUnavailable,
    working,
    onBtwOpen,
  ]);
  useEffect(() => {
    sessionPrioCollapsedRef.current = sessionPrioRes.collapsedIds;
  }, [sessionPrioRes]);

  return (
    <div className="shrink-0">
      {editingResend && (
        <div className="px-6 pt-2">
          <div className="max-w-[var(--content-max)] mx-auto flex items-center justify-between gap-3 rounded-lg border border-accent/30 bg-accent/8 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-body">
            <span className="flex items-center gap-1.5">
              <Pencil size={14} /> 正在编辑重发 · 发送后才会回退到此处，历史尚未改动
            </span>
            <span className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">按 Esc 取消</span>
          </div>
        </div>
      )}
      {rcLocked && (
        <div className="px-6 pt-2">
          <div className="max-w-[var(--content-max)] mx-auto flex items-center justify-between gap-3 rounded-lg border cg-tone-ok px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            <span className="flex items-center gap-1.5">
              <Smartphone size={14} /> 已交给手机远程控制 · 输入框已锁定以避免双写
            </span>
            <button
              onClick={reclaimRemote}
              className="shrink-0 px-2 py-1 rounded-md bg-green-600 text-white hover:bg-green-700 transition-colors text-[length:var(--fs-ui)] leading-[1.2]"
            >
              收回控制
            </button>
          </div>
        </div>
      )}
    <div className="chat-input-shell px-4 pt-2 pb-3">
      <div ref={composerColRef} data-cgui="composer" data-composer-narrow={narrowComposer ? '1' : undefined} data-tour={paneIsActive ? 'section-composer' : undefined} className="max-w-[var(--content-max)] mx-auto relative">
        {/* r349 M3 / r355: 外层绝定栈（pointer-events: none 透明外扩区）+ 内层滚动层（非空态 pointer-events: auto 保障溢出滚条可拖拽且 padding 承接投影不裁角，空态经 :empty 归零不拦截背景点击） */}
        <div
          ref={drawerStackRef}
          data-testid="upward-drawer-stack"
          className="cgui-upward-drawer-stack"
        >
          <aside className="cgui-upward-drawer-scroll">
          {/* 1) 必答阻断态与可控状态（纯聊天模式强制保留显露防死锁） */}
          {!permFolded && (
            <PermissionPrompt
              sessionId={sessionId}
              tabIndex={tabIndex}
              onAutoContinue={onAutoContinue}
              onExecutePlan={() => {
                setPermissionMode('acceptEdits', permKey);
              }}
            />
          )}
          <CuAccessCard sessionId={sessionId} />

          {/* 排队列表迁入向上抽屉栈：点击「排队」胶囊向上展开，不推挤输入框 */}
          {!queueFolded && visibleQueueCount > 0 && (
            <div data-testid="queue-bar" className="rounded-xl bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body overflow-hidden">
              <div className="px-3 py-1.5 flex items-center gap-2 border-b border-canvas-deep bg-canvas-warm">
                <Send size={14} className="text-accent shrink-0" />
                <span className="text-ink-soft flex-1" title={QUEUE_BAR_NOTE}>
                  {queueItems.some((q) => q.steerState === 'needs-review' && q.holdReason)
                    ? '自动发送没有完成，已暂停后续队列'
                    : queueItems.some((q) => q.steerState === 'needs-review' || q.steerState === 'claiming')
                    ? '并入结果无法确认，已暂停后续队列'
                    : <><b data-testid="queue-count">{visibleQueueCount}</b> 条消息已排队 · 当前回复完成后自动发出</>}
                </span>
                {onAccelerate && (
                  <button
                    type="button"
                    onClick={onAccelerate}
                    disabled={!canSteer || firstSteerableIndex(queueItems) < 0}
                    className="px-2 py-0.5 rounded bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent-hover disabled:opacity-40 disabled:hover:bg-accent inline-flex items-center gap-1"
                    title={steerBlockTitle(canSteer, queueItems)}
                  >
                    <Zap size={14} className="shrink-0" />
                    <span>并入</span>
                  </button>
                )}
              </div>
              <ul className="divide-y divide-accent/10">
                {queueItems.map((q, i) => {
                  if (q.hidden) return null;
                  const label = q.text || q.opts?.displayText || '';
                  return (
                  <li key={q.queueId || `${q.queuedAt}-${i}`} data-testid="queue-item" className="px-3 py-1.5 flex items-start gap-2 group hover:bg-accent/5">
                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono shrink-0 mt-0.5">#{i + 1}</span>
                    <div className="flex-1 min-w-0">
                      <span className={`block truncate leading-snug ${isSteeringItem(q) ? 'text-ink-faint' : 'text-ink-soft'}`} title={label}>{label}</span>
                      {isSteeringItem(q) && (
                        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint inline-flex items-baseline gap-1" title={STEER_WAIT_NOTE}>
                          已并入当前回合，等待模型读到它
                          <ElapsedTime startedAt={q.delivery.at ?? q.queuedAt} />
                        </span>
                      )}
                      {isDelivered(q) && deliveryStatusText(q, reconcileBusyBy) && (
                        <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 whitespace-normal">{deliveryStatusText(q, reconcileBusyBy)}</span>
                      )}
                      {q.steerState === 'claiming' && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700">正在安全取回…</span>}
                      {q.steerState === 'kept' && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">已保留，不会自动发送</span>}
                      {q.steerState === 'bg-sending' && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700">正在自动发出…</span>}
                      {q.steerState === 'needs-review' && q.holdReason && (
                        <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 whitespace-normal">{holdReasonText(q.holdReason.code, q.holdReason.detail)}</span>
                      )}
                    </div>
                    <div className="shrink-0 flex items-center gap-0.5 opacity-60 group-hover:opacity-100 transition-opacity">
                      {q.steerState === 'needs-review' && (
                        <>
                          <button
                            onClick={() => claimQueueItem(q)}
                            className="px-2 py-1 hover:bg-accent/15 rounded text-[length:var(--fs-ui)] leading-[1.2] text-accent"
                            aria-label="取回为新消息"
                          >
                            取回为新消息
                          </button>
                          <button
                            type="button"
                            onClick={() => useStore.getState().settleSteer(permKey, q.queueId, 'kept')}
                            className="px-2 py-1 hover:bg-accent/15 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint"
                            aria-label="保留不发"
                          >
                            保留不发
                          </button>
                        </>
                      )}
                      {onEditFromQueue && !isAutoContinueItem(q) && !isSteerBarrier(q) && (!isDelivered(q) || q.delivery.state === 'queued') && (
                        <button
                          onClick={() => onEditFromQueue(q.queueId)}
                          className="p-1 hover:bg-accent/15 rounded"
                          title="取出到输入框重新编辑"
                        >
                          <Pencil size={14} className="text-accent" />
                        </button>
                      )}
                      {onRemoveFromQueue && (!isSteerBarrier(q) || q.steerState === 'needs-review')
                        && (!isDelivered(q) || q.delivery.state === 'queued' || q.delivery.state === 'reconcile') && (
                        <button
                          data-testid="queue-item-delete"
                          onClick={async () => {
                            if (isDelivered(q) && q.delivery.state === 'reconcile') {
                              const ok = await confirmDialog(QUEUE_NOTICE.reconcileDeleteConfirm, { danger: true, confirmText: '删除', cancelText: '取消' });
                              if (!ok) return;
                            } else if (q.steerState === 'needs-review' || q.steerState === 'kept') {
                              const ok = await confirmDialog(
                                '删除后不可恢复。若这条消息其实已被模型接收，删除不影响已进行的回合。确认删除？',
                                { danger: true },
                              );
                              if (!ok) return;
                            }
                            onRemoveFromQueue(q.queueId);
                          }}
                          className="p-1 hover:bg-[var(--cg-err-bg)] rounded"
                          title="从队列删除"
                        >
                          <X size={14} className="text-ink-faint hover:text-[var(--cg-err-ink)]" />
                        </button>
                      )}
                    </div>
                  </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* 纯聊天模式下若存在活跃 /goal 循环，点击「目标」胶囊后在向上抽屉中显露停止入口防失控 */}
          {chatMode && isActiveGoal && !goalFolded && (
            <GoalBar key={`goal-pure-${permKey || 'global'}`} permKey={permKey || 'global'} goal={goal} onSend={onSend} />
          )}

          {/* 2) 非阻断研发抽屉（纯聊天模式直接卸载，完整研发模式按胶囊状态展示） */}
          {!chatMode && (
            <>
              {!xsFolded && <XsInbox sessionId={sessionId} onSend={onSend} />}
              {!todoFolded && (
                <TodoPanel key={`todo-${permKey || 'global'}`} planKey={permKey || 'global'} todos={todos} plan={plan} plans={plans} isStreaming={isStreaming || agentsWorking || bgWorking} defaultExpanded />
              )}
              {!goalFolded && (
                <GoalBar key={`goal-${permKey || 'global'}`} permKey={permKey || 'global'} goal={goal} onSend={onSend} />
              )}
              <SessionMonitorDrawer
                open={monitorOpen}
                onClose={() => setMonitorOpen(false)}
                sessionId={sessionId}
                tabIndex={tabIndex ?? 0}
                groupStateBySessionRef={monitorGroupsBySessionRef}
              />
            </>
          )}
          </aside>
        </div>

        {/* Slash command dropdown(外观在 SlashCommandMenu.jsx,与首页共用) */}
        {showCommands && (
          <SlashCommandMenu
            commands={filteredCommands}
            selectedIndex={selectedIndex}
            provider={provider}
            isAnthropic={isAnthropic}
            native={slashNative}
            onPick={selectCommand}
          />
        )}

        {/* @ 引用选择器:文件 / 会话 两个 tab(Tab 键切换),把选中项作为上下文引用插入输入框 */}
        <AtRefPanel {...at.panelProps} />

        {/* CI-4/r63:无视觉模型下挂了图片 → 提前提示 */}
        {noVision && attachments.some((a) => a.kind === 'image') && (
          <div className="mb-2 px-2 flex items-center gap-1.5 text-[length:var(--fs-ui)] text-amber-700 font-body leading-snug">
            <AlertTriangle size={14} className="shrink-0" />
            <span>当前模型不支持图片（无视觉能力），发送时图片会被忽略、只发文本或文件；需要识图请切换到支持视觉的模型。</span>
          </div>
        )}
        <PendingAttachmentList
          attachments={attachments}
          onRemove={removeAttachment}
          onRetry={(attachment) => uploadAttachment(attachment.file, attachment.id)}
          onPreview={(attachment, displaySrc) => setZoomImage({ src: displaySrc || attachment.preview, name: attachment.name, path: attachment.path })}
        />
        {wsUntrusted && (
          <div data-testid="workspace-untrusted-hint" className="mb-2 px-2 flex items-center gap-2 text-[length:var(--fs-ui)] text-ink-muted font-body leading-snug">
            <span>此工作区未信任，发送前需确认。</span>
            <button type="button" onClick={() => { void ensureWorkspaceTrusted(atCwd); }} className="px-1.5 py-0.5 rounded border border-canvas-deep text-accent hover:bg-canvas-warm">信任此工作区</button>
          </div>
        )}
        {!wsUntrusted && mcpjsonHint && (
          <div className="mb-2 px-2 text-[length:var(--fs-ui)] text-ink-muted font-body leading-snug">{mcpjsonHint}</div>
        )}
        {attachmentError && (
          <div data-testid="attachment-error" role="alert" className="mb-2 px-2 text-[length:var(--fs-ui)] text-error font-body leading-snug">
            {attachmentError}
          </div>
        )}

        <ImageLightbox src={zoomImage?.src} name={zoomImage?.name} path={zoomImage?.path} onClose={() => setZoomImage(null)} />

        {suggestion && !isStreaming && !rcLocked && (
          <div className="mb-2 flex items-center gap-1 animate-fade-in">
            <button
              onClick={() => onSend?.(suggestion)}
              className="group min-w-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-accent/8 border border-accent/25 hover:bg-accent/15 transition-colors text-left"
              title={`点击发送:${suggestion}`}
            >
              <Sparkles size={14} className="text-accent shrink-0" />
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body truncate">{suggestion}</span>
              <kbd aria-hidden="true" className="shrink-0 px-1 py-px rounded border border-accent/25 bg-canvas/80 text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint">Tab</kbd>
            </button>
            <button
              onClick={() => {
                setText(suggestion);
                onDismissSuggestion?.();
                later(() => textareaRef.current?.focus(), 0);
              }}
              className="shrink-0 p-1.5 rounded-full cg-hover text-ink-faint hover:text-accent transition-colors"
              title="填入输入框编辑"
            >
              <Pencil size={14} />
            </button>
            <button
              onClick={() => onDismissSuggestion?.()}
              className="shrink-0 p-1.5 rounded-full cg-hover text-ink-faint hover:text-ink transition-colors"
              title="忽略此建议"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* r349 M3: 输入框上方统一状态胶囊条 —— 锁定单行不折行横向滚动（窄分屏零折行顶高）；
            纯聊天模式仅留必答阻断/排队/活跃目标停止胶囊 */}
        {(!chatMode || pendingPermCount > 0 || visibleQueueCount > 0 || isActiveGoal) && (
          <div
            ref={pillsRef}
            data-cgui="composer-status-pills"
            data-cgui-group="composer-pills"
            {...pillsPrioRes.attrs}
            className="cgui-composer-pills-scroll gap-1.5 mb-2"
          >
            {!chatMode && (
              <button
                type="button"
                data-testid="session-monitor-toggle"
                data-tour="session-monitor"
                onClick={() => {
                  setMonitorOpen((v) => {
                    const next = !v;
                    if (next) { setGoalFolded(true); setTodoFolded(true); setQueueFolded(true); }
                    return next;
                  });
                }}
                aria-expanded={monitorOpen}
                aria-label={monitorActiveTotal > 0 ? `会话监控（${monitorActiveTotal} 项运行中）` : '会话监控'}
                title={`会话监控（当前会话：${sessionActiveAgentsCount} 个活跃子智能体 / ${sessionActiveBgCount} 个后台任务 / ${sessionActiveSideBranchCount} 条活跃支线，共 ${sessionSideBranchCount} 条支线）`}
                className={`relative cgui-pill-btn md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1.5 transition-colors shrink-0 whitespace-nowrap ${
                  monitorActiveTotal > 0
                    ? 'border border-accent/50 bg-accent/10 text-accent font-medium hover:bg-accent/15'
                    : monitorOpen
                      ? 'bg-canvas-warm text-ink font-medium'
                      : 'text-ink-muted hover:text-ink hover:bg-canvas-warm/60'
                }`}
              >
                <Activity size={14} className="shrink-0" />
                <span className="cgui-pill-label whitespace-nowrap">会话监控</span>
                {monitorActiveTotal > 0 && (
                  <span
                    data-testid="session-monitor-badge"
                    className="absolute -top-1.5 -right-1.5 min-w-[16px] h-[16px] px-1 rounded-full bg-accent text-white text-[length:var(--fs-meta)] leading-[1.2] font-mono font-medium inline-flex items-center justify-center pointer-events-none shadow-xs"
                  >
                    {monitorBadgeText}
                  </span>
                )}
              </button>
            )}
            {((!chatMode && goal) || (chatMode && isActiveGoal)) && (
              <button
                type="button"
                onClick={() => {
                  setGoalFolded((v) => !v);
                }}
                aria-pressed={!goalFolded}
                aria-label={goalFolded ? '展开目标条 (/goal)' : '收起目标条 (/goal)'}
                title={goalFolded ? '展开目标条 (/goal)' : '收起目标条 (/goal)'}
                className={`cgui-pill-btn cgui-pill-goal md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1 transition-colors shrink-0 whitespace-nowrap ${
                  !goalFolded ? 'border border-accent/40 bg-accent/10 text-accent' : 'text-ink-muted hover:text-ink hover:bg-canvas-warm/60'
                }`}
              >
                <Target size={14} className="shrink-0" />
                <span className="cgui-pill-label-goal whitespace-nowrap">目标</span>
              </button>
            )}
            {!chatMode && visiblePlanCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setTodoFolded((v) => !v);
                }}
                aria-pressed={!todoFolded}
                aria-label={`已批准计划 (${visiblePlanCount})`}
                title={`已批准计划 (${visiblePlanCount}) — 点击切换展开/收起`}
                className={`cgui-pill-btn cgui-pill-plan md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1 transition-colors shrink-0 whitespace-nowrap ${
                  !todoFolded ? 'border border-accent/40 bg-accent/10 text-accent' : 'text-ink-muted hover:text-ink hover:bg-canvas-warm/60'
                }`}
              >
                <FileText size={14} className="shrink-0" />
                <span className="cgui-pill-label-plan whitespace-nowrap">计划{visiblePlanCount > 1 ? ` ${visiblePlanCount}` : ''}</span>
              </button>
            )}
            {!chatMode && todoTotal > 0 && (
              <button
                type="button"
                onClick={() => {
                  setTodoFolded((v) => !v);
                }}
                aria-pressed={!todoFolded}
                aria-label={`待办任务 ${todoDone}/${todoTotal}`}
                title={`待办任务 ${todoDone}/${todoTotal} — 点击切换展开/收起`}
                className={`cgui-pill-btn cgui-pill-todo md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1 transition-colors shrink-0 whitespace-nowrap ${
                  !todoFolded ? 'border border-accent/40 bg-accent/10 text-accent' : 'text-ink-muted hover:text-ink hover:bg-canvas-warm/60'
                }`}
              >
                <ClipboardList size={14} className="shrink-0" />
                <span className="cgui-pill-label-todo whitespace-nowrap">待办 <span className="font-mono tabular-nums">{todoDone}/{todoTotal}</span></span>
              </button>
            )}
            {!chatMode && xsCount > 0 && (
              <button
                type="button"
                onClick={() => setXsFolded((v) => !v)}
                aria-pressed={!xsFolded}
                aria-label={`跨会话待处理消息 (${xsCount})`}
                title={`跨会话待处理消息 (${xsCount}) — 点击一键收起/展开`}
                className={`cgui-pill-btn cgui-pill-xs md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1 transition-colors shrink-0 whitespace-nowrap ${
                  !xsFolded ? 'border border-accent/40 bg-accent/10 text-accent' : 'text-[var(--cg-warn-ink)] hover:bg-canvas-warm/60'
                }`}
              >
                <CornerLeftUp size={14} className="shrink-0" />
                <span className="cgui-pill-label-xs whitespace-nowrap">跨会话 <span className="font-mono tabular-nums">{xsCount}</span></span>
              </button>
            )}
            {visibleQueueCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setQueueFolded((v) => !v);
                }}
                aria-pressed={!queueFolded}
                aria-label={`排队消息 (${visibleQueueCount})`}
                title={`排队消息 (${visibleQueueCount}) — 点击切换展开/收起`}
                className={`cgui-pill-btn cgui-pill-queue md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1 transition-colors shrink-0 whitespace-nowrap ${
                  !queueFolded ? 'border border-accent/40 bg-accent/10 text-accent' : 'text-ink-muted hover:text-ink hover:bg-canvas-warm/60'
                }`}
              >
                <Clock size={14} className="shrink-0" />
                <span className="cgui-pill-label-queue whitespace-nowrap">排队 <span className="font-mono tabular-nums">{visibleQueueCount}</span></span>
              </button>
            )}
            {pendingPermCount > 0 && (
              <button
                type="button"
                onClick={() => setPermFolded((v) => !v)}
                aria-pressed={!permFolded}
                title={`待审批权限请求 (${pendingPermCount}) — 点击一键收起/展开`}
                className={`cgui-pill-btn md:h-7 h-6 px-2 text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1 transition-colors shrink-0 whitespace-nowrap ${
                  !permFolded ? 'border border-amber-500/60 bg-amber-500/15 text-amber-700 font-medium' : 'border border-amber-500 bg-amber-500 text-white font-medium animate-pulse'
                }`}
              >
                <Shield size={14} className="shrink-0" />
                <span className="whitespace-nowrap">审批 <span className="font-mono tabular-nums">{pendingPermCount}</span></span>
              </button>
            )}
          </div>
        )}

        {/* r349 M3: cds-card 16px 圆角悬浮一体笺 + 顶缘 6px 调高柄（38–220px，双击复位） */}
        <div
          data-cgui="composer-card"
          className={`chat-composer cgui-cds-card px-4 pt-1 pb-2.5 ${dragging ? 'ring-2 ring-accent/60' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="拖动调节输入框高度（双击恢复默认）"
            data-testid="composer-height-resizer"
            title="拖动调节输入框高度（38–220px，双击恢复默认）"
            className="cgui-composer-resizer -mx-2 mb-0.5"
            {...taResizerProps}
          />
          <ComposerFileInput inputRef={fileInputRef} onPickRef={filePickRef} />
          {!claimMode && <ComposerContextChips permKey={attKey} />}
          <textarea
            data-cgui="composer-input"
            data-tour={paneIsActive ? 'composer' : undefined}
            ref={textareaRef}
            value={text}
            onChange={handleTextChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={rcLocked ? '已交给手机远程控制 · 点上方「收回控制」解锁' : (dragging ? '松开以添加图片、PDF、Office 或文本…' : '输入消息... (/ 打开命令)')}
            disabled={disabled || rcLocked}
            rows={1}
            style={Number.isFinite(userTaHeight) ? { height: `${userTaHeight}px` } : undefined}
            className="w-full bg-transparent text-[0.875rem] text-ink placeholder-ink-faint resize-none focus:outline-none font-body leading-relaxed py-1 min-h-[38px] max-h-[220px]"
          />
          {/* r251/r277/r325/r381:工具行从左到右 [复合服务商+模型+思考强度][权限模式][附件][旁问] */}
          <div
            ref={sessionToolsRef}
            {...sessionPrioRes.attrs}
            className="cgui-composer-tools flex items-center gap-0.5 mt-1"
          >
            <ComposerProviderContext.Provider value={composerProviderCtx}>
            <ModelSelector compact permKey={permKey} tourAnchor={paneIsActive} drop="up" variant="composer" />
            </ComposerProviderContext.Provider>
            <PermissionModeSelector permKey={permKey} drop="up" tourAnchor={paneIsActive} />
            <button
              type="button"
              ref={attachBtnRef}
              data-cgui="attach-btn"
              data-tour={paneIsActive ? 'attach' : undefined}
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || rcLocked}
              className="shrink-0 h-8 w-8 rounded-full cg-hover text-ink-muted hover:text-accent flex items-center justify-center transition-colors disabled:opacity-50"
              title="添加附件（图片、PDF 或文件）"
            >
              <Paperclip size={16} />
            </button>
            {onBtwOpen && (
              <button
                type="button"
                ref={asideBtnRef}
                data-cgui="aside-btn"
                data-tour={paneIsActive ? 'aside' : undefined}
                onClick={onBtwOpen}
                className="shrink-0 h-8 w-8 rounded-full cg-hover text-ink-muted hover:text-accent flex items-center justify-center transition-colors relative"
                title="旁问（不打断当前工作、不写入会话历史）"
              >
                <MessagesSquare size={16} />
                {btwUnread > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 min-w-[16px] min-h-[16px] px-1 rounded-full bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] text-center font-mono">
                    {btwUnread > 9 ? '9+' : btwUnread}
                  </span>
                )}
              </button>
            )}
            <div className="cgui-composer-spacer flex-1 min-w-[8px]" />
            {isStreaming && onBackground && (
              <button
                onClick={onBackground}
                className="shrink-0 h-8 px-2.5 rounded-control bg-canvas-warm border border-canvas-deep cg-hover text-ink-soft flex items-center justify-center transition-colors text-[length:var(--fs-ui)] leading-[1.2] font-medium"
                title="本回合转入后台继续运行,完成后自动提示;期间可切换到其它会话"
              >
                <ArrowDownToLine size={14} />
              </button>
            )}
            {!working && bgSubagentCount > 0 && onStopBackground && (
              <button
                data-cgui="stop-background-btn"
                onClick={() => onStopBackground(sessionId)}
                className="shrink-0 h-8 px-2.5 rounded-control bg-canvas-warm border border-canvas-deep cg-hover text-ink-soft flex items-center justify-center gap-1.5 max-md:gap-0 transition-colors text-[length:var(--fs-ui)] leading-[1.2] font-medium"
                title="停止本会话所有后台子代理与 teammate。run_in_background 启动的 Bash 长任务不在范围内，需在进程管理中单独停止。"
              >
                <Square size={14} className="fill-current" />
                <span className="cgui-action-label max-md:hidden">停止后台 {bgSubagentCount}</span>
              </button>
            )}
            {working ? (
              <button
                data-cgui="stop-btn"
                onClick={onStop}
                disabled={stopping}
                className="shrink-0 h-8 px-3 max-md:px-2.5 rounded-control bg-ink/90 hover:bg-ink text-canvas flex items-center justify-center gap-1.5 max-md:gap-0 transition-colors text-[length:var(--fs-ui)] leading-[1.2] font-medium disabled:opacity-60 disabled:cursor-default"
                title={stopping ? '正在停止' : '停止生成'}
              >
                {stopping
                  ? <Loader2 size={14} className="animate-spin" />
                  : <Square size={14} className="fill-current" />}
                <span className="cgui-action-label max-md:hidden">{stopping ? '停止中' : '停止'}</span>
              </button>
            ) : (
              <button
                type="button"
                data-cgui="send-btn"
                onClick={() => handleSend()}
                disabled={sendingContext || !!attachmentBlockReason(attachments) || !canSendNow || disabled || rcLocked}
                className="btn-accent shrink-0 h-8 px-3.5 max-md:w-8 max-md:px-0 rounded-control text-[length:var(--fs-ui)] leading-[1.2] font-medium whitespace-nowrap inline-flex items-center justify-center gap-1.5 max-md:gap-0"
                title="发送"
                aria-label="发送"
              >
                <span className="cgui-action-label max-md:hidden whitespace-nowrap">{sendingContext ? '发送中' : '发送'}</span>
                {(disabled || sendingContext) ? (
                  <Loader2 size={16} className="animate-spin shrink-0" />
                ) : (
                  <Send size={16} className="shrink-0" />
                )}
              </button>
            )}
          </div>
        </div>

        {backgroundWorking && (
          <div className="mt-2 px-3 py-1.5 rounded-lg cg-tone-warn border flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            <Loader2 size={14} className="animate-spin shrink-0" />
            <span className="flex-1">
              这个会话仍在后台工作中 · 新内容会随生成自动追加
            </span>
          </div>
        )}

        <div className="mt-2 flex items-center justify-between gap-2 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body min-w-0">
          {cwd ? (
            <div
              data-testid="composer-branch-bar"
              className={`inline-flex items-center gap-1.5 min-w-0 truncate ${
                isWorktreeSession ? 'text-accent font-medium' : 'text-ink-faint'
              }`}
              title={gitBranch ? `${cwd} (${gitBranch})` : cwd}
            >
              {gitBranch || isWorktreeSession ? (
                <GitBranch size={14} className="shrink-0" />
              ) : (
                <FolderOpen size={14} className="shrink-0" />
              )}
              <span className="truncate font-mono">
                {isWorktreeSession
                  ? `独立分支${gitBranch ? ` · ${gitBranch}` : ''}`
                  : (gitBranch ? `${basenameFromPath(cwd)} · ${gitBranch}` : basenameFromPath(cwd))}
              </span>
            </div>
          ) : (
            <span />
          )}
          <span className="shrink-0 tracking-wide">
            本地运行 · 数据不离开设备
          </span>
        </div>
      </div>
    </div>
    </div>
  );
}, chatInputPropsEqual);
