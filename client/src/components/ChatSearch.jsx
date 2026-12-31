import { useEffect, useRef, useState, useCallback } from 'react';
import { ChevronUp, ChevronDown, X, AlertTriangle } from './Icon.jsx';
import { searchScrollDelta } from '../utils/searchScroll.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';

// 窗内检索浮层(Cmd/Ctrl+F)。高亮用 CSS Custom Highlight API(CSS.highlights +
// Range),**完全不改 DOM** —— 否则边流式 re-render 边包 <mark> 会触发 React
// removeChild 崩溃。不支持该 API 的旧 webview 退化为"只滚动定位、不高亮"。
//
// 匹配在单个文本节点内查找(跨元素边界的匹配忽略,聊天里极少见),够用且稳。

const HL = 'cgui-search';
const HL_ACTIVE = 'cgui-search-active';
const supportsHighlight = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined';

export default function ChatSearch({ containerRef, onClose, scope = null, onNavigate = null }) {
  const [query, setQuery] = useState('');
  const [count, setCount] = useState(0);
  const [active, setActive] = useState(0); // 1-based;0 = 无
  const [olderLoading, setOlderLoading] = useState(false);
  const activeRef = useRef(0);              // 与 active 同步,供 go() 计算下一项(不在 setState updater 里做副作用)
  const inputRef = useRef(null);
  const rangesRef = useRef([]);
  const settleRafRef = useRef(0);
  const expandRafRef = useRef(0);

  const cancelScrollRafs = useCallback(() => {
    if (settleRafRef.current) {
      cancelAnimationFrame(settleRafRef.current);
      settleRafRef.current = 0;
    }
    if (expandRafRef.current) {
      cancelAnimationFrame(expandRafRef.current);
      expandRafRef.current = 0;
    }
  }, []);

  const clearHighlights = useCallback(() => {
    cancelScrollRafs();
    if (!supportsHighlight) return;
    CSS.highlights.delete(HL);
    CSS.highlights.delete(HL_ACTIVE);
  }, [cancelScrollRafs]);

  // 收集匹配 Range
  const buildRanges = useCallback((q) => {
    const el = containerRef.current;
    if (!el || !q) return [];
    const needle = q.toLowerCase();
    const ranges = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        // 跳过本搜索浮层自身的文本
        const p = node.parentElement;
        if (p && p.closest('[data-cgui-search-ui]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue.toLowerCase();
      let idx = text.indexOf(needle);
      while (idx !== -1) {
        const r = document.createRange();
        r.setStart(node, idx);
        r.setEnd(node, idx + needle.length);
        ranges.push(r);
        idx = text.indexOf(needle, idx + needle.length);
      }
    }
    return ranges;
  }, [containerRef]);

  // 把命中项滚进视野(**绝不盲跳**)。两种模式的判据都在 utils/searchScroll.js(纯函数,
  // 有单测):输入触发只保"不盲跳",用户导航恢复"居中"。
  //
  // 条带折叠的连带修法:可折段带 `hidden` 之后,`Range.getBoundingClientRect()` 落在该子树里
  // 恒为 0×0(实测),旧写法 `scrollTop += rect.top - cr.top - cr.height/3` 在 0 尺寸下恒等于
  // "无故上跳 cr.top 像素",而且永远到不了那一条。三步兜到底:
  //   ① 退化矩形(0×0)绝不拿来算滚动偏移;
  //   ② 回落到"哪一轮"(`[data-turn-uuid]` 祖先)的矩形 —— 跳到那一轮,而不是跳一个幻影偏移;
  //   ③ 输入触发时目标只要与可视带相交就一个像素都不动(每敲字符视图就跳的根治)。
  const scrollRangeIntoView = useCallback((range, { center = false } = {}) => {
    cancelScrollRafs();
    const el = containerRef.current;
    if (!el || !el.isConnected) return;
    const applyOnce = (scroller) => {
      try {
        const cr = scroller.getBoundingClientRect();
        let rect = range.getBoundingClientRect();
        let usedFallback = false;
        if (rect.width === 0 && rect.height === 0) {
          const row = range.startContainer?.parentElement?.closest?.('[data-turn-uuid]');
          if (!row) return { moved: false, usedFallback: false }; // ② 连轮都找不到 → 不动,绝不跳到幻影位置
          rect = row.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) return { moved: false, usedFallback: false };
          usedFallback = true;
        }
        // 口径:`cr`/`rect` 是 zoom 之后的**视觉 px**,scrollTop 是**布局 px** —— 把 UI 缩放
        // (字号「大/超大」)喂给决策函数折算一次,否则位移按 zoom 倍过冲(实测 1.45 时冲过头)。
        // 与 App.jsx 挂载锚点补偿改取 offsetTop 是同一条判据;读法与仓内其它几处一致。
        const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
        const d = searchScrollDelta(rect, cr, { center, zoom: z });
        if (d != null) {
          const before = scroller.scrollTop;
          scroller.scrollTop += d;
          // r388: 用户触发的检索跳转（输入/回车/上下按钮）直接进入阅读态，流式跟底不得把视口吸回底部。
          if (scroller.scrollTop !== before) onNavigate?.();
          return { moved: true, usedFallback };
        }
        return { moved: false, usedFallback };
      } catch {
        /* 量不到就不动 */
        return { moved: false, usedFallback: false };
      }
    };

    const first = applyOnce(el);
    // r340: 历史消息块启用 content-visibility: auto 时，被跳过的块（range 为 0×0 回退到 row）
    // 滚入视口解除 skipped 后会恢复真实布局高度；安排最多 2 帧 rAF 重测真实 range 矩形二次收敛对齐。
    if (first.moved || first.usedFallback) {
      let framesLeft = 2;
      const settle = () => {
        settleRafRef.current = 0;
        const scroller = containerRef.current;
        if (!scroller || !scroller.isConnected) return;
        const sc = range.startContainer;
        if (!sc || !sc.isConnected) return;
        const res = applyOnce(scroller);
        framesLeft -= 1;
        if (framesLeft > 0 && (res.moved || res.usedFallback)) {
          settleRafRef.current = requestAnimationFrame(settle);
        }
      };
      settleRafRef.current = requestAnimationFrame(settle);
    }
  }, [containerRef, cancelScrollRafs, onNavigate]);

  // 高亮当前激活项 + 滚动到视图。center=true 只由用户导航(go)传 —— 输入触发走默认的
  // "不盲跳",用户按了上一条/下一条才恢复既有的居中归位。
  const paintActiveRef = useRef(null);   // 展开后要隔一帧再跑一次自己,走 ref 避免自引用 TDZ
  const paintActive = useCallback((ranges, activeIdx, { allowExpand = true, center = false } = {}) => {
    if (!supportsHighlight || ranges.length === 0) return;
    CSS.highlights.set(HL, new Highlight(...ranges));
    const a = ranges[activeIdx - 1];
    if (!a) return;
    CSS.highlights.set(HL_ACTIVE, new Highlight(a));
    // 命中落在被折起来的段里(条带收起态):点一下这条带的头行把它展开,下一帧再量一次。
    // 不展开的话,这些 DOM 对用户就是"算进命中数但永远看不见"的死命中 —— 口径 1 保留
    // `hidden` 子树的唯一兑现方式就是这个(INTERFACE §G / PLAN §5.1.2 第 3 步)。
    // 只对**当前激活的那一条**动手,开合态仍由条带自己管(用户手动开过就以用户为准)。
    if (allowExpand) {
      const folded = a.startContainer?.parentElement?.closest?.('[data-strip-item][hidden]');
      if (folded) {
        cancelScrollRafs();
        folded.closest('[data-strip-root]')?.querySelector('[data-strip="head"]')?.click();
        expandRafRef.current = requestAnimationFrame(() => {
          expandRafRef.current = 0;
          paintActiveRef.current?.(ranges, activeIdx, { allowExpand: false, center });
        });
        return;
      }
    }
    scrollRangeIntoView(a, { center });
  }, [scrollRangeIntoView, cancelScrollRafs]);
  paintActiveRef.current = paintActive;

  // 重算命中。keepActive=true 用于「补加载更早消息后」:尽量留在原来的第 N 条命中,
  // 不把用户正在看的那条重置成第一条。
  const runSearch = useCallback((rawQuery, { keepActive = false } = {}) => {
    const q = rawQuery.trim();
    clearHighlights();
    if (!q) { rangesRef.current = []; setCount(0); setActive(0); return; }
    const ranges = buildRanges(q);
    rangesRef.current = ranges;
    setCount(ranges.length);
    const idx = keepActive && ranges.length
      ? Math.min(Math.max(1, activeRef.current || 1), ranges.length)
      : (ranges.length ? 1 : 0);
    activeRef.current = idx;
    setActive(idx);
    if (idx) paintActive(ranges, idx);
  }, [buildRanges, paintActive, clearHighlights]);

  // query 变化 → 重算
  useEffect(() => { runSearch(query); }, [query, runSearch]);

  // 已加载条数变多(点「加载更早」/静默刷新追加)→ 等 React 提交完 DOM 再重跑一次,
  // 不重置当前命中序号。这样旧消息补进来后立刻可搜,不必改一个字再敲一遍。
  const loadedCount = scope?.loaded ?? 0;
  const queryRef = useRef(query);
  queryRef.current = query;
  const prevLoadedRef = useRef(loadedCount);
  useEffect(() => {
    if (prevLoadedRef.current === loadedCount) return;
    const grew = loadedCount > prevLoadedRef.current;
    prevLoadedRef.current = loadedCount;
    if (grew) runSearch(queryRef.current, { keepActive: true });
  }, [loadedCount, runSearch]);

  // r151l 判官修正:检索只扫 DOM(= 只覆盖已加载消息)。有更早消息未加载时,范围可见,
  // 且一键补加载;加载落地后由上方的 loadedCount effect 重跑检索。
  const loadOlder = async () => {
    if (olderLoading || !scope?.hasMore || typeof scope.onLoadOlder !== 'function') return;
    setOlderLoading(true);
    try { await scope.onLoadOlder(); } catch { /* 失败保持原范围,按钮恢复可点 */ } finally { setOlderLoading(false); }
  };

  const go = useCallback((dir) => {
    const n = rangesRef.current.length;
    if (!n) return;
    const next = ((activeRef.current - 1 + dir + n) % n) + 1;
    activeRef.current = next;
    setActive(next);
    // 用户主动导航:请求居中(命中只露一角也归位)。输入触发的 paintActive 不传 center。
    paintActive(rangesRef.current, next, { center: true });
  }, [paintActive]);

  useEffect(() => {
    inputRef.current?.focus();
    return () => clearHighlights();
  }, [clearHighlights]);

  // Esc 关检索:挂 window 捕获(本组件只在检索打开期间挂载,卸载即摘)。元素级 onKeyDown
  // 只在输入框聚焦时收得到 —— 点了正文再按 Esc 就直穿到 window 上的会话级监听,变成
  // "关个检索框停掉整回合"。
  // R1:原来挂 document 冒泡,晚于右侧面板监听的 document 捕获 → 面板开着时这一击先关面板、
  // 检索框留着(层级颠倒)。改与灯箱/预览等浮层同款的 window 捕获,stopPropagation 一样
  // 挡得住后面所有相位(含会话级停止监听)。
  const handleClose = useCallback(() => {
    cancelScrollRafs();
    onClose();
  }, [cancelScrollRafs, onClose]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [handleClose]);

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !isImeReactKeydown(e)) { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
  };

  return (
    <div
      data-cgui="chat-search"
      data-cgui-search-ui
      className="absolute top-3 right-8 left-3 md:left-auto z-50 flex flex-col items-stretch glass-popover rounded-lg pl-3 pr-1.5 py-1.5 shadow-popover animate-fade-in max-w-[calc(var(--app-w,100vw)-2.75rem)]"
    >
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="窗内检索…"
          className="bg-transparent outline-none text-[0.8125rem] text-ink font-body w-44 min-w-0 flex-1 md:flex-none placeholder:text-ink-ghost"
        />
        <span className="text-[0.75rem] text-ink-faint font-mono tabular-nums min-w-[42px] text-right">
          {count ? `${active}/${count}` : (query.trim() ? '0' : '')}
        </span>
        <button onClick={() => go(-1)} disabled={!count} className="p-1 rounded hover:bg-canvas-deep/50 disabled:opacity-30 text-ink-soft" title="上一个 (Shift+Enter)"><ChevronUp size={15} /></button>
        <button onClick={() => go(1)} disabled={!count} className="p-1 rounded hover:bg-canvas-deep/50 disabled:opacity-30 text-ink-soft" title="下一个 (Enter)"><ChevronDown size={15} /></button>
        <button onClick={handleClose} className="p-1 rounded hover:bg-canvas-deep/50 text-ink-soft" title="关闭 (Esc)"><X size={15} /></button>
        {!supportsHighlight && <span className="inline-flex items-center text-warning ml-1" title="当前 webview 不支持高亮，仅滚动定位"><AlertTriangle size={14} /></span>}
      </div>
      {/* r151l 判官修正:检索只覆盖已加载的 DOM;范围与补加载入口必须可见,
          否则 300+ 条会话里搜不到旧消息时用户无从知道原因。 */}
      {scope && scope.total > scope.loaded && (
        <div data-cgui="chat-search-scope"
          className="flex items-center gap-2 border-t border-black/5 mt-1 pt-1 pr-2 text-[0.75rem] leading-snug font-body text-ink-faint min-w-0">
          <span className="shrink-0" title="窗内检索只扫描已挂载的消息行;更早的消息尚未加载">
            搜索范围：已加载 {scope.loaded}/{scope.total} 条
          </span>
          {query.trim() && count === 0 && (
            <span className="text-amber-700 shrink-0">{scope.hasMore ? '更早消息尚未加载' : '已到加载上限'}</span>
          )}
          {scope.hasMore && (
            <button type="button" onClick={loadOlder} disabled={olderLoading}
              className="ml-auto shrink-0 text-accent hover:underline disabled:opacity-50 disabled:no-underline"
              title="从服务端补加载一页更早的消息;加载完成后会自动重新检索">
              {olderLoading ? '加载中…' : '加载更早'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
