#!/usr/bin/env node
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
export function workspaceDir(tag = 'seed') { return path.join(fs.realpathSync(os.tmpdir()), `r308-ws-${tag}`); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function scriptPath(ws) { return path.join(fakeCtlDir(), `script-${ws}.json`); }
export function statusPath(ws) { return path.join(fakeCtlDir(), `status-${ws}.json`); }
export function releasePath(ws) { return path.join(fakeCtlDir(), `release-${ws}`); }

export const SEED = { sid: 'a3080000-0000-4000-8000-000000000001', marker: 'R308SEEDX' };

const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 11, 20, 9, min, sec)).toISOString();
const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag = 'seed') { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

/** 写种子会话:一轮已完成回合,中间带一条历史已并入消息 R308SEED-STEER(夹在 R308SEED-P0 与 R308SEED-P1 之间)。 */
function writeSeedSession({ sid, marker, tag, minute, withSteer = true }) {
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd);
  const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId: sid, version: '2.1.334', gitBranch: '' };
  const lines = [{ type: 'summary', summary: `${marker} 种子`, leafUuid: `leaf-${sid}` }];
  let prev = null;
  const push = (l) => { lines.push({ ...l, parentUuid: prev }); prev = l.uuid; };
  push({ ...base, promptId: 'r308-seed', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史提问` }, uuid: `u-${sid}`, timestamp: ISO(minute, 0), permissionMode: 'default', promptSource: 'sdk' });
  const toolId = `toolu_seed_${sid.slice(-8)}`;
  push({
    ...base, type: 'assistant', uuid: `a1-${sid}`, timestamp: ISO(minute, 2), effort: 'high', requestId: 'req_seed_1',
    message: { model: 'claude-sonnet-4-6', id: `seed_1_${sid.slice(-8)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: `${marker}-P0 历史第一段。` }, { type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo seed', description: `${marker}-T1` } }], stop_reason: 'tool_use', stop_sequence: null, stop_details: null, usage: USAGE },
  });
  push({
    ...base, promptId: 'r308-seed', type: 'user', isMeta: false, toolUseResult: '(夹具)输出', uuid: `tr1-${sid}`, timestamp: ISO(minute, 4),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '(夹具)输出' }] },
  });
  if (withSteer) {
    push({
      ...base, type: 'attachment', uuid: `att-${sid}`, timestamp: ISO(minute, 6),
      attachment: { type: 'queued_command', prompt: `${marker}-STEER 历史并入补充`, source_uuid: `src-steer-${sid.slice(-8)}`, delivery_id: `del-${sid.slice(-8)}`, commandMode: 'prompt', timestamp: ISO(minute, 6) },
    });
  }
  push({
    ...base, type: 'assistant', uuid: `a2-${sid}`, timestamp: ISO(minute, 9), effort: 'high', requestId: 'req_seed_2',
    message: { model: 'claude-sonnet-4-6', id: `seed_2_${sid.slice(-8)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: `${marker}-P1 历史回合收尾。` }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: USAGE },
  });
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(path.join(projectDir(tag), `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

export function seedWorkspace(tag, script = { mode: 'steer1' }) {
  const hex = (s) => process.getBuiltinModule('node:crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
  const seed = { sid: `a3080001-0000-4000-8000-${hex(`s${tag}`)}`, marker: `R308S${tag}` };
  const other = { sid: `a3080002-0000-4000-8000-${hex(`o${tag}`)}`, marker: `R308O${tag}` };
  writeSeedSession({ ...seed, tag, minute: 2, withSteer: true });
  writeSeedSession({ ...other, tag, minute: 1, withSteer: false });
  const workspaceName = `r308-ws-${tag}`;
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(scriptPath(workspaceName), `${JSON.stringify(script)}\n`);
  return { seed, other, tag, workspace: workspaceDir(tag), workspaceName };
}

export function release(ws) { fs.writeFileSync(releasePath(ws), String(Date.now())); }
export function readStage(ws) {
  try { return JSON.parse(fs.readFileSync(statusPath(ws), 'utf8')).stage; } catch { return null; }
}

function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
}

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
  writeSeedSession({ ...SEED, tag: 'seed', minute: 0, withSteer: true });
  const manifest = { dataRoot: dataRoot(), home: homeDir(), workspace: workspaceDir('seed'), fakebin: fakebinDir(), seed: SEED };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
