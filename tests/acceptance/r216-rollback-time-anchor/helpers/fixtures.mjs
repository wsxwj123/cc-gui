#!/usr/bin/env node
// r216-rollback-time-anchor 的夹具(全部落在本套件 .artifacts/runtime-data 与系统临时目录下,不读用户 profile)。
// 每个用例自己建一个全新工作区(系统临时目录下 r216-ws-<标记>,里面有 note.txt = "v0\n")与一条带一轮历史的会话(会话号 = 随机 UUID)。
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
// 工作区放系统临时目录(物理路径)下:放工作树里或 /tmp 下,侧栏不列。
export function workspaceDir(tag) { return path.join(fs.realpathSync(os.tmpdir()), `r216-ws-${tag}`); }
export const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag) { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
export const checkpointsDir = (sid) => path.join(homeDir(), '.claude', 'gui', 'checkpoints', sid);
// r217:回退不再改写会话记录,而是在 CC-GUI 自己的数据目录里记一个「待生效回退点」(接口 3.0.6)。
export const rewindFile = (sid) => path.join(guiConfigDir(), 'rewind-points', `${sid}.json`);
export function readRewindPoint(sid) { try { return JSON.parse(fs.readFileSync(rewindFile(sid), 'utf8')); } catch { return null; } }
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
export const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 10, 14, 9, min, sec)).toISOString();

/** 场景文件(假命令行每轮开始时读一次)。字段见 fake-claude.mjs。 */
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
/** 假命令行的标准输入日志:每读到一条用户消息一行 { t, uuid, text, ignored }。 */
export const stdinLog = (workspaceName) => readJsonl(path.join(fakeCtlDir(), `stdin-${workspaceName}.jsonl`));
/** 假命令行的启动日志:每次启动一行。 */
export const launchLog = (workspaceName) => readJsonl(path.join(fakeCtlDir(), `launch-${workspaceName}.jsonl`));

/**
 * 现建一个全新工作区 + 一条会话。lines(ctx) 可自定会话记录行(对象数组或原文字符串),默认一轮完整历史(会话标记在第 1 条用户消息里)。
 */
export function seedSession(tag, opt) {
  const lines = typeof opt === 'function' ? opt : (opt && opt.lines) || null;
  const sid = crypto.randomUUID();
  const marker = `R216H${tag}`;
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  // 大目录夹具:opt.bigBytes 给了就在工作区里放一个这么大的文件(须超过 run.sh 注入的快照大小阈值),发送前快照时会弹「要不要保存快照」的询问。
  if (opt && typeof opt === 'object' && opt.bigBytes) fs.writeFileSync(path.join(cwd, 'big.bin'), Buffer.alloc(opt.bigBytes, 0x61));
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const u0 = crypto.randomUUID();
  const a0 = crypto.randomUUID();
  const ctx = { sid, marker, tag, workspace: cwd, workspaceName: `r216-ws-${tag}`, note: path.join(cwd, 'note.txt'), base, u0, a0, hash: encodeProjectDir(cwd) };
  const user = (uuid, parent, text, ts) => ({ ...base, parentUuid: parent, promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts, permissionMode: 'default' });
  const asst = (uuid, parent, text, ts) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts, requestId: `req_${uuid}`,
    message: { model: 'claude-sonnet-4-6', id: `hist_${uuid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: USAGE } });
  ctx.mk = { user, asst };
  const recs = lines ? lines(ctx) : [
    { type: 'summary', summary: `${marker} 夹具会话`, leafUuid: a0 },
    user(u0, null, `${marker} 历史第 1 条`, ISO(1)),
    asst(a0, u0, 'R216 历史回复。', ISO(1, 1)),
  ];
  ctx.file = path.join(projectDir(tag), `${sid}.jsonl`);
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(ctx.file, recs.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return ctx;
}
export const readFile = (ctx) => fs.readFileSync(ctx.file, 'utf8');
export const recordsOf = (text) => text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });

/** 首启浮层的「已看过」(与被测行为无关)+ 钉成回环免密。 */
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
