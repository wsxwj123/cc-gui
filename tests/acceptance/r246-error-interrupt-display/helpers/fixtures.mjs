#!/usr/bin/env node
// r246 夹具:全部落在本套件 .artifacts/runtime-data(隔离家目录)下。工作区建在隔离家目录里,不放 /tmp。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const suitePath = (...p) => path.join(suiteDir, ...p);
export const dataRoot = () => suitePath('.artifacts', 'runtime-data');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
// 隔离家目录本身在工作树路径下(含 .claude/worktrees/),应用会把那里的工作区判成「工作树」不进侧栏:工作区放系统临时目录(物理路径)下。
export const workspaceDir = (tag) => path.join(fs.realpathSync(os.tmpdir()), `r246-ws-${tag}`);
export const fakebinDir = () => suitePath('.artifacts', 'fakebin');
export const manifestPath = () => suitePath('.artifacts', 'fixture-manifest.json');
export const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export const projectDir = (tag) => path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag)));
export const SEED_MARK = 'R246SEED';

/** 每个用例现建一个独立工作区(含 note.txt)+ 一条种子历史会话(标记 R246SEED<tag>)。 */
export function seedWorkspace(tag) {
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  const sid = `a2460000-0000-4000-8000-${crypto.createHash('sha1').update(`s${tag}`).digest('hex').slice(0, 12)}`;
  const marker = `${SEED_MARK}${tag}`;
  const b = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.341', gitBranch: '' };
  const ts = (s) => new Date(Date.now() - 900_000 + s * 1000).toISOString();
  fs.mkdirSync(projectDir(tag), { recursive: true });
  const lines = [
    { type: 'summary', summary: `${marker} 种子`, leafUuid: `leaf-${sid}` },
    { ...b, parentUuid: null, promptId: 'r246-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ts(1), permissionMode: 'default' },
    { ...b, parentUuid: `u-${sid}`, type: 'assistant', uuid: `a-${sid}`, timestamp: ts(2), effort: 'high', requestId: `req_${sid}`, message: { model: 'claude-sonnet-4-6', id: `hist_${sid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R246 历史回复。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ];
  fs.writeFileSync(path.join(projectDir(tag), `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { tag, cwd, workspaceName: `r246-ws-${tag}`, seed: { sid, marker } };
}

export function ensureFixtures() {
  fs.mkdirSync(path.join(homeDir(), 'fake-claude'), { recursive: true });
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, 'helpers', 'fake-claude.mjs')}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  const seed = seedWorkspace('warm');
  const manifest = { dataRoot: dataRoot(), home: homeDir(), fakebin: fakebinDir(), seed: seed.seed };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
