// r324/P2-1: 前端深浅与命名主题 → Tauri 原生窗口外观 ('light' | 'dark' | null) 映射与串行合并同步器。
// 纯函数模块，零 DOM / React / Tauri 硬依赖，便于 Node 单测直接覆盖全量主题家族与并发竞态。

function parseHexLuminance(hex) {
  if (typeof hex !== 'string') return null;
  const m = hex.trim().match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!m) return null;
  const raw = m[1].length === 3
    ? m[1].split('').map((c) => c + c).join('')
    : m[1];
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;
  const lin = (v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function inferMonotoneDirection(fam, cguiTheme) {
  if (fam?.nativeTheme === 'light' || fam?.nativeTheme === 'dark') return fam.nativeTheme;
  if (fam?.tone === 'light' || fam?.tone === 'dark') return fam.tone;
  const lum = parseHexLuminance(fam?.dark?.bg || fam?.light?.bg);
  if (lum !== null) return lum < 0.5 ? 'dark' : 'light';
  if (typeof cguiTheme === 'string') {
    if (/(?:^|[-_])dark$/i.test(cguiTheme)) return 'dark';
    if (/(?:^|[-_])light$/i.test(cguiTheme)) return 'light';
  }
  return null;
}

/**
 * 将当前主题模式与命名主题 ID 映射为 Tauri `Window.setTheme` 入参：
 * - 单态固定深/浅家族（`fam.light.id === fam.dark.id` 且非空，且有明确深浅方向）：
 *   直接返回该单态的 `'light' | 'dark'`；
 * - 双态家族（含默认族及全部 14 套内置浅/深双变体命名主题）或未知家族：
 *   - `themeTone === 'auto'` → `null`（交还操作系统深浅跟随，不锁死外观）；
 *   - `themeTone === 'light'` → `'light'`；
 *   - `themeTone === 'dark'` → `'dark'`；
 *   - 其他非法值 → 记告警并安全回落 `null`。
 */
export function resolveNativeWindowTheme(
  themeTone,
  cguiTheme,
  families,
  { onWarn = (msg, val) => console.warn(msg, val) } = {},
) {
  const list = Array.isArray(families) ? families : [];
  let matchedFam = null;
  if (typeof cguiTheme === 'string' && cguiTheme) {
    for (const fam of list) {
      if (fam?.light?.id === cguiTheme || fam?.dark?.id === cguiTheme) {
        matchedFam = fam;
        break;
      }
    }
  }

  const lightId = matchedFam?.light?.id || '';
  const darkId = matchedFam?.dark?.id || '';
  const isMonotone = Boolean(matchedFam && lightId && darkId && lightId === darkId);
  if (isMonotone) {
    const dir = inferMonotoneDirection(matchedFam, cguiTheme);
    if (dir) return dir;
  }

  if (themeTone === 'auto') return null;
  if (themeTone === 'light') return 'light';
  if (themeTone === 'dark') return 'dark';

  onWarn?.('[native-theme] unexpected themeTone:', themeTone);
  return null;
}

/**
 * 原生窗口主题单飞串行合并同步器：
 * - 同一时刻最多 1 个在途 IPC，物理消除底层 `setTheme` 到达乱序；
 * - 无在途请求且目标等于 `lastSynced` 时跳过冗余调用；
 * - 在途期间收到新目标（含 `dark -> light(在途) -> dark`）不早退，记录最新 `desired`
 *   并在当前请求结束后立即补发，确保最终落盘严格等于最后一次目标值；
 * - 单次调用失败不更新 `lastSynced`，后续同目标可重试，仅记录诊断警告不抛未捕获异常。
 */
export function createNativeThemeSyncer({
  applyTheme,
  onError = (err) => console.warn('[native-theme] setTheme failed', err),
}) {
  let seq = 0;
  let running = false;
  let hasDesired = false;
  let desired = undefined;
  let lastSynced = undefined;
  let drainPromise = Promise.resolve();

  const drain = async () => {
    running = true;
    try {
      while (hasDesired) {
        const target = desired;
        hasDesired = false;
        if (target === lastSynced) continue;
        const mySeq = ++seq;
        try {
          await applyTheme(target);
          if (mySeq === seq || hasDesired) {
            lastSynced = target;
          }
        } catch (err) {
          if (!hasDesired) onError?.(err);
        }
      }
    } finally {
      running = false;
    }
  };

  return {
    sync(next) {
      if (!running && !hasDesired && next === lastSynced) {
        return drainPromise;
      }
      desired = next;
      hasDesired = true;
      if (!running) {
        drainPromise = drain();
      }
      return drainPromise;
    },
    getState() {
      return { seq, running, hasDesired, desired, lastSynced };
    },
  };
}
