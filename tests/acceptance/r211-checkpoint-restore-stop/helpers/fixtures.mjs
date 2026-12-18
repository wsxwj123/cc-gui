#!/usr/bin/env node
// r211-checkpoint-restore-stop 的夹具(全部落在本套件 .artifacts/runtime-data 下,不读用户 profile)。
// 假命令行直接用 r182-stop-keep-partial/helpers/fake-claude.mjs(只读引用,控制项见该文件开头注释)。
// 每个用例自己建一个独立工作区(系统临时目录下 r211-ws-<tag>,里面有 note.txt)与一条带一轮历史的会话。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.resolve(suiteDir, '..', 'r182-stop-keep-partial', 'helpers', 'fake-claude.mjs');
export function suitePath(...parts) { return path.join(suiteDir, ...parts); }
export function dataRoot() { return suitePath('.artifacts', 'runtime-data'); }
export function homeDir() { return path.join(dataRoot(), 'home'); }
export function guiConfigDir() { return path.join(homeDir(), '.claude-gui'); }
// 工作区不能放在工作树里(路径含 .claude/worktrees/ 会被应用判成「工作树」,侧栏不列),也不能放 /tmp 下:放系统临时目录(物理路径)下。
export function workspaceDir(tag) { return path.join(fs.realpathSync(os.tmpdir()), `r211-ws-${tag}`); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function scenarioPath() { return path.join(fakeCtlDir(), 'scenario.json'); }

const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 10, 14, 9, min, sec)).toISOString();
const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag) { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

/** 场景文件(假命令行每收到一条用户消息读一次)。 */
export function writeScenario(scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(scenarioPath(), `${JSON.stringify(scenario)}\n`);
}
/** 通知假命令行把该工作区当前的回合尽快正常收尾(用例收场用)。 */
export function requestAbort(workspaceName) {
  try { fs.writeFileSync(path.join(fakeCtlDir(), `abort-${workspaceName}`), `${Date.now()}\n`); } catch { /* 忽略 */ }
}

// r217:回退不再改写会话记录,只在 ~/.claude-gui/rewind-points/<会话号>.json 留一个回退点(接口 3.0.6)。
export function rewindPointPath(sid) { return path.join(guiConfigDir(), 'rewind-points', `${sid}.json`); }
/** 回退点文件的内容;没有或解析不了 = null。 */
export function readRewindPoint(sid) {
  try { return JSON.parse(fs.readFileSync(rewindPointPath(sid), 'utf8')); } catch { return null; }
}

/** 现建一个全新工作区 + 一条带一轮完整历史的会话。tag 每个用例每次运行都不同。 */
export function seedSession(tag) {
  // 会话编号尾段取整段标记的摘要(2026-11-25):原来只取前 6 个字节,标记开头是 36 进制时间戳,
  // 约 28 分钟内起的用例共用同一对会话编号,前一个用例的同号会话会串进后一个用例(r182 K14 偶发失败)。
  const hex = (s) => process.getBuiltinModule('node:crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
  const sid = `a2110001-0000-4000-8000-${hex(`s${tag}`)}`;
  const marker = `R211H${tag}`;
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.322', gitBranch: '' };
  const lines = [
    { type: 'summary', summary: `${marker} 夹具会话`, leafUuid: `leaf-${sid}` },
    { ...base, parentUuid: null, promptId: 'r211-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ISO(1), permissionMode: 'default', promptSource: 'sdk' },
    {
      ...base, parentUuid: `u-${sid}`, type: 'assistant', uuid: `a-${sid}`, timestamp: ISO(1, 1), effort: 'high', requestId: `req_${sid}`,
      message: { model: 'claude-sonnet-4-6', id: `hist_${sid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R211 历史回复。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: USAGE },
    },
  ];
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(path.join(projectDir(tag), `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { sid, marker, tag, workspace: cwd, workspaceName: `r211-ws-${tag}`, note: path.join(cwd, 'note.txt') };
}

/** 首启浮层的「已看过」(与被测行为无关)。 */
function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  // 钉成回环免密(公开版默认会绑 0.0.0.0 + 随机密码)。
  fs.writeFileSync(path.join(guiConfigDir(), 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
}

/** PATH 上的假 claude:一个 shell 薄壳,转交给 r182 套件的 fake-claude.mjs。 */
function writeFakeClaudeShim() {
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`);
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
