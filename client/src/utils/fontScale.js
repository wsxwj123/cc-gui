// r325: 原生 1× 四档字号唯一真相源与老用户一次性幂等迁移（纯函数，支持 Node 单测直调）

export const FONT_SCALE_STORAGE_KEY = 'cgui-ui-font-scale';
export const FONT_SCALE_SCHEMA_KEY = 'cgui-font-scale-schema';
export const FONT_SCALE_SCHEMA_VERSION = 'v2-1x';
export const DEFAULT_FONT_SCALE = 1;
export const MIN_VALID_FONT_SCALE = 0.6;
export const MAX_VALID_FONT_SCALE = 2.0;

export const FONT_SCALES = [
  { id: 'sm', label: '小', value: 0.9 },
  { id: 'md', label: '标准', value: 1 },
  { id: 'lg', label: '大', value: 1.125 },
  { id: 'xl', label: '特大', value: 1.25 },
];

export function snapFontScale(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < MIN_VALID_FONT_SCALE || n > MAX_VALID_FONT_SCALE) {
    return DEFAULT_FONT_SCALE;
  }
  let best = FONT_SCALES[1].value;
  let bestDist = Infinity;
  for (const item of FONT_SCALES) {
    const d = Math.abs(item.value - n);
    if (d < bestDist) {
      bestDist = d;
      best = item.value;
    }
  }
  return best;
}

export function getFontScaleMeta(v) {
  const snapped = snapFontScale(v);
  return FONT_SCALES.find((item) => item.value === snapped) || FONT_SCALES[1];
}

export function normalizeFontScaleInput(v) {
  return snapFontScale(v);
}

function safeSetItem(storage, key, val) {
  try { storage?.setItem?.(key, val); } catch {}
}

/**
 * 读取并执行一次性无感迁移（幂等），同时执行前置数值域守卫：
 * - 非数值、空串、超界（< 0.6 或 > 2.0）或存储访问异常，无论是否存在哨兵均回落并自愈写入 '1' 与 'v2-1x'
 * - 未存旧值且无哨兵：直接写入 '1' 与 'v2-1x'
 * - 有合法旧值且无哨兵：按老版本 zoom 区间迁移至原生 1× 四档并落盘哨兵
 * - 已有哨兵且值合法：直接吸附至四档，绝不二次迁移
 */
export function resolveAndMigrateFontScale(storage) {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_FONT_SCALE;
  let raw = null;
  let schema = null;
  try {
    raw = storage.getItem(FONT_SCALE_STORAGE_KEY);
    schema = storage.getItem(FONT_SCALE_SCHEMA_KEY);
  } catch {
    return DEFAULT_FONT_SCALE;
  }

  const hasRaw = raw !== null && raw !== undefined;
  const parsed = (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  const isValid = hasRaw && Number.isFinite(parsed) && parsed >= MIN_VALID_FONT_SCALE && parsed <= MAX_VALID_FONT_SCALE;

  // 前置合法数值域守卫：未存值、非数值、空串或超界值一律安全落位至 '1'
  if (!isValid) {
    if (hasRaw || schema !== FONT_SCALE_SCHEMA_VERSION) {
      safeSetItem(storage, FONT_SCALE_STORAGE_KEY, String(DEFAULT_FONT_SCALE));
      safeSetItem(storage, FONT_SCALE_SCHEMA_KEY, FONT_SCALE_SCHEMA_VERSION);
    }
    return DEFAULT_FONT_SCALE;
  }

  // 已完成 v2-1x 迁移：仅吸附至最近合法档位，不再二次迁移
  if (schema === FONT_SCALE_SCHEMA_VERSION) {
    return snapFontScale(parsed);
  }

  // 老用户首次升级：一次性无感区间映射
  let migrated = DEFAULT_FONT_SCALE;
  if (parsed >= 1.10 && parsed <= 1.30) {
    migrated = 1; // 旧默认 / 1.2×「大」 → 新「标准 1×」
  } else if (parsed >= MIN_VALID_FONT_SCALE && parsed < 1.10) {
    migrated = 0.9; // 旧「小 0.9」/ 主动调小「中 1.0」 → 新「小」
  } else if (parsed > 1.30 && parsed <= MAX_VALID_FONT_SCALE) {
    migrated = 1.25; // 旧「超大 1.45」 → 新「特大」
  }

  safeSetItem(storage, FONT_SCALE_STORAGE_KEY, String(migrated));
  safeSetItem(storage, FONT_SCALE_SCHEMA_KEY, FONT_SCALE_SCHEMA_VERSION);
  return migrated;
}

export function applyFontScaleToDocument(scale, doc = typeof document !== 'undefined' ? document : null) {
  const meta = getFontScaleMeta(scale);
  if (!doc || !doc.documentElement) return meta;
  const root = doc.documentElement;
  try {
    if (root.style.zoom !== '') root.style.zoom = '';
    const nextScale = String(meta.value);
    const nextFs = `${16 * meta.value}px`;
    if (typeof root.style.getPropertyValue !== 'function' || root.style.getPropertyValue('--ui-zoom') !== '1') {
      root.style.setProperty('--ui-zoom', '1');
    }
    if (typeof root.style.getPropertyValue !== 'function' || root.style.getPropertyValue('--ui-font-scale') !== nextScale) {
      root.style.setProperty('--ui-font-scale', nextScale);
    }
    if (typeof root.getAttribute !== 'function' || root.getAttribute('data-cgui-font-scale') !== meta.id) {
      root.setAttribute('data-cgui-font-scale', meta.id);
    }
    if (root.style.fontSize !== nextFs) root.style.fontSize = nextFs;
  } catch {}
  return meta;
}
