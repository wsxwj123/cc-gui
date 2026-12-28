#!/usr/bin/env node
// 单测:r324/P2-1 原生窗口主题映射（15 套内置主题家族 × light/dark/auto + 单态固定深/浅家族 + 非法 themeTone）
// 与单飞串行合并同步器（dark -> light -> dark 并发竞态、dark -> auto(null) 二次同步、失败不污染 lastSynced）。
// Run: node tests/unit/check-r324-native-theme.mjs
import assert from 'node:assert/strict';
import { THEME_FAMILIES, sanitizeThemeFamily, sanitizeThemeTone } from '../../client/src/stores/sessionStore.js';
import { resolveNativeWindowTheme, createNativeThemeSyncer } from '../../client/src/utils/nativeTheme.js';

// t1: 全部 26 套内置主题家族 × (light / dark / auto) 映射矩阵 + sanitizeThemeFamily / sanitizeThemeTone 脏值回退
{
  assert.equal(THEME_FAMILIES.length, 26, 't1: 内置主题家族数量应为 26 套');
  assert.equal(sanitizeThemeFamily('tokyonight'), 'tokyonight', 't1: 恢复的经典主题通过白名单校验');
  assert.equal(sanitizeThemeFamily('__proto__'), 'default', 't1: 原型键名脏值回退 default');
  assert.equal(sanitizeThemeFamily('evil"><script>'), 'default', 't1: 非法注入字符串回退 default');
  assert.equal(sanitizeThemeFamily(''), 'default', 't1: 空串回退 default');
  assert.equal(sanitizeThemeFamily(null), 'default', 't1: null 回退 default');
  assert.equal(sanitizeThemeTone('auto'), 'auto', 't1: sanitizeThemeTone 允许 auto');
  assert.equal(sanitizeThemeTone('light'), 'light', 't1: sanitizeThemeTone 允许 light');
  assert.equal(sanitizeThemeTone('dark'), 'dark', 't1: sanitizeThemeTone 允许 dark');
  assert.equal(sanitizeThemeTone('sepia'), 'auto', 't1: sanitizeThemeTone 未知值回退 auto');
  assert.equal(sanitizeThemeTone('DARK'), 'auto', 't1: sanitizeThemeTone 大小写不符回退 auto');
  assert.equal(sanitizeThemeTone('__proto__'), 'auto', 't1: sanitizeThemeTone 原型键回退 auto');
  assert.equal(sanitizeThemeTone('dark" onload="1'), 'auto', 't1: sanitizeThemeTone 注入串回退 auto');
  assert.equal(sanitizeThemeTone(''), 'auto', 't1: sanitizeThemeTone 空串回退 auto');
  assert.equal(sanitizeThemeTone(null), 'auto', 't1: sanitizeThemeTone null 回退 auto');
  assert.equal(sanitizeThemeTone(undefined), 'auto', 't1: sanitizeThemeTone undefined 回退 auto');
  assert.equal(sanitizeThemeTone(123), 'auto', 't1: sanitizeThemeTone 非字符串回退 auto');
  for (const fam of THEME_FAMILIES) {
    // auto 模式下，默认族及全部 14 套浅/深双态家族都必须返回 null（交还系统外观跟随）
    for (const simulatedAutoVariant of [fam.light.id, fam.dark.id, '']) {
      assert.equal(
        resolveNativeWindowTheme('auto', simulatedAutoVariant, THEME_FAMILIES),
        null,
        `t1: 双态家族 ${fam.id} 在 themeTone=auto（当前变体=${JSON.stringify(simulatedAutoVariant)}）下必须返回 null`,
      );
    }
    // 显式 light / dark 分别返回 'light' / 'dark'
    assert.equal(
      resolveNativeWindowTheme('light', fam.light.id, THEME_FAMILIES),
      'light',
      `t1: 家族 ${fam.id} 在 themeTone=light 下应返回 'light'`,
    );
    assert.equal(
      resolveNativeWindowTheme('dark', fam.dark.id, THEME_FAMILIES),
      'dark',
      `t1: 家族 ${fam.id} 在 themeTone=dark 下应返回 'dark'`,
    );
  }
}

// t2: 单态固定深/浅扩展家族（light.id === dark.id 且非空）
{
  const extraFamilies = [
    ...THEME_FAMILIES,
    {
      id: 'obsidian-mono',
      name: '黑曜单态',
      light: { id: 'obsidian-only', bg: '#111216' },
      dark: { id: 'obsidian-only', bg: '#111216' },
    },
    {
      id: 'paper-mono',
      name: '宣纸单态',
      light: { id: 'paper-only', bg: '#FAFAF7' },
      dark: { id: 'paper-only', bg: '#FAFAF7' },
    },
    {
      id: 'explicit-mono',
      name: '显式方向单态',
      nativeTheme: 'dark',
      light: { id: 'explicit-only' },
      dark: { id: 'explicit-only' },
    },
    {
      id: 'suffix-mono',
      name: '后缀推断单态',
      light: { id: 'custom-dark' },
      dark: { id: 'custom-dark' },
    },
  ];

  for (const tone of ['auto', 'light', 'dark']) {
    assert.equal(
      resolveNativeWindowTheme(tone, 'obsidian-only', extraFamilies),
      'dark',
      `t2: 深色单态家族在 tone=${tone} 下恒返回 'dark'`,
    );
    assert.equal(
      resolveNativeWindowTheme(tone, 'paper-only', extraFamilies),
      'light',
      `t2: 浅色单态家族在 tone=${tone} 下恒返回 'light'`,
    );
    assert.equal(
      resolveNativeWindowTheme(tone, 'explicit-only', extraFamilies),
      'dark',
      `t2: 显式 nativeTheme=dark 单态在 tone=${tone} 下恒返回 'dark'`,
    );
    assert.equal(
      resolveNativeWindowTheme(tone, 'custom-dark', extraFamilies),
      'dark',
      `t2: 名称后缀 -dark 单态在 tone=${tone} 下恒返回 'dark'`,
    );
  }
}

// t3: 非法 themeTone 安全回落 null 并触发告警
{
  const warns = [];
  const res = resolveNativeWindowTheme('sepia', 'claude-dark', THEME_FAMILIES, {
    onWarn: (msg, val) => warns.push({ msg, val }),
  });
  assert.equal(res, null, 't3: 非法 themeTone 必须安全回落 null');
  assert.equal(warns.length, 1, 't3: 非法 themeTone 应记一次诊断告警');
  assert.equal(warns[0].val, 'sepia');

  const warns2 = [];
  assert.equal(
    resolveNativeWindowTheme(undefined, '', THEME_FAMILIES, {
      onWarn: (msg, val) => warns2.push({ msg, val }),
    }),
    null,
    't3: undefined themeTone 安全回落 null',
  );
  assert.equal(warns2.length, 1);
}

// t4: 并发竞态 dark -> light(慢) -> dark(快) 不得因去重早退被在途 light 覆盖
{
  const applied = [];
  const gates = [];
  const syncer = createNativeThemeSyncer({
    applyTheme: (theme) => new Promise((resolve) => {
      gates.push({ theme, resolve: () => { applied.push(theme); resolve(); } });
    }),
  });

  // 1) 初始同步 dark 完成
  const p1 = syncer.sync('dark');
  assert.equal(gates.length, 1);
  gates[0].resolve();
  await p1;
  assert.deepEqual(applied, ['dark']);
  assert.equal(syncer.getState().lastSynced, 'dark');

  // 2) 空闲态重复同步相同 dark → 跳过冗余调用
  await syncer.sync('dark');
  assert.equal(gates.length, 1, 't4: 空闲且目标未变应跳过重复 IPC');

  // 3) 切 light（在途未决）→ 立刻切回 dark：不得早退，light 完成后须串行补发 dark
  const p2 = syncer.sync('light');
  assert.equal(gates.length, 2, 't4: 发出 light');
  const p3 = syncer.sync('dark');
  assert.equal(gates.length, 2, 't4: 单飞串行，light 在途期间不并发抢跑');

  // 释放 light → 自动补发 dark
  gates[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(gates.length, 3, 't4: light 完成后必须立即补发最新目标 dark');
  assert.equal(gates[2].theme, 'dark');
  gates[2].resolve();
  await Promise.all([p2, p3]);
  assert.deepEqual(applied, ['dark', 'light', 'dark'], 't4: OS 侧按严格顺序最终落盘 dark');
  assert.equal(syncer.getState().lastSynced, 'dark');
}

// t5: dark -> auto(null) 二次同步 + 连续快切合并中间态 + 失败不污染 lastSynced
{
  const applied = [];
  const errors = [];
  let failOnce = true;
  const gates = [];
  const syncer = createNativeThemeSyncer({
    applyTheme: (theme) => new Promise((resolve, reject) => {
      gates.push({
        theme,
        finish: () => {
          if (failOnce && theme === null) {
            failOnce = false;
            reject(new Error('ipc-transient'));
            return;
          }
          applied.push(theme);
          resolve();
        },
      });
    }),
    onError: (err) => errors.push(err.message),
  });

  const p1 = syncer.sync('dark');
  gates[0].finish();
  await p1;
  assert.equal(syncer.getState().lastSynced, 'dark');

  // 切回 auto(null) 首次偶发失败 → 记告警且 lastSynced 仍为 dark，允许下次重试 null
  const pFail = syncer.sync(null);
  gates[1].finish();
  await pFail;
  assert.deepEqual(errors, ['ipc-transient'], 't5: 失败应记告警不吞错');
  assert.equal(syncer.getState().lastSynced, 'dark', 't5: 失败不得污染 lastSynced');

  // 重试切 auto(null) 成功
  const pRetry = syncer.sync(null);
  gates[2].finish();
  await pRetry;
  assert.equal(syncer.getState().lastSynced, null, 't5: 重试后成功同步 null（跟随系统）');

  // 快切合并：dark 在途期间连点 light -> null -> light，仅补发最终值 light
  const pBurst = syncer.sync('dark');
  syncer.sync('light');
  syncer.sync(null);
  syncer.sync('light');
  gates[3].finish();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(gates.length, 5, 't5: 中间态应合并，仅补发最终值');
  assert.equal(gates[4].theme, 'light');
  gates[4].finish();
  await pBurst;
  assert.deepEqual(applied, ['dark', null, 'dark', 'light']);
  assert.equal(syncer.getState().lastSynced, 'light');
}

console.log('check-r324-native-theme: all passed');
