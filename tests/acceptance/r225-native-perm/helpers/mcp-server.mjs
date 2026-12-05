#!/usr/bin/env node
// r225 本地 stdio MCP 测试服务器:一个工具 ping。被调用时往标记文件追加一行(证明工具真的执行了)。
// 用法: node mcp-server.mjs <服务器名> <标记文件>
import fs from 'node:fs';
import readline from 'node:readline';

const [name, mark] = process.argv.slice(2);
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return; // 通知
  if (m.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } } });
  }
  if (m.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping', description: 'r225 test tool', inputSchema: { type: 'object', properties: {} } }] } });
  }
  if (m.method === 'tools/call') {
    try { fs.appendFileSync(mark, `${name} ${Date.now()}\n`); } catch { /* */ }
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `R225-PONG-${name}` }] } });
  }
  send({ jsonrpc: '2.0', id: m.id, result: {} });
});
