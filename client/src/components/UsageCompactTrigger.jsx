// r354 M3: 超窄消息底栏（[0, 320)）用量与费用紧凑详情触发器。
// 独立于 TurnBubble.jsx / MessageBubble.jsx 落盘以满足 check-r43-usage-line-tooltip.mjs 源码守卫。
// 核心不变量：
// 1. 仅在 open === true 时惰性挂载 AnchoredPopover，默认关闭态零浮层 DOM；
// 2. 所有定位入口（打开前、useLayoutEffect、scroll、resize、onPositionChange）同步校验 isAnchorVisible；
// 3. ResizeObserver 回调首行同步检测触发钮零尺寸/不可见并写入不可逆 closedSessionIdRef，
//    跨 320px 断点立刻同步隐藏并关闭，下一帧缩回 < 320px 绝不幽灵重现、全程 0 帧瞬移 (0, 0)。
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Info } from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { cacheHitPct, formatHitPct } from '../utils/cacheStats.js';
import { formatCompactCount } from '../utils/usageFormat.js';

function isAnchorVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.offsetParent === null) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/**
 * r354 M3: 精准修正 Blink 1/64px `@container` 像素对齐偏差的轻量 Hook：
 * 仅在 `getBoundingClientRect().width` 落入半开区间上界 0.5px 亚像素窗口
 * (`[579.5, 580)` / `[319.5, 320)` / `[259.5, 260)`) 时写入 `data-footer-subpixel-band`，
 * 离开窗口即移除，保持常规宽度 100% 走纯 CSS Mobile-first `@container`。
 */
export function useTurnFooterSubpixelGuard(scopeRef) {
  useLayoutEffect(() => {
    const el = scopeRef?.current;
    if (!el || typeof window === 'undefined') return undefined;

    const syncBand = () => {
      const node = scopeRef.current;
      if (!node || !node.isConnected) return;
      const w = node.getBoundingClientRect().width;
      let band = '';
      if (w > 0) {
        if (w >= 579.5 && w < 580) band = 'mid';
        else if (w >= 319.5 && w < 320) band = 'compact';
        else if (w >= 259.5 && w < 260) band = 'tiny';
      }
      if (band) {
        if (node.getAttribute('data-footer-subpixel-band') !== band) {
          node.setAttribute('data-footer-subpixel-band', band);
        }
      } else if (node.hasAttribute('data-footer-subpixel-band')) {
        node.removeAttribute('data-footer-subpixel-band');
      }
    };

    syncBand();
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncBand);
      ro.observe(el);
    }
    let mo = null;
    if (typeof MutationObserver !== 'undefined') {
      const targets = [
        el,
        el.closest?.('[data-cgui="message-assistant"]'),
        el.closest?.('[data-cgui="message-list"]'),
        el.closest?.('[data-testid="pane"]'),
      ].filter(Boolean);
      mo = new MutationObserver(syncBand);
      for (const t of new Set(targets)) {
        mo.observe(t, { attributes: true, attributeFilter: ['style', 'class'] });
      }
    }
    return () => {
      if (ro) ro.disconnect();
      if (mo) mo.disconnect();
    };
  }, [scopeRef]);
}

function buildUsageDetails({
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  rateText = '',
  showRate = false,
  usageRateTitleSuffix = '',
  costText = '',
  costSourceLine = '',
  costUnknownText = '',
  unavailableText = '',
  usageCodes = [],
}) {
  const summaryParts = [
    `输入 ${formatCompactCount(input)}`,
    `输出 ${formatCompactCount(output)}`,
  ];
  if (showRate) {
    summaryParts.push(rateText || '-- tok/s');
  }
  if (Array.isArray(usageCodes) && usageCodes.length > 0) {
    summaryParts.push(usageCodes.join(' / '));
  } else if (costText) {
    summaryParts.push(costText);
  } else if (unavailableText) {
    summaryParts.push(unavailableText);
  }
  const summaryText = summaryParts.join(' · ');

  const totalRead = input + cacheRead + cacheWrite;
  const hitText = totalRead > 0 ? formatHitPct(cacheHitPct(cacheRead, cacheWrite, input)) : '—';
  const detailLines = [
    `缓存命中 ${cacheRead.toLocaleString()} · 缓存写入 ${cacheWrite.toLocaleString()}`,
    `本轮累计读取 ${totalRead.toLocaleString()}（输入 ${input.toLocaleString()} + 缓存命中 ${cacheRead.toLocaleString()} + 缓存写入 ${cacheWrite.toLocaleString()}）`,
    `整轮命中率 ${hitText}`,
  ];
  if (usageRateTitleSuffix) {
    const trimmedRate = String(usageRateTitleSuffix).trim();
    if (trimmedRate) detailLines.push(trimmedRate);
  }
  if (costText && costSourceLine) {
    detailLines.push(`费用：${costText}（${costSourceLine}）`);
  } else if (unavailableText) {
    detailLines.push(`费用：${unavailableText}`);
  }
  if (costUnknownText) {
    detailLines.push(costUnknownText);
  }

  return {
    summaryText,
    detailLines,
    detailTitle: `${summaryText}\n${detailLines.join('\n')}`,
  };
}

export function UsageCompactTrigger({
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  rateText = '',
  showRate = false,
  usageRateTitleSuffix = '',
  costText = '',
  costSourceLine = '',
  costUnknownText = '',
  unavailableText = '',
  usageCodes = [],
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const openSessionIdRef = useRef(0);
  const closedSessionIdRef = useRef(0);
  const rafIdRef = useRef(null);

  const { summaryText, detailLines, detailTitle } = useMemo(
    () => buildUsageDetails({
      input,
      output,
      cacheRead,
      cacheWrite,
      rateText,
      showRate,
      usageRateTitleSuffix,
      costText,
      costSourceLine,
      costUnknownText,
      unavailableText,
      usageCodes,
    }),
    [
      input,
      output,
      cacheRead,
      cacheWrite,
      rateText,
      showRate,
      usageRateTitleSuffix,
      costText,
      costSourceLine,
      costUnknownText,
      unavailableText,
      usageCodes,
    ],
  );

  const forceCloseIrreversibly = useCallback(() => {
    closedSessionIdRef.current = openSessionIdRef.current;
    if (rafIdRef.current != null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (popoverRef.current) {
      popoverRef.current.style.visibility = 'hidden';
      popoverRef.current.style.pointerEvents = 'none';
    }
    setOpen(false);
  }, []);

  const verifyAnchorSync = useCallback(() => {
    if (closedSessionIdRef.current === openSessionIdRef.current) {
      if (popoverRef.current) popoverRef.current.style.visibility = 'hidden';
      setOpen(false);
      return false;
    }
    if (!isAnchorVisible(triggerRef.current)) {
      forceCloseIrreversibly();
      return false;
    }
    return true;
  }, [forceCloseIrreversibly]);

  const handleToggle = useCallback(() => {
    if (open) {
      forceCloseIrreversibly();
      return;
    }
    if (!isAnchorVisible(triggerRef.current)) return;
    openSessionIdRef.current += 1;
    setOpen(true);
  }, [open, forceCloseIrreversibly]);

  // 打开态实时观察触发钮与所在容器：
  // 1) ResizeObserver 回调首行同步判定零尺寸并不可逆关闭；
  // 2) MutationObserver 在微任务期（严格早于下一帧 rAF）捕获祖先 style/class 跨 320px 跳变并立即同步关闭，
  //    彻底根治「同步拉宽至 360px + 下一帧 rAF 缩回 290px」的跨断点幽灵重现与 (0, 0) 瞬移。
  useLayoutEffect(() => {
    if (!open) return undefined;
    if (!verifyAnchorSync()) return undefined;

    const anchor = triggerRef.current;
    const scope = anchor?.closest?.('.cgui-turn-footer-scope') || null;
    const assistant = anchor?.closest?.('[data-cgui="message-assistant"]') || null;
    const msgList = anchor?.closest?.('[data-cgui="message-list"]') || null;
    const pane = anchor?.closest?.('[data-testid="pane"]') || null;

    let ro = null;
    if (typeof ResizeObserver !== 'undefined' && anchor) {
      ro = new ResizeObserver((entries) => {
        if (closedSessionIdRef.current === openSessionIdRef.current) return;
        let hidden = !isAnchorVisible(anchor);
        if (!hidden && Array.isArray(entries)) {
          for (const entry of entries) {
            if (entry.target === anchor && (entry.contentRect.width === 0 || entry.contentRect.height === 0)) {
              hidden = true;
              break;
            }
          }
        }
        if (hidden) {
          forceCloseIrreversibly();
        }
      });
      ro.observe(anchor);
      if (scope && scope !== anchor) ro.observe(scope);
    }

    let mo = null;
    if (typeof MutationObserver !== 'undefined' && anchor) {
      const watchEls = [anchor, scope, assistant, msgList, pane].filter(Boolean);
      mo = new MutationObserver(() => {
        if (closedSessionIdRef.current === openSessionIdRef.current) return;
        if (!isAnchorVisible(anchor)) {
          forceCloseIrreversibly();
        }
      });
      for (const el of new Set(watchEls)) {
        mo.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'data-footer-subpixel-band'] });
      }
    }

    const scheduleCheck = () => {
      if (!verifyAnchorSync()) return;
      if (rafIdRef.current != null) cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        verifyAnchorSync();
      });
    };

    window.addEventListener('resize', scheduleCheck, { passive: true });
    window.addEventListener('scroll', scheduleCheck, { capture: true, passive: true });

    return () => {
      if (ro) ro.disconnect();
      if (mo) mo.disconnect();
      if (rafIdRef.current != null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      window.removeEventListener('resize', scheduleCheck);
      window.removeEventListener('scroll', scheduleCheck, true);
    };
  }, [open, verifyAnchorSync, forceCloseIrreversibly]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="usage-compact-trigger"
        onClick={handleToggle}
        title={detailTitle}
        aria-label="查看用量与费用明细"
        aria-haspopup="dialog"
        aria-expanded={open ? 'true' : 'false'}
        className="cgui-usage-compact-trigger w-[28px] h-[28px] shrink-0 rounded-[7px] border border-[var(--cg-border-subtle)] bg-[var(--cgui-surface-elevated)] text-ink-muted hover:text-ink transition-colors items-center justify-center leading-[1.2] cursor-pointer"
      >
        <Info size={14} />
      </button>
      {open ? (
        <AnchoredPopover
          anchorRef={triggerRef}
          popoverRef={popoverRef}
          open={open}
          onRequestClose={forceCloseIrreversibly}
          onPositionChange={verifyAnchorSync}
          drop="up"
          align="left"
          gap={6}
          role="dialog"
          data-testid="usage-compact-popover"
          className="w-[272px] max-w-[calc(var(--app-w,100vw)-16px)] p-3 rounded-lg border border-canvas-deep bg-canvas shadow-popover font-body text-left space-y-1.5"
        >
          <div className="text-[length:var(--fs-meta)] leading-[1.35] font-medium text-ink font-mono break-words">
            {summaryText}
          </div>
          <div className="border-t border-canvas-deep/70 pt-1.5 space-y-1">
            {detailLines.map((line, idx) => (
              <div key={idx} className="text-[length:var(--fs-meta)] leading-[1.45] text-ink-muted break-words">
                {line}
              </div>
            ))}
          </div>
        </AnchoredPopover>
      ) : null}
    </>
  );
}
