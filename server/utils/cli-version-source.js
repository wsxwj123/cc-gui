// 托管版 CLI 版本检查源路由与封闭白名单 npm 镜像回退（零第三方依赖纯 ESM）。
// URL 严格对齐 server/services/cli-installer.js 中使用的同款国内镜像与官方源。

export const CLI_NPM_REGISTRY_ENDPOINTS = Object.freeze({
  npmmirror: 'https://registry.npmmirror.com/@anthropic-ai/claude-code/latest',
  tencent: 'https://mirrors.cloud.tencent.com/npm/@anthropic-ai/claude-code/latest',
  huawei: 'https://repo.huaweicloud.com/repository/npm/@anthropic-ai/claude-code/latest',
  npmjs: 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest',
});

const DEFAULT_FALLBACK_ORDER = Object.freeze(['npmmirror', 'tencent', 'huawei', 'npmjs']);
const UNSPECIFIED_ORDER = Object.freeze(['npmjs', 'npmmirror', 'tencent', 'huawei']);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DEFAULT_USER_AGENT = 'claude-gui-version-check';

/**
 * 将安装方式与可选的托管版来源解析为版本比较真源键（'npm' | 'native'）。
 * 仅 'npm' 或非 official-native 的 'managed' 走 'npm'；其余走 'native'。
 */
export function resolveCliCompareSrcKey(installMethod, { managedSource = null } = {}) {
  if (installMethod === 'npm') return 'npm';
  if (installMethod === 'managed') {
    return managedSource === 'official-native' ? 'native' : 'npm';
  }
  return 'native';
}

/**
 * 生成长度 4、无重复的 https:// npm latest 元数据候选 URL 列表。
 * 使用 Object.hasOwn 防止 __proto__ / constructor 等原型链属性污染。
 */
export function buildNpmLatestCandidateUrls({ preferredSource = null } = {}) {
  const hasPreferred = typeof preferredSource === 'string'
    && Object.hasOwn(CLI_NPM_REGISTRY_ENDPOINTS, preferredSource);

  const orderedKeys = hasPreferred
    ? [preferredSource, ...DEFAULT_FALLBACK_ORDER.filter((k) => k !== preferredSource)]
    : UNSPECIFIED_ORDER;

  return orderedKeys.map((k) => CLI_NPM_REGISTRY_ENDPOINTS[k]);
}

/**
 * 大小写不敏感检查 headers 中是否已提供非空 user-agent；未提供时补齐默认 User-Agent。
 */
export function withDefaultVersionCheckHeaders(headers = {}) {
  const out = {};
  let hasUa = false;
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      const str = String(v);
      out[k] = str;
      if (k.toLowerCase() === 'user-agent' && str.trim() !== '') {
        hasUa = true;
      }
    }
  }
  if (!hasUa) {
    out['User-Agent'] = DEFAULT_USER_AGENT;
  }
  return out;
}

/**
 * 严格解析 npm /latest 元数据 JSON：
 * 必须为非 null 非数组纯对象、自有字符串属性 version 且匹配 SemVer。
 */
export function parseSafeLatestVersionJson(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText ?? ''));
  } catch (err) {
    throw new Error(`版本元数据 JSON 解析失败: ${err?.message || String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('版本元数据 JSON 必须为纯对象');
  }
  if (!Object.hasOwn(parsed, 'version') || typeof parsed.version !== 'string') {
    throw new Error('版本元数据 JSON 缺少自有字符串字段 version');
  }
  const version = parsed.version.trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error(`版本元数据 version 字段格式非法: ${version || '<empty>'}`);
  }
  return version;
}

/**
 * 按同源优先的 4 个封闭白名单 HTTPS npm 源顺序查询最新版本。
 * 维护总耗时预算 totalBudgetMs（默认 12s）与单源上限 perSourceTimeoutMs（默认 4s）。
 */
export async function fetchCliNpmLatestWithFallback({
  preferredSource = null,
  getText,
  totalBudgetMs = 12_000,
  perSourceTimeoutMs = 4_000,
  nowFn = Date.now,
} = {}) {
  if (typeof getText !== 'function') {
    throw new Error('fetchCliNpmLatestWithFallback 缺少 getText 函数');
  }
  const urls = buildNpmLatestCandidateUrls({ preferredSource });
  const headers = withDefaultVersionCheckHeaders({ Accept: 'application/json' });
  const startAt = Number(nowFn());
  const errors = [];

  for (const url of urls) {
    const elapsed = Number(nowFn()) - startAt;
    const remainingMs = totalBudgetMs - elapsed;
    if (remainingMs <= 0) {
      errors.push(`${url}: 已超出总预算 ${totalBudgetMs}ms`);
      break;
    }
    const timeoutMs = Math.max(1, Math.min(perSourceTimeoutMs, remainingMs));
    try {
      const raw = await getText(url, headers, { timeoutMs });
      return parseSafeLatestVersionJson(raw);
    } catch (err) {
      errors.push(`${url}: ${err?.message || String(err)}`);
    }
  }

  throw new Error(`所有 npm 版本源均查询失败 (${errors.join(' | ')})`);
}

/**
 * 判断该安装方式点击「一键更新」时是否应走内置免代理托管安装器。
 */
export function shouldUseManagedCliInstallerForUpdate(installMethod) {
  return installMethod === 'managed';
}
