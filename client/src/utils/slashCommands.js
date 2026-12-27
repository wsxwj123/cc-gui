// 斜杠命令的共享纯函数(会话内 ChatInput 与首页 HomeState 同一份实现)。
// 零 React / 零 store:node 可直接 import 做单测。

/** 第三方端点下完全不兼容的命令(requiresAnthropic === 'full')不可选。 */
export function slashBlocked(cmd, isAnthropic) {
  return cmd?.requiresAnthropic === 'full' && !isAnthropic;
}

/**
 * 小写前缀匹配（整串前缀优先，未命中时对含 `:` 的命令如 `/server:skill` 尝试冒号后段前缀匹配）；
 * 第三方端点下被阻止的命令沉底，同组内整串前缀命中优先于冒号后段命中，其余保持服务端原顺序
 * (Array#sort 稳定)。不以 `/` 开头一律返回空。
 */
export function filterSlashCommands(commands, text, isAnthropic) {
  const q = String(text ?? '').toLowerCase();
  if (!q.startsWith('/') || !Array.isArray(commands)) return [];
  const matched = [];
  for (const c of commands) {
    if (typeof c?.name !== 'string') continue;
    const lower = c.name.toLowerCase();
    if (lower.startsWith(q)) {
      matched.push({ cmd: c, rank: 0 });
      continue;
    }
    if (q.length > 1) {
      const colonIdx = lower.indexOf(':');
      if (colonIdx >= 0) {
        const afterFirst = lower.slice(colonIdx + 1);
        const lastColonIdx = lower.lastIndexOf(':');
        const afterLast = lastColonIdx > colonIdx ? lower.slice(lastColonIdx + 1) : '';
        if (`/${afterFirst}`.startsWith(q) || (afterLast && `/${afterLast}`.startsWith(q))) {
          matched.push({ cmd: c, rank: 1 });
        }
      }
    }
  }
  matched.sort((a, b) => {
    const ab = slashBlocked(a.cmd, isAnthropic);
    const bb = slashBlocked(b.cmd, isAnthropic);
    if (ab !== bb) return ab ? 1 : -1;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return 0;
  });
  return matched.map((m) => m.cmd);
}

/**
 * 拉取命令列表。cwd 为空时不带 cwd(只有内置、个人、插件条目);sessionId 只在会话里传,
 * 用来列出这个会话进程里的 MCP 提示命令;refresh 为真时后端不用缓存。三项都不传时 URL 与以前逐字相同。
 * 故意不检查 HTTP 状态码:服务端异常时按字段兜底成空列表,与改动前逐字同行为
 * (列表"空"而不是"永远不弹")。
 * 响应带 native 时原样透传(菜单据 native.error 显示读取失败的原因;native.stale 见 retryIfStale)。
 */
export async function fetchSlashCommands(cwd, { sessionId, refresh, fetchImpl = fetch } = {}) {
  const params = [];
  if (cwd) params.push(`cwd=${encodeURIComponent(cwd)}`);
  if (sessionId) params.push(`sessionId=${encodeURIComponent(sessionId)}`);
  if (refresh) params.push('refresh=1');
  const r = await fetchImpl(`/api/slash-commands${params.length ? `?${params.join('&')}` : ''}`);
  const d = await r.json();
  return {
    commands: d.commands || [],
    provider: d.provider || 'Anthropic',
    isAnthropic: d.isAnthropic !== false,
    ...(d.native ? { native: d.native } : {}),
  };
}

/**
 * 返回的是旧值(native.stale 为真:配置刚改过、后端还在重读)时,delayMs(默认 3 秒)后调用 reload 一次,
 * 返回定时器句柄(调用方卸载时清掉);不是旧值返回 null。只重取一次:调用方的 reload 不再接着调用本函数。
 */
export function retryIfStale(d, reload, { delayMs = 3000, setTimer = setTimeout } = {}) {
  if (d?.native?.stale !== true || typeof reload !== 'function') return null;
  return setTimer(reload, delayMs);
}

/** 菜单上方的读取失败说明:native.error 不为空时给一行文字,否则空串。原因取后端给的 message,没有就用错误码。 */
export function slashNativeNotice(native) {
  const e = native?.error;
  if (!e) return '';
  const reason = typeof e.message === 'string' && e.message.trim() ? e.message.trim() : String(e.code || '原因未知');
  return `未能从命令行读取命令列表:${reason}`;
}

/**
 * 斜杠菜单的选中项变化后,菜单滚动容器应设的 scrollTop(只计算,不碰页面元素)。
 * itemTop / itemHeight:选中项的 offsetTop / offsetHeight(相对菜单容器);scrollTop / clientHeight:容器当前值。
 * 选中项在上方被遮住 → 顶端对齐;在下方被遮住 → 底端对齐;已完整可见 → 原值不变。
 * isFirst:选中的是第一条、且滚回顶端时它仍完整可见 → 0,让第一条上方随列表滚动的标题行与读取失败说明一并露出。
 */
export function slashMenuScrollTop({ itemTop, itemHeight, scrollTop, clientHeight, isFirst = false }) {
  const itemBottom = itemTop + itemHeight;
  if (isFirst && itemBottom <= clientHeight) return 0;
  if (itemTop < scrollTop) return itemTop;
  if (itemBottom > scrollTop + clientHeight) return itemBottom - clientHeight;
  return scrollTop;
}
