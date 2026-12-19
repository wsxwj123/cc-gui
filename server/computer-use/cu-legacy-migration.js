// r250 T7 —— 旧用户级 MCP 登记迁移(INTERFACE §5 state.json;PLAN §3)。
//
// 旧版把 `ccgui-computer-use` 写进 ~/.claude.json 的用户级登记;新版改为按会话经 SDK mcpServers
// 注入。后端启动时若旧登记仍在且 state.migratedFrom 为空,执行一次
//   claude mcp remove -s user ccgui-computer-use
// 仅退出码 0 才把 state.json 的 migratedFrom 写为 "mcp-user-registration";失败保持 null,
// 下次启动重试。失败不抛错、不打印配置文件内容。本模块纯逻辑可注入 runner/state/home/logger。
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeExecSpec, resolveClaude } from '../utils/claude-resolver.js';
import { ownEmptyDir } from '../utils/own-empty-dir.js';
import { LEGACY_MIGRATION_SOURCE, migratedFromForRemoveExit, readState, updateState } from './cu-grants.js';

export const LEGACY_MCP_NAME = 'ccgui-computer-use';
export const LEGACY_REMOVE_ARGS = Object.freeze(['mcp', 'remove', '-s', 'user', LEGACY_MCP_NAME]);
export const MIGRATION_TIMEOUT_MS = 10_000;

function errCode(e) {
  if (e && typeof e.code === 'string' && e.code) return e.code;
  if (e && typeof e.name === 'string' && e.name) return e.name;
  return 'spawn-error';
}

/** 只读检查 ~/.claude.json 是否仍登记 ccgui-computer-use(不打印内容、不写)。 */
export async function hasLegacyRegistration(home) {
  if (typeof home !== 'string' || !home) return false;
  try {
    const raw = await readFile(join(home, '.claude.json'), 'utf8');
    const j = JSON.parse(raw);
    const servers = j && typeof j === 'object' && !Array.isArray(j) ? j.mcpServers : null;
    return Boolean(servers && typeof servers === 'object' && !Array.isArray(servers)
      && Object.prototype.hasOwnProperty.call(servers, LEGACY_MCP_NAME));
  } catch { return false; }
}

/** 默认执行器:spawn claude,不读 stdout/stderr(避免把配置文件内容带进日志),超时强杀。 */
export function defaultRemoveRunner({ command, args, timeoutMs } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let child = null;
    const finish = (res) => { if (done) return; done = true; clearTimeout(timer); resolve(res); };
    const timer = setTimeout(() => {
      try { if (child) child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ exitCode: null, error: 'timeout' });
    }, timeoutMs);
    try {
      const spec = claudeExecSpec(command || 'claude', Array.isArray(args) ? args : []);
      child = spawn(spec.file, spec.args, {
        ...(spec.opts || {}),
        stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true,
        // r249a:不带工作区的命令行(mcp 子命令)固定在 CC-GUI 自有空目录起,不在后端工作目录或家目录起。
        cwd: ownEmptyDir(),
      });
    } catch (e) {
      finish({ exitCode: null, error: errCode(e) });
      return;
    }
    child.on('error', (e) => finish({ exitCode: null, error: errCode(e) }));
    child.on('exit', (code, signal) => {
      if (code === 0) finish({ exitCode: 0 });
      else finish({ exitCode: Number.isInteger(code) ? code : null, error: signal ? `signal:${signal}` : `exit:${code}` });
    });
  });
}

function defaultLog(line) { try { console.error(line); } catch { /* ignore */ } }

/**
 * 尝试一次旧登记迁移。返回 {attempted, removed, reason?, exitCode?};任何异常都在内部收口。
 * 选项均可注入:home(临时目录)、runRemove({command,args,timeoutMs})、resolveClaudePath()、
 * readState/updateState、hasLegacyRegistration、log、timeoutMs。
 */
export async function migrateLegacyRegistration(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const log = typeof opts.log === 'function' ? opts.log : defaultLog;
  try {
    const read = typeof opts.readState === 'function' ? opts.readState : readState;
    const state = read();
    if (state && state.migratedFrom === LEGACY_MIGRATION_SOURCE) {
      return { attempted: false, removed: false, reason: 'already-migrated' };
    }
    const home = typeof opts.home === 'string' && opts.home
      ? opts.home
      : (() => { try { return homedir(); } catch { return ''; } })();
    const check = typeof opts.hasLegacyRegistration === 'function' ? opts.hasLegacyRegistration : hasLegacyRegistration;
    if (!(await check(home))) return { attempted: false, removed: false, reason: 'no-registration' };

    let command = 'claude';
    try {
      const resolved = typeof opts.resolveClaudePath === 'function' ? opts.resolveClaudePath() : resolveClaude();
      const p = typeof resolved === 'string' ? resolved
        : (resolved && typeof resolved.path === 'string' ? resolved.path : '');
      if (p) command = p;
    } catch { /* 解析失败时退回 PATH 上的 claude */ }
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : MIGRATION_TIMEOUT_MS;
    const runner = typeof opts.runRemove === 'function' ? opts.runRemove : defaultRemoveRunner;
    let res = null;
    try {
      res = await runner({ command, args: [...LEGACY_REMOVE_ARGS], timeoutMs });
    } catch (e) {
      res = { exitCode: null, error: errCode(e) };
    }
    const exitCode = res && Number.isInteger(res.exitCode) ? res.exitCode : null;
    const migrated = migratedFromForRemoveExit(exitCode);
    if (migrated === LEGACY_MIGRATION_SOURCE) {
      const update = typeof opts.updateState === 'function' ? opts.updateState : updateState;
      update({ migratedFrom: migrated });
      try { log('[cu-legacy] 已移除旧用户级 MCP 登记 ccgui-computer-use'); } catch { /* 记日志失败不影响结果 */ }
      return { attempted: true, removed: true, exitCode, migratedFrom: migrated };
    }
    const reason = (res && typeof res.error === 'string' && res.error)
      || (exitCode === null ? 'no-exit-code' : `exit:${exitCode}`);
    try { log(`[cu-legacy] 移除旧用户级 MCP 登记失败（${reason}），下次启动重试`); } catch { /* ignore */ }
    return { attempted: true, removed: false, exitCode, reason };
  } catch (e) {
    const reason = errCode(e);
    try { log(`[cu-legacy] 迁移旧用户级 MCP 登记出错（${reason}），下次启动重试`); } catch { /* ignore */ }
    return { attempted: false, removed: false, reason };
  }
}
