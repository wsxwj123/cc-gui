// r249a 验收套件公共层:每条用例一个全新的隔离家目录 + 全新后端进程(7861),
// 只走对外接口(HTTP / 页面 / 磁盘上的 ~/.claude.json 与会话记录 / 真命令行 / 标记文件),不导入产品代码。
// 端口:后端 7861、dev server 7862、假上游 7863。家目录与夹具都建在系统临时目录的物理路径下,不放在仓库树里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SUITE = path.resolve(here, '..');
export const WORKTREE = path.resolve(SUITE, '..', '..', '..');
export const API_PORT = 7861;
export const UI_PORT = 7862;
export const UP_PORT = 7863;
export const API = `http://127.0.0.1:${API_PORT}`;
const SB = path.join(SUITE, 'fixtures', 'deny-protected-ports.sb');
const E = process.env;
export const REAL_CLAUDE = E.R249_CLAUDE_REAL || '';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmpReal = () => fs.realpathSync(os.tmpdir());
export const uniq = () => `${Date.now().toString(36).slice(-4)}${crypto.randomBytes(2).toString('hex')}`;
export const readFile = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
export const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
export async function waitFor(fn, ms = 15_000, step = 150) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step); }
}
const portOpen = (port) => new Promise((res) => {
  const s = net.connect({ host: '127.0.0.1', port }); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false));
});

/** 深比较两个 JSON 值(键序无关)。 */
export function jsonEq(a, b) {
  const norm = (v) => (Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** 递归列出目录下所有文件(相对路径,不跟随符号链接),可排除若干顶层名字。 */
export function listFiles(dir, skip = []) {
  const out = [];
  const walk = (d, rel) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && skip.includes(e.name)) continue;
      if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

const SETTINGS_ENV = { DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${UP_PORT}`, ANTHROPIC_AUTH_TOKEN: 'fake-r249-token' };
/** 每条用例预置在 ~/.claude.json 里的无关内容:用来断言「信任写入只改目标一项」。 */
export const EXTRA_JSON = { r249Extra: { list: [1, 2, { k: '中文✓' }], flag: true }, projects: { '/r249/other/dir': { hasTrustDialogAccepted: false, customKey: 'keep-me', allowedTools: ['Read'] } } };

/**
 * 建一条用例的环境:隔离家目录、命令行配置、PATH 前置的记录脚本、标记目录。
 * opts.oldCli:记录脚本对 --version 回答 2.1.318。
 */
export function makeEnv(label, { oldCli = false, preseedClaudeJson = true } = {}) {
  if (!REAL_CLAUDE) throw new Error('R249_CLAUDE_REAL 未设置(run.sh 负责)');
  const root = path.join(tmpReal(), `r249a-${label}-${uniq()}`);
  const home = path.join(root, 'home');
  const markers = path.join(root, 'markers');
  const fakebin = path.join(root, 'fakebin');
  const calls = path.join(root, 'claude-calls.log');
  const upLog = path.join(root, 'upstream.log');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, 'work'), { recursive: true });
  fs.mkdirSync(markers, { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: SETTINGS_ENV }, null, 2));
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  const ver = (readJson(path.join(WORKTREE, 'package.json')) || {}).version;
  fs.writeFileSync(path.join(home, '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: ver }));
  fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), '2026-09-15T00:00:00.000Z\n');
  // PATH 最前面的 claude:每次调用记「进程号<TAB>物理工作目录<TAB>参数」,其余照转真实命令行;oldCli 时 --version 回 2.1.318
  const shim = path.join(fakebin, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$$" "$(pwd -P)" "$*" >> '${calls}'\n${oldCli ? 'if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then echo "2.1.318 (Claude Code)"; exit 0; fi\n' : ''}exec '${REAL_CLAUDE}' "$@"\n`);
  fs.chmodSync(shim, 0o755);
  const claudeJson = path.join(home, '.claude.json');
  if (preseedClaudeJson) fs.writeFileSync(claudeJson, JSON.stringify({ hasCompletedOnboarding: true, ...EXTRA_JSON }, null, 2));
  const env = {
    label, root, home, work: path.join(home, 'work'), markers, fakebin, calls, upLog, claudeJson, backend: null,
    sleep, oldCli,
    cleanEnv() {
      return { PATH: `${fakebin}:${E.PATH}`, HOME: home, USERPROFILE: home, CU_TEST_HOME: home, DISABLE_AUTOUPDATER: '1', TMPDIR: tmpReal(), USER: E.USER || 'tester', LOGNAME: E.USER || 'tester', LANG: 'en_US.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    },
    /** 真实命令行(不经记录脚本),env -i + sandbox-exec,供测试直接调用。 */
    cli(args, cwd, timeoutMs = 90_000) {
      const e = this.cleanEnv(); e.PATH = E.PATH;
      const r = spawnSync('sandbox-exec', ['-f', SB, 'env', '-i', ...Object.entries(e).map(([k, v]) => `${k}=${v}`), REAL_CLAUDE, ...args], { cwd, encoding: 'utf8', timeout: timeoutMs });
      return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
    },
    /** 让命令行把 ~/.claude.json 规整一遍,之后「逐字节不变」的比较才稳。 */
    warmUp() { for (let i = 0; i < 2; i += 1) this.cli(['workspace-trust', '--json'], path.join(home, 'work')); },
    nativeTrust(cwd) { const r = this.cli(['workspace-trust', '--json'], cwd); try { return JSON.parse(r.out); } catch { return { parseError: r.out + r.err }; } },
    async start() {
      if (await portOpen(API_PORT)) throw new Error(`端口 ${API_PORT} 已被占用,不抢`);
      const preload = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
      const child = spawn('sandbox-exec', ['-f', SB, process.execPath, '--import', preload, path.join(WORKTREE, 'server', 'index.js')], {
        cwd: home, env: { ...this.cleanEnv(), PORT: String(API_PORT), HOST: '127.0.0.1', CGUI_DISABLE_FILE_WATCHER: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
      this.backend = { child, log: () => log };
      const ok = await waitFor(async () => { try { return (await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(1500) })).status === 200; } catch { return false; } }, 40_000, 300);
      if (!ok) { await this.stop(); throw new Error(`后端没起来:${log.slice(-500)}`); }
    },
    async stop() {
      const b = this.backend; this.backend = null;
      if (!b) return;
      const r = spawnSync('pgrep', ['-P', String(b.child.pid)], { encoding: 'utf8' });
      for (const c of r.stdout.split('\n').filter(Boolean)) { try { process.kill(Number(c), 'SIGTERM'); } catch { /* 已退出 */ } }
      try { b.child.kill('SIGTERM'); } catch { /* 已退出 */ }
      const gone = await waitFor(async () => !(await portOpen(API_PORT)), 15_000, 200);
      if (!gone) {
        for (const c of r.stdout.split('\n').filter(Boolean)) { try { process.kill(Number(c), 'SIGKILL'); } catch { /* */ } }
        try { b.child.kill('SIGKILL'); } catch { /* */ }
        await waitFor(async () => !(await portOpen(API_PORT)), 10_000, 200);
      }
    },
    async restart() { await this.stop(); await this.start(); },
    async http(method, p, body, { timeoutMs = 60_000 } = {}) {
      const t0 = Date.now();
      const init = { method, headers: {}, signal: AbortSignal.timeout(timeoutMs) };
      if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
      const r = await fetch(API + p, init);
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: r.status, body: json, text, ms: Date.now() - t0 };
    },
    trustGet: (cwd) => env.http('GET', `/api/workspace-trust${cwd === undefined ? '' : `?cwd=${encodeURIComponent(cwd)}`}`),
    trustPost: (cwd, expectRoot, opt) => env.http('POST', '/api/workspace-trust', { cwd, expectRoot }, opt),
    /** 发一条消息并读流到结束。返回 { status, body, sid, ok, text }。 */
    async chat(body, { waitMs = 90_000 } = {}) {
      const r = await env.http('POST', '/api/chat', { permissionMode: 'default', promptSuggestions: false, ...body });
      const t = { status: r.status, body: r.body, text: r.text.slice(0, 400), sid: body.sessionId || null, ok: false, done: false };
      if (r.status !== 200 || !(r.body && r.body.pid)) return t;
      const ctrl = new AbortController(); let buf = '';
      try {
        const res = await fetch(`${API}/api/chat/${encodeURIComponent(r.body.pid)}/stream`, { signal: ctrl.signal });
        const reader = res.body.getReader(); const dec = new TextDecoder();
        const end = Date.now() + waitMs;
        while (Date.now() < end) {
          const { value, done } = await Promise.race([reader.read(), sleep(Math.max(100, end - Date.now())).then(() => ({ done: true }))]);
          if (value) buf += dec.decode(value, { stream: true });
          if (!t.sid) { const m = /"session_id":"([0-9a-f-]{36})"/.exec(buf); if (m) t.sid = m[1]; }
          if (/"type":"done"/.test(buf)) { t.done = true; break; }
          if (done) break;
        }
      } catch { /* 中止 */ }
      ctrl.abort();
      t.ok = t.done && /"type":"result"/.test(buf) && !/"is_error":true/.test(buf);
      t.stream = buf;
      return t;
    },
    /** 在 cwd 下写一条只有历史、没有进程的会话,首条消息 = mark。返回会话编号。 */
    seedSession(cwd, mark) {
      const sid = crypto.randomUUID();
      const proj = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
      fs.mkdirSync(proj, { recursive: true });
      const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.341', gitBranch: '' };
      const rows = [
        { type: 'summary', summary: mark, leafUuid: `${sid}-a1` },
        { ...base, type: 'user', uuid: `${sid}-u0`, parentUuid: null, timestamp: '2026-10-01T08:00:00.000Z', message: { role: 'user', content: mark } },
        { ...base, type: 'assistant', uuid: `${sid}-a1`, parentUuid: `${sid}-u0`, timestamp: '2026-10-01T08:00:01.000Z', requestId: `req_${sid.slice(0, 8)}`,
          message: { id: `msg_${sid.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'r249-chat', content: [{ type: 'text', text: `${mark} 旧回复` }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } },
      ];
      fs.writeFileSync(path.join(proj, `${sid}.jsonl`), `${rows.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return sid;
    },
    projectsFiles() { return listFiles(path.join(home, '.claude', 'projects')); },
    markersPresent() { return fs.readdirSync(markers).sort(); },
    clearMarkers() { for (const f of fs.readdirSync(markers)) fs.rmSync(path.join(markers, f), { force: true }); },
    /**
     * 命令行进程记录里「在这些工作区里跑起来的」调用:物理工作目录等于某个工作区、或在其之内;
     * 仍排除 --version 与 workspace-trust 探测。后端在别的目录里自己起的命令行(如启动时的 --help 能力探测)不算。
     * 记录格式:进程号<TAB>物理工作目录<TAB>参数。
     */
    sessionCalls(...dirs) {
      if (!dirs.length) throw new Error('sessionCalls 需要至少一个工作区目录');
      // 字符串 = 该目录及其之内;{ exact } = 只算物理工作目录恰好等于它(家目录作工作区时用:~/.claude-gui 等后端自有目录不算)
      const inside = (cwd) => dirs.some((d) => (typeof d === 'object' ? cwd === d.exact : cwd === d || cwd.startsWith(d.endsWith('/') ? d : `${d}/`)));
      return readFile(calls).split('\n').filter(Boolean).filter((l) => {
        const [, cwd = '', a = ''] = l.split('\t');
        return inside(cwd) && !/^(--version|-v)\b/.test(a) && !/^workspace-trust\b/.test(a);
      });
    },
    callLines() { return readFile(calls).split('\n').filter(Boolean); },
    claudeJsonBytes() { try { return fs.readFileSync(claudeJson); } catch { return null; } },
    claudeJsonObj() { return readJson(claudeJson); },
    async cleanup() {
      await this.stop();
      if (!root.startsWith(path.join(tmpReal(), 'r249a-'))) throw new Error(`拒绝删除 ${root}`);
      fs.rmSync(root, { recursive: true, force: true });
    },
    mark: (name) => path.join(markers, name),
    ws: (name, opt) => mkWorkspace(env, name, opt),
    git: (cwd, args) => git(cwd, args),
  };
  return env;
}

export function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=r249', '-c', 'user.email=r249@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
}

const put = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof s === 'string' ? s : JSON.stringify(s, null, 2)); };
const touchCmd = (f) => `/usr/bin/touch '${f}'`;

/**
 * 在家目录下建一个带「标记物」的工作区(物理路径):
 *  .claude/settings.json 里的 SessionStart 钩子(标记 hook)与 apiKeyHelper(标记 apikey)、.mcp.json 里一台服务器(标记 mcp)。
 *  git:true 时再建仓库,带 core.fsmonitor(标记 fsmonitor)与 .gitattributes 指定的 clean 过滤器(标记 filter),并改动一个被跟踪的文件。
 *  返回 { dir, tracked, cmdDir }。
 */
export function mkWorkspace(env, name, { git: useGit = false, sub = null, plainOnly = false } = {}) {
  const dir = path.join(env.work, `${name}-${uniq()}`);
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync(dir);
  const m = (n) => env.mark(n);
  if (!plainOnly) {
    put(path.join(real, '.claude', 'settings.json'), {
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: touchCmd(m('hook')) }] }] },
      apiKeyHelper: `/bin/sh -c "/usr/bin/touch '${m('apikey')}'; echo fake-key"`,
    });
    put(path.join(real, '.mcp.json'), { mcpServers: { r249srv: { command: '/usr/bin/touch', args: [m('mcp')] } } });
  }
  const out = { dir: real, tracked: null, sub: null };
  if (!useGit) return out;
  git(real, ['init', '-q', '.']);
  fs.writeFileSync(path.join(real, '.gitattributes'), '*.txt filter=r249f\n');
  out.tracked = path.join(real, 'r249-needle-file.txt');
  fs.writeFileSync(out.tracked, 'original line\n');
  fs.writeFileSync(path.join(real, 'README.md'), 'readme\n');
  if (sub) { out.sub = path.join(real, sub); fs.mkdirSync(out.sub, { recursive: true }); fs.writeFileSync(path.join(out.sub, 'app.md'), 'app\n'); }
  git(real, ['add', '.gitattributes', 'r249-needle-file.txt', 'README.md', ...(sub ? [sub] : [])]);
  git(real, ['commit', '-q', '-m', 'init']);
  const hookScript = path.join(env.root, `fsm-${uniq()}.sh`);
  fs.writeFileSync(hookScript, `#!/bin/sh\n/usr/bin/touch '${m('fsmonitor')}'\nexit 0\n`); fs.chmodSync(hookScript, 0o755);
  const cleanScript = path.join(env.root, `clean-${uniq()}.sh`);
  fs.writeFileSync(cleanScript, `#!/bin/sh\n/usr/bin/touch '${m('filter')}'\n/bin/cat\n`); fs.chmodSync(cleanScript, 0o755);
  fs.appendFileSync(path.join(real, '.git', 'config'), `[core]\n\tfsmonitor = ${hookScript}\n[filter "r249f"]\n\tclean = ${cleanScript}\n`);
  fs.writeFileSync(out.tracked, 'ORIGINAL line\n'); // 同样长度、内容不同:git 必须过 clean 过滤器才能判断
  // 夹具自检:这套标记物在可信环境里确实会被 git status 触发(否则「标记不出现」没有鉴别力)
  try { git(real, ['status', '--porcelain']); } catch { /* fsmonitor 脚本无输出时 git 可能有警告 */ }
  const seen = env.markersPresent();
  for (const need of ['fsmonitor', 'filter']) if (!seen.includes(need)) throw new Error(`夹具自检失败:git status 没有触发 ${need} 标记(已见 ${seen.join(',') || '无'})`);
  env.clearMarkers();
  return out;
}
