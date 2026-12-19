#!/usr/bin/env node
// r250 安全修复单测(致命 1 + 重要 2/3/4 + 建议 5/6/7/8 的公共面):
//   - isTauriHost / publishGrantTokenFile(0600、内容、覆盖、符号链接拒绝)
//   - 隔离后端黑盒:CGUI_TAURI=1 时 WS 不下发面板凭证、panel-token 0600 且 64 hex、
//     管理端点无凭证 403 / 带凭证通过;非 Tauri 宿主保持 WS 下发与无凭证放行
//   - ensureSafeDir(符号链接/父目录/属主口径、0755→0700)、sanitizeDisplayText(控制符/bidi/截断)
//   - resolveWindowsApp(盘符/UNC/.. /realpath/尾随点/显示名)
//   - 前端:loadCuGrantTokenFromTauri 非 Tauri 立即返回空串;调用点与请求头源码断言
// 跑法:node tests/unit/check-r250-cu-grant-host.mjs(全用隔离临时目录与临时端口,不碰真实 ~/.claude-gui)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
delete process.env.CGUI_TAURI; // 测试进程可能继承桌面宿主的 CGUI_TAURI=1;本文件显式控制每个场景
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r250-gh-')));
const POSIX = process.platform !== 'win32';
const importFile = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const grantMod = await importFile('server/computer-use/grant-token.js');
const commonMod = await importFile('server/computer-use/cu-common.js');
const appsMod = await importFile('server/computer-use/cu-apps.js');

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id}${title ? ` ${title}` : ''}`);
  } catch (e) {
    failed += 1;
    const at = e.stack ? e.stack.split('\n').find((l) => l.includes('check-r250-cu-grant-host')) : '';
    console.log(`FAIL ${id}${title ? ` ${title}` : ''}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}\n     ${at || ''}`);
  }
}

const GRANT_FORBIDDEN_BODY = (body) => assert.deepEqual(body, {
  ok: false, code: 'CU_GRANT_FORBIDDEN', error: commonMod.GRANT_FORBIDDEN_MESSAGE,
});
const CU_WINDOW_FORBIDDEN_BODY = (body) => assert.deepEqual(body, {
  ok: false, code: 'CU_WINDOW_FORBIDDEN', error: '本机浏览器访问受限：请使用 CC-GUI 桌面窗口。',
});

// ── 1. isTauriHost ─────────────────────────────────────────────────────────
await check('H01', 'isTauriHost:CGUI_TAURI=1 真,未设/其他值假', () => {
  assert.equal(grantMod.isTauriHost({ CGUI_TAURI: '1' }), true);
  for (const env of [{}, { CGUI_TAURI: '0' }, { CGUI_TAURI: '' }, { CGUI_TAURI: 'true' }, { CGUI_TAURI: 1 }, null]) {
    assert.equal(grantMod.isTauriHost(env), false, JSON.stringify(env));
  }
});

// ── 2. publishGrantTokenFile ───────────────────────────────────────────────
await check('H02', 'publishGrantTokenFile:0600、token+换行、重复覆盖、无 tmp 残留、符号链接目录抛错', () => {
  const token1 = 'a1'.repeat(32);
  const token2 = 'b2'.repeat(32);
  const rt = path.join(TMP, 'publish-rt');
  grantMod.publishGrantTokenFile({ runtimeDir: rt, token: token1 });
  const file = path.join(rt, 'panel-token');
  assert.equal(fs.readFileSync(file, 'utf8'), `${token1}\n`);
  if (POSIX) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(rt).mode & 0o077, 0);
  }
  assert.deepEqual(fs.readdirSync(rt).filter((n) => n.endsWith('.tmp')), [], '不得残留临时文件');
  grantMod.publishGrantTokenFile({ runtimeDir: rt, token: token2 });
  assert.equal(fs.readFileSync(file, 'utf8'), `${token2}\n`, '重复调用应覆盖');
  if (POSIX) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => grantMod.publishGrantTokenFile({ runtimeDir: rt, token: 'bad' }), /凭证/);
  // 退出清理:removeGrantTokenFile 删文件后返回 true,再删返回 false 且不抛
  assert.equal(grantMod.removeGrantTokenFile({ runtimeDir: rt }), true);
  assert.equal(fs.existsSync(file), false, 'removeGrantTokenFile 应删除 panel-token');
  assert.equal(grantMod.removeGrantTokenFile({ runtimeDir: rt }), false, '文件不在时返回 false 不抛');
  if (POSIX) {
    const real = path.join(TMP, 'pub-real');
    const link = path.join(TMP, 'pub-link');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, link);
    assert.throws(() => grantMod.publishGrantTokenFile({ runtimeDir: link, token: token1 }), /真实目录/);
    assert.equal(fs.existsSync(path.join(real, 'panel-token')), false, '符号链接目录不得写入');
  }
});

// ── 3. ensureSafeDir ───────────────────────────────────────────────────────
await check('H03', 'ensureSafeDir:正常创建、0755 收紧 0700、符号链接目录与父目录抛错', () => {
  const d1 = path.join(TMP, 'safe', 'a', 'child');
  commonMod.ensureSafeDir(d1);
  assert.equal(fs.statSync(d1).isDirectory(), true);
  if (POSIX) {
    assert.equal(fs.statSync(d1).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(TMP, 'safe', 'a')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(TMP, 'safe')).mode & 0o077, 0, '递归创建的中间目录不得有 group/other 权限');
  }
  const looseParent = path.join(TMP, 'loose-parent');
  const looseChild = path.join(looseParent, 'child');
  fs.mkdirSync(looseChild, { recursive: true, mode: 0o755 });
  fs.chmodSync(looseParent, 0o755);
  fs.chmodSync(looseChild, 0o755);
  commonMod.ensureSafeDir(looseChild);
  if (POSIX) {
    assert.equal(fs.statSync(looseChild).mode & 0o777, 0o700);
    assert.equal(fs.statSync(looseParent).mode & 0o777, 0o700, '父目录权限位有宽时收紧到 0700');
  }
  if (POSIX) {
    const realDir = path.join(TMP, 'sym-real-dir');
    fs.mkdirSync(realDir, { recursive: true });
    const dirLink = path.join(TMP, 'sym-dir-link');
    fs.symlinkSync(realDir, dirLink);
    assert.throws(() => commonMod.ensureSafeDir(dirLink), /真实目录/);
    const parentLink = path.join(TMP, 'sym-parent-link');
    fs.symlinkSync(realDir, parentLink);
    assert.throws(() => commonMod.ensureSafeDir(path.join(parentLink, 'sub')), /真实目录/);
    assert.equal(fs.existsSync(path.join(realDir, 'sub')), false, '父目录是符号链接时不得在其中创建');
  }
  assert.throws(() => commonMod.ensureSafeDir(''), /路径无效/);
});

// ── 4. sanitizeDisplayText ────────────────────────────────────────────────
await check('H04', 'sanitizeDisplayText:去控制符/bidi/零宽/行段分隔符,折叠空白,按码点截断', () => {
  const s = commonMod.sanitizeDisplayText;
  assert.equal(s('需要查看合同内容，请批准。'), '需要查看合同内容，请批准。');
  assert.equal(s('Open Chrome and read the page.'), 'Open Chrome and read the page.');
  assert.equal(s('第一行\n第二行\t末尾\r\n第三'), '第一行 第二行 末尾 第三');
  assert.equal(s('a   b\u00a0\u00a0c'), 'a b c');
  const sneaky = `读取${String.fromCharCode(0x202e)}合法${String.fromCharCode(0x202c)}内容${String.fromCharCode(0x200b)}${String.fromCharCode(0x2028)}${String.fromCharCode(0x0007)}\u0000`;
  const cleaned = s(sneaky);
  assert.equal(cleaned.includes(String.fromCharCode(0x202e)), false, 'bidi 覆盖字符应被剔除');
  assert.equal(cleaned.includes(String.fromCharCode(0x200b)), false, '零宽字符应被剔除');
  assert.equal(cleaned.includes(String.fromCharCode(0x2028)), false, '行分隔符应被剔除');
  assert.equal(cleaned.includes(String.fromCharCode(0x0007)), false, '控制符应被剔除');
  assert.ok(cleaned.includes('读取') && cleaned.includes('合法') && cleaned.includes('内容'));
  assert.equal(s('   \n\t  '), '');
  assert.equal(s(null), '');
  assert.equal(s(123), '');
  assert.equal(s('x'.repeat(250)), `${'x'.repeat(200)}…`);
  const emoji = '😀'.repeat(205);
  const cut = s(emoji);
  assert.equal(Array.from(cut).length, 201, '按码点截断 200 + 省略号');
  assert.equal(cut.endsWith('…'), true);
  assert.equal(cut.startsWith('😀'.repeat(200)), true);
  assert.equal(s('x'.repeat(200)), 'x'.repeat(200), '恰好 200 不截断');
});

// ── 5. resolveWindowsApp 加固 ───────────────────────────────────────────────
await check('H05', 'resolveWindowsApp:只收盘符绝对路径,拒 UNC/设备/../控制符;realpath 去 \\\\?\\ 前缀;显示名去尾点与扩展名', () => {
  const ok = (p, opts = { fileExists: () => true }) => appsMod.resolveWindowsApp(p, opts);
  for (const bad of [
    '\\\\server\\share\\cmd.exe',
    '\\\\?\\C:\\x\\a.exe',
    '\\\\.\\C:\\x\\a.exe',
    'C:\\x\\..\\y\\a.exe',
    'C:/x/../y/a.exe',
    `C:\\x\\a${String.fromCharCode(0)}.exe`,
    `C:\\x\\a${String.fromCharCode(0x202e)}.exe`,
    'relative\\a.exe', '\\\\server\\share\\a.exe', '',
  ]) {
    assert.equal(ok(bad).ok, false, `${JSON.stringify(bad)} 应被拒`);
  }
  assert.deepEqual(ok('C:\\Program Files\\Demo\\demo.exe'), { ok: true, app: { id: 'C:\\Program Files\\Demo\\demo.exe', name: 'demo' } });
  assert.deepEqual(ok('C:/Program Files/Demo/demo.exe'), { ok: true, app: { id: 'C:\\Program Files\\Demo\\demo.exe', name: 'demo' } });
  assert.deepEqual(ok('C:\\x\\cmd.exe.'), { ok: true, app: { id: 'C:\\x\\cmd.exe.', name: 'cmd' } });
  assert.equal(ok('C:\\x\\demo.exe', { fileExists: () => false }).ok, false);
  assert.equal(ok('C:\\x\\demo.exe', { fileExists: () => { throw new Error('x'); } }).ok, false);
  assert.deepEqual(
    ok('C:\\PROGRA~1\\App.exe', { realpath: () => '\\\\?\\C:\\Program Files\\App.exe' }),
    { ok: true, app: { id: 'C:\\Program Files\\App.exe', name: 'App' } },
  );
  assert.equal(ok('C:\\x\\a.exe', { realpath: () => { throw new Error('gone'); } }).ok, false, 'realpath 失败 → not_found');
  assert.equal(ok('C:\\x\\a.exe', { realpath: () => '\\\\server\\share\\a.exe' }).ok, false, 'realpath 解析到 UNC 也拒绝');
});

// ── 6. 前端:凭证加载与调用点 ───────────────────────────────────────────────
await check('H06', '前端 loadCuGrantTokenFromTauri:非 Tauri 返回空串;调用点、请求头与清洗源码断言', async () => {
  const tokenMod = await importFile('client/src/utils/cuGrantToken.js');
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    delete globalThis.window;
    assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), '', '无 window 返回空串');
    globalThis.window = {};
    assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), '', '非 Tauri 页面返回空串');
    assert.equal(await tokenMod.refreshCuGrantTokenFromTauri(), '', '非 Tauri 页面 refresh 返回空串');
    tokenMod.setCuGrantToken('p'.repeat(64));
    assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), '', '非 Tauri 不清掉已有凭证');
    assert.equal(tokenMod.getCuGrantToken(), 'p'.repeat(64));
    globalThis.window = { __TAURI_INTERNALS__: {} };
    assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), '', '原生命令失败静默返回空串');
  } finally {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
  }
  const srcToken = fs.readFileSync(path.join(ROOT, 'client/src/utils/cuGrantToken.js'), 'utf8');
  assert.ok(srcToken.includes("'__TAURI_INTERNALS__' in window"));
  assert.ok(srcToken.includes("import('@tauri-apps/api/core')"));
  assert.ok(srcToken.includes("invoke('cu_grant_token')"));
  assert.ok(srcToken.includes('/^[0-9a-fA-F]{64}$/'));
  assert.ok(srcToken.includes('setCuGrantToken(token)'));
  assert.ok(srcToken.includes('export async function refreshCuGrantTokenFromTauri()'), '导出强制刷新窗口凭证的函数');
  assert.match(srcToken, /export async function refreshCuGrantTokenFromTauri\(\) \{\s*tokenLoadPromise = null;\s*return loadCuGrantTokenFromTauri\(\);/, 'refresh 丢弃缓存后重新 invoke');
  // r250 第 2 轮:窗口凭证 Cookie、就绪事件与 fetch 包装
  assert.ok(srcToken.includes('document.cookie = `cgui_wt=${token}; Path=/; SameSite=Strict`'), '写入仅路径 Cookie cgui_wt(SameSite=Strict)');
  assert.ok(srcToken.includes("new CustomEvent('cgui:cu-grant-token', { detail: { ok: true } })"), '拿到 token 后派发就绪事件');
  assert.ok(srcToken.includes('export function installTauriFetchGate()'));
  assert.ok(srcToken.includes("if (!isTauriWindow() || typeof window.fetch !== 'function') return;"), '非 Tauri 不包装 fetch');
  assert.ok(srcToken.includes("if (!headers.has('X-CGUI-Grant-Token'))"), '调用方已带凭证头时不覆盖');
  assert.ok(srcToken.includes('installTauriFetchGate();'), '模块加载自动尝试安装');

  // 运行期:模拟 Tauri 窗口的 window/document,验证 Cookie、事件与 fetch 包装行为
  {
    const savedWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const cookies = [];
    const events = [];
    const calls = [];
    const fakeToken = 'c'.repeat(64);
    const rotatedToken = 'd'.repeat(64);
    let currentToken = fakeToken;
    let invokeCalls = 0;
    try {
      globalThis.document = { set cookie(v) { cookies.push(v); }, get cookie() { return cookies[cookies.length - 1] || ''; } };
      globalThis.window = {
        __TAURI_INTERNALS__: { invoke: async (cmd) => { if (cmd !== 'cu_grant_token') return ''; invokeCalls += 1; return currentToken; } },
        location: { href: 'http://127.0.0.1:6677/' },
        dispatchEvent: (ev) => { events.push(ev); return true; },
        fetch: async (input, init) => { calls.push({ url: typeof input === 'string' ? input : input?.url, init }); return { ok: true }; },
      };
      tokenMod.installTauriFetchGate();
      const wrapped = window.fetch;
      assert.notEqual(wrapped, undefined);
      assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), fakeToken, '原生 IPC 取到 64 位 hex token');
      assert.equal(cookies.some((c) => c === `cgui_wt=${fakeToken}; Path=/; SameSite=Strict`), true, '拿到 token 后写 Cookie');
      assert.equal(events.some((e) => e?.type === 'cgui:cu-grant-token' && e?.detail?.ok === true), true, '派发凭证就绪事件');
      assert.equal(tokenMod.getCuGrantToken(), fakeToken);
      assert.equal(invokeCalls, 1, '首次 load invoke 一次');
      assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), fakeToken, '成功结果缓存复用');
      assert.equal(invokeCalls, 1, '缓存命中不再 invoke');
      // 同源 /api 请求:自动补 X-CGUI-Grant-Token 头(不改调用方传入的头对象)
      const callerHeaders = { 'X-Other': '1' };
      await wrapped('/api/computer-use/status', { method: 'GET', headers: callerHeaders });
      const h1 = calls[calls.length - 1].init.headers;
      assert.equal(h1.get('X-CGUI-Grant-Token'), fakeToken);
      assert.equal(h1.get('X-Other'), '1');
      assert.equal(callerHeaders['X-CGUI-Grant-Token'], undefined, '不污染调用方头对象');
      // 调用方已显式带头:保留原值
      await wrapped('/api/computer-use/status', { headers: { 'X-CGUI-Grant-Token': 'custom' } });
      assert.equal(new Headers(calls[calls.length - 1].init.headers).get('X-CGUI-Grant-Token'), 'custom');
      // 跨源 /api 与非 /api 路径不补头
      await wrapped('http://evil.example/api/computer-use/status');
      assert.equal(calls[calls.length - 1].init, undefined, '跨源不补头不改 init');
      await wrapped('/apiary/other');
      assert.equal(calls[calls.length - 1].init, undefined, '非 /api 路径不补头');
      // 幂等:二次安装不再包裹
      tokenMod.installTauriFetchGate();
      assert.equal(window.fetch, wrapped, '只包一次');
      // 后端重启换凭证:refresh 丢弃缓存重新 invoke,内存凭证、Cookie、请求头与就绪事件都跟上新值
      const eventsBeforeRefresh = events.length;
      currentToken = rotatedToken;
      assert.equal(await tokenMod.refreshCuGrantTokenFromTauri(), rotatedToken, 'refresh 重新 invoke 取到新凭证');
      assert.equal(invokeCalls, 2, 'refresh 确实重新调用了原生命令');
      assert.equal(tokenMod.getCuGrantToken(), rotatedToken, '内存凭证更新为新值');
      assert.equal(cookies[cookies.length - 1], `cgui_wt=${rotatedToken}; Path=/; SameSite=Strict`, 'Cookie 覆盖为新凭证');
      assert.ok(events.slice(eventsBeforeRefresh).some((e) => e?.type === 'cgui:cu-grant-token' && e?.detail?.ok === true), '刷新后再次派发就绪事件');
      assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), rotatedToken, '刷新后的新值进入缓存');
      assert.equal(invokeCalls, 2, '新值缓存后 load 不再 invoke');
      await wrapped('/api/computer-use/status');
      assert.equal(new Headers(calls[calls.length - 1].init.headers).get('X-CGUI-Grant-Token'), rotatedToken, '后续 fetch 补的是新凭证');
      // 刷新失败不清掉已有凭证,且不缓存失败结果(下次可重试)
      currentToken = '';
      assert.equal(await tokenMod.refreshCuGrantTokenFromTauri(), '', '原生命令失败返回空串');
      assert.equal(tokenMod.getCuGrantToken(), rotatedToken, '刷新失败保留已有凭证');
      currentToken = rotatedToken;
      assert.equal(await tokenMod.loadCuGrantTokenFromTauri(), rotatedToken, '失败后下次 load 可重试');
    } finally {
      if (savedWin) Object.defineProperty(globalThis, 'window', savedWin); else delete globalThis.window;
      if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc); else delete globalThis.document;
    }
  }

  const wsSrc = fs.readFileSync(path.join(ROOT, 'client/src/hooks/useWebSocket.js'), 'utf8');
  assert.match(wsSrc, /ws\.onopen = \(\) => \{[\s\S]{0,400}?loadCuGrantTokenFromTauri\(\)/);
  assert.ok(wsSrc.includes("import { setCuGrantToken, loadCuGrantTokenFromTauri, refreshCuGrantTokenFromTauri } from '../utils/cuGrantToken.js'"));
  assert.match(wsSrc, /await refreshCuGrantTokenFromTauri\(\);[\s\S]{0,400}?new WebSocket\(/, 'useWebSocket 每次建连前强制重新读取窗口凭证(后端重启换凭证后跟上)');
  const termSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/TerminalPanel.jsx'), 'utf8');
  assert.ok(termSrc.includes("import { refreshCuGrantTokenFromTauri } from '../utils/cuGrantToken.js'"));
  assert.match(termSrc, /await refreshCuGrantTokenFromTauri\(\);[\s\S]{0,400}?new WebSocket\(/, 'TerminalPanel 建连前强制重新读取窗口凭证');
  assert.ok(wsSrc.includes("case 'cu:grant-token':"), '非 Tauri 宿主靠 WS 帧仍保留');
  assert.match(wsSrc, /case 'cu:grant-token':\s*(\/\/[^\n]*\n\s*)*setCuGrantToken\(data\.token\);/);
  const appSrc = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes("import { loadCuGrantTokenFromTauri } from './utils/cuGrantToken.js'"));
  assert.match(appSrc, /useEffect\(\(\) => \{ void loadCuGrantTokenFromTauri\(\); \}, \[\]\)/);
  const panelSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/MCPPanel.jsx'), 'utf8');
  assert.ok(panelSrc.includes("import { getCuGrantToken } from '../utils/cuGrantToken.js'"));
  assert.ok(panelSrc.includes("headers['X-CGUI-Grant-Token'] = token"));
  assert.equal([...panelSrc.matchAll(/fetch\('\/api\/computer-use\/enable',\s*\{[\s\S]{0,160}?headers:\s*cuGrantHeaders\(/g)].length, 3, '三处 enable fetch 均带凭证头');
  assert.match(panelSrc, /fetch\('\/api\/computer-use\/doctor',\s*\{\s*method:\s*'POST',\s*headers:\s*cuGrantHeaders\(\)/);
  const cardSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/CuAccessCard.jsx'), 'utf8');
  assert.ok(cardSrc.includes('/api/computer-use/access/pending?sessionId=${encodeURIComponent(sid)}'));
  assert.ok(cardSrc.includes("headers['X-CGUI-Grant-Token'] = token"));
  assert.ok(cardSrc.includes('\\p{Cf}'), 'reasonShown 做同等清洗');
  assert.ok(cardSrc.includes("window.addEventListener('cgui:cu-grant-token', onReconnect)"), '凭证就绪后补拉待决列表');
  assert.ok(cardSrc.includes("window.removeEventListener('cgui:cu-grant-token', onReconnect)"));
  const docsSrc = fs.readFileSync(path.join(ROOT, 'docs/computer-use.md'), 'utf8');
  assert.ok(docsSrc.includes('安全机制与边界'));
  assert.equal(docsSrc.includes('X-CGUI-Grant-Token'), false, '文档不得出现大写请求头字面量(旧验收约束)');
  assert.equal(docsSrc.includes('cu:grant-token'), false, '文档不得出现 WS 帧类型字面量(旧验收约束)');
  assert.ok(docsSrc.includes('8.3 短名') && docsSrc.includes('UNC'));
});

// ── 6b. 窗口凭证门(window-gate.js)纯函数与中间件 ────────────────────────────
await check('H06b', 'window-gate:isAuthExemptPath 最小放行集;windowCredentialOk 认头/Cookie/查询参数;中间件仅 Tauri 本机生效', async () => {
  const gate = await importFile('server/computer-use/window-gate.js');
  assert.equal(gate.isAuthExemptPath('/api/login'), true);
  assert.equal(gate.isAuthExemptPath('/api/auth-status'), true);
  assert.equal(gate.isAuthExemptPath('/api/health'), true);
  assert.equal(gate.isAuthExemptPath('/api/bots/available'), true, '桌面外壳探测本地 bot 路由用(只返回布尔值)');
  assert.equal(gate.isAuthExemptPath('/API/LOGIN/'), true, '与 Express 同样大小写不敏感、容尾斜杠');
  for (const p of ['/api/computer-use/status', '/api/files/read', '/api/healthz', '/api/login/x', '/api/bots/restart', '/api/bots/stop', '/api/bots/available/x', '/api', '', null]) {
    assert.equal(gate.isAuthExemptPath(p), false, `${p} 不应放行`);
  }
  const token = grantMod.getGrantToken();
  const reqOf = (o = {}) => ({ headers: o.headers || {}, url: o.url || '/api/computer-use/status', originalUrl: o.originalUrl });
  assert.equal(gate.windowCredentialOk(reqOf({ headers: { 'x-cgui-grant-token': token } })), true, '请求头凭证');
  assert.equal(gate.windowCredentialOk(reqOf({ headers: { cookie: `a=1; cgui_wt=${token}; b=2` } })), true, 'Cookie 凭证');
  assert.equal(gate.windowCredentialOk(reqOf({ url: `/api/computer-use/status?wt=${token}` })), true, '查询参数凭证');
  assert.equal(gate.windowCredentialOk(reqOf({ headers: { 'x-cgui-grant-token': 'f'.repeat(64) } })), false, '错 token 拒绝');
  assert.equal(gate.windowCredentialOk(reqOf({ headers: { cookie: 'cgui_wt=bad; other=%zz' } })), false, '畸形 Cookie 不抛');
  assert.equal(gate.windowCredentialOk(reqOf({ headers: { 'x-cgui-grant-token': [token, token] } })), false, '重复头拼数组不认');
  assert.equal(gate.windowCredentialOk(reqOf({ url: `/api/computer-use/status?wt=${'0'.repeat(64)}` })), false);

  let mw = null;
  gate.installWindowGate({ use(fn) { mw = fn; } });
  assert.equal(typeof mw, 'function');
  const run = (req, env) => {
    const prev = process.env.CGUI_TAURI;
    if (env === undefined) delete process.env.CGUI_TAURI; else process.env.CGUI_TAURI = env;
    try {
      let nextCalled = false;
      let out = null;
      const res = { status(s) { out = { status: s, body: null }; return res; }, json(b) { out.body = b; return res; } };
      mw({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:6677' }, ...req, path: req.path }, res, () => { nextCalled = true; });
      return { nextCalled, out };
    } finally {
      if (prev === undefined) delete process.env.CGUI_TAURI; else process.env.CGUI_TAURI = prev;
    }
  };
  // 非 Tauri 宿主:原样放行
  assert.equal(run({ path: '/api/computer-use/status' }, undefined).nextCalled, true, '非 Tauri 不设门');
  // Tauri 本机:无凭证 403 窗口拒绝;带凭证/豁免路径/静态页面放行
  const denied = run({ path: '/api/computer-use/status' }, '1');
  assert.equal(denied.nextCalled, false);
  assert.equal(denied.out.status, 403);
  CU_WINDOW_FORBIDDEN_BODY(denied.out.body);
  assert.equal(run({ path: '/api/computer-use/status', headers: { host: '127.0.0.1:6677', cookie: `cgui_wt=${token}` } }, '1').nextCalled, true);
  assert.equal(run({ path: '/api/health' }, '1').nextCalled, true);
  assert.equal(run({ path: '/api/login' }, '1').nextCalled, true);
  assert.equal(run({ path: '/api/bots/available' }, '1').nextCalled, true, '外壳探测本地路由的端点放行');
  assert.equal(run({ path: '/api/bots/restart' }, '1').nextCalled, false, 'bot 控制端点仍需窗口凭证');
  assert.equal(run({ path: '/index.html' }, '1').nextCalled, true, '静态页面放行');
  // 非回环(来自 LAN/隧道):不归窗口门管,继续走密码闸
  {
    const prev = process.env.CGUI_TAURI; process.env.CGUI_TAURI = '1';
    try {
      let nextCalled = false;
      mw({ socket: { remoteAddress: '192.168.1.20' }, headers: { host: '127.0.0.1:6677' }, path: '/api/computer-use/status', url: '/api/computer-use/status' }, null, () => { nextCalled = true; });
      assert.equal(nextCalled, true, '远程请求不由窗口门拒绝');
    } finally { if (prev === undefined) delete process.env.CGUI_TAURI; else process.env.CGUI_TAURI = prev; }
  }
});

// ── 7. 隔离后端黑盒:WS、panel-token、管理端点凭证 ───────────────────────────
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN, { recursive: true });
fs.writeFileSync(path.join(BIN, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.296 (Claude Code)";;\n  --help) echo "Usage: claude [options]";;\nesac\nexit 0\n');
fs.writeFileSync(path.join(BIN, 'npm'), '#!/bin/sh\necho ""\nexit 0\n');
if (POSIX) { fs.chmodSync(path.join(BIN, 'claude'), 0o755); fs.chmodSync(path.join(BIN, 'npm'), 0o755); }
const PRELOAD = pathToFileURL(path.join(ROOT, 'tests/unit/q8-helpers/cu-preload.mjs')).href;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function makeHome(name) {
  const home = path.join(TMP, name);
  for (const d of [path.join(home, '.claude'), path.join(home, '.claude', 'sessions'), path.join(home, '.claude-gui')]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  return home;
}

async function startBackend({ home, tauri }) {
  const port = await freePort();
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'CGUI_TAURI' || k === 'CU_TEST_HOME' || k === 'CCGUI_CUA_DRIVER' || /^(ANTHROPIC_|CLAUDE_CODE_|CUA_)/.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CU_TEST_HOME: home, PORT: String(port), HOST: '127.0.0.1',
    PATH: `${BIN}:/usr/bin:/bin:/usr/sbin:/sbin`, CGUI_DISABLE_FILE_WATCHER: '1', CGUI_OPEN_BROWSER: '0',
    CCGUI_CUA_DRIVER: path.join(TMP, 'no-such-driver-absolute'),
  });
  if (tauri) env.CGUI_TAURI = '1';
  const child = spawn(process.execPath, ['--import', PRELOAD, path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { err += d.toString(); });
  const deadline = Date.now() + 20000;
  for (;;) {
    if (out.includes('cc-gui server READY')) break;
    if (child.exitCode !== null) throw new Error(`后端提前退出 code=${child.exitCode}: ${err.slice(-400)}`);
    if (Date.now() > deadline) { try { child.kill('SIGKILL'); } catch { /* ignore */ } throw new Error(`后端启动超时: ${err.slice(-400)}`); }
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    child, port, base: `http://127.0.0.1:${port}`,
    logs: () => ({ out, err }),
    async stop() {
      if (child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const end = Date.now() + 4000;
      while (child.exitCode === null && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } await new Promise((r) => setTimeout(r, 150)); }
    },
  };
}

async function api(base, method, p, { body, token, cookie, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['x-cgui-grant-token'] = token;
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + p, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, body: json, text };
}

function observeWs(base, waitMs, stopOnToken = false, { headers = null, query = '' } = {}) {
  const wsBase = base.replace(/^http/, 'ws');
  return new Promise((resolve) => {
    const frames = [];
    let done = false;
    let opened = false;
    let status = null;
    let ws;
    const finish = (op, st) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws?.terminate(); } catch { /* ignore */ }
      resolve({ frames, opened: op, status: st === undefined ? status : st });
    };
    const timer = setTimeout(() => finish(opened), waitMs + 4000);
    try {
      ws = new WebSocket(`${wsBase}/ws${query}`, { origin: base, ...(headers ? { headers } : {}) });
    } catch (e) { resolve({ frames, opened: false, status: null, error: String(e) }); return; }
    ws.on('unexpected-response', (_req, res) => { status = res.statusCode; finish(false, status); });
    ws.on('open', () => {
      opened = true;
      if (stopOnToken) return;
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
      setTimeout(() => finish(true), waitMs);
    });
    ws.on('message', (d) => {
      let j;
      try { j = JSON.parse(d.toString()); } catch { return; }
      frames.push(j);
      if (stopOnToken && j?.type === 'cu:grant-token') finish(true);
    });
    ws.on('error', () => { if (!opened) finish(false); });
    ws.on('close', () => { if (!opened) finish(false); });
  });
}

await check('H07', '隔离后端(CGUI_TAURI=1):窗口凭证门挡住无凭证 HTTP/WS;头/Cookie/查询参数通过;终端 WS 无凭证被拒;管理端点仍需面板凭证', async () => {
  const home = makeHome('tauri-home');
  // 模拟上次被强杀/崩溃残留的旧 panel-token:启动时应先清除再写入本次新凭证
  const staleTokenFile = path.join(home, '.claude-gui', 'cu-runtime', 'panel-token');
  fs.mkdirSync(path.dirname(staleTokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(staleTokenFile, `${'a'.repeat(64)}\n`, { mode: 0o600 });
  const backend = await startBackend({ home, tauri: true });
  try {
    const tokenFile = path.join(home, '.claude-gui', 'cu-runtime', 'panel-token');
    assert.equal(fs.existsSync(tokenFile), true, 'Tauri 启动应写入 panel-token');
    const raw = fs.readFileSync(tokenFile, 'utf8');
    const token = raw.trim();
    assert.match(raw, /^[0-9a-f]{64}\n$/, 'panel-token 内容为 64 位 hex 加换行');
    assert.notEqual(token, 'a'.repeat(64), '启动应先清除/覆盖上次残留的旧凭证');
    if (POSIX) assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    const plainFile = path.join(home, 'plain-note.txt');
    fs.writeFileSync(plainFile, 'hello-r250');
    const plainApi = `/api/files/read?path=${encodeURIComponent(plainFile)}`;

    // 健康检查、登录页所需接口与静态页面外壳放行
    const health = await api(backend.base, 'GET', '/api/health');
    assert.equal(health.status, 200, '健康检查始终放行');
    assert.equal(health.body?.ok, true);
    const authStatus = await api(backend.base, 'GET', '/api/auth-status');
    assert.equal(authStatus.status, 200, '登录页判定接口放行');
    const staticPage = await api(backend.base, 'GET', '/');
    assert.notEqual(staticPage.status, 403, '静态页面外壳放行(200 或未构建时 404)');

    // 无凭证:/api/* 一律 403 CU_WINDOW_FORBIDDEN
    const noCredStatus = await api(backend.base, 'GET', '/api/computer-use/status');
    assert.equal(noCredStatus.status, 403);
    CU_WINDOW_FORBIDDEN_BODY(noCredStatus.body);
    const noCredRead = await api(backend.base, 'GET', plainApi);
    assert.equal(noCredRead.status, 403);
    CU_WINDOW_FORBIDDEN_BODY(noCredRead.body);
    assert.equal(noCredRead.text.includes('hello-r250'), false, '拒绝响应不得含文件内容');
    const noCredEnable = await api(backend.base, 'POST', '/api/computer-use/enable', { body: { thirdPartyLoad: false } });
    assert.equal(noCredEnable.status, 403, '无凭证 enable 被窗口门拒绝(不需要带 token)');
    CU_WINDOW_FORBIDDEN_BODY(noCredEnable.body);
    const noCredPending = await api(backend.base, 'GET', '/api/computer-use/access/pending');
    assert.equal(noCredPending.status, 403);
    CU_WINDOW_FORBIDDEN_BODY(noCredPending.body);

    // 错凭证(头 / Cookie)同样被窗口门拒绝
    const badHeader = await api(backend.base, 'GET', '/api/computer-use/status', { token: 'f'.repeat(64) });
    assert.equal(badHeader.status, 403);
    CU_WINDOW_FORBIDDEN_BODY(badHeader.body);
    const badCookie = await api(backend.base, 'GET', '/api/computer-use/status', { cookie: `cgui_wt=${'f'.repeat(64)}` });
    assert.equal(badCookie.status, 403);
    CU_WINDOW_FORBIDDEN_BODY(badCookie.body);

    // 带凭证:请求头 / Cookie / 查询参数三种形态都通过窗口门
    for (const [label, opt] of [
      ['header', { token }],
      ['cookie', { cookie: `cgui_wt=${token}` }],
      ['query', {}],
    ]) {
      const p = label === 'query' ? `/api/computer-use/status?wt=${token}` : '/api/computer-use/status';
      const r = await api(backend.base, 'GET', p, opt);
      assert.equal(r.status, 200, `${label} 凭证应通过窗口门: ${r.text.slice(0, 160)}`);
      assert.notEqual(r.body?.code, 'CU_WINDOW_FORBIDDEN');
      assert.equal(r.body?.ok === false && r.body?.code === 'CU_GRANT_FORBIDDEN', false);
    }
    const readCookie = await api(backend.base, 'GET', plainApi, { cookie: `cgui_wt=${token}` });
    assert.equal(readCookie.status, 200, `Cookie 凭证读普通文件应通过: ${readCookie.text.slice(0, 160)}`);
    assert.equal(readCookie.body?.content, 'hello-r250');
    const readHeader = await api(backend.base, 'GET', plainApi, { token });
    assert.equal(readHeader.status, 200);
    assert.equal(readHeader.body?.content, 'hello-r250');

    // 窗口凭证通过(Cookie)但管理端点缺面板凭证请求头 → 仍按路由级 CU_GRANT_FORBIDDEN 拒绝
    const cookieOnlyEnable = await api(backend.base, 'POST', '/api/computer-use/enable', { body: { thirdPartyLoad: false }, cookie: `cgui_wt=${token}` });
    assert.equal(cookieOnlyEnable.status, 403);
    GRANT_FORBIDDEN_BODY(cookieOnlyEnable.body);
    const cookieOnlyDoctor = await api(backend.base, 'POST', '/api/computer-use/doctor', { body: {}, cookie: `cgui_wt=${token}` });
    assert.equal(cookieOnlyDoctor.status, 403);
    GRANT_FORBIDDEN_BODY(cookieOnlyDoctor.body);
    const cookieOnlyRestart = await api(backend.base, 'POST', '/api/computer-use/runtime/restart-all', { body: {}, cookie: `cgui_wt=${token}` });
    assert.equal(cookieOnlyRestart.status, 403);
    GRANT_FORBIDDEN_BODY(cookieOnlyRestart.body);
    const cookieOnlyPending = await api(backend.base, 'GET', '/api/computer-use/access/pending', { cookie: `cgui_wt=${token}` });
    assert.equal(cookieOnlyPending.status, 403);
    GRANT_FORBIDDEN_BODY(cookieOnlyPending.body);

    // 带面板凭证请求头:窗口门与路由级凭证同时通过
    const okEnable = await api(backend.base, 'POST', '/api/computer-use/enable', { body: { thirdPartyLoad: false }, token });
    assert.equal(okEnable.status, 200, `带凭证 enable 应通过: ${okEnable.text}`);
    assert.equal(okEnable.body?.ok, true);
    assert.equal(okEnable.body?.thirdPartyLoad, false);
    const okPending = await api(backend.base, 'GET', '/api/computer-use/access/pending', { token });
    assert.equal(okPending.status, 200);
    assert.ok(Array.isArray(okPending.body?.requests));
    const okDoctor = await api(backend.base, 'POST', '/api/computer-use/doctor', { body: {}, token });
    assert.equal(okDoctor.status === 403 && okDoctor.body?.code === 'CU_GRANT_FORBIDDEN', false, '带凭证 doctor 不得是凭证拒绝');
    assert.equal(okDoctor.status, 200, `doctor 业务结果: ${okDoctor.text}`);
    const okRestart = await api(backend.base, 'POST', '/api/computer-use/runtime/restart-all', { body: {}, token });
    assert.equal(okRestart.status === 403 && okRestart.body?.code === 'CU_GRANT_FORBIDDEN', false);
    assert.equal(okRestart.status, 200, `restart-all: ${okRestart.text}`);

    // WS:无凭证(或错凭证)握手被拒;带 Cookie 或 ?wt= 握手成功并可收帧;Tauri 宿主仍不经 WS 下发凭证。
    // 终端面板的第二条 WS 连接同样受此握手门保护:无凭证连不上,term-open 等终端控制帧不可达。
    const wsReject = await observeWs(backend.base, 300);
    assert.equal(wsReject.opened, false, '无凭证 WS 握手应被拒');
    assert.notEqual(wsReject.status, 101);
    const wsRejectBad = await observeWs(backend.base, 300, false, { headers: { Cookie: `cgui_wt=${'f'.repeat(64)}` } });
    assert.equal(wsRejectBad.opened, false, '错 Cookie 的 WS 握手应被拒');
    const wsCookie = await observeWs(backend.base, 400, false, { headers: { Cookie: `cgui_wt=${token}` } });
    assert.equal(wsCookie.opened, true, '带 Cookie 的 WS 握手应成功');
    assert.ok(wsCookie.frames.some((f) => f?.type === 'pong'), '带凭证 WS 应能收发帧(ping→pong)');
    assert.equal(wsCookie.frames.filter((f) => f?.type === 'cu:grant-token').length, 0, 'Tauri 宿主下不得经 WS 下发凭证');
    const wsQuery = await observeWs(backend.base, 400, false, { query: `?wt=${token}` });
    assert.equal(wsQuery.opened, true, '带 ?wt= 的 WS 握手应成功');
    assert.ok(wsQuery.frames.some((f) => f?.type === 'pong'), '?wt= 凭证 WS 应能收发帧');
    const wsHeader = await observeWs(backend.base, 400, false, { headers: { 'x-cgui-grant-token': token } });
    assert.equal(wsHeader.opened, true, '带请求头的 WS 握手应成功');

    const logs = backend.logs();
    assert.equal(`${logs.out}\n${logs.err}`.includes(token), false, '凭证值不得出现在服务日志');

    // 通用文件接口不得读出/列举电脑操控运行目录(panel-token、grants 等);整棵 cu-runtime 子树一律 403(带窗口凭证后仍生效)。
    const rtDir = path.dirname(tokenFile);
    const readTok = await api(backend.base, 'GET', `/api/files/read?path=${encodeURIComponent(tokenFile)}`, { token });
    assert.equal(readTok.status, 403, `files/read 不得读出 panel-token: ${readTok.text.slice(0, 160)}`);
    assert.equal(readTok.text.includes(token), false, '响应不得含凭证');
    const readTokRaw = await api(backend.base, 'GET', `/api/files/read?raw=1&path=${encodeURIComponent(tokenFile)}`, { token });
    assert.equal(readTokRaw.status, 403, 'raw 读同样拒绝');
    assert.equal(readTokRaw.text.includes(token), false, 'raw 响应不得含凭证');
    const listRt = await api(backend.base, 'GET', `/api/files/list?path=${encodeURIComponent(rtDir)}`, { token });
    assert.equal(listRt.status, 403, 'files/list 不得列出 cu-runtime 目录');
    const searchRt = await api(backend.base, 'GET', `/api/files/search?cwd=${encodeURIComponent(rtDir)}&q=panel`, { token });
    assert.equal(searchRt.status, 403, 'files/search 不得搜索 cu-runtime 目录');
    // 大小写变体:大小写不敏感文件系统(macOS/Windows)上也不得读出;Linux 上路径解析失败同样非 200。
    const upper = tokenFile.replace(/\.claude-gui([\\/])cu-runtime([\\/])panel-token$/, '.CLAUDE-GUI$1CU-RUNTIME$2panel-token');
    const readUpper = await api(backend.base, 'GET', `/api/files/read?path=${encodeURIComponent(upper)}`, { token });
    assert.notEqual(readUpper.status, 200, '大小写变体不得读出 panel-token');
    assert.equal(readUpper.text.includes(token), false, '大小写变体响应不得含凭证');
  } finally { await backend.stop(); }
  // 后端经 SIGTERM 正常退出时应删除 panel-token(退出清理任务)。
  assert.equal(fs.existsSync(path.join(home, '.claude-gui', 'cu-runtime', 'panel-token')), false, '后端退出应删除 panel-token');
});

await check('H08', '隔离后端(非 Tauri):WS 仍下发 cu:grant-token;不写 panel-token;管理端点无凭证放行', async () => {
  const home = makeHome('plain-home');
  const backend = await startBackend({ home, tauri: false });
  try {
    assert.equal(fs.existsSync(path.join(home, '.claude-gui', 'cu-runtime', 'panel-token')), false, '非 Tauri 不写 panel-token');
    const wsRes = await observeWs(backend.base, 4000, true);
    const frame = wsRes.frames.find((f) => f?.type === 'cu:grant-token');
    assert.ok(frame && typeof frame.token === 'string' && /^[0-9a-f]{64}$/.test(frame.token), '非 Tauri 宿主仍经 WS 下发 64 位 hex 凭证');
    const enable = await api(backend.base, 'POST', '/api/computer-use/enable', { body: { thirdPartyLoad: false } });
    assert.equal(enable.status, 200, `非 Tauri 无凭证 enable 放行: ${enable.text}`);
    const pending = await api(backend.base, 'GET', '/api/computer-use/access/pending');
    assert.equal(pending.status, 200);
    const doctor = await api(backend.base, 'POST', '/api/computer-use/doctor', { body: {} });
    assert.notEqual(doctor.status === 403 && doctor.body?.code === 'CU_GRANT_FORBIDDEN', true, '非 Tauri 无凭证 doctor 不得凭证拒绝');
  } finally { await backend.stop(); }
});

// ── 8. 待决列表 sessionId 过滤 + Tauri 凭证(路由级) ─────────────────────────
await check('H09', '路由级 pending:sessionId 过滤;Tauri 模式凭证 403/200', async () => {
  const prevTauri = process.env.CGUI_TAURI;
  process.env.CGUI_TAURI = '1';
  const express = (await import('express')).default;
  const routeMod = await importFile('server/routes/computer-use-access.js');
  const accessMod = await importFile('server/computer-use/cu-access.js');
  accessMod.setCuAccessServiceForTests({
    listPending: (sid) => {
      const all = [{ id: 'a', sessionId: 's1' }, { id: 'b', sessionId: 's2' }];
      return sid ? all.filter((x) => x.sessionId === sid) : all;
    },
  });
  const app = express();
  app.use('/api', routeMod.default);
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const token = grantMod.getGrantToken();
    const noTok = await api(base, 'GET', '/api/computer-use/access/pending');
    assert.equal(noTok.status, 403);
    GRANT_FORBIDDEN_BODY(noTok.body);
    const all = await api(base, 'GET', '/api/computer-use/access/pending', { token });
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.requests.map((r) => r.id), ['a', 'b']);
    const one = await api(base, 'GET', '/api/computer-use/access/pending?sessionId=s1', { token });
    assert.equal(one.status, 200);
    assert.deepEqual(one.body.requests.map((r) => r.id), ['a']);
    const empty = await api(base, 'GET', '/api/computer-use/access/pending?sessionId=', { token });
    assert.deepEqual(empty.body.requests.map((r) => r.id), ['a', 'b']);
  } finally {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise((resolve) => { try { srv.close(() => resolve()); } catch { resolve(); } });
    accessMod.setCuAccessServiceForTests(null);
    if (prevTauri === undefined) delete process.env.CGUI_TAURI; else process.env.CGUI_TAURI = prevTauri;
  }
});

console.log(`\ncheck-r250-cu-grant-host: ${passed} passed, ${failed} failed`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(failed ? 1 : 0);
