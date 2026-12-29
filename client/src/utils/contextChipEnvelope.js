// r347: CGUI_CTX_V1 防逃逸双通道结构化上下文信封序列化、32 KiB 数学硬顶预算器、反解析与三态无损往返（零 React 依赖）
import {
  CHIP_KIND_SPEC,
  CONTEXT_CHIP_LIMITS,
  VALID_CHIP_KINDS,
  basenameCrossPlatform,
  createContextChipId,
  jsonEscapeSafe,
  normalizeContextChip,
  normalizePathForCompare,
  sanitizeChipStyles,
  sanitizeLoneSurrogates,
  truncateByEscapedUtf8Bytes,
  utf8ByteLength,
} from './contextChips.js';

export const CTX_ENVELOPE_START = '<<<CGUI_CTX_V1>>>';
export const CTX_ENVELOPE_META = '<<<CGUI_CTX_META_JSON>>>';
export const CTX_ENVELOPE_END = '<<<END_CGUI_CTX_V1>>>';
export const ZWSP_GUARD = '\u200b';

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NEUTRALIZE_MARKER_RE = /<<<((?:END_)?CGUI_CTX_)/gi;

function neutralizeEnvelopeMarkers(str) {
  return sanitizeLoneSurrogates(String(str || '')).replace(NEUTRALIZE_MARKER_RE, '‹‹‹$1');
}

function safeJsonParseNoProto(raw) {
  const parsed = JSON.parse(raw, (k, v) => (FORBIDDEN_PROTO_KEYS.has(k) ? undefined : v));
  return parsed;
}

/**
 * 展示层与编辑器回填共用：仅当文本以 `\u200b<<<CGUI_CTX_` 开头时精确剥离 1 个前导零宽空格，
 * 绝不误删用户普通文本中合法包含的零宽空格。
 */
export function stripGuardLeadingZwsp(text) {
  if (typeof text !== 'string') return '';
  if (text.startsWith(`${ZWSP_GUARD}<<<CGUI_CTX_`)) {
    return text.slice(1);
  }
  return text;
}

/** 若无芯片纯文本以 `<<<CGUI_CTX_` 开头，前置单字符 `\u200b` 防被误识别为信封。 */
export function guardPlainTextAgainstEnvelope(text) {
  if (typeof text !== 'string') return '';
  if (text.startsWith('<<<CGUI_CTX_')) {
    return `${ZWSP_GUARD}${text}`;
  }
  return text;
}

function makeShortGroupId(idx) {
  return `g${idx + 1}`;
}

function makeAttachmentObject(uploaded, fallbackName = 'annotation.png') {
  if (!uploaded || typeof uploaded.path !== 'string' || !uploaded.path) return null;
  const p = uploaded.path;
  return {
    id: uploaded.id || createContextChipId('att'),
    path: p,
    name: uploaded.name || basenameCrossPlatform(p) || fallbackName,
    kind: uploaded.kind || 'image',
    mime: uploaded.mime || 'image/png',
    bytes: Number.isFinite(uploaded.bytes) ? uploaded.bytes : 0,
    isContextAsset: true,
  };
}

/**
 * 构建带严格 32 KiB 数学硬顶预算器（四级收敛 + 单卡骨架 <= 1000 B + 码点步进防孤立代理对）的信封元数据与可读段。
 * 可作为纯函数单独用于单元测试，亦可由 buildContextAwareMessage 调用。
 */
export function encodeContextEnvelope({
  chips = [],
  composites = [],
  userText = '',
  maxEnvelopeBytes = CONTEXT_CHIP_LIMITS.MAX_ENVELOPE_TOTAL_BYTES,
  maxMetaBytes = CONTEXT_CHIP_LIMITS.MAX_META_JSON_BYTES,
} = {}) {
  const cappedChips = (Array.isArray(chips) ? chips : []).slice(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE);
  if (cappedChips.length === 0) {
    return {
      envelope: '',
      fullText: guardPlainTextAgainstEnvelope(sanitizeLoneSurrogates(String(userText || ''))),
      metaJson: '',
      metaBytes: 0,
      envelopeBytes: 0,
    };
  }

  // 顶层有界 composites[]（<= 6 组，每组 g <= 24 B）
  const safeComposites = (Array.isArray(composites) ? composites : [])
    .filter((c) => c && Number.isInteger(c.idx) && c.idx >= 0)
    .slice(0, CONTEXT_CHIP_LIMITS.MAX_COMPOSITES_PER_MESSAGE)
    .map((c) => {
      const entry = { idx: c.idx };
      if (typeof c.g === 'string' && c.g.trim()) {
        entry.g = truncateByEscapedUtf8Bytes(c.g.trim(), CONTEXT_CHIP_LIMITS.MAX_GROUP_ID_BYTES);
      }
      return entry;
    });

  // 路径索引化：相同文件路径仅在顶层 paths[] 出现一次，极大节省中文超长路径字节数
  const pathTable = [];
  const pathIdxMap = new Map();
  const internPath = (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
    const norm = sanitizeLoneSurrogates(rawPath.trim());
    // 单路径最多保留 320 字节（码点安全）
    const bounded = truncateByEscapedUtf8Bytes(norm, 320);
    if (pathIdxMap.has(bounded)) return pathIdxMap.get(bounded);
    const idx = pathTable.length;
    pathTable.push(bounded);
    pathIdxMap.set(bounded, idx);
    return idx;
  };

  // 为每张芯片构建严格 <= 1000 B 的纯骨架 + 可裁剪富载荷（note / snippet / styles）
  const rawCards = cappedChips.map((chip, i) => {
    const kind = VALID_CHIP_KINDS.has(chip.kind) ? chip.kind : 'file-ref';
    const base = {
      k: kind,
    };
    if (Number.isInteger(chip.badgeIndex) && chip.badgeIndex > 0) base.n = chip.badgeIndex;
    const title = truncateByEscapedUtf8Bytes(String(chip.title || CHIP_KIND_SPEC[kind].label).replace(/[\r\n]+/g, ' ').trim(), 120);
    if (title) base.t = title;
    if (chip.tagName) base.tg = truncateByEscapedUtf8Bytes(chip.tagName, 24);
    if (chip.sensitive === true) base.sv = 1;
    if (chip.selector) {
      base.sel = truncateByEscapedUtf8Bytes(chip.sensitive ? (chip.tagName || 'element') : chip.selector, 160);
    }
    if (chip.lineLabel) base.ln = truncateByEscapedUtf8Bytes(chip.lineLabel, 32);
    if (Number.isInteger(chip.startLine) && chip.startLine > 0) base.sl = chip.startLine;
    if (Number.isInteger(chip.endLine) && chip.endLine > 0) base.el = chip.endLine;
    if (chip.blockId) base.bid = truncateByEscapedUtf8Bytes(chip.blockId, 64);
    if (chip.toolType) base.tt = truncateByEscapedUtf8Bytes(chip.toolType, 16);
    if (chip.canvasLabel) base.cl = truncateByEscapedUtf8Bytes(chip.canvasLabel, 120);
    if (chip.filePath) {
      const pi = internPath(chip.filePath);
      if (pi !== undefined) base.pi = pi;
    }
    if (chip.url) {
      const ui = internPath(chip.url);
      if (ui !== undefined) base.ui = ui;
    }
    if (typeof chip._groupShortId === 'string' && chip._groupShortId) {
      base.g = truncateByEscapedUtf8Bytes(chip._groupShortId, CONTEXT_CHIP_LIMITS.MAX_GROUP_ID_BYTES);
    }
    if (Number.isInteger(chip._cropIdx) && chip._cropIdx >= 0 && !chip.sensitive) {
      base.ci = chip._cropIdx;
    }

    // 确认单卡纯骨架严格 <= MAX_SINGLE_SKELETON_BYTES (1000 B)
    let skelBytes = utf8ByteLength(jsonEscapeSafe(base));
    if (skelBytes > CONTEXT_CHIP_LIMITS.MAX_SINGLE_SKELETON_BYTES) {
      if (base.sel) base.sel = truncateByEscapedUtf8Bytes(base.sel, 80);
      if (base.t) base.t = truncateByEscapedUtf8Bytes(base.t, 64);
      if (base.cl) base.cl = truncateByEscapedUtf8Bytes(base.cl, 64);
      skelBytes = utf8ByteLength(jsonEscapeSafe(base));
    }

    return {
      base,
      note: sanitizeLoneSurrogates(String(chip.note || '').trim()),
      snippet: sanitizeLoneSurrogates(String(chip.snippet || '').trim()),
      styles: chip.sensitive ? [] : sanitizeChipStyles(chip.computedStyles),
      subtitle: sanitizeLoneSurrogates(String(chip.subtitle || '').trim()),
    };
  });

  // 紧凑可读摘要段（供大模型直接阅读；严格中和信封标记且压缩至精简字节预算内）
  const buildReadableSummary = (perLineBytes = 120) => {
    const lines = [];
    for (let i = 0; i < rawCards.length; i += 1) {
      const rc = rawCards[i];
      const spec = CHIP_KIND_SPEC[rc.base.k] || CHIP_KIND_SPEC['file-ref'];
      const num = rc.base.n ? `#${rc.base.n} ` : `${i + 1}. `;
      const loc = rc.base.ln
        ? `${basenameCrossPlatform(pathTable[rc.base.pi] || '')}:${rc.base.ln}`
        : (rc.base.sel || rc.base.t || spec.label);
      const comment = rc.note || rc.base.cl || '';
      const rawLine = comment ? `${num}[${spec.shortLabel}] ${loc}: ${comment}` : `${num}[${spec.shortLabel}] ${loc}`;
      lines.push(neutralizeEnvelopeMarkers(truncateByEscapedUtf8Bytes(rawLine.replace(/[\r\n]+/g, ' '), perLineBytes)));
    }
    return lines.join('\n');
  };

  // 计算包装标记 + 可读段的开销，确保整个信封（可读段 + META_JSON）严格 <= maxEnvelopeBytes 且 META_JSON <= maxMetaBytes
  let readable = buildReadableSummary(120);
  const overhead = (rd) => utf8ByteLength(`${CTX_ENVELOPE_START}\n${rd}\n${CTX_ENVELOPE_META}\n\n${CTX_ENVELOPE_END}`);
  if (overhead(readable) > 3600) {
    readable = buildReadableSummary(72);
  }
  if (overhead(readable) > 2600) {
    readable = buildReadableSummary(44);
  }
  const effectiveMetaBudget = Math.min(maxMetaBytes, Math.max(2048, maxEnvelopeBytes - overhead(readable) - 32));

  // 四级预算收敛：
  // 级 1：完整骨架 + paths + composites；计算剩余可用字节；
  // 级 2：优先按均分预算保留全部卡的 note（用户批注最高优先级）；
  // 级 3：若有余量，保留 computedStyles；
  // 级 4：若有余量，保留 snippet 与 subtitle。
  const buildPayloadObj = (cardsArr, includePaths = true) => {
    const obj = { v: 1 };
    if (includePaths && pathTable.length > 0) obj.p = pathTable;
    if (safeComposites.length > 0) obj.composites = safeComposites;
    obj.c = cardsArr;
    return obj;
  };

  // 先检查纯骨架（如果 pathTable 极其膨胀，对 pathTable 逐条做安全收缩）
  let cardsOut = rawCards.map((rc) => ({ ...rc.base }));
  let metaJson = jsonEscapeSafe(buildPayloadObj(cardsOut));
  if (utf8ByteLength(metaJson) > effectiveMetaBudget && pathTable.length > 0) {
    for (let i = 0; i < pathTable.length; i += 1) {
      pathTable[i] = truncateByEscapedUtf8Bytes(pathTable[i], 140);
    }
    metaJson = jsonEscapeSafe(buildPayloadObj(cardsOut));
  }

  const remainingBytes = () => effectiveMetaBudget - utf8ByteLength(jsonEscapeSafe(buildPayloadObj(cardsOut)));

  // 级 2：为带 note 的卡片均匀分配字节（每卡预留 `"nt":"",` 约 8 字节键开销）
  const cardsWithNote = rawCards.map((rc, i) => ({ rc, i })).filter((x) => x.rc.note.length > 0);
  if (cardsWithNote.length > 0) {
    const rem = remainingBytes();
    if (rem > cardsWithNote.length * 16) {
      const perNote = Math.floor((rem - cardsWithNote.length * 10) / cardsWithNote.length);
      for (const { rc, i } of cardsWithNote) {
        if (perNote < 8) break;
        const cut = truncateByEscapedUtf8Bytes(rc.note, Math.min(perNote, 1800));
        if (cut) {
          cardsOut[i].nt = cut;
          if (utf8ByteLength(jsonEscapeSafe(buildPayloadObj(cardsOut))) > effectiveMetaBudget) {
            delete cardsOut[i].nt;
            break;
          }
        }
      }
    }
  }

  // 级 3：若有余量，依次分配 computedStyles
  const cardsWithStyles = rawCards.map((rc, i) => ({ rc, i })).filter((x) => x.rc.styles.length > 0);
  if (cardsWithStyles.length > 0 && remainingBytes() > 64) {
    for (const { rc, i } of cardsWithStyles) {
      const kept = [];
      for (const st of rc.styles) {
        kept.push([st.prop, st.value]);
        cardsOut[i].st = kept;
        if (utf8ByteLength(jsonEscapeSafe(buildPayloadObj(cardsOut))) > effectiveMetaBudget) {
          kept.pop();
          if (kept.length === 0) delete cardsOut[i].st;
          else cardsOut[i].st = kept;
          break;
        }
      }
    }
  }

  // 级 4：若有余量，分配 snippet 与 subtitle
  const cardsWithSnippet = rawCards.map((rc, i) => ({ rc, i })).filter((x) => x.rc.snippet.length > 0);
  if (cardsWithSnippet.length > 0) {
    const rem = remainingBytes();
    if (rem > cardsWithSnippet.length * 16) {
      const perSnip = Math.floor((rem - cardsWithSnippet.length * 10) / cardsWithSnippet.length);
      for (const { rc, i } of cardsWithSnippet) {
        if (perSnip < 8) break;
        const cut = truncateByEscapedUtf8Bytes(rc.snippet, Math.min(perSnip, 1200));
        if (cut) {
          cardsOut[i].sn = cut;
          if (utf8ByteLength(jsonEscapeSafe(buildPayloadObj(cardsOut))) > effectiveMetaBudget) {
            delete cardsOut[i].sn;
            break;
          }
        }
      }
    }
  }

  // 兜底硬钳：保证绝不超出 effectiveMetaBudget
  metaJson = jsonEscapeSafe(buildPayloadObj(cardsOut));
  if (utf8ByteLength(metaJson) > effectiveMetaBudget) {
    for (let i = cardsOut.length - 1; i >= 0 && utf8ByteLength(metaJson) > effectiveMetaBudget; i -= 1) {
      delete cardsOut[i].sn;
      delete cardsOut[i].st;
      metaJson = jsonEscapeSafe(buildPayloadObj(cardsOut));
    }
  }
  if (utf8ByteLength(metaJson) > effectiveMetaBudget) {
    for (let i = cardsOut.length - 1; i >= 0 && utf8ByteLength(metaJson) > effectiveMetaBudget; i -= 1) {
      if (cardsOut[i].nt) {
        cardsOut[i].nt = truncateByEscapedUtf8Bytes(cardsOut[i].nt, 48);
        metaJson = jsonEscapeSafe(buildPayloadObj(cardsOut));
      }
    }
  }

  const envelope = `${CTX_ENVELOPE_START}\n${readable}\n${CTX_ENVELOPE_META}\n${metaJson}\n${CTX_ENVELOPE_END}`;
  const cleanUser = sanitizeLoneSurrogates(String(userText || ''));
  const fullText = cleanUser ? `${envelope}\n\n${cleanUser}` : envelope;

  return {
    envelope,
    fullText,
    metaJson,
    metaBytes: utf8ByteLength(metaJson),
    envelopeBytes: utf8ByteLength(envelope),
  };
}

/**
 * 发送前全链路打包：
 * - 严格按配额优先级（用户普通图片附件 > 各画布组整页合成大图（<=6 组）> 局部裁图 cropIdx）在 20 张 / 20 MiB 上限内上传并排入 attachments[]；
 * - 还原组（restoredGroupId）未删减芯片直接复用原已上传 restoredCompositeAttachment，零重传、零翻倍；
 * - 返回 { text, attachments, composites, metaBytes, envelopeBytes } 供发送接口直接提交。
 */
export async function buildContextAwareMessage({
  text = '',
  chips = [],
  normalAttachments = [],
  canvasSnapshots = {},
  uploadBlobFn = null,
} = {}) {
  const cleanText = sanitizeLoneSurrogates(String(text || ''));
  const activeChips = (Array.isArray(chips) ? chips : []).slice(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE);
  const userNormalAtts = (Array.isArray(normalAttachments) ? normalAttachments : []).filter(Boolean);

  if (activeChips.length === 0) {
    return {
      text: guardPlainTextAgainstEnvelope(cleanText),
      attachments: userNormalAtts,
      composites: [],
      metaBytes: 0,
      envelopeBytes: 0,
    };
  }

  // 配额计数：先计入全部用户普通附件（第一优先级）
  const finalAttachments = [...userNormalAtts];
  let totalAttCount = finalAttachments.length;
  let totalAttBytes = finalAttachments.reduce((acc, a) => acc + (Number(a?.bytes) || 0), 0);

  const canAddAttachment = (estBytes = 0) => (
    totalAttCount < CONTEXT_CHIP_LIMITS.MAX_TOTAL_ATTACHMENTS
    && (totalAttBytes + estBytes) <= CONTEXT_CHIP_LIMITS.MAX_TOTAL_ATTACHMENT_BYTES
  );
  const pushAttachment = (att) => {
    const idx = finalAttachments.length;
    finalAttachments.push(att);
    totalAttCount += 1;
    totalAttBytes += Number(att?.bytes) || 0;
    return idx;
  };

  // 为所有芯片分配组短 ID 并收集整页合成图候选（第二优先级，<= 6 组）
  const groupShortIdBySource = new Map(); // sourceKey -> shortId ("g1"..)
  const composites = [];
  const uploadedCompositeBySource = new Map(); // sourceKey -> attachmentIdx

  const getShortId = (sourceKey) => {
    if (!groupShortIdBySource.has(sourceKey)) {
      groupShortIdBySource.set(sourceKey, makeShortGroupId(groupShortIdBySource.size));
    }
    return groupShortIdBySource.get(sourceKey);
  };

  // 先遍历活跃画布组（groupKey）与还原画布组（restoredGroupId）收集整页合成大图
  const seenGroupSources = new Set();
  for (const chip of activeChips) {
    if (composites.length >= CONTEXT_CHIP_LIMITS.MAX_COMPOSITES_PER_MESSAGE) break;
    if (chip.groupKey) {
      const srcKey = `live:${chip.groupKey}`;
      if (seenGroupSources.has(srcKey)) continue;
      seenGroupSources.add(srcKey);
      const snap = canvasSnapshots?.[chip.groupKey];
      const blob = snap?.compositeBlob || null;
      if (blob && typeof uploadBlobFn === 'function' && canAddAttachment(blob.size || 0)) {
        try {
          const uploaded = await uploadBlobFn(blob, `canvas-annotated-${composites.length + 1}.png`);
          const att = makeAttachmentObject(uploaded, `canvas-annotated-${composites.length + 1}.png`);
          if (att) {
            const g = getShortId(srcKey);
            const idx = pushAttachment(att);
            uploadedCompositeBySource.set(srcKey, idx);
            composites.push({ g, idx });
          }
        } catch { /* 优雅降级：放弃该合成图，不中断发送 */ }
      }
    } else if (chip.restoredGroupId && chip.restoredCompositeAttachment?.path) {
      const srcKey = `restored:${chip.restoredGroupId}`;
      if (seenGroupSources.has(srcKey)) continue;
      seenGroupSources.add(srcKey);
      const existingAtt = chip.restoredCompositeAttachment;
      if (canAddAttachment(existingAtt.bytes || 0)) {
        const g = getShortId(srcKey);
        const idx = pushAttachment({ ...existingAtt, isContextAsset: true });
        uploadedCompositeBySource.set(srcKey, idx);
        composites.push({ g, idx });
      }
    }
  }

  // 第三优先级：按编号依次处理每张非敏感芯片的局部裁图 cropIdx
  const chipsForEncode = [];
  for (let i = 0; i < activeChips.length; i += 1) {
    const chip = activeChips[i];
    const srcKey = chip.groupKey
      ? `live:${chip.groupKey}`
      : (chip.restoredGroupId ? `restored:${chip.restoredGroupId}` : null);
    const shortG = srcKey && uploadedCompositeBySource.has(srcKey) ? groupShortIdBySource.get(srcKey) : undefined;
    let cropIdx;
    if (!chip.sensitive) {
      if (chip.cropAttachment?.path) {
        if (canAddAttachment(chip.cropAttachment.bytes || 0)) {
          cropIdx = pushAttachment({ ...chip.cropAttachment, isContextAsset: true });
        }
      } else if (chip.cropBlob && typeof uploadBlobFn === 'function') {
        const sz = chip.cropBlob.size || 0;
        if (sz <= CONTEXT_CHIP_LIMITS.MAX_CROP_BYTES && canAddAttachment(sz)) {
          try {
            const uploaded = await uploadBlobFn(chip.cropBlob, `crop-${chip.badgeIndex || (i + 1)}.png`);
            const att = makeAttachmentObject(uploaded, `crop-${chip.badgeIndex || (i + 1)}.png`);
            if (att) {
              cropIdx = pushAttachment(att);
            }
          } catch { /* 局部裁图上传失败优雅降级为纯文本定位 */ }
        }
      }
    }
    chipsForEncode.push({
      ...chip,
      _groupShortId: shortG,
      _cropIdx: cropIdx,
    });
  }

  const encoded = encodeContextEnvelope({
    chips: chipsForEncode,
    composites,
    userText: cleanText,
  });

  return {
    text: encoded.fullText,
    attachments: finalAttachments,
    composites,
    metaBytes: encoded.metaBytes,
    envelopeBytes: encoded.envelopeBytes,
  };
}

/**
 * 反解析用户消息中的 CGUI_CTX_V1 结构化上下文信封：
 * - 仅对 role === 'user' 且偏移 0 锚定生效（防助手伪造上下文卡片）；
 * - 非贪婪 indexOf 定位首组 META_JSON 与 END；
 * - 强制校验 composites.length <= 6、g <= 24 B 与 cropIdx/composites[].idx 严落本条真实 attachments[] 范围（拒越界索引与陌生路径）；
 * - 返回 { cards, composites, cleanText, consumedAttachmentIndices }；无信封返回 null（历史 .jsonl O(1) 零影响）。
 */
export function parseContextEnvelope(rawContent, attachments = [], { role = 'user' } = {}) {
  if (role !== 'user' || typeof rawContent !== 'string' || !rawContent.startsWith(`${CTX_ENVELOPE_START}\n`)) {
    return null;
  }
  const metaMarker = `\n${CTX_ENVELOPE_META}\n`;
  const metaStartIdx = rawContent.indexOf(metaMarker, CTX_ENVELOPE_START.length);
  if (metaStartIdx < 0) return null;

  const jsonBegin = metaStartIdx + metaMarker.length;
  const endMarker = `\n${CTX_ENVELOPE_END}`;
  const endIdx = rawContent.indexOf(endMarker, jsonBegin);
  if (endIdx < 0) return null;

  const jsonStr = rawContent.slice(jsonBegin, endIdx);
  if (!jsonStr || utf8ByteLength(jsonStr) > CONTEXT_CHIP_LIMITS.MAX_META_JSON_BYTES + 2048) {
    return null;
  }

  let parsed;
  try {
    parsed = safeJsonParseNoProto(jsonStr);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1 || !Array.isArray(parsed.c)) {
    return null;
  }

  const attList = Array.isArray(attachments) ? attachments : [];
  const consumedAttachmentIndices = new Set();

  // 安全索引查表（绝不信越界索引，也不信陌生磁盘路径）
  const resolveValidAttachmentIdx = (idx, fallbackPath = null) => {
    if (Number.isInteger(idx) && idx >= 0 && idx < attList.length && attList[idx]) {
      return idx;
    }
    if (typeof fallbackPath === 'string' && fallbackPath.trim()) {
      const targetKey = normalizePathForCompare(fallbackPath);
      const found = attList.findIndex((a) => a && typeof a.path === 'string' && normalizePathForCompare(a.path) === targetKey);
      if (found >= 0) return found;
    }
    return -1;
  };

  const pathTable = Array.isArray(parsed.p)
    ? parsed.p.filter((x) => typeof x === 'string').slice(0, 64)
    : [];

  // 解析顶层有界 composites[]（<= 6 组，g <= 24 B）
  const composites = [];
  const compositeByGroup = new Map();
  const rawComposites = Array.isArray(parsed.composites) ? parsed.composites : [];
  for (let i = 0; i < rawComposites.length && composites.length < CONTEXT_CHIP_LIMITS.MAX_COMPOSITES_PER_MESSAGE; i += 1) {
    const item = rawComposites[i];
    if (!item || typeof item !== 'object') continue;
    const validIdx = resolveValidAttachmentIdx(item.idx, item.path);
    if (validIdx < 0) continue;
    const g = typeof item.g === 'string' && item.g.trim() && utf8ByteLength(item.g.trim()) <= CONTEXT_CHIP_LIMITS.MAX_GROUP_ID_BYTES
      ? item.g.trim()
      : `g${composites.length + 1}`;
    consumedAttachmentIndices.add(validIdx);
    const entry = { g, idx: validIdx, attachment: attList[validIdx] };
    composites.push(entry);
    compositeByGroup.set(g, entry);
  }

  const cards = [];
  const rawCards = parsed.c.slice(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE);
  for (let i = 0; i < rawCards.length; i += 1) {
    const rc = rawCards[i];
    if (!rc || typeof rc !== 'object') continue;
    const kind = VALID_CHIP_KINDS.has(rc.k) ? rc.k : 'file-ref';
    const sensitive = rc.sv === 1;
    const filePath = Number.isInteger(rc.pi) && rc.pi >= 0 && rc.pi < pathTable.length ? pathTable[rc.pi] : '';
    const url = Number.isInteger(rc.ui) && rc.ui >= 0 && rc.ui < pathTable.length ? pathTable[rc.ui] : '';
    const stylesRaw = !sensitive && Array.isArray(rc.st)
      ? rc.st.map((pair) => (Array.isArray(pair) ? { prop: pair[0], value: pair[1] } : pair))
      : [];
    const cropAttIdx = sensitive ? -1 : resolveValidAttachmentIdx(rc.ci, rc.cp);
    if (cropAttIdx >= 0) consumedAttachmentIndices.add(cropAttIdx);
    const groupId = typeof rc.g === 'string' && rc.g.trim() && utf8ByteLength(rc.g.trim()) <= CONTEXT_CHIP_LIMITS.MAX_GROUP_ID_BYTES
      ? rc.g.trim()
      : null;

    cards.push({
      id: `card-${i + 1}`,
      kind,
      badgeIndex: Number.isInteger(rc.n) && rc.n > 0 ? rc.n : (i + 1),
      title: String(rc.t || CHIP_KIND_SPEC[kind].label),
      tagName: typeof rc.tg === 'string' ? rc.tg : '',
      selector: sensitive ? (typeof rc.tg === 'string' && rc.tg ? rc.tg : 'element') : String(rc.sel || ''),
      note: typeof rc.nt === 'string' ? rc.nt : '',
      snippet: typeof rc.sn === 'string' ? rc.sn : '',
      computedStyles: sanitizeChipStyles(stylesRaw),
      sensitive,
      filePath,
      url,
      lineLabel: typeof rc.ln === 'string' ? rc.ln : '',
      startLine: Number.isInteger(rc.sl) && rc.sl > 0 ? rc.sl : null,
      endLine: Number.isInteger(rc.el) && rc.el > 0 ? rc.el : null,
      blockId: typeof rc.bid === 'string' ? rc.bid : '',
      toolType: typeof rc.tt === 'string' ? rc.tt : null,
      canvasLabel: typeof rc.cl === 'string' ? rc.cl : '',
      groupId,
      cropAttachmentIdx: cropAttIdx,
      cropAttachment: cropAttIdx >= 0 ? attList[cropAttIdx] : null,
      compositeEntry: groupId ? (compositeByGroup.get(groupId) || null) : null,
    });
  }

  let after = rawContent.slice(endIdx + endMarker.length);
  if (after.startsWith('\n\n')) after = after.slice(2);
  else if (after.startsWith('\n')) after = after.slice(1);

  return {
    cards,
    composites,
    cleanText: after,
    consumedAttachmentIndices,
  };
}

/**
 * 撤回 / 排队编辑 / 回退 / 重新编辑三态无损还原：
 * - 精准剥离信封与所有被标注消费的图片附件，仅把用户普通附件回填普通附件区（零翻倍）；
 * - 还原芯片保持 groupKey: null，并按 restoredGroupId 挂载原已上传 restoredCompositeAttachment 与各自 cropAttachment。
 */
export function unpackMessageForComposerEdit({ text = '', attachments = [], role = 'user' } = {}) {
  const attList = Array.isArray(attachments) ? attachments : [];
  const parsed = parseContextEnvelope(text, attList, { role });
  if (!parsed) {
    return {
      text: stripGuardLeadingZwsp(typeof text === 'string' ? text : ''),
      cleanText: stripGuardLeadingZwsp(typeof text === 'string' ? text : ''),
      chips: [],
      normalAttachments: attList,
      hadEnvelope: false,
    };
  }

  const normalAttachments = attList.filter((_, idx) => !parsed.consumedAttachmentIndices.has(idx));
  const chips = parsed.cards.map((card) => normalizeContextChip({
    id: createContextChipId(card.kind),
    kind: card.kind,
    badgeIndex: card.badgeIndex,
    groupKey: null,
    restoredGroupId: card.groupId || null,
    restoredCompositeAttachment: card.compositeEntry?.attachment || null,
    title: card.title,
    tagName: card.tagName,
    selector: card.selector,
    note: card.note,
    snippet: card.snippet,
    computedStyles: card.computedStyles,
    sensitive: card.sensitive,
    filePath: card.filePath,
    url: card.url,
    lineLabel: card.lineLabel,
    startLine: card.startLine,
    endLine: card.endLine,
    blockId: card.blockId,
    toolType: card.toolType,
    canvasLabel: card.canvasLabel,
    cropAttachment: card.cropAttachment || null,
    cropPreviewUrl: card.cropAttachment?.path
      ? `/api/files/read?path=${encodeURIComponent(card.cropAttachment.path)}&raw=1`
      : '',
  })).filter(Boolean);

  return {
    text: parsed.cleanText,
    cleanText: parsed.cleanText,
    chips,
    normalAttachments,
    hadEnvelope: true,
  };
}

/**
 * 删除单张芯片时同步处理还原组（restoredGroupId）合成图承接闭环：
 * - 若删除的是某 restoredGroupId 中的部分还原芯片且原画布不在内存，立即置空同组其余芯片的 restoredCompositeAttachment
 *   （避免旧整页合成图残留已删标号，同时保留剩余芯片各自的独立 cropAttachment 与选择器）。
 */
export function removeChipWithRestoredGroupSync(chips, chipId) {
  const list = Array.isArray(chips) ? chips : [];
  const target = list.find((c) => c && c.id === chipId);
  if (!target) return { nextChips: list, removed: null };
  const nextRaw = list.filter((c) => c && c.id !== chipId);
  if (target.restoredGroupId && !target.groupKey) {
    const gid = target.restoredGroupId;
    const nextChips = nextRaw.map((c) => (
      c.restoredGroupId === gid && c.restoredCompositeAttachment
        ? { ...c, restoredCompositeAttachment: null }
        : c
    ));
    return { nextChips, removed: target };
  }
  return { nextChips: nextRaw, removed: target };
}
