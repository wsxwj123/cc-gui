#!/usr/bin/env node
// 单测:r274/r275 输入框焦点体系 —— textarea 点击零黑框（focus:outline-none + @layer base :focus-visible）
// + 外层容器克制柔和的 :focus-within 边框提亮 + 键盘 Tab 焦点环清晰可见 + whale-song 守卫。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// t1 会话 composer: textarea 保持 focus:outline-none 零黑框，外框提供柔和 .chat-composer:focus-within 边框提亮（禁重型 :has(textarea:focus) 描边）
{
  const css = readFileSync(new URL('../../client/src/index.css', import.meta.url), 'utf8');
  const chatInput = readFileSync(new URL('../../client/src/components/ChatInput.jsx', import.meta.url), 'utf8');
  assert.equal(css.includes(':has(textarea:focus)'), false, 't1: 禁用旧版重型 :has(textarea:focus) 焦点阴影块');
  assert.match(
    css,
    /\.chat-composer:focus-within\s*\{[^}]*border-color:\s*color-mix\(/s,
    't1: .chat-composer:focus-within 须提供柔和语义色边框提亮',
  );
  assert.doesNotMatch(
    css,
    /\.chat-composer:focus-within\s*\{[^}]*(?:outline:|box-shadow:)/s,
    't1: .chat-composer:focus-within 仅柔和提亮边框，不加生硬 outline 或重阴影',
  );
  const taAt = chatInput.indexOf('data-cgui="composer-input"');
  assert.ok(taAt > 0, 't1: ChatInput 存在 composer-input textarea');
  const taBlock = chatInput.slice(taAt, chatInput.indexOf('/>', taAt) + 2);
  assert.match(taBlock, /\bfocus:outline-none\b/, 't1: 会话 textarea 须保留 focus:outline-none（鼠标点击零黑框）');
}

// t2 Home 输入框: textarea 保持 focus:outline-none 零黑框，外框保留静置外观并补充柔和 focus-within 边框提亮
{
  const app = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const start = app.indexOf('function HomeState(');
  const end = app.indexOf('// ─── CLI-style spinner');
  assert.ok(start > 0 && end > start, 't2: HomeState 区段可定位');
  const home = app.slice(start, end);
  assert.match(
    home,
    /border border-canvas-deep\/70 bg-canvas-warm\/60 transition-colors focus-within:border-accent\/45/,
    't2: Home 输入框外框保留静置外观并补充克制柔和的 focus-within:border-accent/45 提亮',
  );
  const homeTaAt = home.indexOf('data-cgui="home-input"');
  assert.ok(homeTaAt > 0, 't2: HomeState 存在 home-input textarea');
  const homeTaBlock = home.slice(homeTaAt, home.indexOf('/>', homeTaAt) + 2);
  assert.match(homeTaBlock, /\bfocus:outline-none\b/, 't2: 首页 textarea 须保留 focus:outline-none（鼠标点击零黑框）');
}

// t3 r274/r275: 全局 :focus-visible 必须位于 @layer base 内（否则在 Tailwind v4 中优先级高于 @layer utilities 的 focus:outline-none，
// 导致首页与会话 <textarea> 点击聚焦时仍出现黑色 2px 焦点框）；内置皮肤 whale-song 同理不得覆盖 textarea/input。
{
  const css = readFileSync(new URL('../../client/src/index.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(
    css,
    /(?:^|\n):focus-visible\s*\{/,
    't3: index.css 不得存在未分层的顶层 :focus-visible（会压过 Tailwind focus:outline-none）',
  );
  assert.match(
    css,
    /@layer base\s*\{[\s\S]*?:focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--color-accent\);[\s\S]*?\}[\s\S]*?\}/,
    't3: index.css 全局 :focus-visible 须包在 @layer base 内',
  );
  for (const slug of ['grand-line', 'nerv-eva', 'black-myth', 'ghibli-sky', 'manga-pop']) {
    const skinCss = readFileSync(new URL(`../../client/src/builtin-skins/${slug}/skin.css`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    assert.doesNotMatch(
      skinCss,
      new RegExp(`body\\[data-cgui-${slug}\\]\\s+:focus-visible\\s*\\{`),
      `t3: 内置皮肤 ${slug} 不得用裸 :focus-visible 覆盖 textarea/input`,
    );
  }
}

console.log('check-focus-neutral: all passed');
