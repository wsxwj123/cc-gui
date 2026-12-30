#!/usr/bin/env node
// r367 P1-HOME-BRANCH-LABEL-01 白盒单元测试：
// 覆盖正常分支、长分支、分离 HEAD、探测中、未信任、独立分支、已在 Worktree、公网受限 8 种场景。
// Run: node tests/unit/check-r367-home-branch-label.mjs
import assert from 'node:assert/strict';
import { resolveHomeBranchLabel } from '../../client/src/utils/homeBranchLabel.js';

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err)}`);
  }
}

check('1. 正常分支：显示真实分支名（trim 去空白），title 与 ariaLabel 含分支名且不含「本地直改」', () => {
  const master = resolveHomeBranchLabel({
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: true, branch: 'master' },
  });
  assert.equal(master.label, 'master');
  assert.equal(master.branchName, 'master');
  assert.equal(master.localOptionTitle, 'master');
  assert.ok(master.title.includes('master'));
  assert.ok(master.ariaLabel.includes('master'));
  assert.equal(master.label.includes('本地直改'), false);
  assert.equal(master.title.includes('本地直改'), false);

  const feat = resolveHomeBranchLabel({
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: true, branch: '  feat/r367-demo  ' },
  });
  assert.equal(feat.label, 'feat/r367-demo');
  assert.equal(feat.branchName, 'feat/r367-demo');
  assert.ok(feat.title.includes('feat/r367-demo'));
  assert.ok(feat.ariaLabel.includes('feat/r367-demo'));
});

check('2. 超长分支：纯函数保留完整分支名（截断由 CSS 控制），悬停 title 与 ariaLabel 完整可读', () => {
  const longBranch = 'feature/r367-very-long-branch-name-to-verify-truncation-in-home-bar';
  const res = resolveHomeBranchLabel({
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: true, branch: longBranch },
  });
  assert.equal(res.label, longBranch);
  assert.equal(res.branchName, longBranch);
  assert.equal(res.localOptionTitle, longBranch);
  assert.ok(res.title.includes(longBranch));
  assert.ok(res.ariaLabel.includes(longBranch));
  assert.equal(res.label.includes('本地直改'), false);
});

check('3. 分离 HEAD：探测完成且分支为空（null / 空串 / 空白）时优雅回退为 HEAD，绝不为空或「本地直改」', () => {
  for (const branch of [null, '', '   ']) {
    const res = resolveHomeBranchLabel({
      homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: true, branch },
      homeGitProbing: false,
    });
    assert.equal(res.label, 'HEAD');
    assert.equal(res.branchName, '');
    assert.equal(res.localOptionTitle, 'HEAD');
    assert.ok(res.title.includes('HEAD'));
    assert.ok(res.ariaLabel.includes('HEAD'));
    assert.equal(res.label.includes('本地直改'), false);
  }
});

check('4. 探测中：显示非空提示「当前分支」，绝不闪出「本地直改」', () => {
  const res = resolveHomeBranchLabel({
    homeGitSummary: null,
    homeGitProbing: true,
  });
  assert.equal(res.label, '当前分支');
  assert.equal(res.localOptionTitle, '当前分支');
  assert.ok(res.label.length > 0);
  assert.equal(res.label.includes('本地直改'), false);
  assert.equal(res.title.includes('本地直改'), false);
  assert.ok(res.title.includes('探测'));
});

check('5. 未信任目录：trusted === false 且无分支名时优雅回退为「当前分支」，不显示「本地直改」', () => {
  const res = resolveHomeBranchLabel({
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: false, branch: null },
    homeGitProbing: false,
  });
  assert.equal(res.label, '当前分支');
  assert.equal(res.localOptionTitle, '当前分支');
  assert.ok(res.title.includes('未信任'));
  assert.equal(res.label.includes('本地直改'), false);
  assert.equal(res.title.includes('本地直改'), false);
});

check('6. 独立分支隔离态：effectiveIsolate === true 固定显示「独立分支」且保留 localOptionTitle 分支名', () => {
  const res = resolveHomeBranchLabel({
    effectiveIsolate: true,
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: true, branch: 'master' },
  });
  assert.equal(res.label, '独立分支');
  assert.equal(res.title, '在独立分支工作树中隔离运行');
  assert.equal(res.ariaLabel, '独立分支');
  assert.equal(res.branchName, 'master');
  assert.equal(res.localOptionTitle, 'master');
});

check('7. 已在 Worktree：isCurrentWorktree === true 优先级最高，固定显示「已在独立分支」', () => {
  const res = resolveHomeBranchLabel({
    isCurrentWorktree: true,
    effectiveIsolate: true,
    isHomeRestricted: true,
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: true, trusted: true, branch: 'wt/demo' },
  });
  assert.equal(res.label, '已在独立分支');
  assert.equal(res.title, '当前目录已在独立分支工作树中，无需重复隔离');
  assert.equal(res.ariaLabel, '已在独立分支');
});

check('8. 公网受限：有分支名时显示真实分支名且 title 含公网受限与分支名；无摘要时回退「当前分支」', () => {
  const withBranch = resolveHomeBranchLabel({
    isHomeRestricted: true,
    homeGitSummary: { ok: true, isGitRepo: true, isWorktree: false, trusted: true, branch: 'main' },
  });
  assert.equal(withBranch.label, 'main');
  assert.ok(withBranch.title.includes('公网受限'));
  assert.ok(withBranch.title.includes('main'));
  assert.ok(withBranch.ariaLabel.includes('main'));
  assert.equal(withBranch.label.includes('本地直改'), false);
  assert.equal(withBranch.title.includes('本地直改'), false);

  const withoutSummary = resolveHomeBranchLabel({
    isHomeRestricted: true,
    homeGitSummary: null,
    homeGitProbing: false,
  });
  assert.equal(withoutSummary.label, '当前分支');
  assert.ok(withoutSummary.title.includes('公网受限'));
  assert.equal(withoutSummary.label.includes('本地直改'), false);
  assert.equal(withoutSummary.title.includes('本地直改'), false);
});

console.log(`\ncheck-r367-home-branch-label: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
