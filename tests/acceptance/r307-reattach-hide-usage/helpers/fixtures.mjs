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
export function workspaceDir(tag = 'seed') { return path.join(fs.realpathSync(os.tmpdir()), `r307-ws-${tag}`); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function statusPath(ws) { return path.join(fakeCtlDir(), `status-${ws}.json`); }
export function releasePath(ws) { return path.join(fakeCtlDir(), `release-${ws}`); }

export const SEED = { sid: 'a3070000-0000-4000-8000-000000000001', marker: 'R307SEEDX' };

const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 11, 20, 9, min, sec)).toISOString();
const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag = 'seed') { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
const USAGE = { input_tokens: 185, output_tokens: 64, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

function writeSeedSession({ sid, marker, tag, minute }) {
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd);
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.322', gitBranch: '' };
  const lines = [{ type: 'summary', summary: `${marker} 种子`, leafUuid: `leaf-${sid}` }];
  let prev = null;
  const push = (l) => { lines.push({ ...l, parentUuid: prev }); prev = l.uuid; };
  push({ ...base, promptId: 'r307-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ISO(minute), permissionMode: 'default', promptSource: 'sdk' });
  [1, 2].forEach((n) => {
    const toolId = `toolu_seed_${n}_${sid.slice(-8)}`;
    push({
      ...base, type: 'assistant', uuid: `a${n}-${sid}`, timestamp: ISO(minute, n * 2), effort: 'high', requestId: `req_seed_${n}`,
      message: { model: 'claude-sonnet-4-6', id: `seed_${n}_${sid.slice(-8)}`, type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: `echo seed ${n}`, description: `R307SEED-${n}` } }], stop_reason: 'tool_use', stop_sequence: null, stop_details: null, usage: USAGE },
    });
    push({
      ...base, promptId: 'r307-prompt', type: 'user', isMeta: false, toolUseResult: '(夹具)输出', uuid: `tr${n}-${sid}`, timestamp: ISO(minute, n * 2 + 1),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '(夹具)输出' }] },
    });
  });
  push({
    ...base, type: 'assistant', uuid: `a3-${sid}`, timestamp: ISO(minute, 9), effort: 'high', requestId: 'req_seed_3',
    message: { model: 'claude-sonnet-4-6', id: `seed_3_${sid.slice(-8)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R307SEED-历史回合收尾。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: USAGE },
  });
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(path.join(projectDir(tag), `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

export function seedWorkspace(tag) {
  const hex = (s) => process.getBuiltinModule('node:crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
  const seed = { sid: `a3070001-0000-4000-8000-${hex(`s${tag}`)}`, marker: `R307S${tag}` };
  writeSeedSession({ ...seed, tag, minute: 1 });
  const workspaceName = `r307-ws-${tag}`;
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  return { seed, tag, workspace: workspaceDir(tag), workspaceName };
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
  writeSeedSession({ ...SEED, tag: 'seed', minute: 0 });
  const manifest = { dataRoot: dataRoot(), home: homeDir(), workspace: workspaceDir('seed'), fakebin: fakebinDir(), seed: SEED };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
