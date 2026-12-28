import { Router } from 'express';
import { readdir, stat, lstat, readFile, readlink, writeFile, rm, unlink } from 'fs/promises';
import { createReadStream, watch as fsWatch } from 'fs';
import { broadcast } from '../broadcast.js';
import { basename, dirname, join, resolve, relative, extname, isAbsolute, posix, win32 } from 'path';
import { homedir, platform } from 'os';
import { execFile } from 'child_process';
import { isCuaRuntimePath } from '../computer-use/cu-common.js';
import {
  checkWorkspacePath,
  isWindowsNetworkPath,
  PATH_GATE_TIMEOUT_MS,
  realpathNative,
  realpathWithinLimit,
  REALPATH_TIMED_OUT,
  shouldFollowListedLink,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import {
  hasUnsafeDotSegments,
  hasWindowsReservedOrAds,
  stripLocalWinLongPrefix,
} from '../utils/artifact-id.js';
import {
  ensureHomeRealCached,
  getCachedHomeReal,
  isProtectedArtifactPath,
  isRuntimeDirPath,
} from '../services/session-artifacts.js';
import { gitIn } from '../services/launch-gate.js';
import { isWorkspaceTrusted } from '../services/workspace-trust.js';
import { rawResponseSecurityHeaders } from '../utils/raw-response-headers.js';

const router = Router();

const HOME = homedir();
// 安全:这些文件存鉴权/provider 凭据或"启动即执行"的配置,各有专用安全端点,绝不允许
// 经通用文件写/删端点覆盖或删除 —— 否则已认证客户端(或 AI)可改写鉴权配置/把 provider
// 指向自己的中转截获 token/植入恶意 MCP,把"可写 $HOME"升级为持久化控制(安全审计)。
export const PROTECTED_WRITE_RELPATHS = new Set([
  join('.claude-gui', 'network.json'),        // 鉴权(passwordHash/tokenSecret)
  join('.claude-gui', 'custom-providers.json'), // 明文 provider apiKey
  // r22-②:生图 provider 同样明文存 apiKey(image.js 以 0600 落盘),此前漏在名单外 ——
  // 任何已认证客户端(公开版默认监听 0.0.0.0,含手机端)GET /files/read 就能拿到明文密钥,
  // 写端点还能把 baseURL 改到攻击者服务器,下次出图带着密钥打过去。
  join('.claude-gui', 'image-providers.json'), // 明文生图 apiKey
  join('.claude-gui', 'gemini-thought-sigs.json'), // r328b: 原生 Gemini 签名持久化索引
  join('.claude-gui', 'gemini-active.json'),       // r328b: 原生 Gemini 激活标记
  join('.claude-gui', 'openai-active.json'),       // r328b: OpenAI 激活路由状态
  join('.claude-gui', 'anthropic-active.json'),    // r328b: Anthropic 激活路由状态
  join('.claude-gui', 'active-provider.json'),     // r328b: 当前激活 Provider 状态
  join('.claude', 'settings.json'),           // provider env/token
  join('.claude', 'settings.local.json'),
  join('.claude', '.credentials.json'),       // 官方 OAuth token
  '.claude.json',                             // mcpServers(启动即连,可植恶意 MCP)
]);
const PROTECTED_WRITE_RELPATHS_LOWER = new Set(
  [...PROTECTED_WRITE_RELPATHS].map((p) => p.replace(/\\/g, '/').toLowerCase()),
);
const PROTECTED_HOME_DIR_PREFIXES = ['.ssh', '.gnupg', '.aws', '.claude-gui/cu-runtime'];
const NTFS_ADS_RE = /::\$[A-Za-z0-9_]+|:\$DATA\b/i;

function normalizeProtectedRelForMatch(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/g, '')
    .split('/')
    .map((seg) => (seg === '.' || seg === '..' ? seg : seg.replace(/[. ]+$/g, '')))
    .join('/')
    .toLowerCase();
}

function matchProtectedHomeRel(rel, { includeAncestors = false } = {}) {
  if (typeof rel !== 'string') return false;
  if (rel === '') return includeAncestors;
  const normRel = normalizeProtectedRelForMatch(rel);
  if (!normRel || normRel === '.') return includeAncestors;
  if (normRel.startsWith('/')) return false;
  const segs = normRel.split('/');
  if (segs.every((s) => s === '..')) return includeAncestors;
  if (segs.includes('..')) return false;
  if (PROTECTED_WRITE_RELPATHS_LOWER.has(normRel)) return true;
  for (const dir of PROTECTED_HOME_DIR_PREFIXES) {
    if (normRel === dir || normRel.startsWith(`${dir}/`)) return true;
  }
  if (includeAncestors) {
    const prefix = `${normRel}/`;
    for (const prot of PROTECTED_WRITE_RELPATHS_LOWER) {
      if (prot.startsWith(prefix)) return true;
    }
    for (const dir of PROTECTED_HOME_DIR_PREFIXES) {
      if (dir.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function precheckProtectedLexical(rawPath, { includeAncestors = false, home = HOME, isWin = platform() === 'win32' } = {}) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const stripped = stripLocalWinLongPrefix(rawPath);
  if (stripped.isUnsafeNetworkOrDevice || isWindowsNetworkPath(stripped.path, isWin ? 'win32' : 'posix')) {
    return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '不支持访问网络共享或设备路径' };
  }
  // 仅在 Windows 检查保留设备名与冒号 ADS；非 Windows 只拦明确 NTFS ADS，不误拦 POSIX 合法冒号或名为 con 的文件。
  if (isWin ? hasWindowsReservedOrAds(rawPath) : NTFS_ADS_RE.test(rawPath)) {
    return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '路径命中系统保留设备名或非法数据流' };
  }
  const pathMod = isWin ? win32 : posix;
  const basePath = isWin ? stripWin32LongPrefix(stripped.path) : stripped.path;
  if (isRuntimeDirPath(basePath, { includeAncestors, isWin })) {
    return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '该文件受安全策略保护,不提供通用文件访问' };
  }
  const homeLex = pathMod.resolve(isWin ? stripWin32LongPrefix(home) : home);
  const homeRoots = [homeLex];
  const cachedHomeReal = getCachedHomeReal(home);
  if (cachedHomeReal) {
    const homeRealNorm = pathMod.resolve(isWin ? stripWin32LongPrefix(cachedHomeReal) : cachedHomeReal);
    const sameRoot = isWin ? homeRealNorm.toLowerCase() === homeLex.toLowerCase() : homeRealNorm === homeLex;
    if (!sameRoot) homeRoots.push(homeRealNorm);
  }
  const candLex = pathMod.resolve(basePath);
  for (const root of homeRoots) {
    const lexRel = pathMod.relative(root, candLex);
    if (!pathMod.isAbsolute(lexRel) && matchProtectedHomeRel(lexRel, { includeAncestors })) {
      return { status: 403, code: 'FILE_READ_FORBIDDEN', error: '该文件受安全策略保护,不提供通用文件访问' };
    }
  }
  return null;
}

async function resolveBestEffortRealpath(targetPath, { realpathFn = realpathNative, timeoutMs = PATH_GATE_TIMEOUT_MS, isWin = platform() === 'win32' } = {}) {
  const pathMod = isWin ? win32 : posix;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const rawNorm = isWin ? stripWin32LongPrefix(String(targetPath || '')) : String(targetPath || '');
  let cur = pathMod.resolve(rawNorm);
  const tail = [];
  for (;;) {
    const rem = deadline - Date.now();
    if (rem <= 0) return REALPATH_TIMED_OUT;
    const res = await realpathWithinLimit(realpathFn, cur, rem);
    if (res === REALPATH_TIMED_OUT) return REALPATH_TIMED_OUT;
    if (typeof res === 'string' && res) {
      const realBase = isWin ? stripWin32LongPrefix(res) : res;
      return tail.length ? pathMod.join(realBase, ...tail.reverse()) : realBase;
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) return rawNorm;
    tail.push(cur.slice(parent.length).replace(/^[/\\]+/, ''));
    cur = parent;
  }
}

export async function isProtectedHomePath(
  rawOrRealPath,
  resolvedPath = null,
  {
    includeAncestors = false,
    home = HOME,
    realpathFn = realpathNative,
    timeoutMs = PATH_GATE_TIMEOUT_MS,
    isWin = platform() === 'win32',
  } = {},
) {
  const pathMod = isWin ? win32 : posix;
  const candidates = [];
  if (typeof rawOrRealPath === 'string' && rawOrRealPath) candidates.push(rawOrRealPath);
  if (typeof resolvedPath === 'string' && resolvedPath && resolvedPath !== rawOrRealPath) candidates.push(resolvedPath);
  if (candidates.length === 0) return false;
  const homeLex = pathMod.resolve(isWin ? stripWin32LongPrefix(home) : home);
  const homeRealRaw = await realpathWithinLimit(realpathFn, homeLex, timeoutMs);
  if (homeRealRaw === REALPATH_TIMED_OUT) return true;
  const homeRoots = [homeLex];
  if (typeof homeRealRaw === 'string' && homeRealRaw) {
    const homeReal = pathMod.resolve(isWin ? stripWin32LongPrefix(homeRealRaw) : homeRealRaw);
    const sameRoot = isWin ? homeReal.toLowerCase() === homeLex.toLowerCase() : homeReal === homeLex;
    if (!sameRoot) homeRoots.push(homeReal);
  }
  for (const cand of candidates) {
    const stripped = stripLocalWinLongPrefix(cand);
    if (stripped.isUnsafeNetworkOrDevice || isWindowsNetworkPath(stripped.path, isWin ? 'win32' : 'posix')) return true;
    const candBase = isWin ? stripWin32LongPrefix(stripped.path) : stripped.path;
    const candLex = pathMod.resolve(candBase);
    if (isRuntimeDirPath(candLex, { includeAncestors, isWin })) return true;
    const candReal = await resolveBestEffortRealpath(candBase, { realpathFn, timeoutMs, isWin });
    if (candReal === REALPATH_TIMED_OUT) return true;
    if (typeof candReal === 'string' && candReal && isRuntimeDirPath(candReal, { includeAncestors, isWin })) return true;
    for (const root of homeRoots) {
      for (const p of [candLex, candReal]) {
        if (typeof p !== 'string' || !p) continue;
        const rel = pathMod.relative(root, p);
        if (!pathMod.isAbsolute(rel) && matchProtectedHomeRel(rel, { includeAncestors })) {
          return true;
        }
      }
    }
  }
  return false;
}
const MAX_PREVIEW_BYTES = 256 * 1024; // 256KB cap for the read endpoint

// raw 字节入口的并发/时长边界(合同:最多 4 个并行 raw 读,超出 429 FILE_READ_BUSY;
// 15 秒无读/写进展中止)。activeRawReads 只记在飞行中的流,响应结束/客户端取消即释放。
const MAX_PARALLEL_RAW_READS = 4;
const RAW_READ_IDLE_MS = 15_000;
const activeRawReads = new Set();

// files/read 的 JSON 失败统一 {ok:false,code,error}(stable code,error 不含凭证/路径细节之外的信息)。
function fileReadErrorCode(status) {
  if (status === 400) return 'FILE_READ_INVALID_PATH';
  if (status === 403) return 'FILE_READ_FORBIDDEN';
  if (status === 404) return 'FILE_READ_NOT_FOUND';
  if (status === 504) return 'FILE_READ_TIMEOUT';
  return 'FILE_READ_FAILED';
}

// Extension → MIME for the raw byte endpoint (image/video/audio/pdf preview).
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v',
  ogg: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
  pdf: 'application/pdf',
};

// Skip patterns — directories/files that explode the tree or just add noise.
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv', '.idea', '.vscode']);
const SKIP_EXACT = new Set(['.DS_Store']);

// R08 修复(抽查第 1 条):上传附件落在 os.tmpdir()/cgui-attachments(与 upload.js/
// screenshot.js 同一个目录),而它在 $HOME 之外 —— 上传的大图 preview 被 96KiB 预算裁空后
// 只能回退到 raw 原图入口,于是真实拖进来的图刷新后永久「图片不可用」(只剩 name/path)。
// 这里只放行【这一个本服务自己写的目录】,不是整个 tmpdir;/tmp/cgui-r08-outside-* 之类
// 仍然 403。匹配用 realpath 后的 real(见下),目录里预埋的 symlink 指向外面照样被拒。
// r193:判定挪到 utils/safe-path.js 的 isInsideUploadDir:先和上传目录原写法比,不中再和它的
// 真实路径比(macOS /var → /private/var、Windows 短名),按 path.relative 比较。发送时读图
// (utils/image-attach-inline.js)另有一套先按字面判断的流程,不调用这个函数。

/**
 * Resolve+validate a user-provided path. Must be ABSOLUTE and resolve
 * (after realpath) under HOME(或本服务的上传目录 / 已知 claude 工作区)
 * — anything else is rejected. Returns the realpath on success, throws on rejection.
 */
export async function safePath(p) {
  // r243:判定交给路径门禁(按真实路径放行:家目录、上传目录、已登记工作区,含以链接为根的工作区;Windows 网络形态
  // 在任何文件系统调用之前拒绝;取真实路径限时 5 秒、按卷熔断)。原 400 / 404 / 403 文案不变,新增网络形态 403、
  // 无法解析 400、超时 504;文案都是固定常量,不回显路径。
  const g = await checkWorkspacePath(p, { mustExist: true, allowUploadDir: true });
  if (!g.ok) {
    const err = new Error(g.code === 'INVALID' ? 'absolute path required' : g.message);
    err.status = g.status;
    throw err;
  }
  // r250:电脑操控运行目录整棵子树一律拒绝(见 isCuaRuntimePath 注释)。
  if (isCuaRuntimePath(g.real)) {
    const err = new Error('该路径属于电脑操控运行目录,不提供访问');
    err.status = 403;
    throw err;
  }
  return g.real;
}

/**
 * GET /api/files/search?cwd=<absolute-dir>&q=<query>
 * @ 引用选择器的文件搜索:返回 cwd 下匹配 q 的文件相对路径(最多 50 条)。
 * 有 git 时用 `git ls-files`(快且天然尊重 .gitignore);否则递归 readdir(限深/限量,
 * 应用 SKIP_DIRS)。全量清单按 cwd 缓存 15s,免得每敲一个字符扫一遍盘。
 */
const _fileSearchCache = new Map(); // cwd -> { at, list }
async function listProjectFiles(cwd) {
  const c = _fileSearchCache.get(cwd);
  if (c && Date.now() - c.at < 15_000) return c.list;
  let list = null;
  // r249a:未信任的工作区不跑 git ls-files(会执行仓库配置里的 fsmonitor),直接走目录遍历。
  if (await isWorkspaceTrusted(cwd)) {
    try {
      const { stdout } = await gitIn(cwd, ['ls-files', '--cached', '--others', '--exclude-standard'], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
      list = String(stdout).split('\n').map((s) => s.trim()).filter(Boolean);
    } catch { /* 非 git 项目走递归 */ }
  }
  if (!list) {
    list = [];
    const walk = async (dir, rel, depth) => {
      if (depth > 6 || list.length >= 5000) return;
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (list.length >= 5000) return;
        if (SKIP_EXACT.has(e.name) || (e.isDirectory() && (SKIP_DIRS.has(e.name) || e.name.startsWith('.')))) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(join(dir, e.name), r, depth + 1);
        else list.push(r);
      }
    };
    await walk(cwd, '', 0);
  }
  _fileSearchCache.set(cwd, { at: Date.now(), list });
  return list;
}
router.get('/files/search', async (req, res) => {
  try {
    const cwd = await safePath(req.query.cwd);
    const q = String(req.query.q || '').toLowerCase();
    const all = await listProjectFiles(cwd);
    const hits = (q ? all.filter((p) => p.toLowerCase().includes(q)) : all).slice(0, 50);
    res.json({ files: hits });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/files/list?path=<absolute-dir>
 * Returns immediate-children entries with stat info. Directories first,
 * then files alphabetically. Skip-list applied.
 */
router.get('/files/list', async (req, res) => {
  try {
    const real = await safePath(req.query.path);
    const st = await stat(real);
    if (!st.isDirectory()) return res.status(400).json({ error: 'not a directory' });

    // all=1 → 显示隐藏文件(所有 . 开头项 + node_modules/dist 等 SKIP_DIRS 也列出);.DS_Store 纯噪音永远跳。
    const showAll = req.query.all === '1';
    const raw = await readdir(real, { withFileTypes: true });
    const entries = [];
    for (const e of raw) {
      if (SKIP_EXACT.has(e.name)) continue;
      if (!showAll && (e.name.startsWith('.') || (e.isDirectory() && SKIP_DIRS.has(e.name)))) continue;
      const full = join(real, e.name);
      let s;
      try {
        // r243:子项是链接时,Windows 上目标是网络共享形态就不跟随(stat 会连到路径里的主机),按链接项返回;
        // 其余照旧 stat 取类型与大小(只取元数据,打开该子项仍过门禁)。
        // readlink 失败时(Windows 上 readdir 把所有重解析点都报成链接,OneDrive 按需文件、去重文件等读不出目标)同样不跟随、
        // 不丢弃,按 lstat 结果返回链接项(r243 审计后定案第 3 条)。isDir 取 lstat 的 isDirectory():真链接的 lstat 报链接、为 false;
        // 读不出目标的重解析点(OneDrive 只在云端的文件夹等)lstat 照实报目录,界面上能点进去(复审后定案第 3 条)。
        if (e.isSymbolicLink()) {
          const target = await readlink(full).catch(() => null);
          if (target === null || !shouldFollowListedLink(target, platform())) {
            const ls = await lstat(full);
            entries.push({ name: e.name, path: full, isDir: ls.isDirectory(), isLink: true, size: ls.size, mtimeMs: ls.mtimeMs });
            continue;
          }
        }
        s = await stat(full);
      } catch { continue; }
      entries.push({
        name: e.name,
        path: full,
        isDir: s.isDirectory(),
        size: s.size,
        mtimeMs: s.mtimeMs,
      });
    }
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    res.json({ path: real, entries });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/files/read?path=<absolute-file>
 * Returns up to 256KB of the file as utf-8, plus stat metadata. Binary
 * detection (NUL byte in first 4KB) → returns { binary: true } without body.
 */
router.get('/files/read', async (req, res) => {
  try {
    await ensureHomeRealCached();
    const lexBlocked = precheckProtectedLexical(req.query.path);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ ok: false, code: lexBlocked.code, error: lexBlocked.error });
    }
    const real = await safePath(req.query.path);
    // 凭据/鉴权配置不经通用读端点吐明文:write/delete 早有 PROTECTED_WRITE_RELPATHS 拦,read
    // 之前没有 → authed 客户端/文件树预览能读出 .credentials.json(OAuth token)、network.json
    // (passwordHash)、custom-providers.json(明文 apiKey)。这些各有专用端点,通用读一律 403。
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real)) || await isProtectedHomePath(req.query.path, real)) {
      return res.status(403).json({ ok: false, code: 'FILE_READ_FORBIDDEN', error: '该文件含敏感凭据,不提供预览' });
    }
    const st = await stat(real);
    if (st.isDirectory()) return res.status(400).json({ ok: false, code: 'FILE_READ_INVALID_PATH', error: 'not a file' });

    // raw=1 → stream the actual bytes (images/video/audio/pdf preview), not JSON.
    // 合同(INTERFACE「Markdown、附件和通知」)：流式传输、不整文件读入内存；最多 4 个并行
    // raw 读，超出 429 FILE_READ_BUSY；15 秒无进展中止(响应头已发则断连)。
    if (req.query.raw === '1') {
      if (activeRawReads.size >= MAX_PARALLEL_RAW_READS) {
        return res.status(429).json({ ok: false, code: 'FILE_READ_BUSY', error: '并发图片读取已达上限，请稍后重试' });
      }
      const e = extname(real).slice(1).toLowerCase();
      const stream = createReadStream(real);
      const ticket = Symbol('raw-read');
      activeRawReads.add(ticket);
      let idleTimer = null;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(idleTimer);
        activeRawReads.delete(ticket);
      };
      const onIdle = () => {
        // 头还没发出去 → 明确的 504；已经发了 → 断连(客户端据截断的响应判加载失败)。
        if (res.headersSent) res.destroy();
        else res.status(504).json({ ok: false, code: 'FILE_READ_TIMEOUT', error: '读取超时' });
        stream.destroy();
        release();
      };
      idleTimer = setTimeout(onIdle, RAW_READ_IDLE_MS);
      // 客户端取消/断开立即释放流与配额(否则 4 个上限会被僵尸读占满)。
      res.on('close', () => { stream.destroy(); release(); });
      stream.on('data', () => { if (idleTimer) idleTimer.refresh(); });
      // 读打开成功才发响应头：打不开时还能回 500 JSON，而不是 200 空壳。
      stream.on('open', () => {
        if (res.headersSent || res.writableEnded) return;
        const contentType = MIME[e] || 'application/octet-stream';
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', st.size);
        res.setHeader('Cache-Control', 'no-cache');
        // r156:nosniff 全部类型;CSP sandbox 除 PDF 外全部类型(判据见 raw-response-headers.js)。
        for (const [name, value] of Object.entries(rawResponseSecurityHeaders(contentType))) {
          res.setHeader(name, value);
        }
      });
      // Content-Length/200 一旦 flush 就不能改回 500：销毁连接，让客户端看到截断的
      // body + 中止的连接，而不是"静默不完整的 200"。
      stream.on('error', () => {
        if (res.headersSent) res.destroy();
        else res.status(500).json({ ok: false, code: 'FILE_READ_FAILED', error: '读取失败' });
        release();
      });
      stream.on('end', release);
      return stream.pipe(res);
    }

    if (st.size === 0) {
      return res.json({ path: real, size: 0, content: '', truncated: false, binary: false });
    }

    // Read first MAX_PREVIEW_BYTES; sniff for binary by NUL byte.
    const buf = Buffer.alloc(Math.min(st.size, MAX_PREVIEW_BYTES));
    const fd = await (await import('node:fs/promises')).open(real, 'r');
    let bytesRead = 0;
    try {
      const r = await fd.read(buf, 0, buf.length, 0);
      bytesRead = r.bytesRead;
    } finally {
      await fd.close();
    }
    const head = buf.subarray(0, Math.min(bytesRead, 4096));
    const isBinary = head.includes(0);
    if (isBinary) {
      return res.json({ path: real, size: st.size, binary: true, truncated: bytesRead < st.size });
    }
    const content = buf.subarray(0, bytesRead).toString('utf-8');
    res.json({
      path: real,
      size: st.size,
      content,
      truncated: bytesRead < st.size,
      binary: false,
    });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ ok: false, code: fileReadErrorCode(status), error: err.message });
  }
});

/**
 * POST /api/files/open  { path }
 * Open a file/dir with the OS default application (Finder/Explorer's
 * double-click behaviour). On macOS/Linux the path is a plain argv element to
 * `open`/`xdg-open` (no shell). On Windows `cmd /c start` IS parsed by cmd.exe,
 * so a HOME-internal filename containing cmd metachars (& | < > ^ ") could
 * inject — reject those before launching.
 */
router.post('/files/open', async (req, res) => {
  try {
    await ensureHomeRealCached();
    const lexBlocked = precheckProtectedLexical(req.body?.path);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(req.body?.path);
    if (await isProtectedHomePath(req.body?.path, real)) {
      return res.status(403).json({ error: '该文件受保护,不可经通用文件打开接口访问' });
    }
    const os = platform();
    let cmd, args;
    // `--` 分隔符:文件名以 `-` 开头(如 -foo.txt)时 open/xdg-open 会把它当选项解析,加 -- 强制当路径。
    if (os === 'darwin') { cmd = 'open'; args = ['--', real]; }
    else if (os === 'win32') {
      if (/[&|<>^"]/.test(real)) { const e = new Error('unsafe path for Windows open'); e.status = 400; throw e; }
      cmd = 'cmd'; args = ['/c', 'start', '', real];
    }
    else { cmd = 'xdg-open'; args = ['--', real]; }
    execFile(cmd, args, (err) => {
      // execFile already returned to the event loop; the response was sent
      // optimistically below. Log failures only.
      if (err) console.error('[files/open]', err.message);
    });
    res.json({ ok: true, path: real });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * POST /api/files/reveal  { path }
 * r303: 在系统文件管理器中定位已存在的落盘普通文件。
 * 校验顺序：非法字符 → 剥本地长路径 / 拒 UNC 与设备路径 → 词法前拒 `.`/`..` 段 →
 * 拒 NTFS ADS 与 Windows DOS 保留设备名 → 绝对路径 → checkWorkspacePath 门禁 →
 * !isProtectedArtifactPath → lstat 非符号链与普通文件校验 → revealInFileManager。
 * 所有失败统一返回 { ok: false, code, error }，零路径回显。
 */
const REVEAL_ILLEGAL_CTRL_RE = /[\x00-\x1f\x7f"]/;
router.post('/files/reveal', async (req, res) => {
  const rawPath = req.body?.path;
  if (typeof rawPath !== 'string' || !rawPath || REVEAL_ILLEGAL_CTRL_RE.test(rawPath)) {
    return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '目标路径无效或包含非法字符' });
  }
  const stripped = stripLocalWinLongPrefix(rawPath);
  if (stripped.isUnsafeNetworkOrDevice) {
    return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '不支持定位网络共享或设备路径' });
  }
  // 词法归一化之前拦截 `.` / `..` 路径段（放行普通文件名点号如 spec.md、v1..v2.md）
  if (hasUnsafeDotSegments(stripped.path)) {
    return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '路径不允许包含相对路径段' });
  }
  // 拦截 NTFS ADS（非盘符冒号）与 Windows DOS 保留设备名（含多扩展名变体）
  if (hasWindowsReservedOrAds(stripped.path)) {
    return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '路径命中系统保留设备名或非法数据流' });
  }
  if (!isAbsolute(stripped.path)) {
    return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '必须提供绝对文件路径' });
  }
  // 冷启预热 $HOME / RUNTIME_DIR 真实路径缓存（异步限时），避免自定义软链 $HOME 首调漏预检
  await ensureHomeRealCached();
  // 先于磁盘存在性探测拦截受保护凭据路径，消除 403/404 存在性侧信道
  if (isProtectedArtifactPath(stripped.path, null)) {
    return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '该路径受安全策略保护，禁止定位' });
  }

  try {
    const gate = await checkWorkspacePath(stripped.path, {
      mustExist: true,
      requireCanonical: true,
      allowUploadDir: false,
    });
    if (!gate.ok) {
      if (gate.code === 'NOT_FOUND') {
        return res.status(404).json({ ok: false, code: 'FILE_REVEAL_NOT_FOUND', error: '目标文件不存在' });
      }
      if (gate.code === 'TIMEOUT') {
        return res.status(504).json({ ok: false, code: 'FILE_REVEAL_TIMEOUT', error: gate.message });
      }
      if (gate.status === 403) {
        return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: gate.message });
      }
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: gate.message });
    }

    if (isProtectedArtifactPath(stripped.path, gate.real)) {
      return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '该路径受安全策略保护，禁止定位' });
    }

    // lstat 校验目标自身不是符号链且为普通文件（拒绝目录、FIFO、设备文件、套接字）
    let lexSt;
    try {
      lexSt = await lstat(gate.lexical);
    } catch (e) {
      if (e?.code === 'ENOENT') {
        return res.status(404).json({ ok: false, code: 'FILE_REVEAL_NOT_FOUND', error: '目标文件不存在' });
      }
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_INVALID_PATH', error: '无法检查目标文件状态' });
    }
    if (lexSt.isSymbolicLink()) {
      return res.status(403).json({ ok: false, code: 'FILE_REVEAL_FORBIDDEN', error: '禁止直接定位符号链接目标' });
    }
    if (!lexSt.isFile()) {
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_NOT_REGULAR_FILE', error: '仅支持定位普通文件' });
    }

    let realSt;
    try {
      realSt = await lstat(gate.real);
    } catch {
      return res.status(404).json({ ok: false, code: 'FILE_REVEAL_NOT_FOUND', error: '目标文件不存在' });
    }
    if (!realSt.isFile()) {
      return res.status(400).json({ ok: false, code: 'FILE_REVEAL_NOT_REGULAR_FILE', error: '仅支持定位普通文件' });
    }

    await revealInFileManager(gate.real);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[files/reveal] failed:', err?.code || err?.name || 'Error');
    return res.status(500).json({ ok: false, code: 'FILE_REVEAL_FAILED', error: '在文件管理器中定位文件失败' });
  }
});

/**
 * PUT /api/files/write  { path, content }
 * Overwrite an EXISTING text file under $HOME. safePath() requires the path to
 * already resolve (realpath), so this never creates new files or follows a
 * symlink outside $HOME. Size-capped to match the read endpoint's intent.
 */
const MAX_WRITE_BYTES = 5 * 1024 * 1024; // 5MB
router.put('/files/write', async (req, res) => {
  try {
    const { path: p, content } = req.body || {};
    if (typeof content !== 'string') {
      return res.status(400).json({ error: 'content (string) required' });
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_WRITE_BYTES) {
      return res.status(413).json({ error: 'file too large to save (>5MB)' });
    }
    await ensureHomeRealCached();
    const lexBlocked = precheckProtectedLexical(p);
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(p);
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real)) || await isProtectedHomePath(p, real)) {
      return res.status(403).json({ error: '该文件受保护,请通过对应的设置界面修改(不可经通用文件写覆盖)' });
    }
    const st = await stat(real);
    if (st.isDirectory()) return res.status(400).json({ error: 'not a file' });
    await writeFile(real, content, 'utf-8');
    const after = await stat(real);
    res.json({ ok: true, path: real, size: after.size });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * POST /api/files/delete  { path }
 * Delete a file or directory (recursive). safePath() enforces $HOME / known-
 * workspace containment and requires the path to exist. Protected config
 * files (auth/provider) are refused, same as the write endpoint. The 10s
 * undo window lives in the CLIENT (delayed submit) — by the time this
 * endpoint is hit the deletion is final.
 */
router.post('/files/delete', async (req, res) => {
  try {
    // 服务端二次确认:删除不可逆,必须显式 confirm:true(前端删除流程带上)。防裸请求/误触发
    // 单发即删(P0 rebind 已由 Host 白名单堵,这是纵深防御)。
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: '删除需带 confirm:true 确认' });
    }
    await ensureHomeRealCached();
    const lexBlocked = precheckProtectedLexical(req.body?.path, { includeAncestors: true });
    if (lexBlocked) {
      return res.status(lexBlocked.status).json({ error: lexBlocked.error });
    }
    const real = await safePath(req.body?.path);
    // 最后一段是符号链接:只删链接本身(unlink),绝不 rm -rf 其指向的目标目录 —— 即便
    // 目标在工作区内,用户点"删除"意图是删这个链接,不是清空它指向的真实目录。safePath 已
    // 挡住"链接指向工作区外"(逃逸防护),这里再保证指向工作区内的链接也只删链接。
    const orig = resolve(req.body?.path || '');
    const lst = await lstat(orig).catch(() => null);
    if (lst?.isSymbolicLink()) {
      if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, orig)) || await isProtectedHomePath(orig, real, { includeAncestors: true })) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      // 防双层软链绕过（如 ~/alias -> ~/.claude 后删除 ~/alias/settings.json 软链自身）
      const parentReal = await realpathWithinLimit(realpathNative, dirname(orig), PATH_GATE_TIMEOUT_MS);
      if (parentReal === REALPATH_TIMED_OUT || typeof parentReal !== 'string' || !parentReal) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      const origViaParentReal = join(stripWin32LongPrefix(parentReal), basename(orig));
      if (await isProtectedHomePath(origViaParentReal, real, { includeAncestors: true })) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      await unlink(orig);
      return res.json({ ok: true, path: orig });
    }
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real)) || await isProtectedHomePath(req.body?.path, real, { includeAncestors: true })) {
      return res.status(403).json({ error: '该文件受保护,不可删除' });
    }
    // 拒绝删除 HOME 本身/已知工作区根:误触根节点的兜底(树 UI 不给根出删除项,双保险)。
    // Windows 大小写不敏感文件系统 + CLI cwd 常以小写盘符记录(d:\proj)→ real(realpath
    // 已规范盘符/大小写)与 resolve(客户端原串)直接 === 可不匹配,第二道保险悄悄失效;
    // 故 win32 下剥除 \\?\ 前缀后不分大小写比较，并叠加展开后的 homeReal 形成双保险。
    const normCmp = (v) => (process.platform === 'win32' ? stripWin32LongPrefix(v).toLowerCase() : v);
    const sameFsPath = (a, b) => normCmp(a) === normCmp(b);
    const homeRealRaw = await realpathWithinLimit(realpathNative, HOME, PATH_GATE_TIMEOUT_MS);
    if (homeRealRaw === REALPATH_TIMED_OUT) {
      return res.status(403).json({ error: '该目录受保护,不可删除' });
    }
    const homeReal = typeof homeRealRaw === 'string' && homeRealRaw ? stripWin32LongPrefix(homeRealRaw) : null;
    // rootPath 缺失时 resolve('')=server cwd,拿它比较等于没比(P3):只在客户端确实传了 rootPath 时比。
    const rootReal = req.body?.rootPath ? resolve(req.body.rootPath) : null;
    // HOME 永远不许删;项目根目录默认拒绝,仅当前端根删除流程显式带 allowRoot:true
    // (走过"删除项目文件夹"危险确认框)才放行 —— 误触根节点的兜底保留,授权删除放开。
    if (sameFsPath(real, HOME) || (homeReal && sameFsPath(real, homeReal)) || (rootReal && sameFsPath(real, rootReal) && req.body?.allowRoot !== true)) {
      return res.status(400).json({ error: '不允许删除根目录' });
    }
    // maxRetries:Windows 上文件被占用(刚"用默认 App 打开"又删)EBUSY/EPERM 概率高,直接报错。
    await rm(real, { recursive: true, force: false, maxRetries: 3, retryDelay: 100 });
    res.json({ ok: true, path: real });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── 项目目录实时监听 ─────────────────────────────────────────────
// 文件浏览器打开时 POST 项目根,起一个递归 fs.watch(mac FSEvents / Windows
// ReadDirectoryChangesW,均为原生递归,开销小),事件按根聚合去抖 500ms 后走
// 全局 WS 广播 { type: 'project-file-change', root, paths },前端只刷已展开
// 目录。全局 ~/.claude watcher(file-watcher.js)不覆盖项目工作目录,故必须在
// 这里单独监听。
// ponytail: 无 unwatch 端点,watcher 常驻靠 LRU 上限(5 个根)回收;若用户并行
// 开超过 5 个项目的文件树,最久未 watch 的根停止实时刷新(手动刷新仍可用)。
const PROJECT_WATCHERS = new Map(); // root -> { watcher, pending:Set, timer, lastUsed }
const MAX_PROJECT_WATCHERS = 5;
const WATCH_FLUSH_MS = 500;
const WATCH_MAX_PATHS = 200; // 单次 flush 上限(npm install 等风暴场景丢弃多余路径)

function flushProjectEvents(root) {
  const w = PROJECT_WATCHERS.get(root);
  if (!w || !w.pending.size) return;
  const paths = [...w.pending];
  w.pending.clear();
  broadcast({ type: 'project-file-change', root, paths });
}

router.post('/files/watch', async (req, res) => {
  try {
    const real = await safePath(req.body?.path);
    const st = await stat(real);
    if (!st.isDirectory()) return res.status(400).json({ error: 'not a directory' });
    const existing = PROJECT_WATCHERS.get(real);
    if (existing) { existing.lastUsed = Date.now(); return res.json({ ok: true, root: real }); }
    // LRU 淘汰最久未用的根
    if (PROJECT_WATCHERS.size >= MAX_PROJECT_WATCHERS) {
      let oldest = null;
      for (const [k, v] of PROJECT_WATCHERS) if (!oldest || v.lastUsed < PROJECT_WATCHERS.get(oldest).lastUsed) oldest = k;
      if (oldest) {
        const o = PROJECT_WATCHERS.get(oldest);
        try { o.watcher.close(); } catch {}
        if (o.timer) clearTimeout(o.timer);
        PROJECT_WATCHERS.delete(oldest);
      }
    }
    let watcher;
    try {
      watcher = fsWatch(real, { recursive: true }, (_evt, name) => {
        const w = PROJECT_WATCHERS.get(real);
        if (!w) return;
        if (w.pending.size < WATCH_MAX_PATHS) w.pending.add(name ? join(real, name) : real);
        if (!w.timer) w.timer = setTimeout(() => { w.timer = null; flushProjectEvents(real); }, WATCH_FLUSH_MS);
      });
      watcher.on('error', () => { // 目录被删/权限变化:关掉并移除,前端退回手动刷新
        const w = PROJECT_WATCHERS.get(real);
        if (w) { try { w.watcher.close(); } catch {} if (w.timer) clearTimeout(w.timer); PROJECT_WATCHERS.delete(real); }
      });
    } catch (e) {
      // Linux 不支持 recursive fs.watch 等:实时刷新降级为不可用,不报错砸面板
      return res.json({ ok: false, reason: e.message });
    }
    PROJECT_WATCHERS.set(real, { watcher, pending: new Set(), timer: null, lastUsed: Date.now() });
    res.json({ ok: true, root: real });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
