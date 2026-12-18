#!/usr/bin/env node
// r217-native-rollback 的夹具(全部落在本套件 .artifacts/runtime-data 与系统临时目录下,不读用户 profile)。
// 每个用例自己建一个全新工作区(系统临时目录物理路径下 r217-ws-<标记>,里面有 note.txt = "v0\n")与一条会话(会话号 = 随机 UUID,不截时间戳前缀)。
// 会话记录所在目录名 = 工作目录把「非字母数字」全部换成 "-"(真实命令行与开发包的算法;r216 只换斜杠,开发包按 dir 找目录时对不上)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKTREE = path.resolve(suiteDir, '..', '..', '..');
export function suitePath(...parts) { return path.join(suiteDir, ...parts); }
export function dataRoot() { return suitePath('.artifacts', 'runtime-data'); }
export function homeDir() { return path.join(dataRoot(), 'home'); }
export function guiConfigDir() { return path.join(homeDir(), '.claude-gui'); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function scenarioPath() { return path.join(fakeCtlDir(), 'scenario.json'); }
export const rewindDir = () => path.join(guiConfigDir(), 'rewind-points');
export const rewindFile = (sid) => path.join(rewindDir(), `${sid}.json`);
/** 回退点文件的内容(没有文件为 null)。 */
export function readRewindPoint(sid) { try { return JSON.parse(fs.readFileSync(rewindFile(sid), 'utf8')); } catch { return null; } }
export function workspaceDir(tag) { return path.join(fs.realpathSync(os.tmpdir()), `r217-ws-${tag}`); }
export const encodeProjectDir = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export function projectDir(tag) { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
export const checkpointsDir = (sid) => path.join(homeDir(), '.claude', 'gui', 'checkpoints', sid);
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
export const rid = () => crypto.randomUUID();
/** 由名字推出固定的第 4 版小写 UUID(A1 基准文件用,跨次运行不变)。 */
export function detId(name) {
  const h = crypto.createHash('sha1').update(`r217:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 10, 28, 9, min, sec)).toISOString();

/** 场景文件(假命令行每轮开始 / 每次启动校验时读一次)。字段见 fake-claude.mjs。 */
export function writeScenario(scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(scenarioPath(), `${JSON.stringify(scenario)}\n`);
}
/** 通知假命令行把该工作区当前的回合尽快正常收尾(用例收场用)。 */
export function requestAbort(workspaceName) {
  try { fs.writeFileSync(path.join(fakeCtlDir(), `abort-${workspaceName}`), `${Date.now()}\n`); } catch { /* 忽略 */ }
}
function readJsonl(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
/** 假命令行的三份日志(按工作目录名分开):标准输入消息 / 启动 / 控制请求。 */
export const stdinLog = (ws) => readJsonl(path.join(fakeCtlDir(), `stdin-${ws}.jsonl`));
export const launchLog = (ws) => readJsonl(path.join(fakeCtlDir(), `launch-${ws}.jsonl`));
export const controlLog = (ws) => readJsonl(path.join(fakeCtlDir(), `control-${ws}.jsonl`));
/** 从启动参数里取某个选项的值(「--x=值」与「--x 值」两种写法都认)。 */
export function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq === undefined ? undefined : eq.slice(name.length + 1);
}

/** 记录构造器(与真实命令行 2.1.331 的写盘形态一致)。base = 公共字段。 */
export function makeBuilders(base) {
  const user = (uuid, parent, text, ts, extra = {}) => ({ ...base, parentUuid: parent, promptId: rid(), type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts, permissionMode: 'default', ...extra });
  const asst = (uuid, parent, text, ts, msgId) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts, requestId: `req_${uuid}`,
    message: { model: 'claude-sonnet-4-6', id: msgId || `msg_${uuid}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: USAGE } });
  const toolUse = (uuid, parent, toolId, ts, msgId) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts, requestId: `req_${uuid}`,
    message: { model: 'claude-sonnet-4-6', id: msgId || `msg_${uuid}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], stop_reason: 'tool_use', stop_sequence: null, usage: USAGE } });
  const toolResult = (uuid, parent, toolId, ts) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hi', is_error: false }] }, toolUseResult: { stdout: 'hi' } });
  const queued = (uuid, parent, source, text, ts) => ({ ...base, parentUuid: parent, type: 'attachment', uuid, timestamp: ts, attachment: { type: 'queued_command', prompt: text, source_uuid: source } });
  const boundary = (uuid, ts) => ({ ...base, parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid, timestamp: ts, content: 'Conversation compacted', isMeta: false, compactMetadata: { trigger: 'manual', preTokens: 1000 } });
  const summary = (uuid, parent, ts) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts, isCompactSummary: true, message: { role: 'user', content: '摘要:之前的对话已压缩。' } });
  const interrupted = (uuid, parent, ts) => user(uuid, parent, [{ type: 'text', text: '[Request interrupted by user]' }], ts);
  const enq = (content, ts) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: ts, sessionId: base.sessionId, content });
  const deq = (ts) => ({ type: 'queue-operation', operation: 'dequeue', timestamp: ts, sessionId: base.sessionId });
  return { user, asst, toolUse, toolResult, queued, boundary, summary, interrupted, enq, deq };
}

/**
 * 现建一个全新工作区 + 一条会话。opt 可为 lines(ctx) 函数,或 { lines, bigBytes, sid }。
 * ctx:{ sid, marker, tag, workspace, workspaceName, note, base, u0, a0, hash, file, mk }。默认历史 = 一轮(u0 → a0,回复文字「R217 历史回复。」)。
 */
export function seedSession(tag, opt) {
  const lines = typeof opt === 'function' ? opt : (opt && opt.lines) || null;
  const sid = (opt && typeof opt === 'object' && opt.sid) || rid();
  const marker = `R217H${tag}`;
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  if (opt && typeof opt === 'object' && opt.bigBytes) fs.writeFileSync(path.join(cwd, 'big.bin'), Buffer.alloc(opt.bigBytes, 0x61));
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const u0 = (opt && opt.detIds) ? detId(`${tag}-u0`) : rid();
  const a0 = (opt && opt.detIds) ? detId(`${tag}-a0`) : rid();
  const ctx = { sid, marker, tag, workspace: cwd, workspaceName: `r217-ws-${tag}`, note: path.join(cwd, 'note.txt'), base, u0, a0, hash: encodeProjectDir(cwd), mk: makeBuilders(base) };
  const recs = lines ? lines(ctx) : [
    { type: 'summary', summary: `${marker} 夹具会话`, leafUuid: a0 },
    ctx.mk.user(u0, null, `${marker} 历史第 1 条`, ISO(1)),
    ctx.mk.asst(a0, u0, 'R217 历史回复。', ISO(1, 1)),
  ];
  ctx.file = path.join(projectDir(tag), `${sid}.jsonl`);
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(ctx.file, recs.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return ctx;
}
export const readFile = (ctx) => fs.readFileSync(ctx.file, 'utf8');
export const recordsOf = (text) => text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
/** 往会话记录末尾追加若干行(用例里模拟「命令行之外写进来的」内容,如压缩)。 */
export const appendRecords = (ctx, recs) => fs.appendFileSync(ctx.file, recs.map((l) => JSON.stringify(l)).join('\n') + '\n');
/** 文件里内容等于 text 的提问行(string 内容);没有为 undefined。多条时取第 nth 条(默认最后一条)。 */
export function userRowOf(ctx, text, nth = -1) {
  const rows = recordsOf(readFile(ctx)).filter((r) => r && r.type === 'user' && r.message && r.message.content === text);
  return nth < 0 ? rows[rows.length - 1] : rows[nth];
}

function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
}
/** PATH 上的假 claude:一个 shell 薄壳,转交给本套件 helpers/fake-claude.mjs。 */
function writeFakeClaudeShim() {
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, 'helpers', 'fake-claude.mjs')}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
}

export function ensureFixtures() {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  writeOverlayState();
  writeFakeClaudeShim();
  const seed = seedSession('seed');
  writeScenario({});
  const manifest = { dataRoot: dataRoot(), home: homeDir(), fakebin: fakebinDir(), seed: { sid: seed.sid, marker: seed.marker } };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
