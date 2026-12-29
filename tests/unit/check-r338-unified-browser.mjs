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

  // Windows 双引号命令行词法解析
  const winCmd = `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Users\\Alice Smith\\profile" --headless=new`;
  const tokens = parseQuotedCommandLine(winCmd);
  assert.equal(tokens.length, 3);
  assert.equal(matchesProfileDirInArgv(tokens, 'C:\\Users\\Alice Smith\\profile', { caseInsensitive: true }), true);
  assert.equal(matchesProfileDirInArgv(tokens, 'C:\\Users\\Alice Smith\\profile-other', { caseInsensitive: true }), false);
  assert.equal(matchesProfileDirInArgv(['chrome', '--type=gpu-process', '--user-data-dir=C:\\p'], 'C:\\p', { caseInsensitive: true }), false);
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

await check('7. 统一面板 17→16 合并、normalizePanelId、pinned/widths 无损迁移与前端双引擎路由', () => {
  assert.equal(PANEL_MAP_ORDER.length, 16);
  assert.equal(TOOL_PANEL_IDS.length, 15);
  assert.equal(MAX_PINNED_PANELS, 15);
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

  // 前端 URL 路由与安全拦截
  assert.equal(isValidOpenBrowserMode('auto'), true);
  assert.equal(isValidOpenBrowserMode('bogus'), false);
  assert.equal(normalizeUnifiedBrowserInput('localhost:5173/a'), 'http://localhost:5173/a');
  assert.equal(normalizeUnifiedBrowserInput('example.com'), 'https://example.com');
  assert.equal(normalizeUnifiedBrowserInput('javascript:alert(1)'), 'javascript:alert(1)');

  assert.equal(classifyBrowserUrl('http://127.0.0.1:5173/').engine, 'local-direct');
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

console.log(`\ncheck-r338-unified-browser: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
