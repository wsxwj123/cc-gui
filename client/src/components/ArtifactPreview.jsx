import React, { useState, useEffect, useLayoutEffect, useId, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy, Check, Code2, Eye, AlertTriangle, Maximize2, X, PanelRight,
  RefreshCw, Layers, Play, Loader2, ShieldAlert, Square, Target, ExternalLink, FolderOpen,
} from './Icon.jsx';
import { copyText } from '../utils/clipboard.js';
import { canRevealLocalPath, revealFileOnDisk } from '../utils/revealFile.js';
import { ThemedCopyButton } from './ThemedCopyButton.jsx';
import { useStore } from '../stores/sessionStore.js';
import { focusedComposerKey } from '../utils/steerQueue.js';
import { useResizable, Splitter } from '../hooks/useResizable.jsx';
import {
  ERROR_COLLECTOR, PREVIEW_ERR_KEY, PREVIEW_ERR_LABEL, MAX_PREVIEW_ERRORS,
  normalizePreviewErr, formatPreviewErrors, resolvePreviewErrLine,
} from '../utils/previewErrors.js';
import {
  contentHashOf, fileArtifactId, normalizeFenceLangFamily,
} from '../../../server/utils/artifact-id.js';
import { makeModePersist } from '../utils/previewMode.js';
import { createOffscreenHost } from '../genui/host/host-zoom.ts';
import {
  LOCAL_HTML_PICKER_CHANNEL,
  PING_PROBE_TIMEOUT_MS,
  buildLocalHtmlPickerScript,
  generateBridgeNonce,
  injectHtmlPreviewPrefix,
  sanitizeAccentColor,
  sanitizePickerAnchorRect,
  sanitizePickerBadgesRects,
  sanitizePickerHover,
  sanitizePickerSelection,
  sanitizePickerSvgCrop,
} from '../utils/htmlPreviewBridge.js';
import { normalizeCommentTargetKey, normalizeDisplayPath } from '../utils/inlineComments.js';
import {
  CommentableCodeLines,
  InlineCommentSummaryBar,
  useInlineComments,
} from './InlineCommentLayer.jsx';
import { useVisualAnnotationSession } from '../hooks/useVisualAnnotationSession.js';
import { VisualAnnotationCanvas } from './VisualAnnotationCanvas.jsx';
import { FloatingAnnotationToolbar } from './FloatingAnnotationToolbar.jsx';
import { resolveCanvasEscAction } from '../utils/contextChips.js';

// BH-1b: 桌面端把"全屏"升级成右侧 dock,移动端无横向空间仍走全屏遮罩。
function isMobileViewport() {
  try { return window.matchMedia('(max-width: 767px)').matches; }
  catch { return typeof window !== 'undefined' && window.innerWidth < 768; }
}

// 可内联预览的围栏代码语言。html/htm/svg 走沙箱 iframe(原始内容、可能含脚本,必须隔离);
// mermaid/mmd 走库渲染成已净化的 svg; jsx/tsx/react 走 React 19 离线安全沙箱。其余语言仍走普通代码块。
const PREVIEWABLE = new Set(['html', 'htm', 'svg', 'mermaid', 'mmd', 'jsx', 'tsx', 'react']);

// BH-2: sandbox 不含 allow-same-origin → iframe 拿不到父页 DOM/cookie/localStorage,
// AI 生成的 HTML 即使含恶意脚本也跨域隔离在沙箱内。但 opaque origin 下 localStorage/
// sessionStorage 访问会抛 SecurityError 使整段脚本崩溃 → 页面按钮全失灵。注入一个垫片:
// 真 storage 不可用时回退到内存对象,让 demo 跑起来而不破坏隔离。allow-forms/modals/
// popups 让表单提交、alert/confirm、window.open 这些常见交互生效(均不破坏 origin 隔离)。
const SANDBOX_FLAGS = 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox';
// r303 R2: 抽屉内 HTML 预览剥离 modals/popups 并注入严格离线 CSP（不改既有会话内联默认行为）
const DRAWER_STRICT_SANDBOX_FLAGS = 'allow-scripts allow-forms';
const DRAWER_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
const STORAGE_SHIM = `<script>
(function(){
  function makeMem(){
    var m={};
    return {getItem:function(k){return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null;},
      setItem:function(k,v){m[k]=String(v);},removeItem:function(k){delete m[k];},
      clear:function(){m={};},key:function(i){return Object.keys(m)[i]||null;},
      get length(){return Object.keys(m).length;}};
  }
  ['localStorage','sessionStorage'].forEach(function(name){
    var ok=false;
    try{var s=window[name];s.setItem('__t','1');s.removeItem('__t');ok=true;}catch(e){}
    if(!ok){try{Object.defineProperty(window,name,{value:makeMem(),configurable:true});}catch(e){}}
  });
})();
</script>`;

// r355: 单行页内 # 锚点平滑滚动拦截垫片（零换行，不偏移 SHIM_LINE_OFFSET；无 allow-same-origin 沙箱下
// 原生点击 <a href="#..."> 会导航 opaque about:srcdoc 导致整帧白屏）。冒泡监听不干扰批注捕获层，
// 目标查找仅用纯 DOM API getElementById / getElementsByName，严禁拼 querySelector。
const ANCHOR_NAV_SHIM = `<script>(function(){var topRaf=0;function isReduced(){try{return !!(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches);}catch(x){return false;}}function findByName(k){if(!document.getElementsByName)return null;var ns=document.getElementsByName(k);if(!ns||!ns.length)return null;for(var i=0;i<ns.length;i++){if(ns[i]&&String(ns[i].tagName||'').toUpperCase()==='A')return ns[i];}return ns[0];}function smoothTop(){if(topRaf&&typeof cancelAnimationFrame==='function'){cancelAnimationFrame(topRaf);topRaf=0;}var y0=window.scrollY||document.documentElement.scrollTop||0;if(y0<=0)return;if(isReduced()||typeof requestAnimationFrame!=='function'){window.scrollTo(0,0);return;}var t0=Date.now(),dur=200;function step(){var p=Math.min(1,(Date.now()-t0)/dur),ease=1-Math.pow(1-p,3);window.scrollTo(0,Math.round(y0*(1-ease)));if(p<1){topRaf=requestAnimationFrame(step);}else{topRaf=0;}}topRaf=requestAnimationFrame(step);}document.addEventListener('click',function(e){try{if(!e||e.defaultPrevented)return;var el=e.target;if(el&&el.nodeType!==1)el=el.parentElement;var a=el&&el.closest?el.closest('a[href]'):null;if(!a)return;var href=(a.getAttribute('href')||'').trim();if(!href||href.charAt(0)!=='#')return;e.preventDefault();var raw=href.slice(1);if(!raw){smoothTop();return;}var id=raw;try{id=decodeURIComponent(raw);}catch(x){}var t=document.getElementById(id)||(id!==raw?document.getElementById(raw):null)||findByName(id)||(id!==raw?findByName(raw):null);if(t&&typeof t.scrollIntoView==='function'){t.scrollIntoView({behavior:isReduced()?'auto':'smooth',block:'start'});}else if(id.toLowerCase()==='top'){smoothTop();}}catch(x){}},false);})();</script>`;

// 在 HTML 头部注入 storage 垫片 + F2 运行时报错采集脚本 + 页内锚点垫片。srcDoc 为空(流式中)时不注入。
// 三者都是无副作用前缀(不改 artifact 渲染),与旧行为一致。
function withShim(code) {
  if (!code || !code.trim()) return code;
  return STORAGE_SHIM + ERROR_COLLECTOR + ANCHOR_NAV_SHIM + code;
}

// 抽屉严格模式：单行 <meta CSP> 前置（不增加换行，SHIM_LINE_OFFSET 行号还原零偏差）
function withStrictDrawerShim(code) {
  if (!code || !code.trim()) return code;
  return `<meta http-equiv="Content-Security-Policy" content="${DRAWER_STRICT_CSP}">` + STORAGE_SHIM + ERROR_COLLECTOR + ANCHOR_NAV_SHIM + code;
}

// iframe onerror 的 lineno 相对 srcDoc 全文,而 srcDoc = 前缀(STORAGE_SHIM+ERROR_COLLECTOR+ANCHOR_NAV_SHIM)+ 用户代码。
// 前缀末尾 </script> 无换行、与用户代码首行同一物理行,故 lineno 比用户源码行大 offset(= 前缀换行数)。
// 采集时减回还原到用户源码行(见 PreviewIframe onMsg)。
const SHIM_LINE_OFFSET = (STORAGE_SHIM + ERROR_COLLECTOR + ANCHOR_NAV_SHIM).split('\n').length - 1;

function normLang(lang) {
  return String(lang || '').trim().split(/\s+/)[0].toLowerCase();
}

export function isPreviewable(lang) {
  return PREVIEWABLE.has(normLang(lang));
}

// 问题1:mode('preview'|'code')按稳定 artifactId 记忆,规避流式重挂丢档。见 previewMode.js。
const modePersist = makeModePersist();

// mermaid 体积大(~500KB),懒加载且全局只初始化一次,多个图表共享同一实例。
let mermaidPromise;
function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => {
      // securityLevel:'strict' → 禁用图定义里的 click 跳转和 html 标签内联脚本。
      m.default.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' });
      return m.default;
    });
  }
  return mermaidPromise;
}

// 流式输出时 code 每个 token 都在变;直接重渲会让 iframe 反复重载、mermaid 对半截
// 语法狂报错。debounce 到输出停顿后再渲染一次。
function useDebounced(value, delay) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return v;
}

// r158:tone='dark'(默认)= Artifact 代码视图等深色外壳的现状写法,类名不动;
// tone='theme' = 跟随主题的 Markdown 代码块,复用终端命令行同款的文字版复制按钮。
// 分成两个组件而不是在一个组件里早退:早退会让 hooks 调用顺序随 tone 变。
export function CopyButton({ text, tone = 'dark' }) {
  if (tone === 'theme') return <ThemedCopyButton text={text} className="tc-copy tc-code-copy" />;
  return <DarkCopyButton text={text} />;
}

function DarkCopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return (
    <button
      type="button"
      data-copied={copied ? 'true' : 'false'}
      onClick={async () => { if (await copyText(text)) { clearTimeout(timerRef.current); setCopied(true); timerRef.current = setTimeout(() => setCopied(false), 1500); } }}
      className="cgui-stable-btn text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
    >
      <span className="cgui-stable-slot" aria-hidden="true">
        <span className="w-[10px] h-[10px] shrink-0" />
        <span className="cgui-stable-ghost-text" data-label="复制" />
      </span>
      <span className="cgui-stable-slot" aria-hidden="true">
        <span className="w-[10px] h-[10px] shrink-0" />
        <span className="cgui-stable-ghost-text" data-label="已复制" />
      </span>
      <span className="cgui-stable-slot">
        {copied ? <Check size={10} className="shrink-0" /> : <Copy size={10} className="shrink-0" />}
        <span>{copied ? '已复制' : '复制'}</span>
      </span>
    </button>
  );
}

// 问题2:预览运行时报错的右下角徽章 + 弹层 + 「发给 AI」。抽成共用组件,让 iframe 预览
// (PreviewIframe,html/svg 走沙箱)与父页渲染的 mermaid(MermaidView)复用同一套 UI/发送逻辑,
// 不另造。errors 为已 normalize 的 {type,text,sig} 数组;空则不渲染。放在 relative 容器内。
export function PreviewErrorBadge({ errors, source }) {
  const [open, setOpen] = useState(false);
  if (!errors || errors.length === 0) return null;
  // 填进当前活跃 pane 的输入框(用户自己按发送,不代发)。targetKey 与 sessionQueueKey 同构,
  // 分屏时只填活跃 pane(与 FileExplorer 的"添加到上下文"同款门控)。source 为 artifact 用户源码,
  // 用于给带行号的错误附出错行代码片段。
  const sendToAI = () => {
    const text = formatPreviewErrors(errors, source);
    if (!text) return;
    // r347: 预览报错统一升级为左侧输入框顶部折叠芯片，绝不向文本框倾倒大段堆栈
    const targetKey = focusedComposerKey(useStore.getState());
    useStore.getState().addDraftContextChip(targetKey, {
      kind: 'preview-error',
      title: `预览报错 (${errors.length})`,
      subtitle: `${errors.length} 条运行时报错`,
      snippet: text.slice(0, 4000),
    });
    try {
      window.dispatchEvent(new CustomEvent('cgui:focus-composer', { detail: { key: targetKey } }));
    } catch { /* ignore */ }
    setOpen(false);
  };
  return (
    // inset-2 给容器确定的宽高(= 预览容器 - 16px),弹层用 % 才有分母可约束;pointer-events-none
    // 让全尺寸遮罩不挡下方 iframe 点击,仅按钮/弹层收回 auto。justify-end 把内容压到右下。
    <div className="absolute inset-2 z-10 flex flex-col items-end justify-end pointer-events-none">
      {open && (
        // flex 列三段(头/正文/底),不用 sticky —— webview 下 sticky 在带 transform 容器内失效。
        // 宽高 clamp 在容器内(min(固定, 100%)):小窗退化为占满内滚,不溢出。别用 vw/vh(webview zoom 分母坑)。
        <div className="mb-1.5 w-[320px] max-w-full min-h-[90px] max-h-[min(280px,calc(100%-2rem))] pointer-events-auto flex flex-col rounded-lg border border-[#3a342b] bg-[#2b2722] shadow-popover overflow-hidden">
          {/* 头部 shrink-0:标题 + 右上角「发给 AI」,不随列表滚动,小窗也永远可见。
              用 flex 列结构而非 sticky —— webview 下 sticky 在带 transform 容器内失效。 */}
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[#3a342b] shrink-0">
            <span className="text-[0.75rem] font-mono text-[#9a8e78] truncate">预览运行时报错 · {errors.length} 条</span>
            <button
              onClick={sendToAI}
              className="shrink-0 px-2 py-0.5 rounded-md bg-[#3a342b] text-[0.75rem] font-mono text-[#e8e2d6] hover:bg-[#453e33] transition-colors"
            >
              发给 AI
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-1.5">
            {errors.map((e, i) => (
              <div key={i} className="text-[0.75rem] font-mono text-[#e8e2d6] break-all leading-snug">
                <span className="text-amber-400/80">[{PREVIEW_ERR_LABEL[e.type] || e.type}]</span> {e.text}
              </div>
            ))}
          </div>
        </div>
      )}
      <button
        type="button"
        data-testid="preview-error-badge"
        onClick={() => setOpen((o) => !o)}
        title="预览运行时报错"
        className="pointer-events-auto flex items-center gap-1 px-2 py-1 rounded-md bg-[#2b2722]/95 border border-amber-500/40 text-[0.75rem] font-mono text-amber-300 shadow-popover hover:bg-[#3a342b] transition-colors"
      >
        <AlertTriangle size={11} /> {errors.length}
      </button>
    </div>
  );
}

export function MermaidView({ code }) {
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const rawId = useId();
  const id = 'mmd' + rawId.replace(/[^a-zA-Z0-9]/g, '');

  useEffect(() => {
    let cancelled = false;
    if (!code.trim()) { setSvg(''); setErr(''); return; }
    loadMermaid()
      // 传离屏容器而不是让 mermaid 自己在 body 上建:容器里抵消了界面缩放,否则
      // mermaid 的折行判据(rect.width === 200)在 zoom≠1 时永不成立,长标签不折行
      // 被裁。与 genui 的 mermaid 走同一个修法,见 genui/host/host-zoom.ts。
      .then((mermaid) => {
        const host = createOffscreenHost();
        return mermaid.render(id, code, host).finally(() => host.remove());
      })
      .then(({ svg }) => { if (!cancelled) { setSvg(svg); setErr(''); } })
      .catch((e) => { if (!cancelled) setErr(e?.message || '图表渲染失败'); });
    return () => { cancelled = true; };
  }, [code, id]);

  if (err) {
    // 问题2:mermaid 在父页渲染(非 iframe),ERROR_COLLECTOR 覆盖不到;把 catch 到的渲染错误
    // 规整成与 iframe 同形状,复用 PreviewErrorBadge 一键发 AI。inline amber 框保留作上下文。
    const badgeErrors = [normalizePreviewErr({ type: 'error', msg: 'Mermaid: ' + err })].filter(Boolean);
    return (
      // min-h-[190px]:错误框本身仅 ~49px,但徽章弹层锚在此 relative 容器内、以 % 约束高度。
      // 撑高锚容器(内容驱动、卡片跟着长,不会被外层 overflow-hidden 裁)让 calc(100%-2rem)≈142px
      // 足够放下弹层(min-h-[90px])+徽章,替代此前给弹层强撑 min-h 导致向上溢出被裁的回归。
      <div className="relative min-h-[190px]">
        <div className="flex items-start gap-2 p-4 text-[0.8125rem] text-amber-400/90 bg-[#1a1714]">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          <span className="font-mono break-all">Mermaid: {err}</span>
        </div>
        <PreviewErrorBadge errors={badgeErrors} source={code} />
      </div>
    );
  }
  if (!svg) return <div className="p-4 text-[0.8125rem] text-[#9a8e78] bg-[#1a1714]">渲染中…</div>;
  return (
    <div
      className="mermaid-host flex justify-center p-4 bg-[#1a1714] overflow-auto max-h-[520px] [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

// 长代码折叠:首 N 行 + "展开剩余/收起"(与 MarkdownRenderer 的 CodeBlock 同一套逻辑,
// 抽此共用组件避免两处漂移)。className 传 <pre> 的完整样式(含深色底/边框);末行圆角由
// collapsible 决定:可折叠时底部平接 toggle 按钮,不可折叠时收 rounded-b-lg。
export function CollapsibleCode({ code, className = '', collapseAt = 5, header = null, tone = 'dark' }) {
  const lines = code.split('\n');
  const collapsible = lines.length > collapseAt;
  const [expanded, setExpanded] = useState(false);
  const shown = collapsible && !expanded ? lines.slice(0, collapseAt).join('\n') : code;
  const toggle = () => setExpanded((e) => !e);
  // r158:tone='theme' 给跟随主题的 Markdown 代码块用,样式类在 index.css 的 .tc-code*;
  // 只有这一档的 <pre> 带 data-code-block / data-code-tone(验收按它取样,Artifact 的深色
  // 代码视图不该混进去)。tone='dark'(默认)的类名与 DOM 一字不改。
  const theme = tone === 'theme';
  const preClass = theme
    ? `tc-code ${collapsible ? 'tc-code-folds' : ''} ${className}`
    : `${className} ${header ? 'flex flex-col overflow-hidden' : ''} ${collapsible ? '' : 'rounded-b-lg'}`;
  const codeClass = theme ? 'tc-code-body' : (header ? 'block p-4 overflow-x-auto' : undefined);
  const themeAttrs = theme ? { 'data-code-block': '', 'data-code-tone': 'theme' } : {};
  return (
    <>
      {/* 展开态在代码区顶部再挂一个「收起」:长代码不用翻到最下面才能收(底部那个保留)。
          绝对定位不占文档流,两个消费端(markdown 代码块 / artifact 代码视图)各自的工具条
          行不受影响;折叠态不显示它(折叠头本身就在顶部,点它即展开)。 */}
      <div className="relative">
        {collapsible && expanded && (
          <button
            onClick={toggle}
            title="收起代码"
            className={theme
              ? 'tc-code-up'
              : 'absolute top-1.5 right-2 z-10 text-[0.75rem] font-mono text-[#9a8e78] hover:text-[#cabba0] bg-[#2b2722]/90 border border-[#3a342b] rounded px-1.5 py-0.5 transition-colors'}
          >
            收起 ▴
          </button>
        )}
        {/* header 有值时「代码块」是同一个 <pre>:工具条(语言条/运行/复制)落在 pre 内部。
            黑盒契约里代码块就是 pre 元素,「运行」「复制」都从 pre 子树找;工具条用 span/button
            这类 phrasing 元素,放进 <pre> 仍是合法 HTML。代码另起一层带横向滚动的
            <code>,保证横向滚动只滚代码、工具条不动。 */}
        <pre className={preClass} {...themeAttrs}>
          {header}
          <code className={codeClass}>{shown}</code>
        </pre>
      </div>
      {collapsible && (
        <button
          onClick={toggle}
          className={theme
            ? 'tc-code-more'
            : 'w-full text-[0.75rem] font-mono text-[#9a8e78] hover:text-[#cabba0] bg-[#2b2722] border border-[#3a342b] border-t-0 rounded-b-lg py-1 transition-colors'}
        >
          {expanded ? '收起' : `展开剩余 ${lines.length - collapseAt} 行 ▾`}
        </button>
      )}
    </>
  );
}

// r339: 本地 HTML 预览挂载记录幂等派生表（模块级 WeakMap + 单调序号，声明式渲染根除 about:blank 假 load）。
let nextHtmlMountSeq = 1;
const htmlMountRecordCache = new WeakMap();

function isHtmlPreviewLang(lang) {
  const n = normLang(lang);
  return n === 'html' || n === 'htm';
}

function readThemeAccentColor() {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return '#2563eb';
  }
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim();
    return sanitizeAccentColor(raw);
  } catch {
    return '#2563eb';
  }
}

// F2 preview 开发者模式 + r339 本地 HTML 沙箱悬停框选 `+` 统一行内评论：
// - 严禁添加 allow-same-origin（沙箱隔离纹丝不动）；
// - useMemo + WeakMap 幂等派生 { mountKey, upNonce, downNonce, finalSrcDoc, beforeLines, effectiveLineOffset }；
// - 切换 annotateEnabled 不改变 mountKey、绝不重载 iframe；
// - 两阶段 1200ms ping-pong 探活（首绑即探活防慢外链阻塞、首载复检、未验态直接丢弃非 pong 业务消息、二次 load 同步熔断）。
export function PreviewIframe({
  srcDoc,
  source,
  fullscreen,
  iframeKey,
  strictSandbox = false,
  enableHtmlPicker = false,
  annotateEnabled = false,
  onAnnotateEnabledChange = null,
  onOpenInBrowser = null,
  inlineComments = null,
  commentMeta = null,
}) {
  const containerRef = useRef(null);
  const frameRef = useRef(null);
  const [errors, setErrors] = useState([]);
  const sigs = useRef(new Set());
  const [hoverInfo, setHoverInfo] = useState(null);
  const [vpSize, setVpSize] = useState({ w: 600, h: 400 });
  const hoverClearTimerRef = useRef(null);

  const canAnnotate = Boolean(enableHtmlPicker);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const syncSize = () => {
      const w = el.clientWidth || 600;
      const h = el.clientHeight || 400;
      setVpSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    syncSize();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(syncSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  // 挂载身份令牌：仅内容/沙箱模式/刷新键变化时新建；切换 annotateEnabled 不重建 iframe
  const mountToken = useMemo(
    () => ({}),
    [source, srcDoc, strictSandbox, enableHtmlPicker, iframeKey],
  );

  const mountRecord = useMemo(() => {
    const cached = htmlMountRecordCache.get(mountToken);
    if (cached) return cached;

    const mountKey = `cgui-html-frame-${nextHtmlMountSeq++}`;
    const rawSource = typeof source === 'string' ? source : '';
    let rec;
    if (!enableHtmlPicker || !rawSource.trim()) {
      const fallbackSrcDoc = srcDoc !== undefined
        ? srcDoc
        : (strictSandbox ? withStrictDrawerShim(rawSource) : withShim(rawSource));
      rec = {
        mountKey,
        upNonce: null,
        downNonce: null,
        finalSrcDoc: fallbackSrcDoc,
        beforeLines: 0,
        effectiveLineOffset: SHIM_LINE_OFFSET,
      };
    } else {
      const upNonce = generateBridgeNonce();
      const downNonce = generateBridgeNonce();
      const pickerScript = buildLocalHtmlPickerScript({ upNonce, downNonce });
      const cspMeta = strictSandbox
        ? `<meta http-equiv="Content-Security-Policy" content="${DRAWER_STRICT_CSP}">`
        : '';
      const injectedPrefix = cspMeta + STORAGE_SHIM + ERROR_COLLECTOR + ANCHOR_NAV_SHIM + pickerScript;
      const injected = injectHtmlPreviewPrefix(rawSource, injectedPrefix);
      rec = {
        mountKey,
        upNonce,
        downNonce,
        finalSrcDoc: injected.html,
        beforeLines: injected.beforeLines,
        effectiveLineOffset: injected.lineOffset,
      };
    }
    htmlMountRecordCache.set(mountToken, rec);
    return rec;
  }, [mountToken, srcDoc, source, strictSandbox, enableHtmlPicker]);

  const normalizedTargetKey = useMemo(() => {
    if (!commentMeta) return '';
    return normalizeCommentTargetKey(
      commentMeta.targetId || commentMeta.filePath || commentMeta.displayName || '',
      commentMeta.sourceType || 'file',
    );
  }, [commentMeta]);

  const visualSession = useVisualAnnotationSession({
    groupKey: `sandbox-html:${normalizedTargetKey || mountRecord.mountKey}`,
    hostType: 'sandbox-html',
    pageTitle: commentMeta?.displayName || 'HTML 预览',
    filePath: commentMeta?.filePath || '',
    pageUrl: '',
    onSwitchToCanvas: onOpenInBrowser || null,
  });
  const visualSessionRef = useRef(visualSession);
  visualSessionRef.current = visualSession;
  const vpSizeRef = useRef(vpSize);
  vpSizeRef.current = vpSize;

  // 外层顶栏开关（annotateEnabled）与底部悬浮标注条双向同步（默认收起零打扰）
  useEffect(() => {
    if (!canAnnotate) return;
    if (annotateEnabled && !visualSession.toolbarOpen) {
      visualSession.openToolbar();
    } else if (!annotateEnabled && visualSession.toolbarOpen) {
      visualSession.closeToolbar();
    }
  }, [canAnnotate, annotateEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

  const prevVisualOpenRef = useRef(visualSession.toolbarOpen);
  useEffect(() => {
    if (prevVisualOpenRef.current && !visualSession.toolbarOpen) {
      onAnnotateEnabledChange?.(false);
    }
    prevVisualOpenRef.current = visualSession.toolbarOpen;
  }, [visualSession.toolbarOpen, onAnnotateEnabledChange]);

  const selectToolActive = Boolean(canAnnotate && visualSession.toolbarOpen && visualSession.activeTool === 'select');

  // 桥接安全状态机 Refs（同步读写，杜绝闭包陈旧与跨挂载串扰）
  const mountRecordRef = useRef(mountRecord);
  mountRecordRef.current = mountRecord;
  const enableHtmlPickerRef = useRef(enableHtmlPicker);
  enableHtmlPickerRef.current = enableHtmlPicker;
  const selectToolActiveRef = useRef(selectToolActive);
  selectToolActiveRef.current = selectToolActive;

  const expectedUpNonceRef = useRef(null);
  const expectedDownNonceRef = useRef(null);
  const hasBoundOnceRef = useRef(false);
  const fuseTrippedRef = useRef(false);
  const boundRef = useRef(false);
  const pongVerifiedRef = useRef(false);
  const preBindLoadSeenRef = useRef(false);
  const boundLoadCountRef = useRef(0);
  const port1Ref = useRef(null);
  const pingTimerRef = useRef(null);
  const activePingTokenRef = useRef(null);
  const lastSelectRef = useRef({ selector: '', ts: 0 });

  const clearPingTimer = useCallback(() => {
    if (pingTimerRef.current) {
      clearTimeout(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  }, []);

  const clearHoverClearTimer = useCallback(() => {
    if (hoverClearTimerRef.current) {
      clearTimeout(hoverClearTimerRef.current);
      hoverClearTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClear = useCallback((delayMs = 160) => {
    clearHoverClearTimer();
    hoverClearTimerRef.current = setTimeout(() => {
      hoverClearTimerRef.current = null;
      setHoverInfo(null);
    }, delayMs);
  }, [clearHoverClearTimer]);

  const closeActivePort = useCallback(() => {
    const port = port1Ref.current;
    port1Ref.current = null;
    if (port) {
      try { port.onmessage = null; } catch {}
      try { port.close(); } catch {}
    }
  }, []);

  const tripFuse = useCallback(() => {
    fuseTrippedRef.current = true;
    expectedUpNonceRef.current = null;
    expectedDownNonceRef.current = null;
    activePingTokenRef.current = null;
    clearPingTimer();
    closeActivePort();
    boundRef.current = false;
    pongVerifiedRef.current = false;
    lastSelectRef.current = { selector: '', ts: 0 };
    clearHoverClearTimer();
    setHoverInfo(null);
  }, [clearPingTimer, clearHoverClearTimer, closeActivePort]);

  const sendToFrame = useCallback((msg) => {
    if (fuseTrippedRef.current || !boundRef.current || !port1Ref.current || !expectedDownNonceRef.current) {
      return false;
    }
    try {
      port1Ref.current.postMessage({
        ...msg,
        channel: LOCAL_HTML_PICKER_CHANNEL,
        nonce: expectedDownNonceRef.current,
      });
      return true;
    } catch {
      return false;
    }
  }, []);

  const startPingProbe = useCallback(() => {
    if (fuseTrippedRef.current || !boundRef.current || !port1Ref.current || !expectedDownNonceRef.current) {
      return;
    }
    const token = generateBridgeNonce();
    activePingTokenRef.current = token;
    pongVerifiedRef.current = false;
    clearPingTimer();
    sendToFrame({ type: 'html-picker:ping', token });
    pingTimerRef.current = setTimeout(() => {
      if (activePingTokenRef.current === token && !pongVerifiedRef.current) {
        tripFuse();
      }
    }, PING_PROBE_TIMEOUT_MS);
  }, [clearPingTimer, sendToFrame, tripFuse]);

  // 常驻单次 window message 监听（挂载即注册，卸载显式清理全部状态与 port1）
  useLayoutEffect(() => {
    const onMsg = (e) => {
      if (!frameRef.current || e.source !== frameRef.current.contentWindow) return;
      const data = e.data;
      if (!data || typeof data !== 'object') return;

      // 1. 既有运行时报错采集（按精确注入行偏移还原源码行）
      if (data[PREVIEW_ERR_KEY]) {
        const rec = data[PREVIEW_ERR_KEY];
        const mr = mountRecordRef.current;
        let adjusted = rec;
        if (rec && rec.type === 'error' && typeof rec.line === 'number') {
          const isInline = !rec.file || rec.file === 'about:srcdoc';
          if (isInline && mr.beforeLines > 0 && rec.line <= mr.beforeLines) {
            adjusted = rec;
          } else {
            adjusted = resolvePreviewErrLine(rec, mr.effectiveLineOffset);
          }
        } else {
          adjusted = resolvePreviewErrLine(rec, mr.effectiveLineOffset);
        }
        const n = normalizePreviewErr(adjusted);
        if (!n || sigs.current.has(n.sig)) return;
        if (sigs.current.size >= MAX_PREVIEW_ERRORS) return;
        sigs.current.add(n.sig);
        setErrors((prev) => (prev.length >= MAX_PREVIEW_ERRORS ? prev : [...prev, n]));
        return;
      }

      // 2. 子帧倒置建连：强检单次绑定 + 非熔断 + opaque origin 'null' + 上行 upNonce + MessagePort
      if (
        enableHtmlPickerRef.current
        && !hasBoundOnceRef.current
        && !fuseTrippedRef.current
        && e.origin === 'null'
        && data.channel === LOCAL_HTML_PICKER_CHANNEL
        && data.type === 'html-picker:bind-port'
        && expectedUpNonceRef.current
        && data.nonce === expectedUpNonceRef.current
        && e.ports
        && e.ports[0]
      ) {
        const port = e.ports[0];
        hasBoundOnceRef.current = true;
        boundRef.current = true;
        port1Ref.current = port;

        port.onmessage = (pe) => {
          if (fuseTrippedRef.current) return;
          const msg = pe?.data;
          if (
            !msg
            || typeof msg !== 'object'
            || msg.channel !== LOCAL_HTML_PICKER_CHANNEL
            || !expectedUpNonceRef.current
            || msg.nonce !== expectedUpNonceRef.current
          ) {
            return;
          }

          if (msg.type === 'html-picker:pong') {
            if (activePingTokenRef.current && msg.token === activePingTokenRef.current) {
              clearPingTimer();
              activePingTokenRef.current = null;
              pongVerifiedRef.current = true;
            }
            return;
          }

          // 未完成探活验证前直接丢弃所有非 pong 业务消息（绝不入队重放）
          if (!pongVerifiedRef.current) return;

          if (msg.type === 'html-picker:hover') {
            if (!selectToolActiveRef.current) {
              setHoverInfo(null);
              return;
            }
            if (msg.payload == null) {
              if (msg.reason === 'leave') {
                scheduleHoverClear(120);
              } else {
                clearHoverClearTimer();
                setHoverInfo(null);
              }
              return;
            }
            clearHoverClearTimer();
            setHoverInfo(sanitizePickerHover(msg.payload));
            return;
          }

          if (msg.type === 'html-picker:selected') {
            if (!selectToolActiveRef.current) return;
            const clean = sanitizePickerSelection(msg.payload);
            if (!clean) return;
            const now = Date.now();
            if (lastSelectRef.current.selector === clean.selector && now - lastSelectRef.current.ts < 80) {
              return;
            }
            lastSelectRef.current = { selector: clean.selector, ts: now };
            const curVp = vpSizeRef.current;
            const w = Math.max(1, curVp.w || 600);
            const h = Math.max(1, curVp.h || 400);
            const r = clean.rect;
            const normRect = r ? {
              x: Math.max(0, Math.min(1, r.left / w)),
              y: Math.max(0, Math.min(1, r.top / h)),
              w: Math.max(0.01, Math.min(1, r.width / w)),
              h: Math.max(0.01, Math.min(1, r.height / h)),
            } : { x: 0.45, y: 0.45, w: 0.1, h: 0.08 };
            void visualSessionRef.current?.addElementItem({
              selector: clean.selector,
              tagName: clean.tagName,
              elementLabel: clean.label || clean.selector,
              snippet: clean.text || clean.outerHTML || '',
              computedStyles: clean.computedStyles || [],
              sensitive: Boolean(clean.sensitive),
            }, { normRect });
            return;
          }

          if (msg.type === 'html-picker:svg-crop') {
            const cleanCrop = sanitizePickerSvgCrop(msg.payload);
            if (cleanCrop) {
              visualSessionRef.current?.attachSvgCropBySelector(cleanCrop.selector, cleanCrop.dataUrl);
            }
            return;
          }

          if (msg.type === 'html-picker:escape') {
            lastSelectRef.current = { selector: '', ts: 0 };
            const vs = visualSessionRef.current;
            const action = resolveCanvasEscAction({
              hasModalDialog: Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
              hasPendingText: Boolean(vs?.pendingTextAnchor),
              hasActiveBubble: Boolean(vs?.activeItemId),
              hasChipPopover: Boolean(document.querySelector('[data-cgui-chip-popover="1"]')),
              hasActiveTool: vs ? vs.activeTool !== null : false,
              toolbarOpen: Boolean(vs?.toolbarOpen),
            });
            if (action === 'close-text') {
              vs?.setPendingTextAnchor(null);
            } else if (action === 'close-bubble') {
              vs?.setActiveItemId(null);
            } else if (action === 'deactivate-tool') {
              vs?.setActiveTool(null);
            } else if (action === 'close-toolbar') {
              vs?.closeToolbar();
            }
            sendToFrame({ type: 'html-picker:set-active', selector: '' });
          }
        };

        try { port.start(); } catch {}

        // 仅在激活选元素工具时向沙箱开启 picker，纯浏览默认 false 零打扰
        sendToFrame({ type: 'html-picker:set-mode', enabled: selectToolActiveRef.current });

        // 阶段 1：首绑即启动 1200ms ping-pong 探活（慢外链资源绝不阻塞首屏标注）
        if (preBindLoadSeenRef.current) {
          boundLoadCountRef.current = 1;
        }
        startPingProbe();
      }
    };

    window.addEventListener('message', onMsg);
    return () => {
      window.removeEventListener('message', onMsg);
      clearPingTimer();
      clearHoverClearTimer();
      closeActivePort();
      expectedUpNonceRef.current = null;
      expectedDownNonceRef.current = null;
      activePingTokenRef.current = null;
      boundRef.current = false;
      pongVerifiedRef.current = false;
    };
  }, [clearPingTimer, clearHoverClearTimer, closeActivePort, scheduleHoverClear, sendToFrame, startPingProbe]);

  // 每次新 iframe 挂载前同步复位状态机并锁定新一对 nonce
  useLayoutEffect(() => {
    clearPingTimer();
    clearHoverClearTimer();
    closeActivePort();
    hasBoundOnceRef.current = false;
    fuseTrippedRef.current = false;
    boundRef.current = false;
    pongVerifiedRef.current = false;
    preBindLoadSeenRef.current = false;
    boundLoadCountRef.current = 0;
    activePingTokenRef.current = null;
    expectedUpNonceRef.current = mountRecord.upNonce;
    expectedDownNonceRef.current = mountRecord.downNonce;
    setErrors([]);
    sigs.current = new Set();
    setHoverInfo(null);

    return () => {
      clearPingTimer();
      clearHoverClearTimer();
      closeActivePort();
      expectedUpNonceRef.current = null;
      expectedDownNonceRef.current = null;
      activePingTokenRef.current = null;
      boundRef.current = false;
      pongVerifiedRef.current = false;
    };
  }, [mountRecord.mountKey, mountRecord.upNonce, mountRecord.downNonce, clearPingTimer, clearHoverClearTimer, closeActivePort]);

  // 仅当选元素工具激活时才开启沙箱 picker；切工具或关工具条立即关闭，绝不重建 iframe
  useEffect(() => {
    sendToFrame({ type: 'html-picker:set-mode', enabled: selectToolActive });
    if (!selectToolActive) {
      lastSelectRef.current = { selector: '', ts: 0 };
      clearHoverClearTimer();
      setHoverInfo(null);
      sendToFrame({ type: 'html-picker:set-active', selector: '' });
    }
  }, [selectToolActive, clearHoverClearTimer, sendToFrame]);

  // 阶段 2：首载复检（防解析期隐蔽跳转）+ 二次 load 同步不可逆熔断
  const handleIframeLoad = useCallback(() => {
    if (!enableHtmlPickerRef.current || fuseTrippedRef.current) return;
    if (!boundRef.current) {
      preBindLoadSeenRef.current = true;
      return;
    }
    if (boundLoadCountRef.current === 0) {
      boundLoadCountRef.current = 1;
      startPingProbe();
      return;
    }
    tripFuse();
  }, [startPingProbe, tripFuse]);

  const accentColor = canAnnotate ? readThemeAccentColor() : '#2563eb';
  const overlayW = Math.max(120, vpSize.w || 600);
  const overlayH = Math.max(120, vpSize.h || 400);

  const hoverGeometry = useMemo(() => {
    if (!selectToolActive || !hoverInfo || !hoverInfo.rect) return null;
    const r = hoverInfo.rect;
    const visLeft = Math.max(0, r.left);
    const visTop = Math.max(0, r.top);
    const visRight = Math.min(overlayW, r.left + r.width);
    const visBottom = Math.min(overlayH, r.top + r.height);
    const visW = visRight - visLeft;
    const visH = visBottom - visTop;
    if (visW <= 0 || visH <= 0) return null;
    const rawPillTop = visTop - 24 >= 4 ? visTop - 24 : visBottom + 4;
    const pillTop = Math.max(4, Math.min(rawPillTop, Math.max(4, overlayH - 24)));
    const pillLeft = Math.max(4, Math.min(visLeft, Math.max(4, overlayW - 180)));
    return {
      box: { top: visTop, left: visLeft, width: visW, height: visH },
      pill: { top: pillTop, left: pillLeft },
    };
  }, [selectToolActive, hoverInfo, overlayW, overlayH]);

  const handleContainerPointerLeave = useCallback(() => {
    clearHoverClearTimer();
    setHoverInfo(null);
  }, [clearHoverClearTimer]);

  return (
    <div
      ref={containerRef}
      onPointerLeave={handleContainerPointerLeave}
      className={`relative w-full ${fullscreen ? 'h-full' : 'h-[400px]'}`}
    >
      <iframe
        ref={frameRef}
        key={mountRecord.mountKey}
        title="预览"
        sandbox={strictSandbox ? DRAWER_STRICT_SANDBOX_FLAGS : SANDBOX_FLAGS}
        srcDoc={mountRecord.finalSrcDoc}
        onLoad={handleIframeLoad}
        className="w-full h-full bg-white border-0 block"
      />
      {selectToolActive && hoverGeometry && hoverInfo && (
        <div
          data-testid="html-annotate-overlay"
          className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
        >
          <div
            data-testid="html-annotate-box"
            style={{
              top: `${Math.round(hoverGeometry.box.top)}px`,
              left: `${Math.round(hoverGeometry.box.left)}px`,
              width: `${Math.round(hoverGeometry.box.width)}px`,
              height: `${Math.round(hoverGeometry.box.height)}px`,
              borderColor: accentColor,
              backgroundColor: 'rgba(37, 99, 235, 0.08)',
            }}
            className="pointer-events-none absolute box-border border-2 rounded"
          />
          <div
            data-testid="html-annotate-label"
            style={{
              top: `${Math.round(hoverGeometry.pill.top)}px`,
              left: `${Math.round(hoverGeometry.pill.left)}px`,
              backgroundColor: accentColor,
            }}
            className="pointer-events-none absolute px-1.5 py-0.5 rounded text-white font-mono text-[0.75rem] font-semibold leading-[1.3] whitespace-nowrap max-w-[260px] truncate shadow-popover"
          >
            {hoverInfo.label} · {hoverInfo.width}×{hoverInfo.height}
          </div>
        </div>
      )}
      {canAnnotate && (
        <>
          <VisualAnnotationCanvas
            session={visualSession}
            passthroughSelect={true}
            switchCanvasLabel="在浏览器中打开"
          />
          <FloatingAnnotationToolbar session={visualSession} />
        </>
      )}
      <PreviewErrorBadge errors={errors} source={source} />
    </div>
  );
}

// ── JSX 离线沙箱懒加载与内联并发配额池 ────────────────────────────────────
// 使用 Vite 一等公民 import.meta.glob 懒加载 jsxSandbox.js（及内部的 sucrase 与
// virtual:cgui-jsx-sandbox-runtime）：
// 1. Vite 构建期将其整体编译为独立异步 chunk，首屏主包 0 增量；
// 2. 避免裸 esbuild 单测（如 check-r303-markdown-toc / check-r151b-baseline-ui）在无 Vite 插件时
//    静态追踪到 virtual:cgui-jsx-sandbox-runtime 导致打包报错。
const JSX_SANDBOX_FLAGS_DEFAULT = 'allow-scripts allow-forms';
const JSX_WATCHDOG_DEFAULT_MS = 3000;

function isJsxLang(lang) {
  const norm = normLang(lang);
  return norm === 'jsx' || norm === 'tsx' || norm === 'react';
}

let jsxSandboxModPromise = null;
function loadJsxSandboxModule() {
  if (!jsxSandboxModPromise) {
    const loaders = import.meta.glob('../utils/jsxSandbox.js');
    const loader = loaders && Object.values(loaders)[0];
    jsxSandboxModPromise = loader
      ? loader()
      : Promise.reject(new Error('JSX 离线沙箱在当前运行环境不可用'));
  }
  return jsxSandboxModPromise;
}

// 最多 4 个并发活跃内联实例；抽屉与停靠主预览 quotaExempt 独立隔离
const MAX_INLINE_JSX_INSTANCES = 4;
const inlineJsxActiveSlots = new Set();
const inlineJsxListeners = new Set();

function notifyInlineJsxSlots() {
  for (const fn of [...inlineJsxListeners]) {
    try { fn(); } catch {}
  }
}

function acquireInlineJsxSlot(id, force = false) {
  if (inlineJsxActiveSlots.has(id)) return true;
  if (inlineJsxActiveSlots.size < MAX_INLINE_JSX_INSTANCES) {
    inlineJsxActiveSlots.add(id);
    notifyInlineJsxSlots();
    return true;
  }
  if (force) {
    const oldest = inlineJsxActiveSlots.values().next().value;
    if (oldest !== undefined) inlineJsxActiveSlots.delete(oldest);
    inlineJsxActiveSlots.add(id);
    notifyInlineJsxSlots();
    return true;
  }
  return false;
}

function releaseInlineJsxSlot(id) {
  if (inlineJsxActiveSlots.delete(id)) {
    notifyInlineJsxSlots();
  }
}

// React / JSX / TSX 离线安全沙箱预览组件（PKG-4）
// - 懒加载 sucrase + virtual:cgui-jsx-sandbox-runtime（首屏 0 KB 增量）
// - 固定 sandbox="allow-scripts allow-forms"，data-testid="jsx-sandbox-frame"
// - 严格四重 validateSandboxMessage 校验，错误汇总到 PreviewErrorBadge
// - 3000ms 看门狗超时提示与一键「中止预览」(jsx-sandbox-abort-btn)，中止后记录代码签名防自动重跑
// - iframe onLoad 计数：第 2 次 load（动态混淆导航逃逸）立即卸载 iframe 并报 csp 拦截错误
// - 内联态采用 IntersectionObserver(rootMargin: 200px) 视口懒挂载 + 全局 4 槽并发配额；
//   抽屉 / 停靠 / 全屏模式通过 quotaExempt=true 独立运行不占内联配额。
export function JsxSandboxView({
  code,
  lang = 'jsx',
  fullscreen = false,
  iframeKey = 0,
  quotaExempt = false,
  isStreaming = false,
  onRequestCodeMode = null,
}) {
  const slotId = useId();
  const containerRef = useRef(null);
  const frameRef = useRef(null);
  const sandboxModRef = useRef(null);
  const activeTokenRef = useRef(null);
  const lineMapRef = useRef(null);
  const msgCounterRef = useRef({ count: 0 });
  const loadCountRef = useRef(0);
  const loadedHandshakeRef = useRef(false);
  const handshakeTimerRef = useRef(null);
  const watchdogRef = useRef(null);
  const mountStartedAtRef = useRef(0);
  const watchdogMsRef = useRef(JSX_WATCHDOG_DEFAULT_MS);
  const errorSigsRef = useRef(new Set());
  const mountSeqRef = useRef(0);

  const [inView, setInView] = useState(quotaExempt);
  const [slotGranted, setSlotGranted] = useState(quotaExempt);
  const [manualPinned, setManualPinned] = useState(false);

  const [loading, setLoading] = useState(false);
  const [sandboxDoc, setSandboxDoc] = useState(null); // { srcDoc, token, lineMap, mountId }
  const [fatalError, setFatalError] = useState(null); // { type, title, detail }
  const [bannerError, setBannerError] = useState(null); // { type, title, detail } (import/csp 提示条)
  const [timedOut, setTimedOut] = useState(false);
  const [navBlocked, setNavBlocked] = useState(false);
  const [abortedSig, setAbortedSig] = useState(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [errors, setErrors] = useState([]);

  const normLanguage = normLang(lang) || 'jsx';
  const codeSig = useMemo(() => `${normLanguage}:${contentHashOf(code || '')}`, [normLanguage, code]);

  const appendError = useCallback((normalized) => {
    if (!normalized) return;
    if (errorSigsRef.current.has(normalized.sig)) return;
    if (errorSigsRef.current.size >= MAX_PREVIEW_ERRORS) return;
    errorSigsRef.current.add(normalized.sig);
    setErrors((prev) => (prev.length >= MAX_PREVIEW_ERRORS ? prev : [...prev, normalized]));
  }, []);

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
  }, []);

  const clearHandshakeTimer = useCallback(() => {
    if (handshakeTimerRef.current) {
      clearTimeout(handshakeTimerRef.current);
      handshakeTimerRef.current = null;
    }
  }, []);

  const triggerNavEscapeBlock = useCallback((shortMsg, detailMsg) => {
    clearWatchdog();
    clearHandshakeTimer();
    activeTokenRef.current = null;
    mountStartedAtRef.current = 0;
    loadedHandshakeRef.current = false;
    setSandboxDoc(null);
    setTimedOut(false);
    setNavBlocked(true);
    const navErr = normalizePreviewErr({
      type: 'csp',
      msg: shortMsg,
    });
    if (navErr) appendError(navErr);
    setFatalError({
      type: 'csp',
      title: '已拦截导航逃逸',
      detail: detailMsg,
    });
  }, [appendError, clearWatchdog, clearHandshakeTimer]);

  // 视口懒挂载（仅非 quotaExempt 内联实例）
  useEffect(() => {
    if (quotaExempt) {
      setInView(true);
      setSlotGranted(true);
      return undefined;
    }
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver !== 'function') {
      setInView(true);
      return undefined;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((entry) => entry.isIntersecting);
        setInView(hit);
      },
      { rootMargin: '200px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [quotaExempt]);

  // 全局 4 槽并发配额申请/释放与自动补位
  useEffect(() => {
    if (quotaExempt) {
      setSlotGranted(true);
      return undefined;
    }
    const syncSlot = () => {
      if (isStreaming) {
        releaseInlineJsxSlot(slotId);
        setSlotGranted(false);
        return;
      }
      if (inView || manualPinned) {
        const ok = acquireInlineJsxSlot(slotId, false);
        setSlotGranted(ok);
      } else {
        releaseInlineJsxSlot(slotId);
        setSlotGranted(false);
      }
    };
    inlineJsxListeners.add(syncSlot);
    syncSlot();
    return () => {
      inlineJsxListeners.delete(syncSlot);
      releaseInlineJsxSlot(slotId);
    };
  }, [quotaExempt, inView, manualPinned, isStreaming, slotId]);

  // iframeKey 手动刷新时清除同签名的中止态
  useEffect(() => {
    if (iframeKey > 0) setAbortedSig(null);
  }, [iframeKey]);

  const shouldMountSandbox = !isStreaming && (quotaExempt || slotGranted) && abortedSig !== codeSig;

  // 异步转译并拼装离线沙箱 srcDoc
  useEffect(() => {
    clearWatchdog();
    clearHandshakeTimer();
    activeTokenRef.current = null;
    lineMapRef.current = null;
    msgCounterRef.current = { count: 0 };
    loadCountRef.current = 0;
    loadedHandshakeRef.current = false;
    mountStartedAtRef.current = 0;
    errorSigsRef.current = new Set();
    setErrors([]);
    setFatalError(null);
    setBannerError(null);
    setTimedOut(false);
    setNavBlocked(false);

    if (!shouldMountSandbox) {
      setSandboxDoc(null);
      setLoading(false);
      return undefined;
    }

    const trimmed = String(code || '').trim();
    if (!trimmed) {
      setSandboxDoc(null);
      setLoading(false);
      return undefined;
    }

    let cancelled = false;
    setLoading(true);
    setSandboxDoc(null);

    loadJsxSandboxModule()
      .then((mod) => {
        if (cancelled) return null;
        sandboxModRef.current = mod;
        return mod.prepareJsxSandbox(code, { lang: normLanguage }).then((res) => ({ mod, res }));
      })
      .then((packed) => {
        if (cancelled || !packed) return;
        const { mod, res } = packed;
        setLoading(false);
        if (!res.ok) {
          const err = res.error || {};
          const title = err.type === 'size'
            ? '源码体积超出预览上限'
            : err.type === 'csp'
              ? '离线沙箱安全拦截'
              : 'JSX 编译错误';
          const detail = res.normalizedError?.text || err.msg || 'JSX 语法编译失败';
          setFatalError({ type: err.type || 'compile', title, detail });
          if (res.normalizedError) appendError(res.normalizedError);
          return;
        }
        mountSeqRef.current += 1;
        const mountId = `${iframeKey}-${retryNonce}-${mountSeqRef.current}`;
        const mountToken = res.token;
        activeTokenRef.current = mountToken;
        lineMapRef.current = res.lineMap;
        msgCounterRef.current = { count: 0 };
        loadCountRef.current = 0;
        loadedHandshakeRef.current = false;
        clearHandshakeTimer();
        setSandboxDoc({
          srcDoc: res.srcDoc,
          token: mountToken,
          lineMap: res.lineMap,
          mountId,
          sandboxFlags: mod.JSX_SANDBOX_FLAGS || JSX_SANDBOX_FLAGS_DEFAULT,
        });

        const watchdogMs = mod.JSX_WATCHDOG_TIMEOUT_MS || JSX_WATCHDOG_DEFAULT_MS;
        watchdogMsRef.current = watchdogMs;
        mountStartedAtRef.current = Date.now();
        watchdogRef.current = setTimeout(() => {
          watchdogRef.current = null;
          if (cancelled || activeTokenRef.current !== mountToken) return;
          setTimedOut(true);
          appendError(normalizePreviewErr({
            type: 'timeout',
            msg: 'JSX 沙箱超过 3000ms 未完成初始化，可能存在死循环或阻塞计算',
          }));
        }, watchdogMs);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoading(false);
        const msg = err?.message || '初始化 JSX 离线沙箱失败';
        const norm = normalizePreviewErr({ type: 'compile', msg });
        setFatalError({ type: 'compile', title: 'JSX 沙箱初始化失败', detail: norm?.text || msg });
        if (norm) appendError(norm);
      });

    return () => {
      cancelled = true;
      clearWatchdog();
      clearHandshakeTimer();
      activeTokenRef.current = null;
      loadedHandshakeRef.current = false;
    };
  }, [code, normLanguage, shouldMountSandbox, iframeKey, retryNonce, appendError, clearWatchdog, clearHandshakeTimer]);

  // 严格四重 postMessage 校验与报错汇总
  useEffect(() => {
    const onMsg = (e) => {
      const expectedWindow = frameRef.current?.contentWindow;
      const expectedToken = activeTokenRef.current;
      const validate = sandboxModRef.current?.validateSandboxMessage;
      if (!expectedWindow || !expectedToken || typeof validate !== 'function') return;
      const res = validate(e, {
        expectedWindow,
        expectedToken,
        lineMap: lineMapRef.current,
        messageCounter: msgCounterRef.current,
      });
      if (!res) return;
      if (res.kind === 'loaded') {
        loadedHandshakeRef.current = true;
        clearHandshakeTimer();
        return;
      }
      if (res.kind === 'ready') {
        clearWatchdog();
        const elapsed = mountStartedAtRef.current > 0
          ? Date.now() - mountStartedAtRef.current
          : 0;
        if (elapsed >= watchdogMsRef.current) {
          setTimedOut(true);
          appendError(normalizePreviewErr({
            type: 'timeout',
            msg: 'JSX 沙箱超过 3000ms 未完成初始化，可能存在死循环或阻塞计算',
          }));
        } else {
          setTimedOut(false);
        }
        return;
      }
      if (res.normalized) {
        appendError(res.normalized);
      }
      if (res.kind === 'import') {
        const pkg = res.record?.pkg;
        setBannerError({
          type: 'import',
          title: pkg ? `不支持的外部包：${pkg}` : '不支持的模块导入',
          detail: res.record?.msg || '离线沙箱仅内置 react / react-dom / lucide-react',
        });
      } else if (res.kind === 'csp') {
        setBannerError({
          type: 'csp',
          title: '离线沙箱安全拦截',
          detail: res.normalized?.text || res.record?.msg || '已拦截不安全操作',
        });
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [appendError, clearWatchdog, clearHandshakeTimer]);

  // iframe onLoad 计数：第 2 次 load 立即卸载，首载若 80ms 内缺失私有令牌 loaded 握手同样判定首载前导航劫持并立即卸载
  const handleIframeLoad = useCallback(() => {
    loadCountRef.current += 1;
    if (loadCountRef.current >= 2) {
      triggerNavEscapeBlock(
        '检测到沙箱尝试动态导航逃逸（异常二次加载），已立即卸载并阻断预览',
        '检测到沙箱内尝试执行页面跳转（触发异常二次加载），已立即卸载预览实例阻断后续渲染与交互。',
      );
      return;
    }
    if (loadCountRef.current === 1 && !loadedHandshakeRef.current) {
      const expectedToken = activeTokenRef.current;
      clearHandshakeTimer();
      handshakeTimerRef.current = setTimeout(() => {
        handshakeTimerRef.current = null;
        if (!expectedToken || activeTokenRef.current !== expectedToken) return;
        if (loadedHandshakeRef.current) return;
        triggerNavEscapeBlock(
          '检测到沙箱首载前动态混淆导航劫持（缺失有效加载握手），已立即卸载并阻断预览',
          '检测到沙箱在首次加载完成前发生异常页面跳转（未收到有效令牌握手），已立即卸载预览实例阻断后续渲染与交互。',
        );
      }, 80);
    }
  }, [clearHandshakeTimer, triggerNavEscapeBlock]);

  // 看门狗超时后点击一键中止预览
  const handleAbortPreview = useCallback(() => {
    clearWatchdog();
    clearHandshakeTimer();
    activeTokenRef.current = null;
    mountStartedAtRef.current = 0;
    loadedHandshakeRef.current = false;
    setSandboxDoc(null);
    setTimedOut(false);
    setAbortedSig(codeSig);
    if (typeof onRequestCodeMode === 'function') {
      onRequestCodeMode();
    }
  }, [clearWatchdog, clearHandshakeTimer, codeSig, onRequestCodeMode]);

  const handleRetryPreview = useCallback(() => {
    setAbortedSig(null);
    setNavBlocked(false);
    setFatalError(null);
    setBannerError(null);
    setRetryNonce((n) => n + 1);
  }, []);

  const handleManualActivateSlot = useCallback(() => {
    setManualPinned(true);
    const ok = acquireInlineJsxSlot(slotId, true);
    setSlotGranted(ok);
  }, [slotId]);

  const heightCls = fullscreen ? 'h-full min-h-[200px]' : 'h-[400px]';

  // 流式未闭合草稿：仅呈现提示，绝不挂载沙箱或刷语法错
  if (isStreaming) {
    return (
      <div ref={containerRef} className={`relative w-full ${heightCls} flex flex-col bg-[#1a1714]`}>
        <div className="px-3.5 py-2 text-[0.75rem] font-mono text-[#cabba0] bg-[#2b2722] border-b border-[#3a342b] flex items-center gap-2 shrink-0">
          <Loader2 size={12} className="animate-spin shrink-0 text-amber-400" />
          <span>内容流式输出中，代码块闭合后将自动启用离线预览</span>
        </div>
        <pre className="cgui-dark-select flex-1 min-h-0 p-4 overflow-auto text-[0.8125rem] leading-relaxed font-mono text-[#e8e2d6]">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  // 非 quotaExempt 内联实例：未进视口或超出 4 槽并发配额时渲染占位卡
  if (!quotaExempt && !slotGranted) {
    return (
      <div
        ref={containerRef}
        className="relative w-full min-h-[160px] flex flex-col items-center justify-center gap-2.5 px-4 py-8 bg-[#1a1714] text-center"
      >
        <div className="text-[0.8125rem] font-body text-[#cabba0]">
          {inView
            ? `已达内联 JSX 并发预览上限（${MAX_INLINE_JSX_INSTANCES} 个），点击按需启动当前预览`
            : '滚动至视口内自动加载离线 JSX 预览'}
        </div>
        <button
          type="button"
          onClick={handleManualActivateSlot}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#3a342b] hover:bg-[#4a4237] text-[0.75rem] font-mono text-[#e8e2d6] transition-colors"
        >
          <Play size={11} />
          点击启动预览
        </button>
      </div>
    );
  }

  // 用户主动中止预览后（当前代码未变）防自动重跑占位态
  if (abortedSig === codeSig) {
    return (
      <div ref={containerRef} className={`relative w-full ${heightCls} flex flex-col items-center justify-center gap-3 px-6 bg-[#1a1714] text-center`}>
        <div
          data-testid="jsx-sandbox-error"
          className="max-w-md rounded-lg border border-amber-500/40 bg-[#2b2722] px-4 py-3 text-left space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-[0.8125rem] font-medium text-amber-300">
            <Square size={12} className="shrink-0" />
            <span>已中止该 JSX 预览</span>
          </div>
          <p className="text-[0.75rem] font-mono text-[#cabba0] leading-relaxed">
            已卸载沙箱并暂停当前代码的自动重跑。检查并修改代码或点击下方按钮手动重试。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRetryPreview}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#3a342b] hover:bg-[#4a4237] text-[0.75rem] font-mono text-[#e8e2d6] transition-colors"
          >
            <RefreshCw size={11} />
            重新尝试
          </button>
          {typeof onRequestCodeMode === 'function' && (
            <button
              type="button"
              onClick={onRequestCodeMode}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#3a342b] text-[0.75rem] font-mono text-[#cabba0] hover:bg-[#2b2722] transition-colors"
            >
              <Code2 size={11} />
              查看源码
            </button>
          )}
        </div>
        <PreviewErrorBadge errors={errors} source={code} />
      </div>
    );
  }

  // 编译失败 / 体积超限 / 静态安全拦截 / 二次加载导航熔断
  if (fatalError) {
    const isSecurity = fatalError.type === 'csp' || navBlocked;
    return (
      <div ref={containerRef} className={`relative w-full ${heightCls} flex flex-col items-center justify-center gap-3 px-6 bg-[#1a1714]`}>
        <div
          data-testid="jsx-sandbox-error"
          className="w-full max-w-lg rounded-lg border border-amber-500/40 bg-[#2b2722] px-4 py-3 space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-[0.8125rem] font-medium text-amber-300">
            {isSecurity ? <ShieldAlert size={13} className="shrink-0" /> : <AlertTriangle size={13} className="shrink-0" />}
            <span>{fatalError.title}</span>
          </div>
          <div className="text-[0.75rem] font-mono text-[#e8e2d6] break-all whitespace-pre-wrap leading-relaxed">
            {fatalError.detail}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {navBlocked && (
            <button
              type="button"
              onClick={handleRetryPreview}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#3a342b] hover:bg-[#4a4237] text-[0.75rem] font-mono text-[#e8e2d6] transition-colors"
            >
              <RefreshCw size={11} />
              重新加载
            </button>
          )}
          {typeof onRequestCodeMode === 'function' && (
            <button
              type="button"
              onClick={onRequestCodeMode}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#3a342b] text-[0.75rem] font-mono text-[#cabba0] hover:bg-[#2b2722] transition-colors"
            >
              <Code2 size={11} />
              切换源码视图
            </button>
          )}
        </div>
        <PreviewErrorBadge errors={errors} source={code} />
      </div>
    );
  }

  return (
    <div ref={containerRef} className={`relative w-full ${heightCls} flex flex-col bg-white overflow-hidden`}>
      {timedOut && (
        <div
          data-testid="jsx-sandbox-error"
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 bg-[#2b2722] border-b border-amber-500/40 text-[0.75rem] font-body text-amber-300"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle size={12} className="shrink-0" />
            <span className="truncate">沙箱渲染超过 3000ms 未响应，可能存在死循环或阻塞计算</span>
          </div>
          <button
            type="button"
            data-testid="jsx-sandbox-abort-btn"
            onClick={handleAbortPreview}
            className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600 hover:bg-red-500 text-white text-[0.75rem] font-mono transition-colors"
          >
            <Square size={10} />
            中止预览
          </button>
        </div>
      )}
      {!timedOut && bannerError && (
        <div
          data-testid="jsx-sandbox-error"
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-[#2b2722] border-b border-amber-500/35 text-[0.75rem] font-mono text-amber-300"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {bannerError.type === 'csp' ? <ShieldAlert size={12} className="shrink-0" /> : <AlertTriangle size={12} className="shrink-0" />}
            <span className="truncate" title={bannerError.detail}>
              {bannerError.title} — {bannerError.detail}
            </span>
          </div>
        </div>
      )}
      <div className="relative flex-1 min-h-0 w-full">
        {loading && !sandboxDoc && (
          <div className="w-full h-full flex items-center justify-center gap-2 bg-[#1a1714] text-[0.8125rem] font-mono text-[#9a8e78]">
            <Loader2 size={13} className="animate-spin" />
            <span>正在准备离线 React 沙箱…</span>
          </div>
        )}
        {sandboxDoc && (
          <iframe
            ref={frameRef}
            key={sandboxDoc.mountId}
            data-testid="jsx-sandbox-frame"
            title="JSX 离线预览"
            sandbox={sandboxDoc.sandboxFlags || JSX_SANDBOX_FLAGS_DEFAULT}
            srcDoc={sandboxDoc.srcDoc}
            onLoad={handleIframeLoad}
            className="w-full h-full bg-white border-0 block"
          />
        )}
        <PreviewErrorBadge errors={errors} source={code} />
      </div>
    </div>
  );
}

// 渲染预览主体(代码/mermaid/jsx-sandbox/html-iframe)。fullscreen 时 iframe 撑满高度,内联时固定 400px。
export function PreviewBody({
  language,
  mode,
  code,
  debounced,
  fullscreen,
  iframeKey,
  quotaExempt = false,
  strictDrawerSandbox = false,
  isStreaming = false,
  onRequestCodeMode = null,
  annotateEnabled = false,
  onAnnotateEnabledChange = null,
  onOpenInBrowser = null,
  inlineComments = null,
  commentMeta = null,
}) {
  const norm = normLang(language);
  const effectiveCode = debounced !== undefined ? debounced : code;

  if (mode === 'code') {
    // r347: HTML/源码视图在具备 inlineComments 时提供与代码预览一致的左侧独立 + 槽与右对齐行号评论体验
    if (inlineComments && commentMeta) {
      return (
        <div className={fullscreen ? 'h-full overflow-auto bg-canvas' : 'max-h-[420px] overflow-auto bg-canvas'}>
          <CommentableCodeLines
            code={code}
            filePath={commentMeta.filePath || commentMeta.displayName || `preview.${norm || 'html'}`}
            displayName={commentMeta.displayName || `preview.${norm || 'html'}`}
            sourceType={commentMeta.sourceType || 'file'}
            targetId={commentMeta.targetId || commentMeta.filePath || 'preview'}
            sessionKey={inlineComments.sessionKey || ''}
            comments={inlineComments.comments}
            onAddComment={inlineComments.addComment}
            onDirectFill={inlineComments.directFillComment}
            onDeleteComment={inlineComments.deleteComment}
            fillWarning={inlineComments.fillWarning}
            variant="explorer"
          />
        </div>
      );
    }
    // 全屏有纵向空间,保持 h-full 滚动;内联(会话内)长代码折叠首 5 行,复用 CollapsibleCode。
    if (fullscreen) {
      return (
        <pre className="cgui-dark-select bg-[#211e19] p-4 overflow-auto text-[0.8125rem] leading-relaxed font-mono text-[#e8e2d6] h-full">
          <code>{code}</code>
        </pre>
      );
    }
    return (
      <CollapsibleCode
        code={code}
        className="cgui-dark-select bg-[#211e19] p-4 overflow-x-auto text-[0.8125rem] leading-relaxed font-mono text-[#e8e2d6]"
      />
    );
  }
  if (norm === 'mermaid' || norm === 'mmd') return <MermaidView code={effectiveCode} />;
  if (isJsxLang(norm)) {
    return (
      <JsxSandboxView
        code={effectiveCode}
        lang={norm}
        fullscreen={fullscreen}
        iframeKey={iframeKey}
        quotaExempt={quotaExempt}
        isStreaming={isStreaming}
        onRequestCodeMode={onRequestCodeMode}
      />
    );
  }
  const htmlPicker = isHtmlPreviewLang(norm);
  const effectiveStrictSandbox = Boolean(strictDrawerSandbox || (htmlPicker && commentMeta?.sourceType === 'file'));
  return (
    <PreviewIframe
      srcDoc={htmlPicker ? undefined : (effectiveStrictSandbox ? withStrictDrawerShim(effectiveCode) : withShim(effectiveCode))}
      source={effectiveCode}
      fullscreen={fullscreen}
      iframeKey={iframeKey}
      strictSandbox={effectiveStrictSandbox}
      enableHtmlPicker={htmlPicker}
      annotateEnabled={htmlPicker ? annotateEnabled : false}
      onAnnotateEnabledChange={htmlPicker ? onAnnotateEnabledChange : null}
      onOpenInBrowser={htmlPicker ? onOpenInBrowser : null}
      inlineComments={htmlPicker ? inlineComments : null}
      commentMeta={htmlPicker ? commentMeta : null}
    />
  );
}

export function ArtifactPreview({
  lang,
  code,
  coexist = false,
  dockKey,
  filePath = null,
  rootPath = '',
  sessionId = null,
  projectHash = null,
  isStreaming = false,
  inlineComments: externalInlineComments = null,
  commentScope = null,
  commentTargetId = null,
  commentDisplayName = null,
  commentIsLocked = false,
  commentLockedProjectPath = '',
  commentLockedProjectHash = '',
}) {
  const language = normLang(lang);
  const isHtml = isHtmlPreviewLang(language);
  // #3 稳定身份:标识"这个内联块"是否正被停靠(dock 单例带回同一 artifactId)。
  // 优先用调用链透传的 dockKey(消息/turn 稳定前缀 + 代码块偏移):流式全程不变、组件重挂载
  // 也不变 → 消除"重挂 useId 变→断链回弹→dock 冻结"。dockKey 缺失(coexist/文件预览等非流式
  // 路径)时回退 useId,那些路径不流式,不受此 bug 影响。useId 恒调用(不违反 hooks 规则)。
  const autoId = useId();
  const artifactId = dockKey || autoId;
  const streamingJsxDefaultCode = isJsxLang(language) && (isStreaming || String(dockKey || '').startsWith('streaming:'));
  // 问题1:mode 惰性初始化从 modePersist 恢复(按 artifactId),setMode 写回 → 重挂不丢用户选的档。
  // 流式 JSX 默认进入源码态，不刷半截语法报错；回合落盘换新持久化 dockKey 后自动进入预览态。
  const [mode, setModeState] = useState(() => {
    const saved = modePersist.get(artifactId);
    if (streamingJsxDefaultCode && saved === 'preview') return 'code';
    return saved;
  });
  const userToggledModeRef = useRef(false);
  const setMode = useCallback((m) => {
    userToggledModeRef.current = true;
    modePersist.set(artifactId, m);
    setModeState(m);
  }, [artifactId]);
  const prevStreamingJsxRef = useRef(streamingJsxDefaultCode);
  useEffect(() => {
    if (prevStreamingJsxRef.current && !streamingJsxDefaultCode && !userToggledModeRef.current) {
      setModeState('preview');
    }
    prevStreamingJsxRef.current = streamingJsxDefaultCode;
  }, [streamingJsxDefaultCode]);
  const [fullscreen, setFullscreen] = useState(false);
  const [annotateEnabled, setAnnotateEnabled] = useState(false);
  const [openingBrowser, setOpeningBrowser] = useState(false);
  const [openBrowserError, setOpenBrowserError] = useState('');
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState('');
  const revealingRef = useRef(false);
  const debounced = useDebounced(code, 300);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isDocked = useStore((s) => s.artifactDock?.artifactId === artifactId);
  const paneSessions = useStore((s) => s.paneSessions);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const selectedSession = useStore((s) => s.selectedSession);
  const focusedSession = (paneSessions && paneSessions[activeTabIndex || 0]) || selectedSession || null;
  const effectiveCommentScope = commentScope || externalInlineComments?.scope || 'html-preview';
  const internalInlineComments = useInlineComments({
    scope: effectiveCommentScope,
    sessionId: sessionId || focusedSession?.sessionId || null,
    activeSession: focusedSession,
    isLocked: commentIsLocked,
    lockedProjectPath: commentLockedProjectPath,
    lockedProjectHash: commentLockedProjectHash,
  });
  const activeInlineComments = externalInlineComments || internalInlineComments;
  const resolvedCommentTargetId = commentTargetId || filePath || artifactId;
  const resolvedDisplayFilePath = filePath ? normalizeDisplayPath(filePath, rootPath) : '';
  const resolvedDisplayName = commentDisplayName || (filePath ? filePath.split(/[/\\]+/).filter(Boolean).pop() : '') || 'HTML 预览';
  const htmlCommentMeta = useMemo(() => ({
    sourceType: effectiveCommentScope === 'artifact' ? 'artifact' : (effectiveCommentScope === 'file' ? 'file' : 'html-preview'),
    targetId: resolvedCommentTargetId,
    filePath: resolvedDisplayFilePath,
    displayName: resolvedDisplayName,
  }), [effectiveCommentScope, resolvedCommentTargetId, resolvedDisplayFilePath, resolvedDisplayName]);
  const canOpenLocalInBrowser = Boolean(isHtml && filePath && /\.html?$/i.test(filePath));
  const handleOpenLocalInBrowser = useCallback(async () => {
    if (!canOpenLocalInBrowser || openingBrowser) return;
    setOpeningBrowser(true);
    setOpenBrowserError('');
    try {
      const res = await fetch('/api/web-preview/local-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath, workspaceRoot: rootPath || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.previewUrl) {
        setOpenBrowserError(data.error || `无法在浏览器中打开（HTTP ${res.status}）`);
        return;
      }
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: {
          url: data.previewUrl,
          mode: 'managed',
          newTab: true,
          source: 'html-preview',
          localFileSession: {
            sessionId: data.sessionId,
            filePath: data.filePath || filePath,
            displayName: data.displayName || resolvedDisplayName,
          },
        },
      }));
    } catch (err) {
      setOpenBrowserError(`无法在浏览器中打开：${err?.message || '网络异常'}`);
    } finally {
      setOpeningBrowser(false);
    }
  }, [canOpenLocalInBrowser, openingBrowser, filePath, rootPath, resolvedDisplayName]);
  const canRevealFile = canRevealLocalPath(filePath, remoteAuth);
  useEffect(() => {
    setRevealError('');
  }, [filePath]);
  const handleRevealFile = useCallback(async () => {
    if (!canRevealFile || !filePath || revealingRef.current) return;
    revealingRef.current = true;
    setRevealing(true);
    setRevealError('');
    try {
      const res = await revealFileOnDisk(filePath);
      if (!res.ok) {
        setRevealError(res.error || '定位文件失败');
      }
    } finally {
      revealingRef.current = false;
      setRevealing(false);
    }
  }, [canRevealFile, filePath]);
  const foldInline = isDocked && !coexist; // 会话内代码块停靠才折叠;文件浏览器停靠(coexist)不折叠

  // BH-1b: 桌面端点"停靠"开右侧 dock(全局单 dock);移动端无横向空间走全屏遮罩。
  // CK-5: coexist=true(从文件浏览器停靠)时,dock 作为独立最右列与文件浏览器并存,
  // 不替换右栏 —— 让用户一边看文件树一边大图预览 html/svg/jsx。
  const openDock = () => {
    const st = useStore.getState();
    const activeSess = st.paneSessions?.[st.activeTabIndex] || st.selectedSession || null;
    st.openArtifactDock({
      lang: language,
      code,
      tabIndex: st.activeTabIndex,
      coexist,
      artifactId,
      sessionId: sessionId || activeSess?.sessionId || null,
      projectHash: projectHash || activeSess?.projectHash || null,
      contentHash: contentHashOf(code),
      langFamily: normalizeFenceLangFamily(language) || language,
      filePath: filePath || null,
      rootPath: rootPath || '',
      commentScope: effectiveCommentScope,
      commentTargetId: resolvedCommentTargetId,
      commentDisplayName: resolvedDisplayName,
      commentIsLocked,
      commentLockedProjectPath,
      commentLockedProjectHash,
    });
  };

  // #3 流式回写:被停靠时,内联块每拿到新 code 就同步进 dock,右侧面板随流式实时刷新
  // (不再冻结在点击瞬间快照)。updateArtifactDockCode 内 id 匹配 + code 变化双闸短路。
  useEffect(() => {
    if (isDocked) useStore.getState().updateArtifactDockCode(artifactId, code);
  }, [code, isDocked, artifactId]);

  // #3 停靠瞬间默认折成代码(内容已在右侧 dock),但只在 false→true 转换那一刻设一次:
  // 若每次 render 都强设 code,用户点"预览"会立刻被打回代码,toggle 失效。
  const wasFoldRef = useRef(false);
  useEffect(() => {
    if (foldInline && !wasFoldRef.current) setMode('code');
    wasFoldRef.current = foldInline;
  }, [foldInline]);

  // 全屏时按 Esc 关闭 + 锁 body 滚动。capture 阶段监听(对齐 ImageLightbox),先于冒泡的上层 Esc。
  // 注意:沙箱 iframe(无 allow-same-origin)会吞掉焦点在内时的 Esc,故真正的兜底是全屏浮层里
  // 视口锚定的关闭按钮,Esc 只锦上添花。
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setFullscreen(false); } }; // 退全屏的 Esc 不再穿透到会话级监听(生成中单击即停)
    window.addEventListener('keydown', onKey, true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey, true); document.body.style.overflow = prev; };
  }, [fullscreen]);

  const tabBtn = (active) =>
    `flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-mono transition-colors ${
      active ? 'bg-[#3a342b] text-[#e8e2d6]' : 'text-[#9a8e78] hover:text-[#cabba0]'
    }`;

  const toolbar = (inModal) => (
    <div className="flex items-center justify-between gap-2 px-3.5 py-1.5 bg-[#2b2722] border-b border-[#3a342b] shrink-0">
      <span className="text-[0.75rem] font-mono text-[#9a8e78]">{language}</span>
      <div className="flex items-center gap-2 flex-wrap justify-end">
        <div className="flex items-center gap-0.5 rounded-md bg-[#211e19] border border-[#3a342b] p-0.5">
          <button onClick={() => setMode('preview')} className={tabBtn(mode === 'preview')}>
            <Eye size={10} /> 预览
          </button>
          <button onClick={() => setMode('code')} className={tabBtn(mode === 'code')}>
            <Code2 size={10} /> 代码
          </button>
        </div>
        {isHtml && mode === 'preview' && (
          <button
            type="button"
            data-testid="html-preview-annotate-toggle"
            aria-pressed={annotateEnabled}
            onClick={() => setAnnotateEnabled((v) => !v)}
            title={annotateEnabled ? '退出标注元素（恢复页面正常点击）' : '开启标注元素（悬停高亮并点击添加评论）'}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body transition-colors ${
              annotateEnabled
                ? 'bg-accent text-on-accent shadow-sm'
                : 'text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b]'
            }`}
          >
            <Target size={11} /> 标注元素
          </button>
        )}
        {canOpenLocalInBrowser && (
          <button
            type="button"
            data-testid="html-open-in-browser-btn"
            disabled={openingBrowser}
            onClick={() => void handleOpenLocalInBrowser()}
            title="在受控浏览器实时画布中打开（支持完整画笔/矩形/文字标注与脱敏整页截图）"
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b] transition-colors disabled:opacity-50"
          >
            {openingBrowser ? <Loader2 size={11} className="animate-spin" /> : <ExternalLink size={11} />}
            <span>在浏览器中打开</span>
          </button>
        )}
        {canRevealFile && (
          <button
            type="button"
            data-testid="artifact-preview-reveal-btn"
            disabled={revealing}
            onClick={() => void handleRevealFile()}
            title="打开所在路径"
            aria-label="打开所在路径"
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b] transition-colors disabled:opacity-50"
          >
            <FolderOpen size={11} />
            <span>打开所在路径</span>
          </button>
        )}
        <CopyButton text={code} />
        {inModal ? (
          <button
            onClick={() => setFullscreen(false)}
            title="退出全屏 (Esc)"
            className="flex items-center gap-1 text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
          >
            <X size={12} /> 关闭
          </button>
        ) : isMobileViewport() ? (
          <button
            onClick={() => setFullscreen(true)}
            title="全屏预览"
            className="flex items-center gap-1 text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
          >
            <Maximize2 size={11} /> 全屏
          </button>
        ) : (
          <button
            onClick={openDock}
            title="停靠到右侧"
            className="flex items-center gap-1 text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
          >
            <PanelRight size={11} /> 停靠
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <div className="my-3 rounded-lg border border-[#3a342b] overflow-hidden">
        {toolbar(false)}
        {openBrowserError && (
          <div role="alert" className="px-3 py-1 bg-amber-950/70 border-b border-amber-500/40 text-[0.75rem] text-amber-200 font-body">
            {openBrowserError}
          </div>
        )}
        {revealError && (
          <div role="alert" className="px-3 py-1 bg-amber-950/70 border-b border-amber-500/40 text-[0.75rem] text-amber-200 font-body">
            {revealError}
          </div>
        )}
        {isHtml && !externalInlineComments && (
          <InlineCommentSummaryBar
            comments={activeInlineComments.comments}
            onFillAll={activeInlineComments.fillAllComments}
            onClearAll={activeInlineComments.clearComments}
            onDeleteComment={activeInlineComments.deleteComment}
            filledFlash={activeInlineComments.filledFlash}
            fillWarning={activeInlineComments.fillWarning}
          />
        )}
        {foldInline && mode === 'code' ? (
          // #3 已停靠且当前为代码档:主体折叠成紧凑代码块 + 提示(实时内容看右侧 dock);toolbar 三按钮保留。
          // 点"预览"(mode='preview')则落到 else 分支的 PreviewBody,内联显示预览 → toggle 生效。
          <div>
            <pre className="cgui-dark-select bg-[#211e19] px-4 py-2 overflow-hidden text-[0.8125rem] leading-snug font-mono text-[#9a8e78] max-h-24">
              <code>{code}</code>
            </pre>
            <div className="px-3.5 py-1 bg-[#2b2722] text-[0.75rem] font-mono text-[#9a8e78] flex items-center gap-1.5 border-t border-[#3a342b]">
              <PanelRight size={10} className="shrink-0" /> 已停靠到右侧,内容随生成实时更新
            </div>
          </div>
        ) : (
          <PreviewBody
            language={language}
            mode={mode}
            code={code}
            debounced={debounced}
            fullscreen={false}
            quotaExempt={false}
            isStreaming={isStreaming}
            onRequestCodeMode={() => setMode('code')}
            annotateEnabled={annotateEnabled}
            onAnnotateEnabledChange={setAnnotateEnabled}
            onOpenInBrowser={canOpenLocalInBrowser ? handleOpenLocalInBrowser : null}
            inlineComments={isHtml ? activeInlineComments : null}
            commentMeta={isHtml ? htmlCommentMeta : null}
          />
        )}
      </div>

      {fullscreen && createPortal(
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 p-4"
          onClick={() => setFullscreen(false)}
        >
          {/* 视口锚定关闭键:锚在背景层(非卡片内),任何缩放/尺寸算错都留在视口右上角。
              WebView2 下 vw/vh 不随 --ui-zoom 折算,裸 92vh 会把卡片顶栏(含关闭键)顶出屏幕 → 此为真兜底。 */}
          <button
            onClick={(e) => { e.stopPropagation(); setFullscreen(false); }}
            title="退出全屏 (Esc)"
            className="absolute top-4 right-4 z-[210] w-9 h-9 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center"
          >
            <X size={16} />
          </button>
          <div
            className="flex flex-col w-[92%] h-[92%] rounded-lg border border-[#3a342b] overflow-hidden shadow-popover"
            onClick={(e) => e.stopPropagation()}
          >
            {toolbar(true)}
            {revealError && (
              <div role="alert" className="px-3 py-1 bg-amber-950/70 border-b border-amber-500/40 text-[0.75rem] text-amber-200 font-body">
                {revealError}
              </div>
            )}
            {isHtml && (
              <InlineCommentSummaryBar
                comments={activeInlineComments.comments}
                onFillAll={activeInlineComments.fillAllComments}
                onClearAll={activeInlineComments.clearComments}
                onDeleteComment={activeInlineComments.deleteComment}
                filledFlash={activeInlineComments.filledFlash}
                fillWarning={activeInlineComments.fillWarning}
              />
            )}
            <div className="flex-1 min-h-0 bg-[#1a1714]">
              <PreviewBody
                language={language}
                mode={mode}
                code={code}
                debounced={debounced}
                fullscreen={true}
                quotaExempt={true}
                isStreaming={isStreaming}
                onRequestCodeMode={() => setMode('code')}
                annotateEnabled={annotateEnabled}
                inlineComments={isHtml ? activeInlineComments : null}
                commentMeta={isHtml ? htmlCommentMeta : null}
              />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

// 根据停靠 payload 在当前会话制品列表中无侵入反查对应条目与版本号：
// 1. 显式传入 filePath 时优先按 fileArtifactId(filePath) 精准命中（未命中则说明非本会话产出，返回 null）；
// 2. 否则按 (langFamily, contentHash) 倒序匹配各版本 contentHash。
function matchDockToSessionArtifact(artifacts, { filePath, langFamily, contentHash }) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return null;
  if (filePath) {
    const fid = fileArtifactId(filePath);
    if (!fid) return null;
    const hit = artifacts.find((a) => a && a.id === fid);
    if (!hit) return null;
    const versions = Array.isArray(hit.versions) ? hit.versions : [];
    for (let i = versions.length - 1; i >= 0; i -= 1) {
      if (contentHash && versions[i]?.contentHash === contentHash) {
        return { artifactId: hit.id, version: versions[i].version };
      }
    }
    return { artifactId: hit.id, version: hit.latestVersion || versions[versions.length - 1]?.version || 1 };
  }
  if (!contentHash) return null;
  for (const a of artifacts) {
    if (!a || !Array.isArray(a.versions)) continue;
    const artFamily = normalizeFenceLangFamily(a.language) || normalizeFenceLangFamily(a.renderKind);
    if (langFamily && artFamily && artFamily !== langFamily) continue;
    for (let i = a.versions.length - 1; i >= 0; i -= 1) {
      if (a.versions[i]?.contentHash === contentHash) {
        return { artifactId: a.id, version: a.versions[i].version };
      }
    }
  }
  return null;
}

// BH-1b: ChatWise 式右侧停靠面板。读 store 的 artifactDock,占右栏(优先于 RightPanel)。
// 自身宽度可拖拽,左缘放 Splitter。复用 PreviewBody/withShim/沙箱逻辑，且主预览 quotaExempt=true 独立运行。
export function ArtifactDock() {
  const artifactDock = useStore((s) => s.artifactDock);
  const closeArtifactDock = useStore((s) => s.closeArtifactDock);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const paneSessions = useStore((s) => s.paneSessions);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const selectedSession = useStore((s) => s.selectedSession);
  const [mode, setMode] = useState('preview');
  const [fullscreen, setFullscreen] = useState(false);
  const [annotateEnabled, setAnnotateEnabled] = useState(false);
  const [openingBrowser, setOpeningBrowser] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState('');
  const revealingRef = useRef(false);
  const [iframeKey, setIframeKey] = useState(0);
  const [sessionArtifactsCache, setSessionArtifactsCache] = useState({ key: '', list: null });
  const [width, onDrag] = useResizable({
    initial: 300, min: 220, max: 900, axis: 'x', invert: true, storageKey: 'cgui-artifact-dock-width',
  });
  const code = artifactDock?.code || '';
  const language = normLang(artifactDock?.lang);
  const isHtml = isHtmlPreviewLang(language);
  const debounced = useDebounced(code, 300);

  const focusedSession = (paneSessions && paneSessions[activeTabIndex || 0]) || selectedSession || null;
  const dockSessionId = artifactDock?.sessionId || focusedSession?.sessionId || null;
  const dockProjectHash = artifactDock?.projectHash
    || (focusedSession?.sessionId === dockSessionId ? focusedSession?.projectHash : null)
    || focusedSession?.projectHash
    || null;
  const dockFilePath = artifactDock?.filePath || null;
  const dockRootPath = artifactDock?.rootPath || '';
  const dockCommentScope = artifactDock?.commentScope || (dockFilePath ? 'file' : 'html-preview');
  const dockInlineComments = useInlineComments({
    scope: dockCommentScope,
    sessionId: dockSessionId,
    activeSession: focusedSession,
    isLocked: Boolean(artifactDock?.commentIsLocked),
    lockedProjectPath: artifactDock?.commentLockedProjectPath || '',
    lockedProjectHash: artifactDock?.commentLockedProjectHash || '',
  });
  const dockCommentMeta = useMemo(() => ({
    sourceType: dockCommentScope === 'artifact' ? 'artifact' : (dockCommentScope === 'file' ? 'file' : 'html-preview'),
    targetId: artifactDock?.commentTargetId || dockFilePath || artifactDock?.artifactId || '',
    filePath: dockFilePath ? normalizeDisplayPath(dockFilePath, dockRootPath) : '',
    displayName: artifactDock?.commentDisplayName || (dockFilePath ? dockFilePath.split(/[/\\]+/).filter(Boolean).pop() : '') || 'HTML 预览',
  }), [dockCommentScope, artifactDock?.commentTargetId, artifactDock?.artifactId, artifactDock?.commentDisplayName, dockFilePath, dockRootPath]);
  const canOpenDockInBrowser = Boolean(isHtml && dockFilePath && /\.html?$/i.test(dockFilePath));
  const handleOpenDockInBrowser = useCallback(async () => {
    if (!canOpenDockInBrowser || openingBrowser) return;
    setOpeningBrowser(true);
    try {
      const res = await fetch('/api/web-preview/local-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: dockFilePath, workspaceRoot: dockRootPath || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.previewUrl) return;
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: {
          url: data.previewUrl,
          mode: 'managed',
          newTab: true,
          source: 'html-preview-dock',
          localFileSession: {
            sessionId: data.sessionId,
            filePath: data.filePath || dockFilePath,
            displayName: data.displayName || dockCommentMeta.displayName,
          },
        },
      }));
    } catch { /* ignore */ } finally {
      setOpeningBrowser(false);
    }
  }, [canOpenDockInBrowser, openingBrowser, dockFilePath, dockRootPath, dockCommentMeta.displayName]);

  useEffect(() => {
    setAnnotateEnabled(false);
    setRevealError('');
  }, [artifactDock?.artifactId, artifactDock?.filePath]);
  const canRevealDock = canRevealLocalPath(dockFilePath, remoteAuth);
  const handleRevealDockFile = useCallback(async () => {
    if (!canRevealDock || !dockFilePath || revealingRef.current) return;
    revealingRef.current = true;
    setRevealing(true);
    setRevealError('');
    try {
      const res = await revealFileOnDisk(dockFilePath);
      if (!res.ok) {
        setRevealError(res.error || '定位文件失败');
      }
    } finally {
      revealingRef.current = false;
      setRevealing(false);
    }
  }, [canRevealDock, dockFilePath]);
  const dockLangFamily = artifactDock?.langFamily || normalizeFenceLangFamily(language) || null;
  const dockContentHash = useMemo(
    () => (artifactDock && artifactDock.code === debounced && artifactDock.contentHash
      ? artifactDock.contentHash
      : contentHashOf(debounced)),
    [artifactDock, debounced],
  );

  // 拉取当前会话聚合制品索引供顶栏「在制品抽屉中查看」按钮跨跳匹配；
  // 仅在打开/切换会话或会话落盘事件触发时拉取，避免流式回写每 300ms 重复请求。
  const [dockFetchRev, setDockFetchRev] = useState(0);
  useEffect(() => {
    if (!artifactDock || !dockSessionId || !dockProjectHash) return undefined;
    let timer = null;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setDockFetchRev((r) => r + 1), 350);
    };
    window.addEventListener('cgui:sessions-changed', scheduleRefresh);
    window.addEventListener('cgui:chat-done', scheduleRefresh);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('cgui:sessions-changed', scheduleRefresh);
      window.removeEventListener('cgui:chat-done', scheduleRefresh);
    };
  }, [Boolean(artifactDock), dockSessionId, dockProjectHash]);

  useEffect(() => {
    if (!artifactDock || !dockSessionId || !dockProjectHash) {
      setSessionArtifactsCache({ key: '', list: null });
      return undefined;
    }
    const cacheKey = `${dockProjectHash}::${dockSessionId}`;
    const ctrl = new AbortController();
    fetch(
      `/api/sessions/${encodeURIComponent(dockSessionId)}/artifacts?projectHash=${encodeURIComponent(dockProjectHash)}`,
      { signal: ctrl.signal },
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setSessionArtifactsCache({
          key: cacheKey,
          list: Array.isArray(data?.artifacts) ? data.artifacts : [],
        });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setSessionArtifactsCache({ key: cacheKey, list: [] });
      });
    return () => ctrl.abort();
  }, [Boolean(artifactDock), dockSessionId, dockProjectHash, artifactDock?.artifactId, dockFilePath, dockFetchRev]);

  const matchedArtifact = useMemo(() => {
    if (!artifactDock || !dockSessionId || !dockProjectHash) return null;
    const expectedKey = `${dockProjectHash}::${dockSessionId}`;
    if (sessionArtifactsCache.key !== expectedKey || !Array.isArray(sessionArtifactsCache.list)) {
      return null;
    }
    const hit = matchDockToSessionArtifact(sessionArtifactsCache.list, {
      filePath: dockFilePath,
      langFamily: dockLangFamily,
      contentHash: dockContentHash,
    });
    if (!hit) return null;
    return { sessionId: dockSessionId, artifactId: hit.artifactId, version: hit.version };
  }, [artifactDock, dockSessionId, dockProjectHash, sessionArtifactsCache, dockFilePath, dockLangFamily, dockContentHash]);

  const openInArtifactsDrawer = useCallback(() => {
    if (!matchedArtifact) return;
    const detail = {
      sessionId: matchedArtifact.sessionId,
      artifactId: matchedArtifact.artifactId,
      version: matchedArtifact.version,
    };
    window.__cguiPendingArtifactSelect = detail;
    closeArtifactDock();
    window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'artifacts', panel: 'artifacts' } }));
    window.dispatchEvent(new CustomEvent('cgui:artifacts-select', { detail }));
  }, [matchedArtifact, closeArtifactDock]);

  // 全屏时按 Esc 关闭 + 锁 body 滚动(与 ArtifactPreview 全屏一致,capture 阶段)。
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setFullscreen(false); } }; // 退全屏的 Esc 不再穿透到会话级监听(生成中单击即停)
    window.addEventListener('keydown', onKey, true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey, true); document.body.style.overflow = prev; };
  }, [fullscreen]);

  if (!artifactDock) return null;

  const tabBtn = (active) =>
    `flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-mono transition-colors ${
      active ? 'bg-[#3a342b] text-[#e8e2d6]' : 'text-[#9a8e78] hover:text-[#cabba0]'
    }`;

  const toolbar = (inModal) => (
    <div className="flex items-center justify-between gap-2 px-3.5 py-1.5 bg-[#2b2722] border-b border-[#3a342b] shrink-0 min-w-0">
      <span className="text-[0.75rem] font-mono text-[#9a8e78] shrink-0">{language}</span>
      <div className="flex items-center gap-2 min-w-0 flex-wrap justify-end">
        <div className="flex items-center gap-0.5 rounded-md bg-[#211e19] border border-[#3a342b] p-0.5">
          <button onClick={() => setMode('preview')} className={tabBtn(mode === 'preview')}>
            <Eye size={10} /> 预览
          </button>
          <button onClick={() => setMode('code')} className={tabBtn(mode === 'code')}>
            <Code2 size={10} /> 代码
          </button>
        </div>
        {isHtml && mode === 'preview' && (
          <button
            type="button"
            data-testid="html-preview-annotate-toggle"
            aria-pressed={annotateEnabled}
            onClick={() => setAnnotateEnabled((v) => !v)}
            title={annotateEnabled ? '退出标注元素（恢复页面正常点击）' : '开启标注元素（悬停高亮并点击添加评论）'}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body transition-colors whitespace-nowrap ${
              annotateEnabled
                ? 'bg-accent text-on-accent shadow-sm'
                : 'text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b]'
            }`}
          >
            <Target size={11} /> 标注元素
          </button>
        )}
        {canOpenDockInBrowser && (
          <button
            type="button"
            data-testid="html-open-in-browser-btn"
            disabled={openingBrowser}
            onClick={() => void handleOpenDockInBrowser()}
            title="在受控浏览器实时画布中打开"
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b] transition-colors whitespace-nowrap disabled:opacity-50"
          >
            {openingBrowser ? <Loader2 size={11} className="animate-spin" /> : <ExternalLink size={11} />}
            <span>在浏览器中打开</span>
          </button>
        )}
        {canRevealDock && (
          <button
            type="button"
            data-testid="artifact-preview-reveal-btn"
            disabled={revealing}
            onClick={() => void handleRevealDockFile()}
            title="打开所在路径"
            aria-label="打开所在路径"
            className="flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b] transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <FolderOpen size={11} />
            <span>打开所在路径</span>
          </button>
        )}
        {matchedArtifact && !inModal && (
          <button
            type="button"
            data-testid="artifact-dock-open-drawer"
            onClick={openInArtifactsDrawer}
            title="在产物抽屉中查看"
            className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] font-body text-[#cabba0] hover:text-[#e8e2d6] hover:bg-[#3a342b] transition-colors whitespace-nowrap"
          >
            <Layers size={11} className="shrink-0" />
            <span>在产物抽屉中查看</span>
          </button>
        )}
        <CopyButton text={code} />
        <button
          onClick={() => setIframeKey((k) => k + 1)}
          title="刷新预览"
          className="flex items-center gap-1 text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
        >
          <RefreshCw size={11} /> 刷新
        </button>
        <button
          onClick={() => setFullscreen(!inModal)}
          title={inModal ? '退出全屏 (Esc)' : '全屏预览'}
          className="flex items-center gap-1 text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
        >
          {inModal ? <X size={12} /> : <Maximize2 size={11} />}
          {inModal ? '退出' : '全屏'}
        </button>
        {!inModal && (
          <button
            onClick={closeArtifactDock}
            title="关闭停靠面板"
            className="flex items-center gap-1 text-[0.75rem] text-[#9a8e78] hover:text-[#cabba0] transition-colors"
          >
            <X size={12} /> 关闭
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <Splitter onMouseDown={onDrag} axis="x" />
      <div
        data-cgui="artifact-dock"
        style={{ width }}
        className="shrink-0 flex flex-col overflow-hidden bg-[#1a1714]"  /* Layout C:左缘单线分隔由左侧 Splitter 唯一承担,去双边框 */
      >
        {toolbar(false)}
        {revealError && (
          <div role="alert" className="px-3 py-1 bg-amber-950/70 border-b border-amber-500/40 text-[0.75rem] text-amber-200 font-body">
            {revealError}
          </div>
        )}
        {isHtml && (
          <InlineCommentSummaryBar
            comments={dockInlineComments.comments}
            onFillAll={dockInlineComments.fillAllComments}
            onClearAll={dockInlineComments.clearComments}
            onDeleteComment={dockInlineComments.deleteComment}
            filledFlash={dockInlineComments.filledFlash}
            fillWarning={dockInlineComments.fillWarning}
          />
        )}
        <div className="flex-1 min-h-0 bg-[#1a1714]">
          <PreviewBody
            language={language}
            mode={mode}
            code={code}
            debounced={debounced}
            fullscreen
            iframeKey={iframeKey}
            quotaExempt={true}
            onRequestCodeMode={() => setMode('code')}
            annotateEnabled={annotateEnabled}
            onAnnotateEnabledChange={setAnnotateEnabled}
            onOpenInBrowser={canOpenDockInBrowser ? handleOpenDockInBrowser : null}
            inlineComments={isHtml ? dockInlineComments : null}
            commentMeta={isHtml ? dockCommentMeta : null}
          />
        </div>
      </div>

      {fullscreen && createPortal(
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 p-4"
          onClick={() => setFullscreen(false)}
        >
          {/* 视口锚定关闭键:锚在背景层(非卡片内),WebView2 缩放算错时仍在视口右上角可点(见 ArtifactPreview 同注)。 */}
          <button
            onClick={(e) => { e.stopPropagation(); setFullscreen(false); }}
            title="退出全屏 (Esc)"
            className="absolute top-4 right-4 z-[210] w-9 h-9 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center"
          >
            <X size={16} />
          </button>
          <div
            className="flex flex-col w-[92%] h-[92%] rounded-lg border border-[#3a342b] overflow-hidden shadow-popover"
            onClick={(e) => e.stopPropagation()}
          >
            {toolbar(true)}
            {revealError && (
              <div role="alert" className="px-3 py-1 bg-amber-950/70 border-b border-amber-500/40 text-[0.75rem] text-amber-200 font-body">
                {revealError}
              </div>
            )}
            {isHtml && (
              <InlineCommentSummaryBar
                comments={dockInlineComments.comments}
                onFillAll={dockInlineComments.fillAllComments}
                onClearAll={dockInlineComments.clearComments}
                onDeleteComment={dockInlineComments.deleteComment}
                filledFlash={dockInlineComments.filledFlash}
                fillWarning={dockInlineComments.fillWarning}
              />
            )}
            <div className="flex-1 min-h-0 bg-[#1a1714]">
              <PreviewBody
                language={language}
                mode={mode}
                code={code}
                debounced={debounced}
                fullscreen
                iframeKey={iframeKey}
                quotaExempt={true}
                onRequestCodeMode={() => setMode('code')}
                annotateEnabled={annotateEnabled}
                inlineComments={isHtml ? dockInlineComments : null}
                commentMeta={isHtml ? dockCommentMeta : null}
              />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
