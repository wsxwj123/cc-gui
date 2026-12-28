// r330: 纯本地零依赖 .docx 流式解析器（结构化 JSON 输出，零 HTML 拼接、零外网请求）。
import {
  ALLOWED_OFFICE_IMAGE_EXTS,
  MAX_IMAGE_HEADER_PROBE_BYTES,
  MAX_OFFICE_ASSET_BYTES,
  OfficeError,
  assertNoMacroEntries,
  inspectImageHeader,
  isImageWithinLimits,
} from './ooxml-zip.js';
import {
  parseContentTypes,
  parseOoxmlRels,
  parseZipXmlStream,
  sanitizeHttpHref,
} from './ooxml-xml.js';

const DOCX_MAIN_CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const MAX_TOP_LEVEL_BLOCKS = 5000;
const MAX_TABLE_ROWS = 500;
const MAX_TABLE_COLS = 50;
const MAX_NESTED_TABLE_DEPTH = 3;
const MAX_STYLE_CHAIN_DEPTH = 16;
export const MAX_DOCX_UNIQUE_IMAGE_PROBES = 128;

const HEX6_RE = /^[0-9A-Fa-f]{6}$/;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const MONO_FONT_RE = /(?:consolas|courier|menlo|monaco|fira\s*code|jetbrains\s*mono|source\s*code|sf\s*mono|dejavu\s*sans\s*mono|liberation\s*mono|monospace)/i;

function normalizeIsoModified(raw) {
  const v = String(raw || '').trim();
  if (!v || !ISO_8601_RE.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? v : null;
}

function getAttrLocal(attrs, targetLocal) {
  if (!attrs) return undefined;
  if (Object.hasOwn(attrs, targetLocal)) return attrs[targetLocal];
  const suffix = `:${targetLocal}`;
  for (const k of Object.keys(attrs)) {
    if (k.endsWith(suffix)) return attrs[k];
  }
  return undefined;
}

function isToggleOn(attrs) {
  const v = getAttrLocal(attrs, 'val');
  if (v === undefined) return true;
  const low = String(v).toLowerCase();
  return low !== '0' && low !== 'false' && low !== 'off' && low !== 'none';
}

function mapAlign(raw) {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'left' || v === 'start') return 'left';
  if (v === 'center') return 'center';
  if (v === 'right' || v === 'end') return 'right';
  if (v === 'both' || v === 'distribute' || v === 'justify') return 'justify';
  return undefined;
}

function isHeadingNameOrId(str) {
  if (typeof str !== 'string' || !str) return null;
  const m = /^(?:heading|标题)\s*([1-6])$/i.exec(str.trim());
  if (m) return Number(m[1]);
  return null;
}

function pushWarningOnce(warnings, seenCodes, code, message) {
  if (seenCodes.has(code)) return;
  seenCodes.add(code);
  warnings.push({ code, message });
}

function extractFieldHyperlinkTarget(instr) {
  // HYPERLINK "https://..." 或 HYPERLINK https://...
  const m = /\bHYPERLINK\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(instr);
  if (!m) return null;
  const candidate = (m[1] || m[2] || m[3] || '').trim();
  // 排除开关参数如 \l "bookmark"
  if (!candidate || candidate.startsWith('\\')) return null;
  return candidate;
}

async function parseDocProps(archive, rootRels) {
  const props = { title: null, author: null, modified: null };
  let corePath = null;
  for (const rel of rootRels.values()) {
    if (
      rel.type.toLowerCase().includes('core-properties')
      && rel.resolved
      && !rel.resolved.external
      && archive.hasEntry(rel.resolved.partPath)
    ) {
      corePath = rel.resolved.partPath;
      break;
    }
  }
  if (!corePath && archive.hasEntry('docProps/core.xml')) {
    corePath = 'docProps/core.xml';
  }
  if (!corePath) return props;

  let curField = null;
  let buf = '';
  await parseZipXmlStream(archive, corePath, {
    onOpen({ localName }) {
      if (localName === 'title' || localName === 'creator' || localName === 'modified') {
        curField = localName;
        buf = '';
      }
    },
    onText(t) {
      if (curField) buf += t;
    },
    onClose({ localName }) {
      if (curField && localName === curField) {
        const v = buf.trim();
        if (v) {
          if (curField === 'title') props.title = v;
          else if (curField === 'creator') props.author = v;
          else if (curField === 'modified') props.modified = normalizeIsoModified(v);
        }
        curField = null;
        buf = '';
      }
    },
  });
  return props;
}

async function parseStyles(archive, docRels, docDir) {
  const styles = new Map(); // styleId -> styleDef
  let stylesPath = null;
  for (const rel of docRels.values()) {
    if (
      rel.type.toLowerCase().endsWith('/styles')
      && rel.resolved
      && !rel.resolved.external
      && archive.hasEntry(rel.resolved.partPath)
    ) {
      stylesPath = rel.resolved.partPath;
      break;
    }
  }
  const fallback = docDir ? `${docDir}/styles.xml` : 'styles.xml';
  if (!stylesPath && archive.hasEntry(fallback)) stylesPath = fallback;
  if (!stylesPath) return styles;

  let cur = null;
  let inPPr = false;
  let inRPr = false;
  let inNumPr = false;

  await parseZipXmlStream(archive, stylesPath, {
    onOpen({ localName, attrs }) {
      if (localName === 'style') {
        const styleId = getAttrLocal(attrs, 'styleId') || '';
        const type = getAttrLocal(attrs, 'type') || '';
        if (styleId) {
          cur = {
            styleId,
            type,
            name: '',
            basedOn: null,
            outlineLvl: null,
            align: undefined,
            numId: null,
            ilvl: null,
            rPr: {},
          };
        }
        return;
      }
      if (!cur) return;
      if (localName === 'pPr') { inPPr = true; return; }
      if (localName === 'rPr') { inRPr = true; return; }
      if (localName === 'numPr') { inNumPr = true; return; }

      if (localName === 'name') {
        cur.name = getAttrLocal(attrs, 'val') || '';
        if (cur.name.toLowerCase() === 'code' || cur.styleId.toLowerCase() === 'code') {
          cur.rPr.code = true;
        }
      } else if (localName === 'basedOn') {
        cur.basedOn = getAttrLocal(attrs, 'val') || null;
      } else if (inPPr) {
        if (localName === 'outlineLvl') {
          const n = Number(getAttrLocal(attrs, 'val'));
          if (Number.isInteger(n) && n >= 0 && n <= 8) cur.outlineLvl = n;
        } else if (localName === 'jc') {
          const a = mapAlign(getAttrLocal(attrs, 'val'));
          if (a) cur.align = a;
        } else if (inNumPr && localName === 'numId') {
          cur.numId = getAttrLocal(attrs, 'val') || null;
        } else if (inNumPr && localName === 'ilvl') {
          const n = Number(getAttrLocal(attrs, 'val'));
          if (Number.isInteger(n) && n >= 0) cur.ilvl = n;
        }
      } else if (inRPr) {
        if (localName === 'b') cur.rPr.bold = isToggleOn(attrs);
        else if (localName === 'i') cur.rPr.italic = isToggleOn(attrs);
        else if (localName === 'u') cur.rPr.underline = isToggleOn(attrs);
        else if (localName === 'strike' || localName === 'dstrike') cur.rPr.strike = isToggleOn(attrs);
        else if (localName === 'color') {
          const c = String(getAttrLocal(attrs, 'val') || '').trim();
          if (HEX6_RE.test(c)) cur.rPr.color = c.toUpperCase();
        } else if (localName === 'rFonts') {
          const f = [
            getAttrLocal(attrs, 'ascii'),
            getAttrLocal(attrs, 'hAnsi'),
            getAttrLocal(attrs, 'cs'),
          ].filter(Boolean).join(' ');
          if (MONO_FONT_RE.test(f)) cur.rPr.code = true;
        }
      }
    },
    onClose({ localName }) {
      if (localName === 'pPr') inPPr = false;
      else if (localName === 'rPr') inRPr = false;
      else if (localName === 'numPr') inNumPr = false;
      else if (localName === 'style' && cur) {
        styles.set(cur.styleId, cur);
        cur = null;
        inPPr = false;
        inRPr = false;
        inNumPr = false;
      }
    },
  });

  return styles;
}

async function parseNumbering(archive, docRels, docDir) {
  const abstractNums = new Map(); // abstractNumId -> Map<ilvl, kind>
  const nums = new Map();         // numId -> { abstractNumId, overrides: Map<ilvl, kind> }
  let numPath = null;
  for (const rel of docRels.values()) {
    if (
      rel.type.toLowerCase().endsWith('/numbering')
      && rel.resolved
      && !rel.resolved.external
      && archive.hasEntry(rel.resolved.partPath)
    ) {
      numPath = rel.resolved.partPath;
      break;
    }
  }
  const fallback = docDir ? `${docDir}/numbering.xml` : 'numbering.xml';
  if (!numPath && archive.hasEntry(fallback)) numPath = fallback;
  if (!numPath) return { resolveListKind: () => null };

  let curAbsId = null;
  let curNumId = null;
  let curIlvl = null;

  const numFmtToKind = (val) => {
    const low = String(val || '').toLowerCase();
    if (!low || low === 'none') return null;
    if (low === 'bullet') return 'bullet';
    return 'number';
  };

  await parseZipXmlStream(archive, numPath, {
    onOpen({ localName, attrs }) {
      if (localName === 'abstractNum') {
        curAbsId = getAttrLocal(attrs, 'abstractNumId') || null;
        if (curAbsId && !abstractNums.has(curAbsId)) abstractNums.set(curAbsId, new Map());
      } else if (localName === 'num') {
        curNumId = getAttrLocal(attrs, 'numId') || null;
        if (curNumId) nums.set(curNumId, { abstractNumId: null, overrides: new Map() });
      } else if (localName === 'abstractNumId' && curNumId) {
        const entry = nums.get(curNumId);
        if (entry) entry.abstractNumId = getAttrLocal(attrs, 'val') || null;
      } else if (localName === 'lvl') {
        const n = Number(getAttrLocal(attrs, 'ilvl'));
        curIlvl = Number.isInteger(n) && n >= 0 ? n : 0;
      } else if (localName === 'numFmt' && curIlvl !== null) {
        const kind = numFmtToKind(getAttrLocal(attrs, 'val'));
        if (curAbsId !== null) {
          abstractNums.get(curAbsId)?.set(curIlvl, kind);
        } else if (curNumId !== null) {
          nums.get(curNumId)?.overrides.set(curIlvl, kind);
        }
      }
    },
    onClose({ localName }) {
      if (localName === 'abstractNum') { curAbsId = null; curIlvl = null; }
      else if (localName === 'num') { curNumId = null; curIlvl = null; }
      else if (localName === 'lvl') { curIlvl = null; }
    },
  });

  const resolveListKind = (numId, ilvl = 0) => {
    if (!numId || numId === '0') return null;
    const def = nums.get(String(numId));
    if (!def) return null;
    if (def.overrides.has(ilvl)) return def.overrides.get(ilvl);
    const abs = def.abstractNumId !== null ? abstractNums.get(def.abstractNumId) : null;
    if (!abs) return null;
    if (abs.has(ilvl)) return abs.get(ilvl);
    return abs.get(0) ?? null;
  };

  return { resolveListKind };
}

function finalizeTableVMerges(table) {
  // 对每一列跟踪正在延续的 vMerge 起始格，累加 rowSpan 并移除被合并的续格
  const activeColSpanAnchor = new Map(); // logicalCol -> { cell, startRowIdx }
  for (let rIdx = 0; rIdx < table.rows.length; rIdx += 1) {
    const row = table.rows[rIdx];
    const keptCells = [];
    for (const cell of row.cells) {
      const colStart = cell._colStart;
      const colSpan = cell.colSpan || 1;
      const vMerge = cell._vMerge;

      if (vMerge === 'continue') {
        const anchor = activeColSpanAnchor.get(colStart);
        if (anchor) {
          anchor.cell.rowSpan = Math.min(
            table.rows.length - anchor.startRowIdx,
            (anchor.cell.rowSpan || 1) + 1,
          );
          continue; // 续格并入源格，不再单独输出
        }
      }

      const outCell = {
        colSpan,
        rowSpan: cell.rowSpan || 1,
        header: Boolean(cell.header),
        blocks: cell.blocks,
      };
      if (cell.align) outCell.align = cell.align;

      if (vMerge === 'restart') {
        for (let c = colStart; c < colStart + colSpan; c += 1) {
          activeColSpanAnchor.set(c, { cell: outCell, startRowIdx: rIdx });
        }
      } else {
        for (let c = colStart; c < colStart + colSpan; c += 1) {
          activeColSpanAnchor.delete(c);
        }
      }
      keptCells.push(outCell);
    }
    row.cells = keptCells;
  }
}

/**
 * 解析 .docx 为纯结构化 JSON（零 HTML、零外链请求）。
 * @param {import('./ooxml-zip.js').SafeOoxmlArchive} archive
 * @param {{ filePath: string }} opts
 */
export async function parseDocxArchive(archive, { filePath }) {
  assertNoMacroEntries(archive);
  const contentTypes = await parseContentTypes(archive);
  const rootRels = await parseOoxmlRels(archive, '_rels/.rels', '');

  let mainPartPath = null;
  for (const rel of rootRels.values()) {
    if (rel.type.toLowerCase().endsWith('/officedocument')) {
      if (!rel.resolved || rel.resolved.external) {
        throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '文档主部件关系无效');
      }
      mainPartPath = rel.resolved.partPath;
      break;
    }
  }
  if (!mainPartPath || !archive.hasEntry(mainPartPath)) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '文档缺少主正文部件或关系无效');
  }
  const mainCt = (contentTypes.overrides.get(mainPartPath) || '').toLowerCase();
  if (mainCt !== DOCX_MAIN_CT) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '主部件内容类型与 .docx 不一致');
  }

  const docDir = mainPartPath.includes('/') ? mainPartPath.slice(0, mainPartPath.lastIndexOf('/')) : '';
  const docBase = mainPartPath.includes('/') ? mainPartPath.slice(mainPartPath.lastIndexOf('/') + 1) : mainPartPath;
  const docRelsPath = docDir ? `${docDir}/_rels/${docBase}.rels` : `_rels/${docBase}.rels`;

  const docProps = await parseDocProps(archive, rootRels);
  const docRels = await parseOoxmlRels(archive, docRelsPath, docDir);
  const styles = await parseStyles(archive, docRels, docDir);
  const numbering = await parseNumbering(archive, docRels, docDir);

  const warnings = [];
  const warningCodes = new Set();
  const resolvedStyleCache = new Map();

  const resolveStyle = (styleId) => {
    if (!styleId) return null;
    if (resolvedStyleCache.has(styleId)) return resolvedStyleCache.get(styleId);
    const chain = [];
    const visited = new Set();
    let curId = styleId;
    while (curId && styles.has(curId)) {
      if (visited.has(curId) || chain.length >= MAX_STYLE_CHAIN_DEPTH) {
        pushWarningOnce(warnings, warningCodes, 'STYLE_DEPTH_EXCEEDED', '文档样式继承层级过深或存在循环，已截断继承');
        break;
      }
      visited.add(curId);
      const def = styles.get(curId);
      chain.push(def);
      curId = def.basedOn;
    }
    const merged = {
      headingLevel: null,
      align: undefined,
      numId: null,
      ilvl: null,
      rPr: {},
    };
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const s = chain[i];
      const byName = isHeadingNameOrId(s.styleId) ?? isHeadingNameOrId(s.name);
      if (byName !== null) merged.headingLevel = byName;
      else if (s.outlineLvl !== null && s.outlineLvl <= 5) merged.headingLevel = s.outlineLvl + 1;
      if (s.align) merged.align = s.align;
      if (s.numId !== null) merged.numId = s.numId;
      if (s.ilvl !== null) merged.ilvl = s.ilvl;
      Object.assign(merged.rPr, s.rPr);
    }
    resolvedStyleCache.set(styleId, merged);
    return merged;
  };

  // ── document.xml 流式解析状态 ────────────────────────────────────────────
  const topBlocks = [];
  const pendingImages = []; // { holderArr, index, entryName, ext, alt }
  let blockedExternalCount = 0;
  let topTruncated = false;

  // 容器栈：栈底为 body，其上为 1..3 层嵌套表格单元格
  const containerStack = [{ kind: 'body', blocks: topBlocks }];
  const tableStack = []; // 每个元素：{ depth, table, curRow, curRowIdx, curColCursor, inRowPr, curCell, inCellPr, skipDepth, flattened }

  let inBody = false;
  let mcSkipDepth = 0;       // 跳过 mc:Fallback（已消费 mc:Choice）
  const mcStack = [];        // [{ hasChoice }]
  let skipObjectDepth = 0;   // 跳过 w:object / oleObject / 嵌入内容
  let skipTableSubtreeDepth = 0; // 超出 500 行 / 50 列时流式跳过子树

  let curPara = null;
  let inPPr = false;
  let inNumPr = false;
  let curRun = null;
  let inRPr = false;
  let collectTextTag = null; // 't' | 'delText' | 'instrText'
  let textAcc = '';

  // 超链接与复杂域状态
  let activeHyperlink = null; // { href, linkBlocked, depth }
  const fieldStack = [];      // [{ phase: 'instr'|'result', instr: '', href: null, linkBlocked: false }]

  // 绘图 / 图片上下文
  let inDrawing = false;
  let drawingAlt = '';

  const currentContainer = () => containerStack[containerStack.length - 1];

  const emitBlock = (block) => {
    const cont = currentContainer();
    if (cont.kind === 'body') {
      if (topBlocks.length >= MAX_TOP_LEVEL_BLOCKS) {
        topTruncated = true;
        pushWarningOnce(warnings, warningCodes, 'BLOCKS_TRUNCATED', '文档内容超过 5000 个顶层块上限，已截断显示');
        return { stop: true };
      }
      topBlocks.push(block);
      return undefined;
    }
    cont.blocks.push(block);
    return undefined;
  };

  const emitPendingImageBlock = (entryName, ext, alt) => {
    const cont = currentContainer();
    if (cont.kind === 'body' && topBlocks.length >= MAX_TOP_LEVEL_BLOCKS) {
      topTruncated = true;
      pushWarningOnce(warnings, warningCodes, 'BLOCKS_TRUNCATED', '文档内容超过 5000 个顶层块上限，已截断显示');
      return { stop: true };
    }
    const placeholder = { type: 'pending-image' };
    const idx = cont.blocks.length;
    cont.blocks.push(placeholder);
    pendingImages.push({ holderArr: cont.blocks, index: idx, entryName, ext, alt });
    return undefined;
  };

  const makeImageFromBlip = (embedId, linkId, altText) => {
    const alt = altText || '内嵌图片';
    // <a:blip r:link="..."> 一律按外部图片拦截
    if (linkId) {
      blockedExternalCount += 1;
      return {
        kind: 'block',
        block: {
          type: 'imagePlaceholder',
          reason: 'external-blocked',
          label: '已拦截外部图片引用（纯离线预览不加载外网资源）',
        },
      };
    }
    if (!embedId) return null;
    const rel = docRels.get(embedId);
    if (!rel || !rel.resolved) {
      return {
        kind: 'block',
        block: { type: 'imagePlaceholder', reason: 'missing', label: '内嵌图片引用缺失' },
      };
    }
    if (rel.resolved.external) {
      blockedExternalCount += 1;
      return {
        kind: 'block',
        block: {
          type: 'imagePlaceholder',
          reason: 'external-blocked',
          label: '已拦截外部图片引用（纯离线预览不加载外网资源）',
        },
      };
    }
    const partPath = rel.resolved.partPath;
    if (!partPath.startsWith('word/media/')) {
      return {
        kind: 'block',
        block: { type: 'imagePlaceholder', reason: 'unsupported-format', label: '不支持的图片引用路径' },
      };
    }
    const entry = archive.getEntry(partPath);
    if (!entry) {
      return {
        kind: 'block',
        block: { type: 'imagePlaceholder', reason: 'missing', label: '内嵌图片文件缺失' },
      };
    }
    const dot = partPath.lastIndexOf('.');
    const ext = dot > -1 ? partPath.slice(dot + 1).toLowerCase() : '';
    if (!Object.hasOwn(ALLOWED_OFFICE_IMAGE_EXTS, ext)) {
      return {
        kind: 'block',
        block: {
          type: 'imagePlaceholder',
          reason: 'unsupported-format',
          label: '不支持的内嵌图片格式（仅支持 PNG/JPG/GIF/WebP/BMP）',
        },
      };
    }
    if (entry.uncompSize > MAX_OFFICE_ASSET_BYTES) {
      return {
        kind: 'block',
        block: {
          type: 'imagePlaceholder',
          reason: 'too-large',
          label: '内嵌图片体积超过 5 MiB 上限，已跳过显示',
        },
      };
    }
    return { kind: 'pending', entryName: partPath, ext, alt };
  };

  const evaluateFieldInstruction = (instrRaw) => {
    const instr = String(instrRaw || '').trim();
    if (!instr) return { kind: 'none' };
    if (/\bINCLUDEPICTURE\b/i.test(instr)) {
      blockedExternalCount += 1;
      return {
        kind: 'includepicture',
        block: {
          type: 'imagePlaceholder',
          reason: 'external-blocked',
          label: '已拦截外部图片域指令（纯离线预览不加载外网资源）',
        },
      };
    }
    if (/\b(?:INCLUDETEXT|IMPORT)\b/i.test(instr)) {
      pushWarningOnce(warnings, warningCodes, 'UNSUPPORTED_FIELD_SKIPPED', '已跳过外部文本或导入域指令');
      return { kind: 'unsupported' };
    }
    if (/\bHYPERLINK\b/i.test(instr)) {
      const target = extractFieldHyperlinkTarget(instr);
      if (target) {
        const safe = sanitizeHttpHref(target);
        if (safe) return { kind: 'hyperlink', href: safe, linkBlocked: false };
        blockedExternalCount += 1;
        return { kind: 'hyperlink', href: null, linkBlocked: true };
      }
    }
    return { kind: 'none' };
  };

  const activeLinkForRun = () => {
    if (activeHyperlink) return activeHyperlink;
    for (let i = fieldStack.length - 1; i >= 0; i -= 1) {
      const f = fieldStack[i];
      if (f.phase === 'result' && (f.href || f.linkBlocked)) {
        return { href: f.href, linkBlocked: f.linkBlocked };
      }
    }
    return null;
  };

  const buildCleanRun = (text, runState, extra = {}) => {
    const out = { text };
    const rStyle = runState?.rStyle ? resolveStyle(runState.rStyle)?.rPr : null;
    const bold = runState?.bold ?? rStyle?.bold;
    const italic = runState?.italic ?? rStyle?.italic;
    const underline = runState?.underline ?? rStyle?.underline;
    const strike = runState?.strike ?? rStyle?.strike;
    const code = runState?.code ?? rStyle?.code;
    const color = runState?.color ?? rStyle?.color;
    if (bold) out.bold = true;
    if (italic) out.italic = true;
    if (underline) out.underline = true;
    if (strike) out.strike = true;
    if (code) out.code = true;
    if (color && HEX6_RE.test(color)) out.color = color.toUpperCase();
    if (extra.isLineBreak) out.isLineBreak = true;
    const link = activeLinkForRun();
    if (link) {
      if (link.href) out.href = link.href;
      else if (link.linkBlocked) out.linkBlocked = true;
    }
    return out;
  };

  const flushCurParaContent = () => {
    if (!curPara) return undefined;
    const hasRuns = curPara.runs.length > 0;
    const hasSpecial = curPara.inlineBlocks.length > 0;

    // 表格单元格对齐同步（首个带对齐属性的段落）
    const activeTbl = tableStack.length > 0 ? tableStack[tableStack.length - 1] : null;
    if (activeTbl && activeTbl.curCell && !activeTbl.curCell.align && curPara.align) {
      activeTbl.curCell.align = curPara.align;
    }

    if (hasRuns) {
      const st = curPara.pStyle ? resolveStyle(curPara.pStyle) : null;
      const headingLevel = curPara.outlineLvl !== null && curPara.outlineLvl <= 5
        ? curPara.outlineLvl + 1
        : (st?.headingLevel ?? null);
      const align = curPara.align || st?.align || 'left';

      let block;
      if (headingLevel && headingLevel >= 1 && headingLevel <= 6) {
        block = {
          type: 'heading',
          level: headingLevel,
          align,
          runs: curPara.runs,
        };
      } else {
        block = {
          type: 'paragraph',
          align,
          runs: curPara.runs,
        };
        const numId = curPara.numId ?? st?.numId;
        const ilvl = curPara.ilvl ?? st?.ilvl ?? 0;
        const listKind = numbering.resolveListKind(numId, ilvl);
        if (listKind) {
          block.list = { kind: listKind, level: Math.max(0, Math.min(8, ilvl)) };
        }
      }
      curPara.runs = [];
      const stopRes = emitBlock(block);
      if (stopRes?.stop) return stopRes;
    }

    if (hasSpecial) {
      const extras = curPara.inlineBlocks;
      curPara.inlineBlocks = [];
      for (const item of extras) {
        if (item.kind === 'pending') {
          const stopRes = emitPendingImageBlock(item.entryName, item.ext, item.alt);
          if (stopRes?.stop) return stopRes;
        } else if (item.kind === 'block') {
          const stopRes = emitBlock(item.block);
          if (stopRes?.stop) return stopRes;
        }
      }
    }
    return undefined;
  };

  await parseZipXmlStream(archive, mainPartPath, {
    onOpen({ localName, attrs, depth }) {
      // mc:AlternateContent 跳过 Fallback 避免双份渲染
      if (mcSkipDepth > 0) {
        mcSkipDepth += 1;
        return undefined;
      }
      if (localName === 'AlternateContent') {
        mcStack.push({ hasChoice: false });
        return undefined;
      }
      if (localName === 'Choice' && mcStack.length > 0) {
        mcStack[mcStack.length - 1].hasChoice = true;
        return undefined;
      }
      if (localName === 'Fallback' && mcStack.length > 0) {
        if (mcStack[mcStack.length - 1].hasChoice) {
          mcSkipDepth = 1;
        }
        return undefined;
      }

      if (localName === 'body') {
        inBody = true;
        return undefined;
      }
      if (!inBody) return undefined;

      // 跳过嵌入对象 / OLE
      if (skipObjectDepth > 0) {
        skipObjectDepth += 1;
        return undefined;
      }
      if (localName === 'object' || localName === 'OLEObject') {
        pushWarningOnce(warnings, warningCodes, 'EMBEDDED_OBJECT_SKIPPED', '已跳过不支持的嵌入对象');
        skipObjectDepth = 1;
        return undefined;
      }

      // 跳过超出 500 行 / 50 列的表格子树
      if (skipTableSubtreeDepth > 0) {
        skipTableSubtreeDepth += 1;
        return undefined;
      }

      // ── 表格处理 ──────────────────────────────────────────────────────
      if (localName === 'tbl') {
        const nextDepth = tableStack.length + 1;
        if (nextDepth > MAX_NESTED_TABLE_DEPTH) {
          // 超过 3 层嵌套：拍平为当前单元格段落文本
          pushWarningOnce(warnings, warningCodes, 'NESTED_TABLE_FLATTENED', '超过 3 层的嵌套表格已拍平为段落文本');
          tableStack.push({ depth: nextDepth, flattened: true });
          return undefined;
        }
        const tblObj = { type: 'table', truncated: false, rows: [] };
        tableStack.push({
          depth: nextDepth,
          flattened: false,
          table: tblObj,
          curRow: null,
          rowCount: 0,
          inRowPr: false,
          curCell: null,
          inCellPr: false,
          colCursor: 0,
        });
        return undefined;
      }

      const activeTbl = tableStack.length > 0 ? tableStack[tableStack.length - 1] : null;
      if (activeTbl && !activeTbl.flattened) {
        if (localName === 'tr' && !activeTbl.curRow) {
          if (activeTbl.rowCount >= MAX_TABLE_ROWS) {
            activeTbl.table.truncated = true;
            pushWarningOnce(warnings, warningCodes, 'TABLE_TRUNCATED', '表格超过 500 行或 50 列上限，已截断显示');
            skipTableSubtreeDepth = 1;
            return undefined;
          }
          activeTbl.rowCount += 1;
          activeTbl.curRow = { header: false, cells: [] };
          activeTbl.colCursor = 0;
          return undefined;
        }
        if (localName === 'trPr' && activeTbl.curRow && !activeTbl.curCell) {
          activeTbl.inRowPr = true;
          return undefined;
        }
        if (activeTbl.inRowPr && localName === 'tblHeader') {
          activeTbl.curRow.header = true;
          return undefined;
        }
        if (localName === 'tc' && activeTbl.curRow && !activeTbl.curCell) {
          if (activeTbl.colCursor >= MAX_TABLE_COLS) {
            activeTbl.table.truncated = true;
            pushWarningOnce(warnings, warningCodes, 'TABLE_TRUNCATED', '表格超过 500 行或 50 列上限，已截断显示');
            skipTableSubtreeDepth = 1;
            return undefined;
          }
          const cell = {
            _colStart: activeTbl.colCursor,
            colSpan: 1,
            rowSpan: 1,
            header: activeTbl.curRow.header,
            align: undefined,
            _vMerge: null,
            blocks: [],
          };
          activeTbl.curCell = cell;
          containerStack.push({ kind: 'cell', blocks: cell.blocks });
          return undefined;
        }
        if (localName === 'tcPr' && activeTbl.curCell && !curPara) {
          activeTbl.inCellPr = true;
          return undefined;
        }
        if (activeTbl.inCellPr && activeTbl.curCell) {
          if (localName === 'gridSpan') {
            const rawSpan = parseInt(getAttrLocal(attrs, 'val') || '1', 10);
            if (Number.isFinite(rawSpan) && rawSpan > 1) {
              const remain = MAX_TABLE_COLS - activeTbl.curCell._colStart;
              if (rawSpan > remain) {
                activeTbl.table.truncated = true;
                pushWarningOnce(warnings, warningCodes, 'TABLE_TRUNCATED', '表格超过 500 行或 50 列上限，已截断显示');
              }
              activeTbl.curCell.colSpan = Math.max(1, Math.min(rawSpan, remain));
            }
          } else if (localName === 'vMerge') {
            const v = String(getAttrLocal(attrs, 'val') || '').toLowerCase();
            activeTbl.curCell._vMerge = v === 'restart' ? 'restart' : 'continue';
          }
          return undefined;
        }
      }

      // ── 段落处理 ──────────────────────────────────────────────────────
      if (localName === 'p') {
        curPara = {
          pStyle: null,
          align: undefined,
          outlineLvl: null,
          numId: null,
          ilvl: null,
          runs: [],
          inlineBlocks: [],
        };
        return undefined;
      }
      if (!curPara) return undefined;

      if (localName === 'pPr' && !curRun) {
        inPPr = true;
        return undefined;
      }
      if (inPPr) {
        if (localName === 'pStyle') curPara.pStyle = getAttrLocal(attrs, 'val') || null;
        else if (localName === 'jc') curPara.align = mapAlign(getAttrLocal(attrs, 'val'));
        else if (localName === 'outlineLvl') {
          const n = Number(getAttrLocal(attrs, 'val'));
          if (Number.isInteger(n) && n >= 0 && n <= 8) curPara.outlineLvl = n;
        } else if (localName === 'numPr') inNumPr = true;
        else if (inNumPr && localName === 'numId') curPara.numId = getAttrLocal(attrs, 'val') || null;
        else if (inNumPr && localName === 'ilvl') {
          const n = Number(getAttrLocal(attrs, 'val'));
          if (Number.isInteger(n) && n >= 0) curPara.ilvl = n;
        }
        return undefined;
      }

      // ── 超链接与简单域 ────────────────────────────────────────────────
      if (localName === 'hyperlink') {
        const rid = getAttrLocal(attrs, 'id');
        if (rid) {
          const rel = docRels.get(rid);
          if (rel) {
            const rawTarget = rel.target;
            const safe = sanitizeHttpHref(rawTarget);
            if (safe) {
              activeHyperlink = { href: safe, linkBlocked: false, depth };
            } else {
              blockedExternalCount += 1;
              activeHyperlink = { href: null, linkBlocked: true, depth };
            }
          }
        }
        return undefined;
      }
      if (localName === 'fldSimple') {
        const instr = getAttrLocal(attrs, 'instr') || '';
        const evalRes = evaluateFieldInstruction(instr);
        if (evalRes.kind === 'includepicture') {
          curPara.inlineBlocks.push({ kind: 'block', block: evalRes.block });
        } else if (evalRes.kind === 'hyperlink') {
          fieldStack.push({ phase: 'result', instr, href: evalRes.href, linkBlocked: evalRes.linkBlocked, isSimple: true });
        } else {
          fieldStack.push({ phase: 'result', instr, href: null, linkBlocked: false, isSimple: true });
        }
        return undefined;
      }

      // ── Run 与行内元素 ────────────────────────────────────────────────
      if (localName === 'r') {
        curRun = {};
        return undefined;
      }
      if (!curRun) return undefined;

      if (localName === 'rPr') {
        inRPr = true;
        return undefined;
      }
      if (inRPr) {
        if (localName === 'rStyle') curRun.rStyle = getAttrLocal(attrs, 'val') || null;
        else if (localName === 'b') curRun.bold = isToggleOn(attrs);
        else if (localName === 'i') curRun.italic = isToggleOn(attrs);
        else if (localName === 'u') curRun.underline = isToggleOn(attrs);
        else if (localName === 'strike' || localName === 'dstrike') curRun.strike = isToggleOn(attrs);
        else if (localName === 'color') {
          const c = String(getAttrLocal(attrs, 'val') || '').trim();
          if (HEX6_RE.test(c)) curRun.color = c.toUpperCase();
        } else if (localName === 'rFonts') {
          const f = [
            getAttrLocal(attrs, 'ascii'),
            getAttrLocal(attrs, 'hAnsi'),
            getAttrLocal(attrs, 'cs'),
          ].filter(Boolean).join(' ');
          if (MONO_FONT_RE.test(f)) curRun.code = true;
        }
        return undefined;
      }

      if (localName === 't' || localName === 'instrText') {
        collectTextTag = localName;
        textAcc = '';
        return undefined;
      }
      if (localName === 'tab') {
        curPara.runs.push(buildCleanRun('\t', curRun));
        return undefined;
      }
      if (localName === 'cr') {
        curPara.runs.push(buildCleanRun('\n', curRun, { isLineBreak: true }));
        return undefined;
      }
      if (localName === 'br') {
        const brType = String(getAttrLocal(attrs, 'type') || '').toLowerCase();
        if (brType === 'page') {
          curPara.inlineBlocks.push({ kind: 'block', block: { type: 'pageBreak' } });
        } else {
          curPara.runs.push(buildCleanRun('\n', curRun, { isLineBreak: true }));
        }
        return undefined;
      }
      if (localName === 'fldChar') {
        const ft = String(getAttrLocal(attrs, 'fldCharType') || '').toLowerCase();
        if (ft === 'begin') {
          fieldStack.push({ phase: 'instr', instr: '', href: null, linkBlocked: false });
        } else if (ft === 'separate' && fieldStack.length > 0) {
          const top = fieldStack[fieldStack.length - 1];
          top.phase = 'result';
          const ev = evaluateFieldInstruction(top.instr);
          if (ev.kind === 'includepicture') {
            curPara.inlineBlocks.push({ kind: 'block', block: ev.block });
            top.handled = true;
          } else if (ev.kind === 'hyperlink') {
            top.href = ev.href;
            top.linkBlocked = ev.linkBlocked;
            top.handled = true;
          }
        } else if (ft === 'end' && fieldStack.length > 0) {
          const top = fieldStack.pop();
          if (!top.handled && top.instr) {
            const ev = evaluateFieldInstruction(top.instr);
            if (ev.kind === 'includepicture') {
              curPara.inlineBlocks.push({ kind: 'block', block: ev.block });
            }
          }
        }
        return undefined;
      }
      if (localName === 'drawing') {
        inDrawing = true;
        drawingAlt = '';
        return undefined;
      }
      if (inDrawing) {
        if (localName === 'docPr' || localName === 'cNvPr') {
          const descr = getAttrLocal(attrs, 'descr');
          const name = getAttrLocal(attrs, 'name');
          if (descr && descr.trim()) drawingAlt = descr.trim();
          else if (!drawingAlt && name && name.trim()) drawingAlt = name.trim();
        } else if (localName === 'blip') {
          const embedId = getAttrLocal(attrs, 'embed');
          const linkId = getAttrLocal(attrs, 'link');
          const imgItem = makeImageFromBlip(embedId, linkId, drawingAlt);
          if (imgItem) {
            curPara.inlineBlocks.push(imgItem);
          }
        }
      }
      return undefined;
    },

    onText(text) {
      if (mcSkipDepth > 0 || skipObjectDepth > 0 || skipTableSubtreeDepth > 0) return;
      if (collectTextTag) {
        textAcc += text;
      }
    },

    onClose({ localName, depth }) {
      if (mcSkipDepth > 0) {
        mcSkipDepth -= 1;
        return undefined;
      }
      if (localName === 'AlternateContent' && mcStack.length > 0) {
        mcStack.pop();
        return undefined;
      }
      if (!inBody) return undefined;
      if (localName === 'body') {
        inBody = false;
        return undefined;
      }

      if (skipObjectDepth > 0) {
        skipObjectDepth -= 1;
        return undefined;
      }
      if (skipTableSubtreeDepth > 0) {
        skipTableSubtreeDepth -= 1;
        return undefined;
      }

      if (collectTextTag && localName === collectTextTag) {
        if (collectTextTag === 't' && curPara && curRun && textAcc) {
          // 复杂域的 instr 阶段不输出文本到正文
          const inInstrPhase = fieldStack.length > 0 && fieldStack[fieldStack.length - 1].phase === 'instr';
          if (!inInstrPhase) {
            curPara.runs.push(buildCleanRun(textAcc, curRun));
          }
        } else if (collectTextTag === 'instrText' && fieldStack.length > 0) {
          fieldStack[fieldStack.length - 1].instr += textAcc;
        }
        collectTextTag = null;
        textAcc = '';
        return undefined;
      }

      if (localName === 'drawing') { inDrawing = false; drawingAlt = ''; return undefined; }
      if (localName === 'rPr') { inRPr = false; return undefined; }
      if (localName === 'r') { curRun = null; inRPr = false; return undefined; }
      if (localName === 'numPr') { inNumPr = false; return undefined; }
      if (localName === 'pPr') { inPPr = false; inNumPr = false; return undefined; }
      if (localName === 'hyperlink' && activeHyperlink && activeHyperlink.depth === depth) {
        activeHyperlink = null;
        return undefined;
      }
      if (localName === 'fldSimple' && fieldStack.length > 0 && fieldStack[fieldStack.length - 1].isSimple) {
        fieldStack.pop();
        return undefined;
      }
      if (localName === 'p' && curPara) {
        const stopRes = flushCurParaContent();
        curPara = null;
        inPPr = false;
        inNumPr = false;
        if (stopRes?.stop) return stopRes;
        return undefined;
      }

      const activeTbl = tableStack.length > 0 ? tableStack[tableStack.length - 1] : null;
      if (activeTbl) {
        if (activeTbl.flattened) {
          if (localName === 'tbl') tableStack.pop();
          return undefined;
        }
        if (localName === 'tcPr') { activeTbl.inCellPr = false; return undefined; }
        if (localName === 'tc' && activeTbl.curCell) {
          const finishedCell = activeTbl.curCell;
          activeTbl.curCell = null;
          activeTbl.inCellPr = false;
          activeTbl.colCursor += finishedCell.colSpan;
          activeTbl.curRow.cells.push(finishedCell);
          if (containerStack.length > 1) containerStack.pop();
          return undefined;
        }
        if (localName === 'trPr') { activeTbl.inRowPr = false; return undefined; }
        if (localName === 'tr' && activeTbl.curRow) {
          activeTbl.table.rows.push({ cells: activeTbl.curRow.cells });
          activeTbl.curRow = null;
          activeTbl.inRowPr = false;
          return undefined;
        }
        if (localName === 'tbl') {
          tableStack.pop();
          finalizeTableVMerges(activeTbl.table);
          const stopRes = emitBlock(activeTbl.table);
          if (stopRes?.stop) return stopRes;
          return undefined;
        }
      }
      return undefined;
    },
  });

  // ── 异步探测安全内嵌位图文件头（8 KiB 小分块立即早停，受单文档 128 张与单请求 16 MiB 探头预算约束）───
  const headerCache = new Map();
  let uniqueProbedCount = 0;
  let probeBudgetExhausted = false;
  for (const item of pendingImages) {
    let inspected = headerCache.get(item.entryName);
    if (inspected === undefined) {
      if (uniqueProbedCount >= MAX_DOCX_UNIQUE_IMAGE_PROBES) {
        item.holderArr[item.index] = {
          type: 'imagePlaceholder',
          reason: 'too-large',
          label: '文档内嵌图片数量超过 128 张上限，已跳过显示',
        };
        continue;
      }
      if (probeBudgetExhausted) {
        item.holderArr[item.index] = {
          type: 'imagePlaceholder',
          reason: 'too-large',
          label: '文档内嵌图片头探测累计体积超过安全上限，已跳过显示',
        };
        continue;
      }
      uniqueProbedCount += 1;
      const probeLimit = (item.ext === 'jpg' || item.ext === 'jpeg')
        ? MAX_IMAGE_HEADER_PROBE_BYTES
        : 4096;
      try {
        const head = await archive.probeEntryHeader(item.entryName, probeLimit);
        inspected = inspectImageHeader(head, item.ext);
        headerCache.set(item.entryName, inspected);
      } catch (err) {
        if (err instanceof OfficeError && err.code === 'OFFICE_ASSET_TOO_LARGE') {
          probeBudgetExhausted = true;
          item.holderArr[item.index] = {
            type: 'imagePlaceholder',
            reason: 'too-large',
            label: '文档内嵌图片体积或探头累计超过安全上限，已跳过显示',
          };
          continue;
        }
        throw err;
      }
    }
    if (!inspected) {
      item.holderArr[item.index] = {
        type: 'imagePlaceholder',
        reason: 'unsupported-format',
        label: '内嵌图片格式无效或与扩展名不符',
      };
    } else if (!isImageWithinLimits(inspected)) {
      item.holderArr[item.index] = {
        type: 'imagePlaceholder',
        reason: 'too-large',
        label: '内嵌图片像素超过 4096×4096 或 1600 万像素上限，已跳过显示',
      };
    } else {
      item.holderArr[item.index] = {
        type: 'image',
        entry: item.entryName,
        contentType: inspected.contentType,
        alt: item.alt,
        assetUrl: `/api/files/office/asset?path=${encodeURIComponent(filePath)}&entry=${encodeURIComponent(item.entryName)}`,
      };
    }
  }

  // ── 统一递归统计 stats ──────────────────────────────────────────────────
  let paragraphCount = 0;
  let tableCount = 0;
  let imageCount = 0;
  let placeholderCount = 0;

  const countBlocks = (list) => {
    for (const b of list) {
      if (b.type === 'paragraph' || b.type === 'heading') paragraphCount += 1;
      else if (b.type === 'image') imageCount += 1;
      else if (b.type === 'imagePlaceholder') placeholderCount += 1;
      else if (b.type === 'table') {
        tableCount += 1;
        for (const row of b.rows) {
          for (const cell of row.cells) {
            countBlocks(cell.blocks);
          }
        }
      }
    }
  };
  countBlocks(topBlocks);

  return {
    ok: true,
    format: 'docx',
    docProps,
    stats: {
      paragraphCount,
      tableCount,
      imageCount,
      placeholderCount,
      blockedExternalCount,
      truncated: topTruncated,
    },
    blocks: topBlocks,
    warnings,
  };
}
