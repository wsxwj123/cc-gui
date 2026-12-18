#!/usr/bin/env node
// r249b 假 MCP stdio 服务器。参数: <标记文件>
// 启动即往标记文件追加一行(本进程的进程号);之后按 MCP 协议回 initialize / tools/list / ping,保持运行,直到标准输入关闭或收到 SIGTERM / SIGINT。
import { appendFileSync } from 'node:fs';
const [marker = ''] = process.argv.slice(2);
if (marker) { try { appendFileSync(marker, `${process.pid}\n`); } catch { /* 忽略 */ } }
let buf = '';
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.id === null) continue;
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'r249b-fake', version: '0.0.1' } } });
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'r249b_ping', description: 'fake', inputSchema: { type: 'object', properties: {} } }] } });
    else if (m.method === 'ping') send({ jsonrpc: '2.0', id: m.id, result: {} });
    else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
