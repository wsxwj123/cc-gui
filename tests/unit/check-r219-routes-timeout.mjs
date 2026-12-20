// check-r219-routes-timeout:添加工作区(server/routes/settings.js 的 PUT /api/settings {_addProject})按命令行的会话目录名登记;
// 取真实路径 5 秒还没返回时 504、不建目录不写文件(r219 方案第 2 节、错误契约;开发自写单测 ⑤ 的添加工作区一侧)。
// node tests/unit/check-r219-routes-timeout.mjs
// 「取真实路径一直不返回」用真实的线程池占满来造,不往实现里加注入口:以 UV_THREADPOOL_SIZE=1 重新起本脚本,用一个打开读端、
// 还没有写端的命名管道占住唯一的线程,之后 fs/promises 的 realpath 都排在它后面,直到测试打开写端放行。
// 家目录、projects 目录都在系统临时目录物理路径下的 mkdtemp 目录里,不读写真实 ~/.claude、~/.claude-gui。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.UV_THREADPOOL_SIZE !== '1') {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { stdio: 'inherit', env: { ...process.env, UV_THREADPOOL_SIZE: '1' } });
  process.exit(r.status ?? 1);
}

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r219-routes-')));
const HOME = path.join(TMP, 'home');
const PROJECTS = path.join(HOME, '.claude', 'projects');
for (const d of [PROJECTS, path.join(HOME, '.claude-gui')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];

const { default: express } = await import('express');
const app = express();
app.use(express.json());
app.use('/api', (await import('../../server/routes/prefs.js')).default);
app.use('/api', (await import('../../server/routes/settings.js')).default);
app.use('/api', (await import('../../server/routes/memory.js')).default);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const api = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const legacy = (s) => s.replace(/[^A-Za-z0-9]/g, '-');
const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
const WS = mk(path.join(TMP, 'ws'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 占住唯一的线程池线程,返回放行函数。
const FIFO = path.join(TMP, 'pool-blocker');
assert.equal(spawnSync('mkfifo', [FIFO]).status, 0, 'mkfifo');
function blockThreadPool() {
  const reader = fs.promises.open(FIFO, 'r');
  return async () => { fs.closeSync(fs.openSync(FIFO, 'w')); await (await reader).close(); await sleep(300); };
}

await check('添加工作区:符号链接按真实路径登记(addedHash、addedPath、.cgui-meta.json 的 cwd),不建按符号链接算的目录', async () => {
  const real = mk(path.join(WS, 'real-a')); const link = path.join(WS, 'link-a'); fs.symlinkSync(real, link);
  const r = await api('PUT', '/settings', { _addProject: link + '/' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.addedHash, legacy(real)); assert.equal(r.body.addedPath, real);
  assert.equal(JSON.parse(fs.readFileSync(path.join(PROJECTS, legacy(real), '.cgui-meta.json'), 'utf8')).cwd, real);
  assert.equal(fs.existsSync(path.join(PROJECTS, legacy(link))), false);
});
await check('添加工作区:非绝对路径 400、不存在时 needsCreate 返回输入(去尾斜杠),与改前相同', async () => {
  assert.deepEqual(await api('PUT', '/settings', { _addProject: 'rel/dir' }), { status: 400, body: { error: '工作区路径必须是绝对路径或 ~/ 开头' } });
  const gone = path.join(WS, 'not-yet');
  assert.deepEqual(await api('PUT', '/settings', { _addProject: gone + '/' }), { status: 200, body: { needsCreate: true, addedPath: gone } });
});
await check('⑤ 添加工作区:取真实路径一直不返回 → 约 5 秒 504「读取工作区路径超时,请稍后重试」,不建 projects 下的目录、不写 .cgui-meta.json', async () => {
  const target = mk(path.join(WS, 'stuck-b'));
  const before = fs.readdirSync(PROJECTS).sort();
  const release = blockThreadPool();
  const t0 = Date.now();
  let r;
  try { r = await api('PUT', '/settings', { _addProject: target }); } finally { await release(); }
  const took = Date.now() - t0;
  assert.deepEqual(r, { status: 504, body: { error: '读取工作区路径超时,请稍后重试' } });
  assert.ok(took >= 4900 && took < 9000, `用时 ${took} ms`);
  assert.deepEqual(fs.readdirSync(PROJECTS).sort(), before, 'projects 下不新建目录');
  const again = await api('PUT', '/settings', { _addProject: target });
  assert.equal(again.status, 200, '放行之后再加一次正常登记(超时结果不缓存)');
  assert.equal(again.body.addedHash, legacy(target));
});

console.log('[记忆面板 server/routes/memory.js:memoryDirFor 改异步]');
const oldMemoryDir = (cwd) => path.join(PROJECTS, String(cwd).replace(/[^A-Za-z0-9]/g, '-'), 'memory');
// r243 改:记忆接口先过路径门禁,不合法的 cwd(cwd=.、相对路径、重复参数、请求体里的非字符串)一律 400 invalid cwd、
// 不建目录、不读写(原按旧规则只做替换、照常读写,与 r243 接口文件的错误契约冲突)。空 cwd 的列表仍 400 cwd 必填。
await check('记忆接口:空 cwd 400 cwd 必填;cwd=.、相对路径、重复参数、请求体里的非字符串 400 invalid cwd,不建目录(r243 改)', async () => {
  const before = fs.readdirSync(PROJECTS).sort();
  assert.deepEqual(await api('GET', '/memory/entries'), { status: 400, body: { error: 'cwd 必填' } });
  assert.deepEqual(await api('GET', '/memory/entries?cwd='), { status: 400, body: { error: 'cwd 必填' } });
  for (const qs of ['cwd=.', 'cwd=rel%2Fdir', 'cwd=a&cwd=b', 'cwd=%2Fx&cwd=%2Fy']) {
    assert.deepEqual(await api('GET', `/memory/entries?${qs}`), { status: 400, body: { error: 'invalid cwd' } }, qs);
  }
  for (const cwd of ['', 'rel/dir', 123, null]) {
    assert.deepEqual(await api('PUT', '/memory/entries/x.md', { cwd, content: 'c' }), { status: 400, body: { error: 'invalid cwd' } }, JSON.stringify(cwd));
  }
  assert.equal((await api('GET', '/memory/entries/x.md?cwd=rel%2Fdir')).status, 400);
  assert.equal((await api('DELETE', '/memory/entries/x.md?cwd=rel%2Fdir')).status, 400);
  assert.deepEqual(fs.readdirSync(PROJECTS).sort(), before, 'projects 下不新建目录');
});
await check('记忆接口:绝对路径按命令行的目录名 —— 符号链接与真实路径读写同一个目录;普通路径与改前相同', async () => {
  const real = mk(path.join(WS, 'real-m')); const link = path.join(WS, 'link-m'); fs.symlinkSync(real, link);
  const want = path.join(PROJECTS, legacy(real), 'memory');
  // r243 改:写自动记忆不再新建登记,家目录外的工作区须先经添加工作区正式登记(只有目录名不够,门禁还要核对 .cgui-meta.json)。
  const reg = await api('PUT', '/settings', { _addProject: link + '/' });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.addedHash, legacy(real));
  const put = await api('PUT', '/memory/entries/x.md', { cwd: link, content: '---\nname: n\ndescription: d\n---\n正文' });
  assert.equal(put.status, 200);
  for (const cwd of [link, real]) {
    const r = await api('GET', `/memory/entries?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(r.body.dir, want, cwd); assert.deepEqual(r.body.entries.map((e) => [e.file, e.name]), [['x.md', 'n']], cwd);
  }
  assert.equal(fs.existsSync(path.join(PROJECTS, legacy(link))), false, '不建按符号链接算的目录');
  const plain = mk(path.join(WS, 'plain m 中文'));
  const regPlain = await api('PUT', '/settings', { _addProject: plain });
  assert.equal(regPlain.status, 200, JSON.stringify(regPlain.body));
  assert.equal(regPlain.body.addedHash, legacy(plain));
  assert.equal((await api('GET', `/memory/entries?cwd=${encodeURIComponent(plain)}`)).body.dir, oldMemoryDir(plain));
});
await check('⑤ 写记忆:取真实路径一直不返回 → 约 5 秒 504「读取工作区路径超时,请稍后重试」,不建记忆目录、不写文件', async () => {
  const target = mk(path.join(WS, 'stuck-m'));
  const before = fs.readdirSync(PROJECTS).sort();
  const release = blockThreadPool();
  const t0 = Date.now();
  let r;
  try { r = await api('PUT', '/memory/entries/x.md', { cwd: target, content: 'c' }); } finally { await release(); }
  const took = Date.now() - t0;
  assert.deepEqual(r, { status: 504, body: { error: '读取工作区路径超时,请稍后重试' } });
  assert.ok(took >= 4900 && took < 9000, `用时 ${took} ms`);
  assert.deepEqual(fs.readdirSync(PROJECTS).sort(), before, 'projects 下不新建目录');
  assert.equal(fs.existsSync(path.join(PROJECTS, legacy(target))), false);
});

await new Promise((r) => server.close(r));
fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
