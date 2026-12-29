// r339: 本地 .html / .htm 沙箱预览元素标注注入与双向安全桥接（零 React 依赖，裸 node 可直接单测）。
// 绝不放宽 sandbox（严禁 allow-same-origin）：子帧倒置新建 MessageChannel，顶层反柯里化缓存全部
// WebIDL 原语，Closed Shadow DOM 挂 document.documentElement，两阶段 1200ms ping/pong 探活与不可逆熔断。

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
  const redacted = cleaned.replace(/(?:href|src)\s*=\s*"([^"]*)"/gi, (m, val) => {
    if (DATA_URI_RE.test(val) && val.length > MAX_DATA_URI_LEN) {
      return m.replace(val, '[data-uri 已省略]');
    }
    return m;
  });
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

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
    top,
    left,
    width: Math.max(0, width),
    height: Math.max(0, height),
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

  return {
    tagName: tagName || 'element',
    selector,
    label: label || selector,
    text,
    outerHTML,
    rect,
  };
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
  if (byteSizeOfJson(payload) > 1024) return null;
  const label = cleanSingleLine(payload.label || '', MAX_LABEL_LEN);
  const tagName = cleanSingleLine(payload.tagName || '', MAX_TAG_LEN).toLowerCase();
  const width = Number.isFinite(payload.width) && payload.width >= 0 ? Math.round(payload.width) : null;
  const height = Number.isFinite(payload.height) && payload.height >= 0 ? Math.round(payload.height) : null;
  if ((!label && !tagName) || width === null || height === null) return null;
  return { label: label || tagName, tagName, width, height };
}

/**
 * 构造同步前置注入沙箱 iframe 的完整内联 <script> 字符串：
 * - 顶层缓存全部 WebIDL 原语（含 origRegExpExec、origIsTrustedGetter、NodeList.prototype.{length,item}、
 *   Node.prototype.{firstChild,nextSibling}、DOMRectReadOnly.prototype.*、window.{innerWidth,innerHeight}、
 *   Element.prototype.{clientWidth,clientHeight}、零 String.prototype.{split,replace}、零 Math.max、
 *   零 Element.prototype.attributes/NamedNodeMap）；
 * - 同步创建 MessageChannel 并向父窗发送 bind-port，随即自毁自身 <script> 节点；
 * - 响应 ping/pong 探活；Closed Shadow DOM 挂 document.documentElement 呈现高亮框、标签尺寸与 24x24px 主题色圆角 + 钮；
 * - 严禁读取页面原生 outerHTML/innerHTML/textContent/innerText；多层 [contenteditable] 回溯不因 false 提前 break 漏外层 form；
 * - 占位符保护型单遍区间合并 scrubSensitiveValues 在 HTML 实体转义前执行，绝不套娃。
 */
export function buildLocalHtmlPickerScript({ upNonce, downNonce, accentColor = DEFAULT_ACCENT } = {}) {
  const safeChannel = safeInlineJson(LOCAL_HTML_PICKER_CHANNEL);
  const safeUpNonce = safeInlineJson(String(upNonce || ''));
  const safeDownNonce = safeInlineJson(String(downNonce || ''));
  const safeAccent = safeInlineJson(sanitizeAccentColor(accentColor));
  const safePlaceholder = safeInlineJson(SENSITIVE_PLACEHOLDER);

  // 注意：函数体内严禁出现裸 `.split(`、`.replace(`、`.test(`、`Math.max`、`Math.min`、`.outerHTML`、`.innerHTML`、`.innerText`、`.closest(`、`.attributes`。
  return `<script>(function(){
'use strict';
try{
  var CHANNEL=${safeChannel};
  var UP_NONCE=${safeUpNonce};
  var DOWN_NONCE=${safeDownNonce};
  var INIT_ACCENT=${safeAccent};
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
  function setterOf(proto,prop){
    try{
      var d=proto?getOwnPropDesc(proto,prop):null;
      return d&&typeof d.set==='function'?uncurry(d.set):null;
    }catch(_e){return null;}
  }

  var callPortPost=uncurry(MessagePort.prototype.postMessage);
  var callPortStart=uncurry(MessagePort.prototype.start);
  var callPortClose=uncurry(MessagePort.prototype.close);
  var getMsgData=getterOf(MessageEvent.prototype,'data');
  var callParentPostMessage=fnBind.call(window.parent.postMessage,window.parent);

  var callGetComputedStyle=fnBind.call(window.getComputedStyle,window);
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
  var callCreateElement=uncurry(Document.prototype.createElement);
  var callElementFromPoint=uncurry(Document.prototype.elementFromPoint);
  var callDocQuerySelector=uncurry(Document.prototype.querySelector);
  var callDocQuerySelectorAll=uncurry(Document.prototype.querySelectorAll);
  var getDocElement=getterOf(Document.prototype,'documentElement');
  var getDocBody=getterOf(Document.prototype,'body');
  var getCurrentScript=getterOf(Document.prototype,'currentScript');

  var callAttachShadow=uncurry(Element.prototype.attachShadow);
  var callGetAttribute=uncurry(Element.prototype.getAttribute);
  var callSetAttribute=uncurry(Element.prototype.setAttribute);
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

  var getHtmlStyle=getterOf(HTMLElement.prototype,'style');
  var callStyleSetProp=uncurry(CSSStyleDeclaration.prototype.setProperty);

  var callAppendChild=uncurry(Node.prototype.appendChild);
  var callRemoveChild=uncurry(Node.prototype.removeChild);
  var callNodeContains=uncurry(Node.prototype.contains);
  var getNodeType=getterOf(Node.prototype,'nodeType');
  var getNodeValue=getterOf(Node.prototype,'nodeValue');
  var getFirstChild=getterOf(Node.prototype,'firstChild');
  var getNextSibling=getterOf(Node.prototype,'nextSibling');
  var getParentNode=getterOf(Node.prototype,'parentNode');
  var getParentElement=getterOf(Node.prototype,'parentElement');
  var getIsConnected=getterOf(Node.prototype,'isConnected');
  var setNodeTextContent=setterOf(Node.prototype,'textContent');

  var getInputValue=getterOf(HTMLInputElement.prototype,'value');
  var getTextareaValue=getterOf(HTMLTextAreaElement.prototype,'value');

  // 立即同步自毁脚本节点（拿到当前 script 引用后再建连，避免留存 DOM）
  var ownScript=null;
  try{ownScript=getCurrentScript?getCurrentScript(doc):null;}catch(_e){}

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
      return Boolean(d&&d.configurable===false&&d.value===true);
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
    return {
      top:getRectTop?getRectTop(r):0,
      left:getRectLeft?getRectLeft(r):0,
      right:getRectRight?getRectRight(r):0,
      bottom:getRectBottom?getRectBottom(r):0,
      width:getRectWidth?getRectWidth(r):0,
      height:getRectHeight?getRectHeight(r):0
    };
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
    return {w:w>0?w:800,h:h>0?h:600};
  }

  var SAFE_ATTRS=['id','class','role','type','name','href','src','alt','title','aria-label','placeholder','data-testid'];
  var RE_SENSITIVE_META=/pass|passwd|pwd|secret|token|apikey|api_key|api-key|key|auth|cookie|credential|session|密码|口令|密钥|秘钥|令牌|凭证|私钥|鉴权/i;
  var RE_SENSITIVE_AC=/password|cc-|one-time-code/i;
  var RE_DATA_URI=/^\\s*data:/i;
  var RE_SAFE_ACCENT=/^(?:#[0-9A-Fa-f]{3}|#[0-9A-Fa-f]{6}|rgb\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*\\)|rgba\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*(?:0|1|0?\\.\\d+)\\s*\\))$/;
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

  function collectNodeTextLimited(rootEl,maxNodes,maxChars){
    var parts=[];
    var chars=0;
    var visited=0;
    function walk(node){
      if(!node||visited>=maxNodes||chars>=maxChars) return;
      visited+=1;
      var nt=getNodeType?getNodeType(node):0;
      if(nt===3){
        var nv=getNodeValue?getNodeValue(node):'';
        if(typeof nv==='string'&&nv){
          var left=maxChars-chars;
          var piece=nv.length>left?callStrSlice(nv,0,left):nv;
          callArrPush(parts,piece);
          chars+=piece.length;
        }
        return;
      }
      if(nt===1){
        var t=getLowerTag(node);
        if(origRegExpExec(RE_SKIP_TAG,t)!==null) return;
        if(isExplicitNonEditable(node)) return;
        var child=getFirstChild?getFirstChild(node):null;
        while(child&&visited<maxNodes&&chars<maxChars){
          walk(child);
          child=getNextSibling?getNextSibling(child):null;
        }
      }
    }
    var c=getFirstChild?getFirstChild(rootEl):null;
    while(c&&visited<maxNodes&&chars<maxChars){
      walk(c);
      c=getNextSibling?getNextSibling(c):null;
    }
    return callArrJoin(parts,'');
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
          callArrPush(spans,{start:idx,end:idx+sLen});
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
        addVal(collectNodeTextLimited(item,200,1024));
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

  function extractSafeElementInfo(el){
    var tagName=getLowerTag(el)||'element';
    var selector=buildCssSelector(el);
    var label=buildElementLabel(el);
    var rect=readRect(el);

    // 1. 目标自身检查 + 多层 [contenteditable] 祖先回溯（遇 false 仅置 ceStopped=true，绝不提前 break）
    var ceStopped=false;
    var selfCe=safeAttr(el,'contenteditable');
    if(selfCe!==null&&callStrToLower(callStrTrim(selfCe))==='false'){
      ceStopped=true;
    }
    if(isSensitiveFormEl(el)){
      return {
        tagName:tagName,
        selector:selector,
        label:label,
        text:PLACEHOLDER,
        outerHTML:'<'+tagName+'>'+PLACEHOLDER+'</'+tagName+'>',
        rect:{top:rect.top,left:rect.left,width:rect.width,height:rect.height}
      };
    }

    var nearestForm=tagName==='form'?el:null;
    var anc=getParentElement?getParentElement(el):null;
    var ancDepth=0;
    while(anc&&ancDepth<64){
      ancDepth+=1;
      var ancTag=getLowerTag(anc);
      if(!nearestForm&&ancTag==='form') nearestForm=anc;
      if(!ceStopped){
        var ancCe=safeAttr(anc,'contenteditable');
        if(ancCe!==null){
          var ancCeLow=callStrToLower(callStrTrim(ancCe));
          if(ancCeLow==='false'){
            ceStopped=true;
          }else if(ancCeLow===''||ancCeLow==='true'||ancCeLow==='plaintext-only'){
            if(isSensitiveFormEl(anc)){
              return {
                tagName:tagName,
                selector:selector,
                label:label,
                text:PLACEHOLDER,
                outerHTML:'<'+tagName+'>'+PLACEHOLDER+'</'+tagName+'>',
                rect:{top:rect.top,left:rect.left,width:rect.width,height:rect.height}
              };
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

    function visit(node,depth){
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

      if(isSensitiveFormEl(node)){
        if(t==='input'||t==='textarea'){
          callArrPush(textParts,PLACEHOLDER);
          callArrPush(htmlParts,'<'+t+'>'+PLACEHOLDER+'</'+t+'>');
          return;
        }
        // 敏感 contenteditable 容器：屏蔽自身及可编辑后代文本，同时保留内部显式 contenteditable="false" 只读子块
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
            visit(n,d);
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
          visit(child,depth+1);
          child=getNextSibling?getNextSibling(child):null;
        }
      }else{
        var leaf=getFirstChild?getFirstChild(node):null;
        var hasElChild=false;
        while(leaf&&visited<MAX_NODES){
          var lnt=getNodeType?getNodeType(leaf):0;
          if(lnt===3){
            visit(leaf,depth+1);
          }else if(lnt===1){
            hasElChild=true;
          }
          leaf=getNextSibling?getNextSibling(leaf):null;
        }
        if(hasElChild) callArrPush(htmlParts,'…');
      }
      callArrPush(htmlParts,'</'+t+'>');
    }

    visit(el,0);

    var rawText=collapseWs(callArrJoin(textParts,' '));
    var finalText=scrubValues(rawText,secrets);
    if(finalText.length>300) finalText=callStrSlice(finalText,0,300);

    var rawHtml=callArrJoin(htmlParts,'');
    var finalHtml=scrubValues(rawHtml,secrets);
    if(finalHtml.length>1500) finalHtml=callStrSlice(finalHtml,0,1500);

    return {
      tagName:tagName.length>32?callStrSlice(tagName,0,32):tagName,
      selector:selector,
      label:label,
      text:finalText,
      outerHTML:finalHtml,
      rect:{top:rect.top,left:rect.left,width:rect.width,height:rect.height}
    };
  }

  // ── Closed Shadow DOM 浮层 UI ───────────────────────────────────────────────
  var accentColor=INIT_ACCENT;
  var hostEl=null;
  var shadowRoot=null;
  var boxEl=null;
  var tagPillEl=null;
  var plusBtnEl=null;
  var badgesLayerEl=null;

  var annotateEnabled=false;
  var hoveredEl=null;
  var lastHoverRect=null;
  var lastPlusRect=null;
  var activeSelector='';
  var badgeSelectors=[];
  var hoverRafId=0;
  var pendingHoverPoint=null;
  var anchorRafId=0;
  var badgeRafId=0;
  var activeListenersBound=false;
  var scrollListenersBound=false;

  function setCss(el,prop,val){
    try{
      var st=getHtmlStyle?getHtmlStyle(el):null;
      if(st) callStyleSetProp(st,prop,val,'');
    }catch(_e){}
  }

  function ensureOverlay(){
    var root=getDocElement?getDocElement(doc):null;
    if(!root) return false;
    if(hostEl&&getIsConnected&&getIsConnected(hostEl)) return true;

    hostEl=callCreateElement(doc,'div');
    callSetAttribute(hostEl,'data-cgui-html-picker-overlay','1');
    setCss(hostEl,'display','block');
    setCss(hostEl,'position','fixed');
    setCss(hostEl,'top','0');
    setCss(hostEl,'left','0');
    setCss(hostEl,'width','0');
    setCss(hostEl,'height','0');
    setCss(hostEl,'z-index','2147483647');
    setCss(hostEl,'pointer-events','none');
    setCss(hostEl,'overflow','visible');

    var shadowOpts=objCreate(null);
    shadowOpts.mode='open';
    shadowRoot=callAttachShadow(hostEl,shadowOpts);

    badgesLayerEl=callCreateElement(doc,'div');
    callSetAttribute(badgesLayerEl,'class','cg-badges');
    setCss(badgesLayerEl,'position','fixed');
    setCss(badgesLayerEl,'top','0');
    setCss(badgesLayerEl,'left','0');
    setCss(badgesLayerEl,'width','0');
    setCss(badgesLayerEl,'height','0');
    setCss(badgesLayerEl,'pointer-events','none');
    setCss(badgesLayerEl,'z-index','1');
    callAppendChild(shadowRoot,badgesLayerEl);

    boxEl=callCreateElement(doc,'div');
    callSetAttribute(boxEl,'class','cg-box');
    callSetAttribute(boxEl,'data-testid','html-annotate-box');
    setCss(boxEl,'position','fixed');
    setCss(boxEl,'box-sizing','border-box');
    setCss(boxEl,'pointer-events','none');
    setCss(boxEl,'border','2px solid '+accentColor);
    setCss(boxEl,'background','rgba(37,99,235,0.08)');
    setCss(boxEl,'border-radius','4px');
    setCss(boxEl,'display','none');
    setCss(boxEl,'z-index','2');
    callAppendChild(shadowRoot,boxEl);

    tagPillEl=callCreateElement(doc,'div');
    callSetAttribute(tagPillEl,'class','cg-pill');
    callSetAttribute(tagPillEl,'data-testid','html-annotate-label');
    setCss(tagPillEl,'position','fixed');
    setCss(tagPillEl,'pointer-events','none');
    setCss(tagPillEl,'display','none');
    setCss(tagPillEl,'z-index','3');
    setCss(tagPillEl,'padding','2px 6px');
    setCss(tagPillEl,'border-radius','4px');
    setCss(tagPillEl,'background',accentColor);
    setCss(tagPillEl,'color','#ffffff');
    setCss(tagPillEl,'font-family','ui-monospace,SFMono-Regular,Menlo,monospace');
    setCss(tagPillEl,'font-size','11px');
    setCss(tagPillEl,'font-weight','600');
    setCss(tagPillEl,'line-height','1.3');
    setCss(tagPillEl,'white-space','nowrap');
    setCss(tagPillEl,'box-shadow','0 2px 6px rgba(0,0,0,0.25)');
    setCss(tagPillEl,'max-width','260px');
    setCss(tagPillEl,'overflow','hidden');
    setCss(tagPillEl,'text-overflow','ellipsis');
    callAppendChild(shadowRoot,tagPillEl);

    plusBtnEl=callCreateElement(doc,'button');
    callSetAttribute(plusBtnEl,'class','cg-plus');
    callSetAttribute(plusBtnEl,'data-testid','html-annotate-plus');
    callSetAttribute(plusBtnEl,'type','button');
    callSetAttribute(plusBtnEl,'aria-label','添加元素评论');
    if(setNodeTextContent) setNodeTextContent(plusBtnEl,'+');
    setCss(plusBtnEl,'position','fixed');
    setCss(plusBtnEl,'pointer-events','auto');
    setCss(plusBtnEl,'display','none');
    setCss(plusBtnEl,'z-index','4');
    setCss(plusBtnEl,'box-sizing','border-box');
    setCss(plusBtnEl,'width','24px');
    setCss(plusBtnEl,'height','24px');
    setCss(plusBtnEl,'border-radius','6px');
    setCss(plusBtnEl,'border','1.5px solid #ffffff');
    setCss(plusBtnEl,'background',accentColor);
    setCss(plusBtnEl,'color','#ffffff');
    setCss(plusBtnEl,'font-family','system-ui,-apple-system,sans-serif');
    setCss(plusBtnEl,'font-size','16px');
    setCss(plusBtnEl,'font-weight','700');
    setCss(plusBtnEl,'line-height','1');
    setCss(plusBtnEl,'cursor','pointer');
    setCss(plusBtnEl,'align-items','center');
    setCss(plusBtnEl,'justify-content','center');
    setCss(plusBtnEl,'padding','0');
    setCss(plusBtnEl,'margin','0');
    setCss(plusBtnEl,'box-shadow','0 2px 8px rgba(0,0,0,0.28)');
    callAddEventListener(plusBtnEl,'mousedown',function(ev){
      if(!isEventTrusted(ev)) return;
      callPreventDefault(ev);
      callStopPropagation(ev);
      callStopImmediatePropagation(ev);
    },false);
    callAddEventListener(plusBtnEl,'click',function(ev){
      if(!isEventTrusted(ev)) return;
      callPreventDefault(ev);
      callStopPropagation(ev);
      callStopImmediatePropagation(ev);
      if(hoveredEl&&annotateEnabled){
        selectElement(hoveredEl);
      }
    },false);
    callAppendChild(shadowRoot,plusBtnEl);

    callAppendChild(root,hostEl);
    return true;
  }

  function applyTheme(color){
    if(typeof color==='string'&&origRegExpExec(RE_SAFE_ACCENT,callStrTrim(color))!==null){
      accentColor=callStrTrim(color);
    }
    if(boxEl) setCss(boxEl,'border','2px solid '+accentColor);
    if(tagPillEl) setCss(tagPillEl,'background',accentColor);
    if(plusBtnEl) setCss(plusBtnEl,'background',accentColor);
  }

  function hideHoverUi(){
    var hadHover=Boolean(hoveredEl||lastHoverRect);
    hoveredEl=null;
    lastHoverRect=null;
    lastPlusRect=null;
    if(boxEl) setCss(boxEl,'display','none');
    if(tagPillEl) setCss(tagPillEl,'display','none');
    if(plusBtnEl) setCss(plusBtnEl,'display','none');
    if(hadHover) postToHost({type:'html-picker:hover',payload:null});
  }

  function renderHoverFor(el){
    if(!el||!annotateEnabled||!ensureOverlay()){hideHoverUi();return;}
    var rect=readRect(el);
    if(rect.width<=0&&rect.height<=0){hideHoverUi();return;}
    var vp=viewportSize();

    setCss(boxEl,'display','block');
    setCss(boxEl,'top',rect.top+'px');
    setCss(boxEl,'left',rect.left+'px');
    setCss(boxEl,'width',rect.width+'px');
    setCss(boxEl,'height',rect.height+'px');

    var elLabel=buildElementLabel(el);
    var rw=numRound(rect.width);
    var rh=numRound(rect.height);
    var lbl=elLabel+' · '+rw+'×'+rh;
    if(setNodeTextContent) setNodeTextContent(tagPillEl,lbl);
    var pillTop=rect.top-24>=4?rect.top-24:numMin(vp.h-24,rect.bottom+4);
    var pillLeft=numMax(4,numMin(rect.left,vp.w-160));
    setCss(tagPillEl,'display','block');
    setCss(tagPillEl,'top',pillTop+'px');
    setCss(tagPillEl,'left',pillLeft+'px');

    var btnSize=24;
    var plusLeft=rect.right-btnSize+4;
    if(plusLeft+btnSize>vp.w-4) plusLeft=vp.w-btnSize-4;
    if(plusLeft<4) plusLeft=4;
    var plusTop=rect.top-10;
    if(plusTop<4) plusTop=numMax(4,rect.top+2);
    if(plusTop+btnSize>vp.h-4) plusTop=numMax(4,vp.h-btnSize-4);
    setCss(plusBtnEl,'display','inline-flex');
    setCss(plusBtnEl,'top',plusTop+'px');
    setCss(plusBtnEl,'left',plusLeft+'px');

    lastHoverRect={left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom};
    lastPlusRect={left:plusLeft,top:plusTop,right:plusLeft+btnSize,bottom:plusTop+btnSize};
    postToHost({
      type:'html-picker:hover',
      payload:{label:elLabel,tagName:getLowerTag(el),width:rw,height:rh}
    });
  }

  function renderBadges(){
    if(!badgeSelectors||badgeSelectors.length===0){
      if(badgesLayerEl){
        var ch=getFirstChild?getFirstChild(badgesLayerEl):null;
        while(ch){
          var nxt=getNextSibling?getNextSibling(ch):null;
          callRemoveChild(badgesLayerEl,ch);
          ch=nxt;
        }
      }
      return;
    }
    if(!ensureOverlay()||!badgesLayerEl) return;
    var ch2=getFirstChild?getFirstChild(badgesLayerEl):null;
    while(ch2){
      var nxt2=getNextSibling?getNextSibling(ch2):null;
      callRemoveChild(badgesLayerEl,ch2);
      ch2=nxt2;
    }
    var vp=viewportSize();
    for(var i=0;i<badgeSelectors.length;i+=1){
      var item=badgeSelectors[i];
      if(!item||typeof item.selector!=='string') continue;
      var target=null;
      try{target=callDocQuerySelector(doc,item.selector);}catch(_e){target=null;}
      if(!target) continue;
      var rect=readRect(target);
      if(rect.width<=0&&rect.height<=0) continue;
      var b=callCreateElement(doc,'div');
      callSetAttribute(b,'class','cg-badge');
      callSetAttribute(b,'data-testid','html-annotate-badge');
      if(setNodeTextContent) setNodeTextContent(b,'#'+(item.index||(i+1)));
      var top=numMax(2,numMin(vp.h-20,rect.top-8));
      var left=numMax(2,numMin(vp.w-28,rect.left-8));
      setCss(b,'position','fixed');
      setCss(b,'pointer-events','auto');
      setCss(b,'min-width','20px');
      setCss(b,'height','18px');
      setCss(b,'padding','0 5px');
      setCss(b,'border-radius','999px');
      setCss(b,'background',accentColor);
      setCss(b,'color','#ffffff');
      setCss(b,'border','1.5px solid #ffffff');
      setCss(b,'font-family','ui-monospace,SFMono-Regular,Menlo,monospace');
      setCss(b,'font-size','11px');
      setCss(b,'font-weight','700');
      setCss(b,'line-height','16px');
      setCss(b,'text-align','center');
      setCss(b,'box-shadow','0 1px 4px rgba(0,0,0,0.28)');
      setCss(b,'top',top+'px');
      setCss(b,'left',left+'px');
      callAppendChild(badgesLayerEl,b);
    }
  }

  function scheduleBadgesRender(){
    if(badgeRafId) return;
    badgeRafId=callRaf(function(){
      badgeRafId=0;
      renderBadges();
    });
  }

  var controlPort=null;
  var closed=false;

  function postToHost(msg){
    if(closed||!controlPort) return;
    try{
      msg.channel=CHANNEL;
      msg.nonce=UP_NONCE;
      callPortPost(controlPort,msg);
    }catch(_e){}
  }

  function selectElement(el){
    if(!el||closed) return;
    var info=extractSafeElementInfo(el);
    activeSelector=info.selector;
    syncScrollListeners();
    postToHost({type:'html-picker:selected',payload:info});
  }

  function pointInRect(x,y,r,pad){
    if(!r) return false;
    var p=pad||0;
    return x>=r.left-p&&x<=r.right+p&&y>=r.top-p&&y<=r.bottom+p;
  }

  function onPointerMove(ev){
    if(!annotateEnabled) return;
    var t=getEventTarget?getEventTarget(ev):null;
    if(t&&hostEl&&(t===hostEl||callNodeContains(hostEl,t))) return;
    var x=getMouseClientX?getMouseClientX(ev):0;
    var y=getMouseClientY?getMouseClientY(ev):0;
    if(hoveredEl&&pointInRect(x,y,lastPlusRect,4)) return;
    pendingHoverPoint={x:x,y:y};
    if(hoverRafId) return;
    hoverRafId=callRaf(function(){
      hoverRafId=0;
      if(!annotateEnabled||!pendingHoverPoint) return;
      var pt=pendingHoverPoint;
      pendingHoverPoint=null;
      if(hoveredEl&&pointInRect(pt.x,pt.y,lastPlusRect,4)) return;
      var hit=null;
      try{hit=callElementFromPoint(doc,pt.x,pt.y);}catch(_e){hit=null;}
      var docEl=getDocElement?getDocElement(doc):null;
      var bodyEl=getDocBody?getDocBody(doc):null;
      if(hit&&hostEl&&(hit===hostEl||callNodeContains(hostEl,hit))) return;
      if(!hit||hit===docEl||hit===bodyEl){
        if(hoveredEl&&lastHoverRect&&lastPlusRect){
          var env={
            left:numMin(lastHoverRect.left,lastPlusRect.left),
            top:numMin(lastHoverRect.top,lastPlusRect.top),
            right:numMax(lastHoverRect.right,lastPlusRect.right),
            bottom:numMax(lastHoverRect.bottom,lastPlusRect.bottom)
          };
          if(pointInRect(pt.x,pt.y,env,6)) return;
        }
        hideHoverUi();
        return;
      }
      if(hit===hoveredEl) return;
      hoveredEl=hit;
      renderHoverFor(hit);
    });
  }

  function onPointerLeave(ev){
    if(!annotateEnabled) return;
    var t=getEventTarget?getEventTarget(ev):null;
    var docEl=getDocElement?getDocElement(doc):null;
    if(t&&t!==doc&&t!==docEl) return;
    hideHoverUi();
  }

  function onClickCapture(ev){
    if(!annotateEnabled) return;
    var t=getEventTarget?getEventTarget(ev):null;
    if(t&&hostEl&&(t===hostEl||callNodeContains(hostEl,t))) return;
    if(!isEventTrusted(ev)) return;
    callPreventDefault(ev);
    callStopPropagation(ev);
    callStopImmediatePropagation(ev);
    var target=t;
    if(!target||(getNodeType&&getNodeType(target)!==1)){
      var x=getMouseClientX?getMouseClientX(ev):0;
      var y=getMouseClientY?getMouseClientY(ev):0;
      try{target=callElementFromPoint(doc,x,y);}catch(_e){target=null;}
    }
    var docEl=getDocElement?getDocElement(doc):null;
    var bodyEl=getDocBody?getDocBody(doc):null;
    if(target&&target!==hostEl&&target!==docEl&&target!==bodyEl){
      hoveredEl=target;
      renderHoverFor(target);
      selectElement(target);
    }
  }

  function onAuxClickOrSubmitCapture(ev){
    if(!annotateEnabled) return;
    var t=getEventTarget?getEventTarget(ev):null;
    if(t&&hostEl&&(t===hostEl||callNodeContains(hostEl,t))) return;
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
      postToHost({type:'html-picker:escape'});
    }
  }

  function onScrollOrResize(){
    if(badgeSelectors&&badgeSelectors.length>0) scheduleBadgesRender();
    if(!activeSelector) return;
    if(anchorRafId) return;
    anchorRafId=callRaf(function(){
      anchorRafId=0;
      if(!activeSelector) return;
      var target=null;
      try{target=callDocQuerySelector(doc,activeSelector);}catch(_e){target=null;}
      if(!target) return;
      var r=readRect(target);
      postToHost({
        type:'html-picker:anchor-rect',
        payload:{selector:activeSelector,rect:{top:r.top,left:r.left,width:r.width,height:r.height}}
      });
    });
  }

  function syncScrollListeners(){
    var need=Boolean(activeSelector||(badgeSelectors&&badgeSelectors.length>0));
    if(need&&!scrollListenersBound){
      scrollListenersBound=true;
      callAddEventListener(window,'scroll',onScrollOrResize,{capture:true,passive:true});
      callAddEventListener(window,'resize',onScrollOrResize,{passive:true});
    }else if(!need&&scrollListenersBound){
      scrollListenersBound=false;
      callRemoveEventListener(window,'scroll',onScrollOrResize,true);
      callRemoveEventListener(window,'resize',onScrollOrResize,false);
      if(anchorRafId){callCancelRaf(anchorRafId);anchorRafId=0;}
      if(badgeRafId){callCancelRaf(badgeRafId);badgeRafId=0;}
    }
  }

  function setAnnotateMode(enabled){
    var next=Boolean(enabled);
    if(next===annotateEnabled) return;
    annotateEnabled=next;
    if(next){
      ensureOverlay();
      if(!activeListenersBound){
        activeListenersBound=true;
        callAddEventListener(window,'pointermove',onPointerMove,{capture:true,passive:true});
        callAddEventListener(doc,'pointerleave',onPointerLeave,false);
        callAddEventListener(window,'click',onClickCapture,true);
        callAddEventListener(window,'auxclick',onAuxClickOrSubmitCapture,true);
        callAddEventListener(window,'submit',onAuxClickOrSubmitCapture,true);
        callAddEventListener(window,'keydown',onKeyDownCapture,true);
      }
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
      pendingHoverPoint=null;
      hideHoverUi();
    }
  }

  function onHostMessage(ev){
    var msg=getMsgData?getMsgData(ev):null;
    if(!msg||typeof msg!=='object'||msg.channel!==CHANNEL||msg.nonce!==DOWN_NONCE) return;
    var tp=msg.type;
    if(tp==='html-picker:ping'){
      postToHost({type:'html-picker:pong',token:typeof msg.token==='string'?msg.token:''});
      return;
    }
    if(tp==='html-picker:set-mode'){
      setAnnotateMode(Boolean(msg.enabled));
      return;
    }
    if(tp==='html-picker:set-theme'){
      applyTheme(msg.accentColor);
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
      renderBadges();
      return;
    }
    if(tp==='html-picker:dispose'){
      closed=true;
      setAnnotateMode(false);
      activeSelector='';
      badgeSelectors=[];
      syncScrollListeners();
      try{callPortClose(controlPort);}catch(_e){}
      controlPort=null;
    }
  }

  // 建立倒置私有信道并同步发 bind-port，随后自毁脚本节点
  var ch=new OrigMessageChannel();
  controlPort=ch.port2;
  callAddEventListener(controlPort,'message',onHostMessage,false);
  callPortStart(controlPort);
  callParentPostMessage({channel:CHANNEL,nonce:UP_NONCE,type:'html-picker:bind-port'},'*',[ch.port1]);

  if(ownScript){
    try{
      var pNode=getParentNode?getParentNode(ownScript):null;
      if(pNode) callRemoveChild(pNode,ownScript);
    }catch(_e){}
  }
}catch(_outer){}
})();</script>`;
}
