#!/usr/bin/env node
// r212 夹具:后端的假家目录(.artifacts/runtime-data/home)。只有一条静态会话 u1(让首页有内容、预检能搜到)与假命令行垫片;
// 备份文件由各用例自己在用例开始时写。全部落在 .artifacts 下,不读用户 profile。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { art, mainHome, mainR, manifestPath } from './common.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = 'claude-opus-4-6';
const u1 = { sid: '5a120001-0000-4000-8000-000000000001', marker: 'R212U1', tag: 'u1' };
u1.workspace = path.join(fs.realpathSync(os.tmpdir()), 'r212-ws-u1');
u1.projectHash = u1.workspace.replace(/[/\\]/g, '-');
u1.dir = path.join(mainR(), u1.projectHash);
u1.file = path.join(u1.dir, `${u1.sid}.jsonl`);

function sessionLines(c) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: c.workspace, sessionId: c.sid, version: '2.1.322', gitBranch: '' };
  let n = 0; let prev = null; let sec = 0;
  const ts = () => new Date(Date.UTC(2026, 10, 19, 9, 1, (sec += 1))).toISOString();
  const user = (text) => { const uuid = `u-${c.tag}-${(n += 1)}`; const r = { ...base, parentUuid: prev, type: 'user', isMeta: false, message: { role: 'user', content: text }, uuid, timestamp: ts(), permissionMode: 'default', promptSource: 'sdk' }; prev = uuid; return r; };
  const asst = (text) => {
    const uuid = `a-${c.tag}-${(n += 1)}`;
    const r = { ...base, parentUuid: prev, type: 'assistant', uuid, timestamp: ts(), requestId: `req_${uuid}`, message: { model: D, id: `msg_${uuid}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } };
    prev = uuid; return r;
  };
  const lines = [{ type: 'summary', summary: `${c.marker} 会话`, leafUuid: 'x' }];
  lines.push(user(`${c.marker} 第一条用户消息`), asst('R212 回复一。'));
  lines[0].leafUuid = prev;
  return lines;
}

fs.mkdirSync(mainR(), { recursive: true });
fs.mkdirSync(path.join(mainHome(), '.claude-gui'), { recursive: true });
fs.mkdirSync(path.join(mainHome(), 'fake-claude'), { recursive: true });
const version = JSON.parse(fs.readFileSync(path.join(suiteDir, '..', '..', '..', 'package.json'), 'utf8')).version;
fs.writeFileSync(path.join(mainHome(), '.claude-gui', 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
fs.writeFileSync(path.join(mainHome(), '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
fs.writeFileSync(path.join(mainHome(), '.claude', 'settings.json'), `${JSON.stringify({ model: D, env: { ANTHROPIC_MODEL: D } }, null, 2)}\n`);
// 假命令行垫片:沿用 r209 套件的假命令行脚本(只读引用)
fs.mkdirSync(art('fakebin'), { recursive: true });
const shim = art('fakebin', 'claude');
fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, '..', 'r209-histbak-retention', 'helpers', 'fake-claude.mjs')}" "$@"\n`);
fs.chmodSync(shim, 0o755);
fs.mkdirSync(u1.workspace, { recursive: true });
fs.mkdirSync(u1.dir, { recursive: true });
fs.writeFileSync(u1.file, `${sessionLines(u1).map((l) => JSON.stringify(l)).join('\n')}\n`);
fs.writeFileSync(manifestPath(), `${JSON.stringify({ sessions: { u1 } }, null, 2)}\n`);
process.stdout.write('main ok\n');
