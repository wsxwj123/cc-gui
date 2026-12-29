// r321 / r333 / r349: 诊断路由（local、doctor、脱敏诊断包 bundle、关于元数据 about 及请求追踪日志）。
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import {
  runLocalDiagnostics,
  runClaudeDoctor,
  maskHomePath,
  resolveEffectiveConfigDir,
} from '../services/diagnostics.js';
import { isPlainObject } from '../utils/permission-rule-validate.js';
import {
  requestTraceStore,
  MAX_TRACE_ENTRIES,
  VALID_PROTOCOLS,
  VALID_STATUSES,
} from '../utils/request-trace.js';
import {
  buildDiagnosticBundlePayload,
  serializeDiagnosticBundle,
  maskShortSecret,
  MAX_BUNDLE_TRACES,
} from '../utils/diagnostic-bundle.js';
import { getLocalToolchainDiagnostics } from '../utils/bundled-tools.js';
import { resolveClaude } from '../utils/claude-resolver.js';
import {
  resolveUpstreamHeadersTimeoutMs,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
} from '../utils/upstream-errors.js';
import {
  getProxyPort as getOpenAIProxyPort,
  resolveConfiguredOpenAIProxyPort,
} from '../services/openai-proxy.js';
import {
  getAnthropicProxyPort,
  resolveConfiguredAnthropicProxyPort,
} from '../services/anthropic-proxy.js';
import {
  getGeminiProxyPort,
  resolveConfiguredGeminiProxyPort,
} from '../services/gemini-proxy.js';
import {
  readCustomProviders,
  readActiveProviderId,
  resolveSettingsPath,
} from './settings.js';
import { isTunnelRestrictedRead, hasAnyQueryParam } from '../services/local-only-gate.js';
import { createMemorySwr } from '../utils/memory-swr.js';

const DIAGNOSTICS_LOCAL_SWR_TTL_MS = 15_000;
const ABOUT_SWR_TTL_MS = 15_000;

const diagnosticsLocalSwr = createMemorySwr({
  ttlMs: DIAGNOSTICS_LOCAL_SWR_TTL_MS,
  maxEntries: 32,
  failCooldownMs: DIAGNOSTICS_LOCAL_SWR_TTL_MS,
});

const aboutSwr = createMemorySwr({
  ttlMs: ABOUT_SWR_TTL_MS,
  maxEntries: 16,
  failCooldownMs: ABOUT_SWR_TTL_MS,
});

export function invalidateDiagnosticsCache() {
  diagnosticsLocalSwr.invalidate();
  aboutSwr.invalidate();
}

const __diagDir = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__diagDir, '../../package.json');

let cachedPkgMeta = null;
function readPackageVersions() {
  if (cachedPkgMeta) return cachedPkgMeta;
  try {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
    cachedPkgMeta = {
      app: String(pkg?.version || 'unknown'),
      agentSdk: String(pkg?.dependencies?.['@anthropic-ai/claude-agent-sdk'] || 'unknown'),
    };
  } catch {
    cachedPkgMeta = { app: 'unknown', agentSdk: 'unknown' };
  }
  return cachedPkgMeta;
}

// 进程内缓存最近一次 claude doctor 脱敏结果，供诊断包复用（绝不写盘、不存未脱敏原文）
let lastDoctorCache = null;

function collectLocalPaths({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const configDir = resolveEffectiveConfigDir(env, home, platform);
  const guiDataDir = pathApi.join(home, '.claude-gui');
  const settingsFile = resolveSettingsPath(env, home, platform);
  const logsDir = pathApi.join(guiDataDir, 'logs');
  return { configDir, guiDataDir, settingsFile, logsDir };
}

function collectVersionMatrix() {
  const pkg = readPackageVersions();
  let cliVersion = null;
  let cliMethod = null;
  try {
    const cli = resolveClaude();
    if (cli?.version) cliVersion = String(cli.version);
    if (cli?.method) cliMethod = String(cli.method);
  } catch {}
  return {
    app: pkg.app,
    agentSdk: pkg.agentSdk,
    node: process.version,
    cli: cliVersion,
    cliMethod,
    platform: process.platform,
    arch: process.arch,
  };
}

const router = Router();

function parseTraceFilterQuery(query) {
  const q = query && typeof query === 'object' ? query : {};
  let protocol = null;
  if (Object.hasOwn(q, 'protocol')) {
    const raw = q.protocol;
    if (typeof raw !== 'string' || !VALID_PROTOCOLS.has(raw)) {
      return { ok: false, code: 'INVALID_FILTER', error: 'protocol 参数非法，仅支持 openai、anthropic 或 gemini' };
    }
    protocol = raw;
  }

  let status = null;
  if (Object.hasOwn(q, 'status')) {
    const raw = q.status;
    if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
      return { ok: false, code: 'INVALID_FILTER', error: 'status 参数非法，仅支持 ok、error 或 aborted' };
    }
    status = raw;
  }

  let limit = MAX_TRACE_ENTRIES;
  if (Object.hasOwn(q, 'limit')) {
    const raw = q.limit;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
      return { ok: false, code: 'INVALID_FILTER', error: `limit 参数非法，须为 1 至 ${MAX_TRACE_ENTRIES} 之间的整数` };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TRACE_ENTRIES) {
      return { ok: false, code: 'INVALID_FILTER', error: `limit 参数超出范围，须在 1 至 ${MAX_TRACE_ENTRIES} 之间` };
    }
    limit = parsed;
  }

  return { ok: true, filters: { protocol, status, limit } };
}

function formatLocalExportTimestamp(d = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

router.get('/diagnostics/local', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ code: 'LOCAL_ONLY', error: '公网受限模式禁止此操作' });
  }
  try {
    const hasCwd = Object.hasOwn(req.query || {}, 'cwd');
    const rawCwd = hasCwd ? req.query.cwd : undefined;
    const force = typeof req.query?.refresh === 'string' && req.query.refresh === '1';

    // 非法非字符串 cwd 直接交 runLocalDiagnostics 同步校验返 400，不进入缓存
    if (hasCwd && typeof rawCwd !== 'string') {
      const result = await runLocalDiagnostics({ cwd: rawCwd });
      if (!result.ok) {
        return res.status(result.status).json({ code: result.code, error: result.error });
      }
      return res.status(200).json(result.body);
    }

    const cacheKey = `${homedir()}\u0000${process.env.CLAUDE_CONFIG_DIR || ''}\u0000${rawCwd ?? ''}`;
    let nonOkResult = null;
    try {
      const { value } = await diagnosticsLocalSwr.get(
        cacheKey,
        async () => {
          const result = await runLocalDiagnostics({ cwd: rawCwd });
          if (!result.ok) {
            nonOkResult = result;
            const err = new Error(result.error || 'DIAGNOSTICS_NON_OK');
            err._nonOkResult = result;
            throw err;
          }
          return result.body;
        },
        { force },
      );
      return res.status(200).json(value);
    } catch (innerErr) {
      const bad = innerErr?._nonOkResult || nonOkResult;
      if (bad) {
        return res.status(bad.status).json({ code: bad.code, error: bad.error });
      }
      throw innerErr;
    }
  } catch (err) {
    console.warn('[diagnostics] local error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'DIAGNOSTICS_ERROR', error: '本地诊断执行失败' });
  }
});

router.post('/diagnostics/doctor', async (req, res) => {
  try {
    const body = req.body;
    // 无 body 时 express.json 给 {}；显式数组/null/标量一律 400 INVALID_INPUT
    if (body !== undefined && !isPlainObject(body)) {
      return res.status(400).json({ code: 'INVALID_INPUT', error: '请求体必须是 JSON 对象' });
    }
    const hasCwd = body && Object.hasOwn(body, 'cwd') && body.cwd !== undefined;
    const result = await runClaudeDoctor({ cwd: hasCwd ? body.cwd : undefined });
    if (result.status === 200 && result.body?.ok) {
      lastDoctorCache = {
        ranAt: new Date().toISOString(),
        exitCode: result.body.exitCode,
        durationMs: result.body.durationMs,
        truncated: result.body.truncated,
        summary: result.body.summary,
        connectivity: result.body.connectivity,
        invalidSettings: result.body.invalidSettings,
        ruleWarnings: result.body.ruleWarnings,
        warnings: result.body.warnings,
        rawOutput: result.body.rawOutput,
      };
    }
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.warn('[diagnostics] doctor error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'DOCTOR_ERROR', error: '运行 claude doctor 失败' });
  }
});

router.get('/diagnostics/request-traces', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const parsed = parseTraceFilterQuery(req.query);
  if (!parsed.ok) {
    return res.status(400).json({ code: parsed.code, error: parsed.error });
  }
  const result = requestTraceStore.query(parsed.filters);
  return res.status(200).json({
    ok: true,
    capacity: result.capacity,
    totalStored: result.totalStored,
    filteredCount: result.filteredCount,
    traces: result.traces,
  });
});

router.delete('/diagnostics/request-traces', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cleared = requestTraceStore.clear();
  return res.status(200).json({ ok: true, cleared });
});

router.get('/diagnostics/request-traces/export', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const parsed = parseTraceFilterQuery(req.query);
  if (!parsed.ok) {
    return res.status(400).json({ code: parsed.code, error: parsed.error });
  }
  const result = requestTraceStore.query(parsed.filters);
  const filename = `request-traces-${formatLocalExportTimestamp(new Date())}.json`;
  const payload = {
    schemaVersion: 1,
    exportedAt: Date.now(),
    redacted: true,
    capacity: result.capacity,
    count: result.traces.length,
    filters: parsed.filters,
    traces: result.traces,
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).send(JSON.stringify(payload, null, 2));
});

// r349 M2: 脱敏诊断包 .json 导出（仅限本机访问，local-only-gate 已列为绝对 LOCAL_ONLY）。
// 严格字段白名单 + 源头短密钥脱敏 + 双层脱敏 + 6 级结构化合法 JSON 裁剪（<= 256 KiB）。
router.get('/diagnostics/bundle', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const home = homedir();
    const platform = process.platform;
    const paths = collectLocalPaths({ home, env: process.env, platform });
    const versions = collectVersionMatrix();
    const toolchain = getLocalToolchainDiagnostics({ home, platform, env: process.env });
    const headersTimeoutMs = resolveUpstreamHeadersTimeoutMs(process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS)
      || DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;

    let envKeyNames = [];
    try {
      const rawSettings = await readFile(paths.settingsFile, 'utf8');
      const parsed = JSON.parse(rawSettings.replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) {
        envKeyNames = Object.keys(parsed.env);
      }
    } catch {}

    let activeProviderId = null;
    try { activeProviderId = await readActiveProviderId(); } catch {}

    const oaPort = getOpenAIProxyPort() || resolveConfiguredOpenAIProxyPort() || 8788;
    const anPort = getAnthropicProxyPort() || resolveConfiguredAnthropicProxyPort() || 8789;
    const gmPort = getGeminiProxyPort() || resolveConfiguredGeminiProxyPort() || null;

    let providerSummary = [];
    try {
      const customs = await readCustomProviders();
      providerSummary = (Array.isArray(customs) ? customs : [])
        .filter((p) => p && typeof p === 'object')
        .map((p) => {
          const rawKeys = [];
          if (typeof p.apiKey === 'string' && p.apiKey.trim()) rawKeys.push(p.apiKey.trim());
          if (Array.isArray(p.apiKeys)) {
            for (const item of p.apiKeys) {
              const raw = typeof item === 'string' ? item : item?.key;
              if (typeof raw === 'string' && raw.trim()) rawKeys.push(raw.trim());
            }
          }
          const uniqKeys = [...new Set(rawKeys)];
          const maskedKeys = uniqKeys.map((k) => maskShortSecret(k));
          const proto = p.type === 'openai' ? 'openai' : (p.type === 'gemini' ? 'gemini' : 'anthropic');
          return {
            id: p.id,
            name: p.name || 'unnamed',
            protocol: proto,
            proxyPort: proto === 'openai' ? oaPort : (proto === 'gemini' ? gmPort : anPort),
            headersTimeoutMs,
            keyPoolCount: maskedKeys.length,
            maskedKeys,
            isCurrent: activeProviderId != null && p.id === activeProviderId,
          };
        });
    } catch {}

    const proxyHealth = {
      openai: {
        port: oaPort,
        running: Boolean(getOpenAIProxyPort()),
        headersTimeoutMs,
      },
      anthropic: {
        port: anPort,
        running: Boolean(getAnthropicProxyPort()),
        headersTimeoutMs,
      },
      gemini: {
        port: gmPort,
        running: Boolean(getGeminiProxyPort()),
        headersTimeoutMs,
      },
    };

    const traceQuery = requestTraceStore.query({ limit: MAX_BUNDLE_TRACES });
    const recentTraces = Array.isArray(traceQuery?.traces) ? traceQuery.traces : [];

    const payload = buildDiagnosticBundlePayload({
      exportedAt: new Date().toISOString(),
      versions,
      paths,
      toolchain,
      providerSummary,
      envKeyNames,
      proxyHealth,
      recentTraces,
      lastDoctor: lastDoctorCache,
      home,
      platform,
    });

    const filename = `diagnostics-sanitized-${formatLocalExportTimestamp(new Date())}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(serializeDiagnosticBundle(payload));
  } catch (err) {
    console.warn('[diagnostics] bundle error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'DIAGNOSTICS_BUNDLE_ERROR', error: '生成脱敏诊断包失败' });
  }
});

// r349 M2 / r353: 「关于」页版本矩阵与 4 项本地目录元数据（15s SWR 按访问态 scope 分键，公网受限自动掩码 4 路径）。
router.get('/about', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const restricted = isTunnelRestrictedRead(req);
  if (restricted && hasAnyQueryParam(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  try {
    const home = homedir();
    const platform = process.platform;
    const scope = restricted ? 'restricted' : 'local';
    const force = !restricted && typeof req.query?.refresh === 'string' && req.query.refresh === '1';
    const cacheKey = `${scope}\u0000${home}\u0000${process.env.CLAUDE_CONFIG_DIR || ''}`;

    const { value } = await aboutSwr.get(
      cacheKey,
      () => {
        const rawPaths = collectLocalPaths({ home, env: process.env, platform });
        const paths = restricted
          ? Object.fromEntries(Object.entries(rawPaths).map(([k, v]) => [k, maskHomePath(v, home, platform)]))
          : rawPaths;
        const oaPort = getOpenAIProxyPort() || resolveConfiguredOpenAIProxyPort() || 8788;
        const anPort = getAnthropicProxyPort() || resolveConfiguredAnthropicProxyPort() || 8789;
        return {
          ok: true,
          versions: collectVersionMatrix(),
          paths,
          maskedPaths: restricted,
          proxyPorts: { openai: oaPort, anthropic: anPort },
          headersTimeoutMs: resolveUpstreamHeadersTimeoutMs(process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS)
            || DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
        };
      },
      { force },
    );
    return res.status(200).json(value);
  } catch (err) {
    console.warn('[diagnostics] about error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'ABOUT_ERROR', error: '读取关于信息失败' });
  }
});

export default router;
