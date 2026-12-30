#!/usr/bin/env node
// r376-session-provider-isolation 离线假 claude CLI 桩
// 仅遵循 Claude Code CLI stream-json 公开协议与标准 ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN/ANTHROPIC_API_KEY 环境变量。
// 零导入任何项目源码。在收到 user 消息时，若 ANTHROPIC_BASE_URL 指向本机代理，真实发起 POST /v1/messages 请求
// 以验证黑盒并发分流、重定向拦截、删改失效与主动中止。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R376_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const PID_FILE = process.env.R376_PIDFILE || '';

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function appendLog(obj) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* 忽略 */ }
}

function recordPid(label, pid) {
  if (!PID_FILE || !pid) return;
  try { fs.appendFileSync(PID_FILE, `${label} ${pid}\n`); } catch { /* 忽略 */ }
}

function argOf(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

function readJson(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

recordPid('fake-claude-r376', process.pid);

// 1. workspace-trust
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
  out({ trusted, directory: cwd, sandbox_limits_files: false, may_renew_sign_in: true, logout_may_start: true });
  process.exit(0);
}

// 2. --version / -v
if (argv.includes('--version') || argv.includes('-v')) {
  console.log('2.1.358 (Claude Code)');
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

// 4. 非交互子命令
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  process.stdout.write('OK\n');
  process.exit(0);
}

const interactive = argv.includes('--input-format');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curMode = argOf('--permission-mode') || 'default';

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function extractEnvMap(obj) {
  const res = {};
  if (!isPlainObject(obj)) return res;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      res[k] = v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      res[k] = String(v);
    }
  }
  return res;
}

function parseSettingsObject(raw, { allowFile = false } = {}) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) return parsed;
    } catch { /* 若允许文件路径则继续尝试按文件读取 */ }
  }
  if (!allowFile) return null;
  const fromFile = readJson(trimmed, null);
  return isPlainObject(fromFile) ? fromFile : null;
}

function parseCustomHeaders(raw) {
  const out = {};
  if (typeof raw !== 'string' || !raw.trim()) return out;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (!key || /[\r\n]/.test(key) || /[\r\n]/.test(val)) continue;
    out[key.toLowerCase()] = val;
  }
  return out;
}

function shortHash(val) {
  return val ? crypto.createHash('sha256').update(val).digest('hex').slice(0, 12) : '';
}

function safeOrigin(urlStr) {
  if (!urlStr) return '';
  try { return new URL(urlStr).origin; } catch { return 'invalid'; }
}

function redactArgv(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item === '--settings' && i + 1 < args.length) {
      const raw = String(args[i + 1]);
      out.push('--settings', `<redacted-settings len=${raw.length} hash=${shortHash(raw)}>`);
      i += 1;
      continue;
    }
    if (item.startsWith('--settings=')) {
      const raw = item.slice('--settings='.length);
      out.push(`--settings=<redacted-settings len=${raw.length} hash=${shortHash(raw)}>`);
      continue;
    }
    out.push(item);
  }
  return out;
}

function summarizeEnv(envMap) {
  const effBaseUrl = envMap.ANTHROPIC_BASE_URL || '';
  const effAuthToken = envMap.ANTHROPIC_AUTH_TOKEN || '';
  const effApiKey = envMap.ANTHROPIC_API_KEY || '';
  const customHeaders = parseCustomHeaders(envMap.ANTHROPIC_CUSTOM_HEADERS || '');
  return {
    hasBaseUrl: Boolean(effBaseUrl),
    baseUrlOrigin: safeOrigin(effBaseUrl),
    hasAuthToken: Boolean(effAuthToken),
    authTokenLen: effAuthToken.length,
    tokenHash: shortHash(effAuthToken),
    hasApiKey: Boolean(effApiKey),
    apiKeyLen: effApiKey.length,
    apiKeyHash: shortHash(effApiKey),
    hasCustomHeaders: Object.keys(customHeaders).length > 0,
    customHeaderKeys: Object.keys(customHeaders),
  };
}

const cliSettingsArg = argOf('--settings');
let initSettingsEnv = {};

function resolveEffectiveEnv() {
  // 公开 Claude Code CLI 优先级：process.env < ${CONFIG_DIR}/settings.json.env < --settings.env < initialize.request.settings.env
  const merged = { ...extractEnvMap(process.env) };
  const settingsFile = readJson(path.join(CONFIG_DIR, 'settings.json'), null);
  if (settingsFile && isPlainObject(settingsFile.env)) {
    Object.assign(merged, extractEnvMap(settingsFile.env));
  }
  const cliSettingsObj = parseSettingsObject(cliSettingsArg, { allowFile: true });
  if (cliSettingsObj && isPlainObject(cliSettingsObj.env)) {
    Object.assign(merged, extractEnvMap(cliSettingsObj.env));
  }
  if (isPlainObject(initSettingsEnv)) {
    Object.assign(merged, initSettingsEnv);
  }
  return merged;
}

// 只记录布尔/长度/短哈希等脱敏特征，严禁将真实凭据明文写日志
appendLog({
  kind: 'spawn',
  sid,
  argv: redactArgv(argv),
  model: curModel,
  ...summarizeEnv(resolveEffectiveEnv()),
});

async function callUpstreamOnce(promptText) {
  const effEnv = resolveEffectiveEnv();
  const effBaseUrl = effEnv.ANTHROPIC_BASE_URL || '';
  const effAuthToken = effEnv.ANTHROPIC_AUTH_TOKEN || '';
  const effApiKey = effEnv.ANTHROPIC_API_KEY || '';
  if (!effBaseUrl) {
    return { status: 0, text: `NO_BASE_URL:${promptText}`, error: 'missing ANTHROPIC_BASE_URL' };
  }
  const cleanBase = effBaseUrl.replace(/\/+$/, '');
  const endpoint = cleanBase.endsWith('/v1') ? `${cleanBase}/messages` : `${cleanBase}/v1/messages`;
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...parseCustomHeaders(effEnv.ANTHROPIC_CUSTOM_HEADERS || ''),
  };
  if (effAuthToken) {
    headers.authorization = `Bearer ${effAuthToken}`;
  } else if (effApiKey) {
    headers['x-api-key'] = effApiKey;
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: curModel,
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: promptText }],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, text, json };
}

function writeSessionTurn(promptText, replyText) {
  const hash = fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9-]/g, '-');
  const pDir = path.join(CONFIG_DIR, 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  const file = path.join(pDir, `${sid}.jsonl`);
  const uId = crypto.randomUUID();
  const aId = crypto.randomUUID();
  const lines = [
    { sessionId: sid, cwd: process.cwd(), version: '2.1.358', userType: 'external', isSidechain: false, type: 'user', uuid: uId, parentUuid: null, timestamp: new Date().toISOString(), message: { role: 'user', content: promptText } },
    { sessionId: sid, cwd: process.cwd(), version: '2.1.358', userType: 'external', isSidechain: false, type: 'assistant', uuid: aId, parentUuid: uId, timestamp: new Date().toISOString(), message: { id: `msg_${aId.slice(0, 8)}`, type: 'message', role: 'assistant', model: curModel, stop_reason: 'end_turn', content: [{ type: 'text', text: replyText }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  fs.appendFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

if (!interactive) {
  process.stdin.resume();
  console.log('R376_ONESHOT_OK');
  process.exit(0);
}

process.on('SIGTERM', () => {
  appendLog({ kind: 'signal', sid, signal: 'SIGTERM' });
  process.exit(143);
});

out({
  type: 'system',
  subtype: 'init',
  session_id: sid,
  cwd: process.cwd(),
  model: curModel,
  tools: [],
  mcp_servers: [],
  permissionMode: curMode,
  uuid: crypto.randomUUID(),
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg = null;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    if (req.subtype === 'initialize') {
      const parsedInit = parseSettingsObject(req.settings, { allowFile: false });
      if (parsedInit && isPlainObject(parsedInit.env)) {
        initSettingsEnv = extractEnvMap(parsedInit.env);
      }
      appendLog({
        kind: 'initialize',
        sid,
        hasSettings: Boolean(req.settings),
        hasSettingsEnv: Boolean(parsedInit && isPlainObject(parsedInit.env)),
        ...summarizeEnv(resolveEffectiveEnv()),
      });
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [],
            output_style: 'default',
            available_output_styles: ['default'],
            claude_code_version: '2.1.358',
            current_permission_mode: curMode,
            session_state: 'idle',
            capabilities: ['ui_surface_v1', 'interrupt_cancel_queued_v1'],
            work_in_flight: { background_tasks: 0, session_crons: 0, session_cron_list: [], busy: false },
            settings_applied: true,
            mcp_servers_applied: true,
          },
        },
      });
      return;
    }
    if (req.subtype === 'set_model' && req.model) curModel = req.model;
    if (req.subtype === 'set_permission_mode' && req.mode) curMode = req.mode;
    out({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: req.subtype === 'set_model' ? { model: curModel } : { mode: curMode, permission_mode: curMode } },
    });
    return;
  }

  if (msg.type === 'user') {
    const rawContent = msg.message?.content;
    const promptText = typeof rawContent === 'string'
      ? rawContent
      : (Array.isArray(rawContent) ? rawContent.map((b) => b?.text || '').join(' ') : '');

    appendLog({ kind: 'user', sid, promptText: promptText.slice(0, 120) });

    if (promptText.includes('R376_FAIL_DRAFT')) {
      out({ type: 'result', subtype: 'error', is_error: true, session_id: sid, result: 'SIMULATED_DRAFT_FAIL', uuid: crypto.randomUUID() });
      process.exit(1);
    }

    if (promptText.includes('R376_HOLD_TURN')) {
      // 多步回合保持活跃，等待外部删改服务商触发主动中止
      const markerMatch = promptText.match(/R376_MARKER=([A-Za-z0-9_-]+)/);
      if (markerMatch && CTL) {
        fs.writeFileSync(path.join(CTL, `hold-${markerMatch[1]}.ready`), String(process.pid));
      }
      let stepReply = 'HOLDING';
      try {
        const upRes = await callUpstreamOnce(promptText);
        stepReply = `STEP1_STATUS=${upRes.status}`;
      } catch (err) {
        stepReply = `STEP1_ERR=${String(err?.message || err)}`;
      }
      out({
        type: 'assistant',
        session_id: sid,
        uuid: crypto.randomUUID(),
        parent_tool_use_id: null,
        message: { id: `msg_hold_${crypto.randomBytes(3).toString('hex')}`, type: 'message', role: 'assistant', model: curModel, stop_reason: 'tool_use', content: [{ type: 'text', text: stepReply }] },
      });
      // 等待被中止或最长 15s
      await sleep(15_000);
      out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'HOLD_TIMEOUT', uuid: crypto.randomUUID() });
      return;
    }

    if (promptText.includes('R376_CALL_UPSTREAM')) {
      let replyText = '';
      let isErr = false;
      try {
        const upRes = await callUpstreamOnce(promptText);
        appendLog({ kind: 'upstream_result', sid, status: upRes.status, bodySample: upRes.text.slice(0, 300) });
        if (upRes.status >= 200 && upRes.status < 300) {
          const textBlock = upRes.json?.content?.find?.((b) => b?.type === 'text')?.text || upRes.text.slice(0, 200);
          replyText = `UPSTREAM_200:${textBlock}`;
        } else {
          isErr = true;
          replyText = `UPSTREAM_ERR:${upRes.status}:${upRes.text.slice(0, 240)}`;
        }
      } catch (err) {
        isErr = true;
        replyText = `UPSTREAM_THROW:${String(err?.message || err)}`;
      }
      writeSessionTurn(promptText, replyText);
      out({
        type: 'assistant',
        session_id: sid,
        uuid: crypto.randomUUID(),
        parent_tool_use_id: null,
        message: { id: `msg_${crypto.randomBytes(4).toString('hex')}`, type: 'message', role: 'assistant', model: curModel, stop_reason: 'end_turn', content: [{ type: 'text', text: replyText }] },
      });
      out({
        type: 'result',
        subtype: isErr ? 'error' : 'success',
        is_error: isErr,
        session_id: sid,
        result: replyText,
        uuid: crypto.randomUUID(),
      });
      return;
    }

    const replyText = `FAKE_REPLY:${promptText}`;
    writeSessionTurn(promptText, replyText);
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: { id: `msg_${crypto.randomBytes(4).toString('hex')}`, type: 'message', role: 'assistant', model: curModel, stop_reason: 'end_turn', content: [{ type: 'text', text: replyText }] },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: replyText, uuid: crypto.randomUUID() });
  }
});
