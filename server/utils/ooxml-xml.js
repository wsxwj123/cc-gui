// r330: 字符级流式安全 XML (SAX) 解析器（零第三方依赖、零整树 DOM）。
// 严格落实：
// - UTF-8（默认）与 UTF-16LE/BE（BOM）严格解码、奇数长度 UTF-16 与 BOM/声明冲突拒收（400 OFFICE_CORRUPT_ARCHIVE）；
// - 非 UTF-8/UTF-16 声明编码拒收（400 OFFICE_UNSUPPORTED_ENCODING）；
// - 硬拦截 <!DOCTYPE / <!ENTITY / 非法 <! / 非首部或非 <?xml 处理指令（400 OFFICE_UNSAFE_XML）；
// - 硬拦截非法 XML 1.0 字符（U+0000、控制字符、孤立代理项、U+FFFE/U+FFFF）与解码后 NCR 复检；
// - 仅支持 5 个预定义实体与十进制/十六进制 NCR（字面量上限 10 字符），零自定义实体展开；
// - 拦截同元素重复属性名；属性容器一律 Object.create(null) 杜绝原型污染；
// - 分项硬限（depth<=64, attrs<=64, name<=256, attr<=8KiB, text<=256KiB, misc<=256KiB）；
// - 协作超时（每 65536 字符与每次 feed 边界检测 deadline 与 AbortSignal）及 { stop: true } 主动早停。
import { OfficeAbortedError, OfficeError, checkDeadlineAndSignal } from './ooxml-zip.js';

export const MAX_XML_DEPTH = 64;
export const MAX_XML_ATTRS = 64;
export const MAX_XML_NAME_LEN = 256;
export const MAX_XML_ATTR_LEN = 8 * 1024;
export const MAX_XML_TEXT_LEN = 256 * 1024;
export const MAX_XML_MISC_LEN = 256 * 1024;
const MAX_NCR_LITERAL_LEN = 10;
const DEADLINE_CHECK_STRIDE = 65536;

const PREDEFINED_ENTITIES = Object.assign(Object.create(null), {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
});

function isValidXml10CodePoint(cp) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return true;
  if (cp >= 0x20 && cp <= 0xd7ff) return true;
  if (cp >= 0xe000 && cp <= 0xfffd) return true;
  if (cp >= 0x10000 && cp <= 0x10ffff) return true;
  return false;
}

function validateXml10String(str) {
  for (let i = 0; i < str.length; i += 1) {
    const cu = str.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      if (i + 1 >= str.length) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 包含孤立代理项字符');
      }
      const lo = str.charCodeAt(i + 1);
      if (lo < 0xdc00 || lo > 0xdfff) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 包含非法代理项对');
      }
      const cp = ((cu - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
      if (!isValidXml10CodePoint(cp)) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 包含非法字符码点');
      }
      i += 1;
      continue;
    }
    if (cu >= 0xdc00 && cu <= 0xdfff) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 包含孤立低代理项字符');
    }
    if (!isValidXml10CodePoint(cu)) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 包含非法控制字符或保留字符');
    }
  }
}

export function decodeXmlEntities(raw) {
  if (!raw.includes('&')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp === -1) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi === -1) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 实体引用未闭合');
    }
    const token = raw.slice(amp + 1, semi);
    if (!token) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 包含空实体引用');
    }
    if (token[0] === '#') {
      const lit = token.slice(1);
      if (!lit || lit.length > MAX_NCR_LITERAL_LEN) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 数字字符引用长度超限');
      }
      let cp;
      if (lit[0] === 'x' || lit[0] === 'X') {
        const hex = lit.slice(1);
        if (!hex || !/^[0-9a-fA-F]+$/.test(hex)) {
          throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 十六进制字符引用无效');
        }
        cp = parseInt(hex, 16);
      } else {
        if (!/^[0-9]+$/.test(lit)) {
          throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 十进制字符引用无效');
        }
        cp = parseInt(lit, 10);
      }
      if (!Number.isFinite(cp) || !isValidXml10CodePoint(cp)) {
        throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 字符引用指向非法字符');
      }
      out += String.fromCodePoint(cp);
    } else if (Object.hasOwn(PREDEFINED_ENTITIES, token)) {
      out += PREDEFINED_ENTITIES[token];
    } else {
      throw new OfficeError(400, 'OFFICE_UNSAFE_XML', '禁止展开非标准或自定义 XML 实体');
    }
    i = semi + 1;
  }
  return out;
}

function splitQName(qname) {
  const idx = qname.indexOf(':');
  if (idx === -1) return { prefix: '', localName: qname };
  return { prefix: qname.slice(0, idx), localName: qname.slice(idx + 1) };
}

function isWs(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function validateXmlDeclEncoding(declBody, bomKind) {
  const m = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(declBody);
  if (!m) return;
  const enc = (m[1] ?? m[2] ?? '').trim().toLowerCase();
  if (!enc) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_ENCODING', 'XML 声明编码为空');
  }
  const allowed = new Set(['utf-8', 'utf8', 'utf-16', 'utf16', 'utf-16le', 'utf-16be']);
  if (!allowed.has(enc)) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_ENCODING', '仅支持 UTF-8 / UTF-16 编码的办公文档');
  }
  // 校验声明 encoding 与实际 BOM 字节序是否冲突
  if (bomKind === 'utf-16le') {
    if (enc === 'utf-8' || enc === 'utf8' || enc === 'utf-16be') {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 编码声明与 UTF-16LE 字节序标记冲突');
    }
  } else if (bomKind === 'utf-16be') {
    if (enc === 'utf-8' || enc === 'utf8' || enc === 'utf-16le') {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 编码声明与 UTF-16BE 字节序标记冲突');
    }
  } else if (bomKind === 'utf-8-bom' || bomKind === 'utf-8') {
    if (enc.startsWith('utf-16') || enc === 'utf16') {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 编码声明为 UTF-16 但缺少对应字节序标记');
    }
  }
}

// ── 字节流严格解码器（自动识别 UTF-8 / UTF-16LE / UTF-16BE BOM）────────────────
class StrictXmlByteDecoder {
  constructor() {
    this.decided = false;
    this.headBuf = Buffer.alloc(0);
    this.bomKind = 'utf-8';
    this.decoder = null;
    this.carryByte = null; // UTF-16 跨 chunk 奇数字节缓冲
  }

  _initFromHead(buf, isFinal) {
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      this.decided = true;
      this.bomKind = 'utf-8-bom';
      this.decoder = new TextDecoder('utf-8', { fatal: true });
      return this._decodeBody(buf.subarray(3), isFinal);
    }
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      this.decided = true;
      this.bomKind = 'utf-16le';
      this.decoder = new TextDecoder('utf-16le', { fatal: true });
      return this._decodeBody(buf.subarray(2), isFinal);
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      this.decided = true;
      this.bomKind = 'utf-16be';
      this.decoder = new TextDecoder('utf-16be', { fatal: true });
      return this._decodeBody(buf.subarray(2), isFinal);
    }
    if (!isFinal && buf.length < 3) {
      this.headBuf = buf;
      return '';
    }
    this.decided = true;
    this.bomKind = 'utf-8';
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    return this._decodeBody(buf, isFinal);
  }

  _decodeBody(slice, isFinal) {
    if (this.bomKind === 'utf-16le' || this.bomKind === 'utf-16be') {
      let data = slice;
      if (this.carryByte !== null) {
        const merged = Buffer.allocUnsafe(1 + slice.length);
        merged[0] = this.carryByte;
        Buffer.from(slice).copy(merged, 1);
        this.carryByte = null;
        data = merged;
      }
      if ((data.length & 1) === 1) {
        if (isFinal) {
          throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'UTF-16 编码 XML 字节长度为奇数');
        }
        this.carryByte = data[data.length - 1];
        data = data.subarray(0, data.length - 1);
      }
      if (data.length === 0 && !isFinal) return '';
      try {
        return this.decoder.decode(data, { stream: !isFinal });
      } catch {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML UTF-16 字节序列无效');
      }
    }
    try {
      return this.decoder.decode(slice, { stream: !isFinal });
    } catch {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML UTF-8 字节序列无效');
    }
  }

  feed(uint8Chunk) {
    const buf = Buffer.isBuffer(uint8Chunk) ? uint8Chunk : Buffer.from(uint8Chunk);
    if (!this.decided) {
      const combined = this.headBuf.length > 0 ? Buffer.concat([this.headBuf, buf]) : buf;
      this.headBuf = Buffer.alloc(0);
      return this._initFromHead(combined, false);
    }
    return this._decodeBody(buf, false);
  }

  end() {
    if (!this.decided) {
      const combined = this.headBuf;
      this.headBuf = Buffer.alloc(0);
      return this._initFromHead(combined, true);
    }
    return this._decodeBody(Buffer.alloc(0), true);
  }
}

// ── 流式 SAX 解析器 ──────────────────────────────────────────────────────────
const ST_TEXT = 0;
const ST_LT = 1;
const ST_OPEN_NAME = 2;
const ST_TAG_WS = 3;
const ST_ATTR_NAME = 4;
const ST_ATTR_EQ = 5;
const ST_ATTR_VAL_START = 6;
const ST_ATTR_VAL = 7;
const ST_SELF_CLOSE = 8;
const ST_CLOSE_NAME = 9;
const ST_CLOSE_WS = 10;
const ST_BANG = 11;
const ST_COMMENT = 12;
const ST_CDATA = 13;
const ST_PI = 14;

/**
 * 创建流式安全 XML SAX 解析器。
 * 回调签名为：
 *   onOpen(tagInfo)  // tagInfo: { name, prefix, localName, attrs, selfClosing, depth }
 *   onText(text)
 *   onClose(tagInfo) // tagInfo: { name, prefix, localName, depth }
 * 任意回调返回 `{ stop: true }` 将立即中止解析，调用方随后可销毁解压流且无需调用 `end()`。
 */
export function createXmlSaxParser({ onOpen, onText, onClose, deadline, signal } = {}) {
  const byteDecoder = new StrictXmlByteDecoder();
  let state = ST_TEXT;
  const stack = [];
  let seenRoot = false;
  let rootClosed = false;
  let seenXmlDecl = false;
  let seenAnyContent = false;
  let stopped = false;

  let textBuf = '';
  let tagName = '';
  let attrs = Object.create(null);
  let attrCount = 0;
  let attrName = '';
  let attrQuote = '';
  let attrVal = '';
  let miscBuf = '';

  let charsSinceDeadline = 0;

  const checkStop = (res) => {
    if (res && res.stop === true) {
      stopped = true;
      return true;
    }
    return false;
  };

  const flushText = () => {
    if (!textBuf) return;
    const raw = textBuf;
    textBuf = '';
    if (stack.length === 0) {
      // 根元素外仅允许纯空白
      for (let i = 0; i < raw.length; i += 1) {
        if (!isWs(raw.charCodeAt(i))) {
          throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 根元素外包含非法文本内容');
        }
      }
      return;
    }
    const decoded = decodeXmlEntities(raw);
    if (decoded && onText) {
      checkStop(onText(decoded));
    }
  };

  const emitOpen = (selfClosing) => {
    if (rootClosed) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 存在多个根元素');
    }
    seenRoot = true;
    seenAnyContent = true;
    if (!tagName) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 标签名为空');
    }
    const depth = stack.length + 1;
    if (depth > MAX_XML_DEPTH) {
      throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 元素嵌套深度超过 64 层上限');
    }
    const { prefix, localName } = splitQName(tagName);
    const info = {
      name: tagName,
      prefix,
      localName,
      attrs,
      selfClosing,
      depth,
    };
    tagName = '';
    attrs = Object.create(null);
    attrCount = 0;

    if (!selfClosing) {
      stack.push(info);
    } else if (depth === 1) {
      rootClosed = true;
    }

    if (onOpen && checkStop(onOpen(info))) return;
    if (selfClosing && onClose) {
      checkStop(onClose({ name: info.name, prefix: info.prefix, localName: info.localName, depth: info.depth }));
    }
  };

  const emitClose = () => {
    if (stack.length === 0) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 存在多余闭合标签');
    }
    const top = stack.pop();
    if (top.name !== tagName) {
      throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 起始与闭合标签不匹配');
    }
    tagName = '';
    if (stack.length === 0) rootClosed = true;
    if (onClose) {
      checkStop(onClose({ name: top.name, prefix: top.prefix, localName: top.localName, depth: top.depth }));
    }
  };

  const processString = (str) => {
    if (!str || stopped) return;
    validateXml10String(str);

    for (let i = 0; i < str.length && !stopped; i += 1) {
      charsSinceDeadline += 1;
      if (charsSinceDeadline >= DEADLINE_CHECK_STRIDE) {
        charsSinceDeadline = 0;
        checkDeadlineAndSignal(deadline, signal);
      }

      const ch = str[i];
      const code = str.charCodeAt(i);

      switch (state) {
        case ST_TEXT:
          if (ch === '<') {
            flushText();
            if (stopped) return;
            state = ST_LT;
          } else {
            seenAnyContent = true;
            textBuf += ch;
            if (textBuf.length > MAX_XML_TEXT_LEN) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 文本节点超过安全长度上限');
            }
          }
          break;

        case ST_LT:
          if (ch === '/') {
            tagName = '';
            state = ST_CLOSE_NAME;
          } else if (ch === '!') {
            miscBuf = '';
            state = ST_BANG;
          } else if (ch === '?') {
            miscBuf = '';
            state = ST_PI;
          } else if (isWs(code) || ch === '<' || ch === '>') {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 标签起始语法无效');
          } else {
            tagName = ch;
            attrs = Object.create(null);
            attrCount = 0;
            state = ST_OPEN_NAME;
          }
          break;

        case ST_OPEN_NAME:
          if (ch === '>') {
            emitOpen(false);
            state = ST_TEXT;
          } else if (ch === '/') {
            state = ST_SELF_CLOSE;
          } else if (isWs(code)) {
            state = ST_TAG_WS;
          } else {
            tagName += ch;
            if (tagName.length > MAX_XML_NAME_LEN) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 标签名长度超过安全上限');
            }
          }
          break;

        case ST_TAG_WS:
          if (isWs(code)) {
            // skip
          } else if (ch === '>') {
            emitOpen(false);
            state = ST_TEXT;
          } else if (ch === '/') {
            state = ST_SELF_CLOSE;
          } else if (ch === '=' || ch === '"' || ch === "'" || ch === '<') {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 属性名语法无效');
          } else {
            attrName = ch;
            state = ST_ATTR_NAME;
          }
          break;

        case ST_ATTR_NAME:
          if (ch === '=') {
            state = ST_ATTR_VAL_START;
          } else if (isWs(code)) {
            state = ST_ATTR_EQ;
          } else if (ch === '<' || ch === '>' || ch === '/') {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 属性语法不完整');
          } else {
            attrName += ch;
            if (attrName.length > MAX_XML_NAME_LEN) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 属性名长度超过安全上限');
            }
          }
          break;

        case ST_ATTR_EQ:
          if (isWs(code)) {
            // skip
          } else if (ch === '=') {
            state = ST_ATTR_VAL_START;
          } else {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 属性缺少等号');
          }
          break;

        case ST_ATTR_VAL_START:
          if (isWs(code)) {
            // skip
          } else if (ch === '"' || ch === "'") {
            attrQuote = ch;
            attrVal = '';
            state = ST_ATTR_VAL;
          } else {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 属性值必须使用引号包裹');
          }
          break;

        case ST_ATTR_VAL:
          if (ch === attrQuote) {
            if (Object.hasOwn(attrs, attrName)) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 元素包含重复属性名');
            }
            attrCount += 1;
            if (attrCount > MAX_XML_ATTRS) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 元素属性数量超过安全上限');
            }
            attrs[attrName] = decodeXmlEntities(attrVal);
            attrName = '';
            attrVal = '';
            state = ST_TAG_WS;
          } else if (ch === '<') {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 属性值中不允许出现 < 字符');
          } else {
            attrVal += ch;
            if (attrVal.length > MAX_XML_ATTR_LEN) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 属性值长度超过安全上限');
            }
          }
          break;

        case ST_SELF_CLOSE:
          if (ch === '>') {
            emitOpen(true);
            state = ST_TEXT;
          } else {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 自闭合标签格式无效');
          }
          break;

        case ST_CLOSE_NAME:
          if (ch === '>') {
            emitClose();
            state = ST_TEXT;
          } else if (isWs(code)) {
            state = ST_CLOSE_WS;
          } else if (ch === '<' || ch === '/') {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 闭合标签名无效');
          } else {
            tagName += ch;
            if (tagName.length > MAX_XML_NAME_LEN) {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 闭合标签名长度超限');
            }
          }
          break;

        case ST_CLOSE_WS:
          if (isWs(code)) {
            // skip
          } else if (ch === '>') {
            emitClose();
            state = ST_TEXT;
          } else {
            throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 闭合标签含多余字符');
          }
          break;

        case ST_BANG:
          miscBuf += ch;
          if (miscBuf === '--') {
            seenAnyContent = true;
            miscBuf = '';
            state = ST_COMMENT;
          } else if (miscBuf === '[CDATA[') {
            seenAnyContent = true;
            miscBuf = '';
            state = ST_CDATA;
          } else if ('--'.startsWith(miscBuf) || '[CDATA['.startsWith(miscBuf)) {
            // keep accumulating prefix
          } else {
            // 任何非 <!-- 且非 <![CDATA[ 的 <! 标记（如 <!DOCTYPE / <!ENTITY / <![INCLUDE）一律硬拦截
            throw new OfficeError(400, 'OFFICE_UNSAFE_XML', '禁止包含 DOCTYPE、ENTITY 或非常规 XML 声明');
          }
          break;

        case ST_COMMENT:
          miscBuf += ch;
          if (miscBuf.length > MAX_XML_MISC_LEN) {
            throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 注释长度超过安全上限');
          }
          if (miscBuf.endsWith('-->')) {
            // XML 1.0 注释体内不允许出现 '--'
            if (miscBuf.slice(0, -3).includes('--')) {
              throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 注释格式无效');
            }
            miscBuf = '';
            state = ST_TEXT;
          }
          break;

        case ST_CDATA:
          miscBuf += ch;
          if (miscBuf.length > MAX_XML_MISC_LEN) {
            throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML CDATA 块长度超过安全上限');
          }
          if (miscBuf.endsWith(']]>')) {
            const payload = miscBuf.slice(0, -3);
            miscBuf = '';
            if (stack.length === 0) {
              throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 根元素外不允许 CDATA');
            }
            if (payload && onText) {
              checkStop(onText(payload));
            }
            state = ST_TEXT;
          }
          break;

        case ST_PI:
          miscBuf += ch;
          if (miscBuf.length > MAX_XML_MISC_LEN) {
            throw new OfficeError(400, 'OFFICE_UNSAFE_XML', 'XML 处理指令长度超过安全上限');
          }
          if (miscBuf.endsWith('?>')) {
            const body = miscBuf.slice(0, -2);
            miscBuf = '';
            // 仅允许文档最首部出现一次 <?xml ... ?>，其余全部处理指令（如 <?xml-stylesheet）一律拒收
            if (
              !seenXmlDecl
              && !seenAnyContent
              && !seenRoot
              && /^xml(?:\s|$)/.test(body)
            ) {
              seenXmlDecl = true;
              validateXmlDeclEncoding(body, byteDecoder.bomKind);
              state = ST_TEXT;
            } else {
              throw new OfficeError(400, 'OFFICE_UNSAFE_XML', '禁止包含非法的 XML 处理指令');
            }
          }
          break;

        default:
          throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 解析状态异常');
      }
    }
  };

  return {
    feed(uint8Chunk) {
      if (stopped) return { stop: true };
      checkDeadlineAndSignal(deadline, signal);
      const str = byteDecoder.feed(uint8Chunk);
      processString(str);
      return stopped ? { stop: true } : undefined;
    },
    end() {
      if (stopped) return;
      checkDeadlineAndSignal(deadline, signal);
      const tail = byteDecoder.end();
      processString(tail);
      if (stopped) return;
      flushText();
      if (stopped) return;
      if (state !== ST_TEXT || stack.length !== 0 || !seenRoot) {
        throw new OfficeError(400, 'OFFICE_CORRUPT_ARCHIVE', 'XML 文档未正常闭合或缺少根元素');
      }
    },
    isStopped() {
      return stopped;
    },
  };
}

/**
 * 便捷函数：流式解压并解析单个 ZIP XML 条目；支持主动早停。
 */
export async function parseZipXmlStream(archive, entryOrName, handlers) {
  const parser = createXmlSaxParser({
    ...handlers,
    deadline: archive.deadline,
    signal: archive.signal,
  });
  const res = await archive.streamEntry(entryOrName, (chunk) => parser.feed(chunk));
  if (!res.stoppedEarly && !parser.isStopped()) {
    parser.end();
  }
  return res;
}

/**
 * 规范化 OOXML 关系目标路径（基于部件目录如 `word/` 或 `xl/`，防止 `../` 越界）。
 * 返回 `{ external: true, target }` 或 `{ external: false, partPath }` 或 `null`（越界/非法）。
 */
export function resolveOoxmlRelTarget(baseDir, target, targetMode) {
  const rawTarget = typeof target === 'string' ? target.trim() : '';
  const isExternalMode = typeof targetMode === 'string' && targetMode.toLowerCase() === 'external';
  if (isExternalMode || /^[a-z][a-z0-9+.-]*:/i.test(rawTarget) || rawTarget.startsWith('//')) {
    return { external: true, target: rawTarget };
  }
  if (!rawTarget || rawTarget.includes('\\') || /[\x00-\x1f\x7f]/.test(rawTarget)) {
    return null;
  }
  // 去掉 fragment / query（如内部书签）
  const clean = rawTarget.split(/[?#]/)[0];
  if (!clean) return null;
  const baseSegs = clean.startsWith('/')
    ? []
    : String(baseDir || '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const stack = [...baseSegs];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null; // 越出包根
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;
  return { external: false, partPath: stack.join('/') };
}

/**
 * 解析 `[Content_Types].xml` 并检查宏 ContentType 与目标主部件类型。
 */
export async function parseContentTypes(archive) {
  if (!archive.hasEntry('[Content_Types].xml')) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '文档缺少内容类型清单，非标准 OOXML 文档');
  }
  const overrides = new Map(); // normalized partPath (no leading '/') -> contentType
  const defaults = new Map();  // lower ext -> contentType

  await parseZipXmlStream(archive, '[Content_Types].xml', {
    onOpen({ localName, attrs }) {
      const ct = typeof attrs.ContentType === 'string' ? attrs.ContentType.trim() : '';
      const ctLow = ct.toLowerCase();
      if (
        ctLow.includes('macroenabled')
        || ctLow.includes('vbaproject')
        || ctLow.includes('vbadata')
        || ctLow.includes('macrosheet')
      ) {
        throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '暂不支持包含宏的办公文档，请用默认应用打开');
      }
      if (localName === 'Override') {
        const pn = typeof attrs.PartName === 'string' ? attrs.PartName.trim().replace(/^\/+/, '') : '';
        if (pn && ct) overrides.set(pn, ct);
      } else if (localName === 'Default') {
        const ext = typeof attrs.Extension === 'string' ? attrs.Extension.trim().toLowerCase() : '';
        if (ext && ct) defaults.set(ext, ct);
      }
    },
  });

  return { overrides, defaults };
}

/**
 * 解析 `.rels` 关系表，返回 `Map<id, { id, type, target, targetMode, resolved }>`。
 */
export async function parseOoxmlRels(archive, relsEntryPath, baseDir) {
  const rels = new Map();
  if (!archive.hasEntry(relsEntryPath)) return rels;
  await parseZipXmlStream(archive, relsEntryPath, {
    onOpen({ localName, attrs }) {
      if (localName !== 'Relationship') return;
      const id = typeof attrs.Id === 'string' ? attrs.Id : '';
      const type = typeof attrs.Type === 'string' ? attrs.Type : '';
      const target = typeof attrs.Target === 'string' ? attrs.Target : '';
      const targetMode = typeof attrs.TargetMode === 'string' ? attrs.TargetMode : '';
      if (!id) return;
      rels.set(id, {
        id,
        type,
        target,
        targetMode,
        resolved: resolveOoxmlRelTarget(baseDir, target, targetMode),
      });
    },
  });
  return rels;
}

/** 校验安全 http/https URL（仅返回规范串，拒绝其他协议与非法控制字符）。 */
export function sanitizeHttpHref(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

export { OfficeAbortedError, OfficeError };
