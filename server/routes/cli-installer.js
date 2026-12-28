// r327: 托管 CLI 安装器路由 (/api/cli-installer/*) 与首启开箱向导路由 (/api/onboarding/*)。
// 自包含本机回环 + Host 白名单 + 同源 Origin/Sec-Fetch-Site + 写端点 JSON Content-Type 门禁，
// 所有响应一律携带 Cache-Control: no-store。
import { Router } from 'express';
import { execFile, spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  activateManaged,
  attachSseStream,
  cancelInstall,
  getInstallerStatus,
  getMirrorsSnapshot,
  probeMirrors,
  resolveEffectiveSource,
  startInstall,
  uninstallManaged,
} from '../services/cli-installer.js';
import { checkBrowserOrigin, isLocalReq, requestHostname } from '../services/auth.js';
import {
  execBinaryProbe,
  getClaudeOverride,
  getClaudeOverrideRaw,
  parseCliVersion,
  resolveClaudeAsync,
  resolveManagedClaude,
} from '../utils/claude-resolver.js';
import { loadPrefs, updatePrefs } from './prefs.js';
import { detectLiveProxy, withoutProxyEnv } from './version-check.js';

const execFileP = promisify(execFile);
const router = Router();

// 仅存布尔标志（绝不保存或回显任何凭据明文），记录进程启动时环境是否自带 Provider 凭据或云路由
let _inheritedProcessEnvProvider = false;
export function setInheritedProcessEnvProvider(flag) {
  _inheritedProcessEnvProvider = Boolean(flag);
}

const LOCAL_SOCKET_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);
const CF_MARKER_HEADERS = ['cf-ray', 'cf-connecting-ip', 'cf-visitor', 'cf-ipcountry'];
const HOST_HEADER_RE = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_CMD_META_RE = /["%!^&|><]/;
const ALLOWED_DISMISS_MODES = new Set(['dismiss', 'complete', 'reset']);

const PROTECTED_ROUTES = new Set([
  'GET:/cli-installer/status',
  'GET:/cli-installer/stream',
  'POST:/cli-installer/probe',
  'POST:/cli-installer/install',
  'POST:/cli-installer/cancel',
  'POST:/cli-installer/activate',
  'DELETE:/cli-installer/managed',
  'POST:/onboarding/dismiss',
  'POST:/onboarding/launch-official-login',
]);

export function isCliInstallerOrOnboardingPath(rawUrl) {
  const clean = String(rawUrl || '').split('?')[0].toLowerCase().replace(/\/+$/, '');
  return clean === '/api/cli-installer'
    || clean.startsWith('/api/cli-installer/')
    || clean === '/api/onboarding'
    || clean.startsWith('/api/onboarding/');
}

export function isProtectedLocalOnlyRoute(method, rawUrl) {
  const clean = String(rawUrl || '').split('?')[0].replace(/^\/api/i, '').replace(/\/+$/, '');
  return PROTECTED_ROUTES.has(`${String(method || 'GET').toUpperCase()}:${clean}`);
}

/** 仅检测物理连接来源与 CF 隧道标记（不把 Host 头混淆进 LOCAL_ONLY，确保非回环 Host 返回 FORBIDDEN_ORIGIN）。 */
export function isPhysicalLocalRequest(req) {
  const remote = req?.socket?.remoteAddress || '';
  if (!LOCAL_SOCKET_ADDRS.has(remote)) return false;
  const headers = req?.headers || {};
  for (const h of CF_MARKER_HEADERS) {
    if (headers[h] !== undefined) return false;
  }
  return true;
}

function secFetchSiteTokens(req) {
  const raw = req?.headers?.['sec-fetch-site'];
  if (raw === undefined || raw === null) return [];
  return [].concat(raw).join(',').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * 自包含本机同源防跨站与防 DNS 重绑定门禁中间件（覆盖全部 9 个受保护端点）。
 */
export function requireLocalSameOrigin(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');

  // 1. 本机回环连接检查（非回环或带 CF 隧道头 → 403 LOCAL_ONLY）
  if (!isPhysicalLocalRequest(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该操作仅限本机执行' });
  }

  // 2. Host 头必须属于本机回环白名单（127.0.0.1 / localhost / [::1] 及合法端口）
  const rawHost = req?.headers?.host;
  if (rawHost !== undefined && rawHost !== '') {
    if (typeof rawHost !== 'string' || !HOST_HEADER_RE.test(rawHost)) {
      return res.status(403).json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非受信任来源请求' });
    }
    const hostName = requestHostname(req).toLowerCase();
    if (!LOCAL_HOSTNAMES.has(hostName)) {
      return res.status(403).json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非受信任来源请求' });
    }
  }

  // 3. Sec-Fetch-Site 跨站/同站否决（无论是否带 Origin）
  const sfs = secFetchSiteTokens(req);
  if (sfs.includes('cross-site') || sfs.includes('same-site')) {
    return res.status(403).json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非受信任来源请求' });
  }

  // 4. 携带 Origin 时必须严格同源（兼容 Vite 本机开发代理 same-origin；无 Origin 的桌面 WebView 放行）
  const origin = req?.headers?.origin;
  if (origin !== undefined && origin !== '') {
    const verdict = checkBrowserOrigin(origin, req, {
      isAllowedHostname: (h) => LOCAL_HOSTNAMES.has(h),
      getLanHostnames: () => [],
    });
    if (!verdict.ok) {
      return res.status(403).json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非受信任来源请求' });
    }
  }

  // 5. 全部 POST / DELETE 写端点强制 Content-Type 包含 application/json（阻止简单表单 no-cors CSRF）
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'POST' || method === 'DELETE') {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求头 Content-Type 必须为 application/json',
      });
    }
    if (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体必须是 JSON 对象',
      });
    }
  }

  return next();
}

/** 捕获 /api/cli-installer/* 与 /api/onboarding/* 的畸形 JSON 解析错，统一映射为 400 INVALID_INPUT。 */
export function cliInstallerBodyErrorHandler(err, req, res, next) {
  if (!isCliInstallerOrOnboardingPath(req.originalUrl || req.path)) return next(err);
  if (res.headersSent) return next(err);
  res.setHeader('Cache-Control', 'no-store');
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求 JSON 格式错误' });
  }
  return next(err);
}

// 所有本模块路由默认加 Cache-Control: no-store
router.use(['/cli-installer', '/onboarding'], (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ── 托管 CLI 安装器路由 ───────────────────────────────────────────────────────
router.get('/cli-installer/status', requireLocalSameOrigin, async (_req, res) => {
  try {
    const data = await getInstallerStatus();
    res.json(data);
  } catch {
    res.status(500).json({ ok: false, code: 'DISK_OR_PERMISSION_ERROR', error: '读取安装器状态失败' });
  }
});

router.get('/cli-installer/mirrors', (_req, res) => {
  res.json(getMirrorsSnapshot());
});

router.post('/cli-installer/probe', requireLocalSameOrigin, async (req, res) => {
  const body = req.body || {};
  if (body.force !== undefined && typeof body.force !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'force 必须是布尔值' });
  }
  const data = await probeMirrors({ force: body.force === true });
  return res.json(data);
});

router.post('/cli-installer/install', requireLocalSameOrigin, async (req, res) => {
  const result = await startInstall(req.body || {});
  if (!result.ok) {
    const payload = { ok: false, code: result.code, error: result.error };
    if (result.jobId) payload.jobId = result.jobId;
    return res.status(result.status || 400).json(payload);
  }
  return res.status(202).json({ ok: true, jobId: result.jobId, job: result.job });
});

router.get('/cli-installer/stream', requireLocalSameOrigin, (req, res) => {
  const jobId = typeof req.query?.jobId === 'string' ? req.query.jobId : null;
  const out = attachSseStream(req, res, jobId);
  if (!out.ok) {
    return res.status(out.status || 400).json({ ok: false, code: out.code, error: out.error });
  }
  return undefined;
});

router.post('/cli-installer/cancel', requireLocalSameOrigin, (req, res) => {
  const body = req.body || {};
  if (body.jobId !== undefined && body.jobId !== null && typeof body.jobId !== 'string') {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'jobId 必须是字符串' });
  }
  const out = cancelInstall(body.jobId ?? null);
  if (!out.ok) {
    return res.status(out.status || 404).json({ ok: false, code: out.code, error: out.error });
  }
  const { status: _status, ...payload } = out;
  return res.status(200).json(payload);
});

router.post('/cli-installer/activate', requireLocalSameOrigin, async (req, res) => {
  const body = req.body || {};
  const preferOverSystem = body.preferOverSystem === undefined ? true : body.preferOverSystem;
  const out = await activateManaged({ preferOverSystem });
  if (!out.ok) {
    return res.status(out.status || 400).json({ ok: false, code: out.code, error: out.error });
  }
  const { status: _status, ...payload } = out;
  return res.status(200).json(payload);
});

router.delete('/cli-installer/managed', requireLocalSameOrigin, async (_req, res) => {
  const out = await uninstallManaged();
  if (!out.ok) {
    return res.status(out.status || 500).json({ ok: false, code: out.code, error: out.error });
  }
  const { status: _status, ...payload } = out;
  return res.status(200).json(payload);
});

// ── 首启开箱向导只读就绪态判定（五源并集，零凭据泄露） ─────────────────────────
function isTruthyFlag(v) {
  return v === true || v === 1 || String(v ?? '').trim() === '1' || String(v ?? '').trim().toLowerCase() === 'true';
}

function isLocalFreeProvider(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.providerKind === 'ollama') return true;
  if (typeof p.baseURL === 'string') {
    try {
      const u = new URL(p.baseURL.trim());
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      if (loopback && (u.port === '11434' || u.port === '1234')) return true;
    } catch {}
  }
  return false;
}

function customProviderHasUsableKey(p) {
  if (!p || typeof p !== 'object') return false;
  if (typeof p.apiKey === 'string' && p.apiKey.trim().length > 0) return true;
  if (Array.isArray(p.apiKeys)) {
    if (p.apiKeys.some((k) => k && k.enabled !== false && typeof k.key === 'string' && k.key.trim().length > 0)) {
      return true;
    }
  }
  return isLocalFreeProvider(p);
}

async function detectCustomProviderConfigured(homeDir) {
  try {
    const raw = await fsp.readFile(path.join(homeDir, '.claude-gui', 'custom-providers.json'), 'utf8');
    const list = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!Array.isArray(list)) return false;
    return list.some((p) => customProviderHasUsableKey(p));
  } catch {
    return false;
  }
}

async function detectSettingsEnvConfigured(homeDir) {
  try {
    const raw = await fsp.readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8');
    const obj = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (typeof obj.apiKeyHelper === 'string' && obj.apiKeyHelper.trim().length > 0) return true;
    const env = obj.env && typeof obj.env === 'object' ? obj.env : {};
    if (typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim().length > 0) return true;
    if (typeof env.ANTHROPIC_AUTH_TOKEN === 'string' && env.ANTHROPIC_AUTH_TOKEN.trim().length > 0) return true;
    if (isTruthyFlag(env.CLAUDE_CODE_USE_BEDROCK)) return true;
    if (isTruthyFlag(env.CLAUDE_CODE_USE_VERTEX)) return true;
    if (isTruthyFlag(env.CLAUDE_CODE_USE_FOUNDRY)) return true;
    return false;
  } catch {
    return false;
  }
}

function detectProcessEnvProviderConfigured(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  if (typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY.trim().length > 0) return true;
  if (typeof env.ANTHROPIC_AUTH_TOKEN === 'string' && env.ANTHROPIC_AUTH_TOKEN.trim().length > 0) return true;
  if (isTruthyFlag(env.CLAUDE_CODE_USE_BEDROCK)) return true;
  if (isTruthyFlag(env.CLAUDE_CODE_USE_VERTEX)) return true;
  if (isTruthyFlag(env.CLAUDE_CODE_USE_FOUNDRY)) return true;
  return false;
}

async function detectUnimportedCcSwitchProvider(homeDir) {
  const importedFlag = path.join(homeDir, '.claude-gui', 'cc-switch-imported');
  if (existsSync(importedFlag)) return false;
  const dbPath = path.join(homeDir, '.cc-switch', 'cc-switch.db');
  if (!existsSync(dbPath)) return false;
  try {
    const { stdout } = await execFileP(
      'sqlite3',
      ['-json', '-readonly', dbPath, "SELECT id, category, settings_config FROM providers WHERE category IS NULL OR category != 'official' LIMIT 10"],
      { timeout: 3000, maxBuffer: 2 * 1024 * 1024 },
    );
    const rows = JSON.parse(String(stdout || '').trim() || '[]');
    if (!Array.isArray(rows) || rows.length === 0) return false;
    return rows.some((r) => {
      if (!r || r.category === 'official') return false;
      try {
        const cfg = JSON.parse(r.settings_config || '{}');
        const e = cfg?.env || {};
        const o = cfg?.options || {};
        return Boolean(
          e.ANTHROPIC_API_KEY || e.ANTHROPIC_AUTH_TOKEN || cfg?.apiKeyHelper
          || o.apiKey || o.api_key
          || isTruthyFlag(e.CLAUDE_CODE_USE_BEDROCK)
          || isTruthyFlag(e.CLAUDE_CODE_USE_VERTEX)
          || isTruthyFlag(e.CLAUDE_CODE_USE_FOUNDRY),
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

async function detectOfficialOAuthLoggedIn(homeDir) {
  // 先读当前 HOME 的 ~/.claude/.credentials.json
  try {
    const raw = await fsp.readFile(path.join(homeDir, '.claude', '.credentials.json'), 'utf8');
    const tok = JSON.parse(raw.replace(/^\uFEFF/, ''))?.claudeAiOauth?.accessToken;
    if (typeof tok === 'string' && tok.trim().length > 0) return true;
  } catch {}
  // macOS Keychain 为系统登录账户级而非 $HOME 级：仅当当前 HOME 与系统账户真实主目录一致时查询，
  // 避免多 profile / 隔离 $HOME 场景串读其他主目录的钥匙串凭据。
  if (process.platform === 'darwin') {
    let realUserHome = '';
    try { realUserHome = userInfo().homedir || ''; } catch {}
    if (realUserHome && path.resolve(homeDir) === path.resolve(realUserHome)) {
      try {
        const { stdout } = await execFileP(
          'security',
          ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
          { timeout: 3000 },
        );
        const tok = JSON.parse(String(stdout || ''))?.claudeAiOauth?.accessToken;
        if (typeof tok === 'string' && tok.trim().length > 0) return true;
      } catch {}
    }
  }
  return false;
}

router.get('/onboarding/status', async (req, res) => {
  try {
    const home = homedir();
    const [
      activeHit,
      hasCustomProvider,
      hasSettingsEnvProvider,
      hasCcSwitchProvider,
      officialLoggedIn,
      prefs,
    ] = await Promise.all([
      resolveClaudeAsync({ refresh: true }).catch(() => null),
      detectCustomProviderConfigured(home),
      detectSettingsEnvConfigured(home),
      detectUnimportedCcSwitchProvider(home),
      detectOfficialOAuthLoggedIn(home),
      loadPrefs(),
    ]);

    const hasProcessEnvProvider = _inheritedProcessEnvProvider || detectProcessEnvProviderConfigured(process.env);
    const managed = resolveManagedClaude();
    const effectiveSource = resolveEffectiveSource(activeHit);
    const cliReady = Boolean(activeHit);
    const providerConfigured = Boolean(
      hasCustomProvider
      || hasSettingsEnvProvider
      || hasProcessEnvProvider
      || hasCcSwitchProvider
      || officialLoggedIn,
    );

    const ob = (prefs?.onboarding && typeof prefs.onboarding === 'object' && !Array.isArray(prefs.onboarding))
      ? prefs.onboarding
      : {};
    const completed = ob.completed === true;
    const dismissed = ob.dismissed === true;

    // 老用户零打扰不变式：cliReady && providerConfigured 时 shouldShow 恒为 false
    const shouldShow = !(cliReady && providerConfigured) && !completed && !dismissed;
    const recommendedStep = !cliReady ? 1 : 2;

    const override = getClaudeOverride();
    const rawOv = getClaudeOverrideRaw();
    const overrideDead = Boolean(override && !existsSync(override));
    const overridePaused = Boolean(rawOv.paused);
    const overridePath = overrideDead ? override : (overridePaused ? rawOv.path : null);

    let activeVersion = null;
    if (activeHit) {
      if (effectiveSource === 'managed' && managed?.version) {
        activeVersion = managed.version;
      } else {
        const probe = await execBinaryProbe(activeHit.path, ['--version'], 6000);
        const tuple = probe.ok ? parseCliVersion(probe.stdout) : null;
        activeVersion = tuple ? tuple.join('.') : null;
      }
    }

    let activeMethod = null;
    if (activeHit) {
      if (effectiveSource === 'managed') activeMethod = 'managed';
      else if (process.platform === 'win32') activeMethod = /npm|node_modules|nodejs/i.test(activeHit.path) ? 'npm' : 'native';
      else if (/Caskroom|Cellar|\/brew\//i.test(activeHit.path)) activeMethod = 'brew';
      else if (/node_modules|\/npm|\.nvm|\.npm-global|\/lib\/node/.test(activeHit.path)) activeMethod = 'npm';
      else activeMethod = 'native';
    }

    res.json({
      ok: true,
      shouldShow,
      recommendedStep,
      localInstallAllowed: isPhysicalLocalRequest(req) && isLocalReq(req),
      cliReady,
      providerConfigured,
      officialLoggedIn,
      hasCustomProvider,
      hasSettingsEnvProvider,
      completed,
      dismissed,
      overrideDead,
      overridePaused,
      overridePath,
      managedCli: {
        installed: Boolean(managed),
        version: managed?.version || null,
        path: managed?.path || null,
      },
      activeCli: {
        installed: Boolean(activeHit),
        version: activeVersion,
        method: activeMethod,
        source: effectiveSource,
        path: activeHit?.path || null,
      },
    });
  } catch {
    res.status(500).json({ ok: false, code: 'DISK_OR_PERMISSION_ERROR', error: '读取开箱向导状态失败' });
  }
});

router.post('/onboarding/dismiss', requireLocalSameOrigin, async (req, res) => {
  const body = req.body || {};
  const keys = Object.keys(body);
  if (keys.some((k) => k !== 'mode')) {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '包含不支持的参数字段' });
  }
  const mode = body.mode === undefined ? 'dismiss' : body.mode;
  if (typeof mode !== 'string' || !ALLOWED_DISMISS_MODES.has(mode)) {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'mode 必须是 dismiss、complete 或 reset' });
  }

  let completed = false;
  let dismissed = false;
  try {
    await updatePrefs((p) => {
      const prev = (p.onboarding && typeof p.onboarding === 'object' && !Array.isArray(p.onboarding))
        ? p.onboarding
        : {};
      if (mode === 'dismiss') {
        completed = prev.completed === true;
        dismissed = true;
      } else if (mode === 'complete') {
        completed = true;
        dismissed = prev.dismissed === true;
      } else {
        completed = false;
        dismissed = false;
      }
      p.onboarding = {
        completed,
        dismissed,
        updatedAt: new Date().toISOString(),
      };
    });
  } catch {
    return res.status(500).json({ ok: false, code: 'DISK_OR_PERMISSION_ERROR', error: '保存向导状态失败' });
  }

  return res.json({ ok: true, completed, dismissed });
});

// ── 官方账号登录终端安全启动 ──────────────────────────────────────────────────
export function validateLoginBinaryPath(binPath, platform = process.platform) {
  if (typeof binPath !== 'string' || !binPath.trim()) return false;
  if (CTRL_CHAR_RE.test(binPath)) return false;
  if (platform === 'win32' && WIN_CMD_META_RE.test(binPath)) return false;
  return true;
}

export function buildOfficialLoginScript(binPath, { platform = process.platform, proxyUrl = null } = {}) {
  if (!validateLoginBinaryPath(binPath, platform)) {
    throw new Error('INVALID_BINARY_PATH');
  }
  const safeProxy = (typeof proxyUrl === 'string' && /^https?:\/\/[^\s"'`$&|;<>]+$/.test(proxyUrl) && !CTRL_CHAR_RE.test(proxyUrl))
    ? proxyUrl
    : null;

  if (platform === 'win32') {
    const proxyLines = safeProxy && !WIN_CMD_META_RE.test(safeProxy)
      ? `set "HTTP_PROXY=${safeProxy}"\r\nset "HTTPS_PROXY=${safeProxy}"\r\n`
      : '';
    return [
      '@echo off',
      'chcp 65001 >nul',
      'setlocal DisableDelayedExpansion',
      'set "ANTHROPIC_BASE_URL="',
      'set "ANTHROPIC_API_URL="',
      'set "ANTHROPIC_API_KEY="',
      'set "ANTHROPIC_AUTH_TOKEN="',
      'set "ANTHROPIC_CUSTOM_HEADERS="',
      'set "CLAUDE_CODE_USE_BEDROCK="',
      'set "CLAUDE_CODE_USE_VERTEX="',
      'set "CLAUDE_CODE_USE_FOUNDRY="',
      'set "CLAUDECODE="',
      'set "AI_AGENT="',
      'for /f "tokens=1 delims==" %%V in (\'set CLAUDE_CODE_ 2^>nul\') do set "%%V="',
      ...(proxyLines ? [proxyLines.trimEnd()] : []),
      'echo ▶ 登录 Claude 官方账号',
      `"${binPath}" auth login`,
      'echo.',
      'echo ===== 已结束，按任意键关闭 =====',
      'pause >nul',
      'endlocal',
      'del /f /q "%~f0" >nul 2>&1',
      '',
    ].join('\r\n');
  }

  const escapedBin = `'${binPath.replace(/'/g, `'\\''`)}'`;
  const proxyLine = safeProxy
    ? `export HTTP_PROXY='${safeProxy.replace(/'/g, `'\\''`)}' HTTPS_PROXY='${safeProxy.replace(/'/g, `'\\''`)}' http_proxy='${safeProxy.replace(/'/g, `'\\''`)}' https_proxy='${safeProxy.replace(/'/g, `'\\''`)}'\n`
    : '';
  return [
    '#!/bin/sh',
    'set -f',
    'trap \'rm -f "$0"\' EXIT',
    'unset ANTHROPIC_BASE_URL ANTHROPIC_API_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_CUSTOM_HEADERS CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDECODE AI_AGENT',
    'for v in $(env | awk -F= \'/^CLAUDE_CODE_[A-Za-z0-9_]*=/ {print $1}\'); do unset "$v"; done',
    ...(proxyLine ? [proxyLine.trimEnd()] : []),
    'echo "▶ 登录 Claude 官方账号"',
    `${escapedBin} auth login`,
    'status=$?',
    'echo',
    'if [ "$status" -eq 0 ]; then echo "✅ 登录完成，可关闭本窗口并返回 CC-GUI"; else echo "❌ 登录未完成 (退出码 $status)"; fi',
    ...(platform === 'linux' ? ['read -r _dummy'] : []),
    '',
  ].join('\n');
}

function spawnOfficialLoginTerminal(scriptContent, platform = process.platform) {
  const stamp = `cgui-login-${process.pid}-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
  const env = withoutProxyEnv();
  for (const k of Object.keys(env)) {
    if (/^(?:ANTHROPIC_|CLAUDE_CODE_|CLAUDE_AGENT_)/i.test(k)) delete env[k];
  }
  delete env.CLAUDECODE;
  delete env.AI_AGENT;

  if (platform === 'darwin') {
    const file = path.join(tmpdir(), `${stamp}.command`);
    writeFileSync(file, scriptContent, { mode: 0o700 });
    // macOS `open` 为非阻塞启动器，等待其移交完成（最多 3s）以确认真实拉起且不误报成功
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn('open', [file], { detached: true, stdio: 'ignore', env });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve();
      }, 3000);
      timer.unref?.();
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0 || code === null) resolve();
        else reject(new Error(`open exited with code ${code}`));
      });
    });
  }
  if (platform === 'win32') {
    const file = path.join(tmpdir(), `${stamp}.bat`);
    writeFileSync(file, scriptContent, { mode: 0o600 });
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn('cmd', ['/c', 'start', '', file], { detached: true, stdio: 'ignore', windowsHide: false, env });
      child.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
      child.once('spawn', () => { if (!settled) { settled = true; child.unref(); resolve(); } });
    });
  }
  const file = path.join(tmpdir(), `${stamp}.sh`);
  writeFileSync(file, scriptContent, { mode: 0o700 });
  const term = process.env.TERMINAL || 'x-terminal-emulator';
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(term, ['-e', 'sh', file], { detached: true, stdio: 'ignore', env });
    child.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
    child.once('spawn', () => { if (!settled) { settled = true; child.unref(); resolve(); } });
  });
}

router.post('/onboarding/launch-official-login', requireLocalSameOrigin, async (req, res) => {
  const body = req.body || {};
  if (Object.keys(body).length > 0) {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '该接口不接受任何自定义参数' });
  }

  const active = await resolveClaudeAsync({ refresh: true }).catch(() => null);
  if (!active || !active.path) {
    return res.status(409).json({
      ok: false,
      code: 'CLI_NOT_INSTALLED',
      error: '尚未安装可用的 Claude Code CLI，请先完成步骤 1 安装',
    });
  }

  if (!validateLoginBinaryPath(active.path, process.platform)) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: '解析到的 CLI 路径包含不安全字符，无法自动启动终端登录',
    });
  }

  try {
    const proxyUrl = await detectLiveProxy().catch(() => null);
    const script = buildOfficialLoginScript(active.path, { platform: process.platform, proxyUrl });
    await spawnOfficialLoginTerminal(script, process.platform);
    return res.json({ ok: true, launched: true });
  } catch {
    return res.status(500).json({ ok: false, code: 'DISK_OR_PERMISSION_ERROR', error: '无法启动终端执行官方登录' });
  }
});

export default router;
