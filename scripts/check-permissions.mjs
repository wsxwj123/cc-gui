// 权限批核心纯逻辑回归测试 —— "始终允许写规则"与"越界目录授权"的 updatedPermissions 构造。
// 跑法:npm run test:permissions
import assert from 'node:assert/strict';
import { buildAlwaysAllowUpdates, buildDirAuthUpdates } from '../server/utils/permission-rules.js';

// ── buildAlwaysAllowUpdates ──────────────────────────────────────
// SDK 给了 suggestions → 整组采用(规则粒度由 CLI 决定),但 addRules 的 destination
// 统一改写 userSettings(实测 CLI 默认给 localSettings 落项目 settings.local.json,
// 与 GUI"写入 ~/.claude/settings.json"承诺不符,设置→权限页读全局也看不到);
// addDirectories 固定 session(实测建议附带 addDirectories(cwd, session)=
// 会话级目录授权,改成 userSettings 会把项目目录永久写进全局=越权)。
// r225 T6 改白名单:setMode 等其余类型丢弃(setMode 会顺带切换档位,方案 D1)。
// 用例即 2026-07-12 真 CLI E2E 抓到的原始 suggestions 形态。
{
  const sug = [
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch a.txt' }], behavior: 'allow', destination: 'localSettings' },
    { type: 'addDirectories', directories: ['/tmp/scratch'], destination: 'session' },
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
  ];
  assert.deepEqual(
    buildAlwaysAllowUpdates('Bash', { command: 'touch a.txt' }, sug),
    [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch a.txt' }], behavior: 'allow', destination: 'userSettings' },
      { type: 'addDirectories', directories: ['/tmp/scratch'], destination: 'session' },
    ],
    'addRules rewritten to userSettings; addDirectories kept (session); setMode dropped',
  );
}
// r225 T6:建议只有 setMode(逐步确认档写文件卡的实测形态)→ 丢掉 setMode、回落构造规则;addDirectories 一律 session,
// 根目录与家目录本身不授权;behavior 不是 allow 的 addRules、replaceRules 等丢弃。
assert.deepEqual(
  buildAlwaysAllowUpdates('Write', { file_path: '/w/a.txt' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]),
  [{ type: 'addRules', rules: [{ toolName: 'Write' }], behavior: 'allow', destination: 'userSettings' }],
  'setMode-only suggestion falls back to a constructed rule',
);
assert.deepEqual(
  buildAlwaysAllowUpdates('Write', { file_path: '/out/a.txt' }, [
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    { type: 'addDirectories', directories: ['/out', '/', '/home/u'], destination: 'userSettings' },
    { type: 'addRules', rules: [{ toolName: 'Write' }], behavior: 'deny', destination: 'localSettings' },
    { type: 'replaceRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'userSettings' },
  ], { home: '/home/u' }),
  [
    { type: 'addRules', rules: [{ toolName: 'Write' }], behavior: 'allow', destination: 'userSettings' },
    { type: 'addDirectories', directories: ['/out'], destination: 'session' },
  ],
  'whitelist: only allow-addRules and addDirectories(session, no root/home)',
);
assert.deepEqual(
  buildAlwaysAllowUpdates('Bash', { command: 'ls' }, [{ type: 'addDirectories', directories: ['/'], destination: 'session' }], { home: '/home/u' }),
  [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'userSettings' }],
  'root-only addDirectories dropped entirely',
);
// 无建议 + Bash → 精确命令规则,写 userSettings
assert.deepEqual(
  buildAlwaysAllowUpdates('Bash', { command: '  git log --oneline  ' }, undefined),
  [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git log --oneline' }], behavior: 'allow', destination: 'userSettings' }],
  'bash fallback = exact trimmed command rule',
);
// 无建议 + Bash 空命令 → 裸工具名(不生成空 specifier)
assert.deepEqual(
  buildAlwaysAllowUpdates('Bash', {}, [])[0].rules,
  [{ toolName: 'Bash' }],
  'empty command falls back to bare tool rule',
);
// 无建议 + WebFetch → domain 规则
assert.deepEqual(
  buildAlwaysAllowUpdates('WebFetch', { url: 'https://api.example.com/v1/x?y=1' }, null)[0].rules,
  [{ toolName: 'WebFetch', ruleContent: 'domain:api.example.com' }],
  'webfetch fallback = domain rule',
);
// WebFetch 坏 URL → 裸工具名,不抛
assert.deepEqual(
  buildAlwaysAllowUpdates('WebFetch', { url: 'not a url' }, null)[0].rules,
  [{ toolName: 'WebFetch' }],
  'bad url degrades to bare tool rule',
);
// 其余工具 → 裸工具名(与旧"永远允许 <tool>"白名单语义一致)
{
  const u = buildAlwaysAllowUpdates('Edit', { file_path: '/x/y.js' }, undefined);
  assert.deepEqual(u, [{ type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'userSettings' }], 'generic tool = bare rule');
}

// ── buildDirAuthUpdates ──────────────────────────────────────────
// 文件路径(isDir=false)→ 取父目录;默认 session 级
assert.deepEqual(
  buildDirAuthUpdates('/Users/a/docs/notes.txt', { isDir: false }),
  [{ type: 'addDirectories', directories: ['/Users/a/docs'], destination: 'session' }],
  'file path → parent dir, session destination',
);
// 目录路径(isDir=true)→ 目录本身;permanent → userSettings
assert.deepEqual(
  buildDirAuthUpdates('/Users/a/docs', { isDir: true, permanent: true }),
  [{ type: 'addDirectories', directories: ['/Users/a/docs'], destination: 'userSettings' }],
  'dir path permanent → userSettings',
);
// isDir 未知(stat 失败,如路径不存在):带扩展名按文件、无扩展名按目录
assert.deepEqual(buildDirAuthUpdates('/a/b/new-file.md', {})[0].directories, ['/a/b'], 'unknown+ext → dirname');
assert.deepEqual(buildDirAuthUpdates('/a/b/subdir', {})[0].directories, ['/a/b/subdir'], 'unknown+no-ext → itself');
// 空路径 → 空更新(调用方不附带 updatedPermissions)
assert.deepEqual(buildDirAuthUpdates('', {}), [], 'empty path → no updates');
assert.deepEqual(buildDirAuthUpdates(null, {}), [], 'null path → no updates');

console.log('check-permissions: all assertions passed');
