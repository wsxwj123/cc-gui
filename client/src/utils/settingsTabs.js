// r398 M1: 抽离自 SettingsPanel.jsx 的纯设置标签页路由表与归一化函数，
// 斩断 App.jsx 对重型 SettingsPanel.jsx 的顶层静态依赖（零 React / 图标引入）。
import { BUILTIN_BROWSER_UI_ENABLED } from './layoutBudget.js';

export const LEGACY_TAB_MAP = Object.freeze({
  general: 'general',
  session: 'memory',
  permissions: 'permissions',
  hooks: 'hooks_git',
  network: 'automations',
  env: 'runtime',
  advanced: 'data',
  mcp: 'extensions',
  skills: 'extensions',
  plugins: 'extensions',
  market: 'extensions',
});

const BASE_SETTINGS_TAB_IDS = Object.freeze([
  'general',
  'appearance',
  'notifications',
  'shortcuts',
  'provider',
  'usage',
  'memory',
  'agents',
  'extensions',
  ...(BUILTIN_BROWSER_UI_ENABLED ? ['browser'] : []),
  'computer',
  'automations',
  'permissions',
  'hooks_git',
  'runtime',
  'data',
  'projects',
  'about',
]);

export const VALID_SETTINGS_TABS = new Set(BASE_SETTINGS_TAB_IDS);

export function normalizeSettingsTab(raw) {
  if (typeof raw !== 'string') return 'general';
  if (VALID_SETTINGS_TABS.has(raw)) return raw;
  if (Object.hasOwn(LEGACY_TAB_MAP, raw)) return LEGACY_TAB_MAP[raw];
  return 'general';
}

export function inferExtensionsSubTab(rawTab, explicitSubTab = null) {
  if (explicitSubTab === 'mcp' || explicitSubTab === 'skills' || explicitSubTab === 'plugins') {
    return explicitSubTab;
  }
  if (explicitSubTab === 'market') return 'plugins';
  if (rawTab === 'skills') return 'skills';
  if (rawTab === 'plugins' || rawTab === 'market') return 'plugins';
  if (rawTab === 'mcp') return 'mcp';
  return null;
}

// 设置搜索索引原始数据源（供 SettingsPanel.jsx 按 BUILTIN_BROWSER_UI_ENABLED 过滤及 tabOf 共用）
export const RAW_SETTINGS_INDEX = Object.freeze([
  { id: 'gui-update', action: 'update-popover', title: '桌面客户端版本与更新', keys: 'update 升级 版本 检查更新 下载 软件更新' },
  { id: 'cc-update', action: 'update-popover', title: 'Claude Code CLI 更新 / 切换', keys: 'cli claude npm 原生 安装 版本 路径 软件更新 通道' },
  { id: 'set-display-name', tab: 'general', title: '称呼', keys: '称呼 名字 昵称 问候 首页 name greeting' },
  { id: 'set-chat-web-link-mode', tab: 'general', title: '消息中网页链接打开方式', keys: '链接 网页 浏览器 内置 外部 询问 url link browser open' },
  { id: 'set-close-behavior', tab: 'general', title: '关闭窗口行为', keys: '关闭 最小化 退出 窗口 托盘 tray 通知区 菜单栏' },
  { id: 'set-fda', tab: 'general', title: '完全磁盘访问 (FDA)', keys: 'fda 磁盘 授权 权限 macos' },
  { id: 'set-appearance', tab: 'appearance', title: '外观、主题、字体、布局紧凑度与纯聊天', keys: '外观 主题 配色 浅色 深色 跟随 字体 布局紧凑度 紧凑度 紧密 标准 宽松 皮肤 纯聊天 简洁首页 头像 背景 重置列宽' },
  { id: 'set-desktop-notify', tab: 'notifications', title: '桌面通知', keys: '通知 提醒 系统通知 notification 后台 等待' },
  { id: 'set-screenshot-hotkey', tab: 'notifications', title: '全局截图热键', keys: '截图 热键 快捷键 screenshot hotkey 屏幕录制' },
  { id: 'set-media-lyrics', tab: 'notifications', title: '同步歌词与媒体桥（lrclib.net）', keys: '歌词 lrclib 音乐 媒体 滚动歌词 同步歌词 lyrics media music' },
  { id: 'set-control-feed', tab: 'notifications', title: '推送更新与每日金句', keys: '推送 更新 金句 公告 feed control-feed 公钥 ed25519 安全更新 每日金句' },
  { id: 'set-shortcuts', tab: 'shortcuts', title: '键盘快捷键速查', keys: '快捷键 键盘 shortcut hotkey cmd ctrl esc 纯聊天 分屏 聚焦输入框 左侧栏 侧栏搜索 全局截图 灯箱 引用面板 补全 排队 并入 预览 权限 搜索' },
  { id: 'set-provider', tab: 'provider', title: 'Provider、密钥池与代理超时', keys: 'provider 服务商 api key 密钥池 代理 8788 8789 超时 300s 切换 中转' },
  { id: 'set-disable-response-compression', tab: 'provider', title: '禁用模型响应压缩', keys: '压缩 compression gzip 代理 截断 中转 CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION' },
  { id: 'set-usage', tab: 'usage', title: '用量统计与 30 天热力图', keys: '用量 热力图 统计 账单 模型 分摊 token cost usage heatmap' },
  { id: 'set-max-budget', tab: 'usage', title: '对话花费上限', keys: '花费 预算 budget 成本 上限 美元' },
  { id: 'set-memory', tab: 'memory', title: 'CLAUDE.md 记忆与项目指令', keys: '记忆 memory claude.md 指令 规则 上下文' },
  { id: 'set-genui', tab: 'memory', title: '生成式界面（cgui-ui）', keys: 'genui cgui-ui 生成式 界面 组件 渲染 图表 表单' },
  { id: 'set-restore-last', tab: 'memory', title: '启动时恢复上次会话', keys: '启动 恢复 上次 会话 Home 首页 restore' },
  { id: 'set-busy-send-mode', tab: 'memory', title: 'AI 运行中发送消息默认方式', keys: '排队 并入 运行中 发送 消息 默认 steer queue enter' },
  { id: 'set-prompt-suggestions', tab: 'memory', title: '输入预测', keys: '预测 建议 suggestion 输入 自动 第三方 费用' },
  { id: 'set-image-inline', tab: 'memory', title: '发送时直接带上图片', keys: '图片 附件 看不到图 截图 上传 发送 256KB image attachment inline' },
  { id: 'set-subagent-spawn-approval', tab: 'memory', title: '派子代理前先询问我', keys: '子代理 审批 派出 确认 agent task subagent approval 模型 切换' },
  { id: 'set-xsession', tab: 'memory', title: '跨会话消息', keys: '跨会话 消息 转发 卡片 其它会话 sendmessage 原生 引导 xsession' },
  { id: 'set-auto-compact', tab: 'memory', title: '自动压缩窗口', keys: '压缩 compact token 上下文 窗口' },
  { id: 'set-small-fast-model', tab: 'memory', title: '轻量快速模型', keys: '模型 标题 haiku 快速 small fast' },
  { id: 'set-persistent-chat', tab: 'memory', title: '会话常驻进程', keys: '常驻 复用 冷启动 进程 persistent 缓存 空闲 回收 idle keepalive' },
  { id: 'set-stall-timeout', tab: 'memory', title: '静默超时', keys: '静默 超时 看门狗 stall timeout watchdog 上游 无输出 卡住' },
  { id: 'set-prompt-snapshot', tab: 'memory', title: '缓存优化', keys: '缓存 cache 前缀 动态 快照 snapshot 系统提示 toolsearch' },
  { id: 'set-agents', tab: 'agents', title: '自定义 Agent（~/.claude/agents）', keys: 'agent 自定义 子代理 智能体 subagent' },
  { id: 'set-extensions-mcp', tab: 'extensions', subTab: 'mcp', title: '扩展 · MCP 服务器配置', keys: '扩展 mcp 服务器 工具 stdio http sse' },
  { id: 'set-extensions-skills', tab: 'extensions', subTab: 'skills', title: '扩展 · 技能管理与安全审计', keys: '扩展 技能 skill 安全 审计' },
  { id: 'set-extensions-plugins', tab: 'extensions', subTab: 'plugins', title: '扩展 · 已装插件与扩展市场', keys: '扩展 插件 plugin market 扩展市场 git url 安装 市场' },
  { id: 'set-browser-homepage', tab: 'browser', title: '浏览器 · 主页、搜索引擎与网页链接', keys: '浏览器 主页 起始页 自定义主页 搜索引擎 bing google duckduckgo baidu 网页链接 browser homepage search engine' },
  { id: 'set-browser-quick-ports', tab: 'browser', title: '浏览器 · 常用本地开发端口', keys: '浏览器 快捷端口 本地端口 开发服务 port localhost dev server vite' },
  { id: 'set-browser-ai-takeover', tab: 'browser', title: '浏览器 · AI 桥接、钥匙串与接管外部浏览器', keys: '浏览器 ai 桥接 钥匙串 接管 已登录浏览器 takeover keychain chrome edge' },
  { id: 'set-browser-data-privacy', tab: 'browser', title: '浏览器 · 资料导入与清理浏览数据', keys: '浏览器 导入 书签 清理 浏览数据 cookie 缓存 历史 隐私 clear data cache history' },
  { id: 'set-browser-engine', tab: 'browser', title: '浏览器 · 浏览器内核与验签诊断', keys: '浏览器 内核 验签 chromium 下载 进程 engine kernel runtime' },
  { id: 'set-computer', tab: 'computer', title: '电脑操控与系统权限授权', keys: '电脑操控 computer use 授权 驱动 辅助功能 录屏 cua-driver' },
  { id: 'set-automations', tab: 'automations', title: '定时自动化策略与画布入口', keys: '自动化 定时 任务 cron automation 收件箱' },
  { id: 'set-tunnel', tab: 'automations', title: '加密公网隧道（手机远程访问 / 二维码）', keys: '隧道 tunnel cloudflared 公网 手机 远程 二维码 qrcode 强口令' },
  { id: 'set-remote-hosts', tab: 'automations', title: '远程主机 SSH 管理', keys: '远程主机 remote host ssh 私钥 终端 开发机' },
  { id: 'set-network', tab: 'automations', title: '局域网访问与端口', keys: '网络 局域网 lan 密码 端口 手机 tailscale 远程' },
  { id: 'set-default-permission-mode', tab: 'permissions', title: '新建会话默认权限模式', keys: '默认权限 新建会话 权限模式 逐步确认 接受编辑 规划 自动 不打扰 放任 default acceptEdits plan auto dontAsk bypassPermissions' },
  { id: 'set-permissions', tab: 'permissions', title: '权限规则(允许 / 询问 / 拒绝)', keys: 'permissions allow ask deny 权限 规则 工具 mcp 参数' },
  { id: 'set-third-party-auto', tab: 'permissions', title: '第三方 provider 的自动档', keys: 'auto 自动 审核 审核模型 第三方 provider 分类器' },
  { id: 'set-hooks', tab: 'hooks_git', title: 'Hooks 钩子脚本', keys: 'hooks 钩子 脚本 事件' },
  { id: 'set-worktree-visibility', tab: 'hooks_git', title: '独立分支（Git Worktree）策略', keys: 'worktree git 工作树 独立分支 分支 初始化 init' },
  { id: 'set-env-check', tab: 'runtime', title: '环境检查(node / claude / python / git / uv)', keys: '环境 依赖 node python git uv 安装' },
  { id: 'set-diagnostics', tab: 'runtime', title: '配置诊断与连通性（claude doctor / CLAUDE_CONFIG_DIR）', keys: '诊断 doctor 连通性 connectivity CLAUDE_CONFIG_DIR 损坏 broken' },
  { id: 'set-request-traces', tab: 'runtime', title: '模型 API 请求诊断追踪', keys: '请求追踪 诊断追踪 trace 代理 proxy ttfb 缓存 failover 导出' },
  { id: 'set-processes', tab: 'runtime', title: '进程管理 / 按 PID 单停', keys: '进程 process 停止 kill pid cpu 内存 后台 claude' },
  { id: 'set-env-editor', tab: 'runtime', title: '环境变量', keys: 'env 变量 environment anthropic provider' },
  { id: 'set-archived-sessions', tab: 'data', title: '已归档会话检索与恢复', keys: '归档 恢复 archived session 历史' },
  { id: 'set-storage', tab: 'data', title: '会话记录备份清理', keys: '存储 备份 bak histbak 会话记录 清理 磁盘 空间' },
  { id: 'set-checkpoints', tab: 'data', title: '回滚点占用', keys: '回滚点 检查点 checkpoints 快照 备份 清理 磁盘 空间' },
  { id: 'set-json', tab: 'data', title: '原始配置 settings.json', keys: 'json 原始 配置 settings' },
  { id: 'set-projects', tab: 'projects', title: '项目配置与工作区信任态', keys: '项目 工作区 路径 信任 trust git worktree projects' },
  { id: 'set-about', tab: 'about', title: '关于、项目文档、版本矩阵与脱敏诊断包导出', keys: '关于 about github 文档 readme releases issues 架构 版本 sdk cli 通道 目录 诊断包 导出 bundle 指引 更新' },
]);

export const SETTINGS_SEARCH_INDEX = RAW_SETTINGS_INDEX.filter(
  (it) => BUILTIN_BROWSER_UI_ENABLED || (it.tab !== 'browser' && it.id !== 'set-chat-web-link-mode'),
);

export const tabOf = (section) => normalizeSettingsTab(SETTINGS_SEARCH_INDEX.find((it) => it.id === section)?.tab);
