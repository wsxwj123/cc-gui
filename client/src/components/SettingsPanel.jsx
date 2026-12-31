import React, { useEffect, useId, useMemo, useState, useRef, useSyncExternalStore } from 'react';
import {
  Settings, Save, RefreshCw, AlertCircle, AlertTriangle, Check, Plus, Trash2, Pencil, X,
  ChevronDown, ChevronRight, ShieldCheck, ShieldAlert, ExternalLink, Eye, EyeOff, Search,
  FolderOpen, LogOut, Shield, Palette, BellOff, SlidersHorizontal, KeyRound, BarChart3,
  BookText, Bot, Wrench, Sparkles, Monitor, Clock, GitBranch, Cpu, Archive, Folder, HelpCircle,
  Globe, Image as ImageIcon,
} from './Icon.jsx';
import { ChatWebLinkModePicker } from './ChatWebLinkModePicker.jsx';
import { BrowserSettingsTab } from './BrowserSettingsTab.jsx';
import { BUILTIN_BROWSER_UI_ENABLED } from '../utils/layoutBudget.js';
import { UiSelect } from './UiSelect.jsx';
import { buildEnvSelectOptions } from '../utils/uiSelect.js';
import { isTauri } from '../utils/pickDirectory.js';
import { DEFAULT_SCREENSHOT_ACCELERATOR, buildShortcutGroups, filterShortcutGroups } from '../utils/shortcutCatalog.js';
import { CLOSE_BEHAVIOR_OPTIONS, fetchCloseBehavior, getCloseBehaviorHint, isMacPlatform, saveCloseBehavior, invokeQuitApp } from '../utils/closeBehavior.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { desktopNotifyEnabled, NOTIFY_PREF_KEY } from '../utils/desktopNotify.js';
import { useStore, PERMISSION_MODES } from '../stores/sessionStore.js';
import { MODE_META } from './ChatInput.jsx';
import { findLoadedSession, resolveLatestSessionTitle } from '../utils/sessionTitle.js';
import { useXsEnabled, useXsGuardFailureAt, useXsStoredUnfinished, useXsAutoPaused, useXsAutoUsed, useXsAutoLimit, loadXsConfig, setXsEnabled, clearXsStored, resumeXsAuto } from '../utils/xsession.js';
import EnvCheckPanel from './EnvCheckPanel.jsx';
import DiagnosticsSection from './DiagnosticsSection.jsx';
import RequestTraceSection from './RequestTraceSection.jsx';
import TunnelSection from './TunnelSection.jsx';
import RemoteHostsSection from './RemoteHostsSection.jsx';
import { UsagePanel } from './UsagePanel.jsx';
import { MemoryPanel } from './MemoryPanel.jsx';
import { AgentsPanel } from './AgentsPanel.jsx';
import { MCPPanel } from './MCPPanel.jsx';
import { SkillsPanel } from './SkillsPanel.jsx';
import { MarketPanel } from './MarketPanel.jsx';
import { ComputerUseSettingsCard } from './ComputerUseSettingsCard.jsx';
import { ControlFeedSettingsCard } from './ControlFeedSettingsCard.jsx';
import { SettingsArchivedDataTab } from './SettingsArchivedDataTab.jsx';
import { SettingsProjectsTab } from './SettingsProjectsTab.jsx';
import {
  WT_PREFS_EVENT,
  WT_VISIBILITY_EVENT,
  getWorktreeDefaultMode,
  setWorktreeDefaultMode,
  getWorktreeNamePrefix,
  setWorktreeNamePrefix,
  validateWorktreePrefix,
  getWorktreeAutoArchive,
  setWorktreeAutoArchive,
  getShowWorktreeProjects,
  setShowWorktreeProjects,
} from '../utils/worktreePrefs.js';
import { SettingsAboutTab } from './SettingsAboutTab.jsx';
import { getLayoutDim, useBoundaryDrag } from '../hooks/useBoundaryDrag.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { validatePermissionRule, classifyRuleForBadge } from '../../../server/utils/permission-rule-validate.js';
import { syncMediaLyricsEnabled, subscribeMediaLyricsEnabled } from '../utils/mediaBridge.js';
// R44:进程管理入口自坞 rail 收进本面板,复用同一组件、不复制。
import { ProcessPanel } from './ProcessPanel.jsx';

const HOOK_EVENTS = [
  'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'PreToolUse', 'PostToolUse',
  'Stop', 'SubagentStop', 'Notification',
];

// 生效时机徽章:标注该设置改动后何时起作用。
// immediate=对下一次发送/操作即生效;session=需新开会话;restart=需重启应用/服务。
const EFFECT_BADGE = {
  immediate: ['即时', 'cg-tone-ok'],
  session: ['新会话生效', 'cg-tone-info'],
  restart: ['重启生效', 'cg-tone-warn'],
};
function EffectBadge({ level }) {
  const [label, cls] = EFFECT_BADGE[level] || EFFECT_BADGE.immediate;
  return (
    <span className={`shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1 py-0.5 rounded border font-body ${cls}`} title="该设置的生效时机">
      {label}
    </span>
  );
}

// r362 / r379: 6 大分组设置中心（内置浏览器 UI 关闭时 17 项，开启时 18 项）
export const SETTINGS_GROUPS = Object.freeze([
  {
    id: 'prefs',
    label: '偏好',
    items: [
      { id: 'general', label: '常规', icon: SlidersHorizontal },
      { id: 'appearance', label: '外观', icon: Palette },
      { id: 'notifications', label: '通知', icon: BellOff },
      { id: 'shortcuts', label: '快捷键', icon: HelpCircle },
    ],
  },
  {
    id: 'agent',
    label: '智能体',
    items: [
      { id: 'provider', label: 'Provider', icon: KeyRound },
      { id: 'usage', label: '用量', icon: BarChart3 },
      { id: 'memory', label: '会话与记忆', icon: BookText },
      { id: 'agents', label: '自定义 Agent', icon: Bot },
    ],
  },
  {
    id: 'integrations',
    label: '集成',
    items: [
      { id: 'extensions', label: '扩展', icon: Wrench },
      ...(BUILTIN_BROWSER_UI_ENABLED ? [{ id: 'browser', label: '浏览器', icon: Globe }] : []),
      { id: 'computer', label: '电脑操控', icon: Monitor },
      { id: 'automations', label: '自动化与远程', icon: Clock },
    ],
  },
  {
    id: 'system',
    label: '系统',
    items: [
      { id: 'permissions', label: '权限', icon: Shield },
      { id: 'hooks_git', label: 'Hooks 与 Git', icon: GitBranch },
      { id: 'runtime', label: '环境与进程', icon: Cpu },
    ],
  },
  {
    id: 'data_projects',
    label: '数据与项目',
    items: [
      { id: 'data', label: '数据与归档', icon: Archive },
      { id: 'projects', label: '项目配置', icon: Folder },
    ],
  },
  {
    id: 'about_group',
    label: '关于',
    items: [
      { id: 'about', label: '关于', icon: HelpCircle },
    ],
  },
]);

const LEGACY_TAB_MAP = Object.freeze({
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

// r352 M6: 全高双栏/多页签子页（由子页自身锁满可视高并独立滚动）
const FULL_HEIGHT_TABS = new Set(['provider', 'projects', 'extensions']);

export const VALID_SETTINGS_TABS = new Set(
  SETTINGS_GROUPS.flatMap((g) => g.items.map((it) => it.id)),
);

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

const TAB_LABELS = Object.fromEntries(
  SETTINGS_GROUPS.flatMap((g) => g.items.map((it) => [it.id, it.label])),
);

// 设置搜索索引:覆盖全部 6 组 18 项,命中后切到对应 tab（及子页签）并滚动高亮该设置组
const SETTINGS_INDEX = [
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
].filter((it) => BUILTIN_BROWSER_UI_ENABLED || (it.tab !== 'browser' && it.id !== 'set-chat-web-link-mode'));
export const tabOf = (section) => normalizeSettingsTab(SETTINGS_INDEX.find((it) => it.id === section)?.tab);

// r390: 快捷键速查（只读，目录数据在 utils/shortcutCatalog.js）；全局截图行读取当前热键配置。
function ShortcutsTab() {
  const isMac = isMacPlatform();
  const [query, setQuery] = useState('');
  const [screenshotAccel, setScreenshotAccel] = useState(DEFAULT_SCREENSHOT_ACCELERATOR);
  useEffect(() => {
    let alive = true;
    fetch('/api/prefs/hotkey')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!alive) return;
        const accel = typeof d?.accelerator === 'string' ? d.accelerator.trim() : '';
        if (accel) setScreenshotAccel(accel);
      })
      .catch(() => { /* 读取失败保留默认值，不阻塞页面 */ });
    return () => { alive = false; };
  }, []);
  const groups = useMemo(
    () => buildShortcutGroups({ isMac, screenshotAccelerator: screenshotAccel }),
    [isMac, screenshotAccel],
  );
  const visibleGroups = useMemo(() => filterShortcutGroups(groups, query), [groups, query]);
  const visibleCount = visibleGroups.reduce((n, group) => n + group.items.length, 0);
  return (
    <div id="set-shortcuts" className="space-y-4">
      <div className="relative">
        <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-ghost" />
        <input
          type="search"
          data-testid="shortcuts-search-input"
          aria-label="搜索快捷键"
          placeholder="搜索快捷键（动作、分组或按键，如 cmd+k）"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-full bg-canvas border border-canvas-sunken rounded-lg pl-8 pr-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-ghost focus:outline-none focus:border-accent/40 font-body"
        />
      </div>
      {visibleCount === 0 && (
        <div data-testid="shortcuts-empty" className="settings-group-card text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          没有找到匹配的快捷键，请尝试其它关键词。
        </div>
      )}
      {visibleGroups.map((group) => (
        <div key={group.id} className="settings-group-card space-y-2.5">
          <div data-testid="shortcut-group-title" className="cgui-set-section-title uppercase tracking-wider">{group.title}</div>
          <div className="divide-y divide-canvas-deep/50">
            {group.items.map((item) => (
              <div key={item.id} data-testid="shortcut-row" className="flex items-center justify-between gap-3 py-2">
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body">
                  <span>{item.name}</span>
                  {item.note && <span className="text-ink-faint">：{item.note}</span>}
                </span>
                <span className="shrink-0 flex flex-col items-end gap-0.5">
                  <kbd className="shrink-0 px-2 py-0.5 rounded-md border border-canvas-deep bg-canvas-warm text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink whitespace-nowrap">
                    {item.keysText}
                  </kbd>
                  {item.rawAccelerator && (
                    <span className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint whitespace-nowrap">
                      {item.rawAccelerator}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function ComputerControlTab({ isLocal, authPending = false, isRestricted = false }) {
  if (authPending) {
    return (
      <div id="set-computer" data-testid="cu-auth-pending" className="settings-group-card flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
        <RefreshCw size={14} className="animate-spin shrink-0" />
        <span>正在校验连接环境…</span>
      </div>
    );
  }
  if (!isLocal || isRestricted) {
    return (
      <div id="set-computer" data-testid="cu-restricted-gate" className="settings-group-card flex items-start gap-2.5 cg-tone-warn border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
        <Shield size={16} className="shrink-0 mt-0.5" />
        <div className="space-y-1">
          <div className="font-medium text-ink">电脑操控仅限在电脑本机操作</div>
          <div className="text-[length:var(--fs-meta)] text-ink-muted leading-relaxed">
            当前为远程或公网受限访问模式，已禁止桌面操控驱动安装、环境自检与权限授权修改（后端返回 403 LOCAL_ONLY）。
          </div>
        </div>
      </div>
    );
  }
  return (
    <div id="set-computer" className="max-w-[780px] space-y-4">
      <ComputerUseSettingsCard />
    </div>
  );
}

const RESTRICTED_INTERACTIVE_SELECTOR = 'button, input, select, textarea, a, [role="button"], [role="switch"], [role="checkbox"], [role="menuitem"], [role="option"]';

function RestrictedInteractiveShell({ restricted, children, className = '' }) {
  if (!restricted) return children;
  const blockPointer = (e) => {
    if (e.target?.closest?.(RESTRICTED_INTERACTIVE_SELECTOR)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const blockSubmit = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const blockKeyDown = (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target?.closest?.(RESTRICTED_INTERACTIVE_SELECTOR)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  return (
    <div
      data-cgui-restricted-shell="1"
      className={className}
      onClickCapture={blockPointer}
      onSubmitCapture={blockSubmit}
      onKeyDownCapture={blockKeyDown}
    >
      <fieldset disabled className="min-w-0 border-0 p-0 m-0 opacity-80">
        {children}
      </fieldset>
    </div>
  );
}

function RestrictedWriteFieldset({ restricted, showNotice = true, notice = '', children, className = '' }) {
  if (!restricted) return children;
  return (
    <div className={`space-y-2.5 ${className}`} data-cgui-restricted-writes="1">
      {showNotice && notice && (
        <div className="rounded-lg border cg-tone-warn px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body flex items-center gap-2">
          <Shield size={14} className="shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      <fieldset disabled className="min-w-0 border-0 p-0 m-0 space-y-3 opacity-75">
        {children}
      </fieldset>
    </div>
  );
}

const EXTENSIONS_SUBTABS = Object.freeze([
  { id: 'mcp', label: 'MCP' },
  { id: 'skills', label: '技能' },
  { id: 'plugins', label: '插件' },
]);

function ExtensionsTab({ subTab = 'mcp', onSubTabChange, isRestricted = false, showNotice = isRestricted }) {
  const activeSub = (subTab === 'skills' || subTab === 'plugins') ? subTab : 'mcp';
  return (
    <div id="set-extensions" data-testid="settings-extensions-tab" className="h-full flex flex-col min-h-0 overflow-hidden">
      <div className="shrink-0 px-6 pt-3 pb-2.5 border-b border-canvas-deep flex items-center justify-between gap-3 flex-wrap">
        <div role="tablist" aria-label="扩展分类" className="inline-flex items-center gap-1 p-1 rounded-lg bg-canvas-warm border border-canvas-deep">
          {EXTENSIONS_SUBTABS.map((t) => {
            const active = activeSub === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`extensions-subtab-${t.id}`}
                onClick={() => onSubTabChange?.(t.id)}
                className={`px-3 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors ${
                  active ? 'bg-canvas text-ink font-medium shadow-xs' : 'text-ink-muted hover:text-ink'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        {showNotice && (
          <div className="rounded-lg border cg-tone-warn px-2.5 py-1 text-[length:var(--fs-meta)] leading-[1.2] font-body flex items-center gap-1.5">
            <Shield size={14} className="shrink-0" />
            <span>公网受限模式只读，安装与修改已禁用</span>
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 cgui-settings-body space-y-5">
        {activeSub === 'mcp' && (
          <div id="set-extensions-mcp" className="max-w-[820px]">
            <RestrictedInteractiveShell restricted={isRestricted}>
              <MCPPanel mode="mcp" isRestricted={isRestricted} />
            </RestrictedInteractiveShell>
          </div>
        )}
        {activeSub === 'skills' && (
          <div id="set-extensions-skills" className="max-w-[860px]">
            <RestrictedInteractiveShell restricted={isRestricted}>
              <div className="border border-canvas-deep rounded-xl overflow-hidden bg-canvas">
                <SkillsPanel />
              </div>
            </RestrictedInteractiveShell>
          </div>
        )}
        {activeSub === 'plugins' && (
          <div id="set-extensions-plugins" className="max-w-[860px] space-y-5">
            <div className="space-y-2">
              <div className="cgui-set-section-title">已装插件与热重载</div>
              <div className="settings-group-card">
                <RestrictedInteractiveShell restricted={isRestricted}>
                  <MCPPanel mode="plugins" isRestricted={isRestricted} />
                </RestrictedInteractiveShell>
              </div>
            </div>
            <div className="space-y-2">
              <div className="cgui-set-section-title">扩展市场发现</div>
              <div className="border border-canvas-deep rounded-xl overflow-hidden bg-canvas">
                <RestrictedInteractiveShell restricted={isRestricted}>
                  <MarketPanel />
                </RestrictedInteractiveShell>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function openUnifiedUpdatePopover(section) {
  const focus = section === 'cc-update' ? 'cc-update' : 'gui-update';
  if (typeof window !== 'undefined') {
    window.__cguiPendingUpdatePopoverFocus = focus;
    window.dispatchEvent(new CustomEvent('cgui:open-update-popover', { detail: { focus } }));
  }
}

function SettingsGroupHeading({ children }) {
  return (
    <div className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-muted font-body uppercase tracking-wider px-0.5">
      {children}
    </div>
  );
}

// r353: 非阻塞页签在全局 /api/settings 首包尚未返回时使用的稳定空快照（防卸载重挂与空引用报错）
const EMPTY_SETTINGS = Object.freeze({});

// r349/r352: 居中悬浮 6 组 17 项设置中心主体（支持全高双栏、受控扩展三页签、跨组搜索与脏态切页守卫）
export function SettingsPanel({
  initialTab,
  initialSubTab = null,
  providerEditId = null,
  renderAppearance = null,
  renderProvider = null,
  onOpenGuide = null,
  onOpenAutomationsCanvas = null,
  onActiveTabChange = null,
  beforeTabChange = null,
  isMobile = false,
} = {}) {
  const rootRef = useRef(null);
  const [navW, setNavW] = useState(() => getLayoutDim('setNavW', 224));
  const [settings, setSettings] = useState(null);
  const [rawJson, setRawJson] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  const storeRemoteAuth = useStore((s) => s.remoteAuth);
  const [authInfo, setAuthInfo] = useState(() => (
    storeRemoteAuth?.resolved
      ? storeRemoteAuth
      : (window.__cguiRemoteAuth?.resolved
        ? window.__cguiRemoteAuth
        : { isLocal: false, viaTunnel: false, accessProfile: null, resolved: false })
  ));
  useEffect(() => {
    if (storeRemoteAuth?.resolved) {
      setAuthInfo(storeRemoteAuth);
    }
  }, [storeRemoteAuth]);
  const [extensionsSubTab, setExtensionsSubTab] = useState(() => (
    inferExtensionsSubTab(initialTab, initialSubTab) || 'mcp'
  ));
  const [tab, setTabState] = useState(() => {
    if (initialTab !== undefined && initialTab !== null) return normalizeSettingsTab(initialTab);
    try {
      const savedTab = typeof localStorage !== 'undefined' ? localStorage.getItem('cgui-settings-tab') : null;
      const safe = normalizeSettingsTab(savedTab);
      if (savedTab && safe !== savedTab && typeof localStorage !== 'undefined') {
        localStorage.setItem('cgui-settings-tab', safe);
      }
      return safe;
    } catch {
      return 'general';
    }
  });
  const applyTab = (next, { subTab = null, section = null } = {}) => {
    const safe = normalizeSettingsTab(next);
    const inferredSub = inferExtensionsSubTab(next, subTab);
    setTabState(safe);
    if (safe === 'extensions' && inferredSub) {
      setExtensionsSubTab(inferredSub);
    }
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('cgui-settings-tab', safe);
    } catch {}
    onActiveTabChange?.(safe, section || null);
  };
  const requestTabChange = (next, opts = {}) => {
    const safe = normalizeSettingsTab(next);
    const inferredSub = inferExtensionsSubTab(next, opts.subTab);
    const perform = () => applyTab(next, opts);
    if (safe === tab && (!inferredSub || inferredSub === extensionsSubTab)) {
      perform();
      return;
    }
    if (typeof beforeTabChange === 'function') {
      void beforeTabChange(perform);
    } else {
      perform();
    }
  };
  const setTab = (next) => requestTabChange(next, { section: null });

  useEffect(() => {
    if (initialTab !== undefined && initialTab !== null) {
      applyTab(initialTab, { subTab: initialSubTab });
    }
  }, [initialTab, initialSubTab]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const inferred = inferExtensionsSubTab(null, initialSubTab);
    if (inferred) setExtensionsSubTab(inferred);
  }, [initialSubTab]);

  useEffect(() => {
    const onResetDims = () => {
      setNavW(224);
      rootRef.current?.style?.setProperty('--cgui-dim-set-nav-w', '224px');
    };
    window.addEventListener('cgui:layout-dims-reset', onResetDims);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetDims);
  }, []);

  const { handleProps: navResizerProps } = useBoundaryDrag({
    axis: 'x',
    dimKey: 'setNavW',
    cssVar: '--cgui-dim-set-nav-w',
    targetRef: rootRef,
    min: 172,
    max: 320,
    defaultValue: 224,
    getStartValue: () => navW,
    onCommit: (nextW) => setNavW(nextW),
    onReset: (defW) => setNavW(defW),
  });

  // 拉取远端/公网访问态，两段式 Fail-Closed 驱动全量 17 项受限只读防泄密提示与禁写守卫
  useEffect(() => {
    let alive = true;
    fetch('/api/auth-status', { cache: 'no-store' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (!alive) return;
        const info = {
          isLocal: d?.isLocal === true,
          viaTunnel: d?.viaTunnel === true,
          accessProfile: d?.accessProfile || null,
          resolved: true,
        };
        useStore.getState().setRemoteAuth(info);
        setAuthInfo(info);
      })
      .catch(() => {
        if (!alive) return;
        const fallback = { isLocal: false, viaTunnel: true, accessProfile: null, resolved: true };
        setAuthInfo((cur) => {
          if (cur?.resolved) return cur;
          useStore.getState().setRemoteAuth(fallback);
          return fallback;
        });
      });
    return () => { alive = false; };
  }, []);

  const authPending = authInfo?.resolved !== true;
  const isLocal = authInfo?.resolved === true && authInfo?.isLocal === true;
  // Fail-Closed：首包未返前即默认为受限只读，彻底杜绝首帧 Fail-Open 写窗口；提示条仅在确认非本机后展示避免闪黄
  const isWriteRestricted = !authInfo?.resolved || authInfo?.isLocal !== true;
  const showRestrictedNotice = authInfo?.resolved === true && !isLocal;
  const isRestrictedTunnel = isWriteRestricted;
  const redactedForTunnel = Boolean(settings?.redactedForTunnel === true);

  // 「已保存」提示与滚动高亮环的短定时器统一登记,卸载 cleanup 全清
  const timersRef = useRef(new Set());
  useEffect(() => () => { for (const t of timersRef.current) clearTimeout(t); timersRef.current.clear(); }, []);
  const later = (fn, ms) => {
    const t = setTimeout(() => { timersRef.current.delete(t); fn(); }, ms);
    timersRef.current.add(t);
  };
  const savedTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(savedTimerRef.current), []);

  const hasSettingsRef = useRef(false);
  hasSettingsRef.current = settings != null;

  const fetchSettings = async ({ silent = false } = {}) => {
    if (!silent && !hasSettingsRef.current) setLoading(true);
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (res.status === 403) {
        // readonly-approve 公网受限档允许继续浏览只读页面（如外观/快捷键/用量/关于），不阻断整页渲染
        setSettings({ redactedForTunnel: true });
        setRawJson('');
        setLoading(false);
        return;
      }
      if (!res.ok) throw new Error(`加载设置失败 (HTTP ${res.status})`);
      const data = await res.json();
      setSettings(data);
      setRawJson(data?.redactedForTunnel ? '' : JSON.stringify(data, null, 2));
    } catch (err) { setError(err.message); }
    setLoading(false);
  };

  useEffect(() => { void fetchSettings(); }, []);

  const dirtyRef = useRef(false);
  dirtyRef.current = settings != null && !settings.redactedForTunnel && rawJson !== JSON.stringify(settings, null, 2);
  useEffect(() => {
    const onExternalChange = () => { if (!dirtyRef.current) void fetchSettings({ silent: true }); };
    window.addEventListener('cgui:provider-change', onExternalChange);
    return () => window.removeEventListener('cgui:provider-change', onExternalChange);
  }, []);

  const jumpToSection = (section, tabId, subTab = null, { bypassGuard = false } = {}) => {
    if (section === 'gui-update' || section === 'cc-update') {
      openUnifiedUpdatePopover(section);
      return;
    }
    const targetTab = tabId || (section ? tabOf(section) : null);
    const inferredSub = inferExtensionsSubTab(tabId, subTab);
    const execJump = () => {
      if (targetTab) {
        applyTab(targetTab, { subTab: inferredSub, section: section || null });
      } else if (inferredSub) {
        setExtensionsSubTab(inferredSub);
      }
      if (!section) return;
      later(() => {
        const el = document.getElementById(section);
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('ring-2', 'ring-accent', 'ring-offset-2', 'rounded-lg');
        later(() => el.classList.remove('ring-2', 'ring-accent', 'ring-offset-2'), 2000);
      }, 80);
    };
    if (!bypassGuard && typeof beforeTabChange === 'function' && targetTab && normalizeSettingsTab(targetTab) !== tab) {
      void beforeTabChange(execJump);
    } else {
      execJump();
    }
  };
  const jumpRef = useRef(jumpToSection);
  jumpRef.current = jumpToSection;

  useEffect(() => {
    if (window.__cguiSettingsJump) {
      const payload = window.__cguiSettingsJump;
      window.__cguiSettingsJump = null;
      if (typeof payload === 'string') jumpRef.current(payload, null, null, { bypassGuard: true });
      else if (payload && typeof payload === 'object') jumpRef.current(payload.section, payload.tab, payload.subTab, { bypassGuard: true });
    }
    const onJump = (e) => {
      window.__cguiSettingsJump = null;
      jumpRef.current(e?.detail?.section, e?.detail?.tab, e?.detail?.subTab, { bypassGuard: true });
    };
    window.addEventListener('cgui:settings-jump', onJump);
    return () => window.removeEventListener('cgui:settings-jump', onJump);
  }, []);

  // 跨 6 组 17 项实时全局搜索
  const [searchQ, setSearchQ] = useState('');
  const q = searchQ.trim().toLowerCase();
  const searchHits = q ? SETTINGS_INDEX.filter((it) => (it.title + ' ' + it.keys).toLowerCase().includes(q)) : [];
  const jumpFirstSearchHit = () => {
    const first = searchHits[0];
    if (!first) return;
    setSearchQ('');
    if (first.action === 'update-popover') {
      openUnifiedUpdatePopover(first.id);
      return;
    }
    jumpToSection(first.id, first.tab, first.subTab || null);
  };

  // 前端防回写锁：收到 redactedForTunnel: true 的受限快照后严禁作为任何 PUT /api/settings 写盘基线
  const save = async (next) => {
    if (redactedForTunnel || isRestrictedTunnel) {
      setError('当前公网受限模式仅允许只读查看，已禁止回写本机 settings.json');
      return;
    }
    setSaving(true); setError(null);
    try {
      let body;
      if (next !== undefined) {
        body = next;
      } else {
        let parsed;
        try { parsed = JSON.parse(rawJson); }
        catch { throw new Error('JSON 格式错误，请检查后再保存'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('settings.json 顶层必须是 JSON 对象');
        }
        body = { ...parsed, _replace: true };
      }
      const res = await fetch('/api/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setSettings(data); setRawJson(JSON.stringify(data, null, 2));
      if (body && (Object.prototype.hasOwnProperty.call(body, 'autoCompactWindow')
        || Object.prototype.hasOwnProperty.call(body, 'env')
        || body._replace === true)) {
        try { window.dispatchEvent(new CustomEvent('cgui:provider-change')); } catch {}
      }
      setSaved(true); clearTimeout(savedTimerRef.current); savedTimerRef.current = setTimeout(() => setSaved(false), 1800);
    } catch (err) { setError(err.message); }
    setSaving(false);
  };

  const envPatch = async (patch) => {
    if (redactedForTunnel || isRestrictedTunnel) {
      setError('当前公网受限模式仅允许只读查看，已禁止修改环境变量');
      return;
    }
    setSaving(true); setError(null);
    try {
      const res = await fetch('/api/settings-env', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setSettings(data); setRawJson(JSON.stringify(data, null, 2));
      if (patch && typeof patch === 'object' && (
        Object.prototype.hasOwnProperty.call(patch, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW')
        || Object.prototype.hasOwnProperty.call(patch, 'CLAUDE_CODE_MAX_CONTEXT_TOKENS')
        || Object.prototype.hasOwnProperty.call(patch, 'ANTHROPIC_BASE_URL')
        || Object.prototype.hasOwnProperty.call(patch, 'ANTHROPIC_MODEL')
      )) {
        try { window.dispatchEvent(new CustomEvent('cgui:provider-change')); } catch {}
      }
      setSaved(true); clearTimeout(savedTimerRef.current); savedTimerRef.current = setTimeout(() => setSaved(false), 1800);
    } catch (err) { setError(err.message); }
    setSaving(false);
  };

  const handlePermissionsUpdated = (nextPerms) => {
    setSettings((prev) => {
      const base = prev && typeof prev === 'object' ? { ...prev } : {};
      if (nextPerms && typeof nextPerms === 'object' && Object.keys(nextPerms).length > 0) {
        base.permissions = nextPerms;
      } else {
        delete base.permissions;
      }
      if (!base.redactedForTunnel) setRawJson(JSON.stringify(base, null, 2));
      return base;
    });
    setSaved(true);
    clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSaved(false), 1800);
  };

  const activeTitle = TAB_LABELS[tab] || '常规';
  // r352 / r353: 自带独立数据源或可局部渐进加载的子页（含 data 归档区与 runtime 环境/诊断/进程区），
  // 首次加载或后台静默刷新 /api/settings 时均不阻塞主区交互，非阻塞页签统一传 settings ?? EMPTY_SETTINGS。
  const SETTINGS_INDEPENDENT_TABS = new Set([
    'provider', 'appearance', 'notifications', 'shortcuts', 'usage',
    'agents', 'extensions',
    ...(BUILTIN_BROWSER_UI_ENABLED ? ['browser'] : []),
    'computer', 'automations', 'projects', 'about',
    'data', 'runtime',
  ]);
  const safeSettings = settings ?? EMPTY_SETTINGS;

  const renderBody = () => {
    if (loading && !settings && !SETTINGS_INDEPENDENT_TABS.has(tab)) {
      return <div className="flex items-center justify-center py-16"><RefreshCw size={16} className="text-ink-faint animate-spin" /></div>;
    }
    switch (tab) {
      case 'general':
        return (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下仅支持只读浏览常规配置，服务端写入与偏好修改已禁用。"
          >
            <GeneralTab settings={settings} />
          </RestrictedWriteFieldset>
        );
      case 'appearance':
        return (
          <div id="set-appearance" className="max-w-[680px] space-y-3">
            {renderAppearance ? renderAppearance({ inModal: true, isLocal, isRestricted: isWriteRestricted }) : null}
          </div>
        );
      case 'notifications':
        return (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下仅支持只读查看通知与本机媒体设置，修改已禁用。"
            className="max-w-[760px]"
          >
            <div className="space-y-3">
              <div id="set-control-feed"><ControlFeedSettingsCard /></div>
              <div id="set-desktop-notify"><DesktopNotifyToggle /></div>
              <div id="set-screenshot-hotkey"><ScreenshotHotkeyPicker /></div>
              <div id="set-media-lyrics"><MediaLyricsSection /></div>
            </div>
          </RestrictedWriteFieldset>
        );
      case 'shortcuts':
        return <div className="max-w-[780px]"><ShortcutsTab /></div>;
      case 'provider':
        return (
          <div id="set-provider" className="h-full flex flex-col min-h-0 overflow-hidden">
            {showRestrictedNotice && (
              <div className="shrink-0 mx-5 mt-3 rounded-lg border cg-tone-warn px-3 py-2 text-[length:var(--fs-meta)] leading-[1.2] font-body flex items-center gap-2">
                <Shield size={14} className="shrink-0" />
                <span>公网受限模式下仅展示脱敏 Provider 摘要（零明文密钥），增删改与切换已禁用。</span>
              </div>
            )}
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {renderProvider ? renderProvider({
                initialEditId: providerEditId,
                isRestricted: isWriteRestricted,
                extraFooterSlot: (
                  <div className="space-y-3 pt-4 mt-4 border-t border-canvas-deep/60">
                    <RestrictedWriteFieldset restricted={isWriteRestricted} showNotice={false}>
                      <div id="set-disable-response-compression"><DisableResponseCompressionToggle /></div>
                    </RestrictedWriteFieldset>
                    <div className="settings-group-card text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body flex items-center justify-between gap-2 flex-wrap">
                      <span>本地代理响应头超时</span>
                      <span className="font-mono text-ink shrink-0">300s（CGUI_UPSTREAM_HEADERS_TIMEOUT_MS）</span>
                    </div>
                  </div>
                ),
              }) : null}
            </div>
          </div>
        );
      case 'usage':
        return (
          <div id="set-usage" className="space-y-4">
            <div className="border border-canvas-deep rounded-xl overflow-hidden bg-canvas">
              <UsagePanel />
            </div>
            <RestrictedWriteFieldset
              restricted={isWriteRestricted}
              showNotice={showRestrictedNotice}
              notice="公网受限模式下禁止修改单次预算上限。"
              className="max-w-[680px]"
            >
              <div id="set-max-budget"><MaxBudgetInput /></div>
            </RestrictedWriteFieldset>
          </div>
        );
      case 'memory':
        return (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下禁止修改会话同步策略与记忆文件。"
            className="max-w-[780px]"
          >
            <div className="space-y-4">
              <SessionTab settings={settings} onSave={save} onEnvPatch={envPatch} saving={saving} />
              <div id="set-memory" className="border border-canvas-deep rounded-xl overflow-hidden bg-canvas h-[clamp(440px,calc(var(--app-h,800px)*0.6),680px)] flex flex-col">
                <MemoryPanel />
              </div>
            </div>
          </RestrictedWriteFieldset>
        );
      case 'agents':
        return (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下仅支持只读查看自定义 Agent，新建、编辑与删除已禁用。"
          >
            <div id="set-agents" className="border border-canvas-deep rounded-xl overflow-hidden bg-canvas h-[clamp(460px,calc(var(--app-h,800px)*0.68),740px)] flex flex-col">
              <AgentsPanel />
            </div>
          </RestrictedWriteFieldset>
        );
      case 'extensions':
        return (
          <ExtensionsTab
            subTab={extensionsSubTab}
            onSubTabChange={(nextSub) => setExtensionsSubTab(nextSub)}
            isRestricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
          />
        );
      case 'browser':
        return BUILTIN_BROWSER_UI_ENABLED ? (
          <BrowserSettingsTab />
        ) : (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下仅支持只读浏览常规配置，服务端写入与偏好修改已禁用。"
          >
            <GeneralTab settings={safeSettings} />
          </RestrictedWriteFieldset>
        );
      case 'computer':
        return <ComputerControlTab isLocal={isLocal} authPending={authPending} isRestricted={isWriteRestricted} />;
      case 'automations':
        return (
          <div className="max-w-[780px] space-y-4">
            <div id="set-automations" className="settings-group-card flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink font-body">定时自动化与收件箱</div>
                <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
                  在右侧并排工作区实时管理定时任务与执行结果。
                </div>
              </div>
              <button
                type="button"
                data-testid="settings-open-automations-canvas"
                onClick={() => onOpenAutomationsCanvas?.()}
                className="btn-accent h-8 px-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body inline-flex items-center gap-1.5 shrink-0"
              >
                <Clock size={14} />
                <span>打开自动化画布</span>
              </button>
            </div>
            <NetworkSettingsContainer
              isWriteRestricted={isWriteRestricted}
              showRestrictedNotice={showRestrictedNotice}
            />
          </div>
        );
      case 'permissions':
        return (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下禁止修改默认权限模式、权限规则与审批策略。"
            className="max-w-[780px]"
          >
            <div className="space-y-4">
              <div id="set-permissions"><PermissionsTab settings={settings} onPermissionsUpdated={handlePermissionsUpdated} saving={saving} saved={saved} /></div>
              <div id="set-third-party-auto"><ThirdPartyAutoSection /></div>
            </div>
          </RestrictedWriteFieldset>
        );
      case 'hooks_git':
        return (
          <RestrictedWriteFieldset
            restricted={isWriteRestricted}
            showNotice={showRestrictedNotice}
            notice="公网受限模式下禁止修改 Hooks 脚本与 Git 偏好配置。"
            className="max-w-[780px]"
          >
            <div className="space-y-4">
              <div id="set-hooks"><HooksTab settings={settings} onSave={save} saving={saving} saved={saved} /></div>
              <div id="set-worktree-visibility"><WorktreeVisibilityToggle /></div>
            </div>
          </RestrictedWriteFieldset>
        );
      case 'runtime':
        return (
          <div className="space-y-4 max-w-[780px]">
            <RestrictedWriteFieldset
              restricted={isWriteRestricted}
              showNotice={showRestrictedNotice}
              notice="公网受限模式下禁止执行本机环境安装、医生体检与终止进程操作。"
            >
              <div id="set-env-check"><EnvCheckPanel asModal={false} /></div>
              <div id="set-diagnostics" className="settings-group-card">
                <DiagnosticsSection />
              </div>
            </RestrictedWriteFieldset>
            <div id="set-request-traces" className="settings-group-card">
              {(!isLocal || isRestrictedTunnel) ? (
                <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded-lg px-3 py-2 font-body">
                  <Shield size={14} className="shrink-0" />
                  <span>请求追踪日志仅限电脑本机查看（公网受限模式后端返回 403 LOCAL_ONLY）。</span>
                </div>
              ) : (
                <RequestTraceSection />
              )}
            </div>
            <div id="set-processes" className="settings-group-card">
              <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body mb-2">进程管理 / 按记录 PID 单停</div>
              <RestrictedWriteFieldset restricted={isRestrictedTunnel}>
                <ProcessPanel embedded />
              </RestrictedWriteFieldset>
            </div>
            <EnvVarsSection
              settings={safeSettings}
              onEnvPatch={envPatch}
              saving={saving}
              redactedOnly={redactedForTunnel || isRestrictedTunnel}
            />
          </div>
        );
      case 'data':
        return (
          <div className="max-w-[780px]">
            <SettingsArchivedDataTab
              isRestricted={isRestrictedTunnel}
              redactedForTunnel={redactedForTunnel}
              storageSlot={<StorageTab />}
              checkpointsSlot={<CheckpointsTab />}
              jsonSlot={settings == null && loading ? (
                <div className="flex items-center gap-2 py-4 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
                  <RefreshCw size={14} className="animate-spin shrink-0" />
                  <span>正在加载 settings.json…</span>
                </div>
              ) : (
                <JsonTab
                  rawJson={rawJson}
                  setRawJson={setRawJson}
                  onSave={() => save()}
                  onReset={() => { setRawJson(JSON.stringify(safeSettings, null, 2)); setError(null); }}
                  saving={saving}
                  saved={saved}
                />
              )}
            />
          </div>
        );
      case 'projects':
        return (
          <div className="h-full flex flex-col min-h-0 overflow-hidden p-4">
            <SettingsProjectsTab
              isLocal={isLocal}
              isRestricted={isRestrictedTunnel}
              onJumpTab={(nextTab, nextSubTab = null) => requestTabChange(nextTab, { subTab: nextSubTab })}
            />
          </div>
        );
      case 'about':
        return (
          <div className="max-w-[780px]">
            <SettingsAboutTab
              isLocal={isLocal}
              isRestricted={isRestrictedTunnel}
              onOpenGuide={onOpenGuide}
            />
          </div>
        );
      default:
        return <GeneralTab settings={safeSettings} />;
    }
  };

  return (
    <div
      ref={rootRef}
      style={{ '--cgui-dim-set-nav-w': `${navW}px` }}
      className={`flex ${isMobile ? 'flex-col' : 'flex-row'} flex-1 min-h-0 min-w-0 overflow-hidden bg-canvas`}
    >
      {/* 左侧 6 组 18 项导航栏（桌面可拖边；移动端自动切横向可滚条） */}
      <aside
        style={isMobile ? undefined : { width: 'var(--cgui-dim-set-nav-w, 224px)' }}
        className={`shrink-0 flex flex-col min-h-0 bg-[var(--cgui-rail-bg)] ${
          isMobile ? 'border-b border-canvas-deep px-3 pt-2.5 pb-2 space-y-2' : 'border-r border-canvas-deep'
        }`}
      >
        <div className={isMobile ? 'pr-8' : 'p-3 pb-2 shrink-0'}>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
            <input
              data-testid="settings-search"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (isImeReactKeydown(e)) return;
                  e.preventDefault();
                  jumpFirstSearchHit();
                }
              }}
              placeholder={`搜索 ${SETTINGS_GROUPS.reduce((n, g) => n + g.items.length, 0)} 项设置…`}
              className="w-full bg-canvas border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-faint font-body focus:outline-none focus:border-accent/40"
            />
          </div>
          {q && (
            <div className="mt-1.5 border border-canvas-deep rounded-lg overflow-hidden divide-y divide-canvas-deep/60 bg-canvas max-h-56 overflow-y-auto shadow-popover">
              {searchHits.length === 0 && (
                <div className="px-3 py-2 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">没有匹配的设置项</div>
              )}
              {searchHits.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  onClick={() => {
                    setSearchQ('');
                    if (it.action === 'update-popover') {
                      openUnifiedUpdatePopover(it.id);
                      return;
                    }
                    jumpToSection(it.id, it.tab, it.subTab || null);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-canvas-warm transition-colors"
                >
                  <span className="flex-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate">{it.title}</span>
                  <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
                    {it.action === 'update-popover' ? '更新' : (TAB_LABELS[it.tab] || it.tab)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <nav
          role="tablist"
          aria-label="设置分组"
          aria-orientation={isMobile ? 'horizontal' : 'vertical'}
          className={isMobile
            ? 'flex items-center gap-1 overflow-x-auto pb-0.5'
            : 'flex-1 min-h-0 overflow-y-auto px-2.5 pb-3 space-y-2.5'}
        >
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.id} className={isMobile ? 'flex items-center gap-1 shrink-0' : 'flex flex-col gap-[var(--row-gap)]'}>
              {!isMobile && (
                <div className="px-2.5 pt-1.5 pb-0.5 text-[length:var(--fs-meta)] leading-[1.2] font-semibold text-ink-faint tracking-wide font-body">
                  {group.label}
                </div>
              )}
              {group.items.map((item) => {
                const NavIcon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-active={active ? 'true' : undefined}
                    data-testid={`settings-tab-${item.id}`}
                    onClick={() => setTab(item.id)}
                    className={`${isMobile ? 'px-2.5 py-1 whitespace-nowrap shrink-0' : 'w-full min-h-[var(--row-h)] px-2.5 py-1'} rounded-lg flex items-center gap-2.5 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-body text-left cgui-cds-soft cgui-cds-soft-accent ${
                      active ? 'text-ink' : 'text-ink-muted'
                    }`}
                  >
                    <NavIcon size={16} className="shrink-0 opacity-85" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>

      {!isMobile && (
        <div
          role="separator"
          aria-orientation="vertical"
          data-testid="settings-nav-resizer"
          title="拖动调整设置导航栏宽度（双击复位）"
          className="cgui-sub-resizer-v"
          {...navResizerProps}
        />
      )}

      {/* 右侧内容工作区 */}
      <section className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-canvas">
        <header className="shrink-0 h-[var(--hdr-h)] min-h-[var(--hdr-h)] px-6 pr-12 border-b border-canvas-deep flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-[length:var(--fs-title)] leading-snug font-semibold text-ink font-body truncate">{activeTitle}</h2>
            {showRestrictedNotice && (
              <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 rounded border cg-tone-warn font-body">
                公网受限只读
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => { void fetchSettings(); }}
            className="p-1.5 rounded-control text-ink-faint hover:text-ink cg-hover transition-colors"
            title="重新加载配置"
          >
            <RefreshCw size={14} />
          </button>
        </header>

        <div className={FULL_HEIGHT_TABS.has(tab)
          ? 'flex-1 min-h-0 flex flex-col overflow-hidden cgui-settings-body'
          : 'flex-1 min-h-0 overflow-y-auto px-6 py-5 space-y-4 cgui-settings-body'}>
          {error && (
            <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error-subtle rounded-lg p-2.5 max-w-[820px] shrink-0 mx-5 mt-3">
              <AlertCircle size={14} className="shrink-0" />
              <span className="font-body flex-1">{error}</span>
              <button type="button" onClick={() => setError(null)} className="text-error/75 hover:text-error"><X size={14} /></button>
            </div>
          )}
          {renderBody()}
        </div>
      </section>
    </div>
  );
}

// r335: 网络设置容器 —— 本机展示加密公网隧道 + 远程主机 SSH + 局域网配置；远端访问展示只读隔离提示与退出登录。
function NetworkSettingsContainer({ isWriteRestricted, showRestrictedNotice } = {}) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const [loggingOut, setLoggingOut] = useState(false);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await fetch('/api/logout', { method: 'POST' });
    } catch {}
    window.dispatchEvent(new CustomEvent('cgui:remote-logout'));
  };

  if (remoteAuth?.resolved !== true) {
    return <div className="py-8 flex justify-center"><RefreshCw size={14} className="animate-spin text-ink-faint" /></div>;
  }

  if (remoteAuth.isLocal !== true) {
    return (
      <div className="space-y-3" data-testid="network-remote-readonly-card">
        <div className="settings-group-card space-y-2.5">
          <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">
            <Shield size={14} className="text-accent shrink-0" />
            <span>网络与远程主机设置仅限电脑本机操作</span>
          </div>
          <p className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-relaxed">
            当前正通过{remoteAuth.viaTunnel ? '公网加密隧道' : '局域网'}远程访问。出于安全隔离策略，公网隧道启停、强口令管理、远程 SSH 主机与本机监听绑定均禁止在远端修改，请回到电脑本机操作。
          </p>
          {remoteAuth.accessProfile && (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body">
              当前公网访问模式：<span className="font-mono text-ink">{remoteAuth.accessProfile}</span>
            </div>
          )}
          <div className="pt-1">
            <button
              type="button"
              data-testid="remote-logout-btn"
              disabled={loggingOut}
              onClick={handleLogout}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body disabled:opacity-50"
            >
              <LogOut size={14} />
              {loggingOut ? '退出中…' : '退出登录'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const writeRestricted = typeof isWriteRestricted === 'boolean' ? isWriteRestricted : false;
  const showNotice = typeof showRestrictedNotice === 'boolean' ? showRestrictedNotice : false;

  return (
    <RestrictedWriteFieldset
      restricted={writeRestricted}
      showNotice={showNotice}
      notice="公网受限模式下禁止修改公网隧道与远程主机配置。"
    >
      <div className="space-y-3">
        <div id="set-tunnel" className="settings-group-card">
          <TunnelSection />
        </div>
        <div id="set-remote-hosts" className="settings-group-card">
          <RemoteHostsSection />
        </div>
        <div id="set-network" className="settings-group-card">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body mb-2">局域网访问与端口</div>
          <NetworkTab />
        </div>
      </div>
    </RestrictedWriteFieldset>
  );
}

// Network access controls — toggle LAN binding (0.0.0.0) + custom port. Writes
// ~/.claude-gui/network.json; takes effect on next server start (no runtime
// relisten). No auth is added — access control is delegated to the network layer
// (tailscale/LAN) per the user's explicit choice, so a red warning is shown.
function NetworkTab() {
  const [cfg, setCfg] = useState(null);
  const [lanOn, setLanOn] = useState(false);
  const [port, setPort] = useState(6677);
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);
  // 重启轮询的定时器句柄 + 挂载标志:面板在轮询期间被关掉时,卸载 cleanup 清掉后续
  // tick,防止已卸载组件继续 setState 甚至触发 window.location.reload()。
  const restartTimerRef = useRef(null);
  const mountedRef = useRef(true);
  // StrictMode 双挂载:ref 初值只赋一次,effect 体内先置 true 再 return cleanup,
  // 否则首挂载 cleanup 置 false 后永久 false,重启轮询永远判"已卸载"卡死。
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; clearTimeout(restartTimerRef.current); }; }, []);

  const load = async () => {
    try {
      const r = await fetch('/api/network');
      const d = await r.json();
      // lanOn 反映"配置意图"而非 live 绑定:配置 0.0.0.0 但密码丢失被启动兜底回落时
      // (downgraded),开关仍显示勾选,配合红色横幅引导补密码,而不是静默显示"没开"。
      setCfg(d); setLanOn((d.configHost || d.host) === '0.0.0.0'); setPort(d.port);
    } catch (e) { setErr(e.message); }
  };
  useEffect(() => { load(); }, []);

  const save = async () => {
    setSaving(true); setErr(null); setMsg(null);
    try {
      const body = { host: lanOn ? '0.0.0.0' : '127.0.0.1', port: Number(port) };
      if (password) body.password = password;
      const r = await fetch('/api/network', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '保存失败');
      setPassword('');
      setMsg('已保存，重启后生效。'); load();
    } catch (e) { setErr(e.message); }
    setSaving(false);
  };

  // One-tap restart via the gui.command watchdog. Polls /api/network until the
  // server answers again, then reloads (so the new binding/cookie state applies).
  const restart = async () => {
    // 未保存的改动(勾了开关/改了端口没点「保存」)直接点重启 = 静默丢失,用户以为开了
    // 实际配置没写 → "重启后显示没打开"。先拦下来提示保存。
    if (cfg && (lanOn !== ((cfg.configHost || cfg.host) === '0.0.0.0') || Number(port) !== Number(cfg.port))) {
      setErr('有未保存的修改——请先点「保存」再点「重启 / 应用绑定」');
      return;
    }
    setRestarting(true); setErr(null); setMsg(null);
    try {
      const r = await fetch('/api/restart', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '重启失败');
      setMsg('正在重启…');
      // Server exits ~250ms later; watchdog relaunches. Poll for it to come back.
      let tries = 0;
      const tick = async () => {
        if (!mountedRef.current) return;
        tries++;
        try {
          const p = await fetch('/api/network', { cache: 'no-store' });
          if (p.ok) { if (mountedRef.current) window.location.reload(); return; }
        } catch {}
        if (tries < 40) restartTimerRef.current = setTimeout(tick, 500);
        else if (mountedRef.current) { setRestarting(false); setErr('重启超时，请手动检查 server'); }
      };
      restartTimerRef.current = setTimeout(tick, 1200);
    } catch (e) { setErr(e.message); setRestarting(false); }
  };

  if (!cfg) return <div className="py-8 flex justify-center"><RefreshCw size={14} className="animate-spin text-ink-faint" /></div>;
  const lanAddr = cfg.lanIps?.[0] ? `http://${cfg.lanIps[0]}:${port}` : null;
  const needPassword = lanOn && !cfg.hasPassword && !password;

  return (
    <div className="space-y-4">
      {cfg.downgraded && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] cg-tone-err border rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>
            配置中已开启局域网访问,但<b>未设置访问密码</b>,启动时已安全回落到仅本机(0.0.0.0 无密码不允许绑定)。
            在下方输入访问密码并点「保存」,再点「重启 / 应用绑定」即可恢复局域网访问。
          </span>
        </div>
      )}
      {cfg.defaultPassword && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] cg-tone-warn border rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>
            局域网访问已默认开启,{cfg.defaultPasswordPlain
              ? <>本机随机默认密码是 <b className="font-mono select-all bg-transparent border border-[var(--cg-warn-border)] px-1 rounded">{cfg.defaultPasswordPlain}</b>(手机/其它设备连接时输入这个)。</>
              : <>已生成随机默认密码。出于安全,明文仅在<b>电脑本机</b>的「通用 → 网络」页显示,远程设备上不显示——请到电脑上查看,或在下方直接改成新密码。</>}
            这是自动生成的临时密码,<b>建议在下方改成自己好记的强密码</b>;若只在本机用,可取消下方「局域网访问」勾选并重启回到仅本机。
          </span>
        </div>
      )}
      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
        当前绑定：<span className="font-mono text-ink">{cfg.host}:{cfg.port}</span>
        <span className="ml-2">{cfg.lanMode ? '（局域网可访问）' : '（仅本机）'}</span>
        {cfg.hasPassword && <span className="ml-2 text-success">· 已设访问密码</span>}
      </div>

      <label className="flex items-start gap-3 cursor-pointer">
        <input type="checkbox" checked={lanOn} onChange={(e) => setLanOn(e.target.checked)} className="mt-0.5" />
        <div>
          <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body font-medium flex items-center gap-1.5">{lanOn ? '局域网访问：开启（绑定 0.0.0.0）' : '开启局域网访问（绑定 0.0.0.0）'}<EffectBadge level="restart" /></div>
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">关闭=保存后回到仅本机 127.0.0.1；开启后同局域网 / Tailscale 设备（含手机）凭密码访问下方地址。</div>
        </div>
      </label>

      {lanOn && (
        <div className="space-y-1.5">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body">
            访问密码 {cfg.hasPassword ? <span className="text-ink-faint">（已设置，留空＝不修改）</span> : <span className="text-error">（必填，至少 6 位）</span>}
          </div>
          <div className="relative">
            <input type={showPwd ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
              placeholder={cfg.hasPassword ? '••••（留空保持原密码）' : '设置访问密码'}
              className="w-full px-3 py-2 pr-10 text-[length:var(--fs-ui)] leading-[1.2] font-body border border-canvas-deep rounded-lg bg-canvas text-ink focus:outline-none focus:border-accent" />
            <button type="button" onClick={() => setShowPwd((v) => !v)}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-ink-faint hover:text-ink"
              title={showPwd ? '隐藏密码' : '显示密码'}>
              {showPwd ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2">
        <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body flex items-center gap-1.5">端口<EffectBadge level="restart" /></span>
        <input type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)}
          className="w-24 px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono border border-canvas-deep rounded bg-canvas text-ink" />
      </div>

      {lanOn && lanAddr && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          局域网地址：<span className="font-mono text-accent">{lanAddr}</span>
          {cfg.lanIps.length > 1 && <span className="text-ink-faint"> （共 {cfg.lanIps.length} 个网卡，按需选用）</span>}
        </div>
      )}

      {lanOn && (
        <div className="flex items-start gap-2 text-[length:var(--fs-meta)] text-ink-soft bg-canvas-warm rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0 text-accent" />
          <span>开启后可通过局域网访问本机，请设置强口令并优先走 Tailscale。</span>
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <button onClick={save} disabled={saving || needPassword}
          className="btn-accent flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-body disabled:opacity-50">
          <Save size={14} />{saving ? '保存中…' : '保存'}
        </button>
        <button onClick={restart} disabled={restarting || !cfg.canRestart}
          className="flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-body rounded-lg border border-canvas-deep text-ink-soft hover:bg-canvas-warm disabled:opacity-50">
          <RefreshCw size={14} className={restarting ? 'animate-spin' : ''} />{restarting ? '重启中…' : '重启 / 应用绑定'}
        </button>
        {msg && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success font-body">{msg}</span>}
        {err && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</span>}
      </div>
      <p className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
        保存至 <span className="font-mono">~/.claude-gui/network.json</span>，重启后生效。
      </p>
    </div>
  );
}

// r209:设置 → 高级 →「存储清理」管会话记录备份(.histbak-* / .bak-<时刻> / .jsonl.bak)。
// 回退、压缩片段、体检与清理、去掉思考块改写会话记录前,服务端把整份记录复制一份放在同目录;
// 服务端按 14 天 / 每会话 3 份自动清理,这里按会话汇总列出,可删一个会话的或全部删(直接删除,不进废纸篓)。
// 接口与界面文字见 r209 接口文件 3.4 / 3.5 / 3.7。标题:会话还在时优先用侧栏同口径的会话名,
// 只读页面已加载的会话列表(不为此多发请求)。设置面板没有错误边界:接口返回形状不对一律按读取失败处理。
const HISTBAK_DELETE_NOTE = '直接删除,不进废纸篓,删了找不回;不影响会话记录本身。';
// r212:要删的备份里有 `.jsonl.bak`(不参与自动清理,在这里删除时一并删除)时,确认框在原来两行之后多写一行;没有时为空串。
const histbakPlainBakNote = (n) => (n > 0 ? `\n其中 ${n} 份是 .jsonl.bak(旧版本留下的,也可能是手动做的备份),会一并删除。` : '');
const HISTBAK_TAG = 'text-[length:var(--fs-ui)] leading-[1.2] px-1.5 rounded border font-body shrink-0';
function StorageTab() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  // 正在删哪一项:null = 没在删;'all' = 全部清理;否则为该行的 `${projectHash}/${sessionId}`。
  const [deleting, setDeleting] = useState(null);
  const [notice, setNotice] = useState(null); // { text, isError };下一次删除或刷新时替换
  const loadSeqRef = useRef(0);
  // 侧栏同口径会话名的数据:四个选择器都直接返回状态库里的现有引用,不新建对象(防无限重渲染)。
  const sessionsByProject = useStore((s) => s.sessionsByProject);
  const loadedSessions = useStore((s) => s.sessions);
  const customTitles = useStore((s) => s.customTitles);
  const autoTitles = useStore((s) => s.autoTitles);

  const fmtBytes = (n) => {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  };
  const fmtTime = (ms) => {
    try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); }
    catch { return ''; }
  };
  // 计数字段的防御:不是非负有限数一律按 0。
  const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const errorOf = (body, status) => (typeof body?.error === 'string' && body.error ? body.error : String(status));

  const fetchList = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    let next = null;
    let failure = null;
    try {
      const r = await fetch('/api/history-backups');
      const d = await r.json().catch(() => null);
      if (r.status === 200 && Array.isArray(d?.sessions)) next = d;
      else failure = errorOf(d, r.status);
    } catch {
      failure = '网络错误';
    }
    // 刷新与删除后的重新读取可能交错:只认最后发出的那一次。
    if (seq !== loadSeqRef.current) return;
    setData(next);
    setLoadError(failure === null ? null : `读取备份列表失败:${failure}`);
    setLoading(false);
  };
  useEffect(() => { fetchList(); }, []);

  const refresh = () => { setNotice(null); fetchList(); };

  const runDelete = async (key, url) => {
    setDeleting(key);
    setNotice(null);
    let result;
    try {
      const r = await fetch(url, { method: 'DELETE' });
      const d = await r.json().catch(() => null);
      if (r.status === 200) {
        let text = `已删除 ${num(d?.deleted)} 份,释放 ${fmtBytes(num(d?.freedBytes))}`;
        if (num(d?.failed)) text += `;有 ${num(d.failed)} 份没删掉(文件被占用或没有权限),已跳过`;
        if (num(d?.skippedBusy)) text += `;有 ${num(d.skippedBusy)} 份所属会话正在做历史操作,已跳过`;
        if (num(d?.skippedUnknown)) text += `;有 ${num(d.skippedUnknown)} 份无法确认所属会话,未删除`;
        if (num(d?.skippedDirs)) text += `;有 ${num(d.skippedDirs)} 个工作区目录读不了,已跳过`;
        result = { text, isError: false };
      } else {
        result = { text: `清理失败:${errorOf(d, r.status)}`, isError: true };
      }
    } catch {
      result = { text: '清理失败:网络错误', isError: true };
    }
    setNotice(result);
    await fetchList();
    setDeleting(null);
  };

  const deleteOne = async (projectHash, sessionId, count, bytes, plainBaks) => {
    if (!(await confirmDialog(`删除这个会话的 ${count} 份备份(共 ${fmtBytes(bytes)})？\n${HISTBAK_DELETE_NOTE}${histbakPlainBakNote(plainBaks)}`, { danger: true, confirmText: '删除' }))) return;
    await runDelete(`${projectHash}/${sessionId}`, `/api/history-backups/${encodeURIComponent(projectHash)}/${encodeURIComponent(sessionId)}`);
  };

  const deleteAll = async () => {
    if (!data) return;
    if (!(await confirmDialog(`删除全部 ${num(data.totalCount)} 份会话记录备份(共 ${fmtBytes(num(data.totalBytes))})？\n${HISTBAK_DELETE_NOTE}${histbakPlainBakNote(num(data.plainBakCount))}`, { danger: true, confirmText: '删除' }))) return;
    await runDelete('all', '/api/history-backups/all');
  };

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-8" role="status" aria-label="正在读取备份列表">
        <RefreshCw size={16} className="text-ink-faint animate-spin" />
      </div>
    );
  }

  const noticeEl = notice && (
    <div data-testid="histbak-notice" role="status"
      className={`text-[length:var(--fs-ui)] font-body leading-relaxed rounded-md border px-2.5 py-1.5 ${notice.isError ? 'bg-error/10 border-error/20 text-error' : 'bg-canvas-warm border-canvas-deep text-ink-muted'}`}>
      {notice.text}
    </div>
  );

  if (!data) {
    return (
      <div className="space-y-3">
        {noticeEl}
        <div className="flex items-center gap-2 rounded-lg border border-error/20 bg-error/10 px-3 py-2.5">
          <AlertCircle size={14} className="text-error shrink-0" />
          <div data-testid="histbak-error" className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[1.2] text-error font-body break-all">
            {loadError || '读取备份列表失败'}
          </div>
          <button onClick={refresh}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm font-body inline-flex items-center gap-1 shrink-0">
            <RefreshCw size={14} /> 重试
          </button>
        </div>
      </div>
    );
  }

  const rules = data.rules && typeof data.rules === 'object' ? data.rules : {};
  const maxAgeDays = Number.isFinite(rules.maxAgeDays) ? rules.maxAgeDays : 14;
  const maxPerSession = Number.isFinite(rules.maxPerSession) ? rules.maxPerSession : 3;
  const totalCount = num(data.totalCount);
  const skippedParts = [];
  if (num(data.skippedDirs)) skippedParts.push(`有 ${num(data.skippedDirs)} 个工作区目录读不了`);
  if (num(data.skippedUnknown)) skippedParts.push(`有 ${num(data.skippedUnknown)} 份备份无法确认所属会话`);
  const rows = data.sessions.filter((s) => s && typeof s === 'object');
  const titleSource = { sessionsByProject, sessions: loadedSessions, customTitles, autoTitles };
  // 会话还在、且页面已加载的会话列表里有它:用侧栏同口径的会话名;否则用接口取的第一条用户消息。
  const titleOf = (s, sessionId, projectHash) => {
    if (s.state === 'present' && sessionId) {
      const loaded = findLoadedSession(titleSource, sessionId, projectHash);
      const name = loaded ? resolveLatestSessionTitle(titleSource, loaded) : '';
      if (typeof name === 'string' && name) return name;
    }
    return typeof s.title === 'string' && s.title ? s.title : '(无标题)';
  };

  return (
    <div className="space-y-3">
      <div data-testid="histbak-rules" className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-relaxed settings-group-card space-y-1">
        <p>{`改写历史前自动备份（保留 ${maxAgeDays} 天、每会话最多 ${maxPerSession} 份；`}<code className="font-mono">.jsonl.bak</code> 需手动删除）。</p>
        <p className="text-ink-muted"><b>删除后无法恢复本地记录，请先确认无需留档。</b></p>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div data-testid="histbak-summary" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          共 <span className="font-mono text-ink">{totalCount}</span> 份备份 · 占用 <span className="font-mono text-ink">{fmtBytes(num(data.totalBytes))}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={refresh} disabled={!!deleting || loading}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm font-body inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> 刷新
          </button>
          <button data-testid="histbak-delete-all" onClick={deleteAll} disabled={!!deleting || totalCount === 0}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2.5 py-1 rounded bg-error/10 text-error hover:bg-error/15 font-body inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed">
            {deleting === 'all' ? <RefreshCw size={14} className="animate-spin" /> : <Trash2 size={14} />} 全部清理
          </button>
        </div>
      </div>

      {skippedParts.length > 0 && (
        <div className="flex items-start gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          <AlertCircle size={14} className="shrink-0 mt-px text-ink-faint" />
          <span data-testid="histbak-skipped">{`${skippedParts.join(';')},未列出`}</span>
        </div>
      )}

      {noticeEl}

      {rows.length === 0 ? (
        <p data-testid="histbak-empty" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center">没有会话记录备份</p>
      ) : (
        <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
          {rows.map((s) => {
            const sessionId = typeof s.sessionId === 'string' ? s.sessionId : '';
            const projectHash = typeof s.projectHash === 'string' ? s.projectHash : '';
            const key = `${projectHash}/${sessionId}`;
            const count = num(s.count);
            const bytes = num(s.bytes);
            const plainBaks = num(s.plainBakCount);
            const title = titleOf(s, sessionId, projectHash);
            const when = count === 1 ? fmtTime(s.newestAt) : `${fmtTime(s.oldestAt)} – ${fmtTime(s.newestAt)}`;
            return (
              <div key={key} data-testid="histbak-row" data-session-id={sessionId} data-project-hash={projectHash}
                className="flex items-center gap-3 px-3 py-2.5">
                <div className="flex-1 min-w-0">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body flex items-center gap-1.5 min-w-0">
                    {s.state === 'gone' && (
                      <span data-testid="histbak-gone" className={`${HISTBAK_TAG} cg-tone-warn`}>会话已删除</span>
                    )}
                    {s.state === 'elsewhere' && (
                      <span data-testid="histbak-elsewhere" className={`${HISTBAK_TAG} bg-canvas text-ink-muted border-canvas-deep`}>会话记录在别的工作区目录</span>
                    )}
                    {plainBaks > 0 && (
                      <span data-testid="histbak-plain-bak" className={`${HISTBAK_TAG} cg-tone-warn`}>含 .jsonl.bak</span>
                    )}
                    <span data-testid="histbak-title" className="truncate" title={title}>{title}</span>
                  </div>
                  <div data-testid="histbak-meta" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono mt-0.5 truncate">
                    {`${sessionId.slice(0, 8)} · ${when}`}
                  </div>
                </div>
                <div data-testid="histbak-size" className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-mono shrink-0">{`${count} 份 · ${fmtBytes(bytes)}`}</div>
                <button data-testid="histbak-delete-one" onClick={() => deleteOne(projectHash, sessionId, count, bytes, plainBaks)} disabled={!!deleting}
                  className="p-1 rounded hover:bg-error/10 text-ink-faint hover:text-error shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                  title="删除这个会话的全部备份">
                  {deleting === key ? <RefreshCw size={14} className="animate-spin" /> : <Trash2 size={14} />}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// 回滚点(检查点)占用:停用前的影子快照(每次发消息前存下的整目录副本)留下的占用。r228 起文件还原改用命令行自己的备份,
// 不再新建这类快照,旧快照也不会自动删除;这里给出总量 + 每会话明细 + 按会话删除 / 一键清理(危险确认),没有 git 的电脑上照样可用。
// 每会话的快照条数(count)读不到时为 null:条数一律不显示(不写成「null 个」),只显示占用大小。
const checkpointCountKnown = (s) => Number.isFinite(s?.count);
function CheckpointsTab() {
  const [data, setData] = useState({ totalBytes: 0, sessions: [] });
  const [nativeData, setNativeData] = useState({ totalBytes: 0, sessions: [] });
  const [nativeError, setNativeError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const fmtBytes = (n) => {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  };

  const fetchStats = async () => {
    setLoading(true);
    try {
      const [r, nr] = await Promise.all([
        fetch('/api/checkpoints-stats').catch(() => null),
        fetch('/api/native-file-backups/stats').catch(() => null),
      ]);
      // 形状防御:端点异常时直收会让下方 .length 抛错 → 设置面板白屏(无错误边界)。
      if (r && r.ok) {
        const d = await r.json().catch(() => null);
        setData(Array.isArray(d?.sessions) ? d : { totalBytes: 0, sessions: [] });
      } else {
        setData({ totalBytes: 0, sessions: [] });
      }
      if (nr && nr.ok) {
        const nd = await nr.json().catch(() => null);
        setNativeData(Array.isArray(nd?.sessions) ? nd : { totalBytes: 0, sessions: [] });
      } else {
        setNativeData({ totalBytes: 0, sessions: [] });
      }
    } catch {}
    finally { setLoading(false); }
  };
  useEffect(() => { fetchStats(); }, []);

  const deleteOne = async (s) => {
    const amount = checkpointCountKnown(s) ? `${s.count} 个快照,${fmtBytes(s.bytes)}` : fmtBytes(s.bytes);
    if (!(await confirmDialog(`删除该会话的全部回滚点(${amount})？\n删除后这些回滚点无法再用来还原文件,不影响当前对话。`, { danger: true }))) return;
    setBusy(true);
    try { await fetch(`/api/checkpoints/${s.sessionId}`, { method: 'DELETE' }); await fetchStats(); } catch {}
    setBusy(false);
  };

  const deleteAll = async () => {
    if (!(await confirmDialog(`确定清理全部 ${data.sessions.length} 个会话的回滚点？将释放 ${fmtBytes(data.totalBytes)}。\n删除后这些回滚点无法再用来还原文件,不影响当前对话。`, { danger: true }))) return;
    setBusy(true);
    try {
      for (const s of data.sessions) {
        try { await fetch(`/api/checkpoints/${s.sessionId}`, { method: 'DELETE' }); } catch {}
      }
      await fetchStats();
    } catch {}
    setBusy(false);
  };

  const deleteNativeOne = async (s) => {
    if (!(await confirmDialog(`删除已删会话 ${s.sessionId} 遗留的原生备份（${s.fileCount} 个文件，${fmtBytes(s.bytes)}）？\n只清理对应会话已不存在且未在使用的遗留备份目录，不影响当前会话与工作区文件。`, { danger: true }))) return;
    setBusy(true);
    setNativeError('');
    try {
      const r = await fetch(`/api/native-file-backups/${encodeURIComponent(s.sessionId)}`, { method: 'DELETE' });
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        setNativeError(d?.error || '清理失败');
      }
      await fetchStats();
    } catch {
      setNativeError('清理失败');
    } finally {
      setBusy(false);
    }
  };

  const deleteNativeAll = async () => {
    if (!(await confirmDialog(`确定清理全部 ${nativeData.sessions.length} 个已删会话遗留的原生备份？将释放 ${fmtBytes(nativeData.totalBytes)}。\n只清理对应会话已不存在且未在使用的遗留备份目录，不影响当前会话与工作区文件。`, { danger: true }))) return;
    setBusy(true);
    setNativeError('');
    try {
      const errors = [];
      for (const s of nativeData.sessions) {
        try {
          const r = await fetch(`/api/native-file-backups/${encodeURIComponent(s.sessionId)}`, { method: 'DELETE' });
          if (!r.ok) {
            const d = await r.json().catch(() => null);
            errors.push(d?.error || '清理失败');
          }
        } catch {
          errors.push('清理失败');
        }
      }
      if (errors.length > 0) {
        setNativeError(errors.length === 1 ? errors[0] : `${errors.length} 项清理失败：${errors[0]}`);
      }
      await fetchStats();
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <div className="flex items-center justify-center py-8"><RefreshCw size={16} className="text-ink-faint animate-spin" /></div>;
  }

  return (
    <div className="space-y-3">
      <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-relaxed bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 break-words">
        <b>这是什么：</b>停用前每次发消息前存下的整目录快照，存在 <code className="font-mono">~/.claude/gui/checkpoints</code>（Windows 在 <code className="font-mono">%USERPROFILE%\.claude\gui\checkpoints</code>）。现在文件还原改用命令行自己的备份，不再新建这类快照，旧快照也不会自动删除。
        <br /><b>删了有什么影响：</b>只是没法再用它们恢复，<b>不影响当前对话、已有文件和命令行自己的备份</b>。
      </div>

      <div className="flex items-center justify-between">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          共 <span className="font-mono text-ink">{data.sessions.length}</span> 个会话 · 占用 <span className="font-mono text-ink">{fmtBytes(data.totalBytes)}</span>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => { setNativeError(''); fetchStats(); }} disabled={busy}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm font-body inline-flex items-center gap-1">
            <RefreshCw size={14} /> 刷新
          </button>
          <button onClick={deleteAll} disabled={busy || data.sessions.length === 0}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2.5 py-1 rounded bg-error/10 text-error hover:bg-error/15 font-body inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed">
            <Trash2 size={14} /> 一键清理
          </button>
        </div>
      </div>

      {data.sessions.length === 0 ? (
        <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center">没有回滚点占用</p>
      ) : (
        <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
          {data.sessions.map((s) => (
            <div key={s.sessionId} className="flex items-center gap-3 px-3 py-2.5">
              <div className="flex-1 min-w-0">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate">{s.title || s.sessionId}</div>
                {(s.title || checkpointCountKnown(s)) && (
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono mt-0.5 truncate">
                    {s.title ? s.sessionId : `${s.count} 个快照`}
                  </div>
                )}
              </div>
              <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-mono shrink-0">
                {s.title && checkpointCountKnown(s) ? `${s.count} 条 · ` : ''}{fmtBytes(s.bytes)}
              </div>
              <button onClick={() => deleteOne(s)} disabled={busy}
                className="p-1 rounded hover:bg-error/10 text-ink-faint hover:text-error shrink-0"
                title="删除该会话的全部回滚点">
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="border-t border-canvas-deep/35 pt-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">已删会话遗留的命令行原生备份</div>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mt-0.5 break-words">
              位于 <code className="font-mono break-all">~/.claude/file-history</code>，仅列出对应会话已删除且当前未在使用的遗留目录。
            </div>
          </div>
          {nativeData.sessions.length > 0 && (
            <button onClick={deleteNativeAll} disabled={busy}
              className="text-[length:var(--fs-ui)] leading-[1.2] px-2.5 py-1 rounded bg-error/10 text-error hover:bg-error/15 font-body inline-flex items-center gap-1 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed">
              <Trash2 size={14} /> 一键清理
            </button>
          )}
        </div>

        {nativeError && (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error/10 border border-error/20 rounded-lg px-2.5 py-1.5 font-body">
            {nativeError}
          </div>
        )}

        {nativeData.sessions.length === 0 ? (
          <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-2">没有已删会话遗留的原生备份</p>
        ) : (
          <>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
              共 <span className="font-mono text-ink">{nativeData.sessions.length}</span> 个遗留目录 · 占用 <span className="font-mono text-ink">{fmtBytes(nativeData.totalBytes)}</span>
            </div>
            <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
              {nativeData.sessions.map((s) => (
                <div key={s.sessionId} className="flex items-center gap-3 px-3 py-2.5">
                  <div className="flex-1 min-w-0">
                    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-mono truncate">{s.sessionId}</div>
                    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mt-0.5">{s.fileCount} 个备份文件</div>
                  </div>
                  <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-mono shrink-0">{fmtBytes(s.bytes)}</div>
                  <button onClick={() => deleteNativeOne(s)} disabled={busy}
                    className="p-1 rounded hover:bg-error/10 text-ink-faint hover:text-error shrink-0"
                    title="删除该遗留原生备份目录">
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// r325b: GUI/CLI 更新组件（NpmUpgradeHint / UpdateAvailable / UpdateChecker / CcUpdater）
// 已全部收敛至左下角单入口毛玻璃浮层 SidebarUpdateControl.jsx，此处不再保留重复实现。

// P1/r335b: 关闭行为 — 点窗口关闭按钮时 询问/最小化到托盘/完全退出。写 ~/.claude-gui/close-behavior.json,
// Tauri Rust 在 CloseRequested 时读同一文件,保存即生效(无需重启)。带请求序号防乱序与失败回滚,
// 桌面版额外提供带应用内二次确认的「完全退出应用」按钮。
function CloseBehaviorPicker() {
  const [behavior, setBehavior] = useState('ask');
  const [error, setError] = useState('');
  const [quitBusy, setQuitBusy] = useState(false);
  const reqSeqRef = useRef(0);
  const committedSeqRef = useRef(0);
  const committedRef = useRef('ask');
  const mountedRef = useRef(true);
  const desktop = isTauri();
  const isMac = isMacPlatform();

  useEffect(() => {
    mountedRef.current = true;
    const initSeq = reqSeqRef.current;
    fetchCloseBehavior()
      .then((next) => {
        if (!mountedRef.current || reqSeqRef.current !== initSeq) return;
        committedSeqRef.current = initSeq;
        committedRef.current = next;
        setBehavior(next);
      })
      .catch(() => {});
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const save = async (next) => {
    const seq = ++reqSeqRef.current;
    try {
      const saved = await saveCloseBehavior(next);
      if (!mountedRef.current) return;
      if (seq > committedSeqRef.current) {
        committedSeqRef.current = seq;
        committedRef.current = saved;
      }
      if (reqSeqRef.current === seq) {
        setBehavior(saved);
        setError('');
      }
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      setBehavior(committedRef.current);
      setError(err?.message || '保存关闭窗口行为失败，请重试');
    }
  };

  const handleQuitNow = async () => {
    if (quitBusy) return;
    setQuitBusy(true);
    setError('');
    const confirmed = await confirmDialog(
      '确定要完全退出桌面客户端吗？\n退出会结束后台服务及其全部子进程。',
      {
        danger: true,
        confirmText: '完全退出',
        cancelText: '取消',
        testId: 'close-behavior-quit-dialog',
      },
    );
    if (!mountedRef.current) return;
    if (!confirmed) {
      setQuitBusy(false);
      return;
    }
    try {
      await invokeQuitApp({ isTauriImpl: isTauri });
    } catch (err) {
      if (!mountedRef.current) return;
      setQuitBusy(false);
      setError(err?.message || '退出应用失败，请通过系统托盘菜单退出');
    }
  };

  return (
    <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3">
      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body mb-1.5 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          关闭窗口时(桌面版)
          <EffectBadge level="immediate" />
        </span>
        {desktop && (
          <button
            type="button"
            data-testid="close-behavior-quit-now"
            disabled={quitBusy}
            onClick={handleQuitNow}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md font-body border border-error/40 text-error hover:bg-error/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            完全退出应用
          </button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {CLOSE_BEHAVIOR_OPTIONS.map(([v, label]) => (
          <button
            key={v}
            type="button"
            data-testid={`close-behavior-option-${v}`}
            aria-pressed={behavior === v}
            onClick={() => save(v)}
            className={`px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md font-body transition-colors ${behavior === v ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="text-[length:var(--fs-ui)] text-ink-faint font-body mt-1.5 leading-relaxed">
        {getCloseBehaviorHint(isMac)}
      </div>
      {error && (
        <div
          data-testid="close-behavior-error"
          role="alert"
          className="mt-2 flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

// L2: 桌面通知开关。纯前端偏好(localStorage,与字体/主题同规矩:手机与桌面各自独立),
// 默认开。发送与防轰炸在 client/src/utils/desktopNotify.js,读的就是这个键。
function DesktopNotifyToggle() {
  const [on, setOn] = useState(() => desktopNotifyEnabled());
  const toggle = () => {
    const v = !on;
    setOn(v);
    try { localStorage.setItem(NOTIFY_PREF_KEY, v ? '1' : '0'); } catch {}
  };
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">桌面通知<EffectBadge level="immediate" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">窗口在后台时发送系统提醒。</div>
      </div>
      <button onClick={toggle}
        className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
        title={on ? '已开启' : '已关闭'}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
    </div>
  );
}

// F1: 全局截图热键。写 ~/.claude-gui/hotkey.json,Tauri Rust 在启动时读取并注册系统快捷键。
// MVP:仅「启用/禁用 + 显示当前快捷键」,改键后续再加。启用/禁用改后需重启应用生效
// (Rust 只在 setup 读一次)。仅桌面壳有意义,浏览器页(6677)无系统级热键,故非 Tauri 不渲染。
const DEFAULT_ACCEL = 'CmdOrCtrl+Shift+2';
// keydown 组合 → Tauri accelerator。修饰键归一(mac Cmd 与 win Ctrl 都写 CmdOrCtrl),
// 主键用 e.code 取原始字母/数字(避开 Shift 把 2 变 @),F1-F24 保留。要求至少一个修饰键
// + 一个有效主键,否则返回 null(纯字母键会打字、不适合做全局热键)。字符集与后端 ACCEL_RE
// (/^[A-Za-z0-9+ ]+$/)一致:CmdOrCtrl/Alt/Shift/字母/数字/Fn 全是字母数字。
function eventToAccelerator(e) {
  const mods = [];
  if (e.metaKey || e.ctrlKey) mods.push('CmdOrCtrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  const code = e.code || '';
  let main = null;
  if (/^Key[A-Z]$/.test(code)) main = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) main = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) main = code; // F1..F24
  if (!main || mods.length === 0) return null;
  return [...mods, main].join('+');
}

function ScreenshotHotkeyPicker() {
  const [cfg, setCfg] = useState(null); // { enabled, accelerator }
  const [recording, setRecording] = useState(false);
  const [captured, setCaptured] = useState(null); // 录制态临时捕获的 accelerator
  const [err, setErr] = useState(null);
  useEffect(() => {
    fetch('/api/prefs/hotkey').then((r) => r.json())
      .then((d) => setCfg({ enabled: d.enabled !== false, accelerator: d.accelerator || DEFAULT_ACCEL }))
      .catch(() => setCfg({ enabled: true, accelerator: DEFAULT_ACCEL }));
  }, []);

  // 录制态:捕获全局 keydown。Esc 取消;有效组合暂存到 captured 等确认。
  useEffect(() => {
    if (!recording) return;
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { setRecording(false); setCaptured(null); return; }
      const accel = eventToAccelerator(e);
      if (accel) setCaptured(accel);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording]);

  const inTauri = isTauri();
  if (!cfg) return null;

  const invokeTauri = (cmd, args) =>
    import('@tauri-apps/api/core').then(({ invoke }) => invoke(cmd, args));

  // 应用配置:先经 Rust 命令真注册(失败即抛,是键位可用性的唯一权威),成功后再 PUT 落盘。
  // 注册失败(被系统/其它 app 占用)时恢复旧键注册,避免热键彻底失效,并提示。
  const apply = async (next) => {
    setErr(null);
    const prev = cfg;
    try {
      await invokeTauri('set_screenshot_hotkey', { enabled: next.enabled, accel: next.accelerator });
      await fetch('/api/prefs/hotkey', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      setCfg(next);
    } catch (e) {
      // 恢复旧键注册,状态回退
      invokeTauri('set_screenshot_hotkey', { enabled: prev.enabled, accel: prev.accelerator }).catch(() => {});
      // 透出 Rust 真实错误:占用类保留原提示,其它错误显示摘要,避免单一归因掩盖真实原因(如 ACL 拒绝)
      const msg = String(e?.message ?? e ?? '');
      if (/already|registered|占用|in use|RegisterHotKey/i.test(msg)) {
        setErr('该组合无法注册，可能被系统或其它应用占用，请换一个');
      } else {
        setErr(`热键注册失败：${msg.slice(0, 200) || '未知错误'}`);
      }
    }
  };

  const confirmCaptured = () => {
    if (!captured) return;
    setRecording(false);
    const accel = captured;
    setCaptured(null);
    apply({ enabled: true, accelerator: accel });
  };

  // 展示用:把 CmdOrCtrl 按平台显示为 ⌘ / Ctrl,更直观。存储值不变(始终 CmdOrCtrl+…)。
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
  const toDisplay = (accel) => (accel || '')
    .replace(/CmdOrCtrl/gi, isMac ? '⌘' : 'Ctrl')
    .replace(/\bShift\b/gi, isMac ? '⇧' : 'Shift')
    .replace(/\bAlt\b/gi, isMac ? '⌥' : 'Alt')
    .split('+').map((s) => s.trim()).filter(Boolean).join(' + ');

  return (
    <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3">
      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body mb-1.5 flex items-center gap-1.5">全局截图热键<EffectBadge level="immediate" /></div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          disabled={!inTauri}
          onClick={() => apply({ ...cfg, enabled: !cfg.enabled })}
          className={`px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${cfg.enabled ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}>
          {cfg.enabled ? '已启用' : '已禁用'}
        </button>
        {recording ? (
          <>
            <span
              data-cgui-recording-hotkey="1"
              className="px-2.5 py-1 text-[length:var(--fs-meta)] leading-[1.2] rounded-md font-mono border border-accent bg-accent/10 text-ink min-w-[120px] text-center"
            >
              {captured ? toDisplay(captured) : '按下组合键…'}
            </span>
            <button
              type="button"
              onClick={confirmCaptured}
              disabled={!captured}
              className="px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body bg-accent text-on-accent disabled:opacity-40 disabled:cursor-not-allowed">
              确认
            </button>
            <button
              type="button"
              onClick={() => { setRecording(false); setCaptured(null); }}
              className="px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep">
              取消
            </button>
          </>
        ) : (
          <>
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body">
              当前快捷键：<span className="font-mono text-ink">{toDisplay(cfg.accelerator) || '未设置'}</span>
            </span>
            <button
              type="button"
              disabled={!inTauri}
              onClick={() => { setErr(null); setCaptured(null); setRecording(true); }}
              className="px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md font-body bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep disabled:opacity-50 disabled:cursor-not-allowed">
              修改
            </button>
            {cfg.accelerator !== DEFAULT_ACCEL && (
              <button
                type="button"
                disabled={!inTauri}
                onClick={() => apply({ enabled: cfg.enabled, accelerator: DEFAULT_ACCEL })}
                className="px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md font-body text-ink-faint hover:text-ink disabled:opacity-50 disabled:cursor-not-allowed">
                恢复默认
              </button>
            )}
          </>
        )}
      </div>
      {!inTauri ? (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body mt-1.5">
          需在桌面客户端内启用与修改。
        </div>
      ) : (
        <>
          {err && <div className="text-[length:var(--fs-meta)] leading-[1.2] text-red-500 font-body mt-1.5">{err}</div>}
          <div className="text-[length:var(--fs-meta)] text-ink-faint font-body mt-1.5 leading-snug">
            按下组合键截图并插入当前输入框，即时生效。
          </div>
        </>
      )}
    </div>
  );
}

// macOS 完全磁盘访问(FDA)状态卡。仅 macOS 渲染(端点返回 platform 判断)。
// 主动 probe(readdir ~/Downloads)拿真实授权态:能读=已授权,读不了=未授权→红色
// 提示 + 一键打开系统设置。持久自签后授权跨 build 存活,但首次/异常仍需用户操作。
function FullDiskAccessCard() {
  const [status, setStatus] = useState(null); // { platform, canReadDownloads }
  const [checking, setChecking] = useState(true);

  const check = async () => {
    setChecking(true);
    try {
      const r = await fetch('/api/system/permission-status?probe=1');
      setStatus(await r.json());
    } catch { setStatus({ platform: 'unknown' }); }
    setChecking(false);
  };
  useEffect(() => { check(); }, []);

  const openSettings = () => { fetch('/api/system/open-fda-settings', { method: 'POST' }).catch(() => {}); };

  // 非 macOS 不显示(Windows/Linux 无 TCC)。加载中也不显示,避免闪烁。
  if (!status || status.platform !== 'darwin') return null;
  const granted = status.canReadDownloads === true;

  return (
    <div className={`border rounded-lg overflow-hidden ${granted ? 'border-canvas-deep' : 'border-[var(--cg-warn-border)]'}`}>
      <div className={`flex items-center gap-2.5 px-3 py-2.5 ${granted ? 'bg-canvas-warm' : 'bg-[var(--cg-warn-bg)]'}`}>
        <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${granted ? 'cg-tone-ok' : 'bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)]'}`}>
          {granted ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">完全磁盘访问 (FDA)</div>
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
            {checking ? '检测中…' : granted ? '已授权,Claude 可读取受保护目录' : '未授权,Claude 读取 Desktop/Documents/Downloads 会失败'}
          </div>
        </div>
        <button onClick={check} disabled={checking} className="p-1 text-ink-faint hover:text-ink shrink-0" title="重新检测">
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
        </button>
      </div>
      {!granted && !checking && (
        <div className="border-t border-canvas-deep/35 px-3 py-2.5 space-y-2 bg-[var(--cg-warn-bg)]">
          <ol className="list-decimal list-inside space-y-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
            <li>点下方按钮打开 系统设置 → 完全磁盘访问</li>
            <li>点 <span className="px-1 rounded bg-canvas-deep font-mono text-[length:var(--fs-ui)] leading-[1.2]">+</span> 选择当前桌面应用</li>
            <li>打开开关,完全退出本 app 后重新打开</li>
          </ol>
          <button onClick={openSettings}
            className="flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] text-on-accent bg-accent hover:bg-accent/90 rounded-md transition-colors">
            <ExternalLink size={14} /> 打开系统设置
          </button>
        </div>
      )}
    </div>
  );
}

// 取值可枚举的已知变量 → 下拉选项(当前值不在列表时并入,防止自定义值被吞)。
// 布尔类 CLI 惯例 0/1;ENABLE_TOOL_SEARCH 官方用 true/false;effort 档位与 ChatInput
// 的 EFFORT_LEVELS 对齐。不在表里的(如 ANTHROPIC_MODEL 自由模型 id)仍是文本框。
const ENV_VALUE_OPTIONS = {
  CLAUDE_CODE_EFFORT_LEVEL: ['low', 'medium', 'high', 'xhigh', 'max'],
  CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: ['1', '0'],
  DISABLE_AUTOUPDATER: ['1', '0'],
  DISABLE_TELEMETRY: ['1', '0'],
  DISABLE_ERROR_REPORTING: ['1', '0'],
  DISABLE_NON_ESSENTIAL_MODEL_CALLS: ['1', '0'],
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: ['1', '0'],
  ENABLE_TOOL_SEARCH: ['true', 'false'],
};

// 环境变量行内编辑:每项可改值/删除,底部可新增。改完(失焦/回车/选下拉/删除/新增)即把
// 整个 env 对象 PUT 回 settings.json(浅合并整体替换 env,删除项自然消失)。父组件
// 保存后回传新 settings → env 身份变化 → 重置草稿。敏感值默认密文,点眼睛看明文再改。
function EnvEditor({ env, onEnvPatch, saving }) {
  const isSecret = (k) => /KEY|TOKEN|SECRET|PASSWORD|PWD|CREDENTIAL/i.test(k);
  const [draft, setDraft] = useState(env);
  const [revealed, setRevealed] = useState({});
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => { setDraft(env); }, [env]);

  // 全部单键补丁(/api/settings-env 现读-逐键改):不整包发快照 env,面板开着期间
  // provider 切换等写入的其它 env 键不会被顶掉。
  const saveValue = (k) => { if (draft[k] !== env[k]) { setErr(''); onEnvPatch?.({ set: { [k]: draft[k] } }); } };
  const removeKey = async (k) => {
    if (!(await confirmDialog(`删除环境变量 ${k}?`, { danger: true }))) return;
    setErr(''); onEnvPatch?.({ del: [k] });
  };
  const addKey = () => {
    const k = newKey.trim();
    if (!k) return;
    if (k in env) { setErr(`${k} 已存在`); return; }
    setErr(''); onEnvPatch?.({ set: { [k]: newVal } }); setNewKey(''); setNewVal('');
  };

  return (
    <div className="border-t border-canvas-deep/35">
      {Object.keys(draft).length === 0 && (
        <div className="px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">暂无环境变量,可在下方新增。</div>
      )}
      <div className="divide-y divide-canvas-deep/60">
        {Object.keys(draft).map((k) => (
          <div key={k} className="px-3 py-2 flex items-center gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink-soft shrink-0 max-w-[42%] break-all">{k}</span>
            {ENV_VALUE_OPTIONS[k] ? (() => {
              const envSelect = buildEnvSelectOptions(ENV_VALUE_OPTIONS[k], draft[k]);
              return (
                <UiSelect
                  size="sm"
                  aria-label={`环境变量 ${k}`}
                  value={envSelect.value}
                  onChange={(v) => { setDraft((d) => ({ ...d, [k]: v })); setErr(''); onEnvPatch?.({ set: { [k]: v } }); }}
                  disabled={saving}
                  options={envSelect.options}
                  className="flex-1 min-w-0 font-mono"
                />
              );
            })() : (
            <input
              type={isSecret(k) && !revealed[k] ? 'password' : 'text'}
              value={draft[k] ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
              onBlur={() => saveValue(k)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) e.currentTarget.blur(); }}
              disabled={saving}
              className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
            )}
            {isSecret(k) && (
              <button onClick={() => setRevealed((r) => ({ ...r, [k]: !r[k] }))}
                className="text-ink-faint hover:text-ink shrink-0" title={revealed[k] ? '隐藏' : '显示'}>
                {revealed[k] ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            )}
            <button onClick={() => removeKey(k)} disabled={saving}
              className="text-ink-faint hover:text-error shrink-0" title="删除">
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="px-3 py-2 flex items-center gap-2 border-t border-canvas-deep/35">
        <input value={newKey} onChange={(e) => setNewKey(e.target.value.toUpperCase())}
          placeholder="新变量名" disabled={saving}
          className="w-[42%] text-[length:var(--fs-ui)] leading-[1.2] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
        <input value={newVal} onChange={(e) => setNewVal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) addKey(); }}
          placeholder="值" disabled={saving}
          className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[1.2] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
        <button onClick={addKey} disabled={saving || !newKey.trim()}
          className="text-accent hover:text-accent/80 disabled:opacity-40 shrink-0" title="新增">
          <Plus size={14} />
        </button>
      </div>
      {err && <div className="px-3 pb-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
    </div>
  );
}


// 会话常驻进程(#26):回合结束后 CLI 进程保活,同会话下一条消息直接复用 —— 免掉每回合
// 冷启动(claude 二进制 + 配置 + 全部 MCP server,实测约 5 秒)。模型/思考强度/provider
// 等任何配置变化都会自动重开新进程,行为与关闭时一致。
// r151k:空闲回收时长可设置(keepAliveIdle,服务端 prefs;默认 1h,'never' = 不自动回收)。
const KEEP_ALIVE_IDLE_OPTIONS = [
  ['15m', '15 分钟'], ['30m', '30 分钟'], ['1h', '1 小时'], ['2h', '2 小时'], ['4h', '4 小时'], ['never', '不回收'],
];
const keepAliveIdleLabel = (v) => KEEP_ALIVE_IDLE_OPTIONS.find(([k]) => k === v)?.[1] || '1 小时';
function PersistentChatToggle() {
  const idleSelectId = useId();
  const on = useStore((s) => s.persistentChat);
  const setOn = useStore((s) => s.setPersistentChat);
  const [idle, setIdle] = useState(null); // null = 还没取到;取到前下拉显示默认
  const [savingIdle, setSavingIdle] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    fetch('/api/prefs/keep-alive-idle')
      .then((r) => r.json())
      .then((b) => { if (alive && b && b.ok && typeof b.value === 'string') setIdle(b.value); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const changeIdle = async (value) => {
    if (savingIdle || value === (idle || '1h')) return;
    setErr(''); setSavingIdle(true);
    try {
      const r = await fetch('/api/prefs/keep-alive-idle', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      setIdle(body.value);
    } catch (e2) {
      setErr(e2?.message || '保存失败，请重试');
    } finally { setSavingIdle(false); }
  };
  const shownIdle = idle || '1h';
  return (
    <div className="settings-group-card space-y-2">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">会话常驻进程<EffectBadge level="immediate" /></div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">回合后复用 CLI 进程，免去每轮冷启动。</div>
        </div>
        <button onClick={() => setOn(!on)}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={on ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={idleSelectId} className="text-[length:var(--fs-meta)] leading-[1.2] text-ink font-body shrink-0 cursor-pointer">空闲回收</label>
        <UiSelect
          id={idleSelectId}
          data-testid="keep-alive-idle-select"
          aria-label="空闲回收"
          size="sm"
          value={shownIdle}
          onChange={changeIdle}
          disabled={savingIdle}
          options={KEEP_ALIVE_IDLE_OPTIONS.map(([value, label]) => ({ value, label }))}
          className="bg-canvas"
        />
        <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body min-w-0">
          {shownIdle === 'never' ? '不回收将持续占内存。' : `空闲超 ${keepAliveIdleLabel(shownIdle)} 自动回收。`}
        </span>
      </div>
      {err && <div className="text-[length:var(--fs-meta)] leading-[1.2] text-error font-body">{err}</div>}
    </div>
  );
}

// r151s:静默超时(stallTimeout,服务端 prefs;默认 5m)。起过子代理或续跑的回合,上游超过设定时长没有任何输出时,服务端到点
// 结束本回合;'never' = 到点(5 分钟)只发一条提示、不结束回合。交互同「空闲回收」:取到值前显示默认,保存中禁用,
// 失败显示错误、下拉保持原值(受控 select 的 value 没被改)。
const STALL_TIMEOUT_OPTIONS = [['5m', '5 分钟'], ['10m', '10 分钟'], ['20m', '20 分钟'], ['never', '只提示，不结束']];
function StallTimeoutSelect() {
  const stallSelectId = useId();
  const [value, setValue] = useState(null); // null = 还没取到;取到前下拉显示默认
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    fetch('/api/prefs/stall-timeout')
      .then((r) => r.json())
      .then((b) => { if (alive && b && b.ok && typeof b.value === 'string') setValue(b.value); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const shown = value || '5m';
  const change = async (next) => {
    if (saving || next === shown) return;
    setErr(''); setSaving(true);
    try {
      const r = await fetch('/api/prefs/stall-timeout', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: next }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      setValue(body.value);
    } catch (e2) {
      setErr(e2?.message || '保存失败，请重试');
    } finally { setSaving(false); }
  };
  return (
    <div className="settings-group-card space-y-1.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5"><label htmlFor={stallSelectId} className="cursor-pointer">静默超时</label><EffectBadge level="immediate" /></div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">上游长时间无输出时结束回合或仅提示。</div>
        </div>
        <UiSelect
          id={stallSelectId}
          data-testid="stall-timeout-select"
          aria-label="静默超时"
          size="sm"
          value={shown}
          onChange={change}
          disabled={saving}
          options={STALL_TIMEOUT_OPTIONS.map(([v, label]) => ({ value: v, label }))}
          className="shrink-0 bg-canvas"
        />
      </div>
      {err && <div className="text-[length:var(--fs-meta)] leading-[1.2] text-error font-body">{err}</div>}
    </div>
  );
}

// 花费上限(SDK maxBudgetUsd,单位美元)。>0 时随每次发送传给 CLI:进程累计花费达到
// 上限即停止本轮并提示。开启会话常驻时按同一常驻进程的多个回合累计;进程重开后重新计。
// 置空 = 不限制(默认)。
// r11-⑫:称呼——存服务端 prefs.json(displayName,≤20 字符可空,多端共享+WS 广播)。
// Home 问候显示「{时段词}，{称呼}」;皮肤 home.greeting 模板经 {name} 占位符引用。
// r26-D12:称呼按码点截断 —— UTF-16 的 slice 会把 emoji 代理对从中间劈开(孤代理)。
// 与服务端 prefs.js 的 `[...displayName.trim()].slice(0, 20).join('')` 同口径(等长)。
// 注:PLAN C-D12 原定辅助放 client utils 共用;本包文件白名单只含本文件,故就地
// 模块级定义,需要跨文件复用时再提取(交付报告已注明)。
function truncateByCodePoints(s, n) {
  return [...String(s)].slice(0, n).join('');
}

function DisplayNameInput() {
  const val = useStore((s) => s.displayName);
  const putDisplayName = useStore((s) => s.putDisplayName);
  const [draft, setDraft] = useState(val || '');
  useEffect(() => { setDraft(val || ''); }, [val]);
  // 提交比较同样按码点口径,避免 emoji 称呼每次 blur 都误判「有变化」多发一次 PUT。
  const commit = () => { if (truncateByCodePoints(draft.trim(), 20) !== (val || '')) putDisplayName(draft); };
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body font-medium">称呼</div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">首页问候显示的名称（最多 20 字）。</div>
      </div>
      <input
        type="text" maxLength={20} placeholder="未设置"
        value={draft}
        onChange={(e) => setDraft(truncateByCodePoints(e.target.value, 20))}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) e.currentTarget.blur(); }}
        className="w-36 shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
    </div>
  );
}

function MaxBudgetInput() {
  const val = useStore((s) => s.maxBudgetUsd);
  const setVal = useStore((s) => s.setMaxBudgetUsd);
  const [draft, setDraft] = useState(val != null ? String(val) : '');
  useEffect(() => { setDraft(val != null ? String(val) : ''); }, [val]);
  const commit = () => setVal(draft.trim());
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">对话花费上限<EffectBadge level="immediate" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">累计达上限时停止进程（留空不限）。</div>
      </div>
      <div className="shrink-0 flex items-center gap-1">
        <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-mono">$</span>
        <input
          type="number" min="0" step="0.5" placeholder="不限"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          className="w-20 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
      </div>
    </div>
  );
}

function WorktreeVisibilityToggle() {
  // r352 M10: 4 项 100% 真实生效的独立分支（Git Worktree）策略偏好
  const [defaultMode, setDefaultModeState] = useState(() => getWorktreeDefaultMode());
  const [prefixDraft, setPrefixDraft] = useState(() => getWorktreeNamePrefix());
  const [prefixSaved, setPrefixSaved] = useState(() => getWorktreeNamePrefix());
  const [prefixError, setPrefixError] = useState('');
  const [autoArchive, setAutoArchiveState] = useState(() => getWorktreeAutoArchive());
  const [showWorktrees, setShowWorktreesState] = useState(() => getShowWorktreeProjects());

  useEffect(() => {
    const sync = () => {
      setDefaultModeState(getWorktreeDefaultMode());
      const latestPrefix = getWorktreeNamePrefix();
      setPrefixSaved(latestPrefix);
      setPrefixDraft(latestPrefix);
      setPrefixError('');
      setAutoArchiveState(getWorktreeAutoArchive());
      setShowWorktreesState(getShowWorktreeProjects());
    };
    window.addEventListener(WT_PREFS_EVENT, sync);
    window.addEventListener(WT_VISIBILITY_EVENT, sync);
    return () => {
      window.removeEventListener(WT_PREFS_EVENT, sync);
      window.removeEventListener(WT_VISIBILITY_EVENT, sync);
    };
  }, []);

  const pickDefaultMode = (mode) => {
    setDefaultModeState(setWorktreeDefaultMode(mode));
  };

  const handlePrefixChange = (e) => {
    const val = e.target.value;
    setPrefixDraft(val);
    const checked = validateWorktreePrefix(val);
    setPrefixError(checked.ok ? '' : checked.error);
  };

  const commitPrefix = () => {
    const res = setWorktreeNamePrefix(prefixDraft);
    if (!res.ok) {
      setPrefixError(res.error);
      return;
    }
    setPrefixError('');
    setPrefixSaved(res.value);
    setPrefixDraft(res.value);
  };

  const toggleAutoArchive = () => {
    setAutoArchiveState(setWorktreeAutoArchive(!autoArchive));
  };

  const toggleShowWorktrees = () => {
    setShowWorktreesState(setShowWorktreeProjects(!showWorktrees));
  };

  const jumpToHooks = () => {
    const target = document.getElementById('set-hooks');
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const samplePrefix = prefixSaved
    ? `${prefixSaved}${/[-_]$/.test(prefixSaved) ? '' : '-'}20260401-120000-a1b2`
    : '';

  return (
    <div data-testid="settings-worktree-strategy-card" className="settings-group-card space-y-3.5">
      <div className="flex items-center gap-2">
        <GitBranch size={16} className="text-accent shrink-0" />
        <div className="text-[length:var(--fs-title)] leading-snug text-ink font-body font-medium">独立分支（Git Worktree）策略</div>
      </div>

      {/* 1. 新建默认模式 */}
      <div className="cgui-set-row flex items-center justify-between gap-3 pt-1">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">新建会话默认模式</div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">非 Git 目录或已是隔离工作树时自动回退本地直改。</div>
        </div>
        <div className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-canvas-deep bg-canvas p-0.5">
          <button
            type="button"
            data-testid="settings-wt-mode-local"
            aria-pressed={defaultMode === 'local'}
            onClick={() => pickDefaultMode('local')}
            className={`px-2.5 py-1 rounded-md text-[length:var(--fs-meta)] leading-[1.2] font-body transition-colors ${
              defaultMode === 'local' ? 'bg-accent text-on-accent font-medium' : 'text-ink-muted hover:text-ink'
            }`}
          >
            本地直改
          </button>
          <button
            type="button"
            data-testid="settings-wt-mode-worktree"
            aria-pressed={defaultMode === 'worktree'}
            onClick={() => pickDefaultMode('worktree')}
            className={`px-2.5 py-1 rounded-md text-[length:var(--fs-meta)] leading-[1.2] font-body transition-colors ${
              defaultMode === 'worktree' ? 'bg-accent text-on-accent font-medium' : 'text-ink-muted hover:text-ink'
            }`}
          >
            独立分支
          </button>
        </div>
      </div>

      {/* 2. 自动分支前缀 */}
      <div className="cgui-set-row border-t border-canvas-deep/50 pt-3 space-y-1.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">自动分支前缀</div>
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">一键新建未手填名称时自动拼接（末尾无连字符自动补 -）。</div>
          </div>
          <input
            type="text"
            data-testid="settings-wt-prefix-input"
            value={prefixDraft}
            onChange={handlePrefixChange}
            onBlur={commitPrefix}
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                commitPrefix();
                e.currentTarget.blur();
              }
            }}
            maxLength={32}
            placeholder="如 feat（不含 /）"
            aria-label="自动分支前缀"
            aria-invalid={Boolean(prefixError)}
            className={`w-48 shrink-0 text-[length:var(--fs-meta)] leading-[1.2] font-mono bg-canvas-base border rounded px-2.5 py-1 text-ink focus:outline-none ${
              prefixError ? 'border-[var(--cg-err-border)] focus:border-[var(--cg-err-border)]' : 'border-canvas-deep focus:border-accent'
            }`}
          />
        </div>
        {prefixError ? (
          <div role="alert" data-testid="settings-wt-prefix-error" className="text-[length:var(--fs-meta)] leading-[1.2] text-[var(--cg-err-ink)] font-body">
            {prefixError}
          </div>
        ) : samplePrefix ? (
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-mono">
            示例：{samplePrefix}
          </div>
        ) : null}
      </div>

      {/* 3. 清理后自动归档会话 */}
      <div className="cgui-set-row border-t border-canvas-deep/50 pt-3 flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">清理后自动归档会话</div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">在独立分支收尾弹层清理工作树后自动归档对应会话。</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoArchive}
          aria-label="清理后自动归档会话"
          data-testid="settings-wt-auto-archive-toggle"
          onClick={toggleAutoArchive}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${autoArchive ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={autoArchive ? '已开启' : '已关闭'}
        >
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${autoArchive ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>

      {/* 4. 在工作区列表显示隔离工作树目录 */}
      <div className="cgui-set-row border-t border-canvas-deep/50 pt-3 flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">在工作区列表显示隔离工作树目录</div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">与侧栏视图菜单同步；也可随时从工作区 ⋯ 菜单管理隔离分支。</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={showWorktrees}
          aria-label="在工作区列表显示隔离工作树目录"
          data-testid="settings-wt-show-projects-toggle"
          onClick={toggleShowWorktrees}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${showWorktrees ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={showWorktrees ? '已开启' : '已关闭'}
        >
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${showWorktrees ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>

      {/* 底部轻引导：平滑定位同页 Hooks 配置 */}
      <div className="border-t border-canvas-deep/50 pt-2.5 flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="settings-wt-jump-hooks"
          onClick={jumpToHooks}
          className="text-[length:var(--fs-meta)] leading-[1.2] text-accent hover:underline font-body"
        >
          需要工作树初始化脚本？点击定位上方 Hooks 配置
        </button>
      </div>
    </div>
  );
}

// r11-②:启动恢复行为。默认启动进 Home(不自动恢复上次会话);打开此项恢复旧行为
// (刷新/重启回到上次打开的会话)。仅影响启动时的读取,运行期会话选择照常持久。
function RestoreLastSessionToggle() {
  const [on, setOn] = useState(() => { try { return localStorage.getItem('cgui-restore-last-session') === '1'; } catch { return false; } });
  const toggle = () => {
    const v = !on;
    setOn(v);
    try { localStorage.setItem('cgui-restore-last-session', v ? '1' : '0'); } catch {}
  };
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">启动时恢复上次会话</div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">关闭时启动进入首页，开启后回到上次会话。</div>
      </div>
      <button onClick={toggle}
        className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
        title={on ? '已开启' : '已关闭'}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
    </div>
  );
}

// r361a: AI 运行中发送消息默认方式（排队 queue / 并入 steer，默认 queue）。
// 经 /api/prefs/busy-send-mode 持久保存并 WS 多端同步；位于 SessionTab RestrictedWriteFieldset 内，公网受限自动禁用。
function BusySendModeSection() {
  const busySendMode = useStore((s) => s.busySendMode || 'queue');
  const setBusySendMode = useStore((s) => s.setBusySendMode);
  const hydrateBusySendMode = useStore((s) => s.hydrateBusySendMode);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    void hydrateBusySendMode?.();
  }, [hydrateBusySendMode]);

  const handleSelect = async (next) => {
    if (saving || next === busySendMode) return;
    setErr('');
    setSaving(true);
    try {
      const res = await setBusySendMode?.(next);
      if (!res?.ok) {
        setErr(res?.error || '保存失败，请重试');
      }
    } finally {
      setSaving(false);
    }
  };

  const desc = busySendMode === 'steer'
    ? '当前默认「并入」：AI 运行中按 Enter 立即并入当前回合，按 Cmd/Ctrl + Enter 临时加入排队。'
    : '当前默认「排队」：AI 运行中按 Enter 加入排队等待本轮结束，按 Cmd/Ctrl + Enter 临时并入当前回合。';

  return (
    <div className="settings-group-card space-y-1.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">
            AI 运行中发送消息默认方式
            <span
              className="inline-flex items-center px-1.5 py-0.5 rounded bg-canvas-warm border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body shrink-0"
              title="切换后立即生效，对当前与后续运行中回合均有效"
            >
              立即生效
            </span>
          </div>
          <div className="text-[length:var(--fs-meta)] leading-[1.35] text-ink-faint font-body mt-0.5">
            {desc}
          </div>
        </div>
        <div className="shrink-0 flex items-center gap-1" role="group" aria-label="AI 运行中发送消息默认方式">
          {[
            ['queue', '排队', 'busy-send-mode-queue'],
            ['steer', '并入', 'busy-send-mode-steer'],
          ].map(([v, label, testid]) => {
            const active = busySendMode === v;
            return (
              <button
                key={v}
                type="button"
                data-testid={testid}
                aria-pressed={active ? 'true' : 'false'}
                disabled={saving}
                onClick={() => handleSelect(v)}
                className={`px-2.5 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                  active
                    ? 'bg-accent text-on-accent font-medium'
                    : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      {err && <div className="text-[length:var(--fs-meta)] leading-[1.2] text-error font-body">{err}</div>}
    </div>
  );
}

const INPUT_PREDICT_TONE_OPTIONS = [
  { value: 'natural', label: '活人自然（适度 Emoji）' },
  { value: 'concise', label: '简洁克制（无 Emoji）' },
];

const INPUT_PREDICT_CHANNEL_LABELS = {
  proxy: '本地代理旁路',
  direct: '直连 HTTPS 旁路',
  native: '官方订阅原生',
  unavailable: '当前通道暂不支持旁路',
};

// 输入预测(SDK promptSuggestions) + r372 轻量异步旁路增强:
// 主开关三态 'auto' | true | false（第三方 'auto' 严格零请求防隐式扣费）；
// 增强配置经 /api/prefs/input-predict 持久化并经 WS input-predict-prefs 实时同步，
// 显式订阅 remoteAuth 在鉴权未解析与公网受限态执行双重 Fail-Closed 禁用且零模型明细外露。
function PromptSuggestionsToggle() {
  const val = useStore((s) => s.promptSuggestions); // 'auto' | true | false
  const setVal = useStore((s) => s.setPromptSuggestions);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = remoteAuth?.resolved !== true || remoteAuth?.isLocal !== true;

  const toneSelectId = useId();
  const modelInputId = useId();
  const [enhanced, setEnhanced] = useState(true);
  const [tone, setTone] = useState('natural');
  const [model, setModel] = useState('');
  const [modelDraft, setModelDraft] = useState('');
  const [runtime, setRuntime] = useState({ channel: 'native', effectiveModel: '', circuitOpen: false });
  const [err, setErr] = useState('');
  const saveQueueRef = useRef(Promise.resolve());
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const applyServerSnapshot = (d, restrictedNow) => {
    if (!d || typeof d !== 'object') return;
    if (typeof d.enhanced === 'boolean') setEnhanced(d.enhanced);
    if (d.tone === 'natural' || d.tone === 'concise') setTone(d.tone);
    const nextModel = restrictedNow ? '' : (typeof d.model === 'string' ? d.model : '');
    setModel(nextModel);
    setModelDraft(nextModel);
    if (d.runtime && typeof d.runtime === 'object') {
      setRuntime({
        channel: typeof d.runtime.channel === 'string' ? d.runtime.channel : 'unavailable',
        effectiveModel: restrictedNow ? '' : (typeof d.runtime.effectiveModel === 'string' ? d.runtime.effectiveModel : ''),
        circuitOpen: d.runtime.circuitOpen === true,
      });
    }
  };

  useEffect(() => {
    if (remoteAuth?.resolved !== true) {
      setModel('');
      setModelDraft('');
      setRuntime((prev) => ({ ...prev, effectiveModel: '' }));
      return undefined;
    }
    let cancelled = false;
    const restrictedNow = remoteAuth.isLocal !== true;
    const load = async () => {
      try {
        const res = await fetch('/api/prefs/input-predict', { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled) applyServerSnapshot(data, restrictedNow);
      } catch { /* 静默容错 */ }
    };
    void load();
    const onProviderChange = () => { void load(); };
    window.addEventListener('cgui:provider-change', onProviderChange);
    return () => {
      cancelled = true;
      window.removeEventListener('cgui:provider-change', onProviderChange);
    };
  }, [remoteAuth?.resolved, remoteAuth?.isLocal, remoteAuth?.accessProfile]);

  useEffect(() => {
    const onWsPrefs = (ev) => {
      const d = ev?.detail;
      if (!d || typeof d !== 'object') return;
      if (typeof d.enhanced === 'boolean') setEnhanced(d.enhanced);
      if (d.tone === 'natural' || d.tone === 'concise') setTone(d.tone);
      if (!isRestricted && typeof d.model === 'string') {
        setModel(d.model);
        setModelDraft(d.model);
      } else if (isRestricted) {
        setModel('');
        setModelDraft('');
      }
    };
    window.addEventListener('cgui:input-predict-prefs', onWsPrefs);
    return () => window.removeEventListener('cgui:input-predict-prefs', onWsPrefs);
  }, [isRestricted]);

  const savePatch = (patch) => {
    if (isRestricted) return;
    setErr('');
    const seq = ++saveSeqRef.current;
    // 串行保存队列：避免模型输入框 onBlur 保存时阻塞或吞掉用户紧接着点击增强开关/风格下拉的操作
    const run = saveQueueRef.current.then(async () => {
      try {
        const res = await fetch('/api/prefs/input-predict', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        const data = await res.json().catch(() => ({}));
        if (!mountedRef.current) return;
        if (!res.ok) {
          setErr(data?.error || `保存失败 (HTTP ${res.status})`);
          return;
        }
        if (seq === saveSeqRef.current) {
          applyServerSnapshot(data, false);
        }
      } catch {
        if (mountedRef.current) setErr('保存失败，请重试');
      }
    });
    saveQueueRef.current = run.catch(() => {});
  };

  const commitModel = () => {
    if (isRestricted) return;
    const trimmed = modelDraft.trim();
    if (trimmed === model) {
      if (modelDraft !== trimmed) setModelDraft(trimmed);
      return;
    }
    setModelDraft(trimmed);
    savePatch({ model: trimmed });
  };

  const channelLabel = INPUT_PREDICT_CHANNEL_LABELS[runtime.channel] || INPUT_PREDICT_CHANNEL_LABELS.unavailable;

  return (
    <div className="settings-group-card space-y-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">输入预测<EffectBadge level="immediate" /></div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">回合后预测下一步输入（「自动」仅官方开启）。</div>
        </div>
        <div className="shrink-0 flex items-center gap-1">
          {[['auto', '自动'], [true, '开'], [false, '关']].map(([v, label]) => (
            <button key={String(v)} type="button" onClick={() => setVal(v)}
              className={`px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body transition-colors ${val === v ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="pt-2.5 border-t border-canvas-deep/50 space-y-2.5">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">输入预测增强</div>
            <div className="text-[length:var(--fs-meta)] leading-[1.3] text-ink-faint font-body">
              使用轻量模型异步生成贴合对话口吻的下一步输入建议，不拖慢主回合收尾。
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="输入预测增强"
            aria-checked={enhanced ? 'true' : 'false'}
            disabled={isRestricted}
            onClick={() => {
              const nextEnhanced = !enhanced;
              setEnhanced(nextEnhanced);
              savePatch({ enhanced: nextEnhanced });
            }}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              enhanced ? 'bg-accent border-accent' : 'bg-canvas-warm border-canvas-deep'
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full bg-canvas shadow-sm transition-transform ${
                enhanced ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label htmlFor={toneSelectId} className="block text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body">
              建议风格
            </label>
            <UiSelect
              id={toneSelectId}
              ariaLabel="输入预测建议风格"
              value={tone}
              options={INPUT_PREDICT_TONE_OPTIONS}
              disabled={isRestricted}
              onChange={(nextTone) => {
                if (nextTone !== tone) {
                  setTone(nextTone);
                  savePatch({ tone: nextTone });
                }
              }}
              size="sm"
              className="w-full"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor={modelInputId} className="block text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body">
              轻量模型（留空自动跟随）
            </label>
            <input
              id={modelInputId}
              type="text"
              data-testid="input-predict-model-input"
              value={isRestricted ? '' : modelDraft}
              disabled={isRestricted}
              readOnly={isRestricted}
              placeholder="留空自动选择轻量模型"
              onChange={(e) => setModelDraft(e.target.value)}
              onBlur={commitModel}
              onKeyDown={(e) => {
                if (isImeReactKeydown(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitModel();
                }
              }}
              className="w-full px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[1.2] text-ink font-mono placeholder:text-ink-faint focus:outline-none focus:border-accent disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--fs-meta)] leading-[1.3] text-ink-faint font-body">
          <span>通道：{channelLabel}</span>
          {!isRestricted && runtime.effectiveModel && (
            <span>当前模型：<span className="font-mono text-ink-muted">{runtime.effectiveModel}</span></span>
          )}
          {runtime.circuitOpen && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded border cg-tone-warn">
              上游异常已暂时熔断，稍后自动试探或更换模型即可复位
            </span>
          )}
        </div>

        {err && (
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-error font-body">{err}</div>
        )}
      </div>
    </div>
  );
}

// ── 生成式界面(genui,r64)──────────────────────────────────────────────
// 这一块里是**两件独立的事**,各有各的真相来源,互不代表、互不纠正(INTERFACE §4):
//   ① 渲染开关 —— 真相在浏览器 localStorage,只管本设备渲不渲染围栏,即时生效;
//   ② 技能装/卸 —— 真相在磁盘(~/.claude/skills),决定模型学不学这套语法,仅新会话生效。
// 所以「开关开着但技能已归档」不是错误、不弹警告、不自动纠正对方;两者都不做对账。
const GENUI_SKILL_ID = 'cgui-ui';
const GENUI_SKILL_STATE_LABEL = { installed: '已安装', archived: '已归档', missing: '未安装' };
// 三态各配一个动作,同一时刻只有一个按钮。归档/恢复直接打既有的技能端点 ——
// 与 Skill 面板同一个真相来源,用户在哪边操作另一边都跟着变,不需要同步逻辑。
const GENUI_SKILL_ACTION = {
  missing: { label: '安装', url: `/api/skills/builtin/${GENUI_SKILL_ID}/install` },
  installed: { label: '归档', url: '/api/skills/archive', body: { id: GENUI_SKILL_ID } },
  archived: { label: '恢复', url: '/api/skills/restore', body: { id: GENUI_SKILL_ID } },
};

function GenuiSection() {
  const on = useStore((s) => s.genuiRender);
  const setOn = useStore((s) => s.setGenuiRender);
  const [skillState, setSkillState] = useState(null); // null=还没读到;之后恒为三态之一
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  // 现读服务端(它直接看磁盘,不走缓存)。面板每次打开都是一次新挂载,所以这一发
  // fetch 就是「每次打开设置现读真实状态」;用户在别处手动删掉/装上都能看见。
  const reload = async () => {
    try {
      const r = await fetch(`/api/skills/builtin/${GENUI_SKILL_ID}`);
      const d = await r.json();
      setSkillState(GENUI_SKILL_STATE_LABEL[d.state] ? d.state : 'missing');
    } catch { setSkillState('missing'); }
  };
  useEffect(() => { reload(); }, []);

  const act = GENUI_SKILL_ACTION[skillState] || null;
  const runAct = async () => {
    if (!act || busy) return;
    setBusy(true); setErr(null);
    try {
      const r = await fetch(act.url, {
        method: 'POST',
        ...(act.body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(act.body) } : {}),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setErr(d.error || `操作失败 (HTTP ${r.status})`);
    } catch (e) { setErr(`操作失败：${e.message}`); }
    // 成功失败都重读磁盘:失败时状态必须保持真实的那一个(不能显示成功),
    // 成功时也不拿本地猜的值顶替(比如"已存在不覆盖"回的是原状态)。
    await reload();
    setBusy(false);
  };

  return (
    <div data-testid="genui-settings-section" className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">生成式界面渲染<EffectBadge level="immediate" /></div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
            将 <span className="font-mono">cgui-ui</span> 围栏渲染为交互组件。
          </div>
        </div>
        {/* role=switch 而不是 input[type=checkbox]:面板的 Esc 关闭逻辑把焦点落在 INPUT 上的
            那一击当作"取消本次编辑"截住,拨完开关就按不动 Esc 了。button 无此问题。 */}
        <button data-testid="genui-render-toggle" role="switch" aria-checked={on} onClick={() => setOn(!on)}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={on ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>

      <div className="px-3 py-2.5">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">界面输出技能<EffectBadge level="session" /></div>
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
              可选安装完整组件规范以提升输出准确度。
            </div>
            <div data-testid="genui-skill-scope-note" className="mt-0.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body">
              写入 <span className="font-mono">~/.claude/skills</span>，仅对新会话生效。
            </div>
          </div>
          <div className="shrink-0 flex items-center gap-2">
            <span data-testid="genui-skill-state" className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body">
              {skillState ? GENUI_SKILL_STATE_LABEL[skillState] : '读取中…'}
            </span>
            {act && (
              <button data-testid="genui-skill-action" onClick={runAct} disabled={busy}
                className="px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body border border-canvas-deep bg-canvas-warm text-ink-muted hover:text-ink disabled:opacity-50 transition-colors">
                {act.label}
              </button>
            )}
          </div>
        </div>
        {err && <div className="mt-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
      </div>
    </div>
  );
}

// r89 静态系统提示快照(CLI 的 CLAUDE_CODE_CARVED_SLATE + --system-prompt-snapshot on)。
// 状态存服务端(prefs.json 的 promptCache),因为真正写入 settings.json 的时机在 provider
// 切换,那是服务端行为,localStorage 够不着。PUT 后服务端立刻按当前 provider 类别把
// 两个 env 键写入/移除,再由 settings.json mtime 让常驻进程在下一条消息重开。
// r100:settings.json 里三个键的实际取值(缺键 = 未设置)。偏好说的是"应该是什么",
// 这里说的是"现在是什么" —— 升级前就切好第三方的用户,升级后没再切过 provider,
// 这三项就一直是"未设置",命中率上不去且没有任何提示。
const PROMPT_CACHE_KEY_ROWS = [
  ['carvedSlate', 'CLAUDE_CODE_CARVED_SLATE', '1'],
  ['toolSearch', 'ENABLE_TOOL_SEARCH', 'false'],
  ['mcpNonblocking', 'MCP_CONNECTION_NONBLOCKING', 'false'],
];
// 实际值与偏好是否一致:开启时三键必须都是目标值;关闭时快照键必须不存在。
function promptCacheMatches(state) {
  const a = state?.actual;
  if (!a) return true;
  if (state.on) return PROMPT_CACHE_KEY_ROWS.every(([f, , want]) => a[f] === want);
  return a.carvedSlate == null;
}

function PromptCacheSnapshotToggle() {
  const [state, setState] = useState(null); // { mode, on, thirdParty, actual:{...}, cliSnapshotSupported }
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    fetch('/api/prompt-cache').then((r) => r.json()).then(setState).catch(() => {});
  }, []);
  const pick = async (mode) => {
    setBusy(true);
    try {
      const r = await fetch('/api/prompt-cache', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
      });
      const j = await r.json();
      if (j && !j.error) setState(j);
    } catch {} finally { setBusy(false); }
  };
  const val = state?.mode || 'auto';
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">缓存优化<EffectBadge level="session" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
          稳定系统提示与工具前缀，提升第三方缓存命中率（「自动」仅第三方开启）。
          {state ? ` 当前：${state.on ? '已开启' : '未开启'}` : ''}
          {state && state.cliSnapshotSupported === false && (
            <span className="text-amber-700">（当前 CLI 不支持系统提示快照，仅关闭 ToolSearch 与非阻塞 MCP）。</span>
          )}
        </div>
        {state?.actual && (
          <div data-testid="prompt-cache-actual" className="mt-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
            当前 ~/.claude/settings.json 实际状态:
            {PROMPT_CACHE_KEY_ROWS.map(([field, key], i) => (
              <span key={key}>
                {i > 0 ? '、' : ''}{key}=
                <span className={state.actual[field] == null ? 'text-ink-muted' : 'text-ink'}>
                  {state.actual[field] == null ? '未设置' : String(state.actual[field])}
                </span>
              </span>
            ))}
            ;CLI 系统提示快照支持:{state.cliSnapshotSupported ? '是' : '否'}。
            {!promptCacheMatches(state) && (
              <span className="text-amber-700">　实际状态与上述设置不一致,当前未生效。重新选择一次 provider 或重启应用即可应用。</span>
            )}
          </div>
        )}
      </div>
      <div className="shrink-0 flex items-center gap-1">
        {[['auto', '自动'], ['on', '开'], ['off', '关']].map(([v, label]) => (
          <button key={v} onClick={() => pick(v)} disabled={busy || val === v}
            className={`px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] rounded-md font-body transition-colors disabled:opacity-50 ${val === v ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

// 自动压缩窗口(settings.json 的 autoCompactWindow,单位 token;官方配置项,CLI schema
// 范围 100000–1000000)。它是【窗口大小】不是触发线:CLI 拿到后自己扣掉输出与摘要预留
// (约 33K)才触发压缩。置空 = 恢复 CLI 默认(第三方 provider 由 GUI 按模型窗口联动)。
// 注:环境变量 CLAUDE_CODE_AUTO_COMPACT_WINDOW 若已设置会覆盖此项。
const AUTO_COMPACT_OPTIONS = [
  { value: '',        label: '默认(按模型自动)' },
  { value: '100000',  label: '100K token' },
  { value: '150000',  label: '150K token' },
  { value: '200000',  label: '200K token' },
  { value: '300000',  label: '300K token' },
  { value: '500000',  label: '500K token' },
  { value: '1000000', label: '1M token' },
];
function AutoCompactWindowSelect({ settings, onSave, saving }) {
  const compactSelectId = useId();
  const raw = settings?.autoCompactWindow;
  const current = (typeof raw === 'number' && Number.isFinite(raw)) ? String(raw) : '';
  // 当前值不在预设内(用户手改过 JSON)时并入,避免下拉把它吞掉。
  const opts = AUTO_COMPACT_OPTIONS.some((o) => o.value === current)
    ? AUTO_COMPACT_OPTIONS
    : [{ value: current, label: `${current} token(自定义)` }, ...AUTO_COMPACT_OPTIONS];
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5"><label htmlFor={compactSelectId} className="cursor-pointer">自动压缩窗口</label><EffectBadge level="immediate" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">上下文压缩上限，选「默认」按模型自动联动。</div>
      </div>
      <UiSelect
        id={compactSelectId}
        data-testid="auto-compact-window-select"
        aria-label="自动压缩窗口"
        size="sm"
        value={current}
        onChange={(v) => { onSave?.({ autoCompactWindow: v ? Number(v) : null }); }}
        disabled={saving}
        options={opts}
        className="shrink-0 font-mono bg-canvas-base"
      />
    </div>
  );
}

// 轻量快速模型(env.ANTHROPIC_SMALL_FAST_MODEL):CLI 用它跑非核心小任务 —— 生成会话
// 标题、后台压缩摘要等。默认与主模型同族的小号(如 haiku),设成更便宜/更快的模型可省钱提速,
// 不影响正式对话质量。置空 = 交回 CLI 默认。写法同 EnvEditor:整块替换 env,空值删除该键。
function SmallFastModelInput({ env, onEnvPatch, saving }) {
  const current = env?.ANTHROPIC_SMALL_FAST_MODEL || '';
  const [draft, setDraft] = useState(current);
  useEffect(() => { setDraft(current); }, [current]);
  const commit = () => {
    const v = draft.trim();
    if (v === current) return;
    // 单键补丁,不整包发快照 env(防顶掉面板打开后别处写入的 env 键)
    onEnvPatch?.(v ? { set: { ANTHROPIC_SMALL_FAST_MODEL: v } } : { del: ['ANTHROPIC_SMALL_FAST_MODEL'] });
  };
  return (
    <div className="settings-group-card flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">轻量快速模型<EffectBadge level="immediate" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">用于标题与压缩摘要等后台任务，留空用默认。</div>
      </div>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) e.currentTarget.blur(); }}
        disabled={saving}
        placeholder="默认"
        className="shrink-0 w-44 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
    </div>
  );
}

// 对话区背景设置(③):纯色 / 本地图片 / 本地视频,附遮罩不透明度滑杆。
// 状态存 store.chatBackground(localStorage 全局持久化);文件经 POST /api/backgrounds
// 上传到 ~/.claude-gui/backgrounds/,客户端只持有服务端生成的文件名。
export function ChatBackgroundCard({ isLocal } = {}) {
  const bg = useStore((s) => s.chatBackground);
  const setBg = useStore((s) => s.setChatBackground);
  const surfaceAlpha = useStore((s) => s.surfaceAlpha);
  const setSurfaceAlpha = useStore((s) => s.setSurfaceAlpha);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const effectiveIsLocal = typeof isLocal === 'boolean'
    ? isLocal
    : (remoteAuth?.resolved === true && remoteAuth?.isLocal === true);
  const isRemote = !effectiveIsLocal;

  const mask = Math.min(100, Math.max(0, Number(bg?.maskOpacity ?? 40)));

  // 换背景/恢复默认前删除服务端旧文件,避免孤儿文件堆积。
  const deleteFile = async (file) => {
    if (!file || isRemote) return;
    try { await fetch(`/api/backgrounds/${encodeURIComponent(file)}`, { method: 'DELETE' }); } catch {}
  };

  const pickFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = ''; // 允许重复选同一文件
    if (isRemote || !f) return;
    setErr('');
    if (f.size > 50 * 1024 * 1024) { setErr('文件超过 50MB 上限'); return; }
    setUploading(true);
    try {
      const res = await fetch('/api/backgrounds', {
        method: 'POST',
        headers: {
          'Content-Type': f.type || 'application/octet-stream',
          'X-Upload-Name': encodeURIComponent(f.name),
        },
        body: f,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `上传失败(HTTP ${res.status})`);
      const old = bg?.file;
      setBg({ kind: data.kind, file: data.file, color: bg?.color || '', maskOpacity: mask });
      await deleteFile(old);
    } catch (e2) {
      setErr(e2.message || '上传失败');
    } finally {
      setUploading(false);
    }
  };

  const setColor = (color) => {
    // 选择纯色即切换到纯色模式;本机且已有媒体文件时删除服务端旧文件，远端严禁删服务端文件。
    const old = bg?.file;
    setBg({ kind: 'color', color, file: '', maskOpacity: mask });
    if (old && !isRemote) deleteFile(old);
  };

  const reset = async () => {
    if (isRemote && bg?.file) return;
    if (!(await confirmDialog('恢复默认背景？已上传的背景文件将被删除。', { danger: true }))) return;
    const old = bg?.file;
    setBg(null);
    setErr('');
    if (old && !isRemote) await deleteFile(old);
  };

  const KIND_LABEL = { color: '纯色', image: '图片', video: '视频' };

  return (
    <div className="settings-group-card space-y-2.5">
      <div>
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">界面背景与不透明度<EffectBadge level="immediate" /></div>
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
          设置全局纯色、图片或视频背景（上限 50MB）。
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body shrink-0">界面不透明度</span>
        <input
          type="range" min="55" max="100" step="5" value={surfaceAlpha}
          onChange={(e) => setSurfaceAlpha(Number(e.target.value))}
          className="flex-1 accent-[var(--color-accent)]"
        />
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono w-9 text-right">{surfaceAlpha}%</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">当前:{bg?.kind ? KIND_LABEL[bg.kind] || bg.kind : '默认'}</span>
        <label className="inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body cursor-pointer">
          纯色
          <input
            type="color"
            value={bg?.color || '#f0ebe0'}
            onChange={(e) => setColor(e.target.value)}
            className="w-6 h-6 p-0 border border-canvas-deep rounded cursor-pointer bg-transparent"
          />
        </label>
        <label
          title={isRemote ? '远程/公网访问禁止向服务端上传背景文件' : '上传本地图片或视频作为背景'}
          className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2 py-1 rounded border border-canvas-deep font-body ${
            uploading || isRemote ? 'opacity-45 pointer-events-none text-ink-faint' : 'cursor-pointer hover:border-accent text-ink-muted'
          }`}
        >
          {uploading ? '上传中…' : '选择图片/视频'}
          <input type="file" accept=".png,.jpg,.jpeg,.gif,.webp,.mp4,.webm" className="hidden" onChange={pickFile} disabled={uploading || isRemote} />
        </label>
        {bg?.kind && (
          <button
            type="button"
            disabled={isRemote && Boolean(bg?.file)}
            onClick={reset}
            className="text-[length:var(--fs-ui)] leading-[1.2] px-2 py-1 rounded border border-canvas-deep text-ink-muted font-body hover:text-error hover:border-error/50 disabled:opacity-45 disabled:cursor-not-allowed"
          >
            恢复默认
          </button>
        )}
      </div>
      {bg?.kind && (
        <div className="flex items-center gap-2">
          <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body shrink-0">遮罩不透明度</span>
          <input
            type="range" min="0" max="100" step="5" value={mask}
            onChange={(e) => setBg({ ...bg, maskOpacity: Number(e.target.value) })}
            className="flex-1 accent-[var(--color-accent)]"
          />
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono w-9 text-right">{mask}%</span>
        </div>
      )}
      {err && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
    </div>
  );
}

function ChatAvatarSettingsCard() {
  const showChatAvatar = useStore((s) => s.showChatAvatar);
  const setShowChatAvatar = useStore((s) => s.setShowChatAvatar);
  return (
    <div id="set-chat-avatar" className="settings-group-card">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">显示对话头像</div>
          <div className="text-[length:var(--fs-ui)] text-ink-faint font-body mt-0.5 leading-snug">
            关闭时采用无头像极简对话流，开启后在消息旁显示用户与模型头像
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={showChatAvatar}
          data-testid="settings-show-chat-avatar-toggle"
          onClick={() => setShowChatAvatar(!showChatAvatar)}
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
            showChatAvatar ? 'bg-accent border-accent' : 'bg-canvas-deep border-canvas-sunken'
          }`}
        >
          <span
            className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              showChatAvatar ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>
    </div>
  );
}

// r325b: 常规页按「个人与窗口 / 系统集成 / 桌面增强」三组呈现，不再重复承载更新与回滚点占用。
function GeneralTab({ settings }) {
  const rows = [];
  if (settings?.defaultModel || settings?.model) rows.push(['默认模型', settings.defaultModel || settings.model]);
  if (settings?.permissions) rows.push(['权限规则', `${Object.keys(settings.permissions).length} 条`]);
  if (settings?.plugins) rows.push(['插件', `${Object.keys(settings.plugins).length} 个`]);
  return (
    <div className="space-y-4 max-w-[760px]">
      <section className="space-y-2.5">
        <SettingsGroupHeading>个人与窗口</SettingsGroupHeading>
        <div id="set-display-name"><DisplayNameInput /></div>
        {BUILTIN_BROWSER_UI_ENABLED && (
          <div id="set-chat-web-link-mode"><ChatWebLinkModePicker /></div>
        )}
        <div id="set-close-behavior"><CloseBehaviorPicker /></div>
      </section>

      <section className="space-y-2.5">
        <SettingsGroupHeading>系统授权</SettingsGroupHeading>
        <div id="set-fda"><FullDiskAccessCard /></div>
      </section>

      {rows.length > 0 && (
        <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-center justify-between px-3 py-2.5">
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">{k}</span>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono">{v}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// r151b 跨会话消息:总开关、说明、原生 SendMessage 引导失效提示;没有连锁上限输入框(固定 4 次)。
// 本块不受总开关门控(关着也要能看见、能打开)。开关的状态与接口调用都在 utils/xsession.js。
// r151c 二期:说明换二期文案;开着时多一行自动处理计数(暂停时为"自动处理已暂停"与【恢复自动处理】),块可见期间每 60 秒重取 config。
const XSESSION_NOTICE = '允许本机不同会话间互发或转发消息。';
const XSESSION_LOCAL_API_NOTE = '本机其它程序及「放任」档会话可通过本地接口修改此项设置。';
const XSESSION_TOOLSEARCH_NOTE = '开启时会关闭工具搜索以暴露跨会话工具。';
const XSESSION_CONFIG_REFRESH_MS = 60_000;
function fmtXsGuardTime(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : String(iso);
}
function XsessionSettingsSection() {
  const enabled = useXsEnabled();
  const guardFailureAt = useXsGuardFailureAt();
  const unfinished = useXsStoredUnfinished();
  // 总开关关着时收件箱里还有没结束的消息:提示条数并给【清空】(开着时在卡片上逐条处理)
  const showResidual = !enabled && unfinished > 0;
  const autoPaused = useXsAutoPaused();
  const autoUsed = useXsAutoUsed();
  const autoLimit = useXsAutoLimit();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // 打开设置页时取一次:除总开关外还要 nativeGuard.lastFailureAt(WS xs:config 不带它)
  useEffect(() => { void loadXsConfig(); }, []);
  // 开着时块可见期间每 60 秒重取一次 config(自动处理计数没有推送)
  useEffect(() => {
    if (!enabled) return undefined;
    const t = setInterval(() => { void loadXsConfig({ reconcile: false }); }, XSESSION_CONFIG_REFRESH_MS);
    return () => clearInterval(t);
  }, [enabled]);
  const resume = async () => {
    if (busy) return;
    setBusy(true);
    setErr('');
    const r = await resumeXsAuto();
    if (!r.ok) setErr(r.error);
    setBusy(false);
  };
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    setErr('');
    const r = await setXsEnabled(!enabled);
    if (!r.ok) setErr(r.error);
    setBusy(false);
  };
  const clearResidual = async () => {
    if (busy) return;
    if (!(await confirmDialog('清空后，这些消息和它们的正文都会删除，无法恢复。', { danger: true, confirmText: '清空', cancelText: '取消' }))) return;
    setBusy(true);
    setErr('');
    const r = await clearXsStored();
    if (!r.ok) setErr(r.error);
    setBusy(false);
  };
  return (
    <div data-testid="xsession-settings-section" className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">跨会话消息</div>
          <div data-testid="xsession-notice" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">{XSESSION_NOTICE}</div>
          <div data-testid="xsession-toolsearch-note" className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">{XSESSION_TOOLSEARCH_NOTE}</div>
        </div>
        <button data-testid="xsession-toggle" role="switch" aria-checked={enabled} onClick={toggle} disabled={busy}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative disabled:opacity-50 disabled:cursor-not-allowed ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      {enabled && (
        <div className="px-3 pb-2.5 flex items-center gap-2">
          <div data-testid="xsession-auto-budget" className={`flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body ${autoPaused ? 'text-amber-700' : 'text-ink-muted'}`}>
            {autoPaused ? '自动处理已暂停' : `过去 10 分钟自动处理 ${autoUsed} / ${autoLimit}`}
          </div>
          {autoPaused && (
            <button data-testid="xsession-auto-resume" onClick={resume} disabled={busy}
              className="shrink-0 px-2 py-0.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body hover:border-accent/40 hover:text-ink transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
              恢复自动处理
            </button>
          )}
        </div>
      )}
      {enabled && (
        <div data-testid="xsession-local-api-note" className="px-3 pb-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">{XSESSION_LOCAL_API_NOTE}</div>
      )}
      {(guardFailureAt || err || showResidual) && (
        <div className="px-3 pb-2.5 space-y-1">
          {showResidual && (
            <div className="flex items-center gap-2">
              <div data-testid="xsession-residual" className="flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body">{`仍有 ${unfinished} 条跨会话消息未处理。`}</div>
              <button data-testid="xsession-clear" onClick={clearResidual} disabled={busy}
                className="shrink-0 px-2 py-0.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body hover:border-error/40 hover:text-error transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
                清空
              </button>
            </div>
          )}
          {guardFailureAt && (
            <div data-testid="xsession-guard-warning" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 font-body">
              {`最近一次未能检查 CLI 原生消息的目标（${fmtXsGuardTime(guardFailureAt)}），GUI 会话之间的原生消息可能未被引导。`}
            </div>
          )}
          {err && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
        </div>
      )}
    </div>
  );
}

function SessionTab({ settings, onSave, onEnvPatch, saving }) {
  const env = settings?.env || {};
  return (
    <div className="space-y-4">
      <section className="space-y-2.5">
        <SettingsGroupHeading>会话与交互</SettingsGroupHeading>
        <div id="set-busy-send-mode"><BusySendModeSection /></div>
        <div id="set-genui"><GenuiSection /></div>
        <div id="set-restore-last"><RestoreLastSessionToggle /></div>
        <div id="set-prompt-suggestions"><PromptSuggestionsToggle /></div>
        <div id="set-image-inline"><ImageInlineSection /></div>
        <div id="set-subagent-spawn-approval"><SubagentSpawnApprovalSection /></div>
        <div id="set-xsession"><XsessionSettingsSection /></div>
      </section>

      <section className="space-y-2.5">
        <SettingsGroupHeading>上下文与进程引擎</SettingsGroupHeading>
        <div id="set-auto-compact"><AutoCompactWindowSelect settings={settings} onSave={onSave} saving={saving} /></div>
        <div id="set-small-fast-model"><SmallFastModelInput env={env} onEnvPatch={onEnvPatch} saving={saving} /></div>
        <div id="set-persistent-chat"><PersistentChatToggle /></div>
        <div id="set-stall-timeout"><StallTimeoutSelect /></div>
        <div id="set-prompt-snapshot"><PromptCacheSnapshotToggle /></div>
      </section>
    </div>
  );
}


function EnvVarsSection({ settings, onEnvPatch, saving, redactedOnly = false }) {
  const [showEnv, setShowEnv] = useState(false);
  const env = settings?.env || {};
  const envKeys = Object.keys(env);
  return (
    <div id="set-env-editor" className="border border-canvas-deep rounded-lg overflow-hidden">
      <button onClick={() => setShowEnv((v) => !v)}
        className="w-full flex items-center gap-2 px-3 py-2.5 hover:bg-canvas-warm/60 text-left">
        {showEnv ? <ChevronDown size={14} className="text-ink-faint" /> : <ChevronRight size={14} className="text-ink-faint" />}
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body flex-1">环境变量</span>
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono">{envKeys.length} 个</span>
      </button>
      {showEnv && (
        redactedOnly ? (
          <div className="border-t border-canvas-deep/35 px-3 py-2.5 space-y-1.5">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
              公网受限模式仅展示已配置的环境变量键名（零环境变量值，禁止修改）：
            </div>
            {envKeys.length === 0 ? (
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">暂无环境变量</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {envKeys.map((k) => (
                  <span key={k} className="px-2 py-0.5 rounded bg-canvas-warm border border-canvas-deep font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft">
                    {k}
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : (
          <EnvEditor env={env} onEnvPatch={onEnvPatch} saving={saving} />
        )
      )}
    </div>
  );
}

// 权限规则管理:读写 ~/.claude/settings.json 的 permissions.allow/ask/deny(与 CLI
// /permissions 命令同一存储,规则在 GUI 与终端 CLI 间互通)。评估顺序 deny → ask → allow,
// 首个命中生效;permissions 下的其他键(additionalDirectories/defaultMode 等)原样保留。
const PERMISSION_GROUPS = [
  ['allow', '允许', '命中规则的工具调用直接放行，不再弹窗'],
  ['ask', '询问', '命中规则时必弹窗确认（优先于允许规则）'],
  ['deny', '拒绝', '命中规则的调用直接拒绝（最高优先级，任何允许规则无法覆盖）'],
];

// r298:「允许联网获取同步歌词（lrclib.net）」开关（默认开）。落点在默认首页 tab「更新」（general）。
// 通过 mediaBridge 模块私有通道（syncMediaLyricsEnabled / subscribeMediaLyricsEnabled）实时同步，
// 避免经全局 window 事件被第三方皮肤脚本伪造。
function MediaLyricsSection() {
  const [enabled, setEnabled] = useState(true);
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState('');
  const touchedRef = useRef(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/api/prefs/media-lyrics', { cache: 'no-store' });
        const body = await r.json().catch(() => null);
        if (alive && !touchedRef.current && r.ok && typeof body?.enabled === 'boolean') {
          setEnabled(body.enabled);
          syncMediaLyricsEnabled(body.enabled);
        }
      } catch {}
    })();
    const unsub = subscribeMediaLyricsEnabled((v) => {
      touchedRef.current = true;
      setEnabled(v);
    });
    return () => { alive = false; unsub(); };
  }, []);
  const toggle = async () => {
    if (pending) return;
    const prev = enabled;
    const next = !prev;
    touchedRef.current = true;
    setErr('');
    setEnabled(next);
    setPending(true);
    try {
      const r = await fetch('/api/prefs/media-lyrics', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      const finalEnabled = body.enabled === true;
      setEnabled(finalEnabled);
      syncMediaLyricsEnabled(finalEnabled);
    } catch (e) {
      setEnabled(prev);
      setErr(`未能保存，开关已恢复原状：${e?.message || '保存失败，请重试'}`);
    } finally {
      setPending(false);
    }
  };
  return (
    <div data-testid="media-lyrics-section" className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">
            <span>允许联网获取同步歌词（lrclib.net）</span>
            <EffectBadge level="immediate" />
          </div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
            仅向 lrclib.net 发送曲目信息获取同步歌词，不落盘。
          </div>
        </div>
        <button
          type="button"
          data-testid="media-lyrics-toggle"
          role="switch"
          aria-checked={enabled}
          onClick={toggle}
          aria-label="允许联网获取同步歌词（lrclib.net）"
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}
        >
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="px-3 pb-3 space-y-2">
        <div data-testid="media-lyrics-notice" className="text-[length:var(--fs-meta)] text-ink-muted font-body leading-relaxed space-y-0.5">
          <div>关闭后立即停止联网并清空内存缓存。</div>
        </div>
        {err && <div data-testid="media-lyrics-error" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
      </div>
    </div>
  );
}

// r312:「禁用模型响应压缩」开关（默认关）。
// 遇到代理或中转站截断压缩响应流时开启，同时作用于 CLI 环境变量与两路本地代理上游请求头。
function DisableResponseCompressionToggle() {
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState('');
  const touchedRef = useRef(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/api/prefs/disable-response-compression', { cache: 'no-store' });
        const body = await r.json().catch(() => null);
        if (alive && !touchedRef.current && r.ok && typeof body?.enabled === 'boolean') {
          setEnabled(body.enabled);
        }
      } catch {}
    })();
    const onChange = (e) => {
      const v = e?.detail?.enabled;
      if (typeof v !== 'boolean') return;
      touchedRef.current = true;
      setEnabled(v);
    };
    window.addEventListener('cgui:disable-response-compression', onChange);
    return () => { alive = false; window.removeEventListener('cgui:disable-response-compression', onChange); };
  }, []);
  const toggle = async () => {
    if (pending) return;
    const prev = enabled;
    const next = !prev;
    touchedRef.current = true;
    setErr('');
    setEnabled(next);
    setPending(true);
    try {
      const r = await fetch('/api/prefs/disable-response-compression', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      setEnabled(body.enabled === true);
    } catch (e) {
      setEnabled(prev);
      setErr(`未能保存，开关已恢复原状：${e?.message || '保存失败，请重试'}`);
    } finally {
      setPending(false);
    }
  };
  return (
    <div data-testid="disable-response-compression-section" className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">
            <span>禁用模型响应压缩</span>
            <EffectBadge level="immediate" />
          </div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
            代理截断压缩响应流时开启（同时作用于 CLI 与本地代理）。
          </div>
        </div>
        <button
          type="button"
          data-testid="toggle-disable-response-compression"
          role="switch"
          aria-checked={enabled}
          onClick={toggle}
          aria-label="禁用模型响应压缩"
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}
        >
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      {err && (
        <div className="px-3 pb-2.5">
          <div data-testid="disable-response-compression-error" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>
        </div>
      )}
    </div>
  );
}

// r344 / r358:「派子代理前先询问我」全局总开关（默认关闭 false）。
// 实时生效，无需重启常驻会话；改动后跨标签页经 WS cgui:subagent-spawn-approval 实时同步。
function SubagentSpawnApprovalSection() {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = remoteAuth?.resolved !== true || remoteAuth?.isLocal !== true;
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState('');
  const touchedRef = useRef(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/api/prefs/subagent-spawn-approval', { cache: 'no-store' });
        const body = await r.json().catch(() => null);
        if (alive && !touchedRef.current && r.ok && typeof body?.enabled === 'boolean') {
          setEnabled(body.enabled);
        }
      } catch {}
    })();
    const onChange = (e) => {
      const v = e?.detail?.enabled;
      if (typeof v !== 'boolean') return;
      touchedRef.current = true;
      setEnabled(v);
    };
    window.addEventListener('cgui:subagent-spawn-approval', onChange);
    return () => { alive = false; window.removeEventListener('cgui:subagent-spawn-approval', onChange); };
  }, []);
  const toggle = async () => {
    if (isRestricted || pending) return;
    const prev = enabled;
    const next = !prev;
    touchedRef.current = true;
    setErr('');
    setEnabled(next);
    setPending(true);
    try {
      const r = await fetch('/api/prefs/subagent-spawn-approval', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      setEnabled(body.enabled === true);
    } catch (e) {
      setEnabled(prev);
      setErr(`未能保存，开关已恢复原状：${e?.message || '保存失败，请重试'}`);
    } finally {
      setPending(false);
    }
  };
  return (
    <div data-testid="subagent-spawn-approval-section" className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5">
            <span>派子代理前先询问我</span>
            <EffectBadge level="immediate" />
          </div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
            默认关闭（直接派出子代理）；开启后，派出子代理前将弹出审批卡确认任务与模型。
          </div>
        </div>
        <button
          type="button"
          data-testid="subagent-spawn-approval-toggle"
          role="switch"
          aria-checked={enabled}
          disabled={isRestricted || pending}
          aria-disabled={isRestricted ? 'true' : undefined}
          onClick={toggle}
          aria-label="派子代理前先询问我"
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${enabled ? 'bg-accent' : 'bg-ink-faint/30'} ${isRestricted ? 'opacity-60 cursor-not-allowed' : ''}`}
          title={enabled ? '已开启' : '已关闭'}
        >
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      {err && (
        <div className="px-3 pb-2.5">
          <div data-testid="subagent-spawn-approval-error" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>
        </div>
      )}
    </div>
  );
}

// r193:「发送时直接带上图片」(默认开)。真相在服务端偏好文件:GET /api/prefs/image-inline 读,
// PUT 写(写入后服务端广播 image-inline,经 useWebSocket 转成 cgui:image-inline 窗口事件,别的窗口改了这里跟着变)。
// 控件写法照 ThirdPartyAutoSection:role=switch 的 button;点一下先改显示再保存,失败恢复原值并说明。
function ImageInlineSection() {
  const [enabled, setEnabled] = useState(true);
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState('');
  // 用户点过或收到广播之后,还没回来的那次初始 GET 不再覆盖显示。
  const touchedRef = useRef(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch('/api/prefs/image-inline');
        const body = await r.json().catch(() => null);
        if (alive && !touchedRef.current && r.ok && typeof body?.enabled === 'boolean') setEnabled(body.enabled);
      } catch {}
    })();
    const onChange = (e) => {
      const v = e?.detail?.enabled;
      if (typeof v !== 'boolean') return;
      touchedRef.current = true;
      setEnabled(v);
    };
    window.addEventListener('cgui:image-inline', onChange);
    return () => { alive = false; window.removeEventListener('cgui:image-inline', onChange); };
  }, []);
  const toggle = async () => {
    if (pending) return;
    const prev = enabled;
    const next = !prev;
    touchedRef.current = true;
    setErr(''); setEnabled(next); setPending(true);
    try {
      const r = await fetch('/api/prefs/image-inline', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }) });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      setEnabled(body.enabled === true);
    } catch (e) {
      setEnabled(prev);
      setErr(`未能保存，开关已恢复原状：${e?.message || '保存失败，请重试'}`);
    } finally { setPending(false); }
  };
  return (
    <div data-testid="image-inline-section" className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium flex items-center gap-1.5"><span>发送时直接带上图片</span><EffectBadge level="immediate" /></div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">直接向模型内联图片（上限 20MB），关闭则仅传路径。</div>
        </div>
        <button data-testid="image-inline-toggle" role="switch" aria-checked={enabled} onClick={toggle} aria-label="发送时直接带上图片"
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="px-3 pb-2.5 space-y-1">
        <div data-testid="image-inline-notice" className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted font-body">
          关闭后超过 256KB 的图片仅传路径，即时生效。
        </div>
        {err && <div data-testid="image-inline-error" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{err}</div>}
      </div>
    </div>
  );
}

// r151a 功能 Y(INTERFACE Y.3.4 设置页):第三方 provider 的「自动」档 —— 总开关、告知、审核模型(= 该 provider 的
// sonnet 档)、清除本地"不可用"标记。状态取 store 的 autoAuditStatus(GET /api/auto-audit/status,WS 广播刷新)。
// 控件写法照 GenuiSection:role=switch 的 button。失败一律回到原值并显示服务端给的 error。
const AUTO_UNAVAILABLE_LS_KEY = 'cgui-auto-unavailable';
const hasAutoUnavailableMarks = () => {
  try { const m = JSON.parse(localStorage.getItem(AUTO_UNAVAILABLE_LS_KEY) || '{}'); return !!m && typeof m === 'object' && Object.keys(m).length > 0; }
  catch { return false; }
};
function ThirdPartyAutoSection() {
  const auditModelSelectId = useId();
  const status = useStore((s) => s.autoAuditStatus);
  const [pendingOn, setPendingOn] = useState(null);       // 开关保存中显示的值
  const [pendingModel, setPendingModel] = useState(null); // 下拉保存中显示的值
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [hasMarks, setHasMarks] = useState(hasAutoUnavailableMarks);
  useEffect(() => { useStore.getState().fetchAutoAuditStatus?.(); }, []);
  useEffect(() => {
    const f = () => setHasMarks(hasAutoUnavailableMarks());
    window.addEventListener('cgui:auto-availability', f);
    return () => window.removeEventListener('cgui:auto-availability', f);
  }, []);
  const official = status?.official === true;
  const providerId = status?.providerId || null;
  const enabled = pendingOn ?? (status?.enabled === true);
  const models = Array.isArray(status?.models) ? status.models : [];
  const unusable = new Set(Array.isArray(status?.unusable) ? status.unusable : []);
  const currentModel = status?.auditModelSource === 'tier' && status?.auditModel ? status.auditModel : '';
  const shownModel = pendingModel ?? currentModel;
  const modelDisabled = !status || official || !providerId;

  const toggle = async () => {
    if (official || pendingOn !== null) return;
    const next = !enabled;
    setErr(''); setPendingOn(next);
    try {
      const r = await fetch('/api/prefs/third-party-auto', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: next }) });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      useStore.getState().setThirdPartyAutoEnabled?.(body.enabled === true);
    } catch (e) {
      setErr(e?.message || '保存失败，请重试');
    } finally { setPendingOn(null); }
  };
  const pickModel = async (model) => {
    if (modelDisabled) return;
    setErr(''); setNote(''); setPendingModel(model);
    try {
      const r = await fetch('/api/auto-audit/model', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providerId, model }) });
      const body = await r.json().catch(() => null);
      if (!r.ok || !body?.ok) throw new Error(body?.error || '保存失败，请重试');
      if (body.warning === 'APPLY_FAILED') setNote('已保存，但未能写入当前配置；重新切换一次该 provider 后生效');
      await useStore.getState().fetchAutoAuditStatus?.();
    } catch (e) {
      setErr(e?.message || '保存失败，请重试');
    } finally { setPendingModel(null); }
  };
  const clearMarks = () => {
    try { localStorage.removeItem(AUTO_UNAVAILABLE_LS_KEY); } catch {}
    setHasMarks(false);
    window.dispatchEvent(new CustomEvent('cgui:auto-availability'));
  };

  return (
    <div data-testid="third-party-auto-section" className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">第三方 provider 的自动档</div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">由审核模型逐项判定第三方 Provider 操作。</div>
        </div>
        <button data-testid="third-party-auto-toggle" role="switch" aria-checked={enabled} onClick={toggle} disabled={official}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative disabled:opacity-50 disabled:cursor-not-allowed ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="px-3 pb-3 space-y-2">
        {official && (
          <div data-testid="third-party-auto-official" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">当前是官方端点：自动档不受此开关影响。</div>
        )}
        <div data-testid="third-party-auto-notice" className="text-[length:var(--fs-meta)] text-ink-muted font-body leading-relaxed">
          审核模型判错可能放行危险操作，且每次审核会增加额外请求消耗。
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor={auditModelSelectId} className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body shrink-0 cursor-pointer">审核模型</label>
          <UiSelect
            id={auditModelSelectId}
            data-testid="auto-audit-model-select"
            aria-label="审核模型"
            value={shownModel}
            disabled={modelDisabled || pendingModel !== null}
            onChange={pickModel}
            options={[
              { value: '', label: '跟随默认模型' },
              ...models.map((m) => ({
                value: m,
                label: unusable.has(m) ? `${m}（不可用作审核模型）` : m,
                disabled: unusable.has(m),
              })),
            ]}
            className="min-w-0 flex-1 bg-canvas"
          />
        </div>
        {status && !official && !providerId && (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">未识别当前 provider，无法设置审核模型。</div>
        )}
        {status && !official && status.enabled === true && status.auditModelSource === 'default' && status.auditModel && (
          <div data-testid="auto-audit-model-unset" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 font-body">{`尚未选择审核模型，当前使用该 provider 的默认模型 ${status.auditModel}。`}</div>
        )}
        {/* r151q:当前审核模型在不可用名单里(第三方,服务端判定)。这时服务端不再注入它,命令行改用内置名,
            经本地代理又被映射成主模型 —— 实际是主模型在审核,必须说清楚并引导改选。 */}
        {status && !official && status.auditModelUnusable === true && (
          <div data-testid="auto-audit-model-unusable" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 font-body"
            title={status.auditModel ? `当前审核模型:${status.auditModel}` : undefined}>
            该型号不能作为审核模型：命令行会改用内置的 claude-sonnet-5，经本地代理转成当前主模型来审核。建议改选列表里的其它模型。
          </div>
        )}
        <div data-testid="auto-audit-alias-note" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">审核模型存在 sonnet 档，并会作为分类器模型显式传给命令行；旧版命令行不认该变量时按 sonnet 档解析。</div>
        <div data-testid="auto-audit-model-hint" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">审核请求限定了很短的输出长度。把推理型模型设为审核模型时，它可能在限定长度内给不出结论，导致重复请求并拒绝操作。</div>
        {note && <div className="text-[length:var(--fs-ui)] leading-[1.2] text-amber-700 font-body">{note}</div>}
        {err && <div className="text-[length:var(--fs-ui)] leading-[1.2] text-error font-body">{err}</div>}
        <div>
          <button data-testid="auto-unavailable-reset" onClick={clearMarks} disabled={!hasMarks}
            className="px-2.5 py-1 rounded border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body hover:border-accent/40 disabled:opacity-50 disabled:cursor-not-allowed">清除不可用标记</button>
        </div>
      </div>
    </div>
  );
}

function DefaultPermissionModeSection() {
  const defaultPermissionMode = useStore((s) => s.defaultPermissionMode);
  const defaultPermissionModeError = useStore((s) => s.defaultPermissionModeError);
  const setDefaultPermissionMode = useStore((s) => s.setDefaultPermissionMode);
  const clearDefaultPermissionModeError = useStore((s) => s.clearDefaultPermissionModeError);
  const radioRefs = useRef([]);
  const activeIdx = Math.max(0, PERMISSION_MODES.indexOf(defaultPermissionMode));

  useEffect(() => () => clearDefaultPermissionModeError(), [clearDefaultPermissionModeError]);

  const onRadioKeyDown = (e, index) => {
    let nextIdx = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIdx = (index + 1) % PERMISSION_MODES.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIdx = (index - 1 + PERMISSION_MODES.length) % PERMISSION_MODES.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = PERMISSION_MODES.length - 1;
    }
    if (nextIdx < 0) return;
    e.preventDefault();
    const nextMode = PERMISSION_MODES[nextIdx];
    setDefaultPermissionMode(nextMode);
    radioRefs.current[nextIdx]?.focus();
  };

  return (
    <section
      id="set-default-permission-mode"
      data-testid="default-permission-mode-section"
      className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 space-y-2.5"
    >
      <div className="space-y-0.5">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">新建会话默认权限模式</span>
          <EffectBadge level="session" />
        </div>
        <div className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-snug">
          新开会话默认采用，不影响已有会话。
        </div>
      </div>

      <div role="radiogroup" aria-label="新建会话默认权限模式" className="space-y-1.5">
        {PERMISSION_MODES.map((mode, index) => {
          const meta = MODE_META[mode] || MODE_META.default;
          const MIcon = meta.icon;
          const active = defaultPermissionMode === mode;
          const isDanger = mode === 'bypassPermissions';
          return (
            <button
              key={mode}
              ref={(node) => { radioRefs.current[index] = node; }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={index === activeIdx ? 0 : -1}
              data-testid={`default-perm-mode-${mode}`}
              onClick={() => setDefaultPermissionMode(mode)}
              onKeyDown={(e) => onRadioKeyDown(e, index)}
              className={`w-full text-left px-2.5 py-2 rounded-control border transition-colors flex items-start gap-2 ${
                active
                  ? (isDanger ? 'bg-error-subtle border-error/45 text-ink' : 'bg-accent-subtle border-accent/50 text-ink')
                  : 'bg-canvas border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm/70'
              }`}
            >
              <MIcon size={14} className={`${meta.tone} mt-0.5 shrink-0`} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">{meta.label}</span>
                  {isDanger && (
                    <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-0.5 rounded border border-error/30 bg-error-subtle text-error font-body">高风险</span>
                  )}
                </div>
                <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-0.5">{meta.desc}</div>
              </div>
              <span
                aria-hidden="true"
                className={`mt-1 w-3.5 h-3.5 rounded-full border shrink-0 flex items-center justify-center ${
                  active
                    ? (isDanger ? 'border-error' : 'border-accent')
                    : 'border-ink-faint/50'
                }`}
              >
                {active && <span className={`w-1.5 h-1.5 rounded-full ${isDanger ? 'bg-error' : 'bg-accent'}`} />}
              </span>
            </button>
          );
        })}
      </div>

      {defaultPermissionMode === 'bypassPermissions' && (
        <div
          data-testid="default-perm-mode-danger-note"
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-error/30 bg-error-subtle px-2.5 py-2 text-[length:var(--fs-ui)] text-error font-body leading-relaxed"
        >
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span className="min-w-0">跳过全部执行确认，仅建议在隔离环境使用。</span>
        </div>
      )}

      {defaultPermissionModeError && (
        <div
          data-testid="default-perm-mode-error"
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-error/25 bg-error-subtle px-2.5 py-2 text-[length:var(--fs-ui)] text-error font-body leading-relaxed"
        >
          <AlertCircle size={14} className="shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1">{defaultPermissionModeError}</span>
          <button
            type="button"
            onClick={clearDefaultPermissionModeError}
            className="shrink-0 p-0.5 rounded hover:bg-error/15 text-error/80 hover:text-error"
            title="关闭提示"
            aria-label="关闭提示"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </section>
  );
}

const MCP_BADGE_META = {
  mcp_tool_param: ['MCP 参数', 'cg-tone-violet'],
  mcp_tool: ['MCP 工具', 'cg-tone-info'],
  mcp_server_wildcard: ['MCP 通配', 'cg-tone-warn'],
  mcp_server: ['MCP 整服', 'cg-tone-info'],
};

function PermissionsTab({ settings, onPermissionsUpdated, saving, saved }) {
  const mcpParamTargetId = useId();
  const readLists = (s) => {
    const p = (s && typeof s.permissions === 'object' && s.permissions) || {};
    return {
      allow: Array.isArray(p.allow) ? p.allow.filter((r) => typeof r === 'string') : [],
      ask: Array.isArray(p.ask) ? p.ask.filter((r) => typeof r === 'string') : [],
      deny: Array.isArray(p.deny) ? p.deny.filter((r) => typeof r === 'string') : [],
    };
  };
  const [lists, setLists] = useState(() => readLists(settings));
  const [drafts, setDrafts] = useState({ allow: '', ask: '', deny: '' });
  const [busy, setBusy] = useState(false);
  const [permError, setPermError] = useState(null);
  const [lastWarnings, setLastWarnings] = useState([]);

  // 行内编辑状态：{ list, idx, prevRule, value } | null
  const [editing, setEditing] = useState(null);

  // MCP 参数级规则快捷构造器（仅支持 deny / ask，不支持 allow）
  const [builderList, setBuilderList] = useState('deny');
  const [builderServer, setBuilderServer] = useState('');
  const [builderTool, setBuilderTool] = useState('');
  const [builderParam, setBuilderParam] = useState('');
  const [builderPattern, setBuilderPattern] = useState('');
  const [mcpServerHints, setMcpServerHints] = useState([]);

  // Re-sync if settings reloaded externally
  useEffect(() => { setLists(readLists(settings)); }, [settings]);

  // 轻拉已配置 MCP 服务器名称供快捷构造器自动补全提示（失败静默）
  useEffect(() => {
    let alive = true;
    fetch('/api/mcp')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!alive || !d) return;
        const srvs = Array.isArray(d.servers) ? d.servers : [];
        const names = [...new Set(srvs.map((s) => s?.name).filter((n) => typeof n === 'string' && n.trim()))];
        setMcpServerHints(names);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const callPermissionsApi = async (payload) => {
    setBusy(true);
    setPermError(null);
    try {
      const r = await fetch('/api/settings/permissions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data.error || `保存权限规则失败 (HTTP ${r.status})`);
      }
      const nextPerms = data.permissions && typeof data.permissions === 'object' ? data.permissions : {};
      setLists(readLists({ permissions: nextPerms }));
      setLastWarnings(Array.isArray(data.warnings) ? data.warnings : []);
      onPermissionsUpdated?.(nextPerms);
      return true;
    } catch (err) {
      setPermError(err?.message || '保存权限规则失败');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const addRule = async (key) => {
    const rule = drafts[key];
    if (!rule) return;
    const check = validatePermissionRule(rule, key);
    if (!check.valid) return;
    if (lists[key].includes(rule)) {
      setDrafts((prev) => ({ ...prev, [key]: '' }));
      return;
    }
    const ok = await callPermissionsApi({ op: 'add', list: key, rule });
    if (ok) {
      setDrafts((prev) => ({ ...prev, [key]: '' }));
    }
  };

  const removeRule = async (key, idx) => {
    const rule = lists[key][idx];
    if (!rule) return;
    if (!(await confirmDialog(`删除规则 ${rule}？`, { danger: true, confirmText: '删除' }))) return;
    if (editing && editing.list === key && editing.prevRule === rule) setEditing(null);
    await callPermissionsApi({ op: 'remove', list: key, rule });
  };

  const startEditRule = (key, idx, rule) => {
    setPermError(null);
    setEditing({ list: key, idx, prevRule: rule, value: rule });
  };

  const cancelEditRule = () => {
    setEditing(null);
  };

  const saveEditRule = async () => {
    if (!editing || busy) return;
    const { list, prevRule, value } = editing;
    if (value === prevRule) {
      setEditing(null);
      return;
    }
    const check = validatePermissionRule(value, list);
    if (!check.valid) return;
    const ok = await callPermissionsApi({ op: 'update', list, prevRule, rule: value });
    if (ok) setEditing(null);
  };

  // 构造器实时拼接与校验
  const srvTrim = builderServer.trim();
  const toolTrim = builderTool.trim();
  const paramTrim = builderParam.trim();
  const patRaw = builderPattern;
  const builderPreview = srvTrim && toolTrim && paramTrim && patRaw.trim()
    ? `mcp__${srvTrim}__${toolTrim}(${paramTrim}:${patRaw})`
    : '';
  const builderValidation = builderPreview ? validatePermissionRule(builderPreview, builderList) : null;

  const addBuilderRule = async () => {
    if (!builderPreview || !builderValidation?.valid || busy) return;
    const ok = await callPermissionsApi({ op: 'add', list: builderList, rule: builderPreview });
    if (ok) {
      setBuilderParam('');
      setBuilderPattern('');
    }
  };

  const editValidation = editing ? validatePermissionRule(editing.value, editing.list) : null;

  return (
    <div className="space-y-3">
      <DefaultPermissionModeSection />
      <div className="flex items-center justify-between text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">
        <span className="font-body">规则原子写入生效配置目录的 settings.json permissions 字段，终端 CLI 同样生效</span>
        {(saving || busy) && <span className="font-mono">保存中…</span>}
        {saved && !busy && <span className="font-mono text-success">已保存</span>}
      </div>

      {permError && (
        <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error-subtle border border-error/25 rounded-lg px-2.5 py-2 font-body">
          <AlertCircle size={14} className="shrink-0" />
          <span>{permError}</span>
        </div>
      )}

      {lastWarnings.length > 0 && (
        <div className="rounded-lg border cg-tone-warn px-2.5 py-2 space-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
          {lastWarnings.map((w, i) => (
            <div key={`${w.code}-${i}`} className="flex items-start gap-1.5">
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* MCP 参数级规则快捷构造器（仅 deny / ask） */}
      <div className="border border-canvas-deep rounded-lg p-3 bg-canvas-warm/40 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <label htmlFor={mcpParamTargetId} className="text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink font-body cursor-pointer">MCP 参数级规则快捷构造器（拒绝 / 询问）</label>
          <UiSelect
            id={mcpParamTargetId}
            data-testid="mcp-param-target-select"
            aria-label="MCP 参数规则目标列表"
            size="sm"
            value={builderList}
            onChange={(v) => setBuilderList(v === 'ask' ? 'ask' : 'deny')}
            options={[
              { value: 'deny', label: '拒绝 (deny)' },
              { value: 'ask', label: '询问 (ask)' },
            ]}
            className="bg-canvas"
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <input
              list="cgui-mcp-server-hints"
              value={builderServer}
              onChange={(e) => setBuilderServer(e.target.value)}
              placeholder="服务器名（如 demo / github）"
              className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono"
            />
            {mcpServerHints.length > 0 && (
              <datalist id="cgui-mcp-server-hints">
                {mcpServerHints.map((name) => <option key={name} value={name} />)}
              </datalist>
            )}
          </div>
          <input
            value={builderTool}
            onChange={(e) => setBuilderTool(e.target.value)}
            placeholder="工具名（如 ping / create_pull_request）"
            className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono"
          />
          <input
            value={builderParam}
            onChange={(e) => setBuilderParam(e.target.value)}
            placeholder="参数名（如 repo / path）"
            className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono"
          />
          <input
            data-testid="mcp-param-pattern-input"
            value={builderPattern}
            onChange={(e) => setBuilderPattern(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) addBuilderRule(); }}
            placeholder="匹配模式（如 prod* / acme*）"
            className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono"
          />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex-1 min-w-0 px-2 py-1 rounded bg-canvas border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-muted break-all">
            {builderPreview || '预览：mcp__<server>__<tool>(<param>:<pattern>)'}
          </div>
          <button
            type="button"
            onClick={addBuilderRule}
            disabled={!builderPreview || !builderValidation?.valid || busy}
            className="btn-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2.5 py-1 disabled:opacity-50 shrink-0"
          >
            添加 MCP 规则
          </button>
        </div>
        {builderValidation && !builderValidation.valid && (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body flex items-center gap-1">
            <AlertCircle size={14} className="shrink-0" />
            <span>{builderValidation.error}</span>
          </div>
        )}
        {builderValidation?.valid && builderValidation.warnings?.length > 0 && (
          <div className="space-y-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded px-2 py-1 font-body">
            {builderValidation.warnings.map((w, i) => (
              <div key={`${w.code}-${i}`} className="flex items-start gap-1">
                <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                <span>{w.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 三栏（allow / ask / deny） */}
      {PERMISSION_GROUPS.map(([key, label, desc]) => {
        const draftVal = drafts[key] || '';
        const draftCheck = draftVal ? validatePermissionRule(draftVal, key) : null;
        return (
          <section key={key} className="border border-canvas-deep rounded-lg overflow-hidden">
            <div className="px-3 py-2 flex items-center gap-2 bg-canvas-warm/40">
              <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium ${key === 'deny' ? 'text-error' : key === 'ask' ? 'text-amber-700' : 'text-ink-soft'}`}>{label}</span>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body flex-1">{desc}</span>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">{lists[key].length}</span>
            </div>
            <div className="border-t border-canvas-deep/35 px-3 py-2 space-y-1.5">
              {lists[key].map((rule, idx) => {
                const isEditingRow = editing && editing.list === key && editing.idx === idx;
                const badgeKind = classifyRuleForBadge(rule, key);
                const badgeMeta = MCP_BADGE_META[badgeKind] || null;

                if (isEditingRow) {
                  return (
                    <div key={`${rule}-${idx}`} className="space-y-1 py-1 px-1.5 rounded bg-canvas-warm/60 border border-canvas-deep">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          data-testid="perm-rule-edit-input"
                          value={editing.value}
                          onChange={(e) => setEditing((prev) => (prev ? { ...prev, value: e.target.value } : null))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !isImeReactKeydown(e)) saveEditRule();
                            else if (e.key === 'Escape' && !isImeReactKeydown(e)) cancelEditRule();
                          }}
                          className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono"
                          autoFocus
                        />
                        <button
                          type="button"
                          onClick={saveEditRule}
                          disabled={!editValidation?.valid || busy}
                          className="shrink-0 px-2 py-1 rounded bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] disabled:opacity-50"
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          onClick={cancelEditRule}
                          className="shrink-0 p-1 rounded hover:bg-canvas-deep text-ink-muted"
                          title="取消"
                          aria-label="取消"
                        >
                          <X size={14} />
                        </button>
                      </div>
                      {editValidation && !editValidation.valid && (
                        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{editValidation.error}</div>
                      )}
                      {editValidation?.valid && editValidation.warnings?.length > 0 && (
                        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-800 font-body">
                          {editValidation.warnings.map((w, i) => <div key={i}>{w.message}</div>)}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div key={`${rule}-${idx}`} className="flex items-center gap-1.5 group">
                    {badgeMeta && (
                      <span className={`shrink-0 px-1.5 py-0.5 rounded border text-[length:var(--fs-meta)] font-body leading-[1.2] ${badgeMeta[1]}`}>
                        {badgeMeta[0]}
                      </span>
                    )}
                    <code className="flex-1 text-[length:var(--fs-ui)] text-ink-muted font-mono break-all leading-snug">{rule}</code>
                    <button
                      type="button"
                      onClick={() => startEditRule(key, idx, rule)}
                      className="opacity-70 group-hover:opacity-100 p-1 hover:bg-canvas-warm rounded shrink-0"
                      title="编辑"
                      aria-label="编辑"
                    >
                      <Pencil size={14} className="text-ink-muted" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeRule(key, idx)}
                      className="opacity-70 group-hover:opacity-100 p-1 hover:bg-error/15 rounded shrink-0"
                      title="删除"
                      aria-label="删除"
                    >
                      <Trash2 size={14} className="text-error" />
                    </button>
                  </div>
                );
              })}
              {!lists[key].length && <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">（无规则）</div>}
              <div className="space-y-1 pt-1">
                <div className="flex gap-1.5">
                  <input
                    value={draftVal}
                    onChange={(e) => setDrafts((prev) => ({ ...prev, [key]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) addRule(key); }}
                    placeholder="如 Bash(git *) / Read(//path/**) / WebFetch(domain:example.com)"
                    className="flex-1 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => addRule(key)}
                    disabled={!draftVal || !draftCheck?.valid || busy}
                    className="btn-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-2.5 py-1 disabled:opacity-50"
                  >
                    添加
                  </button>
                </div>
                {draftCheck && !draftCheck.valid && (
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body flex items-center gap-1">
                    <AlertCircle size={14} className="shrink-0" />
                    <span>{draftCheck.error}</span>
                  </div>
                )}
                {draftCheck?.valid && draftCheck.warnings?.length > 0 && (
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-warn border rounded px-2 py-1 font-body space-y-0.5">
                    {draftCheck.warnings.map((w, i) => (
                      <div key={`${w.code}-${i}`} className="flex items-start gap-1">
                        <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                        <span>{w.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>
        );
      })}
      <details className="text-[length:var(--fs-meta)] text-ink-faint settings-group-card font-body leading-relaxed">
        <summary className="text-ink-muted font-medium cursor-pointer select-none">规则语法速查</summary>
        <div className="mt-2 space-y-1">
          <div>格式：<code className="font-mono">Tool</code> 或 <code className="font-mono">Tool(specifier)</code>；Bash 支持 <code className="font-mono">*</code> 通配；Read/Edit 用 <code className="font-mono">//</code> 绝对路径或 <code className="font-mono">~/</code>。</div>
          <div>MCP 参数级规则（仅 <code className="font-mono">deny</code> / <code className="font-mono">ask</code>）：<code className="font-mono">mcp__server__tool(param:pattern*)</code>。</div>
        </div>
      </details>
    </div>
  );
}

function HooksTab({ settings, onSave, saving, saved }) {
  // 作用域:'global'=~/.claude/settings.json(所有项目);其余=项目根路径,读写
  // <项目>/.claude/settings.json 的 hooks 字段(技能自带 hook 只想在某项目用的场景)。
  const [scope, setScope] = useState('global');
  const [projects, setProjects] = useState([]);
  const [hooks, setHooks] = useState(settings?.hooks || {});
  const [projBusy, setProjBusy] = useState(false);
  const [projSaved, setProjSaved] = useState(false);
  const [open, setOpen] = useState({});
  const [adding, setAdding] = useState(null); // event name being added to
  const [newCmd, setNewCmd] = useState('');
  const [newMatcher, setNewMatcher] = useState('');
  const projSavedTimerRef = useRef(null);
  const projectsInflightRef = useRef(null);
  useEffect(() => () => clearTimeout(projSavedTimerRef.current), []);

  // 与侧栏项目列表同一口径:/api/projects 减去 hiddenProjects(用户在侧栏隐藏过的,
  // 如 CLI 在 Temp 等目录跑过留下的 hash 残留)。此前裸取且只在挂载取一次 → 隐藏的
  // Temp 冒出来、面板开着期间新加的项目看不到(用户实报两方向不一致)。
  // r370: 单飞去重（同时绑定 onFocus 与 onOpenChange 时不并发双发），finally 清空。
  const loadProjects = () => {
    if (projectsInflightRef.current) return projectsInflightRef.current;
    const req = Promise.all([
      fetch('/api/projects').then((r) => r.json()).catch(() => []),
      fetch('/api/prefs/hidden-projects').then((r) => r.json()).catch(() => ({ hidden: [] })),
    ]).then(([pd, hd]) => {
      const list = Array.isArray(pd) ? pd : (pd.projects || []);
      const hidden = new Set(Array.isArray(hd?.hidden) ? hd.hidden : []);
      setProjects(list.filter((p) => !hidden.has(p.hash)));
    }).catch(() => {}).finally(() => {
      projectsInflightRef.current = null;
    });
    projectsInflightRef.current = req;
    return req;
  };
  useEffect(() => { loadProjects(); }, []);

  // 两种作用域都走窄端点、挂载/切换时现读磁盘 —— 不依赖设置面板打开时的 settings 快照。
  // 全局若走整文件 PUT /settings,面板开着期间别处(切 provider/装插件/终端)写的字段会被
  // 旧快照带回=丢更新;窄端点读-合-写只动 hooks 键,与其它 settings 写操作互不影响。
  useEffect(() => {
    let cancelled = false;
    setProjBusy(true);
    const url = scope === 'global' ? '/api/global-hooks' : `/api/project-hooks?cwd=${encodeURIComponent(scope)}`;
    fetch(url)
      .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || r.status); return d; })
      .then((d) => { if (!cancelled) setHooks(d.hooks || {}); })
      .catch((e) => { if (!cancelled) { setHooks({}); confirmDialog('读取 hooks 失败：' + e.message); } })
      .finally(() => { if (!cancelled) setProjBusy(false); });
    return () => { cancelled = true; };
  }, [scope]);

  const persist = (next) => {
    setHooks(next);
    setProjBusy(true);
    const req = scope === 'global'
      ? fetch('/api/global-hooks', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hooks: next }) })
      : fetch('/api/project-hooks', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: scope, hooks: next }) });
    req
      .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || r.status); setProjSaved(true); clearTimeout(projSavedTimerRef.current); projSavedTimerRef.current = setTimeout(() => setProjSaved(false), 1500); })
      .catch((e) => confirmDialog('保存 hooks 失败：' + e.message))
      .finally(() => setProjBusy(false));
  };

  const removeHook = async (event, groupIdx, cmdIdx) => {
    if (!(await confirmDialog('删除这条 hook？', { danger: true }))) return;
    const next = { ...hooks };
    const groups = [...(next[event] || [])];
    const group = { ...groups[groupIdx] };
    group.hooks = (group.hooks || []).filter((_, i) => i !== cmdIdx);
    if (!group.hooks.length) groups.splice(groupIdx, 1);
    else groups[groupIdx] = group;
    if (groups.length) next[event] = groups; else delete next[event];
    persist(next);
  };

  const addHook = (event) => {
    if (!newCmd.trim()) return;
    const next = { ...hooks };
    next[event] = [
      ...(next[event] || []),
      { matcher: newMatcher, hooks: [{ type: 'command', command: newCmd }] },
    ];
    persist(next);
    setAdding(null); setNewCmd(''); setNewMatcher('');
  };

  const events = [...new Set([...Object.keys(hooks), ...HOOK_EVENTS])];

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <UiSelect
          data-testid="hooks-scope-select"
          aria-label="Hooks 作用域"
          size="sm"
          value={scope}
          onChange={setScope}
          onFocus={loadProjects}
          onOpenChange={(isOpen) => { if (isOpen) loadProjects(); }}
          options={[
            { value: 'global', label: '全局 — ~/.claude/settings.json（所有项目生效）' },
            ...projects.map((p) => ({ value: p.path, label: `项目 — ${p.path}` })),
          ]}
          className="flex-1 min-w-0 font-mono"
        />
      </div>
      {scope !== 'global' && (
        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
          写入 <code className="font-mono">{scope}/.claude/settings.json</code>，仅在该项目内生效。技能自带的 hook 若只需在此项目使用，在此处添加即可（全局同名 hook 无需重复）。
        </div>
      )}
      <div className="flex items-center justify-between text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">
        <span className="font-body">{Object.keys(hooks).length} 个事件已配置 hook</span>
        {(saving || projBusy) && <span className="font-mono">{scope === 'global' ? '保存中…' : '读写中…'}</span>}
        {(saved || projSaved) && <span className="font-mono text-success">已保存</span>}
      </div>
      {events.map((event) => {
        const groups = hooks[event] || [];
        const count = groups.reduce((n, g) => n + (g.hooks?.length || 0), 0);
        const isOpen = open[event];
        return (
          <div key={event} className="border border-canvas-deep rounded-lg overflow-hidden">
            <button onClick={() => setOpen({ ...open, [event]: !isOpen })}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-canvas-warm/60 text-left">
              {isOpen ? <ChevronDown size={14} className="text-ink-faint" /> : <ChevronRight size={14} className="text-ink-faint" />}
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-soft flex-1">{event}</span>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">{count}</span>
            </button>
            {isOpen && (
              <div className="border-t border-canvas-deep/35 px-3 py-2 space-y-1.5">
                {groups.map((g, gi) => (
                  (g.hooks || []).map((h, ci) => (
                    <div key={`${gi}-${ci}`} className="flex items-start gap-2 group">
                      {g.matcher && (
                        <span className="chip font-mono shrink-0 mt-0.5" title="matcher">{g.matcher}</span>
                      )}
                      <code className="flex-1 text-[length:var(--fs-ui)] text-ink-muted font-mono break-all leading-snug">{h.command}</code>
                      <button onClick={() => removeHook(event, gi, ci)} disabled={projBusy}
                        className="opacity-0 group-hover:opacity-100 p-1 hover:bg-error/15 rounded shrink-0 disabled:opacity-30"
                        title="删除">
                        <Trash2 size={14} className="text-error" />
                      </button>
                    </div>
                  ))
                ))}
                {adding === event ? (
                  <div className="space-y-1.5 pt-2 border-t border-canvas-deep/35">
                    <input value={newMatcher} onChange={(e) => setNewMatcher(e.target.value)}
                      placeholder="matcher (可选，如 Bash, '' 匹配全部)"
                      className="w-full bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono" />
                    <textarea value={newCmd} onChange={(e) => setNewCmd(e.target.value)}
                      placeholder="shell 命令"
                      className="w-full h-16 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono resize-none" />
                    <div className="flex gap-1.5">
                      <button onClick={() => addHook(event)} disabled={!newCmd.trim() || projBusy}
                        className="btn-accent text-[length:var(--fs-ui)] leading-[1.2] px-2.5 py-1">添加</button>
                      <button onClick={() => { setAdding(null); setNewCmd(''); setNewMatcher(''); }}
                        className="text-[length:var(--fs-ui)] leading-[1.2] px-2.5 py-1 text-ink-muted hover:text-ink">取消</button>
                    </div>
                  </div>
                ) : (
                  <button onClick={() => setAdding(event)}
                    className="text-[length:var(--fs-ui)] leading-[1.2] text-accent hover:underline flex items-center gap-1 font-body">
                    <Plus size={14} /> 新增 hook
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function JsonTab({ rawJson, setRawJson, onSave, onReset, saving, saved }) {
  return (
    <div className="space-y-3">
      <div className="text-[length:var(--fs-ui)] cg-tone-warn border rounded-lg p-2.5 font-body leading-snug space-y-1">
        <div className="flex items-start gap-1.5">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span>这是 <code className="font-mono">~/.claude/settings.json</code> 全文。保存=覆盖此处显示的所有字段；未保留或误删的 hooks / mcpServers / enabledPlugins 会随之移除。</span>
        </div>
        <div>编辑前先点右上角刷新，避免和切换 Provider / 模型选择器的写入冲突。一般场景建议使用对应专用分类页，不直接编辑此处。</div>
      </div>
      <textarea value={rawJson} onChange={(e) => setRawJson(e.target.value)}
        spellCheck={false}
        className="w-full h-[calc(var(--app-h,100dvh)*0.48)] min-h-[240px] bg-canvas-warm border border-canvas-deep rounded-lg p-3 text-[length:var(--fs-ui)] font-mono text-ink-soft resize-none focus:outline-none focus:border-accent/40 leading-relaxed" />
      <div className="flex gap-2">
        <button onClick={onSave} disabled={saving}
          className="btn-accent flex items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[1.2]">
          {saved ? <Check size={14} /> : <Save size={14} />}
          {saved ? '已保存' : saving ? '保存中…' : '保存'}
        </button>
        <button onClick={onReset}
          className="px-3 py-1.5 bg-canvas-warm text-ink-faint text-[length:var(--fs-ui)] leading-[1.2] font-body rounded-lg hover:text-ink-muted">重置</button>
        {/* 在文件管理器中定位 settings.json(macOS/Win 高亮该文件)。远程访问时作用在服务器本机。 */}
        <button onClick={() => fetch('/api/settings/reveal', { method: 'POST' }).catch(() => {})}
          title="在文件夹中显示 ~/.claude/settings.json"
          className="ml-auto flex items-center gap-1.5 px-3 py-1.5 bg-canvas-warm text-ink-faint text-[length:var(--fs-ui)] leading-[1.2] font-body rounded-lg hover:text-ink-muted">
          <FolderOpen size={14} />在文件夹中显示
        </button>
      </div>
    </div>
  );
}
