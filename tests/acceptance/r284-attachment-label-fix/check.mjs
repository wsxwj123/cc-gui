#!/usr/bin/env node
// r284 黑盒验收测试：附件卡片（待发送输入框与已发送消息气泡）必须优先展示用户原始文件名（attachment.name），
// 不得被后端临时上传目录中的 UUID 路径（cgui-attachments/<uuid>.<ext>）覆盖；
// 常规短文件名应渲染为连续文本避免 WebKit innerText 拆出空格；
// 同时保留同名本地文件的父目录区分与超长文件名的头尾截断能力。
//
// Run: node tests/acceptance/r284-attachment-label-fix/check.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../..');
const clientReq = createRequire(path.join(ROOT, 'client/package.json'));
const esbuild = clientReq('esbuild');
const React = clientReq('react');
const { renderToStaticMarkup } = clientReq('react-dom/server');

// 最小浏览器全局兜底（MessageBubble 模块初始化读取 localStorage/window 保护）
if (typeof globalThis.window === 'undefined') {
  globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
}
if (typeof globalThis.localStorage === 'undefined') {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
}

const ignoreCssPlugin = {
  name: 'ignore-css',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
  },
};

async function loadComponentModule(relPath) {
  const res = await esbuild.build({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    nodePaths: [path.join(ROOT, 'client/node_modules')],
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react', 'zustand', 'zustand/*'],
    plugins: [ignoreCssPlugin],
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', res.outputFiles[0].text);
  fn(clientReq, mod, mod.exports);
  return mod.exports;
}

const { PendingAttachmentList } = await loadComponentModule('client/src/components/PendingAttachmentList.jsx');
const { MessageBubble } = await loadComponentModule('client/src/components/MessageBubble.jsx');

/** 提取 HTML 可见文本（去掉标签） */
const visibleText = (html) => html.replace(/<[^>]+>/g, '');

let pass = 0;
let fail = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push(`${name}: ${String(e?.message || e).split('\n')[0]}`);
    console.log(`  ✗ ${name}\n      ${String(e?.message || e).split('\n').slice(0, 3).join('\n      ')}`);
  }
}

try {
  console.log('\n[复现用例：修前应红，修后应绿]');

  test('T1 待发送 PDF 上传后卡片显示原文件名且无空格拆分，不显示临时 UUID', () => {
    const uuid = '82234130-f85b-4046-81d6-2de54147004f';
    const html = renderToStaticMarkup(React.createElement(PendingAttachmentList, {
      attachments: [{
        id: 'att-1',
        kind: 'file',
        name: 'r284-report.pdf',
        path: `/var/folders/zx/T/cgui-attachments/${uuid}.pdf`,
        bytes: 3072,
        status: 'uploaded',
      }],
    }));
    const text = visibleText(html);
    assert.ok(text.includes('r284-report.pdf'), `卡片可见文本应包含原文件名 r284-report.pdf，实得: ${text}`);
    assert.ok(!text.includes(uuid), `卡片可见文本不得泄漏临时 UUID，实得: ${text}`);
    assert.ok(html.includes('aria-label="移除附件 r284-report.pdf"'), `移除按钮 aria-label 应使用原文件名，实得 HTML: ${html.slice(0, 400)}`);
    assert.ok(!html.includes('>r284-report</span><span'), `短文件名不应拆成独立 flex 子 span（WebKit innerText 会插空格），实得 HTML: ${html.slice(0, 400)}`);
  });

  test('T2 待发送图片上传后 img[alt] 与底条显示原文件名，不显示临时 UUID', () => {
    const uuid = '39b289a2-9c74-4252-a351-7ad22696b4a2';
    const html = renderToStaticMarkup(React.createElement(PendingAttachmentList, {
      attachments: [{
        id: 'att-2',
        kind: 'image',
        name: 'r284-shot.png',
        path: `/var/folders/zx/T/cgui-attachments/${uuid}.png`,
        preview: 'data:image/png;base64,iVBORw0KGgo=',
        bytes: 1024,
        status: 'uploaded',
      }],
    }));
    const text = visibleText(html);
    assert.ok(html.includes('alt="r284-shot.png"'), `图片 alt 应为原文件名 r284-shot.png，实得 HTML: ${html.slice(0, 500)}`);
    assert.ok(text.includes('r284-shot.png'), `图片底条应包含原文件名 r284-shot.png，实得: ${text}`);
    assert.ok(!text.includes(uuid), `图片底条不得泄漏临时 UUID，实得: ${text}`);
  });

  test('T3 已发送用户消息气泡中的上传附件同样显示原文件名而非临时 UUID', () => {
    const uuid = '99aa11bb-22cc-44dd-88ee-77ff66554433';
    const html = renderToStaticMarkup(React.createElement(MessageBubble, {
      message: {
        role: 'user',
        content: '请看附件',
        timestamp: '2026-12-23T00:00:00.000Z',
        attachments: [
          {
            kind: 'file',
            name: '季度报告-v2.pdf',
            path: `/tmp/cgui-attachments/${uuid}.pdf`,
            bytes: 4096,
          },
          {
            kind: 'image',
            name: 'error-dialog.png',
            path: `/tmp/cgui-attachments/${uuid}.png`,
            preview: 'data:image/png;base64,iVBORw0KGgo=',
            bytes: 2048,
          },
        ],
      },
    }));
    const text = visibleText(html);
    assert.ok(text.includes('季度报告-v2.pdf'), `已发送 PDF 附件应显示原文件名，实得: ${text}`);
    assert.ok(html.includes('alt="error-dialog.png"'), `已发送图片附件 alt 应为原文件名，实得 HTML 片段: ${html.slice(0, 600)}`);
    assert.ok(!text.includes(uuid), `已发送附件可见文本不得泄漏临时 UUID，实得: ${text}`);
  });

  console.log('\n[相邻回归用例：修前应绿，修后应绿]');

  test('R1 本地同名文件（name 与 path basename 一致）仍保留最近一级父目录区分', () => {
    const html = renderToStaticMarkup(React.createElement(PendingAttachmentList, {
      attachments: [
        { id: 'l1', kind: 'file', name: 'index.ts', path: 'src/module-a/index.ts', bytes: 100, status: 'uploaded' },
        { id: 'l2', kind: 'file', name: 'index.ts', path: 'src/module-b/index.ts', bytes: 100, status: 'uploaded' },
      ],
    }));
    const text = visibleText(html);
    assert.ok(text.includes('module-a/'), `同名本地文件应保留父目录 module-a/，实得: ${text}`);
    assert.ok(text.includes('module-b/'), `同名本地文件应保留父目录 module-b/，实得: ${text}`);
  });

  test('R2 无 name 仅有 path 的超长复合扩展名文件仍正确切出主干与后缀并保留完整路径 title', () => {
    const fullPath = 'src/components/very-long-layout-budget-controller.test.tsx';
    const html = renderToStaticMarkup(React.createElement(PendingAttachmentList, {
      attachments: [
        { id: 'l3', kind: 'file', path: fullPath, bytes: 512, status: 'uploaded' },
      ],
    }));
    const text = visibleText(html);
    assert.ok(text.includes('very-long-layout-budget-controller') && text.includes('.test.tsx'), `应保留超长文件主干与复合扩展名，实得: ${text}`);
    assert.ok(html.includes(`title="${fullPath}"`), `悬停 title 应保留完整路径，实得 HTML: ${html.slice(0, 500)}`);
  });
} finally {
  // no-op
}

console.log(`\n—— r284-attachment-label-fix: ${pass} passed / ${fail} failed ——`);
if (failures.length > 0) {
  console.error('失败明细:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
