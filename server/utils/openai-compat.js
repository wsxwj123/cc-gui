// r328: OpenAI 兼容代理的零内部依赖纯函数集合（Schema 净化、工具参数安全修复、<think> 状态机、Ollama 适配）。
// 约束：严禁引入任何项目内相对模块（仅允许标准 JS 与 node:* 内置模块），保证常驻 daemon 依赖闭包纯净。
// 注：Ollama 内置模型窗口规则表由调用方传入或通过 context-tokens.js 获取，本模块不反向 import context-tokens.js。

const MAX_SCHEMA_DEPTH = 12;
const MAX_SCHEMA_NODES = 1024;
const MAX_REF_LENGTH = 256;
const MAX_PROPERTIES = 200;
const MAX_REQUIRED = 200;
const MAX_ENUM = 100;
const MAX_BRANCHES = 16;

export const MAX_TOOL_ARGS_UNITS = 256 * 1024;
const MAX_UNWRAP_DEPTH = 2;

const STRIP_SCHEMA_KEYS = new Set([
  '$schema', '$id', '$comment', 'examples', 'readOnly', 'writeOnly', 'deprecated',
  'contentMediaType', 'contentEncoding', 'propertyNames', 'patternProperties',
  'unevaluatedProperties', 'dependentRequired', 'dependentSchemas',
  'if', 'then', 'else', 'nullable', 'additionalProperties', '$defs', 'definitions',
]);

const ALLOWED_FORMATS = new Set([
  'date-time', 'date', 'time', 'email', 'uri', 'uuid', 'ipv4', 'ipv6',
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_JSON_TYPES = new Set([
  'string', 'number', 'integer', 'boolean', 'object', 'array', 'null',
]);

const SAFE_PASS_KEYS = new Set([
  'description', 'title', 'pattern', 'minimum', 'maximum',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'multipleOf', 'uniqueItems',
]);

function isPlainObject(v) {
  return v !== null && !Array.isArray(v) && Object.prototype.toString.call(v) === '[object Object]';
}

function decodeJsonPointerSegment(seg) {
  // RFC 6901：必须先解 ~1 再解 ~0，防止 ~01 被错解为 /
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveLocalRef(ref, root) {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > MAX_REF_LENGTH) return null;
  if (!ref.startsWith('#/$defs/') && !ref.startsWith('#/definitions/')) return null;
  if (!isPlainObject(root)) return null;
  const parts = ref.slice(2).split('/');
  let cur = root;
  for (const rawSeg of parts) {
    const seg = decodeJsonPointerSegment(rawSeg);
    if (DANGEROUS_KEYS.has(seg)) return null;
    if (!isPlainObject(cur) || !Object.hasOwn(cur, seg)) return null;
    cur = cur[seg];
  }
  return isPlainObject(cur) ? cur : null;
}

function inferTypeFromConst(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  if (isPlainObject(val)) return 'object';
  const t = typeof val;
  if (t === 'string' || t === 'boolean') return t;
  if (t === 'number' && Number.isFinite(val)) return 'number';
  return null;
}

function isValueCompatibleWithType(val, type) {
  switch (type) {
    case 'string': return typeof val === 'string';
    case 'number': return typeof val === 'number' && Number.isFinite(val);
    case 'integer': return typeof val === 'number' && Number.isInteger(val);
    case 'boolean': return typeof val === 'boolean';
    case 'null': return val === null;
    case 'object': return isPlainObject(val);
    case 'array': return Array.isArray(val);
    default: return true;
  }
}

function isPureNullSchema(branch) {
  if (!isPlainObject(branch)) return false;
  if (branch.type !== 'null') return false;
  return !branch.properties && !branch.items && !branch.anyOf && !branch.enum;
}

function applyParentDescription(target, parent) {
  if (typeof parent?.description === 'string' && typeof target.description !== 'string') {
    return { ...target, description: parent.description };
  }
  return target;
}

function cleanSchemaNode(node, root, depth, state, ancestors) {
  if (!isPlainObject(node)) return { type: 'object' };
  if (depth > MAX_SCHEMA_DEPTH || state.nodes >= MAX_SCHEMA_NODES) return { type: 'object' };
  if (ancestors.has(node)) return { type: 'object' };

  state.nodes += 1;
  ancestors.add(node);
  try {
    // 1. $ref 优先展开（仅允许本地 #/$defs/... 与 #/definitions/...，防 SSRF 与原型污染）
    if (Object.hasOwn(node, '$ref')) {
      const target = resolveLocalRef(node.$ref, root);
      if (!target || ancestors.has(target)) {
        const fallback = { type: 'object' };
        return applyParentDescription(fallback, node);
      }
      const resolved = cleanSchemaNode(target, root, depth + 1, state, ancestors);
      return applyParentDescription(resolved, node);
    }

    // 2. const 精确转换（const: null 不产生与 type 冲突的 enum: [null]）
    if (Object.hasOwn(node, 'const') && node.const === null) {
      return applyParentDescription({ type: 'null' }, node);
    }

    // 3. allOf 先递归展开/清洗各分支，再仅合并对象分支
    let mergedAllOfProps = null;
    let mergedAllOfReq = [];
    let mergedAllOfDesc = typeof node.description === 'string' ? node.description : undefined;
    let hasAllOfObject = false;
    if (Array.isArray(node.allOf)) {
      const objBranches = [];
      const nonObjBranches = [];
      for (const rawBranch of node.allOf) {
        const cleaned = cleanSchemaNode(rawBranch, root, depth + 1, state, ancestors);
        if (cleaned.type === 'object' || isPlainObject(cleaned.properties)) {
          objBranches.push(cleaned);
        } else {
          nonObjBranches.push(cleaned);
        }
      }
      if (objBranches.length > 0) {
        hasAllOfObject = true;
        mergedAllOfProps = {};
        for (const b of objBranches) {
          if (mergedAllOfDesc === undefined && typeof b.description === 'string') {
            mergedAllOfDesc = b.description;
          }
          if (isPlainObject(b.properties)) {
            for (const [k, v] of Object.entries(b.properties)) {
              if (DANGEROUS_KEYS.has(k)) continue;
              if (Object.keys(mergedAllOfProps).length >= MAX_PROPERTIES && !Object.hasOwn(mergedAllOfProps, k)) {
                break;
              }
              mergedAllOfProps[k] = v;
            }
          }
          if (Array.isArray(b.required)) {
            for (const r of b.required) {
              if (typeof r === 'string') mergedAllOfReq.push(r);
            }
          }
        }
      } else if (
        nonObjBranches.length === 1
        && !isPlainObject(node.properties)
        && node.type !== 'object'
        && !node.anyOf
        && !node.oneOf
      ) {
        return applyParentDescription(nonObjBranches[0], node);
      }
    }

    // 4. anyOf / oneOf 统一规整为 anyOf（超过上限退化为 { type: 'object' }，不静默截断）
    const rawUnion = Array.isArray(node.anyOf)
      ? node.anyOf
      : (Array.isArray(node.oneOf) ? node.oneOf : null);
    if (rawUnion !== null && !isPlainObject(node.properties) && !hasAllOfObject) {
      const cleanedBranches = [];
      let sawNull = false;
      for (const b of rawUnion) {
        if (!isPlainObject(b)) continue;
        const cb = cleanSchemaNode(b, root, depth + 1, state, ancestors);
        if (isPureNullSchema(cb)) { sawNull = true; continue; }
        cleanedBranches.push(cb);
      }
      if (cleanedBranches.length === 0) {
        return applyParentDescription({ type: sawNull ? 'string' : 'object' }, node);
      }
      if (cleanedBranches.length === 1) {
        return applyParentDescription(cleanedBranches[0], node);
      }
      if (cleanedBranches.length > MAX_BRANCHES) {
        return applyParentDescription({ type: 'object' }, node);
      }
      return applyParentDescription({ anyOf: cleanedBranches }, node);
    }

    const out = {};

    // 5. 安全基础字段透传
    for (const [k, v] of Object.entries(node)) {
      if (STRIP_SCHEMA_KEYS.has(k) || DANGEROUS_KEYS.has(k)) continue;
      if (SAFE_PASS_KEYS.has(k)) {
        if (v !== undefined && typeof v !== 'function') out[k] = v;
      }
    }
    if (mergedAllOfDesc !== undefined && typeof out.description !== 'string') {
      out.description = mergedAllOfDesc;
    }

    // 6. format 白名单
    if (typeof node.format === 'string' && ALLOWED_FORMATS.has(node.format)) {
      out.format = node.format;
    }

    // 7. default（剔除 undefined 与函数）
    if (Object.hasOwn(node, 'default') && node.default !== undefined && typeof node.default !== 'function') {
      out.default = node.default;
    }

    // 8. Draft-07 数值型 exclusiveMinimum/exclusiveMaximum 折算；Draft-04 布尔型直接丢弃
    if (typeof node.exclusiveMinimum === 'number' && Number.isFinite(node.exclusiveMinimum) && out.minimum === undefined) {
      out.minimum = node.exclusiveMinimum;
    }
    if (typeof node.exclusiveMaximum === 'number' && Number.isFinite(node.exclusiveMaximum) && out.maximum === undefined) {
      out.maximum = node.exclusiveMaximum;
    }

    // 9. type 收敛
    if (Array.isArray(node.type)) {
      const validList = node.type.filter((t) => typeof t === 'string' && VALID_JSON_TYPES.has(t));
      const nonNull = validList.find((t) => t !== 'null');
      if (nonNull) out.type = nonNull;
      else if (validList.includes('null')) out.type = 'null';
      else out.type = 'string';
    } else if (typeof node.type === 'string' && VALID_JSON_TYPES.has(node.type)) {
      out.type = node.type;
    }

    // 10. const（非 null）与 enum
    if (Object.hasOwn(node, 'const') && node.const !== undefined && typeof node.const !== 'function') {
      if (!out.type) {
        const inferred = inferTypeFromConst(node.const);
        if (inferred) out.type = inferred;
      }
      out.enum = [node.const];
    } else if (Array.isArray(node.enum) && node.enum.length > 0 && node.enum.length <= MAX_ENUM) {
      const filtered = out.type
        ? node.enum.filter((v) => isValueCompatibleWithType(v, out.type))
        : node.enum.slice();
      if (filtered.length > 0) out.enum = filtered;
    }

    // 11. properties 与 required（防原型污染、限键数、剔除孤儿 required）
    if (isPlainObject(node.properties) || hasAllOfObject || out.type === 'object') {
      const props = mergedAllOfProps ? { ...mergedAllOfProps } : {};
      if (isPlainObject(node.properties)) {
        for (const [k, v] of Object.entries(node.properties)) {
          if (DANGEROUS_KEYS.has(k)) continue;
          if (Object.keys(props).length >= MAX_PROPERTIES && !Object.hasOwn(props, k)) break;
          props[k] = cleanSchemaNode(v, root, depth + 1, state, ancestors);
        }
      }
      out.properties = props;
      if (!out.type) out.type = 'object';

      const reqSet = new Set();
      const rawReq = [];
      for (const r of mergedAllOfReq) rawReq.push(r);
      if (Array.isArray(node.required)) {
        for (const r of node.required) rawReq.push(r);
      }
      for (const r of rawReq) {
        if (typeof r !== 'string') continue;
        if (!Object.hasOwn(props, r)) continue;
        if (reqSet.size >= MAX_REQUIRED) break;
        reqSet.add(r);
      }
      if (reqSet.size > 0) out.required = [...reqSet];
    }

    // 12. array.items 与 prefixItems 归一化
    const normalizeTupleItems = (arr) => {
      const cleaned = arr
        .filter((x) => isPlainObject(x))
        .map((x) => cleanSchemaNode(x, root, depth + 1, state, ancestors));
      if (cleaned.length === 1) return cleaned[0];
      if (cleaned.length >= 2 && cleaned.length <= MAX_BRANCHES) return { anyOf: cleaned };
      return { type: 'string' };
    };

    if (Array.isArray(node.prefixItems)) {
      out.items = normalizeTupleItems(node.prefixItems);
      if (!out.type) out.type = 'array';
    } else if (out.type === 'array' || Object.hasOwn(node, 'items')) {
      if (isPlainObject(node.items)) {
        out.items = cleanSchemaNode(node.items, root, depth + 1, state, ancestors);
      } else if (Array.isArray(node.items)) {
        out.items = normalizeTupleItems(node.items);
      } else if (out.type === 'array') {
        out.items = { type: 'string' };
      }
    }

    // 13. 若原节点同时有 properties/allOf 且也带 anyOf/oneOf，上面已优先保留对象定义
    if (Object.keys(out).length === 0) {
      return { type: 'object' };
    }
    return out;
  } finally {
    ancestors.delete(node);
  }
}

export function sanitizeToolSchema(schema) {
  if (!isPlainObject(schema)) return { type: 'object', properties: {} };
  const state = { nodes: 0 };
  const ancestors = new Set();
  const cleaned = cleanSchemaNode(schema, schema, 0, state, ancestors);
  if (!isPlainObject(cleaned) || cleaned.type !== 'object' || !isPlainObject(cleaned.properties)) {
    const out = { type: 'object', properties: {} };
    if (typeof cleaned?.description === 'string') out.description = cleaned.description;
    else if (typeof schema.description === 'string') out.description = schema.description;
    return out;
  }
  return cleaned;
}

// ── 工具调用参数确定性安全修复（绝不补齐未闭合结构）──────────────────────────────

function isWsChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

// 单趟引号/转义感知尾逗号剥除：仅删字符串外部紧邻 } 或 ] 的单个逗号，保留连续双逗号（如 {"a":1,,}）。
function stripTrailingCommasLinear(src) {
  const out = [];
  let inString = false;
  let escaped = false;
  let lastSig = '';
  let changed = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        lastSig = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      escaped = false;
      out.push(ch);
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < src.length && isWsChar(src[j])) j += 1;
      const next = j < src.length ? src[j] : '';
      if ((next === '}' || next === ']') && lastSig !== ',' && lastSig !== '{' && lastSig !== '[') {
        changed = true;
        continue;
      }
    }
    out.push(ch);
    if (!isWsChar(ch)) lastSig = ch;
  }
  return changed ? out.join('') : src;
}

// 仅剥离整体包裹且完整闭合的 Markdown 代码围栏（```json / ```），不允许围栏外夹带任意文字。
function unwrapCompleteCodeFence(trimmed) {
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```')) return null;
  const firstNl = trimmed.indexOf('\n');
  if (firstNl === -1) return null;
  const openLine = trimmed.slice(0, firstNl).replace(/\r$/, '');
  if (!/^```(?:json)?[ \t]*$/i.test(openLine)) return null;
  const afterOpen = trimmed.slice(firstNl + 1);
  const closePos = afterOpen.length - 3;
  // 要求闭合围栏位于独立末行（前面仅允许水平空白，再往前为换行）
  let k = closePos - 1;
  while (k >= 0 && (afterOpen[k] === ' ' || afterOpen[k] === '\t')) k -= 1;
  if (k < 0 || afterOpen[k] !== '\n') return null;
  const contentEnd = k > 0 && afterOpen[k - 1] === '\r' ? k - 1 : k;
  return afterOpen.slice(0, contentEnd);
}

function parseToolArgsLayer(text, unwrapDepth, methods) {
  if (text.length > MAX_TOOL_ARGS_UNITS) {
    return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_too_large' };
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_empty_after_unwrap' };
  }

  let parsedOk = false;
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
    parsedOk = true;
  } catch {
    parsedOk = false;
  }

  if (parsedOk) {
    if (isPlainObject(parsed)) {
      return {
        ok: true,
        value: parsed,
        repaired: methods.length > 0,
        method: methods.length > 0 ? methods[methods.length - 1] : 'direct',
        error: null,
      };
    }
    if (typeof parsed === 'string') {
      if (unwrapDepth >= MAX_UNWRAP_DEPTH) {
        return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_unwrap_limit' };
      }
      return parseToolArgsLayer(parsed, unwrapDepth + 1, [...methods, 'double_encoded']);
    }
    return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_not_object' };
  }

  const fenced = unwrapCompleteCodeFence(trimmed);
  if (fenced !== null) {
    if (unwrapDepth >= MAX_UNWRAP_DEPTH) {
      return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_unwrap_limit' };
    }
    return parseToolArgsLayer(fenced, unwrapDepth + 1, [...methods, 'code_fence']);
  }

  const noComma = stripTrailingCommasLinear(trimmed);
  if (noComma !== trimmed) {
    try {
      const p2 = JSON.parse(noComma);
      if (isPlainObject(p2)) {
        return { ok: true, value: p2, repaired: true, method: 'trailing_comma', error: null };
      }
      if (typeof p2 === 'string' && unwrapDepth < MAX_UNWRAP_DEPTH) {
        return parseToolArgsLayer(p2, unwrapDepth + 1, [...methods, 'trailing_comma', 'double_encoded']);
      }
      return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_not_object' };
    } catch {
      return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_invalid_json' };
    }
  }

  return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_invalid_json' };
}

export function repairToolArgumentsJson(raw, opts = {}) {
  const { finishReason = null, streamAborted = false } = opts || {};
  if (streamAborted === true || finishReason === 'length' || finishReason === 'max_tokens') {
    return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_truncated' };
  }
  if (typeof raw === 'string' && raw.length > MAX_TOOL_ARGS_UNITS) {
    return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_too_large' };
  }
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, value: {}, repaired: raw !== '{}', method: 'empty', error: null };
  }
  if (isPlainObject(raw)) {
    let serializedLen;
    try { serializedLen = JSON.stringify(raw).length; } catch {
      return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_invalid_json' };
    }
    if (serializedLen > MAX_TOOL_ARGS_UNITS) {
      return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_too_large' };
    }
    return { ok: true, value: raw, repaired: false, method: 'direct', error: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, value: null, repaired: false, method: 'none', error: 'tool_args_not_object' };
  }
  return parseToolArgsLayer(raw, 0, []);
}

// ── <think> / </think> 流式与非流式同源解析器（纯整型计数代码保护）──────────────────

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';
const MAX_TAG_PENDING = 16;
const MAX_LINE_START_BUF = 32;
const MAX_FENCE_INFO_BUF = 4096;

function isThinkTagPrefix(buf) {
  if (!buf || buf.length > MAX_TAG_PENDING) return false;
  const low = buf.toLowerCase();
  return OPEN_TAG.startsWith(low) || CLOSE_TAG.startsWith(low);
}

export function createThinkTagParser() {
  let inThink = false;
  let thinkHasNonWs = false;
  let pendingThinking = '';

  let atLineStart = true;
  let lineStartBuf = '';      // 行首 0-3 空格 + 连续 ` 或 ~（≤32）
  let lineStartSpaces = 0;
  let lineStartFenceChar = '';
  let lineStartFenceLen = 0;

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  // 等待围栏开启行读完 \n 再判定 info string 是否含反引号（CommonMark）
  let fenceInfoPhase = false;
  let fenceInfoChar = '';
  let fenceInfoLen = 0;
  let fenceInfoBuf = '';
  let fenceInfoHasBacktick = false;

  // 在围栏内探测闭合行
  let fenceClosePhase = false;
  let fenceCloseOnlyWs = true;
  let fenceCloseSeenWsAfterFence = false;

  // 行内反引号跨度（仅存整型计数，零长行 O(n^2)）
  let inInlineCode = false;
  let inlineTickLen = 0;
  let tickRunLen = 0;
  let pendingBlankLine = false;

  let tagPending = '';

  let events = [];

  const pushMergedEvent = (kind, str) => {
    if (!str) return;
    const prev = events[events.length - 1];
    if (prev && prev.type === kind) prev.text += str;
    else events.push({ type: kind, text: str });
  };

  const emitRaw = (kind, str) => {
    if (!str) return;
    if (kind === 'text') {
      pushMergedEvent('text', str);
      return;
    }
    if (thinkHasNonWs) {
      pushMergedEvent('thinking', str);
      return;
    }
    pendingThinking += str;
    if (/\S/.test(str)) {
      thinkHasNonWs = true;
      pushMergedEvent('thinking', pendingThinking);
      pendingThinking = '';
    }
  };

  const emitCurrent = (str) => emitRaw(inThink ? 'thinking' : 'text', str);

  const resetInlineCode = () => {
    inInlineCode = false;
    inlineTickLen = 0;
    tickRunLen = 0;
  };

  const resetLineStartProbe = () => {
    lineStartBuf = '';
    lineStartSpaces = 0;
    lineStartFenceChar = '';
    lineStartFenceLen = 0;
    fenceClosePhase = false;
    fenceCloseOnlyWs = true;
    fenceCloseSeenWsAfterFence = false;
  };

  const finalizeTickRun = () => {
    if (tickRunLen === 0) return;
    const k = tickRunLen;
    tickRunLen = 0;
    if (!inInlineCode) {
      inInlineCode = true;
      inlineTickLen = k;
    } else if (k === inlineTickLen) {
      inInlineCode = false;
      inlineTickLen = 0;
    }
  };

  const flushTagPendingAsLiteral = () => {
    if (!tagPending) return;
    const s = tagPending;
    tagPending = '';
    emitCurrent(s);
  };

  const flushLineStartAsLiteral = () => {
    if (!lineStartBuf) return;
    const s = lineStartBuf;
    const fc = lineStartFenceChar;
    const fl = lineStartFenceLen;
    resetLineStartProbe();
    emitCurrent(s);
    if (!inFence && fc === '`') {
      tickRunLen += fl;
      finalizeTickRun();
    }
  };

  const flushFenceInfoAsLiteral = () => {
    if (!fenceInfoPhase) return;
    const buf = fenceInfoBuf;
    fenceInfoPhase = false;
    fenceInfoChar = '';
    fenceInfoLen = 0;
    fenceInfoBuf = '';
    fenceInfoHasBacktick = false;
    // 作为普通正文逐字符喂入（绕过 fenceInfoPhase 防止死循环），确保内部 `<think>` / 行内反引号语义不丢
    atLineStart = false;
    for (let i = 0; i < buf.length; i += 1) {
      processNonLineStartChar(buf[i]);
    }
  };

  const flushLineProbesForSwitch = () => {
    if (fenceInfoPhase) {
      const buf = fenceInfoBuf;
      fenceInfoPhase = false;
      fenceInfoChar = '';
      fenceInfoLen = 0;
      fenceInfoBuf = '';
      fenceInfoHasBacktick = false;
      emitCurrent(buf);
    }
    if (lineStartBuf) {
      const s = lineStartBuf;
      resetLineStartProbe();
      emitCurrent(s);
    }
    flushTagPendingAsLiteral();
  };

  const closeThinkState = () => {
    // 丢弃尚未见到非空白字符的纯空白思考
    pendingThinking = '';
    thinkHasNonWs = false;
    inThink = false;
    resetInlineCode();
    resetLineStartProbe();
    atLineStart = true; // 紧贴 </think> 后的位置视为新行首，以便识别紧接的代码围栏
    pendingBlankLine = false;
  };

  const openThinkState = () => {
    inThink = true;
    thinkHasNonWs = false;
    pendingThinking = '';
    resetInlineCode();
    resetLineStartProbe();
    atLineStart = true;
    pendingBlankLine = false;
  };

  const handleTagChar = (ch) => {
    if (tagPending) {
      const candidate = tagPending + ch;
      if (candidate.toLowerCase() === OPEN_TAG) {
        tagPending = '';
        if (!inThink) {
          openThinkState();
        } else {
          emitCurrent(candidate);
        }
        return true;
      }
      if (candidate.toLowerCase() === CLOSE_TAG) {
        tagPending = '';
        if (inThink) {
          closeThinkState();
        } else {
          emitCurrent(candidate);
        }
        return true;
      }
      if (isThinkTagPrefix(candidate)) {
        tagPending = candidate;
        return true;
      }
      // 非目标标签立即直通吐出，并继续以当前字符判定
      const flush = tagPending;
      tagPending = '';
      emitCurrent(flush);
      if (ch === '<') {
        tagPending = '<';
        return true;
      }
      return false;
    }
    if (ch === '<') {
      tagPending = '<';
      return true;
    }
    return false;
  };

  const processNonLineStartChar = (ch) => {
    if (inFence) {
      emitCurrent(ch);
      if (ch === '\n') {
        atLineStart = true;
        resetLineStartProbe();
      }
      return;
    }

    if (ch === '`') {
      flushTagPendingAsLiteral();
      tickRunLen += 1;
      emitCurrent('`');
      pendingBlankLine = false;
      return;
    }

    if (tickRunLen > 0) finalizeTickRun();

    if (ch === '\n') {
      flushTagPendingAsLiteral();
      if (!inThink && pendingBlankLine) {
        // 正文中遇到空行（\n\n），复位未闭合行内反引号跨度
        resetInlineCode();
      }
      pendingBlankLine = true;
      emitCurrent('\n');
      atLineStart = true;
      resetLineStartProbe();
      return;
    }

    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      pendingBlankLine = false;
    }

    if (inInlineCode) {
      emitCurrent(ch);
      return;
    }

    if (!handleTagChar(ch)) {
      emitCurrent(ch);
    }
  };

  const processChar = (ch) => {
    // 1. 正在等待围栏开启行读完 \n
    if (fenceInfoPhase) {
      fenceInfoBuf += ch;
      if (ch === '`') fenceInfoHasBacktick = true;
      if (ch === '\n') {
        const isBacktickFence = fenceInfoChar === '`';
        const valid = !isBacktickFence || !fenceInfoHasBacktick;
        const buf = fenceInfoBuf;
        const fc = fenceInfoChar;
        const fl = fenceInfoLen;
        fenceInfoPhase = false;
        fenceInfoChar = '';
        fenceInfoLen = 0;
        fenceInfoBuf = '';
        fenceInfoHasBacktick = false;
        if (valid) {
          emitCurrent(buf);
          inFence = true;
          fenceChar = fc;
          fenceLen = fl;
          resetInlineCode();
          atLineStart = true;
          resetLineStartProbe();
        } else {
          // info string 含反引号，不是围栏开启行；退回普通行内处理
          atLineStart = false;
          for (let i = 0; i < buf.length; i += 1) {
            processNonLineStartChar(buf[i]);
          }
        }
        return;
      }
      if (fenceInfoBuf.length > MAX_FENCE_INFO_BUF) {
        flushFenceInfoAsLiteral();
      }
      return;
    }

    // 2. 在围栏内且位于行首探测闭合围栏
    if (inFence && atLineStart) {
      if (fenceClosePhase) {
        if (ch === '\n') {
          const shouldClose = fenceCloseOnlyWs;
          emitCurrent(lineStartBuf + '\n');
          resetLineStartProbe();
          if (shouldClose) {
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
            resetInlineCode();
          }
          atLineStart = true;
          return;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          fenceCloseSeenWsAfterFence = true;
          lineStartBuf += ch;
          if (lineStartBuf.length >= MAX_LINE_START_BUF) {
            const s = lineStartBuf;
            lineStartBuf = '';
            emitCurrent(s);
          }
          return;
        }
        if (fenceCloseOnlyWs && !fenceCloseSeenWsAfterFence && ch === fenceChar) {
          lineStartFenceLen += 1;
          lineStartBuf += ch;
          if (lineStartBuf.length >= MAX_LINE_START_BUF) {
            // 超长闭合符依然只计长度，不依赖被清空的 lineStartBuf
            emitCurrent(lineStartBuf);
            lineStartBuf = '';
          }
          return;
        }
        // 非空白尾随语言标签 → 不是合法闭合围栏
        fenceCloseOnlyWs = false;
        const s = lineStartBuf;
        resetLineStartProbe();
        atLineStart = false;
        emitCurrent(s + ch);
        return;
      }

      if (lineStartFenceLen === 0 && (ch === ' ' && lineStartSpaces < 3)) {
        lineStartSpaces += 1;
        lineStartBuf += ch;
        return;
      }
      if (ch === fenceChar && lineStartBuf.length < MAX_LINE_START_BUF) {
        lineStartFenceLen += 1;
        lineStartBuf += ch;
        if (lineStartFenceLen >= fenceLen) {
          fenceClosePhase = true;
          fenceCloseOnlyWs = true;
          fenceCloseSeenWsAfterFence = false;
        }
        return;
      }
      // 围栏内普通行
      const s = lineStartBuf;
      resetLineStartProbe();
      atLineStart = false;
      emitCurrent(s);
      processNonLineStartChar(ch);
      return;
    }

    // 3. 非围栏内且位于行首：探测开启围栏（0-3 空格 + 3+ 个连续 ` 或 ~）
    if (!inFence && atLineStart) {
      if (lineStartFenceLen === 0 && ch === ' ' && lineStartSpaces < 3) {
        lineStartSpaces += 1;
        lineStartBuf += ch;
        return;
      }
      if (lineStartFenceLen === 0 && (ch === '`' || ch === '~') && !inInlineCode) {
        lineStartFenceChar = ch;
        lineStartFenceLen = 1;
        lineStartBuf += ch;
        return;
      }
      if (lineStartFenceLen > 0 && ch === lineStartFenceChar) {
        if (lineStartBuf.length < MAX_LINE_START_BUF) {
          lineStartFenceLen += 1;
          lineStartBuf += ch;
          return;
        }
        // 超过探测缓冲上限，退回普通字面输出
        flushLineStartAsLiteral();
        atLineStart = false;
        processNonLineStartChar(ch);
        return;
      }
      if (lineStartFenceLen >= 3) {
        // 进入开启行等待换行阶段
        fenceInfoPhase = true;
        fenceInfoChar = lineStartFenceChar;
        fenceInfoLen = lineStartFenceLen;
        fenceInfoBuf = lineStartBuf;
        fenceInfoHasBacktick = false;
        resetLineStartProbe();
        atLineStart = false;
        processChar(ch);
        return;
      }
      // 不是围栏开启行，按到达顺序冲刷行首缓冲并继续普通处理
      const s = lineStartBuf;
      const fc = lineStartFenceChar;
      const fl = lineStartFenceLen;
      resetLineStartProbe();
      atLineStart = false;
      if (s) {
        emitCurrent(s);
        if (fc === '`') {
          tickRunLen += fl;
          if (ch !== '`') finalizeTickRun();
        } else if (s.trim() === '' && (ch === '\n' || ch === '\r')) {
          // 仅含空格的空行（含 CRLF 形态 \r\n  \r\n）保留 pendingBlankLine 状态
        } else {
          pendingBlankLine = false;
        }
      }
      if (ch === '\r' && (!s || s.trim() === '') && fc === '') {
        emitCurrent('\r');
        atLineStart = true;
        resetLineStartProbe();
        return;
      }
      if (ch === '\n' && s && s.trim() === '') {
        // 保留 pendingBlankLine 状态以识别 `\n   \n`
        if (!inThink && pendingBlankLine) resetInlineCode();
        pendingBlankLine = true;
        emitCurrent('\n');
        atLineStart = true;
        resetLineStartProbe();
        return;
      }
      processNonLineStartChar(ch);
      return;
    }

    processNonLineStartChar(ch);
  };

  const drainEvents = () => {
    if (events.length === 0) return [];
    const out = events;
    events = [];
    return out;
  };

  return {
    push(text) {
      if (!text) return [];
      const s = String(text);
      for (let i = 0; i < s.length; i += 1) {
        processChar(s[i]);
      }
      return drainEvents();
    },
    flushPendingAsLiteral() {
      // delta.reasoning_content 切入前：按到达顺序冲刷未决行首围栏缓冲（≤32）与半截标签缓冲（≤16），再切入思考
      flushLineProbesForSwitch();
      return drainEvents();
    },
    flush() {
      if (tickRunLen > 0) finalizeTickRun();
      flushLineProbesForSwitch();
      // 未闭合 <think>：若仍处于思考态，非空白内容已随 emitRaw 发出；纯空白丢弃
      pendingThinking = '';
      thinkHasNonWs = false;
      return drainEvents();
    },
    isInsideThink() {
      return inThink;
    },
  };
}

export function splitThinkTags(text) {
  const parser = createThinkTagParser();
  const raw = [...parser.push(text), ...parser.flush()];
  const merged = [];
  for (const ev of raw) {
    if (!ev || !ev.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === ev.type) prev.text += ev.text;
    else merged.push({ type: ev.type, text: ev.text });
  }
  return merged;
}

// ── Ollama 识别与 num_ctx 计算 ────────────────────────────────────────────────

export function isOllamaUpstream(up) {
  if (!up || typeof up !== 'object') return false;
  if (up.providerKind === 'ollama') return true;
  if (typeof up.baseURL !== 'string' || !up.baseURL.trim()) return false;
  let url;
  try { url = new URL(up.baseURL); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.port === '11434') return true;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (isLoopback && /(?:^|\/)ollama(?:\/|$)/i.test(url.pathname)) return true;
  return false;
}

export function normalizeOllamaChatUrl(baseURL) {
  const clean = String(baseURL || '').trim().replace(/\/+$/, '');
  const stripped = clean.replace(/(?:\/api\/chat|\/v1\/chat\/completions|\/v1|\/api)$/i, '');
  return `${stripped}/api/chat`;
}

export function resolveOllamaNumCtx(model, up, explicitOptions, resolveRuleWindowFn) {
  const exp = explicitOptions?.num_ctx;
  if (Number.isInteger(exp) && exp > 0) return exp;

  const bareModel = String(model || '').replace(/\[1m\]/i, '');
  const cw = Number(up?.contextWindow);
  if (up?.contextWindow !== null && up?.contextWindow !== undefined && up?.contextWindow !== '' && Number.isFinite(cw) && cw > 0) {
    return Math.min(1_000_000, Math.max(4096, Math.floor(cw)));
  }

  const mw = up?.modelWindows;
  if (mw && typeof mw === 'object' && Object.hasOwn(mw, bareModel)) {
    const rawVal = mw[bareModel];
    const v = Number(rawVal);
    if (rawVal !== null && rawVal !== undefined && rawVal !== '' && Number.isFinite(v) && v > 0) {
      return Math.min(131_072, Math.max(4096, Math.floor(v)));
    }
  }

  if (typeof resolveRuleWindowFn === 'function') {
    const rw = Number(resolveRuleWindowFn(bareModel, null));
    if (Number.isFinite(rw) && rw > 0) {
      return Math.min(131_072, Math.max(8192, Math.floor(rw)));
    }
  }

  return 32_768;
}

export function isOllamaModelNotFound404(text, contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  const isJson = ct === 'application/json' || ct.endsWith('+json');
  if (!isJson) return false;
  let obj = null;
  try { obj = JSON.parse(String(text || '')); } catch { return false; }
  const msg = String(obj?.error?.message ?? obj?.error ?? obj?.message ?? '').toLowerCase();
  return /\bmodel\b/.test(msg) && (msg.includes('not found') || msg.includes('pull') || msg.includes('does not exist'));
}

const STRIP_NUM_CTX_RE = /(?:unknown|unsupported|unrecognized|unexpected)\s+(?:parameter|field|property)[^.\n]{0,40}\b(?:options|num_ctx)\b|\bnum_ctx\b[^.\n]{0,30}\b(?:not supported|unknown|invalid)/i;

export function shouldStripOllamaNumCtx(status, text) {
  if (status !== 400 && status !== 422) return false;
  return STRIP_NUM_CTX_RE.test(String(text || ''));
}
