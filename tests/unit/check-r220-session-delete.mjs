#!/usr/bin/env node
// r220:DELETE /api/sessions/:sessionId?projectHash= 删除会话时一并删除同名附属目录 <编号>/
// (删法对照开发包 deleteSession,只删当前工作区目录那一份)。接口约定见 .devflow/INTERFACE-r220-sdk-delete-session.md。
//   U1 正常删除:记录与 <编号>/ 都删;同目录另一会话、memory/、<编号>.jsonl.bak、名字相近的目录都在。
//   U2 同编号跨目录(git 主仓库 + 工作树各一份,实验 c1 的布局):删工作树那份,主仓库那份完整;再删 404,主仓库那份仍完整;
//      鉴别对照:同一布局下开发包 deleteSession 会去删主仓库那份(路由不调用它的原因)。
//   U3 只剩 <编号>/ 残留、没有记录文件 → 404,残留原样。
//   U4 编号 memory(有 memory.jsonl 与 memory/MEMORY.md)→ 200,只删 memory.jsonl。
//   U5 对照开发包:两个无关工作区放相同夹具,分别经路由与开发包 deleteSession(编号, { dir }) 删,删后清单相同;
//      另断言已装开发包版本号是 0.3.318(版本一变就红,提示人工复核 deleteSession 的删法)。
//   另(验收套件没覆盖的):大写 UUID 编号也删 <编号>/;<编号>/ 删不掉时仍 200,其后的附带清理(.archived、sessions 登记、
//      三种备份)照做,日志恰好一行、只含错误代码;SESSION_UUID_RE / isSessionUuid 的判定边界。
// 临时 HOME + CLAUDE_CONFIG_DIR,调用开发包前断言家目录与配置目录都在临时目录里;编号用 randomUUID 现生成;
// SDK 的 query() 用 helpers/r151b-sdk-stub.mjs 替身(只替 chat.js 的引入,本文件拿到的是真开发包);端口 6900–6990(跳过 6710)。
// node tests/unit/check-r220-session-delete.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, chmodSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, relative, sep } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { registerR151bSdkStub } from './helpers/r151b-sdk-stub.mjs';

const NL = String.fromCharCode(10);
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r220-del-')));
const HOME = join(TMP, 'home'); const BIN = join(TMP, 'bin');
const CLAUDE_DIR = join(HOME, '.claude');
const PROJECTS = join(CLAUDE_DIR, 'projects');
const SESSIONS_REG = join(CLAUDE_DIR, 'sessions');
for (const d of [PROJECTS, SESSIONS_REG, join(HOME, '.claude-gui'), BIN]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
process.env.GIT_CEILING_DIRECTORIES = TMP; // 临时工作区不会被认成外层某个 git 仓库的一部分
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];
// 隔离自检:路由与开发包 deleteSession 都按家目录 / 配置目录去删,不在临时目录里立即退出,绝不碰真实 ~/.claude。
const inTmp = (p) => typeof p === 'string' && p.startsWith(TMP + sep);
function assertIsolated() {
  if (inTmp(homedir()) && inTmp(process.env.CLAUDE_CONFIG_DIR)) return;
  console.error('check-r220-session-delete: 家目录或配置目录不在临时目录里,退出');
  process.exit(2);
}
assertIsolated();
writeFileSync(join(BIN, 'claude'), ['#!/bin/sh', 'case "$1" in', '  --version) echo "2.1.296 (Claude Code)";;', 'esac', 'exit 0', ''].join(NL));
chmodSync(join(BIN, 'claude'), 0o755);
process.env.PATH = `${BIN}:/usr/bin:/bin`;

registerR151bSdkStub();
const { default: express } = await import('express');
const { default: sessionRoutes } = await import('../../server/routes/sessions.js');
const { SESSION_UUID_RE, isSessionUuid, projectDirNameOf } = await import('../../server/utils/safe-path.js');
const { deleteSession } = await import('@anthropic-ai/claude-agent-sdk');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed += 1; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); passed += 1; };
const warns = [];
const origWarn = console.warn.bind(console);
console.warn = (...a) => { warns.push(a.map(String).join(' ')); origWarn(...a); };

async function freePort() {
  for (let p = 6990; p >= 6900; p--) {
    if (p === 6710) continue;
    const free = await new Promise((r) => { const s = net.createServer().once('error', () => r(false)).once('listening', () => s.close(() => r(true))).listen(p, '127.0.0.1'); });
    if (free) return p;
  }
  throw new Error('6900-6990 没有空闲端口');
}
const app = express();
app.use(express.json());
app.use('/api', sessionRoutes);
const port = await freePort();
const server = await new Promise((r) => { const s = app.listen(port, '127.0.0.1', () => r(s)); });
const del = async (sid, hash) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sid)}?projectHash=${encodeURIComponent(hash)}`, { method: 'DELETE' });
  return { status: r.status, body: await r.json() };
};

const put = (p, text = 'x') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const recLine = (sid) => JSON.stringify({ type: 'user', uuid: randomUUID(), sessionId: sid, message: { role: 'user', content: '你好' } }) + NL;
// 一条会话:记录 + 命令行写的附属目录(subagents/、tool-results/、custom-title.json)
function seedSession(dir, sid) {
  put(join(dir, `${sid}.jsonl`), recLine(sid));
  put(join(dir, sid, 'subagents', 'agent-a1.jsonl'), recLine(sid));
  put(join(dir, sid, 'subagents', 'agent-a1.meta.json'), '{"agentType":"general-purpose"}');
  put(join(dir, sid, 'tool-results', 'toolu_01.txt'), 'long tool output');
  put(join(dir, sid, 'custom-title.json'), '{"title":"t"}');
}
// 目录下全部条目的相对路径,目录带尾部 /,符号链接不跟进;排序后比较
function listTree(root) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { out.push(`${relative(root, p)}/`); walk(p); } else out.push(relative(root, p));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}
// 删除后应有的清单:只少了 <编号>.jsonl 与整个 <编号>/
const without = (list, sid) => list.filter((p) => p !== `${sid}.jsonl` && !p.startsWith(`${sid}/`));
const git = (args, cwd) => {
  const r = spawnSync('git', ['-c', 'init.defaultBranch=main', '-c', 'user.name=r220', '-c', 'user.email=r220@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败:${r.stderr || r.error}`);
  return r.stdout;
};

try {
  // 0. 编号判定(从 fork.js 挪到 safe-path.js,正则逐字不变)
  eq([SESSION_UUID_RE.source, SESSION_UUID_RE.flags], ['^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', 'i'], '正则逐字同改前');
  ok(isSessionUuid(randomUUID()) && isSessionUuid(randomUUID().toUpperCase()), '小写、大写 UUID 都算');
  const u0 = randomUUID();
  eq(['memory', '', `${u0}x`, ` ${u0}`, `${u0}${NL}`, u0.replace(/-/g, ''), null, undefined, 123, [u0]].map(isSessionUuid), Array(10).fill(false),
    '其余都不算(含数组包着的 UUID:不做类型转换)');

  // U1 正常删除
  {
    const hash = 'r220-u1'; const dir = join(PROJECTS, hash);
    const sid = randomUUID(); const other = randomUUID();
    seedSession(dir, sid); seedSession(dir, other);
    put(join(dir, 'memory', 'MEMORY.md'), '# 记忆');
    put(join(dir, `${sid}.jsonl.bak`), recLine(sid));
    put(join(dir, `${sid}-near`, 'keep.txt'), 'near');
    const before = listTree(dir);
    eq(await del(sid, hash), { status: 200, body: { deleted: true } }, 'U1 删除成功');
    eq(listTree(dir), without(before, sid), 'U1 只少了记录文件与整个 <编号>/');
    ok(!existsSync(join(dir, sid)) && existsSync(join(dir, `${sid}.jsonl.bak`)) && existsSync(join(dir, `${other}.jsonl`))
      && existsSync(join(dir, other, 'subagents', 'agent-a1.jsonl')) && existsSync(join(dir, 'memory', 'MEMORY.md')),
    'U1 附属目录没了;.jsonl.bak、另一会话(含附属目录)、memory/ 都在');
  }

  // U2 同编号跨目录(实验 c1 的布局:git 主仓库与工作树对应的两个目录各一份)
  {
    const main = join(TMP, 'repo-main'); const wt = join(TMP, 'repo-wt');
    mkdirSync(main);
    git(['init', '-q'], main);
    git(['commit', '-q', '--allow-empty', '-m', 'init'], main);
    git(['worktree', 'add', '-q', wt], main);
    ok(git(['worktree', 'list', '--porcelain'], wt).includes(`worktree ${main}`), 'U2 前置:在工作树里 git worktree list 列得出主仓库');
    const hWt = projectDirNameOf(realpathSync(wt));
    const dMain = join(PROJECTS, projectDirNameOf(realpathSync(main))); const dWt = join(PROJECTS, hWt);
    const sid = randomUUID();
    seedSession(dMain, sid); seedSession(dWt, sid);
    const mainBefore = listTree(dMain);
    eq(await del(sid, hWt), { status: 200, body: { deleted: true } }, 'U2 删工作树目录那份');
    ok(!existsSync(join(dWt, `${sid}.jsonl`)) && !existsSync(join(dWt, sid)), 'U2 工作树目录的记录与附属目录都删了');
    eq(listTree(dMain), mainBefore, 'U2 主仓库目录那份完整');
    eq(await del(sid, hWt), { status: 404, body: { error: 'session not found' } }, 'U2 再删一次 404');
    eq(listTree(dMain), mainBefore, 'U2 再删一次之后主仓库那份仍完整');
    // 鉴别对照(实验 c1):当前目录那份已不在时,开发包 deleteSession(编号, { dir: 工作树 }) 会去删主仓库目录里那份。
    // 说明这个布局区分得出两种删法,也是路由不调用它的原因;开发包改了这一行为时这条与 U5 的版本号断言一起变红,复核后再改。
    assertIsolated();
    await deleteSession(sid, { dir: wt });
    ok(!existsSync(join(dMain, `${sid}.jsonl`)) && !existsSync(join(dMain, sid)), 'U2 对照:开发包在同一布局下删掉了主仓库目录那份');
  }

  // U3 只剩 <编号>/ 残留、没有记录文件
  {
    const hash = 'r220-u3'; const dir = join(PROJECTS, hash); const sid = randomUUID();
    put(join(dir, sid, 'subagents', 'agent-a1.jsonl'), recLine(sid));
    put(join(dir, sid, 'tool-results', 'toolu_01.txt'), 'x');
    const before = listTree(dir);
    eq(await del(sid, hash), { status: 404, body: { error: 'session not found' } }, 'U3 只剩附属目录残留 → 404');
    eq(listTree(dir), before, 'U3 残留原样');
  }

  // U4 编号不是 UUID 形态(memory)
  {
    const hash = 'r220-u4'; const dir = join(PROJECTS, hash);
    put(join(dir, 'memory.jsonl'), recLine('memory'));
    put(join(dir, 'memory', 'MEMORY.md'), '# 记忆');
    eq(await del('memory', hash), { status: 200, body: { deleted: true } }, 'U4 编号 memory 删除成功');
    eq(listTree(dir), ['memory/', 'memory/MEMORY.md'], 'U4 只删 memory.jsonl,同名 memory/ 原样');
  }

  // U5 对照开发包 deleteSession
  {
    let pkgDir = dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')));
    while (!existsSync(join(pkgDir, 'package.json')) && dirname(pkgDir) !== pkgDir) pkgDir = dirname(pkgDir);
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    eq([pkg.name, pkg.version], ['@anthropic-ai/claude-agent-sdk', '0.3.318'],
      'U5 已装开发包版本是 0.3.318;版本变了先人工复核 deleteSession 的删法(删哪些对象、按什么找目录),再改这里');
    const wsRoute = join(TMP, 'ws-route'); const wsSdk = join(TMP, 'ws-sdk');
    mkdirSync(wsRoute); mkdirSync(wsSdk);
    const hRoute = projectDirNameOf(realpathSync(wsRoute));
    const dRoute = join(PROJECTS, hRoute); const dSdk = join(PROJECTS, projectDirNameOf(realpathSync(wsSdk)));
    const sid = randomUUID(); const other = randomUUID();
    // 夹具只放命令行 / 开发包认得的对象与诱饵;.archived、.histbak-*、.bak-<时刻> 只有 CC-GUI 清理,不放
    for (const dir of [dRoute, dSdk]) {
      seedSession(dir, sid); seedSession(dir, other);
      put(join(dir, `${sid}.jsonl.bak`), recLine(sid));
      put(join(dir, 'memory', 'MEMORY.md'), '# 记忆');
      put(join(dir, `${sid}-near`, 'keep.txt'), 'near');
    }
    const before = listTree(dRoute);
    eq(listTree(dSdk), before, 'U5 前置:两份夹具相同');
    eq(await del(sid, hRoute), { status: 200, body: { deleted: true } }, 'U5 经路由删');
    assertIsolated();
    await deleteSession(sid, { dir: wsSdk });
    eq(listTree(dRoute), listTree(dSdk), 'U5 路由与开发包删后的清单相同');
    eq(listTree(dRoute), without(before, sid), 'U5 两边都只少了记录文件与整个 <编号>/');
  }

  // 另:大写 UUID 编号也删 <编号>/(UUID 形态不分大小写)。R228-SEC-1 起入口统一按小写定位,夹具文件名按命令行习惯用小写,
  // 这样在大小写敏感的磁盘上这条用例也成立(修复前在大小写敏感盘上按大写拼路径会找不到记录)。
  {
    const hash = 'r220-upper'; const dir = join(PROJECTS, hash); const sid = randomUUID();
    seedSession(dir, sid);
    eq(await del(sid.toUpperCase(), hash), { status: 200, body: { deleted: true } }, '大写 UUID 请求删除成功');
    eq(listTree(dir), [], '大写 UUID 请求的记录与附属目录都删了');
  }

  // R228-SEC-1:入口先把编号统一转小写再定位与清理——只有小写命名的记录与附属目录时,大写编号的请求也删得掉
  // (修前按大写拼文件路径找不到记录,回 404;只看记录文件在不在,别的会话不动)。
  {
    const hash = 'r220-upper-mixed'; const dir = join(PROJECTS, hash);
    const sid = randomUUID(); const other = randomUUID();
    seedSession(dir, sid); seedSession(dir, other); // 文件名与目录名都是小写
    const before = listTree(dir);
    eq(await del(sid.toUpperCase(), hash), { status: 200, body: { deleted: true } }, 'R228-SEC-1 大写编号删小写命名的会话');
    eq(listTree(dir), without(before, sid), 'R228-SEC-1 小写记录与附属目录都删了,另一会话不动');
    // 大小写不敏感的磁盘上文件层面看不出差别,再钉入口本身:删会话路由一开始把编号转小写,路由体内只经转小写后的变量使用
    // (进程表、登记表、回退点等按编号查的内存/目录在小写名下登记,用大写编号查会漏)。
    const sessionsSrc = readFileSync(new URL('../../server/routes/sessions.js', import.meta.url), 'utf8');
    const routeAt = sessionsSrc.indexOf("router.delete('/sessions/:sessionId'");
    ok(routeAt > 0, 'R228-SEC-1 找到删会话路由');
    const routeBody = sessionsSrc.slice(routeAt, sessionsSrc.indexOf('\n});', routeAt) + 4);
    ok(/const sid = (?:String\()?req\.params\.sessionId\)?\.toLowerCase\(\);/.test(routeBody), 'R228-SEC-1 删会话路由入口把 sessionId 转小写');
    eq((routeBody.match(/req\.params\.sessionId/g) || []).length, 1, 'R228-SEC-1 删会话路由体内只在转小写那一行读原始参数');
  }

  // 另:<编号>/ 删不掉(里面有去掉写权限的子目录)→ 仍 200;其后的附带清理照做;日志恰好一行、只含错误代码
  if (!(process.getuid && process.getuid() === 0)) {
    const hash = 'r220-locked'; const dir = join(PROJECTS, hash); const sid = randomUUID();
    seedSession(dir, sid);
    put(join(dir, sid, 'locked', 'inner.txt'), 'cannot be removed');
    const ts = Date.now() - 60_000; // 备份名里的时刻晚于清理时的当前时刻会被跳过,夹具取一分钟前
    const backups = [`${sid}.jsonl.histbak-${ts}-${randomBytes(12).toString('hex')}`, `${sid}.jsonl.histbak-${ts + 1}`, `${sid}.jsonl.bak-${ts + 2}`];
    for (const b of backups) put(join(dir, b), recLine(sid));
    put(join(dir, `${sid}.jsonl.archived`), '');
    put(join(SESSIONS_REG, `${sid}.json`), JSON.stringify({ sessionId: sid }));
    const from = warns.length;
    chmodSync(join(dir, sid, 'locked'), 0o555);
    let res;
    try { res = await del(sid, hash); } finally { chmodSync(join(dir, sid, 'locked'), 0o755); }
    eq(res, { status: 200, body: { deleted: true } }, '附属目录删不掉仍 200 {deleted:true}');
    ok(!existsSync(join(dir, `${sid}.jsonl`)) && existsSync(join(dir, sid, 'locked', 'inner.txt')), '记录文件已删,删不掉的文件留下');
    eq([`${sid}.jsonl.archived`, ...backups].filter((f) => existsSync(join(dir, f))), [], '.archived 与三种备份照常删掉');
    ok(!existsSync(join(SESSIONS_REG, `${sid}.json`)), 'sessions 登记照常删掉');
    const mine = warns.slice(from);
    const lines = mine.filter((l) => l.includes('附属目录'));
    eq(lines.length, 1, `附属目录删不掉只记一行日志:${JSON.stringify(mine)}`);
    const code = lines[0].slice(lines[0].lastIndexOf(':') + 1);
    ok(/^E[A-Z0-9_]+$/.test(code), `日志末尾是错误代码:${lines[0]}`);
    ok(!mine.some((l) => l.includes(TMP) || l.includes(sid)), '这次删除的日志里没有路径与编号');
  }
} finally {
  server.close();
}
console.log(`check-r220-session-delete: ${passed} 项通过`);
process.exit(0);
