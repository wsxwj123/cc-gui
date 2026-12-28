// check-r243-callsites:路径门禁的各调用点(r243 T6)。真实路由挂到最小 express(听 127.0.0.1 随机端口),内置终端直接调
// handleTerminalMessage。夹具建在系统临时目录的物理路径下,HOME 指向隔离家目录,剥掉 ANTHROPIC_* 与代理变量。
// 每个调用点各一条「工作目录链接指向外部 → 被拒」;记忆与项目钩子各一条「文件级链接指向外部 → 被拒」;以链接为根的工作区放行;
// 局域网来源的会话导出(行为清单 21,Host 头不是本机名 = 局域网来源);Windows 网络形态的数据入口(注入 win32,行为清单 23–24
// 的判定逻辑)。被拒的用例同时核对外部目录 O 没有新文件、内容没变。
// node tests/unit/check-r243-callsites.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r243-callsites-')));
const HOME = path.join(TMP, 'home');
const PROJECTS = path.join(HOME, '.claude', 'projects');
for (const d of [PROJECTS, path.join(HOME, '.claude-gui')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
// r249a:远程控制的信任判定排在其他所有检查之前(接口文件 3.1 节),只认命令行里的信任记录。远程控制那一例测的是信任之后的
// 路径门禁,不碰真实命令行:PATH 最前面放一个假 claude,遇 --version 报 2.1.341(门槛版本),遇 workspace-trust --json 只对
// 该例用到的目录(W/lnk 的真实路径,即外部目录 O)报已信任,其余目录报未信任,其余参数一律失败退出。
{
  const fakeBin = path.join(TMP, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, 'claude'), [
    '#!/bin/sh',
    'case "$1" in',
    "  --version) echo '2.1.341 (Claude Code)'; exit 0 ;;",
    '  workspace-trust)',
    '    d=$(pwd -P)',
    `    if [ "$d" = '${path.join(TMP, 'outside')}' ]; then t=true; else t=false; fi`,
    `    printf '{"trusted":%s,"directory":"%s"}\\n' "$t" "$d"`,
    '    exit 0 ;;',
    'esac',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH || ''}`;
}

const { projectDirNameOf, PATH_GATE_MESSAGES: M } = await import('../../server/utils/safe-path.js');
const { default: express } = await import('express');
const app = express();
app.use(express.json());
for (const r of ['files', 'memory', 'settings', 'git', 'worktree', 'file-changes', 'agents', 'sessions', 'remote-control']) {
  app.use('/api', (await import(`../../server/routes/${r}.js`)).default);
}
const { handleTerminalMessage } = await import('../../server/routes/terminal.js');
const { sdkReadDirFor } = await import('../../server/services/session-reader.js');
const { planFileRestore, FILE_OUTSIDE_WORKSPACE } = await import('../../server/services/file-history-restore.js');
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const port = server.address().port;

// host 不给时是本机来源;给一个非本机名 = 局域网来源(services/auth.js 的 isLocalReq 按 Host 判定)。
const call = (method, p, body, host) => new Promise((resolve, reject) => {
  const data = body === undefined ? '' : JSON.stringify(body);
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) };
  if (host) headers.host = host;
  const req = http.request({ host: '127.0.0.1', port, path: `/api${p}`, method, headers }, (res) => {
    let s = ''; res.on('data', (c) => { s += c; });
    res.on('end', () => { let b = null; try { b = JSON.parse(s); } catch { /* 非 JSON */ } resolve({ status: res.statusCode, body: b, text: s }); });
  });
  req.on('error', reject); req.end(data);
});
const q = encodeURIComponent;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
// R243-2:门禁核对登记记录的完整路径——登记目录里写一条开头带 cwd 的会话记录(旧版登记形态),否则家目录外的登记不被认。
const register = (p, cwd = p) => {
  const d = mk(path.join(PROJECTS, projectDirNameOf(p)));
  fs.writeFileSync(path.join(d, 'a.jsonl'), `${JSON.stringify({ type: 'summary', summary: 's' })}\n${JSON.stringify({ type: 'user', cwd, sessionId: 's' })}\n`);
  return d;
};
const O = mk(path.join(TMP, 'outside')); mk(path.join(O, 'dc')); fs.writeFileSync(path.join(O, 't.md'), 'orig');
mk(path.join(HOME, 'sub')); fs.symlinkSync(O, path.join(HOME, 'lnk'));
const W = mk(path.join(TMP, 'ws')); fs.symlinkSync(O, path.join(W, 'lnk')); register(W);
const W6 = mk(path.join(TMP, 'w6')); fs.symlinkSync(path.join(O, 't.md'), path.join(W6, 'CLAUDE.md')); fs.symlinkSync(path.join(O, 'dc'), path.join(W6, '.claude')); register(W6);
const W5 = mk(path.join(TMP, 'w5')); fs.writeFileSync(path.join(W5, 'AGENTS.md'), 'a'); fs.symlinkSync('AGENTS.md', path.join(W5, 'CLAUDE.md')); register(W5);
const W2 = mk(path.join(TMP, 'w2')); mk(path.join(W2, 'sub')); fs.writeFileSync(path.join(W2, 'w2.txt'), 'w');
// 按链接路径登记(旧版形态):登记目录里有会话记录,开头的 cwd = 链接路径(r243 审计后定案第 2 条:完整路径须与登记记录一致)。
const R = path.join(TMP, 'r-link'); fs.symlinkSync(W2, R);
fs.writeFileSync(path.join(register(R), '00000000-0000-4000-8000-000000000243.jsonl'),
  `${JSON.stringify({ type: 'user', cwd: R, sessionId: '00000000-0000-4000-8000-000000000243', message: { role: 'user', content: 'r' } })}\n`);
const WL = path.join(W, 'lnk');
const snapshot = (dir) => {
  const out = {};
  const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); const r = `${rel}/${e.name}`; if (e.isDirectory()) { out[r] = 'dir'; walk(p, r); } else out[r] = fs.readFileSync(p, 'utf8'); } };
  walk(dir, '');
  return out;
};
const O_BEFORE = snapshot(O);
const projectsBefore = () => fs.readdirSync(PROJECTS).sort();
const rejected = (r, status, error) => {
  assert.equal(r.status, status, r.text.slice(0, 200));
  assert.equal(r.body?.error, error, r.text.slice(0, 200));
  assert.ok(!r.text.includes(TMP), `响应回显了路径:${r.text.slice(0, 200)}`);
};

console.log('[文件浏览、内置终端、远程控制]');
await check('files/list:W/lnk 403 链接越界;以链接为根的工作区 R 与 R/sub 200,列出 W2 的内容', async () => {
  rejected(await call('GET', `/files/list?path=${q(WL)}`), 403, M.link);
  const top = await call('GET', `/files/list?path=${q(R)}`);
  assert.equal(top.status, 200, top.text.slice(0, 200));
  assert.deepEqual(top.body.entries.map((e) => e.name).sort(), ['sub', 'w2.txt']);
  assert.equal((await call('GET', `/files/list?path=${q(path.join(R, 'sub'))}`)).status, 200);
});
await check('files/list:子项 readlink 失败(Windows 的 OneDrive 按需文件等重解析点)按 lstat 返回链接项,不跟随、不丢弃(审计后定案第 3 条);isDir 取 lstat 的 isDirectory()(复审后定案第 3 条)', async () => {
  const W7 = mk(path.join(TMP, 'w7')); register(W7);
  fs.writeFileSync(path.join(W7, 'plain.txt'), 'p');
  fs.symlinkSync(path.join(W7, 'plain.txt'), path.join(W7, 'odd'));
  // oddDir:readdir 报链接、读不出目标、lstat 报目录(模拟 Windows 上只在云端的 OneDrive 文件夹:lstat 对非链接的重解析点照实报类型)。
  mk(path.join(W7, 'd')); fs.symlinkSync(path.join(W7, 'd'), path.join(W7, 'oddDir'));
  const { syncBuiltinESMExports } = await import('node:module');
  const orig = fs.promises.readlink;
  const origLstat = fs.promises.lstat;
  let stubCalls = 0;
  const unreadable = (p) => String(p).endsWith(`${path.sep}odd`) || String(p).endsWith(`${path.sep}oddDir`);
  fs.promises.readlink = async (p, ...rest) => {
    if (unreadable(p)) { stubCalls += 1; throw Object.assign(new Error('reparse point'), { code: 'EINVAL' }); }
    return orig(p, ...rest);
  };
  fs.promises.lstat = async (p, ...rest) => origLstat(String(p).endsWith(`${path.sep}oddDir`) ? path.join(W7, 'd') : p, ...rest);
  syncBuiltinESMExports();
  try {
    const r = await call('GET', `/files/list?path=${q(W7)}`);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.ok(stubCalls >= 2, '夹具自检:readlink 桩生效');
    const odd = r.body.entries.find((e) => e.name === 'odd');
    assert.ok(odd, '读不出目标的链接项不丢弃');
    assert.equal(odd.isLink, true);
    assert.equal(odd.isDir, false, 'lstat 报链接时 isDir 为 false');
    const oddDir = r.body.entries.find((e) => e.name === 'oddDir');
    assert.ok(oddDir, '读不出目标的目录项不丢弃');
    assert.equal(oddDir.isLink, true);
    assert.equal(oddDir.isDir, true, 'lstat 报目录时 isDir 为 true');
    assert.equal(r.body.entries.find((e) => e.name === 'plain.txt')?.isLink, undefined);
  } finally { fs.promises.readlink = orig; fs.promises.lstat = origLstat; syncBuiltinESMExports(); }
});
await check('term-open:W/lnk → TERM_FORBIDDEN_CWD + 链接越界文案,不回显路径,无 term-opened', async () => {
  const frames = [];
  const ws = { readyState: 1, send(s) { frames.push(JSON.parse(s)); } };
  handleTerminalMessage(ws, { type: 'term-open', id: 'r243lnk', cols: 80, rows: 24, cwd: WL });
  for (let i = 0; i < 100 && !frames.some((f) => f.id === 'r243lnk'); i++) await new Promise((r) => setTimeout(r, 50));
  const f = frames.find((x) => x.id === 'r243lnk');
  assert.equal(f?.type, 'term-error', JSON.stringify(frames));
  assert.equal(f.code, 'TERM_FORBIDDEN_CWD');
  assert.equal(f.error, M.link);
  assert.ok(!JSON.stringify(frames).includes(TMP));
});
await check('remote-control:cwd=W/lnk 400 链接越界,不起进程', async () => {
  rejected(await call('POST', '/remote-control', { sessionId: '11111111-2222-4333-8444-555555555555', cwd: WL }), 400, M.link);
});

console.log('[记忆]');
await check('PUT /api/memory local cwd=H/lnk 403;project W6(CLAUDE.md → 外部)PUT / GET 403 链接越界;W5(CLAUDE.md → AGENTS.md)200', async () => {
  rejected(await call('PUT', '/memory', { level: 'local', cwd: path.join(HOME, 'lnk'), content: 'x' }), 403, M.link);
  rejected(await call('PUT', '/memory', { level: 'project', cwd: W6, content: 'x' }), 403, M.link);
  rejected(await call('GET', `/memory?level=project&cwd=${q(W6)}`), 403, M.link);
  const ok = await call('PUT', '/memory', { level: 'project', cwd: W5, content: 'x' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(fs.readFileSync(path.join(W5, 'AGENTS.md'), 'utf8'), 'x');
  assert.equal(fs.lstatSync(path.join(W5, 'CLAUDE.md')).isSymbolicLink(), true);
  rejected(await call('GET', `/memory?level=local&cwd=${q(path.join(W, 'nope'))}`), 404, 'not found');
});
await check('自动记忆:cwd=W/lnk、cwd=O 写入 403;家目录内未登记 403 未登记文案;不建登记;已登记 W 写入 200', async () => {
  const before = projectsBefore();
  rejected(await call('PUT', '/memory/entries/a.md', { cwd: WL, content: 'x' }), 403, M.link);
  rejected(await call('PUT', '/memory/entries/a.md', { cwd: O, content: 'x' }), 403, M.outside);
  rejected(await call('PUT', '/memory/entries/a.md', { cwd: path.join(HOME, 'sub'), content: 'x' }), 403, M.unregistered);
  assert.deepEqual(projectsBefore(), before, 'projects 下不新建目录');
  const list = await call('GET', `/memory/entries?cwd=${q(path.join(HOME, 'sub'))}`);
  assert.equal(list.status, 200); assert.deepEqual(list.body.entries, []);
  assert.equal((await call('GET', `/memory/entries/a.md?cwd=${q(path.join(HOME, 'sub'))}`)).status, 404);
  assert.equal((await call('DELETE', `/memory/entries/a.md?cwd=${q(path.join(HOME, 'sub'))}`)).status, 404);
  assert.equal((await call('PUT', '/memory/entries/a.md', { cwd: W, content: 'x' })).status, 200);
});

console.log('[项目钩子、git、工作树、撤回改动、后台代理、清理工作区]');
const HOOKS = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo r243' }] }] };
await check('project-hooks:cwd=W/lnk 400 path outside $HOME;W6(.claude → 外部)PUT / GET 400 链接越界,外部不出现 settings.json', async () => {
  rejected(await call('PUT', '/project-hooks', { cwd: WL, hooks: HOOKS }), 400, 'path outside $HOME');
  rejected(await call('PUT', '/project-hooks', { cwd: W6, hooks: HOOKS }), 400, M.link);
  rejected(await call('GET', `/project-hooks?cwd=${q(W6)}`), 400, M.link);
  assert.equal(fs.existsSync(path.join(O, 'dc', 'settings.json')), false);
});
await check('git status / git init:cwd=W/lnk 400 cwd outside $HOME;以链接为根的工作区 R 的 git status 200', async () => {
  rejected(await call('GET', `/git/status?cwd=${q(WL)}`), 400, 'cwd outside $HOME');
  rejected(await call('POST', '/git/init', { cwd: WL }), 400, 'cwd outside $HOME');
  assert.equal((await call('GET', `/git/status?cwd=${q(R)}`)).status, 200);
});
await check('worktree:GET / POST cwd=W/lnk 400 path outside $HOME', async () => {
  rejected(await call('GET', `/worktree?cwd=${q(WL)}`), 400, 'path outside $HOME');
  rejected(await call('POST', '/worktree', { cwd: WL }), 400, 'path outside $HOME');
});
await check('file/revert、file/open:file=W/lnk/t.md 400 path outside $HOME', async () => {
  rejected(await call('POST', '/file/revert', { file: path.join(WL, 't.md') }), 400, 'path outside $HOME');
  rejected(await call('POST', '/file/open', { file: path.join(WL, 't.md') }), 400, 'path outside $HOME');
});
await check('后台代理派发、清理工作区:cwd=W/lnk 400 cwd outside $HOME', async () => {
  rejected(await call('POST', '/agents/background/dispatch', { cwd: WL, prompt: 'r243 task' }), 400, 'cwd outside $HOME');
  rejected(await call('POST', '/project/purge', { cwd: WL }), 400, 'cwd outside $HOME');
});

console.log('[会话导出:局域网来源只认家目录(行为清单 21)]');
await check('局域网来源 targetPath=H/lnk/x.md 400 targetPath outside $HOME,O 下不出现 x.md;家目录内 200;本机来源不受影响', async () => {
  const lan = 'lan-r243.example:9';
  rejected(await call('POST', '/export-session', { md: '# r243', targetPath: path.join(HOME, 'lnk', 'x.md') }, lan), 400, 'targetPath outside $HOME');
  rejected(await call('POST', '/export-session', { md: '# r243', targetPath: path.join(HOME, 'lnk', 'y') }, lan), 400, 'targetPath outside $HOME');
  assert.equal(fs.existsSync(path.join(O, 'x.md')) || fs.existsSync(path.join(O, 'y.md')), false);
  const okLan = await call('POST', '/export-session', { md: '# r243', targetPath: path.join(HOME, 'sub', 'lan.md') }, lan);
  assert.equal(okLan.status, 200, okLan.text);
  assert.equal(fs.readFileSync(path.join(HOME, 'sub', 'lan.md'), 'utf8').includes('# r243'), true);
  const okLocal = await call('POST', '/export-session', { md: '# r243', targetPath: path.join(W2, 'local.md') });
  assert.equal(okLocal.status, 200, okLocal.text);
});

console.log('[Windows 网络形态的数据入口(注入 win32)]');
await check('sdkReadDirFor:最后一条 cwd 是网络共享路径也不取真实路径,返回 undefined(不带 dir 读)', async () => {
  const calls = [];
  const stub = async (p) => { calls.push(p); return p; };
  const bs = String.fromCharCode(92);
  for (const cwd of [`${bs}${bs}host${bs}s${bs}p`, '//host/s/p', `${bs}${bs}?${bs}UNC${bs}host${bs}s${bs}p`]) {
    const records = [{ type: 'user', cwd: 'C:\\Users\\me\\proj' }, { type: 'user', cwd }];
    assert.equal(await sdkReadDirFor(records, path.join(PROJECTS, '--host-s-p', 'a.jsonl'), 'win32', stub), undefined, cwd);
  }
  assert.ok(!calls.some((p) => /^[\\/]{2}/.test(p)), `网络形态被解析:${JSON.stringify(calls)}`);
  assert.ok(calls.includes('C:\\Users\\me\\proj'), '往前找的本地候选照常解析(证明走到了候选逻辑)');
});
await check('恢复文件:会话 cwd 是网络形态 → 不在工作区内', async () => {
  const r = await planFileRestore({
    records: [{ type: 'user', cwd: '//host/s/p', sessionId: '11111111-2222-4333-8444-555555555555' }],
    sessionId: '11111111-2222-4333-8444-555555555555', messageUuid: '11111111-2222-4333-8444-666666666666',
    // file 在 cwd 之内(按字符串):不拦网络形态时会继续往下查登记、得到 FILE_BACKUP_MISSING,可鉴别
    file: '//host/s/p/f.txt', configDir: path.join(HOME, '.claude'), platform: 'win32',
  });
  assert.deepEqual(r, { ...FILE_OUTSIDE_WORKSPACE });
});

console.log('[权限类失败(EACCES、EPERM):git 状态与初始化回分叉点的 no-disk-access,其余接口 400 无法解析]');
if (process.platform !== 'win32') {
  const { accessDeniedHint, canOpenAccessSettings } = await import('../../server/utils/access-hint.js');
  await check('cwd 的上级 chmod 000:git status 403、git init 400,响应体与分叉点 8549e65a0 一致;文件浏览、记忆、项目钩子、工作树 400 无法解析;远程控制 403 未信任(r249a)', async () => {
    const LOCKED = path.join(HOME, 'locked');
    const inner = mk(path.join(LOCKED, 'inner'));
    fs.chmodSync(LOCKED, 0o000);
    try {
      const st = await call('GET', `/git/status?cwd=${q(inner)}`);
      assert.equal(st.status, 403, st.text);
      assert.deepEqual(st.body, { code: 'no-disk-access', hint: accessDeniedHint(), canOpenSettings: canOpenAccessSettings() });
      const init = await call('POST', '/git/init', { cwd: inner });
      assert.equal(init.status, 400, init.text);
      assert.deepEqual(init.body, {
        code: 'no-disk-access', error: '初始化 git 仓库失败：系统拒绝访问该文件夹。',
        hint: accessDeniedHint(), canOpenSettings: canOpenAccessSettings(), detail: '',
      });
      assert.ok(!st.text.includes(TMP) && !init.text.includes(TMP), '不回显路径');
      rejected(await call('GET', `/files/list?path=${q(inner)}`), 400, M.unresolved);
      rejected(await call('GET', `/memory?level=project&cwd=${q(inner)}`), 400, M.unresolved);
      rejected(await call('GET', `/project-hooks?cwd=${q(inner)}`), 400, M.unresolved);
      rejected(await call('GET', `/worktree?cwd=${q(inner)}`), 400, M.unresolved);
      // r249a:远程控制的信任判定排在其他所有检查之前(接口文件 3.1 节):取不到真实路径就无从核实命令行里的信任记录,
      // 按「命令行里没有该工作区的信任记录」回 403、trust.nativeRequired 为 true,不再走到路径门禁的 400。返回体的
      // trust.directory 按接口文件回带请求里的 cwd(取不到真实路径,回带的是调用方自己传的字面路径)。
      const rc = await call('POST', '/remote-control', { sessionId: '11111111-2222-4333-8444-555555555555', cwd: inner });
      assert.equal(rc.status, 403, rc.text.slice(0, 200));
      assert.equal(rc.body?.code, 'WORKSPACE_NOT_TRUSTED', rc.text.slice(0, 200));
      assert.equal(rc.body?.trust?.nativeRequired, true, rc.text.slice(0, 200));
    } finally { fs.chmodSync(LOCKED, 0o755); }
  });
}

await check('源码顺序:/reveal-path 与 /context/:sessionId 在碰盘、起进程之前拒绝 Windows 网络共享形态(审计后定案第 1、6 条)', async () => {
  const sliceOf = (file, start, end) => {
    const s = fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const i = s.indexOf(start); assert.ok(i >= 0, start);
    const j = s.indexOf(end, i); assert.ok(j > i, end);
    return s.slice(i, j);
  };
  const reveal = sliceOf('server/routes/sessions.js', "router.post('/reveal-path'", 'await revealInFileManager(');
  const at = reveal.indexOf('if (isWindowsNetworkPath(p)) return res.status(400).json({ error: PATH_GATE_MESSAGES.network });');
  assert.ok(at > 0 && at < reveal.indexOf('await listProjects()'), 'reveal-path 在列工作区与交给资源管理器之前拒绝网络形态');
  // r249a / r320:路由里先做异步限时 statWithin(cwd) 再做信任判定与快路,截取终点对应慢路径前的第二处目录确认,快路、信任判定与首处 statWithin 都在片段里。
  const ctx = sliceOf('server/routes/chat.js', "router.get('/context/:sessionId'", 'const slowCwdStat = (cwdIsDir && meta.slot) ? await statWithin(cwd) : cwdStat;');
  assert.ok(ctx.includes("if (isWindowsNetworkPath(cwd)) return res.status(400).json({ ok: false, code: 'CHAT_INVALID_CWD', error: PATH_GATE_MESSAGES.network });"),
    '/context 在 stat 与起命令行之前拒绝,响应与 /api/chat 相同');
  const netAt = ctx.indexOf('isWindowsNetworkPath(cwd)');
  const statAt = ctx.indexOf('await statWithin(cwd)');
  assert.ok(statAt > 0 && netAt < statAt, '网络共享形态在 statWithin 碰盘之前就拒绝');
  assert.ok(netAt < ctx.indexOf('getContextUsage'), '快路之前就拒绝');
  const trustAt = ctx.indexOf('isWorkspaceTrusted(cwd)');
  assert.ok(trustAt > 0 && netAt < trustAt, '信任判定(会起命令行)之前就拒绝');
});
await check('外部目录 O 全程没有新文件、内容没变', async () => { assert.deepEqual(snapshot(O), O_BEFORE); });

await new Promise((r) => server.close(r));
fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r243-callsites: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
