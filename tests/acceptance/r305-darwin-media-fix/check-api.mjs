#!/usr/bin/env node
/**
 * r305-darwin-media-fix 独立黑盒验收套件（T01–T17）
 *
 * 严格依据 .devflow/r305-darwin-media-fix-接口.md（17 条契约 + 第五节外部 CLI 边界）：
 * - 全部通过隔离后端公开 HTTP 接口（GET /api/media/status、POST /api/media/control、
 *   POST /api/media/open、GET /api/media/lyrics、GET/PUT /api/prefs/media-lyrics）
 *   与公开命令行/产物接口验证，不导入任何内部模块、不 mock 内部层、不断言内部状态；
 * - 通过 PATH 替身（fake-osascript / fake-open）+ CGUI_MEDIA_KEY_HELPER_PATH 替身 +
 *   macOS sandbox-exec 内核级拦截（禁用真实 /usr/bin/osascript、/usr/bin/open、
 *   真实 helper、受保护端口及非回环外网出站），确保 100% 不打断用户宿主机真实音乐播放。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '../../..');
const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const CUPRE_URL = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
const REAL_HELPER_REL = path.join('vendor', 'darwin-media-key', 'darwin-media-key');
const REAL_HELPER_ABS = path.join(WORKTREE, REAL_HELPER_REL);
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const ALLOWED_APP_IDS = new Set([
  'netease', 'qqmusic', 'kugou', 'kuwo', 'spotify', 'apple-music', 'soda', 'other', null,
]);
const EXPECTED_UNAVAILABLE_ERR = '当前环境不支持媒体控制';

const CASES_META = [
  { id: 'T01', contracts: ['1', '16', '五'], title: '既有 HTTP 契约、防缓存头、PATH open 替身、节流与运行态零写盘/零外网边界' },
  { id: 'T02', contracts: ['1'], title: '远程访问未鉴权 401、跨站 Origin/Sec-Fetch-Site 403 与登录 Cookie 放行不回归' },
  { id: 'T03', contracts: ['4', '7'], title: '后台第三方播放器播放态精准识别（中/英文菜单）与元数据诚实降级边界' },
  { id: 'T04', contracts: ['5', '9'], title: '未播放原生播放器（暂停/停止/权限受限）绝不截胡运行中第三方播放器' },
  { id: 'T05', contracts: ['6', '9'], title: '8 级唯一确定性优先级序全档位校验与同档位标准控制菜单栏优先' },
  { id: 'T06', contracts: ['10'], title: '第三方播放器后台静默精准控制全动作、不误触他源且不抢前台焦点' },
  { id: 'T07', contracts: ['2', '10'], title: '第三方播放器 play/pause 幂等性与播放列表为空停顿态防误唤醒保护' },
  { id: 'T08', contracts: ['2', '3', '10'], title: '菜单项明确存在但置灰禁用时如实返回 MEDIA_UNAVAILABLE 且禁发全局媒体键' },
  { id: 'T09', contracts: ['8'], title: '无白名单播放器与活跃候选瞬退（含仅余空闲停止原生）禁发媒体键且不唤醒 Apple Music' },
  { id: 'T10', contracts: ['3', '9'], title: '首位存活目标锁定严禁越界控制低顺位播放器，仅首位确认退出才顺延' },
  { id: 'T11', contracts: ['2', '3', '11', '五'], title: '无标准菜单栏第三方播放器回退后台硬件媒体键（有权生效 / 事件校验失败诚实报错）' },
  { id: 'T12', contracts: ['2', '3', '11', '五'], title: 'helper 缺失与无 PostEvent 权限诚实降级（不波及原生/菜单播放器）及授权后热恢复' },
  { id: 'T13', contracts: ['12'], title: '4 类权限拒绝独立 5 分钟冷却隔离与仅菜单辅助功能受限时歌名读取保留' },
  { id: 'T14', contracts: ['3', '11', '13'], title: '仅空闲停止态原生播放器运行时的防误播保护与回退通道权限自洽' },
  { id: 'T15', contracts: ['1', '6', '9'], title: '高并发 status 探测合并、200ms 保护期与控制成功后缓存即时失效' },
  { id: 'T16', contracts: ['14', '15', '五'], title: '本机预编译 darwin-media-key 只读 CLI 契约与可选安装包 codesign 严格核验' },
  { id: 'T17', contracts: ['15', '17', '五'], title: 'npm run build:media-key 失败原子性（无半成品残留）与跨平台零新增运行时依赖核验' },
];

if (process.argv.includes('--list')) {
  for (const c of CASES_META) {
    console.log(`${c.id} [契约 ${c.contracts.join(',')}] ${c.title}`);
  }
  console.log(`TOTAL=${CASES_META.length}`);
  process.exit(0);
}

const ownRunDir = !process.env.R305_RUN_DIR;
const RUN_DIR = process.env.R305_RUN_DIR || fs.mkdtempSync(path.join('/private/var/tmp', 'cgui-r305-api-'));
fs.mkdirSync(RUN_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usedPorts = new Set();
const livePids = new Set();

process.on('exit', () => {
  for (const pid of livePids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
  if (ownRunDir) {
    try { fs.rmSync(RUN_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

// ── 隔离工具：端口分配、fakebin、sandbox-exec ──
function listenerPids(port) {
  const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return String(r.stdout || '').split('\n').map((s) => Number(s.trim())).filter(Boolean);
}

function pickFreePort(start = 6740) {
  for (let p = start; p <= 6999; p += 1) {
    if (PROTECTED_PORTS.has(p) || usedPorts.has(p)) continue;
    if (listenerPids(p).length === 0) {
      usedPorts.add(p);
      return p;
    }
  }
  throw new Error('6700-6999 范围内无空闲端口');
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function setupFakeBin(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const nodeBin = shQuote(process.execPath);

  const mkWrapper = (name, scriptFile) => {
    const out = path.join(dir, name);
    fs.writeFileSync(
      out,
      `#!/bin/sh\nunset NODE_OPTIONS\nexec ${nodeBin} ${shQuote(path.join(__dirname, scriptFile))} "$@"\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(out, 0o755);
    return out;
  };

  return {
    dir,
    osascript: mkWrapper('osascript', 'fake-osascript.mjs'),
    open: mkWrapper('open', 'fake-open.mjs'),
    mediaKey: mkWrapper('darwin-media-key', 'fake-media-key.mjs'),
  };
}

function buildSandboxProfile({ denyExternalNet = true }) {
  const name = denyExternalNet ? 'r305-strict-net.sb' : 'r305-ports-only.sb';
  const sbPath = path.join(RUN_DIR, name);
  const lines = [
    '(version 1)',
    '(allow default)',
  ];
  if (denyExternalNet) {
    lines.push('(deny network-outbound (remote ip "*:*"))');
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
  }
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  // 内核级物理防穿透：禁止隔离后端直接执行宿主机真实 osascript / open / 真实 helper
  lines.push('(deny process-exec (literal "/usr/bin/osascript"))');
  lines.push('(deny process-exec (literal "/usr/bin/open"))');
  lines.push(`(deny process-exec (literal ${JSON.stringify(REAL_HELPER_ABS)}))`);
  fs.writeFileSync(sbPath, `${lines.join('\n')}\n`);
  const probe = spawnSync('sandbox-exec', ['-f', sbPath, '/usr/bin/true'], { stdio: 'ignore' });
  if (probe.status !== 0) {
    throw new Error(`sandbox-exec 防穿透配置无法启用，中止测试以防穿透宿主机播放器: ${sbPath}`);
  }
  return sbPath;
}

const FAKEBIN = setupFakeBin(path.join(RUN_DIR, 'fakebin'));
const SB_STRICT = buildSandboxProfile({ denyExternalNet: true });

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)/.test(k) || /_proxy$/i.test(k)) delete env[k];
  }
  for (const k of ['CGUI_TAURI', 'HOST', 'PORT', 'TUNNEL_HOSTNAME', 'CGUI_MEDIA_KEY_HELPER_PATH']) delete env[k];
  return { ...env, ...extra };
}

function httpReq(port, method, reqPath, { headers = {}, body, rawBody, timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const h = { Connection: 'close', ...headers };
    let payload = null;
    if (rawBody !== undefined) {
      payload = Buffer.from(rawBody, 'utf8');
      if (!h['Content-Type'] && !h['content-type']) h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      if (!h['Content-Type'] && !h['content-type']) h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, ms: Date.now() - t0, error: null });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP 超时 ${timeoutMs}ms`)));
    req.on('error', (e) => resolve({ status: null, headers: {}, text: '', json: null, ms: Date.now() - t0, error: String(e?.message || e) }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHealthy(port, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await httpReq(port, 'GET', '/api/health', { timeoutMs: 2000 });
    if (r.status === 200) return true;
    await sleep(120);
  }
  return false;
}

async function startServer({
  label,
  helperPath = FAKEBIN.mediaKey,
  networkConfig = null,
  initialState = null,
}) {
  const port = pickFreePort(6740);
  const instDir = path.join(RUN_DIR, `inst-${label}-${port}`);
  const home = path.join(instDir, 'home');
  const tmpDir = path.join(instDir, 'tmp');
  const stateFile = path.join(instDir, 'sim-state.json');
  const auditFile = path.join(instDir, 'sim-audit.jsonl');
  const logPath = path.join(instDir, 'server.log');

  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  if (networkConfig) {
    fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify(networkConfig, null, 2));
  }
  const baseState = initialState || {
    systemEventsDenied: false,
    accessibilityDenied: false,
    accessibilityErrorCode: -1719,
    hasPostEventAccess: true,
    postEventFailCode: 0,
    selfTestFail: false,
    installedApps: [
      'NeteaseMusic', 'com.netease.163music',
      'QQMusic', 'com.tencent.QQMusicMac',
      'Spotify', 'com.spotify.client',
      'Music', 'com.apple.Music',
    ],
    apps: [],
  };
  fs.writeFileSync(stateFile, JSON.stringify(baseState, null, 2));
  fs.writeFileSync(auditFile, '');

  const logFd = fs.openSync(logPath, 'a');
  const env = cleanEnv({
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    TMPDIR: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    NODE_OPTIONS: `--import=${CUPRE_URL}`,
    PATH: `${FAKEBIN.dir}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    CGUI_MEDIA_KEY_HELPER_PATH: helperPath,
    R305_STATE_FILE: stateFile,
    R305_AUDIT_FILE: auditFile,
  });

  const child = spawn('sandbox-exec', ['-f', SB_STRICT, process.execPath, SERVER_ENTRY], {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  livePids.add(child.pid);
  child.on('exit', () => livePids.delete(child.pid));

  const ok = await waitHealthy(port, 20_000);
  if (!ok) {
    await stopServer({ child, pid: child.pid });
    const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-1000) : '';
    throw new Error(`隔离后端(${label}, port=${port})启动失败:\n${tail}`);
  }

  return {
    child,
    pid: child.pid,
    port,
    home,
    tmpDir,
    stateFile,
    auditFile,
    logPath,
    setState(next) {
      const merged = {
        systemEventsDenied: false,
        accessibilityDenied: false,
        accessibilityErrorCode: -1719,
        hasPostEventAccess: true,
        postEventFailCode: 0,
        selfTestFail: false,
        installedApps: [
          'NeteaseMusic', 'com.netease.163music',
          'QQMusic', 'com.tencent.QQMusicMac',
          'Spotify', 'com.spotify.client',
          'Music', 'com.apple.Music',
        ],
        apps: [],
        ...next,
      };
      const tmp = `${stateFile}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
      fs.renameSync(tmp, stateFile);
    },
    getState() {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    },
    clearAudit() {
      fs.writeFileSync(auditFile, '');
    },
    readAudit() {
      if (!fs.existsSync(auditFile)) return [];
      const raw = fs.readFileSync(auditFile, 'utf8').trim();
      if (!raw) return [];
      return raw.split('\n').map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    },
  };
}

async function stopServer(inst) {
  if (!inst || !inst.child) return;
  if (inst.child.exitCode === null && inst.child.signalCode === null) {
    try { inst.child.kill('SIGTERM'); } catch { /* 忽略 */ }
    const exited = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 3000);
      inst.child.once('exit', () => { clearTimeout(t); resolve(true); });
    });
    if (!exited) {
      try { inst.child.kill('SIGKILL'); } catch { /* 忽略 */ }
      await sleep(200);
    }
  }
  livePids.delete(inst.pid);
}

// ── 虚拟播放器模板工厂 ──
function makeNativeApp(id, opts = {}) {
  const defs = {
    music: { name: 'Music', displayedName: '音乐', bundleId: 'com.apple.Music', pid: 41001, defaultDur: 269 },
    spotify: { name: 'Spotify', displayedName: 'Spotify', bundleId: 'com.spotify.client', pid: 41002, defaultDur: 269000 },
  };
  const d = defs[id];
  const state = opts.playerState || 'playing';
  const track = opts.track !== undefined
    ? opts.track
    : (state === 'stopped' ? null : { name: '晴天', artist: '周杰伦', album: '叶惠美', duration: d.defaultDur });
  return {
    name: d.name,
    displayedName: d.displayedName,
    bundleId: d.bundleId,
    pid: d.pid,
    kind: 'native',
    running: opts.running !== false,
    frontmost: false,
    visible: Boolean(opts.visible),
    playerState: state,
    playerPosition: opts.playerPosition ?? (state === 'stopped' ? 0 : 42),
    automationDenied: Boolean(opts.automationDenied),
    track,
    windows: opts.windows || [],
    menuBar: [],
    exitOnAction: Boolean(opts.exitOnAction),
  };
}

function makeThirdPartyApp(id, opts = {}) {
  const defs = {
    netease: { name: 'NeteaseMusic', displayedName: '网易云音乐', bundleId: 'com.netease.163music', pid: 42001 },
    qqmusic: { name: 'QQMusic', displayedName: 'QQ音乐', bundleId: 'com.tencent.QQMusicMac', pid: 42002 },
    kugou: { name: 'KugouMusic', displayedName: '酷狗音乐', bundleId: 'com.kugou.mac', pid: 42003 },
    kuwo: { name: 'KuwoMusic', displayedName: '酷我音乐', bundleId: 'cn.kuwo.KuwoMusic', pid: 42004 },
    soda: { name: 'SodaMusic', displayedName: '汽水音乐', bundleId: 'com.soda.music', pid: 42005 },
  };
  const d = defs[id];
  const playing = Boolean(opts.playing);
  const lang = opts.menuLang || 'zh';
  const menuName = opts.menuName || (lang === 'en' ? 'Controls' : '控制');
  let menuBar;
  if (opts.noMenuBar) {
    menuBar = [];
  } else if (opts.menuItems) {
    menuBar = [{ name: menuName, items: opts.menuItems }];
  } else if (lang === 'en') {
    menuBar = [{
      name: menuName,
      items: [
        { name: playing ? 'Pause' : 'Play', enabled: true },
        { name: 'Previous', enabled: true },
        { name: 'Next', enabled: true },
      ],
    }];
  } else {
    menuBar = [{
      name: menuName,
      items: [
        { name: playing ? '暂停' : '播放', enabled: true },
        { name: '上一首', enabled: true },
        { name: '下一首', enabled: true },
      ],
    }];
  }
  const windows = opts.windowTitle ? [{ name: opts.windowTitle, layer: 0, onScreen: true }] : (opts.windows || []);
  return {
    name: d.name,
    displayedName: d.displayedName,
    bundleId: d.bundleId,
    pid: d.pid,
    kind: 'thirdParty',
    running: opts.running !== false,
    frontmost: false,
    visible: windows.length > 0,
    playerState: playing ? 'playing' : 'paused',
    windows,
    menuBar,
    menuBarDenied: Boolean(opts.menuBarDenied),
    exitOnAction: Boolean(opts.exitOnAction),
  };
}

// ── 通用断言辅助 ──
function assertNoCacheHeaders(r, ctx) {
  const cc = String(r.headers['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${ctx} 须含 Cache-Control: no-store，实际: ${r.headers['cache-control']}`);
  assert.ok(cc.includes('no-cache'), `${ctx} 须含 Cache-Control: no-cache，实际: ${r.headers['cache-control']}`);
  assert.ok(cc.includes('must-revalidate'), `${ctx} 须含 Cache-Control: must-revalidate，实际: ${r.headers['cache-control']}`);
  assert.equal(String(r.headers.pragma || '').toLowerCase(), 'no-cache', `${ctx} 须含 Pragma: no-cache`);
}

function assertStatusShape(json, ctx) {
  assert.ok(json && typeof json === 'object', `${ctx} 须返回 JSON 对象`);
  assert.equal(json.ok, true, `${ctx} ok 须为 true`);
  assert.equal(typeof json.available, 'boolean', `${ctx} available 须为 boolean`);
  assert.equal(typeof json.playing, 'boolean', `${ctx} playing 须为 boolean`);
  for (const f of ['title', 'artist', 'album']) {
    assert.equal(typeof json[f], 'string', `${ctx} ${f} 须为 string`);
    assert.ok(json[f].length <= 300, `${ctx} ${f} 长度不得超过 300`);
    assert.ok(!/[\r\n]/.test(json[f]), `${ctx} ${f} 不得含换行`);
  }
  assert.equal(typeof json.hasTimeline, 'boolean', `${ctx} hasTimeline 须为 boolean`);
  assert.ok(Number.isInteger(json.positionMs) && json.positionMs >= 0, `${ctx} positionMs 须为非负整数`);
  assert.ok(Number.isInteger(json.durationMs) && json.durationMs >= 0, `${ctx} durationMs 须为非负整数`);
  if (!json.hasTimeline) {
    assert.equal(json.positionMs, 0, `${ctx} hasTimeline=false 时 positionMs 须为 0`);
    assert.equal(json.durationMs, 0, `${ctx} hasTimeline=false 时 durationMs 须为 0`);
  } else if (json.durationMs > 0) {
    assert.ok(json.positionMs <= json.durationMs, `${ctx} positionMs(${json.positionMs}) 须 <= durationMs(${json.durationMs})`);
  }
  assert.ok(ALLOWED_APP_IDS.has(json.appId), `${ctx} appId 非法: ${json.appId}`);
  assert.equal(typeof json.appName, 'string', `${ctx} appName 须为 string`);
  assert.equal(typeof json.canControl, 'boolean', `${ctx} canControl 须为 boolean`);
  assert.equal(json.platform, 'darwin', `${ctx} platform 须为 darwin`);
  assert.ok(typeof json.updatedAt === 'number' && json.updatedAt > 0, `${ctx} updatedAt 须为正时间戳`);
}

function assertControlSuccess(r, action, ctx) {
  assert.equal(r.status, 200, `${ctx} 期望 200，实际 ${r.status} ${r.text}`);
  assertNoCacheHeaders(r, ctx);
  assert.deepEqual(r.json, { ok: true, action, executed: true }, `${ctx} 控制成功返回结构不符: ${r.text}`);
}

function assertControlUnavailable(r, action, ctx) {
  assert.equal(r.status, 200, `${ctx} 期望 200 MEDIA_UNAVAILABLE，实际 ${r.status} ${r.text}`);
  assertNoCacheHeaders(r, ctx);
  assert.equal(r.json?.ok, false, `${ctx} ok 须为 false`);
  assert.equal(r.json?.code, 'MEDIA_UNAVAILABLE', `${ctx} code 须为 MEDIA_UNAVAILABLE`);
  assert.equal(r.json?.action, action, `${ctx} action 须为 ${action}`);
  assert.equal(r.json?.executed, false, `${ctx} executed 须为 false`);
  assert.equal(r.json?.error, EXPECTED_UNAVAILABLE_ERR, `${ctx} error 须精确为「${EXPECTED_UNAVAILABLE_ERR}」`);
}

async function freshStatus(inst, ctx = 'status') {
  await sleep(230);
  const r = await httpReq(inst.port, 'GET', '/api/media/status?refresh=1');
  assert.equal(r.status, 200, `${ctx} GET /api/media/status?refresh=1 期望 200，实际 ${r.status} ${r.text}`);
  assertNoCacheHeaders(r, ctx);
  assertStatusShape(r.json, ctx);
  return r;
}

async function sendControl(inst, action, { waitThrottle = true } = {}) {
  if (waitThrottle) await sleep(230);
  return httpReq(inst.port, 'POST', '/api/media/control', { body: { action } });
}

function snapshotDirTree(rootDir) {
  const out = new Map();
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full);
      const st = fs.lstatSync(full);
      if (ent.isDirectory()) {
        out.set(`${rel}/`, 'dir');
        walk(full);
      } else {
        out.set(rel, `${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    }
  }
  walk(rootDir);
  return out;
}

function assertNoDirMutation(before, after, ctx) {
  const added = [];
  const removed = [];
  const modified = [];
  for (const [k, v] of after.entries()) {
    if (!before.has(k)) added.push(k);
    else if (before.get(k) !== v) modified.push(k);
  }
  for (const k of before.keys()) {
    if (!after.has(k)) removed.push(k);
  }
  assert.deepEqual({ added, removed, modified }, { added: [], removed: [], modified: [] },
    `${ctx} 运行态不得向磁盘写入、修改或删除任何文件`);
}

function countAudit(audit, pred) {
  return audit.filter(pred).length;
}

// ── 用例执行器 ──
const results = [];
async function runCase(id, title, fn) {
  try {
    const note = await fn();
    results.push({ id, title, status: 'PASS', note: note || '' });
    console.log(`PASS ${id}: ${title}${note ? ` (${note})` : ''}`);
  } catch (err) {
    if (err && err.r305Skip) {
      results.push({ id, title, status: 'SKIP', note: err.message });
      console.log(`SKIP ${id}: ${title} -> ${err.message}`);
      return;
    }
    const msg = err && err.message ? err.message : String(err);
    results.push({ id, title, status: 'FAIL', error: msg });
    console.error(`FAIL ${id}: ${title}\n  -> ${msg}`);
  }
}

async function main() {
  const instMain = await startServer({ label: 'main', helperPath: FAKEBIN.mediaKey });
  const extraServers = [];
  const spawnExtra = async (opts) => {
    const s = await startServer(opts);
    extraServers.push(s);
    return s;
  };

  try {
    // ── T01: 契约 1, 16, 五 ──
    await runCase('T01', CASES_META[0].title, async () => {
      instMain.setState({ apps: [makeThirdPartyApp('netease', { playing: true })] });

      // 偏好开关与歌词短路保持原契约
      const p0 = await httpReq(instMain.port, 'GET', '/api/prefs/media-lyrics');
      assert.equal(p0.status, 200);
      assertNoCacheHeaders(p0, 'T01 prefs GET');
      assert.deepEqual(p0.json, { enabled: true });

      const pOff = await httpReq(instMain.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: false } });
      assert.equal(pOff.status, 200);
      assertNoCacheHeaders(pOff, 'T01 prefs PUT false');
      assert.deepEqual(pOff.json, { ok: true, enabled: false });

      const lyrOff = await httpReq(instMain.port, 'GET', `/api/media/lyrics?title=${encodeURIComponent('晴天')}`);
      assert.equal(lyrOff.status, 200);
      assertNoCacheHeaders(lyrOff, 'T01 lyrics disabled');
      assert.deepEqual(lyrOff.json, {
        ok: true, disabled: true, cached: false, synced: false, instrumental: false,
        lines: [], plainLyrics: null, source: null,
      });

      // 非法 control action 400 且不消耗节流；50ms 连发 429
      const badAct = await httpReq(instMain.port, 'POST', '/api/media/control', { body: { action: 'stop' } });
      assert.equal(badAct.status, 400);
      assertNoCacheHeaders(badAct, 'T01 bad action');
      assert.equal(badAct.json?.code, 'INVALID_ACTION');

      await sleep(230);
      const [c1, c2] = await Promise.all([
        httpReq(instMain.port, 'POST', '/api/media/control', { body: { action: 'next' } }),
        sleep(15).then(() => httpReq(instMain.port, 'POST', '/api/media/control', { body: { action: 'next' } })),
      ]);
      assertControlSuccess(c1, 'next', 'T01 first control');
      assert.equal(c2.status, 429, `50ms 连发期望 429，实际 ${c2.status}`);
      assertNoCacheHeaders(c2, 'T01 control 429');
      assert.equal(c2.json?.code, 'RATE_LIMITED');

      // POST /api/media/open 经 PATH fake-open（已安装 ok / 未安装 APP_NOT_FOUND / 非法 400 / 100ms 连发 429）
      const badOpen = await httpReq(instMain.port, 'POST', '/api/media/open', { body: { app: 'calc' } });
      assert.equal(badOpen.status, 400);
      assert.equal(badOpen.json?.code, 'INVALID_APP');

      instMain.clearAudit();
      const [o1, o2] = await Promise.all([
        httpReq(instMain.port, 'POST', '/api/media/open', { body: { app: 'netease' } }),
        sleep(20).then(() => httpReq(instMain.port, 'POST', '/api/media/open', { body: { app: 'netease' } })),
      ]);
      assert.equal(o1.status, 200, `open netease 期望 200，实际 ${o1.status} ${o1.text}`);
      assertNoCacheHeaders(o1, 'T01 open netease');
      assert.deepEqual(o1.json, { ok: true, app: 'netease', opened: true });
      assert.equal(o2.status, 429, `open 100ms 连发期望 429，实际 ${o2.status}`);
      assert.equal(o2.json?.code, 'RATE_LIMITED');
      assert.ok(countAudit(instMain.readAudit(), (e) => e.type === 'open_call' && e.found) >= 1, 'open 须经 PATH 替身拦截');

      await sleep(1100);
      const oMiss = await httpReq(instMain.port, 'POST', '/api/media/open', { body: { app: 'kuwo' } });
      assert.equal(oMiss.status, 200);
      assert.equal(oMiss.json?.ok, false);
      assert.equal(oMiss.json?.code, 'APP_NOT_FOUND');
      assert.equal(oMiss.json?.opened, false);

      // 契约 16：运行态 status/control 零写盘、零删盘且在内核禁用外网出站下全 200
      await freshStatus(instMain, 'T01 warmup');
      const snapHomeBefore = snapshotDirTree(instMain.home);
      const snapTmpBefore = snapshotDirTree(instMain.tmpDir);

      for (let i = 0; i < 2; i += 1) {
        await freshStatus(instMain, `T01 disk-check status #${i}`);
        const rc = await sendControl(instMain, i === 0 ? 'pause' : 'play');
        assertControlSuccess(rc, i === 0 ? 'pause' : 'play', `T01 disk-check ctrl #${i}`);
      }

      assertNoDirMutation(snapHomeBefore, snapshotDirTree(instMain.home), 'T01 HOME');
      assertNoDirMutation(snapTmpBefore, snapshotDirTree(instMain.tmpDir), 'T01 TMPDIR');
      // 断言无非 JXA 调用、无 shell 逃逸
      const audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'non_jxa_invocation'), 0, '不得调用非 JavaScript 模式的 osascript');
      assert.equal(countAudit(audit, (e) => e.type === 'shell_escape_attempt'), 0, 'JXA 不得执行 doShellScript');
    });

    // ── T02: 契约 1 ──
    await runCase('T02', CASES_META[1].title, async () => {
      const pw = 'r305-auth-pass-2026';
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
      const tunnelHost = 'r305.example.test';
      const portProbe = pickFreePort(6800);
      usedPorts.delete(portProbe);

      const instAuth = await spawnExtra({
        label: 'auth',
        helperPath: FAKEBIN.mediaKey,
        networkConfig: { host: '127.0.0.1', port: portProbe, tunnelHostname: tunnelHost, passwordHash: { salt, hash } },
        initialState: { apps: [makeThirdPartyApp('netease', { playing: true })] },
      });

      const remoteHeaders = { Host: tunnelHost, 'CF-Ray': 'r305-001', 'CF-Connecting-IP': '203.0.113.9' };
      const endpoints = [
        ['GET', '/api/media/status', undefined],
        ['POST', '/api/media/control', { action: 'toggle' }],
        ['POST', '/api/media/open', { app: 'netease' }],
        ['GET', '/api/media/lyrics?title=test', undefined],
        ['GET', '/api/prefs/media-lyrics', undefined],
        ['PUT', '/api/prefs/media-lyrics', { enabled: true }],
      ];

      for (const [method, ep, body] of endpoints) {
        const r401 = await httpReq(instAuth.port, method, ep, { headers: remoteHeaders, body });
        assert.equal(r401.status, 401, `远程未登录 ${method} ${ep} 期望 401，实际 ${r401.status}`);
        assert.equal(r401.json?.error, 'unauthorized');

        const rOrigin = await httpReq(instAuth.port, method, ep, { headers: { Origin: 'https://evil.test' }, body });
        assert.equal(rOrigin.status, 403, `跨站 Origin ${method} ${ep} 期望 403，实际 ${rOrigin.status}`);

        const rSfs = await httpReq(instAuth.port, method, ep, { headers: { 'Sec-Fetch-Site': 'cross-site' }, body });
        assert.equal(rSfs.status, 403, `跨站 Sec-Fetch-Site ${method} ${ep} 期望 403，实际 ${rSfs.status}`);
      }

      const login = await httpReq(instAuth.port, 'POST', '/api/login', { headers: remoteHeaders, body: { password: pw } });
      assert.equal(login.status, 200, `远程登录失败: ${login.status} ${login.text}`);
      const tokenLine = (login.headers['set-cookie'] || []).find((c) => c.startsWith('cgui_token=')) || '';
      const token = (tokenLine.match(/cgui_token=([^;]+)/) || [])[1];
      assert.ok(token, '登录须签发 cgui_token');

      const st = await httpReq(instAuth.port, 'GET', '/api/media/status?refresh=1', {
        headers: { ...remoteHeaders, Cookie: `cgui_token=${token}` },
      });
      assert.equal(st.status, 200);
      assertStatusShape(st.json, 'T02 authed status');
      assert.equal(st.json.appId, 'netease');
      assert.equal(st.json.playing, true);
      await stopServer(instAuth);
    });

    // ── T03: 契约 4, 7 ──
    await runCase('T03', CASES_META[2].title, async () => {
      // 1) 网易云后台无可见窗口 + 中文「控制」菜单（在播）
      instMain.setState({ apps: [makeThirdPartyApp('netease', { playing: true, menuLang: 'zh', menuName: '控制' })] });
      const s1 = await freshStatus(instMain, 'T03 netease bg playing');
      assert.equal(s1.json.available, true);
      assert.equal(s1.json.appId, 'netease');
      assert.equal(s1.json.playing, true, '后台网易云菜单含「暂停」应识别为 playing: true');
      assert.equal(s1.json.title, '', '后台无可见窗口时 title 须诚实降级为空字符串');
      assert.equal(s1.json.artist, '', '后台无可见窗口时 artist 须诚实降级为空字符串');
      assert.equal(s1.json.hasTimeline, false);
      assert.equal(s1.json.positionMs, 0);
      assert.equal(s1.json.durationMs, 0);
      assert.equal(s1.json.canControl, true);

      // 2) 网易云后台无可见窗口 + 中文「控制」菜单（已暂停）
      instMain.setState({ apps: [makeThirdPartyApp('netease', { playing: false, menuLang: 'zh', menuName: '控制' })] });
      const s2 = await freshStatus(instMain, 'T03 netease bg paused');
      assert.equal(s2.json.appId, 'netease');
      assert.equal(s2.json.playing, false, '后台网易云菜单含「播放」应识别为 playing: false');
      assert.equal(s2.json.title, '');
      assert.equal(s2.json.artist, '');
      assert.equal(s2.json.canControl, true);

      // 3) QQ 音乐后台无可见窗口 + 英文「Controls」菜单（在播 / 已暂停）
      instMain.setState({ apps: [makeThirdPartyApp('qqmusic', { playing: true, menuLang: 'en', menuName: 'Controls' })] });
      const s3 = await freshStatus(instMain, 'T03 qqmusic en playing');
      assert.equal(s3.json.appId, 'qqmusic');
      assert.equal(s3.json.playing, true, '英文 Controls 菜单含 Pause 应识别为 playing: true');
      assert.equal(s3.json.title, '');
      assert.equal(s3.json.canControl, true);

      instMain.setState({ apps: [makeThirdPartyApp('qqmusic', { playing: false, menuLang: 'en', menuName: 'Playback' })] });
      const s4 = await freshStatus(instMain, 'T03 qqmusic en playback paused');
      assert.equal(s4.json.appId, 'qqmusic');
      assert.equal(s4.json.playing, false, '英文 Playback 菜单含 Play 应识别为 playing: false');
      assert.equal(s4.json.canControl, true);

      // 4) 当前桌面空间可见窗口携带歌名标题：正常解析 title/artist 且 hasTimeline: false
      instMain.setState({
        apps: [makeThirdPartyApp('netease', { playing: true, windowTitle: '晴天 - 周杰伦' })],
      });
      const s5 = await freshStatus(instMain, 'T03 netease visible window');
      assert.equal(s5.json.appId, 'netease');
      assert.equal(s5.json.playing, true);
      assert.equal(s5.json.title, '晴天');
      assert.equal(s5.json.artist, '周杰伦');
      assert.equal(s5.json.hasTimeline, false);
      assert.equal(s5.json.positionMs, 0);
      assert.equal(s5.json.durationMs, 0);
      assert.equal(s5.json.canControl, true);
    });

    // ── T04: 契约 5, 9 ──
    await runCase('T04', CASES_META[3].title, async () => {
      // 子态 A: Apple Music 已暂停保留曲目 + 网易云后台在播 -> 必须选网易云，不得被 Music 截胡
      instMain.setState({
        apps: [
          makeNativeApp('music', { playerState: 'paused', track: { name: '七里香', artist: '周杰伦', album: '七里香', duration: 299 } }),
          makeThirdPartyApp('netease', { playing: true }),
        ],
      });
      instMain.clearAudit();
      const sA = await freshStatus(instMain, 'T04 paused Music vs playing netease');
      assert.equal(sA.json.appId, 'netease', '已暂停的 Apple Music 不得截胡在播的网易云');
      assert.equal(sA.json.playing, true);

      const cA = await sendControl(instMain, 'next');
      assertControlSuccess(cA, 'next', 'T04 ctrl netease next');
      const auditA = instMain.readAudit();
      assert.equal(countAudit(auditA, (e) => e.type === 'menu_click' && e.app === 'NeteaseMusic' && e.item === '下一首'), 1);
      assert.equal(countAudit(auditA, (e) => e.type === 'native_control'), 0, '不得误控未在播的原生播放器');
      assert.equal(countAudit(auditA, (e) => e.type === 'media_key'), 0, '标准菜单可用时不得发硬件媒体键');

      // 子态 B: Apple Music 已停止 + 网易云运行中未播放 -> 仍必须选网易云并控制网易云
      instMain.setState({
        apps: [
          makeNativeApp('music', { playerState: 'stopped', track: null }),
          makeThirdPartyApp('netease', { playing: false }),
        ],
      });
      instMain.clearAudit();
      const sB = await freshStatus(instMain, 'T04 stopped Music vs paused netease');
      assert.equal(sB.json.appId, 'netease', '已停止的 Apple Music 不得截胡运行中第三方播放器');
      assert.equal(sB.json.playing, false);

      const cB = await sendControl(instMain, 'play');
      assertControlSuccess(cB, 'play', 'T04 ctrl netease play');
      const auditB = instMain.readAudit();
      assert.equal(countAudit(auditB, (e) => e.type === 'menu_click' && e.app === 'NeteaseMusic' && e.item === '播放'), 1);
      assert.equal(countAudit(auditB, (e) => e.type === 'native_control'), 0);

      // 子态 C（独立实例防冷却污染）: Apple Music 自动化 -1743 受限 + 网易云后台在播 -> 仍必选网易云
      const instDenied = await spawnExtra({
        label: 't04-denied',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          apps: [
            makeNativeApp('music', { playerState: 'paused', automationDenied: true }),
            makeThirdPartyApp('netease', { playing: true }),
          ],
        },
      });
      const sC = await freshStatus(instDenied, 'T04 denied Music vs playing netease');
      assert.equal(sC.json.appId, 'netease', '权限受限的原生播放器不得截胡运行中第三方播放器');
      assert.equal(sC.json.playing, true);
      const cC = await sendControl(instDenied, 'next');
      assertControlSuccess(cC, 'next', 'T04C ctrl netease');
      assert.equal(countAudit(instDenied.readAudit(), (e) => e.type === 'menu_click' && e.app === 'NeteaseMusic'), 1);
      await stopServer(instDenied);
    });

    // ── T05: 契约 6, 9 ──
    await runCase('T05', CASES_META[4].title, async () => {
      // 档位 1 > 2: 在播原生 Spotify > 在播有标题网易云
      instMain.setState({
        apps: [
          makeThirdPartyApp('netease', { playing: true, windowTitle: '晴天 - 周杰伦' }),
          makeNativeApp('spotify', { playerState: 'playing', track: { name: '夜曲', artist: '周杰伦', album: '十一月的萧邦', duration: 226000 } }),
        ],
      });
      instMain.clearAudit();
      const s1 = await freshStatus(instMain, 'T05 tier 1 vs 2');
      assert.equal(s1.json.appId, 'spotify', '档位 1(在播原生) 须胜过档位 2(在播有标题第三方)');
      assert.equal(s1.json.playing, true);
      assertControlSuccess(await sendControl(instMain, 'next'), 'next', 'T05 tier1 ctrl');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'native_control' && e.app === 'Spotify' && e.op === 'nextTrack'), 1);
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click'), 0);

      // 档位 2 > 3: 在播有标题网易云 > 在播无标题 QQ 音乐
      instMain.setState({
        apps: [
          makeThirdPartyApp('qqmusic', { playing: true }),
          makeThirdPartyApp('netease', { playing: true, windowTitle: '晴天 - 周杰伦' }),
        ],
      });
      instMain.clearAudit();
      const s2 = await freshStatus(instMain, 'T05 tier 2 vs 3');
      assert.equal(s2.json.appId, 'netease', '档位 2(在播有标题) 须胜过档位 3(在播无标题)');
      assertControlSuccess(await sendControl(instMain, 'next'), 'next', 'T05 tier2 ctrl');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click' && e.app === 'NeteaseMusic'), 1);
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click' && e.app === 'QQMusic'), 0);

      // 档位 3 > 4: 在播无标题 QQ 音乐 > 未播有标题酷狗
      instMain.setState({
        apps: [
          makeThirdPartyApp('kugou', { playing: false, windowTitle: '稻香 - 周杰伦', menuName: '播放控制' }),
          makeThirdPartyApp('qqmusic', { playing: true }),
        ],
      });
      instMain.clearAudit();
      const s3 = await freshStatus(instMain, 'T05 tier 3 vs 4');
      assert.equal(s3.json.appId, 'qqmusic', '档位 3(在播无标题) 须胜过档位 4(未播有标题)');
      assertControlSuccess(await sendControl(instMain, 'next'), 'next', 'T05 tier3 ctrl');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click' && e.app === 'QQMusic'), 1);

      // 档位 4 > 5: 未播有标题酷狗 > 未播无标题酷我
      instMain.setState({
        apps: [
          makeThirdPartyApp('kuwo', { playing: false }),
          makeThirdPartyApp('kugou', { playing: false, windowTitle: '稻香 - 周杰伦', menuName: '播放控制' }),
        ],
      });
      instMain.clearAudit();
      const s4 = await freshStatus(instMain, 'T05 tier 4 vs 5');
      assert.equal(s4.json.appId, 'kugou', '档位 4(未播有标题) 须胜过档位 5(未播无标题)');
      assertControlSuccess(await sendControl(instMain, 'play'), 'play', 'T05 tier4 ctrl');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click' && e.app === 'KugouMusic'), 1);

      // 档位 5 > 6: 未播无标题酷我 > 已暂停有曲目原生 Apple Music
      instMain.setState({
        apps: [
          makeNativeApp('music', { playerState: 'paused', track: { name: '花海', artist: '周杰伦', album: '魔杰座', duration: 264 } }),
          makeThirdPartyApp('kuwo', { playing: false }),
        ],
      });
      instMain.clearAudit();
      const s5 = await freshStatus(instMain, 'T05 tier 5 vs 6');
      assert.equal(s5.json.appId, 'kuwo', '档位 5(未播无标题第三方) 须胜过档位 6(已暂停有曲目原生)');
      assertControlSuccess(await sendControl(instMain, 'play'), 'play', 'T05 tier5 ctrl');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click' && e.app === 'KuwoMusic'), 1);
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'native_control'), 0);

      // 档位 6 > 7 > 8（在独立实例测，防 Spotify -1743 冷却污染 instMain）
      const instT5Native = await spawnExtra({
        label: 't05-native-tiers',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          apps: [
            makeNativeApp('spotify', { playerState: 'paused', automationDenied: true }),
            makeNativeApp('music', { playerState: 'paused', track: { name: '花海', artist: '周杰伦', album: '魔杰座', duration: 264 } }),
          ],
        },
      });
      const s6 = await freshStatus(instT5Native, 'T05 tier 6 vs 7');
      assert.equal(s6.json.appId, 'apple-music', '档位 6(已暂停有曲目原生) 须胜过档位 7(自动化受限原生)');
      assertControlSuccess(await sendControl(instT5Native, 'play'), 'play', 'T05 tier6 ctrl');
      assert.equal(countAudit(instT5Native.readAudit(), (e) => e.type === 'native_control' && e.app === 'Music' && e.op === 'play'), 1);

      // 档位 7 > 8: 自动化受限原生 Spotify > 已停止空闲原生 Apple Music
      instT5Native.setState({
        apps: [
          makeNativeApp('music', { playerState: 'stopped', track: null }),
          makeNativeApp('spotify', { playerState: 'paused', automationDenied: true }),
        ],
      });
      const s7 = await freshStatus(instT5Native, 'T05 tier 7 vs 8');
      assert.equal(s7.json.appId, 'spotify', '档位 7(自动化受限原生) 须胜过档位 8(已停止空闲原生)');

      // 档位 8: 仅已停止空闲原生
      instT5Native.setState({ apps: [makeNativeApp('music', { playerState: 'stopped', track: null })] });
      const s8 = await freshStatus(instT5Native, 'T05 tier 8');
      assert.equal(s8.json.appId, 'apple-music');
      assert.equal(s8.json.playing, false);
      await stopServer(instT5Native);

      // 同档位 tie-break：两个同处档位 4/5 的第三方播放器，无菜单栏排前、有标准菜单栏排后 -> 必选有菜单栏者
      instMain.setState({
        apps: [
          makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true }),
          makeThirdPartyApp('kuwo', { playing: false, windowTitle: '稻香 - 周杰伦' }),
        ],
      });
      const sTie4 = await freshStatus(instMain, 'T05 same-tier4 tie-break');
      assert.equal(sTie4.json.appId, 'kuwo', '同档位 4 内应优先选择具备可用标准控制菜单栏的播放器');

      instMain.setState({
        apps: [
          makeThirdPartyApp('soda', { playing: false, noMenuBar: true }),
          makeThirdPartyApp('kuwo', { playing: false }),
        ],
      });
      const sTie5 = await freshStatus(instMain, 'T05 same-tier5 tie-break');
      assert.equal(sTie5.json.appId, 'kuwo', '同档位 5 内应优先选择具备可用标准控制菜单栏的播放器');
    });

    // ── T06: 契约 10 ──
    await runCase('T06', CASES_META[5].title, async () => {
      instMain.setState({
        apps: [
          makeThirdPartyApp('netease', { playing: true }),
          makeThirdPartyApp('qqmusic', { playing: false, menuLang: 'en' }),
        ],
      });
      instMain.clearAudit();

      // pause -> playing 变 false
      assertControlSuccess(await sendControl(instMain, 'pause'), 'pause', 'T06 pause');
      assert.equal((await freshStatus(instMain, 'T06 after pause')).json.playing, false);

      // play -> playing 变 true
      assertControlSuccess(await sendControl(instMain, 'play'), 'play', 'T06 play');
      assert.equal((await freshStatus(instMain, 'T06 after play')).json.playing, true);

      // toggle -> false, 再 toggle -> true
      assertControlSuccess(await sendControl(instMain, 'toggle'), 'toggle', 'T06 toggle1');
      assert.equal((await freshStatus(instMain, 'T06 after toggle1')).json.playing, false);
      assertControlSuccess(await sendControl(instMain, 'toggle'), 'toggle', 'T06 toggle2');
      assert.equal((await freshStatus(instMain, 'T06 after toggle2')).json.playing, true);

      // next / prev
      assertControlSuccess(await sendControl(instMain, 'next'), 'next', 'T06 next');
      assertControlSuccess(await sendControl(instMain, 'prev'), 'prev', 'T06 prev');

      const audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'menu_click' && e.app === 'NeteaseMusic' && e.item === '下一首'), 1);
      assert.equal(countAudit(audit, (e) => e.type === 'menu_click' && e.app === 'NeteaseMusic' && e.item === '上一首'), 1);
      assert.equal(countAudit(audit, (e) => e.type === 'menu_click' && e.app === 'QQMusic'), 0, '严禁误触发其他后台播放器');
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0, '标准菜单精准控制时严禁发全局硬件媒体键');
      assert.equal(countAudit(audit, (e) => e.type === 'app_activate'), 0, '控制指令须在后台静默生效，严禁将播放器抢到前台');
    });

    // ── T07: 契约 2, 10 ──
    await runCase('T07', CASES_META[6].title, async () => {
      // 1) 在播时收 play：幂等成功且保持 playing: true，不误点暂停
      instMain.setState({ apps: [makeThirdPartyApp('netease', { playing: true })] });
      instMain.clearAudit();
      assertControlSuccess(await sendControl(instMain, 'play'), 'play', 'T07 play while playing');
      assert.equal((await freshStatus(instMain, 'T07 after play')).json.playing, true, '在播时发 play 不得误暂停');
      let audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'menu_click'), 0, '在播幂等 play 不应误点暂停菜单');
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0);

      // 2) 已暂停时收 pause：幂等成功且保持 playing: false，不误唤醒
      instMain.setState({ apps: [makeThirdPartyApp('netease', { playing: false })] });
      instMain.clearAudit();
      assertControlSuccess(await sendControl(instMain, 'pause'), 'pause', 'T07 pause while paused');
      assert.equal((await freshStatus(instMain, 'T07 after pause')).json.playing, false, '已暂停时发 pause 不得误唤醒');
      audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'menu_click'), 0, '已暂停幂等 pause 不应误点播放菜单');
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0);

      // 3) 播放列表为空停顿态（「播放」/「上一首」/「下一首」全部置灰禁用）收 pause：幂等成功，绝不跌落硬件切换键
      instMain.setState({
        apps: [makeThirdPartyApp('netease', {
          playing: false,
          menuItems: [
            { name: '播放', enabled: false },
            { name: '上一首', enabled: false },
            { name: '下一首', enabled: false },
          ],
        })],
      });
      instMain.clearAudit();
      assertControlSuccess(await sendControl(instMain, 'pause'), 'pause', 'T07 pause on empty queue');
      assert.equal((await freshStatus(instMain, 'T07 after empty-queue pause')).json.playing, false);
      audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'menu_click'), 0);
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0, '空队列停顿态收到 pause 严禁跌落硬件切换键误唤醒');
    });

    // ── T08: 契约 2, 3, 10 ──
    await runCase('T08', CASES_META[7].title, async () => {
      // 网易云在播，但「下一首」置灰禁用；即便本机 helper 有权限，发 next 必返 MEDIA_UNAVAILABLE 且禁发媒体键
      instMain.setState({
        hasPostEventAccess: true,
        apps: [makeThirdPartyApp('netease', {
          playing: true,
          menuItems: [
            { name: '暂停', enabled: true },
            { name: '上一首', enabled: true },
            { name: '下一首', enabled: false },
          ],
        })],
      });
      instMain.clearAudit();

      const rNext = await sendControl(instMain, 'next');
      assertControlUnavailable(rNext, 'next', 'T08 disabled next');
      const audit1 = instMain.readAudit();
      assert.equal(countAudit(audit1, (e) => e.type === 'media_key'), 0, '禁用菜单项严禁回退发送全局硬件媒体键');
      assert.equal(countAudit(audit1, (e) => e.type === 'menu_click_disabled'), 0, '不应强行点击置灰菜单项');

      // 同目标可用菜单项 pause 依然正常成功
      const rPause = await sendControl(instMain, 'pause');
      assertControlSuccess(rPause, 'pause', 'T08 enabled pause');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'menu_click' && e.item === '暂停'), 1);

      // 空队列停顿态「播放」置灰时发 play -> 同样返回 MEDIA_UNAVAILABLE 且禁发媒体键
      instMain.setState({
        hasPostEventAccess: true,
        apps: [makeThirdPartyApp('netease', {
          playing: false,
          menuItems: [
            { name: '播放', enabled: false },
            { name: '上一首', enabled: false },
            { name: '下一首', enabled: false },
          ],
        })],
      });
      instMain.clearAudit();
      assertControlUnavailable(await sendControl(instMain, 'play'), 'play', 'T08 disabled play');
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'media_key'), 0);
    });

    // ── T09: 契约 8 ──
    await runCase('T09', CASES_META[8].title, async () => {
      // 1) 完全无白名单播放器（仅有非白名单应用），即便 helper 有权限也严禁发媒体键
      instMain.setState({
        hasPostEventAccess: true,
        apps: [{
          name: 'Safari', displayedName: 'Safari', bundleId: 'com.apple.Safari', pid: 49001,
          kind: 'other', running: true, frontmost: true, visible: true, windows: [{ name: 'Home' }], menuBar: [],
        }],
      });
      instMain.clearAudit();
      const sEmpty = await freshStatus(instMain, 'T09 no player');
      assert.equal(sEmpty.json.available, false);
      assert.equal(sEmpty.json.appId, null);
      assert.equal(sEmpty.json.canControl, false);

      for (const act of ['toggle', 'play', 'pause', 'next', 'prev']) {
        const r = await sendControl(instMain, act);
        assertControlUnavailable(r, act, `T09 no-player ${act}`);
      }
      let audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0, '无白名单播放器时严禁发硬件媒体键');
      assert.equal(countAudit(audit, (e) => e.type === 'native_woke_up'), 0, '无白名单播放器时严禁唤醒 Apple Music');

      // 2) 活跃候选瞬退（缓存窗口内网易云退出，仅余原本已停止空闲 Apple Music）-> 禁发媒体键、不唤醒 Music
      instMain.setState({
        hasPostEventAccess: true,
        apps: [
          makeThirdPartyApp('netease', { playing: true }),
          makeNativeApp('music', { playerState: 'stopped', track: null }),
        ],
      });
      const sBefore = await freshStatus(instMain, 'T09 pre-transient');
      assert.equal(sBefore.json.appId, 'netease');
      instMain.clearAudit();

      // 网易云瞬间退出，仅剩原空闲 stopped Apple Music
      instMain.setState({
        hasPostEventAccess: true,
        apps: [makeNativeApp('music', { playerState: 'stopped', track: null })],
      });
      // 在控制瞬间不刷新缓存直接发 toggle
      const rTrans1 = await sendControl(instMain, 'toggle', { waitThrottle: false });
      assertControlUnavailable(rTrans1, 'toggle', 'T09 transient exit toggle');
      audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0, '活跃候选瞬退且仅余空闲原生时严禁发媒体键');
      assert.equal(countAudit(audit, (e) => e.type === 'native_control'), 0, '活跃候选瞬退时严禁控制/唤醒空闲原生');
      assert.equal(instMain.getState().apps[0].playerState, 'stopped');

      // 3) 控制点击菜单瞬间退出（exitOnAction: true）-> 同样返回 MEDIA_UNAVAILABLE 且禁发媒体键
      instMain.setState({
        hasPostEventAccess: true,
        apps: [
          makeThirdPartyApp('netease', { playing: true, exitOnAction: true }),
          makeNativeApp('music', { playerState: 'stopped', track: null }),
        ],
      });
      await freshStatus(instMain, 'T09 pre-exitOnAction');
      instMain.clearAudit();
      const rTrans2 = await sendControl(instMain, 'next');
      assertControlUnavailable(rTrans2, 'next', 'T09 exitOnAction next');
      audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0, '点击瞬间退出时严禁回退发全局媒体键');
      assert.equal(countAudit(audit, (e) => e.type === 'native_control'), 0);
    });

    // ── T10: 契约 3, 9 ──
    await runCase('T10', CASES_META[9].title, async () => {
      // 无 helper 隔离实例：首位汽水音乐（有标题、档位 4、无菜单栏）+ 次位酷我音乐（无标题、档位 5、有完整菜单栏）
      const instNoHelper = await spawnExtra({
        label: 't10-nohelper',
        helperPath: '',
        initialState: {
          apps: [
            makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true }),
            makeThirdPartyApp('kuwo', { playing: false }),
          ],
        },
      });

      const s1 = await freshStatus(instNoHelper, 'T10 locked top without channel');
      assert.equal(s1.json.appId, 'soda', '首位应锁定档位更高的汽水音乐');
      assert.equal(s1.json.canControl, false, '首位无菜单栏且无 helper 时 canControl 必须为 false');

      instNoHelper.clearAudit();
      assertControlUnavailable(await sendControl(instNoHelper, 'toggle'), 'toggle', 'T10 toggle blocked');
      assertControlUnavailable(await sendControl(instNoHelper, 'next'), 'next', 'T10 next blocked');
      assert.equal(
        countAudit(instNoHelper.readAudit(), (e) => e.type === 'menu_click' && e.app === 'KuwoMusic'),
        0,
        '首位存活但无通道时，严禁越界操作次位酷我音乐的菜单',
      );

      // 首位确认退出后，才顺延至存活的次位酷我音乐
      instNoHelper.setState({ apps: [makeThirdPartyApp('kuwo', { playing: false })] });
      instNoHelper.clearAudit();
      assertControlSuccess(await sendControl(instNoHelper, 'play'), 'play', 'T10 fallthrough after exit');
      assert.equal(
        countAudit(instNoHelper.readAudit(), (e) => e.type === 'menu_click' && e.app === 'KuwoMusic' && e.item === '播放'),
        1,
        '首位确认退出后应顺延控制次位酷我音乐',
      );
      await stopServer(instNoHelper);
    });

    // ── T11: 契约 2, 3, 11, 五 ──
    await runCase('T11', CASES_META[10].title, async () => {
      // 无标准控制菜单栏第三方播放器 + 有权 helper -> 后台硬件媒体键通道生效不抢焦
      instMain.setState({
        hasPostEventAccess: true,
        postEventFailCode: 0,
        apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '七里香 - 周杰伦', noMenuBar: true })],
      });
      const s1 = await freshStatus(instMain, 'T11 soda with helper');
      assert.equal(s1.json.appId, 'soda');
      assert.equal(s1.json.canControl, true, '具备后台媒体键权限时无菜单栏播放器 canControl 应为 true');

      instMain.clearAudit();
      assertControlSuccess(await sendControl(instMain, 'toggle'), 'toggle', 'T11 toggle');
      assertControlSuccess(await sendControl(instMain, 'play'), 'play', 'T11 play');
      assertControlSuccess(await sendControl(instMain, 'next'), 'next', 'T11 next');
      assertControlSuccess(await sendControl(instMain, 'prev'), 'prev', 'T11 prev');

      const keys = instMain.readAudit().filter((e) => e.type === 'media_key' && e.ok).map((e) => e.key);
      assert.deepEqual(keys, ['play', 'play', 'next', 'prev'], `helper 应收到精确媒体键序列，实际: ${JSON.stringify(keys)}`);
      assert.equal(countAudit(instMain.readAudit(), (e) => e.type === 'app_activate'), 0, '回退硬件媒体键严禁抢占前台焦点');

      // helper 事件构造/类型/标志校验失败（退出码 1–4）-> 必须诚实返 MEDIA_UNAVAILABLE，严禁伪造成功
      for (const failCode of [2, 3, 4]) {
        instMain.setState({
          hasPostEventAccess: true,
          postEventFailCode: failCode,
          apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '七里香 - 周杰伦', noMenuBar: true })],
        });
        const rFail = await sendControl(instMain, 'next');
        assertControlUnavailable(rFail, 'next', `T11 event verify fail exit=${failCode}`);
      }
      instMain.setState({ hasPostEventAccess: true, postEventFailCode: 0, apps: [] });
    });

    // ── T12: 契约 2, 3, 11, 五 ──
    await runCase('T12', CASES_META[11].title, async () => {
      // A) helper 缺失（CGUI_MEDIA_KEY_HELPER_PATH=""）: 需回退者诚实降级，不影响原生与标准菜单栏播放器
      const instMissing = await spawnExtra({
        label: 't12-missing-helper',
        helperPath: '',
        initialState: {
          apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
        },
      });
      const sMiss = await freshStatus(instMissing, 'T12 missing helper soda');
      assert.equal(sMiss.json.appId, 'soda');
      assert.equal(sMiss.json.canControl, false, '缺少预编译 helper 时无菜单栏播放器 canControl 须为 false');
      assertControlUnavailable(await sendControl(instMissing, 'next'), 'next', 'T12 missing helper soda next');

      // 同实例切换为有菜单栏网易云：独立可用不受影响
      instMissing.setState({ apps: [makeThirdPartyApp('netease', { playing: true })] });
      const sNet = await freshStatus(instMissing, 'T12 missing helper netease');
      assert.equal(sNet.json.appId, 'netease');
      assert.equal(sNet.json.canControl, true, '缺失 helper 不得影响具备标准菜单栏的第三方播放器');
      assertControlSuccess(await sendControl(instMissing, 'next'), 'next', 'T12 missing helper netease next');

      // 同实例切换为在播原生 Spotify：独立可用不受影响
      instMissing.setState({ apps: [makeNativeApp('spotify', { playerState: 'playing' })] });
      const sSpo = await freshStatus(instMissing, 'T12 missing helper spotify');
      assert.equal(sSpo.json.appId, 'spotify');
      assert.equal(sSpo.json.canControl, true, '缺失 helper 不得影响原生播放器');
      assertControlSuccess(await sendControl(instMissing, 'next'), 'next', 'T12 missing helper spotify next');
      await stopServer(instMissing);

      // B) 无 PostEvent 权限降级 + 授权后 3 条热恢复路径（?refresh=1 / ≤5s 自动 / 直接 control）
      const instDyn = await spawnExtra({
        label: 't12-dynamic-perm',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          hasPostEventAccess: false,
          apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
        },
      });

      const sNoPerm = await freshStatus(instDyn, 'T12 no PostEvent');
      assert.equal(sNoPerm.json.canControl, false, '无 PostEvent 权限时 canControl 须为 false');
      assertControlUnavailable(await sendControl(instDyn, 'next'), 'next', 'T12 no PostEvent next');

      // 热恢复 1：授权后 ?refresh=1 立即生效
      instDyn.setState({
        hasPostEventAccess: true,
        apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
      });
      const sRefresh = await freshStatus(instDyn, 'T12 granted + refresh=1');
      assert.equal(sRefresh.json.canControl, true, '授予权限后调用 ?refresh=1 须立即生效');
      assertControlSuccess(await sendControl(instDyn, 'next'), 'next', 'T12 granted ctrl');

      // 热恢复 2：再次撤销->授权，不带 refresh=1 最迟 5 秒内自动生效
      instDyn.setState({
        hasPostEventAccess: false,
        apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
      });
      const sRevoked = await freshStatus(instDyn, 'T12 revoked again');
      assert.equal(sRevoked.json.canControl, false);

      instDyn.setState({
        hasPostEventAccess: true,
        apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
      });
      const tGrant = Date.now();
      let recovered = false;
      while (Date.now() - tGrant <= 5800) {
        await sleep(450);
        const poll = await httpReq(instDyn.port, 'GET', '/api/media/status');
        if (poll.status === 200 && poll.json?.canControl === true) {
          recovered = true;
          break;
        }
      }
      assert.ok(recovered, '授予权限后不带 ?refresh=1 也须在 5 秒内自动恢复 canControl: true');

      // 热恢复 3：无权缓存期内授权后直接发 POST /api/media/control 立即生效
      instDyn.setState({
        hasPostEventAccess: false,
        apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
      });
      assert.equal((await freshStatus(instDyn, 'T12 pre-direct-ctrl')).json.canControl, false);
      instDyn.setState({
        hasPostEventAccess: true,
        apps: [makeThirdPartyApp('soda', { playing: false, windowTitle: '晴天 - 周杰伦', noMenuBar: true })],
      });
      assertControlSuccess(await sendControl(instDyn, 'next'), 'next', 'T12 direct control after grant');
      await stopServer(instDyn);
    });

    // ── T13: 契约 12 ──
    await runCase('T13', CASES_META[12].title, async () => {
      // 1) Apple Music 自动化 -1743 独立冷却，不波及 Spotify
      const instM = await spawnExtra({
        label: 't13-music-1743',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          apps: [
            makeNativeApp('music', { playerState: 'playing', automationDenied: true }),
            makeNativeApp('spotify', { playerState: 'playing' }),
          ],
        },
      });
      const m1 = await freshStatus(instM, 'T13 music-1743 #1');
      assert.equal(m1.json.appId, 'spotify');
      assert.equal(m1.json.canControl, true);
      const musicDenied1 = countAudit(instM.readAudit(), (e) => e.type === 'native_apple_event' && e.app === 'Music' && e.denied);
      assert.ok(musicDenied1 >= 1, '首次应检测到 Apple Music -1743 拒绝');

      const m2 = await freshStatus(instM, 'T13 music-1743 #2');
      const m3 = await freshStatus(instM, 'T13 music-1743 #3');
      assert.ok(m3.json.updatedAt > m1.json.updatedAt, '后续 refresh 须真实执行新一轮探测');
      assert.equal(m2.json.appId, 'spotify');
      assert.equal(m3.json.appId, 'spotify');
      const musicDenied3 = countAudit(instM.readAudit(), (e) => e.type === 'native_apple_event' && e.app === 'Music' && e.denied);
      assert.equal(musicDenied3, musicDenied1, 'Apple Music -1743 冷却期内不得重复向其发 AppleEvent');
      assertControlSuccess(await sendControl(instM, 'next'), 'next', 'T13 spotify unaffected');
      await stopServer(instM);

      // 2) Spotify 自动化 -1743 独立冷却，不波及网易云
      const instS = await spawnExtra({
        label: 't13-spotify-1743',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          apps: [
            makeNativeApp('spotify', { playerState: 'playing', automationDenied: true }),
            makeThirdPartyApp('netease', { playing: true }),
          ],
        },
      });
      const sp1 = await freshStatus(instS, 'T13 spotify-1743 #1');
      assert.equal(sp1.json.appId, 'netease');
      assert.equal(sp1.json.playing, true);
      const spDenied1 = countAudit(instS.readAudit(), (e) => e.type === 'native_apple_event' && e.app === 'Spotify' && e.denied);
      assert.ok(spDenied1 >= 1, '首次应检测到 Spotify -1743 拒绝');

      await freshStatus(instS, 'T13 spotify-1743 #2');
      await freshStatus(instS, 'T13 spotify-1743 #3');
      const spDenied3 = countAudit(instS.readAudit(), (e) => e.type === 'native_apple_event' && e.app === 'Spotify' && e.denied);
      assert.equal(spDenied3, spDenied1, 'Spotify -1743 冷却期内不得重复向其发 AppleEvent');
      assertControlSuccess(await sendControl(instS, 'next'), 'next', 'T13 netease unaffected');
      await stopServer(instS);

      // 3) 仅系统菜单辅助功能拒绝 (-1719) + 无 PostEvent 权限：保留识别与可见窗口歌名，菜单冷却不重复触发，诚实降级
      const instAx = await spawnExtra({
        label: 't13-ax-1719',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          accessibilityDenied: true,
          accessibilityErrorCode: -1719,
          hasPostEventAccess: false,
          apps: [makeThirdPartyApp('netease', { playing: true, windowTitle: '晴天 - 周杰伦' })],
        },
      });
      const ax1 = await freshStatus(instAx, 'T13 ax-1719 #1');
      assert.equal(ax1.json.appId, 'netease', '仅菜单辅助功能受限时仍应识别运行中第三方播放器');
      assert.equal(ax1.json.title, '晴天', '仅菜单辅助功能受限时当前桌面空间可见窗口歌名读取须保持正常');
      assert.equal(ax1.json.artist, '周杰伦');
      assert.equal(ax1.json.canControl, false, '菜单受限且无 PostEvent 权限时 canControl 须降级为 false');
      const axDenied1 = countAudit(instAx.readAudit(), (e) => e.type === 'ax_menubar_denied');
      assert.ok(axDenied1 >= 1, '首次应触发菜单辅助功能 -1719 拒绝');

      await freshStatus(instAx, 'T13 ax-1719 #2');
      await freshStatus(instAx, 'T13 ax-1719 #3');
      const axDenied3 = countAudit(instAx.readAudit(), (e) => e.type === 'ax_menubar_denied');
      assert.equal(axDenied3, axDenied1, '菜单辅助功能拒绝冷却期内不得重复访问菜单触发弹窗');
      assertControlUnavailable(await sendControl(instAx, 'next'), 'next', 'T13 ax+noPostEvent unavailable');
      await stopServer(instAx);

      // 4) System Events 自动化 -1743 独立冷却，不波及权限正常的原生 Spotify
      const instSe = await spawnExtra({
        label: 't13-se-1743',
        helperPath: FAKEBIN.mediaKey,
        initialState: {
          systemEventsDenied: true,
          apps: [
            makeNativeApp('spotify', { playerState: 'playing' }),
            makeThirdPartyApp('netease', { playing: true }),
          ],
        },
      });
      const se1 = await freshStatus(instSe, 'T13 se-1743 #1');
      assert.equal(se1.json.appId, 'spotify', 'System Events 拒绝不得波及权限正常的原生播放器');
      assert.equal(se1.json.playing, true);
      assert.equal(se1.json.canControl, true);
      const seDenied1 = countAudit(instSe.readAudit(), (e) => e.type === 'se_denied');
      await freshStatus(instSe, 'T13 se-1743 #2');
      await freshStatus(instSe, 'T13 se-1743 #3');
      const seDenied3 = countAudit(instSe.readAudit(), (e) => e.type === 'se_denied');
      if (seDenied1 > 0) {
        assert.equal(seDenied3, seDenied1, 'System Events -1743 冷却期内不得重复触发');
      }
      assertControlSuccess(await sendControl(instSe, 'next'), 'next', 'T13 spotify works despite SE denied');
      await stopServer(instSe);
    });

    // ── T14: 契约 3, 11, 13 ──
    await runCase('T14', CASES_META[13].title, async () => {
      // A) 有权 helper + 仅空闲停止态 Apple Music 运行
      instMain.setState({
        hasPostEventAccess: true,
        postEventFailCode: 0,
        apps: [makeNativeApp('music', { playerState: 'stopped', track: null })],
      });
      const sA = await freshStatus(instMain, 'T14 stopped Music with helper');
      assert.equal(sA.json.appId, 'apple-music');
      assert.equal(sA.json.playing, false);
      assert.equal(sA.json.canControl, true);

      // pause 必须保持停止态幂等返回成功，绝不发硬件媒体键、绝不误唤醒
      instMain.clearAudit();
      assertControlSuccess(await sendControl(instMain, 'pause'), 'pause', 'T14 stopped Music pause');
      let audit = instMain.readAudit();
      assert.equal(countAudit(audit, (e) => e.type === 'media_key'), 0, '仅空闲停止态原生收到 pause 严禁发硬件媒体键');
      assert.equal(countAudit(audit, (e) => e.type === 'native_control' && e.op !== 'pause'), 0, '不得误调 play/playpause 唤醒');
      assert.equal(instMain.getState().apps[0].playerState, 'stopped');

      // play / next 按第 11 条回退硬件媒体键通道执行
      instMain.clearAudit();
      assertControlSuccess(await sendControl(instMain, 'play'), 'play', 'T14 stopped Music play');
      assertControlSuccess(await sendControl(instMain, 'next'), 'next', 'T14 stopped Music next');
      const sent = instMain.readAudit().filter((e) => e.type === 'media_key' && e.ok).map((e) => e.key);
      assert.deepEqual(sent, ['play', 'next'], `仅空闲停止态原生收到 play/next 须走硬件媒体键回退，实际: ${JSON.stringify(sent)}`);

      // B) 无 helper + 仅空闲停止态 Apple Music 运行：pause 仍幂等成功，非 pause 全部 MEDIA_UNAVAILABLE 且 canControl: false
      const instNoH = await spawnExtra({
        label: 't14-nohelper',
        helperPath: '',
        initialState: { apps: [makeNativeApp('music', { playerState: 'stopped', track: null })] },
      });
      const sB = await freshStatus(instNoH, 'T14 stopped Music no helper');
      assert.equal(sB.json.appId, 'apple-music');
      assert.equal(sB.json.playing, false);
      assert.equal(sB.json.canControl, false, '无回退权限时仅空闲停止态原生 canControl 须为 false');

      assertControlSuccess(await sendControl(instNoH, 'pause'), 'pause', 'T14 no-helper stopped pause idempotent');
      for (const act of ['play', 'toggle', 'next', 'prev']) {
        assertControlUnavailable(await sendControl(instNoH, act), act, `T14 no-helper stopped ${act}`);
      }
      await stopServer(instNoH);
    });

    // ── T15: 契约 1, 6, 9 ──
    await runCase('T15', CASES_META[14].title, async () => {
      instMain.setState({ apps: [makeThirdPartyApp('netease', { playing: true })] });
      await sleep(850); // 确保既有 800ms 缓存过期
      instMain.clearAudit();

      // 6 路并发 status 请求须合并为单次探测（相同 updatedAt）
      const burst = await Promise.all(
        Array.from({ length: 6 }, () => httpReq(instMain.port, 'GET', '/api/media/status')),
      );
      for (let i = 0; i < burst.length; i += 1) {
        assert.equal(burst[i].status, 200, `并发 #${i + 1} 期望 200`);
        assertNoCacheHeaders(burst[i], `T15 burst #${i + 1}`);
        assertStatusShape(burst[i].json, `T15 burst #${i + 1}`);
        assert.equal(burst[i].json.appId, 'netease');
        assert.equal(burst[i].json.playing, true);
      }
      const baseTs = burst[0].json.updatedAt;
      for (let i = 1; i < burst.length; i += 1) {
        assert.equal(burst[i].json.updatedAt, baseTs, '并发请求须合并探测并返回相同 updatedAt');
      }

      // 200ms 保护期内 ?refresh=1 复用缓存
      const fastRef = await httpReq(instMain.port, 'GET', '/api/media/status?refresh=1');
      assert.equal(fastRef.status, 200);
      assert.equal(fastRef.json.updatedAt, baseTs, '200ms 保护期内 ?refresh=1 应复用缓存');

      // 执行 pause 后缓存立即失效：无需等 800ms，常规 GET 立即反映 playing: false
      await sleep(230);
      assertControlSuccess(await sendControl(instMain, 'pause', { waitThrottle: false }), 'pause', 'T15 pause');
      const after = await httpReq(instMain.port, 'GET', '/api/media/status');
      assert.equal(after.status, 200);
      assert.equal(after.json.playing, false, '控制成功后状态缓存须即时失效并反映最新 playing: false');
      assert.ok(after.json.updatedAt >= baseTs, '控制后 updatedAt 应刷新');
    });

    // ── T16: 契约 14, 15, 五 ──
    await runCase('T16', CASES_META[15].title, async () => {
      if (!fs.existsSync(REAL_HELPER_ABS)) {
        if (process.env.R305_ALLOW_UNBUILT_HELPER === '1') {
          const sk = new Error(`本机未构建 ${REAL_HELPER_REL}（已设置 R305_ALLOW_UNBUILT_HELPER=1 显式跳过；请运行 npm run build:media-key 后复验）`);
          sk.r305Skip = true;
          throw sk;
        }
        assert.fail(`缺失预编译辅助组件产物 ${REAL_HELPER_REL}（契约 14/第五节要求存在可执行产物，请先运行 npm run build:media-key；仅纯源码无编译器预检时可设 R305_ALLOW_UNBUILT_HELPER=1 显式跳过）`);
      }

      // 1) 可执行权限校验
      fs.accessSync(REAL_HELPER_ABS, fs.constants.X_OK);

      // 2) 只读 --self-test（绝不发送 play/next/prev 避免触碰宿主机播放！）
      const st = spawnSync(REAL_HELPER_ABS, ['--self-test'], { encoding: 'utf8', timeout: 5000 });
      assert.equal(st.status, 0, `--self-test 期望退出码 0，实际 ${st.status} stderr=${st.stderr}`);
      assert.equal(String(st.stdout || '').trim(), 'SELFTEST_OK', `--self-test stdout 期望 SELFTEST_OK，实际: ${st.stdout}`);

      // 3) 只读 --check-access（有权 0/ACCESS_OK 或无权 5/ERR:NO_POST_EVENT_ACCESS）
      const ca = spawnSync(REAL_HELPER_ABS, ['--check-access'], { encoding: 'utf8', timeout: 5000 });
      const accessGranted = ca.status === 0 && String(ca.stdout || '').trim() === 'ACCESS_OK';
      const accessDenied = ca.status === 5 && String(ca.stderr || '').includes('ERR:NO_POST_EVENT_ACCESS');
      assert.ok(
        accessGranted || accessDenied,
        `--check-access 须返回 (0 + ACCESS_OK) 或 (5 + ERR:NO_POST_EVENT_ACCESS)，实际 exit=${ca.status} stdout=${ca.stdout} stderr=${ca.stderr}`,
      );

      // 4) 非法参数返回退出码 1..4
      const bad = spawnSync(REAL_HELPER_ABS, ['--unknown-r305-flag'], { encoding: 'utf8', timeout: 5000 });
      assert.ok(bad.status >= 1 && bad.status <= 4, `非法参数退出码须在 1–4，实际 ${bad.status}`);

      // 5) 若显式传入已构建的 .app 安装包，校验落点、可执行权限与 codesign --verify --deep --strict
      const bundlePath = process.env.R305_APP_BUNDLE;
      let bundleNote = accessGranted ? 'host PostEvent=ACCESS_OK' : 'host PostEvent=DENIED(exit 5)';
      if (bundlePath) {
        const bundledHelper = path.join(bundlePath, 'Contents', 'Resources', 'darwin-media-key');
        assert.ok(fs.existsSync(bundledHelper), `安装包缺失 ${bundledHelper}`);
        fs.accessSync(bundledHelper, fs.constants.X_OK);
        const bst = spawnSync(bundledHelper, ['--self-test'], { encoding: 'utf8', timeout: 5000 });
        assert.equal(bst.status, 0);
        assert.equal(String(bst.stdout || '').trim(), 'SELFTEST_OK');

        const cs = spawnSync('codesign', ['--verify', '--deep', '--strict', bundlePath], { encoding: 'utf8', timeout: 15000 });
        assert.equal(cs.status, 0, `codesign --verify --deep --strict 失败: ${cs.stderr}`);
        bundleNote += ' + app bundle codesign verified';
      }
      return bundleNote;
    });

    // ── T17: 契约 15, 17, 五 ──
    await runCase('T17', CASES_META[16].title, async () => {
      const pkgPath = path.join(WORKTREE, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      assert.ok(pkg.scripts && typeof pkg.scripts['build:media-key'] === 'string', 'package.json 须声明公开构建入口 scripts["build:media-key"]');

      const buildScriptPath = path.join(WORKTREE, 'scripts', 'build-darwin-media-key.mjs');
      assert.ok(fs.existsSync(buildScriptPath), '须存在公开构建脚本 scripts/build-darwin-media-key.mjs');

      // 契约 17：核验未新增任何 macOS 专属或第三方媒体控制运行时依赖
      const forbiddenDeps = /^(node-mac-|robotjs|@nut-tree|nut-js|ffi-napi|ref-napi|node-applescript|osa2|objc|nodobjc|iohook|uiohook)/i;
      for (const pFile of [pkgPath, path.join(WORKTREE, 'npm', 'package.json')]) {
        if (!fs.existsSync(pFile)) continue;
        const pJson = JSON.parse(fs.readFileSync(pFile, 'utf8'));
        const badDeps = Object.keys(pJson.dependencies || {}).filter((d) => forbiddenDeps.test(d));
        assert.deepEqual(badDeps, [], `${path.relative(WORKTREE, pFile)} 不得新增第三方媒体控制/原生运行时依赖`);
      }

      // 契约 15：构建失败原子性检验（编译失败必须中止且不得残留损坏/未签名半成品）
      const helperDir = path.dirname(REAL_HELPER_ABS);
      const hadOrig = fs.existsSync(REAL_HELPER_ABS);
      const backupFile = path.join(RUN_DIR, 'orig-darwin-media-key.bak');
      let origSha = null;
      let origMode = 0o755;
      if (hadOrig) {
        const buf = fs.readFileSync(REAL_HELPER_ABS);
        origSha = crypto.createHash('sha256').update(buf).digest('hex');
        origMode = fs.statSync(REAL_HELPER_ABS).mode;
        fs.writeFileSync(backupFile, buf, { mode: origMode });
      }

      // 构造必败编译环境（假失败编译器 + 无效 DEVELOPER_DIR 阻断绝对路径 /usr/bin/xcrun|swiftc|clang）
      const failCcDir = path.join(RUN_DIR, 'fail-cc-bin');
      fs.mkdirSync(failCcDir, { recursive: true });
      for (const tool of ['swiftc', 'clang', 'xcrun', 'codesign']) {
        const p = path.join(failCcDir, tool);
        fs.writeFileSync(p, `#!/bin/sh\necho "ERR:R305_SIMULATED_${tool.toUpperCase()}_FAIL" >&2\nexit 1\n`, { mode: 0o755 });
        fs.chmodSync(p, 0o755);
      }
      const failEnv = cleanEnv({
        PATH: `${failCcDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        DEVELOPER_DIR: path.join(RUN_DIR, 'nonexistent-developer-dir'),
      });

      const listDirFiles = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);

      try {
        // 场景 A：干净无产物状态下构建失败 -> 必须非零退出，且不产生目标文件或任何半成品残留
        if (hadOrig) fs.unlinkSync(REAL_HELPER_ABS);
        const beforeClean = new Set(listDirFiles(helperDir));

        const rClean = spawnSync('npm', ['run', 'build:media-key'], {
          cwd: WORKTREE,
          env: failEnv,
          encoding: 'utf8',
          timeout: 20_000,
        });
        assert.notEqual(rClean.status, 0, '编译失败时 npm run build:media-key 必须以非 0 退出码中止');
        assert.equal(fs.existsSync(REAL_HELPER_ABS), false, '干净态构建失败后不得残留目标半成品文件');
        const leakedClean = listDirFiles(helperDir).filter((f) => !beforeClean.has(f));
        assert.deepEqual(leakedClean, [], `干净态构建失败后不得留下临时/半成品残留: ${JSON.stringify(leakedClean)}`);

        // 场景 B：已有完好产物时覆盖构建失败 -> 必须非零退出，且要么原完好产物字节无损、要么无任何损坏半成品
        if (hadOrig) {
          fs.mkdirSync(helperDir, { recursive: true });
          fs.writeFileSync(REAL_HELPER_ABS, fs.readFileSync(backupFile), { mode: origMode });
          fs.chmodSync(REAL_HELPER_ABS, origMode);
          const beforeExist = new Set(listDirFiles(helperDir));

          const rExist = spawnSync('npm', ['run', 'build:media-key'], {
            cwd: WORKTREE,
            env: failEnv,
            encoding: 'utf8',
            timeout: 20_000,
          });
          assert.notEqual(rExist.status, 0, '覆盖构建失败时必须以非 0 退出码中止');
          if (fs.existsSync(REAL_HELPER_ABS)) {
            const curSha = crypto.createHash('sha256').update(fs.readFileSync(REAL_HELPER_ABS)).digest('hex');
            assert.equal(curSha, origSha, '构建失败时不得用损坏半成品覆盖既有完好产物');
          }
          const leakedExist = listDirFiles(helperDir).filter((f) => !beforeExist.has(f));
          assert.deepEqual(leakedExist, [], `覆盖构建失败后不得残留临时文件: ${JSON.stringify(leakedExist)}`);
        }
      } finally {
        // 严格恢复工作树既有产物原状
        if (hadOrig && fs.existsSync(backupFile)) {
          fs.mkdirSync(helperDir, { recursive: true });
          fs.writeFileSync(REAL_HELPER_ABS, fs.readFileSync(backupFile), { mode: origMode });
          fs.chmodSync(REAL_HELPER_ABS, origMode);
        }
      }
    });
  } finally {
    for (const s of extraServers) {
      await stopServer(s);
    }
    await stopServer(instMain);
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\n=== r305-darwin-media-fix summary: ${passed} passed, ${skipped} skipped, ${failed} failed (total ${results.length}) ===`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
