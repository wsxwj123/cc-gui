// r249a:扫描 server/ 下绕过统一入口起命令行或起 git 的直接调用(排除 *.local.*)。
// 起命令行统一经 services/launch-gate.js(cliQuery / cliSpawnOptions / assertCliCwd);起 git 统一经 gitIn。
// 唯一例外:services/workspace-trust.js 直接在工作区里起信任探测子命令 `workspace-trust --json`(2.1.341 起不执行目录里的东西)。
// 不带工作区的命令行调用(--version、--help、更新命令)一律在 CC-GUI 自有空目录起(utils/own-empty-dir.js)。
// 用 node:test 写;直接 `node tests/unit/check-r249a-launch-gate-scan.mjs` 运行,任一用例失败时退出码为 1(与其他 check-*.mjs 一致)。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server');
function listJs(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'assets') out.push(...listJs(p)); continue; }
    if (/\.(m?js|cjs)$/.test(e.name) && !e.name.includes('.local.')) out.push(p);
  }
  return out;
}
// 注释不算调用:去掉块注释与行注释(行首或空白之后的 //,不碰字符串里的网址)
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|\s)\/\/.*$/, '$1')).join('\n');
const files = listJs(SERVER).map((f) => { const src = fs.readFileSync(f, 'utf8'); return { rel: path.relative(SERVER, f).split(path.sep).join('/'), src, code: stripComments(src) }; });
const src = (rel) => files.find((f) => f.rel === rel)?.src || '';
const hits = (re, allow) => files.filter((f) => !allow.includes(f.rel) && re.test(f.code)).map((f) => f.rel);

test('开发包的 query 只经 cliQuery 调用(各文件保留自己的导入,单测替身照常生效)', () => {
  const bad = [];
  for (const f of files) {
    if (f.rel === 'services/launch-gate.js') continue;
    const m = f.code.match(/import\s*\{([^}]*)\}\s*from\s*['"]@anthropic-ai\/claude-agent-sdk['"]/);
    const spec = m && m[1].split(',').map((x) => x.trim()).find((x) => /^query(\s+as\s+\w+)?$/.test(x));
    if (!spec) continue;
    const alias = spec.split(/\s+as\s+/)[1] || 'query';
    const body = f.code.replace(m[0], '');
    if (new RegExp(`(?<![\\w.$])${alias}\\s*\\(`).test(body)) bad.push(`${f.rel}: 直接调用 ${alias}(`);
    if (!body.includes(`cliQuery(p, ${alias})`)) bad.push(`${f.rel}: 没经 cliQuery`);
  }
  assert.deepEqual(bad, []);
  assert.match(src('services/launch-gate.js'), /export function cliQuery\(params, queryImpl = sdkQuery\) \{[\s\S]*?assertCliCwd\(options\.cwd\);[\s\S]*?return queryImpl\(/);
});

test('git 只经 gitIn 起', () => {
  const re = /\b(execFile|execFileP|execFileSync|spawn|spawnSync|exec|execSync)\(\s*['"]git['"]/;
  assert.deepEqual(hits(re, ['services/launch-gate.js']), []);
});

test('git 不经变量绕开 gitIn:字面量 git 只出现在已审过的工具探测文件里,也不赋给变量或参数默认值(安全审查建议 4)', () => {
  // env-scanner、version-check 探测 git 是否安装与版本:比较工具名、按名起 --version,不带工作区 cwd;
  // utils/perm-shared.js 仅做静态 Bash 命令词法分析(列出 'git' 命令名以识别只读/危险子命令),不含任何子进程调用。新文件出现字面量 git 要先审
  assert.deepEqual(hits(/(['"`])git\1/, ['services/launch-gate.js', 'utils/env-scanner.js', 'routes/version-check.js', 'utils/perm-shared.js']), []);
  // `x = 'git'`、`(cmd = 'git')` 之类;比较(=== / !==)不算
  assert.deepEqual(hits(/(?:^|[^=!<>])=\s*(['"`])git\1/m, ['services/launch-gate.js']), []);
});

test('整包导入、动态导入开发包的写法不调 .query;包名只出现在静态导入与已审过的动态导入里(安全审查建议 4)', () => {
  const PKG_LIT = /(['"`])@anthropic-ai\/claude-agent-sdk\1/g;
  const NS = /import\s*\*\s*as\s+[\w$]+\s+from\s*(['"])@anthropic-ai\/claude-agent-sdk\1/;
  const DYN = /\bimport\s*\(\s*(['"`])@anthropic-ai\/claude-agent-sdk\1\s*\)/g;
  const QUERY = /\.\s*query\s*\(|\[\s*(['"`])query\1\s*\]/;
  const bad = [];
  for (const f of files) {
    if (f.rel === 'services/launch-gate.js') continue;
    const dyn = f.code.match(DYN) || [];
    if ((NS.test(f.code) || dyn.length) && QUERY.test(f.code)) bad.push(`${f.rel}: 整包或动态导入开发包,又有 .query 调用`);
    // 去掉静态导入的 from '包名' 与动态导入后,包名字面量还在:赋给变量再导入、createRequire 载入之类
    const rest = f.code.replace(/from\s*(['"])@anthropic-ai\/claude-agent-sdk\1/g, '').replace(DYN, '');
    if (PKG_LIT.test(rest)) bad.push(`${f.rel}: 包名字面量出现在导入语句以外`);
    PKG_LIT.lastIndex = 0;
  }
  assert.deepEqual(bad, []);
  // 动态导入开发包只在读会话历史处(getSessionMessages 等,不起会话);新增要先审
  assert.deepEqual(files.filter((f) => /\bimport\s*\(\s*(['"`])@anthropic-ai\/claude-agent-sdk\1\s*\)/.test(f.code)).map((f) => f.rel),
    ['services/session-reader.js']);
});

test('子进程方式起命令行:claudeSpawn 第一步过 cliSpawnOptions', () => {
  assert.match(src('routes/chat.js'), /export function claudeSpawn\(args, opts\) \{\n\s*opts = cliSpawnOptions\(opts\);/);
});

test('伪终端只在远程控制(起命令行前过 assertCliCwd)与内置终端(用户自己的 shell)里起', () => {
  assert.deepEqual(hits(/\bpty\.spawn\(/, ['routes/remote-control.js', 'routes/terminal.js']), []);
  assert.match(src('routes/remote-control.js'), /assertCliCwd\(dir\);[^\n]*\n\s*const pty = await loadPty\(\);/);
});

test('claudeCommand / claudeExecSpec 的调用点:只许 --version / --help,或已审过的几处', () => {
  const reviewed = {
    'utils/claude-resolver.js': null, // 定义处
    'services/workspace-trust.js': /claudeExecSpec\(bin, \['workspace-trust', '--json'\]\)/, // 信任探测(唯一例外)
    'routes/mcp.js': /cwd: ownEmptyDir\(\)[\s\S]*cwd: ownEmptyDir\(\)/, // mcp 子命令固定在自有空目录
    'computer-use/cu-legacy-migration.js': /cwd: ownEmptyDir\(\)/, // r250:旧用户级登记迁移的 mcp remove 子命令,同样固定在自有空目录
    'routes/remote-control.js': /assertCliCwd\(dir\)/,
  };
  const bad = [];
  for (const f of files) {
    const calls = f.code.match(/\b(claudeCommand|claudeExecSpec)\([^)]*\)/g) || [];
    for (const c of calls) {
      if (/\[\s*['"]--(version|help)['"]\s*\]\)$/.test(c)) continue;
      if (/^claude(Command|ExecSpec)\((args|file|bin|b|p|key|claudePath)(, args = \[\], platform = process\.platform)?\)$/.test(c) && f.rel === 'utils/claude-resolver.js') continue;
      if (Object.hasOwn(reviewed, f.rel)) continue;
      bad.push(`${f.rel}: ${c}`);
    }
  }
  assert.deepEqual(bad, []);
  for (const [rel, re] of Object.entries(reviewed)) if (re) assert.match(src(rel), re, rel);
});

test('开发包会话不分设置来源一律检查工作目录(主会话定稿补充第 1 条:没有按设置来源或 strict 放行的分支)', () => {
  const lg = src('services/launch-gate.js');
  assert.doesNotMatch(lg, /queryNeedsTrust/);
  assert.match(lg, /export function cliQuery\(params, queryImpl = sdkQuery\) \{\n\s*const options = \{ \.\.\.\(params\?\.options \|\| \{\}\) \};\n\s*if \(!options\.cwd\) options\.cwd = ownEmptyDir\(\);\n\s*assertCliCwd\(options\.cwd\);\n\s*return queryImpl\(/);
});

test('要在工作区里起内部进程的入口先过异步信任判定(未信任回 403,不起进程)', () => {
  const sh = files.find((f) => f.rel === 'routes/session-history.js')?.code || '';
  const probe = sh.slice(sh.indexOf('async function probeRewind('));
  assert.ok(probe.indexOf('await workspaceTrustGate(probeCwd)') > 0 && probe.indexOf('await workspaceTrustGate(probeCwd)') < probe.indexOf('probeGate.probe('), '回退校验进程');
  const fr = files.find((f) => f.rel === 'routes/file-rewind.js')?.code || '';
  const ex = fr.slice(fr.indexOf('async function withExecutor('));
  assert.ok(ex.indexOf('await d.trustGate(cwd)') > 0 && ex.indexOf('await d.trustGate(cwd)') < ex.indexOf('d.sideRewind('), '文件还原的续接进程');
});

test('起命令行的子进程不以家目录为工作目录(家目录未必已信任;不需要工作区的放到 CC-GUI 自有空目录)', () => {
  assert.deepEqual(hits(/\bclaudeSpawn\([^;]*?\bcwd:\s*(homedir\(\)|os\.homedir\(\)|HOME)\b/, []), []);
});

test('git 写操作接口:未信任回 403 的判定在该接口任何 git 调用之前', () => {
  const code = (rel) => files.find((f) => f.rel === rel)?.code || '';
  const handler = (rel, head) => {
    const c = code(rel);
    const i = c.indexOf(head);
    assert.ok(i >= 0, `${rel} 找不到 ${head}`);
    const j = c.indexOf('\nrouter.', i + head.length);
    return c.slice(i, j > 0 ? j : undefined);
  };
  const firstGit = (body) => Math.min(...[/\bgitIn\(/, /\bfindGitRoot\(/, /\brequireWorktree\(/].map((re) => { const m = re.exec(body); return m ? m.index : Infinity; }));
  for (const [rel, head] of [
    ['routes/worktree.js', "router.post('/worktree', "],
    ['routes/worktree.js', "router.delete('/worktree', "],
    ['routes/git.js', "router.post('/git/init', "],
    ['routes/file-changes.js', "router.post('/file/revert', "],
  ]) {
    const body = handler(rel, head);
    const gate = body.indexOf('await workspaceTrustGate(');
    assert.ok(gate > 0 && gate < firstGit(body), `${head}:信任判定在第一个 git 调用之前`);
  }
  // 写操作(提交、合并)与只读的提交列表、脏文件清单(r249a 第三轮:未信任回 403,不再在 gitIn 处被拒、回 500)
  for (const head of ["router.post('/worktree/commit', ", "router.post('/worktree/merge', ", "router.get('/worktree/commits', ", "router.get('/worktree/dirty', "]) {
    assert.match(handler('routes/worktree.js', head), /const ctx = await requireWorktree\(req, res, \{ needTrust: true \}\);/, `${head}:经 requireWorktree 先判信任`);
  }
  const rw = code('routes/worktree.js');
  const fn = rw.slice(rw.indexOf('async function requireWorktree('));
  const gate = fn.indexOf('await workspaceTrustGate(cwd)');
  assert.ok(gate > 0 && gate < fn.indexOf('findGitRoot(') && gate < fn.indexOf('gitIn('), 'requireWorktree:needTrust 时判定在 git 调用之前');
});

test('不给工作目录的命令行一律落到 CC-GUI 自有空目录', () => {
  const lg = src('services/launch-gate.js');
  assert.match(lg, /export function cliSpawnOptions\(opts\) \{[\s\S]*?if \(!o\.cwd\) o\.cwd = ownEmptyDir\(\);[\s\S]*?assertCliCwd\(o\.cwd\);/);
  assert.match(lg, /if \(!options\.cwd\) options\.cwd = ownEmptyDir\(\);/);
});

test('不带工作区的命令行调用(--version、--help、更新命令)在 CC-GUI 自有空目录起,不在后端进程的工作目录起(主会话定稿补充第 1 条)', () => {
  const bad = [];
  let seen = 0;
  for (const f of files) {
    const re = /\bclaude(?:Command|ExecSpec)\([^)]*\[\s*['"]--(?:version|help)['"]\s*\]\)/g;
    for (let m = re.exec(f.code); m; m = re.exec(f.code)) {
      seen += 1;
      if (!/cwd: ownEmptyDir\(\)/.test(f.code.slice(m.index, m.index + 400))) bad.push(`${f.rel}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(seen >= 6, `夹具自检:应扫到 cli-check、version-check、claude-resolver、workspace-trust 与 --help 探测两处,实际 ${seen}`);
  assert.match(src('routes/version-check.js'), /child = spawn\(cmd, \{ shell: true, env, detached: process\.platform !== 'win32', cwd: ownEmptyDir\(\) \}\);/, '更新命令');
  // 小模块只依赖 node 内置模块;底层模块直接导入它,不经统一入口(launch-gate → workspace-trust → claude-resolver 会循环导入)
  const own = files.find((f) => f.rel === 'utils/own-empty-dir.js')?.code || '';
  const imports = [...own.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((x) => x[1]);
  assert.ok(imports.length > 0 && imports.every((x) => x.startsWith('node:')), `own-empty-dir.js 的导入:${imports.join(', ')}`);
  for (const rel of ['utils/claude-resolver.js', 'utils/prompt-cache-env.js', 'routes/cli-check.js', 'routes/version-check.js', 'services/workspace-trust.js', 'services/launch-gate.js']) {
    assert.match(src(rel), /import \{ ownEmptyDir \} from '\.{1,2}\/(utils\/)?own-empty-dir\.js';/, rel);
  }
  assert.doesNotMatch(src('services/launch-gate.js'), /from '\.\/native-catalog\.js'/, '统一入口不再导入清单模块');
});
