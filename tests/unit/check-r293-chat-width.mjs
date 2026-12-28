#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STORAGE_KEY_CHAT_CONTENT_WIDTH,
  CSS_VAR_SINGLE_PANE_CONTENT_MAX,
  MIN_CHAT_CONTENT_WIDTH,
  MAX_CHAT_CONTENT_WIDTH,
  DEFAULT_PANE_PAD_PX,
  CHAT_WIDTH_HANDLE_OUTSET_PX,
  TURN_SCRUBBER_SAFE_PX,
  TURN_SCRUBBER_RESERVE_PX,
  ADAPTIVE_BREATHING_MARGIN_PX,
  ADAPTIVE_MID_FLOOR_PX,
  CHAT_WIDTH_DRAG_THRESHOLD_PX,
  clampChatContentWidth,
  getEffectivePadPx,
  getAdaptiveChatWidthCap,
  getEffectiveMaxChatWidth,
  getMaxAllowedChatWidth,
  readChatContentWidth,
  writeChatContentWidth,
  clearChatContentWidth,
  applyChatContentWidth,
  computeResizedChatWidth,
} from '../../client/src/utils/chatWidth.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    _map: map,
  };
}

function createMockRoot() {
  const props = new Map();
  return {
    style: {
      setProperty(name, value) {
        props.set(name, String(value));
      },
      removeProperty(name) {
        props.delete(name);
      },
      getPropertyValue(name) {
        return props.get(name) || '';
      },
    },
    _props: props,
  };
}

// 1. 常量约定
assert.equal(STORAGE_KEY_CHAT_CONTENT_WIDTH, 'cgui-chat-content-width');
assert.equal(CSS_VAR_SINGLE_PANE_CONTENT_MAX, '--cgui-single-pane-content-max');
assert.equal(MIN_CHAT_CONTENT_WIDTH, 480);
assert.equal(MAX_CHAT_CONTENT_WIDTH, 1600);
assert.equal(DEFAULT_PANE_PAD_PX, 48);
assert.equal(CHAT_WIDTH_HANDLE_OUTSET_PX, 12);
assert.equal(TURN_SCRUBBER_SAFE_PX, 24);
assert.equal(CHAT_WIDTH_DRAG_THRESHOLD_PX, 3);

// 2. clampChatContentWidth 边界与非法值容错
assert.equal(clampChatContentWidth(720), 720);
assert.equal(clampChatContentWidth(720.6), 721);
assert.equal(clampChatContentWidth(200), MIN_CHAT_CONTENT_WIDTH);
assert.equal(clampChatContentWidth(2400), MAX_CHAT_CONTENT_WIDTH);
assert.equal(clampChatContentWidth(1200, 900), 900);
assert.equal(clampChatContentWidth(300, 320), MIN_CHAT_CONTENT_WIDTH);
assert.equal(clampChatContentWidth(null), null);
assert.equal(clampChatContentWidth(undefined), null);
assert.equal(clampChatContentWidth(''), null);
assert.equal(clampChatContentWidth('   '), null);
assert.equal(clampChatContentWidth('680px'), null);
assert.equal(clampChatContentWidth('abc'), null);
assert.equal(clampChatContentWidth(0), null);
assert.equal(clampChatContentWidth(-500), null);
assert.equal(clampChatContentWidth(NaN), null);
assert.equal(clampChatContentWidth(Infinity), null);
assert.equal(clampChatContentWidth(true), null);

// 3. readChatContentWidth / writeChatContentWidth / clearChatContentWidth
{
  const storage = createMemoryStorage();
  assert.equal(readChatContentWidth(storage), null);

  assert.equal(writeChatContentWidth(680, storage), 680);
  assert.equal(storage.getItem(STORAGE_KEY_CHAT_CONTENT_WIDTH), '680');
  assert.equal(readChatContentWidth(storage), 680);

  // 写入超界值自动 clamp
  assert.equal(writeChatContentWidth(120, storage), MIN_CHAT_CONTENT_WIDTH);
  assert.equal(storage.getItem(STORAGE_KEY_CHAT_CONTENT_WIDTH), String(MIN_CHAT_CONTENT_WIDTH));
  assert.equal(readChatContentWidth(storage), MIN_CHAT_CONTENT_WIDTH);

  assert.equal(writeChatContentWidth(9999, storage), MAX_CHAT_CONTENT_WIDTH);
  assert.equal(storage.getItem(STORAGE_KEY_CHAT_CONTENT_WIDTH), String(MAX_CHAT_CONTENT_WIDTH));
  assert.equal(readChatContentWidth(storage), MAX_CHAT_CONTENT_WIDTH);

  // 非法值不覆盖已有存储
  assert.equal(writeChatContentWidth('bad', storage), null);
  assert.equal(writeChatContentWidth(-10, storage), null);
  assert.equal(storage.getItem(STORAGE_KEY_CHAT_CONTENT_WIDTH), String(MAX_CHAT_CONTENT_WIDTH));

  // 读取被外部污染或越界的值
  storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, '320');
  assert.equal(readChatContentWidth(storage), MIN_CHAT_CONTENT_WIDTH);
  storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, '2500');
  assert.equal(readChatContentWidth(storage), MAX_CHAT_CONTENT_WIDTH);
  storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, '700.4');
  assert.equal(readChatContentWidth(storage), 700);
  storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, '600px');
  assert.equal(readChatContentWidth(storage), null);
  storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, 'NaN');
  assert.equal(readChatContentWidth(storage), null);
  storage.setItem(STORAGE_KEY_CHAT_CONTENT_WIDTH, '');
  assert.equal(readChatContentWidth(storage), null);

  // 清除
  clearChatContentWidth(storage);
  assert.equal(storage.getItem(STORAGE_KEY_CHAT_CONTENT_WIDTH), null);
  assert.equal(readChatContentWidth(storage), null);
}

// 4. storage 缺失或抛错时不崩溃
{
  const brokenStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
    removeItem() { throw new Error('denied'); },
  };
  assert.equal(readChatContentWidth(null), null);
  assert.equal(readChatContentWidth(brokenStorage), null);
  assert.equal(writeChatContentWidth(700, brokenStorage), 700);
  assert.doesNotThrow(() => clearChatContentWidth(null));
  assert.doesNotThrow(() => clearChatContentWidth(brokenStorage));
}

// 5. applyChatContentWidth：只操作独立变量 --cgui-single-pane-content-max，绝不直接覆写根级 --content-max
{
  const root = createMockRoot();
  assert.equal(applyChatContentWidth(760, root), 760);
  assert.equal(root.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX), '760px');
  assert.equal(root.style.getPropertyValue('--content-max'), '', '不得污染根级 --content-max（避免波及多窗格/子代理/移动端）');

  assert.equal(applyChatContentWidth(300, root), MIN_CHAT_CONTENT_WIDTH);
  assert.equal(root.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX), '480px');

  assert.equal(applyChatContentWidth(2000, root), MAX_CHAT_CONTENT_WIDTH);
  assert.equal(root.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX), '1600px');

  // 非法值不污染已有 CSS 变量
  assert.equal(applyChatContentWidth('invalid', root), null);
  assert.equal(root.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX), '1600px');

  // 传 null 移除独立变量，恢复单窗格默认 clamp(...)
  assert.equal(applyChatContentWidth(null, root), null);
  assert.equal(root.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX), '');
}

// 6. getMaxAllowedChatWidth & computeResizedChatWidth：对齐 px-6(48px)、对称计算与极窄视口保护
{
  // 默认 panePadPx = 48（与 px-6 两侧合计一致）
  assert.equal(getMaxAllowedChatWidth(1000), 952);
  assert.equal(getMaxAllowedChatWidth(1000, 72), 928);
  assert.equal(getMaxAllowedChatWidth(2400), MAX_CHAT_CONTENT_WIDTH);

  // 极窄视口（可用宽度 < 480）返回 null，禁止拖拽改写覆盖大屏持久化值
  assert.equal(getMaxAllowedChatWidth(500), null, '500 - 48 = 452 < 480 时必须禁止拖拽');
  assert.equal(getMaxAllowedChatWidth(527), null, '527 - 48 = 479 < 480 时必须禁止拖拽');
  assert.equal(getMaxAllowedChatWidth(528), 480, '528 - 48 = 480 刚好满足最小宽度');
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 460, deltaPx: -20, paneWidth: 500 }),
    null,
    '极窄视口下 computeResizedChatWidth 必须返回 null',
  );

  // 右边界向左拖 100px -> 收窄 200px
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 900, deltaPx: -100, paneWidth: 1200 }),
    700,
  );
  // 左边界向右拖 100px -> 同样收窄 200px（严格对称）
  assert.equal(
    computeResizedChatWidth({ side: 'left', startWidth: 900, deltaPx: 100, paneWidth: 1200 }),
    700,
  );
  // 右边界向右拖 80px -> 拉宽 160px
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 900, deltaPx: 80, paneWidth: 1400 }),
    1060,
  );
  // 左边界向左拖 80px -> 同样拉宽 160px
  assert.equal(
    computeResizedChatWidth({ side: 'left', startWidth: 900, deltaPx: -80, paneWidth: 1400 }),
    1060,
  );
  // 触及下限 480
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 600, deltaPx: -200, paneWidth: 1200 }),
    480,
  );
  // 触及自适应呼吸上限（1000 - 88 = 912）
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 900, deltaPx: 200, paneWidth: 1000 }),
    912,
  );
  // 触及静态上限 1600（即便 paneWidth 极大）
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 1400, deltaPx: 300, paneWidth: 2400 }),
    1600,
  );
  // r325b C7: getEffectivePadPx / getAdaptiveChatWidthCap / getEffectiveMaxChatWidth 与 TurnScrubber 72px 避让
  assert.equal(TURN_SCRUBBER_RESERVE_PX, 72);
  assert.equal(ADAPTIVE_BREATHING_MARGIN_PX, 88);
  assert.equal(ADAPTIVE_MID_FLOOR_PX, 560);
  assert.equal(getEffectivePadPx(false), 48);
  assert.equal(getEffectivePadPx(true), 72);
  assert.equal(getAdaptiveChatWidthCap(800, { hasScrubber: true }), 712);
  assert.equal(getAdaptiveChatWidthCap(700, { hasScrubber: true }), 612);
  assert.equal(getAdaptiveChatWidthCap(608, { hasScrubber: true }), 536);
  assert.equal(getAdaptiveChatWidthCap(552, { hasScrubber: true }), 480);
  assert.equal(getEffectiveMaxChatWidth(552, { hasScrubber: true }), null, 'cap === 480 时必须返回 null 禁止拖拽');
  assert.equal(getEffectiveMaxChatWidth(528, { hasScrubber: false }), null, '无 scrubber 528-48=480 时同样返回 null 防 min>=max');
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 480, deltaPx: 20, paneWidth: 552, hasScrubber: true }),
    null,
    'cap <= MIN_CHAT_CONTENT_WIDTH 时 computeResizedChatWidth 返回 null',
  );
  // 非法输入
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 0, deltaPx: 10, paneWidth: 1200 }),
    null,
  );
}

// 7. 源码架构守卫：独立作用域隔离、外侧定位 0px 内侵、Pointer Events + data-cgui-resizing + Escape/pointercancel + storage 同步
{
  const css = readFileSync(join(ROOT, 'client/src/index.css'), 'utf8');
  const app = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');
  const handles = readFileSync(join(ROOT, 'client/src/components/ChatWidthResizeHandles.jsx'), 'utf8');

  // 作用域隔离：单窗格容器严禁挂 container-type: inline-size，必须消费 --cgui-pane-w 与 --cgui-chat-adaptive-cap
  const singleChatStart = css.indexOf('[data-cgui-single-chat="1"] {');
  const singleChatBlock = css.slice(singleChatStart, css.indexOf('}', singleChatStart) + 1);
  assert.doesNotMatch(singleChatBlock, /container-type\s*:\s*inline-size/, '严禁在 [data-cgui-single-chat="1"] 挂载 container-type: inline-size');
  assert.match(singleChatBlock, /--cgui-scrubber-reserve:\s*0px;/, '须声明基线 --cgui-scrubber-reserve: 0px 防 IACVT');
  assert.match(singleChatBlock, /--cgui-pane-w\b/, '须消费单一 CSSOM 通道变量 --cgui-pane-w');
  assert.match(singleChatBlock, /--cgui-chat-adaptive-cap/, '须通过 --cgui-chat-adaptive-cap 收敛列宽');
  assert.match(singleChatBlock, /--content-max:\s*min\([^;]*var\(--cgui-single-pane-content-max,[^;]*var\(--cgui-chat-adaptive-cap\)/s);
  assert.match(app, /data-cgui-single-chat=\{paneCount === 1 && !mobileChrome && !showAgentView \? '1' : undefined\}/);

  // 外侧定位（0px 内侵）+ 滚动条补偿 + TurnScrubber 避让
  assert.match(handles, /-left-\[12px\]\s+w-\[12px\]/);
  assert.match(handles, /-right-\[12px\]\s+w-\[12px\]/);
  assert.match(handles, /scrollEl\.offsetWidth - scrollEl\.clientWidth/);
  assert.match(handles, /data-cgui="turn-scrubber"/);

  // Pointer Events + resizeGuard(data-cgui-resizing) + pointercancel + Escape 取消 + cgui:resize-end
  assert.match(handles, /onPointerDown=/);
  assert.doesNotMatch(handles, /onMouseDown=/);
  assert.match(handles, /beginResizeSession\(/);
  assert.match(handles, /resizeSession\?\.release\(\)/);
  assert.match(handles, /'pointercancel'/);
  assert.match(handles, /ev\.key !== 'Escape'/);
  assert.match(handles, /'visibilitychange'/);
  assert.match(handles, /new Event\('cgui:resize-end'\)/);
  assert.doesNotMatch(handles, /setProperty\('--content-max'/);

  // App.jsx 跨标签页 storage 同步（不再重复启动恢复）
  assert.match(app, /addEventListener\('storage'/);
  assert.match(app, /STORAGE_KEY_CHAT_CONTENT_WIDTH/);
}

console.log('PASS check-r293-chat-width (all assertions ok)');
