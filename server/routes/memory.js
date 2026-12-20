// CLAUDE.md 记忆文件读写。支持官方文档定义的多层级(code.claude.com/docs/en/memory):
//   user(全局)    ~/.claude/CLAUDE.md            所有项目,仅你
//   project(项目) <cwd>/CLAUDE.md 或 .claude/CLAUDE.md  团队共享(git)
//   local(本地)   <cwd>/CLAUDE.local.md          当前项目,仅你(应 gitignore)
//   managed(组织) 平台固定路径                    只读(IT 下发,GUI 不可改)
import { Router } from 'express';
import { readFile, writeFile, mkdir, stat, lstat, readdir, unlink } from 'fs/promises';
import { homedir, platform } from 'os';
import { join, dirname } from 'path';
import { isPathInside, checkWorkspacePath, checkFileInsideDir, resolveProjectDirName, PATH_GATE_MESSAGES } from '../utils/safe-path.js';

const router = Router();
const HOME = homedir();

function managedPath() {
  if (platform() === 'darwin') return '/Library/Application Support/ClaudeCode/CLAUDE.md';
  if (platform() === 'win32') return 'C:\\Program Files\\ClaudeCode\\CLAUDE.md';
  return '/etc/claude-code/CLAUDE.md';
}

const INVALID_LEVEL = 'invalid level or missing cwd';

// 解析某层级的实际文件路径,返回 { path } 或 { status, error }。project 优先用已存在的 <cwd>/CLAUDE.md,否则
// <cwd>/.claude/CLAUDE.md,都不存在则默认 <cwd>/CLAUDE.md(新建时落主位置)。
// 门禁(r243):project / local 会写 CLAUDE.md / CLAUDE.local.md 到 cwd,无校验则任意可写目录都能被投放持久 prompt 注入。
// cwd 先过路径门禁(须存在,按真实路径在家目录内或已登记工作区内,与 files.js safePath 同口径);拼出的文件再按真实路径
// 查一次,须落在工作目录的真实路径之内(挡住 CLAUDE.md、.claude 指向外部的链接;工作区内部的 CLAUDE.md → AGENTS.md 照常
// 可用),读写按这个真实路径进行。被拒 403(原 400),cwd 不存在 404,文案不回显路径。
async function resolveMemoryFile(level, cwd) {
  if (level === 'user') return { path: join(HOME, '.claude', 'CLAUDE.md') };
  if (level === 'managed') return { path: managedPath() };
  if ((level !== 'project' && level !== 'local') || !cwd) return { status: 400, error: INVALID_LEVEL };
  const g = await checkWorkspacePath(cwd, { label: 'cwd' });
  if (!g.ok) return { status: g.status, error: g.code === 'INVALID' ? INVALID_LEVEL : g.message };
  let file = join(g.real, 'CLAUDE.local.md');
  if (level === 'project') {
    const main = join(g.real, 'CLAUDE.md');
    const nested = join(g.real, '.claude', 'CLAUDE.md');
    const exists = async (p) => !!(await stat(p).catch(() => null));
    file = (await exists(main)) || !(await exists(nested)) ? main : nested;
  }
  const f = await checkFileInsideDir(file, g.real);
  return f.ok ? { path: f.real } : { status: f.status, error: f.message };
}

const EDITABLE = new Set(['user', 'project', 'local']);

// GET /api/memory?level=user|project|local|managed&cwd=<projectPath>
router.get('/memory', async (req, res) => {
  const level = String(req.query.level || '').trim();
  const cwd = req.query.cwd ? String(req.query.cwd) : '';
  const resolved = await resolveMemoryFile(level, cwd);
  if (!resolved.path) return res.status(resolved.status).json({ error: resolved.error });
  const { path } = resolved;
  let content = '';
  let exists = false;
  let mtime = null;
  try {
    content = await readFile(path, 'utf-8');
    exists = true;
    try { mtime = (await stat(path)).mtimeMs; } catch {}
  } catch { /* 不存在 → 空内容,允许新建 */ }
  res.json({ level, path, content, exists, mtime, editable: EDITABLE.has(level) });
});

// PUT /api/memory { level, cwd, content }
router.put('/memory', async (req, res) => {
  const { level, cwd = '', content = '' } = req.body || {};
  if (!EDITABLE.has(level)) return res.status(403).json({ error: '该层级只读，不可编辑' });
  const resolved = await resolveMemoryFile(level, cwd);
  if (!resolved.path) return res.status(resolved.status).json({ error: resolved.error });
  const { path } = resolved;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, String(content), 'utf-8');
    res.json({ ok: true, path });
  } catch (err) {
    console.warn(`[memory] PUT /memory 保存失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    res.status(500).json({ error: '保存失败' });
  }
});

// ── auto-memory(CLI 自动记忆)────────────────────────────────────────────
// CLI 把跨会话记忆写在 ~/.claude/projects/<hash>/memory/:MEMORY.md 是索引
// (每条一行 `- [标题](file.md) — 描述`),每条记忆一个 kebab-case .md(frontmatter
// name/description)。GUI 提供 查/改/删;MEMORY.md 本身只读展示,删除条目时联动
// 删掉它的索引行。目录名与命令行一致(r219:safe-path.js 的 resolveProjectDirName)。
// 局限:命令行在 git 仓库子目录、工作树里把记忆放在(主)仓库根目录的名字下,这里按工作目录换算,两种工作区里对不上。

const MEMORY_PROJECTS_DIR = join(HOME, '.claude', 'projects');
const CWD_TIMEOUT_ERROR = '读取工作区路径超时,请稍后重试';

// cwd → { dir, registered } 或 { status, error }(r243)。先过路径门禁(允许不存在:目录已删的工作区仍可查看、清理它的
// 记忆;空串、相对路径、非字符串 400;越界 403;超时 504),再按命令行的规则换算目录名(真实路径、macOS 上 NFC、超长截断
// 加校验码、projects 下已有只差大小写的目录时用它的拼写,限时 5 秒),再看 projects/<名> 是否已存在且是真实目录(lstat,
// 不跟随链接)= 已登记。写入不再新建登记(R219-1:原来写入会建出任意路径对应的目录,该路径随即被文件浏览、终端当作工作区)。
async function memoryDirFor(cwd) {
  const g = await checkWorkspacePath(cwd, { label: 'cwd', mustExist: false });
  if (!g.ok) return { status: g.status, error: g.message };
  const { name, timedOut } = await resolveProjectDirName(g.lexical, { timeoutMs: 5000, projectsDir: MEMORY_PROJECTS_DIR });
  if (timedOut) return { status: 504, error: CWD_TIMEOUT_ERROR };
  const projectDir = join(MEMORY_PROJECTS_DIR, name);
  const st = await lstat(projectDir).catch(() => null);
  return { dir: join(projectDir, 'memory'), registered: !!st && st.isDirectory() };
}

// 文件名白名单 + isPathInside 双保险(safe-path)。MEMORY.md 索引不许直接写/删。
function safeEntryPath(dir, file) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file) || file === 'MEMORY.md') return null;
  const p = join(dir, file);
  return isPathInside(p, dir) ? p : null;
}

function parseEntryMeta(content) {
  const meta = { name: '', description: '' };
  const fm = content.match(/^---\n([\s\S]*?)\n---/);
  if (fm) {
    const n = fm[1].match(/^name:\s*(.+)$/m);
    const d = fm[1].match(/^description:\s*(.+)$/m);
    if (n) meta.name = n[1].trim();
    if (d) meta.description = d[1].trim();
  }
  return meta;
}

// GET /api/memory/entries?cwd= — 列出该项目全部自动记忆 + 索引原文
router.get('/memory/entries', async (req, res) => {
  const cwd = String(req.query.cwd || '');
  if (!cwd) return res.status(400).json({ error: 'cwd 必填' });
  const m = await memoryDirFor(req.query.cwd);
  if (!m.dir) return res.status(m.status).json({ error: m.error });
  const { dir } = m;
  if (!m.registered) return res.json({ dir, index: '', entries: [] }); // 合规但未登记:没有自动记忆
  const entries = [];
  let index = '';
  try {
    for (const f of await readdir(dir)) {
      if (!f.endsWith('.md')) continue;
      if (f === 'MEMORY.md') {
        try { index = await readFile(join(dir, f), 'utf-8'); } catch {}
        continue;
      }
      const p = safeEntryPath(dir, f);
      if (!p) continue;
      try {
        const content = await readFile(p, 'utf-8');
        const st = await stat(p);
        entries.push({ file: f, ...parseEntryMeta(content), mtime: st.mtimeMs });
      } catch {}
    }
  } catch { /* 目录不存在 = 该项目还没有自动记忆 */ }
  entries.sort((a, b) => b.mtime - a.mtime);
  res.json({ dir, index, entries });
});

// GET /api/memory/entries/:file?cwd=
router.get('/memory/entries/:file', async (req, res) => {
  const m = await memoryDirFor(req.query.cwd || '');
  if (!m.dir) return res.status(m.status).json({ error: m.error });
  const p = safeEntryPath(m.dir, req.params.file);
  if (!p) return res.status(400).json({ error: 'invalid file' });
  if (!m.registered) return res.status(404).json({ error: 'not found' });
  try {
    const content = await readFile(p, 'utf-8');
    const st = await stat(p);
    res.json({ file: req.params.file, content, mtime: st.mtimeMs });
  } catch { res.status(404).json({ error: 'not found' }); }
});

// PUT /api/memory/entries/:file { cwd, content, baseMtime? }
// baseMtime 乐观检查:CLI 可能在会话运行中并发重写记忆,磁盘比编辑基线新则拒绝,防静默覆盖。
router.put('/memory/entries/:file', async (req, res) => {
  const { cwd = '', content = '', baseMtime = null } = req.body || {};
  const m = await memoryDirFor(cwd);
  if (!m.dir) return res.status(m.status).json({ error: m.error });
  const p = safeEntryPath(m.dir, req.params.file);
  if (!p) return res.status(400).json({ error: 'invalid file' });
  if (!m.registered) return res.status(403).json({ error: PATH_GATE_MESSAGES.unregistered });
  try {
    if (baseMtime != null) {
      try {
        const st = await stat(p);
        if (st.mtimeMs > Number(baseMtime) + 1) {
          return res.status(409).json({ error: '该记忆在你编辑期间被 CLI 更新过,请刷新后重改' });
        }
      } catch { /* 文件不存在 = 新建,放行 */ }
    }
    // 只在已登记的 projects/<名> 下建 memory 子目录,不递归(不再新建登记)。
    await mkdir(m.dir).catch((e) => { if (e.code !== 'EEXIST') throw e; });
    await writeFile(p, String(content), 'utf-8');
    const st = await stat(p);
    res.json({ ok: true, mtime: st.mtimeMs });
  } catch (err) {
    console.warn(`[memory] PUT /memory/entries/:file 保存失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    res.status(500).json({ error: '保存失败' });
  }
});

// DELETE /api/memory/entries/:file?cwd= — 删条目 + 联动删 MEMORY.md 里它的索引行
router.delete('/memory/entries/:file', async (req, res) => {
  const m = await memoryDirFor(req.query.cwd || '');
  if (!m.dir) return res.status(m.status).json({ error: m.error });
  const p = safeEntryPath(m.dir, req.params.file);
  if (!p) return res.status(400).json({ error: 'invalid file' });
  if (!m.registered) return res.status(404).json({ error: 'not found' });
  try {
    await unlink(p);
    const idxPath = join(m.dir, 'MEMORY.md');
    try {
      const idx = await readFile(idxPath, 'utf-8');
      const next = idx.split('\n').filter((l) => !l.includes(`](${req.params.file})`)).join('\n');
      if (next !== idx) await writeFile(idxPath, next, 'utf-8');
    } catch { /* 无索引文件,忽略 */ }
    res.json({ ok: true });
  } catch (err) {
    console.warn(`[memory] DELETE /memory/entries/:file 删除失败 err=${String(err?.code || err?.name || 'Error').slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '?')}`);
    res.status(500).json({ error: '删除失败' });
  }
});

export default router;
