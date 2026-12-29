// r303 R3: 抽屉静态 SVG 预览清洗与非同源 data: URL 构建器（零 React 依赖，便于 Node 与浏览器共同测试）。
// 纵深防线：
// 1. 杜绝同源 blob: URL（防止用户在浏览器/局域网模式右键「在新标签页中打开图像」引发同源 XSS）；
// 2. 通过 DOMParser('image/svg+xml') 清洗 DOM，剔除 <script> / <foreignObject> / <iframe> / <object> /
//    <embed> / on* 事件 / 动画改写 href / 外部 href 与 CSS 外链 url()；
// 3. 编码为非同源 data:image/svg+xml;charset=utf-8,... 供静态 <img> 使用。

const FORBIDDEN_SVG_TAGS = Object.freeze(new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'applet',
  'audio',
  'video',
  'meta',
  'base',
  'link',
  'animate',
  'animatemotion',
  'animatetransform',
  'animatecolor',
  'set',
  'mpath',
  'discard',
]));

const SVG_NS = 'http://www.w3.org/2000/svg';

const PAINT_URL_ATTRS = Object.freeze(new Set([
  'fill',
  'stroke',
  'filter',
  'mask',
  'clip-path',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
]));

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

function isSafeSvgHref(val) {
  const s = String(val ?? '').trim();
  if (!s) return true;
  if (s.startsWith('#')) return true;
  return SAFE_DATA_IMAGE_RE.test(s);
}

// 严格线性 O(N) 检查 SVG 内联 style 中的 CSS 转义、注释、@import、image-set 与非 # 片段外链 url()/src()
function hasUnsafeSvgCss(raw) {
  const s = String(raw ?? '');
  if (!s) return false;
  // 静态 SVG 预览不需要 CSS 反斜杠转义或块注释：任何 \ 或 /* 一律 fail-closed，
  // 彻底杜绝 @\69mport / \75rl / im\61ge-set 以及字符串内 "/*"..."*/" 注释吞噬绕过
  if (s.includes('\\') || s.includes('/*')) return true;
  const lower = s.toLowerCase();
  if (lower.includes('@import') || lower.includes('image-set')) return true;
  for (const fn of ['url', 'src']) {
    let idx = 0;
    while (idx < lower.length) {
      const uIdx = lower.indexOf(fn, idx);
      if (uIdx === -1) break;
      const prev = uIdx > 0 ? lower[uIdx - 1] : '';
      const isBoundary = !prev || !/[a-z0-9_-]/.test(prev);
      let j = uIdx + fn.length;
      while (j < lower.length && /\s/.test(lower[j])) j++;
      if (isBoundary && lower[j] === '(') {
        j++;
        while (j < lower.length && /\s/.test(lower[j])) j++;
        if (lower[j] === '"' || lower[j] === "'") j++;
        while (j < lower.length && /\s/.test(lower[j])) j++;
        if (lower[j] !== '#') return true;
      }
      idx = uIdx + fn.length;
    }
  }
  return false;
}

export function ensureSvgXmlns(raw) {
  const src = typeof raw === 'string' ? raw.trim() : '';
  if (!src) return '';
  return src.replace(/<svg\b([^>]*)>/i, (full, attrs) => (
    /\bxmlns\s*=/i.test(attrs)
      ? full
      : `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`
  ));
}

function sanitizeSvgNode(el) {
  if (!el || el.nodeType !== 1) return false;
  // 强制仅允许真实 SVG 命名空间元素，彻底剔除 <img xmlns="http://www.w3.org/1999/xhtml"> 等异命名空间节点
  if (el.namespaceURI !== SVG_NS) return false;
  const tag = String(el.localName || el.tagName || '').toLowerCase();
  if (FORBIDDEN_SVG_TAGS.has(tag)) return false;

  const attrs = el.attributes ? Array.from(el.attributes) : [];
  for (const attr of attrs) {
    const name = String(attr.name || '').toLowerCase();
    const local = String(attr.localName || '').toLowerCase();
    const val = String(attr.value || '');

    // 剥离全部事件处理器属性（onload / onclick / onbegin / onerror 等）
    if (name.startsWith('on') || local.startsWith('on')) {
      el.removeAttributeNode(attr);
      continue;
    }

    const isHref = local === 'href' || name === 'href' || name === 'xlink:href' || name.endsWith(':href');
    if (isHref) {
      if (!isSafeSvgHref(val)) {
        el.removeAttributeNode(attr);
      }
      continue;
    }

    if (name === 'style' || PAINT_URL_ATTRS.has(name)) {
      if (hasUnsafeSvgCss(val)) {
        el.removeAttributeNode(attr);
      }
      continue;
    }
  }

  if (tag === 'style' && hasUnsafeSvgCss(el.textContent || '')) {
    el.textContent = '';
  }

  const children = el.childNodes ? Array.from(el.childNodes) : [];
  for (const child of children) {
    if (child.nodeType === 1) {
      if (!sanitizeSvgNode(child)) {
        el.removeChild(child);
      }
    } else if (child.nodeType !== 3) {
      el.removeChild(child);
    }
  }
  return true;
}

/**
 * 清洗 SVG XML 源码：
 * - 使用 DOMParser('image/svg+xml') 严格解析并剔除脚本、事件处理器、foreignObject 与外链；
 * - 解析出现 <parsererror> 或根元素非 <svg> 时返回 { ok: false, svg: '' }（fail-closed，不透传原始文本）。
 */
export function sanitizeSvgMarkup(raw, { DOMParserCtor, XMLSerializerCtor } = {}) {
  const normalized = ensureSvgXmlns(raw);
  if (!normalized) return { ok: false, svg: '' };

  const Parser = DOMParserCtor || (typeof DOMParser === 'function' ? DOMParser : null);
  const Serializer = XMLSerializerCtor || (typeof XMLSerializer === 'function' ? XMLSerializer : null);
  if (!Parser || !Serializer) {
    return { ok: false, svg: '' };
  }

  let doc;
  try {
    doc = new Parser().parseFromString(normalized, 'image/svg+xml');
  } catch {
    return { ok: false, svg: '' };
  }
  if (!doc || !doc.documentElement) return { ok: false, svg: '' };

  const root = doc.documentElement;
  const rootTag = String(root.localName || root.tagName || '').toLowerCase();
  if (rootTag !== 'svg' || root.namespaceURI !== SVG_NS) return { ok: false, svg: '' };
  if (
    (doc.getElementsByTagName && doc.getElementsByTagName('parsererror').length > 0)
    || (doc.getElementsByTagNameNS && doc.getElementsByTagNameNS('*', 'parsererror').length > 0)
  ) {
    return { ok: false, svg: '' };
  }

  if (!sanitizeSvgNode(root)) return { ok: false, svg: '' };

  try {
    const serialized = new Serializer().serializeToString(root);
    if (!serialized) return { ok: false, svg: '' };
    return { ok: true, svg: serialized };
  } catch {
    return { ok: false, svg: '' };
  }
}

/**
 * 构建非同源静态 SVG data: URL（永不调用 URL.createObjectURL / blob:）。
 */
export function buildStaticSvgDataUrl(raw, opts) {
  const res = sanitizeSvgMarkup(raw, opts);
  if (!res.ok || !res.svg) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.svg)}`;
}
