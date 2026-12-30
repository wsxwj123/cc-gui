#!/usr/bin/env node
// r355-ui-split-and-preview-polish 白盒守卫单测：
// 覆盖 14 项修复与 R1 审查全部回归点（不替代 Playwright 黑盒验收）。
// Run: node tests/unit/check-r355-ui-fixes.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatLocalDateKey,
  getMatchedPoetryList,
  pickDailyPoetry,
  pullNextPoetry,
} from '../../client/src/data/homePoetry.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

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

check('R355-01: HomeState 移除外层 pb-10 且使用严格 0.5 垂直居中算式', () => {
  const app = read('client/src/App.jsx');
  const shellMatch = app.match(/data-testid="home-focus-shell"[\s\S]{0,220}className="([^"]+)"/);
  assert.ok(shellMatch, '未找到 home-focus-shell');
  assert.equal(/\bpb-10\b/.test(shellMatch[1]), false, 'home-focus-shell 不应再携带 pb-10');
  assert.match(app, /Math\.round\(Math\.max\(0,\s*shellH - baseH\)\s*\*\s*0\.5\)/, 'recompute 须按 0.5 严格居中');
});

check('R355-02: pickDailyPoetry 同自然日确定性一致、连续 4 天 >= 3 句、无 14s 自动轮播且恢复可见即校准自然日', () => {
  assert.equal(formatLocalDateKey(new Date(2026, 5, 15, 10, 0, 0)), '2026-06-15');
  const list = getMatchedPoetryList('summer', 'morning', 'clear');
  assert.ok(list.length >= 4, `候选诗句数量过少: ${list.length}`);
  const d1a = pickDailyPoetry(list, '2026-06-15');
  const d1b = pickDailyPoetry(list, '2026-06-15');
  assert.equal(d1a.text, d1b.text, '同一自然日必须返回同一诗句');

  const fourDays = ['2026-06-15', '2026-06-16', '2026-06-17', '2026-06-18']
    .map((k) => pickDailyPoetry(list, k)?.text);
  assert.ok(new Set(fourDays).size >= 3, `连续 4 天须至少覆盖 3 句不同诗句，实际: ${fourDays.join(' | ')}`);

  let queue = [];
  let last = d1a.text;
  const seen = [last];
  for (let i = 0; i < 10; i += 1) {
    const next = pullNextPoetry(queue, list, last);
    assert.ok(next.item && next.item.text !== last, `第 ${i + 1} 次换句不得连续重复`);
    queue = next.queue;
    last = next.item.text;
    seen.push(last);
  }
  assert.ok(new Set(seen).size >= 6, '连续点击 10 次须覆盖 >= 6 句不同诗句');

  const barSrc = read('client/src/components/HomePoetryBar.jsx');
  assert.equal(/ROTATE_MS|14_000/.test(barSrc), false, 'HomePoetryBar 不得残留 14s 自动轮播');
  assert.match(barSrc, /pickDailyPoetry/, 'HomePoetryBar 须使用 pickDailyPoetry');
  assert.match(barSrc, /syncDay\(\)/, 'hidden 恢复显示时须立即校准自然日');
  assert.match(barSrc, /visibilitychange/, '回到前台须监听 visibilitychange 立即校准自然日');
});

check('R355-03: 侧栏操作组实底覆盖全部主题/glass-classic/全量 5 套内置皮肤与第三方皮肤兜底且具渐隐遮罩', () => {
  const css = read('client/src/index.css');

  assert.match(css, /--cgui-sidebar-base-solid:\s*var\(--color-canvas-warm\);/, '须定义 --cgui-sidebar-base-solid 实底基准变量');
  assert.match(css, /--cgui-sidebar-active-solid:\s*var\(--cgui-sidebar-active\);/, '须定义 --cgui-sidebar-active-solid 选中实底变量');
  assert.match(css, /--cgui-sidebar-hover-solid:\s*color-mix\(in srgb,\s*var\(--color-ink\)\s*5\.5%,\s*var\(--cgui-sidebar-base-solid\)\);/, '命名主题悬停实底须基于 --cgui-sidebar-base-solid 混色');
  assert.equal(/--cgui-sidebar-hover-solid:[^;]*--cgui-rail-bg/.test(css), false, '不得用 --cgui-rail-bg 混出与侧栏底色不齐的色块补丁');
  assert.match(css, /:root\[data-cgui-theme="glass-classic"\]\s*\{[\s\S]*?--cgui-sidebar-base-solid:\s*#FFFFFF;[\s\S]*?--cgui-sidebar-hover-solid:\s*#F1F1F1;/, 'glass-classic 浅色须显式声明 #FFFFFF / #F1F1F1 实底消除色差');
  assert.match(css, /\.sidebar-item\.cgui-cds-soft:not\(\.active\):focus-within\s*\{[\s\S]*?background-color:\s*var\(--cgui-sidebar-hover\)/, '桌面 focus-within 非选中行须与 hover 同底色防菜单移出鼠标色差');
  assert.match(css, /\.sidebar-item\s+\[data-cgui="session-actions"\]\s*\{[\s\S]*?background-color:\s*var\(--cgui-session-act-bg\)/, '操作组须设置实底背景');
  assert.match(css, /\.sidebar-item\.active\s+\[data-cgui="session-actions"\]\s*\{\s*--cgui-session-act-bg:\s*var\(--cgui-sidebar-active-solid\);\s*\}/, '选中态操作组须统一对齐 --cgui-sidebar-active-solid');
  assert.match(css, /:root\[data-cgui-skin\]\s+\.sidebar-item\s+\[data-cgui="session-actions"\]\s*\{[\s\S]*?background-color:\s*var\(--color-canvas,\s*#1a1a1d\);[\s\S]*?background-image:\s*linear-gradient\(var\(--cgui-session-act-bg\),\s*var\(--cgui-session-act-bg\)\);/, '第三方皮肤须配双层不透明底防半透明 --color-canvas-warm 击穿 alpha');
  assert.equal(/:root\[data-cgui-theme\^="glass-classic"\]\s+\.sidebar-item\.active\s+\[data-cgui="session-actions"\]\s*[,{]/.test(css), false, '不得对 glass-classic 选中态做与 .cgui-cds-soft 冲突的独立覆写');
  assert.equal(/:root\[data-cgui-skin\]\s+\.sidebar-item\.active\s+\[data-cgui="session-actions"\]\s*[,{]/.test(css), false, '不得对自定义皮肤选中态做与 .cgui-cds-soft 冲突的独立覆写');
  assert.match(css, /\.sidebar-item\s+\[data-cgui="session-actions"\]::before\s*\{[\s\S]*?linear-gradient/, '操作组左侧须含渐隐遮罩');

  // 遍历全量 builtin-skins/*/skin.css：每套内置皮肤须声明 100% 不透明实色 --cgui-sidebar-base-solid 与 --cgui-sidebar-hover-solid（有暗色侧栏覆写时同步覆盖暗色）
  const skinsRoot = path.join(root, 'client', 'src', 'builtin-skins');
  const skinDirs = fs.readdirSync(skinsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  assert.ok(skinDirs.length >= 5, `内置皮肤数量应 >= 5，实得 ${skinDirs.length}`);
  for (const name of skinDirs) {
    const skinCss = read(`client/src/builtin-skins/${name}/skin.css`);
    const baseMatches = skinCss.match(/--cgui-sidebar-base-solid:\s*#[0-9a-fA-F]{6};/g) || [];
    const hoverMatches = skinCss.match(/--cgui-sidebar-hover-solid:\s*#[0-9a-fA-F]{6};/g) || [];
    const activeMatches = skinCss.match(/--cgui-sidebar-active-solid:\s*#[0-9a-fA-F]{6};/g) || [];
    assert.ok(baseMatches.length >= 1, `${name} 须定义 100% 实色 --cgui-sidebar-base-solid`);
    assert.ok(hoverMatches.length >= 1, `${name} 须定义 100% 实色 --cgui-sidebar-hover-solid`);
    assert.ok(activeMatches.length >= 1, `${name} 须定义 100% 实色 --cgui-sidebar-active-solid`);
    const hasDarkSidebarBlock = /:root\[data-theme="dark"\][^{]*\[data-cgui="sidebar"\]\s*\{/.test(skinCss);
    if (hasDarkSidebarBlock) {
      assert.ok(baseMatches.length >= 2, `${name} 存在暗色侧栏覆写，须同时提供浅/暗两态 --cgui-sidebar-base-solid`);
      assert.ok(hoverMatches.length >= 2, `${name} 存在暗色侧栏覆写，须同时提供浅/暗两态 --cgui-sidebar-hover-solid`);
    }
  }
});

check('R355-04: 可批注 Diff 行 .tc-dl.tc-dl-annotatable 使用 3 列网格（auto 18px 1fr）', () => {
  const css = read('client/src/index.css');
  assert.match(css, /\.tc-dl\.tc-dl-annotatable\s*\{\s*grid-template-columns:\s*auto\s+18px\s+1fr\s*;\s*\}/, '缺少 3 列网格定义');
});

check('R355-05: FileChangesPanel 剥除前导 ./、带目录未命中禁跨目录误展、且按界面倒序仅最顶一条触发滚动', () => {
  const src = read('client/src/components/FileChangesPanel.jsx');
  const fnBlock = src.slice(src.indexOf('const applyPendingFocus'), src.indexOf("window.addEventListener('cgui:changes-focus'"));
  assert.match(fnBlock, /replace\(\/\^\(\?:\\\.\\\/\)\+\/,\s*''\)/, 'norm 须剥除前导 ./');
  assert.match(fnBlock, /const hasDirHint = targetFp\.includes\('\/'\) \|\| targetRel\.includes\('\/'\);/, '须检测调用方是否携带目录路径');
  assert.match(fnBlock, /if\s*\(targetFp\)\s*\{\s*hits\s*=\s*fileItems\.filter\(/, '第 1 级须按绝对路径 targetFp 精确匹配');
  assert.match(fnBlock, /if\s*\(hits\.length === 0 && targetRel\)/, '第 2 级须按相对路径 targetRel 降级');
  assert.match(fnBlock, /if\s*\(targetFp\.includes\('\/'\)\)\s*return cf === targetRel;/, '根目录带绝对路径未命中时第 2 级严禁用 endsWith 跨入子目录');
  assert.match(fnBlock, /if\s*\(hits\.length === 0 && targetName && !hasDirHint\)/, '带目录目标前两级未命中时第 3 级严禁降级误匹配裸名或跨目录');
  assert.match(fnBlock, /groupByTurn\(hits\)\[0\]\?\.items\?\.\[0\]/, '跨多回合须按 groupByTurn 倒序选界面最顶一条滚动');
  assert.match(fnBlock, /scroll:\s*key === topScrollKey/, '同文件多条命中仅最顶一条触发 scrollIntoView');
  assert.match(src, /if\s*\(forceExpandScroll\)\s*\{\s*try\s*\{\s*itemRef\.current\?\.scrollIntoView/, 'ChangeItem 须按 forceExpandScroll 控制是否滚动');

  // 行为级核验：堵死两处跨目录降级误展反例 + 保留裸文件名兜底
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '').toLowerCase();
  const runMatch = (target, files) => {
    const targetFp = norm(target.filePath);
    const targetRel = norm(target.relPath);
    const targetName = String(target.fileName || '').trim().toLowerCase();
    const hasDirHint = targetFp.includes('/') || targetRel.includes('/');
    let hits = [];
    if (targetFp) hits = files.filter((f) => norm(f) === targetFp);
    if (hits.length === 0 && targetRel) {
      hits = files.filter((f) => {
        const cf = norm(f);
        if (targetRel.includes('/')) return cf === targetRel || cf.endsWith(`/${targetRel}`);
        if (targetFp.includes('/')) return cf === targetRel;
        return cf === targetRel || cf.endsWith(`/${targetRel}`);
      });
    }
    if (hits.length === 0 && targetName && !hasDirHint) {
      hits = files.filter((f) => {
        const cf = norm(f);
        return cf === targetName || cf.endsWith(`/${targetName}`);
      });
    }
    return hits;
  };
  assert.deepEqual(
    runMatch({ filePath: '/ws/a/index.js', relPath: 'a/index.js', fileName: 'index.js' }, ['/ws/b/index.js']),
    [],
    '带目录目标 a/index.js 在列表仅含 b/index.js 时绝不得跨目录误展',
  );
  assert.deepEqual(
    runMatch({ filePath: '/ws/app.js', relPath: 'app.js', fileName: 'app.js' }, ['/ws/sub/app.js']),
    [],
    '反例 1：根目录目标 /ws/app.js 在列表仅含 /ws/sub/app.js 时绝不得跨入子目录误展',
  );
  assert.deepEqual(
    runMatch({ filePath: '/ws/a/app.js', relPath: 'a/app.js', fileName: 'app.js' }, ['app.js']),
    [],
    '反例 2：子目录目标 /ws/a/app.js 在列表仅含根目录裸名 app.js 时绝不得误展',
  );
  assert.deepEqual(
    runMatch({ filePath: '', relPath: '', fileName: 'index.js' }, ['/ws/b/index.js']),
    ['/ws/b/index.js'],
    '仅传裸文件名 index.js 时仍可按尾名兜底匹配',
  );
});

check('R355-06: ArtifactPreview 页内锚点垫片单行注入、trim href、取消前 rAF、遵守减动效、优先 <a name> 且绝不放宽沙箱/CSP', () => {
  const src = read('client/src/components/ArtifactPreview.jsx');
  const m = src.match(/const ANCHOR_NAV_SHIM = `([^`]+)`;/);
  assert.ok(m, '缺少 ANCHOR_NAV_SHIM');
  assert.equal(m[1].includes('\n'), false, 'ANCHOR_NAV_SHIM 必须为单行，不得引入换行偏移');
  assert.match(m[1], /var topRaf=0;[\s\S]*cancelAnimationFrame\(topRaf\)/, 'smoothTop 连点须取消前一个 rAF 动画');
  assert.match(m[1], /\(a\.getAttribute\('href'\)\|\|''\)\.trim\(\)/, '须兼容前导空白 href');
  assert.match(m[1], /prefers-reduced-motion:\s*reduce/, '须尊重 prefers-reduced-motion');
  assert.match(m[1], /behavior:isReduced\(\)\?'auto':'smooth'/, '减动效模式下 scrollIntoView 须使用 auto');
  assert.match(m[1], /getElementById\(id\)\|\|\(id!==raw\?document\.getElementById\(raw\):null\)/, 'decoded 未命中时须回退 getElementById(raw)');
  assert.match(m[1], /findByName[\s\S]*getElementsByName[\s\S]*tagName[\s\S]*===\s*'A'/, 'getElementsByName 回退须优先匹配 tagName === A');
  assert.equal(/querySelector/.test(m[1]), false, '禁止拼 querySelector');
  assert.match(src, /STORAGE_SHIM \+ ERROR_COLLECTOR \+ ANCHOR_NAV_SHIM \+ code/, 'withShim 与 withStrictDrawerShim 须注入 ANCHOR_NAV_SHIM');
  assert.match(src, /STORAGE_SHIM \+ ERROR_COLLECTOR \+ ANCHOR_NAV_SHIM \+ pickerScript/, 'HTML picker 路径也须注入 ANCHOR_NAV_SHIM');
  const flags = src.match(/const (?:SANDBOX_FLAGS|DRAWER_STRICT_SANDBOX_FLAGS)\s*=\s*'([^']+)'/g) || [];
  assert.ok(flags.length === 2, '须保留两套沙箱标志常量');
  for (const line of flags) {
    assert.equal(/allow-same-origin/i.test(line), false, `沙箱严禁包含 allow-same-origin: ${line}`);
  }
});

check('R355-07: ShowChatAvatarToggle 左侧补齐 14px 前置 User 图标', () => {
  const app = read('client/src/App.jsx');
  const block = app.slice(app.indexOf('function ShowChatAvatarToggle()'), app.indexOf('function ChatModeToggle()'));
  assert.match(block, /<User\s+size=\{14\}/, 'ShowChatAvatarToggle 须在左侧渲染 <User size={14} />');
});

check('R355-08: HomeState 与 ChatInput 统一 Fail-Closed/readonly 门禁，ChatInlineMedia 异步后重读焦点且失败提示', () => {
  const chatInput = read('client/src/components/ChatInput.jsx');
  const app = read('client/src/App.jsx');
  const inlineMedia = read('client/src/components/ChatInlineMedia.jsx');

  assert.match(chatInput, /if \(!t && !fillAttach && !fillChips && !fillUploadFiles\) return;/, 'ChatInput onFill 早退须放行 uploadFiles');
  assert.match(chatInput, /if \(fillUploadFiles && !targetKey\)/, 'ChatInput onFill 须强制 uploadFiles 携带 targetKey 防广播');
  assert.match(chatInput, /if \(Number\.isInteger\(detail\.targetTabIndex\)\)\s*\{\s*if \(detail\.targetTabIndex !== tabIndex\) return;/, 'ChatInput onFill 须按 targetTabIndex 静默跳过非目标同 permKey 窗格');
  assert.match(chatInput, /const activeIdx = useStore\.getState\(\)\.activeTabIndex \?\? 0;\s*if \(activeIdx !== tabIndex\) return;/, 'ChatInput onFill 未传 targetTabIndex 时须按 activeTabIndex 静默隔离非聚焦窗格');
  assert.match(chatInput, /if \(claimMode && fillChips && \(detail\.requireEditable \|\| \(!t && !fillAttach && !fillUploadFiles\)\)\)\s*\{\s*detail\.onHandled\?\.\(\{\s*ok:\s*false,\s*reason:\s*'claim-mode'\s*\}\);/, 'ChatInput claimMode 下拒绝写入芯片并回执 claim-mode');
  assert.match(chatInput, /\}, \[permKey, sessionId, tabIndex, claimMode, coveredBySubagent, disabled, rcLocked\]\);/, 'ChatInput onFill useEffect 须依赖 tabIndex 与 claimMode');
  assert.match(chatInput, /const writeBlocked = !stNow\.remoteAuth\?\.resolved \|\| stNow\.remoteAccessProfile === 'readonly-approve';/, 'ChatInput 须统一 Fail-Closed/readonly-approve 门禁口径');
  assert.match(chatInput, /if \(\(detail\.requireEditable \|\| fillUploadFiles\) && \(coveredBySubagent \|\| disabled \|\| rcLocked \|\| writeBlocked\)\)/, 'ChatInput onFill 须拦截 locked/只读/未落定态');

  const homeFillStart = app.indexOf('if (Number.isInteger(tabIndex)) {');
  assert.ok(homeFillStart > 0, 'HomeState onFill 入口须优先按 targetTabIndex 校验并回退 activeTabIndex === tabIndex');
  const homeFill = app.slice(homeFillStart, app.indexOf('}, [tabIndex]);', homeFillStart) + 15);
  assert.match(homeFill, /if \(Number\.isInteger\(detail\.targetTabIndex\)\)\s*\{\s*if \(detail\.targetTabIndex !== tabIndex\) return;/, 'HomeState onFill 须优先按 detail.targetTabIndex 隔离');
  assert.match(homeFill, /const writeBlocked = !stNow\.remoteAuth\?\.resolved \|\| stNow\.remoteAccessProfile === 'readonly-approve';/, 'HomeState 须与 ChatInput 使用一致的 Fail-Closed/readonly-approve 门禁口径');
  assert.equal(/isLocal !== true/.test(homeFill), false, 'HomeState onFill 不得误杀公网可写档（lan-parity/standard）');
  assert.match(homeFill, /reason:\s*stNow\.remoteAccessProfile === 'readonly-approve' \? 'readonly' : 'auth-unresolved'/, 'HomeState onFill 须回执 readonly / auth-unresolved');
  assert.match(homeFill, /uploadHomeAttachment\(f\)/, 'HomeState onFill 须调用 uploadHomeAttachment');
  assert.match(homeFill, /\}, \[tabIndex\]\);/, 'HomeState onFill useEffect 须依赖 [tabIndex]');

  const quoteBlock = inlineMedia.slice(inlineMedia.indexOf('async function quoteMediaToActiveComposer'), inlineMedia.indexOf('function OutOfWorkspaceMediaCard'));
  assert.match(quoteBlock, /requireEditable:\s*true/, 'quoteMediaToActiveComposer 须附带 requireEditable: true');
  assert.match(quoteBlock, /detail\.targetTabIndex = targetTabIndex/, 'quoteMediaToActiveComposer 须在 detail 中附带 targetTabIndex 隔离同 permKey 双窗格');
  assert.match(quoteBlock, /onHandled:\s*\(res\)/, 'quoteMediaToActiveComposer 须经 onHandled 回执判断结果');
  assert.match(quoteBlock, /当前输入框已锁定或不可编辑，无法引用/, '引用失败须给出告警提示');
  assert.match(quoteBlock, /当前图片暂不支持直接引用到输入框/, '转 File 失败时须提示不静默');
  assert.match(quoteBlock, /const latestTargetKey = focusedComposerKey\(latestState\);[\s\S]*?const latestTabIndex = readActiveTabIndex\(latestState\);/, 'fetch 完成后须重读最新 focusedComposerKey 与 activeTabIndex 防切窗漂移');
  const pathBranch = quoteBlock.slice(quoteBlock.indexOf('if (path)'), quoteBlock.indexOf('if (!src)'));
  assert.equal(/if \(!targetKey\) return;/.test(pathBranch), false, 'path 分支空 targetKey 须统一交由 dispatchQuoteFill 弹出告警');
});

check('R355-09/10/11: 分屏均分、同会话刷新保专开标记、分屏打开跳过子代理格、缩屏防越界', () => {
  const store = read('client/src/stores/sessionStore.js');
  const sidebar = read('client/src/components/UnifiedSidebar.jsx');
  const app = read('client/src/App.jsx');

  assert.match(store, /setPaneWeightsDim\(next,\s*eq\)/, 'setPaneCount equalWeights 须同步写入 setPaneWeightsDim');
  assert.match(store, /writePaneWeightsForCount\(next,\s*eq\)/, 'setPaneCount equalWeights 须同步写入 writePaneWeightsForCount');
  assert.match(store, /const sessionChanged = !session \|\| \(prev\?\.sessionId \|\| null\) !== \(session\?\.sessionId \|\| null\);/, 'setPaneSession 仅在会话真正变化或清空时清除专开标记');
  assert.match(store, /visible\.findIndex\(\(p,\s*idx\)[\s\S]{0,180}viewingAgentByTab\?\.\[idx\][\s\S]{0,120}subagentSplitPaneIds/, 'openSessionInSplit 查找 existingIdx 须跳过子代理窗格');
  const fillCompBlock = store.slice(store.indexOf('fillSessionComposer:'), store.indexOf('const dispatchOnce =', store.indexOf('fillSessionComposer:')));
  assert.match(fillCompBlock, /subagentSplitPaneIds\?\.\[pid\]/, 'fillSessionComposer 查找 existingIdx 须跳过专开子代理分屏');

  assert.match(sidebar, /st\.setViewingAgent\(activeTabIndex,\s*null\)/, '侧栏 handleSelect 分屏选中母会话须清除子代理视图');
  assert.match(sidebar, /panes\.slice\(0,\s*paneCount\)\.findIndex\(\(p,\s*idx\)[\s\S]{0,180}viewingAgentByTab\?\.\[idx\][\s\S]{0,120}subagentSplitPaneIds/, 'UnifiedSidebar handleOpenSplit 查找 existingIdx 须跳过子代理窗格');
  assert.match(sidebar, /setPaneCount\(paneCount \+ 1,\s*\{\s*equalWeights:\s*true\s*\}\)/, 'UnifiedSidebar handleOpenSplit 须传 equalWeights: true');

  const guardBlock = app.slice(app.indexOf('async function closePaneGuarded'), app.indexOf('function SplitMain('));
  assert.equal(/runningCwds/.test(guardBlock), false, 'closePaneGuarded 不得再按 runningCwds 判忙');
  assert.match(guardBlock, /isSessionLiveRunning/, 'closePaneGuarded 须按 sessionId 调用 isSessionLiveRunning');
  assert.match(guardBlock, /if \(isSubagentSplit && \(hasOtherVisibleHost \|\| !hasPendingPermForSid\)\)/, '专开子代理分屏仅在母会话可见或无待处理授权时免确认直关');
  assert.match(guardBlock, /const isDraftPane = Boolean\(sess\) && !sid;/, 'closePaneGuarded 须严格区分草稿窗格与纯空 HomeState 窗格');
  assert.match(guardBlock, /const hasOtherDraftPane = isDraftPane && visiblePanes\.some\(/, '草稿孤儿授权仅被其他草稿窗格豁免，不得被纯空窗格豁免');
  assert.match(guardBlock, /hasOrphanPendingPerm/, '新建草稿首轮无 sessionId 且存在孤儿待处理授权时须触发确认');
  assert.match(guardBlock, /idx >= 0 && idx < \(st2\.paneCount \|\| 1\)/, 'closePaneGuarded await 后须校验 idx < paneCount 防越界');
  assert.match(app, /st\.subagentSplitPaneIds\?\.\[curPaneId\][\s\S]{0,120}void closePaneGuarded\(tabIndex\)/, 'SubagentView onBack 须经 closePaneGuarded 关闭专开子代理分屏防止丢弃最后授权卡');
  const subView = read('client/src/components/SubagentView.jsx');
  assert.match(subView, /isDedicatedSplit \? '关闭子代理分屏' : '返回母会话'/, 'SubagentView 专开分屏关闭按钮须区分文案「关闭子代理分屏」');
});

check('R355-12/13/14: 单行思考键盘直通、双层向上抽屉滚动可拖+移动不越界、后台任务整行展开', () => {
  const css = read('client/src/index.css');
  const tb = read('client/src/components/TurnBubble.jsx');
  const sm = read('client/src/components/SessionMonitorDrawer.jsx');
  const ci = read('client/src/components/ChatInput.jsx');

  const clampBlock = css.match(/\.cgui-thinking-clamp\s*\{[^}]+\}/)?.[0] || '';
  assert.match(clampBlock, /-webkit-line-clamp:\s*1\s*;/, '.cgui-thinking-clamp 须单行截断');
  assert.equal(/mask-image/.test(clampBlock), false, '.cgui-thinking-clamp 须移除多行底部渐变遮罩');
  assert.match(tb, /box\.contains\(sel\.anchorNode\)/, '鼠标点击仅当选区位于思考文本内时才阻止折叠');
  assert.match(tb, /handleKeyDown[\s\S]{0,140}setFullOpen\(\(v\) => !v\)/, '键盘 Enter/Space 须直通切换不受选区阻拦');

  const stackBlock = css.match(/\.cgui-upward-drawer-stack\s*\{[^}]+\}/)?.[0] || '';
  assert.match(stackBlock, /left:\s*-16px\s*;/, '外层 upward-drawer-stack 须设透明左右外扩区');
  assert.match(stackBlock, /pointer-events:\s*none\s*;/, '外层 upward-drawer-stack 须 pointer-events: none');
  assert.equal(/overflow-y:\s*auto/.test(stackBlock), false, '外层 pointer-events: none 容器不得挂 overflow-y: auto');
  const scrollBlock = css.match(/\.cgui-upward-drawer-scroll\s*\{[^}]+\}/)?.[0] || '';
  assert.match(scrollBlock, /overflow-y:\s*auto\s*;/, '内层滚动层须承载 overflow-y: auto');
  assert.match(scrollBlock, /pointer-events:\s*auto\s*;/, '内层滚动层须 pointer-events: auto 确保滚条可拖拽');
  const scrollChildBlock = css.match(/\.cgui-upward-drawer-scroll\s*>\s*\*\s*\{[^}]+\}/)?.[0] || '';
  assert.match(scrollChildBlock, /flex-shrink:\s*0\s*;/, '多抽屉卡片同展须带 flex-shrink: 0 防止压扁不滚');
  assert.match(css, /@media\s*\(max-width:\s*767px\)\s*\{[\s\S]*?\.cgui-upward-drawer-stack\s*\{[\s\S]*?left:\s*-10px\s*;[\s\S]*?right:\s*-10px\s*;/, '移动端须收拢负边距至 -10px 对齐 .chat-input-shell');
  assert.equal(/cgui-upward-drawer-stack \$\{hasAnyDrawerContent/.test(ci), false, 'ChatInput 不得保留失效的动态 pointer-events-none 切换');

  assert.match(sm, /aria-expanded=\{logOpen\}/, 'BgCommandRow 行头须带 aria-expanded');
  assert.match(sm, /暂无独立日志文件/, 'BgCommandRow 无 outputPath 展开时须展示清晰提示');
  assert.match(sm, /e\.stopPropagation\(\);\s*\n\s*handleKill\(\)/, '终止按钮须阻止事件冒泡');
});

console.log(`\ncheck-r355-ui-fixes: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
