// r250 T6 —— 电脑操控驱动的权限探测与宿主 App 解析(INTERFACE §2.1 / §3.2 / §6 / §7)。
// 用短命临时守护(临时目录里的清单 + 独立临时套接字,不碰真实 runtimeDir)经
// `cua-driver mcp --embedded --socket` 调 check_permissions;只读、不弹窗、不外联(三个遥测/更新开关照常)。
// 假驱动/不可用驱动等探测失败一律返回 {ok:false},由调用方按「无法取得」回退,绝不抛错。
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { existsSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildMcpEnv, buildServeEnv, hostBundleId as computeHostBundleId, HOST_BUNDLE_ID_DEFAULT } from './cu-driver.js';
import { generateManifestYaml } from './cu-manifest.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 从可执行文件路径取最内层 *.app 的名字(去掉 .app);没有 *.app 段返回空串。 */
export function appNameFromExecutable(executable) {
  if (typeof executable !== 'string' || !executable) return '';
  const segs = executable.split(/[\\/]+/).filter(Boolean);
  for (let i = segs.length - 1; i >= 0; i -= 1) {
    if (/\.app$/i.test(segs[i])) return segs[i].replace(/\.app$/i, '');
  }
  return '';
}

/** 探测失败/无 source 时的宿主 App 回退:后端进程自身的 bundle id 与可执行路径。 */
export function fallbackHostApp({ execPath = process.execPath, platform = process.platform, hostBundleId = null } = {}) {
  let bundleId = typeof hostBundleId === 'string' && hostBundleId ? hostBundleId : '';
  if (!bundleId) {
    try { bundleId = computeHostBundleId({ execPath, platform }) || HOST_BUNDLE_ID_DEFAULT; } catch { bundleId = HOST_BUNDLE_ID_DEFAULT; }
  }
  const executable = typeof execPath === 'string' ? execPath : '';
  const name = appNameFromExecutable(executable) || bundleId;
  return { bundleId, executable, name };
}

/** 用 check_permissions 的 source 字段构造 hostApp;取不到用 fallback。 */
export function hostAppFromSource(source, fallback) {
  const src = source && typeof source === 'object' ? source : {};
  const bundleId = typeof src.responsible_bundle_id === 'string' && src.responsible_bundle_id ? src.responsible_bundle_id : '';
  const executable = typeof src.responsible_executable === 'string' && src.responsible_executable ? src.responsible_executable : '';
  if (!bundleId && !executable) return fallback;
  const name = appNameFromExecutable(executable) || bundleId || fallback.name;
  return {
    bundleId: bundleId || fallback.bundleId,
    executable: executable || fallback.executable,
    name,
  };
}

/** 解析 check_permissions 的 tools/call 结果;形状不对返回 null。 */
export function parseCheckPermissionsResult(result) {
  if (!result || typeof result !== 'object' || result.isError === true) return null;
  let data = result.structuredContent;
  if (!data || typeof data !== 'object') {
    const text = Array.isArray(result.content) && result.content[0] ? result.content[0].text : null;
    if (typeof text === 'string') {
      try { const j = JSON.parse(text); if (j && typeof j === 'object') data = j; } catch { /* 非 JSON 文本 */ }
    }
  }
  if (!data || typeof data !== 'object') return null;
  if (typeof data.accessibility !== 'boolean') return null;
  const sr = typeof data.screen_recording === 'boolean'
    ? data.screen_recording
    : (typeof data.screenRecording === 'boolean' ? data.screenRecording : null);
  if (typeof sr !== 'boolean') return null;
  return {
    accessibility: data.accessibility,
    screenRecording: sr,
    source: data.source && typeof data.source === 'object' ? data.source : null,
  };
}

/** 轮询直到套接字可连(或子进程已退出/超时)。 */
async function waitForReady(socketPath, timeoutMs, isDead) {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  for (;;) {
    if (typeof isDead === 'function' && isDead()) return false;
    const ok = await new Promise((resolve) => {
      let done = false;
      let sock = null;
      let timer = null;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock?.destroy(); } catch { /* 已关 */ }
        resolve(v);
      };
      try {
        sock = connect({ path: socketPath });
      } catch {
        resolve(false);
        return;
      }
      timer = setTimeout(() => finish(false), 200);
      if (timer.unref) timer.unref();
      sock.on('connect', () => finish(true));
      sock.on('error', () => finish(false));
    });
    if (ok) return true;
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
}

/** 等待子进程退出(最多 timeoutMs);已退出立即返回。 */
function waitExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    child.once('exit', () => finish(true));
    child.once('error', () => finish(true));
  });
}

/** 启动短命 mcp 进程调 check_permissions;成功返回 parse 后的结果。 */
function callMcpCheckPermissions({ driverPath, socketPath, env, extraEnv = null, timeoutMs }) {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let buf = '';
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.stdin?.end(); } catch { /* 已关 */ }
      try { child?.kill('SIGTERM'); } catch { /* 已退 */ }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'check_permissions 超时' }), Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    try {
      child = spawn(driverPath, ['mcp', '--embedded', '--socket', socketPath], {
        env: buildMcpEnv({ base: env, extraEnv }), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (e) {
      clearTimeout(timer);
      settled = true;
      resolve({ ok: false, error: String(e && e.message ? e.message : e) });
      return;
    }
    child.on('error', (e) => finish({ ok: false, error: String(e && e.message ? e.message : e) }));
    child.on('exit', () => { if (!settled) finish({ ok: false, error: 'mcp 进程提前退出' }); });
    child.stderr.on('data', () => { /* 丢弃 stderr,不记敏感内容 */ });
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.id === 2) {
          const parsed = parseCheckPermissionsResult(msg.result);
          if (parsed) finish({ ok: true, ...parsed });
          else finish({ ok: false, error: 'check_permissions 返回无法解析' });
          return;
        }
      }
    });
    const send = (obj) => { try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道已断 */ } };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ccgui-cu-doctor', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_permissions', arguments: {} } });
  });
}

/**
 * 短命临时守护 + mcp 探测 check_permissions。
 * 返回 {ok:true, accessibility, screenRecording, source} 或 {ok:false, error}。
 * 失败(假驱动不支持、启动失败、超时、返回非 JSON 等)返回 {ok:false},清理彻底、不抛错。
 */
export async function probePermissions({
  driverPath, env = process.env, extraEnv = null, timeoutMs = 4500, tmpRoot = tmpdir(), platform = process.platform,
} = {}) {
  if (typeof driverPath !== 'string' || !driverPath) return { ok: false, error: '缺少驱动路径' };
  const startedAt = Date.now();
  let dir = null;
  let socketPath = null;
  let serve = null;
  const pipe = platform === 'win32';
  try {
    dir = mkdtempSync(join(tmpRoot, 'ccgui-cu-p-'));
    const manifestPath = join(dir, 'manifest.yaml');
    const manifestTmp = `${manifestPath}.${process.pid}.tmp`;
    writeFileSync(manifestTmp, generateManifestYaml({ grants: null }), { mode: 0o600 });
    renameSync(manifestTmp, manifestPath);
    if (pipe) {
      socketPath = `\\\\.\\pipe\\ccgui-cu-p-${process.pid}-${randomBytes(3).toString('hex')}`;
    } else {
      socketPath = join(dir, 's.sock');
      if (Buffer.byteLength(socketPath) > 100 && existsSync('/tmp')) {
        socketPath = `/tmp/ccgui-cu-${process.pid}-${randomBytes(3).toString('hex')}.sock`;
      }
    }
    const args = [
      'serve', '--embedded', '--socket', socketPath, '--no-permissions-gate', '--permission-mode', 'standard',
      '--capability-manifest', manifestPath, '--approve-capability-manifest',
    ];
    let serveDead = false;
    serve = spawn(driverPath, args, { env: buildServeEnv({ base: env, policyFile: null, extraEnv }), stdio: 'ignore', windowsHide: true });
    serve.on('error', () => { serveDead = true; });
    serve.on('exit', () => { serveDead = true; });
    const readyBudget = Math.max(500, Math.min(3200, timeoutMs - 800));
    const ready = await waitForReady(socketPath, readyBudget, () => serveDead || serve.exitCode !== null);
    if (!ready) return { ok: false, error: '临时守护未就绪' };
    const left = Math.max(300, timeoutMs - (Date.now() - startedAt));
    const res = await callMcpCheckPermissions({ driverPath, socketPath, env, extraEnv, timeoutMs: left });
    if (!res.ok) return { ok: false, error: res.error || '探测失败' };
    return { ok: true, accessibility: res.accessibility, screenRecording: res.screenRecording, source: res.source || null };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  } finally {
    if (serve) {
      try { if (serve.exitCode === null && serve.signalCode === null) serve.kill('SIGTERM'); } catch { /* 已退 */ }
      const exited = await waitExit(serve, 600);
      if (!exited && serve.exitCode === null && serve.signalCode === null) {
        try { serve.kill('SIGKILL'); } catch { /* 已退 */ }
        await waitExit(serve, 200);
      }
    }
    if (!pipe && socketPath) {
      try { if (existsSync(socketPath)) unlinkSync(socketPath); } catch { /* 已删 */ }
    }
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不抛 */ }
    }
  }
}
