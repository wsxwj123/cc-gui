#!/usr/bin/env node
// r398 M1 白盒单测：首屏拆包懒加载、线性按需 KaTeX、构建期预压缩与静态预压直传安全门卫。
// 运行：node tests/unit/check-r398-m1-static-and-split.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { precompressDist } from '../../scripts/precompress-dist.mjs';
import {
  createPrecompressedStaticMiddleware,
  matchesWeakIfNoneMatch,
  validateAndDecodeStaticPath,
} from '../../server/utils/precompressed-static.js';
import { createHttpCompressionMiddleware } from '../../server/utils/http-compression.js';
import { applyStaticAssetCacheHeaders } from '../../server/utils/static-cache-headers.js';
import {
  containsMathSyntax,
  normalizeLatexDelimiters,
} from '../../client/src/utils/markdownMathLoader.js';
import {
  normalizeSettingsTab,
  inferExtensionsSubTab,
  tabOf,
  VALID_SETTINGS_TABS,
} from '../../client/src/utils/settingsTabs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${err?.stack || err}`);
  }
}

function httpReq(port, { method = 'GET', reqPath = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// 1) containsMathSyntax 实验 B 全部 12 负样本 + 9 正样本 + normalizeLatexDelimiters + O(n) 性能
await check('1. containsMathSyntax 12 个负样本 0% 误报，9 个正样本 100% 命中，对抗输入 O(n) 线性耗时', () => {
  const negatives = [
    '$HOME',
    '$PATH',
    '${foo}',
    '$20 and $30',
    'price is $100, tax $5',
    'range $20-$30 and $100/$200',
    'echo $HOME and $PATH',
    'foo$bar$baz',
    'cost \\$100 and \\$200',
    'in code `$x+y$` only',
    '```latex\n$$a^2+b^2$$\n```',
    'total: $100.50',
    '路径在 $HOME/bin 和 $PATH 下，模板 ${foo}，价格 $20 and $30 均不是数学公式。',
  ];
  for (const sample of negatives) {
    assert.equal(containsMathSyntax(sample), false, `负样本误判为公式: ${JSON.stringify(sample)}`);
  }

  const positives = [
    '$x+y$',
    '$$a^2$$',
    '\\(x\\)',
    '\\[y\\]',
    '$E=mc^2$',
    '设 $n \\ge 1$ 时成立',
    '前文\n$$\n\\int_0^1 x^2 dx\n$$\n后文',
    '$2x + 3y = 5$',
    '$a_i$',
    '混合文本 $100 and $x+y$ 成立',
  ];
  for (const sample of positives) {
    assert.equal(containsMathSyntax(sample), true, `正样本漏判: ${JSON.stringify(sample)}`);
  }

  // normalizeLatexDelimiters 保留代码块内部原样，仅转换外部 \(...\) 与 \[...\]
  const mixed = '行内 \\(a + b\\) 与代码 `\\(keep\\)` 及块级 \\[E = mc^2\\]\n```\n\\[keep2\\]\n```';
  const normalized = normalizeLatexDelimiters(mixed);
  assert.ok(normalized.includes('$a + b$'), '应转换外部 \\(...\\)');
  assert.ok(normalized.includes('`\\(keep\\)`'), '不得改动行内代码里的 \\(...\\)');
  assert.ok(normalized.includes('$$\nE = mc^2\n$$'), '应转换外部 \\[...\\]');
  assert.ok(normalized.includes('\\[keep2\\]'), '不得改动围栏代码里的 \\[...\\]');
  const plain = 'plain text without slash delimiters';
  assert.equal(normalizeLatexDelimiters(plain), plain, '无 \\( / \\[ 时零拷贝返回原串');

  // 对抗性未闭合超长输入线性耗时检验
  const hostile = '\\( '.repeat(25_000) + '\\[ '.repeat(25_000) + '$a '.repeat(25_000) + '` '.repeat(25_000);
  const t0 = performance.now();
  assert.equal(containsMathSyntax(hostile), false);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 300, `对抗性长输入耗时过长 (${elapsed.toFixed(1)}ms)，疑有二次退化`);
});

// 2) precompressDist 白盒验证
await check('2. precompressDist 默认仅产 .br，跳过 index.html/小文件/已压缩/软链，开 gzip 后双产且可清理', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r398-m1-precomp-'));
  try {
    const dist = path.join(tmp, 'dist');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const bigJs = Buffer.from(`export const msg = "${'hello-world-chunk-'.repeat(200)}";\n`);
    const bigCss = Buffer.from(`.box { color: red; }\n`.repeat(120));
    const smallJs = Buffer.from('export const x = 1;\n');
    const fakePng = Buffer.alloc(4096, 0x89);
    const indexHtml = Buffer.from('<!doctype html><html><head></head><body>' + 'a'.repeat(2000) + '</body></html>');
    const randomJs = crypto.randomBytes(2048); // 高熵不可缩小
    const outsideJs = path.join(outside, 'secret.js');
    fs.writeFileSync(outsideJs, bigJs);

    fs.writeFileSync(path.join(dist, 'index.html'), indexHtml);
    fs.writeFileSync(path.join(dist, 'assets', 'app.js'), bigJs);
    fs.writeFileSync(path.join(dist, 'assets', 'app.css'), bigCss);
    fs.writeFileSync(path.join(dist, 'assets', 'tiny.js'), smallJs);
    fs.writeFileSync(path.join(dist, 'assets', 'pic.png'), fakePng);
    fs.writeFileSync(path.join(dist, 'assets', 'entropy.js'), randomJs);
    fs.symlinkSync(outsideJs, path.join(dist, 'assets', 'linked.js'));
    fs.symlinkSync(outside, path.join(dist, 'assets', 'linked-dir'), 'dir');

    const res1 = await precompressDist(dist, { gzip: false });
    assert.equal(res1.brotliWritten, 2);
    assert.equal(res1.gzipWritten, 0);
    assert.equal(fs.existsSync(path.join(dist, 'index.html.br')), false);
    assert.equal(fs.existsSync(path.join(dist, 'assets', 'tiny.js.br')), false);
    assert.equal(fs.existsSync(path.join(dist, 'assets', 'pic.png.br')), false);
    assert.equal(fs.existsSync(path.join(dist, 'assets', 'entropy.js.br')), false);
    assert.equal(fs.existsSync(path.join(dist, 'assets', 'linked.js.br')), false);
    assert.equal(fs.existsSync(path.join(outside, 'secret.js.br')), false);
    assert.equal(fs.existsSync(path.join(dist, 'assets', 'app.js.gz')), false);
    assert.ok(zlib.brotliDecompressSync(fs.readFileSync(path.join(dist, 'assets', 'app.js.br'))).equals(bigJs));
    assert.ok(zlib.brotliDecompressSync(fs.readFileSync(path.join(dist, 'assets', 'app.css.br'))).equals(bigCss));

    const res2 = await precompressDist(dist, { gzip: true });
    assert.equal(res2.gzipWritten, 2);
    assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(dist, 'assets', 'app.js.gz'))).equals(bigJs));

    // 关闭 gzip 再次执行应清理遗留 .gz
    const res3 = await precompressDist(dist, { gzip: false });
    assert.equal(res3.gzipWritten, 0);
    assert.equal(fs.existsSync(path.join(dist, 'assets', 'app.js.gz')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 3) precompressed-static.js 语法门卫、ETag 弱比较与完整 HTTP 行为验证
await check('3. precompressed-static 门卫、协商直传、no-transform、过期回退与软链隔离', async () => {
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/app.js' }).ok, true);
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/%2e%2e/a.js' }).ok, false);
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/a%2fb.js' }).ok, false);
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/a%5cb.js' }).ok, false);
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/%ZZ.js' }).ok, false);
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/a%00.js' }).ok, false);
  assert.equal(validateAndDecodeStaticPath({ originalUrl: '/assets/../package.json' }).ok, false);

  assert.equal(matchesWeakIfNoneMatch('W/"abc-br"', 'W/"abc-br"'), true);
  assert.equal(matchesWeakIfNoneMatch('"abc-br"', 'W/"abc-br"'), true);
  assert.equal(matchesWeakIfNoneMatch('"other", W/"abc-br"', 'W/"abc-br"'), true);
  assert.equal(matchesWeakIfNoneMatch('*', 'W/"abc-br"'), true);
  assert.equal(matchesWeakIfNoneMatch('W/"abc-gzip"', 'W/"abc-br"'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r398-m1-srv-'));
  let server = null;
  try {
    const dist = path.join(tmp, 'dist');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const payload = Buffer.from(`export const payload = "${'sample-bundle-'.repeat(200)}";\n`);
    const jsPath = path.join(dist, 'assets', 'bundle.js');
    fs.writeFileSync(jsPath, payload);
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    await precompressDist(dist, { gzip: true });

    const secretPath = path.join(outside, 'secret.js');
    fs.writeFileSync(secretPath, 'export const secret = "TOP_SECRET_DATA";\n');
    fs.symlinkSync(secretPath, path.join(dist, 'assets', 'evil-file.js'));
    fs.symlinkSync(outside, path.join(dist, 'assets', 'evil-dir'), 'dir');

    const app = express();
    app.use(createHttpCompressionMiddleware());
    app.use(createPrecompressedStaticMiddleware(dist));
    app.use(express.static(dist, {
      index: false,
      setHeaders: (res, fp) => applyStaticAssetCacheHeaders(res, fp, { rootDir: dist }),
    }));
    app.get('/{*splat}', (_req, res) => res.type('html').send('<!doctype html><html><body>SPA</body></html>'));

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    // 直传 br
    const rBr = await httpReq(port, { reqPath: '/assets/bundle.js', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(rBr.status, 200);
    assert.equal(rBr.headers['content-encoding'], 'br');
    assert.match(String(rBr.headers.vary || ''), /accept-encoding/i);
    assert.ok(zlib.brotliDecompressSync(rBr.body).equals(payload));

    // 304 协商 + 跨编码 200
    const r304 = await httpReq(port, {
      reqPath: '/assets/bundle.js',
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': rBr.headers.etag },
    });
    assert.equal(r304.status, 304);
    assert.equal(r304.body.length, 0);

    const rCross = await httpReq(port, {
      reqPath: '/assets/bundle.js',
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': rBr.headers.etag },
    });
    assert.equal(rCross.status, 200);
    assert.equal(rCross.headers['content-encoding'], 'gzip');

    // no-transform 必须返回原文且无 Content-Encoding
    const rNoT = await httpReq(port, {
      reqPath: '/assets/bundle.js',
      headers: { 'Accept-Encoding': 'br', 'Cache-Control': 'no-transform' },
    });
    assert.equal(rNoT.status, 200);
    assert.equal(rNoT.headers['content-encoding'], undefined);
    assert.match(String(rNoT.headers.vary || ''), /accept-encoding/i);
    assert.ok(rNoT.body.equals(payload));

    // 直访 .br/.gz -> 404
    const rDirectBr = await httpReq(port, { reqPath: '/assets/bundle.js.br', headers: { 'Accept-Encoding': 'br' } });
    assert.equal(rDirectBr.status, 404);
    const rDirectGz = await httpReq(port, { reqPath: '/assets/bundle.js.GZ', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(rDirectGz.status, 404);

    // 目录级与文件级软链在 HEAD / identity / Range 下全 403
    for (const target of ['/assets/evil-file.js', '/assets/evil-dir/secret.js']) {
      for (const [m, h] of [['GET', { 'Accept-Encoding': 'identity' }], ['HEAD', { 'Accept-Encoding': 'br' }], ['GET', { Range: 'bytes=0-10' }]]) {
        const r = await httpReq(port, { method: m, reqPath: target, headers: h });
        assert.equal(r.status, 403, `${m} ${target} 须返回 403，实际 ${r.status}`);
        assert.equal(r.text.includes('TOP_SECRET_DATA'), false);
      }
    }

    // 虚拟 SPA 路由放行
    const rSpa = await httpReq(port, { reqPath: '/session/abc-123' });
    assert.equal(rSpa.status, 200);
    assert.ok(rSpa.text.includes('SPA'));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 4) settingsTabs 纯路由函数校验
await check('4. settingsTabs 路由归一化与子页签推断', () => {
  assert.equal(normalizeSettingsTab('general'), 'general');
  assert.equal(normalizeSettingsTab('mcp'), 'extensions');
  assert.equal(normalizeSettingsTab('network'), 'automations');
  assert.equal(normalizeSettingsTab('unknown-tab'), 'general');
  assert.equal(normalizeSettingsTab(null), 'general');
  assert.equal(inferExtensionsSubTab('skills'), 'skills');
  assert.equal(inferExtensionsSubTab('market'), 'plugins');
  assert.equal(inferExtensionsSubTab('general', 'mcp'), 'mcp');
  assert.equal(inferExtensionsSubTab('general', 'market'), 'plugins');
  assert.equal(tabOf('set-provider'), 'provider');
  assert.equal(tabOf('set-extensions-skills'), 'extensions');
  assert.ok(VALID_SETTINGS_TABS.has('general'));
});

// 5) 源码静态边界守卫（零间接泄漏到首屏）
await check('5. App.jsx / MarkdownRenderer.jsx / SkinPanel.jsx 静态导入解耦守卫', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  const mdSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/MarkdownRenderer.jsx'), 'utf8');
  const skinPanelSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/SkinPanel.jsx'), 'utf8');

  const lazyPanels = [
    'SettingsPanel.jsx', 'TerminalPanel.jsx', 'ImagePanel.jsx', 'UsagePanel.jsx',
    'MCPPanel.jsx', 'SkillsPanel.jsx', 'MarketPanel.jsx', 'AutomationsPanel.jsx',
    'FileExplorerPanel.jsx', 'FileChangesPanel.jsx', 'MemoryPanel.jsx', 'AgentsPanel.jsx',
    'AgentMonitorPanel.jsx', 'ProcessPanel.jsx', 'EnvCheckPanel.jsx', 'OnboardingWizard.jsx',
    'GuideTour.jsx', 'SubagentView.jsx', 'BtwWindow.jsx', 'ReleaseNotesModal.jsx', 'SkinPanel.jsx',
  ];
  for (const file of lazyPanels) {
    const staticRe = new RegExp(`^import\\s+[^\\n]*['"]\\.\\/components\\/${file.replace('.', '\\.')}['"]`, 'm');
    assert.equal(staticRe.test(appSrc), false, `App.jsx 不得保留静态 import ${file}`);
  }
  assert.equal(/^import\s+.*(?:remark-math|rehype-katex|katex\/dist)/m.test(mdSrc), false, 'MarkdownRenderer.jsx 不得静态导入 KaTeX 依赖');
  assert.equal(/^import\s+.*builtin-skins\/registry/m.test(skinPanelSrc), false, 'SkinPanel.jsx 不得静态导入 builtin-skins/registry.js');

  // 若已产出 client/dist/index.html，校验首屏关键标签不引入重包
  const distIndex = path.join(ROOT, 'client/dist/index.html');
  if (fs.existsSync(distIndex)) {
    const html = fs.readFileSync(distIndex, 'utf8');
    assert.equal(/vendor-xterm|vendor-katex|SettingsPanel|ImagePanel|TerminalPanel/i.test(html), false, 'dist/index.html 首屏预加载标签不得包含重型懒加载 chunk');
  }
});

console.log(`\ncheck-r398-m1-static-and-split: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
