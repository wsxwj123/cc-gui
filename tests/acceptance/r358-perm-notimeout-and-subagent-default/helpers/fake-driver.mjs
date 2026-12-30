#!/usr/bin/env node
// r358 离线假 cua-driver 可执行桩（不触碰真实桌面、不发外网请求）
// 仅实现公开命令行协议：--version / serve --socket <path> / mcp
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const argv = process.argv.slice(2);
const logFile = process.env.R358_FAKE_DRIVER_LOG || '';
const pidFile = process.env.R358_PIDFILE || '';

function appendLog(obj) {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* 忽略 */ }
}

function recordPid(label) {
  if (!pidFile) return;
  try { fs.appendFileSync(pidFile, `${label} ${process.pid}\n`); } catch { /* 忽略 */ }
}

const argOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (argv.includes('--version') || argv[0] === '--version') {
  appendLog({ kind: 'version', argv });
  process.stdout.write('cua-driver 0.76.7\n');
  process.exit(0);
}

if (argv[0] === 'serve') {
  recordPid('fake-driver-serve');
  appendLog({ kind: 'serve', argv });
  const sockPath = argOf('--socket');
  let server = null;
  const shutdown = (sig) => {
    appendLog({ kind: 'serve-exit', signal: sig });
    try { server?.close(); } catch { /* 忽略 */ }
    try { if (sockPath) fs.unlinkSync(sockPath); } catch { /* 忽略 */ }
    process.exit(0);
  };
  try { if (sockPath) fs.unlinkSync(sockPath); } catch { /* 忽略 */ }
  if (sockPath) fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  server = net.createServer((sock) => { try { sock.end(); } catch { /* 忽略 */ } });
  server.on('error', (err) => {
    appendLog({ kind: 'serve-error', error: String(err?.message || err) });
    process.exit(4);
  });
  server.listen(sockPath, () => appendLog({ kind: 'serve-ready', sockPath }));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  await new Promise(() => {});
}

if (argv[0] === 'mcp') {
  recordPid('fake-driver-mcp');
  appendLog({ kind: 'mcp', argv });
  let buf = '';
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === undefined) continue;
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'cua-driver', version: '0.76.7' },
          },
        });
      } else if (msg.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'FAKE_DRIVER_OK' }], isError: false } });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}

appendLog({ kind: 'other', argv });
process.exit(0);
