import React, { useState, useEffect, useRef } from 'react';
import { Check, Circle, ClipboardList, Loader2, ChevronDown, ChevronRight, EyeOff } from './Icon.jsx';
import { MarkdownRenderer } from './MarkdownRenderer.jsx';
import { GenuiActionProvider } from '../genui/host/action-context.jsx';
import {
  readTodoCollapsed, writeTodoCollapsed, readTodoHidden, writeTodoHidden, shouldAutoCollapse,
} from '../utils/todoCollapse.js';
import { normalizePlanText, planIdentityKey, pruneHiddenPlanIdentities, visiblePlanItems } from '../utils/plan.js';

/**
 * 任务清单条,渲染在 composer 同一列内、紧贴输入框上方(作为输入框的"附着条",而非独立
 * 悬浮面板)。每次 TaskCreate/TaskUpdate 重建完整清单,最新一份为准 —— 见 currentTodos。
 * todos 为空则整块不渲染。
 *
 * 两个按钮:折叠(只留"任务清单"标题行 + "下一条")/ 隐藏(整块消失,只留一条"显示任务
 * 清单"小条,清单再更新也不自动再现;隐藏按会话记)。任务全部完成时自动折叠。
 */
export function TodoPanel({ todos, plan = '', plans = null, isStreaming = false, planKey = 'global', defaultExpanded = false }) {
  const hasTodos = Array.isArray(todos) && todos.length > 0;
  const visiblePlans = visiblePlanItems(plans, plan);
  if (!hasTodos && visiblePlans.length === 0) return null;
  // 计划卡与任务清单是两张独立并列的卡(兄弟节点),各自带外壳、各管各的隐藏 ——
  // 隐藏清单不影响计划,隐藏计划不影响清单。
  return (
    <>
      {visiblePlans.map((item) => (
        <PlanBlock
          key={item.signature}
          plan={item.plan}
          signature={item.signature}
          approved={item.approved === true}
          planKey={planKey}
        />
      ))}
      {hasTodos && <TodoChecklist todos={todos} isStreaming={isStreaming} planKey={planKey} defaultExpanded={defaultExpanded} />}
    </>
  );
}

// 隐藏后留下的极细"显示"小条:单行,点它取消隐藏恢复完整卡。别做大。
function ShowBar({ label, onClick }) {
  return (
    <button
      onClick={onClick}
      data-cgui="drawer-bare"
      className="mb-2 w-full flex items-center gap-1.5 px-3 py-1 text-[0.75rem] text-ink-faint hover:text-ink-muted transition-colors"
    >
      <ChevronRight size={11} className="shrink-0" />
      <span>{label}</span>
    </button>
  );
}

function TodoChecklist({ todos, isStreaming = false, planKey = 'global', defaultExpanded = false }) {
  // r30/r349: 当作为向上抽屉显式展开时默认展开完整清单，避免再折叠一层
  const [collapsed, setCollapsed] = useState(() => (defaultExpanded ? false : readTodoCollapsed()));
  const [localDoneMap, setLocalDoneMap] = useState({});
  // r34:隐藏是【按会话的开关】而非清单签名 —— 点了隐藏,清单再更新(内容/勾选)也不弹回来,
  // 只有用户自己点"显示任务清单"才恢复。旧实现记的是隐藏那一刻的签名,活跃回合里清单一动
  // 卡片就自己冒出来(用户实报)。
  const [hidden, setHidden] = useState(() => readTodoHidden(planKey));
  // 切会话(planKey 变)重新读该会话的隐藏开关,绝不继承上一个会话的隐藏态。
  useEffect(() => { setHidden(readTodoHidden(planKey)); }, [planKey]);
  // 清单签名(内容+状态拼接)只服务于下面"全部完成自动折叠一次"的去重,与隐藏无关 ——
  // 隐藏若也拿它当判据,清单一更新卡片就会自己弹回来(r34 用户实报)。
  const sig = todos.map((t) => `${t.content || ''}${t.status || ''}`).join('');
  const done = todos.filter((t) => t.status === 'completed').length;
  const total = todos.length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  const allComplete = total > 0 && done === total;
  const nextTodo = todos.find((t) => t.status === 'in_progress')
    || todos.find((t) => t.status === 'pending')
    || todos[todos.length - 1];

  // 全部完成 → 自动折叠,但每份"全完成快照"只折一次:ref 记已为哪个签名折叠过。这样用户
  // 手动展开后,AI 把某项重开再完成(签名回到同一个全完成态)不会再次强制折叠打断;只有真正
  // 换成内容不同的新清单完成时(签名不同)才再自动折叠。挂载时若已全完成也折叠一次。
  const collapsedForSigRef = useRef(null);
  useEffect(() => {
    if (shouldAutoCollapse(allComplete, sig, collapsedForSigRef.current)) {
      collapsedForSigRef.current = sig;
      setCollapsed(true);
    }
  }, [allComplete, sig]);

  // 已隐藏:只留一条可点"显示"小条(不占输入框空间),点它恢复。清单更新不再有任何影响 ——
  // 恢复显示的入口只有这一条小条(以及换会话:隐藏态按会话存,别的会话照常显示)。
  if (hidden) return (
    <ShowBar
      label="显示任务清单"
      onClick={() => { setHidden(false); writeTodoHidden(planKey, false); }}
    />
  );

  return (
    <section data-cgui="todo-panel" className="mb-2 rounded-panel border border-canvas-deep bg-[var(--cgui-surface-opaque)] overflow-hidden">
      {/* Header:折叠切换(整段可点)+ 右侧独立隐藏按钮(button 不可嵌套,故并列)。
          折叠时不画下边框,折叠后只剩"标题行 + 下一条"两行。 */}
      <div className={`w-full flex items-center gap-2 px-3 py-2 ${collapsed ? '' : 'border-b border-canvas-deep/60'}`}>
        <button
          onClick={() => setCollapsed((c) => { const n = !c; writeTodoCollapsed(n); return n; })}
          title={collapsed ? '展开任务清单' : '折叠(只留标题 + 下一条)'}
          className="flex items-center gap-2 flex-1 min-w-0 text-left hover:opacity-80 transition-opacity"
        >
          {collapsed ? <ChevronRight size={13} className="text-ink-faint shrink-0" /> : <ChevronDown size={13} className="text-ink-faint shrink-0" />}
          <span className="text-[0.75rem] font-body font-medium text-ink shrink-0">任务清单</span>
          <span className="text-[0.75rem] font-mono text-ink-faint shrink-0">{done}/{total}</span>
          <div className="flex-1 h-1 rounded-full bg-canvas-deep overflow-hidden">
            <div className="h-full bg-accent transition-all duration-300" style={{ width: `${pct}%` }} />
          </div>
          <span className="text-[0.75rem] font-mono text-ink-faint shrink-0">{pct}%</span>
        </button>
        <button
          onClick={() => { setHidden(true); writeTodoHidden(planKey, true); }}
          title="隐藏任务清单(整块收起,清单更新不再自动出现;点「显示任务清单」恢复)"
          className="shrink-0 p-1 rounded hover:bg-canvas-deep/40 text-ink-faint hover:text-ink-muted transition-colors"
        >
          <EyeOff size={13} />
        </button>
      </div>
      {/* 折叠:标题行 + 下一条;展开:完整清单(上限 40vh 滚动,给输入框留空间) */}
      {collapsed ? (
        <div className="py-1.5">
          {nextTodo && (
            <TodoRow
              todo={nextTodo}
              streaming={isStreaming}
              localDone={Boolean(localDoneMap[nextTodo.id ?? nextTodo.taskId ?? nextTodo.content ?? 'next'])}
              onToggleLocalDone={() => {
                const k = nextTodo.id ?? nextTodo.taskId ?? nextTodo.content ?? 'next';
                setLocalDoneMap((prev) => ({ ...prev, [k]: !prev[k] }));
              }}
            />
          )}
        </div>
      ) : (
        <div className="max-h-[calc(var(--app-h,100%)*0.4)] overflow-y-auto py-1.5">
          {todos.map((t, i) => {
            const k = t.id ?? t.taskId ?? t.content ?? i;
            return (
              <TodoRow
                key={k}
                todo={t}
                streaming={isStreaming}
                localDone={Boolean(localDoneMap[k])}
                onToggleLocalDone={() => setLocalDoneMap((prev) => ({ ...prev, [k]: !prev[k] }))}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * 已批准计划的常驻块:默认折叠成一行标题(不挤输入区),展开后 markdown 渲染全文
 * (上限 40vh 滚动)。隐藏按钮按"计划全文"记忆——同一份计划隐藏后不再出现,
 * 下次批准新计划(文本不同)自动恢复。注意与任务清单不同:计划卡隐藏按【计划全文】记
 * (同一份计划一直隐藏、换新计划恢复),任务清单隐藏按【会话】记一个开关(r34)。
 * markdown 只在展开时渲染,避免长计划在折叠态也参与输入区的高频重渲。
 */
function PlanBlock({ plan, signature = normalizePlanText(plan), approved = true, planKey = 'global' }) {
  const hideKey = `cgui-plan-hidden:${planKey || 'global'}:${planIdentityKey(signature)}`;
  const legacyHideKey = `cgui-plan-hidden:${planKey || 'global'}`;
  const [open, setOpen] = useState(false);
  const [hiddenPlan, setHiddenPlan] = useState(() => {
    try {
      return localStorage.getItem(hideKey) === signature || localStorage.getItem(legacyHideKey) === plan
        ? signature : null;
    } catch { return null; }
  });
  // 持久化隐藏状态:同一条计划切会话仍保持隐藏;新计划到达时自动显示。
  useEffect(() => {
    let saved = null;
    let legacySaved = null;
    try {
      saved = localStorage.getItem(hideKey);
      legacySaved = localStorage.getItem(legacyHideKey);
      if (saved !== signature && legacySaved === plan) {
        localStorage.setItem(hideKey, signature);
        localStorage.removeItem(legacyHideKey);
        saved = signature;
      }
    } catch {}
    setHiddenPlan(saved === signature ? signature : null);
  }, [hideKey, legacyHideKey, plan, signature]);
  const hidePlan = () => {
    setHiddenPlan(signature);
    try {
      localStorage.setItem(hideKey, signature);
      if (localStorage.getItem(legacyHideKey) === plan) localStorage.removeItem(legacyHideKey);
      pruneHiddenPlanIdentities(localStorage, planKey || 'global', hideKey);
    } catch {}
  };
  const showPlan = () => {
    setHiddenPlan(null);
    try { localStorage.removeItem(hideKey); localStorage.removeItem(legacyHideKey); } catch {}
  };
  // 已隐藏:留一条可点"显示"小条恢复;批准新计划(plan 变)仍自动恢复完整卡。
  if (hiddenPlan === signature) return <ShowBar label="显示计划" onClick={showPlan} />;
  return (
    <section data-cgui="todo-panel" data-testid="plan-card" className="mb-2 rounded-panel border border-canvas-deep bg-[var(--cgui-surface-opaque)] overflow-hidden">
      <div className="w-full flex items-center gap-2 px-3 py-2">
        <button
          onClick={() => setOpen((o) => !o)}
          title={open ? '收起计划全文' : '展开查看计划全文'}
          data-testid="plan-toggle"
          aria-expanded={open}
          className="flex items-center gap-2 flex-1 min-w-0 text-left hover:opacity-80 transition-opacity"
        >
          {open ? <ChevronDown size={13} className="text-ink-faint shrink-0" /> : <ChevronRight size={13} className="text-ink-faint shrink-0" />}
          <ClipboardList size={13} className="text-accent shrink-0" />
          <span className="text-[0.75rem] font-body font-medium text-ink shrink-0">
            {approved ? '已批准的计划' : '计划待审查'}
          </span>
          {!open && (
            <span className="text-[0.75rem] text-ink-faint truncate">
              {plan.split('\n')[0].replace(/^#+\s*/, '')}
            </span>
          )}
        </button>
        <button
          onClick={hidePlan}
          title="隐藏计划(批准新计划时自动再现)"
          data-testid="plan-hide"
          aria-label="隐藏计划"
          className="shrink-0 p-1 rounded hover:bg-canvas-deep/40 text-ink-faint hover:text-ink-muted transition-colors"
        >
          <EyeOff size={13} />
        </button>
      </div>
      {open && (
        // MarkdownRenderer 顶层自带 text-[0.9375rem] 基准(标题用 em 相对字号),这里是输入框
        // 上方的小面板,用后代选择器把基准压到 12.5px,整套排版等比缩小。
        <div className="px-3 pb-2.5 max-h-[calc(var(--app-h,100%)*0.4)] overflow-y-auto [&_.markdown-content]:text-[0.8125rem]">
          {/* B4 显式只读退出(PLAN §1.3.2 / INTERFACE §3.4):任务清单面板是只读面。 */}
          <GenuiActionProvider value={null}>
            <MarkdownRenderer content={plan} />
          </GenuiActionProvider>
        </div>
      )}
    </section>
  );
}

function TodoRow({ todo, streaming = false, localDone = false, onToggleLocalDone = null }) {
  const rawStatus = todo.status || 'pending';
  const status = localDone ? 'completed' : rawStatus;
  // Claude convention: when in_progress, show the activeForm (present-tense
  // progressive). Fall back to content if activeForm is missing.
  const label = rawStatus === 'in_progress'
    ? (todo.activeForm || todo.content || '')
    : (todo.content || '');

  let Icon, iconCls, textCls;
  if (status === 'completed') {
    Icon = Check;
    iconCls = 'text-success';
    textCls = 'cgui-todo-strike';
  } else if (status === 'in_progress') {
    Icon = Loader2;
    // 仅在会话【真的在流式】时转圈;停止/非流式时渲染静态图标——否则会话停了那条 in_progress
    // 还无限转圈(派生态永远停在 in_progress,不看会话是否在跑,用户实报)。
    iconCls = streaming ? 'text-accent animate-spin' : 'text-accent/60';
    textCls = 'text-ink font-medium';
  } else {
    Icon = Circle;
    iconCls = 'text-ink-ghost';
    textCls = 'text-ink-soft';
  }

  return (
    <button
      type="button"
      onClick={onToggleLocalDone || undefined}
      data-todo-status={status}
      className="w-full text-left flex items-start gap-2 px-3 py-1.5 hover:bg-canvas-deep/40 transition-colors"
    >
      <Icon size={13} className={`${iconCls} shrink-0 mt-0.5`} strokeWidth={status === 'completed' ? 3 : 2} />
      <span className={`text-[0.8125rem] font-body leading-snug ${textCls}`}>{label}</span>
    </button>
  );
}
