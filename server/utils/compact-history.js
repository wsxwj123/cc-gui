// r398 M3: 远程历史语义投影瘦身（?compact=1）纯函数模块。
// 设计原则：
//   - 纯函数，严禁原地修改输入对象（parsedSessionCache 永远只缓存原始未投影数据）；
//   - 未传 compact 或 compact=0 不调用本模块，保持 100% 原样零 _truncated；
//   - 截断阈值 1024 UTF-16 码元，严格守护高低代理对（0xD800..0xDBFF 不劈裂）；
//   - 11 个关键元字段键名永不删（其超长字符串值仍按 1024 安全截断）；
//   - 递归深度 <= 3、单数组 <= 30 项，且处理后 input 序列化 > 4096 UTF-8 字节触发标量元字段 + _preview 兜底；
//   - result.images 内联 Base64 总字符 > 65536 置 [] 并标 _omittedImages；凡 result._truncated === true 恒附 _fullBytes；
//   - 状态工具白名单与正文/thinking/统计汇总/turnIndex 100% 豁免原样保留。

export const COMPACT_TEXT_LIMIT = 1024;
export const COMPACT_ARRAY_MAX_ITEMS = 30;
export const COMPACT_MAX_DEPTH = 3;
export const COMPACT_INPUT_MAX_BYTES = 4096;
export const COMPACT_INLINE_IMAGE_MAX_CHARS = 65536;

export const KEY_META_FIELDS = Object.freeze([
  'file_path',
  'path',
  'command',
  'description',
  'pattern',
  'glob',
  'offset',
  'limit',
  'replace_all',
  'url',
  'query',
]);

export const EXEMPT_STATE_TOOL_NAMES = Object.freeze(new Set([
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'ExitPlanMode',
  'EnterPlanMode',
  'AskUserQuestion',
]));

function safeJsonStringify(value) {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s : '';
  } catch {
    return String(value ?? '');
  }
}

function setOwnProp(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

/**
 * 按 UTF-16 码元上限安全截断字符串，严禁在 UTF-16 高低代理对中间劈裂：
 * 若第 maxUnits 个码元（索引 maxUnits - 1）落入高代理区 0xD800..0xDBFF，则退至 maxUnits - 1。
 */
export function truncateUtf16Safe(str, maxUnits = COMPACT_TEXT_LIMIT) {
  if (typeof str !== 'string') return str;
  const limit = Number.isInteger(maxUnits) && maxUnits >= 0 ? maxUnits : COMPACT_TEXT_LIMIT;
  if (limit === 0) return '';
  if (str.length <= limit) return str;
  let end = limit;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

/**
 * 对非豁免工具的 input 执行递归深度/数组长度/字符串长度投影，以及 4096 字节总序列化兜底。
 * 不修改原始 input 对象。
 */
export function compactToolInput(input) {
  if (input === null || input === undefined) {
    return { input, truncated: false };
  }
  if (typeof input === 'string') {
    if (input.length <= COMPACT_TEXT_LIMIT) {
      return { input, truncated: false };
    }
    const rawJson = safeJsonStringify(input);
    return {
      input: truncateUtf16Safe(input, COMPACT_TEXT_LIMIT),
      truncated: true,
      fullChars: rawJson.length,
      fullBytes: Buffer.byteLength(rawJson, 'utf8'),
    };
  }
  if (typeof input !== 'object') {
    return { input, truncated: false };
  }

  let truncated = false;

  const walk = (val, depth) => {
    if (typeof val === 'string') {
      if (val.length > COMPACT_TEXT_LIMIT) {
        truncated = true;
        return truncateUtf16Safe(val, COMPACT_TEXT_LIMIT);
      }
      return val;
    }
    if (val === null || val === undefined || typeof val !== 'object') {
      return val;
    }
    if (Array.isArray(val)) {
      if (depth >= COMPACT_MAX_DEPTH) {
        if (val.length === 0) return val;
        truncated = true;
        return truncateUtf16Safe(safeJsonStringify(val), COMPACT_TEXT_LIMIT);
      }
      const overLen = val.length > COMPACT_ARRAY_MAX_ITEMS;
      if (overLen) truncated = true;
      const take = overLen ? COMPACT_ARRAY_MAX_ITEMS : val.length;
      let changed = overLen;
      const out = new Array(take);
      for (let i = 0; i < take; i += 1) {
        const nextItem = walk(val[i], depth + 1);
        if (nextItem !== val[i]) changed = true;
        out[i] = nextItem;
      }
      return changed ? out : val;
    }
    const keys = Object.keys(val);
    if (depth >= COMPACT_MAX_DEPTH) {
      if (keys.length === 0) return val;
      truncated = true;
      return truncateUtf16Safe(safeJsonStringify(val), COMPACT_TEXT_LIMIT);
    }
    let changed = false;
    const out = {};
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const origV = val[k];
      const nextV = walk(origV, depth + 1);
      if (nextV !== origV) changed = true;
      setOwnProp(out, k, nextV);
    }
    return changed ? out : val;
  };

  let finalInput = walk(input, 0);
  const nextJson = safeJsonStringify(finalInput);
  const nextBytes = Buffer.byteLength(nextJson, 'utf8');

  if (nextBytes > COMPACT_INPUT_MAX_BYTES) {
    truncated = true;
    const rawJson = safeJsonStringify(input);
    const fallback = {};
    const keptScalarKeys = new Set();

    if (!Array.isArray(input)) {
      for (const k of KEY_META_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(input, k)) continue;
        const v = input[k];
        if (typeof v === 'string') {
          setOwnProp(fallback, k, truncateUtf16Safe(v, COMPACT_TEXT_LIMIT));
          keptScalarKeys.add(k);
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          setOwnProp(fallback, k, v);
          keptScalarKeys.add(k);
        }
      }
    }

    let previewSource = rawJson;
    if (!Array.isArray(input)) {
      const restObj = {};
      let hasRest = false;
      for (const k of Object.keys(input)) {
        if (keptScalarKeys.has(k)) continue;
        setOwnProp(restObj, k, input[k]);
        hasRest = true;
      }
      if (hasRest) {
        previewSource = safeJsonStringify(restObj);
      }
    }

    let preview = truncateUtf16Safe(previewSource, COMPACT_TEXT_LIMIT);
    fallback._preview = preview;
    // 若含大量多字节 UTF-8 字符导致兜底对象仍超 4096B，按安全代理对边界收缩 _preview（保留已选关键元字段）
    while (preview.length > 0 && Buffer.byteLength(safeJsonStringify(fallback), 'utf8') > COMPACT_INPUT_MAX_BYTES) {
      const over = Buffer.byteLength(safeJsonStringify(fallback), 'utf8') - COMPACT_INPUT_MAX_BYTES;
      const step = Math.max(1, Math.ceil(over / 2));
      preview = truncateUtf16Safe(preview, Math.max(0, preview.length - step));
      fallback._preview = preview;
    }
    finalInput = fallback;
    return {
      input: finalInput,
      truncated: true,
      fullChars: rawJson.length,
      fullBytes: Buffer.byteLength(rawJson, 'utf8'),
    };
  }

  if (!truncated) {
    return { input, truncated: false };
  }

  const rawJson = safeJsonStringify(input);
  return {
    input: finalInput,
    truncated: true,
    fullChars: rawJson.length,
    fullBytes: Buffer.byteLength(rawJson, 'utf8'),
  };
}

/**
 * 对非豁免工具的 result 执行文本（> 1024 码元）与内联 Base64 图片（总字符 > 65536）投影。
 * 凡 result._truncated === true（含纯内联图片无文本时）一律附带 result._fullBytes。
 * 不修改原始 result 对象。
 */
export function compactToolResult(result) {
  if (!result || typeof result !== 'object') {
    return { result, truncated: false };
  }

  const hasStringContent = typeof result.content === 'string';
  const textTruncated = hasStringContent && result.content.length > COMPACT_TEXT_LIMIT;

  const hasImages = Array.isArray(result.images) && result.images.length > 0;
  let totalImageChars = 0;
  if (hasImages) {
    for (const img of result.images) {
      if (img && typeof img.data === 'string') {
        totalImageChars += img.data.length;
      }
    }
  }
  const imagesTruncated = hasImages && totalImageChars > COMPACT_INLINE_IMAGE_MAX_CHARS;

  if (!textTruncated && !imagesTruncated) {
    return { result, truncated: false };
  }

  const origFullBytes = hasStringContent ? Buffer.byteLength(result.content, 'utf8') : 0;
  const nextResult = { ...result };
  if (textTruncated) {
    nextResult.content = truncateUtf16Safe(result.content, COMPACT_TEXT_LIMIT);
    nextResult._fullChars = result.content.length;
  }
  if (imagesTruncated) {
    nextResult.images = [];
    nextResult._omittedImages = result.images.length;
  }
  nextResult._truncated = true;
  nextResult._fullBytes = origFullBytes;
  return { result: nextResult, truncated: true };
}

/**
 * 对单条工具调用对象执行语义投影；状态工具白名单原样返回。
 */
export function compactToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return toolCall;
  if (EXEMPT_STATE_TOOL_NAMES.has(toolCall.name)) return toolCall;

  const inputRes = compactToolInput(toolCall.input);
  const resultRes = compactToolResult(toolCall.result);

  if (!inputRes.truncated && !resultRes.truncated) {
    return toolCall;
  }

  const next = { ...toolCall };
  if (inputRes.truncated) {
    next.input = inputRes.input;
    next._inputTruncated = true;
    next._inputFullChars = inputRes.fullChars;
    next._inputFullBytes = inputRes.fullBytes;
  }
  if (resultRes.truncated) {
    next.result = resultRes.result;
  }
  next._truncated = true;
  return next;
}

/**
 * 对单条历史消息执行语义投影：仅处理 turn 的 toolCalls / blocks 内工具调用，
 * 并通过 WeakMap 保持同一 turn 内 toolCalls 与 blocks.toolCall 引用一致。
 * 正文 text / thinking / usage / turnMetrics / apiError 等 100% 原样保留。
 */
export function compactMessage(message) {
  if (!message || typeof message !== 'object' || message.type !== 'turn') {
    return message;
  }
  const hasToolCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
  const hasBlocks = Array.isArray(message.blocks) && message.blocks.length > 0;
  if (!hasToolCalls && !hasBlocks) return message;

  const mapped = new WeakMap();
  const projectTc = (tc) => {
    if (!tc || typeof tc !== 'object') return tc;
    if (mapped.has(tc)) return mapped.get(tc);
    const next = compactToolCall(tc);
    mapped.set(tc, next);
    return next;
  };

  let changed = false;
  let nextToolCalls = message.toolCalls;
  if (hasToolCalls) {
    let tcChanged = false;
    const out = message.toolCalls.map((tc) => {
      const next = projectTc(tc);
      if (next !== tc) tcChanged = true;
      return next;
    });
    if (tcChanged) {
      nextToolCalls = out;
      changed = true;
    }
  }

  let nextBlocks = message.blocks;
  if (hasBlocks) {
    let blkChanged = false;
    const out = message.blocks.map((blk) => {
      if (!blk || blk.type !== 'tool_use' || !blk.toolCall) return blk;
      const nextTc = projectTc(blk.toolCall);
      if (nextTc === blk.toolCall) return blk;
      blkChanged = true;
      return { ...blk, toolCall: nextTc };
    });
    if (blkChanged) {
      nextBlocks = out;
      changed = true;
    }
  }

  if (!changed) return message;
  return {
    ...message,
    toolCalls: nextToolCalls,
    blocks: nextBlocks,
  };
}

/**
 * 对当前页消息数组执行语义投影（纯函数，不修改原数组及元素）。
 */
export function compactMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  let changed = false;
  const out = messages.map((m) => {
    const next = compactMessage(m);
    if (next !== m) changed = true;
    return next;
  });
  return changed ? out : messages;
}
