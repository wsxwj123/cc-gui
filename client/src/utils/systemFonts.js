// System font enumeration for the reading-font picker.
//
// Fonts live on the *rendering* device — a Mac webview shows Mac fonts, a phone
// on the LAN shows its own — so the list MUST be detected client-side per device,
// never pushed from the host that runs the backend. Two strategies, best-effort
// with graceful fallback:
//   1) queryLocalFonts() (Local Font Access API): full local family list, but
//      only Chromium *desktop* (WebView2 / Chrome / Edge) and only after a
//      user-gesture permission grant. Safari / macOS WKWebView and all mobile
//      browsers (iOS Safari, Android Chrome) do NOT ship it. So it's an optional
//      enhancement behind a button, not the default path.
//   2) Canvas measurement probe against a per-platform whitelist: works
//      everywhere including WKWebView and mobile. This is the workhorse.
//
// Value model: built-in presets are keyed by their `id` (backward compatible with
// the old picker's stored 'newsreader' etc.); enumerated system fonts are keyed by
// their raw family name. readingFontCss() resolves either.

export const DEFAULT_READING_FONT = 'sans';
export const READING_FONT_STORAGE_KEY = 'cgui-reading-font';

// ── Built-in presets (curated stacks, always shown, never deduped away) ──
// `css` is written to the --font-reading custom property. `family` is the
// primary face, used to dedup a same-named system font out of the enumerated group.
// `keywords` powers case-insensitive search across English/Chinese style aliases.
export const FONT_OPTIONS = [
  {
    id: 'sans',
    name: '默认无衬线 (DM Sans)',
    family: 'DM Sans',
    keywords: 'sans 无衬线 dm',
    css: "'DM Sans', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  },
  {
    id: 'system',
    name: '系统原生 (System UI)',
    family: null,
    keywords: 'sans 无衬线 codex sf pro segoe ui native macos windows linux 系统',
    css: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', system-ui, sans-serif",
  },
  {
    id: 'inter',
    name: '中性现代 (Inter)',
    family: 'Inter',
    keywords: 'sans 无衬线 codex claude',
    css: "'Inter', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  },
  {
    id: 'google-sans',
    name: 'Google Sans Flex (Antigravity 风格)',
    family: 'Google Sans Flex',
    keywords: 'sans 无衬线 antigravity google',
    css: "'Google Sans Flex', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  },
  {
    id: 'atkinson',
    name: '易读无障碍 (Atkinson Hyperlegible)',
    family: 'Atkinson Hyperlegible Next',
    keywords: 'sans 无衬线 claude accessible hyperlegible 易读',
    css: "'Atkinson Hyperlegible Next', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  },
  {
    id: 'newsreader',
    name: '衬线 (Newsreader)',
    family: 'Newsreader',
    keywords: 'serif 衬线 claude',
    css: "'Newsreader', 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', Georgia, serif",
  },
  {
    id: 'times',
    name: 'Times New Roman',
    family: 'Times New Roman',
    keywords: 'serif 衬线',
    css: "'Times New Roman', 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', Times, serif",
  },
  {
    id: 'georgia',
    name: 'Georgia',
    family: 'Georgia',
    keywords: 'serif 衬线',
    css: "Georgia, 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', 'SimSun', 'Times New Roman', serif",
  },
  {
    id: 'mono',
    name: '等宽 (JetBrains Mono)',
    family: 'JetBrains Mono',
    keywords: 'mono 等宽 code jetbrains',
    css: "'JetBrains Mono', ui-monospace, monospace",
  },
  {
    id: 'google-sans-code',
    name: '代码等宽 (Google Sans Code)',
    family: 'Google Sans Code',
    keywords: 'mono 等宽 code antigravity google',
    css: "'Google Sans Code', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  },
];

const SAFE_FONT_FAMILY_RE = /^[\p{L}\p{N} ._-]+$/u;

// Normalize a family name for case-/whitespace-/quote-insensitive dedup.
export function normFam(s) {
  return String(s ?? '').trim().replace(/^['"]+|['"]+$/g, '').trim().toLowerCase();
}

// Validate a custom font family string before interpolating it into CSS font-family.
export function isSafeFontFamily(name) {
  if (typeof name !== 'string' || name.length > 512) return false;
  if (!SAFE_FONT_FAMILY_RE.test(name)) return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/[\x00-\x1f\x7f"'`;\\{}()<>]/.test(trimmed)) return false;
  if (trimmed.includes('/*') || trimmed.includes('*/')) return false;
  return true;
}

// Normalize a stored/input reading-font value: preset id or safe family name, else default.
export function sanitizeReadingFontId(raw) {
  if (typeof raw !== 'string' || raw.length > 512 || !SAFE_FONT_FAMILY_RE.test(raw)) return DEFAULT_READING_FONT;
  const trimmed = raw.trim();
  if (FONT_OPTIONS.some((f) => f.id === trimmed)) return trimmed;
  return isSafeFontFamily(raw) ? trimmed : DEFAULT_READING_FONT;
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

// Read persisted reading-font preference safely; never writes defaults on miss
// and falls back to DEFAULT_READING_FONT when storage access throws (e.g. SecurityError).
export function readStoredReadingFont(storage) {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.getItem !== 'function') return DEFAULT_READING_FONT;
    return sanitizeReadingFontId(store.getItem(READING_FONT_STORAGE_KEY));
  } catch {
    return DEFAULT_READING_FONT;
  }
}

// Sanitize and persist a reading-font preference; degrades cleanly if storage throws.
export function writeStoredReadingFont(storage, id) {
  const safeId = sanitizeReadingFontId(id);
  try {
    const store = resolveStorage(storage);
    if (store && typeof store.setItem === 'function') {
      store.setItem(READING_FONT_STORAGE_KEY, safeId);
    }
  } catch {
    // Restricted storage (e.g. SecurityError / QuotaExceededError) — keep UI responsive.
  }
  return safeId;
}

// Resolve a stored reading-font value to a CSS font stack. A preset id wins;
// a safe custom string is treated as a raw system family name; invalid input
// falls back to DEFAULT_READING_FONT without interpolating untrusted text.
export function readingFontCss(id) {
  if (typeof id !== 'string' || id.length > 512 || !SAFE_FONT_FAMILY_RE.test(id)) {
    const def = FONT_OPTIONS.find((f) => f.id === DEFAULT_READING_FONT) || FONT_OPTIONS[0];
    return def.css;
  }
  const key = id.trim();
  const opt = key ? FONT_OPTIONS.find((f) => f.id === key) : null;
  if (opt) return opt.css;
  if (isSafeFontFamily(id)) return `"${key}", system-ui, sans-serif`;
  const def = FONT_OPTIONS.find((f) => f.id === DEFAULT_READING_FONT) || FONT_OPTIONS[0];
  return def.css;
}

// ── Per-platform candidate families for the measurement probe ──
// Concrete installed families only (no CSS generics — those are covered by the
// built-in presets and would measure identically to a baseline anyway).
export const FONT_CANDIDATES = {
  mac: [
    'PingFang SC', 'PingFang TC', 'Hiragino Sans GB', 'Hiragino Sans',
    'Songti SC', 'STSong', 'STHeiti', 'Heiti SC', 'Kaiti SC', 'Yuanti SC',
    'Helvetica Neue', 'Helvetica', 'Avenir', 'Avenir Next', 'Optima',
    'Palatino', 'Baskerville', 'Menlo', 'Monaco', 'Courier',
    'SF Pro Text', 'SF Mono', 'Apple SD Gothic Neo', 'American Typewriter',
  ],
  win: [
    'Microsoft YaHei', 'SimSun', 'SimHei', 'KaiTi', 'FangSong',
    'Microsoft JhengHei', 'DengXian', 'Segoe UI', 'Tahoma', 'Verdana',
    'Arial', 'Calibri', 'Cambria', 'Consolas', 'Courier New',
    'Georgia', 'Times New Roman', 'Trebuchet MS', 'Lucida Console',
  ],
  common: [
    'Arial', 'Helvetica', 'Times New Roman', 'Georgia', 'Courier New',
    'Verdana', 'Trebuchet MS', 'Comic Sans MS', 'Impact',
  ],
};

// Pick the candidate set for the current device. Unknown platform → probe both
// desktop lists; the measurement filter drops whatever isn't installed anyway.
export function platformCandidates() {
  const s = (typeof navigator !== 'undefined'
    ? `${navigator.platform || ''} ${navigator.userAgent || ''}` : '');
  const isWin = /Win/i.test(s);
  const isApple = /Mac|iPhone|iPad|iPod/i.test(s);
  const set = new Set(FONT_CANDIDATES.common);
  if (isWin) FONT_CANDIDATES.win.forEach((f) => set.add(f));
  else if (isApple) FONT_CANDIDATES.mac.forEach((f) => set.add(f));
  else { FONT_CANDIDATES.mac.forEach((f) => set.add(f)); FONT_CANDIDATES.win.forEach((f) => set.add(f)); }
  return [...set];
}

// ── Canvas measurement probe (classic, cross-browser reliable) ──
// A family is "present" if rendering the test string in it produces a width
// different from at least one generic baseline. document.fonts.check() is NOT
// used: WKWebView returns true even for absent families (it silently falls back),
// so it can't filter. Measurement can.
const PROBE_BASELINES = ['monospace', 'serif', 'sans-serif'];
const PROBE_TEXT = 'mmmmmmmmmmlliWQ 汉字测试样张 0123';
const PROBE_SIZE = '72px';

export function detectFonts(families) {
  if (typeof document === 'undefined') return [];
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return [];
  const base = {};
  for (const b of PROBE_BASELINES) { ctx.font = `${PROBE_SIZE} ${b}`; base[b] = ctx.measureText(PROBE_TEXT).width; }
  const out = [];
  for (const fam of families) {
    for (const b of PROBE_BASELINES) {
      ctx.font = `${PROBE_SIZE} "${fam}", ${b}`;
      if (Math.abs(ctx.measureText(PROBE_TEXT).width - base[b]) > 0.5) { out.push(fam); break; }
    }
  }
  return out;
}

// Optional full enumeration via Local Font Access API. Returns a sorted family
// list, or null when unsupported / permission denied / no user gesture (caller
// then keeps the whitelist-probed list). MUST be called from a user gesture.
export async function queryLocalFontFamilies() {
  if (typeof window === 'undefined' || typeof window.queryLocalFonts !== 'function') return null;
  try {
    const fonts = await window.queryLocalFonts();
    return [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b));
  } catch {
    return null; // SecurityError (no gesture), NotAllowedError (denied), etc.
  }
}

// ── Group + filter for the picker (pure, testable) ──
// entries: [{ key, name, css, keywords?, group: 'builtin' | 'system' }]
// favorites: ordered array of keys. Returns three ordered buckets after applying
// the search query. Favorites preserve their add order and win over group.
export function groupFonts(entries, favorites, query) {
  const favList = Array.isArray(favorites) ? favorites : [];
  const favSet = new Set(favList);
  const q = (query || '').trim().toLowerCase();
  // When searching for serif ("衬线") without "无", strip all occurrences of "无衬线"
  // per field before substring match so sans-serif presets never false-match serif queries.
  const stripNonSerif = Boolean(q) && !q.includes('无') && q.includes('衬线');
  const normField = (val) => {
    const lower = String(val || '').toLowerCase();
    return stripNonSerif ? lower.replace(/无衬线/g, '') : lower;
  };
  const match = (e) => {
    if (!q) return true;
    return normField(e.name).includes(q)
      || normField(e.key).includes(q)
      || normField(e.keywords).includes(q);
  };
  const filtered = entries.filter(match);
  const byKey = new Map(filtered.map((e) => [e.key, e]));
  const favs = favList.map((k) => byKey.get(k)).filter(Boolean);
  const rest = filtered.filter((e) => !favSet.has(e.key));
  return {
    favorites: favs,
    builtins: rest.filter((e) => e.group === 'builtin'),
    systems: rest.filter((e) => e.group === 'system'),
  };
}

// Build the full entry list from presets + detected system families. System
// families whose normalized name collides with a built-in primary family or
// preset id are dropped (dedup), so nothing is listed twice; presets with
// `family: null` (e.g. `system`) never hide real OS families.
export function buildFontEntries(systemFamilies) {
  const builtinFamilies = new Set(FONT_OPTIONS.map((f) => normFam(f.family)).filter(Boolean));
  const builtinIds = new Set(FONT_OPTIONS.map((f) => normFam(f.id)).filter(Boolean));
  const builtins = FONT_OPTIONS.map((f) => ({
    key: f.id,
    name: f.name,
    css: f.css,
    keywords: f.keywords || '',
    group: 'builtin',
  }));
  const list = Array.isArray(systemFamilies) ? systemFamilies : [];
  const seen = new Set();
  const cleanSystems = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const norm = normFam(raw);
    if (!norm || builtinFamilies.has(norm) || builtinIds.has(norm) || seen.has(norm)) continue;
    if (!isSafeFontFamily(raw)) continue;
    const trimmed = raw.trim();
    seen.add(norm);
    cleanSystems.push(trimmed);
  }
  const systems = cleanSystems
    .sort((a, b) => a.localeCompare(b))
    .map((fam) => ({ key: fam, name: fam, css: readingFontCss(fam), keywords: '', group: 'system' }));
  return [...builtins, ...systems];
}
