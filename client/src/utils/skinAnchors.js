// r11-③:稳定锚点层 —— 核心 chrome 元素的 data-cgui 语义锚点清单(首批 40)。
// 承诺跨版本稳定:T2 皮肤/开发者样式靠 [data-cgui="…"] 选择器定位,不挂 Tailwind
// 类名(类名随重构随时变);锚点改名必须走废弃期(旧名保留一个大版本)。
// 本清单是唯一权威源:提示词生成器与文档从这里取;单测钉「清单内全部有挂点、
// 源码内 data-cgui 不越清单」双向闭合。
export const SKIN_ANCHORS = [
  // ── 布局骨架 ──
  { id: 'topbar', desc: '桌面右侧主区融合顶栏(header)' },
  { id: 'topbar-mobile', desc: '手机顶栏(header)' },
  { id: 'sidebar', desc: '左侧工作区/会话面板根' },
  { id: 'sidebar-header', desc: '桌面展开态左侧栏顶部与主区顶栏等高（--cgui-topbar-h）的贯通顶区（含 macOS 红黄绿灯安全区与收起侧栏按钮）' },
  { id: 'sidebar-new-chat', desc: '左侧栏顶部通栏「新建对话」按钮（收起态位于主区顶栏左端）' },
  { id: 'sidebar-search', desc: '侧栏搜索输入框' },
  // r143:侧栏搜索的出口与过滤态说明(死状态修复)。四个挂点同族,集中放在 sidebar-search 之后:
  // 清空出口两个(输入框里的 ×、说明行里的「清空」)、过滤态说明一行、全局搜索结果行一个。
  { id: 'sidebar-search-clear', desc: '侧栏搜索框的 × 清空按钮(仅在有搜索词时出现)' },
  { id: 'sidebar-search-filter-hint', desc: '侧栏「已按搜索词过滤 · 匹配 N 条会话」说明行' },
  { id: 'sidebar-search-clear-hint', desc: '过滤态说明行内的「清空」按钮' },
  { id: 'search-hit', desc: '全局搜索结果行(侧栏搜索结果列表里的命中项,原生 button)' },
  { id: 'panel-dock', desc: '左侧直列快捷导航与收起态顶栏左端「工具」14 面板下拉按钮' },
  { id: 'pane', desc: '分屏对话窗格容器（含 data-pane-index 与 data-pane-focused 焦点态）' },
  { id: 'artifact-dock', desc: '代码/预览停靠面板根' },
  { id: 'artifacts-drawer', desc: '会话产物（Artifacts）抽屉根' },
  // ── 项目/会话列表 ──
  { id: 'project-row', desc: '工作区行(工作区页)' },
  { id: 'session-row', desc: '会话行' },
  // r325 备案：session-active-dot（选中会话行右侧品牌圆点标记）随旗舰 1× 重构退役彻底移除，
  // 状态圆点仅用于真正「未读完成 / 待确认 / 运行中」状态并统一归位会话名左侧固定槽位。
  { id: 'session-actions', desc: '会话行 hover 操作组' },
  // r13-①备案:drill-back(会话页「返回项目列表」行)随钻入两页退役而删除。
  // T2 皮肤若引用 [data-cgui="drill-back"] 只是选择器落空,不炸。
  { id: 'add-project-btn', desc: '添加工作区按钮' },
  { id: 'new-session-btn', desc: '新建会话按钮' },
  { id: 'new-worktree-btn', desc: '新建 worktree 按钮' },
  // ── 输入区 ──
  { id: 'composer', desc: '输入区容器' },
  { id: 'composer-status-pills', desc: '输入框上方单行横向滚动状态胶囊条' },
  { id: 'composer-card', desc: '底部悬浮圆角一体笺输入卡片' },
  { id: 'composer-input', desc: '消息输入框(textarea)' },
  { id: 'send-btn', desc: '发送按钮' },
  { id: 'stop-btn', desc: '停止生成按钮' },
  { id: 'stop-background-btn', desc: '停止后台子代理按钮' },
  { id: 'attach-btn', desc: '附件按钮' },
  { id: 'aside-btn', desc: '旁问按钮' },
  { id: 'mode-selector', desc: '权限模式选择器' },
  { id: 'effort-selector', desc: '思考强度行（复合模型轻菜单内）' },
  { id: 'model-selector', desc: '模型选择器' },
  { id: 'provider-selector', desc: 'Provider 切换器' },
  // ── 会话头/徽章 ──
  { id: 'session-branch-pill', desc: '当前会话 Git 分支与隔离工作树胶囊按钮' },
  { id: 'badge-context', desc: '上下文占用徽章' },
  // r151l(r174 补记):长会话只先加载最近一段之后,凡是「只算已加载部分」或「费用是估算」的地方都加了一行
  // 范围 / 口径说明。这几个挂点连同下面消息区的 scrubber-scope、chat-search-scope 共 6 个,0.2.433 起就在
  // 页面上,当时没进本清单(check-skin-anchors 的「挂点不越清单」因此一直红),这里补齐。
  // 它们都只在对应条件成立时出现;不出现时选择器落空,不炸。
  { id: 'message-count', desc: '上下文徽章弹层里的「N 条消息」计数(桌面)' },
  { id: 'badge-stats-scope', desc: '上下文徽章弹层里的统计范围说明(全量 / 仅已加载的那一段)' },
  { id: 'badge-cost-scope', desc: '上下文徽章弹层里的费用估算口径说明(费用为估算时出现)' },
  { id: 'mobile-cost-note', desc: '手机顶部统计条下方的统计范围与费用口径说明(有费用时出现)' },
  { id: 'session-menu', desc: '会话 ⋮ 菜单按钮组' },
  { id: 'theme-btn', desc: '外观按钮(顶栏)' },
  { id: 'settings-btn', desc: '设置入口按钮' },
  // ── 消息区 ──
  { id: 'message-list', desc: '消息滚动列表' },
  { id: 'turn-item', desc: '消息列表单条回合/节点行容器' },
  { id: 'message-user', desc: '用户消息整行容器（改气泡背景/边框请用 [data-cgui="message-user"] .chat-user-bubble）' },
  { id: 'message-assistant', desc: 'AI 回复气泡容器' },
  // 0.2.479:压缩位置的分隔线(挂点在 MessageList.jsx 的 CompactDivider);上下文被压缩后出现。
  { id: 'compact-divider', desc: '上下文压缩分隔线（含合并后的压缩完成提示）' },
  // r183:报错原文(上游接口 / 命令行 / 发送失败给出的文字)按原样显示的那一段;没有报错时选择器落空。
  { id: 'error-text', desc: '对话里报错原文那一段(原样显示,不按 Markdown 排版)' },
  // r246:命令行的打断标记(utils/localNotice.js isInterruptMarker)不再画成打断原文气泡,改画成一行灰色提示,没有按钮。
  // 挂在 MessageList.jsx 里 InterruptNotice 的外层行容器(div)上;没有被打断的回合时选择器落空,不炸。
  { id: 'interrupt-notice', desc: '对话里「已打断 · 请发送接下来要做的事」那一行灰色提示的行容器(点停止后出现,取代打断原文气泡)' },
  // R10:CLI 后台任务通知(harness 喂给模型的 <task-notification> 信封)在转写里的两种落盘
  // 形态被投影成同一行系统提示 —— 与 message-user/message-assistant 同级的消息行类型,
  // 永久留在历史里(不是转瞬即逝的提示)。通知行不存在时选择器落空不炸。
  { id: 'task-notice', desc: '后台任务通知行(CLI task-notification 信封投影成的系统提示行)' },
  // r151w(r174 补记):跨会话的三种行 —— 收件箱待处理卡片、对话流里收到的、对话流里发出的 —— 统一成同一个
  // 折叠行,根节点一律挂 xs-notice,用 data-direction(in / out)区分收到与发出。r151w 改了挂点却没改本清单,
  // 清单与页面因此不一致(check-skin-anchors 一直红),这里补齐。
  // 备案:r151b 的 peer-message(接收行的来源气泡)随这次统一并入 xs-notice 而退役,该挂点自 0.2.454 起已不在
  // 页面上。T2 皮肤若引用 [data-cgui="peer-message"] 只是选择器落空,不炸;改写成
  // [data-cgui="xs-notice"][data-direction="in"]。
  { id: 'xs-notice', desc: '跨会话消息折叠行(收件箱待处理卡片、对话流里收到的与发出的三处同一个元素;data-direction 为 in / out 区分收到与发出)' },
  // R42:轮末/消息用量行里的金额元素(两处渲染点 TurnBubble/MessageBubble 各一个),
  // 价格来源词挂在它的 title 上(窄面板下不再用行内文字占宽)。
  { id: 'usage-amount', desc: '用量行金额(悬停 title 首行 = 价格来源)' },
  // R43:轮末/消息用量行的行容器(两处渲染点各一个),token 明细(缓存命中/缓存写入/
  // 本轮累计读取/整轮命中率)收在它的 title 上 —— 行内只留 输入/输出/金额。
  { id: 'usage-line', desc: '用量行行容器(悬停 title = token 明细:缓存命中/缓存写入/本轮累计读取/整轮命中率)' },
  { id: 'turn-scrubber', desc: '右缘回合刻度条' },
  // r151l(r174 补记,来历见上面 badge-stats-scope 处的说明):消息没加载全时出现的两处范围提示。
  { id: 'scrubber-scope', desc: '回合刻度条旁的「进度范围 已加载数/总数」按钮(消息没加载全时出现,点它加载更早的消息)' },
  { id: 'anchor-history-banner', desc: '长会话按需定位历史片段时底部的「正在查看历史片段 / 返回最新对话」提示横条' },
  { id: 'chat-search', desc: '会话内搜索条' },
  { id: 'chat-search-scope', desc: '会话内搜索条下方的「搜索范围:已加载 N/总数」说明行(消息没加载全时出现)' },
  { id: 'todo-panel', desc: '待办清单面板' },
  { id: 'goal-bar', desc: 'goal 常驻条(composer 上方)' },
  { id: 'goal-edit', desc: 'goal 常驻条「编辑」按钮' },
  { id: 'goal-clear', desc: 'goal 常驻条「清除」按钮' },
  { id: 'agent-monitor', desc: '子代理监控面板' },
  // R11/R12:子代理会话视图(在母会话之上展开的只读面)根容器 —— 同一个容器上还挂着
  // 合同身份 data-parent-session-id / data-tool-use-id。
  { id: 'subagent-view', desc: '子代理会话视图根(覆盖在母会话之上的只读面)' },
  { id: 'subagent-model-refusal', desc: '子代理页里「回复被安全检查拦下、命令行已换模型」的说明行(r200)' },
  { id: 'model-fallback-notice', desc: '对话里「回复被安全检查拦下、命令行已换模型」的说明行(r200)' },
  { id: 'permission-card', desc: '权限确认卡片' },
  // r151b:跨会话消息的卡片区(目标会话输入框上方,与权限卡同区;总开关开且有待处理 / 处理中的消息时才出现)。
  { id: 'xs-inbox', desc: '跨会话消息卡片区(目标会话输入框上方)' },
  // r64:模型生成界面(genui 围栏)。挂在渲染成功的块根上,与 data-testid="genui-block"
  // 同一个元素(INTERFACE r64 §9.0);围栏退回代码块时整个块不存在,选择器落空不炸。
  { id: 'genui-block', desc: '模型生成界面块(genui 围栏渲染成功时的根容器)' },
  // r198:命令卡片卡头的「移到后台」按钮(前台命令开始约 3 秒后出现;role=button 的 span,在卡头按钮里)。
  { id: 'move-to-bg-btn', desc: '命令卡片卡头的「移到后台」按钮(只在命令仍在前台运行时出现)' },
  // ── Home ──
  { id: 'home', desc: 'Home(无会话首页)容器' },
  { id: 'home-greeting', desc: 'Home 问候标题' },
  { id: 'home-input', desc: 'Home 输入框' },
];

export const SKIN_ANCHOR_IDS = SKIN_ANCHORS.map((a) => a.id);
