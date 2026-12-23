#!/usr/bin/env node
// 分屏比例布局 + 权限模式/思考强度迁回输入框 + 使用指引顺序 的单测(轻档)。
// A. 分屏比例纯函数(utils/home.js):等权默认、拖动只改相邻两格且不低于最小宽、其余比例不动。
// B. SplitMain 源码锚:比例权重 + 统一 flex 样式 + 双击均分 + 不再恢复旧像素缓存 + 既有锚点保留。
// C. 选择器位置:顶栏模型组只剩 ProviderSwitcher/ModelSelector/PaneCountPicker;桌面输入框含权限+思考强度(权限在左、
//    思考强度紧随其后且仅桌面);手机输入框只有权限;首页输入框权限+思考强度;思考强度文字加 cgui-effort-label;
//    drop="up" 时回落提示向上弹出;窄容器隐藏两个文字标签。
// D. GuideTour:「权限模式（6 档）」「推理力度」两步移回输入框段,顺序与工具行从左到右一致。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as home from '../../client/src/utils/home.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const app = read('client/src/App.jsx');
const chat = read('client/src/components/ChatInput.jsx');
const css = read('client/src/index.css');
const guide = read('client/src/components/GuideTour.jsx');
const splitterSrc = read('client/src/hooks/useResizable.jsx');

let pass = 0; const fails = [];
const check = (name, fn) => {
  try { fn(); pass += 1; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name + '\n       ' + e.message); }
};
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}(实际 ${a},期望 ${b})`);

// ── A. 分屏比例纯函数 ─────────────────────────────────────────────
check('A1 等权默认:任意 paneCount 全员 1,每次新数组', () => {
  assert.equal(typeof home.equalPaneWeights, 'function', '缺 equalPaneWeights');
  for (const n of [2, 3, 4, 6]) {
    const w = home.equalPaneWeights(n);
    assert.deepEqual(w, Array(n).fill(1), `${n} 分屏应全员等权`);
    assert.notEqual(w, home.equalPaneWeights(n), '每次返回新数组');
  }
  assert.deepEqual(home.equalPaneWeights(0), [1], '非法数量回落 1 格');
  assert.deepEqual(home.equalPaneWeights(undefined), [1], '未传数量回落 1 格');
});

check('A2 拖动分隔条只改相邻两格:按两格合计像素宽分配,其余不动', () => {
  assert.equal(home.PANE_MIN_WIDTH_PX, 288, 'PANE_MIN_WIDTH_PX 统一为 288px');
  assert.equal(typeof home.dragAdjacentPaneWeights, 'function', '缺 dragAdjacentPaneWeights');
  const base = [1, 1, 1, 1];
  // 两格合计 800(起始 400+400),向右拖 100 → 500+300,两格都高于最小宽 288
  const r = home.dragAdjacentPaneWeights({ weights: base, paneCount: 4, index: 1, startLeft: 400, pairTotal: 800, dx: 100 });
  assert.equal(r.length, 4);
  assert.equal(r[0], 1, '第 0 格不动');
  assert.equal(r[3], 1, '第 3 格不动');
  near(r[0] + r[1] + r[2] + r[3], 4, '总权重不变');
  near(r[1] / (r[1] + r[2]), (400 + 100) / 800, '两格比例对应当前像素宽 500/800');
  near(r[1] + r[2], 2, '相邻两格权重和不变');
  assert.deepEqual(base, [1, 1, 1, 1], '不得原地改动传入数组');
});

check('A3 拖动保底:两格都不低于 PANE_MIN_WIDTH_PX(288px),其余分屏比例不动', () => {
  const minW = home.PANE_MIN_WIDTH_PX;
  // 起始两格 300+300=600,往左猛拖 → 左格停在 288,右格 312
  const rl = home.dragAdjacentPaneWeights({ weights: [2, 1, 1, 3], paneCount: 4, index: 1, startLeft: 300, pairTotal: 600, dx: -500 });
  assert.equal(rl[0], 2, '其余分屏权重不变(左外)');
  assert.equal(rl[3], 3, '其余分屏权重不变(右外)');
  near(rl[1], 2 * (minW / 600), '左格权重按 288px 比例');
  near(rl[2], 2 * ((600 - minW) / 600), '右格权重按 312px 比例');
  // 中等右拖但会把右格压到 288 以下 → 左格须停在 312,右格保底 288(不能被拖成 390+210)
  const rmid = home.dragAdjacentPaneWeights({ weights: [2, 1, 1, 3], paneCount: 4, index: 1, startLeft: 300, pairTotal: 600, dx: 90 });
  near(rmid[1], 2 * ((600 - minW) / 600), '左格停在 312px(总宽 600 时右格不得低于 288)');
  near(rmid[2], 2 * (minW / 600), '右格保底 288px');
  // 往右猛拖 → 右格停在 288,左格 312
  const rr = home.dragAdjacentPaneWeights({ weights: [2, 1, 1, 3], paneCount: 4, index: 1, startLeft: 300, pairTotal: 600, dx: 500 });
  near(rr[1], 2 * ((600 - minW) / 600), '左格权重按 312px 比例');
  near(rr[2], 2 * (minW / 600), '右格权重按 288px 比例');
  eqPair(rr, 2);
  // 第 0 条分隔条(0 与 1)权重不等时也按比例分:合计 800(400+400),右拖 50 → 450+350
  const r0 = home.dragAdjacentPaneWeights({ weights: [2, 1, 3], paneCount: 3, index: 0, startLeft: 400, pairTotal: 800, dx: 50 });
  near(r0[0], 3 * (450 / 800), '0 与 1 的合计权重 3 按 450/800 分给左格');
  near(r0[1], 3 * (350 / 800), '右格按 350/800');
  assert.equal(r0[2], 3, '第 2 格权重不动');
  function eqPair(w, sum) { near(w[1] + w[2], sum, '相邻两格权重和保持不变'); }
});

check('A4 边界:两格合计已到最小宽或非法入参时不产生 NaN/不改变权重', () => {
  const base = [1, 1, 1];
  const minW = home.PANE_MIN_WIDTH_PX;
  const tight = home.dragAdjacentPaneWeights({ weights: base, paneCount: 3, index: 0, startLeft: minW, pairTotal: minW * 2, dx: 50 });
  assert.deepEqual(tight, base, '合计恰为 2×288 时拖不动,原样返回');
  assert.notEqual(tight, base, '返回副本');
  const bad = home.dragAdjacentPaneWeights({ weights: base, paneCount: 3, index: 5, startLeft: 300, pairTotal: 600, dx: 10 });
  assert.deepEqual(bad, base, '越界分隔条原样返回');
  const sparse = home.dragAdjacentPaneWeights({ weights: [1], paneCount: 3, index: 1, startLeft: 300, pairTotal: 600, dx: 0 });
  assert.equal(sparse.length, 3, '权重数组长度不足时补齐');
  for (const v of sparse) assert.ok(Number.isFinite(v) && v > 0, '权重均为有限正数');
});

check('A5 溢出横滚态:权重↔最小宽精确可逆,右拖放大突破 288px 且右屏保底,左拖缩回 288px', () => {
  const minW = home.PANE_MIN_WIDTH_PX;
  assert.equal(typeof home.computeOverflowPaneMinWidths, 'function', '缺 computeOverflowPaneMinWidths');
  assert.equal(typeof home.dragOverflowPaneWeights, 'function', '缺 dragOverflowPaneWeights');
  const vis6 = [0, 1, 2, 3, 4, 5];
  // 默认等权全为 288px
  const eqMap = home.computeOverflowPaneMinWidths([1, 1, 1, 1, 1, 1], vis6, minW);
  for (const i of vis6) assert.equal(eqMap[i], minW, `等权时第 ${i} 屏应为 288px`);
  // 6 屏全 288px 时右拖 100px → 左屏 388px, 右屏保底 288px, 权重和仍为 6 且往返还原精准
  const rightDrag = home.dragOverflowPaneWeights({
    weights: [1, 1, 1, 1, 1, 1],
    paneWidths: [minW, minW, minW, minW, minW, minW],
    paneCount: 6,
    leftIdx: 0,
    rightIdx: 1,
    dx: 100,
    minPx: minW,
    maxPx: 1200,
  });
  assert.deepEqual(rightDrag.widths, [388, 288, 288, 288, 288, 288]);
  near(rightDrag.weights.reduce((a, b) => a + b, 0), 6, '归一化后总权重仍等于屏数 6');
  const mapped = home.computeOverflowPaneMinWidths(rightDrag.weights, vis6, minW);
  assert.equal(mapped[0], 388, '映射回像素宽应精准为 388px');
  assert.equal(mapped[1], 288, '其余屏严格保底 288px');
  // 从 [388, 288, ...] 左拖 -100px → 左屏回落保底 288px, 恢复全等权
  const leftDrag = home.dragOverflowPaneWeights({
    weights: rightDrag.weights,
    paneWidths: rightDrag.widths,
    paneCount: 6,
    leftIdx: 0,
    rightIdx: 1,
    dx: -100,
    minPx: minW,
    maxPx: 1200,
  });
  assert.deepEqual(leftDrag.widths, [288, 288, 288, 288, 288, 288]);
  for (const w of leftDrag.weights) near(w, 1, '缩回底限后恢复等权 1');
  // 贴底时向左拖最后一条分隔条(4|5) -100px → 对称拉宽末屏(第 5 屏)至 388px
  const lastPaneDrag = home.dragOverflowPaneWeights({
    weights: [1, 1, 1, 1, 1, 1],
    paneWidths: [minW, minW, minW, minW, minW, minW],
    paneCount: 6,
    leftIdx: 4,
    rightIdx: 5,
    dx: -100,
    minPx: minW,
    maxPx: 1200,
  });
  assert.deepEqual(lastPaneDrag.widths, [288, 288, 288, 288, 288, 388]);
  const lastMapped = home.computeOverflowPaneMinWidths(lastPaneDrag.weights, vis6, minW);
  assert.equal(lastMapped[5], 388, '末屏对称拉宽后往返映射精准为 388px');
  // 跨越底限：从 [388, 288] 左拖 -150px → 左屏缩回 288px 并余量 50px 对称拉宽右屏至 338px
  const crossFloorDrag = home.dragOverflowPaneWeights({
    weights: rightDrag.weights,
    paneWidths: rightDrag.widths,
    paneCount: 6,
    leftIdx: 0,
    rightIdx: 1,
    dx: -150,
    minPx: minW,
    maxPx: 1200,
  });
  assert.deepEqual(crossFloorDrag.widths, [288, 338, 288, 288, 288, 288]);
});

// ── B. SplitMain 源码锚 ───────────────────────────────────────────
const smAt = app.indexOf('function SplitMain(');
const smEnd = app.indexOf('\nfunction RightPanel(', smAt);
const sm = smAt >= 0 && smEnd > smAt ? app.slice(smAt, smEnd) : '';

check('B1 SplitMain 用比例权重:按 paneCount 记忆权重、禁恢复旧像素缓存', () => {
  assert.ok(sm, '找不到 SplitMain 函数体');
  assert.ok(!sm.includes('cgui-pane-widths-'), '不得恢复旧的绝对像素宽度缓存 cgui-pane-widths-*');
  assert.ok(!/localStorage/.test(sm), 'SplitMain 不直接读写裸 localStorage（经 layoutBudget 强校验读写）');
  assert.match(sm, /const \[weights, setWeights\] = useState\(\(\) => readPaneWeightsForCount\(paneCount\)\);?/,
    '初始权重按 paneCount 经强校验读回（默认等权）');
  assert.match(sm, /readPaneWeightsForCount\(paneCount\)/, '切换 paneCount 时读取对应屏数记忆权重');
  assert.match(sm, /writePaneWeightsForCount\(paneCount,/, '拖动结束与双击均分后落盘权重');
  const homeImport = (app.match(/import\s*\{[^}]*\}\s*from\s*'\.\/utils\/home\.js'/) || [''])[0];
  assert.ok(/\bequalPaneWeights\b/.test(homeImport), 'App 从 utils/home.js 引入 equalPaneWeights');
  assert.ok(/\bdragAdjacentPaneWeights\b/.test(homeImport), 'App 从 utils/home.js 引入 dragAdjacentPaneWeights');
  assert.ok(/\bPANE_MIN_WIDTH_PX\b/.test(homeImport), 'App 从 utils/home.js 引入 PANE_MIN_WIDTH_PX');
  const budgetImport = (app.match(/import\s*\{[^}]*\}\s*from\s*'\.\/utils\/layoutBudget\.js'/) || [''])[0];
  assert.ok(/\bequalizeAdjacentPaneWeights\b/.test(budgetImport), 'App 从 utils/layoutBudget.js 引入 equalizeAdjacentPaneWeights');
  assert.ok(/\breadPaneWeightsForCount\b/.test(budgetImport), 'App 从 utils/layoutBudget.js 引入 readPaneWeightsForCount');
  assert.ok(/\bwritePaneWeightsForCount\b/.test(budgetImport), 'App 从 utils/layoutBudget.js 引入 writePaneWeightsForCount');
});

check('B2 单屏与多分屏共用单一最小宽常量 PANE_MIN_WIDTH_PX(288),扩大态隐藏分屏 display:none 保活', () => {
  assert.match(sm, /\{ flexGrow: weights\[i\] \?\? 1, flexShrink: 1, flexBasis: 0, minWidth: PANE_MIN_WIDTH_PX \}/,
    '非 solo 的每个窗格统一 flexGrow=权重、flexShrink=1、flexBasis=0、minWidth=PANE_MIN_WIDTH_PX');
  assert.ok(sm.includes('{ flexGrow: 1, flexShrink: 1, minWidth: PANE_MIN_WIDTH_PX }'),
    '单屏 soloPane 与多屏共用单一常量 PANE_MIN_WIDTH_PX');
  assert.match(sm, /isHiddenPane \? \{ \.\.\.baseStyle, display: 'none' \} : baseStyle/, '扩大态以 display:none 隐藏保活非可见分屏');
  assert.match(sm, /<SessionDetail tabIndex=\{i\} isHidden=\{isHiddenPane\} \/>/, 'SessionDetail 接收 isHidden 以保活并还原滚动位置');
  assert.ok(!sm.includes('26em'), '最后一格不再用 minWidth 26em 单独吸收余量');
  assert.ok(!sm.includes('flexShrink: 0'), '不再有固定像素宽不收缩的窗格');
  assert.ok(!sm.includes('widths[i] ?? 480'), '去掉旧的固定像素宽度数组');
  assert.ok(!sm.includes('i === paneCount - 1'), '窗格样式不再按是否最后一格分支');
});

check('B3 拖动只调相邻两格比例(共用 PANE_MIN_WIDTH_PX);双击分隔条调用 equalizeAdjacentPaneWeights 仅均分相邻两屏', () => {
  assert.ok(!/const MIN_PANE_PX\b/.test(sm), 'SplitMain 不再本地重复硬编码 MIN_PANE_PX');
  assert.match(sm, /minPx:\s*PANE_MIN_WIDTH_PX/, '拖动传入单一常量 PANE_MIN_WIDTH_PX');
  assert.match(sm, /dragAdjacentPaneWeights\(\{/, '拖动走比例纯函数');
  assert.match(sm, /startLeft/, '拖动起点取相邻两格像素宽');
  assert.match(sm, /pairTotal/, '拖动按两格合计像素宽换算');
  assert.match(sm, /equalizeAdjacentPaneWeights\(prev, leftIdx\)/, '双击分隔条调用 equalizeAdjacentPaneWeights 仅均分相邻两屏');
  assert.match(sm, /onDoubleClick=\{\(\) => handleDoubleClickSplitter\(i, nextVisiblePaneIdx\)\}/,
    'Splitter 绑定相邻两屏双击均分处理函数');
  assert.match(splitterSrc, /export function Splitter\(\{[^}]*onDoubleClick[^}]*\}\)/, 'Splitter 接收 onDoubleClick');
  assert.match(splitterSrc, /onDoubleClick=\{onDoubleClick\}/, 'Splitter 把 onDoubleClick 透传到分隔条节点');
});

check('B4 既有锚点与身份保留:data-testid、data-cgui-pane-split、paneKey、closePaneGuarded、单显门控', () => {
  for (const token of [
    'data-testid="pane-split"', 'data-cgui-pane-split=""', 'data-pane-count={panes.length}',
    'data-testid="pane"', 'const paneKey = (paneIds && paneIds[i]) ?? `pane-${i}`;',
    'closePaneGuarded(i)', 'paneMountsSessionDetail({ soloPane, hasSession, focused })',
    'data-owner-key={paneOwnerKey || undefined}',
  ]) {
    assert.ok(sm.includes(token), 'SplitMain 缺少既有锚点/逻辑: ' + token);
  }
});

check('B5 切换焦点分屏时横滚溢出自动将目标分屏滚入可视区，且禁调 scrollIntoView', () => {
  assert.match(sm, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?const row = rowRef\.current;[\s\S]*?row\.scrollWidth <= row\.clientWidth \+ 1[\s\S]*?getBoundingClientRect\(\)[\s\S]*?row\.scrollLeft = clamped;[\s\S]*?\},\s*\[activeTabIndex,\s*paneCount\]\);/,
    'SplitMain 应在 activeTabIndex/paneCount 变化且横向溢出时计算边界并写入 rowRef.current.scrollLeft');
  assert.ok(!sm.includes('scrollIntoView'), 'SplitMain 不得调用 scrollIntoView() 以免连带滚动外层容器或顶栏');
});

// ── C. 模型、权限模式与思考强度迁回输入框 ───────────────────────────────
check('C1 顶栏模型组只剩 ProviderSwitcher 与 PaneCountPicker,且顶栏已移除重复 TopbarHitRate', () => {
  const topAt = app.indexOf('data-cgui-group="topbar-model"');
  assert.ok(topAt > 0, '找不到 topbar-model 组');
  const groupEnd = app.indexOf('</div>', topAt);
  const topGroup = app.slice(topAt, groupEnd);
  for (const name of ['<ProviderSwitcher', '<PaneCountPicker']) {
    assert.ok(topGroup.includes(name), '顶栏模型组应保留 ' + name);
  }
  assert.ok(!topGroup.includes('<ModelSelector'), '顶栏模型组不得再有 ModelSelector');
  assert.ok(!topGroup.includes('<EffortSelector'), '顶栏模型组不得再有 EffortSelector');
  assert.ok(!topGroup.includes('<PermissionModeSelector'), '顶栏模型组不得再有 PermissionModeSelector');
  assert.ok(!app.includes('<TopbarHitRate'), '顶栏不得再渲染重复的 TopbarHitRate');
  assert.equal((app.match(/<ModelSelector\b/g) || []).length, 1, 'App 里仅首页输入框保留一处 ModelSelector');
  assert.equal((app.match(/<EffortSelector\b/g) || []).length, 1, 'App 里仅首页输入框保留一处 EffortSelector');
  assert.equal((app.match(/<PermissionModeSelector\b/g) || []).length, 1, 'App 里仅首页输入框保留一处 PermissionModeSelector');
});

check('C2 首页输入框:桌面端模型在权限模式左边(绑 HOME_DRAFT_KEY,drop="up"),紧跟权限与思考强度(不绑 permKey 写全局)', () => {
  assert.match(app, /\{!mobileChrome && <ModelSelector[^>]*permKey=\{HOME_DRAFT_KEY\}[^>]*drop="up"[^>]*variant="composer"[^>]*\/>\}\s*<PermissionModeSelector\s*\/>\s*<EffortSelector\s+drop="up"\s*\/>/,
    '首页输入框应依次渲染桌面 ModelSelector(HOME_DRAFT_KEY, drop=up, composer)、PermissionModeSelector、EffortSelector(drop=up)');
  assert.ok(!/<EffortSelector[^>]*permKey=\{headerPermKey\}/.test(app), '不再有绑 headerPermKey 的顶栏力度选择器');
});

check('C3 会话输入框工具行:桌面模型在最左(权限左边),紧跟权限模式与思考强度,手机不加模型和思考强度', () => {
  assert.match(chat, /\{!mobileChrome && <ModelSelector compact permKey=\{permKey\} tourAnchor=\{paneIsActive\} drop="up" variant="composer" \/>\}/,
    '桌面端(!mobileChrome)在权限左侧渲染 ModelSelector(permKey, drop=up, tourAnchor=paneIsActive, variant=composer)');
  assert.match(chat, /\{!mobileChrome && <EffortSelector permKey=\{permKey\} drop="up" tourAnchor=\{paneIsActive\} \/>\}/,
    '桌面端(!mobileChrome)紧跟权限按钮渲染 EffortSelector(drop=up, tourAnchor=paneIsActive)');
  const toolsAt = chat.indexOf('className="cgui-composer-tools');
  assert.ok(toolsAt > 0, '找不到 .cgui-composer-tools 工具行');
  const tools = chat.slice(toolsAt, toolsAt + 1600);
  const mAt = tools.indexOf('<ModelSelector compact permKey={permKey} tourAnchor={paneIsActive} drop="up" variant="composer" />');
  const pAt = tools.indexOf('<PermissionModeSelector permKey={permKey} drop="up" tourAnchor={paneIsActive} />');
  const eAt = tools.indexOf('<EffortSelector permKey={permKey} drop="up" tourAnchor={paneIsActive} />');
  assert.ok(mAt >= 0, '工具行最左渲染 ModelSelector(桌面端)');
  assert.ok(pAt > mAt, '权限模式紧跟模型选择器右侧');
  assert.ok(eAt > pAt, '思考强度紧跟权限模式右侧');
  assert.ok(!tools.includes('{mobileChrome && <PermissionModeSelector'), '旧的「仅手机渲染权限」写法已移除');
  const beforeModel = tools.slice(0, mAt);
  assert.ok(!/<button|data-cgui="attach-btn"/.test(beforeModel), '模型选择器之前不得再插别的按钮(它是最左侧)');
});

check('C4 EffortSelector:文字 span 加 cgui-effort-label;drop="up" 时回落提示向上弹出', () => {
  const effAt = chat.indexOf('export function EffortSelector(');
  assert.ok(effAt > 0, '找不到 EffortSelector');
  const nextExport = chat.indexOf('\nexport ', effAt + 10);
  const eff = chat.slice(effAt, nextExport > effAt ? nextExport : effAt + 9000);
  assert.match(eff, /className=\{`ctrl-label cgui-effort-label text-\[11px\][^`]*`\}/,
    '思考强度文字 span 带 cgui-effort-label 类');
  const fellAt = eff.indexOf('{fellNotice && (');
  assert.ok(fellAt > 0, '找不到 fellNotice 提示');
  const fell = eff.slice(fellAt, fellAt + 600);
  assert.match(fell, /drop === 'up'\s*\?\s*'bottom-full mb-1'\s*:\s*'top-full mt-1'/,
    '回落提示按 drop 选方向:up 用 bottom-full mb-1,默认仍 top-full mt-1');
  assert.match(eff, /setEffort: \(id\) => useStore\.getState\(\)\.setEffortFor\(permKey, id\)/,
    '回落只写本实例 permKey(多窗格各自独立,不写全局)');
});

check('C5 窄工具行容器:逐级收窄/隐藏模型、权限与思考强度文字;极窄(最小窗格 240px)连下拉箭头也隐藏不溢出', () => {
  const at = css.indexOf('@container (max-width: 400px)');
  assert.ok(at > 0, '找不到 @container (max-width: 400px)');
  const block = css.slice(at, css.indexOf('\n}', at) + 2);
  assert.match(block, /\.cgui-perm-label[^{]*\{\s*display:\s*none;\s*\}/, '隐藏权限文字');
  assert.match(block, /\.cgui-effort-label[^{]*\{\s*display:\s*none;\s*\}/, '隐藏思考强度文字');
  const modelHideAt = css.indexOf('@container (max-width: 280px)');
  assert.ok(modelHideAt > 0, '找不到 @container (max-width: 280px) 隐藏模型文字');
  const modelHide = css.slice(modelHideAt, css.indexOf('\n}', modelHideAt) + 2);
  assert.match(modelHide, /\.cgui-model-label\s*\{\s*display:\s*none;\s*\}/, '更窄断点隐藏模型文字');
  assert.match(css, /\.cgui-composer-tools \{ container-type: inline-size; \}/, '工具行仍是尺寸查询容器');
  const tightAt = css.indexOf('@container (max-width: 220px)');
  assert.ok(tightAt > 0, '缺少更窄断点 @container (max-width: 220px) 隐藏下拉箭头');
  const tight = css.slice(tightAt, css.indexOf('\n}', tightAt) + 2);
  assert.match(tight, /\.cgui-composer-tools\s+\.ctrl-caret\s*\{\s*display:\s*none;\s*\}/, '极窄断点隐藏 .cgui-composer-tools .ctrl-caret');
});

// ── D. GuideTour 步骤顺序 ─────────────────────────────────────────
check('D1 模型、权限模式与推理力度三步在输入框段,顺序与工具行一致(composer → 模型 → 权限 → 推理力度 → 附件 → 旁问)', () => {
  const step = (sel) => {
    const re = new RegExp(`\\['${sel}', '([^']+)', '([^']+)'`);
    const m = guide.match(re);
    assert.ok(m, `找不到步骤 ${sel}`);
    return { group: m[1], title: m[2], at: m.index };
  };
  const composer = step('composer');
  const model = step('model-selector');
  const mode = step('mode-selector');
  const effort = step('effort-selector');
  const attach = step('attach');
  const aside = step('aside');
  assert.equal(model.group, '主会话区 · 输入框', '模型选择归入输入框段');
  assert.equal(mode.group, '主会话区 · 输入框', '权限模式归入输入框段');
  assert.equal(effort.group, '主会话区 · 输入框', '推理力度归入输入框段');
  assert.ok(model.at > composer.at, '输入框本体先介绍,再介绍其中的模型选择');
  assert.ok(mode.at > model.at, '从左到右:模型选择在权限模式左边');
  assert.ok(effort.at > mode.at, '从左到右:权限模式在推理力度左边');
  assert.ok(attach.at > effort.at && aside.at > attach.at, '工具行从左到右:模型 → 权限 → 推理力度 → 附件 → 旁问');
  assert.ok(!guide.includes("'topbar-hitrate'"), '顶栏不再有重复的 topbar-hitrate 导览步骤');
  const topStart = guide.indexOf('顶栏 · 模型与布局组');
  const topEnd = guide.indexOf('顶栏 · 系统组', topStart);
  const topBlock = guide.slice(topStart, topEnd);
  assert.ok(topStart > 0 && topEnd > topStart, '找不到顶栏模型组注释段');
  assert.ok(!topBlock.includes("'model-selector'") && !topBlock.includes("'effort-selector'") && !topBlock.includes("'mode-selector'"),
    '顶栏 · 模型与布局 段不得再列出模型/推理力度/权限模式');
});

console.log(`\ncheck-ui-layout-selectors: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
