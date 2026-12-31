// r349 M1: 布局尺寸唯一真源（cgui-layout-dims-v1）双类白名单、水填充权重钳位、历史 3 键迁移与一键重置。
// 零 React/JSX 依赖，供浏览器 Hook（useBoundaryDrag.js）与 Node 白盒单测直接导入。

export const STORAGE_KEY_LAYOUT_DIMS = 'cgui-layout-dims-v1';
export const STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO = 'cgui-side-branch-split-ratio';
export const DEFAULT_SIDE_BRANCH_SPLIT_RATIO = 0.38;
export const SIDE_BRANCH_SPLIT_RATIO_MIN = 0.20;
export const SIDE_BRANCH_SPLIT_RATIO_MAX = 0.65;
export const SIDE_BRANCH_MIN_WIDTH_PX = 320;
export const LEGACY_DIM_KEYS = Object.freeze([
  'cgui-sidebar-width',
  'cgui-right-panel-width',
  'cgui-pane-weights',
]);

export const MIN_PANE_WEIGHT = 0.12;
export const PANE_WEIGHT_COUNTS = Object.freeze(['2', '3', '4', '5', '6']);

/** 17 个标量尺寸白名单：{ min, max, def, cssVar, root } */
export const SCALAR_DIM_SPECS = Object.freeze({
  leftW:       Object.freeze({ min: 190, max: 420,  def: 248,  cssVar: '--cgui-dim-left-w',        root: true }),
  rightW:      Object.freeze({ min: 280, max: 960,  def: 472,  cssVar: '--cgui-dim-right-w',       root: true }),
  proseW:      Object.freeze({ min: 560, max: 1240, def: 760,  cssVar: '--cgui-dim-prose-w',       root: true }),
  homeColW:    Object.freeze({ min: 480, max: 1040, def: 720,  cssVar: '--cgui-dim-home-col-w',    root: true }),
  // r387: 输入框高度只由 ChatInput 的 textarea 内联 height 承载，--cgui-dim-comp-ta-h 无任何样式消费者；
  // 不再挂到 :root（root:false），避免拖高度时每帧改写根元素内联样式触发全树样式失效。
  compTaH:     Object.freeze({ min: 38,  max: 220,  def: 46,   cssVar: '--cgui-dim-comp-ta-h',     root: false }),
  setModalW:   Object.freeze({ min: 680, max: 1600, def: 1020, cssVar: '--cgui-dim-set-modal-w',   root: false }),
  setModalH:   Object.freeze({ min: 460, max: 1200, def: 680,  cssVar: '--cgui-dim-set-modal-h',   root: false }),
  setNavW:     Object.freeze({ min: 172, max: 320,  def: 224,  cssVar: '--cgui-dim-set-nav-w',     root: false }),
  setMasterW:  Object.freeze({ min: 180, max: 360,  def: 240,  cssVar: '--cgui-dim-set-master-w',  root: false }),
  subFilesW:   Object.freeze({ min: 120, max: 360,  def: 168,  cssVar: '--cgui-dim-sub-files-w',   root: false }),
  subChangesW: Object.freeze({ min: 120, max: 360,  def: 180,  cssVar: '--cgui-dim-sub-changes-w', root: false }),
  subTermW:    Object.freeze({ min: 110, max: 300,  def: 148,  cssVar: '--cgui-dim-sub-term-w',    root: false }),
  subArtListW: Object.freeze({ min: 110, max: 320,  def: 160,  cssVar: '--cgui-dim-sub-art-list-w', root: false }),
  subArtTocW:  Object.freeze({ min: 100, max: 260,  def: 140,  cssVar: '--cgui-dim-sub-art-toc-w', root: false }),
  subImgHistW: Object.freeze({ min: 120, max: 360,  def: 176,  cssVar: '--cgui-dim-sub-img-hist-w', root: false }),
  subBrowserH: Object.freeze({ min: 96,  max: 420,  def: 148,  cssVar: '--cgui-dim-sub-browser-h', root: false }),
  subMonitorW: Object.freeze({ min: 140, max: 420,  def: 220,  cssVar: '--cgui-dim-sub-monitor-w', root: false }),
});

export const SCALAR_DIM_KEYS = Object.freeze(Object.keys(SCALAR_DIM_SPECS));

export function defaultEqualWeights(count) {
  const k = Number(count);
  if (!Number.isInteger(k) || k < 2 || k > 6) return [];
  const base = 1 / k;
  const out = Array.from({ length: k }, () => base);
  const sumExceptLast = out.slice(0, -1).reduce((a, b) => a + b, 0);
  out[k - 1] = 1 - sumExceptLast;
  return out;
}

/**
 * 归一化并按单屏最小占比 minWeight (0.12) 执行迭代水填充钳位，确保：
 * - 所有项均为有限正数且 >= minWeight；
 * - 总和精确等于 1（浮点尾差吸收至最大项）。
 */
export function clampPaneWeights(raw, count, minWeight = MIN_PANE_WEIGHT) {
  const k = Number(count);
  if (!Number.isInteger(k) || k < 2 || k > 6) return null;
  if (!Array.isArray(raw) || raw.length !== k) return null;
  const nums = [];
  let sum = 0;
  for (let i = 0; i < k; i += 1) {
    const n = Number(raw[i]);
    if (!Number.isFinite(n) || n <= 0) return null;
    nums.push(n);
    sum += n;
  }
  if (!Number.isFinite(sum) || sum <= 0) return null;

  const weights = nums.map((n) => n / sum);
  const locked = new Array(k).fill(false);
  for (let iter = 0; iter < k; iter += 1) {
    let newlyLocked = false;
    let lockedCount = 0;
    let freeSum = 0;
    for (let i = 0; i < k; i += 1) {
      if (locked[i]) {
        lockedCount += 1;
      } else if (weights[i] < minWeight) {
        weights[i] = minWeight;
        locked[i] = true;
        lockedCount += 1;
        newlyLocked = true;
      }
    }
    if (!newlyLocked) break;
    const remain = 1 - lockedCount * minWeight;
    if (remain <= 0) return defaultEqualWeights(k);
    for (let i = 0; i < k; i += 1) {
      if (!locked[i]) freeSum += weights[i];
    }
    if (freeSum <= 0) {
      const freeN = k - lockedCount;
      for (let i = 0; i < k; i += 1) {
        if (!locked[i]) weights[i] = remain / freeN;
      }
      break;
    }
    const scale = remain / freeSum;
    for (let i = 0; i < k; i += 1) {
      if (!locked[i]) weights[i] *= scale;
    }
  }

  const rounded = weights.map((w) => Math.max(minWeight, Math.round(w * 1e6) / 1e6));
  let maxIdx = 0;
  for (let i = 1; i < k; i += 1) {
    if (rounded[i] > rounded[maxIdx]) maxIdx = i;
  }
  let otherSum = 0;
  for (let i = 0; i < k; i += 1) {
    if (i !== maxIdx) otherSum += rounded[i];
  }
  rounded[maxIdx] = Math.round((1 - otherSum) * 1e6) / 1e6;
  let checkSum = 0;
  for (let i = 0; i < k; i += 1) checkSum += rounded[i];
  if (checkSum !== 1) {
    rounded[maxIdx] += (1 - checkSum);
  }
  return rounded;
}

export function sanitizeScalarDim(key, value) {
  if (!Object.hasOwn(SCALAR_DIM_SPECS, key)) return null;
  const spec = SCALAR_DIM_SPECS[key];
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(Math.min(spec.max, Math.max(spec.min, n)));
}

export function sanitizeLayoutDims(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const key of SCALAR_DIM_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const clean = sanitizeScalarDim(key, raw[key]);
    if (clean !== null) out[key] = clean;
  }
  if (Object.hasOwn(raw, 'paneWeights') && raw.paneWeights && typeof raw.paneWeights === 'object' && !Array.isArray(raw.paneWeights)) {
    const pw = Object.create(null);
    let hasAny = false;
    for (const k of PANE_WEIGHT_COUNTS) {
      if (!Object.hasOwn(raw.paneWeights, k)) continue;
      const clamped = clampPaneWeights(raw.paneWeights[k], Number(k));
      if (clamped) {
        pw[k] = clamped;
        hasAny = true;
      }
    }
    if (hasAny) out.paneWeights = pw;
  }
  return out;
}

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function migrateLegacyDims(storage) {
  const migrated = Object.create(null);
  let found = false;
  try {
    const sw = storage.getItem('cgui-sidebar-width');
    if (sw !== null) {
      const clean = sanitizeScalarDim('leftW', sw);
      if (clean !== null) { migrated.leftW = clean; found = true; }
    }
    const rw = storage.getItem('cgui-right-panel-width');
    if (rw !== null) {
      const clean = sanitizeScalarDim('rightW', rw);
      if (clean !== null) { migrated.rightW = clean; found = true; }
    }
    const pwRaw = storage.getItem('cgui-pane-weights');
    if (pwRaw) {
      const parsed = JSON.parse(pwRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const pw = Object.create(null);
        let hasPw = false;
        for (const k of PANE_WEIGHT_COUNTS) {
          if (!Object.hasOwn(parsed, k)) continue;
          const clamped = clampPaneWeights(parsed[k], Number(k));
          if (clamped) { pw[k] = clamped; hasPw = true; }
        }
        if (hasPw) { migrated.paneWeights = pw; found = true; }
      }
    }
  } catch {}
  if (found) {
    writeLayoutDims(migrated, storage);
  }
  return migrated;
}

function serializeCleanDims(clean) {
  const plain = {};
  for (const key of SCALAR_DIM_KEYS) {
    if (Object.hasOwn(clean, key)) plain[key] = clean[key];
  }
  if (Object.hasOwn(clean, 'paneWeights') && clean.paneWeights) {
    const pwPlain = {};
    for (const k of PANE_WEIGHT_COUNTS) {
      if (Object.hasOwn(clean.paneWeights, k)) pwPlain[k] = clean.paneWeights[k];
    }
    if (Object.keys(pwPlain).length > 0) plain.paneWeights = pwPlain;
  }
  return JSON.stringify(plain);
}

export function readLayoutDims(storage = defaultStorage()) {
  if (!storage) return Object.create(null);
  try {
    const raw = storage.getItem(STORAGE_KEY_LAYOUT_DIMS);
    if (raw === null) {
      return migrateLegacyDims(storage);
    }
    const parsed = JSON.parse(raw);
    const clean = sanitizeLayoutDims(parsed);
    const serialized = serializeCleanDims(clean);
    if (serialized !== raw) {
      try { storage.setItem(STORAGE_KEY_LAYOUT_DIMS, serialized); } catch {}
    }
    return clean;
  } catch {
    try { storage.setItem(STORAGE_KEY_LAYOUT_DIMS, '{}'); } catch {}
    return Object.create(null);
  }
}

export function writeLayoutDims(dims, storage = defaultStorage()) {
  const clean = sanitizeLayoutDims(dims);
  if (!storage) return clean;
  try {
    storage.setItem(STORAGE_KEY_LAYOUT_DIMS, serializeCleanDims(clean));
  } catch {}
  return clean;
}

export function getLayoutDim(key, fallback = null, storage = defaultStorage()) {
  if (!Object.hasOwn(SCALAR_DIM_SPECS, key)) return fallback;
  const dims = readLayoutDims(storage);
  if (Object.hasOwn(dims, key)) return dims[key];
  return fallback !== null && fallback !== undefined ? fallback : SCALAR_DIM_SPECS[key].def;
}

export function setLayoutDim(key, value, storage = defaultStorage()) {
  if (!Object.hasOwn(SCALAR_DIM_SPECS, key)) return null;
  const dims = readLayoutDims(storage);
  if (value === null || value === undefined) {
    delete dims[key];
    writeLayoutDims(dims, storage);
    return SCALAR_DIM_SPECS[key].def;
  }
  const clean = sanitizeScalarDim(key, value);
  if (clean === null) return null;
  dims[key] = clean;
  writeLayoutDims(dims, storage);
  return clean;
}

export function getPaneWeightsDim(count, storage = defaultStorage()) {
  const k = String(count);
  if (!PANE_WEIGHT_COUNTS.includes(k)) return null;
  const dims = readLayoutDims(storage);
  const pw = Object.hasOwn(dims, 'paneWeights') ? dims.paneWeights : null;
  if (pw && Object.hasOwn(pw, k)) return pw[k];
  return defaultEqualWeights(Number(k));
}

export function setPaneWeightsDim(count, weights, storage = defaultStorage()) {
  const k = String(count);
  if (!PANE_WEIGHT_COUNTS.includes(k)) return null;
  const clamped = clampPaneWeights(weights, Number(k));
  if (!clamped) return null;
  const dims = readLayoutDims(storage);
  if (!Object.hasOwn(dims, 'paneWeights') || !dims.paneWeights) {
    dims.paneWeights = Object.create(null);
  }
  dims.paneWeights[k] = clamped;
  writeLayoutDims(dims, storage);
  return clamped;
}

export function applyRootLayoutDims(dims = readLayoutDims(), doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.documentElement?.style) return;
  for (const key of SCALAR_DIM_KEYS) {
    const spec = SCALAR_DIM_SPECS[key];
    if (!spec.root) continue;
    if (dims && Object.hasOwn(dims, key)) {
      doc.documentElement.style.setProperty(spec.cssVar, `${dims[key]}px`);
    } else {
      doc.documentElement.style.removeProperty(spec.cssVar);
    }
  }
}

export function readSideBranchSplitRatio(storage = defaultStorage()) {
  if (!storage) return DEFAULT_SIDE_BRANCH_SPLIT_RATIO;
  try {
    const raw = storage.getItem(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO);
    if (raw === null || raw === '') return DEFAULT_SIDE_BRANCH_SPLIT_RATIO;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < SIDE_BRANCH_SPLIT_RATIO_MIN || n > SIDE_BRANCH_SPLIT_RATIO_MAX) {
      return DEFAULT_SIDE_BRANCH_SPLIT_RATIO;
    }
    return n;
  } catch {
    return DEFAULT_SIDE_BRANCH_SPLIT_RATIO;
  }
}

export function writeSideBranchSplitRatio(ratio, storage = defaultStorage()) {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.round(Math.min(SIDE_BRANCH_SPLIT_RATIO_MAX, Math.max(SIDE_BRANCH_SPLIT_RATIO_MIN, n)) * 10000) / 10000;
  if (!storage) return clamped;
  try {
    const nextStr = String(clamped);
    if (storage.getItem(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO) !== nextStr) {
      storage.setItem(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO, nextStr);
    }
  } catch {}
  return clamped;
}

export function resetAllLayoutDims(storage = defaultStorage(), doc = typeof document !== 'undefined' ? document : null) {
  if (storage) {
    try { storage.removeItem(STORAGE_KEY_LAYOUT_DIMS); } catch {}
    try { storage.removeItem(STORAGE_KEY_SIDE_BRANCH_SPLIT_RATIO); } catch {}
    for (const legacyKey of LEGACY_DIM_KEYS) {
      try { storage.removeItem(legacyKey); } catch {}
    }
  }
  if (doc?.documentElement?.style) {
    for (const key of SCALAR_DIM_KEYS) {
      const spec = SCALAR_DIM_SPECS[key];
      if (spec.root) doc.documentElement.style.removeProperty(spec.cssVar);
    }
  }
  if (typeof window !== 'undefined') {
    try { window.dispatchEvent(new CustomEvent('cgui:layout-dims-reset')); } catch {}
    try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
  }
}
