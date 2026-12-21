#!/usr/bin/env node
// r253-pure-decode-tps 夹具与磁盘目录构造工具（完全隔离在 .artifacts/runtime-data 下，绝不触碰用户真实家目录）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function suitePath(...parts) { return path.join(suiteDir, ...parts); }
export function dataRoot() { return suitePath('.artifacts', 'runtime-data'); }
export function homeDir() { return process.env.R253_HOME || path.join(dataRoot(), 'home'); }
export function guiConfigDir() { return path.join(homeDir(), '.claude-gui'); }
export function turnMetricsDir() { return path.join(guiConfigDir(), 'turn-metrics'); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }

export const DEFAULT_MODEL = 'claude-sonnet-4-6';
export const VERSION = '2.1.345';
export const BASE_USAGE = {
  input_tokens: 120,
  output_tokens: 40,
  cache_read_input_tokens: 5120,
  cache_creation_input_tokens: 340,
};

export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9-]/g, '-');
}

export function workspaceDir(tag) {
  const safe = String(tag).replace(/[^a-zA-Z0-9-]/g, '');
  return path.join(fs.realpathSync(os.tmpdir()), `r253-ws-${safe}`);
}

export function projectDirForCwd(cwd) {
  return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(cwd));
}

export function uniqueTag(prefix = 't') {
  return `${prefix}${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

export function uuidV4() {
  return crypto.randomUUID();
}

export function createWorkspace(tag = uniqueTag('ws')) {
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd);
  const hash = encodeProjectDir(cwd);
  const dir = path.join(homeDir(), '.claude', 'projects', hash);
  fs.mkdirSync(dir, { recursive: true });
  return { tag, cwd, workspaceName: path.basename(cwd), hash, dir };
}

export function transcriptPath(ws, sid) {
  return path.join(ws.dir, `${sid}.jsonl`);
}

export function sidecarPath(sid) {
  return path.join(turnMetricsDir(), `${String(sid).toLowerCase()}.json`);
}

export function baseRecFields(cwd, sid) {
  return {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'cli',
    cwd,
    sessionId: sid,
    version: VERSION,
    gitBranch: '',
  };
}

export function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

export function appendJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

/** 构造一条标准的种子会话（可选是否带 turn_duration 与自定义 usage），方便直接打开或继续对话。 */
export function seedSession(tag = uniqueTag('s'), {
  sid = uuidV4(),
  summary = null,
  prompt = `R253 初始提问 ${tag}`,
  reply = `R253 初始回复 ${tag}`,
  usage = BASE_USAGE,
  durationMs = 2000,
  model = DEFAULT_MODEL,
  includeDuration = true,
  extraRecords = [],
} = {}) {
  const ws = createWorkspace(tag);
  const base = baseRecFields(ws.cwd, sid);
  const t0 = Date.now() - 60_000;
  const iso = (offsetMs) => new Date(t0 + offsetMs).toISOString();
  const u1 = uuidV4();
  const a1 = uuidV4();
  const d1 = uuidV4();
  const lines = [
    { type: 'summary', summary: summary || prompt.slice(0, 40), leafUuid: a1 },
    {
      ...base,
      parentUuid: null,
      promptId: `p-${tag}`,
      type: 'user',
      isMeta: false,
      message: { role: 'user', content: prompt },
      uuid: u1,
      timestamp: iso(0),
      permissionMode: 'default',
      promptSource: 'sdk',
    },
    {
      ...base,
      parentUuid: u1,
      type: 'assistant',
      uuid: a1,
      timestamp: iso(1500),
      effort: 'high',
      requestId: `req_${a1.slice(0, 8)}`,
      message: {
        model,
        id: `msg_${a1.slice(0, 12)}`,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        stop_details: null,
        usage,
      },
    },
  ];
  if (includeDuration && durationMs != null) {
    lines.push({
      ...base,
      parentUuid: a1,
      type: 'system',
      subtype: 'turn_duration',
      durationMs,
      isMeta: false,
      uuid: d1,
      timestamp: iso(2000),
    });
  }
  for (const r of extraRecords) lines.push(r);
  const file = transcriptPath(ws, sid);
  writeJsonl(file, lines);
  return { ...ws, sid, file, prompt, reply, u1, a1 };
}

function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(suitePath('..', '..', '..', 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
}

function writeSettings() {
  const dir = path.join(homeDir(), '.claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    `${JSON.stringify({ model: DEFAULT_MODEL, env: { ANTHROPIC_MODEL: DEFAULT_MODEL } }, null, 2)}\n`,
  );
}

function writeFakeClaudeShim() {
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(
    shim,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, 'helpers', 'fake-claude.mjs')}" "$@"\n`,
  );
  fs.chmodSync(shim, 0o755);
}

export function ensureFixtures() {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  writeOverlayState();
  writeSettings();
  writeFakeClaudeShim();
  const seed = seedSession('seed', { sid: 'a2530000-0000-4000-8000-000000000001' });
  const manifest = {
    dataRoot: dataRoot(),
    home: homeDir(),
    fakebin: fakebinDir(),
    seed: { sid: seed.sid, cwd: seed.cwd, hash: seed.hash, workspaceName: seed.workspaceName },
  };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
