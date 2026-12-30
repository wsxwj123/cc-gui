import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { AlertCircle, Bot, Loader2, ClipboardList, ShieldAlert, FormInput, MessageSquareWarning, ChevronDown, ChevronRight } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { MarkdownRenderer } from './MarkdownRenderer.jsx';
import { GenuiActionProvider } from '../genui/host/action-context.jsx';
import { isDangerousCommand, respondPermission, respondPermissionDetailed } from '../hooks/useWebSocket.js';
import { isActivatableTarget, isEditableTarget } from '../utils/escAction.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import {
  PLAN_REVIEW_FILL_COMMENTS_EVENT,
  mergePlanRefineFeedback,
} from '../utils/inlineComments.js';
import { UiSelect } from './UiSelect.jsx';
import { elicitFields, elicitMissing, buildElicitContent, initialElicitValues } from '../utils/elicitSchema.js';
import {
  isHandled,
  questionStatus,
  allHandled,
  firstUnhandled,
  othersHandled,
  clearSkippedQuestion,
  applyChoice,
  applyCustomInput,
  buildAskSubmission,
  resolveSkipAction,
} from '../utils/askQuestionState.js';
import { isAuditStreakReason } from '../../../server/utils/cli-strings.js';
import { SUBAGENT_MODEL_TIERS, sanitizeSubagentDisplayText } from '../../../server/utils/perm-shared.js';
import { sessionWhitelistAllows, batchWhitelistTargets } from '../utils/sessionAllow.js';

// plan 档不写持久规则的工具集(与服务端 chat.js WRITE_CLASS 对齐)。
const PLAN_WRITE_CLASS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

// 三张卡的键盘监听一律挂 window【冒泡阶段】。曾经改成捕获阶段抢在全局「Esc 停当前回合」
// 之前跑,但捕获相位上已经住着灯箱/全屏预览/右键菜单/速查等 8 个浮层监听,同节点同相位
// 互不设防、注册顺序定胜负 —— 卡片挂起时按 Esc 想关灯箱,结果浮层没关、工具反被误 deny。
// 现在改由全局监听侧让行:本窗格有挂起卡片时,那一击不走停止,留给卡片自己 deny
// (见 App.jsx 的 Esc effect)。
// 刻意保留的与 CLI 的差异:终端里权限卡 Esc = 拒绝【并结束整轮】;GUI 这里 Esc 只拒绝该
// 工具,回合继续(让"拒绝这一次、让它换个做法"能纯键盘完成)。要停整轮就再按一次 Esc。

// Color per tool family so the user's eye locks onto the risk class quickly.
function toolBadgeClass(name) {
  if (!name) return 'bg-canvas-deep text-ink-muted';
  const m = name.toLowerCase();
  if (m === 'bash') return 'cg-tone-warn';
  if (m === 'write') return 'cg-tone-err';
  if (m === 'edit' || m === 'notebookedit') return 'cg-tone-info';
  if (m === 'read') return 'cg-tone-ok';
  if (m.startsWith('webfetch') || m.startsWith('websearch')) return 'cg-tone-violet';
  return 'bg-canvas-deep text-ink-muted';
}

// Friendly headline label for the most common tools' primary input.
function primaryInputLabel(name) {
  const m = (name || '').toLowerCase();
  if (m === 'bash') return ['命令', 'command'];
  if (m === 'read' || m === 'write' || m === 'edit' || m === 'notebookedit') return ['文件', 'file_path'];
  if (m === 'glob') return ['Glob', 'pattern'];
  if (m === 'grep') return ['搜索', 'pattern'];
  if (m === 'webfetch') return ['URL', 'url'];
  if (m === 'websearch') return ['查询', 'query'];
  return ['输入', null];
}

function renderInput(toolName, input) {
  const [label, key] = primaryInputLabel(toolName);
  const primary = key && input?.[key];
  const rest = { ...(input || {}) };
  if (key) delete rest[key];
  return (
    <div className="space-y-1.5">
      {primary != null && (
        <>
          <div className="text-[0.75rem] text-ink-faint">{label}</div>
          <pre className="font-mono text-[0.8125rem] bg-canvas-warm border border-canvas-deep rounded px-2.5 py-2 whitespace-pre-wrap break-all text-ink max-h-32 overflow-y-auto">{String(primary)}</pre>
        </>
      )}
      {Object.keys(rest).length > 0 && (
        <details className="text-[0.75rem] text-ink-faint">
          <summary className="cursor-pointer hover:text-ink-muted select-none">其他参数 ({Object.keys(rest).length}) ▾</summary>
          <pre className="font-mono text-[0.75rem] bg-canvas-warm border border-canvas-deep rounded px-2.5 py-2 whitespace-pre-wrap break-all text-ink-muted mt-1.5 max-h-40 overflow-y-auto">{JSON.stringify(rest, null, 2)}</pre>
        </details>
      )}
      {primary == null && Object.keys(rest).length === 0 && (
        <div className="text-[0.8125rem] text-ink-faint">（无参数）</div>
      )}
    </div>
  );
}

// CLI 给出的「为什么弹这张卡」。SDK canUseTool 第三参 decisionReason 原样透传到
// permission:request 广播(server/routes/permissions.js),此前前端完全没渲染 —— 用户
// 看到的只有工具名和参数,判断不了是规则命中、沙箱越界还是分类器上交。
// sdk.d.ts 声明为 string,但它直接来自 CLI 的 decision_reason,不排除对象形态;
// 取不出可读文本就整行不显示,绝不渲染成 [object Object]。
// r151a:自动审核连续拦下多次后,CLI 把这次调用交给宿主 —— 原因之前加一行中文说明(INTERFACE Y.3.4)。
const ESC_CHAR = String.fromCharCode(27);
const BEL_CHAR = String.fromCharCode(7);
const ANSI_OSC_RE = new RegExp(`${ESC_CHAR}\\][^${BEL_CHAR}${ESC_CHAR}]*(?:${BEL_CHAR}|${ESC_CHAR}\\\\)`, 'g');
const ANSI_OSC_UNTERMINATED_RE = new RegExp(`${ESC_CHAR}\\][^${BEL_CHAR}${ESC_CHAR}]*$`, 'g');
const ANSI_CSI_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const ANSI_OTHER_ESC_RE = new RegExp(`${ESC_CHAR}[@-Z\\\\-_]`, 'g');
const INVISIBLE_CTRL_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
  'g',
);
function stripAnsiText(text) {
  return String(text || '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_OSC_UNTERMINATED_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OTHER_ESC_RE, '')
    .replace(INVISIBLE_CTRL_RE, '');
}

function DecisionReason({ reason }) {
  const raw = typeof reason === 'string' ? reason : (typeof reason?.reason === 'string' ? reason.reason : '');
  const text = stripAnsiText(raw);
  if (!text.trim()) return null;
  return (
    <>
      {isAuditStreakReason(text) && (
        <div data-testid="perm-audit-streak" className="text-[0.75rem] text-amber-700 leading-snug mb-1">自动审核已连续拦下多次操作，这一次由你决定。</div>
      )}
      <div className="text-[0.75rem] text-ink-faint leading-snug mb-2">原因：{text}</div>
    </>
  );
}

// 排队 pill 与折叠态标题行共用的一句摘要:取该工具最主要的那个参数。
const inputSummary = (r) => String(
  r?.toolInput?.command || r?.toolInput?.file_path || r?.toolInput?.url
  || r?.toolInput?.pattern || r?.toolInput?.query || '',
);

// ── r92 折叠「折正文留按钮」两件套(六张待应答卡共用) ───────────────────────
// 折叠只把【可滚动正文】的高度收到 0(grid-template-rows 1fr→0fr 过渡,照 VS Code 的
// chat-confirmation-widget-collapsible),标题行与操作按钮行原样保留 —— 折叠态下
// Enter/Esc/允许/拒绝的语义与展开态逐字相同,键盘让行(escAction)一行不用改。
// 正文必须【保持挂载】:卸载会把用户填到一半的计划修改意见 / 多题答案 / remember 选择
// 一并丢掉(与渲染点 key={mine[0].id} 同源的不变量,check-r55-perm-sticky 锁着)。
// 用 grid 0fr 而非 display:none,是因为 display:none 不可过渡;两者同样保持挂载。
// 折叠态由【每张卡自己】的 useState(false) 持有:不落盘、不跨卡共享 —— 渲染点的
// key={mine[0].id} 让换请求即重挂载,于是每张新卡必从展开开始(权限卡是阻塞回合的
// 闸门,继承上一张的折叠等于默认藏起一件必须做的事);分屏两窗格也各自独立。
// inert:折叠态里的输入控件不该还能被 Tab 进去(React 19 原生支持该布尔属性)。
function CardBody({ collapsed, className = '', children }) {
  return (
    <div
      className={`grid flex-1 min-h-0 transition-[grid-template-rows] duration-[180ms] ease-[cubic-bezier(.2,0,0,1)] motion-reduce:transition-none ${collapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]'}`}
      inert={collapsed}
    >
      {/* 裁剪层自身不带 padding:0fr 行下 padding 不随高度归零,会在标题行下留一条残边。 */}
      <div className="min-h-0 overflow-y-auto">
        <div className={`px-4 py-3 ${className}`}>{children}</div>
      </div>
    </div>
  );
}

// 标题行右端:展开态显示各卡原有的 cwd / MCP 服务器名 / 题号点(children),折叠态换成
// 一句摘要(说清这张卡在等什么决定),末尾是折叠开关 —— 普通 button,可 Tab 到达。
function CardHeadTail({ collapsed, onToggle, summary, children }) {
  return (
    <>
      {collapsed
        ? (summary ? <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[55%]" title={summary}>{summary}</div> : null)
        : children}
      <button
        type="button"
        data-testid="perm-collapse"
        onClick={onToggle}
        aria-expanded={!collapsed}
        title={collapsed ? '展开正文' : '折叠正文'}
        className="shrink-0 w-7 h-7 -m-1 rounded flex items-center justify-center text-ink-faint hover:text-ink hover:bg-canvas-deep"
      >
        {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
      </button>
    </>
  );
}

// Plan-mode review card. Triggered by ExitPlanMode tool_use which our hook
// intercepts like any other PreToolUse.
//
// Approve ("按计划执行") → onApprove: we DENY the ExitPlanMode (with an
// "approved, end the turn" reason) so the headless planning turn stops cleanly
// instead of looping — empirically, `claude -p --permission-mode plan` cannot
// transition out of plan mode in-process, so allowing ExitPlanMode just makes
// the model spin trying to re-confirm. The caller then re-spawns a fresh
// acceptEdits turn to actually execute the approved plan.
// Refine → CLI sees a `deny` with the feedback as `reason`, AI revises the
// plan and re-emits ExitPlanMode. Cancel → plain deny.
// 分屏④:每个 pane 的 ChatInput 各渲染一个 hydrate=true 的 PermissionPrompt,卡片的
// keydown 挂 window → 一击 Esc/Enter 会同时被非活动窗格的卡片吃掉(用户从未对它表态,
// 却被 deny/approve;双 pane 同挂卡时更是齐 deny)。整只 handler 按窗格身份门控,与
// App.jsx esc effect 的 paneIsActive 守卫同构。tabIndex=null(无身份的调用方,如手机/
// 单屏旧路径)保持原行为;单屏 activeTabIndex 恒 0,零回归。
const paneHasKeyboard = (tabIndex) =>
  tabIndex == null || useStore.getState().activeTabIndex === tabIndex;

// r147 K4:卡片里的表单控件(输入框 / 下拉 / 勾选框 / 数字框)上按 Esc = 退出该控件,并就地截断。
// 卡片自己的 window 级键盘监听跳过可编辑目标("交给控件自己处理"),会话级 Esc 监听也不让行给可编辑
// 目标 —— 两边都不接,这一击就落到会话级的停止分支:整轮被停、卡片被清。挂在每张卡的根节点 onKeyDown
// 上,一处覆盖卡内所有控件(React 的 stopPropagation 会连带截断原生冒泡,window 上的监听收不到)。
// 退出后焦点回到页面,再按一次 Esc 才是卡片自己的「拒绝 / 取消」。组字中的 Esc 是取消候选词,不算。
// 计划卡的修改意见框另有自己的 Esc(收起意见框),在它自己的 onKeyDown 里处理并截断,不会走到这里。
function exitControlOnEsc(e) {
  if (e.key !== 'Escape' || e.repeat || isImeReactKeydown(e) || !isEditableTarget(e.target)) return;
  if (document.querySelector('[data-cgui-popover-open="1"]')) return;
  e.preventDefault();
  e.stopPropagation();
  e.target.blur?.();
}

function PlanReviewCard({ req, onResolve, onApprove, processing, position, hydrate, tabIndex }) {
  const plan = String(req.toolInput?.plan || '').trim();
  const [collapsed, setCollapsed] = useState(false);   // r92 折叠态:只属于这张卡,见 CardBody
  // 折叠态摘要:计划标题(首个非空行去掉 markdown 井号),与 TodoPanel 的 PlanBlock 同口径。
  const summary = (plan.split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '').trim();
  const [feedback, setFeedback] = useState('');
  const [showRefine, setShowRefine] = useState(false);
  const cardRef = useRef(null);
  const textareaRef = useRef(null);

  // r375: 接收产物面板「带回计划审查卡」评论回填事件，展开修改框、安全合并并聚焦滚动到位，不触发审批/拒绝。
  useEffect(() => {
    const onFillComments = (e) => {
      const d = e?.detail;
      if (!d || typeof d.text !== 'string' || !d.text.trim()) return;
      if (d.reqId && d.reqId !== req.id) return;
      if (!d.reqId && d.sessionId && req.sessionId && d.sessionId !== req.sessionId) return;
      setCollapsed(false);
      setShowRefine(true);
      setFeedback((prev) => mergePlanRefineFeedback(prev, d.text));
      d.onHandled?.({ ok: true, reqId: req.id });
      requestAnimationFrame(() => {
        cardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        textareaRef.current?.focus?.();
      });
    };
    window.addEventListener(PLAN_REVIEW_FILL_COMMENTS_EVENT, onFillComments);
    return () => window.removeEventListener(PLAN_REVIEW_FILL_COMMENTS_EVENT, onFillComments);
  }, [req.id, req.sessionId]);

  const handleOpenPlanInArtifacts = () => {
    const detail = {
      sessionId: req.sessionId || null,
      artifactId: 'plan:session',
      ts: Date.now(),
    };
    window.__cguiPendingArtifactSelect = detail;
    window.dispatchEvent(new CustomEvent('cgui:open-panel', {
      detail: { id: 'artifacts', panel: 'artifacts', forceOpen: true },
    }));
    window.dispatchEvent(new CustomEvent('cgui:artifacts-select', { detail }));
  };
  useEffect(() => {
    // BK-1:同一会话可同时挂多个 PermissionPrompt(母会话 ChatInput + 子代理视图
    // SubagentView)。两个实例都绑 window keydown → 按一次键 respond 两次(Enter
    // 重复 onExecutePlan 更危险)。键盘只在主实例(hydrate=true)绑;子代理那张
    // hydrate=false 只能点按钮,共享 store 单次解析。
    if (!hydrate) return;
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      const t = e.target;
      if (isEditableTarget(t)) return; // 口径统一在 utils/escAction.js
      if (e.key === 'Enter') {
        if (isActivatableTarget(t)) return; // 焦点在按钮 / 链接上:Enter 归控件自己(如「拒绝」的原生激活),不抢成肯定动作(r147 K3)
        e.preventDefault(); onApprove(req);
      }
      else if (e.key === 'Escape') { e.preventDefault(); onResolve(req, 'deny', '用户取消计划'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, req, onResolve, onApprove]);

  const submitRefine = () => {
    onResolve(req, 'deny', feedback.trim() || '请修改计划');
  };

  return (
    // 审计批E1:卡壳 bg-white→bg-canvas、头带固定浅色 X-50/60→半透明 X-500/10 —— 深色
    // 主题下 text-ink 是浅色,压在固定浅底上不可读;半透明染色叠在主题 canvas 上明暗都成立。
    <div ref={cardRef} data-cgui="permission-card" onKeyDown={exitControlOnEsc} className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative">
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-blue-500/10">
        <div className="w-6 h-6 rounded-md cg-tone-info flex items-center justify-center shrink-0">
          <ClipboardList size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex-1">
          Claude 完成了计划，请审查
        </div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          {req.cwd && (
            <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[40%]" title={req.cwd}>
              {req.cwd}
            </div>
          )}
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed} className="bg-canvas-warm">
        {/* B4 显式只读退出(PLAN §1.3.2 / INTERFACE §3.4):权限确认弹层是只读面 —— 这里
            渲染的是**待批准的计划正文**,不是用户的操作面。带 action 的控件呈禁用态。 */}
        <GenuiActionProvider value={null}>
          <MarkdownRenderer content={plan || '(空计划)'} />
        </GenuiActionProvider>
      </CardBody>
      {showRefine && (
        <div className="px-4 py-2.5 border-t border-canvas-deep bg-amber-500/10 space-y-2">
          <textarea
            ref={textareaRef}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              // 与输入框一致:Cmd/Ctrl+Enter 提交修改意见,裸 Enter 换行。stopPropagation
              // 防冒泡到卡片 window 级 Enter 监听(那个会触发"按计划执行")。
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeReactKeydown(e)) {
                e.preventDefault();
                e.stopPropagation();
                if (feedback.trim() && !processing) submitRefine();
              }
              // r147 K4:Esc = 取消本次输入(收起意见框,同下方「取消」按钮),就地截断(理由见
              // exitControlOnEsc;这里比通用处理多一步收起意见框)。组字中的 Esc 是取消候选词,不算。
              else if (e.key === 'Escape' && !isImeReactKeydown(e)) {
                e.preventDefault();
                e.stopPropagation();
                setShowRefine(false);
                setFeedback('');
              }
            }}
            placeholder="告诉 Claude 该如何修改这份计划...（⌘/Ctrl+Enter 提交）"
            rows={3}
            autoFocus
            className="w-full text-[0.8125rem] font-body px-2.5 py-2 rounded border border-canvas-deep bg-canvas text-ink resize-none"
          />
          <div className="flex items-center gap-2">
            <button
              onClick={() => { setShowRefine(false); setFeedback(''); }}
              className="text-[0.75rem] text-ink-muted hover:text-ink px-2 py-1"
            >取消</button>
            <button
              disabled={!feedback.trim() || processing}
              onClick={submitRefine}
              className="ml-auto px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50"
            >提交修改意见</button>
          </div>
        </div>
      )}
      {!showRefine && (
        <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
          <button
            type="button"
            data-testid="plan-review-open-artifacts-btn"
            onClick={handleOpenPlanInArtifacts}
            className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-accent hover:bg-accent-subtle transition-colors"
            title="在右侧产物面板查看计划并进行行内批注"
          >在产物面板批注</button>
          <button
            disabled={processing}
            onClick={() => setShowRefine(true)}
            className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep"
            title="附上修改意见，让 AI 重写计划"
          >需要修改</button>
          <button
            disabled={processing}
            onClick={() => onResolve(req, 'deny', '用户取消计划')}
            className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep"
            title="Esc"
          >取消</button>
          <button
            disabled={processing}
            onClick={() => onApprove(req)}
            className="ml-auto px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-1.5"
            title="Enter"
          >
            {processing && <Loader2 size={11} className="animate-spin" />}
            按计划执行 ↵
          </button>
        </div>
      )}
    </div>
  );
}

// AskUserQuestion picker. The CLI can't run this tool in headless mode, so the
// GUI collects the choice and feeds it back via onAnswer (a deny whose reason is
// the answer). toolInput.questions = [{ question, header, options:[{label,
// description}], multiSelect? }].
// 逐题显示(Claude Desktop 风格):一次只渲染一个问题,单选点中即自动跳下一题;
// back/next 可前后查看修改;末题答完提交。此前全部问题一次性堆叠,卡片高达 68vh
// 盖住 AI 回复正文(用户报告"看不见正文")。
// 高度:分屏为左右并排(窗格全高),故 vh=窗格高。卡片上限 42vh,加下方输入框≈窗格下半,
// 正文保留上半(用户要求"只占会话窗口下二分之一",不论是否分屏)。卡片内部超出则自身滚动。
function AskQuestionCard({ req, onAnswer, processing, position, hydrate, tabIndex }) {
  const questions = Array.isArray(req.toolInput?.questions) ? req.toolInput.questions : [];
  const [collapsed, setCollapsed] = useState(false);   // r92 折叠态:只属于这张卡,见 CardBody
  const [picks, setPicks] = useState({});    // qi -> string | string[]
  const [customs, setCustoms] = useState({}); // qi -> free text
  const [skipped, setSkipped] = useState({}); // qi -> boolean (r351 单题跳过态)
  const [qi, setQi] = useState(0);           // 当前显示第几题
  const total = questions.length;
  const isLast = qi >= total - 1;

  const readyToSubmit = allHandled(questions, picks, customs, skipped);
  const nextUnhandledIndex = firstUnhandled(questions, picks, customs, skipped);

  // 单题自动提交的延迟 timer 存 ref:120ms 窗口内改选/取消选中/点跳过时先取消旧 timer,
  // 否则先到的 timer 会提交"不是用户最后所见"的选择(fable 审查项)。
  const autoSubmitRef = useRef(null);
  const cancelAutoSubmit = () => { if (autoSubmitRef.current) { clearTimeout(autoSubmitRef.current); autoSubmitRef.current = null; } };
  useEffect(() => cancelAutoSubmit, []); // 卸载兜底
  const advanceRef = useRef(null); // 选中即跳下一题的 150ms 延迟,卸载兜底
  const cancelAdvance = () => { if (advanceRef.current) { clearTimeout(advanceRef.current); advanceRef.current = null; } };
  useEffect(() => cancelAdvance, []);

  const goTo = (nextIndex) => {
    cancelAutoSubmit();
    cancelAdvance();
    setQi(nextIndex);
  };

  const dispatchSubmission = (submission) => {
    if (submission.mode === 'allow') {
      onAnswer(req, submission.text, submission.structured);
    } else {
      onAnswer(req, submission.text);
    }
  };

  // pOv/cOv/sOv 允许用"刚点选还没进 state 的值"直接提交(单题点选即交,
  // setState 异步,读 state 会拿到旧值)。
  const submit = (pOv, cOv, sOv) => {
    cancelAutoSubmit(); // 手动提交(Enter/按钮)抢先时取消在途的 120ms 自动提交,防同一 req 双发
    cancelAdvance();
    if (processing) return;
    const curPicks = pOv ?? picks;
    const curCustoms = cOv ?? customs;
    const curSkipped = sOv ?? skipped;
    if (!allHandled(questions, curPicks, curCustoms, curSkipped)) {
      const missing = firstUnhandled(questions, curPicks, curCustoms, curSkipped);
      if (missing >= 0) setQi(missing);
      return;
    }
    dispatchSubmission(buildAskSubmission(questions, curPicks, curCustoms, curSkipped));
  };

  const skipCurrent = () => {
    cancelAutoSubmit();
    cancelAdvance();
    if (processing) return;
    const outcome = resolveSkipAction(questions, qi, picks, customs, skipped);
    setPicks(outcome.picks);
    setCustoms(outcome.customs);
    setSkipped(outcome.skipped);
    if (outcome.action === 'submit') {
      dispatchSubmission(outcome.submission);
    } else if (outcome.action === 'advance' || outcome.action === 'jump') {
      setQi(outcome.nextIndex);
    }
  };

  const choose = (label, multi) => {
    cancelAutoSubmit();
    cancelAdvance(); // 连点选项:旧跳转 timer 一并清,不与新选择竞态
    const { picks: nextPicks, skipped: nextSkipped, wasSelected } = applyChoice(qi, label, multi, picks, skipped);
    setPicks((prev) => applyChoice(qi, label, multi, prev, skipped).picks);
    setSkipped((prev) => clearSkippedQuestion(qi, prev));
    // 单选点选项即提交(免再点"提交"按钮),稍延迟让选中态可见。触发条件:
    //  · 单题;或 · 多题走到最后一题、且其它题都已处理(已回答或已跳过)——「看最后一题的选择即交」。
    // 多选不适用(要连选多个);取消选中不提交;已有自定义文本时一并带上。
    // 前面有未处理题时 othersDone=false → 不自动提交,停在末题,提交按钮因 !readyToSubmit 保持灰色提示。
    const othersDone = othersHandled(questions, qi, nextPicks, customs, nextSkipped);
    if (!multi && !wasSelected && (total === 1 || (isLast && othersDone))) {
      autoSubmitRef.current = setTimeout(() => submit(nextPicks, customs, nextSkipped), 120);
      return;
    }
    // 单选选中即跳下一题(取消选中/多选/末题不跳),稍延迟让选中态可见
    if (!multi && !wasSelected && !isLast) advanceRef.current = setTimeout(() => setQi((i) => Math.min(i + 1, total - 1)), 150);
  };

  useEffect(() => {
    if (!hydrate) return; // BK-1:键盘只在主实例绑,避免子代理视图重复 respond
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      const t = e.target;
      if (isEditableTarget(t)) return; // 口径统一在 utils/escAction.js
      if (e.key === 'Enter') {
        e.preventDefault();
        // 非末题:当前题已处理(已回答或已跳过) → 下一题;末题:全处理完 → 提交(submit 内部自带守门,
        // 未处理完会跳到第一个未处理题,Enter 永不沉默)。
        if (!isLast && isHandled(qi, picks, customs, skipped)) goTo(qi + 1);
        else if (isLast) submit();
      } else if (e.key === 'ArrowLeft' && qi > 0) { e.preventDefault(); goTo(qi - 1); }
      else if (e.key === 'ArrowRight' && !isLast) { e.preventDefault(); goTo(qi + 1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, qi, isLast, readyToSubmit, processing, picks, customs, skipped]);

  const q = questions[qi] || {};
  const multi = !!q.multiSelect;
  const opts = Array.isArray(q.options) ? q.options : [];
  const currentSkipped = questionStatus(qi, picks, customs, skipped) === 'skipped';
  // 折叠态摘要:选项被藏起来时,标题行至少要说清现在在问第几题、问的是什么。
  const summary = total ? `第 ${qi + 1}/${total} 题：${q.question || ''}` : '';

  return (
    <div onKeyDown={exitControlOnEsc} className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative">
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-violet-500/10">
        <div className="w-6 h-6 rounded-md cg-tone-violet flex items-center justify-center shrink-0">
          <AlertCircle size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex-1">Claude 需要你的选择</div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          {total > 1 && (
            <div className="flex items-center gap-1" title="深紫为当前题，浅紫为已回答，琥珀色为已跳过，灰色为未处理">
              {questions.map((_, i) => {
                const st = questionStatus(i, picks, customs, skipped);
                const stLabel = st === 'answered' ? '已回答' : st === 'skipped' ? '已跳过' : '未处理';
                const dotCls = i === qi
                  ? (st === 'skipped' ? 'bg-violet-600 ring-1 ring-offset-1 ring-amber-500/80' : 'bg-violet-600')
                  : st === 'answered'
                    ? 'bg-violet-300'
                    : st === 'skipped'
                      ? 'bg-amber-400'
                      : 'bg-canvas-deep';
                return (
                  <button
                    key={i}
                    type="button"
                    onClick={() => goTo(i)}
                    className={`w-1.5 h-1.5 rounded-full transition-colors ${dotCls}`}
                    title={`第 ${i + 1} 题（${i === qi ? '当前，' : ''}${stLabel}）`}
                    aria-label={`第 ${i + 1} 题（${i === qi ? '当前，' : ''}${stLabel}）`}
                  />
                );
              })}
            </div>
          )}
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed} className="space-y-2">
        {(q.header || currentSkipped) && (
          <div className="flex items-center gap-2 flex-wrap">
            {q.header && <div className="text-[0.75rem] uppercase tracking-wide text-ink-faint">{q.header}</div>}
            {currentSkipped && (
              <span
                data-testid="ask-question-skipped-badge"
                className="inline-flex items-center px-1.5 py-0.5 rounded border cg-tone-warn text-[0.75rem] font-medium font-body"
              >
                已跳过（重选或输入可覆盖）
              </span>
            )}
          </div>
        )}
        <div className="text-[0.8125rem] text-ink font-medium">{q.question}{multi && <span className="text-ink-faint font-normal">（可多选）</span>}</div>
        <div className="grid gap-1.5">
          {opts.map((o, oi) => {
            const label = typeof o === 'string' ? o : (o?.label ?? '');
            const desc = typeof o === 'object' ? o?.description : null;
            const p = picks[qi];
            const sel = multi ? (Array.isArray(p) && p.includes(label)) : p === label;
            return (
              <button
                key={oi}
                disabled={processing}
                onClick={() => choose(label, multi)}
                className={`text-left px-3 py-2 rounded-lg border text-[0.8125rem] transition-colors disabled:opacity-50 ${
                  sel ? 'border-violet-400 bg-violet-500/15 text-ink' : 'border-canvas-deep bg-canvas-warm text-ink-soft hover:bg-canvas-deep'
                }`}
              >
                <span className="font-medium">{label}</span>
                {desc && <span className="block text-[0.75rem] text-ink-faint mt-0.5">{desc}</span>}
              </button>
            );
          })}
          <input
            type="text"
            value={customs[qi] || ''}
            onChange={(e) => {
              const val = e.target.value;
              cancelAutoSubmit();
              setCustoms((prev) => applyCustomInput(qi, val, prev, skipped).customs);
              if (val.trim()) setSkipped((prev) => clearSkippedQuestion(qi, prev));
            }}
            onKeyDown={(e) => {
              // 输入框内 Enter:末题(含单题)直接提交,非末题已处理则下一题 —— 与窗口级
              // Enter 语义一致(窗口级 handler 刻意忽略 INPUT,这里补上)。
              // 输入法上屏的那一下 Enter(WebKit 上 keyCode 229)不是提交(r147 K2)。
              if (e.key !== 'Enter' || processing || isImeReactKeydown(e)) return;
              e.preventDefault();
              if (isLast) submit();
              else if (isHandled(qi, picks, customs, skipped)) goTo(qi + 1);
            }}
            placeholder={total === 1 ? '或自定义回答,回车提交…' : '或自定义回答…'}
            className="mt-0.5 text-[0.8125rem] font-body px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-ink"
          />
        </div>
      </CardBody>
      <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
        <button
          disabled={processing}
          onClick={skipCurrent}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
          title={total > 1 ? '跳过当前这一题（保留其他题回答）' : '跳过此问题'}
        >跳过</button>
        {total > 1 && (
          <>
            <span className="ml-auto text-[0.75rem] text-ink-faint font-body">{qi + 1} / {total}</span>
            <button
              disabled={processing || qi === 0}
              onClick={() => goTo(qi - 1)}
              className="px-2.5 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-40"
              title="上一题（←）"
            >← 上一题</button>
          </>
        )}
        {!isLast ? (
          <button
            disabled={processing}
            onClick={() => goTo(qi + 1)}
            className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-violet-600 hover:bg-violet-700 disabled:opacity-50"
            title="下一题（→ / Enter）"
          >下一题 →</button>
        ) : (
          <button
            disabled={processing || !readyToSubmit}
            onClick={() => submit()}
            className={`${total > 1 ? '' : 'ml-auto '}px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-violet-600 hover:bg-violet-700 disabled:opacity-50 inline-flex items-center gap-1.5`}
            title={readyToSubmit ? 'Enter' : (nextUnhandledIndex >= 0 ? `第 ${nextUnhandledIndex + 1} 题还未处理` : '暂无可提交的问题')}
          >
            {processing && <Loader2 size={11} className="animate-spin" />}
            提交 ↵
          </button>
        )}
      </div>
    </div>
  );
}

// 越界访问卡:SDK 沙箱边界(additionalDirectories)外的路径经 canUseTool 第三参
// blockedPath 透出。仅本次允许=单次放行;授权此目录=addDirectories(默认本会话,
// 勾选后永久写入 settings.json,与 CLI /add-dir 及 permissions.additionalDirectories 同源)。
function BoundaryCard({ req, onResolve, onAuthorizeDir, processing, position, hydrate, tabIndex }) {
  const [permanent, setPermanent] = useState(false);
  // r225 安全修复三:服务端算好的「授权此目录」实际授权目录;根目录或家目录不允许整体授权(按钮不可点,只能仅本次允许)。
  const authDirs = Array.isArray(req.authDirs) ? req.authDirs.filter((d) => typeof d === 'string' && d) : [];
  const dirRefused = req.authDirRefused === true;
  // r241-3:删除类强制确认越界卡默认只允许本次,避免回车直接授权整个外部目录。
  const isForced = req.forcedConfirm === true || isDangerousCommand(req);
  const [collapsed, setCollapsed] = useState(false);   // r92 折叠态:只属于这张卡,见 CardBody
  const summary = String(req.blockedPath || ''); // 折叠态摘要:越界路径就是这张卡要裁决的对象
  useEffect(() => {
    if (!hydrate) return; // BK-1:键盘只在主实例绑,避免子代理视图重复 respond
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      const t = e.target;
      if (isEditableTarget(t)) return; // 口径统一在 utils/escAction.js
      if (e.key === 'Enter') {
        if (isActivatableTarget(t)) return; // 焦点在按钮 / 链接上:Enter 归控件自己(如「拒绝」的原生激活),不抢成肯定动作(r147 K3)
        e.preventDefault();
        if (isForced) onResolve(req, 'allow'); // r241-3:强制确认越界卡回车仅放行本次,不扩大可访问范围
        else if (!dirRefused) onAuthorizeDir(req, permanent); // r225:根目录 / 家目录不允许整体授权,Enter 不代点
      }
      else if (e.key === 'Escape') { e.preventDefault(); onResolve(req, 'deny'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, req, permanent, onResolve, onAuthorizeDir, dirRefused, isForced]);

  return (
    <div onKeyDown={exitControlOnEsc} className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative">
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-rose-500/10">
        <div className="w-6 h-6 rounded-md cg-tone-err flex items-center justify-center shrink-0">
          <ShieldAlert size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex items-center gap-1 flex-1 min-w-0">
          <span className="shrink-0">Claude 想访问工作目录之外的路径</span>
          <span className={`px-1.5 py-0.5 rounded font-mono text-[0.75rem] ml-1 ${toolBadgeClass(req.toolName)}`}>
            {req.toolName}
          </span>
        </div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          {req.cwd && (
            <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[40%]" title={req.cwd}>
              {req.cwd}
            </div>
          )}
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed} className="space-y-2">
        <DecisionReason reason={req.decisionReason} />
        <div>
          <div className="text-[0.75rem] text-ink-faint">越界路径</div>
          <pre className="font-mono text-[0.8125rem] bg-rose-500/10 border border-rose-400/40 rounded px-2.5 py-2 whitespace-pre-wrap break-all text-ink mt-1">{String(req.blockedPath)}</pre>
        </div>
        {authDirs.length > 0 && (
          <div data-testid="boundary-auth-dir">
            <div className="text-[0.75rem] text-ink-faint">「授权此目录」将授权</div>
            <pre className="font-mono text-[0.8125rem] bg-canvas-warm border border-canvas-deep rounded px-2.5 py-2 whitespace-pre-wrap break-all text-ink mt-1">{authDirs.join('\n')}</pre>
          </div>
        )}
        {renderInput(req.toolName, req.toolInput)}
      </CardBody>
      <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
        <label className="flex items-center gap-1.5 text-[0.75rem] text-ink-muted mr-auto cursor-pointer select-none" title="写入 ~/.claude/settings.json 的 permissions.additionalDirectories，终端 CLI 同样生效">
          <input
            type="checkbox"
            className="rounded accent-accent"
            checked={permanent}
            onChange={(e) => setPermanent(e.target.checked)}
          />
          永久授权（写入 settings.json）
        </label>
        <button
          disabled={processing}
          onClick={() => onResolve(req, 'deny')}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
          title="Esc"
        >拒绝</button>
        <button
          disabled={processing}
          onClick={() => onResolve(req, 'allow')}
          className={isForced
            ? 'px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50 inline-flex items-center gap-1.5'
            : 'px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50'}
          title={isForced ? 'Enter。仅放行本次调用，不扩大可访问范围' : '仅放行本次调用，不扩大可访问范围'}
        >
          {isForced && processing && <Loader2 size={11} className="animate-spin" />}
          {isForced ? '仅本次允许 ↵' : '仅本次允许'}
        </button>
        {dirRefused && (
          <span data-testid="boundary-auth-dir-refused" className="text-[0.75rem] text-rose-600">不能整体授权根目录、家目录或家目录的上级目录,可仅本次允许</span>
        )}
        <button
          disabled={processing || dirRefused}
          onClick={() => { if (!dirRefused) onAuthorizeDir(req, permanent); }}
          className={isForced
            ? 'px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50'
            : 'px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50 inline-flex items-center gap-1.5'}
          title={isForced ? '未勾选永久时授权仅在本会话进程内有效' : 'Enter。未勾选永久时授权仅在本会话进程内有效'}
        >
          {!isForced && processing && <Loader2 size={11} className="animate-spin" />}
          {isForced ? '授权此目录' : '授权此目录 ↵'}
        </button>
      </div>
    </div>
  );
}

// MCP elicitation 表单卡:MCP 服务器在工具执行途中要用户补一段结构化输入
// (requestedSchema 是扁平 object schema)。服务端 requestElicitation 把它放进同一张
// 挂起表,所以停止/切会话/进程退出的清卡逻辑对它一并生效。
// 前端只发 allow/deny 两种决定,翻译成 MCP 的 accept/decline/cancel 在服务端做:
// 提交=accept(带 content)、拒绝=decline、被系统清掉=cancel(用户未作答)。
function ElicitCard({ req, onSubmit, onDecline, processing, position, hydrate, tabIndex }) {
  const fields = elicitFields(req.requestedSchema);
  const [collapsed, setCollapsed] = useState(false);   // r92 折叠态:只属于这张卡,见 CardBody
  const [values, setValues] = useState(() => initialElicitValues(elicitFields(req.requestedSchema)));
  const missing = elicitMissing(fields, values);
  const setVal = (k, v) => setValues((prev) => ({ ...prev, [k]: v }));
  const submit = () => { if (!missing.length && !processing) onSubmit(req, buildElicitContent(fields, values)); };
  // 折叠态摘要:MCP 服务器给的提示语;没有就退回描述,再没有就显示服务器名。
  const summary = String(req.message || req.description || req.serverName || '');

  useEffect(() => {
    if (!hydrate) return; // BK-1:键盘只在主实例绑,避免子代理视图重复 respond
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      if (isEditableTarget(e.target)) return; // 焦点在表单控件里时交给控件自己处理
      if (e.key === 'Enter') {
        if (isActivatableTarget(e.target)) return; // 焦点在按钮 / 链接上:Enter 归控件自己(如「拒绝」的原生激活),不抢成肯定动作(r147 K3)
        e.preventDefault(); submit();
      }
      else if (e.key === 'Escape') { e.preventDefault(); onDecline(req); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, req, values, processing, onSubmit, onDecline]);

  return (
    <div onKeyDown={exitControlOnEsc} className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative">
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-cyan-500/10">
        <div className="w-6 h-6 rounded-md cg-tone-info flex items-center justify-center shrink-0">
          <FormInput size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex-1 min-w-0 truncate">
          {req.title || `${req.displayName || req.serverName} 需要你填写信息`}
        </div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[35%]" title={`MCP 服务器：${req.serverName}`}>
            {req.serverName}
          </div>
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed} className="space-y-3">
        {req.message && <div className="text-[0.8125rem] text-ink whitespace-pre-wrap break-words">{req.message}</div>}
        {req.description && <div className="text-[0.75rem] text-ink-faint leading-snug">{req.description}</div>}
        {fields.length === 0 && (
          <div className="text-[0.8125rem] text-ink-faint">该请求没有需要填写的字段，确认即可继续。</div>
        )}
        {fields.map((f) => (
          <div key={f.key} className="space-y-1">
            <div className="text-[0.75rem] text-ink-muted">
              {f.label}{f.required && <span className="text-rose-600 ml-0.5">*</span>}
            </div>
            {f.description && <div className="text-[0.75rem] text-ink-faint leading-snug">{f.description}</div>}
            {f.type === 'enum' ? (
              <div className="grid gap-1.5">
                {f.options.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    disabled={processing}
                    onClick={() => setVal(f.key, values[f.key] === o.value ? undefined : o.value)}
                    className={`text-left px-3 py-1.5 rounded-lg border text-[0.8125rem] transition-colors disabled:opacity-50 ${
                      values[f.key] === o.value ? 'border-cyan-400 bg-cyan-500/15 text-ink' : 'border-canvas-deep bg-canvas-warm text-ink-soft hover:bg-canvas-deep'
                    }`}
                  >{o.label}</button>
                ))}
              </div>
            ) : f.type === 'boolean' ? (
              <label className="flex items-center gap-1.5 text-[0.8125rem] text-ink-soft cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="rounded accent-accent"
                  disabled={processing}
                  checked={!!values[f.key]}
                  onChange={(e) => setVal(f.key, e.target.checked)}
                />
                {values[f.key] ? '是' : '否'}
              </label>
            ) : (
              <input
                type={f.type === 'number' ? 'number' : 'text'}
                disabled={processing}
                value={values[f.key] ?? ''}
                min={f.type === 'number' && f.min != null ? f.min : undefined}
                max={f.type === 'number' && f.max != null ? f.max : undefined}
                step={f.type === 'number' && f.integer ? 1 : undefined}
                onChange={(e) => setVal(f.key, e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) { e.preventDefault(); submit(); } }}
                placeholder={f.type === 'number' && (f.min != null || f.max != null) ? `${f.min ?? ''}～${f.max ?? ''}` : ''}
                className="w-full text-[0.8125rem] font-body px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-ink"
              />
            )}
          </div>
        ))}
      </CardBody>
      <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
        <button
          disabled={processing}
          onClick={() => onDecline(req)}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
          title="Esc。拒绝后 MCP 服务器会收到「用户拒绝提供」"
        >拒绝</button>
        <button
          disabled={processing || missing.length > 0}
          onClick={submit}
          className="ml-auto px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-on-accent bg-accent hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1.5"
          title={missing.length ? `还有 ${missing.length} 个必填项未填` : 'Enter'}
        >
          {processing && <Loader2 size={11} className="animate-spin" />}
          提交 ↵
        </button>
      </div>
    </div>
  );
}

// 拒答重试卡(CLI request_user_dialog 的 refusal_fallback_prompt):当前模型拒绝了本次
// 请求,CLI 询问宿主是换备用模型重试还是由用户改写提问。两个按钮对应 CLI 的
// retry_fallback / edit_prompt;Esc 与停止清卡都回 cancelled(CLI 走该对话框的默认行为)。
function RefusalDialogCard({ req, onChoose, onCancel, processing, position, hydrate, tabIndex }) {
  const p = req.payload || {};
  const [collapsed, setCollapsed] = useState(false);   // r92 折叠态:只属于这张卡,见 CardBody
  const fallback = p.fallbackModel || '备用模型';
  const retracted = Array.isArray(p.retractedMessageUuids) ? p.retractedMessageUuids.length : 0;
  // 折叠态摘要:CLI 给的说明文字;没有就显示"原模型 → 备用模型"这条决策要点。
  const summary = String(p.guidanceText || `${p.originalModel || '当前模型'} → ${fallback}`);

  useEffect(() => {
    if (!hydrate) return; // BK-1:键盘只在主实例绑
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      if (isEditableTarget(e.target)) return;
      if (e.key === 'Enter') {
        if (isActivatableTarget(e.target)) return; // 焦点在按钮 / 链接上:Enter 归控件自己(如「拒绝」的原生激活),不抢成肯定动作(r147 K3)
        e.preventDefault(); onChoose(req, 'retry_fallback');
      }
      else if (e.key === 'Escape') { e.preventDefault(); onCancel(req); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, req, onChoose, onCancel]);

  return (
    <div onKeyDown={exitControlOnEsc} className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative">
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-orange-500/10">
        <div className="w-6 h-6 rounded-md cg-tone-warn flex items-center justify-center shrink-0">
          <MessageSquareWarning size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex-1 min-w-0">
          Claude 拒答了这次请求
          {p.apiRefusalCategory && (
            <span className="ml-1.5 px-1.5 py-0.5 rounded cg-tone-warn text-[0.75rem] font-mono">
              {String(p.apiRefusalCategory)}
            </span>
          )}
        </div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          {req.cwd && (
            <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[35%]" title={req.cwd}>{req.cwd}</div>
          )}
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed} className="space-y-2">
        <div className="text-[0.8125rem] text-ink whitespace-pre-wrap break-words">
          {p.guidanceText || '当前模型拒绝了这次请求。可换用备用模型重试，或改写提问后重新发送。'}
        </div>
        {(p.originalModel || p.fallbackModel) && (
          <div className="text-[0.75rem] text-ink-faint font-mono">
            {String(p.originalModel || '当前模型')} → {String(p.fallbackModel || '备用模型')}
          </div>
        )}
        {retracted > 0 && (
          // 取舍:CLI 在用户作答后会把这些消息从后续上下文里剔除,界面仍按 jsonl 原样显示,
          // 故此处只声明影响范围,不改历史渲染(见交付说明)。
          <div className="text-[0.75rem] text-ink-faint leading-snug">
            作答后本次拒答涉及的 {retracted} 条消息不再计入后续上下文，界面仍保留这些消息。
          </div>
        )}
      </CardBody>
      <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
        <button
          disabled={processing}
          onClick={() => onChoose(req, 'edit_prompt')}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
        >我改一下提问</button>
        <button
          disabled={processing}
          onClick={() => onCancel(req)}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
          title="Esc"
        >取消</button>
        <button
          autoFocus
          disabled={processing}
          onClick={() => onChoose(req, 'retry_fallback')}
          className="ml-auto px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50 inline-flex items-center gap-1.5"
          title="Enter"
        >
          {processing && <Loader2 size={11} className="animate-spin" />}
          换 {fallback} 重试 ↵
        </button>
      </div>
    </div>
  );
}

// r316: 独立承接自动模式未检查回退卡（autoModeUnchecked）与事后显式拦截操作卡（kind: 'auto_denial'）。
// 严格禁用全局 Enter 一键批准（仅保留 Esc 快捷拒绝，提交处理期间按钮全禁用并屏蔽 Esc）；
// 默认焦点落在安全的「拒绝」按钮；命中禁持久化时隐藏「始终放行」并展示服务端明确中文原因。
function AutoModeCard({ req, onResolve, onResolveAutoDenial, processing, errorMsg, position, hydrate, tabIndex }) {
  const [collapsed, setCollapsed] = useState(false);
  const isAutoDenial = req.kind === 'auto_denial';
  const summary = inputSummary(req) || String(req.toolName || '');
  const alwaysRules = Array.isArray(req.alwaysRules) ? req.alwaysRules.filter((r) => typeof r === 'string' && r) : [];
  const noAlways = req.noAlways === true
    || req.suppressAlwaysAllowRule === true
    || req.autoModeUnchecked === true
    || alwaysRules.length === 0;
  const noAlwaysReason = typeof req.noAlwaysReason === 'string' && req.noAlwaysReason.trim()
    ? req.noAlwaysReason.trim()
    : (req.autoModeUnchecked === true
      ? '当前通道未执行自动模式安全检查，仅支持本次放行'
      : '当前操作禁止写入永久放行规则，仅支持本次放行');

  const handleDeny = () => {
    if (processing) return;
    if (isAutoDenial) onResolveAutoDenial(req, 'deny', false);
    else onResolve(req, 'deny');
  };
  const handleAllowOnce = () => {
    if (processing) return;
    if (isAutoDenial) onResolveAutoDenial(req, 'allow', false);
    else onResolve(req, 'allow');
  };
  const handleAllowAlways = () => {
    if (processing || noAlways) return;
    if (isAutoDenial) onResolveAutoDenial(req, 'allow', true);
    else onResolve(req, 'allow', null, undefined, { always: true });
  };

  useEffect(() => {
    if (!hydrate) return;
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (processing) return;
      if (!paneHasKeyboard(tabIndex)) return;
      if (isEditableTarget(e.target)) return;
      // 禁用全局 Enter 一键批准；仅保留 Esc 快捷拒绝。
      if (e.key === 'Escape') {
        e.preventDefault();
        handleDeny();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, processing, req, onResolve, onResolveAutoDenial]);

  return (
    <div
      data-testid={isAutoDenial ? 'auto-denial-card' : 'auto-unchecked-card'}
      onKeyDown={exitControlOnEsc}
      className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative"
    >
      <div className={`px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep ${isAutoDenial ? 'bg-rose-500/10' : 'bg-amber-500/10'}`}>
        <div className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${isAutoDenial ? 'cg-tone-err' : 'cg-tone-warn'}`}>
          <ShieldAlert size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex items-center gap-1.5 flex-1 min-w-0">
          <span className="shrink-0">{isAutoDenial ? '自动模式已拦截' : '自动模式未检查 · 需人工确认'}</span>
          <span className={`px-1.5 py-0.5 rounded font-mono text-[0.75rem] ${toolBadgeClass(req.toolName)}`}>
            {req.toolName}
          </span>
        </div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          {req.cwd && (
            <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[40%]" title={req.cwd}>
              {req.cwd}
            </div>
          )}
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed}>
        <DecisionReason reason={req.decisionReason} />
        {renderInput(req.toolName, req.toolInput)}
      </CardBody>
      {!noAlways && alwaysRules.length > 0 && (
        <div data-testid="always-rule-preview" className="px-4 py-1.5 text-[0.75rem] text-ink-muted border-t border-canvas-deep break-all">
          「始终放行」将写入权限规则：{alwaysRules.map((rule, i) => (
            <span key={i}>{i > 0 && '、'}<span className="font-mono text-ink">{rule}</span></span>
          ))}
        </div>
      )}
      {noAlways && (
        <div data-testid="no-always-reason" className="px-4 py-1.5 text-[0.75rem] bg-[var(--cg-warn-bg)] text-[var(--cg-warn-ink)] border-t border-canvas-deep">
          {noAlwaysReason}
        </div>
      )}
      {errorMsg && (
        <div data-testid="auto-mode-card-error" className="px-4 py-1.5 text-[0.75rem] cg-tone-err border-t">
          {errorMsg}
        </div>
      )}
      <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
        <button
          type="button"
          autoFocus
          disabled={processing}
          onClick={handleDeny}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted border border-canvas-deep bg-canvas hover:bg-canvas-deep disabled:opacity-50"
          title="Esc"
        >拒绝</button>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {!noAlways && (
            <button
              type="button"
              disabled={processing}
              onClick={handleAllowAlways}
              className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink border border-canvas-deep bg-canvas hover:bg-canvas-deep disabled:opacity-50 inline-flex items-center gap-1.5"
              title="将精确权限规则写入 ~/.claude/settings.json 并继续执行"
            >
              {processing && <Loader2 size={11} className="animate-spin" />}
              {isAutoDenial ? '始终放行并续跑' : '始终放行'}
            </button>
          )}
          <button
            type="button"
            disabled={processing}
            onClick={handleAllowOnce}
            className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-on-accent bg-accent hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {processing && <Loader2 size={11} className="animate-spin" />}
            {isAutoDenial ? '仅本次放行并续跑' : '仅本次放行'}
          </button>
        </div>
      </div>
    </div>
  );
}

function PermissionCard({ req, onResolve, onWhitelistAndAllow, onAlwaysAllow, onResolveSame, sameCount, processing, position, hydrate, tabIndex }) {
  // remember:none=仅此次;session=本会话白名单(localStorage,行为同旧版);
  // always=写 settings.json 的 permissions.allow 规则(经服务端 updatedPermissions,
  // CLI 落盘,终端与 GUI 共用)。危险命令不提供 always(服务端同样忽略,保 G3 强拦)。
  const [remember, setRemember] = useState('none');
  const [collapsed, setCollapsed] = useState(false);   // r92 折叠态:只属于这张卡,见 CardBody
  const summary = inputSummary(req) || String(req.toolName || ''); // 折叠态摘要:与排队 pill 同一取值
  const dangerous = isDangerousCommand(req);
  // 与服务端 noAlways 对齐(chat.js:510):plan 档的写类/Bash 同样不写持久规则——
  // 客户端若不藏,用户选了「始终允许」会被服务端静默丢弃(调研附带发现)。
  const guiMode = useStore((s) => s.getPermissionModeFor(req.sessionId));
  const planNoAlways = guiMode === 'plan' && (PLAN_WRITE_CLASS.has(req.toolName) || req.toolName === 'Bash' || req.toolName === 'PowerShell');
  // 后台代理的卡片走 PermissionRequest hook,裁决只回 decision/updatedInput —— always
  // 会被静默丢弃(写规则是 SDK canUseTool 的 updatedPermissions 专属),可点却不生效 = 骗人。
  // 并进 noAlways 而不是只藏 option:doAllow 也读这个值,判据分开写迟早漂移。
  // "本会话内允许"是前端白名单 + WS 自动放行,对后台代理照常有效,保留。
  // r225:服务端标 noAlways(执行前检查询问且没有建议)或 forcedConfirm(「接受编辑」档的删除确认)的卡同样不给「始终允许」。
  // r241(R225-1):带越界路径的请求(blockedPath)画成普通卡时(工作区内的路径询问),「记住」只有「仅此次」:没有「始终允许」,
  // 也没有「本会话内允许」(这类请求本来就不吃会话白名单,选了只会把工具名加进白名单、放行之后别的请求)。选项不出现,remember 就到不了
  // 'session'(卡片按请求 id 重建,本地状态不跨卡),doAllow 的分发判据不动(r55 红线)。
  const noSession = !!req.blockedPath || req.noSession === true;
  const noAlways = dangerous || planNoAlways || !!req.bgAgent || noSession || req.noAlways === true || req.forcedConfirm === true;
  // r225 第 20c 条:「始终允许」将写入的规则(服务端算好放进挂起记录),「记住」选中「始终允许」时显示在按钮上方。
  const alwaysRules = Array.isArray(req.alwaysRules) ? req.alwaysRules.filter((r) => typeof r === 'string' && r) : [];
  const doAllow = () => {
    if (remember === 'session') onWhitelistAndAllow(req);
    else if (remember === 'always' && !noAlways) onAlwaysAllow(req);
    else onResolve(req, 'allow');
  };
  // 后果写在按钮上:下拉框在按钮另一头,光看它容易忽略这一击会落进 settings.json 的
  // 永久规则。判据与 doAllow 逐字同构(含 noAlways),免得文案与行为漂移。
  const allowLabel = remember === 'session' ? '允许并本会话记住 ↵'
    : (remember === 'always' && !noAlways) ? '允许并写入规则 ↵'
      : '允许 ↵';
  // Enter = allow, Esc = deny — only when this is the top card.
  useEffect(() => {
    if (!hydrate) return; // BK-1:键盘只在主实例绑,避免子代理视图重复 respond
    if (position !== 0) return;
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      // ignore if user is typing in textarea/input
      const t = e.target;
      if (isEditableTarget(t)) return; // 口径统一在 utils/escAction.js
      if (e.key === 'Enter') {
        // r316: defaultToNo / requireUserConfirmed（含连拦 3 次阻塞卡）禁用全局 Enter 一键批准，防止误触。
        if (req.defaultToNo === true || req.requireUserConfirmed === true) return;
        // 焦点在「拒绝」等按钮 / 链接上:Enter 归控件自己(按钮的原生激活)。不让行的话 preventDefault
        // 掉了按钮的激活、再执行 doAllow —— Tab 到「拒绝」按 Enter 变成允许,选了「始终允许」时还写永久规则(r147 K3)。
        if (isActivatableTarget(t)) return;
        e.preventDefault();
        doAllow();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onResolve(req, 'deny');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, req, remember, dangerous, onResolve, onWhitelistAndAllow, onAlwaysAllow]);

  return (
    <div onKeyDown={exitControlOnEsc} className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative">
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-canvas-deep bg-amber-500/10">
        <div className="w-6 h-6 rounded-md cg-tone-warn flex items-center justify-center shrink-0">
          <AlertCircle size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex items-center gap-1 flex-1 min-w-0">
          {/* 后台代理的请求会显示在当前窗格(它的会话没开在任何窗格),必须标明来源:
              否则用户会以为是当前会话要做这件事,在错误的上下文里批准。 */}
          {req.bgAgent && (
            <span className="shrink-0 px-1.5 py-0.5 rounded cg-tone-violet text-[0.75rem] font-body"
              title="该请求来自后台代理（claude --bg），不是当前会话">后台代理</span>
          )}
          <span className="shrink-0">Claude 想使用</span>
          <span className={`px-1.5 py-0.5 rounded font-mono text-[0.75rem] ml-1 ${toolBadgeClass(req.toolName)}`}>
            {req.toolName}
          </span>
        </div>
        <CardHeadTail collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} summary={summary}>
          {req.cwd && (
            <div className="text-[0.75rem] text-ink-faint font-mono truncate max-w-[40%]" title={req.cwd}>
              {req.cwd}
            </div>
          )}
        </CardHeadTail>
      </div>
      <CardBody collapsed={collapsed}>
        <DecisionReason reason={req.decisionReason} />
        {renderInput(req.toolName, req.toolInput)}
      </CardBody>
      {sameCount > 0 && (
        <div className="px-4 pb-2 -mt-1">
          <button
            disabled={processing}
            onClick={() => onResolveSame(req, 'allow')}
            className="w-full text-[0.75rem] text-accent hover:bg-accent/10 border border-accent/30 rounded-md px-2 py-1.5 transition-colors disabled:opacity-50"
            title="把本分屏其他会话里相同工具+相同参数的请求一并允许；不同请求仍单独询问"
          >
            同时允许其他 {sameCount} 个会话的相同请求（{req.toolName}）
          </button>
        </div>
      )}
      {remember === 'always' && !noAlways && alwaysRules.length > 0 && (
        <div data-testid="always-rule-preview" className="px-4 py-1.5 text-[0.75rem] text-ink-muted border-t border-canvas-deep break-all">
          将写入权限规则:{alwaysRules.map((rule, i) => (
            <span key={i}>{i > 0 && '、'}<span className="font-mono text-ink">{rule}</span></span>
          ))}
        </div>
      )}
      {noAlways && req.noAlwaysReason && (
        <div data-testid="no-always-reason" className="px-4 py-1.5 text-[0.75rem] bg-[var(--cg-warn-bg)] text-[var(--cg-warn-ink)] border-t border-canvas-deep">
          {req.noAlwaysReason}
        </div>
      )}
      <div className="px-4 py-2.5 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep">
        <label className="flex items-center gap-1.5 text-[0.75rem] text-ink-muted mr-auto select-none">
          记住
          <UiSelect
            data-testid="perm-remember-select"
            size="sm"
            value={remember}
            onChange={setRemember}
            options={[
              { value: 'none', label: '仅此次' },
              ...(req.sessionId != null && !noSession ? [{ value: 'session', label: `本会话内允许 ${req.toolName}` }] : []),
              ...(!noAlways ? [{ value: 'always', label: '始终允许（写入权限规则）' }] : []),
            ]}
            className="bg-canvas"
            title={noAlways ? (req.noAlwaysReason || '该命令/工具在当前模式下不提供永久授权') : '“始终允许”写入 ~/.claude/settings.json 的 permissions.allow，终端 CLI 同样生效'}
          />
        </label>
        <button
          disabled={processing}
          onClick={() => onResolve(req, 'deny')}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
          title="Esc"
        >拒绝</button>
        <button
          disabled={processing}
          onClick={doAllow}
          className="px-3 py-1.5 rounded-md text-[0.8125rem] font-medium text-on-accent bg-accent hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1.5"
          title="Enter"
        >
          {processing && <Loader2 size={11} className="animate-spin" />}
          {allowLabel}
        </button>
      </div>
    </div>
  );
}

function buildSubagentRuntimeTags(meta) {
  const tags = [];
  if (meta?.runInBackground === true) tags.push('后台运行');
  else if (meta?.runInBackground === false) tags.push('前台阻塞');
  else tags.push('后台运行（默认）');
  if (meta?.isolation === 'worktree') tags.push('隔离工作树');
  else if (meta?.isolation === 'remote') tags.push('云端隔离');
  if (typeof meta?.effort === 'string' && meta.effort) tags.push(`推理：${meta.effort}`);
  if (typeof meta?.nestedParentAgentId === 'string' && meta.nestedParentAgentId) tags.push('嵌套子代理');
  return tags;
}

// r344: 单条子代理审批子行（局部 UI 态：指令展开与拒绝意见框；模型选值与提交状态由父分组统一托管）。
function SubagentSpawnRow({
  item,
  index,
  isParallel,
  selectedModel,
  onModelChange,
  onApprove,
  onReject,
  onRejectOpenChange,
  busy,
  errorMsg,
  isReadonlyTunnel,
}) {
  const meta = item.subagentMeta || {};
  const subagentType = sanitizeSubagentDisplayText(meta.subagentType || 'general-purpose', { maxChars: 100 }).text || 'general-purpose';
  const description = sanitizeSubagentDisplayText(meta.description || '', { maxChars: 500 }).text;
  const promptText = sanitizeSubagentDisplayText(meta.prompt || '', { preserveNewlines: true, maxChars: 32768 }).text;
  const promptTruncated = meta.promptTruncated === true;
  const promptTotalChars = Number.isFinite(meta.promptTotalChars) ? meta.promptTotalChars : promptText.length;
  const modelEditable = meta.modelEditable !== false;
  const parentModel = sanitizeSubagentDisplayText(meta.parentModel || '', { maxChars: 128 }).text;
  const tierModels = meta.tierModels && typeof meta.tierModels === 'object' ? meta.tierModels : {};
  const runtimeTags = buildSubagentRuntimeTags(meta);

  const [promptOpen, setPromptOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');

  const setRejectVisible = (nextOpen) => {
    setRejectOpen(nextOpen);
    onRejectOpenChange?.(item.id, nextOpen);
  };

  useEffect(() => {
    if (isReadonlyTunnel && rejectOpen) {
      setRejectOpen(false);
      setRejectReason('');
      onRejectOpenChange?.(item.id, false);
    }
  }, [isReadonlyTunnel, rejectOpen, item.id, onRejectOpenChange]);

  useEffect(() => () => onRejectOpenChange?.(item.id, false), [item.id, onRejectOpenChange]);

  const submitRejectWithReason = () => {
    if (busy) return;
    const trimmed = rejectReason.trim();
    onReject(item, trimmed || undefined);
  };

  return (
    <div
      data-testid="subagent-spawn-item"
      className="px-3 sm:px-4 py-2.5 space-y-2 border-b border-canvas-deep last:border-b-0 min-w-0"
    >
      <div className="flex items-start gap-2 flex-wrap min-w-0">
        {isParallel && (
          <span className="text-[0.75rem] font-mono text-ink-faint shrink-0 pt-0.5">#{index + 1}</span>
        )}
        <span
          data-testid="subagent-type-badge"
          className="px-1.5 py-0.5 rounded font-mono text-[0.75rem] font-medium cg-tone-violet shrink-0 max-w-full truncate"
        >
          {subagentType}
        </span>
        <div
          data-testid="subagent-runtime-tags"
          className="flex items-center flex-wrap gap-1 min-w-0"
        >
          {runtimeTags.map((tag) => (
            <span
              key={tag}
              className="px-1.5 py-0.5 rounded text-[0.75rem] bg-canvas-deep/70 text-ink-muted font-body shrink-0"
            >
              {tag}
            </span>
          ))}
        </div>
      </div>

      <div
        data-testid="subagent-description"
        className="text-[0.8125rem] text-ink font-body leading-snug break-words [overflow-wrap:anywhere] min-w-0"
      >
        {description || '（无任务简述）'}
      </div>

      <div className="space-y-1.5 min-w-0">
        <button
          type="button"
          data-testid="subagent-prompt-toggle"
          onClick={() => setPromptOpen((v) => !v)}
          aria-expanded={promptOpen}
          className="inline-flex items-center gap-1 text-[0.75rem] text-ink-muted hover:text-ink font-body select-none"
        >
          {promptOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{promptOpen ? '收起完整任务指令' : '展开完整任务指令'}</span>
          {promptTruncated && (
            <span className="text-ink-faint">（共 {promptTotalChars} 字）</span>
          )}
        </button>
        {promptOpen && (
          <div className="space-y-1 min-w-0">
            <pre
              data-testid="subagent-prompt-full"
              className="font-mono text-[0.75rem] bg-canvas-warm border border-canvas-deep rounded px-2.5 py-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-ink max-h-40 overflow-y-auto min-w-0"
            >
              {promptText || '（无指令内容）'}
            </pre>
            {promptTruncated && (
              <div className="text-[0.75rem] text-ink-faint font-body">
                已截断展示前 32,768 字（共 {promptTotalChars} 字），实际执行将使用完整任务指令
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center flex-wrap gap-2 min-w-0">
        <label className="text-[0.75rem] text-ink-faint font-body shrink-0">模型</label>
        <UiSelect
          data-testid="subagent-model-select"
          aria-label="子代理模型"
          size="sm"
          value={selectedModel}
          disabled={busy || !modelEditable || isReadonlyTunnel}
          onChange={(val) => onModelChange(item.id, val)}
          options={[
            { value: '', label: `跟随默认${parentModel ? ` (${parentModel})` : ''}` },
            ...SUBAGENT_MODEL_TIERS.map((tier) => ({
              value: tier,
              label: `${tier}${tierModels[tier] ? ` (${tierModels[tier]})` : ''}`,
            })),
          ]}
          className="font-mono min-w-0 max-w-full flex-1 sm:flex-initial sm:max-w-[16rem]"
        />
        {!modelEditable && (
          <span
            data-testid="subagent-model-locked-note"
            className="text-[0.75rem] text-ink-faint font-body min-w-0 break-words"
          >
            Fork 子代理固定继承主会话模型
          </span>
        )}
      </div>

      {errorMsg && (
        <div
          data-testid="subagent-card-error"
          className="text-[0.75rem] text-error font-body break-words [overflow-wrap:anywhere]"
        >
          {errorMsg}
        </div>
      )}

      {rejectOpen && !isReadonlyTunnel ? (
        <div className="space-y-2 pt-1 min-w-0">
          <textarea
            data-testid="subagent-reject-reason"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                e.stopPropagation();
                submitRejectWithReason();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setRejectVisible(false);
                setRejectReason('');
              }
            }}
            placeholder="输入给主会话的修改意见（⌘/Ctrl+Enter 提交，Esc 收起）…"
            rows={2}
            autoFocus
            className="w-full text-[0.8125rem] font-body px-2.5 py-1.5 rounded border border-canvas-deep bg-canvas-warm text-ink resize-none min-w-0"
          />
          <div className="flex items-center flex-wrap gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => { setRejectVisible(false); setRejectReason(''); }}
              className="px-2.5 py-1 rounded-md text-[0.75rem] text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="subagent-reject-submit"
              disabled={busy}
              onClick={submitRejectWithReason}
              className="ml-auto px-3 py-1 rounded-md text-[0.75rem] font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 inline-flex items-center gap-1"
            >
              {busy && <Loader2 size={11} className="animate-spin" />}
              拒绝并发送意见
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center flex-wrap gap-1.5 pt-0.5">
          <button
            type="button"
            data-testid="subagent-reject"
            disabled={busy}
            onClick={() => onReject(item, undefined)}
            className="px-2.5 py-1 rounded-md text-[0.75rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
            title={isParallel ? '拒绝该子代理' : 'Esc'}
          >
            拒绝
          </button>
          {!isReadonlyTunnel && (
            <button
              type="button"
              data-testid="subagent-reject-with-reason-toggle"
              disabled={busy}
              onClick={() => setRejectVisible(true)}
              className="px-2.5 py-1 rounded-md text-[0.75rem] font-medium text-ink-muted hover:bg-canvas-deep disabled:opacity-50"
            >
              附意见拒绝
            </button>
          )}
          <button
            type="button"
            data-testid="subagent-approve"
            disabled={busy}
            onClick={() => onApprove(item)}
            className="ml-auto px-3 py-1 rounded-md text-[0.75rem] font-medium text-white bg-accent hover:bg-accent/90 disabled:opacity-50 inline-flex items-center gap-1"
            title={isParallel ? '批准派出该子代理' : 'Enter'}
          >
            {busy && <Loader2 size={11} className="animate-spin" />}
            {isParallel ? '批准派出' : '批准派出 ↵'}
          </button>
        </div>
      )}
    </div>
  );
}

// r344: 原生子代理派出专属审批分组卡（单卡与多并行共用外层固定顶底栏 + 中间独立滚动列表）。
function SubagentSpawnCardGroup({ items, onRemove, position, hydrate, tabIndex }) {
  const remoteAccessProfile = useStore((s) => s.remoteAccessProfile);
  const isReadonlyTunnel = remoteAccessProfile === 'readonly-approve';
  const isStandardTunnel = remoteAccessProfile === 'standard';
  const isParallel = items.length >= 2;
  const itemIdsKey = items.map((it) => it.id).join(',');

  const [selectedModelsById, setSelectedModelsById] = useState(() => {
    const init = {};
    for (const it of items) init[it.id] = it.subagentMeta?.requestedModel || '';
    return init;
  });
  const [busyIds, setBusyIds] = useState(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const busyIdsRef = useRef(new Set());
  const batchBusyRef = useRef(false);
  const [errorsById, setErrorsById] = useState({});
  const rejectOpenIdsRef = useRef(new Set());

  useEffect(() => {
    if (isReadonlyTunnel) rejectOpenIdsRef.current.clear();
  }, [isReadonlyTunnel]);

  // 仅初始化新条目选值并清理已撤除条目，保留用户正在编辑的模型选择。
  useEffect(() => {
    const alive = new Set(items.map((it) => it.id));
    setSelectedModelsById((prev) => {
      const next = {};
      let changed = false;
      for (const it of items) {
        if (Object.prototype.hasOwnProperty.call(prev, it.id)) {
          next[it.id] = prev[it.id];
        } else {
          next[it.id] = it.subagentMeta?.requestedModel || '';
          changed = true;
        }
      }
      if (!changed && Object.keys(prev).length === Object.keys(next).length) return prev;
      return next;
    });
    setErrorsById((prev) => {
      const keys = Object.keys(prev);
      if (!keys.some((k) => !alive.has(k))) return prev;
      const next = {};
      for (const k of keys) if (alive.has(k)) next[k] = prev[k];
      return next;
    });
  }, [itemIdsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleModelChange = useCallback((id, val) => {
    setSelectedModelsById((prev) => ({ ...prev, [id]: val }));
  }, []);

  const handleRejectOpenChange = useCallback((id, open) => {
    if (open) rejectOpenIdsRef.current.add(id);
    else rejectOpenIdsRef.current.delete(id);
  }, []);

  const markBusy = useCallback((ids, on) => {
    const nextRef = new Set(busyIdsRef.current);
    for (const id of ids) {
      if (on) nextRef.add(id);
      else nextRef.delete(id);
    }
    busyIdsRef.current = nextRef;
    setBusyIds(nextRef);
  }, []);

  const setBatchLock = useCallback((on) => {
    batchBusyRef.current = on;
    setBatchBusy(on);
  }, []);

  const clearErrors = useCallback((ids) => {
    setErrorsById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of ids) {
        if (id in next) { delete next[id]; changed = true; }
      }
      return changed ? next : prev;
    });
  }, []);

  const setRowError = useCallback((id, msg) => {
    setErrorsById((prev) => ({ ...prev, [id]: msg }));
  }, []);

  const computeSubagentModelField = useCallback((it) => {
    if (isReadonlyTunnel || it.subagentMeta?.modelEditable === false) return undefined;
    const orig = it.subagentMeta?.requestedModel || '';
    const sel = Object.prototype.hasOwnProperty.call(selectedModelsById, it.id)
      ? selectedModelsById[it.id]
      : orig;
    if (sel === orig) return undefined;
    return sel === '' ? null : sel;
  }, [isReadonlyTunnel, selectedModelsById]);

  const submitApproveRequest = useCallback(async (it, { sessionBypassSubagent = false } = {}) => {
    const modelOverride = computeSubagentModelField(it);
    const body = {
      decision: 'allow',
      nonce: it.nonce,
      userConfirmed: true,
      ...(modelOverride !== undefined ? { subagentModel: modelOverride } : {}),
      ...(sessionBypassSubagent ? { sessionBypassSubagent: true } : {}),
    };
    return respondPermissionDetailed(it.id, body);
  }, [computeSubagentModelField]);

  const handleApproveOne = useCallback(async (it) => {
    if (batchBusyRef.current || busyIdsRef.current.has(it.id)) return;
    markBusy([it.id], true);
    clearErrors([it.id]);
    try {
      const res = await submitApproveRequest(it);
      if (res.ok) {
        onRemove(it.id);
      } else if (!res.terminal) {
        setRowError(it.id, res.error || res.body?.error || '批准失败，请重试');
      }
    } finally {
      markBusy([it.id], false);
    }
  }, [markBusy, clearErrors, submitApproveRequest, onRemove, setRowError]);

  const handleRejectOne = useCallback(async (it, reasonText) => {
    if (batchBusyRef.current || busyIdsRef.current.has(it.id)) return;
    markBusy([it.id], true);
    clearErrors([it.id]);
    try {
      const cleanReason = (!isReadonlyTunnel && typeof reasonText === 'string' && reasonText.trim())
        ? reasonText.trim()
        : undefined;
      const res = await respondPermissionDetailed(it.id, {
        decision: 'deny',
        nonce: it.nonce,
        userConfirmed: true,
        ...(cleanReason ? { reason: cleanReason } : {}),
      });
      if (res.ok) {
        onRemove(it.id);
      } else if (!res.terminal) {
        setRowError(it.id, res.error || res.body?.error || '拒绝失败，请重试');
      }
    } finally {
      markBusy([it.id], false);
    }
  }, [isReadonlyTunnel, markBusy, clearErrors, onRemove, setRowError]);

  const handleApproveAll = useCallback(async () => {
    if (batchBusyRef.current || busyIdsRef.current.size > 0) return;
    const targets = items.filter((it) => !busyIdsRef.current.has(it.id));
    if (!targets.length) return;
    const targetIds = targets.map((it) => it.id);
    setBatchLock(true);
    markBusy(targetIds, true);
    clearErrors(targetIds);
    try {
      const settled = await Promise.allSettled(targets.map((it) => submitApproveRequest(it)));
      for (let i = 0; i < targets.length; i += 1) {
        const it = targets[i];
        const r = settled[i];
        if (r.status === 'fulfilled' && r.value?.ok) {
          onRemove(it.id);
        } else if (r.status === 'fulfilled' && !r.value?.terminal) {
          setRowError(it.id, r.value?.error || r.value?.body?.error || '批准失败，请重试');
        } else if (r.status === 'rejected') {
          setRowError(it.id, '网络异常，请重试');
        }
      }
    } finally {
      markBusy(targetIds, false);
      setBatchLock(false);
    }
  }, [items, setBatchLock, markBusy, clearErrors, submitApproveRequest, onRemove, setRowError]);

  const handleSessionBypass = useCallback(async () => {
    if (isReadonlyTunnel || isStandardTunnel || batchBusyRef.current || busyIdsRef.current.size > 0) return;
    const eligible = items.filter((it) => !busyIdsRef.current.has(it.id) && it.allowSessionBypass === true);
    if (!eligible.length) return;
    // 优先选择未改模型的条目作为最终提交免询问的 primaryItem，确保全部改模条目在发出 sessionBypassSubagent 前独立提交并校验成功。
    const unmodified = eligible.find((it) => computeSubagentModelField(it) === undefined);
    const primaryItem = unmodified || eligible[0];
    const modifiedOthers = eligible.filter(
      (it) => it.id !== primaryItem.id && computeSubagentModelField(it) !== undefined,
    );
    const lockIds = [primaryItem.id, ...modifiedOthers.map((it) => it.id)];
    setBatchLock(true);
    markBusy(lockIds, true);
    clearErrors(lockIds);
    try {
      if (modifiedOthers.length > 0) {
        const preResults = await Promise.allSettled(modifiedOthers.map((it) => submitApproveRequest(it)));
        let anyPreFailed = false;
        for (let i = 0; i < modifiedOthers.length; i += 1) {
          const it = modifiedOthers[i];
          const r = preResults[i];
          if (r.status === 'fulfilled' && r.value?.ok) {
            onRemove(it.id);
          } else {
            anyPreFailed = true;
            if (r.status === 'fulfilled' && !r.value?.terminal) {
              setRowError(it.id, r.value?.error || r.value?.body?.error || '改模批准失败，已中止免询问');
            } else if (r.status === 'rejected') {
              setRowError(it.id, '改模批准失败，已中止免询问');
            }
          }
        }
        if (anyPreFailed) return;
      }
      const primaryRes = await submitApproveRequest(primaryItem, { sessionBypassSubagent: true });
      if (primaryRes.ok) {
        onRemove(primaryItem.id);
      } else if (!primaryRes.terminal) {
        setRowError(primaryItem.id, primaryRes.error || primaryRes.body?.error || '操作失败，请重试');
      }
    } finally {
      markBusy(lockIds, false);
      setBatchLock(false);
    }
  }, [
    isReadonlyTunnel,
    isStandardTunnel,
    items,
    computeSubagentModelField,
    setBatchLock,
    markBusy,
    clearErrors,
    submitApproveRequest,
    onRemove,
    setRowError,
  ]);

  // 键盘快捷键：仅单卡态允许非输入焦点 Enter 批准 / Esc 直接拒绝；多并行态禁用裸 Enter 防止误批全部子代理。
  useEffect(() => {
    if (!hydrate || position !== 0 || items.length !== 1) return undefined;
    const single = items[0];
    const onKey = (e) => {
      if (e.repeat) return;
      if (document.querySelector('[data-cgui-popover-open="1"]')) return;
      if (!paneHasKeyboard(tabIndex)) return;
      if (batchBusyRef.current || busyIdsRef.current.has(single.id) || rejectOpenIdsRef.current.has(single.id)) return;
      const t = e.target;
      if (isEditableTarget(t)) return;
      if (e.key === 'Enter') {
        if (isActivatableTarget(t)) return;
        e.preventDefault();
        handleApproveOne(single);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleRejectOne(single, undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hydrate, position, tabIndex, items, batchBusy, busyIds, handleApproveOne, handleRejectOne]);

  const canShowSessionBypass = useMemo(
    () => !isReadonlyTunnel && !isStandardTunnel && items.some((it) => it.allowSessionBypass === true),
    [isReadonlyTunnel, isStandardTunnel, items],
  );
  const footerBusy = batchBusy || busyIds.size > 0;
  const showFooter = canShowSessionBypass || isParallel;

  return (
    <div
      data-testid="subagent-spawn-card"
      data-cgui="permission-card"
      onKeyDown={exitControlOnEsc}
      className="flex flex-col max-h-[calc(var(--app-h,100%)*0.42)] rounded-panel bg-[var(--cgui-surface-opaque)] border border-canvas-deep shadow-popover overflow-hidden animate-fade-up relative min-w-0 max-w-full"
    >
      <div className="shrink-0 px-3 sm:px-4 py-2 flex items-center gap-2 border-b border-canvas-deep bg-violet-500/10 min-w-0">
        <div className="w-6 h-6 rounded-md cg-tone-violet flex items-center justify-center shrink-0">
          <Bot size={13} />
        </div>
        <div className="text-[0.8125rem] font-medium text-ink flex-1 min-w-0 truncate">
          {isParallel ? `等待批准派出 ${items.length} 个子代理` : '批准派出子代理'}
        </div>
        {items[0]?.cwd && (
          <div className="hidden sm:block text-[0.75rem] text-ink-faint font-mono truncate max-w-[38%]" title={items[0].cwd}>
            {items[0].cwd}
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
        {items.map((item, idx) => (
          <SubagentSpawnRow
            key={item.id}
            item={item}
            index={idx}
            isParallel={isParallel}
            selectedModel={Object.prototype.hasOwnProperty.call(selectedModelsById, item.id)
              ? selectedModelsById[item.id]
              : (item.subagentMeta?.requestedModel || '')}
            onModelChange={handleModelChange}
            onApprove={handleApproveOne}
            onReject={handleRejectOne}
            onRejectOpenChange={handleRejectOpenChange}
            busy={batchBusy || busyIds.has(item.id)}
            errorMsg={errorsById[item.id] || ''}
            isReadonlyTunnel={isReadonlyTunnel}
          />
        ))}
      </div>

      {showFooter && (
        <div className="shrink-0 px-3 sm:px-4 py-2 flex items-center flex-wrap gap-2 bg-canvas-warm border-t border-canvas-deep min-w-0">
          {canShowSessionBypass && (
            <button
              type="button"
              data-testid="subagent-session-bypass"
              disabled={footerBusy}
              onClick={handleSessionBypass}
              className="px-2.5 py-1 rounded-md text-[0.75rem] font-medium text-ink-muted hover:text-ink hover:bg-canvas-deep disabled:opacity-50"
            >
              本会话不再询问
            </button>
          )}
          {isParallel && (
            <button
              type="button"
              data-testid="subagent-approve-all"
              disabled={footerBusy}
              onClick={handleApproveAll}
              className="ml-auto px-3 py-1 rounded-md text-[0.75rem] font-medium text-white bg-accent hover:bg-accent/90 disabled:opacity-50 inline-flex items-center gap-1"
            >
              {batchBusy && <Loader2 size={11} className="animate-spin" />}
              全部批准（{items.length} 个子代理）
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function PendingPill({ req, position }) {
  // kind 卡没有 toolName(它们不是工具授权),按类型给个标签,否则排队里是一枚空徽章。
  const label = req.kind === 'elicitation'
    ? '填写信息'
    : req.kind === 'dialog'
      ? '拒答处理'
      : req.kind === 'auto_denial'
        ? '自动拦截'
        : req.kind === 'subagent_spawn'
          ? '子代理'
          : req.toolName;
  return (
    <div className="rounded-lg bg-[var(--cgui-surface-opaque)] border border-canvas-deep px-3 py-1.5 flex items-center gap-2">
      <span className="text-[0.75rem] font-mono text-ink-faint shrink-0">{position + 1}</span>
      <span className="text-[0.8125rem] text-ink shrink-0">
        <span className={`px-1.5 py-0.5 rounded font-mono text-[0.75rem] ${req.kind === 'subagent_spawn' ? 'cg-tone-violet' : toolBadgeClass(req.toolName)}`}>{label}</span>
      </span>
      <span className="font-mono text-[0.75rem] text-ink-faint truncate flex-1">
        {req.kind === 'subagent_spawn'
          ? `${req.subagentMeta?.subagentType || 'general-purpose'}${req.subagentMeta?.description ? ` · ${req.subagentMeta.description}` : ''}`
          : req.kind === 'auto_denial'
            ? (inputSummary(req) || String(req.decisionReason || req.toolName || ''))
            : req.kind
              ? String(req.message || req.serverName || '')
              : inputSummary(req)}
      </span>
    </div>
  );
}

// cwd 归属判断:完全相等,或前缀后紧跟路径分隔符。纯 startsWith 会让 /a/bc 误配 /a/b。
// 双端 dogfood:Windows 的 cwd 是反斜杠路径,分隔符须同时认 / 和 \(全仓按 [/\\] 切的先例)。
function cwdWithin(cwd, base) {
  const c = String(cwd);
  const b = String(base).replace(/[/\\]+$/, ''); // 去尾分隔符,避免 base+'/' 双写
  return c === b || c.startsWith(b + '/') || c.startsWith(b + '\\');
}

/**
 * Sits above ChatInput. Shows pending permission requests filtered to the
 * currently-selected session — other sessions' requests stay in the store
 * but don't render here.
 */
// hydrate:挂载时是否从 /api/permissions/pending 拉取并自动放行白名单项。同一会话
// 同时挂多个 PermissionPrompt(如 ChatInput 与子代理视图)时,只让其中一个 hydrate,
// 避免对同一 id 重复 respond。两个实例共享 store,审批/驳回按 id 幂等。
// tabIndex:本实例所属窗格身份(SessionDetail→ChatInput 传入)。分屏④出口用它严判
// "活动窗格";null(SubagentView 等未传的调用方)退回按会话匹配的旧行为。
export function PermissionPrompt({ sessionId = null, onExecutePlan = null, onAutoContinue = null, hydrate = true, tabIndex = null }) {
  const all = useStore((s) => s.pendingPermissions);
  const globalSid = useStore((s) => s.selectedSession?.sessionId);
  const paneSessions = useStore((s) => s.paneSessions);
  const paneCount = useStore((s) => s.paneCount);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const removePendingPermission = useStore((s) => s.removePendingPermission);
  const whitelist = useStore((s) => s.whitelistPermissionTool);
  const [busyId, setBusyId] = useState(null);
  const [cardErrors, setCardErrors] = useState({});
  // This card belongs to a specific pane's session. Prefer the explicit prop
  // (correct in split mode where each pane has its own session); fall back to
  // the global selection for single-pane callers.
  const selectedSid = sessionId || globalSid;

  // Hydrate on first mount so a page refresh while a request is mid-flight
  // doesn't leave it invisible (the WS broadcast already fired before we
  // attached). The live WS path auto-allows whitelisted tools before they
  // ever render; the hydration path must do the same, otherwise a request
  // for a "永远允许" tool that was pending at mount re-prompts despite the
  // user having opted in. Auto-resolve those here (per-request sessionId
  // whitelist only — no cross-session reach).
  useEffect(() => {
    if (!hydrate) return;
    const ctrl = new AbortController();
    fetch('/api/permissions/pending', { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((d) => {
        const items = Array.isArray(d?.items) ? d.items : [];
        // BK-2:不能整表 setPendingPermissions(keep) —— fetch 飞行期 WS 来的新请求
        // (addPendingPermission)会被旧快照覆盖 → "授权弹窗不出现"。改为逐条
        // addPendingPermission(内部按 id 去重),即"合并"而非"替换",不丢飞行期新增。
        const add = useStore.getState().addPendingPermission;
        for (const it of items) {
          let wl = [];
          // 共享遗留键 cgui-perm-wl-none 不生效:draft(sessionId=null)不吃白名单,
          // 否则任何 draft 的同名工具都被旧存量键自动放行(串放行)。
          try { wl = it.sessionId ? JSON.parse(localStorage.getItem(`cgui-perm-wl-${it.sessionId}`) || '[]') : []; } catch {}
          if (sessionWhitelistAllows(it, wl)) {
            // 白名单命中:放行但不入表。越界请求(blockedPath)与第三方「自动」档上交的请求(mustPrompt)不吃白名单,必须弹卡。
            // 共享提交器自带重试到送达 + in-flight 去重(双实例 hydrate 也不双发)。
            respondPermission(it.id, { decision: 'allow', nonce: it.nonce });
          } else {
            add(it);
          }
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, []);

  // A request whose sessionId is null/undefined — the CLI hasn't surfaced the
  // session id yet on a brand-new session's first tool call — would otherwise
  // match no pane and stay invisible: the user never sees the prompt, the
  // bridge eventually times out, and the tool looks "denied / no permission".
  // In single-pane mode, surface such orphans under the current session. (Skip
  // in split mode so the same orphan isn't shown in every pane at once.)
  // T1: 单窗格此前无条件显示全部 in-flight 请求(为修 #2"plan 回合带新/空
  // sessionId 时审批卡不出现") —— 副作用是会话 A 等回复时切到 B,A 的权限/
  // 计划卡片串显在 B 里。改为按归属精准过滤:
  //   ① sessionId 命中当前会话 → 显示;
  //   ② sessionId 为空(新会话首个工具调用,CLI 还没给 id) → 显示;
  //   ③ sessionId 属于其他已知会话(在会话列表里) → 不显示(这就是串显);
  //   ④ sessionId 未知(plan 回合 spawn 的新 id,#2 场景) → 仅当请求 cwd 落在
  //      当前项目路径下才显示,跨项目一律不串。
  // 多窗格:保持按 pane 的 sessionId 严格匹配,避免同一请求在每个窗格重复弹。
  const sessionsList = useStore((s) => s.sessions);
  const projectPath = useStore((s) => s.selectedProject?.path);
  const knownSids = new Set((Array.isArray(sessionsList) ? sessionsList : []).map((x) => x.sessionId));
  // ⑤ 后台代理(claude --bg)的请求:它的会话不开在任何窗格,①~④ 逐条都判不到,卡片
  //    会被整个藏掉 —— 用户看不到、代理等不到答复,只能超时按拒绝处理。这类请求无家可归
  //    是常态而非异常,故一律显示(单窗格);分屏只在活动窗格显示,防同一请求每格弹一遍。
  //    卡片自带"后台代理"标记,不会被误认成当前会话发起的操作。
  const rawMine = paneCount === 1
    ? all.filter((p) => {
        if (p.bgAgent) return true;                          // ⑤
        if (!p.sessionId) return true;                       // ②
        if (p.sessionId === selectedSid) return true;        // ①
        if (knownSids.has(p.sessionId)) return false;        // ③
        return !projectPath || !p.cwd || cwdWithin(p.cwd, projectPath); // ④
      })
    // 串扰#4②:分屏按【本 pane 的 prop sessionId】过滤,不用 selectedSid —— 那个带
    // `|| globalSid` 兜底,draft 窗格(prop=null)会借用 pane0 的 sid 显示 pane0 会话的
    // 审批卡(实测串显+重复弹,可在错误上下文里批准别会话的操作);pane0 也是 draft 时
    // 原 `!selectedSid ||` 短路更是显示全部会话的请求。改为:有 sid 严格匹配;draft 只
    // 显示"无 sessionId 的孤儿请求"(可能正是本 draft 发起的首个工具调用,不能漏)。
    // ④(分屏版):plan 回合 spawn 的新 sid 不在会话列表(knownSids)→ 按严格匹配无家可归,
    // 卡片不可见、回合永久卡死。补单窗格分支 ④ 的等价规则:仅在【活动窗格】的实例上,
    // 未知 sid 且请求 cwd 落在本 pane 项目路径下 → 显示。门控活动窗格防同一请求在
    // 每个窗格重复弹;路径缺失时放行(照抄单窗格 ④ 语义:宁可见不可卡死)。
    : all.filter((p) => {
        if (sessionId ? p.sessionId === sessionId : !p.sessionId) return true;
        const active = paneSessions?.[activeTabIndex];
        // 活动窗格判定(只门控下面的④,上一行"归属本窗格会话"的严格匹配不受影响):
        // 有窗格身份(tabIndex prop)按身份严判 —— 两窗格开同一 sessionId 时按会话比
        // 较两边都算"活动",④会双显;按身份只有真活动窗格渲染。无身份的调用方退回
        // 按会话匹配的旧行为(宁可双显不可全藏,卡全藏=回合卡死)。
        const paneIsActive = tabIndex != null
          ? tabIndex === activeTabIndex
          : (active?.sessionId || null) === (sessionId || null);
        if (!paneIsActive) return false; // 本实例非活动窗格
        if (p.bgAgent) return true;                                            // ⑤ 后台代理的请求无家可归,活动窗格接住
        if (!p.sessionId || knownSids.has(p.sessionId)) return false;          // 空 sid 走 draft 规则;已知别会话不串
        const panePath = active?.projectPath || projectPath;
        return !panePath || !p.cwd || cwdWithin(p.cwd, panePath);              // ④
      });
  // r316: 稳定排序确保阻塞式权限确认卡始终优先于非阻塞事后拦截卡（kind: 'auto_denial'）展示。
  const mine = [...rawMine].sort((a, b) => Number(a.kind === 'auto_denial') - Number(b.kind === 'auto_denial'));
  if (mine.length === 0) return null;

  const resolve = async (req, decision, reason, updatedInput, extra) => {
    setBusyId(req.id);
    // 共享提交器负责"送达为止":半死连接下自动重试,不再 15s 超时报错让用户
    // 手点重试(那是把送达责任推给用户 —— 死循环观感的来源)。转圈保持到送达,
    // 或卡片被 resolved 广播/对账撤掉(他端已解决)。转圈期间按钮 disabled,
    // 用户改不了选择 —— 第一次点击的决定必达。
    // updatedInput:SDK canUseTool 用 —— AskUserQuestion 的 {questions, answers}
    // 或被用户改过的工具入参。仅在提供时附带,保持旧 deny 路径不变。
    // extra:{ always } / { authorizeDir } —— 服务端 makeCanUseTool 据此构造
    // updatedPermissions(写规则 / 授权目录)。
    // r26-H1:nonce 随 permission:request 广播/loopback pending 补拉到达(store 透传,
    // 契约 C-H1),respond 必须回带,服务端逐字比对,缺失/不符一律 403。
    const ok = await respondPermission(req.id, {
      decision,
      reason,
      nonce: req.nonce,
      // r225:界面上点卡片的应答一律带 userConfirmed;强制确认卡只认带它的应答(白名单 / 自动代答不经这里,也代答不了强制确认卡)。
      userConfirmed: true,
      ...(updatedInput !== undefined ? { updatedInput } : {}),
      ...(extra || {}),
    });
    // 只有确实送达后才撤卡片(ok=false 仅剩"同 id 已在提交中"的并发重入,
    // 卡片去留交给先行的那次提交)。
    if (ok) removePendingPermission(req.id);
    setBusyId(null);
  };

  // r316: 事后显式拦截操作卡应答处理（提交中置禁用态、可恢复错误留卡展示、成功且 autoContinue 时携票据续跑）。
  const resolveAutoDenial = async (req, decision, always = false) => {
    setBusyId(req.id);
    setCardErrors((prev) => {
      if (!prev[req.id]) return prev;
      const next = { ...prev };
      delete next[req.id];
      return next;
    });
    const res = await respondPermissionDetailed(req.id, {
      decision,
      nonce: req.nonce,
      userConfirmed: true,
      ...(always ? { always: true } : {}),
    });
    setBusyId(null);
    if (res.ok) {
      removePendingPermission(req.id);
      if (res.body?.autoContinue === true && res.body?.continuation?.denialId) {
        onAutoContinue?.(res.body.continuation);
      }
      return;
    }
    if (!res.terminal) {
      setCardErrors((prev) => ({ ...prev, [req.id]: res.error || res.body?.error || '操作失败，请稍后重试' }));
    }
  };

  const whitelistAndAllow = async (req) => {
    // draft(sessionId=null)不写白名单:会落到共享键 cgui-perm-wl-none,之后任何
    // draft 的同名工具都会被 auto-allow 命中(串放行)。null 时仅放行当前请求。
    if (req.sessionId != null) whitelist(req.sessionId, req.toolName);
    // 勾选"本会话永远允许 X"时,把当前同会话同工具的其他待处理请求一并放行。它们
    // 在白名单写入之前就已并发发出(例:AI 一次抛 3 条 Bash),useWebSocket 的 auto-
    // allow 只对"之后"到达的请求生效,所以这几条会卡着要逐条点。这里补扫一次(#8)。
    // req.sessionId 为 null(draft 孤儿)时不补扫:null === null 会把【其他 draft 会话】
    // 的同名工具请求一并放行 → 只放行当前这一条,宁可少自动放行。
    // r151a 复审:补扫只带走"自己也能走白名单"的挂起请求 —— 第三方「自动」档上交的(mustPrompt)、越界的、危险命令
    // 都留着逐条确认(与实时 / 补拉两处白名单分支同口径,判定在 utils/sessionAllow.js)。
    const sameTool = batchWhitelistTargets(req, all, isDangerousCommand);
    await Promise.all([req, ...sameTool].map((r) => resolve(r, 'allow')));
  };

  // "始终允许":服务端 canUseTool 经 updatedPermissions 回传规则,由 CLI 写入
  // ~/.claude/settings.json 的 permissions.allow(优先用 SDK suggestions 的细粒度规则)。
  // 之后命中规则的调用在 CLI 规则层直接放行,不再进 canUseTool,GUI 与终端共享记忆。
  const alwaysAllow = (req) => resolve(req, 'allow', null, undefined, { always: true });

  // 越界卡"授权此目录":addDirectories(session 级;permanent=写 settings.json 的
  // permissions.additionalDirectories,跨会话与终端 CLI 生效)。
  const authorizeDir = (req, permanent) =>
    resolve(req, 'allow', null, undefined, { authorizeDir: permanent ? 'permanent' : 'session' });

  // Plan approved (SDK 引擎):allow ExitPlanMode → 模型退出 plan、在同一回合继续执行
  // (不再 deny+另起回合)。再把活跃 query 切到 acceptEdits,使后续写从"plan 硬拦"
  // 变为"经 canUseTool 弹窗"。onExecutePlan 仅用于同步 GUI 档位状态(已去掉 respawn)。
  const approvePlan = async (req) => {
    await resolve(req, 'allow');
    // 后台代理的计划卡:allow 回 hook 就完了。下面两步都是【当前窗格】的操作 ——
    // /chat/permission-mode 打的是 SDK 活跃 query(后台代理不在其中),onExecutePlan
    // 更是直接把当前窗格会话的档位改成 acceptEdits(permKey 取的是本窗格,不是 bg 会话)
    // = 批准别人的计划,污染自己的档位。
    if (req.bgAgent) return;
    try {
      await fetch('/api/chat/permission-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: req.sessionId, mode: 'acceptEdits' }),
      });
    } catch {}
    onExecutePlan?.();
  };

  // AskUserQuestion answered (SDK 引擎):allow + 结构化 answers,模型干净收到答案
  // (tool 视为成功)。跳过(无结构化答案)回退 deny + 备注,模型读文本继续。
  const answerQuestion = async (req, answerText, structured) => {
    if (structured && structured.answers) {
      await resolve(req, 'allow', null, { questions: structured.questions, answers: structured.answers });
    } else {
      await resolve(req, 'deny', `[用户已通过界面回答]\n${answerText}\n请直接据此继续，不要再次调用 AskUserQuestion。`);
    }
  };

  // kind 卡的两个作答:都复用 resolve 的送达重试/撤卡链路,只多带一个 content。
  // elicitation 提交 → 服务端翻译成 MCP 的 {action:'accept', content};
  // 拒绝(两张卡的「拒绝/取消」与 Esc)走裸 deny → decline / cancelled。
  const submitElicit = (req, content) => resolve(req, 'allow', null, undefined, { content });
  const chooseDialog = (req, result) => resolve(req, 'allow', null, undefined, { content: { result } });

  // Opt-in batch: resolve the SAME request (same tool + identical input) in the
  // OTHER sessions currently open in panes. Different requests are untouched.
  const sameInputKey = (r) => `${r.toolName} ${JSON.stringify(r.toolInput || {})}`;
  const paneSidSet = new Set(
    (paneSessions || []).slice(0, paneCount || 1).map((p) => p?.sessionId).filter(Boolean)
  );
  const matchesAcrossPanes = (req) => all.filter(
    (p) => p.id !== req.id
      && p.sessionId !== req.sessionId
      && paneSidSet.has(p.sessionId)
      && sameInputKey(p) === sameInputKey(req)
      // r225 / r316: 强制确认卡、事后拦截卡、未检查回退卡、需人工点击确认卡与默认拒绝卡均逐张确认，不跨窗格批量裁决。
      && p.forcedConfirm !== true && req.forcedConfirm !== true
      && p.kind !== 'auto_denial' && req.kind !== 'auto_denial'
      && p.autoModeUnchecked !== true && req.autoModeUnchecked !== true
      && p.requireUserConfirmed !== true && req.requireUserConfirmed !== true
      && p.defaultToNo !== true && req.defaultToNo !== true
      && p.mustPrompt !== true && req.mustPrompt !== true
  );
  const resolveSame = async (req, decision) => {
    const others = matchesAcrossPanes(req);
    await Promise.all([req, ...others].map((r) => resolve(r, decision)));
  };

  const isSubagentLead = mine[0].kind === 'subagent_spawn';
  const subagentItems = isSubagentLead ? mine.filter((r) => r.kind === 'subagent_spawn') : [];
  const restItems = isSubagentLead ? mine.filter((r) => r.kind !== 'subagent_spawn') : mine.slice(1);

  return (
    <div className="px-3 sm:px-6 pb-2 space-y-2 max-w-[var(--content-max)] mx-auto w-full min-w-0">
      {((!isSubagentLead && mine.length > 1) || (isSubagentLead && restItems.length > 0)) && (
        <div className="text-[0.75rem] text-ink-muted px-1">
          {mine.length} 个待处理请求 · 上面的先处理
        </div>
      )}
      {/* key=请求 id,六张卡一张不落:同类型请求连续出现时(计划打回后重新给计划、连续两次
          提问、连续两张越界卡),不给 key 的话 React 会把上一张卡的实例复用给下一个请求,
          上一张的本地 state —— 计划修改意见、问题选择、权限「记住」选项、目录永久授权勾选
          —— 连同 <details> 的展开态(非受控 DOM 态)会原样带进新卡并被提交。 */}
      {isSubagentLead ? (
        <SubagentSpawnCardGroup
          key={selectedSid || 'draft'}
          items={subagentItems}
          onRemove={removePendingPermission}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : mine[0].kind === 'elicitation' ? (
        <ElicitCard
          key={mine[0].id}
          req={mine[0]}
          onSubmit={submitElicit}
          onDecline={(r) => resolve(r, 'deny')}
          processing={busyId === mine[0].id}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : mine[0].kind === 'dialog' ? (
        <RefusalDialogCard
          key={mine[0].id}
          req={mine[0]}
          onChoose={chooseDialog}
          onCancel={(r) => resolve(r, 'deny')}
          processing={busyId === mine[0].id}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : (mine[0].kind === 'auto_denial' || mine[0].autoModeUnchecked === true) ? (
        <AutoModeCard
          key={mine[0].id}
          req={mine[0]}
          onResolve={resolve}
          onResolveAutoDenial={resolveAutoDenial}
          processing={busyId === mine[0].id}
          errorMsg={cardErrors[mine[0].id] || null}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : mine[0].toolName === 'ExitPlanMode' ? (
        <PlanReviewCard
          key={mine[0].id}
          req={mine[0]}
          onResolve={resolve}
          onApprove={approvePlan}
          processing={busyId === mine[0].id}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : mine[0].toolName === 'AskUserQuestion' ? (
        <AskQuestionCard
          key={mine[0].id}
          req={mine[0]}
          onAnswer={answerQuestion}
          processing={busyId === mine[0].id}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : mine[0].blockedPath && mine[0].insideWorkspace !== true ? ( /* r241(R225-1):只有真越界的请求画工作区外路径卡;工作区内的路径询问(服务端标 insideWorkspace)画普通确认卡。取代 r225 9.10-11「强制确认卡一律按普通卡显示」 */
        <BoundaryCard
          key={mine[0].id}
          req={mine[0]}
          onResolve={resolve}
          onAuthorizeDir={authorizeDir}
          processing={busyId === mine[0].id}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      ) : (
        <PermissionCard
          key={mine[0].id}
          req={mine[0]}
          onResolve={resolve}
          onWhitelistAndAllow={whitelistAndAllow}
          onAlwaysAllow={alwaysAllow}
          onResolveSame={resolveSame}
          sameCount={matchesAcrossPanes(mine[0]).length}
          processing={busyId === mine[0].id}
          position={0}
          hydrate={hydrate}
          tabIndex={tabIndex}
        />
      )}
      {restItems.map((req, i) => (
        <PendingPill key={req.id} req={req} position={(isSubagentLead ? subagentItems.length : 1) + i} />
      ))}
    </div>
  );
}
