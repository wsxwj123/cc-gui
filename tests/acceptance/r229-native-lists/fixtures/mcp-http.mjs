#!/usr/bin/env node
// r229 最小 Streamable HTTP MCP 服务器(只回 application/json,不开 SSE)。只听 127.0.0.1。
// 用法: mcp-http.mjs <端口> <日志文件>
// 套件修改:http_ping 加只读注解,补一个带破坏性注解的 http_wipe。
import http from 'node:http';
import { appendFileSync } from 'node:fs';
const [port = '6864', logFile] = process.argv.slice(2);
const note = (s) => { if (logFile) { try { appendFileSync(logFile, `${new Date().toISOString()} http ${s}\n`); } catch {} } };
const handle = (m) => {
  if (m.id === undefined) return null;
  note(`req ${m.method}`);
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'r229-http', version: '0.0.1' } });
  if (m.method === 'tools/list') return ok({ tools: [
    { name: 'http_echo', description: 'echo tool (http)', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'http_ping', description: 'ping (http)', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'http_wipe', description: 'wipe (http)', inputSchema: { type: 'object', properties: {} }, annotations: { destructiveHint: true } },
  ] });
  if (m.method === 'prompts/list') return ok({ prompts: [{ name: 'http_prompt', description: 'sample prompt (http)' }] });
  if (m.method === 'resources/list') return ok({ resources: [] });
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } };
};
http.createServer(async (req, res) => {
  if (req.method !== 'POST') { note(`${req.method} -> 405`); res.writeHead(405).end(); return; }
  const chunks = []; for await (const c of req) chunks.push(c);
  let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
  const out = (Array.isArray(body) ? body : [body]).map(handle).filter(Boolean);
  if (!out.length) { res.writeHead(202).end(); return; }
  res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'r229-sess' });
  res.end(JSON.stringify(Array.isArray(body) ? out : out[0]));
}).listen(Number(port), '127.0.0.1', () => note(`listening ${port}`));
