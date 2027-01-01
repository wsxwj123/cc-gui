import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

test('B01/B02: shouldSplitMacOverlaySidebarHeader handles all combinations and invalid inputs', async () => {
  const { shouldSplitMacOverlaySidebarHeader } = await load('client/src/utils/sessionHeaderLayout.js');
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: true, isSidebarHeaderDisplaced: false }), true);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: true, isSidebarHeaderDisplaced: true }), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: false, isSidebarHeaderDisplaced: false }), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: false, isSidebarHeaderDisplaced: true }), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader(), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader(null), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: '1', isSidebarHeaderDisplaced: 0 }), false);
});

test('B01/B02: readMacOverlaySidebarSplitFromDom reads attributes safely', async () => {
  const { readMacOverlaySidebarSplitFromDom } = await load('client/src/utils/sessionHeaderLayout.js');
  const mkDoc = (mac, disp) => ({
    documentElement: { getAttribute: (k) => (k === 'data-cgui-mac-overlay' ? mac : null) },
    querySelector: (s) => (s === '[data-cgui="sidebar-header"]' && disp !== undefined
      ? { getAttribute: (k) => (k === 'data-cgui-topbar-displaced' ? disp : null) }
      : null),
  });
  assert.equal(readMacOverlaySidebarSplitFromDom(mkDoc('1', null)), true);
  assert.equal(readMacOverlaySidebarSplitFromDom(mkDoc('1', '1')), false);
  assert.equal(readMacOverlaySidebarSplitFromDom(mkDoc('0', null)), false);
  assert.equal(readMacOverlaySidebarSplitFromDom(null), false);
  assert.equal(readMacOverlaySidebarSplitFromDom({}), false);
});

test('B03: sessionHeaderLayout constants and computeSessionHeaderTier hysteresis', async () => {
  const {
    TOPBAR_SESSION_SLOT_BUDGET_PX,
    SESSION_HEADER_TIERS,
    computeSessionHeaderTier,
  } = await load('client/src/utils/sessionHeaderLayout.js');
  assert.equal(TOPBAR_SESSION_SLOT_BUDGET_PX, 480);
  assert.equal(Object.isFrozen(SESSION_HEADER_TIERS), true);
  assert.deepEqual(SESSION_HEADER_TIERS, ['full', 'compact', 'tight']);

  const base = {
    parentWidth: 100, titleNaturalWidth: 200, badgesFullWidth: 120, badgesCompactWidth: 40,
    minTitleComfortPx: 180, minTitleTightPx: 112, gapPx: 20, hysteresisPx: 12,
  };
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 440, prevTier: 'full' }), 'full');
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 440, prevTier: 'compact' }), 'compact');
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 452, prevTier: 'compact' }), 'full');
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 272, prevTier: 'compact' }), 'compact');
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 272, prevTier: 'tight' }), 'tight');
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 284, prevTier: 'tight' }), 'compact');
  assert.equal(computeSessionHeaderTier({ ...base, containerWidth: 271, prevTier: 'compact' }), 'tight');
  assert.equal(computeSessionHeaderTier({ ...base, parentWidth: 0, containerWidth: 10, prevTier: 'tight' }), 'compact');
  for (const w of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 'bad']) {
    assert.equal(computeSessionHeaderTier({ ...base, containerWidth: w }), 'tight');
  }
});

test('B03: formatCompactContextLabel formats compact numbers and rejects invalid values', async () => {
  const { formatCompactContextLabel } = await load('client/src/utils/sessionHeaderLayout.js');
  assert.equal(formatCompactContextLabel({ contextTokens: 0 }), '');
  assert.equal(formatCompactContextLabel({ contextTokens: -5 }), '');
  assert.equal(formatCompactContextLabel({ contextTokens: Number.NaN }), '');
  assert.equal(formatCompactContextLabel({ contextTokens: 500 }), '500');
  const kLabel = formatCompactContextLabel({ contextTokens: 25000 });
  assert.equal(kLabel, '25k');
  assert.equal(kLabel.includes('命中') || kLabel.includes('/1M'), false);
  const mLabel = formatCompactContextLabel({ contextTokens: 1_200_000 });
  assert.equal(mLabel, '1.2M');
  assert.equal(mLabel.includes('命中') || mLabel.includes('/1M'), false);
  assert.equal(formatCompactContextLabel({ contextTokens: 1234, fmtTok: (n) => `${n}t` }), '1234t');
});

test('B04 regression: LOCAL_NOTICE_KINDS, isLocalNotice, isLocalOnlyEntry, dropLocalNoticesOf', async () => {
  const {
    LOCAL_NOTICE_KINDS, isLocalNotice, isLocalOnlyEntry, dropLocalNoticesOf,
  } = await load('client/src/utils/localNotice.js');
  assert.deepEqual(LOCAL_NOTICE_KINDS, ['error', 'empty', 'budget', 'stall', 'done']);
  const notice = { uuid: 'n-1', type: 'turn', localNotice: LOCAL_NOTICE_KINDS[0], ownerKey: 'sid-1' };
  const otherOwnerNotice = { uuid: 'n-2', type: 'turn', localNotice: LOCAL_NOTICE_KINDS[0], ownerKey: 'sid-2' };
  const normal = { uuid: 'a-1', type: 'turn', ownerKey: 'sid-1' };
  assert.equal(isLocalNotice(notice), true);
  assert.equal(isLocalNotice(normal), false);
  assert.equal(isLocalOnlyEntry(notice), true);
  assert.equal(isLocalOnlyEntry({ type: 'btw' }), true);
  assert.equal(isLocalOnlyEntry({ type: 'denial' }), true);
  assert.equal(isLocalOnlyEntry({ type: 'mode-mismatch' }), true);
  assert.equal(isLocalOnlyEntry({ type: 'denial-circuit-open' }), true);
  assert.equal(isLocalOnlyEntry(normal), false);
  const list = [notice, otherOwnerNotice, normal];
  assert.deepEqual(dropLocalNoticesOf(list, 'sid-1'), [otherOwnerNotice, normal]);
  assert.equal(dropLocalNoticesOf(list, 'sid-other'), list);
});

test('B04: isTurnScopedDenialEntry matches only denial and denial-circuit-open', async () => {
  const { isTurnScopedDenialEntry } = await load('client/src/utils/localNotice.js');
  assert.equal(isTurnScopedDenialEntry({ type: 'denial' }), true);
  assert.equal(isTurnScopedDenialEntry({ type: 'denial-circuit-open' }), true);
  assert.equal(isTurnScopedDenialEntry({ type: 'turn' }), false);
  assert.equal(isTurnScopedDenialEntry({ type: 'btw' }), false);
  assert.equal(isTurnScopedDenialEntry(null), false);
  assert.equal(isTurnScopedDenialEntry(undefined), false);
});

test('B04: anchorTurnDenials rule 1 matches toolUseId and denied- prefix and is idempotent', async () => {
  const { anchorTurnDenials } = await load('client/src/utils/localNotice.js');
  const history = [
    { type: 'turn', uuid: 't-1', toolCalls: [{ id: 'tu_1' }] },
    { type: 'turn', uuid: 't-2' },
    { type: 'user', uuid: 'u-2' },
    { type: 'turn', uuid: 't-3', toolCalls: [{ toolUseId: 'tu_2' }] },
    { type: 'turn', uuid: '' },
    { type: 'turn', uuid: 't-4' },
  ];
  const chat = [
    { type: 'denial', uuid: 'd-1', toolUseId: 'tu_1' },
    { type: 'denial-circuit-open', uuid: 'denied-tu_2' },
    { type: 'denial', uuid: 'denied-keep', anchorUuid: 'preset' },
  ];
  const anchored = anchorTurnDenials(chat, history);
  assert.equal(anchored[0].anchorUuid, 't-2');
  assert.equal(anchored[1].anchorUuid, 't-4');
  assert.equal(anchored[2].anchorUuid, 'preset');
  assert.equal(anchorTurnDenials(anchored, history), anchored);
});

test('B04: anchorTurnDenials rule 2 uses sinceMs without false bind and isolates ownerKeys', async () => {
  const { anchorTurnDenials } = await load('client/src/utils/localNotice.js');
  const history = [{ type: 'turn', uuid: 't-old', timestamp: '2026-01-01T00:00:00Z' }];
  const chat = [{ type: 'denial', uuid: 'denied-s1', ownerKey: '会话-中文-A' }];
  const futureMs = Date.parse('2026-06-01T00:00:00Z');
  assert.equal(anchorTurnDenials(chat, history, futureMs, { fallbackToLatestTurn: false, ownerKeys: ['会话-中文-A'] }), chat);

  const hist2 = [...history, { type: 'turn', uuid: 't-new', timestamp: '2026-06-02T00:00:00Z' }];
  assert.equal(anchorTurnDenials(chat, hist2, futureMs, { ownerKeys: ['会话-中文-B'] }), chat);
  const res = anchorTurnDenials(chat, hist2, futureMs, { ownerKeys: ['会话-中文-A'] });
  assert.equal(res[0].anchorUuid, 't-new');
});

test('B04: anchorTurnDenials rule 3 fallbackToLatestTurn and dropOrphanIfNoTurn', async () => {
  const { anchorTurnDenials } = await load('client/src/utils/localNotice.js');
  const chat = [{ type: 'denial', uuid: 'denied-o1' }];
  assert.equal(anchorTurnDenials(null, []), null);
  const bound = anchorTurnDenials(chat, [{ type: 'turn', uuid: 't-last' }], null, { fallbackToLatestTurn: true });
  assert.equal(bound[0].anchorUuid, 't-last');
  const dropped = anchorTurnDenials(chat, [{ type: 'user', uuid: 'u-1' }], null, {
    fallbackToLatestTurn: true, dropOrphanIfNoTurn: true,
  });
  assert.deepEqual(dropped, []);
});

test('B04: placeAnchoredDenials, shouldRenderTrailingLiveEntry, pruneRewoundDenials', async () => {
  const {
    placeAnchoredDenials, shouldRenderTrailingLiveEntry, pruneRewoundDenials,
  } = await load('client/src/utils/localNotice.js');
  const history = [{ uuid: 't-1', type: 'turn' }, { uuid: 't-2', type: 'turn' }];
  const denied = { uuid: 'denied-1', type: 'denial', anchorUuid: 't-1', ownerKey: '会话-A' };
  const unchanged = placeAnchoredDenials(history, [{ uuid: 'x', type: 'turn' }]);
  assert.equal(unchanged.list, history);
  assert.equal(unchanged.placed.size, 0);

  const placed = placeAnchoredDenials(history, [denied]);
  assert.deepEqual(placed.list.map((e) => e.uuid), ['t-1', 'denied-1', 't-2']);
  assert.equal(placed.placed.has('denied-1'), true);

  assert.equal(shouldRenderTrailingLiveEntry(null), false);
  assert.equal(shouldRenderTrailingLiveEntry({ uuid: 'b1', type: 'btw' }), false);
  assert.equal(shouldRenderTrailingLiveEntry(denied, { placedSet: placed.placed }), false);
  assert.equal(shouldRenderTrailingLiveEntry({ uuid: 'm1' }, { mergedSet: new Set(['m1']) }), false);
  assert.equal(shouldRenderTrailingLiveEntry({ uuid: 'denied-paged', type: 'denial', anchorUuid: 't-0' }), false);
  assert.equal(shouldRenderTrailingLiveEntry({ uuid: 'live-1', type: 'denial' }), true);

  assert.equal(pruneRewoundDenials([denied], [], { isPagingTruncated: true, ownerKeys: ['会话-A'] })[0], denied);
  assert.equal(pruneRewoundDenials([denied], history, { isPagingTruncated: false, ownerKeys: ['会话-A'] })[0], denied);
  assert.deepEqual(pruneRewoundDenials([denied], [{ uuid: 't-2' }], { isPagingTruncated: false, ownerKeys: ['会话-A'] }), []);
});

test('B05: lib.rs enforces local_ok short-circuit and two-phase lazy system node fallback', () => {
  const src = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  assert.ok(src.includes('let local_ok = healthy && (!requires_local_routes || backend_has_local_routes('));
  const resolveIdx = src.indexOf('resolve_bundled_runtime(&handle)');
  const bundledIdx = src.indexOf('NodeSource::Bundled', resolveIdx);
  assert.ok(resolveIdx >= 0 && bundledIdx > resolveIdx);
  assert.equal(src.slice(resolveIdx, bundledIdx).includes('find_system_node()'), false);
  const fallbackSlice = src.slice(bundledIdx);
  assert.ok(fallbackSlice.includes('find_system_node()'));
  assert.ok(fallbackSlice.includes('NodeSource::System'));
});

test('B05: lib.rs Windows find_system_node sets UTF-8 OutputEncoding, no-window flag, and drag region', () => {
  const src = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const fnIdx = src.indexOf('fn find_system_node');
  assert.ok(fnIdx >= 0);
  const fnSlice = src.slice(fnIdx, fnIdx + 4000);
  assert.ok(fnSlice.includes('OutputEncoding'));
  assert.match(fnSlice, /utf-?8/i);
  assert.match(fnSlice, /CREATE_NO_WINDOW|NO_WINDOW/);
  assert.ok(src.includes('data-tauri-drag-region'));
});

test('B06: CLI_NPM_REGISTRY_ENDPOINTS, resolveCliCompareSrcKey, shouldUseManagedCliInstallerForUpdate', async () => {
  const {
    CLI_NPM_REGISTRY_ENDPOINTS, resolveCliCompareSrcKey, shouldUseManagedCliInstallerForUpdate,
  } = await load('server/utils/cli-version-source.js');
  assert.equal(Object.isFrozen(CLI_NPM_REGISTRY_ENDPOINTS), true);
  assert.deepEqual(Object.keys(CLI_NPM_REGISTRY_ENDPOINTS).sort(), ['huawei', 'npmjs', 'npmmirror', 'tencent']);
  for (const url of Object.values(CLI_NPM_REGISTRY_ENDPOINTS)) {
    assert.ok(url.startsWith('https://') && url.includes('@anthropic-ai/claude-code/latest'));
  }
  assert.equal(resolveCliCompareSrcKey('npm'), 'npm');
  assert.equal(resolveCliCompareSrcKey('managed'), 'npm');
  assert.equal(resolveCliCompareSrcKey('managed', { managedSource: 'official-native' }), 'native');
  assert.equal(resolveCliCompareSrcKey('native'), 'native');
  assert.equal(shouldUseManagedCliInstallerForUpdate('managed'), true);
  assert.equal(shouldUseManagedCliInstallerForUpdate('npm'), false);
  assert.equal(shouldUseManagedCliInstallerForUpdate('native'), false);
});

test('B06: buildNpmLatestCandidateUrls respects preferredSource and ignores prototype keys', async () => {
  const { CLI_NPM_REGISTRY_ENDPOINTS: E, buildNpmLatestCandidateUrls } = await load('server/utils/cli-version-source.js');
  const tencentFirst = buildNpmLatestCandidateUrls({ preferredSource: 'tencent' });
  assert.deepEqual(tencentFirst, [E.tencent, E.npmmirror, E.huawei, E.npmjs]);
  assert.deepEqual(buildNpmLatestCandidateUrls(), [E.npmjs, E.npmmirror, E.tencent, E.huawei]);
  assert.deepEqual(buildNpmLatestCandidateUrls({ preferredSource: '__proto__' }), [E.npmjs, E.npmmirror, E.tencent, E.huawei]);
  assert.deepEqual(buildNpmLatestCandidateUrls({ preferredSource: 'constructor' }), [E.npmjs, E.npmmirror, E.tencent, E.huawei]);
});

test('B06: withDefaultVersionCheckHeaders sets default User-Agent without overwriting existing', async () => {
  const { withDefaultVersionCheckHeaders } = await load('server/utils/cli-version-source.js');
  assert.equal(withDefaultVersionCheckHeaders({})['User-Agent'], 'claude-gui-version-check');
  assert.equal(withDefaultVersionCheckHeaders({ 'user-agent': 'custom-ua' })['user-agent'], 'custom-ua');
  const merged = withDefaultVersionCheckHeaders({ Accept: 'application/json' });
  assert.equal(merged.Accept, 'application/json');
  assert.equal(merged['User-Agent'], 'claude-gui-version-check');
});

test('B06: parseSafeLatestVersionJson accepts semver and rejects invalid payloads', async () => {
  const { parseSafeLatestVersionJson } = await load('server/utils/cli-version-source.js');
  assert.equal(parseSafeLatestVersionJson('{"version":"1.2.3"}'), '1.2.3');
  assert.equal(parseSafeLatestVersionJson('{"version":"2.0.0-beta.1"}'), '2.0.0-beta.1');
  for (const bad of ['not-json', '[{"version":"1.2.3"}]', '{}', '{"__proto__":{"version":"1.2.3"}}', '{"version":"latest"}']) {
    assert.throws(() => parseSafeLatestVersionJson(bad), Error);
  }
});

test('B06: fetchCliNpmLatestWithFallback falls back on 403/dirty JSON and rejects on budget/total failure', async () => {
  const { fetchCliNpmLatestWithFallback } = await load('server/utils/cli-version-source.js');
  const seen = [];
  const ver = await fetchCliNpmLatestWithFallback({
    preferredSource: 'tencent',
    getText: async (url, headers, opts) => {
      seen.push({ url, ua: headers['User-Agent'], timeoutMs: opts.timeoutMs });
      if (seen.length === 1) throw new Error('HTTP 403');
      if (seen.length === 2) return '{bad';
      return '{"version":"1.9.2"}';
    },
  });
  assert.equal(ver, '1.9.2');
  assert.equal(seen.length, 3);
  assert.equal(seen[0].ua, 'claude-gui-version-check');

  await assert.rejects(() => fetchCliNpmLatestWithFallback({
    getText: async () => { throw new Error('down'); },
  }), Error);

  let now = 0;
  await assert.rejects(() => fetchCliNpmLatestWithFallback({
    totalBudgetMs: 100,
    nowFn: () => { now += 60; return now; },
    getText: async () => { throw new Error('timeout'); },
  }), Error);
});
