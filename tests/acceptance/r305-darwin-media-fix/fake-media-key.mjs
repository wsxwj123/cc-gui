#!/usr/bin/env node
/**
 * r305 隔离黑盒验收专用 darwin-media-key 辅助组件替身。
 * 严格实现接口文档第五节公开 CLI 契约：
 * - --self-test    : 通过退出 0 输出 SELFTEST_OK；配置失败时退出 3
 * - --check-access : 有权退出 0 输出 ACCESS_OK；无权退出 5 写 stderr ERR:NO_POST_EVENT_ACCESS
 * - play|next|prev : 成功退出 0 输出 OK；无权退出 5；校验失败退出 1–4；记录审计日志
 */

import fs from 'node:fs';

const STATE_FILE = process.env.R305_STATE_FILE;
const AUDIT_FILE = process.env.R305_AUDIT_FILE;

function appendAudit(entry) {
  if (!AUDIT_FILE) return;
  try {
    fs.appendFileSync(AUDIT_FILE, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf8');
  } catch { /* 忽略 */ }
}

function readState() {
  if (!STATE_FILE || !fs.existsSync(STATE_FILE)) {
    return { hasPostEventAccess: true, postEventFailCode: 0, selfTestFail: false };
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

const args = process.argv.slice(2);
const state = readState();

if (args.length !== 1) {
  appendAudit({ type: 'media_key_invalid', args });
  process.stderr.write('ERR:INVALID_ARGS\n');
  process.exit(1);
}

const cmd = args[0];

if (cmd === '--self-test') {
  appendAudit({ type: 'media_key_selftest', fail: Boolean(state.selfTestFail) });
  if (state.selfTestFail) {
    process.stderr.write('ERR:SELFTEST_FAILED\n');
    process.exit(3);
  }
  process.stdout.write('SELFTEST_OK\n');
  process.exit(0);
}

if (cmd === '--check-access') {
  const hasAccess = state.hasPostEventAccess !== false;
  appendAudit({ type: 'media_key_check_access', hasAccess });
  if (!hasAccess) {
    process.stderr.write('ERR:NO_POST_EVENT_ACCESS\n');
    process.exit(5);
  }
  process.stdout.write('ACCESS_OK\n');
  process.exit(0);
}

if (cmd === 'play' || cmd === 'next' || cmd === 'prev') {
  const hasAccess = state.hasPostEventAccess !== false;
  const failCode = Number(state.postEventFailCode || 0);
  if (!hasAccess) {
    appendAudit({ type: 'media_key', key: cmd, ok: false, reason: 'NO_POST_EVENT_ACCESS' });
    process.stderr.write('ERR:NO_POST_EVENT_ACCESS\n');
    process.exit(5);
  }
  if (failCode >= 1 && failCode <= 4) {
    appendAudit({ type: 'media_key', key: cmd, ok: false, reason: `EVENT_FAIL_${failCode}`, exitCode: failCode });
    process.stderr.write(`ERR:EVENT_VERIFY_FAILED_${failCode}\n`);
    process.exit(failCode);
  }
  appendAudit({ type: 'media_key', key: cmd, ok: true });
  process.stdout.write('OK\n');
  process.exit(0);
}

appendAudit({ type: 'media_key_invalid', args });
process.stderr.write(`ERR:UNKNOWN_CMD:${cmd}\n`);
process.exit(1);
