// r352 M9: 5 大板块清晰导览。
// 1. 不再逐个高亮细小图标按钮，不强行建草稿篡改空首页状态；
// 2. 5 大板块顺序固定，支持左栏收起态回退与右侧画布未开回退；
// 3. 大板块防溢安全区定位 + resize/ResizeObserver 合批进单帧 rAF；
// 4. Esc（preventDefault+stopPropagation+stopImmediatePropagation）与左右方向键翻页均过 isImeKeydown(e)。
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { X, ArrowRight, ArrowLeft } from './Icon.jsx';
import { isImeKeydown } from '../utils/imeGuard.js';
import { BUILTIN_BROWSER_UI_ENABLED } from '../utils/layoutBudget.js';

export const GUIDE_TOUR_STEPS = Object.freeze([
  {
    id: 'sidebar',
    sels: ['section-sidebar', 'section-sidebar-collapsed'],
    group: '板块 1 / 5',
    title: '左侧栏 · 工作区与快捷工具',
    desc: BUILTIN_BROWSER_UI_ENABLED
      ? '新建对话（⌘N / Ctrl+N）、默认常驻「文件 / 自动化 / 浏览器」与「更多」9 项快捷入口（支持「自定义」增减排序）、工作区搜索与独立分支会话管理，以及底栏居中设置中心与软件更新。'
      : '新建对话（⌘N / Ctrl+N）、默认常驻「文件 / 自动化」与「更多」9 项快捷入口（支持「自定义」增减排序）、工作区搜索与独立分支会话管理，以及底栏居中设置中心与软件更新。',
  },
  {
    id: 'topbar',
    sels: ['section-topbar'],
    group: '板块 2 / 5',
    title: '顶部工具栏 · 布局与外观',
    desc: '切换工作区与 Provider、调节 1–6 分屏、远程控制与「外观」弹层（字体、配色、布局紧凑度、纯聊天模式 ⌘⇧C / Ctrl+Shift+C）；随时按 ⌘/ / Ctrl+/ 查看全部快捷键。',
  },
  {
    id: 'main-chat',
    sels: ['section-main-chat'],
    group: '板块 3 / 5',
    title: '主对话区 · 过程折叠与任务监控',
    desc: '对话正文纯净呈现，思考与工具调用合并为同字号一行折叠组（展开呈 1px 细线时间线）；顶部查看上下文占用与检查点回滚；输入框上方胶囊向上展开纯不透明的会话监控、待办、计划与审批卡。',
  },
  {
    id: 'composer',
    sels: ['section-composer'],
    group: '板块 4 / 5',
    title: '输入区 · 模型、权限与附件',
    desc: 'Enter 发送、Shift+Enter 换行；/ 呼出命令、@ 引用文件或会话，支持拖拽附件；底栏集中切换模型与思考强度、6 档权限模式与不写历史的旁问（/btw）。',
  },
  {
    id: 'right-panel',
    sels: ['section-right-panel', 'panel-settings'],
    group: '板块 5 / 5',
    title: '协作画布与设置中心',
    desc: BUILTIN_BROWSER_UI_ENABLED
      ? '文件、自动化、浏览器、终端、审查、产物、生图在右侧并排实时协作；扩展（MCP / 技能 / 插件）、Provider、电脑操控、用量、Agent、权限等 18 项配置集中收在居中设置中心（⌘, / Ctrl+,），支持跨组实时搜索。'
      : '文件、自动化、终端、审查、产物、生图在右侧并排实时协作；扩展（MCP / 技能 / 插件）、Provider、电脑操控、用量、Agent、权限等 17 项配置集中收在居中设置中心（⌘, / Ctrl+,），支持跨组实时搜索。',
  },
]);

const TIP_W = 340;
const EDGE_MARGIN = 16;

function findVisibleEl(sels) {
  const list = Array.isArray(sels) ? sels : [sels];
  for (const sel of list) {
    const nodes = document.querySelectorAll(`[data-tour="${sel}"]`);
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return el;
    }
  }
  return null;
}

export function GuideTour({ open, onClose, modal = true }) {
  const steps = GUIDE_TOUR_STEPS;
  const [i, setI] = useState(0);
  const [rect, setRect] = useState(null);
  const [pos, setPos] = useState(null);
  const overlayRef = useRef(null);
  const tipRef = useRef(null);

  useEffect(() => {
    if (open) setI(0);
    else { setRect(null); setPos(null); }
  }, [open]);

  // Esc 单层关闭（不穿透底层弹窗）+ ArrowRight / ArrowLeft 翻页，均经 isImeKeydown 放行组字态
  useEffect(() => {
    if (!open) return undefined;
    const onGuideKeydown = (e) => {
      if (isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-popover-open="1"], [data-cgui-select-listbox="1"], [data-cgui-confirm], [data-cgui-submodal="1"], [data-cgui-settings-modal="1"]')) return;
      if (e.key === 'Escape') {
        if (e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        onClose?.();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        setI((cur) => {
          if (cur >= steps.length - 1) {
            onClose?.();
            return cur;
          }
          return cur + 1;
        });
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        setI((cur) => Math.max(0, cur - 1));
      }
    };
    window.addEventListener('keydown', onGuideKeydown, true);
    return () => window.removeEventListener('keydown', onGuideKeydown, true);
  }, [open, onClose, steps.length]);

  // 定位当前板块元素：resize 与 ResizeObserver 合批进单帧 rAF，卸载时 cancelAnimationFrame
  useLayoutEffect(() => {
    if (!open) return undefined;
    const step = steps[i];
    if (!step) { onClose?.(); return undefined; }

    let rafId = 0;
    let targetEl = null;
    let ro = null;

    const measure = () => {
      const el = findVisibleEl(step.sels);
      if (!el) {
        let nextIdx = i + 1;
        while (nextIdx < steps.length && !findVisibleEl(steps[nextIdx].sels)) nextIdx++;
        if (nextIdx >= steps.length) { onClose?.(); return; }
        setI(nextIdx);
        return;
      }
      targetEl = el;
      const r = el.getBoundingClientRect();
      setRect({ top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    };

    const scheduleMeasure = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };

    measure();
    window.addEventListener('resize', scheduleMeasure);
    if (typeof ResizeObserver !== 'undefined' && targetEl) {
      ro = new ResizeObserver(scheduleMeasure);
      ro.observe(targetEl);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleMeasure);
      ro?.disconnect();
    };
  }, [open, i, steps, onClose]);

  // 大板块防溢定位算法：外侧放得下贴外侧，大容器占满中段时稳妥落在内侧安全区（距四边 >= 16px，÷ zoom 校正）
  useLayoutEffect(() => {
    if (!open || !rect || !overlayRef.current || !tipRef.current) return;
    const vp = overlayRef.current.getBoundingClientRect();
    const zoom = vp.width / (overlayRef.current.offsetWidth || vp.width) || 1;
    const tip = tipRef.current.getBoundingClientRect();
    const M = EDGE_MARGIN;
    const clampLeft = (x) => Math.max(vp.left + M, Math.min(x, vp.right - tip.width - M));
    const clampTop = (y) => Math.max(vp.top + M, Math.min(y, vp.bottom - tip.height - M));

    let left = clampLeft(rect.left);
    let top;
    if (rect.bottom + M + tip.height <= vp.bottom - M) {
      top = rect.bottom + M;
    } else if (rect.top - M - tip.height >= vp.top + M) {
      top = rect.top - M - tip.height;
    } else if (rect.right + M + tip.width <= vp.right - M) {
      left = clampLeft(rect.right + M);
      top = clampTop(rect.top + 20);
    } else if (rect.left - M - tip.width >= vp.left + M) {
      left = clampLeft(rect.left - M - tip.width);
      top = clampTop(rect.top + 20);
    } else {
      // 目标板块占满屏幕中段（如主对话区）：落在板块内侧右上安全区或下方居中安全区
      left = clampLeft(rect.right - tip.width - M);
      top = clampTop(rect.top + M + 8);
    }
    setPos({ top: top / zoom, left: left / zoom, zoom });
  }, [open, rect, i]);

  const step = steps[i];
  if (!open || !rect || !step) return null;
  const last = i === steps.length - 1;
  const pad = 4;
  const z = pos?.zoom || 1;
  const spot = {
    top: Math.max(2, (rect.top - pad) / z),
    left: Math.max(2, (rect.left - pad) / z),
    width: Math.max(16, (rect.width + pad * 2) / z),
    height: Math.max(16, (rect.height + pad * 2) / z),
  };

  return (
    <div ref={overlayRef} data-testid="guide-tour" className="fixed inset-0 z-[400] pointer-events-none">
      <div
        style={{
          position: 'fixed',
          ...spot,
          borderRadius: 10,
          boxShadow: '0 0 0 9999px rgba(0,0,0,0.48)',
          transition: 'top .15s, left .15s, width .15s, height .15s',
        }}
        className="ring-2 ring-accent pointer-events-none"
      />
      {modal && pos && <div className="absolute inset-0 pointer-events-auto" onClick={onClose} />}
      <div
        ref={tipRef}
        role="dialog"
        aria-label="使用指引"
        data-testid="guide-tour-card"
        style={{
          position: 'fixed',
          width: TIP_W,
          top: pos?.top ?? 0,
          left: pos?.left ?? 0,
          visibility: pos ? 'visible' : 'hidden',
          zIndex: 5,
        }}
        className="bg-[var(--cgui-surface-opaque)] border border-canvas-deep rounded-panel shadow-popover p-4 animate-fade-in pointer-events-auto"
      >
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <span className="inline-block px-1.5 py-0.5 rounded bg-accent/10 text-accent text-[length:var(--fs-meta)] font-mono">
            {step.group}
          </span>
          <div className="flex items-center gap-2">
            <span data-testid="guide-tour-progress" className="text-[length:var(--fs-meta)] text-ink-faint font-mono">
              {i + 1}/{steps.length}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="p-0.5 text-ink-faint hover:text-ink shrink-0"
              title="关闭指引 (Esc)"
              aria-label="关闭指引"
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="text-[length:var(--fs-title)] font-display font-semibold text-ink mb-2">
          {step.title}
        </div>
        <div className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-relaxed mb-4 whitespace-pre-line">
          {step.desc}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="text-[length:var(--fs-meta)] text-ink-faint hover:text-ink mr-auto font-body"
          >
            跳过
          </button>
          {i > 0 && (
            <button
              type="button"
              onClick={() => setI((cur) => Math.max(0, cur - 1))}
              className="h-7 px-2.5 text-[length:var(--fs-meta)] rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-warm flex items-center gap-1 font-body"
            >
              <ArrowLeft size={14} />
              <span>上一步</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => (last ? onClose?.() : setI((cur) => Math.min(steps.length - 1, cur + 1)))}
            className="h-7 px-3 text-[length:var(--fs-meta)] rounded-md bg-accent text-on-accent hover:bg-accent/90 flex items-center gap-1 font-body"
          >
            {last ? '完成' : <><span>下一步</span><ArrowRight size={14} /></>}
          </button>
        </div>
      </div>
    </div>
  );
}
