#!/usr/bin/env node
// r250 夹具:全部落在本套件 .artifacts/runtime-data(隔离家目录)下。工作区建在系统临时目录物理路径下,不放仓库树里。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const suitePath = (...p) => path.join(suiteDir, ...p);
// 运行时数据根目录放在短路径 /tmp 下:macOS unix 套接字路径上限约 103 字节,工作树长路径放不下。
let fallbackShortRoot = null;
const shortRoot = () => {
  if (process.env.R250_SHORT_ROOT) return process.env.R250_SHORT_ROOT;
  if (!fallbackShortRoot) fallbackShortRoot = fs.mkdtempSync(path.join(os.tmpdir().startsWith('/var/folders') ? '/tmp' : os.tmpdir(), 'r25-'));
  return fallbackShortRoot;
};
export const dataRoot = () => path.join(shortRoot(), 'run');
export const tmpRoot = () => path.join(shortRoot(), 't');
export const homeDir = () => path.join(dataRoot(), 'home');
export const guiConfigDir = () => path.join(homeDir(), '.claude-gui');
export const cuRuntimeDir = () => path.join(guiConfigDir(), 'cu-runtime');
export const fakebinDir = () => suitePath('.artifacts', 'fakebin');
export const manifestPath = () => suitePath('.artifacts', 'fixture-manifest.json');
export const workspaceDir = (tag) => path.join(fs.realpathSync(os.tmpdir()), `r250-cu-ws-${tag}`);
export const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export const SEED_MARK = 'R250SEED';

export function seedWorkspace(tag, { dir = null } = {}) {
  const cwd = dir || workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd);
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  const sid = `a2500000-0000-4000-8000-${crypto.createHash('sha1').update(`s${tag}`).digest('hex').slice(0, 12)}`;
  const marker = `${SEED_MARK}${tag}`;
  const proj = path.join(homeDir(), '.claude', 'projects', encodeProjectDir(cwd));
  fs.mkdirSync(proj, { recursive: true });
  const b = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.341', gitBranch: '' };
  const ts = (s) => new Date(Date.now() - 900_000 + s * 1000).toISOString();
  const lines = [
    { type: 'summary', summary: `${marker} 种子`, leafUuid: `leaf-${sid}` },
    { ...b, parentUuid: null, promptId: 'r250-prompt', type: 'user', isMeta: false, message: { role: 'user', content: `${marker} 历史第 1 条` }, uuid: `u-${sid}`, timestamp: ts(1), permissionMode: 'default' },
    { ...b, parentUuid: `u-${sid}`, type: 'assistant', uuid: `a-${sid}`, timestamp: ts(2), effort: 'high', requestId: `req_${sid}`, message: { model: 'claude-sonnet-4-6', id: `hist_${sid.slice(-12)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'R250 历史回复。' }], stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
  ];
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return { tag, cwd, workspaceName: path.basename(cwd), seed: { sid, marker } };
}

export function ensureFixtures() {
  fs.mkdirSync(path.join(homeDir(), 'fake-claude'), { recursive: true });
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  const claudeJson = path.join(homeDir(), '.claude.json');
  if (!fs.existsSync(claudeJson)) fs.writeFileSync(claudeJson, JSON.stringify({ hasCompletedOnboarding: true, projects: {} }, null, 2));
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
