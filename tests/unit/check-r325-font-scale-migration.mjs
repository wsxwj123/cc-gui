#!/usr/bin/env node
// r325 Batch 1A: 原生 1× 四档字号迁移状态机、边界值自愈与文档样式写入单测
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FONT_SCALES,
  FONT_SCALE_STORAGE_KEY,
  FONT_SCALE_SCHEMA_KEY,
  FONT_SCALE_SCHEMA_VERSION,
  resolveAndMigrateFontScale,
  applyFontScaleToDocument,
  snapFontScale,
} from '../../client/src/utils/fontScale.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    dump: () => Object.fromEntries(map),
  };
}

// 1. 全新空存储：落位 1 并写入哨兵 v2-1x
{
  const s = makeStorage();
  assert.equal(resolveAndMigrateFontScale(s), 1);
  assert.equal(s.getItem(FONT_SCALE_STORAGE_KEY), '1');
  assert.equal(s.getItem(FONT_SCALE_SCHEMA_KEY), FONT_SCALE_SCHEMA_VERSION);
}

// 2. 老用户区间迁移（无哨兵）
{
  const cases = [
    ['1.2', 1],
    ['1.1', 1],
    ['1.3', 1],
    ['1', 0.9],
    ['1.0', 0.9],
    ['0.9', 0.9],
    ['0.6', 0.9],
    ['1.45', 1.25],
    ['1.31', 1.25],
    ['2.0', 1.25],
  ];
  for (const [raw, expected] of cases) {
    const s = makeStorage({ [FONT_SCALE_STORAGE_KEY]: raw });
    assert.equal(resolveAndMigrateFontScale(s), expected, `legacy ${raw} -> ${expected}`);
    assert.equal(s.getItem(FONT_SCALE_STORAGE_KEY), String(expected));
    assert.equal(s.getItem(FONT_SCALE_SCHEMA_KEY), FONT_SCALE_SCHEMA_VERSION);
    // 幂等二次读取不变
    assert.equal(resolveAndMigrateFontScale(s), expected, `idempotent ${raw}`);
  }
}

// 3. 已有哨兵时不二次迁移（1.125 保持大档）
{
  const s = makeStorage({
    [FONT_SCALE_STORAGE_KEY]: '1.125',
    [FONT_SCALE_SCHEMA_KEY]: FONT_SCALE_SCHEMA_VERSION,
  });
  assert.equal(resolveAndMigrateFontScale(s), 1.125);
  assert.equal(s.getItem(FONT_SCALE_STORAGE_KEY), '1.125');
}

// 4. 非法值 / 超界值（有无哨兵均自愈回落 1）
for (const withSchema of [false, true]) {
  for (const bad of ['abc', '', '   ', '-3', '0', '0.59', '2.01', '99', 'NaN', 'Infinity']) {
    const init = { [FONT_SCALE_STORAGE_KEY]: bad };
    if (withSchema) init[FONT_SCALE_SCHEMA_KEY] = FONT_SCALE_SCHEMA_VERSION;
    const s = makeStorage(init);
    assert.equal(resolveAndMigrateFontScale(s), 1, `bad=${JSON.stringify(bad)} schema=${withSchema}`);
    assert.equal(s.getItem(FONT_SCALE_STORAGE_KEY), '1');
    assert.equal(s.getItem(FONT_SCALE_SCHEMA_KEY), FONT_SCALE_SCHEMA_VERSION);
  }
}

// 5. 存储异常不抛错
{
  const broken = { getItem() { throw new Error('denied'); } };
  assert.equal(resolveAndMigrateFontScale(broken), 1);
  assert.equal(resolveAndMigrateFontScale(null), 1);
}

// 6. applyFontScaleToDocument 清除 zoom，锁 --ui-zoom=1，设置 fontSize 与 data-cgui-font-scale
{
  const props = new Map();
  const attrs = new Map();
  const fakeDoc = {
    documentElement: {
      style: {
        zoom: '1.2',
        fontSize: '',
        setProperty: (k, v) => props.set(k, v),
      },
      setAttribute: (k, v) => attrs.set(k, v),
    },
  };
  for (const item of FONT_SCALES) {
    applyFontScaleToDocument(item.value, fakeDoc);
    assert.equal(fakeDoc.documentElement.style.zoom, '');
    assert.equal(props.get('--ui-zoom'), '1');
    assert.equal(props.get('--ui-font-scale'), String(item.value));
    assert.equal(attrs.get('data-cgui-font-scale'), item.id);
    assert.equal(fakeDoc.documentElement.style.fontSize, `${16 * item.value}px`);
  }
  assert.equal(snapFontScale(1.13), 1.125);
}

// 7. 源码守卫：main.jsx / sessionStore.js / App.jsx 不再写 html.style.zoom = String(...)
for (const rel of ['client/src/main.jsx', 'client/src/stores/sessionStore.js', 'client/src/App.jsx']) {
  const src = readFileSync(join(ROOT, rel), 'utf8');
  assert.doesNotMatch(src, /\.style\.zoom\s*=\s*String\(/, `${rel} 不得写入非空 style.zoom`);
}

console.log('check-r325-font-scale-migration: all passed');
