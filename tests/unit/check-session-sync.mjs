// 审计批A2:会话级偏好同步自检 —— 服务端 PUT 应用(applySessionSyncPut)与客户端
// 合并(mergeSyncedMap)。三张 map 的写入 / 收敛 / 后写胜出 / clear / draft 拒收 /
// effort '' 合法值各至少一条断言。node tests/unit/check-session-sync.mjs
import assert from 'node:assert/strict';
import {
  applySessionSyncPut,
  normalizeSessionSync,
  SYNC_KINDS,
  VALID_DEFAULT_PERMISSION_MODES,
} from '../../server/session-sync.js';
import {
  mergeSyncedMap,
  pushLocalOnlyKeys,
  syncableKey,
  createInFlightCounter,
  shouldMarkMigrated,
  resolvePermissionModeFor,
  sanitizePermissionModeBySession,
} from '../../client/src/utils/sessionSync.js';
import { HOME_DRAFT_KEY } from '../../client/src/utils/steerQueue.js';

// ── 服务端:三张 map 各写入一条 ─────────────────────────────
let st = normalizeSessionSync(null);
let r = applySessionSyncPut(st, { kind: 'permissionMode', sessionId: 'sid-1', value: 'acceptEdits' });
assert.equal(r.error, null); assert.equal(r.changed, true);
assert.equal(r.maps.permissionModes['sid-1'], 'acceptEdits');
r = applySessionSyncPut(r.maps, { kind: 'modelPin', sessionId: 'sid-1', value: 'claude-opus-4-8' });
assert.equal(r.maps.modelPins['sid-1'], 'claude-opus-4-8');
r = applySessionSyncPut(r.maps, { kind: 'effortPin', sessionId: 'sid-1', value: 'high' });
assert.equal(r.maps.effortPins['sid-1'], 'high');

// 后写胜出:同 key 再写直接覆盖
r = applySessionSyncPut(r.maps, { kind: 'modelPin', sessionId: 'sid-1', value: 'claude-sonnet-4-6' });
assert.equal(r.maps.modelPins['sid-1'], 'claude-sonnet-4-6');

// 幂等:同 body 重放 changed=false,值不变
const replay = applySessionSyncPut(r.maps, { kind: 'modelPin', sessionId: 'sid-1', value: 'claude-sonnet-4-6' });
assert.equal(replay.changed, false);
assert.equal(replay.maps.modelPins['sid-1'], 'claude-sonnet-4-6');

// effort '' 是合法档位(「默认」),按值存不删
r = applySessionSyncPut(r.maps, { kind: 'effortPin', sessionId: 'sid-1', value: '' });
assert.ok('sid-1' in r.maps.effortPins); assert.equal(r.maps.effortPins['sid-1'], '');

// null 删除
r = applySessionSyncPut(r.maps, { kind: 'permissionMode', sessionId: 'sid-1', value: null });
assert.ok(!('sid-1' in r.maps.permissionModes));

// clear 清空整表(切 provider 清模型 pin)
r = applySessionSyncPut(r.maps, { clear: 'modelPins' });
assert.deepEqual(r.maps.modelPins, {});
assert.equal(r.maps.effortPins['sid-1'], ''); // 别的表不受影响

// draft 键拒收(未落盘会话不同步)
r = applySessionSyncPut(r.maps, { kind: 'modelPin', sessionId: 'draft-abc', value: 'x' });
assert.ok(r.error); assert.equal(r.changed, false);

// 非法 kind 拒收
r = applySessionSyncPut(st, { kind: 'nope', sessionId: 's', value: 'x' });
assert.ok(r.error);

// 收尾#2:超长 sessionId 拒收(与 value 同款 ≤200)
r = applySessionSyncPut(st, { kind: 'modelPin', sessionId: 'x'.repeat(201), value: 'm' });
assert.ok(r.error); assert.equal(r.changed, false);
r = applySessionSyncPut(st, { kind: 'modelPin', sessionId: 'x'.repeat(200), value: 'm' });
assert.equal(r.error, null); assert.equal(r.changed, true);

// SYNC_KINDS 覆盖三类
assert.deepEqual(Object.keys(SYNC_KINDS).sort(), ['effortPin', 'modelPin', 'permissionMode']);

// ── 客户端合并(收敛)────────────────────────────────────────
// 服务端胜出(后写胜出的全端收敛)
let merged = mergeSyncedMap({ 'sid-1': 'opus' }, { 'sid-1': 'sonnet' });
assert.equal(merged['sid-1'], 'sonnet');
// draft 键保留本地
merged = mergeSyncedMap({ 'draft-p1': 'opus' }, { 'sid-2': 'sonnet' });
assert.equal(merged['draft-p1'], 'opus'); assert.equal(merged['sid-2'], 'sonnet');
// 服务端缺失的本地实键保留(不做删除传播,防在途 PUT 被旧广播闪回)
merged = mergeSyncedMap({ 'sid-3': 'high' }, {});
assert.equal(merged['sid-3'], 'high');
// skip(提交中)键不被服务端覆盖
merged = mergeSyncedMap({ 'sid-4': 'new' }, { 'sid-4': 'old' }, new Set(['sid-4']));
assert.equal(merged['sid-4'], 'new');

// ── 收尾#1:clear 之后离线残留键回推不复活(方案 b:pushLocalOnly 仅首次)──
// 场景:设备 B 切 provider → 服务端 clear modelPins;设备 A 离线期间本地残留旧 pin。
let srv = applySessionSyncPut(
  { modelPins: { 'sid-old': 'old-provider-model' } }, { clear: 'modelPins' },
).maps;
assert.deepEqual(srv.modelPins, {});
const localA = { 'sid-old': 'old-provider-model', 'draft-p': 'x' };
// A 重连水合:已迁移(marker 置位)→ hydrateSessionSync 传 pushLocalOnly:false,
// applyRemoteSessionSync 不执行回推 —— 服务端保持为空,B 不会被旧 pin 重新填上。
// (本地值经 mergeSyncedMap 保留不闪回,但只留在 A 本机,不再进入同步表。)
merged = mergeSyncedMap(localA, srv.modelPins);
assert.equal(merged['sid-old'], 'old-provider-model');
assert.deepEqual(srv.modelPins, {});
// 修掉的正是这条路径:若仍走首次迁移分支,回推键集非空(且 draft 键被 syncableKey 排除)。
assert.deepEqual(pushLocalOnlyKeys(localA, srv.modelPins), ['sid-old']);
assert.ok(!syncableKey('draft-p') && syncableKey('sid-old'));

// ── 收尾#3:计数式 in-flight,同键两连改不闪回 ─────────────────
// 同键快速连改两次 → 两个 PUT 并发在途;第一个 settle 后标签必须仍在
// (Set 版会被误删,窗口内旧广播闪回第二次选择),第二个 settle 后才移除。
const flight = createInFlightCounter();
flight.acquire('modelPin:sid-9'); // 第一次改
flight.acquire('modelPin:sid-9'); // 第二次改(第一个 PUT 尚未 settle)
flight.release('modelPin:sid-9'); // 第一个 PUT settle
assert.ok(flight.has('modelPin:sid-9'), '第二个在途 PUT 的保护标签不得被第一个 finally 摘掉');
assert.deepEqual(flight.keys(), ['modelPin:sid-9']);
flight.release('modelPin:sid-9'); // 第二个 PUT settle
assert.ok(!flight.has('modelPin:sid-9'));
assert.deepEqual(flight.keys(), []);

// ── 低危#1:首次迁移 marker 只在回推整批成功后置位 ────────────────
// 空批(无本地存量键)= 视为成功,直接置 marker
assert.equal(shouldMarkMigrated([]), true);
// 全成功 → 置位
assert.equal(shouldMarkMigrated([true, true, true]), true);
// 任一回推失败(离线/5xx)→ 不置位,下次重连重试整批
assert.equal(shouldMarkMigrated([true, false]), false);
assert.equal(shouldMarkMigrated([false]), false);
// 重试后整批成功 → 置位
assert.equal(shouldMarkMigrated([true]), true);
// 兜底:undefined 视为空批成功
assert.equal(shouldMarkMigrated(), true);

// ── r346:defaultPermissionMode 默认值 / 6 档写入 / 幂等 / 非法值拒绝 / clear 隔离 ──
assert.deepEqual(
  VALID_DEFAULT_PERMISSION_MODES,
  ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'],
);
assert.equal(normalizeSessionSync(null).defaultPermissionMode, 'default');
assert.equal(normalizeSessionSync({ defaultPermissionMode: 'yolo' }).defaultPermissionMode, 'default');
assert.equal(normalizeSessionSync({ defaultPermissionMode: 'Auto' }).defaultPermissionMode, 'default');
assert.equal(normalizeSessionSync({ defaultPermissionMode: '__proto__' }).defaultPermissionMode, 'default');
assert.equal(normalizeSessionSync({ defaultPermissionMode: 'auto' }).defaultPermissionMode, 'auto');

let defState = normalizeSessionSync(null);
for (const mode of ['acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions', 'default']) {
  const res = applySessionSyncPut(defState, { defaultPermissionMode: mode });
  assert.equal(res.error, null);
  assert.equal(res.changed, true);
  assert.equal(res.maps.defaultPermissionMode, mode);
  // 幂等重放
  const idem = applySessionSyncPut(res.maps, { defaultPermissionMode: mode });
  assert.equal(idem.error, null);
  assert.equal(idem.changed, false);
  assert.equal(idem.maps.defaultPermissionMode, mode);
  defState = res.maps;
}

// 非法值均拒绝且不破坏已有合法值
defState = applySessionSyncPut(defState, { defaultPermissionMode: 'auto' }).maps;
for (const bad of ['yolo', '', null, undefined, 123, {}, [], '__proto__', 'Auto', 'PLAN']) {
  const res = applySessionSyncPut(defState, { defaultPermissionMode: bad });
  assert.ok(res.error, `非法值 ${String(bad)} 必须报错`);
  assert.equal(res.changed, false);
  assert.equal(res.maps.defaultPermissionMode, 'auto');
}

// clear 与单键 kind 读写均不破坏 defaultPermissionMode
defState = applySessionSyncPut(defState, { kind: 'modelPin', sessionId: 'sid-def', value: 'claude-opus-4-6' }).maps;
assert.equal(defState.defaultPermissionMode, 'auto');
assert.equal(defState.modelPins['sid-def'], 'claude-opus-4-6');
defState = applySessionSyncPut(defState, { clear: 'modelPins' }).maps;
assert.deepEqual(defState.modelPins, {});
assert.equal(defState.defaultPermissionMode, 'auto');

// r346 R1 重要-1: 混合请求（defaultPermissionMode 同时携带 kind/sessionId/value/clear）一律拒绝且不改写原值
for (const mixed of [
  { defaultPermissionMode: 'plan', kind: 'modelPin', sessionId: 'sid-1', value: 'm' },
  { defaultPermissionMode: 'plan', clear: 'modelPins' },
  { defaultPermissionMode: 'plan', sessionId: 'sid-1' },
  { defaultPermissionMode: 'plan', value: 'x' },
  { defaultPermissionMode: 'plan', kind: 'permissionMode' },
]) {
  const res = applySessionSyncPut(defState, mixed);
  assert.ok(res.error, `混合请求 ${JSON.stringify(mixed)} 必须报错`);
  assert.equal(res.changed, false);
  assert.equal(res.maps.defaultPermissionMode, 'auto');
}

// r346 R1 建议-3: kind 为原型链键时安全拒绝，不抛 500
for (const protoKind of ['toString', 'constructor', 'valueOf', '__proto__']) {
  const res = applySessionSyncPut(defState, { kind: protoKind, sessionId: 'sid-1', value: 'x' });
  assert.ok(res.error, `原型链 kind=${protoKind} 必须拒绝`);
  assert.equal(res.changed, false);
}

// ── r346 R1 致命-1 & 建议-1: resolvePermissionModeFor 与 sanitizePermissionModeBySession ──
assert.equal(resolvePermissionModeFor({}, 'bypassPermissions', null), 'bypassPermissions');
assert.equal(resolvePermissionModeFor({}, 'bypassPermissions', ''), 'bypassPermissions');
assert.equal(resolvePermissionModeFor({}, 'bypassPermissions', HOME_DRAFT_KEY), 'bypassPermissions');
assert.equal(resolvePermissionModeFor({}, 'bypassPermissions', 'draft-proj-d1-1'), 'bypassPermissions');
assert.equal(resolvePermissionModeFor({ [HOME_DRAFT_KEY]: 'plan' }, 'bypassPermissions', HOME_DRAFT_KEY), 'plan');
assert.equal(resolvePermissionModeFor({ 'draft-proj-d1-1': 'acceptEdits' }, 'bypassPermissions', 'draft-proj-d1-1'), 'acceptEdits');
// 关键安全边界：无显式记录的已有真实老会话恒回落 'default'，绝不被 defaultPermissionMode 静默提权
assert.equal(resolvePermissionModeFor({}, 'bypassPermissions', '11111111-2222-4333-8444-555555553461'), 'default');
assert.equal(resolvePermissionModeFor({}, 'auto', 'legacy-sid-without-entry'), 'default');
// 有显式记录的已有老会话保持原值
assert.equal(resolvePermissionModeFor({ 'legacy-sid': 'plan' }, 'bypassPermissions', 'legacy-sid'), 'plan');
// 损坏/非法条目安全忽略
assert.equal(resolvePermissionModeFor({ 'legacy-sid': 'yolo' }, 'bypassPermissions', 'legacy-sid'), 'default');
assert.equal(resolvePermissionModeFor({ [HOME_DRAFT_KEY]: 'yolo' }, 'auto', HOME_DRAFT_KEY), 'auto');
assert.equal(resolvePermissionModeFor(null, 'yolo', HOME_DRAFT_KEY), 'default');
assert.deepEqual(
  sanitizePermissionModeBySession({
    ok1: 'plan',
    ok2: 'bypassPermissions',
    bad1: 'yolo',
    bad2: 123,
    bad3: null,
    constructor: 'auto',
    prototype: 'auto',
  }),
  { ok1: 'plan', ok2: 'bypassPermissions' },
);
assert.deepEqual(sanitizePermissionModeBySession(null), {});
assert.deepEqual(sanitizePermissionModeBySession(['plan']), {});

// ── r346 R1 重要-2 / 重要-3 / 致命-1 store 真实链路白盒验证 ──
const { existsSync } = await import('node:fs');
const { dirname, join } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
if (existsSync(join(ROOT, 'client', 'node_modules', 'zustand', 'package.json'))) {
  const lsData = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsData.has(k) ? lsData.get(k) : null),
    setItem: (k, v) => lsData.set(k, String(v)),
    removeItem: (k) => lsData.delete(k),
  };
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.window = globalThis;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };

  const { useStore } = await import('../../client/src/stores/sessionStore.js');

  // 1) 单槽串行：先点 bypassPermissions（首请求挂起）再秒切 default → 并发在途最多 1，按序发送
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const putOrder = [];
  let inFlightNow = 0;
  let maxConcurrent = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      const body = JSON.parse(opts.body);
      if ('defaultPermissionMode' in body) {
        inFlightNow += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlightNow);
        putOrder.push(body.defaultPermissionMode);
        if (putOrder.length === 1) await firstGate;
        inFlightNow -= 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, defaultPermissionMode: body.defaultPermissionMode }) };
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  useStore.getState().setDefaultPermissionMode('bypassPermissions');
  useStore.getState().setDefaultPermissionMode('default');
  assert.equal(putOrder.length, 1, '首请求未 settle 前绝不并发发出第二个 PUT');
  releaseFirst();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(maxConcurrent, 1, 'defaultPermissionMode PUT 并发在途数上限必须为 1');
  assert.deepEqual(putOrder, ['bypassPermissions', 'default']);
  assert.equal(useStore.getState().defaultPermissionMode, 'default');
  assert.deepEqual(JSON.parse(lsData.get('cgui-sync-pending') || '{}'), {});

  // 2) 403 受限拒绝：清 pending、拉取服务端最新值回滚并展示错误提示
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      return { ok: false, status: 403, json: async () => ({ error: '远端隧道只读，禁止修改默认权限' }) };
    }
    if (String(url) === '/api/prefs/session-sync' && (!opts.method || opts.method === 'GET')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ permissionModes: {}, modelPins: {}, effortPins: {}, defaultPermissionMode: 'plan' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.getState().setDefaultPermissionMode('bypassPermissions');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'plan', '403 拒绝后必须按服务端值回滚');
  assert.equal(JSON.parse(lsData.get('cgui-default-permission-mode')), 'plan');
  assert.match(useStore.getState().defaultPermissionModeError || '', /禁止修改默认权限/);
  assert.deepEqual(JSON.parse(lsData.get('cgui-sync-pending') || '{}'), {}, '403 确定性拒绝必须清掉 pending outbox');

  // 3) r346 R2 重要-1a: PUT 403 且 GET 同 403/失败时，必须回滚至切换前快照 prevMode 并同步落盘
  useStore.setState({ defaultPermissionMode: 'acceptEdits', permissionMode: 'acceptEdits', defaultPermissionModeError: null });
  lsData.set('cgui-default-permission-mode', JSON.stringify('acceptEdits'));
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      return { ok: false, status: 403, json: async () => ({ error: '托管只读模式禁止修改默认权限' }) };
    }
    if (String(url) === '/api/prefs/session-sync' && (!opts.method || opts.method === 'GET')) {
      return { ok: false, status: 403, json: async () => ({ error: 'readonly-approve' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.getState().setDefaultPermissionMode('bypassPermissions');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'acceptEdits', 'PUT 403 + GET 403 时必须回滚到 prevMode');
  assert.equal(useStore.getState().permissionMode, 'acceptEdits', '镜像 permissionMode 必须同步回滚');
  assert.equal(JSON.parse(lsData.get('cgui-default-permission-mode')), 'acceptEdits');
  assert.match(useStore.getState().defaultPermissionModeError || '', /禁止修改默认权限/);
  assert.deepEqual(JSON.parse(lsData.get('cgui-sync-pending') || '{}'), {});

  // 4) r346 R2 重要-1b: 慢 GET ABA 竞态防护 —— 旧 403 触发的慢 GET 绝不覆盖后续 200 新写入与清空后的错误态
  let releaseSlowGet;
  const slowGetGate = new Promise((r) => { releaseSlowGet = r; });
  let putCountAba = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      putCountAba += 1;
      const body = JSON.parse(opts.body);
      if (putCountAba === 1) {
        return { ok: false, status: 403, json: async () => ({ error: '旧 403 错误' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, defaultPermissionMode: body.defaultPermissionMode }) };
    }
    if (String(url) === '/api/prefs/session-sync' && (!opts.method || opts.method === 'GET')) {
      await slowGetGate;
      return {
        ok: true,
        status: 200,
        json: async () => ({ permissionModes: {}, modelPins: {}, effortPins: {}, defaultPermissionMode: 'plan' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.getState().setDefaultPermissionMode('bypassPermissions'); // 触发 403 + 慢 GET
  await new Promise((r) => setTimeout(r, 20));
  useStore.getState().setDefaultPermissionMode('auto'); // 后续新写入 200 成功
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(useStore.getState().defaultPermissionMode, 'auto');
  assert.equal(useStore.getState().defaultPermissionModeError, null);
  releaseSlowGet(); // 此时旧慢 GET 才返回 'plan'
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'auto', '慢 GET 绝不得覆盖后续 200 成功的新值');
  assert.equal(useStore.getState().defaultPermissionModeError, null, '慢 GET 绝不得重挂旧 403 错误');

  // 5) migrateSessionKey 双向固化（草稿→真会话固化默认；无记录老会话→草稿固化 'default' 防提权）+ rollbackPermissionMode 传 null 删同步键
  const syncPuts = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      syncPuts.push(JSON.parse(opts.body));
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.setState({ defaultPermissionMode: 'auto', permissionMode: 'auto', permissionModeBySession: {} });
  useStore.getState().migrateSessionKey('draft-p1-d9-1', 'sid-promoted-1');
  assert.equal(useStore.getState().permissionModeBySession['sid-promoted-1'], 'auto');
  assert.ok(
    syncPuts.some((b) => b.kind === 'permissionMode' && b.sessionId === 'sid-promoted-1' && b.value === 'auto'),
    '未覆写草稿升格真 sessionId 时必须固化并同步当前 defaultPermissionMode',
  );
  // r346 R2 重要-2: 无记录老会话因失效/首条回滚转回草稿时，目标草稿键必须固化为 'default'（绝不继承 bypassPermissions）
  syncPuts.length = 0;
  useStore.setState({ defaultPermissionMode: 'bypassPermissions', permissionMode: 'bypassPermissions', permissionModeBySession: {} });
  useStore.getState().migrateSessionKey('sid-legacy-reset', 'draft-p1-d10-1', true);
  assert.equal(useStore.getState().permissionModeBySession['draft-p1-d10-1'], 'default');
  assert.equal(useStore.getState().getPermissionModeFor('draft-p1-d10-1'), 'default', '无记录老会话转草稿不得静默提权');
  assert.equal(syncPuts.length, 0, '转回草稿键不应向服务端推送同步表');

  // 老会话无记录时回滚须向服务端发 value:null 删除，不写 defaultPermissionMode
  syncPuts.length = 0;
  useStore.setState({ permissionModeBySession: { 'sid-legacy-rb': 'auto' } });
  useStore.getState().rollbackPermissionMode('sid-legacy-rb', undefined, 'CLI rejected');
  assert.ok(!('sid-legacy-rb' in useStore.getState().permissionModeBySession));
  assert.ok(
    syncPuts.some((b) => b.kind === 'permissionMode' && b.sessionId === 'sid-legacy-rb' && b.value === null),
    'prev===undefined 回滚必须发 null 删除同步键而非写 defaultPermissionMode',
  );

  // 6) r346 R3 重要-1a: 双 403 慢 GET 重叠切换（default → bypassPermissions 403 慢 GET 未回 → auto 403 + GET 403）
  //    最终必须回滚至最初未污染的基线 'default'，绝不得固化未获认可的 'bypassPermissions'
  useStore.setState({ defaultPermissionMode: 'default', permissionMode: 'default', defaultPermissionModeError: null });
  lsData.set('cgui-default-permission-mode', JSON.stringify('default'));
  lsData.set('cgui-sync-pending', JSON.stringify({}));
  let releaseFirst403Get;
  const first403GetGate = new Promise((r) => { releaseFirst403Get = r; });
  let getCountDouble403 = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      return { ok: false, status: 403, json: async () => ({ error: '双 403 受限禁止修改' }) };
    }
    if (String(url) === '/api/prefs/session-sync' && (!opts.method || opts.method === 'GET')) {
      getCountDouble403 += 1;
      if (getCountDouble403 === 1) {
        await first403GetGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({ permissionModes: {}, modelPins: {}, effortPins: {}, defaultPermissionMode: 'plan' }),
        };
      }
      return { ok: false, status: 403, json: async () => ({ error: 'readonly-approve' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.getState().setDefaultPermissionMode('bypassPermissions'); // 第 1 次 403，慢 GET 挂起
  await new Promise((r) => setTimeout(r, 20));
  useStore.getState().setDefaultPermissionMode('auto'); // 第 2 次 403 + GET 403
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'default', '双 403 重叠切换后必须回到最初基线 default');
  assert.equal(JSON.parse(lsData.get('cgui-default-permission-mode')), 'default');
  assert.deepEqual(JSON.parse(lsData.get('cgui-sync-pending') || '{}'), {});
  releaseFirst403Get(); // 第 1 个慢 GET 此时才回来（携带 'plan'），须被淘汰
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'default', '过期慢 GET 绝不得覆盖已回滚的 default');

  // 7) r346 R3 重要-1b: 5xx/断网点 bypassPermissions 失败后，遇 403 切回/切换最终必须回到基线 'default'
  useStore.setState({ defaultPermissionMode: 'default', permissionMode: 'default', defaultPermissionModeError: null });
  lsData.set('cgui-default-permission-mode', JSON.stringify('default'));
  lsData.set('cgui-sync-pending', JSON.stringify({}));
  let putStep5xx = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      putStep5xx += 1;
      if (putStep5xx === 1) {
        return { ok: false, status: 503, json: async () => ({ error: 'upstream 503' }) };
      }
      return { ok: false, status: 403, json: async () => ({ error: '只读受限' }) };
    }
    if (String(url) === '/api/prefs/session-sync' && (!opts.method || opts.method === 'GET')) {
      return { ok: false, status: 403, json: async () => ({ error: 'readonly-approve' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.getState().setDefaultPermissionMode('bypassPermissions'); // 503 失败，pending 残留、乐观态为 bypassPermissions
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(useStore.getState().defaultPermissionMode, 'bypassPermissions');
  useStore.getState().setDefaultPermissionMode('auto'); // 403 + GET 403，必须沿用 'default' 基线回滚
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'default', '5xx 失败后遇 403 必须回到原始基线 default');
  assert.equal(JSON.parse(lsData.get('cgui-default-permission-mode')), 'default');
  assert.deepEqual(JSON.parse(lsData.get('cgui-sync-pending') || '{}'), {});

  // 8) r346 R3 重要-1c & 建议-1: 403 慢 GET 在途期间 WS applyRemoteSessionSync 落地远端新值后，
  //    滞后慢 GET 绝不得倒覆该新值，也不得重挂旧 403 错误
  useStore.setState({ defaultPermissionMode: 'default', permissionMode: 'default', defaultPermissionModeError: null });
  lsData.set('cgui-default-permission-mode', JSON.stringify('default'));
  lsData.set('cgui-sync-pending', JSON.stringify({}));
  let releaseWsSlowGet;
  const wsSlowGetGate = new Promise((r) => { releaseWsSlowGet = r; });
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url) === '/api/prefs/session-sync' && opts.method === 'PUT') {
      return { ok: false, status: 403, json: async () => ({ error: '旧 403 拒绝' }) };
    }
    if (String(url) === '/api/prefs/session-sync' && (!opts.method || opts.method === 'GET')) {
      await wsSlowGetGate;
      return {
        ok: true,
        status: 200,
        json: async () => ({ permissionModes: {}, modelPins: {}, effortPins: {}, defaultPermissionMode: 'plan' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  useStore.getState().setDefaultPermissionMode('bypassPermissions'); // 403 + 慢 GET 挂起
  await new Promise((r) => setTimeout(r, 20));
  // 此时 WS 广播到达，将 defaultPermissionMode 收敛为 'acceptEdits'
  useStore.getState().applyRemoteSessionSync({
    permissionModes: {},
    modelPins: {},
    effortPins: {},
    defaultPermissionMode: 'acceptEdits',
  });
  assert.equal(useStore.getState().defaultPermissionMode, 'acceptEdits');
  assert.equal(useStore.getState().defaultPermissionModeError, null);
  releaseWsSlowGet(); // 滞后慢 GET 返回 'plan'
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(useStore.getState().defaultPermissionMode, 'acceptEdits', 'WS 收敛后滞后慢 GET 绝不得倒覆新值');
  assert.equal(useStore.getState().defaultPermissionModeError, null, 'WS 收敛后滞后慢 GET 绝不得重挂旧 403 错误');
}

console.log('check-session-sync: all assertions passed');
