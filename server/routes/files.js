import { Router } from 'express';
import { readdir, stat, lstat, readFile, readlink, writeFile, rm, unlink } from 'fs/promises';
import { createReadStream, realpathSync, statSync, watch as fsWatch } from 'fs';
import { broadcast } from '../broadcast.js';
import { dirname, join, resolve, relative, extname, isAbsolute, sep } from 'path';
import { homedir, platform } from 'os';
import { execFile } from 'child_process';
import { RUNTIME_DIR } from '../computer-use/cu-common.js';
import { checkWorkspacePath, shouldFollowListedLink } from '../utils/safe-path.js';
import { gitIn } from '../services/launch-gate.js';
import { isWorkspaceTrusted } from '../services/workspace-trust.js';
import { rawResponseSecurityHeaders } from '../utils/raw-response-headers.js';

const router = Router();

const HOME = homedir();
// 安全:这些文件存鉴权/provider 凭据或"启动即执行"的配置,各有专用安全端点,绝不允许
// 经通用文件写/删端点覆盖或删除 —— 否则已认证客户端(或 AI)可改写鉴权配置/把 provider
// 指向自己的中转截获 token/植入恶意 MCP,把"可写 $HOME"升级为持久化控制(安全审计)。
const PROTECTED_WRITE_RELPATHS = new Set([
  join('.claude-gui', 'network.json'),        // 鉴权(passwordHash/tokenSecret)
  join('.claude-gui', 'custom-providers.json'), // 明文 provider apiKey
  // r22-②:生图 provider 同样明文存 apiKey(image.js 以 0600 落盘),此前漏在名单外 ——
  // 任何已认证客户端(公开版默认监听 0.0.0.0,含手机端)GET /files/read 就能拿到明文密钥,
  // 写端点还能把 baseURL 改到攻击者服务器,下次出图带着密钥打过去。
  join('.claude-gui', 'image-providers.json'), // 明文生图 apiKey
  join('.claude', 'settings.json'),           // provider env/token
  join('.claude', 'settings.local.json'),
  join('.claude', '.credentials.json'),       // 官方 OAuth token
  '.claude.json',                             // mcpServers(启动即连,可植恶意 MCP)
]);
const MAX_PREVIEW_BYTES = 256 * 1024; // 256KB cap for the read endpoint

// r250 安全修复:电脑操控运行时目录含面板凭证 panel-token、授权文件 grants.json、单实例锁与运行时描述。
// 整棵子树不经通用文件接口列出/读取/写入/删除——否则任何同源页面(含模型浏览器打开的本机页面)请求
// /api/files/read?path=…/panel-token 即可读出凭证,把"凭证只给原生外壳"的防线绕开。
// 基准直接取写入凭证/授权的同源常量 cu-common.RUNTIME_DIR(按 os.userInfo().homedir 定,不受 HOME 环境
// 变量影响),并附带 HOME 派生的同名目录作双保险;每个候选按字面与 realpath 两种形态参与比较。
// 判定以目录身份(dev+ino,沿目标真实路径向上逐级 stat)为主:不依赖平台大小写推断,大小写变体、挂载别名
// 都按同一目录身份认;路径前缀比较仅在目录身份取不到时兜底。任何一步无法确认安全按拒绝处理(fail closed)。
const CUA_RUNTIME_RELPATH = join('.claude-gui', 'cu-runtime');
const FS_CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';

function cuaRuntimeCandidates() {
  const list = [];
  for (const cand of [RUNTIME_DIR, join(HOME, CUA_RUNTIME_RELPATH)]) {
    if (typeof cand !== 'string' || !cand) continue;
    if (!list.includes(cand)) list.push(cand);
    try {
      const r = realpathSync(cand);
      if (r && !list.includes(r)) list.push(r);
    } catch { /* 目录尚不存在:无凭证可保护,字面候选仍参与前缀兜底 */ }
  }
  return list;
}

function isCuaRuntimePath(real) {
  if (typeof real !== 'string' || !real) return false;
  const dirs = cuaRuntimeCandidates();
  // ① 目录身份:保护目录存在时取 dev+ino,沿目标真实路径逐级向上 stat 比对。
  const ids = new Set();
  for (const d of dirs) {
    try {
      const st = statSync(d);
      if (st && st.isDirectory()) ids.add(`${st.dev}:${st.ino}`);
    } catch { /* 目录不存在或无法查询:不进 ids */ }
  }
  if (ids.size > 0) {
    let cur = real;
    for (let i = 0; i < 64; i += 1) {
      try {
        const st = statSync(cur);
        if (ids.has(`${st.dev}:${st.ino}`)) return true;
      } catch {
        return true; // 目标真实路径(safePath 已验存在)的祖先查不到:无法证明安全,按拒绝处理
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  // ② 前缀兜底(目录身份取不到时):与各候选目录按路径前缀比。
  const norm = (s) => (FS_CASE_INSENSITIVE ? String(s).toLowerCase() : String(s));
  const target = norm(real);
  for (const d of dirs) {
    const base = norm(d);
    if (target === base) return true;
    const rel = relative(base, target);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) continue;
    return true;
  }
  return false;
}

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
    const real = await safePath(req.query.path);
    // 凭据/鉴权配置不经通用读端点吐明文:write/delete 早有 PROTECTED_WRITE_RELPATHS 拦,read
    // 之前没有 → authed 客户端/文件树预览能读出 .credentials.json(OAuth token)、network.json
    // (passwordHash)、custom-providers.json(明文 apiKey)。这些各有专用端点,通用读一律 403。
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real))) {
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
    const real = await safePath(req.body?.path);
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
    const real = await safePath(p);
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real))) {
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
    const real = await safePath(req.body?.path);
    // 最后一段是符号链接:只删链接本身(unlink),绝不 rm -rf 其指向的目标目录 —— 即便
    // 目标在工作区内,用户点"删除"意图是删这个链接,不是清空它指向的真实目录。safePath 已
    // 挡住"链接指向工作区外"(逃逸防护),这里再保证指向工作区内的链接也只删链接。
    const orig = resolve(req.body?.path || '');
    const lst = await lstat(orig).catch(() => null);
    if (lst?.isSymbolicLink()) {
      if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, orig))) {
        return res.status(403).json({ error: '该文件受保护,不可删除' });
      }
      await unlink(orig);
      return res.json({ ok: true, path: orig });
    }
    if (PROTECTED_WRITE_RELPATHS.has(relative(HOME, real))) {
      return res.status(403).json({ error: '该文件受保护,不可删除' });
    }
    // 拒绝删除 HOME 本身/已知工作区根:误触根节点的兜底(树 UI 不给根出删除项,双保险)。
    // Windows 大小写不敏感文件系统 + CLI cwd 常以小写盘符记录(d:\proj)→ real(realpath
    // 已规范盘符/大小写)与 resolve(客户端原串)直接 === 可不匹配,第二道保险悄悄失效;
    // 故 win32 下不分大小写比较。
    const sameFsPath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    // rootPath 缺失时 resolve('')=server cwd,拿它比较等于没比(P3):只在客户端确实传了 rootPath 时比。
    const rootReal = req.body?.rootPath ? resolve(req.body.rootPath) : null;
    // HOME 永远不许删;项目根目录默认拒绝,仅当前端根删除流程显式带 allowRoot:true
    // (走过"删除项目文件夹"危险确认框)才放行 —— 误触根节点的兜底保留,授权删除放开。
    if (sameFsPath(real, HOME) || (rootReal && sameFsPath(real, rootReal) && req.body?.allowRoot !== true)) {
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
