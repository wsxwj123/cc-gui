// 白盒单测：r395 模块 A（非 macOS Overlay 侧栏合并、会话顶栏三档滞回与紧凑胶囊、自动挡拒绝提示按轮锚定）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TOPBAR_SESSION_SLOT_BUDGET_PX,
  SESSION_HEADER_TIERS,
  shouldSplitMacOverlaySidebarHeader,
  readMacOverlaySidebarSplitFromDom,
  computeSessionHeaderTier,
  formatCompactContextLabel,
} from '../../client/src/utils/sessionHeaderLayout.js';

import {
  isTurnScopedDenialEntry,
  anchorTurnDenials,
  placeAnchoredDenials,
  shouldRenderTrailingLiveEntry,
  pruneRewoundDenials,
} from '../../client/src/utils/localNotice.js';

import { SKIN_ANCHOR_IDS } from '../../client/src/utils/skinAnchors.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
}

// 1. sessionHeaderLayout.js 边界
check('constants', () => {
  assert.equal(TOPBAR_SESSION_SLOT_BUDGET_PX, 480);
  assert.equal(Object.isFrozen(SESSION_HEADER_TIERS), true);
  assert.deepEqual(SESSION_HEADER_TIERS, ['full', 'compact', 'tight']);
});

check('shouldSplitMacOverlaySidebarHeader strict booleans', () => {
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: true, isSidebarHeaderDisplaced: false }), true);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: true, isSidebarHeaderDisplaced: true }), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: false, isSidebarHeaderDisplaced: false }), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr: 1, isSidebarHeaderDisplaced: 0 }), false);
  assert.equal(shouldSplitMacOverlaySidebarHeader(undefined), false);
});

check('readMacOverlaySidebarSplitFromDom handles missing methods', () => {
  assert.equal(readMacOverlaySidebarSplitFromDom(null), false);
  assert.equal(readMacOverlaySidebarSplitFromDom({ documentElement: {} }), false);
  assert.equal(readMacOverlaySidebarSplitFromDom({
    documentElement: { getAttribute: (k) => (k === 'data-cgui-mac-overlay' ? '1' : null) },
    querySelector: () => null,
  }), true);
});

check('computeSessionHeaderTier clamps negative/NaN and honors hysteresis', () => {
  const tier = computeSessionHeaderTier({
    containerWidth: 445,
    parentWidth: -50,
    titleNaturalWidth: Number.NaN,
    badgesFullWidth: 120,
    badgesCompactWidth: 40,
    minTitleComfortPx: 180,
    minTitleTightPx: 112,
    gapPx: 20,
    hysteresisPx: 12,
    prevTier: 'full',
  });
  assert.equal(tier, 'full');
  assert.equal(computeSessionHeaderTier({ containerWidth: 0 }), 'tight');
  assert.equal(computeSessionHeaderTier({ containerWidth: -1 }), 'tight');
});

check('formatCompactContextLabel edge cases', () => {
  assert.equal(formatCompactContextLabel({ contextTokens: 999 }), '999');
  assert.equal(formatCompactContextLabel({ contextTokens: 1000 }), '1k');
  assert.equal(formatCompactContextLabel({ contextTokens: 38400 }), '38k');
  assert.equal(formatCompactContextLabel({ contextTokens: 1_000_000 }), '1M');
  assert.equal(formatCompactContextLabel({ contextTokens: 1_550_000 }), '1.6M');
  assert.equal(formatCompactContextLabel({ contextTokens: 0 }), '');
  assert.equal(formatCompactContextLabel({ contextTokens: 4200, fmtTok: (n) => `${n / 1000}K` }), '4.2K');
});

// 2. localNotice.js 边界
check('isTurnScopedDenialEntry', () => {
  assert.equal(isTurnScopedDenialEntry({ type: 'denial' }), true);
  assert.equal(isTurnScopedDenialEntry({ type: 'denial-circuit-open' }), true);
  assert.equal(isTurnScopedDenialEntry({ type: 'mode-mismatch' }), false);
  assert.equal(isTurnScopedDenialEntry(null), false);
});

check('anchorTurnDenials id fallback, ref stability, and isolation', () => {
  const history = [
    { type: 'turn', uuid: 't-1', toolCalls: [{ id: 'tool_a' }] },
    { type: 'turn', uuid: 't-2' },
    { type: 'user', uuid: 'u-2' },
    { type: 'turn', uuid: 't-3', timestamp: '2026-07-01T00:00:00Z' },
  ];
  const d1 = { type: 'denial', id: 'denied-tool_a', ownerKey: 's1' };
  const d2 = { type: 'denial', uuid: 'd-other', ownerKey: 's2' };
  const res = anchorTurnDenials([d1, d2], history, Date.parse('2026-06-01T00:00:00Z'), { ownerKeys: ['s1'] });
  assert.equal(res[0].anchorUuid, 't-2');
  assert.equal(res[1], d2);
  assert.equal(anchorTurnDenials(res, history, null, { ownerKeys: ['s1'] }), res);
});

check('placeAnchoredDenials preserves order and uses id fallback', () => {
  const hist = [{ uuid: 't-1', type: 'turn' }, { uuid: 't-2', type: 'turn' }];
  const d1 = { id: 'den-1', type: 'denial', anchorUuid: 't-1' };
  const d2 = { uuid: 'den-2', type: 'denial-circuit-open', anchorUuid: 't-1' };
  const placed = placeAnchoredDenials(hist, [d1, d2]);
  assert.deepEqual(placed.list.map((x) => x.uuid || x.id), ['t-1', 'den-1', 'den-2', 't-2']);
  assert.equal(placed.placed.has('den-1'), true);
  assert.equal(placed.placed.has('den-2'), true);
  assert.equal(shouldRenderTrailingLiveEntry(d1, { placedSet: placed.placed }), false);
  assert.equal(shouldRenderTrailingLiveEntry({ id: 'den-paged', type: 'denial', anchorUuid: 't-0' }), false);
  assert.equal(shouldRenderTrailingLiveEntry({ id: 'den-live', type: 'denial' }), true);
});

check('pruneRewoundDenials respects paging truncation and ownerKeys', () => {
  const d1 = { uuid: 'd-1', type: 'denial', anchorUuid: 't-gone', ownerKey: 's1' };
  const d2 = { uuid: 'd-2', type: 'denial', anchorUuid: 't-gone', ownerKey: 's2' };
  assert.equal(pruneRewoundDenials([d1], [], { isPagingTruncated: true, ownerKeys: ['s1'] }).length, 1);
  const pruned = pruneRewoundDenials([d1, d2], [{ uuid: 't-alive' }], { isPagingTruncated: false, ownerKeys: ['s1'] });
  assert.deepEqual(pruned, [d2]);
  assert.equal(pruneRewoundDenials([d1], [{ uuid: 't-gone' }], { ownerKeys: ['s1'] })[0], d1);
});

// 3. 关键接线静态断言
check('App.jsx / useAtomicIconGroup.js / WorktreeSessionPopover.jsx / index.css wiring', () => {
  const app = read('client/src/App.jsx');
  const hook = read('client/src/hooks/useAtomicIconGroup.js');
  const wt = read('client/src/components/WorktreeSessionPopover.jsx');
  const css = read('client/src/index.css');

  assert.ok(app.includes('readMacOverlaySidebarSplitFromDom(document)'));
  assert.ok(app.includes('isSplitMacSidebarHeader'));
  assert.ok(app.includes('<div data-tauri-drag-region="" className="flex-1 min-w-6 self-stretch" />'));
  assert.ok(app.includes('data-sh-tier={headerTier}'));
  assert.ok(app.includes('formatCompactContextLabel({ contextTokens, fmtTok })'));
  assert.ok(app.includes('anchorTurnDenials('));
  assert.ok(app.includes('placeAnchoredDenials('));
  assert.ok(app.includes('shouldRenderTrailingLiveEntry('));
  assert.ok(app.includes('pruneRewoundDenials('));
  assert.ok(app.includes('toolUseId: event.tool_use_id || null'));
  assert.ok(app.includes('data-sh-cluster="session-actions"'));
  assert.ok(!app.includes('data-cgui="session-actions-cluster"'));

  assert.ok(hook.includes('TOPBAR_SESSION_SLOT_BUDGET_PX'));
  assert.ok(!hook.includes('Math.min(Math.ceil(Math.max(child.offsetWidth || 0, child.scrollWidth || 0)), 320)'));

  assert.ok(wt.includes('compact = false'));
  assert.ok(wt.includes('{!compact && <span className="truncate min-w-0 flex-1">{displayBranch}</span>}'));

  assert.ok(css.includes('[data-testid="pane-header"]:not([data-sh-tier]) .cgui-breadcrumb-parent'));
  assert.ok(css.includes('[data-sh-tier="tight"] .cgui-breadcrumb-parent'));
});

check('App.jsx and WorktreeSessionPopover.jsx data-cgui anchors stay within SKIN_ANCHOR_IDS', () => {
  const registered = new Set(SKIN_ANCHOR_IDS);
  const re = /data-cgui="([a-z0-9-]+)"/g;
  for (const rel of ['client/src/App.jsx', 'client/src/components/WorktreeSessionPopover.jsx']) {
    const src = read(rel);
    const unknown = new Set();
    for (const m of src.matchAll(re)) {
      const id = m[1];
      if (id === 'pane') continue;
      if (!registered.has(id)) unknown.add(id);
    }
    assert.deepEqual([...unknown], [], `${rel} contains unregistered data-cgui anchors`);
  }
});

console.log(`check-r395-chrome-and-denial: ${passed} passed`);
