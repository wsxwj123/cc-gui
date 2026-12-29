// r331: 独立回环隔离源只读预览代理服务
// 特性：
// - 串行生命周期状态机（stopped | starting | running | stopping）+ lifecycleGen 防并发竞态；
// - 跨主机物理隔离：parent=127.0.0.1 时优先 [::1]，无 IPv6 时回落全地址族去重原子绑定 localhost；
//   parent=localhost/::1 时恒定绑定 127.0.0.1；无法异主机隔离时 fail-closed 返 503 PREVIEW_ISOLATION_UNAVAILABLE；
// - 先绑新监听（显式避让受保护端口与 oldProxyPort）成功后再原子切换并关闭旧监听与在途流；
// - 目标 localhost 实时 DNS 全回环校验，转发按已验回环 IP 列表直连且首址 ECONNREFUSED 自动试下址；
// - 仅只读 GET/HEAD、禁 WS 升级、拦截 HMR 探活、出站头净化与同源 Origin/Referer 改写、3xx 跨源重定向拦截；
// - HTML5 词法级单次脚本注入（5 MiB 压缩/解压双限 + 字符集嗅探 + W3C 多策略 CSP 改写 + 头重算）与 50 MiB 直通硬限；
// - 选区脚本单次消费令牌（64 条 FIFO / 15s TTL，HEAD 405 与非 script 403 不消费）；
// - 30 分钟空闲自动释放（仅过全门禁且非 HMR 的有效转发续期，.unref()）；
// - 双口令（pickerNonce 上行专用 / controlNonce 下行握手专用）+ 捕获吞噬单次握手切入 MessageChannel 私有端口。

import http from 'node:http';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  MAX_HTML_INJECT_BYTES,
  MAX_PASSTHROUGH_BYTES,
  PREVIEW_CHANNEL,
  buildProtectedPortSet,
  injectScriptIntoHtml,
  isHmrProbeRequest,
  isLoopbackIpAddress,
  parseHtmlContentType,
  parseInjectableContentEncoding,
  rewriteCspHeaders,
  rewriteRedirectLocation,
  sniffUtf8CompatibleHtmlBytes,
} from '../utils/web-preview-guard.js';
import { isActiveLocalFilePreviewOrigin } from './local-file-preview.js';

const SCRIPT_ENDPOINT_PATH = '/__cgui_picker_bridge.js';
const SCRIPT_TOKEN_TTL_MS = 15_000;
const SCRIPT_TOKEN_MAX_ENTRIES = 64;
const IDLE_TIMEOUT_MS = 30 * 60_000;
const UPSTREAM_HEADERS_TIMEOUT_MS = 10_000;
const UPSTREAM_TOTAL_TIMEOUT_MS = 30_000;
const MAX_BIND_ATTEMPTS = 8;

const STRIP_OUTBOUND_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-cgui-grant-token',
  'sec-fetch-site',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'forwarded',
  'cf-ray',
  'cf-connecting-ip',
  'cf-visitor',
  'cf-ipcountry',
  'origin',
  'referer',
  'accept-encoding',
]);

const STRIP_INBOUND_HEADERS = new Set([
  'set-cookie',
  'x-frame-options',
  'strict-transport-security',
  'content-security-policy',
  'content-security-policy-report-only',
  'clear-site-data',
  'refresh',
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
]);

let state = 'stopped'; // 'stopped' | 'starting' | 'running' | 'stopping'
let lifecycleGen = 0;
let activeSession = null;
let opChain = Promise.resolve();

function serializeOp(fn) {
  const next = opChain.then(fn, fn);
  opChain = next.catch(() => {});
  return next;
}

function randomHex64() {
  return crypto.randomBytes(32).toString('hex');
}

function escapeHtmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getRawCspHeaders(upRes) {
  const raw = upRes.rawHeaders;
  if (Array.isArray(raw) && raw.length >= 2) {
    const out = [];
    for (let i = 0; i < raw.length; i += 2) {
      if (String(raw[i] || '').toLowerCase() === 'content-security-policy') {
        out.push(String(raw[i + 1] || ''));
      }
    }
    return out;
  }
  const h = upRes.headers?.['content-security-policy'];
  if (!h) return [];
  return Array.isArray(h) ? h : [String(h)];
}

function acceptsHtmlPrefer(acceptHeader) {
  const raw = String(acceptHeader || '').toLowerCase();
  if (!raw) return false;
  return raw.includes('text/html');
}

function sendProxyError(req, res, session, status, code, errorMsg, { allowHtml = false } = {}) {
  if (res.writableEnded || res.destroyed) return;
  const parentOrigin = session?.parentOrigin || 'http://127.0.0.1';
  const baseHeaders = {
    'Content-Security-Policy': `frame-ancestors ${parentOrigin}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  if (req.method === 'HEAD') {
    if (!res.headersSent) {
      res.writeHead(status, {
        ...baseHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      });
    }
    res.end();
    return;
  }

  const dest = String(req.headers?.['sec-fetch-dest'] || '').trim().toLowerCase();
  const wantHtml = allowHtml
    && req.method === 'GET'
    && (dest === 'iframe' || acceptsHtmlPrefer(req.headers?.accept));

  if (wantHtml) {
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>预览请求受阻</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: #f8fafc; color: #0f172a; }
  .box { max-width: 520px; margin: 24px auto; padding: 20px; border: 1px solid #cbd5e1; border-radius: 8px; background: #ffffff; }
  .code { display: inline-block; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; padding: 2px 8px; border-radius: 4px; background: #fee2e2; color: #991b1b; margin-bottom: 10px; }
  h1 { font-size: 16px; margin: 0 0 8px 0; }
  p { font-size: 13px; line-height: 1.6; margin: 0; color: #475569; }
</style>
</head>
<body>
  <div class="box">
    <div class="code">${escapeHtmlText(code)}</div>
    <h1>本地预览无法完成该请求</h1>
    <p>${escapeHtmlText(errorMsg)}</p>
  </div>
</body>
</html>`;
    const buf = Buffer.from(html, 'utf8');
    if (!res.headersSent) {
      res.writeHead(status, {
        ...baseHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(buf.length),
      });
    }
    res.end(buf);
    return;
  }

  const body = JSON.stringify({ ok: false, code, error: errorMsg });
  const buf = Buffer.from(body, 'utf8');
  if (!res.headersSent) {
    res.writeHead(status, {
      ...baseHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(buf.length),
    });
  }
  res.end(buf);
}

function buildFilteredResponseHeaders(upHeaders, {
  stripEncodingAndLength = false,
  stripTransferAndLength = false,
  isNoBodyStatus = false,
  cspHeaders = [],
  forceNoStore = false,
  extraHeaders = null,
} = {}) {
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(upHeaders || {})) {
    if (rawVal === undefined) continue;
    const k = rawKey.toLowerCase();
    if (STRIP_INBOUND_HEADERS.has(k)) continue;
    if (k.startsWith('access-control-allow-')) continue;
    if (stripEncodingAndLength && (k === 'content-encoding' || k === 'transfer-encoding' || k === 'etag' || k === 'content-length')) {
      continue;
    }
    if ((stripTransferAndLength || isNoBodyStatus) && (k === 'transfer-encoding' || k === 'content-length')) {
      continue;
    }
    out[k] = rawVal;
  }
  out['content-security-policy'] = cspHeaders.length === 1 ? cspHeaders[0] : cspHeaders;
  out['x-content-type-options'] = 'nosniff';
  if (forceNoStore) {
    out['cache-control'] = 'no-store';
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      out[k.toLowerCase()] = v;
    }
  }
  return out;
}

function pruneScriptTokens(session, now = Date.now()) {
  for (const [tok, exp] of session.scriptTokens) {
    if (exp <= now) session.scriptTokens.delete(tok);
  }
}

function issueScriptToken(session) {
  const now = Date.now();
  pruneScriptTokens(session, now);
  while (session.scriptTokens.size >= SCRIPT_TOKEN_MAX_ENTRIES) {
    const oldestKey = session.scriptTokens.keys().next().value;
    if (oldestKey === undefined) break;
    session.scriptTokens.delete(oldestKey);
  }
  const token = crypto.randomBytes(24).toString('hex');
  session.scriptTokens.set(token, now + SCRIPT_TOKEN_TTL_MS);
  return token;
}

function consumeScriptToken(session, token) {
  if (!token || typeof token !== 'string') return false;
  const now = Date.now();
  pruneScriptTokens(session, now);
  const exp = session.scriptTokens.get(token);
  if (exp === undefined) return false;
  session.scriptTokens.delete(token);
  return exp > now;
}

/**
 * 构建注入的选区与 1A 评论桥接脚本（私有闭包双口令 + 捕获吞噬握手切入 MessageChannel）。
 * 仅在宿主顶层窗口的直接隔离预览 iframe 中激活，通过 window.parent / window.top 身份比较隔离嵌套子帧，
 * 避免跨源属性读取触发 WebKit/WKWebView C++ 层错误上报。
 */
export function buildPickerBridgeScript(session) {
  const channelLit = JSON.stringify(PREVIEW_CHANNEL);
  const parentOriginLit = JSON.stringify(session.parentOrigin);
  const upNonceLit = JSON.stringify(session.pickerNonce);
  const downNonceLit = JSON.stringify(session.controlNonce);

  return `(function () {
  'use strict';
  try {
    if (window.parent === window || window.parent !== window.top) return;
  } catch (_e) {
    return;
  }

  var PARENT_WIN = window.parent;
  var PARENT_ORIGIN = ${parentOriginLit};
  var CHANNEL = ${channelLit};
  var UP_NONCE = ${upNonceLit};
  var DOWN_NONCE = ${downNonceLit};

  // ── 顶层同步缓存全部原生函数、原型方法与 getter，免疫后续页面原型污染与 toJSON 泄露 ──
  var fnBind = Function.prototype.bind;
  var fnCall = Function.prototype.call;
  var fnApply = Function.prototype.apply;
  var uncurry = fnBind.call(fnBind, fnCall);
  var callFn = uncurry(fnCall);
  var callApply = uncurry(fnApply);

  var objCreate = Object.create;
  var objDefineProp = Object.defineProperty;
  var objKeys = Object.keys;
  var getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var arrayIsArray = Array.isArray;
  var boolCtor = Boolean;
  var strCtor = String;
  var callHasOwn = uncurry(Object.prototype.hasOwnProperty);
  var callStrCharCodeAt = uncurry(String.prototype.charCodeAt);
  var callStrSlice = uncurry(String.prototype.slice);
  var callStrTrim = uncurry(String.prototype.trim);
  var callStrToLowerCase = uncurry(String.prototype.toLowerCase);
  var callStrIndexOf = uncurry(String.prototype.indexOf);
  var callStrReplace = uncurry(String.prototype.replace);
  var callStrSplit = uncurry(String.prototype.split);
  var callArrPush = uncurry(Array.prototype.push);
  var callArrJoin = uncurry(Array.prototype.join);
  var callRegExpTest = uncurry(RegExp.prototype.test);
  var callRegExpExec = uncurry(RegExp.prototype.exec);

  var callWeakMapGet = uncurry(WeakMap.prototype.get);
  var callWeakMapSet = uncurry(WeakMap.prototype.set);

  var callEtAddListener = uncurry(EventTarget.prototype.addEventListener);
  var callEtRemoveListener = uncurry(EventTarget.prototype.removeEventListener);
  var callAttachShadow = uncurry(Element.prototype.attachShadow);
  var callCreateElement = uncurry(Document.prototype.createElement);
  var callGetElementById = typeof Document !== 'undefined' && Document.prototype && typeof Document.prototype.getElementById === 'function'
    ? uncurry(Document.prototype.getElementById)
    : null;
  var callGetAttribute = typeof Element !== 'undefined' && Element.prototype && typeof Element.prototype.getAttribute === 'function'
    ? uncurry(Element.prototype.getAttribute)
    : null;
  var callGetAttributeNames = typeof Element !== 'undefined' && Element.prototype && typeof Element.prototype.getAttributeNames === 'function'
    ? uncurry(Element.prototype.getAttributeNames)
    : null;
  var callAppendChild = uncurry(Node.prototype.appendChild);
  var callRemoveChild = uncurry(Node.prototype.removeChild);
  var OrigBlob = typeof window.Blob === 'function' ? window.Blob : null;
  var OrigURL = window.URL || window.webkitURL || null;
  var OrigImage = typeof window.Image === 'function' ? window.Image : null;
  var callCreateObjectUrl = OrigURL && typeof OrigURL.createObjectURL === 'function'
    ? fnBind.call(OrigURL.createObjectURL, OrigURL)
    : null;
  var callRevokeObjectUrl = OrigURL && typeof OrigURL.revokeObjectURL === 'function'
    ? fnBind.call(OrigURL.revokeObjectURL, OrigURL)
    : null;

  var callStopImmediate = uncurry(Event.prototype.stopImmediatePropagation);
  var callStopProp = uncurry(Event.prototype.stopPropagation);
  var callPreventDefault = uncurry(Event.prototype.preventDefault);
  var origPushState = History.prototype.pushState;
  var origReplaceState = History.prototype.replaceState;

  function cacheProtoGetter(proto, prop) {
    try {
      var d = proto ? getOwnPropDesc(proto, prop) : null;
      return d && callHasOwn(d, 'get') && typeof d.get === 'function' ? uncurry(d.get) : null;
    } catch (_e) {
      return null;
    }
  }

  var callGetProtoIsTrusted = cacheProtoGetter(Event.prototype, 'isTrusted');
  var callGetMsgOrigin = cacheProtoGetter(MessageEvent.prototype, 'origin');
  var callGetMsgSource = cacheProtoGetter(MessageEvent.prototype, 'source');
  var callGetMsgData = cacheProtoGetter(MessageEvent.prototype, 'data');
  var callGetMsgPorts = cacheProtoGetter(MessageEvent.prototype, 'ports');

  var callPortStart = typeof MessagePort !== 'undefined' && MessagePort.prototype && typeof MessagePort.prototype.start === 'function'
    ? uncurry(MessagePort.prototype.start)
    : null;
  var callPortClose = typeof MessagePort !== 'undefined' && MessagePort.prototype && typeof MessagePort.prototype.close === 'function'
    ? uncurry(MessagePort.prototype.close)
    : null;
  var callPortPostMessage = typeof MessagePort !== 'undefined' && MessagePort.prototype && typeof MessagePort.prototype.postMessage === 'function'
    ? uncurry(MessagePort.prototype.postMessage)
    : null;
  var callGetNodeType = cacheProtoGetter(Node.prototype, 'nodeType');
  var callGetNodeValue = cacheProtoGetter(Node.prototype, 'nodeValue');
  var callGetFirstChild = cacheProtoGetter(Node.prototype, 'firstChild');
  var callGetNextSibling = cacheProtoGetter(Node.prototype, 'nextSibling');
  var callGetParentElement = cacheProtoGetter(Node.prototype, 'parentElement');
  var callGetTagName = cacheProtoGetter(Element.prototype, 'tagName');

  var callParentPostMessage = (function () {
    try {
      return fnBind.call(PARENT_WIN.postMessage, PARENT_WIN);
    } catch (_e) {
      return function (msg, origin) {
        PARENT_WIN.postMessage(msg, origin);
      };
    }
  })();

  function isEventTrusted(ev) {
    if (!ev || typeof ev !== 'object') return false;
    try {
      if (callGetProtoIsTrusted) return boolCtor(callGetProtoIsTrusted(ev));
      var ownDesc = getOwnPropDesc(ev, 'isTrusted');
      if (ownDesc && callHasOwn(ownDesc, 'configurable') && ownDesc.configurable === false) {
        if (callHasOwn(ownDesc, 'get') && typeof ownDesc.get === 'function') {
          return boolCtor(callFn(ownDesc.get, ev));
        }
        return callHasOwn(ownDesc, 'value') && ownDesc.value === true;
      }
      return false;
    } catch (_e) {
      return false;
    }
  }

  function makeNullSet(items) {
    var s = objCreate(null);
    for (var i = 0; i < items.length; i += 1) s[items[i]] = 1;
    return s;
  }

  // 立即同步移除自身 <script> 节点
  try {
    var cs = document.currentScript;
    if (cs && cs.parentNode) callRemoveChild(cs.parentNode, cs);
  } catch (_e) {}

  var controlPort = null;
  var handshakeDone = false;
  var pickerEnabled = false;
  var annotations = [];
  var badgeIdMap = new WeakMap();
  var overlayMounted = false;
  var hostEl = null;
  var shadowRoot = null;
  var hoverBoxEl = null;
  var hoverLabelEl = null;
  var plusBtnEl = null;
  var badgesLayerEl = null;

  var currentHoverTarget = null;
  var lockedSelection = null; // { text, rect, element }
  var activeAnchorEl = null;
  var activeAnchorRectFallback = null;
  var pointerDownPt = null;
  var downSelSig = '';
  var kbdSelArmed = false;
  var kbdSelBeforeSig = '';
  var nodeSigIdMap = new WeakMap();
  var nodeSigSeq = 0;
  var suppressNextClick = false;
  var suppressTimer = 0;
  var hoverRaf = 0;
  var pendingHoverPt = null;
  var anchorRaf = 0;
  var lastReportedPath = '';

  var SENSITIVE_ATTR_RE = /password|passwd|pwd|secret|token|apikey|api_key|api-key|auth|credential|cookie|session|密码|口令|密钥|秘钥|令牌|凭证|会话|私钥|鉴权/i;
  var SENSITIVE_AUTO_RE = /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-[a-z0-9-]+)(?:\\s|$)/i;
  var SENSITIVE_MASK = '[已隐藏敏感输入]';
  var DATA_URI_MASK = '[data-uri 已省略]';
  var ATTR_WHITELIST = makeNullSet([
    'id', 'class', 'role', 'type', 'name', 'href', 'src', 'alt',
    'title', 'placeholder', 'data-testid', 'data-slot', 'data-state',
    'disabled', 'readonly', 'checked', 'selected', 'colspan', 'rowspan', 'for',
  ]);
  var SKIP_TAGS = makeNullSet(['script', 'style', 'noscript', 'iframe']);
  var VOID_TAGS = makeNullSet([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);
  var KEYBOARD_NAV_KEYS = makeNullSet([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
  ]);

  // ── 纯 <svg> 深度净化与受控 MessageChannel 局部裁图（与沙箱预览同等安全底线）──
  var SVG_MAX_XML_BYTES = 512 * 1024;
  var SVG_MAX_CANVAS_EDGE = 640;
  var SVG_MAX_CROP_LONG_EDGE = 320;
  var SVG_MAX_CROP_DATAURL_BYTES = 165 * 1024;
  var SVG_ALLOWED_TAGS = makeNullSet([
    'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath',
    'mask', 'pattern', 'symbol', 'use', 'a', 'title', 'desc', 'style', 'image',
    'filter', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix', 'femerge',
    'femergenode', 'feflood', 'fecomposite', 'feimage',
  ]);
  var SVG_SAFE_ATTRS = [
    'id', 'class', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
    'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'fill-opacity', 'fill-rule',
    'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
    'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'transform', 'font-family',
    'font-size', 'font-weight', 'text-anchor', 'dominant-baseline', 'letter-spacing',
    'dx', 'dy', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits',
    'gradientTransform', 'clip-path', 'mask', 'filter', 'preserveAspectRatio',
    'xmlns', 'href', 'xlink:href', 'style', 'stdDeviation', 'in', 'in2', 'result',
    'mode', 'type', 'values', 'operator', 'flood-color', 'flood-opacity',
  ];
  var RE_SVG_URL_OPEN = /url\\s*\\(/i;
  var RE_SVG_UNSAFE_HASH_CHARS = /[\\s'"()\\\\]/;
  var RE_SVG_CSS_IMPORT = /@import\\b/i;
  var RE_SVG_DATA_IMG_BITMAP = /^\\s*data:image\\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+\\/=\\s]+$/i;
  var RE_SVG_DATA_SVG = /data\\s*:\\s*image\\/svg/i;
  var RE_SVG_DANGEROUS_SCHEME = /^\\s*(?:javascript|vbscript|data):/i;

  function readLowerTag(node) {
    try {
      var raw = callGetTagName ? callGetTagName(node) : (node && node.tagName);
      return raw ? callStrToLowerCase(strCtor(raw)) : '';
    } catch (_e) {
      return '';
    }
  }

  function readSafeAttr(node, name) {
    try {
      var val = callGetAttribute ? callGetAttribute(node, name) : (node && node.getAttribute ? node.getAttribute(name) : null);
      return typeof val === 'string' ? val : null;
    } catch (_e) {
      return null;
    }
  }

  function measureSvgUtf8Bytes(str) {
    if (typeof str !== 'string' || !str) return 0;
    var total = 0;
    for (var i = 0; i < str.length; i += 1) {
      var c = callStrCharCodeAt(str, i);
      if (c <= 0x7f) total += 1;
      else if (c <= 0x7ff) total += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        total += 4;
        if (i + 1 < str.length) {
          var n = callStrCharCodeAt(str, i + 1);
          if (n >= 0xdc00 && n <= 0xdfff) i += 1;
        }
      } else {
        total += 3;
      }
    }
    return total;
  }

  function isSafeSvgLocalHashRef(rawVal) {
    if (typeof rawVal !== 'string') return false;
    var t = callStrTrim(rawVal);
    if (t.length < 2 || callStrCharCodeAt(t, 0) !== 35) return false;
    if (callRegExpExec(RE_SVG_UNSAFE_HASH_CHARS, t) !== null) return false;
    return true;
  }

  function hasUnsafeSvgExternalUrl(val) {
    if (typeof val !== 'string' || !val) return false;
    if (callStrIndexOf(val, '\\\\') >= 0) return true;
    if (callRegExpExec(RE_SVG_DATA_SVG, val) !== null) return true;
    var rest = val;
    var guard = 0;
    while (rest) {
      var m = callRegExpExec(RE_SVG_URL_OPEN, rest);
      if (!m) break;
      guard += 1;
      if (guard > 32) return true;
      var afterOpen = callStrSlice(rest, m.index + m[0].length, rest.length);
      var closeIdx = callStrIndexOf(afterOpen, ')');
      if (closeIdx < 0) return true;
      var inner = callStrTrim(callStrSlice(afterOpen, 0, closeIdx));
      if (inner.length >= 2) {
        var c0 = callStrCharCodeAt(inner, 0);
        var cEnd = callStrCharCodeAt(inner, inner.length - 1);
        if ((c0 === 34 && cEnd === 34) || (c0 === 39 && cEnd === 39)) {
          inner = callStrTrim(callStrSlice(inner, 1, inner.length - 1));
        }
      }
      if (!isSafeSvgLocalHashRef(inner)) return true;
      rest = callStrSlice(afterOpen, closeIdx + 1, afterOpen.length);
    }
    return false;
  }

  function sanitizeSvgStyleText(cssText) {
    if (typeof cssText !== 'string' || !cssText) return '';
    if (callStrIndexOf(cssText, '\\\\') >= 0) return '';
    if (callRegExpExec(RE_SVG_CSS_IMPORT, cssText) !== null) return '';
    if (hasUnsafeSvgExternalUrl(cssText)) return '';
    return cssText;
  }

  function findNearestSvgAncestor(el) {
    var cur = el;
    var depth = 0;
    while (cur && depth < 64) {
      if (readLowerTag(cur) === 'svg') return cur;
      try {
        cur = callGetParentElement ? callGetParentElement(cur) : (cur.parentElement || null);
      } catch (_e) {
        cur = null;
      }
      depth += 1;
    }
    return null;
  }

  function buildSanitizedSvgXml(svgEl) {
    if (!svgEl) return null;
    // 1) 前序预扫描原 SVG 子树：真实 UTF-8 字节计数（含全部属性值与文本/注释）+ 仅限本 svg 子树的局部 svgIdMap
    var rawBytes = 0;
    var rawNodes = 0;
    var svgIdMap = objCreate(null);
    var rawStack = [svgEl];
    while (rawStack.length > 0) {
      var rn = rawStack.pop();
      if (!rn) continue;
      rawNodes += 1;
      if (rawNodes > 4000 || rawBytes > SVG_MAX_XML_BYTES) return null;
      var rnt = callGetNodeType ? callGetNodeType(rn) : (rn.nodeType || 0);
      if (rnt === 3 || rnt === 8 || rnt === 7) {
        var rv = callGetNodeValue ? callGetNodeValue(rn) : (rn.nodeValue || '');
        if (typeof rv === 'string') rawBytes += measureSvgUtf8Bytes(rv);
        if (rawBytes > SVG_MAX_XML_BYTES) return null;
      } else if (rnt === 1) {
        rawBytes += 32;
        var nodeId = readSafeAttr(rn, 'id');
        if (nodeId) {
          var trimId = callStrTrim(nodeId);
          if (trimId && !callHasOwn(svgIdMap, trimId)) svgIdMap[trimId] = rn;
        }
        var attrNames = null;
        if (callGetAttributeNames) {
          try { attrNames = callGetAttributeNames(rn); } catch (_e) { attrNames = null; }
        }
        if (attrNames && typeof attrNames.length === 'number') {
          for (var ai = 0; ai < attrNames.length; ai += 1) {
            var aname = attrNames[ai];
            var aval = readSafeAttr(rn, aname);
            if (aval !== null) {
              rawBytes += measureSvgUtf8Bytes(aname) + measureSvgUtf8Bytes(aval) + 4;
              if (rawBytes > SVG_MAX_XML_BYTES) return null;
            }
          }
        } else {
          for (var si = 0; si < SVG_SAFE_ATTRS.length; si += 1) {
            var sname = SVG_SAFE_ATTRS[si];
            var sval = readSafeAttr(rn, sname);
            if (sval !== null) {
              rawBytes += measureSvgUtf8Bytes(sname) + measureSvgUtf8Bytes(sval) + 4;
              if (rawBytes > SVG_MAX_XML_BYTES) return null;
            }
          }
        }
        var kids = [];
        var rc = callGetFirstChild ? callGetFirstChild(rn) : (rn.firstChild || null);
        while (rc) {
          callArrPush(kids, rc);
          rc = callGetNextSibling ? callGetNextSibling(rc) : (rc.nextSibling || null);
        }
        for (var ki = kids.length - 1; ki >= 0; ki -= 1) {
          callArrPush(rawStack, kids[ki]);
        }
      }
    }

    // 2) 白名单安全序列化（剥离 PI/注释/foreignObject/script/6 类 SMIL/外部 image&feImage/非 #id 外链/环与超限 use）
    var parts = [];
    var useTotal = 0;
    var expandedNodes = 0;
    var aborted = false;

    function validateUseAttrs(useNode) {
      var h1 = readSafeAttr(useNode, 'href');
      var h2 = readSafeAttr(useNode, 'xlink:href');
      var ids = [];
      if (h1 !== null) {
        if (!isSafeSvgLocalHashRef(h1)) return null;
        var t1 = callStrTrim(h1);
        callArrPush(ids, callStrSlice(t1, 1, t1.length));
      }
      if (h2 !== null) {
        if (!isSafeSvgLocalHashRef(h2)) return null;
        var t2 = callStrTrim(h2);
        var id2 = callStrSlice(t2, 1, t2.length);
        if (ids.length === 0 || ids[0] !== id2) callArrPush(ids, id2);
      }
      return ids.length > 0 ? ids : null;
    }

    function countUseGraph(targetId, depth, visited) {
      if (depth > 2 || expandedNodes > 2000) return false;
      if (callHasOwn(visited, targetId)) return false;
      var refEl = callHasOwn(svgIdMap, targetId) ? svgIdMap[targetId] : null;
      if (!refEl) return true;
      var nextVis = objCreate(null);
      for (var k in visited) { if (callHasOwn(visited, k)) nextVis[k] = 1; }
      nextVis[targetId] = 1;
      var st = [refEl];
      while (st.length > 0) {
        var cur = st.pop();
        if (!cur) continue;
        expandedNodes += 1;
        if (expandedNodes > 2000) return false;
        var cnt = callGetNodeType ? callGetNodeType(cur) : (cur.nodeType || 0);
        if (cnt !== 1) continue;
        if (readLowerTag(cur) === 'use') {
          var subIds = validateUseAttrs(cur);
          if (!subIds) return false;
          for (var ui = 0; ui < subIds.length; ui += 1) {
            if (!countUseGraph(subIds[ui], depth + 1, nextVis)) return false;
          }
        }
        var ch = callGetFirstChild ? callGetFirstChild(cur) : (cur.firstChild || null);
        while (ch) {
          callArrPush(st, ch);
          ch = callGetNextSibling ? callGetNextSibling(ch) : (ch.nextSibling || null);
        }
      }
      return true;
    }

    function emitNode(node, depth) {
      if (aborted || !node || depth > 24) return;
      expandedNodes += 1;
      if (expandedNodes > 2000) { aborted = true; return; }
      var nt = callGetNodeType ? callGetNodeType(node) : (node.nodeType || 0);
      if (nt === 3) {
        var tv = callGetNodeValue ? callGetNodeValue(node) : (node.nodeValue || '');
        if (typeof tv === 'string' && tv) callArrPush(parts, escapeTextNode(tv));
        return;
      }
      if (nt !== 1) return;
      var tag = readLowerTag(node);
      if (!tag || !callHasOwn(SVG_ALLOWED_TAGS, tag)) return;

      if (tag === 'style') {
        var stParts = [];
        var sc = callGetFirstChild ? callGetFirstChild(node) : (node.firstChild || null);
        while (sc) {
          var snt = callGetNodeType ? callGetNodeType(sc) : (sc.nodeType || 0);
          if (snt === 3) {
            var sv = callGetNodeValue ? callGetNodeValue(sc) : (sc.nodeValue || '');
            if (typeof sv === 'string') callArrPush(stParts, sv);
          }
          sc = callGetNextSibling ? callGetNextSibling(sc) : (sc.nextSibling || null);
        }
        var cleanCss = sanitizeSvgStyleText(callArrJoin(stParts, ''));
        if (cleanCss) callArrPush(parts, '<style>' + escapeTextNode(cleanCss) + '</style>');
        return;
      }

      var resolvedUseHref = '';
      if (tag === 'use') {
        if (useTotal >= 32) return;
        var useIds = validateUseAttrs(node);
        if (!useIds) return;
        for (var ui = 0; ui < useIds.length; ui += 1) {
          var vis = objCreate(null);
          if (!countUseGraph(useIds[ui], 1, vis)) return;
        }
        resolvedUseHref = '#' + useIds[0];
        useTotal += 1;
      }

      var resolvedBitmapHref = '';
      if (tag === 'image' || tag === 'feimage') {
        var ih1 = readSafeAttr(node, 'href');
        var ih2 = readSafeAttr(node, 'xlink:href');
        var checkedBitmap = '';
        if (ih1 !== null) {
          var tIh1 = callStrTrim(ih1);
          if (!tIh1 || callRegExpExec(RE_SVG_DATA_SVG, tIh1) !== null || callRegExpExec(RE_SVG_DATA_IMG_BITMAP, tIh1) === null) return;
          checkedBitmap = tIh1;
        }
        if (ih2 !== null) {
          var tIh2 = callStrTrim(ih2);
          if (!tIh2 || callRegExpExec(RE_SVG_DATA_SVG, tIh2) !== null || callRegExpExec(RE_SVG_DATA_IMG_BITMAP, tIh2) === null) return;
          if (!checkedBitmap) checkedBitmap = tIh2;
        }
        if (!checkedBitmap) return;
        resolvedBitmapHref = checkedBitmap;
      }

      var open = '<' + tag;
      if (depth === 0 && tag === 'svg' && !readSafeAttr(node, 'xmlns')) {
        open += ' xmlns="http://www.w3.org/2000/svg"';
      }
      for (var i = 0; i < SVG_SAFE_ATTRS.length; i += 1) {
        var an = SVG_SAFE_ATTRS[i];
        if ((an === 'href' || an === 'xlink:href') && (tag === 'use' || tag === 'image' || tag === 'feimage')) continue;
        var av = readSafeAttr(node, an);
        if (av === null) continue;
        var val = callStrTrim(av);
        if (an === 'href' || an === 'xlink:href') {
          if (!isSafeSvgLocalHashRef(val)) continue;
        }
        if (an === 'style') {
          val = sanitizeSvgStyleText(val);
          if (!val) continue;
        }
        if (callRegExpExec(RE_SVG_DANGEROUS_SCHEME, val) !== null) {
          continue;
        }
        if (hasUnsafeSvgExternalUrl(val)) continue;
        open += ' ' + an + '="' + escapeAttrVal(val) + '"';
      }
      if (tag === 'use' && resolvedUseHref) {
        open += ' href="' + escapeAttrVal(resolvedUseHref) + '"';
      } else if ((tag === 'image' || tag === 'feimage') && resolvedBitmapHref) {
        open += ' href="' + escapeAttrVal(resolvedBitmapHref) + '"';
      }
      open += '>';
      callArrPush(parts, open);
      var ch = callGetFirstChild ? callGetFirstChild(node) : (node.firstChild || null);
      while (ch && !aborted) {
        emitNode(ch, depth + 1);
        ch = callGetNextSibling ? callGetNextSibling(ch) : (ch.nextSibling || null);
      }
      callArrPush(parts, '</' + tag + '>');
    }

    emitNode(svgEl, 0);
    if (aborted) return null;
    var xml = callArrJoin(parts, '');
    if (!xml || measureSvgUtf8Bytes(xml) > SVG_MAX_XML_BYTES) return null;
    return xml;
  }

  function postSvgCropToControlPort(selector, dataUrl) {
    if (!controlPort || !selector || !dataUrl) return;
    try {
      var msg = objCreate(null);
      msg.channel = CHANNEL;
      msg.type = 'picker:svg-crop';
      msg.selector = selector;
      msg.dataUrl = dataUrl;
      if (callPortPostMessage) callPortPostMessage(controlPort, msg);
      else controlPort.postMessage(msg);
    } catch (_e) {}
  }

  function tryRasterizeSvgElement(el, selector) {
    var svgEl = findNearestSvgAncestor(el);
    if (!svgEl || !controlPort || !OrigBlob || !OrigImage || !callCreateObjectUrl || !callRevokeObjectUrl) return;
    var cleanXml = buildSanitizedSvgXml(svgEl);
    if (!cleanXml) return;
    var r = null;
    try { r = svgEl.getBoundingClientRect(); } catch (_e) { r = null; }
    var rawW = r && typeof r.width === 'number' && r.width > 0 ? Math.round(r.width) : 240;
    var rawH = r && typeof r.height === 'number' && r.height > 0 ? Math.round(r.height) : 160;
    var srcW = Math.max(1, Math.min(SVG_MAX_CANVAS_EDGE, rawW));
    var srcH = Math.max(1, Math.min(SVG_MAX_CANVAS_EDGE, rawH));
    var maxEdge = Math.max(srcW, srcH);
    var scale = maxEdge > SVG_MAX_CROP_LONG_EDGE ? (SVG_MAX_CROP_LONG_EDGE / maxEdge) : 1;
    var dstW = Math.max(1, Math.round(srcW * scale));
    var dstH = Math.max(1, Math.round(srcH * scale));
    try {
      var blobOpts = objCreate(null);
      blobOpts.type = 'image/svg+xml;charset=utf-8';
      var blob = new OrigBlob([cleanXml], blobOpts);
      var objUrl = callCreateObjectUrl(blob);
      var img = new OrigImage();
      img.onload = function () {
        try {
          var cvs = callCreateElement(document, 'canvas');
          cvs.width = dstW;
          cvs.height = dstH;
          var ctx2d = cvs.getContext('2d');
          if (ctx2d) {
            ctx2d.drawImage(img, 0, 0, dstW, dstH);
            var png = cvs.toDataURL('image/png');
            if (typeof png === 'string' && callStrIndexOf(png, 'data:image/png;base64,') === 0 && png.length <= SVG_MAX_CROP_DATAURL_BYTES) {
              postSvgCropToControlPort(selector, png);
            }
          }
        } catch (_e) {}
        try { callRevokeObjectUrl(objUrl); } catch (_e) {}
      };
      img.onerror = function () {
        try { callRevokeObjectUrl(objUrl); } catch (_e) {}
      };
      img.src = objUrl;
    } catch (_e) {}
  }

  function cloneNullProto(val, depth) {
    if (val === null || val === undefined) return val;
    var t = typeof val;
    if (t === 'string' || t === 'number' || t === 'boolean') return val;
    if (t !== 'object' || depth > 6) return null;
    if (arrayIsArray(val)) {
      var arr = [];
      for (var i = 0; i < val.length; i += 1) {
        var desc = objCreate(null);
        desc.value = cloneNullProto(val[i], depth + 1);
        desc.enumerable = true;
        desc.writable = true;
        desc.configurable = true;
        objDefineProp(arr, i, desc);
      }
      return arr;
    }
    var out = objCreate(null);
    var keys = objKeys(val);
    for (var j = 0; j < keys.length; j += 1) {
      var k = keys[j];
      if (k === '__proto__') continue;
      out[k] = cloneNullProto(val[k], depth + 1);
    }
    return out;
  }

  function estimateUtf8StringBytes(str) {
    var total = 2;
    for (var i = 0; i < str.length; i += 1) {
      var code = callStrCharCodeAt(str, i);
      if (code <= 0x7f) total += 1;
      else if (code <= 0x7ff) total += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        total += 4;
        i += 1;
      } else {
        total += 3;
      }
    }
    return total;
  }

  function estimatePayloadBytes(val, depth) {
    if (depth > 8 || val === null || val === undefined) return 4;
    var t = typeof val;
    if (t === 'string') return estimateUtf8StringBytes(val);
    if (t === 'boolean') return val ? 4 : 5;
    if (t === 'number') return 16;
    if (t !== 'object') return 4;
    if (arrayIsArray(val)) {
      var arrTotal = 2;
      for (var i = 0; i < val.length; i += 1) {
        arrTotal += estimatePayloadBytes(val[i], depth + 1) + 1;
        if (arrTotal > 32000) return arrTotal;
      }
      return arrTotal;
    }
    var objTotal = 2;
    var keys = objKeys(val);
    for (var j = 0; j < keys.length; j += 1) {
      var k = keys[j];
      objTotal += estimateUtf8StringBytes(k) + 2 + estimatePayloadBytes(val[k], depth + 1);
      if (objTotal > 32000) return objTotal;
    }
    return objTotal;
  }

  function postUp(payload) {
    try {
      var safePayload = objCreate(null);
      if (payload && typeof payload === 'object') {
        var keys = objKeys(payload);
        for (var i = 0; i < keys.length; i += 1) {
          var k = keys[i];
          if (k === 'channel' || k === 'nonce' || k === '__proto__') continue;
          safePayload[k] = cloneNullProto(payload[k], 0);
        }
      }
      // 仅对业务载荷估算体积 + 固定信封开销，UP_NONCE 绝不传入估算函数
      if (estimatePayloadBytes(safePayload, 0) + 192 > 30000) return;
      safePayload.channel = CHANNEL;
      safePayload.nonce = UP_NONCE;
      callParentPostMessage(safePayload, PARENT_ORIGIN);
    } catch (_e) {}
  }

  function currentFullPath() {
    return (location.pathname || '/') + (location.search || '') + (location.hash || '');
  }

  // ── 捕获阶段单次握手切入 MessageChannel 私有端口 ────────────────────────
  function onHandshakeMessage(e) {
    if (handshakeDone) return;
    if (!isEventTrusted(e)) return;
    var src = callGetMsgSource ? callGetMsgSource(e) : e.source;
    var org = callGetMsgOrigin ? callGetMsgOrigin(e) : e.origin;
    if (src !== PARENT_WIN || org !== PARENT_ORIGIN) return;
    var d = callGetMsgData ? callGetMsgData(e) : e.data;
    if (!d || typeof d !== 'object') return;
    if (!callHasOwn(d, 'channel') || d.channel !== CHANNEL) return;
    if (!callHasOwn(d, 'nonce') || d.nonce !== DOWN_NONCE) return;
    if (!callHasOwn(d, 'type') || d.type !== 'picker:bind-port') return;
    var ports = callGetMsgPorts ? callGetMsgPorts(e) : e.ports;
    if (!ports || !ports[0]) return;
    try { callStopImmediate(e); } catch (_e) {}
    try { callStopProp(e); } catch (_e) {}
    handshakeDone = true;
    try { callEtRemoveListener(window, 'message', onHandshakeMessage, true); } catch (_e) {}
    controlPort = ports[0];
    try {
      callEtAddListener(controlPort, 'message', onControlMessage);
      if (callPortStart) callPortStart(controlPort);
    } catch (_e) {
      if (callPortClose) {
        try { callPortClose(controlPort); } catch (_e2) {}
      }
      controlPort = null;
    }
  }
  callEtAddListener(window, 'message', onHandshakeMessage, true);

  function onControlMessage(e) {
    if (!isEventTrusted(e)) return;
    var d = e ? (callGetMsgData ? callGetMsgData(e) : e.data) : null;
    if (!d || typeof d !== 'object' || !callHasOwn(d, 'channel') || d.channel !== CHANNEL) return;
    var msgType = callHasOwn(d, 'type') ? d.type : '';
    if (msgType === 'picker:set-mode') {
      pickerEnabled = boolCtor(callHasOwn(d, 'enabled') && d.enabled);
      if (!pickerEnabled) {
        clearHoverAndSelection();
      } else {
        ensureOverlay();
      }
      renderAnnotationBadges();
      return;
    }
    if (msgType === 'picker:sync-annotations') {
      annotations = callHasOwn(d, 'items') && arrayIsArray(d.items) ? d.items : [];
      ensureOverlay();
      renderAnnotationBadges();
      return;
    }
    if (msgType === 'picker:clear-active-anchor') {
      activeAnchorEl = null;
      activeAnchorRectFallback = null;
      return;
    }
    if (msgType === 'picker:track-selector') {
      activeAnchorEl = null;
      activeAnchorRectFallback = null;
      if (callHasOwn(d, 'selector') && typeof d.selector === 'string' && d.selector) {
        try {
          activeAnchorEl = document.querySelector(d.selector);
        } catch (_e) {}
      }
      scheduleAnchorUpdate();
    }
  }
  // ── 敏感识别、属性白名单与结构化提取 ──────────────────────────────────────
  function isEditableEl(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = callStrToLowerCase(strCtor(el.tagName || ''));
    if (tag === 'input' || tag === 'textarea') return true;
    if (el.isContentEditable) return true;
    return false;
  }

  function isSensitiveEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (!isEditableEl(el)) return false;
    var tag = callStrToLowerCase(strCtor(el.tagName || ''));
    var type = tag === 'input' ? callStrToLowerCase(strCtor(el.getAttribute('type') || el.type || '')) : '';
    if (type === 'password') return true;
    var ac = strCtor(el.getAttribute('autocomplete') || '');
    if (callRegExpTest(SENSITIVE_AUTO_RE, ac)) return true;
    var meta = callArrJoin([
      el.getAttribute('name') || '',
      el.getAttribute('id') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
    ], ' ');
    return callRegExpTest(SENSITIVE_ATTR_RE, meta);
  }

  function hasSensitiveInside(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isSensitiveEl(el)) return true;
    try {
      var list = el.querySelectorAll('input, textarea, [contenteditable]');
      for (var i = 0; i < list.length; i += 1) {
        if (isSensitiveEl(list[i])) return true;
      }
    } catch (_e) {}
    return false;
  }

  function isInsideSensitiveForm(node) {
    var cur = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
    while (cur && cur.nodeType === 1) {
      if (isSensitiveEl(cur)) return true;
      var t = callStrToLowerCase(strCtor(cur.tagName || ''));
      if (t === 'input' || t === 'textarea') return true;
      if (t === 'form' && hasSensitiveInside(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function escapeAttrVal(s) {
    var out = strCtor(s);
    out = callStrReplace(out, /&/g, '&amp;');
    out = callStrReplace(out, /"/g, '&quot;');
    out = callStrReplace(out, /</g, '&lt;');
    return callStrReplace(out, />/g, '&gt;');
  }

  function escapeTextNode(s) {
    var out = strCtor(s);
    out = callStrReplace(out, /&/g, '&amp;');
    out = callStrReplace(out, /</g, '&lt;');
    return callStrReplace(out, />/g, '&gt;');
  }

  function collectSensitiveValues(el) {
    var vals = [];
    var seen = objCreate(null);
    var root = null;
    try {
      var cur = el && el.nodeType === 1 ? el : (el ? el.parentElement : null);
      while (cur && cur.nodeType === 1) {
        if (callStrToLowerCase(strCtor(cur.tagName || '')) === 'form') { root = cur; break; }
        cur = cur.parentElement;
      }
      if (!root && el && el.nodeType === 1) root = el;
      if (!root || !root.querySelectorAll) return vals;
      var inputs = root.querySelectorAll('input, textarea, [contenteditable]');
      for (var i = 0; i < inputs.length; i += 1) {
        var inp = inputs[i];
        if (!isSensitiveEl(inp)) continue;
        var inpTag = callStrToLowerCase(strCtor(inp.tagName || ''));
        var raw = (inpTag === 'input' || inpTag === 'textarea')
          ? strCtor(inp.value || inp.getAttribute('value') || '')
          : strCtor(inp.textContent || '');
        var trimmed = callStrTrim(raw);
        if (trimmed.length >= 4 && !seen[trimmed]) {
          seen[trimmed] = 1;
          callArrPush(vals, trimmed);
        }
      }
    } catch (_e) {}
    return vals;
  }

  function scrubSensitiveValues(text, secretVals) {
    var out = strCtor(text || '');
    if (!out || !secretVals || !secretVals.length) return out;
    for (var i = 0; i < secretVals.length; i += 1) {
      var sv = secretVals[i];
      if (sv && callStrIndexOf(out, sv) >= 0) {
        out = callArrJoin(callStrSplit(out, sv), SENSITIVE_MASK);
      }
    }
    return out;
  }

  function extractSafeText(el) {
    if (!el || el.nodeType !== 1) return '';
    var tag = callStrToLowerCase(strCtor(el.tagName || ''));
    if (tag === 'input' || tag === 'textarea' || isSensitiveEl(el)) {
      return SENSITIVE_MASK;
    }
    var secretVals = collectSensitiveValues(el);
    var parts = [];
    function walk(node) {
      if (!node || parts.length > 400) return;
      if (node === hostEl) return;
      if (node.nodeType === 3) {
        var t = callStrTrim(callStrReplace(strCtor(node.nodeValue || ''), /\\s+/g, ' '));
        if (t) callArrPush(parts, scrubSensitiveValues(t, secretVals));
        return;
      }
      if (node.nodeType !== 1) return;
      var nt = callStrToLowerCase(strCtor(node.tagName || ''));
      if (SKIP_TAGS[nt]) return;
      if (nt === 'input' || nt === 'textarea' || isSensitiveEl(node)) {
        callArrPush(parts, SENSITIVE_MASK);
        return;
      }
      var kids = node.childNodes;
      for (var i = 0; i < kids.length; i += 1) walk(kids[i]);
    }
    walk(el);
    var joined = scrubSensitiveValues(callStrTrim(callStrReplace(callArrJoin(parts, ' '), /\\s+/g, ' ')), secretVals);
    return callStrSlice(joined, 0, 300);
  }

  function extractSafeOuterHtml(el, depth, secretVals) {
    if (!el || el.nodeType !== 1 || depth > 3) return '';
    if (el === hostEl) return '';
    var secrets = secretVals || (depth === 0 ? collectSensitiveValues(el) : []);
    var tag = callStrToLowerCase(strCtor(el.tagName || ''));
    if (SKIP_TAGS[tag]) return '';

    var attrs = [];
    var attrList = el.attributes || [];
    for (var i = 0; i < attrList.length; i += 1) {
      var a = attrList[i];
      var name = callStrToLowerCase(strCtor(a.name || ''));
      if (!name || callStrIndexOf(name, 'on') === 0 || name === 'value' || name === 'srcdoc') continue;
      if (!(ATTR_WHITELIST[name] || callStrIndexOf(name, 'aria-') === 0)) continue;
      var val = strCtor(a.value || '');
      if (callRegExpTest(/^\\s*data:/i, val) && val.length > 128) val = DATA_URI_MASK;
      else val = scrubSensitiveValues(val, secrets);
      callArrPush(attrs, name + '="' + escapeAttrVal(val) + '"');
    }
    var openTag = '<' + tag + (attrs.length ? ' ' + callArrJoin(attrs, ' ') : '') + '>';
    if (VOID_TAGS[tag]) return openTag;

    if (tag === 'textarea' || isSensitiveEl(el)) {
      return openTag + SENSITIVE_MASK + '</' + tag + '>';
    }

    var innerParts = [];
    var childCount = 0;
    var kids = el.childNodes;
    for (var j = 0; j < kids.length && childCount < 6; j += 1) {
      var child = kids[j];
      if (child === hostEl) continue;
      if (child.nodeType === 3) {
        var txt = callStrTrim(callStrReplace(strCtor(child.nodeValue || ''), /\\s+/g, ' '));
        if (txt) {
          callArrPush(innerParts, escapeTextNode(scrubSensitiveValues(callStrSlice(txt, 0, 120), secrets)));
          childCount += 1;
        }
      } else if (child.nodeType === 1) {
        var ct = callStrToLowerCase(strCtor(child.tagName || ''));
        if (SKIP_TAGS[ct]) continue;
        if (depth < 3) {
          var sub = extractSafeOuterHtml(child, depth + 1, secrets);
          if (sub) {
            callArrPush(innerParts, sub);
            childCount += 1;
          }
        }
      }
    }
    var out = openTag + callArrJoin(innerParts, '') + '</' + tag + '>';
    if (out.length > 1500) {
      out = callStrSlice(out, 0, 1490) + '…</' + tag + '>';
    }
    return out;
  }

  function cssEscapeIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return String(str).replace(/([^A-Za-z0-9_-])/g, '\\\\$1');
  }

  function buildCssSelector(el) {
    if (!el || el.nodeType !== 1) return 'body';
    var id = el.getAttribute('id');
    if (id && id.trim()) {
      try {
        var idSel = '#' + cssEscapeIdent(id.trim());
        if (document.querySelectorAll(idSel).length === 1) {
          return idSel;
        }
      } catch (_e) {}
    }
    var segs = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      var tag = cur.tagName.toLowerCase();
      var cid = cur.getAttribute('id');
      if (cid && cid.trim()) {
        segs.unshift(tag + '#' + cssEscapeIdent(cid.trim()));
        break;
      }
      var dt = cur.getAttribute('data-testid');
      if (dt && dt.trim()) {
        segs.unshift(tag + '[data-testid="' + dt.trim().replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]');
        break;
      }
      var part = tag;
      var parent = cur.parentElement;
      if (parent) {
        var same = 0;
        var idx = 0;
        var siblings = parent.children;
        for (var i = 0; i < siblings.length; i += 1) {
          if (siblings[i].tagName === cur.tagName) {
            same += 1;
            if (siblings[i] === cur) idx = same;
          }
        }
        if (same > 1 && idx > 0) part += ':nth-of-type(' + idx + ')';
      }
      segs.unshift(part);
      cur = parent;
    }
    return segs.join(' > ') || 'body';
  }

  function extractKeyStyles(el) {
    var out = objCreate(null);
    try {
      var cs = window.getComputedStyle(el);
      if (!cs) return out;
      var keys = [
        ['display', 'block'],
        ['position', 'static'],
        ['color', ''],
        ['backgroundColor', 'rgba(0, 0, 0, 0)'],
        ['fontSize', ''],
        ['fontWeight', '400'],
        ['lineHeight', 'normal'],
        ['padding', '0px'],
        ['margin', '0px'],
        ['borderRadius', '0px'],
        ['gap', 'normal'],
      ];
      for (var i = 0; i < keys.length; i += 1) {
        var prop = keys[i][0];
        var defVal = keys[i][1];
        var val = cs[prop];
        if (val && val !== defVal && val !== 'none' && val !== 'transparent') {
          out[prop] = String(val).slice(0, 80);
        }
      }
    } catch (_e) {}
    return out;
  }

  function extractComponentHint(el) {
    try {
      var keys = objKeys(el);
      for (var i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) {
          var fiber = el[k];
          var hops = 0;
          while (fiber && hops < 12) {
            var t = fiber.type;
            if (typeof t === 'function' || (t && typeof t === 'object')) {
              var name = t.displayName || t.name || (t.render && (t.render.displayName || t.render.name));
              if (name && typeof name === 'string') {
                var src = fiber._debugSource;
                if (src && src.fileName) {
                  return name + ' (' + src.fileName + ':' + (src.lineNumber || 1) + ')';
                }
                return name;
              }
            }
            fiber = fiber.return;
            hops += 1;
          }
          break;
        }
      }
      if (el.__vueParentComponent && el.__vueParentComponent.type) {
        var vn = el.__vueParentComponent.type.name || el.__vueParentComponent.type.__name;
        if (vn) return 'Vue<' + vn + '>';
      }
    } catch (_e) {}
    return '';
  }

  function extractComputedStyles17(el) {
    var out = [];
    if (!el || isSensitiveEl(el)) return out;
    try {
      var cs = window.getComputedStyle(el);
      if (!cs) return out;
      var whitelist = [
        'display', 'position', 'width', 'height', 'color', 'background-color',
        'font-family', 'font-size', 'font-weight', 'line-height', 'padding',
        'margin', 'border', 'border-radius', 'opacity', 'fill', 'stroke',
      ];
      for (var i = 0; i < whitelist.length && out.length < 17; i += 1) {
        var prop = whitelist[i];
        var val = String(cs.getPropertyValue(prop) || '').trim();
        if (!val) continue;
        if ((prop === 'margin' || prop === 'padding' || prop === 'border-radius') && val === '0px') continue;
        if (prop === 'opacity' && val === '1') continue;
        if (prop === 'border' && val.indexOf('0px ') === 0) continue;
        callArrPush(out, { prop: prop, value: val.slice(0, 80) });
      }
    } catch (_e) {}
    return out;
  }

  function describeShortLabel(el) {
    if (!el || el.nodeType !== 1) return '';
    var tag = el.tagName.toLowerCase();
    var id = el.getAttribute('id');
    if (id && id.trim()) return tag + '#' + id.trim().slice(0, 40);
    var rawCls = el.getAttribute('class') || '';
    var cls = typeof rawCls === 'string' && rawCls.trim() ? rawCls.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) return tag + '.' + cls.join('.').slice(0, 40);
    return tag;
  }

  function buildElementPayload(el, selectedText) {
    var r = el.getBoundingClientRect();
    var rect = { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    var sens = isSensitiveEl(el) || isInsideSensitiveForm(el);
    var tagName = el.tagName.toLowerCase();
    return {
      tagName: tagName,
      selector: sens ? tagName : buildCssSelector(el),
      label: sens ? tagName : describeShortLabel(el),
      text: extractSafeText(el),
      selectedText: selectedText || '',
      outerHTML: extractSafeOuterHtml(el, 0),
      rect: rect,
      styles: sens ? objCreate(null) : extractKeyStyles(el),
      computedStyles: sens ? [] : extractComputedStyles17(el),
      sensitive: sens,
      componentHint: sens ? '' : extractComponentHint(el),
      pagePath: currentFullPath(),
    };
  }

  function extractSafeSelection() {
    var active = document.activeElement;
    if (active && active.nodeType === 1) {
      var at = callStrToLowerCase(strCtor(active.tagName || ''));
      if (at === 'input' || at === 'textarea' || isSensitiveEl(active)) {
        var ar = active.getBoundingClientRect();
        return {
          text: SENSITIVE_MASK,
          element: active,
          rect: { left: ar.left, top: ar.top, width: ar.width, height: ar.height },
        };
      }
    }
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    var rawText = callStrTrim(strCtor(sel.toString() || ''));
    if (!rawText) return null;

    var ancestor = range.commonAncestorContainer;
    var anchorEl = ancestor && ancestor.nodeType === 1 ? ancestor : (ancestor ? ancestor.parentElement : null);
    if (!anchorEl || anchorEl === hostEl) return null;

    var hitSensitive = isInsideSensitiveForm(anchorEl);
    if (!hitSensitive) {
      try {
        var root = anchorEl.nodeType === 1 ? anchorEl : document.body;
        var candidates = root.querySelectorAll('input, textarea, [contenteditable]');
        for (var i = 0; i < candidates.length; i += 1) {
          var cand = candidates[i];
          if (range.intersectsNode && range.intersectsNode(cand)) {
            hitSensitive = true;
            break;
          }
        }
      } catch (_e) {}
    }

    var safeText = hitSensitive ? SENSITIVE_MASK : callStrSlice(rawText, 0, 300);
    var rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      rect = anchorEl.getBoundingClientRect();
    }
    return {
      text: safeText,
      element: anchorEl,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  }

  // ── 样式隔离浮层（纯 CSSOM 逐属性赋值，免疫页面严格 default-src 'self'/'none' CSP，零 DOM 泄露 annotationId） ──
  function applyStyles(el, map) {
    if (!el || !el.style) return;
    for (var k in map) {
      if (callHasOwn(map, k)) {
        el.style[k] = map[k];
      }
    }
  }

  function ensureOverlay() {
    if (overlayMounted && hostEl && hostEl.isConnected) return;
    if (!document.documentElement) return;
    hostEl = callCreateElement(document, 'div');
    hostEl.setAttribute('data-cgui-preview-overlay', '1');
    applyStyles(hostEl, {
      display: 'block',
      position: 'fixed',
      top: '0',
      left: '0',
      right: '0',
      bottom: '0',
      width: '0',
      height: '0',
      zIndex: '2147483647',
      pointerEvents: 'none',
      margin: '0',
      padding: '0',
      border: '0',
      overflow: 'visible',
    });
    var shadowOpts = objCreate(null);
    shadowOpts.mode = 'open';
    shadowRoot = callAttachShadow(hostEl, shadowOpts);

    hoverBoxEl = callCreateElement(document, 'div');
    hoverBoxEl.className = 'hover-box';
    applyStyles(hoverBoxEl, {
      position: 'fixed',
      display: 'none',
      pointerEvents: 'none',
      boxSizing: 'border-box',
      zIndex: '1',
      border: '2px solid #2563eb',
      backgroundColor: 'rgba(37, 99, 235, 0.10)',
      borderRadius: '3px',
      margin: '0',
      padding: '0',
    });

    hoverLabelEl = callCreateElement(document, 'div');
    hoverLabelEl.className = 'hover-label';
    applyStyles(hoverLabelEl, {
      position: 'fixed',
      display: 'none',
      pointerEvents: 'none',
      zIndex: '2',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", monospace',
      fontSize: '11px',
      fontWeight: '600',
      lineHeight: '1.3',
      backgroundColor: '#1e293b',
      color: '#f8fafc',
      padding: '2px 6px',
      borderRadius: '4px',
      whiteSpace: 'nowrap',
      maxWidth: '240px',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      margin: '0',
      border: '0',
    });

    plusBtnEl = callCreateElement(document, 'button');
    plusBtnEl.type = 'button';
    plusBtnEl.className = 'plus-btn';
    plusBtnEl.setAttribute('aria-label', '+');
    plusBtnEl.textContent = '+';
    applyStyles(plusBtnEl, {
      position: 'fixed',
      display: 'none',
      pointerEvents: 'auto',
      cursor: 'pointer',
      zIndex: '10',
      width: '22px',
      height: '22px',
      borderRadius: '9999px',
      border: '1.5px solid #ffffff',
      backgroundColor: '#2563eb',
      color: '#ffffff',
      fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
      fontSize: '14px',
      fontWeight: '700',
      lineHeight: '1',
      padding: '0',
      margin: '0',
      alignItems: 'center',
      justifyContent: 'center',
      boxShadow: '0 2px 6px rgba(0, 0, 0, 0.22)',
      boxSizing: 'border-box',
    });

    badgesLayerEl = callCreateElement(document, 'div');
    badgesLayerEl.className = 'badges-layer';
    applyStyles(badgesLayerEl, {
      position: 'fixed',
      top: '0',
      left: '0',
      width: '0',
      height: '0',
      pointerEvents: 'none',
      zIndex: '8',
      overflow: 'visible',
    });

    function stopAll(ev) {
      try { callPreventDefault(ev); } catch (_e) {}
      try { callStopProp(ev); } catch (_e) {}
      try { callStopImmediate(ev); } catch (_e) {}
    }

    callEtAddListener(plusBtnEl, 'pointerdown', function (ev) {
      if (!isEventTrusted(ev)) return;
      stopAll(ev);
    }, true);
    callEtAddListener(plusBtnEl, 'mousedown', function (ev) {
      if (!isEventTrusted(ev)) return;
      stopAll(ev);
    }, true);
    callEtAddListener(plusBtnEl, 'click', function (ev) {
      if (!isEventTrusted(ev)) return;
      stopAll(ev);
      if (!pickerEnabled) return;
      if (lockedSelection) {
        var selInfo = lockedSelection;
        activeAnchorEl = selInfo.element;
        activeAnchorRectFallback = selInfo.rect;
        var payload = buildElementPayload(selInfo.element, selInfo.text);
        postUp({
          type: 'picker:selected',
          element: payload,
          anchorRect: selInfo.rect,
          selectionKind: 'text',
        });
        if (!payload.sensitive) {
          tryRasterizeSvgElement(selInfo.element, payload.selector);
        }
        lockedSelection = null;
        return;
      }
      if (currentHoverTarget && currentHoverTarget.isConnected) {
        selectElementNow(currentHoverTarget);
      }
    }, true);

    callAppendChild(shadowRoot, hoverBoxEl);
    callAppendChild(shadowRoot, hoverLabelEl);
    callAppendChild(shadowRoot, plusBtnEl);
    callAppendChild(shadowRoot, badgesLayerEl);
    callAppendChild(document.documentElement, hostEl);
    overlayMounted = true;
  }

  function clearHoverAndSelection() {
    currentHoverTarget = null;
    lockedSelection = null;
    kbdSelArmed = false;
    kbdSelBeforeSig = '';
    if (hoverBoxEl) hoverBoxEl.style.display = 'none';
    if (hoverLabelEl) hoverLabelEl.style.display = 'none';
    if (plusBtnEl) plusBtnEl.style.display = 'none';
    postUp({ type: 'picker:hover', cleared: true, label: '', width: 0, height: 0 });
  }

  function positionPlusAtRect(rect) {
    if (!plusBtnEl || !rect) return;
    var vw = window.innerWidth || 320;
    var vh = window.innerHeight || 240;
    // 优先贴靠被框选元素内侧右上角，避免鼠标移向 + 时穿过上方相邻元素触发悬停漂移
    var rightEdge = typeof rect.right === 'number' ? rect.right : (rect.left + (rect.width || 0));
    var px = Math.max(4, Math.min(vw - 26, Math.max(rect.left + 2, rightEdge - 24)));
    var py = Math.max(4, Math.min(vh - 26, rect.top + 2));
    plusBtnEl.style.left = px + 'px';
    plusBtnEl.style.top = py + 'px';
    plusBtnEl.style.display = 'inline-flex';
  }

  function showHoverForElement(el) {
    ensureOverlay();
    if (!el || el.nodeType !== 1 || el === hostEl || el === document.documentElement || el === document.body) {
      if (!lockedSelection) clearHoverAndSelection();
      return;
    }
    currentHoverTarget = el;
    var r = el.getBoundingClientRect();
    var vw = window.innerWidth || 320;
    hoverBoxEl.style.left = r.left + 'px';
    hoverBoxEl.style.top = r.top + 'px';
    hoverBoxEl.style.width = Math.max(0, r.width) + 'px';
    hoverBoxEl.style.height = Math.max(0, r.height) + 'px';
    hoverBoxEl.style.display = 'block';

    var label = describeShortLabel(el);
    var dimText = label + ' · ' + Math.round(r.width) + '×' + Math.round(r.height);
    hoverLabelEl.textContent = dimText;
    var ly = r.top >= 24 ? r.top - 22 : Math.min((window.innerHeight || 240) - 22, r.bottom + 4);
    var lx = Math.max(4, Math.min(vw - 120, r.left));
    hoverLabelEl.style.left = lx + 'px';
    hoverLabelEl.style.top = Math.max(4, ly) + 'px';
    hoverLabelEl.style.display = 'block';

    if (!lockedSelection) {
      positionPlusAtRect(r);
    }
    postUp({
      type: 'picker:hover',
      cleared: false,
      label: label,
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
  }

  function selectElementNow(el) {
    if (!el || el.nodeType !== 1 || el === hostEl) return;
    activeAnchorEl = el;
    var r = el.getBoundingClientRect();
    var rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    activeAnchorRectFallback = rect;
    var payload = buildElementPayload(el, '');
    postUp({
      type: 'picker:selected',
      element: payload,
      anchorRect: rect,
      selectionKind: 'element',
    });
    if (!payload.sensitive) {
      tryRasterizeSvgElement(el, payload.selector);
    }
  }

  function bindBadgeHandlers(badgeBtn) {
    function stopBadge(ev) {
      try { callPreventDefault(ev); } catch (_e) {}
      try { callStopProp(ev); } catch (_e) {}
      try { callStopImmediate(ev); } catch (_e) {}
    }
    callEtAddListener(badgeBtn, 'pointerdown', function (ev) {
      if (!isEventTrusted(ev)) return;
      stopBadge(ev);
    }, true);
    callEtAddListener(badgeBtn, 'mousedown', function (ev) {
      if (!isEventTrusted(ev)) return;
      stopBadge(ev);
    }, true);
    callEtAddListener(badgeBtn, 'click', function (ev) {
      if (!isEventTrusted(ev)) return;
      stopBadge(ev);
      var meta = callWeakMapGet(badgeIdMap, badgeBtn);
      if (!meta) return;
      activeAnchorEl = meta.el;
      var br = meta.el.getBoundingClientRect();
      var arect = { left: br.left, top: br.top, width: br.width, height: br.height };
      activeAnchorRectFallback = arect;
      postUp({
        type: 'picker:edit-annotation',
        annotationId: meta.id,
        anchorRect: arect,
      });
    }, true);
  }

  function renderAnnotationBadges() {
    if (!overlayMounted || !badgesLayerEl) return;
    while (badgesLayerEl.firstChild) callRemoveChild(badgesLayerEl, badgesLayerEl.firstChild);
    if (!arrayIsArray(annotations) || annotations.length === 0) return;

    var placed = [];
    var vw = window.innerWidth || 320;
    var vh = window.innerHeight || 240;

    function collides(x, y) {
      for (var k = 0; k < placed.length; k += 1) {
        if (Math.abs(placed[k].x - x) < 28 && Math.abs(placed[k].y - y) < 22) return true;
      }
      return false;
    }

    for (var i = 0; i < annotations.length; i += 1) {
      var item = annotations[i];
      if (!item || !item.id || !item.selector) continue;
      var targetEl = null;
      try {
        targetEl = document.querySelector(item.selector);
      } catch (_e) {
        continue;
      }
      if (!targetEl || !targetEl.isConnected) continue;
      var r = targetEl.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;

      var bx = Math.max(4, Math.min(vw - 28, r.left));
      var by = Math.max(4, Math.min(vh - 24, r.top - 10));
      var guard = 0;
      while (collides(bx, by) && guard < 40) {
        bx += 30;
        if (bx > vw - 28) {
          bx = 4;
          by = Math.min(vh - 24, by + 22);
        }
        guard += 1;
      }
      callArrPush(placed, { x: bx, y: by });

      var btn = callCreateElement(document, 'button');
      btn.type = 'button';
      btn.className = 'badge-btn';
      var badgeIdxStr = strCtor(item.index || (i + 1));
      btn.textContent = '#' + badgeIdxStr;
      btn.setAttribute('aria-label', '编辑评论 #' + badgeIdxStr);
      applyStyles(btn, {
        position: 'fixed',
        left: bx + 'px',
        top: by + 'px',
        pointerEvents: 'auto',
        cursor: 'pointer',
        zIndex: '9',
        minWidth: '22px',
        height: '20px',
        padding: '0 5px',
        margin: '0',
        borderRadius: '9999px',
        border: '1.5px solid #ffffff',
        backgroundColor: '#d97706',
        color: '#ffffff',
        fontFamily: '-apple-system, BlinkMacSystemFont, monospace',
        fontSize: '11px',
        fontWeight: '700',
        lineHeight: '17px',
        textAlign: 'center',
        boxShadow: '0 1px 4px rgba(0, 0, 0, 0.25)',
        boxSizing: 'border-box',
      });

      var badgeMeta = objCreate(null);
      badgeMeta.id = item.id;
      badgeMeta.el = targetEl;
      callWeakMapSet(badgeIdMap, btn, badgeMeta);
      bindBadgeHandlers(btn);
      callAppendChild(badgesLayerEl, btn);
    }
  }

  function scheduleAnchorUpdate() {
    if (anchorRaf) return;
    anchorRaf = requestAnimationFrame(function () {
      anchorRaf = 0;
      renderAnnotationBadges();
      if (!activeAnchorEl) return;
      if (!activeAnchorEl.isConnected) {
        postUp({
          type: 'picker:anchor-rect',
          anchorRect: activeAnchorRectFallback || { left: 0, top: 0, width: 0, height: 0 },
          offscreen: true,
        });
        return;
      }
      var r = activeAnchorEl.getBoundingClientRect();
      var vw = window.innerWidth || 320;
      var vh = window.innerHeight || 240;
      var offscreen = r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw;
      postUp({
        type: 'picker:anchor-rect',
        anchorRect: { left: r.left, top: r.top, width: r.width, height: r.height },
        offscreen: offscreen,
      });
    });
  }

  function isOverlayEvent(ev) {
    if (!hostEl) return false;
    if (ev.target === hostEl) return true;
    if (typeof ev.composedPath === 'function') {
      var path = ev.composedPath();
      for (var i = 0; i < path.length; i += 1) {
        if (path[i] === hostEl || path[i] === shadowRoot) return true;
      }
    }
    return false;
  }

  function armSuppressClick() {
    suppressNextClick = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(function () {
      suppressNextClick = false;
      suppressTimer = 0;
    }, 300);
  }

  function getNodeSigId(node) {
    if (!node || typeof node !== 'object') return 0;
    var existing = callWeakMapGet(nodeSigIdMap, node);
    if (existing) return existing;
    nodeSigSeq += 1;
    callWeakMapSet(nodeSigIdMap, node, nodeSigSeq);
    return nodeSigSeq;
  }

  function getSelectionSig() {
    try {
      var active = document.activeElement;
      if (active && active.nodeType === 1) {
        var at = callStrToLowerCase(strCtor(active.tagName || ''));
        if (at === 'input' || at === 'textarea') {
          var s0 = typeof active.selectionStart === 'number' ? active.selectionStart : -1;
          var s1 = typeof active.selectionEnd === 'number' ? active.selectionEnd : -1;
          return 'inp:' + getNodeSigId(active) + ':' + s0 + ':' + s1;
        }
      }
      var sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return 'empty';
      var r = sel.getRangeAt(0);
      return 'dom:' + sel.rangeCount
        + ':' + getNodeSigId(sel.anchorNode) + ':' + (sel.anchorOffset || 0)
        + ':' + getNodeSigId(sel.focusNode) + ':' + (sel.focusOffset || 0)
        + ':' + getNodeSigId(r && r.startContainer) + ':' + (r ? (r.startOffset || 0) : 0)
        + ':' + getNodeSigId(r && r.endContainer) + ':' + (r ? (r.endOffset || 0) : 0)
        + ':' + strCtor(sel.toString() || '');
    } catch (_e) {
      return 'err';
    }
  }

  function handleSelectionCheck(dx, dy, detail) {
    if (!pickerEnabled) return;
    var dist = Math.hypot(dx, dy);
    if (dist < 5 && (detail || 0) < 2) return;
    var curSig = getSelectionSig();
    if (curSig === 'empty' || curSig === downSelSig) return;
    var selInfo = extractSafeSelection();
    if (selInfo && selInfo.text.length > 0) {
      ensureOverlay();
      lockedSelection = selInfo;
      armSuppressClick();
      var r = selInfo.rect;
      positionPlusAtRect({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height });
    }
  }

  function bindDomEvents() {
    callEtAddListener(document, 'pointermove', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (!pickerEnabled || isOverlayEvent(ev) || lockedSelection) return;
      pendingHoverPt = { x: ev.clientX, y: ev.clientY };
      if (!hoverRaf) {
        hoverRaf = requestAnimationFrame(function () {
          hoverRaf = 0;
          if (!pickerEnabled || !pendingHoverPt || lockedSelection) return;
          var el = document.elementFromPoint(pendingHoverPt.x, pendingHoverPt.y);
          if (el && el !== hostEl) showHoverForElement(el);
        });
      }
    }, true);

    callEtAddListener(document, 'pointerdown', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (isOverlayEvent(ev)) return;
      if (suppressTimer) { clearTimeout(suppressTimer); suppressTimer = 0; }
      suppressNextClick = false;
      pointerDownPt = { x: ev.clientX, y: ev.clientY };
      downSelSig = getSelectionSig();
    }, true);

    callEtAddListener(document, 'pointerup', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (!pickerEnabled || isOverlayEvent(ev)) return;
      var dx = pointerDownPt ? ev.clientX - pointerDownPt.x : 0;
      var dy = pointerDownPt ? ev.clientY - pointerDownPt.y : 0;
      pointerDownPt = null;
      handleSelectionCheck(dx, dy, ev.detail || 0);
    }, true);

    callEtAddListener(document, 'mouseup', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (!pickerEnabled || isOverlayEvent(ev)) return;
      if (lockedSelection || (ev.detail || 0) < 2) return;
      handleSelectionCheck(0, 0, ev.detail);
    }, true);

    callEtAddListener(document, 'keyup', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (!kbdSelArmed) return;
      if (!ev.shiftKey && !KEYBOARD_NAV_KEYS[ev.key] && ev.key !== 'Shift') return;
      var beforeSig = kbdSelBeforeSig;
      kbdSelArmed = false;
      kbdSelBeforeSig = '';
      if (!pickerEnabled || isOverlayEvent(ev)) return;
      var curSig = getSelectionSig();
      if (curSig === 'empty' || curSig === beforeSig) return;
      var selInfo = extractSafeSelection();
      if (selInfo && selInfo.text.length > 0) {
        ensureOverlay();
        lockedSelection = selInfo;
        var r = selInfo.rect;
        positionPlusAtRect({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height });
      }
    }, true);

    callEtAddListener(document, 'click', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (isOverlayEvent(ev)) return;
      if (!pickerEnabled) return;
      try { callPreventDefault(ev); } catch (_e) {}
      try { callStopProp(ev); } catch (_e) {}
      try { callStopImmediate(ev); } catch (_e) {}
      if (suppressNextClick) {
        suppressNextClick = false;
        if (suppressTimer) { clearTimeout(suppressTimer); suppressTimer = 0; }
        return;
      }
      if (lockedSelection) {
        lockedSelection = null;
        if (plusBtnEl) plusBtnEl.style.display = 'none';
        return;
      }
      var target = ev.target;
      if (target && target.nodeType === 1 && target !== hostEl) {
        selectElementNow(target);
      }
    }, true);

    callEtAddListener(document, 'keydown', function (ev) {
      if (!isEventTrusted(ev)) return;
      if (ev.key === 'Escape') {
        if (ev.isComposing || ev.keyCode === 229) return;
        kbdSelArmed = false;
        kbdSelBeforeSig = '';
        if (lockedSelection) {
          lockedSelection = null;
          if (plusBtnEl) plusBtnEl.style.display = 'none';
          try { window.getSelection()?.removeAllRanges(); } catch (_e) {}
          return;
        }
        if (pickerEnabled) {
          pickerEnabled = false;
          clearHoverAndSelection();
          postUp({ type: 'picker:cancelled' });
        }
        return;
      }
      if (pickerEnabled && !isOverlayEvent(ev) && ev.shiftKey && KEYBOARD_NAV_KEYS[ev.key]) {
        if (!kbdSelArmed) {
          kbdSelArmed = true;
          kbdSelBeforeSig = getSelectionSig();
        }
      }
    }, true);

    callEtAddListener(window, 'scroll', scheduleAnchorUpdate, true);
    callEtAddListener(window, 'resize', scheduleAnchorUpdate, true);
  }

  // ── SPA History 劫持与路由上报 ────────────────────────────────────────────
  function reportNavigation(kind) {
    var path = currentFullPath();
    if (path === lastReportedPath) return;
    lastReportedPath = path;
    postUp({
      type: 'picker:navigated',
      kind: kind,
      path: path,
      title: document.title || '',
    });
  }

  try {
    history.pushState = function () {
      var ret = callApply(origPushState, this, arguments);
      reportNavigation('push');
      return ret;
    };
    history.replaceState = function () {
      var ret = callApply(origReplaceState, this, arguments);
      reportNavigation('replace');
      return ret;
    };
  } catch (_e) {}

  callEtAddListener(window, 'popstate', function () { reportNavigation('pop'); });
  callEtAddListener(window, 'hashchange', function () { reportNavigation('pop'); });

  function onDomReady() {
    ensureOverlay();
    bindDomEvents();
    lastReportedPath = currentFullPath();
    postUp({
      type: 'picker:ready',
      path: lastReportedPath,
      title: document.title || '',
    });
  }

  if (document.readyState === 'loading') {
    var onceOpts = objCreate(null);
    onceOpts.once = true;
    callEtAddListener(document, 'DOMContentLoaded', onDomReady, onceOpts);
  } else {
    onDomReady();
  }
})();
`;
}

function resetIdleTimer(session) {
  if (!session || session.closed) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    void destroyPreviewSession({ sessionId: session.sessionId });
  }, IDLE_TIMEOUT_MS);
  if (typeof session.idleTimer.unref === 'function') {
    session.idleTimer.unref();
  }
}

async function closeServerList(servers) {
  await Promise.all(servers.map((srv) => new Promise((resolve) => {
    try {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    } catch {}
    try {
      srv.close(() => resolve());
    } catch {
      resolve();
    }
  })));
}

async function teardownSession(session) {
  if (!session || session.closed) return;
  session.closed = true;
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  session.scriptTokens.clear();
  for (const entry of session.inFlight) {
    try { entry.abort(); } catch {}
  }
  session.inFlight.clear();
  await closeServerList(session.servers);
}

function handleProxyRequest(session, req, res) {
  // 0. 活跃态与竞态空指针防护（localhost 双栈绑定完成前 sessionRef.current 可能为空）
  if (!session || session.closed || activeSession !== session) {
    return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '预览会话已失效');
  }

  // 1. 回环套接字门禁
  if (!isLoopbackIpAddress(req.socket?.remoteAddress || '')) {
    return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '预览代理仅限本机回环访问');
  }

  // 2. Host 精确匹配
  const rawHostHeader = String(req.headers?.host || '').trim().toLowerCase();
  if (!rawHostHeader || rawHostHeader !== session.proxyHostHeader.toLowerCase()) {
    return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', 'Host 头与隔离预览代理源不匹配');
  }

  // 2.5 严格 origin-form 路径校验（拒绝对 URL/asterisk-form/锚点/ASCII 控制符）
  const rawReqUrl = req.url;
  if (
    typeof rawReqUrl !== 'string'
    || !rawReqUrl.startsWith('/')
    || rawReqUrl.includes('#')
    || /[\x00-\x1F\x7F]/.test(rawReqUrl)
  ) {
    return sendProxyError(req, res, session, 400, 'PREVIEW_INVALID_INPUT', '请求路径必须为合法的 origin-form');
  }

  const reqUrl = rawReqUrl;
  const qIdx = reqUrl.indexOf('?');
  const pathname = qIdx >= 0 ? reqUrl.slice(0, qIdx) : reqUrl;
  const originHeader = req.headers?.origin;
  const sfsDest = String(req.headers?.['sec-fetch-dest'] || '').trim().toLowerCase();
  const sfsSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();

  // 3. 选区桥接脚本端点（单次消费；HEAD 405 与非 script 403 均不消费令牌）
  if (pathname === SCRIPT_ENDPOINT_PATH) {
    if (originHeader && originHeader !== session.proxyOrigin) {
      return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '跨源读取桥接脚本已拦截');
    }
    if (sfsSite && sfsSite !== 'same-origin') {
      return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '非同源读取桥接脚本已拦截');
    }
    if (req.method !== 'GET') {
      return sendProxyError(req, res, session, 405, 'PREVIEW_METHOD_NOT_ALLOWED', '桥接脚本仅支持 GET 请求');
    }
    if (sfsDest && sfsDest !== 'script') {
      return sendProxyError(req, res, session, 403, 'PREVIEW_SCRIPT_FORBIDDEN', '桥接脚本仅允许作为 script 标签加载');
    }
    let token = '';
    try {
      const u = new URL(reqUrl, session.proxyOrigin);
      token = u.searchParams.get('t') || '';
    } catch {
      token = '';
    }
    if (!consumeScriptToken(session, token)) {
      return sendProxyError(req, res, session, 404, 'PREVIEW_SCRIPT_NOT_FOUND', '桥接脚本令牌不存在、已使用或已过期');
    }
    const jsBuf = Buffer.from(session.bridgeScriptSource, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Security-Policy': `frame-ancestors ${session.parentOrigin}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(jsBuf.length),
    });
    res.end(jsBuf);
    return;
  }

  // 4. 只读方法白名单
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendProxyError(
      req,
      res,
      session,
      405,
      'PREVIEW_METHOD_NOT_ALLOWED',
      `预览代理仅支持只读 GET / HEAD 请求，已拦截 ${req.method}`,
      { allowHtml: true },
    );
  }

  // 5. 跨站与同站跨端口读取防护
  if (originHeader && originHeader !== session.proxyOrigin) {
    return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '禁止跨源读取预览代理资源');
  }
  if (sfsDest !== 'iframe') {
    if (sfsSite && sfsSite !== 'same-origin') {
      return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '禁止非同源子资源读取预览代理');
    }
  } else if (sfsSite && sfsSite !== 'same-origin') {
    // 跨源/同站跨端口 iframe 嵌入须携带匹配父源的 Referer，封堵 referrerpolicy="no-referrer" 蹭读与挤占 scriptToken
    const rawRef = req.headers?.referer;
    if (!rawRef) {
      return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '禁止未携带父源 Referer 的外部页面嵌套预览代理');
    }
    let refOrigin = '';
    try {
      refOrigin = new URL(String(rawRef)).origin;
    } catch {
      refOrigin = '';
    }
    if (refOrigin !== session.parentOrigin) {
      return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '禁止外部页面嵌套预览代理');
    }
  } else if (req.headers?.referer) {
    let refOrigin = '';
    try {
      refOrigin = new URL(String(req.headers.referer)).origin;
    } catch {
      refOrigin = '';
    }
    if (refOrigin !== session.parentOrigin && refOrigin !== session.proxyOrigin) {
      return sendProxyError(req, res, session, 403, 'PREVIEW_ACCESS_FORBIDDEN', '禁止外部页面嵌套预览代理');
    }
  }

  // 6. HMR 探活死循环防护（不续期空闲计时，不转发上游）
  if (isHmrProbeRequest(reqUrl, req.headers?.accept)) {
    return sendProxyError(req, res, session, 503, 'PREVIEW_HMR_DISABLED', '只读预览代理已禁用开发服务器热更新探活');
  }

  // 通过全部安全门禁且非 HMR，续期 30 分钟空闲计时
  resetIdleTimer(session);

  // 7. 构造净化后的出站请求头
  const outboundHeaders = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (STRIP_OUTBOUND_HEADERS.has(lower)) continue;
    outboundHeaders[lower] = v;
  }
  outboundHeaders.host = session.targetHostHeader;
  outboundHeaders['accept-encoding'] = 'identity';
  outboundHeaders.connection = 'close';

  if (originHeader === session.proxyOrigin) {
    outboundHeaders.origin = session.targetOrigin;
  }
  if (req.headers?.referer) {
    try {
      const refUrl = new URL(String(req.headers.referer));
      if (refUrl.origin === session.proxyOrigin) {
        outboundHeaders.referer = `${session.targetOrigin}${refUrl.pathname}${refUrl.search}`;
      }
      // refUrl.origin === session.parentOrigin 或其他来源：一律剥离不透传
    } catch {
      // 畸形 Referer 剥离
    }
  }

  forwardToUpstream(session, req, res, outboundHeaders, sfsDest, 0);
}

function forwardToUpstream(session, req, res, outboundHeaders, sfsDest, ipIndex) {
  const ipEntry = session.targetResolvedIps[ipIndex];
  if (!ipEntry) {
    return sendProxyError(
      req,
      res,
      session,
      502,
      'PREVIEW_UPSTREAM_UNREACHABLE',
      `无法连接到本地开发服务 ${session.targetOrigin}`,
      { allowHtml: true },
    );
  }

  let settled = false;
  let upReq = null;
  let upRes = null;
  let decompressor = null;
  let headersTimer = null;
  let totalTimer = null;

  const flightHandle = {
    abort: () => {
      if (headersTimer) { clearTimeout(headersTimer); headersTimer = null; }
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
      try { if (decompressor) decompressor.destroy(); } catch {}
      try { if (upRes) upRes.destroy(); } catch {}
      try { if (upReq) upReq.destroy(); } catch {}
    },
  };
  session.inFlight.add(flightHandle);

  const cleanup = () => {
    if (headersTimer) { clearTimeout(headersTimer); headersTimer = null; }
    if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
    session.inFlight.delete(flightHandle);
  };

  const finishWithError = (status, code, msg) => {
    if (settled) return;
    settled = true;
    flightHandle.abort();
    cleanup();
    if (!res.headersSent) {
      sendProxyError(req, res, session, status, code, msg, { allowHtml: true });
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  headersTimer = setTimeout(() => {
    finishWithError(504, 'PREVIEW_UPSTREAM_TIMEOUT', '上游本地开发服务响应头超时（10 秒）');
  }, UPSTREAM_HEADERS_TIMEOUT_MS);
  if (typeof headersTimer.unref === 'function') headersTimer.unref();

  totalTimer = setTimeout(() => {
    finishWithError(504, 'PREVIEW_UPSTREAM_TIMEOUT', '上游本地开发服务传输超时（30 秒）');
  }, UPSTREAM_TOTAL_TIMEOUT_MS);
  if (typeof totalTimer.unref === 'function') totalTimer.unref();

  res.on('close', () => {
    if (!res.writableEnded && !settled) {
      settled = true;
      flightHandle.abort();
      cleanup();
    }
  });

  try {
    upReq = http.request({
      host: ipEntry.address,
      family: ipEntry.family,
      port: session.targetPort,
      method: req.method,
      path: req.url || '/',
      headers: outboundHeaders,
    });
  } catch {
    return finishWithError(502, 'PREVIEW_UPSTREAM_UNREACHABLE', `无法连接到本地开发服务 ${session.targetOrigin}`);
  }

  upReq.on('error', (err) => {
    if (settled) return;
    // 首址 ECONNREFUSED 且未写头 -> 顺序回退下一个已验回环 IP
    if (
      err
      && err.code === 'ECONNREFUSED'
      && !res.headersSent
      && ipIndex + 1 < session.targetResolvedIps.length
    ) {
      settled = true;
      flightHandle.abort();
      cleanup();
      forwardToUpstream(session, req, res, outboundHeaders, sfsDest, ipIndex + 1);
      return;
    }
    finishWithError(502, 'PREVIEW_UPSTREAM_UNREACHABLE', `无法连接到本地开发服务 ${session.targetOrigin}`);
  });

  upReq.on('response', (incoming) => {
    upRes = incoming;
    if (headersTimer) { clearTimeout(headersTimer); headersTimer = null; }
    if (settled) {
      try { incoming.destroy(); } catch {}
      return;
    }

    const statusCode = incoming.statusCode || 502;
    const rawCsp = getRawCspHeaders(incoming);

    // 1. 3xx 重定向边界（禁止自动跟随，严校验 Location）
    if (statusCode >= 300 && statusCode < 400 && incoming.headers.location !== undefined) {
      const locRes = rewriteRedirectLocation(String(incoming.headers.location), session.targetOrigin);
      incoming.resume();
      if (!locRes.ok) {
        return finishWithError(403, 'PREVIEW_REDIRECT_BLOCKED', '已拦截跨源或非法的 3xx 重定向响应');
      }
      settled = true;
      cleanup();
      const csp = rewriteCspHeaders(rawCsp, {
        parentOrigin: session.parentOrigin,
        proxyOrigin: session.proxyOrigin,
        injected: false,
      });
      const outHeaders = buildFilteredResponseHeaders(incoming.headers, {
        stripEncodingAndLength: true,
        stripTransferAndLength: true,
        isNoBodyStatus: false,
        cspHeaders: csp.headers,
        forceNoStore: true,
        extraHeaders: { location: locRes.location, 'content-length': '0' },
      });
      res.writeHead(statusCode, outHeaders);
      res.end();
      return;
    }

    // 2. 判定 HTML 缓冲注入资格
    const ctInfo = parseHtmlContentType(incoming.headers['content-type']);
    const encInfo = parseInjectableContentEncoding(incoming.headers['content-encoding']);
    const canBufferInject = (
      req.method === 'GET'
      && (!sfsDest || sfsDest === 'iframe')
      && statusCode === 200
      && ctInfo.isHtml
      && !ctInfo.explicitUnsupported
      && encInfo.supported
    );

    const declaredLen = incoming.headers['content-length'] !== undefined
      ? Number(incoming.headers['content-length'])
      : Number.NaN;

    if (canBufferInject) {
      // 5 MiB 预检
      if (Number.isFinite(declaredLen) && declaredLen > MAX_HTML_INJECT_BYTES) {
        return finishWithError(502, 'PREVIEW_BODY_TOO_LARGE', '待注入 HTML 响应超过 5 MiB 上限');
      }

      let rawInBytes = 0;
      let decodedBytes = 0;
      const chunks = [];

      const onDecodedChunk = (chunk) => {
        if (settled) return;
        decodedBytes += chunk.length;
        if (decodedBytes > MAX_HTML_INJECT_BYTES) {
          finishWithError(502, 'PREVIEW_BODY_TOO_LARGE', '待注入 HTML 解压后超过 5 MiB 上限');
          return;
        }
        chunks.push(chunk);
      };

      const onDecodedEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const rawBuf = Buffer.concat(chunks);

        // 缺省 charset 时字节流嗅探（UTF-16/UTF-32 BOM 与前 1024 字节 <meta>）
        if (ctInfo.charset === null && !sniffUtf8CompatibleHtmlBytes(rawBuf)) {
          const csp = rewriteCspHeaders(rawCsp, {
            parentOrigin: session.parentOrigin,
            proxyOrigin: session.proxyOrigin,
            injected: false,
          });
          const outHeaders = buildFilteredResponseHeaders(incoming.headers, {
            stripEncodingAndLength: Boolean(encInfo.encoding),
            stripTransferAndLength: true,
            cspHeaders: csp.headers,
            forceNoStore: true,
            extraHeaders: { 'content-length': String(rawBuf.length) },
          });
          res.writeHead(200, outHeaders);
          res.end(rawBuf);
          return;
        }

        const htmlText = rawBuf.toString('utf8');
        // 先探测顶层结构是否存在，无顶层结构则不签发令牌直接安全透传
        const probe = injectScriptIntoHtml(htmlText, '');
        if (!probe.injected) {
          const csp = rewriteCspHeaders(rawCsp, {
            parentOrigin: session.parentOrigin,
            proxyOrigin: session.proxyOrigin,
            injected: false,
          });
          const outHeaders = buildFilteredResponseHeaders(incoming.headers, {
            stripEncodingAndLength: Boolean(encInfo.encoding),
            stripTransferAndLength: true,
            cspHeaders: csp.headers,
            forceNoStore: true,
            extraHeaders: { 'content-length': String(rawBuf.length) },
          });
          res.writeHead(200, outHeaders);
          res.end(rawBuf);
          return;
        }

        const cspNonce = crypto.randomBytes(16).toString('base64url');
        const csp = rewriteCspHeaders(rawCsp, {
          parentOrigin: session.parentOrigin,
          proxyOrigin: session.proxyOrigin,
          injected: true,
          cspNonce,
        });
        const scriptToken = issueScriptToken(session);
        const nonceAttr = csp.usedNonce ? ` nonce="${cspNonce}"` : '';
        const scriptTag = `<script src="${session.proxyOrigin}${SCRIPT_ENDPOINT_PATH}?t=${scriptToken}"${nonceAttr}></script>`;
        const rewrittenHtml = `${htmlText.slice(0, probe.position)}${scriptTag}${htmlText.slice(probe.position)}`;
        const finalBuf = Buffer.from(rewrittenHtml, 'utf8');

        const outHeaders = buildFilteredResponseHeaders(incoming.headers, {
          stripEncodingAndLength: true,
          cspHeaders: csp.headers,
          forceNoStore: true,
          extraHeaders: { 'content-length': String(finalBuf.length) },
        });
        res.writeHead(200, outHeaders);
        res.end(finalBuf);
      };

      incoming.on('error', () => {
        finishWithError(502, 'PREVIEW_UPSTREAM_UNREACHABLE', '读取上游 HTML 响应流失败');
      });

      if (encInfo.encoding) {
        const zlibOpts = { chunkSize: 16 * 1024 };
        if (encInfo.encoding === 'gzip' || encInfo.encoding === 'x-gzip') {
          decompressor = zlib.createGunzip(zlibOpts);
        } else if (encInfo.encoding === 'deflate') {
          decompressor = zlib.createInflate(zlibOpts);
        } else if (encInfo.encoding === 'br') {
          decompressor = zlib.createBrotliDecompress(zlibOpts);
        }
        incoming.on('data', (chunk) => {
          if (settled) return;
          rawInBytes += chunk.length;
          if (rawInBytes > MAX_HTML_INJECT_BYTES) {
            finishWithError(502, 'PREVIEW_BODY_TOO_LARGE', '待注入压缩 HTML 响应超过 5 MiB 上限');
            return;
          }
          if (!decompressor.write(chunk)) {
            incoming.pause();
            decompressor.once('drain', () => {
              if (!settled && !incoming.destroyed) incoming.resume();
            });
          }
        });
        incoming.on('end', () => {
          if (!settled && decompressor && !decompressor.destroyed) decompressor.end();
        });
        decompressor.on('data', onDecodedChunk);
        decompressor.on('end', onDecodedEnd);
        decompressor.on('error', () => {
          finishWithError(502, 'PREVIEW_UPSTREAM_UNREACHABLE', '解压上游 HTML 响应失败');
        });
      } else {
        incoming.on('data', onDecodedChunk);
        incoming.on('end', onDecodedEnd);
      }
      return;
    }

    // 3. 直通分支（50 MiB 预检与流式双限）
    if (Number.isFinite(declaredLen) && declaredLen > MAX_PASSTHROUGH_BYTES) {
      return finishWithError(502, 'PREVIEW_BODY_TOO_LARGE', '上游响应体积超过 50 MiB 上限');
    }

    const isNoBodyStatus = statusCode === 204 || statusCode === 205 || statusCode === 304;
    const csp = rewriteCspHeaders(rawCsp, {
      parentOrigin: session.parentOrigin,
      proxyOrigin: session.proxyOrigin,
      injected: false,
    });
    const outHeaders = buildFilteredResponseHeaders(incoming.headers, {
      stripEncodingAndLength: false,
      isNoBodyStatus,
      cspHeaders: csp.headers,
      forceNoStore: ctInfo.isHtml,
    });

    res.writeHead(statusCode, outHeaders);
    if (req.method === 'HEAD' || isNoBodyStatus) {
      incoming.resume();
      settled = true;
      cleanup();
      res.end();
      return;
    }

    let passthroughBytes = 0;
    incoming.on('data', (chunk) => {
      if (settled) return;
      passthroughBytes += chunk.length;
      if (passthroughBytes > MAX_PASSTHROUGH_BYTES) {
        settled = true;
        flightHandle.abort();
        cleanup();
        if (!res.destroyed) res.destroy();
        return;
      }
      if (!res.write(chunk)) {
        incoming.pause();
        res.once('drain', () => {
          if (!settled && !incoming.destroyed) incoming.resume();
        });
      }
    });
    incoming.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!res.writableEnded && !res.destroyed) res.end();
    });
    incoming.on('error', () => {
      if (settled) return;
      settled = true;
      flightHandle.abort();
      cleanup();
      if (!res.destroyed) res.destroy();
    });
  });

  upReq.end();
}

function bindSingleServer(host, port, { ipv6Only = false, sessionRef }) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      handleProxyRequest(sessionRef.current, req, res);
    });
    srv.on('upgrade', (_req, socket) => {
      try { socket.destroy(); } catch {}
    });
    const onError = (err) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      const addr = srv.address();
      resolve({ server: srv, port: typeof addr === 'object' && addr ? addr.port : port });
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    const listenOpts = { host, port };
    if (ipv6Only) listenOpts.ipv6Only = true;
    srv.listen(listenOpts);
  });
}

async function bindIsolatedServers({ parentHostname, avoidPorts, sessionRef }) {
  // 1. 父页面在 localhost 或 ::1 -> 代理恒定绑定 127.0.0.1
  if (parentHostname === 'localhost' || parentHostname === '::1') {
    for (let attempt = 0; attempt < MAX_BIND_ATTEMPTS; attempt += 1) {
      try {
        const bound = await bindSingleServer('127.0.0.1', 0, { sessionRef });
        if (avoidPorts.has(bound.port)) {
          await closeServerList([bound.server]);
          continue;
        }
        return {
          ok: true,
          servers: [bound.server],
          proxyPort: bound.port,
          proxyOrigin: `http://127.0.0.1:${bound.port}`,
          proxyHostHeader: `127.0.0.1:${bound.port}`,
        };
      } catch {
        // 重试
      }
    }
    return {
      ok: false,
      status: 503,
      code: 'PREVIEW_ISOLATION_UNAVAILABLE',
      error: '无法在 127.0.0.1 上绑定独立隔离预览端口',
    };
  }

  // 2. 父页面在 127.0.0.1 -> 优先 [::1]，失败回落全地址族去重原子绑定的 localhost
  for (let attempt = 0; attempt < MAX_BIND_ATTEMPTS; attempt += 1) {
    try {
      const bound = await bindSingleServer('::1', 0, { ipv6Only: true, sessionRef });
      if (avoidPorts.has(bound.port)) {
        await closeServerList([bound.server]);
        continue;
      }
      return {
        ok: true,
        servers: [bound.server],
        proxyPort: bound.port,
        proxyOrigin: `http://[::1]:${bound.port}`,
        proxyHostHeader: `[::1]:${bound.port}`,
      };
    } catch {
      // 若不支持 IPv6 回环则跳出尝试 localhost 回落
      break;
    }
  }

  // 回落 localhost：核验全回环地址并去重，全部地址族在同一端口上原子绑定（严禁半边降级）
  let records = [];
  try {
    records = await dns.lookup('localhost', { all: true });
  } catch {
    records = [];
  }
  const uniqueAddrs = [];
  const seenKey = new Set();
  for (const r of records) {
    if (!r || !isLoopbackIpAddress(r.address)) {
      return {
        ok: false,
        status: 503,
        code: 'PREVIEW_ISOLATION_UNAVAILABLE',
        error: 'localhost DNS 解析包含非回环地址，无法建立安全跨主机隔离预览源',
      };
    }
    const key = `${r.family}:${r.address}`;
    if (!seenKey.has(key)) {
      seenKey.add(key);
      uniqueAddrs.push({ address: r.address, family: r.family });
    }
  }
  if (uniqueAddrs.length === 0) {
    return {
      ok: false,
      status: 503,
      code: 'PREVIEW_ISOLATION_UNAVAILABLE',
      error: '本机无可用的异主机回环地址（请检查 IPv6 回环或 /etc/hosts 中的 localhost 配置）',
    };
  }

  for (let attempt = 0; attempt < MAX_BIND_ATTEMPTS; attempt += 1) {
    const boundServers = [];
    try {
      const first = uniqueAddrs[0];
      const b0 = await bindSingleServer(first.address, 0, {
        ipv6Only: first.family === 6,
        sessionRef,
      });
      boundServers.push(b0.server);
      if (avoidPorts.has(b0.port)) {
        await closeServerList(boundServers);
        continue;
      }
      for (let i = 1; i < uniqueAddrs.length; i += 1) {
        const addr = uniqueAddrs[i];
        const bi = await bindSingleServer(addr.address, b0.port, {
          ipv6Only: addr.family === 6,
          sessionRef,
        });
        boundServers.push(bi.server);
      }
      return {
        ok: true,
        servers: boundServers,
        proxyPort: b0.port,
        proxyOrigin: `http://localhost:${b0.port}`,
        proxyHostHeader: `localhost:${b0.port}`,
      };
    } catch {
      await closeServerList(boundServers);
    }
  }

  return {
    ok: false,
    status: 503,
    code: 'PREVIEW_ISOLATION_UNAVAILABLE',
    error: '本机无法为预览代理提供异主机回环物理隔离（请检查 IPv6 回环或 /etc/hosts 配置）',
  };
}

/**
 * 第 8 步：解析并校验目标主机回环 IP 列表（localhost 实时 DNS 全回环校验）。
 */
export async function resolveAndVerifyTargetLoopback(hostname) {
  if (hostname === '127.0.0.1') {
    return { ok: true, ips: [{ address: '127.0.0.1', family: 4 }] };
  }
  if (hostname === '::1') {
    return { ok: true, ips: [{ address: '::1', family: 6 }] };
  }
  if (hostname !== 'localhost') {
    return {
      ok: false,
      status: 403,
      code: 'PREVIEW_DNS_NOT_LOOPBACK',
      error: '目标主机名未解析为本机回环地址',
    };
  }
  let records;
  try {
    records = await dns.lookup('localhost', { all: true });
  } catch {
    return {
      ok: false,
      status: 403,
      code: 'PREVIEW_DNS_NOT_LOOPBACK',
      error: '无法解析 localhost，请检查本机 DNS 或 /etc/hosts 配置',
    };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return {
      ok: false,
      status: 403,
      code: 'PREVIEW_DNS_NOT_LOOPBACK',
      error: 'localhost DNS 解析结果为空',
    };
  }
  const unique = [];
  const seen = new Set();
  for (const r of records) {
    if (!r || !isLoopbackIpAddress(r.address)) {
      return {
        ok: false,
        status: 403,
        code: 'PREVIEW_DNS_NOT_LOOPBACK',
        error: '检测到 localhost 解析到非回环地址，已拦截 DNS 重绑风险',
      };
    }
    const key = `${r.family}:${r.address}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push({ address: r.address, family: r.family });
    }
  }
  // 全回环 DNS 校验通过后，补充另一地址族回环作为直连 ECONNREFUSED 备选，兼顾仅听 IPv4 或仅听 IPv6 的本地 dev server
  if (!seen.has('4:127.0.0.1')) {
    unique.push({ address: '127.0.0.1', family: 4 });
  }
  if (!seen.has('6:::1')) {
    unique.push({ address: '::1', family: 6 });
  }
  return { ok: true, ips: unique };
}

export function getPreviewProxyPort() {
  return activeSession && !activeSession.closed ? activeSession.proxyPort : null;
}

/**
 * 判断给定 Origin 是否精确命中当前活跃隔离预览代理源（供主应用 /ws 跨源握手区分 403/401）。
 */
export function isActivePreviewProxyOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (isActiveLocalFilePreviewOrigin(origin)) return true;
  if (!activeSession || activeSession.closed) return false;
  return origin.trim().toLowerCase() === activeSession.proxyOrigin.toLowerCase();
}

export function getPreviewStatus({ sessionIdParam } = {}) {
  const active = Boolean(activeSession && !activeSession.closed);
  const res = active
    ? {
      ok: true,
      active: true,
      targetOrigin: activeSession.targetOrigin,
      proxyOrigin: activeSession.proxyOrigin,
    }
    : {
      ok: true,
      active: false,
    };

  if (sessionIdParam !== undefined) {
    if (sessionIdParam === '__DUPLICATE__') {
      res.matchesSession = false;
    } else if (typeof sessionIdParam === 'string' && sessionIdParam.trim() !== '') {
      res.matchesSession = active && activeSession.sessionId === sessionIdParam;
    }
  }
  return res;
}

/**
 * 串行创建或替换隔离预览会话（先绑新监听再原子切换关旧监听，失败不破坏原活跃会话）。
 */
export function createOrReplacePreviewSession({
  target,
  targetResolvedIps,
  parentOrigin,
  parentHostname,
  parentPort,
  dynamicProtectedPorts = [],
}) {
  return serializeOp(async () => {
    const myGen = ++lifecycleGen;
    state = 'starting';

    const oldSession = activeSession;
    const avoidPorts = buildProtectedPortSet([
      ...dynamicProtectedPorts,
      parentPort,
      oldSession?.proxyPort,
    ]);

    const sessionRef = { current: null };
    const bound = await bindIsolatedServers({ parentHostname, avoidPorts, sessionRef });
    if (!bound.ok) {
      state = activeSession && !activeSession.closed ? 'running' : 'stopped';
      return bound;
    }

    // 复核并发代次
    if (myGen !== lifecycleGen) {
      await closeServerList(bound.servers);
      return {
        ok: false,
        status: 503,
        code: 'PREVIEW_ISOLATION_UNAVAILABLE',
        error: '预览会话创建被并发操作中断，请重试',
      };
    }

    const sessionId = randomHex64();
    const pickerNonce = randomHex64();
    let controlNonce = randomHex64();
    while (controlNonce === pickerNonce) controlNonce = randomHex64();

    const nextSession = {
      sessionId,
      pickerNonce,
      controlNonce,
      parentOrigin,
      parentHostname,
      parentPort,
      proxyOrigin: bound.proxyOrigin,
      proxyHostHeader: bound.proxyHostHeader,
      proxyPort: bound.proxyPort,
      targetOrigin: target.targetOrigin,
      targetUrl: target.targetUrl,
      initialPath: target.initialPath,
      targetHostname: target.hostname,
      targetHostHeader: target.hostHeader,
      targetPort: target.port,
      targetResolvedIps,
      servers: bound.servers,
      scriptTokens: new Map(),
      inFlight: new Set(),
      idleTimer: null,
      closed: false,
      bridgeScriptSource: '',
    };
    nextSession.bridgeScriptSource = buildPickerBridgeScript(nextSession);
    sessionRef.current = nextSession;

    // 原子切换活跃会话指针，随后释放旧会话与旧监听
    activeSession = nextSession;
    state = 'running';
    resetIdleTimer(nextSession);

    if (oldSession && oldSession !== nextSession) {
      await teardownSession(oldSession);
    }

    return {
      ok: true,
      sessionId: nextSession.sessionId,
      proxyOrigin: nextSession.proxyOrigin,
      entryUrl: `${nextSession.proxyOrigin}${nextSession.initialPath}`,
      pickerNonce: nextSession.pickerNonce,
      controlNonce: nextSession.controlNonce,
      targetOrigin: nextSession.targetOrigin,
      targetUrl: nextSession.targetUrl,
      initialPath: nextSession.initialPath,
    };
  });
}

/**
 * 串行销毁预览会话（传 sessionId 时仅匹配销毁，不误杀其他标签的新会话）。
 */
export function destroyPreviewSession({ sessionId = null } = {}) {
  return serializeOp(async () => {
    const cur = activeSession;
    if (!cur || cur.closed) {
      state = 'stopped';
      return { ok: true, cleared: false };
    }
    if (sessionId !== null && cur.sessionId !== sessionId) {
      return { ok: true, cleared: false };
    }
    lifecycleGen += 1;
    state = 'stopping';
    activeSession = null;
    await teardownSession(cur);
    state = 'stopped';
    return { ok: true, cleared: true };
  });
}

/**
 * 供应用退出信号 registerShutdownTask 调用的幂等关闭入口。
 */
export function shutdownWebPreviewProxy() {
  return destroyPreviewSession({ sessionId: null });
}

export function getWebPreviewProxyState() {
  return state;
}
