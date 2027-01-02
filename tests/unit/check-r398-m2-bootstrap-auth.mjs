#!/usr/bin/env node
// r398 M2 白盒单元测试：
//   1. 后端门禁登记（auth.js / window-gate.js / local-only-gate.js）
//   2. server/routes/bootstrap.js 四层 Fail-Closed、5 档同源裁剪与脱敏、局部异常降级与 405/403
//   3. client/src/utils/bootstrapClient.js 纯 in-flight 单飞（无静态缓存）、单调序号、指数退避重试、4xx/畸形失败、唯一解锁判据
//   4. client/src/stores/sessionStore.js applyBootstrapSnapshot 与 resetAuthSessionState 全链路缓存/Store 复位
//   5. client/src/utils/skins.js 非本机态 reconcileSkinOnBoot 短路跳过 /api/skins
// Run: node tests/unit/check-r398-m2-bootstrap-auth.mjs
import assert from 'node:assert/strict';

// ── 浏览器最小内存替身（供前端模块在纯 Node 下导入执行） ──────────────────────
{
  const mem = new Map();
  const storage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  const noop = () => {};
  const attrs = new Map();
  const rootEl = {
    style: { removeProperty: noop, setProperty: noop, getPropertyValue: () => '' },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    removeAttribute: (k) => { attrs.delete(k); },
    getAttributeNames: () => [...attrs.keys()],
    hasAttribute: (k) => attrs.has(k),
  };
  if (!globalThis.window) globalThis.window = globalThis;
  Object.assign(globalThis, {
    localStorage: storage,
    sessionStorage: storage,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    location: { protocol: 'http:', host: '127.0.0.1:6999', origin: 'http://127.0.0.1:6999', href: 'http://127.0.0.1:6999/' },
    document: {
      documentElement: rootEl,
      head: { appendChild: noop },
      body: {},
      visibilityState: 'visible',
      hidden: false,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      removeEventListener: noop,
    },
  });
}

import {
  authMiddleware,
  clearActiveManagedTunnel,
  setActiveManagedTunnel,
} from '../../server/services/auth.js';
import { isAuthExemptPath } from '../../server/computer-use/window-gate.js';
import {
  evaluateManagedTunnelPolicy,
  isTunnelRestrictedLocalOnly,
} from '../../server/services/local-only-gate.js';
import {
  createBootstrapRouter,
  maskAgentsActiveForTunnel,
} from '../../server/routes/bootstrap.js';

import {
  abortBootstrapInFlight,
  DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS,
  extractRemoteAuthFromBootstrap,
  fetchBootstrap,
  getBootstrapSeq,
  isBootstrapAuthed,
  isBootstrapResponseCurrent,
  isBootstrapWindowRestricted,
  registerAuthResetCleanup,
  resetAuthSessionState,
} from '../../client/src/utils/bootstrapClient.js';
import { useStore } from '../../client/src/stores/sessionStore.js';
import { fetchSwr, peekSwr, setSwrValue } from '../../client/src/utils/swrCache.js';
import { useStreamProgressStore } from '../../client/src/stores/streamProgressStore.js';
import { useAutomationStore } from '../../client/src/stores/automationStore.js';
import { useOnboardingStore } from '../../client/src/stores/onboardingStore.js';
import { useUpdateStore } from '../../client/src/stores/updateStore.js';
import { useXsStore } from '../../client/src/utils/xsession.js';
import { reconcileSkinOnBoot } from '../../client/src/utils/skins.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function invokeRouter(router, { method = 'GET', url = '/bootstrap', originalUrl = `/api${url}`, headers = {}, socket = { remoteAddress: '127.0.0.1' }, query = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      originalUrl,
      baseUrl: '/api',
      path: url.split('?')[0],
      headers,
      socket,
      query,
      get(name) { return headers[String(name || '').toLowerCase()]; },
      header(name) { return headers[String(name || '').toLowerCase()]; },
    };
    const resHeaders = {};
    let settled = false;
    const done = (body) => {
      if (settled) return;
      settled = true;
      resolve({ status: res.statusCode, headers: resHeaders, body });
    };
    const res = {
      statusCode: 200,
      setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; return this; },
      getHeader(k) { return resHeaders[String(k).toLowerCase()]; },
      status(c) { this.statusCode = c; return this; },
      json(obj) { done(obj); return this; },
      send(b) { done(b); return this; },
      end(b) { done(b ?? null); return this; },
    };
    router(req, res, (err) => {
      if (err) reject(err);
      else reject(new Error(`unhandled ${method} ${url}`));
    });
  });
}

console.log('r398 M2 /api/bootstrap + 零401门控 + 无刷新登录与完整状态复位 白盒单测');

// ── 1. 门禁登记（auth / window-gate / local-only-gate）────────────────────────
await test('1.1 authMiddleware 豁免 /api/bootstrap 且拦截 %2e%2e 折叠穿透', async () => {
  let nextCalled = false;
  const reqOk = {
    originalUrl: '/api/bootstrap',
    normalizedPath: '/api/bootstrap',
    literalPath: '/api/bootstrap',
    hasDotDotSegment: false,
    headers: { host: 'example.com' },
    socket: { remoteAddress: '203.0.113.5' },
  };
  const resStub = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  authMiddleware(reqOk, resStub, () => { nextCalled = true; });
  assert.equal(nextCalled, true, '/api/bootstrap 须通过 authMiddleware 直达路由 Fail-Closed 判定');

  let dotNext = false;
  const reqDot = {
    originalUrl: '/api/mcp/%2e%2e/bootstrap',
    normalizedPath: '/api/bootstrap',
    literalPath: '/api/mcp/../bootstrap',
    hasDotDotSegment: true,
    headers: { host: '10.0.0.5:6677' },
    socket: { remoteAddress: '10.0.0.9' },
  };
  const resDot = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  // 注意：若宿主机无密码，非隧道 LAN 会 isAuthorized=true，这里通过托管隧道态验证未认证拦 401
  setActiveManagedTunnel({ hostname: 'tun-m2.example.com', accessProfile: 'standard' });
  try {
    reqDot.headers.host = 'tun-m2.example.com';
    authMiddleware(reqDot, resDot, () => { dotNext = true; });
    assert.equal(dotNext, false, '含 .. 折叠段不得命中豁免');
    assert.equal(resDot.statusCode, 401);
  } finally {
    clearActiveManagedTunnel();
  }
});

await test('1.2 window-gate 与 local-only-gate 精确登记 /api/bootstrap', () => {
  assert.equal(isAuthExemptPath('/api/bootstrap'), true);
  assert.equal(isAuthExemptPath('/API/BOOTSTRAP/'), true);

  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/bootstrap', { hasQuery: false }), false);
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/bootstrap', { hasQuery: true }), true);

  for (const profile of ['standard', 'readonly-approve']) {
    assert.equal(
      evaluateManagedTunnelPolicy(profile, 'GET', '/api/bootstrap', '/api/bootstrap', { hasQuery: false }).allowed,
      true,
      `${profile} 无参 GET /api/bootstrap 须放行`,
    );
    const withQuery = evaluateManagedTunnelPolicy(profile, 'GET', '/api/bootstrap', '/api/bootstrap', { hasQuery: true });
    assert.equal(withQuery.allowed, false);
    assert.equal(withQuery.code, 'LOCAL_ONLY');

    const postVerdict = evaluateManagedTunnelPolicy(profile, 'POST', '/api/bootstrap', '/api/bootstrap', { hasQuery: false });
    assert.equal(postVerdict.allowed, false);
    assert.equal(postVerdict.code, 'TUNNEL_SCOPE_RESTRICTED');
  }
});

// ── 2. /api/bootstrap 四层 Fail-Closed 与 5 档脱敏/降级 ─────────────────────────
await test('2.1 /api/bootstrap 三重 AND Fail-Closed（未登录/未设密隧道/Tauri无窗凭证）零业务键、零 port/fingerprint', async () => {
  const healthMeta = {
    app: 'claude-gui',
    port: 6888,
    version: '0.2.525',
    localBuild: false,
    serverEpoch: 'ep-m2',
    managedByShell: true,
    instanceFingerprint: '0123456789abcdef',
  };
  let calledBusiness = 0;
  const baseDeps = {
    getHealthMeta: () => healthMeta,
    listProjectsFn: async () => { calledBusiness += 1; return [{ hash: 'h1', path: '/secret/home' }]; },
    loadPrefsFn: async () => { calledBusiness += 1; return {}; },
    readModelFn: async () => { calledBusiness += 1; return { model: 'x' }; },
    readProviderFn: async () => { calledBusiness += 1; return { providerHint: 'anthropic' }; },
    listSideBranchesFn: async () => { calledBusiness += 1; return {}; },
    readAgentsActiveFn: async () => { calledBusiness += 1; return { agents: [] }; },
    readPermissionsPendingFn: async () => { calledBusiness += 1; return { items: [] }; },
  };

  // Case A: 未设密码公网隧道（d.authed=true 但 viaTunnel=true && hasPassword=false -> Fail-Closed!）
  const rNoPass = createBootstrapRouter({
    ...baseDeps,
    getAuthDetailsFn: () => ({ isLocal: false, viaTunnel: true, required: false, authed: true }),
    hasPasswordFn: () => false,
    isTauriHostFn: () => false,
    isTunnelRestrictedFn: () => true,
  });
  const resA = await invokeRouter(rNoPass);
  assert.equal(resA.status, 200);
  assert.equal(resA.body.authed, false);
  assert.equal(resA.body.windowRestricted, false);
  assert.equal(resA.body.auth.required, true);
  assert.equal('projects' in resA.body, false);
  assert.equal('port' in resA.body.health, false);
  assert.equal('instanceFingerprint' in resA.body.health, false);
  assert.equal('managedByShell' in resA.body.health, false);
  assert.equal(calledBusiness, 0, '未授权态不得调用任何业务数据采集器');

  // Case B: Tauri 宿主本机无窗口凭证浏览器 -> windowRestricted=true
  const rTauri = createBootstrapRouter({
    ...baseDeps,
    getAuthDetailsFn: () => ({ isLocal: true, viaTunnel: false, required: false, authed: true }),
    hasPasswordFn: () => false,
    isTauriHostFn: () => true,
    windowCredentialOkFn: () => false,
    windowLoginCookieOkFn: () => false,
    isTunnelRestrictedFn: () => false,
  });
  const resB = await invokeRouter(rTauri);
  assert.equal(resB.status, 200);
  assert.equal(resB.body.authed, false);
  assert.equal(resB.body.windowRestricted, true);
  assert.equal(resB.body.auth.isLocal, true);
  assert.equal('projects' in resB.body, false);
  assert.equal(calledBusiness, 0);

  // Case C: 方法限制 405 与受限态带参入口双检 403 LOCAL_ONLY
  const res405 = await invokeRouter(rNoPass, { method: 'POST' });
  assert.equal(res405.status, 405);
  assert.equal(res405.body.code, 'METHOD_NOT_ALLOWED');
  assert.match(res405.headers['cache-control'], /no-store/);

  const res403 = await invokeRouter(rNoPass, { url: '/bootstrap?foo=1', originalUrl: '/api/bootstrap?foo=1' });
  assert.equal(res403.status, 403);
  assert.equal(res403.body.code, 'LOCAL_ONLY');
});

await test('2.2 /api/bootstrap 分档裁剪（readonly-approve vs standard）、家目录脱敏与局部降级', async () => {
  const fakeHome = '/Users/secretuser';
  const maskedAgents = maskAgentsActiveForTunnel({
    agents: [
      { kind: 'chat-process', pid: '1', cwd: `${fakeHome}/work/app`, promptPreview: `open ${fakeHome}/a.txt` },
      { kind: 'cli-session', pid: '2', cwd: `${fakeHome}/proj`, needs: `approve Write: ${fakeHome}/.env` },
    ],
    sources: { chatProcesses: 1, cliSessions: 1 },
  }, { home: fakeHome, platform: 'darwin' });
  assert.equal(JSON.stringify(maskedAgents).includes(fakeHome), false, '受限态 agentsActive 不得残留宿主机家目录');
  assert.equal(maskedAgents.agents[0].cwd, '~/work/app');

  // readonly-approve 档位裁剪校验
  setActiveManagedTunnel({ hostname: 'ro.example.com', accessProfile: 'readonly-approve' });
  try {
    const routerRo = createBootstrapRouter({
      getHealthMeta: () => ({ port: 6899, version: '0.2.525', localBuild: false, serverEpoch: 'ep-ro' }),
      getAuthDetailsFn: () => ({
        isLocal: false, viaTunnel: true, required: true, authed: true,
        accessProfile: 'readonly-approve', sessionExpiresAt: Date.now() + 60_000,
      }),
      hasPasswordFn: () => true,
      isTauriHostFn: () => false,
      isTunnelRestrictedFn: () => true,
      listProjectsFn: async () => [{ hash: 'h1', name: 'demo', path: `${process.env.HOME || '/tmp'}/demo` }],
      loadPrefsFn: async () => ({
        displayName: 'Bob',
        busySendMode: 'steer',
        hiddenProjects: ['h1'],
        homeWeather: { enabled: true, city: 'Shanghai' },
        releaseNotesSeen: '0.2.525',
      }),
      readModelFn: async () => ({ model: 'claude-sonnet-4-6', available: [], provider: 'Anthropic', defaultEffort: '', modelMeta: null }),
      readProviderFn: async () => ({ baseUrl: 'https://secret-relay.example', providerHint: 'unknown' }),
      listSideBranchesFn: async () => ({ b1: { sessionId: 'b1', parentSessionId: 'p1' } }),
      readAgentsActiveFn: async () => ({ agents: [], sources: { chatProcesses: 0, cliSessions: 0 } }),
      readPermissionsPendingFn: async () => ({ items: [{ id: 'perm-1', nonce: 'n-1' }] }),
    });
    const resRo = await invokeRouter(routerRo, {
      headers: { host: 'ro.example.com' },
      socket: { remoteAddress: '203.0.113.9' },
    });
    assert.equal(resRo.status, 200);
    assert.equal(resRo.body.authed, true);
    assert.equal(resRo.body.provider, null, 'readonly-approve 下 provider 须严格为 null');
    assert.deepEqual(Object.keys(resRo.body.prefs).sort(), ['busySendMode', 'displayName']);
    assert.deepEqual(resRo.body.partialErrors, [], '权限裁剪不得误记入 partialErrors');
    assert.ok(Array.isArray(resRo.body.sideBranches) && resRo.body.sideBranches.length === 1);
  } finally {
    clearActiveManagedTunnel();
  }

  // 局部故障降级（EACCES + readModel 异常仍返 200）
  const routerDeg = createBootstrapRouter({
    getHealthMeta: () => ({ port: 6900, version: '0.2.525', localBuild: true, serverEpoch: 'ep-deg', instanceFingerprint: '0123456789abcdef' }),
    getAuthDetailsFn: () => ({ isLocal: true, viaTunnel: false, required: false, authed: true }),
    hasPasswordFn: () => false,
    isTauriHostFn: () => false,
    isTunnelRestrictedFn: () => false,
    listProjectsFn: async () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
    loadPrefsFn: async () => ({}),
    readModelFn: async () => { throw new Error('boom'); },
    readProviderFn: async () => ({ providerHint: 'anthropic', baseUrl: '', model: null, protocol: 'anthropic', hasAuthKey: false, providerFp: 'fp1' }),
    listSideBranchesFn: async () => ({}),
    readAgentsActiveFn: async () => ({ agents: [], sources: { chatProcesses: 0, cliSessions: 0 } }),
    readPermissionsPendingFn: async () => ({ items: [] }),
  });
  const resDeg = await invokeRouter(routerDeg);
  assert.equal(resDeg.status, 200);
  assert.equal(resDeg.body.projects, null);
  assert.equal(resDeg.body.projectsError?.code, 'no-disk-access');
  assert.equal(resDeg.body.model, null);
  assert.ok(resDeg.body.partialErrors.includes('projects'));
  assert.ok(resDeg.body.partialErrors.includes('model'));
});

// ── 3. bootstrapClient.js 单飞、无静态缓存、单调序号、重试与唯一解锁判据 ─────────
await test('3.1 bootstrapClient: 纯 in-flight 单飞（无静态缓存）+ 单调序号防乱序', async () => {
  let fetchCalls = 0;
  let resolveFirst;
  const fakePayload = (ep) => ({
    ok: true,
    authed: true,
    windowRestricted: false,
    auth: { required: false, authed: true, isLocal: true, viaTunnel: false },
    health: { ok: true, version: '0.2.525', localBuild: true, serverEpoch: ep },
  });

  const p1 = fetchBootstrap({
    fetchImpl: () => {
      fetchCalls += 1;
      return new Promise((r) => {
        resolveFirst = () => r({ status: 200, json: async () => fakePayload('ep-1') });
      });
    },
  });
  const p2 = fetchBootstrap({
    fetchImpl: () => {
      fetchCalls += 1;
      return Promise.resolve({ status: 200, json: async () => fakePayload('dup') });
    },
  });
  assert.equal(p1, p2, '并发 in-flight 调用须复用同一 Promise');
  assert.equal(fetchCalls, 1, '单飞期间只应发出 1 次请求');
  resolveFirst();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(r1.data.health.serverEpoch, 'ep-1');
  assert.equal(isBootstrapResponseCurrent(r1.seq), true);

  // 结算后再次调用必须发出全新请求（绝无 3s 静态结果缓存）
  const r2 = await fetchBootstrap({
    fetchImpl: async () => {
      fetchCalls += 1;
      return { status: 200, json: async () => fakePayload('ep-2') };
    },
  });
  assert.equal(fetchCalls, 2, '落地后再次调用须发起新鲜请求，零静态结果缓存');
  assert.equal(r2.data.health.serverEpoch, 'ep-2');
  assert.equal(isBootstrapResponseCurrent(r1.seq), false, '旧序号不得再判定为当前响应');
  assert.equal(isBootstrapResponseCurrent(r2.seq), true);

  // abortBootstrapInFlight 须中止在飞请求并递增序号
  let abortedFlag = false;
  const seqBefore = getBootstrapSeq();
  const pAbort = fetchBootstrap({
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        abortedFlag = true;
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    }),
  });
  abortBootstrapInFlight();
  const resAbort = await pAbort;
  assert.equal(abortedFlag, true);
  assert.equal(resAbort.aborted, true);
  assert.ok(getBootstrapSeq() > seqBefore + 1);
});

await test('3.2 bootstrapClient: 503 指数退避重试 3 次（300->900->1800ms）与 4xx/畸形响应立即失败', async () => {
  assert.deepEqual([...DEFAULT_BOOTSTRAP_RETRY_DELAYS_MS], [300, 900, 1800]);
  const recordedDelays = [];
  let calls = 0;
  const failRes = await fetchBootstrap({
    forceNew: true,
    fetchImpl: async () => {
      calls += 1;
      return { status: 503, json: async () => ({ ok: false }) };
    },
    sleepImpl: async (ms) => { recordedDelays.push(ms); },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.kind, 'server_error');
  assert.equal(calls, 4, '首帧 + 最多 3 次重试 = 共 4 次');
  assert.deepEqual(recordedDelays, [300, 900, 1800]);

  // 403 非预期 4xx 不重试
  let c403 = 0;
  const r403 = await fetchBootstrap({
    forceNew: true,
    fetchImpl: async () => {
      c403 += 1;
      return { status: 403, json: async () => ({ ok: false, error: 'blocked' }) };
    },
    sleepImpl: async () => {},
  });
  assert.equal(c403, 1);
  assert.equal(r403.ok, false);
  assert.equal(r403.kind, 'http_error');

  // 畸形 JSON 不重试
  let cBad = 0;
  const rBad = await fetchBootstrap({
    forceNew: true,
    fetchImpl: async () => {
      cBad += 1;
      return { status: 200, json: async () => ({ foo: 'bar' }) };
    },
    sleepImpl: async () => {},
  });
  assert.equal(cBad, 1);
  assert.equal(rBad.ok, false);
  assert.equal(rBad.kind, 'invalid_payload');

  // 唯一业务解锁判据与 windowRestricted 判据
  assert.equal(isBootstrapAuthed({ ok: true, authed: true, auth: {}, health: {} }), true);
  assert.equal(isBootstrapAuthed({ ok: false, authed: true, auth: {}, health: {} }), false);
  assert.equal(isBootstrapAuthed({ ok: true, authed: false, auth: {}, health: {} }), false);
  assert.equal(isBootstrapWindowRestricted({ ok: true, authed: false, windowRestricted: true, auth: {}, health: {} }), true);
  assert.equal(isBootstrapWindowRestricted({ ok: true, authed: true, windowRestricted: true, auth: {}, health: {} }), false);
  const ra = extractRemoteAuthFromBootstrap({
    ok: true, authed: true,
    auth: { isLocal: false, viaTunnel: true, required: true, accessProfile: 'standard' },
    health: {},
  });
  assert.deepEqual(ra, { resolved: true, authed: true, isLocal: false, viaTunnel: true, required: true, accessProfile: 'standard' });
  const raAnon = extractRemoteAuthFromBootstrap({
    ok: true, authed: false,
    auth: { isLocal: false, viaTunnel: true, required: true },
    health: {},
  });
  assert.deepEqual(raAnon, { resolved: true, authed: false, isLocal: false, viaTunnel: true, required: true, accessProfile: null });
});

// ── 4. applyBootstrapSnapshot 与 resetAuthSessionState 全链路复位 ──────────────
await test('4. applyBootstrapSnapshot 完整水合 + resetAuthSessionState 清空全部缓存/Store 与扩展回调', async () => {
  const snap = {
    ok: true,
    authed: true,
    windowRestricted: false,
    auth: { required: true, authed: true, isLocal: false, viaTunnel: true, accessProfile: 'standard', sessionExpiresAt: Date.now() + 60_000 },
    health: { ok: true, version: '0.2.525', localBuild: false, serverEpoch: 'ep-snap' },
    projects: [{ hash: 'h-demo', name: 'demo', path: '~/demo', sessionCount: 1 }],
    projectsError: null,
    prefs: {
      hiddenProjects: ['h-hid'],
      customTitles: { 's-1': 'Custom Title' },
      autoTitles: { 's-2': 'Auto Title' },
      context1m: { 's-1': true },
      sessionSync: { permissionModes: {}, modelPins: {}, effortPins: {}, defaultPermissionMode: 'default' },
      displayName: 'Tester',
      sidebarView: { groupMode: 'single', sortMode: 'recent', projectOrder: [], showAutomationSessions: true },
      pinned: { projects: ['h-demo'], sessions: [] },
      busySendMode: 'steer',
    },
    model: { model: 'claude-sonnet-4-6', available: [{ id: 'claude-sonnet-4-6' }], provider: 'Anthropic', defaultEffort: '', modelMeta: null },
    provider: { baseUrl: '', providerHint: 'anthropic', model: null, protocol: 'anthropic', hasAuthKey: false, providerFp: 'fp-a' },
    sideBranches: [{ sessionId: 'sb-1', parentSessionId: 'p-1', projectHash: 'h-demo' }],
    agentsActive: { agents: [{ kind: 'chat-process', stoppable: true, status: 'streaming', sessionId: 's-1', cwd: '~/demo' }], sources: { chatProcesses: 1, cliSessions: 0 } },
    permissionsPending: [{ id: 'perm-1', toolName: 'Bash', nonce: 'n-1' }],
    partialErrors: [],
  };

  assert.equal(useStore.getState().applyBootstrapSnapshot(snap), true);
  const s1 = useStore.getState();
  assert.equal(s1.remoteAuth.resolved, true);
  assert.equal(s1.remoteAuth.accessProfile, 'standard');
  assert.equal(s1.projects.length, 1);
  assert.equal(s1.displayName, 'Tester');
  assert.equal(s1.busySendMode, 'steer');
  assert.equal(s1.currentModel, 'claude-sonnet-4-6');
  assert.equal(s1.pendingPermissions.length, 1);
  assert.ok(s1.sideBranchesById['sb-1']);
  assert.equal(s1.runningSessionIds.has('s-1'), true);

  // 向全部周边缓存/store 灌入脏数据与在途请求
  setSwrValue('k-test', { v: 42 });
  let swrAborted = false;
  const inflightSwr = fetchSwr('k-inflight', ({ signal }) => new Promise((_res, rej) => {
    signal.addEventListener('abort', () => {
      swrAborted = true;
      const e = new Error('aborted');
      e.name = 'AbortError';
      rej(e);
    });
  })).catch(() => {});
  useStreamProgressStore.getState().noteThinkingTokens('s-1', 1200);
  useAutomationStore.setState({ tasks: [{ id: 't-1' }] });
  useOnboardingStore.setState({ onboardingStatus: { cliReady: true }, wizardOpen: true });
  useUpdateStore.setState({ guiInfo: { latestVersion: '9.9.9' } });
  useXsStore.setState({ enabled: true, pendingTotal: 3 });
  useStore.setState({
    selectedProject: { hash: 'h-demo', path: '~/demo' },
    selectedSession: { sessionId: 's-1', projectHash: 'h-demo' },
    paneMessages: [[{ uuid: 'm-1', text: 'secret' }], [], [], [], [], []],
    sessionProviderByKey: { 'session:s-1': { mode: 'session' } },
    providerCatalogRaw: { providers: [{ id: 'p1' }] },
  });

  let customCleanupCalled = 0;
  const unreg = registerAuthResetCleanup(() => { customCleanupCalled += 1; });
  try {
    resetAuthSessionState();
    await inflightSwr;
  } finally {
    unreg();
  }

  const s2 = useStore.getState();
  assert.equal(swrAborted, true, 'resetAuthSessionState 须中止 swrCache 在途请求');
  assert.equal(peekSwr('k-test'), null, 'swrCache 须清空');
  assert.deepEqual(s2.projects, []);
  assert.deepEqual(s2.paneMessages[0], []);
  assert.deepEqual(s2.pendingPermissions, []);
  assert.deepEqual(s2.sideBranchesById, {});
  assert.deepEqual(s2.sessionProviderByKey, {});
  assert.equal(s2.providerCatalogRaw, null);
  assert.equal(s2.selectedProject, null);
  assert.equal(s2.selectedSession, null);
  assert.equal(s2.remoteAuth.resolved, false);
  assert.deepEqual(useStreamProgressStore.getState().thinkingHintBySid, {});
  assert.deepEqual(useAutomationStore.getState().tasks, []);
  assert.equal(useOnboardingStore.getState().wizardOpen, false);
  assert.equal(useOnboardingStore.getState().onboardingStatus, null);
  assert.equal(useUpdateStore.getState().guiInfo, null);
  assert.equal(useXsStore.getState().enabled, false);
  assert.equal(customCleanupCalled, 1);
});

// ── 5. skins.js 非本机态 reconcileSkinOnBoot 短路跳过 /api/skins ──────────────
await test('5. skins: 非本机态 reconcileSkinOnBoot 直接短路跳过 /api/skins', async () => {
  localStorage.setItem('cgui-skin-id', 'custom-skin-1');
  window.__cguiRemoteAuth = { resolved: true, authed: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' };
  const origFetch = globalThis.fetch;
  let skinFetchCount = 0;
  globalThis.fetch = async () => {
    skinFetchCount += 1;
    return { ok: true, json: async () => ({ skins: [] }) };
  };
  try {
    await reconcileSkinOnBoot();
    assert.equal(skinFetchCount, 0, '非本机态 reconcileSkinOnBoot 严禁请求 /api/skins');
  } finally {
    globalThis.fetch = origFetch;
    localStorage.removeItem('cgui-skin-id');
    delete window.__cguiRemoteAuth;
  }
});

// ── 6. pricing.js 浏览器未认证零自动请求（不产生未登录 401）────────────────────
await test('6. pricing: 真实浏览器协议下未认证导入零自动请求，仅认证且非 readonly-approve 后响应事件', async () => {
  const origFetch = globalThis.fetch;
  const origAdd = window.addEventListener;
  const listeners = new Map();
  const seen = [];
  window.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return { ok: true, json: async () => ({ customProviders: [], official: false }) };
  };
  try {
    delete window.__cguiRemoteAuth;
    await import('../../client/src/utils/pricing.js?r398=unauthed-boot');
    assert.deepEqual(seen, [], '浏览器未认证导入 pricing.js 严禁自动请求 /api/providers 或 /api/subscription-usage');

    // 未登录解析态 + readonly-approve 档：cgui:provider-change 不应发 /api/providers
    const providerCbs = listeners.get('cgui:provider-change') || [];
    window.__cguiRemoteAuth = { resolved: true, authed: false, isLocal: false, viaTunnel: true, accessProfile: null };
    for (const cb of providerCbs) await cb();
    assert.deepEqual(seen, [], '未登录态 cgui:provider-change 不应发 /api/providers');

    window.__cguiRemoteAuth = { resolved: true, authed: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' };
    for (const cb of providerCbs) await cb();
    assert.deepEqual(seen, [], 'readonly-approve 档 cgui:provider-change 不应发 /api/providers');

    // 已登录 standard 档：cgui:provider-change 正常触发 /api/providers
    window.__cguiRemoteAuth = { resolved: true, authed: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' };
    for (const cb of providerCbs) await cb();
    assert.ok(seen.includes('/api/providers'), '已登录 standard 档应允许响应 cgui:provider-change 拉取 /api/providers');
  } finally {
    globalThis.fetch = origFetch;
    window.addEventListener = origAdd;
    delete window.__cguiRemoteAuth;
  }
});

console.log(`\ncheck-r398-m2-bootstrap-auth: ${passed} passed, 0 failed`);
