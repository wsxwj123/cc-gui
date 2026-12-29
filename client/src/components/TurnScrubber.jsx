import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import { turnWaveWidth, layoutCompactPositions, distortPositions, buildTurnIndex, nearestTurnIndex, normalizePointerY, pointerLocalY, calibrateFromProbes } from '../utils/turnWave.js';

// 右侧竖向回合进度条(Claude Code/Codex 式线性波形 + macOS Dock 放大)。
// hover 线条向左拉长 + 浮窗显示该回合消息摘要,点击平滑滚动到该回合。
//
// r11-④(鱼眼版,对齐 dsh 效果):
//  · 布局:全部回合**等距紧凑**(不再按消息滚动位置比例分布),整簇垂直居中、永不
//    溢出容器(回合数×间距超高时整体压缩间距),所有回合始终全部渲染(无抽稀);
//  · 鱼眼:pointermove 时指针附近间距局部拉开(中心×3,高斯衰减 ±3 根内明显),
//    全簇重归一化 —— 总高/簇边界不变(distortPositions 纯函数,单测钉不变量);
//  · 命中:tooltip/点击/键盘步进全部在**变形后坐标**上二分解最近回合(所见即所得:
//    指针下那根 = 命中那根);波形宽度同样用变形后坐标距离;
//  · 工程:rAF 节流;线条 transform 过渡 ≤80ms 跟手;pointerleave 回弹等距;
//    卸载清理;role=slider + 上下键步进。
//
// 定位:作为 SessionDetail 根(position:relative)的 absolute 子元素,贴 right;
// 高度/纵向起点用 containerRef.offsetTop / offsetHeight(布局 px,与 CSS zoom 无关)
// —— 不用 fixed / getBoundingClientRect / window.innerWidth / --ui-zoom 换算,
// 因此在 GUI app 的缩放下也精确贴右缘,不会跑到中间挡文本。

const SHOW_DELAY = 220;
const HIDE_DELAY = 120;
const FISHEYE = { factor: 3 }; // sigma 缺省 = 3×平均间距(distortPositions 内部)
export default function TurnScrubber({ containerRef, turns, onNavigate, onJumpToTurn, scope = null }) {
  const rootRef = useRef(null);                // 本组件根,取其 offsetParent 作定位基准
  const [box, setBox] = useState(null);        // { top, height } 相对根
  const [pointerY, setPointerY] = useState(null);
  const [activeIdx, setActiveIdx] = useState(null); // 解算出的最近回合索引(hover/键盘共用)
  const activeIdxRef = useRef(null);                // rAF 回调里的同步判重(不吃 setState 时序)
  const [tipIdx, setTipIdx] = useState(null);
  const [olderLoading, setOlderLoading] = useState(false);
  const showTimer = useRef(0);
  const hideTimer = useRef(0);
  const pointerFrame = useRef(0);
  const pendingPointerY = useRef(null);
  const committedPointerY = useRef(null);
  // r13-p2-14:两点标定探针(与刻度同样的 translateY 定位),测布局px→client px 实际映射。
  const probe0Ref = useRef(null);
  const probeNRef = useRef(null);
  const PROBE_SPAN = 100;
  const readCalib = () => calibrateFromProbes(
    probe0Ref.current?.getBoundingClientRect(),
    probeNRef.current?.getBoundingClientRect(),
    PROBE_SPAN,
    parseFloat(document.documentElement.style.zoom) || 1, // r14-3:指针是视觉像素,需按 zoom 折回布局空间
  );

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    // box.top 必须是 containerRef 相对【本 scrubber 的 offsetParent】的偏移。此前直接用
    // el.offsetTop,但 containerRef 的 offsetParent(消息滚动列)与 scrubber 的 offsetParent
    // (面板根)不是同一个 → 差了标题栏高度(实测 79px),整条进度轨上移(#7)。累加 offsetTop
    // 到 scrubber 的定位基准(布局 px,与 zoom 无关)。rootRef 首帧未挂载时回落
    // el.offsetParent(旧行为),ResizeObserver 首个回调会带正确基准重算修正。
    const base = rootRef.current?.offsetParent || el.offsetParent;
    let top = 0, node = el;
    while (node && node !== base) { top += node.offsetTop; node = node.offsetParent; }
    setBox((prev) => (prev && prev.top === top && prev.height === el.offsetHeight)
      ? prev : { top, height: el.offsetHeight });
  }, [containerRef]);

  useLayoutEffect(() => { measure(); }, [measure]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onObs = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      measure();
    };
    const ro = new ResizeObserver(onObs);
    ro.observe(el);
    window.addEventListener('resize', onObs);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onObs);
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [containerRef, measure]);

  useEffect(() => () => {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
    cancelAnimationFrame(pointerFrame.current);
  }, []);

  // 等距紧凑基线(px)与当前(可能变形后)坐标。渲染/命中/波形全用同一份 positions,
  // 保证所见即所得;无指针时 positions === base(等距原样)。
  const base = useMemo(
    () => layoutCompactPositions(turns.length, box?.height || 0),
    [turns.length, box?.height],
  );
  const positions = useMemo(
    () => (pointerY == null ? base : distortPositions(base, pointerY, FISHEYE)),
    [base, pointerY],
  );

  // 平滑滚动到回合。不用 scrollIntoView/scrollTo 的 behavior:'smooth' —— 实测某些
  // webview(含本 app 的 WKWebView)对程序化平滑滚动不响应。用 rAF 手动缓动,处处可用。
  const scrollToTurn = (uuid) => {
    const el = containerRef.current;
    const node = el?.querySelector(`[data-turn-uuid="${uuid}"]`);
    if (!el || !node) return;
    const target = Math.max(0, node.offsetTop - 8);
    const start = el.scrollTop;
    const dist = target - start;
    onNavigate?.();
    if (Math.abs(dist) < 2) return;
    const dur = 320;
    let t0 = null;
    const ease = (p) => 1 - Math.pow(1 - p, 3);
    const step = (ts) => {
      if (t0 == null) t0 = ts;
      const p = Math.min(1, (ts - t0) / dur);
      // r340: 历史消息块启用 content-visibility: auto 时，视口上方块实测高度可能在滚动过程中更新，
      // 每帧重读 node.offsetTop 并在末尾对齐真实位置，确保跳转精准无偏差。
      const liveTarget = Math.max(0, node.offsetTop - 8);
      el.scrollTop = start + (liveTarget - start) * ease(p);
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  // 跳远:渐进挂载下很旧的轮**不在 DOM 里**(被裁掉了),既有 querySelector 会静默落空。
  // 先请宿主把挂载集合扩到目标行(onJumpToTurn 返回 true = 宿主接手),补齐要等下一帧才提交,
  // 所以轮询几帧再走上面的 DOM 滚动;宿主不接手(裁剪未启用 / 目标不在定稿列表里)则原样走。
  const jumpToTurn = (uuid) => {
    if (!onJumpToTurn || !onJumpToTurn(uuid)) return scrollToTurn(uuid);
    let tries = 0;
    const tryScroll = () => {
      if (containerRef.current?.querySelector(`[data-turn-uuid="${uuid}"]`)) return scrollToTurn(uuid);
      if (tries++ < 12) requestAnimationFrame(tryScroll);
    };
    requestAnimationFrame(tryScroll);
  };

  // r151l 判官修正:进度条的 turns 只是**已加载**的回合;范围提示里可一键补加载更早消息,
  // 加载后 turns 变长、进度条自动覆盖更早回合(先加载再点即可跳旧回合)。
  const loadOlder = async (e) => {
    e?.stopPropagation?.();
    if (olderLoading || !scope?.hasMore || typeof scope.onLoadOlder !== 'function') return;
    setOlderLoading(true);
    try { await scope.onLoadOlder(); } catch { /* 失败保持原范围,按钮恢复可点 */ } finally { setOlderLoading(false); }
  };

  // 索引变化 → 武装 tooltip(首次入场延迟 SHOW_DELAY;tooltip 已可见则即时跟随)。
  const armTip = (i) => {
    clearTimeout(hideTimer.current);
    clearTimeout(showTimer.current);
    if (tipIdx != null) { setTipIdx(i); return; }
    showTimer.current = setTimeout(() => setTipIdx(i), SHOW_DELAY);
  };
  const leaveBar = () => {
    cancelAnimationFrame(pointerFrame.current);
    pointerFrame.current = 0;
    pendingPointerY.current = null;
    committedPointerY.current = null;
    setPointerY(null); // 回弹等距(positions 回落 base,transform 过渡自然收拢)
    activeIdxRef.current = null;
    setActiveIdx(null);
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setTipIdx(null), HIDE_DELAY);
  };
  const moveBar = (e) => {
    // r13-p2-14:两点标定换算(探针实测布局px↔client px 映射),见 pointerLocalY 注释。
    pendingPointerY.current = pointerLocalY(e, box.height, readCalib());
    if (pointerFrame.current) return;
    pointerFrame.current = requestAnimationFrame(() => {
      pointerFrame.current = 0;
      const next = pendingPointerY.current;
      if (next == null) return;
      if (committedPointerY.current != null && Math.abs(next - committedPointerY.current) < 1) return;
      committedPointerY.current = next;
      setPointerY(next);
      // 单容器解算:在【变形后坐标】上二分最近回合(与本帧渲染同一 distort 输入,
      // 所见即所得),tooltip/点击/波形放大统一用该索引。
      const distorted = distortPositions(base, next, FISHEYE);
      const idx = nearestTurnIndex(buildTurnIndex(distorted), next);
      if (idx >= 0 && idx !== activeIdxRef.current) {
        activeIdxRef.current = idx;
        setActiveIdx(idx);
        armTip(idx);
      }
    });
  };
  // 容器级 click:按当前渲染帧的变形坐标解算(指针下那根=点中那根)。
  const clickBar = (e) => {
    // r13-p2-14:与 moveBar 同一标定口径,点击命中与悬停恒一致。
    const y = pointerLocalY(e, box.height, readCalib());
    const anchor = committedPointerY.current ?? y;
    const idx = nearestTurnIndex(buildTurnIndex(distortPositions(base, anchor, FISHEYE)), y);
    const t = turns[idx];
    if (idx >= 0 && t) jumpToTurn(t.uuid);
  };
  // 键盘步进(role=slider):上下键逐回合移动并滚动到该回合。
  const keyBar = (e) => {
    const dir = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!dir || turns.length === 0) return;
    e.preventDefault();
    const cur = activeIdx ?? tipIdx;
    const idx = cur == null
      ? (dir > 0 ? 0 : turns.length - 1)
      : Math.max(0, Math.min(turns.length - 1, cur + dir));
    activeIdxRef.current = idx;
    setActiveIdx(idx);
    setTipIdx(idx);
    const t = turns[idx];
    if (t) jumpToTurn(t.uuid);
  };

  if (!box || turns.length < 2) return null;

  return (
    <div
      data-cgui="turn-scrubber"
      ref={rootRef}
      onPointerMove={moveBar}
      onMouseLeave={leaveBar}
      onClick={clickBar}
      onKeyDown={keyBar}
      tabIndex={0}
      role="slider"
      aria-orientation="vertical"
      aria-label="回合导航"
      aria-valuemin={1}
      aria-valuemax={turns.length}
      aria-valuenow={(activeIdx ?? 0) + 1}
      aria-valuetext={`第 ${(activeIdx ?? 0) + 1} 回合`}
      style={{ position: 'absolute', right: 4, top: box.top, height: box.height, width: 18, zIndex: 45 }}
      className="max-md:hidden pointer-events-auto cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 rounded"
    >
      {/* r13-p2-14 标定探针:与刻度同一定位通道(translateY 布局px),零视觉、零事件 */}
      <i ref={probe0Ref} aria-hidden="true" style={{ position: 'absolute', top: 0, right: 0, width: 1, height: 1, transform: 'translateY(0px)', pointerEvents: 'none', opacity: 0 }} />
      <i ref={probeNRef} aria-hidden="true" style={{ position: 'absolute', top: 0, right: 0, width: 1, height: 1, transform: `translateY(${PROBE_SPAN}px)`, pointerEvents: 'none', opacity: 0 }} />
      {/* r151l 判官修正:进度条只覆盖已加载窗口,范围必须可见;点这里补加载更早消息,
          加载后 turns 变长,旧回合也能点了。capped(2000 条上限)时只标范围不给按钮。 */}
      {scope && scope.total > scope.loaded && (
        <button
          type="button"
          data-cgui="scrubber-scope"
          onClick={loadOlder}
          disabled={!scope.hasMore || olderLoading}
          style={{ position: 'absolute', right: 24, top: 0, width: 'max-content', maxWidth: 220 }}
          className="glass-popover rounded px-1.5 py-0.5 text-[0.6875rem] leading-snug font-mono text-ink-faint whitespace-nowrap cursor-pointer hover:text-ink disabled:cursor-default"
          title={`右侧进度条只包含已加载的 ${scope.loaded}/${scope.total} 条消息（更早回合尚未加载）。${scope.hasMore ? '点此补加载一页更早消息；加载后进度条会覆盖更早的回合。' : '已达到加载上限。'}`}
        >
          进度范围 {scope.loaded}/{scope.total}{olderLoading ? ' · 加载中…' : (scope.hasMore ? ' · 加载更早' : ' · 已到上限')}
        </button>
      )}
      {positions.map((n, i) => {
        const t = turns[i];
        // positions 与 turns 同帧派生(turns.length),但守卫保留:极端时序下 turns[i]
        // 为 undefined 则跳过,避免 .uuid 抛错整页白屏。
        if (n == null || !t) return null;
        return (
        <div
          key={t.uuid || i}
          style={{
            position: 'absolute', top: 0, right: 0,
            // 鱼眼间距变化走 transform 过渡(≤80ms,跟手不粘滞);离开回弹同一通道。
            transform: `translateY(${n}px) translateY(-50%)`,
            transition: 'transform 70ms ease-out',
          }}
          className="w-[18px] flex items-center justify-end pointer-events-none"
        >
          <span
            data-turn-wave
            style={{
              // 波形距离用【变形后坐标】(鱼眼拉开后放大更明显)。
              width: pointerY == null ? 6 : turnWaveWidth(Math.abs(pointerY - n)),
              height: 2,
            }}
            className={`block transition-[width,background-color,opacity] duration-75 ease-out ${
              activeIdx === i ? 'bg-accent opacity-100' : 'bg-ink-faint/55 opacity-80'
            }`}
          />
        </div>
        );
      })}
      {tipIdx != null && positions[tipIdx] != null && turns[tipIdx] && (
        <div
          style={{ position: 'absolute', top: positions[tipIdx], right: '100%', marginRight: 8, transform: 'translateY(-50%)', maxWidth: 260, width: 'max-content' }}
          className="glass-popover rounded-lg px-3 py-2 shadow-popover pointer-events-none animate-fade-in"
        >
          <div className="text-[0.75rem] text-ink-faint font-mono mb-0.5 flex items-center gap-1.5">
            <span>回合 {tipIdx + 1}</span>
            {scope && scope.total > scope.loaded && <span className="text-ink-ghost">· 进度范围 {scope.loaded}/{scope.total} 条</span>}
          </div>
          <div className="text-[0.8125rem] text-ink leading-snug font-body" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
            {(turns[tipIdx].text || '(空消息)').slice(0, 200)}
          </div>
        </div>
      )}
    </div>
  );
}
