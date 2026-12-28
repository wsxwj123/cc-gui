// r331b: 专属隔离工作浏览器全生命周期控制器（同步槽位抢占、CDP 全 Target 发包前 SSRF、OS 归属核验、截图 3s 缓存、1A 统一评论内存与 SSE、模式二接管与 handoff）。
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import {
  MASKED_SENSITIVE_TEXT,
  MAX_ANNOTATION_BYTES,
  MAX_ANNOTATION_ITEMS,
  ManagedBrowserError,
  assertAnnotationId,
  assertProfileId,
  assertTabId,
  buildProtectedPortSet,
  checkTargetUrl,
  formatAnnotationsPrompt,
  isPlainObject,
  managedProfileDir,
  managedProfilesRoot,
  parseSafeJson,
  rejectCustomBinaryFields,
  sanitizeAnnotationFields,
  sanitizeMultiline,
  sanitizeSingleLine,
  validateUrlSyntax,
} from '../utils/managed-browser-guard.js';
import { powershellExePath, taskkillExePath } from '../utils/win-cmd.js';
import {
  detectBrowsers,
  listRunningExternalBrowsers,
} from './managed-browser-detect.js';
import {
  disableBrowserToolsGranted,
  readGrants,
  readState,
} from '../computer-use/cu-grants.js';
import { registerSessionRuntimeHooks } from '../routes/chat.js';
import { lookupVisionCapability } from '../utils/vision-capability.js';
import { MB_MCP_TOOL_NAMES } from './managed-browser-mcp.js';
import { fileURLToPath } from 'node:url';

const MB_MCP_SERVER_NAME = 'ccgui-managed-browser';
const MB_MCP_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'managed-browser-mcp.js');

const execFileP = promisify(execFile);

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const LAUNCH_WAIT_MS = 12_000;
const LAUNCH_MAX_RETRIES = 3;
const NAVIGATE_TIMEOUT_MS = 15_000;
const SCREENSHOT_TIMEOUT_MS = 5_000;
const SCREENSHOT_CACHE_TTL_MS = 3_000;
const SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;
const CAPTURE_ELEMENT_TIMEOUT_MS = 30_000;
const MAX_ANNOTATION_STREAMS = 8;
const SSE_HEARTBEAT_MS = 25_000;
const WS_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9-]+$/;

// 最小透传环境变量白名单（其余如 CHROMIUM_FLAGS/ANTHROPIC_*/代理凭据全部剥离）
const POSIX_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS',
];
const WIN_ENV_ALLOWLIST = [
  'PATH', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME',
  'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'TMP', 'TEMP', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
];

// 全资源拦截模式（覆盖回环/未指定/元数据字面量与 localhost，防外网页面用 <img>/fetch 盲打本地受保护端口）
const FETCH_PATTERNS = [
  { urlPattern: '*', resourceType: 'Document', requestStage: 'Request' },
  { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
  ...['http', 'https'].flatMap((scheme) => [
    `${scheme}://127.*`,
    `${scheme}://localhost*`,
    `${scheme}://*.localhost*`,
    `${scheme}://0.*`,
    `${scheme}://169.254.*`,
    `${scheme}://100.100.100.200*`,
    `${scheme}://[::*`,
    `${scheme}://[fe80:*`,
    `${scheme}://[fd00:ec2::254]*`,
    `${scheme}://[64:ff9b:*`,
    `${scheme}://[2002:*`,
  ].map((urlPattern) => ({ urlPattern, requestStage: 'Request' }))),
];

// ── 全局单实例运行态与设置 ────────────────────────────────────────────────────

let appServerPort = Number(process.env.PORT || '6677');
export function configureManagedBrowserController({ port } = {}) {
  if (Number.isInteger(Number(port)) && Number(port) > 0) {
    appServerPort = Number(port);
  }
}

// V1 单实例槽位（最多 1 个活跃或启动中实例）
let activeInstance = null;
let launchingSlot = null; // { profileId, initialUrl, promise }

// 设置与 restartRequired 状态
const defaultKeychainMode = () => (process.platform === 'win32' ? 'system' : 'mock');
const supportedKeychainModes = () => (process.platform === 'win32' ? ['system'] : ['mock', 'system']);

let cachedSettings = null;
let settingsRestartRequired = false;

function settingsFilePath() {
  return path.join(managedProfilesRoot(), 'settings.json');
}

export function getManagedBrowserSettings() {
  if (!cachedSettings) {
    let loaded = null;
    try {
      const raw = fs.readFileSync(settingsFilePath(), 'utf8');
      loaded = parseSafeJson(raw);
    } catch { /* use defaults */ }
    const km = process.platform === 'win32'
      ? 'system'
      : (loaded?.keychainMode === 'system' ? 'system' : 'mock');
    const aiBridgeEnabled = typeof loaded?.aiBridgeEnabled === 'boolean' ? loaded.aiBridgeEnabled : true;
    cachedSettings = { keychainMode: km, aiBridgeEnabled };
  }
  return {
    ok: true,
    keychainMode: cachedSettings.keychainMode,
    supportedModes: supportedKeychainModes(),
    aiBridgeEnabled: cachedSettings.aiBridgeEnabled,
    restartRequired: settingsRestartRequired,
  };
}

function saveSettingsToDisk(next) {
  const dir = managedProfilesRoot();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = settingsFilePath();
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
  }
  fs.renameSync(tmp, target);
}

export function updateManagedBrowserSettings(body) {
  if (!isPlainObject(body)) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '设置请求体必须为对象');
  }
  const hasKm = Object.prototype.hasOwnProperty.call(body, 'keychainMode');
  const hasAi = Object.prototype.hasOwnProperty.call(body, 'aiBridgeEnabled');
  if (!hasKm && !hasAi) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '至少提供 keychainMode 或 aiBridgeEnabled 之一');
  }

  const cur = getManagedBrowserSettings();
  let nextKm = cur.keychainMode;
  let nextAi = cur.aiBridgeEnabled;

  if (hasKm) {
    if (body.keychainMode !== 'mock' && body.keychainMode !== 'system') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'keychainMode 须为 mock 或 system');
    }
    if (process.platform === 'win32' && body.keychainMode === 'mock') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'Windows 平台不支持 mock 钥匙串模式');
    }
    nextKm = body.keychainMode;
  }
  if (hasAi) {
    if (typeof body.aiBridgeEnabled !== 'boolean') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'aiBridgeEnabled 必须为布尔值');
    }
    nextAi = body.aiBridgeEnabled;
  }

  cachedSettings = { keychainMode: nextKm, aiBridgeEnabled: nextAi };
  saveSettingsToDisk(cachedSettings);

  // 仅当专属浏览器运行中且目标 keychainMode 与启动时模式不一致时置 restartRequired: true，绝不强行中断窗口
  if (hasKm && activeInstance) {
    settingsRestartRequired = activeInstance.launchedKeychainMode !== nextKm;
  } else if (!activeInstance) {
    settingsRestartRequired = false;
  }

  return {
    ok: true,
    keychainMode: nextKm,
    aiBridgeEnabled: nextAi,
    restartRequired: settingsRestartRequired,
  };
}

// ── 最小白名单子进程 env 与锁文件清理 ─────────────────────────────────────────

function buildMinimalBrowserEnv() {
  const allow = process.platform === 'win32' ? WIN_ENV_ALLOWLIST : POSIX_ENV_ALLOWLIST;
  const out = Object.create(null);
  for (const key of allow) {
    if (typeof process.env[key] === 'string') {
      out[key] = process.env[key];
    }
  }
  // 屏蔽任何继承的代理环境变量干扰受控浏览器本地调试
  out.NO_PROXY = '127.0.0.1,localhost,::1';
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function cleanStaleProfileLock(profileDir) {
  if (process.platform === 'win32') {
    // Windows 下 lockfile 为普通文件，仅在确认无活跃实例时谨慎清理
    const lockFile = path.join(profileDir, 'lockfile');
    try {
      const st = fs.lstatSync(lockFile);
      if (st.isFile() && !st.isSymbolicLink() && !activeInstance) {
        fs.unlinkSync(lockFile);
      }
    } catch { /* ignore */ }
    return;
  }
  // POSIX: SingletonLock 软链目标形如 <hostname>-<pid>，仅清理死锁
  const lockPath = path.join(profileDir, 'SingletonLock');
  try {
    const lst = fs.lstatSync(lockPath);
    if (!lst.isSymbolicLink()) return;
    const target = fs.readlinkSync(lockPath);
    const m = target.match(/-(\d+)$/);
    if (m) {
      const pid = Number(m[1]);
      if (!isPidAlive(pid)) {
        fs.unlinkSync(lockPath);
        try { fs.unlinkSync(path.join(profileDir, 'SingletonSocket')); } catch { /* ignore */ }
        try { fs.unlinkSync(path.join(profileDir, 'SingletonCookie')); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function removeOldDevToolsPortFile(profileDir) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let lst;
  try {
    lst = fs.lstatSync(portFile);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '无法检查旧调试端口文件');
  }
  if (lst.isSymbolicLink()) {
    throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '检测到非法符号链接 DevToolsActivePort，拒绝启动');
  }
  try {
    fs.unlinkSync(portFile);
  } catch {
    throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '无法清理旧 DevToolsActivePort 文件');
  }
}

function readDevToolsPortFileNoFollow(profileDir, spawnStartMs) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let fd;
  try {
    fd = fs.openSync(portFile, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 4096) return null;
    if (st.mtimeMs < spawnStartMs - 1000) return null;
    const buf = Buffer.allocUnsafe(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length < 2) return null;
    const port = Number(lines[0]);
    const wsPath = lines[1];
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    if (!WS_PATH_RE.test(wsPath)) return null;
    return { port, wsPath };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', 'DevToolsActivePort 为符号链接，拒绝连接');
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** OS 级校验监听端口仅绑定 127.0.0.1 且归属本次 spawn 子进程树与当前用户 UID。 */
async function verifyListeningPortOwnership(port, rootPid) {
  if (process.platform === 'darwin') {
    let stdout;
    try {
      const res = await execFileP('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pRnu'], {
        timeout: 3000,
        maxBuffer: 256 * 1024,
      });
      stdout = String(res.stdout || '');
    } catch {
      return false;
    }
    const records = [];
    let cur = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const tag = line[0];
      const val = line.slice(1);
      if (tag === 'p') {
        if (cur) records.push(cur);
        cur = { pid: Number(val), ppid: null, uid: null, names: [] };
      } else if (cur) {
        if (tag === 'R') cur.ppid = Number(val);
        else if (tag === 'u') cur.uid = Number(val);
        else if (tag === 'n') cur.names.push(val);
      }
    }
    if (cur) records.push(cur);
    if (records.length === 0) return false;

    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const expectedAddr = `127.0.0.1:${port}`;
    const inTreeCache = new Map([[rootPid, true]]);

    const belongsToTree = async (pid, ppid) => {
      if (inTreeCache.has(pid)) return inTreeCache.get(pid);
      if (ppid === rootPid) {
        inTreeCache.set(pid, true);
        return true;
      }
      let curPid = ppid;
      for (let hop = 0; hop < 8 && Number.isInteger(curPid) && curPid > 1; hop += 1) {
        if (curPid === rootPid) {
          inTreeCache.set(pid, true);
          return true;
        }
        try {
          const { stdout: psOut } = await execFileP('/bin/ps', ['-o', 'ppid=', '-p', String(curPid)], { timeout: 1000 });
          curPid = Number(String(psOut || '').trim());
        } catch {
          break;
        }
      }
      inTreeCache.set(pid, false);
      return false;
    };

    for (const rec of records) {
      if (expectedUid !== null && rec.uid !== expectedUid) return false;
      if (rec.names.length === 0 || rec.names.some((n) => n !== expectedAddr)) return false;
      if (!(await belongsToTree(rec.pid, rec.ppid))) return false;
    }
    return true;
  }

  if (process.platform === 'win32') {
    const ps = [
      '$ErrorActionPreference = "Stop"',
      `$conns = @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop)`,
      'if ($conns.Count -eq 0) { "EMPTY"; exit 0 }',
      '$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate',
      '[PSCustomObject]@{ Conns = ($conns | Select-Object LocalAddress,OwningProcess); Procs = $procs } | ConvertTo-Json -Depth 4 -Compress',
    ].join('; ');
    try {
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 5000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      );
      const raw = String(stdout || '').trim();
      if (!raw || raw === 'EMPTY') return false;
      const data = parseSafeJson(raw);
      const conns = Array.isArray(data?.Conns) ? data.Conns : (data?.Conns ? [data.Conns] : []);
      const procs = Array.isArray(data?.Procs) ? data.Procs : [];
      if (conns.length === 0) return false;
      const parentMap = new Map();
      for (const p of procs) {
        parentMap.set(Number(p.ProcessId), Number(p.ParentProcessId));
      }
      for (const c of conns) {
        if (String(c.LocalAddress) !== '127.0.0.1') return false;
        let curPid = Number(c.OwningProcess);
        let ok = false;
        for (let hop = 0; hop < 12 && curPid > 0; hop += 1) {
          if (curPid === rootPid) { ok = true; break; }
          curPid = parentMap.get(curPid) || 0;
        }
        if (!ok) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  return true;
}

/** 回环直连 /json/version（绕代理、禁重定向、响应体上限 64 KiB），校验 wsPath 一致性。 */
function fetchJsonVersionStrict(port, expectedWsPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/json/version',
      agent: false,
      timeout: 3000,
      headers: { Connection: 'close' },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`/json/version status ${res.statusCode}`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > 64 * 1024) {
          req.destroy(new Error('/json/version exceeds 64 KiB'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const json = parseSafeJson(Buffer.concat(chunks).toString('utf8'));
          const wsUrl = String(json?.webSocketDebuggerUrl || '');
          const u = new URL(wsUrl);
          if (u.pathname !== expectedWsPath) {
            reject(new Error('webSocketDebuggerUrl pathname 与 DevToolsActivePort 不一致'));
            return;
          }
          resolve(json);
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('/json/version timeout')));
    req.on('error', reject);
  });
}

async function terminateChildProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      try {
        const killer = spawn(taskkillExePath(process.env), ['/T', '/F', '/PID', String(pid)], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('exit', () => resolve());
        killer.once('error', () => resolve());
        setTimeout(resolve, 3000).unref?.();
      } catch {
        resolve();
      }
    });
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
  const deadline = Date.now() + 2000;
  while (child.exitCode === null && isPidAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
  }
  if (child.exitCode === null && isPidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

// ── 隔离世界注入脚本（1A 评论标注模式 + 单次采集，绝不读表单控件 value）──────────

function buildSelectionCaptureExpression() {
  return `(() => {
    const sel = window.getSelection ? String(window.getSelection().toString() || '').trim() : '';
    if (!sel) return { empty: true };
    const anchorEl = window.getSelection().anchorNode
      ? (window.getSelection().anchorNode.nodeType === 1 ? window.getSelection().anchorNode : window.getSelection().anchorNode.parentElement)
      : null;
    const isSensitive = (el) => {
      if (!el) return false;
      const tag = (el.tagName || '').toLowerCase();
      const type = (el.getAttribute && (el.getAttribute('type') || '')).toLowerCase();
      if (tag === 'select' || type === 'password' || type === 'hidden') return true;
      const ac = (el.getAttribute && (el.getAttribute('autocomplete') || '')).toLowerCase();
      if (/current-password|new-password|one-time-code|cc-/.test(ac)) return true;
      const bag = [
        el.id, el.getAttribute && el.getAttribute('name'),
        el.getAttribute && el.getAttribute('aria-label'),
        el.getAttribute && el.getAttribute('placeholder'),
      ].filter(Boolean).join(' ');
      return /(?:password|passwd|pwd|secret|token|apikey|api_key|api-key|otp|cvv|pin|auth|credential|cookie|session|密码|验证码|密钥)/i.test(bag);
    };
    return {
      empty: false,
      title: document.title || '',
      url: location.href || 'about:blank',
      snippet: isSensitive(anchorEl) ? ${JSON.stringify(MASKED_SENSITIVE_TEXT)} : sel.slice(0, 1000),
    };
  })()`;
}

function buildElementPickerExpression(bindingName) {
  return `(() => {
    const BIND = ${JSON.stringify(bindingName)};
    const MASK = ${JSON.stringify(MASKED_SENSITIVE_TEXT)};
    const hostId = '__cgui_mb_picker_' + BIND;
    const old = document.getElementById(hostId);
    if (old) old.remove();
    const host = document.createElement('div');
    host.id = hostId;
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:2px solid #2563eb;background:rgba(37,99,235,0.12);border-radius:4px;pointer-events:none;display:none;';
    shadow.appendChild(box);
    (document.documentElement || document.body).appendChild(host);

    const buildSelector = (el) => {
      if (!el || el.nodeType !== 1) return '';
      const tag = el.tagName.toLowerCase();
      if (el.id) return tag + '#' + CSS.escape(el.id);
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
      return cls.length ? tag + '.' + cls.map((c) => CSS.escape(c)).join('.') : tag;
    };
    const isSensitive = (el) => {
      if (!el) return false;
      const tag = (el.tagName || '').toLowerCase();
      const type = (el.getAttribute && (el.getAttribute('type') || '')).toLowerCase();
      if (tag === 'select' || type === 'password' || type === 'hidden') return true;
      const ac = (el.getAttribute && (el.getAttribute('autocomplete') || '')).toLowerCase();
      if (/current-password|new-password|one-time-code|cc-/.test(ac)) return true;
      const bag = [
        el.id, el.getAttribute && el.getAttribute('name'),
        el.getAttribute && el.getAttribute('aria-label'),
        el.getAttribute && el.getAttribute('placeholder'),
      ].filter(Boolean).join(' ');
      return /(?:password|passwd|pwd|secret|token|apikey|api_key|api-key|otp|cvv|pin|auth|credential|cookie|session|密码|验证码|密钥)/i.test(bag);
    };
    const extractSnippet = (el) => {
      if (!el) return '';
      if (isSensitive(el)) return MASK;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        // 严禁读取任何表单控件的 value property 与 value attribute
        return (el.getAttribute('aria-label') || el.getAttribute('placeholder') || tag).slice(0, 200);
      }
      return String(el.innerText || el.textContent || '').trim().slice(0, 1000);
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKey, true);
      host.remove();
    };
    const send = (obj) => {
      cleanup();
      try { window[BIND](JSON.stringify(obj)); } catch {}
    };
    const onMove = (ev) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      if (!el || el === host) return;
      const r = el.getBoundingClientRect();
      box.style.display = 'block';
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';
    };
    const onClick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const sel = buildSelector(el);
      send({
        type: 'picked',
        title: document.title || '',
        url: location.href || 'about:blank',
        selector: sel,
        elementLabel: sel,
        snippet: extractSnippet(el),
      });
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        send({ type: 'cancelled' });
      }
    };
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
    return { armed: true };
  })()`;
}

function buildAnnotationOverlaySyncExpression(bindingName, modeActive, items) {
  return `(() => {
    const BIND = ${JSON.stringify(bindingName)};
    const ACTIVE = ${JSON.stringify(Boolean(modeActive))};
    const ITEMS = ${JSON.stringify(items || [])};
    const MASK = ${JSON.stringify(MASKED_SENSITIVE_TEXT)};
    const ROOT_ID = '__cgui_mb_annot_host';
    let host = document.getElementById(ROOT_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = ROOT_ID;
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
      host.__shadow = host.attachShadow({ mode: 'closed' });
      (document.documentElement || document.body).appendChild(host);
    }
    const shadow = host.__shadow;
    shadow.innerHTML = '';
    const style = document.createElement('style');
    style.textContent = '.badge{position:fixed;pointer-events:auto;width:22px;height:22px;border-radius:999px;background:#2563eb;color:#fff;font:600 11px/22px system-ui;text-align:center;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.25);}.plus{position:fixed;pointer-events:auto;width:24px;height:24px;border-radius:999px;background:#111827;color:#fff;font:700 14px/24px system-ui;text-align:center;cursor:pointer;display:none;}.pop{position:fixed;pointer-events:auto;width:280px;background:#fff;color:#111;border:1px solid #cbd5e1;border-radius:8px;padding:10px;box-shadow:0 8px 24px rgba(0,0,0,.18);font:12px/1.4 system-ui;}';
    shadow.appendChild(style);

    // 渲染已有 #1..#n 编号标记（退出标注模式后仍保留）
    ITEMS.forEach((it) => {
      const b = document.createElement('button');
      b.className = 'badge';
      b.type = 'button';
      b.textContent = '#' + it.number;
      let top = 12 + (it.number - 1) * 28;
      let left = 12;
      if (it.selector) {
        try {
          const target = document.querySelector(it.selector);
          if (target) {
            const r = target.getBoundingClientRect();
            top = Math.max(4, Math.min(window.innerHeight - 26, r.top));
            left = Math.max(4, Math.min(window.innerWidth - 26, r.right - 22));
          }
        } catch {}
      }
      b.style.top = top + 'px';
      b.style.left = left + 'px';
      b.title = it.comment || '';
      shadow.appendChild(b);
    });

    if (host.__cleanupHover) {
      host.__cleanupHover();
      host.__cleanupHover = null;
    }
    if (ACTIVE) {
      const plus = document.createElement('button');
      plus.className = 'plus';
      plus.type = 'button';
      plus.textContent = '+';
      shadow.appendChild(plus);
      let hoverEl = null;
      const onMove = (ev) => {
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        if (!el || el === host) return;
        hoverEl = el;
        const r = el.getBoundingClientRect();
        plus.style.display = 'block';
        plus.style.top = Math.max(4, r.top) + 'px';
        plus.style.left = Math.min(window.innerWidth - 28, r.right + 4) + 'px';
      };
      const openBox = (el) => {
        const pop = document.createElement('div');
        pop.className = 'pop';
        pop.style.top = '48px';
        pop.style.right = '16px';
        const hint = document.createElement('div');
        hint.textContent = '请勿输入密码或机密凭据';
        hint.style.cssText = 'color:#64748b;margin-bottom:6px;font-size:11px;';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.placeholder = '输入评论意见（Enter 加入评论单）';
        inp.style.cssText = 'width:100%;box-sizing:border-box;padding:6px;border:1px solid #cbd5e1;border-radius:4px;margin-bottom:6px;';
        let justEndedComposition = false;
        inp.addEventListener('compositionend', () => { justEndedComposition = true; setTimeout(() => { justEndedComposition = false; }, 50); });
        const emit = (action) => {
          const val = inp.value.trim();
          if (!val) return;
          const tag = (el && el.tagName || 'div').toLowerCase();
          const sel = el && el.id ? tag + '#' + el.id : tag;
          const type = (el && el.getAttribute && (el.getAttribute('type') || '')).toLowerCase();
          const isSens = tag === 'select' || type === 'password' || type === 'hidden';
          const snip = isSens ? MASK : (tag === 'input' || tag === 'textarea' ? tag : String(el && (el.innerText || el.textContent) || '').trim().slice(0, 1000));
          try {
            window[BIND](JSON.stringify({
              action,
              kind: 'element',
              title: document.title || '',
              url: location.href || 'about:blank',
              selector: sel,
              elementLabel: sel,
              snippet: snip,
              comment: val,
            }));
          } catch {}
          pop.remove();
        };
        inp.addEventListener('keydown', (e) => {
          if (e.isComposing || e.keyCode === 229 || e.key === 'Process' || justEndedComposition) return;
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); emit('add'); }
          if (e.key === 'Escape') { e.preventDefault(); pop.remove(); }
        });
        const btnAdd = document.createElement('button');
        btnAdd.type = 'button';
        btnAdd.textContent = '加入评论单';
        btnAdd.onclick = () => emit('add');
        const btnFill = document.createElement('button');
        btnFill.type = 'button';
        btnFill.textContent = '直接填入输入框';
        btnFill.style.marginLeft = '6px';
        btnFill.onclick = () => emit('fill_single');
        pop.append(hint, inp, btnAdd, btnFill);
        shadow.appendChild(pop);
        inp.focus();
      };
      plus.onclick = () => { if (hoverEl) openBox(hoverEl); };
      window.addEventListener('mousemove', onMove, true);
      host.__cleanupHover = () => window.removeEventListener('mousemove', onMove, true);
    }
    return { synced: true };
  })()`;
}

// ── 受管浏览器实例类（封装 CDP 会话、全 Target 拦截、截图与 1A 评论内存控制器）──

class ManagedBrowserInstance {
  constructor({ profileId, kernelKind, child, ws, debugPort, launchedKeychainMode }) {
    this.profileId = profileId;
    this.kernelKind = kernelKind;
    this.child = child;
    this.pid = child.pid;
    this.ws = ws;
    this.debugPort = debugPort;
    this.launchedKeychainMode = launchedKeychainMode;
    this.startedAt = new Date().toISOString();
    this.closed = false;

    this.nextCmdId = 1;
    this.pendingCmds = new Map(); // id -> { resolve, reject, timer }
    this.sessions = new Map();    // sessionId -> { sessionId, targetId, type, mainFrameId, worldName, worldId, bindingName, attached }
    this.tabs = new Map();        // targetId -> { tabId, sessionId, title, url }
    this.activeTabId = null;

    this.pendingNavs = new Map();     // tabId -> { resolve, reject, timer, targetUrl, settled }
    this.screenshotCache = new Map(); // `${tabId}:${maxWidth}` -> { buf, at }
    this.screenshotInFlight = new Map();

    // 1A 统一评论内存态（按 tabId 归属）
    this.annotationsByTab = new Map(); // tabId -> { items: [], modeActive: false, staleUrl: false, baseUrl: null }
    this.annotationStreams = new Set(); // { res, tabFilter, timer, close }
    this.activeCapture = null;          // { tabId, cancel(err) }

    this.firstTabReadyWaiters = [];
    this._bindWs();
  }

  _bindWs() {
    this.ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.id !== undefined) {
        const p = this.pendingCmds.get(msg.id);
        if (p) {
          this.pendingCmds.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method) {
        void this._handleEvent(msg.method, msg.params || {}, msg.sessionId || null);
      }
    });
    this.ws.on('error', () => {});
    this.ws.on('close', () => {
      this._markClosed();
    });
  }

  _markClosed() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pendingCmds.values()) {
      clearTimeout(p.timer);
      p.reject(new ManagedBrowserError(409, 'MB_BROWSER_NOT_RUNNING', '受管浏览器连接已断开'));
    }
    this.pendingCmds.clear();
    for (const nav of this.pendingNavs.values()) {
      clearTimeout(nav.timer);
      nav.reject(new ManagedBrowserError(409, 'MB_TAB_CLOSED', '浏览器已关闭'));
    }
    this.pendingNavs.clear();
    if (this.activeCapture) {
      const cap = this.activeCapture;
      this.activeCapture = null;
      cap.cancel(new ManagedBrowserError(409, 'MB_TAB_CLOSED', '浏览器已关闭'));
    }
    for (const s of [...this.annotationStreams]) s.close();
    this.annotationStreams.clear();
    this.screenshotCache.clear();
    this.annotationsByTab.clear();
    if (activeInstance === this) {
      activeInstance = null;
    }
  }

  sendCdp(method, params = {}, sessionId = null, timeoutMs = 10_000) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ManagedBrowserError(409, 'MB_BROWSER_NOT_RUNNING', '受管浏览器未就绪'));
    }
    const id = this.nextCmdId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCmds.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingCmds.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pendingCmds.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async initAutoAttach() {
    await this.sendCdp('Target.setDiscoverTargets', { discover: true }).catch(() => {});
    await this.sendCdp('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    // 确保已有初始 page target 全部挂载
    const targetsRes = await this.sendCdp('Target.getTargets').catch(() => ({ targetInfos: [] }));
    const infos = Array.isArray(targetsRes.targetInfos) ? targetsRes.targetInfos : [];
    for (const info of infos) {
      if (info.type === 'page' && !this.tabs.has(info.targetId)) {
        try {
          const att = await this.sendCdp('Target.attachToTarget', { targetId: info.targetId, flatten: true });
          if (att?.sessionId) {
            await this._setupAttachedSession(att.sessionId, info, false);
          }
        } catch { /* already attached */ }
      }
    }

    if (this.tabs.size === 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        timer.unref?.();
        this.firstTabReadyWaiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async _setupAttachedSession(sessionId, targetInfo, waitingForDebugger) {
    if (this.sessions.has(sessionId)) {
      if (waitingForDebugger) {
        await this.sendCdp('Runtime.runIfWaitingForDebugger', {}, sessionId, 3000).catch(() => {});
      }
      return;
    }
    const type = targetInfo?.type || 'other';
    const targetId = targetInfo?.targetId || sessionId;
    const sess = {
      sessionId,
      targetId,
      type,
      mainFrameId: type === 'page' ? targetId : null,
      worldName: null,
      worldId: null,
      bindingName: null,
    };
    this.sessions.set(sessionId, sess);

    try {
      if (type === 'page' || type === 'iframe') {
        await this.sendCdp('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        }, sessionId, 4000).catch(() => {});
      }
      if (type === 'page') {
        await this.sendCdp('Page.enable', {}, sessionId, 4000).catch(() => {});
        await this.sendCdp('Runtime.enable', {}, sessionId, 4000).catch(() => {});
        const frameTree = await this.sendCdp('Page.getFrameTree', {}, sessionId, 3000).catch(() => null);
        if (frameTree?.frame?.id) sess.mainFrameId = frameTree.frame.id;
      }
      if (type === 'page' || type === 'iframe' || type === 'worker' || type === 'service_worker') {
        await this.sendCdp('Fetch.enable', { patterns: FETCH_PATTERNS }, sessionId, 4000).catch(() => {});
      }
    } finally {
      if (waitingForDebugger) {
        await this.sendCdp('Runtime.runIfWaitingForDebugger', {}, sessionId, 3000).catch(() => {});
      }
    }

    if (type === 'page') {
      const existing = this.tabs.get(targetId);
      const tab = existing || {
        tabId: targetId,
        sessionId,
        title: sanitizeSingleLine(targetInfo.title || '', 200),
        url: targetInfo.url || 'about:blank',
      };
      tab.sessionId = sessionId;
      this.tabs.set(targetId, tab);
      if (!this.activeTabId) this.activeTabId = targetId;
      while (this.firstTabReadyWaiters.length > 0) {
        const fn = this.firstTabReadyWaiters.shift();
        fn?.();
      }
    }
  }

  async _handleEvent(method, params, sessionId) {
    if (method === 'Target.attachedToTarget') {
      await this._setupAttachedSession(params.sessionId, params.targetInfo, Boolean(params.waitingForDebugger));
      return;
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo;
      if (info && info.type === 'page' && this.tabs.has(info.targetId)) {
        const tab = this.tabs.get(info.targetId);
        if (typeof info.title === 'string') tab.title = sanitizeSingleLine(info.title, 200);
        if (typeof info.url === 'string' && info.url) tab.url = info.url;
      }
      return;
    }

    if (method === 'Target.targetDestroyed') {
      const tid = params.targetId;
      if (this.tabs.has(tid)) {
        this._handleTabDestroyed(tid);
      }
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      const sid = params.sessionId;
      const sess = this.sessions.get(sid);
      this.sessions.delete(sid);
      if (sess?.type === 'page' && this.tabs.get(sess.targetId)?.sessionId === sid) {
        this._handleTabDestroyed(sess.targetId);
      }
      return;
    }

    if (method === 'Fetch.requestPaused' && sessionId) {
      await this._handleFetchPaused(sessionId, params);
      return;
    }

    if (method === 'Page.frameNavigated' && sessionId) {
      const sess = this.sessions.get(sessionId);
      const frame = params.frame;
      if (sess && sess.type === 'page' && frame && !frame.parentId) {
        sess.mainFrameId = frame.id;
        // 顶层文档上下文变更：销毁隔离世界缓存，取消进行中的 capture，更新评论单 staleUrl
        sess.worldId = null;
        sess.worldName = null;
        sess.bindingName = null;
        const tab = this.tabs.get(sess.targetId);
        const newUrl = frame.url || 'about:blank';
        if (tab) {
          tab.url = newUrl;
        }
        if (this.activeCapture && this.activeCapture.tabId === sess.targetId) {
          const cap = this.activeCapture;
          this.activeCapture = null;
          cap.cancel(new ManagedBrowserError(409, 'MB_TAB_CLOSED', '点选期间目标标签页已跳转'));
        }
        const annState = this.annotationsByTab.get(sess.targetId);
        if (annState && annState.items.length > 0 && annState.baseUrl && annState.baseUrl !== newUrl) {
          annState.staleUrl = true;
          this._broadcastAnnotationsChanged(sess.targetId);
        }
        const nav = this.pendingNavs.get(sess.targetId);
        if (nav && !nav.settled && nav.expectAboutBlank && newUrl === 'about:blank') {
          nav.settled = true;
          clearTimeout(nav.timer);
          this.pendingNavs.delete(sess.targetId);
          nav.resolve({ url: 'about:blank' });
        }
      }
      return;
    }

    if (method === 'Page.loadEventFired' && sessionId) {
      const sess = this.sessions.get(sessionId);
      if (sess && sess.type === 'page') {
        const nav = this.pendingNavs.get(sess.targetId);
        if (nav && !nav.settled && !nav.blocked) {
          nav.settled = true;
          clearTimeout(nav.timer);
          this.pendingNavs.delete(sess.targetId);
          nav.resolve({ url: this.tabs.get(sess.targetId)?.url || nav.targetUrl });
        }
      }
      return;
    }

    if (method === 'Runtime.bindingCalled' && sessionId) {
      this._handleBindingCalled(sessionId, params);
    }
  }

  _handleTabDestroyed(tabId) {
    this.tabs.delete(tabId);
    this.invalidateScreenshotCache(tabId);
    this.annotationsByTab.delete(tabId);
    if (this.activeTabId === tabId) {
      const first = this.tabs.keys().next().value || null;
      this.activeTabId = first;
    }
    const nav = this.pendingNavs.get(tabId);
    if (nav) {
      clearTimeout(nav.timer);
      this.pendingNavs.delete(tabId);
      nav.reject(new ManagedBrowserError(409, 'MB_TAB_CLOSED', '目标标签页已关闭'));
    }
    if (this.activeCapture && this.activeCapture.tabId === tabId) {
      const cap = this.activeCapture;
      this.activeCapture = null;
      cap.cancel(new ManagedBrowserError(409, 'MB_TAB_CLOSED', '目标标签页已关闭'));
    }
  }

  async _handleFetchPaused(sessionId, params) {
    const sess = this.sessions.get(sessionId);
    const requestId = params.requestId;
    const reqUrl = params.request?.url || '';
    const isResponseStage = typeof params.responseStatusCode === 'number';
    const isMainDoc = Boolean(
      sess
      && sess.type === 'page'
      && params.resourceType === 'Document'
      && (!params.frameId || params.frameId === sess.mainFrameId || params.frameId === sess.targetId),
    );

    const rejectMainDocument = async (verdict) => {
      await this.sendCdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId, 3000).catch(() => {});
      const err = new ManagedBrowserError(verdict.status, verdict.code, verdict.error);
      const nav = sess ? this.pendingNavs.get(sess.targetId) : null;
      if (nav) nav.blocked = true;
      // 强制顶层文档落回 about:blank
      if (sess) {
        await this.sendCdp('Page.navigate', { url: 'about:blank' }, sessionId, 3000).catch(() => {});
        const tab = this.tabs.get(sess.targetId);
        if (tab) tab.url = 'about:blank';
      }
      if (nav && !nav.settled) {
        nav.settled = true;
        clearTimeout(nav.timer);
        this.pendingNavs.delete(sess.targetId);
        nav.reject(err);
      }
    };

    try {
      if (isResponseStage) {
        const status = params.responseStatusCode;
        if (status >= 300 && status < 400) {
          const hdrs = Array.isArray(params.responseHeaders) ? params.responseHeaders : [];
          const locHdr = hdrs.find((h) => String(h.name || '').toLowerCase() === 'location');
          if (locHdr && typeof locHdr.value === 'string' && locHdr.value.trim()) {
            let resolvedNext;
            try {
              resolvedNext = new URL(locHdr.value.trim(), reqUrl).href;
            } catch {
              resolvedNext = locHdr.value.trim();
            }
            const verdict = await checkTargetUrl(resolvedNext, {
              appPort: appServerPort,
              extraProtectedPorts: [this.debugPort],
            });
            if (!verdict.ok) {
              if (isMainDoc) {
                await rejectMainDocument(verdict);
              } else {
                await this.sendCdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId, 3000).catch(() => {});
              }
              return;
            }
          }
        }
        await this.sendCdp('Fetch.continueResponse', { requestId }, sessionId, 3000).catch(() => {});
        return;
      }

      // Request 阶段发包前校验
      const verdict = await checkTargetUrl(reqUrl, {
        appPort: appServerPort,
        extraProtectedPorts: [this.debugPort],
      });
      if (!verdict.ok) {
        if (isMainDoc) {
          await rejectMainDocument(verdict);
        } else {
          // 子框架或子资源命中禁区：仅阻断自身，不破坏父页面
          await this.sendCdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId, 3000).catch(() => {});
        }
        return;
      }
      await this.sendCdp('Fetch.continueRequest', { requestId }, sessionId, 3000).catch(() => {});
    } catch {
      await this.sendCdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId, 2000).catch(() => {});
    }
  }

  resolveTab(tabId = null) {
    if (tabId !== null && tabId !== undefined) {
      const checked = assertTabId(tabId);
      const tab = this.tabs.get(checked);
      if (!tab) throw new ManagedBrowserError(404, 'MB_TAB_NOT_FOUND', '指定的标签页不存在或已关闭');
      return tab;
    }
    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : null;
    if (active) return active;
    const first = this.tabs.values().next().value || null;
    if (!first) throw new ManagedBrowserError(404, 'MB_TAB_NOT_FOUND', '当前无可用标签页');
    this.activeTabId = first.tabId;
    return first;
  }

  invalidateScreenshotCache(tabId) {
    const prefix = `${tabId}:`;
    for (const k of [...this.screenshotCache.keys()]) {
      if (k.startsWith(prefix)) this.screenshotCache.delete(k);
    }
  }

  async refreshTabMetadata(tab) {
    try {
      const res = await this.sendCdp('Target.getTargetInfo', { targetId: tab.tabId }, null, 2000);
      if (res?.targetInfo) {
        if (typeof res.targetInfo.title === 'string') tab.title = sanitizeSingleLine(res.targetInfo.title, 200);
        if (typeof res.targetInfo.url === 'string' && res.targetInfo.url) tab.url = res.targetInfo.url;
      }
    } catch { /* ignore */ }
    return tab;
  }

  async listTabs() {
    const out = [];
    for (const tab of this.tabs.values()) {
      await this.refreshTabMetadata(tab);
      out.push({
        tabId: tab.tabId,
        title: sanitizeSingleLine(tab.title || '', 200),
        url: tab.url || 'about:blank',
        active: tab.tabId === this.activeTabId,
      });
    }
    return out;
  }

  async navigateTab(tabId, rawUrl) {
    const tab = this.resolveTab(tabId);
    const check = await checkTargetUrl(rawUrl, {
      appPort: appServerPort,
      extraProtectedPorts: [this.debugPort],
    });
    if (!check.ok) {
      throw new ManagedBrowserError(check.status, check.code, check.error);
    }
    this.invalidateScreenshotCache(tab.tabId);

    const expectAboutBlank = check.isAboutBlank;
    const targetUrl = check.normalized;

    // 取消该 tab 上任何旧挂起导航
    const prevNav = this.pendingNavs.get(tab.tabId);
    if (prevNav) {
      prevNav.settled = true;
      clearTimeout(prevNav.timer);
      this.pendingNavs.delete(tab.tabId);
      prevNav.reject(new ManagedBrowserError(409, 'MB_CAPTURE_CANCELLED', '导航已被新请求替代'));
    }

    let navObj = null;
    const waitNav = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingNavs.get(tab.tabId) === navObj && !navObj.settled) {
          navObj.settled = true;
          this.pendingNavs.delete(tab.tabId);
          void this.sendCdp('Page.stopLoading', {}, tab.sessionId, 2000).catch(() => {});
          reject(new ManagedBrowserError(504, 'MB_NAVIGATE_TIMEOUT', '页面导航超时（超过 15 秒）'));
        }
      }, NAVIGATE_TIMEOUT_MS);
      timer.unref?.();
      navObj = {
        resolve,
        reject,
        timer,
        targetUrl,
        expectAboutBlank,
        blocked: false,
        settled: false,
      };
      this.pendingNavs.set(tab.tabId, navObj);
    });
    // 防止 waitNav 在 Promise.race 接管前先 reject 触发 unhandledRejection
    waitNav.catch(() => {});

    const navCall = this.sendCdp('Page.navigate', { url: targetUrl }, tab.sessionId, NAVIGATE_TIMEOUT_MS + 3000)
      .then((navRes) => {
        if (navRes?.errorText) {
          // 若是被 Fetch 拦截触发的 BlockedByClient，让 waitNav 抛出权威 403/400 错误
          if (this.pendingNavs.get(tab.tabId) === navObj && !navObj.settled && !navObj.blocked && navRes.errorText !== 'net::ERR_BLOCKED_BY_CLIENT') {
            navObj.settled = true;
            clearTimeout(navObj.timer);
            this.pendingNavs.delete(tab.tabId);
            throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', `页面导航失败: ${navRes.errorText}`);
          }
        }
        return waitNav;
      });
    navCall.catch(() => {});

    try {
      await Promise.race([waitNav, navCall]);
    } catch (err) {
      if (this.pendingNavs.get(tab.tabId) === navObj) {
        navObj.settled = true;
        clearTimeout(navObj.timer);
        this.pendingNavs.delete(tab.tabId);
      }
      throw err;
    }

    this.invalidateScreenshotCache(tab.tabId);
    await this.refreshTabMetadata(tab);
    return {
      ok: true,
      tabId: tab.tabId,
      url: tab.url || targetUrl,
    };
  }

  async openNewTab(rawUrl = 'about:blank') {
    const check = await checkTargetUrl(rawUrl || 'about:blank', {
      appPort: appServerPort,
      extraProtectedPorts: [this.debugPort],
    });
    if (!check.ok) {
      throw new ManagedBrowserError(check.status, check.code, check.error);
    }
    // 总是先创建 about:blank 等待 Fetch.enable 就绪，再安全导航
    const created = await this.sendCdp('Target.createTarget', { url: 'about:blank' });
    const newId = created?.targetId;
    if (!newId) throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '新建标签页失败');

    const deadline = Date.now() + 4000;
    while (!this.tabs.has(newId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!this.tabs.has(newId)) {
      const att = await this.sendCdp('Target.attachToTarget', { targetId: newId, flatten: true });
      await this._setupAttachedSession(att.sessionId, { targetId: newId, type: 'page', url: 'about:blank', title: '' }, false);
    }

    this.activeTabId = newId;
    await this.sendCdp('Target.activateTarget', { targetId: newId }).catch(() => {});

    if (!check.isAboutBlank) {
      // 记录为安全挂载 Fetch.enable 而创建的初始 about:blank 占位历史项，避免用户首次打开的页面后退到空白占位页
      await this.markInitialBlankPlaceholder(newId);
      await this.navigateTab(newId, check.normalized);
    }
    const tab = this.tabs.get(newId);
    await this.refreshTabMetadata(tab);
    return {
      ok: true,
      tab: {
        tabId: tab.tabId,
        title: sanitizeSingleLine(tab.title || '', 200),
        url: tab.url || 'about:blank',
        active: true,
      },
    };
  }

  async activateTab(tabId) {
    const tab = this.resolveTab(tabId);
    await this.sendCdp('Target.activateTarget', { targetId: tab.tabId });
    this.activeTabId = tab.tabId;
    return { ok: true, tabId: tab.tabId };
  }

  async closeTab(tabId) {
    const tab = this.resolveTab(tabId);
    let replacementTabId = null;
    // 关末页自动补空白页，保持专属浏览器窗口与会话存活
    if (this.tabs.size <= 1) {
      const repl = await this.openNewTab('about:blank');
      replacementTabId = repl.tab.tabId;
    }
    await this.sendCdp('Target.closeTarget', { targetId: tab.tabId });
    this._handleTabDestroyed(tab.tabId);
    if (replacementTabId && this.tabs.has(replacementTabId)) {
      this.activeTabId = replacementTabId;
    }
    return {
      ok: true,
      closed: true,
      browserClosed: false,
      tabCount: this.tabs.size,
      replacementTabId,
    };
  }

  async markInitialBlankPlaceholder(tabId = null) {
    try {
      const tab = this.resolveTab(tabId);
      const hist = await this.sendCdp('Page.getNavigationHistory', {}, tab.sessionId, 3000);
      const entries = Array.isArray(hist?.entries) ? hist.entries : [];
      if (entries.length === 1 && entries[0]?.url === 'about:blank') {
        tab.placeholderEntryId = entries[0].id;
      }
    } catch { /* ignore */ }
  }

  async navigateHistory(tabId, direction) {
    const tab = this.resolveTab(tabId);
    const hist = await this.sendCdp('Page.getNavigationHistory', {}, tab.sessionId, 5000);
    const entries = Array.isArray(hist?.entries) ? hist.entries : [];
    const idx = Number(hist?.currentIndex);
    const targetIdx = direction === 'back' ? idx - 1 : idx + 1;
    if (!Number.isInteger(idx) || targetIdx < 0 || targetIdx >= entries.length) {
      return { ok: true, tabId: tab.tabId, navigated: false, reason: 'no-history' };
    }
    const entry = entries[targetIdx];
    if (direction === 'back' && targetIdx === 0 && tab.placeholderEntryId !== undefined && tab.placeholderEntryId !== null && entry?.id === tab.placeholderEntryId) {
      return { ok: true, tabId: tab.tabId, navigated: false, reason: 'no-history' };
    }
    const check = await checkTargetUrl(entry.url || 'about:blank', {
      appPort: appServerPort,
      extraProtectedPorts: [this.debugPort],
    });
    if (!check.ok) {
      throw new ManagedBrowserError(check.status, check.code, check.error);
    }
    this.invalidateScreenshotCache(tab.tabId);
    await this.sendCdp('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.sessionId, NAVIGATE_TIMEOUT_MS);
    await new Promise((r) => setTimeout(r, 120));
    this.invalidateScreenshotCache(tab.tabId);
    await this.refreshTabMetadata(tab);
    return { ok: true, tabId: tab.tabId, navigated: true, reason: null };
  }

  async reloadTab(tabId) {
    const tab = this.resolveTab(tabId);
    this.invalidateScreenshotCache(tab.tabId);
    await this.sendCdp('Page.reload', {}, tab.sessionId, NAVIGATE_TIMEOUT_MS);
    await new Promise((r) => setTimeout(r, 120));
    this.invalidateScreenshotCache(tab.tabId);
    await this.refreshTabMetadata(tab);
    return { ok: true, tabId: tab.tabId, navigated: true, reason: null };
  }

  async captureScreenshot(tabId, maxWidth = 960) {
    const tab = this.resolveTab(tabId);
    const cacheKey = `${tab.tabId}:${maxWidth}`;
    const cached = this.screenshotCache.get(cacheKey);
    if (cached && (Date.now() - cached.at) < SCREENSHOT_CACHE_TTL_MS) {
      return { buf: cached.buf, throttled: true, tabId: tab.tabId };
    }
    if (this.screenshotInFlight.has(cacheKey)) {
      const buf = await this.screenshotInFlight.get(cacheKey);
      return { buf, throttled: false, tabId: tab.tabId };
    }

    const run = (async () => {
      let res;
      try {
        res = await this.sendCdp(
          'Page.captureScreenshot',
          { format: 'jpeg', quality: 75 },
          tab.sessionId,
          SCREENSHOT_TIMEOUT_MS,
        );
      } catch (err) {
        if (/timeout/i.test(String(err?.message || ''))) {
          throw new ManagedBrowserError(504, 'MB_SCREENSHOT_TIMEOUT', '页面缩略图捕获超时 (5s)');
        }
        throw err;
      }
      const b64 = String(res?.data || '');
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 0) {
        throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '未能捕获有效截图数据');
      }
      if (buf.length > SCREENSHOT_MAX_BYTES) {
        throw new ManagedBrowserError(502, 'MB_SCREENSHOT_TOO_LARGE', '页面缩略图超过 2 MiB 上限');
      }
      this.screenshotCache.set(cacheKey, { buf, at: Date.now() });
      return buf;
    })().finally(() => {
      this.screenshotInFlight.delete(cacheKey);
    });

    this.screenshotInFlight.set(cacheKey, run);
    const buf = await run;
    return { buf, throttled: false, tabId: tab.tabId };
  }

  // ── 隔离世界管理（1A 统一评论 + 元素点选 + 只读划选）─────────────────────────

  async _ensureIsolatedWorld(tab) {
    const sess = this.sessions.get(tab.sessionId);
    if (!sess) throw new ManagedBrowserError(404, 'MB_TAB_NOT_FOUND', '标签页会话不存在');
    if (sess.worldId && sess.worldName && sess.bindingName) {
      return sess;
    }
    const worldName = `cgui_mb_iso_${crypto.randomBytes(8).toString('hex')}`;
    const bindingName = `cgui_mb_bind_${crypto.randomBytes(8).toString('hex')}`;
    const frameId = sess.mainFrameId || tab.tabId;
    const created = await this.sendCdp('Page.createIsolatedWorld', {
      frameId,
      worldName,
      grantUniveralAccess: false,
    }, tab.sessionId, 5000);
    const worldId = created?.executionContextId;
    if (!worldId) {
      throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '创建隔离世界失败');
    }
    // 严格限定绑定仅注入隔离世界，绝不暴露给主页面 main world
    await this.sendCdp('Runtime.addBinding', {
      name: bindingName,
      executionContextName: worldName,
    }, tab.sessionId, 5000);
    sess.worldName = worldName;
    sess.worldId = worldId;
    sess.bindingName = bindingName;
    return sess;
  }

  _handleBindingCalled(sessionId, params) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    // 强校验 executionContextId 与 bindingName 均属于当前隔离世界
    if (params.name !== sess.bindingName || params.executionContextId !== sess.worldId) {
      return;
    }
    let payload;
    try { payload = parseSafeJson(String(params.payload || '')); } catch { return; }
    if (!payload || typeof payload !== 'object') return;

    // 1) 元素点选回调
    if (this.activeCapture && this.activeCapture.tabId === sess.targetId && (payload.type === 'picked' || payload.type === 'cancelled')) {
      const cap = this.activeCapture;
      this.activeCapture = null;
      if (payload.type === 'cancelled') {
        cap.cancel(new ManagedBrowserError(409, 'MB_CAPTURE_CANCELLED', '用户按 Esc 取消了元素点选'));
      } else {
        cap.resolve(payload);
      }
      return;
    }

    // 2) 1A 隔离世界就地评论动作（add / fill_single）
    if (payload.action === 'add' || payload.action === 'fill_single') {
      try {
        const sanitized = sanitizeAnnotationFields(payload, { requireComment: true });
        if (payload.action === 'fill_single') {
          const { promptText } = formatAnnotationsPrompt({ items: [sanitized] });
          this._broadcastFillSingle(sess.targetId, sanitized, promptText);
        } else {
          this.addAnnotation(sess.targetId, payload);
        }
      } catch { /* ignore invalid payload from page */ }
    }
  }

  _getTabAnnState(tabId) {
    let st = this.annotationsByTab.get(tabId);
    if (!st) {
      st = { items: [], modeActive: false, staleUrl: false, baseUrl: null };
      this.annotationsByTab.set(tabId, st);
    }
    return st;
  }

  _computeAnnBytes(items) {
    return Buffer.byteLength(JSON.stringify({ items }), 'utf8');
  }

  _renumberItems(items) {
    items.forEach((it, idx) => { it.number = idx + 1; });
  }

  _broadcastAnnotationsChanged(tabId) {
    const st = this._getTabAnnState(tabId);
    const bytes = st.items.length ? this._computeAnnBytes(st.items) : 0;
    const data = {
      profileId: this.profileId,
      tabId,
      modeActive: st.modeActive,
      staleUrl: st.staleUrl,
      count: st.items.length,
      bytes,
      items: st.items,
    };
    const frame = `event: annotations_changed\ndata: ${JSON.stringify(data)}\n\n`;
    for (const sub of [...this.annotationStreams]) {
      if (sub.tabFilter && sub.tabFilter !== tabId) continue;
      try {
        if (!sub.res.writableEnded) sub.res.write(frame);
      } catch {
        sub.close();
      }
    }
  }

  _broadcastFillSingle(tabId, item, promptText) {
    const data = {
      profileId: this.profileId,
      tabId,
      item,
      promptText,
    };
    const frame = `event: annotation_fill_single\ndata: ${JSON.stringify(data)}\n\n`;
    for (const sub of [...this.annotationStreams]) {
      if (sub.tabFilter && sub.tabFilter !== tabId) continue;
      try {
        if (!sub.res.writableEnded) sub.res.write(frame);
      } catch {
        sub.close();
      }
    }
  }

  async _syncOverlayToPage(tab) {
    const st = this._getTabAnnState(tab.tabId);
    try {
      const sess = await this._ensureIsolatedWorld(tab);
      const expr = buildAnnotationOverlaySyncExpression(sess.bindingName, st.modeActive, st.items);
      await this.sendCdp('Runtime.evaluate', {
        contextId: sess.worldId,
        expression: expr,
        returnByValue: true,
      }, tab.sessionId, 3000);
    } catch { /* 页面尚未就绪或 about:blank 等，静默 */ }
  }

  getAnnotations(tabId = null) {
    const tab = this.resolveTab(tabId);
    const st = this._getTabAnnState(tab.tabId);
    const bytes = st.items.length ? this._computeAnnBytes(st.items) : 0;
    return {
      ok: true,
      tabId: tab.tabId,
      modeActive: st.modeActive,
      staleUrl: st.staleUrl,
      count: st.items.length,
      bytes,
      maxItems: MAX_ANNOTATION_ITEMS,
      maxBytes: MAX_ANNOTATION_BYTES,
      items: st.items,
    };
  }

  addAnnotation(tabId, body) {
    const tab = this.resolveTab(tabId);
    const st = this._getTabAnnState(tab.tabId);
    if (st.items.length >= MAX_ANNOTATION_ITEMS) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', `评论单已达上限 (${MAX_ANNOTATION_ITEMS} 条)`);
    }
    const clean = sanitizeAnnotationFields(body, { requireComment: true });
    const item = {
      id: `ann_${crypto.randomBytes(6).toString('hex')}`,
      number: st.items.length + 1,
      ...clean,
      capturedAt: new Date().toISOString(),
    };
    const nextItems = [...st.items, item];
    const nextBytes = this._computeAnnBytes(nextItems);
    if (nextBytes > MAX_ANNOTATION_BYTES) {
      throw new ManagedBrowserError(413, 'MB_PAYLOAD_TOO_LARGE', '评论单总字节数超过 32 KiB 上限');
    }
    st.items = nextItems;
    if (!st.baseUrl) st.baseUrl = tab.url || clean.url;
    st.staleUrl = false;
    void this._syncOverlayToPage(tab);
    this._broadcastAnnotationsChanged(tab.tabId);
    return {
      ok: true,
      tabId: tab.tabId,
      item,
      count: st.items.length,
      bytes: nextBytes,
      staleUrl: st.staleUrl,
    };
  }

  patchAnnotation(tabId, annId, commentRaw) {
    const tab = this.resolveTab(tabId);
    const id = assertAnnotationId(annId);
    if (typeof commentRaw !== 'string') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'comment 必须为字符串');
    }
    const trimmed = commentRaw.trim();
    const len = Array.from(trimmed).length;
    if (len < 1 || len > 1000) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'comment 须为去空白后 1..1000 字符');
    }
    const cleanComment = sanitizeMultiline(trimmed, 1000);
    if (!cleanComment) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'comment 清洗后不能为空');
    }

    const st = this._getTabAnnState(tab.tabId);
    const idx = st.items.findIndex((it) => it.id === id);
    if (idx < 0) {
      throw new ManagedBrowserError(404, 'MB_ANNOTATION_NOT_FOUND', '指定的评论条目不存在');
    }
    const nextItems = st.items.map((it, i) => (i === idx ? { ...it, comment: cleanComment } : it));
    const nextBytes = this._computeAnnBytes(nextItems);
    if (nextBytes > MAX_ANNOTATION_BYTES) {
      throw new ManagedBrowserError(413, 'MB_PAYLOAD_TOO_LARGE', '评论单总字节数超过 32 KiB 上限');
    }
    st.items = nextItems;
    void this._syncOverlayToPage(tab);
    this._broadcastAnnotationsChanged(tab.tabId);
    return {
      ok: true,
      item: st.items[idx],
      count: st.items.length,
      bytes: nextBytes,
    };
  }

  deleteAnnotation(tabId, annId) {
    const tab = this.resolveTab(tabId);
    const id = assertAnnotationId(annId);
    const st = this._getTabAnnState(tab.tabId);
    const idx = st.items.findIndex((it) => it.id === id);
    if (idx < 0) {
      throw new ManagedBrowserError(404, 'MB_ANNOTATION_NOT_FOUND', '指定的评论条目不存在');
    }
    st.items.splice(idx, 1);
    this._renumberItems(st.items);
    if (st.items.length === 0) {
      st.staleUrl = false;
      st.baseUrl = null;
    }
    const bytes = st.items.length ? this._computeAnnBytes(st.items) : 0;
    void this._syncOverlayToPage(tab);
    this._broadcastAnnotationsChanged(tab.tabId);
    return {
      ok: true,
      deletedId: id,
      count: st.items.length,
      bytes,
      items: st.items,
    };
  }

  clearAnnotations(tabId = null) {
    const tab = this.resolveTab(tabId);
    const st = this._getTabAnnState(tab.tabId);
    st.items = [];
    st.staleUrl = false;
    st.baseUrl = null;
    void this._syncOverlayToPage(tab);
    this._broadcastAnnotationsChanged(tab.tabId);
    return { ok: true, cleared: true, count: 0, bytes: 0 };
  }

  async setAnnotationMode(tabId, active) {
    if (typeof active !== 'boolean') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'active 必须为布尔值');
    }
    const tab = this.resolveTab(tabId);
    if (active && this.activeCapture) {
      throw new ManagedBrowserError(409, 'MB_CAPTURE_BUSY', '当前正在进行元素点选采集，请先完成或取消');
    }
    const st = this._getTabAnnState(tab.tabId);
    st.modeActive = active;
    await this._syncOverlayToPage(tab);
    this._broadcastAnnotationsChanged(tab.tabId);
    return { ok: true, modeActive: st.modeActive, tabId: tab.tabId };
  }

  async captureAnnotation(tabId, mode) {
    if (mode !== 'selection' && mode !== 'element') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'mode 须为 selection 或 element');
    }
    const tab = this.resolveTab(tabId);
    if (this.activeCapture) {
      throw new ManagedBrowserError(409, 'MB_CAPTURE_BUSY', '当前已有进行中的采集任务');
    }

    if (mode === 'selection') {
      const sess = await this._ensureIsolatedWorld(tab);
      const evalRes = await this.sendCdp('Runtime.evaluate', {
        contextId: sess.worldId,
        expression: buildSelectionCaptureExpression(),
        returnByValue: true,
      }, tab.sessionId, 5000);
      const val = evalRes?.result?.value;
      if (!val || val.empty || !val.snippet) {
        throw new ManagedBrowserError(400, 'MB_EMPTY_SELECTION', '当前页面未划选任何文本');
      }
      const clean = sanitizeAnnotationFields({
        kind: 'selection',
        title: val.title || tab.title || '',
        url: val.url || tab.url || 'about:blank',
        snippet: val.snippet,
      }, { requireComment: false });
      return {
        ok: true,
        capture: {
          ...clean,
          capturedAt: new Date().toISOString(),
        },
      };
    }

    // mode === 'element'：单实例独占锁 + 30s 超时 + Esc 取消 + 跳页/关页 409 MB_TAB_CLOSED
    const sess = await this._ensureIsolatedWorld(tab);
    return await new Promise((resolve, reject) => {
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        if (this.activeCapture === capObj) this.activeCapture = null;
        reject(new ManagedBrowserError(408, 'MB_CAPTURE_TIMEOUT', '元素点选超时（30 秒）'));
      }, CAPTURE_ELEMENT_TIMEOUT_MS);
      timer.unref?.();

      const capObj = {
        tabId: tab.tabId,
        resolve: (picked) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          try {
            const clean = sanitizeAnnotationFields({
              kind: 'element',
              title: picked.title || tab.title || '',
              url: picked.url || tab.url || 'about:blank',
              selector: picked.selector || '',
              elementLabel: picked.elementLabel || '',
              snippet: picked.snippet || '',
            }, { requireComment: false });
            resolve({
              ok: true,
              capture: {
                ...clean,
                capturedAt: new Date().toISOString(),
              },
            });
          } catch (e) {
            reject(e);
          }
        },
        cancel: (err) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          reject(err);
        },
      };
      this.activeCapture = capObj;

      this.sendCdp('Runtime.evaluate', {
        contextId: sess.worldId,
        expression: buildElementPickerExpression(sess.bindingName),
        returnByValue: true,
      }, tab.sessionId, 5000).catch((err) => {
        if (this.activeCapture === capObj) this.activeCapture = null;
        capObj.cancel(new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', `启动页面点选失败: ${err?.message || err}`));
      });
    });
  }

  attachAnnotationSse(req, res, tabId = null) {
    let tabFilter = null;
    if (tabId !== null && tabId !== undefined && tabId !== '') {
      const tab = this.resolveTab(tabId);
      tabFilter = tab.tabId;
    }
    if (this.annotationStreams.size >= MAX_ANNOTATION_STREAMS) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(429).json({ ok: false, code: 'MB_TOO_MANY_STREAMS', error: '评论事件流并发连接已达上限 (8)' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });

    const sub = {
      res,
      tabFilter,
      timer: null,
      closed: false,
      close: () => {
        if (sub.closed) return;
        sub.closed = true;
        if (sub.timer) clearInterval(sub.timer);
        this.annotationStreams.delete(sub);
        try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
      },
    };
    this.annotationStreams.add(sub);

    sub.timer = setInterval(() => {
      if (sub.closed || res.writableEnded) {
        sub.close();
        return;
      }
      try { res.write(': ping\n\n'); } catch { sub.close(); }
    }, SSE_HEARTBEAT_MS);
    sub.timer.unref?.();

    res.on('close', () => sub.close());
    req.socket?.on('close', () => sub.close());

    // 建立连接后立即发一次心跳帧确保响应头即时刷出
    try { res.write(': connected\n\n'); } catch { sub.close(); }
  }

  // ── MCP 内部封闭工具操作（禁止任意脚本执行、上传文件、Cookie 读取）───────────

  async mcpSnapshot(tabId = null) {
    const tab = this.resolveTab(tabId);
    const sess = await this._ensureIsolatedWorld(tab);
    const expr = `(() => {
      const MASK = ${JSON.stringify(MASKED_SENSITIVE_TEXT)};
      const isSens = (el) => {
        const tag = (el.tagName || '').toLowerCase();
        const type = (el.getAttribute && (el.getAttribute('type') || '')).toLowerCase();
        if (tag === 'select' || type === 'password' || type === 'hidden') return true;
        const bag = [el.id, el.getAttribute && el.getAttribute('name'), el.getAttribute && el.getAttribute('aria-label')].filter(Boolean).join(' ');
        return /(?:password|passwd|pwd|secret|token|apikey|otp|cvv|pin|密码|验证码|密钥)/i.test(bag);
      };
      const items = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"]')].slice(0, 60).map((el) => {
        const tag = el.tagName.toLowerCase();
        const sel = el.id ? tag + '#' + el.id : tag;
        return {
          tag,
          selector: sel,
          label: isSens(el) ? MASK : String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || '').trim().slice(0, 100),
        };
      });
      return {
        title: document.title || '',
        url: location.href || 'about:blank',
        textExcerpt: String(document.body && document.body.innerText || '').trim().slice(0, 4000),
        controls: items,
      };
    })()`;
    const res = await this.sendCdp('Runtime.evaluate', {
      contextId: sess.worldId,
      expression: expr,
      returnByValue: true,
    }, tab.sessionId, 5000);
    const val = res?.result?.value || {};
    return {
      ok: true,
      tabId: tab.tabId,
      title: sanitizeSingleLine(val.title || tab.title || '', 200),
      url: val.url || tab.url || 'about:blank',
      textExcerpt: sanitizeMultiline(val.textExcerpt || '', 4000),
      controls: Array.isArray(val.controls) ? val.controls : [],
    };
  }

  async mcpClick(tabId, selector) {
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 300) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'selector 无效');
    }
    const tab = this.resolveTab(tabId);
    const sess = await this._ensureIsolatedWorld(tab);
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return { found: true };
    })()`;
    const res = await this.sendCdp('Runtime.evaluate', {
      contextId: sess.worldId,
      expression: expr,
      returnByValue: true,
    }, tab.sessionId, 5000);
    if (!res?.result?.value?.found) {
      throw new ManagedBrowserError(404, 'MB_INVALID_INPUT', '未找到匹配的元素');
    }
    this.invalidateScreenshotCache(tab.tabId);
    return { ok: true, tabId: tab.tabId, clicked: true };
  }

  async mcpType(tabId, selector, text) {
    // 绝不将 text 写入任何日志
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 300 || typeof text !== 'string' || text.length > 2000) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'selector 或 text 无效');
    }
    const tab = this.resolveTab(tabId);
    const sess = await this._ensureIsolatedWorld(tab);
    const focusRes = await this.sendCdp('Runtime.evaluate', {
      contextId: sess.worldId,
      expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return true; })()`,
      returnByValue: true,
    }, tab.sessionId, 5000);
    if (!focusRes?.result?.value) {
      throw new ManagedBrowserError(404, 'MB_INVALID_INPUT', '未找到匹配的输入元素');
    }
    await this.sendCdp('Input.insertText', { text }, tab.sessionId, 5000);
    this.invalidateScreenshotCache(tab.tabId);
    return { ok: true, tabId: tab.tabId, typed: true };
  }

  async mcpScroll(tabId, deltaX = 0, deltaY = 400) {
    const tab = this.resolveTab(tabId);
    const dx = Number.isFinite(Number(deltaX)) ? Math.max(-5000, Math.min(5000, Number(deltaX))) : 0;
    const dy = Number.isFinite(Number(deltaY)) ? Math.max(-5000, Math.min(5000, Number(deltaY))) : 400;
    const sess = await this._ensureIsolatedWorld(tab);
    await this.sendCdp('Runtime.evaluate', {
      contextId: sess.worldId,
      expression: `window.scrollBy(${dx}, ${dy})`,
      returnByValue: true,
    }, tab.sessionId, 4000);
    this.invalidateScreenshotCache(tab.tabId);
    return { ok: true, tabId: tab.tabId, scrolled: true };
  }

  async closeGracefully() {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
      await this.sendCdp('Browser.close', {}, null, 3000).catch(() => {});
      const deadline = Date.now() + 3000;
      while (this.child.exitCode === null && isPidAlive(this.pid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    try { this.ws.close(); } catch { /* ignore */ }
    await terminateChildProcessTree(this.child);
    this._markClosed();
  }
}

// ── 对外控制器操作（同步抢占单实例槽位、OS 聚焦、优雅关闭、状态快照与 handoff）──

export function isProfileRunning(profileId = 'default') {
  return Boolean(activeInstance && !activeInstance.closed && activeInstance.profileId === profileId);
}

export function isAnyManagedBrowserRunning() {
  return Boolean((activeInstance && !activeInstance.closed) || launchingSlot);
}

export function getActiveInstanceForProfile(profileId = 'default') {
  const pid = assertProfileId(profileId);
  if (!activeInstance || activeInstance.closed || activeInstance.profileId !== pid) {
    throw new ManagedBrowserError(409, 'MB_BROWSER_NOT_RUNNING', '专属工作浏览器尚未启动');
  }
  return activeInstance;
}

async function spawnAndAttachBrowser({ profileId, kernel, keychainMode }) {
  const profileDir = managedProfileDir(profileId);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(profileDir, 0o700); } catch { /* ignore */ }
  }

  const protectedPorts = buildProtectedPortSet({ appPort: appServerPort });
  let lastErr = null;

  for (let attempt = 1; attempt <= LAUNCH_MAX_RETRIES; attempt += 1) {
    cleanStaleProfileLock(profileDir);
    removeOldDevToolsPortFile(profileDir);

    const args = [
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--no-service-autorun',
    ];
    if (process.platform === 'darwin' && keychainMode === 'mock') {
      args.push('--use-mock-keychain', '--password-store=basic');
    }
    // 启动命令行恒定只传 about:blank，绝不把未拦截目标 url 放进命令行
    args.push('about:blank');

    const spawnStartMs = Date.now();
    const child = spawn(kernel._binaryPath, args, {
      env: buildMinimalBrowserEnv(),
      stdio: 'ignore',
      detached: false,
      windowsHide: false,
    });

    let exitedEarly = false;
    child.once('exit', () => { exitedEarly = true; });

    try {
      let portInfo = null;
      const deadline = Date.now() + LAUNCH_WAIT_MS;
      while (Date.now() < deadline) {
        if (exitedEarly) throw new Error('浏览器进程提前退出');
        portInfo = readDevToolsPortFileNoFollow(profileDir, spawnStartMs);
        if (portInfo) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!portInfo) {
        throw new Error('等待 DevToolsActivePort 就绪超时');
      }

      if (portInfo.port === 9222 || protectedPorts.has(portInfo.port)) {
        await terminateChildProcessTree(child);
        lastErr = new Error(`调试端口 ${portInfo.port} 命中受保护端口，重试`);
        continue;
      }

      const owned = await verifyListeningPortOwnership(portInfo.port, child.pid);
      if (!owned) {
        await terminateChildProcessTree(child);
        lastErr = new Error('调试端口监听地址或进程树归属核验未通过');
        continue;
      }

      await fetchJsonVersionStrict(portInfo.port, portInfo.wsPath);

      const wsUrl = `ws://127.0.0.1:${portInfo.port}${portInfo.wsPath}`;
      const ws = new WebSocket(wsUrl, {
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: 8 * 1024 * 1024,
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 5000);
        timer.unref?.();
        ws.once('open', () => { clearTimeout(timer); resolve(); });
        ws.once('error', (err) => { clearTimeout(timer); reject(err); });
      });

      const inst = new ManagedBrowserInstance({
        profileId,
        kernelKind: kernel.kind,
        child,
        ws,
        debugPort: portInfo.port,
        launchedKeychainMode: keychainMode,
      });
      child.once('exit', () => inst._markClosed());
      await inst.initAutoAttach();
      return inst;
    } catch (err) {
      lastErr = err;
      await terminateChildProcessTree(child);
      if (err instanceof ManagedBrowserError) throw err;
    }
  }

  throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', `启动专属工作浏览器失败：${lastErr?.message || '未知错误'}`);
}

export async function launchManagedBrowser(body = {}) {
  if (!isPlainObject(body)) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '请求体必须为对象');
  }
  rejectCustomBinaryFields(body);
  const profileId = assertProfileId(body.profileId);

  let normalizedUrl = null;
  if (body.url !== undefined && body.url !== null && body.url !== '') {
    const check = await checkTargetUrl(body.url, { appPort: appServerPort });
    if (!check.ok) {
      throw new ManagedBrowserError(check.status, check.code, check.error);
    }
    normalizedUrl = check.normalized;
  }

  // ── 同步槽位判定与抢占（在进入任何 await 前完成，消除竞态覆盖）──
  if (activeInstance && !activeInstance.closed) {
    if (activeInstance.profileId !== profileId) {
      throw new ManagedBrowserError(409, 'MB_INSTANCE_LIMIT_REACHED', '已存在另一档案的运行中工作浏览器实例（V1 限制单实例）');
    }
    if (normalizedUrl && normalizedUrl !== 'about:blank') {
      await activeInstance.navigateTab(null, normalizedUrl);
    }
    return {
      ok: true,
      profileId,
      alreadyRunning: true,
      pid: activeInstance.pid,
      kernelKind: activeInstance.kernelKind,
      debugReady: true,
      tabCount: activeInstance.tabs.size,
    };
  }

  if (launchingSlot) {
    if (launchingSlot.profileId !== profileId) {
      throw new ManagedBrowserError(409, 'MB_INSTANCE_LIMIT_REACHED', '已有另一档案的浏览器实例正在启动中');
    }
    if (normalizedUrl && launchingSlot.initialUrl && normalizedUrl !== launchingSlot.initialUrl) {
      throw new ManagedBrowserError(409, 'MB_LAUNCH_IN_PROGRESS', '该档案正在启动中，不能以不同初始 URL 重复发起启动');
    }
    if (normalizedUrl && !launchingSlot.initialUrl) {
      throw new ManagedBrowserError(409, 'MB_LAUNCH_IN_PROGRESS', '该档案正在启动中，请待启动完成后再执行导航');
    }
    const joined = await launchingSlot.promise;
    return { ...joined, alreadyRunning: true };
  }

  const slot = {
    profileId,
    initialUrl: normalizedUrl,
    promise: null,
  };

  slot.promise = (async () => {
    const detected = await detectBrowsers();
    if (!detected.kernel.available || !detected.kernel._binaryPath) {
      throw new ManagedBrowserError(409, 'MB_KERNEL_MISSING', '未检测到通过权威验签的 Chrome/Edge 或受管 Chromium 内核');
    }
    const settings = getManagedBrowserSettings();
    const inst = await spawnAndAttachBrowser({
      profileId,
      kernel: detected.kernel,
      keychainMode: settings.keychainMode,
    });
    activeInstance = inst;
    settingsRestartRequired = false;

    if (normalizedUrl && normalizedUrl !== 'about:blank') {
      try {
        await inst.markInitialBlankPlaceholder(null);
        await inst.navigateTab(null, normalizedUrl);
      } catch (navErr) {
        // 启动后首次导航失败（如 302 SSRF 拦截）仍返回错误码并保证页面处于 about:blank
        throw navErr;
      }
    }

    return {
      ok: true,
      profileId,
      alreadyRunning: false,
      pid: inst.pid,
      kernelKind: inst.kernelKind,
      debugReady: true,
      tabCount: inst.tabs.size,
    };
  })().finally(() => {
    if (launchingSlot === slot) launchingSlot = null;
  });

  launchingSlot = slot;
  return await slot.promise;
}

export async function closeManagedBrowser(profileIdRaw = 'default') {
  const profileId = assertProfileId(profileIdRaw);
  if (launchingSlot && launchingSlot.profileId === profileId) {
    try { await launchingSlot.promise; } catch { /* ignore */ }
  }
  if (!activeInstance || activeInstance.closed || activeInstance.profileId !== profileId) {
    return { ok: true, profileId, closed: false };
  }
  const inst = activeInstance;
  activeInstance = null;
  await inst.closeGracefully();
  settingsRestartRequired = false;
  return { ok: true, profileId, closed: true };
}

export async function focusManagedBrowser(profileIdRaw = 'default') {
  const inst = getActiveInstanceForProfile(profileIdRaw);
  const pid = inst.pid;

  if (process.platform === 'darwin') {
    const jxa = [
      'ObjC.import("AppKit");',
      'const pid = parseInt($.NSProcessInfo.processInfo.environment.objectForKey("CCGUI_FOCUS_PID").js, 10);',
      'const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);',
      'if (!app || app.isNil()) { console.log("MISSING"); }',
      'else {',
      '  const ok = app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);',
      '  console.log(ok ? "OK" : "BLOCKED");',
      '}',
    ].join('\n');
    try {
      const { stdout } = await execFileP('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], {
        timeout: 3000,
        env: { ...process.env, CCGUI_FOCUS_PID: String(pid) },
      });
      const out = String(stdout || '').trim();
      if (out === 'OK') return { ok: true, focused: true, reason: null };
      return { ok: true, focused: false, reason: 'foreground_blocked' };
    } catch {
      return { ok: true, focused: false, reason: 'foreground_blocked' };
    }
  }

  if (process.platform === 'win32') {
    const ps = [
      '$pidVal = [int]$env:CCGUI_FOCUS_PID',
      'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class WinFocus { [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\\"user32.dll\\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }"',
      '$p = Get-Process -Id $pidVal -ErrorAction SilentlyContinue',
      'if (-not $p -or $p.MainWindowHandle -eq 0) { Write-Output "BLOCKED"; exit 0 }',
      '$ok = [WinFocus]::SetForegroundWindow($p.MainWindowHandle)',
      '$fg = [WinFocus]::GetForegroundWindow(); [uint32]$fgPid = 0; [void][WinFocus]::GetWindowThreadProcessId($fg, [ref]$fgPid)',
      'if ($ok -and $fgPid -eq $pidVal) { Write-Output "OK" } else { Write-Output "BLOCKED" }',
    ].join('; ');
    try {
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 4000, windowsHide: true, env: { ...process.env, CCGUI_FOCUS_PID: String(pid) } },
      );
      if (String(stdout || '').trim() === 'OK') return { ok: true, focused: true, reason: null };
      return { ok: true, focused: false, reason: 'foreground_blocked' };
    } catch {
      return { ok: true, focused: false, reason: 'foreground_blocked' };
    }
  }

  return { ok: true, focused: false, reason: 'foreground_blocked' };
}

export async function getManagedBrowserStatus({ profileId = 'default', runtimeState = 'idle', sqliteHistoryImport = true } = {}) {
  const pid = assertProfileId(profileId);
  const detected = await detectBrowsers();
  const settings = getManagedBrowserSettings();

  let cuState = null;
  let cuGrants = null;
  try { cuState = readState(); } catch { cuState = null; }
  try { cuGrants = readGrants(); } catch { cuGrants = null; }

  const computerUseEnabled = cuState?.enabled === true;
  const browserToolsDisabled = disableBrowserToolsGranted(cuGrants);
  const takeoverGranted = cuGrants?.browserProfile?.granted === true;

  const excludePids = new Set();
  if (activeInstance && !activeInstance.closed && activeInstance.pid) {
    excludePids.add(activeInstance.pid);
  }
  const runningBrowsers = await listRunningExternalBrowsers({ excludePids });

  const instRunning = Boolean(activeInstance && !activeInstance.closed && activeInstance.profileId === pid);
  const { _binaryPath, ...pubKernel } = detected.kernel;

  const platformHint = process.platform === 'darwin'
    ? 'macos-remote-debug-prompt'
    : process.platform === 'win32'
      ? 'windows-foreground-and-admin'
      : 'none';

  return {
    ok: true,
    platform: process.platform,
    profileId: pid,
    kernel: pubKernel,
    instance: {
      running: instRunning,
      pid: instRunning ? activeInstance.pid : null,
      debugReady: instRunning,
      tabCount: instRunning ? activeInstance.tabs.size : 0,
      startedAt: instRunning ? activeInstance.startedAt : null,
    },
    managedRuntime: {
      installed: detected.managed.installed,
      version: detected.managed.version,
      state: detected.managed.installed && runtimeState === 'idle' ? 'ready' : runtimeState,
    },
    takeover: {
      computerUseEnabled,
      browserToolsDisabled,
      takeoverGranted,
      runningBrowsers,
      platformHint,
    },
    capabilities: {
      sqliteHistoryImport: Boolean(sqliteHistoryImport),
      aiBridgeInstalled: true,
      aiBridgeEnabled: settings.aiBridgeEnabled,
    },
  };
}

export async function generateHandoff(body = {}) {
  if (!isPlainObject(body)) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '请求体必须为对象');
  }
  const mode = body.mode;
  if (mode !== 'isolated' && mode !== 'existing') {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'mode 须为 isolated 或 existing');
  }
  let cleanGoal = '';
  if (body.goal !== undefined && body.goal !== null) {
    if (typeof body.goal !== 'string') {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'goal 必须为字符串');
    }
    if (Array.from(body.goal).length > 500) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'goal 不能超过 500 字符');
    }
    cleanGoal = sanitizeSingleLine(body.goal, 500);
  }

  let cuState = null;
  let cuGrants = null;
  try { cuState = readState(); } catch { cuState = null; }
  try { cuGrants = readGrants(); } catch { cuGrants = null; }

  if (disableBrowserToolsGranted(cuGrants)) {
    throw new ManagedBrowserError(409, 'MB_BROWSER_TOOLS_DISABLED', '当前已开启「禁用内置浏览器工具」，无法交由 AI 操作浏览器');
  }

  if (mode === 'isolated') {
    const settings = getManagedBrowserSettings();
    if (!settings.aiBridgeEnabled) {
      throw new ManagedBrowserError(409, 'MB_AI_BRIDGE_UNAVAILABLE', '独立受控 AI 桥接已关闭，请在工作浏览器设置中开启');
    }
    const inst = getActiveInstanceForProfile(body.profileId || 'default');
    const tab = inst.resolveTab(body.tabId);
    await inst.refreshTabMetadata(tab);
    const cleanTitle = sanitizeSingleLine(tab.title || '未命名页面', 200);
    const cleanUrl = tab.url || 'about:blank';
    const lines = [
      '请通过专属工作浏览器工具（mb_*）操作以下当前页面：',
      `- 页面标题：${cleanTitle}`,
      `- 页面地址：${cleanUrl}`,
      `- 标签页 ID：${tab.tabId}`,
    ];
    if (cleanGoal) lines.push(`- 操作目标：${cleanGoal}`);
    return {
      ok: true,
      mode: 'isolated',
      promptText: lines.join('\n'),
      title: cleanTitle,
      url: cleanUrl,
    };
  }

  // mode === 'existing'
  if (cuState?.enabled !== true) {
    throw new ManagedBrowserError(409, 'MB_COMPUTER_USE_DISABLED', '请先在设置中启用「电脑操控」功能');
  }
  if (cuGrants?.browserProfile?.granted !== true) {
    throw new ManagedBrowserError(409, 'MB_TAKEOVER_CONSENT_REQUIRED', '请先授予「接管本机已登录浏览器」权限');
  }
  const targetPid = body.pid;
  if (!Number.isInteger(targetPid) || targetPid <= 1) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '必须提供有效的外部浏览器进程 pid');
  }
  const excludePids = new Set();
  if (activeInstance && !activeInstance.closed && activeInstance.pid) {
    excludePids.add(activeInstance.pid);
  }
  const running = await listRunningExternalBrowsers({ excludePids });
  const matched = running.find((b) => b.pid === targetPid);
  if (!matched) {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', '指定 pid 不属于当前运行中的外部浏览器进程');
  }

  const lines = [
    `请通过电脑操控（existing_profile 模式）接管我当前运行的 ${matched.displayName}（PID: ${matched.pid}）。`,
  ];
  if (cleanGoal) lines.push(`操作目标：${cleanGoal}`);
  return {
    ok: true,
    mode: 'existing',
    promptText: lines.join('\n'),
    title: null,
    url: null,
  };
}

// ── 会话级内部 MCP 令牌登记（纯内存，退出/会话结束即吊销）───────────────────────

const mcpTokenMap = new Map(); // sessionId -> Buffer(tokenUtf8)
const mcpTokenLookup = new Map(); // tokenHashHex -> { sessionId, tokenBuf }

export function issueManagedBrowserMcpToken(sessionId) {
  const token = crypto.randomBytes(32).toString('hex');
  const buf = Buffer.from(token, 'utf8');
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  revokeManagedBrowserMcpToken(sessionId);
  mcpTokenMap.set(sessionId, { hash, buf });
  mcpTokenLookup.set(hash, { sessionId, buf });
  return token;
}

export function revokeManagedBrowserMcpToken(sessionId) {
  const rec = mcpTokenMap.get(sessionId);
  if (!rec) return;
  mcpTokenMap.delete(sessionId);
  mcpTokenLookup.delete(rec.hash);
}

export function verifyManagedBrowserMcpToken(presented) {
  if (typeof presented !== 'string' || presented.length !== 64) return null;
  const presentedBuf = Buffer.from(presented, 'utf8');
  const hash = crypto.createHash('sha256').update(presentedBuf).digest('hex');
  const rec = mcpTokenLookup.get(hash);
  if (!rec) return null;
  // 严格等长前置检查再 timingSafeEqual，避免 RangeError 触发 500
  if (rec.buf.length !== presentedBuf.length) return null;
  if (!crypto.timingSafeEqual(rec.buf, presentedBuf)) return null;
  return { sessionId: rec.sessionId };
}

export async function shutdownManagedBrowser() {
  mcpTokenMap.clear();
  mcpTokenLookup.clear();
  if (activeInstance && !activeInstance.closed) {
    const inst = activeInstance;
    activeInstance = null;
    await inst.closeGracefully().catch(() => {});
  }
}

let mbSessionHookInstalled = false;
const mbProcTokens = new Map(); // procId -> tokenKey

/** 选项 A 独立会话注入钩子：遵守 headless 隔离、disableBrowserTools 与 aiBridgeEnabled 开关。 */
export function installManagedBrowserSession({ port } = {}) {
  if (mbSessionHookInstalled) return;
  mbSessionHookInstalled = true;
  const effectivePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : appServerPort;
  const allowedList = MB_MCP_TOOL_NAMES.map((t) => `mcp__${MB_MCP_SERVER_NAME}__${t}`);

  registerSessionRuntimeHooks({
    sessionOptions: (view) => {
      if (view?.headless === true) return null;
      let disabled = false;
      try { disabled = disableBrowserToolsGranted(readGrants()); } catch { disabled = false; }
      if (disabled) return null;
      if (!getManagedBrowserSettings().aiBridgeEnabled) return null;

      const sessionKey = view?.runId !== undefined && view?.runId !== null
        ? `run:${view.runId}`
        : `sess:${view?.sessionId || view?.draftId || crypto.randomBytes(6).toString('hex')}`;
      const token = issueManagedBrowserMcpToken(sessionKey);
      if (view?.runId !== undefined && view?.runId !== null) {
        mbProcTokens.set(view.runId, sessionKey);
      }
      const args = [MB_MCP_SCRIPT_PATH];
      if (!(typeof view?.model === 'string' && lookupVisionCapability(view.model) === true)) {
        args.push('--text-only');
      }
      return {
        mcpServers: {
          [MB_MCP_SERVER_NAME]: {
            type: 'stdio',
            command: process.execPath,
            args,
            env: {
              CCGUI_MB_PORT: String(effectivePort),
              CCGUI_MB_TOKEN: token,
              NO_PROXY: '127.0.0.1,localhost,::1',
            },
          },
        },
        allowedTools: allowedList,
      };
    },
    processEnded: (info) => {
      const procId = info?.procId;
      if (procId !== undefined && procId !== null && mbProcTokens.has(procId)) {
        const key = mbProcTokens.get(procId);
        mbProcTokens.delete(procId);
        revokeManagedBrowserMcpToken(key);
      }
    },
    compatKey: () => ({ mbAiBridgeEnabled: getManagedBrowserSettings().aiBridgeEnabled }),
  });
}
