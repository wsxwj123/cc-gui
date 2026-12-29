#!/usr/bin/env node
// r353 离线假 claude CLI 桩（仅遵循外部 CLI 公开协议，零项目源码导入）
// 支持：--version / workspace-trust / mcp list（可配置延迟）/ plugin list / doctor
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const CTL = process.env.R353_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const CFG_FILE = CTL ? path.join(CTL, 'config.json') : '';
const PID_FILE = process.env.R353_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function appendLog(obj) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* 忽略 */ }
}

if (PID_FILE) {
  try { fs.appendFileSync(PID_FILE, `fake-claude ${process.pid}\n`); } catch { /* 忽略 */ }
}

const cfg = readJson(CFG_FILE, {}) || {};

if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
  const cj = readJson(path.join(HOME, '.claude.json'), {});
  const projects = (cj && typeof cj.projects === 'object' && cj.projects) || {};
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) { trusted = true; break; }
    const up = path.dirname(d);
    if (up === d) break;
  }
  process.stdout.write(`${JSON.stringify({ trusted, directory: cwd, sandbox_limits_files: false })}\n`);
  process.exit(0);
}

if (argv.includes('--version') || argv.includes('-v')) {
  const ver = cfg.version || '2.1.358 (Claude Code)';
  appendLog({ kind: 'version', argv });
  process.stdout.write(`${ver}\n`);
  process.exit(0);
}

if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

if (argv[0] === 'mcp' && argv[1] === 'list') {
  appendLog({ kind: 'mcp-list', argv });
  const delayMs = Number(cfg.mcpListDelayMs || 0);
  if (delayMs > 0) await sleep(delayMs);
  if (typeof cfg.mcpListOutput === 'string') {
    process.stdout.write(cfg.mcpListOutput);
  } else {
    process.stdout.write('Checking MCP server health...\n\nr353-sec-mcp: http://127.0.0.1:6769/mcp (HTTP) - ✓ Connected\n');
  }
  process.exit(0);
}

if (argv[0] === 'plugin' && argv[1] === 'list') {
  appendLog({ kind: 'plugin-list', argv });
  const delayMs = Number(cfg.pluginListDelayMs || 0);
  if (delayMs > 0) await sleep(delayMs);
  if (typeof cfg.pluginListOutput === 'string') {
    process.stdout.write(cfg.pluginListOutput);
  } else if (argv.includes('--json')) {
    process.stdout.write('[]\n');
  } else {
    process.stdout.write('Installed plugins:\n');
  }
  process.exit(0);
}

if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0])) {
  appendLog({ kind: 'subcmd', argv });
  if (argv[0] === 'doctor') {
    process.stdout.write('Claude Code doctor OK\n');
  }
  process.exit(0);
}

appendLog({ kind: 'other', argv });
process.exit(0);
