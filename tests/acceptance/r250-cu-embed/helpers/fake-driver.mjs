#!/usr/bin/env node
// r250 自造假 cua-driver(只按 INTERFACE §6 的约定应答):--version / serve / mcp。
// 不碰桌面、不弹权限框、不发网络请求;行为由 CUA_FAKE_DRIVER_SCENARIO 指向的 JSON 控制,调用记到 CUA_FAKE_DRIVER_LOG。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { OPEN_TOOLS, DISALLOWED_TOOLS, INPUT_TOOLS } from './tool-lists.mjs';

const argv = process.argv.slice(2);
const logFile = process.env.CUA_FAKE_DRIVER_LOG || '';
const scenarioFile = process.env.CUA_FAKE_DRIVER_SCENARIO || '';
const log = (o) => { if (logFile) { try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...o })}\n`); } catch { /* */ } } };
let scenario = {};
try { if (scenarioFile) scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8')); } catch { scenario = {}; }
const envSnap = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CUA_|CCGUI_)/.test(k)).sort());
const argOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

if (argv.includes('--version') || argv[0] === '--version') {
  log({ kind: 'version', argv, env: envSnap() });
  const mode = scenario.versionMode || 'ok';
  if (mode === 'exec_failed') process.exit(3);
  if (mode === 'timeout') { setTimeout(() => process.exit(0), 5000); await new Promise(() => {}); }
  if (mode === 'unparsable') { console.log(scenario.versionOutput || 'not-a-cua-version'); process.exit(0); }
  console.log(`cua-driver ${scenario.version || '0.76.7'}`);
  process.exit(0);
}

if (argv[0] === 'serve') {
  log({ kind: 'serve', argv, env: envSnap(), cwd: process.cwd() });
  if (scenario.serveMode === 'crash') process.exit(2);
  if (scenario.serveMode === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}); }
  const socket = argOf('--socket');
  const done = (sig) => { log({ kind: 'serve-exit', signal: sig, pid: process.pid }); try { server?.close(); } catch { /* */ } try { if (socket) fs.unlinkSync(socket); } catch { /* */ } process.exit(0); };
  let server = null;
  try { if (socket) fs.unlinkSync(socket); } catch { /* 残留不存在 */ }
  if (socket) fs.mkdirSync(path.dirname(socket), { recursive: true });
  server = net.createServer((sock) => { try { sock.end(); } catch { /* */ } });
  server.on('error', (e) => { log({ kind: 'serve-error', error: String(e && e.message) }); process.exit(4); });
  server.listen(socket, () => log({ kind: 'serve-ready', socket }));
  process.on('SIGTERM', () => done('SIGTERM'));
  process.on('SIGINT', () => done('SIGINT'));
  await new Promise(() => {});
}

if (argv[0] === 'mcp') {
  log({ kind: 'mcp', argv, env: envSnap() });
  const tools = [
    ...OPEN_TOOLS.map((name) => ({
      name, description: name,
      inputSchema: INPUT_TOOLS.includes(name)
        ? { type: 'object', properties: { delivery_mode: { type: 'string', enum: ['background', 'foreground'] } } }
        : { type: 'object', properties: {} },
    })),
    ...DISALLOWED_TOOLS.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
  ];
  let buf = '';
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  process.stdin.on('data', (c) => {
    buf += c.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined) continue;
      if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cua-driver', version: scenario.version || '0.76.7' } } });
      else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools } });
      else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'FAKE_DRIVER_TOOL_OK' }], isError: false } });
      else send({ jsonrpc: '2.0', id: m.id, result: {} });
    }
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}

log({ kind: 'other', argv, env: envSnap() });
process.exit(0);
