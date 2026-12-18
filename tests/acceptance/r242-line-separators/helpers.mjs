// r242-line-separators 用例的夹具与后端启停:只通过后端 HTTP、会话文件与真实命令行交互,不 import 产品代码。
// 行分隔符 U+2028 / 段分隔符 U+2029 一律用 String.fromCharCode 生成,源码里不出现原始字符与反斜杠 u 转义。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pretrustWorkspace } from '../pretrust.mjs';

export const REPO = process.env.R242_REPO || path.resolve(import.meta.dirname, '../../..');
export const PORT = Number(process.env.R242_PORT || 7791);
export const UP_PORT = Number(process.env.R242_UP_PORT || 7792);
for (const p of [PORT, UP_PORT]) {
  if ([6677, 6689, 6710, 8788, 8789, 8798, 8799].includes(p)) throw new Error(`拒绝端口 ${p}`);
}
export const BASE = `http://127.0.0.1:${PORT}`;
export const LS = String.fromCharCode(0x2028);
export const PS = String.fromCharCode(0x2029);
export const NL = String.fromCharCode(10);
export const CRLF = String.fromCharCode(13, 10);
export const HALF1 = '前半段文字';
export const HALF2 = '后半段文字';

export const dirNameOf = (realPath) => realPath.replace(/[^A-Za-z0-9]/g, '-');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

export function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r242-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ws'), { recursive: true });
  return { root, home };
}

/** 工作区放在系统临时目录的物理路径下(不在项目目录树下) */
export function newWorkspace(ctx, name) {
  const W = path.join(ctx.root, 'ws', name);
  fs.mkdirSync(W, { recursive: true });
  const real = fs.realpathSync(W);
  pretrustWorkspace(ctx.home, real); // r249c:工作区登记为已信任(隔离家目录的 .claude.json;假命令行与真实命令行的 workspace-trust 都读这份记录)
  return { W: real, hash: dirNameOf(real) };
}

export function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^ANTHROPIC_/.test(k) || k === 'CLAUDE_CODE_OAUTH_TOKEN' || k === 'CGUI_ENABLE_LOCAL_ROUTES') continue;
    if (/^(http|https|all)_proxy$/i.test(k)) continue;
    env[k] = v;
  }
  return Object.assign(env, extra);
}

/** 起隔离后端,返回 { stop() }。收尾只杀自己记录的 pid。 */
export async function startBackend(home, logFile) {
  const env = cleanEnv({
    HOME: home, USERPROFILE: home, CU_TEST_HOME: home, PORT: String(PORT),
    CGUI_DISABLE_FILE_WATCHER: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
  const log = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath,
    ['--import', path.join(REPO, 'tests/unit/q8-helpers/cu-preload.mjs'), path.join(REPO, 'server/index.js')],
    { cwd: REPO, env, stdio: ['ignore', log, log] });
  const pid = child.pid;
  let exited = false;
  child.on('exit', () => { exited = true; });
  const stop = async () => {
    if (exited) return;
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
    for (let i = 0; i < 20 && !exited; i++) await sleep(250);
    if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  };
  for (let i = 0; i < 240; i++) {
    if (exited) throw new Error(`后端提前退出,日志 ${logFile}`);
    try { const r = await fetch(`${BASE}/api/health`); if (r.status === 200) return { pid, stop }; } catch { /* 还没起来 */ }
    await sleep(250);
  }
  await stop();
  throw new Error(`后端 60 秒内未就绪,日志 ${logFile}`);
}

// ---------------- 合成会话 ----------------
let tsCounter = Date.parse('2026-01-01T00:00:00Z');
const nextTs = () => { tsCounter += 1000; return new Date(tsCounter).toISOString(); };

/**
 * 6 条记录的对话链:
 *  1 用户提问 / 2 助手工具调用 / 3 用户侧工具结果(文字 = 前半 + sep + 后半) / 4 助手答复 / 5 用户提问 / 6 助手答复。
 * sep 为空串时第 3 条用普通空格代替(对照夹具)。
 */
export function buildChain({ W, sid, sep, bigFill = 0 }) {
  const toolId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const base = (parent) => ({ uuid: randomUUID(), parentUuid: parent, sessionId: sid, cwd: W, timestamp: nextTs(), isSidechain: false, userType: 'external', version: '2.1.331' });
  const usage = { input_tokens: 11, output_tokens: 7 };
  const asst = (parent, content, stop) => ({ type: 'assistant', ...base(parent), message: { id: `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content, stop_reason: stop, usage } });
  const user = (parent, content) => ({ type: 'user', ...base(parent), message: { role: 'user', content } });
  const filler = bigFill > 0 ? 'x'.repeat(bigFill) : '';
  const toolText = `${HALF1}${sep || ' '}${HALF2}${filler}`;
  const r1 = user(null, '第一条提问');
  const r2 = asst(r1.uuid, [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], 'tool_use');
  const r3 = user(r2.uuid, [{ type: 'tool_result', tool_use_id: toolId, content: toolText }]);
  const r4 = asst(r3.uuid, [{ type: 'text', text: '第四条答复' }], 'end_turn');
  const r5 = user(r4.uuid, '第五条提问');
  const r6 = asst(r5.uuid, [{ type: 'text', text: '第六条答复' }], 'end_turn');
  return { recs: [r1, r2, r3, r4, r5, r6], toolText };
}

/** 写会话文件;lines 为字符串数组(已序列化)。返回文件路径 */
export function writeLines(home, hash, sid, lines, { eol = NL, finalEol = true } = {}) {
  const dir = path.join(home, '.claude', 'projects', hash);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, lines.join(eol) + (finalEol ? eol : ''));
  return file;
}
/** 写盘并读回确认:带 sep 的夹具里 sep 以原始字符出现在文件里,且该行仍是同一行(JSON.stringify 不转义它们) */
export function writeChain(home, hash, sid, recs, opts = {}, sepChar = '') {
  const file = writeLines(home, hash, sid, recs.map((r) => JSON.stringify(r)), opts);
  const raw = fs.readFileSync(file, 'utf8');
  if (sepChar) {
    if (!raw.includes(sepChar)) throw new Error('夹具自检失败:分隔符没有以原始字符写进文件');
    if (raw.split(opts.eol || NL).filter((l) => l.includes(sepChar)).length !== 1) throw new Error('夹具自检失败:分隔符应只出现在一行里');
  }
  return file;
}
/** 按 \n 切行读回(与命令行同口径) */
export const readRecords = (file) => fs.readFileSync(file, 'utf8').split(NL).filter((l) => l !== '').map((l) => JSON.parse(l));

// ---------------- 接口 ----------------
export async function getHistory(sessionId, hash, limit, before) {
  let url = `${BASE}/api/sessions/${sessionId}/messages?projectHash=${encodeURIComponent(hash)}`;
  if (limit !== undefined) url += `&limit=${limit}`;
  if (before !== undefined && before !== null) url += `&before=${before}`;
  const res = await fetch(url);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body, text };
}
export async function postJson(urlPath, payload) {
  const res = await fetch(`${BASE}${urlPath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body, text };
}
export async function getJson(urlPath) {
  const res = await fetch(`${BASE}${urlPath}`);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, body, text };
}
export const forkOf = (body) => postJson('/api/fork', body);
export async function sessionItem(hash, sid) {
  const r = await getJson(`/api/projects/${encodeURIComponent(hash)}/sessions`);
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`会话列表异常:HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return r.body.find((x) => x.sessionId === sid) || null;
}

const resultText = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('') : JSON.stringify(v));
/** 把读历史应答压成「标记」序列(角色 + 文字 + 工具名 + 工具结果文字),不比编号与时间 */
export function tokensOf(body) {
  const out = [];
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (m?.type === 'user') out.push(`user:${m.text}`);
    else if (m?.type === 'turn') {
      for (const b of m.blocks || []) {
        if (b?.type === 'text') out.push(`assistant:${b.content}`);
        else if (b?.type === 'tool_use') {
          out.push(`tool:${b.toolCall?.name}`);
          if (b.toolCall?.result) out.push(`result:${resultText(b.toolCall.result.content)}`);
        }
      }
    }
  }
  return out;
}
export async function historyTokens(sid, hash) {
  const r = await getHistory(sid, hash, 200);
  if (r.status !== 200) throw new Error(`读历史异常:HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return tokensOf(r.body);
}

// ---------------- 假上游(Anthropic 格式,只记录请求) ----------------
export async function startFakeUpstream(port) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json; try { json = JSON.parse(raw); } catch { /* 非 JSON */ }
      requests.push({ url: req.url, method: req.method, raw, json });
      if (req.method === 'POST' && req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens') && json) {
        const sse = (ev, data) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
        const out = sse('message_start', { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model: json.model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } })
          + sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
          + sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好的' } })
          + sse('content_block_stop', { type: 'content_block_stop', index: 0 })
          + sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } })
          + sse('message_stop', { type: 'message_stop' });
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.end(out);
      } else {
        res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
        res.end('{"type":"error","error":{"type":"not_found_error","message":"fake"}}');
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { requests, close() { server.closeAllConnections?.(); server.close(); } };
}

/** 真实命令行:sandbox-exec 只放行本机假上游端口;家目录隔离;工作目录为传入的物理路径 */
export function runCli({ home, cwd, sessionId, prompt, timeoutSec = 110 }) {
  if (!fs.existsSync('/usr/bin/sandbox-exec')) throw new Error('环境不满足:没有 sandbox-exec,拒绝裸跑真实命令行');
  const bin = process.env.R242_CLAUDE_BIN || (process.env.PATH || '').split(':').map((d) => path.join(d, 'claude')).find((p) => fs.existsSync(p));
  if (!bin) throw new Error('环境不满足:找不到真实命令行 claude');
  const profile = `(version 1)\n(allow default)\n(deny network-outbound (remote ip "*:*"))\n(allow network-outbound (remote ip "localhost:${UP_PORT}"))\n`;
  const env = {
    HOME: home, USERPROFILE: home, PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}:${path.dirname(bin)}`,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${UP_PORT}`, ANTHROPIC_API_KEY: 'sk-ant-fake-r242-0000',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_MAX_RETRIES: '0',
    TMPDIR: `${path.join(path.dirname(home), 'tmp')}/`,
  };
  fs.mkdirSync(path.join(path.dirname(home), 'tmp'), { recursive: true });
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/perl', '-e', `alarm ${timeoutSec}; exec @ARGV`, bin, '-p', prompt, '--resume', sessionId, '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      const events = out.split(NL).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      resolve({ code, events, result: events.find((e) => e.type === 'result'), stderr: err });
    });
  });
}

// ---------------- 回退预览用(6b):假命令行 + 带假命令行的后端 ----------------
/** 在 dir 里放一个名为 claude 的 shell 薄壳,转交给 r217 套件的假命令行(只当可执行程序启动,不 import)。返回 dir */
export function writeFakeClaudeShim(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const shim = path.join(dir, 'claude');
  const fake = path.join(REPO, 'tests/acceptance/r217-native-rollback/helpers/fake-claude.mjs');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return dir;
}

/** 起隔离后端,PATH 最前面挂假命令行;日志目录 ctlDir 由假命令行写启动记录。收尾只杀自己记录的 pid。 */
export async function startBackendWithFakeClaude(home, logFile, fakeBinDir, ctlDir) {
  fs.mkdirSync(ctlDir, { recursive: true });
  const env = cleanEnv({
    HOME: home, USERPROFILE: home, CU_TEST_HOME: home, PORT: String(PORT),
    PATH: `${fakeBinDir}:${process.env.PATH || ''}`, CGUI_FAKE_CLAUDE_DIR: ctlDir,
    CGUI_DISABLE_FILE_WATCHER: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
  const log = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath,
    ['--import', path.join(REPO, 'tests/unit/q8-helpers/cu-preload.mjs'), path.join(REPO, 'server/index.js')],
    { cwd: REPO, env, stdio: ['ignore', log, log] });
  const pid = child.pid;
  let exited = false;
  child.on('exit', () => { exited = true; });
  const stop = async () => {
    if (exited) return;
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
    for (let i = 0; i < 20 && !exited; i++) await sleep(250);
    if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  };
  for (let i = 0; i < 240; i++) {
    if (exited) throw new Error(`后端提前退出,日志 ${logFile}`);
    try { const r = await fetch(`${BASE}/api/health`); if (r.status === 200) return { pid, stop }; } catch { /* 还没起来 */ }
    await sleep(250);
  }
  await stop();
  throw new Error(`后端 60 秒内未就绪,日志 ${logFile}`);
}

/** 回退预览(带校验进程):anchorUuid 为要回退到的那条提问的编号;返回 { status, body, text } */
export const rewindPreview = (sid, hash, anchorUuid) =>
  postJson(`/api/sessions/${sid}/trim`, { projectHash: hash, uuid: anchorUuid, dryRun: true, probe: true, seenUuids: [anchorUuid] });
