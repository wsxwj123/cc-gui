#!/usr/bin/env node
// r250 假命令行(只说 stream-json)。每次被拉起都把 argv 与相关环境记到 <CTL>/spawn.jsonl,供黑盒断言 MCP 注入与工具名单。
import '../../fake-workspace-trust.mjs'; // 应答 `workspace-trust --json`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); if (i >= 0) return argv[i + 1]; const eq = argv.find((a) => a.startsWith(`${n}=`)); return eq === undefined ? undefined : eq.slice(n.length + 1); };
const stamp = () => new Date().toISOString();
const appendJson = (file, o) => { try { fs.mkdirSync(CTL, { recursive: true }); fs.appendFileSync(path.join(CTL, file), `${JSON.stringify(o)}\n`); } catch { /* 忽略 */ } };
const pickEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CUA_|CCGUI_|CLAUDE_CODE_|ANTHROPIC_)/.test(k)).sort());

if (argv.includes('--version') || argv.includes('-v')) {
  appendJson('spawn.jsonl', { at: stamp(), pid: process.pid, kind: 'version', argv, cwd: process.cwd() });
  console.log('99.0.0 (Claude Code)'); process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }
if (['mcp', 'plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0])) {
  appendJson('spawn.jsonl', { at: stamp(), pid: process.pid, kind: 'subcommand', argv, cwd: process.cwd() });
  if (argv[0] === 'mcp' && argv.includes('list')) console.log('No MCP servers configured.');
  process.exit(0);
}

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const interactive = argv.includes('--input-format');
appendJson('spawn.jsonl', { at: stamp(), pid: process.pid, kind: 'session', sid, cwd, argv, env: pickEnv(), interactive });

const TITLE_GEN = /cgui-title-/.test(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const MODEL = 'claude-opus-5';
const VERSION = '2.1.341';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const append = (line) => { if (TITLE_GEN) return; try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(path.join(PROJ, `${sid}.jsonl`), `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ } };
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
let lastUuid = null;
function transcriptUser(content, isMeta = false) {
  if (lastUuid === null && !argOf('--resume') && typeof content === 'string') append({ type: 'summary', summary: content.slice(0, 40) || '新会话', leafUuid: crypto.randomUUID() });
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, promptId: 'r250-fake', type: 'user', isMeta, message: { role: 'user', content }, uuid, timestamp: stamp(), permissionMode: 'default', ...baseFields() });
  lastUuid = uuid;
}
function transcriptAssistant(id, content, stop) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stop, stop_sequence: null, stop_details: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), effort: 'high', ...baseFields() });
  lastUuid = uuid;
}
const emitInit = () => out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: argOf('--permission-mode') || 'default', uuid: crypto.randomUUID() });
const emitSuccess = (text) => out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: text, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });

async function runRound(text) {
  if (TITLE_GEN) { emitInit(); out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id: crypto.randomBytes(3).toString('hex'), role: 'assistant', model: MODEL, type: 'message', content: [{ type: 'text', text: '短标题' }], stop_reason: 'end_turn', usage: USAGE } }); emitSuccess('短标题'); return; }
  transcriptUser(String(text || ''));
  emitInit();
  await sleep(120);
  const id = `r250_${crypto.randomBytes(3).toString('hex')}`;
  const body = [{ type: 'text', text: `R250OK 收到 ${crypto.randomBytes(2).toString('hex')}` }];
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content: body, stop_reason: 'end_turn', usage: USAGE } });
  transcriptAssistant(id, body, 'end_turn');
  emitSuccess(body[0].text);
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound(printArg); process.exit(0); }
const queue = []; let running = false;
async function pump() { if (running) return; running = true; while (queue.length) await runRound(queue.shift()); running = false; }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== 'user') return;
  const c = msg.message && msg.message.content;
  queue.push(typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b.text || '').join('') : ''));
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
