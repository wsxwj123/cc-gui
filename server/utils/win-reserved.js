// 统一 Windows 保留设备名判定单一事实源（纯 JS，零 Node/第三方依赖，前后端同源复用）。
// 严格按固定四步提取主干，封堵 `COM¹.png`、`CON .txt`、`COM¹ :stream`、`CONIN$` 等绕过。

const WIN_RESERVED_DEVICE_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3])$/i;
const WIN_RESERVED_CONSOLE_HANDLE_RE = /^(?:CONIN\$|CONOUT\$)$/i;

/**
 * 按固定四步提取 Windows 路径段用于设备名匹配的主干：
 * 1. 按首个 `:` 截断 NTFS ADS 流后缀；
 * 2. 剥离尾随空格与点；
 * 3. 取首个 `.` 之前的部分；
 * 4. 再次剥离尾随空格。
 */
export function extractWindowsDeviceStem(segment) {
  if (typeof segment !== 'string' || !segment) return '';
  // 1. 按首个 `:` 截断 NTFS ADS 流后缀
  const colonIdx = segment.indexOf(':');
  let end = colonIdx >= 0 ? colonIdx : segment.length;
  // 2. 剥离尾随空格(32)与点(46)
  while (end > 0) {
    const c = segment.charCodeAt(end - 1);
    if (c === 32 || c === 46) end -= 1;
    else break;
  }
  if (end === 0) return '';
  // 3. 取首个 `.` 之前的部分（限定在 [0, end) 内）
  const dotIdx = segment.indexOf('.');
  if (dotIdx >= 0 && dotIdx < end) end = dotIdx;
  if (end === 0) return '';
  // 4. 再次剥离尾随空格(32)
  while (end > 0 && segment.charCodeAt(end - 1) === 32) end -= 1;
  if (end === 0) return '';
  return end === segment.length ? segment : segment.slice(0, end);
}

/**
 * 判断已提取主干是否命中 Windows 保留设备名。
 */
export function isWindowsReservedDeviceStem(stem, { includeConsoleHandles = true } = {}) {
  if (typeof stem !== 'string' || stem.length < 3 || stem.length > 7) return false;
  if (WIN_RESERVED_DEVICE_STEM_RE.test(stem)) return true;
  if (includeConsoleHandles !== false && WIN_RESERVED_CONSOLE_HANDLE_RE.test(stem)) return true;
  return false;
}

/**
 * 判断单个路径段是否命中 Windows 保留设备名（先按四步提取主干再匹配）。
 */
export function isWindowsReservedPathSegment(segment, { includeConsoleHandles = true } = {}) {
  if (typeof segment !== 'string' || !segment) return false;
  const stem = extractWindowsDeviceStem(segment);
  if (!stem) return false;
  return isWindowsReservedDeviceStem(stem, { includeConsoleHandles });
}
