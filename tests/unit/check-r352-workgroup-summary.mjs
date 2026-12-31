#!/usr/bin/env node
// r352 M1 & M2 纯函数单测：
//   1. summarizeWorkGroup(items)：动作化摘要、+X -Y 行统计、纯思考 40 码点预览、空/非法输入防抛
//   2. estimateThinkingCjkWeightedLen：CJK 双宽加权行估算
//   3. liveWorkExpanded 按 sessionId 分桶、草稿晋升迁桶、200 项 LRU 持久化迁移、防跨会话串台
//   4. isBlankUrl & deriveBrowserStageState() 全 6 层优先级分支（含 edge://newtab* 与 returnToStartGuide 语义）
// Run: node tests/unit/check-r352-workgroup-summary.mjs
import assert from 'node:assert/strict';
import {
  summarizeWorkGroup,
  estimateThinkingCjkWeightedLen,
  setLiveWorkGroupExpanded,
  getLiveWorkGroupExpanded,
  promoteLiveWorkGroupBucket,
  clearLiveWorkGroupBucket,
  settleLiveWorkGroupBucket,
  linkWorkGroupTurnAliases,
  getWorkGroupExpanded,
  setWorkGroupExpanded,
} from '../../client/src/utils/streamStatus.js';
import {
  isBlankUrl,
  deriveBrowserStageState,
} from '../../client/src/utils/webPreviewSessionState.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${e.stack || e.message}`);
  }
}

// ── 1. summarizeWorkGroup ─────────────────────────────────────────────────
check('1. summarizeWorkGroup：空值与非法输入安全回退，零抛错', () => {
  const empty1 = summarizeWorkGroup(null);
  assert.equal(empty1.text, '工作过程');
  assert.equal(empty1.additions, 0);
  assert.equal(empty1.deletions, 0);
  assert.equal(empty1.isPureThinking, false);

  const empty2 = summarizeWorkGroup([]);
  assert.equal(empty2.text, '工作过程');

  const junk = summarizeWorkGroup([null, undefined, { type: 'unknown' }]);
  assert.equal(junk.text, '工作过程');
});

check('2. summarizeWorkGroup：单块纯思考按首句预览并标记 isPureThinking=true', () => {
  const short = summarizeWorkGroup([{ type: 'thinking', content: '先排查入口路由\n再确认权限校验' }]);
  assert.equal(short.isPureThinking, true);
  assert.equal(short.thinkingCount, 1);
  assert.equal(short.toolCount, 0);
  assert.ok(short.text.startsWith('思考 · '));
  assert.ok(short.text.includes('先排查入口路由'));

  const longLine = '这是一个超过四十个汉字码点的长思考段落用于验证前端摘要不会直接撑爆整行并正确追加省略号后缀';
  const long = summarizeWorkGroup([{ type: 'thinking', content: longLine }]);
  assert.equal(long.isPureThinking, true);
  assert.ok(long.text.startsWith('思考 · '));
  assert.ok(long.text.endsWith('…'));

  // 非字符串 thinking content 防白屏不抛错
  const obj = summarizeWorkGroup([{ type: 'thinking', content: { step: 1 } }]);
  assert.equal(obj.isPureThinking, true);
  assert.equal(typeof obj.text, 'string');
});

check('3. summarizeWorkGroup：多块混合（思考 + Read + Edit + Bash + Grep）输出动作化摘要与 +X -Y', () => {
  const items = [
    { type: 'thinking', content: '分析代码结构' },
    { type: 'tool_use', toolCall: { name: 'Read', input: { file_path: '/repo/src/a.js' } } },
    { type: 'tool_use', toolCall: { name: 'Read', input: { file_path: '/repo/src/b.js' } } },
    { type: 'tool_use', toolCall: { name: 'Grep', input: { pattern: 'foo' } } },
    {
      type: 'tool_use',
      toolCall: {
        name: 'Edit',
        input: {
          file_path: '/repo/src/a.js',
          old_string: 'const a = 1;\nconst b = 2;',
          new_string: 'const a = 10;\nconst b = 20;\nconst c = 30;',
        },
      },
    },
    { type: 'tool_use', toolCall: { name: 'Bash', input: { command: 'npm test' } } },
  ];
  const res = summarizeWorkGroup(items);
  assert.equal(res.isPureThinking, false);
  assert.equal(res.hasEdits, true);
  assert.equal(res.editCount, 1);
  assert.equal(res.additions, 3);
  assert.equal(res.deletions, 2);
  assert.ok(res.text.includes('编辑 a.js'), `应含编辑文件名，实际: ${res.text}`);
  assert.ok(res.text.includes('读取 2 个文件'), `应含读取数，实际: ${res.text}`);
  assert.ok(res.text.includes('搜索 1 次'), `应含搜索数，实际: ${res.text}`);
  assert.ok(res.text.includes('运行 1 条命令'), `应含命令数，实际: ${res.text}`);
});

check('4. summarizeWorkGroup：Write 与 MultiEdit 行数聚合及联网动作归类', () => {
  const items = [
    { type: 'tool_use', toolCall: { name: 'Write', input: { file_path: '/repo/new.txt', content: 'line1\nline2\nline3\n' } } },
    {
      type: 'tool_use',
      toolCall: {
        name: 'MultiEdit',
        input: {
          file_path: '/repo/mod.js',
          edits: [
            { old_string: 'x', new_string: 'y\nz' },
            { old_string: 'a\nb', new_string: 'c' },
          ],
        },
      },
    },
    { type: 'tool_use', toolCall: { name: 'WebSearch', input: { query: 'test' } } },
  ];
  const res = summarizeWorkGroup(items);
  assert.equal(res.hasEdits, true);
  assert.equal(res.editCount, 2);
  assert.ok(res.additions >= 6, `应聚合 Write + MultiEdit 新增行，实际: ${res.additions}`);
  assert.ok(res.deletions >= 3, `应聚合 MultiEdit 删除行，实际: ${res.deletions}`);
  assert.ok(res.text.includes('检索网页 1 次'), `应含网页检索计数，实际: ${res.text}`);
});

// ── 2. estimateThinkingCjkWeightedLen ─────────────────────────────────────
check('5. estimateThinkingCjkWeightedLen：CJK 汉字按 2 宽、ASCII 按 1 宽并统计行数', () => {
  const ascii = estimateThinkingCjkWeightedLen('a'.repeat(10));
  const cjk = estimateThinkingCjkWeightedLen('汉'.repeat(10));
  assert.deepEqual(ascii, { weightedLen: 10, lines: 1 });
  assert.deepEqual(cjk, { weightedLen: 20, lines: 1 });
  const multiLine = estimateThinkingCjkWeightedLen('a\n'.repeat(13));
  assert.equal(multiLine.lines, 14);
  assert.deepEqual(estimateThinkingCjkWeightedLen(''), { weightedLen: 0, lines: 0 });
});

// ── 3. liveWorkExpanded 分桶 + 草稿晋升 + 200 项 LRU 持久化迁移 ─────────────
check('6. liveWorkExpanded：分会话隔离、草稿晋升迁桶、完成结算折叠清桶清回合键、同回合别名共用状态与 200 LRU', () => {
  clearLiveWorkGroupBucket('draft-1');
  clearLiveWorkGroupBucket('sess-A');
  clearLiveWorkGroupBucket('sess-B');

  // 流式阶段按 sessionId 隔离
  setLiveWorkGroupExpanded('draft-1', 'seg-0', true);
  setLiveWorkGroupExpanded('sess-B', 'seg-0', false);
  assert.equal(getLiveWorkGroupExpanded('draft-1', 'seg-0'), true);
  assert.equal(getLiveWorkGroupExpanded('sess-B', 'seg-0'), false);
  assert.equal(getLiveWorkGroupExpanded('sess-A', 'seg-0'), undefined);

  // system/init 晋升：draft-1 -> sess-A
  promoteLiveWorkGroupBucket('draft-1', 'sess-A');
  assert.equal(getLiveWorkGroupExpanded('draft-1', 'seg-0'), undefined);
  assert.equal(getLiveWorkGroupExpanded('sess-A', 'seg-0'), true);

  // r386:回合收尾结算为折叠——流式桶丢弃、不再把 true 拷贝进回合表；本轮 uuid 已有的回合键也清掉
  setWorkGroupExpanded('turn-100', 'seg-1', true);
  settleLiveWorkGroupBucket('sess-A', ['turn-100']);
  assert.equal(getLiveWorkGroupExpanded('sess-A', 'seg-0'), undefined);
  assert.equal(getWorkGroupExpanded('turn-100', 'seg-0'), undefined, '完成结算后不得继承流式期的展开态');
  assert.equal(getWorkGroupExpanded('turn-100', 'seg-1'), undefined, '完成结算应清掉本轮 uuid 已有的回合键');

  // r386:同回合定稿本地副本与历史真实 uuid 互为别名、共用展开态；结算时一并清掉
  linkWorkGroupTurnAliases(['local-1', 'real-1']);
  setWorkGroupExpanded('local-1', 'seg-2', true);
  assert.equal(getWorkGroupExpanded('real-1', 'seg-2'), true, '别名之间应共享手动展开态');
  setWorkGroupExpanded('real-1', 'seg-2', false);
  assert.equal(getWorkGroupExpanded('local-1', 'seg-2'), false, '经任一别名写入的新值应对同组可见');
  settleLiveWorkGroupBucket(null, ['local-1']);
  assert.equal(getWorkGroupExpanded('real-1', 'seg-2'), undefined, '结算清掉别名的回合键');

  // 200 项 LRU 上限驱逐最旧键
  setWorkGroupExpanded('turn-100', 'seg-0', true);
  for (let i = 0; i < 210; i += 1) {
    setWorkGroupExpanded(`turn-lru-${i}`, 'seg-0', true);
  }
  assert.equal(getWorkGroupExpanded('turn-100', 'seg-0'), undefined, '超 200 项后最旧键应被 LRU 驱逐');
  assert.equal(getWorkGroupExpanded('turn-lru-209', 'seg-0'), true, '最新键应保留在 LRU 中');
});

// ── 4. isBlankUrl & deriveBrowserStageState ───────────────────────────────
check('7. isBlankUrl：识别空串、about:blank、chrome://newtab*、edge://newtab*，放行正常 URL', () => {
  for (const blank of ['', '   ', null, undefined, 'about:blank', 'ABOUT:BLANK', 'about:blank#foo', 'chrome://newtab', 'chrome://newtab/', 'edge://newtab', 'edge://newtab/?from=1']) {
    assert.equal(isBlankUrl(blank), true, `应判为空白页: ${String(blank)}`);
  }
  for (const real of ['http://localhost:5173', 'https://example.com', 'http://127.0.0.1:3000/app']) {
    assert.equal(isBlankUrl(real), false, `不应判为空白页: ${real}`);
  }
});

check('8. deriveBrowserStageState：6 层优先级严密排布且永不落入无文案纯空白', () => {
  const base = {
    activeEngine: 'idle',
    isManagedRunning: false,
    instMode: null,
    busyAction: '',
    launchError: '',
    crashed: false,
    isNavigating: false,
    navError: '',
    currentTabUrl: '',
    forceStartGuide: false,
  };

  // 优先级 1: local-direct
  assert.deepEqual(deriveBrowserStageState({ ...base, activeEngine: 'local-direct', busyAction: 'launch' }), {
    stage: 'local-direct', mountManagedCanvas: false, overlay: null,
  });

  // 优先级 2: starting (busyAction === 'launch')
  assert.deepEqual(deriveBrowserStageState({ ...base, busyAction: 'launch', launchError: 'old' }), {
    stage: 'starting', mountManagedCanvas: false, overlay: null,
  });

  // 优先级 3: launch-error / crashed
  assert.deepEqual(deriveBrowserStageState({ ...base, launchError: 'Chromium 未安装' }), {
    stage: 'launch-error', mountManagedCanvas: false, overlay: null,
  });
  assert.deepEqual(deriveBrowserStageState({ ...base, crashed: true }), {
    stage: 'launch-error', mountManagedCanvas: false, overlay: null,
  });

  // 优先级 4: managed-window
  assert.deepEqual(deriveBrowserStageState({ ...base, isManagedRunning: true, instMode: 'window' }), {
    stage: 'managed-window', mountManagedCanvas: false, overlay: null,
  });

  // 优先级 5a: managed-canvas — forceStartGuide 优先于 navigating/navError/URL
  assert.deepEqual(deriveBrowserStageState({
    ...base, isManagedRunning: true, forceStartGuide: true, isNavigating: true, navError: 'timeout', currentTabUrl: 'http://localhost:3000',
  }), {
    stage: 'managed-canvas', mountManagedCanvas: true, overlay: 'start-guide',
  });

  // 优先级 5b: navigating
  assert.deepEqual(deriveBrowserStageState({
    ...base, isManagedRunning: true, isNavigating: true, currentTabUrl: 'http://localhost:3000',
  }), {
    stage: 'managed-canvas', mountManagedCanvas: true, overlay: 'navigating',
  });

  // 优先级 5c: nav-error
  assert.deepEqual(deriveBrowserStageState({
    ...base, isManagedRunning: true, navError: 'ERR_CONNECTION_REFUSED', currentTabUrl: 'http://localhost:9999',
  }), {
    stage: 'managed-canvas', mountManagedCanvas: true, overlay: 'nav-error',
  });

  // 优先级 5d: about:blank / edge://newtab / 空 URL 均显示 start-guide 覆层
  assert.deepEqual(deriveBrowserStageState({
    ...base, isManagedRunning: true, currentTabUrl: 'about:blank',
  }), {
    stage: 'managed-canvas', mountManagedCanvas: true, overlay: 'start-guide',
  });
  assert.deepEqual(deriveBrowserStageState({
    ...base, isManagedRunning: true, currentTabUrl: 'edge://newtab/',
  }), {
    stage: 'managed-canvas', mountManagedCanvas: true, overlay: 'start-guide',
  });

  // 优先级 5e: 正常已加载页面 → 纯画布无覆层
  assert.deepEqual(deriveBrowserStageState({
    ...base, isManagedRunning: true, currentTabUrl: 'http://localhost:5173',
  }), {
    stage: 'managed-canvas', mountManagedCanvas: true, overlay: null,
  });

  // 优先级 6: 空闲兜底 → idle（展示非空白起始引导页）
  assert.deepEqual(deriveBrowserStageState(base), {
    stage: 'idle', mountManagedCanvas: false, overlay: null,
  });
});

console.log(`\ncheck-r352-workgroup-summary: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
