// r71 & r332: 技能市场浏览层（国内精选 + 6 大海外源搜索 / 分面 / 分类 / 排序）纯函数模块。
// 只做视图筛选与排序，绝不发请求、不碰写操作。
export const CN_CURATED_SOURCE = '__cn_curated__';
export const ALL_SOURCES = '__all__';
export const ALL_CATEGORIES = '__all_cat__';

export const marketKey = (s) => `${s?.source || ''}:${s?.id || ''}`;

const tokenize = (q) => String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);

// 大小写不敏感；中文靠原样子串匹配。兼容国内精选的 title / summary / tags 字段。
export function matchSkill(s, tokens) {
  if (!tokens.length) return true;
  const tags = Array.isArray(s?.tags) ? s.tags.join(' ') : '';
  const hay = `${s?.id || ''} ${s?.name || ''} ${s?.title || ''} ${s?.summary || ''} ${s?.description || ''} ${tags}`.toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

// installed:'all' | 'installed' | 'available'
export function filterMarket(list, { q = '', source = ALL_SOURCES, installed = 'all' } = {}) {
  const arr = Array.isArray(list) ? list : [];
  const tokens = tokenize(q);
  if (!tokens.length && (source === ALL_SOURCES || !source) && installed === 'all') return arr;
  return arr.filter((s) => {
    if (source && source !== ALL_SOURCES && s?.source !== source) return false;
    if (installed === 'installed' && !s?.installed) return false;
    if (installed === 'available' && s?.installed) return false;
    return matchSkill(s, tokens);
  });
}

// r332: 国内精选中文技能分类 + 关键词 + 安装状态纯函数筛选
export function filterCuratedSkills(list, { q = '', category = ALL_CATEGORIES, installed = 'all' } = {}) {
  const arr = Array.isArray(list) ? list : [];
  const tokens = tokenize(q);
  if (!tokens.length && (category === ALL_CATEGORIES || !category) && installed === 'all') return arr;
  return arr.filter((s) => {
    if (category && category !== ALL_CATEGORIES && s?.category !== category) return false;
    if (installed === 'installed' && !s?.installed) return false;
    if (installed === 'available' && s?.installed) return false;
    return matchSkill(s, tokens);
  });
}

export function countCuratedByCategory(list) {
  const out = {};
  for (const s of (Array.isArray(list) ? list : [])) {
    const c = s?.category;
    if (c) out[c] = (out[c] || 0) + 1;
  }
  return out;
}

// order:'name'(A→Z)| 'name-desc'(Z→A)| 'source'(按 sourceOrder 给的源次序,组内按名称)
export function sortMarket(list, order = 'name', sourceOrder = []) {
  const arr = Array.isArray(list) ? list : [];
  if (order !== 'name' && order !== 'name-desc' && order !== 'source') return arr;
  const label = (s) => String(s?.name || s?.id || '');
  const byName = (a, b) => label(a).localeCompare(label(b)) || String(a?.id || '').localeCompare(String(b?.id || ''));
  const rank = (s) => {
    const i = sourceOrder.indexOf(s?.source);
    return i === -1 ? sourceOrder.length : i;
  };
  const cmp = order === 'name-desc'
    ? (a, b) => -byName(a, b)
    : order === 'source'
      ? (a, b) => (rank(a) - rank(b)) || String(a?.source || '').localeCompare(String(b?.source || '')) || byName(a, b)
      : byName;
  return [...arr].sort(cmp);
}

// 来源分面计数:{ [sourceId]: n }
export function countBySource(list) {
  const out = {};
  for (const s of (Array.isArray(list) ? list : [])) {
    const k = s?.source;
    if (k) out[k] = (out[k] || 0) + 1;
  }
  return out;
}

// 安装状态计数:{ total, installed, available }
export function countInstalled(list) {
  const arr = Array.isArray(list) ? list : [];
  const installed = arr.filter((s) => s?.installed).length;
  return { total: arr.length, installed, available: arr.length - installed };
}
