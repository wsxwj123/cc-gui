import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// 宿主(Claude Desktop / 一个 claude 会话的终端)透传给 GUI server 的 provider 路由、
// 鉴权与档位 env。这些键**只描述宿主自己的 provider**,对 GUI 毫无意义:
//   · 子 CLI 的 env 由 cleanChildEnv() 单独构造(见 routes/chat.js);
//   · server 自己判断"当前是哪个 provider"只认 ~/.claude/settings.json。
// 键清单是单一真相源,chat.js 的 cleanChildEnv 与 index.js 的 boot 清理共用。
export const PROVIDER_ROUTING_ENV_KEYS = [
  'ANTHROPIC_MODEL', 'CLAUDE_MODEL',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_REASONING_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_PERMISSION_MODE', 'CLAUDE_PERMISSION_MODE', 'CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS',
];

// 从给定 env(默认 = server 自己的 process.env)里删掉上述键。
// boot 时对 process.env 调用一次,即堵死所有"读点兜底 process.env"的污染:
// model-resolver 的 getAvailableModels(provider 名 / CLI 别名行)、getDefaultModel
// 第 4 步、GET /api/provider 的 baseUrl+model 兜底 —— 官方 provider(settings.json 里
// 没有 ANTHROPIC_BASE_URL)时它们会读到宿主的第三方路由,界面显示成 DeepSeek。
export function stripInheritedProviderEnv(env = process.env) {
  for (const k of PROVIDER_ROUTING_ENV_KEYS) delete env[k];
  return env;
}

const ANTHROPIC_PROXY_PORTS = new Set(['8789', '8799']);
const GEMINI_PROXY_PORTS = new Set(['8790']);

function stripUtf8Bom(raw) {
  return String(raw || '').replace(/^\uFEFF/, '');
}

function sha256Hex(value, len = 12) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, len);
}

/**
 * 对上游凭证计算非敏感短摘要（绝不回显明文），供 marker 与指纹共用。
 */
export function hashProviderSecret(secret) {
  const s = typeof secret === 'string' ? secret : '';
  return s ? sha256Hex(s, 16) : '';
}

function readJsonSyncStripBom(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  try {
    const parsed = JSON.parse(stripUtf8Bom(readFileSync(filePath, 'utf8')));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 规范化 Provider baseUrl：
 * - 空值 -> 'official'
 * - 合法 http(s) URL -> 去除 userinfo / query / hash 与路径尾斜杠，保留 scheme://host/path
 *   （原 userinfo/query 仅作为 secretPart 送入 sha256，绝不回显明文）
 * - 非法或非 http(s) 串 -> 'opaque:<16位sha256>'，绝不回显原串
 */
export function normalizeProviderBase(rawBase) {
  const trimmed = String(rawBase || '').trim();
  if (!trimmed) {
    return { base: 'official', secretPart: '', isLoopback: false, port: '' };
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      const h = sha256Hex(trimmed, 16);
      return { base: `opaque:${h}`, secretPart: h, isLoopback: false, port: '' };
    }
    const secretPart = (u.username || u.password || u.search)
      ? `${u.username}:${u.password}?${u.search}`
      : '';
    const hostLower = u.hostname.toLowerCase();
    const isLoopback = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '::1' || hostLower === '[::1]';
    const port = u.port || '';
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return {
      base: `${u.protocol}//${u.host}${cleanPath}`,
      secretPart,
      isLoopback,
      port,
    };
  } catch {
    const h = sha256Hex(trimmed, 16);
    return { base: `opaque:${h}`, secretPart: h, isLoopback: false, port: '' };
  }
}

function parseSettingsSource({ settingsRaw, settingsPath }) {
  if (settingsRaw !== undefined) {
    if (typeof settingsRaw === 'string') {
      try {
        const parsed = JSON.parse(stripUtf8Bom(settingsRaw));
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        return {};
      }
    }
    return settingsRaw && typeof settingsRaw === 'object' ? settingsRaw : {};
  }
  const target = settingsPath !== undefined ? settingsPath : join(homedir(), '.claude', 'settings.json');
  return readJsonSyncStripBom(target) || {};
}

function readActiveProxyMarker({ norm, openaiActivePath, anthropicActivePath, geminiActivePath }) {
  if (!norm.isLoopback) return null;
  const oaPath = openaiActivePath !== undefined ? openaiActivePath : join(homedir(), '.claude-gui', 'openai-active.json');
  const anPath = anthropicActivePath !== undefined ? anthropicActivePath : join(homedir(), '.claude-gui', 'anthropic-active.json');
  const gmPath = geminiActivePath !== undefined ? geminiActivePath : join(homedir(), '.claude-gui', 'gemini-active.json');
  const order = GEMINI_PROXY_PORTS.has(norm.port)
    ? [
      { kind: 'gemini-proxy', path: gmPath },
      { kind: 'anthropic-proxy', path: anPath },
      { kind: 'openai-proxy', path: oaPath },
    ]
    : (ANTHROPIC_PROXY_PORTS.has(norm.port)
      ? [
        { kind: 'anthropic-proxy', path: anPath },
        { kind: 'gemini-proxy', path: gmPath },
        { kind: 'openai-proxy', path: oaPath },
      ]
      : [
        { kind: 'openai-proxy', path: oaPath },
        { kind: 'gemini-proxy', path: gmPath },
        { kind: 'anthropic-proxy', path: anPath },
      ]);
  for (const item of order) {
    const marker = readJsonSyncStripBom(item.path);
    if (marker && (marker.providerId || marker.baseURL || marker.credHash || marker.apiKey || marker.authToken)) {
      return { kind: item.kind, marker };
    }
  }
  return null;
}

/**
 * r319: 统一计算非敏感只读 Provider 指纹（GET /api/provider 与 WS provider-change 共用）。
 * - 统一剥离 UTF-8 BOM；
 * - 对 baseUrl 规范化，剥离 userinfo / query / hash / 尾斜杠，非法串走 opaque sha256；
 * - 本地回环代理（127.0.0.1 / localhost 的 8788/8789/8798/8799 或回退端口）激活对应
 *   openai-active.json / anthropic-active.json 时，将真实上游身份与凭证哈希纳入指纹；
 * - 绝不在返回值中回显任何明文 Token / Key / URL 凭据。
 */
export function computeProviderFingerprint({
  settingsPath,
  openaiActivePath,
  anthropicActivePath,
  geminiActivePath,
  settingsRaw,
} = {}) {
  const settings = parseSettingsSource({ settingsRaw, settingsPath });
  const env = (settings.env && typeof settings.env === 'object') ? settings.env : {};
  const apiKeyHelper = typeof settings.apiKeyHelper === 'string' ? settings.apiKeyHelper : '';
  const rawBase = String(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL || '').trim();
  const cred = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || apiKeyHelper || '');

  const norm = normalizeProviderBase(rawBase);
  const proxyHit = readActiveProxyMarker({ norm, openaiActivePath, anthropicActivePath, geminiActivePath });

  if (proxyHit) {
    const { kind, marker } = proxyHit;
    const providerId = typeof marker.providerId === 'string' ? marker.providerId.trim() : '';
    const markerBaseNorm = (typeof marker.baseURL === 'string' && marker.baseURL.trim())
      ? normalizeProviderBase(marker.baseURL)
      : null;
    const upstreamBase = markerBaseNorm ? markerBaseNorm.base : norm.base;
    const markerSecretSource = [
      typeof marker.credHash === 'string' ? marker.credHash : '',
      typeof marker.apiKey === 'string' && marker.apiKey ? sha256Hex(marker.apiKey, 16) : '',
      typeof marker.authToken === 'string' && marker.authToken ? sha256Hex(marker.authToken, 16) : '',
      markerBaseNorm?.secretPart ? sha256Hex(markerBaseNorm.secretPart, 16) : '',
    ].join('|');
    const digestSource = [
      kind,
      norm.base,
      providerId,
      upstreamBase,
      markerSecretSource,
      cred,
      norm.secretPart,
    ].join('\0');
    return `${kind}:${upstreamBase}|${sha256Hex(digestSource, 12)}`;
  }

  const credSource = norm.secretPart ? `${cred}\0${norm.secretPart}` : cred;
  return `${norm.base}|${sha256Hex(credSource, 12)}`;
}
