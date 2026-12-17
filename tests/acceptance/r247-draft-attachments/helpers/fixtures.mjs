#!/usr/bin/env node
// r247-draft-attachments 夹具:全部落在本套件 .artifacts/runtime-data 下(隔离家目录),不读用户 profile。
// 每个用例现建一个独立工作区(隔离家目录里的 r247-ws-<标记>)与三条会话 A / B / C(各带本用例独有的标记)。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BPORT = 7831;
export const PAGE_PORT = 7832;
export const BACKEND = `http://127.0.0.1:${BPORT}`;
export class EnvironmentBlocked extends Error {
  constructor(message) { super(`ENVIRONMENT_BLOCKED: ${message}`); this.name = 'EnvironmentBlocked'; }
}
export const suitePath = (...p) => path.join(suiteDir, ...p);
export const dataRoot = () => suitePath('.artifacts', 'runtime-data');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
export const fakeCtlDir = () => path.join(homeDir(), 'fake-claude');
export const fakebinDir = () => suitePath('.artifacts', 'fakebin');
export const manifestPath = () => suitePath('.artifacts', 'fixture-manifest.json');
export const workspaceDir = (tag) => path.join(homeDir(), `r247-ws-${tag}`);
const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
const projectDir = (tag) => path.join(homeDir(), '.claude', 'projects', encodeProjectDir(fs.realpathSync(workspaceDir(tag))));
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };
const ISO = (min, sec = 0) => new Date(Date.UTC(2026, 11, 16, 9, min, sec)).toISOString();
const hex = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);

export const SEED = { sid: 'a2470000-0000-4000-8000-000000000001', marker: 'R247SEEDX' };

function writeHistorySession({ sid, marker, label, minute, tag }) {
  fs.mkdirSync(workspaceDir(tag), { recursive: true });
  const cwd = fs.realpathSync(workspaceDir(tag));
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.322', gitBranch: '' };
  const lines = [
    { type: 'summary', summary: `${marker} ${label}`, leafUuid: `leaf-${sid}` },
    { ...base, parentUuid: null, promptId: 'r247-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ISO(minute), permissionMode: 'default', promptSource: 'sdk' },
    { ...base, parentUuid: `u-${sid}`, type: 'assistant', uuid: `a-${sid}`, timestamp: ISO(minute, 1), effort: 'high', requestId: `req_${sid}`,
      message: { model: 'claude-sonnet-4-6', id: `hist_${sid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R247 历史回复。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: USAGE } },
  ];
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(path.join(projectDir(tag), `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

/** 现建三条全新会话 A / B / C。tag 每个用例每次运行都不同。 */
export function seedTrio(tag) {
  const mk = (k, n, label) => ({ sid: `a247000${n}-0000-4000-8000-${hex(`${k}${tag}`)}`, marker: `R247${k}${tag}`, label });
  const A = mk('A', 1, '甲'); const B = mk('B', 2, '乙'); const C = mk('C', 3, '丙');
  [A, B, C].forEach((s, i) => writeHistorySession({ ...s, minute: i + 1, tag }));
  return { tag, A, B, C, workspace: workspaceDir(tag), workspaceName: `r247-ws-${tag}` };
}

export function writeScenario(scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(path.join(fakeCtlDir(), 'scenario.json'), `${JSON.stringify(scenario)}\n`);
}
export function requestAbort(workspaceName) {
  try { fs.writeFileSync(path.join(fakeCtlDir(), `abort-${workspaceName}`), `${Date.now()}\n`); } catch { /* 忽略 */ }
}
export function readStatus(workspaceName) {
  try { return JSON.parse(fs.readFileSync(path.join(fakeCtlDir(), `status-${workspaceName}.json`), 'utf8')); } catch { return null; }
}

/** 删掉服务端上传目录里的一个文件(只删本套件隔离数据根下的文件,其余一律拒绝)。 */
export function deleteUploaded(filePath) {
  const real = fs.realpathSync(filePath);
  const root = fs.realpathSync(dataRoot());
  if (!real.startsWith(`${root}${path.sep}`)) throw new EnvironmentBlocked(`上传文件 ${real} 不在隔离数据根 ${root} 下,拒绝删除`);
  fs.unlinkSync(real);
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
  fs.mkdirSync(path.join(homeDir(), 'tmp'), { recursive: true });
  writeOverlayState();
  writeFakeClaudeShim();
  writeHistorySession({ ...SEED, label: '预检种子', minute: 0, tag: 'seed' });
  writeScenario({});
  const manifest = { dataRoot: dataRoot(), home: homeDir(), workspace: workspaceDir('seed'), fakebin: fakebinDir(), seed: SEED };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
