#!/usr/bin/env node
// r193-image-attach-inline 的夹具(全部落在本套件 .artifacts/runtime-data 下,不读用户 profile;外加用例自己在系统临时目录放的「上传目录之外」的图)。
// 基础夹具(run-isolated.sh 起后端前跑一次):首启浮层「已看过」、PATH 上的假 claude、夹具工作区、一条种子会话(供预检)。
// 每个用例自己再用 seedPair() 现建一对全新的会话「甲」「乙」(各带一轮完整历史),每个用例一个独立工作区,用例之间互不污染。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function suitePath(...parts) { return path.join(suiteDir, ...parts); }
export function dataRoot() { return suitePath('.artifacts', 'runtime-data'); }
export function homeDir() { return path.join(dataRoot(), 'home'); }
export function guiConfigDir() { return path.join(homeDir(), '.claude-gui'); }
// 夹具工作区不能放在本套件所在的工作树里(路径含 .claude/worktrees/ 会被应用判成「工作树」,侧栏不列),
// 也不能放 /tmp、/private/tmp 下(同样不列):放系统临时目录(macOS 上是 /private/var/folders/…/T)下的 r193-ws-<标记> 子目录。
export function tmpReal() { return fs.realpathSync(os.tmpdir()); }
export function workspaceDir(tag = 'seed') { return path.join(tmpReal(), `r193-ws-${tag}`); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function scenarioPath() { return path.join(fakeCtlDir(), 'scenario.json'); }
// 状态文件、收信日志都按工作区目录名分开(每个用例一个独立工作区)。
export function statusPath(workspaceName = 'r193-ws-seed') { return path.join(fakeCtlDir(), `status-${workspaceName}.json`); }
export function receivedPath(workspaceName) { return path.join(fakeCtlDir(), `received-${workspaceName}.jsonl`); }

export const SEED = { sid: 'a1930000-0000-4000-8000-000000000001', marker: 'R193SEEDX' };

const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 10, 16, 9, min, sec)).toISOString();
const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag = 'seed') { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

/** 写一条「一轮完整历史」的会话文件(历史文字里不含「片段」「先想一想」)。 */
function writeHistorySession({ sid, marker, label, minute, tag }) {
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.322', gitBranch: '' };
  const lines = [
    { type: 'summary', summary: `${marker} ${label}`, leafUuid: `leaf-${sid}` },
    { ...base, parentUuid: null, promptId: 'r193-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ISO(minute), permissionMode: 'default', promptSource: 'sdk' },
    {
      ...base, parentUuid: `u-${sid}`, type: 'assistant', uuid: `a-${sid}`, timestamp: ISO(minute, 1), effort: 'high', requestId: `req_${sid}`,
      message: { model: 'claude-sonnet-4-6', id: `hist_${sid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R193 历史回复。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: USAGE },
    },
  ];
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(path.join(projectDir(tag), `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

/** 现建一对全新的会话甲 / 乙。tag 必须每个用例每次运行都不同。 */
export function seedPair(tag) {
  // 会话编号尾段取整段标记的摘要(2026-11-25):原来只取前 6 个字节,标记开头是 36 进制时间戳,
  // 约 28 分钟内起的用例共用同一对会话编号,前一个用例的同号会话会串进后一个用例(r182 K14 偶发失败)。
  const hex = (s) => process.getBuiltinModule('node:crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
  const jia = { sid: `a1930001-0000-4000-8000-${hex(`j${tag}`)}`, marker: `R193J${tag}` };
  const yi = { sid: `a1930002-0000-4000-8000-${hex(`y${tag}`)}`, marker: `R193Y${tag}` };
  writeHistorySession({ ...jia, label: '甲', minute: 1, tag });
  writeHistorySession({ ...yi, label: '乙', minute: 2, tag });
  return { jia, yi, tag, workspace: workspaceDir(tag), workspaceName: `r193-ws-${tag}` };
}

/** 场景文件(假命令行每收到一条用户消息读一次)。字段见 fake-claude.mjs 开头。 */
export function writeScenario(scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(scenarioPath(), `${JSON.stringify(scenario)}\n`);
}
export function resetStatus(workspaceName) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(statusPath(workspaceName), `${JSON.stringify({ openedAt: null, chunksEmitted: 0, interruptedAtChunks: null, ended: false })}\n`);
}
/** 通知假命令行把该工作区当前的回合尽快正常收尾(见 fake-claude.mjs)。 */
export function requestAbort(workspaceName) {
  try { fs.writeFileSync(path.join(fakeCtlDir(), `abort-${workspaceName}`), `${Date.now()}\n`); } catch { /* 忽略 */ }
}
/** 读夹具状态文件;读不到(正在被原子替换的瞬间)返回 null。 */
export function readStatus(workspaceName) {
  try { return JSON.parse(fs.readFileSync(statusPath(workspaceName), 'utf8')); } catch { return null; }
}

/**
 * 读假命令行的收信日志(命令行从标准输入收到的每条用户消息,一行一条摘要,按收到顺序)。
 * 每条:{ n, t, steer, uuid, kind: 'string'|'array'|'other', text(字符串时全文), blocks(数组时各块摘要) }
 * 块摘要:文字块 { type:'text', text };图片块 { type:'image', sourceType, mediaType, b64Len, sha256(解码后字节的 sha256 十六进制) }。
 */
export function readReceived(workspaceName) {
  let raw = '';
  try { raw = fs.readFileSync(receivedPath(workspaceName), 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 正在写的半行 */ }
  }
  return rows;
}

/** 首启浮层的「已看过」(与被测行为无关)。 */
function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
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
  writeHistorySession({ ...SEED, label: '预检种子', minute: 0, tag: 'seed' });
  resetStatus('r193-ws-seed');
  writeScenario({});
  const manifest = { dataRoot: dataRoot(), home: homeDir(), workspace: workspaceDir('seed'), fakebin: fakebinDir(), seed: SEED };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
