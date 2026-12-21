#!/usr/bin/env node
// r483-5 自备精简假 cua-driver：仅实现 --version / serve / mcp 公开协议，不触碰桌面、不发网络请求。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};

function resolveSocketPath(raw) {
  if (!raw) return raw;
  const m = raw.match(/^\\\\\.\\pipe\\(.+)$/i);
  if (!m) return raw;
  const dir = path.join(process.env.HOME || os.tmpdir(), '.r483p');
  fs.mkdirSync(dir, { recursive: true });
  const h = crypto.createHash('sha1').update(m[1].toLowerCase()).digest('hex').slice(0, 12);
  return path.join(dir, `p-${h}.sock`);
}

if (argv.includes('--version') || argv[0] === '--version') {
  console.log(`cua-driver ${process.env.R483_FAKE_DRIVER_VERSION || '0.76.7'}`);
  process.exit(0);
}

if (argv[0] === 'serve') {
  const socket = resolveSocketPath(argOf('--socket'));
  let server = null;
  const done = () => {
    try { server?.close(); } catch { /* ignore */ }
    try { if (socket) fs.unlinkSync(socket); } catch { /* ignore */ }
    process.exit(0);
  };
  if (socket) {
    try { fs.unlinkSync(socket); } catch { /* ignore */ }
    fs.mkdirSync(path.dirname(socket), { recursive: true });
  }
  server = net.createServer((sock) => { try { sock.end(); } catch { /* ignore */ } });
  server.on('error', () => process.exit(4));
  server.listen(socket);
  process.on('SIGTERM', done);
  process.on('SIGINT', done);
  await new Promise(() => {});
}

if (argv[0] === 'mcp') {
  let buf = '';
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  process.stdin.on('data', (c) => {
    buf += c.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined) continue;
      if (m.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            protocolVersion: m.params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'cua-driver', version: '0.76.7' },
          },
        });
      } else if (m.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: m.id, result: { tools: [] } });
      } else {
        send({ jsonrpc: '2.0', id: m.id, result: {} });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}

process.exit(0);
