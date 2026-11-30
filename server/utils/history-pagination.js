// r151l:历史消息分页的纯逻辑 —— query 校验 + 窗口切割。
// 契约:.devflow/r151l-history-pagination-接口.md §1。
// 路由只负责解析 HTTP、服务只负责构建全量 messages;窗口/游标语义集中在这里,单测直接 import。
// 兼容底线:不传 limit = 全量(逐字旧行为);不传 before = 右端 total。

export const HISTORY_LIMIT_MAX = 2000;

// r168:带 limit 的单页序列化大小上限。截图 / 大工具输出多的会话,120 条就有上百 MB:
// 后端光序列化就停住整个进程,传输与前端解析渲染也按这个量算。窗口从最新往前取,
// 累计到下一条会超过它就停(至少给最新 1 条);按单条消息序列化后的 UTF-8 字节数算 ——
// 中文正文按字符数算会少算到三分之一。
export const HISTORY_PAGE_MAX_BYTES = 8 * 1024 * 1024;

// r218:按 HISTORY_PAGE_MAX_BYTES 截断时截断处落在一轮中间,这一页往前补到这一轮的提问,为此可以超过 8MB,
// 但整页不超过这个大小(与 Claude 桌面版正在看的会话最多装 50MB 一致)。不补的后果:最新一轮回复超过 8MB 时
// 这一轮的提问落到页外,页面判「本地这条存盘了没有」只看已加载的这一页,把刚发的消息判成没存盘、画到回复下面。
export const HISTORY_PAGE_ROUND_MAX_BYTES = 50 * 1024 * 1024;

const INTERRUPT_MARKER = /^\s*\[Request interrupted/;

/**
 * r218:一轮的提问 = 用户条目,且不是并入消息(steered:回合中间插进来的,命令行没有为它另起一轮)、
 * 不是打断标记(`[Request interrupted…]`,写在被停那一轮的末尾)。与页面认轮次的 isPromptLike
 * (client/src/utils/retainedCopies.js)同一口径。本地命令输出读取器不放进消息列表;
 * 通知 / 跨会话消息 / 压缩分隔 / 目标 / 换模型说明都不是用户条目,不算。
 */
function isRoundPrompt(message) {
  if (!message || message.type !== 'user' || message.steered) return false;
  const text = Array.isArray(message.text) ? message.text.join('') : (typeof message.text === 'string' ? message.text : '');
  return !INTERRUPT_MARKER.test(text);
}

const serializedBytes = (message) => Buffer.byteLength(JSON.stringify(message) ?? '', 'utf8');

/** query 值 → 非负整数;小数/负数/科学计数法/空串/数组一律 null。 */
function toInteger(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * 解析并校验 `limit` / `before` query。
 * 返回 { ok:true, limit?, before? }(缺省字段为 undefined)或 { ok:false, error }。
 * 超界 before(> total)在 sliceMessagesForPage 里按 total 处理,这里只校验整数形态。
 */
export function parseHistoryPaging(query = {}) {
  const q = query && typeof query === 'object' ? query : {};
  const result = { ok: true, limit: undefined, before: undefined };
  // Express 的 req.query 里"没传"是 undefined;`?limit`(空值)是 '',按非法处理。
  if (q.limit !== undefined) {
    const n = toInteger(q.limit);
    if (n === null || n < 1 || n > HISTORY_LIMIT_MAX) {
      return { ok: false, error: `limit 必须是 1..${HISTORY_LIMIT_MAX} 的整数` };
    }
    result.limit = n;
  }
  if (q.before !== undefined) {
    const n = toInteger(q.before);
    if (n === null) return { ok: false, error: 'before 必须是非负整数' };
    result.before = n;
  }
  return result;
}

/**
 * 从全量 messages 里切出一页。
 * - limit 缺省 → 原样返回全量,hasMore=false,beforeCursor=0(旧调用语义)。
 * - limit 给了 → 窗口 [max(0,before-limit), min(before,total));before 缺省/超界按 total。
 *   r168:窗口再按 HISTORY_PAGE_MAX_BYTES 从最新往前收窄(至少保留最右 1 条),条数可少于 limit。
 *   r218:按大小收窄了(条数上限之内还有没放进来的)且这一页第一条不是一轮的提问(isRoundPrompt)→
 *   左边界往前移到最近的提问,整页不超过 HISTORY_PAGE_ROUND_MAX_BYTES;会超过、或到条数上限还没找到提问,
 *   就照旧按 8MB 收窄的结果。每一页(带不带 before)同一规则;没按大小收窄的页逐条不变。
 * - beforeCursor = 窗口第一条在**全量数组**里的下标(空窗口 null),可直接当下次的 before。
 * - hasMore = 窗口左侧还有更早消息。
 * 纯函数:不修改入参。
 */
export function sliceMessagesForPage(messages, { limit, before } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const total = list.length;
  if (limit === undefined || limit === null) {
    return { messages: list, hasMore: false, beforeCursor: 0, total };
  }
  const size = toInteger(limit);
  // 非法 limit 由路由拒绝;这里按全量兜底,保证直接调用纯函数也不会切出畸形窗口。
  if (size === null || size < 1) {
    return { messages: list, hasMore: false, beforeCursor: 0, total };
  }
  const rawEnd = before === undefined || before === null ? total : toInteger(before);
  const end = Math.max(0, Math.min(rawEnd === null ? total : rawEnd, total));
  const countStart = Math.max(0, end - size);
  // 从最新往前逐条累计;只序列化到超限为止,超大会话也只多算约一页的量(r218 往前补提问时最多再算到 50MB 为止)。
  let start = end;
  let pageBytes = 0;
  let cutItemBytes = 0; // 让下面的循环停下的那条(list[start - 1])的大小;往前补时直接用,不再序列化一遍
  while (start > countStart) {
    const itemBytes = serializedBytes(list[start - 1]);
    if (start < end && pageBytes + itemBytes > HISTORY_PAGE_MAX_BYTES) {
      cutItemBytes = itemBytes;
      break;
    }
    pageBytes += itemBytes;
    start -= 1;
  }
  // r218:start > countStart 只会是上面按大小停下的(循环的另一个出口是 start === countStart)。
  // 往前逐条找最近的提问,累计整页大小;先判大小再判提问,保证补成的页 [probe, end) 不超过 50MB。
  if (start > countStart && !isRoundPrompt(list[start])) {
    let probe = start - 1;
    let extendedBytes = pageBytes + cutItemBytes;
    while (extendedBytes <= HISTORY_PAGE_ROUND_MAX_BYTES) {
      if (isRoundPrompt(list[probe])) {
        start = probe;
        break;
      }
      if (probe === countStart) break; // 条数上限之内没有提问:照旧
      probe -= 1;
      extendedBytes += serializedBytes(list[probe]);
    }
  }
  const window = start === 0 && end === total ? list : list.slice(start, end);
  return {
    messages: window,
    hasMore: start > 0,
    beforeCursor: window.length ? start : null,
    total,
  };
}
