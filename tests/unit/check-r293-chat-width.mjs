#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  STORAGE_KEY_CHAT_CONTENT_WIDTH,
  MIN_CHAT_CONTENT_WIDTH,
  MAX_CHAT_CONTENT_WIDTH,
  clampChatContentWidth,
  readChatContentWidth,
  writeChatContentWidth,
  clearChatContentWidth,
  applyChatContentWidth,
  computeResizedChatWidth,
} from '../../client/src/utils/chatWidth.js';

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
assert.equal(MIN_CHAT_CONTENT_WIDTH, 480);
assert.equal(MAX_CHAT_CONTENT_WIDTH, 1600);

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

// 5. applyChatContentWidth 设置与清除恢复默认
{
  const root = createMockRoot();
  assert.equal(applyChatContentWidth(760, root), 760);
  assert.equal(root.style.getPropertyValue('--content-max'), '760px');

  assert.equal(applyChatContentWidth(300, root), MIN_CHAT_CONTENT_WIDTH);
  assert.equal(root.style.getPropertyValue('--content-max'), '480px');

  assert.equal(applyChatContentWidth(2000, root), MAX_CHAT_CONTENT_WIDTH);
  assert.equal(root.style.getPropertyValue('--content-max'), '1600px');

  // 非法值不污染已有 CSS 变量
  assert.equal(applyChatContentWidth('invalid', root), null);
  assert.equal(root.style.getPropertyValue('--content-max'), '1600px');

  // 传 null 移除 inline --content-max，恢复 index.css clamp(...)
  assert.equal(applyChatContentWidth(null, root), null);
  assert.equal(root.style.getPropertyValue('--content-max'), '');
}

// 6. computeResizedChatWidth 对称拖拽与动态上下界
{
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
  // 触及动态上限 paneWidth - 32
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 900, deltaPx: 200, paneWidth: 1000 }),
    968,
  );
  // 触及静态上限 1600（即便 paneWidth 极大）
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 1400, deltaPx: 300, paneWidth: 2400 }),
    1600,
  );
  // 非法输入
  assert.equal(
    computeResizedChatWidth({ side: 'right', startWidth: 0, deltaPx: 10, paneWidth: 1200 }),
    null,
  );
}

console.log('PASS check-r293-chat-width (all assertions ok)');
