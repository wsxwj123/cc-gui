#!/usr/bin/env node
// r325 Batch 1C: 第三方皮肤拖拽流畅根治（resizeGuard 3 层架构、置尾重放、异常回收与 3 处 RO 封堵）单测
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIVE_STYLE_ATTR,
  GUARD_STYLE_ATTR,
  RESIZE_ATTR,
  RESIZE_SLOTS,
  LIVE_SLOT_SELECTORS,
  ALLOWED_LIVE_PROPS,
  buildLiveSkeletonText,
  buildGuardStyleText,
  ensureResizeLiveStyle,
  ensureResizeStylesOnTop,
  beginResizeSession,
  hasActiveCustomSkin,
  setLiveRule,
  setPersistentLiveRule,
  forceResetResizeSessions,
  getActiveResizeSessionCount,
} from '../../client/src/utils/resizeGuard.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function createMockDoc() {
  const headChildren = [];
  const rootAttrs = new Map();
  const makeStyleNode = (tag) => {
    const attrs = new Map();
    const rules = LIVE_SLOT_SELECTORS.map(() => {
      const props = new Map();
      return {
        style: {
          setProperty(k, v, prio) { props.set(k, prio ? `${v} !${prio}` : String(v)); },
          removeProperty(k) { props.delete(k); },
          getPropertyValue(k) { return props.get(k) || ''; },
          _props: props,
        },
      };
    });
    const node = {
      tagName: tag.toUpperCase(),
      textContent: '',
      _attrs: attrs,
      sheet: { cssRules: rules },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      remove() {
        const idx = headChildren.indexOf(node);
        if (idx >= 0) headChildren.splice(idx, 1);
      },
    };
    return node;
  };
  const head = {
    children: headChildren,
    appendChild(node) {
      const idx = headChildren.indexOf(node);
      if (idx >= 0) headChildren.splice(idx, 1);
      headChildren.push(node);
      // 模拟移位后重建 CSSStyleSheet（旧规则声明清空）
      if (node.hasAttribute(LIVE_STYLE_ATTR)) {
        node.sheet = {
          cssRules: LIVE_SLOT_SELECTORS.map(() => {
            const props = new Map();
            return {
              style: {
                setProperty(k, v, prio) { props.set(k, prio ? `${v} !${prio}` : String(v)); },
                removeProperty(k) { props.delete(k); },
                getPropertyValue(k) { return props.get(k) || ''; },
                _props: props,
              },
            };
          }),
        };
      }
      return node;
    },
    querySelector(sel) {
      const m = sel.match(/style\[([^\]]+)\]/);
      if (!m) return null;
      return headChildren.find((n) => n.hasAttribute(m[1])) || null;
    },
  };
  const documentElement = {
    setAttribute(k, v) { rootAttrs.set(k, String(v)); },
    getAttribute(k) { return rootAttrs.has(k) ? rootAttrs.get(k) : null; },
    hasAttribute(k) { return rootAttrs.has(k); },
    removeAttribute(k) { rootAttrs.delete(k); },
  };
  return {
    head,
    documentElement,
    createElement: makeStyleNode,
  };
}

// 1. 12 条静态空规则骨架（11 拖拽槽位 + 1 常驻 SINGLE_CHAT_PANE_W 槽位）+ ID 级守卫豁免终端与预览画布
assert.equal(LIVE_SLOT_SELECTORS.length, 12);
assert.equal(buildLiveSkeletonText().split('\n').length, 12);
assert.equal(RESIZE_SLOTS.SINGLE_CHAT_PANE_W, 11);
assert.doesNotMatch(LIVE_SLOT_SELECTORS[RESIZE_SLOTS.SINGLE_CHAT_PANE_W], /data-cgui-resizing/, '常驻槽位不得带 data-cgui-resizing 前缀');
const guardCss = buildGuardStyleText('col-resize');
assert.match(guardCss, /:not\(#__cgui_never__\):not\(#__cgui_never__\):not\(#__cgui_never__\)/);
assert.match(guardCss, /\*::before/);
assert.match(guardCss, /\*::after/);
assert.match(guardCss, /:not\(\.xterm\)/);
assert.match(guardCss, /artifacts-panel.*canvas/);
assert.match(guardCss, /artifact-dock.*canvas/);

// 2. 会话生命周期、热切皮肤置尾重放、幂等 release 与 forceReset
{
  const doc = createMockDoc();
  forceResetResizeSessions(doc);
  const liveEl = ensureResizeLiveStyle(doc);
  assert.ok(liveEl);
  assert.equal(doc.head.children.length, 1);

  const s1 = beginResizeSession({ cursor: 'col-resize', doc });
  assert.equal(getActiveResizeSessionCount(), 1);
  assert.equal(doc.documentElement.getAttribute(RESIZE_ATTR), '1');
  assert.ok(doc.head.querySelector(`style[${GUARD_STYLE_ATTR}]`));

  s1.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '312px');
  assert.equal(liveEl.sheet.cssRules[RESIZE_SLOTS.SIDEBAR].style.getPropertyValue('width'), '312px !important');

  // 模拟拖拽中动态注入第三方皮肤样式到 head 末尾，ensureResizeStylesOnTop 置尾并重放声明
  const skinNode = doc.createElement('style');
  skinNode.setAttribute('data-cgui-skin-style', 'heavy-skin');
  doc.head.appendChild(skinNode);
  ensureResizeStylesOnTop(doc);

  const order = doc.head.children.map((n) => (
    n.hasAttribute('data-cgui-skin-style') ? 'skin'
      : n.hasAttribute(LIVE_STYLE_ATTR) ? 'live'
        : n.hasAttribute(GUARD_STYLE_ATTR) ? 'guard' : 'other'
  ));
  assert.deepEqual(order, ['skin', 'live', 'guard']);
  assert.equal(
    liveEl.sheet.cssRules[RESIZE_SLOTS.SIDEBAR].style.getPropertyValue('width'),
    '312px !important',
    '移位重建 sheet 后应同步重放活跃声明',
  );

  // 幂等 release
  s1.release();
  s1.release();
  assert.equal(getActiveResizeSessionCount(), 0);
  assert.equal(doc.documentElement.hasAttribute(RESIZE_ATTR), false);
  assert.equal(doc.head.querySelector(`style[${GUARD_STYLE_ATTR}]`), null);
  assert.equal(liveEl.sheet.cssRules[RESIZE_SLOTS.SIDEBAR].style.getPropertyValue('width'), '');

  // forceReset
  beginResizeSession({ cursor: 'row-resize', doc });
  beginResizeSession({ cursor: 'col-resize', doc });
  assert.equal(getActiveResizeSessionCount(), 2);
  forceResetResizeSessions(doc);
  assert.equal(getActiveResizeSessionCount(), 0);
  assert.equal(doc.documentElement.hasAttribute(RESIZE_ATTR), false);

  // 2b. setLiveRule 属性名白名单（真正只读不可变）与按属性严格正向值白名单
  assert.equal(Object.isFrozen(ALLOWED_LIVE_PROPS), true, 'ALLOWED_LIVE_PROPS 必须冻结');
  assert.equal('add' in ALLOWED_LIVE_PROPS, false, 'ALLOWED_LIVE_PROPS 不得暴露 add');
  assert.equal('delete' in ALLOWED_LIVE_PROPS, false, 'ALLOWED_LIVE_PROPS 不得暴露 delete');
  assert.equal('clear' in ALLOWED_LIVE_PROPS, false, 'ALLOWED_LIVE_PROPS 不得暴露 clear');
  assert.equal(ALLOWED_LIVE_PROPS.size, 8);
  assert.equal(ALLOWED_LIVE_PROPS.has('width'), true);
  assert.equal(ALLOWED_LIVE_PROPS.has('--cgui-pane-w'), true);
  assert.equal(ALLOWED_LIVE_PROPS.has('background'), false);
  // 常驻槽位 --cgui-pane-w 写入后，拖拽结束 release() 不得清除，皮肤移位后重放保留
  assert.equal(setPersistentLiveRule(RESIZE_SLOTS.SINGLE_CHAT_PANE_W, '--cgui-pane-w', '800px', doc), true);
  assert.equal(liveEl.sheet.cssRules[RESIZE_SLOTS.SINGLE_CHAT_PANE_W].style.getPropertyValue('--cgui-pane-w'), '800px !important');
  const s2 = beginResizeSession({ cursor: 'col-resize', doc });
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'background', 'red'), false, '非白名单属性应被安全拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '300px; background:red'), false, '含分号注入应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '300px\n} body{display:none}'), false, '含换行/花括号注入应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '300px !important'), false, '含 !important 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', 'calc(100% - 10px)'), false, '含 calc() 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '-10px'), false, '负数长度应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', 'NaNpx'), false, '含 NaN 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', 'Infinitypx'), false, '含 Infinity 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SINGLE_CHAT_MAX, '--content-max', 'url(https://evil.example/leak)'), false, 'CSS url() 注入应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', Object.create(null)), false, '空原型对象不得抛 TypeError，应返回 false');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', true), false, '布尔值应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', []), false, '数组应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'flex-grow', Number.NaN), false, '数值 NaN 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'flex-grow', '-1'), false, '负 flex-grow 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'flex-grow', '1e999'), false, '溢出 Infinity 的科学计数法应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.CHAT_WIDTH_BADGE, 'opacity', '1.5'), false, '超界 opacity 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.CHAT_WIDTH_BADGE, 'opacity', '-0.1'), false, '负 opacity 应被拒绝');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.CHAT_WIDTH_BADGE, 'opacity', '0.5'), true, '合法小数 opacity 应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.CHAT_WIDTH_BADGE, 'opacity', '1'), true, '合法 opacity 1 应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.PANE_BASE, 'flex-grow', '1.25'), true, '合法小数 flex-grow 应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.PANE_BASE, 'flex-grow', '1e-4'), true, '合法科学计数法 flex-grow 应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SINGLE_CHAT_MAX, '--content-max', '760px'), true, '合法 --content-max 应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '0'), true, '合法 0 长度应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.CHAT_WIDTH_BADGE_AFTER, 'content', '"760px"'), true, '合法 content 应放行');
  assert.equal(s2.setLiveRule(RESIZE_SLOTS.CHAT_WIDTH_BADGE_AFTER, 'content', 'url(javascript:alert(1))'), false, '非引号 content 应被拒绝');
  assert.equal(setLiveRule(RESIZE_SLOTS.SIDEBAR, 'width', '280px', null, doc), true, '合法 width 应放行');
  assert.equal(liveEl.sheet.cssRules[RESIZE_SLOTS.SIDEBAR].style.getPropertyValue('width'), '280px !important');
  assert.equal(liveEl.sheet.cssRules[RESIZE_SLOTS.SIDEBAR].style.getPropertyValue('background'), '');
  s2.release();
  assert.equal(
    liveEl.sheet.cssRules[RESIZE_SLOTS.SINGLE_CHAT_PANE_W].style.getPropertyValue('--cgui-pane-w'),
    '800px !important',
    '拖拽结束 release() 不得清除常驻 SINGLE_CHAT_PANE_W 槽位',
  );

  // 2c. r340: hasActiveCustomSkin 精确区分常规主题与自定义皮肤
  const cleanDoc = createMockDoc();
  assert.equal(hasActiveCustomSkin(cleanDoc), false, '无皮肤属性与皮肤样式节点时应判为常规内置主题');
  cleanDoc.documentElement.setAttribute('data-cgui-skin', 'black-myth');
  assert.equal(hasActiveCustomSkin(cleanDoc), true, '挂载 data-cgui-skin 时应走自定义皮肤 CSSOM 通道');
  cleanDoc.documentElement.removeAttribute('data-cgui-skin');
  assert.equal(hasActiveCustomSkin(cleanDoc), false);
  const styleSkin = cleanDoc.createElement('style');
  styleSkin.setAttribute('data-cgui-skin-style', 'custom');
  cleanDoc.head.appendChild(styleSkin);
  assert.equal(hasActiveCustomSkin(cleanDoc), true, '存在 data-cgui-skin-style 样式节点时应判为自定义皮肤');
}

// 3. 源码审计：4 条拖拽链路 + 左键防护(e.button !== 0) + 3 处宿主 RO 封堵 + skins.js + 5 套内置皮肤
{
  const app = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');
  const skins = readFileSync(join(ROOT, 'client/src/utils/skins.js'), 'utf8');
  const handles = readFileSync(join(ROOT, 'client/src/components/ChatWidthResizeHandles.jsx'), 'utf8');
  const quickPanels = readFileSync(join(ROOT, 'client/src/components/SidebarQuickPanels.jsx'), 'utf8');
  const resizable = readFileSync(join(ROOT, 'client/src/hooks/useResizable.jsx'), 'utf8');
  const layoutBudget = readFileSync(join(ROOT, 'client/src/hooks/useLayoutBudget.js'), 'utf8');

  assert.match(app, /testId="sidebar-resizer"/);
  assert.match(app, /testId="pane-split-resizer"/);
  assert.match(app, /const startResize = \(leftIdx, rightIdx\) => \(e\) => \{\s*if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  assert.match(resizable, /const onMouseDown = useCallback\(\(e\) => \{\s*if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  assert.match(resizable, /const handleDown = useCallback\(\(e\) => \{\s*if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  assert.match(layoutBudget, /const onRightPanelDrag = useCallback\(\(e\) => \{\s*if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  assert.match(handles, /if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  assert.match(quickPanels, /if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  const boundaryDrag = readFileSync(join(ROOT, 'client/src/hooks/useBoundaryDrag.js'), 'utf8');
  assert.match(boundaryDrag, /if \(e\.pointerType !== 'touch' && \(e\.button !== 0 \|\| e\.ctrlKey\)\) return;/);
  assert.match(skins, /ensureResizeStylesOnTop\(\)/);
  assert.match(skins, /'data-cgui-resizing'/);
  assert.match(handles, /hasAttribute\('data-cgui-resizing'\)/);
  for (const skin of ['black-myth', 'ghibli-sky', 'grand-line', 'nerv-eva', 'manga-pop']) {
    const js = readFileSync(join(ROOT, `client/src/builtin-skins/${skin}/client.js`), 'utf8');
    assert.match(js, /data-cgui-resizing/, `${skin}/client.js 须包含拖拽期跳帧守卫`);
  }

  // 4. r340/r387 拖拽流畅根治守卫：4 条链路 rAF 合批 + 拖动期直写目标节点内联 !important（r387 起自定义皮肤与内置主题统一走内联，
  //    不再逐帧改写全局 CSSOM 槽位触发整文档样式重算）、syncPaneW 与 6 处重型面板 RO 暂停 + 历史消息 content-visibility
  for (const [label, src] of [
    ['useResizable', resizable],
    ['useLayoutBudget', layoutBudget],
    ['ChatWidthResizeHandles', handles],
    ['App(SplitMain)', app],
  ]) {
    assert.doesNotMatch(src, /\.setLiveRule\(/, `${label} 拖动期不得逐帧改写全局 CSSOM 槽位（应写目标节点内联 !important）`);
    assert.match(src, /'important'/, `${label} 拖动期尺寸写入须使用内联 !important 以压过自定义皮肤样式表`);
    assert.match(src, /requestAnimationFrame\(flushFrame\)/, `${label} 须恢复 rAF 单帧合批`);
    assert.match(src, /cancelAnimationFrame\(rafId\)/, `${label} 清理阶段须 cancelAnimationFrame`);
  }
  assert.match(app, /const syncPaneW = \(\) => \{\s*(?:\/\/[^\n]*\n\s*)*if \(document\.documentElement\?\.hasAttribute\('data-cgui-resizing'\)\) return;/);
  for (const rel of [
    'client/src/components/ArtifactsPanel.jsx',
    'client/src/components/TerminalPanel.jsx',
    'client/src/components/HomeUsage.jsx',
    'client/src/components/WorkBrowserPanel.jsx',
    'client/src/genui/upstream/EChartNode.tsx',
    'client/src/genui/upstream/scene3d-core.ts',
  ]) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.match(src, /hasAttribute\('data-cgui-resizing'\)/, `${rel} RO 须在拖拽期早退暂停`);
    assert.match(src, /addEventListener\('cgui:resize-end'/, `${rel} 须在松手后通过 cgui:resize-end 一次性同步`);
  }
  const msgList = readFileSync(join(ROOT, 'client/src/components/MessageList.jsx'), 'utf8');
  const css = readFileSync(join(ROOT, 'client/src/index.css'), 'utf8');
  const chatSearch = readFileSync(join(ROOT, 'client/src/components/ChatSearch.jsx'), 'utf8');
  const echartSrc = readFileSync(join(ROOT, 'client/src/genui/upstream/EChartNode.tsx'), 'utf8');
  const scene3dSrc = readFileSync(join(ROOT, 'client/src/genui/upstream/scene3d-core.ts'), 'utf8');

  assert.match(msgList, /chat-turn-block/);
  assert.match(
    css,
    /\.chat-turn-block\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-height:\s*180px;[^}]*contain-intrinsic-height:\s*auto 180px;/s,
    '.chat-turn-block 须启用 content-visibility: auto 与仅约束垂直轴的 contain-intrinsic-height',
  );
  assert.doesNotMatch(
    css.slice(css.indexOf('.chat-turn-block'), css.indexOf('}', css.indexOf('.chat-turn-block')) + 1),
    /contain-intrinsic-size/,
    '.chat-turn-block 不得使用单值简写 contain-intrinsic-size 以免误约束水平固有宽',
  );
  // R1 重要项守卫：GenUI 屏外跳过态 0×0 尺寸早退 + ChatSearch / cgui:jump-to-turn 二次收敛与清理 + 胶囊首帧预填
  assert.match(echartSrc, /if \(el\.clientWidth <= 0 \|\| el\.clientHeight <= 0\) return/, 'EChartNode 须拦截屏外 0×0 重绘');
  assert.match(scene3dSrc, /const w = container\.clientWidth\s*\n\s*if \(w <= 0 \|\| container\.clientHeight <= 0\) return/, 'scene3d-core syncSize 须拦截屏外 0×0，严禁回落 420');
  assert.match(chatSearch, /cancelScrollRafs/, 'ChatSearch 须集中取消挂起 rAF 防竞态回拉');
  assert.match(chatSearch, /settleRafRef\.current = requestAnimationFrame\(settle\)/, 'ChatSearch 须在跳过块滚入视口后安排二次收敛 rAF');
  assert.match(chatSearch, /!scroller\.isConnected[\s\S]*!sc\.isConnected/, 'ChatSearch 二次收敛须校验节点与容器 isConnected');
  assert.match(app, /if \(settleScrollRaf\) \{ cancelAnimationFrame\(settleScrollRaf\); settleScrollRaf = 0; \}/, 'cgui:jump-to-turn 须在 cancelPending 中清理二次收敛 rAF');
  assert.match(app, /if \(!node\.isConnected \|\| !scrollEl\.isConnected\) return;[\s\S]*Math\.abs\(scrollEl\.scrollTop - settledTop\) >= 2/, 'cgui:jump-to-turn 须在解除 skipped 后复核偏移并校正 >= 2px 偏差');
  assert.match(handles, /badgeEl\.textContent = `\$\{latestW\}px`;\s*\n\s*badgeEl\.classList\.add\('visible'\);/, 'ChatWidthResizeHandles 首帧显胶囊前须同步预填宽文本');
}

console.log('check-r325-resize-guard: all passed');
