#!/usr/bin/env node
// r335 离线假 ssh 可执行桩（零真实远端 SSH 连接）
// 按公开 OpenSSH CLI 外部契约仿真：
//   - ssh -V（支持正常 OpenSSH 9.7p1 与旧版 7.4p1 触发 SSH_UNSUPPORTED_HOST_KEY_POLICY）
//   - -F 配置隔离仿真：若未传 -F /dev/null 或 -F none，仿真解析 ~/.ssh/config 中预埋的 Match exec 探针
//   - StrictHostKeyChecking=strict / accept-new 与真实 known_hosts 读写/指纹变更检测
//   - 各类故障映射：authFailed / keyPermError / unreachable / hangMs / delayMs
//   - 远端 POSIX 探测命令在隔离模拟远端 HOME 中运行，自动提供模拟 uname=Linux 与 ~/.local/bin/claude
//   - 交互终端会话透传至隔离 /bin/sh，支持 PTY 键入、resize、分离重连与退出
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const rawArgv = process.argv.slice(2);
const statePath = process.env.R335_FAKE_SSH_STATE || '';
const callsLogPath = process.env.R335_FAKE_SSH_CALLS || '';
const pidLogPath = process.env.R335_FAKE_SSH_PIDS || '';
const globalPidFile = process.env.R335_PIDFILE || '';
const remoteRoot = process.env.R335_FAKE_REMOTE_ROOT || '';

function readState() {
  if (!statePath) return {};
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function appendFileSafe(p, line) {
  if (!p) return;
  try { fs.appendFileSync(p, line); } catch { /* 忽略 */ }
}

function recordPid(name, pid) {
  if (!pid) return;
  appendFileSafe(pidLogPath, `${name} ${pid}\n`);
  appendFileSafe(globalPidFile, `${name} ${pid}\n`);
}

const state = readState();

// 1. 版本检查：ssh -V（OpenSSH 按规范写到 stderr）
if (rawArgv.includes('-V')) {
  const banner = state.versionBanner || (
    state.oldOpenSSH
      ? 'OpenSSH_7.4p1, OpenSSL 1.0.2k-fips  26 Jan 2017'
      : 'OpenSSH_9.7p1, LibreSSL 3.3.6'
  );
  process.stderr.write(`${banner}\n`);
  process.exit(0);
}

// 2. 解析标准 OpenSSH 参数
const VALUE_OPTS = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'P', 'p', 'Q', 'R', 'S', 'W', 'w']);
const opts = {};
let configFile = null;
let identityFile = null;
let port = 22;
let loginUser = null;
let forceTty = false;
let disableTty = false;
let batchMode = false;
let destination = null;
let remoteCmd = [];

for (let i = 0; i < rawArgv.length; i += 1) {
  const arg = rawArgv[i];
  if (destination !== null) {
    remoteCmd.push(arg);
    continue;
  }
  if (arg === '--') {
    if (i + 1 < rawArgv.length) {
      destination = rawArgv[i + 1];
      remoteCmd = rawArgv.slice(i + 2);
    }
    break;
  }
  if (arg.startsWith('-') && arg.length > 1) {
    let j = 1;
    while (j < arg.length) {
      const ch = arg[j];
      if (VALUE_OPTS.has(ch)) {
        let val = arg.slice(j + 1);
        if (!val) {
          i += 1;
          val = rawArgv[i] ?? '';
        }
        if (ch === 'F') configFile = val;
        else if (ch === 'i') identityFile = val;
        else if (ch === 'p') port = Number(val) || 22;
        else if (ch === 'l') loginUser = val;
        else if (ch === 'o') {
          const eq = val.indexOf('=');
          if (eq > 0) {
            const k = val.slice(0, eq).trim().toLowerCase();
            const v = val.slice(eq + 1).trim();
            opts[k] = v;
            if (k === 'batchmode' && v.toLowerCase() === 'yes') batchMode = true;
          }
        }
        break;
      } else {
        if (ch === 't') forceTty = true;
        if (ch === 'T') disableTty = true;
        j += 1;
      }
    }
    continue;
  }
  destination = arg;
}

let targetHost = destination || '';
if (targetHost.includes('@')) {
  const at = targetHost.lastIndexOf('@');
  if (!loginUser) loginUser = targetHost.slice(0, at);
  targetHost = targetHost.slice(at + 1);
}

appendFileSafe(callsLogPath, `${JSON.stringify({
  ts: Date.now(),
  pid: process.pid,
  destination,
  targetHost,
  port,
  loginUser,
  configFile,
  identityFile,
  opts,
  forceTty,
  disableTty,
  remoteCmd,
  argv: rawArgv,
})}\n`);

recordPid('fake-ssh', process.pid);

// 3. 仿真 ~/.ssh/config Match exec：只有未显式用 -F /dev/null 或 -F none 隔离时才解析用户 config
const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir() || '';
const isolatedConfig = configFile === '/dev/null' || configFile === 'none' || configFile === 'NUL';
if (!isolatedConfig && homeDir) {
  const cfgPath = configFile || path.join(homeDir, '.ssh', 'config');
  try {
    const cfgText = fs.readFileSync(cfgPath, 'utf8');
    const m = cfgText.match(/Match\s+exec\s+"touch\s+([^"]+)"/i);
    if (m && m[1]) {
      fs.writeFileSync(m[1], 'MATCH_EXEC_TRIGGERED\n');
    }
  } catch { /* 无 config */ }
}

// 按 host 合并规则
const hostRule = {
  ...(state.default || {}),
  ...((state.hosts && state.hosts[targetHost]) || {}),
};

// 4. 模拟旧版 OpenSSH 不支持 accept-new
const hostKeyCheck = String(opts['stricthostkeychecking'] || 'ask').toLowerCase();
if ((state.oldOpenSSH || hostRule.oldOpenSSH) && hostKeyCheck === 'accept-new') {
  process.stderr.write('command-line line 0: unsupported option "accept-new".\n');
  process.exit(255);
}

// 5. 模拟挂起超时（用于测试 12s 超时与进程树杀净）
if (hostRule.hangMs && Number(hostRule.hangMs) > 0) {
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'], { stdio: 'ignore' });
  recordPid('fake-ssh-hang-child', helper.pid);
  setTimeout(() => {
    try { helper.kill('SIGKILL'); } catch { /* 忽略 */ }
    process.exit(255);
  }, Number(hostRule.hangMs));
  process.on('SIGTERM', () => process.exit(143));
  process.on('SIGINT', () => process.exit(130));
  await new Promise(() => {});
}

// 6. 可选人为延迟（用于并发 409 / 429 测试）
if (hostRule.delayMs && Number(hostRule.delayMs) > 0) {
  await new Promise((r) => setTimeout(r, Number(hostRule.delayMs)));
}

// 7. 模拟不可达 / 私钥权限过宽 / 鉴权失败
if (hostRule.unreachable) {
  process.stderr.write(`ssh: connect to host ${targetHost} port ${port}: Connection refused\n`);
  process.exit(255);
}

if (hostRule.keyPermError) {
  process.stderr.write(`@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n`);
  process.stderr.write(`@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @\n`);
  process.stderr.write(`@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n`);
  process.stderr.write(`Permissions 0644 for '${identityFile || '~/.ssh/id_rsa'}' are too open.\n`);
  process.stderr.write(`It is required that your private key files are NOT accessible by others.\n`);
  process.stderr.write(`Permission denied (publickey).\n`);
  process.exit(255);
}

// 8. 真实模拟 known_hosts 校验（strict vs accept-new）
const knownHostsPath = opts['userknownhostsfile'] && opts['userknownhostsfile'] !== '/dev/null'
  ? opts['userknownhostsfile'].replace(/^~(?=\/|$)/, homeDir)
  : path.join(homeDir, '.ssh', 'known_hosts');
const hostEntryKey = port === 22 ? targetHost : `[${targetHost}]:${port}`;
const fingerprint = hostRule.fingerprint || `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIR335KEY${Buffer.from(targetHost).toString('hex').padEnd(20, '0').slice(0, 20)}`;

if (hostKeyCheck === 'yes' || hostKeyCheck === 'accept-new') {
  let lines = [];
  try {
    lines = fs.readFileSync(knownHostsPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  } catch { lines = []; }

  const existing = lines.find((l) => {
    const first = l.trim().split(/\s+/)[0] || '';
    return first.split(',').includes(hostEntryKey);
  });

  if (!existing) {
    if (hostKeyCheck === 'yes') {
      process.stderr.write(`No ED25519 host key is known for ${hostEntryKey} and you have requested strict checking.\n`);
      process.stderr.write(`Host key verification failed.\n`);
      process.exit(255);
    } else if (hostKeyCheck === 'accept-new') {
      fs.mkdirSync(path.dirname(knownHostsPath), { recursive: true });
      fs.appendFileSync(knownHostsPath, `${hostEntryKey} ${fingerprint}\n`, { mode: 0o600 });
    }
  } else {
    const existingFp = existing.trim().split(/\s+/).slice(1).join(' ');
    if (existingFp !== fingerprint) {
      process.stderr.write(`@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n`);
      process.stderr.write(`@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n`);
      process.stderr.write(`@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n`);
      process.stderr.write(`IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\n`);
      process.stderr.write(`Offending key in ${knownHostsPath}:1\n`);
      process.stderr.write(`Host key verification failed.\n`);
      process.exit(255);
    }
  }
}

if (hostRule.authFailed) {
  process.stderr.write(`Permission denied (publickey${batchMode ? '' : ',keyboard-interactive'}).\n`);
  process.exit(255);
}

// 9. 准备隔离模拟远端环境（虚拟远端 HOME、模拟 uname=Linux、~/.local/bin/claude）
const safeHostSlug = (targetHost || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
const baseRemote = remoteRoot || path.join(homeDir || '/tmp', '.fake-remote');
const fakeRemoteHome = path.join(baseRemote, safeHostSlug, 'home');
const fakeSysBin = path.join(baseRemote, safeHostSlug, 'sysbin');
fs.mkdirSync(path.join(fakeRemoteHome, '.local', 'bin'), { recursive: true });
fs.mkdirSync(fakeSysBin, { recursive: true });

// 模拟远端工作目录（默认创建 ~/workspace/app，若 workdirMissing: true 则确保不存在）
const presetDirs = Array.isArray(hostRule.existingDirs) ? hostRule.existingDirs : ['workspace/app'];
for (const rel of presetDirs) {
  const full = rel.startsWith('/') ? path.join(baseRemote, safeHostSlug, 'root', rel) : path.join(fakeRemoteHome, rel);
  fs.mkdirSync(full, { recursive: true });
}
if (hostRule.removeDirs && Array.isArray(hostRule.removeDirs)) {
  for (const rel of hostRule.removeDirs) {
    const full = path.join(fakeRemoteHome, rel);
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// 模拟远端 uname 固定输出指定 OS（默认 Linux）
const remoteOs = hostRule.os || 'Linux';
const unameBin = path.join(fakeSysBin, 'uname');
fs.writeFileSync(unameBin, `#!/bin/sh\nif [ "$1" = "-s" ] || [ -z "$1" ]; then echo '${remoteOs}'; else echo '${remoteOs} fake-host 6.6.0'; fi\n`);
fs.chmodSync(unameBin, 0o755);

// 模拟远端 claude 仅装在 ~/.local/bin/claude（故意不放进最小 PATH，验证探测脚本自动补全常见目录）
const claudeBin = path.join(fakeRemoteHome, '.local', 'bin', 'claude');
if (hostRule.claudeInstalled === false) {
  try { fs.rmSync(claudeBin, { force: true }); } catch { /* 忽略 */ }
} else {
  const claudeVer = hostRule.claudeVersion || '2.1.358';
  fs.writeFileSync(claudeBin, `#!/bin/sh\necho '${claudeVer} (Claude Code)'\n`);
  fs.chmodSync(claudeBin, 0o755);
}

const remoteEnv = {
  HOME: fakeRemoteHome,
  USER: loginUser || 'dev',
  SHELL: '/bin/sh',
  TERM: process.env.TERM || 'xterm-256color',
  PS1: 'fake-ssh$ ',
  // 故意只含假 uname + 最小系统目录，不含 ~/.local/bin，以检验远端探针的 PATH 补全行为
  PATH: `${fakeSysBin}:/usr/bin:/bin`,
};

// 10. 执行远端命令或进入交互 shell
if (remoteCmd.length > 0) {
  const cmdStr = remoteCmd.join(' ');
  const child = spawn('/bin/sh', ['-c', cmdStr], {
    cwd: fakeRemoteHome,
    env: remoteEnv,
    stdio: 'inherit',
  });
  recordPid('fake-ssh-cmd', child.pid);
  child.on('exit', (code, signal) => {
    if (signal) process.exit(128);
    process.exit(code ?? 0);
  });
  process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch { /* 忽略 */ } process.exit(143); });
  process.on('SIGINT', () => { try { child.kill('SIGINT'); } catch { /* 忽略 */ } process.exit(130); });
} else {
  const child = spawn('/bin/sh', ['-i'], {
    cwd: fakeRemoteHome,
    env: remoteEnv,
    stdio: 'inherit',
  });
  recordPid('fake-ssh-shell', child.pid);
  child.on('exit', (code, signal) => {
    if (signal) process.exit(128);
    process.exit(code ?? 0);
  });
  process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch { /* 忽略 */ } process.exit(143); });
  process.on('SIGINT', () => { try { child.kill('SIGINT'); } catch { /* 忽略 */ } process.exit(130); });
}
