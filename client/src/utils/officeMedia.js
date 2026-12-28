// r330: 办公文档（.docx / .xlsx）与音视频前端纯函数工具（零 React 依赖，便于 Node 单元测试）。

export const OFFICE_EXTS = Object.freeze(new Set(['docx', 'xlsx']));
export const AUDIO_EXTS = Object.freeze(new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac']));
export const VIDEO_EXTS = Object.freeze(new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']));

export function fileExtLower(nameOrPath) {
  if (typeof nameOrPath !== 'string' || !nameOrPath) return '';
  const base = nameOrPath.split(/[/\\]+/).filter(Boolean).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function fileBaseName(nameOrPath) {
  if (typeof nameOrPath !== 'string' || !nameOrPath) return '';
  return nameOrPath.split(/[/\\]+/).filter(Boolean).pop() || nameOrPath;
}

/**
 * 判断文件是否属于 r330 本地离线预览类型。
 * @returns {'docx' | 'xlsx' | 'audio' | 'video' | null}
 */
export function officeMediaKind(nameOrPath) {
  const ext = fileExtLower(nameOrPath);
  if (ext === 'docx') return 'docx';
  if (ext === 'xlsx') return 'xlsx';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return null;
}

/**
 * 仅放行安全 http: / https: 外部链接，拒绝 javascript: / file: / data: / mailto: 等危险或非网页协议。
 */
export function safeDocxHref(rawUrl) {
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

/** 将 0-based 列索引转为 Excel 列标头（0->A, 25->Z, 26->AA, 50->AY）。 */
export function colIndexToLabel(zeroBased) {
  if (!Number.isInteger(zeroBased) || zeroBased < 0) return '';
  let n = zeroBased + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * 将 HTMLMediaElement.error.code 映射为清晰中文降级原因（不含磁盘路径）。
 */
export function mediaErrorHint(errorCode, ext = '') {
  const extTag = ext ? `（.${String(ext).toLowerCase()}）` : '';
  switch (errorCode) {
    case 1:
      return '媒体加载已中止，可点击「重试」重新加载。';
    case 2:
      return '读取本地媒体流中断，请检查文件是否仍存在后重试。';
    case 3:
      return `媒体文件${extTag}解码失败，文件可能已损坏或包含不兼容的编码参数。`;
    case 4:
      return `当前浏览器内核无法播放该媒体格式${extTag}，或文件已损坏，请使用系统默认应用打开。`;
    default:
      return `无法播放该媒体文件${extTag}，编码可能不受支持或文件已损坏，请使用系统默认应用打开。`;
  }
}

/**
 * 从 .docx 结构化响应纯内存提取纯文本（供「复制文本」轻量操作，不接触原始二进制）。
 */
export function extractDocxPlainText(docData) {
  if (!docData || !Array.isArray(docData.blocks)) return '';
  const lines = [];

  const runsToText = (runs) => {
    if (!Array.isArray(runs)) return '';
    return runs.map((r) => (r?.isLineBreak ? '\n' : String(r?.text ?? ''))).join('');
  };

  const walkBlocks = (blocks) => {
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'heading' || b.type === 'paragraph') {
        const text = runsToText(b.runs);
        if (b.list) {
          const indent = '  '.repeat(Math.max(0, b.list.level || 0));
          const bullet = b.list.kind === 'number' ? '1. ' : '• ';
          lines.push(`${indent}${bullet}${text}`);
        } else {
          lines.push(text);
        }
      } else if (b.type === 'table' && Array.isArray(b.rows)) {
        for (const row of b.rows) {
          const cellTexts = (row.cells || []).map((cell) => {
            const sub = [];
            for (const cb of cell.blocks || []) {
              if (cb.type === 'heading' || cb.type === 'paragraph') {
                sub.push(runsToText(cb.runs));
              }
            }
            return sub.join(' ').replace(/\s+/g, ' ').trim();
          });
          lines.push(cellTexts.join('\t'));
        }
      } else if (b.type === 'pageBreak') {
        lines.push('---');
      }
    }
  };

  walkBlocks(docData.blocks);
  return lines.join('\n').trim();
}

function escapeCsvField(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * 将 .xlsx 当前窗口页纯内存格式化为 RFC 4180 CSV 文本（供「复制当页 CSV」轻量操作）。
 */
export function formatSheetPageToCsv(activeSheet) {
  if (!activeSheet || !Array.isArray(activeSheet.rows) || activeSheet.rows.length === 0) {
    return '';
  }
  return activeSheet.rows
    .map((row) => (Array.isArray(row) ? row.map((c) => escapeCsvField(c?.v ?? '')).join(',') : ''))
    .join('\n');
}

/** 构造同源 /api/files/read?raw=1 URL。 */
export function buildRawFileUrl(filePath) {
  return `/api/files/read?path=${encodeURIComponent(filePath)}&raw=1`;
}
