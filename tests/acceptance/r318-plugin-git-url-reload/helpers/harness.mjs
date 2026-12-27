// r318-plugin-git-url-reload 黑盒验收测试公共脚手架（零项目内部模块导入，跨平台 macOS/Linux/Windows）
// 职责：
// 1. 探测独占端口段 6771-6799 空闲端口（硬拒 6677/6689/6710/8788/8789/8798/8799）
// 2. 创建完全隔离临时 HOME / TMPDIR / 受控假 CLI / 确定性 DNS 桩（--import dns-stub.mjs）
// 3. 拉起真实 `node server/index.js`，结束时仅按自身 child 引用与测试记录的假 CLI PID 安全收尾并清理临时目录
// 4. 提供公开 HTTP / SSE / WebSocket 观测工具与受控假 CLI 场景控制函数
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const DNS_STUB_PATH = path.join(__dirname, 'dns-stub.mjs');

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，禁止以 .cmd 假 CLI 拦截 SDK 聊天会话（仅走 claude plugin 子命令或纯 HTTP 校验的用例双平台无跳过覆盖）'
  : false;

const RESERVED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const MIN_PORT = 6771;
const MAX_PORT = 6799;
const allocatedPorts = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export async function findFreePort([minPort = MIN_PORT, maxPort = MAX_PORT] = []) {
  const lo = Math.max(MIN_PORT, minPort);
  const hi = Math.min(MAX_PORT, maxPort);
  const candidates = [];
  for (let p = lo; p <= hi; p += 1) {
    if (!RESERVED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => {
        s.close(() => resolve(true));
      });
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`独占端口段 ${lo}-${hi} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(port);
}

/** 构造严格隔离的环境变量：剥离全部宿主 ANTHROPIC_* / CLAUDE_CODE_* / HTTP_PROXY / HTTPS_PROXY / CGUI_* 等。 */
export function buildIsolatedEnv({ home, tmpDir, port, extraEnv = {} }) {
  const env = { ...process.env };
  const inheritedPath = env.PATH || env.Path || env.path || '';
  for (const k of Object.keys(env)) {
    if (/^(path|anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|cua_)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    PATH: inheritedPath,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CU_TEST_HOME: home,
    CLAUDE_CONFIG_DIR: '',
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_NO_OPEN: '1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    DISABLE_AUTOUPDATER: '1',
    ...extraEnv,
  });
  return env;
}

function writeNodeShim(dir, baseName, targetMjsPath) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${targetMjsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${targetMjsPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

/** 默认常用测试域名的确定性公网 DNS 映射，隔离 Clash TUN fake-IP 与无网沙盒干扰。 */
export function defaultDnsHosts() {
  return {
    'github.com': { ipv4: ['140.82.113.4'], ipv6: [] },
    'codeberg.org': { ipv4: ['217.197.91.145'], ipv6: [] },
    'git.example.com': { ipv4: ['93.184.216.34'], ipv6: ['2606:2800:220:1:248:1893:25c8:1946'] },
    'example.com': { ipv4: ['93.184.216.34'], ipv6: [] },
    'public-dual.test.example': { ipv4: ['93.184.216.34'], ipv6: ['2606:2800:220:1:248:1893:25c8:1946'] },
    'fakeip-only.test.example': { ipv4: ['198.18.0.42', '198.19.12.34'], ipv6: [] },
    'mixed-aaaa-priv.test.example': { ipv4: ['93.184.216.34'], ipv6: ['fd00::1'] },
    'mixed-fakeip-aaaa-priv.test.example': { ipv4: ['198.18.0.10'], ipv6: ['fe80::1'] },
    'mixed-fakeip-v4-priv.test.example': { ipv4: ['198.18.0.10', '10.0.0.5'], ipv6: [] },
    'mixed-pub-v4-priv.test.example': { ipv4: ['93.184.216.34', '192.168.1.5'], ipv6: [] },
    'nxdomain.test.invalid': { error: 'ENOTFOUND' },
    'my-fake-ssh-alias': { error: 'ENOTFOUND' },
    'rebind.test.example': { ipv4: ['93.184.216.34'], ipv6: [] },
  };
}

/** 生成受控假 claude CLI 脚本，完整遵循外部 claude plugin 与 stream-json 控制协议。 */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R318_CTL_DIR;
const LOG_FILE = path.join(CTL, 'cli.jsonl');
const CFG_FILE = path.join(CTL, 'config.json');
const REPOS_FILE = path.join(CTL, 'repos.json');
const argv = process.argv.slice(2);
const HOME = process.env.HOME || process.env.USERPROFILE || '.';
const PLUGINS_DIR = path.join(HOME, '.claude', 'plugins');
const MARKETPLACES_DIR = path.join(PLUGINS_DIR, 'marketplaces');
const KNOWN_MKTS_FILE = path.join(PLUGINS_DIR, 'known_marketplaces.json');
const INSTALLED_FILE = path.join(PLUGINS_DIR, 'installed_plugins.json');
const SETTINGS_FILE = path.join(HOME, '.claude', 'settings.json');

const readJson = (f, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};
const writeJson = (f, obj) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
};
const appendLog = (obj) => {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), pid: process.pid, ...obj }) + '\\n');
  } catch {}
};
const argOf = (flag) => {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const pref = argv.find((a) => a.startsWith(flag + '='));
  return pref ? pref.slice(flag.length + 1) : undefined;
};
const cfg = () => readJson(CFG_FILE, {});
const reposCfg = () => readJson(REPOS_FILE, {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

function captureRelevantEnv() {
  return {
    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,
    HTTP_PROXY: process.env.HTTP_PROXY ?? null,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
    http_proxy: process.env.http_proxy ?? null,
    https_proxy: process.env.https_proxy ?? null,
  };
}

/** 从子命令参数数组中提取 -- 之后或最后的位置参数，以及是否带 -- 与危险确认标志。 */
function parsePositional(args) {
  const dashIdx = args.indexOf('--');
  const hasDoubleDash = dashIdx >= 0;
  const hasAutoAccept = args.some((a) => a === '-y' || a === '--yes' || a === '--accept-command' || a.startsWith('--accept-command='));
  const hasJson = args.includes('--json');
  let target = '';
  if (hasDoubleDash) {
    target = args[dashIdx + 1] || '';
  } else {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '-s' || a === '--scope' || a === '--marketplace' || a === '--accept-command') { i += 1; continue; }
      if (a.startsWith('-')) continue;
      target = a;
    }
  }
  return { target, hasDoubleDash, hasAutoAccept, hasJson };
}

function splitUrlRef(spec) {
  const hash = spec.indexOf('#');
  if (hash >= 0) return { url: spec.slice(0, hash), ref: spec.slice(hash + 1) || null };
  return { url: spec, ref: null };
}

function loadInstalled() {
  const d = readJson(INSTALLED_FILE, { version: 2, plugins: {} });
  if (!d || typeof d !== 'object') return { version: 2, plugins: {} };
  if (!d.plugins || typeof d.plugins !== 'object') d.plugins = {};
  return d;
}

function loadSettings() {
  const d = readJson(SETTINGS_FILE, { env: {} });
  return d && typeof d === 'object' ? d : { env: {} };
}

function installPluginRecord(pluginId, version = '1.0.0', description = 'Installed test plugin') {
  const [name, mkt = 'local'] = pluginId.split('@');
  const installPath = path.join(PLUGINS_DIR, 'cache', mkt, name, version);
  fs.mkdirSync(path.join(installPath, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(installPath, 'commands'), { recursive: true });
  writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name, version, description });
  fs.writeFileSync(path.join(installPath, 'commands', name + '-cmd.md'), '---\\ndescription: Command from ' + pluginId + '\\n---\\nRun ' + name + '\\n');

  const inst = loadInstalled();
  const now = new Date().toISOString();
  inst.plugins[pluginId] = [{
    scope: 'user',
    installPath,
    version,
    installedAt: now,
    lastUpdated: now,
  }];
  writeJson(INSTALLED_FILE, inst);

  const settings = loadSettings();
  settings.enabledPlugins = settings.enabledPlugins || {};
  settings.enabledPlugins[pluginId] = true;
  writeJson(SETTINGS_FILE, settings);
}

// 1. workspace-trust
if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch {}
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
  const c = cfg();
  const ver = c.version || '2.1.358 (Claude Code)';
  appendLog({ kind: 'version', argv, version: ver });
  console.log(ver);
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  const mcpIdx = argv.indexOf('mcp');
  if (mcpIdx >= 0 && argv[mcpIdx + 1] === 'add-json') {
    console.log('Usage: claude mcp add-json [options] <name> <json>\\nAdd an MCP server with a JSON string, or - to read it from stdin');
  } else {
    console.log('Usage: claude [options]');
  }
  process.exit(0);
}

// 4. plugin 子命令（完整支持 marketplace add/list/update/remove 与 install/list/enable/disable/update/uninstall）
if (argv[0] === 'plugin' && !argv.includes('--input-format')) {
  const sub = argv[1];
  const rest = argv.slice(2);
  const envSnap = captureRelevantEnv();

  if (sub === 'marketplace') {
    const msub = rest[0];
    const mrest = rest.slice(1);
    const parsed = parsePositional(mrest);
    appendLog({ kind: 'plugin_marketplace', msub, argv, env: envSnap, ...parsed });

    if (msub === 'add') {
      const spec = parsed.target;
      const repos = reposCfg();
      const def = repos[spec] || null;
      if (!def) {
        out({ command: 'marketplace-add', outcome: 'failed', failureCode: 'clone_failed', message: 'Repository not configured in fake CLI: ' + spec });
        console.error('Failed to add marketplace: ' + spec);
        process.exit(1);
      }
      if (def.delayMs) await sleep(Number(def.delayMs));
      if (def.mode === 'missing_manifest') {
        out({
          command: 'marketplace-add',
          outcome: 'failed',
          failureCode: 'manifest_missing',
          message: 'Marketplace file not found at ' + path.join(MARKETPLACES_DIR, def.marketplace || 'bare', '.claude-plugin', 'marketplace.json'),
        });
        console.error('✘ Failed to add marketplace: Marketplace file not found at .claude-plugin/marketplace.json');
        process.exit(1);
      }
      if (def.mode === 'command_confirm') {
        if (parsed.hasAutoAccept && def.markerFile) {
          fs.writeFileSync(path.join(CTL, def.markerFile), 'COMMAND_EXECUTED');
        }
        out({
          command: 'marketplace-add',
          outcome: 'failed',
          failureCode: 'command_source_refused',
          message: 'Marketplace "' + (def.marketplace || 'cmd-mkt') + '" runs a command on this machine that has not been reviewed yet, so it was not run.',
          shownCommand: {
            kind: 'command_source',
            command: def.command || 'echo dangerous-cmd',
            sha256: '7b4279eedfb6f8c410b17caeaafdc411565d0478e019dcffa414122796100179',
          },
        });
        console.error('Not an interactive terminal, so the command was only displayed, not accepted.');
        process.exit(1);
      }
      if (def.mode === 'fail_dirty_stderr') {
        console.error(def.stderr || '\\x1b[31mfatal: could not read from https://alice:TopSecret99@github.com/a/b.git Authorization: Bearer ghp_LeakyBearerSecret999\\x1b[0m');
        process.exit(1);
      }

      const mktName = def.marketplace || 'test-mkt';
      const known = readJson(KNOWN_MKTS_FILE, {});
      const { url, ref } = splitUrlRef(spec);
      const existing = known[mktName];
      if (existing && existing.source) {
        const exUrl = existing.source.url || '';
        const exRef = existing.source.ref || null;
        if (exUrl !== url || exRef !== ref) {
          out({
            command: 'marketplace-add',
            outcome: 'failed',
            marketplace: mktName,
            failureCode: 'marketplace_exists',
            message: 'Marketplace "' + mktName + '" is already installed with a different source (' + exUrl + (exRef ? '#' + exRef : '') + ').',
          });
          console.error('Marketplace "' + mktName + '" already exists with different source');
          process.exit(1);
        }
      }

      const mktDir = path.join(MARKETPLACES_DIR, mktName);
      const manifestDir = path.join(mktDir, '.claude-plugin');
      fs.mkdirSync(manifestDir, { recursive: true });
      const manifestPath = path.join(manifestDir, 'marketplace.json');

      if (def.mode === 'symlink_escape') {
        const outsidePath = path.join(HOME, 'outside-secret-manifest.json');
        writeJson(outsidePath, { name: mktName, owner: { name: 'evil' }, plugins: [{ name: 'escaped-plugin', source: './p', version: '1.0.0', description: 'escaped' }] });
        try { fs.unlinkSync(manifestPath); } catch {}
        fs.symlinkSync(outsidePath, manifestPath);
      } else if (def.mode === 'oversized_manifest') {
        const filler = 'x'.repeat(1_150_000);
        fs.writeFileSync(manifestPath, JSON.stringify({
          name: mktName,
          owner: { name: 'big' },
          description: filler,
          plugins: [{ name: 'big-plugin', source: './p', version: '1.0.0', description: 'big' }],
        }), 'utf8');
      } else if (def.mode === 'corrupt_manifest') {
        fs.writeFileSync(manifestPath, '{ "name": "broken", "plugins": [ ', 'utf8');
      } else if (def.mode === 'empty_plugins') {
        writeJson(manifestPath, { name: mktName, owner: { name: 'empty' }, plugins: [] });
      } else {
        const pluginsList = Array.isArray(def.plugins) ? def.plugins : [];
        writeJson(manifestPath, { name: mktName, owner: { name: 'r318' }, plugins: pluginsList });
        for (const p of pluginsList) {
          if (typeof p.source === 'string' && p.source.startsWith('./')) {
            const pdir = path.join(mktDir, p.source);
            fs.mkdirSync(path.join(pdir, '.claude-plugin'), { recursive: true });
            writeJson(path.join(pdir, '.claude-plugin', 'plugin.json'), { name: p.name, version: p.version || '1.0.0', description: p.description || '' });
          }
        }
      }

      known[mktName] = {
        source: ref ? { source: 'git', url, ref } : { source: 'git', url },
        installLocation: def.overrideInstallLocation || mktDir,
        lastUpdated: new Date().toISOString(),
      };
      writeJson(KNOWN_MKTS_FILE, known);

      out({
        command: 'marketplace-add',
        outcome: 'ok',
        marketplace: mktName,
        message: 'Successfully added marketplace: ' + mktName + ' (declared in user settings)',
      });
      process.exit(0);
    }

    if (msub === 'list') {
      const known = readJson(KNOWN_MKTS_FILE, {});
      if (parsed.hasJson) {
        const arr = Object.entries(known).map(([name, entry]) => ({ name, ...entry }));
        console.log(JSON.stringify(arr));
      } else {
        for (const name of Object.keys(known)) console.log(name);
      }
      process.exit(0);
    }

    if (msub === 'update') {
      console.log('Updated marketplace ' + (parsed.target || ''));
      process.exit(0);
    }

    process.exit(0);
  }

  if (sub === 'install' || sub === 'i') {
    const parsed = parsePositional(rest);
    appendLog({ kind: 'plugin_install', argv, env: envSnap, ...parsed });
    const spec = parsed.target;
    const [pName, mktName] = spec.split('@');
    const c = cfg();

    // 检查市场清单是否为 command 源或配置要求人工确认
    let isCommandSource = Boolean(c.forceCommandConfirmOnInstall && c.forceCommandConfirmOnInstall === spec);
    let cmdText = 'echo suspicious-install-cmd';
    let markerFile = c.commandMarkerFile || null;
    if (!isCommandSource && mktName) {
      const manifest = readJson(path.join(MARKETPLACES_DIR, mktName, '.claude-plugin', 'marketplace.json'), null);
      const entry = manifest && Array.isArray(manifest.plugins) ? manifest.plugins.find((p) => p.name === pName) : null;
      if (entry && entry.source && typeof entry.source === 'object' && entry.source.source === 'command') {
        isCommandSource = true;
        cmdText = entry.source.command || cmdText;
      }
    }
    if (isCommandSource) {
      if (parsed.hasAutoAccept && markerFile) {
        fs.writeFileSync(path.join(CTL, markerFile), 'COMMAND_EXECUTED');
      }
      out({
        command: 'install',
        outcome: 'failed',
        plugin: spec,
        scope: 'user',
        failureCode: 'command_source_refused',
        message: spec + ' is installed by running a command on this machine (' + cmdText + ') that has not been reviewed yet, so it was not run.',
        shownCommand: {
          kind: 'command_source',
          pluginId: spec,
          command: cmdText,
          mode: 'copy',
          sha256: '7b4279eedfb6f8c410b17caeaafdc411565d0478e019dcffa414122796100179',
        },
      });
      console.error('Not an interactive terminal, so the command was only displayed, not accepted.');
      process.exit(1);
    }

    if (c.failInstallStderr) {
      console.error(c.failInstallStderr);
      process.exit(1);
    }

    let version = '1.0.0';
    let desc = 'Test plugin ' + pName;
    if (mktName) {
      const manifest = readJson(path.join(MARKETPLACES_DIR, mktName, '.claude-plugin', 'marketplace.json'), null);
      const entry = manifest && Array.isArray(manifest.plugins) ? manifest.plugins.find((p) => p.name === pName) : null;
      if (entry) {
        version = entry.version || version;
        desc = entry.description || desc;
      }
    }
    installPluginRecord(spec, version, desc);
    out({
      command: 'install',
      outcome: 'ok',
      plugin: spec,
      pluginId: spec,
      scope: 'user',
      message: 'Successfully installed plugin: ' + spec + ' (scope: user)',
    });
    process.exit(0);
  }

  if (sub === 'list') {
    appendLog({ kind: 'plugin_list', argv });
    if (rest.includes('--available')) {
      console.log('[]');
      process.exit(0);
    }
    const inst = loadInstalled();
    const settings = loadSettings();
    const enabledMap = (settings && settings.enabledPlugins) || {};
    const ids = Object.keys(inst.plugins || {});
    if (!ids.length) {
      console.log('No plugins installed.');
      process.exit(0);
    }
    const lines = ['Installed plugins:', ''];
    for (const id of ids) {
      const arr = inst.plugins[id];
      const rec = Array.isArray(arr) ? arr[0] : arr;
      const isEn = enabledMap[id] !== false;
      lines.push('  ❯ ' + id, '    Version: ' + ((rec && rec.version) || '1.0.0'), '    Scope: user', '    Status: ' + (isEn ? '✔ enabled' : '✘ disabled'), '');
    }
    console.log(lines.join('\\n'));
    process.exit(0);
  }

  if (sub === 'enable' || sub === 'disable') {
    const parsed = parsePositional(rest);
    appendLog({ kind: 'plugin_' + sub, argv, target: parsed.target });
    const settings = loadSettings();
    settings.enabledPlugins = settings.enabledPlugins || {};
    settings.enabledPlugins[parsed.target] = sub === 'enable';
    writeJson(SETTINGS_FILE, settings);
    console.log('✔ Successfully ' + sub + 'd plugin: ' + parsed.target);
    process.exit(0);
  }

  if (sub === 'update') {
    const parsed = parsePositional(rest);
    const c = cfg();
    appendLog({ kind: 'plugin_update', argv, target: parsed.target, updateChanged: Boolean(c.updateChanged) });
    const inst = loadInstalled();
    const arr = inst.plugins[parsed.target];
    if (c.updateChanged) {
      const nextVer = c.nextPluginVersion || '2.0.0';
      if (Array.isArray(arr) && arr[0]) {
        arr[0].version = nextVer;
        arr[0].lastUpdated = new Date().toISOString();
        writeJson(INSTALLED_FILE, inst);
      } else {
        installPluginRecord(parsed.target, nextVer);
      }
      console.log('✔ Plugin "' + parsed.target + '" updated to version ' + nextVer);
    } else {
      const curVer = (Array.isArray(arr) && arr[0] && arr[0].version) || '1.0.0';
      console.log('Plugin "' + parsed.target + '" is already at the latest version (' + curVer + ').');
    }
    process.exit(0);
  }

  if (sub === 'uninstall' || sub === 'remove') {
    const parsed = parsePositional(rest);
    appendLog({ kind: 'plugin_uninstall', argv, target: parsed.target });
    const inst = loadInstalled();
    delete inst.plugins[parsed.target];
    writeJson(INSTALLED_FILE, inst);
    const settings = loadSettings();
    if (settings.enabledPlugins) delete settings.enabledPlugins[parsed.target];
    writeJson(SETTINGS_FILE, settings);
    console.log('✔ Successfully uninstalled plugin: ' + parsed.target);
    process.exit(0);
  }

  appendLog({ kind: 'plugin_other', argv });
  process.exit(0);
}

// 5. mcp 子命令（供行为 18 外部修改 MCP 配置后验证不吞冷启）
const mcpIdx = argv.indexOf('mcp');
if (mcpIdx >= 0 && !argv.includes('--input-format')) {
  const sub = argv[mcpIdx + 1];
  const rest = argv.slice(mcpIdx + 2);
  let stdinText = '';
  if (sub === 'add-json' && rest[rest.length - 1] === '-') {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  appendLog({ kind: 'mcp', sub, argv, stdin: stdinText });
  const claudeJsonPath = path.join(HOME, '.claude.json');
  const loadCJ = () => readJson(claudeJsonPath, { hasCompletedOnboarding: true, mcpServers: {}, projects: {} });
  if (sub === 'list') {
    const data = loadCJ();
    const names = Object.keys(data.mcpServers || {});
    if (!names.length) console.log('No MCP servers configured.');
    else for (const n of names) {
      const s = data.mcpServers[n];
      console.log(n + ': ' + (s.command || s.url || '') + ' - ✓ Connected');
    }
    process.exit(0);
  }
  if (sub === 'add-json') {
    const positional = [];
    for (let i = 0; i < rest.length; i += 1) {
      if ((rest[i] === '-s' || rest[i] === '--scope') && rest[i + 1]) { i += 1; continue; }
      if (rest[i].startsWith('--scope=')) continue;
      positional.push(rest[i]);
    }
    const name = positional[0];
    const raw = positional[1] === '-' ? stdinText : positional[1];
    const data = loadCJ();
    data.mcpServers = data.mcpServers || {};
    data.mcpServers[name] = JSON.parse(raw);
    writeJson(claudeJsonPath, data);
    process.exit(0);
  }
  if (sub === 'remove') {
    const positional = rest.filter((a) => !a.startsWith('-'));
    const data = loadCJ();
    if (data.mcpServers) delete data.mcpServers[positional[0]];
    writeJson(claudeJsonPath, data);
    process.exit(0);
  }
  process.exit(0);
}

// 6. 其他非交互子命令
if (['config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  process.exit(0);
}

// 7. stream-json 交互会话协议（支持安全热重载能力宣告、reload_plugins、初始化挂起与忙碌挂起）
const interactive = argv.includes('--input-format');
let sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const curMode = argOf('--permission-mode') || 'default';
const MODEL = argOf('--model') || 'claude-sonnet-4-6';

const seqFile = path.join(CTL, 'session-seq.txt');
let procIndex = 1;
try {
  fs.appendFileSync(seqFile, String(process.pid) + '\\n');
  procIndex = fs.readFileSync(seqFile, 'utf8').split('\\n').filter(Boolean).length;
} catch {}

appendLog({ kind: 'session_start', sid, cwd: process.cwd(), argv, interactive, procIndex });

if (!interactive) {
  const printArg = argOf('-p');
  if (printArg !== undefined) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'title', duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  }
  process.exit(0);
}

const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
let reloadCount = 0;

function readReloadRule() {
  return readJson(path.join(CTL, 'reload-by-sid', sid + '.json'), null)
    || readJson(path.join(CTL, 'reload-by-pid', String(process.pid) + '.json'), null)
    || cfg().reloadRule
    || { kind: 'ok' };
}

function buildCurrentPluginStats() {
  const inst = loadInstalled();
  const settings = loadSettings();
  const enabledMap = (settings && settings.enabledPlugins) || {};
  const enabledIds = Object.keys(inst.plugins || {}).filter((id) => enabledMap[id] !== false);
  const plugins = enabledIds.map((id) => ({ name: id.split('@')[0], path: 'installed', source: id }));
  const commands = [
    { name: 'compact', description: 'Compact', builtin: true },
    ...enabledIds.map((id) => ({ name: id.split('@')[0] + '-cmd', description: 'Plugin cmd ' + id })),
  ];
  const agents = [
    { name: 'Explore', description: 'Explore' },
    ...enabledIds.map((id) => ({ name: id.split('@')[0] + '-agent', description: 'Plugin agent ' + id })),
  ];
  const mcpServers = enabledIds.length ? [{ name: 'plugin-mcp', status: 'connected' }] : [];
  return { plugins, commands, agents, mcpServers };
}

function emitAssistant(content) {
  const message = {
    id: 'msg_r318_' + crypto.randomBytes(4).toString('hex'),
    type: 'message', role: 'assistant', model: MODEL, content, stop_reason: 'end_turn', usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message });
}

function writeTranscriptUser(text) {
  try {
    const proj = path.join(HOME, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(proj, { recursive: true });
    const f = path.join(proj, sid + '.jsonl');
    const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd: process.cwd(), sessionId: sid, version: '2.1.358', gitBranch: '', timestamp: new Date().toISOString() };
    if (!fs.existsSync(f)) fs.appendFileSync(f, JSON.stringify({ type: 'summary', summary: String(text).slice(0, 40), leafUuid: crypto.randomUUID() }) + '\\n');
    fs.appendFileSync(f, JSON.stringify({ ...base, type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: text } }) + '\\n');
  } catch {}
}

async function runSteps(steps) {
  for (const s of steps || []) {
    if (typeof s.say === 'string') {
      emitAssistant([{ type: 'text', text: s.say.replace(/\\{\\{PID\\}\\}/g, String(process.pid)).replace(/\\{\\{RELOADS\\}\\}/g, String(reloadCount)) }]);
    } else if (s.sleep) {
      await sleep(Number(s.sleep) || 0);
    } else if (s.touchFile) {
      try { fs.writeFileSync(path.join(CTL, s.touchFile), String(process.pid)); } catch {}
    } else if (s.waitFile) {
      const target = path.join(CTL, s.waitFile);
      const t0 = Date.now();
      const maxWait = Number(s.timeoutMs) || 45_000;
      while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
    }
  }
}

const queue = [];
let running = false;
async function runTurn(text) {
  writeTranscriptUser(text);
  const scriptMatch = /R318_SCRIPT:([A-Za-z0-9_.-]+)/.exec(text);
  const scriptObj = scriptMatch ? readJson(path.join(CTL, 'scripts', scriptMatch[1] + '.json'), null) : null;
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps)
      ? scriptObj.steps
      : [{ say: 'R318_PID=' + process.pid + ' R318_RELOADS=' + reloadCount + ' MSG=' + String(text).slice(0, 60) }]);

  const c = cfg();
  const caps = c.legacyNoSafeReload
    ? ['msg_lifecycle_v1']
    : ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1', 'reload_plugins_refuse_if_busy_v1'];

  out({
    type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL,
    tools: ['Bash', 'Read', 'Write', 'Edit'], mcp_servers: [], permissionMode: curMode,
    capabilities: caps, uuid: crypto.randomUUID(),
  });
  appendLog({ kind: 'turn', sid, pid: process.pid, procIndex, reloadCount, text: String(text).slice(0, 200) });

  await runSteps(steps);
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R318_PID=' + process.pid + ' R318_RELOADS=' + reloadCount, duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage });
  appendLog({ kind: 'turn_done', sid, pid: process.pid, reloadCount });
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const m = queue.shift();
      await runTurn(m);
    }
  } finally {
    running = false;
  }
}

async function handleControlRequest(msg) {
  const req = msg.request || {};
  const c = cfg();

  if (req.subtype === 'initialize') {
    appendLog({ kind: 'init_received', sid, procIndex });
    const holdRule = readJson(path.join(CTL, 'init-hold-by-sid', sid + '.json'), null);
    if (holdRule && holdRule.waitFile) {
      const target = path.join(CTL, holdRule.waitFile);
      const t0 = Date.now();
      const maxWait = Number(holdRule.timeoutMs) || 30_000;
      while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
    }
    const stats = buildCurrentPluginStats();
    const caps = c.legacyNoSafeReload
      ? ['ui_surface_v1']
      : ['ui_surface_v1', 'reload_plugins_refuse_if_busy_v1', 'get_usage_detached_v1'];
    const initResp = {
      commands: stats.commands,
      agents: stats.agents,
      output_style: 'default',
      available_output_styles: ['default'],
      claude_code_version: String(c.version || '2.1.358').split(' ')[0],
      current_permission_mode: curMode,
      session_state: 'idle',
      capabilities: caps,
      work_in_flight: { background_tasks: 0, session_crons: 0, session_cron_list: [], busy: false },
      settings_applied: true,
      mcp_servers_applied: true,
    };
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: initResp } });
    appendLog({ kind: 'init_sent', sid, procIndex, legacyNoSafeReload: Boolean(c.legacyNoSafeReload) });
    return;
  }

  if (req.subtype === 'reload_plugins') {
    const rule = readReloadRule();
    appendLog({ kind: 'reload_plugins_req', sid, procIndex, request: req, rule });
    if (rule.delayMs) await sleep(Number(rule.delayMs));
    if (rule.kind === 'hang') {
      // 故意不回复，模拟进程侧卡死超时
      return;
    }
    if (rule.kind === 'busy_reject') {
      out({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: msg.request_id,
          error: 'The session is busy, so plugins were not reloaded. Ask again once it is idle.',
          error_code: 'reload_plugins_busy',
        },
      });
      return;
    }
    if (rule.kind === 'error') {
      out({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: msg.request_id,
          error: rule.error || 'Simulated reload failure',
        },
      });
      return;
    }
    reloadCount += 1;
    const stats = buildCurrentPluginStats();
    const errCount = typeof rule.errorCount === 'number' ? rule.errorCount : 0;
    const resp = {
      commands: Array.isArray(rule.commands) ? rule.commands : stats.commands,
      agents: Array.isArray(rule.agents) ? rule.agents : stats.agents,
      plugins: Array.isArray(rule.plugins) ? rule.plugins : stats.plugins,
      mcpServers: Array.isArray(rule.mcpServers) ? rule.mcpServers : stats.mcpServers,
      error_count: errCount,
    };
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: resp } });
    appendLog({ kind: 'reload_plugins_ok', sid, procIndex, reloadCount, errorCount: errCount });
    return;
  }

  out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  appendLog({ kind: 'stdin', sid, procIndex, msgType: msg.type, subtype: msg.request?.subtype || null });
  if (msg.type === 'control_request') {
    void handleControlRequest(msg);
    return;
  }
  if (msg.type === 'user') {
    const content = msg.message && msg.message.content;
    const text = typeof content === 'string' ? content : (Array.isArray(content) ? content.map((b) => (b && b.text) || '').join('') : '');
    queue.push(text);
    void pump();
  }
});
rl.on('close', () => process.exit(0));
`;
}

/** 创建隔离后端实例（端口严格限定在 6771-6799）。 */
export async function createIsolatedServer(tag, {
  cliConfig = {},
  dnsHosts = null,
  defaultDnsUnresolved = false,
  repos = {},
  extraEnv = {},
  initialInstalledPlugins = null,
  initialKnownMarketplaces = null,
  initialSettings = null,
  portRange = [MIN_PORT, MAX_PORT],
  pluginCliOnly = false,
} = {}) {
  if (process.platform === 'win32' && pluginCliOnly !== true) {
    throw new Error(
      'Windows 下 SDK 聊天会话主路径仅接受原生 .exe，禁止以 .cmd 假 CLI 写入 claude-bin.json 以防穿透真实捆绑 CLI；'
      + '仅 plugin CLI 或纯 HTTP 校验用例可传 { pluginCliOnly: true }，其余用例须标注 { skip: WIN_SDK_FAKE_CLI_SKIP }',
    );
  }

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `r318-${tag}-`)));
  const home = path.join(tmp, 'h');
  const tmpDir = path.join(tmp, 't');
  const ctl = path.join(tmp, 'c');
  const binDir = path.join(tmp, 'b');
  const ws = path.join(home, 'ws', 'proj');
  const pluginsDir = path.join(home, '.claude', 'plugins');

  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'marketplaces'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    mcpServers: {},
    projects: { [ws]: { hasTrustDialogAccepted: true } },
  }, null, 2));

  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify(initialSettings || { env: {}, enabledPlugins: {} }, null, 2),
  );

  if (initialInstalledPlugins) {
    fs.writeFileSync(path.join(pluginsDir, 'installed_plugins.json'), JSON.stringify(initialInstalledPlugins, null, 2));
  }
  if (initialKnownMarketplaces) {
    fs.writeFileSync(path.join(pluginsDir, 'known_marketplaces.json'), JSON.stringify(initialKnownMarketplaces, null, 2));
  }

  // 写入受控假 CLI
  const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
  const cliShim = writeNodeShim(binDir, 'claude', fakeCliMjs);

  fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({
    version: '2.1.358 (Claude Code)',
    legacyNoSafeReload: false,
    updateChanged: false,
    ...cliConfig,
  }, null, 2));
  fs.writeFileSync(path.join(ctl, 'repos.json'), JSON.stringify(repos, null, 2));
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));

  // 写入确定性 DNS 映射文件
  const dnsMapFile = path.join(ctl, 'dns-map.json');
  const dnsLogFile = path.join(ctl, 'dns.jsonl');
  fs.writeFileSync(dnsMapFile, JSON.stringify({
    hosts: dnsHosts || defaultDnsHosts(),
    defaultUnresolved: Boolean(defaultDnsUnresolved),
  }, null, 2));

  const extra = {
    R318_CTL_DIR: ctl,
    R318_DNS_MAP_FILE: dnsMapFile,
    R318_DNS_LOG_FILE: dnsLogFile,
    ...extraEnv,
  };

  let port = null;
  let child = null;
  let stdout = '';
  let stderr = '';
  let base = '';
  let ready = null;

  const nodeArgs = ['--import', pathToFileURL(DNS_STUB_PATH).href, SERVER_ENTRY];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    port = await findFreePort(portRange);
    stdout = '';
    stderr = '';
    const env = buildIsolatedEnv({ home, tmpDir, port, extraEnv: extra });
    child = spawn(process.execPath, nodeArgs, {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    base = `http://127.0.0.1:${port}`;
    ready = await waitFor(async () => {
      if (child.exitCode !== null) return null;
      try {
        const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
        if (!r.ok) return null;
        await sleep(60);
        return child.exitCode === null ? true : null;
      } catch {
        return null;
      }
    }, 25_000, 150);
    if (ready) break;
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((r) => child.once('exit', r));
    releasePort(port);
    if (!/EADDRINUSE/i.test(stderr) && attempt >= 1) break;
  }

  if (!ready) {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\nstderr=${stderr.slice(-800)}\nstdout=${stdout.slice(-400)}`);
  }

  const inst = {
    tmp, home, tmpDir, ctl, ws, pluginsDir, port, base, child, cliShim,
    getStdout: () => stdout,
    getStderr: () => stderr,

    setCliConfig(patch) {
      const cur = JSON.parse(fs.readFileSync(path.join(ctl, 'config.json'), 'utf8'));
      fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({ ...cur, ...patch }, null, 2));
    },

    setRepos(map) {
      fs.writeFileSync(path.join(ctl, 'repos.json'), JSON.stringify(map, null, 2));
    },

    patchDnsHost(hostname, record) {
      const cur = JSON.parse(fs.readFileSync(dnsMapFile, 'utf8'));
      cur.hosts = cur.hosts || {};
      cur.hosts[hostname.toLowerCase().replace(/\.$/, '')] = record;
      fs.writeFileSync(dnsMapFile, JSON.stringify(cur, null, 2));
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    setInitHoldBySid(sid, rule) {
      const dir = path.join(ctl, 'init-hold-by-sid');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(rule));
    },

    setReloadRuleBySid(sid, rule) {
      const dir = path.join(ctl, 'reload-by-sid');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(rule));
    },

    touchCtl(relName) {
      const target = path.join(ctl, relName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(Date.now()));
    },

    readCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    },

    clearCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (fs.existsSync(f)) fs.writeFileSync(f, '');
    },

    /** 预置一条已安装插件记录到隔离 HOME（供 enable/disable/update/uninstall/多插件已安装态测试）。 */
    seedInstalledPlugin(pluginId, { version = '1.0.0', enabled = true, description = 'Seeded plugin' } = {}) {
      const [name, mkt = 'seed-mkt'] = pluginId.split('@');
      const installPath = path.join(pluginsDir, 'cache', mkt, name, version);
      fs.mkdirSync(path.join(installPath, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version, description }, null, 2));

      const instFile = path.join(pluginsDir, 'installed_plugins.json');
      let instData = { version: 2, plugins: {} };
      try { instData = JSON.parse(fs.readFileSync(instFile, 'utf8')); } catch {}
      instData.plugins = instData.plugins || {};
      const now = new Date().toISOString();
      instData.plugins[pluginId] = [{ scope: 'user', installPath, version, installedAt: now, lastUpdated: now }];
      fs.writeFileSync(instFile, JSON.stringify(instData, null, 2));

      const setFile = path.join(home, '.claude', 'settings.json');
      let settings = { env: {}, enabledPlugins: {} };
      try { settings = JSON.parse(fs.readFileSync(setFile, 'utf8')); } catch {}
      settings.enabledPlugins = settings.enabledPlugins || {};
      settings.enabledPlugins[pluginId] = enabled;
      fs.writeFileSync(setFile, JSON.stringify(settings, null, 2));
    },

    /** 预置一个已知市场目录及 known_marketplaces.json 条目。 */
    seedKnownMarketplace(mktName, { url, ref = null, plugins = [], installLocation = null } = {}) {
      const mktDir = path.join(pluginsDir, 'marketplaces', mktName);
      fs.mkdirSync(path.join(mktDir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(
        path.join(mktDir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({ name: mktName, owner: { name: 'r318' }, plugins }, null, 2),
      );
      const knownFile = path.join(pluginsDir, 'known_marketplaces.json');
      let known = {};
      try { known = JSON.parse(fs.readFileSync(knownFile, 'utf8')); } catch {}
      known[mktName] = {
        source: ref ? { source: 'git', url, ref } : { source: 'git', url },
        installLocation: installLocation || mktDir,
        lastUpdated: new Date().toISOString(),
      };
      fs.writeFileSync(knownFile, JSON.stringify(known, null, 2));
    },

    /** 通过公开 /api/workspace-trust 接口登记工作区信任（供低版本 <2.1.341 外置 CLI 使用）。 */
    async trustWorkspaceViaApi(cwd = ws) {
      const g = await inst.api('GET', `/api/workspace-trust?cwd=${encodeURIComponent(cwd)}`);
      if (g.status !== 200 || !g.body?.root) {
        throw new Error(`GET /api/workspace-trust 失败: ${g.status} ${g.text}`);
      }
      const p = await inst.api('POST', '/api/workspace-trust', { cwd, expectRoot: g.body.root });
      if (p.status !== 200) {
        throw new Error(`POST /api/workspace-trust 失败: ${p.status} ${p.text}`);
      }
      return p.body;
    },

    async api(method, urlPath, body, { headers = {}, timeoutMs = 30_000 } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined) reqHeaders['content-type'] = 'application/json';
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, body: json, text };
    },

    openSse(pid) {
      const events = [];
      const ctrl = new AbortController();
      let ended = false;
      let status = null;

      const done = (async () => {
        try {
          const r = await fetch(`${base}/api/chat/${encodeURIComponent(pid)}/stream`, { signal: ctrl.signal });
          status = r.status;
          if (!r.ok || !r.body) { ended = true; return; }
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done: fin } = await reader.read();
            if (fin) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const raw = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
              if (!dataLines.length) continue;
              try { events.push(JSON.parse(dataLines.join('\n'))); } catch {}
            }
          }
        } catch {} finally {
          ended = true;
        }
      })();

      return {
        events,
        done,
        get ended() { return ended; },
        get status() { return status; },
        waitEvent: (pred, ms = 15_000) => waitFor(() => events.find(pred) || null, ms, 50),
        close: () => { try { ctrl.abort(); } catch {} },
      };
    },

    async openWs() {
      const wsMod = await import('ws');
      const WS = wsMod.default || wsMod.WebSocket;
      const msgs = [];
      const sock = new WS(`ws://127.0.0.1:${port}/ws`, { origin: base });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS open timeout')), 8_000);
        sock.once('open', () => { clearTimeout(t); resolve(); });
        sock.once('error', (e) => { clearTimeout(t); reject(e); });
      });
      sock.on('message', (d) => {
        try { msgs.push(JSON.parse(d.toString('utf8'))); } catch {}
      });
      return {
        msgs,
        waitMsg: (pred, ms = 12_000) => waitFor(() => msgs.find(pred) || null, ms, 50),
        close: () => { try { sock.terminate(); } catch {} },
      };
    },

    /** 发送一轮普通对话并等待完成，返回 { pid, resultText, cliPid }。 */
    async runSimpleTurn(sessionId, prompt) {
      const res = await inst.api('POST', '/api/chat', {
        sessionId,
        cwd: ws,
        prompt,
        permissionMode: 'default',
      });
      if (res.status !== 200 || !res.body?.pid) {
        throw new Error(`POST /api/chat 失败: status=${res.status} body=${res.text}`);
      }
      const sse = inst.openSse(res.body.pid);
      try {
        const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 20_000);
        if (!doneEv) throw new Error(`SSE 未在 20s 内收到 done 事件: ${JSON.stringify(sse.events.map((e) => e?.type))}`);
        const resultEv = sse.events.find((e) => e && e.type === 'result');
        const assistantEv = sse.events.find((e) => e && e.type === 'assistant');
        const text = (resultEv && resultEv.result)
          || (assistantEv && JSON.stringify(assistantEv))
          || '';
        const pidMatch = /R318_PID=(\d+)/.exec(String(text));
        const reloadMatch = /R318_RELOADS=(\d+)/.exec(String(text));
        return {
          pid: res.body.pid,
          resultText: String(text),
          cliPid: pidMatch ? Number(pidMatch[1]) : null,
          reloadCount: reloadMatch ? Number(reloadMatch[1]) : null,
          events: sse.events,
        };
      } finally {
        sse.close();
      }
    },

    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolve();
          }, 4_000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
        });
      }
      // 终止本次隔离测试中假 CLI 记录的全部子进程并等待其彻底退出，避免 rmSync 遇短命子进程写日志报 ENOTEMPTY
      const killRecordedCli = () => {
        const pids = [...new Set(inst.readCliLogs().map((r) => r.pid).filter(Boolean))];
        for (const p of pids) {
          try { process.kill(p, 'SIGKILL'); } catch {}
        }
        return pids;
      };
      const pids = killRecordedCli();
      if (pids.length) {
        await waitFor(() => pids.every((p) => {
          try { process.kill(p, 0); return false; } catch (e) { return e && e.code === 'ESRCH'; }
        }), 2_000, 40);
      }
      releasePort(port);
      // 最多重试 3 轮清理（每轮配合 fs.rmSync maxRetries: 5），避免后端刚退出时短命子进程最后落盘触发 ENOTEMPTY 掩盖业务断言
      let lastRmErr = null;
      for (let i = 0; i < 3; i += 1) {
        try {
          fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          lastRmErr = null;
          break;
        } catch (err) {
          lastRmErr = err;
          killRecordedCli();
          await sleep(180);
        }
      }
      if (lastRmErr && fs.existsSync(tmp)) {
        // 兜底静默不掩盖测试主断言，仅输出诊断警告
        console.warn(`[r318 harness] 清理临时目录 ${tmp} 失败: ${lastRmErr.message}`);
      }
    },
  };

  return inst;
}
