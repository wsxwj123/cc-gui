// r339: 本地 .html / .htm 沙箱预览元素标注注入与双向安全桥接（零 React 依赖，裸 node 可直接单测）。
// 绝不放宽 sandbox（严禁 allow-same-origin）：子帧倒置新建 MessageChannel，顶层反柯里化缓存全部
// WebIDL 原语，宿主物理隔离 React 覆盖层呈现标注浮层，两阶段 1200ms ping/pong 探活与不可逆熔断。

export const LOCAL_HTML_PICKER_CHANNEL = 'cgui-local-html-picker-v1';
export const SENSITIVE_PLACEHOLDER = '[已隐藏敏感输入]';
export const PING_PROBE_TIMEOUT_MS = 1200;
export const MAX_PICKER_PAYLOAD_BYTES = 16 * 1024;
export const MAX_TAG_LEN = 32;
export const MAX_SELECTOR_LEN = 200;
export const MAX_LABEL_LEN = 80;
export const MAX_TEXT_LEN = 300;
export const MAX_OUTER_HTML_LEN = 1500;
export const MAX_DATA_URI_LEN = 128;
export const MAX_SVG_XML_BYTES = 512 * 1024;
export const MAX_SVG_CANVAS_EDGE = 640;
export const MAX_SVG_CROP_LONG_EDGE = 320;
export const MAX_SVG_CROP_DATAURL_BYTES = 165 * 1024;
export const MAX_COMPUTED_STYLES_COUNT = 17;

export const COMPUTED_STYLE_WHITELIST = Object.freeze([
  'display',
  'position',
  'width',
  'height',
  'color',
  'background-color',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'padding',
  'margin',
  'border',
  'border-radius',
  'opacity',
  'fill',
  'stroke',
]);

const DEFAULT_ACCENT = '#2563eb';
const SAFE_ACCENT_RE = /^(?:#[0-9A-Fa-f]{3}|#[0-9A-Fa-f]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\))$/;
const DATA_URI_RE = /^\s*data:/i;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function safeInlineJson(val) {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function sanitizeAccentColor(raw) {
  if (typeof raw !== 'string') return DEFAULT_ACCENT;
  const trimmed = raw.trim();
  return SAFE_ACCENT_RE.test(trimmed) ? trimmed : DEFAULT_ACCENT;
}

/**
 * 遵循 WHATWG HTML5 分词规范（§13.2.5.42/43/47）与 UTF-8 BOM 保位计算前置注入偏移：
 * - 先记录 bomEnd（有开头 \uFEFF 为 1，否则 0）；
 * - 从 bomEnd 起跳过 ASCII 空白与合法/提前闭合 HTML5 注释 `^<!--(?:>|->|[\s\S]*?--!?>)`；
 * - 若紧邻匹配 `<!doctype\b[^>]*>`，插在其闭合 `>` 之后；否则回退 `insertPos = bomEnd`。
 * 严禁查找 `<head>` 插入（防页面前置 `<script>` 抢跑）。
 */
export function findHtmlInjectOffset(html) {
  if (typeof html !== 'string' || !html) return 0;
  const bomEnd = html.charCodeAt(0) === 0xFEFF ? 1 : 0;
  let pos = bomEnd;
  const len = html.length;
  while (pos < len) {
    const rest = html.slice(pos);
    const ws = /^[ \t\r\n\f]+/.exec(rest);
    if (ws) {
      pos += ws[0].length;
      continue;
    }
    const comment = /^<!--(?:>|->|[\s\S]*?--!?>)/.exec(rest);
    if (comment) {
      pos += comment[0].length;
      continue;
    }
    break;
  }
  const doctype = /^<!doctype\b[^>]*>/i.exec(html.slice(pos));
  if (doctype) {
    return pos + doctype[0].length;
  }
  return bomEnd;
}

function countNewlines(str) {
  let n = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === 10) n += 1;
  }
  return n;
}

/**
 * 字节级前置注入，并精确产出 beforeLines / injectedLines 供报错行号还原。
 */
export function injectHtmlPreviewPrefix(html, prefix) {
  if (typeof html !== 'string' || !html || !html.trim() || typeof prefix !== 'string' || !prefix) {
    return {
      html: typeof html === 'string' ? html : '',
      insertPos: 0,
      beforeLines: 0,
      injectedLines: 0,
      lineOffset: 0,
    };
  }
  const insertPos = findHtmlInjectOffset(html);
  const before = html.slice(0, insertPos);
  const after = html.slice(insertPos);
  const beforeLines = countNewlines(before);
  const injectedLines = countNewlines(prefix);
  return {
    html: before + prefix + after,
    insertPos,
    beforeLines,
    injectedLines,
    lineOffset: injectedLines,
  };
}

/**
 * 保护既有 `[已隐藏敏感输入]` 占位符区间的单遍去重区间合并脱敏算法：
 * - 先切分保护既有占位符区间，仅对非保护片段执行脱敏；
 * - 使用纯三元替代 Math.max 合并重叠区间，杜绝两遍串行套娃（即使密码恰为 `"敏感输入"` 或 `"[已隐藏"`）。
 */
export function scrubSensitiveValues(raw, secretVals) {
  if (typeof raw !== 'string' || !raw || !Array.isArray(secretVals) || secretVals.length === 0) {
    return typeof raw === 'string' ? raw : '';
  }

  // 去重并仅保留长度 >= 4 的非空字符串
  const secrets = [];
  const seen = Object.create(null);
  for (let i = 0; i < secretVals.length; i += 1) {
    const s = secretVals[i];
    if (typeof s !== 'string' || s.length < 4) continue;
    if (!Object.prototype.hasOwnProperty.call(seen, s)) {
      seen[s] = true;
      secrets.push(s);
    }
  }
  if (secrets.length === 0) return raw;

  const scrubSegment = (seg) => {
    if (!seg) return '';
    const spans = [];
    for (let i = 0; i < secrets.length; i += 1) {
      const secret = secrets[i];
      const sLen = secret.length;
      let pos = 0;
      while (pos <= seg.length - sLen) {
        const idx = seg.indexOf(secret, pos);
        if (idx < 0) break;
        spans.push({ start: idx, end: idx + sLen });
        pos = idx + sLen;
      }
    }
    if (spans.length === 0) return seg;
    spans.sort((a, b) => (a.start - b.start) || (a.end - b.end));
    const merged = [spans[0]];
    for (let i = 1; i < spans.length; i += 1) {
      const next = spans[i];
      const cur = merged[merged.length - 1];
      if (next.start <= cur.end) {
        cur.end = next.end > cur.end ? next.end : cur.end;
      } else {
        merged.push(next);
      }
    }
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < merged.length; i += 1) {
      const sp = merged[i];
      if (sp.start > cursor) parts.push(seg.slice(cursor, sp.start));
      parts.push(SENSITIVE_PLACEHOLDER);
      cursor = sp.end;
    }
    if (cursor < seg.length) parts.push(seg.slice(cursor));
    return parts.join('');
  };

  // 第 1 步：扫描并保护既有占位符区间，切分为交替片段
  const phLen = SENSITIVE_PLACEHOLDER.length;
  const out = [];
  let pos = 0;
  while (pos < raw.length) {
    const phIdx = raw.indexOf(SENSITIVE_PLACEHOLDER, pos);
    if (phIdx < 0) {
      out.push(scrubSegment(raw.slice(pos)));
      break;
    }
    if (phIdx > pos) {
      out.push(scrubSegment(raw.slice(pos, phIdx)));
    }
    out.push(SENSITIVE_PLACEHOLDER);
    pos = phIdx + phLen;
  }
  return out.join('');
}

/**
 * 生成 192-bit 随机十六进制一次性口令（纯内存，不落盘）。
 */
export function generateBridgeNonce() {
  const bytes = new Uint8Array(24);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function byteSizeOfJson(obj) {
  try {
    const s = JSON.stringify(obj);
    return utf8Encoder ? utf8Encoder.encode(s).length : s.length;
  } catch {
    return MAX_PICKER_PAYLOAD_BYTES + 1;
  }
}

function cleanSingleLine(str, maxLen) {
  if (typeof str !== 'string') return '';
  return str.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanMultiline(str, maxLen) {
  if (typeof str !== 'string') return '';
  const cleaned = str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
  const redacted = cleaned.replace(
    /(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/gi,
    (m, dq, sq, bare) => {
      const val = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
      if (typeof val === 'string' && DATA_URI_RE.test(val) && val.length > MAX_DATA_URI_LEN) {
        return m.replace(val, '[data-uri 已省略]');
      }
      return m;
    },
  );
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

const MAX_RECT_COORD = 100000;

function sanitizeRect(rawRect) {
  if (!rawRect || typeof rawRect !== 'object' || Array.isArray(rawRect)) return null;
  const top = Number(rawRect.top);
  const left = Number(rawRect.left);
  const width = Number(rawRect.width);
  const height = Number(rawRect.height);
  if (
    !Number.isFinite(top) || !Number.isFinite(left)
    || !Number.isFinite(width) || !Number.isFinite(height)
  ) {
    return null;
  }
  return {
    top: Math.max(-MAX_RECT_COORD, Math.min(MAX_RECT_COORD, top)),
    left: Math.max(-MAX_RECT_COORD, Math.min(MAX_RECT_COORD, left)),
    width: Math.max(0, Math.min(MAX_RECT_COORD, width)),
    height: Math.max(0, Math.min(MAX_RECT_COORD, height)),
  };
}

/**
 * 宿主侧对子帧发来的选中载荷做体积门控（<=16 KiB）与二次字段清洗。
 */
export function sanitizePickerSelection(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (byteSizeOfJson(payload) > MAX_PICKER_PAYLOAD_BYTES) return null;

  const tagName = cleanSingleLine(payload.tagName || '', MAX_TAG_LEN).toLowerCase();
  const selector = cleanSingleLine(payload.selector || '', MAX_SELECTOR_LEN);
  if (!selector) return null;

  const label = cleanSingleLine(payload.label || selector, MAX_LABEL_LEN);
  const text = cleanMultiline(payload.text || '', MAX_TEXT_LEN);
  const outerHTML = cleanMultiline(payload.outerHTML || '', MAX_OUTER_HTML_LEN);
  const rect = sanitizeRect(payload.rect);
  const sensitive = payload.sensitive === true;

  let computedStyles = [];
  if (!sensitive && Array.isArray(payload.computedStyles)) {
    const allowed = new Set(COMPUTED_STYLE_WHITELIST);
    for (let i = 0; i < payload.computedStyles.length && computedStyles.length < MAX_COMPUTED_STYLES_COUNT; i += 1) {
      const it = payload.computedStyles[i];
      if (!it || typeof it !== 'object') continue;
      const prop = cleanSingleLine(it.prop || '', 40).toLowerCase();
      const value = cleanSingleLine(it.value || '', 80);
      if (prop && value && allowed.has(prop)) {
        computedStyles.push({ prop, value });
      }
    }
  }

  return {
    tagName: tagName || 'element',
    selector: sensitive ? (tagName || 'element') : selector,
    label: sensitive ? (tagName || 'element') : (label || selector),
    text,
    outerHTML,
    rect,
    sensitive,
    computedStyles,
  };
}

/** 宿主侧校验来自沙箱的纯 SVG 局部裁图消息（仅放行合法 PNG dataUrl 且 <= 165 KiB）。 */
export function sanitizePickerSvgCrop(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const selector = cleanSingleLine(payload.selector || '', MAX_SELECTOR_LEN);
  const dataUrl = typeof payload.dataUrl === 'string' ? payload.dataUrl.trim() : '';
  if (!selector || !dataUrl) return null;
  if (dataUrl.length > MAX_SVG_CROP_DATAURL_BYTES) return null;
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) return null;
  return { selector, dataUrl };
}

export function sanitizePickerAnchorRect(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (byteSizeOfJson(payload) > 2048) return null;
  const selector = cleanSingleLine(payload.selector || '', MAX_SELECTOR_LEN);
  const rect = sanitizeRect(payload.rect);
  if (!selector || !rect) return null;
  return { selector, rect };
}

export function sanitizePickerHover(payload) {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (byteSizeOfJson(payload) > 2048) return null;
  const label = cleanSingleLine(payload.label || '', MAX_LABEL_LEN);
  const tagName = cleanSingleLine(payload.tagName || '', MAX_TAG_LEN).toLowerCase();
  const selector = cleanSingleLine(payload.selector || '', MAX_SELECTOR_LEN);
  const rect = sanitizeRect(payload.rect);
  const width = Number.isFinite(payload.width) && payload.width >= 0
    ? Math.min(MAX_RECT_COORD, Math.round(payload.width))
    : (rect ? Math.min(MAX_RECT_COORD, Math.round(rect.width)) : null);
  const height = Number.isFinite(payload.height) && payload.height >= 0
    ? Math.min(MAX_RECT_COORD, Math.round(payload.height))
    : (rect ? Math.min(MAX_RECT_COORD, Math.round(rect.height)) : null);
  if ((!label && !tagName) || width === null || height === null) return null;
  return { label: label || tagName, tagName, selector, width, height, rect };
}

export function sanitizePickerBadgesRects(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  if (!Array.isArray(payload.items)) return [];
  if (byteSizeOfJson(payload) > MAX_PICKER_PAYLOAD_BYTES) return [];
  const out = [];
  const cap = Math.min(payload.items.length, 100);
  for (let i = 0; i < cap; i += 1) {
    const it = payload.items[i];
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const index = Number(it.index);
    if (!Number.isInteger(index) || index < 1 || index > 9999) continue;
    const selector = cleanSingleLine(it.selector || '', MAX_SELECTOR_LEN);
    const rect = sanitizeRect(it.rect);
    if (!selector || !rect) continue;
    out.push({ index, selector, rect });
  }
  return out;
}

/**
 * 构造同步前置注入沙箱 iframe 的完整内联 <script> 字符串：
 * - 顶层缓存全部 WebIDL 原语（含 origRegExpExec、origIsTrustedGetter、NodeList.prototype.{length,item}、
 *   Node.prototype.{firstChild,nextSibling}、DOMRectReadOnly.prototype.*、window.{innerWidth,innerHeight}、
 *   Element.prototype.{clientWidth,clientHeight}、零 String.prototype.{split,replace}、零 Math.max、
 *   零 Element.prototype.attributes/NamedNodeMap、零裸 Boolean()）；
 * - 全部上行消息、嵌套载荷、坐标对象与 addEventListener options 均经 Object.create(null) 构造，
 *   彻底免疫 Object.prototype setter/once/signal 污染；
 * - 零子帧浮层 DOM / 零 Shadow DOM：全部高亮框、尺寸提示、24x24px + 按钮与 #N 徽标均在宿主
 *   PreviewIframe 物理隔离 React 覆盖层中渲染，子帧仅做事件捕获/阻断、脱敏采集与纯数值坐标回报；
 * - 同步创建 MessageChannel 并向父窗发送 bind-port，随即自毁自身 <script> 节点；
 * - 严禁读取页面原生 outerHTML/innerHTML/textContent/innerText；多层 [contenteditable] 回溯上限 4096
 *   且遇 false 仅置 ceStopped=true 不提前 break 漏外层 form，只读子块内重激活可编辑区仍完整脱敏；
 * - 占位符保护型单遍区间合并 scrubSensitiveValues 在 HTML 实体转义前执行，绝不套娃。
 */
export function buildLocalHtmlPickerScript({ upNonce, downNonce } = {}) {
  const safeChannel = safeInlineJson(LOCAL_HTML_PICKER_CHANNEL);
  const safeUpNonce = safeInlineJson(String(upNonce || ''));
  const safeDownNonce = safeInlineJson(String(downNonce || ''));
  const safePlaceholder = safeInlineJson(SENSITIVE_PLACEHOLDER);

  // 注意：函数体内严禁出现裸 `.split(`、`.replace(`、`.test(`、`Math.max`、`Math.min`、`.outerHTML`、`.innerHTML`、`.innerText`、`.closest(`、`.attributes`、`attachShadow`、`Boolean(`。
  return `<script>(function(){
'use strict';
try{
  var CHANNEL=${safeChannel};
  var UP_NONCE=${safeUpNonce};
  var DOWN_NONCE=${safeDownNonce};
  var PLACEHOLDER=${safePlaceholder};
  var MAX_PAYLOAD_BYTES=${MAX_PICKER_PAYLOAD_BYTES};

  var fnBind=Function.prototype.bind;
  var fnCall=Function.prototype.call;
  var uncurry=fnBind.call(fnBind,fnCall);

  var objCreate=Object.create;
  var getOwnPropDesc=Object.getOwnPropertyDescriptor;
  var callHasOwn=uncurry(Object.prototype.hasOwnProperty);
  var callIsPrototypeOf=uncurry(Object.prototype.isPrototypeOf);
  var isArray=Array.isArray;
  var callArrPush=uncurry(Array.prototype.push);
  var callArrJoin=uncurry(Array.prototype.join);
  var callArrSort=uncurry(Array.prototype.sort);

  var callStrCharCodeAt=uncurry(String.prototype.charCodeAt);
  var callStrSlice=uncurry(String.prototype.slice);
  var callStrTrim=uncurry(String.prototype.trim);
  var callStrToLower=uncurry(String.prototype.toLowerCase);
  var callStrIndexOf=uncurry(String.prototype.indexOf);
  var origRegExpExec=uncurry(RegExp.prototype.exec);

  var OrigMessageChannel=window.MessageChannel;
  var OrigEvent=window.Event;
  var origEventProto=OrigEvent&&OrigEvent.prototype;
  var origIsTrustedGetter=(function(){
    try{
      var d=OrigEvent?getOwnPropDesc(new OrigEvent('x'),'isTrusted'):null;
      return d&&typeof d.get==='function'?uncurry(d.get):null;
    }catch(_e){return null;}
  })();

  if(!OrigMessageChannel||!window.parent||window.parent===window) return;

  function getterOf(proto,prop){
    try{
      var d=proto?getOwnPropDesc(proto,prop):null;
      return d&&typeof d.get==='function'?uncurry(d.get):null;
    }catch(_e){return null;}
  }

  var callPortPost=uncurry(MessagePort.prototype.postMessage);
  var callPortStart=uncurry(MessagePort.prototype.start);
  var callPortClose=uncurry(MessagePort.prototype.close);
  var getMsgData=getterOf(MessageEvent.prototype,'data');
  var callParentPostMessage=fnBind.call(window.parent.postMessage,window.parent);

  var callRaf=fnBind.call(window.requestAnimationFrame,window);
  var callCancelRaf=fnBind.call(window.cancelAnimationFrame,window);
  var origCssEscape=(window.CSS&&typeof window.CSS.escape==='function')?fnBind.call(window.CSS.escape,window.CSS):null;

  var getWinInnerWidth=getterOf(window,'innerWidth')||getterOf(typeof Window!=='undefined'?Window.prototype:null,'innerWidth');
  var getWinInnerHeight=getterOf(window,'innerHeight')||getterOf(typeof Window!=='undefined'?Window.prototype:null,'innerHeight');
  var getElClientWidth=getterOf(Element.prototype,'clientWidth');
  var getElClientHeight=getterOf(Element.prototype,'clientHeight');

  var callAddEventListener=uncurry(EventTarget.prototype.addEventListener);
  var callRemoveEventListener=uncurry(EventTarget.prototype.removeEventListener);
  var callPreventDefault=uncurry(Event.prototype.preventDefault);
  var callStopPropagation=uncurry(Event.prototype.stopPropagation);
  var callStopImmediatePropagation=uncurry(Event.prototype.stopImmediatePropagation);
  var getEventTarget=getterOf(Event.prototype,'target');
  var getMouseClientX=getterOf(MouseEvent.prototype,'clientX');
  var getMouseClientY=getterOf(MouseEvent.prototype,'clientY');
  var getKeyKey=getterOf(KeyboardEvent.prototype,'key');

  var doc=document;
  var callElementFromPoint=uncurry(Document.prototype.elementFromPoint);
  var callDocQuerySelector=uncurry(Document.prototype.querySelector);
  var callDocQuerySelectorAll=uncurry(Document.prototype.querySelectorAll);
  var getDocElement=getterOf(Document.prototype,'documentElement');
  var getDocBody=getterOf(Document.prototype,'body');
  var getCurrentScript=getterOf(Document.prototype,'currentScript');

  var callGetAttribute=uncurry(Element.prototype.getAttribute);
  var callGetAttributeNames=(typeof Element!=='undefined'&&Element.prototype&&typeof Element.prototype.getAttributeNames==='function')?uncurry(Element.prototype.getAttributeNames):null;
  var callGetBoundingClientRect=uncurry(Element.prototype.getBoundingClientRect);
  var callElQuerySelectorAll=uncurry(Element.prototype.querySelectorAll);
  var getTagName=getterOf(Element.prototype,'tagName');

  var getNodeListLength=getterOf(NodeList.prototype,'length');
  var callNodeListItem=uncurry(NodeList.prototype.item);

  var rectProto=typeof DOMRectReadOnly!=='undefined'?DOMRectReadOnly.prototype:(typeof DOMRect!=='undefined'?DOMRect.prototype:null);
  var getRectTop=getterOf(rectProto,'top');
  var getRectLeft=getterOf(rectProto,'left');
  var getRectRight=getterOf(rectProto,'right');
  var getRectBottom=getterOf(rectProto,'bottom');
  var getRectWidth=getterOf(rectProto,'width');
  var getRectHeight=getterOf(rectProto,'height');

  var callRemoveChild=uncurry(Node.prototype.removeChild);
  var getNodeType=getterOf(Node.prototype,'nodeType');
  var getNodeValue=getterOf(Node.prototype,'nodeValue');
  var getFirstChild=getterOf(Node.prototype,'firstChild');
  var getNextSibling=getterOf(Node.prototype,'nextSibling');
  var getParentNode=getterOf(Node.prototype,'parentNode');
  var getParentElement=getterOf(Node.prototype,'parentElement');
  var getIsConnected=getterOf(Node.prototype,'isConnected');

  var getInputValue=getterOf(HTMLInputElement.prototype,'value');
  var getTextareaValue=getterOf(HTMLTextAreaElement.prototype,'value');
  var callGetComputedStyle=typeof window.getComputedStyle==='function'?fnBind.call(window.getComputedStyle,window):null;
  var callStyleGetProp=(typeof CSSStyleDeclaration!=='undefined'&&CSSStyleDeclaration.prototype&&typeof CSSStyleDeclaration.prototype.getPropertyValue==='function')?uncurry(CSSStyleDeclaration.prototype.getPropertyValue):null;
  var callGetElementById=(typeof Document!=='undefined'&&Document.prototype&&typeof Document.prototype.getElementById==='function')?uncurry(Document.prototype.getElementById):null;
  var callCreateElement=(typeof Document!=='undefined'&&Document.prototype&&typeof Document.prototype.createElement==='function')?uncurry(Document.prototype.createElement):null;
  var OrigBlob=typeof window.Blob==='function'?window.Blob:null;
  var OrigURL=window.URL||window.webkitURL||null;
  var OrigImage=typeof window.Image==='function'?window.Image:null;
  var callCreateObjectUrl=(OrigURL&&typeof OrigURL.createObjectURL==='function')?fnBind.call(OrigURL.createObjectURL,OrigURL):null;
  var callRevokeObjectUrl=(OrigURL&&typeof OrigURL.revokeObjectURL==='function')?fnBind.call(OrigURL.revokeObjectURL,OrigURL):null;
  var STYLE_WHITELIST=${safeInlineJson(COMPUTED_STYLE_WHITELIST)};
  var SVG_ALLOWED_TAGS={'svg':1,'g':1,'path':1,'rect':1,'circle':1,'ellipse':1,'line':1,'polyline':1,'polygon':1,'text':1,'tspan':1,'defs':1,'lineargradient':1,'radialgradient':1,'stop':1,'clippath':1,'mask':1,'pattern':1,'symbol':1,'use':1,'a':1,'title':1,'desc':1,'style':1,'image':1,'filter':1,'fegaussianblur':1,'feoffset':1,'feblend':1,'fecolormatrix':1,'femerge':1,'femergenode':1,'feflood':1,'fecomposite':1,'feimage':1};
  var SVG_SAFE_ATTRS=['id','class','viewBox','width','height','x','y','x1','y1','x2','y2','cx','cy','r','rx','ry','d','points','fill','fill-opacity','fill-rule','stroke','stroke-width','stroke-opacity','stroke-linecap','stroke-linejoin','stroke-dasharray','stroke-dashoffset','opacity','transform','font-family','font-size','font-weight','text-anchor','dominant-baseline','letter-spacing','dx','dy','offset','stop-color','stop-opacity','gradientUnits','gradientTransform','clip-path','mask','filter','preserveAspectRatio','xmlns','href','xlink:href','style','stdDeviation','in','in2','result','mode','type','values','operator','flood-color','flood-opacity'];
  var RE_URL_OPEN=/url\\s*\\(/i;
  var RE_UNSAFE_HASH_CHARS=/[\\s'"()\\\\]/;
  var RE_CSS_IMPORT=/@import\\b/i;
  var RE_DATA_IMG_BITMAP=/^\\s*data:image\\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+\\/=\\s]+$/i;
  var RE_DATA_SVG=/data\\s*:\\s*image\\/svg/i;
  var RE_DANGEROUS_SCHEME=/^\\s*(?:javascript|vbscript|data):/i;

  // 立即获取自身 script 引用，建连后同步自毁
  var ownScript=null;
  try{ownScript=getCurrentScript?getCurrentScript(doc):null;}catch(_e){}

  function makeListenerOpts(capture,passive){
    var o=objCreate(null);
    o.capture=!!capture;
    o.passive=!!passive;
    return o;
  }

  function makeRectObj(r){
    var o=objCreate(null);
    o.top=r?r.top:0;
    o.left=r?r.left:0;
    o.width=r?r.width:0;
    o.height=r?r.height:0;
    return o;
  }

  function numMax(a,b){return a>b?a:b;}
  function numMin(a,b){return a<b?a:b;}
  function numRound(n){
    if(typeof n!=='number'||n!==n) return 0;
    return n>=0?((n+0.5)|0):(-((-n+0.5)|0));
  }

  function isEventTrusted(ev){
    if(!ev) return false;
    if(origIsTrustedGetter){
      try{return origIsTrustedGetter(ev)===true;}catch(_e){return false;}
    }
    try{
      if(!origEventProto||!callIsPrototypeOf(origEventProto,ev)) return false;
      var d=getOwnPropDesc(ev,'isTrusted');
      return !!(d&&d.configurable===false&&d.value===true);
    }catch(_e){return false;}
  }

  function isWsCode(c){return c===32||c===9||c===10||c===13||c===12;}

  function splitWhitespace(str){
    var out=[];
    if(typeof str!=='string'||!str) return out;
    var len=str.length;
    var i=0;
    while(i<len){
      while(i<len&&isWsCode(callStrCharCodeAt(str,i))) i+=1;
      var start=i;
      while(i<len&&!isWsCode(callStrCharCodeAt(str,i))) i+=1;
      if(i>start) callArrPush(out,callStrSlice(str,start,i));
    }
    return out;
  }

  function collapseWs(str){
    if(typeof str!=='string'||!str) return '';
    var out=[];
    var len=str.length;
    var inWs=false;
    for(var i=0;i<len;i+=1){
      var c=callStrCharCodeAt(str,i);
      if(isWsCode(c)){
        if(!inWs&&out.length>0){callArrPush(out,' ');inWs=true;}
      }else{
        callArrPush(out,callStrSlice(str,i,i+1));
        inWs=false;
      }
    }
    var joined=callArrJoin(out,'');
    return callStrTrim(joined);
  }

  function escapeHtml(str,forAttr){
    if(typeof str!=='string'||!str) return '';
    var parts=[];
    var start=0;
    var len=str.length;
    for(var i=0;i<len;i+=1){
      var c=callStrCharCodeAt(str,i);
      var rep=null;
      if(c===38) rep='&amp;';
      else if(c===60) rep='&lt;';
      else if(c===62) rep='&gt;';
      else if(forAttr&&c===34) rep='&quot;';
      else if(forAttr&&c===39) rep='&#39;';
      if(rep!==null){
        if(i>start) callArrPush(parts,callStrSlice(str,start,i));
        callArrPush(parts,rep);
        start=i+1;
      }
    }
    if(start===0) return str;
    if(start<len) callArrPush(parts,callStrSlice(str,start,len));
    return callArrJoin(parts,'');
  }

  function safeCssEscape(val){
    if(typeof val!=='string'||!val) return '';
    if(origCssEscape){
      try{return origCssEscape(val);}catch(_e){}
    }
    var out=[];
    for(var i=0;i<val.length;i+=1){
      var c=callStrCharCodeAt(val,i);
      var ch=callStrSlice(val,i,i+1);
      var isAlpha=(c>=65&&c<=90)||(c>=97&&c<=122);
      var isNum=(c>=48&&c<=57);
      if(isAlpha||(isNum&&i>0)||c===45||c===95){
        callArrPush(out,ch);
      }else{
        callArrPush(out,'\\\\'+ch);
      }
    }
    return callArrJoin(out,'');
  }

  function readRect(el){
    var r=callGetBoundingClientRect(el);
    var o=objCreate(null);
    o.top=getRectTop?getRectTop(r):0;
    o.left=getRectLeft?getRectLeft(r):0;
    o.right=getRectRight?getRectRight(r):0;
    o.bottom=getRectBottom?getRectBottom(r):0;
    o.width=getRectWidth?getRectWidth(r):0;
    o.height=getRectHeight?getRectHeight(r):0;
    return o;
  }

  function viewportSize(){
    var w=0;
    var h=0;
    try{if(getWinInnerWidth) w=getWinInnerWidth(window)||0;}catch(_e){}
    try{if(getWinInnerHeight) h=getWinInnerHeight(window)||0;}catch(_e){}
    var de=null;
    try{de=getDocElement?getDocElement(doc):null;}catch(_e){}
    if(de){
      try{
        var cw=getElClientWidth?getElClientWidth(de)||0:0;
        var ch=getElClientHeight?getElClientHeight(de)||0:0;
        if(cw>0&&(w<=0||cw<w)) w=cw;
        if(ch>0&&(h<=0||ch<h)) h=ch;
      }catch(_e){}
    }
    var o=objCreate(null);
    o.w=w>0?w:800;
    o.h=h>0?h:600;
    return o;
  }

  var SAFE_ATTRS=['id','class','role','type','name','href','src','alt','title','aria-label','placeholder','data-testid'];
  var RE_SENSITIVE_META=/pass|passwd|pwd|secret|token|apikey|api_key|api-key|key|auth|cookie|credential|session|密码|口令|密钥|秘钥|令牌|凭证|私钥|鉴权/i;
  var RE_SENSITIVE_AC=/password|cc-|one-time-code/i;
  var RE_DATA_URI=/^\\s*data:/i;
  var RE_SKIP_TAG=/^(?:script|style|noscript|iframe|template)$/i;
  var RE_VOID_TAG=/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

  function getLowerTag(el){
    try{
      var t=getTagName?getTagName(el):'';
      return typeof t==='string'?callStrToLower(t):'';
    }catch(_e){return '';}
  }

  function safeAttr(el,name){
    try{
      var v=callGetAttribute(el,name);
      return typeof v==='string'?v:null;
    }catch(_e){return null;}
  }

  function isActiveContentEditable(el){
    var ce=safeAttr(el,'contenteditable');
    if(ce===null) return false;
    var low=callStrToLower(callStrTrim(ce));
    return low===''||low==='true'||low==='plaintext-only';
  }

  function isSensitiveFormEl(el){
    if(!el) return false;
    var tag=getLowerTag(el);
    var isInput=tag==='input';
    var isTextarea=tag==='textarea';
    var isCe=isActiveContentEditable(el);
    if(!isInput&&!isTextarea&&!isCe) return false;

    if(isInput){
      var tp=safeAttr(el,'type');
      if(tp!==null&&callStrToLower(callStrTrim(tp))==='password') return true;
    }
    var ac=safeAttr(el,'autocomplete');
    if(ac!==null&&origRegExpExec(RE_SENSITIVE_AC,ac)!==null) return true;

    var metaAttrs=['name','id','aria-label','placeholder'];
    for(var i=0;i<metaAttrs.length;i+=1){
      var mv=safeAttr(el,metaAttrs[i]);
      if(mv!==null&&origRegExpExec(RE_SENSITIVE_META,mv)!==null) return true;
    }
    return false;
  }

  function isExplicitNonEditable(el){
    var ce=safeAttr(el,'contenteditable');
    if(ce===null) return false;
    return callStrToLower(callStrTrim(ce))==='false';
  }

  function collectEditableTextSegments(rootEl,maxNodes,maxChars){
    var segs=[];
    var curParts=[];
    var chars=0;
    var visited=0;
    function flushSeg(){
      if(curParts.length>0){
        var joined=callStrTrim(callArrJoin(curParts,''));
        if(joined) callArrPush(segs,joined);
        curParts=[];
      }
    }
    function walk(node,editable){
      if(!node||visited>=maxNodes||chars>=maxChars) return;
      visited+=1;
      var nt=getNodeType?getNodeType(node):0;
      if(nt===3){
        if(!editable) return;
        var nv=getNodeValue?getNodeValue(node):'';
        if(typeof nv==='string'&&nv){
          var left=maxChars-chars;
          var piece=nv.length>left?callStrSlice(nv,0,left):nv;
          callArrPush(curParts,piece);
          chars+=piece.length;
        }
        return;
      }
      if(nt===1){
        var t=getLowerTag(node);
        if(origRegExpExec(RE_SKIP_TAG,t)!==null) return;
        var nextEditable=editable;
        if(isExplicitNonEditable(node)){
          if(editable) flushSeg();
          nextEditable=false;
        }else if(isActiveContentEditable(node)){
          if(!editable) flushSeg();
          nextEditable=true;
        }
        var child=getFirstChild?getFirstChild(node):null;
        while(child&&visited<maxNodes&&chars<maxChars){
          walk(child,nextEditable);
          child=getNextSibling?getNextSibling(child):null;
        }
        if(nextEditable!==editable) flushSeg();
      }
    }
    var c=getFirstChild?getFirstChild(rootEl):null;
    while(c&&visited<maxNodes&&chars<maxChars){
      walk(c,true);
      c=getNextSibling?getNextSibling(c):null;
    }
    flushSeg();
    return segs;
  }

  function scrubValues(raw,secrets){
    if(typeof raw!=='string'||!raw||!secrets||secrets.length===0) return typeof raw==='string'?raw:'';
    function scrubSeg(seg){
      if(!seg) return '';
      var spans=[];
      for(var i=0;i<secrets.length;i+=1){
        var sec=secrets[i];
        var sLen=sec.length;
        var p=0;
        while(p<=seg.length-sLen){
          var idx=callStrIndexOf(seg,sec,p);
          if(idx<0) break;
          var spObj=objCreate(null);
          spObj.start=idx;
          spObj.end=idx+sLen;
          callArrPush(spans,spObj);
          p=idx+sLen;
        }
      }
      if(spans.length===0) return seg;
      callArrSort(spans,function(a,b){return (a.start-b.start)||(a.end-b.end);});
      var merged=[spans[0]];
      for(var j=1;j<spans.length;j+=1){
        var nxt=spans[j];
        var cur=merged[merged.length-1];
        if(nxt.start<=cur.end){
          cur.end=nxt.end>cur.end?nxt.end:cur.end;
        }else{
          callArrPush(merged,nxt);
        }
      }
      var res=[];
      var cursor=0;
      for(var k=0;k<merged.length;k+=1){
        var sp=merged[k];
        if(sp.start>cursor) callArrPush(res,callStrSlice(seg,cursor,sp.start));
        callArrPush(res,PLACEHOLDER);
        cursor=sp.end;
      }
      if(cursor<seg.length) callArrPush(res,callStrSlice(seg,cursor,seg.length));
      return callArrJoin(res,'');
    }

    var phLen=PLACEHOLDER.length;
    var out=[];
    var pos=0;
    while(pos<raw.length){
      var phIdx=callStrIndexOf(raw,PLACEHOLDER,pos);
      if(phIdx<0){
        callArrPush(out,scrubSeg(callStrSlice(raw,pos,raw.length)));
        break;
      }
      if(phIdx>pos) callArrPush(out,scrubSeg(callStrSlice(raw,pos,phIdx)));
      callArrPush(out,PLACEHOLDER);
      pos=phIdx+phLen;
    }
    return callArrJoin(out,'');
  }

  function collectSecretsFromScope(scopeEl){
    var out=[];
    var seen=objCreate(null);
    function addVal(v){
      if(typeof v!=='string') return;
      var t=callStrTrim(v);
      if(t.length<4) return;
      if(!callHasOwn(seen,t)){
        seen[t]=true;
        callArrPush(out,t);
      }
    }
    if(!scopeEl) return out;
    var list=null;
    try{
      list=callElQuerySelectorAll(scopeEl,'input,textarea,[contenteditable=""],[contenteditable="true" i],[contenteditable="plaintext-only" i]');
    }catch(_e){
      try{
        list=callElQuerySelectorAll(scopeEl,'input,textarea,[contenteditable]');
      }catch(_e2){list=null;}
    }
    if(!list) return out;
    var count=0;
    try{count=getNodeListLength?getNodeListLength(list):0;}catch(_e){count=0;}
    var cap=numMin(count,200);
    for(var i=0;i<cap;i+=1){
      var item=null;
      try{item=callNodeListItem(list,i);}catch(_e){item=null;}
      if(!item||!isSensitiveFormEl(item)) continue;
      var tag=getLowerTag(item);
      if(tag==='input'){
        try{addVal(getInputValue?getInputValue(item):'');}catch(_e){}
      }else if(tag==='textarea'){
        try{addVal(getTextareaValue?getTextareaValue(item):'');}catch(_e){}
      }else{
        var ceSegs=collectEditableTextSegments(item,200,1024);
        for(var sIdx=0;sIdx<ceSegs.length;sIdx+=1){
          addVal(ceSegs[sIdx]);
        }
        if(ceSegs.length>1) addVal(callArrJoin(ceSegs,' '));
      }
    }
    return out;
  }

  function buildCssSelector(el){
    if(!el) return 'element';
    var parts=[];
    var cur=el;
    var depth=0;
    while(cur&&depth<6){
      var tag=getLowerTag(cur);
      if(!tag||tag==='html'||tag==='body') break;
      var id=safeAttr(cur,'id');
      if(id){
        var idSel='#'+safeCssEscape(id);
        var unique=false;
        try{
          var m=callDocQuerySelectorAll(doc,idSel);
          unique=(getNodeListLength?getNodeListLength(m):0)===1;
        }catch(_e){unique=false;}
        if(unique){
          callArrPush(parts,idSel);
          break;
        }
      }
      var seg=tag;
      var clsRaw=safeAttr(cur,'class');
      if(clsRaw){
        var clsList=splitWhitespace(clsRaw);
        var added=0;
        for(var i=0;i<clsList.length&&added<2;i+=1){
          var cn=clsList[i];
          if(cn&&cn.length<=40){
            seg+='.'+safeCssEscape(cn);
            added+=1;
          }
        }
      }
      var parent=getParentElement?getParentElement(cur):null;
      if(parent){
        var nth=1;
        var sameCount=0;
        var sib=getFirstChild?getFirstChild(parent):null;
        while(sib){
          if((getNodeType?getNodeType(sib):0)===1&&getLowerTag(sib)===tag){
            sameCount+=1;
            if(sib===cur) nth=sameCount;
          }
          sib=getNextSibling?getNextSibling(sib):null;
        }
        if(sameCount>1) seg+=':nth-of-type('+nth+')';
      }
      callArrPush(parts,seg);
      cur=parent;
      depth+=1;
    }
    var ordered=[];
    for(var r=parts.length-1;r>=0;r-=1){
      callArrPush(ordered,parts[r]);
    }
    var joined=callArrJoin(ordered,' > ');
    if(!joined) joined=getLowerTag(el)||'element';
    return joined.length>200?callStrSlice(joined,0,200):joined;
  }

  function buildElementLabel(el){
    var tag=getLowerTag(el)||'element';
    var id=safeAttr(el,'id');
    if(id) return (tag+'#'+id).length>80?callStrSlice(tag+'#'+id,0,80):(tag+'#'+id);
    var clsRaw=safeAttr(el,'class');
    if(clsRaw){
      var cls=splitWhitespace(clsRaw);
      if(cls.length>0){
        var lbl=tag+'.'+cls[0];
        return lbl.length>80?callStrSlice(lbl,0,80):lbl;
      }
    }
    return tag;
  }

  function extractComputedStyles17(el){
    var out=[];
    if(!el||!callGetComputedStyle||!callStyleGetProp) return out;
    try{
      var cs=callGetComputedStyle(el);
      if(!cs) return out;
      for(var i=0;i<STYLE_WHITELIST.length&&out.length<17;i+=1){
        var prop=STYLE_WHITELIST[i];
        var val='';
        try{val=callStrTrim(String(callStyleGetProp(cs,prop)||''));}catch(_e){val='';}
        if(!val) continue;
        if((prop==='margin'||prop==='padding'||prop==='border-radius')&&val==='0px') continue;
        if(prop==='opacity'&&val==='1') continue;
        if(prop==='border'&&callStrIndexOf(val,'0px ')===0) continue;
        var item=objCreate(null);
        item.prop=prop;
        item.value=val.length>80?callStrSlice(val,0,80):val;
        callArrPush(out,item);
      }
    }catch(_e){}
    return out;
  }

  function measureUtf8Bytes(str){
    if(typeof str!=='string'||!str) return 0;
    var total=0;
    for(var i=0;i<str.length;i+=1){
      var c=callStrCharCodeAt(str,i);
      if(c<=0x7f) total+=1;
      else if(c<=0x7ff) total+=2;
      else if(c>=0xd800&&c<=0xdbff){
        total+=4;
        if(i+1<str.length){
          var n=callStrCharCodeAt(str,i+1);
          if(n>=0xdc00&&n<=0xdfff) i+=1;
        }
      }else{
        total+=3;
      }
    }
    return total;
  }

  function isSafeLocalHashRef(rawVal){
    if(typeof rawVal!=='string') return false;
    var t=callStrTrim(rawVal);
    if(t.length<2||callStrCharCodeAt(t,0)!==35) return false;
    if(origRegExpExec(RE_UNSAFE_HASH_CHARS,t)!==null) return false;
    return true;
  }

  function hasUnsafeExternalUrl(val){
    if(typeof val!=='string'||!val) return false;
    if(callStrIndexOf(val,'\\\\')>=0) return true;
    if(origRegExpExec(RE_DATA_SVG,val)!==null) return true;
    var rest=val;
    var guard=0;
    while(rest){
      var m=origRegExpExec(RE_URL_OPEN,rest);
      if(!m) break;
      guard+=1;
      if(guard>32) return true;
      var afterOpen=callStrSlice(rest,m.index+m[0].length,rest.length);
      var closeIdx=callStrIndexOf(afterOpen,')');
      if(closeIdx<0) return true;
      var inner=callStrTrim(callStrSlice(afterOpen,0,closeIdx));
      if(inner.length>=2){
        var c0=callStrCharCodeAt(inner,0);
        var cEnd=callStrCharCodeAt(inner,inner.length-1);
        if((c0===34&&cEnd===34)||(c0===39&&cEnd===39)){
          inner=callStrTrim(callStrSlice(inner,1,inner.length-1));
        }
      }
      if(!isSafeLocalHashRef(inner)) return true;
      rest=callStrSlice(afterOpen,closeIdx+1,afterOpen.length);
    }
    return false;
  }

  function sanitizeSvgStyleText(cssText){
    if(typeof cssText!=='string'||!cssText) return '';
    // 拒绝任何 CSS 反斜杠转义（如 \\75 rl / @\\69 mport）、@import 及非 #id 外部 url(...)
    if(callStrIndexOf(cssText,'\\\\')>=0) return '';
    if(origRegExpExec(RE_CSS_IMPORT,cssText)!==null) return '';
    if(hasUnsafeExternalUrl(cssText)) return '';
    return cssText;
  }

  function findNearestSvgAncestor(el){
    var cur=el;
    var depth=0;
    while(cur&&depth<64){
      if(getLowerTag(cur)==='svg') return cur;
      cur=getParentElement?getParentElement(cur):null;
      depth+=1;
    }
    return null;
  }

  function buildSanitizedSvgXml(svgEl){
    if(!svgEl) return null;
    // 1) 前序预扫描原 SVG 子树：真实 UTF-8 字节计数（含全部属性值与文本/注释）+ 仅限本 svg 子树的局部 svgIdMap（按文档首现，绝不查全局 document.getElementById）
    var rawBytes=0;
    var rawNodes=0;
    var svgIdMap=objCreate(null);
    var rawStack=[svgEl];
    while(rawStack.length>0){
      var rn=rawStack.pop();
      if(!rn) continue;
      rawNodes+=1;
      if(rawNodes>4000||rawBytes>${MAX_SVG_XML_BYTES}) return null;
      var rnt=getNodeType?getNodeType(rn):0;
      if(rnt===3||rnt===8||rnt===7){
        var rv=getNodeValue?getNodeValue(rn):'';
        if(typeof rv==='string') rawBytes+=measureUtf8Bytes(rv);
        if(rawBytes>${MAX_SVG_XML_BYTES}) return null;
      }else if(rnt===1){
        rawBytes+=32;
        var nodeId=safeAttr(rn,'id');
        if(nodeId){
          var trimId=callStrTrim(nodeId);
          if(trimId&&!callHasOwn(svgIdMap,trimId)) svgIdMap[trimId]=rn;
        }
        var attrNames=null;
        if(callGetAttributeNames){
          try{attrNames=callGetAttributeNames(rn);}catch(_e){attrNames=null;}
        }
        if(attrNames&&typeof attrNames.length==='number'){
          for(var ai=0;ai<attrNames.length;ai+=1){
            var aname=attrNames[ai];
            var aval=safeAttr(rn,aname);
            if(aval!==null){
              rawBytes+=measureUtf8Bytes(aname)+measureUtf8Bytes(aval)+4;
              if(rawBytes>${MAX_SVG_XML_BYTES}) return null;
            }
          }
        }else{
          for(var si=0;si<SVG_SAFE_ATTRS.length;si+=1){
            var sname=SVG_SAFE_ATTRS[si];
            var sval=safeAttr(rn,sname);
            if(sval!==null){
              rawBytes+=measureUtf8Bytes(sname)+measureUtf8Bytes(sval)+4;
              if(rawBytes>${MAX_SVG_XML_BYTES}) return null;
            }
          }
        }
        var kids=[];
        var rc=getFirstChild?getFirstChild(rn):null;
        while(rc){
          callArrPush(kids,rc);
          rc=getNextSibling?getNextSibling(rc):null;
        }
        for(var ki=kids.length-1;ki>=0;ki-=1){
          callArrPush(rawStack,kids[ki]);
        }
      }
    }

    // 2) 安全序列化纯 SVG（剥离 PI/注释/foreignObject/script/6类SMIL/外部image&feImage/非#id外链/环与超限use）
    var parts=[];
    var useTotal=0;
    var expandedNodes=0;
    var aborted=false;

    function validateUseAttrs(useNode){
      var h1=safeAttr(useNode,'href');
      var h2=safeAttr(useNode,'xlink:href');
      var ids=[];
      if(h1!==null){
        if(!isSafeLocalHashRef(h1)) return null;
        var t1=callStrTrim(h1);
        callArrPush(ids,callStrSlice(t1,1,t1.length));
      }
      if(h2!==null){
        if(!isSafeLocalHashRef(h2)) return null;
        var t2=callStrTrim(h2);
        var id2=callStrSlice(t2,1,t2.length);
        if(ids.length===0||ids[0]!==id2) callArrPush(ids,id2);
      }
      return ids.length>0?ids:null;
    }

    function countUseGraph(targetId,depth,visited){
      if(depth>2||expandedNodes>2000) return false;
      if(callHasOwn(visited,targetId)) return false;
      var refEl=callHasOwn(svgIdMap,targetId)?svgIdMap[targetId]:null;
      if(!refEl) return true;
      var nextVis=objCreate(null);
      for(var k in visited){if(callHasOwn(visited,k)) nextVis[k]=1;}
      nextVis[targetId]=1;
      var st=[refEl];
      while(st.length>0){
        var cur=st.pop();
        if(!cur) continue;
        expandedNodes+=1;
        if(expandedNodes>2000) return false;
        if((getNodeType?getNodeType(cur):0)!==1) continue;
        var ct=getLowerTag(cur);
        if(ct==='use'){
          var subIds=validateUseAttrs(cur);
          if(!subIds) return false;
          for(var ui=0;ui<subIds.length;ui+=1){
            if(!countUseGraph(subIds[ui],depth+1,nextVis)) return false;
          }
        }
        var ch=getFirstChild?getFirstChild(cur):null;
        while(ch){callArrPush(st,ch);ch=getNextSibling?getNextSibling(ch):null;}
      }
      return true;
    }

    function emitNode(node,depth){
      if(aborted||!node||depth>24) return;
      expandedNodes+=1;
      if(expandedNodes>2000){aborted=true;return;}
      var nt=getNodeType?getNodeType(node):0;
      if(nt===3){
        var tv=getNodeValue?getNodeValue(node):'';
        if(typeof tv==='string'&&tv) callArrPush(parts,escapeHtml(tv,false));
        return;
      }
      if(nt!==1) return;
      var tag=getLowerTag(node);
      if(!tag||!callHasOwn(SVG_ALLOWED_TAGS,tag)) return;

      if(tag==='style'){
        var stParts=[];
        var sc=getFirstChild?getFirstChild(node):null;
        while(sc){
          if((getNodeType?getNodeType(sc):0)===3){
            var sv=getNodeValue?getNodeValue(sc):'';
            if(typeof sv==='string') callArrPush(stParts,sv);
          }
          sc=getNextSibling?getNextSibling(sc):null;
        }
        var cleanCss=sanitizeSvgStyleText(callArrJoin(stParts,''));
        if(cleanCss) callArrPush(parts,'<style>'+escapeHtml(cleanCss,false)+'</style>');
        return;
      }

      var resolvedUseHref='';
      if(tag==='use'){
        if(useTotal>=32) return;
        var useIds=validateUseAttrs(node);
        if(!useIds) return;
        for(var ui=0;ui<useIds.length;ui+=1){
          var vis=objCreate(null);
          if(!countUseGraph(useIds[ui],1,vis)) return;
        }
        resolvedUseHref='#'+useIds[0];
        useTotal+=1;
      }

      var resolvedBitmapHref='';
      if(tag==='image'||tag==='feimage'){
        var ih1=safeAttr(node,'href');
        var ih2=safeAttr(node,'xlink:href');
        var checkedBitmap='';
        if(ih1!==null){
          var tIh1=callStrTrim(ih1);
          if(!tIh1||origRegExpExec(RE_DATA_SVG,tIh1)!==null||origRegExpExec(RE_DATA_IMG_BITMAP,tIh1)===null) return;
          checkedBitmap=tIh1;
        }
        if(ih2!==null){
          var tIh2=callStrTrim(ih2);
          if(!tIh2||origRegExpExec(RE_DATA_SVG,tIh2)!==null||origRegExpExec(RE_DATA_IMG_BITMAP,tIh2)===null) return;
          if(!checkedBitmap) checkedBitmap=tIh2;
        }
        if(!checkedBitmap) return;
        resolvedBitmapHref=checkedBitmap;
      }

      var open='<'+tag;
      if(depth===0&&tag==='svg'&&!safeAttr(node,'xmlns')){
        open+=' xmlns="http://www.w3.org/2000/svg"';
      }
      for(var i=0;i<SVG_SAFE_ATTRS.length;i+=1){
        var an=SVG_SAFE_ATTRS[i];
        if((an==='href'||an==='xlink:href')&&(tag==='use'||tag==='image'||tag==='feimage')) continue;
        var av=safeAttr(node,an);
        if(av===null) continue;
        var val=callStrTrim(av);
        if(an==='href'||an==='xlink:href'){
          if(!isSafeLocalHashRef(val)) continue;
        }
        if(an==='style'){
          val=sanitizeSvgStyleText(val);
          if(!val) continue;
        }
        if(origRegExpExec(RE_DANGEROUS_SCHEME,val)!==null){
          continue;
        }
        if(hasUnsafeExternalUrl(val)) continue;
        open+=' '+an+'="'+escapeHtml(val,true)+'"';
      }
      if(tag==='use'&&resolvedUseHref){
        open+=' href="'+escapeHtml(resolvedUseHref,true)+'"';
      }else if((tag==='image'||tag==='feimage')&&resolvedBitmapHref){
        open+=' href="'+escapeHtml(resolvedBitmapHref,true)+'"';
      }
      open+='>';
      callArrPush(parts,open);
      var ch=getFirstChild?getFirstChild(node):null;
      while(ch&&!aborted){
        emitNode(ch,depth+1);
        ch=getNextSibling?getNextSibling(ch):null;
      }
      callArrPush(parts,'</'+tag+'>');
    }

    emitNode(svgEl,0);
    if(aborted) return null;
    var xml=callArrJoin(parts,'');
    if(!xml||measureUtf8Bytes(xml)>${MAX_SVG_XML_BYTES}) return null;
    return xml;
  }

  function tryRasterizeSvgElement(el,selector){
    var svgEl=findNearestSvgAncestor(el);
    if(!svgEl||!OrigBlob||!OrigImage||!callCreateObjectUrl||!callRevokeObjectUrl||!callCreateElement) return;
    var cleanXml=buildSanitizedSvgXml(svgEl);
    if(!cleanXml) return;
    var r=readRect(svgEl);
    var srcW=numMax(1,numMin(${MAX_SVG_CANVAS_EDGE},numRound(r.width)||240));
    var srcH=numMax(1,numMin(${MAX_SVG_CANVAS_EDGE},numRound(r.height)||160));
    var scale=1;
    var maxEdge=numMax(srcW,srcH);
    if(maxEdge>${MAX_SVG_CROP_LONG_EDGE}) scale=${MAX_SVG_CROP_LONG_EDGE}/maxEdge;
    var dstW=numMax(1,numRound(srcW*scale));
    var dstH=numMax(1,numRound(srcH*scale));
    try{
      var blobOpts=objCreate(null);
      blobOpts.type='image/svg+xml;charset=utf-8';
      var blob=new OrigBlob([cleanXml],blobOpts);
      var objUrl=callCreateObjectUrl(blob);
      var img=new OrigImage();
      img.onload=function(){
        try{
          var cvs=callCreateElement(doc,'canvas');
          cvs.width=dstW;
          cvs.height=dstH;
          var ctx2d=cvs.getContext('2d');
          if(ctx2d){
            ctx2d.drawImage(img,0,0,dstW,dstH);
            var png=cvs.toDataURL('image/png');
            if(typeof png==='string'&&callStrIndexOf(png,'data:image/png;base64,')===0&&png.length<=${MAX_SVG_CROP_DATAURL_BYTES}){
              var payload=objCreate(null);
              payload.selector=selector;
              payload.dataUrl=png;
              postToHost('html-picker:svg-crop',payload);
            }
          }
        }catch(_e){}
        try{callRevokeObjectUrl(objUrl);}catch(_e){}
      };
      img.onerror=function(){
        try{callRevokeObjectUrl(objUrl);}catch(_e){}
      };
      img.src=objUrl;
    }catch(_e){}
  }

  function makeSelectionObj(tagName,selector,label,text,outerHtmlStr,rect,sensitive,computedStyles){
    var o=objCreate(null);
    o.tagName=tagName.length>32?callStrSlice(tagName,0,32):tagName;
    o.selector=sensitive?o.tagName:selector;
    o.label=sensitive?o.tagName:label;
    o.text=text;
    o['outerHTML']=outerHtmlStr;
    o.rect=makeRectObj(rect);
    o.sensitive=!!sensitive;
    o.computedStyles=sensitive?[]:(computedStyles||[]);
    return o;
  }

  function extractSafeElementInfo(el){
    var tagName=getLowerTag(el)||'element';
    var selector=buildCssSelector(el);
    var label=buildElementLabel(el);
    var rect=readRect(el);

    // 1. 目标自身检查 + 深层多层 [contenteditable] 祖先回溯（上限 4096；纯只读块遇 false 置 ceStopped=true，但已激活内层可编辑区不受中间 false 阻断）
    var ceStopped=false;
    var sawActiveCe=isActiveContentEditable(el);
    var selfCe=safeAttr(el,'contenteditable');
    if(selfCe!==null&&callStrToLower(callStrTrim(selfCe))==='false'){
      ceStopped=true;
    }
    if(isSensitiveFormEl(el)){
      return makeSelectionObj(tagName,selector,label,PLACEHOLDER,'<'+tagName+'>'+PLACEHOLDER+'</'+tagName+'>',rect,true,[]);
    }

    var nearestForm=tagName==='form'?el:null;
    var anc=getParentElement?getParentElement(el):null;
    var ancDepth=0;
    while(anc&&ancDepth<4096){
      ancDepth+=1;
      var ancTag=getLowerTag(anc);
      if(!nearestForm&&ancTag==='form') nearestForm=anc;
      if(!ceStopped){
        var ancCe=safeAttr(anc,'contenteditable');
        if(ancCe!==null){
          var ancCeLow=callStrToLower(callStrTrim(ancCe));
          if(ancCeLow==='false'){
            if(!sawActiveCe) ceStopped=true;
          }else if(ancCeLow===''||ancCeLow==='true'||ancCeLow==='plaintext-only'){
            sawActiveCe=true;
            if(isSensitiveFormEl(anc)){
              return makeSelectionObj(tagName,selector,label,PLACEHOLDER,'<'+tagName+'>'+PLACEHOLDER+'</'+tagName+'>',rect,true,[]);
            }
          }
        }
      }
      anc=getParentElement?getParentElement(anc):null;
    }

    var secrets=collectSecretsFromScope(nearestForm||el);

    // 2. 手工受限子树遍历拼装 text 与 outerHTML（maxDepth=3, maxNodes=200，严禁读原生 outerHTML/innerHTML/textContent/innerText）
    var textParts=[];
    var htmlParts=[];
    var visited=0;
    var MAX_DEPTH=3;
    var MAX_NODES=200;

    function visit(node,depth,inSensitiveCe){
      if(!node||visited>=MAX_NODES) return;
      visited+=1;
      var nt=getNodeType?getNodeType(node):0;
      if(nt===3){
        var nv=getNodeValue?getNodeValue(node):'';
        if(typeof nv==='string'&&nv){
          var scrubbedText=scrubValues(nv,secrets);
          callArrPush(textParts,scrubbedText);
          callArrPush(htmlParts,escapeHtml(scrubbedText,false));
        }
        return;
      }
      if(nt!==1) return;
      var t=getLowerTag(node);
      if(!t||origRegExpExec(RE_SKIP_TAG,t)!==null) return;

      var reactivatedInSensitiveCe=!!(inSensitiveCe&&isActiveContentEditable(node));
      if(isSensitiveFormEl(node)||reactivatedInSensitiveCe){
        if(t==='input'||t==='textarea'){
          callArrPush(textParts,PLACEHOLDER);
          callArrPush(htmlParts,'<'+t+'>'+PLACEHOLDER+'</'+t+'>');
          return;
        }
        // 敏感 contenteditable 容器：屏蔽自身及可编辑后代文本，同时保留内部显式 contenteditable="false" 只读子块（但其中重新激活的可编辑后代仍继续脱敏）
        callArrPush(htmlParts,'<'+t+'>');
        var emittedPlaceholder=false;
        function walkSensitiveCe(n,d){
          if(!n||visited>=MAX_NODES) return;
          visited+=1;
          var nnt=getNodeType?getNodeType(n):0;
          if(nnt===3){
            var nnv=getNodeValue?getNodeValue(n):'';
            if(typeof nnv==='string'&&callStrTrim(nnv)){
              if(!emittedPlaceholder){
                emittedPlaceholder=true;
                callArrPush(textParts,PLACEHOLDER);
                callArrPush(htmlParts,PLACEHOLDER);
              }
            }
            return;
          }
          if(nnt!==1) return;
          var ntTag=getLowerTag(n);
          if(!ntTag||origRegExpExec(RE_SKIP_TAG,ntTag)!==null) return;
          if(isExplicitNonEditable(n)&&!isSensitiveFormEl(n)){
            visit(n,d,true);
            return;
          }
          if(d<MAX_DEPTH){
            var sc=getFirstChild?getFirstChild(n):null;
            while(sc&&visited<MAX_NODES){
              walkSensitiveCe(sc,d+1);
              sc=getNextSibling?getNextSibling(sc):null;
            }
          }
        }
        var ceChild=getFirstChild?getFirstChild(node):null;
        while(ceChild&&visited<MAX_NODES){
          walkSensitiveCe(ceChild,depth+1);
          ceChild=getNextSibling?getNextSibling(ceChild):null;
        }
        if(!emittedPlaceholder){
          callArrPush(textParts,PLACEHOLDER);
          callArrPush(htmlParts,PLACEHOLDER);
        }
        callArrPush(htmlParts,'</'+t+'>');
        return;
      }

      var openTag='<'+t;
      for(var i=0;i<SAFE_ATTRS.length;i+=1){
        var an=SAFE_ATTRS[i];
        var av=safeAttr(node,an);
        if(av===null) continue;
        var val=av;
        if(origRegExpExec(RE_DATA_URI,val)!==null&&val.length>128){
          val='[data-uri 已省略]';
        }
        val=scrubValues(val,secrets);
        openTag+=' '+an+'="'+escapeHtml(val,true)+'"';
      }
      openTag+='>';
      callArrPush(htmlParts,openTag);

      if(origRegExpExec(RE_VOID_TAG,t)!==null) return;
      if(depth<MAX_DEPTH){
        var child=getFirstChild?getFirstChild(node):null;
        while(child&&visited<MAX_NODES){
          visit(child,depth+1,inSensitiveCe);
          child=getNextSibling?getNextSibling(child):null;
        }
      }else{
        var leaf=getFirstChild?getFirstChild(node):null;
        var hasElChild=false;
        while(leaf&&visited<MAX_NODES){
          var lnt=getNodeType?getNodeType(leaf):0;
          if(lnt===3){
            visit(leaf,depth+1,inSensitiveCe);
          }else if(lnt===1){
            hasElChild=true;
          }
          leaf=getNextSibling?getNextSibling(leaf):null;
        }
        if(hasElChild) callArrPush(htmlParts,'…');
      }
      callArrPush(htmlParts,'</'+t+'>');
    }

    visit(el,0,false);

    var rawText=collapseWs(callArrJoin(textParts,' '));
    var finalText=scrubValues(rawText,secrets);
    if(finalText.length>300) finalText=callStrSlice(finalText,0,300);

    var rawHtml=callArrJoin(htmlParts,'');
    var finalHtml=scrubValues(rawHtml,secrets);
    if(finalHtml.length>1500) finalHtml=callStrSlice(finalHtml,0,1500);

    return makeSelectionObj(tagName,selector,label,finalText,finalHtml,rect,false,extractComputedStyles17(el));
  }

  // ── 纯事件采集与宿主物理隔离覆盖层坐标回传（子帧零浮层 DOM / 零 Shadow DOM）─────────
  var annotateEnabled=false;
  var hoveredEl=null;
  var lastHoveredEl=null;
  var activeSelector='';
  var badgeSelectors=[];
  var hoverRafId=0;
  var hoverScrollRafId=0;
  var pendingHoverPoint=null;
  var anchorRafId=0;
  var badgeRafId=0;
  var activeListenersBound=false;
  var scrollListenersBound=false;
  var controlPort=null;
  var closed=false;

  function postToHost(type,payload,extraField,extraVal){
    if(closed||!controlPort) return;
    try{
      var env=objCreate(null);
      env.channel=CHANNEL;
      env.nonce=UP_NONCE;
      env.type=type;
      if(payload!==undefined) env.payload=payload;
      if(extraField) env[extraField]=extraVal;
      callPortPost(controlPort,env);
    }catch(_e){}
  }

  function clearHoverReport(reason){
    var hadHover=!!hoveredEl;
    hoveredEl=null;
    if(reason!=='leave') lastHoveredEl=null;
    if(hadHover){
      postToHost('html-picker:hover',null,'reason',reason||'blank');
    }
  }

  function reportHoverFor(el){
    if(!el||!annotateEnabled){clearHoverReport('blank');return;}
    var rect=readRect(el);
    if(rect.width<=0&&rect.height<=0){clearHoverReport('blank');return;}
    var payload=objCreate(null);
    payload.label=buildElementLabel(el);
    payload.tagName=getLowerTag(el);
    payload.selector=buildCssSelector(el);
    payload.width=numRound(rect.width);
    payload.height=numRound(rect.height);
    payload.rect=makeRectObj(rect);
    postToHost('html-picker:hover',payload);
  }

  function reportBadgesRects(){
    if(closed||!controlPort) return;
    var items=[];
    if(badgeSelectors&&badgeSelectors.length>0){
      var cap=numMin(badgeSelectors.length,100);
      for(var i=0;i<cap;i+=1){
        var item=badgeSelectors[i];
        if(!item||typeof item.selector!=='string') continue;
        var target=null;
        try{target=callDocQuerySelector(doc,item.selector);}catch(_e){target=null;}
        if(!target) continue;
        var rect=readRect(target);
        if(rect.width<=0&&rect.height<=0) continue;
        var entry=objCreate(null);
        entry.index=item.index||(i+1);
        entry.selector=item.selector;
        entry.rect=makeRectObj(rect);
        callArrPush(items,entry);
      }
    }
    var payload=objCreate(null);
    payload.items=items;
    postToHost('html-picker:badges-rects',payload);
  }

  function scheduleBadgesReport(){
    if(badgeRafId) return;
    badgeRafId=callRaf(function(){
      badgeRafId=0;
      reportBadgesRects();
    });
  }

  function selectElement(el){
    if(!el||closed) return;
    var info=extractSafeElementInfo(el);
    activeSelector=info.selector;
    syncScrollListeners();
    postToHost('html-picker:selected',info);
    if(!info.sensitive){
      tryRasterizeSvgElement(el,info.selector);
    }
  }

  function onPointerMove(ev){
    if(!isEventTrusted(ev)) return;
    if(!annotateEnabled) return;
    var x=getMouseClientX?getMouseClientX(ev):0;
    var y=getMouseClientY?getMouseClientY(ev):0;
    var ptObj=objCreate(null);
    ptObj.x=x;
    ptObj.y=y;
    pendingHoverPoint=ptObj;
    if(hoverRafId) return;
    hoverRafId=callRaf(function(){
      hoverRafId=0;
      if(!annotateEnabled||!pendingHoverPoint) return;
      var pt=pendingHoverPoint;
      pendingHoverPoint=null;
      var hit=null;
      try{hit=callElementFromPoint(doc,pt.x,pt.y);}catch(_e){hit=null;}
      var docEl=getDocElement?getDocElement(doc):null;
      var bodyEl=getDocBody?getDocBody(doc):null;
      if(!hit||hit===docEl||hit===bodyEl){
        clearHoverReport('blank');
        return;
      }
      if(hit===hoveredEl) return;
      hoveredEl=hit;
      lastHoveredEl=hit;
      reportHoverFor(hit);
    });
  }

  function onPointerLeave(ev){
    if(!isEventTrusted(ev)) return;
    if(!annotateEnabled) return;
    var t=getEventTarget?getEventTarget(ev):null;
    var docEl=getDocElement?getDocElement(doc):null;
    if(t&&t!==doc&&t!==docEl) return;
    clearHoverReport('leave');
  }

  function onClickCapture(ev){
    if(!annotateEnabled) return;
    if(!isEventTrusted(ev)) return;
    callPreventDefault(ev);
    callStopPropagation(ev);
    callStopImmediatePropagation(ev);
    var t=getEventTarget?getEventTarget(ev):null;
    var target=t;
    if(!target||(getNodeType&&getNodeType(target)!==1)){
      var x=getMouseClientX?getMouseClientX(ev):0;
      var y=getMouseClientY?getMouseClientY(ev):0;
      try{target=callElementFromPoint(doc,x,y);}catch(_e){target=null;}
    }
    var docEl=getDocElement?getDocElement(doc):null;
    var bodyEl=getDocBody?getDocBody(doc):null;
    if(target&&target!==docEl&&target!==bodyEl){
      hoveredEl=target;
      lastHoveredEl=target;
      reportHoverFor(target);
      selectElement(target);
    }
  }

  function onAuxClickOrSubmitCapture(ev){
    if(!annotateEnabled) return;
    if(!isEventTrusted(ev)) return;
    callPreventDefault(ev);
    callStopPropagation(ev);
    callStopImmediatePropagation(ev);
  }

  function onKeyDownCapture(ev){
    if(!annotateEnabled) return;
    var k=getKeyKey?getKeyKey(ev):'';
    if(k==='Escape'){
      if(!isEventTrusted(ev)) return;
      callPreventDefault(ev);
      callStopPropagation(ev);
      callStopImmediatePropagation(ev);
      postToHost('html-picker:escape');
    }
  }

  function onScrollOrResize(){
    if(badgeSelectors&&badgeSelectors.length>0) scheduleBadgesReport();
    if(annotateEnabled&&hoveredEl&&!hoverScrollRafId){
      hoverScrollRafId=callRaf(function(){
        hoverScrollRafId=0;
        if(!annotateEnabled||!hoveredEl) return;
        var connected=true;
        try{if(getIsConnected) connected=!!getIsConnected(hoveredEl);}catch(_e){}
        if(connected){
          reportHoverFor(hoveredEl);
        }else{
          clearHoverReport('blank');
        }
      });
    }
    if(!activeSelector) return;
    if(anchorRafId) return;
    anchorRafId=callRaf(function(){
      anchorRafId=0;
      if(!activeSelector) return;
      var target=null;
      try{target=callDocQuerySelector(doc,activeSelector);}catch(_e){target=null;}
      if(!target) return;
      var r=readRect(target);
      var payload=objCreate(null);
      payload.selector=activeSelector;
      payload.rect=makeRectObj(r);
      postToHost('html-picker:anchor-rect',payload);
    });
  }

  function onDomReadyForBadges(){
    if(badgeSelectors&&badgeSelectors.length>0) reportBadgesRects();
  }

  function syncScrollListeners(){
    var need=!!(annotateEnabled||activeSelector||(badgeSelectors&&badgeSelectors.length>0));
    if(need&&!scrollListenersBound){
      scrollListenersBound=true;
      callAddEventListener(window,'scroll',onScrollOrResize,makeListenerOpts(true,true));
      callAddEventListener(window,'resize',onScrollOrResize,makeListenerOpts(false,true));
    }else if(!need&&scrollListenersBound){
      scrollListenersBound=false;
      callRemoveEventListener(window,'scroll',onScrollOrResize,true);
      callRemoveEventListener(window,'resize',onScrollOrResize,false);
      if(anchorRafId){callCancelRaf(anchorRafId);anchorRafId=0;}
      if(badgeRafId){callCancelRaf(badgeRafId);badgeRafId=0;}
      if(hoverScrollRafId){callCancelRaf(hoverScrollRafId);hoverScrollRafId=0;}
    }
  }

  function setAnnotateMode(enabled){
    var next=!!enabled;
    if(next===annotateEnabled) return;
    annotateEnabled=next;
    if(next){
      if(!activeListenersBound){
        activeListenersBound=true;
        callAddEventListener(window,'pointermove',onPointerMove,makeListenerOpts(true,true));
        callAddEventListener(doc,'pointerleave',onPointerLeave,false);
        callAddEventListener(window,'click',onClickCapture,true);
        callAddEventListener(window,'auxclick',onAuxClickOrSubmitCapture,true);
        callAddEventListener(window,'submit',onAuxClickOrSubmitCapture,true);
        callAddEventListener(window,'keydown',onKeyDownCapture,true);
      }
      syncScrollListeners();
    }else{
      if(activeListenersBound){
        activeListenersBound=false;
        callRemoveEventListener(window,'pointermove',onPointerMove,true);
        callRemoveEventListener(doc,'pointerleave',onPointerLeave,false);
        callRemoveEventListener(window,'click',onClickCapture,true);
        callRemoveEventListener(window,'auxclick',onAuxClickOrSubmitCapture,true);
        callRemoveEventListener(window,'submit',onAuxClickOrSubmitCapture,true);
        callRemoveEventListener(window,'keydown',onKeyDownCapture,true);
      }
      if(hoverRafId){callCancelRaf(hoverRafId);hoverRafId=0;}
      if(hoverScrollRafId){callCancelRaf(hoverScrollRafId);hoverScrollRafId=0;}
      pendingHoverPoint=null;
      clearHoverReport('mode-off');
      syncScrollListeners();
    }
  }

  function onHostMessage(ev){
    var msg=getMsgData?getMsgData(ev):null;
    if(!msg||typeof msg!=='object'||msg.channel!==CHANNEL||msg.nonce!==DOWN_NONCE) return;
    var tp=msg.type;
    if(tp==='html-picker:ping'){
      postToHost('html-picker:pong',undefined,'token',typeof msg.token==='string'?msg.token:'');
      return;
    }
    if(tp==='html-picker:set-mode'){
      setAnnotateMode(!!msg.enabled);
      return;
    }
    if(tp==='html-picker:select-hovered'){
      if(!annotateEnabled) return;
      var target=null;
      if(lastHoveredEl){
        var okConn=true;
        try{if(getIsConnected) okConn=!!getIsConnected(lastHoveredEl);}catch(_e){}
        if(okConn) target=lastHoveredEl;
      }
      if(!target&&typeof msg.selector==='string'&&msg.selector){
        try{target=callDocQuerySelector(doc,msg.selector);}catch(_e){target=null;}
      }
      if(target) selectElement(target);
      return;
    }
    if(tp==='html-picker:set-active'){
      activeSelector=typeof msg.selector==='string'?msg.selector:'';
      syncScrollListeners();
      return;
    }
    if(tp==='html-picker:sync-badges'){
      badgeSelectors=isArray(msg.items)?msg.items:[];
      syncScrollListeners();
      reportBadgesRects();
      return;
    }
    if(tp==='html-picker:dispose'){
      closed=true;
      setAnnotateMode(false);
      activeSelector='';
      badgeSelectors=[];
      lastHoveredEl=null;
      syncScrollListeners();
      callRemoveEventListener(doc,'DOMContentLoaded',onDomReadyForBadges,false);
      try{callPortClose(controlPort);}catch(_e){}
      controlPort=null;
    }
  }

  callAddEventListener(doc,'DOMContentLoaded',onDomReadyForBadges,makeListenerOpts(false,true));

  // 建立倒置私有信道并同步发无原型 bind-port，随后自毁脚本节点
  var ch=new OrigMessageChannel();
  controlPort=ch.port2;
  callAddEventListener(controlPort,'message',onHostMessage,false);
  callPortStart(controlPort);
  var bindMsg=objCreate(null);
  bindMsg.channel=CHANNEL;
  bindMsg.nonce=UP_NONCE;
  bindMsg.type='html-picker:bind-port';
  callParentPostMessage(bindMsg,'*',[ch.port1]);

  if(ownScript){
    try{
      var pNode=getParentNode?getParentNode(ownScript):null;
      if(pNode) callRemoveChild(pNode,ownScript);
    }catch(_e){}
  }
}catch(_outer){}
})();</script>`;
}
