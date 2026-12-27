// r318: 插件安全热重载与变更广播的无环桥接模块。
// chat.js 注册活会话热重载执行器，mcp.js 注册列表缓存失效器，彻底消除 mcp.js <-> chat.js 循环导入。
import { broadcast } from '../broadcast.js';
import { invalidateCatalog } from './native-catalog.js';

let pluginReloader = null;
let pluginCacheInvalidator = null;

export function setPluginReloader(fn) {
  pluginReloader = typeof fn === 'function' ? fn : null;
}

export function setPluginCacheInvalidator(fn) {
  pluginCacheInvalidator = typeof fn === 'function' ? fn : null;
}

export function emptyPluginReloadSummary(extra = null) {
  return {
    total: 0,
    reloaded: 0,
    busy: 0,
    unsupported: 0,
    failed: 0,
    sessions: [],
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
}

export async function reloadLiveSessionsPlugins({ sessionId = null, reason = 'manual', timeoutMs = 10_000 } = {}) {
  if (typeof pluginReloader !== 'function') {
    return emptyPluginReloadSummary();
  }
  return pluginReloader({ sessionId, reason, timeoutMs });
}

export function notifyPluginsChanged({ reason = 'manual', reload = null } = {}) {
  try { invalidateCatalog(); } catch {}
  try { pluginCacheInvalidator?.(); } catch {}
  try {
    broadcast({
      type: 'plugins-changed',
      reason,
      reload: reload || emptyPluginReloadSummary(),
      ts: Date.now(),
    });
  } catch {}
}
