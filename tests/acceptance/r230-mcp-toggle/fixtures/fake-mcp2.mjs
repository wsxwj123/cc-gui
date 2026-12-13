#!/usr/bin/env node
// r230 修订实验用假 MCP stdio 服务器。参数: <标签> <日志文件> <模式>
// 模式: normal 正常;slow 收到 initialize 后 20 秒才回;stubborn 不理会 SIGTERM/SIGINT/SIGHUP 与标准输入关闭;die 启动即退出(码 1)。
import { appendFileSync } from 'node:fs';
const [label = 'x', log = '', mode = 'normal'] = process.argv.slice(2);
const note = (what) => { if (log) { try { appendFileSync(log, `${Date.now()} ${what} label=${label} pid=${process.pid} ppid=${process.ppid} mode=${mode}\n`); } catch {} } };
note('start');
if (mode === 'die') { note('exit-die'); process.exit(1); }
let buf = '';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.id === null) continue;
    if (m.method === 'initialize') {
      const reply = () => send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `fake-${label}`, version: '0.0.1' } } });
      if (mode === 'slow') { note('init-delayed-20s'); setTimeout(() => { note('init-replied-late'); reply(); }, 20000); } else reply();
    } else if (m.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: `tool_${label.replace(/[^A-Za-z0-9_-]/g, '_')}`, description: 'fake', inputSchema: { type: 'object', properties: {} } }] } });
    } else if (m.method === 'ping') {
      send({ jsonrpc: '2.0', id: m.id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
    }
  }
});
if (mode === 'stubborn') {
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => note(`ignored-${sig}`));
  process.stdin.on('end', () => note('ignored-stdin-end'));
  setInterval(() => {}, 1000);
} else {
  process.stdin.on('end', () => { note('exit-stdin-end'); process.exit(0); });
  process.on('SIGTERM', () => { note('exit-sigterm'); process.exit(0); });
  process.on('SIGINT', () => { note('exit-sigint'); process.exit(0); });
}
