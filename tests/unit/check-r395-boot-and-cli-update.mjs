#!/usr/bin/env node
// r395-b 白盒单测：Windows 启动惰性回退状态机 + 托管版 CLI 版本检查与一键更新闭环（零第三方依赖）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLI_NPM_REGISTRY_ENDPOINTS,
  resolveCliCompareSrcKey,
  buildNpmLatestCandidateUrls,
  withDefaultVersionCheckHeaders,
  parseSafeLatestVersionJson,
  fetchCliNpmLatestWithFallback,
  shouldUseManagedCliInstallerForUpdate,
} from '../../server/utils/cli-version-source.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── 1. cli-version-source.js 全分支 ──────────────────────────────────────
assert.equal(Object.isFrozen(CLI_NPM_REGISTRY_ENDPOINTS), true);
assert.deepEqual(
  Object.keys(CLI_NPM_REGISTRY_ENDPOINTS).sort(),
  ['huawei', 'npmjs', 'npmmirror', 'tencent'],
);
assert.equal(resolveCliCompareSrcKey('npm'), 'npm');
assert.equal(resolveCliCompareSrcKey('managed'), 'npm');
assert.equal(resolveCliCompareSrcKey('managed', { managedSource: 'npmmirror' }), 'npm');
assert.equal(resolveCliCompareSrcKey('managed', { managedSource: 'official-native' }), 'native');
assert.equal(resolveCliCompareSrcKey('native'), 'native');
assert.equal(resolveCliCompareSrcKey('brew'), 'native');
assert.equal(resolveCliCompareSrcKey('unknown'), 'native');

assert.equal(shouldUseManagedCliInstallerForUpdate('managed'), true);
assert.equal(shouldUseManagedCliInstallerForUpdate('npm'), false);
assert.equal(shouldUseManagedCliInstallerForUpdate('native'), false);

// buildNpmLatestCandidateUrls & 原型链污染防护
const E = CLI_NPM_REGISTRY_ENDPOINTS;
assert.deepEqual(
  buildNpmLatestCandidateUrls({ preferredSource: 'npmmirror' }),
  [E.npmmirror, E.tencent, E.huawei, E.npmjs],
);
assert.deepEqual(
  buildNpmLatestCandidateUrls({ preferredSource: 'huawei' }),
  [E.huawei, E.npmmirror, E.tencent, E.npmjs],
);
assert.deepEqual(
  buildNpmLatestCandidateUrls({ preferredSource: 'npmjs' }),
  [E.npmjs, E.npmmirror, E.tencent, E.huawei],
);
for (const badKey of [null, undefined, '', 'toString', '__proto__', 'constructor', 'prototype', 'unknown']) {
  assert.deepEqual(
    buildNpmLatestCandidateUrls({ preferredSource: badKey }),
    [E.npmjs, E.npmmirror, E.tencent, E.huawei],
  );
}

// withDefaultVersionCheckHeaders
assert.equal(withDefaultVersionCheckHeaders({})['User-Agent'], 'claude-gui-version-check');
assert.equal(withDefaultVersionCheckHeaders({ 'User-Agent': '   ' })['User-Agent'], 'claude-gui-version-check');
assert.equal(withDefaultVersionCheckHeaders({ 'user-agent': 'custom/1.0' })['user-agent'], 'custom/1.0');
assert.equal(withDefaultVersionCheckHeaders({ Accept: 'application/json' }).Accept, 'application/json');

// parseSafeLatestVersionJson
assert.equal(parseSafeLatestVersionJson('{"version":"2.1.199"}'), '2.1.199');
assert.equal(parseSafeLatestVersionJson('{"version":"2.2.0-rc.1"}'), '2.2.0-rc.1');
for (const bad of ['null', '[]', '"1.2.3"', '{"version":123}', '{}', '{"__proto__":{"version":"1.2.3"}}', '{"version":"v1.2.3"}']) {
  assert.throws(() => parseSafeLatestVersionJson(bad), Error);
}

// fetchCliNpmLatestWithFallback
{
  const calls = [];
  const v = await fetchCliNpmLatestWithFallback({
    preferredSource: 'tencent',
    totalBudgetMs: 12000,
    perSourceTimeoutMs: 4000,
    nowFn: () => 1000,
    getText: async (url, headers, opts) => {
      calls.push({ url, ua: headers['User-Agent'], accept: headers.Accept, timeoutMs: opts.timeoutMs });
      if (calls.length === 1) throw new Error('HTTP 403');
      if (calls.length === 2) return '{"version":"invalid"}';
      return '{"version":"2.1.201"}';
    },
  });
  assert.equal(v, '2.1.201');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, E.tencent);
  assert.equal(calls[1].url, E.npmmirror);
  assert.equal(calls[2].url, E.huawei);
  assert.equal(calls[0].ua, 'claude-gui-version-check');
  assert.equal(calls[0].timeoutMs, 4000);
}
{
  let t = 0;
  await assert.rejects(
    () => fetchCliNpmLatestWithFallback({
      totalBudgetMs: 100,
      perSourceTimeoutMs: 4000,
      nowFn: () => (t += 60),
      getText: async () => { throw new Error('slow'); },
    }),
    /总预算|所有 npm 版本源均查询失败/,
  );
}
await assert.rejects(
  () => fetchCliNpmLatestWithFallback({ getText: null }),
  /getText/,
);

// ── 2. src-tauri/src/lib.rs 静态契约 ─────────────────────────────────────
const libRs = readFileSync(join(root, 'src-tauri/src/lib.rs'), 'utf8');
assert.ok(libRs.includes('let local_ok = healthy && (!requires_local_routes || backend_has_local_routes('));
assert.ok(libRs.includes('Duration::from_millis(120)'));
assert.ok(libRs.includes('let poll_ms = if start.elapsed() < Duration::from_secs(2) {'));
assert.ok(libRs.includes('let mut tried_system_fallback = false;'));
assert.ok(libRs.includes('let mut next_candidate: Option<(NodeSource, PathBuf)>'));
assert.ok(libRs.includes("'outer: while let Some((source, node_path)) = next_candidate.take()"));
assert.ok(libRs.includes('[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;'));
assert.ok(libRs.includes('CREATE_NO_WINDOW'));

const resolveIdx = libRs.indexOf('resolve_bundled_runtime(&handle)');
const bundledIdx = libRs.indexOf('NodeSource::Bundled', resolveIdx);
assert.ok(resolveIdx >= 0 && bundledIdx > resolveIdx);
assert.equal(libRs.slice(resolveIdx, bundledIdx).includes('find_system_node()'), false);

// ── 3. server/routes/version-check.js 静态契约 ───────────────────────────
const vcSrc = readFileSync(join(root, 'server/routes/version-check.js'), 'utf8');
assert.match(vcSrc, /import \{[^}]*resolveManagedClaude[^}]*\} from '\.\.\/utils\/claude-resolver\.js';/);
assert.match(vcSrc, /import \{[^}]*fetchCliNpmLatestWithFallback[^}]*\} from '\.\.\/utils\/cli-version-source\.js';/);
assert.match(vcSrc, /let ccCacheVariant = '';/);
assert.match(vcSrc, /export function compareSrcKey\(installMethod\) \{/);
assert.match(vcSrc, /async function fetchNpmLatest\(activeMethod = null\) \{/);
assert.match(vcSrc, /const preferredSource = activeMethod === 'managed'/);
assert.match(vcSrc, /ccCache = latest; ccCacheSrc = srcKey; ccCacheVariant = cacheVariant; ccCachedAt = now;/);
assert.match(vcSrc, /if \(ccCache && ccCacheSrc === srcKey\) \{[\s\S]{0,400}?staleError =/);
assert.match(vcSrc, /srcKey === 'native'\s*\?\s*await fetchNativeLatest\(\)\s*:\s*await fetchNpmLatest\(method\)/);

// ── 4. updateStore.js & SidebarUpdateControl.jsx 静态契约 ────────────────
const storeSrc = readFileSync(join(root, 'client/src/stores/updateStore.js'), 'utf8');
assert.ok(storeSrc.includes("if (state.method === 'managed')"));
assert.ok(storeSrc.includes('/api/cli-installer/status'));
assert.ok(storeSrc.includes('/api/cli-installer/install'));
assert.ok(storeSrc.includes('/api/cli-installer/stream?jobId='));
assert.ok(storeSrc.includes('/api/cli-installer/cancel'));
assert.ok(storeSrc.includes("if (curSource === 'official-native') installSource = 'official-native';"));
assert.ok(storeSrc.includes('closeManagedEventSource();'));

const sidebarSrc = readFileSync(join(root, 'client/src/components/SidebarUpdateControl.jsx'), 'utf8');
const hiddenMatches = sidebarSrc.match(/state\.method !== 'managed' &&/g) || [];
assert.ok(hiddenMatches.length >= 2, '两处「改用终端」按钮在 managed 态下都应隐藏');

console.log('PASS check-r395-boot-and-cli-update');
