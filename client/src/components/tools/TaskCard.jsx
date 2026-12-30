import React, { useState, useContext } from 'react';
import { Loader2, Maximize2, CheckCircle2, XCircle, CircleSlash, Square } from '../Icon.jsx';
import { useStore } from '../../stores/sessionStore.js';
import { formatTaskProgressUsage, sanitizeProgressText } from '../../utils/streamProgress.js';
import { MarkdownRenderer } from '../MarkdownRenderer.jsx';
import { extractToolResultText } from '../../utils/toolResult.js';
import { resolveOwnedAgent } from '../../utils/agentOwner.js';
import { fetchAgentHistory, historyLegacyArrays, shouldApplyHistory, splitAgentReply, splitHistoryBlocks, agentModelLabel, historyModelFields, taskRunEvidence } from '../../utils/agentView.js';
import ErrorPlainText from '../ErrorPlainText.jsx';
import { confirmDialog } from '../../utils/confirmDialog.jsx';
import { SubagentCostContext, SubagentCostTag } from './SubagentCost.jsx';
import { RunMatrixIcon } from '../RunMatrixIcon.jsx';

// 卡片归属:这张 Task 卡渲染在【哪个会话】里(历史 turn 的 record.sessionId,
// 由 TurnBubble 供给)。activeAgents 是按 tool_use.id 的全局表,而分支(fork)复制出的
// 卡片与源会话共用同一批 id —— 没有归属就会取到源会话正在跑的 agent(Bug5)。
// 用 context 而不是逐层 prop:TaskCard 有四条渲染路径(renderRichToolCard /
// ToolCallsGroup / WorkGroup / CoworkBlocks),逐层加 prop 要改 5 个签名 8 个调用点,
// 漏一条就漏一条串扰。默认 null = 不判定(流式本地 turn 无 sessionId,行为不变)。
export const TaskOwnerContext = React.createContext(null);

// 单卡停止落空提示(TaskCard / SubagentView 同一份文案)。
// 落空的真实含义是【服务端的任务表里没有这个 task】:服务端 stop-task 回 stopped:false
// 的四种情形中,实际命中的必然是"liveTasks 反查不到 toolUseId"。原文案把它解释成
// 「当前 provider 不上报任务事件」是误诊 —— 代码从没判过 provider,而任务早已结束、
// 宿主进程重启丢了记账同样会走到这里。按 procAlive(本会话还有没有可停的进程)区分。
export function stopNoOwnerNotice(procAlive) {
  return procAlive
    ? '该任务在服务端的任务表中已不存在,通常是它早已结束,或宿主进程重启后丢失了记账。卡片已标记为已结束。\n若主回合仍在进行,请用输入框旁的停止键停止当前回合。'
    : '本会话已无运行中的进程,该任务已经结束。卡片已标记为已结束。';
}

// Subagent card — Task tool calls. Pulls the live agent state (text/thinking/
// tool calls accumulated from stream_events with parent_tool_use_id) out of
// the store and renders them indented under the parent turn.
//
// `toolCall` here is the parent Task tool_use; toolCall.id matches the key
// in store.activeAgents.

// r154:子代理卡运行中沿整圈边框的流光。8 层同心描边(pathLength=100 的虚线段)叠成梭形:
// 越靠中心越粗越亮、两头渐细渐隐,同步绕边一圈。样式见 index.css 的 .agent-beam;
// 不依赖 mask / offset-path,减弱动画下整个隐藏。只在运行中渲染,结束即卸载。
function AgentBeam() {
  return (
    <svg data-agent-beam="" className="agent-beam" aria-hidden="true" focusable="false">
      {[1, 2, 3, 4, 5, 6, 7, 8].map((k) => (
        <rect key={k} data-beam-layer="" className={`bl${k}`} width="100%" height="100%" rx="7.5" pathLength="100" />
      ))}
    </svg>
  );
}
export function TaskCard({ toolCall }) {
  const [expanded, setExpanded] = useState(false);
  // A 项:该子代理自己的费用(数值来自本回合 subUsage.agents[] 里 toolUseId 同名的那条)。
  // 说清口径:轮末那个数字只算主循环,子代理的花费不并进去(用户问"是不是漏算了")。
  const subagentCost = useContext(SubagentCostContext);
  // A 项(用户需求,契约 §10.3):后台子代理(run_in_background)的金额只在监控面板显示,
  // 对话流这张卡片不显示(前台子代理才是"卡片 + 面板都显示")。判定依据就是这次工具调用
  // 自己的 input.run_in_background —— jsonl 的 tool_use.input 原样透传(history 走
  // session-reader 的 input:c.input、流式块也带 input),不去猜 tool_result 的 isAsync。
  const isBackgroundSubagent = toolCall.input?.run_in_background === true;
  // 归属校验:store 里同 id 的条目若属于别的会话(分支复制出的卡片撞源会话的
  // tool_use.id),当它不存在 —— 自然落进下面的 isInterrupted 残骸分支。
  const ownerSid = useContext(TaskOwnerContext);
  const agent = resolveOwnedAgent(useStore((s) => s.activeAgents[toolCall.id]), ownerSid);
  const setViewingAgent = useStore((s) => s.setViewingAgent);
  // R1: 某些 CLI 版本不往父流发 parent_tool_use_id 事件,activeAgents 永远没有
  // model。兜底:会话对象的 subagents(server 从 subagents/*.meta.json + jsonl
  // 提取)按 toolUseId(全局唯一)对回本卡片。优先查实时刷新的 sessions 列表,
  // 再退到选中态快照。选择器只返回既有引用,find 在外面做(防 #185)。
  const sessionsList = useStore((s) => s.sessions);
  const paneSession = useStore((s) => s.paneSessions[s.activeTabIndex] || s.selectedSession);
  let metaAgent;
  for (const sess of [...(Array.isArray(sessionsList) ? sessionsList : []), paneSession]) {
    metaAgent = sess?.subagents?.find?.((a) => a.toolUseId === toolCall.id);
    if (metaAgent) break;
  }
  // r200:换过模型时显示「原 → 新」(直播按先后记的列表 / 历史列表给的首尾);只有一个模型时照旧。
  const agentModel = agentModelLabel(agent, metaAgent);

  // 名称优先级:命名实例名(teammateName / input.name,SendMessage({to}) 寻址用的真名)
  // → input.subagent_type(web-search-agent 等具体类型名)→ store 里的 agent.name →
  // server 提取的 metaAgent.agentType。最后才回退泛化文案。
  // 真名排最前(D6 实测):模型给命名 agent 时【同时】带 subagent_type
  // ({name:"probe1", subagent_type:"general-purpose"}),类型名在前会把卡片显示成
  // GENERAL-PURPOSE,一批命名队友全长一个样、分不清谁是谁。
  // store 里的 agent.name 在某些 provider 下会停留在字面 'Agent'/'Task'(input 未解析成功时),
  // 这种情况下优先用 metaAgent.agentType 还原具体名。
  const rawName = agent?.teammateName || toolCall.input?.name || toolCall.input?.subagent_type || agent?.name || null;
  const isGeneric = !rawName || rawName === 'Task' || rawName === 'Agent';
  const subagentType = (isGeneric && metaAgent?.agentType) ? metaAgent.agentType : (rawName || '子代理');
  const description = toolCall.input?.description || agent?.description || '';
  const progressSummary = sanitizeProgressText(agent?.progressSummary, 120);
  const displayDescription = progressSummary || description;
  const progressUsageText = formatTaskProgressUsage(agent?.progressUsage);
  const prompt = toolCall.input?.prompt || '';

  // W1:完成判定与 Subagent 监控同源(activeAgents.status)。只看 toolCall.result 时,
  // 切走会话期间 tool_result 没写进本地流式副本 → 监控显示"完成"而卡片永远转圈。
  const agentDone = agent?.status === 'done' || agent?.status === 'error' || agent?.status === 'stopped';
  // 中断残骸:内存无此 agent(活着的 Task 必有 activeAgents 条目)且无 tool_result。
  // fork 复制来的"运行中"子代理、app 重启后打开的被中断会话都落在这里——不能再当
  // 运行中转圈(之前永远三点脉冲),按已停止显示。
  // 注意:fork 那一路此前【走不到这里】—— 源会话还在跑时同 id 的 agent 查得到,
  // 这条兜底整条失效。上面的归属校验把它判成"不存在",兜底才真正生效。
  const isInterrupted = !agent && !toolCall.result;
  const isError = toolCall.result?.isError || agent?.status === 'error';
  // 已停止:主会话被停(stopped)或中断残骸。显示灰色断环,不再冒充绿勾"完成"。
  const isStopped = !isError && (agent?.status === 'stopped' || isInterrupted);
  // 完成判定(v0.2.210 勾号过早根治):有活跃 agent 时以 agent.status 为准(task_notification/
  // 顶层 result 收口才 done),不被 tool_result 的 124ms 提前回执误点亮;无 agent(历史会话/
  // 中断残骸/不发父流事件的 provider)才回退看 toolCall.result。
  const isDone = agent ? agentDone : (!!toolCall.result || isInterrupted);
  const isWorking = !isDone;
  // settledBy(批A):这条终态是【对账猜出来的】—— 服务端存活集里已经没有它了(level 剪枝),
  // 或者单卡停止时服务端任务表反查落空。我们只知道"它结束了",不知道成功还是失败,
  // 所以不给绿勾(冒充成功),给中性灰环。真权威终态一到 finalizeAgent 会清掉这个标记。
  const isSettledUnknown = isDone && !isError && !isStopped && !!agent?.settledBy;

  // D5:单卡停止对不发 task 事件的 provider 会静默失败(乐观 stopped → 闪回 working),
  // 用户以为按钮坏了。noOwner = 没有任何 slot 认领这个 task,提示一次并指向主停止键。
  // 停止路由按【卡片归属】优先:agent.sessionId 是发起时钉的会话(分支场景=源会话),
  // 排在前面就会把停止请求打到源会话头上(Bug5 现象②)。paneSession 是【焦点窗格】,
  // 分屏下随焦点漂移,只能垫底。
  const stopThisAgent = async () => {
    const r = await useStore.getState().stopSingleTask(ownerSid || agent?.sessionId || paneSession?.sessionId || null, toolCall.id);
    if (r?.noOwner) confirmDialog(stopNoOwnerNotice(r.procAlive), { confirmText: '知道了' });
    else if (r?.error) confirmDialog(r.error, { confirmText: '知道了' });   // R12:错归属/超时未确认都要看得见
  };

  // P2: 历史会话重载后 activeAgents(内存态)是空的,点放大查不到数据 → 之前没反应。
  // 兜底:打开前若 store 无此 agent,先从 toolCall 的 input/result 注册一份,再进入。
  const openAgentView = (e) => {
    e.stopPropagation();
    const st = useStore.getState();
    // 条目【存在但不归本会话】(分支复制来的同 id)时不能补写:activeAgents 按
    // tool_use.id 全局唯一,upsert 会把源会话那条正在跑的 agent 直接覆盖掉(新串扰)。
    // 因此只在完全没有条目时 hydrate;归属不符的照旧进视图,SubagentView 用同一判定
    // 显示「该子代理数据已不可用」,不会渲染源会话的实时内容。
    if (!st.activeAgents[toolCall.id]) {
      const resContent = toolCall.result?.content;
      const cardOwner = ownerSid || st.paneSessions[st.activeTabIndex]?.sessionId || st.selectedSession?.sessionId || null;
      const parentMsgs = cardOwner && st.paneMessagesSid?.[st.activeTabIndex] === cardOwner ? st.paneMessages?.[st.activeTabIndex] : null;
      const evidenceNow = taskRunEvidence(parentMsgs, toolCall.id);
      const inFlight = evidenceNow === 'running';
      st.upsertAgent(toolCall.id, {
        // hydrated:这条是翻历史时为了放大视图现补的,不是本次对话跑起来的子代理 ——
        // 监控面板据此排除,否则每点开一张历史 Task 卡就往「已完成」里塞一条久远条目。
        hydrated: true,
        name: subagentType,
        description,
        prompt,
        model: agent?.model || metaAgent?.model || null,
        models: Array.isArray(metaAgent?.models) ? metaAgent.models : null,
        // 中断残骸注册为 stopped 而非 working:否则放大视图对早已死掉的 Task 永远转圈。
        // 只有母会话消息的运行证据说在跑(后台启动回执后尚无终态通知,或前台未回结果)才水合为在跑并带
        // hydratedInFlight;证据 ended 或拿不到证据时按原样(有结果 done / 无结果 working)水合,
        // 历史已完成/失败的后台任务不标在跑。
        status: isError ? 'error' : (isStopped ? 'stopped' : (inFlight || !toolCall.result ? 'working' : 'done')),
        startedAt: Date.now(),
        // 归属优先取卡片自己的会话:补写的条目与卡片同源,下一帧才过得了归属校验。
        sessionId: cardOwner,
        // R12:没有自己的转写(分支复制品)= 本实例没有它的运行证据,停止按钮不给。
        hasTranscript: !!metaAgent?.sessionId,
        result: resContent != null ? extractToolResultText(resContent) : null,
        ...(inFlight ? { hydratedInFlight: true } : {}),
      });
      // R12 水合完整转写:历史子代理的 prompt/思考/工具/正文躺在 subagents/agent-*.jsonl,
      // 此前没人读 → 放大只有 prompt+最终结果("过程假丢失")。按原顺序读回 view.blocks
      // (服务端已保序),不再自己把三个数组拍平再拼 —— 那正是时序丢失的来源。
      const agentSid = metaAgent?.sessionId;
      const hash = metaAgent?.projectHash || paneSession?.projectHash;
      if (agentSid && hash) {
        const cardOwner = ownerSid || st.paneSessions[st.activeTabIndex]?.sessionId || st.selectedSession?.sessionId || null;
        fetchAgentHistory({ agentSessionId: agentSid, projectHash: hash })
          .then((res) => {
            if (!res.ok) return;   // 读不回来就保留已水合的 prompt/结果,不装假内容
            // 迟到响应丢弃:目标已变(条目被换掉/归属变了/已不是我们水合的那条)就不写。
            if (!shouldApplyHistory(useStore.getState().activeAgents[toolCall.id], cardOwner)) return;
            const { prompt: histPrompt, blocks } = splitHistoryBlocks(res.blocks);
            useStore.getState().upsertAgent(toolCall.id, {
              blocks,
              // 卡片内联展开读的是这三个平铺数组(视图走 blocks):两边都填,改读法不丢内容。
              ...historyLegacyArrays(blocks),
              agentSessionId: agentSid,
              agentProjectHash: hash,
              ...(histPrompt ? { prompt: histPrompt } : null),
              ...historyModelFields(res), // r200:完整的模型先后与被拦信息(子代理页的「原 → 新」与说明行)
              // r244:子代理页面按会话消息画(与主会话同一个 MessageList);historyBlockCount = 这批块的条数,读历史之后流进来的块接在它后面。
              ...(res.messages ? { historyMessages: res.messages, historyBlockCount: blocks.length } : null),
            });
          })
          .catch(() => {});
      }
    }
    st.setViewingAgent(st.activeTabIndex, toolCall.id);  // AZ6:渲染所在/焦点 pane
  };

  // r183b:子代理回复分段 —— 上游报错原文(errorText)原样显示,其余正文照旧 Markdown(与监控面板共用)。
  const replySegments = agent ? splitAgentReply(agent) : [];
  const thinkingOut = agent ? agent.thinking.join('') : '';
  const childTools = agent?.toolCalls || [];

  // 重设计(用户反馈原 accent 描边 + 实色标签太丑):生产级克制 —— 极细中性
  // 边框卡,去大色块;左侧图标位 = 运行中九宫格 + 沿边框一圈的流光(r154)/ 结束后几何 agent
  // 图标 + 状态角点(绿/红);代理类型用小号大写字距标签(ink-muted),任务描述
  // 折叠行淡色(.cg-fold);子代理窗口入口悬停浮现(展开态与触屏常显)。
  // 命名 group/tc:TurnBubble 外层已有 group,避免嵌套 group 互相触发。
  return (
    <div className="group/tc relative border border-canvas-deep rounded-lg overflow-hidden bg-canvas animate-fade-up">
      {isWorking && <AgentBeam />}
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded ? 'true' : 'false'}
        className="cg-fold w-full pl-3 pr-2 py-2 flex items-center gap-2.5 hover:bg-canvas-warm text-left cursor-pointer"
      >
        {/* 图标位:运行中=九宫格追逐(与侧栏同款);完成=绿色圆圈√;出错=红色圆圈×;已停止/中断=灰色断环 */}
        <span className="relative shrink-0 w-5 h-5 flex items-center justify-center text-ink-muted">
          {isWorking ? (
            <span className="inline-flex" role="img" aria-label="运行中"><RunMatrixIcon size={14} /></span>
          ) : isError ? (
            <XCircle size={16} className="text-error" aria-label="子代理出错" />
          ) : isStopped ? (
            <CircleSlash size={16} className="text-ink-faint" aria-label="子代理已停止" />
          ) : isSettledUnknown ? (
            <CircleSlash size={16} className="text-ink-faint" aria-label="子代理已结束"
              title="该任务在服务端的任务表中已不存在,判定为已结束;未收到最终状态,成败未知。" />
          ) : (
            <CheckCircle2 size={16} className="text-success" aria-label="子代理完成" />
          )}
        </span>
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-[length:var(--fs-meta)] leading-[1.2] uppercase tracking-[0.12em] font-body shrink-0" title={`子代理: ${subagentType}`}>
              {subagentType}
            </span>
            {agentModel && (
              <span className="text-[length:var(--fs-meta)] leading-[1.2] font-mono truncate" title="该子代理实际使用的模型">
                {agentModel}
              </span>
            )}
            {progressUsageText && (
              <span data-testid="task-progress-usage" className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint shrink-0 tabular-nums">
                {progressUsageText}
              </span>
            )}
            {/* 后台子代理不画金额(金额只在监控面板),连「未能计价」小标也不画 —— 契约 §10.3 */}
            {!isBackgroundSubagent && (
              <SubagentCostTag
                entry={subagentCost?.index?.byToolUseId?.get(toolCall.id)}
                showMissing={subagentCost?.history === true}
                title="该子代理自己的费用（按它自己的模型与调用时刻计价；不含在主回合金额里）"
              />
            )}
          </div>
          {displayDescription && (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body truncate mt-0.5">
              {displayDescription}
            </div>
          )}
        </div>
        {/* 部件①单卡停止:仅有活 agent 且非终态(isWorking)时常显。停止走 store action
            (反查 pid + stop-task 端点 + 乐观收尾);stopPropagation 防触发外层展开。 */}
        {isWorking && agent && (
          <span
            role="button"
            tabIndex={0}
            onClick={(e) => { e.stopPropagation(); stopThisAgent(); }}
            className="shrink-0 p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 transition-colors cursor-pointer"
            title="停止该子代理/teammate"
          >
            <Square size={14} className="fill-current" />
          </span>
        )}
        {/* 悬停浮现:子代理窗口入口(#9);r158 起卡头没有展开箭头。触屏无 hover,常显淡态 */}
        <span className={`shrink-0 flex items-center gap-0.5 transition-opacity ${expanded ? 'opacity-100' : 'opacity-0 group-hover/tc:opacity-100 max-md:opacity-60'}`}>
          <span
            role="button"
            tabIndex={0}
            onClick={openAgentView}
            className="p-1 rounded text-ink-faint hover:text-accent hover:bg-accent-subtle transition-colors cursor-pointer"
            title="在子代理会话窗口打开"
          >
            <Maximize2 size={14} />
          </span>
        </span>
      </button>

      {expanded && (
        <div className="border-t border-canvas-deep pl-3 ml-[21px] border-l border-l-canvas-deep bg-canvas">
          {prompt && (
            <details className="px-3 py-2 border-b border-canvas-deep">
              <summary className="cursor-pointer text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body">
                派发 Prompt
              </summary>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body whitespace-pre-wrap mt-2 max-h-32 overflow-y-auto">
                {prompt}
              </div>
            </details>
          )}

          {thinkingOut && (
            <details className="px-3 py-2 border-b border-canvas-deep">
              <summary className="cursor-pointer text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body">
                子代理思考
              </summary>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body whitespace-pre-wrap mt-2 max-h-48 overflow-y-auto">
                {thinkingOut}
              </div>
            </details>
          )}

          {childTools.length > 0 && (
            <div className="px-3 py-2 border-b border-canvas-deep space-y-1">
              <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body mb-1">
                子代理调用工具 ({childTools.length})
              </div>
              {childTools.map((tc, i) => (
                <div key={tc.id || i} className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-soft flex items-center gap-1.5">
                  <span className="w-1 h-1 rounded-full bg-accent/60" />
                  <span>{tc.name}</span>
                  {tc.result ? (
                    tc.result.isError
                      ? <span className="text-error">✗</span>
                      : <span className="text-success">✓</span>
                  ) : isStopped ? (
                    // 已停止:没结果的内部工具是被掐断的,给灰色短横不能冒充成功
                    <span className="text-ink-faint">–</span>
                  ) : isDone ? (
                    // U7:Task 整体已收尾,内部工具必然结束 —— 不再转圈。
                    <span className="text-success">✓</span>
                  ) : (
                    <Loader2 size={14} className="text-ink-faint animate-spin" />
                  )}
                </div>
              ))}
            </div>
          )}

          {replySegments.length > 0 && (
            <div className="px-3 py-2 border-b border-canvas-deep">
              <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body mb-1">
                子代理回复
              </div>
              <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] text-ink font-body">
                {replySegments.map((seg, i) => (seg.errorText
                  ? <ErrorPlainText key={`r-${i}`} text={seg.content} />
                  : <MarkdownRenderer key={`r-${i}`} content={seg.content} />))}
              </div>
            </div>
          )}

          {toolCall.result && (
            <details className="px-3 py-2">
              <summary className="cursor-pointer text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body">
                Task 工具最终结果
              </summary>
              <pre className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono whitespace-pre-wrap mt-2 max-h-64 overflow-y-auto p-2 rounded ${
                isError ? 'bg-error-subtle text-error' : 'bg-canvas-warm text-ink-muted'
              }`}>
                {String(toolCall.result.content || '').slice(0, 8000)}
              </pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
