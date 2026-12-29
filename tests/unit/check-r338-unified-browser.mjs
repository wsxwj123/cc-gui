// r338 白盒单元测试：受管浏览器残留锁解析与零误杀边界、URL/根点/IPv6/6to4/特权端口安全拦截、
// CGBF 24B 二进制帧编码与 key.commands 白名单、面板 17→16 合并迁移与双引擎前端路由器守卫。
// Run: node tests/unit/check-r338-unified-browser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parsePosixSingletonLockTarget,
  parseQuotedCommandLine,
  matchesProfileDirInPosixArgs,
  matchesProfileDirInArgv,
  parseLinuxProcStatStartTime,
  parseLinuxProcNetTcp,
  isWinProcessCreatedAfterSpawn,
  assertSafeProfileDirectory,
  cleanupProfileLockFiles,
} from '../../server/services/managed-browser-lock.js';
import {
  validateUrlSyntax,
  checkTargetUrl,
  parseIpv4Flexible,
  classifyIpAddress,
  isIpKindBlockedForTarget,
  isLoopbackPortBlocked,
  defaultPortForProtocol,
} from '../../server/utils/managed-browser-guard.js';
import {
  encodeCgbfFrame,
  ALLOWED_KEY_COMMANDS,
  issueCanvasTicket,
  clearAllCanvasTickets,
} from '../../server/services/managed-browser-canvas-ws.js';
import { collectDynamicProtectedPorts } from '../../server/services/managed-browser-controller.js';
import {
  PANEL_MAP_ORDER,
  TOOL_PANEL_IDS,
  MAX_PINNED_PANELS,
  STORAGE_KEY_PINNED_PANELS,
  STORAGE_KEY_PANEL_WIDTHS,
  normalizePanelId,
  sanitizePinnedPanels,
  readPinnedPanels,
  sanitizePanelWidths,
  readPanelWidths,
  readUnifiedRightPanelWidth,
  canExpandPanelToMain,
} from '../../client/src/utils/layoutBudget.js';
import {
  classifyBrowserUrl,
  normalizeUnifiedBrowserInput,
  isValidOpenBrowserMode,
} from '../../client/src/utils/browserUrlRouter.js';
import {
  enqueueBrowserOpenRequest,
  shiftBrowserOpenRequest,
  peekBrowserOpenQueueLength,
  setManagedCanvasPendingAnnotationsCount,
  hasAnyPendingBrowserAnnotations,
} from '../../client/src/utils/browserOpenQueue.js';

let pass = 0;
let fail = 0;

async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${err?.stack || err}`);
  }
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

console.log('=== check-r338-unified-browser ===');

await check('1. POSIX SingletonLock 含连字符主机名按最后一个 - 解析，非法格式返回 null', () => {
  assert.deepEqual(parsePosixSingletonLockTarget('my-mac-studio.local-48219'), {
    lockHost: 'my-mac-studio.local',
    pid: 48219,
  });
  assert.equal(parsePosixSingletonLockTarget('nohyphen'), null);
  assert.equal(parsePosixSingletonLockTarget('host-0'), null);
  assert.equal(parsePosixSingletonLockTarget('host-'), null);
  assert.equal(parsePosixSingletonLockTarget('host-12abc'), null);
  assert.equal(parsePosixSingletonLockTarget('-123'), null);
});

await check('2. 含空格路径与兄弟目录前缀零误杀（POSIX args + Linux/Windows argv 词法解析）', () => {
  const dir = '/Users/alice/My Work/chrome profile';
  const sibling = '/Users/alice/My Work/chrome profile-other';
  const child = '/Users/alice/My Work/chrome profile/sub';

  assert.equal(
    matchesProfileDirInPosixArgs(`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${dir} --headless=new`, dir),
    true,
  );
  assert.equal(
    matchesProfileDirInPosixArgs(`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${sibling} --headless=new`, dir),
    false,
    '兄弟目录 <profileDir>-other 绝不可误匹配',
  );
  assert.equal(
    matchesProfileDirInPosixArgs(`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${child} --headless=new`, dir),
    false,
    '子目录绝不可误匹配',
  );
  assert.equal(
    matchesProfileDirInPosixArgs(`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer --user-data-dir=${dir}`, dir),
    false,
    '带 --type= 的子进程不得视作主浏览器进程',
  );

  // Windows 双引号命令行词法解析（含大小写不敏感匹配）
  const winCmd = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Users\\Alice Smith\\profile" --headless=new`;
  const tokens = parseQuotedCommandLine(winCmd);
  assert.equal(tokens.length, 3);
  assert.equal(matchesProfileDirInArgv(tokens, 'C:\\Users\\Alice Smith\\profile', { platform: 'win32' }), true);
  assert.equal(matchesProfileDirInArgv(tokens, 'c:\\users\\alice smith\\PROFILE', { platform: 'win32' }), true);
  assert.equal(matchesProfileDirInArgv(tokens, 'C:\\Users\\Alice Smith\\profile-other', { platform: 'win32' }), false);
  assert.equal(matchesProfileDirInArgv(['chrome', '--type=gpu-process', '--user-data-dir=C:\\p'], 'C:\\p', { platform: 'win32' }), false);
});

await check('3. Linux /proc/<pid>/stat（含空格与右括号进程名）与 /proc/net/tcp + tcp6 解析', () => {
  const statLine = '12345 (Google Chrome (1)) S 1 12345 12345 0 -1 4194304 100 0 0 0 10 2 0 0 20 0 12 0 987654321 10000 500';
  assert.equal(parseLinuxProcStatStartTime(statLine), '987654321');
  assert.equal(parseLinuxProcStatStartTime('invalid'), '');

  // 127.0.0.1:9222 -> 0100007F:2406, LISTEN=0A
  const tcp4 = '  sl  local_address rem_address   st\n   0: 0100007F:2406 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 55123 1';
  const r4 = parseLinuxProcNetTcp(tcp4, 9222, false);
  assert.equal(r4.sawIpv4, true);
  assert.equal(r4.sawNonLoopback, false);
  assert.equal(r4.inodes.has('55123'), true);

  // ::1:9222 -> 00000000000000000000000001000000:2406
  const tcp6 = '  sl local_address rem_address st\n   0: 00000000000000000000000001000000:2406 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 66234 1';
  const r6 = parseLinuxProcNetTcp(tcp6, 9222, true);
  assert.equal(r6.sawIpv6Pure, true);
  assert.equal(r6.sawNonLoopback, false);
  assert.equal(r6.inodes.has('66234'), true);

  assert.equal(isWinProcessCreatedAfterSpawn(Date.UTC(2026, 0, 1, 0, 0, 11), Date.UTC(2026, 0, 1, 0, 0, 10)), true);
  assert.equal(isWinProcessCreatedAfterSpawn(Date.UTC(2026, 0, 1, 0, 0, 0), Date.UTC(2026, 0, 1, 0, 0, 30)), false);
  assert.equal(isWinProcessCreatedAfterSpawn(NaN, Date.UTC(2026, 0, 1, 0, 0, 10)), false);
});

await check('4. 目录防软链校验与锁文件白名单清理（拒删目录与非白名单业务文件）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r338-lock-'));
  try {
    const profileDir = path.join(root, 'my profile dir');
    fs.mkdirSync(profileDir, { recursive: true });
    assertSafeProfileDirectory(profileDir);

    // 创建白名单锁文件 + 业务 Cookies 文件
    fs.symlinkSync('fake-host-999999', path.join(profileDir, 'SingletonLock'));
    fs.writeFileSync(path.join(profileDir, 'SingletonCookie'), '');
    fs.writeFileSync(path.join(profileDir, 'SingletonSocket'), '');
    fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '9222\n/devtools/browser/abc\n');
    fs.writeFileSync(path.join(profileDir, 'Cookies'), 'KEEP_ME');

    cleanupProfileLockFiles(profileDir);
    for (const f of ['DevToolsActivePort', 'SingletonCookie', 'SingletonLock', 'SingletonSocket']) {
      assert.equal(fs.existsSync(path.join(profileDir, f)), false, `${f} 须被清理`);
    }
    assert.equal(fs.readFileSync(path.join(profileDir, 'Cookies'), 'utf8'), 'KEEP_ME', '绝不可误删非白名单资料文件');

    // 若 SingletonLock 变成普通文件或目录 -> 必须拒绝并报 409 MB_PROFILE_LOCK_CONFLICT
    fs.writeFileSync(path.join(profileDir, 'SingletonLock'), 'not-a-symlink');
    assert.throws(
      () => cleanupProfileLockFiles(profileDir),
      (err) => err?.code === 'MB_PROFILE_LOCK_CONFLICT' && err?.status === 409,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await check('5. URL 安全守卫：尾随根点、连续点/空标签、0.0.0.0/8、[::]、6to4、IPv4-mapped 与回环特权端口', async () => {
  assert.equal(defaultPortForProtocol('http:'), 80);
  assert.equal(defaultPortForProtocol('https:'), 443);

  // 连续点与空标签拒收
  assert.equal(parseIpv4Flexible('127..0.1'), null);
  assert.equal(parseIpv4Flexible('.127.0.0.1'), null);
  assert.equal(validateUrlSyntax('http://localhost../').ok, false);
  assert.equal(validateUrlSyntax('http://.localhost/').ok, false);

  // 尾随根点剥离后仍按回环端口拦截
  for (const blocked of [
    'http://localhost.:22/',
    'http://127.0.0.1.:6677/',
    'http://127.0.0.2:443/',
    'http://0177.0.0.1:22/',
    'http://0x7f000001:443/',
    'http://[::ffff:127.0.0.1]:22/',
    'http://[2002:7f00:0001::1]:22/',
    'http://0.0.0.0:8080/',
    'http://[::]:8080/',
    'http://169.254.169.254/latest/meta-data/',
  ]) {
    const res = await checkTargetUrl(blocked, { lookupFn: async () => [{ address: '127.0.0.1', family: 4 }] });
    assert.equal(res.ok, false, `预期被拦截: ${blocked}`);
    assert.equal(res.code, 'MB_TARGET_FORBIDDEN', `预期 MB_TARGET_FORBIDDEN: ${blocked} (实际 ${res.code})`);
  }

  // 未指定地址与元数据全端口硬拦截
  assert.equal(classifyIpAddress('0.0.0.0'), 'unspecified');
  assert.equal(classifyIpAddress('::'), 'unspecified');
  assert.equal(classifyIpAddress('2002:a9fe:a9fe::1'), 'metadata');
  assert.equal(isIpKindBlockedForTarget('unspecified'), true);
  assert.equal(isIpKindBlockedForTarget('metadata'), true);

  // 协议默认端口（http:80, https:443）与高位非受保护端口合法放行
  assert.equal(isLoopbackPortBlocked(80, 'http:', new Set([6677])), false);
  assert.equal(isLoopbackPortBlocked(443, 'http:', new Set([6677])), true);
  assert.equal(isLoopbackPortBlocked(443, 'https:', new Set([6677])), false);
  assert.equal(isLoopbackPortBlocked(80, 'https:', new Set([6677])), true);
  const okRes = await checkTargetUrl('http://app.localhost:5173/path', {
    extraProtectedPorts: [9222],
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.port, 5173);
  const dynBlocked = await checkTargetUrl('http://127.0.0.1:9222/json', {
    extraProtectedPorts: [9222],
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.equal(dynBlocked.ok, false);
  assert.equal(dynBlocked.code, 'MB_TARGET_FORBIDDEN');
});

await check('6. CGBF 24 字节小端二进制帧头编码与 12 项 key.commands 白名单', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const frame = encodeCgbfFrame({
    seq: 42,
    deviceWidth: 1280,
    deviceHeight: 720,
    scrollOffsetX: 12.5,
    scrollOffsetY: 345.25,
    pageScaleFactor: 1.5,
    jpegBuf: jpeg,
  });
  assert.equal(frame.length, 24 + jpeg.length);
  assert.equal(frame.subarray(0, 4).toString('ascii'), 'CGBF');
  assert.equal(frame.readUInt32LE(4), 42);
  assert.equal(frame.readUInt16LE(8), 1280);
  assert.equal(frame.readUInt16LE(10), 720);
  assert.ok(Math.abs(frame.readFloatLE(12) - 12.5) < 1e-4);
  assert.ok(Math.abs(frame.readFloatLE(16) - 345.25) < 1e-4);
  assert.ok(Math.abs(frame.readFloatLE(20) - 1.5) < 1e-4);
  assert.deepEqual(frame.subarray(24), jpeg);

  assert.equal(ALLOWED_KEY_COMMANDS.length, 12);
  for (const cmd of ['SelectAll', 'Copy', 'Cut', 'Paste', 'Undo', 'Redo', 'DeleteBackward', 'DeleteForward', 'MoveLeft', 'MoveRight', 'MoveUp', 'MoveDown']) {
    assert.equal(ALLOWED_KEY_COMMANDS.includes(cmd), true, `白名单须含 ${cmd}`);
  }
  assert.equal(ALLOWED_KEY_COMMANDS.includes('InsertText'), false);

  assert.throws(
    () => issueCanvasTicket({ origin: 'http://127.0.0.1:6677', profileId: 'default' }),
    (err) => err?.status === 409 && typeof err?.code === 'string',
    '未启动受管实例时严禁签发画布票据',
  );
  clearAllCanvasTickets();

  // Bug 1 回归守卫：Screencast 启停串行化、清旧在途补发 frameAck、同 session 顶替/恢复强制先 stopScreencast
  const canvasWsSrc = fs.readFileSync(path.join(process.cwd(), 'server/services/managed-browser-canvas-ws.js'), 'utf8');
  assert.ok(canvasWsSrc.includes('enqueueScreencastOp'), 'Screencast 启停须串行化防 pause/resume/4409 竞态');
  assert.ok(canvasWsSrc.includes('flushAcks: true'), '切换连接/重启推流清旧在途时须补发 Page.screencastFrameAck');
  assert.ok(canvasWsSrc.includes('forceRestart'), '同 session 顶替/重连须支持 forceRestart 先 stopScreencast 再重启');
});

await check('7. 统一面板 17→16 合并、r349 收敛为 6 项实时画布、normalizePanelId、pinned/widths 无损迁移与前端双引擎路由', () => {
  assert.equal(PANEL_MAP_ORDER.length, 16);
  assert.equal(TOOL_PANEL_IDS.length, 6);
  assert.equal(MAX_PINNED_PANELS, 6);
  assert.equal(PANEL_MAP_ORDER.includes('preview'), false);
  assert.equal(canExpandPanelToMain('browser'), true);
  assert.equal(normalizePanelId('preview'), 'browser');
  assert.equal(normalizePanelId('files'), 'files');

  // pinned 原位迁移并自动回写
  const st1 = makeMemoryStorage({ [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['files', 'preview', 'changes']) });
  assert.deepEqual(readPinnedPanels(st1), ['files', 'browser', 'changes']);
  assert.deepEqual(JSON.parse(st1.getItem(STORAGE_KEY_PINNED_PANELS)), ['files', 'browser', 'changes']);

  // 同时含 preview 与 browser 按首次出现顺序去重并回写持久化，且宽度保留 browser 原值不被 preview 覆盖
  assert.deepEqual(sanitizePinnedPanels(['preview', 'files', 'browser', 'changes']), ['browser', 'files', 'changes']);
  const stDup = makeMemoryStorage({
    [STORAGE_KEY_PINNED_PANELS]: JSON.stringify(['preview', 'files', 'browser', 'changes']),
    [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ preview: 420, browser: 640 }),
  });
  assert.deepEqual(readPinnedPanels(stDup), ['browser', 'files', 'changes']);
  assert.deepEqual(JSON.parse(stDup.getItem(STORAGE_KEY_PINNED_PANELS)), ['browser', 'files', 'changes']);
  assert.equal(readUnifiedRightPanelWidth(stDup), 640);
  assert.deepEqual(JSON.parse(stDup.getItem(STORAGE_KEY_PANEL_WIDTHS)), { browser: 640 });

  // widths 仅 preview 时继承至 browser；两者并存时保留 browser 不被 preview 覆盖
  const st2 = makeMemoryStorage({ [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ preview: 560 }) });
  assert.equal(readUnifiedRightPanelWidth(st2), 560);
  assert.equal(JSON.parse(st2.getItem(STORAGE_KEY_PANEL_WIDTHS)).browser, 560);

  const st3 = makeMemoryStorage({ [STORAGE_KEY_PANEL_WIDTHS]: JSON.stringify({ preview: 420, browser: 640 }) });
  assert.equal(readPanelWidths(st3).browser, 640);
  assert.equal(JSON.parse(st3.getItem(STORAGE_KEY_PANEL_WIDTHS)).preview, undefined);
  assert.equal(sanitizePanelWidths({ preview: 420, browser: 640 }).browser, 640);

  // 前端 URL 路由与安全拦截（含裸写带端口域名与非法协议隔离）
  assert.equal(isValidOpenBrowserMode('auto'), true);
  assert.equal(isValidOpenBrowserMode('bogus'), false);
  assert.equal(normalizeUnifiedBrowserInput('localhost:5173/a'), 'http://localhost:5173/a');
  assert.equal(normalizeUnifiedBrowserInput('app.localhost:3000/home'), 'http://app.localhost:3000/home');
  assert.equal(normalizeUnifiedBrowserInput('example.com:8080/api'), 'http://example.com:8080/api');
  assert.equal(normalizeUnifiedBrowserInput('localhost.:3000/test'), 'http://localhost.:3000/test');
  assert.equal(normalizeUnifiedBrowserInput('example.com'), 'https://example.com');
  assert.equal(normalizeUnifiedBrowserInput('javascript:alert(1)'), 'javascript:alert(1)');
  assert.equal(normalizeUnifiedBrowserInput('file:///etc/passwd'), 'file:///etc/passwd');
  assert.equal(normalizeUnifiedBrowserInput('data:text/html,hi'), 'data:text/html,hi');
  assert.equal(normalizeUnifiedBrowserInput('chrome://settings'), 'chrome://settings');
  assert.equal(normalizeUnifiedBrowserInput('ftp://example.com/a'), 'ftp://example.com/a');

  assert.equal(classifyBrowserUrl('http://127.0.0.1:5173/').engine, 'local-direct');
  assert.equal(classifyBrowserUrl(normalizeUnifiedBrowserInput('app.localhost:3000')).engine, 'managed-canvas');
  assert.equal(classifyBrowserUrl(normalizeUnifiedBrowserInput('example.com:8080')).engine, 'managed-canvas');
  assert.equal(classifyBrowserUrl(normalizeUnifiedBrowserInput('localhost.:3000')).engine, 'managed-canvas');
  assert.equal(classifyBrowserUrl(normalizeUnifiedBrowserInput('localhost.:22')).code, 'MB_TARGET_FORBIDDEN');
  assert.equal(classifyBrowserUrl('http://app.localhost:5173/').engine, 'managed-canvas');
  assert.equal(classifyBrowserUrl('https://example.com/').engine, 'managed-canvas');
  assert.equal(classifyBrowserUrl('http://127.0.0.1:5173/', { mode: 'window' }).engine, 'managed-window');
  assert.equal(classifyBrowserUrl('javascript:alert(1)').ok, false);
  assert.equal(classifyBrowserUrl('http://localhost:22/').code, 'MB_TARGET_FORBIDDEN');
  assert.equal(classifyBrowserUrl('http://0.0.0.0:8080/').code, 'MB_TARGET_FORBIDDEN');
  assert.equal(classifyBrowserUrl('https://example.com/', { mode: 'local' }).code, 'PREVIEW_URL_FORBIDDEN');

  // 跨模块队列与未填评论计数聚合
  enqueueBrowserOpenRequest({ url: 'https://example.com/1', mode: 'auto' });
  enqueueBrowserOpenRequest({ url: 'http://127.0.0.1:5173/', mode: 'local' });
  assert.equal(peekBrowserOpenQueueLength(), 2);
  assert.equal(shiftBrowserOpenRequest()?.url, 'https://example.com/1');
  assert.equal(shiftBrowserOpenRequest()?.mode, 'local');
  assert.equal(shiftBrowserOpenRequest(), null);
  setManagedCanvasPendingAnnotationsCount(2);
  assert.equal(hasAnyPendingBrowserAnnotations(), true);
  setManagedCanvasPendingAnnotationsCount(0);
  assert.equal(hasAnyPendingBrowserAnnotations(), false);
});

await check('8. R1 裁判与安全审计全量修复守卫（HTTP/WS 门禁、双向端口、mb_status、容器文本过滤、32KiB/413/围栏、existing 挂起槽、PS UTF-8）', () => {
  const root = process.cwd();
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

  // 安全重要-1 & 安全建议-2：HTTP 层前置拦截活跃预览代理源 Origin、web-preview 补 Sec-Fetch-Site、WS 拒 // 前缀 + cf-visitor/cf-ipcountry + 4408 terminate
  const indexSrc = read('server/index.js');
  assert.ok(indexSrc.includes('if (origin && isActivePreviewProxyOrigin(origin))'), 'server/index.js CORS 门禁须前置拦截活跃预览代理源 Origin');
  assert.ok(indexSrc.includes("rawUrl.startsWith('//')"), 'server/index.js WS Upgrade 须拒收 // 前缀');

  const mbRouteSrc = read('server/routes/managed-browser.js');
  assert.ok(mbRouteSrc.includes('isActivePreviewProxyOrigin(req.headers.origin)'), 'managedBrowserPreGate 须前置拦截活跃预览代理源 Origin');
  assert.ok(/if \(tool === 'mb_status'\) \{\s*assertProfileNotInTransition\(profileId\);/.test(mbRouteSrc), '内部 MCP mb_status 须首行调用 assertProfileNotInTransition');

  const wpRouteSrc = read('server/routes/web-preview.js');
  assert.ok(wpRouteSrc.includes('isActivePreviewProxyOrigin(req.headers.origin)'), 'requireLocalAndParentOrigin 须前置拦截活跃预览代理源 Origin');
  assert.ok(wpRouteSrc.includes("req.headers?.['sec-fetch-site']") && wpRouteSrc.includes("sfs !== 'same-origin' && sfs !== 'none'"), 'web-preview 路由须校验 Sec-Fetch-Site 白名单');

  const wsSrc = read('server/services/managed-browser-canvas-ws.js');
  assert.ok(wsSrc.includes("headers['cf-visitor']") && wsSrc.includes("headers['cf-ipcountry']"), 'WS Upgrade 边缘代理头须含 cf-visitor 与 cf-ipcountry');
  assert.ok(wsSrc.includes('deadWs.terminate()'), '4408 断链须带兜底 terminate()');

  // 安全重要-3 & 4：inspectElementAt 跳过表单/脚本子树 + 双向动态隔离端口合并 previewProxyPort
  const ctrlSrc = read('server/services/managed-browser-controller.js');
  assert.ok(ctrlSrc.includes('getPreviewProxyPort') && ctrlSrc.includes('collectDynamicProtectedPorts'), 'managed-browser-controller 须将活跃 previewProxyPort 纳入双向动态封堵');
  assert.deepEqual(collectDynamicProtectedPorts(9333), [9333]);
  assert.ok(
    ctrlSrc.includes("new Set(['script', 'style', 'noscript', 'template', 'input', 'textarea', 'select', 'iframe'])")
    && ctrlSrc.includes('collectSafeVisibleText'),
    'inspectElementAt 容器文本收集须跳过表单控件与脚本/样式子树',
  );

  // 安全建议-1：Windows PowerShell 进程采集强制 UTF-8
  const lockSrc = read('server/services/managed-browser-lock.js');
  const utf8Matches = lockSrc.match(/\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8/g) || [];
  assert.equal(utf8Matches.length, 3, 'managed-browser-lock.js 三处 PowerShell 采集脚本均须强制 UTF-8 输出编码');

  // 裁判重要-2 & 3 + 安全重要-2：32 KiB 限制、4xx 不静默降级、动态围栏 + BiDi 清洗、existing 视图挂起槽
  const wbSrc = read('client/src/components/WorkBrowserPanel.jsx');
  assert.ok(wbSrc.includes('MAX_MANAGED_ANNOTATIONS_BYTES = 32 * 1024'), 'WorkBrowserPanel 须定义 32 KiB 评论单总上限');
  assert.ok(wbSrc.includes('estimateManagedAnnotationsPayloadBytes'), 'submitCanvasPopoverPrimary 须校验 32 KiB 总字节上限');
  assert.ok(wbSrc.includes('makeDynamicBacktickFence') && wbSrc.includes('BIDI_AND_CTRL_SINGLE_RE'), '降级格式化须带动态反引号围栏与 BiDi/控制符清洗');
  assert.ok(wbSrc.includes('st >= 400 && st < 500'), 'formatManagedItems 遇到 400/413 等 4xx 错误须原样抛出绝不静默降级');
  assert.ok(wbSrc.includes('pendingLocalUrlRef'), '非 browser 子视图下消费本地直连事件须通过 pendingLocalUrlRef 挂起待挂载后加载');

  // 安全建议-3：ManagedCanvasStage 卸载清 trailing inspect 与 pendingInspectKind，建连依赖不含 stageSize/viewportPreset
  const canvasSrc = read('client/src/components/ManagedCanvasStage.jsx');
  assert.ok(canvasSrc.includes('clearTrailingInspectRef.current?.()') && canvasSrc.includes('pendingInspectKindRef.current.clear()'), 'ManagedCanvasStage 卸载/断连须清理 trailing inspect 与 pendingInspectKind');
  assert.ok(canvasSrc.includes('}, [shouldConnect, statusState, profileId, sendWsJson]);'), '建连 useEffect 依赖须收敛以防 resize 作废在途票据');
});

console.log(`\ncheck-r338-unified-browser: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
