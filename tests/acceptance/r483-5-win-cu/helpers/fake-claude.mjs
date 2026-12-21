#!/usr/bin/env node
// r483-5 自备精简假 claude CLI：应答 --version / workspace-trust / stream-json，记录 spawn.jsonl。
import '../../fake-workspace-trust.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};
const appendJson = (file, o) => {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.appendFileSync(path.join(CTL, file), `${JSON.stringify(o)}\n`);
  } catch { /* ignore */ }
};

if (argv.includes('--version') || argv.includes('-v')) {
  appendJson('spawn.jsonl', { at: new Date().toISOString(), pid: process.pid, kind: 'version', argv, cwd: process.cwd() });
  console.log('99.0.0 (Claude Code)');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}
if (['mcp', 'plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0])) {
  if (argv[0] === 'mcp' && argv.includes('list')) console.log('No MCP servers configured.');
  process.exit(0);
}

const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
appendJson('spawn.jsonl', { at: new Date().toISOString(), pid: process.pid, kind: 'session', sid, cwd, argv });

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const emitRound = () => {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: 'claude-sonnet-4-6', tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { id: 'msg_r483', role: 'assistant', model: 'claude-sonnet-4-6', type: 'message', content: [{ type: 'text', text: 'R483 OK' }], stop_reason: 'end_turn', usage: USAGE } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R483 OK', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
};

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) {
  emitRound();
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type === 'user') emitRound();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
