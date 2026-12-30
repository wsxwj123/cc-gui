// r10-11:单层项目折叠面板的纯函数层(排序/渲染源合成/组内会话排序)。
// UI(UnifiedSidebar)只消费这里的输出;矩阵单测钉住行为(check-project-panel.mjs)。

// worktree 判据与分屏跟随兜底(App.jsx)同款:GUI 建的树在 <repo>-worktrees/ 下,
// CLI agent 自动建的在 <repo>/.claude/worktrees/ 下。
export const WORKTREE_PATH_RE = /-worktrees[\\/]|[\\/]\.claude[\\/]worktrees[\\/]/i;

const activityTs = (p) => {
  const t = p?.lastActivity ? new Date(p.lastActivity).getTime() : NaN;
  return Number.isFinite(t) ? t : -1; // 无时间(虚拟节点/空项目)排最后
};

/**
 * 渲染源合成 + 过滤 + 排序。
 *  - projects:服务端列表;hidden/showWorktrees/query(已 lowercase)为过滤条件;
 *  - panes:各窗格会话/draft 的 {projectHash, projectPath}(未落盘 worktree draft 必须可见:
 *    projects.find 落空时构造虚拟行,复用 enterWorktree/分屏跟随的兜底形状,virtual:true);
 *    pane 所在项目豁免 hidden/worktree 过滤(正在用必须可见),但仍受 query 过滤;
 *  - queryMatchHashes:组内有标题命中会话的项目 hash 集(调用方按已加载组预计算),
 *    使"搜会话标题"能带出所属项目行;
 *  - pinned:置顶项目前置;组内按 lastActivity 降序(服务端 mtime 口径),无时间排最后。
 * 返回排好序的行数组(虚拟行带 virtual:true;React key 用 hash,稳定)。
 */
export function composePanelProjects({
  projects = [], hidden, showWorktrees = false, query = '',
  panes = [], pinned, queryMatchHashes,
} = {}) {
  const hiddenSet = hidden instanceof Set ? hidden : new Set(hidden || []);
  const pinnedSet = pinned instanceof Set ? pinned : new Set(pinned || []);
  const matchSet = queryMatchHashes instanceof Set ? queryMatchHashes : new Set(queryMatchHashes || []);
  const q = String(query || '').toLowerCase();
  const rowMatchesQuery = (p) =>
    !q || String(p.path || '').toLowerCase().includes(q) || matchSet.has(p.hash);

  const byHash = new Map();
  for (const p of projects) {
    if (!p || !p.hash || byHash.has(p.hash)) continue;
    if (hiddenSet.has(p.hash)) continue;
    if (!showWorktrees && p.isWorktree) continue;
    if (!rowMatchesQuery(p)) continue;
    byHash.set(p.hash, p);
  }
  // 窗格项目:被 hidden/worktree 过滤掉的真实条目复活;projects 没有的构造虚拟行。
  for (const pane of panes) {
    const hash = pane?.projectHash;
    if (!hash || byHash.has(hash)) continue;
    const real = projects.find((p) => p?.hash === hash);
    const row = real || {
      hash,
      path: pane.projectPath || hash,
      isWorktree: WORKTREE_PATH_RE.test(pane.projectPath || ''),
      sessionCount: 0,
      lastActivity: null,
      virtual: true,
    };
    if (!rowMatchesQuery(row)) continue;
    byHash.set(hash, row);
  }
  return [...byHash.values()].sort((a, b) => {
    const pin = (pinnedSet.has(b.hash) ? 1 : 0) - (pinnedSet.has(a.hash) ? 1 : 0);
    if (pin) return pin;
    return activityTs(b) - activityTs(a);
  });
}

// r151b 第 27 条:侧栏此刻显示哪些项目(当前分组模式下的隐藏集、worktree 显示开关、窗格豁免;不含搜索框过滤)。
// 由 UnifiedSidebar 用渲染项目行的同一套函数算好后登记;转发对话框读它标注目标"所在项目已隐藏" —— 与侧栏同一份结果,
// 不另算一套。null = 侧栏没挂载 / 还没算出(调用方按"不知道"处理,不标注)。
let sidebarShownProjects = null;
export function setSidebarShownProjects(hashes) { sidebarShownProjects = hashes instanceof Set ? hashes : null; }
export function getSidebarShownProjects() { return sidebarShownProjects; }

/**
 * r23-①②:单列表(平铺)模式的可见项目集 —— 懒拉与渲染共用同一个来源。
 * 只按 hidden 过滤,**不按 worktree 显示开关过滤**:那个开关管的是"侧栏要不要显示
 * worktree 项目行",而分组模式本来就不显示 worktree 行;平铺再按它裁一刀,worktree
 * 的会话在整个侧栏就没有任何入口了(本仓工作流每轮开一次性 worktree,必踩)。
 * 无 query 参数是刻意的:query 过滤会与"搜会话标题依赖组已加载"成环(组没加载 →
 * 标题不匹配 → 不加载),平铺的 query 过滤落在会话行那一层。
 */
export function singleModeVisibleProjects({ projects = [], hidden, panes = [], pinned } = {}) {
  return composePanelProjects({ projects, hidden, showWorktrees: true, query: '', panes, pinned });
}

/**
 * 组内会话排序:归档过滤 + 标题搜索(titleOf 由调用方给,与渲染同一取值链)+
 * 置顶前置(稳定排序,组内保持服务端时序)。
 */
export function composePanelSessions({
  sessions = [], pinned, query = '', titleOf = () => '', showArchived = false,
} = {}) {
  const pinnedSet = pinned instanceof Set ? pinned : new Set(pinned || []);
  const q = String(query || '').toLowerCase();
  return sessions
    .filter((s) => !!s.archived === !!showArchived)
    .filter((s) => !q || String(titleOf(s) || '').toLowerCase().includes(q))
    .sort((a, b) => (pinnedSet.has(b.sessionId) ? 1 : 0) - (pinnedSet.has(a.sessionId) ? 1 : 0));
}

/**
 * 置顶广播 reducer:GET /api/prefs/pinned 与 WS 'pinned' 广播共用的载荷守卫,
 * 非法载荷回落空数组(不炸 UI)。返回值直接 set 进 store。
 */
export function reducePinned(data) {
  return {
    pinnedProjects: Array.isArray(data?.projects) ? data.projects.filter((x) => typeof x === 'string') : [],
    pinnedSessions: Array.isArray(data?.sessions) ? data.sessions.filter((x) => typeof x === 'string') : [],
  };
}

// ── r13-①:dsh 折叠树(项目/会话二合一;r11-① 钻入式两页退役)────────

/**
 * 展开集初始值(含持久化 key 一次性迁移,纯函数零 IO):
 *  - 旧钻入键 'cgui-drill-project' 有值 → 该项目初始展开(migrated:true,调用方
 *    随后删旧键并写新键)。钻入态是最近真实状态,优先于可能陈旧的手风琴数组;
 *  - 否则新键 'cgui-expanded-projects'(数组)有存值 → 过滤非法直接用;
 *  - 都没有 → 全部折叠([])。
 */
export function initialExpandedProjects(storedList, legacyDrill) {
  if (typeof legacyDrill === 'string' && legacyDrill) {
    return { list: [legacyDrill], migrated: true };
  }
  if (storedList !== undefined) {
    return { list: Array.isArray(storedList) ? storedList.filter((x) => typeof x === 'string' && x) : [], migrated: false };
  }
  return { list: [], migrated: false };
}

/** 展开集切换(纯函数):返回新数组(Set 语义,保持既有顺序,新增追尾)。 */
export function toggleExpanded(list, hash) {
  const arr = Array.isArray(list) ? list : [];
  if (!hash) return arr;
  return arr.includes(hash) ? arr.filter((h) => h !== hash) : [...arr, hash];
}

// ── r13-②:分组/排序(dsh 图3 同构)────────────────────────────────

const tsOf = (p) => (p?.lastActivity ? new Date(p.lastActivity).getTime() : -1);

/**
 * 项目行排序(纯函数):置顶段恒最前(保持传入相对序);非置顶段按
 *  - 'recent':最新会话活动时间降序;
 *  - 'manual':按 order 数组索引;order 里不存在的(新项目)追加尾部(保持传入
 *    相对序);order 里已删除的项目读时自然出列(无需清理)。
 */
export function sortProjectRows(rows, { sortMode = 'recent', order = [], pinned = new Set() } = {}) {
  const list = Array.isArray(rows) ? [...rows] : [];
  const pin = list.filter((p) => pinned.has(p.hash));
  const rest = list.filter((p) => !pinned.has(p.hash));
  if (sortMode === 'manual') {
    const idx = new Map((Array.isArray(order) ? order : []).map((h, i) => [h, i]));
    const known = rest.filter((p) => idx.has(p.hash)).sort((a, b) => idx.get(a.hash) - idx.get(b.hash));
    const fresh = rest.filter((p) => !idx.has(p.hash));
    return [...pin, ...known, ...fresh];
  }
  rest.sort((a, b) => tsOf(b) - tsOf(a));
  return [...pin, ...rest];
}

// r26-I4:平铺原来每条 `{ ...s, projectHash }` 现铺 —— watcher 每 600ms 刷新一次,
// 每个会话对象都换新身份,下游 SessionItem 的 memo 全失效(整列表重渲)。这里用
// WeakMap<原对象, 包装对象> 缓存:原对象引用没变就复用同一包装身份;mergeSessionList
// 那层本来就保原对象身份(内容没变复用旧引用),两层接力后整条链身份稳定。
// 注:一个会话对象只属于一个项目,WeakMap 键不带 projectHash 不会串。
const flatWrapCache = new WeakMap();
const wrapFlatRow = (s, projectHash) => {
  let w = flatWrapCache.get(s);
  if (!w || w.projectHash !== projectHash) {
    w = { ...s, projectHash };
    flatWrapCache.set(s, w);
  }
  return w;
};

/**
 * 单列表平铺(纯函数):全部已加载项目的会话跨项目合并,按 lastActivity 降序;
 * 每条带 projectHash(点击选中时反查项目)。归档会话不进平铺(与折叠树默认视图一致)。
 * r23-①:visibleHashes(可选,Set/数组)给定时只平铺可见项目的会话 —— sessionsByProject
 * 是"曾经加载过"的缓存,隐藏项目不会被清掉(toggleHidden 不清缓存、expandedProjects 还
 * 持久化在 localStorage、600ms watcher 继续刷),不过滤就等于隐藏对平铺模式无效。
 * r26-I8:pinned(可选,Set/数组 sessionId)给定时置顶会话前置 —— 与分组模式
 * composePanelSessions 同语义;pinned 间仍按时间降序。不传 = 纯时间序(旧语义不变)。
 */
export function flattenSessionRows(sessionsByProject, visibleHashes, pinned, opts = {}) {
  const visible = visibleHashes instanceof Set ? visibleHashes
    : (Array.isArray(visibleHashes) ? new Set(visibleHashes) : null); // 不传 = 不过滤(旧调用方语义不变)
  const pinnedSet = pinned == null ? null : (pinned instanceof Set ? pinned : new Set(pinned));
  const showArchived = !!opts?.showArchived;
  const out = [];
  for (const [projectHash, sessions] of Object.entries(sessionsByProject || {})) {
    if (visible && !visible.has(projectHash)) continue;
    for (const s of sessions || []) {
      if (s && !!s.archived === showArchived) out.push(wrapFlatRow(s, projectHash));
    }
  }
  const tsOfRow = (r) => (r.lastActivity ? new Date(r.lastActivity).getTime() : -1);
  out.sort((a, b) => {
    if (pinnedSet) {
      const pin = (pinnedSet.has(b.sessionId) ? 1 : 0) - (pinnedSet.has(a.sessionId) ? 1 : 0);
      if (pin) return pin; // r26-I8:置顶段恒最前
    }
    return tsOfRow(b) - tsOfRow(a);
  });
  return out;
}

// r23-③:空态文案(平铺与分组两处共用)。系统拒绝访问时**绝不能**伪装成"暂无会话"——
// 用户的第一反应是"数据被 GUI 删了"(r17-4 立项根因)。原来只有分组模式那处读
// accessError,平铺模式自己硬编了一句"暂无会话",403 落成空数组后正好走进它。
// r24:原文案结尾是「—— 点此查看处理办法」,而它渲染成一个纯 <span>,点了没有任何反应
// (承诺了交互却没实现)。现在处理办法有两条真实出口:hover 看 title(平台化的 hint),
// 以及 macOS 上紧随其后的「打开系统设置」按钮。文案不再承诺一个不存在的点击。
export const ACCESS_DENIED_HINT = '无法读取会话目录（系统拒绝访问），会话文件没有丢失';

/** 空态文案判定:拒访 > 搜索无果 > 调用方给的兜底(平铺/分组各自的措辞)。 */
export function sessionEmptyHint({ accessError, query, fallback } = {}) {
  if (accessError) return ACCESS_DENIED_HINT;
  return query ? '没有匹配的会话' : fallback;
}

// r24:拒访空态给不给「打开系统设置」按钮。ponytail: 这两行本可以直接写在 JSX 的 && 里,
// 提成纯函数是为了让门控**能被行为单测真调**(组件层没有 JSX 渲染环境,只做正则断言的话,
// 平台门控失效正是那种"断言全绿而 Windows 用户被指去一个不存在的面板"的坑)。
// canOpenSettings 来自后端 canOpenAccessSettings(),目前只有 macOS 为真。
export function showAccessSettingsButton({ accessError, canOpenSettings } = {}) {
  return !!accessError && !!canOpenSettings;
}

/** 手动拖拽落位(纯函数):把 hash 移到 targetIdx(非置顶段内),返回新顺序数组。 */
export function reorderManual(hashes, fromHash, toIdx) {
  const arr = (Array.isArray(hashes) ? hashes : []).filter((h) => h !== fromHash);
  const i = Math.max(0, Math.min(arr.length, toIdx));
  arr.splice(i, 0, fromHash);
  return arr;
}

/**
 * r26-I1:拖拽松手 PUT 前,把「当前不可见(隐藏/被过滤)但在旧 order 里」的 hash
 * 按原相对位次并回 preview(纯函数)。拖拽 preview 只含可见非置顶 hash,直接整体
 * 覆盖 PUT 会把隐藏项目的排位静默抹掉(取消隐藏后掉到队尾)。
 *  - preview:本次拖拽后的可见 hash 序列(用户的新意图,相对序原样保留);
 *  - oldOrder:现存全量 order;
 *  - 每个 missing 插回锚点 = oldOrder 中它前方最近的、已在 result 中的元素
 *    (missing 按 oldOrder 顺序处理,同段后续 missing 的锚可以是刚插入的 missing
 *    自身 → 旧相对序自然保持);无锚(全部前驱都不可见)插头部,headPtr 指针保序;
 *  - preview 已含的 hash(如刚取消隐藏被拖动的项目)不属于 missing,不重复插入。
 */
export function mergeHiddenOrder(preview, oldOrder) {
  const result = [...(Array.isArray(preview) ? preview : [])];
  const old = Array.isArray(oldOrder) ? oldOrder : [];
  const survivors = new Set(result);
  const missing = old.filter((h) => !survivors.has(h));
  let headPtr = 0; // 无锚 missing 的头部插入指针(保持 missing 间相对序)
  for (const h of missing) {
    let anchor = null;
    for (let j = old.indexOf(h) - 1; j >= 0; j--) {
      if (result.includes(old[j])) { anchor = old[j]; break; }
    }
    if (anchor !== null) result.splice(result.indexOf(anchor) + 1, 0, h);
    else { result.splice(headPtr, 0, h); headPtr++; }
  }
  return result;
}

/** 搜索时带出"组内有标题命中"的项目行:按已加载组预计算 hash 集。 */
export function sessionQueryMatchHashes({ sessionsByProject = {}, query = '', titleOf = () => '' } = {}) {
  const q = String(query || '').toLowerCase();
  const out = new Set();
  if (!q) return out;
  for (const [hash, sessions] of Object.entries(sessionsByProject)) {
    if ((sessions || []).some((s) => String(titleOf(s) || '').toLowerCase().includes(q))) out.add(hash);
  }
  return out;
}

/**
 * r26-I7②:watcher(600ms)刷新目标 = 展开组去掉 hidden(纯函数)。隐藏项目的展开组
 * 留在展开集里(本地持久化,取消隐藏即复原),但不该再随 watcher 每 600ms 白发请求
 * —— 且隐藏组的拉取错误还会污染按项目的错误态。hidden 可为 Set/数组/undefined。
 */
export function watcherRefreshTargets(expanded, hidden) {
  const hiddenSet = hidden instanceof Set ? hidden : new Set(hidden || []);
  return (Array.isArray(expanded) ? expanded : []).filter((h) => !hiddenSet.has(h));
}

/** r26-I10:撤销删除恢复窗格时把目标下标夹到当前可见 pane 范围内(纯函数)。 */
export function clampPaneIndex(i, paneCount) {
  const max = Math.max(0, (paneCount | 0 || 1) - 1);
  return Math.max(0, Math.min(max, i | 0));
}

// ── r13-p2-1:列表身份保持(卡顿根治) ──────────────────────────────
// watcher 每 600ms 刷新全部展开组;若回包无论内容变没变都换数组/对象身份,侧栏
// 整棵树跟着重渲(流式期间持续发生)= 按钮迟滞与点击丢失的根因。这里逐条比对
// 侧栏行【实际消费的字段】,未变的条目复用旧对象身份,整组零变化直接返回旧数组
// (调用方据此跳过 set,订阅零通知)。
// r26-I9:字段清单补 customTitle/aiTitle —— 标题改了但其它字段全同时,旧清单判「行相等」
// 复用旧对象身份,新标题永远渲染不出来(改标题不重渲)。
const SESSION_ROW_FIELDS = ['sessionId', 'firstPrompt', 'archived', 'messageCount', 'model', 'lastActivity', 'projectPath', 'projectHash', 'customTitle', 'aiTitle', 'isAutomation', 'isWorktree', 'worktreeBranch'];

export function sameSessionRow(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const k of SESSION_ROW_FIELDS) if (a[k] !== b[k]) return false;
  return (a.subagents?.length || 0) === (b.subagents?.length || 0);
}

/** 新回包 next 与现值 prev 合并:内容相同复用旧身份;整组相同返回 prev 本身。 */
export function mergeSessionList(prev, next) {
  const list = Array.isArray(next) ? next : [];
  if (!Array.isArray(prev)) return list;
  const byId = new Map(prev.map((s) => [s?.sessionId, s]));
  const merged = list.map((n) => {
    const old = byId.get(n?.sessionId);
    return old && sameSessionRow(old, n) ? old : n;
  });
  if (merged.length === prev.length && merged.every((s, i) => s === prev[i])) return prev;
  return merged;
}

// ── r285:侧栏工作区滚动定位纯函数 ────────────────────────────────────
/**
 * 计算元素 el 相对滚动容器 container 的纯布局垂直偏移(px)。
 * 沿 offsetParent 链向上累加 offsetTop,不混用 getBoundingClientRect
 * (避免 WebKit/Chromium 页面缩放或 transform 下的坐标系差异)。
 * 找不到 container(未挂载、跨容器或 container 非定位祖先)时返回 null。
 */
export function computeOffsetTopInContainer(el, container) {
  if (!el || !container) return null;
  if (el === container) return 0;
  let top = 0;
  let cur = el;
  let guard = 0;
  while (cur && cur !== container && guard < 256) {
    const t = Number(cur.offsetTop);
    if (!Number.isFinite(t)) return null;
    top += t;
    cur = cur.offsetParent;
    guard += 1;
  }
  return cur === container ? top : null;
}

/**
 * 计算将目标行滚动到容器顶部附近的目标 scrollTop(px),
 * 留出 paddingTop 间隙并钳制到 [0, Math.max(0, scrollHeight - clientHeight)]。
 * rowTop 非有限数时返回 null。
 */
export function computeRevealScrollTop({
  rowTop,
  containerScrollHeight,
  containerClientHeight,
  paddingTop = 6,
} = {}) {
  if (typeof rowTop !== 'number' || !Number.isFinite(rowTop)) return null;
  const scrollH = Number.isFinite(containerScrollHeight) ? containerScrollHeight : 0;
  const clientH = Number.isFinite(containerClientHeight) ? containerClientHeight : 0;
  const pad = Number.isFinite(paddingTop) ? paddingTop : 6;
  const maxScroll = Math.max(0, scrollH - clientH);
  return Math.max(0, Math.min(maxScroll, rowTop - pad));
}

// ── r302: 侧栏临时筛选（单一数据源）、项目预裁、置顶合成与三区多选去重 ───────────
const DAY_MS = 86_400_000;

export const DEFAULT_SIDEBAR_FILTERS = Object.freeze({
  timeRange: 'all',
  statusFilter: 'all',
  archivedOnly: false,
});

export const SIDEBAR_FILTER_DEFS = Object.freeze([
  {
    key: 'timeRange',
    defaultValue: 'all',
    labels: Object.freeze({
      today: '今天',
      '7d': '最近 7 天',
      '30d': '最近 30 天',
    }),
  },
  {
    key: 'statusFilter',
    defaultValue: 'all',
    labels: Object.freeze({
      running: '运行中',
      attention: '待处理 / 未读',
    }),
  },
  {
    key: 'archivedOnly',
    defaultValue: false,
    labels: Object.freeze({
      true: '仅看已归档',
    }),
  },
]);

export function getActiveFilterTags(filters = DEFAULT_SIDEBAR_FILTERS) {
  const f = filters || DEFAULT_SIDEBAR_FILTERS;
  const tags = [];
  for (const def of SIDEBAR_FILTER_DEFS) {
    const val = f[def.key];
    if (val === undefined || val === def.defaultValue) continue;
    const label = def.labels[String(val)];
    if (label) tags.push({ key: def.key, value: val, label });
  }
  return tags;
}

export function normalizeComparePath(p) {
  return normalizeWorkspacePathForCompare(p);
}

export function timeRangeCutoffMs(timeRange, nowMs = Date.now()) {
  if (timeRange === 'today') return nowMs - DAY_MS;
  if (timeRange === '7d') return nowMs - 7 * DAY_MS;
  if (timeRange === '30d') return nowMs - 30 * DAY_MS;
  return -Infinity;
}

function toSet(v) {
  if (v instanceof Set) return v;
  if (Array.isArray(v)) return new Set(v);
  return new Set();
}

export function isSessionAttention(session, {
  pendingPermissionSessionIds = null,
  unreadSessionIds = null,
  xsPendingBySession = null,
} = {}) {
  const sid = session?.sessionId;
  if (!sid) return false;
  if (pendingPermissionSessionIds && pendingPermissionSessionIds.has(sid)) return true;
  if (unreadSessionIds && unreadSessionIds.has(sid)) return true;
  if (xsPendingBySession && (xsPendingBySession[sid] || 0) > 0) return true;
  return false;
}

function resolveSessionProjectHash(sid, { sessionsByProject = {}, pinnedSessionMeta = {}, paneSessions = [] } = {}) {
  if (!sid) return null;
  if (pinnedSessionMeta && Object.hasOwn(pinnedSessionMeta, sid) && pinnedSessionMeta[sid]?.projectHash) {
    return pinnedSessionMeta[sid].projectHash;
  }
  for (const p of paneSessions || []) {
    if (p?.sessionId === sid && p.projectHash) return p.projectHash;
  }
  for (const [hash, list] of Object.entries(sessionsByProject || {})) {
    if (Array.isArray(list) && list.some((s) => s?.sessionId === sid)) return hash;
  }
  return null;
}

/**
 * 按当前 3 项临时筛选 + 持久化 showAutomationSessions 过滤会话列表。
 * accessDenied 条目豁免临时筛选与自动化过滤（由调用方单独决定搜索与隐藏）。
 */
export function filterSessionsByCriteria(sessions = [], {
  filters = DEFAULT_SIDEBAR_FILTERS,
  showAutomationSessions = true,
  runningSessionIds = null,
  pendingPermissionSessionIds = null,
  unreadSessionIds = null,
  xsPendingBySession = null,
  nowMs = Date.now(),
  skipArchivedFilter = false,
} = {}) {
  const f = filters || DEFAULT_SIDEBAR_FILTERS;
  const runSet = toSet(runningSessionIds);
  const permSet = toSet(pendingPermissionSessionIds);
  const unreadSet = toSet(unreadSessionIds);
  const cutoff = timeRangeCutoffMs(f.timeRange, nowMs);

  return (Array.isArray(sessions) ? sessions : []).filter((s) => {
    if (!s) return false;
    if (s.accessDenied === true) return true;
    if (!showAutomationSessions && s.isAutomation === true) return false;
    if (!skipArchivedFilter && !!s.archived !== !!f.archivedOnly) return false;
    if (f.timeRange && f.timeRange !== 'all') {
      const ts = activityTs(s);
      if (ts < cutoff) return false;
    }
    if (f.statusFilter === 'running') {
      if (!runSet.has(s.sessionId)) return false;
    } else if (f.statusFilter === 'attention') {
      if (!isSessionAttention(s, {
        pendingPermissionSessionIds: permSet,
        unreadSessionIds: unreadSet,
        xsPendingBySession,
      })) return false;
    }
    return true;
  });
}

/**
 * 按当前临时筛选条件预裁项目列表：
 * - 未加载项目使用 project.archivedCount / project.lastActivity / runningCwds / attention 精确反查预裁；
 * - 已展开项目（expandedHashes）在加载后即使 0 命中仍保留行，防止组合筛选下“点开即蒸发”。
 */
export function filterProjectsByCriteria(projects = [], {
  filters = DEFAULT_SIDEBAR_FILTERS,
  sessionsByProject = {},
  showAutomationSessions = true,
  runningCwds = null,
  runningSessionIds = null,
  pendingPermissions = [],
  unreadEntries = [],
  xsProjectPendingMap = null,
  xsPendingBySession = null,
  pinnedSessionMeta = {},
  paneSessions = [],
  expandedHashes = null,
  nowMs = Date.now(),
} = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const f = filters || DEFAULT_SIDEBAR_FILTERS;
  const hasTime = Boolean(f.timeRange && f.timeRange !== 'all');
  const hasStatus = Boolean(f.statusFilter && f.statusFilter !== 'all');
  const hasArchived = !!f.archivedOnly;
  if (!hasTime && !hasStatus && !hasArchived) return list;

  const cutoff = timeRangeCutoffMs(f.timeRange, nowMs);
  const runSet = toSet(runningSessionIds);
  const expandedSet = toSet(expandedHashes);
  const permSidSet = new Set();
  const unreadSidSet = new Set();

  const runningPaths = new Set();
  const runningHashes = new Set();
  if (f.statusFilter === 'running') {
    for (const cwd of runningCwds || []) {
      const n = normalizeComparePath(cwd);
      if (n) runningPaths.add(n);
    }
    for (const sid of runSet) {
      const h = resolveSessionProjectHash(sid, { sessionsByProject, pinnedSessionMeta, paneSessions });
      if (h) runningHashes.add(h);
    }
  }

  const attentionPaths = new Set();
  const attentionHashes = new Set();
  if (f.statusFilter === 'attention') {
    for (const p of Array.isArray(pendingPermissions) ? pendingPermissions : []) {
      if (p?.sessionId) {
        permSidSet.add(p.sessionId);
        const h = resolveSessionProjectHash(p.sessionId, { sessionsByProject, pinnedSessionMeta, paneSessions });
        if (h) attentionHashes.add(h);
      }
      if (p?.cwd) {
        const n = normalizeComparePath(p.cwd);
        if (n) attentionPaths.add(n);
      }
    }
    for (const entry of Array.isArray(unreadEntries) ? unreadEntries : []) {
      if (!entry?.sessionId) continue;
      unreadSidSet.add(entry.sessionId);
      if (entry.projectHash) attentionHashes.add(entry.projectHash);
      const h = resolveSessionProjectHash(entry.sessionId, { sessionsByProject, pinnedSessionMeta, paneSessions });
      if (h) attentionHashes.add(h);
    }
    if (xsProjectPendingMap && typeof xsProjectPendingMap === 'object') {
      for (const [pPath, count] of Object.entries(xsProjectPendingMap)) {
        if ((count || 0) > 0) {
          const n = normalizeComparePath(pPath);
          if (n) attentionPaths.add(n);
        }
      }
    }
    if (xsPendingBySession && typeof xsPendingBySession === 'object') {
      for (const [sid, count] of Object.entries(xsPendingBySession)) {
        if ((count || 0) > 0) {
          const h = resolveSessionProjectHash(sid, { sessionsByProject, pinnedSessionMeta, paneSessions });
          if (h) attentionHashes.add(h);
        }
      }
    }
  }

  const matchesRunningProject = (project) => (
    runningHashes.has(project.hash) || runningPaths.has(normalizeComparePath(project.path))
  );
  const matchesAttentionProject = (project) => (
    attentionHashes.has(project.hash) || attentionPaths.has(normalizeComparePath(project.path))
  );

  return list.filter((project) => {
    if (!project || !project.hash) return false;
    const loaded = Array.isArray(sessionsByProject?.[project.hash]);
    if (loaded) {
      if (expandedSet.has(project.hash)) return true;
      const hits = filterSessionsByCriteria(sessionsByProject[project.hash], {
        filters: f,
        showAutomationSessions,
        runningSessionIds: runSet,
        pendingPermissionSessionIds: permSidSet,
        unreadSessionIds: unreadSidSet,
        xsPendingBySession,
        nowMs,
      });
      if (hits.length > 0) return true;
      // 刚触发运行中/待处理时，折叠项目的旧缓存可能尚未拉到最新会话，以实时运行/待处理信号兜底保留
      if (!hasArchived && !hasTime) {
        if (f.statusFilter === 'running' && matchesRunningProject(project)) return true;
        if (f.statusFilter === 'attention' && matchesAttentionProject(project)) return true;
      }
      return false;
    }

    if (expandedSet.has(project.hash)) return true;
    if (hasArchived && !((project.archivedCount || 0) > 0)) return false;
    if (hasTime && activityTs(project) < cutoff) return false;
    if (f.statusFilter === 'running' && !matchesRunningProject(project)) return false;
    if (f.statusFilter === 'attention' && !matchesAttentionProject(project)) return false;
    return true;
  });
}

/**
 * 顶部独立「置顶」栏目条目合成：
 * - 置顶项目基于全量 projects（豁免 WT 按钮关闭），仅剔除 hidden 集；
 * - 精确计算 baseCount（基数分母）与 visibleCount（经 3 项临时筛选与搜索过滤后的可见分子）；
 * - 受限条目服从 hidden 隐藏与关键词搜索，豁免 3 项临时筛选与自动化开关。
 */
export function composePinnedEntries({
  projects = [],
  pinnedProjects = [],
  pinnedSessions = [],
  pinnedSessionMeta = {},
  sessionsByProject = {},
  hidden,
  query = '',
  queryMatchHashes = null,
  filters = DEFAULT_SIDEBAR_FILTERS,
  showAutomationSessions = true,
  titleOf = () => '',
  formatProjectName = (p) => String(p || ''),
  runningCwds = null,
  runningSessionIds = null,
  pendingPermissions = [],
  unreadEntries = [],
  xsProjectPendingMap = null,
  xsPendingBySession = null,
  paneSessions = [],
  pinnedExpandedHashes = null,
  nowMs = Date.now(),
} = {}) {
  const hiddenSet = toSet(hidden);
  const matchSet = toSet(queryMatchHashes);
  const f = filters || DEFAULT_SIDEBAR_FILTERS;
  const q = String(query || '').trim().toLowerCase();

  const projByHash = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (p?.hash && !projByHash.has(p.hash)) projByHash.set(p.hash, p);
  }

  const baseProjects = [];
  for (const hash of Array.isArray(pinnedProjects) ? pinnedProjects : []) {
    if (!hash || hiddenSet.has(hash)) continue;
    const proj = projByHash.get(hash);
    if (proj) baseProjects.push(proj);
  }

  // 从已加载 sessionsByProject 建立回退查找表
  const loadedById = new Map();
  for (const [hash, list] of Object.entries(sessionsByProject || {})) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (s?.sessionId && !loadedById.has(s.sessionId)) {
        loadedById.set(s.sessionId, s.projectHash ? s : { ...s, projectHash: hash });
      }
    }
  }

  const baseSessions = [];
  for (const sid of Array.isArray(pinnedSessions) ? pinnedSessions : []) {
    if (!sid) continue;
    const item = (pinnedSessionMeta && Object.hasOwn(pinnedSessionMeta, sid) ? pinnedSessionMeta[sid] : null)
      || loadedById.get(sid);
    if (!item) continue;
    if (item.projectHash && hiddenSet.has(item.projectHash)) continue;
    if (!item.accessDenied) {
      if (!showAutomationSessions && item.isAutomation === true) continue;
      // 非归档模式下，已归档会话退出默认置顶基数；开启「仅看已归档」时全部纳入基数并由筛选项挑出已归档项
      if (!f.archivedOnly && item.archived === true) continue;
    }
    baseSessions.push(item);
  }

  const permSidSet = new Set(
    (Array.isArray(pendingPermissions) ? pendingPermissions : [])
      .map((p) => p?.sessionId)
      .filter(Boolean),
  );
  const unreadSidSet = new Set(
    (Array.isArray(unreadEntries) ? unreadEntries : [])
      .map((e) => e?.sessionId)
      .filter(Boolean),
  );

  const filteredProjects = filterProjectsByCriteria(baseProjects, {
    filters: f,
    sessionsByProject,
    showAutomationSessions,
    runningCwds,
    runningSessionIds,
    pendingPermissions,
    unreadEntries,
    xsProjectPendingMap,
    xsPendingBySession,
    pinnedSessionMeta,
    paneSessions,
    expandedHashes: pinnedExpandedHashes,
    nowMs,
  }).filter((p) => !q || String(p.path || '').toLowerCase().includes(q) || matchSet.has(p.hash));

  const filteredSessions = filterSessionsByCriteria(baseSessions, {
    filters: f,
    showAutomationSessions,
    runningSessionIds,
    pendingPermissionSessionIds: permSidSet,
    unreadSessionIds: unreadSidSet,
    xsPendingBySession,
    nowMs,
  }).filter((s) => {
    if (!q) return true;
    const proj = s.projectHash ? projByHash.get(s.projectHash) : null;
    const projPath = s.projectPath || proj?.path || '';
    const projShort = formatProjectName(projPath);
    if (s.accessDenied === true) {
      const hay = `${s.sessionId || ''} ${projShort} ${projPath} 无法读取 权限受限 无权限 拒绝访问`.toLowerCase();
      return hay.includes(q);
    }
    const t = String(titleOf(s) || '').toLowerCase();
    return t.includes(q) || projShort.toLowerCase().includes(q);
  });

  return {
    projects: filteredProjects,
    sessions: filteredSessions,
    baseCount: baseProjects.length + baseSessions.length,
    visibleCount: filteredProjects.length + filteredSessions.length,
  };
}

/**
 * 三区（置顶项目子列表 / 置顶单会话区 / 下方主列表或单列表）批量多选会话采集与去重：
 * 排除 draft、accessDenied 与 pendingIds，确保全选与计数对同一会话仅计一次。
 */
export function collectVisibleSessionKeys({
  pinnedProjectSessions = [],
  pinnedSessions = [],
  mainSessions = [],
  pendingIds = null,
  keyOf = (s) => `${s?.projectHash || ''}::${s?.sessionId || ''}`,
} = {}) {
  const pend = toSet(pendingIds);
  const seen = new Set();
  const keys = [];
  const sessions = [];
  const push = (list) => {
    for (const s of Array.isArray(list) ? list : []) {
      if (!s?.sessionId || s.draft || s.accessDenied === true || pend.has(s.sessionId)) continue;
      const k = keyOf(s);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      keys.push(k);
      sessions.push(s);
    }
  };
  push(pinnedProjectSessions);
  push(pinnedSessions);
  push(mainSessions);
  return { keys, sessions };
}

/**
 * 去除工作区目录末尾多余斜杠（兼容 Windows `\` 与 POSIX `/`），同时显式保留
 * Windows 盘符根目录（如 `C:\` / `C:/`）与 POSIX 根目录（`/`）。
 */
export function stripWorkspaceTrailingSlash(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  if (/^[a-zA-Z]:[/\\]+$/.test(rawPath)) return rawPath.slice(0, 3);
  if (/^[/\\]+$/.test(rawPath)) return '/';
  return rawPath.replace(/[/\\]+$/, '') || rawPath;
}

/**
 * 跨平台工作区路径相等性比较归一化：统一转正斜杠、保护根路径、去除非根尾斜杠并转小写。
 */
export function normalizeWorkspacePathForCompare(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const unified = rawPath.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\/+$/.test(unified)) return `${unified.slice(0, 2).toLowerCase()}/`;
  if (/^\/+$/.test(unified)) return '/';
  return unified.replace(/\/+$/, '').toLowerCase();
}

/**
 * 跨平台提取目录的父路径（用于记忆系统文件选择器起始目录）：
 * - Windows `C:\proj` / `C:/proj/` → `C:\`（绝不退化为盘相对路径 `C:`）；
 * - Windows `C:\` → `C:\`；POSIX `/a` / `/` → `/`；空串回退 `/`。
 */
export function parentDirectoryOfPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '/';
  const clean = stripWorkspaceTrailingSlash(rawPath.trim());
  if (/^[a-zA-Z]:[/\\]$/.test(clean)) return `${clean.slice(0, 2)}\\`;
  if (clean === '/') return '/';
  const parent = clean.replace(/[/\\][^/\\]+$/, '');
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`;
  return parent || '/';
}

// ── r345: 支线会话 O(N) 单层嵌套与引用稳定缓存 ─────────────────────────────
const EMPTY_BRANCH_CHILDREN = Object.freeze([]);

function reuseStableBranchArray(prevCache, parentKey, nextArr) {
  if (!nextArr || nextArr.length === 0) return EMPTY_BRANCH_CHILDREN;
  const prev = prevCache && typeof prevCache.get === 'function' ? prevCache.get(parentKey) : null;
  if (prev && prev.length === nextArr.length && prev.every((item, idx) => item === nextArr[idx])) {
    return prev;
  }
  if (prevCache && typeof prevCache.set === 'function') prevCache.set(parentKey, nextArr);
  return nextArr;
}

/**
 * r345: O(N) 支线嵌套归并纯函数：
 * - 单层嵌套：根据 sideBranchesById 将支线挂接到所属父会话下；
 * - 归档父会话保护（B18）：
 *   - 默认活跃视图（showArchived=false）：父已归档而支线未归档时，支线在顶层独立露出并记入 archivedParentBranchIds（绝不隐身）；
 *   - 已归档视图（showArchived=true）：父与支线均已归档时，支线仍归属在已归档父下方；
 * - 搜索/筛选自动带出父会话（B16）：仅支线命中 query 或 predicate 时，保留其父会话并记入 forceExpandIds；
 * - 引用稳定（M4）：按 parentSessionId 字符串键复用 prevChildrenCache 中的子数组引用，避免击穿 SessionItem React.memo；
 *   不浅拷贝任何 session 对象，保持原对象身份稳定。
 */
export function nestSideBranches({
  allSessions = [],
  sideBranchesById = null,
  pinned = null,
  query = '',
  titleOf = () => '',
  showArchived = false,
  basePredicate = null,
  predicate = null,
  prevChildrenCache = null,
} = {}) {
  const list = Array.isArray(allSessions) ? allSessions : [];
  const branchesMap = sideBranchesById && typeof sideBranchesById === 'object' ? sideBranchesById : null;
  const pinnedSet = pinned instanceof Set ? pinned : new Set(pinned || []);
  const q = String(query || '').trim().toLowerCase();
  // basePredicate（如隐藏自动化会话）属于基础前置过滤，不触发 hasFilter / forceExpandIds 自动展开
  const hasFilter = Boolean(q) || typeof predicate === 'function';
  const matchesSelf = (s) => {
    if (q && !String(titleOf(s) || '').toLowerCase().includes(q)) return false;
    if (typeof predicate === 'function' && !predicate(s)) return false;
    return true;
  };

  // O(N) 索引全部通过基础前置过滤的会话（父会话被 basePredicate 隐藏时，其可见子支线顶层独立露出绝不隐身）
  const byId = new Map();
  for (const s of list) {
    if (!s || !s.sessionId) continue;
    if (typeof basePredicate === 'function' && !basePredicate(s)) continue;
    const id = typeof s?.sessionId === 'string' ? s.sessionId.toLowerCase() : '';
    if (id && !byId.has(id)) byId.set(id, s);
  }

  const branchMetaOf = (sid) => {
    if (!branchesMap || typeof sid !== 'string' || !sid) return null;
    if (Object.prototype.hasOwnProperty.call(branchesMap, sid)) return branchesMap[sid];
    const low = sid.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(branchesMap, low)) return branchesMap[low];
    return null;
  };

  const rawChildren = new Map(); // parentSidLower -> session[]
  const archivedParentBranchIds = new Set(); // sessionId (原值与小写)
  const topCandidates = [];

  for (const s of list) {
    if (!s || !s.sessionId) continue;
    if (typeof basePredicate === 'function' && !basePredicate(s)) continue;
    if (!!s.archived !== !!showArchived) continue;
    const sidLow = s.sessionId.toLowerCase();
    const meta = branchMetaOf(sidLow);
    if (!meta || typeof meta.parentSessionId !== 'string' || !meta.parentSessionId) {
      topCandidates.push(s);
      continue;
    }
    const parentLow = meta.parentSessionId.toLowerCase();
    const parentObj = byId.get(parentLow) || null;
    if (!showArchived) {
      if (parentObj && !parentObj.archived) {
        let bucket = rawChildren.get(parentLow);
        if (!bucket) { bucket = []; rawChildren.set(parentLow, bucket); }
        bucket.push(s);
      } else {
        // 父已归档（或磁盘暂未见父）且支线活跃 -> 顶层独立露出绝不隐身
        if (parentObj && parentObj.archived) {
          archivedParentBranchIds.add(s.sessionId);
          archivedParentBranchIds.add(sidLow);
        }
        topCandidates.push(s);
      }
    } else {
      // 已归档视图：仅当父也在已归档列表中时嵌套在其下，否则作为独立已归档行展示
      if (parentObj && parentObj.archived) {
        let bucket = rawChildren.get(parentLow);
        if (!bucket) { bucket = []; rawChildren.set(parentLow, bucket); }
        bucket.push(s);
      } else {
        topCandidates.push(s);
      }
    }
  }

  const childrenByParent = new Map(); // parentSidLower -> stable session[]
  const forceExpandIds = new Set(); // parentSidLower
  const broughtByChildIds = new Set(); // parentSidLower（自身未命中搜索/筛选，仅因带出子支线而推入）
  const topSessions = [];

  for (const s of topCandidates) {
    const sidLow = s.sessionId.toLowerCase();
    const allKids = rawChildren.get(sidLow) || EMPTY_BRANCH_CHILDREN;
    if (!hasFilter) {
      topSessions.push(s);
      if (allKids.length > 0) {
        childrenByParent.set(sidLow, reuseStableBranchArray(prevChildrenCache, sidLow, allKids));
      }
      continue;
    }
    const selfHit = matchesSelf(s);
    const hitKids = allKids.length > 0 ? allKids.filter((k) => matchesSelf(k)) : EMPTY_BRANCH_CHILDREN;
    if (selfHit) {
      topSessions.push(s);
      if (allKids.length > 0) {
        const shownKids = hitKids.length > 0 ? hitKids : allKids;
        childrenByParent.set(sidLow, reuseStableBranchArray(prevChildrenCache, sidLow, shownKids));
        if (hitKids.length > 0) forceExpandIds.add(sidLow);
      }
    } else if (hitKids.length > 0) {
      topSessions.push(s);
      broughtByChildIds.add(sidLow);
      childrenByParent.set(sidLow, reuseStableBranchArray(prevChildrenCache, sidLow, hitKids));
      forceExpandIds.add(sidLow);
    }
  }

  // 稳定排序：置顶会话前置，其余保持服务端原序
  topSessions.sort((a, b) => (pinnedSet.has(b.sessionId) ? 1 : 0) - (pinnedSet.has(a.sessionId) ? 1 : 0));

  return {
    topSessions,
    childrenByParent,
    archivedParentBranchIds,
    forceExpandIds,
    broughtByChildIds,
    emptyChildren: EMPTY_BRANCH_CHILDREN,
  };
}

/**
 * r359: 在支线嵌套完成后，剔除已在顶部「置顶」单会话区展示的会话，避免在原项目文件夹/置顶项目/单列表中重复出现。
 * - 先完成 nestSideBranches 再剔除：已置顶母会话的支线子会话不会脱巢浮到原项目顶层；
 * - 若某个支线子会话本身被单独置顶，也一并从其母会话的子列表中剔除，避免展开后重复；
 * - 搜索/筛选态下仅因带出子支线而强行留下的母会话（broughtByChildIds），若所有可见子支线均已被剔除，
 *   同步移出该幽灵母会话及其 forceExpandIds（不计入 excludedTopCount）；
 * - 统一以小写 sessionId 判重（与 sideBranchesById / childrenByParent 口径一致）；
 * - excludedIds 为空时零开销原样返回，保持所有引用稳定。
 */
export function excludeNestedSessions(nested, excludedIds) {
  if (!nested || !excludedIds || excludedIds.size === 0) {
    return { ...nested, excludedTopCount: 0 };
  }
  const lowerExcluded = new Set();
  for (const id of excludedIds) {
    if (typeof id === 'string' && id) lowerExcluded.add(id.toLowerCase());
  }
  if (lowerExcluded.size === 0) {
    return { ...nested, excludedTopCount: 0 };
  }

  const broughtByChildIds = nested.broughtByChildIds instanceof Set ? nested.broughtByChildIds : null;
  const orphanParents = new Set();

  let childrenByParent = nested.childrenByParent;
  if (childrenByParent && childrenByParent.size > 0) {
    let changed = false;
    const nextMap = new Map();
    for (const [pid, kids] of childrenByParent) {
      const kept = Array.isArray(kids)
        ? kids.filter((k) => !k?.sessionId || !lowerExcluded.has(String(k.sessionId).toLowerCase()))
        : [];
      if (kept.length !== (kids?.length || 0)) changed = true;
      if (kept.length > 0) {
        nextMap.set(pid, kept.length === kids.length ? kids : kept);
      } else if (broughtByChildIds && broughtByChildIds.has(pid)) {
        orphanParents.add(pid);
      }
    }
    if (changed) childrenByParent = nextMap;
  }

  const origTop = Array.isArray(nested.topSessions) ? nested.topSessions : [];
  const topSessions = [];
  let excludedTopCount = 0;
  for (const s of origTop) {
    const sidLow = typeof s?.sessionId === 'string' ? s.sessionId.toLowerCase() : '';
    if (sidLow && lowerExcluded.has(sidLow)) {
      excludedTopCount += 1;
      continue;
    }
    if (sidLow && orphanParents.has(sidLow)) {
      continue;
    }
    topSessions.push(s);
  }

  let forceExpandIds = nested.forceExpandIds;
  if (forceExpandIds && forceExpandIds.size > 0 && (orphanParents.size > 0 || excludedTopCount > 0)) {
    let feChanged = false;
    const nextFe = new Set();
    for (const fid of forceExpandIds) {
      if (orphanParents.has(fid) || lowerExcluded.has(fid)) {
        feChanged = true;
      } else {
        nextFe.add(fid);
      }
    }
    if (feChanged) forceExpandIds = nextFe;
  }

  return {
    ...nested,
    topSessions,
    childrenByParent,
    forceExpandIds,
    excludedTopCount,
  };
}

// ── r363 M2: 侧栏顶部「待处理」会话收拢纯函数（优先级：待审批 > 运行中 > 未读完成） ──
const PENDING_KIND_PRIORITY = Object.freeze({
  requires_action: 0,
  running: 1,
  unread: 2,
});

function leafNameOfPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const segs = rawPath.replace(/[/\\]+$/, '').split(/[/\\]+/).filter(Boolean);
  return segs.length > 0 ? segs[segs.length - 1] : '';
}

/**
 * 聚合全部未归档待处理会话（支持未展开工作区与纯 WS requires_action 兜底）。
 * 优先级严格为 requires_action(待审批) > running(运行中) > unread(未读完成)。
 */
export function computePendingSessions({
  projects = [],
  sessionsByProject = {},
  pinnedSessionMeta = {},
  paneSessions = [],
  activeProcesses = [],
  runningSessionIds = null,
  pendingPermissions = [],
  unreadEntries = [],
  sdkSessionStateBySid = null,
  sdkIdleExplicitBySid = null,
  customTitles = {},
  autoTitles = {},
  titleOf = null,
  formatProjectName = null,
} = {}) {
  const projByHash = new Map();
  const projByNormPath = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || !p.hash) continue;
    projByHash.set(p.hash, p);
    const np = normalizeComparePath(p.path);
    if (np && !projByNormPath.has(np)) projByNormPath.set(np, p);
  }

  // 收集全量已归档会话 ID（大小写双索引），以及已加载会话元数据索引
  const archivedLower = new Set();
  const sessionBySid = new Map();
  const sessionByLower = new Map();

  for (const [hash, list] of Object.entries(sessionsByProject || {})) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (!s || typeof s.sessionId !== 'string' || !s.sessionId) continue;
      const low = s.sessionId.toLowerCase();
      if (s.archived === true) archivedLower.add(low);
      const entry = s.projectHash ? s : { ...s, projectHash: hash };
      if (!sessionBySid.has(s.sessionId)) sessionBySid.set(s.sessionId, entry);
      if (!sessionByLower.has(low)) sessionByLower.set(low, entry);
    }
  }
  for (const [sid, meta] of Object.entries(pinnedSessionMeta || {})) {
    if (!meta || typeof meta !== 'object') continue;
    const id = typeof meta.sessionId === 'string' && meta.sessionId ? meta.sessionId : sid;
    if (!id) continue;
    const low = id.toLowerCase();
    if (meta.archived === true) archivedLower.add(low);
    if (!sessionBySid.has(id)) sessionBySid.set(id, { ...meta, sessionId: id });
    if (!sessionByLower.has(low)) sessionByLower.set(low, { ...meta, sessionId: id });
  }
  for (const ps of Array.isArray(paneSessions) ? paneSessions : []) {
    if (!ps || typeof ps.sessionId !== 'string' || !ps.sessionId) continue;
    const low = ps.sessionId.toLowerCase();
    if (ps.archived === true) archivedLower.add(low);
    if (!sessionBySid.has(ps.sessionId)) sessionBySid.set(ps.sessionId, ps);
    if (!sessionByLower.has(low)) sessionByLower.set(low, ps);
  }

  const procByLower = new Map();
  for (const proc of Array.isArray(activeProcesses) ? activeProcesses : []) {
    if (!proc || typeof proc.sessionId !== 'string' || !proc.sessionId) continue;
    const low = proc.sessionId.toLowerCase();
    if (!procByLower.has(low)) procByLower.set(low, proc);
  }

  const sdkStateMap = sdkSessionStateBySid && typeof sdkSessionStateBySid === 'object' ? sdkSessionStateBySid : {};
  const sdkIdleMap = sdkIdleExplicitBySid && typeof sdkIdleExplicitBySid === 'object' ? sdkIdleExplicitBySid : {};
  const isExplicitlyIdle = (sid) => {
    if (!sid) return false;
    if (sdkIdleMap[sid] === true) return true;
    const low = sid.toLowerCase();
    for (const [k, v] of Object.entries(sdkIdleMap)) {
      if (v === true && k.toLowerCase() === low) return true;
    }
    return false;
  };

  const candidates = new Map(); // sidLower -> { sessionId, kind, projectHash, cwd }
  const upsert = (sid, kind, { projectHash = null, cwd = null } = {}) => {
    if (typeof sid !== 'string' || !sid.trim()) return;
    const cleanSid = sid.trim();
    const low = cleanSid.toLowerCase();
    if (archivedLower.has(low)) return;
    const prev = candidates.get(low);
    const nextHash = projectHash || prev?.projectHash || null;
    const nextCwd = cwd || prev?.cwd || null;
    if (!prev) {
      candidates.set(low, { sessionId: cleanSid, kind, projectHash: nextHash, cwd: nextCwd });
      return;
    }
    const chosenKind = PENDING_KIND_PRIORITY[kind] < PENDING_KIND_PRIORITY[prev.kind] ? kind : prev.kind;
    candidates.set(low, {
      sessionId: prev.sessionId,
      kind: chosenKind,
      projectHash: nextHash,
      cwd: nextCwd,
    });
  };

  // 1. 权限待审批卡片
  for (const perm of Array.isArray(pendingPermissions) ? pendingPermissions : []) {
    if (!perm?.sessionId) continue;
    upsert(perm.sessionId, 'requires_action', {
      projectHash: perm.projectHash || null,
      cwd: perm.cwd || null,
    });
  }

  // 2. SDK 实时会话状态推送（覆盖未展开工作区的纯 WS requires_action / running）
  for (const [sid, info] of Object.entries(sdkStateMap)) {
    if (!info || typeof info !== 'object') continue;
    if (info.state === 'requires_action') {
      upsert(sid, 'requires_action', { projectHash: info.projectHash || null });
    } else if (info.state === 'running') {
      upsert(sid, 'running', { projectHash: info.projectHash || null });
    }
  }

  // 3. 活跃进程列表兜底（排除已显式转 idle 的会话）
  for (const proc of Array.isArray(activeProcesses) ? activeProcesses : []) {
    if (!proc || proc.kind !== 'chat-process' || proc.stoppable !== true || !proc.sessionId) continue;
    if (proc.sdkSessionState === 'requires_action') {
      upsert(proc.sessionId, 'requires_action', { projectHash: proc.projectHash || null, cwd: proc.cwd || null });
    } else if (proc.sdkSessionState === 'running') {
      upsert(proc.sessionId, 'running', { projectHash: proc.projectHash || null, cwd: proc.cwd || null });
    } else if (proc.status !== 'idle' && proc.sdkSessionState !== 'idle' && !isExplicitlyIdle(proc.sessionId)) {
      upsert(proc.sessionId, 'running', { projectHash: proc.projectHash || null, cwd: proc.cwd || null });
    }
  }

  // 4. runningSessionIds 兜底（同样排除已由 SDK 显式声明为 idle 的会话，防轮询复活）
  for (const sid of toSet(runningSessionIds)) {
    if (!sid || isExplicitlyIdle(sid)) continue;
    upsert(sid, 'running');
  }

  // 5. 未读完成会话
  for (const entry of Array.isArray(unreadEntries) ? unreadEntries : []) {
    if (!entry?.sessionId) continue;
    upsert(entry.sessionId, 'unread', { projectHash: entry.projectHash || null });
  }

  const items = [];
  for (const cand of candidates.values()) {
    const sid = cand.sessionId;
    const low = sid.toLowerCase();
    const sess = sessionBySid.get(sid) || sessionByLower.get(low) || null;
    if (sess?.archived === true) continue;
    const proc = procByLower.get(low) || null;
    let projectHash = cand.projectHash || sess?.projectHash || proc?.projectHash || null;
    const cwd = cand.cwd || sess?.projectPath || sess?.cwd || proc?.cwd || '';
    if (!projectHash && cwd) {
      const matchedProj = projByNormPath.get(normalizeComparePath(cwd));
      if (matchedProj) projectHash = matchedProj.hash;
    }
    const proj = projectHash ? projByHash.get(projectHash) : null;
    const projectPath = proj?.path || cwd || '';
    const projectName = proj
      ? (typeof formatProjectName === 'function' ? formatProjectName(proj.path) : (proj.name || leafNameOfPath(proj.path)))
      : (projectPath ? (typeof formatProjectName === 'function' ? formatProjectName(projectPath) : leafNameOfPath(projectPath)) : '');
    const title = (typeof titleOf === 'function' && sess ? titleOf(sess) : '')
      || customTitles?.[sid]
      || autoTitles?.[sid]
      || sess?.customTitle
      || sess?.aiTitle
      || sess?.firstPrompt
      || proc?.promptPreview
      || sid.slice(0, 8);
    const ts = activityTs(sess) > 0
      ? activityTs(sess)
      : (typeof proc?.startedAt === 'number' && Number.isFinite(proc.startedAt) ? proc.startedAt : 0);

    items.push({
      sessionId: sid,
      kind: cand.kind,
      projectHash: projectHash || null,
      projectPath,
      projectName: projectName || '',
      title: String(title || sid.slice(0, 8)).trim(),
      session: sess,
      lastActivity: ts,
    });
  }

  items.sort((a, b) => {
    const prio = (PENDING_KIND_PRIORITY[a.kind] ?? 9) - (PENDING_KIND_PRIORITY[b.kind] ?? 9);
    if (prio !== 0) return prio;
    return (b.lastActivity || 0) - (a.lastActivity || 0);
  });

  let requiresAction = 0;
  let running = 0;
  let unread = 0;
  for (const it of items) {
    if (it.kind === 'requires_action') requiresAction += 1;
    else if (it.kind === 'running') running += 1;
    else unread += 1;
  }

  return {
    items,
    counts: {
      total: items.length,
      requiresAction,
      running,
      unread,
    },
  };
}
