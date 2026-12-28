#!/usr/bin/env node
// r296 单测守卫：自定义皮肤把 [data-cgui="topbar"] 推离顶边(top>=18)时自动标记 data-cgui-topbar-displaced="1"，
// 消除 macOS Overlay 模式下多余的 78px 左留白，同时保留标准顶栏紧贴顶边时的红黄绿灯安全区。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const css = readFileSync(join(ROOT, 'client/src/index.css'), 'utf8');
const app = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');

assert.match(
  css,
  /:root\[data-cgui-mac-overlay="1"\]:not\(\[data-cgui-sidebar-collapsed="1"\]\)\s+\[data-cgui="sidebar-header"\]:not\(\[data-cgui-topbar-displaced="1"\]\)\s*\{\s*padding-left:\s*calc\(78px \/ var\(--ui-zoom, 1\)\);/,
  'CSS 应在展开非 displaced 态为 macOS overlay 左栏顶区加 78px 左安全区',
);
assert.match(
  css,
  /:root\[data-cgui-mac-overlay="1"\]\[data-cgui-sidebar-collapsed="1"\]\s+\[data-cgui="topbar"\]:not\(\[data-cgui-topbar-displaced="1"\]\)\s*\{\s*padding-left:\s*calc\(78px \/ var\(--ui-zoom, 1\)\);/,
  'CSS 应在收起非 displaced 态为 macOS overlay 主区融合顶栏加 78px 左安全区',
);
assert.ok(app.includes('data-cgui-topbar-displaced'), 'App.jsx 应自动感知顶栏被自定义皮肤下推并标记 data-cgui-topbar-displaced');
assert.ok(app.includes('data-cgui="sidebar-header"'), 'App.jsx 应同时检测 sidebar-header 下推状态');
assert.match(app, /attributeFilter:\s*\['data-cgui-mac-overlay',\s*(?:'data-cgui-mac-shell',\s*)?'data-cgui-skin',\s*'style'\]/, '应监听皮肤与 overlay/shell 切换实时同步');

console.log('check-r296-mac-overlay-skin-padding: all passed');
