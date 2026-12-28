// 统一从模块目录推断打包后的 Resources 根（兼容 macOS/Linux `/` 与 Windows `\`）。
// 供 computer-use/cu-driver.js、services/media/darwin.js、utils/bundled-tools.js 共享。

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 从给定模块目录推断应用 Resources 根。
 * - 默认匹配 `.../_up_/server/<subPath>`；
 * - 若 allowDirectContentsResources=true，额外匹配 `.../Contents/Resources/server/<subPath>`。
 * - 命中根级 `/_up_/server/...` 时返回 `'/'`。
 */
export function inferResourcesRoot(moduleDir, subPath = [], { allowDirectContentsResources = false } = {}) {
  if (typeof moduleDir !== 'string' || !moduleDir) return null;
  const segments = Array.isArray(subPath)
    ? subPath.filter((s) => typeof s === 'string' && s.length > 0)
    : (typeof subPath === 'string' && subPath ? subPath.split(/[\\/]+/).filter(Boolean) : []);
  const tail = segments.length > 0
    ? segments.map(escapeRegExp).join('[\\\\/]')
    : 'server(?:[\\\\/].*)?';

  const mUp = new RegExp(`^(.*?)[\\\\/]_up_[\\\\/]${tail}[\\\\/]?$`).exec(moduleDir);
  if (mUp) return mUp[1] || (moduleDir.startsWith('/') ? '/' : '');

  if (allowDirectContentsResources) {
    const mDirect = new RegExp(`^(.*?[\\\\/]Contents[\\\\/]Resources)[\\\\/]${tail}[\\\\/]?$`).exec(moduleDir);
    if (mDirect) return mDirect[1];
  }
  return null;
}
