// P2.0 组件抽离:ModelSelector / ProviderSwitcher / RemoteControlButton 从 App.jsx
// 迁出为独立文件 —— ChatInput(composer 工具行)与 App 都要用它们,而 App import
// ChatInput,留在 App.jsx 会形成循环 import。逻辑原样搬运,不改行为。
import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Check, X, Settings, Server, Loader2, Smartphone, Pencil, Cpu } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { clampPopoverX, popoverMaxWidth } from '../utils/popover.js';
import { ModelBadge, ProviderMark } from './ModelBadge.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { mergeProviderLists, rowIsCurrent, SOURCE_BADGE } from '../utils/providerList.js';
import { resolveSelectorModel } from '../utils/routing.js';
import { nativeContextWindow } from '../utils/contextWindow.js';
import { notifyOauthMissing } from '../utils/officialAuth.js';
import { ModelPickModal, replaceModelLines, stripJunkModels } from './ModelPickModal.jsx';
import { fetchProviderList, getCachedProviderList } from '../utils/providerListFetch.js';
import ProviderListWarning from './ProviderListWarning.jsx';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { EFFORT_LEVELS, effortCapsFor, effortAllowed, effortMemoryKey, effortSourceNote, useEffortFallback, sanitizeGlobalEffort, readGlobalEffort, readOwnEffort, sanitizeCustomModels } from '../utils/effortCaps.js';

const EMPTY_ARRAY = Object.freeze([]);

// r125:从 GET /api/providers 的三张表里认出"当前激活的是哪一条、属于哪一类、勾选结果写回哪个键"。
// 自定义优先(可编辑项吞并同名导入项时,激活的是自定义那条);官方行(category official)的选择键
// 恒为 builtin-official(列表在已导入机器上给的就是这个合成 id,真 cc-switch 官方行 id 也归到它);
// 其余 claude / openai 导入行以自己的 id 为键。三张表都没有 isCurrent 时返回 null(由调用方兜底)。
export const BUILTIN_OFFICIAL_ID = 'builtin-official';
export function resolveCurrentProvider(d) {
  const custom = (Array.isArray(d?.customProviders) ? d.customProviders : []).find((p) => p?.isCurrent);
  if (custom) return { kind: 'custom', id: custom.id, name: custom.name, type: custom.type, baseURL: custom.baseURL, models: custom.models || [], selectionKey: null };
  const claude = (Array.isArray(d?.providers) ? d.providers : []).find((p) => p?.isCurrent);
  if (claude) {
    const official = claude.category === 'official' || claude.id === BUILTIN_OFFICIAL_ID;
    return { kind: official ? 'official' : 'claude', id: claude.id, name: claude.name, models: claude.models || [], selectionKey: official ? BUILTIN_OFFICIAL_ID : claude.id };
  }
  const openai = (Array.isArray(d?.openaiProviders) ? d.openaiProviders : []).find((p) => p?.isCurrent);
  if (openai) return { kind: 'openai', id: openai.id, name: openai.name, models: openai.models || [], selectionKey: openai.id };
  return null;
}

// 修正批#6:来源徽章(切换卡片/管理页/手机页共用)。官方不打徽章(它是基准项,
// 恒置顶);合并了同名 cc-switch 导入项的自定义条目加提示。
export function ProviderSourceBadge({ p }) {
  if (p.source === 'official') return null;
  const merged = (p.dupOf || []).some((d) => d.source === 'ccswitch' || d.source === 'openai');
  return (
    <span
      className="text-[0.6875rem] px-1 py-px bg-canvas-warm border border-canvas-deep text-ink-faint rounded font-body shrink-0"
      title={merged ? '同名的 cc-switch 导入项已合并进此条(以可编辑的自定义项为准)' : undefined}>
      {SOURCE_BADGE[p.source] || p.source}{merged ? '·含导入' : ''}
    </span>
  );
}

// 修正批#3:统一弹层壳。portal 到 body + fixed 定位 → 不受任何祖先 stacking
// context / transform 影响(已知陷阱:animate-glass-rise fill:both 残留 transform、
// glass 系列 isolation),恒在顶层(zIndex 9999,与 CtxBadge 明细弹层同层),弹层
// 背景为 .glass-popover 的全不透明 canvas 色 → 不透底。定位:锚点矩形量出后按
// drop/align 摆放,放不下先翻转到另一侧,仍不够则夹紧回视口(pad 8px);内容异步
// 变高(如 Provider 列表加载)由 ResizeObserver 触发重量。所有坐标按 --ui-zoom
// 折算(rect 是视觉px,fixed left/top 是布局px —— CtxBadge 同款修法)。
// outside-click/Esc 关闭由本组件统一处理(portal 后内容不在锚点 wrap 内,调用方
// 自己的 contains 判定会误关,调用方不要再挂自己的 document 监听)。
// r11-p5-2 扩参(向后兼容,默认不变):gap = 锚点与弹层的纵向间距(px,默认 8);
// clampSelector = 水平容器夹紧的选择器(如 '.sidebar-flank'):弹层右缘 ≤ 容器右缘-8、
// 宽度上限 = 容器宽-16(窄侧栏),容器找不到回落纯视口夹紧。既有消费点不传 = 零行为变化。
// r13-p2-2 修:position:fixed 的【style px ↔ getBoundingClientRect px】换算关系在
// zoom 语境下随内核而异(WebKit 与 Chromium 口径不一致 —— 与 p5-1 刻度回归同族坑:
// 跨 API 的缩放假设不可移植)。原来按 --ui-zoom 除,Chromium 对、WKWebView 偏上
// (0.2.293「菜单挡住标题」与 0.2.298「菜单与行不对齐」同一根因)。
// 这里不再假设:用一枚隐藏探针实测 style→rect 的 scale 与 offset(两点标定),
// 之后所有定位按实测关系换算,任何内核任何 zoom 恒准。按 zoom 值缓存。
let fixedCalib = null;
let fixedCalibKey = '';
export function fixedCalibration() {
  const key = `${document.documentElement.style.zoom || '1'}`;
  if (fixedCalib && fixedCalibKey === key) return fixedCalib;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;left:0;top:0;width:10px;height:10px;visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  const r0 = probe.getBoundingClientRect();
  probe.style.left = '100px';
  probe.style.top = '100px';
  const r1 = probe.getBoundingClientRect();
  probe.remove();
  const sx = (r1.left - r0.left) / 100 || 1;
  const sy = (r1.top - r0.top) / 100 || 1;
  fixedCalib = { ox: r0.left, oy: r0.top, sx, sy };
  fixedCalibKey = key;
  return fixedCalib;
}

// r13-p2-2 扩参:topAlignRef = 所在行元素 ref。传了则弹层【顶缘与该行顶缘齐平】
// (dsh 式:菜单贴着行的顶部展开,不再在行下方另起一段),放不下时回落视口夹紧;
// 不传 = 既有行为逐字不变。
// testId:可选可测锚,透传到浮层根元素(不传 = 不加属性,既有调用方零变化)。
// 浮层是 portal,DOM 上不在触发按钮附近,只能由调用方在这里点名。
export function AnchoredPopover({
  anchorRef, open, onRequestClose, drop = 'down', align = 'left', gap: gapProp = 8,
  clampSelector = null, topAlignRef = null, ignoreOutsideSelector = null,
  disableEscapeClose = false, popoverRef = null, recalcKey = null, onPositionChange = null,
  onVisible = null,
  onMouseEnter = null, onMouseLeave = null,
  surfaceClassName = 'glass-popover cgui-pop-surface',
  role = 'dialog', className = '', 'data-testid': testId, children,
}) {
  const elRef = useRef(null);
  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  const [pos, setPos] = useState(null);
  const [bump, setBump] = useState(0);

  const setMergedRef = useCallback((node) => {
    elRef.current = node;
    if (popoverRef) popoverRef.current = node;
  }, [popoverRef]);

  useLayoutEffect(() => {
    if (open && recalcKey !== null) setBump((n) => n + 1);
  }, [open, recalcKey]);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const a = anchorRef?.current, el = elRef.current;
    if (!a || !el) return;
    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    // rect 空间 → style 空间:用实测标定换算(见 fixedCalibration 注释),不再按 z 硬除。
    const cal = fixedCalibration();
    const scaleX = cal.sx || z;
    const scaleY = cal.sy || z;
    const pad = 8 * scaleY, gap = gapProp * scaleY;
    const r = a.getBoundingClientRect();
    const m = el.getBoundingClientRect();
    // r299: macOS WKWebView 下 --ui-zoom !== 1 时 window.innerWidth/Height 与 getBoundingClientRect()
    // 坐标空间按 (cal.sx / z) 与 (scaleY / z) 对齐，避免跨空间混用导致翻转阈值偏差或溢出视口底边。
    const vw = window.innerWidth * (scaleX / z);
    const vh = window.innerHeight * (scaleY / z);
    const container = clampSelector ? document.querySelector(clampSelector)?.getBoundingClientRect() || null : null;
    let left = align === 'right' ? r.right - m.width : r.left;
    const availBelow = Math.max(0, vh - r.bottom - gap - pad);
    const availAbove = Math.max(0, r.top - gap - pad);
    const minFlipH = 220 * scaleY;
    const minClampH = 120 * scaleY;

    let top;
    let maxHeightRect = null;
    if (drop === 'up') {
      // 仅当首选上方装不下（m.height > availAbove）且空间不足 220、下方更大时才翻转，避免矮弹层误翻。
      const flipDown = m.height > availAbove && availAbove < minFlipH && availBelow > availAbove;
      if (flipDown) {
        top = r.bottom + gap;
        maxHeightRect = Math.max(minClampH, availBelow);
      } else {
        maxHeightRect = Math.max(minClampH, availAbove);
        const effH = Math.min(m.height, maxHeightRect);
        top = Math.max(pad, r.top - gap - effH);
      }
    } else {
      // r299: 向下弹出时优先保留锚点下方区域不盖住触发按钮；
      // 仅当下方装不下（m.height > availBelow）且可用高度 < 220、上方空间更大时才翻转向上，
      // 否则坚持向下弹出并钳制 maxHeight，绝不向上越界覆盖锚点按钮。
      const flipUp = m.height > availBelow && availBelow < minFlipH && availAbove > availBelow;
      if (flipUp) {
        maxHeightRect = Math.max(minClampH, availAbove);
        const effH = Math.min(m.height, maxHeightRect);
        top = Math.max(pad, r.top - gap - effH);
      } else {
        top = r.bottom + gap;
        maxHeightRect = Math.max(minClampH, availBelow);
      }
    }
    // r13-p2-2 顶对齐:与所在行顶缘齐平(优先于上面的上下展开/翻转结果)。
    const rowEl = topAlignRef?.current;
    if (rowEl) top = rowEl.getBoundingClientRect().top;
    if (rowEl) {
      maxHeightRect = Math.max(minClampH, vh - 2 * pad);
      const effH = Math.min(m.height, maxHeightRect);
      top = Math.min(Math.max(top, pad), Math.max(pad, vh - pad - effH));
    }
    // 水平:容器边界夹紧(p5-2)→ 视口夹紧兜底。
    left = clampPopoverX({ left, width: m.width, pad, vw, container });
    const mw = container ? popoverMaxWidth(container.width) : null;
    const nextPos = {
      left: (left - cal.ox) / cal.sx,
      top: (top - cal.oy) / cal.sy,
      maxWidth: mw != null ? mw / cal.sx : null,
      maxHeight: maxHeightRect != null ? Math.floor(maxHeightRect / scaleY) : null,
    };
    setPos((prev) => (
      prev
      && Math.abs(prev.left - nextPos.left) < 0.5
      && Math.abs(prev.top - nextPos.top) < 0.5
      && prev.maxWidth === nextPos.maxWidth
      && prev.maxHeight === nextPos.maxHeight
        ? prev
        : nextPos
    ));
    onPositionChangeRef.current?.();
  }, [open, drop, align, gapProp, clampSelector, topAlignRef, bump]);

  // 内容尺寸变化(异步列表加载)→ 重新定位。
  useLayoutEffect(() => {
    if (!open || !elRef.current) return;
    const ro = new ResizeObserver(() => setBump((n) => n + 1));
    ro.observe(elRef.current);
    return () => ro.disconnect();
  }, [open]);

  // 浮层首次从 visibility:hidden 切换为 visible 并提交到 DOM 的同一微任务内通知调用方，
  // 便于同步把焦点移入弹层（visibility:hidden 时浏览器会忽略 .focus()）。
  const isVisible = Boolean(open && pos);
  useLayoutEffect(() => {
    if (isVisible) onVisibleRef.current?.();
  }, [isVisible]);

  // 审计批挂账:窗口 resize(含旋屏/软键盘改变视口)→ 锚点矩形已变,重量重摆;
  // 原来只在打开瞬间定位,resize 后弹层悬在旧坐标上错位/悬空。
  useEffect(() => {
    if (!open) return;
    const onResize = () => setBump((n) => n + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const isIgnoredOpen = () => !!(ignoreOutsideSelector && document.querySelector(ignoreOutsideSelector));
    const onDown = (e) => {
      if (ignoreOutsideSelector && e.target instanceof Element && e.target.closest(ignoreOutsideSelector)) return;
      if (elRef.current?.contains(e.target)) return;
      if (anchorRef?.current?.contains(e.target)) return;
      onRequestClose?.('outside');
    };
    // stopPropagation:关弹层的 Esc 不冒到 window 上的会话级监听(生成中单击即停)。
    // R1:相位挂 window 捕获(与灯箱/预览/文件树等浮层同款)。原来挂 document 冒泡 → 晚于
    // 右侧面板监听的 document 捕获,面板开着时这一击先关面板、弹层留着(层级颠倒)。
    // r147 K5:组字中的 Esc 是取消候选词(WebKit 上 isComposing 可能已为 false,只剩 keyCode 229),不关弹层。
    const onEsc = (e) => { if (e.key === 'Escape' && !isImeKeydown(e)) { if (disableEscapeClose || document.querySelector('[data-cgui-confirm]') || isIgnoredOpen()) return; e.stopPropagation(); onRequestClose?.('escape'); } };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ignoreOutsideSelector, disableEscapeClose]);

  if (!open) return null;
  const maxWidthStyle = pos?.maxWidth != null
    ? `min(${pos.maxWidth}px, calc(var(--app-w, 100vw) - 16px))`
    : 'calc(var(--app-w, 100vw) - 16px)';
  const maxHeightStyle = pos?.maxHeight != null
    ? `min(${pos.maxHeight}px, calc(var(--app-h, 100dvh) - 16px))`
    : 'calc(var(--app-h, 100dvh) - 16px)';
  const hasInternalScrollShell = /\boverflow-hidden\b/.test(className);
  return createPortal(
    <div ref={setMergedRef} role={role} data-testid={testId} data-cgui-popover-open="1"
      onMouseEnter={onMouseEnter || undefined}
      onMouseLeave={onMouseLeave || undefined}
      style={{
        position: 'fixed',
        left: pos ? pos.left : 0,
        top: pos ? pos.top : 0,
        zIndex: 9999,
        visibility: pos ? 'visible' : 'hidden',
        maxWidth: maxWidthStyle,
        maxHeight: maxHeightStyle,
        overflowY: hasInternalScrollShell ? undefined : 'auto',
      }}
      className={`${surfaceClassName ? `${surfaceClassName} ` : ''}${className}`}>
      {children}
    </div>,
    document.body,
  );
}

const REMOTE_STABLE_LABELS = Object.freeze(['远程', '连接中', '已激活']);

// Header button that hands the active session off to phone control. Like
// Claude Desktop, the server hosts `claude --remote-control --resume <id>` on a
// HIDDEN pseudo-terminal (node-pty) — no terminal window pops up. The Claude
// mobile app then takes over the SAME account/session via Anthropic's relay;
// the GUI keeps syncing via jsonl. While active, the composer is locked to
// avoid two processes writing the same session file. Clicking again reclaims.
// Disabled until the session exists (a sessionId is needed to --resume).
// stacked:顶栏用的竖排形态(图标上/文字下),与相邻的「主题」「设置」按钮同结构同高
// (px-1.5 py-1 + 15px 图标 + 9px 标签)。不传时保持横排小按钮,供手机菜单那行复用。
export function RemoteControlButton({ session, stacked }) {
  const [busy, setBusy] = useState(false);
  const sid = session?.sessionId || null;
  const cwd = session?.projectPath || null;
  const active = useStore((s) => (sid ? !!s.remoteControlled[sid] : false));
  // Remote Control 是第一方能力:CLI 自 2.1.196 起,ANTHROPIC_BASE_URL 指向 api.anthropic.com
  // 以外的主机即禁用。切第三方必写该变量 → 此时按钮置灰(服务端另有硬门,见
  // server/routes/remote-control.js;这里只是别让用户点了才知道)。门控写法同
  // useVisiblePermissionModes 的「自动」档。providerHint 判据是 base URL 主机名,回环代理
  // 落 'unknown' 而不是 'anthropic' —— 方向正确。
  const isOfficial = useStore((s) => (s.currentProvider?.providerHint || 'anthropic') === 'anthropic');

  // 激活期间轮询已有的状态端点:服务端在 pty 输出里发现 CLI 拒绝激活(未登录订阅 / 灰度
  // 未放量等)会杀掉进程并把状态改回未激活;RC 会话在手机侧结束时同理。不跟着解锁的话,
  // 按钮会一直显示「已激活」、输入框一直锁着,而手机根本没接上。
  useEffect(() => {
    if (!sid || !active) return;
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`/api/remote-control?sessionId=${encodeURIComponent(sid)}`);
        const d = await r.json();
        if (d?.active) return;
        useStore.getState().setRemoteControl(sid, false);
        // failure 由服务端读一次即清 → 多处挂载也只提示一次。
        if (d?.failure) confirmDialog('远程控制未能激活：' + d.failure);
      } catch {}
    }, 5000);
    return () => clearInterval(timer);
  }, [sid, active]);

  const toggle = async () => {
    if (!sid || busy) return;
    setBusy(true);
    try {
      const url = active ? '/api/remote-control/stop' : '/api/remote-control';
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, cwd }),
      });
      const d = await r.json();
      // r249a:远程控制的信任判定按码说明原因(家目录、无法核实、命令行里没有信任记录),不弹信任框
      if (!r.ok && d?.code === 'WORKSPACE_NOT_TRUSTED' && d?.trust?.nativeRequired) throw new Error('远程控制需要命令行里有这个工作区的信任记录（桌面客户端内的信任不算）。请先在终端里进入该文件夹运行 claude 并确认信任，再开启远程控制。');
      if (!r.ok) throw new Error(d.error || r.status);
      useStore.getState().setRemoteControl(sid, !active);
    } catch (e) {
      confirmDialog((active ? '收回远程控制失败：' : '开启远程控制失败：') + e.message);
    }
    setBusy(false);
  };

  const statusLabel = busy ? '连接中' : (active ? '已激活' : '远程');

  return (
    <button
      type="button"
      onClick={toggle}
      // 已激活时不受 provider 门控影响 —— 激活后切了 provider 仍需能点「收回控制」。
      disabled={!sid || busy || (!isOfficial && !active)}
      title={!sid
        ? '先发送一条消息创建会话，再开启远程控制'
        : active
          ? '已在手机上远程控制此会话 · 点击收回控制'
          : isOfficial
            ? '在手机上同账号控制此会话（用 Claude App 接管，需官方 Anthropic 端点 + claude.ai 订阅登录）'
            : '当前 provider 非官方 Anthropic，远程控制不可用。'}
      className={`border border-transparent transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        stacked
          ? 'px-1.5 py-1 rounded-lg flex flex-col items-center gap-0.5'
          : 'min-w-7 md:h-7 max-md:min-h-7 max-md:py-1 px-2 rounded-control flex items-center justify-center gap-1 text-[0.75rem] font-body'
      } ${active
        ? 'bg-success/15 text-success'
        : 'text-ink-muted hover:text-ink cg-hover'}`}
    >
      {busy
        ? <Loader2 size={stacked ? 15 : 13} className="shrink-0 animate-spin" />
        : <Smartphone size={stacked ? 15 : 13} className="shrink-0" />}
      <span className={`ctrl-label cgui-stable-btn border-0 ${stacked ? 'text-[0.6875rem] leading-none font-body' : 'whitespace-nowrap'}`}>
        {REMOTE_STABLE_LABELS.map((slot) => (
          <span key={slot} className="cgui-stable-slot" aria-hidden="true">
            <span className="cgui-stable-ghost-text" data-label={slot} />
          </span>
        ))}
        <span className="cgui-stable-slot">{statusLabel}</span>
      </span>
    </button>
  );
}

// r16-2:低额度红点。数据与用量面板那张额度卡同源(/api/provider-quota,服务端 60s
// 缓存,几处订阅者共享同一份),只有**当前激活的 provider** 有数据 —— 服务端只查它。
// 平时不占地方,只在余额低于阈值 / 用量超阈值时亮。
function useProviderQuotaLow() {
  const [low, setLow] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/provider-quota').then((r) => r.json())
      .then((d) => { if (alive) setLow(!!d?.low); }).catch(() => {});
    load();
    window.addEventListener('cgui:chat-done', load);
    window.addEventListener('cgui:provider-change', load);
    const id = setInterval(load, 120_000);
    return () => {
      alive = false;
      window.removeEventListener('cgui:chat-done', load);
      window.removeEventListener('cgui:provider-change', load);
      clearInterval(id);
    };
  }, []);
  return low;
}

// 点红点 = 跳用量面板(那里有完整的方向词/周期/重置时间)。stopPropagation 防止顺带
// 触发外层按钮(顶栏那颗是 popover 开关的兄弟节点,列表那颗是切换行的兄弟节点)。
function QuotaLowDot({ className = '', onJump }) {
  return (
    <button
      type="button"
      title="额度偏低 —— 点击查看用量面板"
      aria-label="额度偏低,查看用量面板"
      onClick={(e) => {
        e.stopPropagation();
        onJump?.();
        window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'usage' } }));
      }}
      className={`w-2 h-2 rounded-full bg-error shrink-0 ${className}`}
    />
  );
}

// 修正批#6:Provider 切换列表 —— 单一列表(mergeProviderLists,与管理页同一数据
// 选择器):官方置顶、其余按名称序,来源用小徽章标注,不再按来源分组。
// 点行即切,当前项打勾;增删改/测试/隐藏/导入在 设置→Provider(底部直达链)。
export function ProviderSwitchList({ onSwitched }) {
  // r125:首帧用最近一次成功的列表(模块级缓存),本组件每次展开都重新挂载,不能每次都从空列表起;
  // 加载失败(服务端报错 / 形状不对 / 超时)不动列表,只显示错误行 + 「重试」(P3-1)。
  const cached = getCachedProviderList();
  const [providers, setProviders] = useState(() => (Array.isArray(cached?.providers) ? cached.providers : []));
  const [openaiProviders, setOpenaiProviders] = useState(() => (Array.isArray(cached?.openaiProviders) ? cached.openaiProviders : []));
  const [customProviders, setCustomProviders] = useState(() => (Array.isArray(cached?.customProviders) ? cached.customProviders : []));
  const [listError, setListError] = useState('');
  // r126:服务端的结构化警告(某份配置 json 损坏 / cc-switch 库出错),每次重新打开本列表都重拉,修好即消失。
  const [listWarnings, setListWarnings] = useState(() => (Array.isArray(cached?.warnings) ? cached.warnings : []));
  const [hiddenProviders, setHiddenProviders] = useState(new Set());
  const [switching, setSwitching] = useState(false);
  const quotaLow = useProviderQuotaLow();
  // Optimistic current id(cc-switch db 的 is_current 我们不写,切换后本地标记)。
  const [activeId, setActiveId] = useState(null);

  const load = () => {
    // 同一时刻只有一个 /api/providers 在飞(fetchProviderList 在途复用,P3-2)。
    fetchProviderList().then((d) => {
      setProviders(d.providers);
      setOpenaiProviders(Array.isArray(d.openaiProviders) ? d.openaiProviders : []);
      setCustomProviders(Array.isArray(d.customProviders) ? d.customProviders : []);
      setListWarnings(Array.isArray(d.warnings) ? d.warnings : []);
      setListError('');
    }).catch((e) => setListError(e?.message || '加载失败'));
    fetch('/api/prefs/hidden-providers').then((r) => r.json())
      .then((d) => setHiddenProviders(new Set(Array.isArray(d.hidden) ? d.hidden : [])))
      .catch(() => {});
  };
  // 挂载即拉(本组件仅在 provider 段展开时挂载,展开即最新);外部改配置也跟着刷新。
  useEffect(() => {
    load();
    const onCh = () => load();
    window.addEventListener('cgui:provider-change', onCh);
    return () => window.removeEventListener('cgui:provider-change', onCh);
  }, []);

  // 审计批挂账:isCur 兼配 dupOf 里的 id(激活的是被合并的导入项时保留行照常高亮)。
  const isCur = (p) => rowIsCurrent(p, activeId);

  const switchTo = async (id, model) => {
    setSwitching(true);
    try {
      const r = await fetch('/api/provider/switch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { id, model } : { id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '切换失败');
      notifyOauthMissing(d); // r10-10:切官方但未检测到订阅登录 → 全局横幅指引
      setActiveId(id);
      useStore.getState().clearModelOverrides?.();
      useStore.getState().fetchProvider?.();
      useStore.getState().fetchModel?.();
      window.dispatchEvent(new CustomEvent('cgui:provider-change'));
      onSwitched?.();
    } catch (e) {
      confirmDialog('切换 provider 失败：' + e.message);
    }
    setSwitching(false);
  };

  // 修正批#7:「管理 Provider」不再跳设置(Provider tab 已删),改开独立管理弹窗
  // (App.jsx ProviderManagerModal 监听此事件)。
  const openManager = () => {
    onSwitched?.();
    window.dispatchEvent(new CustomEvent('cgui:open-provider-manager'));
  };
  // 行内编辑:直达管理弹窗并定位到该 provider(自定义项直接进编辑态;导入项的
  // 档位映射/模型管理本就在弹窗内联展开)。官方项无可编辑内容,不给按钮。
  // 手机端不派发此事件(管理走全屏页),按钮仅桌面显示。
  const openEdit = (p) => {
    onSwitched?.();
    window.dispatchEvent(new CustomEvent('cgui:open-provider-manager', { detail: { editId: p.id } }));
  };

  // 审计批挂账:hidden 传入选择器,在合并前过滤 —— 隐藏的导入项不参与吞并/不进「含导入」徽章。
  const rows = mergeProviderLists({ providers, openaiProviders, customProviders, hidden: hiddenProviders });

  return (
    <div>
      <p className="px-3 pt-1 text-[0.75rem] text-ink-faint font-body leading-snug">
        切换会改写 <code className="font-mono">~/.claude/settings.json</code>（自动备份），<b>对新发的消息生效</b>。
      </p>
      {rows.map((p) => (
        <div key={p.id} className={`flex items-center group/prov ${isCur(p) ? 'bg-accent-subtle' : ''}`}>
          {/* data-provider-id:INTERFACE-r125 §D 行锚点(挂在可点的切换按钮上,即"行"本身)。 */}
          <button disabled={switching} onClick={() => switchTo(p.id)} data-provider-id={p.id}
            className={`flex-1 min-w-0 text-left px-3 py-1.5 flex items-center gap-2 hover:bg-canvas-warm transition-colors ${switching ? 'opacity-50' : ''}`}>
            {/* r78:每行的 provider 头像(用户设的 emoji / 内置图标 / 上传图;未设按名字回落)。 */}
            <ProviderMark row={p} name={p.name} official={p.source === 'official'} size={15} />
            <span className={`flex-1 text-xs font-body truncate ${isCur(p) ? 'text-accent font-medium' : 'text-ink'}`}>{p.name}</span>
            {p.models?.length > 0 && <span className="text-[0.6875rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{p.models.length} 模型</span>}
            {p.type && p.source === 'custom' && <span className="text-[0.6875rem] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{p.type}</span>}
            <ProviderSourceBadge p={p} />
            {isCur(p) && <Check size={12} className="text-accent shrink-0" />}
          </button>
          {isCur(p) && quotaLow && <QuotaLowDot className="mr-1.5" onJump={() => onSwitched?.()} />}
          {p.source !== 'official' && (
            <button onClick={() => openEdit(p)} title="编辑该 Provider"
              className="p-1 mr-1.5 text-ink-faint hover:text-accent shrink-0 opacity-0 group-hover/prov:opacity-100 group-focus-within/prov:opacity-100 transition-opacity max-md:hidden">
              <Pencil size={12} />
            </button>
          )}
        </div>
      ))}
      {/* r126:配置文件损坏 / cc-switch 库出错的警告行(哪个文件、备份在哪、怎么处理;锚点 provider-list-warning)。 */}
      <ProviderListWarning warnings={listWarnings} className="mx-3 my-1" />
      {/* r125:加载失败只加一行说明 + 「重试」,上面的列表保持上一次成功的结果(P3-1)。 */}
      {listError && (
        <div data-testid="provider-list-error"
          className="mx-3 my-1 px-2 py-1.5 rounded border border-warning/30 bg-warning/10 text-[0.75rem] text-warning font-body flex items-center gap-2">
          <span className="flex-1 min-w-0 truncate" title={listError}>
            Provider 列表加载失败：{listError}{rows.length ? '。当前显示的是上一次加载的结果。' : ''}
          </span>
          <button type="button" onClick={load}
            className="shrink-0 px-1.5 py-0.5 rounded border border-warning/40 hover:bg-warning/15 transition-colors">重试</button>
        </div>
      )}
      <button onClick={openManager}
        className="w-full text-left px-3 py-2 mt-1 text-[0.75rem] text-accent hover:bg-canvas-warm border-t border-canvas-deep font-body flex items-center gap-1.5">
        <Settings size={12} /> 管理 Provider（增删改 · 测试 · 隐藏 · 导入）→
      </button>
    </div>
  );
}

// r277: 共享模型目录与当前 Provider 选择状态加载器。
// ModelSelector 迁入每个会话/首页输入框后，多屏会同时挂载多个实例，而空项目态也可能暂未挂载。
// 由本共享加载器负责单飞去重 + 订阅广播，ProviderSwitcher 与所有 ModelSelector 共用同一份请求与缓存，
// 既避免多屏重复刷 /api/model，又确保任何状态下顶栏 Provider 显示名与全局模型目录都第一时间就绪。
const _modelCatalogState = { provider: '', curProv: null, hasSelection: false, loaded: false };
const _modelCatalogListeners = new Set();
let _modelCatalogInflight = null;
let _modelCatalogListening = false;
let _modelCatalogSeq = 0;

function _emitModelCatalog() {
  const snap = {
    provider: _modelCatalogState.provider,
    curProv: _modelCatalogState.curProv,
    hasSelection: _modelCatalogState.hasSelection,
  };
  for (const fn of _modelCatalogListeners) {
    try { fn(snap); } catch {}
  }
}

function _patchModelCatalog(partial) {
  Object.assign(_modelCatalogState, partial);
  _emitModelCatalog();
}

export function loadModelCatalog(force = false) {
  if (!force && _modelCatalogInflight) return _modelCatalogInflight;
  if (!force && _modelCatalogState.loaded) return Promise.resolve(_modelCatalogState);
  const seq = ++_modelCatalogSeq;
  const job = (async () => {
    let modelOk = false;
    let provOk = false;

    const pModel = fetch('/api/model').then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then((data) => {
      if (seq !== _modelCatalogSeq) return;
      modelOk = true;
      const prov = data.provider || '';
      _modelCatalogState.provider = prov;
      useStore.setState({ providerName: prov });
      if (data.model) useStore.setState({ currentModel: data.model });
      if (Array.isArray(data.available)) useStore.setState({ availableModels: data.available });
      try {
        const defEffort = sanitizeGlobalEffort(data.defaultEffort);
        if (!readGlobalEffort() && defEffort) useStore.setState({ effort: defEffort });
        useStore.setState({ defaultEffort: defEffort });
      } catch {}
      _emitModelCatalog();
    }).catch(() => {});

    const pProv = Promise.all([
      fetchProviderList(),
      fetch('/api/provider-models').then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),
    ]).then(([d, pm]) => {
      if (seq !== _modelCatalogSeq) return;
      provOk = true;
      const cur = resolveCurrentProvider(d || {});
      const selections = (pm && typeof pm.selections === 'object' && pm.selections) || {};
      _modelCatalogState.curProv = cur;
      _modelCatalogState.hasSelection = !!(cur?.selectionKey && Array.isArray(selections[cur.selectionKey]) && selections[cur.selectionKey].length);
      _emitModelCatalog();
    }).catch(() => {});

    await Promise.all([pModel, pProv]);
    if (seq === _modelCatalogSeq && modelOk && provOk) {
      _modelCatalogState.loaded = true;
    }
    if (seq === _modelCatalogSeq && modelOk) {
      const prov = _modelCatalogState.provider;
      if (prov && !useStore.getState().fetchedByProvider[prov]) {
        const curId = _modelCatalogState.curProv?.id;
        fetch('/api/provider/fetch-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(curId ? { id: curId } : {}),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (seq !== _modelCatalogSeq || !d) return;
            useStore.getState().setFetchedModels(prov, Array.isArray(d.models) ? d.models : []);
          })
          .catch(() => {});
      }
    }
    return _modelCatalogState;
  })().finally(() => {
    if (_modelCatalogInflight === job) _modelCatalogInflight = null;
  });
  _modelCatalogInflight = job;
  return job;
}

function _ensureProviderChangeBridge() {
  if (_modelCatalogListening || typeof window === 'undefined') return;
  _modelCatalogListening = true;
  window.addEventListener('cgui:provider-change', () => {
    loadModelCatalog(true);
  });
}

// r304: 桌面 ModelSelector 与手机 MobileModelPage 共用同一份模型目录订阅与拉取/写回逻辑，
// 避免桌面/手机出现平行实现。
export function useModelCatalog() {
  const [catalog, setCatalog] = useState(() => ({
    provider: _modelCatalogState.provider,
    curProv: _modelCatalogState.curProv,
    hasSelection: _modelCatalogState.hasSelection,
  }));
  useEffect(() => {
    _ensureProviderChangeBridge();
    const onSnap = (snap) => setCatalog(snap);
    _modelCatalogListeners.add(onSnap);
    setCatalog((prev) => (
      prev.provider === _modelCatalogState.provider
      && prev.curProv === _modelCatalogState.curProv
      && prev.hasSelection === _modelCatalogState.hasSelection
        ? prev
        : {
            provider: _modelCatalogState.provider,
            curProv: _modelCatalogState.curProv,
            hasSelection: _modelCatalogState.hasSelection,
          }
    ));
    loadModelCatalog(false);
    return () => {
      _modelCatalogListeners.delete(onSnap);
    };
  }, []);
  return catalog;
}

export async function fetchProviderModelCandidates({
  curProv,
  provider,
  availableModels = EMPTY_ARRAY,
  customModels = EMPTY_ARRAY,
  fetched = EMPTY_ARRAY,
  hasSelection = false,
}) {
  let prov = curProv || _modelCatalogState.curProv;
  if (!prov) {
    try { await loadModelCatalog(false); } catch {}
    prov = _modelCatalogState.curProv;
  }
  if (!prov) {
    try {
      prov = resolveCurrentProvider(await fetchProviderList());
      if (prov) _patchModelCatalog({ curProv: prov });
    } catch {}
  }
  const isCustom = prov?.kind === 'custom';
  // 预勾集必须在写入实时目录之前取:官方 / 导入项没有选择时,下拉里并入的就是上一次的实时目录,
  // 拉完再算会把本次目录里的新模型也当成"正在显示"全部预勾。
  const safeCustomModels = sanitizeCustomModels(customModels);
  const shownBefore = isCustom
    ? (prov.models || [])
    : [...availableModels.map((m) => m.id), ...(hasSelection ? [] : fetched), ...safeCustomModels];
  const reqBody = prov?.id ? { id: prov.id } : {};
  const r = await fetch('/api/provider/fetch-models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reqBody),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  const models = Array.isArray(d.models) ? d.models : [];
  // 实时目录进 store(官方 / 导入项无选择时下拉照旧并入全部);失败 / 空目录不覆盖上一次的目录。
  const provKey = provider || _modelCatalogState.provider;
  if (models.length && provKey) useStore.getState().setFetchedModels(provKey, models);
  // r125:三类 provider 都走勾选弹窗(P2-1)——目录只作候选,确认的才写回。
  const candidates = stripJunkModels(models);
  if (!candidates.length) {
    // P2-4 / C4:失败或空目录不弹窗,给一句含「失败」或「未返回」的原因(上游 note 原样附后)。
    return {
      prov,
      candidates: [],
      existing: [],
      note: d.ok === false
        ? `拉取失败：${d.note || d.error || '上游未返回模型目录'}`
        : `未返回可用模型${d.note ? `：${d.note}` : ''}`,
    };
  }
  const candidateSet = new Set(candidates);
  const existing = isCustom ? shownBefore : [...new Set(shownBefore.filter((id) => candidateSet.has(id)))];
  return { prov, candidates, existing, note: '' };
}

// 勾选确认(r125 以勾选为准):该 provider 的 models = 弹窗最终勾选集(勾掉的移除、新勾的
// 加入;不在本次目录里的既有 id 原样保留,见 replaceModelLines),PUT 持久化。PUT 会同步
// 激活 provider 的模型快照,故 provider-change 事件后重读 /api/model 即见新列表。
// 官方 / 导入项(P2-2):选择 = 弹窗最终勾选 ∩ 本次目录,写进每 provider 模型选择存储
// (PUT /api/provider-models/<键>);服务端 /api/model 随即只给选择 + 当前模型 + 别名。
export async function savePickedProviderModels({ curProv, candidates = EMPTY_ARRAY, ids = EMPTY_ARRAY }) {
  const prov = curProv || _modelCatalogState.curProv;
  if (!prov || !ids.length) return { ok: false, skipped: true, note: '' };
  if (prov.kind === 'custom') {
    const nextModels = replaceModelLines(prov.models || [], candidates, ids);
    const r = await fetch(`/api/custom-providers/${prov.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: prov.name, type: prov.type, baseURL: prov.baseURL, models: nextModels }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || '保存失败');
    _patchModelCatalog({ curProv: { ...prov, models: nextModels } });
    await useStore.getState().fetchModel?.();
    window.dispatchEvent(new CustomEvent('cgui:provider-change'));
    return { ok: true, count: nextModels.length, note: `已更新模型列表：${nextModels.length} 个` };
  }
  const candidateSet = new Set(candidates);
  const selection = ids.filter((id) => candidateSet.has(id));
  if (!selection.length) return { ok: false, skipped: true, note: '未勾选任何模型，未做修改' };
  const r = await fetch(`/api/provider-models/${encodeURIComponent(prov.selectionKey)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ models: selection }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || '保存失败');
  _patchModelCatalog({ hasSelection: true });
  await useStore.getState().fetchModel?.();
  window.dispatchEvent(new CustomEvent('cgui:provider-change'));
  return { ok: true, count: selection.length, note: `已更新模型列表：${selection.length} 个` };
}

function formatComposerModelLabel(model) {
  if (!model) return '';
  return (model.replace(/\[.*?\]/g, '').replace(/-\d{8}$/, '').trim()) || model;
}

// 修正批#1b:Provider 独立按钮(顶栏,与模型分开)。弹层复用 ProviderSwitchList
// (切换真调 /api/provider/switch);`cgui:open-provider` 事件(错误回合"检查
// Provider 设置"按钮)指向本弹层 —— 顶栏单实例,respondOpenProvider 恒开。
// 挂载时触发共享 loadModelCatalog 确保无输入框空态下也能拉齐 providerName 与可用模型。
export function ProviderSwitcher({ hideLabel = false, tourAnchor = false, respondOpenProvider = false, drop = 'down' }) {
  const providerHint = useStore((s) => s.currentProvider?.providerHint || 'anthropic');
  const provider = useStore((s) => s.providerName || '');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const quotaLow = useProviderQuotaLow();
  const label = provider || (providerHint === 'anthropic' ? 'Anthropic' : providerHint);

  useEffect(() => {
    _ensureProviderChangeBridge();
    loadModelCatalog(false);
  }, []);

  useEffect(() => {
    if (!respondOpenProvider) return;
    const onOpenProvider = () => setOpen(true);
    window.addEventListener('cgui:open-provider', onOpenProvider);
    return () => window.removeEventListener('cgui:open-provider', onOpenProvider);
  }, [respondOpenProvider]);

  return (
    <div ref={wrapRef} className="relative" data-cgui="provider-selector" data-tour={tourAnchor ? 'provider-selector' : undefined}>
      <button onClick={() => setOpen(!open)}
        className="flex items-center gap-1 md:h-7 max-md:min-h-7 max-md:py-1 px-2 rounded-control text-ink-muted hover:text-ink cg-hover transition-colors"
        title={`Provider: ${label} — 点击切换;增删改/测试在弹层底部「管理 Provider」`}>
        <Server size={12} className="text-ink-muted shrink-0" />
        {!hideLabel && <span className="ctrl-label text-[0.75rem] font-body text-ink-muted whitespace-nowrap max-w-[96px] truncate">{label}</span>}
        <ChevronDown size={10} className="ctrl-caret text-ink-faint shrink-0" />
      </button>
      {/* r16-2:低额度红点(按钮的兄弟节点,不嵌套在 button 里) */}
      {quotaLow && <QuotaLowDot className="absolute -top-0.5 -right-0.5" />}
      <AnchoredPopover anchorRef={wrapRef} open={open} onRequestClose={() => setOpen(false)} drop={drop}
        className="w-72 max-w-[calc(var(--app-w,100vw)-1.5rem)] py-1 max-h-[min(60vh,calc(var(--app-h,100dvh)-6rem))] overflow-y-auto">
        {/* data-testid="provider-switch-list":INTERFACE-r125 §D 切换列表根(头 + 列表一起,即浮层里
            "同时罩住当前 provider 标题与「管理 Provider」的最深容器")。 */}
        <div data-testid="provider-switch-list">
          <div className="px-3 py-1.5 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body border-b border-canvas-deep">
            Provider · 当前 <b className="normal-case">{label}</b>
          </div>
          <ProviderSwitchList onSwitched={() => setOpen(false)} />
        </div>
      </AnchoredPopover>
    </div>
  );
}

// r325 模块 10: 宽屏（>=640px 且非粗指针）走桌面双互斥侧滑子菜单；极窄屏或触屏走卡片内原地钻取。
function readIsSideMenuMode() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(min-width: 640px)').matches && !window.matchMedia('(pointer: coarse)').matches;
}

function useIsSideMenuMode() {
  const [sideMode, setSideMode] = useState(readIsSideMenuMode);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mqWidth = window.matchMedia('(min-width: 640px)');
    const mqCoarse = window.matchMedia('(pointer: coarse)');
    const update = () => setSideMode(mqWidth.matches && !mqCoarse.matches);
    update();
    if (mqWidth.addEventListener) {
      mqWidth.addEventListener('change', update);
      mqCoarse.addEventListener('change', update);
      return () => {
        mqWidth.removeEventListener('change', update);
        mqCoarse.removeEventListener('change', update);
      };
    }
    mqWidth.addListener?.(update);
    mqCoarse.addListener?.(update);
    return () => {
      mqWidth.removeListener?.(update);
      mqCoarse.removeListener?.(update);
    };
  }, []);
  return sideMode;
}

// 桌面侧滑二级子菜单 Portal：水平优先右侧（gap 6px），右侧空间不足自动翻转左侧并夹紧视口 [4px] 边界。
function SideSubmenuPortal({
  hubPopoverRef, rowRef, open, layoutSeq, testId, role = undefined, ariaLabel = undefined,
  tabIndex = undefined, containerRef = null, onKeyDown = undefined,
  className = '', onMouseEnter, onMouseLeave, children,
}) {
  const subRef = useRef(null);
  const [pos, setPos] = useState(null);
  const [bump, setBump] = useState(0);

  const setMergedSubRef = useCallback((node) => {
    subRef.current = node;
    if (containerRef) containerRef.current = node;
  }, [containerRef]);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const hubEl = hubPopoverRef?.current;
    const subEl = subRef.current;
    if (!hubEl || !subEl) return;
    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const cal = fixedCalibration();
    const scaleX = cal.sx || z;
    const scaleY = cal.sy || z;
    const vw = window.innerWidth * (scaleX / z);
    const vh = window.innerHeight * (scaleY / z);
    const pad = 6 * scaleX;
    const padY = 6 * scaleY;
    const gap = 6 * scaleX;
    const hubRect = hubEl.getBoundingClientRect();
    const rowRect = (rowRef?.current || hubEl).getBoundingClientRect();
    const subRect = subEl.getBoundingClientRect();
    if (hubRect.width <= 0 || subRect.width <= 0) return;

    const availRight = vw - hubRect.right;
    let left = availRight >= subRect.width + 14 * scaleX
      ? hubRect.right + gap
      : hubRect.left - gap - subRect.width;
    left = Math.min(Math.max(left, pad), Math.max(pad, vw - pad - subRect.width));

    const maxHRect = Math.max(120 * scaleY, vh - 2 * padY);
    const effH = Math.min(subRect.height, maxHRect);
    let top = rowRect.top - 6 * scaleY;
    top = Math.min(Math.max(top, padY), Math.max(padY, vh - padY - effH));

    const nextPos = {
      left: (left - cal.ox) / cal.sx,
      top: (top - cal.oy) / cal.sy,
      maxHeight: Math.floor(maxHRect / scaleY),
    };
    setPos((prev) => (
      prev
      && Math.abs(prev.left - nextPos.left) < 0.5
      && Math.abs(prev.top - nextPos.top) < 0.5
      && prev.maxHeight === nextPos.maxHeight
        ? prev
        : nextPos
    ));
  }, [open, hubPopoverRef, rowRef, layoutSeq, bump, testId]);

  useLayoutEffect(() => {
    if (!open || !subRef.current) return;
    const ro = new ResizeObserver(() => setBump((n) => n + 1));
    ro.observe(subRef.current);
    return () => ro.disconnect();
  }, [open, testId]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => setBump((n) => n + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div
      ref={setMergedSubRef}
      role={role}
      aria-label={ariaLabel}
      tabIndex={tabIndex}
      data-testid={testId}
      onKeyDown={onKeyDown}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={{
        position: 'fixed',
        left: pos ? pos.left : 0,
        top: pos ? pos.top : 0,
        zIndex: 10000,
        visibility: pos ? 'visible' : 'hidden',
        maxWidth: 'calc(var(--app-w, 100vw) - 12px)',
        maxHeight: pos?.maxHeight != null ? `min(${pos.maxHeight}px, calc(var(--app-h, 100dvh) - 12px))` : 'calc(var(--app-h, 100dvh) - 12px)',
      }}
      className={`glass-popover cgui-pop-surface ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}

// 修正批#1b / r277 / r325 模块 10: 单一复合模型与思考强度入口（一级 2 行轻菜单 + 双互斥二级子菜单 + 极窄原地钻取）。
export function ModelSelector({ compact = false, permKey = null, effortPermKey = undefined, tourAnchor = false, drop = 'down', variant = 'default' }) {
  // 严格区分显式 null 与未传 undefined：首页传 permKey={HOME_DRAFT_KEY} effortPermKey={null} 维持写全局默认语义。
  const effectiveEffortKey = effortPermKey === undefined ? permKey : effortPermKey;
  const availableModels = useStore((s) => s.availableModels);
  const customModels = useStore((s) => s.customModels);
  const providerHint = useStore((s) => s.currentProvider?.providerHint || 'anthropic');
  const openAIProtocol = useStore((s) => (s.currentProvider?.protocol || 'anthropic') === 'openai');
  const defaultEffort = useStore((s) => s.defaultEffort || '');
  const modelEffortMeta = useStore((s) => s.modelEffortMeta);
  // 解析链(pin → 历史 → 全局,再叠 context1m)与徽章/发送同源,在 utils/routing.js。
  const currentModel = useStore((s) => resolveSelectorModel(s, permKey));
  const effort = useStore((s) => readOwnEffort(s.effortBySession, effectiveEffortKey, s.effort));
  const setModel = (id) => useStore.getState().setModelFor(permKey, id);

  const bareModelId = String(currentModel || '').replace(/\[1m\]/i, '');
  const caps = effortCapsFor(modelEffortMeta, currentModel);
  const effortMemKey = effortMemoryKey(providerHint, bareModelId);
  const locked = caps.reasoning === false;
  const visibleLevels = EFFORT_LEVELS.filter((e) => e.id === '' || effortAllowed(caps, e.id));
  const capsNote = effortSourceNote(modelEffortMeta, currentModel);
  const currentEffort = EFFORT_LEVELS.find((e) => e.id === effort) || EFFORT_LEVELS[0];
  const displayEffort = effortAllowed(caps, effort || '') ? currentEffort : EFFORT_LEVELS[0];

  const [fellNotice, setFellNotice] = useState(null);
  // r325: 回落钩子迁入复合 ModelSelector 顶层（位于 if (!currentModel) return null 之前），使用 effectiveEffortKey。
  useEffortFallback({
    permKey: effectiveEffortKey,
    bareModelId,
    meta: modelEffortMeta,
    effort,
    memoryKey: effortMemKey,
    setEffort: (id) => useStore.getState().setEffortFor(effectiveEffortKey, id),
    onNotice: (r) => {
      if (r.reason === 'fallback') {
        const label = EFFORT_LEVELS.find((x) => x.id === r.effort)?.label || r.effort;
        setFellNotice(`该模型不支持原档位,已回落「${label}」`);
      } else if (r.reason === 'locked' && effort) {
        setFellNotice('该模型不支持思考,已回落默认');
      }
    },
  });
  useEffect(() => {
    if (!fellNotice) return;
    const id = setTimeout(() => setFellNotice(null), 5000);
    return () => clearTimeout(id);
  }, [fellNotice]);

  const setEffort = (id) => {
    useStore.getState().setEffortFor(effectiveEffortKey, id);
    if (bareModelId) { try { localStorage.setItem(effortMemKey, id); } catch {} }
  };

  const [open, setOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState('none'); // 'none' | 'model' | 'effort'
  const [submenuOpenSource, setSubmenuOpenSource] = useState('explicit'); // 'hover' | 'explicit'
  const [hubLayoutSeq, setHubLayoutSeq] = useState(0);
  const isSideMenuMode = useIsSideMenuMode();

  const [customInput, setCustomInput] = useState('');
  const catalog = useModelCatalog();
  const provider = catalog.provider;
  const curProv = catalog.curProv;
  const hasSelection = catalog.hasSelection;
  const [fetchNote, setFetchNote] = useState('');
  const [fetching, setFetching] = useState(false);
  const [query, setQuery] = useState('');

  const wrapRef = useRef(null);
  const triggerBtnRef = useRef(null);
  const hubPopoverRef = useRef(null);
  const modelRowRef = useRef(null);
  const effortRowRef = useRef(null);
  const backBtnRef = useRef(null);
  const searchInputRef = useRef(null);
  const effortMenuRef = useRef(null);
  const effortLockedRef = useRef(null);
  const hoverIntentTimerRef = useRef(null);
  const leaveTimerRef = useRef(null);
  const prevOpenRef = useRef(false);
  const prevSideModeRef = useRef(isSideMenuMode);

  const fetched = useStore((s) => s.fetchedByProvider[provider]) || EMPTY_ARRAY;
  const [pickCandidates, setPickCandidates] = useState(null);
  const [pickExisting, setPickExisting] = useState(EMPTY_ARRAY);
  const isCustomProvider = curProv?.kind === 'custom';

  const clearHoverTimers = useCallback(() => {
    if (hoverIntentTimerRef.current) {
      clearTimeout(hoverIntentTimerRef.current);
      hoverIntentTimerRef.current = null;
    }
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  const isInputFocusedInModelSubmenu = useCallback(() => {
    const ae = typeof document !== 'undefined' ? document.activeElement : null;
    if (!ae) return false;
    const isInput = ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable;
    return !!(isInput && ae.closest?.('[data-testid="model-submenu"]'));
  }, []);

  const closeAll = useCallback(({ restoreFocus = false } = {}) => {
    clearHoverTimers();
    setActiveSubmenu('none');
    setOpen(false);
    if (restoreFocus) {
      try { triggerBtnRef.current?.focus(); } catch {}
      requestAnimationFrame(() => triggerBtnRef.current?.focus());
    }
  }, [clearHoverTimers]);

  const closeSubmenu = useCallback(({ restoreRowFocus = true } = {}) => {
    clearHoverTimers();
    setActiveSubmenu((prev) => {
      if (restoreRowFocus && prev !== 'none') {
        const rowEl = (prev === 'effort' ? effortRowRef : modelRowRef).current;
        try { rowEl?.focus(); } catch {}
        requestAnimationFrame(() => {
          (prev === 'effort' ? effortRowRef : modelRowRef).current?.focus();
        });
      }
      return 'none';
    });
  }, [clearHoverTimers]);

  const focusSubmenuTarget = useCallback((kind) => {
    requestAnimationFrame(() => {
      if (kind === 'model') {
        searchInputRef.current?.focus();
      } else if (kind === 'effort') {
        if (locked) {
          effortLockedRef.current?.focus();
        } else {
          const target = effortMenuRef.current?.querySelector('[aria-checked="true"]')
            || effortMenuRef.current?.querySelector('[role="menuitemradio"]');
          target?.focus();
        }
      }
    });
  }, [locked]);

  const openSubmenuExplicit = useCallback((kind, { focusInside = false } = {}) => {
    clearHoverTimers();
    setSubmenuOpenSource('explicit');
    setActiveSubmenu(kind);
    if (focusInside) focusSubmenuTarget(kind);
  }, [clearHoverTimers, focusSubmenuTarget]);

  const scheduleHoverSubmenu = useCallback((kind) => {
    if (!isSideMenuMode) return;
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    // model-submenu 内输入框聚焦时屏蔽另一行悬停抢切，防打字过程中斜移鼠标打掉面板。
    if (isInputFocusedInModelSubmenu()) return;
    if (activeSubmenu === kind) return;
    if (hoverIntentTimerRef.current) clearTimeout(hoverIntentTimerRef.current);
    hoverIntentTimerRef.current = setTimeout(() => {
      hoverIntentTimerRef.current = null;
      if (isInputFocusedInModelSubmenu()) return;
      setSubmenuOpenSource('hover');
      setActiveSubmenu(kind);
    }, 100);
  }, [isSideMenuMode, isInputFocusedInModelSubmenu, activeSubmenu]);

  const scheduleHoverLeave = useCallback(() => {
    if (!isSideMenuMode) return;
    if (hoverIntentTimerRef.current) {
      clearTimeout(hoverIntentTimerRef.current);
      hoverIntentTimerRef.current = null;
    }
    if (submenuOpenSource !== 'hover' || isInputFocusedInModelSubmenu()) return;
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null;
      if (isInputFocusedInModelSubmenu()) return;
      setActiveSubmenu('none');
    }, 150);
  }, [isSideMenuMode, submenuOpenSource, isInputFocusedInModelSubmenu]);

  const onHubPositionChange = useCallback(() => {
    setHubLayoutSeq((n) => n + 1);
  }, []);

  // 打开主轻菜单后初始焦点落至「模型」行。
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setActiveSubmenu('none');
      requestAnimationFrame(() => modelRowRef.current?.focus());
    }
    prevOpenRef.current = open;
  }, [open]);

  // 跨 640px 断点切入极窄钻取态时，若原焦点在被卸载的 Portal 子菜单内，下一帧自动承接至返回按钮。
  useEffect(() => {
    const wasSide = prevSideModeRef.current;
    prevSideModeRef.current = isSideMenuMode;
    if (wasSide && !isSideMenuMode && open && activeSubmenu !== 'none') {
      requestAnimationFrame(() => {
        const ae = document.activeElement;
        if (!ae || ae === document.body || !hubPopoverRef.current?.contains(ae)) {
          backBtnRef.current?.focus();
        }
      });
    }
  }, [isSideMenuMode, open, activeSubmenu]);

  // 顶层统一原生 window 捕获键盘监听（严格首行放行 IME 组字；同时覆盖侧滑态与极窄钻取态）。
  useEffect(() => {
    if (!open || activeSubmenu === 'none') return;
    const onSubmenuKey = (e) => {
      if (isImeKeydown(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSubmenu({ restoreRowFocus: true });
        return;
      }
      if (e.key === 'ArrowLeft' && isSideMenuMode) {
        const ae = document.activeElement;
        const inText = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
        if (!inText) {
          e.preventDefault();
          e.stopPropagation();
          closeSubmenu({ restoreRowFocus: true });
        }
      }
    };
    window.addEventListener('keydown', onSubmenuKey, true);
    return () => window.removeEventListener('keydown', onSubmenuKey, true);
  }, [open, activeSubmenu, isSideMenuMode, closeSubmenu]);

  const doFetch = async () => {
    setFetching(true); setFetchNote('');
    try {
      const { candidates, existing, note } = await fetchProviderModelCandidates({
        curProv, provider, availableModels, customModels, fetched, hasSelection,
      });
      if (!candidates.length) {
        setFetchNote(note);
      } else {
        setPickExisting(existing);
        // 先关掉下层弹层再开勾选弹窗，避免 zIndex 与 Esc 监听层叠冲突。
        closeAll({ restoreFocus: false });
        setPickCandidates(candidates);
        setFetchNote('');
      }
    } catch (e) { setFetchNote('拉取失败：' + e.message); }
    setFetching(false);
  };
  const applyPick = async (ids) => {
    const candidates = pickCandidates || [];
    setPickCandidates(null);
    try {
      const res = await savePickedProviderModels({ curProv, candidates, ids });
      if (res.note) setFetchNote(res.note);
    } catch (e) { setFetchNote('保存失败：' + e.message); }
  };

  const has1m = /\[1m\]/i.test(currentModel || '');
  const native1m = /claude|opus|sonnet|haiku|fable|mythos/i.test(currentModel || '')
    && nativeContextWindow((currentModel || '').replace(/\[1m\]/i, '')) >= 1_000_000;
  // 切换 1M 上下文保持模型子菜单与一级轻菜单打开。
  const toggle1m = () => {
    const base = (currentModel || '').replace(/\[1m\]/i, '');
    if (!base) return;
    setModel(has1m ? base : `${base}[1m]`);
  };
  const isForeignModel = (id) => {
    if (provider !== 'Anthropic' || !id) return false;
    const base = id.replace(/\[1m\]$/i, '');
    return !/claude/i.test(base) && !['sonnet', 'opus', 'haiku', 'fable'].includes(base);
  };
  const currentForeign = isForeignModel(currentModel);

  // 切换模型时保留当前 1M 标记，选中后关闭双菜单并归还焦点至触发按钮。
  const selectModel = (id) => {
    const base = id.replace(/\[1m\]/i, '');
    setModel(has1m ? `${base}[1m]` : base);
    closeAll({ restoreFocus: true });
  };

  const handleCustomSubmit = () => {
    const id = customInput.trim();
    if (id) { useStore.getState().addCustomModel(id); selectModel(id); setCustomInput(''); }
  };

  const onEffortMenuKeyDown = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const items = [...(effortMenuRef.current?.querySelectorAll('[role="menuitemradio"]') || [])];
    if (!items.length) return;
    e.preventDefault();
    const idx = items.indexOf(document.activeElement);
    let nextIdx = 0;
    if (e.key === 'ArrowDown') nextIdx = idx >= 0 ? (idx + 1) % items.length : 0;
    else if (e.key === 'ArrowUp') nextIdx = idx >= 0 ? (idx - 1 + items.length) % items.length : items.length - 1;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = items.length - 1;
    items[nextIdx]?.focus();
  };

  const q = query.trim().toLowerCase();
  const match = (id, name) => !q || id.toLowerCase().includes(q) || (name || '').toLowerCase().includes(q);
  const safeCustomModels = sanitizeCustomModels(customModels);
  const customRows = safeCustomModels
    .filter((id) => !availableModels.some((m) => m.id === id))
    .map((id) => ({ id, name: id.replace(/\[1m\]/i, ''), tier: '自定义', source: 'custom', context1m: /\[1m\]/i.test(id) }));
  const fetchedRows = ((isCustomProvider || hasSelection) ? EMPTY_ARRAY : fetched)
    .filter((id) => !availableModels.some((m) => m.id === id) && !safeCustomModels.includes(id))
    .filter((id) => match(id, id))
    .map((id) => ({ id, name: id }));

  if (!currentModel) return null;

  const isComposer = variant === 'composer';
  const shortModelLabel = formatComposerModelLabel(currentModel);
  const composerLabel = isComposer ? shortModelLabel : '';

  const modelSubmenuContent = (
    <>
      <div className="px-3 py-2 shrink-0 bg-canvas border-b border-canvas-deep">
        <div className="text-[0.75rem] text-ink-faint uppercase tracking-wider font-body flex items-center justify-between">
          <span>选择模型</span>
          {provider && provider !== 'Anthropic' && <span className="text-ink-ghost normal-case">{provider}</span>}
        </div>
        <p className="text-[0.75rem] text-ink-faint font-body mt-1 leading-snug">
          <b>alias</b> = CLI 接收 <code className="font-mono">sonnet/opus/haiku</code> 简称，由 CLI 解析到当前 tier 最新模型。
          {provider && provider !== 'Anthropic' && (
            <span className="block text-warning mt-0.5">
              ⚠ 当前 provider 是 <b>{provider}</b>，alias 可能被该 provider 重定向到其默认模型。建议用具体模型 ID。
            </span>
          )}
          {currentForeign && (
            <span className="block text-warning mt-0.5">
              当前模型 <code className="font-mono">{currentModel}</code> 不属于 Claude 官方端点，通常是切换 provider 后的残留。需在下方改选 claude 模型，或切回该模型所属的 provider。
            </span>
          )}
        </p>
        <div className="flex gap-1.5 mt-2">
          <input
            ref={searchInputRef}
            value={query}
            onFocus={() => setSubmenuOpenSource('explicit')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (isImeReactKeydown(e)) return; }}
            placeholder="搜索模型…"
            className="flex-1 min-w-0 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-xs text-ink focus:outline-none focus:border-accent/40"
          />
          <button type="button" onClick={doFetch} disabled={fetching}
            className="px-2 py-1 text-[0.75rem] border border-accent text-accent rounded disabled:opacity-50 shrink-0">
            {fetching ? '拉取中…' : '拉取最新'}
          </button>
        </div>
        <div className="flex gap-1.5 mt-1.5">
          <input
            type="text"
            value={customInput}
            onFocus={() => setSubmenuOpenSource('explicit')}
            onChange={(e) => setCustomInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) handleCustomSubmit(); }}
            placeholder="自定义模型 ID..."
            className="flex-1 min-w-0 bg-canvas-warm border border-canvas-deep rounded px-2 py-1 text-xs font-mono text-ink focus:outline-none focus:border-accent/40"
          />
          <button type="button" onClick={handleCustomSubmit} disabled={!customInput.trim()}
            className="px-2 py-1 text-[0.75rem] bg-accent text-on-accent rounded hover:bg-accent-hover disabled:bg-canvas-deep disabled:text-ink-ghost transition-colors shrink-0">
            应用
          </button>
        </div>
        {fetchNote && <div className="text-[0.75rem] text-ink-faint font-body mt-1">{fetchNote}</div>}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        <button
          type="button"
          role="switch"
          aria-checked={has1m}
          onClick={toggle1m}
          title={native1m
            ? '该模型原生 1M，开启无额外效果'
            : '给当前模型追加 [1m] 后缀（200K 原生窗口模型需开启此项以启用 1M 上下文；原生即 1M 的模型开启无额外效果；改动在下一条消息发出时生效）'}
          className="w-full text-left px-3 py-2 hover:bg-canvas-warm transition-colors flex items-center gap-2 border-b border-canvas-deep"
        >
          <div className="flex-1 min-w-0">
            <div className="text-xs font-medium text-ink font-body">1M 上下文</div>
            <div className="text-[0.75rem] text-ink-faint font-body leading-snug">
              给当前模型追加 <code className="font-mono">[1m]</code> 后缀，下一条消息发出时生效（原生 1M 模型无需开启）。
            </div>
          </div>
          <span className={`text-[0.6875rem] px-1.5 py-0.5 rounded font-mono shrink-0 ${
            has1m ? 'bg-accent text-on-accent' : 'bg-canvas-deep text-ink-faint'}`}>
            {has1m ? '已开启' : '关闭'}
          </span>
        </button>
        {availableModels.filter((m) => match(m.id, m.name)).map((m) => {
          const isAlias = m.source === 'cli-alias';
          const foreign = isForeignModel(m.id);
          const isSelected = !foreign && (currentModel === m.id || currentModel === `${m.id}[1m]`);
          return (
            <button type="button" key={m.id} onClick={() => selectModel(m.id)}
              className={`w-full text-left px-3 py-2 hover:bg-canvas-warm transition-colors flex items-center gap-2 ${
                isSelected ? 'bg-accent-subtle/50' : ''}`}>
              <div className="flex-1 min-w-0">
                <div className="text-xs font-medium text-ink font-body flex items-center gap-1.5">
                  {m.name}
                  {isAlias && (
                    <span className="text-[0.6875rem] px-1 py-px bg-warning/15 text-warning rounded font-mono"
                      title="CLI 解析的简称，实际模型由 CLI 决定">
                      alias
                    </span>
                  )}
                  {m.context1m && (
                    <span className="text-[0.6875rem] px-1 py-px bg-accent text-on-accent rounded font-mono"
                      title="1M tokens 上下文">
                      1M
                    </span>
                  )}
                  {foreign && (
                    <span className="text-[0.6875rem] px-1 py-px bg-warning/15 text-warning rounded font-mono"
                      title="该模型名不属于当前 provider(Claude 官方端点不提供它),通常是切换 provider 后残留在配置里的">
                      异常
                    </span>
                  )}
                </div>
                <div className="text-[0.75rem] text-ink-faint font-mono truncate">
                  {isAlias ? '由 CLI 解析到当前 tier 最新' : m.id}
                </div>
              </div>
              {m.tier && !isSelected && (
                <span className="text-[0.6875rem] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{m.tier}</span>
              )}
              {isSelected && <Check size={12} className="text-accent shrink-0" />}
            </button>
          );
        })}
        {customRows.filter((m) => match(m.id, m.name)).map((m) => (
          <div key={m.id}
            className={`w-full px-3 py-2 hover:bg-canvas-warm transition-colors flex items-center gap-2 ${
              (currentModel === m.id || currentModel === `${m.id}[1m]`) ? 'bg-accent-subtle/50' : ''}`}>
            <button type="button" onClick={() => selectModel(m.id)} className="flex-1 min-w-0 text-left">
              <div className="text-xs font-medium text-ink font-body flex items-center gap-1.5">
                {m.name}
                <span className="text-[0.6875rem] px-1 py-px bg-accent-subtle text-accent rounded font-mono">自定义</span>
                {m.context1m && <span className="text-[0.6875rem] px-1 py-px bg-accent text-on-accent rounded font-mono">1M</span>}
              </div>
              <div className="text-[0.75rem] text-ink-faint font-mono truncate">{m.id}</div>
            </button>
            {(currentModel === m.id || currentModel === `${m.id}[1m]`) && <Check size={12} className="text-accent shrink-0" />}
            <button type="button" onClick={() => useStore.getState().removeCustomModel(m.id)} title="移除自定义模型"
              className="p-1 text-ink-faint hover:text-error shrink-0"><X size={12} /></button>
          </div>
        ))}
        {fetchedRows.map((m) => (
          <button type="button" key={`f-${m.id}`} onClick={() => { useStore.getState().addCustomModel(m.id); selectModel(m.id); }}
            className={`w-full text-left px-3 py-2 hover:bg-canvas-warm transition-colors flex items-center gap-2 ${
              (currentModel === m.id || currentModel === `${m.id}[1m]`) ? 'bg-accent-subtle/50' : ''}`}>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-ink font-body truncate">{m.name}</div>
              <div className="text-[0.75rem] text-ink-faint font-mono truncate">实时拉取</div>
            </div>
            {(currentModel === m.id || currentModel === `${m.id}[1m]`) && <Check size={12} className="text-accent shrink-0" />}
          </button>
        ))}
      </div>
    </>
  );

  const effortSubmenuContent = (
    <>
      <div className="px-3 py-1.5 text-[0.75rem] text-ink-faint font-body border-b border-canvas-deep/60">
        {openAIProtocol ? '思考强度 (reasoning_effort)' : '思考强度'}
      </div>
      {!locked && capsNote && (
        <div className="px-3 py-1 text-[0.75rem] text-ink-faint font-body leading-snug">{capsNote}</div>
      )}
      {locked ? (
        <div
          ref={effortLockedRef}
          tabIndex={-1}
          className="px-3 py-2.5 text-[0.75rem] text-ink-faint font-body leading-snug focus:outline-none"
        >
          该模型声明不支持思考，本会话不传思考档位
        </div>
      ) : (
        <div ref={effortMenuRef} className="py-1">
          {visibleLevels.map((e) => {
            const desc = e.id !== '' ? e.desc
              : (effectiveEffortKey != null && defaultEffort)
                ? `跟随全局设置：${EFFORT_LEVELS.find((x) => x.id === defaultEffort)?.label || defaultEffort}`
                : '由模型自适应（不指定）';
            const checked = effort === e.id;
            return (
              <button
                key={e.id || 'default'}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`effort-option-${e.id || 'default'}`}
                onClick={() => { setEffort(e.id); closeAll({ restoreFocus: true }); }}
                className={`w-full text-left px-3 py-1.5 hover:bg-canvas-warm transition-colors flex items-center justify-between gap-2 ${checked ? 'bg-accent-subtle/60' : ''}`}
              >
                <div className="min-w-0">
                  <div className="text-[0.8125rem] font-medium text-ink font-body">{e.label}</div>
                  <div className="text-[0.75rem] text-ink-faint font-body leading-snug">{desc}</div>
                </div>
                {checked && <Check size={13} className="text-accent shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </>
  );

  const isDrillMode = !isSideMenuMode && activeSubmenu !== 'none';
  const hubPopoverClassName = isDrillMode
    ? (activeSubmenu === 'model'
      ? 'w-[min(320px,calc(var(--app-w,100vw)-1.5rem))] max-h-[min(60vh,calc(var(--app-h,100dvh)-6rem))] rounded-[12px] flex flex-col overflow-hidden'
      : 'w-[260px] max-w-[calc(var(--app-w,100vw)-1rem)] max-h-[min(60vh,calc(var(--app-h,100dvh)-6rem))] rounded-[12px] flex flex-col overflow-hidden')
    : 'w-[260px] max-w-[calc(var(--app-w,100vw)-1rem)] rounded-[12px] p-1.5';

  return (
    <div ref={wrapRef} className="relative min-w-0" data-cgui="model-selector" data-tour={tourAnchor ? 'model-selector' : undefined}>
      <button
        ref={triggerBtnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            closeAll({ restoreFocus: false });
          } else {
            setActiveSubmenu('none');
            setOpen(true);
            if (!_modelCatalogState.loaded) loadModelCatalog(false);
          }
        }}
        className={isComposer
          ? 'flex items-center gap-1 md:h-7 px-2 max-md:py-1 rounded-control cg-hover transition-colors min-w-0 max-w-full overflow-hidden'
          : `flex items-center gap-1 md:h-7 max-md:py-1 rounded-control cg-hover transition-colors overflow-hidden ${compact ? 'px-2' : 'px-2.5'}`}
        title={`模型: ${currentModel}${providerHint !== 'anthropic' ? `（provider: ${provider || providerHint}）` : ''} · 思考强度: ${locked ? '不支持' : displayEffort.label}`}
      >
        <Cpu size={13} className={`${isComposer ? 'cgui-model-icon ' : ''}text-ink-muted shrink-0`} />
        {isComposer ? (
          <>
            <span className="ctrl-label cgui-model-label text-[0.8125rem] font-body text-ink-soft whitespace-nowrap min-w-0 truncate max-w-[144px]">
              {composerLabel}
            </span>
            {has1m && (
              <span className="ctrl-label cgui-model-label text-[0.6875rem] font-mono text-accent shrink-0">1M</span>
            )}
            {!locked && (
              <span className="ctrl-label cgui-effort-label text-[0.75rem] font-body text-ink-muted whitespace-nowrap shrink-0">
                {displayEffort.label}
              </span>
            )}
          </>
        ) : (
          <span className="ctrl-label inline-flex items-center gap-1 max-w-[120px] overflow-hidden">
            <ModelBadge model={currentModel} compact={compact} />
            {provider && provider !== 'Anthropic' && !compact && (
              <span className="text-[0.6875rem] px-1 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">{provider}</span>
            )}
          </span>
        )}
        <ChevronDown size={12} className={`ctrl-caret text-ink-faint shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {fellNotice && (
        <div
          data-testid="effort-fallback-notice"
          className={`absolute left-1/2 -translate-x-1/2 ${drop === 'up' ? 'bottom-full mb-1' : 'top-full mt-1'} z-[120] px-2.5 py-1 rounded-md bg-ink/90 text-canvas text-[0.75rem] font-body whitespace-nowrap shadow-popover pointer-events-none`}
        >
          {fellNotice}
        </div>
      )}
      <AnchoredPopover
        anchorRef={wrapRef}
        popoverRef={hubPopoverRef}
        open={open}
        onRequestClose={(reason) => closeAll({ restoreFocus: reason === 'escape' })}
        drop={drop}
        disableEscapeClose={activeSubmenu !== 'none'}
        ignoreOutsideSelector="[data-testid='model-submenu'], [data-testid='effort-submenu']"
        recalcKey={`${activeSubmenu}:${isSideMenuMode ? 'side' : 'drill'}`}
        onPositionChange={onHubPositionChange}
        onMouseEnter={() => { if (leaveTimerRef.current) { clearTimeout(leaveTimerRef.current); leaveTimerRef.current = null; } }}
        onMouseLeave={scheduleHoverLeave}
        data-testid="model-hub-popover"
        className={hubPopoverClassName}
      >
        {isDrillMode ? (
          <>
            <div className="shrink-0 flex items-center gap-2 px-2.5 py-2 border-b border-canvas-deep bg-canvas">
              <button
                ref={backBtnRef}
                type="button"
                data-testid="model-hub-back"
                onClick={() => closeSubmenu({ restoreRowFocus: true })}
                className="inline-flex items-center gap-0.5 text-[0.75rem] text-accent hover:text-accent-hover font-body shrink-0 px-1 py-0.5 rounded"
              >
                ‹ 返回
              </button>
              <span className="text-[0.8125rem] font-medium text-ink font-body truncate">
                {activeSubmenu === 'model' ? '模型' : '思考强度'}
              </span>
            </div>
            {activeSubmenu === 'model' ? (
              <div data-testid="model-submenu" className="w-full flex-1 min-h-0 flex flex-col overflow-hidden">
                {modelSubmenuContent}
              </div>
            ) : (
              <div
                data-testid="effort-submenu"
                role={locked ? 'region' : 'menu'}
                aria-label={locked ? '思考强度说明' : '思考强度'}
                tabIndex={locked ? -1 : undefined}
                onKeyDown={!locked ? onEffortMenuKeyDown : undefined}
                className="w-full py-1 overflow-y-auto focus:outline-none"
              >
                {effortSubmenuContent}
              </div>
            )}
          </>
        ) : (
          <div role="menu" aria-label="模型与思考强度" className="flex flex-col gap-0.5">
            <button
              ref={modelRowRef}
              type="button"
              role="menuitem"
              data-testid="model-picker-row"
              aria-haspopup={isSideMenuMode ? 'menu' : undefined}
              aria-expanded={activeSubmenu === 'model'}
              onMouseEnter={() => scheduleHoverSubmenu('model')}
              onClick={() => openSubmenuExplicit('model', { focusInside: true })}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  effortRowRef.current?.focus();
                } else if ((isSideMenuMode && e.key === 'ArrowRight') || e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openSubmenuExplicit('model', { focusInside: true });
                }
              }}
              className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-[8px] text-left transition-colors ${activeSubmenu === 'model' ? 'bg-canvas-warm' : 'hover:bg-canvas-warm'}`}
            >
              <span className="text-[0.8125rem] font-medium text-ink font-body shrink-0">模型</span>
              <span className="flex-1 min-w-0 flex items-center justify-end gap-1">
                <span className="text-[0.8125rem] text-ink-muted font-body truncate">{shortModelLabel}</span>
                {has1m && <span className="text-[0.6875rem] font-mono text-accent shrink-0">1M</span>}
              </span>
              <ChevronRight size={13} className="text-ink-faint shrink-0" />
            </button>
            <div data-cgui="effort-selector" className="w-full">
              <button
                ref={effortRowRef}
                type="button"
                role="menuitem"
                data-testid="model-effort-row"
                aria-disabled={locked ? 'true' : undefined}
                aria-haspopup={!locked && isSideMenuMode ? 'menu' : undefined}
                aria-expanded={activeSubmenu === 'effort'}
                onMouseEnter={() => scheduleHoverSubmenu('effort')}
                onClick={() => openSubmenuExplicit('effort', { focusInside: true })}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    modelRowRef.current?.focus();
                  } else if ((isSideMenuMode && e.key === 'ArrowRight') || e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openSubmenuExplicit('effort', { focusInside: true });
                  }
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-[8px] text-left transition-colors ${
                  locked
                    ? 'opacity-55 hover:bg-canvas-warm/60'
                    : (activeSubmenu === 'effort' ? 'bg-canvas-warm' : 'hover:bg-canvas-warm')
                }`}
              >
                <span className={`text-[0.8125rem] font-medium font-body shrink-0 ${locked ? 'text-ink-muted' : 'text-ink'}`}>思考强度</span>
                <span className="flex-1 min-w-0 text-right text-[0.8125rem] text-ink-muted font-body truncate">
                  {locked ? '不支持' : displayEffort.label}
                </span>
                <ChevronRight size={13} className="text-ink-faint shrink-0" />
              </button>
            </div>
          </div>
        )}
      </AnchoredPopover>
      {open && isSideMenuMode && activeSubmenu === 'model' && (
        <SideSubmenuPortal
          hubPopoverRef={hubPopoverRef}
          rowRef={modelRowRef}
          open={true}
          layoutSeq={hubLayoutSeq}
          testId="model-submenu"
          onMouseEnter={clearHoverTimers}
          onMouseLeave={scheduleHoverLeave}
          className="w-80 py-1 rounded-[12px] flex flex-col overflow-hidden"
        >
          {modelSubmenuContent}
        </SideSubmenuPortal>
      )}
      {open && isSideMenuMode && activeSubmenu === 'effort' && (
        <SideSubmenuPortal
          hubPopoverRef={hubPopoverRef}
          rowRef={effortRowRef}
          open={true}
          layoutSeq={hubLayoutSeq}
          testId="effort-submenu"
          role={locked ? 'region' : 'menu'}
          ariaLabel={locked ? '思考强度说明' : '思考强度'}
          tabIndex={locked ? -1 : undefined}
          onKeyDown={!locked ? onEffortMenuKeyDown : undefined}
          onMouseEnter={clearHoverTimers}
          onMouseLeave={scheduleHoverLeave}
          className="w-52 py-1 rounded-[12px] overflow-y-auto focus:outline-none"
        >
          {effortSubmenuContent}
        </SideSubmenuPortal>
      )}
      {pickCandidates && (
        <ModelPickModal
          candidates={pickCandidates}
          existing={pickExisting}
          title={`选择模型（${curProv?.name || provider}）`}
          onClose={() => setPickCandidates(null)}
          onConfirm={applyPick}
        />
      )}
    </div>
  );
}
