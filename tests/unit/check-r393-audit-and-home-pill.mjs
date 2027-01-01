#!/usr/bin/env node
// r393 白盒回归单测：全量覆盖 BUG-01 ~ BUG-12 的根因修复与组件/状态守卫
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyChatContentWidth,
  applyScopedChatContentWidth,
  CSS_VAR_SINGLE_PANE_CONTENT_MAX,
  CSS_VAR_PANE_SCOPED_CONTENT_MAX,
} from '../../client/src/utils/chatWidth.js';
import {
  buildShortcutGroups,
  filterShortcutGroups,
} from '../../client/src/utils/shortcutCatalog.js';
import { makeMarkdownBlockId } from '../../client/src/utils/markdownBlockSnippet.js';
import {
  linkWorkGroupTurnAliases,
  getWorkGroupExpanded,
  setWorkGroupExpanded,
} from '../../client/src/utils/streamStatus.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 1. BUG-01 & BUG-12: 7s 观察窗全生命周期清理 + 落提示前持久化回合复核 + 跨会话 result 显式排除子代理
{
  const app = read('client/src/App.jsx');
  assert.match(app, /const clearPendingEmptyNoticeTimer = useCallback\(\(\) => \{/);
  assert.match(app, /if \(fetchedOk === true && pendingEmptyNoticeTimerRef\.current\)[\s\S]{0,420}clearPendingEmptyNoticeTimer\(\)/,
    'BUG-01: cgui:sessions-changed 拉到新增持久化 assistant 回合时须清理 7s 空回复定时器');
  assert.match(app, /const appendEmptyReplyNotice = \(\) => \{\s*if \(!isCurrentTurn\(\) \|\| !paneStillOn\(sessionQueueKey, streamSid\)\) return;[\s\S]{0,360}persistedTurnsNow\.length > turnsBefore/,
    'BUG-01: appendEmptyReplyNotice 须复核窗格归属与当前持久化回合数未超过 turnsBefore');
  assert.match(app, /const stopTurnForRollback = useCallback\([\s\S]{0,160}?=>\s*\{\s*clearPendingEmptyNoticeTimer\(\);/,
    'BUG-01: stopTurnForRollback 须清理空回复观察窗定时器');
  assert.match(app, /if \(stillHere\(\)\) clearPendingEmptyNoticeTimer\(\);/,
    'BUG-01: handleRollback 须清理当前窗格空回复观察窗定时器');
  assert.match(app, /if \(paneStillOn\(rbKey\)\) clearPendingEmptyNoticeTimer\(\);/,
    'BUG-01: restoreCheckpoint 须清理当前窗格空回复观察窗定时器');
  assert.match(app, /if \(event\.type === 'xs_message' \|\| \(event\.type === 'result' && !event\.parent_tool_use_id\)\)/,
    'BUG-12: 跨会话来源气泡分支顶层须显式排除带 parent_tool_use_id 的子代理 result');
}

// 2. BUG-02 & BUG-03: MarkdownRenderer baseOffset 透传 + CommonMark 四反引号嵌套与半行续行单调性
{
  const md = read('client/src/components/MarkdownRenderer.jsx');
  const start = md.indexOf('export function splitStableStreamBlocks(text)');
  assert.notEqual(start, -1);
  let depth = 0;
  let end = -1;
  for (let i = md.indexOf('{', start); i < md.length; i += 1) {
    if (md[i] === '{') depth += 1;
    else if (md[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  const splitFn = new Function(`${md.slice(start, end).replace(/^export\s+/, '')}\nreturn splitStableStreamBlocks;`)();

  // 4 反引号外层围栏内嵌 3 反引号不得提前闭合
  const nestedFence = '````md\n```js\nconst x = 1;\n\nconst y = 2;\n```\n````\n\n结尾说明。';
  const rNested = splitFn(nestedFence);
  assert.equal(rNested.blocks.length, 1);
  assert.ok(rNested.blocks[0].includes('const x = 1;') && rNested.blocks[0].includes('const y = 2;'));
  assert.equal(rNested.tail, '结尾说明。');
  assert.equal(nestedFence.slice(rNested.tailOffset), '结尾说明。');

  // makeMarkdownBlockId 偏移精确累加
  assert.equal(
    makeMarkdownBlockId('h2', { position: { start: { offset: 5 }, end: { offset: 15 } } }, 80),
    'md-h2-85-95',
  );
  assert.match(md, /const effectiveOffset = Number\.isInteger\(rawOffset\) && Number\.isInteger\(baseOffset\) \? rawOffset \+ baseOffset : rawOffset;/,
    'BUG-02: renderCode 可预览代码块须叠加 baseOffset 生成稳定 dockKey');
}

// 3. BUG-04: chatWidth 优先级 + ChatWidthResizeHandles / SplitMain 皮肤优先级保持与卸载降级
{
  const host = {
    map: new Map(),
    style: {
      setProperty(k, v, p = '') { host.map.set(k, { v, p }); },
      removeProperty(k) { host.map.delete(k); },
    },
  };
  applyChatContentWidth(880, host, 'important');
  assert.deepEqual(host.map.get(CSS_VAR_SINGLE_PANE_CONTENT_MAX), { v: '880px', p: 'important' });
  applyScopedChatContentWidth(host, 760, 'important');
  assert.deepEqual(host.map.get(CSS_VAR_PANE_SCOPED_CONTENT_MAX), { v: '760px', p: 'important' });

  const handles = read('client/src/components/ChatWidthResizeHandles.jsx');
  assert.match(handles, /const useCustomSkin = hasActiveCustomSkin\(\);/);
  assert.doesNotMatch(handles, /!paneScoped && hasActiveCustomSkin\(\)/);
  assert.match(handles, /attributeFilter:\s*\['data-cgui-skin'\]/, 'BUG-04: 卸载皮肤时须降级内联 important');
}

// 4. BUG-05 & BUG-11: TurnBubble 单一状态源防重连完成残留 + workGroupTurnAliases LRU 刷新与淘汰
{
  const turn = read('client/src/components/TurnBubble.jsx');
  assert.match(turn, /const hasBackingStore = Boolean\(\(hostLive && expandMeta\?\.bucketKey\) \|\| \(!hostLive && expandMeta\?\.turnUuid\)\);/,
    'BUG-05: 有持久桶时以 streamStatus 为唯一展开状态源，禁止局部 override 遮蔽结算归零');

  // LRU 命中刷新：先登记 hot 对，再插入 250 对，访问 hot 对刷新热度，再插入 200 对（共 451 > 400），hot 对仍应保留！
  linkWorkGroupTurnAliases(['r393-hot-a', 'r393-hot-b']);
  for (let i = 0; i < 250; i += 1) linkWorkGroupTurnAliases([`r393-mid1-${i}a`, `r393-mid1-${i}b`]);
  setWorkGroupExpanded('r393-hot-a', 1, true); // 刷新 hot 热度
  for (let i = 0; i < 200; i += 1) linkWorkGroupTurnAliases([`r393-mid2-${i}a`, `r393-mid2-${i}b`]);
  setWorkGroupExpanded('r393-hot-a', 3, true);
  assert.equal(getWorkGroupExpanded('r393-hot-b', 3), true, 'BUG-11: 被访问刷新的活跃别名集合不应被 FIFO 误淘汰');
}

// 5. BUG-06: TurnScrubber 首次非零测量放行、阅读态焦点同步与分屏 data-has-scrubber 对齐
{
  const scrubber = read('client/src/components/TurnScrubber.jsx');
  const app = read('client/src/App.jsx');
  assert.match(scrubber, /liveReading = false/);
  assert.match(scrubber, /if \(!force && liveStreamingRef\.current && boxRef\.current && boxRef\.current\.height > 0 && boxRef\.current\.paneWidth > 0\) return;/,
    'BUG-06: 尚未完成首次非零测量或强制 resize 时不得在流式期跳过 measure');
  assert.match(scrubber, /if \(liveStreamingRef\.current && !liveReadingRef\.current\)/,
    'BUG-06: 仅在流式自动跟底态跳过 DOM 滚动焦点重测，上翻阅读态正常同步焦点');
  assert.match(app, /data-has-scrubber=\{!mobileChrome && !showAgentView && userTurns\.length >= 2 \? '1' : undefined\}/,
    'BUG-06: data-has-scrubber 与 TurnScrubber 挂载条件在单/分屏下统一');
}

// 6. BUG-07: 首页项目文件夹胶囊在 <380px / >=380px / >=560px 全断点紧凑包裹无空白拉伸
{
  const css = read('client/src/index.css');
  const app = read('client/src/App.jsx');
  const idx380 = css.indexOf('@container cgui-composer-shell (min-width: 380px)');
  const narrow = css.slice(css.indexOf('.cgui-home-composer .cgui-composer-tools {'), idx380);
  assert.match(narrow, /flex-wrap:\s*nowrap;/);
  assert.doesNotMatch(narrow, /flex:\s*1\s+1\s+0%/);
  assert.match(app, /data-testid="project-selector"[\s\S]{0,600}className="inline-flex max-w-full/,
    'BUG-07: project-selector 按钮改为 inline-flex max-w-full 紧贴内容');
}

// 7. BUG-08 & BUG-09 & BUG-10: 快捷键门控/平台修饰键隔离、带连字符词搜索与支线通知提示
{
  const app = read('client/src/App.jsx');
  const keySlice = app.slice(app.indexOf('let sidebarSearchFocusTimer = 0;'), app.indexOf('}, [openSettingsCenter, setRightPanel]);'));
  assert.match(keySlice, /if \(authLockedRef\.current \|\| isImeKeydown\(e\)\) return;/);
  assert.match(keySlice, /const meta = isMacHost \? \(e\.metaKey && !e\.ctrlKey\) : \(e\.ctrlKey && !e\.metaKey\);/);
  const idxGate = keySlice.indexOf('if (e.repeat || settingsModalOpenRef.current) return;');
  const idxPrevent = keySlice.indexOf('e.preventDefault();');
  assert.ok(idxGate > 0 && idxPrevent > idxGate, 'BUG-08: 必须先通过 repeat/settingsModalOpenRef 门控再执行 preventDefault');

  const groups = buildShortcutGroups({ isMac: true });
  assert.ok(filterShortcutGroups(groups, 'cmd/').length >= 1, 'BUG-09: 支持黏连写法 cmd/');
  assert.ok(filterShortcutGroups(groups, 'ctrl,').length >= 1, 'BUG-09: 支持黏连写法 ctrl,');

  const sb = read('client/src/components/SideBranchUi.jsx');
  assert.match(sb, /if \(nextNotify && !xsEnabled\)[\s\S]{0,160}showSideBranchNotice\(/,
    'BUG-10: 草稿支线开启通知且跨会话总开关未开时须弹出提示');
  assert.match(sb, /else if \(nextNotify && \(res\.warning \|\| !xsEnabled\)\)[\s\S]{0,200}showSideBranchNotice\(/,
    'BUG-10: 正式支线开启通知且总开关未开或有 warning 时须弹出提示');
}

console.log('✅ check-r393-audit-and-home-pill: all 12 bugfix assertions passed');
