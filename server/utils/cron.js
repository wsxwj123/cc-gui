// r300: 零依赖 5 段标准 Cron 解析器、两阶段 DST 墙钟调度与中文日程摘要单一真源。
// 纯函数模块，无磁盘 IO、无定时器。

export const DTF_CACHE_MAX = 64;
const CRON_MAX_LEN = 128;
const MAX_SEARCH_YEARS = 8; // 覆盖跨世纪非闰年（如 2096 -> 2104）
const MONTH_MAX_DAYS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DST_PROBE_OFFSETS_MS = [-7200_000, -3600_000, -1800_000, 0, 1800_000, 3600_000, 7200_000];

const dtfCache = new Map(); // tz -> Intl.DateTimeFormat (上限 DTF_CACHE_MAX)

export class CronError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CronError';
    this.code = code;
    this.status = 400;
  }
}

export function _getDtfCacheSizeForTest() {
  return dtfCache.size;
}

export function _clearDtfCacheForTest() {
  dtfCache.clear();
}

export function getHostTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidTimeZone(tz)) return tz;
  } catch {}
  return 'UTC';
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string') return false;
  if (tz.length === 0 || tz.length > 64) return false;
  if (/[\x00-\x1f\s]/.test(tz)) return false;
  if (dtfCache.has(tz)) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function getFormatter(tz) {
  if (!isValidTimeZone(tz)) {
    throw new CronError('AUTO_INVALID_TIMEZONE', '无效的时区标识');
  }
  const hit = dtfCache.get(tz);
  if (hit) {
    // LRU 刷新
    dtfCache.delete(tz);
    dtfCache.set(tz, hit);
    return hit;
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  if (dtfCache.size >= DTF_CACHE_MAX) {
    const oldest = dtfCache.keys().next().value;
    if (oldest !== undefined) dtfCache.delete(oldest);
  }
  dtfCache.set(tz, fmt);
  return fmt;
}

function partsAt(utcMs, tz) {
  const fmt = getFormatter(tz);
  const parts = fmt.formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value);
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  if (hour === 24) hour = 0;
  return { year, month, day, hour, minute, second };
}

function tzOffsetAt(utcMs, tz) {
  const secMs = Math.floor(utcMs / 1000) * 1000;
  const p = partsAt(secMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - secMs;
}

/**
 * 两阶段 DST 墙钟到 UTC 毫秒映射。
 * 返回升序排列的全部匹配 UTC 时刻数组（0 个 = 春季跳时 Gap；1 个 = 正常；2 个 = 秋季回拨 Fold）。
 */
export function wallToEpochCandidates(year, month, day, hour, minute, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const cand0 = guess - tzOffsetAt(guess, tz);
  const seen = new Set();
  for (const delta of DST_PROBE_OFFSETS_MS) {
    const probe = cand0 + delta;
    const exact = guess - tzOffsetAt(probe, tz);
    if (seen.has(exact)) continue;
    const p = partsAt(exact, tz);
    if (
      p.year === year
      && p.month === month
      && p.day === day
      && p.hour === hour
      && p.minute === minute
      && p.second === 0
    ) {
      seen.add(exact);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function dayOfWeek(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun..6=Sat
}

function parseNonNegInt(str) {
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  return Number.isSafeInteger(n) ? n : null;
}

function parseCronField(raw, { name, min, max, maxStep, mapVal = (v) => v }) {
  if (!raw) throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段不能为空`);
  const values = new Set();
  const items = raw.split(',');
  for (const item of items) {
    if (!item) throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段包含空条目`);
    const slashParts = item.split('/');
    if (slashParts.length > 2) {
      throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段步长语法无效：${item}`);
    }
    const base = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      const s = parseNonNegInt(slashParts[1]);
      if (s === null || s < 1 || s > maxStep) {
        throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段步长越界：${item}`);
      }
      step = s;
    }

    let start;
    let end;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const rangeParts = base.split('-');
      if (rangeParts.length !== 2) {
        throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段范围语法无效：${item}`);
      }
      const a = parseNonNegInt(rangeParts[0]);
      const b = parseNonNegInt(rangeParts[1]);
      if (a === null || b === null || a < min || b > max || a > b) {
        throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段范围越界：${item}`);
      }
      start = a;
      end = b;
    } else {
      const a = parseNonNegInt(base);
      if (a === null || a < min || a > max) {
        throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段数值越界：${item}`);
      }
      start = a;
      end = slashParts.length === 2 ? max : a;
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapVal(v));
    }
  }
  if (values.size === 0) {
    throw new CronError('AUTO_INVALID_CRON', `Cron ${name}段未匹配任何值`);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * 解析 5 段标准 Cron 表达式并做静态可达性校验。
 */
export function parseCron(expr) {
  if (typeof expr !== 'string') {
    throw new CronError('AUTO_INVALID_CRON', 'Cron 表达式必须为字符串');
  }
  const trimmed = expr.trim();
  if (!trimmed || trimmed.length > CRON_MAX_LEN) {
    throw new CronError('AUTO_INVALID_CRON', `Cron 表达式长度须在 1..${CRON_MAX_LEN} 之间`);
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    throw new CronError('AUTO_INVALID_CRON', 'Cron 表达式不能包含控制字符');
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError('AUTO_INVALID_CRON', `Cron 表达式必须严格为 5 段（分 时 日 月 周），当前为 ${parts.length} 段`);
  }
  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = parts;
  const minutes = parseCronField(minRaw, { name: '分钟', min: 0, max: 59, maxStep: 59 });
  const hours = parseCronField(hourRaw, { name: '小时', min: 0, max: 23, maxStep: 23 });
  const doms = parseCronField(domRaw, { name: '日期', min: 1, max: 31, maxStep: 31 });
  const months = parseCronField(monRaw, { name: '月份', min: 1, max: 12, maxStep: 12 });
  const dows = parseCronField(dowRaw, {
    name: '星期',
    min: 0,
    max: 7,
    maxStep: 7,
    mapVal: (v) => (v === 7 ? 0 : v),
  });

  const domRestricted = domRaw !== '*';
  const dowRestricted = dowRaw !== '*';

  // 静态可达性检查：当仅限制 DOM（DOW 为 *）时，必须至少存在一个选中月份能容纳至少一个选中日期
  if (domRestricted && !dowRestricted) {
    let reachable = false;
    for (const m of months) {
      const cap = MONTH_MAX_DAYS[m];
      if (doms.some((d) => d <= cap)) {
        reachable = true;
        break;
      }
    }
    if (!reachable) {
      throw new CronError('AUTO_INVALID_CRON', 'Cron 表达式指定的月份与日期组合永远不可达');
    }
  }

  return {
    normalizedExpr: parts.join(' '),
    rawFields: parts,
    minutes,
    hours,
    doms,
    months,
    dows,
    minuteSet: new Set(minutes),
    hourSet: new Set(hours),
    domSet: new Set(doms),
    monthSet: new Set(months),
    dowSet: new Set(dows),
    domRestricted,
    dowRestricted,
  };
}

function dayMatches(parsed, year, month, day) {
  const domOk = parsed.domSet.has(day);
  const dowOk = parsed.dowSet.has(dayOfWeek(year, month, day));
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
  if (parsed.domRestricted) return domOk;
  if (parsed.dowRestricted) return dowOk;
  return true;
}

function firstAtOrAfter(sortedArr, target) {
  for (let i = 0; i < sortedArr.length; i += 1) {
    if (sortedArr[i] >= target) return sortedArr[i];
  }
  return -1;
}

function lastAtOrBefore(sortedArr, target) {
  for (let i = sortedArr.length - 1; i >= 0; i -= 1) {
    if (sortedArr[i] <= target) return sortedArr[i];
  }
  return -1;
}

function ensureParsed(exprOrParsed) {
  return typeof exprOrParsed === 'string' ? parseCron(exprOrParsed) : exprOrParsed;
}

/**
 * 计算严格晚于 afterMs 的下一次 Cron 触发 UTC 毫秒时间戳。
 * - 春季跳时（Gap）：跳过不存在的墙钟，顺延至下一个合法匹配；
 * - 秋季回拨（Fold）：每个墙钟仅看首次出现 sorted[0]，绝不双发。
 */
export function nextCronRun(exprOrParsed, afterMs, tz = getHostTimeZone()) {
  const parsed = ensureParsed(exprOrParsed);
  getFormatter(tz); // 立即校验时区
  if (!Number.isFinite(afterMs)) throw new CronError('AUTO_INVALID_INPUT', '无效的时间戳');

  const start = partsAt(afterMs, tz);
  let y = start.year;
  let m = start.month;
  let d = start.day;
  let h = start.hour;
  let min = start.minute;
  const maxYear = start.year + MAX_SEARCH_YEARS;

  while (y <= maxYear) {
    const nextM = firstAtOrAfter(parsed.months, m);
    if (nextM === -1) {
      y += 1;
      m = parsed.months[0];
      d = 1;
      h = parsed.hours[0];
      min = parsed.minutes[0];
      continue;
    }
    if (nextM !== m) {
      m = nextM;
      d = 1;
      h = parsed.hours[0];
      min = parsed.minutes[0];
    }

    const dim = daysInMonth(y, m);
    let foundDay = -1;
    for (let candD = d; candD <= dim; candD += 1) {
      if (dayMatches(parsed, y, m, candD)) {
        foundDay = candD;
        break;
      }
    }
    if (foundDay === -1) {
      m += 1;
      if (m > 12) {
        y += 1;
        m = 1;
      }
      d = 1;
      h = parsed.hours[0];
      min = parsed.minutes[0];
      continue;
    }
    if (foundDay !== d) {
      d = foundDay;
      h = parsed.hours[0];
      min = parsed.minutes[0];
    }

    const nextH = firstAtOrAfter(parsed.hours, h);
    if (nextH === -1) {
      d += 1;
      if (d > dim) {
        m += 1;
        if (m > 12) {
          y += 1;
          m = 1;
        }
        d = 1;
      }
      h = parsed.hours[0];
      min = parsed.minutes[0];
      continue;
    }
    if (nextH !== h) {
      h = nextH;
      min = parsed.minutes[0];
    }

    const nextMin = firstAtOrAfter(parsed.minutes, min);
    if (nextMin === -1) {
      h += 1;
      if (h > 23) {
        d += 1;
        if (d > dim) {
          m += 1;
          if (m > 12) {
            y += 1;
            m = 1;
          }
          d = 1;
        }
        h = 0;
      }
      min = parsed.minutes[0];
      continue;
    }
    min = nextMin;

    const cands = wallToEpochCandidates(y, m, d, h, min, tz);
    if (cands.length > 0 && cands[0] > afterMs) {
      return cands[0];
    }

    // 推进 1 分钟继续搜索
    min += 1;
    if (min > 59) {
      min = 0;
      h += 1;
      if (h > 23) {
        h = 0;
        d += 1;
        if (d > dim) {
          d = 1;
          m += 1;
          if (m > 12) {
            m = 1;
            y += 1;
          }
        }
      }
    }
  }

  return null;
}

/**
 * O(1) 反向查找早于或等于（inclusive=true）/ 严格早于（inclusive=false）beforeMs 的最近一次 Cron 触发 UTC 毫秒时间戳。
 */
export function prevCronRun(exprOrParsed, beforeMs, tz = getHostTimeZone(), { inclusive = true } = {}) {
  const parsed = ensureParsed(exprOrParsed);
  getFormatter(tz);
  if (!Number.isFinite(beforeMs)) throw new CronError('AUTO_INVALID_INPUT', '无效的时间戳');

  // 从 beforeMs + 2h 的墙钟起倒扫，避免秋季回拨第二遍窗口内漏掉已发生的首次出现（Fold）
  const start = partsAt(beforeMs + 7200_000, tz);
  let y = start.year;
  let m = start.month;
  let d = start.day;
  let h = start.hour;
  let min = start.minute;
  const minYear = start.year - MAX_SEARCH_YEARS;

  const lastMonth = parsed.months[parsed.months.length - 1];
  const lastHour = parsed.hours[parsed.hours.length - 1];
  const lastMin = parsed.minutes[parsed.minutes.length - 1];

  while (y >= minYear) {
    const prevM = lastAtOrBefore(parsed.months, m);
    if (prevM === -1) {
      y -= 1;
      m = lastMonth;
      d = daysInMonth(y, m);
      h = lastHour;
      min = lastMin;
      continue;
    }
    if (prevM !== m) {
      m = prevM;
      d = daysInMonth(y, m);
      h = lastHour;
      min = lastMin;
    }

    const dim = daysInMonth(y, m);
    if (d > dim) {
      d = dim;
      h = lastHour;
      min = lastMin;
    }
    let foundDay = -1;
    for (let candD = d; candD >= 1; candD -= 1) {
      if (dayMatches(parsed, y, m, candD)) {
        foundDay = candD;
        break;
      }
    }
    if (foundDay === -1) {
      m -= 1;
      if (m < 1) {
        y -= 1;
        m = 12;
      }
      d = daysInMonth(y, m);
      h = lastHour;
      min = lastMin;
      continue;
    }
    if (foundDay !== d) {
      d = foundDay;
      h = lastHour;
      min = lastMin;
    }

    const prevH = lastAtOrBefore(parsed.hours, h);
    if (prevH === -1) {
      d -= 1;
      if (d < 1) {
        m -= 1;
        if (m < 1) {
          y -= 1;
          m = 12;
        }
        d = daysInMonth(y, m);
      }
      h = lastHour;
      min = lastMin;
      continue;
    }
    if (prevH !== h) {
      h = prevH;
      min = lastMin;
    }

    const prevMin = lastAtOrBefore(parsed.minutes, min);
    if (prevMin === -1) {
      h -= 1;
      if (h < 0) {
        d -= 1;
        if (d < 1) {
          m -= 1;
          if (m < 1) {
            y -= 1;
            m = 12;
          }
          d = daysInMonth(y, m);
        }
        h = 23;
      }
      min = lastMin;
      continue;
    }
    min = prevMin;

    const cands = wallToEpochCandidates(y, m, d, h, min, tz);
    if (cands.length > 0 && (inclusive ? cands[0] <= beforeMs : cands[0] < beforeMs)) {
      return cands[0];
    }

    // 回退 1 分钟继续搜索
    min -= 1;
    if (min < 0) {
      min = 59;
      h -= 1;
      if (h < 0) {
        h = 23;
        d -= 1;
        if (d < 1) {
          m -= 1;
          if (m < 1) {
            y -= 1;
            m = 12;
          }
          d = daysInMonth(y, m);
        }
      }
    }
  }

  return null;
}

export function previewCronRuns(exprOrParsed, { fromMs = Date.now(), timezone = getHostTimeZone(), count = 3 } = {}) {
  const parsed = ensureParsed(exprOrParsed);
  getFormatter(timezone);
  const out = [];
  let cursor = fromMs;
  for (let i = 0; i < count; i += 1) {
    const next = nextCronRun(parsed, cursor, timezone);
    if (next === null) break;
    out.push(new Date(next).toISOString());
    cursor = next;
  }
  return out;
}

const DOW_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const DOW_ORDER = [1, 2, 3, 4, 5, 6, 0];
const pad2 = (n) => String(n).padStart(2, '0');

function formatClock(h, m) {
  return `${pad2(h)}:${pad2(m)}`;
}

function sameNumberSet(arr, expected) {
  if (arr.length !== expected.length) return false;
  for (let i = 0; i < arr.length; i += 1) {
    if (arr[i] !== expected[i]) return false;
  }
  return true;
}

/**
 * 人类可读中文日程摘要单一真源。
 */
export function describeScheduleZh({ scheduleType, cronExpr, runAt, timezone } = {}) {
  const tz = timezone && isValidTimeZone(timezone) ? timezone : getHostTimeZone();
  if (scheduleType === 'once') {
    const ms = typeof runAt === 'string' ? Date.parse(runAt) : NaN;
    if (!Number.isFinite(ms)) return '一次性任务';
    const p = partsAt(ms, tz);
    return `一次性 ${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
  }

  if (scheduleType !== 'cron' || typeof cronExpr !== 'string') {
    return '自定义日程';
  }

  let parsed;
  try {
    parsed = parseCron(cronExpr);
  } catch {
    return `自定义 Cron（${cronExpr.trim()}）`;
  }

  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = parsed.rawFields;
  const allDom = domRaw === '*';
  const allMon = monRaw === '*';
  const allDow = dowRaw === '*';

  if (minRaw === '*' && hourRaw === '*' && allDom && allMon && allDow) {
    return '每分钟';
  }

  const minStep = /^\*\/(\d+)$/.exec(minRaw);
  if (minStep && hourRaw === '*' && allDom && allMon && allDow) {
    return `每 ${Number(minStep[1])} 分钟`;
  }

  if (parsed.minutes.length === 1 && hourRaw === '*' && allDom && allMon && allDow) {
    const m = parsed.minutes[0];
    return m === 0 ? '每小时整点' : `每小时第 ${m} 分`;
  }

  const hourStep = /^\*\/(\d+)$/.exec(hourRaw);
  if (parsed.minutes.length === 1 && hourStep && allDom && allMon && allDow) {
    const step = Number(hourStep[1]);
    const m = parsed.minutes[0];
    return m === 0 ? `每 ${step} 小时` : `每 ${step} 小时（第 ${m} 分）`;
  }

  if (parsed.minutes.length === 1 && parsed.hours.length === 1) {
    const clock = formatClock(parsed.hours[0], parsed.minutes[0]);
    if (allMon && allDom && allDow) {
      return `每天 ${clock}`;
    }
    if (allMon && allDom && !allDow) {
      if (sameNumberSet(parsed.dows, [1, 2, 3, 4, 5])) return `工作日 ${clock}`;
      if (sameNumberSet(parsed.dows, [0, 6])) return `周末 ${clock}`;
      const ordered = DOW_ORDER.filter((d) => parsed.dowSet.has(d));
      return `每周${ordered.map((d) => DOW_ZH[d]).join('、')} ${clock}`;
    }
    if (allMon && !allDom && allDow) {
      return `每月 ${parsed.doms.join('、')} 日 ${clock}`;
    }
    if (!allMon && !allDom && allDow && parsed.months.length === 1 && parsed.doms.length === 1) {
      return `每年 ${parsed.months[0]} 月 ${parsed.doms[0]} 日 ${clock}`;
    }
  }

  return `自定义 Cron（${parsed.normalizedExpr}）`;
}
