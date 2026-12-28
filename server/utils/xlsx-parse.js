// r330: 纯本地零依赖 .xlsx 流式分页解析器（零公式执行、防 ReDoS 数字格式词法扫描、
// 1900/1904/闰年60 UTC 日期、50000×500 稀疏截断、跨页合并相对坐标裁剪）。
import { OfficeError, assertNoMacroEntries } from './ooxml-zip.js';
import {
  parseContentTypes,
  parseOoxmlRels,
  parseZipXmlStream,
  sanitizeHttpHref,
} from './ooxml-xml.js';

const XLSX_MAIN_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
export const MAX_XLSX_SHEETS = 64;
export const MAX_XLSX_SHARED_STRINGS = 200_000;
export const MAX_XLSX_ROWS = 50_000;
export const MAX_XLSX_COLS = 500;
export const DEFAULT_XLSX_ROW_LIMIT = 200;
export const MAX_XLSX_ROW_LIMIT = 500;
export const DEFAULT_XLSX_COL_LIMIT = 50;
export const MAX_XLSX_COL_LIMIT = 100;

const BUILTIN_NUM_FMTS = Object.freeze(Object.assign(Object.create(null), {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'yyyy-mm-dd',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'yyyy-mm-dd h:mm',
  37: '#,##0;(#,##0)',
  38: '#,##0;(#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;(#,##0.00)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mmss.0',
  48: '##0.0E+0',
}));

const BUILTIN_DATE_FMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

function getAttrLocal(attrs, targetLocal) {
  if (!attrs) return undefined;
  if (Object.hasOwn(attrs, targetLocal)) return attrs[targetLocal];
  const suffix = `:${targetLocal}`;
  for (const k of Object.keys(attrs)) {
    if (k.endsWith(suffix)) return attrs[k];
  }
  return undefined;
}

function pushWarningOnce(warnings, seenCodes, code, message) {
  if (seenCodes.has(code)) return;
  seenCodes.add(code);
  warnings.push({ code, message });
}

/** 将列字母（A/Z/AA/SL）转为 0-based 列号，非法返回 -1。 */
export function parseColLetters(letters) {
  if (typeof letters !== 'string' || !letters || letters.length > 4) return -1;
  let n = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

/** 解析单元格坐标如 "AB12" -> { row: 11, col: 27 }（0-based），非法返回 null。 */
export function parseCellRef(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  let i = 0;
  while (i < ref.length) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) i += 1;
    else break;
  }
  if (i === 0 || i >= ref.length) return null;
  const col = parseColLetters(ref.slice(0, i));
  const rowStr = ref.slice(i);
  if (!/^\d+$/.test(rowStr)) return null;
  const row = Number(rowStr) - 1;
  if (col < 0 || !Number.isSafeInteger(row) || row < 0) return null;
  return { row, col };
}

/** 解析合并区域 "A1:C3" -> { r1, c1, r2, c2 }（0-based 闭区间），非法返回 null。 */
export function parseMergeRef(ref) {
  if (typeof ref !== 'string') return null;
  const idx = ref.indexOf(':');
  if (idx === -1) {
    const one = parseCellRef(ref.trim());
    return one ? { r1: one.row, c1: one.col, r2: one.row, c2: one.col } : null;
  }
  const a = parseCellRef(ref.slice(0, idx).trim());
  const b = parseCellRef(ref.slice(idx + 1).trim());
  if (!a || !b) return null;
  return {
    r1: Math.min(a.row, b.row),
    c1: Math.min(a.col, b.col),
    r2: Math.max(a.row, b.row),
    c2: Math.max(a.col, b.col),
  };
}

// ── 线性无 ReDoS 数字与日期格式分析与格式化 ──────────────────────────────────
function stripFormatLiterals(rawFmt) {
  const s = String(rawFmt || '').slice(0, 128);
  let out = '';
  let currency = '';
  let inQuotes = false;
  let inBracket = false;
  let bracketBuf = '';

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (inBracket) {
      if (ch === ']') {
        inBracket = false;
        // 识别 [$¥-804] 等货币符号
        if (bracketBuf.startsWith('$') && bracketBuf.length >= 2) {
          const dash = bracketBuf.indexOf('-');
          const sym = dash > 1 ? bracketBuf.slice(1, dash) : bracketBuf.slice(1);
          if (sym && !currency) currency = sym;
        }
        bracketBuf = '';
      } else {
        bracketBuf += ch;
      }
      continue;
    }
    if (ch === ';') break; // 仅取正数格式主段
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === '[') { inBracket = true; bracketBuf = ''; continue; }
    if (ch === '\\' || ch === '_' || ch === '*') { i += 1; continue; }
    if ((ch === '$' || ch === '¥' || ch === '€' || ch === '£') && !currency) {
      currency = ch;
      continue;
    }
    out += ch;
  }
  return { pattern: out, currency };
}

export function isDateNumberFormat(numFmtId, formatCode) {
  if (BUILTIN_DATE_FMT_IDS.has(numFmtId)) return true;
  if (!formatCode) return false;
  const { pattern } = stripFormatLiterals(formatCode);
  const low = pattern.toLowerCase();
  if (!low || low === 'general') return false;
  // 排除纯数字/科学计数/百分比模式
  if (low.includes('#') || low.includes('%') || low.includes('e+') || low.includes('e-')) return false;
  return /[ymdhs]/.test(low);
}

/** 按 UTC 转换 Excel 序列号日期，兼容 1900 闰年序列号 60 与 1904 日期基准。 */
export function formatExcelDateSerial(serial, { date1904 = false, includeTime = false } = {}) {
  if (!Number.isFinite(serial)) return String(serial);
  const intPart = Math.floor(serial);
  const fracPart = Math.max(0, serial - intPart);
  const pad2 = (n) => String(n).padStart(2, '0');

  let dateStr;
  if (!date1904 && intPart === 60) {
    dateStr = '1900-02-29';
  } else {
    let utcMs;
    if (date1904) {
      utcMs = Date.UTC(1904, 0, 1) + intPart * 86_400_000;
    } else {
      const days = intPart < 60 ? intPart : intPart - 1;
      utcMs = Date.UTC(1899, 11, 31) + days * 86_400_000;
    }
    const dt = new Date(utcMs);
    if (Number.isNaN(dt.getTime())) return String(serial);
    dateStr = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  }

  if (includeTime && fracPart > 1e-9) {
    const totalSec = Math.round(fracPart * 86400);
    const hh = Math.floor(totalSec / 3600) % 24;
    const mm = Math.floor((totalSec % 3600) / 60);
    const ss = totalSec % 60;
    return `${dateStr} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  }
  return dateStr;
}

function addThousandsSep(intDigits) {
  const neg = intDigits.startsWith('-');
  const body = neg ? intDigits.slice(1) : intDigits;
  let res = '';
  for (let i = 0; i < body.length; i += 1) {
    const rev = body.length - i;
    if (i > 0 && rev % 3 === 0) res += ',';
    res += body[i];
  }
  return neg ? `-${res}` : res;
}

export function formatExcelNumber(num, numFmtId, formatCode, { date1904 = false } = {}) {
  if (!Number.isFinite(num)) return { v: String(num), isDate: false };
  const code = formatCode ?? BUILTIN_NUM_FMTS[numFmtId] ?? '';
  if (isDateNumberFormat(numFmtId, code)) {
    const { pattern } = stripFormatLiterals(code);
    const includeTime = /[hs]/i.test(pattern);
    return { v: formatExcelDateSerial(num, { date1904, includeTime }), isDate: true };
  }
  if (!code || code.toLowerCase() === 'general') {
    return { v: String(num), isDate: false };
  }

  const { pattern, currency } = stripFormatLiterals(code);
  const isPercent = pattern.includes('%');
  const isSci = /e[+-]/i.test(pattern);
  const hasGrouping = pattern.includes(',');

  let decimals = null;
  const dotIdx = pattern.indexOf('.');
  if (dotIdx !== -1) {
    let count = 0;
    for (let i = dotIdx + 1; i < pattern.length; i += 1) {
      const ch = pattern[i];
      if (ch === '0' || ch === '#') count += 1;
      else break;
    }
    decimals = Math.min(count, 10);
  } else if (/[0#]/.test(pattern)) {
    decimals = 0;
  }

  if (isPercent) {
    const scaled = num * 100;
    const body = decimals !== null ? scaled.toFixed(decimals) : String(scaled);
    return { v: `${body}%`, isDate: false };
  }
  if (isSci) {
    const body = num.toExponential(decimals ?? 2).toUpperCase();
    return { v: body, isDate: false };
  }

  let formatted;
  if (decimals !== null) {
    formatted = num.toFixed(decimals);
  } else {
    formatted = String(num);
  }
  if (hasGrouping) {
    const parts = formatted.split('.');
    parts[0] = addThousandsSep(parts[0]);
    formatted = parts.join('.');
  }
  if (currency) {
    formatted = formatted.startsWith('-')
      ? `-${currency}${formatted.slice(1)}`
      : `${currency}${formatted}`;
  }
  return { v: formatted, isDate: false };
}

function mapHAlign(raw) {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'left') return 'left';
  if (v === 'center' || v === 'centercontinuous') return 'center';
  if (v === 'right') return 'right';
  return undefined;
}

async function parseWorkbook(archive, wbPartPath) {
  let date1904 = false;
  const sheets = [];
  await parseZipXmlStream(archive, wbPartPath, {
    onOpen({ localName, attrs }) {
      if (localName === 'workbookPr') {
        const d1904 = String(getAttrLocal(attrs, 'date1904') || '').toLowerCase();
        if (d1904 === '1' || d1904 === 'true') date1904 = true;
      } else if (localName === 'sheet') {
        if (sheets.length >= MAX_XLSX_SHEETS) return;
        const name = typeof attrs.name === 'string' ? attrs.name : `Sheet${sheets.length + 1}`;
        const rawState = String(attrs.state || 'visible');
        const state = (rawState === 'hidden' || rawState === 'veryHidden') ? rawState : 'visible';
        const rId = getAttrLocal(attrs, 'id') || '';
        sheets.push({ index: sheets.length, name, state, rId });
      }
    },
  });
  return { date1904, sheets };
}

async function parseStylesXml(archive, wbRels, wbDir) {
  const numFmts = new Map(); // id -> formatCode
  const cellXfs = [];        // [{ numFmtId, align }]
  let stylesPath = null;
  for (const rel of wbRels.values()) {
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
  const fallback = wbDir ? `${wbDir}/styles.xml` : 'styles.xml';
  if (!stylesPath && archive.hasEntry(fallback)) stylesPath = fallback;
  if (!stylesPath) return { numFmts, cellXfs };

  let inCellXfs = false;
  let curXf = null;

  await parseZipXmlStream(archive, stylesPath, {
    onOpen({ localName, attrs }) {
      if (localName === 'numFmt') {
        const id = Number(attrs.numFmtId);
        const code = typeof attrs.formatCode === 'string' ? attrs.formatCode : '';
        if (Number.isInteger(id) && id >= 0 && code) numFmts.set(id, code);
      } else if (localName === 'cellXfs') {
        inCellXfs = true;
      } else if (inCellXfs && localName === 'xf') {
        const numFmtId = Number(attrs.numFmtId ?? 0);
        curXf = { numFmtId: Number.isInteger(numFmtId) ? numFmtId : 0, align: undefined };
      } else if (curXf && localName === 'alignment') {
        curXf.align = mapHAlign(attrs.horizontal);
      }
    },
    onClose({ localName }) {
      if (localName === 'xf' && inCellXfs && curXf) {
        cellXfs.push(curXf);
        curXf = null;
      } else if (localName === 'cellXfs') {
        inCellXfs = false;
      }
    },
  });

  return { numFmts, cellXfs };
}

async function parseSharedStringsXml(archive, wbRels, wbDir) {
  let sstPath = null;
  for (const rel of wbRels.values()) {
    if (
      rel.type.toLowerCase().endsWith('/sharedstrings')
      && rel.resolved
      && !rel.resolved.external
      && archive.hasEntry(rel.resolved.partPath)
    ) {
      sstPath = rel.resolved.partPath;
      break;
    }
  }
  const fallback = wbDir ? `${wbDir}/sharedStrings.xml` : 'sharedStrings.xml';
  if (!sstPath && archive.hasEntry(fallback)) sstPath = fallback;
  if (!sstPath) return { available: false, strings: [] };

  const strings = [];
  let inSi = false;
  let rPhDepth = 0;
  let inT = false;
  let acc = '';

  await parseZipXmlStream(archive, sstPath, {
    onOpen({ localName }) {
      if (localName === 'si') {
        if (strings.length >= MAX_XLSX_SHARED_STRINGS) {
          throw new OfficeError(413, 'OFFICE_TOO_LARGE', '工作簿共享字符串条数超过 200000 条上限');
        }
        inSi = true;
        acc = '';
      } else if (inSi && localName === 'rPh') {
        rPhDepth += 1;
      } else if (inSi && rPhDepth === 0 && localName === 't') {
        inT = true;
      }
    },
    onText(t) {
      if (inSi && rPhDepth === 0 && inT) acc += t;
    },
    onClose({ localName }) {
      if (localName === 't') {
        inT = false;
      } else if (localName === 'rPh' && rPhDepth > 0) {
        rPhDepth -= 1;
      } else if (localName === 'si' && inSi) {
        strings.push(acc);
        inSi = false;
        inT = false;
        rPhDepth = 0;
        acc = '';
      }
    },
  });

  return { available: true, strings };
}

/**
 * 解析 .xlsx 指定工作表及行列分页窗口。
 */
export async function parseXlsxArchive(archive, {
  sheetIndex = 0,
  rowOffset = 0,
  rowLimit = DEFAULT_XLSX_ROW_LIMIT,
  colOffset = 0,
  colLimit = DEFAULT_XLSX_COL_LIMIT,
} = {}) {
  assertNoMacroEntries(archive);
  const contentTypes = await parseContentTypes(archive);
  const rootRels = await parseOoxmlRels(archive, '_rels/.rels', '');

  let wbPartPath = null;
  for (const rel of rootRels.values()) {
    if (rel.type.toLowerCase().endsWith('/officedocument')) {
      if (!rel.resolved || rel.resolved.external) {
        throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '工作簿主部件关系无效');
      }
      wbPartPath = rel.resolved.partPath;
      break;
    }
  }
  if (!wbPartPath || !archive.hasEntry(wbPartPath)) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '工作簿缺少主部件或关系无效');
  }
  const mainCt = (contentTypes.overrides.get(wbPartPath) || '').toLowerCase();
  if (mainCt !== XLSX_MAIN_CT) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '主部件内容类型与 .xlsx 不一致');
  }

  const wbDir = wbPartPath.includes('/') ? wbPartPath.slice(0, wbPartPath.lastIndexOf('/')) : '';
  const wbBase = wbPartPath.includes('/') ? wbPartPath.slice(wbPartPath.lastIndexOf('/') + 1) : wbPartPath;
  const wbRelsPath = wbDir ? `${wbDir}/_rels/${wbBase}.rels` : `_rels/${wbBase}.rels`;

  const wbRels = await parseOoxmlRels(archive, wbRelsPath, wbDir);
  const { date1904, sheets } = await parseWorkbook(archive, wbPartPath);
  if (sheets.length === 0 || sheetIndex < 0 || sheetIndex >= sheets.length) {
    throw new OfficeError(400, 'OFFICE_SHEET_OUT_OF_RANGE', '请求的工作表索引超出范围');
  }

  const pageSize = Math.min(rowLimit, MAX_XLSX_ROW_LIMIT);
  const colPageSize = Math.min(colLimit, MAX_XLSX_COL_LIMIT);

  const warnings = [];
  const warningCodes = new Set();
  const sheetsOut = sheets.map(({ index, name, state }) => ({ index, name, state }));
  const targetSheet = sheets[sheetIndex];

  const rel = wbRels.get(targetSheet.rId);
  if (!rel || !rel.resolved || rel.resolved.external) {
    throw new OfficeError(400, 'OFFICE_UNSUPPORTED_FORMAT', '工作表关系指向无效或为外部链接');
  }
  const relTypeLow = rel.type.toLowerCase();
  const sheetPartPath = rel.resolved.partPath;

  const emptyActiveSheet = () => ({
    index: targetSheet.index,
    name: targetSheet.name,
    totalRows: 0,
    totalCols: 0,
    rowOffset,
    pageSize,
    colOffset,
    colPageSize,
    hasMoreRows: false,
    hasMoreCols: false,
    truncatedRows: false,
    truncatedCols: false,
    merges: [],
    rows: [],
  });

  if (
    relTypeLow.includes('chartsheet')
    || relTypeLow.includes('dialogsheet')
    || !archive.hasEntry(sheetPartPath)
  ) {
    pushWarningOnce(
      warnings,
      warningCodes,
      'UNSUPPORTED_SHEET_TYPE',
      '当前工作表为图表表或不含单元格数据的非标准工作表',
    );
    return {
      ok: true,
      format: 'xlsx',
      sheets: sheetsOut,
      activeSheet: emptyActiveSheet(),
      warnings,
    };
  }

  // 解析 styles、sharedStrings 及目标工作表 .rels（如存在均按需流式读取，纳入 64 MiB 请求总预算）
  const styles = await parseStylesXml(archive, wbRels, wbDir);
  const sst = await parseSharedStringsXml(archive, wbRels, wbDir);

  const shDir = sheetPartPath.includes('/') ? sheetPartPath.slice(0, sheetPartPath.lastIndexOf('/')) : '';
  const shBase = sheetPartPath.includes('/') ? sheetPartPath.slice(sheetPartPath.lastIndexOf('/') + 1) : sheetPartPath;
  const shRelsPath = shDir ? `${shDir}/_rels/${shBase}.rels` : `_rels/${shBase}.rels`;
  const shRels = await parseOoxmlRels(archive, shRelsPath, shDir);

  // 流式扫描目标 sheet.xml
  let isUnsupportedRoot = false;
  let seenRootTag = false;
  let inSheetData = false;
  let curRowIdx = -1;
  let nextColIdx = 0;
  let skipRowCells = false;

  let maxRowSeen = -1;
  let maxColSeen = -1;
  let truncatedRows = false;
  let truncatedCols = false;

  const winRowEnd = rowOffset + pageSize;
  const winColEnd = colOffset + colPageSize;
  const windowCells = new Map(); // `${row}:${col}` -> rawCell

  let curCell = null; // 仅在窗口内才分配，窗外为 null
  let inV = false;
  let inF = false;
  let inIs = false;
  let isRPhDepth = 0;
  let inIsT = false;
  let vBuf = '';
  let fBuf = '';
  let isBuf = '';

  const rawMerges = [];
  const rawHyperlinks = new Map(); // `${row}:${col}` -> safeHref

  await parseZipXmlStream(archive, sheetPartPath, {
    onOpen({ localName, attrs }) {
      if (!seenRootTag) {
        seenRootTag = true;
        if (localName === 'chartsheet' || localName === 'dialogsheet') {
          isUnsupportedRoot = true;
          return { stop: true };
        }
      }
      if (localName === 'sheetData') {
        inSheetData = true;
        return undefined;
      }
      if (inSheetData) {
        if (localName === 'row') {
          const rAttr = attrs.r;
          if (rAttr !== undefined && /^\d+$/.test(String(rAttr))) {
            curRowIdx = Number(rAttr) - 1;
          } else {
            curRowIdx += 1;
          }
          nextColIdx = 0;
          if (curRowIdx >= MAX_XLSX_ROWS) {
            truncatedRows = true;
            skipRowCells = true;
            pushWarningOnce(warnings, warningCodes, 'ROWS_TRUNCATED', '工作表行数超过 50000 行上限，已截断显示');
          } else {
            skipRowCells = false;
          }
          return undefined;
        }
        if (localName === 'c') {
          if (skipRowCells || curRowIdx < 0) {
            curCell = null;
            return undefined;
          }
          let rIdx = curRowIdx;
          let cIdx = nextColIdx;
          if (typeof attrs.r === 'string' && attrs.r) {
            const parsed = parseCellRef(attrs.r);
            if (parsed) {
              rIdx = parsed.row;
              cIdx = parsed.col;
            }
          }
          nextColIdx = cIdx + 1;
          if (rIdx >= MAX_XLSX_ROWS) {
            truncatedRows = true;
            pushWarningOnce(warnings, warningCodes, 'ROWS_TRUNCATED', '工作表行数超过 50000 行上限，已截断显示');
            curCell = null;
            return undefined;
          }
          if (cIdx >= MAX_XLSX_COLS) {
            truncatedCols = true;
            pushWarningOnce(warnings, warningCodes, 'COLS_TRUNCATED', '工作表列数超过 500 列上限，已截断显示');
            curCell = null;
            return undefined;
          }
          if (rIdx > maxRowSeen) maxRowSeen = rIdx;
          if (cIdx > maxColSeen) maxColSeen = cIdx;

          if (rIdx >= rowOffset && rIdx < winRowEnd && cIdx >= colOffset && cIdx < winColEnd) {
            const sIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
            curCell = {
              row: rIdx,
              col: cIdx,
              t: typeof attrs.t === 'string' ? attrs.t : '',
              s: Number.isInteger(sIdx) && sIdx >= 0 ? sIdx : -1,
              hasV: false,
              v: '',
              hasF: false,
              f: '',
              hasIs: false,
              isText: '',
            };
            vBuf = '';
            fBuf = '';
            isBuf = '';
          } else {
            curCell = null;
          }
          return undefined;
        }
        if (curCell) {
          if (localName === 'v') { inV = true; curCell.hasV = true; }
          else if (localName === 'f') { inF = true; curCell.hasF = true; }
          else if (localName === 'is') { inIs = true; curCell.hasIs = true; }
          else if (inIs && localName === 'rPh') { isRPhDepth += 1; }
          else if (inIs && isRPhDepth === 0 && localName === 't') { inIsT = true; }
        }
        return undefined;
      }

      // 位于 </sheetData> 之后的合并单元格与超链接：按当前窗口即时过滤，避免百万级窗外条目常驻内存
      if (localName === 'mergeCell') {
        const parsed = parseMergeRef(attrs.ref);
        if (parsed) {
          let { r1, c1, r2, c2 } = parsed;
          if (r1 >= MAX_XLSX_ROWS || c1 >= MAX_XLSX_COLS) {
            pushWarningOnce(warnings, warningCodes, 'MERGES_CLIPPED', '部分合并单元格超出解析范围，已裁剪');
          } else {
            if (r2 >= MAX_XLSX_ROWS || c2 >= MAX_XLSX_COLS) {
              r2 = Math.min(r2, MAX_XLSX_ROWS - 1);
              c2 = Math.min(c2, MAX_XLSX_COLS - 1);
              pushWarningOnce(warnings, warningCodes, 'MERGES_CLIPPED', '部分合并单元格超出解析范围，已裁剪');
            }
            if (r2 >= rowOffset && r1 < winRowEnd && c2 >= colOffset && c1 < winColEnd) {
              rawMerges.push({ r1, c1, r2, c2 });
            }
          }
        }
      } else if (localName === 'hyperlink') {
        const ref = parseCellRef(attrs.ref);
        const rId = getAttrLocal(attrs, 'id');
        if (
          ref
          && rId
          && ref.row >= rowOffset && ref.row < winRowEnd
          && ref.col >= colOffset && ref.col < winColEnd
        ) {
          const hRel = shRels.get(rId);
          if (hRel && hRel.target) {
            const safeHref = sanitizeHttpHref(hRel.target);
            if (safeHref) {
              rawHyperlinks.set(`${ref.row}:${ref.col}`, safeHref);
            }
          }
        }
      }
      return undefined;
    },

    onText(text) {
      if (!curCell) return;
      if (inV) vBuf += text;
      else if (inF) fBuf += text;
      else if (inIs && isRPhDepth === 0 && inIsT) isBuf += text;
    },

    onClose({ localName }) {
      if (localName === 'sheetData') {
        inSheetData = false;
        return;
      }
      if (localName === 'v') inV = false;
      else if (localName === 'f') inF = false;
      else if (localName === 't' && inIs) inIsT = false;
      else if (localName === 'rPh' && isRPhDepth > 0) isRPhDepth -= 1;
      else if (localName === 'is') { inIs = false; isRPhDepth = 0; inIsT = false; }
      else if (localName === 'c' && curCell) {
        curCell.v = vBuf;
        curCell.f = fBuf;
        curCell.isText = isBuf;
        windowCells.set(`${curCell.row}:${curCell.col}`, curCell);
        curCell = null;
        inV = false;
        inF = false;
        inIs = false;
        inIsT = false;
        isRPhDepth = 0;
      } else if (localName === 'row') {
        skipRowCells = false;
      }
    },
  });

  if (isUnsupportedRoot) {
    pushWarningOnce(
      warnings,
      warningCodes,
      'UNSUPPORTED_SHEET_TYPE',
      '当前工作表为图表表或不含单元格数据的非标准工作表',
    );
    return {
      ok: true,
      format: 'xlsx',
      sheets: sheetsOut,
      activeSheet: emptyActiveSheet(),
      warnings,
    };
  }

  const totalRows = truncatedRows ? MAX_XLSX_ROWS : (maxRowSeen >= 0 ? maxRowSeen + 1 : 0);
  const totalCols = truncatedCols ? MAX_XLSX_COLS : (maxColSeen >= 0 ? maxColSeen + 1 : 0);

  if (rowOffset >= totalRows || colOffset >= totalCols || totalRows === 0 || totalCols === 0) {
    return {
      ok: true,
      format: 'xlsx',
      sheets: sheetsOut,
      activeSheet: {
        index: targetSheet.index,
        name: targetSheet.name,
        totalRows,
        totalCols,
        rowOffset,
        pageSize,
        colOffset,
        colPageSize,
        hasMoreRows: false,
        hasMoreCols: false,
        truncatedRows,
        truncatedCols,
        merges: [],
        rows: [],
      },
      warnings,
    };
  }

  const winRows = Math.min(pageSize, totalRows - rowOffset);
  const winCols = Math.min(colPageSize, totalCols - colOffset);

  const buildCell = (raw, href) => {
    const xf = raw.s >= 0 && raw.s < styles.cellXfs.length ? styles.cellXfs[raw.s] : null;
    const align = xf?.align;
    const formulaText = raw.hasF && raw.f.trim() ? raw.f.trim() : null;

    let cell;
    if (raw.t === 'inlineStr') {
      cell = { v: raw.isText, t: 's' };
    } else if (raw.t === 's') {
      if (!sst.available) {
        pushWarningOnce(warnings, warningCodes, 'SHARED_STRINGS_UNAVAILABLE', '工作簿缺少共享字符串表，部分文本可能为空');
        cell = { v: '', t: 's' };
      } else {
        const idx = Number(raw.v.trim());
        const text = Number.isInteger(idx) && idx >= 0 && idx < sst.strings.length ? sst.strings[idx] : '';
        cell = { v: text, t: 's' };
      }
    } else if (raw.t === 'str') {
      cell = { v: raw.v, t: 's' };
    } else if (raw.t === 'b') {
      const truthy = raw.v.trim() === '1' || raw.v.trim().toLowerCase() === 'true';
      cell = { v: truthy ? 'TRUE' : 'FALSE', t: 'b', raw: truthy };
    } else if (raw.t === 'e') {
      cell = { v: raw.v.trim() || '#VALUE!', t: 'e' };
    } else if (raw.t === 'd') {
      cell = { v: raw.v.trim(), t: 'd' };
    } else if (!raw.hasV || raw.v.trim() === '') {
      if (formulaText) {
        cell = { v: formulaText, t: 'f', formula: formulaText };
      } else {
        cell = { v: '', t: 'empty' };
      }
    } else {
      // 数值或日期序列号
      const num = Number(raw.v.trim());
      if (Number.isFinite(num)) {
        const numFmtId = xf?.numFmtId ?? 0;
        const fmtCode = styles.numFmts.get(numFmtId);
        const formatted = formatExcelNumber(num, numFmtId, fmtCode, { date1904 });
        if (formatted.isDate) {
          cell = { v: formatted.v, t: 'd' };
        } else {
          cell = { v: formatted.v, t: 'n', raw: num };
        }
      } else {
        cell = { v: raw.v, t: 's' };
      }
    }

    if (formulaText && cell.t !== 'f') {
      cell.formula = formulaText;
    }
    if (align && cell.t !== 'empty') {
      cell.align = align;
    }
    if (href && cell.t !== 'empty') {
      cell.href = href;
    }
    return cell;
  };

  // 组装对齐的二维行数组（保留空行与空单元格）
  const rows = new Array(winRows);
  for (let r = 0; r < winRows; r += 1) {
    const absRow = rowOffset + r;
    const rowArr = new Array(winCols);
    for (let c = 0; c < winCols; c += 1) {
      const absCol = colOffset + c;
      const key = `${absRow}:${absCol}`;
      const raw = windowCells.get(key);
      if (!raw) {
        rowArr[c] = { v: '', t: 'empty' };
      } else {
        rowArr[c] = buildCell(raw, rawHyperlinks.get(key));
      }
    }
    rows[r] = rowArr;
  }

  // 合并单元格：先按 50000×500 硬上限夹紧，再按当前窗口相对坐标裁剪
  const merges = [];
  const winLastRow = rowOffset + winRows - 1;
  const winLastCol = colOffset + winCols - 1;
  for (const m of rawMerges) {
    let { r1, c1, r2, c2 } = m;
    if (r1 >= MAX_XLSX_ROWS || c1 >= MAX_XLSX_COLS) {
      pushWarningOnce(warnings, warningCodes, 'MERGES_CLIPPED', '部分合并单元格超出解析范围，已裁剪');
      continue;
    }
    if (r2 >= MAX_XLSX_ROWS || c2 >= MAX_XLSX_COLS) {
      r2 = Math.min(r2, MAX_XLSX_ROWS - 1);
      c2 = Math.min(c2, MAX_XLSX_COLS - 1);
      pushWarningOnce(warnings, warningCodes, 'MERGES_CLIPPED', '部分合并单元格超出解析范围，已裁剪');
    }
    const interR1 = Math.max(r1, rowOffset);
    const interR2 = Math.min(r2, winLastRow);
    const interC1 = Math.max(c1, colOffset);
    const interC2 = Math.min(c2, winLastCol);
    if (interR1 > interR2 || interC1 > interC2) continue;
    merges.push({
      r: interR1 - rowOffset,
      c: interC1 - colOffset,
      rowSpan: interR2 - interR1 + 1,
      colSpan: interC2 - interC1 + 1,
      clippedFromPrevRow: r1 < rowOffset,
      clippedFromPrevCol: c1 < colOffset,
    });
  }

  return {
    ok: true,
    format: 'xlsx',
    sheets: sheetsOut,
    activeSheet: {
      index: targetSheet.index,
      name: targetSheet.name,
      totalRows,
      totalCols,
      rowOffset,
      pageSize,
      colOffset,
      colPageSize,
      hasMoreRows: rowOffset + winRows < totalRows,
      hasMoreCols: colOffset + winCols < totalCols,
      truncatedRows,
      truncatedCols,
      merges,
      rows,
    },
    warnings,
  };
}
