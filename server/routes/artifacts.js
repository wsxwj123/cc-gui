// r303: 会话专属 Artifacts 聚合与全来源安全导出路由。
// 路由清单（全部挂载在 authMiddleware 之后）：
//   GET  /api/sessions/:sessionId/artifacts
//   GET  /api/sessions/:sessionId/artifacts/:artifactId/versions/:version
//   GET  /api/sessions/:sessionId/artifacts/:artifactId/diff
//   POST /api/artifacts/export
import { Router } from 'express';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath as realpathPromise, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { isAuthorized, isLocalReq } from '../services/auth.js';
import { isRemoteSensitiveHomePath, sendSensitiveLocalOnly } from '../services/local-only-gate.js';
import {
  ArtifactServiceError,
  ensureHomeRealCached,
  getSessionArtifactDiff,
  getSessionArtifactVersion,
  hasHighRiskHiddenDirSegment,
  isProtectedArtifactPath,
  isUnderConfigDir,
  listSessionArtifacts,
  resolveEffConfigDir,
} from '../services/session-artifacts.js';
import {
  hasUnsafeDotSegments,
  hasWindowsReservedOrAds,
  stripLocalWinLongPrefix,
} from '../utils/artifact-id.js';
import {
  isPathInside,
  PATH_GATE_TIMEOUT_MS,
  realpathOutcome,
} from '../utils/safe-path.js';

export const MAX_EXPORT_BYTES = 1024 * 1024; // 1 MiB
export const EXPORT_SAFE_EXTS = Object.freeze(new Set([
  'md', 'txt', 'html', 'svg', 'mmd', 'jsx', 'tsx', 'json', 'csv', 'css', 'yaml', 'yml',
]));

const POS_INT_RE = /^[1-9]\d*$/;
const ILLEGAL_PATH_CTRL_RE = /[\x00-\x1f\x7f"]/;
const MAX_SANITIZED_FILENAME_LEN = 120;

function parsePositiveInt(val) {
  if (typeof val !== 'string' || !POS_INT_RE.test(val)) return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function sendArtifactError(req, res, err, fallbackCode, fallbackMsg, reqSignal = null) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
    // 仅当客户端确实已断开或本请求自身 AbortController 已触发中止时静默退出；
    // 若客户端连接仍存活却收到意外 AbortError，仍返回脱敏 500 响应，绝不挂死连接。
    if (req?.aborted || reqSignal?.aborted) return;
  }
  if (err instanceof ArtifactServiceError) {
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: err.message,
    });
  }
  // r243 零路径回显原则：500 统一固定中文错误与稳定错误码，仅后台记录错误类型
  console.error(`[artifacts] ${fallbackCode}:`, err?.code || err?.name || 'Error');
  return res.status(500).json({
    ok: false,
    code: fallbackCode,
    error: fallbackMsg,
  });
}

/**
 * 纯白名单扩展名定型（按小写归一化比对）：
 * - 允许直接保留白名单后缀（保留原始大小写如 `.MD` / `.HTML`）；
 * - 无扩展名或非白名单后缀（含可执行后缀 `.sh`/`.command`/`.bat`/`.ps1`/`.js`/`.py` 等）一律强制追加 `.txt`。
 */
export function enforceExportFileName(baseName) {
  const ext = extname(baseName);
  const extLower = ext.length > 1 ? ext.slice(1).toLowerCase() : '';
  if (!extLower || !EXPORT_SAFE_EXTS.has(extLower)) {
    return `${baseName}.txt`;
  }
  return baseName;
}

/**
 * 未传 targetPath 时的建议文件名清洗：
 * 去除路径分隔符、`<>:"/\|?*`、控制字符，剥离前导 `.` 与尾空格/点号，
 * 命中 Windows 保留设备名加前缀 `artifact_`，再按小写白名单定型。
 */
export function sanitizeDefaultExportFileName(rawName) {
  let s = typeof rawName === 'string' ? rawName.trim() : '';
  // 去除路径分隔符、非法字符与控制字符
  s = s.replace(/[/\\<>:"|?*\x00-\x1f\x7f]/g, '_');
  // 剥离前导点号与首尾空白/尾点号
  s = s.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  if (!s) s = 'artifact.txt';
  if (s.length > MAX_SANITIZED_FILENAME_LEN) {
    const ext = extname(s);
    const keepExt = ext.length > 1 && ext.length <= 12 ? ext : '';
    const stemMax = Math.max(1, MAX_SANITIZED_FILENAME_LEN - keepExt.length);
    s = s.slice(0, stemMax) + keepExt;
  }
  if (hasWindowsReservedOrAds(s)) {
    s = `artifact_${s}`;
  }
  return enforceExportFileName(s);
}

export function createArtifactsRouter({
  realpathOf = realpathPromise,
  realpathTimeoutMs = PATH_GATE_TIMEOUT_MS,
  getHome = homedir,
  getConfigDir = null,
} = {}) {
  const router = Router();
  const resolveConfigDir = (home) => {
    if (typeof getConfigDir === 'function') {
      const injected = getConfigDir(home);
      if (typeof injected === 'string' && injected.trim()) return injected.trim();
    }
    return resolveEffConfigDir(home, null, getHome === homedir ? undefined : home);
  };

  // 1.1 GET /api/sessions/:sessionId/artifacts?projectHash=...
  router.get('/sessions/:sessionId/artifacts', async (req, res) => {
    const { projectHash } = req.query;
    if (typeof projectHash !== 'string' || !projectHash) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '缺少必填参数 projectHash' });
    }

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const home = getHome();
      const configDir = resolveConfigDir(home);
      const data = await listSessionArtifacts({
        sessionId: req.params.sessionId,
        projectHash,
        signal: ac.signal,
        home,
        configDir,
      });
      res.json(data);
    } catch (err) {
      sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '读取会话制品列表失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.2 GET /api/sessions/:sessionId/artifacts/:artifactId/versions/:version?projectHash=...
  router.get('/sessions/:sessionId/artifacts/:artifactId/versions/:version', async (req, res) => {
    const { projectHash } = req.query;
    if (typeof projectHash !== 'string' || !projectHash) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '缺少必填参数 projectHash' });
    }
    const version = parsePositiveInt(req.params.version);
    if (version === null) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '版本号必须为正整数' });
    }

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const home = getHome();
      const configDir = resolveConfigDir(home);
      const data = await getSessionArtifactVersion({
        sessionId: req.params.sessionId,
        projectHash,
        artifactId: req.params.artifactId,
        version,
        signal: ac.signal,
        home,
        configDir,
      });
      res.json(data);
    } catch (err) {
      sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '读取制品版本详情失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.3 GET /api/sessions/:sessionId/artifacts/:artifactId/diff?projectHash=...&from=vA&to=vB
  router.get('/sessions/:sessionId/artifacts/:artifactId/diff', async (req, res) => {
    const { projectHash, from, to } = req.query;
    if (typeof projectHash !== 'string' || !projectHash) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '缺少必填参数 projectHash' });
    }
    const fromVersion = parsePositiveInt(from);
    const toVersion = parsePositiveInt(to);
    if (fromVersion === null || toVersion === null) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: 'from 与 to 必须为正整数版本号' });
    }

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const home = getHome();
      const configDir = resolveConfigDir(home);
      const data = await getSessionArtifactDiff({
        sessionId: req.params.sessionId,
        projectHash,
        artifactId: req.params.artifactId,
        fromVersion,
        toVersion,
        signal: ac.signal,
        home,
        configDir,
      });
      res.json(data);
    } catch (err) {
      sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '计算制品版本差异失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.5 POST /api/artifacts/export { content, fileName?, targetPath? }
  // 全来源（含本机与局域网）统一强制安全闭环：
  // 1 MiB 限额 → 绝对路径与词法前 . / .. → UNC / ADS / 保留名与隐藏点文件 → 纯白名单小写定型 →
  // 高危隐藏目录禁用 → 直接父目录存在检查与限时 realpath → 局域网锁 $HOME → !isProtectedArtifactPath →
  // lstat 非符号链普通文件 → O_NOFOLLOW 写入。
  router.post('/artifacts/export', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '请求体格式无效' });
    }
    const { content, fileName, targetPath } = body;
    if (typeof content !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '缺少有效的文本内容 content' });
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_EXPORT_BYTES) {
      return res.status(413).json({ ok: false, code: 'ARTIFACT_EXPORT_TOO_LARGE', error: '导出内容超过 1 MiB 上限' });
    }
    if (targetPath !== undefined && targetPath !== null && typeof targetPath !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: 'targetPath 必须为字符串' });
    }
    if (fileName !== undefined && fileName !== null && typeof fileName !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: 'fileName 必须为字符串' });
    }

    const home = getHome();
    const configDir = resolveConfigDir(home);
    await ensureHomeRealCached(home, configDir);
    let extraConfigDirReal = null;
    if (configDir && isAbsolute(configDir)) {
      const liveCfgOutcome = await realpathOutcome(configDir, {
        timeoutMs: realpathTimeoutMs,
        realpathOf,
        stuckKind: 'gate',
      });
      if (liveCfgOutcome.timedOut) {
        return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析配置目录超时，请稍后重试' });
      }
      if (liveCfgOutcome.real) {
        extraConfigDirReal = liveCfgOutcome.real;
      } else if (
        liveCfgOutcome.error
        && liveCfgOutcome.error.code !== 'ENOENT'
        && liveCfgOutcome.error.code !== 'ENOTDIR'
      ) {
        return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '配置目录状态异常，已拒绝导出' });
      }
    }
    const hasTargetPath = typeof targetPath === 'string' && targetPath.length > 0;
    let finalTarget;
    let finalRealTarget;

    try {
      if (hasTargetPath) {
        const rawTp = targetPath.trim();
        if (!rawTp || ILLEGAL_PATH_CTRL_RE.test(rawTp)) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径包含非法字符' });
        }
        if (!isLocalReq(req) && await isRemoteSensitiveHomePath(rawTp, null, { home })) {
          return sendSensitiveLocalOnly(req, res, 'POST /api/artifacts/export (sensitive dir)');
        }
        const stripped = stripLocalWinLongPrefix(rawTp);
        if (stripped.isUnsafeNetworkOrDevice) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到网络共享或设备路径' });
        }
        // 在任何词法消解之前拦截 `.` / `..` 路径段
        if (hasUnsafeDotSegments(stripped.path)) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径不允许包含相对路径段' });
        }
        // 拦截 NTFS ADS 非盘符冒号与 Windows DOS 保留设备名
        if (hasWindowsReservedOrAds(stripped.path)) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '目标路径命中系统保留名或非法数据流' });
        }
        // 必须为绝对路径，且不能以路径分隔符结尾（指向目录）
        if (!isAbsolute(stripped.path) || /[/\\]$/.test(stripped.path)) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径必须为绝对文件路径' });
        }

        const rawParentDir = dirname(stripped.path);
        const rawBase = basename(stripped.path);
        if (!rawBase || rawBase === rawParentDir) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标文件名无效' });
        }
        // 禁止以 `.` 开头的隐藏点文件名（如 `.zshrc`、`.env`）
        if (rawBase.startsWith('.')) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出为隐藏点文件' });
        }

        const finalBase = enforceExportFileName(rawBase);
        if (hasWindowsReservedOrAds(finalBase)) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '目标文件名命中系统保留名' });
        }
        finalTarget = join(rawParentDir, finalBase);

        // 对字面路径先拦截高危隐藏目录子树、自定义配置目录与受保护凭据
        if (
          hasHighRiskHiddenDirSegment(finalTarget)
          || isUnderConfigDir(finalTarget, { home, configDir, extraConfigDirReal })
          || isProtectedArtifactPath(finalTarget, null, { home })
        ) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到受保护或高危配置目录' });
        }

        // 传入 targetPath 时，直接父目录必须已存在（不自动静默递归建目录），并限时取真实路径
        const parentOutcome = await realpathOutcome(rawParentDir, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
          stuckKind: 'gate',
        });
        if (parentOutcome.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析导出目标目录超时，请稍后重试' });
        }
        if (!parentOutcome.real) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标文件的直接父目录不存在或无法访问' });
        }
        let parentSt;
        try {
          parentSt = await stat(parentOutcome.real);
        } catch {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标文件的直接父目录不可用' });
        }
        if (!parentSt.isDirectory()) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径的父级不是目录' });
        }

        // 若原始 targetPath 尚未追加 .txt 前在磁盘上已存在且为目录/非普通文件（如传入 ~/Downloads 目录），
        // 绝不静默在其同级新建 Downloads.txt，直接拒绝。
        const rawRealTarget = join(parentOutcome.real, rawBase);
        finalRealTarget = join(parentOutcome.real, finalBase);
        if (rawRealTarget !== finalRealTarget) {
          let rawSt = null;
          try {
            rawSt = await lstat(rawRealTarget);
          } catch (e) {
            if (e?.code !== 'ENOENT') {
              return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径状态不可访问' });
            }
          }
          if (rawSt) {
            if (rawSt.isSymbolicLink()) {
              return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到符号链接目标' });
            }
            if (!rawSt.isFile()) {
              return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径已存在且不是普通文件' });
            }
          }
        }
      } else {
        // 未传 targetPath：清洗 fileName 并落盘 ~/Downloads（目录不存在则自动创建）
        const finalBase = sanitizeDefaultExportFileName(fileName);
        const downloadsDir = join(home, 'Downloads');
        await mkdir(downloadsDir, { recursive: true });
        const dirOutcome = await realpathOutcome(downloadsDir, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
          stuckKind: 'gate',
        });
        if (dirOutcome.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析下载目录超时，请稍后重试' });
        }
        if (!dirOutcome.real) {
          return res.status(500).json({ ok: false, code: 'ARTIFACT_EXPORT_FAILED', error: '无法解析下载目录' });
        }
        finalTarget = join(downloadsDir, finalBase);
        finalRealTarget = join(dirOutcome.real, finalBase);
      }

      // 局域网/公网请求统一强制锁定在 $HOME 真实路径内，并拦截四大敏感目录（403 LOCAL_ONLY）
      if (!isLocalReq(req)) {
        if (await isRemoteSensitiveHomePath(finalTarget, finalRealTarget, { home })) {
          return sendSensitiveLocalOnly(req, res, 'POST /api/artifacts/export (sensitive dir)');
        }
        const homeOutcome = await realpathOutcome(home, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
          stuckKind: 'gate',
        });
        if (homeOutcome.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析家目录超时，请稍后重试' });
        }
        const inHome = isPathInside(finalRealTarget, home)
          || (!!homeOutcome.real && isPathInside(finalRealTarget, homeOutcome.real));
        if (!inHome) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '远程请求仅允许导出到家目录内' });
        }
      }

      // 全来源对最终字面路径与真实路径同时复核高危隐藏目录子树、自定义配置目录与受保护凭据
      if (
        hasHighRiskHiddenDirSegment(finalTarget)
        || hasHighRiskHiddenDirSegment(finalRealTarget)
        || isUnderConfigDir(finalTarget, { home, configDir, extraConfigDirReal })
        || isUnderConfigDir(finalRealTarget, { home, configDir, extraConfigDirReal })
        || isProtectedArtifactPath(finalTarget, finalRealTarget, { home })
      ) {
        return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '目标路径受安全策略保护，禁止导出覆盖' });
      }

      // 目标若已存在：必须 lstat 确认为普通文件且非符号链
      let existingSt = null;
      try {
        existingSt = await lstat(finalRealTarget);
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径状态不可访问' });
        }
      }
      if (existingSt) {
        if (existingSt.isSymbolicLink()) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止覆盖符号链接目标' });
        }
        if (!existingSt.isFile()) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径已存在且不是普通文件' });
        }
      }

      // 内核级 O_NOFOLLOW 防符号链跟随写入
      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
      let fh = null;
      try {
        fh = await open(finalRealTarget, flags, 0o644);
        await fh.writeFile(content, 'utf-8');
      } catch (err) {
        if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '检测到符号链接目标，已拒绝写入' });
        }
        if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR') {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径不是可写入的普通文件' });
        }
        console.error('[artifacts/export] write failed:', err?.code || err?.name || 'Error');
        return res.status(500).json({ ok: false, code: 'ARTIFACT_EXPORT_FAILED', error: '导出写入文件失败，请稍后重试' });
      } finally {
        if (fh) await fh.close().catch(() => {});
      }

      return res.json({ ok: true, path: finalRealTarget });
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_EXPORT_FAILED', '导出制品失败，请稍后重试');
    }
  });

  return router;
}

// Body Error Handler（对齐 automationsBodyErrorHandler / xsessionBodyErrorHandler 鉴权优先模式）
const ARTIFACTS_EXPORT_URL_RE = /^\/api\/artifacts\/export(?:\?|$)/i;
const FILES_REVEAL_URL_RE = /^\/api\/files\/reveal(?:\?|$)/i;

export function artifactsBodyErrorHandler(err, req, res, next) {
  const url = req.originalUrl || '';
  const isExport = ARTIFACTS_EXPORT_URL_RE.test(url);
  const isReveal = FILES_REVEAL_URL_RE.test(url);
  const isBodyError = typeof err?.type === 'string' && err.status >= 400 && err.status < 500;
  if ((!isExport && !isReveal) || !isBodyError || res.headersSent || !isAuthorized(req)) {
    return next(err);
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({
      ok: false,
      code: isExport ? 'ARTIFACT_EXPORT_TOO_LARGE' : 'FILE_REVEAL_INVALID_PATH',
      error: isExport ? '导出内容超过上限' : '请求体过大',
    });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({
      ok: false,
      code: isExport ? 'ARTIFACT_EXPORT_INVALID_PARAM' : 'FILE_REVEAL_INVALID_PATH',
      error: '请求 JSON 格式错误',
    });
  }
  return next(err);
}

export default createArtifactsRouter();
