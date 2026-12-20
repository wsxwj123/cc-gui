// CK-3: 使用指引。逐个高亮界面功能按钮,下方浮出说明文字。
// 目标元素通过 data-tour="<id>" 定位;找不到的步骤自动跳过(如无项目态 composer 不在 DOM)。
// 左栏是会话列表还是项目列表 → 动态裁剪对应步骤(避免在项目列表讲会话、反之亦然)。
// 顺序按视觉上→下、左→右:顶栏(侧栏开关 → 右簇 Provider/模型/分屏/远程/主题 → 竖轨面板)
// → 会话头(徽章 / ⋮)→ 左栏(列表 / 新建)→ 输入框(composer / 权限 / 推理力度 / 附件 / 旁问)
// → help 收尾。权限、推理力度、附件、旁问各有独立步骤(data-tour=mode-selector/effort-selector/
// attach/aside 挂 ChatInput 工具行按钮,paneIsActive 门控;位置随 r251 迁回输入框)。
// 机制:步骤可带 enter(进入该步骤时 dispatch 的 window 事件,支持数组)——
//  · cgui:tour-ensure-draft:无会话时在活跃窗格自动建 draft(App 监听;无项目则不建,步骤自动跳过)
//  · cgui:dock-rail-open:展开顶栏面板坞 rail
// enter 先派发再找锚点(draft/菜单/rail 是异步渲染,给 3×150ms 重试),仍找不到才顺延跳过。
import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { X, ArrowRight, ArrowLeft } from './Icon.jsx';

// Layout C 右侧常驻 12 面板竖轨（按界面从上到下顺序，覆盖全部 12 项功能面板，无需再展开折叠坞）。
const PANEL_STEPS = [
  ['panel-files',    '右侧竖轨 · 12 面板', '文件浏览器', '工作区文件树：查看 / 编辑 / 预览文件，右键可把文件添加到对话上下文；HTML/SVG 可停靠至产物坞并排预览。'],
  ['panel-changes',  '右侧竖轨 · 12 面板', '文件审查', '按回合查看 AI 修改了哪些文件（Diff 对比），不满意可一键回滚或还原单个文件。'],
  ['panel-monitor',  '右侧竖轨 · 12 面板', '全局 Subagent 监控', '查看全部会话的子代理与后台任务实时状态，支持逐个停止与查看详情。'],
  ['panel-term',     '右侧竖轨 · 12 面板', '内置终端', '独立内置终端（node-pty + xterm），代码块点击运行也会直接发送到此处执行。'],
  ['panel-agents',   '右侧竖轨 · 12 面板', 'Agent 管理', '管理自定义子代理（写入 ~/.claude/agents）。\n· 内置 orchestrator / explorer / oracle / designer / fixer 等预设首次启动已自动安装，在此可查看 / 编辑 / 重装'],
  ['panel-mcp',      '右侧竖轨 · 12 面板', '工具（MCP · 插件）', 'MCP 服务器与插件的启停、工作区 .mcp.json 逐项批准、测试与配置管理。'],
  ['panel-skills',   '右侧竖轨 · 12 面板', '技能管理', '查看本机技能、从 GitHub / Gitee 仓库导入官方或社区技能。'],
  ['panel-memory',   '右侧竖轨 · 12 面板', 'CLAUDE.md 指令与记忆', '管理 CLAUDE.md 四级指令、自动记忆与常用提示词库。'],
  ['panel-market',   '右侧竖轨 · 12 面板', '扩展市场', '统一浏览与安装技能、插件和 MCP 注册表条目，一键预填配置。'],
  ['panel-usage',    '右侧竖轨 · 12 面板', '用量统计', 'Token 消耗、费用统计、缓存命中率趋势与 /insights 活跃报告，可导出 CSV。'],
  ['panel-image',    '右侧竖轨 · 12 面板', '生图工作台', '配置自定义生图 Provider（OpenAI / Gemini / 对话接口），支持文生图、图生图与后台多图并行任务列表。'],
  ['panel-settings', '右侧竖轨 · 12 面板', '通用设置', '更新 / 会话 / 环境 / 权限 / Hooks / 网络 / 高级共 7 个标签页；顶部可搜索设置项。\n· 进程管理归并至「高级」底部（也可按 Cmd/Ctrl+7 直达）；按 Cmd/Ctrl+/ 随时打开快捷键速查表。'],
];

function buildSteps(hasProject) {
  // Layout C 空间导览动线：严格遵循「从上到下、从左到右、分块分组」——
  //   一、顶栏（左组 → 模型与布局组 → 系统组，自左向右）
  //   二、左侧会话栏（头部工具组 → 会话列表 → 新建会话，自上而下）
  //   三、中央主会话区（会话头 → 输入框上方监控与状态胶囊 → 输入框本体与附件/旁问，自上而下）
  //   四、最右侧 12 面板竖轨（竖轨总览 → 12 个功能面板自上而下）
  const steps = [
    // ── ① 顶栏 · 左侧组（从左到右）────────────────────────────
    ['sidebar-toggle', '顶栏 · 左侧组', '展开 / 收起会话栏', '推拉式（Flex Push）切换左侧会话栏：展开时平滑压缩主会话区，绝不浮层遮挡对话内容；窄窗自动切为纯图标。'],
    ['workspace-picker', '顶栏 · 左侧组', '工作区 / Worktree 切换', '下拉快速切换当前工作区或 Git Worktree，也可直接点底部「+ 浏览新文件夹…」导入本地目录。'],
    ['topbar-hitrate', '顶栏 · 左侧组', '缓存命中与上下文', '展示当前聚焦会话的最近 API 缓存命中率与上下文窗口占用；点开可查看分母来源、读写明细并一键执行 /compact 压缩。'],

    // ── ② 顶栏 · 模型与布局组（从左到右）────────────────────────
    ['provider-selector', '顶栏 · 模型与布局', 'Provider 切换', '切换 API 服务来源：官方 Anthropic 与第三方中转一键切换，对新发的消息生效。\n· 增删改 / 测试 / 隐藏 / 导入在下拉底部「管理 Provider」弹窗。'],
    ['model-selector', '顶栏 · 模型与布局', '模型选择', '选择当前聚焦窗格使用的模型（分屏时各窗格独立）。\n· 支持 1M 上下文开关、搜索、手填自定义模型 ID 与「拉取最新」勾选目录。'],
    ['dock-pane', '顶栏 · 模型与布局', '分屏数量（1–6）', '把中央会话区拆分为 1–6 个并排窗格，每个窗格的模型 / 权限 / 推理力度相互独立。\n· Ctrl+Tab 轮换聚焦窗格；点各分屏右上角 ✕ 关闭窗格（不结束后台进程）。'],

    // ── ③ 顶栏 · 系统组（从左到右）──────────────────────────────
    ['remote-control', '顶栏 · 系统组', '远程控制', '用手机 Claude App 同账号接管当前会话（需先发送一条消息创建会话，且仅官方 Anthropic 端点可用）。\n· 激活后输入框锁定防双写，再点一次收回控制。'],
    ['theme-toggle', '顶栏 · 系统组', '主题与皮肤', '明暗模式、内置配色方案、界面字号、对话字体、30 种加载动画、聊天模式、自定义背景，以及 T1/T2 皮肤包的导入与 AI 生成。'],
    ['help', '顶栏 · 系统组', '使用指引 & 快捷键', '随时点击这里从头按分区重看指引；按 Cmd/Ctrl+/ 打开快捷键速查表（支持切会话、切窗格、面板直达）。'],

    // ── ④ 左侧会话栏（从左到右、从上到下）──────────────────────
    ['sidebar-view', '左侧会话栏', '分组与排序', '切换会话列表组织方式：按工作区折叠树或全工作区单列表平铺，支持按最近更新或桌面端拖拽手动排序。'],
    ['sidebar-wt', '左侧会话栏', 'Worktree 显示开关', '一键显示或隐藏 Git Worktree 衍生工作区，避免主列表过于冗长。'],
    ['add-project', '左侧会话栏', '添加工作区（+ 新建）', '把本地文件夹加入侧栏作为新工作区；侧栏拖窄时头部三个按钮会整组原子退化为纯图标。'],
    ['sidebar-list', '左侧会话栏', '工作区与会话树', '顶部搜索框同时搜工作区、会话标题与消息全文；点击工作区行展开/折叠会话，点击具体会话载入当前聚焦窗格。\n· 悬停工作区行或会话行可使用「+」新建与「⋯」置顶 / 重命名 / 分支 / 归档 / 删除。'],
  ];

  if (hasProject) {
    steps.push(
      ['new-session', '左侧会话栏', '新建会话', '点击工作区行的「+」（或按 Cmd/Ctrl+N）新建草稿会话；也可在「⋯」里创建隔离的 Git Worktree 会话。'],
    );
  }

  // ── ⑤ 中央主会话区（从上到下：会话头 → 状态胶囊与监控 → 输入框）────
  steps.push(
    ['ctx-badge', '主会话区 · 会话头', '上下文占用徽章', '显示当前上下文占用与窗口占比，点击查看 /context 分项组成、曾用模型史与会话累计费用口径。'],
    ['session-menu', '主会话区 · 会话头', '会话更多菜单（⋮）', '导出 Markdown、Checkpoint 检查点时间线回滚（先预演变更文件再还原）、兼容体检清理与跨会话接收设置。'],
    ['session-monitor', '主会话区 · 状态胶囊', '会话监控与状态条', '点击最左侧「会话监控」原地向上展开当前会话绑定的子代理与后台命令行列表（支持看详情、看日志、单卡停止与终止）。\n· 同排按需显示目标 / 计划 / 待办 / 跨会话 / 排队 / 审批胶囊：待审批与跨会话消息默认展开，点胶囊可一键收起或恢复。', 'cgui:tour-ensure-draft'],
    ['composer', '主会话区 · 输入框', '消息输入框', 'Enter 发送、Shift+Enter 换行；输入 / 打开斜杠命令，输入 @ 引用文件或其他会话；支持拖放图片、PDF 与 Office 文件。\n· 回复生成中发送会自动入队；每条回复底部会显示输入/输出 Token、平均输出速率（tok/s）与费用。', 'cgui:tour-ensure-draft'],
    ['mode-selector', '主会话区 · 输入框', '权限模式（6 档）', '控制 AI 执行动作前是否询问你（按会话独立记忆）：\n· 逐步确认 / 接受编辑 / 规划 / 自动 / 不打扰 / 放任 6 档完整保留。\n· 「自动」由审核模型逐动作判定；「放任」跳过全部确认卡（仅建议隔离环境）。', 'cgui:tour-ensure-draft'],
    ['effort-selector', '主会话区 · 输入框', '推理力度', '调节思考强度（低 / 中 / 高 / 极高 / 极限），按当前模型能力自动过滤不支持的档位。', 'cgui:tour-ensure-draft'],
    ['attach', '主会话区 · 输入框', '附件导入', '添加图片、PDF、Office 文档或代码文件到本条消息；图片附件可单击灯箱放大查看。', 'cgui:tour-ensure-draft'],
    ['aside', '主会话区 · 输入框', '旁问（/btw）', '不打断当前主线工作、不写入主会话历史的临时提问浮窗，适合在 AI 运行长任务时顺手查资料。', 'cgui:tour-ensure-draft'],

    // ── ⑥ 最右侧 12 面板竖轨（先总览，再自上而下逐个介绍）──────────
    ['panel-dock', '右侧竖轨 · 总览', '最右侧 12 面板竖轨', '全部 12 个功能面板常驻在界面最右侧，点击即可在相邻的自适应功能舞台中展开或收起。\n· 拖动左侧单线分隔条可调节竖轨宽度（< 82px 时整组原子退化为纯图标）；\n· 快捷键 Cmd/Ctrl+1..9 直达对应面板，Cmd/Ctrl+0 打开设置。'],
    ...PANEL_STEPS,
  );

  return steps.map(([sel, group, title, desc, enter]) => ({ sel, group, title, desc, enter }));
}

const TIP_W = 300;
const findEl = (sel) => {
  const el = document.querySelector(`[data-tour="${sel}"]`);
  return (el && el.getBoundingClientRect().width > 0) ? el : null;
};
const fireEnter = (step) => {
  if (!step?.enter) return false;
  for (const ev of [].concat(step.enter)) window.dispatchEvent(new CustomEvent(ev));
  return true;
};

// modal=false:非模态引导(自动弹出的首启导览用)—— 不渲染全屏暗区拦截层,
// 顶栏等控件保持可点(黑盒合同:顶栏「终端」等入口必须始终可操作);
// 说明卡/高亮框照常展示。modal=true(默认):手动打开,点暗区跳过,模态教学。
export function GuideTour({ open, onClose, hasProject, modal = true }) {
  const steps = useMemo(() => buildSteps(hasProject), [hasProject]);
  const [i, setI] = useState(0);
  const [rect, setRect] = useState(null);
  const [pos, setPos] = useState(null);     // 说明卡定位 {top,left},经实测夹取后才显
  const overlayRef = useRef(null);
  const tipRef = useRef(null);
  // 问号导引 = 纯逐步(下一步/上一步),高亮【不随鼠标动】,逐个介绍界面功能。

  // 开:回到第 1 步(rect 由下面的定位 effect 设)。关:清残留 rect/pos —— 否则下次重开
  // 的首帧会用到上一轮的旧 i/rect,而 steps 长度随 hasProject 变,旧 i 越界 →
  // steps[i] 为 undefined → 渲染抛错整页白屏(用户报:返回初始界面再点指引白屏)。
  useEffect(() => {
    if (open) setI(0);
    // 关闭指引时收起被 panel 步骤展开的坞 rail(坞持久化后不再点外部自动收 → 否则残留占顶栏)。
    else { setRect(null); setPos(null); window.dispatchEvent(new CustomEvent('cgui:dock-rail-close')); }
  }, [open]);

  // 定位当前步骤目标。P2.6:先派发 enter(建 draft/开菜单/开 rail 都是异步渲染),
  // 给 3×150ms 重试等锚点出现;仍找不到才顺延到下一个有效步骤,全部找不到则结束。
  useLayoutEffect(() => {
    if (!open) return;
    const step = steps[i];
    if (!step) { onClose(); return; }
    fireEnter(step);
    let cancelled = false;
    let tries = 0;
    let retryTimer = null;
    const resolve = () => {
      if (cancelled) return;
      const el = findEl(step.sel);
      if (!el) {
        if (tries < 3) { tries++; retryTimer = setTimeout(resolve, 150); return; }
        // 锚点确实不在(如无项目态的 composer 系步骤)→ 顺延到下一个存在的步骤。
        let idx = i + 1;
        while (idx < steps.length && !findEl(steps[idx].sel) && !steps[idx].enter) idx++;
        if (idx >= steps.length) { onClose(); return; }
        setI(idx);
        return;
      }
      el.scrollIntoView({ block: 'nearest' });
      setRect(el.getBoundingClientRect());
    };
    resolve();
    const update = () => { const el = findEl(step.sel); if (el) setRect(el.getBoundingClientRect()); };
    // enter 引发的展开动画落定后补量一次高亮框。
    const remeasure = step.enter ? setTimeout(update, 320) : null;
    window.addEventListener('resize', update);
    return () => {
      cancelled = true;
      window.removeEventListener('resize', update);
      if (retryTimer) clearTimeout(retryTimer);
      if (remeasure) clearTimeout(remeasure);
    };
  }, [open, i, steps, onClose]);

  // 说明卡定位。关键:<html> 有 font-scale `zoom`(如 1.2),getBoundingClientRect 返回
  // 的是缩放后的实际像素,而写进 style 的 top/left 会被浏览器再 ×zoom 渲染 —— 直接拿
  // rect 值当 style 用会二次放大、大坐标处溢出。所以:先在「实际像素」空间夹取(目标下方/
  // 上方/贴边),最后把结果 ÷zoom 还原成 style 值。测完才显(避免闪现)。
  useLayoutEffect(() => {
    if (!open || !rect || !overlayRef.current || !tipRef.current) return;
    const vp = overlayRef.current.getBoundingClientRect(); // 视口(实际像素)
    const zoom = vp.width / (overlayRef.current.offsetWidth || vp.width) || 1;
    const tip = tipRef.current.getBoundingClientRect();    // 卡片实际尺寸
    const M = 10;
    const left = Math.max(vp.left + M, Math.min(rect.left, vp.right - tip.width - M));
    let top;
    if (rect.bottom + M + tip.height <= vp.bottom - M) top = rect.bottom + M;
    else if (rect.top - M - tip.height >= vp.top + M) top = rect.top - M - tip.height;
    else top = Math.max(vp.top + M, vp.bottom - tip.height - M);
    setPos({ top: top / zoom, left: left / zoom, zoom });
  }, [open, rect, i]);

  // 兜底看门狗:目标元素中途消失(rail 被点收起 / 布局变化)时 rect/pos 残留,全屏遮罩
  // 会把整页锁死(preview 实测过"顶栏全点不动")。定期验证当前目标仍在且可见:
  //  · 失效且该步带 enter → 先重派 enter(重开 rail/菜单)给两轮机会,不立即跳过;
  //  · 仍失效 / 无 enter → 顺延到下一个有效步骤,全部无效直接结束 tour。
  // 失败方向 = 宁可结束指引也不能锁死界面。
  const missRef = useRef(0);
  useEffect(() => { missRef.current = 0; }, [i, open]);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      const step = steps[i];
      if (!step) { onClose(); return; }
      if (findEl(step.sel)) { missRef.current = 0; return; }
      missRef.current++;
      if (missRef.current <= 2 && fireEnter(step)) return; // 重开展开态,下一轮再验
      let idx = i + 1;
      while (idx < steps.length && !findEl(steps[idx].sel) && !steps[idx].enter) idx++;
      if (idx >= steps.length) onClose();
      else setI(idx);
    }, 600);
    return () => clearInterval(timer);
  }, [open, i, steps, onClose]);

  const step = steps[i];
  // !step 兜底:tour 开着时 hasProject 变化使 steps 变短、i 越界 → 不渲染(定位 effect 会纠正 i)。
  if (!open || !rect || !step) return null;
  const last = i === steps.length - 1;
  const pad = 6;
  // 高亮框同样要 ÷zoom(style 值会被 ×zoom 渲染),否则下方/右侧元素的圈会整体偏移。
  const z = pos?.zoom || 1;
  const spot = { top: (rect.top - pad) / z, left: (rect.left - pad) / z, width: (rect.width + pad * 2) / z, height: (rect.height + pad * 2) / z };

  return (
    // 根容器 pointer-events-none:遮罩是否拦截由下面的点击层单独控制,
    // 说明卡未定位完成(pos 为空 = 卡片不可见)时不拦任何点击,防锁死。
    <div ref={overlayRef} className="fixed inset-0 z-[400] pointer-events-none">
      {/* 高亮框 + 四周压暗(box-shadow 撑满屏) */}
      <div style={{ position: 'fixed', ...spot, borderRadius: 10, boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)', transition: 'top .15s, left .15s, width .15s, height .15s' }}
        className="ring-2 ring-accent pointer-events-none" />
      {/* 点暗区跳过 —— 只在说明卡真实可见时才拦截整页点击;非模态(auto)不拦截 */}
      {modal && pos && <div className="absolute inset-0 pointer-events-auto" onClick={onClose} />}
      {/* 说明卡 */}
      <div ref={tipRef} style={{ position: 'fixed', width: TIP_W, top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? 'visible' : 'hidden', zIndex: 5 }}
        className="bg-canvas border border-canvas-deep rounded-panel shadow-popover p-4 animate-glass-rise pointer-events-auto">
        {step.group && (
          <div className="mb-1">
            <span className="inline-block px-1.5 py-0.5 rounded bg-accent/10 text-accent text-[10px] font-mono">
              {step.group}
            </span>
          </div>
        )}
        <div className="flex items-center gap-2 mb-1.5">
          <span className="text-[13px] font-display font-semibold text-ink flex-1">{step.title}</span>
          <span className="text-[10px] text-ink-faint font-mono shrink-0">{i + 1}/{steps.length}</span>
          <button onClick={onClose} className="text-ink-faint hover:text-ink shrink-0" title="关闭指引"><X size={14} /></button>
        </div>
        <div className="text-[12px] text-ink-muted font-body leading-relaxed mb-3 whitespace-pre-line">{step.desc}</div>
        <div className="flex items-center gap-2">
          <button onClick={onClose} className="text-[11px] text-ink-faint hover:text-ink mr-auto">跳过</button>
          {i > 0 && (
            <button onClick={() => {
                let prev = i - 1;
                while (prev > 0 && !findEl(steps[prev].sel) && !steps[prev].enter) prev--;
                setI(prev);
              }}
              className="px-2 py-1 text-[11px] rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep flex items-center gap-1">
              <ArrowLeft size={11} />上一步
            </button>
          )}
          <button onClick={() => (last ? onClose() : setI(i + 1))}
            className="px-2.5 py-1 text-[11px] rounded bg-accent text-on-accent hover:bg-accent/90 flex items-center gap-1">
            {last ? '完成' : <>下一步<ArrowRight size={11} /></>}
          </button>
        </div>
      </div>
    </div>
  );
}
