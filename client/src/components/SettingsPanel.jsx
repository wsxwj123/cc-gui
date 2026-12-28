import React, { useEffect, useState, useRef } from 'react';
import { Settings, Save, RefreshCw, AlertCircle, AlertTriangle, Check, Plus, Trash2, Pencil, X, ChevronDown, ChevronRight, ShieldCheck, ShieldAlert, ExternalLink, Eye, EyeOff, Search, FolderOpen, LogOut, Shield } from './Icon.jsx';
import { openExternalUrl } from '../utils/openExternal.js';
import { isTauri } from '../utils/pickDirectory.js';
import { CLOSE_BEHAVIOR_OPTIONS, fetchCloseBehavior, getCloseBehaviorHint, isMacPlatform, saveCloseBehavior, invokeQuitApp } from '../utils/closeBehavior.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { desktopNotifyEnabled, NOTIFY_PREF_KEY } from '../utils/desktopNotify.js';
import { copyText } from '../utils/clipboard.js';
import { useStore } from '../stores/sessionStore.js';
import {
  useUpdateStore,
  METHOD_LABEL,
  pickAssetForPlatform,
  describeAssetTarget,
} from '../stores/updateStore.js';
import { useOnboardingStore } from '../stores/onboardingStore.js';
import { findLoadedSession, resolveLatestSessionTitle } from '../utils/sessionTitle.js';
import { useXsEnabled, useXsGuardFailureAt, useXsStoredUnfinished, useXsAutoPaused, useXsAutoUsed, useXsAutoLimit, loadXsConfig, setXsEnabled, clearXsStored, resumeXsAuto } from '../utils/xsession.js';
import EnvCheckPanel from './EnvCheckPanel.jsx';
import DiagnosticsSection from './DiagnosticsSection.jsx';
import TunnelSection from './TunnelSection.jsx';
import RemoteHostsSection from './RemoteHostsSection.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { validatePermissionRule, classifyRuleForBadge } from '../../../server/utils/permission-rule-validate.js';
import { syncMediaLyricsEnabled, subscribeMediaLyricsEnabled } from '../utils/mediaBridge.js';
// R44:进程管理入口自坞 rail 收进本面板(高级 tab 内嵌),复用同一组件、不复制。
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
    <span className={`shrink-0 text-[0.6875rem] leading-none px-1 py-0.5 rounded border font-body ${cls}`} title="该设置的生效时机">
      {label}
    </span>
  );
}

// 设置搜索索引:纯前端按标题/关键词匹配,命中后切到对应 tab 并滚动高亮该设置组
// (与顶栏「更新」按钮跳转同一 id+ring 机制)。新增设置组时在此登记。
// P1.4 重组:原 overview 拆散到 通用(general)/会话(session)/Provider(provider);
// json+storage 合并为 高级(advanced)。id 不变,老跳转链(gui-update/cc-update 等)
// 经 tabOf() 自动落到新 tab。P2.3:外观 tab 已删,外观项统一在顶栏「主题」弹层。
const SETTINGS_INDEX = [
  { id: 'gui-update', tab: 'general', title: 'GUI 版本与更新', keys: 'update 升级 版本 检查更新 下载' },
  { id: 'cc-update', tab: 'general', title: 'Claude Code CLI 更新 / 切换', keys: 'cli claude npm 原生 安装 版本 路径' },
  { id: 'set-fda', tab: 'general', title: '完全磁盘访问 (FDA)', keys: 'fda 磁盘 授权 权限 macos' },
  { id: 'set-display-name', tab: 'general', title: '称呼', keys: '称呼 名字 昵称 问候 首页 name greeting' },
  { id: 'set-chat-avatar', tab: 'general', title: '对话显示 · 显示对话头像', keys: '头像 avatar 对话显示 极简 显示对话头像' },
  { id: 'set-close-behavior', tab: 'general', title: '关闭窗口行为', keys: '关闭 最小化 退出 窗口 托盘 tray 通知区 菜单栏' },
  { id: 'set-desktop-notify', tab: 'general', title: '桌面通知', keys: '通知 提醒 系统通知 notification 后台 等待' },
  { id: 'set-screenshot-hotkey', tab: 'general', title: '全局截图热键', keys: '截图 热键 快捷键 screenshot hotkey 屏幕录制' },
  // r64 genui:落 general(=面板打开时的默认 tab)。分组归属方案没规定,但 INTERFACE §9.7
  // 定的定位路径是「Cmd/Ctrl+0 → 搜索框输入 genui → 区块出现」;搜索框今天只列结果、
  // 要点一下才跳 tab,而"只加锚不改既有控件行为"是硬规矩(§9.3),所以让区块本来就在
  // 默认 tab 里,这条路径才无条件成立。
  { id: 'set-genui', tab: 'general', title: '生成式界面（cgui-ui）', keys: 'genui cgui-ui dsh-ui 生成式 界面 组件 渲染 图表 表单 技能 skill' },
  { id: 'set-media-lyrics', tab: 'general', title: '允许联网获取同步歌词（lrclib.net）', keys: '歌词 lrclib 音乐 媒体 滚动歌词 同步歌词 lyrics media music' },
  { id: 'set-persistent-chat', tab: 'session', title: '会话常驻进程', keys: '常驻 复用 冷启动 进程 persistent 缓存 空闲 回收 idle keepalive' },
  { id: 'set-stall-timeout', tab: 'session', title: '静默超时', keys: '静默 超时 看门狗 stall timeout watchdog 上游 无输出 卡住 子代理 结束 回合 提示' },
  { id: 'set-prompt-suggestions', tab: 'session', title: '输入预测', keys: '预测 建议 suggestion 输入 自动 第三方 费用' },
  { id: 'set-image-inline', tab: 'session', title: '发送时直接带上图片', keys: '图片 附件 看不到图 没有图片 截图 上传 发送 256KB image attachment inline' },
  { id: 'set-worktree-visibility', tab: 'session', title: '显示 worktree 工作区', keys: 'worktree 工作树 项目 列表 隐藏 显示 分支' },
  { id: 'set-restore-last', tab: 'session', title: '启动时恢复上次会话', keys: '启动 恢复 上次 会话 Home 首页 restore' },
  { id: 'set-max-budget', tab: 'session', title: '对话花费上限', keys: '花费 预算 budget 成本 上限 美元' },
  { id: 'set-prompt-snapshot', tab: 'session', title: '缓存优化', keys: '缓存 cache 前缀 动态 快照 snapshot 系统提示 carved slate toolsearch 工具搜索 mcp 阻塞 连接 nonblocking' },
  { id: 'set-disable-response-compression', tab: 'session', title: '禁用模型响应压缩', keys: '压缩 compression gzip 代理 截断 中转 CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION' },
  { id: 'set-auto-compact', tab: 'session', title: '自动压缩窗口', keys: '压缩 compact token 上下文 窗口' },
  { id: 'set-small-fast-model', tab: 'session', title: '轻量快速模型', keys: '模型 标题 haiku 快速 small fast' },
  { id: 'set-xsession', tab: 'session', title: '跨会话消息', keys: '跨会话 消息 转发 卡片 其它会话 sendmessage 原生 引导 xsession' },
  // 修正批#7:Provider tab 已删——管理迁独立弹窗(顶栏 Provider 切换卡片底部「管理」
  // 打开;手机在 Provider/模型合并入口页内),设置里不再留双入口。环境变量编辑器迁 高级。
  { id: 'set-env-editor', tab: 'advanced', title: '环境变量', keys: 'env 变量 environment anthropic provider' },
  { id: 'set-env-check', tab: 'env', title: '环境检查(node / claude / python / git / uv)', keys: '环境 依赖 node python git uv 安装' },
  { id: 'set-diagnostics', tab: 'env', title: '配置诊断与连通性（claude doctor / CLAUDE_CONFIG_DIR / 损坏配置）', keys: '诊断 doctor 连通性 connectivity CLAUDE_CONFIG_DIR 损坏 broken agent skill hook' },
  { id: 'set-request-traces', tab: 'env', title: '模型 API 请求诊断追踪（本地代理 / TTFB / 脱敏导出）', keys: '请求追踪 诊断追踪 trace 代理 proxy ttfb 缓存 failover 导出 api' },
  { id: 'set-permissions', tab: 'permissions', title: '权限规则(允许 / 询问 / 拒绝)', keys: 'permissions allow ask deny 权限 规则 工具 mcp 参数' },
  { id: 'set-third-party-auto', tab: 'permissions', title: '第三方 provider 的自动档', keys: 'auto 自动 审核 审核模型 第三方 provider 分类器 classifier sonnet 不可用' },
  { id: 'set-hooks', tab: 'hooks', title: 'Hooks 钩子脚本', keys: 'hooks 钩子 脚本 事件' },
  { id: 'set-json', tab: 'advanced', title: '原始配置 settings.json', keys: 'json 原始 配置 settings' },
  { id: 'set-storage', tab: 'advanced', title: '会话记录备份清理', keys: '存储 备份 bak histbak 会话记录 清理 磁盘 空间' },
  // R44:进程管理收进设置(坞 rail 里不再有它那枚按钮)。进索引 → 搜索框输入「进程」可直达。
  { id: 'set-processes', tab: 'advanced', title: '进程管理 / 停止', keys: '进程 process 停止 kill pid cpu 内存 命令行 后台 claude' },
  { id: 'set-tunnel', tab: 'network', title: '加密公网隧道（手机远程访问 / 二维码）', keys: '隧道 tunnel cloudflared 公网 手机 远程 二维码 qrcode 强口令 紧急关停 会话 审计' },
  { id: 'set-remote-hosts', tab: 'network', title: '远程主机 SSH 管理', keys: '远程主机 remote host ssh 私钥 终端 探测 known_hosts agent 开发机' },
  { id: 'set-network', tab: 'network', title: '局域网访问与端口', keys: '网络 局域网 lan 密码 端口 手机 tailscale 远程' },
];
// 文案改名(用户指定):general tab 显示名「通用」→「更新」;id/tabOf 兼容映射不动
// (顶栏更新按钮 jumpToUpdate 缺省仍落本 tab)。
// P2.3:「外观」tab 删除 —— 与顶栏「主题」弹层重复(双入口);对话区背景等非重复项
// 一并迁入主题弹层(App.jsx ThemeAppearanceBody),外观相关设置单一入口 = 顶栏主题按钮。
const TAB_LABELS = {
  general: '更新', session: '会话',
  env: '环境', permissions: '权限', hooks: 'Hooks', network: '网络', advanced: '高级',
};
// 老代码/事件链按 section id 跳转时不带 tab(如顶栏更新按钮传 'gui-update')→ 从索引反查。
const tabOf = (section) => SETTINGS_INDEX.find((it) => it.id === section)?.tab || 'general';

// 修正批#7:providerSlot 已删——ProviderManager 不再进设置(独立弹窗/手机全屏页承载)。
export function SettingsPanel() {
  const [settings, setSettings] = useState(null);
  const [rawJson, setRawJson] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('general'); // P1.4:9 tab,见 TAB_LABELS
  // 「已保存」提示与滚动高亮环的短定时器统一登记,卸载 cleanup 全清——面板在倒计时
  // 期间被关闭时,不再对已卸载组件 setState(React 警告 + 高亮环残留)。
  const timersRef = useRef(new Set());
  useEffect(() => () => { for (const t of timersRef.current) clearTimeout(t); timersRef.current.clear(); }, []);
  const later = (fn, ms) => {
    const t = setTimeout(() => { timersRef.current.delete(t); fn(); }, ms);
    timersRef.current.add(t);
  };
  // 「已保存」提示独立 ref:连续两次保存要重置倒计时(清旧再设),later() 进 Set 做不到
  // 定点清除——旧 timer 会按原时刻提前灭掉第二次的提示。
  const savedTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(savedTimerRef.current), []);

  const fetchSettings = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) throw new Error(`加载设置失败 (HTTP ${res.status})`);
      const data = await res.json();
      setSettings(data);
      setRawJson(JSON.stringify(data, null, 2));
    } catch (err) { setError(err.message); }
    setLoading(false);
  };

  useEffect(() => { fetchSettings(); }, []);

  // 外部改 settings.json(cc switch / 手改)→ 后端 file-watcher 广播 provider-change →
  // useWebSocket 转成 window 'cgui:provider-change' 事件 → 这里自动重拉显示,无需手点重载。
  // 硬边界:用户正在 JSON tab 编辑草稿(dirty)时不重拉,否则吞掉未保存编辑。
  // dirty 判据 = rawJson 与已加载 settings 的序列化不一致(JSON tab 直接改 rawJson)。
  const dirtyRef = useRef(false);
  dirtyRef.current = settings != null && rawJson !== JSON.stringify(settings, null, 2);
  useEffect(() => {
    const onExternalChange = () => { if (!dirtyRef.current) fetchSettings(); };
    window.addEventListener('cgui:provider-change', onExternalChange);
    return () => window.removeEventListener('cgui:provider-change', onExternalChange);
  }, []);

  // 切 tab + 滚动高亮指定设置组(id + ring,80ms 等目标 tab 挂载)。
  // 顶栏「更新」跳转与下方设置搜索共用。tabId 缺省从 SETTINGS_INDEX 反查(老事件链只传 id)。
  const jumpToSection = (section, tabId) => {
    if (!section) return;
    setTab(tabId || tabOf(section));
    later(() => {
      const el = document.getElementById(section);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('ring-2', 'ring-accent', 'ring-offset-2', 'rounded-lg');
      later(() => el.classList.remove('ring-2', 'ring-accent', 'ring-offset-2'), 2000);
    }, 80);
  };
  const jumpRef = useRef(jumpToSection);
  jumpRef.current = jumpToSection;

  // CJ-2:从顶栏「更新」按钮 / 弹窗"前往更新"跳转过来 → 切到 overview 并滚动高亮对应更新区
  // (gui-update / cc-update)。window.__cguiSettingsJump 兜底:点击早于本面板挂载时从这读。
  useEffect(() => {
    if (window.__cguiSettingsJump) { const s = window.__cguiSettingsJump; window.__cguiSettingsJump = null; jumpRef.current(s); }
    const onJump = (e) => { window.__cguiSettingsJump = null; jumpRef.current(e?.detail?.section); };
    window.addEventListener('cgui:settings-jump', onJump);
    return () => window.removeEventListener('cgui:settings-jump', onJump);
  }, []);

  // 设置搜索:按标题/关键词匹配 SETTINGS_INDEX,点结果跳转并高亮。纯前端锚点,不做全文索引。
  const [searchQ, setSearchQ] = useState('');
  const q = searchQ.trim().toLowerCase();
  const searchHits = q ? SETTINGS_INDEX.filter((it) => (it.title + ' ' + it.keys).toLowerCase().includes(q)) : [];

  // Persist either an arbitrary object (Hooks tab) or the raw JSON (JSON tab).
  const save = async (next) => {
    setSaving(true); setError(null);
    try {
      let body;
      if (next !== undefined) {
        body = next;
      } else {
        // JSON tab:发的是整份全文,带 _replace 标记让服务端整份替换写入——否则服务端按
        // 补丁浅合并,用户删掉的顶层键(hooks 等)会被磁盘旧值合并复活,表现为保存后还原。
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
      // 失败响应体是 {error} 不是 settings——不检查就 setSettings 会把它当快照:权限/概览
      // 全空、"settings 未加载拒写"守卫被 truthy 的 {error} 绕过,后续保存=真丢数据(审计#4)。
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setSettings(data); setRawJson(JSON.stringify(data, null, 2));
      // r290: 打包应用可能关闭 file-watcher，修改自动压缩窗口/环境变量/整份配置后主动通知刷新窗口分母缓存。
      if (body && (Object.prototype.hasOwnProperty.call(body, 'autoCompactWindow')
        || Object.prototype.hasOwnProperty.call(body, 'env')
        || body._replace === true)) {
        try { window.dispatchEvent(new CustomEvent('cgui:provider-change')); } catch {}
      }
      setSaved(true); clearTimeout(savedTimerRef.current); savedTimerRef.current = setTimeout(() => setSaved(false), 1800);
    } catch (err) { setError(err.message); }
    setSaving(false);
  };

  // env 单键补丁(改/增/删一个环境变量):走 /api/settings-env 现读-逐键改,不整包发快照
  // env(否则面板开着期间 provider 切换写的 env 被旧快照顶掉)。响应=整份最新 settings。
  const envPatch = async (patch) => {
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
      setRawJson(JSON.stringify(base, null, 2));
      return base;
    });
    setSaved(true);
    clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSaved(false), 1800);
  };

  if (loading) {
    return <div className="flex items-center justify-center py-12"><RefreshCw size={16} className="text-ink-faint animate-spin" /></div>;
  }

  return (
    <div className="px-4 py-4 space-y-4 overflow-y-auto h-full">
      <div className="flex items-center gap-1 flex-wrap border-b border-canvas-deep -mx-4 px-4 pb-2">
        {Object.entries(TAB_LABELS).map(([id, label]) => (
          // 修正批#7:原 T5#1 Provider 表单脏数据切 tab 守卫已删——表单随 Provider tab
          // 迁出设置(守卫改由 ProviderManagerModal 的关闭路径承担)。
          <button key={id} onClick={() => setTab(id)}
            className={`text-[0.75rem] px-2.5 py-1 rounded font-body transition-colors ${tab === id ? 'bg-accent/15 text-accent' : 'text-ink-muted hover:text-ink'}`}>
            {label}
          </button>
        ))}
        <button onClick={fetchSettings} className="ml-auto p-1 text-ink-faint hover:text-ink" title="重新加载">
          <RefreshCw size={12} />
        </button>
      </div>

      {/* 设置搜索:输入关键词 → 列出匹配的设置组,点击切 tab 并滚动高亮 */}
      <div>
        {/* icon+input 单独包一层 relative:否则 relative 同时含下方结果列表时,图标 top-1/2 会落到整块中心(输入框下方) */}
        <div className="relative">
          <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
          <input
            data-testid="settings-search"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder="搜索设置(如:压缩 / 密码 / 更新)…"
            className="w-full bg-canvas-warm border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-[0.8125rem] text-ink placeholder-ink-faint font-body focus:outline-none focus:border-accent/40"
          />
        </div>
        {q && (
          <div className="mt-1.5 border border-canvas-deep rounded-lg overflow-hidden divide-y divide-canvas-deep/60">
            {searchHits.length === 0 && (
              <div className="px-3 py-2 text-[0.75rem] text-ink-faint font-body">没有匹配的设置项</div>
            )}
            {searchHits.map((it) => (
              <button key={it.id}
                onClick={() => { setSearchQ(''); jumpToSection(it.id, it.tab); }}
                className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-canvas-warm transition-colors">
                <span className="flex-1 text-[0.8125rem] text-ink font-body">{it.title}</span>
                <span className="shrink-0 text-[0.75rem] text-ink-faint font-body">{TAB_LABELS[it.tab] || it.tab}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className="flex items-center gap-2 text-xs text-error bg-error-subtle rounded-lg p-2.5">
          <AlertCircle size={13} /><span className="font-body">{error}</span>
        </div>
      )}

      {tab === 'general' && <GeneralTab settings={settings} />}
      {tab === 'session' && <SessionTab settings={settings} onSave={save} onEnvPatch={envPatch} saving={saving} />}
      {tab === 'env' && (
        <div className="space-y-3">
          <div id="set-env-check"><EnvCheckPanel asModal={false} /></div>
          <div id="set-diagnostics" className="settings-group-card">
            <DiagnosticsSection />
          </div>
        </div>
      )}
      {tab === 'permissions' && (
        <>
          <div id="set-permissions"><PermissionsTab settings={settings} onPermissionsUpdated={handlePermissionsUpdated} saving={saving} saved={saved} /></div>
          <div id="set-third-party-auto" className="mt-4"><ThirdPartyAutoSection /></div>
        </>
      )}
      {tab === 'hooks' && (
        <div id="set-hooks"><HooksTab settings={settings} onSave={save} saving={saving} saved={saved} /></div>
      )}
      {tab === 'network' && <NetworkSettingsContainer />}
      {tab === 'advanced' && (
        <div className="space-y-3">
          {/* 修正批#7:环境变量编辑器自原 Provider tab 迁入(该 tab 已删,provider 相关
              env 键切 provider 时由服务端写,这里是手动兜底编辑口)。
              用户要求置顶:原来排在 settings.json 全文编辑器和存储清理之后,要翻很久才够得着,
              而它是本 tab 唯一的高频编辑项。 */}
          <div>
            <EnvVarsSection settings={settings} onEnvPatch={envPatch} saving={saving} />
          </div>
          <div id="set-json" className="settings-group-card">
            <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body mb-2">原始配置 settings.json</div>
            <JsonTab rawJson={rawJson} setRawJson={setRawJson} onSave={() => save()}
              onReset={() => { setRawJson(JSON.stringify(settings, null, 2)); setError(null); }}
              saving={saving} saved={saved} />
          </div>
          <div id="set-storage" className="settings-group-card">
            <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body mb-2">存储清理</div>
            <StorageTab />
          </div>
          {/* R44:进程管理自坞 rail 迁入(能力原样保留,只挪入口):直接内嵌同一个
              ProcessPanel 组件(不复制)。embedded 去掉它自带的 padding/滚动容器,
              由本 tab 的滚动条承担。Cmd/Ctrl+7 仍可单独把面板开到右侧。 */}
          <div id="set-processes" className="settings-group-card">
            <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body mb-2">进程管理 / 停止</div>
            <ProcessPanel embedded />
          </div>
        </div>
      )}
    </div>
  );
}

// r335: 网络设置容器 —— 本机展示加密公网隧道 + 远程主机 SSH + 局域网配置；远端访问展示只读隔离提示与退出登录。
function NetworkSettingsContainer() {
  const [authState, setAuthState] = useState(() => window.__cguiRemoteAuth || null);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch('/api/auth-status', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (alive) {
          window.__cguiRemoteAuth = {
            isLocal: d.isLocal !== false,
            viaTunnel: Boolean(d.viaTunnel),
            required: Boolean(d.required),
            accessProfile: d.accessProfile || null,
          };
          setAuthState(d);
        }
      })
      .catch(() => { if (alive) setAuthState((cur) => cur || { isLocal: true }); });
    return () => { alive = false; };
  }, []);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await fetch('/api/logout', { method: 'POST' });
    } catch {}
    window.dispatchEvent(new CustomEvent('cgui:remote-logout'));
  };

  if (!authState) {
    return <div className="py-8 flex justify-center"><RefreshCw size={14} className="animate-spin text-ink-faint" /></div>;
  }

  if (authState.isLocal === false) {
    return (
      <div className="space-y-3" data-testid="network-remote-readonly-card">
        <div className="settings-group-card space-y-2.5">
          <div className="flex items-center gap-2 text-[13px] font-medium text-ink font-body">
            <Shield size={14} className="text-accent shrink-0" />
            <span>网络与远程主机设置仅限电脑本机操作</span>
          </div>
          <p className="text-[11.5px] text-ink-muted font-body leading-relaxed">
            当前正通过{authState.viaTunnel ? '公网加密隧道' : '局域网'}远程访问。出于安全隔离策略，公网隧道启停、强口令管理、远程 SSH 主机与本机监听绑定均禁止在远端修改，请回到电脑本机操作。
          </p>
          {authState.accessProfile && (
            <div className="text-[11px] text-ink-soft font-body">
              当前公网访问模式：<span className="font-mono text-ink">{authState.accessProfile}</span>
            </div>
          )}
          <div className="pt-1">
            <button
              type="button"
              data-testid="remote-logout-btn"
              disabled={loggingOut}
              onClick={handleLogout}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[12px] text-error font-body disabled:opacity-50"
            >
              <LogOut size={12} />
              {loggingOut ? '退出中…' : '退出登录'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div id="set-tunnel" className="settings-group-card">
        <TunnelSection />
      </div>
      <div id="set-remote-hosts" className="settings-group-card">
        <RemoteHostsSection />
      </div>
      <div id="set-network" className="settings-group-card">
        <div className="text-[10px] text-ink-faint uppercase tracking-wider font-body mb-2">局域网访问与端口</div>
        <NetworkTab />
      </div>
    </div>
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
        <div className="flex items-start gap-2 text-[0.75rem] cg-tone-err border rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>
            配置中已开启局域网访问,但<b>未设置访问密码</b>,启动时已安全回落到仅本机(0.0.0.0 无密码不允许绑定)。
            在下方输入访问密码并点「保存」,再点「重启 / 应用绑定」即可恢复局域网访问。
          </span>
        </div>
      )}
      {cfg.defaultPassword && (
        <div className="flex items-start gap-2 text-[0.75rem] cg-tone-warn border rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>
            局域网访问已默认开启,{cfg.defaultPasswordPlain
              ? <>本机随机默认密码是 <b className="font-mono select-all bg-transparent border border-[var(--cg-warn-border)] px-1 rounded">{cfg.defaultPasswordPlain}</b>(手机/其它设备连接时输入这个)。</>
              : <>已生成随机默认密码。出于安全,明文仅在<b>电脑本机</b>的「通用 → 网络」页显示,远程设备上不显示——请到电脑上查看,或在下方直接改成新密码。</>}
            这是自动生成的临时密码,<b>建议在下方改成自己好记的强密码</b>;若只在本机用,可取消下方「局域网访问」勾选并重启回到仅本机。
          </span>
        </div>
      )}
      <div className="text-[0.75rem] text-ink-muted font-body">
        当前绑定：<span className="font-mono text-ink">{cfg.host}:{cfg.port}</span>
        <span className="ml-2">{cfg.lanMode ? '（局域网可访问）' : '（仅本机）'}</span>
        {cfg.hasPassword && <span className="ml-2 text-success">· 已设访问密码</span>}
      </div>

      <label className="flex items-start gap-3 cursor-pointer">
        <input type="checkbox" checked={lanOn} onChange={(e) => setLanOn(e.target.checked)} className="mt-0.5" />
        <div>
          <div className="text-[0.8125rem] text-ink font-body font-medium flex items-center gap-1.5">{lanOn ? '局域网访问：开启（绑定 0.0.0.0）' : '开启局域网访问（绑定 0.0.0.0）'}<EffectBadge level="restart" /></div>
          <div className="text-[0.75rem] text-ink-faint font-body">关闭=保存后回到仅本机 127.0.0.1；开启后同局域网 / Tailscale 设备（含手机）凭密码访问下方地址。</div>
        </div>
      </label>

      {lanOn && (
        <div className="space-y-1.5">
          <div className="text-[0.8125rem] text-ink-soft font-body">
            访问密码 {cfg.hasPassword ? <span className="text-ink-faint">（已设置，留空＝不修改）</span> : <span className="text-error">（必填，至少 6 位）</span>}
          </div>
          <div className="relative">
            <input type={showPwd ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
              placeholder={cfg.hasPassword ? '••••（留空保持原密码）' : '设置访问密码'}
              className="w-full px-3 py-2 pr-10 text-[0.8125rem] font-body border border-canvas-deep rounded-lg bg-canvas text-ink focus:outline-none focus:border-accent" />
            <button type="button" onClick={() => setShowPwd((v) => !v)}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-ink-faint hover:text-ink"
              title={showPwd ? '隐藏密码' : '显示密码'}>
              {showPwd ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2">
        <span className="text-[0.8125rem] text-ink-soft font-body flex items-center gap-1.5">端口<EffectBadge level="restart" /></span>
        <input type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)}
          className="w-24 px-2 py-1 text-[0.8125rem] font-mono border border-canvas-deep rounded bg-canvas text-ink" />
      </div>

      {lanOn && lanAddr && (
        <div className="text-[0.75rem] text-ink-muted font-body">
          局域网地址：<span className="font-mono text-accent">{lanAddr}</span>
          {cfg.lanIps.length > 1 && <span className="text-ink-faint"> （共 {cfg.lanIps.length} 个网卡，按需选用）</span>}
        </div>
      )}

      {lanOn && (
        <div className="flex items-start gap-2 text-[0.75rem] text-ink-soft bg-canvas-warm rounded-lg p-2.5 font-body leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0 text-accent" />
          <span>外部访问需密码登录；本机 127.0.0.1 始终免密。注意裸局域网 HTTP 下密码为明文传输——<b>优先走 Tailscale（已加密），勿暴露到公网或公共 WiFi</b>。</span>
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <button onClick={save} disabled={saving || needPassword}
          className="btn-accent flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem] font-body disabled:opacity-50">
          <Save size={12} />{saving ? '保存中…' : '保存'}
        </button>
        <button onClick={restart} disabled={restarting || !cfg.canRestart}
          className="flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem] font-body rounded-lg border border-canvas-deep text-ink-soft hover:bg-canvas-warm disabled:opacity-50">
          <RefreshCw size={12} className={restarting ? 'animate-spin' : ''} />{restarting ? '重启中…' : '重启 / 应用绑定'}
        </button>
        {msg && <span className="text-[0.75rem] text-success font-body">{msg}</span>}
        {err && <span className="text-[0.75rem] text-error font-body">{err}</span>}
      </div>
      <p className="text-[0.75rem] text-ink-faint font-body">
        配置写入 <span className="font-mono">~/.claude-gui/network.json</span>。
        {cfg.canRestart
          ? '点「重启 / 应用绑定」即可生效：GUI 双击启动走运行时切换（不重启进程，页面会自动刷新重连），命令行守护脚本走整进程重启。注：GUI 双击启动下改「端口」需重装应用才生效（只切换局域网开关可即时生效）。'
          : '当前未用守护脚本或 GUI 启动，「重启」不可用——请用项目根目录的 gui.command 启动 GUI。'}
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
const HISTBAK_TAG = 'text-[0.75rem] leading-4 px-1.5 rounded border font-body shrink-0';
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
      className={`text-[0.75rem] font-body leading-relaxed rounded-md border px-2.5 py-1.5 ${notice.isError ? 'bg-error/10 border-error/20 text-error' : 'bg-canvas-warm border-canvas-deep text-ink-muted'}`}>
      {notice.text}
    </div>
  );

  if (!data) {
    return (
      <div className="space-y-3">
        {noticeEl}
        <div className="flex items-center gap-2 rounded-lg border border-error/20 bg-error/10 px-3 py-2.5">
          <AlertCircle size={13} className="text-error shrink-0" />
          <div data-testid="histbak-error" className="flex-1 min-w-0 text-[0.8125rem] text-error font-body break-all">
            {loadError || '读取备份列表失败'}
          </div>
          <button onClick={refresh}
            className="text-[0.75rem] px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm font-body inline-flex items-center gap-1 shrink-0">
            <RefreshCw size={11} /> 重试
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
      <div data-testid="histbak-rules" className="text-[0.75rem] text-ink-faint font-body leading-relaxed bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 space-y-1">
        <p><b>这是什么:</b>回退、压缩片段、体检与清理、去掉思考块等操作改写会话记录之前,会把整份会话记录复制一份,放在会话记录所在的目录里(文件名含 <code className="font-mono">.histbak-</code> 或 <code className="font-mono">.bak</code>)。</p>
        <p><b>自动清理:</b>{`只保留 ${maxAgeDays} 天内的,每个会话最多保留最近 ${maxPerSession} 份;会话记录已不在的,它的备份也会删除;删除会话时,它的备份一并删除。应用启动后清理一次,运行期间定时检查。文件名以 `}<code className="font-mono">.jsonl.bak</code> 结尾的不自动清理,只能在这里手动删除。</p>
        <p><b>这里的删除是直接删除,不进废纸篓,删了找不回;</b>不影响会话记录本身。</p>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div data-testid="histbak-summary" className="text-xs text-ink-muted font-body">
          共 <span className="font-mono text-ink">{totalCount}</span> 份备份 · 占用 <span className="font-mono text-ink">{fmtBytes(num(data.totalBytes))}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={refresh} disabled={!!deleting || loading}
            className="text-[0.75rem] px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm font-body inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed">
            <RefreshCw size={11} className={loading ? 'animate-spin' : ''} /> 刷新
          </button>
          <button data-testid="histbak-delete-all" onClick={deleteAll} disabled={!!deleting || totalCount === 0}
            className="text-[0.75rem] px-2.5 py-1 rounded bg-error/10 text-error hover:bg-error/15 font-body inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed">
            {deleting === 'all' ? <RefreshCw size={11} className="animate-spin" /> : <Trash2 size={11} />} 全部清理
          </button>
        </div>
      </div>

      {skippedParts.length > 0 && (
        <div className="flex items-start gap-1.5 text-[0.75rem] text-ink-muted font-body">
          <AlertCircle size={12} className="shrink-0 mt-px text-ink-faint" />
          <span data-testid="histbak-skipped">{`${skippedParts.join(';')},未列出`}</span>
        </div>
      )}

      {noticeEl}

      {rows.length === 0 ? (
        <p data-testid="histbak-empty" className="text-xs text-ink-faint font-body py-6 text-center">没有会话记录备份</p>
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
                  <div className="text-[0.8125rem] text-ink font-body flex items-center gap-1.5 min-w-0">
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
                  <div data-testid="histbak-meta" className="text-[0.75rem] text-ink-faint font-mono mt-0.5 truncate">
                    {`${sessionId.slice(0, 8)} · ${when}`}
                  </div>
                </div>
                <div data-testid="histbak-size" className="text-[0.75rem] text-ink-muted font-mono shrink-0">{`${count} 份 · ${fmtBytes(bytes)}`}</div>
                <button data-testid="histbak-delete-one" onClick={() => deleteOne(projectHash, sessionId, count, bytes, plainBaks)} disabled={!!deleting}
                  className="p-1 rounded hover:bg-error/10 text-ink-faint hover:text-error shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                  title="删除这个会话的全部备份">
                  {deleting === key ? <RefreshCw size={12} className="animate-spin" /> : <Trash2 size={12} />}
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
      <div className="text-[0.75rem] text-ink-faint font-body leading-relaxed bg-canvas-warm border border-canvas-deep rounded-lg p-2.5 break-words">
        <b>这是什么：</b>停用前每次发消息前存下的整目录快照，存在 <code className="font-mono">~/.claude/gui/checkpoints</code>（Windows 在 <code className="font-mono">%USERPROFILE%\.claude\gui\checkpoints</code>）。现在文件还原改用命令行自己的备份，不再新建这类快照，旧快照也不会自动删除。
        <br /><b>删了有什么影响：</b>只是没法再用它们恢复，<b>不影响当前对话、已有文件和命令行自己的备份</b>。
      </div>

      <div className="flex items-center justify-between">
        <div className="text-xs text-ink-muted font-body">
          共 <span className="font-mono text-ink">{data.sessions.length}</span> 个会话 · 占用 <span className="font-mono text-ink">{fmtBytes(data.totalBytes)}</span>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => { setNativeError(''); fetchStats(); }} disabled={busy}
            className="text-[0.75rem] px-2 py-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm font-body inline-flex items-center gap-1">
            <RefreshCw size={11} /> 刷新
          </button>
          <button onClick={deleteAll} disabled={busy || data.sessions.length === 0}
            className="text-[0.75rem] px-2.5 py-1 rounded bg-error/10 text-error hover:bg-error/15 font-body inline-flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed">
            <Trash2 size={11} /> 一键清理
          </button>
        </div>
      </div>

      {data.sessions.length === 0 ? (
        <p className="text-xs text-ink-faint font-body py-6 text-center">没有回滚点占用</p>
      ) : (
        <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
          {data.sessions.map((s) => (
            <div key={s.sessionId} className="flex items-center gap-3 px-3 py-2.5">
              <div className="flex-1 min-w-0">
                <div className="text-[0.8125rem] text-ink font-body truncate">{s.title || s.sessionId}</div>
                {(s.title || checkpointCountKnown(s)) && (
                  <div className="text-[0.75rem] text-ink-faint font-mono mt-0.5 truncate">
                    {s.title ? s.sessionId : `${s.count} 个快照`}
                  </div>
                )}
              </div>
              <div className="text-[0.75rem] text-ink-muted font-mono shrink-0">
                {s.title && checkpointCountKnown(s) ? `${s.count} 条 · ` : ''}{fmtBytes(s.bytes)}
              </div>
              <button onClick={() => deleteOne(s)} disabled={busy}
                className="p-1 rounded hover:bg-error/10 text-ink-faint hover:text-error shrink-0"
                title="删除该会话的全部回滚点">
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="border-t border-canvas-deep/35 pt-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-ink font-body">已删会话遗留的命令行原生备份</div>
            <div className="text-[0.75rem] text-ink-faint font-body mt-0.5 break-words">
              位于 <code className="font-mono break-all">~/.claude/file-history</code>，仅列出对应会话已删除且当前未在使用的遗留目录。
            </div>
          </div>
          {nativeData.sessions.length > 0 && (
            <button onClick={deleteNativeAll} disabled={busy}
              className="text-[0.75rem] px-2.5 py-1 rounded bg-error/10 text-error hover:bg-error/15 font-body inline-flex items-center gap-1 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed">
              <Trash2 size={11} /> 一键清理
            </button>
          )}
        </div>

        {nativeError && (
          <div className="text-[0.75rem] text-error bg-error/10 border border-error/20 rounded-lg px-2.5 py-1.5 font-body">
            {nativeError}
          </div>
        )}

        {nativeData.sessions.length === 0 ? (
          <p className="text-[0.75rem] text-ink-faint font-body py-2">没有已删会话遗留的原生备份</p>
        ) : (
          <>
            <div className="text-xs text-ink-muted font-body">
              共 <span className="font-mono text-ink">{nativeData.sessions.length}</span> 个遗留目录 · 占用 <span className="font-mono text-ink">{fmtBytes(nativeData.totalBytes)}</span>
            </div>
            <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
              {nativeData.sessions.map((s) => (
                <div key={s.sessionId} className="flex items-center gap-3 px-3 py-2.5">
                  <div className="flex-1 min-w-0">
                    <div className="text-[0.75rem] text-ink font-mono truncate">{s.sessionId}</div>
                    <div className="text-[0.75rem] text-ink-faint font-body mt-0.5">{s.fileCount} 个备份文件</div>
                  </div>
                  <div className="text-[0.75rem] text-ink-muted font-mono shrink-0">{fmtBytes(s.bytes)}</div>
                  <button onClick={() => deleteNativeOne(s)} disabled={busy}
                    className="p-1 rounded hover:bg-error/10 text-ink-faint hover:text-error shrink-0"
                    title="删除该遗留原生备份目录">
                    <Trash2 size={12} />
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

// r252:pickAssetForPlatform / describeAssetTarget 已抽至 ../stores/updateStore.js 与右下角更新浮层共用。

// r63:npm 装法(viaNpm)时置于更新卡片最顶部的升级指引块。两个互斥形态,判据只看
// npmUpgradeCommand 字段在不在("该不该给命令"由后端一处判完,前端不重算):
//   形态 1(字段存在):升级命令 + 复制按钮 —— npm 通道确实能装到这个版本;
//   形态 2(字段缺席,npmLagsBehind/npmChannelUnknown):不渲染命令,给手动下载指引 ——
//   此刻跑那条命令拿到的还是旧版,给无效指令比什么都不说更糟(F1)。
function NpmUpgradeHint({ state, embedded = false }) {
  const [copied, setCopied] = useState(false);
  if (state.viaNpm !== true) return null;
  const copyCmd = async () => {
    // 复制内容 = npmUpgradeCommand 原文,不拼接、不加前后缀
    if (await copyText(state.npmUpgradeCommand)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  if (state.npmUpgradeCommand) {
    const toneCls = embedded
      ? 'bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)]'
      : 'cg-tone-warn border';
    return (
      <div className={`text-[0.75rem] ${toneCls} rounded p-2 space-y-1.5`}>
        <div>你是用 npm 安装的，升级请执行：</div>
        <div className="flex items-center gap-2">
          <code className="font-mono bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded px-1.5 py-1 flex-1 select-all">
            {state.npmUpgradeCommand}
          </code>
          <button
            onClick={copyCmd}
            className="px-2 py-1 text-[0.75rem] bg-amber-700 text-white rounded hover:bg-amber-800 shrink-0"
          >
            {copied ? '已复制' : '复制命令'}
          </button>
        </div>
        <div>装完后完全退出 CC-GUI（macOS 按 Cmd+Q），再执行 cc-gui 重新打开。</div>
      </div>
    );
  }
  const hintToneCls = embedded
    ? 'bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)]'
    : 'cg-tone-warn border';
  return (
    <div className={`text-[0.75rem] ${hintToneCls} rounded p-2 space-y-1`}>
      <div>
        {state.npmChannelUnknown
          ? '暂时查询不到 npm 通道的最新版本（可能是 registry 不可达）。'
          : `GitHub 已发布${state.githubLatestVersion ? ` v${state.githubLatestVersion}` : ''}，npm 通道还没同步到这个版本。`}
      </div>
      <div>可以过一会儿再来看，或直接到 Release 页手动下载安装。</div>
    </div>
  );
}

function UpdateAvailable({ state }) {
  // r252:托管至全局 updateStore，关闭右侧设置面板不再丢失下载/自动更新进度或触发重下。
  const dl = useUpdateStore((s) => s.guiDl);
  const au = useUpdateStore((s) => s.guiAu);
  const startAutoUpdate = useUpdateStore((s) => s.startGuiAutoUpdate);
  const restartNow = useUpdateStore((s) => s.restartGuiApp);
  const startGuiDownload = useUpdateStore((s) => s.startGuiDownload);
  const asset = pickAssetForPlatform(state.assets, state.serverPlatform);
  const target = describeAssetTarget(asset, state.serverPlatform);
  // 自动更新 gate:必须在 Tauri 壳内,且服务端判定非本地 bot 版(localBuild=true 的本机
  // 构建含 gitignored 的 bots.local.js 与 FDA 存活的本地签名,公开更新包都没有,自动覆盖
  // = 丢 bot + 丢 FDA,只能走旧的手动下载流)。浏览器访问同样走旧流。
  const canAutoUpdate = isTauri() && state.localBuild !== true && au.status !== 'fallback';
  const startDownload = () => startGuiDownload(asset);

  // 本机 bot 版硬 gate:localBuild=true 的构建含 gitignored 的 bots.local.js 与本地签名,
  // 公开更新包都没有。app 内任何下载/覆盖都会丢 bot + 丢 FDA(用户曾误点公开版覆盖 →
  // 一直 connecting)。这里不提供任何下载/自动更新按钮,只留说明与查看链接,升级走本地重建。
  if (state.localBuild === true) {
    return (
      <div className="text-[0.8125rem] cg-tone-warn border rounded p-2.5 space-y-1.5">
        <div className="flex items-center gap-1.5">
          <span>公开版新版:</span>
          <b className="font-mono">v{state.latestVersion}</b>
        </div>
        <div>
          当前是本机构建(含 bot 与本地签名)。app 内更新会拉公开版覆盖,导致 bot 丢失、FDA 失效——请用本地重建脚本升级,勿在此下载。
        </div>
        <button
          onClick={(e) => { e.preventDefault(); openExternalUrl(state.htmlUrl); }}
          className="text-accent underline text-[0.8125rem] bg-transparent border-0 cursor-pointer p-0"
        >
          查看 Release
        </button>
      </div>
    );
  }

  return (
    <div className="text-[0.8125rem] cg-tone-warn border rounded p-2.5 space-y-2">
      {/* r63:npm 装法的升级指引,置于卡片最顶部(viaMirror 提示之前)。不隐藏、不禁用
          任何现有按钮 —— 启动器只升不降,两条升级路径不冲突。 */}
      <NpmUpgradeHint state={state} embedded />
      {/* r26-C4:版本信息来自 jsDelivr 镜像(viaMirror)= GitHub API/直连全败过,
          下方 assets 直链大概率也下不动 —— 先给手动指引,不让用户点了白等。 */}
      {state.viaMirror && (
        <div className="text-[0.75rem] bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded p-2">
          检测到镜像源(jsDelivr):自动下载可能失败,建议
          <button
            onClick={(e) => { e.preventDefault(); openExternalUrl(state.htmlUrl); }}
            className="text-accent underline bg-transparent border-0 cursor-pointer p-0 mx-0.5 text-[0.75rem]"
          >手动到发布页下载</button>。
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <span>新版本可用:</span>
        <b className="font-mono">v{state.latestVersion}</b>
        {state.publishedAt && (
          <span className="text-[0.75rem]">
            ({new Date(state.publishedAt).toLocaleDateString()})
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        {canAutoUpdate && au.status === 'ready' && (
          <button
            onClick={restartNow}
            className="px-3 py-1.5 text-[0.8125rem] bg-emerald-700 text-white rounded-md hover:bg-emerald-800 flex items-center gap-1.5"
          >
            立即重启
          </button>
        )}
        {canAutoUpdate && au.status !== 'ready' && au.status !== 'none' && (
          <button
            onClick={startAutoUpdate}
            disabled={au.status === 'checking' || au.status === 'downloading'}
            className="px-3 py-1.5 text-[0.8125rem] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1.5"
            title="下载更新包并安装,完成后重启即为新版本"
          >
            {au.status === 'checking' ? (
              <>
                <RefreshCw size={12} className="animate-spin" />
                检查中…
              </>
            ) : au.status === 'downloading' ? (
              <>
                <RefreshCw size={12} className="animate-spin" />
                下载中… {au.percent || 0}%
              </>
            ) : (
              <>⬇️ 自动更新并重启</>
            )}
          </button>
        )}
        {!canAutoUpdate && asset && dl.status !== 'done' && (
          <button
            onClick={startDownload}
            disabled={dl.status === 'downloading'}
            className="px-3 py-1.5 text-[0.8125rem] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1.5"
            title={`将下载 ${asset.name} 到${state.serverPlatform === 'win32' ? '下载目录' : ' ~/Downloads '}并自动启动安装`}
          >
            {dl.status === 'downloading' ? (
              <>
                <RefreshCw size={12} className="animate-spin" />
                下载中… {dl.percent || 0}%
              </>
            ) : (
              <>
                ⬇️ 一键下载并安装
                {target && <span className="font-normal opacity-90 ml-0.5">· {target}</span>}
                <span className="font-mono text-[0.75rem] opacity-80">({Math.round((asset.size || 0) / 1048576)}MB)</span>
              </>
            )}
          </button>
        )}
        <button
          onClick={(e) => { e.preventDefault(); openExternalUrl(state.htmlUrl); }}
          className="text-accent underline text-[0.8125rem] bg-transparent border-0 cursor-pointer p-0"
        >
          手动查看 Release
        </button>
      </div>

      {/* 自动更新进度条(与旧下载流同一套视觉) */}
      {canAutoUpdate && au.status === 'downloading' && (
        <div className="space-y-1">
          <div className="h-2 w-full rounded-full bg-[var(--cg-hover-strong)] overflow-hidden">
            <div className="h-full bg-[var(--color-warning)] transition-all duration-150" style={{ width: `${au.percent || 0}%` }} />
          </div>
          <div className="text-[0.75rem] text-[var(--cg-warn-ink)] font-mono">
            {au.percent || 0}% · {Math.round((au.received || 0) / 1048576)}/{Math.round((au.total || 0) / 1048576)}MB
          </div>
        </div>
      )}
      {canAutoUpdate && au.status === 'ready' && (
        <div className="text-[0.8125rem] bg-[var(--cgui-surface-elevated,var(--color-canvas))] border border-[var(--cg-ok-border)] text-[var(--cg-ok-ink)] rounded p-2">
          ✓ 更新已下载并安装完成,点「立即重启」后即为新版本。
        </div>
      )}
      {canAutoUpdate && au.status === 'none' && (
        <div className="text-[0.8125rem] text-success">✓ 已是最新版本</div>
      )}
      {/* 自动更新通道异常不再静默:latest.json 不可达/格式坏/签名校验失败时,用户(和维护者)
          需要知道更新链断了,而不是永远以为"没有新版本"。仍可用下方手动下载流完成更新。 */}
      {au.status === 'fallback' && (
        <div className="text-[0.8125rem] bg-transparent border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded p-2">
          自动更新通道异常,已回落手动下载{au.message ? `:${au.message}` : ''}
        </div>
      )}

      {/* CJ-1:下载进度条 */}
      {dl.status === 'downloading' && (
        <div className="space-y-1">
          <div className="h-2 w-full rounded-full bg-[var(--cg-hover-strong)] overflow-hidden">
            <div className="h-full bg-[var(--color-warning)] transition-all duration-150" style={{ width: `${dl.percent || 0}%` }} />
          </div>
          <div className="text-[0.75rem] text-[var(--cg-warn-ink)] font-mono">
            {dl.percent || 0}% · {Math.round((dl.received || 0) / 1048576)}/{Math.round((dl.total || 0) / 1048576)}MB
          </div>
        </div>
      )}

      {dl.status === 'done' && (
        <div className="text-[0.8125rem] bg-[var(--cgui-surface-elevated,var(--color-canvas))] border border-[var(--cg-ok-border)] text-[var(--cg-ok-ink)] rounded p-2 space-y-1">
          <div>✓ 已下载并打开安装包</div>
          <div className="text-[0.75rem] break-all">{dl.path}</div>
          <div className="text-[0.75rem] text-ink-muted">
            {dl.platform === 'darwin'
              ? '把弹出的「cc-gui.app」拖到「应用程序」即可。装完关闭旧版,运行新版。'
              : dl.platform === 'win32'
              ? 'SmartScreen 提示时点「更多信息 → 仍要运行」。装完关闭旧版,运行新版。'
              : '装完关闭旧版,运行新版。'}
          </div>
        </div>
      )}

      {dl.status === 'err' && (
        <div className="text-[0.8125rem] text-error">下载失败:{dl.message}</div>
      )}

      {!canAutoUpdate && !asset && (
        <div className="text-[0.75rem] text-[var(--cg-warn-ink)]">
          ⚠️ 没找到当前平台的安装包,请点上方链接手动下载。
        </div>
      )}
    </div>
  );
}

function UpdateChecker() {
  // r252:改接共享 updateStore，避免关闭设置面板导致检查结果与下载状态清零。
  const guiInfo = useUpdateStore((s) => s.guiInfo);
  const guiCheckStatus = useUpdateStore((s) => s.guiCheckStatus);
  const guiCheckError = useUpdateStore((s) => s.guiCheckError);
  const fetchGuiVersionOnly = useUpdateStore((s) => s.fetchGuiVersionOnly);
  const check = useUpdateStore((s) => s.checkGuiUpdate);
  const state = { ...(guiInfo || {}), status: guiCheckStatus, message: guiCheckError };

  // 进面板时只读当前版本(避免每次开设置都打 GitHub API);已有检测/下载态时完整保留。
  useEffect(() => {
    fetchGuiVersionOnly();
  }, [fetchGuiVersionOnly]);

  return (
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 space-y-2">
      {/* r112:行允许换行、左列给最小宽度。此前左列 min-w-0 + 右侧按钮 shrink-0,面板窄
          (Windows 上默认宽度更小 / 字体放大)时左列被挤到零宽:「当前版本」逐字竖排、按钮
          盖在版本号上。现在放不下时按钮组整体换到下一行,左列文字不再逐字折行。 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-[140px]">
          <div className="text-[0.75rem] text-ink-faint font-body uppercase tracking-wider whitespace-nowrap">当前版本</div>
          <div className="text-[0.875rem] font-mono text-ink mt-0.5">
            {state.currentVersion ? `v${state.currentVersion}` : '加载中…'}
          </div>
          {/* Q1: 界面 bundle 版本(构建时烤入)。与服务端不一致 = 当前页面是旧前端,标红示警 */}
          {typeof __BUILD_VERSION__ !== 'undefined' && (
            <div className={`text-[0.75rem] font-mono mt-0.5 whitespace-nowrap ${state.currentVersion && state.currentVersion !== __BUILD_VERSION__ ? 'text-error font-bold' : 'text-ink-faint'}`}>
              界面 v{__BUILD_VERSION__}
              {state.currentVersion && state.currentVersion !== __BUILD_VERSION__ && ' ⚠️ 与服务端不一致'}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {/* r17-2:更新说明的手动入口。内容来自 bundle 内的离线切片,随时可翻历史版本。 */}
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-release-notes'))}
            className="px-2.5 py-1.5 text-[0.8125rem] text-ink-muted hover:text-ink border border-canvas-deep rounded-md hover:bg-canvas-warm"
          >
            更新说明
          </button>
          <button
            onClick={check}
            disabled={state.status === 'checking'}
            className="px-3 py-1.5 text-[0.8125rem] bg-accent text-on-accent rounded-md hover:bg-accent/90 disabled:opacity-50 flex items-center gap-1.5"
          >
            <RefreshCw size={12} className={state.status === 'checking' ? 'animate-spin' : ''} />
            {state.status === 'checking' ? '检查中…' : '检查更新'}
          </button>
        </div>
      </div>
      {state.status === 'ok' && (
        state.hasUpdate ? (
          <UpdateAvailable state={state} />
        ) : (
          <div className="text-[0.8125rem] text-success">✓ 已是最新版本</div>
        )
      )}
      {state.status === 'err' && (
        <div className="text-[0.8125rem] text-error">检查失败:{state.message}</div>
      )}
      {/* r22-④:用了旧缓存(本次 GitHub 与备用源都没拉成)时必须明示。本组件的数据源
          /api/version-check 产出 staleError —— r14-1 当初把这段只接在了 CcUpdater 上,
          而那时 /api/claude-version-check 还不产出该字段 = 一段恒为假的渲染,本组件这边
          反而漏了。结果:墙内机器点「检查更新」两条源全断、只有 5 分钟旧缓存,界面照样
          显示「✓ 已是最新版本」,用户完全不知道这次根本没查成功。
          r23-④ 起 /api/claude-version-check 也产出 staleError,CcUpdater 那段(见下方
          同名渲染)已重新有了真实数据源,两处都是活的。 */}
      {state.status === 'ok' && state.staleError && (
        <div className="text-[0.75rem] text-warning">结果可能过期:{state.staleError}</div>
      )}
    </div>
  );
}

function CcUpdater() {
  // r252:改接应用级共享 updateStore，卸载设置面板不再丢进度/日志或重发流请求。
  const ccInfo = useUpdateStore((s) => s.ccInfo);
  const ccCheckStatus = useUpdateStore((s) => s.ccCheckStatus);
  const ccLoadError = useUpdateStore((s) => s.ccLoadError);
  const updating = useUpdateStore((s) => s.ccBusy);
  const updateRunning = useUpdateStore((s) => s.ccRunning);
  const result = useUpdateStore((s) => s.ccResult);
  const logLines = useUpdateStore((s) => s.ccLogLines);
  const installs = useUpdateStore((s) => s.ccInstalls);
  const overrideDead = useUpdateStore((s) => s.ccOverrideDead);
  const overridePaused = useUpdateStore((s) => s.ccOverridePaused);
  const restoredNote = useUpdateStore((s) => s.ccRestoredNote);
  const channel = useUpdateStore((s) => s.ccChannel);
  const channelExplicit = useUpdateStore((s) => s.ccChannelExplicit);
  const channelNote = useUpdateStore((s) => s.ccChannelNote);

  const loadCcVersion = useUpdateStore((s) => s.loadCcVersion);
  const check = useUpdateStore((s) => s.checkCcUpdate);
  const loadInstalls = useUpdateStore((s) => s.loadCcInstalls);
  const loadCcChannel = useUpdateStore((s) => s.loadCcChannel);
  const pickChannel = useUpdateStore((s) => s.pickCcChannel);
  const switchActive = useUpdateStore((s) => s.switchCcActive);
  const activateManagedCli = useUpdateStore((s) => s.activateManagedCli);
  const uninstallManagedCli = useUpdateStore((s) => s.uninstallManagedCli);
  const pauseOverride = useUpdateStore((s) => s.pauseCcOverride);
  const doUpdate = useUpdateStore((s) => s.startCcUpdate);
  const doUpdateCancel = useUpdateStore((s) => s.cancelCcUpdate);
  const doUpdateTerminal = useUpdateStore((s) => s.startCcUpdateTerminal);
  const doInstall = useUpdateStore((s) => s.installCc);
  const reconcileCcUpdate = useUpdateStore((s) => s.reconcileCcUpdate);
  const loadOnboardingStatus = useOnboardingStore((s) => s.loadOnboardingStatus);

  const state = { ...(ccInfo || {}), status: ccCheckStatus, loadError: ccLoadError };
  const installListRef = useRef(null);
  const [manualPath, setManualPath] = useState('');

  useEffect(() => {
    loadCcVersion();
    loadInstalls();
    loadCcChannel();
    reconcileCcUpdate();
    // r327: 进入设置「更新」页时同步拉取最新托管安装态（含后台在途任务自动挂接 SSE 与漏广播兜底）
    void loadOnboardingStatus({ autoOpen: false });
  }, [loadCcVersion, loadInstalls, loadCcChannel, reconcileCcUpdate, loadOnboardingStatus]);

  // 常驻的「原生版/npm 版」按钮:点击时先重扫安装列表,该方式已装→直接切换;未装→走安装流程。
  const clickMethod = async (m) => {
    useUpdateStore.setState({ ccBusy: true });
    let fresh = Array.isArray(installs) ? installs : [];
    try { fresh = (await (await fetch('/api/claude-installs')).json()).installs || []; } catch {}
    useUpdateStore.setState((s) => ({ ccInstalls: fresh, ccBusy: s.ccRunning }));
    const list = fresh.filter((i) => i.method === m && !i.broken);
    if (list.find((i) => i.active)) return;
    if (list.length > 0) { await switchActive(list[0].path); return; }
    await doInstall(m, state.installed !== false);
  };

  return (
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[0.75rem] text-ink-faint font-body uppercase tracking-wider">
            Claude Code CLI{state.method && state.installed !== false ? ` · ${state.method}` : ''}
          </div>
          <div className="text-[0.875rem] font-mono text-ink mt-0.5">
            {state.installed === false ? '未安装'
              : state.currentVersion ? `v${state.currentVersion}`
              : (state.updating || updateRunning) ? '更新中…'
              : state.loadError
                ? <button onClick={check} className="text-[0.8125rem] text-error hover:underline font-body">检测超时,点重试</button>
                : '加载中…'}
          </div>
        </div>
        {state.installed === false ? (
          <div className="flex gap-1.5 shrink-0">
            <button
              onClick={() => doInstall('npm')}
              disabled={updating}
              className="px-3 py-1.5 text-[0.8125rem] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1.5"
            >
              {updating ? <RefreshCw size={12} className="animate-spin" /> : '⬇️'} npm 安装
            </button>
            <button
              onClick={() => doInstall('native')}
              disabled={updating}
              className="px-3 py-1.5 text-[0.8125rem] border border-[var(--cg-warn-border)] text-[var(--cg-warn-ink)] rounded-md hover:bg-[var(--cg-warn-bg)] disabled:opacity-50 flex items-center gap-1.5"
            >
              官方安装器
            </button>
          </div>
        ) : (
          <button
            onClick={check}
            disabled={state.status === 'checking' || updating}
            className="px-3 py-1.5 text-[0.8125rem] bg-accent text-on-accent rounded-md hover:bg-accent/90 disabled:opacity-50 flex items-center gap-1.5 shrink-0"
          >
            <RefreshCw size={12} className={state.status === 'checking' ? 'animate-spin' : ''} />
            {state.status === 'checking' ? '检查中…' : '检查更新'}
          </button>
        )}
      </div>
      {/* r36-③:检测对象 —— 版本比对与更新提醒都以这个二进制所属渠道为准,显式写出来,
          免得用户在多份安装之间猜"这个版本号说的是哪一个"。 */}
      {state.installed !== false && state.path && (
        <div className="text-[0.75rem] text-ink-faint font-body break-all">
          检测对象:{METHOD_LABEL[state.method] || state.method || '未知方式'} · <code className="font-mono">{state.path}</code>
        </div>
      )}
      {state.installed === false && (
        <>
          <div className="text-[0.75rem] text-ink-faint leading-snug">
            <b>npm</b>:走 npm 源、终端有下载进度,需 Node ≥ 20(此 GUI 已在用 Node,故必有)。
            <b>官方安装器</b>:自包含二进制、不依赖 Node。两者都需联网,墙内请先开代理(Clash 等<b>开启系统代理</b>)。
          </div>
          {/* 检测够不到的安装位的手动出口:claude 明明装了却显示"未安装"时,在终端跑
              which claude(mac/linux)/ where claude(win)拿到路径填这里。GUI 绝不删 claude,
              显示未安装=解析没找到,不是被删。 */}
          <div className="border-t border-canvas-deep/35 pt-2.5 mt-1 space-y-1.5">
            <div className="text-[0.75rem] text-ink-muted font-body">
              已经装了却检测不到?手动指定 claude 路径
              <span className="block text-[0.75rem] text-ink-faint mt-0.5">
                终端运行 <code className="font-mono">which claude</code>(mac/linux)或 <code className="font-mono">where claude</code>(Windows)拿到完整路径填入
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input value={manualPath} onChange={(e) => setManualPath(e.target.value)}
                placeholder="claude 可执行文件的完整路径"
                className="flex-1 min-w-0 text-[0.75rem] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1.5 text-ink focus:border-accent outline-none" />
              <button disabled={updating || !manualPath.trim()} onClick={() => switchActive(manualPath.trim())}
                className="shrink-0 px-2.5 py-1.5 text-[0.75rem] rounded-md bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50">
                使用此路径
              </button>
            </div>
          </div>
        </>
      )}
      {state.status === 'ok' && (
        (state.updating || updateRunning) ? (
          <div className="text-[0.8125rem] cg-tone-warn border rounded p-2 flex items-center gap-1.5">
            <RefreshCw size={12} className="animate-spin shrink-0" />
            <span>Claude Code 正在后台更新中…</span>
          </div>
        ) : state.hasUpdate ? (
          <div className="text-[0.8125rem] cg-tone-warn border rounded p-2.5 space-y-2">
            <div className="flex items-center gap-1.5">
              <span>Claude Code 新版:</span><b className="font-mono">v{state.latestVersion}</b>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={doUpdate}
                disabled={updating}
                className="px-3 py-1.5 text-[0.8125rem] bg-amber-700 text-white rounded-md hover:bg-amber-800 disabled:opacity-50 flex items-center gap-1.5"
              >
                {updating ? <><RefreshCw size={12} className="animate-spin" />更新中…</> : <>⬇️ 一键更新</>}
              </button>
              <button onClick={doUpdateTerminal} disabled={updating}
                className="text-[0.75rem] underline disabled:opacity-50"
                title="若应用内更新卡住(如 npm 需 sudo),改用外部终端">改用终端</button>
            </div>
          </div>
        ) : (
          <div className="text-[0.8125rem] text-success">✓ 已是最新版本</div>
        )
      )}
      {/* 失败原因要可见(按钮转一下就没反应是最糟的形态)。本组件的数据源是
          /api/claude-version-check,失败字段就是 error(check() 与 catch 都写它);
          r14-1 注释里说的"读 error 写 message"是 UpdateChecker 的毛病,不是这里。 */}
      {state.status === 'err' && (
        <div className="text-[0.8125rem] text-error">
          检查更新失败:{state.error || '未知原因'}
        </div>
      )}
      {/* r23-④:CLI 这条链路同样会静默改用 5 分钟旧缓存(version-check.js 的 catch),
          于是双源全断时界面照显「✓ 已是最新版本」。r22 把这段从这里删了 —— 删对了一半:
          该删的是"接错数据源"这件事,而不是"明示旧缓存"这个功能。服务端现在为
          /api/claude-version-check 也产出 staleError,这段渲染重新有了真实数据源。 */}
      {state.status === 'ok' && state.staleError && (
        <div className="text-[0.75rem] text-warning">结果可能过期:{state.staleError}</div>
      )}
      {/* R8-2:死 override 横幅。手动指定的路径已失效时 resolver 静默回落自动优先级,
          用户以为还在用指定的那个 —— 显式提示 + 两个出口:清除指定(回自动)/重新选择
          (滚到下方安装切换区)。旧后端无 overrideDead 字段 → overrideDead 恒 null 不渲染。 */}
      {overrideDead && (
        <div className="text-[0.8125rem] bg-warning/10 border border-warning/30 text-warning rounded p-2.5 space-y-1.5">
          <div className="leading-snug">
            手动指定的 claude 路径已失效:<code className="font-mono break-all">{overrideDead.override}</code>
            {(() => {
              const act = Array.isArray(installs) ? installs.find((i) => i.active) : null;
              return act
                ? <>;当前回落:<code className="font-mono break-all">{act.path}</code>{act.version ? `(v${act.version})` : ''}</>
                : ';且未找到可回落的安装';
            })()}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {/* r12-①b:主出口=暂停(可恢复)。重装后原路径探测健康会自动回钉,不丢用户配置。 */}
            <button onClick={pauseOverride} disabled={updating}
              className="px-2.5 py-1 text-[0.75rem] rounded-md border border-warning/40 text-warning hover:bg-warning/15 disabled:opacity-50">
              暂停指定(可恢复)
            </button>
            <button onClick={() => installListRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              className="px-2.5 py-1 text-[0.75rem] rounded-md border border-warning/40 text-warning hover:bg-warning/15">
              重新选择
            </button>
            <button onClick={() => switchActive('')} disabled={updating}
              className="px-2 py-1 text-[0.75rem] text-warning/80 hover:text-warning underline disabled:opacity-50"
              title="彻底删除手动指定,永久回到自动解析(不再自动回钉)">
              彻底清除
            </button>
          </div>
          <div className="text-[0.75rem] text-warning/80">暂停后该路径重装恢复时会自动回钉;彻底清除则永久转自动解析。</div>
        </div>
      )}
      {/* r12-①b:暂停中的手动指定(低调提示;等待重装恢复)。 */}
      {overridePaused && !overrideDead && (
        <div className="text-[0.8125rem] bg-canvas-warm border border-canvas-deep text-ink-muted rounded p-2.5 space-y-1.5">
          <div className="leading-snug">
            已暂停手动指定:<code className="font-mono break-all">{overridePaused.path}</code>(等待重装恢复;重装成功后自动回钉)
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={() => switchActive(overridePaused.path)} disabled={updating}
              className="px-2.5 py-1 text-[0.75rem] rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-deep/40 disabled:opacity-50"
              title="立即探测该路径并恢复钉选(路径仍无效会提示失败)">
              立即恢复
            </button>
            {(() => {
              const act = Array.isArray(installs) ? installs.find((i) => i.active && !i.broken) : null;
              return (act && act.path !== overridePaused.path)
                ? <button onClick={() => switchActive(act.path)} disabled={updating}
                    className="px-2.5 py-1 text-[0.75rem] rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-deep/40 disabled:opacity-50"
                    title={act.path}>
                    改钉当前活跃安装
                  </button>
                : null;
            })()}
            <button onClick={() => switchActive('')} disabled={updating}
              className="px-2 py-1 text-[0.75rem] text-ink-faint hover:text-ink-muted underline disabled:opacity-50">
              彻底清除
            </button>
          </div>
        </div>
      )}
      {/* r12-①c:自动恢复回执(更新流/扫描任一触发点回钉成功后提示一次)。 */}
      {restoredNote != null && (
        <div className="text-[0.8125rem] cg-tone-ok border rounded p-2 break-words">
          ✓ 已自动恢复你的手动指定:<code className="font-mono break-all">{restoredNote}</code>
        </div>
      )}
      {/* 使用哪个 Claude:原生版/npm 版两个按钮常驻(不论是否安装)。点击时先重扫一遍
          安装列表(覆盖"刚在终端装完回来点"的场景):该方式已装→直接切换;未装→确认后打开
          终端安装。下方仍列出检测到的全部安装(brew/多处并存时可精确钉选某一处)。 */}
      <div ref={installListRef} className="border-t border-canvas-deep/35 pt-2.5 space-y-1.5">
        <div className="text-[0.75rem] text-ink-muted font-body">
          使用哪个 Claude{Array.isArray(installs) && installs.length > 0 && (
            <span className="text-ink-faint">(检测到 {installs.length} 处安装)</span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          {[['native', '原生版(官方安装器)'], ['npm', 'npm 版']].map(([m, label]) => {
            // broken 壳包不当"已装"展示(与 clickMethod 同口径):方式卡显示"未安装 ·
            // 点击安装"引导重装修复,坏项详情在下方明细列表(有 broken 时强制显示)。
            const list = Array.isArray(installs) ? installs.filter((i) => i.method === m && !i.broken) : [];
            const it = list.find((i) => i.active) || list[0] || null;
            const isActive = !!(it && it.active);
            return (
              <button key={m} disabled={updating} onClick={() => clickMethod(m)}
                className={`px-2.5 py-2 text-left rounded-md border transition-colors disabled:opacity-50 ${isActive ? 'bg-accent/10 border-accent/40 cursor-default' : 'bg-canvas-warm border-canvas-deep hover:border-accent/40'}`}>
                <span className="block text-[0.75rem] font-body text-ink">{label}</span>
                <span className={`block text-[0.75rem] font-body mt-0.5 ${isActive ? 'text-accent' : it ? 'text-ink-muted' : 'text-ink-faint'}`}>
                  {isActive ? `当前使用${it.version ? ` · v${it.version}` : ''}`
                    : it ? `已安装${it.version ? ` v${it.version}` : ''} · 点击切换`
                    : '未安装 · 点击安装'}
                </span>
              </button>
            );
          })}
        </div>
        {/* r327: 应用托管版 CLI 管理卡片（已安装托管版时展示切换与安全卸载入口） */}
        {Array.isArray(installs) && installs.some((i) => i.managed || i.method === 'managed') && (() => {
          const managedItem = installs.find((i) => i.managed || i.method === 'managed');
          return (
            <div
              data-testid="settings-managed-cli-card"
              className="rounded-md border border-canvas-deep bg-canvas p-2.5 flex items-center justify-between gap-2 flex-wrap"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[0.75rem] font-body text-ink flex items-center gap-1.5 flex-wrap">
                  <span>应用托管版</span>
                  <span className="text-[0.6875rem] px-1 rounded border border-accent/40 text-accent">托管</span>
                  {managedItem.version && <span className="font-mono text-[0.75rem] text-ink-muted">v{managedItem.version}</span>}
                  {managedItem.active && <span className="text-[0.6875rem] px-1 rounded cg-tone-ok border">当前使用</span>}
                </div>
                <div className="text-[0.75rem] font-mono text-ink-faint truncate mt-0.5" title={managedItem.path}>
                  {managedItem.path}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {!managedItem.active && (
                  <button
                    type="button"
                    data-testid="settings-activate-managed-btn"
                    disabled={updating}
                    onClick={() => activateManagedCli(true)}
                    className="px-2 py-1 rounded-md border border-accent/40 text-[0.75rem] text-accent hover:bg-accent/10 disabled:opacity-50"
                  >
                    启用托管版
                  </button>
                )}
                <button
                  type="button"
                  data-testid="settings-uninstall-managed-btn"
                  disabled={updating}
                  onClick={() => uninstallManagedCli()}
                  className="px-2 py-1 rounded-md border border-canvas-deep text-[0.75rem] text-error hover:border-error/40 disabled:opacity-50"
                >
                  卸载托管版
                </button>
              </div>
            </div>
          );
        })()}
        {/* 明细列表只在方式卡覆盖不了时显示:managed/brew/未知方式、同一方式有多处安装(需精确
            钉选)、或存在坏壳包(R8-1:方式卡已把 broken 项当"未安装"藏起,坏项的警示与
            原因必须在这里可见)。常规"1 原生 + 1 npm"场景方式卡已够,再列一遍=重复按钮。 */}
        {Array.isArray(installs) && (
          installs.some((i) => i.method !== 'native' && i.method !== 'npm')
          || installs.some((i) => i.broken)
          || installs.filter((i) => i.method === 'native').length > 1
          || installs.filter((i) => i.method === 'npm').length > 1
        ) && (
          <div className="space-y-1">
            {installs.map((it) => {
              const label = METHOD_LABEL[it.method] || it.method || '未知';
              const isManaged = Boolean(it.managed || it.method === 'managed');
              return (
                <button key={it.path} disabled={updating || it.active || it.broken}
                  onClick={() => (isManaged ? activateManagedCli(true) : switchActive(it.path))}
                  title={it.broken ? (it.reason || '壳包未完成安装') : undefined}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 text-left rounded-md border transition-colors ${it.active ? 'bg-accent/10 border-accent/40 cursor-default' : it.broken ? 'bg-canvas-warm border-warning/40 cursor-not-allowed opacity-80' : 'bg-canvas-warm border-canvas-deep hover:border-accent/40 disabled:opacity-50'}`}>
                  <span className={`shrink-0 w-3.5 h-3.5 rounded-full border grid place-items-center ${it.active ? 'border-accent' : 'border-ink-faint'}`}>
                    {it.active && <span className="w-2 h-2 rounded-full bg-accent" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="text-[0.75rem] font-body text-ink">
                      {label}{it.version ? ` · v${it.version}` : ''}{it.active ? ' · 当前' : ''}
                      {isManaged && <span className="ml-1.5 text-[0.6875rem] text-accent border border-accent/40 rounded px-1">应用托管</span>}
                      {/* R8-1 补齐:壳包/坏安装徽标。shim=中性标注(npm 引导壳,修好的属正常
                          安装);broken=警示,不可切换,reason 悬浮与小字说明。 */}
                      {it.shim && !it.broken && <span className="ml-1.5 text-[0.6875rem] text-ink-faint border border-canvas-deep rounded px-1">npm 壳包</span>}
                      {it.broken && <span className="ml-1.5 text-[0.6875rem] text-warning border border-warning/40 rounded px-1">不可用</span>}
                    </span>
                    <span className="block text-[0.75rem] font-mono text-ink-faint truncate">{it.path}</span>
                    {it.broken && (
                      <span className="block text-[0.75rem] text-warning font-body">
                        {it.reason || '壳包未完成安装'};不可选择,可用上方按钮重装修复
                      </span>
                    )}
                  </span>
                  {!it.active && !it.broken && <span className="shrink-0 text-[0.75rem] text-accent font-body">切换</span>}
                </button>
              );
            })}
          </div>
        )}
        <div className="text-[0.75rem] text-ink-faint font-body leading-snug">
          切换只是让 GUI 改用另一处已装的 claude(<b>不重装、不下载</b>),立即对聊天/子代理/MCP 生效。
          更新提示只针对当前使用的版本;另一版本过时不提示。
        </div>
      </div>
      {/* CN-2 实时进度日志。r34-⑥:取消按钮挂在这里 —— 半装状态下 claude 检测不到会走
          「未安装」分支,而更新提示条只在「已装且有新版」分支渲染,最需要取消的窗口里
          按钮反而不在。日志块两个分支都可达,且只有更新真在跑时才出现。 */}
      {(updateRunning || logLines.length > 0) && (
        <div className="space-y-1">
          {updateRunning && (
            <div className="flex justify-end">
              <button onClick={doUpdateCancel}
                className="text-[0.75rem] text-error hover:underline"
                title="终止本次更新(可能留下半成品安装,重跑一次更新即可补齐)">取消更新</button>
            </div>
          )}
          <pre className="text-[0.75rem] leading-snug font-mono text-ink-soft bg-canvas border border-canvas-deep rounded p-2 max-h-40 overflow-auto whitespace-pre-wrap break-all">
            {logLines.length ? logLines.join('\n') : '启动中…'}{updateRunning && <span className="animate-pulse"> ▌</span>}
          </pre>
        </div>
      )}
      {/* r13-p2-20:更新渠道选择;r26-C5:补「跟随安装方式」选项(映射 null,可切回) */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[0.75rem] text-ink-muted font-body shrink-0">更新渠道</span>
        <div className="flex items-center gap-0.5 rounded-md bg-canvas-warm p-0.5">
          {[
            { id: null, label: '跟随安装方式(推荐)' },
            { id: 'npm', label: 'npm' },
            { id: 'native', label: '原生' },
          ].map((c) => (
            <button key={String(c.id)} onClick={() => pickChannel(c.id)}
              className={`px-2 py-1 rounded text-[0.75rem] font-body transition-colors ${
                channelExplicit === c.id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink'}`}>
              {c.label}
            </button>
          ))}
        </div>
        <span className="text-[0.75rem] text-ink-faint font-body">
          {channelExplicit === null
            ? `跟随安装方式:当前按${channel === 'npm' ? ' npm(本机 registry,镜像源通常更快)' : '原生(官方安装器自更新)'}渠道更新。`
            : '显式指定更新来源,并使用该渠道的 claude 安装;选回「跟随安装方式」即恢复按安装方式自动选择。'}
        </span>
      </div>
      {/* r36-②:所选渠道本机没有对应安装时的如实回执(服务端保持现有安装不变)。 */}
      {channelNote && (
        <div className="text-[0.75rem] text-warning">{channelNote}</div>
      )}
      {result && (
        result.ok
          ? <div className="text-[0.8125rem] cg-tone-ok border rounded p-2 break-words">
              {result.installedMethod
                ? <>✓ 检测到 {result.installedMethod === 'npm' ? 'npm 版' : '原生版'}安装完成,已自动切换使用。</>
                : result.done
                ? <>✓ 更新完成。点上方"检查更新"确认新版本。</>
                : <>✓ 已在终端启动 <code className="font-mono break-all">{result.command}</code>。安装完成后会自动检测并切换(约 5 秒内)。</>}
            </div>
          : <div className="text-[0.8125rem] text-error">
              更新失败:{result.error}
              {/* r12-①d:失败态确保「改用终端更新」兜底可见(官方渠道,不碰 npm 配置) */}
              <button onClick={doUpdateTerminal} disabled={updating}
                className="ml-2 text-[0.75rem] text-error/80 hover:text-error underline disabled:opacity-50">
                改用终端更新
              </button>
            </div>
      )}
    </div>
  );
}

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
      '确定要完全退出 CC-GUI 吗？\n退出会结束后台服务及其全部子进程。',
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
      <div className="text-[0.8125rem] font-medium text-ink font-body mb-1.5 flex items-center justify-between gap-2">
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
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[0.75rem] rounded-md font-body border border-error/40 text-error hover:bg-error/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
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
            className={`px-2.5 py-1 text-[0.75rem] rounded-md font-body transition-colors ${behavior === v ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="text-[0.75rem] text-ink-faint font-body mt-1.5 leading-relaxed">
        {getCloseBehaviorHint(isMac)}
      </div>
      {error && (
        <div
          data-testid="close-behavior-error"
          role="alert"
          className="mt-2 flex items-center gap-1.5 text-[0.75rem] text-error font-body"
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">桌面通知<EffectBadge level="immediate" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">后台代理或权限请求等待处理、且窗口不在前台时,发送系统通知。同一件事 60 秒内只发一次,60 秒内超过 3 条时其余合并为一条。窗口在前台不发。若系统设置里关闭了本应用的通知权限,此开关无效。</div>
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

  if (!isTauri()) return null;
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
      <div className="text-[0.8125rem] font-medium text-ink font-body mb-1.5 flex items-center gap-1.5">全局截图热键<EffectBadge level="immediate" /></div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          onClick={() => apply({ ...cfg, enabled: !cfg.enabled })}
          className={`px-2.5 py-1 text-[0.75rem] rounded-md font-body transition-colors ${cfg.enabled ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}>
          {cfg.enabled ? '已启用' : '已禁用'}
        </button>
        {recording ? (
          <>
            <span className="px-2.5 py-1 text-[0.75rem] rounded-md font-mono border border-accent bg-accent/10 text-ink min-w-[120px] text-center">
              {captured ? toDisplay(captured) : '按下组合键…'}
            </span>
            <button
              onClick={confirmCaptured}
              disabled={!captured}
              className="px-2 py-1 text-[0.75rem] rounded-md font-body bg-accent text-on-accent disabled:opacity-40 disabled:cursor-not-allowed">
              确认
            </button>
            <button
              onClick={() => { setRecording(false); setCaptured(null); }}
              className="px-2 py-1 text-[0.75rem] rounded-md font-body bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep">
              取消
            </button>
          </>
        ) : (
          <>
            <span className="text-[0.75rem] text-ink-muted font-body">
              当前快捷键：<span className="font-mono text-ink">{toDisplay(cfg.accelerator) || '未设置'}</span>
            </span>
            <button
              onClick={() => { setErr(null); setCaptured(null); setRecording(true); }}
              className="px-2 py-1 text-[0.75rem] rounded-md font-body bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep">
              修改
            </button>
            {cfg.accelerator !== DEFAULT_ACCEL && (
              <button
                onClick={() => apply({ enabled: cfg.enabled, accelerator: DEFAULT_ACCEL })}
                className="px-2 py-1 text-[0.75rem] rounded-md font-body text-ink-faint hover:text-ink">
                恢复默认
              </button>
            )}
          </>
        )}
      </div>
      {err && <div className="text-[0.75rem] text-red-500 font-body mt-1.5">{err}</div>}
      <div className="text-[0.75rem] text-ink-faint font-body mt-1.5 leading-snug">
        按下热键触发截图（macOS 框选区域或点击窗口，Windows 抓取主屏），截图自动加入当前会话输入框，完成后 GUI 回到前台。
        触发时不会抢占前台，避免盖住要截的目标窗口。修改后立即生效，无需重启。修改快捷键需按含 Cmd/Ctrl/Alt/Shift 的组合键，Esc 取消录制。
        macOS 首次截图需在 系统设置 → 隐私与安全性 → 屏幕录制 勾选 cc-gui。
      </div>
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
          <div className="text-xs font-medium text-ink font-body">完全磁盘访问 (FDA)</div>
          <div className="text-[0.75rem] text-ink-faint font-body">
            {checking ? '检测中…' : granted ? '已授权,Claude 可读取受保护目录' : '未授权,Claude 读取 Desktop/Documents/Downloads 会失败'}
          </div>
        </div>
        <button onClick={check} disabled={checking} className="p-1 text-ink-faint hover:text-ink shrink-0" title="重新检测">
          <RefreshCw size={12} className={checking ? 'animate-spin' : ''} />
        </button>
      </div>
      {!granted && !checking && (
        <div className="border-t border-canvas-deep/35 px-3 py-2.5 space-y-2 bg-[var(--cg-warn-bg)]">
          <ol className="list-decimal list-inside space-y-0.5 text-[0.75rem] text-ink-muted font-body">
            <li>点下方按钮打开 系统设置 → 完全磁盘访问</li>
            <li>点 <span className="px-1 rounded bg-canvas-deep font-mono text-[0.75rem]">+</span> 选 <span className="font-mono text-[0.75rem]">/Applications/cc-gui.app</span></li>
            <li>打开开关,完全退出本 app 后重新打开</li>
          </ol>
          <button onClick={openSettings}
            className="flex items-center gap-1.5 px-3 py-1.5 text-[0.8125rem] text-on-accent bg-accent hover:bg-accent/90 rounded-md transition-colors">
            <ExternalLink size={12} /> 打开系统设置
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
        <div className="px-3 py-2.5 text-[0.75rem] text-ink-faint font-body">暂无环境变量,可在下方新增。</div>
      )}
      <div className="divide-y divide-canvas-deep/60">
        {Object.keys(draft).map((k) => (
          <div key={k} className="px-3 py-2 flex items-center gap-2">
            <span className="text-[0.75rem] font-mono text-ink-soft shrink-0 max-w-[42%] break-all">{k}</span>
            {ENV_VALUE_OPTIONS[k] ? (
              <select
                value={draft[k] ?? ''}
                onChange={(e) => { const v = e.target.value; setDraft((d) => ({ ...d, [k]: v })); setErr(''); onEnvPatch?.({ set: { [k]: v } }); }}
                disabled={saving}
                className="flex-1 min-w-0 text-[0.75rem] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none">
                {/* 当前值不在预设列表时并入,避免自定义值被吞 */}
                {(ENV_VALUE_OPTIONS[k].includes(draft[k]) ? ENV_VALUE_OPTIONS[k] : [draft[k], ...ENV_VALUE_OPTIONS[k]]).map((opt) => (
                  <option key={opt} value={opt}>{opt}</option>
                ))}
              </select>
            ) : (
            <input
              type={isSecret(k) && !revealed[k] ? 'password' : 'text'}
              value={draft[k] ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
              onBlur={() => saveValue(k)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) e.currentTarget.blur(); }}
              disabled={saving}
              className="flex-1 min-w-0 text-[0.75rem] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
            )}
            {isSecret(k) && (
              <button onClick={() => setRevealed((r) => ({ ...r, [k]: !r[k] }))}
                className="text-ink-faint hover:text-ink shrink-0" title={revealed[k] ? '隐藏' : '显示'}>
                {revealed[k] ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            )}
            <button onClick={() => removeKey(k)} disabled={saving}
              className="text-ink-faint hover:text-error shrink-0" title="删除">
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>
      <div className="px-3 py-2 flex items-center gap-2 border-t border-canvas-deep/35">
        <input value={newKey} onChange={(e) => setNewKey(e.target.value.toUpperCase())}
          placeholder="新变量名" disabled={saving}
          className="w-[42%] text-[0.75rem] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
        <input value={newVal} onChange={(e) => setNewVal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) addKey(); }}
          placeholder="值" disabled={saving}
          className="flex-1 min-w-0 text-[0.75rem] font-mono bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
        <button onClick={addKey} disabled={saving || !newKey.trim()}
          className="text-accent hover:text-accent/80 disabled:opacity-40 shrink-0" title="新增">
          <Plus size={14} />
        </button>
      </div>
      {err && <div className="px-3 pb-2 text-[0.75rem] text-error font-body">{err}</div>}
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
  const changeIdle = async (e) => {
    const value = e.target.value;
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">会话常驻进程<EffectBadge level="immediate" /></div>
          <div className="text-[0.75rem] text-ink-faint font-body">回合结束后保留 CLI 进程,同一会话的下一条消息直接复用,省掉每回合的进程冷启动与 MCP 重启(约 5 秒),响应更快、第三方缓存更稳。切换模型/思考强度/provider 时自动重开进程。{shownIdle === 'never' ? '空闲时不自动回收进程。' : `空闲超过 ${keepAliveIdleLabel(shownIdle)} 自动回收。`}</div>
        </div>
        <button onClick={() => setOn(!on)}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={on ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="px-3 pb-2.5 flex items-center gap-2">
        <span className="text-[0.75rem] text-ink font-body shrink-0">空闲回收</span>
        <select data-testid="keep-alive-idle-select" value={shownIdle} onChange={changeIdle} disabled={savingIdle}
          className="px-1.5 py-0.5 rounded-md bg-canvas border border-canvas-deep text-[0.75rem] text-ink font-body disabled:opacity-50 disabled:cursor-not-allowed">
          {KEEP_ALIVE_IDLE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <span className="text-[0.75rem] text-ink-faint font-body min-w-0">不回收时进程会一直常驻，每个会话约占 100–300MB（含 MCP），内存占用会上升。</span>
      </div>
      {err && <div className="px-3 pb-2 text-[0.75rem] text-error font-body">{err}</div>}
    </div>
  );
}

// r151s:静默超时(stallTimeout,服务端 prefs;默认 5m)。起过子代理或续跑的回合,上游超过设定时长没有任何输出时,服务端到点
// 结束本回合;'never' = 到点(5 分钟)只发一条提示、不结束回合。交互同「空闲回收」:取到值前显示默认,保存中禁用,
// 失败显示错误、下拉保持原值(受控 select 的 value 没被改)。
const STALL_TIMEOUT_OPTIONS = [['5m', '5 分钟'], ['10m', '10 分钟'], ['20m', '20 分钟'], ['never', '只提示，不结束']];
function StallTimeoutSelect() {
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
  const change = async (e) => {
    const next = e.target.value;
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg">
      <div className="px-3 py-2.5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">静默超时<EffectBadge level="immediate" /></div>
          <div className="text-[0.75rem] text-ink-faint font-body">起过子代理或续跑的回合，上游超过设定时长没有任何输出时触发；有后台任务在跑、或有卡片等你回答时不触发。{shown === 'never' ? '到点（5 分钟）只发一条提示、不结束回合，卡住的回合需要手动点停止。' : '到点结束本回合并重置连接，已有内容保留。'}</div>
        </div>
        <select data-testid="stall-timeout-select" value={shown} onChange={change} disabled={saving}
          className="shrink-0 px-1.5 py-0.5 rounded-md bg-canvas border border-canvas-deep text-[0.75rem] text-ink font-body disabled:opacity-50 disabled:cursor-not-allowed">
          {STALL_TIMEOUT_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </div>
      {err && <div className="px-3 pb-2 text-[0.75rem] text-error font-body">{err}</div>}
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium">称呼</div>
        <div className="text-[0.75rem] text-ink-faint font-body">首页问候使用的名字（如「下午好，{'{称呼}'}」）。最多 20 字符，置空则显示默认文案；所有设备共享。</div>
      </div>
      <input
        type="text" maxLength={20} placeholder="未设置"
        value={draft}
        onChange={(e) => setDraft(truncateByCodePoints(e.target.value, 20))}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) e.currentTarget.blur(); }}
        className="w-36 shrink-0 text-[0.8125rem] font-body bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">对话花费上限<EffectBadge level="immediate" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">若设置(单位美元),对话进程的累计花费达到该值时立即停止并提示。开启会话常驻时按同一常驻进程的多个回合累计,进程重开后重新计。置空 = 不限制</div>
      </div>
      <div className="shrink-0 flex items-center gap-1">
        <span className="text-[0.75rem] text-ink-faint font-mono">$</span>
        <input
          type="number" min="0" step="0.5" placeholder="不限"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          className="w-20 text-[0.75rem] font-mono bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
      </div>
    </div>
  );
}

function WorktreeVisibilityToggle() {
  // 纯前端偏好(localStorage),不进 settings.json。改动广播事件,左侧项目列表(App.jsx)监听同步。
  const [on, setOn] = useState(() => { try { return localStorage.getItem('cgui-show-worktree-projects') === '1'; } catch { return false; } });
  const toggle = () => {
    const v = !on;
    setOn(v);
    try { localStorage.setItem('cgui-show-worktree-projects', v ? '1' : '0'); } catch {}
    window.dispatchEvent(new Event('cgui:worktree-visibility'));
  };
  return (
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium">在工作区列表显示 worktree 工作区</div>
        <div className="text-[0.75rem] text-ink-faint font-body">worktree 是隔离工作树。跑过会话的 worktree 默认不进左侧工作区列表,以免与主工作区平级混排造成干扰;需要时打开此项显示。无论开关状态,worktree 都可从顶栏「文件」的 worktree 弹窗进入。</div>
      </div>
      <button onClick={toggle}
        className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
        title={on ? '已开启' : '已关闭'}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium">启动时恢复上次会话</div>
        <div className="text-[0.75rem] text-ink-faint font-body">关闭(默认)时,启动/刷新进入 Home 首页(选择工作区直接开新会话);打开后恢复旧行为,启动时回到上次打开的会话。下次启动生效。</div>
      </div>
      <button onClick={toggle}
        className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'}`}
        title={on ? '已开启' : '已关闭'}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
    </div>
  );
}

// 输入预测(SDK promptSuggestions):回合结束后模型追发一条对下一步输入的预测,
// 输入框上方显示为可点击建议。它是**一次独立的主模型调用**:整段上下文按缓存命中价
// 重读 + ~450 token 未命中 + 少量输出,官方订阅制下无感,第三方按 token 计费则每回合
// 都在花钱 —— 故三态默认 'auto' = 官方开、第三方关(server 的 resolvePromptSuggestions
// 按 settings.json 的 provider 类别判(isOfficialAnthropic))。关闭后回合结束即收流,不再有建议等待窗。
function PromptSuggestionsToggle() {
  const val = useStore((s) => s.promptSuggestions); // 'auto' | true | false
  const setVal = useStore((s) => s.setPromptSuggestions);
  return (
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">输入预测<EffectBadge level="immediate" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">回合结束后由模型预测下一条可能的输入,在输入框上方显示为建议,点击即发送、也可填入编辑。首轮、规划模式、以及本回合出现过 API 错误时不产生建议。代价是每个回合多打一次主模型:整段上下文按缓存命中价重读一遍,加约 450 token 未命中与少量输出。「自动」= 官方渠道开启、第三方 provider 关闭(第三方按 token 计费,长会话下这笔开销可观);手动选过「开」或「关」后一直按所选执行,不再随 provider 变</div>
      </div>
      <div className="shrink-0 flex items-center gap-1">
        {[['auto', '自动'], [true, '开'], [false, '关']].map(([v, label]) => (
          <button key={String(v)} onClick={() => setVal(v)}
            className={`px-2 py-1 text-[0.75rem] rounded-md font-body transition-colors ${val === v ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}>
            {label}
          </button>
        ))}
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
          <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">生成式界面渲染<EffectBadge level="immediate" /></div>
          <div className="text-[0.75rem] text-ink-faint font-body">
            开启后，回复里的 <span className="font-mono">cgui-ui</span> 围栏渲染成可交互组件（表格、图表、表单、流程图等）。
            关闭后这类围栏按普通代码块显示，JSON 原文可见可复制。此项只改变本设备的显示方式，不改变模型的输出，也不影响 html / svg / mermaid 围栏的预览。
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
            <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">界面输出技能<EffectBadge level="session" /></div>
            <div className="text-[0.75rem] text-ink-faint font-body">
              应用已内置基础教学（围栏语法与常用字段速查），未安装此技能时模型也会主动输出界面；关闭上方渲染开关则不再注入这段教学，模型不再输出围栏。此技能是可选的完整字段规范：安装后模型可查阅每个组件的全部字段与取值，复杂组件更少出现「字段不合规被整节点忽略」。
            </div>
            <div data-testid="genui-skill-scope-note" className="mt-1 text-[0.75rem] text-ink-muted font-body">
              安装与归档写的是 <span className="font-mono">~/.claude/skills</span> 目录，影响所有 claude CLI 会话（含终端里直接运行的 claude），不限于本应用；改动仅对新会话生效。
            </div>
          </div>
          <div className="shrink-0 flex items-center gap-2">
            <span data-testid="genui-skill-state" className="text-[0.75rem] text-ink-muted font-body">
              {skillState ? GENUI_SKILL_STATE_LABEL[skillState] : '读取中…'}
            </span>
            {act && (
              <button data-testid="genui-skill-action" onClick={runAct} disabled={busy}
                className="px-2 py-1 text-[0.75rem] rounded-md font-body border border-canvas-deep bg-canvas-warm text-ink-muted hover:text-ink disabled:opacity-50 transition-colors">
                {act.label}
              </button>
            )}
          </div>
        </div>
        {err && <div className="mt-1.5 text-[0.75rem] text-error font-body">{err}</div>}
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">缓存优化<EffectBadge level="session" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">
          让系统提示与工具列表在多轮之间保持稳定,以命中第三方模型的前缀缓存,降低费用与首字延迟。
          「自动」= 第三方 provider 开启、官方渠道关闭。开启后做三件事:
          ① 系统提示在会话首次建立时记录一次并逐字复用,git 状态等变化改以追加块补在请求末尾,进程冷启后前缀不再从头失配
          (真机对照:冷启动且 git 状态变化时,第 2 轮命中 0.0% → 99.0%);
          ② 写入 ENABLE_TOOL_SEARCH=false,避免 ToolSearch 中途加载工具重排工具列表打断前缀,代价是 MCP 工具全部前置加载、长工具列表占用上下文;
          ③ 写入 MCP_CONNECTION_NONBLOCKING=false,避免启动慢的 MCP server 让工具列表在会话开头变动两次(每次冷启前两个请求都不命中),代价是首条消息会等最慢的 MCP 连上。
          这三项经环境变量写入 ~/.claude/settings.json,与终端 claude 及 bot 共用;
          静态快照是 CLI 的灰度开关,行为可能随 CLI 版本变化,可随时关闭。
          此前独立的「缓存优化」开关(把动态段移出系统提示)已并入本项:真机对照(DeepSeek,冷启动 + git 状态变化)
          只开本项第 2 轮命中 99.0%,只开旧开关 0.0%,两者同开 99.0%,旧开关无额外收益。
          {state ? `　当前:${state.on ? '已开启' : '未开启'}(${state.thirdParty ? '第三方 provider' : '官方渠道'})` : ''}
          {state && state.cliSnapshotSupported === false && (
            <span className="text-amber-700">　当前不启用系统提示快照:所装的 claude 版本不支持(需 2.1.25x 及以上),或当前经 SDK 自带的 claude 运行(Windows 上用 npm 安装时会走这条路)。本项仅关闭 ToolSearch 与 MCP 阻塞连接生效。
              {state.platform === 'win32' && (
                <>{'　npm 安装的真二进制位于 %APPDATA%\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe:若该文件缺失或仍是文本占位(postinstall 未落地),用 GUI 的 npm 安装器重装,或改用官方原生安装器。'}</>
              )}
            </span>
          )}
        </div>
        {state?.actual && (
          <div data-testid="prompt-cache-actual" className="mt-1.5 text-[0.75rem] text-ink-faint font-body">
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
            className={`px-2 py-1 text-[0.75rem] rounded-md font-body transition-colors disabled:opacity-50 ${val === v ? 'bg-accent text-on-accent' : 'bg-canvas-warm text-ink-muted hover:text-ink border border-canvas-deep'}`}>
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
  const raw = settings?.autoCompactWindow;
  const current = (typeof raw === 'number' && Number.isFinite(raw)) ? String(raw) : '';
  // 当前值不在预设内(用户手改过 JSON)时并入,避免下拉把它吞掉。
  const opts = AUTO_COMPACT_OPTIONS.some((o) => o.value === current)
    ? AUTO_COMPACT_OPTIONS
    : [{ value: current, label: `${current} token(自定义)` }, ...AUTO_COMPACT_OPTIONS];
  return (
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">自动压缩窗口<EffectBadge level="immediate" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">此值是上下文窗口大小,不是触发点。CLI 在该窗口基础上扣掉输出与摘要预留(最多 33K)得到触发线,占用达到触发线即压缩会话历史 —— 填 1M 时约在 96.7 万处触发。调大则更晚触发、保留更多上下文,调小则更早压缩。<span className="text-ink-muted">选「默认」时自动联动:官方模型由 CLI 按模型决定;第三方 provider 按模型真实窗口下发,窗口来源依次取模型名 [1m] 后缀、获取模型时实抓的窗口、Provider 表单手填的「上下文窗口」、内置模型规则表。规则表按模型名推断,若中转服务商以某个模型名提供的窗口与该模型的官方窗口不符,须在 Provider 表单手填窗口,手填值优先于规则表。</span>此处显式选择任一数值或设置了环境变量 CLAUDE_CODE_AUTO_COMPACT_WINDOW 时,以该值作为压缩窗口上限(第三方非 claude- 模型仍会自动注入模型真实物理窗口并按两者取小生效);仅显式设置 CLAUDE_CODE_MAX_CONTEXT_TOKENS 时关闭物理窗口注入。</div>
      </div>
      <select
        value={current}
        onChange={(e) => { const v = e.target.value; onSave?.({ autoCompactWindow: v ? Number(v) : null }); }}
        disabled={saving}
        className="shrink-0 text-[0.75rem] font-mono bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none">
        {opts.map((o) => (<option key={o.value} value={o.value}>{o.label}</option>))}
      </select>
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
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">轻量快速模型<EffectBadge level="immediate" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">CLI 用它跑非核心小任务(生成会话标题、后台压缩摘要等),不影响正式对话。设成更便宜或更快的模型可省钱提速。置空恢复 CLI 默认。第三方 provider 需填该中转支持的模型 id。</div>
      </div>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) e.currentTarget.blur(); }}
        disabled={saving}
        placeholder="默认"
        className="shrink-0 w-44 text-[0.75rem] font-mono bg-canvas-base border border-canvas-deep rounded px-2 py-1 text-ink focus:border-accent outline-none" />
    </div>
  );
}

// 对话区背景设置(③):纯色 / 本地图片 / 本地视频,附遮罩不透明度滑杆。
// 状态存 store.chatBackground(localStorage 全局持久化);文件经 POST /api/backgrounds
// 上传到 ~/.claude-gui/backgrounds/,客户端只持有服务端生成的文件名。
export function ChatBackgroundCard() {
  const bg = useStore((s) => s.chatBackground);
  const setBg = useStore((s) => s.setChatBackground);
  const surfaceAlpha = useStore((s) => s.surfaceAlpha);
  const setSurfaceAlpha = useStore((s) => s.setSurfaceAlpha);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');

  const mask = Math.min(100, Math.max(0, Number(bg?.maskOpacity ?? 40)));

  // 换背景/恢复默认前删除服务端旧文件,避免孤儿文件堆积。
  const deleteFile = async (file) => {
    if (!file) return;
    try { await fetch(`/api/backgrounds/${encodeURIComponent(file)}`, { method: 'DELETE' }); } catch {}
  };

  const pickFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = ''; // 允许重复选同一文件
    if (!f) return;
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
    // 选择纯色即切换到纯色模式;已有媒体文件时先删除。
    const old = bg?.file;
    setBg({ kind: 'color', color, file: '', maskOpacity: mask });
    if (old) deleteFile(old);
  };

  const reset = async () => {
    if (!(await confirmDialog('恢复默认背景？已上传的背景文件将被删除。', { danger: true }))) return;
    const old = bg?.file;
    setBg(null);
    setErr('');
    await deleteFile(old);
  };

  const KIND_LABEL = { color: '纯色', image: '图片', video: '视频' };

  return (
    <div className="bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2.5 space-y-2.5">
      <div>
        <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">界面背景与不透明度<EffectBadge level="immediate" /></div>
        <div className="text-[0.75rem] text-ink-faint font-body">
          设置全局背景:纯色、本地图片(png/jpg/gif/webp)或本地视频(mp4/webm),文件不超过 50MB,
          对所有主题生效并透出到侧栏、顶栏、会话区与输入框(下拉弹层保持不透底)。
          遮罩不透明度控制主题底色覆盖在背景上的比例,数值越高文字越易读;界面不透明度控制各面板的透明程度,
          越低背景越明显。默认状态不修改现有外观。
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[0.75rem] text-ink-muted font-body shrink-0">界面不透明度</span>
        <input
          type="range" min="55" max="100" step="5" value={surfaceAlpha}
          onChange={(e) => setSurfaceAlpha(Number(e.target.value))}
          className="flex-1 accent-[var(--color-accent)]"
        />
        <span className="text-[0.75rem] text-ink-soft font-mono w-9 text-right">{surfaceAlpha}%</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[0.75rem] text-ink-muted font-body">当前:{bg?.kind ? KIND_LABEL[bg.kind] || bg.kind : '默认'}</span>
        <label className="inline-flex items-center gap-1.5 text-[0.75rem] text-ink-muted font-body cursor-pointer">
          纯色
          <input
            type="color"
            value={bg?.color || '#f0ebe0'}
            onChange={(e) => setColor(e.target.value)}
            className="w-6 h-6 p-0 border border-canvas-deep rounded cursor-pointer bg-transparent"
          />
        </label>
        <label className={`text-[0.75rem] px-2 py-1 rounded border border-canvas-deep font-body cursor-pointer hover:border-accent ${uploading ? 'opacity-50 pointer-events-none' : 'text-ink-muted'}`}>
          {uploading ? '上传中…' : '选择图片/视频'}
          <input type="file" accept=".png,.jpg,.jpeg,.gif,.webp,.mp4,.webm" className="hidden" onChange={pickFile} disabled={uploading} />
        </label>
        {bg?.kind && (
          <button onClick={reset} className="text-[0.75rem] px-2 py-1 rounded border border-canvas-deep text-ink-muted font-body hover:text-error hover:border-error/50">
            恢复默认
          </button>
        )}
      </div>
      {bg?.kind && (
        <div className="flex items-center gap-2">
          <span className="text-[0.75rem] text-ink-muted font-body shrink-0">遮罩不透明度</span>
          <input
            type="range" min="0" max="100" step="5" value={mask}
            onChange={(e) => setBg({ ...bg, maskOpacity: Number(e.target.value) })}
            className="flex-1 accent-[var(--color-accent)]"
          />
          <span className="text-[0.75rem] text-ink-soft font-mono w-9 text-right">{mask}%</span>
        </div>
      )}
      {err && <div className="text-[0.75rem] text-error font-body">{err}</div>}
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
          <div className="text-[0.8125rem] font-medium text-ink font-body">显示对话头像</div>
          <div className="text-[0.75rem] text-ink-faint font-body mt-0.5 leading-snug">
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

// P1.4:原 OverviewTab(14 组过载)拆散为 通用 / 会话 / 外观 / Provider 四个 tab。
// 各设置组组件与 id 原样不动,只是换了落点(SETTINGS_INDEX 同步,搜索/跳转照常)。
function GeneralTab({ settings }) {
  const rows = [];
  if (settings?.defaultModel || settings?.model) rows.push(['默认模型', settings.defaultModel || settings.model]);
  if (settings?.permissions) rows.push(['权限规则', `${Object.keys(settings.permissions).length} 条`]);
  if (settings?.plugins) rows.push(['插件', `${Object.keys(settings.plugins).length} 个`]);
  return (
    <div className="space-y-3">
      <div id="gui-update"><UpdateChecker /></div>
      <div id="cc-update"><CcUpdater /></div>
      <div id="set-fda"><FullDiskAccessCard /></div>
      <div id="set-display-name"><DisplayNameInput /></div>
      <ChatAvatarSettingsCard />
      <div id="set-close-behavior"><CloseBehaviorPicker /></div>
      <div id="set-desktop-notify"><DesktopNotifyToggle /></div>
      <div id="set-screenshot-hotkey"><ScreenshotHotkeyPicker /></div>
      <div id="set-genui"><GenuiSection /></div>
      <div id="set-media-lyrics"><MediaLyricsSection /></div>
      {/* 回滚点占用落在默认 tab(不是「高级 → 存储清理」):它是会吃几十 G 的空间问题,
          用户找它时不该先猜在哪个 tab;与 .bak 清理同形(见 StorageTab)。 */}
      <div id="set-checkpoints" className="settings-group-card">
        <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body mb-2">回滚点占用</div>
        <CheckpointsTab />
      </div>
      {rows.length > 0 && (
        <div className="bg-canvas-warm border border-canvas-deep rounded-lg divide-y divide-canvas-deep">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-center justify-between px-3 py-2.5">
              <span className="text-xs text-ink-muted font-body">{k}</span>
              <span className="text-xs text-ink-soft font-mono">{v}</span>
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
const XSESSION_NOTICE = '开启后，会话里的 AI 可以给本机 CC-GUI 的其它会话发消息，你也可以把回复转发给其它会话。收到的消息按会话的接收方式处理：卡片方式在你确认后才处理；自动处理方式会自行开始回合并消耗额度。没有单独设置的会话使用默认接收方式；首次开启本功能时，默认接收方式是自动处理。AI 列出可发送的会话时，会话标题与目录名会随请求发给当前 provider。';
// r151d:本机回环请求免鉴权是既有设计 —— 本机其它程序,以及能执行命令的会话(「放任」档等),都能经本地接口改跨会话设置、
// 各会话的接收方式、暂停状态与同步的全局设置。总开关开着时写明(接口 r151d 行为清单第 6 条,文案逐字)。
const XSESSION_LOCAL_API_NOTE = '本机其它程序，以及「放任」档会话里的 AI，都能通过本地接口修改这里的设置和各会话的接收方式。';
// r151q:挂跨会话工具的会话进程会整体关闭工具搜索(r151c:CLI 2.1.306 默认把 MCP 工具藏进工具搜索,
// 不关就看不到跨会话工具)。代价写在开关旁、开关前就能看到:所有 MCP 工具的说明都进上下文,提示变长。
const XSESSION_TOOLSEARCH_NOTE = '开启后，挂着跨会话工具的会话进程会关闭工具搜索：所有 MCP 工具的说明都会放进上下文，提示会变长。';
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
          <div className="text-xs text-ink font-body font-medium">跨会话消息</div>
          <div data-testid="xsession-notice" className="text-[0.75rem] text-ink-faint font-body">{XSESSION_NOTICE}</div>
          <div data-testid="xsession-toolsearch-note" className="text-[0.75rem] text-ink-faint font-body">{XSESSION_TOOLSEARCH_NOTE}</div>
        </div>
        <button data-testid="xsession-toggle" role="switch" aria-checked={enabled} onClick={toggle} disabled={busy}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative disabled:opacity-50 disabled:cursor-not-allowed ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      {enabled && (
        <div className="px-3 pb-2.5 flex items-center gap-2">
          <div data-testid="xsession-auto-budget" className={`flex-1 min-w-0 text-[0.75rem] font-body ${autoPaused ? 'text-amber-700' : 'text-ink-muted'}`}>
            {autoPaused ? '自动处理已暂停' : `过去 10 分钟自动处理 ${autoUsed} / ${autoLimit}`}
          </div>
          {autoPaused && (
            <button data-testid="xsession-auto-resume" onClick={resume} disabled={busy}
              className="shrink-0 px-2 py-0.5 rounded-md border border-canvas-deep text-[0.75rem] text-ink-muted font-body hover:border-accent/40 hover:text-ink transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
              恢复自动处理
            </button>
          )}
        </div>
      )}
      {enabled && (
        <div data-testid="xsession-local-api-note" className="px-3 pb-2.5 text-[0.75rem] text-ink-faint font-body">{XSESSION_LOCAL_API_NOTE}</div>
      )}
      {(guardFailureAt || err || showResidual) && (
        <div className="px-3 pb-2.5 space-y-1">
          {showResidual && (
            <div className="flex items-center gap-2">
              <div data-testid="xsession-residual" className="flex-1 min-w-0 text-[0.75rem] text-ink-muted font-body">{`仍有 ${unfinished} 条跨会话消息未处理。`}</div>
              <button data-testid="xsession-clear" onClick={clearResidual} disabled={busy}
                className="shrink-0 px-2 py-0.5 rounded-md border border-canvas-deep text-[0.75rem] text-ink-muted font-body hover:border-error/40 hover:text-error transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
                清空
              </button>
            </div>
          )}
          {guardFailureAt && (
            <div data-testid="xsession-guard-warning" className="text-[0.75rem] text-amber-700 font-body">
              {`最近一次未能检查 CLI 原生消息的目标（${fmtXsGuardTime(guardFailureAt)}），GUI 会话之间的原生消息可能未被引导。`}
            </div>
          )}
          {err && <div className="text-[0.75rem] text-error font-body">{err}</div>}
        </div>
      )}
    </div>
  );
}

function SessionTab({ settings, onSave, onEnvPatch, saving }) {
  const env = settings?.env || {};
  return (
    <div className="space-y-3">
      <div id="set-persistent-chat"><PersistentChatToggle /></div>
      <div id="set-stall-timeout"><StallTimeoutSelect /></div>
      <div id="set-prompt-suggestions"><PromptSuggestionsToggle /></div>
      <div id="set-image-inline"><ImageInlineSection /></div>
      <div id="set-worktree-visibility"><WorktreeVisibilityToggle /></div>
      <div id="set-restore-last"><RestoreLastSessionToggle /></div>
      <div id="set-max-budget"><MaxBudgetInput /></div>
      <div id="set-prompt-snapshot"><PromptCacheSnapshotToggle /></div>
      <div id="set-disable-response-compression"><DisableResponseCompressionToggle /></div>
      <div id="set-auto-compact"><AutoCompactWindowSelect settings={settings} onSave={onSave} saving={saving} /></div>
      <div id="set-small-fast-model"><SmallFastModelInput env={env} onEnvPatch={onEnvPatch} saving={saving} /></div>
      <div id="set-xsession"><XsessionSettingsSection /></div>
    </div>
  );
}


// 修正批#7:原 ProviderTab 已删(ProviderManager 迁独立弹窗/手机全屏页)。环境变量
// 编辑器保留,迁入 高级 tab —— 默认折叠;展开后每项可改值/删除,底部可新增,改完即
// 写回 settings.json 的 env。
function EnvVarsSection({ settings, onEnvPatch, saving }) {
  const [showEnv, setShowEnv] = useState(false);
  const env = settings?.env || {};
  const envKeys = Object.keys(env);
  return (
    <div id="set-env-editor" className="border border-canvas-deep rounded-lg overflow-hidden">
      <button onClick={() => setShowEnv((v) => !v)}
        className="w-full flex items-center gap-2 px-3 py-2.5 hover:bg-canvas-warm/60 text-left">
        {showEnv ? <ChevronDown size={12} className="text-ink-faint" /> : <ChevronRight size={12} className="text-ink-faint" />}
        <span className="text-xs text-ink-muted font-body flex-1">环境变量</span>
        <span className="text-xs text-ink-soft font-mono">{envKeys.length} 个</span>
      </button>
      {showEnv && <EnvEditor env={env} onEnvPatch={onEnvPatch} saving={saving} />}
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
          <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">
            <span>允许联网获取同步歌词（lrclib.net）</span>
            <EffectBadge level="immediate" />
          </div>
          <div className="text-[0.75rem] text-ink-faint font-body">
            仅向开源歌词库 lrclib.net 发送当前曲目的歌名、歌手、专辑名与时长，不上传任何账号、Cookie 或聊天内容，歌词仅内存缓存不落盘。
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
        <div data-testid="media-lyrics-notice" className="text-[0.75rem] text-ink-muted font-body leading-relaxed space-y-0.5">
          <div>关闭后立即生效，不向外部歌词服务发起任何网络请求，同时清空当前页面的歌词内存缓存；本机系统媒体状态与播放控制不受影响。</div>
        </div>
        {err && <div data-testid="media-lyrics-error" className="text-[0.75rem] text-error font-body">{err}</div>}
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
          <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5">
            <span>禁用模型响应压缩</span>
            <EffectBadge level="immediate" />
          </div>
          <div className="text-[0.75rem] text-ink-faint font-body">
            遇到代理或中转站截断压缩响应流时开启，同时作用于 CLI 环境变量（CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION=1）与本地代理上游请求头（Accept-Encoding: identity）。默认关闭。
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
          <div data-testid="disable-response-compression-error" className="text-[0.75rem] text-error font-body">{err}</div>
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
          <div className="text-xs text-ink font-body font-medium flex items-center gap-1.5"><span>发送时直接带上图片</span><EffectBadge level="immediate" /></div>
          <div className="text-[0.75rem] text-ink-faint font-body">开启时（默认），发送带图片的消息，应用把图片本身直接交给 Claude Code，模型能不能看到图片不再取决于图片大小（单张或一条消息合计上限 20MB）。</div>
        </div>
        <button data-testid="image-inline-toggle" role="switch" aria-checked={enabled} onClick={toggle} aria-label="发送时直接带上图片"
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="px-3 pb-3 space-y-2">
        <div data-testid="image-inline-notice" className="text-[0.75rem] text-ink-muted font-body leading-relaxed space-y-0.5">
          <div>关闭后回到原来的做法：只把图片的文件路径交给 Claude Code，超过 256KB 的图片它不会直接交给模型。改动立即生效，不用重启。</div>
          <div>已经发出的图片会留在所在的会话里。会话因为图片太多或某张图片而每次发送都报错时，回退到带图的那条消息之前，或者新开一个会话。</div>
        </div>
        {err && <div data-testid="image-inline-error" className="text-[0.75rem] text-error font-body">{err}</div>}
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
          <div className="text-xs text-ink font-body font-medium">第三方 provider 的自动档</div>
          <div className="text-[0.75rem] text-ink-faint font-body">开启后，第三方 provider 下的权限档选择器里出现「自动」档：由你设置的审核模型逐个操作判定是否执行。默认关闭。</div>
        </div>
        <button data-testid="third-party-auto-toggle" role="switch" aria-checked={enabled} onClick={toggle} disabled={official}
          className={`shrink-0 w-9 h-5 rounded-full transition-colors relative disabled:opacity-50 disabled:cursor-not-allowed ${enabled ? 'bg-accent' : 'bg-ink-faint/30'}`}
          title={enabled ? '已开启' : '已关闭'}>
          <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
        </button>
      </div>
      <div className="px-3 pb-3 space-y-2">
        {official && (
          <div data-testid="third-party-auto-official" className="text-[0.75rem] text-ink-muted font-body">当前是官方端点：自动档不受此开关影响。</div>
        )}
        <div data-testid="third-party-auto-notice" className="text-[0.75rem] text-ink-muted font-body leading-relaxed space-y-0.5">
          <div>审核由你设置的模型完成，判错会放行危险操作；较弱的模型判错更多。</div>
          <div>每个需要审核的操作会向当前 provider 额外发 1–2 次请求，每次约 3 万输入 token（2026-10 实测，随对话变长而增加）。</div>
          <div>审核请求包含待执行的命令、文件路径和部分对话内容，会发给当前 provider。</div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[0.75rem] text-ink font-body shrink-0">审核模型</span>
          <select data-testid="auto-audit-model-select" value={shownModel} disabled={modelDisabled || pendingModel !== null}
            onChange={(e) => pickModel(e.target.value)}
            className="min-w-0 flex-1 text-[0.75rem] font-body bg-canvas border border-canvas-deep rounded px-2 py-1 disabled:opacity-50">
            <option value="">跟随默认模型</option>
            {models.map((m) => (
              <option key={m} value={m} disabled={unusable.has(m)}>{unusable.has(m) ? `${m}（不可用作审核模型）` : m}</option>
            ))}
          </select>
        </div>
        {status && !official && !providerId && (
          <div className="text-[0.75rem] text-ink-muted font-body">未识别当前 provider，无法设置审核模型。</div>
        )}
        {status && !official && status.enabled === true && status.auditModelSource === 'default' && status.auditModel && (
          <div data-testid="auto-audit-model-unset" className="text-[0.75rem] text-amber-700 font-body">{`尚未选择审核模型，当前使用该 provider 的默认模型 ${status.auditModel}。`}</div>
        )}
        {/* r151q:当前审核模型在不可用名单里(第三方,服务端判定)。这时服务端不再注入它,命令行改用内置名,
            经本地代理又被映射成主模型 —— 实际是主模型在审核,必须说清楚并引导改选。 */}
        {status && !official && status.auditModelUnusable === true && (
          <div data-testid="auto-audit-model-unusable" className="text-[0.75rem] text-amber-700 font-body"
            title={status.auditModel ? `当前审核模型:${status.auditModel}` : undefined}>
            该型号不能作为审核模型：命令行会改用内置的 claude-sonnet-5，经本地代理转成当前主模型来审核。建议改选列表里的其它模型。
          </div>
        )}
        <div data-testid="auto-audit-alias-note" className="text-[0.75rem] text-ink-faint font-body">审核模型存在 sonnet 档，并会作为分类器模型显式传给命令行；旧版命令行不认该变量时按 sonnet 档解析。</div>
        <div data-testid="auto-audit-model-hint" className="text-[0.75rem] text-ink-faint font-body">审核请求限定了很短的输出长度。把推理型模型设为审核模型时，它可能在限定长度内给不出结论，导致重复请求并拒绝操作。</div>
        {note && <div className="text-[0.75rem] text-amber-700 font-body">{note}</div>}
        {err && <div className="text-[0.75rem] text-error font-body">{err}</div>}
        <div>
          <button data-testid="auto-unavailable-reset" onClick={clearMarks} disabled={!hasMarks}
            className="px-2.5 py-1 rounded border border-canvas-deep text-[0.75rem] text-ink-muted font-body hover:border-accent/40 disabled:opacity-50 disabled:cursor-not-allowed">清除不可用标记</button>
        </div>
      </div>
    </div>
  );
}

const MCP_BADGE_META = {
  mcp_tool_param: ['MCP 参数', 'cg-tone-violet'],
  mcp_tool: ['MCP 工具', 'cg-tone-info'],
  mcp_server_wildcard: ['MCP 通配', 'cg-tone-warn'],
  mcp_server: ['MCP 整服', 'cg-tone-info'],
};

function PermissionsTab({ settings, onPermissionsUpdated, saving, saved }) {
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
      <div className="flex items-center justify-between text-[0.75rem] text-ink-faint">
        <span className="font-body">规则原子写入生效配置目录的 settings.json permissions 字段，终端 CLI 同样生效</span>
        {(saving || busy) && <span className="font-mono">保存中…</span>}
        {saved && !busy && <span className="font-mono text-success">已保存</span>}
      </div>

      {permError && (
        <div className="flex items-center gap-1.5 text-[0.75rem] text-error bg-error-subtle border border-error/25 rounded-lg px-2.5 py-2 font-body">
          <AlertCircle size={12} className="shrink-0" />
          <span>{permError}</span>
        </div>
      )}

      {lastWarnings.length > 0 && (
        <div className="rounded-lg border cg-tone-warn px-2.5 py-2 space-y-1 text-[0.75rem] font-body">
          {lastWarnings.map((w, i) => (
            <div key={`${w.code}-${i}`} className="flex items-start gap-1.5">
              <AlertTriangle size={12} className="shrink-0 mt-0.5" />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* MCP 参数级规则快捷构造器（仅 deny / ask） */}
      <div className="border border-canvas-deep rounded-lg p-3 bg-canvas-warm/40 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="text-[0.8125rem] font-medium text-ink font-body">MCP 参数级规则快捷构造器（拒绝 / 询问）</div>
          <select
            aria-label="MCP 参数规则目标列表"
            value={builderList}
            onChange={(e) => setBuilderList(e.target.value === 'ask' ? 'ask' : 'deny')}
            className="text-[0.75rem] bg-canvas border border-canvas-deep rounded px-2 py-1 text-ink font-body"
          >
            <option value="deny">拒绝 (deny)</option>
            <option value="ask">询问 (ask)</option>
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <input
              list="cgui-mcp-server-hints"
              value={builderServer}
              onChange={(e) => setBuilderServer(e.target.value)}
              placeholder="服务器名（如 demo / github）"
              className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono"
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
            className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono"
          />
          <input
            value={builderParam}
            onChange={(e) => setBuilderParam(e.target.value)}
            placeholder="参数名（如 repo / path）"
            className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono"
          />
          <input
            data-testid="mcp-param-pattern-input"
            value={builderPattern}
            onChange={(e) => setBuilderPattern(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) addBuilderRule(); }}
            placeholder="匹配模式（如 prod* / acme*）"
            className="w-full bg-canvas border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono"
          />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex-1 min-w-0 px-2 py-1 rounded bg-canvas border border-canvas-deep text-[0.75rem] font-mono text-ink-muted break-all">
            {builderPreview || '预览：mcp__<server>__<tool>(<param>:<pattern>)'}
          </div>
          <button
            type="button"
            onClick={addBuilderRule}
            disabled={!builderPreview || !builderValidation?.valid || busy}
            className="btn-accent text-[0.75rem] px-2.5 py-1 disabled:opacity-50 shrink-0"
          >
            添加 MCP 规则
          </button>
        </div>
        {builderValidation && !builderValidation.valid && (
          <div className="text-[0.75rem] text-error font-body flex items-center gap-1">
            <AlertCircle size={11} className="shrink-0" />
            <span>{builderValidation.error}</span>
          </div>
        )}
        {builderValidation?.valid && builderValidation.warnings?.length > 0 && (
          <div className="space-y-0.5 text-[0.75rem] cg-tone-warn border rounded px-2 py-1 font-body">
            {builderValidation.warnings.map((w, i) => (
              <div key={`${w.code}-${i}`} className="flex items-start gap-1">
                <AlertTriangle size={11} className="shrink-0 mt-0.5" />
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
              <span className={`text-xs font-medium ${key === 'deny' ? 'text-error' : key === 'ask' ? 'text-amber-700' : 'text-ink-soft'}`}>{label}</span>
              <span className="text-[0.75rem] text-ink-faint font-body flex-1">{desc}</span>
              <span className="text-[0.75rem] text-ink-faint font-mono">{lists[key].length}</span>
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
                          className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono"
                          autoFocus
                        />
                        <button
                          type="button"
                          onClick={saveEditRule}
                          disabled={!editValidation?.valid || busy}
                          className="shrink-0 px-2 py-1 rounded bg-accent text-on-accent text-[0.75rem] disabled:opacity-50"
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
                          <X size={11} />
                        </button>
                      </div>
                      {editValidation && !editValidation.valid && (
                        <div className="text-[0.75rem] text-error font-body">{editValidation.error}</div>
                      )}
                      {editValidation?.valid && editValidation.warnings?.length > 0 && (
                        <div className="text-[0.75rem] text-amber-800 font-body">
                          {editValidation.warnings.map((w, i) => <div key={i}>{w.message}</div>)}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div key={`${rule}-${idx}`} className="flex items-center gap-1.5 group">
                    {badgeMeta && (
                      <span className={`shrink-0 px-1.5 py-0.5 rounded border text-[0.6875rem] font-body leading-none ${badgeMeta[1]}`}>
                        {badgeMeta[0]}
                      </span>
                    )}
                    <code className="flex-1 text-[0.75rem] text-ink-muted font-mono break-all leading-snug">{rule}</code>
                    <button
                      type="button"
                      onClick={() => startEditRule(key, idx, rule)}
                      className="opacity-70 group-hover:opacity-100 p-1 hover:bg-canvas-warm rounded shrink-0"
                      title="编辑"
                      aria-label="编辑"
                    >
                      <Pencil size={11} className="text-ink-muted" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeRule(key, idx)}
                      className="opacity-70 group-hover:opacity-100 p-1 hover:bg-error/15 rounded shrink-0"
                      title="删除"
                      aria-label="删除"
                    >
                      <Trash2 size={11} className="text-error" />
                    </button>
                  </div>
                );
              })}
              {!lists[key].length && <div className="text-[0.75rem] text-ink-faint font-body">（无规则）</div>}
              <div className="space-y-1 pt-1">
                <div className="flex gap-1.5">
                  <input
                    value={draftVal}
                    onChange={(e) => setDrafts((prev) => ({ ...prev, [key]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) addRule(key); }}
                    placeholder="如 Bash(git *) / Read(//path/**) / WebFetch(domain:example.com)"
                    className="flex-1 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => addRule(key)}
                    disabled={!draftVal || !draftCheck?.valid || busy}
                    className="btn-accent text-[0.75rem] px-2.5 py-1 disabled:opacity-50"
                  >
                    添加
                  </button>
                </div>
                {draftCheck && !draftCheck.valid && (
                  <div className="text-[0.75rem] text-error font-body flex items-center gap-1">
                    <AlertCircle size={11} className="shrink-0" />
                    <span>{draftCheck.error}</span>
                  </div>
                )}
                {draftCheck?.valid && draftCheck.warnings?.length > 0 && (
                  <div className="text-[0.75rem] cg-tone-warn border rounded px-2 py-1 font-body space-y-0.5">
                    {draftCheck.warnings.map((w, i) => (
                      <div key={`${w.code}-${i}`} className="flex items-start gap-1">
                        <AlertTriangle size={11} className="shrink-0 mt-0.5" />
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
      <div className="text-[0.75rem] text-ink-faint bg-canvas-warm/60 border border-canvas-deep rounded-lg p-2.5 font-body leading-relaxed space-y-1">
        <div className="text-ink-muted font-medium">规则语法</div>
        <div>格式为 <code className="font-mono">Tool</code> 或 <code className="font-mono">Tool(specifier)</code>。裸工具名匹配该工具的全部调用。</div>
        <div>Bash 支持 <code className="font-mono">*</code> 通配，如 <code className="font-mono">Bash(npm run *)</code>；<code className="font-mono">Bash(ls:*)</code> 等价于 <code className="font-mono">Bash(ls *)</code>。复合命令须每段子命令各自命中规则。</div>
        <div>Read/Edit 用 gitignore 风格路径：<code className="font-mono">//</code> 开头为绝对路径（<code className="font-mono">Read(//Users/x/**)</code>），<code className="font-mono">~/</code> 为家目录，单个 <code className="font-mono">/</code> 开头相对设置文件所在目录。</div>
        <div>WebFetch 用 <code className="font-mono">domain:</code> 前缀；MCP 工具用 <code className="font-mono">mcp__server</code>、<code className="font-mono">mcp__server__tool</code> 或 <code className="font-mono">mcp__server__*</code>。</div>
        <div>MCP 参数级规则（仅限 <code className="font-mono">deny</code> / <code className="font-mono">ask</code> 单个精确工具）：<code className="font-mono">mcp__github__create_pull_request(repo:acme*)</code>。仅 <code className="font-mono">*</code> 为通配符，严格单参数（逗号与 <code className="font-mono">?</code> / <code className="font-mono">\</code> 按字面量匹配）；<code className="font-mono">allow</code> 不支持参数级规则或对服务器名使用 <code className="font-mono">*</code>。</div>
        <div>权限卡片选「始终允许」生成的规则会出现在此处的允许列表。</div>
      </div>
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
  useEffect(() => () => clearTimeout(projSavedTimerRef.current), []);

  // 与侧栏项目列表同一口径:/api/projects 减去 hiddenProjects(用户在侧栏隐藏过的,
  // 如 CLI 在 Temp 等目录跑过留下的 hash 残留)。此前裸取且只在挂载取一次 → 隐藏的
  // Temp 冒出来、面板开着期间新加的项目看不到(用户实报两方向不一致)。
  const loadProjects = () => {
    Promise.all([
      fetch('/api/projects').then((r) => r.json()).catch(() => []),
      fetch('/api/prefs/hidden-projects').then((r) => r.json()).catch(() => ({ hidden: [] })),
    ]).then(([pd, hd]) => {
      const list = Array.isArray(pd) ? pd : (pd.projects || []);
      const hidden = new Set(Array.isArray(hd?.hidden) ? hd.hidden : []);
      setProjects(list.filter((p) => !hidden.has(p.hash)));
    }).catch(() => {});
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
        <select value={scope} onChange={(e) => setScope(e.target.value)} onFocus={loadProjects}
          className="flex-1 min-w-0 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono">
          <option value="global">全局 — ~/.claude/settings.json（所有项目生效）</option>
          {projects.map((p) => (
            <option key={p.path} value={p.path}>项目 — {p.path}</option>
          ))}
        </select>
      </div>
      {scope !== 'global' && (
        <div className="text-[0.75rem] text-ink-faint font-body leading-snug">
          写入 <code className="font-mono">{scope}/.claude/settings.json</code>，仅在该项目内生效。技能自带的 hook 若只需在此项目使用，在此处添加即可（全局同名 hook 无需重复）。
        </div>
      )}
      <div className="flex items-center justify-between text-[0.75rem] text-ink-faint">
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
              {isOpen ? <ChevronDown size={11} className="text-ink-faint" /> : <ChevronRight size={11} className="text-ink-faint" />}
              <span className="text-xs font-mono text-ink-soft flex-1">{event}</span>
              <span className="text-[0.75rem] text-ink-faint font-mono">{count}</span>
            </button>
            {isOpen && (
              <div className="border-t border-canvas-deep/35 px-3 py-2 space-y-1.5">
                {groups.map((g, gi) => (
                  (g.hooks || []).map((h, ci) => (
                    <div key={`${gi}-${ci}`} className="flex items-start gap-2 group">
                      {g.matcher && (
                        <span className="chip font-mono shrink-0 mt-0.5" title="matcher">{g.matcher}</span>
                      )}
                      <code className="flex-1 text-[0.75rem] text-ink-muted font-mono break-all leading-snug">{h.command}</code>
                      <button onClick={() => removeHook(event, gi, ci)} disabled={projBusy}
                        className="opacity-0 group-hover:opacity-100 p-1 hover:bg-error/15 rounded shrink-0 disabled:opacity-30"
                        title="删除">
                        <Trash2 size={11} className="text-error" />
                      </button>
                    </div>
                  ))
                ))}
                {adding === event ? (
                  <div className="space-y-1.5 pt-2 border-t border-canvas-deep/35">
                    <input value={newMatcher} onChange={(e) => setNewMatcher(e.target.value)}
                      placeholder="matcher (可选，如 Bash, '' 匹配全部)"
                      className="w-full bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono" />
                    <textarea value={newCmd} onChange={(e) => setNewCmd(e.target.value)}
                      placeholder="shell 命令"
                      className="w-full h-16 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-[0.75rem] font-mono resize-none" />
                    <div className="flex gap-1.5">
                      <button onClick={() => addHook(event)} disabled={!newCmd.trim() || projBusy}
                        className="btn-accent text-[0.75rem] px-2.5 py-1">添加</button>
                      <button onClick={() => { setAdding(null); setNewCmd(''); setNewMatcher(''); }}
                        className="text-[0.75rem] px-2.5 py-1 text-ink-muted hover:text-ink">取消</button>
                    </div>
                  </div>
                ) : (
                  <button onClick={() => setAdding(event)}
                    className="text-[0.75rem] text-accent hover:underline flex items-center gap-1 font-body">
                    <Plus size={11} /> 新增 hook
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
      <div className="text-[0.75rem] cg-tone-warn border rounded-lg p-2.5 font-body leading-snug space-y-1">
        <div>⚠️ 这是 <code className="font-mono">~/.claude/settings.json</code> 全文。保存=覆盖此处显示的所有字段;你<b>没看到/不小心删掉</b>的 hooks/mcpServers/enabledPlugins 也会丢。</div>
        <div>编辑前先点右上角刷新,避免和「切 provider」/模型选择器的写入冲突(会用旧值覆盖新值)。一般场景建议用 更新/会话/Hooks 等专用 tab,不直接动这里。</div>
      </div>
      <textarea value={rawJson} onChange={(e) => setRawJson(e.target.value)}
        spellCheck={false}
        className="w-full h-[55vh] bg-canvas-warm border border-canvas-deep rounded-lg p-3 text-xs font-mono text-ink-soft resize-none focus:outline-none focus:border-accent/40 leading-relaxed" />
      <div className="flex gap-2">
        <button onClick={onSave} disabled={saving}
          className="btn-accent flex items-center gap-1.5 px-3 py-1.5 text-xs">
          {saved ? <Check size={12} /> : <Save size={12} />}
          {saved ? '已保存' : saving ? '保存中…' : '保存'}
        </button>
        <button onClick={onReset}
          className="px-3 py-1.5 bg-canvas-warm text-ink-faint text-xs font-body rounded-lg hover:text-ink-muted">重置</button>
        {/* 在文件管理器中定位 settings.json(macOS/Win 高亮该文件)。远程访问时作用在服务器本机。 */}
        <button onClick={() => fetch('/api/settings/reveal', { method: 'POST' }).catch(() => {})}
          title="在文件夹中显示 ~/.claude/settings.json"
          className="ml-auto flex items-center gap-1.5 px-3 py-1.5 bg-canvas-warm text-ink-faint text-xs font-body rounded-lg hover:text-ink-muted">
          <FolderOpen size={12} />在文件夹中显示
        </button>
      </div>
    </div>
  );
}
