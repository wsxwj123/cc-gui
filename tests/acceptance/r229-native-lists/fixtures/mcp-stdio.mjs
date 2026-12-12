#!/usr/bin/env node
// r229 最小 stdio MCP 服务器:两个工具 + 一个提示。只读写标准输入输出;启动时往日志文件记一行(证明被拉起过)。
// 用法: mcp-stdio.mjs <标签> <日志文件>
// 套件修改(相对 .devflow 里的原脚本):补一个带破坏性注解的工具;prompts/get 正常应答(记 req prompts/get)。
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const [tag = 'stdio', logFile] = process.argv.slice(2);
const note = (s) => { if (logFile) { try { appendFileSync(logFile, `${new Date().toISOString()} ${tag} pid=${process.pid} ${s}\n`); } catch {} } };
note('started');
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  note(`req ${m.method}`);
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {}, prompts: {} }, serverInfo: { name: `r229-${tag}`, version: '0.0.1' } });
  if (m.method === 'tools/list') return ok({ tools: [
    { name: `${tag}_echo`, description: `echo tool (${tag})`, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: `${tag}_ping`, description: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: `${tag}_wipe`, description: 'wipe', inputSchema: { type: 'object', properties: {} }, annotations: { destructiveHint: true } },
  ] });
  if (m.method === 'prompts/list') return ok({ prompts: [{ name: `${tag}_prompt`, description: `sample prompt (${tag})`, arguments: [{ name: 'topic', required: false }] }] });
  if (m.method === 'prompts/get') return ok({ description: `prompt ${m.params?.name}`, messages: [{ role: 'user', content: { type: 'text', text: `R229 prompt text from ${tag}` } }] });
  if (m.method === 'resources/list') return ok({ resources: [] });
  return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
});
rl.on('close', () => { note('stdin closed'); process.exit(0); });
